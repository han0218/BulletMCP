import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Api } from './lib/storage'
import { parseDate } from './lib/date'
import type { DailyFocus, Entry } from './lib/types'
import { useJournal } from './store'

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })

const makeEntry = (id: string, scopeKey = '2026-12-11'): Entry => ({
  id,
  title: id,
  user_id: 'owner',
  type: 'task',
  status: 'open',
  content_md: '',
  scope: 'day',
  scope_key: scopeKey,
  parent_id: null,
  sort_order: 0,
  migrated_from: null,
  archived: 0,
  deleted_at: null,
  version: 1,
  created_at: 0,
  updated_at: 0,
  completed_at: null,
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(r => { resolve = r })
  return { promise, resolve }
}

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
let latest: ReturnType<typeof useJournal>

function Harness() {
  latest = useJournal()
  return null
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  const store = new Map<string, string>([
    ['bullet.connection', JSON.stringify({ url: 'https://example.test', token: 'tok' })],
  ])
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value) },
    removeItem: (key: string) => { store.delete(key) },
  })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => { root.unmount() })
  container.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('updateFocus clears all cached views and drops in-flight refresh responses started before the save', async () => {
  let onChange: ((resource?: string) => void) | undefined
  vi.spyOn(Api.prototype, 'subscribe').mockImplementation((cb, onStatus) => {
    onChange = cb
    onStatus(true)
    return () => {}
  })

  let day12EntriesFetches = 0
  let staleFocusGate: ReturnType<typeof deferred<Response>> | undefined
  const focusByDay = new Map<string, DailyFocus>([
    ['2026-12-11', { user_id: 'owner', date: '2026-12-11', content: 'Old 11', version: 1, updated_at: 0 }],
    ['2026-12-12', { user_id: 'owner', date: '2026-12-12', content: 'Day 12', version: 1, updated_at: 0 }],
  ])

  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    const url = new URL(path)
    if (url.pathname === '/api/context') return json({ today: '2026-12-11' })
    if (url.pathname === '/api/habits') return json([])
    if (url.pathname === '/api/badges') return json({ day: 0, week: 0, month: 0, year: 0 })
    if (url.pathname === '/api/entries') {
      if (url.searchParams.get('scope_key') === '2026-12-12') day12EntriesFetches++
      return json([])
    }
    if (url.pathname === '/api/focus/2026-12-11') {
      if (staleFocusGate) return staleFocusGate.promise
      return json(focusByDay.get('2026-12-11')!)
    }
    if (url.pathname === '/api/focus/2026-12-12') {
      return json(focusByDay.get('2026-12-12')!)
    }
    throw new Error(`Unexpected ${url.pathname}`)
  }))

  await act(async () => { root.render(<Harness />) })
  expect(onChange).toBeDefined()
  expect(latest.focus?.content).toBe('Old 11')

  // Populate cache for Day 12, then return to Day 11 (cached)
  await act(async () => { vi.advanceTimersByTime(300) })
  await act(async () => { latest.setDate(parseDate('2026-12-12')) })
  expect(day12EntriesFetches).toBe(1)
  await act(async () => { vi.advanceTimersByTime(300) })
  await act(async () => { latest.setDate(parseDate('2026-12-11')) })
  expect(latest.focus?.content).toBe('Old 11')

  // Start an in-flight refresh on Day 11 that will resolve with stale focus v1
  staleFocusGate = deferred<Response>()
  let pendingRefresh!: Promise<void>
  await act(async () => { pendingRefresh = latest.refresh({ force: true }) })

  // Save new focus v2 while refresh is still in-flight
  await act(async () => {
    latest.updateFocus({ user_id: 'owner', date: '2026-12-11', content: 'Saved 11', version: 2, updated_at: 1 })
  })
  expect(latest.focus?.content).toBe('Saved 11')

  // Stale refresh finishes with v1 -> must be ignored (neither UI nor cache overwritten)
  await act(async () => {
    staleFocusGate!.resolve(json({ date: '2026-12-11', content: 'Old 11', version: 1 }))
    await pendingRefresh
  })
  expect(latest.focus?.content).toBe('Saved 11')

  // Navigating to Day 12 must re-fetch because updateFocus cleared ALL view caches
  await act(async () => { vi.advanceTimersByTime(300) })
  await act(async () => { latest.setDate(parseDate('2026-12-12')) })
  expect(day12EntriesFetches).toBe(2)
})

it('SSE resync with undefined resource forces a fresh fetch even when a same-key request is in-flight', async () => {
  let onChange: ((resource?: string) => void) | undefined
  vi.spyOn(Api.prototype, 'subscribe').mockImplementation((cb, onStatus) => {
    onChange = cb
    onStatus(true)
    return () => {}
  })

  const gates: Array<ReturnType<typeof deferred<Response>>> = []
  let entriesCalls = 0
  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    const url = new URL(path)
    if (url.pathname === '/api/context') return json({ today: '2026-12-11' })
    if (url.pathname === '/api/habits') return json([])
    if (url.pathname === '/api/badges') return json({ day: 0, week: 0, month: 0, year: 0 })
    if (url.pathname.startsWith('/api/focus/')) return json(null)
    if (url.pathname === '/api/entries') {
      entriesCalls++
      const gate = deferred<Response>()
      gates.push(gate)
      return gate.promise
    }
    throw new Error(`Unexpected ${url.pathname}`)
  }))

  await act(async () => { root.render(<Harness />) })
  const callsBeforeResync = entriesCalls
  expect(callsBeforeResync).toBeGreaterThanOrEqual(1)
  const staleGate = gates.at(-1)!

  // Trigger SSE resync (resource === undefined) while the latest request is still in-flight
  await act(async () => { onChange!(undefined) })
  expect(entriesCalls).toBe(callsBeforeResync + 1)
  const freshGate = gates.at(-1)!

  // Fresh resync response resolves first
  await act(async () => { freshGate.resolve(json([makeEntry('fresh')])) })
  expect(latest.entries.map(item => item.id)).toEqual(['fresh'])

  // Stale in-flight response resolves later -> must NOT overwrite fresh state
  await act(async () => { staleGate.resolve(json([makeEntry('stale')])) })
  expect(latest.entries.map(item => item.id)).toEqual(['fresh'])
})

