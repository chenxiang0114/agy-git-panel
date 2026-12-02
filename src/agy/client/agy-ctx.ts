/**
 * The upstream `ClientCtx` (src/client/rpc.ts) rebuilt on the MCP App bridge.
 *
 * Services served through `ctx.get(key)`:
 * - `connection`  → `rpc.call('/api', 'dbGitPanel/<method>', { args: { request } })`
 *                   routed to the `RpcBridge`, wrapped in the `{ ok, value }`
 *                   transport envelope the upstream `unwrap` expects. `openFile`
 *                   first asks Antigravity to open the file in its own side pane
 *                   (`com.google.antigravity/toggle-aux-pane`) and falls back to
 *                   the system opener (`app_open_file`).
 * - `contextMenus` → the React context-menu shim.
 * - `configForms`  → a settings mirror backed by `state.json` (`app_save_state`).
 * - `sessions`     → a composer face whose `insertQuote` accumulates review
 *                   quotes into `app.updateModelContext()`; offered only when the
 *                   host advertises `updateModelContext` (absent on `global`).
 *
 * `locale` registers the 8 upstream dictionaries and binds a translator for the
 * host's locale (English fallback per key).
 */
import { z } from 'zod'
import type { ClientCtx, ConfigFormFace, ConfigFormSnapshot, ConfigFormsFace, ConfigDescribeFace } from '../../client/rpc.js'
import type { ContextMenusService } from '../../client/menu-types.js'
import type { GitOpenFileRequest, GitOpenFileResult } from '../../client/types.js'
import type { RpcBridge } from './rpc-bridge.js'

/** Supported dictionary ids (src/client/locale-dicts.ts). */
export const LOCALES = ['zh', 'en', 'ja', 'es', 'fr', 'de', 'ru', 'pt'] as const

/** Namespace id the settings mirror publishes; the schema dict marks it as ours. */
export const CONFIG_NS = 'agy-git-panel'

/** Config fields the upstream config-write / settings modal may set. */
export const CONFIG_FIELDS = [
  'markerStyle', 'flowEnabled', 'placement', 'defaultDiffView', 'changesView', 'graphStyle', 'fontDelta',
  'detectCheckouts', 'followSessionCheckout', 'repoLimit', 'filesFollowRepo', 'collapseReposOnPick',
  'allowFileEdit', 'compactPackages', 'codeWorkspace', 'suggestEnabled', 'suggestLanguage', 'suggestPrompt',
  'suggestMaxBytes', 'suggestMaxOutputTokens', 'suggestTimeoutMs', 'suggestProvider', 'suggestModel',
  'suggestReasoningEffort',
] as const

type TextBlock = { type: 'text'; text: string }

/** The structural slice of the ext-apps `App` this module uses. */
export interface AgyAppFace {
  getHostCapabilities(): { message?: unknown; updateModelContext?: unknown } | undefined
  updateModelContext(params: { content?: TextBlock[] }): Promise<unknown>
  sendMessage(params: { role: 'user'; content: TextBlock[] }): Promise<unknown>
  request(request: { method: string; params?: Record<string, unknown> }, resultSchema: never): Promise<unknown>
}

export interface HostCapabilityFlags {
  readonly message: boolean
  readonly updateModelContext: boolean
}

export function capabilityFlags(app: Pick<AgyAppFace, 'getHostCapabilities'>): HostCapabilityFlags {
  let caps: { message?: unknown; updateModelContext?: unknown } | undefined
  try { caps = app.getHostCapabilities() } catch { caps = undefined }
  return { message: caps?.message !== undefined, updateModelContext: caps?.updateModelContext !== undefined }
}

/** Map a host locale (`zh-CN`, `en-US`, `pt-BR`) onto a dictionary id. */
export function pickLocale(raw: string | undefined): (typeof LOCALES)[number] {
  const base = (raw ?? '').toLowerCase().split(/[-_]/)[0]
  return (LOCALES as readonly string[]).includes(base) ? base as (typeof LOCALES)[number] : 'en'
}

// ── small observable store ──────────────────────────────────────────────

class Emitter {
  private readonly listeners = new Set<() => void>()
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  emit(): void {
    for (const listener of [...this.listeners]) {
      try { listener() } catch { /* ignore */ }
    }
  }
}

// ── config mirror (configForms) ─────────────────────────────────────────

export interface ConfigStore {
  get(): Readonly<Record<string, unknown>>
  subscribe(listener: () => void): () => void
  /** Replace from a persisted state (no write). */
  replace(config: Record<string, unknown>): void
  /** Persist a patch through `app_save_state`; resolves whether it was stored. */
  save(patch: Record<string, unknown>): Promise<boolean>
}

export function createConfigStore(bridge: Pick<RpcBridge, 'saveState'>, initial: Record<string, unknown>): ConfigStore {
  let config: Record<string, unknown> = { ...initial }
  const emitter = new Emitter()
  return {
    get: () => config,
    subscribe: emitter.subscribe,
    replace(next) {
      config = { ...next }
      emitter.emit()
    },
    async save(patch) {
      const res = await bridge.saveState({ config: patch })
      if (!res.ok) return false
      config = { ...res.state.config }
      emitter.emit()
      return true
    },
  }
}

