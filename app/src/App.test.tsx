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
  await click('Save')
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
  await click('Retry')
  expect(query('.modal [role=alert]').textContent).toContain('Unable to save entry')
  await click('Close')
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 450)) })
  expect(container.querySelector('.modal')).toBeNull()
  await click('Parent')
  expect(query<HTMLTextAreaElement>('.body-editor').value).toBe('My local draft')
  allowSave = true
  await act(async () => {
    const editor = query<HTMLTextAreaElement>('.body-editor')
    editor.focus()
    editor.blur()
  })
  expect(drafts('entry')).toHaveLength(0)
  expect(query<HTMLTextAreaElement>('.body-editor').value).toBe('My local draft')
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
  const deleteBySwipe = async (id: string) => {
    const row = query<HTMLElement>(`[data-entry-id="${id}"] .gesture-row`)
    await act(async () => {
      swipePointer(row, 'pointerdown', 0, 100)
      swipePointer(document as unknown as HTMLElement, 'pointermove', -80, 120)
      swipePointer(document as unknown as HTMLElement, 'pointerup', -80, 130)
    })
    await act(async () => { query<HTMLButtonElement>(`[data-entry-id="${id}"] .action-delete`).click() })
  }
  await deleteBySwipe('first')
  await click('Undo')
  await act(async () => vi.advanceTimersByTime(2000))
  await deleteBySwipe('second')
  await act(async () => undo!(json({})))
  await act(async () => vi.advanceTimersByTime(3500))
  expect(query('.toast')).not.toBeNull()
  await click('Undo')
  expect(server.requests('/api/entries/second').at(-1)?.[1]?.method).toBe('PATCH')
  expect(query('.toast').classList.contains('is-closing')).toBe(true)
  await act(async () => vi.advanceTimersByTime(380))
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
  expect(query('.bottom-drawer')?.classList.contains('is-closing')).toBe(true)
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 450)) })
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
  const readExpandedStyleCss = () => {
    const entryPath = resolve(process.cwd(), 'src/style.css')
    return readFileSync(entryPath, 'utf8').replace(
      /@import\s+['"](\.\/[^'"]+)['"]\s*;/g,
      (_, rel: string) => readFileSync(resolve(process.cwd(), 'src', rel), 'utf8'),
    )
  }
  const rawStyleCss = readExpandedStyleCss()
  const cssStart = rawStyleCss.indexOf('.swipe-viewport .gesture-row {')
  const cssEnd = rawStyleCss.indexOf('.drag-preview {', cssStart)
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

  // Click Next day -> drawer closes first (420ms), then submits 2027-06-16 without reassign
  await act(async () => { quickButtons[1].click() })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 450)) })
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
  const movedTab = query<HTMLButtonElement>('.archive-tab-moved')
  expect(movedTab.textContent).toBe('Moved2')
  await act(async () => { movedTab.click() })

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
  await act(async () => { query<HTMLButtonElement>('.archive-tab-moved').click() })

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
  await act(async () => { query<HTMLButtonElement>('.archive-tab-moved').click() })

  // 1. Delete entry with active target via left-swipe -> shows confirmation modal
  const swipeDeleteRow = async (id: string) => {
    const row = query<HTMLElement>(`[data-entry-id="${id}"] .gesture-row`)
    await act(async () => {
      swipePointer(row, 'pointerdown', 0, 100)
      swipePointer(document as unknown as HTMLElement, 'pointermove', -80, 120)
      swipePointer(document as unknown as HTMLElement, 'pointerup', -80, 130)
    })
    await act(async () => { query<HTMLButtonElement>(`[data-entry-id="${id}"] .action-delete`).click() })
  }
  await swipeDeleteRow('m-active')
  expect(query('.delete-cascade-modal h2').textContent).toBe('Delete linked task too?')
  expect(query('.delete-cascade-modal .reassign-copy').textContent).toContain('Dec 20, 2026')
  expect(deleteRequests).toHaveLength(0)

  // Cancelling leaves both intact
  await act(async () => { query<HTMLButtonElement>('.delete-cascade-modal .outlined').click() })
  expect(container.querySelector('.delete-cascade-modal')).toBeNull()
  expect(deleteRequests).toHaveLength(0)

  // Confirming deletes with ?cascade=true and Undo sends restore_ids + expected_deleted_at
  await swipeDeleteRow('m-active')
  await click('Delete both')
  expect(deleteRequests).toEqual(['/api/entries/m-active?cascade=true'])
  expect(container.querySelector('.modal')).toBeNull()
  expect(query('.toast').textContent).toContain('Entry deleted')
  await click('Undo')
  expect(undoBodies).toEqual([{ path: '/api/entries/m-active', body: { deleted_at: null, restore_ids: ['target-1'], expected_deleted_at: 123 } }])

  // 2. Delete entry whose target is already deleted -> deletes directly without cascade modal
  await swipeDeleteRow('m-deleted')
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
  expect(query('.migrate-modal .migrate-eyebrow').textContent).toBe('Move forward')
  expect(query('.migrate-modal h2.migrate-entry-title').textContent).toBe('First Tap Action')
})

it('simplifies Detail UI (no formatting toolbar or Delete button) while keeping Save and immediate TYPE switch', async () => {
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

  // No formatting toolbar (B / I / • List), legacy status buttons, or Delete inside Detail drawer
  expect(container.querySelector('.modal .toolbar')).toBeNull()
  const modalButtons = () => Array.from(container.querySelectorAll<HTMLButtonElement>('.modal button')).map(el => el.textContent)
  for (const removed of ['B', 'I', '• List', 'Complete', 'Migrate', 'Archive', 'Delete']) {
    expect(modalButtons()).not.toContain(removed)
  }

  // No .detail-actions or giant Save brick; Task/Note/Event in fixed head, Cancel/Save in fixed footer
  expect(container.querySelector('.modal .detail-actions')).toBeNull()
  expect(container.querySelector('.modal button.primary')).toBeNull()
  expect(query('.entry-drawer-head .segmented')).not.toBeNull()
  expect(Array.from(container.querySelectorAll<HTMLButtonElement>('.entry-drawer-footer button')).map(el => el.textContent)).toEqual(['Cancel', 'Save'])

  // Edits autosave after 600ms debounce without needing a manual Save button
  await act(async () => {
    input(query<HTMLInputElement>('.detail-title'), 'Saved Title')
    input(query<HTMLTextAreaElement>('.body-editor'), 'Saved note body')
  })
  await act(async () => { vi.advanceTimersByTime(600) })
  expect(patches).toEqual([{ title: 'Saved Title', content_md: 'Saved note body', base_version: 1 }])

  // Advancing past debounce must not trigger a second PATCH
  await act(async () => { vi.advanceTimersByTime(2000) })
  expect(patches).toHaveLength(1)

  // TYPE switching in top bar saves immediately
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
  await act(async () => { vi.advanceTimersByTime(420) })
  expect(container.querySelector('.modal')).toBeNull()
  expect(patches).toEqual([{ title: 'Via Close Button', content_md: '', base_version: 1 }])
  await act(async () => { vi.advanceTimersByTime(1000) })
  expect(patches).toHaveLength(1)

  // 2. Close via backdrop click
  await click('Via Close Button')
  await act(async () => input(query<HTMLTextAreaElement>('.body-editor'), 'Via Backdrop'))
  await act(async () => { query<HTMLElement>('.modal-overlay').click() })
  await act(async () => { vi.advanceTimersByTime(420) })
  expect(container.querySelector('.modal')).toBeNull()
  expect(patches).toHaveLength(2)
  expect(patches[1]).toEqual({ title: 'Via Close Button', content_md: 'Via Backdrop', base_version: 2 })
  await act(async () => { vi.advanceTimersByTime(1000) })
  expect(patches).toHaveLength(2)

  // 3. Close via Escape key
  await click('Via Close Button')
  await act(async () => input(query<HTMLInputElement>('.detail-title'), 'Via Escape'))
  await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true })) })
  await act(async () => { vi.advanceTimersByTime(420) })
  expect(container.querySelector('.modal')).toBeNull()
  expect(patches).toHaveLength(3)
  expect(patches[2]).toEqual({ title: 'Via Escape', content_md: 'Via Backdrop', base_version: 3 })
  await act(async () => { vi.advanceTimersByTime(1000) })
  expect(patches).toHaveLength(3)

  // 4. Close via Android hardware back button
  await click('Via Escape')
  await act(async () => input(query<HTMLTextAreaElement>('.body-editor'), 'Via Android Back'))
  await back()
  await act(async () => { vi.advanceTimersByTime(420) })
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
  await act(async () => { vi.advanceTimersByTime(420) })
  expect(container.querySelector('.modal')).toBeNull()

  // Close untouched via backdrop
  await click('Clean Title')
  await act(async () => { query<HTMLElement>('.modal-overlay').click() })
  await act(async () => { vi.advanceTimersByTime(420) })
  expect(container.querySelector('.modal')).toBeNull()

  // Close untouched via Escape
  await click('Clean Title')
  await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true })) })
  await act(async () => { vi.advanceTimersByTime(420) })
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
  expect(query('.migrate-modal .migrate-eyebrow').textContent).toBe('Move forward')
  expect(query('.migrate-modal h2.migrate-entry-title').textContent).toBe('Open Sub')
  await act(async () => { container.querySelectorAll<HTMLButtonElement>('.migrate-quick-btn')[1].click() })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 450)) })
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

