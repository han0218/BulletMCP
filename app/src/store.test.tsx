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

it('coalesces visibilitychange, window focus, and SSE reconnect resync within the wake window and reuses in-flight refresh', async () => {
  let onChange: ((resource?: string) => void) | undefined
  vi.spyOn(Api.prototype, 'subscribe').mockImplementation((cb, onStatus) => {
    onChange = cb
    onStatus(true)
    return () => {}
  })
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')

  let entriesCalls = 0
  let contextCalls = 0
  let entriesGate: ReturnType<typeof deferred<Response>> | undefined

  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    const url = new URL(path)
    if (url.pathname === '/api/context') {
      contextCalls++
      return json({ today: '2026-12-11', time_zone: 'Asia/Shanghai' })
    }
    if (url.pathname === '/api/habits') return json([])
    if (url.pathname === '/api/badges') return json({ day: 0, week: 0, month: 0, year: 0 })
    if (url.pathname.startsWith('/api/focus/')) return json(null)
    if (url.pathname === '/api/entries') {
      entriesCalls++
      if (entriesGate) return entriesGate.promise
      return json([])
    }
    throw new Error(`Unexpected ${url.pathname}`)
  }))

  await act(async () => { root.render(<Harness />) })
  const baseEntries = entriesCalls
  const baseContext = contextCalls

  // Keep the wake refresh in-flight, then fire visibilitychange + focus + SSE reconnect resync back-to-back
  entriesGate = deferred<Response>()
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new Event('focus'))
    onChange!(undefined)
  })
  expect(entriesCalls).toBe(baseEntries + 1)
  expect(contextCalls).toBe(baseContext + 1)

  // Resolve the single coalesced wake refresh
  await act(async () => { entriesGate!.resolve(json([])) })
  entriesGate = undefined

  // Another focus within the 1.8s window is still coalesced
  await act(async () => { vi.advanceTimersByTime(1000) })
  await act(async () => { window.dispatchEvent(new Event('focus')) })
  expect(entriesCalls).toBe(baseEntries + 1)

  // After the 1.8s window elapses, a new foreground wake refreshes once
  await act(async () => { vi.advanceTimersByTime(1000) })
  await act(async () => { window.dispatchEvent(new Event('focus')) })
  expect(entriesCalls).toBe(baseEntries + 2)
})

it('refreshes only the targeted resource for SSE events and suppresses self-mutation echoes', async () => {
  vi.setSystemTime(new Date('2026-12-11T04:00:00Z'))
  let onChange: ((resource?: string) => void) | undefined
  vi.spyOn(Api.prototype, 'subscribe').mockImplementation((cb, onStatus) => {
    onChange = cb
    onStatus(true)
    return () => {}
  })

  const counts = { entries: 0, habits: 0, focus: 0, badges: 0 }
  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    const url = new URL(path)
    if (url.pathname === '/api/context') return json({ today: '2026-12-11', time_zone: 'Asia/Shanghai' })
    if (url.pathname === '/api/entries') { counts.entries++; return json([]) }
    if (url.pathname === '/api/habits') { counts.habits++; return json([]) }
    if (url.pathname === '/api/badges') { counts.badges++; return json({ day: 0, week: 0, month: 0, year: 0 }) }
    if (url.pathname.startsWith('/api/focus/')) { counts.focus++; return json(null) }
    throw new Error(`Unexpected ${url.pathname}`)
  }))

  await act(async () => { root.render(<Harness />) })
  expect(counts).toEqual({ entries: 1, habits: 1, focus: 1, badges: 1 })

  // SSE 'entries' refreshes ONLY entries + badges (not habits or focus)
  await act(async () => { onChange!('entries') })
  expect(counts).toEqual({ entries: 2, habits: 1, focus: 1, badges: 2 })

  // SSE 'daily_focus' refreshes ONLY focus
  await act(async () => { onChange!('daily_focus') })
  expect(counts).toEqual({ entries: 2, habits: 1, focus: 2, badges: 2 })

  // SSE 'habits' refreshes ONLY habits
  await act(async () => { onChange!('habits') })
  expect(counts).toEqual({ entries: 2, habits: 2, focus: 2, badges: 2 })

  // Self-mutation echo suppression for entries and habits
  await act(async () => {
    const m = latest.beginResourceMutation('entries')
    m.succeed()
    onChange!('entries')
  })
  expect(counts).toEqual({ entries: 2, habits: 2, focus: 2, badges: 2 })

  await act(async () => {
    const m = latest.beginResourceMutation('habits')
    m.succeed()
    onChange!('habits')
  })
  expect(counts).toEqual({ entries: 2, habits: 2, focus: 2, badges: 2 })
})

