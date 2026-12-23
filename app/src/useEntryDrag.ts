import { useCallback, useEffect, useRef, useState } from 'react'
import type { Entry, Scope } from './lib/types'
import { cancelTouchClickFallback } from './touchClickFallback'

const DROP_SELECTOR = '[data-drop-scope][data-drop-key]'
const CAPSULE_HOVER_MS = 475
const EDGE_SIZE = 68

export type StartEntryDrag = (entry: Entry, row: HTMLElement, pointer: {
  id: number
  x: number
  y: number
  target: EventTarget
}) => void

export type DropIndicator =
  | { kind: 'line'; scope: Scope; key: string; parentId: string | null; index: number }
  | { kind: 'nest'; scope: Scope; key: string; targetId: string }

export type MoveTarget = {
  scope: Scope
  key: string
  parentId: string | null
  targetIndex?: number
}

type Preview = {
  entry: Entry
  width: number
  position: string
}

type DropPlan = {
  indicator: DropIndicator | null
  target?: MoveTarget
  noOp: boolean
}

function rowRect(container: HTMLElement) {
  const row = container.querySelector<HTMLElement>(':scope > .swipe-viewport > .entry-row')
  const rect = row?.getBoundingClientRect()
  if (rect && (rect.height > 0 || rect.top !== 0 || rect.bottom !== 0)) return rect
  return container.getBoundingClientRect()
}

function sameIndicator(a: DropIndicator | null, b: DropIndicator | null) {
  if (a === b) return true
  if (!a || !b || a.kind !== b.kind || a.scope !== b.scope || a.key !== b.key) return false
  if (a.kind === 'nest' && b.kind === 'nest') return a.targetId === b.targetId
  if (a.kind === 'line' && b.kind === 'line') return a.parentId === b.parentId && a.index === b.index
  return false
}

