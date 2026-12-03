import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { FsError, FsTargetKey, FsVersion } from '@deepseek-ai/dsh-fs'
import type { FsDirEntry, FsEditOutcome, FsEditRequest, FsInfo, FsPathInfo, FsTarget, FsWriteIntent, FsWriteOutcome } from '@deepseek-ai/dsh-fs'
import { SandboxedFileSystem } from '@deepseek-ai/dsh-fs-sandbox'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import type { PatchHunk } from '@deepseek-ai/dsh-fs-patch'
import { canInferAgentProject, isWithinDirectory, validFolderName } from './project-paths.js'
import { isNodeConnected, localExecutionSelection, requestFilesystem, sendFilesystemFrame, streamFilesystemRead, syncFileOnNode } from './server.js'

type RemoteMeta = {
  node: string
  project: string
  relative: string
  remotePath: string
  remoteRoot: string
  hostPath?: string
  sourcePath?: string
  sourceProject?: string
}
type RemoteTarget = FsTarget & { remote: RemoteMeta }
type RemoteSpec = Pick<RemoteMeta, 'node' | 'project' | 'relative'> & Partial<Pick<RemoteMeta, 'hostPath' | 'sourcePath' | 'sourceProject'>>
type RemoteInfo = { version: string; type: 'file' | 'directory' | 'other'; size?: number }
type ResolveReply = { project: string; path?: string; projectRoot: string; remotePath: string }
type RemoteEntry = { name: string; type: 'file' | 'directory' | 'other'; path: string; version?: string; size?: number }

const TRANSFER_CHUNK_BYTES = 192 * 1024
const remoteProjectRoots = new Map<string, { node: string; project: string; remoteRoot: string; sourceProject?: string }>()
const fileMutations = new Set(['write', 'edit', 'apply_patch'])
const fileTools = new Set([...fileMutations, 'read', 'read_image', 'glob', 'grep', 'present'])
// The filesystem resolver receives a cwd but no session. Preserve the workspace
// and node for this tool even if another tool or a browser toggle runs in parallel.
const fileToolScope = new AsyncLocalStorage<{ workspaceRoot?: string; node?: string; mutating: boolean }>()

export function withFileToolScope<T>(name: string, workspaceRoot: string | undefined, next: () => T): T {
  if (!fileTools.has(name)) return next()
  return fileToolScope.run({ workspaceRoot, node: localExecutionSelection(), mutating: fileMutations.has(name) }, next)
}

function refuseHostMutation(displayPath: string): void {
  const scope = fileToolScope.getStore()
  if (scope?.node && scope.mutating) {
    throw new FsError(`本地执行无法将路径 "${displayPath}" 映射到 执行节点工作区`, 'FS_PERMISSION_DENIED')
  }
}

function relativeWithinRemoteRoot(root: string, candidate: string): string | undefined {
  if (/^[a-zA-Z]:[\\/]/.test(root) || /^\\\\/.test(root)) {
    if (!(/^[a-zA-Z]:[\\/]/.test(candidate) || /^\\\\/.test(candidate))) return undefined
    const relative = path.win32.relative(root, candidate)
    if (relative === '..' || relative.startsWith(`..${path.win32.sep}`) || path.win32.isAbsolute(relative)) return undefined
    return relative.split(path.win32.sep).join('/')
  }
  if (!path.posix.isAbsolute(root) || !path.posix.isAbsolute(candidate)) return undefined
  const relative = path.posix.relative(root, candidate)
  if (relative === '..' || relative.startsWith(`..${path.posix.sep}`) || path.posix.isAbsolute(relative)) return undefined
  return relative
}

function asFsError(error: unknown, fallback = 'remote filesystem operation failed'): FsError {
  if (error instanceof FsError) return error
  const value = error as { code?: string; message?: string }
  const allowed = new Set(['FS_NOT_FOUND', 'FS_NOT_DIRECTORY', 'FS_NOT_TEXT', 'FS_NOT_REGULAR_FILE', 'FS_PERMISSION_DENIED', 'FS_SANDBOX_DENIED', 'FS_IO_ERROR', 'FS_STALE_VERSION', 'FS_NOT_OBSERVED', 'FS_AMBIGUOUS_EDIT', 'FS_EDIT_NOT_FOUND', 'FS_ABORTED', 'FS_TOO_LARGE'])
  const code = allowed.has(value?.code || '') ? value.code as ConstructorParameters<typeof FsError>[1] : 'FS_IO_ERROR'
  return new FsError(value?.message || fallback, code)
}

