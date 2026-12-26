import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Api, ApiError, loadConnection, saveConnection, type SseChangeMeta } from './lib/storage'
import type { Connection, DailyFocus, Entry, Habit, Scope } from './lib/types'
import { dateKey, dateKeyInTimeZone, keyFor, msSinceMidnightInTimeZone, msUntilNextMidnightInTimeZone, parseDate } from './lib/date'
import type { MoveTarget } from './useEntryDrag'

const isActiveEntry = (item: Entry) => !['completed', 'cancelled', 'migrated', 'scheduled'].includes(item.status)
const VIEW_CACHE_TTL_MS = 15_000
const VIEW_CACHE_MAX_ENTRIES = 32
const NAV_BURST_WINDOW_MS = 250
const NAV_DEBOUNCE_MS = 180
const CONTEXT_REUSE_TTL_MS = 30_000
const MIDNIGHT_CONFIRM_MARGIN_MS = 120_000
const HABIT_SSE_SUPPRESS_TTL_MS = 1500
const RESOURCE_SSE_SUPPRESS_TTL_MS = 2000
const WAKE_SYNC_COALESCE_MS = 1800

export type RefreshResource = 'entries' | 'habits' | 'focus' | 'badges'
export type SseResource = 'entries' | 'habits' | 'habit_logs' | 'daily_focus'

const ALL_REFRESH_RESOURCES: readonly RefreshResource[] = ['entries', 'habits', 'focus', 'badges']

type CachedView = {
  entries: Entry[]
  habits: Habit[]
  focus: DailyFocus | null
  badges: Record<Scope, number>
  fetchedAt: number
}

type CacheStore = {
  api: Api | null
  views: Map<string, CachedView>
  habits: Map<string, { value: Habit[]; fetchedAt: number }>
  focus: Map<string, { value: DailyFocus | null; fetchedAt: number }>
  badges: Map<string, { value: Record<Scope, number>; fetchedAt: number }>
}

type InFlightRefresh = {
  key: string
  resources: Set<RefreshResource>
  force: boolean
  promise: Promise<void>
}

function setBoundedCache<T>(map: Map<string, T>, key: string, value: T) {
  map.delete(key)
  map.set(key, value)
  if (map.size > VIEW_CACHE_MAX_ENTRIES) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
}

function locateEntry(entries: Entry[], id: string): { item: Entry; parentId: string | null } | null {
  for (const row of entries) {
    if (row.id === id) return { item: row, parentId: null }
    const child = row.children?.find(c => c.id === id)
    if (child) return { item: child, parentId: row.id }
  }
  return null
}

function insertTopLevel(entries: Entry[], moved: Entry, targetScope: Scope, targetKey: string, targetIndex?: number): Entry[] {
  if (!isActiveEntry(moved)) return [...entries, moved]
  const targetPeers = entries.filter(item => item.scope === targetScope && item.scope_key === targetKey && isActiveEntry(item))
  const desiredIndex = targetIndex !== undefined ? Math.max(0, Math.min(targetIndex, targetPeers.length)) : targetPeers.length
  const reordered = [...targetPeers.slice(0, desiredIndex), moved, ...targetPeers.slice(desiredIndex)]
    .map((item, index) => ({ ...item, sort_order: index }))
  if (targetPeers.length === 0) return [...entries, ...reordered]
  let cursor = 0
  const replaced: Entry[] = []
  for (const item of entries) {
    if (item.scope === targetScope && item.scope_key === targetKey && isActiveEntry(item)) {
      replaced.push(reordered[cursor++])
      if (cursor === targetPeers.length) replaced.push(reordered[cursor++])
    } else {
      replaced.push(item)
    }
  }
  return replaced
}

