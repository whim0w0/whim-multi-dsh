import { createElement as h, useEffect, useState, useSyncExternalStore, type ChangeEvent, type MouseEvent } from 'react'
import { createPortal } from 'react-dom'
import { isLocalExecutionActive, type Connection, type HostConfigForm, type SettingsDraft, type Snapshot } from './connection.js'

type ControlProps = { connection: Connection; hostConfigForm?: HostConfigForm }

function Button(props: { children?: string; onClick: () => void; active?: boolean; title?: string }) {
  return h('button', {
    type: 'button',
    className: `wm-button${props.active ? ' wm-button-active' : ''}`,
    onClick: props.onClick,
    title: props.title,
  }, props.children)
}

type FieldProps = {
  label: string
  value: string
  type?: 'text' | 'password' | 'number'
  placeholder: string
  onChange: (value: string) => void
}

function Field({ label, value, type, placeholder, onChange }: FieldProps) {
  return h('label', { className: 'wm-field' },
    h('span', null, label),
    h('input', {
      type, value, placeholder,
      min: type === 'number' ? 1 : undefined,
      max: type === 'number' ? 65535 : undefined,
      autoComplete: type === 'password' ? 'new-password' : 'off',
      onChange: (e: ChangeEvent<HTMLInputElement>) => onChange(e.currentTarget.value),
    }),
  )
}

type DialogProps = ControlProps & { view: Snapshot; onClose: () => void }

function SettingsDialog({ connection, hostConfigForm, view, onClose }: DialogProps) {
  const [draft, setDraft] = useState<SettingsDraft>(() => connection.getSnapshot().settings)
  const [hostState, setHostState] = useState(() => hostConfigForm?.getSnapshot())
  useEffect(() => {
    if (!hostConfigForm) return
    const update = () => setHostState(hostConfigForm.getSnapshot())
    update()
    return hostConfigForm.subscribe(update)
  }, [hostConfigForm])

  function edit(key: keyof SettingsDraft, value: string) {
    setDraft(current => ({ ...current, [key]: value }))
  }

  async function save() {
    if (await connection.save(draft)) onClose()
  }

  const configHint = hostState?.status === 'ready' && hostState.writable
    ? '保存时也会写入 A 端插件 token 配置。'
    : 'A 端配置服务未就绪，保存暂不可用。'
  let status = view.settings.token ? '正在配对 B 端代理…' : '填写 B 端地址和共享令牌后自动配对'
  if (view.connected) status = `已连接，发现 ${view.nodes.length} 个执行节点`

  return createPortal(h('div', {
    className: 'wm-backdrop',
    onMouseDown: (event: MouseEvent) => { if (event.target === event.currentTarget) onClose() },
  },
    h('section', { className: 'wm-dialog', role: 'dialog', 'aria-modal': true, 'aria-label': '本地执行配置' },
      h('header', { className: 'wm-dialog-head' },
        h('strong', null, '本地执行配置'),
        h('button', { type: 'button', className: 'wm-close', onClick: onClose, 'aria-label': '关闭' }, '×'),
      ),
      h(Field, {
        label: 'B 端代理地址', value: draft.agentAddress, placeholder: '127.0.0.1 或主机名',
        onChange: value => edit('agentAddress', value),
      }),
      h(Field, {
        label: 'B 端代理端口', type: 'number', value: draft.agentPort, placeholder: '12345',
        onChange: value => edit('agentPort', value),
      }),
      h(Field, {
        label: '共享令牌', type: 'password', value: draft.token, placeholder: '与 B 的 config.yaml 相同，长度不限',
        onChange: value => edit('token', value),
      }),
      h('label', { className: 'wm-field' },
        h('span', null, '执行节点'),
        h('select', {
          value: draft.node,
          onChange: (event: ChangeEvent<HTMLSelectElement>) => edit('node', event.currentTarget.value),
        },
          h('option', { value: '' }, view.nodes.length ? '选择已连接节点' : '等待代理连接'),
          ...view.nodes.map(id => h('option', { key: id, value: id }, id)),
        ),
      ),
      h('div', { className: `wm-state${view.error ? ' wm-error' : ''}` }, view.error || status),
      h('div', { className: 'wm-hint' }, `A 端地址自动使用当前 DSH 页面：${location.host}/whim-agent；${configHint}`),
      h('footer', { className: 'wm-actions' },
        h(Button, { onClick: connection.connect }, '重新连接'),
        h(Button, { onClick: save, active: true }, '保存并连接'),
      ),
    ),
  ), document.body)
}

export function LocalExecutionControl({ connection, hostConfigForm }: ControlProps) {
  const view = useSyncExternalStore(connection.subscribe, connection.getSnapshot)
  const [open, setOpen] = useState(false)
  const { enabled, node, token } = view.settings
  const active = isLocalExecutionActive(view)
  let status = token ? '重连中' : '未配置'
  if (view.connected) status = active ? node : '已连接'

  function toggle() {
    if (!connection.toggle()) setOpen(true)
  }

  return h('span', { className: 'wm-wrap' },
    h('span', { className: 'wm-controls' },
      h(Button, {
        onClick: toggle, active: enabled,
        title: enabled ? `本地执行已开启：${node}${active ? '' : '（等待连接）'}` : '连接并启用本地执行',
      }, `${enabled ? '●' : '○'} 本地执行`),
      h(Button, { onClick: () => setOpen(true), title: '配置 B 端代理地址和端口' }, '⚙'),
      h('span', { className: `wm-status${view.connected ? ' wm-status-on' : ''}` }, status),
    ),
    open && h(SettingsDialog, { connection, hostConfigForm, view, onClose: () => setOpen(false) }),
  )
}
