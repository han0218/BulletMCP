import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Api, ApiError, loadConnection, saveConnection } from './lib/storage'
import type { Connection, DailyFocus, Entry, Habit, Scope } from './lib/types'
import { dateKey, keyFor, parseDate } from './lib/date'
import type { MoveTarget } from './useEntryDrag'

const isActiveEntry = (item: Entry) => !['completed', 'cancelled', 'migrated', 'scheduled'].includes(item.status)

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
  const syncProjected = useCallback(() => {
    const projected = projectOptimisticState(serverEntriesRef.current, serverBadgesRef.current, pendingMovesRef.current, dateRef.current)
    setEntries(projected.entries)
    setBadges(projected.badges)
  }, [])
  const reportAuthError = useCallback(() => {
    authFailed.current = true
    setAuthError(true)
  }, [])
  const refreshHabits = useCallback(() => setHabitRevision(revision => revision + 1), [])
  const dateString = dateKey(date), activeKey = keyFor(scope,date)
  useEffect(() => {
    pendingMovesRef.current = []
  }, [api, scope, activeKey, dateString])
  const refresh = useCallback(async () => {
    if (!api || !navigator.onLine || authFailed.current) return
    const sequence = ++requestSequence.current
    const syncedCommitSeq = commitSeqRef.current
    try {
      const params = new URLSearchParams({scope,scope_key:activeKey,include_children:'true',include_subentries:'true'})
      const badgeParams = new URLSearchParams(Object.fromEntries((['day','week','month','year'] as Scope[]).map(item => [item,keyFor(item,date)])))
      const [nextEntries,nextHabits,nextFocus,nextBadges] = await Promise.all([
        api.request<Entry[]>(`/api/entries?${params}`),
        api.request<Habit[]>(`/api/habits?date=${dateString}`),
        api.request<DailyFocus | null>(`/api/focus/${dateString}`),
        api.request<Record<Scope,number>>(`/api/badges?${badgeParams}`),
      ])
      if (sequence === requestSequence.current) {
        serverEntriesRef.current = nextEntries
        serverBadgesRef.current = nextBadges
        pendingMovesRef.current = pendingMovesRef.current.filter(
          op => op.committedAt === undefined || op.committedAt > syncedCommitSeq,
        )
        const projected = projectOptimisticState(nextEntries, nextBadges, pendingMovesRef.current, dateRef.current)
        setEntries(projected.entries)
        setHabits(nextHabits)
        setFocus(previous => previous?.api === api && previous.date === dateString &&
          (previous.value?.version ?? 0) > (nextFocus?.version ?? 0) ? previous : {api,date:dateString,value:nextFocus})
        setBadges(projected.badges)
        setError('')
      }
    } catch (err) {
      if (sequence !== requestSequence.current) return
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) reportAuthError()
      else setError(err instanceof Error ? err.message : 'Connection failed')
    }
  }, [api,scope,activeKey,dateString,date,reportAuthError])
  const refreshRef = useRef(refresh)
  useEffect(() => {
    refreshRef.current = refresh
    void refresh()
    return () => { requestSequence.current++ }
  }, [refresh])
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
        setDate(current => dateKey(current) === previousToday ? parseDate(context.today) : current)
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
    setFocus(previous => previous?.api === api && previous.date === value.date &&
      (previous.value?.version ?? 0) <= value.version ? {api,date:value.date,value} : previous)
  }
  const optimisticMove = useCallback((entry: Entry, target: MoveTarget) => {
    const id = ++nextMoveIdRef.current
    pendingMovesRef.current = [...pendingMovesRef.current, { id, entry, target }]
    requestSequence.current++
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
