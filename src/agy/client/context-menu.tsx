/**
 * Lightweight React context-menu service & popup provider implementing
 * `ContextMenusService` and `UseContextMenu` from `src/client/menu-types.ts`.
 *
 * Preserves all 10 upstream `gitPanel.*` context-menu families inside an
 * Antigravity MCP App without requiring DSH's context-menu runtime package.
 */
import {
  createContext,
  createElement as h,
  Fragment,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type JSX,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import type {
  ContextMenusService,
  MenuAction,
  MenuActionView,
  MenuBindings,
  MenuContribution,
  MenuIcon,
  MenuPoint,
  MenuResolution,
  MenuSnapshot,
  MenuTrigger,
  MenuTriggerHandlers,
  UseContextMenu,
} from '../../client/menu-types.js'

interface RegisteredContribution {
  readonly id: string
  readonly target: string
  readonly order: number
  readonly contribution: MenuContribution<unknown>
}

interface PopupState {
  readonly point: MenuPoint
  readonly trigger: MenuTrigger
  readonly resolution: AgyMenuResolution
}

export interface ToastNotice {
  readonly id: number
  readonly text: string
  readonly success?: boolean
  readonly action?: {
    readonly label: string
    readonly run: () => void | Promise<void>
    readonly failureLabel: string
  }
}

export interface AgyMenuResolution extends MenuResolution {
  readonly subscribe: (listener: () => void) => () => void
}

export interface AgyContextMenusService extends ContextMenusService {
  readonly active: MenuSnapshot<MenuTrigger | null>
  openAt(trigger: MenuTrigger, point: MenuPoint): void
  getPopup(): PopupState | null
  subscribePopup(listener: () => void): () => void
  getToast(): ToastNotice | null
  subscribeToast(listener: () => void): () => void
  dismissToast(): void
}

function toView(action: MenuAction): MenuActionView {
  const children = action.children === undefined ? undefined : action.children.map(toView)
  return {
    id: action.id,
    label: action.label,
    ...(action.disabled === undefined ? {} : { disabled: action.disabled }),
    ...(action.danger === undefined ? {} : { danger: action.danger }),
    ...(action.separatorBefore === undefined ? {} : { separatorBefore: action.separatorBefore }),
    ...(action.icon === undefined ? {} : { icon: action.icon }),
    ...(children === undefined ? {} : { children }),
  }
}

function findAction(actions: readonly MenuAction[], id: string): MenuAction | undefined {
  for (const action of actions) {
    if (action.id === id) return action
    if (action.children !== undefined) {
      const nested = findAction(action.children, id)
      if (nested !== undefined) return nested
    }
  }
  return undefined
}

function isPromiseLike<T>(value: unknown): value is Promise<T> {
  return value !== null && typeof value === 'object' && typeof (value as Promise<T>).then === 'function'
}

/**
 * Create an isolated `ContextMenusService` instance.
 *
 * - Rejects duplicate `id` registrations within the same `target` kind.
 * - Sorts contributions by ascending `order`, then lexicographical `id`.
 * - Resolves synchronous contributions immediately and updates snapshots
 *   as asynchronous contributions settle or observed sources emit.
 */
export function createContextMenusService(): AgyContextMenusService {
  const registry = new Map<string, RegisteredContribution[]>()
  const activeResolutions = new Set<{
    readonly target: string
    readonly removeContribution: (id: string) => void
  }>()

  let popup: PopupState | null = null
  const popupListeners = new Set<() => void>()
  const activeListeners = new Set<() => void>()

  let toast: ToastNotice | null = null
  let toastSeq = 0
  let toastTimer: ReturnType<typeof setTimeout> | null = null
  const toastListeners = new Set<() => void>()

  const emitPopup = (): void => {
    for (const fn of [...popupListeners]) {
      try { fn() } catch { /* ignore listener errors */ }
    }
    for (const fn of [...activeListeners]) {
      try { fn() } catch { /* ignore listener errors */ }
    }
  }

  const emitToast = (): void => {
    for (const fn of [...toastListeners]) {
      try { fn() } catch { /* ignore listener errors */ }
    }
  }

  const dismissToast = (): void => {
    if (toastTimer !== null) {
      clearTimeout(toastTimer)
      toastTimer = null
    }
    if (toast !== null) {
      toast = null
      emitToast()
    }
  }

  const notify: ContextMenusService['notify'] = (text, success, action) => {
    if (toastTimer !== null) {
      clearTimeout(toastTimer)
      toastTimer = null
    }
    toastSeq += 1
    const id = toastSeq
    toast = { id, text, ...(success === undefined ? {} : { success }), ...(action === undefined ? {} : { action }) }
    emitToast()
    toastTimer = setTimeout(() => {
      if (toast?.id === id) {
        toast = null
        toastTimer = null
        emitToast()
      }
    }, 4000)
  }

  const active: MenuSnapshot<MenuTrigger | null> = {
    getSnapshot: () => popup?.trigger ?? null,
    subscribe: (listener) => {
      activeListeners.add(listener)
      return () => { activeListeners.delete(listener) }
    },
  }

  const close = (): void => {
    if (popup === null) return
    const prev = popup
    popup = null
    prev.resolution.dispose()
    emitPopup()
  }

  const resolve = (target: MenuTrigger): AgyMenuResolution => {
    const entries = [...(registry.get(target.kind) ?? [])].sort((a, b) => {
      if (a.order !== b.order) return a.order - b.order
      return a.id.localeCompare(b.id)
    })

    const controller = new AbortController()
    const perContribution = new Map<string, readonly MenuAction[]>()
    const perContributionControllers = new Map<string, AbortController>()
    const listeners = new Set<() => void>()
    const unsubs: Array<() => void> = []
    let disposed = false
    let cachedViews: readonly MenuActionView[] = []
    let cachedActions: readonly MenuAction[] = []

    const rebuild = (): void => {
      const mergedActions: MenuAction[] = []
      for (const entry of entries) {
        const list = perContribution.get(entry.id)
        if (list === undefined || list.length === 0) continue
        for (const act of list) mergedActions.push(act)
      }
      cachedActions = mergedActions
      cachedViews = mergedActions.map(toView)
    }

    const emitChange = (): void => {
      if (disposed) return
      for (const fn of [...listeners]) {
        try { fn() } catch { /* ignore */ }
      }
    }

    const runOne = (entry: RegisteredContribution): Promise<void> | undefined => {
      if (disposed) return undefined
      const prevCtrl = perContributionControllers.get(entry.id)
      prevCtrl?.abort()
      const localCtrl = new AbortController()
      perContributionControllers.set(entry.id, localCtrl)

      const onParentAbort = (): void => localCtrl.abort()
      controller.signal.addEventListener('abort', onParentAbort, { once: true })

      try {
        const result = entry.contribution.resolve(target.value, localCtrl.signal)
        if (isPromiseLike<readonly MenuAction[]>(result)) {
          return result
            .then((actions) => {
              if (disposed || localCtrl.signal.aborted) return
              perContribution.set(entry.id, actions)
              rebuild()
              emitChange()
            })
            .catch(() => {
              if (disposed || localCtrl.signal.aborted) return
              perContribution.delete(entry.id)
              rebuild()
              emitChange()
            })
        }
        if (!localCtrl.signal.aborted) {
          perContribution.set(entry.id, result)
          rebuild()
        }
        return undefined
      } catch {
        perContribution.delete(entry.id)
        rebuild()
        return undefined
      }
    }

    const pending: Array<Promise<void>> = []
    for (const entry of entries) {
      const p = runOne(entry)
      if (p !== undefined) pending.push(p)

      if (typeof entry.contribution.observe === 'function') {
        try {
          const sources = entry.contribution.observe(target.value)
          for (const source of sources) {
            const off = source.subscribe(() => {
              if (disposed) return
              const nextP = runOne(entry)
              if (nextP === undefined) emitChange()
            })
            unsubs.push(off)
          }
        } catch {
          // Ignore observe setup failures so other contributions stay functional.
        }
      }
    }

    const ready = pending.length === 0
      ? Promise.resolve()
      : Promise.all(pending).then(() => undefined)

    const tracker = {
      target: target.kind,
      removeContribution: (id: string): void => {
        perContributionControllers.get(id)?.abort()
        perContributionControllers.delete(id)
        if (perContribution.delete(id)) {
          rebuild()
          emitChange()
        }
      },
    }
    activeResolutions.add(tracker)

    return {
      source: {
        getSnapshot: () => cachedViews,
      },
      ready,
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      select: (id: string) => {
        const action = findAction(cachedActions, id)
        if (action === undefined || action.disabled === true || typeof action.run !== 'function') return
        try {
          const outcome = action.run()
          if (isPromiseLike<void>(outcome)) {
            void outcome.catch(() => {
              if (action.failureLabel) notify(action.failureLabel, false)
            })
          }
        } catch {
          if (action.failureLabel) notify(action.failureLabel, false)
        }
      },
      dispose: () => {
        if (disposed) return
        disposed = true
        activeResolutions.delete(tracker)
        controller.abort()
        for (const c of perContributionControllers.values()) c.abort()
        perContributionControllers.clear()
        for (const off of unsubs) {
          try { off() } catch { /* ignore */ }
        }
        unsubs.length = 0
        listeners.clear()
      },
    }
  }

  const register: ContextMenusService['register'] = <Value,>(contribution: MenuContribution<Value>) => {
    const list = registry.get(contribution.target) ?? []
    if (list.some((item) => item.id === contribution.id)) {
      throw new Error(`Duplicate context menu contribution id "${contribution.id}" for target "${contribution.target}"`)
    }
    const entry: RegisteredContribution = {
      id: contribution.id,
      target: contribution.target,
      order: contribution.order,
      contribution: contribution as MenuContribution<unknown>,
    }
    list.push(entry)
    registry.set(contribution.target, list)

    let removed = false
    return () => {
      if (removed) return
      removed = true
      const current = registry.get(contribution.target)
      if (current !== undefined) {
        const next = current.filter((item) => item.id !== contribution.id)
        if (next.length === 0) registry.delete(contribution.target)
        else registry.set(contribution.target, next)
      }
      for (const activeRes of activeResolutions) {
        if (activeRes.target === contribution.target) {
          activeRes.removeContribution(contribution.id)
        }
      }
    }
  }

  const openAt = (trigger: MenuTrigger, point: MenuPoint): void => {
    close()
    const resolution = resolve(trigger)
    popup = { trigger, point, resolution }
    emitPopup()
    void resolution.ready.then(() => {
      if (popup?.resolution !== resolution) return
      if (resolution.source.getSnapshot().length === 0) {
        close()
      }
    })
  }

  return {
    active,
    register,
    resolve,
    notify,
    close,
    openAt,
    getPopup: () => popup,
    subscribePopup: (listener) => {
      popupListeners.add(listener)
      return () => { popupListeners.delete(listener) }
    },
    getToast: () => toast,
    subscribeToast: (listener) => {
      toastListeners.add(listener)
      return () => { toastListeners.delete(listener) }
    },
    dismissToast,
  }
}

// ---------------------------------------------------------------------------
// Non-hook UseContextMenu binding (safe inside useMemo per menu-bindings.ts)
// ---------------------------------------------------------------------------

let activeService: AgyContextMenusService | null = null

function buildBindingsFor(getService: () => AgyContextMenusService | null): MenuBindings {
  return {
    getTriggerProps: (target, handlers): MenuTriggerHandlers => {
      if (target === undefined) return handlers ?? {}
      const openFromEvent = (e: ReactMouseEvent<HTMLElement> | ReactKeyboardEvent<HTMLElement>, point: MenuPoint): void => {
        const service = getService()
        if (service === null) return
        const resolved = typeof target === 'function' ? target() : target
        if (resolved === undefined || resolved === null) return
        e.preventDefault()
        e.stopPropagation()
        service.openAt(resolved, point)
      }

      return {
        ...(handlers ?? {}),
        onContextMenu: (e: ReactMouseEvent<HTMLElement>) => {
          handlers?.onContextMenu?.(e)
          if (e.defaultPrevented) return
          openFromEvent(e, { x: e.clientX, y: e.clientY })
        },
        onKeyDown: (e: ReactKeyboardEvent<HTMLElement>) => {
          handlers?.onKeyDown?.(e)
          if (e.defaultPrevented) return
          if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
            const rect = e.currentTarget.getBoundingClientRect()
            openFromEvent(e, { x: rect.left + Math.min(24, rect.width / 2), y: rect.bottom })
          }
        },
      }
    },
  }
}

