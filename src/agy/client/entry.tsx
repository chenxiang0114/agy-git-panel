/**
 * MCP App entry: boots the upstream Git panel inside Antigravity.
 *
 * Order matters: `ontoolinput` / `ontoolresult` / `onhostcontextchanged` are
 * registered before `await app.connect()`, so the bootstrap result from
 * `git_panel_open` is never missed. The panel then renders as
 * `<ContextMenuProvider>` + `<WorkspaceBar>` + upstream `<Panel>` +
 * `<SettingsModal>`; the panel's sessionId is its workspace path, so each
 * workspace keeps its own controller and every Git call carries it explicitly.
 */
import { createElement, useCallback, useEffect, useRef, useState, useSyncExternalStore, type ComponentType, type JSX } from 'react'
import { createRoot } from 'react-dom/client'
import { App, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps'
import { Panel } from '../../client/Panel.js'
import { ensureStyles } from '../../client/styles.js'
import { NS } from '../../client/namespace.js'
import { DICTIONARIES } from '../../client/locale-dicts.js'
import { bindContext, resyncAll } from '../../client/registry.js'
import { mountGitMenus } from '../../client/menu-register.js'
import { stashSubTab, type SubTab } from '../../client/jump.js'
import type { GitKey } from '../../client/locales.js'
import { hydrateStorage } from './storage-shim.js'
import { ContextMenuProvider, createContextMenusService, useAgyContextMenu } from './context-menu.js'
import { createRpcBridge, type AgyProjectItem, type RpcBridge, type SmartSyncPhase, type SmartSyncResult, type SuggestUnavailableInfo } from './rpc-bridge.js'
import { createAgyCtx, pickLocale, type AgyAppFace, type AgyClientCtx } from './agy-ctx.js'
import { WorkspaceBar, workspaceBarLabels } from './WorkspaceBar.js'
import { SettingsModal } from './SettingsModal.js'

const APP_INFO = { name: 'agy-git-panel', version: '0.1.0' }
/** How long to wait for the `git_panel_open` result before bootstrapping from `app_get_state`. */
const BOOTSTRAP_WAIT_MS = 1500
const FOLLOW_INTERVAL_MS = 2500

type Translate = (key: GitKey, params?: Record<string, string | number>) => string

interface Bootstrap {
  readonly workspace: string
  readonly workspaceSource: string
  readonly pinned: boolean
  readonly recentWorkspaces: readonly string[]
  readonly agyProjects: readonly AgyProjectItem[]
  readonly activeWorkspaceUpdatedAt: number
  readonly config: Record<string, unknown>
  readonly uiPrefs: Record<string, unknown>
  readonly initialTab: SubTab | null
  readonly agyCliAvailable: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isSubTab(value: unknown): value is SubTab {
  return value === 'overview' || value === 'changes' || value === 'files'
}

function isAbsolutePath(value: string | undefined): value is string {
  return typeof value === 'string' && /^(\/|[A-Za-z]:[\\/])/.test(value)
}

function parseBootstrap(value: unknown): Bootstrap | null {
  if (!isRecord(value) || typeof value.workspace !== 'string' || !isRecord(value.config)) return null
  return {
    workspace: value.workspace,
    workspaceSource: typeof value.workspaceSource === 'string' ? value.workspaceSource : 'none',
    pinned: value.pinned === true,
    recentWorkspaces: Array.isArray(value.recentWorkspaces) ? value.recentWorkspaces.filter((w): w is string => typeof w === 'string') : [],
    agyProjects: Array.isArray(value.agyProjects) ? value.agyProjects.filter((p): p is AgyProjectItem => isRecord(p) && typeof p.path === 'string' && typeof p.name === 'string') : [],
    activeWorkspaceUpdatedAt: typeof value.activeWorkspaceUpdatedAt === 'number' ? value.activeWorkspaceUpdatedAt : 0,
    config: value.config,
    uiPrefs: isRecord(value.uiPrefs) ? value.uiPrefs : {},
    initialTab: isSubTab(value.initialTab) ? value.initialTab : null,
    agyCliAvailable: value.agyCliAvailable === true,
  }
}

// ── host context (theme / styles / locale) ──────────────────────────────

/** The host-context fields this entry reads (ext-apps `McpUiHostContext`; its
 * type re-export does not resolve under NodeNext, so the slice is declared here). */
interface HostContextSlice {
  readonly theme?: unknown
  readonly styles?: { readonly variables?: unknown }
  readonly locale?: unknown
}

const localeListeners = new Set<() => void>()
let currentLocale = pickLocale(typeof navigator !== 'undefined' ? navigator.language : undefined)

function applyHostContext(ctx: HostContextSlice | undefined, agyCtx?: AgyClientCtx): void {
  if (ctx === undefined) return
  if (ctx.theme === 'light' || ctx.theme === 'dark') {
    applyDocumentTheme(ctx.theme)
    // Upstream's mermaid figures read the DSH shell's dark-theme body attribute.
    document.body.toggleAttribute('data-ds-dark-theme', ctx.theme === 'dark')
  }
  const variables = ctx.styles?.variables
  if (variables !== undefined && variables !== null && typeof variables === 'object') applyHostStyleVariables(variables as never)
  if (typeof ctx.locale === 'string' && pickLocale(ctx.locale) !== currentLocale) {
    currentLocale = pickLocale(ctx.locale)
    agyCtx?.setLocale(ctx.locale)
    for (const listener of [...localeListeners]) listener()
  }
}

function subscribeLocale(listener: () => void): () => void {
  localeListeners.add(listener)
  return () => { localeListeners.delete(listener) }
}

// ── shell styles (workspace bar, settings dialog, banners) ──────────────

const SHELL_CSS = `
.agy-shell{display:flex;flex-direction:column;height:100%;min-height:0}
.agy-shell__panel{flex:1;min-height:0;overflow:hidden;position:relative}
.agy-shell__empty{padding:24px 16px;color:var(--dsw-alias-label-secondary);font-size:13px;line-height:1.6}
.agy-wsbar{display:flex;flex-wrap:wrap;align-items:center;gap:6px;min-height:34px;padding:4px 8px;border-bottom:1px solid var(--dsw-alias-border-l2);font-size:12px;background:var(--dsw-alias-bg-layer-1)}
.agy-wsbar__anchor{position:relative;min-width:0;max-width:100%}
.agy-wsbar__trigger{display:inline-flex;align-items:center;gap:6px;max-width:100%;height:26px;padding:0 8px;border:1px solid transparent;border-radius:6px;background:transparent;color:inherit;font:inherit;cursor:pointer}
.agy-wsbar__trigger:hover,.agy-wsbar__trigger--open{background:var(--dsw-alias-interactive-bg-hover);border-color:var(--dsw-alias-border-l2)}
.agy-wsbar__icon-wrap,.agy-wsbar__chev{display:inline-flex;align-items:center;color:var(--dsw-alias-label-secondary);flex-shrink:0}
.agy-wsbar__name{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.agy-wsbar__badge{display:inline-flex;align-items:center;gap:4px;padding:1px 6px;border-radius:999px;font-size:11px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2);white-space:nowrap;flex-shrink:0}
.agy-wsbar__dot{width:5px;height:5px;border-radius:50%;background:var(--dsw-alias-state-success-primary)}
.agy-wsbar__badge--pinned{color:var(--dsw-alias-state-business-primary)}
.agy-wsbar__badge--pinned .agy-wsbar__dot{background:var(--dsw-alias-state-business-primary)}
.agy-wsbar__dropdown{position:absolute;top:calc(100% + 4px);left:0;width:min(360px,calc(100vw - 16px));z-index:900;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);border-radius:8px;box-shadow:var(--agy-popover-shadow);padding:8px;display:flex;flex-direction:column;gap:8px}
.agy-wsbar__section{display:flex;flex-direction:column;gap:6px}
.agy-wsbar__current{font-family:var(--dsw-font-mono);font-size:11px;color:var(--dsw-alias-label-secondary);word-break:break-all;padding:4px 6px;border-radius:4px;background:var(--dsw-alias-bg-layer-2)}
.agy-wsbar__pin-btn{align-self:flex-start}
.agy-wsbar__heading{font-size:11px;font-weight:600;color:var(--dsw-alias-label-tertiary);padding:0 2px}
.agy-wsbar__list{display:flex;flex-direction:column;gap:2px;max-height:200px;overflow:auto}
.agy-wsbar__item{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;text-align:left;padding:5px 6px;border:0;border-radius:6px;background:transparent;color:inherit;font:inherit;cursor:pointer}
.agy-wsbar__item:hover,.agy-wsbar__item--active{background:var(--dsw-alias-interactive-bg-hover)}
.agy-wsbar__item-main{display:flex;flex-direction:column;min-width:0}
.agy-wsbar__item-title{display:flex;align-items:center;gap:6px;min-width:0}
.agy-wsbar__item-name{font-weight:600;font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.agy-wsbar__repo-tag{font-family:var(--dsw-font-mono);font-size:10px;padding:0 5px;border-radius:4px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);white-space:nowrap;flex-shrink:0}
.agy-wsbar__item-path{font-family:var(--dsw-font-mono);font-size:11px;color:var(--dsw-alias-label-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.agy-wsbar__check{color:var(--dsw-alias-state-business-primary);font-weight:700;flex-shrink:0}
.agy-wsbar__form{display:flex;gap:6px;padding-top:6px;border-top:1px solid var(--dsw-alias-border-l2)}
.agy-wsbar__input{flex:1;min-width:0;font:inherit;font-size:11px;padding:4px 7px;border:1px solid var(--dsw-alias-border-l2);border-radius:4px;background:var(--dsw-alias-bg-layer-2);color:inherit}
.agy-wsbar__btn,.agy-wsbar__icon{font:inherit;font-size:11px;padding:3px 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:4px;background:var(--dsw-alias-bg-layer-2);color:inherit;cursor:pointer;white-space:nowrap}
.agy-wsbar__btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.agy-wsbar__btn:disabled{opacity:.5;cursor:default}
.agy-wsbar__btn--primary{background:var(--dsw-alias-state-business-primary);border-color:transparent;color:#fff}
.agy-wsbar__btn--primary:hover:not(:disabled){opacity:.9;background:var(--dsw-alias-state-business-primary)}
.agy-wsbar__icon{display:inline-flex;align-items:center;justify-content:center;border:0;background:transparent;color:var(--dsw-alias-label-secondary);padding:4px;border-radius:6px}
.agy-wsbar__icon:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.agy-wsbar__spacer{flex:1}
.agy-wsbar__error,.agy-wsbar__dropdown-error{font-size:11px;color:var(--dsw-alias-state-error-primary)}
.agy-wsbar__error{flex-basis:100%}
.agy-banner{display:flex;align-items:center;gap:8px;padding:6px 8px;font-size:12px;border-bottom:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-state-warn-primary)}
.agy-banner--success{color:var(--dsw-alias-state-success-primary)}
.agy-banner--error{color:var(--dsw-alias-state-error-primary)}
.agy-banner span{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis}
.agy-modal__backdrop{position:fixed;inset:0;background:rgba(0,0,0,.35);display:flex;align-items:center;justify-content:center;z-index:1000}
.agy-modal{width:min(520px,calc(100vw - 24px));max-height:calc(100vh - 24px);display:flex;flex-direction:column;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l2);border-radius:8px;box-shadow:var(--agy-popover-shadow);outline:none}
.agy-modal__title{margin:0;padding:12px 16px;font-size:14px;border-bottom:1px solid var(--dsw-alias-border-l2)}
.agy-modal__body{padding:12px 16px;overflow:auto;display:flex;flex-direction:column;gap:10px;font-size:12px}
.agy-modal__actions{display:flex;justify-content:flex-end;gap:8px;padding:10px 16px;border-top:1px solid var(--dsw-alias-border-l2)}
.agy-field{display:flex;align-items:center;justify-content:space-between;gap:12px}
.agy-field select,.agy-field textarea{font:inherit;padding:3px 6px;border:1px solid var(--dsw-alias-border-l2);border-radius:4px;background:var(--dsw-alias-bg-layer-2);color:inherit}
.agy-field--check{justify-content:flex-start}
.agy-field--block{flex-direction:column;align-items:stretch}
.agy-field--block textarea{width:100%;resize:vertical;font-family:var(--dsw-font-mono)}
.agy-field__hint{margin:0;color:var(--dsw-alias-label-tertiary);font-size:11px}
.agy-field__hint--error{color:var(--dsw-alias-state-error-primary)}
`

function ensureShellStyles(): void {
  if (document.getElementById('agy-shell-css') !== null) return
  const tag = document.createElement('style')
  tag.id = 'agy-shell-css'
  tag.textContent = SHELL_CSS
  document.head.appendChild(tag)
}

const SHELL_TEXT = {
  zh: {
    empty: '尚未选择工作区：点击上方「未选择工作区」输入路径，或从最近工作区中选择。',
    suggestUnavailable: 'AI 提交信息生成不可用（本地 agy CLI 未登录或不可用）',
    sendToChat: '发送到当前对话生成',
    syncHandoff: '交给当前对话 AI 处理',
    syncPhases: {
      inspect: '检查仓库…',
      suggest: 'AI 生成提交…',
      commit: '提交变更…',
      fetch: '拉取远端…',
      merge: '合并远端…',
      'resolve-conflicts': 'AI 合并冲突…',
      push: '推送远端…',
      done: '同步完成',
    } as Record<SmartSyncPhase, string>,
    dismiss: '关闭',
  },
  en: {
    empty: 'No workspace selected: click "No workspace selected" above to enter a path, or pick a recent workspace.',
    suggestUnavailable: 'AI commit message unavailable (local agy CLI not signed in or missing)',
    sendToChat: 'Generate in the current chat',
    syncHandoff: 'Hand off to current chat',
    syncPhases: {
      inspect: 'Inspecting…',
      suggest: 'AI commit…',
      commit: 'Committing…',
      fetch: 'Fetching…',
      merge: 'Merging…',
      'resolve-conflicts': 'Resolving conflicts…',
      push: 'Pushing…',
      done: 'Done',
    } as Record<SmartSyncPhase, string>,
    dismiss: 'Dismiss',
  },
}

// ── root component ──────────────────────────────────────────────────────

interface WorkspaceView {
  readonly workspace: string
  readonly source: string
  readonly pinned: boolean
}

interface RootProps {
  readonly app: AgyAppFace
  readonly ctx: AgyClientCtx
  readonly bridge: RpcBridge
  readonly t: Translate
  readonly initial: Bootstrap
  readonly setCurrentWorkspace: (workspace: string) => void
  readonly registerBootstrapHandler: (handler: (b: Bootstrap) => void) => void
}

function Root({ app, ctx, bridge, t, initial, setCurrentWorkspace, registerBootstrapHandler }: RootProps): JSX.Element {
  const locale = useSyncExternalStore(subscribeLocale, () => currentLocale)
  const config = useSyncExternalStore(ctx.config.subscribe, ctx.config.get)
  const quotes = useSyncExternalStore(ctx.quotes.subscribe, ctx.quotes.list)
  const [view, setView] = useState<WorkspaceView>({ workspace: initial.workspace, source: initial.workspaceSource, pinned: initial.pinned })
  const [recent, setRecent] = useState<readonly string[]>(initial.recentWorkspaces)
  const [agyProjects, setAgyProjects] = useState<readonly AgyProjectItem[]>(initial.agyProjects)
  const [error, setError] = useState('')
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [fallback, setFallback] = useState<SuggestUnavailableInfo | null>(null)
  const [syncState, setSyncState] = useState<
    | { readonly status: 'idle' }
    | { readonly status: 'running'; readonly phase: SmartSyncPhase; readonly detail?: string }
    | { readonly status: 'done'; readonly result: Extract<SmartSyncResult, { ok: true }> }
    | { readonly status: 'error'; readonly result: Extract<SmartSyncResult, { ok: false }> }
  >({ status: 'idle' })
  const viewRef = useRef(view)
  const syncAbortRef = useRef<AbortController | null>(null)
  const manualSwitchAtRef = useRef(0)
  viewRef.current = view
  setCurrentWorkspace(view.workspace)
  const caps = ctx.capabilities()
  const labels = workspaceBarLabels(locale)
  const text = locale === 'zh' ? SHELL_TEXT.zh : SHELL_TEXT.en

  useEffect(() => bridge.onSuggestUnavailable((info) => setFallback(info)), [bridge])
  useEffect(() => () => { syncAbortRef.current?.abort() }, [])

  const adopt = useCallback((next: WorkspaceView, tab?: SubTab | null) => {
    if (tab !== undefined && tab !== null && next.workspace !== '') stashSubTab(next.workspace, tab)
    setCurrentWorkspace(next.workspace)
    setView(next)
    setError('')
  }, [setCurrentWorkspace])

  /** User choice: switch workspace without permanently pinning, so future session switches still follow. */
  const switchManually = useCallback(async (path: string) => {
    const res = await bridge.setWorkspace(path)
    if (!res.ok) {
      setError(res.error.message ?? res.error.code)
      return
    }
    manualSwitchAtRef.current = Date.now()
    setRecent(res.recentWorkspaces)
    if (res.agyProjects !== undefined) setAgyProjects(res.agyProjects)
    adopt({ workspace: res.workspace, source: 'explicit', pinned: false })
  }, [adopt, bridge])

  const togglePin = useCallback(async () => {
    const current = viewRef.current
    if (current.workspace === '') return
    const nextPinned = !current.pinned
    setView((prev) => (prev.workspace === current.workspace ? { ...prev, pinned: nextPinned } : prev))
    if (!nextPinned) {
      try {
        const state = await bridge.getState('interactive')
        if (state.agyProjects !== undefined) setAgyProjects(state.agyProjects)
        if (state.activeWorkspace !== '' && state.activeWorkspace !== current.workspace) {
          const switched = await bridge.setWorkspace(state.activeWorkspace)
          if (switched.ok) {
            setRecent(switched.recentWorkspaces)
            adopt({ workspace: switched.workspace, source: 'hook', pinned: false })
          }
        }
      } catch {
        // Ignore follow lookup errors when unpinning
      }
    }
  }, [adopt, bridge])

  // A later `git_panel_open` (the agent driving the open pane) updates the view.
  useEffect(() => {
    registerBootstrapHandler((b) => {
      ctx.config.replace(b.config)
      setRecent(b.recentWorkspaces)
      setAgyProjects(b.agyProjects)
      const current = viewRef.current
      if (b.workspace !== '' && b.workspace !== current.workspace && (b.workspaceSource === 'explicit' || current.workspace === '' || !current.pinned)) {
        adopt({ workspace: b.workspace, source: b.workspaceSource, pinned: b.pinned }, b.initialTab)
      } else if (b.initialTab !== null && current.workspace !== '') {
        stashSubTab(current.workspace, b.initialTab)
      }
    })
  }, [adopt, ctx, registerBootstrapHandler])

  // Follow the session's active workspace (hook-recorded) while not pinned.
  const followEnabled = !view.pinned && config.followSessionCheckout !== false
  useEffect(() => {
    if (!followEnabled) return undefined
    let lastSeen: string | undefined
    let lastSeenAt = initial.activeWorkspaceUpdatedAt
    let alive = true
    const tick = async (): Promise<void> => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      let state
      try {
        state = await bridge.getState('poll')
      } catch {
        return
      }
      if (!alive) return
      if (state.agyProjects !== undefined) setAgyProjects(state.agyProjects)
      const active = state.activeWorkspace
      const activeAt = state.activeWorkspaceUpdatedAt ?? 0
      if (active === '') return
      const current = viewRef.current
      const changed = lastSeen !== undefined && active !== lastSeen
      const newerActivity = activeAt > manualSwitchAtRef.current && activeAt > lastSeenAt
      const adoptFallback = current.workspace === '' || current.source === 'recent'
      lastSeen = active
      if (activeAt > lastSeenAt) lastSeenAt = activeAt
      if ((changed || newerActivity || adoptFallback) && active !== current.workspace && !current.pinned) {
        const res = await bridge.setWorkspace(active)
        if (!alive || !res.ok) return
        setRecent(res.recentWorkspaces)
        if (res.agyProjects !== undefined) setAgyProjects(res.agyProjects)
        adopt({ workspace: res.workspace, source: 'hook', pinned: false })
      }
    }
    const onVisible = (): void => {
      if (typeof document === 'undefined' || document.visibilityState !== 'hidden') void tick()
    }
    void tick()
    const timer = setInterval(() => { void tick() }, FOLLOW_INTERVAL_MS)
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible)
    if (typeof window !== 'undefined') window.addEventListener('focus', onVisible)
    return () => {
      alive = false
      clearInterval(timer)
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible)
      if (typeof window !== 'undefined') window.removeEventListener('focus', onVisible)
    }
  }, [adopt, bridge, followEnabled])

  const saveSettings = useCallback(async (patch: Record<string, unknown>) => {
    const ok = await ctx.config.save(patch)
    if (ok) resyncAll()
    return ok
  }, [ctx])

  const sendPromptToChat = useCallback(async () => {
    if (fallback === null) return
    try {
      await app.sendMessage({ role: 'user', content: [{ type: 'text', text: fallback.promptPreview }] })
      setFallback(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [app, fallback])

  const startSmartSync = useCallback(async () => {
    const ws = viewRef.current.workspace
    if (ws === '' || syncAbortRef.current !== null) return
    const controller = new AbortController()
    syncAbortRef.current = controller
    setSyncState({ status: 'running', phase: 'inspect' })
    try {
      const res = await bridge.smartSync(ws, {
        signal: controller.signal,
        onProgress: (snap) => {
          setSyncState({ status: 'running', phase: snap.phase, ...(snap.detail !== undefined ? { detail: snap.detail } : {}) })
        },
      })
      if (res.ok) setSyncState({ status: 'done', result: res })
      else if (res.error.code === 'cancelled') setSyncState({ status: 'idle' })
      else setSyncState({ status: 'error', result: res })
      resyncAll()
    } finally {
      if (syncAbortRef.current === controller) syncAbortRef.current = null
    }
  }, [bridge])

  const cancelSmartSync = useCallback(() => {
    syncAbortRef.current?.abort()
  }, [])

  const sendHandoffToChat = useCallback(async () => {
    if (syncState.status !== 'error' || syncState.result.handoffPrompt === undefined) return
    try {
      await app.sendMessage({ role: 'user', content: [{ type: 'text', text: syncState.result.handoffPrompt }] })
      setSyncState({ status: 'idle' })
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [app, syncState])

  const syncRunning = syncState.status === 'running'
  const syncLabel = syncState.status === 'running'
    ? (syncState.detail !== undefined ? `${text.syncPhases[syncState.phase]} (${syncState.detail})` : text.syncPhases[syncState.phase])
    : undefined

  return (
    <div className="agy-shell">
      <WorkspaceBar
        workspace={view.workspace}
        pinned={view.pinned}
        following={followEnabled}
        recent={recent}
        agyProjects={agyProjects}
        quoteCount={quotes.length}
        canQuote={caps.updateModelContext}
        canSendMessage={caps.message}
        error={error}
        syncRunning={syncRunning}
        {...(syncLabel !== undefined ? { syncLabel } : {})}
        labels={labels}
        onSwitch={(path) => { void switchManually(path) }}
        onTogglePin={() => { void togglePin() }}
        onSendQuotes={() => { void ctx.quotes.sendNow() }}
        onClearQuotes={() => { void ctx.quotes.clear() }}
        onSmartSync={() => { void startSmartSync() }}
        onCancelSync={cancelSmartSync}
        onOpenSettings={() => setSettingsOpen(true)}
      />
      {syncState.status === 'done' ? (
        <div className="agy-banner agy-banner--success" role="status" data-testid="agy-sync-result">
          <span title={syncState.result.commitMessage ?? syncState.result.summary}>
            {syncState.result.summary}
            {syncState.result.commitMessage !== undefined ? ` — ${syncState.result.commitMessage}` : ''}
          </span>
          <button type="button" className="agy-wsbar__btn" onClick={() => setSyncState({ status: 'idle' })}>{text.dismiss}</button>
        </div>
      ) : null}
      {syncState.status === 'error' ? (
        <div className="agy-banner agy-banner--error" role="alert" data-testid="agy-sync-error">
          <span title={syncState.result.error.message}>{syncState.result.error.message}</span>
          {syncState.result.needsAgentHandoff === true && caps.message && syncState.result.handoffPrompt !== undefined ? (
            <button type="button" className="agy-wsbar__btn agy-wsbar__btn--primary" onClick={() => { void sendHandoffToChat() }} data-testid="agy-sync-handoff">
              {text.syncHandoff}
            </button>
          ) : null}
          <button type="button" className="agy-wsbar__btn" onClick={() => setSyncState({ status: 'idle' })}>{text.dismiss}</button>
        </div>
      ) : null}
      {fallback !== null ? (
        <div className="agy-banner" role="status" data-testid="agy-suggest-fallback">
          <span title={fallback.message}>{text.suggestUnavailable}{fallback.message !== undefined ? `: ${fallback.message}` : ''}</span>
          {caps.message ? (
            <button type="button" className="agy-wsbar__btn agy-wsbar__btn--primary" onClick={() => { void sendPromptToChat() }} data-testid="agy-suggest-send">
              {text.sendToChat}
            </button>
          ) : null}
          <button type="button" className="agy-wsbar__btn" onClick={() => setFallback(null)}>{text.dismiss}</button>
        </div>
      ) : null}
      <div className="agy-shell__panel">
        {view.workspace === '' ? (
          <div className="agy-shell__empty" data-testid="agy-empty">{text.empty}</div>
        ) : (
          <Panel
            key={view.workspace}
            ctx={ctx}
            sessionId={view.workspace}
            t={t}
            host="sidebar"
            visible
            useContextMenu={useAgyContextMenu}
          />
        )}
      </div>
      <SettingsModal
        open={settingsOpen}
        locale={locale}
        config={config}
        loadModels={() => bridge.listModels()}
        onSave={saveSettings}
        onClose={() => setSettingsOpen(false)}
      />
    </div>
  )
}

// ── boot ────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const rootEl = document.getElementById('root')
  if (rootEl === null) return
  ensureShellStyles()

  const app = new App(APP_INFO, {})
  let agyCtx: AgyClientCtx | undefined
  let bootstrapHandler: ((b: Bootstrap) => void) | null = null
  let firstBootstrap: ((b: Bootstrap) => void) | null = null
  let pendingTab: SubTab | null = null

  // Registered before connect(): the host may deliver these right after the handshake.
  app.ontoolinput = (params) => {
    const tab = (params.arguments as Record<string, unknown> | undefined)?.tab
    if (isSubTab(tab)) pendingTab = tab
  }
  app.ontoolresult = (res) => {
    const b = parseBootstrap(res.structuredContent)
    if (b === null) return
    if (firstBootstrap !== null) firstBootstrap(b)
    else bootstrapHandler?.(b)
  }
  app.onhostcontextchanged = (params) => applyHostContext(params as HostContextSlice, agyCtx)

  await app.connect()
  const hostContext = app.getHostContext() as (HostContextSlice & { locale?: string }) | undefined
  applyHostContext(hostContext)

  let currentWorkspace = ''
  const bridge = createRpcBridge(app, (sessionId) => (isAbsolutePath(sessionId) ? sessionId : currentWorkspace))

  // The `git_panel_open` result normally arrives right after connect; a surface
  // that never delivers one bootstraps from persisted state instead.
  let bootstrap = await new Promise<Bootstrap | null>((resolve) => {
    const timer = setTimeout(() => { firstBootstrap = null; resolve(null) }, BOOTSTRAP_WAIT_MS)
    firstBootstrap = (b) => {
      clearTimeout(timer)
      firstBootstrap = null
      resolve(b)
    }
  })
  if (bootstrap === null) {
    try {
      const st = await bridge.getState()
      bootstrap = {
        workspace: st.resolved.workspace,
        workspaceSource: st.resolved.source,
        pinned: false,
        recentWorkspaces: st.state.recentWorkspaces,
        agyProjects: st.agyProjects ?? [],
        activeWorkspaceUpdatedAt: st.activeWorkspaceUpdatedAt ?? 0,
        config: st.state.config,
        uiPrefs: st.state.uiPrefs,
        initialTab: pendingTab,
        agyCliAvailable: st.agyCliAvailable,
      }
    } catch {
      bootstrap = { workspace: '', workspaceSource: 'none', pinned: false, recentWorkspaces: [], agyProjects: [], activeWorkspaceUpdatedAt: 0, config: {}, uiPrefs: {}, initialTab: null, agyCliAvailable: false }
    }
  }
  currentWorkspace = bootstrap.workspace

  // UI preferences (`localStorage` in upstream code) live in state.json.
  hydrateStorage(bootstrap.uiPrefs, (next) => { void bridge.saveState({ uiPrefs: next }) })

  const menus = createContextMenusService()
  const appFace = app as unknown as AgyAppFace
  const ctx = createAgyCtx({
    app: appFace,
    bridge,
    contextMenus: menus,
    config: bootstrap.config,
    locale: hostContext?.locale ?? (typeof navigator !== 'undefined' ? navigator.language : undefined),
    onQuoteError: (message) => menus.notify(message, false),
  })
  agyCtx = ctx
  currentLocale = pickLocale(hostContext?.locale ?? (typeof navigator !== 'undefined' ? navigator.language : undefined))

  // Upstream `apply()` minus the DSH-only slots (conversation tab, input pill, config page).
  ensureStyles()
  bindContext(ctx)
  ctx.effect(() => ctx.locale.register(NS, DICTIONARIES) ?? undefined, 'agy-git-panel: dictionaries')
  mountGitMenus(ctx)
  const t = ctx.locale.bind(NS) as Translate

  const tab = bootstrap.initialTab ?? pendingTab
  if (tab !== null && bootstrap.workspace !== '') stashSubTab(bootstrap.workspace, tab)

  const iconResolver = (icon: { key: string }) => {
    const component = ctx.iconComponent(icon.key)
    return typeof component === 'function' ? createElement(component as ComponentType<{ size: number; icon: { key: string } }>, { size: 14, icon }) : null
  }

  createRoot(rootEl).render(
    <ContextMenuProvider service={menus} iconResolver={iconResolver}>
      <Root
        app={appFace}
        ctx={ctx}
        bridge={bridge}
        t={t}
        initial={bootstrap}
        setCurrentWorkspace={(workspace) => { currentWorkspace = workspace }}
        registerBootstrapHandler={(handler) => { bootstrapHandler = handler }}
      />
    </ContextMenuProvider>,
  )
}

void main().catch((error: unknown) => {
  const rootEl = document.getElementById('root')
  if (rootEl !== null) rootEl.textContent = `Git Panel failed to start: ${error instanceof Error ? error.message : String(error)}`
})
