import { createHash, randomUUID } from 'node:crypto'
import { chooseNode, FILE_CHUNK_BYTES, requestFilesystem, sendFilesystemFrame, streamFilesystemRead } from './connections.js'
import { validateRemotePath } from './project-paths.js'

const MAX_DIRECT_FILE_BYTES = 8 * 1024 * 1024

async function remoteInfo(node, project, relative) {
  const result = await requestFilesystem(node, 'fs-stat', 'fs-stat-result', { project, path: relative })
  return result.info
}

async function readRemoteText(node, project, relative, info, maxBytes) {
  if (!info || info.type !== 'file') throw new Error(`Remote path is not a regular file: ${relative}`)
  if (Number(info.size) > maxBytes) throw new Error(`Remote file is ${info.size} bytes; read limit is ${maxBytes} bytes`)
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let text = ''
  let bytes = 0
  for await (const chunk of streamFilesystemRead(node, { project, path: relative })) {
    bytes += chunk.byteLength
    if (bytes > maxBytes) throw new Error(`Remote file exceeded the ${maxBytes} byte read limit`)
    const decoded = decoder.decode(chunk, { stream: true })
    if (decoded.includes('\0')) throw new Error('Remote file is binary; text tools only support UTF-8 text files')
    text += decoded
  }
  const tail = decoder.decode()
  if (tail.includes('\0')) throw new Error('Remote file is binary; text tools only support UTF-8 text files')
  text += tail
  return { text, bytes }
}

function boundedReadSize(value) {
  const requested = Number(value)
  if (!Number.isFinite(requested) || requested <= 0) return 1024 * 1024
  return Math.min(Math.floor(requested), MAX_DIRECT_FILE_BYTES)
}

export async function remoteListOnNode(node, project, relative = '.') {
  const remotePath = validateRemotePath(project, relative, true)
  const { target } = chooseNode(node)
  const result = await requestFilesystem(target, 'fs-list', 'fs-list-result', { project, path: remotePath })
  return { node: target, project, path: remotePath || '.', entries: result.entries || [] }
}

export async function remoteReadOnNode(node, project, relative, maxBytes) {
  const remotePath = validateRemotePath(project, relative)
  const { target } = chooseNode(node)
  const limit = boundedReadSize(maxBytes)
  const info = await remoteInfo(target, project, remotePath)
  const { text, bytes } = await readRemoteText(target, project, remotePath, info, limit)
  return { node: target, project, path: remotePath, bytes, version: info.version, content: text }
}

async function publishRemoteFile(target, project, remotePath, content, intent, version) {
  const bytes = Buffer.from(content, 'utf8')
  if (bytes.byteLength > MAX_DIRECT_FILE_BYTES) throw new Error(`Remote writes are limited to ${MAX_DIRECT_FILE_BYTES} bytes`)
  const id = randomUUID()
  const ready = await requestFilesystem(target, 'fs-write-start', 'fs-write-ready', {
    id, project, path: remotePath, size: bytes.byteLength,
    sha256: createHash('sha256').update(bytes).digest('hex'), intent, version,
  })
  if (ready.skip) return { node: target, project, path: remotePath, bytes: 0, skipped: true }
  for (let offset = 0; offset < bytes.length; offset += FILE_CHUNK_BYTES) {
    const data = bytes.subarray(offset, offset + FILE_CHUNK_BYTES).toString('base64')
    await sendFilesystemFrame(target, { type: 'fs-write-chunk', id, data })
  }
  const result = await requestFilesystem(target, 'fs-write-end', 'fs-write-result', { id })
  return { node: target, project, path: remotePath, bytes: bytes.byteLength, write: result.write }
}

export async function remoteWriteOnNode(node, project, relative, content, overwrite = false) {
  const remotePath = validateRemotePath(project, relative)
  if (typeof content !== 'string') throw new Error('content must be a string')
  const { target } = chooseNode(node)
  const info = await remoteInfo(target, project, remotePath)
  if (info && !overwrite) throw new Error(`Remote file already exists: ${remotePath}. Set overwrite=true to replace it.`)
  if (info && info.type !== 'file') throw new Error(`Remote path is not a regular file: ${remotePath}`)
  return publishRemoteFile(target, project, remotePath, content, info ? 'replaceIfVersion' : 'createIfAbsent', info?.version)
}

export async function remoteEditOnNode(node, project, relative, oldString, newString, replaceAll = false, maxBytes) {
  const remotePath = validateRemotePath(project, relative)
  if (typeof oldString !== 'string' || !oldString) throw new Error('oldString must be a non-empty string')
  if (typeof newString !== 'string') throw new Error('newString must be a string')
  const { target } = chooseNode(node)
  const info = await remoteInfo(target, project, remotePath)
  const limit = boundedReadSize(maxBytes)
  const { text: original, bytes } = await readRemoteText(target, project, remotePath, info, limit)
  const normalizedOriginal = original.replace(/\r\n/g, '\n')
  const oldText = oldString.replace(/\r\n/g, '\n')
  const newText = newString.replace(/\r\n/g, '\n')
  let count = 0
  let offset = 0
  while ((offset = normalizedOriginal.indexOf(oldText, offset)) !== -1) {
    count++
    offset += oldText.length
  }
  if (count === 0) throw new Error(`oldString was not found in ${remotePath}`)
  if (count > 1 && !replaceAll) throw new Error(`oldString occurs ${count} times in ${remotePath}; set replaceAll=true to replace every occurrence`)
  const edited = replaceAll ? normalizedOriginal.split(oldText).join(newText) : normalizedOriginal.replace(oldText, newText)
  const crlfCount = (original.match(/\r\n/g) || []).length
  const lfCount = (original.match(/(?<!\r)\n/g) || []).length
  const output = crlfCount > lfCount ? edited.replace(/\n/g, '\r\n') : edited
  const result = await publishRemoteFile(target, project, remotePath, output, 'replaceIfVersion', info.version)
  return { ...result, replaced: replaceAll ? count : 1, previousBytes: bytes }
}