it('pauses 20s fallback polling while API is inside a 429 Retry-After cooldown', async () => {
  vi.spyOn(Api.prototype, 'subscribe').mockImplementation((_cb, onStatus) => {
    onStatus(false)
    return () => {}
  })
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')

  let entriesCalls = 0
  let return429 = false
  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    const url = new URL(path)
    if (url.pathname === '/api/context') return json({ today: '2026-12-11', time_zone: 'Asia/Shanghai' })
    if (url.pathname === '/api/habits') return json([])
    if (url.pathname === '/api/badges') return json({ day: 0, week: 0, month: 0, year: 0 })
    if (url.pathname.startsWith('/api/focus/')) return json(null)
    if (url.pathname === '/api/entries') {
      entriesCalls++
      if (return429) {
        return new Response(JSON.stringify({ error: 'Too many requests' }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '45' },
        })
      }
      return json([])
    }
    throw new Error(`Unexpected ${url.pathname}`)
  }))

  await act(async () => { root.render(<Harness />) })
  const initialEntries = entriesCalls

  // Trigger a 429 with Retry-After: 45s
  return429 = true
  await act(async () => { await latest.refresh({ force: true }) })
  expect(latest.error).toBe('Too many requests')
  const callsAfter429 = entriesCalls
  expect(callsAfter429).toBe(initialEntries + 1)

  // During the 45s cooldown, both 20s fallback polling ticks (20s, 40s) and focus events are suppressed
  return429 = false
  await act(async () => { vi.advanceTimersByTime(42_000) })
  await act(async () => { window.dispatchEvent(new Event('focus')) })
  expect(entriesCalls).toBe(callsAfter429)

  // After the 45s cooldown expires, the automatic rate-limit-end recovery refreshes immediately (and clears error)
  await act(async () => { vi.advanceTimersByTime(3_500) })
  expect(entriesCalls).toBe(callsAfter429 + 1)
  expect(latest.error).toBe('')
})

it('schedules a single trailing refresh when remote SSE events arrive while a forced refresh is already in-flight', async () => {
  vi.setSystemTime(new Date('2026-12-11T04:00:00Z'))
  let onChange: ((resource?: string) => void) | undefined
  vi.spyOn(Api.prototype, 'subscribe').mockImplementation((cb, onStatus) => {
    onChange = cb
    onStatus(true)
    return () => {}
  })

  let entriesCalls = 0
  let firstForcedGate: ReturnType<typeof deferred<Response>> | undefined
  let serverSnapshot: Entry[] = [makeEntry('initial')]

  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    const url = new URL(path)
    if (url.pathname === '/api/context') return json({ today: '2026-12-11', time_zone: 'Asia/Shanghai' })
    if (url.pathname === '/api/habits') return json([])
    if (url.pathname === '/api/badges') return json({ day: 0, week: 0, month: 0, year: 0 })
    if (url.pathname.startsWith('/api/focus/')) return json(null)
    if (url.pathname === '/api/entries') {
      entriesCalls++
      if (firstForcedGate) {
        const gate = firstForcedGate
        firstForcedGate = undefined
        return gate.promise
      }
      return json(serverSnapshot)
    }
    throw new Error(`Unexpected ${url.pathname}`)
  }))

  await act(async () => { root.render(<Harness />) })
  expect(latest.entries.map(e => e.id)).toEqual(['initial'])
  const baseCalls = entriesCalls

  // Start a forced refresh R1 that will return stale pre-mutation snapshot
  const r1Gate = deferred<Response>()
  firstForcedGate = r1Gate
  let r1Promise!: Promise<void>
  await act(async () => { r1Promise = latest.refresh({ force: true }) })
  expect(entriesCalls).toBe(baseCalls + 1)

  // While R1 is in-flight, another device mutates entries twice and emits two SSE 'entries' events
  serverSnapshot = [makeEntry('remote-latest')]
  await act(async () => {
    onChange!('entries')
    onChange!('entries')
  })
  // Must NOT overlap R2 concurrently while R1 is still in-flight
  expect(entriesCalls).toBe(baseCalls + 1)

  // R1 resolves with stale snapshot -> automatically runs ONE trailing refresh R2 to pick up remote-latest
  await act(async () => {
    r1Gate.resolve(json([makeEntry('stale-snapshot')]))
    await r1Promise
  })
  expect(entriesCalls).toBe(baseCalls + 2)
  expect(latest.entries.map(e => e.id)).toEqual(['remote-latest'])
})

