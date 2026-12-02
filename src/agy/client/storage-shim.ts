/**
 * Memory-backed `Storage` shim for MCP App iframes.
 *
 * Antigravity MCP Apps must not depend on `window.localStorage` because iframe
 * storage is ephemeral across reloads and sandboxes. Instead, UI preferences
 * are hydrated from `${PLUGIN_DATA}/state.json` on startup and persisted back
 * through a 300ms debounced callback (`app_save_state`).
 */

const DEBOUNCE_MS = 300

const store = new Map<string, string>()
let saveCallback: ((next: Record<string, unknown>) => void) | null = null
let debounceTimer: ReturnType<typeof setTimeout> | null = null

function clearPendingTimer(): void {
  if (debounceTimer !== null) {
    clearTimeout(debounceTimer)
    debounceTimer = null
  }
}

function scheduleSave(): void {
  clearPendingTimer()
  if (saveCallback === null) return
  debounceTimer = setTimeout(() => {
    debounceTimer = null
    const cb = saveCallback
    if (cb === null) return
    const result = cb(getPersistedPrefs()) as unknown
    if (result !== null && typeof result === 'object' && 'catch' in result && typeof (result as Promise<unknown>).catch === 'function') {
      void (result as Promise<unknown>).catch(() => undefined)
    }
  }, DEBOUNCE_MS)
}

/**
 * Hydrate the in-memory preference map and register the debounced persistence
 * sink. Any previously queued debounce timer is cancelled so re-hydration does
 * not write back stale data.
 */
export function hydrateStorage(
  prefs: Record<string, unknown>,
  onSave: (next: Record<string, unknown>) => void,
): void {
  clearPendingTimer()
  store.clear()
  if (prefs !== null && typeof prefs === 'object') {
    for (const [key, value] of Object.entries(prefs)) {
      if (value === undefined || value === null) continue
      store.set(key, typeof value === 'string' ? value : JSON.stringify(value))
    }
  }
  saveCallback = onSave
}

/** Return a plain-object snapshot of all persisted preference entries. */
export function getPersistedPrefs(): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of store.entries()) {
    out[key] = value
  }
  return out
}

/**
 * `Storage`-compatible object backed purely by an in-memory `Map`.
 * Synchronous reads/writes mirror `localStorage`; mutations debounce `onSave`
 * by 300ms.
 */
export const shimStorage: Storage = {
  get length(): number {
    return store.size
  },
  clear(): void {
    if (store.size === 0) return
    store.clear()
    scheduleSave()
  },
  getItem(key: string): string | null {
    const k = String(key)
    return store.has(k) ? (store.get(k) ?? null) : null
  },
  key(index: number): string | null {
    if (!Number.isInteger(index) || index < 0 || index >= store.size) return null
    let i = 0
    for (const k of store.keys()) {
      if (i === index) return k
      i += 1
    }
    return null
  },
  removeItem(key: string): void {
    const k = String(key)
    if (!store.has(k)) return
    store.delete(k)
    scheduleSave()
  },
  setItem(key: string, value: string): void {
    const k = String(key)
    const v = String(value)
    if (store.get(k) === v) return
    store.set(k, v)
    scheduleSave()
  },
}
