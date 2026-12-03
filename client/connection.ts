import { CONNECT_TIMEOUT_MS, openRelay } from './relay.js'

export type Settings = {
  agentAddress: string
  agentPort: string
  token: string
  node: string
  enabled: boolean
}

export type SettingsDraft = Pick<Settings, 'agentAddress' | 'agentPort' | 'token'>

export type Snapshot = {
  settings: Settings
  waiting: boolean
  connected: boolean
  nodes: string[]
  error: string
}

export type HostConfigForm = {
  getSnapshot(): { status?: string; writable?: boolean; revision?: number } | undefined
  subscribe(listener: () => void): () => void
  mutate(
    operations: readonly { op: 'set'; path: readonly string[]; value: unknown }[],
    expectedRevision?: number,
  ): Promise<boolean | void>
}

const STORAGE = 'whim-multi-dsh.browser.v1'
const RETRY_MS = 3000
const DISCONNECT_GRACE_MS = 5000
const RELEASE_MODE_CODE = 4000
const defaults: Settings = { agentAddress: '127.0.0.1', agentPort: '12345', token: '', node: '', enabled: false }

function readSettings(): Settings {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE) || '{}')
    return {
      agentAddress: saved.agentAddress || defaults.agentAddress,
      agentPort: String(saved.agentPort || defaults.agentPort),
      token: saved.token || '',
      node: '',
      enabled: false,
    }
  } catch {
    return { ...defaults }
  }
}

function brokerUrl() {
  const endpoint = new URL('/whim-agent', location.href)
  endpoint.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
  return endpoint.toString()
}

