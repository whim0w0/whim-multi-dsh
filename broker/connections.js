import { WebSocketServer, WebSocket } from 'ws'
import { randomUUID, timingSafeEqual } from 'node:crypto'

export const FILE_CHUNK_BYTES = 256 * 1024
const MAX_FRAME = 8 * 1024 * 1024
// Ping each peer every 25s; terminate peers that miss the next heartbeat.
const HEARTBEAT_MS = 25000

const pending = new Map()
const nodes = new Map()
const controllers = new Set()
// Local execution belongs to a live controller socket, not just its client ID.
// A page may disappear before its release frame or close code reaches us.
let executionControllerId
let executionControllerSocket
let localExecutionIntent = { enabled: false, node: '' }
let server
let heartbeat
let sharedToken = ''

function sameSecret(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

function send(ws, value) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(value))
}

export function sendFrame(ws, value) {
  return new Promise((resolve, reject) => {
    if (ws.readyState !== WebSocket.OPEN) return reject(new Error('Remote node disconnected'))
    ws.send(JSON.stringify(value), error => error ? reject(error) : resolve())
  })
}

function publishNodes() {
  const list = listNodes()
  for (const ws of controllers) send(ws, { type: 'nodes', nodes: list })
}

function removeNode(id, ws) {
  for (const [rid, item] of pending) {
    if (item.socket !== ws) continue
    clearTimeout(item.timer)
    item.reject(new Error(`Remote node "${id}" disconnected`))
    pending.delete(rid)
  }
  if (nodes.get(id) !== ws) return
  nodes.delete(id)
  publishNodes()
}

function registerPeer(ws, message) {
  if (!sharedToken || !sameSecret(message.token, sharedToken)) {
    ws.close(1008, 'Unauthorized')
    return
  }
  if (message.type === 'relay-agent' && typeof message.node === 'string' && /^[\w.-]{1,64}$/.test(message.node)) {
    const node = message.node
    nodes.get(node)?.close(4001, 'Replaced')
    ws.role = 'relay-agent'
    ws.node = node
    nodes.set(node, ws)
    send(ws, { type: 'ready', node })
    publishNodes()
    return
  }
  if (message.type === 'controller' && typeof message.clientId === 'string') {
    ws.role = 'controller'
    ws.clientId = message.clientId
    controllers.add(ws)
    send(ws, { type: 'nodes', nodes: listNodes() })
    applyControllerState(ws, message, true)
    return
  }
  ws.close(1008, 'Invalid role')
}

function handleAgentReply(ws, message) {
  const request = pending.get(message.id)
  if (!request || request.socket !== ws || nodes.get(ws.node) !== ws) return
  if (request.onMessage) {
    request.onMessage(message)
    return
  }
  if (request.expected !== message.type) return

  clearTimeout(request.timer)
  pending.delete(message.id)
  if (message.error) {
    const error = new Error(String(message.error))
    if (typeof message.code === 'string') error.code = message.code
    request.reject(error)
  } else {
    request.resolve(message)
  }
}

function onMessage(ws, raw) {
  let message
  try {
    message = JSON.parse(raw.toString())
  } catch {
    return
  }
  if (!message || typeof message !== 'object') return
  if (!ws.role) {
    registerPeer(ws, message)
  } else if (ws.role === 'controller' && message.type === 'controller-state') {
    applyControllerState(ws, message)
  } else if (ws.role === 'relay-agent' && typeof message.id === 'string') {
    handleAgentReply(ws, message)
  }
}

function applyControllerState(ws, m, initial = false) {
  const node = typeof m.node === 'string' ? m.node : ''
  const requested = m.enabled === true && Boolean(node)
  const enabled = requested && isNodeConnected(node)
  if (m.requireOnline === true && !enabled) {
    send(ws, { type: 'local-state', enabled: false, node: '', nodes: listNodes() })
    return
  }
  const clearsSelectedNode = !initial && !requested && node === localExecutionIntent.node
  if (requested || !executionControllerId || executionControllerId === ws.clientId || clearsSelectedNode) {
    localExecutionIntent = { enabled: requested, node: requested ? node : '' }
    executionControllerId = requested ? ws.clientId : undefined
    executionControllerSocket = requested ? ws : undefined
  }
  ws.localEnabled = enabled
  ws.node = node
  send(ws, { type: 'local-state', enabled, node: enabled ? node : '', nodes: listNodes() })
}

export function chooseNode(node) {
  const target = localExecutionSelection() || node
  if (!target) throw Error('No node selected. Enable 本地执行 in the DSH browser or provide a node id.')
  return exactNode(target)
}

export function waitForAgent(ws, node, id, expected, payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    if (ws.readyState !== WebSocket.OPEN) return reject(new Error(`Remote node "${node}" is not connected`))
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`Timed out waiting for ${expected} from node "${node}"`))
    }, timeoutMs)
    pending.set(id, { socket: ws, expected, timer, resolve, reject })
    if (payload) ws.send(JSON.stringify(payload), error => {
      if (!error) return
      clearTimeout(timer)
      pending.delete(id)
      reject(error)
    })
  })
}

export function requestFilesystem(node, type, expected, payload, timeoutMs = 60000) {
  const ws = nodes.get(node)
  if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error(`Remote node "${node}" is not connected`))
  const id = typeof payload?.id === 'string' ? payload.id : randomUUID()
  return waitForAgent(ws, node, id, expected, { ...payload, type, id }, timeoutMs)
}

