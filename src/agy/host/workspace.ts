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
import { existsSync, realpathSync, statSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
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

export interface AgyProjectEntry {
  readonly id: string
  readonly name: string
  readonly path: string
  readonly isGit: boolean
  readonly isGithub: boolean
  readonly repoSlug?: string
}

export interface ActiveWorkspaceRecord {
  readonly workspace: string
  readonly updatedAt: number
}

function defaultProjectsDir(): string {
  const fromEnv = process.env.AGY_GIT_PANEL_PROJECTS_DIR
  if (typeof fromEnv === 'string' && fromEnv !== '') return fromEnv
  return join(homedir(), '.gemini', 'config', 'projects')
}

export function extractGithubSlug(remoteUrl: string): string | undefined {
  const m = /github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?$/i.exec(remoteUrl.trim())
  return m?.[1]
}

async function inspectGitRepo(dir: string): Promise<{ isGit: boolean; isGithub: boolean; repoSlug?: string }> {
  const dotGit = join(dir, '.git')
  if (!existsSync(dotGit)) return { isGit: false, isGithub: false }
  try {
    const st = statSync(dotGit)
    if (st.isFile()) return { isGit: true, isGithub: false }
    const cfg = await readFile(join(dotGit, 'config'), 'utf8')
    let isGithub = false
    let repoSlug: string | undefined
    for (const line of cfg.split(/\r?\n/)) {
      const m = /^\s*url\s*=\s*(.+)$/.exec(line)
      if (!m) continue
      const slug = extractGithubSlug(m[1])
      if (slug !== undefined) {
        isGithub = true
        repoSlug ??= slug
      }
    }
    return { isGit: true, isGithub, ...(repoSlug !== undefined ? { repoSlug } : {}) }
  } catch {
    return { isGit: true, isGithub: false }
  }
}

/** Discover Antigravity projects configured under `~/.gemini/config/projects/*.json`. */
export async function discoverAgyProjects(projectsDir = defaultProjectsDir()): Promise<AgyProjectEntry[]> {
  let entries: string[]
  try {
    entries = await readdir(projectsDir)
  } catch {
    return []
  }
  const seen = new Set<string>()
  const items: AgyProjectEntry[] = []
  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue
    let raw: unknown
    try {
      raw = JSON.parse(await readFile(join(projectsDir, entry), 'utf8'))
    } catch {
      continue
    }
    if (raw === null || typeof raw !== 'object') continue
    const obj = raw as {
      id?: unknown
      name?: unknown
      projectResources?: { resources?: Array<{ gitFolder?: { folderUri?: unknown } }> }
    }
    const resources = Array.isArray(obj.projectResources?.resources) ? obj.projectResources.resources : []
    for (const res of resources) {
      const picked = pickAuto(res?.gitFolder?.folderUri)
      if (picked === undefined || seen.has(picked)) continue
      seen.add(picked)
      const git = await inspectGitRepo(picked)
      const id = typeof obj.id === 'string' && obj.id !== '' ? obj.id : entry.replace(/\.json$/, '')
      const name = typeof obj.name === 'string' && obj.name.trim() !== '' ? obj.name.trim() : (picked.split('/').pop() ?? picked)
      items.push({
        id,
        name,
        path: picked,
        isGit: git.isGit,
        isGithub: git.isGithub,
        ...(git.repoSlug !== undefined ? { repoSlug: git.repoSlug } : {}),
      })
    }
  }
  items.sort((a, b) => {
    if (a.isGithub !== b.isGithub) return a.isGithub ? -1 : 1
    if (a.isGit !== b.isGit) return a.isGit ? -1 : 1
    return a.name.localeCompare(b.name)
  })
  return items
}

export async function resolveProjectById(projectId: string, projectsDir = defaultProjectsDir()): Promise<string | undefined> {
  if (!projectId || projectId === 'outside-of-project') return undefined
  let raw: unknown
  try {
    raw = JSON.parse(await readFile(join(projectsDir, `${projectId}.json`), 'utf8'))
  } catch {
    return undefined
  }
  if (raw === null || typeof raw !== 'object') return undefined
  const obj = raw as { projectResources?: { resources?: Array<{ gitFolder?: { folderUri?: unknown } }> } }
  const resources = Array.isArray(obj.projectResources?.resources) ? obj.projectResources.resources : []
  for (const res of resources) {
    const picked = pickAuto(res?.gitFolder?.folderUri)
    if (picked !== undefined) return picked
  }
  return undefined
}

/** Read the hook-recorded workspace and its update timestamp. */
export async function readActiveWorkspaceRecord(dataDir: string): Promise<ActiveWorkspaceRecord | undefined> {
  const file = join(dataDir, ACTIVE_WORKSPACE_FILE)
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch {
    return undefined
  }
  try {
    const raw: unknown = JSON.parse(text)
    if (raw === null || typeof raw !== 'object') return undefined
    const record = raw as { workspace?: unknown; cwd?: unknown; updatedAt?: unknown }
    const workspace = pickAuto(record.workspace) ?? pickAuto(record.cwd)
    if (workspace === undefined) return undefined
    let updatedAt = typeof record.updatedAt === 'string' ? Date.parse(record.updatedAt) : Number.NaN
    if (!Number.isFinite(updatedAt)) {
      try { updatedAt = (await stat(file)).mtimeMs } catch { updatedAt = 0 }
    }
    return { workspace, updatedAt }
  } catch {
    return undefined
  }
}

/** Read the hook-recorded workspace; missing / corrupt / disallowed → undefined. */
export async function readActiveWorkspace(dataDir: string): Promise<string | undefined> {
  return (await readActiveWorkspaceRecord(dataDir))?.workspace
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
  /** Override `~/.gemini/config/projects` for tests. */
  projectsDir?: string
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

  const envProjectId = process.env.ANTIGRAVITY_PROJECT_ID
  if (typeof envProjectId === 'string' && envProjectId !== '') {
    const byProject = await resolveProjectById(envProjectId, opts.projectsDir)
    if (byProject !== undefined) return { workspace: byProject, source: 'recent' }
  }

  for (const recent of opts.state.recentWorkspaces ?? []) {
    const picked = pickAuto(recent)
    if (picked !== undefined) return { workspace: picked, source: 'recent' }
  }

  const projects = await discoverAgyProjects(opts.projectsDir)
  if (projects.length > 0) return { workspace: projects[0].path, source: 'recent' }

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
