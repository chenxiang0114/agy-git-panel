/**
 * Top workspace bar: unified workspace dropdown (current workspace, follow/pin
 * toggle, recent-workspace list, manual path input), review-quote send/clear
 * (gated on the host's `message` / `updateModelContext` capabilities) and the
 * settings button.
 */
import { useEffect, useRef, useState, type FormEvent, type JSX } from 'react'
import type { AgyProjectItem } from './rpc-bridge.js'

export interface WorkspaceBarLabels {
  readonly noWorkspace: string
  readonly following: string
  readonly pinned: string
  readonly manual: string
  readonly pinTitle: string
  readonly followTitle: string
  readonly agyProjects: string
  readonly recent: string
  readonly inputPlaceholder: string
  readonly go: string
  readonly cancel: string
  readonly change: string
  readonly sendQuotes: string
  readonly clearQuotes: string
  readonly smartSync: string
  readonly smartSyncTitle: string
  readonly cancelSync: string
  readonly settings: string
}

const ZH: WorkspaceBarLabels = {
  noWorkspace: '未选择工作区',
  following: '跟随',
  pinned: '已钉住',
  manual: '手动',
  pinTitle: '钉住当前工作区（不再自动跟随会话）',
  followTitle: '恢复自动跟随会话工作区',
  agyProjects: 'Antigravity 项目',
  recent: '最近工作区',
  inputPlaceholder: '输入工作区绝对路径…',
  go: '切换',
  cancel: '取消',
  change: '切换工作区',
  sendQuotes: '发送引用到对话',
  clearQuotes: '清空引用',
  smartSync: 'AI 同步',
  smartSyncTitle: '一键 AI 生成提交信息 → 拉取合并冲突 → 推送远端',
  cancelSync: '取消',
  settings: '设置',
}

const EN: WorkspaceBarLabels = {
  noWorkspace: 'No workspace selected',
  following: 'Following',
  pinned: 'Pinned',
  manual: 'Manual',
  pinTitle: 'Pin this workspace (stop following the session)',
  followTitle: 'Resume following the session workspace',
  agyProjects: 'Antigravity projects',
  recent: 'Recent workspaces',
  inputPlaceholder: 'Absolute workspace path…',
  go: 'Open',
  cancel: 'Cancel',
  change: 'Change workspace',
  sendQuotes: 'Send quotes to chat',
  clearQuotes: 'Clear quotes',
  smartSync: 'AI Sync',
  smartSyncTitle: 'One-click AI commit, pull/merge conflicts, and push',
  cancelSync: 'Cancel',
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
  readonly agyProjects?: readonly AgyProjectItem[]
  readonly quoteCount: number
  readonly canSendMessage: boolean
  readonly canQuote: boolean
  readonly error?: string
  readonly syncRunning?: boolean
  readonly syncLabel?: string
  readonly labels: WorkspaceBarLabels
  onSwitch(path: string): void
  onTogglePin(): void
  onSendQuotes(): void
  onClearQuotes(): void
  onSmartSync?(): void
  onCancelSync?(): void
  onOpenSettings(): void
}

function baseName(path: string): string {
  const parts = path.split(/[\\/]/).filter((p) => p !== '')
  return parts.at(-1) ?? path
}

