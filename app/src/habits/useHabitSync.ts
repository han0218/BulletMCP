import { useEffect, useEffectEvent, useMemo, useRef, useState } from 'react'
import type { Dispatch, SetStateAction } from 'react'
import { addDays, dateKey, dateKeyInTimeZone, parseDate } from '../lib/date'
import { useI18n } from '../lib/i18n'
import { ApiError } from '../lib/storage'
import type { Habit, Heatmap } from '../lib/types'
import type { useJournal } from '../store'
import type { HabitFormPayload } from './HabitEditorModal'
import {
  clearPersistedHabitLogBucket,
  deletePersistedHabitLogIfMatching,
  habitLogStorageBucket,
  migratePersistedHabitLogBucket,
  nextIntentVersion,
  readPersistedHabitLogs,
  tokenFallbackHabitLogBucket,
  writePersistedHabitLog,
} from './habitLogStorage'
import { applyLogToHeatmap, computePriorStreakTail } from './metrics'

const HABIT_CHECKIN_DEBOUNCE_MS = 400
const COVER_HEATMAP_DAYS = 14
export const DETAIL_HEATMAP_DAYS = 365
const HEATMAP_FOREGROUND_COOLDOWN_MS = 45_000
const MAX_REPLAY_BACKOFF_MS = 30_000
const MAX_REPLAY_AUTO_RETRIES = 5

export interface HabitHeatmapRecord {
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

export interface SetHabitCountOptions {
  knownBaselineCount?: number
  isTodayAction?: boolean
  requireFullHistory?: boolean
}

export interface UseHabitSyncParams {
  journal: ReturnType<typeof useJournal>
  page: 'timeline' | 'habits'
  date: Date
  selectedHabitId: string | null
  setSelectedHabitId: Dispatch<SetStateAction<string | null>>
  onReturnFromDetail: () => void
  reportFailure: (text: string) => void
  clearFailure: () => void
}

export function useHabitSync({
  journal,
  page,
  date,
  selectedHabitId,
  setSelectedHabitId,
  onReturnFromDetail,
  reportFailure,
  clearFailure,
}: UseHabitSyncParams) {
  const { t } = useI18n()
  const { api, habits } = journal
  const pageRef = useRef(page)
  pageRef.current = page
  const selectedHabitIdRef = useRef<string | null>(selectedHabitId)
  selectedHabitIdRef.current = selectedHabitId
  const mounted = useRef(false)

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
    }
  }, [])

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
        if (nextArchived === 0 && dateKey(date) !== journal.today) {
          void reconcileHabitFromServer({ ...habit, archived: 0 }, journal.today)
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

  const submitHabitEditor = async (
    target: Habit | 'new',
    value: HabitFormPayload | null,
    closeEditor: () => void,
  ) => {
    if (target !== 'new' && value?.archived === 1) {
      const flushed = await flushHabitLogsForHabit(target.id)
      if (!flushed) {
        throw new Error(t.habitsPauseSyncError)
      }
    }
    const mutation = journal.beginResourceMutation('habits')
    try {
      if (target === 'new') {
        const created = await api!.request<Partial<Habit>>('/api/habits', 'POST', value)
        mutation.succeed()
        closeEditor()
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
          void reconcileHabitFromServer(nextHabit, journal.today)
        } else {
          journal.refreshHabits()
        }
        await journal.refresh({ force: true, resources: ['habits'] })
      } else {
        const path = `/api/habits/${target.id}`
        if (value) {
          const patched = await api!.request<Partial<Habit>>(path, 'PATCH', value)
          mutation.succeed()
          const nextRepeatDays = JSON.stringify(value.repeat_days)
          const merged: Habit = {
            ...target,
            name: value.name,
            color: value.color,
            icon: value.icon,
            daily_goal: value.daily_goal,
            repeat_days: nextRepeatDays,
            ...(value.archived !== undefined ? { archived: value.archived } : {}),
            ...(patched && typeof patched === 'object' ? patched : {}),
            count: target.count,
          }
          setAllHabits(prev => prev.map(item => item.id === target.id ? merged : item))
          closeEditor()
          const statsRelevantChange =
            merged.daily_goal !== target.daily_goal
            || merged.repeat_days !== target.repeat_days
            || (target.archived === 1 && merged.archived === 0 && dateKey(date) !== journal.today)
          if (statsRelevantChange) {
            void reconcileHabitFromServer(merged, journal.today)
          }
          await journal.refresh({ force: true, resources: ['habits'] })
        } else {
          await api!.request(path, 'DELETE')
          mutation.succeed()
          const removedId = target.id
          setAllHabits(items => items.filter(item => item.id !== removedId))
          setSelectedHabitId(current => {
            if (current === removedId) {
              onReturnFromDetail()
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
          closeEditor()
          await journal.refresh({ force: true, resources: ['habits'] })
        }
      }
    } catch (error) {
      mutation.fail()
      throw error
    }
  }

  const getDisplayHabit = (habit: Habit, dayKey: string): Habit => {
    const queued = habitLogQueueRef.current.get(`${habit.id}:${dayKey}`)
    return queued ? { ...habit, count: queued.desiredCount } : habit
  }

  const syncLegacyPendingLogs = () => {
    const legacyBucket = api?.connection.url.replace(/\/$/, '') ?? ''
    migratePersistedHabitLogBucket(legacyBucket, habitLogBucketRef.current)
    setLegacyPendingCount(0)
    hydrateAndReplayPersistedHabitLogs(true)
  }

  const discardLegacyPendingLogs = () => {
    clearPersistedHabitLogBucket(api?.connection.url.replace(/\/$/, '') ?? '')
    setLegacyPendingCount(0)
  }

  return {
    allHabits,
    heatmaps,
    heatmapRecords,
    habitLogBucket,
    legacyPendingCount,
    syncLegacyPendingLogs,
    discardLegacyPendingLogs,
    getDisplayHabit,
    checkHabit,
    setHabitCountOptimistic,
    toggleHabitPause,
    submitHabitEditor,
    flushAllPendingHabitLogs,
  }
}
