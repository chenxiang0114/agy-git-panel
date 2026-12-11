/**
 * AI commit-message suggestions through the local `agy` CLI, as async jobs.
 *
 * MCP `tools/call` is request/response and one generation can take 10–45 s,
 * so the work runs as a job: `start` → `poll` (→ `cancel`). Each job wraps the
 * upstream `runSuggest()` with an `LlmFace` whose `stream()` runs `agy` once:
 *
 * - argv only (no shell), fixed safe flags, never `--dangerously-skip-permissions`;
 * - cwd is a fresh empty temp dir (removed in `finally`), never the repository;
 * - child env carries `AGY_GIT_PANEL_SUGGEST=1` so this plugin's own MCP server
 *   and hook exit immediately inside that nested agy session (no recursion).
 *
 * When agy is missing / not logged in / times out / exits non-zero, the job
 * ends with `{ ok: false, error: { code: 'llm-unavailable', message }, promptPreview }`
 * so the client can offer "send to the current conversation" instead.
 */
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { GitPanelConfig } from '../../host/core.js'
import type { SubprocessLike } from '../../host/git.js'
import type { AgentDefaultModelFace, LlmFace } from '../../host/llm-face.js'
import { runSuggest } from '../../host/suggest.js'
import type { GitSuggestRequest, GitSuggestResult } from '../../host/types.js'
import { createSnapshotDepsForWorkspace } from './workspace.js'

export type SuggestJobStatus = 'running' | 'done' | 'error' | 'cancelled'

export type SuggestJobResult =
  | Extract<GitSuggestResult, { ok: true }>
  | (Extract<GitSuggestResult, { ok: false }> & { readonly promptPreview?: string })

export interface SuggestJobSnapshot {
  readonly jobId: string
  readonly status: SuggestJobStatus
  /** Present once the job left `running`. */
  readonly result?: SuggestJobResult
}

export interface ModelEntry {
  readonly id: string
  readonly name: string
}

export interface SuggestManager {
  listModels(force?: boolean): Promise<ModelEntry[]>
  start(req: GitSuggestRequest & { workspace: string }): { jobId: string }
  poll(jobId: string): SuggestJobSnapshot
  cancel(jobId: string): { ok: boolean }
  generate(req: GitSuggestRequest & { workspace: string }, signal?: AbortSignal): Promise<SuggestJobResult>
}

/** Fixed, read-only agy flags. `--dangerously-skip-permissions` is never passed. */
export const AGY_SUGGEST_FLAGS: readonly string[] = [
  '--mode', 'plan',
  '--sandbox',
  '--disable-slash-commands',
  '--effort', 'low',
  '--print-timeout', '45s',
  '--output-format', 'stream-json',
]

export const SUGGEST_ENV_GUARD = 'AGY_GIT_PANEL_SUGGEST'

/** Provider id used for the agy route; model `default` means "no --model flag". */
export const AGY_PROVIDER = 'agy'
export const AGY_DEFAULT_MODEL = 'default'

const MODELS_TTL_MS = 60_000
const MODELS_TIMEOUT_MS = 20_000
/** agy's own `--print-timeout 45s` plus startup slack; upstream's 15 s default would cut it short. */
const AGY_SUGGEST_TIMEOUT_FLOOR_MS = 50_000
const JOB_RETENTION_MS = 10 * 60_000
const STDOUT_MAX_BYTES = 8 * 1024 * 1024
const STDERR_MAX_BYTES = 64 * 1024
const KILL_GRACE_MS = 500
const MESSAGE_MAX_CHARS = 200

export interface RunAgyPromptOptions {
  readonly agyBin: string
  readonly subprocess: SubprocessLike
  readonly prompt: string
  readonly model?: string
  readonly timeoutSec?: number
  readonly signal?: AbortSignal
}

