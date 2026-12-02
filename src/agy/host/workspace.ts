/**
 * Workspace resolution for a newly opened panel, plus `SnapshotDeps` wiring
 * for one explicit workspace.
 *
 * Priority: explicit > MCP roots/list (1000 ms guard) > hook
 * (`active-workspace.json`) > state `recentWorkspaces` > none.
 *
 * Automatic sources (roots / hook / recent) must pass `isAllowedAutoWorkspace`,
 * which refuses `/`, the user's home directory and anything under the plugin
 * install dir, so git never scans the whole disk by accident. An explicit
 * workspace is the user's own choice and is only required to be non-empty.
 */
import { realpathSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, parse, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { SnapshotDeps, GitPanelConfig, WorktreeCertCacheEntry } from '../../host/core.js'
import type { CodeWorkspaceCacheEntry } from '../../host/code-workspace.js'
import { createFsDeps } from '../../host/fs-deps.js'
import { createGitRunner } from '../../host/git.js'
import type { SubprocessLike } from '../../host/git.js'
import type { AgentDefaultModelFace, LlmFace } from '../../host/llm-face.js'
import type { PersistedState } from './state-store.js'

export type WorkspaceResolutionSource = 'explicit' | 'roots' | 'hook' | 'recent' | 'none'

export const ROOTS_TIMEOUT_MS = 1000
export const ACTIVE_WORKSPACE_FILE = 'active-workspace.json'

function realOrSelf(path: string): string {
  try { return realpathSync(path) } catch { return path }
}

function isSameOrInside(dir: string, base: string): boolean {
  return dir === base || dir.startsWith(base.endsWith(sep) ? base : base + sep)
}

/** True when `dir` may be picked automatically (never `/`, `~`, or the plugin dir). */
export function isAllowedAutoWorkspace(dir: string): boolean {
  if (typeof dir !== 'string' || dir.trim() === '' || dir.includes('\u0000')) return false
  if (!isAbsolute(dir)) return false
  const lexical = resolve(dir)
  const home = resolve(homedir())
  const plugins = join(home, '.gemini', 'config', 'plugins')
  const candidates = [lexical, realOrSelf(lexical)]
  const homes = [home, realOrSelf(home)]
  const pluginDirs = [plugins, realOrSelf(plugins)]
  for (const candidate of candidates) {
    if (parse(candidate).root === candidate) return false
    if (homes.includes(candidate)) return false
    if (pluginDirs.some((p) => isSameOrInside(candidate, p))) return false
  }
  return true
}

function isExistingDirectory(dir: string): boolean {
  try { return statSync(dir).isDirectory() } catch { return false }
}

/** Accept a plain absolute path or a `file://` URI; anything else → undefined. */
function toPath(value: unknown): string | undefined {
  if (typeof value !== 'string' || value === '') return undefined
  if (value.startsWith('file:')) {
    try { return fileURLToPath(value) } catch { return undefined }
  }
  return value
}

function pickAuto(value: unknown): string | undefined {
  const path = toPath(value)
  if (path === undefined || !isAllowedAutoWorkspace(path)) return undefined
  const resolved = resolve(path)
  return isExistingDirectory(resolved) ? resolved : undefined
}

/** Read the hook-recorded workspace; missing / corrupt / disallowed → undefined. */
export async function readActiveWorkspace(dataDir: string): Promise<string | undefined> {
  let text: string
  try {
    text = await readFile(join(dataDir, ACTIVE_WORKSPACE_FILE), 'utf8')
  } catch {
    return undefined
  }
  try {
    const raw: unknown = JSON.parse(text)
    if (raw === null || typeof raw !== 'object') return undefined
    const record = raw as { workspace?: unknown; cwd?: unknown }
    return pickAuto(record.workspace) ?? pickAuto(record.cwd)
  } catch {
    return undefined
  }
}

async function rootsWithTimeout(listRoots: () => Promise<string[]>, timeoutMs: number): Promise<string[]> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<string[]>((resolveTimeout) => {
    timer = setTimeout(() => resolveTimeout([]), timeoutMs)
  })
  try {
    const call = Promise.resolve().then(listRoots).then(
      (roots) => (Array.isArray(roots) ? roots : []),
      () => [] as string[],
    )
    return await Promise.race([call, timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export async function resolveInitialWorkspace(opts: {
  explicit?: string
  listRoots?: () => Promise<string[]>
  dataDir: string
  state: PersistedState
  /** Override for tests; defaults to ROOTS_TIMEOUT_MS. */
  rootsTimeoutMs?: number
}): Promise<{ workspace: string; source: WorkspaceResolutionSource }> {
  const explicit = toPath(opts.explicit)
  if (explicit !== undefined && explicit.trim() !== '') {
    return { workspace: resolve(explicit), source: 'explicit' }
  }

  if (opts.listRoots !== undefined) {
    const roots = await rootsWithTimeout(opts.listRoots, opts.rootsTimeoutMs ?? ROOTS_TIMEOUT_MS)
    for (const root of roots) {
      const picked = pickAuto(root)
      if (picked !== undefined) return { workspace: picked, source: 'roots' }
    }
  }

  const hooked = await readActiveWorkspace(opts.dataDir)
  if (hooked !== undefined) return { workspace: hooked, source: 'hook' }

  for (const recent of opts.state.recentWorkspaces ?? []) {
    const picked = pickAuto(recent)
    if (picked !== undefined) return { workspace: picked, source: 'recent' }
  }

  return { workspace: '', source: 'none' }
}

/**
 * Upstream `SnapshotDeps` bound to one workspace: every session id resolves to
 * that directory, so the stateless upstream endpoints run against the panel's
 * own (explicitly passed) workspace.
 */
export function createSnapshotDepsForWorkspace(opts: {
  workspace: string
  config: GitPanelConfig
  subprocess: SubprocessLike
  worktreeCache: Map<string, unknown>
  codeWorkspaceCache: Map<string, unknown>
  signal?: AbortSignal
  rootCache?: Map<string, string>
  rootNegCache?: Map<string, number>
  checkoutRoles?: Map<string, 'main' | 'linked'>
  getLlm?: () => LlmFace | undefined
  getAgentDefaultModel?: () => AgentDefaultModelFace | undefined
}): SnapshotDeps {
  const workspace = opts.workspace
  return {
    run: createGitRunner(opts.subprocess, opts.config.timeoutMs, opts.config.maxBytes),
    fs: createFsDeps(),
    sessions: {
      liveCwd: () => (workspace === '' ? undefined : workspace),
      persistedMeta: async () => (workspace === '' ? undefined : { cwd: workspace }),
    },
    worktreeCache: opts.worktreeCache as Map<string, WorktreeCertCacheEntry>,
    codeWorkspaceCache: opts.codeWorkspaceCache as Map<string, CodeWorkspaceCacheEntry>,
    ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    ...(opts.rootCache !== undefined ? { rootCache: opts.rootCache } : {}),
    ...(opts.rootNegCache !== undefined ? { rootNegCache: opts.rootNegCache } : {}),
    ...(opts.checkoutRoles !== undefined ? { checkoutRoles: opts.checkoutRoles } : {}),
    ...(opts.getLlm !== undefined ? { getLlm: opts.getLlm } : {}),
    ...(opts.getAgentDefaultModel !== undefined ? { getAgentDefaultModel: opts.getAgentDefaultModel } : {}),
  }
}
