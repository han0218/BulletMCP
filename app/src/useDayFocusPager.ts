import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  CSSProperties,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
  TouchEvent as ReactTouchEvent,
} from 'react'
import { prefersReducedMotion } from './motion'

export type DayPage = 'log' | 'focus'

export const FOCUS_PULL_ENGAGE_PX = 8
export const FOCUS_PULL_THRESHOLD_PX = 64
export const FOCUS_PULL_FLICK_MIN_PX = 28
export const FOCUS_PULL_FLICK_VELOCITY = 0.45
export const FOCUS_WHEEL_THRESHOLD_PX = 90
export const FOCUS_SCROLL_TOP_TOLERANCE_PX = 6
export const FOCUS_SCROLL_BOTTOM_TOLERANCE_PX = 12
export const DAY_PAGER_SETTLE_MS = 360

const WHEEL_IDLE_RESET_MS = 160
const WHEEL_POST_SWITCH_COOLDOWN_MS = 450
const SCROLL_INERTIA_GUARD_MS = 150

export function dampFocusPull(rawPx: number, viewportHeight: number): number {
  if (rawPx <= 0) return 0
  const maxPull = Math.max(140, Math.round(viewportHeight * 0.65))
  const damped = rawPx <= 80 ? rawPx * 0.84 : 67.2 + (rawPx - 80) * 0.42
  return Math.min(maxPull, Math.round(damped * 10) / 10)
}

function supportsNativeTouch(): boolean {
  if (typeof window === 'undefined') return false
  return 'ontouchstart' in window || (typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0)
}

function getViewportHeight(): number {
  if (typeof window === 'undefined') return 800
  return window.visualViewport?.height || window.innerHeight || document.documentElement?.clientHeight || 800
}

export function isPage1AtBottom(): boolean {
  if (typeof window === 'undefined' || typeof document === 'undefined') return true
  const doc = document.documentElement
  const scrollTop = Math.max(window.scrollY ?? 0, doc.scrollTop ?? 0, document.body?.scrollTop ?? 0)
  const viewportH = window.innerHeight || doc.clientHeight || window.visualViewport?.height || 0
  const scrollH = Math.max(doc.scrollHeight, document.body?.scrollHeight ?? 0)
  const maxScroll = Math.max(0, scrollH - viewportH)
  return scrollTop >= maxScroll - FOCUS_SCROLL_BOTTOM_TOLERANCE_PX
}

function isExcludedFromPage1Pull(target: EventTarget | null): boolean {
  const el = target instanceof Element ? target : (target as Node | null)?.parentElement ?? null
  if (!el) return false
  if (
    el.closest(
      'input, textarea, [contenteditable="true"], .swipe-actions, .day-focus-page, .bottom-nav, .add-button, .overlay, .modal',
    )
  ) {
    return true
  }
  return false
}

function hasActiveSelectionInEditor(target?: EventTarget | null): boolean {
  if (typeof window === 'undefined') return false
  const el = target instanceof HTMLElement ? target : document.activeElement
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
    if (
      typeof el.selectionStart === 'number'
      && typeof el.selectionEnd === 'number'
      && el.selectionEnd > el.selectionStart
    ) {
      return true
    }
  }
  const sel = window.getSelection?.()
  return !!sel && !sel.isCollapsed && sel.toString().length > 0
}

function normalizeWheelDeltaY(event: WheelEvent, viewportHeight: number): number {
  if (event.deltaMode === 1) return event.deltaY * 32
  if (event.deltaMode === 2) return event.deltaY * viewportHeight * 0.8
  return event.deltaY
}

interface ViewportMetrics {
  top: number
  height: number
  keyboardOpen: boolean
}