export function streamFilesystemRead(node, payload, signal) {
  const ws = nodes.get(node)
  if (!ws || ws.readyState !== WebSocket.OPEN) throw new Error(`Remote node "${node}" is not connected`)
  const id = randomUUID()
  const chunks = []
  let ended = false
  let failure
  let wake
  let timer
  const notify = () => {
    const callback = wake
    wake = undefined
    callback?.()
  }
  const clear = () => {
    clearTimeout(timer)
    pending.delete(id)
    signal?.removeEventListener('abort', abort)
  }
  const finish = error => {
    failure = error
    ended = true
    clear()
    notify()
  }
  const touch = () => {
    clearTimeout(timer)
    timer = setTimeout(() => finish(new Error(`Timed out waiting for file data from node "${node}"`)), 120000)
  }
  const abort = () => finish(Object.assign(new Error('remote file read aborted'), { name: 'AbortError' }))
  const item = {
    socket: ws,
    timer: undefined,
    onMessage(message) {
      touch()
      if (message.type === 'fs-read-chunk') {
        try {
          chunks.push(Buffer.from(String(message.data || ''), 'base64'))
          notify()
        } catch {
          finish(new Error('Invalid remote file chunk'))
        }
      } else if (message.type === 'fs-read-end') {
        finish()
      } else if (message.type === 'fs-read-error') {
        const error = new Error(String(message.error || 'Remote file read failed'))
        if (typeof message.code === 'string') error.code = message.code
        finish(error)
      }
    },
    reject: finish,
  }
  pending.set(id, item)
  touch()
  if (signal?.aborted) abort()
  else signal?.addEventListener('abort', abort, { once: true })
  if (!ended) sendFrame(ws, { ...payload, type: 'fs-read', id }).catch(item.reject)
  return {
    async *[Symbol.asyncIterator]() {
      try {
        while (true) {
          if (chunks.length) {
            yield chunks.shift()
            continue
          }
          if (failure) throw failure
          if (ended) return
          await new Promise(resolve => { wake = resolve })
        }
      } finally { clear() }
    },
  }
}

function attachBrokerConnection(ws) {
  ws.role = null
  ws.alive = true
  ws.on('pong', () => { ws.alive = true })
  ws.on('error', () => ws.terminate())
  ws.on('message', raw => onMessage(ws, raw))
  ws.on('close', () => {
    if (ws.role === 'relay-agent') removeNode(ws.node, ws)
    if (ws.role === 'controller') {
      controllers.delete(ws)
      // pagehide is best effort; ordinary close and heartbeat termination must
      // release this socket's selection too. Ignore a superseded socket closing.
      if (executionControllerSocket === ws) {
        executionControllerId = undefined
        executionControllerSocket = undefined
        localExecutionIntent = { enabled: false, node: '' }
      }
    }
  })
}

export function startConnections(token) {
  if (server) {
    setBrokerToken(token)
    return server
  }
  sharedToken = typeof token === 'string' ? token.trim() : ''
  server = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME })
  server.on('connection', attachBrokerConnection)
  heartbeat = setInterval(() => {
    for (const ws of server.clients) {
      if (ws.readyState !== WebSocket.OPEN) continue
      if (!ws.alive) {
        ws.terminate()
        continue
      }
      ws.alive = false
      ws.ping()
    }
  }, HEARTBEAT_MS)
  heartbeat.unref()
  return server
}

export function handleBrokerUpgrade(request, socket, head) {
  if (!server) {
    socket.destroy()
    return
  }
  server.handleUpgrade(request, socket, head, ws => server.emit('connection', ws, request))
}

export function setBrokerToken(token) {
  if (typeof token !== 'string') throw Error('Shared token must be a string')
  const next = token.trim()
  if (next === sharedToken) return
  sharedToken = next
  if (server) {
    for (const ws of server.clients) ws.close(1008, 'Shared token changed')
  }
}

export function closeBroker() {
  const closing = server
  server = undefined
  clearInterval(heartbeat)
  heartbeat = undefined
  sharedToken = ''
  executionControllerId = undefined
  executionControllerSocket = undefined
  localExecutionIntent = { enabled: false, node: '' }
  if (!closing) return
  for (const ws of closing.clients) ws.close(1001, 'Broker stopped')
  closing.close()
}

export function listNodes() {
  return [...nodes.keys()].filter(isNodeConnected)
}

export function preferredNode() {
  const node = localExecutionSelection()
  return isNodeConnected(node) ? node : undefined
}

export function localExecutionSelection() { return localExecutionIntent.enabled ? localExecutionIntent.node : undefined }

export function localExecutionState() {
  const { enabled, node } = localExecutionIntent
  return { enabled, node, connected: enabled && isNodeConnected(node) }
}

export function isNodeConnected(node) { return nodes.get(node)?.readyState === WebSocket.OPEN }

export function sendFilesystemFrame(node, payload) {
  const { ws } = exactNode(node)
  return sendFrame(ws, payload)
}

export function exactNode(node) {
  const ws = nodes.get(node)
  if (!ws || ws.readyState !== WebSocket.OPEN) throw new Error(`Remote node "${node}" is not connected`)
  return { target: node, ws }
}

export function executeOnNode(node, project, command, workdir, timeoutMs) {
  const { target, ws } = chooseNode(node)
  const id = randomUUID()
  return waitForAgent(ws, target, id, 'result', { type: 'exec', id, project, command, workdir, timeoutMs }, timeoutMs + 5000).then(message => message.result)
}
