/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import App from './App'
import { setAppUpdaterPluginForTests, type DownloadProgress } from './appUpdater'
import { installTouchClickFallback } from './touchClickFallback'
import { applyOptimisticEntryMove } from './store'
import type { DailyFocus, Entry } from './lib/types'

const day = '2026-12-11'
const nextDay = '2026-12-12'
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), {status,headers:{'content-type':'application/json'}})
const entry = (id: string, title: string): Entry => ({
  id,title,user_id:'owner',type:'task',status:'open',content_md:'',scope:'day',scope_key:day,parent_id:null,
  sort_order:0,migrated_from:null,archived:0,deleted_at:null,version:1,created_at:0,updated_at:0,completed_at:null,
})

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
const query = <T extends HTMLElement>(selector: string) => container.querySelector<T>(selector)!
const button = (name: string) => Array.from(container.querySelectorAll('button')).find(item =>
  !item.closest('[inert]') && (item.textContent === name || item.getAttribute('aria-label') === name))!
const click = (name: string) => act(async () => { button(name).click() })
const swipeDate = (direction: -1 | 1) => act(async () => {
  const timeline = query('main[data-timeline]')
  const startX = direction > 0 ? 180 : 30
  const endX = direction > 0 ? 30 : 180
  timeline.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 1, clientX: startX, isPrimary: true, bubbles: true, pointerType: 'touch', button: 0 }))
  timeline.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1, clientX: endX, isPrimary: true, bubbles: true, pointerType: 'touch', button: 0 }))
})
const shownDate = () => query('main h1').textContent
const input = (element: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  const prototype = element instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype
  Object.getOwnPropertyDescriptor(prototype,'value')!.set!.call(element,value)
  element.dispatchEvent(new Event('input',{bubbles:true}))
}
let stored: Map<string,string>
const drafts = (prefix: string) => [...stored.keys()].filter(key => key.startsWith(`bullet.draft.${prefix}:`))

type Route = (url: URL, request: RequestInit) => Response | Promise<Response> | undefined

function serve({route,initialEntries = []}:{route?: Route, initialEntries?: Entry[]} = {}) {
  let today = day
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined
  const fetchMock = vi.fn(async (path: string, request: RequestInit = {}) => {
    const url = new URL(path)
    const override = route?.(url, request)
    if (override) return override
    switch (url.pathname) {
      case '/api/events':
        return new Response(new ReadableStream({start: controller => {stream = controller}}), {headers:{'content-type':'text/plain'}})
      case '/api/context': return json({today})
      case '/api/entries': return json(url.searchParams.get('scope_key') === day ? initialEntries : [])
      case '/api/habits': return json([])
      case '/api/badges': return json({day:0,week:0,month:0,year:0})
      default:
        if (url.pathname.startsWith('/api/focus/')) return json(null)
        if (url.pathname.startsWith('/api/entries/')) return json(initialEntries.find(item => url.pathname.endsWith(item.id)))
        throw new Error(`Unexpected route ${url.pathname}`)
    }
  })
  vi.stubGlobal('fetch',fetchMock)
  return {
    requests: (path: string) => fetchMock.mock.calls.filter(([url]) => new URL(url).pathname === path),
    setToday: (value: string) => {today = value},
    emit: (resource: string) => act(async () => {
      stream!.enqueue(new TextEncoder().encode(`event: change\ndata: ${JSON.stringify({resource})}\n\n`))
    }),
  }
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
  vi.spyOn(document,'visibilityState','get').mockReturnValue('visible')
  stored = new Map()
  vi.stubGlobal('localStorage',{
    getItem:(key: string) => stored.get(key) ?? null,
    setItem:(key: string,value: string) => { stored.set(key,value) },
    removeItem:(key: string) => { stored.delete(key) },
  })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(async () => {
  setAppUpdaterPluginForTests(null)
  android.platform.mockReturnValue('web')
  android.isNative.mockReturnValue(false)
  await act(async () => { root.unmount() })
  container.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('pauses a habit without losing it and restores it to Day', async () => {
  let archived = 0
  serve({route:(url,request) => {
    if (url.pathname === '/api/habits/h' && request.method === 'PATCH') {
      archived = JSON.parse(String(request.body)).archived
      return json({archived})
    }
    if (url.pathname === '/api/habits/h/heatmap') return json({logs:[],streak:0})
    if (url.pathname === '/api/habits') return json(archived && !url.searchParams.has('includePaused') ? [] : [{
      id:'h',name:'Read',archived,color:'#c9a86a',daily_goal:2,count:1,repeat_days:'[1]',icon:'book-open',
    }])
  }})
  await act(async () => root.render(<App/>))
  for (const action of ['Pause habit','Resume habit']) {
    await click('Habits')
    await click(action === 'Pause habit' ? 'Read' : 'ReadPaused')
    await click('Edit habit')
    await click(action)
    await click('Back')
    if (action === 'Pause habit') {
      expect(query('.hl-paused-divider').textContent).toBe('Paused · 1')
      expect(query('.hl-paused-list .hl-paused-tag')?.textContent).toBe('Paused')
    } else {
      expect(query('.hl-paused-divider')).toBeNull()
      expect(button('Check in Read').disabled).toBe(false)
    }
    await click('Journal')
    if (action === 'Pause habit') expect(query('.habits-strip')).toBeNull()
    else expect(query('.habits-strip').textContent).toContain('1 / 2')
  }
})

it('edits habits, cancels deletion and removes confirmed habits from both views', async () => {
  vi.useFakeTimers()
  let name = 'Walk'
  const server = serve({route:(url,request) => {
    if (url.pathname === '/api/habits') return json(name ? [{
      id:'h',name,color:'#749982',daily_goal:1,repeat_days:'[1,2]',icon:'footprints',
    }] : [])
    if (url.pathname === '/api/habits/h/heatmap') return json({logs:[],streak:0})
    if (url.pathname === '/api/habits/h') {
      if (request.method === 'PATCH') {
        name = JSON.parse(String(request.body)).name
        return json({name})
      }
      if (request.method === 'DELETE') {
        name = ''
        return new Response(null,{status:204})
      }
    }
  }})
  await act(async () => root.render(<App/>))
  expect(query('.habits-strip').textContent).toContain('Walk')
  await click('Habits')
  await click('Walk')
  await click('Edit habit')
  await act(async () => input(query<HTMLInputElement>('.hm-name-input'),'Run'))
  await click('Delete habit')
  await click('Cancel')
  expect(server.requests('/api/habits/h')).toHaveLength(0)
  await click('Save')
  expect(query('.hd-nav-title').textContent).toBe('Run')
  await click('Edit habit')
  await click('Delete habit')
  await click('Delete')
  expect(query('.hl-row')).toBeNull()
  await click('Journal')
  expect(query('.habits-strip')).toBeNull()
  // Self-echo from local edits/DELETE is suppressed; after the short echo window, a remote 'habits' event refreshes Timeline
  const habitsCallsBeforeEcho = server.requests('/api/habits').length
  await server.emit('habits')
  expect(server.requests('/api/habits')).toHaveLength(habitsCallsBeforeEcho)
  await act(async () => { vi.advanceTimersByTime(2500) })
  name = 'Remote'
  await server.emit('habits')
  expect(query('.habits-strip').textContent).toContain('Remote')
})

it('shares the stream across dates, scopes and Habits and resyncs today on foreground events', async () => {
  vi.useFakeTimers()
  const server = serve()
  await act(async () => root.render(<App/>))
  expect(shownDate()).toBe('December 11')
  await swipeDate(-1)
  await click('Month')
  await click('Day')
  await click('Habits')
  const before = server.requests('/api/habits').length
  await server.emit('habit_logs')
  expect(server.requests('/api/habits').length).toBeGreaterThan(before)
  await click('Journal')
  expect(shownDate()).toBe('December 10')
  server.setToday(nextDay)
  await act(async () => document.dispatchEvent(new Event('visibilitychange')))
  expect(shownDate()).toBe('December 10')
  await click('Today')
  expect(shownDate()).toBe('December 12')
  // Advance past the 1.8s foreground wake coalescing window before testing independent window.focus sync
  await act(async () => { vi.advanceTimersByTime(2000) })
  server.setToday('2026-12-13')
  await act(async () => window.dispatchEvent(new Event('focus')))
  expect(shownDate()).toBe('December 13')
  expect(server.requests('/api/events')).toHaveLength(1)
})

it('offers Token settings after SSE authentication fails and resumes only with the new connection', async () => {
  const server = serve({route:(url,request) => {
    if (url.pathname === '/api/events' && !(request.headers as Record<string,string>).Authorization) return json({},401)
  }})
  await act(async () => root.render(<App/>))
  expect(query('[role=alert]').textContent).toContain('Update it in Settings')
  const before = server.requests('/api/entries').length
  await act(async () => window.dispatchEvent(new Event('focus')))
  expect(server.requests('/api/entries')).toHaveLength(before)
  await click('Settings')
  await act(async () => input(query('input[type=password]'),'replacement'))
  await click('Save connection')
  expect(server.requests('/api/events')).toHaveLength(2)
  expect(query('.notice')).toBeNull()
})

it('ignores a different finger ending or cancelling a date swipe', async () => {
  serve()
  await act(async () => root.render(<App/>))
  const timeline = query('main[data-timeline]')
  const pointer = (type: string, id: number, x: number) => timeline.dispatchEvent(new PointerEvent(type,{
    pointerId:id,clientX:x,isPrimary:id === 1,bubbles:true,pointerType:'touch',button:0,
  }))
  await act(async () => {
    pointer('pointerdown',1,180)
    pointer('pointerdown',2,220)
    pointer('pointerup',2,80)
    pointer('pointercancel',2,80)
  })
  expect(shownDate()).toBe('December 11')
  await act(async () => pointer('pointerup',1,30))
  expect(shownDate()).toBe('December 12')
})

it('debounces focus drafts, autosaves after 700ms and preserves new typing during a slow save', async () => {
  vi.useFakeTimers()
  const pendingSaves: Array<(response: Response) => void> = []
  const focus = (content: string, version: number): DailyFocus => ({content,version,date:day,user_id:'owner',updated_at:0})
  const server = serve({route:(url,request) => {
    if (url.pathname === `/api/focus/${day}` && request.method === 'PUT') return new Promise(resolve => {pendingSaves.push(resolve)})
  }})
  await act(async () => root.render(<App/>))
  await act(async () => input(query('#focus'),'First edit'))
  expect(container.textContent).not.toContain('Save focus')
  await act(async () => vi.advanceTimersByTime(349))
  expect(drafts('focus')).toHaveLength(0)
  await act(async () => vi.advanceTimersByTime(1))
  expect(drafts('focus')).toHaveLength(1)
  expect(server.requests(`/api/focus/${day}`).filter(([, r]) => r?.method === 'PUT')).toHaveLength(0)

  await act(async () => input(query('#focus'),'Saved automatically'))
  await act(async () => vi.advanceTimersByTime(699))
  expect(server.requests(`/api/focus/${day}`).filter(([, r]) => r?.method === 'PUT')).toHaveLength(0)
  await act(async () => vi.advanceTimersByTime(1))
  expect(server.requests(`/api/focus/${day}`).filter(([, r]) => r?.method === 'PUT')).toHaveLength(1)

  // New typing while save #1 is in flight is preserved and saved with base_version: 1
  await act(async () => input(query('#focus'),'New text while saving'))
  await act(async () => pendingSaves.shift()!(json(focus('Saved automatically',1))))
  expect(query<HTMLTextAreaElement>('#focus').value).toBe('New text while saving')
  await act(async () => vi.advanceTimersByTime(700))
  const putRequests = server.requests(`/api/focus/${day}`).filter(([, request]) => request?.method === 'PUT')
  expect(putRequests).toHaveLength(2)
  expect(JSON.parse(putRequests.at(-1)![1]?.body as string)).toEqual({content:'New text while saving',base_version:1})
  await act(async () => pendingSaves.shift()!(json(focus('New text while saving',2))))
  expect(drafts('focus')).toHaveLength(0)
  expect(query<HTMLTextAreaElement>('#focus').value).toBe('New text while saving')
})

it('does not replace the visible day’s focus when a previous day’s save finishes late', async () => {
  let completeSave: ((response: Response) => void) | undefined
  serve({route:(url,request) => {
    if (url.pathname === `/api/focus/${day}` && request.method === 'PUT') return new Promise(resolve => {completeSave = resolve})
    if (url.pathname === `/api/focus/${nextDay}`) return json({content:'Next day focus',version:1,date:nextDay})
  }})
  await act(async () => root.render(<App/>))
  await act(async () => input(query('#focus'),'Yesterday’s draft'))
  await swipeDate(1)
  expect(completeSave).toBeTypeOf('function')
  expect(query<HTMLTextAreaElement>('#focus').value).toBe('Next day focus')
  await act(async () => completeSave!(json({content:'Yesterday’s draft',version:1,date:day})))
  expect(query<HTMLTextAreaElement>('#focus').value).toBe('Next day focus')
  expect(drafts('focus')).toHaveLength(0)
})

it('keeps a detail draft when auto-save or manual writes fail and clears it after a successful save', async () => {
  const parent = {...entry('parent','Parent'),children:[entry('child','Child')]}
  let allowSave = false
  serve({initialEntries:[parent],route:(url,request) => {
    if (request.method !== 'PATCH') return
    if (url.pathname === '/api/entries/child') return json({error:'Weak connection'},503)
    if (url.pathname === '/api/entries/parent') {
      const change = JSON.parse(request.body as string)
      return allowSave && change.title
        ? json({...parent,title:change.title,content_md:change.content_md,version:2})
        : json({error:'Save unavailable'},503)
    }
  }})
  await act(async () => root.render(<App/>))
  await click('Parent')
  await act(async () => input(query('.body-editor'),'My local draft'))
  const beforeUnload = new Event('beforeunload',{cancelable:true})
  await act(async () => window.dispatchEvent(beforeUnload))
  expect(beforeUnload.defaultPrevented).toBe(true)
  await click('Close')
  expect(query('.modal')).not.toBeNull()
  expect(query('.modal [role=alert]').textContent).toContain('Unable to save entry')
  await click('Complete sub-entry')
  expect(query('.modal [role=alert]').textContent).toContain('Unable to update sub-entry')
  await click('Save')
  expect(query('.modal [role=alert]').textContent).toContain('Unable to save entry')
  await click('Close')
  expect(container.querySelector('.modal')).toBeNull()
  await click('Parent')
  expect(query<HTMLTextAreaElement>('.body-editor').value).toBe('My local draft')
  allowSave = true
  await click('Save')
  expect(drafts('entry')).toHaveLength(0)
  expect(query<HTMLTextAreaElement>('.body-editor').value).toBe('My local draft')
  expect(button('Saved')).toBeTruthy()
})

it('keeps the latest delete toast when the previous timer or Undo response completes', async () => {
  vi.useFakeTimers()
  const initialEntries = [entry('first','First'),entry('second','Second')]
  let undo: ((response: Response) => void) | undefined
  const server = serve({initialEntries,route:(url,request) => {
    if (request.method === 'DELETE') return json({})
    if (request.method === 'PATCH' && url.pathname === '/api/entries/first') return new Promise(resolve => {undo = resolve})
    if (request.method === 'PATCH' && url.pathname === '/api/entries/second') return json({})
  }})
  await act(async () => root.render(<App/>))
  await click('First')
  await click('Delete')
  await click('Undo')
  await act(async () => vi.advanceTimersByTime(2000))
  await click('Second')
  await click('Delete')
  await act(async () => undo!(json({})))
  await act(async () => vi.advanceTimersByTime(3500))
  expect(query('.toast')).not.toBeNull()
  await click('Undo')
  expect(server.requests('/api/entries/second').at(-1)?.[1]?.method).toBe('PATCH')
  expect(query('.toast')).toBeNull()
})

const android = vi.hoisted(() => ({
  platform: vi.fn(() => 'web'),
  isNative: vi.fn(() => false),
  listen: vi.fn(async (_name: string, _callback: () => void) => ({remove: vi.fn()})),
  minimize: vi.fn(),
}))
vi.mock('@capacitor/core', () => ({
  Capacitor: { getPlatform: android.platform, isNativePlatform: android.isNative },
  registerPlugin: vi.fn(() => ({})),
}))
vi.mock('@capacitor/app', () => ({App:{addListener:android.listen,minimizeApp:android.minimize}}))

it('handles Android back one layer at a time before minimizing', async () => {
  android.platform.mockReturnValueOnce('android')
  serve()
  await act(async () => root.render(<App/>))
  const back = () => act(async () => android.listen.mock.calls[0][1]())
  await click('Habits')
  expect(query('.topbar')).toBeNull()
  expect(query('.rail')).toBeNull()
  expect(query('.hl-title').textContent).toBe('December 11')
  await back()
  expect(shownDate()).toBe('December 11')
  await click('New entry')
  await back()
  expect(query('.modal')).toBeNull()
  expect(android.minimize).not.toHaveBeenCalled()
  await back()
  expect(android.minimize).toHaveBeenCalledTimes(1)
})

it('selects dates from the mini calendar and keeps the selected day across scopes', async () => {
  serve()
  await act(async () => root.render(<App/>))
  await click('2026-12-24')
  expect(shownDate()).toBe('December 24')
  await click('Week')
  expect(container.querySelector('.mini')).toBeNull()
  await click('Day')
  expect(query('.mini [aria-pressed=true]').getAttribute('aria-label')).toBe('2026-12-24')
})

function swipePointer(target: HTMLElement, type: string, dx: number, time: number, dy = 0) {
  const event = new PointerEvent(type, {
    pointerId:1, clientX:200 + dx, clientY:100 + dy, isPrimary:true, bubbles:true, pointerType:'touch', button:0,
  })
  Object.defineProperty(event,'timeStamp',{value:time})
  target.dispatchEvent(event)
}

it.each(['Day','Week','Month','Year'])('turns %s with repeated short flicks and a slow reverse swipe', async scope => {
  serve()
  await act(async () => root.render(<App/>))
  await click(scope)
  const initial = shownDate()
  const swipe = (dx:number, duration:number) => act(async () => {
    const target = query('.date-nav h1')
    swipePointer(target,'pointerdown',0,0)
    swipePointer(target,'pointermove',dx, duration - 5)
    expect(query('[data-timeline]').style.transform).toBe(`translateX(${dx}px)`)
    swipePointer(target,'pointerup',dx,duration)
  })
  await swipe(-32,80)
  const next = shownDate()
  expect(next).not.toBe(initial)
  await swipe(-32,80)
  expect(shownDate()).not.toBe(next)
  await swipe(96,600)
  expect(shownDate()).toBe(next)
  await swipe(96,600)
  expect(shownDate()).toBe(initial)
})

it('rebounds below threshold and keeps a vertical lock through later horizontal movement', async () => {
  serve()
  await act(async () => root.render(<App/>))
  const main = query('[data-timeline]')
  const animate = vi.fn(() => ({cancel: vi.fn()}))
  Object.defineProperty(main,'animate',{value:animate})
  await act(async () => {
    swipePointer(main,'pointerdown',0,0)
    swipePointer(main,'pointermove',-60,250)
    swipePointer(main,'pointerup',-60,300)
    expect(animate).toHaveBeenCalledWith([{transform:'translateX(-60px)',opacity:expect.any(String)},{transform:'translateX(0px)',opacity:1}],expect.anything())
    expect(main.style.transform).toBe('')
    swipePointer(main,'pointerdown',0,400)
    swipePointer(main,'pointermove',11,420,10)
    swipePointer(main,'pointerup',150,480,12)
  })
  expect(shownDate()).toBe('December 11')
})

it('leaves row menus, editing and horizontal scrollers in control', async () => {
  serve({initialEntries:[entry('one','Task')]})
  await act(async () => root.render(<App/>))
  const scroller = query('.date-nav')
  scroller.style.overflowX = 'auto'
  Object.defineProperty(scroller,'scrollWidth',{value:500})
  for (const selector of ['.entry-row','.swipe-actions','#focus','.date-nav h1']) {
    const target = query(selector)
    await act(async () => {
      swipePointer(target,'pointerdown',0,0)
      swipePointer(target,'pointermove',-110,60)
      expect(query('[data-timeline]').style.transform).toBe('')
      swipePointer(target,'pointerup',-120,75)
    })
    expect(shownDate()).toBe('December 11')
  }
  expect(query('.swipe-viewport').dataset.swipeSide).toBe('right')
})

it('drops stale mouse swipes on hover, failed capture, cancellation and capture loss', async () => {
  serve()
  await act(async () => root.render(<App/>))
  const main = query('[data-timeline]')
  const capture = vi.fn()
  Object.defineProperty(main,'setPointerCapture',{value:capture})
  const mouse = (type:string, x:number, buttons:number, target:HTMLElement = main) =>
    target.dispatchEvent(new PointerEvent(type,{
      pointerId:1, pointerType:'mouse', isPrimary:true, button:0, buttons, clientX:x, bubbles:true,
    }))
  const expectReset = () => {
    expect(main.style.transform).toBe('')
    expect(main.style.opacity).toBe('')
    expect(main.style.willChange).toBe('')
  }
  await act(async () => {
    mouse('pointerdown',200,1)
    mouse('pointermove',195,1)
    mouse('pointerup',100,0,document.body)
    mouse('pointermove',80,0)
    mouse('pointermove',60,1)
    expect(capture).not.toHaveBeenCalled()
    expectReset()

    capture.mockImplementationOnce(() => { throw new DOMException('Inactive pointer','NotFoundError') })
    mouse('pointerdown',200,1)
    mouse('pointermove',120,1)
    mouse('pointermove',100,1)
    expect(capture).toHaveBeenCalledTimes(1)
    expectReset()

    for (const type of ['pointercancel','lostpointercapture']) {
      mouse('pointerdown',200,1)
      mouse('pointermove',140,1)
      expect(main.style.transform).toBe('translateX(-60px)')
      mouse(type,140,0)
      mouse('pointermove',100,1)
      expectReset()
      mouse('pointerup',60,0)
    }
  })
  expect(shownDate()).toBe('December 11')
  await act(async () => {
    mouse('pointerdown',200,1)
    mouse('pointermove',100,1)
    mouse('pointerup',80,0)
  })
  expect(shownDate()).toBe('December 12')
})

it('reorders tasks inside Today with indicator line, optimistic updates, no-op drop and rollback on error', async () => {
  vi.useFakeTimers()
  let list: Entry[] = [
    { ...entry('first', 'First'), sort_order: 0, version: 1 },
    { ...entry('second', 'Second'), sort_order: 1, version: 1 },
    { ...entry('third', 'Third'), sort_order: 2, version: 1 },
    { ...entry('done', 'Done'), status: 'completed', sort_order: 3, version: 1 },
  ]
  let pendingMove: ((response: Response) => void) | undefined
  let failNextMove = false
  const moveBodies: { id: string; body: Record<string, unknown> }[] = []
  serve({
    route: (url, request) => {
      if (url.pathname === '/api/entries') return json(list)
      if (url.pathname.endsWith('/move') && request.method === 'POST') {
        const id = url.pathname.split('/')[3]
        const body = JSON.parse(String(request.body)) as Record<string, unknown>
        moveBodies.push({ id, body })
        if (failNextMove) {
          failNextMove = false
          return json({ error: 'Entry changed before it was moved' }, 409)
        }
        const active = list.filter(item => item.status !== 'completed')
        const doneItems = list.filter(item => item.status === 'completed')
        const moving = active.find(item => item.id === id)!
        const rest = active.filter(item => item.id !== id)
        const idx = Number(body.target_index)
        const nextActive = [...rest.slice(0, idx), { ...moving, version: moving.version + 1 }, ...rest.slice(idx)]
          .map((item, index) => ({ ...item, sort_order: index }))
        list = [...nextActive, ...doneItems]
        return new Promise(resolve => { pendingMove = resolve })
      }
    },
  })

  await act(async () => root.render(<App />))
  const dayZone = query('.day-entries.drop-zone')
  const stubRowRects = () => {
    const rows = container.querySelectorAll<HTMLElement>('.entry-list > .entry-container > .swipe-viewport > .entry-row')
    rows.forEach((row, index) => {
      const top = 100 + index * 50
      Object.defineProperty(row, 'getBoundingClientRect', {
        configurable: true,
        value: () => ({ left: 0, right: 300, top, bottom: top + 50, width: 300, height: 50, x: 0, y: top, toJSON: () => ({}) }),
      })
    })
  }
  const activeTitles = () => Array.from(container.querySelectorAll('.entry-list > .entry-container .entry-text span')).map(el => el.textContent)
  const hitTest = Object.getOwnPropertyDescriptor(document, 'elementFromPoint')
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => dayZone })
  const send = (target: EventTarget, type: string, y: number) => target.dispatchEvent(
    new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, isPrimary: true, button: 0, clientX: 80, clientY: y, pointerType: 'touch' }),
  )

  try {
    expect(activeTitles()).toEqual(['First', 'Second', 'Third'])

    // 1. Drag bottom (Third) to top (above First midline 125)
    stubRowRects()
    const thirdRow = container.querySelector<HTMLElement>('[data-entry-id="third"] .gesture-row')!
    act(() => { send(thirdRow, 'pointerdown', 220); vi.advanceTimersByTime(240) })
    act(() => { send(document, 'pointermove', 110) })
    expect(query('.drop-indicator').dataset.dropIndex).toBe('0')
    expect(dayZone.classList.contains('drop-hover')).toBe(false)
    await act(async () => { send(document, 'pointerup', 110) })
    // Optimistically reordered BEFORE server resolves
    expect(activeTitles()).toEqual(['Third', 'First', 'Second'])
    expect(container.querySelector('.drop-indicator')).toBeNull()
    expect(moveBodies.at(-1)).toEqual({ id: 'third', body: { scope: 'day', scope_key: day, target_index: 0, base_version: 1 } })
    await act(async () => { pendingMove!(json(list[0])) })
    expect(activeTitles()).toEqual(['Third', 'First', 'Second'])

    // 2. Drag middle (First at index 1) to bottom (below Second midline 225)
    stubRowRects()
    const firstRow = container.querySelector<HTMLElement>('[data-entry-id="first"] .gesture-row')!
    act(() => { send(firstRow, 'pointerdown', 170); vi.advanceTimersByTime(240) })
    act(() => { send(document, 'pointermove', 240) })
    expect(query('.drop-indicator').dataset.dropIndex).toBe('3')
    await act(async () => { send(document, 'pointerup', 240) })
    expect(activeTitles()).toEqual(['Third', 'Second', 'First'])
    expect(moveBodies.at(-1)).toEqual({ id: 'first', body: { scope: 'day', scope_key: day, target_index: 2, base_version: 1 } })
    await act(async () => { pendingMove!(json(list[2])) })
    expect(activeTitles()).toEqual(['Third', 'Second', 'First'])

    // 3. Drag back to original position -> no indicator, no request, no error
    stubRowRects()
    const beforeCount = moveBodies.length
    const secondRow = container.querySelector<HTMLElement>('[data-entry-id="second"] .gesture-row')!
    act(() => { send(secondRow, 'pointerdown', 170); vi.advanceTimersByTime(240) })
    act(() => { send(document, 'pointermove', 165) })
    expect(container.querySelector('.drop-indicator')).toBeNull()
    await act(async () => { send(document, 'pointerup', 165) })
    expect(moveBodies).toHaveLength(beforeCount)
    expect(container.querySelector('[role=alert]')).toBeNull()
    expect(activeTitles()).toEqual(['Third', 'Second', 'First'])

    // 4. Server 409 rolls back optimistic order and shows alert
    stubRowRects()
    failNextMove = true
    const bottomRow = container.querySelector<HTMLElement>('[data-entry-id="first"] .gesture-row')!
    act(() => { send(bottomRow, 'pointerdown', 220); vi.advanceTimersByTime(240) })
    act(() => { send(document, 'pointermove', 110) })
    await act(async () => { send(document, 'pointerup', 110) })
    expect(activeTitles()).toEqual(['Third', 'Second', 'First'])
    expect(query('[role=alert]').textContent).toContain('Entry changed before it was moved')
  } finally {
    if (hitTest) Object.defineProperty(document, 'elementFromPoint', hitTest)
    else Reflect.deleteProperty(document, 'elementFromPoint')
  }
})