it('blocks resource SSE refreshes during 429 cooldown and auto-recovers context and deferred resources on expiry', async () => {
  vi.setSystemTime(new Date('2026-12-11T04:00:00Z'))
  let onChange: ((resource?: string) => void) | undefined
  vi.spyOn(Api.prototype, 'subscribe').mockImplementation((cb, onStatus) => {
    onChange = cb
    onStatus(true)
    return () => {}
  })

  let rateLimited = true
  const counts = { context: 0, entries: 0, focus: 0, habits: 0, badges: 0 }
  const tooMany = () => new Response(JSON.stringify({ error: 'Too many requests' }), {
    status: 429,
    headers: { 'content-type': 'application/json', 'retry-after': '30' },
  })

  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    const url = new URL(path)
    if (url.pathname === '/api/context') {
      counts.context++
      return rateLimited ? tooMany() : json({ today: '2026-12-11', time_zone: 'Asia/Shanghai' })
    }
    if (url.pathname === '/api/entries') {
      counts.entries++
      return rateLimited ? tooMany() : json([makeEntry('recovered')])
    }
    if (url.pathname === '/api/habits') {
      counts.habits++
      return rateLimited ? tooMany() : json([])
    }
    if (url.pathname === '/api/badges') {
      counts.badges++
      return rateLimited ? tooMany() : json({ day: 1, week: 1, month: 1, year: 1 })
    }
    if (url.pathname.startsWith('/api/focus/')) {
      counts.focus++
      return rateLimited ? tooMany() : json({ user_id: 'owner', date: '2026-12-11', content: 'Recovered focus', version: 1, updated_at: 1 })
    }
    throw new Error(`Unexpected ${url.pathname}`)
  }))

  // Startup hits 429 across /api/context and initial refresh
  await act(async () => { root.render(<Harness />) })
  expect(latest.contextReady).toBe(false)
  expect(latest.error).toBe('Too many requests')
  const frozenCounts = { ...counts }

  // During the 30s cooldown, incoming resource SSE events and mutation.fail() must NOT fire requests
  rateLimited = false
  await act(async () => {
    onChange!('entries')
    onChange!('daily_focus')
    onChange!('habits')
    const failedMutation = latest.beginResourceMutation('entries')
    onChange!('entries')
    failedMutation.fail()
  })
  expect(counts).toEqual(frozenCounts)

  // Once the 30s Retry-After window expires, store automatically recovers context + deferred data
  await act(async () => { vi.advanceTimersByTime(30_100) })
  expect(latest.contextReady).toBe(true)
  expect(latest.error).toBe('')
  expect(latest.entries.map(e => e.id)).toEqual(['recovered'])
  expect(latest.focus?.content).toBe('Recovered focus')
})

