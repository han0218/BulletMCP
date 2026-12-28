import { X } from 'lucide-react'
import { forwardRef, useEffect, useEffectEvent, useImperativeHandle, useRef, useState } from 'react'
import type { CSSProperties, PointerEvent as ReactPointerEvent, ReactNode } from 'react'
import { MOTION, prefersReducedMotion } from './motion'

export { prefersReducedMotion }
export const DRAWER_ENTER_MS = MOTION.DRAWER_ENTER_MS
export const DRAWER_EXIT_MS = MOTION.DRAWER_EXIT_MS
export const DRAWER_SNAP_BACK_MS = 200
export const DRAWER_DISMISS_DISTANCE_PX = 64
export const DRAWER_FLICK_VELOCITY = 0.5
export const DRAWER_FLICK_MIN_DISTANCE_PX = 24

const handledEscapeEvents = new WeakSet<Event>()

export interface BottomDrawerHandle {
  close: () => void
  requestClose: () => void
}

interface BottomDrawerProps {
  children: ReactNode
  onClose: () => void
  onBeforeClose?: () => boolean | Promise<boolean>
  className?: string
  style?: CSSProperties
  hideCloseButton?: boolean
  srCloseButton?: boolean
  role?: string
  ariaModal?: boolean
  ariaLabelledBy?: string
}

const INTERACTIVE_SELECTOR = 'input, textarea, select, [contenteditable="true"], button, a'

function hasScrolledAncestor(target: HTMLElement | null, boundary: HTMLElement | null): boolean {
  let node = target
  while (node && node !== boundary) {
    if (node.scrollTop > 0 && node.scrollHeight > node.clientHeight) return true
    node = node.parentElement
  }
  return !!boundary && boundary.scrollTop > 0
}