function normalizeLineEndings(text: string) { return text.replaceAll('\r\n', '\n') }

function preserveLineEndings(original: string, edited: string): string {
  const sample = original.slice(0, 4096)
  const crlfCount = sample.split('\r\n').length - 1
  const lfCount = sample.split('\n').length - 1 - crlfCount
  return crlfCount > lfCount ? edited.split('\n').join('\r\n') : edited
}

function makeRemoteTarget(spec: RemoteSpec, reply: ResolveReply): RemoteTarget {
  const relative = !reply.path || reply.path === '.' ? '' : reply.path.replaceAll('\\', '/')
  const meta: RemoteMeta = {
    node: spec.node,
    project: reply.project,
    relative,
    remotePath: reply.remotePath,
    remoteRoot: reply.projectRoot,
    ...(spec.hostPath ? { hostPath: spec.hostPath } : {}),
    ...(spec.sourcePath ? { sourcePath: spec.sourcePath } : {}),
    ...(spec.sourceProject ? { sourceProject: spec.sourceProject } : {}),
  }
  const key = `whimfs:${meta.node}:${meta.project}:${meta.relative}`
  remoteProjectRoots.set(`${meta.node}\0${meta.project}`, { node: meta.node, project: meta.project, remoteRoot: meta.remoteRoot, sourceProject: meta.sourceProject })
  return { targetKey: FsTargetKey(key), displayPath: reply.remotePath, remote: meta }
}

function remoteMeta(target: FsTarget): RemoteMeta | undefined {
  return (target as RemoteTarget).remote
}

function remoteVersion(value: string) { return FsVersion(value) }

export class WhimRemoteFileSystem extends SandboxedFileSystem {
  static inject = ['sandboxPolicy']

  private requireActiveNode() {
    const scope = fileToolScope.getStore()
    const node = scope ? scope.node : localExecutionSelection()
    if (!node) return undefined
    if (!isNodeConnected(node)) throw new FsError(`本地执行节点 "${node}" 未连接`, 'FS_IO_ERROR')
    return node
  }

  private async sourceRoot() {
    const configured = process.env.WHIM_DSH_SOURCE_ROOT?.trim()
    if (!configured) throw new FsError('本地执行文件工具需要在 A 端设置 WHIM_DSH_SOURCE_ROOT，指向 DSH 项目文件夹的父目录', 'FS_IO_ERROR')
    let root: string
    try { root = await realpath(configured) } catch (error) { throw asFsError(error, `无法访问 WHIM_DSH_SOURCE_ROOT: ${configured}`) }
    return root
  }

  private async findProject(root: string, candidate: string) {
    const normalized = path.resolve(candidate)
    if (!isWithinDirectory(root, normalized)) return undefined
    const relative = path.relative(root, normalized)
    const project = relative.split(path.sep)[0]
    if (!validFolderName(project)) return undefined
    const projectPath = path.join(root, project)
    const info = await lstat(projectPath).catch(() => undefined)
    if (!info?.isDirectory() || info.isSymbolicLink()) return undefined
    const canonical = await realpath(projectPath)
    if (!isWithinDirectory(root, canonical)) return undefined
    return { project, projectPath: canonical, relative: path.relative(canonical, normalized) }
  }

