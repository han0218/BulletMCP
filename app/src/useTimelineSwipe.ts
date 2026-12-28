import { useLayoutEffect, useRef, type PointerEvent as ReactPointerEvent, type MouseEvent } from 'react'
import { cancelTouchClickFallback } from './touchClickFallback'

type Gesture = {
  id: number
  pointerType: string
  x: number
  y: number
  time: number
  horizontal: boolean
  captured: boolean
}

function excluded(target: EventTarget | null, main: HTMLElement) {
  const el = target instanceof Element ? target : (target as Node | null)?.parentElement ?? null
  if (!el) return false
  if (el.closest('.entry-container,.entry-row,.swipe-viewport,.swipe-actions,input,textarea,[contenteditable]')) return true
  for (let node: Element | null = el; node && node !== main; node = node.parentElement) {
    if (node.scrollWidth > node.clientWidth && /auto|scroll|overlay/.test(getComputedStyle(node).overflowX)) return true
  }
  return false
}

const translate = (x: number) => `translateX(${x}px)`
const timing = {duration: 220, easing: 'cubic-bezier(0.22, 1, 0.36, 1)'}

export function useTimelineSwipe(enabled: boolean, scope: string, date: Date, turn: (direction: number) => void) {
  const ref = useRef<HTMLElement>(null)
  const gesture = useRef<Gesture | null>(null)
  const suppressClick = useRef(false)
  const suppressTimer = useRef<number | undefined>(undefined)
  const docCleanup = useRef<(() => void) | null>(null)
  const clearSuppress = () => {
    window.clearTimeout(suppressTimer.current)
    suppressTimer.current = undefined
    suppressClick.current = false
  }
  const scheduleSuppressClear = () => {
    window.clearTimeout(suppressTimer.current)
    suppressTimer.current = window.setTimeout(() => {
      suppressTimer.current = undefined
      suppressClick.current = false
    }, 0)
  }
  const animation = useRef<Animation | undefined>(undefined)
  const exitAnimation = useRef<Animation | undefined>(undefined)
  const outgoing = useRef<HTMLElement | null>(null)
  const outgoingTimer = useRef<number | undefined>(undefined)

  function releaseCapture(pointerId: number) {
    const main = ref.current
    if (!main) return
    try {
      if (main.hasPointerCapture?.(pointerId)) main.releasePointerCapture(pointerId)
    } catch {
      // Ignore if capture was already released by the browser.
    }
  }

  function removeDocListeners() {
    docCleanup.current?.()
    docCleanup.current = null
  }

  function clearMotion() {
    animation.current?.cancel()
    animation.current = undefined
    exitAnimation.current?.cancel()
    exitAnimation.current = undefined
    window.clearTimeout(outgoingTimer.current)
    outgoingTimer.current = undefined
    outgoing.current?.remove()
    outgoing.current = null
    if (ref.current) {
      ref.current.style.transform = ''
      ref.current.style.opacity = ''
      ref.current.style.willChange = ''
    }
  }

  function cancel() {
    const start = gesture.current
    gesture.current = null
    removeDocListeners()
    if (start?.captured) releaseCapture(start.id)
    clearMotion()
    if (suppressClick.current) scheduleSuppressClear()
  }

  useLayoutEffect(() => {
    const hidden = () => { if (document.visibilityState === 'hidden') cancel() }
    window.addEventListener('blur', cancel)
    document.addEventListener('visibilitychange', hidden)
    return () => {
      cancel()
      window.clearTimeout(suppressTimer.current)
      window.removeEventListener('blur', cancel)
      document.removeEventListener('visibilitychange', hidden)
    }
  }, [enabled, scope])

  useLayoutEffect(() => {
    if (gesture.current) cancel()
  }, [date])

  function trackNative(event: PointerEvent) {
    const start = gesture.current
    const main = ref.current
    if (!start || !main || start.id !== event.pointerId) return
    if (event.type === 'pointermove' && event.pointerType === 'mouse' && (event.buttons & 1) === 0) {
      cancel()
      return
    }
    const dx = event.clientX - start.x
    const dy = event.clientY - start.y
    if (!start.horizontal) {
      if (Math.hypot(dx, dy) <= 10) return
      if (Math.abs(dx) <= Math.abs(dy) * 1.15) {
        gesture.current = null
        removeDocListeners()
        return
      }
      // Avoid setPointerCapture on touch pointers: Android WebView can drop
      // synthesized clicks on the next tap after touch capture theft/release.
      if (event.type === 'pointermove' && start.pointerType !== 'touch') {
        try {
          main.setPointerCapture?.(start.id)
          start.captured = true
        } catch {
          cancel()
          return
        }
      }
      start.horizontal = true
      suppressClick.current = true
      cancelTouchClickFallback()
      main.style.willChange = 'transform, opacity'
    }
    const style = main.style
    style.transform = translate(dx)
    style.opacity = String(1 - Math.min(.16, Math.abs(dx) / window.innerWidth * .4))
    return dx
  }

  function releaseNative(event: PointerEvent) {
    const start = gesture.current
    const main = ref.current
    if (!start || !main || start.id !== event.pointerId) return
    const dx = trackNative(event)
    gesture.current = null
    removeDocListeners()
    if (start.captured) releaseCapture(start.id)
    if (dx === undefined) return
    const distance = Math.abs(dx)
    const speed = distance / Math.max(1, event.timeStamp - start.time)
    const commit = distance >= Math.min(window.innerWidth * .24, 96) || (distance >= 32 && speed >= .35)
    const from = {transform: main.style.transform, opacity: main.style.opacity}
    clearMotion()
    if (suppressClick.current) scheduleSuppressClear()
    if (!commit) {
      animation.current = main.animate?.([from, {transform: translate(0), opacity: 1}],
        {duration: 210, easing: 'cubic-bezier(.2, 1.25, .4, 1)'})
      return
    }

    const direction = dx < 0 ? 1 : -1
    // Keep a visual copy only. The live page can accept another flick immediately.
    if (typeof main.animate === 'function') {
      const rect = main.getBoundingClientRect()
      const offset = direction * Math.max(rect.width, distance)
      const copy = main.cloneNode(true) as HTMLElement
      if (typeof copy.animate === 'function') {
        copy.inert = true
        copy.style.pointerEvents = 'none'
        copy.removeAttribute('data-timeline')
        copy.querySelectorAll('[id]').forEach(el => el.removeAttribute('id'))
        Object.assign(copy.style, {position:'fixed', margin:'0', left:rect.left+'px', top:rect.top+'px', width:rect.width+'px'})
        main.after(copy)
        outgoing.current = copy
        const removeCopy = () => {
          copy.remove()
          if (outgoing.current === copy) {
            window.clearTimeout(outgoingTimer.current)
            outgoingTimer.current = undefined
            outgoing.current = null
          }
          if (exitAnimation.current === exit) exitAnimation.current = undefined
        }
        const exit = copy.animate([from, {transform: translate(-offset), opacity: 0}], timing)
        exitAnimation.current = exit
        exit.onfinish = removeCopy
        exit.oncancel = removeCopy
        outgoingTimer.current = window.setTimeout(removeCopy, timing.duration + 120)
      }
      animation.current = main.animate([{transform: translate(offset + dx), opacity: .65}, {transform: translate(0), opacity: 1}], timing)
    }
    turn(direction)
  }

  function attachDocListeners() {
    removeDocListeners()
    const onMove = (event: PointerEvent) => { trackNative(event) }
    const onUp = (event: PointerEvent) => { releaseNative(event) }
    const onCancel = (event: PointerEvent) => {
      if (gesture.current?.id === event.pointerId) cancel()
    }
    document.addEventListener('pointermove', onMove)
    document.addEventListener('pointerup', onUp)
    document.addEventListener('pointercancel', onCancel)
    docCleanup.current = () => {
      document.removeEventListener('pointermove', onMove)
      document.removeEventListener('pointerup', onUp)
      document.removeEventListener('pointercancel', onCancel)
    }
  }

  return {
    ref,
    onPointerDownCapture(event: ReactPointerEvent<HTMLElement>) {
      if (!event.isPrimary || event.button !== 0) return
      clearSuppress()
      if ((event.target as Element | null)?.closest('.swipe-actions')) return
      cancel()
      if (!enabled || excluded(event.target, event.currentTarget)) return
      gesture.current = {
        id: event.pointerId,
        pointerType: event.pointerType,
        x: event.clientX,
        y: event.clientY,
        time: event.nativeEvent.timeStamp,
        horizontal: false,
        captured: false,
      }
      if (event.pointerType === 'touch') attachDocListeners()
    },
    onPointerMove(event: ReactPointerEvent<HTMLElement>) {
      trackNative(event.nativeEvent)
    },
    onPointerUp(event: ReactPointerEvent<HTMLElement>) {
      releaseNative(event.nativeEvent)
    },
    onPointerCancel(event: ReactPointerEvent<HTMLElement>) {
      if (gesture.current?.id === event.pointerId) cancel()
    },
    onLostPointerCapture(event: ReactPointerEvent<HTMLElement>) {
      // A child loses implicit touch capture when another element takes it over.
      if (event.target === event.currentTarget && gesture.current?.id === event.pointerId) cancel()
    },
    onClickCapture(event: MouseEvent<HTMLElement>) {
      if ((event.target as Element | null)?.closest('.swipe-actions')) {
        clearSuppress()
        return
      }
      if (suppressClick.current && event.detail !== 0) {
        clearSuppress()
        event.preventDefault()
        event.stopPropagation()
        return
      }
      if (suppressClick.current) clearSuppress()
    },
  }
}