it('preserves cross-day drag and drop in Week view', async () => {
  vi.useFakeTimers()
  const day1Entry = { ...entry('a', 'Alpha'), scope_key: day, sort_order: 0, version: 2 }
  const day2Entry = { ...entry('b', 'Beta'), scope_key: nextDay, sort_order: 0, version: 1 }
  let list: Entry[] = [day1Entry, day2Entry]
  const moves: { id: string; body: Record<string, unknown> }[] = []
  serve({
    route: (url, request) => {
      if (url.pathname === '/api/entries') return json(list)
      if (url.pathname.endsWith('/move') && request.method === 'POST') {
        const id = url.pathname.split('/')[3]
        const body = JSON.parse(String(request.body)) as Record<string, unknown>
        moves.push({ id, body })
        list = list.map(item => item.id === id ? { ...item, scope: body.scope as Entry['scope'], scope_key: String(body.scope_key), version: item.version + 1 } : item)
        return json(list.find(item => item.id === id))
      }
    },
  })
  await act(async () => root.render(<App />))
  await click('Week')
  const targetZone = container.querySelector<HTMLElement>(`.date-group.drop-zone[data-drop-key="${nextDay}"]`)!
  const targetRow = targetZone.querySelector<HTMLElement>('.entry-list > .entry-container > .swipe-viewport > .entry-row')!
  Object.defineProperty(targetRow, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({ left: 0, right: 300, top: 300, bottom: 350, width: 300, height: 50, x: 0, y: 300, toJSON: () => ({}) }),
  })
  const hitTest = Object.getOwnPropertyDescriptor(document, 'elementFromPoint')
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => targetZone })
  const send = (target: EventTarget, type: string, y: number) => target.dispatchEvent(
    new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, isPrimary: true, button: 0, clientX: 80, clientY: y, pointerType: 'touch' }),
  )
  const rawStyleCss = readFileSync(resolve(process.cwd(), 'src/style.css'), 'utf8')
  const cssStart = rawStyleCss.indexOf('.swipe-viewport .gesture-row {')
  const cssEnd = rawStyleCss.indexOf('.bottom-nav,', cssStart)
  expect(cssStart).toBeGreaterThan(-1)
  expect(cssEnd).toBeGreaterThan(cssStart)
  const styleEl = document.createElement('style')
  styleEl.textContent = rawStyleCss
    .slice(cssStart, cssEnd)
    .replaceAll('var(--page)', '#101110')
    .replaceAll('var(--line)', '#2c2d29')
  document.head.append(styleEl)
  try {
    const sourceRow = container.querySelector<HTMLElement>('[data-entry-id="a"] .gesture-row')!
    const targetSwipeActions = targetZone.querySelector<HTMLElement>('.swipe-actions-right')!
    // Before drag: row uses opaque --page background (#101110) to mask swipe actions
    expect(getComputedStyle(targetRow).backgroundColor).toBe('rgb(16, 17, 16)')

    act(() => { send(sourceRow, 'pointerdown', 120); vi.advanceTimersByTime(240) })
    act(() => { send(document, 'pointermove', 340) })
    expect(targetZone.classList.contains('drop-hover')).toBe(true)
    expect(targetZone.querySelector<HTMLElement>('.drop-indicator')?.dataset.dropIndex).toBe('1')
    // While hovered as drop target: inner rows become transparent and swipe actions stay hidden
    expect(['transparent', 'rgba(0, 0, 0, 0)']).toContain(getComputedStyle(targetRow).backgroundColor)
    expect(getComputedStyle(targetSwipeActions).visibility).toBe('hidden')

    await act(async () => { send(document, 'pointerup', 340) })
    expect(targetZone.classList.contains('drop-hover')).toBe(false)
    // After drag: opaque row background is restored and horizontal swipe still opens normally
    expect(getComputedStyle(targetRow).backgroundColor).toBe('rgb(16, 17, 16)')
    await act(async () => {
      swipePointer(targetRow, 'pointerdown', 0, 0)
      swipePointer(document as unknown as HTMLElement, 'pointermove', -80, 30)
      swipePointer(document as unknown as HTMLElement, 'pointerup', -80, 40)
    })
    expect(targetRow.parentElement!.dataset.swipeOpen).toBe('right')
    expect(getComputedStyle(targetSwipeActions).visibility).toBe('visible')
    expect(moves).toEqual([{ id: 'a', body: { scope: 'day', scope_key: nextDay, target_index: 1, base_version: 2 } }])
    expect(targetZone.querySelectorAll('.entry-list > .entry-container')).toHaveLength(2)
  } finally {
    styleEl.remove()
    if (hitTest) Object.defineProperty(document, 'elementFromPoint', hitTest)
    else Reflect.deleteProperty(document, 'elementFromPoint')
  }
})

