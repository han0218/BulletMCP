import { useTimelineSwipe } from './useTimelineSwipe'
import { Plus, X, CalendarDays, CalendarRange, Calendar, LayoutGrid } from 'lucide-react'
import {MiniCalendar, Mark, Ring, resolveRingColor} from './JournalUI'
import { App as NativeApp } from '@capacitor/app'
import { Capacitor } from '@capacitor/core'
import { useEffect, useEffectEvent, useMemo, useRef, useState } from 'react'
import type { CSSProperties, FocusEvent as ReactFocusEvent } from 'react'
import { BottomDrawer, type BottomDrawerHandle } from './BottomDrawer'
import { MOTION, prefersReducedMotion, scheduleFlip } from './motion'
import { useJournal } from './store'
import { ApiError } from './lib/storage'
import type { Api } from './lib/storage'
import { shortSha256Hex } from './lib/hash'
import { addDays, dateKey, dateKeyInTimeZone, entryBaseDate, formatDaySubtitle, formatDayTitle, formatMonthHeading, formatMonthWeekdayChar, formatWeekDayRow, formatWeekHeading, formatYearMonthCard, formatYearMonthLong, keyFor, parseDate, weekDays } from './lib/date'
import { ensureChineseFontsLoaded } from './lib/fonts'
import { I18nProvider, LOCALES, useI18n } from './lib/i18n'
import { applyTheme, loadTheme, saveTheme, THEMES, type ThemeId } from './lib/theme'
import type { Connection, DailyFocus, Entry, EntryType, Habit, Heatmap, Scope } from './lib/types'
import { EntryList, type ExternalMoveExit } from './EntryList'
import { DeleteCascadeModal, MoveForwardModal, ReassignConfirmModal } from './MoveForwardModal'
import { useEntryDrag, type MoveTarget } from './useEntryDrag'
import { useDraft, type Draft } from './useDraft'
import { HabitsCover } from './habits/HabitsCover'
import { HabitDetail } from './habits/HabitDetail'
import { HabitEditorModal } from './habits/HabitEditorModal'
import { applyLogToHeatmap, computePriorStreakTail } from './habits/metrics'
import {
  checkForAppUpdate,
  downloadAndInstallUpdate,
  formatBytes,
  getLocalAppVersion,
  isAndroidUpdaterSupported,
  type AppVersionInfo,
  type AvailableUpdate,
  type DownloadProgress,
  type UpdateCheckResult,
} from './appUpdater'
import pkg from '../package.json'
import './style.css'
import './habits/habits.css'

const FALLBACK_APP_VERSION = pkg.version

const HABIT_CHECKIN_DEBOUNCE_MS = 400
const COVER_HEATMAP_DAYS = 14
const DETAIL_HEATMAP_DAYS = 365
const HEATMAP_FOREGROUND_COOLDOWN_MS = 45_000
const MAX_REPLAY_BACKOFF_MS = 30_000
const MAX_REPLAY_AUTO_RETRIES = 5
const PENDING_HABIT_LOGS_KEY_PREFIX = 'bullet.pendingHabitLogs:'

export function habitLogStorageBucket(
  serverUrl: string,
  userId: string | null | undefined,
  token: string,
): string {
  const normalizedUrl = serverUrl.replace(/\/$/, '')
  if (!normalizedUrl) return ''
  const stableUser = userId?.trim()
  if (stableUser) return `${normalizedUrl}|u:${stableUser}`
  if (token) return `${normalizedUrl}|t:${shortSha256Hex(token, 16)}`
  return `${normalizedUrl}|anon`
}

export function pendingHabitLogsStorageKey(
  serverUrl: string,
  userId: string | null | undefined,
  token: string,
): string {
  const bucket = habitLogStorageBucket(serverUrl, userId, token)
  return bucket ? `${PENDING_HABIT_LOGS_KEY_PREFIX}${bucket}` : ''
}

function tokenFallbackHabitLogBucket(serverUrl: string, token: string): string {
  const normalizedUrl = serverUrl.replace(/\/$/, '')
  if (!normalizedUrl || !token) return ''
  return `${normalizedUrl}|t:${shortSha256Hex(token, 16)}`
}

function migratePersistedHabitLogBucket(fromBucket: string, toBucket: string): number {
  if (!fromBucket || !toBucket || fromBucket === toBucket) return 0
  const fromEntries = readPersistedHabitLogs(fromBucket)
  const keys = Object.keys(fromEntries)
  if (keys.length === 0) return 0
  try {
    const merged = readPersistedHabitLogs(toBucket)
    for (const [key, intent] of Object.entries(fromEntries)) {
      const existing = merged[key]
      if (!existing || intent.updatedAt > existing.updatedAt) {
        merged[key] = intent
      }
    }
    localStorage.setItem(`${PENDING_HABIT_LOGS_KEY_PREFIX}${toBucket}`, JSON.stringify(merged))
    localStorage.removeItem(`${PENDING_HABIT_LOGS_KEY_PREFIX}${fromBucket}`)
    return keys.length
  } catch {
    return 0
  }
}

