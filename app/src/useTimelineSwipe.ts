import { useLayoutEffect, useRef, type PointerEvent, type MouseEvent } from 'react'

type Gesture = {
  id: number
  x: number
  y: number
  time: number
  horizontal: boolean
}

function excluded(target: Element, main: HTMLElement) {
  if (target.closest('.entry-container,.entry-row,.swipe-viewport,.swipe-actions,input,textarea,[contenteditable]')) return true
  for (let el: Element | null = target; el && el !== main; el = el.parentElement) {
    if (el.scrollWidth > el.clientWidth && /auto|scroll|overlay/.test(getComputedStyle(el).overflowX)) return true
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
  const outgoing = useRef<HTMLElement | null>(null)

  function clearMotion() {
    animation.current?.cancel()
    animation.current = undefined
    outgoing.current?.remove()
    outgoing.current = null
    if (ref.current) {
      ref.current.style.transform = ''
      ref.current.style.opacity = ''
      ref.current.style.willChange = ''
    }
  }
  function cancel() {
    gesture.current = null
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

  function track(event: PointerEvent<HTMLElement>) {
    const start = gesture.current
    if (!start || start.id !== event.pointerId) return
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
        return
      }
      if (event.type === 'pointermove') {
        try {
          event.currentTarget.setPointerCapture?.(start.id)
        } catch {
          cancel()
          return
        }
      }
      start.horizontal = true
      suppressClick.current = true
      event.currentTarget.style.willChange = 'transform, opacity'
    }
    const style = event.currentTarget.style
    style.transform = translate(dx)
    style.opacity = String(1 - Math.min(.16, Math.abs(dx) / window.innerWidth * .4))
    return dx
  }

  function release(event: PointerEvent<HTMLElement>) {
    const start = gesture.current
    if (!start || start.id !== event.pointerId) return
    const dx = track(event)
    gesture.current = null
    if (dx === undefined) return
    const main = event.currentTarget
    const distance = Math.abs(dx)
    const speed = distance / Math.max(1, event.nativeEvent.timeStamp - start.time)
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
      copy.inert = true
      copy.style.pointerEvents = 'none'
      copy.removeAttribute('data-timeline')
      copy.querySelectorAll('[id]').forEach(el => el.removeAttribute('id'))
      Object.assign(copy.style, {position:'fixed', margin:'0', left:rect.left+'px', top:rect.top+'px', width:rect.width+'px'})
      main.after(copy)
      outgoing.current = copy
      const exit = copy.animate([from, {transform: translate(-offset), opacity: 0}], timing)
      exit.onfinish = () => {
        copy.remove()
        if (outgoing.current === copy) outgoing.current = null
      }
      animation.current = main.animate([{transform: translate(offset + dx), opacity: .65}, {transform: translate(0), opacity: 1}], timing)
    }
    turn(direction)
  }

  return {
    ref,
    onPointerDownCapture(event: PointerEvent<HTMLElement>) {
      if (!event.isPrimary || event.button !== 0) return
      clearSuppress()
      if ((event.target as Element | null)?.closest('.swipe-actions')) return
      cancel()
      if (!enabled || excluded(event.target as Element, event.currentTarget)) return
      gesture.current = {id:event.pointerId, x:event.clientX, y:event.clientY, time:event.nativeEvent.timeStamp, horizontal:false}
    },
    onPointerMove: track,
    onPointerUp: release,
    onPointerCancel(event: PointerEvent<HTMLElement>) {
      if (gesture.current?.id === event.pointerId) cancel()
    },
    onLostPointerCapture(event: PointerEvent<HTMLElement>) {
      // A child loses implicit touch capture when main takes it over.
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
      }
    },
  }
}