export async function runAgyPrompt(opts: RunAgyPromptOptions): Promise<{ ok: true; text: string } | { ok: false; message: string }> {
  const flags = opts.timeoutSec !== undefined
    ? ['--mode', 'plan', '--sandbox', '--disable-slash-commands', '--effort', 'low', '--print-timeout', `${opts.timeoutSec}s`, '--output-format', 'stream-json']
    : AGY_SUGGEST_FLAGS
  const model = opts.model !== undefined && opts.model !== '' && opts.model !== AGY_DEFAULT_MODEL ? opts.model : undefined
  const dir = await mkdtemp(join(tmpdir(), 'agy-git-panel-suggest-'))
  try {
    const handle = opts.subprocess.spawn({
      argv: [opts.agyBin, ...flags, ...(model !== undefined ? ['--model', model] : []), '-p=' + opts.prompt],
      cwd: dir,
      env: guardEnv(),
      stdio: { stdin: 'ignore', stdout: { collect: { maxBytes: STDOUT_MAX_BYTES } }, stderr: { collect: { maxBytes: STDERR_MAX_BYTES } } },
      graceMs: KILL_GRACE_MS,
      ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    })
    let outcome: Awaited<typeof handle.done>
    try {
      outcome = await handle.done
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      return { ok: false, message: code === 'ENOENT' ? 'agy CLI not found' : `agy CLI failed to start${code !== undefined ? ` (${code})` : ''}` }
    }
    if (opts.signal?.aborted === true) return { ok: false, message: 'agy CLI timed out or was cancelled' }
    const stdout = handle.collected.stdout?.readFrom(0).text ?? ''
    const stderr = handle.collected.stderr?.readFrom(0).text ?? ''
    const parsed = parseAgyStreamJson(stdout)
    if (outcome.exitCode !== 0) {
      return { ok: false, message: `agy CLI exited with ${outcome.exitCode ?? outcome.signal ?? 'unknown status'}${stderrHint(stderr)}` }
    }
    if (parsed.status !== undefined && parsed.status !== 'SUCCESS') {
      return { ok: false, message: `agy CLI returned status ${parsed.status.slice(0, 40)}${stderrHint(stderr)}` }
    }
    return { ok: true, text: parsed.response ?? parsed.text }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => { /* best effort */ })
  }
}

function guardEnv(): Record<string, string | undefined> {
  return { ...process.env, [SUGGEST_ENV_GUARD]: '1' }
}

/** Flatten system + user parts into the single prompt agy receives (also the fallback preview). */
function composePrompt(options: GenerateOptions): string {
  const parts: string[] = []
  if (options.system !== undefined && options.system !== '') parts.push(options.system)
  for (const message of options.messages) {
    for (const part of message.content) {
      if (part.type === 'text' && part.text !== '') parts.push(part.text)
    }
  }
  return parts.join('\n\n')
}

/** Parse agy `--output-format stream-json` NDJSON. */
export function parseAgyStreamJson(stdout: string): { text: string; status?: string; response?: string } {
  let text = ''
  let status: string | undefined
  let response: string | undefined
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    let event: unknown
    try { event = JSON.parse(trimmed) } catch { continue }
    if (event === null || typeof event !== 'object') continue
    const record = event as { event?: unknown; step_update?: unknown; result?: unknown }
    if (record.event === 'step_update' && record.step_update !== null && typeof record.step_update === 'object') {
      const step = record.step_update as { step_type?: unknown; text_delta?: unknown }
      if (step.step_type === 'agent_response' && typeof step.text_delta === 'string') text += step.text_delta
    } else if (record.event === 'result' && record.result !== null && typeof record.result === 'object') {
      const result = record.result as { status?: unknown; response?: unknown }
      if (typeof result.status === 'string') status = result.status
      if (typeof result.response === 'string') response = result.response
    }
  }
  return { text, ...(status !== undefined ? { status } : {}), ...(response !== undefined ? { response } : {}) }
}