function clearPersistedHabitLogBucket(bucket: string) {
  if (!bucket) return
  try {
    localStorage.removeItem(`${PENDING_HABIT_LOGS_KEY_PREFIX}${bucket}`)
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

interface PersistedHabitLogIntent {
  habitId: string
  day: string
  count: number
  updatedAt: number
  intentVersion: string
}

let persistedIntentSeq = 0
function nextIntentVersion(): string {
  return `${Date.now()}-${++persistedIntentSeq}`
}

function readPersistedHabitLogs(source: string): Record<string, PersistedHabitLogIntent> {
  if (!source) return {}
  try {
    const raw = localStorage.getItem(`${PENDING_HABIT_LOGS_KEY_PREFIX}${source}`)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const result: Record<string, PersistedHabitLogIntent> = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (
        value
        && typeof value === 'object'
        && typeof (value as PersistedHabitLogIntent).habitId === 'string'
        && typeof (value as PersistedHabitLogIntent).day === 'string'
        && typeof (value as PersistedHabitLogIntent).count === 'number'
      ) {
        const rawIntent = value as Partial<PersistedHabitLogIntent>
        const updatedAt = typeof rawIntent.updatedAt === 'number' ? rawIntent.updatedAt : 0
        result[key] = {
          habitId: rawIntent.habitId!,
          day: rawIntent.day!,
          count: rawIntent.count!,
          updatedAt,
          intentVersion: typeof rawIntent.intentVersion === 'string'
            ? rawIntent.intentVersion
            : `legacy-${updatedAt}`,
        }
      }
    }
    return result
  } catch {
    return {}
  }
}

function writePersistedHabitLog(source: string, key: string, intent: PersistedHabitLogIntent) {
  if (!source) return
  try {
    const current = readPersistedHabitLogs(source)
    current[key] = intent
    localStorage.setItem(`${PENDING_HABIT_LOGS_KEY_PREFIX}${source}`, JSON.stringify(current))
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

function deletePersistedHabitLogIfMatching(source: string, key: string, expectedIntentVersion: string) {
  if (!source) return
  try {
    const current = readPersistedHabitLogs(source)
    const existing = current[key]
    if (!existing || existing.intentVersion !== expectedIntentVersion) return
    delete current[key]
    const storageKey = `${PENDING_HABIT_LOGS_KEY_PREFIX}${source}`
    if (Object.keys(current).length === 0) localStorage.removeItem(storageKey)
    else localStorage.setItem(storageKey, JSON.stringify(current))
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

interface HabitHeatmapRecord {
  heatmap: Heatmap
  windowDays: number
  windowStart: string
  windowEnd: string
  priorStreakTail: number
  revision: number
  seq: number
  fetchedAt: number
}

interface HabitLogQueueEntry {
  habitId: string
  habit: Habit | null
  day: string
  isTodayAction: boolean
  isReplay: boolean
  confirmedCount: number | null
  desiredCount: number
  intentVersion: string
  phase: 'idle' | 'checking_context' | 'putting'
  contextCheckToken: number
  inFlightCount?: number
  retryCount: number
  timer?: number
  flushRequested?: boolean
  abortOnDefer?: boolean
  drainPromise?: Promise<boolean>
  resolveDrain?: (flushed: boolean) => void
}

interface SetHabitCountOptions {
  knownBaselineCount?: number
  isTodayAction?: boolean
  requireFullHistory?: boolean
}

function sameEntryChildren(a?: Entry[], b?: Entry[]): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const left = a[i]
    const right = b[i]
    if (
      left.id !== right.id
      || left.version !== right.version
      || left.status !== right.status
      || left.title !== right.title
      || left.sort_order !== right.sort_order
      || left.deleted_at !== right.deleted_at
    ) {
      return false
    }
  }
  return true
}

const scopes: Scope[] = ['day','week','month','year']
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

const title = (value: string) => value[0].toUpperCase()+value.slice(1)

export default function App() {
  return (
    <I18nProvider>
      <AppContent />
    </I18nProvider>
  )
}

function AppContent() {
  const { locale, t } = useI18n()
  const journal = useJournal()
  useEffect(() => {
    ensureChineseFontsLoaded(journal.connection?.url)
  }, [journal.connection?.url])
  const today = () => journal.today
  const { api, scope, date, entries, habits, focus } = journal
  const [page, setPage] = useState<'timeline'|'habits'>('timeline')
  const [journalEnterDir, setJournalEnterDir] = useState<'left' | 'right' | null>(null)
  const [habitsCoverEnterMode, setHabitsCoverEnterMode] = useState<'from-journal' | 'from-detail' | null>(null)
  const pageRef = useRef(page)
  pageRef.current = page
  const [tappedHabitId, setTappedHabitId] = useState<string | null>(null)
  const tappedHabitTimerRef = useRef<number | undefined>(undefined)
  const changeScope = (nextScope: Scope) => {
    if (nextScope !== scope) {
      setJournalEnterDir(SCOPE_RANK[nextScope] > SCOPE_RANK[scope] ? 'right' : 'left')
    }
    journal.setScope(nextScope)
  }
  const closeHabitDetail = () => {
    flushAllPendingHabitLogs()
    setHabitsCoverEnterMode('from-detail')
    setSelectedHabitId(null)
  }
  const navigatePage = (next: 'timeline' | 'habits') => {
    if (next === pageRef.current) return
    if (next === 'timeline') {
      flushAllPendingHabitLogs()
      setSelectedHabitId(null)
      setHabitsCoverEnterMode(null)
      setJournalEnterDir('left')
    } else {
      setHabitsCoverEnterMode('from-journal')
    }
    setPage(next)
  }
  const [theme, setTheme] = useState<ThemeId>(() => loadTheme())
  useEffect(() => {
    applyTheme(theme)
  }, [theme])
  const handleSelectTheme = (next: ThemeId) => {
    setTheme(next)
    saveTheme(next)
    applyTheme(next)
  }
  const [settings, setSettings] = useState(!journal.connection)
  const handleBack = useEffectEvent(() => {
    if (drag.cancel()) return
    // The last modal is painted on top. Reuse its close action for draft checks.
    const close = Array.from(document.querySelectorAll<HTMLButtonElement>('.modal-close, [data-modal-close]')).at(-1)
    if (close) {
      close.click()
    } else if (page === 'habits' && selectedHabitId) {
      closeHabitDetail()
    } else if (page !== 'timeline') {
      navigatePage('timeline')
    } else {
      flushAllPendingHabitLogs({ urgent: true })
      void NativeApp.minimizeApp()
    }
  })

  useEffect(() => {
    if (Capacitor.getPlatform() !== 'android') return
    const backListener = NativeApp.addListener('backButton', () => handleBack())
    const stateListener = NativeApp.addListener('appStateChange', state => {
      if (state && !state.isActive) flushAllPendingHabitLogs({ urgent: true })
    })
    return () => {
      void backListener.then(handle => handle.remove())
      void stateListener.then(handle => handle.remove())
    }
  }, [])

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
  const [localAppVersion, setLocalAppVersion] = useState<AppVersionInfo | null>(null)
  const [availableUpdate, setAvailableUpdate] = useState<AvailableUpdate | null>(null)
  const [updateModalOpen, setUpdateModalOpen] = useState(false)
  const dismissedUpdateCodeRef = useRef<number | null>(null)
  const checkedUpdateConnectionRef = useRef<string | null>(null)
  const updateCheckSeqRef = useRef(0)
  const runUpdateCheck = async (
    targetApi: Api,
    mode: 'auto' | 'manual',
  ): Promise<
    | { stale: true }
    | { stale: false; result: UpdateCheckResult }
    | { stale: false; error: unknown }
  > => {
    const seq = ++updateCheckSeqRef.current
    const checkKey = `${targetApi.connection.url.replace(/\/$/, '')}|${targetApi.connection.token}`
    try {
      const result = await checkForAppUpdate(targetApi)
      if (updateCheckSeqRef.current !== seq) return { stale: true }
      if (result.status === 'up_to_date' || result.status === 'available') {
        checkedUpdateConnectionRef.current = checkKey
        setLocalAppVersion(result.local)
      }
      if (result.status === 'available') {
        if (mode === 'manual' || dismissedUpdateCodeRef.current !== result.update.versionCode) {
          setAvailableUpdate(result.update)
          setUpdateModalOpen(true)
        }
      }
      return { stale: false, result }
    } catch (error) {
      if (updateCheckSeqRef.current !== seq) return { stale: true }
      return { stale: false, error }
    }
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
  const [failure, setFailure] = useState<{ id: number; text: string } | null>(null)
  const failureIdRef = useRef(0)
  const reportFailure = (text: string) => setFailure({ id: ++failureIdRef.current, text })
  const clearFailure = () => setFailure(null)
  const [habitEditor, setHabitEditor] = useState<Habit | 'new' | null>(null)
  const [selectedHabitId, setSelectedHabitId] = useState<string | null>(null)
  const selectedHabitIdRef = useRef<string | null>(selectedHabitId)
  selectedHabitIdRef.current = selectedHabitId
  const [allHabits, setAllHabits] = useState<Habit[]>([])
  const allHabitsRef = useRef<Habit[]>(allHabits)
  allHabitsRef.current = allHabits
  const [heatmapRecords, setHeatmapRecords] = useState<Record<string, HabitHeatmapRecord>>({})
  const heatmapRecordsRef = useRef<Record<string, HabitHeatmapRecord>>(heatmapRecords)
  heatmapRecordsRef.current = heatmapRecords
  const heatmaps = useMemo(() => {
    const out: Record<string, Heatmap> = {}
    for (const [id, rec] of Object.entries(heatmapRecords)) out[id] = rec.heatmap
    return out
  }, [heatmapRecords])
  const todayRef = useRef(journal.today)
  todayRef.current = journal.today
  const habitRevisionRef = useRef(journal.habitRevision)
  habitRevisionRef.current = journal.habitRevision
  const heatmapReqSeqRef = useRef(0)
  const heatmapMinSeqRef = useRef<Map<string, number>>(new Map())
  const inFlightHeatmapSeqsRef = useRef<Map<string, Set<number>>>(new Map())
  const latestHeatmapRequestRef = useRef<Map<string, { seq: number; revision: number; windowEnd: string; days: number; requestedAt: number }>>(new Map())
  const lastHabitHardRevisionRef = useRef(-1)
  const lastHabitFetchTodayRef = useRef('')
  const habitLogQueueRef = useRef<Map<string, HabitLogQueueEntry>>(new Map())
  const dataSource = api?.connection.url.replace(/\/$/, '') ?? ''
  const habitLogBucket = api && journal.contextReady
    ? habitLogStorageBucket(api.connection.url, journal.userId, api.connection.token)
    : ''
  const habitLogBucketRef = useRef(habitLogBucket)
  habitLogBucketRef.current = habitLogBucket
  const [legacyPendingCount, setLegacyPendingCount] = useState(0)

  const trackHeatmapRequestStart = (habitId: string, seq: number) => {
    let set = inFlightHeatmapSeqsRef.current.get(habitId)
    if (!set) {
      set = new Set()
      inFlightHeatmapSeqsRef.current.set(habitId, set)
    }
    set.add(seq)
  }
  const trackHeatmapRequestEnd = (habitId: string, seq: number) => {
    const set = inFlightHeatmapSeqsRef.current.get(habitId)
    if (!set) return
    set.delete(seq)
    if (set.size === 0) inFlightHeatmapSeqsRef.current.delete(habitId)
  }
  const hasInFlightHeatmapOlderThan = (habitId: string, minSeq: number) => {
    const set = inFlightHeatmapSeqsRef.current.get(habitId)
    if (!set) return false
    for (const seq of set) {
      if (seq < minSeq) return true
    }
    return false
  }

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
  useEffect(() => {
    if (!failure) return
    const timer = window.setTimeout(() => {
      setFailure(current => current?.id === failure.id ? null : current)
    }, 4500)
    return () => window.clearTimeout(timer)
  }, [failure])
  useEffect(() => {
    for (const entry of habitLogQueueRef.current.values()) {
      window.clearTimeout(entry.timer)
      const resolve = entry.resolveDrain
      entry.drainPromise = undefined
      entry.resolveDrain = undefined
      resolve?.(false)
    }
    habitLogQueueRef.current.clear()
    heatmapMinSeqRef.current.clear()
    inFlightHeatmapSeqsRef.current.clear()
    latestHeatmapRequestRef.current.clear()
    lastHabitHardRevisionRef.current = -1
    lastHabitFetchTodayRef.current = ''
    setHeatmapRecords({})
    setLegacyPendingCount(0)
  }, [api])

  const hydrateAndReplayPersistedHabitLogs = useEffectEvent((resetRetries = false) => {
    const source = habitLogBucketRef.current
    if (!api || !source || !journal.contextReady || journal.authError) return
    if (journal.userId?.trim() && api.connection.token) {
      const fallbackBucket = tokenFallbackHabitLogBucket(api.connection.url, api.connection.token)
      if (fallbackBucket && fallbackBucket !== source) {
        migratePersistedHabitLogBucket(fallbackBucket, source)
      }
    }
    const legacyBucket = api.connection.url.replace(/\/$/, '')
    if (legacyBucket && legacyBucket !== source) {
      setLegacyPendingCount(Object.keys(readPersistedHabitLogs(legacyBucket)).length)
    } else {
      setLegacyPendingCount(0)
    }
    const persisted = readPersistedHabitLogs(source)
    for (const [key, intent] of Object.entries(persisted)) {
      if (intent.day > todayRef.current) {
        deletePersistedHabitLogIfMatching(source, key, intent.intentVersion)
        continue
      }
      const existing = habitLogQueueRef.current.get(key)
      if (existing) {
        if (resetRetries) existing.retryCount = 0
        if (navigator.onLine && existing.phase === 'idle' && existing.timer === undefined) {
          void flushHabitLogKey(key)
        }
        continue
      }
      const knownHabit = allHabitsRef.current.find(h => h.id === intent.habitId) ?? null
      const entry: HabitLogQueueEntry = {
        habitId: intent.habitId,
        habit: knownHabit,
        day: intent.day,
        isTodayAction: false,
        isReplay: true,
        confirmedCount: null,
        desiredCount: intent.count,
        intentVersion: intent.intentVersion,
        phase: 'idle',
        contextCheckToken: 0,
        retryCount: 0,
      }
      habitLogQueueRef.current.set(key, entry)
      if (intent.day === todayRef.current) {
        setAllHabits(prev => prev.map(item => item.id === intent.habitId ? { ...item, count: intent.count } : item))
      }
      if (knownHabit) {
        setHeatmapRecords(prev => {
          const rec = prev[intent.habitId]
          if (!rec || rec.windowDays <= 0) return prev
          return {
            ...prev,
            [intent.habitId]: {
              ...rec,
              heatmap: applyLogToHeatmap(
                rec.heatmap,
                knownHabit,
                intent.day,
                intent.count,
                todayRef.current,
                { windowStart: rec.windowStart, priorStreakTail: rec.priorStreakTail },
              ),
            },
          }
        })
      }
      journal.patchHabitCount(intent.habitId, intent.day, intent.count)
      if (navigator.onLine) {
        void flushHabitLogKey(key)
      }
    }
  })

  useEffect(() => {
    if (!api || !habitLogBucket || !journal.contextReady || journal.authError) return
    hydrateAndReplayPersistedHabitLogs(false)
    const onOnline = () => {
      hydrateAndReplayPersistedHabitLogs(true)
    }
    window.addEventListener('online', onOnline)
    return () => {
      window.removeEventListener('online', onOnline)
    }
  }, [api, habitLogBucket, journal.contextReady, journal.authError])

  useEffect(() => {
    if (dateKey(date) !== journal.today || habits.length === 0) return
    const todayStr = journal.today
    const counts = new Map(habits.map(item => [item.id, item.count]))
    setAllHabits(prev => {
      let changed = false
      const next = prev.map(item => {
        if (habitLogQueueRef.current.has(`${item.id}:${todayStr}`)) return item
        if (!counts.has(item.id)) return item
        const nextCount = counts.get(item.id)
        if (item.count === nextCount) return item
        changed = true
        return { ...item, count: nextCount }
      })
      return changed ? next : prev
    })
  }, [date, journal.today, habits])

  const commitHeatmapResponse = useEffectEvent((
    habit: Pick<Habit, 'id' | 'daily_goal' | 'repeat_days'>,
    days: number,
    fetchToday: string,
    revision: number,
    seq: number,
    rawHeatmap: Heatmap,
  ) => {
    if (fetchToday !== todayRef.current) return
    const minSeq = heatmapMinSeqRef.current.get(habit.id) ?? 0
    if (seq < minSeq) {
      // Stale heatmap fetched before a confirmed PUT: reject it and refresh if no newer fetch is active.
      const latestReq = latestHeatmapRequestRef.current.get(habit.id)
      const existingRec = heatmapRecordsRef.current[habit.id]
      const hasNewerFetch = (latestReq && latestReq.seq >= minSeq) || (existingRec && existingRec.seq >= minSeq)
      if (!hasNewerFetch && pageRef.current === 'habits') {
        const fullHabit = allHabitsRef.current.find(h => h.id === habit.id)
        if (fullHabit) void reconcileHabitFromServer(fullHabit, fetchToday)
      }
      return
    }
    const windowStart = dateKey(addDays(parseDate(fetchToday), -(days - 1)))
    const priorStreakTail = computePriorStreakTail(rawHeatmap, habit, fetchToday, windowStart)
    setHeatmapRecords(prev => {
      const current = prev[habit.id]
      if (current && current.windowEnd === fetchToday) {
        if (current.revision > revision) return prev
        if (current.revision === revision && (current.seq > seq || current.windowDays > days)) {
          return prev
        }
      }
      let nextHeatmap = rawHeatmap
      for (const queued of habitLogQueueRef.current.values()) {
        if (queued.habitId === habit.id) {
          nextHeatmap = applyLogToHeatmap(
            nextHeatmap,
            habit,
            queued.day,
            queued.desiredCount,
            fetchToday,
            { windowStart, priorStreakTail },
          )
        }
      }
      return {
        ...prev,
        [habit.id]: {
          heatmap: nextHeatmap,
          windowDays: days,
          windowStart,
          windowEnd: fetchToday,
          priorStreakTail,
          revision,
          seq,
          fetchedAt: Date.now(),
        },
      }
    })
  })

  useEffect(() => {
    if (!api || page !== 'habits' || journal.authError || !navigator.onLine || !journal.contextReady) return
    if (api.isRateLimited()) {
      journal.queueRateLimitRecovery({ habits: true })
      return
    }
    let active = true
    const fetchToday = journal.today
    const revision = journal.habitRevision
    const isHardRefresh = lastHabitHardRevisionRef.current !== revision || lastHabitFetchTodayRef.current !== fetchToday
    lastHabitHardRevisionRef.current = revision
    lastHabitFetchTodayRef.current = fetchToday
    const load = async () => {
      try {
        const [list, all] = await Promise.all([
          api.request<Habit[]>(`/api/habits?date=${fetchToday}`),
          api.request<Habit[]>('/api/habits?includePaused=1'),
        ])
        if (!active || fetchToday !== todayRef.current) return
        const counts = new Map(list.map(item => [item.id, item.count]))
        const nextHabits = all.map(item => {
          for (const queued of habitLogQueueRef.current.values()) {
            if (queued.habitId === item.id && !queued.habit) {
              queued.habit = item
            }
          }
          const queuedToday = habitLogQueueRef.current.get(`${item.id}:${fetchToday}`)
          return {
            ...item,
            count: queuedToday ? queuedToday.desiredCount : counts.get(item.id),
          }
        })
        setAllHabits(nextHabits)
        const activeIds = new Set(all.map(item => item.id))
        setHeatmapRecords(prev => {
          let changed = false
          const next: Record<string, HabitHeatmapRecord> = {}
          for (const [id, rec] of Object.entries(prev)) {
            if (activeIds.has(id)) next[id] = rec
            else changed = true
          }
          return changed ? next : prev
        })

        const now = Date.now()
        const tasks = all.map(async item => {
          const desiredDays = item.id === selectedHabitIdRef.current ? DETAIL_HEATMAP_DAYS : COVER_HEATMAP_DAYS
          const minSeq = heatmapMinSeqRef.current.get(item.id) ?? 0
          const existingRec = heatmapRecordsRef.current[item.id]
          if (
            !isHardRefresh
            && existingRec
            && existingRec.seq >= minSeq
            && existingRec.windowEnd === fetchToday
            && existingRec.windowDays >= desiredDays
            && now - existingRec.fetchedAt < HEATMAP_FOREGROUND_COOLDOWN_MS
          ) {
            return
          }
          const existingReq = latestHeatmapRequestRef.current.get(item.id)
          const reqInFlight = existingReq ? (inFlightHeatmapSeqsRef.current.get(item.id)?.has(existingReq.seq) ?? false) : false
          if (
            existingReq
            && existingReq.seq >= minSeq
            && existingReq.windowEnd === fetchToday
            && existingReq.revision === revision
            && existingReq.days >= desiredDays
            && (reqInFlight || isHardRefresh || now - existingReq.requestedAt < HEATMAP_FOREGROUND_COOLDOWN_MS)
          ) {
            return
          }
          const seq = ++heatmapReqSeqRef.current
          latestHeatmapRequestRef.current.set(item.id, { seq, revision, windowEnd: fetchToday, days: desiredDays, requestedAt: now })
          trackHeatmapRequestStart(item.id, seq)
          try {
            const hm = await api.request<Heatmap>(`/api/habits/${item.id}/heatmap?days=${desiredDays}`)
            if (!active || fetchToday !== todayRef.current) return
            commitHeatmapResponse(item, desiredDays, fetchToday, revision, seq, hm)
          } catch (error) {
            const latest = latestHeatmapRequestRef.current.get(item.id)
            if (latest?.seq === seq) latestHeatmapRequestRef.current.delete(item.id)
            throw error
          } finally {
            trackHeatmapRequestEnd(item.id, seq)
          }
        })
        const results = await Promise.allSettled(tasks)
        if (!active) return
        const failures = results.filter((res): res is PromiseRejectedResult => res.status === 'rejected')
        if (failures.some(res => res.reason instanceof ApiError && res.reason.status === 429)) {
          journal.queueRateLimitRecovery({ habits: true })
        }
        const firstFailure = failures[0]
        if (firstFailure) {
          reportFailure(firstFailure.reason instanceof Error ? firstFailure.reason.message : t.habitsLoadError)
        }
      } catch (error) {
        if (error instanceof ApiError && error.status === 429) {
          journal.queueRateLimitRecovery({ habits: true })
        }
        if (active) reportFailure(error instanceof Error ? error.message : t.habitsLoadError)
      }
    }
    void load()
    return () => { active = false }
  }, [api, page, journal.today, journal.habitRevision, journal.habitForegroundSyncSeq, journal.authError, journal.contextReady])

  useEffect(() => {
    if (!api || page !== 'habits' || !selectedHabitId || journal.authError || !navigator.onLine || !journal.contextReady) return
    if (api.isRateLimited()) {
      journal.queueRateLimitRecovery({ habits: true })
      return
    }
    const targetId = selectedHabitId
    const fetchToday = journal.today
    const revision = journal.habitRevision
    const minSeq = heatmapMinSeqRef.current.get(targetId) ?? 0
    const existingRecord = heatmapRecordsRef.current[targetId]
    if (
      existingRecord
      && existingRecord.seq >= minSeq
      && existingRecord.windowEnd === fetchToday
      && existingRecord.revision === revision
      && existingRecord.windowDays >= DETAIL_HEATMAP_DAYS
    ) {
      return
    }
    const existingReq = latestHeatmapRequestRef.current.get(targetId)
    if (
      existingReq
      && existingReq.seq >= minSeq
      && existingReq.windowEnd === fetchToday
      && existingReq.revision === revision
      && existingReq.days >= DETAIL_HEATMAP_DAYS
    ) {
      return
    }
    let active = true
    const seq = ++heatmapReqSeqRef.current
    latestHeatmapRequestRef.current.set(targetId, { seq, revision, windowEnd: fetchToday, days: DETAIL_HEATMAP_DAYS, requestedAt: Date.now() })
    trackHeatmapRequestStart(targetId, seq)
    const loadDetailHeatmap = async () => {
      try {
        const full = await api.request<Heatmap>(`/api/habits/${targetId}/heatmap?days=${DETAIL_HEATMAP_DAYS}`)
        if (!active || fetchToday !== todayRef.current) return
        const habit = allHabitsRef.current.find(h => h.id === targetId) ?? {
          id: targetId,
          daily_goal: 1,
          repeat_days: '[1,2,3,4,5,6,7]',
        }
        commitHeatmapResponse(habit, DETAIL_HEATMAP_DAYS, fetchToday, revision, seq, full)
      } catch (error) {
        const latest = latestHeatmapRequestRef.current.get(targetId)
        if (latest?.seq === seq) latestHeatmapRequestRef.current.delete(targetId)
        if (error instanceof ApiError && error.status === 429) {
          journal.queueRateLimitRecovery({ habits: true })
        }
        if (active) reportFailure(error instanceof Error ? error.message : t.habitsHistoryLoadError)
      } finally {
        trackHeatmapRequestEnd(targetId, seq)
      }
    }
    void loadDetailHeatmap()
    return () => { active = false }
  }, [api, page, selectedHabitId, journal.today, journal.habitRevision, journal.authError, journal.contextReady])
  useEffect(() => {
    if (!isAndroidUpdaterSupported()) return
    let active = true
    void getLocalAppVersion()
      .then(info => { if (active && info) setLocalAppVersion(info) })
      .catch(() => {})
    return () => { active = false }
  }, [])
  useEffect(() => {
    if (!isAndroidUpdaterSupported() || !api || !journal.connected || journal.authError) return
    const checkKey = `${api.connection.url.replace(/\/$/, '')}|${api.connection.token}`
    if (checkedUpdateConnectionRef.current === checkKey) return
    void runUpdateCheck(api, 'auto')
    return () => { updateCheckSeqRef.current += 1 }
  }, [api, journal.connected, journal.authError])
  const applyLocalHabitCount = (habit: Habit, day: string, nextCount: number) => {
    const currentToday = todayRef.current
    if (day === currentToday) {
      setAllHabits(prev => prev.map(item => item.id === habit.id ? { ...item, count: nextCount } : item))
    }
    setHeatmapRecords(prev => {
      const existing = prev[habit.id]
      // Never synthesize fake streak metadata before a real heatmap window has loaded.
      if (!existing || existing.windowDays <= 0) return prev
      return {
        ...prev,
        [habit.id]: {
          ...existing,
          heatmap: applyLogToHeatmap(
            existing.heatmap,
            habit,
            day,
            nextCount,
            currentToday,
            { windowStart: existing.windowStart, priorStreakTail: existing.priorStreakTail },
          ),
        },
      }
    })
    journal.patchHabitCount(habit.id, day, nextCount)
  }

  const reconcileHabitFromServer = useEffectEvent(async (habit: Habit, day: string) => {
    if (!api || !mounted.current || !navigator.onLine || journal.authError) return
    const fetchToday = todayRef.current
    const revision = habitRevisionRef.current
    const existing = heatmapRecordsRef.current[habit.id]
    const cutoff14 = dateKey(addDays(parseDate(fetchToday), -(COVER_HEATMAP_DAYS - 1)))
    const days = habit.id === selectedHabitIdRef.current || (existing?.windowDays ?? 0) >= DETAIL_HEATMAP_DAYS || day < cutoff14
      ? DETAIL_HEATMAP_DAYS
      : COVER_HEATMAP_DAYS
    const seq = ++heatmapReqSeqRef.current
    latestHeatmapRequestRef.current.set(habit.id, { seq, revision, windowEnd: fetchToday, days, requestedAt: Date.now() })
    trackHeatmapRequestStart(habit.id, seq)
    try {
      const fresh = await api.request<Heatmap>(`/api/habits/${habit.id}/heatmap?days=${days}`)
      if (!mounted.current || fetchToday !== todayRef.current) return
      commitHeatmapResponse(habit, days, fetchToday, revision, seq, fresh)
      if (!habitLogQueueRef.current.has(`${habit.id}:${day}`)) {
        const serverCount = fresh.logs.find(log => log.date === day)?.count ?? 0
        if (day === fetchToday) {
          setAllHabits(prev => prev.map(item => {
            if (item.id !== habit.id) return item
            if (item.count === undefined && serverCount === 0) return item
            return { ...item, count: serverCount }
          }))
        }
        journal.patchHabitCount(habit.id, day, serverCount)
      }
    } catch {
      const latest = latestHeatmapRequestRef.current.get(habit.id)
      if (latest?.seq === seq) latestHeatmapRequestRef.current.delete(habit.id)
    } finally {
      trackHeatmapRequestEnd(habit.id, seq)
    }
  })

  const dispatchHabitLogPut = useEffectEvent(async (key: string, entry: HabitLogQueueEntry): Promise<void> => {
    if (!api) return
    const settleDrain = (flushed: boolean) => {
      const resolve = entry.resolveDrain
      entry.drainPromise = undefined
      entry.resolveDrain = undefined
      entry.abortOnDefer = false
      resolve?.(flushed)
    }
    const finishQueueEntry = () => {
      if (habitLogQueueRef.current.get(key) === entry) {
        habitLogQueueRef.current.delete(key)
      }
      settleDrain(true)
    }

    const sentCount = entry.desiredCount
    const sentVersion = entry.intentVersion
    if (entry.confirmedCount !== null && sentCount === entry.confirmedCount) {
      entry.phase = 'idle'
      deletePersistedHabitLogIfMatching(habitLogBucketRef.current, key, sentVersion)
      finishQueueEntry()
      return
    }

    entry.phase = 'putting'
    entry.inFlightCount = sentCount
    entry.flushRequested = false

    const mutation = journal.beginHabitLogMutation()
    try {
      const saved = await api.request<{ habit_id: string; date: string; count: number }>(
        `/api/habits/${entry.habitId}/logs/${entry.day}`,
        'PUT',
        { count: sentCount },
        { keepalive: true },
      )
      mutation.succeed()
      entry.phase = 'idle'
      entry.inFlightCount = undefined
      entry.retryCount = 0
      const confirmed = typeof saved?.count === 'number' ? saved.count : sentCount
      entry.confirmedCount = confirmed

      const minSeq = ++heatmapReqSeqRef.current
      heatmapMinSeqRef.current.set(entry.habitId, minSeq)
      const resolvedHabit = entry.habit ?? allHabitsRef.current.find(h => h.id === entry.habitId) ?? null
      if (resolvedHabit) entry.habit = resolvedHabit
      const needsHeatmapRefresh =
        pageRef.current === 'habits'
        && (!heatmapRecordsRef.current[entry.habitId] || hasInFlightHeatmapOlderThan(entry.habitId, minSeq))

      if (entry.desiredCount !== entry.confirmedCount) {
        // User tapped again while PUT was in flight: preserve newer persisted intent and serialize next round!
        if (entry.flushRequested || !mounted.current || document.visibilityState === 'hidden') {
          void flushHabitLogKey(key, { urgent: !mounted.current || document.visibilityState === 'hidden' })
        } else {
          entry.timer = window.setTimeout(() => {
            void flushHabitLogKey(key)
          }, HABIT_CHECKIN_DEBOUNCE_MS)
        }
        return
      }
      // Only remove persisted intent if no newer write replaced it during this PUT.
      deletePersistedHabitLogIfMatching(habitLogBucketRef.current, key, sentVersion)
      const wasReplay = entry.isReplay
      finishQueueEntry()
      if (mounted.current) {
        journal.patchHabitCount(entry.habitId, entry.day, confirmed)
        clearFailure()
        if (needsHeatmapRefresh && resolvedHabit) {
          void reconcileHabitFromServer(resolvedHabit, entry.day)
        } else if (wasReplay) {
          journal.refreshHabits()
          void journal.refresh()
        }
      }
    } catch (error) {
      mutation.fail()
      entry.phase = 'idle'
      entry.inFlightCount = undefined

      if (!mounted.current) {
        // Preserve persisted intent in localStorage when a request aborts during unload/unmount.
        if (habitLogQueueRef.current.get(key) === entry) {
          habitLogQueueRef.current.delete(key)
        }
        settleDrain(false)
        return
      }

      const isRateLimit = error instanceof ApiError && error.status === 429
      const isNonRetryable4xx = error instanceof ApiError && error.status >= 400 && error.status < 500 && !isRateLimit
      const hasNewerClick = entry.desiredCount !== sentCount || entry.intentVersion !== sentVersion

      if (hasNewerClick && !isNonRetryable4xx && mounted.current) {
        if (entry.confirmedCount !== null && entry.desiredCount === entry.confirmedCount) {
          deletePersistedHabitLogIfMatching(habitLogBucketRef.current, key, entry.intentVersion)
          finishQueueEntry()
          if (!isRateLimit) {
            const targetHabit = entry.habit ?? allHabitsRef.current.find(h => h.id === entry.habitId)
            if (targetHabit) void reconcileHabitFromServer(targetHabit, entry.day)
          }
          return
        }
        const retryDelayMs = isRateLimit
          ? Math.max(1000, api.getRateLimitRemainingMs(), (error.retryAfter ?? 60) * 1000)
          : HABIT_CHECKIN_DEBOUNCE_MS
        if (entry.flushRequested && !isRateLimit) {
          void flushHabitLogKey(key)
        } else {
          entry.timer = window.setTimeout(() => {
            void flushHabitLogKey(key)
          }, retryDelayMs)
          if (entry.abortOnDefer) settleDrain(false)
        }
        return
      }

      if (entry.isReplay && !isNonRetryable4xx && mounted.current) {
        // Preserve persisted replay intent across transient failures; retry with capped backoff or on reconnect.
        if (navigator.onLine && entry.retryCount < MAX_REPLAY_AUTO_RETRIES) {
          const backoffMs = isRateLimit
            ? Math.max(2000, api.getRateLimitRemainingMs(), (error.retryAfter ?? 60) * 1000)
            : Math.min(MAX_REPLAY_BACKOFF_MS, 2000 * (2 ** entry.retryCount))
          entry.retryCount++
          entry.timer = window.setTimeout(() => {
            entry.timer = undefined
            void flushHabitLogKey(key)
          }, backoffMs)
          if (entry.abortOnDefer) settleDrain(false)
        } else {
          settleDrain(false)
        }
        return
      }

      const rollbackCount = entry.confirmedCount
      const failedHabit = entry.habit ?? allHabitsRef.current.find(h => h.id === entry.habitId) ?? null
      const failedDay = entry.day
      const wasReplay = entry.isReplay
      deletePersistedHabitLogIfMatching(habitLogBucketRef.current, key, sentVersion)
      finishQueueEntry()
      if (mounted.current) {
        if (rollbackCount !== null && failedHabit) {
          applyLocalHabitCount(failedHabit, failedDay, rollbackCount)
        }
        if (!wasReplay) {
          if (isRateLimit) {
            reportFailure(t.habitsRateLimitShort)
          } else {
            reportFailure(error instanceof Error ? error.message : t.habitsCheckInSaveError)
          }
        }
        if (!isRateLimit) {
          if (failedHabit) {
            void reconcileHabitFromServer(failedHabit, failedDay)
          } else {
            journal.refreshHabits()
            void journal.refresh({ force: true, resources: ['habits'] })
          }
        }
      }
    }
  })

  const flushHabitLogKey = useEffectEvent(async (
    key: string,
    options?: { urgent?: boolean; abortIfDeferred?: boolean },
  ): Promise<boolean> => {
    const entry = habitLogQueueRef.current.get(key)
    if (!entry) return true
    if (entry.timer !== undefined) {
      window.clearTimeout(entry.timer)
      entry.timer = undefined
    }
    if (!api) return false
    if (options?.abortIfDeferred) entry.abortOnDefer = true
    if (!entry.drainPromise) {
      entry.drainPromise = new Promise<boolean>(resolve => { entry.resolveDrain = resolve })
    }
    const settleDrain = (flushed: boolean) => {
      const resolve = entry.resolveDrain
      entry.drainPromise = undefined
      entry.resolveDrain = undefined
      entry.abortOnDefer = false
      resolve?.(flushed)
    }
    const finishQueueEntry = () => {
      if (habitLogQueueRef.current.get(key) === entry) {
        habitLogQueueRef.current.delete(key)
      }
      settleDrain(true)
    }

    if (entry.phase === 'putting') {
      // Strictly single-flight: never dispatch a concurrent second PUT while one is already in flight.
      // The latest desiredCount is already persisted in localStorage; wait for the in-flight PUT to finish
      // (or replay durably on next launch if the process is terminated).
      entry.flushRequested = true
      return entry.drainPromise
    }

    if (entry.confirmedCount !== null && entry.desiredCount === entry.confirmedCount) {
      entry.phase = 'idle'
      entry.contextCheckToken++
      deletePersistedHabitLogIfMatching(habitLogBucketRef.current, key, entry.intentVersion)
      finishQueueEntry()
      return true
    }

    // Never bypass an active 429 cooldown even on urgent background/pagehide flushes:
    // keep the persisted intent intact in localStorage and schedule retry after Retry-After expires.
    if (api.isRateLimited()) {
      if (entry.phase === 'checking_context') {
        entry.contextCheckToken++
        entry.phase = 'idle'
      }
      const waitMs = Math.max(1000, api.getRateLimitRemainingMs())
      entry.timer = window.setTimeout(() => {
        entry.timer = undefined
        void flushHabitLogKey(key)
      }, waitMs)
      if (options?.abortIfDeferred || entry.abortOnDefer) {
        settleDrain(false)
        return false
      }
      return entry.drainPromise
    }

    if (entry.phase === 'checking_context') {
      if (options?.urgent) {
        // No PUT is in flight yet: supersede the pending context check and immediately send single keepalive PUT.
        entry.contextCheckToken++
        if (entry.isTodayAction && journal.timeZone && dateKeyInTimeZone(Date.now(), journal.timeZone) !== entry.day) {
          entry.phase = 'idle'
          deletePersistedHabitLogIfMatching(habitLogBucketRef.current, key, entry.intentVersion)
          finishQueueEntry()
          if (mounted.current && entry.confirmedCount !== null && entry.habit) {
            applyLocalHabitCount(entry.habit, entry.day, entry.confirmedCount)
            reportFailure(t.habitsDateUpdated)
          }
          void journal.syncContext()
          return true
        }
        await dispatchHabitLogPut(key, entry)
        return !habitLogQueueRef.current.has(key)
      }
      entry.flushRequested = true
      return entry.drainPromise
    }

    // Check synchronously if server timezone already crossed midnight before sending a "today" check-in.
    if (entry.isTodayAction && journal.timeZone && dateKeyInTimeZone(Date.now(), journal.timeZone) !== entry.day) {
      deletePersistedHabitLogIfMatching(habitLogBucketRef.current, key, entry.intentVersion)
      finishQueueEntry()
      if (mounted.current && entry.confirmedCount !== null && entry.habit) {
        applyLocalHabitCount(entry.habit, entry.day, entry.confirmedCount)
        reportFailure(t.habitsDateUpdated)
      }
      void journal.syncContext()
      return true
    }

    // Confirm server's current date before committing a "today" check-in when not in urgent unload flush.
    if (entry.isTodayAction && !options?.urgent) {
      entry.phase = 'checking_context'
      const myToken = ++entry.contextCheckToken
      const serverToday = await journal.confirmServerToday()
      if (entry.contextCheckToken !== myToken) {
        return entry.drainPromise ?? !habitLogQueueRef.current.has(key)
      }
      if (!serverToday) {
        entry.phase = 'idle'
        if (api.isRateLimited()) {
          const waitMs = Math.max(1000, api.getRateLimitRemainingMs())
          entry.timer = window.setTimeout(() => {
            entry.timer = undefined
            void flushHabitLogKey(key)
          }, waitMs)
          if (options?.abortIfDeferred || entry.abortOnDefer) {
            settleDrain(false)
            return false
          }
        } else if (
          mounted.current
          && navigator.onLine
          && !journal.authError
          && entry.retryCount < MAX_REPLAY_AUTO_RETRIES
        ) {
          const backoffMs = Math.min(MAX_REPLAY_BACKOFF_MS, 2000 * (2 ** entry.retryCount))
          entry.retryCount++
          entry.timer = window.setTimeout(() => {
            entry.timer = undefined
            void flushHabitLogKey(key)
          }, backoffMs)
          if (options?.abortIfDeferred || entry.abortOnDefer) {
            settleDrain(false)
            return false
          }
        } else {
          settleDrain(false)
          return false
        }
        return entry.drainPromise ?? false
      }
      if (serverToday !== entry.day) {
        entry.phase = 'idle'
        deletePersistedHabitLogIfMatching(habitLogBucketRef.current, key, entry.intentVersion)
        finishQueueEntry()
        if (mounted.current && entry.confirmedCount !== null && entry.habit) {
          applyLocalHabitCount(entry.habit, entry.day, entry.confirmedCount)
          reportFailure(t.habitsDateUpdated)
        }
        return true
      }
      entry.retryCount = 0
      if (api.isRateLimited()) {
        entry.phase = 'idle'
        const waitMs = Math.max(1000, api.getRateLimitRemainingMs())
        entry.timer = window.setTimeout(() => {
          entry.timer = undefined
          void flushHabitLogKey(key)
        }, waitMs)
        if (options?.abortIfDeferred || entry.abortOnDefer) {
          settleDrain(false)
          return false
        }
        return entry.drainPromise ?? false
      }
    }

    await dispatchHabitLogPut(key, entry)
    return !habitLogQueueRef.current.has(key)
  })

  const flushAllPendingHabitLogs = useEffectEvent((options?: { urgent?: boolean }) => {
    for (const key of [...habitLogQueueRef.current.keys()]) {
      void flushHabitLogKey(key, options)
    }
  })

  useEffect(() => {
    mounted.current = true
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') flushAllPendingHabitLogs({ urgent: true })
    }
    const onPageHide = () => {
      flushAllPendingHabitLogs({ urgent: true })
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('pagehide', onPageHide)
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('pagehide', onPageHide)
      flushAllPendingHabitLogs({ urgent: true })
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

  const setHabitCountOptimistic = (
    habit: Habit,
    day: string,
    nextCount: number,
    options?: SetHabitCountOptions,
  ) => {
    if (!api || habit.archived || !journal.contextReady) return
    if (api.isRateLimited()) {
      const remainSec = Math.max(1, Math.ceil(api.getRateLimitRemainingMs() / 1000))
      reportFailure(t.habitsRateLimitRetry(remainSec))
      return
    }
    const currentToday = todayRef.current
    const isTodayAction = options?.isTodayAction ?? (day === currentToday)
    if (isTodayAction && journal.timeZone && dateKeyInTimeZone(Date.now(), journal.timeZone) !== currentToday) {
      void journal.syncContext()
      reportFailure(t.habitsDateUpdated)
      return
    }
    const clamped = Math.max(0, Math.min(10000, nextCount))
    const key = `${habit.id}:${day}`
    const existing = habitLogQueueRef.current.get(key)
    const record = heatmapRecordsRef.current[habit.id]
    const heatmapCoversDay = !!record && record.windowDays > 0 && day >= record.windowStart && day <= record.windowEnd
    const hasFullHistoryForDay = !!record && record.windowDays >= DETAIL_HEATMAP_DAYS && day >= record.windowStart && day <= record.windowEnd

    if (!existing) {
      if (options?.requireFullHistory && !hasFullHistoryForDay) return
      const hasKnownBaseline =
        options?.knownBaselineCount !== undefined
        || (day === currentToday && habit.count !== undefined)
        || heatmapCoversDay
      if (!hasKnownBaseline) return
    }

    applyLocalHabitCount(habit, day, clamped)

    if (existing) {
      existing.habit = habit
      existing.desiredCount = clamped
      existing.isReplay = false
      existing.isTodayAction = isTodayAction
      if (existing.confirmedCount !== null && clamped === existing.confirmedCount && existing.phase === 'idle') {
        deletePersistedHabitLogIfMatching(habitLogBucketRef.current, key, existing.intentVersion)
      } else {
        const version = nextIntentVersion()
        existing.intentVersion = version
        writePersistedHabitLog(habitLogBucketRef.current, key, {
          habitId: habit.id,
          day,
          count: clamped,
          updatedAt: Date.now(),
          intentVersion: version,
        })
      }
      if (existing.phase === 'idle') {
        if (existing.timer !== undefined) window.clearTimeout(existing.timer)
        existing.timer = window.setTimeout(() => {
          void flushHabitLogKey(key)
        }, HABIT_CHECKIN_DEBOUNCE_MS)
      }
      return
    }

    const confirmedCount = options?.knownBaselineCount
      ?? (day === currentToday
        ? (habit.count ?? record?.heatmap.logs.find(log => log.date === day)?.count ?? 0)
        : (record?.heatmap.logs.find(log => log.date === day)?.count ?? 0))

    const version = nextIntentVersion()
    if (clamped !== confirmedCount) {
      writePersistedHabitLog(habitLogBucketRef.current, key, {
        habitId: habit.id,
        day,
        count: clamped,
        updatedAt: Date.now(),
        intentVersion: version,
      })
    }

    const entry: HabitLogQueueEntry = {
      habitId: habit.id,
      habit,
      day,
      isTodayAction,
      isReplay: false,
      confirmedCount,
      desiredCount: clamped,
      intentVersion: version,
      phase: 'idle',
      contextCheckToken: 0,
      retryCount: 0,
    }
    entry.timer = window.setTimeout(() => {
      void flushHabitLogKey(key)
    }, HABIT_CHECKIN_DEBOUNCE_MS)
    habitLogQueueRef.current.set(key, entry)
  }

  const checkHabit = (habit: Habit, day = dateKey(date), options?: SetHabitCountOptions) => {
    const key = `${habit.id}:${day}`
    const existing = habitLogQueueRef.current.get(key)
    const currentToday = todayRef.current
    const record = heatmapRecordsRef.current[habit.id]
    const currentCount = existing
      ? existing.desiredCount
      : options?.knownBaselineCount
        ?? (day === currentToday
          ? (habit.count ?? record?.heatmap.logs.find(log => log.date === day)?.count ?? 0)
          : (record?.heatmap.logs.find(log => log.date === day)?.count ?? 0))
    const nextCount = currentCount >= habit.daily_goal ? 0 : currentCount + 1
    setHabitCountOptimistic(habit, day, nextCount, options)
  }

  const flushHabitLogsForHabit = async (habitId: string): Promise<boolean> => {
    for (const key of [...habitLogQueueRef.current.keys()]) {
      if (key.startsWith(`${habitId}:`)) {
        const flushed = await flushHabitLogKey(key, { abortIfDeferred: true })
        if (!flushed) return false
      }
    }
    return true
  }

  const toggleHabitPause = (habit: Habit) => {
    if (!api) return
    const nextArchived = habit.archived ? 0 : 1
    void (async () => {
      if (nextArchived === 1) {
        const flushed = await flushHabitLogsForHabit(habit.id)
        if (!flushed) {
          reportFailure(t.habitsPauseSyncError)
          return
        }
      }
      setAllHabits(prev => prev.map(item => item.id === habit.id ? { ...item, archived: nextArchived } : item))
      const mutation = journal.beginResourceMutation('habits')
      try {
        const updated = await api.request<Partial<Habit>>(`/api/habits/${habit.id}`, 'PATCH', { archived: nextArchived })
        mutation.succeed()
        setAllHabits(prev => prev.map(item => item.id === habit.id
          ? { ...item, ...(updated && typeof updated === 'object' ? updated : {}), archived: nextArchived, count: item.count }
          : item))
        if (nextArchived === 0 && dateKey(date) !== today()) {
          void reconcileHabitFromServer({ ...habit, archived: 0 }, today())
        }
        await journal.refresh({ force: true, resources: ['habits'] })
        clearFailure()
      } catch (error) {
        mutation.fail()
        setAllHabits(prev => prev.map(item => item.id === habit.id ? { ...item, archived: habit.archived } : item))
        reportFailure(error instanceof Error ? error.message : t.habitsActionFailed)
      }
    })()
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
    const direction = getMoveDirection(targetEntry.scope, targetEntry.scope_key, targetScope, targetKey, today())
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
    return run(async () => { await api!.request(`/api/entries/${entry.id}`,'DELETE'); showDeleted(entry) })
  }
  const editStatus = (entry: Entry, status: string) => run(() => api!.request(`/api/entries/${entry.id}`,'PATCH',{status}))
  const items = (filter: (entry: Entry) => boolean) => entries.filter(filter)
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
  const move = (entry:Entry, target:MoveTarget) => {
    const pending = journal.optimisticMove(entry, target)
    if (target.parentId) {
      setExpandedIds(prev => prev.has(target.parentId!) ? prev : new Set(prev).add(target.parentId!))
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
        const moved = await api!.request<Partial<Entry> | undefined>(`/api/entries/${entry.id}/move`,'POST',body)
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
  const renderRows = (
    list: Entry[],
    listScope: Scope,
    listKey: string,
    extra?: {
      archiveMode?: 'bar' | 'month-inline'
      monthArchivedExpanded?: boolean
      onToggleMonthArchived?: () => void
    },
  ) => {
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
    return <EntryList entries={list} listKey={fullListKey} exitingMoves={scopedMoves} archiveMode={extra?.archiveMode} monthArchivedExpanded={extra?.monthArchivedExpanded} onToggleMonthArchived={extra?.onToggleMonthArchived} dropIndicator={drag.indicator?.scope === listScope && drag.indicator.key === listKey ? drag.indicator : null} expandedIds={expandedIds} onToggleExpand={toggleExpand} openSwipe={openSwipe} setOpenSwipe={setOpenSwipe} onOpen={setDetail} onStatus={editStatus} onDelete={remove} onMigrate={setMigrate} onDragStart={drag.start} draggedEntryId={drag.preview?.entry.id} />
  }
  const periodEntries = items(entry => entry.scope === scope && entry.scope_key === keyFor(scope,date))
  const moveDate = (direction: number) => {
    const next = new Date(date)
    if (scope === 'day') next.setDate(next.getDate()+direction)
    if (scope === 'week') next.setDate(next.getDate()+direction*7)
    if (scope === 'month') { next.setDate(1); next.setMonth(next.getMonth()+direction) }
    if (scope === 'year') { next.setDate(1); next.setFullYear(next.getFullYear()+direction) }
    journal.setDate(next)
  }
  const swipe = useTimelineSwipe(
    page === 'timeline' && !drag.preview && !settings && !newEntry && !detail && !migrate && !reassignConfirm && !deleteConfirm && !habitEditor && !updateModalOpen,
    scope, date, direction => {
      setOpenSwipe(null)
      moveDate(direction)
    },
  )
  const selectedHabit = selectedHabitId ? allHabits.find(h => h.id === selectedHabitId) ?? null : null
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
  const syncLabel = journal.authError ? t.syncTokenRequired : !navigator.onLine ? t.syncOffline : journal.connected ? t.syncSynced : t.syncConnecting
  const groups: {key:string,label:string,day?:Date}[] = scope === 'week' ? weekDays(date).map(day => ({key:dateKey(day),label:formatWeekDayRow(day, locale),day})) : scope === 'month' ? Array.from({length:new Date(date.getFullYear(),date.getMonth()+1,0).getDate()},(_,i) => { const day = new Date(date.getFullYear(),date.getMonth(),i+1,12); return {key:dateKey(day),label:formatWeekDayRow(day, locale),day} }) : scope === 'year' ? Array.from({length:12},(_,i) => ({key:`${date.getFullYear()}-${String(i+1).padStart(2,'0')}`,label:formatYearMonthLong(date.getFullYear(), i, locale)})) : []
  return <div className={`app-shell${page === 'habits' ? ' is-habits' : ''}`} ref={drag.surfaceRef}>
    {showChromelessNav && (
      <header className={`chromeless-nav${navScrolled ? ' is-scrolled' : ''}`}>
        <div className="chromeless-nav-inner">
          <nav className="chromeless-tabs" aria-label={t.viewsAria}>
            <button
              type="button"
              className={`chromeless-tab${page === 'timeline' ? ' is-active' : ''}`}
              aria-current={page === 'timeline' ? 'page' : undefined}
              onClick={() => navigatePage('timeline')}
            >
              Journal
            </button>
            <span className="chromeless-sep" aria-hidden="true">/</span>
            <button
              type="button"
              className={`chromeless-tab${page === 'habits' ? ' is-active' : ''}`}
              aria-current={page === 'habits' ? 'page' : undefined}
              onClick={() => navigatePage('habits')}
            >
              Habits
            </button>
          </nav>
          <button
            type="button"
            className={`connection-state chromeless-sync-btn${isCalmSynced ? ' is-calm' : ''}`}
            aria-label={t.connectionSettingsAria}
            onClick={() => setSettings(true)}
          >
            {isCalmSynced ? (
              <svg className="chromeless-menu-icon" width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" aria-hidden="true">
                <line x1="3" y1="5" x2="15" y2="5" />
                <line x1="3" y1="9" x2="15" y2="9" />
                <line x1="7" y1="13" x2="15" y2="13" />
              </svg>
            ) : (
              <>
                <span className={journal.connected ? 'dot online' : 'dot'} aria-hidden="true" />
                <span>{syncLabel}</span>
              </>
            )}
          </button>
        </div>
      </header>
    )}
    <div className={`bottom-scrim${page !== 'timeline' ? ' is-hidden' : ''}`} aria-hidden="true" />
    <BottomNav
      scope={scope}
      date={date}
      badges={journal.badges}
      hidden={page !== 'timeline'}
      onSelect={item => {
        changeScope(item)
        setOpenSwipe(null)
      }}
    />
    {journal.authError ? (
      <div className="notice" role="alert"><span>{t.authRejectedNotice}</span><button type="button" onClick={() => {clearFailure();setSettings(true)}}>{t.settingsButton}</button></div>
    ) : journal.error ? (
      <div className="notice" role="alert"><span>{journal.error}</span><button type="button" onClick={() => {clearFailure();setSettings(true)}}>{t.settingsButton}</button></div>
    ) : failure && (
      <div className="notice is-transient" role="alert"><span>{failure.text}</span><button type="button" className="notice-dismiss" aria-label={t.dismissAria} onClick={clearFailure}><X size={15}/></button></div>
    )}
    {!journal.authError && legacyPendingCount > 0 && habitLogBucket && (
      <div className="notice" role="status">
        <span>{t.legacyPendingNotice(legacyPendingCount)}</span>
        <button
          type="button"
          onClick={() => {
            const legacyBucket = api?.connection.url.replace(/\/$/, '') ?? ''
            migratePersistedHabitLogBucket(legacyBucket, habitLogBucketRef.current)
            setLegacyPendingCount(0)
            hydrateAndReplayPersistedHabitLogs(true)
          }}
        >
          {t.legacySyncToAccount}
        </button>
        <button
          type="button"
          onClick={() => {
            clearPersistedHabitLogBucket(api?.connection.url.replace(/\/$/, '') ?? '')
            setLegacyPendingCount(0)
          }}
        >
          {t.legacyDiscard}
        </button>
      </div>
    )}
    {page === 'timeline' ? <main className={`content ${scope}-view ${scope === 'month' ? 'month-log' : ''}`} data-timeline {...swipe}>
      <section className="date-nav">
        <div className="date-nav-row">
          <h1>{scope === 'day' ? formatDayTitle(date, locale) : scope === 'week' ? formatWeekHeading(date, locale) : scope === 'month' ? formatMonthHeading(date, locale) : date.getFullYear()}</h1>
          {dateKey(date) !== today() && <button type="button" className="today-button" onClick={() => journal.setDate(parseDate(today()))}>{t.todayButton}</button>}
        </div>
        <p className="masthead-subtitle">{scope==='day'?formatDaySubtitle(date, locale):scope==='week'?t.weekSubtitle:scope==='month'?t.monthSubtitle:t.yearSubtitle}</p>
        <div className="masthead-rule" aria-hidden="true" />
      </section>
      <div
        key={scope}
        className={`view-stage${journalEnterDir === 'right' ? ' is-enter-from-right' : journalEnterDir === 'left' ? ' is-enter-from-left' : ''}`}
        data-view-stage="journal"
        data-scope={scope}
      >
      {scope==='day' && <MiniCalendar date={date} today={today()} select={journal.setDate}/> }
      {scope === 'day' && habits.length > 0 && <section className="habits-strip"><div className="section-label">Habits</div><div className="habit-pills">{habits.map(habit => {
        const queued = habitLogQueueRef.current.get(`${habit.id}:${dateKey(date)}`)
        const displayHabit = queued ? { ...habit, count: queued.desiredCount } : habit
        const pillComplete = (displayHabit.count ?? 0) >= Math.max(1, displayHabit.daily_goal)
        const pillClassName = [
          tappedHabitId === habit.id ? 'is-tapped' : '',
          pillComplete ? 'is-complete' : '',
        ].filter(Boolean).join(' ') || undefined
        return <button
          key={habit.id}
          className={pillClassName}
          style={{ '--pill-color': resolveRingColor(displayHabit.color) } as CSSProperties}
          onClick={() => {
            window.clearTimeout(tappedHabitTimerRef.current)
            setTappedHabitId(habit.id)
            tappedHabitTimerRef.current = window.setTimeout(() => {
              tappedHabitTimerRef.current = undefined
              setTappedHabitId(current => (current === habit.id ? null : current))
            }, 220)
            checkHabit(displayHabit, dateKey(date), { knownBaselineCount: habit.count ?? 0, isTodayAction: dateKey(date) === today() })
          }}
        ><Ring habit={displayHabit} dayKey={dateKey(date)}/><span>{displayHabit.name}<small>{displayHabit.count ?? 0} / {displayHabit.daily_goal}</small></span></button>
      })}</div></section>}
      {scope !== 'day' && (
        <section
          className={`pool drop-zone${periodEntries.length === 0 && !drag.preview ? ' is-collapsed' : ''}`}
          data-drop-scope={scope}
          data-drop-key={keyFor(scope, date)}
        >
          {(periodEntries.length > 0 || !!drag.preview) && (
            <>
              <div className="section-label">ALL {scope.toUpperCase()}</div>
              {renderRows(periodEntries, scope, keyFor(scope, date))}
            </>
          )}
        </section>
      )}
      {scope === 'day' ? <section className="day-entries drop-zone" data-drop-scope="day" data-drop-key={dateKey(date)}><div className="log"><div className="section-label">Daily log</div>{renderRows(periodEntries, 'day', dateKey(date))}<button className="inline-add" onClick={()=>setNewEntry(true)}><Plus/>{t.newEntry}</button></div><FocusCard key={JSON.stringify([dataSource,dateKey(date)])} draftKey={`bullet.draft.focus:${JSON.stringify([dataSource,dateKey(date)])}`} focus={focus} onSave={async (content,base_version) => {
        const mutation = journal.beginResourceMutation('daily_focus')
        try {
          const saved = await api!.request<DailyFocus>(`/api/focus/${dateKey(date)}`,'PUT',{content,base_version})
          mutation.succeed()
          journal.updateFocus(saved)
          return saved
        } catch (error) {
          mutation.fail()
          throw error
        }
      }} /></section> : scope === 'year' ? (() => {
        const currentMonthKey = today().slice(0, 7)
        const selectedYearGroup = expandedYearMonth ? groups.find(g => g.key === expandedYearMonth) ?? null : null
        const selectedYearEntries = selectedYearGroup
          ? items(item => item.scope === 'month' && item.scope_key === selectedYearGroup.key)
          : []
        return (
          <div className="year-index">
            <div className="year-index-grid">
              {groups.map((group, index) => {
                const monthItems = items(item => item.scope === 'month' && item.scope_key === group.key)
                const isCurrentMonth = group.key === currentMonthKey
                const isSelected = expandedYearMonth === group.key
                const shortMonth = formatYearMonthCard(index, locale)
                const drillToMonth = () => {
                  journal.setDate(parseDate(`${group.key}-01`))
                  changeScope('month')
                  setOpenSwipe(null)
                }
                const handleCellClick = () => {
                  if (drag.preview) return
                  if (monthItems.length > 0 && !isSelected) {
                    setExpandedYearMonth(group.key)
                  } else {
                    drillToMonth()
                  }
                }
                return (
                  <button
                    type="button"
                    key={group.key}
                    data-drop-scope="month"
                    data-drop-key={group.key}
                    aria-label={group.label}
                    aria-current={isCurrentMonth ? 'date' : undefined}
                    aria-expanded={monthItems.length > 0 ? isSelected : undefined}
                    className={`year-month-cell drop-zone${monthItems.length > 0 ? ' has-entries' : ''}${isCurrentMonth ? ' is-current-month' : ''}${isSelected ? ' is-expanded' : ''}`}
                    onClick={handleCellClick}
                  >
                    <span className="year-month-top">
                      <span className="year-month-num">{String(index + 1).padStart(2, '0')}</span>
                      {monthItems.length > 0 && <span className="year-month-count">{monthItems.length}</span>}
                    </span>
                    <span className="year-month-name">{shortMonth}</span>
                  </button>
                )
              })}
            </div>
            {selectedYearGroup && (
              <section ref={yearDetailRef} className="year-month-detail" data-year-month-detail={selectedYearGroup.key}>
                <div className="year-month-detail-head">
                  <span className="section-label">{selectedYearGroup.label}</span>
                  <button
                    type="button"
                    className="drawer-text-action"
                    onClick={() => {
                      journal.setDate(parseDate(`${selectedYearGroup.key}-01`))
                      changeScope('month')
                      setOpenSwipe(null)
                    }}
                  >
                    {t.openYearMonth(selectedYearGroup.label)}
                  </button>
                </div>
                {renderRows(selectedYearEntries, 'month', selectedYearGroup.key)}
              </section>
            )}
          </div>
        )
      })() : groups.map((group,index) => {
        const isToday = group.key === today()
        const monthDay = scope === 'month' ? group.day : undefined
        const weekStart = monthDay?.getDay() === 1 && index > 0
        const childScope = 'day' as const
        const groupItems = items(item => item.scope === childScope && item.scope_key === group.key)
        const hasInlineArchived = groupItems.some(item => item.status !== 'open')
        const drillDown = () => {
          journal.setDate(group.day ?? parseDate(`${group.key}-01`))
          changeScope(childScope)
          setOpenSwipe(null)
        }
        return <section key={group.key} data-drop-scope={childScope} data-drop-key={group.key}
          className={`date-group drop-zone${monthDay ? ' month-group' : ''}${weekStart ? ' week-start' : ''}${isToday ? ' is-today' : ''}${hasInlineArchived ? ' has-archived' : ''}`}
          onClick={event => {
            if (drag.preview || !hasInlineArchived) return
            if ((event.target as HTMLElement).closest('button, .entry-container, summary')) return
            toggleMonthDayArchived(group.key)
          }}>
          <button className="group-label" onClick={drillDown} aria-current={isToday ? 'date' : undefined} aria-label={monthDay ? group.label : undefined}>
            {monthDay ? <><span>{monthDay.getDate()}</span><span>{formatMonthWeekdayChar(monthDay.getDay(), locale)}</span></> : <><span className="week-day-label">{group.label}</span>{isToday && <span className="week-today-tag">{t.weekTodayTag}</span>}</>}
          </button>
          <div className="date-group-entries">
            {renderRows(
              groupItems,
              childScope,
              group.key,
              {
                archiveMode: 'month-inline',
                monthArchivedExpanded: expandedMonthDays.has(group.key),
                onToggleMonthArchived: () => toggleMonthDayArchived(group.key),
              },
            )}
          </div>
        </section>
      })}
      </div>
    </main> : <main className="habits-main">
      {selectedHabit ? (() => {
        const selectedRecord = heatmapRecords[selectedHabit.id]
        const recordMatchesToday = !!selectedRecord && selectedRecord.windowDays > 0 && selectedRecord.windowEnd === today()
        const fullHistoryStart = recordMatchesToday && selectedRecord.windowDays >= DETAIL_HEATMAP_DAYS
          ? selectedRecord.windowStart
          : null
        const todayReady = journal.contextReady && (selectedHabit.count !== undefined || recordMatchesToday)
        return (
          <HabitDetail
            habit={selectedHabit}
            heatmap={selectedRecord?.heatmap}
            today={today()}
            timeZone={journal.timeZone}
            windowStart={recordMatchesToday ? selectedRecord.windowStart : undefined}
            priorStreakTail={recordMatchesToday ? selectedRecord.priorStreakTail : 0}
            todayReady={todayReady}
            fullHistoryStart={fullHistoryStart}
            onBack={closeHabitDetail}
            onEdit={habit => setHabitEditor(habit)}
            onSetCount={(habit, day, nextCount) =>
              setHabitCountOptimistic(habit, day, nextCount, {
                isTodayAction: day === today(),
                requireFullHistory: day !== today(),
              })
            }
          />
        )
      })() : (
        <HabitsCover
          habits={allHabits}
          heatmaps={heatmaps}
          heatmapMeta={Object.fromEntries(
            Object.entries(heatmapRecords)
              .filter(([, rec]) => rec.windowDays > 0 && rec.windowEnd === today())
              .map(([id, rec]) => [id, { windowStart: rec.windowStart, priorStreakTail: rec.priorStreakTail }]),
          )}
          today={today()}
          enterMode={effectiveHabitsCoverEnterMode}
          isHabitTodayReady={habit => {
            if (!journal.contextReady) return false
            if (habit.count !== undefined) return true
            const rec = heatmapRecords[habit.id]
            return !!rec && rec.windowDays > 0 && rec.windowEnd === today()
          }}
          onCreateHabit={() => setHabitEditor('new')}
          onSelectHabit={habit => setSelectedHabitId(habit.id)}
          onCheckInToday={habit => checkHabit(habit, today(), { isTodayAction: true })}
          onTogglePause={toggleHabitPause}
        />
      )}
    </main>}
    <button
      type="button"
      className={`add-button${page !== 'timeline' ? ' is-hidden' : ''}`}
      inert={page !== 'timeline'}
      aria-hidden={page !== 'timeline' || undefined}
      onClick={() => setNewEntry(true)}
      aria-label={t.newEntry}
    ><svg width="20" height="20" viewBox="0 0 20 20" stroke="currentColor" strokeWidth={2} strokeLinecap="round" fill="none" aria-hidden="true" style={{display:'block'}}><line x1="4" y1="10" x2="16" y2="10" /><line x1="10" y1="4" x2="10" y2="16" /></svg></button>
    {drag.preview && <div ref={drag.previewRef} className="drag-preview" aria-hidden="true" style={{width:drag.preview.width,transform:drag.preview.position}}>
      <span className="entry-mark"><Mark entry={drag.preview.entry}/></span>
      <span className="drag-preview-title">{drag.preview.entry.title}</span>
    </div>}
    {toast && <div className={`toast${toastClosing ? ' is-closing' : ''}`} data-toast-state={toastClosing ? 'closing' : 'open'}>{t.entryDeletedToast} <button onClick={() => run(async () => {
      await api!.request(`/api/entries/${toast.entry.id}`,'PATCH',{
        deleted_at:null,
        ...(toast.cascadedIds?.length ? { restore_ids: toast.cascadedIds } : {}),
        ...(toast.cascadedIds?.length && toast.deletedAt ? { expected_deleted_at: toast.deletedAt } : {}),
      })
      if (activeToast.current === toast) clearToast()
    })}>{t.undo}</button></div>}
    {settings && <Settings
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
      appVersion={localAppVersion}
      onVersionLoaded={setLocalAppVersion}
      onCheckUpdates={targetApi => runUpdateCheck(targetApi, 'manual')}
      onClose={() => setSettings(false)}
      onSave={value => {
        updateCheckSeqRef.current += 1
        checkedUpdateConnectionRef.current = null
        journal.connect(value)
      }}
    />}
    {updateModalOpen && availableUpdate && api && <UpdateModal
      api={api}
      update={availableUpdate}
      onClose={() => {
        dismissedUpdateCodeRef.current = availableUpdate.versionCode
        setUpdateModalOpen(false)
      }}
    />}
    {newEntry && <NewEntry scope={scope} date={date} onClose={() => setNewEntry(false)} onSave={async (value, subItems, existingParent) => {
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
    }} />}
    {detail && <Detail key={JSON.stringify([dataSource,detail.id])} draftKey={`bullet.draft.entry:${JSON.stringify([dataSource,detail.id])}`} entry={detail} api={api!} onClose={() => setDetail(null)} onChanged={() => void journal.refresh({ force: true, resources: ['entries', 'badges'] })} beginEntryMutation={() => journal.beginResourceMutation('entries')} onOpenChild={setDetail} />}
    {migrate && <MoveForwardModal ref={moveDrawerRef} key={migrate.id} entry={migrate} todayKey={journal.today} onClose={() => {
      const closingId = migrate.id
      const pending = pendingMoveAfterCloseRef.current
      pendingMoveAfterCloseRef.current = null
      setMigrate(prev => (prev?.id === closingId ? null : prev))
      if (pending) {
        startRelayMigrate(pending.entry, pending.scope, pending.key)
      }
    }} onSelect={(targetScope,key) => {
      if (migrate.status === 'migrated' || migrate.status === 'scheduled') {
        openReassignConfirm({ entry: migrate, scope: targetScope, key })
        return 'keep'
      }
      pendingMoveAfterCloseRef.current = { entry: migrate, scope: targetScope, key }
      return 'close'
    }} />}
    {reassignConfirm && <ReassignConfirmModal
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
    />}
    {deleteConfirm && <DeleteCascadeModal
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
    />}
    {habitEditor && <HabitEditorModal
      habit={habitEditor === 'new' ? null : habitEditor}
      onClose={() => setHabitEditor(null)}
      onSubmit={async value => {
        if (habitEditor !== 'new' && value?.archived === 1) {
          const flushed = await flushHabitLogsForHabit(habitEditor.id)
          if (!flushed) {
            throw new Error(t.habitsPauseSyncError)
          }
        }
        const mutation = journal.beginResourceMutation('habits')
        try {
          if (habitEditor === 'new') {
            const created = await api!.request<Partial<Habit>>('/api/habits', 'POST', value)
            mutation.succeed()
            setHabitEditor(null)
            if (created && typeof created.id === 'string') {
              const nextHabit: Habit = {
                id: created.id,
                user_id: created.user_id ?? '',
                name: created.name ?? value!.name,
                color: created.color ?? value!.color,
                icon: created.icon ?? value!.icon,
                daily_goal: created.daily_goal ?? value!.daily_goal,
                repeat_days: typeof created.repeat_days === 'string'
                  ? created.repeat_days
                  : JSON.stringify(value!.repeat_days),
                archived: created.archived ?? 0,
                sort_order: created.sort_order ?? 0,
                version: created.version ?? 1,
                created_at: created.created_at ?? Date.now(),
                updated_at: created.updated_at ?? Date.now(),
                count: created.count,
              }
              setAllHabits(prev => [...prev.filter(item => item.id !== nextHabit.id), nextHabit])
              void reconcileHabitFromServer(nextHabit, today())
            } else {
              journal.refreshHabits()
            }
            await journal.refresh({ force: true, resources: ['habits'] })
          } else {
            const path = `/api/habits/${habitEditor.id}`
            if (value) {
              const patched = await api!.request<Partial<Habit>>(path, 'PATCH', value)
              mutation.succeed()
              const nextRepeatDays = JSON.stringify(value.repeat_days)
              const merged: Habit = {
                ...habitEditor,
                name: value.name,
                color: value.color,
                icon: value.icon,
                daily_goal: value.daily_goal,
                repeat_days: nextRepeatDays,
                ...(value.archived !== undefined ? { archived: value.archived } : {}),
                ...(patched && typeof patched === 'object' ? patched : {}),
                count: habitEditor.count,
              }
              setAllHabits(prev => prev.map(item => item.id === habitEditor.id ? merged : item))
              setHabitEditor(null)
              const statsRelevantChange =
                merged.daily_goal !== habitEditor.daily_goal
                || merged.repeat_days !== habitEditor.repeat_days
                || (habitEditor.archived === 1 && merged.archived === 0 && dateKey(date) !== today())
              if (statsRelevantChange) {
                void reconcileHabitFromServer(merged, today())
              }
              await journal.refresh({ force: true, resources: ['habits'] })
            } else {
              await api!.request(path, 'DELETE')
              mutation.succeed()
              const removedId = habitEditor.id
              setAllHabits(items => items.filter(item => item.id !== removedId))
              setSelectedHabitId(current => {
                if (current === removedId) {
                  setHabitsCoverEnterMode('from-detail')
                  return null
                }
                return current
              })
              setHeatmapRecords(prev => {
                if (!(removedId in prev)) return prev
                const next = { ...prev }
                delete next[removedId]
                return next
              })
              latestHeatmapRequestRef.current.delete(removedId)
              heatmapMinSeqRef.current.delete(removedId)
              setHabitEditor(null)
              await journal.refresh({ force: true, resources: ['habits'] })
            }
          }
        } catch (error) {
          mutation.fail()
          throw error
        }
      }} />}
  </div>
}

function BottomNav({
  scope,
  date,
  badges,
  hidden,
  onSelect,
}: {
  scope: Scope
  date: Date
  badges: Record<Scope, number>
  hidden: boolean
  onSelect: (item: Scope) => void
}) {
  const activeIndex = Math.max(0, scopes.indexOf(scope))

  return (
    <nav
      className={`bottom-nav has-indicator${hidden ? ' is-hidden' : ''}`}
      inert={hidden}
      aria-hidden={hidden || undefined}
    >
      <span
        className="bottom-nav-indicator"
        aria-hidden="true"
        data-active-index={activeIndex}
        style={{ transform: `translateX(${activeIndex * 100}%)` }}
      />
      {scopes.map(item => (
        <button
          key={item}
          className={scope === item ? 'active' : ''}
          aria-current={scope === item ? 'true' : undefined}
          data-drop-capsule
          data-drop-scope={item}
          data-drop-key={keyFor(item, date)}
          onClick={() => onSelect(item)}
        >
          {({ day: <CalendarDays />, week: <CalendarRange />, month: <Calendar />, year: <LayoutGrid /> })[item]}
          {title(item)}
          {badges[item] > 0 && <span>{badges[item]}</span>}
        </button>
      ))}
    </nav>
  )
}

const handledEscapeEvents = new WeakSet<Event>()

function Modal({children,onClose}:{children:React.ReactNode,onClose:()=>void}) {
  const { t } = useI18n()
  const closeRef = useRef<HTMLButtonElement>(null)
  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.isComposing || handledEscapeEvents.has(event)) return
    const topClose = Array.from(document.querySelectorAll<HTMLButtonElement>('.modal-close, [data-modal-close]')).at(-1)
    if (!closeRef.current || topClose !== closeRef.current) return
    handledEscapeEvents.add(event)
    event.preventDefault()
    onClose()
  })
  useEffect(() => {
    document.addEventListener('keydown', onKeyDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [])
  return <div className="overlay modal-overlay" onClick={onClose}><div className="modal" onClick={event => event.stopPropagation()}><button ref={closeRef} type="button" className="modal-close" data-skip-blur-save onClick={onClose} aria-label={t.closeAria}><X/></button>{children}</div></div>
}

type ManualCheckState =
  | { kind: 'idle' }
  | { kind: 'checking' }
  | { kind: 'up_to_date' }
  | { kind: 'available'; version: string }
  | { kind: 'unsupported' }
  | { kind: 'error'; message: string }

function Settings({
  initial,
  api,
  connected,
  authError,
  syncError,
  theme,
  onSelectTheme,
  onSyncNow,
  appVersion,
  onVersionLoaded,
  onCheckUpdates,
  onClose,
  onSave,
}: {
  initial: Connection | null
  api: Api | null
  connected: boolean
  authError: boolean
  syncError: string
  theme: ThemeId
  onSelectTheme: (theme: ThemeId) => void
  onSyncNow: () => Promise<void>
  appVersion: AppVersionInfo | null
  onVersionLoaded: (info: AppVersionInfo) => void
  onCheckUpdates: (targetApi: Api) => Promise<
    | { stale: true }
    | { stale: false; result: UpdateCheckResult }
    | { stale: false; error: unknown }
  >
  onClose: () => void
  onSave: (value: Connection) => void
}) {
  const { locale, setLocale, t } = useI18n()
  const [url, setUrl] = useState(initial?.url ?? window.location.origin)
  const [token, setToken] = useState(initial?.token ?? '')
  const [syncing, setSyncing] = useState(false)
  const [checkState, setCheckState] = useState<ManualCheckState>({ kind: 'idle' })
  const updaterSupported = isAndroidUpdaterSupported()
  const mountedRef = useRef(true)
  const drawerRef = useRef<BottomDrawerHandle>(null)
  const statusText = authError ? t.syncTokenRequired : !navigator.onLine ? t.syncOffline : syncError ? t.syncIssue : connected ? t.syncSynced : t.syncConnecting

  const handleSyncNow = () => {
    if (!api || syncing) return
    setSyncing(true)
    void onSyncNow().finally(() => {
      if (mountedRef.current) setSyncing(false)
    })
  }

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  useEffect(() => {
    if (!updaterSupported || appVersion) return
    let active = true
    void getLocalAppVersion()
      .then(info => { if (active && info) onVersionLoaded(info) })
      .catch(() => {})
    return () => { active = false }
  }, [updaterSupported, appVersion, onVersionLoaded])

  const handleCheckUpdates = () => {
    if (!api || checkState.kind === 'checking') return
    if (!updaterSupported) {
      setCheckState({ kind: 'unsupported' })
      return
    }
    setCheckState({ kind: 'checking' })
    void onCheckUpdates(api)
      .then(outcome => {
        if (!mountedRef.current) return
        if (outcome.stale) {
          setCheckState(current => (current.kind === 'checking' ? { kind: 'idle' } : current))
          return
        }
        if ('error' in outcome) {
          setCheckState({
            kind: 'error',
            message: outcome.error instanceof Error ? outcome.error.message : t.settingsCheckUpdatesError,
          })
          return
        }
        const { result } = outcome
        if (result.status === 'unsupported') {
          setCheckState({ kind: 'unsupported' })
          return
        }
        if (result.status === 'available') {
          setCheckState({ kind: 'available', version: result.update.version })
        } else {
          setCheckState({ kind: 'up_to_date' })
        }
      })
  }

  const displayVersion = appVersion ? `v${appVersion.versionName}` : `v${FALLBACK_APP_VERSION}`

  return <BottomDrawer ref={drawerRef} className="settings-drawer" hideCloseButton srCloseButton onClose={onClose}>
    <div className="drawer-topbar is-symmetric settings-topbar">
      <button type="button" className="drawer-text-cancel" onClick={() => drawerRef.current?.requestClose()}>{t.cancelButton}</button>
      <h2 className="drawer-title-serif">{t.settingsTitle}</h2>
      <button type="submit" form="connection-form" className="drawer-text-action">{t.saveButton}</button>
    </div>
    <p className="muted settings-intro">{t.settingsIntro}</p>
    <div className="settings-status-row">
      <span className="settings-status-meta">
        <span className={connected && !authError && !syncError ? 'dot online' : 'dot'} aria-hidden="true" />
        <span>{statusText}</span>
      </span>
      <button type="button" className="drawer-text-action settings-sync-btn" disabled={!api || syncing} onClick={handleSyncNow}>
        {syncing ? t.settingsSyncing : t.settingsSyncNow}
      </button>
    </div>
    <form id="connection-form" className="editorial-form settings-form" onSubmit={event => {event.preventDefault();onSave({url,token});drawerRef.current?.close()}}>
      <label className="editorial-field">{t.settingsServerAddress}<input type="url" value={url} onChange={event => setUrl(event.target.value)} required /></label>
      <label className="editorial-field">{t.settingsApiToken}<input type="password" placeholder={t.settingsApiTokenPlaceholder} value={token} onChange={event => setToken(event.target.value)} /></label>
    </form>
    <section className="settings-theme" aria-label={t.settingsTheme}>
      <div className="settings-theme-row">
        <span className="settings-theme-label">{t.settingsTheme}</span>
        <div className="theme-options" role="radiogroup" aria-label={t.settingsThemeAria}>
          {THEMES.map((option, idx) => {
            const active = theme === option.id
            return (
              <span key={option.id} className="theme-option-group">
                {idx > 0 && <span className="theme-sep" aria-hidden="true">/</span>}
                <button
                  type="button"
                  role="radio"
                  aria-checked={active}
                  className={`theme-option${active ? ' is-active' : ''}`}
                  onClick={() => onSelectTheme(option.id)}
                >
                  {option.label}
                </button>
              </span>
            )
          })}
        </div>
      </div>
    </section>
    <section className="settings-theme" aria-label={t.settingsLanguage}>
      <div className="settings-theme-row">
        <span className="settings-theme-label">{t.settingsLanguage}</span>
        <div className="theme-options" role="radiogroup" aria-label={t.settingsLanguage}>
          {LOCALES.map((option, idx) => {
            const active = locale === option.id
            return (
              <span key={option.id} className="theme-option-group">
                {idx > 0 && <span className="theme-sep" aria-hidden="true">/</span>}
                <button
                  type="button"
                  role="radio"
                  aria-checked={active}
                  className={`theme-option${active ? ' is-active' : ''}`}
                  onClick={() => setLocale(option.id)}
                >
                  {option.label}
                </button>
              </span>
            )
          })}
        </div>
      </div>
    </section>
    <section className="settings-update" aria-label={t.settingsAppUpdatesAria}>
      <div className="settings-update-row">
        <div className="settings-version-meta">
          <span className="settings-version-label">{t.settingsVersion}</span>
          <span className="settings-version-num">{displayVersion}</span>
        </div>
        <button
          type="button"
          className="drawer-text-action settings-update-btn"
          disabled={!api || checkState.kind === 'checking'}
          onClick={handleCheckUpdates}
        >
          {checkState.kind === 'checking' ? t.settingsCheckingUpdates : t.settingsCheckUpdates}
        </button>
      </div>
      {checkState.kind === 'up_to_date' && <p className="update-status is-ok">{t.settingsUpToDate}</p>}
      {checkState.kind === 'available' && <p className="update-status is-available">{t.settingsVersionAvailable(checkState.version)}</p>}
      {checkState.kind === 'unsupported' && <p className="update-status is-muted">{t.settingsUpdatesAndroidOnly}</p>}
      {checkState.kind === 'error' && <p className="error" role="alert">{checkState.message}</p>}
    </section>
  </BottomDrawer>
}

function UpdateModal({
  api,
  update,
  onClose,
}: {
  api: Api
  update: AvailableUpdate
  onClose: () => void
}) {
  const { t } = useI18n()
  const [downloading, setDownloading] = useState(false)
  const [progress, setProgress] = useState<DownloadProgress | null>(null)
  const [permissionRequired, setPermissionRequired] = useState(false)
  const [installerOpened, setInstallerOpened] = useState(false)
  const [error, setError] = useState('')
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const startDownload = () => {
    if (downloading) return
    setDownloading(true)
    setError('')
    setPermissionRequired(false)
    setInstallerOpened(false)
    setProgress({ received: 0, total: update.size, percent: 0 })
    void downloadAndInstallUpdate(api, update, next => {
      if (mountedRef.current) setProgress(next)
    })
      .then(result => {
        if (!mountedRef.current) return
        if (result.status === 'permission_required') {
          setPermissionRequired(true)
        } else {
          setInstallerOpened(true)
        }
      })
      .catch(err => {
        if (!mountedRef.current) return
        setError(err instanceof Error ? err.message : t.updateInstallError)
      })
      .finally(() => {
        if (mountedRef.current) setDownloading(false)
      })
  }

  const pct = progress && progress.percent >= 0 ? Math.min(100, Math.max(0, progress.percent)) : null

  return <Modal onClose={() => { if (!downloading) onClose() }}>
    <div className="update-modal">
      <p className="eyebrow">{t.updateEyebrow}</p>
      <h2>{t.settingsVersionAvailable(update.version)}</h2>
      <p className="muted update-meta">
        v{update.localVersionName} → v{update.version} · {formatBytes(update.size)}
      </p>
      {update.notes && <p className="update-notes">{update.notes}</p>}
      {(downloading || progress) && <div className="update-progress" aria-live="polite">
        <div className="update-progress-head">
          <span>{downloading ? t.updateDownloading : installerOpened ? t.updateVerified : permissionRequired ? t.updateVerified : t.updateStatus}</span>
          <span>
            {pct !== null ? `${pct}%` : ''}
            {progress && progress.total > 0
              ? ` · ${formatBytes(progress.received)} / ${formatBytes(progress.total)}`
              : progress && progress.received > 0
                ? ` · ${formatBytes(progress.received)}`
                : ''}
          </span>
        </div>
        <div className="update-progress-track" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct ?? undefined}>
          <div className={`update-progress-fill${pct === null ? ' is-indeterminate' : ''}`} style={pct !== null ? { width: `${pct}%` } : undefined} />
        </div>
      </div>}
      {permissionRequired && <div className="update-callout" role="status">
        <strong>{t.updateAllowUnknownTitle}</strong>
        <p>{t.updateAllowUnknownBody}</p>
      </div>}
      {installerOpened && <p className="update-status is-ok" role="status">{t.updateInstallerOpened}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="reassign-actions update-actions">
        <button type="button" className="outlined" disabled={downloading} onClick={onClose}>{t.updateLater}</button>
        <button type="button" className="primary" disabled={downloading} onClick={startDownload}>
          {downloading ? t.updateDownloadingBtn : t.updateNow}
        </button>
      </div>
    </div>
  </Modal>
}

const isText = (value: unknown): value is string => typeof value === 'string'
const message = (error: unknown, action: string) => error instanceof Error ? `${action}: ${error.message}` : action

const FOCUS_AUTOSAVE_DELAY_MS = 700

function FocusCard({draftKey,focus,onSave}:{draftKey:string,focus:DailyFocus|null|undefined,onSave:(content:string,baseVersion:number)=>Promise<DailyFocus>}) {
  const { t } = useI18n()
  const draft = useDraft(draftKey, isText)
  const [saving,setSaving] = useState(false)
  const inFlight = useRef(false)
  const [error,setError] = useState('')
  const [conflict,setConflict] = useState<{latest: DailyFocus | null} | null>(null)
  const conflictRef = useRef<{latest: DailyFocus | null} | null>(null)
  const [saved,setSaved] = useState<DailyFocus | null>(null)
  const latest = focus && focus.version >= (saved?.version ?? 0) ? focus : saved
  const latestRef = useRef<DailyFocus | null | undefined>(latest)
  latestRef.current = latest
  const onSaveRef = useRef(onSave)
  onSaveRef.current = onSave
  const mountedRef = useRef(true)
  const composingRef = useRef(false)
  const hasLocalEditRef = useRef(false)
  const autosaveTimerRef = useRef<number | undefined>(undefined)
  const flushAfterInFlightRef = useRef(false)

  const clearAutosaveTimer = () => {
    if (autosaveTimerRef.current !== undefined) {
      window.clearTimeout(autosaveTimerRef.current)
      autosaveTimerRef.current = undefined
    }
  }

  const save = async (retryVersion?: number) => {
    clearAutosaveTimer()
    const pending = draft.latest()
    if (!pending) {
      hasLocalEditRef.current = false
      return
    }
    if (conflictRef.current && retryVersion === undefined) return
    if (inFlight.current) {
      flushAfterInFlightRef.current = true
      return
    }
    const savedContent = latestRef.current?.content ?? ''
    if (retryVersion === undefined && pending.value === savedContent) {
      hasLocalEditRef.current = false
      if (mountedRef.current) {
        draft.clear()
        setError('')
      }
      return
    }
    inFlight.current = true
    if (mountedRef.current) {
      setSaving(true)
      setError('')
    }
    try {
      let currentPending: Draft<string> | null = pending
      let overrideVersion = retryVersion
      while (currentPending) {
        if (overrideVersion === undefined && currentPending.value === (latestRef.current?.content ?? '')) {
          hasLocalEditRef.current = false
          if (mountedRef.current) draft.clear()
          break
        }
        const submitted = currentPending
        const result = await onSaveRef.current(submitted.value, overrideVersion ?? submitted.baseVersion)
        overrideVersion = undefined
        latestRef.current = result
        if (mountedRef.current) {
          setSaved(result)
          setConflict(null)
        }
        conflictRef.current = null
        draft.saved(submitted, result.version)
        const nextPending = draft.latest()
        if (!nextPending) {
          hasLocalEditRef.current = false
          flushAfterInFlightRef.current = false
          break
        }
        if (flushAfterInFlightRef.current || !mountedRef.current) {
          flushAfterInFlightRef.current = false
          currentPending = nextPending
          continue
        }
        break
      }
    } catch (err) {
      flushAfterInFlightRef.current = false
      if (mountedRef.current) {
        if (err instanceof ApiError && err.status === 409) {
          const nextConflict = {latest: err.current as DailyFocus | null}
          conflictRef.current = nextConflict
          setConflict(nextConflict)
        } else {
          setError(message(err, t.focusSaveError))
        }
      }
    } finally {
      inFlight.current = false
      if (mountedRef.current) setSaving(false)
    }
  }

  const scheduleAutosave = () => {
    clearAutosaveTimer()
    if (composingRef.current || conflictRef.current) return
    autosaveTimerRef.current = window.setTimeout(() => {
      autosaveTimerRef.current = undefined
      if (!mountedRef.current || composingRef.current || conflictRef.current) return
      void save()
    }, FOCUS_AUTOSAVE_DELAY_MS)
  }

  const saveRef = useRef(save)
  saveRef.current = save
  const restoredCheckedRef = useRef(false)

  useEffect(() => {
    if (restoredCheckedRef.current || focus === undefined) return
    restoredCheckedRef.current = true
    if (hasLocalEditRef.current || inFlight.current) return
    const pending = draft.latest()
    if (!pending) return
    if (pending.value === (latestRef.current?.content ?? '')) {
      draft.clear()
      return
    }
    hasLocalEditRef.current = true
    scheduleAutosave()
  }, [focus])

  useEffect(() => {
    mountedRef.current = true
    const flushNow = () => {
      clearAutosaveTimer()
      composingRef.current = false
      if (!hasLocalEditRef.current) return
      void saveRef.current()
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') flushNow()
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('pagehide', flushNow)
    return () => {
      mountedRef.current = false
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('pagehide', flushNow)
      flushNow()
    }
  }, [draftKey])

  return <section className="focus-card"><div className="section-label">Daily focus</div><label htmlFor="focus">{t.focusQuestion}</label>
    <textarea id="focus" placeholder={t.focusPlaceholder} value={draft.draft?.value ?? latest?.content ?? ''} onCompositionStart={() => {
      composingRef.current = true
      clearAutosaveTimer()
    }} onCompositionEnd={event => {
      composingRef.current = false
      const nextValue = event.currentTarget.value
      if (!inFlight.current && nextValue === (latestRef.current?.content ?? '')) {
        hasLocalEditRef.current = false
        clearAutosaveTimer()
        draft.clear()
        setError('')
        return
      }
      hasLocalEditRef.current = true
      if (draft.latest()?.value !== nextValue) draft.edit(nextValue, latestRef.current?.version ?? 0)
      scheduleAutosave()
    }} onChange={event => {
      const nextValue = event.target.value
      if (!composingRef.current && !inFlight.current && nextValue === (latestRef.current?.content ?? '')) {
        hasLocalEditRef.current = false
        clearAutosaveTimer()
        draft.clear()
        setError('')
        return
      }
      hasLocalEditRef.current = true
      draft.edit(nextValue, latestRef.current?.version ?? 0)
      scheduleAutosave()
    }} onBlur={() => {
      composingRef.current = false
      clearAutosaveTimer()
      void save()
    }} />
    {error && <p className="error" role="alert">{error} <button type="button" className="focus-retry" disabled={saving} onClick={() => void save()}>{t.focusRetry}</button></p>}
    {draft.storageError && <p className="error" role="alert">{t.focusDraftStorageUnavailable}</p>}
    {conflict && <div className="conflict"><strong>{t.focusConflictTitle}</strong><p>{t.focusConflictBody}</p>
      <button disabled={saving} onClick={() => void save(conflict.latest?.version ?? 0)}>{t.focusOverwrite}</button>
      <button disabled={saving} onClick={() => {setSaved(conflict.latest);draft.clear();conflictRef.current = null;setConflict(null)}}>{t.focusLoadLatest}</button>
    </div>}
  </section>
}
const ENTRY_TYPES: readonly EntryType[] = ['task', 'note', 'event']

function TypeSegmented({
  value,
  disabled,
  skipBlurSave,
  onChange,
}: {
  value: EntryType
  disabled?: boolean
  skipBlurSave?: boolean
  onChange: (next: EntryType) => void
}) {
  const { t } = useI18n()
  const activeIndex = Math.max(0, ENTRY_TYPES.indexOf(value))
  return (
    <div
      className="segmented has-indicator"
      style={{ '--seg-index': activeIndex } as CSSProperties}
    >
      <span className="segmented-indicator" aria-hidden="true" data-seg-index={activeIndex} />
      {ENTRY_TYPES.map(item => (
        <button
          type="button"
          key={item}
          data-skip-blur-save={skipBlurSave ? '' : undefined}
          disabled={disabled}
          className={value === item ? 'active' : ''}
          aria-pressed={value === item}
          onClick={() => onChange(item)}
        >
          {t.entryTypeLabel(item)}
        </button>
      ))}
    </div>
  )
}

type CreatedParent = { id: string; scope: Scope; scopeKey: string }
type PendingChild = { id: string; title: string }
type NewEntrySaveResult = { ok: boolean; parent: CreatedParent | null; createdChildIds: string[] }

function NewEntry({scope,date,onClose,onSave}:{scope:Scope,date:Date,onClose:()=>void,onSave:(entry:object, subItems: PendingChild[], existingParent: CreatedParent | null)=>Promise<NewEntrySaveResult>}) {
  const { t } = useI18n()
  const [text,setText] = useState(''), [note,setNote] = useState(''), [type,setType] = useState<EntryType>('task')
  const [pendingChildren, setPendingChildren] = useState<PendingChild[]>([])
  const [childDraft, setChildDraft] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [emptyHint, setEmptyHint] = useState(false)
  const [createdParent, setCreatedParent] = useState<CreatedParent | null>(null)
  const drawerRef = useRef<BottomDrawerHandle>(null)
  const titleInputRef = useRef<HTMLInputElement>(null)
  const pendingChildSeqRef = useRef(0)
  const submittingRef = useRef(false)
  const completedRef = useRef(false)
  const createdParentRef = useRef<CreatedParent | null>(null)
  const trimmed = text.trim()
  const addPendingChild = () => {
    const nextTitle = childDraft.trim()
    if (!nextTitle) return
    setPendingChildren(prev => [...prev, { id: `pending-${++pendingChildSeqRef.current}`, title: nextTitle }])
    setChildDraft('')
  }
  const removePendingChild = (id: string) => {
    setPendingChildren(prev => prev.filter(item => item.id !== id))
  }
  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (submittingRef.current || completedRef.current) return
    if (!createdParentRef.current && !trimmed) {
      setEmptyHint(true)
      titleInputRef.current?.focus()
      return
    }
    const draftTitle = childDraft.trim()
    let subItems = pendingChildren
    if (draftTitle) {
      const nextChild = { id: `pending-${++pendingChildSeqRef.current}`, title: draftTitle }
      subItems = [...pendingChildren, nextChild]
      setPendingChildren(subItems)
      setChildDraft('')
    }
    if (createdParentRef.current && subItems.length === 0) {
      completedRef.current = true
      submittingRef.current = true
      setSubmitting(true)
      drawerRef.current?.close()
      return
    }
    submittingRef.current = true
    setSubmitting(true)
    try {
      const payload: Record<string, unknown> = { title: trimmed, type, scope, scope_key: keyFor(scope, date) }
      if (note.trim()) payload.content_md = note
      const result = await onSave(payload, subItems, createdParentRef.current)
      if (result.parent) {
        createdParentRef.current = result.parent
        setCreatedParent(result.parent)
      }
      if (result.createdChildIds.length > 0) {
        const done = new Set(result.createdChildIds)
        setPendingChildren(prev => prev.filter(item => !done.has(item.id)))
      }
      if (result.ok) {
        completedRef.current = true
        drawerRef.current?.close()
        return
      }
    } finally {
      if (!completedRef.current) {
        submittingRef.current = false
        setSubmitting(false)
      }
    }
  }
  const hasPendingSubs = pendingChildren.length > 0 || !!childDraft.trim()
  return (
    <BottomDrawer
      ref={drawerRef}
      className="entry-drawer new-entry-drawer"
      hideCloseButton
      srCloseButton
      onBeforeClose={() => !submittingRef.current}
      onClose={onClose}
    >
      <div className="entry-drawer-head">
        <TypeSegmented value={type} disabled={submitting || !!createdParent} onChange={setType} />
      </div>
      <div className="entry-drawer-body">
        <form id="new-entry-form" className="editorial-form" noValidate onSubmit={event => void handleSubmit(event)}>
          <input
            ref={titleInputRef}
            className={`detail-title editorial-title-input${emptyHint ? ' is-invalid-quiet' : ''}`}
            aria-label={t.titleAria}
            aria-invalid={emptyHint || undefined}
            placeholder={t.newEntryTitlePlaceholder}
            value={text}
            disabled={submitting || !!createdParent}
            onChange={event => { setText(event.target.value); if (emptyHint && event.target.value.trim()) setEmptyHint(false) }}
            autoFocus
          />
          <textarea
            className="body-editor"
            aria-label={t.noteAria}
            placeholder={t.notePlaceholder}
            value={note}
            disabled={submitting || !!createdParent}
            onChange={event => setNote(event.target.value)}
          />
        </form>
        <div className="section-label detail-section">{t.subEntriesLabel}</div>
        {pendingChildren.map(item => (
          <div className="entry-row detail-sub-row" key={item.id}>
            <span className="entry-mark" aria-hidden="true">
              <Mark entry={{ type: 'task', status: 'open' } as Entry} />
            </span>
            <span className="entry-text"><span>{item.title}</span></span>
            <button
              type="button"
              className="drawer-sub-remove"
              aria-label={t.removeSubEntryAria(item.title)}
              disabled={submitting}
              onClick={() => removePendingChild(item.id)}
            >
              <X size={14} />
            </button>
          </div>
        ))}
        <div className="inline-form detail-sub-form">
          <input
            placeholder={t.addSubEntryPlaceholder}
            value={childDraft}
            disabled={submitting}
            onChange={event => setChildDraft(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing && childDraft.trim()) {
                event.preventDefault()
                addPendingChild()
              }
            }}
          />
          <button
            type="button"
            className="drawer-text-action"
            disabled={submitting || !childDraft.trim()}
            onClick={addPendingChild}
          >
            {t.addButton}
          </button>
        </div>
      </div>
      <div className="entry-drawer-footer">
        <button
          type="button"
          className="drawer-footer-cancel"
          disabled={submitting}
          onClick={() => drawerRef.current?.requestClose()}
        >
          {t.cancelButton}
        </button>
        <button
          type="submit"
          form="new-entry-form"
          className="drawer-footer-save"
          disabled={submitting || (!createdParent && !trimmed)}
        >
          {submitting ? t.addingButton : createdParent ? (hasPendingSubs ? t.retryButton : t.doneButton) : t.addButton}
        </button>
      </div>
    </BottomDrawer>
  )
}
type EntryText = {title: string, content: string}
const isEntryText = (value: unknown): value is EntryText =>
  typeof value === 'object' && value !== null && 'title' in value && typeof value.title === 'string' &&
  'content' in value && typeof value.content === 'string'

const DETAIL_AUTOSAVE_DELAY_MS = 600
const DETAIL_SAVED_FEEDBACK_MS = 1800
const isSameEntryText = (draftValue: EntryText, entry: Pick<Entry, 'title' | 'content_md'>) =>
  draftValue.title === entry.title && draftValue.content === entry.content_md

function Detail({draftKey,entry,api,onClose,onChanged,beginEntryMutation,onOpenChild}:{
  draftKey:string, entry:Entry, api:Api, onClose:()=>void, onChanged:()=>void,
  beginEntryMutation:() => { succeed: () => void; fail: () => void },
  onOpenChild:(entry:Entry)=>void
}) {
  const { t } = useI18n()
  const [data,setData] = useState(entry)
  const dataRef = useRef(data)
  const [error,setError] = useState('')
  const [conflict,setConflict] = useState<Entry|null>(null)
  const conflictRef = useRef<Entry|null>(null)
  const [busy,setBusy] = useState('')
  const [manualSaving,setManualSaving] = useState(false)
  const [needsManualSave,setNeedsManualSave] = useState(false)
  const [justSaved,setJustSaved] = useState(false)
  const inFlight = useRef(false)
  const actionInFlightRef = useRef(false)
  const manualSavingRef = useRef(false)
  const everAutosavedRef = useRef(false)
  const editSeqRef = useRef(0)
  const flushPromiseRef = useRef<Promise<boolean> | null>(null)
  const flushOptionsRef = useRef<{ drainAll: boolean, overrideVersion?: number }>({
    drainAll: false,
  })
  const autosaveTimerRef = useRef<number | undefined>(undefined)
  const savedFeedbackTimerRef = useRef<number | undefined>(undefined)
  const closingRef = useRef(false)
  const closeFailedForDraftRef = useRef<Draft<EntryText> | null>(null)
  const mountedRef = useRef(true)
  const loadSequence = useRef(0)
  const loadedEntryIdRef = useRef<string | null>(null)
  const drawerRef = useRef<BottomDrawerHandle>(null)
  const draft = useDraft(draftKey,isEntryText)
  const child = useDraft(`${draftKey}:child`,isText)
  const {title:heading,content} = draft.draft?.value ?? {title:data.title,content:data.content_md}
  const hasTextChanges = !!draft.draft && !isSameEntryText(draft.draft.value, data)
  const controlsBusy = !!busy || manualSaving
  const canSave = !controlsBusy && !conflict && (needsManualSave || hasTextChanges)
  const path = `/api/entries/${entry.id}`
  const load = () => api.request<Entry>(path)
  const setLatest = (next: Entry) => {
    if (next.version >= dataRef.current.version) {
      dataRef.current = {...dataRef.current,...next}
    }
    setData(current => next.version >= current.version ? {...current,...next} : current)
  }
  const updateConflict = (next: Entry | null) => {
    conflictRef.current = next
    setConflict(next)
  }
  const clearAutosaveTimer = () => {
    window.clearTimeout(autosaveTimerRef.current)
    autosaveTimerRef.current = undefined
  }
  const clearSavedFeedback = () => {
    window.clearTimeout(savedFeedbackTimerRef.current)
    savedFeedbackTimerRef.current = undefined
    setJustSaved(false)
  }
  const showSavedFeedback = () => {
    if (!mountedRef.current) return
    window.clearTimeout(savedFeedbackTimerRef.current)
    setJustSaved(true)
    savedFeedbackTimerRef.current = window.setTimeout(() => {
      savedFeedbackTimerRef.current = undefined
      if (mountedRef.current) setJustSaved(false)
    }, DETAIL_SAVED_FEEDBACK_MS)
  }
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      clearAutosaveTimer()
      window.clearTimeout(savedFeedbackTimerRef.current)
    }
  }, [])
  useEffect(() => {
    if (entry.children === undefined) return
    if (sameEntryChildren(entry.children, dataRef.current.children)) return
    dataRef.current = { ...dataRef.current, children: entry.children }
    setData(current => ({ ...current, children: entry.children }))
  }, [entry.children])
  useEffect(() => {
    const hasAuthoritativeChildren = entry.parent_id !== null || entry.children !== undefined
    if (
      loadedEntryIdRef.current === entry.id
      && entry.version <= dataRef.current.version
      && hasAuthoritativeChildren
    ) {
      return
    }
    loadedEntryIdRef.current = entry.id
    const sequence = ++loadSequence.current
    void load().then(result => { if (sequence === loadSequence.current) setLatest(result) })
      .catch(err => { if (sequence === loadSequence.current) setError(message(err, t.detailLoadError)) })
    return () => { loadSequence.current++ }
  }, [api,entry.id,entry.version])
  const perform = async (action: string, work: () => Promise<void>) => {
    if (actionInFlightRef.current) return
    if (flushPromiseRef.current) {
      await flushPromiseRef.current
    }
    if (inFlight.current || actionInFlightRef.current || !mountedRef.current) return
    actionInFlightRef.current = true
    inFlight.current = true
    setBusy('action')
    setError('')
    const mutation = beginEntryMutation()
    try {
      await work()
      mutation.succeed()
      onChanged()
    }
    catch (err) {
      mutation.fail()
      if (mountedRef.current) setError(message(err,action))
    } finally {
      inFlight.current = false
      actionInFlightRef.current = false
      if (mountedRef.current) setBusy('')
    }
  }
  const hasPendingTextChanges = () => {
    const pending = draft.latest()
    return !!pending && !isSameEntryText(pending.value, dataRef.current)
  }
  const runTextSave = async (pending: Draft<EntryText>, version?: number): Promise<boolean> => {
    if (conflictRef.current && version === undefined) return false
    if (inFlight.current) return false
    inFlight.current = true
    if (mountedRef.current) setError('')
    const mutation = beginEntryMutation()
    try {
      const result = await api.request<Entry>(path,'PATCH',{
        title:pending.value.title,
        content_md:pending.value.content,
        base_version:version ?? pending.baseVersion,
      })
      mutation.succeed()
      if (mountedRef.current) setLatest(result)
      else if (result.version >= dataRef.current.version) dataRef.current = {...dataRef.current,...result}
      everAutosavedRef.current = true
      draft.saved(pending,result.version)
      if (mountedRef.current) updateConflict(null)
      closeFailedForDraftRef.current = null
      onChanged()
      return true
    } catch (err) {
      mutation.fail()
      closeFailedForDraftRef.current = pending
      if (mountedRef.current) {
        if (err instanceof ApiError && err.status === 409 && err.current) updateConflict(err.current as Entry)
        else setError(message(err, t.detailSaveError))
      }
      return false
    } finally {
      inFlight.current = false
    }
  }
  const flushTextSave = (
    version?: number,
    { drainAll = true }: { drainAll?: boolean } = {},
  ): Promise<boolean> => {
    clearAutosaveTimer()
    if (flushPromiseRef.current) {
      if (drainAll) flushOptionsRef.current.drainAll = true
      if (version !== undefined) flushOptionsRef.current.overrideVersion = version
      return flushPromiseRef.current
    }
    flushOptionsRef.current = { drainAll, overrideVersion: version }
    const task = (async () => {
      try {
        while (true) {
          if (!flushOptionsRef.current.drainAll && autosaveTimerRef.current !== undefined) return true
          const pending = draft.latest()
          if (!pending || isSameEntryText(pending.value, dataRef.current)) {
            if (pending) draft.clear()
            return true
          }
          if (inFlight.current) return false
          const overrideVersion = flushOptionsRef.current.overrideVersion
          flushOptionsRef.current.overrideVersion = undefined
          const ok = await runTextSave(pending, overrideVersion)
          if (!ok) return false
        }
      } finally {
        flushPromiseRef.current = null
        flushOptionsRef.current = { drainAll: false }
      }
    })()
    flushPromiseRef.current = task
    return task
  }
  const scheduleAutosave = () => {
    clearAutosaveTimer()
    if (conflictRef.current) return
    autosaveTimerRef.current = window.setTimeout(() => {
      autosaveTimerRef.current = undefined
      if (!mountedRef.current || closingRef.current) return
      if (actionInFlightRef.current) {
        scheduleAutosave()
        return
      }
      void flushTextSave(undefined, { drainAll: false })
    }, DETAIL_AUTOSAVE_DELAY_MS)
  }
  const editText = (next: EntryText) => {
    editSeqRef.current++
    clearSavedFeedback()
    closeFailedForDraftRef.current = null
    if (!flushPromiseRef.current && isSameEntryText(next, dataRef.current)) {
      clearAutosaveTimer()
      draft.clear()
      setError('')
      if (!everAutosavedRef.current) setNeedsManualSave(false)
      return
    }
    setNeedsManualSave(true)
    draft.edit(next, dataRef.current.version)
    scheduleAutosave()
  }
  const handleFieldBlur = (event: ReactFocusEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    if (event.relatedTarget instanceof HTMLElement && event.relatedTarget.closest('[data-skip-blur-save]')) return
    if (closingRef.current || conflictRef.current) return
    clearAutosaveTimer()
    if (!flushPromiseRef.current && !hasPendingTextChanges()) {
      if (draft.latest()) draft.clear()
      return
    }
    void flushTextSave(undefined, { drainAll: false })
  }
  const save = (version?: number) => {
    if (manualSavingRef.current) return
    clearAutosaveTimer()
    closeFailedForDraftRef.current = null
    if (version === undefined && !hasPendingTextChanges() && !flushPromiseRef.current) {
      if (draft.latest()) draft.clear()
      if (!conflictRef.current) {
        setError('')
        setNeedsManualSave(false)
        everAutosavedRef.current = false
        showSavedFeedback()
      }
      return
    }
    const seqAtStart = editSeqRef.current
    manualSavingRef.current = true
    setManualSaving(true)
    void flushTextSave(version, { drainAll: true }).then(ok => {
      manualSavingRef.current = false
      if (!mountedRef.current) return
      setManualSaving(false)
      if (ok && !closingRef.current && !hasPendingTextChanges() && editSeqRef.current === seqAtStart) {
        setNeedsManualSave(false)
        everAutosavedRef.current = false
        showSavedFeedback()
      }
    })
  }
  const prepareClose = (): boolean | Promise<boolean> => {
    if (closingRef.current) return false
    clearAutosaveTimer()
    const pending = draft.latest()
    const dirty = !!pending && !isSameEntryText(pending.value, dataRef.current)
    if (!flushPromiseRef.current && !dirty) {
      if (inFlight.current) return false
      if (pending) draft.clear()
      return true
    }
    if (!flushPromiseRef.current && closeFailedForDraftRef.current && pending === closeFailedForDraftRef.current) {
      if (inFlight.current) return false
      draft.flush()
      return true
    }
    if (inFlight.current && !flushPromiseRef.current) return false
    closingRef.current = true
    return flushTextSave(undefined, { drainAll: true }).then(ok => {
      closingRef.current = false
      if (ok) return true
      closeFailedForDraftRef.current = draft.latest()
      draft.flush()
      return false
    })
  }
  const closeAndRun = (action: () => void) => {
    const result = prepareClose()
    if (typeof result === 'boolean') {
      if (result) action()
      return
    }
    void result.then(ok => {
      if (ok) action()
    })
  }
  const changeType = (item: EntryType) => {
    if (dataRef.current.type === item) return
    clearAutosaveTimer()
    void (async () => {
      if (flushPromiseRef.current || hasPendingTextChanges()) {
        const ok = await flushTextSave()
        if (!ok) return
      }
      await perform(t.detailChangeTypeError, async () => {
        const next = await api.request<Entry>(path,'PATCH',{type:item})
        setLatest(next)
      })
    })()
  }
  const toggleChild = (item: Entry) => void perform(t.detailUpdateSubError, async () => {
    const updated = await api.request<Entry>(`/api/entries/${item.id}`,'PATCH',{status:item.status==='completed'?'open':'completed'})
    loadSequence.current++
    setData(current => ({...current,children:current.children?.map(row => row.id === updated.id ? updated : row)}))
  })
  const addChild = () => {
    const pending = child.draft
    if (!pending?.value.trim()) return
    void perform(t.detailAddSubError, async () => {
      const added = await api.request<Entry>('/api/entries','POST',{title:pending.value,type:'task',scope:data.scope,scope_key:data.scope_key,parent_id:data.id})
      loadSequence.current++
      child.saved(pending, 0)
      setData(current => ({...current,children:[...(current.children ?? []).filter(item => item.id !== added.id),added]}))
    })
  }
  const handleSaveAndClose = () => {
    if (manualSavingRef.current || closingRef.current) return
    clearAutosaveTimer()
    closeFailedForDraftRef.current = null
    if (!hasPendingTextChanges() && !flushPromiseRef.current) {
      if (draft.latest()) draft.clear()
      if (!conflictRef.current) {
        setError('')
        setNeedsManualSave(false)
        everAutosavedRef.current = false
        drawerRef.current?.close()
      }
      return
    }
    manualSavingRef.current = true
    setManualSaving(true)
    void flushTextSave(undefined, { drainAll: true }).then(ok => {
      manualSavingRef.current = false
      if (!mountedRef.current) return
      setManualSaving(false)
      if (ok) {
        setNeedsManualSave(false)
        everAutosavedRef.current = false
        drawerRef.current?.close()
      }
    })
  }
  return <BottomDrawer ref={drawerRef} className="entry-drawer detail-drawer" hideCloseButton srCloseButton onClose={onClose} onBeforeClose={prepareClose}>
    <div className="entry-drawer-head">
      <TypeSegmented value={data.type} disabled={controlsBusy} skipBlurSave onChange={changeType} />
    </div>
    <div className="entry-drawer-body">
      <input className="detail-title editorial-title-input" value={heading} disabled={busy === 'action'} onChange={event => editText({title:event.target.value,content})} onBlur={handleFieldBlur} aria-label={t.titleAria}/>
      <textarea className="body-editor" placeholder={t.notePlaceholder} value={content} disabled={busy === 'action'} onChange={event => editText({title:heading,content:event.target.value})} onBlur={handleFieldBlur} />
      {error && <p className="error" role="alert">{error} {canSave && <button type="button" className="focus-retry" data-skip-blur-save disabled={controlsBusy} onClick={() => save()}>{t.retryButton}</button>}</p>}
      {(draft.storageError || child.storageError) && <p className="error" role="alert">{t.detailDraftStorageUnavailable}</p>}
      {conflict && <div className="conflict"><strong>{t.detailConflictTitle}</strong><p>{t.detailConflictBody}</p><button type="button" data-skip-blur-save disabled={controlsBusy} onClick={() => save(conflict.version)}>{t.focusOverwrite}</button><button type="button" data-skip-blur-save disabled={controlsBusy} onClick={() => {setLatest(conflict);draft.clear();updateConflict(null);closeFailedForDraftRef.current = null;setNeedsManualSave(false);everAutosavedRef.current = false}}>{t.focusLoadLatest}</button></div>}
      <div className="section-label detail-section">{t.subEntriesLabel}</div>
      {data.children?.map(item => <div className="entry-row detail-sub-row" key={item.id}>
        <button type="button" className="entry-mark" data-skip-blur-save aria-label={item.status==='completed'?t.markReopenSub:t.markCompleteSub} disabled={controlsBusy} onClick={() => toggleChild(item)}><Mark entry={item} /></button>
        <button type="button" className="entry-text" data-skip-blur-save onClick={() => closeAndRun(() => onOpenChild(item))}>{item.title}</button>
      </div>)}
      <div className="inline-form detail-sub-form"><input placeholder={t.addSubEntryPlaceholder} value={child.draft?.value ?? ''} disabled={busy === 'action'} onChange={event => child.edit(event.target.value,0)} onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing && child.draft?.value.trim()) { event.preventDefault(); addChild() } }} /><button type="button" className="drawer-text-action" data-skip-blur-save disabled={controlsBusy || !child.draft?.value.trim()} onClick={addChild}>{t.addButton}</button></div>
    </div>
    <div className="entry-drawer-footer">
      <button type="button" className="drawer-footer-cancel" data-skip-blur-save disabled={controlsBusy} onClick={() => drawerRef.current?.requestClose()}>{t.cancelButton}</button>
      <button type="button" className="drawer-footer-save" data-skip-blur-save disabled={controlsBusy || !!conflict} onClick={handleSaveAndClose}>{manualSaving ? t.savingButton : justSaved ? t.savedButton : t.saveButton}</button>
    </div>
  </BottomDrawer>
}
