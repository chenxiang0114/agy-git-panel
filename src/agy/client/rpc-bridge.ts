/**
 * Client RPC bridge: the upstream `GitPanelRemote` face (plus host state /
 * workspace / model calls) over MCP App `app.callServerTool`.
 *
 * Antigravity allows at most 4 concurrent `tools/call` per app; every call goes
 * through `RpcConcurrencyQueue` (max 3 in flight, one slot of headroom), where
 * interactive requests jump ahead of queued background polls.
 *
 * `suggest()` wraps the async job tools (`app_suggest_start` → `poll` →
 * `cancel`) behind the original one-call `suggest(req, signal)` contract.
 */
import type {
  GitActionRequest, GitActionResult, GitOpenFileRequest, GitOpenFileResult, GitQueryRequest, GitQueryResponse,
  GitSnapshotRequest, GitSnapshotResult, GitSuggestRequest, GitSuggestResult, GitVersionInfo, GitVersionRequest,
  GitWriteFileRequest, GitWriteFileResult,
} from '../../client/types.js'
import type { GitPanelRemote } from '../../client/rpc.js'

export type RpcPriority = 'interactive' | 'poll'

export const RPC_MAX_CONCURRENT = 3

interface QueueEntry {
  readonly start: () => void
  readonly cancel: () => void
}

function abortError(): Error {
  const error = new Error('The operation was aborted')
  error.name = 'AbortError'
  return error
}

/**
 * Priority semaphore for tool calls: at most `maxConcurrent` tasks run; queued
 * `interactive` tasks always start before queued `poll` tasks. A task aborted
 * while queued never starts (its promise rejects with an AbortError).
 */
export class RpcConcurrencyQueue {
  readonly maxConcurrent: number
  private running = 0
  private peak = 0
  private readonly queues: Record<RpcPriority, QueueEntry[]> = { interactive: [], poll: [] }

  constructor(maxConcurrent: number = RPC_MAX_CONCURRENT) {
    this.maxConcurrent = Math.max(1, Math.floor(maxConcurrent))
  }

  /** Tasks currently running. */
  get active(): number { return this.running }
  /** Tasks waiting for a slot. */
  get pending(): number { return this.queues.interactive.length + this.queues.poll.length }
  /** Highest `active` ever observed. */
  get peakActive(): number { return this.peak }

  run<T>(task: (signal?: AbortSignal) => Promise<T>, opts: { priority?: RpcPriority; signal?: AbortSignal } = {}): Promise<T> {
    const priority: RpcPriority = opts.priority === 'poll' ? 'poll' : 'interactive'
    const signal = opts.signal
    return new Promise<T>((resolve, reject) => {
      if (signal?.aborted === true) {
        reject(abortError())
        return
      }
      const queue = this.queues[priority]
      const onAbort = (): void => {
        const index = queue.indexOf(entry)
        if (index >= 0) {
          queue.splice(index, 1)
          reject(abortError())
        }
      }
      const entry: QueueEntry = {
        start: () => {
          signal?.removeEventListener('abort', onAbort)
          this.running += 1
          if (this.running > this.peak) this.peak = this.running
          let promise: Promise<T>
          try {
            promise = Promise.resolve(task(signal))
          } catch (error) {
            promise = Promise.reject(error)
          }
          promise.then(resolve, reject).finally(() => {
            this.running -= 1
            this.pump()
          })
        },
        cancel: onAbort,
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      queue.push(entry)
      this.pump()
    })
  }

  private pump(): void {
    while (this.running < this.maxConcurrent) {
      const next = this.queues.interactive.shift() ?? this.queues.poll.shift()
      if (next === undefined) return
      next.start()
    }
  }
}

/** The structural slice of the ext-apps `App` the bridge needs. */
export interface ToolCallerLike {
  callServerTool(
    params: { name: string; arguments?: Record<string, unknown> },
    options?: { signal?: AbortSignal },
  ): Promise<{ content?: unknown; structuredContent?: unknown; isError?: boolean }>
}

/** Persisted host state (mirror of src/agy/host/state-store.ts). */
export interface HostState {
  readonly config: Record<string, unknown>
  readonly uiPrefs: Record<string, unknown>
  readonly recentWorkspaces: readonly string[]
  readonly pinnedWorkspaces: Readonly<Record<string, boolean>>
}

export interface AgyProjectItem {
  readonly id: string
  readonly name: string
  readonly path: string
  readonly isGit: boolean
  readonly isGithub: boolean
  readonly repoSlug?: string
}

export interface GetStateResult {
  readonly state: HostState
  readonly activeWorkspace: string
  readonly activeWorkspaceUpdatedAt?: number
  readonly agyProjects?: readonly AgyProjectItem[]
  readonly resolved: { readonly workspace: string; readonly source: string }
  readonly agyCliAvailable: boolean
}

export type SaveStateResult =
  | { readonly ok: true; readonly state: HostState }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message?: string } }

