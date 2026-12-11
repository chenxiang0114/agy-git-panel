/**
 * agy-git-panel MCP server (Antigravity MCP App).
 *
 * - One resource: `ui://agy-git-panel/app.html` (`text/html;profile=mcp-app`),
 *   read from disk on every `resources/read` so `AGY_GIT_PANEL_HTML` can point at
 *   a hot-rebuilt file during development.
 * - One model-visible tool, `git_panel_open`, bound to the `aux_pane` and
 *   `global` entrypoints. It returns only light bootstrap metadata (< 1 MiB).
 * - Thirteen app-only tools (`_meta.ui.visibility: ['app']`). Every Git tool
 *   takes the panel's own `workspace` explicitly, so several mounted panels never
 *   share an "active" workspace on the server.
 *
 * `roots/list` is never requested during the handshake: it is queried lazily the
 * first time `git_panel_open` needs to resolve a workspace (1 s guard), and again
 * only after the client reports `notifications/roots/list_changed`.
 */
import { constants as fsConstants, existsSync, statSync } from 'node:fs'
import { access, readFile } from 'node:fs/promises'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  RootsListChangedNotificationSchema,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { DEFAULT_CONFIG, resolveBrowseRoot, snapshotForSession, type GitPanelConfig } from '../../host/core.js'
import type { SubprocessLike } from '../../host/git.js'
import { canOpenWithSystem, openWithSystem } from '../../host/open-file.js'
import { writeWorkspaceFile } from '../../host/write-file.js'
import { runAction } from '../../host/actions.js'
import { isFlowAction, runFlowAction } from '../../host/flow-ops.js'
import { runQuery } from '../../host/queries.js'
import { checkLatestVersion, readVersionInfo } from '../../host/version.js'
import type {
  GitActionRequest, GitOpenFileRequest, GitQueryRequest, GitSnapshotRequest, GitSuggestRequest, GitWriteFileRequest,
} from '../../host/types.js'
import { createNodeSubprocess } from './subprocess.js'
import { createStateStore, type PersistedState } from './state-store.js'
import { createSnapshotDepsForWorkspace, discoverAgyProjects, readActiveWorkspaceRecord, resolveInitialWorkspace, ROOTS_TIMEOUT_MS } from './workspace.js'
import { createSuggestManager } from './agy-llm.js'
import { createSmartSyncManager, type ConflictFileResolver } from './smart-sync.js'

export const APP_URI = 'ui://agy-git-panel/app.html'
export const APP_MIME = 'text/html;profile=mcp-app'
export const HTML_ENV = 'AGY_GIT_PANEL_HTML'
export const PANEL_TITLE = 'Git Panel'
export const SERVER_NAME = 'agy-git-panel'
export const SERVER_VERSION = '0.1.0'

/** The 16 app-only tools, in registration order (pinned by the stdio test). */
export const APP_TOOL_NAMES = [
  'app_snapshot', 'app_query', 'app_run', 'app_version', 'app_open_file', 'app_write_file',
  'app_suggest_start', 'app_suggest_poll', 'app_suggest_cancel',
  'app_smart_sync_start', 'app_smart_sync_poll', 'app_smart_sync_cancel',
  'app_get_state', 'app_save_state', 'app_set_workspace', 'app_list_models',
] as const

const APP_ONLY_META = { ui: { visibility: ['app'] } } as const

/** Bootstrap payloads above this drop `uiPrefs` so the trajectory stays < 1 MiB. */
const BOOTSTRAP_SOFT_LIMIT = 900 * 1024
/** Upper bound for one persisted `uiPrefs` payload. */
const UI_PREFS_MAX_BYTES = 512 * 1024
const WORKSPACE_MAX_CHARS = 4096
const WORKSPACE_CACHE_MAX = 16
const AGY_PROBE_TTL_MS = 60_000

export interface AgyGitServerOptions {
  /** `${PLUGIN_DATA}`: holds `state.json` and the hook's `active-workspace.json`. */
  readonly dataDir: string
  /** Explicit `app.html`; otherwise `AGY_GIT_PANEL_HTML`, then the built `dist/app.html`. */
  readonly htmlPath?: string
  /** package.json read by `app_version`. */
  readonly manifestPath?: string
  /** `agy` CLI binary used for AI commit suggestions (default `agy` on PATH). */
  readonly agyBin?: string
  readonly subprocess?: SubprocessLike
  readonly rootsTimeoutMs?: number
  readonly resolveConflictFile?: ConflictFileResolver
}