it('skips in-app update auto-checks on web while displaying version row in Connection settings', async () => {
  android.isNative.mockReturnValue(false)
  android.platform.mockReturnValue('web')
  const server = serve()
  await act(async () => root.render(<App />))
  expect(server.requests('/api/app/update')).toHaveLength(0)

  await click('Connection settings')
  expect(query('.settings-update').textContent).toContain('Version')
  expect(query('.settings-update').textContent).toContain('Check updates')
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
  expect(query('.settings-update').textContent).toContain('v1.3.0')

  // Manual check -> Up to date
  await click('Check updates')
  expect(query('.settings-update .update-status').textContent).toBe('Up to date')

  // Manual check -> Error feedback
  mode = 'error'
  await click('Check updates')
  expect(query('.settings-update .error').textContent).toContain('Update server error')

  // Manual check -> Available opens UpdateModal
  mode = 'available'
  await click('Check updates')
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
  await act(async () => { vi.advanceTimersByTime(420) })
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

    // 4. Swipe in Week view, then first tap on + FAB (no native click) opens New entry drawer
    await swipeNext()
    await tapNoClick(button('New entry'), 4)
    expect(query('.new-entry-drawer')).not.toBeNull()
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

  const selectCustomDate = async (isoDate: string) => {
    const [yr, mo] = isoDate.split('-').map(Number)
    expect(container.querySelectorAll('.migrate-modal select')).toHaveLength(0)
    if (!container.querySelector('[data-migrate-view="calendar"]')) {
      await act(async () => { query<HTMLButtonElement>('.migrate-date-trigger').click() })
    }
    const targetYm = yr * 12 + (mo - 1)
    for (let guard = 0; guard < 36; guard++) {
      const label = query('.migrate-cal-month-label').textContent ?? ''
      const [curY, curM] = label.split('·').map(part => Number(part.trim()))
      const curYm = curY * 12 + (curM - 1)
      if (curYm === targetYm) break
      const navLabel = curYm < targetYm ? 'Next month' : 'Previous month'
      await act(async () => { query<HTMLButtonElement>(`.migrate-cal-nav [aria-label="${navLabel}"]`).click() })
    }
    await act(async () => { query<HTMLButtonElement>(`.migrate-cal-day[data-calendar-date="${isoDate}"]`).click() })
    await act(async () => { query<HTMLButtonElement>('.migrate-date-apply').click() })
    if (container.querySelector('[data-migrate-view="calendar"]')) {
      await act(async () => { query<HTMLButtonElement>('.migrate-cal-back').click() })
    }
  }

  // 1. For a normal open entry on Today, Today quick button, Today row, and Choose date for Today are all blocked
  await swipeMigrate('open-today')
  expect(container.querySelectorAll<HTMLButtonElement>('.migrate-quick-btn')[0].disabled).toBe(true)
  const openTodayItem = container.querySelector<HTMLButtonElement>(`.migrate-item[data-target-key="${day}"]`)!
  expect(openTodayItem.disabled).toBe(true)
  expect(openTodayItem.querySelector('.migrate-tag')?.textContent).toBe('Current')
  await selectCustomDate(day)
  expect(calls).toHaveLength(0)
  expect(query('.migrate-custom-hint').textContent).toContain('Already on this date')
  await click('Close')

  // 2. For a forwarded entry moved from Today (Dec 11) -> Dec 15:
  //    - Dec 15 (active copy) is disabled with Current tag (and blocked in Choose date)
  //    - Today quick button (Dec 11), Dec 11 row in week list, and Choose date for Dec 11 are ENABLED
  await act(async () => { query<HTMLButtonElement>('.archive-tab-moved').click() })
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
  await selectCustomDate(targetDay)
  expect(container.querySelector('.reassign-modal')).toBeNull()
  expect(query('.migrate-custom-hint').textContent).toContain('Already on this date')

  // Choose date allows selecting origin (Dec 11), clears hint, and opens return-to-origin confirm modal
  await selectCustomDate(day)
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
  // Confirm modal fades out (140ms) and MoveForward drawer slides down (200ms) instead of 0ms hard unmount
  expect(container.querySelector('.confirm-overlay')?.classList.contains('is-closing')).toBe(true)
  expect(container.querySelector('.migrate-modal')?.classList.contains('is-closing')).toBe(true)
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 260)) })
  expect(container.querySelector('.confirm-overlay')).toBeNull()
  expect(container.querySelector('.migrate-modal')).toBeNull()
  // Restored entry is now back in the active entry list
  expect(Array.from(container.querySelectorAll('.entry-list > .entry-container .entry-text span')).map(el => el.textContent))
    .toContain('Moved Away')

  // 3. When forwarded target was deleted, both Today (origin) and the deleted date remain enabled
  if (!container.querySelector('.archive-slot-moved')) {
    await act(async () => { query<HTMLButtonElement>('.archive-tab-moved').click() })
  }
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

  // 1. Freshly opened with no edits -> no giant Save brick; silent background autosave ready
  expect(container.querySelector('.modal button.primary')).toBeNull()

  // 2. Edit title -> background autosave triggers at 600ms
  await act(async () => input(query<HTMLInputElement>('.detail-title'), 'Edited silently'))
  await act(async () => { vi.advanceTimersByTime(600) })
  expect(patches).toEqual([{ title: 'Edited silently', content_md: 'Start', base_version: 1 }])
  expect(resolvers).toHaveLength(1)

  // 3. Background autosave completes silently -> draft cleared
  current = { ...current, title: 'Edited silently', version: 2 }
  await act(async () => { resolvers[0](json(current)) })
  expect(drafts('entry')).toHaveLength(0)

  // 4. Blur autosave also runs silently
  const editor = query<HTMLTextAreaElement>('.body-editor')
  await act(async () => {
    editor.focus()
    input(editor, 'Body updated on blur')
    editor.blur()
  })
  expect(patches).toHaveLength(2)
  current = { ...current, content_md: 'Body updated on blur', version: 3 }
  await act(async () => { resolvers[1](json(current)) })
  expect(drafts('entry')).toHaveLength(0)

  // 5. If background autosave fails, error alert with Retry button appears
  await act(async () => input(editor, 'Second wave'))
  failNextPatch = true
  await act(async () => { vi.advanceTimersByTime(600) })
  expect(patches).toHaveLength(3)
  expect(query('.modal [role=alert]').textContent).toContain('Unable to save entry')
  expect(button('Retry')).toBeTruthy()

  // Reverting back to the exact server value when no request is in flight clears the stale error alert
  await act(async () => input(editor, 'Body updated on blur'))
  expect(container.querySelector('.modal [role=alert]')).toBeNull()
  expect(drafts('entry')).toHaveLength(0)

  // Re-edit and trigger another failure, then click Retry to recover
  await act(async () => input(editor, 'Second wave'))
  failNextPatch = true
  await act(async () => { vi.advanceTimersByTime(600) })
  expect(patches).toHaveLength(4)
  expect(query('.modal [role=alert]').textContent).toContain('Unable to save entry')
  await click('Retry')
  expect(patches).toHaveLength(5)
  current = { ...current, content_md: 'Second wave', version: 4 }
  await act(async () => { resolvers[2](json(current)) })
  expect(container.querySelector('.modal [role=alert]')).toBeNull()
  expect(drafts('entry')).toHaveLength(0)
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

  // 5. PATCH #2 resolves -> server and UI both hold 'Original' at v3
  current = { ...current, title: 'Original', version: 3 }
  await act(async () => { resolvers[1](json(current)) })
  expect(titleInput().value).toBe('Original')
  expect(drafts('entry')).toHaveLength(0)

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

  // 7. Closing after autosave requires no extra PATCH
  expect(patches).toHaveLength(4)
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

  // Online calm state on Journal hides green dot & Synced text, showing subtle menu icon that opens Connection settings
  const syncBtn = button('Connection settings')
  expect(syncBtn.classList.contains('is-calm')).toBe(true)
  expect(syncBtn.querySelector('.chromeless-menu-icon')).not.toBeNull()
  expect(syncBtn.textContent).not.toContain('Synced')
  await click('Connection settings')
  expect(query('.modal h2')?.textContent).toBe('Connection')
  expect(query('.bottom-drawer [data-drawer-handle]')).not.toBeNull()
  await click('Close')
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 450)) })
  expect(query('.modal')).toBeNull()

  // Direct single-click switch to Habits Cover (no drawer)
  await click('Habits')
  expect(button('Habits').classList.contains('is-active')).toBe(true)
  expect(button('Habits').getAttribute('aria-current')).toBe('page')
  expect(button('Journal').classList.contains('is-active')).toBe(false)
  expect(query('.hl-title')?.textContent).toBe('December 11')
  expect(query('.hl-subtitle')?.textContent).toBe('Friday · 2026')
  expect(query('.hl-add-btn')).toBeNull()

  // Calm menu button on Habits Cover opens Connection settings and closing keeps Habits active
  expect(button('Connection settings').querySelector('.chromeless-menu-icon')).not.toBeNull()
  await click('Connection settings')
  expect(query('.modal h2')?.textContent).toBe('Connection')
  await click('Close')
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 450)) })
  expect(query('.modal')).toBeNull()
  expect(button('Habits').classList.contains('is-active')).toBe(true)

  // Offline / connecting state: sync button stays clickable on both pages
  holdEvents = true
  await click('Connection settings')
  await act(async () => input(query('input[type=url]'), 'http://offline.example'))
  await click('Save')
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
  await click('Save')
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

it('slides the pure CSS 4-column warm-gold bottom-nav indicator via translateX(idx * 100%) across Day, Week, Month, and Year', async () => {
  const badges = { day: 2, week: 0, month: 3, year: 1 }
  serve({
    route: url => {
      if (url.pathname === '/api/badges') return json(badges)
    },
  })
  await act(async () => root.render(<App />))
  const nav = query<HTMLElement>('.bottom-nav')
  const buttons = Array.from(nav.querySelectorAll<HTMLButtonElement>('button'))
  expect(buttons).toHaveLength(4)

  const indicator = query<HTMLElement>('.bottom-nav-indicator')
  expect(nav.classList.contains('has-indicator')).toBe(true)
  expect(indicator.dataset.activeIndex).toBe('0')
  expect(indicator.style.transform).toBe('translateX(0%)')

  await act(async () => { buttons[1].click() })
  expect(indicator.dataset.activeIndex).toBe('1')
  expect(indicator.style.transform).toBe('translateX(100%)')

  await act(async () => { buttons[2].click() })
  expect(indicator.dataset.activeIndex).toBe('2')
  expect(indicator.style.transform).toBe('translateX(200%)')

  await act(async () => { buttons[3].click() })
  expect(indicator.dataset.activeIndex).toBe('3')
  expect(indicator.style.transform).toBe('translateX(300%)')
})

it('shows immediate tactile check-off, holds 220ms, dissolves in-place over 210ms into collapsed COMPLETED with warm-gold glow, and rolls back cleanly on error', async () => {
  vi.useFakeTimers()
  const items = [entry('t1', 'First task'), entry('t2', 'Second task')]
  let failId: string | null = null
  serve({
    initialEntries: items,
    route: (url, request) => {
      if (url.pathname.startsWith('/api/entries/') && request.method === 'PATCH') {
        const id = url.pathname.split('/').pop()!
        if (id === failId) return json({ error: 'Server rejected' }, 500)
        const target = items.find(i => i.id === id)
        if (target) target.status = JSON.parse(String(request.body)).status
        return json(target)
      }
    },
  })

  await act(async () => root.render(<App />))
  const markBtns = () => Array.from(container.querySelectorAll<HTMLButtonElement>('.entry-list .entry-mark'))
  expect(markBtns()).toHaveLength(2)

  // Check off First task -> stays in active list in 'checking' phase with tactile pop immediately
  await act(async () => { markBtns()[0].click() })
  const firstContainer = container.querySelector<HTMLElement>('.entry-list [data-entry-id="t1"]')!
  expect(firstContainer).not.toBeNull()
  expect(firstContainer.dataset.completing).toBe('checking')
  expect(firstContainer.querySelector('.entry-row')?.classList.contains('is-check-pop')).toBe(true)
  expect(firstContainer.querySelector('.lucide-square-check')).not.toBeNull()
  expect(container.querySelector('.fold-completed')).toBeNull()

  // At 220ms -> transitions to in-place 'dissolving' phase (no fly-off)
  await act(async () => { vi.advanceTimersByTime(220) })
  expect(firstContainer.dataset.completing).toBe('dissolving')
  expect(firstContainer.classList.contains('is-dissolving')).toBe(true)

  // At 430ms total (220ms hold + 210ms dissolve) -> settled into collapsed Completed archive tab with 480ms warm-gold glow
  await act(async () => { vi.advanceTimersByTime(210) })
  expect(container.querySelector('.entry-list [data-entry-id="t1"]')).toBeNull()
  const completedTab = container.querySelector<HTMLButtonElement>('.archive-tab-completed')!
  expect(completedTab.getAttribute('aria-selected')).toBe('false')
  expect(completedTab.textContent).toBe('Completed1')
  expect(completedTab.dataset.foldHighlighted).toBe('true')

  // Warm-gold glow clears after 480ms
  await act(async () => { vi.advanceTimersByTime(480) })
  expect(completedTab.dataset.foldHighlighted).toBeUndefined()

  // Failure rollback on Second task -> immediately exits completing state and stays open
  failId = 't2'
  await act(async () => { container.querySelector<HTMLButtonElement>('.entry-list [data-entry-id="t2"] .entry-mark')!.click() })
  const secondContainer = container.querySelector<HTMLElement>('.entry-list [data-entry-id="t2"]')!
  expect(secondContainer.dataset.completing).toBeUndefined()
  expect(secondContainer.querySelector('.lucide-square')).not.toBeNull()
  expect(query('.notice').textContent).toContain('Server rejected')
})

it('animates Journal habit pill pure luminous progress ring without halo ripple, retains original icon, and reverses cleanly on undo', async () => {
  vi.useFakeTimers()
  let count = 0
  serve({
    route: (url, request) => {
      if (url.pathname === '/api/habits') {
        return json([{
          id: 'h1', name: 'Hydrate', archived: 0, color: '#6d839e', daily_goal: 2, count, repeat_days: '[1,2,3,4,5,6,7]', icon: 'droplets',
        }])
      }
      if (url.pathname.startsWith('/api/habits/h1/logs/') && request.method === 'PUT') {
        count = JSON.parse(String(request.body)).count
        return json({ habit_id: 'h1', date: day, count })
      }
    },
  })

  await act(async () => root.render(<App />))
  const pill = () => query<HTMLButtonElement>('.habit-pills button')
  const ring = () => pill().querySelector<HTMLElement>('.ring')!
  const progressCircle = () => ring().querySelector<SVGCircleElement>('.ring-progress')!

  // Initial 0/2: empty arc, original droplets icon visible (no checkmark, no halo ripple), luminous Hydrate blue
  expect(ring().dataset.progress).toBe('0')
  expect(ring().dataset.complete).toBe('false')
  expect(ring().querySelector('.ring-ripple')).toBeNull()
  expect(progressCircle().classList.contains('is-empty')).toBe(true)
  expect(ring().querySelector('.ring-check')).toBeNull()
  expect(ring().querySelector('.ring-icon .lucide-droplets')).not.toBeNull()
  expect(ring().querySelector('.ring-icon')?.classList.contains('is-complete')).toBe(false)
  expect(pill().classList.contains('is-complete')).toBe(false)

  // First tap: 0/2 -> 1/2 (half arc clockwise, still incomplete)
  await act(async () => { pill().click() })
  expect(pill().classList.contains('is-tapped')).toBe(true)
  expect(ring().dataset.progress).toBe('0.5')
  expect(ring().dataset.complete).toBe('false')
  expect(progressCircle().classList.contains('is-empty')).toBe(false)
  const fullC = Number(progressCircle().getAttribute('stroke-dasharray'))
  expect(Number(progressCircle().getAttribute('stroke-dashoffset'))).toBeCloseTo(fullC * 0.5, 1)

  // Second tap: 1/2 -> 2/2 (full arc, no ripple halo, original icon stays and highlights, pill gets is-complete)
  await act(async () => { pill().click() })
  expect(ring().dataset.progress).toBe('1')
  expect(ring().dataset.complete).toBe('true')
  expect(ring().querySelector('.ring-ripple')).toBeNull()
  expect(Number(progressCircle().getAttribute('stroke-dashoffset'))).toBe(0)
  expect(ring().querySelector('.ring-check')).toBeNull()
  expect(ring().querySelector('.ring-icon .lucide-droplets')).not.toBeNull()
  expect(ring().querySelector('.ring-icon')?.classList.contains('is-complete')).toBe(true)
  expect(pill().classList.contains('is-complete')).toBe(true)

  // Third tap (undo): 2/2 -> 0/2 (arc reverses smoothly, icon softens back)
  await act(async () => { pill().click() })
  expect(ring().dataset.progress).toBe('0')
  expect(ring().dataset.complete).toBe('false')
  expect(ring().querySelector('.ring-icon')?.classList.contains('is-complete')).toBe(false)
  expect(pill().classList.contains('is-complete')).toBe(false)
  expect(Number(progressCircle().getAttribute('stroke-dashoffset'))).toBeCloseTo(fullC, 1)
})