  private async locate(pathInput: string, cwd: string | undefined, node: string): Promise<RemoteSpec | undefined> {
    if (typeof pathInput !== 'string' || pathInput.trim() === '') throw new FsError('file_path must be a non-empty string', 'FS_NOT_FOUND')
    const isWindowsAbsolute = /^[a-zA-Z]:[\\/]/.test(pathInput) || /^\\\\[^\\]+\\[^\\]+/.test(pathInput)
    const isCrossPlatformPosixAbsolute = path.sep === '\\' && pathInput.startsWith('/')
    const isHostAbsolute = path.isAbsolute(pathInput)
    const configured = process.env.WHIM_DSH_SOURCE_ROOT?.trim()
    const scope = fileToolScope.getStore()
    const workspaceBase = path.resolve(scope?.workspaceRoot || cwd || this.config.cwd)
    let workspaceRoot = workspaceBase
    let project = path.basename(workspaceBase)
    let sourceRoot: string | undefined
    let sourceProjectVerified = false
    if (configured) {
      sourceRoot = await this.sourceRoot()
      const currentProject = await this.findProject(sourceRoot, workspaceBase)
      if (currentProject) {
        workspaceRoot = currentProject.projectPath
        project = currentProject.project
        sourceProjectVerified = true
      } else if (path.resolve(sourceRoot) === workspaceBase) {
        // Also tolerate a single-project setup whose source root is the project itself.
        workspaceRoot = workspaceBase
        project = path.basename(workspaceBase)
        sourceProjectVerified = true
      }
    }
    // DSH also calls ctx.fs outside file tools (for example, while assembling
    // the working-directory prompt). Neither its process cwd nor an unverified
    // path outside the configured source root is an agent project.
    const canMapWorkspace = canInferAgentProject(scope?.workspaceRoot, !!configured, sourceProjectVerified)

    let base = path.resolve(cwd || workspaceBase)
    if (cwd && !isWithinDirectory(workspaceRoot, base)) {
      // DSH can record a B directory returned by processPath as its current cwd.
      const known = remoteProjectRoots.get(`${node}\0${project}`)
      const relative = known && relativeWithinRemoteRoot(known.remoteRoot, cwd)
      if (relative !== undefined) base = path.join(workspaceRoot, ...relative.split('/'))
    }

    let sourceCandidate: string | undefined
    if (isHostAbsolute) sourceCandidate = path.resolve(pathInput)
    else if (!isWindowsAbsolute && !isCrossPlatformPosixAbsolute) sourceCandidate = path.resolve(base, pathInput)

    if (canMapWorkspace && sourceCandidate && isWithinDirectory(workspaceRoot, sourceCandidate)) {
      if (!validFolderName(project)) throw new FsError(`无法从当前 DSH 工作区确定 执行节点项目目录: ${workspaceRoot}`, 'FS_IO_ERROR')
      const relative = path.relative(workspaceRoot, sourceCandidate).split(path.sep).join('/')
      const spec: RemoteSpec = { node, project, relative, hostPath: sourceCandidate }
      if (sourceRoot) {
        const found = await this.findProject(sourceRoot, sourceCandidate)
        if (found?.project === project && found.projectPath === workspaceRoot) {
          spec.sourcePath = sourceCandidate
          spec.sourceProject = found.projectPath
        }
      }
      return spec
    }

    if (isHostAbsolute || isWindowsAbsolute || isCrossPlatformPosixAbsolute) {
      for (const remoteRoot of remoteProjectRoots.values()) {
        if (remoteRoot.node !== node) continue
        if (scope && remoteRoot.project !== project) continue
        const relative = relativeWithinRemoteRoot(remoteRoot.remoteRoot, pathInput)
        if (relative === undefined) continue
        const hostPath = remoteRoot.project === project
          ? path.join(workspaceRoot, ...relative.split('/'))
          : undefined
        return { node, project: remoteRoot.project, relative, hostPath }
      }
    }

    if (!isHostAbsolute && !isWindowsAbsolute && !isCrossPlatformPosixAbsolute && canMapWorkspace) {
      throw new FsError(`路径 "${pathInput}" 超出当前 DSH 工作区 "${workspaceRoot}"，已拒绝访问`, 'FS_PERMISSION_DENIED')
    }

    // DSH also probes host paths outside the workspace, such as parent .git
    // directories. Allow those lookups without sending them to the agent.
    refuseHostMutation(pathInput)
    return undefined
  }