function createConfigForms(store: ConfigStore): ConfigFormsFace {
  const dict: Record<string, unknown> = {}
  for (const field of CONFIG_FIELDS) dict[field] = { type: 'any' }
  const schema = { type: 'object', dict }
  let revision = 0
  let snapshot: ConfigFormSnapshot = { status: 'ready', value: { ...store.get() }, revision, writable: true }
  let describeSnapshot = { status: 'ready', view: { namespaces: [{ ns: CONFIG_NS, schema, value: store.get() }] } }
  store.subscribe(() => {
    revision += 1
    snapshot = { status: 'ready', value: { ...store.get() }, revision, writable: true }
    describeSnapshot = { status: 'ready', view: { namespaces: [{ ns: CONFIG_NS, schema, value: store.get() }] } }
  })
  const describe: ConfigDescribeFace = {
    getSnapshot: () => describeSnapshot,
    subscribe: store.subscribe,
    ensure: async () => undefined,
  }
  const form: ConfigFormFace = {
    getSnapshot: () => snapshot,
    subscribe: store.subscribe,
    set: async (field, value) => {
      if (!(CONFIG_FIELDS as readonly string[]).includes(field)) return false
      try { return await store.save({ [field]: value }) } catch { return false }
    },
  }
  return { describe: () => describe, get: () => form }
}

// ── review quotes (sessions → conversation → input) ─────────────────────

export interface QuoteSummaryLike {
  readonly label: string
  readonly title: string
  readonly detail?: string
  readonly body: string
}

export interface QuoteStore {
  /** Accumulated quote texts, oldest first. */
  list(): readonly string[]
  subscribe(listener: () => void): () => void
  add(text: string): boolean
  /** Send all quotes as a user message, then clear them. */
  sendNow(): Promise<boolean>
  clear(): Promise<void>
}

const QUOTE_SEPARATOR = '\n\n---\n\n'

export function createQuoteStore(app: AgyAppFace, onError?: (message: string) => void): QuoteStore {
  let quotes: readonly string[] = []
  const emitter = new Emitter()
  const report = (error: unknown): void => { onError?.(error instanceof Error ? error.message : String(error)) }
  const sync = async (): Promise<void> => {
    const flags = capabilityFlags(app)
    if (!flags.updateModelContext) return
    const text = quotes.join(QUOTE_SEPARATOR)
    await app.updateModelContext({ content: text === '' ? [] : [{ type: 'text', text }] })
  }
  return {
    list: () => quotes,
    subscribe: emitter.subscribe,
    add(text) {
      if (text.trim() === '' || !capabilityFlags(app).updateModelContext) return false
      quotes = [...quotes, text]
      emitter.emit()
      void sync().catch(report)
      return true
    },
    async sendNow() {
      if (quotes.length === 0 || !capabilityFlags(app).message) return false
      const text = quotes.join(QUOTE_SEPARATOR)
      try {
        await app.sendMessage({ role: 'user', content: [{ type: 'text', text }] })
      } catch (error) {
        report(error)
        return false
      }
      quotes = []
      emitter.emit()
      await sync().catch(report)
      return true
    },
    async clear() {
      quotes = []
      emitter.emit()
      await sync().catch(report)
    },
  }
}

function createSessions(app: AgyAppFace, quotes: QuoteStore): unknown {
  const input = {
    insertQuote: (text: string, _summary?: QuoteSummaryLike) => quotes.add(text),
    focus: () => undefined,
    state: { getSnapshot: () => ({ draft: quotes.list().join(QUOTE_SEPARATOR) }) },
  }
  const conversation = { input: { for: () => input } }
  return {
    scope: () => ({
      // Gated per call: the capability set is fixed after connect, but the
      // `global` view never has it, so the quote entries stay hidden there.
      get: (key: string) => (key === 'conversation' && capabilityFlags(app).updateModelContext ? conversation : undefined),
    }),
  }
}

// ── open file in the Antigravity side pane ──────────────────────────────

const TOGGLE_RESULT = z.object({ isError: z.boolean().optional() }).passthrough()

/** `file://` URI for an absolute POSIX or Windows path. */
export function fileUri(absPath: string): string {
  const slashed = absPath.replace(/\\/g, '/')
  const prefixed = slashed.startsWith('/') ? slashed : `/${slashed}`
  return `file://${prefixed.split('/').map((seg, i) => (i === 1 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg))).join('/')}`
}

/** Ask Antigravity to open the file in its own pane; false on isError / -32601 / any failure. */
export async function openInAuxPane(app: Pick<AgyAppFace, 'request'>, absPath: string): Promise<boolean> {
  try {
    const res = await app.request(
      { method: 'com.google.antigravity/toggle-aux-pane', params: { tabType: 'fileView', uri: fileUri(absPath) } },
      TOGGLE_RESULT as never,
    ) as { isError?: boolean } | undefined
    return res?.isError !== true
  } catch {
    return false
  }
}

