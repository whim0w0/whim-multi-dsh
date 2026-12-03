import { createElement as h, useEffect, useState, useSyncExternalStore, type ChangeEvent, type MouseEvent } from 'react'
import { createPortal } from 'react-dom'
import { isLocalExecutionActive, type Connection, type HostConfigForm, type SettingsDraft, type Snapshot } from './connection.js'

type ControlProps = { connection: Connection; hostConfigForm?: HostConfigForm }

function Button(props: { children?: string; onClick: () => void; active?: boolean; disabled?: boolean; title?: string }) {
  return h('button', {
    type: 'button',
    className: `wm-button${props.active ? ' wm-button-active' : ''}`,
    onClick: props.onClick,
    title: props.title,
    disabled: props.disabled,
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
        label: '执行代理地址', value: draft.agentAddress, placeholder: '127.0.0.1 或 wss://代理主机',
        onChange: value => edit('agentAddress', value),
      }),
      h(Field, {
        label: '执行代理端口', type: 'number', value: draft.agentPort, placeholder: '12345',
        onChange: value => edit('agentPort', value),
      }),
      h(Field, {
        label: '共享令牌', type: 'password', value: draft.token, placeholder: '与代理 config.yaml 中的 token 相同',
        onChange: value => edit('token', value),
      }),
      view.error && h('div', { className: 'wm-state wm-error' }, view.error),
      h('div', { className: 'wm-hint' }, `保存后点击「本地执行」连接代理。${configHint}`),
      h('footer', { className: 'wm-actions' },
        h(Button, { onClick: save, active: true }, '保存'),
      ),
    ),
  ), document.body)
}

function ConnectionDialog({ waiting, error, onClose }: { waiting: boolean; error: string; onClose: () => void }) {
  const title = waiting ? '等待连接' : '连接失败'
  return createPortal(h('div', { className: 'wm-backdrop' },
    h('section', {
      className: 'wm-dialog wm-connection-dialog', role: 'dialog', 'aria-modal': true, 'aria-label': title,
      onKeyDown: event => { if (event.key === 'Escape') onClose() },
    },
    h('strong', null, title),
    h('div', { className: `wm-state${waiting ? '' : ' wm-error'}`, role: 'status' }, waiting ? '正在连接执行代理，最多等待 10 秒。' : error),
    h('footer', { className: 'wm-actions' },
      h('button', { type: 'button', className: 'wm-button', autoFocus: true, onClick: onClose }, waiting ? '取消' : '关闭'),
    )),
  ), document.body)
}

export function LocalExecutionControl({ connection, hostConfigForm }: ControlProps) {
  const view = useSyncExternalStore(connection.subscribe, connection.getSnapshot)
  const [open, setOpen] = useState(false)
  const [showConnection, setShowConnection] = useState(false)
  const { enabled, node } = view.settings
  const active = isLocalExecutionActive(view)
  const label = enabled && node ? node : '本地执行'
  useEffect(() => { if (enabled) setShowConnection(false) }, [enabled])

  function toggle() {
    if (connection.toggle()) setShowConnection(!enabled)
    else setOpen(true)
  }

  return h('span', { className: 'wm-wrap' },
    h('span', { className: 'wm-controls' },
      h(Button, {
        onClick: toggle, active: enabled, disabled: view.waiting,
        title: enabled ? `本地执行已开启：${node}${active ? '' : '（等待连接）'}` : '连接并启用本地执行',
      }, `${enabled ? '●' : '○'} ${label}`),
      h(Button, { onClick: () => setOpen(true), disabled: view.waiting, title: '配置执行代理地址和端口' }, '⚙'),
    ),
    open && h(SettingsDialog, { connection, hostConfigForm, view, onClose: () => setOpen(false) }),
    showConnection && !enabled && (view.waiting || view.error) && h(ConnectionDialog, {
      waiting: view.waiting, error: view.error,
      onClose: () => { connection.cancelActivation(); setShowConnection(false) },
    }),
  )
}