  private async resolveRemote(spec: RemoteSpec, signal?: AbortSignal): Promise<RemoteTarget> {
    if (signal?.aborted) throw new FsError('resolve aborted', 'FS_ABORTED')
    try {
      const reply = await requestFilesystem(spec.node, 'fs-resolve', 'fs-resolved', {
        project: spec.project,
        path: spec.relative,
      }) as ResolveReply
      if (signal?.aborted) throw new FsError('resolve aborted', 'FS_ABORTED')
      const enriched = { ...spec }
      if (!enriched.sourcePath && process.env.WHIM_DSH_SOURCE_ROOT?.trim()) {
        const root = await this.sourceRoot()
        const projectPath = path.join(root, reply.project)
        const projectInfo = await lstat(projectPath).catch(() => undefined)
        if (projectInfo?.isDirectory() && !projectInfo.isSymbolicLink()) {
          const canonicalProject = await realpath(projectPath)
          if (isWithinDirectory(root, canonicalProject)) {
            const relative = !reply.path || reply.path === '.' ? '' : reply.path.replaceAll('\\', '/')
            enriched.sourceProject = canonicalProject
            enriched.sourcePath = path.join(canonicalProject, ...relative.split('/').filter(Boolean))
          }
        }
      }
      return makeRemoteTarget(enriched, reply)
    } catch (error) { throw asFsError(error, '无法在 执行节点解析该文件路径') }
  }

  async resolve(pathInput: string, opts?: { cwd?: string; signal?: AbortSignal }): Promise<FsTarget> {
    const node = this.requireActiveNode()
    if (!node) return super.resolve(pathInput, opts)
    const spec = await this.locate(pathInput, opts?.cwd, node)
    if (!spec) return super.resolve(pathInput, opts)
    return this.resolveRemote(spec, opts?.signal)
  }

  processPath(target: FsTarget): string {
    const meta = remoteMeta(target)
    return meta ? meta.remotePath : super.processPath(target)
  }

  processPathFromHostPath(hostPath: string): string | undefined {
    const node = localExecutionSelection()
    if (!node) {
      const parent = (Object.getPrototypeOf(SandboxedFileSystem.prototype) as any).processPathFromHostPath
      return typeof parent === 'function' ? parent.call(this, hostPath) : undefined
    }
    const candidate = path.resolve(hostPath)
    for (const root of remoteProjectRoots.values()) {
      if (root.node !== node || !root.sourceProject || !isWithinDirectory(root.sourceProject, candidate)) continue
      const relative = path.relative(root.sourceProject, candidate)
      const windowsTarget = /^[a-zA-Z]:[\\/]/.test(root.remoteRoot)
      const remoteRelative = relative.split(path.sep).filter(Boolean).join(windowsTarget ? '\\' : '/')
      if (windowsTarget) return remoteRelative ? `${root.remoteRoot.replace(/[\\/]+$/, '')}\\${remoteRelative}` : root.remoteRoot
      return remoteRelative ? `${root.remoteRoot.replace(/\/$/, '')}/${remoteRelative}` : root.remoteRoot
    }
    return undefined
  }

  fileUrl(target: FsTarget): string {
    const meta = remoteMeta(target)
    if (!meta) return super.fileUrl(target)
    const value = meta.remotePath
    if (/^[a-zA-Z]:[\\/]/.test(value)) {
      const normalized = value.replaceAll('\\', '/')
      const encoded = normalized.split('/').map((part, index) => index === 0 ? part : encodeURIComponent(part)).join('/')
      return `file:///${encoded}`
    }
    if (value.startsWith('/')) return `file://${value.split('/').map((part, index) => index === 0 ? '' : encodeURIComponent(part)).join('/')}`
    return pathToFileURL(value).href
  }

  contains(parent: FsTarget, child: FsTarget): boolean {
    const left = remoteMeta(parent), right = remoteMeta(child)
    if (!left && !right) return super.contains(parent, child)
    if (!left || !right || left.node !== right.node || left.project !== right.project) return false
    const parentRelative = left.relative || ''
    const childRelative = right.relative || ''
    return childRelative === parentRelative || parentRelative === '' || childRelative.startsWith(`${parentRelative}/`)
  }

