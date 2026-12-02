/**
 * Top workspace bar: current workspace, follow/pin toggle, recent-workspace
 * picker, manual path input, review-quote send/clear (gated on the host's
 * `message` / `updateModelContext` capabilities) and the ⚙️ settings button.
 */
import { useState, type FormEvent, type JSX } from 'react'

export interface WorkspaceBarLabels {
  readonly noWorkspace: string
  readonly following: string
  readonly pinned: string
  readonly manual: string
  readonly pinTitle: string
  readonly followTitle: string
  readonly recent: string
  readonly inputPlaceholder: string
  readonly go: string
  readonly cancel: string
  readonly change: string
  readonly sendQuotes: string
  readonly clearQuotes: string
  readonly settings: string
}

const ZH: WorkspaceBarLabels = {
  noWorkspace: '未选择工作区',
  following: '跟随',
  pinned: '已钉住',
  manual: '手动',
  pinTitle: '钉住当前工作区（不再自动跟随会话）',
  followTitle: '取消钉住，自动跟随会话工作区',
  recent: '最近工作区',
  inputPlaceholder: '输入工作区绝对路径…',
  go: '切换',
  cancel: '取消',
  change: '切换工作区',
  sendQuotes: '发送引用到对话',
  clearQuotes: '清空引用',
  settings: '设置',
}

const EN: WorkspaceBarLabels = {
  noWorkspace: 'No workspace selected',
  following: 'Following',
  pinned: 'Pinned',
  manual: 'Manual',
  pinTitle: 'Pin this workspace (stop following the session)',
  followTitle: 'Unpin and follow the session workspace',
  recent: 'Recent workspaces',
  inputPlaceholder: 'Absolute workspace path…',
  go: 'Open',
  cancel: 'Cancel',
  change: 'Change workspace',
  sendQuotes: 'Send quotes to chat',
  clearQuotes: 'Clear quotes',
  settings: 'Settings',
}

export function workspaceBarLabels(locale: string): WorkspaceBarLabels {
  return locale === 'zh' ? ZH : EN
}

export interface WorkspaceBarProps {
  readonly workspace: string
  readonly pinned: boolean
  /** Following is effective (not pinned and the follow setting is on). */
  readonly following: boolean
  readonly recent: readonly string[]
  readonly quoteCount: number
  readonly canSendMessage: boolean
  readonly canQuote: boolean
  readonly error?: string
  readonly labels: WorkspaceBarLabels
  onSwitch(path: string): void
  onTogglePin(): void
  onSendQuotes(): void
  onClearQuotes(): void
  onOpenSettings(): void
}

function baseName(path: string): string {
  const parts = path.split(/[\\/]/).filter((p) => p !== '')
  return parts.at(-1) ?? path
}

export function WorkspaceBar(props: WorkspaceBarProps): JSX.Element {
  const { labels } = props
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')

  const submit = (event: FormEvent): void => {
    event.preventDefault()
    const value = draft.trim()
    if (value === '') return
    props.onSwitch(value)
    setEditing(false)
    setDraft('')
  }

  const others = props.recent.filter((w) => w !== props.workspace)

  return (
    <div className="agy-wsbar" role="toolbar" aria-label="Workspace">
      {editing ? (
        <form className="agy-wsbar__form" onSubmit={submit}>
          <input
            className="agy-wsbar__input"
            autoFocus
            value={draft}
            placeholder={labels.inputPlaceholder}
            aria-label={labels.inputPlaceholder}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Escape') { setEditing(false); setDraft('') } }}
          />
          <button type="submit" className="agy-wsbar__btn">{labels.go}</button>
          <button type="button" className="agy-wsbar__btn" onClick={() => { setEditing(false); setDraft('') }}>{labels.cancel}</button>
        </form>
      ) : (
        <>
          <button
            type="button"
            className="agy-wsbar__path"
            title={props.workspace === '' ? labels.change : `${props.workspace}\n${labels.change}`}
            onClick={() => { setDraft(props.workspace); setEditing(true) }}
          >
            <span className="agy-wsbar__name">{props.workspace === '' ? labels.noWorkspace : baseName(props.workspace)}</span>
            {props.workspace !== '' ? <span className="agy-wsbar__full"><bdi dir="ltr">{props.workspace}</bdi></span> : null}
          </button>
          {others.length > 0 ? (
            <select
              className="agy-wsbar__recent"
              aria-label={labels.recent}
              title={labels.recent}
              value=""
              onChange={(e) => { if (e.target.value !== '') props.onSwitch(e.target.value) }}
            >
              <option value="">{labels.recent}</option>
              {others.map((w) => <option key={w} value={w}>{w}</option>)}
            </select>
          ) : null}
          {props.workspace !== '' ? (
            <button
              type="button"
              className={`agy-wsbar__chip${props.pinned ? ' agy-wsbar__chip--pinned' : ''}`}
              aria-pressed={props.pinned}
              title={props.pinned ? labels.followTitle : labels.pinTitle}
              onClick={props.onTogglePin}
            >
              {props.pinned ? `📌 ${labels.pinned}` : props.following ? `⟳ ${labels.following}` : `📍 ${labels.manual}`}
            </button>
          ) : null}
        </>
      )}
      <span className="agy-wsbar__spacer" />
      {props.canQuote && props.quoteCount > 0 ? (
        <>
          {props.canSendMessage ? (
            <button type="button" className="agy-wsbar__btn agy-wsbar__btn--primary" onClick={props.onSendQuotes} data-testid="agy-send-quotes">
              {labels.sendQuotes} ({props.quoteCount})
            </button>
          ) : null}
          <button type="button" className="agy-wsbar__btn" onClick={props.onClearQuotes} data-testid="agy-clear-quotes">{labels.clearQuotes}</button>
        </>
      ) : null}
      <button type="button" className="agy-wsbar__icon" title={labels.settings} aria-label={labels.settings} onClick={props.onOpenSettings} data-testid="agy-settings">⚙️</button>
      {props.error !== undefined && props.error !== '' ? <div className="agy-wsbar__error" role="alert">{props.error}</div> : null}
    </div>
  )
}