/** Short, single-line diagnostic from stderr (skips agy's known benign warning). */
function stderrHint(stderr: string): string {
  const lines = stderr.split('\n').map((l) => l.trim()).filter((l) => l !== '' && !l.startsWith('warning:'))
  const last = lines.at(-1)
  return last === undefined ? '' : `: ${last.slice(0, MESSAGE_MAX_CHARS)}`
}

function parseModels(stdout: string): ModelEntry[] {
  const out: ModelEntry[] = []
  for (const line of stdout.split('\n')) {
    const tab = line.indexOf('\t')
    if (tab <= 0) continue
    const id = line.slice(0, tab).trim()
    const name = line.slice(tab + 1).trim()
    if (id !== '' && !/\s/.test(id)) out.push({ id, name: name === '' ? id : name })
  }
  return out
}

export function createSuggestManager(opts: {
  agyBin?: string
  subprocess: SubprocessLike
  getConfig: () => GitPanelConfig
}): SuggestManager {
  const agyBin = opts.agyBin ?? 'agy'
  const subprocess = opts.subprocess
  const worktreeCache = new Map<string, unknown>()
  const codeWorkspaceCache = new Map<string, unknown>()
  const rootCache = new Map<string, string>()
  const rootNegCache = new Map<string, number>()

  interface Job {
    status: SuggestJobStatus
    result?: SuggestJobResult
    controller: AbortController
  }
  const jobs = new Map<string, Job>()

  let modelsCache: { at: number; models: ModelEntry[] } | undefined
  let modelsInflight: Promise<ModelEntry[]> | undefined

  async function fetchModels(): Promise<ModelEntry[]> {
    try {
      const handle = subprocess.spawn({
        argv: [agyBin, 'models'],
        cwd: tmpdir(),
        env: guardEnv(),
        stdio: { stdin: 'ignore', stdout: { collect: { maxBytes: 1024 * 1024 } }, stderr: { collect: { maxBytes: STDERR_MAX_BYTES } } },
        graceMs: KILL_GRACE_MS,
        signal: AbortSignal.timeout(MODELS_TIMEOUT_MS),
      })
      const outcome = await handle.done
      if (outcome.exitCode !== 0) return []
      const models = parseModels(handle.collected.stdout?.readFrom(0).text ?? '')
      if (models.length > 0) modelsCache = { at: Date.now(), models }
      return models
    } catch {
      return []
    }
  }

  function createAgyLlm(hooks: { onPrompt(prompt: string): void; onFailure(message: string): void }): LlmFace {
    return {
      async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        const prompt = composePrompt(options)
        hooks.onPrompt(prompt)
        const res = await runAgyPrompt({
          agyBin,
          subprocess,
          prompt,
          ...(options.model !== '' ? { model: options.model } : {}),
          ...(options.signal !== undefined ? { signal: options.signal } : {}),
        })
        if (!res.ok) {
          hooks.onFailure(res.message)
          throw new Error(res.message)
        }
        yield { type: 'text-delta', text: res.text }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
  }

  function finish(jobId: string, job: Job, status: SuggestJobStatus, result: SuggestJobResult): void {
    if (job.status === 'running') {
      job.status = status
      job.result = result
    }
    setTimeout(() => { jobs.delete(jobId) }, JOB_RETENTION_MS).unref()
  }

  async function executeSuggest(
    req: GitSuggestRequest & { workspace: string },
    signal: AbortSignal,
  ): Promise<SuggestJobResult> {
    let prompt: string | undefined
    let agyFailure: string | undefined
    try {
      const workspace = typeof req.workspace === 'string' ? req.workspace : ''
      if (workspace === '' || !isAbsolute(workspace)) {
        return { ok: false, error: { code: 'cwd-unavailable', message: 'workspace must be an absolute path' } }
      }
      const base = opts.getConfig()
      const config: GitPanelConfig = { ...base, suggestTimeoutMs: Math.max(base.suggestTimeoutMs, AGY_SUGGEST_TIMEOUT_FLOOR_MS) }
      const llm = createAgyLlm({
        onPrompt: (p) => { prompt = p },
        onFailure: (m) => { agyFailure = m },
      })
      const agentDefault: AgentDefaultModelFace = {
        currentSelection: () => ({ provider: AGY_PROVIDER, model: AGY_DEFAULT_MODEL }),
      }
      const deps = createSnapshotDepsForWorkspace({
        workspace,
        config,
        subprocess,
        worktreeCache,
        codeWorkspaceCache,
        rootCache,
        rootNegCache,
        signal,
        getLlm: () => llm,
        getAgentDefaultModel: () => agentDefault,
      })
      const request: GitSuggestRequest = {
        sessionId: typeof req.sessionId === 'string' && req.sessionId !== '' ? req.sessionId : 'agy-git-panel',
        ...(req.paths !== undefined ? { paths: req.paths } : {}),
        ...(req.repo !== undefined ? { repo: req.repo } : {}),
      }
      const result = await runSuggest(deps, config, request)
      if (signal.aborted) return { ok: false, error: { code: 'cancelled' } }
      if (result.ok) return result
      let error = result.error
      if (prompt !== undefined && (error.code === 'llm-error' || agyFailure !== undefined)) {
        error = { code: 'llm-unavailable', message: agyFailure ?? error.message ?? 'agy CLI unavailable' }
      }
      return {
        ok: false,
        error,
        ...(prompt !== undefined ? { promptPreview: prompt } : {}),
      }
    } catch {
      if (signal.aborted) return { ok: false, error: { code: 'cancelled' } }
      return {
        ok: false,
        error: { code: 'llm-error', message: 'suggest failed unexpectedly' },
        ...(prompt !== undefined ? { promptPreview: prompt } : {}),
      }
    }
  }

  async function runJob(jobId: string, job: Job, req: GitSuggestRequest & { workspace: string }): Promise<void> {
    const result = await executeSuggest(req, job.controller.signal)
    if (result.ok) {
      finish(jobId, job, 'done', result)
      return
    }
    finish(jobId, job, result.error.code === 'cancelled' ? 'cancelled' : 'error', result)
  }

  return {
    listModels(force = false) {
      if (!force && modelsCache !== undefined && Date.now() - modelsCache.at < MODELS_TTL_MS) {
        return Promise.resolve(modelsCache.models)
      }
      modelsInflight ??= fetchModels().finally(() => { modelsInflight = undefined })
      return modelsInflight
    },

    start(req) {
      const jobId = randomUUID()
      const job: Job = { status: 'running', controller: new AbortController() }
      jobs.set(jobId, job)
      void runJob(jobId, job, req)
      return { jobId }
    },

    poll(jobId) {
      const job = typeof jobId === 'string' ? jobs.get(jobId) : undefined
      if (job === undefined) {
        return { jobId, status: 'error', result: { ok: false, error: { code: 'not-found', message: 'unknown suggest job' } } }
      }
      return { jobId, status: job.status, ...(job.result !== undefined ? { result: job.result } : {}) }
    },

    cancel(jobId) {
      const job = typeof jobId === 'string' ? jobs.get(jobId) : undefined
      if (job === undefined || job.status !== 'running') return { ok: false }
      job.status = 'cancelled'
      job.result = { ok: false, error: { code: 'cancelled' } }
      job.controller.abort()
      setTimeout(() => { jobs.delete(jobId) }, JOB_RETENTION_MS).unref()
      return { ok: true }
    },

    generate(req, signal) {
      const controller = new AbortController()
      const onAbort = (): void => controller.abort()
      if (signal !== undefined) {
        if (signal.aborted) controller.abort()
        else signal.addEventListener('abort', onAbort, { once: true })
      }
      return executeSuggest(req, controller.signal).finally(() => {
        signal?.removeEventListener('abort', onAbort)
      })
    },
  }
}