export function useDayFocusPager(activeScope: boolean, gesturesEnabled: boolean, resetKey: string) {
  const [dayPage, setDayPage] = useState<DayPage>('log')
  const [dragging, setDragging] = useState(false)
  const [pullOffset, setPullOffset] = useState(0)
  const [settleKind, setSettleKind] = useState<'to-focus' | 'to-log' | 'snap' | null>(null)
  const [viewportMetrics, setViewportMetrics] = useState<ViewportMetrics | null>(null)
  const settling = settleKind !== null

  const dayPageRef = useRef<DayPage>(dayPage)
  dayPageRef.current = dayPage
  const focusScrollRef = useRef<HTMLElement>(null)
  const settleTimerRef = useRef<number | undefined>(undefined)
  const suppressClickRef = useRef(false)
  const suppressTimerRef = useRef<number | undefined>(undefined)
  const cleanupDragRef = useRef<(() => void) | null>(null)
  const activeTouchHandlersRef = useRef<{
    onMove: (e: TouchEvent) => void
    onEnd: (e: TouchEvent) => void
    onCancel: (e: TouchEvent) => void
    abort: () => void
  } | null>(null)
  const touchActiveRef = useRef(false)
  const baselineHeightRef = useRef<number>(getViewportHeight())

  // Desktop wheel / trackpad overscroll tracking
  const wheelPullRef = useRef(0)
  const wheelResetTimerRef = useRef<number | undefined>(undefined)
  const wheelCooldownUntilRef = useRef(0)
  const lastPage1ScrollTimeRef = useRef(0)
  const lastPage2ScrollTimeRef = useRef(0)

  const clearSettleTimer = useCallback(() => {
    window.clearTimeout(settleTimerRef.current)
    settleTimerRef.current = undefined
  }, [])

  const clearWheelPull = useCallback((withSettle = false) => {
    window.clearTimeout(wheelResetTimerRef.current)
    wheelResetTimerRef.current = undefined
    const hadPull = wheelPullRef.current > 0
    wheelPullRef.current = 0
    if (hadPull) {
      setDragging(false)
      setPullOffset(0)
      if (withSettle) {
        clearSettleTimer()
        if (!prefersReducedMotion()) {
          setSettleKind('snap')
          settleTimerRef.current = window.setTimeout(() => {
            settleTimerRef.current = undefined
            setSettleKind(null)
          }, DAY_PAGER_SETTLE_MS)
        }
      }
    }
  }, [clearSettleTimer])

  const scheduleSuppressClear = useCallback(() => {
    window.clearTimeout(suppressTimerRef.current)
    suppressTimerRef.current = window.setTimeout(() => {
      suppressTimerRef.current = undefined
      suppressClickRef.current = false
    }, 0)
  }, [])

  const triggerSettle = useCallback((kind: 'to-focus' | 'to-log' | 'snap' = 'snap') => {
    clearSettleTimer()
    if (prefersReducedMotion()) {
      setSettleKind(null)
      return
    }
    setSettleKind(kind)
    settleTimerRef.current = window.setTimeout(() => {
      settleTimerRef.current = undefined
      setSettleKind(null)
    }, DAY_PAGER_SETTLE_MS)
  }, [clearSettleTimer])

  const cancelActiveDrag = useCallback(() => {
    cleanupDragRef.current?.()
    cleanupDragRef.current = null
    touchActiveRef.current = false
    clearWheelPull(false)
    setDragging(false)
    setPullOffset(0)
  }, [clearWheelPull])

  const openFocusPage = useCallback(() => {
    if (!activeScope) return
    cancelActiveDrag()
    if (focusScrollRef.current) focusScrollRef.current.scrollTop = 0
    if (dayPageRef.current !== 'focus') {
      triggerSettle('to-focus')
      setDayPage('focus')
    }
  }, [activeScope, cancelActiveDrag, triggerSettle])

  const returnToLogPage = useCallback(() => {
    cancelActiveDrag()
    const active = document.activeElement
    if (active instanceof HTMLElement && active.closest('.day-focus-page')) {
      active.blur()
    }
    if (dayPageRef.current !== 'log') {
      triggerSettle('to-log')
      setDayPage('log')
    }
  }, [cancelActiveDrag, triggerSettle])

  // Reset pager state whenever leaving Day scope or switching date (prevent cross-day bleed).
  useEffect(() => {
    cancelActiveDrag()
    clearSettleTimer()
    setSettleKind(null)
    setDayPage('log')
    setViewportMetrics(null)
    wheelCooldownUntilRef.current = 0
    lastPage1ScrollTimeRef.current = 0
    lastPage2ScrollTimeRef.current = 0
    if (focusScrollRef.current) focusScrollRef.current.scrollTop = 0
  }, [activeScope, resetKey, cancelActiveDrag, clearSettleTimer])

  // Cancel any in-flight vertical drag if gestures are temporarily disabled (e.g. drawer opens).
  useEffect(() => {
    if (!gesturesEnabled) cancelActiveDrag()
  }, [gesturesEnabled, cancelActiveDrag])

  useEffect(() => {
    return () => {
      cancelActiveDrag()
      clearSettleTimer()
      window.clearTimeout(suppressTimerRef.current)
    }
  }, [cancelActiveDrag, clearSettleTimer])

  // Pre-register persistent non-passive touchmove/touchend/touchcancel forwarding listeners so Chromium's
  // compositor registers a non-passive hit-test region before touchstart and delivers cancelable touchmove events.
  useEffect(() => {
    if (!activeScope || !gesturesEnabled) return
    const onTouchMove = (e: TouchEvent) => {
      activeTouchHandlersRef.current?.onMove(e)
    }
    const onTouchEnd = (e: TouchEvent) => {
      activeTouchHandlersRef.current?.onEnd(e)
    }
    const onTouchCancel = (e: TouchEvent) => {
      activeTouchHandlersRef.current?.onCancel(e)
    }
    const onWindowBlur = () => {
      activeTouchHandlersRef.current?.abort()
    }
    document.addEventListener('touchmove', onTouchMove, { passive: false })
    document.addEventListener('touchend', onTouchEnd)
    document.addEventListener('touchcancel', onTouchCancel)
    window.addEventListener('blur', onWindowBlur)
    return () => {
      document.removeEventListener('touchmove', onTouchMove)
      document.removeEventListener('touchend', onTouchEnd)
      document.removeEventListener('touchcancel', onTouchCancel)
      window.removeEventListener('blur', onWindowBlur)
    }
  }, [activeScope, gesturesEnabled])

  // Track recent non-boundary scrolling so inertial wheel/trackpad flicks never mis-trigger transitions.
  useEffect(() => {
    if (!activeScope) return
    const onWindowScroll = () => {
      if (dayPageRef.current === 'log' && !isPage1AtBottom()) {
        lastPage1ScrollTimeRef.current = Date.now()
      }
    }
    const scroller = focusScrollRef.current
    const onFocusScroll = () => {
      if (dayPageRef.current === 'focus' && scroller && scroller.scrollTop > FOCUS_SCROLL_TOP_TOLERANCE_PX) {
        lastPage2ScrollTimeRef.current = Date.now()
      }
    }
    window.addEventListener('scroll', onWindowScroll, { passive: true })
    scroller?.addEventListener('scroll', onFocusScroll, { passive: true })
    return () => {
      window.removeEventListener('scroll', onWindowScroll)
      scroller?.removeEventListener('scroll', onFocusScroll)
    }
  }, [activeScope])

  // Desktop mouse wheel / trackpad overscroll support with live damped translate3d feedback.
  useEffect(() => {
    if (!activeScope || !gesturesEnabled) return

    const scheduleWheelReset = () => {
      window.clearTimeout(wheelResetTimerRef.current)
      wheelResetTimerRef.current = window.setTimeout(() => {
        wheelResetTimerRef.current = undefined
        clearWheelPull(true)
      }, WHEEL_IDLE_RESET_MS)
    }

    const onWheel = (event: WheelEvent) => {
      if (cleanupDragRef.current) return
      const target = event.target instanceof Element ? event.target : null
      if (target?.closest('.overlay, .modal')) return

      const viewportH = getViewportHeight()
      const deltaY = normalizeWheelDeltaY(event, viewportH)
      const absX = Math.abs(event.deltaX)
      const absY = Math.abs(deltaY)
      if (absY < 0.5 || absY <= absX * 1.2) return

      const now = Date.now()
      if (now < wheelCooldownUntilRef.current) {
        if (event.cancelable) event.preventDefault()
        return
      }

      if (dayPageRef.current === 'log') {
        if (target?.closest('.day-focus-page, input, textarea, [contenteditable="true"]')) return
        if (deltaY > 0 && isPage1AtBottom()) {
          if (now - lastPage1ScrollTimeRef.current < SCROLL_INERTIA_GUARD_MS) return
          if (event.cancelable) event.preventDefault()
          wheelPullRef.current += deltaY
          if (wheelPullRef.current >= FOCUS_WHEEL_THRESHOLD_PX) {
            wheelCooldownUntilRef.current = now + WHEEL_POST_SWITCH_COOLDOWN_MS
            openFocusPage()
            return
          }
          setDragging(true)
          setPullOffset(dampFocusPull(wheelPullRef.current, viewportH))
          scheduleWheelReset()
        } else if (deltaY < 0 && wheelPullRef.current > 0) {
          clearWheelPull(true)
        }
        return
      }

      // Page 2 (Daily Focus): strictly require scrollTop <= 6 so long-text scrolling never mis-triggers return.
      const scroller = focusScrollRef.current
      if (!scroller) return
      if (target && !target.closest('.day-focus-page')) return
      if (scroller.scrollTop > FOCUS_SCROLL_TOP_TOLERANCE_PX) {
        lastPage2ScrollTimeRef.current = now
        if (wheelPullRef.current > 0) clearWheelPull(false)
        return
      }

      if (deltaY < 0) {
        if (now - lastPage2ScrollTimeRef.current < SCROLL_INERTIA_GUARD_MS) return
        if (event.cancelable) event.preventDefault()
        wheelPullRef.current += Math.abs(deltaY)
        if (wheelPullRef.current >= FOCUS_WHEEL_THRESHOLD_PX) {
          wheelCooldownUntilRef.current = now + WHEEL_POST_SWITCH_COOLDOWN_MS
          returnToLogPage()
          return
        }
        setDragging(true)
        setPullOffset(dampFocusPull(wheelPullRef.current, viewportH))
        scheduleWheelReset()
      } else if (deltaY > 0 && wheelPullRef.current > 0) {
        clearWheelPull(true)
      }
    }

    window.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      window.removeEventListener('wheel', onWheel)
    }
  }, [activeScope, gesturesEnabled, openFocusPage, returnToLogPage, clearWheelPull])

  // Track visualViewport while on Page 2 so soft keyboard keeps writing canvas & caret comfortable.
  useEffect(() => {
    if (!activeScope || dayPage !== 'focus') {
      setViewportMetrics(null)
      return
    }
    if (typeof window === 'undefined') return
    baselineHeightRef.current = Math.max(window.innerHeight || 0, window.visualViewport?.height || 0)
    const vv = window.visualViewport
    if (!vv) return

    const syncViewport = () => {
      const vh = vv.height
      if (!Number.isFinite(vh) || vh <= 0) return
      const top = Math.max(0, Math.round(vv.offsetTop))
      const height = Math.round(vh)
      if (height > baselineHeightRef.current) {
        baselineHeightRef.current = height
      }
      const layoutDiff = window.innerHeight - height
      const baselineDiff = baselineHeightRef.current - height
      const keyboardOpen = layoutDiff > 60 || baselineDiff > 110 || top > 0
      setViewportMetrics(prev => (
        prev && prev.top === top && prev.height === height && prev.keyboardOpen === keyboardOpen
          ? prev
          : { top, height, keyboardOpen }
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
  }, [activeScope, dayPage])

  const startVerticalGesture = useCallback((
    mode: 'up-to-focus' | 'down-to-log',
    kind: 'touch' | 'pointer',
    startX: number,
    startY: number,
    startTime: number,
    identifier: number,
    fromReturnBar: boolean,
    startTarget: EventTarget | null,
  ) => {
    if (!activeScope || !gesturesEnabled || cleanupDragRef.current) return
    clearWheelPull(false)

    let startedAtBottom = false
    let anchorY = startY
    let anchorTime = startTime
    let boundaryArmed = false

    if (mode === 'up-to-focus') {
      if (dayPageRef.current !== 'log') return
      startedAtBottom = isPage1AtBottom()
      boundaryArmed = startedAtBottom
    } else {
      if (dayPageRef.current !== 'focus') return
      const scroller = focusScrollRef.current
      // Strict anti-mis-triggering: if long content is scrolled down (scrollTop > 6), never intercept.
      if (scroller && scroller.scrollTop > FOCUS_SCROLL_TOP_TOLERANCE_PX) return
      if (!fromReturnBar && hasActiveSelectionInEditor(startTarget)) return
      boundaryArmed = true
    }

    let engaged = false
    let lastY = startY
    let lastTime = startTime
    let velocity = 0
    let totalPull = 0

    const finish = () => {
      cleanupDragRef.current?.()
      cleanupDragRef.current = null
      if (kind === 'touch') touchActiveRef.current = false
    }

    const abort = () => {
      finish()
      if (engaged) {
        suppressClickRef.current = true
        scheduleSuppressClear()
        setDragging(false)
        setPullOffset(0)
        triggerSettle()
      }
    }

    const handleMove = (clientX: number, clientY: number, timeStamp: number, event: Event) => {
      const dx = clientX - startX
      const totalDy = clientY - startY

      if (!engaged) {
        if (mode === 'up-to-focus') {
          if (dayPageRef.current !== 'log') {
            finish()
            return
          }
          // Abort immediately if dragging horizontally (protect entry swipe & timeline date swipe) or downward
          if (Math.abs(dx) > 8 && Math.abs(dx) >= Math.abs(totalDy)) {
            finish()
            return
          }
          if (totalDy > 8) {
            finish()
            return
          }
          if (!boundaryArmed) {
            if (isPage1AtBottom()) {
              boundaryArmed = true
              anchorY = clientY
              anchorTime = timeStamp
              lastY = clientY
              lastTime = timeStamp
            }
            return
          }
          if (!isPage1AtBottom()) {
            boundaryArmed = false
            return
          }
          const pullDy = anchorY - clientY
          // Prevent Android Chrome/WebView native bottom overscroll from stealing the touch before 8px deadzone completes.
          if (pullDy > 2 && pullDy > Math.abs(dx) * 1.15 && event.cancelable) {
            event.preventDefault()
          }
          if (pullDy > FOCUS_PULL_ENGAGE_PX && Math.abs(pullDy) > Math.abs(dx) * 1.25) {
            engaged = true
            suppressClickRef.current = true
            setDragging(true)
          } else {
            return
          }
        } else {
          const scroller = focusScrollRef.current
          if (dayPageRef.current !== 'focus' || (scroller && scroller.scrollTop > FOCUS_SCROLL_TOP_TOLERANCE_PX)) {
            finish()
            return
          }
          if (!fromReturnBar && hasActiveSelectionInEditor(startTarget)) {
            finish()
            return
          }
          if (totalDy < -8 || (Math.abs(dx) > 8 && Math.abs(dx) >= Math.abs(totalDy))) {
            finish()
            return
          }
          // Prevent Android Chrome/WebView pull-to-refresh or top overscroll from stealing downward drag on Page 2.
          if (totalDy > 2 && totalDy > Math.abs(dx) * 1.15 && event.cancelable) {
            event.preventDefault()
          }
          if (totalDy > FOCUS_PULL_ENGAGE_PX && totalDy > Math.abs(dx) * 1.25) {
            engaged = true
            suppressClickRef.current = true
            const active = document.activeElement
            if (active instanceof HTMLElement && active.closest('.day-focus-page')) {
              active.blur()
            }
            setDragging(true)
          } else {
            return
          }
        }
      }

      if (event.cancelable) event.preventDefault()

      const dt = timeStamp - lastTime
      if (dt > 0) {
        const delta = mode === 'up-to-focus' ? lastY - clientY : clientY - lastY
        velocity = delta / dt
      }
      lastY = clientY
      lastTime = timeStamp

      totalPull = mode === 'up-to-focus'
        ? Math.max(0, anchorY - clientY)
        : Math.max(0, clientY - anchorY)
      const visualRaw = Math.max(0, totalPull - FOCUS_PULL_ENGAGE_PX)
      setPullOffset(dampFocusPull(visualRaw, getViewportHeight()))
    }

    const handleEnd = (timeStamp: number) => {
      finish()
      if (!engaged) return
      scheduleSuppressClear()
      const totalDt = Math.max(1, timeStamp - anchorTime)
      const avgVelocity = totalPull / totalDt
      const effectiveVelocity = Math.max(velocity, avgVelocity)
      const shouldCommit =
        totalPull >= FOCUS_PULL_THRESHOLD_PX
        || (totalPull >= FOCUS_PULL_FLICK_MIN_PX && effectiveVelocity >= FOCUS_PULL_FLICK_VELOCITY)

      setDragging(false)
      setPullOffset(0)

      if (shouldCommit) {
        if (mode === 'up-to-focus') {
          openFocusPage()
        } else {
          returnToLogPage()
        }
      } else {
        triggerSettle()
      }
    }

    if (kind === 'touch') {
      touchActiveRef.current = true
      const findTouch = (list: TouchList) => {
        for (let i = 0; i < list.length; i++) {
          if (list[i].identifier === identifier) return list[i]
        }
        return null
      }
      const onTouchMove = (e: TouchEvent) => {
        const touch = findTouch(e.touches)
        if (!touch) return
        handleMove(touch.clientX, touch.clientY, e.timeStamp || performance.now(), e)
      }
      const onTouchEnd = (e: TouchEvent) => {
        const touch = findTouch(e.changedTouches)
        if (!touch) return
        handleEnd(e.timeStamp || performance.now())
      }
      const onTouchCancel = (e: TouchEvent) => {
        if (findTouch(e.changedTouches)) abort()
      }
      activeTouchHandlersRef.current = {
        onMove: onTouchMove,
        onEnd: onTouchEnd,
        onCancel: onTouchCancel,
        abort,
      }
      cleanupDragRef.current = () => {
        activeTouchHandlersRef.current = null
      }
    } else {
      const onPointerMove = (e: PointerEvent) => {
        if (e.pointerId !== identifier) return
        if (e.pointerType === 'mouse' && (e.buttons & 1) === 0) {
          abort()
          return
        }
        handleMove(e.clientX, e.clientY, e.timeStamp || performance.now(), e)
      }
      const onPointerUp = (e: PointerEvent) => {
        if (e.pointerId !== identifier) return
        handleEnd(e.timeStamp || performance.now())
      }
      const onPointerCancel = (e: PointerEvent) => {
        if (e.pointerId === identifier) abort()
      }
      document.addEventListener('pointermove', onPointerMove, { passive: false })
      document.addEventListener('pointerup', onPointerUp)
      document.addEventListener('pointercancel', onPointerCancel)
      window.addEventListener('blur', abort)
      cleanupDragRef.current = () => {
        document.removeEventListener('pointermove', onPointerMove)
        document.removeEventListener('pointerup', onPointerUp)
        document.removeEventListener('pointercancel', onPointerCancel)
        window.removeEventListener('blur', abort)
      }
    }
  }, [activeScope, gesturesEnabled, openFocusPage, returnToLogPage, triggerSettle, scheduleSuppressClear, clearWheelPull])

  const suppressClickIfDragged = useCallback((event: ReactMouseEvent<HTMLElement>) => {
    if (suppressClickRef.current && event.detail !== 0) {
      suppressClickRef.current = false
      window.clearTimeout(suppressTimerRef.current)
      suppressTimerRef.current = undefined
      event.preventDefault()
      event.stopPropagation()
    }
  }, [])

  const page1Handlers = {
    onTouchStartCapture(event: ReactTouchEvent<HTMLElement>) {
      if (!activeScope || !gesturesEnabled || dayPageRef.current !== 'log' || event.touches.length !== 1) return
      if (isExcludedFromPage1Pull(event.target)) return
      const touch = event.touches[0]
      startVerticalGesture(
        'up-to-focus',
        'touch',
        touch.clientX,
        touch.clientY,
        event.timeStamp || performance.now(),
        touch.identifier,
        false,
        event.target,
      )
    },
    onPointerDownCapture(event: ReactPointerEvent<HTMLElement>) {
      if (!activeScope || !gesturesEnabled || dayPageRef.current !== 'log' || touchActiveRef.current) return
      if (event.pointerType === 'touch' && supportsNativeTouch()) return
      if (!event.isPrimary || event.button !== 0) return
      if (isExcludedFromPage1Pull(event.target)) return
      startVerticalGesture(
        'up-to-focus',
        'pointer',
        event.clientX,
        event.clientY,
        event.timeStamp || performance.now(),
        event.pointerId,
        false,
        event.target,
      )
    },
    onClickCapture: suppressClickIfDragged,
  }

  const focusPageHandlers = {
    onTouchStartCapture(event: ReactTouchEvent<HTMLElement>) {
      if (!activeScope || !gesturesEnabled || dayPageRef.current !== 'focus' || event.touches.length !== 1) return
      const target = event.target instanceof Element ? event.target : null
      const fromReturnBar = !!target?.closest('[data-focus-return]')
      const touch = event.touches[0]
      startVerticalGesture(
        'down-to-log',
        'touch',
        touch.clientX,
        touch.clientY,
        event.timeStamp || performance.now(),
        touch.identifier,
        fromReturnBar,
        event.target,
      )
    },
    onPointerDownCapture(event: ReactPointerEvent<HTMLElement>) {
      if (!activeScope || !gesturesEnabled || dayPageRef.current !== 'focus' || touchActiveRef.current) return
      if (event.pointerType === 'touch' && supportsNativeTouch()) return
      if (!event.isPrimary || event.button !== 0) return
      const target = event.target instanceof Element ? event.target : null
      const fromReturnBar = !!target?.closest('[data-focus-return]')
      startVerticalGesture(
        'down-to-log',
        'pointer',
        event.clientX,
        event.clientY,
        event.timeStamp || performance.now(),
        event.pointerId,
        fromReturnBar,
        event.target,
      )
    },
    onClickCapture: suppressClickIfDragged,
  }

  const viewportH = getViewportHeight()

  const page1Style: CSSProperties | undefined = (() => {
    if (!activeScope || !dragging) return undefined
    if (dayPage === 'log' && pullOffset > 0) {
      return { transform: `translate3d(0, ${-pullOffset}px, 0)` }
    }
    if (dayPage === 'focus' && pullOffset > 0) {
      return { transform: `translate3d(0, ${Math.round(pullOffset - viewportH)}px, 0)` }
    }
    return undefined
  })()

  const focusPageStyle: CSSProperties | undefined = (() => {
    if (!activeScope) return undefined
    const style: CSSProperties = {}
    if (dayPage === 'focus' && viewportMetrics && (viewportMetrics.keyboardOpen || viewportMetrics.top > 0)) {
      style.top = `${viewportMetrics.top}px`
      style.height = `${viewportMetrics.height}px`
      style.bottom = 'auto'
    }
    if (dragging && pullOffset > 0) {
      style.transform = dayPage === 'log'
        ? `translate3d(0, calc(100% - ${pullOffset}px), 0)`
        : `translate3d(0, ${pullOffset}px, 0)`
    }
    return Object.keys(style).length > 0 ? style : undefined
  })()

  // Outgoing page label stays visible and rides off-screen; incoming target label stays hidden until settled, then softly fades in.
  const anchorConcealed =
    (dayPage === 'focus' && settleKind !== 'to-focus')
    || (dayPage === 'log' && settleKind === 'to-log')
  const returnBarConcealed =
    (dayPage === 'log' && settleKind !== 'to-log')
    || (dayPage === 'focus' && settleKind === 'to-focus')

  const page1ClassName = activeScope
    ? [
        dayPage === 'focus' ? 'is-focus-page-active' : '',
        dragging ? 'is-pager-dragging' : '',
        settling ? 'is-pager-settling' : '',
      ].filter(Boolean).join(' ')
    : ''

  return {
    dayPage,
    dragging,
    settling,
    pullOffset,
    keyboardOpen: !!(viewportMetrics && viewportMetrics.keyboardOpen),
    viewportMetrics,
    focusScrollRef,
    openFocusPage,
    returnToLogPage,
    suppressClickIfDragged,
    page1Handlers,
    focusPageHandlers,
    page1Style,
    focusPageStyle,
    anchorConcealed,
    returnBarConcealed,
    page1ClassName,
  }
}
