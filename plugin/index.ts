import type { Context, Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { registerRemoteTools } from './tools.js'
import { closeBroker, handleBrokerUpgrade, localExecutionState, setBrokerToken, startBroker } from '../broker/server.js'
import { WhimRemoteFileSystem, withFileToolScope } from '../broker/filesystem.js'

// These two host APIs are supplied by DSH's web profile at runtime.
type WebHostContext = Context & {
  webServer: {
    registerUpgrade(route: {
      path: string
      auth: 'anonymous'
      handler: typeof handleBrokerUpgrade
    }): () => void
  }
  on(event: 'loader/volatile-update', listener: () => void): unknown
}

export interface Config {
  token: Volatile<string>
}

export const Config = z.object({
  // The value is write-only in DSH's configuration forms. The browser form
  // writes it after the user saves the address and token beside the composer.
  token: z.string().default('').role('secret').volatile(),
})

export const name = 'whim-multi-dsh'
export const inject = ['tools', 'webServer', 'systemPrompt']

function debugLog(message: string) {
  if (process.env.WHIM_DSH_DEBUG === '1') process.stderr.write(`[whim-multi-dsh] ${message}\n`)
}

function effectiveToken(config: Config) {
  return config.token.get().trim() || (process.env.WHIM_DSH_TOKEN || '').trim()
}

export function apply(ctx: Context, config: Config) {
  debugLog('host plugin loaded')
  ctx.on('tools/execute', (exec, next) => withFileToolScope(exec.name, exec.agent?.session.header.cwd, next))
  const sourceRoot = process.env.WHIM_DSH_SOURCE_ROOT
  startBroker({ sourceRoot, token: effectiveToken(config) })
  registerExecutionContext(ctx)
  mountFilesystem(ctx)
  const host = ctx as WebHostContext
  const unregisterUpgrade = host.webServer.registerUpgrade({
    path: '/whim-agent',
    auth: 'anonymous',
    handler: handleBrokerUpgrade,
  })
  debugLog('registered WebSocket route /whim-agent')
  ctx.logger?.info?.(`[whim-multi-dsh] registered WebSocket route /whim-agent on DSH web server; token=${effectiveToken(config) ? 'configured' : 'not configured'}; sourceRoot=${sourceRoot || '(WHIM_DSH_SOURCE_ROOT not set)'}`)

  host.on('loader/volatile-update', () => {
    const token = effectiveToken(config)
    try {
      setBrokerToken(token)
      ctx.logger?.info?.(`[whim-multi-dsh] shared token ${token ? 'updated' : 'cleared'} from DSH settings`)
    } catch (error) {
      ctx.logger?.warn?.(`[whim-multi-dsh] could not update shared token: ${String(error)}`)
    }
  })
  ctx.effect(() => () => {
    unregisterUpgrade()
    closeBroker()
  })

  registerRemoteTools(ctx.tools)
}

function mountFilesystem(ctx: Context) {
  // Replace only the filesystem provider; DSH's native read/write/edit tools
  // remain registered and keep their existing schemas and policy events.
  const filesystemFiber = ctx.plugin(WhimRemoteFileSystem, {})
  void filesystemFiber.then(
    () => {
      const provider = ctx.get?.('fs')
      const providerName = provider?.constructor?.name || 'unknown'
      const isRemoteProvider = provider instanceof WhimRemoteFileSystem
        || providerName.replace(/^_+/, '') === 'WhimRemoteFileSystem'
      if (isRemoteProvider) {
        debugLog('remote filesystem provider mounted')
        ctx.logger?.info?.('[whim-multi-dsh] remote filesystem provider mounted')
      } else {
        debugLog(`remote filesystem provider did not become active; ctx.fs=${providerName}`)
        ctx.logger?.warn?.(`[whim-multi-dsh] remote filesystem provider did not become active; ctx.fs=${providerName}`)
      }
    },
    error => {
      debugLog(`remote filesystem provider failed to mount: ${String(error)}`)
      ctx.logger?.error?.(`[whim-multi-dsh] remote filesystem provider failed to mount: ${String(error)}`)
    },
  )
}

function registerExecutionContext(ctx: Context) {
  ctx.inject(['systemPrompt'], scope => {
    scope.systemPrompt.context({
      name: 'whim-multi-dsh:execution-mode',
      order: 190,
      text: () => {
        const state = localExecutionState()
        debugLog(`assembling execution-mode context: enabled=${state.enabled}; node=${state.node || '(none)'}; connected=${state.connected}`)
        ctx.logger?.debug?.(`[whim-multi-dsh] assembling execution-mode context: enabled=${state.enabled}; node=${state.node || '(none)'}; connected=${state.connected}`)
        return executionModeContext(state)
      },
    })
    debugLog('registered dynamic execution-mode context')
    ctx.logger?.info?.('[whim-multi-dsh] registered dynamic execution-mode context')
  })
}

function executionModeContext(state: ReturnType<typeof localExecutionState>) {
  if (!state.enabled) return [
    'whim-multi-dsh execution mode: LOCAL EXECUTION IS OFF.',
    "For ordinary project file operations, use DSH's normal A-side workspace tools. Do not assume work should run on B. If the user explicitly requests B, use the whim_remote_* tools and select a connected node.",
  ].join('\n')
  if (!state.connected) return [
    `whim-multi-dsh execution mode: LOCAL EXECUTION IS ON for B node "${state.node}", but that node is currently disconnected.`,
    'Do not call DSH built-in file tools while the selected node is disconnected, because they could use A. Do not fall back to A or modify A-side files as a substitute. Wait for B to reconnect or explain that the selected execution node is unavailable.',
  ].join('\n')
  return [
    `whim-multi-dsh execution mode: LOCAL EXECUTION IS ON. The selected execution node is "${state.node}" (computer B).`,
    "All normal project file operations must use DSH's built-in read/write/edit tools; this plugin routes those tools to B. This routing is automatic and is not a separate tool call named 'local execution'. Use whim_remote_shell for shell commands, and whim_remote_list/read/write/edit for explicit paths relative to the B project folder.",
    'Treat A and B as separate filesystems. Do not silently fall back to A or sync the whole project; use whim_remote_sync only when the user asks to copy A-side project files to B.',
  ].join('\n')
}