it('anchors top nav and masthead when switching between Journal and Habits while sliding stage and docking bottom controls', async () => {
  serve()
  await act(async () => root.render(<App />))

  // Initial mount: Journal stage has no directional enter animation; bottom nav and FAB are visible
  expect(query('[data-view-stage="journal"]').classList.contains('is-enter-from-left')).toBe(false)
  expect(query('.date-nav').closest('[data-view-stage]')).toBeNull()
  expect(query('.bottom-nav').classList.contains('is-hidden')).toBe(false)
  expect(query('.add-button').classList.contains('is-hidden')).toBe(false)

  // Switch to Habits: masthead stays outside view-stage, stage enters from right, bottom controls sink/hide & become inert
  await click('Habits')
  const habitsStage = query('[data-view-stage="habits"]')
  expect(habitsStage.classList.contains('is-enter-from-right')).toBe(true)
  expect(query('.hl-masthead').closest('[data-view-stage]')).toBeNull()
  expect(query('.bottom-nav').classList.contains('is-hidden')).toBe(true)
  expect(query('.bottom-nav').hasAttribute('inert')).toBe(true)
  expect(query('.add-button').classList.contains('is-hidden')).toBe(true)
  expect(query('.add-button').hasAttribute('inert')).toBe(true)

  // Switch back to Journal: stage enters from left, bottom controls rise back up and become interactive
  await click('Journal')
  const journalStage = query('[data-view-stage="journal"]')
  expect(journalStage.classList.contains('is-enter-from-left')).toBe(true)
  expect(query('.date-nav').closest('[data-view-stage]')).toBeNull()
  expect(query('.bottom-nav').classList.contains('is-hidden')).toBe(false)
  expect(query('.bottom-nav').hasAttribute('inert')).toBe(false)
  expect(query('.add-button').classList.contains('is-hidden')).toBe(false)
  expect(query('.add-button').hasAttribute('inert')).toBe(false)
})

it('applies unified BottomDrawer with grab handle and interactive pull-down dismiss/snap-back to both NewEntry and Detail', async () => {
  vi.useFakeTimers()
  const item = entry('d1', 'Drawer Task')
  serve({ initialEntries: [item] })
  await act(async () => root.render(<App />))

  const dispatchPointer = (target: EventTarget, type: string, clientY: number, timeStamp = 0) => {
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
    if (timeStamp > 0) Object.defineProperty(ev, 'timeStamp', { value: timeStamp })
    target.dispatchEvent(ev)
  }

  // 1. NewEntry drawer: handle present with touch-action: none, upward drag clamps at 0, short drag (<64px) snaps back, >=64px closes after 420ms
  await click('New entry')
  const newDrawer = query<HTMLElement>('.bottom-drawer')
  const newHandle = query<HTMLElement>('[data-drawer-handle]')
  expect(newHandle.querySelector('.drawer-handle-bar')).not.toBeNull()
  expect(newHandle.style.touchAction).toBe('none')

  // Upward drag locks at 0px
  act(() => {
    dispatchPointer(newHandle, 'pointerdown', 200, 100)
    dispatchPointer(document, 'pointermove', 160, 140)
  })
  expect(newDrawer.style.transform).toBe('translate3d(0, 0px, 0)')

  // Drag down 45px (<64px) and release slowly -> snaps back and stays open
  act(() => {
    dispatchPointer(document, 'pointermove', 245, 500)
  })
  expect(newDrawer.style.transform).toBe('translate3d(0, 45px, 0)')
  act(() => {
    dispatchPointer(document, 'pointerup', 245, 550)
  })
  expect(newDrawer.classList.contains('is-closing')).toBe(false)
  expect(container.querySelector('.bottom-drawer')).not.toBeNull()

  // Drag down 70px (>=64px) and release -> enters closing animation from 70px without jumping and unmounts after 260ms
  act(() => {
    dispatchPointer(newHandle, 'pointerdown', 200, 600)
    dispatchPointer(document, 'pointermove', 270, 700)
    dispatchPointer(document, 'pointerup', 270, 720)
  })
  expect(newDrawer.classList.contains('is-closing')).toBe(true)
  expect(newDrawer.style.getPropertyValue('--drawer-start-y')).toBe('70px')
  expect(container.querySelector('.bottom-drawer')).not.toBeNull()
  await act(async () => { vi.advanceTimersByTime(260) })
  expect(container.querySelector('.bottom-drawer')).toBeNull()

  // 2. Detail drawer: handle present, input/scrolled-content does not trigger drag, fast downward flick closes
  await click('Drawer Task')
  const detailDrawer = query<HTMLElement>('.bottom-drawer')
  const detailHandle = query<HTMLElement>('[data-drawer-handle]')
  expect(detailHandle.querySelector('.drawer-handle-bar')).not.toBeNull()

  // Dragging starting on an input must NOT initiate drawer drag
  const titleInput = query<HTMLInputElement>('.detail-title')
  act(() => {
    dispatchPointer(titleInput, 'pointerdown', 200, 1000)
    dispatchPointer(document, 'pointermove', 320, 1050)
    dispatchPointer(document, 'pointerup', 320, 1060)
  })
  expect(detailDrawer.classList.contains('is-closing')).toBe(false)

  // Dragging on body when scrollTop > 0 must NOT initiate drawer drag
  Object.defineProperty(detailDrawer, 'scrollTop', { configurable: true, value: 40 })
  act(() => {
    dispatchPointer(detailDrawer, 'pointerdown', 200, 1100)
    dispatchPointer(document, 'pointermove', 320, 1150)
    dispatchPointer(document, 'pointerup', 320, 1160)
  })
  expect(detailDrawer.classList.contains('is-closing')).toBe(false)

  // Fast downward flick on handle (40px in 40ms -> 1.0 px/ms >= 0.5) closes drawer after 260ms
  act(() => {
    dispatchPointer(detailHandle, 'pointerdown', 200, 1200)
    dispatchPointer(document, 'pointermove', 240, 1240)
    dispatchPointer(document, 'pointerup', 240, 1240)
  })
  expect(detailDrawer.classList.contains('is-closing')).toBe(true)
  await act(async () => { vi.advanceTimersByTime(260) })
  expect(container.querySelector('.bottom-drawer')).toBeNull()
})

it('aligns Year symmetrically on equal 4-column bottom-nav track and slides segmented type indicator with quiet empty validation in New entry', async () => {
  serve()
  await act(async () => root.render(<App />))

  // 1. Symmetric Year alignment on pure CSS 4-column track
  const nav = query<HTMLElement>('.bottom-nav')
  const buttons = Array.from(nav.querySelectorAll<HTMLButtonElement>('button'))
  await act(async () => { buttons[3].click() })
  const indicator = query<HTMLElement>('.bottom-nav-indicator')
  expect(indicator.dataset.activeIndex).toBe('3')
  expect(indicator.style.transform).toBe('translateX(300%)')

  // 2. New entry form: noValidate, disabled footer Add action on empty, quiet border hint on empty submit, segmented indicator slides
  await click('New entry')
  const form = query<HTMLFormElement>('.bottom-drawer form')
  expect(form.noValidate).toBe(true)
  const submitBtn = query<HTMLButtonElement>('.bottom-drawer .drawer-footer-save')
  expect(submitBtn.disabled).toBe(true)

  const segIndicator = query<HTMLElement>('.bottom-drawer .segmented-indicator')
  expect(segIndicator.dataset.segIndex).toBe('0')
  await click('Note')
  expect(segIndicator.dataset.segIndex).toBe('1')
  await click('Event')
  expect(segIndicator.dataset.segIndex).toBe('2')

  // Submitting empty form quietly highlights input without native validation popup
  await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
  const titleInput = query<HTMLInputElement>('.bottom-drawer input')
  expect(titleInput.classList.contains('is-invalid-quiet')).toBe(true)
  await act(async () => input(titleInput, 'Quietly valid'))
  expect(titleInput.classList.contains('is-invalid-quiet')).toBe(false)
  expect(submitBtn.disabled).toBe(false)
})