  private async maybeSyncSource(target: RemoteMeta, signal?: AbortSignal) {
    if (!target.sourcePath || !target.sourceProject || target.relative === '' || signal?.aborted) return
    const existing = await requestFilesystem(target.node, 'fs-stat', 'fs-stat-result', { project: target.project, path: target.relative }) as { info?: RemoteInfo }
    if (existing.info) return
    const result = await syncFileOnNode(target.node, target.project, target.relative)
    if (result.skipped && result.reason === 'symbolic link') return
  }

  async stat(target: FsTarget, signal?: AbortSignal): Promise<FsInfo | undefined> {
    const meta = remoteMeta(target)
    if (!meta) return super.stat(target, signal)
    if (signal?.aborted) throw new FsError('stat aborted', 'FS_ABORTED')
    try {
      await this.maybeSyncSource(meta, signal)
      const result = await requestFilesystem(meta.node, 'fs-stat', 'fs-stat-result', { project: meta.project, path: meta.relative }) as { info?: RemoteInfo }
      if (signal?.aborted) throw new FsError('stat aborted', 'FS_ABORTED')
      return result.info ? { version: remoteVersion(result.info.version), type: result.info.type, ...(result.info.size !== undefined ? { size: result.info.size } : {}) } : undefined
    } catch (error) { throw asFsError(error, `无法读取 执行节点文件元数据: ${target.displayPath}`) }
  }

  async lstat(pathInput: string, opts?: { cwd?: string }, signal?: AbortSignal): Promise<FsPathInfo | undefined> {
    const node = this.requireActiveNode()
    if (!node) return super.lstat(pathInput, opts, signal)
    const spec = await this.locate(pathInput, opts?.cwd, node)
    if (!spec) return super.lstat(pathInput, opts, signal)
    try {
      const result = await requestFilesystem(node, 'fs-lstat', 'fs-lstat-result', { project: spec.project, path: spec.relative }) as { info?: FsPathInfo }
      if (signal?.aborted) throw new FsError('lstat aborted', 'FS_ABORTED')
      return result.info ? { version: remoteVersion(result.info.version), type: result.info.type, ...(result.info.size !== undefined ? { size: result.info.size } : {}) } : undefined
    } catch (error) { throw asFsError(error, `无法检查 执行节点路径: ${pathInput}`) }
  }

  async readText(target: FsTarget, signal?: AbortSignal): Promise<string> {
    let output = ''
    for await (const text of await this.streamText(target, signal)) output += text
    return output
  }