export const BottomDrawer = forwardRef<BottomDrawerHandle, BottomDrawerProps>(function BottomDrawer(
  { children, onClose, onBeforeClose, className, style, hideCloseButton = false, srCloseButton = false, role, ariaModal, ariaLabelledBy },
  ref,
) {
  const closeBtnRef = useRef<HTMLButtonElement>(null)
  const sheetRef = useRef<HTMLDivElement>(null)
  const closingRef = useRef(false)
  const pendingGuardRef = useRef(false)
  const exitTimerRef = useRef<number | undefined>(undefined)
  const cleanupDragRef = useRef<(() => void) | null>(null)
  const dragYRef = useRef(0)

  const [closing, setClosing] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [dragY, setDragY] = useState(0)
  const [closeStartY, setCloseStartY] = useState(0)
  const [viewportMetrics, setViewportMetrics] = useState<{ top: number; height: number; active: boolean } | null>(null)

  useEffect(() => {
    if (typeof window === 'undefined' || !window.visualViewport) return
    const vv = window.visualViewport
    const syncViewport = () => {
      const vh = vv.height
      if (!Number.isFinite(vh) || vh <= 0) return
      const top = Math.max(0, Math.round(vv.offsetTop))
      const height = Math.round(vh)
      const active = height < window.innerHeight - 1 || top > 0
      setViewportMetrics(prev => (
        prev && prev.top === top && prev.height === height && prev.active === active
          ? prev
          : { top, height, active }
      ))
    }
    syncViewport()
    vv.addEventListener('resize', syncViewport)
    vv.addEventListener('scroll', syncViewport)
    window.addEventListener('resize', syncViewport)
    window.addEventListener('orientationchange', syncViewport)
    return () => {
      vv.removeEventListener('resize', syncViewport)
      vv.removeEventListener('scroll', syncViewport)
      window.removeEventListener('resize', syncViewport)
      window.removeEventListener('orientationchange', syncViewport)
    }
  }, [])

  const updateDragY = (next: number) => {
    dragYRef.current = next
    setDragY(next)
  }

  const finishClose = useEffectEvent(() => {
    if (closingRef.current) return
    closingRef.current = true
    cleanupDragRef.current?.()
    setDragging(false)
    if (prefersReducedMotion()) {
      updateDragY(0)
      onClose()
      return
    }
    setCloseStartY(dragYRef.current)
    setClosing(true)
    exitTimerRef.current = window.setTimeout(() => {
      exitTimerRef.current = undefined
      onClose()
    }, DRAWER_EXIT_MS)
  })

  const requestClose = useEffectEvent(() => {
    if (closingRef.current || pendingGuardRef.current) return
    if (!onBeforeClose) {
      finishClose()
      return
    }
    const result = onBeforeClose()
    if (typeof result === 'boolean') {
      if (result) {
        finishClose()
      } else {
        setDragging(false)
        updateDragY(0)
      }
      return
    }
    pendingGuardRef.current = true
    void result
      .then(allowed => {
        pendingGuardRef.current = false
        if (allowed) {
          finishClose()
        } else {
          setDragging(false)
          updateDragY(0)
        }
      })
      .catch(() => {
        pendingGuardRef.current = false
        setDragging(false)
        updateDragY(0)
      })
  })

  useImperativeHandle(ref, () => ({
    close: () => finishClose(),
    requestClose: () => requestClose(),
  }), [])

  useEffect(() => {
    return () => {
      window.clearTimeout(exitTimerRef.current)
      cleanupDragRef.current?.()
    }
  }, [])

  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.isComposing || handledEscapeEvents.has(event)) return
    const topModal = Array.from(document.querySelectorAll<HTMLElement>('.modal')).at(-1)
    if (!sheetRef.current || topModal !== sheetRef.current) return
    handledEscapeEvents.add(event)
    event.preventDefault()
    requestClose()
  })

  useEffect(() => {
    document.addEventListener('keydown', onKeyDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [])

  const startDrag = (event: ReactPointerEvent<HTMLElement>, fromHandle: boolean) => {
    if (closingRef.current || pendingGuardRef.current || cleanupDragRef.current) return
    if (event.button !== 0 || event.isPrimary === false) return
    const target = event.target as HTMLElement | null
    if (!fromHandle) {
      if (target?.closest(INTERACTIVE_SELECTOR)) return
      if (hasScrolledAncestor(target, sheetRef.current)) return
    }

    const pointerId = event.pointerId
    const startX = event.clientX
    const startY = event.clientY
    const startTime = event.timeStamp || performance.now()
    let active = fromHandle
    let lastY = startY
    let lastTime = startTime
    let velocity = 0
    let currentDy = 0

    if (fromHandle) {
      setDragging(true)
    }

    const removeListeners = () => {
      document.removeEventListener('pointermove', onMove)
      document.removeEventListener('pointerup', onUp)
      document.removeEventListener('pointercancel', onCancel)
      window.removeEventListener('blur', onCancel)
      cleanupDragRef.current = null
    }

    const onMove = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return
      const dx = e.clientX - startX
      const dy = e.clientY - startY

      if (!active) {
        if (hasScrolledAncestor(target, sheetRef.current)) {
          removeListeners()
          return
        }
        if (Math.abs(dx) > 8 && Math.abs(dx) > Math.abs(dy)) {
          removeListeners()
          return
        }
        if (dy > 8 && dy > Math.abs(dx) * 1.2) {
          active = true
          setDragging(true)
        } else {
          return
        }
      }

      if (e.cancelable) e.preventDefault()
      const now = e.timeStamp || performance.now()
      const dt = now - lastTime
      if (dt > 0) {
        velocity = (e.clientY - lastY) / dt
      }
      lastY = e.clientY
      lastTime = now

      currentDy = Math.max(0, dy)
      updateDragY(currentDy)
    }

    const onUp = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return
      removeListeners()
      if (!active) return
      setDragging(false)
      const totalDt = Math.max(1, (e.timeStamp || performance.now()) - startTime)
      const avgVelocity = currentDy / totalDt
      const effectiveVelocity = Math.max(velocity, avgVelocity)
      const shouldDismiss =
        currentDy >= DRAWER_DISMISS_DISTANCE_PX
        || (currentDy >= DRAWER_FLICK_MIN_DISTANCE_PX && effectiveVelocity >= DRAWER_FLICK_VELOCITY)
      if (shouldDismiss) {
        requestClose()
      } else {
        updateDragY(0)
      }
    }

    const onCancel = (e?: Event) => {
      if (e instanceof PointerEvent && e.pointerId !== pointerId) return
      removeListeners()
      setDragging(false)
      updateDragY(0)
    }

    document.addEventListener('pointermove', onMove, { passive: false })
    document.addEventListener('pointerup', onUp)
    document.addEventListener('pointercancel', onCancel)
    window.addEventListener('blur', onCancel)
    cleanupDragRef.current = removeListeners
  }

  const activeOffset = closing ? closeStartY : dragY
  const dragRatio = Math.min(1, activeOffset / 320)
  const currentBackdropOpacity = Math.max(0.35, 1 - dragRatio * 0.55)
  const backdropStyle: CSSProperties | undefined = closing
    ? ({ '--backdrop-start-opacity': currentBackdropOpacity } as CSSProperties)
    : dragging
      ? { opacity: currentBackdropOpacity }
      : undefined

  const keyboardOpen = !!(viewportMetrics && viewportMetrics.active)
  const overlayStyle: CSSProperties | undefined = keyboardOpen
    ? { top: `${viewportMetrics.top}px`, height: `${viewportMetrics.height}px`, bottom: 'auto' }
    : undefined

  const sheetStyle: CSSProperties = {
    ...style,
    ...(keyboardOpen
      ? { maxHeight: `${Math.max(200, Math.floor(viewportMetrics.height * 0.9))}px` }
      : {}),
    ...(closing
      ? ({ '--drawer-start-y': `${closeStartY}px` } as CSSProperties)
      : dragging || dragY > 0
        ? { transform: `translate3d(0, ${dragY}px, 0)` }
        : {}),
  }

  return (
    <div
      className={`overlay modal-overlay drawer-overlay${closing ? ' is-closing' : ''}${dragging ? ' is-dragging' : ''}${keyboardOpen ? ' is-keyboard-open' : ''}`}
      style={overlayStyle}
      data-drawer-state={closing ? 'closing' : dragging ? 'dragging' : 'open'}
      onClick={requestClose}
    >
      <div className="drawer-backdrop" aria-hidden="true" style={backdropStyle} />
      <div
        ref={sheetRef}
        role={role}
        aria-modal={ariaModal}
        aria-labelledby={ariaLabelledBy}
        className={`modal bottom-drawer${closing ? ' is-closing' : ''}${dragging ? ' is-dragging' : ''}${className ? ` ${className}` : ''}`}
        style={Object.keys(sheetStyle).length > 0 ? sheetStyle : undefined}
        onClick={event => event.stopPropagation()}
        onPointerDown={event => startDrag(event, false)}
      >
        <div
          className="drawer-handle-area grab-zone"
          data-drawer-handle
          aria-hidden="true"
          style={{ touchAction: 'none' }}
          onPointerDown={event => {
            event.stopPropagation()
            startDrag(event, true)
          }}
        >
          <span className="drawer-handle-bar" />
        </div>
        {!hideCloseButton && (
          <button
            ref={closeBtnRef}
            type="button"
            className="modal-close"
            data-skip-blur-save
            onClick={requestClose}
            aria-label="Close"
          >
            <X />
          </button>
        )}
        {hideCloseButton && srCloseButton && (
          <button
            type="button"
            className="sr-only"
            data-modal-close
            data-skip-blur-save
            onClick={requestClose}
            aria-label="Close"
          >
            Close
          </button>
        )}
        {children}
      </div>
    </div>
  )
})