it('uses 1x directional dissolve for Move forward (keeping fold collapsed unless manually open), symmetric Restore with empty-fold collapse reset, and zero-flicker Cancel/Delete', async () => {
  vi.useFakeTimers()
  const items: Entry[] = [
    entry('m-future', 'Move Future'),
    entry('m-past', 'Move Past'),
    entry('c1', 'Cancel Me'),
    entry('del1', 'Delete Me'),
  ]
  const migrated: Array<{ id: string; scope: string; scope_key: string }> = []
  serve({
    initialEntries: items,
    route: (url, request) => {
      if (url.pathname === '/api/entries' && (!request.method || request.method === 'GET')) {
        return json(items.filter(i => !i.deleted_at))
      }
      if (url.pathname.endsWith('/migrate') && request.method === 'POST') {
        const id = url.pathname.split('/')[3]
        const body = JSON.parse(String(request.body))
        migrated.push({ id, ...body })
        const target = items.find(i => i.id === id)
        if (target) {
          target.status = 'migrated'
          target.forwarded_to = { id: `${id}-copy`, scope: body.scope, scope_key: body.scope_key, status: 'open' }
        }
        return json({ id: `${id}-copy` }, 201)
      }
      if (url.pathname.startsWith('/api/entries/') && request.method === 'PATCH') {
        const id = url.pathname.split('/').pop()!
        const body = JSON.parse(String(request.body))
        const target = items.find(i => i.id === id)
        if (target && body.status) target.status = body.status
        return json(target)
      }
      if (url.pathname.startsWith('/api/entries/') && request.method === 'DELETE') {
        const id = url.pathname.split('/').pop()!
        const target = items.find(i => i.id === id)
        if (target) target.deleted_at = Date.now()
        return json({})
      }
    },
  })

  await act(async () => root.render(<App />))

  // 1. Move Future: 260ms drawer close + 40ms pause -> 210ms move-future (+14px dissolve) -> MOVED FORWARD stays collapsed with warm-gold highlight (480ms)
  await swipeMigrate('m-future')
  expect(query('.migrate-modal.bottom-drawer [data-drawer-handle]')).not.toBeNull()
  const futureNextDayBtn = container.querySelectorAll<HTMLButtonElement>('.migrate-quick-btn')[1]
  await act(async () => { futureNextDayBtn.click() })
  expect(query('.migrate-modal.bottom-drawer').classList.contains('is-closing')).toBe(true)
  expect(migrated).toHaveLength(0)
  await act(async () => { vi.advanceTimersByTime(260) })
  expect(container.querySelector('.migrate-modal')).toBeNull()
  await act(async () => { vi.advanceTimersByTime(40) })
  const movingFutureRow = query<HTMLElement>('[data-entry-id="m-future"]')
  expect(movingFutureRow.dataset.exiting).toBe('move-future')
  // Frozen snapshot prevents forwarded badge from popping in mid-dissolve
  expect(movingFutureRow.querySelector('.forwarded-badge')).toBeNull()
  expect(migrated).toEqual([{ id: 'm-future', scope: 'day', scope_key: nextDay }])
  await act(async () => { vi.advanceTimersByTime(210) })
  expect(container.querySelector('.entry-list [data-entry-id="m-future"]')).toBeNull()
  const movedTab = query<HTMLButtonElement>('.archive-tab-moved')
  expect(movedTab.getAttribute('aria-selected')).toBe('false')
  expect(movedTab.textContent).toBe('Moved1')
  expect(movedTab.dataset.foldHighlighted).toBe('true')

  // 2. Move Past while Moved tab is manually expanded -> -14px dissolve -> lands with symmetric relay-enter (240ms) and +1 digit roll
  await act(async () => { movedTab.click() })
  await swipeMigrate('m-past')
  const setCustomDay = async (yr: number, mo: number, dy: number) => {
    const iso = `${yr}-${String(mo).padStart(2, '0')}-${String(dy).padStart(2, '0')}`
    await act(async () => { query<HTMLButtonElement>('.migrate-date-trigger').click() })
    const targetYm = yr * 12 + (mo - 1)
    for (let guard = 0; guard < 36; guard++) {
      const label = query('.migrate-cal-month-label').textContent ?? ''
      const [curY, curM] = label.split('·').map(part => Number(part.trim()))
      const curYm = curY * 12 + (curM - 1)
      if (curYm === targetYm) break
      const navLabel = curYm < targetYm ? 'Next month' : 'Previous month'
      await act(async () => { query<HTMLButtonElement>(`.migrate-cal-nav [aria-label="${navLabel}"]`).click() })
    }
    await act(async () => { query<HTMLButtonElement>(`.migrate-cal-day[data-calendar-date="${iso}"]`).click() })
    expect(query('.migrate-date-trigger').textContent).toBe('2026 · 12 · 9 · Wed')
    await act(async () => { query<HTMLButtonElement>('.migrate-date-apply').click() })
  }
  await setCustomDay(2026, 12, 9)
  await act(async () => { vi.advanceTimersByTime(260 + 40) })
  expect(query<HTMLElement>('[data-entry-id="m-past"]').dataset.exiting).toBe('move-past')
  await act(async () => { vi.advanceTimersByTime(210) })
  expect(container.querySelector('.archive-tab-moved')?.textContent).toBe('Moved2')
  expect(container.querySelector<HTMLElement>('.archive-slot-moved [data-entry-id="m-past"]')?.dataset.relayEnter).toBe('true')
  expect(container.querySelector('.archive-tab-moved .fold-count-slot')?.classList.contains('is-rolling-up')).toBe(true)
  await act(async () => { vi.advanceTimersByTime(240) })
  expect(container.querySelector<HTMLElement>('.archive-slot-moved [data-entry-id="m-past"]')?.dataset.relayEnter).toBeUndefined()

  // 3. Cancel: holds 220ms (no gold checkmark), then dissolves in-place 210ms into collapsed Cancelled tab
  const cancelRow = query<HTMLElement>('[data-entry-id="c1"] .gesture-row')
  await act(async () => {
    swipePointer(cancelRow, 'pointerdown', 0, 100)
    swipePointer(document as unknown as HTMLElement, 'pointermove', 80, 120)
    swipePointer(document as unknown as HTMLElement, 'pointerup', 80, 130)
  })
  await act(async () => { query<HTMLButtonElement>('[data-entry-id="c1"] .action-cancel').click() })
  expect(query<HTMLElement>('[data-entry-id="c1"]').dataset.exiting).toBe('cancelling')
  expect(query<HTMLElement>('[data-entry-id="c1"]').classList.contains('is-dissolving')).toBe(false)
  expect(query<HTMLElement>('[data-entry-id="c1"]').querySelector('.lucide-square-check')).toBeNull()
  await act(async () => { vi.advanceTimersByTime(220) })
  expect(query<HTMLElement>('[data-entry-id="c1"]').classList.contains('is-dissolving')).toBe(true)
  await act(async () => { vi.advanceTimersByTime(210) })
  const cancelledTab = query<HTMLButtonElement>('.archive-tab-cancelled')
  expect(cancelledTab.getAttribute('aria-selected')).toBe('false')
  expect(cancelledTab.textContent).toBe('Cancelled1')

  // 4. Restore last item from Cancelled: swipe isolated from timeline;
  //    150ms restore-hold (snaps back to 0px & hides swipe-actions slot) -> 210ms in-place restore-dissolve ->
  //    lands at bottom of active list with delayed in-place restore-enter (70ms delay + 220ms reveal = 290ms)
  await act(async () => { cancelledTab.click() })
  const cancelledSlot = query<HTMLElement>('.archive-slot-cancelled')
  const cancelledRow = cancelledSlot.querySelector<HTMLElement>('[data-entry-id="c1"] .gesture-row')!
  const main = query<HTMLElement>('[data-timeline]')
  await act(async () => {
    swipePointer(cancelledRow, 'pointerdown', 0, 200)
    swipePointer(document as unknown as HTMLElement, 'pointermove', 80, 220)
    expect(main.style.transform).toBe('')
    swipePointer(document as unknown as HTMLElement, 'pointerup', 80, 230)
  })
  expect(shownDate()).toBe('December 11')
  await act(async () => { cancelledSlot.querySelector<HTMLButtonElement>('.action-restore')!.click() })
  const restoringNode = cancelledSlot.querySelector<HTMLElement>('[data-entry-id="c1"]')!
  expect(restoringNode.dataset.exiting).toBe('restore-hold')
  expect(restoringNode.querySelector<HTMLElement>('.gesture-row')?.style.transform).toBe('translateX(0px)')
  expect(restoringNode.querySelector<HTMLElement>('.swipe-viewport')?.dataset.motionActive).toBe('true')
  await act(async () => { vi.advanceTimersByTime(150) })
  expect(restoringNode.dataset.exiting).toBe('restore-dissolve')
  expect(restoringNode.classList.contains('is-restore-dissolve')).toBe(true)
  await act(async () => { vi.advanceTimersByTime(210) })
  // Cancelled tab stays visible without "0" (dimmed/disabled) and open state resets to collapsed
  const emptyCancelledTab = query<HTMLButtonElement>('.archive-tab-cancelled')
  expect(emptyCancelledTab.textContent).toBe('Cancelled')
  expect(emptyCancelledTab.disabled).toBe(true)
  expect(emptyCancelledTab.classList.contains('is-empty')).toBe(true)
  expect(emptyCancelledTab.getAttribute('aria-selected')).toBe('false')
  expect(container.querySelector('.archive-slot')).toBeNull()
  const activeIds = Array.from(container.querySelectorAll<HTMLElement>('.entry-list > .entry-container')).map(el => el.dataset.entryId)
  expect(activeIds.at(-1)).toBe('c1')
  const restoredActiveNode = query<HTMLElement>('.entry-list [data-entry-id="c1"]')
  expect(restoredActiveNode.dataset.restoreEnter).toBe('true')
  expect(restoredActiveNode.classList.contains('is-restore-entering')).toBe(true)
  expect(restoredActiveNode.classList.contains('is-relay-entering')).toBe(false)
  await act(async () => { vi.advanceTimersByTime(289) })
  expect(query<HTMLElement>('.entry-list [data-entry-id="c1"]').dataset.restoreEnter).toBe('true')
  await act(async () => { vi.advanceTimersByTime(1) })
  expect(query<HTMLElement>('.entry-list [data-entry-id="c1"]').dataset.restoreEnter).toBeUndefined()

  // Re-cancelling c1 proves Cancelled tab stayed reset to collapsed (not stuck open)
  const reCancelRow = query<HTMLElement>('[data-entry-id="c1"] .gesture-row')
  await act(async () => {
    swipePointer(reCancelRow, 'pointerdown', 0, 100)
    swipePointer(document as unknown as HTMLElement, 'pointermove', 80, 120)
    swipePointer(document as unknown as HTMLElement, 'pointerup', 80, 130)
  })
  await act(async () => { query<HTMLButtonElement>('[data-entry-id="c1"] .action-cancel').click() })
  await act(async () => { vi.advanceTimersByTime(220 + 210) })
  expect(query<HTMLButtonElement>('.archive-tab-cancelled').getAttribute('aria-selected')).toBe('false')

  // 5. Delete: immediately enters 'deleting', stays at exact original index (zero jump) and dissolves cleanly in 210ms without highlighting folds
  const delRow = query<HTMLElement>('[data-entry-id="del1"] .gesture-row')
  await act(async () => {
    swipePointer(delRow, 'pointerdown', 0, 300)
    swipePointer(document as unknown as HTMLElement, 'pointermove', -80, 320)
    swipePointer(document as unknown as HTMLElement, 'pointerup', -80, 330)
  })
  await act(async () => { query<HTMLButtonElement>('[data-entry-id="del1"] .action-delete').click() })
  expect(query<HTMLElement>('[data-entry-id="del1"]').dataset.exiting).toBe('deleting')
  expect(query<HTMLElement>('[data-entry-id="del1"]').classList.contains('is-dissolving')).toBe(true)
  await act(async () => { vi.advanceTimersByTime(210) })
  expect(container.querySelector('[data-entry-id="del1"]')).toBeNull()
})

it('isolates Move exit ghost strictly to the originating EntryList bucket in Week view (zero cross-day ghost clones)', async () => {
  vi.useFakeTimers()
  const items: Entry[] = [
    { ...entry('w-t1', 'Friday Task'), scope: 'day', scope_key: day },
    { ...entry('w-t2', 'Saturday Task'), scope: 'day', scope_key: nextDay },
  ]
  serve({
    initialEntries: items,
    route: (url, request) => {
      if (url.pathname === '/api/entries' && (!request.method || request.method === 'GET')) {
        return json(items)
      }
      if (url.pathname.endsWith('/migrate') && request.method === 'POST') {
        const id = url.pathname.split('/')[3]
        const body = JSON.parse(String(request.body))
        const target = items.find(i => i.id === id)
        if (target) {
          target.status = 'migrated'
          target.forwarded_to = { id: `${id}-copy`, scope: body.scope, scope_key: body.scope_key, status: 'open' }
        }
        return json({ id: `${id}-copy` }, 201)
      }
    },
  })

  await act(async () => root.render(<App />))
  // Switch to Week view (mounts ALL WEEK + 7 day EntryList instances simultaneously)
  const weekBtn = container.querySelector<HTMLButtonElement>('.bottom-nav button[data-drop-scope="week"]')!
  await act(async () => { weekBtn.click() })
  expect(container.querySelectorAll('.date-group')).toHaveLength(7)

  // Move Friday Task to next day
  await swipeMigrate('w-t1')
  const nextDayBtn = container.querySelectorAll<HTMLButtonElement>('.migrate-quick-btn')[1]
  await act(async () => { nextDayBtn.click() })
  await act(async () => { vi.advanceTimersByTime(260 + 40) })

  // Strictly ONE node with data-entry-id="w-t1" exists in the entire DOM, inside Friday's date-group only
  const matches = Array.from(container.querySelectorAll<HTMLElement>('[data-entry-id="w-t1"]'))
  expect(matches).toHaveLength(1)
  expect(matches[0].dataset.exiting).toBe('move-future')
  expect(matches[0].closest<HTMLElement>('[data-drop-key]')?.dataset.dropKey).toBe(day)
  // Pool and all other 6 days must have zero ghost clones
  expect(container.querySelector('.pool [data-entry-id="w-t1"]')).toBeNull()
  expect(container.querySelector(`.date-group[data-drop-key="${nextDay}"] [data-entry-id="w-t1"]`)).toBeNull()

  await act(async () => { vi.advanceTimersByTime(210) })
  const fridayGroup = container.querySelector<HTMLElement>(`.date-group[data-drop-key="${day}"]`)!
  expect(fridayGroup.querySelector('.month-archive-summary')?.textContent).toBe('›1')
})

it('animates BottomNav Day/Week/Month/Year scope transitions directionally while keeping top nav and bottom controls anchored', async () => {
  serve()
  await act(async () => root.render(<App />))

  const stage = () => query<HTMLElement>('[data-view-stage="journal"]')
  const scopeBtn = (s: string) => container.querySelector<HTMLButtonElement>(`.bottom-nav button[data-drop-scope="${s}"]`)!

  // Initial Day view: no directional enter class
  expect(stage().dataset.scope).toBe('day')
  expect(stage().classList.contains('is-enter-from-right')).toBe(false)
  expect(stage().classList.contains('is-enter-from-left')).toBe(false)

  // Day -> Week (rightward): enters from right
  await act(async () => { scopeBtn('week').click() })
  expect(stage().dataset.scope).toBe('week')
  expect(stage().classList.contains('is-enter-from-right')).toBe(true)
  expect(stage().classList.contains('is-enter-from-left')).toBe(false)

  // Week -> Year (rightward): enters from right
  await act(async () => { scopeBtn('year').click() })
  expect(stage().dataset.scope).toBe('year')
  expect(stage().classList.contains('is-enter-from-right')).toBe(true)

  // Year -> Month (leftward): enters from left
  await act(async () => { scopeBtn('month').click() })
  expect(stage().dataset.scope).toBe('month')
  expect(stage().classList.contains('is-enter-from-left')).toBe(true)
  expect(stage().classList.contains('is-enter-from-right')).toBe(false)

  // Month -> Day (leftward): enters from left; top nav, bottom nav, and FAB remain anchored outside view-stage
  await act(async () => { scopeBtn('day').click() })
  expect(stage().dataset.scope).toBe('day')
  expect(stage().classList.contains('is-enter-from-left')).toBe(true)
  expect(query('.chromeless-nav').closest('[data-view-stage]')).toBeNull()
  expect(query('.bottom-nav').closest('[data-view-stage]')).toBeNull()
  expect(query('.add-button').closest('[data-view-stage]')).toBeNull()
})

it('enforces centered Journal habit ring icon, smooth permanent arc transition, and borderless Daily Focus textarea on focus', async () => {
  const { readFileSync } = await import('node:fs')
  const { resolve } = await import('node:path')
  const css = readFileSync(resolve(process.cwd(), 'src/style.css'), 'utf8').replace(
    /@import\s+['"](\.\/[^'"]+)['"]\s*;/g,
    (_, rel: string) => readFileSync(resolve(process.cwd(), 'src', rel), 'utf8'),
  )

  // Ring icon centering (v1.5.5 grid structure) & SVG block display
  expect(css).toMatch(/\.ring\s*\{[^}]*position:\s*relative;[^}]*display:\s*grid;[^}]*place-items:\s*center;[^}]*width:\s*32px;[^}]*height:\s*32px;/s)
  expect(css).toMatch(/\.ring-icon\s*\{[^}]*display:\s*grid;[^}]*place-items:\s*center;[^}]*line-height:\s*1;[^}]*pointer-events:\s*none;/s)
  expect(css).toMatch(/\.ring-icon svg\s*\{[^}]*display:\s*block;[^}]*width:\s*14px;[^}]*height:\s*14px;/s)
  // Ring progress smooth sweep (340ms + 200ms opacity)
  expect(css).toMatch(/\.ring-progress\s*\{[^}]*stroke-dashoffset var\(--motion-ring\) var\(--ease-spring\),\s*opacity 200ms ease;/s)
  // Daily Focus textarea has no yellow focus outline/ring
  expect(css).toMatch(/\.focus-card textarea:focus,\s*\.focus-card textarea:focus-visible\s*\{[^}]*outline:\s*none;[^}]*border:\s*0;[^}]*box-shadow:\s*none;/s)
  expect(css).not.toContain('.focus-card textarea:focus-visible {\n  outline: 2px solid var(--gold)')
})