export type SetWorkspaceResult =
  | { readonly ok: true; readonly workspace: string; readonly pinned: boolean; readonly recentWorkspaces: readonly string[]; readonly agyProjects?: readonly AgyProjectItem[] }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message?: string } }

export interface ModelEntry {
  readonly id: string
  readonly name: string
}

export interface ListModelsResult {
  readonly ok: boolean
  readonly agyCliAvailable: boolean
  readonly models: readonly ModelEntry[]
}

export interface SuggestUnavailableInfo {
  readonly message?: string
  readonly promptPreview: string
}

export type SmartSyncJobStatus = 'running' | 'done' | 'error' | 'cancelled'
export type SmartSyncPhase = 'inspect' | 'suggest' | 'commit' | 'fetch' | 'merge' | 'resolve-conflicts' | 'push' | 'done'

export type SmartSyncResult =
  | {
    readonly ok: true
    readonly branch: string
    readonly commitHash?: string
    readonly commitMessage?: string
    readonly pulledCommits: number
    readonly merged: boolean
    readonly resolvedConflicts: readonly string[]
    readonly pushed: boolean
    readonly published: boolean
    readonly summary: string
  }
  | {
    readonly ok: false
    readonly phase: SmartSyncPhase
    readonly error: { readonly code: string; readonly message: string }
    readonly conflictedFiles?: readonly string[]
    readonly sensitiveFiles?: readonly string[]
    readonly committed?: boolean
    readonly commitHash?: string
    readonly commitMessage?: string
    readonly needsAgentHandoff?: boolean
    readonly handoffPrompt?: string
  }

export interface SmartSyncJobSnapshot {
  readonly jobId: string
  readonly status: SmartSyncJobStatus
  readonly phase: SmartSyncPhase
  readonly detail?: string
  readonly result?: SmartSyncResult
}

export interface AgyHostBridge {
  readonly queue: RpcConcurrencyQueue
  getState(priority?: RpcPriority): Promise<GetStateResult>
  saveState(patch: { config?: Record<string, unknown>; uiPrefs?: Record<string, unknown>; pinnedWorkspaces?: Record<string, boolean> }): Promise<SaveStateResult>
  setWorkspace(workspace: string, pinned?: boolean): Promise<SetWorkspaceResult>
  listModels(force?: boolean): Promise<ListModelsResult>
  smartSync(workspace: string, opts?: { signal?: AbortSignal; onProgress?: (snap: SmartSyncJobSnapshot) => void }): Promise<SmartSyncResult>
  /** Resolve a browse-root-relative file to its absolute path without opening it. */
  resolveFile(request: GitOpenFileRequest, signal?: AbortSignal): Promise<GitOpenFileResult>
  /** Notified when a suggest job ends with `llm-unavailable` and a prompt preview. */
  onSuggestUnavailable(listener: (info: SuggestUnavailableInfo) => void): () => void
}

export type RpcBridge = GitPanelRemote & AgyHostBridge

export interface RpcBridgeOptions {
  readonly queue?: RpcConcurrencyQueue
  /** Delay between suggest polls (default 800 ms). */
  readonly pollIntervalMs?: number
}

type Failure = { ok: false; error: { code: string; message?: string } }

