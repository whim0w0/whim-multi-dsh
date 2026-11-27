import { createElement } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-runtime/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { createConnection, type HostConfigForm } from './connection.js'
import { LocalExecutionControl } from './control.js'
import { installStyle, removeStyle, updateStripe } from './styles.js'

type ClientSlots = {
  inject(name: string, factory: () => (() => void)): () => void
  register(
    definition: { name: string; id: string; key?: string; order?: number },
    component: (props: PropsRuntime<'conversation.input.left'>) => unknown,
  ): () => void
}

type ConfigForms = { get(id: string): HostConfigForm | undefined }

type ClientServices = {
  get?(name: 'configForms'): ConfigForms | undefined
  configForms?: ConfigForms
  slots: ClientSlots
}

export const name = 'whim-multi-dsh'
export const inject = ['slots', 'configForms']

export function apply(ctx: Context) {
  const client = ctx as Context & ClientServices
  const configForms = client.get?.('configForms') ?? client.configForms
  const hostConfigForm = configForms?.get?.(name)
  const connection = createConnection(hostConfigForm)

  installStyle()
  const refreshStripe = () => updateStripe(connection.getSnapshot())
  connection.subscribe(refreshStripe)
  refreshStripe()
  connection.start()

  const slot = 'conversation.input.left'
  client.slots.inject(slot, () => client.slots.register(
    { name: slot, id: 'whim-local-execution', order: 60 },
    () => createElement(LocalExecutionControl, { connection, hostConfigForm }),
  ))
  ctx.effect(() => () => {
    connection.dispose()
    removeStyle()
  })
}