it('renders editorial-craft Day archive bar, borderless Daily Focus without sparkle, Month inline micro-summary, and Year 2x6 index matrix', async () => {
  const dayEntries: Entry[] = [
    entry('open1', 'Active task'),
    { ...entry('mov1', 'Moved task'), status: 'migrated', forwarded_to: { id: 't1', scope: 'day', scope_key: '2026-12-12', status: 'open' } },
    { ...entry('done1', 'Done task'), status: 'completed' },
    { ...entry('can1', 'Cancelled task'), status: 'cancelled' },
  ]
  const monthEntry: Entry = { ...entry('m-dec', 'December goal'), scope: 'month', scope_key: '2026-12' }
  serve({
    route: (url) => {
      if (url.pathname === '/api/entries') {
        const sc = url.searchParams.get('scope')
        if (sc === 'year') return json([monthEntry])
        return json(dayEntries)
      }
    },
  })
  await act(async () => root.render(<App />))

  // 1. Borderless Daily Focus has no Sparkle SVG
  expect(query('.focus-card .section-label svg')).toBeNull()

  // 2. Single-line archive bar strictly ordered Completed · Moved · Cancelled with plain-text rows (zero left marks)
  const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('.archive-tab'))
  expect(tabs.map(t => t.textContent)).toEqual(['Completed1', 'Moved1', 'Cancelled1'])
  expect(container.querySelectorAll('.archive-sep')).toHaveLength(2)
  // Opening from collapsed: no horizontal slide, underline fades in place (is-instant)
  await act(async () => { tabs[0].click() })
  expect(query('.archive-slot-completed .entry-mark')).toBeNull()
  expect(query('.archive-slot-completed').classList.contains('view-stage')).toBe(true)
  expect(query('.archive-slot-completed').classList.contains('is-enter-from-right')).toBe(false)
  expect(query('.archive-slot-completed').classList.contains('is-enter-from-left')).toBe(false)
  expect(query('.archive-underline').classList.contains('is-visible')).toBe(true)
  expect(query('.archive-underline').classList.contains('is-instant')).toBe(true)
  // Switching left-to-right (Completed -> Moved) reuses Journal/Habits view-stage is-enter-from-right and glides underline
  await act(async () => { tabs[1].click() })
  expect(container.querySelector('.archive-slot-completed')).toBeNull()
  expect(query('.archive-slot-moved .entry-mark')).toBeNull()
  expect(query('.archive-slot-moved .forwarded-target')?.textContent).toBe('Dec 12')
  expect(query('.archive-slot-moved').classList.contains('is-enter-from-right')).toBe(true)
  expect(query('.archive-slot-moved').classList.contains('is-enter-from-left')).toBe(false)
  expect(query('.archive-underline').classList.contains('is-instant')).toBe(false)
  // Switching right-to-left (Moved -> Completed) reuses view-stage is-enter-from-left and glides underline
  await act(async () => { tabs[0].click() })
  expect(query('.archive-slot-completed').classList.contains('is-enter-from-left')).toBe(true)
  expect(query('.archive-slot-completed').classList.contains('is-enter-from-right')).toBe(false)
  expect(query('.archive-underline').classList.contains('is-instant')).toBe(false)
  // Collapsing and reopening a different tab (Cancelled) fades underline in place (is-instant) with no horizontal slide
  await act(async () => { tabs[0].click() })
  expect(container.querySelector('.archive-slot')).toBeNull()
  await act(async () => { tabs[2].click() })
  expect(query('.archive-slot-cancelled').classList.contains('is-enter-from-right')).toBe(false)
  expect(query('.archive-slot-cancelled').classList.contains('is-enter-from-left')).toBe(false)
  expect(query('.archive-underline').classList.contains('is-visible')).toBe(true)
  expect(query('.archive-underline').classList.contains('is-instant')).toBe(true)
  // Rapid consecutive tab switches never produce a blank frame and keep archive-slot-viewport in sync
  await act(async () => {
    tabs[0].click()
    tabs[1].click()
    tabs[2].click()
    tabs[1].click()
  })
  expect(query('.archive-slot-viewport').dataset.archiveViewport).toBe('moved')
  expect(query('.archive-slot-moved')).not.toBeNull()
  await act(async () => { tabs[1].click() })
  expect(container.querySelector('.archive-slot')).toBeNull()
  expect(query('.archive-slot-viewport').classList.contains('is-closed')).toBe(true)

  // 3. Month view collapses archived items into faint monospace micro-summary (›1 ✓1 ×1) and expands in-place on click
  await click('Month')
  const todayMonthRow = container.querySelector<HTMLElement>(`.month-group[data-drop-key="${day}"]`)!
  const summaryBtn = todayMonthRow.querySelector<HTMLButtonElement>('.month-archive-summary')!
  expect(summaryBtn.textContent).toBe('›1✓1×1')
  expect(todayMonthRow.querySelector('.month-archive-slot')).toBeNull()
  await act(async () => { summaryBtn.click() })
  expect(todayMonthRow.querySelector('.month-archive-slot')).not.toBeNull()
  expect(todayMonthRow.querySelectorAll('.month-archive-slot .entry-mark')).toHaveLength(0)

  // 4. Year view renders compact 2x6 annual index matrix (12 cells), collapses empty ALL YEAR, and expands month with entries
  await click('Year')
  expect(query('.pool').classList.contains('is-collapsed')).toBe(true)
  const monthCells = Array.from(container.querySelectorAll<HTMLButtonElement>('.year-month-cell'))
  expect(monthCells).toHaveLength(12)
  const decCell = monthCells[11]
  expect(decCell.classList.contains('is-current-month')).toBe(true)
  expect(decCell.querySelector('.year-month-count')?.textContent).toBe('1')
  await act(async () => { decCell.click() })
  expect(query('.year-month-detail')).not.toBeNull()
  expect(query('.year-month-detail').textContent).toContain('December goal')
})

it('unifies NewEntry with SUB-ENTRIES creation on save and renders Connection drawer handle and symmetric topbar', async () => {
  const createdPayloads: Record<string, unknown>[] = []
  let seq = 0
  serve({
    initialEntries: [],
    route: (url, request) => {
      if (url.pathname === '/api/entries' && request.method === 'POST') {
        const body = JSON.parse(String(request.body)) as Record<string, unknown>
        createdPayloads.push(body)
        return json({ ...entry(`created-${++seq}`, String(body.title ?? '')), ...body })
      }
    },
  })
  await act(async () => root.render(<App />))

  // 1. Open NewEntry: unified head, title, note, SUB-ENTRIES, footer
  await click('New entry')
  expect(query('.new-entry-drawer [data-drawer-handle]')).not.toBeNull()
  expect(query('.new-entry-drawer .detail-section').textContent).toBe('SUB-ENTRIES')
  expect(query('.new-entry-drawer .detail-title')).not.toBeNull()

  // Fill title + add two pending sub-entries (remove one, keep one) + leave one in input -> submits parent + 2 sub-entries
  await act(async () => {
    input(query<HTMLInputElement>('.new-entry-drawer .detail-title'), 'Launch plan')
    input(query<HTMLInputElement>('.new-entry-drawer .detail-sub-form input'), 'Sub A')
  })
  await act(async () => { query<HTMLButtonElement>('.new-entry-drawer .detail-sub-form .drawer-text-action').click() })
  await act(async () => {
    input(query<HTMLInputElement>('.new-entry-drawer .detail-sub-form input'), 'Sub Remove')
  })
  await act(async () => { query<HTMLButtonElement>('.new-entry-drawer .detail-sub-form .drawer-text-action').click() })
  await act(async () => { query<HTMLButtonElement>('button[aria-label="Remove Sub Remove"]').click() })
  expect(container.querySelectorAll('.new-entry-drawer .detail-sub-row')).toHaveLength(1)

  await act(async () => { query<HTMLButtonElement>('.new-entry-drawer .drawer-footer-save').click() })
  expect(createdPayloads).toEqual([
    { title: 'Launch plan', type: 'task', scope: 'day', scope_key: day },
    { title: 'Sub A', type: 'task', scope: 'day', scope_key: day, parent_id: 'created-1' },
  ])

  // 2. Open Connection settings drawer: handle bar + symmetric topbar (Cancel / Connection / Save)
  await click('Connection settings')
  expect(query('.settings-drawer [data-drawer-handle]')).not.toBeNull()
  expect(query('.settings-topbar .drawer-text-cancel').textContent).toBe('Cancel')
  expect(query('.settings-topbar .drawer-title-serif').textContent).toBe('Connection')
  expect(query('.settings-topbar .drawer-text-action').textContent).toBe('Save')
})

it('retries only remaining sub-entries after partial NewEntry failure without duplicating parent', async () => {
  const createdPayloads: Record<string, unknown>[] = []
  let seq = 0
  let failSubB = true
  serve({
    initialEntries: [],
    route: (url, request) => {
      if (url.pathname === '/api/entries' && request.method === 'POST') {
        const body = JSON.parse(String(request.body)) as Record<string, unknown>
        createdPayloads.push(body)
        if (body.title === 'Sub B' && failSubB) {
          failSubB = false
          return json({ error: 'Temporary sub-entry failure' }, 500)
        }
        return json({ ...entry(`created-${++seq}`, String(body.title ?? '')), ...body })
      }
    },
  })
  await act(async () => root.render(<App />))

  await click('New entry')
  await act(async () => {
    input(query<HTMLInputElement>('.new-entry-drawer .detail-title'), 'Launch plan')
    input(query<HTMLInputElement>('.new-entry-drawer .detail-sub-form input'), 'Sub A')
  })
  await act(async () => { query<HTMLButtonElement>('.new-entry-drawer .detail-sub-form .drawer-text-action').click() })
  await act(async () => {
    input(query<HTMLInputElement>('.new-entry-drawer .detail-sub-form input'), 'Sub B')
  })
  await act(async () => { query<HTMLButtonElement>('.new-entry-drawer .detail-sub-form .drawer-text-action').click() })

  // First submit: parent + Sub A succeed, Sub B fails -> drawer stays open, parent locked, only Sub B remains
  await act(async () => { query<HTMLButtonElement>('.new-entry-drawer .drawer-footer-save').click() })
  expect(container.querySelector('.new-entry-drawer')).not.toBeNull()
  expect(query<HTMLInputElement>('.new-entry-drawer .detail-title').disabled).toBe(true)
  expect(Array.from(container.querySelectorAll('.new-entry-drawer .detail-sub-row')).map(el => el.textContent)).toEqual(['Sub B'])
  expect(query<HTMLButtonElement>('.new-entry-drawer .drawer-footer-save').textContent).toBe('Retry')
  expect(query('.notice').textContent).toContain('Entry saved, but some sub-entries failed')

  // Retry: only Sub B is posted with the existing parent_id (no duplicate parent, no duplicate Sub A)
  await act(async () => { query<HTMLButtonElement>('.new-entry-drawer .drawer-footer-save').click() })
  expect(createdPayloads).toEqual([
    { title: 'Launch plan', type: 'task', scope: 'day', scope_key: day },
    { title: 'Sub A', type: 'task', scope: 'day', scope_key: day, parent_id: 'created-1' },
    { title: 'Sub B', type: 'task', scope: 'day', scope_key: day, parent_id: 'created-1' },
    { title: 'Sub B', type: 'task', scope: 'day', scope_key: day, parent_id: 'created-1' },
  ])
})

