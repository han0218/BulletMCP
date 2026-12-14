import { useEffect, useRef, useState } from 'react'
import type { Entry, Scope } from './lib/types'

const DROP_SELECTOR = '[data-drop-scope][data-drop-key]'
const CAPSULE_HOVER_MS = 475
const EDGE_SIZE = 68

export type StartEntryDrag = (entry: Entry, row: HTMLElement, pointer: {
  id: number
  x: number
  y: number
  target: EventTarget
}) => void

type Preview = {
  entry: Entry
  width: number
  position: string
}

export function useEntryDrag(
  onMove: (entry: Entry, scope: Scope, key: string) => void,
  onSwitchScope: (scope: Scope) => void,
) {
  const surfaceRef = useRef<HTMLDivElement>(null)
  const previewRef = useRef<HTMLDivElement>(null)
  const stopRef = useRef<(() => void) | null>(null)
  const callbacks = useRef({onMove,onSwitchScope})
  const [preview, setPreview] = useState<Preview | null>(null)

  useEffect(() => {
    callbacks.current = {onMove,onSwitchScope}
  }, [onMove,onSwitchScope])
  useEffect(() => () => stopRef.current?.(), [])

  const start: StartEntryDrag = (entry, row, pointer) => {
    const surface = surfaceRef.current
    const scroller = document.scrollingElement
    if (!surface || stopRef.current) return
    window.getSelection()?.removeAllRanges()
    const rect = row.getBoundingClientRect()
    const offsetX = pointer.x - rect.left
    const offsetY = pointer.y - rect.top
    const position = () => `translate3d(${pointer.x - offsetX}px, ${pointer.y - offsetY}px, 0)`
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    setPreview({entry,width:rect.width,position:position()})

    let frame = 0
    let lastFrame: number | undefined
    let zone: HTMLElement | null = null
    let hoverTimer = 0
    const hit = () => document.elementFromPoint(pointer.x, pointer.y)?.closest<HTMLElement>(DROP_SELECTOR) ?? null
    const highlight = (next: HTMLElement | null) => {
      if (next === zone) return
      window.clearTimeout(hoverTimer)
      zone?.classList.remove('drop-hover')
      zone = next
      zone?.classList.add('drop-hover')
      const scope = next?.dataset.dropScope as Scope | undefined
      if (scope && next?.hasAttribute('data-drop-capsule') && next.getAttribute('aria-current') !== 'true') {
        hoverTimer = window.setTimeout(() => {
          if (hit() !== next || !next.isConnected) return
          if (scroller) scroller.scrollTop = 0
          callbacks.current.onSwitchScope(scope)
        }, CAPSULE_HOVER_MS)
      }
    }
    const scrollAtEdge = (time: number) => {
      const elapsed = lastFrame === undefined ? 0 : Math.min(time - lastFrame, 32)
      lastFrame = time
      if (!scroller || zone?.hasAttribute('data-drop-capsule')) return
      const list = surface.querySelector<HTMLElement>('main[data-timeline]')
      if (!list) return
      const {left,right,top} = list.getBoundingClientRect()
      const visibleTop = Math.max(0, top)
      const nav = surface.querySelector('.bottom-nav')?.getBoundingClientRect()
      const navTop = nav && nav.right > left ? nav.top : undefined
      const visibleBottom = Math.min(window.innerHeight, navTop ?? window.innerHeight)
      const {x,y} = pointer
      if (x < left || x > right || y < visibleTop || y >= visibleBottom) return
      const topDistance = y - visibleTop
      const bottomDistance = visibleBottom - y
      const distance = Math.min(topDistance,bottomDistance)
      if (distance >= EDGE_SIZE) return
      const direction = topDistance < bottomDistance ? -1 : 1
      const max = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
      if (direction < 0 ? scroller.scrollTop <= 0 : scroller.scrollTop >= max) return
      const speed = 120 + 660 * (1 - distance / EDGE_SIZE) ** 2
      const previous = scroller.scrollTop
      scroller.scrollTop += direction * speed * elapsed / 1000
      return scroller.scrollTop !== previous
    }
    const tick = (time: number) => {
      highlight(hit())
      if (scrollAtEdge(time)) highlight(hit())
      frame = requestAnimationFrame(tick)
    }
    const move = (event: PointerEvent) => {
      if (event.pointerId !== pointer.id) return
      if (event.cancelable) event.preventDefault()
      pointer.x = event.clientX
      pointer.y = event.clientY
      if (previewRef.current) previewRef.current.style.transform = position()
      highlight(hit())
    }
    const stop = () => {
      stopRef.current = null
      cancelAnimationFrame(frame)
      highlight(null)
      document.body.style.overflow = previousOverflow
      document.removeEventListener('pointermove', move)
      document.removeEventListener('pointerup', drop)
      document.removeEventListener('pointercancel', cancel)
      document.removeEventListener('touchmove', blockScroll)
      pointer.target.removeEventListener('touchmove', blockScroll)
      surface.removeEventListener('contextmenu', blockContextMenu)
      pointer.target.removeEventListener('contextmenu', blockContextMenu)
      document.removeEventListener('wheel', blockScroll)
      surface.removeEventListener('lostpointercapture', lostCapture)
      window.removeEventListener('blur', stop)
      window.removeEventListener('pagehide', stop)
      document.removeEventListener('visibilitychange', hidden)
      try {
        if (surface.hasPointerCapture?.(pointer.id)) surface.releasePointerCapture(pointer.id)
      } catch { /* The pointer may have ended before capture is released. */ }
      setPreview(null)
    }
    const hidden = () => { if (document.visibilityState === 'hidden') stop() }
    const drop = (event: PointerEvent) => {
      if (event.pointerId !== pointer.id) return
      pointer.x = event.clientX
      pointer.y = event.clientY
      const target = hit()?.dataset
      stop()
      if (target?.dropScope && target.dropKey) {
        callbacks.current.onMove(entry, target.dropScope as Scope, target.dropKey)
      }
    }
    const cancel = (event: PointerEvent) => {
      if (event.pointerId === pointer.id) stop()
    }
    const lostCapture = (event: PointerEvent) => {
      if (event.target === surface) cancel(event)
    }
    const blockScroll = (event: Event) => {
      if (event.cancelable) event.preventDefault()
    }
    const blockContextMenu = (event: Event) => {
      if (event.target instanceof Element && !event.target.closest('input, textarea, [contenteditable]')) {
        event.preventDefault()
      }
    }
    stopRef.current = stop
    document.addEventListener('pointermove', move, {passive:false})
    document.addEventListener('pointerup', drop)
    document.addEventListener('pointercancel', cancel)
    document.addEventListener('touchmove', blockScroll, {passive:false})
    // A touch can remain targeted at the original row after it leaves the document.
    pointer.target.addEventListener('touchmove', blockScroll, {passive:false})
    pointer.target.addEventListener('contextmenu', blockContextMenu)
    surface.addEventListener('contextmenu', blockContextMenu)
    document.addEventListener('wheel', blockScroll, {passive:false})
    surface.addEventListener('lostpointercapture', lostCapture)
    window.addEventListener('blur', stop)
    window.addEventListener('pagehide', stop)
    document.addEventListener('visibilitychange', hidden)
    try { surface.setPointerCapture?.(pointer.id) }
    catch { stop(); return }
    highlight(hit())
    frame = requestAnimationFrame(tick)
  }

  return {start, preview, previewRef, surfaceRef}
}
