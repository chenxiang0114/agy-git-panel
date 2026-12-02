/**
 * Durable plugin state at `${dataDir}/state.json`.
 *
 * - Reads never throw: a missing, truncated or otherwise corrupt file falls
 *   back to defaults (`DEFAULT_CONFIG`, empty prefs/lists).
 * - Writes go to a sibling temp file and are `rename`d over the target, so a
 *   crash mid-write never leaves a half-written `state.json`.
 * - Mutations are serialized in-process so concurrent saves never lose updates.
 *
 * `save(patch)` merge rules: `config` is shallow-merged onto the current config
 * and re-normalized; `uiPrefs` and `pinnedWorkspaces` are shallow-merged;
 * `recentWorkspaces` is replaced (deduplicated, capped).
 */
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DEFAULT_CONFIG, normalizeConfig } from '../../host/core.js'
import type { GitPanelConfig } from '../../host/core.js'

export interface PersistedState {
  config: GitPanelConfig
  uiPrefs: Record<string, unknown>
  recentWorkspaces: string[]
  pinnedWorkspaces: Record<string, boolean>
}

export interface StateStore {
  readonly file: string
  load(): Promise<PersistedState>
  save(patch: Partial<PersistedState>): Promise<PersistedState>
  touchWorkspace(workspace: string): Promise<PersistedState>
}

export const RECENT_WORKSPACES_MAX = 10

export function defaultState(): PersistedState {
  return { config: { ...DEFAULT_CONFIG }, uiPrefs: {}, recentWorkspaces: [], pinnedWorkspaces: {} }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function normalizeRecent(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || item === '' || out.includes(item)) continue
    out.push(item)
    if (out.length >= RECENT_WORKSPACES_MAX) break
  }
  return out
}

function normalizePinned(value: unknown): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  if (!isPlainObject(value)) return out
  for (const [key, flag] of Object.entries(value)) {
    if (key !== '' && typeof flag === 'boolean') out[key] = flag
  }
  return out
}

/** Coerce any parsed JSON value into a well-formed state. */
export function normalizeState(raw: unknown): PersistedState {
  if (!isPlainObject(raw)) return defaultState()
  return {
    config: normalizeConfig(isPlainObject(raw.config) ? raw.config : {}),
    uiPrefs: isPlainObject(raw.uiPrefs) ? { ...raw.uiPrefs } : {},
    recentWorkspaces: normalizeRecent(raw.recentWorkspaces),
    pinnedWorkspaces: normalizePinned(raw.pinnedWorkspaces),
  }
}

export function createStateStore(dataDir: string): StateStore {
  const file = join(dataDir, 'state.json')
  let queue: Promise<unknown> = Promise.resolve()

  /** Run `task` after every previously queued mutation (success or failure). */
  function serialize<T>(task: () => Promise<T>): Promise<T> {
    const next = queue.then(task, task)
    queue = next.catch(() => undefined)
    return next
  }

  async function read(): Promise<PersistedState> {
    let text: string
    try {
      text = await readFile(file, 'utf8')
    } catch {
      return defaultState()
    }
    try {
      return normalizeState(JSON.parse(text))
    } catch {
      // Truncated / corrupt JSON: defaults, never a crash. The bad file is
      // left in place until the next successful save replaces it atomically.
      return defaultState()
    }
  }

  async function write(state: PersistedState): Promise<void> {
    await mkdir(dataDir, { recursive: true })
    const tmp = `${file}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`
    try {
      await writeFile(tmp, JSON.stringify(state, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
      await rename(tmp, file)
    } catch (error) {
      await unlink(tmp).catch(() => { /* never created or already renamed */ })
      throw error
    }
  }

  return {
    file,
    load: () => read(),
    save: (patch) => serialize(async () => {
      const current = await read()
      const next = normalizeState({
        config: patch.config !== undefined ? { ...current.config, ...patch.config } : current.config,
        uiPrefs: patch.uiPrefs !== undefined ? { ...current.uiPrefs, ...patch.uiPrefs } : current.uiPrefs,
        recentWorkspaces: patch.recentWorkspaces ?? current.recentWorkspaces,
        pinnedWorkspaces: patch.pinnedWorkspaces !== undefined
          ? { ...current.pinnedWorkspaces, ...patch.pinnedWorkspaces }
          : current.pinnedWorkspaces,
      })
      await write(next)
      return next
    }),
    touchWorkspace: (workspace) => serialize(async () => {
      const current = await read()
      if (typeof workspace !== 'string' || workspace === '') return current
      const next: PersistedState = {
        ...current,
        recentWorkspaces: normalizeRecent([workspace, ...current.recentWorkspaces.filter((w) => w !== workspace)]),
      }
      await write(next)
      return next
    }),
  }
}