it('blocks closing NewEntry while submitting and prevents double-submit during drawer exit', async () => {
  vi.useFakeTimers()
  const posts: Record<string, unknown>[] = []
  let resolvePost!: (response: Response) => void
  serve({
    initialEntries: [],
    route: (url, request) => {
      if (url.pathname === '/api/entries' && request.method === 'POST') {
        const body = JSON.parse(String(request.body)) as Record<string, unknown>
        posts.push(body)
        return new Promise<Response>(resolve => {
          resolvePost = resolve
        })
      }
    },
  })
  await act(async () => root.render(<App />))

  await click('New entry')
  await act(async () => {
    input(query<HTMLInputElement>('.new-entry-drawer .detail-title'), 'Slow task')
  })

  // Trigger submit (stays pending)
  await act(async () => {
    query<HTMLButtonElement>('.new-entry-drawer .drawer-footer-save').click()
  })
  expect(posts).toHaveLength(1)
  expect(query<HTMLButtonElement>('.new-entry-drawer .drawer-footer-save').disabled).toBe(true)

  // Attempt Escape and backdrop click while submitting -> drawer must stay open
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    query<HTMLElement>('.drawer-overlay').click()
  })
  await act(async () => { vi.advanceTimersByTime(300) })
  expect(container.querySelector('.new-entry-drawer')).not.toBeNull()

  // Resolve POST -> drawer begins 200ms exit; form submit during exit must NOT trigger a second POST
  await act(async () => {
    resolvePost(json(entry('slow-1', 'Slow task')))
  })
  expect(container.querySelector('.new-entry-drawer.is-closing')).not.toBeNull()
  await act(async () => {
    query<HTMLFormElement>('#new-entry-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  })
  expect(posts).toHaveLength(1)

  // Finish exit timer -> drawer unmounts
  await act(async () => { vi.advanceTimersByTime(220) })
  expect(container.querySelector('.new-entry-drawer')).toBeNull()
})

it('uses from-detail enter mode on HabitsCover when selected habit disappears via remote refresh', async () => {
  let exists = true
  const server = serve({
    route: url => {
      if (url.pathname === '/api/habits') {
        return json(exists ? [{
          id: 'h-remote',
          name: 'Stretch',
          archived: 0,
          color: '#749982',
          daily_goal: 1,
          count: 0,
          repeat_days: '[1,2,3,4,5,6,7]',
          icon: 'footprints',
        }] : [])
      }
      if (url.pathname === '/api/habits/h-remote/heatmap') return json({ logs: [], streak: 0 })
    },
  })
  await act(async () => root.render(<App />))

  await click('Habits')
  expect(query('.hl-screen').getAttribute('data-enter-mode')).toBe('from-journal')
  await click('Stretch')
  expect(query('.hd-nav-title').textContent).toBe('Stretch')

  // Simulate remote deletion of the selected habit
  exists = false
  await server.emit('habits')
  expect(query('.hl-screen').getAttribute('data-enter-mode')).toBe('from-detail')
})

it('ignores stale startup update check response after a newer manual check completes', async () => {
  android.isNative.mockReturnValue(true)
  android.platform.mockReturnValue('android')

  setAppUpdaterPluginForTests({
    getAppVersion: vi.fn(async () => ({ versionName: '1.3.0', versionCode: 6 })),
    downloadAndInstall: vi.fn(async () => ({ status: 'installing' as const })),
    addListener: vi.fn(async () => ({ remove: vi.fn(async () => {}) })),
  })

  let callCount = 0
  let resolveAuto!: (response: Response) => void
  serve({
    route: url => {
      if (url.pathname === '/api/app/update') {
        callCount++
        if (callCount === 1) {
          return new Promise<Response>(resolve => { resolveAuto = resolve })
        }
        return json({ available: false })
      }
    },
  })

  await act(async () => root.render(<App />))
  await act(async () => { await Promise.resolve() })
  expect(callCount).toBe(1)

  // Manual check finishes immediately with up_to_date
  await click('Connection settings')
  await click('Check updates')
  expect(callCount).toBe(2)
  expect(query('.settings-update .update-status').textContent).toBe('Up to date')

  // Stale startup check resolves later with an available update -> must be ignored
  await act(async () => {
    resolveAuto(json({
      available: true,
      version: '1.4.0',
      versionCode: 7,
      sha256: 'f'.repeat(64),
      size: 1_048_576,
      notes: 'Stale update',
      publishedAt: '2026-12-22T05:00:00Z',
    }))
    await Promise.resolve()
  })
  expect(container.querySelector('.update-modal')).toBeNull()
  expect(query('.settings-update .update-status').textContent).toBe('Up to date')
})

it('closes BottomDrawer immediately without exit delay when prefers-reduced-motion is enabled', async () => {
  vi.useFakeTimers()
  const originalMatchMedia = window.matchMedia
  vi.stubGlobal('matchMedia', (queryStr: string) => ({
    matches: queryStr === '(prefers-reduced-motion: reduce)',
    media: queryStr,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }))
  try {
    serve({ initialEntries: [] })
    await act(async () => root.render(<App />))

    await click('New entry')
    expect(container.querySelector('.new-entry-drawer')).not.toBeNull()

    await act(async () => {
      query<HTMLButtonElement>('.new-entry-drawer .drawer-footer-cancel').click()
    })
    // Immediately unmounted with no 200ms timer wait
    expect(container.querySelector('.new-entry-drawer')).toBeNull()
  } finally {
    window.matchMedia = originalMatchMedia
  }
})

it('opens Move Forward drawer on full left-swipe with smooth reset, preserves position on cancel, runs Move/Undo flow on confirm, and supports Moved archive entries', async () => {
  vi.useFakeTimers()
  let items: Entry[] = [
    { ...entry('fl-a', 'Full Left Swipe Task'), scope: 'day', scope_key: day },
  ]
  const migrateCalls: Array<{ id: string; body: Record<string, unknown> }> = []
  serve({
    initialEntries: items,
    route: (url, request) => {
      if (url.pathname === '/api/entries' && (!request.method || request.method === 'GET')) {
        return json(items)
      }
      if (url.pathname.endsWith('/migrate') && request.method === 'POST') {
        const id = url.pathname.split('/')[3]
        const body = JSON.parse(String(request.body)) as Record<string, unknown>
        migrateCalls.push({ id, body })
        if (body.reassign && body.scope === 'day' && body.scope_key === day) {
          // Undo Move / return to origin
          items = items.map(item => (item.id === id ? { ...item, status: 'open', forwarded_to: undefined } : item))
        } else {
          items = items.map(item => (item.id === id
            ? {
              ...item,
              status: 'migrated',
              forwarded_to: {
                id: 'fwd-target',
                scope: body.scope as Entry['scope'],
                scope_key: String(body.scope_key),
                status: 'open',
              },
            }
            : item))
        }
        return json({ ok: true })
      }
    },
  })

  await act(async () => root.render(<App />))
  const fullSwipeLeft = async (row: HTMLElement) => {
    const textBtn = row.querySelector<HTMLButtonElement>('.entry-text')!
    await act(async () => {
      swipePointer(textBtn, 'pointerdown', 0, 0)
      swipePointer(document as unknown as HTMLElement, 'pointermove', -180, 20)
    })
    expect(row.parentElement?.dataset.swipeFull).toBe('right')
    await act(async () => {
      swipePointer(document as unknown as HTMLElement, 'pointerup', -180, 30)
      textBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
    })
  }

  // 1. Active row full left-swipe -> resets to 0px, opens Move Forward drawer, does not open Detail drawer
  const activeRow = query<HTMLElement>('[data-entry-id="fl-a"] .gesture-row')
  await fullSwipeLeft(activeRow)
  expect(activeRow.style.transform).toBe('translateX(0px)')
  expect(activeRow.parentElement?.dataset.swipeOpen).toBeUndefined()
  expect(container.querySelector('.migrate-modal')).not.toBeNull()
  expect(container.querySelector('.detail-title')).toBeNull()

  // 2. Cancel / close Move Forward drawer -> row stays in place with zero state residue and no API request
  await act(async () => {
    query<HTMLButtonElement>('.migrate-modal [data-modal-close]').click()
  })
  await act(async () => { vi.advanceTimersByTime(220) })
  expect(container.querySelector('.migrate-modal')).toBeNull()
  expect(migrateCalls).toHaveLength(0)
  expect(query<HTMLElement>('[data-entry-id="fl-a"] .gesture-row').style.transform).toBe('translateX(0px)')
  expect(query<HTMLElement>('[data-entry-id="fl-a"] .swipe-viewport').dataset.swipeOpen).toBeUndefined()
  expect(query<HTMLElement>('[data-entry-id="fl-a"] .swipe-viewport').dataset.swipeFull).toBeUndefined()

  // 3. Full left-swipe again and confirm Move to Next day -> runs existing Move Forward exit + Moved counter pipeline
  await fullSwipeLeft(query<HTMLElement>('[data-entry-id="fl-a"] .gesture-row'))
  expect(container.querySelector('.migrate-modal')).not.toBeNull()
  await act(async () => {
    query<HTMLButtonElement>(`.migrate-modal [data-target-scope="day"][data-target-key="${nextDay}"]`).click()
  })
  await act(async () => { vi.advanceTimersByTime(260 + 40) })
  expect(query<HTMLElement>('[data-entry-id="fl-a"]').dataset.exiting).toBe('move-future')
  await act(async () => { vi.advanceTimersByTime(210) })
  expect(migrateCalls).toHaveLength(1)
  expect(migrateCalls[0]).toEqual({ id: 'fl-a', body: { scope: 'day', scope_key: nextDay } })
  expect(query<HTMLButtonElement>('.archive-tab-moved').textContent).toBe('Moved1')

  // 4. Expand Moved archive tab -> full left-swipe on moved entry resets to 0px and opens Move Forward drawer -> Undo Move returns to active list
  await act(async () => {
    query<HTMLButtonElement>('.archive-tab-moved').click()
  })
  const movedRow = query<HTMLElement>('.archive-slot-moved [data-entry-id="fl-a"] .gesture-row')
  await fullSwipeLeft(movedRow)
  expect(movedRow.style.transform).toBe('translateX(0px)')
  expect(container.querySelector('.migrate-modal')).not.toBeNull()
  expect(container.querySelector('.detail-title')).toBeNull()

  // Return to origin date (Undo Move) via ReassignConfirmModal
  await act(async () => {
    query<HTMLButtonElement>(`.migrate-modal [data-target-scope="day"][data-target-key="${day}"]`).click()
  })
  expect(container.querySelector('.reassign-modal')).not.toBeNull()
  await act(async () => {
    query<HTMLButtonElement>('.reassign-modal button.primary').click()
  })
  await act(async () => { vi.advanceTimersByTime(260) })
  expect(migrateCalls).toHaveLength(2)
  expect(migrateCalls[1]).toEqual({ id: 'fl-a', body: { scope: 'day', scope_key: day, reassign: true } })
  expect(container.querySelector('.entry-list [data-entry-id="fl-a"]')).not.toBeNull()
  expect(query<HTMLButtonElement>('.archive-tab-moved').textContent).toBe('Moved')
})

it('renders minimalist Page 1 DAILY FOCUS anchor with empty/populated brightness states, enters Page 2 on click, returns via top hint, and resets on date switch', async () => {
  vi.useFakeTimers()
  const focusByDay: Record<string, DailyFocus | null> = {
    [day]: { content: '   \n\t  ', version: 1, date: day, user_id: 'owner', updated_at: 0 },
    [nextDay]: null,
  }
  const putCalls: Array<{ path: string; body: Record<string, unknown> }> = []
  serve({
    initialEntries: [entry('d1', 'Morning reading')],
    route: (url, request) => {
      if (url.pathname.startsWith('/api/focus/')) {
        const key = url.pathname.slice('/api/focus/'.length)
        if (request.method === 'PUT') {
          const body = JSON.parse(String(request.body)) as { content: string; base_version: number }
          putCalls.push({ path: url.pathname, body })
          const saved: DailyFocus = {
            content: body.content,
            version: body.base_version + 1,
            date: key,
            user_id: 'owner',
            updated_at: 1,
          }
          focusByDay[key] = saved
          return json(saved)
        }
        return json(focusByDay[key] ?? null)
      }
    },
  })

  await act(async () => root.render(<App />))

  // Page 1 contains Daily Log & minimalist DAILY FOCUS anchor, and NO inline .focus-card / #focus
  const main = query<HTMLElement>('main.day-view')
  expect(main.querySelector('.focus-card')).toBeNull()
  expect(main.querySelector('#focus')).toBeNull()
  const anchor = query<HTMLButtonElement>('[data-focus-anchor]')
  expect(anchor.querySelector('.focus-anchor-label')?.textContent).toBe('DAILY FOCUS')
  expect(anchor.querySelector('.focus-anchor-line')).not.toBeNull()
  // Whitespace-only content counts as empty (dim state)
  expect(anchor.classList.contains('has-content')).toBe(false)
  expect(anchor.dataset.hasContent).toBe('false')
  expect(main.dataset.dayPage).toBe('log')
  expect(query<HTMLElement>('[data-day-focus-page]').dataset.dayFocusPage).toBe('hidden')

  // Clicking the minimalist anchor glides into Page 2
  await act(async () => { anchor.click() })
  expect(main.dataset.dayPage).toBe('focus')
  expect(main.classList.contains('is-focus-page-active')).toBe(true)
  expect(query<HTMLElement>('.chromeless-nav').classList.contains('is-focus-page-active')).toBe(true)
  expect(query<HTMLElement>('[data-day-focus-page]').dataset.dayFocusPage).toBe('active')
  expect(query<HTMLElement>('[data-day-focus-page]').classList.contains('is-active')).toBe(true)
  expect(query<HTMLElement>('[data-focus-return] .focus-return-text').textContent).toBe('JOURNAL')

  // Typing non-empty reflection brightens anchor and autosaves after 700ms
  const textarea = query<HTMLTextAreaElement>('#focus')
  await act(async () => {
    textarea.focus()
    input(textarea, 'Deep focus reflection')
  })
  expect(anchor.classList.contains('has-content')).toBe(true)
  expect(anchor.dataset.hasContent).toBe('true')
  await act(async () => { vi.advanceTimersByTime(700) })
  expect(putCalls).toHaveLength(1)
  expect(putCalls[0]).toEqual({ path: `/api/focus/${day}`, body: { content: 'Deep focus reflection', base_version: 1 } })

  // Clicking top return hint returns to Page 1 while keeping bright indicator for written reflection
  await act(async () => { query<HTMLButtonElement>('[data-focus-return]').click() })
  expect(main.dataset.dayPage).toBe('log')
  expect(query<HTMLElement>('[data-day-focus-page]').dataset.dayFocusPage).toBe('hidden')
  expect(anchor.classList.contains('has-content')).toBe(true)
  expect(anchor.dataset.hasContent).toBe('true')

  // Switching date resets pager to Page 1 and updates indicator to next day's empty focus (zero cross-day bleed)
  await swipeDate(1)
  expect(query<HTMLElement>('main.day-view').dataset.dayPage).toBe('log')
  expect(query<HTMLButtonElement>('[data-focus-anchor]').classList.contains('has-content')).toBe(false)
  expect(query<HTMLButtonElement>('[data-focus-anchor]').dataset.hasContent).toBe('false')
  expect(query<HTMLTextAreaElement>('#focus').value).toBe('')
})

it('auto-grows Page 2 textarea without internal scroll clipping, hides bottom dock throughout Page 2, supports damped drag/wheel transitions, and prevents mis-triggered return when scrolled down', async () => {
  const { readFileSync } = await import('node:fs')
  const { resolve } = await import('node:path')
  const css = readFileSync(resolve(process.cwd(), 'src/style.css'), 'utf8').replace(
    /@import\s+['"](\.\/[^'"]+)['"]\s*;/g,
    (_, rel: string) => readFileSync(resolve(process.cwd(), 'src', rel), 'utf8'),
  )

  // Verify CSS invariants: optical centering of DAILY FOCUS & mirror JOURNAL (text-indent === letter-spacing), transition-only 1px seam, no fixed small height / internal overflow-y: auto clipping, pure translate3d pager, zero blur
  expect(css).toMatch(/\.focus-anchor-label\s*\{[^}]*letter-spacing:\s*0\.18em;[^}]*text-indent:\s*0\.18em;/s)
  expect(css).toMatch(/\.focus-return-text\s*\{[^}]*letter-spacing:\s*0\.18em;[^}]*text-indent:\s*0\.18em;/s)
  expect(css).toMatch(/\.day-focus-page::before\s*\{[^}]*height:\s*1px;[^}]*opacity:\s*0;/s)
  expect(css).toMatch(/\.day-focus-page\.is-dragging::before,\s*\.day-focus-page\.is-settling::before\s*\{[^}]*opacity:\s*1;/s)
  expect(css).toMatch(/\.focus-card textarea\s*\{[^}]*height:\s*auto;[^}]*overflow:\s*hidden;/s)
  expect(css).not.toMatch(/\.focus-card textarea\s*\{[^}]*overflow-y:\s*(auto|scroll)/s)
  expect(css).toMatch(/\.day-focus-page\s*\{[^}]*backdrop-filter:\s*none;/s)
  expect(css).toMatch(/\.day-focus-page\.is-active\s*\{[^}]*transform:\s*translate3d\(0,\s*0,\s*0\);/s)

  serve({
    initialEntries: [entry('e-focus-swipe', 'Read chapter')],
    route: url => {
      if (url.pathname === `/api/focus/${day}`) {
        return json({ content: 'Line 1\nLine 2', version: 1, date: day, user_id: 'owner', updated_at: 0 })
      }
    },
  })

  await act(async () => root.render(<App />))

  const docEl = document.documentElement
  const origScrollHeight = Object.getOwnPropertyDescriptor(docEl, 'scrollHeight')
  const origClientHeight = Object.getOwnPropertyDescriptor(docEl, 'clientHeight')
  const origInnerHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight')
  const origScrollY = Object.getOwnPropertyDescriptor(window, 'scrollY')
  const origVisualViewport = Object.getOwnPropertyDescriptor(window, 'visualViewport')
  try {
    Object.defineProperty(docEl, 'scrollHeight', { configurable: true, value: 2000 })
    Object.defineProperty(docEl, 'clientHeight', { configurable: true, value: 800 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 })
    Object.defineProperty(window, 'scrollY', { configurable: true, value: 0 })

    const appShell = query<HTMLElement>('.app-shell')
    const main = query<HTMLElement>('main.day-view')
    const bottomNav = query<HTMLElement>('.bottom-nav')
    const fab = query<HTMLButtonElement>('.add-button')
    const scrim = query<HTMLElement>('.bottom-scrim')
    const focusPage = query<HTMLElement>('[data-day-focus-page]')
    const entryRow = query<HTMLElement>('[data-entry-id="e-focus-swipe"] .gesture-row')

    // 1. Pull-up gesture when Page 1 is NOT at bottom must NOT enter Page 2
    await act(async () => {
      main.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, isPrimary: true, pointerId: 10, clientX: 160, clientY: 500 }))
      document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, button: 0, buttons: 1, isPrimary: true, pointerId: 10, clientX: 160, clientY: 360 }))
      document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, button: 0, isPrimary: true, pointerId: 10, clientX: 160, clientY: 360 }))
    })
    expect(main.dataset.dayPage).toBe('log')
    expect(bottomNav.classList.contains('is-hidden')).toBe(false)
    expect(fab.classList.contains('is-hidden')).toBe(false)

    // 2. At bottom of Page 1: horizontal swipe on an entry row MUST NOT be hijacked by the vertical pager
    Object.defineProperty(window, 'scrollY', { configurable: true, value: 1200 })
    await act(async () => {
      entryRow.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, isPrimary: true, pointerId: 14, clientX: 240, clientY: 200 }))
      document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, button: 0, buttons: 1, isPrimary: true, pointerId: 14, clientX: 150, clientY: 206 }))
      document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, button: 0, isPrimary: true, pointerId: 14, clientX: 150, clientY: 206 }))
    })
    expect(main.dataset.dayPage).toBe('log')
    expect(entryRow.parentElement?.dataset.swipeOpen).toBe('right')

    // 2b. Slow pull-up BELOW 64px threshold springs back to Page 1 instead of switching
    await act(async () => {
      const start = new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, isPrimary: true, pointerId: 15, clientX: 160, clientY: 500 })
      Object.defineProperty(start, 'timeStamp', { value: 1000 })
      const move = new PointerEvent('pointermove', { bubbles: true, cancelable: true, button: 0, buttons: 1, isPrimary: true, pointerId: 15, clientX: 160, clientY: 460 })
      Object.defineProperty(move, 'timeStamp', { value: 1500 })
      const up = new PointerEvent('pointerup', { bubbles: true, cancelable: true, button: 0, isPrimary: true, pointerId: 15, clientX: 160, clientY: 460 })
      Object.defineProperty(up, 'timeStamp', { value: 1600 })
      appShell.dispatchEvent(start)
      document.dispatchEvent(move)
      document.dispatchEvent(up)
    })
    expect(main.dataset.dayPage).toBe('log')
    expect(main.classList.contains('is-pager-dragging')).toBe(false)

    // 2c. Pulling up from ANYWHERE on Page 1 (even starting on an entry row) gives live damped translate3d feedback, keeps DAILY FOCUS visible riding out while JOURNAL stays concealed until Page 2 settles
    const anchor = query<HTMLButtonElement>('[data-focus-anchor]')
    const returnBar = query<HTMLButtonElement>('[data-focus-return]')
    await act(async () => {
      entryRow.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, isPrimary: true, pointerId: 11, clientX: 160, clientY: 500 }))
      document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, button: 0, buttons: 1, isPrimary: true, pointerId: 11, clientX: 160, clientY: 420 }))
    })
    expect(main.classList.contains('is-pager-dragging')).toBe(true)
    expect(focusPage.classList.contains('is-dragging')).toBe(true)
    expect(main.style.transform).toMatch(/^translate3d\(0, -[0-9.]+px, 0\)$/)
    expect(focusPage.style.transform).toMatch(/^translate3d\(0, calc\(100% - [0-9.]+px\), 0\)$/)
    expect(anchor.classList.contains('is-concealed')).toBe(false)
    expect(returnBar.classList.contains('is-concealed')).toBe(true)

    await act(async () => {
      document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, button: 0, isPrimary: true, pointerId: 11, clientX: 160, clientY: 420 }))
    })
    expect(main.dataset.dayPage).toBe('focus')
    // While Page 2 is settling, JOURNAL stays concealed; once settled it fades in smoothly
    expect(returnBar.classList.contains('is-concealed')).toBe(true)
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 380)) })
    expect(returnBar.classList.contains('is-concealed')).toBe(false)
    expect(anchor.classList.contains('is-concealed')).toBe(true)

    // 3. Entering Page 2 IMMEDIATELY hides bottom dock (BottomNav, FAB, scrim) even BEFORE focusing textarea or opening keyboard
    expect(bottomNav.classList.contains('is-hidden')).toBe(true)
    expect(fab.classList.contains('is-hidden')).toBe(true)
    expect(scrim.classList.contains('is-hidden')).toBe(true)

    // 4. Auto-grow textarea follows full scrollHeight without clipping; dock remains hidden while focused and after blur on Page 2
    const textarea = query<HTMLTextAreaElement>('#focus')
    Object.defineProperty(textarea, 'scrollHeight', { configurable: true, value: 640 })
    await act(async () => {
      textarea.focus()
      input(textarea, 'Line 1\nLine 2\n' + 'Long reflection paragraph.\n'.repeat(20))
    })
    expect(textarea.style.height).toBe('640px')
    expect(focusPage.classList.contains('is-editing')).toBe(true)
    expect(bottomNav.classList.contains('is-hidden')).toBe(true)
    expect(fab.classList.contains('is-hidden')).toBe(true)

    await act(async () => { textarea.blur() })
    expect(focusPage.classList.contains('is-editing')).toBe(false)
    expect(bottomNav.classList.contains('is-hidden')).toBe(true)
    expect(fab.classList.contains('is-hidden')).toBe(true)

    // 5. Long text anti-mis-triggering: pulling down or wheeling up while scrollTop > 6 MUST NOT return to Page 1
    focusPage.scrollTop = 180
    await act(async () => {
      focusPage.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, isPrimary: true, pointerId: 12, clientX: 160, clientY: 140 }))
      document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, button: 0, buttons: 1, isPrimary: true, pointerId: 12, clientX: 160, clientY: 320 }))
      document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, button: 0, isPrimary: true, pointerId: 12, clientX: 160, clientY: 320 }))
      focusPage.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -140 }))
    })
    expect(main.dataset.dayPage).toBe('focus')
    expect(focusPage.dataset.dayFocusPage).toBe('active')

    // 6. Once at top (scrollTop <= 6), pulling down shows live damped translate3d feedback, keeps JOURNAL visible riding down while DAILY FOCUS stays concealed until Page 1 settles
    focusPage.scrollTop = 2
    await act(async () => {
      focusPage.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, isPrimary: true, pointerId: 13, clientX: 160, clientY: 140 }))
      document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, button: 0, buttons: 1, isPrimary: true, pointerId: 13, clientX: 160, clientY: 230 }))
    })
    expect(focusPage.classList.contains('is-dragging')).toBe(true)
    expect(focusPage.style.transform).toMatch(/^translate3d\(0, [0-9.]+px, 0\)$/)
    expect(returnBar.classList.contains('is-concealed')).toBe(false)
    expect(anchor.classList.contains('is-concealed')).toBe(true)

    await act(async () => {
      document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, button: 0, isPrimary: true, pointerId: 13, clientX: 160, clientY: 230 }))
    })
    expect(main.dataset.dayPage).toBe('log')
    expect(focusPage.dataset.dayFocusPage).toBe('hidden')
    expect(anchor.classList.contains('is-concealed')).toBe(true)
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 380)) })
    expect(anchor.classList.contains('is-concealed')).toBe(false)
    expect(returnBar.classList.contains('is-concealed')).toBe(true)
    expect(bottomNav.classList.contains('is-hidden')).toBe(false)
    expect(fab.classList.contains('is-hidden')).toBe(false)
    expect(scrim.classList.contains('is-hidden')).toBe(false)

    // 7. Desktop mouse wheel overscroll at bottom of Page 1 smoothly transitions to Page 2 with live damped feedback
    await act(async () => {
      main.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 50 }))
    })
    expect(main.dataset.dayPage).toBe('log')
    expect(main.style.transform).toMatch(/^translate3d\(0, -[0-9.]+px, 0\)$/)
    await act(async () => {
      main.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 60 }))
    })
    expect(main.dataset.dayPage).toBe('focus')
    expect(bottomNav.classList.contains('is-hidden')).toBe(true)

    // 8. On Page 2, starting downward drag directly on <textarea id="focus"> with active text selection MUST NOT trigger return
    focusPage.scrollTop = 4
    await act(async () => {
      textarea.focus()
      textarea.setSelectionRange(0, 6)
    })
    await act(async () => {
      textarea.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, isPrimary: true, pointerId: 16, clientX: 160, clientY: 180 }))
      document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, button: 0, buttons: 1, isPrimary: true, pointerId: 16, clientX: 160, clientY: 320 }))
      document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, button: 0, isPrimary: true, pointerId: 16, clientX: 160, clientY: 320 }))
    })
    expect(main.dataset.dayPage).toBe('focus')

    // 9. Without active text selection (collapsed caret) and scrollTop <= 6, dragging down directly on <textarea> engages, blurs editor, and returns to Page 1
    await act(async () => {
      textarea.setSelectionRange(0, 0)
    })
    await act(async () => {
      textarea.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, isPrimary: true, pointerId: 17, clientX: 160, clientY: 180 }))
      document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, button: 0, buttons: 1, isPrimary: true, pointerId: 17, clientX: 160, clientY: 280 }))
    })
    expect(focusPage.classList.contains('is-dragging')).toBe(true)
    expect(document.activeElement).not.toBe(textarea)
    await act(async () => {
      document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, button: 0, isPrimary: true, pointerId: 17, clientX: 160, clientY: 280 }))
    })
    expect(main.dataset.dayPage).toBe('log')

    // 10. Short Page 1 with slight Android dynamic toolbar height variance (maxScroll = 10px <= 12px tolerance) still treats Page 1 as at bottom and transitions on blank-area pull-up
    Object.defineProperty(docEl, 'scrollHeight', { configurable: true, value: 810 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 })
    Object.defineProperty(window, 'scrollY', { configurable: true, value: 0 })
    await act(async () => {
      appShell.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, isPrimary: true, pointerId: 18, clientX: 160, clientY: 500 }))
      document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, button: 0, buttons: 1, isPrimary: true, pointerId: 18, clientX: 160, clientY: 410 }))
      document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, button: 0, isPrimary: true, pointerId: 18, clientX: 160, clientY: 410 }))
    })
    expect(main.dataset.dayPage).toBe('focus')
  } finally {
    if (origScrollHeight) Object.defineProperty(docEl, 'scrollHeight', origScrollHeight)
    else Reflect.deleteProperty(docEl, 'scrollHeight')
    if (origClientHeight) Object.defineProperty(docEl, 'clientHeight', origClientHeight)
    else Reflect.deleteProperty(docEl, 'clientHeight')
    if (origInnerHeight) Object.defineProperty(window, 'innerHeight', origInnerHeight)
    if (origScrollY) Object.defineProperty(window, 'scrollY', origScrollY)
    if (origVisualViewport) Object.defineProperty(window, 'visualViewport', origVisualViewport)
  }
})

