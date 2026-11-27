import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readdir, realpath } from 'node:fs/promises'
import path from 'node:path'
import { chooseNode, exactNode, FILE_CHUNK_BYTES, sendFrame, waitForAgent } from './connections.js'
import { isWithinDirectory, validFolderName } from './project-paths.js'

async function sourceRoot(configuredSourceRoot) {
  const configured = configuredSourceRoot || process.env.WHIM_DSH_SOURCE_ROOT
  if (!configured) throw new Error('Set WHIM_DSH_SOURCE_ROOT on A to the directory containing the candidate project folders')
  const root = await realpath(configured)
  const info = await lstat(root)
  if (!info.isDirectory()) throw new Error('WHIM_DSH_SOURCE_ROOT must be a directory')
  return root
}

async function sourceProjectDirectory(configuredSourceRoot, project, missingMessage) {
  const root = await sourceRoot(configuredSourceRoot)
  const projectPath = path.join(root, project)
  const info = await lstat(projectPath).catch(() => undefined)
  if (!info?.isDirectory() || info.isSymbolicLink()) throw new Error(missingMessage)

  const dir = await realpath(projectPath)
  if (!isWithinDirectory(root, dir)) throw new Error('Project folder escapes WHIM_DSH_SOURCE_ROOT')
  return dir
}

export async function listProjects(configuredSourceRoot) {
  const root = await sourceRoot(configuredSourceRoot)
  const entries = await readdir(root, { withFileTypes: true })
  const folders = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const dir = path.join(root, entry.name)
    const realDir = await realpath(dir)
    if (!isWithinDirectory(root, realDir)) continue
    const children = await readdir(realDir, { withFileTypes: true })
    folders.push({
      project: entry.name,
      entries: children.slice(0, 30).map(child => `${child.isDirectory() ? 'dir' : child.isFile() ? 'file' : 'other'}: ${child.name}`),
      omittedEntries: Math.max(0, children.length - 30),
    })
  }
  return folders.sort((a, b) => a.project.localeCompare(b.project))
}

async function enumerateFiles(projectDir) {
  const files = []
  async function visit(dir, relativeDir = '') {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const relative = relativeDir ? `${relativeDir}/${entry.name}` : entry.name
      if (entry.name.includes('\\') || entry.name.includes(':')) throw new Error(`Unsupported cross-platform file name: ${relative}`)
      const full = path.join(dir, entry.name)
      const info = await lstat(full)
      if (info.isSymbolicLink()) continue
      if (info.isDirectory()) await visit(full, relative)
      else if (info.isFile()) files.push({ relative, full, size: info.size, mode: info.mode & 0o777 })
    }
  }
  await visit(projectDir)
  return files.sort((a, b) => a.relative.localeCompare(b.relative))
}

async function hashFile(file) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

async function syncOneFile(ws, node, project, projectDir, file) {
  if (file.relative.includes('\\') || file.relative.includes(':')) throw new Error(`Unsupported cross-platform file name: ${file.relative}`)
  const sourceReal = await realpath(file.full)
  // Re-check that the path still resolves below the selected source project before reading it.
  if (!isWithinDirectory(projectDir, sourceReal)) throw new Error(`Source file escaped project folder: ${file.relative}`)
  const digest = await hashFile(sourceReal)
  const id = randomUUID()
  const ready = await waitForAgent(ws, node, id, 'sync-ready', {
    type: 'sync-start', id, project, path: file.relative, size: file.size, mode: file.mode, sha256: digest,
  }, 60000)
  if (ready.skip) return { skipped: true, bytes: 0 }
  let sent = 0
  for await (const chunk of createReadStream(sourceReal, { highWaterMark: FILE_CHUNK_BYTES })) {
    const data = chunk.toString('base64')
    await sendFrame(ws, { type: 'sync-chunk', id, data })
    sent += chunk.length
  }
  const result = await waitForAgent(ws, node, id, 'sync-result', { type: 'sync-end', id }, 60000)
  return { skipped: false, bytes: Number(result.bytes) || sent }
}

export async function syncProject(configuredSourceRoot, node, project) {
  if (!validFolderName(project)) throw new Error('project must be one folder name')
  const { target, ws } = chooseNode(node)
  const projectDir = await sourceProjectDirectory(
    configuredSourceRoot, project, `Project folder "${project}" is not a direct directory under WHIM_DSH_SOURCE_ROOT`,
  )
  const files = await enumerateFiles(projectDir)
  let transferredFiles = 0
  let skippedFiles = 0
  let bytes = 0
  for (const file of files) {
    const outcome = await syncOneFile(ws, target, project, projectDir, file)
    if (outcome.skipped) {
      skippedFiles++
    } else {
      transferredFiles++
      bytes += outcome.bytes
    }
  }
  return { node: target, project, files: files.length, transferredFiles, skippedFiles, bytes, deletedOnTarget: 0 }
}

export async function syncFile(configuredSourceRoot, node, project, relative) {
  if (!validFolderName(project) || typeof relative !== 'string' || relative.includes('\\') || relative.includes(':') || relative.startsWith('/')) throw new Error('invalid remote project file path')
  const segments = relative.split('/')
  if (!relative || segments.some(part => !part || part === '.' || part === '..')) throw new Error('invalid remote project file path')
  const { ws } = exactNode(node)
  const projectDir = await sourceProjectDirectory(
    configuredSourceRoot, project, `Project folder "${project}" is unavailable under WHIM_DSH_SOURCE_ROOT`,
  )
  const full = path.join(projectDir, ...segments)
  if (!isWithinDirectory(projectDir, full)) throw new Error('Source file escapes selected project folder')
  let current = projectDir
  for (const segment of segments) {
    current = path.join(current, segment)
    const info = await lstat(current).catch(() => undefined)
    if (!info) return { node, project, path: relative, missing: true }
    if (info.isSymbolicLink()) return { node, project, path: relative, skipped: true, reason: 'symbolic link' }
    if (current !== full && !info.isDirectory()) return { node, project, path: relative, missing: true }
    if (current === full && !info.isFile()) return { node, project, path: relative, skipped: true, reason: 'not a regular file' }
  }
  const info = await lstat(full)
  const file = { relative, full, size: info.size, mode: info.mode & 0o777 }
  const outcome = await syncOneFile(ws, node, project, projectDir, file)
  return { node, project, path: relative, ...outcome }
}