it('supports 2-level drag nesting, child reordering, promoting to top-level and blocks 3rd-level nesting', async () => {
  vi.useFakeTimers()
  let list: Entry[] = [
    { ...entry('parentA', 'Parent A'), sort_order: 0, version: 1, children: [] },
    { ...entry('parentB', 'Parent B'), sort_order: 1, version: 1, children: [] },
    { ...entry('loose', 'Loose'), sort_order: 2, version: 1, children: [] },
  ]
  const moves: { id: string; body: Record<string, unknown> }[] = []
  const applyServerMove = (id: string, body: Record<string, unknown>) => {
    const hasParent = Object.prototype.hasOwnProperty.call(body, 'parent_id')
    const targetParentId = hasParent ? (body.parent_id as string | null) : null
    const targetIndex = typeof body.target_index === 'number' ? body.target_index : undefined
    let moving: Entry | undefined
    list = list.filter(item => {
      if (item.id === id) { moving = item; return false }
      return true
    }).map(item => {
      const found = item.children?.find(c => c.id === id)
      if (!found) return item
      moving = found
      return { ...item, children: (item.children ?? []).filter(c => c.id !== id).map((c, idx) => ({ ...c, sort_order: idx })) }
    })
    const updated: Entry = { ...moving!, parent_id: targetParentId, version: moving!.version + 1, children: targetParentId ? undefined : [] }
    if (targetParentId) {
      list = list.map(item => {
        if (item.id !== targetParentId) return item
        const kids = item.children ?? []
        const idx = targetIndex !== undefined ? Math.min(targetIndex, kids.length) : kids.length
        return { ...item, children: [...kids.slice(0, idx), updated, ...kids.slice(idx)].map((c, i) => ({ ...c, sort_order: i })) }
      })
    } else {
      const idx = targetIndex !== undefined ? Math.min(targetIndex, list.length) : list.length
      list = [...list.slice(0, idx), updated, ...list.slice(idx)].map((item, i) => ({ ...item, sort_order: i }))
    }
    return updated
  }
  serve({
    route: (url, request) => {
      if (url.pathname === '/api/entries') return json(list)
      if (url.pathname === '/api/badges') return json({ day: list.length, week: 0, month: 0, year: 0 })
      if (url.pathname.endsWith('/move') && request.method === 'POST') {
        const id = url.pathname.split('/')[3]
        const body = JSON.parse(String(request.body)) as Record<string, unknown>
        moves.push({ id, body })
        return json(applyServerMove(id, body))
      }
    },
  })

  await act(async () => root.render(<App />))
  const dayZone = query('.day-entries.drop-zone')
  const hitTest = Object.getOwnPropertyDescriptor(document, 'elementFromPoint')
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => dayZone })
  const send = (target: EventTarget, type: string, y: number) => target.dispatchEvent(
    new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, isPrimary: true, button: 0, clientX: 80, clientY: y, pointerType: 'touch' }),
  )
  const stubRect = (el: HTMLElement, top: number, height: number) => Object.defineProperty(el, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({ left: 0, right: 300, top, bottom: top + height, width: 300, height, x: 0, y: top, toJSON: () => ({}) }),
  })
  const stubLayout = () => {
    let y = 100
    container.querySelectorAll<HTMLElement>('.entry-list > .entry-container').forEach(box => {
      const row = box.querySelector<HTMLElement>(':scope > .swipe-viewport > .entry-row')!
      stubRect(row, y, 50)
      y += 50
      box.querySelectorAll<HTMLElement>(':scope > .sub-entries > .swipe-viewport > .sub-entry-row').forEach(sub => {
        stubRect(sub, y, 40)
        y += 40
      })
    })
  }
  const topTitles = () => Array.from(container.querySelectorAll('.entry-list > .entry-container > .swipe-viewport .entry-text span')).map(el => el.textContent)
  const subTitles = (parentId: string) => Array.from(container.querySelectorAll(`[data-sub-list="${parentId}"] .sub-entry-row .entry-text span`)).map(el => el.textContent)
  const dayBadge = () => query('.bottom-nav button.active span').textContent

  try {
    expect(topTitles()).toEqual(['Parent A', 'Parent B', 'Loose'])
    expect(dayBadge()).toBe('3')

    // 1. Drag Loose onto middle 40% of Parent A (100..150 -> center 125) -> nest box + auto-expand + badge 3->2
    stubLayout()
    const looseRow = container.querySelector<HTMLElement>('[data-entry-id="loose"] .gesture-row')!
    act(() => { send(looseRow, 'pointerdown', 220); vi.advanceTimersByTime(240) })
    act(() => { send(document, 'pointermove', 125) })
    expect(container.querySelector('[data-entry-id="parentA"]')?.getAttribute('data-nest-target')).toBe('true')
    expect(container.querySelector('.drop-indicator')).toBeNull()
    await act(async () => { send(document, 'pointerup', 125) })
    expect(topTitles()).toEqual(['Parent A', 'Parent B'])
    expect(subTitles('parentA')).toEqual(['Loose'])
    expect(dayBadge()).toBe('2')
    expect(moves.at(-1)).toEqual({ id: 'loose', body: { scope: 'day', scope_key: day, parent_id: 'parentA', base_version: 1 } })

    // 2. Forbid 3rd-level nesting: Parent A (has child) dragged over Parent B center -> NO nest box, only 50/50 line
    stubLayout() // ParentA 100..150, Loose 150..190, ParentB 190..240
    const parentARow = container.querySelector<HTMLElement>('[data-entry-id="parentA"] .gesture-row')!
    act(() => { send(parentARow, 'pointerdown', 120); vi.advanceTimersByTime(240) })
    act(() => { send(document, 'pointermove', 215) })
    expect(container.querySelector('[data-nest-target="true"]')).toBeNull()
    expect(query('.drop-indicator').dataset.dropIndex).toBe('2')
    act(() => { document.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 1 })) })

    // Also add Child 2 under Parent A so we can test sub-entry reorder + cannot nest into sub-entry
    list = list.map(item => item.id === 'parentA'
      ? { ...item, children: [...(item.children ?? []), { ...entry('child2', 'Child 2'), parent_id: 'parentA', sort_order: 1, version: 1 }] }
      : item)
    await act(async () => window.dispatchEvent(new Event('focus')))
    expect(subTitles('parentA')).toEqual(['Loose', 'Child 2'])

    // Drag Parent B (childless) over sub-entry Loose center -> NO nest box, only indented sub-list line
    stubLayout() // ParentA 100..150, Loose 150..190, Child2 190..230, ParentB 230..280
    const parentBRow = container.querySelector<HTMLElement>('[data-entry-id="parentB"] .gesture-row')!
    act(() => { send(parentBRow, 'pointerdown', 250); vi.advanceTimersByTime(240) })
    act(() => { send(document, 'pointermove', 170) })
    expect(container.querySelector('[data-nest-target="true"]')).toBeNull()
    expect(query('.sub-drop-indicator').dataset.dropParent).toBe('parentA')
    act(() => { document.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 1 })) })

    // 3. Reorder sub-entries inside Parent A: drag Child 2 above Loose midline (170)
    stubLayout()
    const child2Row = container.querySelector<HTMLElement>('.sub-entry-row[data-entry-id="child2"]')!
    act(() => { send(child2Row, 'pointerdown', 210); vi.advanceTimersByTime(240) })
    act(() => { send(document, 'pointermove', 160) })
    expect(query('.sub-drop-indicator').dataset.dropParent).toBe('parentA')
    expect(query('.sub-drop-indicator').dataset.dropIndex).toBe('0')
    await act(async () => { send(document, 'pointerup', 160) })
    expect(subTitles('parentA')).toEqual(['Child 2', 'Loose'])
    expect(moves.at(-1)).toEqual({ id: 'child2', body: { scope: 'day', scope_key: day, parent_id: 'parentA', target_index: 0, base_version: 1 } })

    // 4. Promote sub-entry Child 2 out to top-level below Parent B (bottom 30% of ParentB 230..280 -> y=270)
    stubLayout()
    const movedChild2Row = container.querySelector<HTMLElement>('.sub-entry-row[data-entry-id="child2"]')!
    act(() => { send(movedChild2Row, 'pointerdown', 170); vi.advanceTimersByTime(240) })
    act(() => { send(document, 'pointermove', 270) })
    expect(container.querySelector('.sub-drop-indicator')).toBeNull()
    expect(query('.drop-indicator').dataset.dropIndex).toBe('2')
    await act(async () => { send(document, 'pointerup', 270) })
    expect(topTitles()).toEqual(['Parent A', 'Parent B', 'Child 2'])
    expect(subTitles('parentA')).toEqual(['Loose'])
    expect(dayBadge()).toBe('3')
    expect(moves.at(-1)).toEqual({ id: 'child2', body: { scope: 'day', scope_key: day, parent_id: null, target_index: 2, base_version: 2 } })

    // 5. Reparent sub-entry Loose from Parent A into Parent B middle 40% (190..240 -> center 215)
    stubLayout()
    const looseSubRow = container.querySelector<HTMLElement>('.sub-entry-row[data-entry-id="loose"]')!
    act(() => { send(looseSubRow, 'pointerdown', 170); vi.advanceTimersByTime(240) })
    act(() => { send(document, 'pointermove', 215) })
    expect(container.querySelector('[data-entry-id="parentB"]')?.getAttribute('data-nest-target')).toBe('true')
    await act(async () => { send(document, 'pointerup', 215) })
    expect(subTitles('parentA')).toEqual([])
    expect(subTitles('parentB')).toEqual(['Loose'])
    expect(moves.at(-1)).toEqual({ id: 'loose', body: { scope: 'day', scope_key: day, parent_id: 'parentB', base_version: 2 } })
  } finally {
    if (hitTest) Object.defineProperty(document, 'elementFromPoint', hitTest)
    else Reflect.deleteProperty(document, 'elementFromPoint')
  }
})

it('appends cross-pool moves without targetIndex to the end, matching server ordering', () => {
  const dayEntry = { ...entry('d1', 'Day Task'), scope: 'day' as const, scope_key: day, sort_order: 0 }
  const week1 = { ...entry('w1', 'Week 1'), scope: 'week' as const, scope_key: '2026-W50', sort_order: 0 }
  const week2 = { ...entry('w2', 'Week 2'), scope: 'week' as const, scope_key: '2026-W50', sort_order: 1 }
  const next = applyOptimisticEntryMove([dayEntry, week1, week2], dayEntry, { scope: 'week', key: '2026-W50', parentId: null })
  const weekItems = next.filter(item => item.scope === 'week')
  expect(weekItems.map(item => [item.id, item.sort_order])).toEqual([['w1', 0], ['w2', 1], ['d1', 2]])
})

it('rolls back concurrent rapid drags cleanly to server baseline and badges when both fail offline', async () => {
  vi.useFakeTimers()
  const initial: Entry[] = [
    { ...entry('a', 'A'), sort_order: 0, version: 1, children: [] },
    { ...entry('b', 'B'), sort_order: 1, version: 1, children: [] },
    { ...entry('c', 'C'), sort_order: 2, version: 1, children: [] },
  ]
  const rejectors: ((err: Error) => void)[] = []
  serve({
    route: (url, request) => {
      if (url.pathname === '/api/entries') return json(initial)
      if (url.pathname === '/api/badges') return json({ day: 3, week: 0, month: 0, year: 0 })
      if (url.pathname.endsWith('/move') && request.method === 'POST') {
        return new Promise((_resolve, reject) => { rejectors.push(reject) })
      }
    },
  })
  await act(async () => root.render(<App />))
  const dayZone = query('.day-entries.drop-zone')
  const hitTest = Object.getOwnPropertyDescriptor(document, 'elementFromPoint')
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => dayZone })
  const send = (target: EventTarget, type: string, y: number) => target.dispatchEvent(
    new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, isPrimary: true, button: 0, clientX: 80, clientY: y, pointerType: 'touch' }),
  )
  const stubLayout = () => {
    let y = 100
    container.querySelectorAll<HTMLElement>('.entry-list > .entry-container').forEach(box => {
      const row = box.querySelector<HTMLElement>(':scope > .swipe-viewport > .entry-row')!
      const top = y
      Object.defineProperty(row, 'getBoundingClientRect', {
        configurable: true,
        value: () => ({ left: 0, right: 300, top, bottom: top + 50, width: 300, height: 50, x: 0, y: top, toJSON: () => ({}) }),
      })
      y += 50
      box.querySelectorAll<HTMLElement>(':scope > .sub-entries > .swipe-viewport > .sub-entry-row').forEach(sub => {
        const subTop = y
        Object.defineProperty(sub, 'getBoundingClientRect', {
          configurable: true,
          value: () => ({ left: 0, right: 300, top: subTop, bottom: subTop + 40, width: 300, height: 40, x: 0, y: subTop, toJSON: () => ({}) }),
        })
        y += 40
      })
    })
  }
  const topTitles = () => Array.from(container.querySelectorAll('.entry-list > .entry-container > .swipe-viewport .entry-text span')).map(el => el.textContent)
  const dayBadge = () => query('.bottom-nav button.active span').textContent

  try {
    // Drag 1: nest C into A (badge 3 -> 2)
    stubLayout()
    const rowC = container.querySelector<HTMLElement>('[data-entry-id="c"] .gesture-row')!
    act(() => { send(rowC, 'pointerdown', 220); vi.advanceTimersByTime(240) })
    act(() => { send(document, 'pointermove', 125) })
    await act(async () => { send(document, 'pointerup', 125) })
    expect(topTitles()).toEqual(['A', 'B'])
    expect(dayBadge()).toBe('2')

    // Drag 2 immediately before Drag 1 settles: move B to top (above A)
    stubLayout() // A 100..150, C 150..190, B 190..240
    const rowB = container.querySelector<HTMLElement>('[data-entry-id="b"] .gesture-row')!
    act(() => { send(rowB, 'pointerdown', 210); vi.advanceTimersByTime(240) })
    act(() => { send(document, 'pointermove', 105) })
    await act(async () => { send(document, 'pointerup', 105) })
    expect(topTitles()).toEqual(['B', 'A'])
    expect(dayBadge()).toBe('2')
    expect(rejectors).toHaveLength(2)

    // Go offline so refresh() cannot bail us out; reject #1 then #2
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    await act(async () => { rejectors[0](new TypeError('offline')) })
    // #1 rolled back (C back at top-level, badge restored to 3), #2 still projected (B at top)
    expect(topTitles()).toEqual(['B', 'A', 'C'])
    expect(dayBadge()).toBe('3')

    await act(async () => { rejectors[1](new TypeError('offline')) })
    // Both failed -> exact original server baseline restored!
    expect(topTitles()).toEqual(['A', 'B', 'C'])
    expect(dayBadge()).toBe('3')
  } finally {
    if (hitTest) Object.defineProperty(document, 'elementFromPoint', hitTest)
    else Reflect.deleteProperty(document, 'elementFromPoint')
  }
})

