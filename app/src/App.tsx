import { useTimelineSwipe } from './useTimelineSwipe'
import { Plus, X, CalendarDays, CalendarRange, Calendar, LayoutGrid, Sparkle } from 'lucide-react'
import {MiniCalendar, Mark, Ring} from './JournalUI'
import { App as NativeApp } from '@capacitor/app'
import { Capacitor } from '@capacitor/core'
import { useEffect, useEffectEvent, useMemo, useRef, useState } from 'react'
import type { FocusEvent as ReactFocusEvent } from 'react'
import { useJournal } from './store'
import { ApiError } from './lib/storage'
import type { Api } from './lib/storage'
import { shortSha256Hex } from './lib/hash'
import { addDays, dateKey, dateKeyInTimeZone, keyFor, parseDate, weekDays } from './lib/date'
import { applyTheme, loadTheme, saveTheme, THEMES, type ThemeId } from './lib/theme'
import type { Connection, DailyFocus, Entry, EntryType, Habit, Heatmap, Scope } from './lib/types'
import { EntryList } from './EntryList'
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
} from './appUpdater'
import './style.css'
import './habits/habits.css'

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
  drainPromise?: Promise<void>
  resolveDrain?: () => void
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
const title = (value: string) => value[0].toUpperCase()+value.slice(1)
const shortDate = (date: Date) => date.toLocaleDateString('en-US',{month:'short',day:'numeric',weekday:'short'})
const weekdays = ['S','M','T','W','T','F','S']