it('uses exact server origin attribution so coalesced remote/MCP writes are never swallowed after concurrent local writes', async () => {
  vi.setSystemTime(new Date('2026-12-11T04:00:00Z'))
  let onChange: ((resource?: string, meta?: { origin?: string; serverSupportsOrigin?: boolean }) => void) | undefined
  vi.spyOn(Api.prototype, 'subscribe').mockImplementation((cb, onStatus) => {
    onChange = cb
    onStatus(true)
    return () => {}
  })

  let entriesCalls = 0
  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    const url = new URL(path)
    if (url.pathname === '/api/context') return json({ today: '2026-12-11', time_zone: 'Asia/Shanghai' })
    if (url.pathname === '/api/habits') return json([])
    if (url.pathname === '/api/badges') return json({ day: 0, week: 0, month: 0, year: 0 })
    if (url.pathname.startsWith('/api/focus/')) return json(null)
    if (url.pathname === '/api/entries') { entriesCalls++; return json([]) }
    throw new Error(`Unexpected ${url.pathname}`)
  }))

  await act(async () => { root.render(<Harness />) })
  const baseCalls = entriesCalls

  // Two concurrent local writes complete (server may coalesce them into one frame with origin === api.clientId)
  await act(async () => {
    const m1 = latest.beginResourceMutation('entries')
    const m2 = latest.beginResourceMutation('entries')
    m1.succeed()
    m2.succeed()
  })

  // Self-origin frame is ignored cleanly (0 extra fetches)
  await act(async () => {
    onChange!('entries', { origin: latest.api!.clientId, serverSupportsOrigin: true })
  })
  expect(entriesCalls).toBe(baseCalls)

  // Immediately followed by an unattributed MCP / mixed-origin frame -> MUST NOT be swallowed!
  await act(async () => {
    onChange!('entries', { origin: undefined, serverSupportsOrigin: true })
  })
  expect(entriesCalls).toBe(baseCalls + 1)

  // Another device's origin -> MUST NOT be swallowed!
  await act(async () => {
    onChange!('entries', { origin: 'other_device_id', serverSupportsOrigin: true })
  })
  expect(entriesCalls).toBe(baseCalls + 2)
})

it('flushes deferred 429 recovery queue on online event when cooldown expired while offline', async () => {
  vi.setSystemTime(new Date('2026-12-11T04:00:00Z'))
  let isOnline = true
  vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => isOnline)
  vi.spyOn(Api.prototype, 'subscribe').mockImplementation((_cb, onStatus) => {
    onStatus(true)
    return () => {}
  })

  let entriesCalls = 0
  let return429 = true
  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    const url = new URL(path)
    if (url.pathname === '/api/context') return json({ today: '2026-12-11', time_zone: 'Asia/Shanghai' })
    if (url.pathname === '/api/habits') return json([])
    if (url.pathname === '/api/badges') return json({ day: 0, week: 0, month: 0, year: 0 })
    if (url.pathname.startsWith('/api/focus/')) return json(null)
    if (url.pathname === '/api/entries') {
      entriesCalls++
      if (return429) {
        return new Response(JSON.stringify({ error: 'Too many requests' }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '20' },
        })
      }
      return json([makeEntry('online-recovered')])
    }
    throw new Error(`Unexpected ${url.pathname}`)
  }))

  await act(async () => { root.render(<Harness />) })
  expect(latest.error).toBe('Too many requests')
  const after429 = entriesCalls

  // Go offline before cooldown expires; cooldown expires while offline -> stays queued
  isOnline = false
  return429 = false
  await act(async () => { vi.advanceTimersByTime(25_000) })
  expect(entriesCalls).toBe(after429)

  // Network returns -> online listener immediately flushes deferred recovery queue
  isOnline = true
  await act(async () => { window.dispatchEvent(new Event('online')) })
  expect(entriesCalls).toBe(after429 + 1)
  expect(latest.entries.map(e => e.id)).toEqual(['online-recovered'])
  expect(latest.error).toBe('')
})