it('does not let touch pointerdown preempt the touch channel when pointerdown fires before touchstart on mobile touchscreens', async () => {
  serve({
    initialEntries: [entry('t-touch-1', 'Touch row')],
    route: url => {
      if (url.pathname === `/api/focus/${day}`) {
        return json({ content: 'Mobile reflection', version: 1, date: day, user_id: 'owner', updated_at: 0 })
      }
    },
  })

  const origMaxTouchPoints = Object.getOwnPropertyDescriptor(navigator, 'maxTouchPoints')
  const docEl = document.documentElement
  const origScrollHeight = Object.getOwnPropertyDescriptor(docEl, 'scrollHeight')
  const origInnerHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight')
  const origScrollY = Object.getOwnPropertyDescriptor(window, 'scrollY')

  const makeTouch = (target: EventTarget, x: number, y: number, id = 1) =>
    ({ identifier: id, target, clientX: x, clientY: y, pageX: x, pageY: y, screenX: x, screenY: y }) as unknown as Touch
  const makeTouchEvent = (type: string, target: EventTarget, x: number, y: number, id = 1) => {
    const t = makeTouch(target, x, y, id)
    const ev = new Event(type, { bubbles: true, cancelable: true }) as TouchEvent
    Object.defineProperty(ev, 'touches', { value: type === 'touchend' || type === 'touchcancel' ? [] : [t] })
    Object.defineProperty(ev, 'changedTouches', { value: [t] })
    return ev
  }

  try {
    Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: 5 })
    Object.defineProperty(docEl, 'scrollHeight', { configurable: true, value: 844 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 })
    Object.defineProperty(window, 'scrollY', { configurable: true, value: 0 })

    await act(async () => root.render(<App />))
    const main = query<HTMLElement>('main.day-view')
    const focusPage = query<HTMLElement>('[data-day-focus-page]')
    const entryRow = query<HTMLElement>('[data-entry-id="t-touch-1"] .gesture-row')
    const textarea = query<HTMLTextAreaElement>('#focus')

    // 1. Page 1: real browser order (pointerdown[touch] -> touchstart -> pointercancel -> touchmove -> touchend)
    await act(async () => {
      entryRow.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, isPrimary: true, pointerId: 1, pointerType: 'touch', clientX: 195, clientY: 380 }))
      entryRow.dispatchEvent(makeTouchEvent('touchstart', entryRow, 195, 380))
      document.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId: 1, pointerType: 'touch' }))
      const move1 = makeTouchEvent('touchmove', document, 195, 340)
      document.dispatchEvent(move1)
      expect(move1.defaultPrevented).toBe(true)
      const move2 = makeTouchEvent('touchmove', document, 195, 280)
      document.dispatchEvent(move2)
      expect(move2.defaultPrevented).toBe(true)
    })
    expect(main.classList.contains('is-pager-dragging')).toBe(true)
    await act(async () => {
      document.dispatchEvent(makeTouchEvent('touchend', document, 195, 280))
    })
    expect(main.dataset.dayPage).toBe('focus')

    // 2. Page 2 on <textarea>: real browser order (pointerdown[touch] -> touchstart -> pointercancel -> touchmove -> touchend)
    focusPage.scrollTop = 0
    await act(async () => {
      textarea.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, isPrimary: true, pointerId: 2, pointerType: 'touch', clientX: 195, clientY: 420 }))
      textarea.dispatchEvent(makeTouchEvent('touchstart', textarea, 195, 420))
      document.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId: 2, pointerType: 'touch' }))
      const move1 = makeTouchEvent('touchmove', document, 195, 460)
      document.dispatchEvent(move1)
      expect(move1.defaultPrevented).toBe(true)
      const move2 = makeTouchEvent('touchmove', document, 195, 520)
      document.dispatchEvent(move2)
      expect(move2.defaultPrevented).toBe(true)
    })
    expect(focusPage.classList.contains('is-dragging')).toBe(true)
    await act(async () => {
      document.dispatchEvent(makeTouchEvent('touchend', document, 195, 520))
    })
    expect(main.dataset.dayPage).toBe('log')
  } finally {
    if (origMaxTouchPoints) Object.defineProperty(navigator, 'maxTouchPoints', origMaxTouchPoints)
    else Reflect.deleteProperty(navigator, 'maxTouchPoints')
    if (origScrollHeight) Object.defineProperty(docEl, 'scrollHeight', origScrollHeight)
    else Reflect.deleteProperty(docEl, 'scrollHeight')
    if (origInnerHeight) Object.defineProperty(window, 'innerHeight', origInnerHeight)
    if (origScrollY) Object.defineProperty(window, 'scrollY', origScrollY)
  }
})

