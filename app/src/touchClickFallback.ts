const TAP_SLOP_PX = 12
const FALLBACK_DELAY_MS = 100
const CLICK_DEDUPE_MS = 400
const INTERACTIVE_SELECTOR = 'button, a[href], summary, [role="button"], [role="switch"], input[type="checkbox"], input[type="radio"]'

type ActiveTouch = {
  pointerId: number
  target: HTMLElement
  x: number
  y: number
}

type PendingFallback = {
  target: HTMLElement
  timer: number
  createdAt: number
}

type PendingCompensation = {
  target: HTMLElement
  timer: number
}

type PendingDedupe = {
  target: HTMLElement
  time: number
}

let activeTouch: ActiveTouch | null = null
let pendingFallback: PendingFallback | null = null
let pendingCompensations: PendingCompensation[] = []
let pendingDedupes: PendingDedupe[] = []
let dispatchingFallback = false
let installedCleanup: (() => void) | null = null

function pruneDedupes(now: number) {
  pendingDedupes = pendingDedupes.filter(item => now - item.time <= CLICK_DEDUPE_MS)
}

function clearPendingFallback() {
  if (!pendingFallback) return
  window.clearTimeout(pendingFallback.timer)
  pendingFallback = null
}

function clearAllCompensations() {
  for (const comp of pendingCompensations) {
    window.clearTimeout(comp.timer)
  }
  pendingCompensations = []
}

function cancelCompensationFor(target: Node) {
  const index = pendingCompensations.findIndex(
    comp => target === comp.target || comp.target.contains(target),
  )
  if (index === -1) return
  const [comp] = pendingCompensations.splice(index, 1)
  window.clearTimeout(comp.timer)
}

function flushCompensations() {
  if (pendingCompensations.length === 0) return
  const toFlush = pendingCompensations
  pendingCompensations = []
  for (const comp of toFlush) {
    window.clearTimeout(comp.timer)
    dispatchFallbackClick(comp.target, true)
  }
}

function promotePendingToCompensation(now: number) {
  const entry = pendingFallback
  if (!entry) return
  clearPendingFallback()
  const delay = Math.max(0, FALLBACK_DELAY_MS - (now - entry.createdAt))
  const comp: PendingCompensation = { target: entry.target, timer: 0 }
  comp.timer = window.setTimeout(() => {
    pendingCompensations = pendingCompensations.filter(item => item !== comp)
    dispatchFallbackClick(comp.target, true)
  }, delay)
  pendingCompensations.push(comp)
}

export function cancelTouchClickFallback() {
  activeTouch = null
  clearPendingFallback()
}

function resolveInteractiveTarget(target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof Element)) return null
  if (target.closest('[inert]')) return null
  const el = target.closest<HTMLElement>(INTERACTIVE_SELECTOR)
  if (!el) return null
  if (el.closest('[inert]')) return null
  if (el instanceof HTMLButtonElement && el.disabled) return null
  if (el instanceof HTMLInputElement && el.disabled) return null
  if (el.getAttribute('aria-disabled') === 'true') return null
  return el
}

function isDragInProgress(): boolean {
  return typeof document !== 'undefined' && document.querySelector('.drag-preview') !== null
}

function dispatchFallbackClick(target: HTMLElement, recordDedupe: boolean) {
  if (!target.isConnected || isDragInProgress()) return
  if (target.closest('[inert]')) return
  if (target instanceof HTMLButtonElement && target.disabled) return
  if (target instanceof HTMLInputElement && target.disabled) return
  if (target.getAttribute('aria-disabled') === 'true') return

  if (recordDedupe) {
    const now = Date.now()
    pruneDedupes(now)
    pendingDedupes.push({ target, time: now })
  }
  dispatchingFallback = true
  try {
    target.click()
  } finally {
    dispatchingFallback = false
  }
}

