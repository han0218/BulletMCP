import { App as NativeApp } from '@capacitor/app'
import { Capacitor } from '@capacitor/core'
import { useEffect, useEffectEvent, useRef, useState } from 'react'
import type { MouseEvent as ReactMouseEvent } from 'react'
import type { BottomDrawerHandle } from './BottomDrawer'
import { DayFocusPage } from './DailyFocusPage'
import { EntryDetailDrawer, NewEntryDrawer, sameEntryChildren } from './EntryDrawers'
import { EntryList, type ExternalMoveExit } from './EntryList'
import { HabitDetail } from './habits/HabitDetail'
import { HabitEditorModal } from './habits/HabitEditorModal'
import { HabitsCover } from './habits/HabitsCover'
import { DETAIL_HEATMAP_DAYS, useHabitSync } from './habits/useHabitSync'
import {
  DayTimelineView,
  PeriodPoolSection,
  TimelineMasthead,
  WeekMonthTimelineView,
  YearIndexView,
  type RenderEntryRows,
} from './JournalViews'
import { dateKey, entryBaseDate, keyFor, parseDate } from './lib/date'
import { ensureChineseFontsLoaded } from './lib/fonts'
import { I18nProvider, useI18n } from './lib/i18n'
import { ApiError } from './lib/storage'
import { applyTheme, loadTheme, saveTheme, type ThemeId } from './lib/theme'
import type { DailyFocus, Entry, Habit, Scope } from './lib/types'
import { MOTION, prefersReducedMotion, scheduleFlip } from './motion'
import { DeleteCascadeModal, MoveForwardModal, ReassignConfirmModal } from './MoveForwardModal'
import {
  AddEntryFab,
  BottomNav,
  ChromelessTopNav,
  DragPreviewGhost,
  StatusNotices,
  UndoDeleteToast,
} from './NavigationChrome'
import { SettingsDrawer, UpdateModal, useAppUpdater } from './SettingsDrawer'
import { useJournal } from './store'
import { useDayFocusPager } from './useDayFocusPager'
import { useEntryDrag, type MoveTarget } from './useEntryDrag'
import { useTimelineSwipe } from './useTimelineSwipe'
import './style.css'
import './habits/habits.css'

export { habitLogStorageBucket, pendingHabitLogsStorageKey } from './habits/habitLogStorage'

const SCOPE_RANK: Record<Scope, number> = { day: 0, week: 1, month: 2, year: 3 }
const TOAST_EXIT_MS = MOTION.TOAST_EXIT_MS

export function getMoveDirection(
  fromScope: Scope,
  fromKey: string,
  toScope: Scope,
  toKey: string,
  fallbackToday: string,
): 'future' | 'past' {
  const fromTime = entryBaseDate({ scope: fromScope, scope_key: fromKey }, fallbackToday).getTime()
  const toTime = entryBaseDate({ scope: toScope, scope_key: toKey }, fallbackToday).getTime()
  if (toTime > fromTime) return 'future'
  if (toTime < fromTime) return 'past'
  return SCOPE_RANK[toScope] >= SCOPE_RANK[fromScope] ? 'future' : 'past'
}

export default function App() {
  return (
    <I18nProvider>
      <AppContent />
    </I18nProvider>
  )
}