it('cancels an active drag on Android back instead of minimizing', async () => {
  vi.useFakeTimers()
  android.minimize.mockClear()
  android.platform.mockReturnValueOnce('android')
  const server = serve({ initialEntries: [entry('one', 'One'), entry('two', 'Two')] })
  await act(async () => root.render(<App />))
  const back = () => act(async () => android.listen.mock.calls.findLast(([name]) => name === 'backButton')![1]())
  const dayZone = query('.day-entries.drop-zone')
  const hitTest = Object.getOwnPropertyDescriptor(document, 'elementFromPoint')
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => dayZone })
  try {
    const row = container.querySelector<HTMLElement>('[data-entry-id="one"] .gesture-row')!
    act(() => {
      row.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerId: 1, isPrimary: true, button: 0, clientX: 80, clientY: 120, pointerType: 'touch' }))
      vi.advanceTimersByTime(240)
    })
    expect(container.querySelector('[data-drag-source]')).not.toBeNull()
    expect(document.body.style.overflow).toBe('hidden')
    await back()
    expect(container.querySelector('[data-drag-source]')).toBeNull()
    expect(document.body.style.overflow).toBe('')
    expect(android.minimize).not.toHaveBeenCalled()
    expect(server.requests('/api/entries/one/move')).toHaveLength(0)
  } finally {
    if (hitTest) Object.defineProperty(document, 'elementFromPoint', hitTest)
    else Reflect.deleteProperty(document, 'elementFromPoint')
  }
})

async function swipeMigrate(entryId: string) {
  const row = query<HTMLElement>(`[data-entry-id="${entryId}"] .gesture-row`)
  await act(async () => {
    swipePointer(row, 'pointerdown', 0, 0)
    swipePointer(document as unknown as HTMLElement, 'pointermove', -80, 30)
    swipePointer(document as unknown as HTMLElement, 'pointerup', -80, 40)
  })
  const migrateBtn = query<HTMLButtonElement>(`[data-entry-id="${entryId}"] .swipe-actions-right .action-migrate`)
  await act(async () => { migrateBtn.click() })
}

it('uses the task base date (e.g. 2027) for Move Forward Next day and supports Week/Month/Year drill-down', async () => {
  const futureDay = '2027-06-15'
  const futureEntry: Entry = { ...entry('f1', 'Future Plan'), scope: 'day', scope_key: futureDay }
  const migratedBodies: Record<string, unknown>[] = []
  serve({
    route: (url, request) => {
      if (url.pathname === '/api/entries') return json(url.searchParams.get('scope_key') === '2027-06' ? [futureEntry] : [])
      if (url.pathname === '/api/entries/f1' && (!request.method || request.method === 'GET')) return json(futureEntry)
      if (url.pathname === '/api/entries/f1/migrate' && request.method === 'POST') {
        migratedBodies.push(JSON.parse(String(request.body)))
        return json({ ...futureEntry, id: 'f2', scope_key: '2027-06-16' }, 201)
      }
    },
  })
  await act(async () => root.render(<App />))
  // Navigate to Year 2027 -> June (Month view) where 2027-06-15 task lives while real today stays 2026-12-11
  await click('Year')
  await swipeDate(1)
  await click('June')
  await swipeMigrate('f1')

  // Real today is 2026-12-11, task base date is 2027-06-15 -> Next day must target 2027-06-16
  const quickButtons = container.querySelectorAll<HTMLButtonElement>('.migrate-quick-btn')
  expect(quickButtons[0].dataset.targetKey).toBe(day)
  expect(quickButtons[1].dataset.targetKey).toBe('2027-06-16')

  // Verify Week tab defaults to 2027-W24 and has ALL WEEK + 7 days
  expect(query('.migrate-pool-btn').dataset.targetKey).toBe('2027-W24')
  expect(container.querySelectorAll('.migrate-panel .migrate-item')).toHaveLength(7)

  const modalTab = (label: string) => Array.from(container.querySelectorAll<HTMLButtonElement>('.migrate-tabs button')).find(el => el.textContent === label)!

  // Switch to Month tab -> defaults to 2027-06 with ALL MONTH + 30 days
  await act(async () => { modalTab('Month').click() })
  expect(query('.migrate-pool-btn').dataset.targetKey).toBe('2027-06')
  expect(container.querySelectorAll('.migrate-panel .migrate-item')).toHaveLength(30)

  // Switch to Year tab -> defaults to 2027, lists 12 months, and supports drilling into a month and returning
  await act(async () => { modalTab('Year').click() })
  expect(query('.migrate-pool-btn').dataset.targetKey).toBe('2027')
  expect(container.querySelectorAll('.migrate-year-month-row')).toHaveLength(12)
  await click('Choose day in January 2027')
  expect(query('.migrate-pool-btn').dataset.targetKey).toBe('2027-01')
  expect(container.querySelectorAll('.migrate-panel .migrate-item')).toHaveLength(31)
  await act(async () => { query<HTMLButtonElement>('.migrate-back-btn').click() })
  expect(query('.migrate-pool-btn').dataset.targetKey).toBe('2027')

  // Click Next day -> submits 2027-06-16 without reassign
  await act(async () => { quickButtons[1].click() })
  expect(migratedBodies).toEqual([{ scope: 'day', scope_key: '2027-06-16' }])
})

it('shows reassign confirmation modal when re-moving from MOVED FORWARD and submits reassign: true only after confirm', async () => {
  const movedOpen: Entry = {
    ...entry('m1', 'Moved Open'),
    status: 'scheduled',
    forwarded_to: { id: 't1', scope: 'day', scope_key: '2026-12-15', status: 'open' },
  }
  const movedDone: Entry = {
    ...entry('m2', 'Moved Done'),
    status: 'scheduled',
    forwarded_to: { id: 't2', scope: 'day', scope_key: '2026-12-16', status: 'completed' },
  }
  const calls: { path: string; body: Record<string, unknown> }[] = []
  serve({
    initialEntries: [movedOpen, movedDone],
    route: (url, request) => {
      if (url.pathname.endsWith('/migrate') && request.method === 'POST') {
        calls.push({ path: url.pathname, body: JSON.parse(String(request.body)) })
        return json({ id: 't-new' }, 201)
      }
    },
  })
  await act(async () => root.render(<App />))
  const fold = query<HTMLDetailsElement>('.fold-moved')
  expect(fold.querySelector('summary')?.textContent).toBe('2 MOVED FORWARD')
  fold.open = true

  // 1. Swipe Migrate for movedOpen (forwarded to 2026-12-15) -> Next day is based on current target (2026-12-16) -> Cancel first -> Confirm
  await swipeMigrate('m1')
  expect(container.querySelectorAll<HTMLButtonElement>('.migrate-quick-btn')[1].dataset.targetKey).toBe('2026-12-16')
  await act(async () => { container.querySelectorAll<HTMLButtonElement>('.migrate-quick-btn')[1].click() })
  expect(query('.reassign-modal h2').textContent).toBe('Move to a new date?')
  expect(query('.reassign-copy').textContent).toContain('Dec 15, 2026')
  expect(query('.reassign-copy').textContent).toContain('Dec 16, 2026')
  await click('Cancel')
  expect(calls).toHaveLength(0)

  await act(async () => { container.querySelectorAll<HTMLButtonElement>('.migrate-quick-btn')[1].click() })
  await click('Confirm')
  expect(calls).toEqual([{ path: '/api/entries/m1/migrate', body: { scope: 'day', scope_key: '2026-12-16', reassign: true } }])

  // 2. Swipe Migrate for movedDone (forwarded to 2026-12-16) -> Next day is 2026-12-17 -> confirmation explains original was completed
  await swipeMigrate('m2')
  expect(container.querySelectorAll<HTMLButtonElement>('.migrate-quick-btn')[1].dataset.targetKey).toBe('2026-12-17')
  await act(async () => { container.querySelectorAll<HTMLButtonElement>('.migrate-quick-btn')[1].click() })
  expect(query('.reassign-modal h2').textContent).toBe('Schedule as a new task?')
  expect(query('.reassign-copy').textContent).toContain('already completed')
  await click('Confirm')
  expect(calls.at(-1)).toEqual({ path: '/api/entries/m2/migrate', body: { scope: 'day', scope_key: '2026-12-17', reassign: true } })
})

it('uses forwarded_to as baseDate when re-moving an active forwarded entry and falls back to origin when target is deleted', async () => {
  const movedJan1ToJan10: Entry = {
    ...entry('jan-moved', 'Jan 1 -> Jan 10'),
    scope: 'day',
    scope_key: '2026-12-11',
    status: 'scheduled',
    forwarded_to: { id: 't-jan10', scope: 'day', scope_key: '2027-01-10', status: 'open' },
  }
  const movedDeletedTarget: Entry = {
    ...entry('jan-deleted', 'Deleted Target'),
    scope: 'day',
    scope_key: '2026-12-11',
    status: 'scheduled',
    forwarded_to: { id: 't-del', scope: 'day', scope_key: '2027-01-10', status: 'deleted' },
  }
  serve({ initialEntries: [movedJan1ToJan10, movedDeletedTarget] })
  await act(async () => root.render(<App />))
  query<HTMLDetailsElement>('.fold-moved').open = true

  // Active forwarded target 2027-01-10 -> Next day must be 2027-01-11 (not origin + 1)
  await swipeMigrate('jan-moved')
  expect(container.querySelectorAll<HTMLButtonElement>('.migrate-quick-btn')[1].dataset.targetKey).toBe('2027-01-11')
  expect(query('.migrate-pool-btn').dataset.targetKey).toBe('2027-W01')
  await click('Close')

  // Deleted forwarded target -> falls back to origin 2026-12-11 -> Next day is 2026-12-12
  await swipeMigrate('jan-deleted')
  expect(container.querySelectorAll<HTMLButtonElement>('.migrate-quick-btn')[1].dataset.targetKey).toBe('2026-12-12')
})

it('dismisses operational error notices manually or automatically after timeout while keeping 401 notice persistent', async () => {
  vi.useFakeTimers()
  const item = entry('e1', 'Fail Me')
  serve({
    initialEntries: [item],
    route: (url, request) => {
      if (url.pathname === '/api/entries/e1' && request.method === 'PATCH') {
        return json({ error: 'Cannot complete right now' }, 400)
      }
    },
  })
  await act(async () => root.render(<App />))
  await click('Complete task')
  expect(query('.notice').textContent).toContain('Cannot complete right now')
  // Manual dismiss via × button
  await click('Dismiss')
  expect(container.querySelector('.notice')).toBeNull()

  // Trigger again and verify auto-dismiss after 4500ms
  await click('Complete task')
  expect(query('.notice').textContent).toContain('Cannot complete right now')
  await act(async () => { vi.advanceTimersByTime(4499) })
  expect(container.querySelector('.notice')).not.toBeNull()
  await act(async () => { vi.advanceTimersByTime(1) })
  expect(container.querySelector('.notice')).toBeNull()
})

it('prompts before deleting a MOVED FORWARD entry with an active target, cascades soft-delete, and restores both on Undo', async () => {
  const activeMoved: Entry = {
    ...entry('m-active', 'Moved Active'),
    status: 'scheduled',
    forwarded_to: { id: 'target-1', scope: 'day', scope_key: '2026-12-20', status: 'open' },
  }
  const deletedMoved: Entry = {
    ...entry('m-deleted', 'Moved Deleted'),
    status: 'scheduled',
    forwarded_to: { id: 'target-2', scope: 'day', scope_key: '2026-12-21', status: 'deleted' },
  }
  const deleteRequests: string[] = []
  const undoBodies: { path: string; body: Record<string, unknown> }[] = []
  serve({
    initialEntries: [activeMoved, deletedMoved],
    route: (url, request) => {
      if (request.method === 'DELETE') {
        deleteRequests.push(`${url.pathname}${url.search}`)
        return json({ ...activeMoved, deleted_at: 123, cascaded_ids: url.searchParams.get('cascade') === 'true' ? ['target-1'] : [] })
      }
      if (request.method === 'PATCH' && url.pathname.startsWith('/api/entries/')) {
        undoBodies.push({ path: url.pathname, body: JSON.parse(String(request.body)) })
        return json({ ...activeMoved, deleted_at: null })
      }
    },
  })
  await act(async () => root.render(<App />))
  const fold = query<HTMLDetailsElement>('.fold-moved')
  fold.open = true

  // 1. Delete entry with active target from Detail -> shows confirmation modal
  await click('Moved Active')
  await click('Delete')
  expect(query('.delete-cascade-modal h2').textContent).toBe('Delete linked task too?')
  expect(query('.delete-cascade-modal .reassign-copy').textContent).toContain('Dec 20, 2026')
  expect(deleteRequests).toHaveLength(0)

  // Cancelling leaves both intact
  await act(async () => { query<HTMLButtonElement>('.delete-cascade-modal .outlined').click() })
  expect(container.querySelector('.delete-cascade-modal')).toBeNull()
  expect(deleteRequests).toHaveLength(0)

  // Confirming deletes with ?cascade=true and Undo sends restore_ids + expected_deleted_at
  await click('Delete')
  await click('Delete both')
  expect(deleteRequests).toEqual(['/api/entries/m-active?cascade=true'])
  expect(container.querySelector('.modal')).toBeNull()
  expect(query('.toast').textContent).toContain('Entry deleted')
  await click('Undo')
  expect(undoBodies).toEqual([{ path: '/api/entries/m-active', body: { deleted_at: null, restore_ids: ['target-1'], expected_deleted_at: 123 } }])

  // 2. Delete entry whose target is already deleted -> deletes directly without cascade modal
  await click('Moved Deleted')
  await click('Delete')
  expect(container.querySelector('.delete-cascade-modal')).toBeNull()
  expect(deleteRequests.at(-1)).toBe('/api/entries/m-deleted')
})

it('never allows timeline swipe suppression to swallow the first click on a swiped-out entry action button', async () => {
  vi.useFakeTimers()
  serve({ initialEntries: [entry('t1', 'First Tap Action')] })
  await act(async () => root.render(<App />))
  const main = query('[data-timeline]')
  const row = query('.gesture-row')

  // Open left-swipe actions on the row -> only Delete and Migrate (no Archive), snapped to 2-button width (-96px)
  await act(async () => {
    swipePointer(row, 'pointerdown', 0, 0)
    swipePointer(document as unknown as HTMLElement, 'pointermove', -80, 30)
    swipePointer(document as unknown as HTMLElement, 'pointerup', -80, 40)
  })
  expect(query('.swipe-viewport').dataset.swipeOpen).toBe('right')
  expect(row.style.transform).toBe('translateX(-96px)')
  expect(Array.from(container.querySelectorAll('.swipe-actions-right button')).map(el => el.getAttribute('aria-label'))).toEqual(['Delete', 'Migrate'])
  expect(container.querySelector('.swipe-actions-right .action-archive')).toBeNull()

  // Trigger an unmistakable horizontal timeline swipe (dx=-60, dy=0) so useTimelineSwipe enters horizontal tracking and sets suppressClick=true
  await act(async () => {
    swipePointer(main, 'pointerdown', 0, 100, 0)
    swipePointer(main, 'pointermove', -60, 260, 0)
    expect(main.style.transform).toBe('translateX(-60px)')
    swipePointer(main, 'pointerup', -60, 320, 0)
  })

  // Immediately click Migrate action button (detail=1) before the 0ms timer clears suppressClick -> must open Move forward modal on first click!
  const migrateBtn = query<HTMLButtonElement>('.swipe-actions-right .action-migrate')
  await act(async () => {
    migrateBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
  })
  expect(query('.migrate-modal h2').textContent).toBe('Move forward')
})

