import { Mark } from './JournalUI'
import { ChevronDown, FileText, RotateCcw } from 'lucide-react'
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, ReactNode, TouchEvent as ReactTouchEvent } from 'react'
import { formatScopeTarget, scopeYear } from './lib/date'
import { useI18n } from './lib/i18n'
import type { Entry } from './lib/types'
import type { DropIndicator, StartEntryDrag } from './useEntryDrag'
import { cancelTouchClickFallback } from './touchClickFallback'
import { clearPendingFlip, flushFlip, MOTION, prefersReducedMotion, scheduleFlip } from './motion'

export type ExternalExitKind = 'move-future' | 'move-past'
export interface ExternalMoveExit {
  kind: ExternalExitKind
  snapshot: Entry
  sourceListKey?: string
  readyToClear?: boolean
}

type Actions = {
  onOpen: (entry: Entry) => void
  onStatus: (entry: Entry, status: string) => void | Promise<boolean | void>
  onDelete: (entry: Entry) => void | Promise<boolean | void>
  onMigrate?: (entry: Entry) => void
  canMigrate?: (entry: Entry) => boolean
  onDragStart: StartEntryDrag
  draggedEntryId: string | undefined
  openSwipe: string | null
  setOpenSwipe: (id: string | null) => void
  dropIndicator?: DropIndicator | null
  expandedIds?: ReadonlySet<string>
  onToggleExpand?: (id: string) => void
  listKey?: string
  exitingMoves?: Readonly<Record<string, ExternalMoveExit>>
  archiveMode?: 'bar' | 'month-inline'
  monthArchivedExpanded?: boolean
  onToggleMonthArchived?: () => void
}

const LEFT_ACTION_WIDTH = 96
const RIGHT_ACTION_WIDTH = 96
const RIGHT_SINGLE_ACTION_WIDTH = 48
const FULL_SWIPE_MIN_PX = 160
const FULL_SWIPE_RESET_MS = 220

export const TASK_CHECK_HOLD_MS = MOTION.CHECK_HOLD_MS
export const TASK_CANCEL_HOLD_MS = MOTION.CHECK_HOLD_MS
export const RESTORE_HOLD_MS = MOTION.RESTORE_HOLD_MS
export const ENTRY_DISSOLVE_MS = MOTION.DISSOLVE_MS
export const ENTRY_DELETE_MS = MOTION.DISSOLVE_MS
export const ENTRY_ENTER_MS = MOTION.ENTER_MS
export const RESTORE_ENTER_MS = MOTION.RESTORE_ENTER_MS
export const RESTORE_ENTER_DELAY_MS = MOTION.RESTORE_ENTER_DELAY_MS
export const FOLD_DIGIT_MS = MOTION.FOLD_DIGIT_MS
export const FOLD_GLOW_MS = MOTION.FOLD_GLOW_MS
export const FLIP_MS = MOTION.FLIP_MS

type ArchiveBucket = 'completed' | 'cancelled' | 'moved'
type LocalExitKind =
  | 'checking'
  | 'dissolving'
  | 'cancel-hold'
  | 'cancelling'
  | 'deleting'
  | 'restore-hold'
  | 'restore-dissolve'
  | 'swipe-fling-right'
type RowMotionState = LocalExitKind | ExternalExitKind

interface LocalExitEntry {
  kind: LocalExitKind
  sourceBucket?: ArchiveBucket
  snapshot: Entry
  originalIndex: number
  timer1?: number
  timer2?: number
  animDone: boolean
  requestSettled: boolean
}

interface LocalExitView {
  kind: LocalExitKind
  sourceBucket?: ArchiveBucket
  snapshot: Entry
  originalIndex: number
}

interface FoldDigitRoll {
  prev: number
  dir: 'up' | 'down'
  seq: number
}

const isForwardedEntry = (entry: Entry) => entry.status === 'migrated' || entry.status === 'scheduled'
const hasActiveForwardedTarget = (entry: Entry) =>
  isForwardedEntry(entry) && !!entry.forwarded_to && entry.forwarded_to.status !== 'deleted'
const isArchivedStatus = (status: string) =>
  status === 'completed' || status === 'cancelled' || status === 'migrated' || status === 'scheduled'

const ARCHIVE_BUCKETS: readonly ArchiveBucket[] = ['completed', 'moved', 'cancelled']

function mergeFrozenExits(
  baseList: Entry[],
  frozenItems: Array<{ id: string; snapshot: Entry; originalIndex: number }>,
): Entry[] {
  if (frozenItems.length === 0) return baseList
  const frozenById = new Map(frozenItems.map(item => [item.id, item]))
  const presentIds = new Set<string>()
  const replaced = baseList.map(item => {
    const frozen = frozenById.get(item.id)
    if (frozen) {
      presentIds.add(item.id)
      return frozen.snapshot
    }
    return item
  })
  const missing = frozenItems
    .filter(item => !presentIds.has(item.id))
    .sort((a, b) => a.originalIndex - b.originalIndex)
  if (missing.length === 0) return replaced
  const result = [...replaced]
  for (const item of missing) {
    const idx = Math.max(0, Math.min(item.originalIndex, result.length))
    result.splice(idx, 0, item.snapshot)
  }
  return result
}