function AppContent() {
  const { t } = useI18n()
  const journal = useJournal()
  const { api, scope, date, entries, habits, focus } = journal

  useEffect(() => {
    ensureChineseFontsLoaded(journal.connection?.url)
  }, [journal.connection?.url])

  const [theme, setTheme] = useState<ThemeId>(() => loadTheme())
  useEffect(() => {
    applyTheme(theme)
  }, [theme])
  const handleSelectTheme = (next: ThemeId) => {
    setTheme(next)
    saveTheme(next)
    applyTheme(next)
  }

  const [page, setPage] = useState<'timeline' | 'habits'>('timeline')
  const [journalEnterDir, setJournalEnterDir] = useState<'left' | 'right' | null>(null)
  const [habitsCoverEnterMode, setHabitsCoverEnterMode] = useState<'from-journal' | 'from-detail' | null>(null)
  const pageRef = useRef(page)
  pageRef.current = page
  const [tappedHabitId, setTappedHabitId] = useState<string | null>(null)
  const tappedHabitTimerRef = useRef<number | undefined>(undefined)
  const triggerHabitTap = (habitId: string) => {
    window.clearTimeout(tappedHabitTimerRef.current)
    setTappedHabitId(habitId)
    tappedHabitTimerRef.current = window.setTimeout(() => {
      tappedHabitTimerRef.current = undefined
      setTappedHabitId(current => (current === habitId ? null : current))
    }, 220)
  }

  const [settings, setSettings] = useState(!journal.connection)
  const [newEntry, setNewEntry] = useState(false)
  const [detail, setDetail] = useState<Entry | null>(null)
  const [migrate, setMigrate] = useState<Entry | null>(null)
  const moveDrawerRef = useRef<BottomDrawerHandle>(null)
  const [reassignConfirm, setReassignConfirm] = useState<{ entry: Entry; scope: Scope; key: string } | null>(null)
  const [reassignClosing, setReassignClosing] = useState(false)
  const reassignExitTimerRef = useRef<number | undefined>(undefined)
  const [reassignBusy, setReassignBusy] = useState(false)
  const [deleteConfirm, setDeleteConfirm] = useState<{ entry: Entry; onDone?: () => void } | null>(null)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [habitEditor, setHabitEditor] = useState<Habit | 'new' | null>(null)
  const [selectedHabitId, setSelectedHabitId] = useState<string | null>(null)

  const [failure, setFailure] = useState<{ id: number; text: string } | null>(null)
  const failureIdRef = useRef(0)
  const reportFailure = (text: string) => setFailure({ id: ++failureIdRef.current, text })
  const clearFailure = () => setFailure(null)

  useEffect(() => {
    if (!failure) return
    const timer = window.setTimeout(() => {
      setFailure(current => (current?.id === failure.id ? null : current))
    }, 4500)
    return () => window.clearTimeout(timer)
  }, [failure])

  const habitSync = useHabitSync({
    journal,
    page,
    date,
    selectedHabitId,
    setSelectedHabitId,
    onReturnFromDetail: () => setHabitsCoverEnterMode('from-detail'),
    reportFailure,
    clearFailure,
  })

  const updater = useAppUpdater(api, journal.connected, journal.authError)

  const changeScope = (nextScope: Scope) => {
    if (nextScope !== scope) {
      setJournalEnterDir(SCOPE_RANK[nextScope] > SCOPE_RANK[scope] ? 'right' : 'left')
    }
    journal.setScope(nextScope)
  }

  const closeHabitDetail = () => {
    habitSync.flushAllPendingHabitLogs()
    setHabitsCoverEnterMode('from-detail')
    setSelectedHabitId(null)
  }

  const navigatePage = (next: 'timeline' | 'habits') => {
    if (next === pageRef.current) return
    if (next === 'timeline') {
      habitSync.flushAllPendingHabitLogs()
      setSelectedHabitId(null)
      setHabitsCoverEnterMode(null)
      setJournalEnterDir('left')
    } else {
      setHabitsCoverEnterMode('from-journal')
    }
    setPage(next)
  }

  const [toast, setToast] = useState<{ entry: Entry; cascadedIds?: string[]; deletedAt?: number } | null>(null)
  const [toastClosing, setToastClosing] = useState(false)
  const toastTimerRef = useRef<number | undefined>(undefined)
  const toastExitTimerRef = useRef<number | undefined>(undefined)
  const activeToast = useRef<{ entry: Entry; cascadedIds?: string[]; deletedAt?: number } | null>(null)
  const [exitingMoves, setExitingMoves] = useState<Record<string, ExternalMoveExit>>({})
  const moveExitTimersRef = useRef<Map<string, { tDelay?: number; tAnim?: number }>>(new Map())
  const pendingMoveAfterCloseRef = useRef<{ entry: Entry; scope: Scope; key: string } | null>(null)
  const mounted = useRef(false)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      window.clearTimeout(toastTimerRef.current)
      window.clearTimeout(toastExitTimerRef.current)
      window.clearTimeout(reassignExitTimerRef.current)
      window.clearTimeout(tappedHabitTimerRef.current)
      for (const timers of moveExitTimersRef.current.values()) {
        window.clearTimeout(timers.tDelay)
        window.clearTimeout(timers.tAnim)
      }
      moveExitTimersRef.current.clear()
    }
  }, [])

  useEffect(() => {
    setDetail(current => {
      if (!current) return current
      const top = entries.find(item => item.id === current.id)
      if (top) {
        if (top.version > current.version) return top
        if (top.children !== undefined && !sameEntryChildren(top.children, current.children)) {
          return { ...current, children: top.children }
        }
        return current
      }
      for (const parent of entries) {
        const child = parent.children?.find(item => item.id === current.id)
        if (child && child.version > current.version) return child
      }
      return current
    })
  }, [entries])

  const run = async (action: () => Promise<unknown>): Promise<boolean> => {
    const mutation = journal.beginResourceMutation('entries')
    try {
      await action()
      mutation.succeed()
      await journal.refresh({ force: true, resources: ['entries', 'badges'] })
      clearFailure()
      return true
    } catch (error) {
      mutation.fail()
      reportFailure(error instanceof Error ? error.message : t.genericError)
      return false
    }
  }

  const openReassignConfirm = (next: { entry: Entry; scope: Scope; key: string }) => {
    window.clearTimeout(reassignExitTimerRef.current)
    reassignExitTimerRef.current = undefined
    setReassignClosing(false)
    setReassignConfirm(next)
  }

  const closeReassignConfirm = (afterClose?: () => void) => {
    window.clearTimeout(reassignExitTimerRef.current)
    reassignExitTimerRef.current = undefined
    if (prefersReducedMotion()) {
      setReassignClosing(false)
      setReassignConfirm(null)
      afterClose?.()
      return
    }
    setReassignClosing(true)
    reassignExitTimerRef.current = window.setTimeout(() => {
      reassignExitTimerRef.current = undefined
      setReassignClosing(false)
      setReassignConfirm(null)
      afterClose?.()
    }, MOTION.CONFIRM_EXIT_MS)
  }

  const clearToast = () => {
    window.clearTimeout(toastTimerRef.current)
    window.clearTimeout(toastExitTimerRef.current)
    activeToast.current = null
    if (prefersReducedMotion()) {
      setToastClosing(false)
      setToast(null)
      return
    }
    setToastClosing(true)
    toastExitTimerRef.current = window.setTimeout(() => {
      toastExitTimerRef.current = undefined
      setToastClosing(false)
      setToast(null)
    }, TOAST_EXIT_MS)
  }

  const showDeleted = (entry: Entry, cascadedIds?: string[], deletedAt?: number) => {
    if (!mounted.current) return
    window.clearTimeout(toastTimerRef.current)
    window.clearTimeout(toastExitTimerRef.current)
    const next = {
      entry,
      ...(cascadedIds?.length ? { cascadedIds } : {}),
      ...(deletedAt ? { deletedAt } : {}),
    }
    activeToast.current = next
    setToastClosing(false)
    setToast(next)
    toastTimerRef.current = window.setTimeout(clearToast, 5000)
  }

  const clearExitingMove = (entryId: string, withFlip = true) => {
    const timers = moveExitTimersRef.current.get(entryId)
    if (timers) {
      window.clearTimeout(timers.tDelay)
      window.clearTimeout(timers.tAnim)
      moveExitTimersRef.current.delete(entryId)
    }
    if (withFlip) scheduleFlip()
    setExitingMoves(prev => {
      if (!(entryId in prev)) return prev
      const next = { ...prev }
      delete next[entryId]
      return next
    })
  }

  const startRelayMigrate = (targetEntry: Entry, targetScope: Scope, targetKey: string) => {
    if (prefersReducedMotion()) {
      void run(async () => {
        await api!.request(`/api/entries/${targetEntry.id}/migrate`, 'POST', { scope: targetScope, scope_key: targetKey })
      })
      return
    }
    const existingTimers = moveExitTimersRef.current.get(targetEntry.id)
    if (existingTimers) {
      window.clearTimeout(existingTimers.tDelay)
      window.clearTimeout(existingTimers.tAnim)
    }
    const direction = getMoveDirection(targetEntry.scope, targetEntry.scope_key, targetScope, targetKey, journal.today)
    const kind = direction === 'future' ? 'move-future' : 'move-past'
    const snapshot: Entry = { ...targetEntry }
    const sourceListKey = `${targetEntry.scope}:${targetEntry.scope_key}`
    const timers: { tDelay?: number; tAnim?: number } = {}
    moveExitTimersRef.current.set(targetEntry.id, timers)

    timers.tDelay = window.setTimeout(() => {
      timers.tDelay = undefined
      let animDone = false
      let postSucceeded = false
      let settled = false
      const finishRelay = () => {
        if (settled || !animDone || !postSucceeded) return
        settled = true
        setExitingMoves(prev => (
          prev[targetEntry.id]
            ? { ...prev, [targetEntry.id]: { ...prev[targetEntry.id], readyToClear: true } }
            : prev
        ))
        scheduleFlip()
        void journal.refresh({ force: true, resources: ['entries', 'badges'] }).finally(() => {
          clearExitingMove(targetEntry.id, false)
        })
      }
      setExitingMoves(prev => ({ ...prev, [targetEntry.id]: { kind, snapshot, sourceListKey } }))
      timers.tAnim = window.setTimeout(() => {
        timers.tAnim = undefined
        animDone = true
        finishRelay()
      }, MOTION.DISSOLVE_MS)
      const mutation = journal.beginResourceMutation('entries')
      void api!.request(`/api/entries/${targetEntry.id}/migrate`, 'POST', { scope: targetScope, scope_key: targetKey })
        .then(() => {
          mutation.succeed()
          clearFailure()
          postSucceeded = true
          finishRelay()
        })
        .catch(error => {
          mutation.fail()
          clearExitingMove(targetEntry.id, false)
          reportFailure(error instanceof Error ? error.message : t.genericError)
        })
    }, MOTION.MOVE_AFTER_DRAWER_MS)
  }

  const hasActiveForwardedTarget = (entry: Entry) =>
    (entry.status === 'migrated' || entry.status === 'scheduled')
    && !!entry.forwarded_to
    && entry.forwarded_to.status !== 'deleted'

  const remove = (entry: Entry) => {
    if (hasActiveForwardedTarget(entry)) {
      setDeleteConfirm({ entry })
      return
    }
    return run(async () => {
      await api!.request(`/api/entries/${entry.id}`, 'DELETE')
      showDeleted(entry)
    })
  }

  const editStatus = (entry: Entry, status: string) =>
    run(() => api!.request(`/api/entries/${entry.id}`, 'PATCH', { status }))

  const [openSwipe, setOpenSwipe] = useState<string | null>(null)
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set())
  const [expandedMonthDays, setExpandedMonthDays] = useState<Set<string>>(() => new Set())
  const [expandedYearMonth, setExpandedYearMonth] = useState<string | null>(null)
  const yearDetailRef = useRef<HTMLElement>(null)
  const currentPeriodKey = keyFor(scope, date)
  useEffect(() => {
    setExpandedMonthDays(new Set())
    setExpandedYearMonth(null)
  }, [scope, currentPeriodKey])
  useEffect(() => {
    if (!expandedYearMonth) return
    const frame = window.requestAnimationFrame(() => {
      yearDetailRef.current?.scrollIntoView({
        behavior: prefersReducedMotion() ? 'auto' : 'smooth',
        block: 'nearest',
      })
    })
    return () => window.cancelAnimationFrame(frame)
  }, [expandedYearMonth])
  const toggleMonthDayArchived = (dayKey: string) => setExpandedMonthDays(prev => {
    const next = new Set(prev)
    if (next.has(dayKey)) next.delete(dayKey)
    else next.add(dayKey)
    return next
  })
  const toggleExpand = (id: string) => setExpandedIds(prev => {
    const next = new Set(prev)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    return next
  })

  const move = (entry: Entry, target: MoveTarget) => {
    const pending = journal.optimisticMove(entry, target)
    if (target.parentId) {
      setExpandedIds(prev => (prev.has(target.parentId!) ? prev : new Set(prev).add(target.parentId!)))
    }
    const body: Record<string, unknown> = {
      scope: target.scope,
      scope_key: target.key,
      ...(target.targetIndex !== undefined ? { target_index: target.targetIndex } : {}),
      ...((entry.parent_id ?? null) !== null || target.parentId !== null ? { parent_id: target.parentId } : {}),
      base_version: entry.version,
    }
    void (async () => {
      const mutation = journal.beginResourceMutation('entries')
      try {
        const moved = await api!.request<Partial<Entry> | undefined>(`/api/entries/${entry.id}/move`, 'POST', body)
        if (moved && typeof moved.version === 'number' && moved.version === entry.version) {
          mutation.cancel()
        } else {
          mutation.succeed()
        }
        pending.commit()
        await journal.refresh({ force: true, resources: ['entries', 'badges'] })
        clearFailure()
      } catch (error) {
        mutation.fail()
        pending.rollback()
        reportFailure(error instanceof Error ? error.message : t.genericError)
        if (!(error instanceof ApiError && error.status === 429)) {
          void journal.refresh({ force: true, resources: ['entries', 'badges'] })
        }
      }
    })()
  }

  const drag = useEntryDrag(move, changeScope)

  const closeDayFocusPageRef = useRef<(() => boolean) | null>(null)
  const handleBack = useEffectEvent(() => {
    if (drag.cancel()) return
    // The last modal is painted on top. Reuse its close action for draft checks.
    const close = Array.from(document.querySelectorAll<HTMLButtonElement>('.modal-close, [data-modal-close]')).at(-1)
    if (close) {
      close.click()
    } else if (closeDayFocusPageRef.current?.()) {
      return
    } else if (page === 'habits' && selectedHabitId) {
      closeHabitDetail()
    } else if (page !== 'timeline') {
      navigatePage('timeline')
    } else {
      habitSync.flushAllPendingHabitLogs({ urgent: true })
      void NativeApp.minimizeApp()
    }
  })

  useEffect(() => {
    if (Capacitor.getPlatform() !== 'android') return
    const backListener = NativeApp.addListener('backButton', () => handleBack())
    const stateListener = NativeApp.addListener('appStateChange', state => {
      if (state && !state.isActive) habitSync.flushAllPendingHabitLogs({ urgent: true })
    })
    return () => {
      void backListener.then(handle => handle.remove())
      void stateListener.then(handle => handle.remove())
    }
  }, [])

  const renderRows: RenderEntryRows = (list, listScope, listKey, extra) => {
    const fullListKey = `${listScope}:${listKey}`
    let scopedMoves: Record<string, ExternalMoveExit> | undefined
    for (const [id, info] of Object.entries(exitingMoves)) {
      if (info.sourceListKey === fullListKey) {
        if (info.readyToClear) {
          const refreshed = entries.find(e => e.id === id)
          if (!refreshed || refreshed.status !== 'open') continue
        }
        if (!scopedMoves) scopedMoves = {}
        scopedMoves[id] = info
      }
    }
    return (
      <EntryList
        entries={list}
        listKey={fullListKey}
        exitingMoves={scopedMoves}
        archiveMode={extra?.archiveMode}
        monthArchivedExpanded={extra?.monthArchivedExpanded}
        onToggleMonthArchived={extra?.onToggleMonthArchived}
        dropIndicator={drag.indicator?.scope === listScope && drag.indicator.key === listKey ? drag.indicator : null}
        expandedIds={expandedIds}
        onToggleExpand={toggleExpand}
        openSwipe={openSwipe}
        setOpenSwipe={setOpenSwipe}
        onOpen={setDetail}
        onStatus={editStatus}
        onDelete={remove}
        onMigrate={setMigrate}
        onDragStart={drag.start}
        draggedEntryId={drag.preview?.entry.id}
      />
    )
  }

  const periodEntries = entries.filter(entry => entry.scope === scope && entry.scope_key === keyFor(scope, date))
  const moveDate = (direction: number) => {
    const next = new Date(date)
    if (scope === 'day') next.setDate(next.getDate() + direction)
    if (scope === 'week') next.setDate(next.getDate() + direction * 7)
    if (scope === 'month') { next.setDate(1); next.setMonth(next.getMonth() + direction) }
    if (scope === 'year') { next.setDate(1); next.setFullYear(next.getFullYear() + direction) }
    journal.setDate(next)
  }

  const dataSource = api?.connection.url.replace(/\/$/, '') ?? ''
  const currentDayKey = dateKey(date)
  const isDayTimeline = page === 'timeline' && scope === 'day'
  const dayPagerNoOverlay =
    !drag.preview && !settings && !newEntry && !detail && !migrate &&
    !reassignConfirm && !deleteConfirm && !habitEditor && !updater.updateModalOpen
  const dayFocusPager = useDayFocusPager(isDayTimeline, dayPagerNoOverlay, `${page}:${scope}:${currentDayKey}`)
  const isDayFocusPage = isDayTimeline && dayFocusPager.dayPage === 'focus'

  const [focusEditing, setFocusEditing] = useState(false)
  const [focusLiveHasContent, setFocusLiveHasContent] = useState<boolean | null>(null)
  useEffect(() => {
    setFocusEditing(false)
    setFocusLiveHasContent(null)
  }, [dataSource, currentDayKey, scope, page])
  useEffect(() => {
    if (!isDayFocusPage) setFocusEditing(false)
  }, [isDayFocusPage])

  closeDayFocusPageRef.current = () => {
    if (!isDayFocusPage) return false
    dayFocusPager.returnToLogPage()
    return true
  }

  const focusHasContent = focusLiveHasContent ?? Boolean(focus?.content?.trim())
  const isFocusEditingActive = isDayFocusPage && (focusEditing || dayFocusPager.keyboardOpen)
  const hideBottomDock = page !== 'timeline' || isDayFocusPage

  const swipe = useTimelineSwipe(
    page === 'timeline' && !isDayFocusPage && dayPagerNoOverlay,
    scope,
    date,
    direction => {
      setOpenSwipe(null)
      moveDate(direction)
    },
  )

  const mainClickCapture = (event: ReactMouseEvent<HTMLElement>) => {
    dayFocusPager.suppressClickIfDragged(event)
    if (!event.defaultPrevented) swipe.onClickCapture(event)
  }

  const selectedHabit = selectedHabitId ? habitSync.allHabits.find(h => h.id === selectedHabitId) ?? null : null
  const effectiveHabitsCoverEnterMode = selectedHabitId && !selectedHabit ? 'from-detail' : habitsCoverEnterMode
  useEffect(() => {
    if (selectedHabitId && !selectedHabit) {
      setHabitsCoverEnterMode('from-detail')
      setSelectedHabitId(null)
    }
  }, [selectedHabitId, selectedHabit])

  const showChromelessNav = page === 'timeline' || !selectedHabit
  const [navScrolled, setNavScrolled] = useState(false)
  useEffect(() => {
    const onScroll = () => setNavScrolled(window.scrollY > 8)
    onScroll()
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => window.removeEventListener('scroll', onScroll)
  }, [])

  const isCalmSynced = journal.connected && !journal.authError && !journal.error
  const syncLabel = journal.authError
    ? t.syncTokenRequired
    : !navigator.onLine
      ? t.syncOffline
      : journal.connected
        ? t.syncSynced
        : t.syncConnecting

  const drillToTimelineScope = (targetDate: Date, targetScope: Scope) => {
    journal.setDate(targetDate)
    changeScope(targetScope)
    setOpenSwipe(null)
  }

  return (
    <div
      className={`app-shell${page === 'habits' ? ' is-habits' : ''}${isDayTimeline ? ' is-day-view' : ''}${isDayFocusPage ? ' is-day-focus-open' : ''}`}
      ref={drag.surfaceRef}
      {...(isDayTimeline ? dayFocusPager.page1Handlers : {})}
    >
      {showChromelessNav && (
        <ChromelessTopNav
          page={page}
          navScrolled={navScrolled}
          pagerClassName={isDayTimeline ? dayFocusPager.page1ClassName : undefined}
          pagerStyle={isDayTimeline ? dayFocusPager.page1Style : undefined}
          hidden={isDayFocusPage}
          isCalmSynced={isCalmSynced}
          connected={journal.connected}
          syncLabel={syncLabel}
          onNavigatePage={navigatePage}
          onOpenSettings={() => setSettings(true)}
        />
      )}

      <BottomNav
        scope={scope}
        date={date}
        badges={journal.badges}
        hidden={hideBottomDock}
        onSelect={item => {
          changeScope(item)
          setOpenSwipe(null)
        }}
      />

      <StatusNotices
        authError={journal.authError}
        syncError={journal.error}
        failureText={failure?.text ?? null}
        legacyPendingCount={habitSync.legacyPendingCount}
        hasHabitLogBucket={Boolean(habitSync.habitLogBucket)}
        onOpenSettings={() => {
          clearFailure()
          setSettings(true)
        }}
        onDismissFailure={clearFailure}
        onSyncLegacy={habitSync.syncLegacyPendingLogs}
        onDiscardLegacy={habitSync.discardLegacyPendingLogs}
      />

      {page === 'timeline' ? (
        <main
          className={`content ${scope}-view ${scope === 'month' ? 'month-log' : ''}${isDayTimeline && dayFocusPager.page1ClassName ? ` ${dayFocusPager.page1ClassName}` : ''}`}
          data-timeline
          data-day-page={isDayTimeline ? dayFocusPager.dayPage : undefined}
          style={isDayTimeline ? dayFocusPager.page1Style : undefined}
          aria-hidden={isDayFocusPage || undefined}
          {...swipe}
          onClickCapture={mainClickCapture}
        >
          <TimelineMasthead
            scope={scope}
            date={date}
            todayKey={journal.today}
            onJumpToday={() => journal.setDate(parseDate(journal.today))}
          />
          <div
            key={scope}
            className={`view-stage${journalEnterDir === 'right' ? ' is-enter-from-right' : journalEnterDir === 'left' ? ' is-enter-from-left' : ''}`}
            data-view-stage="journal"
            data-scope={scope}
          >
            {scope === 'day' ? (
              <DayTimelineView
                date={date}
                todayKey={journal.today}
                habits={habits}
                tappedHabitId={tappedHabitId}
                periodEntries={periodEntries}
                focusHasContent={focusHasContent}
                focusAnchorConcealed={dayFocusPager.anchorConcealed}
                onSelectDate={journal.setDate}
                getDisplayHabit={habitSync.getDisplayHabit}
                onTapHabit={triggerHabitTap}
                onCheckHabit={habitSync.checkHabit}
                onNewEntry={() => setNewEntry(true)}
                onOpenFocusPage={dayFocusPager.openFocusPage}
                renderRows={renderRows}
              />
            ) : (
              <>
                <PeriodPoolSection
                  scope={scope}
                  date={date}
                  periodEntries={periodEntries}
                  hasDragPreview={Boolean(drag.preview)}
                  renderRows={renderRows}
                />
                {scope === 'year' ? (
                  <YearIndexView
                    date={date}
                    todayKey={journal.today}
                    entries={entries}
                    hasDragPreview={Boolean(drag.preview)}
                    expandedYearMonth={expandedYearMonth}
                    onExpandYearMonth={setExpandedYearMonth}
                    yearDetailRef={yearDetailRef}
                    onDrillToMonth={monthStart => drillToTimelineScope(monthStart, 'month')}
                    renderRows={renderRows}
                  />
                ) : (
                  <WeekMonthTimelineView
                    scope={scope}
                    date={date}
                    todayKey={journal.today}
                    entries={entries}
                    hasDragPreview={Boolean(drag.preview)}
                    expandedMonthDays={expandedMonthDays}
                    onToggleMonthDayArchived={toggleMonthDayArchived}
                    onDrillToDay={day => drillToTimelineScope(day, 'day')}
                    renderRows={renderRows}
                  />
                )}
              </>
            )}
          </div>
        </main>
      ) : (
        <main className="habits-main">
          {selectedHabit ? (() => {
            const selectedRecord = habitSync.heatmapRecords[selectedHabit.id]
            const recordMatchesToday = !!selectedRecord && selectedRecord.windowDays > 0 && selectedRecord.windowEnd === journal.today
            const fullHistoryStart = recordMatchesToday && selectedRecord.windowDays >= DETAIL_HEATMAP_DAYS
              ? selectedRecord.windowStart
              : null
            const todayReady = journal.contextReady && (selectedHabit.count !== undefined || recordMatchesToday)
            return (
              <HabitDetail
                habit={selectedHabit}
                heatmap={selectedRecord?.heatmap}
                today={journal.today}
                timeZone={journal.timeZone}
                windowStart={recordMatchesToday ? selectedRecord.windowStart : undefined}
                priorStreakTail={recordMatchesToday ? selectedRecord.priorStreakTail : 0}
                todayReady={todayReady}
                fullHistoryStart={fullHistoryStart}
                onBack={closeHabitDetail}
                onEdit={habit => setHabitEditor(habit)}
                onSetCount={(habit, day, nextCount) =>
                  habitSync.setHabitCountOptimistic(habit, day, nextCount, {
                    isTodayAction: day === journal.today,
                    requireFullHistory: day !== journal.today,
                  })
                }
              />
            )
          })() : (
            <HabitsCover
              habits={habitSync.allHabits}
              heatmaps={habitSync.heatmaps}
              heatmapMeta={Object.fromEntries(
                Object.entries(habitSync.heatmapRecords)
                  .filter(([, rec]) => rec.windowDays > 0 && rec.windowEnd === journal.today)
                  .map(([id, rec]) => [id, { windowStart: rec.windowStart, priorStreakTail: rec.priorStreakTail }]),
              )}
              today={journal.today}
              enterMode={effectiveHabitsCoverEnterMode}
              isHabitTodayReady={habit => {
                if (!journal.contextReady) return false
                if (habit.count !== undefined) return true
                const rec = habitSync.heatmapRecords[habit.id]
                return !!rec && rec.windowDays > 0 && rec.windowEnd === journal.today
              }}
              onCreateHabit={() => setHabitEditor('new')}
              onSelectHabit={habit => setSelectedHabitId(habit.id)}
              onCheckInToday={habit => habitSync.checkHabit(habit, journal.today, { isTodayAction: true })}
              onTogglePause={habitSync.toggleHabitPause}
            />
          )}
        </main>
      )}

      {isDayTimeline && (
        <DayFocusPage
          pager={dayFocusPager}
          active={isDayFocusPage}
          editingActive={isFocusEditingActive}
          dataSource={dataSource}
          dayKey={currentDayKey}
          focus={focus}
          onEditingChange={setFocusEditing}
          onContentPresenceChange={setFocusLiveHasContent}
          onSave={async (content, base_version) => {
            const mutation = journal.beginResourceMutation('daily_focus')
            try {
              const saved = await api!.request<DailyFocus>(`/api/focus/${currentDayKey}`, 'PUT', { content, base_version })
              mutation.succeed()
              journal.updateFocus(saved)
              return saved
            } catch (error) {
              mutation.fail()
              throw error
            }
          }}
        />
      )}

      <AddEntryFab hidden={hideBottomDock} onClick={() => setNewEntry(true)} />

      {drag.preview && <DragPreviewGhost preview={drag.preview} previewRef={drag.previewRef} />}

      {toast && (
        <UndoDeleteToast
          closing={toastClosing}
          onUndo={() => void run(async () => {
            await api!.request(`/api/entries/${toast.entry.id}`, 'PATCH', {
              deleted_at: null,
              ...(toast.cascadedIds?.length ? { restore_ids: toast.cascadedIds } : {}),
              ...(toast.cascadedIds?.length && toast.deletedAt ? { expected_deleted_at: toast.deletedAt } : {}),
            })
            if (activeToast.current === toast) clearToast()
          })}
        />
      )}

      {settings && (
        <SettingsDrawer
          initial={journal.connection}
          api={api}
          connected={journal.connected}
          authError={journal.authError}
          syncError={journal.error}
          theme={theme}
          onSelectTheme={handleSelectTheme}
          onSyncNow={async () => {
            await journal.syncContext()
            await journal.refresh({ force: true })
          }}
          appVersion={updater.localAppVersion}
          onVersionLoaded={updater.setLocalAppVersion}
          onCheckUpdates={targetApi => updater.runUpdateCheck(targetApi, 'manual')}
          onClose={() => setSettings(false)}
          onSave={value => {
            updater.resetForConnectionChange()
            journal.connect(value)
          }}
        />
      )}

      {updater.updateModalOpen && updater.availableUpdate && api && (
        <UpdateModal
          api={api}
          update={updater.availableUpdate}
          onClose={updater.dismissUpdateModal}
        />
      )}

      {newEntry && (
        <NewEntryDrawer
          scope={scope}
          date={date}
          onClose={() => setNewEntry(false)}
          onSave={async (value, subItems, existingParent) => {
            const mutation = journal.beginResourceMutation('entries')
            let parent = existingParent
            const createdChildIds: string[] = []
            try {
              if (!parent) {
                const created = await api!.request<Entry>('/api/entries', 'POST', value)
                if (!created?.id) throw new Error('Failed to create entry')
                parent = {
                  id: created.id,
                  scope: created.scope ?? scope,
                  scopeKey: created.scope_key ?? keyFor(scope, date),
                }
              }
              for (const item of subItems) {
                await api!.request('/api/entries', 'POST', {
                  title: item.title,
                  type: 'task',
                  scope: parent.scope,
                  scope_key: parent.scopeKey,
                  parent_id: parent.id,
                })
                createdChildIds.push(item.id)
              }
              mutation.succeed()
              await journal.refresh({ force: true, resources: ['entries', 'badges'] })
              clearFailure()
              return { ok: true, parent, createdChildIds }
            } catch (error) {
              const partial = (!existingParent && !!parent) || createdChildIds.length > 0
              if (partial) {
                mutation.succeed()
                await journal.refresh({ force: true, resources: ['entries', 'badges'] })
              } else {
                mutation.fail()
              }
              const baseMsg = error instanceof Error ? error.message : t.genericError
              reportFailure(
                parent && subItems.length > createdChildIds.length
                  ? t.entryPartialSubError(baseMsg)
                  : baseMsg,
              )
              return { ok: false, parent, createdChildIds }
            }
          }}
        />
      )}

      {detail && (
        <EntryDetailDrawer
          key={JSON.stringify([dataSource, detail.id])}
          draftKey={`bullet.draft.entry:${JSON.stringify([dataSource, detail.id])}`}
          entry={detail}
          api={api!}
          onClose={() => setDetail(null)}
          onChanged={() => void journal.refresh({ force: true, resources: ['entries', 'badges'] })}
          beginEntryMutation={() => journal.beginResourceMutation('entries')}
          onOpenChild={setDetail}
        />
      )}

      {migrate && (
        <MoveForwardModal
          ref={moveDrawerRef}
          key={migrate.id}
          entry={migrate}
          todayKey={journal.today}
          onClose={() => {
            const closingId = migrate.id
            const pending = pendingMoveAfterCloseRef.current
            pendingMoveAfterCloseRef.current = null
            setMigrate(prev => (prev?.id === closingId ? null : prev))
            if (pending) {
              startRelayMigrate(pending.entry, pending.scope, pending.key)
            }
          }}
          onSelect={(targetScope, key) => {
            if (migrate.status === 'migrated' || migrate.status === 'scheduled') {
              openReassignConfirm({ entry: migrate, scope: targetScope, key })
              return 'keep'
            }
            pendingMoveAfterCloseRef.current = { entry: migrate, scope: targetScope, key }
            return 'close'
          }}
        />
      )}

      {reassignConfirm && (
        <ReassignConfirmModal
          entry={reassignConfirm.entry}
          targetScope={reassignConfirm.scope}
          targetKey={reassignConfirm.key}
          busy={reassignBusy}
          closing={reassignClosing}
          onCancel={() => closeReassignConfirm()}
          onConfirm={() => {
            if (reassignBusy || reassignClosing) return
            setReassignBusy(true)
            const targetEntry = reassignConfirm.entry
            const targetScope = reassignConfirm.scope
            const targetKey = reassignConfirm.key
            void (async () => {
              const mutation = journal.beginResourceMutation('entries')
              try {
                await api!.request(`/api/entries/${targetEntry.id}/migrate`, 'POST', {
                  scope: targetScope,
                  scope_key: targetKey,
                  reassign: true,
                })
                mutation.succeed()
                clearFailure()
                moveDrawerRef.current?.close()
                closeReassignConfirm(() => {
                  scheduleFlip()
                  void journal.refresh({ force: true, resources: ['entries', 'badges'] })
                })
              } catch (error) {
                mutation.fail()
                closeReassignConfirm()
                reportFailure(error instanceof Error ? error.message : t.genericError)
              } finally {
                setReassignBusy(false)
              }
            })()
          }}
        />
      )}

      {deleteConfirm && (
        <DeleteCascadeModal
          entry={deleteConfirm.entry}
          busy={deleteBusy}
          onCancel={() => setDeleteConfirm(null)}
          onConfirm={() => {
            if (deleteBusy) return
            setDeleteBusy(true)
            void (async () => {
              const mutation = journal.beginResourceMutation('entries')
              try {
                const deleted = await api!.request<Entry & { cascaded_ids?: string[] }>(`/api/entries/${deleteConfirm.entry.id}?cascade=true`, 'DELETE')
                mutation.succeed()
                const after = deleteConfirm.onDone
                setDeleteConfirm(null)
                after?.()
                showDeleted(deleteConfirm.entry, deleted?.cascaded_ids, deleted?.deleted_at ?? undefined)
                await journal.refresh({ force: true, resources: ['entries', 'badges'] })
                clearFailure()
              } catch (error) {
                mutation.fail()
                setDeleteConfirm(null)
                reportFailure(error instanceof Error ? error.message : t.genericError)
              } finally {
                setDeleteBusy(false)
              }
            })()
          }}
        />
      )}

      {habitEditor && (
        <HabitEditorModal
          habit={habitEditor === 'new' ? null : habitEditor}
          onClose={() => setHabitEditor(null)}
          onSubmit={value => habitSync.submitHabitEditor(habitEditor, value, () => setHabitEditor(null))}
        />
      )}
    </div>
  )
}