function applyMoveStep(
  entries: Entry[],
  entry: Entry,
  target: MoveTarget,
): { entries: Entry[]; moved: Entry; oldParentId: string | null } | null {
  const { scope: targetScope, key: targetKey, parentId: targetParentId, targetIndex } = target
  const located = locateEntry(entries, entry.id)
  if (!located) return null
  const { item: current, parentId: oldParentId } = located

  if (oldParentId !== null && targetParentId === oldParentId) {
    if (targetIndex === undefined) return null
    const parent = entries.find(item => item.id === oldParentId)
    const children = parent?.children ?? []
    const currentIndex = children.findIndex(item => item.id === current.id)
    if (!parent || currentIndex === -1) return null
    const desiredIndex = Math.max(0, Math.min(targetIndex, children.length - 1))
    if (desiredIndex === currentIndex) return null
    const remaining = children.filter(item => item.id !== current.id)
    const reordered = [...remaining.slice(0, desiredIndex), children[currentIndex], ...remaining.slice(desiredIndex)]
      .map((item, index) => ({ ...item, sort_order: index }))
    return {
      entries: entries.map(item => item.id === oldParentId ? { ...item, children: reordered } : item),
      moved: current,
      oldParentId,
    }
  }

  if (targetParentId !== null) {
    if (targetParentId === current.id) return null
    const targetParent = entries.find(item => item.id === targetParentId)
    if (!targetParent) return null
    if (oldParentId === null && (current.children?.length ?? 0) > 0) return null
    const stripped = oldParentId === null
      ? entries.filter(item => item.id !== current.id)
      : entries.map(item => item.id === oldParentId
        ? { ...item, children: (item.children ?? []).filter(child => child.id !== current.id).map((child, index) => ({ ...child, sort_order: index })) }
        : item)
    const nested: Entry = {
      ...current,
      parent_id: targetParentId,
      scope: targetParent.scope,
      scope_key: targetParent.scope_key,
      children: undefined,
    }
    const nextEntries = stripped.map(item => {
      if (item.id !== targetParentId) return item
      const existing = item.children ?? []
      const desiredIndex = targetIndex !== undefined ? Math.max(0, Math.min(targetIndex, existing.length)) : existing.length
      const nextChildren = [...existing.slice(0, desiredIndex), nested, ...existing.slice(desiredIndex)]
        .map((child, index) => ({ ...child, sort_order: index }))
      return { ...item, children: nextChildren }
    })
    return { entries: nextEntries, moved: current, oldParentId }
  }

  if (oldParentId !== null) {
    const stripped = entries.map(item => item.id === oldParentId
      ? { ...item, children: (item.children ?? []).filter(child => child.id !== current.id).map((child, index) => ({ ...child, sort_order: index })) }
      : item)
    const promoted: Entry = { ...current, parent_id: null, scope: targetScope, scope_key: targetKey, children: [] }
    return { entries: insertTopLevel(stripped, promoted, targetScope, targetKey, targetIndex), moved: current, oldParentId }
  }

  const sameScope = current.scope === targetScope && current.scope_key === targetKey
  if (sameScope) {
    if (targetIndex === undefined || !isActiveEntry(current)) return null
    const peers = entries.filter(item => item.scope === targetScope && item.scope_key === targetKey && isActiveEntry(item))
    const currentIndex = peers.findIndex(item => item.id === current.id)
    if (currentIndex === -1) return null
    const desiredIndex = Math.max(0, Math.min(targetIndex, peers.length - 1))
    if (desiredIndex === currentIndex) return null
    const remaining = peers.filter(item => item.id !== current.id)
    const reordered = [...remaining.slice(0, desiredIndex), peers[currentIndex], ...remaining.slice(desiredIndex)]
      .map((item, index) => ({ ...item, sort_order: index }))
    let cursor = 0
    const nextEntries = entries.map(item =>
      item.scope === targetScope && item.scope_key === targetKey && isActiveEntry(item)
        ? reordered[cursor++]
        : item,
    )
    return { entries: nextEntries, moved: current, oldParentId }
  }
  const moved: Entry = { ...current, scope: targetScope, scope_key: targetKey }
  const without = entries.filter(item => item.id !== current.id)
  return { entries: insertTopLevel(without, moved, targetScope, targetKey, targetIndex), moved: current, oldParentId }
}

export function applyOptimisticEntryMove(entries: Entry[], entry: Entry, target: MoveTarget): Entry[] {
  return applyMoveStep(entries, entry, target)?.entries ?? entries
}

type PendingMove = {
  id: number
  entry: Entry
  target: MoveTarget
  committedAt?: number
}

function projectOptimisticState(
  baseEntries: Entry[],
  baseBadges: Record<Scope, number>,
  pending: readonly PendingMove[],
  currentDate: Date,
): { entries: Entry[]; badges: Record<Scope, number> } {
  let nextEntries = baseEntries
  let nextBadges = baseBadges
  for (const op of pending) {
    const step = applyMoveStep(nextEntries, op.entry, op.target)
    if (!step) continue
    nextEntries = step.entries
    const { moved, oldParentId } = step
    if (moved.type === 'task' && moved.status === 'open') {
      const wasTopLevel = oldParentId === null
      const willBeTopLevel = op.target.parentId === null
      const delta = { ...nextBadges }
      let changed = false
      if (wasTopLevel && (!willBeTopLevel || moved.scope !== op.target.scope || moved.scope_key !== op.target.key)
        && moved.scope_key === keyFor(moved.scope, currentDate)) {
        delta[moved.scope] = Math.max(0, delta[moved.scope] - 1)
        changed = true
      }
      if (willBeTopLevel && (!wasTopLevel || moved.scope !== op.target.scope || moved.scope_key !== op.target.key)
        && op.target.key === keyFor(op.target.scope, currentDate)) {
        delta[op.target.scope] = delta[op.target.scope] + 1
        changed = true
      }
      if (changed) nextBadges = delta
    }
  }
  return { entries: nextEntries, badges: nextBadges }
}

