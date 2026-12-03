import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import { WebSocket } from 'ws'
import { startConnections, handleBrokerUpgrade, localExecutionState, closeBroker } from './connections.js'

async function eventually(check) {
  const deadline = Date.now() + 2000
  while (!check()) {
    if (Date.now() >= deadline) assert.fail('broker did not update local execution state')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

async function fixture(fn) {
  startConnections('test-token')
  const httpServer = http.createServer()
  httpServer.on('upgrade', handleBrokerUpgrade)
  httpServer.listen(0, '127.0.0.1')
  await once(httpServer, 'listening')
  const sockets = []
  async function connect(role, extra = {}) {
    const ws = new WebSocket(`ws://127.0.0.1:${httpServer.address().port}`)
    sockets.push(ws)
    await once(ws, 'open')
    const reply = once(ws, 'message')
    ws.send(JSON.stringify({ type: role, token: 'test-token', ...extra }))
    await reply
    return ws
  }
  try {
    const relay = await connect('relay-agent', { node: 'office-fd' })
    await fn({ connect, relay })
  } finally {
    for (const ws of sockets) ws.terminate()
    closeBroker()
    await new Promise(resolve => httpServer.close(resolve))
  }
}

test('ordinary controller disconnect clears local execution selection', async () => {
  await fixture(async ({ connect, relay }) => {
    const owner = await connect('controller', { clientId: 'tab-1', enabled: true, node: 'office-fd' })
    assert.deepEqual(localExecutionState(), { enabled: true, node: 'office-fd', connected: true })
    owner.close(1000, 'page closed without release frame')
    await once(owner, 'close')
    await eventually(() => !localExecutionState().enabled)
    assert.deepEqual(localExecutionState(), { enabled: false, node: '', connected: false })
    assert.equal(relay.readyState, WebSocket.OPEN)
  })
})

test('heartbeat-style termination clears the owning controller', async () => {
  await fixture(async ({ connect }) => {
    const owner = await connect('controller', { clientId: 'unresponsive-tab', enabled: true, node: 'office-fd' })
    const serverSocket = [...startConnections('test-token').clients].find(ws => ws.role === 'controller' && ws.clientId === 'unresponsive-tab')
    assert.ok(serverSocket)
    // The heartbeat terminates a socket that did not answer its previous ping.
    serverSocket.terminate()
    await once(owner, 'close')
    await eventually(() => !localExecutionState().enabled)
    assert.deepEqual(localExecutionState(), { enabled: false, node: '', connected: false })
  })
})

test('closing superseded controller does not clear newer selection', async () => {
  await fixture(async ({ connect }) => {
    const old = await connect('controller', { clientId: 'same-tab', enabled: true, node: 'office-fd' })
    const current = await connect('controller', { clientId: 'same-tab', enabled: true, node: 'office-fd' })
    old.close(1000, 'superseded')
    await once(old, 'close')
    assert.deepEqual(localExecutionState(), { enabled: true, node: 'office-fd', connected: true })
    current.close(1000, 'current owner gone')
    await once(current, 'close')
    await eventually(() => !localExecutionState().enabled)
  })
})
