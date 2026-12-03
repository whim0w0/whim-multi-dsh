const MAX_QUEUED_BYTES = 16 * 1024 * 1024
export const CONNECT_TIMEOUT_MS = 10000

type RelayOptions = {
  agentUrl: string
  brokerUrl: string
  token: string
  onReady: (node: string) => void
  onDisconnect: (error: string, replaced: boolean) => void
}

function parseHandshake(data: unknown): { type?: unknown; node?: unknown; error?: unknown } | undefined {
  if (typeof data !== 'string') return undefined
  try {
    const parsed: unknown = JSON.parse(data)
    return parsed && typeof parsed === 'object' ? parsed : undefined
  } catch {
    return undefined
  }
}

export function openRelay(options: RelayOptions) {
  const agent = new WebSocket(options.agentUrl)
  let broker: WebSocket | undefined
  let stopped = false
  let ready = false
  const timeout = setTimeout(() => disconnect('连接执行代理或 DSH 超时'), CONNECT_TIMEOUT_MS)

  function close() {
    if (stopped) return
    stopped = true
    clearTimeout(timeout)
    broker?.close()
    agent.close()
  }

  function disconnect(error: string, replaced = false) {
    if (stopped) return
    close()
    options.onDisconnect(error, replaced)
  }

  function forward(target: WebSocket, data: unknown) {
    if (typeof data !== 'string' || target.readyState !== WebSocket.OPEN) {
      disconnect('中继连接已断开或收到无效数据')
      return
    }
    const remaining = MAX_QUEUED_BYTES - target.bufferedAmount
    if (data.length * 3 > remaining && new TextEncoder().encode(data).byteLength > remaining) {
      disconnect('中继发送队列已满，请检查网络并重试')
      return
    }
    target.send(data)
  }

  function registerNode(node: string) {
    let ws: WebSocket
    try {
      ws = new WebSocket(options.brokerUrl)
    } catch {
      disconnect('无法打开 DSH 中继连接')
      return
    }
    broker = ws
    ws.onopen = () => {
      if (!stopped) ws.send(JSON.stringify({ type: 'relay-agent', token: options.token, node }))
    }
    ws.onmessage = ({ data }) => {
      if (stopped) return
      if (ready) {
        forward(agent, data)
        return
      }
      const message = parseHandshake(data)
      if (message?.type !== 'ready' || message.node !== node) {
        disconnect('DSH 返回了无效的中继注册响应')
        return
      }
      ready = true
      clearTimeout(timeout)
      options.onReady(node)
    }
    ws.onclose = ({ code }) => {
      if (code === 4001) {
        disconnect('执行节点已由另一个页面连接', true)
      } else if (code === 1008) {
        disconnect('DSH 拒绝连接，请核对插件版本和共享令牌')
      } else {
        disconnect('DSH 中继连接已断开')
      }
    }
  }

  agent.onopen = () => {
    if (!stopped) agent.send(JSON.stringify({ type: 'relay', token: options.token }))
  }
  agent.onmessage = ({ data }) => {
    if (stopped) return
    if (ready && broker) {
      forward(broker, data)
      return
    }
    const message = parseHandshake(data)
    if (message?.type === 'relay-error' && typeof message.error === 'string') {
      disconnect(`执行代理拒绝连接：${message.error}`)
    } else if (broker || message?.type !== 'relay-ready' || typeof message.node !== 'string' || !message.node) {
      disconnect('执行代理返回了无效响应，请检查代理版本')
    } else {
      registerNode(message.node)
    }
  }
  agent.onclose = () => disconnect(ready
    ? '执行代理连接已断开'
    : '无法连接执行代理，请检查地址、证书和浏览器本地网络权限')

  return close
}