export interface AgyGitServer {
  readonly server: McpServer
  close(): Promise<void>
}

type Caches = {
  worktreeCache: Map<string, unknown>
  codeWorkspaceCache: Map<string, unknown>
  rootCache: Map<string, string>
  rootNegCache: Map<string, number>
  checkoutRoles: Map<string, 'main' | 'linked'>
}

const moduleDir = dirname(fileURLToPath(import.meta.url))

/** First existing candidate, else the first one (so the error names a real path). */
function firstExisting(candidates: readonly string[]): string {
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return candidates[0]
}

/** Built bundle: dist/server.mjs → dist/app.html; source run: src/agy/host → dist/app.html. */
function defaultHtmlPath(): string {
  return firstExisting([join(moduleDir, 'app.html'), join(moduleDir, '..', '..', '..', 'dist', 'app.html')])
}

function defaultManifestPath(): string {
  return firstExisting([join(moduleDir, '..', 'package.json'), join(moduleDir, '..', '..', '..', 'package.json')])
}

function result(value: object, text = 'ok'): CallToolResult {
  return { content: [{ type: 'text', text }], structuredContent: value as Record<string, unknown> }
}

function toolError(message: string): CallToolResult {
  return { content: [{ type: 'text', text: message }], isError: true }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** A usable workspace path, or '' (the upstream endpoints then answer `cwd-unavailable`). */
function normalizeWorkspace(value: unknown): string {
  if (typeof value !== 'string' || value === '' || value.includes('\u0000') || !isAbsolute(value)) return ''
  return resolve(value)
}

function isDirectory(path: string): boolean {
  try { return statSync(path).isDirectory() } catch { return false }
}

/** The request's sessionId when present (upstream keys a few caches by it), else the workspace. */
function sessionOf(request: Record<string, unknown>, workspace: string): string {
  const id = request.sessionId
  if (typeof id === 'string' && id !== '') return id
  return workspace === '' ? SERVER_NAME : workspace
}

async function isExecutable(path: string): Promise<boolean> {
  try {
    await access(path, fsConstants.X_OK)
    return isDirectory(path) === false
  } catch {
    return false
  }
}

/** Whether the agy binary is reachable, without spawning it. */
async function probeAgy(bin: string): Promise<boolean> {
  if (isAbsolute(bin)) return isExecutable(bin)
  if (bin.includes('/') || bin.includes('\\')) return false
  const dirs = (process.env.PATH ?? '').split(delimiter).filter((d) => d !== '')
  const names = process.platform === 'win32' ? [bin, `${bin}.exe`, `${bin}.cmd`] : [bin]
  for (const dir of dirs) {
    for (const name of names) {
      if (await isExecutable(join(dir, name))) return true
    }
  }
  return false
}

/** Run one OS-opener argv; output discarded, exit code returned (null when spawn fails). */
async function spawnDetached(subprocess: SubprocessLike, argv: readonly string[]): Promise<number | null> {
  try {
    const handle = subprocess.spawn({
      argv,
      cwd: process.cwd(),
      stdio: { stdin: 'ignore', stdout: { collect: { maxBytes: 4096 } }, stderr: { collect: { maxBytes: 4096 } } },
      graceMs: 200,
    })
    const outcome = await handle.done
    return outcome.exitCode
  } catch {
    return null
  }
}

export function createAgyGitServer(opts: AgyGitServerOptions): AgyGitServer {
  const dataDir = opts.dataDir
  const store = createStateStore(dataDir)
  const subprocess = opts.subprocess ?? createNodeSubprocess()
  const manifestPath = opts.manifestPath ?? defaultManifestPath()
  const agyBin = opts.agyBin ?? 'agy'
  const rootsTimeoutMs = opts.rootsTimeoutMs ?? ROOTS_TIMEOUT_MS

  let config: GitPanelConfig | undefined
  let configLoad: Promise<GitPanelConfig> | undefined
  const loadConfig = async (): Promise<GitPanelConfig> => {
    if (config !== undefined) return config
    configLoad ??= store.load().then((state) => {
      config ??= state.config
      return config
    })
    return configLoad
  }
  const remember = (state: PersistedState): PersistedState => {
    config = state.config
    return state
  }

  const suggest = createSuggestManager({
    agyBin,
    subprocess,
    getConfig: () => config ?? DEFAULT_CONFIG,
  })
  const smartSync = createSmartSyncManager({
    agyBin,
    subprocess,
    suggest,
    getConfig: () => config ?? DEFAULT_CONFIG,
    ...(opts.resolveConflictFile !== undefined ? { resolveConflictFile: opts.resolveConflictFile } : {}),
  })

  // Per-workspace host caches: panels on different workspaces never share them.
  const caches = new Map<string, Caches>()
  const cachesFor = (workspace: string): Caches => {
    let entry = caches.get(workspace)
    if (entry !== undefined) {
      caches.delete(workspace)
      caches.set(workspace, entry)
      return entry
    }
    entry = { worktreeCache: new Map(), codeWorkspaceCache: new Map(), rootCache: new Map(), rootNegCache: new Map(), checkoutRoles: new Map() }
    caches.set(workspace, entry)
    while (caches.size > WORKSPACE_CACHE_MAX) {
      const oldest = caches.keys().next().value
      if (oldest === undefined) break
      caches.delete(oldest)
    }
    return entry
  }
  const depsFor = (workspace: string, cfg: GitPanelConfig, signal?: AbortSignal) => createSnapshotDepsForWorkspace({
    workspace,
    config: cfg,
    subprocess,
    ...cachesFor(workspace),
    ...(signal !== undefined ? { signal } : {}),
  })

  let agyProbe: { at: number; value: boolean } | undefined
  const agyAvailable = async (): Promise<boolean> => {
    if (agyProbe !== undefined && Date.now() - agyProbe.at < AGY_PROBE_TTL_MS) return agyProbe.value
    const value = await probeAgy(agyBin)
    agyProbe = { at: Date.now(), value }
    return value
  }

  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {}, resources: {} } },
  )

  // ── lazy roots/list ───────────────────────────────────────────────────
  let rootsCheckedAt = 0
  let rootsCache: string[] = []
  const queryRoots = async (): Promise<string[]> => {
    if (rootsCache.length > 0 || Date.now() - rootsCheckedAt < 2000) return rootsCache
    rootsCheckedAt = Date.now()
    const caps = server.server.getClientCapabilities()
    if (caps?.roots === undefined) return rootsCache
    try {
      const res = await server.server.listRoots(undefined, { timeout: rootsTimeoutMs })
      rootsCache = res.roots.map((root) => root.uri)
    } catch {
      rootsCache = []
    }
    return rootsCache
  }
  const cachedRoots = async (): Promise<string[]> => rootsCache
  server.server.setNotificationHandler(RootsListChangedNotificationSchema, () => {
    rootsCheckedAt = 0
    rootsCache = []
  })

  // ── resource ─────────────────────────────────────────────────────────
  server.registerResource(
    'Git Panel app',
    APP_URI,
    { mimeType: APP_MIME, description: 'agy-git-panel single-file MCP App', _meta: { ui: { prefersBorder: false } } },
    async (uri) => {
      const fromEnv = process.env[HTML_ENV]
      const path = opts.htmlPath ?? (fromEnv !== undefined && fromEnv !== '' ? fromEnv : defaultHtmlPath())
      let text: string
      try {
        text = await readFile(path, 'utf8')
      } catch {
        throw new Error('app.html is not built; run `npm run build` in the plugin directory')
      }
      return { contents: [{ uri: uri.href, mimeType: APP_MIME, text }] }
    },
  )

  // ── model tool ───────────────────────────────────────────────────────
  server.registerTool(
    'git_panel_open',
    {
      title: PANEL_TITLE,
      description: 'Open the Git Panel (branches & commit graph, staging/commit, diffs with inline review comments, file browser) for a workspace. All arguments are optional.',
      inputSchema: {
        workspace: z.string().max(WORKSPACE_MAX_CHARS).optional().describe('Absolute workspace path; defaults to the current project.'),
        tab: z.enum(['overview', 'changes', 'files']).optional().describe('Initial tab.'),
      },
      _meta: {
        ui: { resourceUri: APP_URI },
        'ui/resourceUri': APP_URI,
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: PANEL_TITLE },
            { type: 'global', title: PANEL_TITLE },
          ],
        },
      },
    },
    async (args) => {
      try {
        let state = await store.load()
        remember(state)
        const resolved = await resolveInitialWorkspace({
          ...(args.workspace !== undefined ? { explicit: args.workspace } : {}),
          listRoots: queryRoots,
          dataDir,
          state,
          rootsTimeoutMs,
        })
        if (resolved.workspace !== '') state = remember(await store.touchWorkspace(resolved.workspace))
        const [agyProjects, activeRec] = await Promise.all([
          discoverAgyProjects(),
          readActiveWorkspaceRecord(dataDir),
        ])
        const bootstrap = {
          workspace: resolved.workspace,
          workspaceSource: resolved.source,
          pinned: false,
          recentWorkspaces: state.recentWorkspaces,
          agyProjects,
          activeWorkspaceUpdatedAt: activeRec?.updatedAt ?? 0,
          config: state.config,
          uiPrefs: state.uiPrefs,
          initialTab: args.tab ?? null,
          agyCliAvailable: await agyAvailable(),
        }
        const payload = JSON.stringify(bootstrap).length > BOOTSTRAP_SOFT_LIMIT ? { ...bootstrap, uiPrefs: {} } : bootstrap
        const text = resolved.workspace === ''
          ? 'Git Panel opened (no workspace selected yet; pick one in the panel).'
          : `Git Panel opened for ${resolved.workspace}.`
        return result(payload, text)
      } catch (error) {
        return toolError(`git_panel_open failed: ${errorMessage(error)}`)
      }
    },
  )

  // ── app-only tools ───────────────────────────────────────────────────
  const workspaceShape = {
    workspace: z.string().max(WORKSPACE_MAX_CHARS),
    request: z.record(z.unknown()).optional(),
  }
  const appTool = <Shape extends z.ZodRawShape>(
    name: (typeof APP_TOOL_NAMES)[number],
    description: string,
    inputSchema: Shape,
    handler: (args: z.objectOutputType<Shape, z.ZodTypeAny>, signal: AbortSignal) => Promise<object>,
  ): void => {
    server.registerTool(
      name,
      { description, inputSchema, _meta: APP_ONLY_META },
      (async (args: z.objectOutputType<Shape, z.ZodTypeAny>, extra: { signal: AbortSignal }) => {
        try {
          return result(await handler(args, extra.signal))
        } catch (error) {
          return toolError(`${name} failed: ${errorMessage(error)}`)
        }
      }) as never,
    )
  }

  appTool('app_snapshot', 'Git snapshot for the panel workspace.', workspaceShape, async (args, signal) => {
    const workspace = normalizeWorkspace(args.workspace)
    const request = (args.request ?? {}) as Partial<GitSnapshotRequest> & Record<string, unknown>
    const cfg = await loadConfig()
    return snapshotForSession(depsFor(workspace, cfg, signal), cfg, sessionOf(request, workspace), {
      fullChanges: request.fullChanges === true,
      repo: typeof request.repo === 'string' ? request.repo : undefined,
    })
  })

  appTool('app_query', 'Git query (history, diff, files, ...) for the panel workspace.', workspaceShape, async (args, signal) => {
    const workspace = normalizeWorkspace(args.workspace)
    const raw = args.request ?? {}
    const request = { ...raw, sessionId: sessionOf(raw, workspace) } as unknown as GitQueryRequest
    const cfg = await loadConfig()
    return runQuery(depsFor(workspace, cfg, signal), cfg, request)
  })

  appTool('app_run', 'Git action (stage, commit, branch, sync, flow, ...) for the panel workspace.', workspaceShape, async (args, signal) => {
    const workspace = normalizeWorkspace(args.workspace)
    const raw = args.request ?? {}
    const request = { ...raw, sessionId: sessionOf(raw, workspace) } as unknown as GitActionRequest
    const cfg = await loadConfig()
    const deps = depsFor(workspace, cfg, signal)
    if (isFlowAction(request.action)) return runFlowAction(deps, cfg, request)
    return runAction(deps, cfg, request)
  })

  appTool('app_version', 'Plugin version info (optionally checks the latest release).', { request: z.record(z.unknown()).optional() }, async (args) => {
    try {
      return args.request?.check === true ? await checkLatestVersion({ manifestPath }) : await readVersionInfo({ manifestPath })
    } catch (error) {
      return { current: '0.0.0', updateAvailable: false, checkedRemote: false, error: error instanceof Error ? error.message : 'version unavailable' }
    }
  })

  appTool(
    'app_open_file',
    'Open a browsable file with the system application, or only resolve its absolute path (resolveOnly).',
    { ...workspaceShape, resolveOnly: z.boolean().optional() },
    async (args) => {
      const workspace = normalizeWorkspace(args.workspace)
      const raw = args.request ?? {}
      const request = { ...raw, sessionId: sessionOf(raw, workspace) } as unknown as GitOpenFileRequest
      if (typeof request.path !== 'string' || request.path === '') return { ok: false, error: { code: 'invalid-path' } }
      const resolveOnly = args.resolveOnly === true
      if (!resolveOnly && !canOpenWithSystem(process.platform)) {
        return { ok: false, error: { code: 'git-error', message: 'this host cannot open files in a desktop application' } }
      }
      const cfg = await loadConfig()
      const deps = depsFor(workspace, cfg)
      const browse = await resolveBrowseRoot(deps, request.sessionId, request.repo, cfg.codeWorkspace)
      if (!browse.ok) return { ok: false, error: browse.error }
      // resolveOnly reuses the upstream path validation with a no-op opener.
      const opener = resolveOnly ? async (): Promise<number> => 0 : (argv: readonly string[]) => spawnDetached(subprocess, argv)
      return openWithSystem(deps, browse.root, request.path, opener)
    },
  )

  appTool('app_write_file', 'Save one allow-listed file (compare-and-swap).', workspaceShape, async (args) => {
    const workspace = normalizeWorkspace(args.workspace)
    const raw = args.request ?? {}
    const request = { ...raw, sessionId: sessionOf(raw, workspace) } as unknown as GitWriteFileRequest
    const cfg = await loadConfig()
    if (!cfg.allowFileEdit) return { ok: false, error: { code: 'edit-disabled' } }
    const deps = depsFor(workspace, cfg)
    const browse = await resolveBrowseRoot(deps, request.sessionId, request.repo, cfg.codeWorkspace)
    if (!browse.ok) return { ok: false, error: browse.error }
    return writeWorkspaceFile(deps, cfg, browse.root, request)
  })

  appTool('app_suggest_start', 'Start an AI commit-message job through the local agy CLI.', workspaceShape, async (args) => {
    const workspace = normalizeWorkspace(args.workspace)
    await loadConfig()
    const raw = args.request ?? {}
    const request: GitSuggestRequest & { workspace: string } = {
      sessionId: sessionOf(raw, workspace),
      ...(Array.isArray(raw.paths) ? { paths: raw.paths.filter((p): p is string => typeof p === 'string') } : {}),
      ...(typeof raw.repo === 'string' ? { repo: raw.repo } : {}),
      workspace,
    }
    return suggest.start(request)
  })

  appTool('app_suggest_poll', 'Poll an AI commit-message job.', { jobId: z.string().max(128) }, async (args) => suggest.poll(args.jobId))

  appTool('app_suggest_cancel', 'Cancel an AI commit-message job.', { jobId: z.string().max(128) }, async (args) => suggest.cancel(args.jobId))

  appTool('app_smart_sync_start', 'Start a one-click AI commit, fetch/pull/conflict-merge, and push job.', { workspace: z.string().max(WORKSPACE_MAX_CHARS) }, async (args) => {
    await loadConfig()
    return smartSync.start({ workspace: normalizeWorkspace(args.workspace) })
  })

  appTool('app_smart_sync_poll', 'Poll a smart sync job.', { jobId: z.string().max(128) }, async (args) => smartSync.poll(args.jobId))

  appTool('app_smart_sync_cancel', 'Cancel a smart sync job.', { jobId: z.string().max(128) }, async (args) => smartSync.cancel(args.jobId))

  appTool('app_get_state', 'Persisted panel state plus the hook-recorded active workspace.', {}, async () => {
    const state = remember(await store.load())
    const [resolved, activeRec, agyProjects] = await Promise.all([
      resolveInitialWorkspace({ listRoots: cachedRoots, dataDir, state, rootsTimeoutMs }),
      readActiveWorkspaceRecord(dataDir),
      discoverAgyProjects(),
    ])
    return {
      state,
      activeWorkspace: activeRec?.workspace ?? '',
      activeWorkspaceUpdatedAt: activeRec?.updatedAt ?? 0,
      agyProjects,
      resolved,
      agyCliAvailable: await agyAvailable(),
    }
  })

  appTool(
    'app_save_state',
    'Persist panel config / UI preferences / pinned workspaces to state.json.',
    {
      config: z.record(z.unknown()).optional(),
      uiPrefs: z.record(z.unknown()).optional(),
      pinnedWorkspaces: z.record(z.boolean()).optional(),
    },
    async (args) => {
      if (args.uiPrefs !== undefined && JSON.stringify(args.uiPrefs).length > UI_PREFS_MAX_BYTES) {
        return { ok: false, error: { code: 'too-large', message: 'uiPrefs exceeds 512 KiB' } }
      }
      const patch: Partial<PersistedState> = {}
      if (isPlainObject(args.config)) patch.config = args.config as unknown as GitPanelConfig
      if (isPlainObject(args.uiPrefs)) patch.uiPrefs = args.uiPrefs
      if (isPlainObject(args.pinnedWorkspaces)) patch.pinnedWorkspaces = args.pinnedWorkspaces
      const state = remember(await store.save(patch))
      return { ok: true, state }
    },
  )

  appTool(
    'app_set_workspace',
    'Switch the panel to a user-chosen workspace (records it as recent; optional pin flag).',
    { workspace: z.string().max(WORKSPACE_MAX_CHARS), pinned: z.boolean().optional() },
    async (args) => {
      const workspace = normalizeWorkspace(args.workspace)
      if (workspace === '') return { ok: false, error: { code: 'invalid-path', message: 'workspace must be an absolute path' } }
      if (!isDirectory(workspace)) return { ok: false, error: { code: 'cwd-unavailable', message: 'workspace is not a directory' } }
      let state = remember(await store.touchWorkspace(workspace))
      if (args.pinned !== undefined) state = remember(await store.save({ pinnedWorkspaces: { [workspace]: args.pinned } }))
      const agyProjects = await discoverAgyProjects()
      return {
        ok: true,
        workspace,
        pinned: args.pinned === true,
        recentWorkspaces: state.recentWorkspaces,
        agyProjects,
      }
    },
  )

  appTool('app_list_models', 'Models offered by the local agy CLI (cached 60 s).', { force: z.boolean().optional() }, async (args) => {
    const available = await agyAvailable()
    const models = available ? await suggest.listModels(args.force === true) : []
    return { ok: true, agyCliAvailable: available, models }
  })

  return {
    server,
    close: () => server.close(),
  }
}

/** Serve the panel over stdio. */
export async function startAgyGitServer(opts: AgyGitServerOptions): Promise<AgyGitServer> {
  const instance = createAgyGitServer(opts)
  await instance.server.connect(new StdioServerTransport())
  return instance
}

/**
 * Inside a nested `agy` run started by a suggest job (`AGY_GIT_PANEL_SUGGEST=1`)
 * the plugin loads again; this server answers the handshake with no tools and no
 * resources, so nothing can recurse into another suggest job.
 */
export async function startSuggestGuardServer(): Promise<Server> {
  const guard = new Server({ name: `${SERVER_NAME}-guard`, version: SERVER_VERSION }, { capabilities: { tools: {}, resources: {} } })
  guard.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }))
  guard.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: [] }))
  await guard.connect(new StdioServerTransport())
  return guard
}