export default function App() {
  const journal = useJournal()
  const today = () => journal.today
  const { api, scope, date, entries, habits, focus } = journal
  const [page, setPage] = useState<'timeline'|'habits'>('timeline')
  const pageRef = useRef(page)
  pageRef.current = page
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
      flushAllPendingHabitLogs()
      setSelectedHabitId(null)
    } else if (page !== 'timeline') {
      flushAllPendingHabitLogs()
      setPage('timeline')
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
  const [reassignConfirm, setReassignConfirm] = useState<{ entry: Entry; scope: Scope; key: string } | null>(null)
  const [reassignBusy, setReassignBusy] = useState(false)
  const [deleteConfirm, setDeleteConfirm] = useState<{ entry: Entry; onDone?: () => void } | null>(null)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [localAppVersion, setLocalAppVersion] = useState<AppVersionInfo | null>(null)
  const [availableUpdate, setAvailableUpdate] = useState<AvailableUpdate | null>(null)
  const [updateModalOpen, setUpdateModalOpen] = useState(false)
  const dismissedUpdateCodeRef = useRef<number | null>(null)
  const checkedUpdateConnectionRef = useRef<string | null>(null)
  const [toast, setToast] = useState<{ entry: Entry; cascadedIds?: string[]; deletedAt?: number } | null>(null)
  const toastTimerRef = useRef<number | undefined>(undefined)
  const activeToast = useRef<{ entry: Entry; cascadedIds?: string[]; deletedAt?: number } | null>(null)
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

  const run = async (action: () => Promise<unknown>) => {
    const mutation = journal.beginResourceMutation('entries')
    try {
      await action()
      mutation.succeed()
      await journal.refresh({ force: true, resources: ['entries', 'badges'] })
      clearFailure()
    } catch (error) {
      mutation.fail()
      reportFailure(error instanceof Error ? error.message : 'Something went wrong')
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
      entry.resolveDrain?.()
    }
    habitLogQueueRef.current.clear()
    heatmapMinSeqRef.current.clear()
    inFlightHeatmapSeqsRef.current.clear()
    latestHeatmapRequestRef.current.clear()
    lastHabitHardRevisionRef.current = -1
    lastHabitFetchTodayRef.current = ''
    setHeatmapRecords({})
  }, [api])

  const hydrateAndReplayPersistedHabitLogs = useEffectEvent((resetRetries = false) => {
    const source = habitLogBucketRef.current
    if (!api || !source || !journal.contextReady || journal.authError) return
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
          reportFailure(firstFailure.reason instanceof Error ? firstFailure.reason.message : 'Unable to load habits')
        }
      } catch (error) {
        if (error instanceof ApiError && error.status === 429) {
          journal.queueRateLimitRecovery({ habits: true })
        }
        if (active) reportFailure(error instanceof Error ? error.message : 'Unable to load habits')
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
        if (active) reportFailure(error instanceof Error ? error.message : 'Unable to load habit history')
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
    let active = true
    void checkForAppUpdate(api)
      .then(result => {
        if (!active) return
        if (result.status === 'up_to_date' || result.status === 'available') {
          checkedUpdateConnectionRef.current = checkKey
          setLocalAppVersion(result.local)
        }
        if (result.status === 'available' && dismissedUpdateCodeRef.current !== result.update.versionCode) {
          setAvailableUpdate(result.update)
          setUpdateModalOpen(true)
        }
      })
      .catch(() => {})
    return () => { active = false }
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
    const finishQueueEntry = () => {
      if (habitLogQueueRef.current.get(key) === entry) {
        habitLogQueueRef.current.delete(key)
      }
      entry.resolveDrain?.()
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
        finishQueueEntry()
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
            reportFailure('Too many requests. Please try again shortly.')
          } else {
            reportFailure(error instanceof Error ? error.message : 'Unable to save check-in')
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
    options?: { urgent?: boolean },
  ): Promise<void> => {
    const entry = habitLogQueueRef.current.get(key)
    if (!entry) return
    if (entry.timer !== undefined) {
      window.clearTimeout(entry.timer)
      entry.timer = undefined
    }
    if (!api) return
    if (!entry.drainPromise) {
      entry.drainPromise = new Promise<void>(resolve => { entry.resolveDrain = resolve })
    }
    const finishQueueEntry = () => {
      if (habitLogQueueRef.current.get(key) === entry) {
        habitLogQueueRef.current.delete(key)
      }
      entry.resolveDrain?.()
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
      return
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
            reportFailure('Date updated. Please confirm today’s check-in.')
          }
          void journal.syncContext()
          return
        }
        await dispatchHabitLogPut(key, entry)
        return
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
        reportFailure('Date updated. Please confirm today’s check-in.')
      }
      void journal.syncContext()
      return
    }

    // Confirm server's current date before committing a "today" check-in when not in urgent unload flush.
    if (entry.isTodayAction && !options?.urgent) {
      entry.phase = 'checking_context'
      const myToken = ++entry.contextCheckToken
      const serverToday = await journal.confirmServerToday()
      if (entry.contextCheckToken !== myToken) {
        return entry.drainPromise
      }
      if (!serverToday) {
        entry.phase = 'idle'
        if (api.isRateLimited()) {
          const waitMs = Math.max(1000, api.getRateLimitRemainingMs())
          entry.timer = window.setTimeout(() => {
            entry.timer = undefined
            void flushHabitLogKey(key)
          }, waitMs)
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
        }
        return entry.drainPromise
      }
      if (serverToday !== entry.day) {
        entry.phase = 'idle'
        deletePersistedHabitLogIfMatching(habitLogBucketRef.current, key, entry.intentVersion)
        finishQueueEntry()
        if (mounted.current && entry.confirmedCount !== null && entry.habit) {
          applyLocalHabitCount(entry.habit, entry.day, entry.confirmedCount)
          reportFailure('Date updated. Please confirm today’s check-in.')
        }
        return
      }
      entry.retryCount = 0
      if (api.isRateLimited()) {
        entry.phase = 'idle'
        const waitMs = Math.max(1000, api.getRateLimitRemainingMs())
        entry.timer = window.setTimeout(() => {
          entry.timer = undefined
          void flushHabitLogKey(key)
        }, waitMs)
        return entry.drainPromise
      }
    }

    await dispatchHabitLogPut(key, entry)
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
      reportFailure(`Too many requests. Try again in ${remainSec}s.`)
      return
    }
    const currentToday = todayRef.current
    const isTodayAction = options?.isTodayAction ?? (day === currentToday)
    if (isTodayAction && journal.timeZone && dateKeyInTimeZone(Date.now(), journal.timeZone) !== currentToday) {
      void journal.syncContext()
      reportFailure('Date updated. Please confirm today’s check-in.')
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

  const flushHabitLogsForHabit = async (habitId: string) => {
    for (const key of [...habitLogQueueRef.current.keys()]) {
      if (key.startsWith(`${habitId}:`)) {
        await flushHabitLogKey(key)
      }
    }
  }

  const toggleHabitPause = (habit: Habit) => {
    if (!api) return
    const nextArchived = habit.archived ? 0 : 1
    void (async () => {
      if (nextArchived === 1) {
        await flushHabitLogsForHabit(habit.id)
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
        reportFailure(error instanceof Error ? error.message : 'Action failed. Please try again.')
      }
    })()
  }
  const clearToast = () => {
    window.clearTimeout(toastTimerRef.current)
    activeToast.current = null
    setToast(null)
  }
  const showDeleted = (entry: Entry, cascadedIds?: string[], deletedAt?: number) => {
    if (!mounted.current) return
    window.clearTimeout(toastTimerRef.current)
    const next = {
      entry,
      ...(cascadedIds?.length ? { cascadedIds } : {}),
      ...(deletedAt ? { deletedAt } : {}),
    }
    activeToast.current = next
    setToast(next)
    toastTimerRef.current = window.setTimeout(clearToast, 5000)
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
    void run(async () => { await api!.request(`/api/entries/${entry.id}`,'DELETE'); showDeleted(entry) })
  }
  const editStatus = (entry: Entry, status: string) => run(() => api!.request(`/api/entries/${entry.id}`,'PATCH',{status}))
  const items = (filter: (entry: Entry) => boolean) => entries.filter(filter)
  const [openSwipe, setOpenSwipe] = useState<string | null>(null)
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set())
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
        reportFailure(error instanceof Error ? error.message : 'Something went wrong')
        if (!(error instanceof ApiError && error.status === 429)) {
          void journal.refresh({ force: true, resources: ['entries', 'badges'] })
        }
      }
    })()
  }
  const drag = useEntryDrag(move, journal.setScope)
  const renderRows = (list: Entry[], listScope: Scope, listKey: string) => <EntryList entries={list} dropIndicator={drag.indicator?.scope === listScope && drag.indicator.key === listKey ? drag.indicator : null} expandedIds={expandedIds} onToggleExpand={toggleExpand} openSwipe={openSwipe} setOpenSwipe={setOpenSwipe} onOpen={setDetail} onStatus={editStatus} onDelete={remove} onMigrate={setMigrate} onDragStart={drag.start} draggedEntryId={drag.preview?.entry.id} />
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
  const showChromelessNav = page === 'timeline' || !selectedHabit
  const syncLabel = journal.authError ? 'Token required' : journal.connected ? 'Synced' : 'Connecting'
  const groups: {key:string,label:string,day?:Date}[] = scope === 'week' ? weekDays(date).map(day => ({key:dateKey(day),label:shortDate(day),day})) : scope === 'month' ? Array.from({length:new Date(date.getFullYear(),date.getMonth()+1,0).getDate()},(_,i) => { const day = new Date(date.getFullYear(),date.getMonth(),i+1,12); return {key:dateKey(day),label:shortDate(day),day} }) : scope === 'year' ? Array.from({length:12},(_,i) => ({key:`${date.getFullYear()}-${String(i+1).padStart(2,'0')}`,label:new Date(date.getFullYear(),i,1).toLocaleDateString('en-US',{month:'long'})})) : []
  return <div className={`app-shell${page === 'habits' ? ' is-habits' : ''}`} ref={drag.surfaceRef}>
    {showChromelessNav && (
      <header className="chromeless-nav">
        <div className="chromeless-nav-inner">
          <nav className="chromeless-tabs" aria-label="Views">
            <button
              type="button"
              className={`chromeless-tab${page === 'timeline' ? ' is-active' : ''}`}
              aria-current={page === 'timeline' ? 'page' : undefined}
              onClick={() => {
                if (page !== 'timeline') {
                  flushAllPendingHabitLogs()
                  setSelectedHabitId(null)
                  setPage('timeline')
                }
              }}
            >
              Journal
            </button>
            <span className="chromeless-sep" aria-hidden="true">/</span>
            <button
              type="button"
              className={`chromeless-tab${page === 'habits' ? ' is-active' : ''}`}
              aria-current={page === 'habits' ? 'page' : undefined}
              onClick={() => {
                if (page !== 'habits') {
                  setPage('habits')
                }
              }}
            >
              Habits
            </button>
          </nav>
          <button
            type="button"
            className="connection-state chromeless-sync-btn"
            aria-label="Connection settings"
            onClick={() => setSettings(true)}
          >
            <span className={journal.connected ? 'dot online' : 'dot'} aria-hidden="true" />
            <span>{syncLabel}</span>
          </button>
        </div>
      </header>
    )}
    {page==='timeline' && <nav className="bottom-nav">{scopes.map(item => <button className={scope === item ? 'active' : ''} aria-current={scope === item ? 'true' : undefined} data-drop-capsule data-drop-scope={item} data-drop-key={keyFor(item,date)} key={item} onClick={() => {journal.setScope(item);setOpenSwipe(null)}}>{({day:<CalendarDays/>,week:<CalendarRange/>,month:<Calendar/>,year:<LayoutGrid/>})[item]}{title(item)}{journal.badges[item] > 0 && <span>{journal.badges[item]}</span>}</button>)}</nav>}
    {journal.authError ? (
      <div className="notice" role="alert"><span>The server rejected the API token. Update it in Settings.</span><button type="button" onClick={() => {clearFailure();setSettings(true)}}>Settings</button></div>
    ) : journal.error ? (
      <div className="notice" role="alert"><span>{journal.error}</span><button type="button" onClick={() => {clearFailure();setSettings(true)}}>Settings</button></div>
    ) : failure && (
      <div className="notice is-transient" role="alert"><span>{failure.text}</span><button type="button" className="notice-dismiss" aria-label="Dismiss" onClick={clearFailure}><X size={15}/></button></div>
    )}
    {page === 'timeline' ? <main className={`content ${scope}-view ${scope === 'month' ? 'month-log' : ''}`} data-timeline {...swipe}>
      <section className="date-nav">
        <div className="date-nav-row">
          <h1>{scope === 'day' ? date.toLocaleDateString('en-US',{month:'long',day:'numeric'}) : scope === 'week' ? `${shortDate(weekDays(date)[0])} – ${shortDate(weekDays(date)[6])}` : scope === 'month' ? date.toLocaleDateString('en-US',{month:'long',year:'numeric'}) : date.getFullYear()}</h1>
          {dateKey(date) !== today() && <button type="button" className="today-button" onClick={() => journal.setDate(parseDate(today()))}>Today</button>}
        </div>
        <p className="masthead-subtitle">{scope==='day'?date.toLocaleDateString('en-US',{weekday:'long'})+' · '+date.getFullYear():title(scope)+' log'}</p>
        <div className="masthead-rule" aria-hidden="true" />
      </section>
      {scope==='day' && <MiniCalendar date={date} today={today()} select={journal.setDate}/> }
      {scope === 'day' && habits.length > 0 && <section className="habits-strip"><div className="section-label">Habits</div><div className="habit-pills">{habits.map(habit => {
        const queued = habitLogQueueRef.current.get(`${habit.id}:${dateKey(date)}`)
        const displayHabit = queued ? { ...habit, count: queued.desiredCount } : habit
        return <button key={habit.id} onClick={() => checkHabit(displayHabit, dateKey(date), { knownBaselineCount: habit.count ?? 0, isTodayAction: dateKey(date) === today() })}><Ring habit={displayHabit}/><span>{displayHabit.name}<small>{displayHabit.count ?? 0} / {displayHabit.daily_goal}</small></span></button>
      })}</div></section>}
      {scope !== 'day' && <section className="pool drop-zone" data-drop-scope={scope} data-drop-key={keyFor(scope,date)}><div className="section-label">ALL {scope.toUpperCase()}</div>{renderRows(periodEntries, scope, keyFor(scope,date))}</section>}
      {scope === 'day' ? <section className="day-entries drop-zone" data-drop-scope="day" data-drop-key={dateKey(date)}><div className="log"><div className="section-label">Daily log</div>{renderRows(periodEntries, 'day', dateKey(date))}<button className="inline-add" onClick={()=>setNewEntry(true)}><Plus/>New entry</button></div><FocusCard key={JSON.stringify([dataSource,dateKey(date)])} draftKey={`bullet.draft.focus:${JSON.stringify([dataSource,dateKey(date)])}`} focus={focus} onSave={async (content,base_version) => {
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
      }} /></section> : groups.map((group,index) => {
        const isToday = group.key === today()
        const monthDay = scope === 'month' ? group.day : undefined
        const weekStart = monthDay?.getDay() === 1 && index > 0
        const childScope = scope === 'year' ? 'month' : 'day'
        const drillDown = () => {
          journal.setDate(group.day ?? parseDate(`${group.key}-01`))
          journal.setScope(childScope)
          setOpenSwipe(null)
        }
        return <section key={group.key} data-drop-scope={childScope} data-drop-key={group.key}
          className={`date-group drop-zone${monthDay ? ' month-group' : ''}${weekStart ? ' week-start' : ''}${isToday ? ' is-today' : ''}`}
          onClick={event => {if (scope === 'year' && !drag.preview && !(event.target as HTMLElement).closest('button, .entry-container, summary')) drillDown()}}>
          <button className="group-label" onClick={drillDown} aria-current={isToday ? 'date' : undefined} aria-label={monthDay ? group.label : undefined}>
            {monthDay ? <><span>{monthDay.getDate()}</span><span>{weekdays[monthDay.getDay()]}</span></> : <>{group.label}{isToday && <span> TODAY</span>}</>}
          </button>
          <div className="date-group-entries">{renderRows(items(item => item.scope === childScope && item.scope_key === group.key), childScope, group.key)}</div>
        </section>
      })}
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
            onBack={() => {
              flushAllPendingHabitLogs()
              setSelectedHabitId(null)
            }}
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
    {page === 'timeline' && <button type="button" className="add-button" onClick={() => setNewEntry(true)} aria-label="New entry"><svg width="20" height="20" viewBox="0 0 20 20" stroke="currentColor" strokeWidth={2} strokeLinecap="round" fill="none" aria-hidden="true" style={{display:'block'}}><line x1="4" y1="10" x2="16" y2="10" /><line x1="10" y1="4" x2="10" y2="16" /></svg></button>}
    {drag.preview && <div ref={drag.previewRef} className="drag-preview" aria-hidden="true" style={{width:drag.preview.width,transform:drag.preview.position}}>
      <span className="entry-mark"><Mark entry={drag.preview.entry}/></span>
      <span className="drag-preview-title">{drag.preview.entry.title}</span>
    </div>}
    {toast && <div className="toast">Entry deleted <button onClick={() => run(async () => {
      await api!.request(`/api/entries/${toast.entry.id}`,'PATCH',{
        deleted_at:null,
        ...(toast.cascadedIds?.length ? { restore_ids: toast.cascadedIds } : {}),
        ...(toast.cascadedIds?.length && toast.deletedAt ? { expected_deleted_at: toast.deletedAt } : {}),
      })
      if (activeToast.current === toast) clearToast()
    })}>Undo</button></div>}
    {settings && <Settings
      initial={journal.connection}
      api={api}
      theme={theme}
      onSelectTheme={handleSelectTheme}
      appVersion={localAppVersion}
      onVersionLoaded={setLocalAppVersion}
      onUpdateAvailable={update => {
        setAvailableUpdate(update)
        setUpdateModalOpen(true)
      }}
      onClose={() => setSettings(false)}
      onSave={value => {
        checkedUpdateConnectionRef.current = null
        journal.connect(value)
        setSettings(false)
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
    {newEntry && <NewEntry scope={scope} date={date} onClose={() => setNewEntry(false)} onSave={(value) => run(async () => {await api!.request('/api/entries','POST',value);setNewEntry(false)})} />}
    {detail && <Detail key={JSON.stringify([dataSource,detail.id])} draftKey={`bullet.draft.entry:${JSON.stringify([dataSource,detail.id])}`} entry={detail} api={api!} onClose={() => setDetail(null)} onChanged={() => void journal.refresh({ force: true, resources: ['entries', 'badges'] })} beginEntryMutation={() => journal.beginResourceMutation('entries')} onOpenChild={setDetail} onDeleted={showDeleted} onRequestCascadeDelete={latest => setDeleteConfirm({ entry: latest, onDone: () => setDetail(null) })} />}
    {migrate && <MoveForwardModal key={migrate.id} entry={migrate} todayKey={journal.today} onClose={() => {setMigrate(null);setReassignConfirm(null)}} onSelect={(targetScope,key) => {
      if (migrate.status === 'migrated' || migrate.status === 'scheduled') {
        setReassignConfirm({ entry: migrate, scope: targetScope, key })
        return
      }
      void run(async () => {
        await api!.request(`/api/entries/${migrate.id}/migrate`,'POST',{scope:targetScope,scope_key:key})
        setMigrate(null)
      })
    }} />}
    {reassignConfirm && <ReassignConfirmModal
      entry={reassignConfirm.entry}
      targetScope={reassignConfirm.scope}
      targetKey={reassignConfirm.key}
      busy={reassignBusy}
      onCancel={() => setReassignConfirm(null)}
      onConfirm={() => {
        if (reassignBusy) return
        setReassignBusy(true)
        void (async () => {
          const mutation = journal.beginResourceMutation('entries')
          try {
            await api!.request(`/api/entries/${reassignConfirm.entry.id}/migrate`, 'POST', {
              scope: reassignConfirm.scope,
              scope_key: reassignConfirm.key,
              reassign: true,
            })
            mutation.succeed()
            setReassignConfirm(null)
            setMigrate(null)
            await journal.refresh({ force: true, resources: ['entries', 'badges'] })
            clearFailure()
          } catch (error) {
            mutation.fail()
            setReassignConfirm(null)
            reportFailure(error instanceof Error ? error.message : 'Something went wrong')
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
            reportFailure(error instanceof Error ? error.message : 'Something went wrong')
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
          await flushHabitLogsForHabit(habitEditor.id)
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
              setSelectedHabitId(current => current === removedId ? null : current)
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

const handledEscapeEvents = new WeakSet<Event>()

function Modal({children,onClose}:{children:React.ReactNode,onClose:()=>void}) {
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
  return <div className="overlay modal-overlay" onClick={onClose}><div className="modal" onClick={event => event.stopPropagation()}><button ref={closeRef} type="button" className="modal-close" data-skip-blur-save onClick={onClose} aria-label="Close"><X/></button>{children}</div></div>
}

type ManualCheckState =
  | { kind: 'idle' }
  | { kind: 'checking' }
  | { kind: 'up_to_date' }
  | { kind: 'available'; version: string }
  | { kind: 'error'; message: string }

function Settings({
  initial,
  api,
  theme,
  onSelectTheme,
  appVersion,
  onVersionLoaded,
  onUpdateAvailable,
  onClose,
  onSave,
}: {
  initial: Connection | null
  api: Api | null
  theme: ThemeId
  onSelectTheme: (theme: ThemeId) => void
  appVersion: AppVersionInfo | null
  onVersionLoaded: (info: AppVersionInfo) => void
  onUpdateAvailable: (update: AvailableUpdate) => void
  onClose: () => void
  onSave: (value: Connection) => void
}) {
  const [url, setUrl] = useState(initial?.url ?? window.location.origin)
  const [token, setToken] = useState(initial?.token ?? '')
  const [checkState, setCheckState] = useState<ManualCheckState>({ kind: 'idle' })
  const updaterSupported = isAndroidUpdaterSupported()
  const mountedRef = useRef(true)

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
    setCheckState({ kind: 'checking' })
    void checkForAppUpdate(api)
      .then(result => {
        if (!mountedRef.current) return
        if (result.status === 'unsupported') {
          setCheckState({ kind: 'idle' })
          return
        }
        onVersionLoaded(result.local)
        if (result.status === 'available') {
          setCheckState({ kind: 'available', version: result.update.version })
          onUpdateAvailable(result.update)
        } else {
          setCheckState({ kind: 'up_to_date' })
        }
      })
      .catch(error => {
        if (!mountedRef.current) return
        setCheckState({
          kind: 'error',
          message: error instanceof Error ? error.message : 'Unable to check for updates',
        })
      })
  }

  return <Modal onClose={onClose}>
    <h2>Connection</h2>
    <p className="muted">Connect your journal to your server.</p>
    <form onSubmit={event => {event.preventDefault();onSave({url,token})}}>
      <label>Server address<input type="url" value={url} onChange={event => setUrl(event.target.value)} required /></label>
      <label>API token (optional)<input type="password" value={token} onChange={event => setToken(event.target.value)} /></label>
      <button className="primary">Save connection</button>
    </form>
    <section className="settings-theme" aria-label="Theme">
      <div className="settings-theme-row">
        <span className="settings-theme-label">Theme</span>
        <div className="theme-options" role="radiogroup" aria-label="Background theme">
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
    {updaterSupported && <section className="settings-update" aria-label="App updates">
      <div className="section-label">APP UPDATES</div>
      <div className="settings-update-row">
        <div>
          <strong>Current version</strong>
          <p className="muted">
            {appVersion ? `v${appVersion.versionName} (${appVersion.versionCode})` : 'Loading…'}
          </p>
        </div>
        <button
          type="button"
          className="outlined"
          disabled={!api || checkState.kind === 'checking'}
          onClick={handleCheckUpdates}
        >
          {checkState.kind === 'checking' ? 'Checking…' : 'Check for updates'}
        </button>
      </div>
      {checkState.kind === 'up_to_date' && <p className="update-status is-ok">Up to date</p>}
      {checkState.kind === 'available' && <p className="update-status is-available">Version {checkState.version} available</p>}
      {checkState.kind === 'error' && <p className="error" role="alert">{checkState.message}</p>}
    </section>}
  </Modal>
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
        setError(err instanceof Error ? err.message : 'Unable to install update')
      })
      .finally(() => {
        if (mountedRef.current) setDownloading(false)
      })
  }

  const pct = progress && progress.percent >= 0 ? Math.min(100, Math.max(0, progress.percent)) : null

  return <Modal onClose={() => { if (!downloading) onClose() }}>
    <div className="update-modal">
      <p className="eyebrow">APP UPDATE</p>
      <h2>Version {update.version} available</h2>
      <p className="muted update-meta">
        v{update.localVersionName} → v{update.version} · {formatBytes(update.size)}
      </p>
      {update.notes && <p className="update-notes">{update.notes}</p>}
      {(downloading || progress) && <div className="update-progress" aria-live="polite">
        <div className="update-progress-head">
          <span>{downloading ? 'Downloading update…' : installerOpened ? 'Download verified' : permissionRequired ? 'Download verified' : 'Download status'}</span>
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
        <strong>Allow installing unknown apps</strong>
        <p>Enable “Allow from this source” for Bullet in Android settings, then return here and tap Update now again.</p>
      </div>}
      {installerOpened && <p className="update-status is-ok" role="status">Android installer opened. Follow the prompt to finish updating.</p>}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="reassign-actions update-actions">
        <button type="button" className="outlined" disabled={downloading} onClick={onClose}>Later</button>
        <button type="button" className="primary" disabled={downloading} onClick={startDownload}>
          {downloading ? 'Downloading…' : 'Update now'}
        </button>
      </div>
    </div>
  </Modal>
}

const isText = (value: unknown): value is string => typeof value === 'string'
const message = (error: unknown, action: string) => error instanceof Error ? `${action}: ${error.message}` : action

const FOCUS_AUTOSAVE_DELAY_MS = 700

function FocusCard({draftKey,focus,onSave}:{draftKey:string,focus:DailyFocus|null|undefined,onSave:(content:string,baseVersion:number)=>Promise<DailyFocus>}) {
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
          setError(message(err,'Unable to save daily focus'))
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

  return <section className="focus-card"><div className="section-label"><Sparkle/>Daily focus</div><label htmlFor="focus">What's my focus today?</label>
    <textarea id="focus" placeholder="A thought, a focus, a reflection…" value={draft.draft?.value ?? latest?.content ?? ''} onCompositionStart={() => {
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
    {error && <p className="error" role="alert">{error} <button type="button" className="focus-retry" disabled={saving} onClick={() => void save()}>Retry</button></p>}
    {draft.storageError && <p className="error" role="alert">Local draft storage is unavailable. Keep this page open until you save.</p>}
    {conflict && <div className="conflict"><strong>Daily focus changed on another device.</strong><p>Choose which version to keep.</p>
      <button disabled={saving} onClick={() => void save(conflict.latest?.version ?? 0)}>Overwrite</button>
      <button disabled={saving} onClick={() => {setSaved(conflict.latest);draft.clear();conflictRef.current = null;setConflict(null)}}>Load latest</button>
    </div>}
  </section>
}
function NewEntry({scope,date,onClose,onSave}:{scope:Scope,date:Date,onClose:()=>void,onSave:(entry:object)=>void}) {
  const [text,setText] = useState(''), [type,setType] = useState<EntryType>('task')
  return <Modal onClose={onClose}><p className="eyebrow">{title(scope)} · {keyFor(scope,date)}</p><h2>New entry</h2><form onSubmit={event => {event.preventDefault();onSave({title:text,type,scope,scope_key:keyFor(scope,date)})}}><label>Title<input value={text} onChange={event => setText(event.target.value)} autoFocus required /></label><div className="segmented">{(['task','note','event'] as EntryType[]).map(item => <button type="button" className={type===item?'active':''} onClick={() => setType(item)} key={item}>{title(item)}</button>)}</div><button className="primary">Add entry</button></form></Modal>
}
type EntryText = {title: string, content: string}
const isEntryText = (value: unknown): value is EntryText =>
  typeof value === 'object' && value !== null && 'title' in value && typeof value.title === 'string' &&
  'content' in value && typeof value.content === 'string'

const DETAIL_AUTOSAVE_DELAY_MS = 600
const DETAIL_SAVED_FEEDBACK_MS = 1800
const isSameEntryText = (draftValue: EntryText, entry: Pick<Entry, 'title' | 'content_md'>) =>
  draftValue.title === entry.title && draftValue.content === entry.content_md

function Detail({draftKey,entry,api,onClose,onChanged,beginEntryMutation,onOpenChild,onDeleted,onRequestCascadeDelete}:{
  draftKey:string, entry:Entry, api:Api, onClose:()=>void, onChanged:()=>void,
  beginEntryMutation:() => { succeed: () => void; fail: () => void },
  onOpenChild:(entry:Entry)=>void, onDeleted:(entry:Entry)=>void, onRequestCascadeDelete:(latest:Entry)=>void
}) {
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
      .catch(err => { if (sequence === loadSequence.current) setError(message(err,'Unable to load entry')) })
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
        else setError(message(err,'Unable to save entry'))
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
  const closeAndRun = (action: () => void) => {
    if (closingRef.current) return
    clearAutosaveTimer()
    const pending = draft.latest()
    const dirty = !!pending && !isSameEntryText(pending.value, dataRef.current)
    if (!flushPromiseRef.current && !dirty) {
      if (inFlight.current) return
      if (pending) draft.clear()
      action()
      return
    }
    if (!flushPromiseRef.current && closeFailedForDraftRef.current && pending === closeFailedForDraftRef.current) {
      if (inFlight.current) return
      draft.flush()
      action()
      return
    }
    if (inFlight.current && !flushPromiseRef.current) return
    closingRef.current = true
    void flushTextSave(undefined, { drainAll: true }).then(ok => {
      closingRef.current = false
      if (ok) {
        action()
      } else {
        closeFailedForDraftRef.current = draft.latest()
        draft.flush()
      }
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
      await perform('Unable to change entry type', async () => {
        const next = await api.request<Entry>(path,'PATCH',{type:item})
        setLatest(next)
      })
    })()
  }
  const handleDelete = () => {
    if (actionInFlightRef.current || closingRef.current) return
    clearAutosaveTimer()
    void (async () => {
      if (flushPromiseRef.current) {
        await flushPromiseRef.current
      }
      if (!mountedRef.current || closingRef.current) return
      const current = dataRef.current
      if ((current.status === 'migrated' || current.status === 'scheduled') && current.forwarded_to && current.forwarded_to.status !== 'deleted') {
        onRequestCascadeDelete(current)
        return
      }
      await perform('Unable to delete entry', async () => {
        await api.request(path,'DELETE')
        draft.clear()
        onDeleted(current)
        onClose()
      })
    })()
  }
  const toggleChild = (item: Entry) => void perform('Unable to update sub-entry', async () => {
    const updated = await api.request<Entry>(`/api/entries/${item.id}`,'PATCH',{status:item.status==='completed'?'open':'completed'})
    loadSequence.current++
    setData(current => ({...current,children:current.children?.map(row => row.id === updated.id ? updated : row)}))
  })
  const addChild = () => {
    const pending = child.draft
    if (!pending?.value.trim()) return
    void perform('Unable to add sub-entry', async () => {
      const added = await api.request<Entry>('/api/entries','POST',{title:pending.value,type:'task',scope:data.scope,scope_key:data.scope_key,parent_id:data.id})
      loadSequence.current++
      child.saved(pending, 0)
      setData(current => ({...current,children:[...(current.children ?? []).filter(item => item.id !== added.id),added]}))
    })
  }
  return <Modal onClose={() => closeAndRun(onClose)}><p className="eyebrow">{title(data.scope)} · {data.scope_key}</p>
    <input className="detail-title" value={heading} disabled={busy === 'action'} onChange={event => editText({title:event.target.value,content})} onBlur={handleFieldBlur} aria-label="Title"/>
    <textarea className="body-editor" placeholder="Write a note…" value={content} disabled={busy === 'action'} onChange={event => editText({title:heading,content:event.target.value})} onBlur={handleFieldBlur} />
    <button type="button" className="primary" data-skip-blur-save disabled={!canSave} onClick={() => save()}>{manualSaving ? 'Saving…' : justSaved ? 'Saved' : 'Save'}</button>
    {error && <p className="error" role="alert">{error}</p>}
    {(draft.storageError || child.storageError) && <p className="error" role="alert">Local draft storage is unavailable. Keep this entry open until you save.</p>}
    {conflict && <div className="conflict"><strong>This entry changed on another device.</strong><p>Choose which version to keep.</p><button type="button" data-skip-blur-save disabled={controlsBusy} onClick={() => save(conflict.version)}>Overwrite</button><button type="button" data-skip-blur-save disabled={controlsBusy} onClick={() => {setLatest(conflict);draft.clear();updateConflict(null);closeFailedForDraftRef.current = null;setNeedsManualSave(false);everAutosavedRef.current = false}}>Load latest</button></div>}
    <div className="section-label detail-section">SUB-ENTRIES</div>
    {data.children?.map(item => <div className="entry-row" key={item.id}>
      <button type="button" className="entry-mark" data-skip-blur-save aria-label={item.status==='completed'?'Reopen sub-entry':'Complete sub-entry'} disabled={controlsBusy} onClick={() => toggleChild(item)}><Mark entry={item} /></button>
      <button type="button" className="entry-text" data-skip-blur-save onClick={() => closeAndRun(() => onOpenChild(item))}>{item.title}</button>
    </div>)}
    <div className="inline-form"><input placeholder="Add a sub-entry" value={child.draft?.value ?? ''} disabled={busy === 'action'} onChange={event => child.edit(event.target.value,0)} /><button type="button" data-skip-blur-save disabled={controlsBusy || !child.draft?.value.trim()} onClick={addChild}>Add</button></div>
    <div className="section-label detail-section">TYPE</div>
    <div className="segmented">{(['task','note','event'] as EntryType[]).map(item => <button type="button" key={item} data-skip-blur-save disabled={controlsBusy} className={data.type===item?'active':''} onClick={() => changeType(item)}>{title(item)}</button>)}</div>
    <div className="detail-actions">
      <button type="button" className="danger" data-skip-blur-save disabled={controlsBusy} onClick={handleDelete}>Delete</button>
    </div>
  </Modal>
}