function FolderIcon(): JSX.Element {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M1.75 3.25A1.25 1.25 0 0 1 3 2h3.1c.38 0 .74.17.98.47l.72.9H13A1.25 1.25 0 0 1 14.25 4.6v7.15A1.25 1.25 0 0 1 13 13H3a1.25 1.25 0 0 1-1.25-1.25V3.25Z"
        stroke="currentColor"
        strokeWidth="1.25"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function ChevronIcon({ open }: { readonly open: boolean }): JSX.Element {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      style={open ? { transform: 'rotate(180deg)' } : undefined}
    >
      <path d="M4.25 6.25 8 10l3.75-3.75" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function SparkleSyncIcon(): JSX.Element {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M8 1.75 9.35 5.4 13 6.75 9.35 8.1 8 11.75 6.65 8.1 3 6.75 6.65 5.4 8 1.75Z"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinejoin="round"
      />
      <path d="M12.5 10.75v3m-1.5-1.5h3" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
  )
}

function SettingsIcon(): JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M6.7 2.1h2.6l.35 1.5c.36.12.7.29 1 .5l1.46-.53 1.3 2.25-1.12 1.02c.04.21.06.43.06.66s-.02.45-.06.66l1.12 1.02-1.3 2.25-1.46-.53c-.3.21-.64.38-1 .5l-.35 1.5H6.7l-.35-1.5c-.36-.12-.7-.29-1-.5l-1.46.53-1.3-2.25 1.12-1.02A3.9 3.9 0 0 1 3.65 8c0-.23.02-.45.06-.66L2.59 6.32l1.3-2.25 1.46.53c.3-.21.64-.38 1-.5l.35-1.5Z"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinejoin="round"
      />
      <circle cx="8" cy="8" r="1.85" stroke="currentColor" strokeWidth="1.2" />
    </svg>
  )
}

