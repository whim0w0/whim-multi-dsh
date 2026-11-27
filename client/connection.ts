export type Settings = {
  agentAddress: string
  agentPort: string
  token: string
  node: string
  enabled: boolean
}

export type SettingsDraft = Omit<Settings, 'enabled'>

export type Snapshot = {
  settings: Settings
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
const PAIR_TIMEOUT_MS = 8000
const PAIR_HEARTBEAT_MS = 30000
const defaults: Settings = { agentAddress: '127.0.0.1', agentPort: '12345', token: '', node: '', enabled: false }

function readSettings(): Settings {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE) || '{}')
    return {
      agentAddress: saved.agentAddress || defaults.agentAddress,
      agentPort: String(saved.agentPort || defaults.agentPort),
      token: saved.token || '',
      node: saved.node || '',
      enabled: saved.enabled === true,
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

function pairingUrl(settings: SettingsDraft) {
  const address = settings.agentAddress.trim()
  const port = Number(settings.agentPort)
  if (!address || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('请输入有效的 B 端代理主机和端口')
  }
  const host = address.includes(':') && !address.startsWith('[') ? `[${address}]` : address
  const endpoint = new URL(`ws://${host}:${port}/pair`)
  if (endpoint.username || endpoint.password || endpoint.pathname !== '/pair') {
    throw new Error('B 端代理地址格式无效')
  }
  return endpoint.toString()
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
  let snapshot: Snapshot = { settings: readSettings(), connected: false, nodes: [], error: '' }
  let socket: WebSocket | undefined
  let confirmedSocket: WebSocket | undefined
  let pairingSocket: WebSocket | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  let disconnectGrace: ReturnType<typeof setTimeout> | undefined
  let pairHeartbeat: ReturnType<typeof setInterval> | undefined
  let generation = 0
  let disposed = false

  function publish(patch: Partial<Snapshot>) {
    if (disposed) return
    snapshot = { ...snapshot, ...patch }
    for (const listener of listeners) listener()
  }

  function persist(settings: Settings) {
    localStorage.setItem(STORAGE, JSON.stringify(settings))
    publish({ settings, error: '' })
  }

  function sendState() {
    const { enabled, node } = snapshot.settings
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: 'controller-state', enabled, node }))
    }
  }

  function deferDisconnected() {
    if (disconnectGrace) return
    disconnectGrace = setTimeout(() => {
      disconnectGrace = undefined
      if (confirmedSocket?.readyState !== WebSocket.OPEN) publish({ connected: false })
    }, DISCONNECT_GRACE_MS)
  }

  function pairAgent() {
    if (pairingSocket && pairingSocket.readyState !== WebSocket.CLOSED && pairingSocket.readyState !== WebSocket.CLOSING) {
      return Promise.reject(new Error('B 端代理配对正在进行'))
    }
    const endpoint = pairingUrl(snapshot.settings)
    return new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(endpoint)
      pairingSocket = ws
      let settled = false
      const timeout = setTimeout(() => finish(new Error('连接 B 端代理超时')), PAIR_TIMEOUT_MS)

      function finish(error?: Error) {
        if (settled) return
        settled = true
        clearTimeout(timeout)
        if (pairingSocket === ws) pairingSocket = undefined
        ws.close()
        if (error) reject(error)
        else resolve()
      }

      ws.onopen = () => ws.send(JSON.stringify({ type: 'pair', url: brokerUrl(), token: snapshot.settings.token }))
      ws.onmessage = event => {
        let message: { type?: string; error?: string } | null
        try { message = JSON.parse(String(event.data)) } catch {
          finish(new Error('B 端代理返回了无效响应'))
          return
        }
        if (message?.type === 'paired') finish()
        else if (message?.type === 'pair-error') finish(new Error(String(message.error || 'B 端配对失败')))
      }
      ws.onerror = () => finish(new Error('无法连接 B 端代理，请检查主机、端口和浏览器本地网络权限'))
      ws.onclose = () => finish(new Error('B 端代理已关闭连接'))
    })
  }

  function closeSockets() {
    const oldSocket = socket
    const oldPairing = pairingSocket
    socket = undefined
    confirmedSocket = undefined
    pairingSocket = undefined
    oldSocket?.close()
    oldPairing?.close()
  }

  function updateNodes(ws: WebSocket, data: unknown) {
    let message: { type?: string; nodes?: unknown } | null
    try { message = JSON.parse(String(data)) } catch { return }
    if (message?.type !== 'nodes' && message?.type !== 'local-state') return

    const nodes = Array.isArray(message.nodes)
      ? message.nodes.filter((item): item is string => typeof item === 'string')
      : snapshot.nodes
    const { enabled, node } = snapshot.settings
    confirmedSocket = ws
    clearTimeout(disconnectGrace)
    disconnectGrace = undefined
    publish({ connected: true, nodes, error: enabled && node && !nodes.includes(node) ? `节点 ${node} 尚未连接` : '' })
    if (message.type === 'nodes' && enabled && node && nodes.includes(node)) sendState()
  }

  async function connect() {
    if (disposed) return
    clearTimeout(retry)
    clearInterval(pairHeartbeat)
    const attempt = ++generation
    deferDisconnected()
    closeSockets()
    if (!canConnect(snapshot.settings)) {
      publish({ connected: false, nodes: [] })
      return
    }

    publish({ error: '' })
    try { await pairAgent() } catch (error) {
      if (attempt !== generation) return
      publish({ error: `B 端配对失败：${String(error)}` })
      retry = setTimeout(connect, RETRY_MS)
      return
    }
    if (attempt !== generation) return
    pairHeartbeat = setInterval(() => {
      if (pairingSocket || attempt !== generation) return
      // A temporary failure of the pairing listener leaves the active broker connection usable.
      void pairAgent().catch(() => {})
    }, PAIR_HEARTBEAT_MS)

    let ws: WebSocket
    try { ws = new WebSocket(brokerUrl()) } catch (error) {
      publish({ error: String(error) })
      return
    }
    socket = ws
    ws.onopen = () => {
      if (socket !== ws) return
      const { enabled, token, node } = snapshot.settings
      ws.send(JSON.stringify({ type: 'controller', token, clientId, enabled, node }))
    }
    ws.onmessage = event => {
      if (socket === ws) updateNodes(ws, event.data)
    }
    ws.onerror = () => {
      if (socket !== ws) return
      deferDisconnected()
      publish({ error: '无法连接代理地址' })
    }
    ws.onclose = () => {
      if (socket !== ws) return
      socket = undefined
      confirmedSocket = undefined
      deferDisconnected()
      if (canConnect(snapshot.settings)) retry = setTimeout(connect, RETRY_MS)
    }
  }

  async function save(draft: SettingsDraft) {
    const settings = {
      agentAddress: draft.agentAddress.trim(), agentPort: draft.agentPort.trim(),
      token: draft.token.trim(), node: draft.node.trim(), enabled: false,
    }
    try { pairingUrl(settings) } catch {
      publish({ error: '请输入有效的 B 端代理主机和端口' })
      return false
    }
    if (!settings.token) {
      publish({ error: '共享令牌不能为空' })
      return false
    }
    const state = hostConfigForm?.getSnapshot()
    if (!hostConfigForm || state?.status !== 'ready' || !state.writable || typeof state.revision !== 'number') {
      publish({ error: 'DSH 插件配置暂不可写；请确认已启用 DSH 设置服务并刷新页面' })
      return false
    }
    try {
      const saved = await hostConfigForm.mutate([{ op: 'set', path: ['token'], value: settings.token }], state.revision)
      if (saved === false) throw new Error('DSH 拒绝了配置写入，请刷新页面后重试')
    } catch (error) {
      publish({ error: `A 端 token 保存失败：${String(error)}` })
      return false
    }
    if (disposed) return false
    persist(settings)
    void connect()
    return true
  }

  function toggle() {
    const { settings, nodes } = snapshot
    if (!canConnect(settings)) return false
    const node = settings.node || (nodes.length === 1 ? nodes[0] : '')
    if (!node) return false
    persist({ ...settings, node, enabled: !settings.enabled })
    if (socket?.readyState === WebSocket.OPEN) sendState()
    else void connect()
    return true
  }

  function dispose() {
    disposed = true
    generation++
    clearTimeout(retry)
    clearTimeout(disconnectGrace)
    clearInterval(pairHeartbeat)
    closeSockets()
    listeners.clear()
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    start() { if (canConnect(snapshot.settings)) void connect() },
    connect, save, toggle, dispose,
  }
}

export type Connection = ReturnType<typeof createConnection>