/**
 * Create a `UseContextMenu` prop factory bound to a specific service instance.
 * Deliberately calls zero React hooks so upstream `menuTriggerFactory` can
 * invoke it inside `useMemo`.
 */
export function createUseContextMenu(service: AgyContextMenusService): UseContextMenu {
  const bindings = buildBindingsFor(() => service)
  return () => bindings
}

const sharedBindings = buildBindingsFor(() => activeService)

/**
 * Default `UseContextMenu` prop factory reading the currently mounted
 * `ContextMenuProvider`'s service. Calls zero React hooks.
 */
export const useAgyContextMenu: UseContextMenu = () => sharedBindings

// ---------------------------------------------------------------------------
// React Provider, floating popup & toast renderer
// ---------------------------------------------------------------------------

const ContextMenusReactContext = createContext<AgyContextMenusService | null>(null)

function clampMenuCoords(x: number, y: number, width: number, height: number): { left: number; top: number } {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1024
  const vh = typeof window !== 'undefined' ? window.innerHeight : 768
  const margin = 8
  const left = x + width > vw - margin ? Math.max(margin, x - width) : Math.max(margin, x)
  const top = y + height > vh - margin ? Math.max(margin, vh - height - margin) : Math.max(margin, y)
  return { left, top }
}

function ContextMenuPopup({
  popup,
  onClose,
  iconResolver,
}: {
  popup: PopupState
  onClose: () => void
  iconResolver?: (icon: MenuIcon) => ReactNode
}): JSX.Element | null {
  const menuRef = useRef<HTMLDivElement | null>(null)
  const [coords, setCoords] = useState<{ left: number; top: number }>({ left: popup.point.x, top: popup.point.y })
  const [openSubId, setOpenSubId] = useState<string | null>(null)

  const items = useSyncExternalStore(
    popup.resolution.subscribe,
    popup.resolution.source.getSnapshot,
    popup.resolution.source.getSnapshot,
  )

  useEffect(() => {
    setOpenSubId(null)
    const adjust = (): void => {
      const el = menuRef.current
      if (el === null) return
      setCoords(clampMenuCoords(popup.point.x, popup.point.y, el.offsetWidth || 180, el.offsetHeight || 160))
    }
    adjust()
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(adjust) : 0
    menuRef.current?.focus({ preventScroll: true })
    return () => {
      if (raf !== 0 && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf)
    }
  }, [popup, items.length])

  useEffect(() => {
    const onPointerDown = (e: PointerEvent): void => {
      const target = e.target as Node | null
      if (target !== null && menuRef.current?.contains(target)) return
      onClose()
    }
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
      }
    }
    const onBlur = (): void => onClose()
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('blur', onBlur)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('blur', onBlur)
    }
  }, [onClose])

  if (items.length === 0) return null

  const onMenuKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>): void => {
    const el = menuRef.current
    if (el === null) return
    const buttons = Array.from(el.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)'))
    if (buttons.length === 0) return
    const idx = buttons.indexOf(document.activeElement as HTMLButtonElement)
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      buttons[(idx + 1 + buttons.length) % buttons.length].focus()
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      buttons[(idx - 1 + buttons.length) % buttons.length].focus()
    }
  }

  const handleSelect = (action: MenuActionView): void => {
    if (action.disabled) return
    if (action.children !== undefined && action.children.length > 0) {
      setOpenSubId((prev) => (prev === action.id ? null : action.id))
      return
    }
    const res = popup.resolution
    onClose()
    res.select(action.id)
  }

  const renderIcon = (icon: MenuIcon | undefined): ReactNode => {
    if (icon === undefined) return null
    if (iconResolver !== undefined) {
      const resolved = iconResolver(icon)
      if (resolved !== null && resolved !== undefined) {
        return h('span', { key: 'icon', className: 'agy-menu-item__icon' }, resolved)
      }
    }
    if (icon.src) {
      return h('span', { key: 'icon', className: 'agy-menu-item__icon' },
        h('img', { src: icon.src, alt: '', width: 14, height: 14 }),
      )
    }
    return null
  }

  const renderItem = (item: MenuActionView, index: number, depth: number): JSX.Element => {
    const hasSub = item.children !== undefined && item.children.length > 0
    return h(Fragment, { key: `${depth}-${item.id}-${index}` }, [
      item.separatorBefore && index > 0
        ? h('div', { key: 'sep', role: 'separator', className: 'agy-menu-sep' })
        : null,
      h('div', {
        key: 'row',
        style: { position: 'relative' },
        onMouseEnter: depth === 0 ? () => setOpenSubId(hasSub ? item.id : null) : undefined,
      }, [
        h('button', {
          key: 'btn',
          type: 'button',
          role: 'menuitem',
          disabled: item.disabled,
          className: `agy-menu-item${item.danger ? ' agy-menu-item--danger' : ''}`,
          onClick: () => handleSelect(item),
        }, [
          renderIcon(item.icon),
          h('span', { key: 'label', className: 'agy-menu-item__label' }, item.label),
          hasSub ? h('span', { key: 'arrow', className: 'agy-menu-item__arrow', 'aria-hidden': 'true' }, '▸') : null,
        ]),
        hasSub && openSubId === item.id
          ? h('div', {
            key: 'sub',
            role: 'menu',
            className: 'agy-ctx-popup',
            style: { position: 'absolute', top: 0, left: '100%', marginLeft: 4 },
          }, item.children!.map((child, childIdx) => renderItem(child, childIdx, depth + 1)))
          : null,
      ]),
    ])
  }

  const node = h('div', {
    ref: menuRef,
    role: 'menu',
    tabIndex: -1,
    className: 'agy-ctx-popup',
    style: { left: coords.left, top: coords.top },
    onKeyDown: onMenuKeyDown,
  }, items.map((item, idx) => renderItem(item, idx, 0)))

  return typeof document !== 'undefined' && document.body !== null
    ? createPortal(node, document.body)
    : node
}