it('simplifies Detail UI (no formatting toolbar or legacy bottom actions) while keeping Save, immediate TYPE switch, and Delete', async () => {
  vi.useFakeTimers()
  let current: Entry = { ...entry('e1', 'Original Title'), content_md: 'Initial note', version: 1 }
  const patches: Record<string, unknown>[] = []
  serve({
    route: (url, request) => {
      if (url.pathname === '/api/entries') return json([current])
      if (url.pathname === '/api/entries/e1') {
        if (!request.method || request.method === 'GET') return json(current)
        if (request.method === 'PATCH') {
          const body = JSON.parse(String(request.body)) as Record<string, unknown>
          patches.push(body)
          current = {
            ...current,
            ...(body.title !== undefined ? { title: String(body.title) } : {}),
            ...(body.content_md !== undefined ? { content_md: String(body.content_md) } : {}),
            ...(body.type !== undefined ? { type: body.type as Entry['type'] } : {}),
            version: current.version + 1,
          }
          return json(current)
        }
      }
    },
  })

  await act(async () => root.render(<App />))
  await click('Original Title')

  // No formatting toolbar (B / I / • List)
  expect(container.querySelector('.modal .toolbar')).toBeNull()
  const modalButtons = () => Array.from(container.querySelectorAll<HTMLButtonElement>('.modal button')).map(el => el.textContent)
  for (const removed of ['B', 'I', '• List', 'Complete', 'Cancel', 'Migrate', 'Archive']) {
    expect(modalButtons()).not.toContain(removed)
  }

  // Only Delete remains in .detail-actions
  const bottomActions = Array.from(container.querySelectorAll<HTMLButtonElement>('.modal .detail-actions button')).map(el => el.textContent)
  expect(bottomActions).toEqual(['Delete'])

  // Save button is retained and disabled when clean
  expect(button('Save')).toBeTruthy()
  expect(button('Save').disabled).toBe(true)

  // Clicking Save immediately flushes and cancels pending debounce without duplicate PATCH
  await act(async () => {
    input(query<HTMLInputElement>('.detail-title'), 'Saved Title')
    input(query<HTMLTextAreaElement>('.body-editor'), 'Saved note body')
  })
  expect(button('Save').disabled).toBe(false)
  await click('Save')
  expect(patches).toEqual([{ title: 'Saved Title', content_md: 'Saved note body', base_version: 1 }])
  expect(button('Saved')).toBeTruthy()
  expect(button('Saved').disabled).toBe(true)

  // Advancing past debounce and feedback timeout must not trigger a second PATCH and restores Save label
  await act(async () => { vi.advanceTimersByTime(2000) })
  expect(patches).toHaveLength(1)
  expect(button('Save')).toBeTruthy()
  expect(button('Save').disabled).toBe(true)

  // TYPE switching still saves immediately
  await click('Note')
  expect(patches).toHaveLength(2)
  expect(patches[1]).toEqual({ type: 'note' })
  expect(button('Note').classList.contains('active')).toBe(true)
})

it('auto-saves Detail title and note on 600ms debounce and onBlur without clicking Save', async () => {
  vi.useFakeTimers()
  let current: Entry = { ...entry('auto1', 'Auto Title'), content_md: '', version: 1 }
  const patches: Record<string, unknown>[] = []
  serve({
    route: (url, request) => {
      if (url.pathname === '/api/entries') return json([current])
      if (url.pathname === '/api/entries/auto1') {
        if (!request.method || request.method === 'GET') return json(current)
        if (request.method === 'PATCH') {
          const body = JSON.parse(String(request.body)) as Record<string, unknown>
          patches.push(body)
          current = {
            ...current,
            ...(body.title !== undefined ? { title: String(body.title) } : {}),
            ...(body.content_md !== undefined ? { content_md: String(body.content_md) } : {}),
            version: current.version + 1,
          }
          return json(current)
        }
      }
    },
  })

  await act(async () => root.render(<App />))
  await click('Auto Title')

  // 1. Debounce (~600ms) auto-save on Title
  await act(async () => input(query<HTMLInputElement>('.detail-title'), 'Debounced Title'))
  await act(async () => { vi.advanceTimersByTime(599) })
  expect(patches).toHaveLength(0)
  await act(async () => { vi.advanceTimersByTime(1) })
  expect(patches).toEqual([{ title: 'Debounced Title', content_md: '', base_version: 1 }])
  expect(drafts('entry')).toHaveLength(0)

  // 2. onBlur immediately saves Note and cancels debounce
  const editor = query<HTMLTextAreaElement>('.body-editor')
  await act(async () => {
    editor.focus()
    input(editor, 'Blurred note')
  })
  expect(patches).toHaveLength(1)
  await act(async () => { editor.blur() })
  expect(patches).toHaveLength(2)
  expect(patches[1]).toEqual({ title: 'Debounced Title', content_md: 'Blurred note', base_version: 2 })
  await act(async () => { vi.advanceTimersByTime(1000) })
  expect(patches).toHaveLength(2)
})

it('flushes unsaved Detail changes when closing via X, backdrop, Escape, or Android back without clicking Save', async () => {
  vi.useFakeTimers()
  android.minimize.mockClear()
  android.platform.mockReturnValueOnce('android')
  let current: Entry = { ...entry('flush1', 'Initial'), content_md: '', version: 1 }
  const patches: Record<string, unknown>[] = []
  serve({
    route: (url, request) => {
      if (url.pathname === '/api/entries') return json([current])
      if (url.pathname === '/api/entries/flush1') {
        if (!request.method || request.method === 'GET') return json(current)
        if (request.method === 'PATCH') {
          const body = JSON.parse(String(request.body)) as Record<string, unknown>
          patches.push(body)
          current = {
            ...current,
            ...(body.title !== undefined ? { title: String(body.title) } : {}),
            ...(body.content_md !== undefined ? { content_md: String(body.content_md) } : {}),
            version: current.version + 1,
          }
          return json(current)
        }
      }
    },
  })

  await act(async () => root.render(<App />))
  const back = () => act(async () => android.listen.mock.calls.findLast(([name]) => name === 'backButton')![1]())

  // 1. Close via top-right X button
  await click('Initial')
  await act(async () => input(query<HTMLInputElement>('.detail-title'), 'Via Close Button'))
  await click('Close')
  expect(container.querySelector('.modal')).toBeNull()
  expect(patches).toEqual([{ title: 'Via Close Button', content_md: '', base_version: 1 }])
  await act(async () => { vi.advanceTimersByTime(1000) })
  expect(patches).toHaveLength(1)

  // 2. Close via backdrop click
  await click('Via Close Button')
  await act(async () => input(query<HTMLTextAreaElement>('.body-editor'), 'Via Backdrop'))
  await act(async () => { query<HTMLElement>('.modal-overlay').click() })
  expect(container.querySelector('.modal')).toBeNull()
  expect(patches).toHaveLength(2)
  expect(patches[1]).toEqual({ title: 'Via Close Button', content_md: 'Via Backdrop', base_version: 2 })
  await act(async () => { vi.advanceTimersByTime(1000) })
  expect(patches).toHaveLength(2)

  // 3. Close via Escape key
  await click('Via Close Button')
  await act(async () => input(query<HTMLInputElement>('.detail-title'), 'Via Escape'))
  await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true })) })
  expect(container.querySelector('.modal')).toBeNull()
  expect(patches).toHaveLength(3)
  expect(patches[2]).toEqual({ title: 'Via Escape', content_md: 'Via Backdrop', base_version: 3 })
  await act(async () => { vi.advanceTimersByTime(1000) })
  expect(patches).toHaveLength(3)

  // 4. Close via Android hardware back button
  await click('Via Escape')
  await act(async () => input(query<HTMLTextAreaElement>('.body-editor'), 'Via Android Back'))
  await back()
  expect(container.querySelector('.modal')).toBeNull()
  expect(android.minimize).not.toHaveBeenCalled()
  expect(patches).toHaveLength(4)
  expect(patches[3]).toEqual({ title: 'Via Escape', content_md: 'Via Android Back', base_version: 4 })
  await act(async () => { vi.advanceTimersByTime(1000) })
  expect(patches).toHaveLength(4)
})

it('does not send redundant PATCH requests when closing Detail with no changes or reverted text', async () => {
  vi.useFakeTimers()
  const item: Entry = { ...entry('clean1', 'Clean Title'), content_md: 'Clean Note', version: 1 }
  const patches: Record<string, unknown>[] = []
  serve({
    initialEntries: [item],
    route: (url, request) => {
      if (url.pathname === '/api/entries/clean1' && request.method === 'PATCH') {
        patches.push(JSON.parse(String(request.body)))
        return json({ ...item, version: 2 })
      }
    },
  })

  await act(async () => root.render(<App />))

  // Close untouched via X
  await click('Clean Title')
  await click('Close')
  expect(container.querySelector('.modal')).toBeNull()

  // Close untouched via backdrop
  await click('Clean Title')
  await act(async () => { query<HTMLElement>('.modal-overlay').click() })
  expect(container.querySelector('.modal')).toBeNull()

  // Close untouched via Escape
  await click('Clean Title')
  await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true })) })
  expect(container.querySelector('.modal')).toBeNull()

  // Edit then revert back to original value -> blur & close -> zero PATCHes
  await click('Clean Title')
  const titleInput = query<HTMLInputElement>('.detail-title')
  await act(async () => {
    titleInput.focus()
    input(titleInput, 'Temporary edit')
    input(titleInput, 'Clean Title')
    titleInput.blur()
  })
  await click('Close')
  await act(async () => { vi.advanceTimersByTime(1000) })
  expect(patches).toHaveLength(0)
})

it('supports sub-entry left/right swipe in App with timeline isolation, cascade delete/Undo, and Move Forward reassign', async () => {
  const openSub: Entry = { ...entry('sub-open', 'Open Sub'), parent_id: 'p1', sort_order: 0 }
  const forwardedSub: Entry = {
    ...entry('sub-fwd', 'Forwarded Sub'),
    parent_id: 'p1',
    status: 'scheduled',
    sort_order: 1,
    forwarded_to: { id: 'target-sub', scope: 'day', scope_key: '2026-12-20', status: 'open' },
  }
  const parent: Entry = {
    ...entry('p1', 'Parent Task'),
    children: [openSub, forwardedSub],
  }
  const patches: { path: string; body: Record<string, unknown> }[] = []
  const deletes: string[] = []
  const migrates: { path: string; body: Record<string, unknown> }[] = []
  serve({
    initialEntries: [parent],
    route: (url, request) => {
      if (request.method === 'PATCH' && url.pathname.startsWith('/api/entries/')) {
        const body = JSON.parse(String(request.body)) as Record<string, unknown>
        patches.push({ path: url.pathname, body })
        return json({ ...openSub, ...body })
      }
      if (request.method === 'DELETE' && url.pathname.startsWith('/api/entries/')) {
        deletes.push(`${url.pathname}${url.search}`)
        return json({
          ...forwardedSub,
          deleted_at: 456,
          cascaded_ids: url.searchParams.get('cascade') === 'true' ? ['target-sub'] : [],
        })
      }
      if (request.method === 'POST' && url.pathname.endsWith('/migrate')) {
        const body = JSON.parse(String(request.body)) as Record<string, unknown>
        migrates.push({ path: url.pathname, body })
        return json({ id: 'migrated-top', parent_id: null }, 201)
      }
    },
  })

  await act(async () => root.render(<App />))
  await click('Expand 2 sub-entries')

  const main = query('[data-timeline]')
  const parentRow = query<HTMLElement>('[data-entry-id="p1"] > .swipe-viewport > .gesture-row')
  const openSubRow = query<HTMLElement>('.sub-entry-row[data-entry-id="sub-open"]')
  const fwdSubRow = query<HTMLElement>('.sub-entry-row[data-entry-id="sub-fwd"]')

  // 1. Right-swipe open sub-entry -> does NOT trigger timeline date swipe or parent swipe -> Complete sends PATCH
  await act(async () => {
    swipePointer(openSubRow, 'pointerdown', 0, 0)
    swipePointer(document as unknown as HTMLElement, 'pointermove', 80, 30)
    expect(main.style.transform).toBe('')
    expect(parentRow.style.transform).toBe('translateX(0px)')
    swipePointer(document as unknown as HTMLElement, 'pointerup', 80, 40)
  })
  expect(shownDate()).toBe('December 11')
  expect(openSubRow.style.transform).toBe('translateX(96px)')
  await act(async () => { openSubRow.parentElement!.querySelector<HTMLButtonElement>('.swipe-actions-left .action-complete')!.click() })
  expect(patches).toEqual([{ path: '/api/entries/sub-open', body: { status: 'completed' } }])

  // 2. Left-swipe open sub-entry -> Move Forward modal -> Next day sends POST /migrate without reassign
  await act(async () => {
    swipePointer(openSubRow, 'pointerdown', 0, 100)
    swipePointer(document as unknown as HTMLElement, 'pointermove', -80, 130)
    expect(main.style.transform).toBe('')
    swipePointer(document as unknown as HTMLElement, 'pointerup', -80, 140)
  })
  expect(shownDate()).toBe('December 11')
  expect(openSubRow.style.transform).toBe('translateX(-96px)')
  await act(async () => { openSubRow.parentElement!.querySelector<HTMLButtonElement>('.swipe-actions-right .action-migrate')!.click() })
  expect(query('.migrate-modal h2').textContent).toBe('Move forward')
  await act(async () => { container.querySelectorAll<HTMLButtonElement>('.migrate-quick-btn')[1].click() })
  expect(migrates).toEqual([{ path: '/api/entries/sub-open/migrate', body: { scope: 'day', scope_key: nextDay } }])

  // 3. Left-swipe forwarded sub-entry -> Migrate opens MoveForwardModal + ReassignConfirmModal -> Confirm sends reassign: true
  expect(fwdSubRow.querySelector('.forwarded-badge')?.textContent).toBe('→ Dec 20')
  await act(async () => {
    swipePointer(fwdSubRow, 'pointerdown', 0, 200)
    swipePointer(document as unknown as HTMLElement, 'pointermove', -80, 230)
    swipePointer(document as unknown as HTMLElement, 'pointerup', -80, 240)
  })
  await act(async () => { fwdSubRow.parentElement!.querySelector<HTMLButtonElement>('.swipe-actions-right .action-migrate')!.click() })
  await act(async () => { container.querySelectorAll<HTMLButtonElement>('.migrate-quick-btn')[1].click() })
  expect(query('.reassign-modal h2').textContent).toBe('Move to a new date?')
  await click('Confirm')
  expect(migrates.at(-1)).toEqual({
    path: '/api/entries/sub-fwd/migrate',
    body: { scope: 'day', scope_key: '2026-12-21', reassign: true },
  })

  // 4. Left-swipe forwarded sub-entry -> Delete opens DeleteCascadeModal -> Delete both + Undo restores both
  await act(async () => {
    swipePointer(fwdSubRow, 'pointerdown', 0, 300)
    swipePointer(document as unknown as HTMLElement, 'pointermove', -80, 330)
    swipePointer(document as unknown as HTMLElement, 'pointerup', -80, 340)
  })
  await act(async () => { fwdSubRow.parentElement!.querySelector<HTMLButtonElement>('.swipe-actions-right .action-delete')!.click() })
  expect(query('.delete-cascade-modal h2').textContent).toBe('Delete linked task too?')
  await click('Delete both')
  expect(deletes).toEqual(['/api/entries/sub-fwd?cascade=true'])
  expect(query('.toast').textContent).toContain('Entry deleted')
  await click('Undo')
  expect(patches.at(-1)).toEqual({
    path: '/api/entries/sub-fwd',
    body: { deleted_at: null, restore_ids: ['target-sub'], expected_deleted_at: 456 },
  })
})

it('skips in-app update checks and hides Android update controls on web', async () => {
  android.isNative.mockReturnValue(false)
  android.platform.mockReturnValue('web')
  const server = serve()
  await act(async () => root.render(<App />))
  expect(server.requests('/api/app/update')).toHaveLength(0)

  await click('Connection settings')
  expect(container.querySelector('.settings-update')).toBeNull()
})