it('preserves Month/Year expanded state across Journal <-> Habits round-trips and toggles is-day-focus-open on app-shell', async () => {
  const archivedDayItem: Entry = { ...entry('m-done-1', 'Completed on Dec 11'), status: 'completed' }
  const monthPoolItem: Entry = { ...entry('y-dec-1', 'December annual goal'), scope: 'month', scope_key: '2026-12' }
  const origScrollIntoView = HTMLElement.prototype.scrollIntoView
  const scrollSpy = vi.fn()
  HTMLElement.prototype.scrollIntoView = scrollSpy

  try {
    serve({
      route: url => {
        if (url.pathname === '/api/entries') {
          const sc = url.searchParams.get('scope')
          if (sc === 'month') return json([archivedDayItem])
          if (sc === 'year') return json([monthPoolItem])
          return json([entry('d-1', 'Day task')])
        }
      },
    })

    await act(async () => root.render(<App />))
    const appShell = query<HTMLElement>('.app-shell')

    // 1. Day Focus Page 2 toggles exact .app-shell className string & order
    expect(appShell.className).toBe('app-shell is-day-view')
    await click('Open Daily Focus')
    expect(appShell.className).toBe('app-shell is-day-view is-day-focus-open')
    await click('Return to Daily Log')
    expect(appShell.className).toBe('app-shell is-day-view')

    // 2. Month inline archive expansion survives Journal -> Habits -> Journal round-trip
    await click('Month')
    expect(appShell.className).toBe('app-shell')
    const dec11Summary = query<HTMLButtonElement>('[data-drop-key="2026-12-11"] .month-archive-summary')
    expect(dec11Summary.getAttribute('aria-expanded')).toBe('false')
    await act(async () => { dec11Summary.click() })
    expect(dec11Summary.getAttribute('aria-expanded')).toBe('true')
    expect(container.querySelector('[data-drop-key="2026-12-11"] [data-month-archive-slot="true"]')).not.toBeNull()

    await click('Habits')
    expect(appShell.className).toBe('app-shell is-habits')
    expect(container.querySelector('main.habits-main')).not.toBeNull()
    await click('Journal')
    expect(appShell.className).toBe('app-shell')
    expect(query<HTMLButtonElement>('[data-drop-key="2026-12-11"] .month-archive-summary').getAttribute('aria-expanded')).toBe('true')
    expect(container.querySelector('[data-drop-key="2026-12-11"] [data-month-archive-slot="true"]')).not.toBeNull()

    // 3. Year month detail expansion survives Journal -> Habits -> Journal round-trip, and resets on scope change
    await click('Year')
    const decCell = query<HTMLButtonElement>('.year-month-cell[data-drop-key="2026-12"]')
    expect(decCell.getAttribute('aria-expanded')).toBe('false')
    await act(async () => {
      decCell.click()
      await new Promise(resolve => setTimeout(resolve, 25))
    })
    expect(decCell.getAttribute('aria-expanded')).toBe('true')
    expect(container.querySelector('[data-year-month-detail="2026-12"]')).not.toBeNull()
    expect(scrollSpy).toHaveBeenCalledTimes(1)

    await click('Habits')
    await click('Journal')
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 25)) })
    expect(query<HTMLButtonElement>('.year-month-cell[data-drop-key="2026-12"]').getAttribute('aria-expanded')).toBe('true')
    expect(container.querySelector('[data-year-month-detail="2026-12"]')).not.toBeNull()
    expect(scrollSpy).toHaveBeenCalledTimes(1)

    await click('Month')
    await click('Year')
    expect(query<HTMLButtonElement>('.year-month-cell[data-drop-key="2026-12"]').getAttribute('aria-expanded')).toBe('false')
    expect(container.querySelector('[data-year-month-detail="2026-12"]')).toBeNull()
  } finally {
    HTMLElement.prototype.scrollIntoView = origScrollIntoView
  }
})

it('preserves Day habit pill is-tapped class across sub-220ms scope and page round-trips until the 220ms timer expires', async () => {
  vi.useFakeTimers()
  serve({
    route: (url, request) => {
      if (url.pathname === `/api/habits/h-tap/logs/${day}` && request.method === 'PUT') {
        return json({ habit_id: 'h-tap', date: day, count: 1 })
      }
      if (url.pathname === '/api/habits/h-tap/heatmap') return json({ logs: [], streak: 0 })
      if (url.pathname === '/api/habits') {
        return json([{
          id: 'h-tap',
          name: 'Hydrate',
          archived: 0,
          color: '#6d839e',
          daily_goal: 3,
          count: 0,
          repeat_days: '[1,2,3,4,5,6,7]',
          icon: 'droplets',
        }])
      }
    },
  })

  await act(async () => root.render(<App />))
  const pill = () => container.querySelector<HTMLButtonElement>('.habit-pills button')!
  expect(pill().classList.contains('is-tapped')).toBe(false)

  await act(async () => { pill().click() })
  expect(pill().classList.contains('is-tapped')).toBe(true)

  // Leave to Week at +80ms and return to Day -> is-tapped remains active
  await act(async () => { vi.advanceTimersByTime(80) })
  await click('Week')
  expect(container.querySelector('.habit-pills')).toBeNull()
  await click('Day')
  expect(pill().classList.contains('is-tapped')).toBe(true)

  // Leave to Habits at +140ms and return to Journal -> is-tapped still remains active
  await act(async () => { vi.advanceTimersByTime(60) })
  await click('Habits')
  expect(container.querySelector('.habit-pills')).toBeNull()
  await click('Journal')
  expect(pill().classList.contains('is-tapped')).toBe(true)

  // Advance remaining 80ms (total 220ms) -> is-tapped clears
  await act(async () => { vi.advanceTimersByTime(80) })
  expect(pill().classList.contains('is-tapped')).toBe(false)

  // Let debounced habit check-in flush cleanly before teardown
  await act(async () => { vi.advanceTimersByTime(500) })
})