export function installTouchClickFallback(): () => void {
  if (installedCleanup) return installedCleanup

  const onPointerDown = (event: PointerEvent) => {
    if (event.isPrimary === false) return
    // Flush any click-dedupe compensation or previously completed tap synchronously
    // before a new press (on the same target, another target, or a swipe) can alter
    // the DOM, reorder actions, or leave a pending dedupe token to swallow its click.
    flushCompensations()
    const pending = pendingFallback
    clearPendingFallback()
    if (pending) {
      dispatchFallbackClick(pending.target, true)
    }
    if (event.pointerType !== 'touch' || event.button !== 0) {
      activeTouch = null
      return
    }
    const nextTarget = resolveInteractiveTarget(event.target)
    if (!nextTarget) {
      activeTouch = null
      return
    }
    activeTouch = {
      pointerId: event.pointerId,
      target: nextTarget,
      x: event.clientX,
      y: event.clientY,
    }
  }

  const onPointerMove = (event: PointerEvent) => {
    if (!activeTouch || activeTouch.pointerId !== event.pointerId) return
    if (Math.hypot(event.clientX - activeTouch.x, event.clientY - activeTouch.y) > TAP_SLOP_PX) {
      activeTouch = null
    }
  }

  const onPointerUp = (event: PointerEvent) => {
    const start = activeTouch
    if (!start || start.pointerId !== event.pointerId) return
    activeTouch = null
    if (event.defaultPrevented || isDragInProgress()) return
    const dx = event.clientX - start.x
    const dy = event.clientY - start.y
    if (Math.hypot(dx, dy) > TAP_SLOP_PX) return
    const upTarget = resolveInteractiveTarget(event.target)
    if (!upTarget || upTarget !== start.target) return
    if (!upTarget.isConnected) return

    // Keep any pending fallback dedupe tokens intact so a late native click from an
    // earlier tap arriving after tap 2's pointerup is still absorbed without double-firing.
    const target = start.target
    const createdAt = Date.now()
    const timer = window.setTimeout(() => {
      pendingFallback = null
      dispatchFallbackClick(target, true)
    }, FALLBACK_DELAY_MS)
    pendingFallback = { target, timer, createdAt }
  }

  const onCancel = () => {
    cancelTouchClickFallback()
  }

  const onClickCapture = (event: MouseEvent) => {
    if (dispatchingFallback) return
    const now = Date.now()
    pruneDedupes(now)
    const target = event.target
    if (target instanceof Node) {
      const debtIndex = pendingDedupes.findIndex(
        item => target === item.target || item.target.contains(target),
      )
      if (debtIndex !== -1) {
        // Consume one pre-paid fallback click. If this target currently has a pending tap
        // fallback, promote it into pendingCompensations so subsequent gestures, target
        // switches, scroll, or cancel events can never drop the compensated tap.
        pendingDedupes.splice(debtIndex, 1)
        if (
          pendingFallback &&
          (target === pendingFallback.target || pendingFallback.target.contains(target))
        ) {
          promotePendingToCompensation(now)
        }
        event.preventDefault()
        event.stopPropagation()
        return
      }
      cancelCompensationFor(target)
      if (
        pendingFallback &&
        (target === pendingFallback.target || pendingFallback.target.contains(target))
      ) {
        clearPendingFallback()
      }
      return
    }
    clearPendingFallback()
  }

  const onVisibilityChange = () => {
    if (document.visibilityState === 'hidden') cancelTouchClickFallback()
  }

  document.addEventListener('pointerdown', onPointerDown, true)
  document.addEventListener('pointermove', onPointerMove, { capture: true, passive: true })
  document.addEventListener('pointerup', onPointerUp, true)
  document.addEventListener('pointercancel', onCancel, true)
  document.addEventListener('touchcancel', onCancel, { capture: true, passive: true })
  document.addEventListener('click', onClickCapture, true)
  window.addEventListener('scroll', onCancel, { capture: true, passive: true })
  window.addEventListener('blur', onCancel)
  document.addEventListener('visibilitychange', onVisibilityChange)

  const cleanup = () => {
    cancelTouchClickFallback()
    clearAllCompensations()
    pendingDedupes = []
    document.removeEventListener('pointerdown', onPointerDown, true)
    document.removeEventListener('pointermove', onPointerMove, true)
    document.removeEventListener('pointerup', onPointerUp, true)
    document.removeEventListener('pointercancel', onCancel, true)
    document.removeEventListener('touchcancel', onCancel, true)
    document.removeEventListener('click', onClickCapture, true)
    window.removeEventListener('scroll', onCancel, true)
    window.removeEventListener('blur', onCancel)
    document.removeEventListener('visibilitychange', onVisibilityChange)
    if (installedCleanup === cleanup) installedCleanup = null
  }
  installedCleanup = cleanup
  return cleanup
}