async function openFile(app: AgyAppFace, bridge: RpcBridge, request: GitOpenFileRequest, signal?: AbortSignal): Promise<GitOpenFileResult> {
  const resolved = await bridge.resolveFile(request, signal)
  if (resolved.ok && await openInAuxPane(app, resolved.absolutePath)) return resolved
  if (!resolved.ok && (resolved.error.code as string) !== 'transport') return resolved
  return bridge.openFile(request, signal)
}

// ── the context ─────────────────────────────────────────────────────────

export interface AgyClientCtx extends ClientCtx {
  readonly config: ConfigStore
  readonly quotes: QuoteStore
  readonly capabilities: () => HostCapabilityFlags
  /** Fire `connection/reset` listeners (upstream resyncs every controller). */
  reset(): void
  setLocale(raw: string | undefined): void
  /** Registered `contextMenu.icon` slot components, by key. */
  iconComponent(key: string): unknown
  dispose(): void
}

export interface AgyCtxOptions {
  readonly app: AgyAppFace
  readonly bridge: RpcBridge
  readonly contextMenus: ContextMenusService
  readonly config: Record<string, unknown>
  readonly locale?: string
  readonly onQuoteError?: (message: string) => void
}

const API_CHANNEL = '/api'

export function createAgyCtx(opts: AgyCtxOptions): AgyClientCtx {
  const { app, bridge } = opts
  const config = createConfigStore(bridge, opts.config)
  const configForms = createConfigForms(config)
  const quotes = createQuoteStore(app, opts.onQuoteError)
  const sessions = createSessions(app, quotes)
  const disposers: Array<() => void> = []
  const events = new Map<string, Set<(...args: never[]) => void>>()
  const dictionaries = new Map<string, Record<string, Record<string, string>>>()
  const icons = new Map<string, unknown>()
  let locale: string = pickLocale(opts.locale)

  const rpcCall = async (channel: string, endpoint: string, payload: unknown, signal?: AbortSignal): Promise<unknown> => {
    if (channel !== API_CHANNEL) return { ok: false, error: { code: 'transport', message: `unknown channel ${channel}` } }
    const method = endpoint.slice(endpoint.indexOf('/') + 1)
    const request = (payload as { args?: { request?: unknown } } | undefined)?.args?.request as never
    let value: unknown
    switch (method) {
      case 'snapshot': value = await bridge.snapshot(request, signal); break
      case 'run': value = await bridge.run(request, signal); break
      case 'query': value = await bridge.query(request, signal); break
      case 'suggest': value = await bridge.suggest(request, signal); break
      case 'version': value = await bridge.version(request, signal); break
      case 'openFile': value = await openFile(app, bridge, request, signal); break
      case 'writeFile': value = await bridge.writeFile(request, signal); break
      default: return { ok: false, error: { code: 'transport', message: `unknown method ${method}` } }
    }
    return { ok: true, value }
  }

  const services: Record<string, unknown> = {
    connection: { rpc: { call: rpcCall } },
    contextMenus: opts.contextMenus,
    configForms,
    sessions,
  }

  const ctx: AgyClientCtx = {
    config,
    quotes,
    capabilities: () => capabilityFlags(app),
    get: (key) => services[key],
    effect(cb) {
      try {
        const off = cb()
        if (typeof off === 'function') disposers.push(off)
      } catch { /* an effect failure must not break the panel */ }
    },
    on(event, listener) {
      let set = events.get(event)
      if (set === undefined) { set = new Set(); events.set(event, set) }
      set.add(listener)
      return () => { set.delete(listener) }
    },
    inject(deps, cb) {
      // Services here are all present at construction; a missing one never arrives.
      if (deps.every((dep) => services[dep] !== undefined)) cb(ctx)
    },
    slots: {
      inject: (_name, provider) => provider(),
      register: (registration, component) => {
        if (registration.name === 'contextMenu.icon' && typeof registration.key === 'string') {
          const key = registration.key
          icons.set(key, component)
          return () => { if (icons.get(key) === component) icons.delete(key) }
        }
        return () => undefined
      },
    },
    locale: {
      register(ns, dicts) {
        dictionaries.set(ns, dicts)
        return () => { dictionaries.delete(ns) }
      },
      bind: (ns) => (key, params) => {
        const dicts = dictionaries.get(ns)
        const raw = dicts?.[locale]?.[key] ?? dicts?.en?.[key] ?? key
        if (params === undefined) return raw
        return raw.replace(/\{(\w+)\}/g, (match, name: string) => (name in params ? String(params[name]) : match))
      },
    },
    reset() {
      for (const listener of [...(events.get('connection/reset') ?? [])]) {
        try { (listener as () => void)() } catch { /* ignore */ }
      }
    },
    setLocale(raw) { locale = pickLocale(raw) },
    iconComponent: (key) => icons.get(key),
    dispose() {
      for (const off of disposers.splice(0)) {
        try { off() } catch { /* ignore */ }
      }
    },
  }
  return ctx
}