function agentRelayUrl(settings: SettingsDraft) {
  const address = settings.agentAddress.trim()
  const port = Number(settings.agentPort)
  if (!address || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('请输入有效的执行代理主机和端口')
  }
  const protocol = address.startsWith('wss://') ? 'wss:' : 'ws:'
  const hostname = address.replace(/^wss?:\/\//, '')
  if (!hostname || /[\s\\/@?#]/.test(hostname)) {
    throw new Error('请填写执行代理主机，端口请填写在端口栏')
  }
  const host = hostname.includes(':') && !hostname.startsWith('[') ? `[${hostname}]` : hostname
  return new URL(`${protocol}//${host}:${port}/relay`).href
}

function canConnect(settings: Settings) {
  return Boolean(settings.agentAddress && settings.agentPort && settings.token)
}

export function isLocalExecutionActive({ settings, connected, nodes }: Snapshot) {
  return settings.enabled && connected && nodes.includes(settings.node)
}

export function createConnection(hostConfigForm: HostConfigForm | undefined) {
  const clientId = globalThis.crypto?.randomUUID?.() ?? `browser-${Date.now()}-${Math.random().toString(16).slice(2)}`
  const listeners = new Set<() => void>()
  let snapshot: Snapshot = { settings: readSettings(), waiting: false, connected: false, nodes: [], error: '' }
  let socket: WebSocket | undefined
  let brokerNodes: string[] = []
  let controllerReady = false
  let controllerError = ''
  let controllerRetry: ReturnType<typeof setTimeout> | undefined
  let controllerTimeout: ReturnType<typeof setTimeout> | undefined
  let closeRelay: (() => void) | undefined
  let relayNode: string | undefined
  let relayError = ''
  let relayRetry: ReturnType<typeof setTimeout> | undefined
  let disconnectGrace: ReturnType<typeof setTimeout> | undefined
  let activationTimer: ReturnType<typeof setTimeout> | undefined
  let requestedNode: string | undefined
  let generation = 0
  let disposed = false
  let paused = false

  function publish(patch: Partial<Snapshot>) {
    if (disposed) return
    snapshot = { ...snapshot, ...patch }
    for (const listener of listeners) listener()
  }

  function deferDisconnected() {
    if (!snapshot.connected || disconnectGrace) return
    disconnectGrace = setTimeout(() => {
      disconnectGrace = undefined
      publish({ connected: false, nodes: [] })
    }, DISCONNECT_GRACE_MS)
  }

  function closeController(releaseMode = false) {
    const old = socket
    const ready = controllerReady
    socket = undefined
    controllerReady = false
    brokerNodes = []
    clearTimeout(controllerRetry)
    clearTimeout(controllerTimeout)
    if (releaseMode && old?.readyState === WebSocket.OPEN) {
      if (ready) old.send(JSON.stringify({ type: 'controller-state', enabled: false, node: '' }))
      old.close(RELEASE_MODE_CODE, 'Local execution off')
    } else {
      old?.close()
    }
  }

  function stopRelay() {
    generation++
    const old = closeRelay
    closeRelay = undefined
    relayNode = undefined
    clearTimeout(relayRetry)
    old?.()
  }

  function publishConnection() {
    const onlineNode = controllerReady && relayNode && brokerNodes.includes(relayNode) ? relayNode : undefined
    if (snapshot.waiting) {
      if (!requestedNode && onlineNode && socket?.readyState === WebSocket.OPEN) {
        requestedNode = onlineNode
        socket.send(JSON.stringify({ type: 'controller-state', enabled: true, node: requestedNode, requireOnline: true }))
      }
      return
    }
    if (!snapshot.settings.enabled) return
    if (!onlineNode) {
      deferDisconnected()
      publish({ error: relayError || controllerError })
      return
    }
    const { node } = snapshot.settings
    clearTimeout(disconnectGrace)
    disconnectGrace = undefined
    publish({ connected: true, nodes: [onlineNode], error: node !== onlineNode ? `节点 ${node} 尚未连接` : '' })
  }

  function connectController() {
    if (disposed || paused || socket || !(snapshot.waiting || snapshot.settings.enabled)) return
    clearTimeout(controllerRetry)

    function onDisconnect(error: string) {
      if (snapshot.waiting) {
        endSession(error)
        return
      }
      closeController()
      controllerError = error
      publishConnection()
      controllerRetry = setTimeout(connectController, RETRY_MS)
    }

    let ws: WebSocket
    try {
      ws = new WebSocket(brokerUrl())
    } catch {
      onDisconnect('无法打开 DSH 控制连接')
      return
    }
    socket = ws
    controllerTimeout = setTimeout(() => onDisconnect('连接 DSH 控制端超时'), CONNECT_TIMEOUT_MS)
    ws.onopen = () => {
      if (socket !== ws) return
      const { enabled, token, node } = snapshot.settings
      ws.send(JSON.stringify({ type: 'controller', token, clientId, enabled, node }))
    }
    ws.onmessage = ({ data }) => {
      if (socket !== ws || typeof data !== 'string') return
      let message: { type?: string; nodes?: unknown; enabled?: boolean; node?: string } | null
      try { message = JSON.parse(data) } catch { return }
      if (message?.type !== 'nodes' && message?.type !== 'local-state') return
      if (!Array.isArray(message.nodes)) return
      brokerNodes = message.nodes.filter((node): node is string => typeof node === 'string')
      if (message.type === 'local-state') {
        if (!controllerReady) {
          controllerReady = true
          clearTimeout(controllerTimeout)
          controllerError = ''
        } else if (snapshot.waiting && requestedNode) {
          if (message.enabled && message.node === requestedNode && relayNode === requestedNode && brokerNodes.includes(requestedNode)) {
            const settings = { ...snapshot.settings, node: requestedNode, enabled: true }
            clearActivation()
            publish({ settings, waiting: false, connected: true, nodes: [settings.node], error: '' })
          } else {
            endSession('DSH 未能启用该执行节点，请重试')
          }
          return
        }
      }
      publishConnection()
    }
    ws.onclose = ({ code }) => {
      if (socket === ws) onDisconnect(code === 1008 ? 'DSH 拒绝连接，请核对共享令牌' : 'DSH 控制连接已断开')
    }
  }

  function connectRelay() {
    if (disposed || paused || !(snapshot.waiting || snapshot.settings.enabled)) return
    clearTimeout(relayRetry)
    const attempt = ++generation

    function onDisconnect(error: string, replaced = false) {
      if (attempt !== generation) return
      if (snapshot.waiting) {
        endSession(error)
        return
      }
      stopRelay()
      relayError = error
      if (replaced) {
        clearTimeout(disconnectGrace)
        disconnectGrace = undefined
        publish({ error, connected: false, nodes: [] })
      } else {
        publishConnection()
        relayRetry = setTimeout(connectRelay, RETRY_MS)
      }
    }

    try {
      closeRelay = openRelay({
        agentUrl: agentRelayUrl(snapshot.settings),
        brokerUrl: brokerUrl(),
        token: snapshot.settings.token,
        onReady: node => {
          if (attempt !== generation) return
          relayNode = node
          relayError = ''
          publishConnection()
        },
        onDisconnect,
      })
    } catch {
      relayError = '无法打开执行代理连接，请检查地址、端口和浏览器网络权限'
      if (snapshot.waiting) endSession(relayError)
      else publishConnection()
    }
  }

  function startActivation() {
    controllerError = ''
    relayError = ''
    publish({ waiting: true, error: '' })
    activationTimer = setTimeout(() => endSession('连接超时，请检查执行代理和网络后重试'), CONNECT_TIMEOUT_MS)
    connectController()
    connectRelay()
  }

  async function save(draft: SettingsDraft) {
    const credentials: SettingsDraft = {
      agentAddress: draft.agentAddress.trim(), agentPort: draft.agentPort.trim(),
      token: draft.token.trim(),
    }
    try { agentRelayUrl(credentials) } catch {
      publish({ error: '请输入有效的执行代理主机和端口，地址可加 ws:// 或 wss:// 前缀' })
      return false
    }
    if (!credentials.token) {
      publish({ error: '共享令牌不能为空' })
      return false
    }
    const state = hostConfigForm?.getSnapshot()
    if (!hostConfigForm || state?.status !== 'ready' || !state.writable || typeof state.revision !== 'number') {
      publish({ error: 'DSH 插件配置暂不可写；请确认已启用 DSH 设置服务并刷新页面' })
      return false
    }
    // Changing the token can close every broker socket, so release our mode first.
    if (snapshot.settings.enabled && credentials.token !== snapshot.settings.token) endSession()
    try {
      const saved = await hostConfigForm.mutate([{ op: 'set', path: ['token'], value: credentials.token }], state.revision)
      if (saved === false) throw new Error('DSH 拒绝了配置写入，请刷新页面后重试')
    } catch (error) {
      publish({ error: `A 端 token 保存失败：${String(error)}` })
      return false
    }
    if (disposed) return false
    try {
      localStorage.setItem(STORAGE, JSON.stringify(credentials))
    } catch {
      publish({ error: '浏览器无法保存执行代理配置' })
      return false
    }
    endSession('', { ...credentials, node: '', enabled: false })
    return true
  }

  function toggle() {
    const { settings, waiting } = snapshot
    if (disposed || paused || waiting) return true
    if (settings.enabled) {
      endSession()
      return true
    }
    if (!canConnect(settings)) return false
    startActivation()
    return true
  }

  function clearActivation() {
    clearTimeout(activationTimer)
    activationTimer = undefined
    requestedNode = undefined
  }

  function endSession(error = '', settings = { ...snapshot.settings, enabled: false }) {
    const releaseMode = snapshot.settings.enabled || Boolean(requestedNode)
    clearActivation()
    clearTimeout(disconnectGrace)
    disconnectGrace = undefined
    closeController(releaseMode)
    stopRelay()
    publish({ settings, waiting: false, connected: false, nodes: [], error })
  }

  function onPageHide() {
    paused = true
    // Release the controller and forget the selected node before this page exits
    // (also applies when the browser puts the page into the back/forward cache).
    endSession('', { ...snapshot.settings, enabled: false, node: '' })
  }

  function onPageShow() {
    paused = false
  }

  function dispose() {
    window.removeEventListener('pagehide', onPageHide)
    window.removeEventListener('pageshow', onPageShow)
    endSession('', { ...snapshot.settings, enabled: false, node: '' })
    disposed = true
    listeners.clear()
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    start() {
      window.addEventListener('pagehide', onPageHide)
      window.addEventListener('pageshow', onPageShow)
    },
    save, toggle, cancelActivation: () => { if (snapshot.waiting) endSession() }, dispose,
  }
}

export type Connection = ReturnType<typeof createConnection>