export function ContextMenuProvider({
  service: providedService,
  iconResolver,
  children,
}: {
  service?: AgyContextMenusService
  iconResolver?: (icon: MenuIcon) => ReactNode
  children: ReactNode
}): JSX.Element {
  const internalRef = useRef<AgyContextMenusService | null>(null)
  if (providedService === undefined && internalRef.current === null) {
    internalRef.current = createContextMenusService()
  }
  const service = providedService ?? internalRef.current!

  // Set synchronously during render and keep updated via effect so child
  // useMemo(menuTriggerFactory(useAgyContextMenu)) immediately sees the service.
  activeService = service
  useEffect(() => {
    activeService = service
    return () => {
      if (activeService === service) activeService = null
      service.close()
    }
  }, [service])

  const popup = useSyncExternalStore(service.subscribePopup, service.getPopup, service.getPopup)
  const toast = useSyncExternalStore(service.subscribeToast, service.getToast, service.getToast)

  const onClose = useCallback(() => service.close(), [service])

  const toastNode = toast !== null
    ? h('div', {
      role: 'status',
      className: `agy-ctx-toast${toast.success === false ? ' agy-ctx-toast--err' : toast.success === true ? ' agy-ctx-toast--ok' : ''}`,
    }, [
      h('span', { key: 'text' }, toast.text),
      toast.action !== undefined
        ? h('button', {
          key: 'act',
          type: 'button',
          className: 'agy-ctx-toast__act',
          onClick: () => {
            const act = toast.action!
            service.dismissToast()
            try {
              const out = act.run()
              if (isPromiseLike<void>(out)) {
                void out.catch(() => service.notify(act.failureLabel, false))
              }
            } catch {
              service.notify(act.failureLabel, false)
            }
          },
        }, toast.action.label)
        : null,
    ])
    : null

  const mountedToast = toastNode !== null && typeof document !== 'undefined' && document.body !== null
    ? createPortal(toastNode, document.body)
    : toastNode

  return h(
    ContextMenusReactContext.Provider,
    { value: service },
    children,
    popup !== null ? h(ContextMenuPopup, { popup, onClose, iconResolver }) : null,
    mountedToast,
  )
}