export function useJournal() {
  const [connection, setConnection] = useState(loadConnection)
  const api = useMemo(() => connection ? new Api(connection) : null, [connection])
  const apiRef = useRef<Api | null>(api)
  apiRef.current = api
  const [scope, setScope] = useState<Scope>('day')
  const [date, setDate] = useState(new Date())
  const [today, setToday] = useState(() => dateKey(new Date()))
  const [contextState, setContextState] = useState<{
    api: Api | null
    ready: boolean
    userId: string | null
    timeZone: string | null
  }>({ api: null, ready: false, userId: null, timeZone: null })
  const contextForApi = contextState.api === api ? contextState : null
  const timeZone = contextForApi?.timeZone ?? null
  const userId = contextForApi?.userId ?? null
  const contextReady = contextForApi?.ready ?? false
  const contextReadyRef = useRef(contextReady)
  contextReadyRef.current = contextReady
  const [entries, setEntries] = useState<Entry[]>([])
  const [habits, setHabits] = useState<Habit[]>([])
  const [focus, setFocus] = useState<{api: Api, date: string, value: DailyFocus | null}>()
  const [badges, setBadges] = useState<Record<Scope,number>>({day:0,week:0,month:0,year:0})
  const [connected, setConnected] = useState(false)
  const [error, setError] = useState('')
  const [authError, setAuthError] = useState(false)
  const [habitRevision, setHabitRevision] = useState(0)
  const [habitForegroundSyncSeq, setHabitForegroundSyncSeq] = useState(0)
  const resourceSeqRef = useRef<Record<RefreshResource, number>>({ entries: 0, habits: 0, focus: 0, badges: 0 })
  const bumpResourceSeqs = useCallback((resources: readonly RefreshResource[] = ALL_REFRESH_RESOURCES) => {
    for (const resource of resources) {
      resourceSeqRef.current[resource]++
    }
  }, [])
  const inFlightRefreshesRef = useRef<Set<InFlightRefresh>>(new Set())
  const pendingTrailingRefreshRef = useRef<{ key: string; resources: Set<RefreshResource> } | null>(null)
  const pendingAfterRateLimitRef = useRef<{ context: boolean; habits: boolean; resources: Set<RefreshResource> }>({
    context: false,
    habits: false,
    resources: new Set(),
  })
  const queueAfterRateLimit = useCallback((patch: {
    context?: boolean
    habits?: boolean
    resources?: readonly RefreshResource[]
  }) => {
    if (patch.context) pendingAfterRateLimitRef.current.context = true
    if (patch.habits) pendingAfterRateLimitRef.current.habits = true
    if (patch.resources) {
      for (const res of patch.resources) pendingAfterRateLimitRef.current.resources.add(res)
    }
  }, [])
  const serverEntriesRef = useRef<Entry[]>([])
  const serverBadgesRef = useRef<Record<Scope, number>>({ day: 0, week: 0, month: 0, year: 0 })
  const pendingMovesRef = useRef<PendingMove[]>([])
  const nextMoveIdRef = useRef(0)
  const commitSeqRef = useRef(0)
  const dateRef = useRef(date)
  dateRef.current = date
  const authFailed = useRef(false)
  const todayRef = useRef(today)
  const timeZoneRef = useRef<string | null>(timeZone)
  timeZoneRef.current = timeZone
  const contextPromiseRef = useRef<Promise<string | null> | null>(null)
  const lastContextSyncAtRef = useRef(0)
  const lastWakeSyncAtRef = useRef(0)
  const streamReadyRef = useRef(false)
  const cacheRef = useRef<CacheStore>({ api: null, views: new Map(), habits: new Map(), focus: new Map(), badges: new Map() })
  if (cacheRef.current.api !== api) {
    cacheRef.current = { api, views: new Map(), habits: new Map(), focus: new Map(), badges: new Map() }
  }
  const cacheEpochRef = useRef(0)
  const invalidateCache = useCallback((resources?: readonly RefreshResource[]) => {
    cacheEpochRef.current++
    cacheRef.current.views.clear()
    if (!resources || resources.includes('habits')) cacheRef.current.habits.clear()
    if (!resources || resources.includes('focus')) cacheRef.current.focus.clear()
    if (!resources || resources.includes('badges')) cacheRef.current.badges.clear()
  }, [])
  const navLoadedApiRef = useRef<Api | null>(null)
  const lastScopeRef = useRef<Scope | null>(null)
  const serverSyncDateChangeRef = useRef(false)
  const lastNavTimeRef = useRef(0)
  const navDebounceTimerRef = useRef<number | undefined>(undefined)
  const syncProjected = useCallback(() => {
    const projected = projectOptimisticState(serverEntriesRef.current, serverBadgesRef.current, pendingMovesRef.current, dateRef.current)
    setEntries(projected.entries)
    setBadges(projected.badges)
  }, [])
  const reportAuthError = useCallback(() => {
    authFailed.current = true
    invalidateCache()
    setAuthError(true)
  }, [invalidateCache])
  const inFlightMutationsRef = useRef<Record<SseResource, Set<{ settled: boolean; consumedWhileInFlight: boolean }>>>({
    entries: new Set(),
    habits: new Set(),
    habit_logs: new Set(),
    daily_focus: new Set(),
  })
  const suppressUntilRef = useRef<Record<SseResource, number>>({
    entries: 0,
    habits: 0,
    habit_logs: 0,
    daily_focus: 0,
  })
  const clearAllSuppressTokens = useCallback(() => {
    suppressUntilRef.current.entries = 0
    suppressUntilRef.current.habits = 0
    suppressUntilRef.current.habit_logs = 0
    suppressUntilRef.current.daily_focus = 0
  }, [])
  const refreshHabits = useCallback(() => {
    cacheRef.current.views.clear()
    cacheRef.current.habits.clear()
    setHabitRevision(revision => revision + 1)
  }, [])
  const refreshHabitsSoft = useCallback(() => {
    cacheRef.current.views.clear()
    cacheRef.current.habits.clear()
    setHabitForegroundSyncSeq(seq => seq + 1)
  }, [])
  const consumeResourceSuppress = useCallback((resource: SseResource) => {
    const inFlightSet = inFlightMutationsRef.current[resource]
    for (const token of inFlightSet) {
      if (!token.consumedWhileInFlight) {
        token.consumedWhileInFlight = true
        return true
      }
    }
    const now = Date.now()
    if (suppressUntilRef.current[resource] > now) {
      // Single-slot suppression: consume at most one coalesced echo frame so concurrent writes never leave stale tokens.
      suppressUntilRef.current[resource] = 0
      return true
    }
    suppressUntilRef.current[resource] = 0
    return false
  }, [])
  const patchHabitCount = useCallback((habitId: string, day: string, count: number) => {
    setHabits(prev => {
      if (dateKey(dateRef.current) !== day) return prev
      let changed = false
      const next = prev.map(item => {
        if (item.id !== habitId) return item
        if (item.count === count) return item
        changed = true
        return { ...item, count }
      })
      return changed ? next : prev
    })
    const cachedDay = cacheRef.current.habits.get(day)
    if (cachedDay) {
      cacheRef.current.habits.set(day, {
        ...cachedDay,
        value: cachedDay.value.map(item => item.id === habitId ? { ...item, count } : item),
      })
    }
    for (const [key, view] of cacheRef.current.views.entries()) {
      if (key.endsWith(`|${day}`)) {
        cacheRef.current.views.set(key, {
          ...view,
          habits: view.habits.map(item => item.id === habitId ? { ...item, count } : item),
        })
      }
    }
  }, [])
  const dateString = dateKey(date), activeKey = keyFor(scope,date)
  const badgeQuery = useMemo(() => {
    const parsed = parseDate(dateString)
    return new URLSearchParams(Object.fromEntries((['day','week','month','year'] as Scope[]).map(item => [item,keyFor(item,parsed)]))).toString()
  }, [dateString])
  const viewKey = `${scope}|${activeKey}|${dateString}`
  useEffect(() => {
    pendingMovesRef.current = []
  }, [api, scope, activeKey, dateString])
  const applyViewData = useCallback((
    targetApi: Api,
    targetDateString: string,
    nextEntries: Entry[],
    nextHabits: Habit[],
    nextFocus: DailyFocus | null,
    nextBadges: Record<Scope, number>,
    syncedCommitSeq: number,
  ) => {
    serverEntriesRef.current = nextEntries
    serverBadgesRef.current = nextBadges
    pendingMovesRef.current = pendingMovesRef.current.filter(
      op => op.committedAt === undefined || op.committedAt > syncedCommitSeq,
    )
    const projected = projectOptimisticState(nextEntries, nextBadges, pendingMovesRef.current, dateRef.current)
    setEntries(projected.entries)
    setHabits(nextHabits)
    setFocus(previous => previous?.api === targetApi && previous.date === targetDateString &&
      (previous.value?.version ?? 0) > (nextFocus?.version ?? 0) ? previous : {api:targetApi,date:targetDateString,value:nextFocus})
    setBadges(projected.badges)
    setError('')
  }, [])
  const refresh = useCallback(async (options?: {
    force?: boolean
    resources?: readonly RefreshResource[]
    coalesceInFlight?: boolean
    trailingOnInFlight?: boolean
  }) => {
    if (!api || !navigator.onLine || authFailed.current) return
    const force = options?.force ?? true
    const coalesceInFlight = options?.coalesceInFlight ?? false
    const trailingOnInFlight = options?.trailingOnInFlight ?? false
    const requestedList = options?.resources && options.resources.length > 0
      ? options.resources
      : ALL_REFRESH_RESOURCES
    const requested = new Set<RefreshResource>(requestedList)
    const isFull = requested.size === ALL_REFRESH_RESOURCES.length
    const now = Date.now()

    if (!force && isFull) {
      const cachedView = cacheRef.current.views.get(viewKey)
      if (cachedView) {
        applyViewData(api, dateString, cachedView.entries, cachedView.habits, cachedView.focus, cachedView.badges, commitSeqRef.current)
        if (now - cachedView.fetchedAt < VIEW_CACHE_TTL_MS) return
      }
    }

    const activeForView = [...inFlightRefreshesRef.current].filter(item => item.key === viewKey)
    if (trailingOnInFlight) {
      const overlapping = activeForView.find(item => [...requested].some(res => item.resources.has(res)))
      if (overlapping) {
        const existingTrailing = pendingTrailingRefreshRef.current
        if (existingTrailing && existingTrailing.key === viewKey) {
          for (const res of requested) existingTrailing.resources.add(res)
        } else {
          pendingTrailingRefreshRef.current = { key: viewKey, resources: new Set(requested) }
        }
        return overlapping.promise
      }
    } else {
      const covering = activeForView.find(
        item => [...requested].every(res => item.resources.has(res)) && (!force || (coalesceInFlight && item.force)),
      )
      if (covering) {
        return covering.promise
      }
    }

    if (force) {
      invalidateCache(isFull ? undefined : [...requested])
    }

    const seqs: Partial<Record<RefreshResource, number>> = {}
    for (const res of requested) {
      seqs[res] = ++resourceSeqRef.current[res]
    }
    const startedCacheEpoch = cacheEpochRef.current
    const syncedCommitSeq = commitSeqRef.current

    let entry: InFlightRefresh | null = null
    const task = (async () => {
      try {
        const params = new URLSearchParams({scope,scope_key:activeKey,include_children:'true',include_subentries:'true'})

        const entriesPromise = requested.has('entries')
          ? api.request<Entry[]>(`/api/entries?${params}`)
          : Promise.resolve(undefined)

        const cachedHabits = !force ? cacheRef.current.habits.get(dateString) : undefined
        const habitsPromise = requested.has('habits')
          ? (cachedHabits && now - cachedHabits.fetchedAt < VIEW_CACHE_TTL_MS
              ? Promise.resolve(cachedHabits.value)
              : api.request<Habit[]>(`/api/habits?date=${dateString}`))
          : Promise.resolve(undefined)

        const cachedFocus = !force ? cacheRef.current.focus.get(dateString) : undefined
        const focusPromise = requested.has('focus')
          ? (cachedFocus && now - cachedFocus.fetchedAt < VIEW_CACHE_TTL_MS
              ? Promise.resolve(cachedFocus.value)
              : api.request<DailyFocus | null>(`/api/focus/${dateString}`))
          : Promise.resolve(undefined)

        const cachedBadges = !force ? cacheRef.current.badges.get(badgeQuery) : undefined
        const badgesPromise = requested.has('badges')
          ? (cachedBadges && now - cachedBadges.fetchedAt < VIEW_CACHE_TTL_MS
              ? Promise.resolve(cachedBadges.value)
              : api.request<Record<Scope,number>>(`/api/badges?${badgeQuery}`))
          : Promise.resolve(undefined)

        const [nextEntries, nextHabits, nextFocus, nextBadges] = await Promise.all([
          entriesPromise,
          habitsPromise,
          focusPromise,
          badgesPromise,
        ])

        const completedAt = Date.now()
        const cacheValid = startedCacheEpoch === cacheEpochRef.current
        const entriesFresh = requested.has('entries') && seqs.entries === resourceSeqRef.current.entries
        const habitsFresh = requested.has('habits') && seqs.habits === resourceSeqRef.current.habits
        const focusFresh = requested.has('focus') && seqs.focus === resourceSeqRef.current.focus
        const badgesFresh = requested.has('badges') && seqs.badges === resourceSeqRef.current.badges

        if (isFull && entriesFresh && habitsFresh && focusFresh && badgesFresh) {
          if (cacheValid) {
            setBoundedCache(cacheRef.current.views, viewKey, {
              entries: nextEntries!,
              habits: nextHabits!,
              focus: nextFocus!,
              badges: nextBadges!,
              fetchedAt: completedAt,
            })
            setBoundedCache(cacheRef.current.habits, dateString, { value: nextHabits!, fetchedAt: completedAt })
            setBoundedCache(cacheRef.current.focus, dateString, { value: nextFocus!, fetchedAt: completedAt })
            setBoundedCache(cacheRef.current.badges, badgeQuery, { value: nextBadges!, fetchedAt: completedAt })
          }
          applyViewData(api, dateString, nextEntries!, nextHabits!, nextFocus!, nextBadges!, syncedCommitSeq)
          return
        }

        let appliedAny = false
        if (entriesFresh || badgesFresh) {
          if (entriesFresh) serverEntriesRef.current = nextEntries!
          if (badgesFresh) {
            serverBadgesRef.current = nextBadges!
            if (cacheValid) setBoundedCache(cacheRef.current.badges, badgeQuery, { value: nextBadges!, fetchedAt: completedAt })
          }
          pendingMovesRef.current = pendingMovesRef.current.filter(
            op => op.committedAt === undefined || op.committedAt > syncedCommitSeq,
          )
          const projected = projectOptimisticState(serverEntriesRef.current, serverBadgesRef.current, pendingMovesRef.current, dateRef.current)
          if (entriesFresh) setEntries(projected.entries)
          if (badgesFresh || entriesFresh) setBadges(projected.badges)
          appliedAny = true
        }
        if (habitsFresh) {
          if (cacheValid) setBoundedCache(cacheRef.current.habits, dateString, { value: nextHabits!, fetchedAt: completedAt })
          setHabits(nextHabits!)
          appliedAny = true
        }
        if (focusFresh) {
          if (cacheValid) setBoundedCache(cacheRef.current.focus, dateString, { value: nextFocus!, fetchedAt: completedAt })
          setFocus(previous => previous?.api === api && previous.date === dateString &&
            (previous.value?.version ?? 0) > (nextFocus?.version ?? 0) ? previous : { api, date: dateString, value: nextFocus! })
          appliedAny = true
        }
        if (appliedAny) setError('')
      } catch (err) {
        if (err instanceof ApiError && err.status === 429) {
          queueAfterRateLimit({ resources: [...requested] })
        }
        const stillCurrent = [...requested].some(res => seqs[res] === resourceSeqRef.current[res])
        if (!stillCurrent) return
        if (err instanceof ApiError && (err.status === 401 || err.status === 403)) reportAuthError()
        else setError(err instanceof Error ? err.message : 'Connection failed')
      } finally {
        if (entry) inFlightRefreshesRef.current.delete(entry)
        const trailing = pendingTrailingRefreshRef.current
        if (trailing && trailing.key === viewKey) {
          const remainingOverlap = [...inFlightRefreshesRef.current].some(
            item => item.key === viewKey && [...trailing.resources].some(res => item.resources.has(res)),
          )
          if (!remainingOverlap) {
            pendingTrailingRefreshRef.current = null
            const trailingResources = [...trailing.resources]
            if (api.isRateLimited()) {
              queueAfterRateLimit({ resources: trailingResources })
            } else if (navigator.onLine && !authFailed.current) {
              void refreshRef.current({ force: true, resources: trailingResources })
            }
          }
        }
      }
    })()

    entry = { key: viewKey, resources: requested, force, promise: task }
    inFlightRefreshesRef.current.add(entry)
    return task
  }, [api,scope,activeKey,dateString,badgeQuery,viewKey,applyViewData,invalidateCache,queueAfterRateLimit,reportAuthError])
  const refreshRef = useRef(refresh)
  refreshRef.current = refresh
  const beginResourceMutation = useCallback((resource: SseResource) => {
    const token = { settled: false, consumedWhileInFlight: false }
    inFlightMutationsRef.current[resource].add(token)
    const ttlMs = resource === 'habit_logs' ? HABIT_SSE_SUPPRESS_TTL_MS : RESOURCE_SSE_SUPPRESS_TTL_MS
    const reconcileConsumed = () => {
      if (!token.consumedWhileInFlight) return
      const targetApi = apiRef.current
      if (targetApi?.isRateLimited()) {
        if (resource === 'habit_logs' || resource === 'habits') {
          queueAfterRateLimit({ habits: true, resources: ['habits'] })
        } else if (resource === 'entries') {
          queueAfterRateLimit({ resources: ['entries', 'badges'] })
        } else if (resource === 'daily_focus') {
          queueAfterRateLimit({ resources: ['focus'] })
        }
        return
      }
      if (resource === 'habit_logs' || resource === 'habits') {
        refreshHabits()
        void refreshRef.current({ force: true, resources: ['habits'], trailingOnInFlight: true })
      } else if (resource === 'entries') {
        void refreshRef.current({ force: true, resources: ['entries', 'badges'], trailingOnInFlight: true })
      } else if (resource === 'daily_focus') {
        void refreshRef.current({ force: true, resources: ['focus'], trailingOnInFlight: true })
      }
    }
    return {
      succeed: () => {
        if (token.settled) return
        token.settled = true
        inFlightMutationsRef.current[resource].delete(token)
        if (!token.consumedWhileInFlight && streamReadyRef.current && !apiRef.current?.supportsOrigin) {
          suppressUntilRef.current[resource] = Math.max(
            suppressUntilRef.current[resource],
            Date.now() + ttlMs,
          )
        }
      },
      cancel: () => {
        if (token.settled) return
        token.settled = true
        inFlightMutationsRef.current[resource].delete(token)
        reconcileConsumed()
      },
      fail: () => {
        if (token.settled) return
        token.settled = true
        inFlightMutationsRef.current[resource].delete(token)
        reconcileConsumed()
      },
    }
  }, [queueAfterRateLimit, refreshHabits])
  const beginHabitLogMutation = useCallback(() => beginResourceMutation('habit_logs'), [beginResourceMutation])
  const syncContext = useCallback(async (): Promise<string | null> => {
    const targetApi = apiRef.current
    if (!targetApi || !navigator.onLine || authFailed.current) return null
    if (contextPromiseRef.current) return contextPromiseRef.current
    let task: Promise<string | null> | null = null
    task = (async () => {
      try {
        const context = await targetApi.request<{ today: string; time_zone?: string; user_id?: string }>('/api/context')
        if (apiRef.current !== targetApi) return null
        const nextUserId = typeof context.user_id === 'string' && context.user_id.trim()
          ? context.user_id.trim()
          : null
        const nextTimeZone = typeof context.time_zone === 'string' && context.time_zone.trim()
          ? context.time_zone
          : null
        if (nextTimeZone) {
          timeZoneRef.current = nextTimeZone
        }
        lastContextSyncAtRef.current = Date.now()
        setContextState(prev => ({
          api: targetApi,
          ready: true,
          userId: nextUserId ?? (prev.api === targetApi ? prev.userId : null),
          timeZone: nextTimeZone ?? (prev.api === targetApi ? prev.timeZone : null),
        }))
        if (context.today !== todayRef.current) {
          const previousToday = todayRef.current
          todayRef.current = context.today
          setToday(context.today)
          const willSwitchDate = dateKey(dateRef.current) === previousToday
          setDate(current => {
            if (dateKey(current) !== previousToday) return current
            serverSyncDateChangeRef.current = true
            return parseDate(context.today)
          })
          refreshHabits()
          if (!willSwitchDate) {
            void refreshRef.current()
          }
        }
        return context.today
      } catch (err) {
        if (apiRef.current === targetApi && err instanceof ApiError) {
          if (err.status === 401 || err.status === 403) reportAuthError()
          else if (err.status === 429) queueAfterRateLimit({ context: true })
        }
        return null
      } finally {
        if (contextPromiseRef.current === task) {
          contextPromiseRef.current = null
        }
      }
    })()
    contextPromiseRef.current = task
    return task
  }, [queueAfterRateLimit, refreshHabits, reportAuthError])
  const confirmServerToday = useCallback(async (): Promise<string | null> => {
    const now = Date.now()
    const tz = timeZoneRef.current
    const nearMidnight =
      msUntilNextMidnightInTimeZone(tz, now) <= MIDNIGHT_CONFIRM_MARGIN_MS
      || msSinceMidnightInTimeZone(tz, now) <= MIDNIGHT_CONFIRM_MARGIN_MS
    const localMatches = tz ? dateKeyInTimeZone(now, tz) === todayRef.current : false
    if (
      !nearMidnight
      && localMatches
      && lastContextSyncAtRef.current > 0
      && now - lastContextSyncAtRef.current < CONTEXT_REUSE_TTL_MS
    ) {
      return todayRef.current
    }
    return syncContext()
  }, [syncContext])
  useEffect(() => {
    window.clearTimeout(navDebounceTimerRef.current)
    navDebounceTimerRef.current = undefined
    if (!api) return
    const now = Date.now()
    const isInitialLoad = navLoadedApiRef.current !== api
    const isScopeChange = !isInitialLoad && lastScopeRef.current !== scope
    const isServerDateSync = serverSyncDateChangeRef.current
    serverSyncDateChangeRef.current = false
    const cachedView = cacheRef.current.views.get(viewKey)
    const hasFreshCache = !!cachedView && now - cachedView.fetchedAt < VIEW_CACHE_TTL_MS
    // Only debounce rapid same-scope date changes (e.g. fast horizontal swiping).
    const isBurst = !isInitialLoad && !isScopeChange && !isServerDateSync
      && lastNavTimeRef.current > 0 && now - lastNavTimeRef.current <= NAV_BURST_WINDOW_MS
    navLoadedApiRef.current = api
    lastScopeRef.current = scope
    if (isInitialLoad || isScopeChange || isServerDateSync) lastNavTimeRef.current = 0
    else lastNavTimeRef.current = now

    if (cachedView) {
      applyViewData(api, dateString, cachedView.entries, cachedView.habits, cachedView.focus, cachedView.badges, commitSeqRef.current)
    }
    if (!hasFreshCache && isBurst) {
      navDebounceTimerRef.current = window.setTimeout(() => {
        navDebounceTimerRef.current = undefined
        void refresh({ force: false })
      }, NAV_DEBOUNCE_MS)
    } else if (!hasFreshCache) {
      void refresh({ force: false })
    }
    return () => {
      window.clearTimeout(navDebounceTimerRef.current)
      navDebounceTimerRef.current = undefined
      bumpResourceSeqs()
      for (const item of [...inFlightRefreshesRef.current]) {
        if (item.key === viewKey) inFlightRefreshesRef.current.delete(item)
      }
      if (pendingTrailingRefreshRef.current?.key === viewKey) {
        pendingTrailingRefreshRef.current = null
      }
    }
  }, [api, scope, viewKey, dateString, applyViewData, refresh, bumpResourceSeqs])
  useEffect(() => {
    setContextState(prev => prev.api === api ? prev : { api: null, ready: false, userId: null, timeZone: null })
    timeZoneRef.current = null
    contextPromiseRef.current = null
    lastContextSyncAtRef.current = 0
    lastWakeSyncAtRef.current = 0
    streamReadyRef.current = false
    inFlightRefreshesRef.current.clear()
    pendingTrailingRefreshRef.current = null
    pendingAfterRateLimitRef.current = { context: false, habits: false, resources: new Set() }
    inFlightMutationsRef.current.entries.clear()
    inFlightMutationsRef.current.habits.clear()
    inFlightMutationsRef.current.habit_logs.clear()
    inFlightMutationsRef.current.daily_focus.clear()
    clearAllSuppressTokens()
    if (!api) return
    let active = true
    let streamReady = false
    const sync = (resource?: string, options?: { fromWake?: boolean; meta?: SseChangeMeta }) => {
      if (!active || !navigator.onLine || authFailed.current) return
      if (resource === 'entries' || resource === 'habits' || resource === 'habit_logs' || resource === 'daily_focus') {
        const meta = options?.meta
        if (meta?.serverSupportsOrigin || meta?.origin !== undefined) {
          // Exact origin attribution from server: only ignore when all coalesced writes came strictly from this client.
          if (meta.origin === api.clientId) return
        } else if (consumeResourceSuppress(resource)) {
          return
        }
      }
      if (api.isRateLimited()) {
        if (resource === undefined) {
          queueAfterRateLimit({ context: true, habits: true, resources: ALL_REFRESH_RESOURCES })
        } else if (resource === 'entries') {
          queueAfterRateLimit({ resources: ['entries', 'badges'] })
        } else if (resource === 'daily_focus') {
          queueAfterRateLimit({ resources: ['focus'] })
        } else if (resource === 'habits' || resource === 'habit_logs') {
          queueAfterRateLimit({ habits: true, resources: ['habits'] })
        } else {
          queueAfterRateLimit({ habits: true, resources: ALL_REFRESH_RESOURCES })
        }
        return
      }
      if (resource === undefined) {
        const now = Date.now()
        if (lastWakeSyncAtRef.current > 0 && now - lastWakeSyncAtRef.current < WAKE_SYNC_COALESCE_MS) {
          return
        }
        lastWakeSyncAtRef.current = now
        clearAllSuppressTokens()
        void syncContext()
        if (options?.fromWake) {
          refreshHabitsSoft()
          void refreshRef.current({ force: true, coalesceInFlight: true })
        } else {
          refreshHabits()
          void refreshRef.current({ force: true, coalesceInFlight: true })
        }
        return
      }
      if (resource === 'entries') {
        void refreshRef.current({ force: true, resources: ['entries', 'badges'], trailingOnInFlight: true })
        return
      }
      if (resource === 'daily_focus') {
        void refreshRef.current({ force: true, resources: ['focus'], trailingOnInFlight: true })
        return
      }
      if (resource === 'habits' || resource === 'habit_logs') {
        refreshHabits()
        void refreshRef.current({ force: true, resources: ['habits'], trailingOnInFlight: true })
        return
      }
      refreshHabits()
      void refreshRef.current({ force: true, trailingOnInFlight: true })
    }
    const flushPendingAfterRateLimit = () => {
      if (!active || !navigator.onLine || authFailed.current || api.isRateLimited()) return
      const pending = pendingAfterRateLimitRef.current
      const needContext = pending.context || !contextReadyRef.current
      const needHabits = pending.habits
      const resources = [...pending.resources]
      pendingAfterRateLimitRef.current = { context: false, habits: false, resources: new Set() }
      if (!needContext && !needHabits && resources.length === 0) return
      if (resources.length === ALL_REFRESH_RESOURCES.length) {
        lastWakeSyncAtRef.current = Date.now()
      }
      if (needContext) void syncContext()
      if (needHabits) refreshHabits()
      if (resources.length > 0) {
        void refreshRef.current({ force: true, resources, coalesceInFlight: true })
      }
    }
    void syncContext()
    const stop = api.subscribe(
      (resource, meta) => sync(resource, meta ? { meta } : undefined),
      ready => {
        streamReady = ready
        streamReadyRef.current = ready
        if (!ready) clearAllSuppressTokens()
        setConnected(ready)
      },
      reportAuthError,
    )
    const stopRateLimit = api.onRateLimitEnd(flushPendingAfterRateLimit)
    const onOnline = () => {
      flushPendingAfterRateLimit()
    }
    const retry = window.setInterval(() => {
      if (!streamReady && document.visibilityState === 'visible' && !api.isRateLimited()) sync(undefined)
    }, 20000)
    const onFocus = () => {
      if (document.visibilityState === 'visible') sync(undefined, { fromWake: true })
    }
    document.addEventListener('visibilitychange',onFocus)
    window.addEventListener('focus',onFocus)
    window.addEventListener('online',onOnline)
    return () => {
      active = false
      streamReadyRef.current = false
      window.clearInterval(retry)
      stop()
      stopRateLimit()
      document.removeEventListener('visibilitychange',onFocus)
      window.removeEventListener('focus',onFocus)
      window.removeEventListener('online',onOnline)
    }
  // The stream lives for the connection. The callbacks use the latest refresh and stable state setters.
  }, [api])
  useEffect(() => {
    if (!api || !contextReady || authError) return
    let cancelled = false
    let timer: number | undefined
    let failureRetryDelayMs = 5_000
    const schedule = (delayMs: number) => {
      timer = window.setTimeout(() => {
        if (cancelled) return
        void syncContext().then(nextToday => {
          if (cancelled) return
          if (nextToday === null) {
            // Transient error or offline at midnight: retry with capped exponential backoff,
            // strictly honoring any active 429 Retry-After window.
            const nextDelay = Math.max(failureRetryDelayMs, api.getRateLimitRemainingMs())
            failureRetryDelayMs = Math.min(60_000, failureRetryDelayMs * 2)
            schedule(nextDelay)
            return
          }
          failureRetryDelayMs = 5_000
          if (nextToday === todayRef.current) {
            // Server still on same day (small clock skew): retry soon if local tz already crossed midnight,
            // otherwise wait until next scheduled midnight.
            const localDay = timeZoneRef.current ? dateKeyInTimeZone(Date.now(), timeZoneRef.current) : null
            const nextDelay = localDay && localDay !== todayRef.current
              ? 5_000
              : Math.max(5_000, msUntilNextMidnightInTimeZone(timeZoneRef.current))
            schedule(nextDelay)
          }
        })
      }, delayMs)
    }
    schedule(msUntilNextMidnightInTimeZone(timeZone))
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [api, contextReady, authError, timeZone, today, syncContext])
  const connect = (value: Connection) => {
    saveConnection(value)
    authFailed.current = false
    setAuthError(false)
    setError('')
    setConnection(value)
  }
  const updateFocus = (value: DailyFocus) => {
    if (!api) return
    cacheEpochRef.current++
    cacheRef.current.views.clear()
    cacheRef.current.focus.clear()
    setFocus(previous => previous?.api === api && previous.date === value.date &&
      (previous.value?.version ?? 0) <= value.version ? {api,date:value.date,value} : previous)
  }
  const optimisticMove = useCallback((entry: Entry, target: MoveTarget) => {
    const id = ++nextMoveIdRef.current
    pendingMovesRef.current = [...pendingMovesRef.current, { id, entry, target }]
    bumpResourceSeqs(['entries', 'badges'])
    cacheRef.current.views.clear()
    cacheRef.current.badges.clear()
    syncProjected()
    let settled = false
    return {
      commit: () => {
        if (settled) return
        settled = true
        const seq = ++commitSeqRef.current
        pendingMovesRef.current = pendingMovesRef.current.map(op => op.id === id ? { ...op, committedAt: seq } : op)
      },
      rollback: () => {
        if (settled) return
        settled = true
        pendingMovesRef.current = pendingMovesRef.current.filter(op => op.id !== id)
        syncProjected()
      },
    }
  }, [syncProjected, bumpResourceSeqs])
  const currentFocus = focus?.api === api && focus?.date === dateString ? focus.value : undefined
  return { api,connection,connect,scope,setScope,date,setDate,today,timeZone,userId,contextReady,syncContext,confirmServerToday,entries,habits,focus:currentFocus,updateFocus,badges,
    connected,error,authError,refresh,habitRevision,habitForegroundSyncSeq,refreshHabits,queueRateLimitRecovery:queueAfterRateLimit,patchHabitCount,beginHabitLogMutation,beginResourceMutation,optimisticMove }
}
