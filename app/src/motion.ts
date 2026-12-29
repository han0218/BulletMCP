export const EASE_SPRING = 'cubic-bezier(0.2, 0.9, 0.3, 1)'
export const EASE_DISSOLVE = 'cubic-bezier(0.32, 0.72, 0, 1)'
export const EASE_TACTILE = 'cubic-bezier(0.22, 1.35, 0.36, 1)'

export const MOTION = {
  FAST_MS: 220,
  CHECK_HOLD_MS: 220,
  RESTORE_HOLD_MS: 150,
  MOVE_AFTER_DRAWER_MS: 40,
  DISSOLVE_MS: 210,
  ENTER_MS: 240,
  RESTORE_ENTER_MS: 220,
  RESTORE_ENTER_DELAY_MS: 70,
  FLIP_MS: 320,
  FOLD_DIGIT_MS: 240,
  FOLD_GLOW_MS: 480,
  RING_SWEEP_MS: 340,
  DRAWER_ENTER_MS: 320,
  DRAWER_EXIT_MS: 200,
  CONFIRM_EXIT_MS: 140,
  TOAST_EXIT_MS: 220,
} as const

export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

const FLIP_SELECTOR = '.entry-container[data-entry-id], .archive-section, .inline-add, .focus-anchor-wrap, .date-group, .pool'

interface FlipSnapshot {
  elements: Map<Element, number>
}

let pendingFlipSnapshot: FlipSnapshot | null = null
const activeFlipAnimations = new WeakMap<Element, Animation>()

export function scheduleFlip(fromElement?: Element | null): void {
  if (typeof document === 'undefined' || prefersReducedMotion()) {
    pendingFlipSnapshot = null
    return
  }
  const root =
    fromElement?.closest('[data-view-stage], [data-timeline]')
    ?? document.querySelector('[data-view-stage="journal"], [data-timeline]')
    ?? fromElement?.parentElement
  if (!root) return

  const elements = new Map<Element, number>()
  const nodes = root.querySelectorAll(FLIP_SELECTOR)
  for (const el of nodes) {
    if (el instanceof HTMLElement && (el.dataset.exiting || el.dataset.completing)) continue
    elements.set(el, el.getBoundingClientRect().top)
  }
  if (elements.size > 0) {
    pendingFlipSnapshot = { elements }
  }
}

export function clearPendingFlip(): void {
  pendingFlipSnapshot = null
}

export function flushFlip(): void {
  const snapshot = pendingFlipSnapshot
  pendingFlipSnapshot = null
  if (!snapshot || prefersReducedMotion()) return

  for (const [el, oldTop] of snapshot.elements) {
    if (!el.isConnected || !(el instanceof HTMLElement)) continue
    if (
      el.dataset.exiting
      || el.dataset.completing
      || el.dataset.entering === 'true'
      || el.dataset.relayEnter === 'true'
      || el.classList.contains('is-fold-appearing')
    ) {
      continue
    }
    const prevAnim = activeFlipAnimations.get(el)
    if (prevAnim) {
      prevAnim.cancel()
      activeFlipAnimations.delete(el)
    }
    const newTop = el.getBoundingClientRect().top
    const deltaY = oldTop - newTop
    if (Math.abs(deltaY) < 0.5) continue
    if (typeof el.animate === 'function') {
      const anim = el.animate(
        [
          { transform: `translate3d(0, ${deltaY}px, 0)` },
          { transform: 'translate3d(0, 0, 0)' },
        ],
        { duration: MOTION.FLIP_MS, easing: EASE_SPRING },
      )
      activeFlipAnimations.set(el, anim)
      const cleanup = () => {
        if (activeFlipAnimations.get(el) === anim) activeFlipAnimations.delete(el)
      }
      anim.onfinish = cleanup
      anim.oncancel = cleanup
    }
  }
}
