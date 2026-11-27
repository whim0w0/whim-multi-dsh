import { isLocalExecutionActive, type Snapshot } from './connection.js'

const STYLE_ID = 'whim-multi-dsh-style'
const ACTIVE_CLASS = 'whim-local-exec-enabled'

const css = `
.wm-wrap {
  display: inline-flex;
  align-items: center;
  position: relative;
  font: inherit;
}

.wm-controls {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.wm-button {
  border: 1px solid transparent;
  border-radius: 999px;
  background: transparent;
  color: inherit;
  cursor: pointer;
  font: inherit;
  font-size: 12px;
  line-height: 1.25;
  padding: 6px 9px;
  white-space: nowrap;
}

.wm-button:hover {
  background: rgba(127,127,127,.16);
}

.wm-button-active {
  border-color: rgba(82,137,224,.45);
  background: rgba(82,137,224,.14);
  color: #79aaff;
}

.wm-status {
  font-size: 10px;
  opacity: .58;
  max-width: 90px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.wm-status-on {
  color: #68c98b;
  opacity: .95;
}

.wm-backdrop {
  position: fixed;
  inset: 0;
  z-index: 2147483000;
  display: grid;
  place-items: center;
  background: rgba(0,0,0,.42);
  padding: 16px;
  overflow: auto;
  overscroll-behavior: contain;
}

.wm-dialog {
  box-sizing: border-box;
  width: min(420px,100%);
  max-height: calc(100dvh - 32px);
  overflow: auto;
  border: 1px solid rgba(127,127,127,.24);
  border-radius: 14px;
  background: var(--dsh-surface,#242424);
  color: var(--dsh-foreground,#eee);
  box-shadow: 0 18px 60px rgba(0,0,0,.38);
  padding: 16px;
  display: grid;
  gap: 13px;
}

.wm-dialog-head,.wm-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.wm-close {
  border: 0;
  background: transparent;
  color: inherit;
  font-size: 22px;
  cursor: pointer;
}

.wm-field {
  display: grid;
  gap: 5px;
  font-size: 12px;
}

.wm-field input,.wm-field select {
  box-sizing: border-box;
  width: 100%;
  border: 1px solid rgba(127,127,127,.3);
  border-radius: 8px;
  background: rgba(127,127,127,.1);
  color: inherit;
  padding: 9px 10px;
  font: inherit;
}

.wm-state {
  font-size: 11px;
  opacity: .72;
  min-height: 1em;
}

.wm-error {
  color: #ef8a8a;
  opacity: 1;
}

.wm-hint {
  font-size: 10px;
  opacity: .55;
  overflow-wrap: anywhere;
}

html.whim-local-exec-enabled textarea[data-phase] {
  background-color: rgba(76,128,210,.075)!important;
  background-image: repeating-linear-gradient(135deg,transparent 0,transparent 8px,rgba(92,151,245,.17) 8px,rgba(92,151,245,.17) 11px)!important;
}
`

export function installStyle() {
  if (document.getElementById(STYLE_ID)) return
  const element = document.createElement('style')
  element.id = STYLE_ID
  element.textContent = css
  document.head.appendChild(element)
}

export function updateStripe(snapshot: Snapshot) {
  document.documentElement.classList.toggle(ACTIVE_CLASS, isLocalExecutionActive(snapshot))
}

export function removeStyle() {
  document.documentElement.classList.remove(ACTIVE_CLASS)
  document.getElementById(STYLE_ID)?.remove()
}