it('checks for updates on Android startup, renders download progress, and guides unknown-apps permission', async () => {
  android.isNative.mockReturnValue(true)
  android.platform.mockReturnValue('android')

  let emitProgress: ((event: DownloadProgress) => void) | undefined
  let resolveDownload!: (value: { status: 'installing' | 'permission_required' }) => void
  const downloadAndInstall = vi.fn(() => new Promise<{ status: 'installing' | 'permission_required' }>(resolve => {
    resolveDownload = resolve
  }))

  setAppUpdaterPluginForTests({
    getAppVersion: vi.fn(async () => ({ versionName: '1.3.0', versionCode: 6 })),
    downloadAndInstall,
    addListener: vi.fn(async (_event, listener) => {
      emitProgress = listener
      return { remove: vi.fn(async () => {}) }
    }),
  })

  serve({
    route: url => {
      if (url.pathname === '/api/app/update') {
        return json({
          available: true,
          version: '1.4.0',
          versionCode: 7,
          sha256: 'a'.repeat(64),
          size: 5_242_880,
          notes: 'Faster sync and fixes',
          publishedAt: '2026-12-22T02:00:00Z',
        })
      }
    },
  })

  await act(async () => root.render(<App />))
  // Flush startup async check
  await act(async () => { await Promise.resolve() })

  expect(query('.update-modal h2').textContent).toBe('Version 1.4.0 available')
  expect(query('.update-notes').textContent).toBe('Faster sync and fixes')

  await click('Update now')
  expect(button('Downloading…').disabled).toBe(true)

  await act(async () => {
    emitProgress?.({ received: 2_621_440, total: 5_242_880, percent: 50 })
  })
  expect(query('.update-progress-head').textContent).toContain('50%')
  expect(query('[role="progressbar"]').getAttribute('aria-valuenow')).toBe('50')

  await act(async () => {
    resolveDownload({ status: 'permission_required' })
  })
  expect(query('.update-callout').textContent).toContain('Allow installing unknown apps')
  expect(button('Update now').disabled).toBe(false)

  await click('Later')
  expect(container.querySelector('.update-modal')).toBeNull()
})

it('shows current version and manual check feedback in Connection settings on Android', async () => {
  android.isNative.mockReturnValue(true)
  android.platform.mockReturnValue('android')

  let mode: 'up_to_date' | 'error' | 'available' = 'up_to_date'
  setAppUpdaterPluginForTests({
    getAppVersion: vi.fn(async () => ({ versionName: '1.3.0', versionCode: 6 })),
    downloadAndInstall: vi.fn(async () => ({ status: 'installing' as const })),
    addListener: vi.fn(async () => ({ remove: vi.fn(async () => {}) })),
  })

  serve({
    route: url => {
      if (url.pathname === '/api/app/update') {
        if (mode === 'up_to_date') return json({ available: false })
        if (mode === 'error') return json({ error: 'Update server error' }, 500)
        return json({
          available: true,
          version: '1.5.0',
          versionCode: 8,
          sha256: 'd'.repeat(64),
          size: 4_194_304,
          notes: 'New features',
          publishedAt: '2026-12-22T03:00:00Z',
        })
      }
    },
  })

  await act(async () => root.render(<App />))
  await act(async () => { await Promise.resolve() })
  expect(container.querySelector('.update-modal')).toBeNull()

  await click('Connection settings')
  expect(query('.settings-update').textContent).toContain('v1.3.0 (6)')

  // Manual check -> Up to date
  await click('Check for updates')
  expect(query('.settings-update .update-status').textContent).toBe('Up to date')

  // Manual check -> Error feedback
  mode = 'error'
  await click('Check for updates')
  expect(query('.settings-update .error').textContent).toContain('Update server error')

  // Manual check -> Available opens UpdateModal
  mode = 'available'
  await click('Check for updates')
  expect(query('.settings-update .update-status').textContent).toBe('Version 1.5.0 available')
  expect(query('.update-modal h2').textContent).toBe('Version 1.5.0 available')
})

it('retries startup auto-update check after a transient failure once reconnected, then caches success', async () => {
  android.isNative.mockReturnValue(true)
  android.platform.mockReturnValue('android')

  let attempt = 0
  setAppUpdaterPluginForTests({
    getAppVersion: vi.fn(async () => ({ versionName: '1.3.0', versionCode: 6 })),
    downloadAndInstall: vi.fn(async () => ({ status: 'installing' as const })),
    addListener: vi.fn(async () => ({ remove: vi.fn(async () => {}) })),
  })

  const server = serve({
    route: url => {
      if (url.pathname === '/api/app/update') {
        attempt++
        if (attempt === 1) return json({ error: 'Temporary outage' }, 503)
        return json({
          available: true,
          version: '1.4.0',
          versionCode: 7,
          sha256: 'e'.repeat(64),
          size: 2_097_152,
          notes: 'Recovered check',
          publishedAt: '2026-12-22T04:00:00Z',
        })
      }
    },
  })

  await act(async () => root.render(<App />))
  await act(async () => { await Promise.resolve() })
  expect(server.requests('/api/app/update')).toHaveLength(1)
  expect(container.querySelector('.update-modal')).toBeNull()

  // Simulate brief disconnect and reconnect -> startup auto-check retries and succeeds
  await act(async () => { window.dispatchEvent(new Event('offline')) })
  await act(async () => { window.dispatchEvent(new Event('online')) })
  await act(async () => { await Promise.resolve() })
  expect(server.requests('/api/app/update')).toHaveLength(2)
  expect(query('.update-modal h2').textContent).toBe('Version 1.4.0 available')

  await click('Later')
  expect(container.querySelector('.update-modal')).toBeNull()

  // Subsequent reconnect in the same session should not re-trigger startup auto-check
  await act(async () => { window.dispatchEvent(new Event('offline')) })
  await act(async () => { window.dispatchEvent(new Event('online')) })
  await act(async () => { await Promise.resolve() })
  expect(server.requests('/api/app/update')).toHaveLength(2)
})

it('drains serialized auto-save queue and closes Detail when user keeps typing and clicks Close during an in-flight auto-save', async () => {
  vi.useFakeTimers()
  let current: Entry = { ...entry('race1', 'Initial'), content_md: '', version: 1 }
  const patches: Record<string, unknown>[] = []
  const resolvers: Array<(response: Response) => void> = []

  serve({
    route: (url, request) => {
      if (url.pathname === '/api/entries') return json([current])
      if (url.pathname === '/api/entries/race1') {
        if (!request.method || request.method === 'GET') return json(current)
        if (request.method === 'PATCH') {
          const body = JSON.parse(String(request.body)) as Record<string, unknown>
          patches.push(body)
          return new Promise<Response>(resolve => {
            resolvers.push(resolve)
          })
        }
      }
    },
  })

  await act(async () => root.render(<App />))
  await click('Initial')

  // 1. User types Draft 1 and waits 600ms -> autosave PATCH #1 is now in flight
  await act(async () => input(query<HTMLInputElement>('.detail-title'), 'Draft 1'))
  await act(async () => { vi.advanceTimersByTime(600) })
  expect(patches).toEqual([{ title: 'Draft 1', content_md: '', base_version: 1 }])
  expect(resolvers).toHaveLength(1)

  // 2. While PATCH #1 is still in flight, user continues typing Draft 2 and immediately clicks Close
  await act(async () => input(query<HTMLInputElement>('.detail-title'), 'Draft 2'))
  await click('Close')
  expect(query('.modal')).not.toBeNull()

  // 3. Complete PATCH #1 -> queue must automatically drain Draft 2 with base_version: 2
  current = { ...current, title: 'Draft 1', version: 2 }
  await act(async () => { resolvers[0](json(current)) })
  expect(patches).toEqual([
    { title: 'Draft 1', content_md: '', base_version: 1 },
    { title: 'Draft 2', content_md: '', base_version: 2 },
  ])
  expect(resolvers).toHaveLength(2)
  expect(query('.modal')).not.toBeNull()

  // 4. Complete PATCH #2 -> Detail modal closes automatically without needing a second Close click
  current = { ...current, title: 'Draft 2', version: 3 }
  await act(async () => { resolvers[1](json(current)) })
  expect(container.querySelector('.modal')).toBeNull()
  expect(drafts('entry')).toHaveLength(0)

  // Advancing timers produces no redundant PATCHes
  await act(async () => { vi.advanceTimersByTime(1000) })
  expect(patches).toHaveLength(2)
})

it('does not use setPointerCapture on touch timeline swipes and recovers first tap on FAB, date arrows and bottom nav when WebView drops click', async () => {
  vi.useFakeTimers()
  const cleanupFallback = installTouchClickFallback()
  try {
    serve()
    await act(async () => root.render(<App />))
    const main = query('[data-timeline]')
    const capture = vi.fn()
    Object.defineProperty(main, 'setPointerCapture', { value: capture })
    const animate = vi.fn(() => ({ cancel: vi.fn(), onfinish: null as (() => void) | null, oncancel: null as (() => void) | null }))
    Object.defineProperty(main, 'animate', { value: animate })

    const swipeNext = () => act(async () => {
      swipePointer(main, 'pointerdown', 0, 0)
      swipePointer(main, 'pointermove', -120, 80)
      swipePointer(main, 'pointerup', -120, 120)
    })
    const tapNoClick = (el: HTMLElement, id: number) => act(async () => {
      el.dispatchEvent(new PointerEvent('pointerdown', { pointerId: id, pointerType: 'touch', isPrimary: true, button: 0, clientX: 20, clientY: 20, bubbles: true, cancelable: true }))
      el.dispatchEvent(new PointerEvent('pointerup', { pointerId: id, pointerType: 'touch', isPrimary: true, button: 0, clientX: 20, clientY: 20, bubbles: true, cancelable: true }))
      vi.advanceTimersByTime(100)
    })

    // 1. Horizontal swipe commits without calling setPointerCapture on touch
    await swipeNext()
    expect(capture).not.toHaveBeenCalled()
    expect(shownDate()).toBe('December 12')

    // 2. First tap on Today return pill (no native click) works immediately
    await tapNoClick(button('Today'), 2)
    expect(shownDate()).toBe('December 11')

    // 3. Swipe again, then first tap on bottom nav "Week" (no native click) works immediately
    await swipeNext()
    expect(shownDate()).toBe('December 12')
    await tapNoClick(button('Week'), 3)
    expect(query('main').className).toContain('week-view')

    // 4. Swipe in Week view, then first tap on + FAB (no native click) opens New entry modal
    await swipeNext()
    await tapNoClick(button('New entry'), 4)
    expect(query('.modal h2').textContent).toBe('New entry')
  } finally {
    cleanupFallback()
  }
})

it('debounces rapid consecutive date navigation and reuses short-TTL view cache when swiping back', async () => {
  vi.useFakeTimers()
  const server = serve({
    route: (url) => {
      if (url.pathname === '/api/focus/2026-12-12') return json({ content: 'Day 12', version: 1, date: '2026-12-12' })
      if (url.pathname === '/api/focus/2026-12-14') return json({ content: 'Day 14', version: 1, date: '2026-12-14' })
    },
  })
  await act(async () => root.render(<App />))
  const initialEntriesRequests = server.requests('/api/entries').length
  expect(initialEntriesRequests).toBeGreaterThanOrEqual(1)

  // First swipe fetches immediately (December 12)
  await swipeDate(1)
  expect(server.requests('/api/entries').length).toBe(initialEntriesRequests + 1)

  // Rapid consecutive swipes within 250ms debounce intermediate day (December 13 skipped!)
  await act(async () => { vi.advanceTimersByTime(60) })
  await swipeDate(1) // December 13
  await act(async () => { vi.advanceTimersByTime(60) })
  await swipeDate(1) // December 14
  expect(server.requests('/api/entries').length).toBe(initialEntriesRequests + 1)

  // After 180ms pause, only December 14 is fetched
  await act(async () => { vi.advanceTimersByTime(180) })
  expect(server.requests('/api/entries').length).toBe(initialEntriesRequests + 2)
  expect(new URL(server.requests('/api/entries').at(-1)![0]).searchParams.get('scope_key')).toBe('2026-12-14')
  expect(query<HTMLTextAreaElement>('#focus').value).toBe('Day 14')

  // Swiping back to cached December 12 reuses cache without re-fetching 2026-12-12
  const day12RequestsBefore = server.requests('/api/entries')
    .filter(([url]) => new URL(url).searchParams.get('scope_key') === '2026-12-12').length
  expect(day12RequestsBefore).toBe(1)
  await act(async () => { vi.advanceTimersByTime(300) })
  await swipeDate(-1) // December 13
  await act(async () => { vi.advanceTimersByTime(60) })
  await swipeDate(-1) // December 12 (cached!)
  expect(query<HTMLTextAreaElement>('#focus').value).toBe('Day 12')
  const day12RequestsAfter = server.requests('/api/entries')
    .filter(([url]) => new URL(url).searchParams.get('scope_key') === '2026-12-12').length
  expect(day12RequestsAfter).toBe(1)
})

it('enables Today and origin date in MoveForwardModal for a forwarded entry, disables only the active target, and returns to origin on confirm', async () => {
  const targetDay = '2026-12-15'
  let list: Entry[] = [
    { ...entry('open-today', 'Stay Today'), scope: 'day', scope_key: day, status: 'open' },
    {
      ...entry('moved-today', 'Moved Away'),
      scope: 'day',
      scope_key: day,
      status: 'scheduled',
      forwarded_to: { id: 'copy-1', scope: 'day', scope_key: targetDay, status: 'open' },
    },
    {
      ...entry('moved-deleted', 'Deleted Copy'),
      scope: 'day',
      scope_key: day,
      status: 'scheduled',
      forwarded_to: { id: 'copy-del', scope: 'day', scope_key: '2026-12-16', status: 'deleted' },
    },
  ]
  const calls: { path: string; body: Record<string, unknown> }[] = []
  serve({
    route: (url, request) => {
      if (url.pathname === '/api/entries') return json(list)
      if (url.pathname.endsWith('/migrate') && request.method === 'POST') {
        const body = JSON.parse(String(request.body)) as Record<string, unknown>
        calls.push({ path: url.pathname, body })
        if (url.pathname === '/api/entries/moved-today/migrate' && body.scope_key === day && body.reassign === true) {
          list = list.map(item => item.id === 'moved-today'
            ? { ...item, status: 'open', forwarded_to: undefined, version: item.version + 1 }
            : item)
          return json(list.find(item => item.id === 'moved-today'), 201)
        }
        return json({ id: 'copy-new' }, 201)
      }
    },
  })

  await act(async () => root.render(<App />))

  // 1. For a normal open entry on Today, Today quick button, Today row, and Choose date for Today are all blocked
  await swipeMigrate('open-today')
  expect(container.querySelectorAll<HTMLButtonElement>('.migrate-quick-btn')[0].disabled).toBe(true)
  const openTodayItem = container.querySelector<HTMLButtonElement>(`.migrate-item[data-target-key="${day}"]`)!
  expect(openTodayItem.disabled).toBe(true)
  expect(openTodayItem.querySelector('.migrate-tag')?.textContent).toBe('Current')
  const openDateInput = query<HTMLInputElement>('.migrate-custom-date input[type="date"]')
  await act(async () => { input(openDateInput, day) })
  expect(calls).toHaveLength(0)
  expect(query('.migrate-custom-hint').textContent).toContain('Already on this date')
  await click('Close')

  // 2. For a forwarded entry moved from Today (Dec 11) -> Dec 15:
  //    - Dec 15 (active copy) is disabled with Current tag (and blocked in Choose date)
  //    - Today quick button (Dec 11), Dec 11 row in week list, and Choose date for Dec 11 are ENABLED
  const fold = query<HTMLDetailsElement>('.fold-moved')
  fold.open = true
  await swipeMigrate('moved-today')
  const quickButtons = container.querySelectorAll<HTMLButtonElement>('.migrate-quick-btn')
  expect(quickButtons[0].dataset.targetKey).toBe(day)
  expect(quickButtons[0].disabled).toBe(false)
  expect(quickButtons[1].dataset.targetKey).toBe('2026-12-16')
  expect(quickButtons[1].disabled).toBe(false)

  // Current week shown in picker is 2026-W51 (Dec 14 - Dec 20) where Dec 15 is Current & disabled
  const currentTargetItem = container.querySelector<HTMLButtonElement>(`.migrate-item[data-target-key="${targetDay}"]`)!
  expect(currentTargetItem.disabled).toBe(true)
  expect(currentTargetItem.querySelector('.migrate-tag')?.textContent).toBe('Current')

  // Choose date blocks the active forwarded target (Dec 15) without opening confirm modal
  const movedDateInput = query<HTMLInputElement>('.migrate-custom-date input[type="date"]')
  await act(async () => { input(movedDateInput, targetDay) })
  expect(container.querySelector('.reassign-modal')).toBeNull()
  expect(query('.migrate-custom-hint').textContent).toContain('Already on this date')

  // Choose date allows selecting origin (Dec 11), clears hint, and opens return-to-origin confirm modal
  await act(async () => { input(movedDateInput, day) })
  expect(container.querySelector('.migrate-custom-hint')).toBeNull()
  expect(query('.reassign-modal h2').textContent).toBe('Move back to original date?')
  await click('Cancel')

  // Navigate to previous week (2026-W50) where origin Dec 11 lives -> enabled with Origin tag + is-today highlight
  await click('Previous week')
  const originDayItem = container.querySelector<HTMLButtonElement>(`.migrate-item[data-target-key="${day}"]`)!
  expect(originDayItem.disabled).toBe(false)
  expect(originDayItem.classList.contains('is-today')).toBe(true)
  expect(originDayItem.classList.contains('is-current')).toBe(false)
  expect(originDayItem.querySelector('.migrate-tag')?.textContent).toBe('Origin')

  // Click Today quick button -> opens return-to-origin confirmation -> Confirm sends reassign: true to origin
  await act(async () => { quickButtons[0].click() })
  expect(query('.reassign-modal h2').textContent).toBe('Move back to original date?')
  expect(query('.reassign-copy').textContent).toContain('Dec 15, 2026')
  expect(query('.reassign-copy').textContent).toContain('Dec 11, 2026')
  await click('Confirm')
  expect(calls).toEqual([{ path: '/api/entries/moved-today/migrate', body: { scope: 'day', scope_key: day, reassign: true } }])
  expect(container.querySelector('.migrate-modal')).toBeNull()
  // Restored entry is now back in the active entry list
  expect(Array.from(container.querySelectorAll('.entry-list > .entry-container .entry-text span')).map(el => el.textContent))
    .toContain('Moved Away')

  // 3. When forwarded target was deleted, both Today (origin) and the deleted date remain enabled
  query<HTMLDetailsElement>('.fold-moved').open = true
  await swipeMigrate('moved-deleted')
  expect(container.querySelectorAll<HTMLButtonElement>('.migrate-quick-btn')[0].disabled).toBe(false)
  const originWhenDeleted = container.querySelector<HTMLButtonElement>(`.migrate-item[data-target-key="${day}"]`)!
  expect(originWhenDeleted.disabled).toBe(false)
  await click('Next week')
  const deletedTargetItem = container.querySelector<HTMLButtonElement>('.migrate-item[data-target-key="2026-12-16"]')!
  expect(deletedTargetItem.disabled).toBe(false)
})

