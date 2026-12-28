/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App, { pendingHabitLogsStorageKey } from '../App'
import { addDays, dateKey, parseDate } from '../lib/date'
import { saveConnection } from '../lib/storage'
import type { Habit, Heatmap } from '../lib/types'
import { MINERAL_PALETTE, resolveMineralColor } from './constants'

const android = vi.hoisted(() => ({
  platform: vi.fn(() => 'web'),
  isNative: vi.fn(() => false),
  listen: vi.fn(async (_name: string, _callback: (payload?: any) => void) => ({ remove: vi.fn() })),
  minimize: vi.fn(),
}))
vi.mock('@capacitor/core', () => ({
  Capacitor: { getPlatform: android.platform, isNativePlatform: android.isNative },
  registerPlugin: vi.fn(() => ({})),
}))
vi.mock('@capacitor/app', () => ({ App: { addListener: android.listen, minimizeApp: android.minimize } }))

const TODAY = '2026-12-26' // Saturday (weekday 6), ISO Week 52
const json = (value: unknown, status = 200, extraHeaders?: Record<string, string>) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json', ...extraHeaders },
  })

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const makeHabit = (overrides: Partial<Habit> = {}): Habit => ({
  id: 'h1',
  user_id: 'owner',
  name: '核心力量训练',
  icon: 'dumbbell',
  color: '#749982',
  repeat_days: '[1,2,3,4,5,6,7]',
  daily_goal: 4,
  count: 0,
  archived: 0,
  sort_order: 0,
  version: 1,
  created_at: new Date('2026-12-12T04:00:00Z').getTime(),
  updated_at: new Date('2026-12-12T04:00:00Z').getTime(),
  ...overrides,
})

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>

const query = <T extends HTMLElement>(selector: string) => container.querySelector<T>(selector)
const queryAll = <T extends HTMLElement>(selector: string) => Array.from(container.querySelectorAll<T>(selector))
const findButton = (name: string) =>
  queryAll<HTMLButtonElement>('button').find(
    btn => !btn.closest('[inert]') && (btn.textContent?.trim() === name || btn.getAttribute('aria-label') === name),
  )!
const clickButton = (name: string) => act(async () => { findButton(name).click() })