export function EntryList({
  entries,
  listKey = 'default',
  exitingMoves,
  archiveMode = 'bar',
  monthArchivedExpanded,
  onToggleMonthArchived,
  ...actions
}: { entries: Entry[] } & Actions) {
  const { t } = useI18n()
  const archiveLabels: Record<ArchiveBucket, string> = {
    completed: t.archiveCompleted,
    moved: t.archiveMoved,
    cancelled: t.archiveCancelled,
  }
  const listRef = useRef<HTMLDivElement>(null)
  const [localExits, setLocalExits] = useState<Record<string, LocalExitView>>({})
  const localExitsRef = useRef<Map<string, LocalExitEntry>>(new Map())
  const [enteringIds, setEnteringIds] = useState<Record<string, true>>({})
  const [relayEnteringActiveIds, setRelayEnteringActiveIds] = useState<Record<string, true>>({})
  const [relayEnteringFoldIds, setRelayEnteringFoldIds] = useState<Record<string, true>>({})
  const [restoredOrder, setRestoredOrder] = useState<string[]>([])
  const [foldHighlight, setFoldHighlight] = useState<Partial<Record<ArchiveBucket, number>>>({})
  const [foldAppearing, setFoldAppearing] = useState<Partial<Record<ArchiveBucket, true>>>({})
  const [foldDigitRoll, setFoldDigitRoll] = useState<Partial<Record<ArchiveBucket, FoldDigitRoll>>>({})
  const [openBucket, setOpenBucket] = useState<ArchiveBucket | null>(null)
  const [archiveEnterDir, setArchiveEnterDir] = useState<'left' | 'right' | null>(null)
  const [underlineStyle, setUnderlineStyle] = useState<{ left: number; width: number; visible: boolean; animate: boolean }>({ left: 0, width: 0, visible: false, animate: false })
  const [localMonthExpanded, setLocalMonthExpanded] = useState(false)

  const enterTimersRef = useRef<Map<string, number>>(new Map())
  const relayActiveTimersRef = useRef<Map<string, number>>(new Map())
  const relayFoldTimersRef = useRef<Map<string, number>>(new Map())
  const foldGlowTimersRef = useRef<Partial<Record<ArchiveBucket, number>>>({})
  const foldAppearTimersRef = useRef<Partial<Record<ArchiveBucket, number>>>({})
  const foldDigitTimersRef = useRef<Partial<Record<ArchiveBucket, number>>>({})
  const archiveBarRef = useRef<HTMLDivElement>(null)
  const archiveViewportRef = useRef<HTMLDivElement>(null)
  const archiveHeightTimerRef = useRef<number | undefined>(undefined)
  const archiveLastHeightRef = useRef<number>(0)
  const archiveTabRefs = useRef<Partial<Record<ArchiveBucket, HTMLButtonElement | null>>>({})
  const openBucketRef = useRef<ArchiveBucket | null>(null)
  openBucketRef.current = openBucket
  const rollSeqRef = useRef(0)

  const isMonthExpanded = onToggleMonthArchived ? !!monthArchivedExpanded : localMonthExpanded
  const toggleMonthExpanded = () => {
    scheduleFlip(listRef.current)
    if (onToggleMonthArchived) onToggleMonthArchived()
    else setLocalMonthExpanded(prev => !prev)
  }

  const prevListKeyRef = useRef<string>(listKey)
  const prevActiveIdsRef = useRef<Set<string> | null>(null)
  const prevBucketIdsRef = useRef<Record<ArchiveBucket, Set<string>> | null>(null)
  const prevBucketCountsRef = useRef<Record<ArchiveBucket, number> | null>(null)
  const exitingMoveIndexRef = useRef<Map<string, number>>(new Map())

  const clearExitTimers = (state: LocalExitEntry) => {
    window.clearTimeout(state.timer1)
    window.clearTimeout(state.timer2)
  }

  const removeLocalExit = (id: string, withFlip = true) => {
    const existing = localExitsRef.current.get(id)
    if (!existing) return
    clearExitTimers(existing)
    if (withFlip) scheduleFlip(listRef.current)
    localExitsRef.current.delete(id)
    setLocalExits(prev => {
      if (!(id in prev)) return prev
      const next = { ...prev }
      delete next[id]
      return next
    })
  }

  const triggerRelayEnterActive = (id: string) => {
    prevActiveIdsRef.current?.add(id)
    setRestoredOrder(prev => [...prev.filter(item => item !== id), id])
    if (prefersReducedMotion()) return
    setRelayEnteringActiveIds(prev => ({ ...prev, [id]: true }))
    window.clearTimeout(relayActiveTimersRef.current.get(id))
    const timer = window.setTimeout(() => {
      relayActiveTimersRef.current.delete(id)
      setRelayEnteringActiveIds(prev => {
        if (!(id in prev)) return prev
        const next = { ...prev }
        delete next[id]
        return next
      })
    }, RESTORE_ENTER_DELAY_MS + RESTORE_ENTER_MS)
    relayActiveTimersRef.current.set(id, timer)
  }

  const finishRestoreExit = (id: string) => {
    removeLocalExit(id, true)
    triggerRelayEnterActive(id)
  }

  const clearAllTimers = () => {
    for (const state of localExitsRef.current.values()) clearExitTimers(state)
    localExitsRef.current.clear()
    for (const timer of enterTimersRef.current.values()) window.clearTimeout(timer)
    enterTimersRef.current.clear()
    for (const timer of relayActiveTimersRef.current.values()) window.clearTimeout(timer)
    relayActiveTimersRef.current.clear()
    for (const timer of relayFoldTimersRef.current.values()) window.clearTimeout(timer)
    relayFoldTimersRef.current.clear()
    for (const bucket of ARCHIVE_BUCKETS) {
      window.clearTimeout(foldGlowTimersRef.current[bucket])
      window.clearTimeout(foldAppearTimersRef.current[bucket])
      window.clearTimeout(foldDigitTimersRef.current[bucket])
    }
    window.clearTimeout(archiveHeightTimerRef.current)
    archiveHeightTimerRef.current = undefined
    foldGlowTimersRef.current = {}
    foldAppearTimersRef.current = {}
    foldDigitTimersRef.current = {}
  }

  useEffect(() => () => clearAllTimers(), [])

  // Reset local exit/enter/fold state when switching date/scope listKey
  useEffect(() => {
    if (prevListKeyRef.current !== listKey) {
      clearAllTimers()
      clearPendingFlip()
      setLocalExits({})
      setEnteringIds({})
      setRelayEnteringActiveIds({})
      setRelayEnteringFoldIds({})
      setRestoredOrder([])
      setFoldHighlight({})
      setFoldAppearing({})
      setFoldDigitRoll({})
      setOpenBucket(null)
      setArchiveEnterDir(null)
      setLocalMonthExpanded(false)
      openBucketRef.current = null
      archiveLastHeightRef.current = 0
      const viewportEl = archiveViewportRef.current
      if (viewportEl) {
        viewportEl.style.transition = ''
        viewportEl.style.height = ''
        viewportEl.style.overflow = ''
      }
      exitingMoveIndexRef.current.clear()
      prevListKeyRef.current = listKey
      prevActiveIdsRef.current = null
      prevBucketIdsRef.current = null
      prevBucketCountsRef.current = null
    }
  }, [listKey])

  // Clean up local exits once both animation and request settle
  useEffect(() => {
    if (localExitsRef.current.size === 0) return
    const entryMap = new Map(entries.map(item => [item.id, item]))
    for (const [id, state] of [...localExitsRef.current.entries()]) {
      const current = entryMap.get(id)
      if (state.kind === 'deleting') {
        if (state.animDone && (!current || state.requestSettled)) {
          removeLocalExit(id, true)
        }
      } else if (state.sourceBucket) {
        if (!current) {
          removeLocalExit(id, true)
        } else if (state.animDone && (current.status === 'open' || state.requestSettled)) {
          finishRestoreExit(id)
        }
      } else if (!current) {
        if (state.animDone) removeLocalExit(id, true)
      } else if (state.animDone && (current.status !== 'open' || state.requestSettled)) {
        removeLocalExit(id, true)
      }
    }
  }, [entries])

  // Strictly scope external move exits to THIS EntryList instance (prevents ghost clones across Week/Month/Year buckets)
  const scopedExitingMoves: Record<string, ExternalMoveExit> = {}
  if (exitingMoves) {
    for (const [id, info] of Object.entries(exitingMoves)) {
      const matchesListKey = info.sourceListKey
        ? info.sourceListKey === listKey
        : (
          exitingMoveIndexRef.current.has(id)
          || entries.some(item => item.id === id)
          || !!prevActiveIdsRef.current?.has(id)
        )
      if (matchesListKey) {
        scopedExitingMoves[id] = info
      }
    }
  }
  const hasScopedExitingMoves = Object.keys(scopedExitingMoves).length > 0

  // Build derived lists with frozen snapshots at exact original indices (zero flicker during LAN responses)
  const isHeldInActive = (id: string) =>
    (id in localExits && !localExits[id].sourceBucket) || id in scopedExitingMoves
  const isHeldInArchive = (id: string, bucket: ArchiveBucket) => localExits[id]?.sourceBucket === bucket

  const activeFromEntries = entries.filter(entry =>
    (!isArchivedStatus(entry.status) && !localExits[entry.id]?.sourceBucket)
    || isHeldInActive(entry.id),
  )
  const orderedActive = restoredOrder.length > 0
    ? [
      ...activeFromEntries.filter(item => !restoredOrder.includes(item.id)),
      ...restoredOrder
        .map(id => activeFromEntries.find(item => item.id === id))
        .filter((item): item is Entry => !!item),
    ]
    : activeFromEntries

  // Record original index of active rows before move exits so external move exits never jump
  const activeFrozen: Array<{ id: string; snapshot: Entry; originalIndex: number }> = []
  for (const [id, info] of Object.entries(localExits)) {
    if (!info.sourceBucket) {
      activeFrozen.push({ id, snapshot: info.snapshot, originalIndex: info.originalIndex })
    }
  }
  if (hasScopedExitingMoves) {
    for (const [id, info] of Object.entries(scopedExitingMoves)) {
      if (!(id in localExits)) {
        let origIdx = exitingMoveIndexRef.current.get(id)
        if (origIdx === undefined) {
          origIdx = orderedActive.findIndex(item => item.id === id)
          if (origIdx < 0) origIdx = orderedActive.length
          exitingMoveIndexRef.current.set(id, origIdx)
        }
        activeFrozen.push({ id, snapshot: info.snapshot, originalIndex: origIdx })
      }
    }
  }
  for (const id of [...exitingMoveIndexRef.current.keys()]) {
    if (!(id in scopedExitingMoves)) exitingMoveIndexRef.current.delete(id)
  }

  const active = mergeFrozenExits(orderedActive, activeFrozen)

  const buildArchiveBucket = (bucket: ArchiveBucket, predicate: (entry: Entry) => boolean): Entry[] => {
    const base = entries.filter(entry =>
      (predicate(entry) && !isHeldInActive(entry.id) && !localExits[entry.id]?.sourceBucket)
      || isHeldInArchive(entry.id, bucket),
    )
    const frozen: Array<{ id: string; snapshot: Entry; originalIndex: number }> = []
    for (const [id, info] of Object.entries(localExits)) {
      if (info.sourceBucket === bucket) {
        frozen.push({ id, snapshot: info.snapshot, originalIndex: info.originalIndex })
      }
    }
    return mergeFrozenExits(base, frozen)
  }

  const completed = buildArchiveBucket('completed', entry => entry.status === 'completed')
  const cancelled = buildArchiveBucket('cancelled', entry => entry.status === 'cancelled')
  const moved = buildArchiveBucket('moved', isForwardedEntry)

  // Flush any scheduled GPU FLIP reflow synchronously right after React commits DOM changes
  useLayoutEffect(() => {
    flushFlip()
  }, [active, completed, cancelled, moved, localExits, exitingMoves, openBucket, isMonthExpanded])

  // Position sliding warm-gold underline beneath the active archive tab
  const activeOpenBucketForBar = openBucket && (
    (openBucket === 'moved' && moved.length > 0)
    || (openBucket === 'completed' && completed.length > 0)
    || (openBucket === 'cancelled' && cancelled.length > 0)
  ) ? openBucket : null

  useLayoutEffect(() => {
    const syncUnderline = () => {
      if (!activeOpenBucketForBar) {
        setUnderlineStyle(prev => (prev.visible || prev.animate ? { ...prev, visible: false, animate: false } : prev))
        return
      }
      const tabEl = archiveTabRefs.current[activeOpenBucketForBar]
      if (!tabEl) return
      const nextLeft = tabEl.offsetLeft
      const nextWidth = tabEl.offsetWidth
      setUnderlineStyle(prev => {
        const nextAnimate = prev.visible
        if (prev.visible && prev.left === nextLeft && prev.width === nextWidth && prev.animate === nextAnimate) {
          return prev
        }
        return { left: nextLeft, width: nextWidth, visible: true, animate: nextAnimate }
      })
    }
    syncUnderline()
    const barEl = archiveBarRef.current
    if (!barEl || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(syncUnderline)
    ro.observe(barEl)
    return () => ro.disconnect()
  }, [activeOpenBucketForBar, moved.length, completed.length, cancelled.length])

  const activeOpenBucketCount = activeOpenBucketForBar
    ? (activeOpenBucketForBar === 'moved' ? moved.length : activeOpenBucketForBar === 'completed' ? completed.length : cancelled.length)
    : 0

  // Smooth height transition for archive slot outer viewport (eliminates hard jumps on tab switch / collapse / undo move)
  useLayoutEffect(() => {
    const el = archiveViewportRef.current
    if (!el) return
    window.clearTimeout(archiveHeightTimerRef.current)
    archiveHeightTimerRef.current = undefined

    if (prefersReducedMotion()) {
      el.style.transition = ''
      el.style.overflow = ''
      el.style.height = activeOpenBucketForBar ? '' : '0px'
      archiveLastHeightRef.current = activeOpenBucketForBar ? el.scrollHeight : 0
      return
    }

    const measuredFrom = el.getBoundingClientRect().height
    const fromHeight = measuredFrom > 0 ? measuredFrom : archiveLastHeightRef.current

    el.style.transition = 'none'
    el.style.height = activeOpenBucketForBar ? 'auto' : '0px'
    const toHeight = activeOpenBucketForBar ? el.scrollHeight : 0

    if (Math.abs(fromHeight - toHeight) < 1) {
      el.style.transition = ''
      el.style.overflow = ''
      el.style.height = activeOpenBucketForBar ? '' : '0px'
      archiveLastHeightRef.current = toHeight
      return
    }

    el.style.overflow = 'hidden'
    el.style.height = `${fromHeight}px`
    // Force layout flush so the transition starts cleanly from the live pixel height
    void el.offsetHeight
    el.style.transition = 'height 220ms var(--ease-spring)'
    el.style.height = `${toHeight}px`
    archiveLastHeightRef.current = toHeight

    archiveHeightTimerRef.current = window.setTimeout(() => {
      archiveHeightTimerRef.current = undefined
      if (!archiveViewportRef.current) return
      archiveViewportRef.current.style.transition = ''
      archiveViewportRef.current.style.overflow = ''
      archiveViewportRef.current.style.height = activeOpenBucketForBar ? '' : '0px'
    }, 230)
  }, [activeOpenBucketForBar, activeOpenBucketCount, listKey])

  // Detect newly added active entries (new entry created or returned via Undo Move) before paint for smooth enter animation
  useLayoutEffect(() => {
    const currentActiveIds = new Set(
      entries
        .filter(entry =>
          !isArchivedStatus(entry.status)
          && !localExitsRef.current.get(entry.id)?.sourceBucket,
        )
        .map(entry => entry.id),
    )
    if (prevActiveIdsRef.current === null) {
      prevActiveIdsRef.current = currentActiveIds
      return
    }
    if (!prefersReducedMotion()) {
      const added: string[] = []
      const returnedFromArchive: string[] = []
      const prevBuckets = prevBucketIdsRef.current
      for (const id of currentActiveIds) {
        if (
          !prevActiveIdsRef.current.has(id)
          && !localExitsRef.current.has(id)
          && !(exitingMoves && id in exitingMoves)
          && !relayActiveTimersRef.current.has(id)
        ) {
          const wasArchived = !!prevBuckets && (
            prevBuckets.moved.has(id)
            || prevBuckets.completed.has(id)
            || prevBuckets.cancelled.has(id)
          )
          if (wasArchived) returnedFromArchive.push(id)
          else added.push(id)
        }
      }
      if (returnedFromArchive.length > 0) {
        for (const id of returnedFromArchive) {
          triggerRelayEnterActive(id)
        }
      }
      if (added.length > 0) {
        setEnteringIds(prev => {
          const next = { ...prev }
          for (const id of added) next[id] = true
          return next
        })
        for (const id of added) {
          window.clearTimeout(enterTimersRef.current.get(id))
          const timer = window.setTimeout(() => {
            enterTimersRef.current.delete(id)
            setEnteringIds(prev => {
              if (!(id in prev)) return prev
              const next = { ...prev }
              delete next[id]
              return next
            })
          }, ENTRY_ENTER_MS)
          enterTimersRef.current.set(id, timer)
        }
      }
    }
    prevActiveIdsRef.current = currentActiveIds
  }, [entries, exitingMoves])

  // Restrained fold feedback: warm-gold glow (480ms), digit roll (+1/-1, 240ms), first-appear reveal,
  // symmetric settle when manually expanded, and synchronous collapse reset when count drops to 0.
  useLayoutEffect(() => {
    const bucketLists: Record<ArchiveBucket, Entry[]> = { completed, cancelled, moved }
    const currentIds: Record<ArchiveBucket, Set<string>> = {
      completed: new Set(completed.map(item => item.id)),
      cancelled: new Set(cancelled.map(item => item.id)),
      moved: new Set(moved.map(item => item.id)),
    }
    const currentCounts: Record<ArchiveBucket, number> = {
      completed: completed.length,
      cancelled: cancelled.length,
      moved: moved.length,
    }

    if (prevBucketCountsRef.current === null || prevBucketIdsRef.current === null) {
      prevBucketCountsRef.current = currentCounts
      prevBucketIdsRef.current = currentIds
      return
    }

    const prevCounts = prevBucketCountsRef.current
    const prevIds = prevBucketIdsRef.current

    for (const bucket of ARCHIVE_BUCKETS) {
      const prevCount = prevCounts[bucket]
      const nextCount = currentCounts[bucket]

      // When the last item in a bucket is restored/removed (count drops to 0), close if open
      if (nextCount === 0 && prevCount > 0) {
        if (openBucketRef.current === bucket) {
          openBucketRef.current = null
          setOpenBucket(null)
          setArchiveEnterDir(null)
        }
        continue
      }

      if (nextCount > prevCount) {
        if (!prefersReducedMotion()) {
          // Smooth reveal when fold first appears (0 -> 1+)
          if (prevCount === 0) {
            setFoldAppearing(prev => ({ ...prev, [bucket]: true }))
            window.clearTimeout(foldAppearTimersRef.current[bucket])
            foldAppearTimersRef.current[bucket] = window.setTimeout(() => {
              delete foldAppearTimersRef.current[bucket]
              setFoldAppearing(prev => {
                if (!prev[bucket]) return prev
                const next = { ...prev }
                delete next[bucket]
                return next
              })
            }, ENTRY_ENTER_MS)
          }

          // Warm-gold highlight on fold summary (480ms)
          const glowSeq = ++rollSeqRef.current
          setFoldHighlight(prev => ({ ...prev, [bucket]: glowSeq }))
          window.clearTimeout(foldGlowTimersRef.current[bucket])
          foldGlowTimersRef.current[bucket] = window.setTimeout(() => {
            delete foldGlowTimersRef.current[bucket]
            setFoldHighlight(prev => {
              if (prev[bucket] !== glowSeq) return prev
              const next = { ...prev }
              delete next[bucket]
              return next
            })
          }, FOLD_GLOW_MS)

          // Digit roll-up (+1) in clipped slot (240ms)
          if (prevCount > 0) {
            const digitSeq = ++rollSeqRef.current
            setFoldDigitRoll(prev => ({ ...prev, [bucket]: { prev: prevCount, dir: 'up', seq: digitSeq } }))
            window.clearTimeout(foldDigitTimersRef.current[bucket])
            foldDigitTimersRef.current[bucket] = window.setTimeout(() => {
              delete foldDigitTimersRef.current[bucket]
              setFoldDigitRoll(prev => {
                if (prev[bucket]?.seq !== digitSeq) return prev
                const next = { ...prev }
                delete next[bucket]
                return next
              })
            }, FOLD_DIGIT_MS)
          }

          // If user already manually expanded this bucket, settle newly landed entries with symmetric -14px -> 0
          const isManuallyOpen = openBucketRef.current === bucket
          if (isManuallyOpen) {
            const newlyLanded = bucketLists[bucket]
              .filter(item => !prevIds[bucket].has(item.id) && !localExitsRef.current.has(item.id))
              .map(item => item.id)
            if (newlyLanded.length > 0) {
              setRelayEnteringFoldIds(prev => {
                const next = { ...prev }
                for (const id of newlyLanded) next[id] = true
                return next
              })
              for (const id of newlyLanded) {
                window.clearTimeout(relayFoldTimersRef.current.get(id))
                const timer = window.setTimeout(() => {
                  relayFoldTimersRef.current.delete(id)
                  setRelayEnteringFoldIds(prev => {
                    if (!(id in prev)) return prev
                    const next = { ...prev }
                    delete next[id]
                    return next
                  })
                }, ENTRY_ENTER_MS)
                relayFoldTimersRef.current.set(id, timer)
              }
            }
          }
        }
      } else if (nextCount < prevCount && nextCount > 0) {
        if (!prefersReducedMotion()) {
          // Digit roll-down (-1) in clipped slot (240ms)
          const digitSeq = ++rollSeqRef.current
          setFoldDigitRoll(prev => ({ ...prev, [bucket]: { prev: prevCount, dir: 'down', seq: digitSeq } }))
          window.clearTimeout(foldDigitTimersRef.current[bucket])
          foldDigitTimersRef.current[bucket] = window.setTimeout(() => {
            delete foldDigitTimersRef.current[bucket]
            setFoldDigitRoll(prev => {
              if (prev[bucket]?.seq !== digitSeq) return prev
              const next = { ...prev }
              delete next[bucket]
              return next
            })
          }, FOLD_DIGIT_MS)
        }
      }
    }

    prevBucketCountsRef.current = currentCounts
    prevBucketIdsRef.current = currentIds
  }, [completed, cancelled, moved])

  const findOriginalIndex = (id: string, sourceBucket?: ArchiveBucket): number => {
    const list =
      sourceBucket === 'completed'
        ? completed
        : sourceBucket === 'cancelled'
          ? cancelled
          : sourceBucket === 'moved'
            ? moved
            : active
    const idx = list.findIndex(item => item.id === id)
    return idx >= 0 ? idx : list.length
  }

  const startLocalExit = (
    entry: Entry,
    kind: 'checking' | 'cancel-hold' | 'deleting' | 'restore-hold' | 'swipe-fling-right',
    invoke: () => void | Promise<boolean | void>,
    sourceBucket?: ArchiveBucket,
  ) => {
    if (localExitsRef.current.has(entry.id)) return
    const originalIndex = findOriginalIndex(entry.id, sourceBucket)
    const snapshot: Entry = { ...entry }
    const state: LocalExitEntry = {
      kind,
      sourceBucket,
      snapshot,
      originalIndex,
      animDone: false,
      requestSettled: false,
    }
    localExitsRef.current.set(entry.id, state)
    setLocalExits(prev => ({
      ...prev,
      [entry.id]: { kind, sourceBucket, snapshot, originalIndex },
    }))

    const onAnimDone = () => {
      const current = localExitsRef.current.get(entry.id)
      if (current !== state) return
      current.animDone = true
      if (current.requestSettled) {
        if (current.sourceBucket) finishRestoreExit(entry.id)
        else removeLocalExit(entry.id, true)
      }
    }

    if (kind === 'checking') {
      state.timer1 = window.setTimeout(() => {
        const current = localExitsRef.current.get(entry.id)
        if (current !== state) return
        current.kind = 'dissolving'
        setLocalExits(prev => (
          prev[entry.id]?.kind === 'checking'
            ? { ...prev, [entry.id]: { ...prev[entry.id], kind: 'dissolving' } }
            : prev
        ))
      }, TASK_CHECK_HOLD_MS)
      state.timer2 = window.setTimeout(onAnimDone, TASK_CHECK_HOLD_MS + ENTRY_DISSOLVE_MS)
    } else if (kind === 'cancel-hold') {
      state.timer1 = window.setTimeout(() => {
        const current = localExitsRef.current.get(entry.id)
        if (current !== state) return
        current.kind = 'cancelling'
        setLocalExits(prev => (
          prev[entry.id]?.kind === 'cancel-hold'
            ? { ...prev, [entry.id]: { ...prev[entry.id], kind: 'cancelling' } }
            : prev
        ))
      }, TASK_CANCEL_HOLD_MS)
      state.timer2 = window.setTimeout(onAnimDone, TASK_CANCEL_HOLD_MS + ENTRY_DISSOLVE_MS)
    } else if (kind === 'restore-hold') {
      // Phase 1: smoothly snap row back to translateX(0) while hiding swipe-actions slot (150ms)
      // Phase 2: in-place gentle dissolve matching Complete/Cancel (scale(0.985), opacity 1 -> 0, 210ms, 0px X)
      state.timer1 = window.setTimeout(() => {
        const current = localExitsRef.current.get(entry.id)
        if (current !== state) return
        current.kind = 'restore-dissolve'
        setLocalExits(prev => (
          prev[entry.id]?.kind === 'restore-hold'
            ? { ...prev, [entry.id]: { ...prev[entry.id], kind: 'restore-dissolve' } }
            : prev
        ))
      }, RESTORE_HOLD_MS)
      state.timer2 = window.setTimeout(onAnimDone, RESTORE_HOLD_MS + ENTRY_DISSOLVE_MS)
    } else {
      // 'deleting', 'swipe-fling-right' -> single 210ms exit phase, then FLIP
      state.timer2 = window.setTimeout(onAnimDone, ENTRY_DISSOLVE_MS)
    }

    const result = invoke()
    if (result && typeof (result as Promise<boolean | void>).then === 'function') {
      void (result as Promise<boolean | void>).then(
        ok => {
          const current = localExitsRef.current.get(entry.id)
          if (current !== state) return
          if (ok === false) {
            removeLocalExit(entry.id, false)
            return
          }
          current.requestSettled = true
          if (current.animDone) {
            if (current.sourceBucket) finishRestoreExit(entry.id)
            else removeLocalExit(entry.id, true)
          }
        },
        () => {
          const current = localExitsRef.current.get(entry.id)
          if (current === state) removeLocalExit(entry.id, false)
        },
      )
    } else {
      state.requestSettled = true
    }
    return result
  }

  const handleStatus: Actions['onStatus'] = (entry, status) => {
    const isTopLevelOpen = entry.parent_id === null && entry.status === 'open'
    if (isTopLevelOpen && entry.type === 'task' && status === 'completed' && !prefersReducedMotion()) {
      return startLocalExit(entry, 'checking', () => actions.onStatus(entry, status))
    }
    if (isTopLevelOpen && status === 'cancelled' && !prefersReducedMotion()) {
      return startLocalExit(entry, 'cancel-hold', () => actions.onStatus(entry, status))
    }
    const isTopLevelArchived =
      entry.parent_id === null
      && status === 'open'
      && isArchivedStatus(entry.status)
    if (isTopLevelArchived) {
      if (prefersReducedMotion()) {
        setRestoredOrder(prev => [...prev.filter(item => item !== entry.id), entry.id])
        return actions.onStatus(entry, status)
      }
      const sourceBucket: ArchiveBucket =
        entry.status === 'completed'
          ? 'completed'
          : entry.status === 'cancelled'
            ? 'cancelled'
            : 'moved'
      return startLocalExit(entry, 'restore-hold', () => actions.onStatus(entry, status), sourceBucket)
    }
    return actions.onStatus(entry, status)
  }

  const handleSwipeFling = (entry: Entry, status: string) => {
    if (prefersReducedMotion()) {
      if (status === 'open') {
        setRestoredOrder(prev => [...prev.filter(item => item !== entry.id), entry.id])
      }
      return actions.onStatus(entry, status)
    }
    const sourceBucket: ArchiveBucket | undefined =
      status === 'open' && isArchivedStatus(entry.status)
        ? (entry.status === 'completed' ? 'completed' : entry.status === 'cancelled' ? 'cancelled' : 'moved')
        : undefined
    return startLocalExit(entry, 'swipe-fling-right', () => actions.onStatus(entry, status), sourceBucket)
  }

  const handleDelete: Actions['onDelete'] = entry => {
    const isTopLevelOpen = entry.parent_id === null && entry.status === 'open'
    if (isTopLevelOpen && !hasActiveForwardedTarget(entry) && !prefersReducedMotion()) {
      return startLocalExit(entry, 'deleting', () => actions.onDelete(entry))
    }
    return actions.onDelete(entry)
  }

  const wrappedActions: Actions & { onSwipeFling: (entry: Entry, status: string) => void } = {
    ...actions,
    onStatus: handleStatus,
    onDelete: handleDelete,
    onSwipeFling: handleSwipeFling,
  }

  const topLineIndex = actions.dropIndicator?.kind === 'line' && actions.dropIndicator.parentId === null ? actions.dropIndicator.index : null

  const bucketLists: Record<ArchiveBucket, Entry[]> = { moved, completed, cancelled }
  const activeOpenBucket = openBucket && bucketLists[openBucket].length > 0 ? openBucket : null
  const totalArchived = moved.length + completed.length + cancelled.length

  if (archiveMode === 'month-inline') {
    const allArchived: Array<{ entry: Entry; bucket: ArchiveBucket }> = [
      ...moved.map(entry => ({ entry, bucket: 'moved' as const })),
      ...completed.map(entry => ({ entry, bucket: 'completed' as const })),
      ...cancelled.map(entry => ({ entry, bucket: 'cancelled' as const })),
    ]
    return (
      <div ref={listRef} className="entry-list-root month-inline-root">
        <div className={`month-inline-row${active.length > 0 ? ' has-active' : ' is-empty-active'}`}>
          <div className="entry-list">
            {active.map((entry, index) => {
              const motionState: RowMotionState | undefined = localExits[entry.id]?.kind ?? scopedExitingMoves[entry.id]?.kind
              const isRestoreEntering = !motionState && !!relayEnteringActiveIds[entry.id]
              return (
                <Fragment key={entry.id}>
                  {topLineIndex === index && <div className="drop-indicator" aria-hidden="true" data-drop-index={index} />}
                  <EntryRow
                    entry={entry}
                    motionState={motionState}
                    isEntering={!motionState && !isRestoreEntering && !!enteringIds[entry.id]}
                    isRestoreEntering={isRestoreEntering}
                    {...wrappedActions}
                  />
                </Fragment>
              )
            })}
            {topLineIndex === active.length && active.length > 0 && <div className="drop-indicator" aria-hidden="true" data-drop-index={active.length} />}
          </div>
          {totalArchived > 0 && (
            <button
              type="button"
              className={`month-archive-summary${isMonthExpanded ? ' is-open' : ''}`}
              aria-expanded={isMonthExpanded}
              aria-label={t.toggleArchivedAria(totalArchived)}
              onClick={event => {
                event.stopPropagation()
                toggleMonthExpanded()
              }}
            >
              {moved.length > 0 && <span className="month-summary-chip" data-summary-bucket="moved">›{moved.length}</span>}
              {completed.length > 0 && <span className="month-summary-chip" data-summary-bucket="completed">✓{completed.length}</span>}
              {cancelled.length > 0 && <span className="month-summary-chip" data-summary-bucket="cancelled">×{cancelled.length}</span>}
            </button>
          )}
        </div>
        {isMonthExpanded && totalArchived > 0 && (
          <div className="month-archive-slot" data-month-archive-slot="true">
            {allArchived.map(({ entry, bucket }) => (
              <EntryRow
                key={entry.id}
                entry={entry}
                archiveBucket={bucket}
                motionState={localExits[entry.id]?.kind}
                isRelayEntering={!localExits[entry.id] && !!relayEnteringFoldIds[entry.id]}
                {...wrappedActions}
              />
            ))}
          </div>
        )}
      </div>
    )
  }

  return (
    <div ref={listRef} className="entry-list-root">
      <div className="entry-list">
        {active.map((entry, index) => {
          const motionState: RowMotionState | undefined = localExits[entry.id]?.kind ?? scopedExitingMoves[entry.id]?.kind
          const isRestoreEntering = !motionState && !!relayEnteringActiveIds[entry.id]
          return (
            <Fragment key={entry.id}>
              {topLineIndex === index && <div className="drop-indicator" aria-hidden="true" data-drop-index={index} />}
              <EntryRow
                entry={entry}
                motionState={motionState}
                isEntering={!motionState && !isRestoreEntering && !!enteringIds[entry.id]}
                isRestoreEntering={isRestoreEntering}
                {...wrappedActions}
              />
            </Fragment>
          )
        })}
        {topLineIndex === active.length && active.length > 0 && <div className="drop-indicator" aria-hidden="true" data-drop-index={active.length} />}
      </div>
      <div className="archive-section" data-archive-bar="true">
        <div ref={archiveBarRef} className="archive-bar" role="tablist" aria-label={t.archivedEntriesAria}>
          {ARCHIVE_BUCKETS.map(bucket => {
            const items = bucketLists[bucket]
            const isEmpty = items.length === 0
            const isOpen = activeOpenBucket === bucket
            const isHighlighted = !!foldHighlight[bucket]
            const isAppearing = !!foldAppearing[bucket]
            const roll = foldDigitRoll[bucket]
            const tabClassName = [
              'archive-tab',
              `archive-tab-${bucket}`,
              isEmpty ? 'is-empty' : '',
              isOpen ? 'is-open' : '',
              isHighlighted ? 'is-highlighted' : '',
              isAppearing ? 'is-fold-appearing' : '',
            ].filter(Boolean).join(' ')
            const countSlotClassName = [
              'fold-count-slot',
              roll ? `is-rolling-${roll.dir}` : '',
            ].filter(Boolean).join(' ')
            return (
              <button
                key={bucket}
                ref={el => { archiveTabRefs.current[bucket] = el }}
                type="button"
                role="tab"
                disabled={isEmpty}
                aria-disabled={isEmpty || undefined}
                aria-selected={isOpen}
                className={tabClassName}
                data-fold-bucket={bucket}
                data-fold-highlighted={isHighlighted ? 'true' : undefined}
                onClick={() => {
                  if (isEmpty) return
                  window.clearTimeout(archiveHeightTimerRef.current)
                  archiveHeightTimerRef.current = undefined
                  const prev = activeOpenBucket
                  if (prev === bucket) {
                    setArchiveEnterDir(null)
                    setOpenBucket(null)
                  } else if (prev === null) {
                    setArchiveEnterDir(null)
                    setOpenBucket(bucket)
                  } else {
                    const prevIdx = ARCHIVE_BUCKETS.indexOf(prev)
                    const nextIdx = ARCHIVE_BUCKETS.indexOf(bucket)
                    setArchiveEnterDir(nextIdx > prevIdx ? 'right' : 'left')
                    setOpenBucket(bucket)
                  }
                }}
              >
                <span className="archive-tab-label">{archiveLabels[bucket]}</span>
                {items.length > 0 && (
                  <span
                    key={roll ? `${roll.seq}` : 'idle'}
                    className={countSlotClassName}
                    data-prev-count={roll ? String(roll.prev) : undefined}
                  >
                    <span className="fold-count-num">{items.length}</span>
                  </span>
                )}
              </button>
            )
          })}
          <span className="archive-sep archive-sep-left" aria-hidden="true" />
          <span className="archive-sep archive-sep-right" aria-hidden="true" />
          <span
            className={`archive-underline${underlineStyle.visible ? ' is-visible' : ''}${underlineStyle.animate ? '' : ' is-instant'}`}
            aria-hidden="true"
            style={{
              width: `${underlineStyle.width}px`,
              transform: `translate3d(${underlineStyle.left}px, 0, 0)`,
            }}
          />
        </div>
        <div
          ref={archiveViewportRef}
          className={`archive-slot-viewport${activeOpenBucket ? '' : ' is-closed'}`}
          data-archive-viewport={activeOpenBucket ?? 'closed'}
        >
          {activeOpenBucket && (
            <div
              key={activeOpenBucket}
              className={`archive-slot view-stage archive-slot-${activeOpenBucket}${archiveEnterDir === 'right' ? ' is-enter-from-right' : archiveEnterDir === 'left' ? ' is-enter-from-left' : ''}`}
              data-archive-slot={activeOpenBucket}
            >
              {bucketLists[activeOpenBucket].map(entry => (
                <EntryRow
                  key={entry.id}
                  entry={entry}
                  archiveBucket={activeOpenBucket}
                  motionState={localExits[entry.id]?.kind}
                  isRelayEntering={!localExits[entry.id] && !!relayEnteringFoldIds[entry.id]}
                  {...wrappedActions}
                />
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

function SwipeableEntryRow({
  entry,
  actions,
  isSubEntry = false,
  parentId,
  trailing,
  motionState,
  archiveBucket,
}: {
  entry: Entry
  actions: Actions & { onSwipeFling?: (entry: Entry, status: string) => void }
  isSubEntry?: boolean
  parentId?: string
  trailing?: ReactNode
  motionState?: RowMotionState
  archiveBucket?: ArchiveBucket
}) {
  const { locale, t } = useI18n()
  const [offset, setOffset] = useState(0)
  const [tracking, setTracking] = useState(false)
  const [fullSwipeLeft, setFullSwipeLeft] = useState(false)
  const fullSwipeLeftRef = useRef(false)
  const [resettingFullLeft, setResettingFullLeft] = useState(false)
  const resettingFullLeftTimerRef = useRef<number | undefined>(undefined)
  const dragging = actions.draggedEntryId === entry.id
  const offsetRef = useRef(0)
  const setPosition = (value: number) => {
    offsetRef.current = value
    setOffset(value)
  }
  const setFullLeft = (armed: boolean) => {
    if (fullSwipeLeftRef.current === armed) return
    fullSwipeLeftRef.current = armed
    setFullSwipeLeft(armed)
  }
  const clearResettingFullLeft = () => {
    window.clearTimeout(resettingFullLeftTimerRef.current)
    resettingFullLeftTimerRef.current = undefined
    setResettingFullLeft(false)
  }
  useEffect(() => {
    if (actions.openSwipe !== entry.id && !tracking) {
      setPosition(0)
      setFullLeft(false)
    }
  }, [actions.openSwipe, entry.id, tracking])
  useEffect(() => {
    if (motionState) clearResettingFullLeft()
  }, [motionState])
  const suppressed = useRef(false)
  const suppressTimer = useRef<number | undefined>(undefined)
  const clearSuppressed = () => {
    window.clearTimeout(suppressTimer.current)
    suppressTimer.current = undefined
    suppressed.current = false
  }
  const suppressTrailingClick = () => {
    suppressed.current = true
    window.clearTimeout(suppressTimer.current)
    suppressTimer.current = window.setTimeout(() => {
      suppressTimer.current = undefined
      suppressed.current = false
    }, 0)
  }
  const cleanup = useRef<(() => void) | null>(null)
  useEffect(() => () => {
    cleanup.current?.()
    window.clearTimeout(suppressTimer.current)
    window.clearTimeout(resettingFullLeftTimerRef.current)
  }, [])

  const forwarded = isForwardedEntry(entry)
  const canFullSwipeRight =
    !isSubEntry
    && entry.parent_id === null
    && !forwarded
    && ((entry.status === 'open' && entry.type === 'task') || entry.status === 'completed' || entry.status === 'cancelled')
  const hasMigrateAction = typeof actions.onMigrate === 'function' && (actions.canMigrate ? actions.canMigrate(entry) : true)
  const canFullSwipeLeft = hasMigrateAction
  const rightActionWidth = hasMigrateAction ? RIGHT_ACTION_WIDTH : RIGHT_SINGLE_ACTION_WIDTH

  const down = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.stopPropagation()
    if (motionState) return
    if ((event.target as HTMLElement).closest('.swipe-actions')) {
      clearSuppressed()
      return
    }
    if ((event.target as HTMLElement).closest('.expand-entry')) {
      clearSuppressed()
      return
    }
    if (event.button !== 0 || event.isPrimary === false || cleanup.current || dragging) return
    clearSuppressed()
    clearResettingFullLeft()
    if (actions.openSwipe !== entry.id) actions.setOpenSwipe(null)
    const startOffset = offsetRef.current
    const row = event.currentTarget
    const rowWidth = row.offsetWidth || 0
    const fullSwipeThreshold = Math.max(FULL_SWIPE_MIN_PX, Math.round(rowWidth * 0.48))
    const maxRightOffset = canFullSwipeRight && startOffset === 0 ? Math.max(fullSwipeThreshold + 48, rowWidth) : LEFT_ACTION_WIDTH
    const maxLeftOffset = canFullSwipeLeft && startOffset === 0 ? Math.max(fullSwipeThreshold + 48, rowWidth) : rightActionWidth
    const { clientX: x, clientY: y, pointerId: id, target } = event
    let swiping = false
    const removeListeners = () => {
      window.clearTimeout(timer)
      document.removeEventListener('pointermove', move)
      document.removeEventListener('pointerup', up)
      document.removeEventListener('pointercancel', cancel)
      window.removeEventListener('blur', onBlur)
      document.removeEventListener('visibilitychange', hidden)
      cleanup.current = null
    }
    const move = (e: PointerEvent) => {
      if (e.pointerId !== id) return
      const dx = e.clientX - x
      const dy = e.clientY - y
      if (Math.hypot(dx, dy) > 8) window.clearTimeout(timer)
      if (swiping || (Math.abs(dx) > 8 && Math.abs(dx) > Math.abs(dy) * 1.3)) {
        if (e.cancelable) e.preventDefault()
        swiping = true
        cancelTouchClickFallback()
        setTracking(true)
        const nextPos = Math.max(-maxLeftOffset, Math.min(maxRightOffset, startOffset + dx))
        setPosition(nextPos)
        setFullLeft(startOffset === 0 && canFullSwipeLeft && nextPos <= -fullSwipeThreshold)
      }
    }
    const up = (e: PointerEvent) => {
      if (e.pointerId !== id) return
      if (swiping) {
        suppressTrailingClick()
        if (canFullSwipeRight && startOffset === 0 && offsetRef.current >= fullSwipeThreshold) {
          setFullLeft(false)
          setTracking(false)
          setPosition(0)
          actions.setOpenSwipe(null)
          removeListeners()
          const targetStatus = entry.status === 'open' ? 'completed' : 'open'
          if (actions.onSwipeFling) actions.onSwipeFling(entry, targetStatus)
          else actions.onStatus(entry, targetStatus)
          return
        }
        if (canFullSwipeLeft && startOffset === 0 && offsetRef.current <= -fullSwipeThreshold) {
          cancelTouchClickFallback()
          setFullLeft(false)
          setTracking(false)
          setPosition(0)
          actions.setOpenSwipe(null)
          removeListeners()
          if (!prefersReducedMotion()) {
            window.clearTimeout(resettingFullLeftTimerRef.current)
            setResettingFullLeft(true)
            resettingFullLeftTimerRef.current = window.setTimeout(() => {
              resettingFullLeftTimerRef.current = undefined
              setResettingFullLeft(false)
            }, FULL_SWIPE_RESET_MS)
          }
          actions.onMigrate?.(entry)
          return
        }
        const snapLeftThreshold = Math.min(40, Math.round(rightActionWidth * 0.5))
        const next = offsetRef.current > 40 ? LEFT_ACTION_WIDTH : offsetRef.current < -snapLeftThreshold ? -rightActionWidth : 0
        setFullLeft(false)
        setPosition(next)
        actions.setOpenSwipe(next ? entry.id : null)
      }
      setFullLeft(false)
      setTracking(false)
      removeListeners()
    }
    const interrupt = () => {
      suppressTrailingClick()
      setFullLeft(false)
      setPosition(startOffset)
      setTracking(false)
      removeListeners()
    }
    const onBlur = () => interrupt()
    const cancel = (e: PointerEvent) => { if (e.pointerId === id) interrupt() }
    const hidden = () => { if (document.visibilityState === 'hidden') interrupt() }
    const timer = window.setTimeout(() => {
      removeListeners()
      suppressTrailingClick()
      cancelTouchClickFallback()
      clearResettingFullLeft()
      setFullLeft(false)
      actions.onDragStart(entry, row, { id, x, y, target })
      setPosition(0)
      setTracking(false)
      actions.setOpenSwipe(null)
    }, 240)
    document.addEventListener('pointermove', move, { passive: false })
    document.addEventListener('pointerup', up)
    document.addEventListener('pointercancel', cancel)
    window.addEventListener('blur', onBlur)
    document.addEventListener('visibilitychange', hidden)
    cleanup.current = removeListeners
  }
  const guarded = (fn: () => void) => {
    if (offsetRef.current) {
      setPosition(0)
      actions.setOpenSwipe(null)
      return
    }
    fn()
  }
  const act = (event: ReactMouseEvent<HTMLButtonElement>, fn: () => void) => {
    event.stopPropagation()
    if (event.currentTarget.disabled || event.currentTarget.closest('[inert]')) return
    clearSuppressed()
    setPosition(0)
    actions.setOpenSwipe(null)
    fn()
  }
  const isCompleting = motionState === 'checking' || motionState === 'dissolving'
  const isCancelling = motionState === 'cancel-hold' || motionState === 'cancelling'
  const isCompleted = entry.status === 'completed' || isCompleting
  const isCancelled = entry.status === 'cancelled' || isCancelling
  const target = entry.forwarded_to
  const targetLabel = target ? formatScopeTarget(target.scope, target.scope_key, scopeYear(entry.scope_key), locale) : null
  const forwardedDone = forwarded && target?.status === 'completed'
  const forwardedDeleted = forwarded && target?.status === 'deleted'
  const swipeOpenSide = !tracking && !dragging && offset > 0 ? 'left' : !tracking && !dragging && offset < 0 ? 'right' : undefined
  const stopActionPointer = (event: ReactPointerEvent<HTMLElement>) => {
    event.stopPropagation()
    clearSuppressed()
  }
  const stopActionTouch = (event: ReactTouchEvent<HTMLElement>) => {
    event.stopPropagation()
    clearSuppressed()
  }
  const actionGuard = {
    onPointerDown: stopActionPointer,
    onTouchStart: stopActionTouch,
  }
  const markLabel = forwardedDeleted
    ? t.markTargetDeleted
    : forwarded
      ? t.markMovedForward
      : isSubEntry
        ? (isCompleted ? t.markReopenSub : t.markCompleteSub)
        : (entry.status === 'open' && !isCompleting ? t.markCompleteTask : t.markReopenTask)
  const isArchivedPlain = !isSubEntry && !!archiveBucket
  const rowClassName = [
    'entry-row',
    isSubEntry ? 'sub-entry-row' : '',
    isArchivedPlain ? `is-archived-plain is-archived-${archiveBucket}` : '',
    'gesture-row',
    tracking ? 'tracking' : '',
    isCompleting ? 'is-completing' : '',
    motionState === 'checking' ? 'is-check-pop' : '',
    isCancelling ? 'is-cancelling' : '',
    isSubEntry && isCompleted ? 'is-completed' : '',
    isSubEntry && isCancelled ? 'is-cancelled' : '',
    isSubEntry && forwarded ? 'is-forwarded' : '',
    forwardedDone ? 'is-forwarded-done' : '',
    forwardedDeleted ? 'is-forwarded-deleted' : '',
  ].filter(Boolean).join(' ')
  const displayEntry = isCompleting ? { ...entry, status: 'completed' as const } : entry
  const isLeftFullArmed = tracking && fullSwipeLeft
  return (
    <div
      className={isSubEntry ? 'swipe-viewport sub-entry-viewport' : 'swipe-viewport'}
      data-swipe-side={offset > 0 ? 'left' : offset < 0 ? 'right' : undefined}
      data-swipe-open={swipeOpenSide}
      data-swipe-full={isLeftFullArmed ? 'right' : undefined}
      data-swipe-resetting={resettingFullLeft ? 'right' : undefined}
      data-drag-source={dragging || undefined}
      data-swipe-tracking={tracking || undefined}
      data-motion-active={motionState ? 'true' : undefined}
      onTouchStart={event => event.stopPropagation()}
    >
      <div className="swipe-actions swipe-actions-left" inert={dragging || offset <= 0} {...actionGuard}>
        {isCompleted
          ? <button type="button" className="action-restore" aria-label={t.swipeRestore} {...actionGuard} onClick={event => act(event, () => actions.onStatus(entry, 'open'))}><RotateCcw aria-hidden="true" /></button>
          : <button type="button" className="action-complete" aria-label={t.swipeComplete} disabled={forwarded} {...actionGuard} onClick={event => act(event, () => actions.onStatus(entry, 'completed'))}>✓</button>}
        {isCancelled
          ? <button type="button" className="action-restore" aria-label={t.swipeRestore} {...actionGuard} onClick={event => act(event, () => actions.onStatus(entry, 'open'))}><RotateCcw aria-hidden="true" /></button>
          : <button type="button" className="action-cancel" aria-label={t.swipeCancel} disabled={forwarded} {...actionGuard} onClick={event => act(event, () => actions.onStatus(entry, 'cancelled'))}>⊗</button>}
      </div>
      <div
        className={`swipe-actions swipe-actions-right${!hasMigrateAction ? ' is-single-action' : ''}`}
        inert={dragging || offset >= 0 || isLeftFullArmed || resettingFullLeft}
        {...actionGuard}
      >
        <button type="button" className="action-delete" aria-label={t.swipeDelete} {...actionGuard} onClick={event => act(event, () => actions.onDelete(entry))}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3m3 0-1 13H7L6 7m4 4v5m4-5v5" /></svg>
        </button>
        {hasMigrateAction && (
          <button type="button" className="action-migrate" aria-label={t.swipeMigrate} {...actionGuard} onClick={event => act(event, () => actions.onMigrate?.(entry))}>»</button>
        )}
      </div>
      <div
        className={rowClassName}
        data-entry-id={isSubEntry ? entry.id : undefined}
        data-parent-id={isSubEntry ? parentId : undefined}
        style={{ transform: `translateX(${offset}px)` }}
        onPointerDown={down}
        onContextMenu={event => { if (cleanup.current) event.preventDefault() }}
        onClick={event => { if (event.target === event.currentTarget) guarded(() => {}) }}
        onClickCapture={event => {
          if ((event.target as Element | null)?.closest('.swipe-actions')) {
            clearSuppressed()
            return
          }
          if (suppressed.current && event.detail !== 0) {
            clearSuppressed()
            event.preventDefault()
            event.stopPropagation()
            return
          }
          if (suppressed.current) clearSuppressed()
        }}
      >
        {!isArchivedPlain && (
          <button
            className="entry-mark"
            disabled={forwarded || !!motionState}
            aria-label={markLabel}
            onClick={() => guarded(() => !forwarded && !motionState && entry.type === 'task' && actions.onStatus(entry, entry.status === 'completed' ? 'open' : 'completed'))}
          >
            <Mark entry={displayEntry} />
          </button>
        )}
        <button className="entry-text" disabled={!!motionState} onClick={() => guarded(() => !motionState && actions.onOpen(entry))}>
          <span>{entry.title}</span>
        </button>
        {entry.content_md && (
          <span className="entry-note-icon" aria-hidden="true">
            <FileText size={13} strokeWidth={1.6} />
          </span>
        )}
        {forwarded && (
          isArchivedPlain ? (
            target?.status === 'deleted'
              ? <span className="forwarded-target is-deleted">{t.forwardedDeleted}</span>
              : target?.status === 'completed'
                ? <span className="forwarded-target is-completed">{targetLabel}</span>
                : target?.status === 'cancelled'
                  ? <span className="forwarded-target is-cancelled">{targetLabel}</span>
                  : target
                    ? <span className="forwarded-target is-open">{targetLabel}</span>
                    : <span className="forwarded-target is-missing">{entry.status}</span>
          ) : (
            target?.status === 'deleted'
              ? <span className="forwarded-badge is-deleted">{t.forwardedDeleted}</span>
              : target?.status === 'completed'
                ? <span className="forwarded-badge is-completed">✓ {targetLabel}</span>
                : target?.status === 'cancelled'
                  ? <span className="forwarded-badge is-cancelled">⊗ {targetLabel}</span>
                  : target
                    ? <span className="forwarded-badge is-open">→ {targetLabel}</span>
                    : <span className="forwarded-badge is-missing">{entry.status}</span>
          )
        )}
        {trailing}
      </div>
    </div>
  )
}

function EntryRow({
  entry,
  archiveBucket,
  motionState,
  isEntering = false,
  isRestoreEntering = false,
  isRelayEntering = false,
  ...actions
}: {
  entry: Entry
  archiveBucket?: ArchiveBucket
  motionState?: RowMotionState
  isEntering?: boolean
  isRestoreEntering?: boolean
  isRelayEntering?: boolean
} & Actions & { onSwipeFling?: (entry: Entry, status: string) => void }) {
  const { t } = useI18n()
  const [localExpanded, setLocalExpanded] = useState(false)
  const expanded = actions.onToggleExpand ? !!actions.expandedIds?.has(entry.id) : localExpanded
  const toggleExpanded = () => {
    if (expanded && entry.children?.some(child => child.id === actions.openSwipe)) {
      actions.setOpenSwipe(null)
    }
    if (actions.onToggleExpand) actions.onToggleExpand(entry.id)
    else setLocalExpanded(!localExpanded)
  }
  const isNestTarget = actions.dropIndicator?.kind === 'nest' && actions.dropIndicator.targetId === entry.id
  const subLineIndex = actions.dropIndicator?.kind === 'line' && actions.dropIndicator.parentId === entry.id ? actions.dropIndicator.index : null
  const expandButton = !!entry.children?.length && (
    <button
      className="expand-entry"
      aria-label={t.expandSubEntries(expanded, entry.children.length)}
      aria-expanded={expanded}
      onClick={event => {
        event.stopPropagation()
        toggleExpanded()
      }}
    >
      <span>{entry.children.length}</span>
      <ChevronDown size={13} strokeWidth={1.6} className={`expand-chevron${expanded ? ' is-open' : ''}`} aria-hidden="true" />
    </button>
  )
  const completingAttr = motionState === 'checking' || motionState === 'dissolving' ? motionState : undefined
  const exitingAttr =
    motionState && motionState !== 'checking' && motionState !== 'dissolving'
      ? (motionState === 'cancel-hold' ? 'cancelling' : motionState)
      : undefined
  const containerClassName = [
    'entry-container',
    motionState === 'checking' ? 'is-completing' : '',
    motionState === 'dissolving' ? 'is-completing is-dissolving' : '',
    motionState === 'cancel-hold' ? 'is-cancelling' : '',
    motionState === 'cancelling' ? 'is-cancelling is-dissolving' : '',
    motionState === 'deleting' ? 'is-deleting is-dissolving' : '',
    motionState === 'move-future' ? 'is-move-future' : '',
    motionState === 'move-past' ? 'is-move-past' : '',
    motionState === 'restore-hold' ? 'is-restore-hold' : '',
    motionState === 'restore-dissolve' ? 'is-restore-dissolve' : '',
    motionState === 'swipe-fling-right' ? 'is-swipe-fling-right' : '',
    isRestoreEntering ? 'is-restore-entering' : '',
    !isRestoreEntering && isRelayEntering ? 'is-relay-entering' : '',
    !isRestoreEntering && !isRelayEntering && isEntering ? 'is-entering' : '',
  ].filter(Boolean).join(' ')
  return (
    <div
      className={containerClassName}
      data-entry-id={entry.id}
      data-completing={completingAttr}
      data-exiting={exitingAttr}
      data-entering={isRestoreEntering || isRelayEntering || isEntering ? 'true' : undefined}
      data-restore-enter={isRestoreEntering ? 'true' : undefined}
      data-relay-enter={!isRestoreEntering && isRelayEntering ? 'true' : undefined}
      data-nest-target={isNestTarget ? 'true' : undefined}
    >
      <SwipeableEntryRow entry={entry} actions={actions} trailing={expandButton} motionState={motionState} archiveBucket={archiveBucket} />
      {expanded && !!entry.children?.length && (
        <div className="sub-entries" data-sub-list={entry.id}>
          {entry.children.map((child, index) => (
            <Fragment key={child.id}>
              {subLineIndex === index && <div className="drop-indicator sub-drop-indicator" aria-hidden="true" data-drop-parent={entry.id} data-drop-index={index} />}
              <SwipeableEntryRow entry={child} actions={actions} isSubEntry parentId={entry.id} />
            </Fragment>
          ))}
          {subLineIndex === entry.children.length && <div className="drop-indicator sub-drop-indicator" aria-hidden="true" data-drop-parent={entry.id} data-drop-index={entry.children.length} />}
        </div>
      )}
    </div>
  )
}