it('optimisticMove clears view cache so navigating away and back does not serve pre-move snapshots', async () => {
  vi.spyOn(Api.prototype, 'subscribe').mockImplementation((_cb, onStatus) => {
    onStatus(true)
    return () => {}
  })

  let day11Calls = 0
  const item = makeEntry('m1', '2026-12-11')
  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    const url = new URL(path)
    if (url.pathname === '/api/context') return json({ today: '2026-12-11' })
    if (url.pathname === '/api/habits') return json([])
    if (url.pathname === '/api/badges') return json({ day: 0, week: 0, month: 0, year: 0 })
    if (url.pathname.startsWith('/api/focus/')) return json(null)
    if (url.pathname === '/api/entries') {
      if (url.searchParams.get('scope_key') === '2026-12-11') {
        day11Calls++
        return json(day11Calls === 1 ? [item] : [])
      }
      return json([])
    }
    throw new Error(`Unexpected ${url.pathname}`)
  }))

  await act(async () => { root.render(<Harness />) })
  expect(day11Calls).toBe(1)
  expect(latest.entries.map(e => e.id)).toEqual(['m1'])

  // Start optimisticMove (before server responds) -> clears cached views
  await act(async () => {
    latest.optimisticMove(item, { scope: 'day', key: '2026-12-12', parentId: null })
  })

  // Navigate away and back to Day 11 -> must re-fetch rather than return stale cached [m1]
  await act(async () => { vi.advanceTimersByTime(300) })
  await act(async () => { latest.setDate(parseDate('2026-12-12')) })
  await act(async () => { vi.advanceTimersByTime(300) })
  await act(async () => { latest.setDate(parseDate('2026-12-11')) })

  expect(day11Calls).toBe(2)
  expect(latest.entries).toEqual([])
})

it('keeps rendering an in-flight date switch when updateFocus runs concurrently, without caching pre-epoch responses', async () => {
  vi.spyOn(Api.prototype, 'subscribe').mockImplementation((_cb, onStatus) => {
    onStatus(true)
    return () => {}
  })

  let day12Calls = 0
  let day12Gate: ReturnType<typeof deferred<Response>> | undefined
  let day11Calls = 0

  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    const url = new URL(path)
    if (url.pathname === '/api/context') return json({ today: '2026-12-11' })
    if (url.pathname === '/api/habits') return json([])
    if (url.pathname === '/api/badges') return json({ day: 0, week: 0, month: 0, year: 0 })
    if (url.pathname === '/api/entries') {
      const key = url.searchParams.get('scope_key')
      if (key === '2026-12-11') {
        day11Calls++
        return json([makeEntry('e11', '2026-12-11')])
      }
      if (key === '2026-12-12') {
        day12Calls++
        if (day12Gate) return day12Gate.promise
        return json([makeEntry('e12', '2026-12-12')])
      }
      return json([])
    }
    if (url.pathname === '/api/focus/2026-12-11') {
      return json({ user_id: 'owner', date: '2026-12-11', content: 'Old 11', version: 1, updated_at: 0 })
    }
    if (url.pathname === '/api/focus/2026-12-12') {
      return json({ user_id: 'owner', date: '2026-12-12', content: 'Day 12', version: 1, updated_at: 0 })
    }
    throw new Error(`Unexpected ${url.pathname}`)
  }))

  await act(async () => { root.render(<Harness />) })
  expect(latest.entries.map(e => e.id)).toEqual(['e11'])

  // Switch to Day 12 while Day 12's fetch is still in-flight
  day12Gate = deferred<Response>()
  await act(async () => { vi.advanceTimersByTime(300) })
  await act(async () => { latest.setDate(parseDate('2026-12-12')) })
  expect(day12Calls).toBe(1)

  // Concurrently, blur-save on Day 11 resolves and calls updateFocus (bumps cacheEpochRef, NOT requestSequence)
  await act(async () => {
    latest.updateFocus({ user_id: 'owner', date: '2026-12-11', content: 'Saved 11', version: 2, updated_at: 1 })
  })

  // Day 12's in-flight response arrives -> MUST still render Day 12 entries (no blank screen!)
  await act(async () => {
    day12Gate!.resolve(json([makeEntry('e12', '2026-12-12')]))
  })
  expect(latest.entries.map(e => e.id)).toEqual(['e12'])
  day12Gate = undefined

  // Because Day 12 response started before cacheEpochRef bumped, it was NOT cached -> returning to Day 12 re-fetches
  const day11CallsBeforeReturn = day11Calls
  await act(async () => { vi.advanceTimersByTime(300) })
  await act(async () => { latest.setDate(parseDate('2026-12-11')) })
  expect(day11Calls).toBe(day11CallsBeforeReturn + 1)

  await act(async () => { vi.advanceTimersByTime(300) })
  await act(async () => { latest.setDate(parseDate('2026-12-12')) })
  expect(day12Calls).toBe(2)
})