export function WorkspaceBar(props: WorkspaceBarProps): JSX.Element {
  const { labels } = props
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState('')
  const anchorRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: MouseEvent): void => {
      const root = anchorRef.current
      if (root !== null && event.target instanceof Node && !root.contains(event.target)) setOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  const submit = (event: FormEvent): void => {
    event.preventDefault()
    const value = draft.trim()
    if (value === '') return
    props.onSwitch(value)
    setDraft('')
    setOpen(false)
  }

  const pickRecent = (path: string): void => {
    setOpen(false)
    if (path !== props.workspace) props.onSwitch(path)
  }

  const statusText = props.pinned ? labels.pinned : props.following ? labels.following : labels.manual
  const agyProjects = props.agyProjects ?? []
  const projectPaths = new Set(agyProjects.map((p) => p.path))
  const recentCandidates = props.workspace !== '' && !props.recent.includes(props.workspace)
    ? [props.workspace, ...props.recent]
    : props.recent
  const recentList = recentCandidates.filter((w) => !projectPaths.has(w))

  return (
    <div className="agy-wsbar" role="toolbar" aria-label="Workspace">
      <div className="agy-wsbar__anchor" ref={anchorRef}>
        <button
          type="button"
          className={`agy-wsbar__trigger${open ? ' agy-wsbar__trigger--open' : ''}`}
          aria-haspopup="dialog"
          aria-expanded={open}
          title={props.workspace === '' ? labels.change : `${props.workspace}\n${labels.change}`}
          onClick={() => setOpen((prev) => !prev)}
          data-testid="agy-ws-trigger"
        >
          <span className="agy-wsbar__icon-wrap"><FolderIcon /></span>
          <span className="agy-wsbar__name">{props.workspace === '' ? labels.noWorkspace : baseName(props.workspace)}</span>
          {props.workspace !== '' ? (
            <span className={`agy-wsbar__badge${props.pinned ? ' agy-wsbar__badge--pinned' : ''}`}>
              <span className="agy-wsbar__dot" aria-hidden="true" />
              {statusText}
            </span>
          ) : null}
          <span className="agy-wsbar__chev"><ChevronIcon open={open} /></span>
        </button>

        {open ? (
          <div className="agy-wsbar__dropdown" role="dialog" aria-label={labels.change} data-testid="agy-ws-dropdown">
            {props.workspace !== '' ? (
              <div className="agy-wsbar__section">
                <div className="agy-wsbar__current" title={props.workspace}>
                  <bdi dir="ltr">{props.workspace}</bdi>
                </div>
                <button
                  type="button"
                  className="agy-wsbar__btn agy-wsbar__pin-btn"
                  aria-pressed={props.pinned}
                  onClick={props.onTogglePin}
                >
                  {props.pinned ? labels.followTitle : labels.pinTitle}
                </button>
              </div>
            ) : null}

            {agyProjects.length > 0 ? (
              <div className="agy-wsbar__section">
                <div className="agy-wsbar__heading">{labels.agyProjects}</div>
                <div className="agy-wsbar__list" role="listbox" aria-label={labels.agyProjects}>
                  {agyProjects.map((proj) => {
                    const active = proj.path === props.workspace
                    return (
                      <button
                        key={proj.path}
                        type="button"
                        role="option"
                        aria-selected={active}
                        className={`agy-wsbar__item${active ? ' agy-wsbar__item--active' : ''}`}
                        title={proj.path}
                        onClick={() => pickRecent(proj.path)}
                      >
                        <span className="agy-wsbar__item-main">
                          <span className="agy-wsbar__item-title">
                            <span className="agy-wsbar__item-name">{proj.name}</span>
                            {proj.repoSlug !== undefined ? <span className="agy-wsbar__repo-tag">{proj.repoSlug}</span> : null}
                          </span>
                          <span className="agy-wsbar__item-path"><bdi dir="ltr">{proj.path}</bdi></span>
                        </span>
                        {active ? <span className="agy-wsbar__check" aria-hidden="true">✓</span> : null}
                      </button>
                    )
                  })}
                </div>
              </div>
            ) : null}

            {recentList.length > 0 ? (
              <div className="agy-wsbar__section">
                <div className="agy-wsbar__heading">{labels.recent}</div>
                <div className="agy-wsbar__list" role="listbox" aria-label={labels.recent}>
                  {recentList.map((w) => {
                    const active = w === props.workspace
                    return (
                      <button
                        key={w}
                        type="button"
                        role="option"
                        aria-selected={active}
                        className={`agy-wsbar__item${active ? ' agy-wsbar__item--active' : ''}`}
                        title={w}
                        onClick={() => pickRecent(w)}
                      >
                        <span className="agy-wsbar__item-main">
                          <span className="agy-wsbar__item-name">{baseName(w)}</span>
                          <span className="agy-wsbar__item-path"><bdi dir="ltr">{w}</bdi></span>
                        </span>
                        {active ? <span className="agy-wsbar__check" aria-hidden="true">✓</span> : null}
                      </button>
                    )
                  })}
                </div>
              </div>
            ) : null}

            <form className="agy-wsbar__form" onSubmit={submit}>
              <input
                className="agy-wsbar__input"
                value={draft}
                placeholder={labels.inputPlaceholder}
                aria-label={labels.inputPlaceholder}
                onChange={(e) => setDraft(e.target.value)}
              />
              <button type="submit" className="agy-wsbar__btn agy-wsbar__btn--primary" disabled={draft.trim() === ''}>
                {labels.go}
              </button>
            </form>

            {props.error !== undefined && props.error !== '' ? (
              <div className="agy-wsbar__dropdown-error" role="alert">{props.error}</div>
            ) : null}
          </div>
        ) : null}
      </div>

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

      {props.onSmartSync !== undefined ? (
        props.syncRunning === true ? (
          <>
            <button
              type="button"
              className="agy-wsbar__btn agy-wsbar__btn--primary"
              disabled
              title={labels.smartSyncTitle}
              data-testid="agy-smart-sync"
            >
              <SparkleSyncIcon />
              <span>{props.syncLabel !== undefined && props.syncLabel !== '' ? props.syncLabel : labels.smartSync}</span>
            </button>
            {props.onCancelSync !== undefined ? (
              <button
                type="button"
                className="agy-wsbar__btn"
                onClick={props.onCancelSync}
                data-testid="agy-smart-sync-cancel"
              >
                {labels.cancelSync}
              </button>
            ) : null}
          </>
        ) : (
          <button
            type="button"
            className="agy-wsbar__btn agy-wsbar__btn--primary"
            disabled={props.workspace === ''}
            title={labels.smartSyncTitle}
            onClick={props.onSmartSync}
            data-testid="agy-smart-sync"
            style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}
          >
            <SparkleSyncIcon />
            <span>{labels.smartSync}</span>
          </button>
        )
      ) : null}

      <button
        type="button"
        className="agy-wsbar__icon"
        title={labels.settings}
        aria-label={labels.settings}
        onClick={props.onOpenSettings}
        data-testid="agy-settings"
      >
        <SettingsIcon />
      </button>

      {!open && props.error !== undefined && props.error !== '' ? (
        <div className="agy-wsbar__error" role="alert">{props.error}</div>
      ) : null}
    </div>
  )
}
