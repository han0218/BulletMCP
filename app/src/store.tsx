import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Api, ApiError, loadConnection, saveConnection } from './lib/storage'
import type { Connection, DailyFocus, Entry, Habit, Scope } from './lib/types'
import { dateKey, keyFor, parseDate } from './lib/date'
import type { MoveTarget } from './useEntryDrag'

const isActiveEntry = (item: Entry) => !['completed', 'cancelled', 'migrated', 'scheduled'].includes(item.status)
const VIEW_CACHE_TTL_MS = 15_000
const VIEW_CACHE_MAX_ENTRIES = 32
const NAV_BURST_WINDOW_MS = 250
const NAV_DEBOUNCE_MS = 180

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
  badges: Map<string, { value: Record<Scope, number>; fetchedAt: number }>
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
  const [scope, setScope] = useState<Scope>('day')
  const [date, setDate] = useState(new Date())
  const [today, setToday] = useState(() => dateKey(new Date()))
  const [entries, setEntries] = useState<Entry[]>([])
  const [habits, setHabits] = useState<Habit[]>([])
  const [focus, setFocus] = useState<{api: Api, date: string, value: DailyFocus | null}>()
  const [badges, setBadges] = useState<Record<Scope,number>>({day:0,week:0,month:0,year:0})
  const [connected, setConnected] = useState(false)
  const [error, setError] = useState('')
  const [authError, setAuthError] = useState(false)
  const [habitRevision, setHabitRevision] = useState(0)
  const requestSequence = useRef(0)
  const serverEntriesRef = useRef<Entry[]>([])
  const serverBadgesRef = useRef<Record<Scope, number>>({ day: 0, week: 0, month: 0, year: 0 })
  const pendingMovesRef = useRef<PendingMove[]>([])
  const nextMoveIdRef = useRef(0)
  const commitSeqRef = useRef(0)
  const dateRef = useRef(date)
  dateRef.current = date
  const authFailed = useRef(false)
  const todayRef = useRef(today)
  const api = useMemo(() => connection ? new Api(connection) : null, [connection])
  const cacheRef = useRef<CacheStore>({ api: null, views: new Map(), habits: new Map(), badges: new Map() })
  if (cacheRef.current.api !== api) {
    cacheRef.current = { api, views: new Map(), habits: new Map(), badges: new Map() }
  }
  const cacheEpochRef = useRef(0)
  const invalidateCache = useCallback(() => {
    cacheEpochRef.current++
    cacheRef.current.views.clear()
    cacheRef.current.habits.clear()
    cacheRef.current.badges.clear()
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
  const refreshHabits = useCallback(() => {
    cacheRef.current.views.clear()
    cacheRef.current.habits.clear()
    setHabitRevision(revision => revision + 1)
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
  const refresh = useCallback(async (options?: { force?: boolean }) => {
    if (!api || !navigator.onLine || authFailed.current) return
    const force = options?.force ?? true
    const now = Date.now()
    if (force) {
      invalidateCache()
    } else {
      const cachedView = cacheRef.current.views.get(viewKey)
      if (cachedView) {
        applyViewData(api, dateString, cachedView.entries, cachedView.habits, cachedView.focus, cachedView.badges, commitSeqRef.current)
        if (now - cachedView.fetchedAt < VIEW_CACHE_TTL_MS) return
      }
    }
    const sequence = ++requestSequence.current
    const startedCacheEpoch = cacheEpochRef.current
    const syncedCommitSeq = commitSeqRef.current
    try {
      const params = new URLSearchParams({scope,scope_key:activeKey,include_children:'true',include_subentries:'true'})
      const cachedHabits = !force ? cacheRef.current.habits.get(dateString) : undefined
      const habitsPromise = cachedHabits && now - cachedHabits.fetchedAt < VIEW_CACHE_TTL_MS
        ? Promise.resolve(cachedHabits.value)
        : api.request<Habit[]>(`/api/habits?date=${dateString}`)
      const cachedBadges = !force ? cacheRef.current.badges.get(badgeQuery) : undefined
      const badgesPromise = cachedBadges && now - cachedBadges.fetchedAt < VIEW_CACHE_TTL_MS
        ? Promise.resolve(cachedBadges.value)
        : api.request<Record<Scope,number>>(`/api/badges?${badgeQuery}`)
      const [nextEntries,nextHabits,nextFocus,nextBadges] = await Promise.all([
        api.request<Entry[]>(`/api/entries?${params}`),
        habitsPromise,
        api.request<DailyFocus | null>(`/api/focus/${dateString}`),
        badgesPromise,
      ])
      if (sequence === requestSequence.current) {
        if (startedCacheEpoch === cacheEpochRef.current) {
          const completedAt = Date.now()
          setBoundedCache(cacheRef.current.views, viewKey, {
            entries: nextEntries,
            habits: nextHabits,
            focus: nextFocus,
            badges: nextBadges,
            fetchedAt: completedAt,
          })
          setBoundedCache(cacheRef.current.habits, dateString, { value: nextHabits, fetchedAt: completedAt })
          setBoundedCache(cacheRef.current.badges, badgeQuery, { value: nextBadges, fetchedAt: completedAt })
        }
        applyViewData(api, dateString, nextEntries, nextHabits, nextFocus, nextBadges, syncedCommitSeq)
      }
    } catch (err) {
      if (sequence !== requestSequence.current) return
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) reportAuthError()
      else setError(err instanceof Error ? err.message : 'Connection failed')
    }
  }, [api,scope,activeKey,dateString,badgeQuery,viewKey,applyViewData,invalidateCache,reportAuthError])
  const refreshRef = useRef(refresh)
  refreshRef.current = refresh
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
      requestSequence.current++
    }
  }, [api, scope, viewKey, dateString, applyViewData, refresh])
  useEffect(() => {
    if (!api) return
    let active = true
    let contextPending = false
    let streamReady = false
    const refreshContext = async () => {
      if (!navigator.onLine || authFailed.current || contextPending) return
      contextPending = true
      try {
        const context = await api.request<{today: string}>('/api/context')
        if (!active || context.today === todayRef.current) return
        const previousToday = todayRef.current
        todayRef.current = context.today
        setToday(context.today)
        setDate(current => {
          if (dateKey(current) !== previousToday) return current
          serverSyncDateChangeRef.current = true
          return parseDate(context.today)
        })
      } catch (err) {
        if (active && err instanceof ApiError && (err.status === 401 || err.status === 403)) reportAuthError()
      } finally {
        contextPending = false
      }
    }
    const sync = (resource?: string) => {
      if (!navigator.onLine || authFailed.current) return
      if (resource === undefined) void refreshContext()
      if (resource === undefined || resource === 'habits' || resource === 'habit_logs') refreshHabits()
      void refreshRef.current()
    }
    void refreshContext()
    const stop = api.subscribe(sync, ready => { streamReady = ready; setConnected(ready) }, reportAuthError)
    const retry = window.setInterval(() => { if (!streamReady && document.visibilityState === 'visible') sync() }, 20000)
    const onFocus = () => { if (document.visibilityState === 'visible') sync() }
    document.addEventListener('visibilitychange',onFocus)
    window.addEventListener('focus',onFocus)
    return () => {
      active = false
      window.clearInterval(retry)
      stop()
      document.removeEventListener('visibilitychange',onFocus)
      window.removeEventListener('focus',onFocus)
    }
  // The stream lives for the connection. The callbacks use the latest refresh and stable state setters.
  }, [api])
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
    setFocus(previous => previous?.api === api && previous.date === value.date &&
      (previous.value?.version ?? 0) <= value.version ? {api,date:value.date,value} : previous)
  }
  const optimisticMove = useCallback((entry: Entry, target: MoveTarget) => {
    const id = ++nextMoveIdRef.current
    pendingMovesRef.current = [...pendingMovesRef.current, { id, entry, target }]
    requestSequence.current++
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
  }, [syncProjected])
  const currentFocus = focus?.api === api && focus?.date === dateString ? focus.value : undefined
  return { api,connection,connect,scope,setScope,date,setDate,today,entries,habits,focus:currentFocus,updateFocus,badges,
    connected,error,authError,refresh,habitRevision,refreshHabits,optimisticMove }
}