function textOf(content: unknown): string {
  if (!Array.isArray(content)) return ''
  const first = content.find((c) => c !== null && typeof c === 'object' && (c as { type?: unknown }).type === 'text') as { text?: unknown } | undefined
  return typeof first?.text === 'string' ? first.text : ''
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) { reject(abortError()); return }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(abortError())
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Build the bridge.
 * @param app - the connected ext-apps `App` (or any `callServerTool` face).
 * @param getWorkspace - the panel's workspace; receives the request's sessionId
 *   so a caller can bind requests to the workspace they were issued for.
 */
export function createRpcBridge(
  app: ToolCallerLike,
  getWorkspace: (sessionId?: string) => string,
  options: RpcBridgeOptions = {},
): RpcBridge {
  const queue = options.queue ?? new RpcConcurrencyQueue(RPC_MAX_CONCURRENT)
  const pollIntervalMs = options.pollIntervalMs ?? 800
  const unavailableListeners = new Set<(info: SuggestUnavailableInfo) => void>()

  async function call<T>(name: string, args: Record<string, unknown>, priority: RpcPriority, signal?: AbortSignal): Promise<T> {
    const res = await queue.run(
      (s) => app.callServerTool({ name, arguments: args }, s !== undefined ? { signal: s } : undefined),
      { priority, ...(signal !== undefined ? { signal } : {}) },
    )
    if (res.isError === true) throw new Error(textOf(res.content) || `${name} failed`)
    if (res.structuredContent !== null && typeof res.structuredContent === 'object') return res.structuredContent as T
    const text = textOf(res.content)
    try {
      return JSON.parse(text) as T
    } catch {
      throw new Error(`${name}: malformed tool result`)
    }
  }

  function failure(error: unknown, signal?: AbortSignal): Failure {
    const aborted = signal?.aborted === true || (error instanceof Error && error.name === 'AbortError')
    return { ok: false, error: { code: aborted ? 'cancelled' : 'transport', message: error instanceof Error ? error.message : String(error) } }
  }

  async function git<T>(name: string, request: { sessionId?: string }, priority: RpcPriority, signal?: AbortSignal, extra?: Record<string, unknown>): Promise<T | Failure> {
    try {
      return await call<T>(name, { workspace: getWorkspace(request.sessionId), request, ...extra }, priority, signal)
    } catch (error) {
      return failure(error, signal)
    }
  }

  async function suggest(request: GitSuggestRequest, signal?: AbortSignal): Promise<GitSuggestResult> {
    let jobId: string
    try {
      const started = await call<{ jobId?: unknown }>('app_suggest_start', { workspace: getWorkspace(request.sessionId), request }, 'interactive', signal)
      if (typeof started.jobId !== 'string') return { ok: false, error: { code: 'git-error', message: 'suggest job did not start' } }
      jobId = started.jobId
    } catch (error) {
      return failure(error, signal) as GitSuggestResult
    }
    try {
      for (;;) {
        await sleep(pollIntervalMs, signal)
        const snap = await call<{ status?: unknown; result?: unknown }>('app_suggest_poll', { jobId }, 'poll', signal)
        if (snap.status === 'running') continue
        const res = (snap.result ?? { ok: false, error: { code: 'git-error', message: 'suggest job ended without a result' } }) as GitSuggestResult & { promptPreview?: unknown }
        if (!res.ok && (res.error.code as string) === 'llm-unavailable' && typeof res.promptPreview === 'string' && res.promptPreview !== '') {
          const info: SuggestUnavailableInfo = { promptPreview: res.promptPreview, ...(res.error.message !== undefined ? { message: res.error.message } : {}) }
          for (const listener of [...unavailableListeners]) {
            try { listener(info) } catch { /* listener bugs never break the reply */ }
          }
        }
        return res
      }
    } catch (error) {
      if (signal?.aborted === true) {
        void call('app_suggest_cancel', { jobId }, 'interactive').catch(() => undefined)
        return { ok: false, error: { code: 'cancelled' } }
      }
      return failure(error, signal) as GitSuggestResult
    }
  }

  async function smartSync(
    workspace: string,
    opts?: { signal?: AbortSignal; onProgress?: (snap: SmartSyncJobSnapshot) => void },
  ): Promise<SmartSyncResult> {
    const signal = opts?.signal
    let jobId: string
    try {
      const started = await call<{ jobId?: unknown }>('app_smart_sync_start', { workspace }, 'interactive', signal)
      if (typeof started.jobId !== 'string') {
        return { ok: false, phase: 'inspect', error: { code: 'transport', message: 'smart sync job did not start' } }
      }
      jobId = started.jobId
    } catch (error) {
      const f = failure(error, signal)
      return { ok: false, phase: 'inspect', error: { code: f.error.code, message: f.error.message ?? 'smart sync start failed' } }
    }
    try {
      for (;;) {
        await sleep(pollIntervalMs, signal)
        const snap = await call<SmartSyncJobSnapshot>('app_smart_sync_poll', { jobId }, 'poll', signal)
        if (snap.status === 'running') {
          opts?.onProgress?.(snap)
          continue
        }
        return snap.result ?? { ok: false, phase: snap.phase ?? 'inspect', error: { code: 'transport', message: 'smart sync ended without a result' } }
      }
    } catch (error) {
      if (signal?.aborted === true) {
        void call('app_smart_sync_cancel', { jobId }, 'interactive').catch(() => undefined)
        return { ok: false, phase: 'inspect', error: { code: 'cancelled', message: 'cancelled' } }
      }
      const f = failure(error, signal)
      return { ok: false, phase: 'inspect', error: { code: f.error.code, message: f.error.message ?? 'smart sync failed' } }
    }
  }

  return {
    queue,
    snapshot: (request: GitSnapshotRequest, signal?: AbortSignal) => git<GitSnapshotResult>('app_snapshot', request, 'poll', signal) as Promise<GitSnapshotResult>,
    run: (request: GitActionRequest, signal?: AbortSignal) => git<GitActionResult>('app_run', request, 'interactive', signal) as Promise<GitActionResult>,
    query: (request: GitQueryRequest, signal?: AbortSignal) => git<GitQueryResponse>('app_query', request, 'interactive', signal) as Promise<GitQueryResponse>,
    suggest,
    smartSync,
    version: async (request: GitVersionRequest, signal?: AbortSignal) => {
      try {
        return await call<GitVersionInfo>('app_version', { request }, 'poll', signal)
      } catch (error) {
        return failure(error, signal)
      }
    },
    openFile: (request: GitOpenFileRequest, signal?: AbortSignal) => git<GitOpenFileResult>('app_open_file', request, 'interactive', signal) as Promise<GitOpenFileResult>,
    writeFile: (request: GitWriteFileRequest, signal?: AbortSignal) => git<GitWriteFileResult>('app_write_file', request, 'interactive', signal) as Promise<GitWriteFileResult>,
    resolveFile: (request: GitOpenFileRequest, signal?: AbortSignal) => git<GitOpenFileResult>('app_open_file', request, 'interactive', signal, { resolveOnly: true }) as Promise<GitOpenFileResult>,
    getState: (priority: RpcPriority = 'interactive') => call<GetStateResult>('app_get_state', {}, priority),
    saveState: async (patch) => {
      try {
        return await call<SaveStateResult>('app_save_state', patch as Record<string, unknown>, 'interactive')
      } catch (error) {
        return failure(error)
      }
    },
    setWorkspace: async (workspace, pinned) => {
      try {
        return await call<SetWorkspaceResult>('app_set_workspace', { workspace, ...(pinned !== undefined ? { pinned } : {}) }, 'interactive')
      } catch (error) {
        return failure(error)
      }
    },
    listModels: async (force) => {
      try {
        return await call<ListModelsResult>('app_list_models', force === true ? { force: true } : {}, 'interactive')
      } catch {
        return { ok: false, agyCliAvailable: false, models: [] }
      }
    },
    onSuggestUnavailable: (listener) => {
      unavailableListeners.add(listener)
      return () => { unavailableListeners.delete(listener) }
    },
  }
}