it('decouples Detail silent background autosave from the Save button state across edits, manual confirm, re-edits and errors', async () => {
  vi.useFakeTimers()
  let current: Entry = { ...entry('decouple1', 'Original'), content_md: 'Start', version: 1 }
  let failNextPatch = false
  const patches: Record<string, unknown>[] = []
  const resolvers: Array<(response: Response) => void> = []

  serve({
    route: (url, request) => {
      if (url.pathname === '/api/entries') return json([current])
      if (url.pathname === '/api/entries/decouple1') {
        if (!request.method || request.method === 'GET') return json(current)
        if (request.method === 'PATCH') {
          const body = JSON.parse(String(request.body)) as Record<string, unknown>
          patches.push(body)
          if (failNextPatch) {
            failNextPatch = false
            return json({ error: 'Network down' }, 503)
          }
          return new Promise<Response>(resolve => {
            resolvers.push(resolve)
          })
        }
      }
    },
  })

  await act(async () => root.render(<App />))
  await click('Original')

  const saveBtn = () => container.querySelector<HTMLButtonElement>('.modal button.primary')!

  // 1. Freshly opened with no edits -> Save button is dimmed (disabled)
  expect(saveBtn().textContent).toBe('Save')
  expect(saveBtn().disabled).toBe(true)

  // 2. Edit title -> Save immediately lights up
  await act(async () => input(query<HTMLInputElement>('.detail-title'), 'Edited silently'))
  expect(saveBtn().textContent).toBe('Save')
  expect(saveBtn().disabled).toBe(false)

  // 3. Background autosave triggers at 600ms -> while in-flight, Save does NOT flash Saving… and stays lit
  await act(async () => { vi.advanceTimersByTime(600) })
  expect(patches).toEqual([{ title: 'Edited silently', content_md: 'Start', base_version: 1 }])
  expect(resolvers).toHaveLength(1)
  expect(saveBtn().textContent).toBe('Save')
  expect(saveBtn().disabled).toBe(false)

  // 4. Background autosave completes silently -> draft cleared, but Save does NOT flash Saved and stays lit!
  current = { ...current, title: 'Edited silently', version: 2 }
  await act(async () => { resolvers[0](json(current)) })
  expect(drafts('entry')).toHaveLength(0)
  expect(saveBtn().textContent).toBe('Save')
  expect(saveBtn().disabled).toBe(false)

  // 5. Blur autosave also runs silently without altering Save button state or label
  const editor = query<HTMLTextAreaElement>('.body-editor')
  await act(async () => {
    editor.focus()
    input(editor, 'Body updated on blur')
    editor.blur()
  })
  expect(patches).toHaveLength(2)
  expect(saveBtn().textContent).toBe('Save')
  expect(saveBtn().disabled).toBe(false)
  current = { ...current, content_md: 'Body updated on blur', version: 3 }
  await act(async () => { resolvers[1](json(current)) })
  expect(saveBtn().textContent).toBe('Save')
  expect(saveBtn().disabled).toBe(false)

  // 6. User manually clicks Save -> no redundant PATCH, gives Saved feedback, dims button
  await act(async () => { saveBtn().click() })
  expect(patches).toHaveLength(2)
  expect(saveBtn().textContent).toBe('Saved')
  expect(saveBtn().disabled).toBe(true)

  await act(async () => { vi.advanceTimersByTime(1800) })
  expect(saveBtn().textContent).toBe('Save')
  expect(saveBtn().disabled).toBe(true)

  // 7. Continuing to edit after manual Save lights up Save again
  await act(async () => input(editor, 'Second wave'))
  expect(saveBtn().textContent).toBe('Save')
  expect(saveBtn().disabled).toBe(false)

  // 8. If background autosave fails, Save stays lit and error alert remains visible
  failNextPatch = true
  await act(async () => { vi.advanceTimersByTime(600) })
  expect(patches).toHaveLength(3)
  expect(query('.modal [role=alert]').textContent).toContain('Unable to save entry')
  expect(saveBtn().textContent).toBe('Save')
  expect(saveBtn().disabled).toBe(false)

  // Reverting back to the exact server value when no request is in flight clears the stale error alert
  await act(async () => input(editor, 'Body updated on blur'))
  expect(container.querySelector('.modal [role=alert]')).toBeNull()
  expect(drafts('entry')).toHaveLength(0)

  // Re-edit and trigger another failure to verify manual Save retry clears error and confirms
  await act(async () => input(editor, 'Second wave'))
  failNextPatch = true
  await act(async () => { vi.advanceTimersByTime(600) })
  expect(patches).toHaveLength(4)
  expect(query('.modal [role=alert]').textContent).toContain('Unable to save entry')
  expect(saveBtn().disabled).toBe(false)

  // 9. Clicking Save manually retries the failed save, shows Saving… while in-flight, then dims with Saved
  await act(async () => { saveBtn().click() })
  expect(patches).toHaveLength(5)
  expect(saveBtn().textContent).toBe('Saving…')
  expect(saveBtn().disabled).toBe(true)
  current = { ...current, content_md: 'Second wave', version: 4 }
  await act(async () => { resolvers[2](json(current)) })
  expect(container.querySelector('.modal [role=alert]')).toBeNull()
  expect(saveBtn().textContent).toBe('Saved')
  expect(saveBtn().disabled).toBe(true)

  // 10. Clicking Save while a background autosave is STILL in flight shows Saving…, awaits it without duplicate PATCH, then dims with Saved
  await act(async () => input(editor, 'In-flight confirm'))
  expect(saveBtn().textContent).toBe('Save')
  expect(saveBtn().disabled).toBe(false)
  await act(async () => { vi.advanceTimersByTime(600) })
  expect(patches).toHaveLength(6)
  expect(saveBtn().textContent).toBe('Save')
  expect(saveBtn().disabled).toBe(false)
  await act(async () => { saveBtn().click() })
  expect(patches).toHaveLength(6)
  expect(saveBtn().textContent).toBe('Saving…')
  expect(saveBtn().disabled).toBe(true)
  current = { ...current, content_md: 'In-flight confirm', version: 5 }
  await act(async () => { resolvers[3](json(current)) })
  expect(patches).toHaveLength(6)
  expect(saveBtn().textContent).toBe('Saved')
  expect(saveBtn().disabled).toBe(true)
})

it('preserves reverting back to server baseline while an earlier autosave PATCH is still in flight (including blur and manual Save)', async () => {
  vi.useFakeTimers()
  let current: Entry = { ...entry('revert1', 'Original'), content_md: '', version: 1 }
  const patches: Record<string, unknown>[] = []
  const resolvers: Array<(response: Response) => void> = []

  serve({
    route: (url, request) => {
      if (url.pathname === '/api/entries') return json([current])
      if (url.pathname === '/api/entries/revert1') {
        if (!request.method || request.method === 'GET') return json(current)
        if (request.method === 'PATCH') {
          const body = JSON.parse(String(request.body)) as Record<string, unknown>
          patches.push(body)
          return new Promise<Response>(resolve => {
            resolvers.push(resolve)
          })
        }
      }
    },
  })

  await act(async () => root.render(<App />))
  await click('Original')

  const titleInput = () => query<HTMLInputElement>('.detail-title')
  const saveBtn = () => container.querySelector<HTMLButtonElement>('.modal button.primary')!

  // 1. User types 'Edited' -> at 600ms PATCH #1 ('Edited', base_version: 1) is in flight
  await act(async () => {
    titleInput().focus()
    input(titleInput(), 'Edited')
  })
  await act(async () => { vi.advanceTimersByTime(600) })
  expect(patches).toEqual([{ title: 'Edited', content_md: '', base_version: 1 }])
  expect(resolvers).toHaveLength(1)

  // 2. While PATCH #1 is still in flight, user reverts input back to 'Original' (same as old server baseline!)
  await act(async () => input(titleInput(), 'Original'))
  // Save must stay lit (cannot prematurely dim) and draft must stay alive
  expect(saveBtn().disabled).toBe(false)
  expect(titleInput().value).toBe('Original')

  // 3. Even if user blurs while PATCH #1 is still in flight, the reverted 'Original' draft is NOT dropped
  await act(async () => { titleInput().blur() })
  expect(titleInput().value).toBe('Original')

  // 4. PATCH #1 ('Edited', v1) resolves with server v2 -> UI MUST stay 'Original' and immediately drain PATCH #2 ('Original', v2)
  current = { ...current, title: 'Edited', version: 2 }
  await act(async () => { resolvers[0](json(current)) })
  expect(titleInput().value).toBe('Original')
  expect(patches).toEqual([
    { title: 'Edited', content_md: '', base_version: 1 },
    { title: 'Original', content_md: '', base_version: 2 },
  ])
  expect(resolvers).toHaveLength(2)

  // 5. PATCH #2 resolves -> server and UI both hold 'Original' at v3, Save remains lit until manual click
  current = { ...current, title: 'Original', version: 3 }
  await act(async () => { resolvers[1](json(current)) })
  expect(titleInput().value).toBe('Original')
  expect(drafts('entry')).toHaveLength(0)
  expect(saveBtn().textContent).toBe('Save')
  expect(saveBtn().disabled).toBe(false)

  // 6. Without blur: revert to baseline while PATCH #3 is in flight -> resolves -> 600ms debounce submits PATCH #4
  await act(async () => input(titleInput(), 'Temp change'))
  await act(async () => { vi.advanceTimersByTime(600) })
  expect(patches).toHaveLength(3)
  await act(async () => input(titleInput(), 'Original'))
  current = { ...current, title: 'Temp change', version: 4 }
  await act(async () => { resolvers[2](json(current)) })
  expect(titleInput().value).toBe('Original')
  expect(patches).toHaveLength(3)
  await act(async () => { vi.advanceTimersByTime(600) })
  expect(patches).toHaveLength(4)
  expect(patches[3]).toEqual({ title: 'Original', content_md: '', base_version: 4 })
  current = { ...current, title: 'Original', version: 5 }
  await act(async () => { resolvers[3](json(current)) })
  expect(drafts('entry')).toHaveLength(0)

  // 7. Manual Save confirms cleanly without extra PATCH
  await act(async () => { saveBtn().click() })
  expect(patches).toHaveLength(4)
  expect(saveBtn().textContent).toBe('Saved')
  expect(saveBtn().disabled).toBe(true)
})

it('does not refetch entry detail after local autosave bumps version, syncs concurrent child changes, and suppresses self entries SSE echo', async () => {
  vi.useFakeTimers()
  let current: Entry = { ...entry('auto1', 'Initial'), content_md: 'body', version: 1, children: [] }
  let detailGets = 0
  let habitsGets = 0
  let focusGets = 0
  let entriesGets = 0
  const server = serve({
    initialEntries: [current],
    route: (url, request) => {
      if (url.pathname === '/api/entries') {
        entriesGets++
        return json([current])
      }
      if (url.pathname === '/api/habits') {
        habitsGets++
        return json([])
      }
      if (url.pathname.startsWith('/api/focus/')) {
        focusGets++
        return json(null)
      }
      if (url.pathname === '/api/entries/auto1') {
        if ((request.method ?? 'GET') === 'GET') {
          detailGets++
          return json(current)
        }
        if (request.method === 'PATCH') {
          const body = JSON.parse(String(request.body)) as { title?: string; content_md?: string }
          const remoteChild: Entry = { ...entry('child-remote', 'Added from MCP'), parent_id: 'auto1', version: 1 }
          current = {
            ...current,
            title: body.title ?? current.title,
            content_md: body.content_md ?? current.content_md,
            version: current.version + 1,
            children: [remoteChild],
          }
          // Server PATCH returns parent row WITHOUT children (matching server/src/app.ts)
          const { children: _omitted, ...patchResponse } = current
          return json(patchResponse)
        }
      }
    },
  })

  await act(async () => root.render(<App />))
  await click('Initial')
  expect(detailGets).toBe(1)

  const habitsBeforeEdit = habitsGets
  const focusBeforeEdit = focusGets
  const entriesBeforeEdit = entriesGets

  await act(async () => input(query<HTMLInputElement>('.detail-title'), 'Updated title'))
  await act(async () => { vi.advanceTimersByTime(600) })

  // Local autosave refreshes ONLY entries + badges, NOT habits/focus, does NOT re-GET /api/entries/auto1,
  // AND still picks up the concurrent remote child from the authoritative list snapshot!
  expect(detailGets).toBe(1)
  expect(entriesGets).toBe(entriesBeforeEdit + 1)
  expect(habitsGets).toBe(habitsBeforeEdit)
  expect(focusGets).toBe(focusBeforeEdit)
  expect(query('.modal')?.textContent).toContain('Added from MCP')

  // Self-produced SSE 'entries' echo is suppressed (no second entries refresh)
  await server.emit('entries')
  expect(entriesGets).toBe(entriesBeforeEdit + 1)
  expect(detailGets).toBe(1)

  // A remote child-only change (parent version unchanged) updates Detail children on SSE refresh
  current = {
    ...current,
    children: [{ ...current.children![0], title: 'Updated from MCP', status: 'completed', version: 2 }],
  }
  await server.emit('entries')
  expect(entriesGets).toBe(entriesBeforeEdit + 2)
  expect(query('.modal')?.textContent).toContain('Updated from MCP')
  expect(detailGets).toBe(1)

  // A subsequent genuine remote parent update with higher version DOES refresh entries and detail
  current = { ...current, title: 'Remote edit', version: current.version + 1 }
  await server.emit('entries')
  expect(entriesGets).toBe(entriesBeforeEdit + 3)
  expect(detailGets).toBe(2)
})