export function useEntryDrag(
  onMove: (entry: Entry, target: MoveTarget) => void,
  onSwitchScope: (scope: Scope) => void,
) {
  const surfaceRef = useRef<HTMLDivElement>(null)
  const previewRef = useRef<HTMLDivElement>(null)
  const stopRef = useRef<(() => void) | null>(null)
  const callbacks = useRef({onMove,onSwitchScope})
  const [preview, setPreview] = useState<Preview | null>(null)
  const [indicator, setIndicator] = useState<DropIndicator | null>(null)

  useEffect(() => {
    callbacks.current = {onMove,onSwitchScope}
  }, [onMove,onSwitchScope])
  useEffect(() => () => stopRef.current?.(), [])

  const start: StartEntryDrag = (entry, row, pointer) => {
    const surface = surfaceRef.current
    const scroller = document.scrollingElement
    if (!surface || stopRef.current) return
    cancelTouchClickFallback()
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
    let currentIndicator: DropIndicator | null = null
    const hasChildren = (entry.children?.length ?? 0) > 0
    const isActiveTopLevel = entry.parent_id === null && !['completed', 'cancelled', 'migrated', 'scheduled'].includes(entry.status)
    const canNest = !hasChildren && (entry.parent_id !== null || isActiveTopLevel)
    const hit = () => document.elementFromPoint(pointer.x, pointer.y)?.closest<HTMLElement>(DROP_SELECTOR) ?? null
    const setNextIndicator = (next: DropIndicator | null) => {
      if (sameIndicator(currentIndicator, next)) return
      currentIndicator = next
      setIndicator(next)
    }
    const planDrop = (target: HTMLElement | null): DropPlan => {
      const scope = target?.dataset.dropScope as Scope | undefined
      const key = target?.dataset.dropKey
      if (!target || !scope || !key) return { indicator: null, noOp: true }
      const sameZone = scope === entry.scope && key === entry.scope_key
      if (target.hasAttribute('data-drop-capsule')) {
        if (sameZone) return { indicator: null, noOp: true }
        return { indicator: null, target: { scope, key, parentId: null }, noOp: false }
      }
      const containers = Array.from(target.querySelectorAll<HTMLElement>('.entry-list > .entry-container'))

      if (canNest) {
        for (const container of containers) {
          const parentId = container.dataset.entryId
          if (!parentId || parentId === entry.id) continue
          const subRows = Array.from(container.querySelectorAll<HTMLElement>(':scope > .sub-entries > .swipe-viewport > .sub-entry-row'))
          if (!subRows.length) continue
          const firstBox = subRows[0].getBoundingClientRect()
          const lastBox = subRows[subRows.length - 1].getBoundingClientRect()
          const headerBox = rowRect(container)
          const subTop = firstBox.top
          const subBottom = lastBox.bottom
          const withinSub = subBottom > subTop && pointer.y >= subTop && pointer.y <= subBottom
          const enteringSubFromHeader = headerBox.height > 0
            && pointer.y > headerBox.bottom - headerBox.height * 0.3
            && pointer.y <= subBottom
          if (withinSub || enteringSubFromHeader) {
            let subGap = subRows.length
            for (let j = 0; j < subRows.length; j++) {
              const sb = subRows[j].getBoundingClientRect()
              if (pointer.y < sb.top + sb.height / 2) {
                subGap = j
                break
              }
            }
            if (entry.parent_id === parentId) {
              const currentSubIndex = subRows.findIndex(item => item.dataset.entryId === entry.id)
              if (currentSubIndex === -1) return { indicator: null, noOp: true }
              const targetIndex = subGap > currentSubIndex ? subGap - 1 : subGap
              if (targetIndex === currentSubIndex) return { indicator: null, noOp: true }
              return {
                indicator: { kind: 'line', scope, key, parentId, index: subGap },
                target: { scope, key, parentId, targetIndex },
                noOp: false,
              }
            }
            return {
              indicator: { kind: 'line', scope, key, parentId, index: subGap },
              target: { scope, key, parentId, targetIndex: subGap },
              noOp: false,
            }
          }
        }

        for (const container of containers) {
          const targetId = container.dataset.entryId
          if (!targetId || targetId === entry.id || targetId === entry.parent_id) continue
          const box = rowRect(container)
          if (box.height > 0) {
            const topBand = box.top + box.height * 0.3
            const bottomBand = box.bottom - box.height * 0.3
            if (pointer.y >= topBand && pointer.y <= bottomBand) {
              return {
                indicator: { kind: 'nest', scope, key, targetId },
                target: { scope, key, parentId: targetId },
                noOp: false,
              }
            }
          }
        }
      }

      let gapIndex = containers.length
      for (let i = 0; i < containers.length; i++) {
        const box = rowRect(containers[i])
        const subRows = containers[i].querySelectorAll<HTMLElement>(':scope > .sub-entries > .swipe-viewport > .sub-entry-row')
        let midpoint = box.top + box.height / 2
        if (!canNest && subRows.length > 0) {
          const lastSub = subRows[subRows.length - 1].getBoundingClientRect()
          if (lastSub.bottom > box.top) midpoint = (box.top + lastSub.bottom) / 2
        }
        if (pointer.y < midpoint) {
          gapIndex = i
          break
        }
      }
      if (entry.parent_id === null && sameZone) {
        if (!isActiveTopLevel) return { indicator: null, noOp: true }
        const currentIndex = containers.findIndex(item => item.dataset.entryId === entry.id)
        if (currentIndex === -1) return { indicator: null, noOp: true }
        const targetIndex = gapIndex > currentIndex ? gapIndex - 1 : gapIndex
        if (targetIndex === currentIndex) return { indicator: null, noOp: true }
        return {
          indicator: { kind: 'line', scope, key, parentId: null, index: gapIndex },
          target: { scope, key, parentId: null, targetIndex },
          noOp: false,
        }
      }
      if ((entry.parent_id !== null || isActiveTopLevel) && containers.length > 0) {
        return {
          indicator: { kind: 'line', scope, key, parentId: null, index: gapIndex },
          target: { scope, key, parentId: null, targetIndex: gapIndex },
          noOp: false,
        }
      }
      return { indicator: null, target: { scope, key, parentId: null }, noOp: false }
    }
    const highlight = (next: HTMLElement | null) => {
      if (next !== zone) {
        window.clearTimeout(hoverTimer)
        zone?.classList.remove('drop-hover')
        zone = next
        const scope = next?.dataset.dropScope as Scope | undefined
        const key = next?.dataset.dropKey
        const isCapsule = !!next?.hasAttribute('data-drop-capsule')
        const sameZone = !!scope && !!key && scope === entry.scope && key === entry.scope_key
        if (next && (isCapsule || !sameZone)) next.classList.add('drop-hover')
        if (next && scope && isCapsule && next.getAttribute('aria-current') !== 'true') {
          const capsule = next
          hoverTimer = window.setTimeout(() => {
            if (hit() !== capsule || !capsule.isConnected) return
            if (scroller) scroller.scrollTop = 0
            callbacks.current.onSwitchScope(scope)
          }, CAPSULE_HOVER_MS)
        }
      }
      setNextIndicator(planDrop(next).indicator)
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
      const plan = planDrop(hit())
      stop()
      if (!plan.noOp && plan.target) {
        callbacks.current.onMove(entry, plan.target)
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

  const cancelDrag = useCallback(() => {
    if (!stopRef.current) return false
    stopRef.current()
    return true
  }, [])

  return {start, cancel: cancelDrag, preview, previewRef, surfaceRef, indicator}
}