function setupServer(options: {
  today?: string
  timeZone?: string
  habits?: Habit[]
  heatmaps?: Record<string, Heatmap>
  onContext?: () => Response | Promise<Response> | undefined
  onHeatmap?: (habitId: string, days: number) => Response | Promise<Response> | undefined
  onPutLog?: (habitId: string, day: string, count: number, request: RequestInit) => Response | Promise<Response> | undefined
  onPatchHabit?: (habitId: string, body: Record<string, unknown>) => Response | undefined
} = {}) {
  let serverToday = options.today ?? TODAY
  let serverTimeZone = options.timeZone ?? 'Asia/Shanghai'
  const habitsList = (options.habits ?? []).map(h => ({ ...h }))
  const heatmaps = options.heatmaps ?? {}
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined

  const fetchMock = vi.fn(async (inputUrl: string, request: RequestInit = {}) => {
    const url = new URL(inputUrl)
    if (url.pathname === '/api/events') {
      return new Response(new ReadableStream({ start: c => { stream = c } }), {
        headers: { 'content-type': 'text/plain' },
      })
    }
    if (url.pathname === '/api/context') {
      const override = options.onContext?.()
      if (override) return override
      return json({ today: serverToday, time_zone: serverTimeZone })
    }
    if (url.pathname === '/api/entries') return json([])
    if (url.pathname === '/api/badges') return json({ day: 0, week: 0, month: 0, year: 0 })
    if (url.pathname.startsWith('/api/focus/')) return json(null)
    if (url.pathname === '/api/habits') {
      if (url.searchParams.has('includePaused')) {
        return json(habitsList.map(({ count: _count, ...rest }) => rest))
      }
      const dateParam = url.searchParams.get('date')
      const weekday = dateParam ? (new Date(`${dateParam}T00:00:00Z`).getUTCDay() || 7) : 0
      return json(
        habitsList
          .filter(h => !h.archived && (!dateParam || JSON.parse(h.repeat_days).includes(weekday)))
          .map(h => ({ ...h, count: h.count ?? 0 })),
      )
    }
    const hmMatch = /^\/api\/habits\/([^/]+)\/heatmap$/.exec(url.pathname)
    if (hmMatch) {
      const days = Number(url.searchParams.get('days') ?? 365)
      const override = options.onHeatmap?.(hmMatch[1], days)
      if (override) return override
      return json(heatmaps[hmMatch[1]] ?? { logs: [], streak: 0 })
    }
    const logMatch = /^\/api\/habits\/([^/]+)\/logs\/([^/]+)$/.exec(url.pathname)
    if (logMatch && request.method === 'PUT') {
      const count = JSON.parse(String(request.body)).count as number
      const override = options.onPutLog?.(logMatch[1], logMatch[2], count, request)
      if (override) return override
      return json({ habit_id: logMatch[1], date: logMatch[2], count })
    }
    const patchMatch = /^\/api\/habits\/([^/]+)$/.exec(url.pathname)
    if (patchMatch && request.method === 'PATCH') {
      const body = JSON.parse(String(request.body)) as Record<string, unknown>
      const override = options.onPatchHabit?.(patchMatch[1], body)
      if (override) return override
      const target = habitsList.find(h => h.id === patchMatch[1])
      if (target) Object.assign(target, body)
      return json(target ?? body)
    }
    throw new Error(`Unexpected route ${request.method ?? 'GET'} ${url.pathname}`)
  })

  vi.stubGlobal('fetch', fetchMock)
  return {
    setToday: (next: string) => { serverToday = next },
    setTimeZone: (next: string) => { serverTimeZone = next },
    calls: (method: string, pathSubstring: string) =>
      fetchMock.mock.calls.filter(([u, req]) => {
        const m = (req?.method ?? 'GET').toUpperCase()
        return m === method && new URL(String(u)).pathname.includes(pathSubstring)
      }),
    emit: (resource: string) =>
      act(async () => {
        stream?.enqueue(new TextEncoder().encode(`event: change\ndata: ${JSON.stringify({ resource })}\n\n`))
      }),
  }
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  const stored = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => stored.get(k) ?? null,
    setItem: (k: string, v: string) => { stored.set(k, v) },
    removeItem: (k: string) => { stored.delete(k) },
  })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  android.platform.mockReturnValue('web')
  android.isNative.mockReturnValue(false)
  android.listen.mockClear()
  android.minimize.mockClear()
  await act(async () => { root.unmount() })
  container.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('Habits Cover v2 & Precision Ledger', () => {
  it('renders Direction 1 masthead, hairline gold progress notch, compact dot-grid strip, active title hierarchy, and stable daily sorting', async () => {
    // Deliberately put a rest-day habit BEFORE scheduled habits to verify dynamic daily sorting
    const hRestA = makeHabit({ id: 'h-rest-a', name: '周五深度复盘', color: '#cbbda6', daily_goal: 1, count: 0, repeat_days: '[5]', icon: 'pen-line' })
    const h1 = makeHabit({ id: 'h1', name: '每日英文听力 30 分钟', color: '#c9a86a', daily_goal: 2, count: 2, icon: 'book-open' })
    const h2 = makeHabit({ id: 'h2', name: '核心力量训练', color: '#749982', daily_goal: 4, count: 2, repeat_days: '[1,3,5,6]', icon: 'dumbbell' })
    const hRestB = makeHabit({ id: 'h-rest-b', name: '周二周四拉伸', color: '#6d839e', daily_goal: 1, count: 0, repeat_days: '[2,4]', icon: 'heart' })
    const h3 = makeHabit({ id: 'h3', name: '静坐冥想', color: '#b5705c', daily_goal: 1, count: 0, icon: 'circle' })
    setupServer({
      habits: [hRestA, h1, h2, hRestB, h3],
      heatmaps: {
        'h-rest-a': { logs: [{ date: '2026-12-25', count: 1 }], streak: 1 },
        h1: { logs: [{ date: '2026-12-21', count: 1 }, { date: TODAY, count: 2 }], streak: 1 },
        h2: { logs: [{ date: '2026-12-21', count: 4 }, { date: '2026-12-23', count: 1 }, { date: '2026-12-25', count: 3 }, { date: TODAY, count: 2 }], streak: 0 },
        'h-rest-b': { logs: [], streak: 0 },
        h3: { logs: [], streak: 0 },
      },
    })

    await act(async () => root.render(<App />))
    await clickButton('Habits')

    // Chromeless top nav: no global .topbar, no drawer .rail, no .hl-header or top-right + button
    expect(query('.topbar')).toBeNull()
    expect(query('.rail')).toBeNull()
    expect(query('.hl-header')).toBeNull()
    expect(query('.hl-add-btn')).toBeNull()
    expect(query('.hl-today-band')).toBeNull()
    expect(query('.hl-eyebrow')).toBeNull()

    // Masthead displays today's date title, unified subtitle below, plain 1px rule with no X/Y counter or gold progress bar
    expect(query('.hl-title')?.textContent).toBe('December 26')
    expect(query('.hl-subtitle')?.textContent).toBe('Saturday · 2026')
    expect(query('.hl-counter')).toBeNull()
    expect(query('.hl-masthead-rule')).toBeTruthy()
    expect(query('.hl-masthead-progress')).toBeNull()
    expect(query('.hl-overview-label')?.textContent).toBe('OVERVIEW')
    expect(query('.hl-today-ring')?.getAttribute('data-scheduled')).toBe('3')
    expect(query('.hl-today-ring')?.getAttribute('data-completed')).toBe('1')
    expect(queryAll('.hl-today-ring path.hl-ring-seg')).toHaveLength(3)
    expect(queryAll('.hl-today-ring path.hl-ring-seg.is-done')).toHaveLength(1)
    expect(query('.hl-ring-dot')?.classList.contains('is-done')).toBe(false)
    expect(query('.hl-new-habit-row')?.textContent?.trim()).toBe('New habit')

    // Compact column header & 7-day ruler with gold dot on Saturday
    expect(query('.hl-col-label')?.textContent).toBe('WEEK')
    const rulerCells = queryAll('.hl-ruler-cell')
    expect(rulerCells.map(el => el.textContent)).toEqual(['M', 'T', 'W', 'T', 'F', 'S', 'S'])
    expect(rulerCells[5].querySelector('.hl-gold-dot')).toBeTruthy()

    // Dot-grid + solid stamp language: no hollow circles, full-bleed liquid fills
    expect(query('.hl-mark-miss')).toBeNull()
    expect(queryAll('.hl-stamp-done').length).toBeGreaterThan(0)
    expect(queryAll('.hl-dot-miss').length).toBeGreaterThan(0)
    expect(queryAll('.hl-dot-miss.is-today')).toHaveLength(1)
    expect(queryAll('.hl-dot-rest').length).toBeGreaterThan(0)
    expect(queryAll('.hl-dot-future')).toHaveLength(5)
    expect(queryAll('.hl-stamp-fill').map(el => el.style.getPropertyValue('--fill-ratio'))).toEqual(['0.5', '0.25', '0.75', '0.5'])

    // Stable two-tier daily sorting: scheduled today first (original order), rest today below (original order)
    const rows = queryAll('.hl-row')
    expect(rows.map(r => r.querySelector('.hl-row-name')?.textContent)).toEqual([
      '每日英文听力 30 分钟',
      '核心力量训练',
      '静坐冥想',
      '周五深度复盘',
      '周二周四拉伸',
    ])

    // Luminance hierarchy: scheduled today stay bright (not .is-rest-today), done streak tinted (.is-done-meta), rest today receded (.is-rest-today)
    expect(rows[0].classList.contains('is-rest-today')).toBe(false)
    expect(rows[0].classList.contains('is-done-today')).toBe(true)
    expect(rows[0].querySelector('.hl-row-meta')?.classList.contains('is-done-meta')).toBe(true)
    expect(rows[0].querySelector('.hl-row-meta')?.textContent).toBe('1d streak · 2/2')
    expect(rows[1].classList.contains('is-rest-today')).toBe(false)
    expect(rows[1].querySelector('.hl-row-meta')?.textContent).toBe('2/4')
    expect(rows[2].classList.contains('is-rest-today')).toBe(false)
    expect(rows[2].querySelector('.hl-row-meta')).toBeNull()
    expect(rows[3].classList.contains('is-rest-today')).toBe(true)
    expect(rows[3].querySelector('.hl-row-meta')?.textContent).toBe('Rest day')
    expect(rows[4].classList.contains('is-rest-today')).toBe(true)
    expect(container.textContent).not.toContain('Not yet')
    expect(findButton('Check in 周五深度复盘')).toBeUndefined()

    // Checking in a pending scheduled habit does NOT jump its row position
    await clickButton('Check in 静坐冥想')
    expect(queryAll('.hl-row').map(r => r.querySelector('.hl-row-name')?.textContent)).toEqual([
      '每日英文听力 30 分钟',
      '核心力量训练',
      '静坐冥想',
      '周五深度复盘',
      '周二周四拉伸',
    ])
  })

  it('supports left-swipe pause on active habit rows and left-swipe resume on paused habit rows', async () => {
    const activeHabit = makeHabit({ id: 'h-active', name: '睡前静坐冥想', daily_goal: 1, count: 0, archived: 0 })
    const pausedHabit = makeHabit({ id: 'h-paused', name: '晨间手写摘抄', daily_goal: 1, count: 0, archived: 1 })
    const server = setupServer({ habits: [activeHabit, pausedHabit] })

    await act(async () => root.render(<App />))
    await clickButton('Habits')

    const swipeLeft = async (el: HTMLElement) => {
      await act(async () => {
        el.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 1, clientX: 240, clientY: 100, button: 0, isPrimary: true, bubbles: true }))
        document.dispatchEvent(new PointerEvent('pointermove', { pointerId: 1, clientX: 150, clientY: 102, button: 0, isPrimary: true, bubbles: true }))
        document.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1, clientX: 150, clientY: 102, button: 0, isPrimary: true, bubbles: true }))
      })
    }

    const activeSwipeContent = query('.hl-list:not(.hl-paused-list) .hl-swipe-content')!
    await swipeLeft(activeSwipeContent)
    expect(query('.hl-row-item[data-swipe-open="right"]')).toBeTruthy()
    await clickButton('Pause')
    expect(server.calls('PATCH', '/api/habits/h-active')).toHaveLength(1)
    expect(query('.hl-paused-divider')?.textContent).toBe('Paused · 2')

    const pausedSwipeContent = query('.hl-paused-list .hl-swipe-content')!
    await swipeLeft(pausedSwipeContent)
    await clickButton('Resume')
    expect(server.calls('PATCH', '/api/habits/')).toHaveLength(2)
    expect(query('.hl-paused-divider')?.textContent).toBe('Paused · 1')
  })

  it('coalesces rapid check-ins with optimistic UI + 400ms trailing debounce, no full heatmap refetch, and suppresses self SSE echo', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-26T04:00:00Z'))
    const habit = makeHabit({ id: 'h1', name: '饮水', daily_goal: 5, count: 0 })
    const server = setupServer({ habits: [habit] })

    await act(async () => root.render(<App />))
    await clickButton('Habits')

    const initialHeatmapGets = server.calls('GET', '/heatmap').length

    for (let i = 0; i < 4; i++) {
      await clickButton('Check in 饮水')
      await act(async () => { vi.advanceTimersByTime(50) })
    }

    expect(query('.hl-row-meta')?.textContent).toBe('4/5')
    expect(server.calls('PUT', '/logs/')).toHaveLength(0)

    await act(async () => { vi.advanceTimersByTime(400) })

    const puts = server.calls('PUT', '/logs/')
    expect(puts).toHaveLength(1)
    expect(JSON.parse(String(puts[0][1]?.body))).toEqual({ count: 4 })

    await server.emit('habit_logs')
    expect(server.calls('GET', '/heatmap').length).toBe(initialHeatmapGets)
  })

  it('skips PUT if rapid taps revert to baseline and rolls back on 429 error', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-26T04:00:00Z'))
    const habit = makeHabit({ id: 'h1', name: '冥想', daily_goal: 1, count: 0 })
    let failWith429 = false
    const server = setupServer({
      habits: [habit],
      onPutLog: () => (failWith429 ? json({ error: 'Too many requests' }, 429) : undefined),
    })

    await act(async () => root.render(<App />))
    await clickButton('Habits')

    await clickButton('Check in 冥想')
    expect(query('.hl-row')?.classList.contains('is-done-today')).toBe(true)
    await clickButton('Check in 冥想')
    expect(query('.hl-row')?.classList.contains('is-done-today')).toBe(false)
    await act(async () => { vi.advanceTimersByTime(500) })
    expect(server.calls('PUT', '/logs/')).toHaveLength(0)

    failWith429 = true
    await clickButton('Check in 冥想')
    expect(query('.hl-row')?.classList.contains('is-done-today')).toBe(true)
    await act(async () => { vi.advanceTimersByTime(450) })
    expect(query('.hl-row')?.classList.contains('is-done-today')).toBe(false)
    expect(query('.notice')?.textContent).toContain('Too many requests')
  })

  it('computes Detail 12-week weekly average only over active weeks since habit creation and keeps Detail features intact', async () => {
    const youngHabit = makeHabit({
      id: 'h-young',
      name: '核心力量训练',
      daily_goal: 4,
      count: 2,
      repeat_days: '[1,3,5,6]',
      created_at: new Date('2026-12-12T04:00:00Z').getTime(), // 14 days (< 3 weeks)
    })
    // Created 4 weeks ago (Dec 1, 2026 = Tuesday of week starting Nov 30):
    // 4 active weeks: Nov 30, Dec 7, Dec 14, Dec 21. 8 completed days total => 8 / 4 = 2 天/周 (NOT 8 / 12 = 0.7)
    const fourWeekHabit = makeHabit({
      id: 'h-4w',
      name: '每日听力',
      daily_goal: 1,
      count: 1,
      created_at: new Date('2026-12-01T04:00:00Z').getTime(),
    })
    setupServer({
      habits: [youngHabit, fourWeekHabit],
      heatmaps: {
        'h-young': {
          logs: [
            { date: '2026-12-18', count: 3 },
            { date: '2026-12-21', count: 1 },
            { date: '2026-12-19', count: 4 },
            { date: TODAY, count: 2 },
          ],
          streak: 0,
        },
        'h-4w': {
          logs: [
            { date: '2026-12-02', count: 1 },
            { date: '2026-12-03', count: 1 },
            { date: '2026-12-09', count: 1 },
            { date: '2026-12-10', count: 1 },
            { date: '2026-12-16', count: 1 },
            { date: '2026-12-17', count: 1 },
            { date: '2026-12-24', count: 1 },
            { date: TODAY, count: 1 },
          ],
          streak: 1,
        },
      },
    })

    await act(async () => root.render(<App />))
    await clickButton('Habits')

    await clickButton('核心力量训练')
    expect(query('.hd-weekly-section')).toBeNull()
    const day18 = findButton('2026-12-18')
    expect(day18.querySelector<HTMLElement>('.hd-day-liquid')?.style.getPropertyValue('--fill-ratio')).toBe('0.75')
    expect(findButton('2026-12-24').classList.contains('is-rest')).toBe(true)

    await clickButton('Back')
    await clickButton('每日听力')
    expect(query('.hd-weekly-head span')?.textContent).toBe('Avg 2/wk')
  })

  it('keeps modal header aligned with serif title and enforces CSS invariants', async () => {
    vi.useFakeTimers()
    setupServer({ habits: [] })
    await act(async () => root.render(<App />))
    await clickButton('Habits')
    await clickButton('New habit')

    const header = query('.hm-header')!
    const cancelBtn = findButton('Cancel')
    expect(header.contains(cancelBtn)).toBe(true)
    expect(cancelBtn.classList.contains('modal-close')).toBe(false)
    expect(cancelBtn.hasAttribute('data-modal-close')).toBe(true)
    expect(query('.hm-header-title')?.textContent).toBe('New habit')

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(query('.hm-sheet')?.classList.contains('is-closing')).toBe(true)
    await act(async () => { vi.advanceTimersByTime(260) })
    expect(query('.hm-sheet')).toBeNull()

    const habitsCss = readFileSync(resolve(process.cwd(), 'src/habits/habits.css'), 'utf8')
    const baseCss = readFileSync(resolve(process.cwd(), 'src/style.css'), 'utf8').replace(
      /@import\s+['"](\.\/[^'"]+)['"]\s*;/g,
      (_, rel: string) => readFileSync(resolve(process.cwd(), 'src', rel), 'utf8'),
    )
    expect(habitsCss).not.toContain('clip-path')
    expect(habitsCss).toContain('@supports (corner-shape: squircle)')
    expect(habitsCss).toMatch(/\.hm-header-title\s*\{[^}]*font-family:\s*var\(--font-serif\);[^}]*font-weight:\s*400;/s)
    expect(baseCss).toContain('--font-serif:')
    expect(baseCss).toContain('--font-sans:')
    expect(habitsCss).not.toContain('--hl-serif')
    expect(baseCss).not.toContain('var(--serif)')
    expect(habitsCss).toMatch(/\.hd-today-gold-dot\s*\{[^}]*top:\s*4px;[^}]*right:\s*4px;/s)

    const noticeZ = /\.notice,\s*\.toast\s*\{[^}]*z-index:\s*(\d+)/s.exec(baseCss)?.[1]
    const overlayZ = /\.overlay\s*\{[^}]*z-index:\s*(\d+)/s.exec(baseCss)?.[1]
    expect(Number(noticeZ)).toBeLessThan(Number(overlayZ))

    expect(resolveMineralColor('#c084fc')).toBe('#937b96')
    expect(MINERAL_PALETTE.map(c => c.hex)).toEqual([
      '#c9a86a',
      '#749982',
      '#b5705c',
      '#6d839e',
      '#937b96',
      '#cbbda6',
    ])
  })

  it('blocks retro check-ins until 365-day history loads, rejects late 14-day overwrite, and clamps editing to the 365-day window', async () => {
    vi.useFakeTimers()
    const habit = makeHabit({ id: 'h1', name: '力量训练', daily_goal: 4, count: 0 })
    const coverGate = deferred<Response>()
    const detailGate = deferred<Response>()
    const server = setupServer({
      habits: [habit],
      onHeatmap: (_id, days) => (days === 14 ? coverGate.promise : detailGate.promise),
    })

    await act(async () => root.render(<App />))
    await clickButton('Habits')
    await clickButton('力量训练')

    // Before 365-day history loads, past days are disabled so existing server counts cannot be overwritten with 1
    const dec10Before = findButton('2026-12-10')
    expect(dec10Before.disabled).toBe(true)

    // 365-day response resolves FIRST with real count 3 on 2026-12-10
    await act(async () => {
      detailGate.resolve(json({ logs: [{ date: '2026-12-10', count: 3 }], streak: 0 }))
    })
    // Late 14-day cover response resolves SECOND with empty logs -> MUST NOT overwrite 365-day state
    await act(async () => {
      coverGate.resolve(json({ logs: [], streak: 0 }))
    })

    const dec10After = findButton('2026-12-10')
    expect(dec10After.disabled).toBe(false)
    await clickButton('2026-12-10')
    expect(query('.hd-retro-count')?.textContent).toBe('3 / 4')

    await clickButton('Increase count for this day')
    await act(async () => { vi.advanceTimersByTime(450) })
    const puts = server.calls('PUT', '/logs/2026-12-10')
    expect(puts).toHaveLength(1)
    expect(JSON.parse(String(puts[0][1]?.body))).toEqual({ count: 4 })

    // Month navigation clamps at the earliest month of the 365-day window (2025-12-27 -> Dec 2025)
    for (let i = 0; i < 15; i++) {
      const prevBtn = findButton('Previous month')
      if (prevBtn.disabled) break
      await clickButton('Previous month')
    }
    expect(query('.hd-month-label')?.textContent).toBe('Dec 2025')
    expect(findButton('Previous month').disabled).toBe(true)
    expect(findButton('2025-12-26').disabled).toBe(true)
    expect(findButton('2025-12-27').disabled).toBe(false)
  })

  it('serializes in-flight PUTs, never overlaps concurrent requests, and rolls back to true server baseline when sequential PUTs fail', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-26T04:00:00Z'))
    const habit = makeHabit({ id: 'h1', name: '饮水', daily_goal: 5, count: 0 })
    const putGates: Array<ReturnType<typeof deferred<Response>>> = []
    const server = setupServer({
      habits: [habit],
      heatmaps: { h1: { logs: [], streak: 0 } },
      onPutLog: () => {
        const gate = deferred<Response>()
        putGates.push(gate)
        return gate.promise
      },
    })

    await act(async () => root.render(<App />))
    await clickButton('Habits')

    // First tap -> debounce -> PUT #1(1) in flight
    await clickButton('Check in 饮水')
    await act(async () => { vi.advanceTimersByTime(400) })
    expect(server.calls('PUT', '/logs/')).toHaveLength(1)
    expect(JSON.parse(String(server.calls('PUT', '/logs/')[0][1]?.body))).toEqual({ count: 1 })

    // Second tap while PUT #1 is still in flight -> must NOT issue overlapping PUT #2
    await clickButton('Check in 饮水')
    expect(query('.hl-row-meta')?.textContent).toBe('2/5')
    await act(async () => { vi.advanceTimersByTime(500) })
    expect(server.calls('PUT', '/logs/')).toHaveLength(1)

    // PUT #1 fails -> confirmedCount remains 0; queued click triggers serialized PUT #2(2)
    await act(async () => {
      putGates[0].resolve(json({ error: 'Temporary failure' }, 500))
    })
    await act(async () => { vi.advanceTimersByTime(450) })
    expect(server.calls('PUT', '/logs/')).toHaveLength(2)
    expect(JSON.parse(String(server.calls('PUT', '/logs/')[1][1]?.body))).toEqual({ count: 2 })

    // PUT #2 also fails -> must roll back to true server baseline 0 (NOT 1) and reconcile from server
    const heatmapsBeforeFail = server.calls('GET', '/heatmap').length
    await act(async () => {
      putGates[1].resolve(json({ error: 'Still failing' }, 500))
    })
    expect(query('.hl-row-meta')).toBeNull()
    expect(server.calls('GET', '/heatmap').length).toBeGreaterThan(heatmapsBeforeFail)
  })

  it('flushes pending check-ins on Android back, minimizeApp, visibilitychange hidden, and pagehide with keepalive', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-26T04:00:00Z'))
    android.platform.mockReturnValue('android')
    const habit = makeHabit({ id: 'h1', name: '拉伸', daily_goal: 4, count: 0 })
    const server = setupServer({ habits: [habit] })

    await act(async () => root.render(<App />))
    const triggerBack = () => act(async () => android.listen.mock.calls.findLast(([n]) => n === 'backButton')![1]())
    const triggerBg = () => act(async () => android.listen.mock.calls.findLast(([n]) => n === 'appStateChange')![1]({ isActive: false }))

    // 1. Android back from Habits Cover -> Timeline flushes pending check-in immediately
    await clickButton('Habits')
    await clickButton('Check in 拉伸')
    expect(server.calls('PUT', '/logs/')).toHaveLength(0)
    await triggerBack()
    expect(server.calls('PUT', '/logs/')).toHaveLength(1)

    // 2. Android back minimizing from Timeline flushes with keepalive: true
    await clickButton('Habits')
    await clickButton('Check in 拉伸')
    await act(async () => {
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
      document.dispatchEvent(new Event('visibilitychange'))
    })
    const visCalls = server.calls('PUT', '/logs/')
    expect(visCalls).toHaveLength(2)
    expect(visCalls[1][1]?.keepalive).toBe(true)

    // 3. pagehide flushes with keepalive: true
    await act(async () => {
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    })
    await clickButton('Check in 拉伸')
    await act(async () => { window.dispatchEvent(new Event('pagehide')) })
    const pagehideCalls = server.calls('PUT', '/logs/')
    expect(pagehideCalls).toHaveLength(3)
    expect(pagehideCalls[2][1]?.keepalive).toBe(true)

    // 4. Android appStateChange(isActive=false) flushes with keepalive: true
    await clickButton('Check in 拉伸')
    await triggerBg()
    const bgCalls = server.calls('PUT', '/logs/')
    expect(bgCalls).toHaveLength(4)
    expect(bgCalls[3][1]?.keepalive).toBe(true)
  })

  it('auto-updates today across midnight in server timezone and aborts stale-day PUT if server already rolled over', async () => {
    vi.useFakeTimers()
    // 2026-12-26 23:59:55 Asia/Shanghai
    vi.setSystemTime(new Date('2026-12-26T15:59:55Z'))
    const habit = makeHabit({ id: 'h1', name: '早睡', daily_goal: 1, count: 0 })
    const server = setupServer({
      today: '2026-12-26',
      timeZone: 'Asia/Shanghai',
      habits: [habit],
    })

    await act(async () => root.render(<App />))
    await clickButton('Habits')
    expect(query('.hl-title')?.textContent).toBe('December 26')
    expect(query('.hl-subtitle')?.textContent).toBe('Saturday · 2026')

    // Cross midnight on server without any focus or SSE event
    server.setToday('2026-12-27')
    await act(async () => { vi.advanceTimersByTime(7000) })
    expect(query('.hl-title')?.textContent).toBe('December 27')
    expect(query('.hl-subtitle')?.textContent).toBe('Sunday · 2026')

    // Now test pre-PUT server date check: server advances to 2026-12-28 before debounce commits
    await clickButton('Check in 早睡')
    expect(query('.hl-row')?.classList.contains('is-done-today')).toBe(true)
    server.setToday('2026-12-28')
    await act(async () => { vi.advanceTimersByTime(450) })
    expect(server.calls('PUT', '/logs/2026-12-27')).toHaveLength(0)
    expect(query('.hl-title')?.textContent).toBe('December 28')
    expect(query('.hl-subtitle')?.textContent).toBe('Monday · 2026')
    expect(query('.notice')?.textContent).toContain('Date updated')
  })

  it('preserves existing rest-day check-in counts from heatmap without masking them as 0', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-26T04:00:00Z'))
    // Saturday (weekday 6) is a rest day for [1,3,5], yet server already has count=3 logged today
    const restHabit = makeHabit({
      id: 'h-rest',
      name: '工作日阅读',
      daily_goal: 4,
      repeat_days: '[1,3,5]',
      count: undefined,
    })
    const server = setupServer({
      habits: [restHabit],
      heatmaps: {
        'h-rest': { logs: [{ date: TODAY, count: 3 }], streak: 0 },
      },
    })

    await act(async () => root.render(<App />))
    await clickButton('Habits')

    // Cover shows 3/4 (not masked as 0 / 今日休息)
    expect(query('.hl-row-meta')?.textContent).toBe('3/4')
    expect(query('.hl-stamp-fill')?.style.getPropertyValue('--fill-ratio')).toBe('0.75')

    // Detail shows 3 / 4 and decrements cleanly to 2 (not overwriting 3 with 1)
    await clickButton('工作日阅读')
    expect(query('.hd-seal-value')?.textContent).toBe('3 / 4')
    await clickButton("Decrease today's count")
    expect(query('.hd-seal-value')?.textContent).toBe('2 / 4')
    await act(async () => { vi.advanceTimersByTime(450) })
    const puts = server.calls('PUT', `/logs/${TODAY}`)
    expect(puts).toHaveLength(1)
    expect(JSON.parse(String(puts[0][1]?.body))).toEqual({ count: 2 })
  })

  it('preserves long streaks beyond 14-day Cover and 365-day Detail windows on optimistic check-ins', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-26T04:00:00Z'))
    const habit = makeHabit({ id: 'h-long', name: '每日写作', daily_goal: 1, count: 0 })
    const todayDate = parseDate(TODAY)
    const last13Logs = Array.from({ length: 13 }, (_, i) => ({
      date: dateKey(addDays(todayDate, -(13 - i))),
      count: 1,
    }))
    const last364Logs = Array.from({ length: 364 }, (_, i) => ({
      date: dateKey(addDays(todayDate, -(364 - i))),
      count: 1,
    }))

    setupServer({
      habits: [habit],
      onHeatmap: (_id, days) =>
        days <= 14
          ? json({ logs: last13Logs, streak: 30 })
          : json({ logs: last364Logs, streak: 400 }),
    })

    await act(async () => root.render(<App />))
    await clickButton('Habits')

    // Cover (14-day window): 30-day streak increments to 31 (NOT truncated to 14)
    expect(query('.hl-row-meta')?.textContent).toBe('30d streak')
    await clickButton('Check in 每日写作')
    expect(query('.hl-row-meta')?.textContent).toBe('31d streak')
    await clickButton('Check in 每日写作')
    expect(query('.hl-row-meta')?.textContent).toBe('30d streak')
    await act(async () => { vi.advanceTimersByTime(500) })

    // Detail (365-day window): 400-day streak increments to 401 (NOT truncated to 365)
    await clickButton('每日写作')
    expect(queryAll('.hd-metric strong')[0]?.textContent).toBe('400d')
    expect(queryAll('.hd-metric span')[3]?.textContent).toBe('Year total')
    await clickButton('Complete today check-in')
    expect(queryAll('.hd-metric strong')[0]?.textContent).toBe('401d')

    // Unchecking a day inside the window drops streak accurately without adding prior tail
    await clickButton('2026-12-24')
    await clickButton('Decrease count for this day')
    expect(queryAll('.hd-metric strong')[0]?.textContent).toBe('2d')

    // Re-checking that interior day restores full 401-day streak
    await clickButton('Increase count for this day')
    expect(queryAll('.hd-metric strong')[0]?.textContent).toBe('401d')
  })

  it('uses server-timezone creation date as sole lower bound so retro check-ins cannot bypass the 3-week rule', async () => {
    // 2026-12-25T20:00:00Z = 2026-12-26 in Asia/Shanghai, 2026-12-25 in America/New_York
    const createdAt = Date.parse('2026-12-25T20:00:00Z')
    const habit = makeHabit({
      id: 'h-new',
      name: '新习惯',
      daily_goal: 1,
      count: 1,
      created_at: createdAt,
    })

    setupServer({
      today: TODAY,
      timeZone: 'Asia/Shanghai',
      habits: [habit],
      heatmaps: {
        'h-new': {
          // Retro check-in 30 days BEFORE creation must NOT pull start date backward or reveal 12-week chart
          logs: [
            { date: '2026-11-20', count: 1 },
            { date: TODAY, count: 1 },
          ],
          streak: 1,
        },
      },
    })

    await act(async () => root.render(<App />))
    await clickButton('Habits')
    await clickButton('新习惯')

    expect(query('.hd-subtitle')?.textContent).toContain('Since Dec 26, 2026')
    expect(query('.hd-weekly-section')).toBeNull()
  })

  it('does not swallow subsequent external habit_logs SSE updates after a failed PUT', async () => {
    vi.useFakeTimers()
    const habit = makeHabit({ id: 'h1', name: '冥想', daily_goal: 1, count: 0 })
    const server = setupServer({
      habits: [habit],
      onPutLog: () => json({ error: 'Server error' }, 500),
    })

    await act(async () => root.render(<App />))
    await clickButton('Habits')

    await clickButton('Check in 冥想')
    await act(async () => { vi.advanceTimersByTime(450) })
    const habitsGetsBeforeSse = server.calls('GET', '/api/habits').length

    // External device/MCP emits habit_logs 1s later -> must trigger refresh (not suppressed!)
    await act(async () => { vi.advanceTimersByTime(1000) })
    await server.emit('habit_logs')
    expect(server.calls('GET', '/api/habits').length).toBeGreaterThan(habitsGetsBeforeSse)
  })

  it('does not synthesize a fake 1-day streak before first heatmap returns and rejects stale pre-PUT heatmap GET arriving late', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-26T04:00:00Z'))
    const habit = makeHabit({ id: 'h-race', name: '每日阅读', daily_goal: 1, count: 0 })
    const todayDate = parseDate(TODAY)
    const last13Logs = Array.from({ length: 13 }, (_, i) => ({
      date: dateKey(addDays(todayDate, -(13 - i))),
      count: 1,
    }))
    const heatmapGates: Array<ReturnType<typeof deferred<Response>>> = []
    const server = setupServer({
      habits: [habit],
      onHeatmap: () => {
        const gate = deferred<Response>()
        heatmapGates.push(gate)
        return gate.promise
      },
    })

    await act(async () => root.render(<App />))
    await clickButton('Habits')
    expect(heatmapGates).toHaveLength(1)

    // Tap today BEFORE first 14-day heatmap returns: row marks done, but NEVER fabricates "1d streak"
    await clickButton('Check in 每日阅读')
    expect(query('.hl-row')?.classList.contains('is-done-today')).toBe(true)
    expect(query('.hl-row-meta')).toBeNull()

    // Debounce commits PUT(1) and succeeds -> triggers fresh post-PUT heatmap reconciliation
    await act(async () => { vi.advanceTimersByTime(450) })
    expect(server.calls('PUT', `/logs/${TODAY}`)).toHaveLength(1)
    expect(heatmapGates).toHaveLength(2)

    // Pre-PUT stale 14-day GET resolves LATE (streak 30, missing today) -> MUST be rejected!
    await act(async () => {
      heatmapGates[0].resolve(json({ logs: last13Logs, streak: 30 }))
    })
    expect(query('.hl-row')?.classList.contains('is-done-today')).toBe(true)
    expect(query('.hl-row-meta')).toBeNull()

    // Fresh post-PUT GET resolves with authoritative streak 31 and today=1 -> UI displays "31d streak"
    await act(async () => {
      heatmapGates[1].resolve(json({ logs: [...last13Logs, { date: TODAY, count: 1 }], streak: 31 }))
    })
    expect(query('.hl-row')?.classList.contains('is-done-today')).toBe(true)
    expect(query('.hl-row-meta')?.textContent).toBe('31d streak')
  })

  it('dispatches keepalive PUT on pagehide while waiting for context, keeps in-flight PUT strictly single-flight without out-of-order overwrite, and replays persisted intent on restart', async () => {
    vi.useFakeTimers()
    // Near midnight (23:59:55 Asia/Shanghai) so confirmServerToday() calls /api/context
    vi.setSystemTime(new Date('2026-12-26T15:59:55Z'))
    let serverCount = 0
    const habit = makeHabit({ id: 'h-bg', name: '深蹲', daily_goal: 5, count: 0 })
    let contextCalls = 0
    let contextGate: ReturnType<typeof deferred<Response>> | undefined
    const putGates: Array<{ count: number; gate: ReturnType<typeof deferred<Response>> }> = []

    const server = setupServer({
      today: TODAY,
      timeZone: 'Asia/Shanghai',
      habits: [habit],
      onContext: () => {
        contextCalls++
        if (contextCalls === 2) {
          contextGate = deferred<Response>()
          return contextGate.promise
        }
        return undefined
      },
      onPutLog: (_id, _day, count) => {
        const gate = deferred<Response>()
        putGates.push({ count, gate })
        return gate.promise
      },
    })

    await act(async () => root.render(<App />))
    await clickButton('Habits')

    // Case A: waiting on /api/context (no PUT in flight yet) -> user taps a 2nd time -> pagehide sends single keepalive PUT(2)
    await clickButton('Check in 深蹲')
    await act(async () => { vi.advanceTimersByTime(400) })
    expect(contextGate).toBeDefined()
    expect(server.calls('PUT', '/logs/')).toHaveLength(0)

    await clickButton('Check in 深蹲')
    await act(async () => { window.dispatchEvent(new Event('pagehide')) })
    expect(server.calls('PUT', '/logs/')).toHaveLength(1)
    expect(server.calls('PUT', '/logs/')[0][1]?.keepalive).toBe(true)
    expect(JSON.parse(String(server.calls('PUT', '/logs/')[0][1]?.body))).toEqual({ count: 2 })

    // Resolving the superseded /api/context must NOT send a duplicate PUT
    await act(async () => {
      contextGate!.resolve(json({ today: TODAY, time_zone: 'Asia/Shanghai' }))
    })
    expect(server.calls('PUT', '/logs/')).toHaveLength(1)

    // Case B: PUT #1(2) is ALREADY in flight -> user taps 3 -> pagehide must NOT issue a concurrent PUT #2!
    // Persisted intent keeps count=3 durably while preserving single-flight order.
    await clickButton('Check in 深蹲')
    await act(async () => { window.dispatchEvent(new Event('pagehide')) })
    expect(server.calls('PUT', '/logs/')).toHaveLength(1)
    const storageKey = pendingHabitLogsStorageKey(window.location.origin, null, '')
    const persistedBeforeSettle = localStorage.getItem(storageKey)
    expect(persistedBeforeSettle).toContain('"count":3')

    // When PUT #1(2) resolves on the server, serialized PUT #2(3) dispatches strictly AFTER it (no out-of-order 3->2 revert!)
    await act(async () => {
      serverCount = 2
      putGates[0].gate.resolve(json({ habit_id: 'h-bg', date: TODAY, count: 2 }))
    })
    expect(server.calls('PUT', '/logs/')).toHaveLength(2)
    expect(server.calls('PUT', '/logs/')[1][1]?.keepalive).toBe(true)
    expect(JSON.parse(String(server.calls('PUT', '/logs/')[1][1]?.body))).toEqual({ count: 3 })
    expect(localStorage.getItem(storageKey)).toContain('"count":3')

    // Simulate process killed before PUT #2(3) finishes (server currently has 2 from PUT #1),
    // then fresh app restart using the same stateful server & localStorage
    await act(async () => { root.unmount() })
    const restartHabit = makeHabit({ id: 'h-bg', name: '深蹲', daily_goal: 5, count: serverCount })
    const replayPuts: Array<{ count: number; keepalive?: boolean }> = []
    setupServer({
      today: TODAY,
      timeZone: 'Asia/Shanghai',
      habits: [restartHabit],
      heatmaps: { 'h-bg': { logs: [{ date: TODAY, count: serverCount }], streak: 0 } },
      onPutLog: (_id, _day, count, req) => {
        serverCount = count
        replayPuts.push({ count, keepalive: req.keepalive })
        return json({ habit_id: 'h-bg', date: TODAY, count })
      },
    })
    root = createRoot(container)
    await act(async () => root.render(<App />))
    expect(replayPuts).toEqual([{ count: 3, keepalive: true }])
    expect(serverCount).toBe(3)
    expect(localStorage.getItem(storageKey)).toBeNull()
  })

  it('routes startup replay through the unified single-flight queue, preserves newer clicks during replay across crashes, and retries on backoff and online recovery', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-26T04:00:00Z'))
    const storageKey = pendingHabitLogsStorageKey(window.location.origin, null, '')
    localStorage.setItem(storageKey, JSON.stringify({
      [`h-replay:${TODAY}`]: {
        habitId: 'h-replay',
        day: TODAY,
        count: 2,
        updatedAt: Date.now() - 1000,
        intentVersion: 'v-persisted-2',
      },
    }))

    let serverCount = 0
    const replayGates: Array<{ count: number; gate: ReturnType<typeof deferred<Response>> }> = []
    const server1 = setupServer({
      today: TODAY,
      timeZone: 'Asia/Shanghai',
      habits: [makeHabit({ id: 'h-replay', name: '仰卧起坐', daily_goal: 5, count: serverCount })],
      heatmaps: { 'h-replay': { logs: [], streak: 0 } },
      onPutLog: (_id, _day, count) => {
        const gate = deferred<Response>()
        replayGates.push({ count, gate })
        return gate.promise
      },
    })

    await act(async () => root.render(<App />))
    await clickButton('Habits')

    // Startup replay PUT(2) is in flight via the unified queue, and Cover overlays 2/5 instead of stale server 0
    expect(server1.calls('PUT', '/logs/')).toHaveLength(1)
    expect(JSON.parse(String(server1.calls('PUT', '/logs/')[0][1]?.body))).toEqual({ count: 2 })
    expect(query('.hl-row-meta')?.textContent).toBe('2/5')

    // User taps again while replay PUT(2) is still in flight -> advances to 3/5, no concurrent PUT #2
    await clickButton('Check in 仰卧起坐')
    expect(query('.hl-row-meta')?.textContent).toBe('3/5')
    expect(server1.calls('PUT', '/logs/')).toHaveLength(1)

    // Replay PUT(2) completes -> MUST NOT delete localStorage because user wrote a newer intentVersion (count=3)!
    await act(async () => {
      serverCount = 2
      replayGates[0].gate.resolve(json({ habit_id: 'h-replay', date: TODAY, count: 2 }))
    })
    expect(localStorage.getItem(storageKey)).toContain('"count":3')

    // Crash/unmount BEFORE the next serialized PUT(3) completes -> restart against SAME server (serverCount=2)
    await act(async () => { root.unmount() })
    let failOnce503 = true
    const server2 = setupServer({
      today: TODAY,
      timeZone: 'Asia/Shanghai',
      habits: [makeHabit({ id: 'h-replay', name: '仰卧起坐', daily_goal: 5, count: serverCount })],
      heatmaps: { 'h-replay': { logs: [{ date: TODAY, count: serverCount }], streak: 0 } },
      onPutLog: (_id, _day, count) => {
        if (failOnce503) {
          failOnce503 = false
          return json({ error: 'Service unavailable' }, 503)
        }
        serverCount = count
        return json({ habit_id: 'h-replay', date: TODAY, count })
      },
    })

    root = createRoot(container)
    await act(async () => root.render(<App />))

    // First replay attempt fails with 503 -> persisted intent stays intact, then succeeds on 2s backoff retry!
    expect(server2.calls('PUT', '/logs/')).toHaveLength(1)
    expect(localStorage.getItem(storageKey)).toContain('"count":3')
    await act(async () => { vi.advanceTimersByTime(2100) })
    expect(server2.calls('PUT', '/logs/')).toHaveLength(2)
    expect(serverCount).toBe(3)
    expect(localStorage.getItem(storageKey)).toBeNull()

    // Also verify offline recovery: persisted intent replays automatically when `online` event fires
    await act(async () => { root.unmount() })
    localStorage.setItem(storageKey, JSON.stringify({
      [`h-replay:${TODAY}`]: {
        habitId: 'h-replay',
        day: TODAY,
        count: 4,
        updatedAt: Date.now(),
        intentVersion: 'v-offline-4',
      },
    }))
    let onlineFlag = true
    vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => onlineFlag)
    // Start online for context, then drop offline while replay is failing -> verify `online` event triggers replay
    let firstOfflineFail = true
    const server3Online = setupServer({
      today: TODAY,
      timeZone: 'Asia/Shanghai',
      habits: [makeHabit({ id: 'h-replay', name: '仰卧起坐', daily_goal: 5, count: serverCount })],
      onPutLog: (_id, _day, count) => {
        if (firstOfflineFail) {
          firstOfflineFail = false
          onlineFlag = false
          return Promise.reject(new TypeError('Failed to fetch'))
        }
        serverCount = count
        return json({ habit_id: 'h-replay', date: TODAY, count })
      },
    })
    root = createRoot(container)
    await act(async () => root.render(<App />))
    expect(server3Online.calls('PUT', '/logs/')).toHaveLength(1)
    expect(localStorage.getItem(storageKey)).toContain('"count":4')

    // Reconnect online -> immediately replays persisted count=4 and clears localStorage
    onlineFlag = true
    await act(async () => { window.dispatchEvent(new Event('online')) })
    expect(server3Online.calls('PUT', '/logs/')).toHaveLength(2)
    expect(serverCount).toBe(4)
    expect(localStorage.getItem(storageKey)).toBeNull()
  })

  it('retries midnight context check with backoff after a transient failure and reuses fresh context away from midnight', async () => {
    vi.useFakeTimers()
    // 2026-12-26 23:59:55 Asia/Shanghai
    vi.setSystemTime(new Date('2026-12-26T15:59:55Z'))
    const habit = makeHabit({ id: 'h-mid', name: '早睡', daily_goal: 5, count: 0 })
    let failMidnightOnce = false
    const server = setupServer({
      today: '2026-12-26',
      timeZone: 'Asia/Shanghai',
      habits: [habit],
      onContext: () => {
        if (failMidnightOnce) {
          failMidnightOnce = false
          return json({ error: 'Temporary outage' }, 503)
        }
        return undefined
      },
    })

    await act(async () => root.render(<App />))
    await clickButton('Habits')
    expect(query('.hl-title')?.textContent).toBe('December 26')
    expect(query('.hl-subtitle')?.textContent).toBe('Saturday · 2026')

    // First midnight check fails with 503 -> must schedule backoff retry instead of stopping permanently
    failMidnightOnce = true
    server.setToday('2026-12-27')
    await act(async () => { vi.advanceTimersByTime(7000) })
    expect(query('.hl-title')?.textContent).toBe('December 26')

    // Next backoff retry (+5s) succeeds and rolls Cover over to December 27
    await act(async () => { vi.advanceTimersByTime(5000) })
    expect(query('.hl-title')?.textContent).toBe('December 27')
    expect(query('.hl-subtitle')?.textContent).toBe('Sunday · 2026')

    // Away from midnight (12:00:00 Asia/Shanghai), repeated 400ms check-ins reuse fresh context (no extra /api/context per PUT)
    vi.setSystemTime(new Date('2026-12-27T04:00:00Z'))
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    const contextCallsBeforeTaps = server.calls('GET', '/api/context').length
    for (let i = 0; i < 3; i++) {
      await clickButton('Check in 早睡')
      await act(async () => { vi.advanceTimersByTime(450) })
    }
    expect(server.calls('PUT', '/logs/2026-12-27')).toHaveLength(3)
    expect(server.calls('GET', '/api/context').length).toBe(contextCallsBeforeTaps)
  })

  it('keeps single-habit pause/edit/delete free of N+1 heatmap refetches and cools down foreground wake heatmaps', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-26T04:00:00Z'))
    const habits = Array.from({ length: 6 }, (_, idx) =>
      makeHabit({ id: `h${idx + 1}`, name: `习惯${idx + 1}`, daily_goal: 1, count: 0 }),
    )
    const server = setupServer({ habits })

    await act(async () => root.render(<App />))
    await clickButton('Habits')
    expect(server.calls('GET', '/heatmap')).toHaveLength(6)

    const heatmapsBeforePause = server.calls('GET', '/heatmap').length
    const entriesBeforePause = server.calls('GET', '/api/entries').length

    // Left-swipe pause one habit -> must NOT refetch all 6 heatmaps or Timeline entries, and must suppress self SSE echo
    const firstSwipeContent = query('.hl-list:not(.hl-paused-list) .hl-swipe-content')!
    await act(async () => {
      firstSwipeContent.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 1, clientX: 240, clientY: 100, button: 0, isPrimary: true, bubbles: true }))
      document.dispatchEvent(new PointerEvent('pointermove', { pointerId: 1, clientX: 150, clientY: 102, button: 0, isPrimary: true, bubbles: true }))
      document.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1, clientX: 150, clientY: 102, button: 0, isPrimary: true, bubbles: true }))
    })
    await clickButton('Pause')
    await server.emit('habits')
    expect(server.calls('GET', '/heatmap')).toHaveLength(heatmapsBeforePause)
    expect(server.calls('GET', '/api/entries')).toHaveLength(entriesBeforePause)

    // Foreground wake within 45s cooldown -> must NOT refetch all 6 heatmaps
    await act(async () => { vi.advanceTimersByTime(10_000) })
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      window.dispatchEvent(new Event('focus'))
    })
    expect(server.calls('GET', '/heatmap')).toHaveLength(heatmapsBeforePause)

    // After 45s cooldown elapses -> foreground wake refreshes stale heatmaps once (not doubled by visibilitychange+focus)
    await act(async () => { vi.advanceTimersByTime(46_000) })
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      window.dispatchEvent(new Event('focus'))
    })
    expect(server.calls('GET', '/heatmap')).toHaveLength(heatmapsBeforePause + 6)
  })

  it('does not trigger reconcile heatmap GET on 429 check-in rollback and respects full Retry-After on follow-up tap', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-26T04:00:00Z'))
    const habit = makeHabit({ id: 'h1', name: '阅读', daily_goal: 3, count: 0 })
    let putCount = 0
    const server = setupServer({
      habits: [habit],
      onPutLog: () => {
        putCount++
        if (putCount === 1) {
          return new Response(JSON.stringify({ error: 'Too many requests' }), {
            status: 429,
            headers: { 'content-type': 'application/json', 'retry-after': '45' },
          })
        }
        return undefined
      },
    })

    await act(async () => root.render(<App />))
    await clickButton('Habits')

    const heatmapsBefore = server.calls('GET', '/heatmap').length
    await clickButton('Check in 阅读')
    await act(async () => { vi.advanceTimersByTime(450) })

    // Rolled back with notice, and ZERO reconcile /heatmap GETs fired into the 429 window
    expect(query('.notice')?.textContent).toContain('Too many requests')
    expect(server.calls('GET', '/heatmap')).toHaveLength(heatmapsBefore)

    // Another manual check-in click during the 45s cooldown is blocked upfront without sending a PUT
    const putsBefore = server.calls('PUT', '/logs/').length
    await clickButton('Check in 阅读')
    await act(async () => { vi.advanceTimersByTime(500) })
    expect(server.calls('PUT', '/logs/')).toHaveLength(putsBefore)
    expect(query('.notice')?.textContent).toContain('Try again in')
  })

  it('auto-recovers Habits heatmaps after 429 cooldown expires even when store itself had no failed requests', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-26T04:00:00Z'))
    const habit = makeHabit({ id: 'h-rec', name: '晨跑', daily_goal: 1, count: 1 })
    let heatmap429 = true
    const server = setupServer({
      habits: [habit],
      heatmaps: { 'h-rec': { logs: [{ date: '2026-12-26', count: 1 }], streak: 7 } },
      onHeatmap: () => {
        if (heatmap429) {
          return new Response(JSON.stringify({ error: 'Too many requests' }), {
            status: 429,
            headers: { 'content-type': 'application/json', 'retry-after': '20' },
          })
        }
        return undefined
      },
    })

    // Timeline initial load succeeds completely (contextReady = true, store has 0 failed requests)
    await act(async () => root.render(<App />))
    await clickButton('Habits')

    // Heatmap hit 429 -> streak is not shown yet, and 1 failed heatmap request was made
    expect(query('.hl-row-meta')?.textContent ?? '').not.toContain('7d streak')
    const callsAt429 = server.calls('GET', '/heatmap').length
    expect(callsAt429).toBe(1)

    // During the 20s cooldown, no premature retry fires
    heatmap429 = false
    await act(async () => { vi.advanceTimersByTime(19_000) })
    expect(server.calls('GET', '/heatmap')).toHaveLength(callsAt429)

    // Once the 20s cooldown expires, App automatically retries Habits load and displays streak
    await act(async () => { vi.advanceTimersByTime(1_500) })
    expect(server.calls('GET', '/heatmap').length).toBeGreaterThan(callsAt429)
    expect(query('.hl-row-meta')?.textContent).toContain('7d streak')
  })

  it('does not bypass 429 cooldown on urgent pagehide flush (including during checking_context) and preserves persisted intent until expiry', async () => {
    vi.useFakeTimers()
    // Near midnight (23:59:00 Asia/Shanghai, within 2min margin) so flush enters checking_context via /api/context,
    // yet 30.5s later is still 23:59:30 on 2026-12-26
    vi.setSystemTime(new Date('2026-12-26T15:59:00Z'))
    const habit = makeHabit({ id: 'h-urg', name: '早起', daily_goal: 2, count: 0 })
    let contextCalls = 0
    let contextGate: ReturnType<typeof deferred<Response>> | undefined
    const server = setupServer({
      habits: [habit],
      onContext: () => {
        contextCalls++
        if (contextCalls === 2) {
          contextGate = deferred<Response>()
          return contextGate.promise
        }
        return undefined
      },
    })

    await act(async () => root.render(<App />))
    await clickButton('Habits')

    // Tap once -> 400ms debounce fires -> enters checking_context waiting on /api/context
    await clickButton('Check in 早起')
    await act(async () => { vi.advanceTimersByTime(450) })
    expect(contextGate).toBeDefined()
    expect(server.calls('PUT', '/logs/')).toHaveLength(0)

    // /api/context returns 429 (Retry-After: 30s) -> enters active cooldown; urgent pagehide fires immediately
    await act(async () => {
      contextGate!.resolve(new Response(JSON.stringify({ error: 'Too many requests' }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '30' },
      }))
    })
    await act(async () => {
      window.dispatchEvent(new Event('pagehide'))
    })

    // Urgent pagehide MUST NOT dispatch PUT during cooldown, and persisted intent remains in localStorage
    expect(server.calls('PUT', '/logs/')).toHaveLength(0)
    const storageKey = pendingHabitLogsStorageKey(window.location.origin, null, '')
    const persistedRaw = localStorage.getItem(storageKey)
    expect(persistedRaw).toBeTruthy()
    expect(JSON.parse(persistedRaw!)['h-urg:2026-12-26']?.count).toBe(1)

    // After the 30s cooldown expires, the scheduled retry flushes PUT(1) cleanly
    await act(async () => { vi.advanceTimersByTime(30_500) })
    expect(server.calls('PUT', '/logs/2026-12-26')).toHaveLength(1)
    expect(localStorage.getItem(storageKey)).toBeNull()
  })

  it('flushes debounced habit check-in before HabitEditorModal submits Pause habit to avoid 409', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-26T04:00:00Z'))
    let archived = 0
    let serverCount = 0
    const order: string[] = []
    const habit = makeHabit({ id: 'h-modal-pause', name: '冥想', daily_goal: 2, count: 0 })

    setupServer({
      today: TODAY,
      timeZone: 'Asia/Shanghai',
      habits: [habit],
      onPutLog: (_id, _day, count) => {
        order.push('PUT')
        if (archived === 1) {
          return json({ error: 'Resume this habit before checking in' }, 409)
        }
        serverCount = count
        habit.count = count
        return json({ habit_id: 'h-modal-pause', date: TODAY, count })
      },
      onPatchHabit: (_id, body) => {
        order.push('PATCH')
        if (typeof body.archived === 'number') {
          archived = body.archived
          habit.archived = body.archived
        }
        return json({ ...habit, ...body })
      },
    })

    await act(async () => root.render(<App />))
    await clickButton('Habits')

    // Tap check-in (debounced 400ms — NOT flushed yet)
    await clickButton('Check in 冥想')
    expect(order).toEqual([])

    // Immediately open HabitDetail -> Edit habit -> Pause habit before 400ms debounce elapses
    await clickButton('冥想')
    await clickButton('Edit habit')
    await clickButton('Pause habit')

    // Pending check-in PUT must have been flushed BEFORE PATCH archived=1, avoiding 409 and preserving count=1
    expect(order).toEqual(['PUT', 'PATCH'])
    expect(serverCount).toBe(1)
    expect(archived).toBe(1)
    expect(query('.notice')).toBeNull()
  })

  it('keeps pending today check-in in queue and retries with backoff when confirmServerToday returns null on transient 503 instead of blindly sending PUT', async () => {
    vi.useFakeTimers()
    // Near midnight (23:59:55 Asia/Shanghai) so confirmServerToday() calls /api/context
    vi.setSystemTime(new Date('2026-12-26T15:59:55Z'))
    const habit = makeHabit({ id: 'h-ctx503', name: '拉伸', daily_goal: 3, count: 0 })
    let contextCalls = 0
    const server = setupServer({
      today: TODAY,
      timeZone: 'Asia/Shanghai',
      habits: [habit],
      onContext: () => {
        contextCalls++
        if (contextCalls === 2) {
          return json({ error: 'Service temporarily unavailable' }, 503)
        }
        return undefined
      },
    })

    await act(async () => root.render(<App />))
    await clickButton('Habits')

    // Tap check-in -> 400ms debounce calls /api/context which fails with 503 (not 429)
    await clickButton('Check in 拉伸')
    await act(async () => { vi.advanceTimersByTime(450) })

    // Must NOT blindly send PUT; persisted intent stays in localStorage waiting for backoff retry
    expect(contextCalls).toBe(2)
    expect(server.calls('PUT', '/logs/')).toHaveLength(0)
    const storageKey = pendingHabitLogsStorageKey(window.location.origin, null, '')
    expect(localStorage.getItem(storageKey)).toContain('"count":1')

    // After 2s backoff retry, /api/context succeeds with 2026-12-26 -> PUT(1) is dispatched and storage cleared
    await act(async () => { vi.advanceTimersByTime(2100) })
    expect(contextCalls).toBe(3)
    expect(server.calls('PUT', '/logs/2026-12-26')).toHaveLength(1)
    expect(JSON.parse(String(server.calls('PUT', '/logs/2026-12-26')[0][1]?.body))).toEqual({ count: 1 })
    expect(localStorage.getItem(storageKey)).toBeNull()
  })

  it('isolates persisted habit log queue per account on the same server URL without leaking plaintext tokens or cross-user replay', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-26T04:00:00Z'))
    const sharedUrl = 'https://shared.example'
    const tokenA = 'secret-token-alice-123456'
    const tokenB = 'secret-token-bob-654321'
    const aliceHabit = makeHabit({ id: 'h-alice', user_id: 'alice', name: 'Alice读书', daily_goal: 3, count: 0 })
    const bobHabit = makeHabit({ id: 'h-bob', user_id: 'bob', name: 'Bob跑步', daily_goal: 3, count: 0 })

    // Test 1: Credential-hash fallback isolation when /api/context does NOT return user_id
    saveConnection({ url: sharedUrl, token: tokenA })
    const putGateA = deferred<Response>()
    const putsByAuth: Array<{ auth: string; habitId: string; count: number }> = []
    let blockAlicePut = true

    const installSharedFetch = (includeUserId: boolean) => {
      const fetchMock = vi.fn(async (inputUrl: string, request: RequestInit = {}) => {
        const url = new URL(inputUrl)
        const auth = ((request.headers as Record<string, string> | undefined)?.Authorization) ?? ''
        const isAlice = auth === `Bearer ${tokenA}`
        const isBob = auth === `Bearer ${tokenB}`
        if (url.pathname === '/api/events') {
          return new Response(new ReadableStream({ start() {} }), { headers: { 'content-type': 'text/plain' } })
        }
        if (url.pathname === '/api/context') {
          return json({
            today: TODAY,
            time_zone: 'Asia/Shanghai',
            ...(includeUserId ? { user_id: isAlice ? 'alice' : isBob ? 'bob' : 'unknown' } : {}),
          })
        }
        if (url.pathname === '/api/entries') return json([])
        if (url.pathname === '/api/badges') return json({ day: 0, week: 0, month: 0, year: 0 })
        if (url.pathname.startsWith('/api/focus/')) {
        if (request.method === 'PUT') {
          const body = JSON.parse(String(request.body)) as { content: string; base_version: number }
          return json({ date: TODAY, content: body.content, version: body.base_version + 1, user_id: 'owner', updated_at: 0 })
        }
        return json(null)
      }
        if (url.pathname === '/api/habits') {
          return json(isAlice ? [aliceHabit] : isBob ? [bobHabit] : [])
        }
        if (url.pathname.endsWith('/heatmap')) {
          return json({ logs: [], streak: 0 })
        }
        const logMatch = /^\/api\/habits\/([^/]+)\/logs\/([^/]+)$/.exec(url.pathname)
        if (logMatch && request.method === 'PUT') {
          const habitId = logMatch[1]
          const count = JSON.parse(String(request.body)).count as number
          putsByAuth.push({ auth, habitId, count })
          if (isBob && habitId === 'h-alice') {
            return json({ error: 'Habit not found' }, 404)
          }
          if (isAlice && blockAlicePut) {
            return putGateA.promise
          }
          return json({ habit_id: habitId, date: logMatch[2], count })
        }
        throw new Error(`Unexpected route ${request.method ?? 'GET'} ${url.pathname}`)
      })
      vi.stubGlobal('fetch', fetchMock)
    }

    installSharedFetch(false)
    await act(async () => root.render(<App />))
    await clickButton('Habits')

    // Alice taps check-in -> persists intent, then app unmounts before PUT settles
    await clickButton('Check in Alice读书')
    const aliceFallbackKey = pendingHabitLogsStorageKey(sharedUrl, null, tokenA)
    const bobFallbackKey = pendingHabitLogsStorageKey(sharedUrl, null, tokenB)
    expect(aliceFallbackKey).not.toBe(bobFallbackKey)
    expect(aliceFallbackKey).not.toContain(tokenA)
    expect(bobFallbackKey).not.toContain(tokenB)
    expect(localStorage.getItem(aliceFallbackKey)).toContain('"habitId":"h-alice"')

    await act(async () => { root.unmount() })
    // Unmount dispatched an urgent keepalive PUT that never settled; reset log to verify Bob vs Alice replay
    putsByAuth.length = 0

    // Switch to Bob on the SAME server URL -> Bob MUST NOT replay Alice's intent or delete Alice's bucket
    saveConnection({ url: sharedUrl, token: tokenB })
    installSharedFetch(false)
    root = createRoot(container)
    await act(async () => root.render(<App />))
    expect(putsByAuth.filter(p => p.auth === `Bearer ${tokenB}`)).toHaveLength(0)
    expect(localStorage.getItem(aliceFallbackKey)).toContain('"habitId":"h-alice"')

    // Switch back to Alice on the SAME server URL -> Alice's pending intent replays cleanly with Alice's token
    await act(async () => { root.unmount() })
    blockAlicePut = false
    saveConnection({ url: sharedUrl, token: tokenA })
    installSharedFetch(false)
    root = createRoot(container)
    await act(async () => root.render(<App />))
    expect(putsByAuth.filter(p => p.auth === `Bearer ${tokenA}` && p.habitId === 'h-alice' && p.count === 1)).toHaveLength(1)
    expect(localStorage.getItem(aliceFallbackKey)).toBeNull()

    // Test 2: Stable user_id namespace isolation when /api/context returns user_id
    await act(async () => { root.unmount() })
    const aliceUserKey = pendingHabitLogsStorageKey(sharedUrl, 'alice', tokenA)
    const bobUserKey = pendingHabitLogsStorageKey(sharedUrl, 'bob', tokenB)
    expect(aliceUserKey).toBe(`bullet.pendingHabitLogs:${sharedUrl}|u:alice`)
    expect(bobUserKey).toBe(`bullet.pendingHabitLogs:${sharedUrl}|u:bob`)
    localStorage.setItem(aliceUserKey, JSON.stringify({
      [`h-alice:${TODAY}`]: {
        habitId: 'h-alice',
        day: TODAY,
        count: 2,
        updatedAt: Date.now(),
        intentVersion: 'v-alice-2',
      },
    }))

    saveConnection({ url: sharedUrl, token: tokenB })
    installSharedFetch(true)
    root = createRoot(container)
    await act(async () => root.render(<App />))
    expect(putsByAuth.filter(p => p.auth === `Bearer ${tokenB}`)).toHaveLength(0)
    expect(localStorage.getItem(aliceUserKey)).toContain('"count":2')

    await act(async () => { root.unmount() })
    saveConnection({ url: sharedUrl, token: tokenA })
    installSharedFetch(true)
    root = createRoot(container)
    await act(async () => root.render(<App />))
    expect(putsByAuth.filter(p => p.auth === `Bearer ${tokenA}` && p.habitId === 'h-alice' && p.count === 2)).toHaveLength(1)
    expect(localStorage.getItem(aliceUserKey)).toBeNull()
  })

  it('does not replay previous account habit logs on in-session Settings switch and preserves legacy URL-only Focus/Entry draft keys', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-26T04:00:00Z'))
    const sharedUrl = 'https://shared.example'
    const tokenA = 'secret-token-alice-123456'
    const tokenB = 'secret-token-bob-654321'
    const aliceHabit = makeHabit({ id: 'h-alice', user_id: 'alice', name: 'Alice读书', daily_goal: 3, count: 0 })
    const bobHabit = makeHabit({ id: 'h-bob', user_id: 'bob', name: 'Bob跑步', daily_goal: 3, count: 0 })

    // Pre-existing legacy Focus draft keyed only by server URL + date
    const legacyFocusDraftKey = `bullet.draft.focus:${JSON.stringify([sharedUrl, TODAY])}`
    const legacyFocusDraftPayload = JSON.stringify({ value: 'Legacy focus draft', baseVersion: 0 })
    localStorage.setItem(legacyFocusDraftKey, legacyFocusDraftPayload)
    saveConnection({ url: sharedUrl, token: tokenA })

    let bobContextGate: ReturnType<typeof deferred<Response>> | undefined
    let holdAlicePut = true
    const putsByAuth: Array<{ auth: string; habitId: string; count: number }> = []

    const fetchMock = vi.fn(async (inputUrl: string, request: RequestInit = {}) => {
      const url = new URL(inputUrl)
      const auth = ((request.headers as Record<string, string> | undefined)?.Authorization) ?? ''
      const isAlice = auth === `Bearer ${tokenA}`
      const isBob = auth === `Bearer ${tokenB}`
      if (url.pathname === '/api/events') {
        return new Response(new ReadableStream({ start() {} }), { headers: { 'content-type': 'text/plain' } })
      }
      if (url.pathname === '/api/context') {
        if (isBob && !bobContextGate) {
          bobContextGate = deferred<Response>()
          return bobContextGate.promise
        }
        return json({
          today: TODAY,
          time_zone: 'Asia/Shanghai',
          user_id: isAlice ? 'alice' : isBob ? 'bob' : 'unknown',
        })
      }
      if (url.pathname === '/api/entries') return json([])
      if (url.pathname === '/api/badges') return json({ day: 0, week: 0, month: 0, year: 0 })
      if (url.pathname.startsWith('/api/focus/')) {
        if (request.method === 'PUT') {
          const body = JSON.parse(String(request.body)) as { content: string; base_version: number }
          return json({ date: TODAY, content: body.content, version: body.base_version + 1, user_id: 'owner', updated_at: 0 })
        }
        return json(null)
      }
      if (url.pathname === '/api/habits') {
        return json(isAlice ? [aliceHabit] : isBob ? [bobHabit] : [])
      }
      if (url.pathname.endsWith('/heatmap')) {
        return json({ logs: [], streak: 0 })
      }
      const logMatch = /^\/api\/habits\/([^/]+)\/logs\/([^/]+)$/.exec(url.pathname)
      if (logMatch && request.method === 'PUT') {
        const habitId = logMatch[1]
        const count = JSON.parse(String(request.body)).count as number
        putsByAuth.push({ auth, habitId, count })
        if (isBob && habitId === 'h-alice') {
          return json({ error: 'Habit not found' }, 404)
        }
        if (isAlice && holdAlicePut) {
          return new Promise<Response>(() => {})
        }
        return json({ habit_id: habitId, date: logMatch[2], count })
      }
      throw new Error(`Unexpected route ${request.method ?? 'GET'} ${url.pathname}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    const setInputValue = (el: HTMLInputElement, value: string) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value)
      el.dispatchEvent(new Event('input', { bubbles: true }))
    }

    await act(async () => root.render(<App />))

    // 1. Legacy URL-only Focus draft is loaded intact even when /api/context returns user_id='alice'
    expect(query<HTMLTextAreaElement>('#focus')?.value).toBe('Legacy focus draft')
    expect(localStorage.getItem(legacyFocusDraftKey)).toBe(legacyFocusDraftPayload)

    // 2. Alice taps check-in in Habits (debounced, persisted under Alice's u:alice bucket)
    await clickButton('Habits')
    await clickButton('Check in Alice读书')
    const aliceUserKey = pendingHabitLogsStorageKey(sharedUrl, 'alice', tokenA)
    expect(localStorage.getItem(aliceUserKey)).toContain('"habitId":"h-alice"')

    // 3. Switch in-session via Settings UI from Alice to Bob on the SAME URL (no unmount!)
    await clickButton('Connection settings')
    await act(async () => setInputValue(query<HTMLInputElement>('input[type=password]')!, tokenB))
    await clickButton('Save')

    // Even BEFORE Bob's /api/context settles, Bob MUST NOT replay Alice's persisted bucket
    expect(putsByAuth.filter(p => p.auth === `Bearer ${tokenB}`)).toHaveLength(0)
    expect(localStorage.getItem(aliceUserKey)).toContain('"habitId":"h-alice"')

    // Resolve Bob's /api/context -> Bob STILL must not replay Alice's bucket
    await act(async () => {
      bobContextGate!.resolve(json({ today: TODAY, time_zone: 'Asia/Shanghai', user_id: 'bob' }))
    })
    expect(putsByAuth.filter(p => p.auth === `Bearer ${tokenB}`)).toHaveLength(0)
    expect(localStorage.getItem(aliceUserKey)).toContain('"habitId":"h-alice"')

    // 4. Switch back in-session via Settings UI to Alice -> Alice's pending intent replays cleanly
    holdAlicePut = false
    await clickButton('Connection settings')
    await act(async () => setInputValue(query<HTMLInputElement>('input[type=password]')!, tokenA))
    await clickButton('Save')
    expect(putsByAuth.filter(p => p.auth === `Bearer ${tokenA}` && p.habitId === 'h-alice' && p.count === 1)).toHaveLength(1)
    expect(localStorage.getItem(aliceUserKey)).toBeNull()
  })

  it('migrates token-hash fallback habit logs to stable user_id bucket when server starts returning user_id', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-26T04:00:00Z'))
    const sharedUrl = 'https://shared.example'
    const tokenA = 'secret-token-alice-upgrade-123'
    const aliceHabit = makeHabit({ id: 'h-upg', user_id: 'alice', name: '早读', daily_goal: 4, count: 0 })
    saveConnection({ url: sharedUrl, token: tokenA })

    const fallbackKey = pendingHabitLogsStorageKey(sharedUrl, null, tokenA)
    const userKey = pendingHabitLogsStorageKey(sharedUrl, 'alice', tokenA)
    // Seed an older intent in the token-hash fallback bucket and a newer intent for a different key
    localStorage.setItem(fallbackKey, JSON.stringify({
      [`h-upg:${TODAY}`]: {
        habitId: 'h-upg',
        day: TODAY,
        count: 3,
        updatedAt: 2000,
        intentVersion: 'v-fallback-newer',
      },
    }))
    localStorage.setItem(userKey, JSON.stringify({
      [`h-upg:${TODAY}`]: {
        habitId: 'h-upg',
        day: TODAY,
        count: 1,
        updatedAt: 1000,
        intentVersion: 'v-user-older',
      },
    }))

    const puts: Array<{ habitId: string; count: number }> = []
    vi.stubGlobal('fetch', vi.fn(async (inputUrl: string, request: RequestInit = {}) => {
      const url = new URL(inputUrl)
      if (url.pathname === '/api/events') {
        return new Response(new ReadableStream({ start() {} }), { headers: { 'content-type': 'text/plain' } })
      }
      if (url.pathname === '/api/context') {
        return json({ today: TODAY, time_zone: 'Asia/Shanghai', user_id: 'alice' })
      }
      if (url.pathname === '/api/entries') return json([])
      if (url.pathname === '/api/badges') return json({ day: 0, week: 0, month: 0, year: 0 })
      if (url.pathname.startsWith('/api/focus/')) {
        if (request.method === 'PUT') {
          const body = JSON.parse(String(request.body)) as { content: string; base_version: number }
          return json({ date: TODAY, content: body.content, version: body.base_version + 1, user_id: 'owner', updated_at: 0 })
        }
        return json(null)
      }
      if (url.pathname === '/api/habits') return json([aliceHabit])
      if (url.pathname.endsWith('/heatmap')) return json({ logs: [], streak: 0 })
      const logMatch = /^\/api\/habits\/([^/]+)\/logs\/([^/]+)$/.exec(url.pathname)
      if (logMatch && request.method === 'PUT') {
        const count = JSON.parse(String(request.body)).count as number
        puts.push({ habitId: logMatch[1], count })
        return json({ habit_id: logMatch[1], date: logMatch[2], count })
      }
      throw new Error(`Unexpected route ${request.method ?? 'GET'} ${url.pathname}`)
    }))

    await act(async () => root.render(<App />))
    expect(puts).toEqual([{ habitId: 'h-upg', count: 3 }])
    expect(localStorage.getItem(fallbackKey)).toBeNull()
    expect(localStorage.getItem(userKey)).toBeNull()
  })

  it('does not auto-replay legacy URL-only habit log queue and offers explicit sync or discard actions', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-26T04:00:00Z'))
    const sharedUrl = 'https://shared.example'
    const tokenA = 'secret-token-alice-legacy-123'
    const aliceHabit = makeHabit({ id: 'h-legacy', user_id: 'alice', name: '慢跑', daily_goal: 3, count: 0 })
    saveConnection({ url: sharedUrl, token: tokenA })

    const legacyKey = `bullet.pendingHabitLogs:${sharedUrl}`
    const legacyPayload = JSON.stringify({
      [`h-legacy:${TODAY}`]: {
        habitId: 'h-legacy',
        day: TODAY,
        count: 2,
        updatedAt: 5000,
        intentVersion: 'v-legacy-2',
      },
    })
    localStorage.setItem(legacyKey, legacyPayload)

    const puts: Array<{ habitId: string; count: number }> = []
    vi.stubGlobal('fetch', vi.fn(async (inputUrl: string, request: RequestInit = {}) => {
      const url = new URL(inputUrl)
      if (url.pathname === '/api/events') {
        return new Response(new ReadableStream({ start() {} }), { headers: { 'content-type': 'text/plain' } })
      }
      if (url.pathname === '/api/context') {
        return json({ today: TODAY, time_zone: 'Asia/Shanghai', user_id: 'alice' })
      }
      if (url.pathname === '/api/entries') return json([])
      if (url.pathname === '/api/badges') return json({ day: 0, week: 0, month: 0, year: 0 })
      if (url.pathname.startsWith('/api/focus/')) {
        if (request.method === 'PUT') {
          const body = JSON.parse(String(request.body)) as { content: string; base_version: number }
          return json({ date: TODAY, content: body.content, version: body.base_version + 1, user_id: 'owner', updated_at: 0 })
        }
        return json(null)
      }
      if (url.pathname === '/api/habits') return json([aliceHabit])
      if (url.pathname.endsWith('/heatmap')) return json({ logs: [], streak: 0 })
      const logMatch = /^\/api\/habits\/([^/]+)\/logs\/([^/]+)$/.exec(url.pathname)
      if (logMatch && request.method === 'PUT') {
        const count = JSON.parse(String(request.body)).count as number
        puts.push({ habitId: logMatch[1], count })
        return json({ habit_id: logMatch[1], date: logMatch[2], count })
      }
      throw new Error(`Unexpected route ${request.method ?? 'GET'} ${url.pathname}`)
    }))

    // 1. On startup, legacy queue is NOT auto-replayed; prompt banner is shown
    await act(async () => root.render(<App />))
    expect(puts).toHaveLength(0)
    expect(localStorage.getItem(legacyKey)).toBe(legacyPayload)
    expect(container.textContent).toContain('Found 1 unsynced habit check-in from a previous version.')

    // 2. Clicking "Sync to this account" migrates, replays, and clears legacy key
    await clickButton('Sync to this account')
    expect(puts).toEqual([{ habitId: 'h-legacy', count: 2 }])
    expect(localStorage.getItem(legacyKey)).toBeNull()
    expect(container.textContent).not.toContain('unsynced habit check-in')

    // 3. Clicking "Discard" removes legacy key without dispatching any PUT
    await act(async () => { root.unmount() })
    puts.length = 0
    localStorage.setItem(legacyKey, legacyPayload)
    root = createRoot(container)
    await act(async () => root.render(<App />))
    expect(puts).toHaveLength(0)
    await clickButton('Discard')
    expect(puts).toHaveLength(0)
    expect(localStorage.getItem(legacyKey)).toBeNull()
    expect(container.textContent).not.toContain('unsynced habit check-in')
  })

  it('unblocks HabitEditorModal pause cleanly with an error when confirmServerToday returns null or retries are deferred', async () => {
    vi.useFakeTimers()
    // Near midnight so confirmServerToday() calls /api/context
    vi.setSystemTime(new Date('2026-12-26T15:59:55Z'))
    let contextCalls = 0
    const habit = makeHabit({ id: 'h-modal-503', name: '冥想', daily_goal: 2, count: 0 })
    const server = setupServer({
      today: TODAY,
      timeZone: 'Asia/Shanghai',
      habits: [habit],
      onContext: () => {
        contextCalls++
        if (contextCalls >= 2) {
          return json({ error: 'Service temporarily unavailable' }, 503)
        }
        return undefined
      },
      onPatchHabit: (_id, body) => json({ ...habit, ...body }),
    })

    await act(async () => root.render(<App />))
    await clickButton('Habits')

    // Tap check-in, then immediately attempt Pause habit while /api/context returns persistent 503
    await clickButton('Check in 冥想')
    await clickButton('冥想')
    await clickButton('Edit habit')
    await clickButton('Pause habit')

    // Modal must NOT stay stuck in busy: error is shown, Cancel is enabled, PATCH is NOT sent, intent stays persisted
    expect(query('.hm-error')?.textContent).toContain('Could not sync pending check-in before pausing')
    expect(findButton('Cancel').disabled).toBe(false)
    expect(server.calls('PATCH', '/api/habits/h-modal-503')).toHaveLength(0)
    expect(server.calls('PUT', '/logs/')).toHaveLength(0)
    const storageKey = pendingHabitLogsStorageKey(window.location.origin, null, '')
    expect(localStorage.getItem(storageKey)).toContain('"count":1')

    // User can safely close the modal
    await clickButton('Cancel')
    expect(query('.hm-sheet')?.classList.contains('is-closing')).toBe(true)
    await act(async () => { vi.advanceTimersByTime(260) })
    expect(query('.hm-sheet')).toBeNull()
  })

  it('shows today date and OVERVIEW dual cards on Habits Cover, opens HabitEditorModal from list-end + New habit in empty and populated states, and preserves HabitDetail sticky nav', async () => {
    vi.useFakeTimers()
    // 1. Empty state (0 habits): N=0 dim full ring + 0 days streak; + New habit is clearly clickable and opens HabitEditorModal
    setupServer({ today: '2026-09-28', habits: [] })
    await act(async () => root.render(<App />))
    await clickButton('Habits')

    expect(query('.hl-title')?.textContent).toBe('September 28')
    expect(query('.hl-subtitle')?.textContent).toBe('Monday · 2026')
    expect(query('.hl-counter')).toBeNull()
    expect(query('.hl-today-ring')?.getAttribute('data-scheduled')).toBe('0')
    expect(query('.hl-today-ring circle.hl-ring-track')).toBeTruthy()
    expect(query('.hl-ring-dot')?.classList.contains('is-done')).toBe(false)
    expect(query('.hl-streak-value')?.textContent).toBe('0days')
    expect(query('.hl-add-btn')).toBeNull()
    expect(query('.hl-new-habit-row')?.textContent?.trim()).toBe('New habit')

    await clickButton('New habit')
    expect(query('.hm-header-title')?.textContent).toBe('New habit')
    await clickButton('Cancel')
    expect(query('.hm-sheet')?.classList.contains('is-closing')).toBe(true)
    await act(async () => { vi.advanceTimersByTime(260) })
    expect(query('.hm-sheet')).toBeNull()

    // 2. Populated state (N=1, completed=1): single full circle lit + center dot lit + 1 day singular; entering HabitDetail hides chromeless nav and keeps .hd-nav
    const h1 = makeHabit({ id: 'h-pop', name: 'Reading', daily_goal: 1, count: 1 })
    setupServer({ today: TODAY, habits: [h1] })
    await act(async () => { root.unmount() })
    root = createRoot(container)
    await act(async () => root.render(<App />))
    await clickButton('Habits')

    expect(query('.hl-title')?.textContent).toBe('December 26')
    expect(query('.hl-today-ring')?.getAttribute('data-scheduled')).toBe('1')
    expect(query('.hl-today-ring')?.getAttribute('data-all-done')).toBe('true')
    expect(query('.hl-today-ring circle.hl-ring-seg.is-done')).toBeTruthy()
    expect(query('.hl-ring-dot')?.classList.contains('is-done')).toBe(true)
    expect(query('.hl-streak-value')?.textContent).toBe('1day')
    expect(query('.hl-list + .hl-new-habit-row')).toBeTruthy()

    await clickButton('New habit')
    expect(query('.hm-header-title')?.textContent).toBe('New habit')
    await clickButton('Cancel')
    await act(async () => { vi.advanceTimersByTime(260) })

    await clickButton('Reading')
    expect(query('.chromeless-nav')).toBeNull()
    expect(query('.hd-nav')).toBeTruthy()
    expect(query('.hd-nav-title')?.textContent).toBe('Reading')
  })

  it('renders OVERVIEW Today segmented ring for N=2/4/all-done and computes Perfect Day Streak across rest days without premature today reset', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-26T04:00:00Z'))
    // TODAY = 2026-12-26 (Saturday, weekday 6)
    // Mon-Fri scheduled (weekday 1-5), Thu 12-24 & Fri 12-25 both perfect, Wed 12-23 rest day (not scheduled!), Tue 12-22 perfect -> 3 perfect days before today!
    // Today (Sat, weekday 6) has 2 scheduled habits (hA, hB): initially 0/2 done -> streak MUST remain 3 days (not reset to 0!)
    const hA = makeHabit({ id: 'h-a', name: 'Read', daily_goal: 1, count: 0, repeat_days: '[2,4,5,6]' })
    const hB = makeHabit({ id: 'h-b', name: 'Run', daily_goal: 1, count: 0, repeat_days: '[2,4,5,6]' })
    const hPaused = makeHabit({ id: 'h-paused', name: 'Paused Habit', daily_goal: 1, count: 0, archived: 1, repeat_days: '[1,2,3,4,5,6,7]' })
    setupServer({
      today: TODAY,
      habits: [hA, hB, hPaused],
      heatmaps: {
        'h-a': { logs: [{ date: '2026-12-22', count: 1 }, { date: '2026-12-24', count: 1 }, { date: '2026-12-25', count: 1 }], streak: 3 },
        'h-b': { logs: [{ date: '2026-12-22', count: 1 }, { date: '2026-12-24', count: 1 }, { date: '2026-12-25', count: 1 }], streak: 3 },
      },
    })

    await act(async () => root.render(<App />))
    await clickButton('Habits')

    // N = 2 segments, 0 lit, center dot unlit, streak = 3 days (skipping rest day Wed 12-23, ignoring paused habit, not reset by incomplete today)
    expect(queryAll('.hl-today-ring path.hl-ring-seg')).toHaveLength(2)
    expect(queryAll('.hl-today-ring path.hl-ring-seg.is-done')).toHaveLength(0)
    expect(query('.hl-ring-dot')?.classList.contains('is-done')).toBe(false)
    expect(query('.hl-streak-value')?.textContent).toBe('3days')

    // Check in first habit -> 1/2 lit, center dot still unlit, streak still 3 days
    await clickButton('Check in Read')
    expect(queryAll('.hl-today-ring path.hl-ring-seg.is-done')).toHaveLength(1)
    expect(query('.hl-ring-dot')?.classList.contains('is-done')).toBe(false)
    expect(query('.hl-streak-value')?.textContent).toBe('3days')

    // Check in second habit -> 2/2 all done -> center dot lights up AND streak increments to 4 days!
    await clickButton('Check in Run')
    expect(queryAll('.hl-today-ring path.hl-ring-seg.is-done')).toHaveLength(2)
    expect(query('.hl-today-ring')?.getAttribute('data-all-done')).toBe('true')
    expect(query('.hl-ring-dot')?.classList.contains('is-done')).toBe(true)
    expect(query('.hl-streak-value')?.textContent).toBe('4days')

    // N = 4 segments with 2 completed -> 4 butt-capped paths, 2 lit, center dot unlit
    const fourHabits = [1, 2, 3, 4].map(i =>
      makeHabit({ id: `h4-${i}`, name: `H${i}`, daily_goal: 1, count: i <= 2 ? 1 : 0, repeat_days: '[1,2,3,4,5,6,7]' }),
    )
    setupServer({ today: TODAY, habits: fourHabits })
    await act(async () => { root.unmount() })
    root = createRoot(container)
    await act(async () => root.render(<App />))
    await clickButton('Habits')

    const paths = queryAll('.hl-today-ring path.hl-ring-seg')
    expect(paths).toHaveLength(4)
    expect(paths.every(p => p.getAttribute('stroke-linecap') === 'butt')).toBe(true)
    expect(queryAll('.hl-today-ring path.hl-ring-seg.is-done')).toHaveLength(2)
    expect(query('.hl-ring-dot')?.classList.contains('is-done')).toBe(false)
    expect(query('.hl-streak-value')?.textContent).toBe('0days')
  })

  it('preserves Perfect Day Streak beyond the 14-day Cover heatmap window using priorStreakTail', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-26T04:00:00Z'))
    const todayDate = parseDate(TODAY)
    const last13Logs = Array.from({ length: 13 }, (_, i) => ({
      date: dateKey(addDays(todayDate, -(13 - i))),
      count: 1,
    }))

    // Single daily habit with 30-day streak (only 13 past logs returned in 14-day Cover window)
    const dailyHabit = makeHabit({ id: 'h-30', name: 'Meditation', daily_goal: 1, count: 0, repeat_days: '[1,2,3,4,5,6,7]' })
    setupServer({
      today: TODAY,
      habits: [dailyHabit],
      onHeatmap: () => json({ logs: last13Logs, streak: 30 }),
    })

    await act(async () => root.render(<App />))
    await clickButton('Habits')

    // Before today check-in: 30 days (not truncated to 13)
    expect(query('.hl-streak-value')?.textContent).toBe('30days')
    // After today check-in: 31 days (not truncated to 14)
    await clickButton('Check in Meditation')
    expect(query('.hl-streak-value')?.textContent).toBe('31days')

    // Multi-habit: daily habit (streak 30) + Mon/Wed/Fri habit (streak 10 -> 6 in 14d window + 4 prior tail)
    // Walking backward from Fri 2026-12-25: 13 days in window (12-13..12-25) contain 6 M/W/F days;
    // prior 4 M/W/F days are 12-11(F), 12-09(W), 12-07(M), 12-04(F); miss is 12-02(W) -> continuous perfect days 12-03..12-25 = 23 days!
    const mwfHabit = makeHabit({ id: 'h-mwf', name: 'Gym', daily_goal: 1, count: 0, repeat_days: '[1,3,5]' })
    const mwf13Logs = last13Logs.filter(l => [1, 3, 5].includes(parseDate(l.date).getDay() || 7))
    setupServer({
      today: TODAY,
      habits: [makeHabit({ id: 'h-30', name: 'Meditation', daily_goal: 1, count: 0, repeat_days: '[1,2,3,4,5,6,7]' }), mwfHabit],
      onHeatmap: id => (id === 'h-30' ? json({ logs: last13Logs, streak: 30 }) : json({ logs: mwf13Logs, streak: 10 })),
    })
    await act(async () => { root.unmount() })
    root = createRoot(container)
    await act(async () => root.render(<App />))
    await clickButton('Habits')

    expect(query('.hl-streak-value')?.textContent).toBe('23days')
    // Today (Sat 2026-12-26) only Meditation is scheduled; completing it increments Perfect Day Streak to 24 days
    await clickButton('Check in Meditation')
    expect(query('.hl-streak-value')?.textContent).toBe('24days')
  })

  it('animates Habits Cover <-> Detail push/pop in opposite directions and never replays Journal->Habits right-enter on pop', async () => {
    const h1 = makeHabit({ id: 'h-nav', name: 'Reading', daily_goal: 1, count: 0 })
    setupServer({ today: TODAY, habits: [h1] })

    await act(async () => root.render(<App />))
    // Journal -> Habits: Cover enters from right (from-journal)
    await clickButton('Habits')
    expect(query('[data-view-stage="habits"]')?.classList.contains('is-enter-from-right')).toBe(true)
    expect(query('.hl-screen')?.classList.contains('is-pop-from-detail')).toBe(false)

    // Habits Cover -> Detail (Push): Detail enters from right (24px, 280ms)
    await clickButton('Reading')
    expect(query('.hd-screen')?.classList.contains('is-push-enter')).toBe(true)

    // Detail -> Habits Cover (Pop): Cover enters from left (-20px, 260ms) and MUST NOT have is-enter-from-right
    await clickButton('Back')
    expect(query('.hl-screen')?.classList.contains('is-pop-from-detail')).toBe(true)
    expect(query('[data-view-stage="habits"]')?.classList.contains('is-enter-from-right')).toBe(false)
  })

  it('renders + New habit as a unified BottomDrawer with grab handle and pull-down dismiss', async () => {
    vi.useFakeTimers()
    setupServer({ today: TODAY, habits: [] })

    await act(async () => root.render(<App />))
    await clickButton('Habits')
    await clickButton('New habit')

    const drawer = query<HTMLElement>('.bottom-drawer.hm-sheet.hm-drawer')
    const handle = query<HTMLElement>('[data-drawer-handle]')
    expect(drawer).not.toBeNull()
    expect(handle).not.toBeNull()
    expect(handle?.querySelector('.drawer-handle-bar')).not.toBeNull()
    expect(handle?.style.touchAction).toBe('none')

    const dispatchPointer = (target: EventTarget, type: string, clientY: number, timeStamp: number) => {
      const ev = new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerId: 1,
        isPrimary: true,
        pointerType: 'touch',
        clientX: 180,
        clientY,
      })
      Object.defineProperty(ev, 'timeStamp', { value: timeStamp })
      target.dispatchEvent(ev)
    }

    // Drag down >= 64px closes the drawer smoothly after 260ms
    act(() => {
      dispatchPointer(handle!, 'pointerdown', 200, 100)
      dispatchPointer(document, 'pointermove', 272, 200)
      dispatchPointer(document, 'pointerup', 272, 220)
    })
    expect(drawer?.classList.contains('is-closing')).toBe(true)
    await act(async () => { vi.advanceTimersByTime(260) })
    expect(query('.bottom-drawer.hm-sheet')).toBeNull()
  })
})