it('uses chromeless Journal / Habits italic toggle with no drawer and opens Connection settings from sync indicator in online, offline, and error states', async () => {
  let failAuth = false
  let holdEvents = false
  serve({
    route: (url) => {
      if (url.pathname === '/api/events') {
        if (failAuth) return json({}, 401)
        if (holdEvents) return new Promise(() => {})
      }
      return undefined
    },
  })

  await act(async () => root.render(<App />))

  // No drawer, no hamburger, no legacy topbar
  expect(query('.topbar')).toBeNull()
  expect(query('.rail')).toBeNull()
  expect(button('Open menu')).toBeUndefined()

  // Chromeless top nav has Journal (active) and Habits (inactive) direct buttons
  const journalTab = button('Journal')
  const habitsTab = button('Habits')
  expect(journalTab.classList.contains('chromeless-tab')).toBe(true)
  expect(journalTab.classList.contains('is-active')).toBe(true)
  expect(journalTab.getAttribute('aria-current')).toBe('page')
  expect(habitsTab.classList.contains('is-active')).toBe(false)
  expect(query('.chromeless-sep')?.textContent).toBe('/')

  // Journal masthead displays date title + subtitle below it, with no < > arrow buttons
  expect(shownDate()).toBe('December 11')
  expect(query('.date-nav .masthead-subtitle')?.textContent).toBe('Friday · 2026')
  expect(button('Previous')).toBeUndefined()
  expect(button('Next')).toBeUndefined()
  expect(button('Today')).toBeUndefined()

  // Swiping away from today reveals Today return button and tapping it returns to today
  await swipeDate(1)
  expect(shownDate()).toBe('December 12')
  expect(button('Today')).toBeTruthy()
  await click('Today')
  expect(shownDate()).toBe('December 11')
  expect(button('Today')).toBeUndefined()

  // Online sync button on Journal opens Connection settings
  const syncBtn = button('Connection settings')
  expect(syncBtn.textContent).toContain('Synced')
  await click('Connection settings')
  expect(query('.modal h2')?.textContent).toBe('Connection')
  await click('Close')
  expect(query('.modal')).toBeNull()

  // Direct single-click switch to Habits Cover (no drawer)
  await click('Habits')
  expect(button('Habits').classList.contains('is-active')).toBe(true)
  expect(button('Habits').getAttribute('aria-current')).toBe('page')
  expect(button('Journal').classList.contains('is-active')).toBe(false)
  expect(query('.hl-title')?.textContent).toBe('December 11')
  expect(query('.hl-subtitle')?.textContent).toBe('Friday · 2026')
  expect(query('.hl-add-btn')).toBeNull()

  // Sync button on Habits Cover opens Connection settings and closing keeps Habits active
  expect(button('Connection settings').textContent).toContain('Synced')
  await click('Connection settings')
  expect(query('.modal h2')?.textContent).toBe('Connection')
  await click('Close')
  expect(query('.modal')).toBeNull()
  expect(button('Habits').classList.contains('is-active')).toBe(true)

  // Offline / connecting state: sync button stays clickable on both pages
  holdEvents = true
  await click('Connection settings')
  await act(async () => input(query('input[type=url]'), 'http://offline.example'))
  await click('Save connection')
  expect(button('Connection settings').textContent).toContain('Connecting')
  await click('Connection settings')
  expect(query('.modal h2')?.textContent).toBe('Connection')
  await click('Close')

  await click('Journal')
  expect(button('Connection settings').textContent).toContain('Connecting')
  await click('Connection settings')
  expect(query('.modal h2')?.textContent).toBe('Connection')

  // Auth error state: sync button shows Token required and opens Connection settings
  holdEvents = false
  failAuth = true
  await act(async () => input(query('input[type=url]'), 'http://authfail.example'))
  await click('Save connection')
  expect(button('Connection settings').textContent).toContain('Token required')
  await click('Connection settings')
  expect(query('.modal h2')?.textContent).toBe('Connection')
})

it('switches between Obsidian, Forest, and Graphite single-row dark themes in Settings, persists to localStorage, and restores on remount', async () => {
  serve()
  let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
  const createdMeta = !meta
  if (!meta) {
    meta = document.createElement('meta')
    meta.name = 'theme-color'
    meta.content = '#141311'
    document.head.append(meta)
  }

  try {
    await act(async () => root.render(<App />))

    // Default theme is Warm Obsidian (#141311)
    expect(document.documentElement.dataset.theme).toBe('warm-obsidian')
    expect(document.documentElement.style.getPropertyValue('--app-bg')).toBe('#141311')
    expect(meta.getAttribute('content')).toBe('#141311')

    await click('Connection settings')
    expect(query('.settings-theme-row')).toBeTruthy()
    expect(query('.theme-swatch')).toBeNull()
    expect(button('Obsidian').getAttribute('aria-checked')).toBe('true')
    expect(button('Forest').getAttribute('aria-checked')).toBe('false')
    expect(button('Graphite').getAttribute('aria-checked')).toBe('false')

    // Switch to Forest (#111614)
    await click('Forest')
    expect(document.documentElement.dataset.theme).toBe('forest')
    expect(document.documentElement.style.getPropertyValue('--app-bg')).toBe('#111614')
    expect(meta.getAttribute('content')).toBe('#111614')
    expect(stored.get('bullet.theme')).toBe('forest')
    expect(button('Forest').getAttribute('aria-checked')).toBe('true')

    // Switch to Graphite (#191919)
    await click('Graphite')
    expect(document.documentElement.dataset.theme).toBe('graphite')
    expect(document.documentElement.style.getPropertyValue('--app-bg')).toBe('#191919')
    expect(meta.getAttribute('content')).toBe('#191919')
    expect(stored.get('bullet.theme')).toBe('graphite')
    expect(button('Graphite').getAttribute('aria-checked')).toBe('true')

    // Remount App -> restores persisted Graphite theme
    await act(async () => { root.unmount() })
    document.documentElement.removeAttribute('data-theme')
    document.documentElement.style.removeProperty('--app-bg')
    root = createRoot(container)
    await act(async () => root.render(<App />))

    expect(document.documentElement.dataset.theme).toBe('graphite')
    expect(document.documentElement.style.getPropertyValue('--app-bg')).toBe('#191919')
    expect(meta.getAttribute('content')).toBe('#191919')
  } finally {
    if (createdMeta) meta.remove()
  }
})

it('autosaves focus on blur, skips redundant requests when unchanged, defers during IME composition, and flushes before navigation', async () => {
  vi.useFakeTimers()
  let version = 1
  let storedFocus = 'Initial focus'
  const server = serve({
    route: (url, request) => {
      if (url.pathname === `/api/focus/${day}` && (!request.method || request.method === 'GET')) {
        return json({ content: storedFocus, version, date: day, user_id: 'owner', updated_at: 0 })
      }
      if (url.pathname === `/api/focus/${day}` && request.method === 'PUT') {
        const body = JSON.parse(request.body as string) as { content: string; base_version: number }
        version += 1
        storedFocus = body.content
        return json({ content: storedFocus, version, date: day, user_id: 'owner', updated_at: 0 })
      }
    },
  })
  const focusPuts = () => server.requests(`/api/focus/${day}`).filter(([, r]) => r?.method === 'PUT')

  await act(async () => root.render(<App />))
  const textarea = () => query<HTMLTextAreaElement>('#focus')
  expect(textarea().value).toBe('Initial focus')
  expect(container.textContent).not.toContain('Save focus')

  // 1. Unchanged content does not send a PUT on blur or after editing back to saved value
  await act(async () => {
    textarea().focus()
    textarea().blur()
  })
  expect(focusPuts()).toHaveLength(0)

  await act(async () => {
    textarea().focus()
    input(textarea(), 'Temporary')
    input(textarea(), 'Initial focus')
  })
  await act(async () => vi.advanceTimersByTime(1000))
  expect(focusPuts()).toHaveLength(0)

  // 2. Blur immediately saves dirty content and clears debounce timer (no double PUT)
  await act(async () => {
    textarea().focus()
    input(textarea(), 'Saved on blur')
    textarea().blur()
  })
  expect(focusPuts()).toHaveLength(1)
  expect(JSON.parse(focusPuts().at(-1)![1]?.body as string)).toEqual({ content: 'Saved on blur', base_version: 1 })
  await act(async () => vi.advanceTimersByTime(1000))
  expect(focusPuts()).toHaveLength(1)

  // 3. IME composition does not save while composing, then autosaves 700ms after compositionEnd
  await act(async () => {
    textarea().focus()
    textarea().dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    input(textarea(), 'zhuan zhu')
  })
  await act(async () => vi.advanceTimersByTime(1500))
  expect(focusPuts()).toHaveLength(1)

  await act(async () => {
    input(textarea(), '专注')
    textarea().dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
  })
  await act(async () => vi.advanceTimersByTime(699))
  expect(focusPuts()).toHaveLength(1)
  await act(async () => vi.advanceTimersByTime(1))
  expect(focusPuts()).toHaveLength(2)
  expect(JSON.parse(focusPuts().at(-1)![1]?.body as string)).toEqual({ content: '专注', base_version: 2 })

  // 4. Switching date immediately flushes pending focus before leaving
  await act(async () => {
    textarea().focus()
    input(textarea(), 'Flush before date switch')
  })
  expect(focusPuts()).toHaveLength(2)
  await swipeDate(1)
  expect(focusPuts()).toHaveLength(3)
  expect(JSON.parse(focusPuts().at(-1)![1]?.body as string)).toEqual({ content: 'Flush before date switch', base_version: 3 })
})

it('renders the FAB with a centered 20x20 rounded-cap SVG plus icon', async () => {
  serve()
  await act(async () => root.render(<App />))
  const fab = query<HTMLButtonElement>('.add-button')
  expect(fab.getAttribute('aria-label')).toBe('New entry')
  const svg = fab.querySelector('svg')!
  expect(svg).toBeTruthy()
  expect(svg.getAttribute('width')).toBe('20')
  expect(svg.getAttribute('height')).toBe('20')
  expect(svg.getAttribute('viewBox')).toBe('0 0 20 20')
  expect(svg.getAttribute('stroke')).toBe('currentColor')
  expect(svg.getAttribute('stroke-width')).toBe('2')
  expect(svg.getAttribute('stroke-linecap')).toBe('round')
  const lines = Array.from(svg.querySelectorAll('line'))
  expect(lines).toHaveLength(2)
  expect([lines[0].getAttribute('x1'), lines[0].getAttribute('y1'), lines[0].getAttribute('x2'), lines[0].getAttribute('y2')]).toEqual(['4', '10', '16', '10'])
  expect([lines[1].getAttribute('x1'), lines[1].getAttribute('y1'), lines[1].getAttribute('x2'), lines[1].getAttribute('y2')]).toEqual(['10', '4', '10', '16'])
})

it('preserves reverting focus back to baseline during an in-flight slow save when blurred', async () => {
  vi.useFakeTimers()
  const pendingSaves: Array<(response: Response) => void> = []
  const server = serve({
    route: (url, request) => {
      if (url.pathname === `/api/focus/${day}` && (!request.method || request.method === 'GET')) {
        return json({ content: 'A', version: 1, date: day, user_id: 'owner', updated_at: 0 })
      }
      if (url.pathname === `/api/focus/${day}` && request.method === 'PUT') {
        return new Promise(resolve => { pendingSaves.push(resolve) })
      }
    },
  })
  const focusPuts = () => server.requests(`/api/focus/${day}`).filter(([, r]) => r?.method === 'PUT')

  await act(async () => root.render(<App />))
  const textarea = () => query<HTMLTextAreaElement>('#focus')
  expect(textarea().value).toBe('A')

  // Edit A -> B and let 700ms autosave start (PUT #1 in flight)
  await act(async () => {
    textarea().focus()
    input(textarea(), 'B')
  })
  await act(async () => vi.advanceTimersByTime(700))
  expect(focusPuts()).toHaveLength(1)
  expect(JSON.parse(focusPuts()[0][1]?.body as string)).toEqual({ content: 'B', base_version: 1 })

  // Before PUT #1 returns, user reverts back to 'A' and blurs immediately
  await act(async () => {
    input(textarea(), 'A')
    textarea().blur()
  })
  expect(textarea().value).toBe('A')

  // PUT #1 ('B') resolves -> must NOT lose 'A'; immediately sends PUT #2 ('A', base_version: 2)
  await act(async () => pendingSaves.shift()!(json({ content: 'B', version: 2, date: day, user_id: 'owner', updated_at: 0 })))
  expect(focusPuts()).toHaveLength(2)
  expect(JSON.parse(focusPuts()[1][1]?.body as string)).toEqual({ content: 'A', base_version: 2 })

  // PUT #2 ('A') resolves -> final state is 'A' and draft is cleared
  await act(async () => pendingSaves.shift()!(json({ content: 'A', version: 3, date: day, user_id: 'owner', updated_at: 0 })))
  expect(textarea().value).toBe('A')
  expect(drafts('focus')).toHaveLength(0)
})

it('recovers failed or persisted focus drafts on restart and offers inline Retry on save failure', async () => {
  vi.useFakeTimers()
  let failPut = true
  let version = 1
  let storedFocus = 'Server original'
  const server = serve({
    route: (url, request) => {
      if (url.pathname === `/api/focus/${day}` && (!request.method || request.method === 'GET')) {
        return json({ content: storedFocus, version, date: day, user_id: 'owner', updated_at: 0 })
      }
      if (url.pathname === `/api/focus/${day}` && request.method === 'PUT') {
        if (failPut) return json({ error: 'Offline' }, 503)
        const body = JSON.parse(request.body as string) as { content: string; base_version: number }
        version += 1
        storedFocus = body.content
        return json({ content: storedFocus, version, date: day, user_id: 'owner', updated_at: 0 })
      }
    },
  })
  const focusPuts = () => server.requests(`/api/focus/${day}`).filter(([, r]) => r?.method === 'PUT')

  await act(async () => root.render(<App />))
  await act(async () => input(query('#focus'), 'Offline draft'))
  await act(async () => vi.advanceTimersByTime(700))

  // First autosave fails -> alert with Retry button shown, draft remains in localStorage
  expect(focusPuts()).toHaveLength(1)
  expect(query('.focus-card [role=alert]')?.textContent).toContain('Unable to save daily focus')
  expect(button('Retry')).toBeTruthy()
  expect(drafts('focus')).toHaveLength(1)

  // Simulate app restart: app closes while still offline, then reopens once server is reachable
  await act(async () => { root.unmount() })
  failPut = false
  root = createRoot(container)
  await act(async () => root.render(<App />))

  expect(query<HTMLTextAreaElement>('#focus').value).toBe('Offline draft')
  const putsBeforeRetry = focusPuts().length
  await act(async () => vi.advanceTimersByTime(700))
  expect(focusPuts().length).toBe(putsBeforeRetry + 1)
  expect(JSON.parse(focusPuts().at(-1)![1]?.body as string)).toEqual({ content: 'Offline draft', base_version: 1 })
  expect(drafts('focus')).toHaveLength(0)
  expect(storedFocus).toBe('Offline draft')

  // Explicit Retry button recovers immediately after a transient failure
  failPut = true
  await act(async () => input(query('#focus'), 'Needs manual retry'))
  await act(async () => vi.advanceTimersByTime(700))
  expect(query('.focus-card [role=alert]')).toBeTruthy()
  failPut = false
  await click('Retry')
  expect(storedFocus).toBe('Needs manual retry')
  expect(drafts('focus')).toHaveLength(0)
  expect(container.querySelector('.focus-card [role=alert]')).toBeNull()
})
