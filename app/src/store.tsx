import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Api, ApiError, loadConnection, saveConnection } from './lib/storage'
import type { Connection, DailyFocus, Entry, Habit, Scope } from './lib/types'
import { dateKey, keyFor, parseDate } from './lib/date'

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
  const authFailed = useRef(false)
  const todayRef = useRef(today)
  const api = useMemo(() => connection ? new Api(connection) : null, [connection])
  const reportAuthError = useCallback(() => {
    authFailed.current = true
    setAuthError(true)
  }, [])
  const refreshHabits = useCallback(() => setHabitRevision(revision => revision + 1), [])
  const dateString = dateKey(date), activeKey = keyFor(scope,date)
  const refresh = useCallback(async () => {
    if (!api || !navigator.onLine || authFailed.current) return
    const sequence = ++requestSequence.current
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
        setEntries(nextEntries)
        setHabits(nextHabits)
        setFocus(previous => previous?.api === api && previous.date === dateString &&
          (previous.value?.version ?? 0) > (nextFocus?.version ?? 0) ? previous : {api,date:dateString,value:nextFocus})
        setBadges(nextBadges)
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
  const currentFocus = focus?.api === api && focus?.date === dateString ? focus.value : undefined
  return { api,connection,connect,scope,setScope,date,setDate,today,entries,habits,focus:currentFocus,updateFocus,badges,
    connected,error,authError,refresh,habitRevision,refreshHabits }
}