  async readBytes(target: FsTarget, signal: AbortSignal | undefined, maxBytes: number): Promise<Uint8Array> {
    const meta = remoteMeta(target)
    if (!meta) {
      const parent = (Object.getPrototypeOf(SandboxedFileSystem.prototype) as any).readBytes
      if (typeof parent !== 'function') throw new FsError('raw-byte file reads are not available in this DSH version', 'FS_IO_ERROR')
      return parent.call(this, target, signal, maxBytes)
    }
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new FsError('maxBytes must be a non-negative safe integer', 'FS_IO_ERROR')
    const info = await this.stat(target, signal)
    if (!info) throw new FsError(`cannot read "${target.displayPath}": not found`, 'FS_NOT_FOUND')
    if (info.type !== 'file') throw new FsError(`cannot read "${target.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
    const tooLarge = () => new FsError(`cannot read "${target.displayPath}": exceeds the ${maxBytes}-byte limit`, 'FS_TOO_LARGE' as ConstructorParameters<typeof FsError>[1])
    if ((info.size ?? 0) > maxBytes) throw tooLarge()
    const chunks: Uint8Array[] = []
    let size = 0
    try {
      const stream = streamFilesystemRead(meta.node, { project: meta.project, path: meta.relative, range: true, offset: 0, length: maxBytes + 1 }, signal)
      for await (const chunk of stream) {
        size += chunk.byteLength
        if (size > maxBytes) throw tooLarge()
        chunks.push(chunk)
      }
      return Buffer.concat(chunks.map(chunk => Buffer.from(chunk)), size)
    } catch (error) { throw asFsError(error, `cannot read bytes from "${target.displayPath}"`) }
  }

  async readByteRange(target: FsTarget, range: { offset: number; length: number }, signal?: AbortSignal): Promise<Uint8Array> {
    const meta = remoteMeta(target)
    if (!meta) {
      const parent = (Object.getPrototypeOf(SandboxedFileSystem.prototype) as any).readByteRange
      if (typeof parent !== 'function') throw new FsError('byte-range reads are not available in this DSH version', 'FS_IO_ERROR')
      return parent.call(this, target, range, signal)
    }
    if (!Number.isSafeInteger(range?.offset) || range.offset < 0 || !Number.isSafeInteger(range?.length) || range.length < 0) throw new FsError('byte range must use non-negative safe integers', 'FS_IO_ERROR')
    await this.maybeSyncSource(meta, signal)
    const chunks: Uint8Array[] = []
    let size = 0
    try {
      const stream = streamFilesystemRead(meta.node, { project: meta.project, path: meta.relative, range: true, offset: range.offset, length: range.length }, signal)
      for await (const chunk of stream) { chunks.push(chunk); size += chunk.byteLength }
      return Buffer.concat(chunks.map(chunk => Buffer.from(chunk)), size)
    } catch (error) { throw asFsError(error, `cannot read byte range from "${target.displayPath}"`) }
  }

  async streamText(target: FsTarget, signal?: AbortSignal): Promise<AsyncIterable<string>> {
    const meta = remoteMeta(target)
    if (!meta) return super.streamText(target, signal)
    await this.maybeSyncSource(meta, signal)
    const bytes = streamFilesystemRead(meta.node, { project: meta.project, path: meta.relative }, signal)
    const displayPath = target.displayPath
    return this.decodeRemoteText(bytes, displayPath)
  }

  private async *decodeRemoteText(bytes: AsyncIterable<Uint8Array>, displayPath: string): AsyncIterable<string> {
    const decoder = new TextDecoder('utf-8', { fatal: true })
    try {
      for await (const chunk of bytes) {
        const text = decoder.decode(chunk, { stream: true })
        if (text.includes('\0')) throw new FsError(`cannot read "${displayPath}": binary file`, 'FS_NOT_TEXT')
        if (text) yield text
      }
      const tail = decoder.decode()
      if (tail.includes('\0')) throw new FsError(`cannot read "${displayPath}": binary file`, 'FS_NOT_TEXT')
      if (tail) yield tail
    } catch (error) {
      if (error instanceof FsError) throw error
      if (error instanceof TypeError) throw new FsError(`cannot read "${displayPath}": invalid UTF-8 or binary file`, 'FS_NOT_TEXT')
      throw asFsError(error, `cannot read "${displayPath}"`)
    }
  }

  async listDir(target: FsTarget, signal?: AbortSignal): Promise<FsDirEntry[]> {
    const meta = remoteMeta(target)
    if (!meta) return super.listDir(target, signal)
    try {
      const result = await requestFilesystem(meta.node, 'fs-list', 'fs-list-result', { project: meta.project, path: meta.relative }) as { entries: RemoteEntry[] }
      if (signal?.aborted) throw new FsError('list directory aborted', 'FS_ABORTED')
      return (result.entries || []).map(entry => {
        const relative = meta.relative ? `${meta.relative}/${entry.name}` : entry.name
        const child: RemoteTarget = {
          targetKey: FsTargetKey(`whimfs:${meta.node}:${meta.project}:${relative}`),
          displayPath: entry.path,
          remote: {
            ...meta,
            relative,
            remotePath: entry.path,
            hostPath: meta.hostPath ? path.join(meta.hostPath, entry.name) : undefined,
            sourcePath: meta.sourceProject ? path.join(meta.sourceProject, ...relative.split('/')) : undefined,
          },
        }
        return {
          name: entry.name,
          type: entry.type,
          target: child,
          ...(entry.version ? { version: remoteVersion(entry.version) } : {}),
          ...(entry.size !== undefined ? { size: entry.size } : {}),
        }
      })
    } catch (error) { throw asFsError(error, `无法列出 执行节点目录: ${target.displayPath}`) }
  }

  async writeText(target: FsTarget, content: string, expected?: FsWriteIntent, signal?: AbortSignal, sandboxPolicy?: SandboxExecutionPolicy): Promise<FsWriteOutcome> {
    const meta = remoteMeta(target)
    if (!meta) {
      refuseHostMutation(target.displayPath)
      return super.writeText(target, content, expected, signal, sandboxPolicy)
    }
    this.assertRemoteWrite(meta, target, sandboxPolicy)
    if (signal?.aborted) throw new FsError('write aborted', 'FS_ABORTED')
    const bytes = Buffer.from(content, 'utf8')
    const start = await requestFilesystem(meta.node, 'fs-write-start', 'fs-write-ready', {
      project: meta.project,
      path: meta.relative,
      size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      intent: expected?.kind || '',
      version: expected?.kind === 'replaceIfVersion' ? expected.version : '',
    }) as { id: string }
    try {
      for (let offset = 0; offset < bytes.length; offset += TRANSFER_CHUNK_BYTES) {
        if (signal?.aborted) throw new FsError('write aborted', 'FS_ABORTED')
        await sendFilesystemFrame(meta.node, { type: 'fs-write-chunk', id: start.id, data: bytes.subarray(offset, offset + TRANSFER_CHUNK_BYTES).toString('base64') })
      }
      const result = await requestFilesystem(meta.node, 'fs-write-end', 'fs-write-result', { id: start.id }) as { write: { operation: 'create' | 'update'; version: string; before: string | null } }
      return { operation: result.write.operation, version: remoteVersion(result.write.version), before: result.write.before ?? null, after: normalizeLineEndings(content) }
    } catch (error) { throw asFsError(error, `无法写入 执行节点文件: ${target.displayPath}`) }
  }

  async editText(target: FsTarget, edit: FsEditRequest, expected?: { version: FsVersion }, signal?: AbortSignal, sandboxPolicy?: SandboxExecutionPolicy): Promise<FsEditOutcome> {
    const meta = remoteMeta(target)
    if (!meta) {
      refuseHostMutation(target.displayPath)
      return super.editText(target, edit, expected, signal, sandboxPolicy)
    }
    this.assertRemoteWrite(meta, target, sandboxPolicy)
    if (signal?.aborted) throw new FsError('edit aborted', 'FS_ABORTED')
    try {
      const version = await this.mutationVersion('edit', target, meta, expected, signal)
      const original = await this.readText(target, signal)
      const before = normalizeLineEndings(original)
      const oldText = normalizeLineEndings(edit.oldString)
      const newText = normalizeLineEndings(edit.newString)
      if (!oldText) throw new FsError('old_string must be a non-empty string', 'FS_EDIT_NOT_FOUND')
      let count = 0
      for (let index = 0; (index = before.indexOf(oldText, index)) !== -1; index += oldText.length) count++
      if (!count) throw new FsError(`old_string was not found in "${target.displayPath}"`, 'FS_EDIT_NOT_FOUND')
      if (count > 1 && !edit.replaceAll) throw new FsError(`old_string matched ${count} times in "${target.displayPath}"; provide a more specific old_string or set replace_all to true`, 'FS_AMBIGUOUS_EDIT')
      const after = edit.replaceAll ? before.split(oldText).join(newText) : before.replace(oldText, newText)
      const content = preserveLineEndings(original, after)
      const outcome = await this.writeText(target, content, { kind: 'replaceIfVersion', version }, signal, sandboxPolicy)
      return { version: outcome.version, before, after }
    } catch (error) { throw asFsError(error, `无法编辑 执行节点文件: ${target.displayPath}`) }
  }

  async patchText(target: FsTarget, hunks: readonly PatchHunk[], expected?: { version: FsVersion }, signal?: AbortSignal, sandboxPolicy?: SandboxExecutionPolicy): Promise<FsEditOutcome> {
    const meta = remoteMeta(target)
    if (!meta) {
      refuseHostMutation(target.displayPath)
      const parent = (Object.getPrototypeOf(WhimRemoteFileSystem.prototype) as any).patchText
      if (typeof parent !== 'function') throw new FsError('patch operations are not available in this DSH version', 'FS_IO_ERROR')
      return parent.call(this, target, hunks, expected, signal, sandboxPolicy)
    }
    this.assertRemoteWrite(meta, target, sandboxPolicy)
    try {
      const version = await this.mutationVersion('patch', target, meta, expected, signal)
      const original = await this.readText(target, signal)
      const before = normalizeLineEndings(original)
      const { applyHunks } = await import('@deepseek-ai/dsh-fs-patch')
      const applied = applyHunks(before, hunks)
      if (applied.ok === false) {
        throw new FsError(`patch mismatch in "${target.displayPath}" at patch line ${applied.failure.hunkLineNumber} (${applied.failure.stage})`, 'FS_PATCH_MISMATCH' as ConstructorParameters<typeof FsError>[1])
      }
      const after = applied.after
      const content = preserveLineEndings(original, after)
      const outcome = await this.writeText(target, content, { kind: 'replaceIfVersion', version }, signal, sandboxPolicy)
      return { version: outcome.version, before, after }
    } catch (error) { throw asFsError(error, `无法在 执行节点应用文件补丁: ${target.displayPath}`) }
  }

  async deleteFile(target: FsTarget, expected?: { version: FsVersion }, signal?: AbortSignal, sandboxPolicy?: SandboxExecutionPolicy): Promise<{ before: string | null }> {
    const meta = remoteMeta(target)
    if (!meta) {
      refuseHostMutation(target.displayPath)
      const parent = (Object.getPrototypeOf(WhimRemoteFileSystem.prototype) as any).deleteFile
      if (typeof parent !== 'function') throw new FsError('file deletion is not available in this DSH version', 'FS_IO_ERROR')
      return parent.call(this, target, expected, signal, sandboxPolicy)
    }
    this.assertRemoteWrite(meta, target, sandboxPolicy)
    if (signal?.aborted) throw new FsError('delete aborted', 'FS_ABORTED')
    try {
      const version = await this.mutationVersion('delete', target, meta, expected, signal)
      const result = await requestFilesystem(meta.node, 'fs-delete', 'fs-delete-result', {
        project: meta.project,
        path: meta.relative,
        version,
      }) as { delete?: { before?: string | null } }
      return { before: result.delete?.before ?? null }
    } catch (error) { throw asFsError(error, `无法删除 执行节点文件: ${target.displayPath}`) }
  }

  override async moveFile(...args: Parameters<SandboxedFileSystem['moveFile']>) {
    const [source, destination] = args
    if (remoteMeta(source) || remoteMeta(destination)) {
      throw new FsError('本地执行暂不支持移动或重命名文件', 'FS_IO_ERROR')
    }
    refuseHostMutation(destination.displayPath)
    return super.moveFile(...args)
  }

  private async mutationVersion(
    action: 'edit' | 'patch' | 'delete',
    target: FsTarget,
    meta: RemoteMeta,
    expected?: { version: FsVersion },
    signal?: AbortSignal,
  ): Promise<FsVersion> {
    await this.maybeSyncSource(meta, signal)
    const info = await this.stat(target, signal)
    if (info && info.type !== 'file') {
      throw new FsError(`cannot ${action} "${target.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
    }
    if (!info || (expected && expected.version !== info.version)) {
      throw new FsError(`cannot ${action} "${target.displayPath}": file changed since it was read`, 'FS_STALE_VERSION')
    }
    return info.version
  }

  private assertRemoteWrite(meta: RemoteMeta, target: FsTarget, policy?: SandboxExecutionPolicy) {
    if (!policy || policy.mode === 'danger-full-access') return
    if (policy.mode === 'read-only') throw new FsError(`cannot write "${target.displayPath}": file access denied under read-only mode`, 'FS_SANDBOX_DENIED')
    const workspaceRoot = policy.workspaceRoot
    const candidate = meta.hostPath
    if (!candidate || !workspaceRoot || !isWithinDirectory(path.resolve(workspaceRoot), path.resolve(candidate))) {
      throw new FsError(`cannot write "${target.displayPath}": file access denied under workspace-write mode`, 'FS_SANDBOX_DENIED')
    }
  }
}
