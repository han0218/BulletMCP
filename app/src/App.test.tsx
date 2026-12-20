import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import App from './App'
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
      id:'h',name:'Read',archived,color:'#abcdef',daily_goal:2,count:1,repeat_days:'[1]',icon:'check',
    }])
  }})
  await act(async () => root.render(<App/>))
  for (const action of ['Pause habit','Resume habit']) {
    await click('Open menu')
    await click('Habits')
    await click('Edit habit')
    await click(action)
    expect(button('Read').disabled).toBe(action === 'Pause habit')
    if (action === 'Pause habit') {
      expect(query('.paused-divider').textContent).toBe('PAUSED · 1')
      expect(query('.paused-divider + .is-paused .lucide-pause')).toBeTruthy()
    } else expect(query('.paused-divider')).toBeNull()
    await click('Open menu')
    await click('Timeline')
    if (action === 'Pause habit') expect(query('.habits-strip')).toBeNull()
    else expect(query('.habits-strip').textContent).toContain('1 / 2')
  }
})

it('edits habits, cancels deletion and removes confirmed habits from both views', async () => {
  let name = 'Walk'
  const server = serve({route:(url,request) => {
    if (url.pathname === '/api/habits') return json(name ? [{
      id:'h',name,color:'#abcdef',daily_goal:1,repeat_days:'[1,2]',icon:'check',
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
  await click('Open menu')
  await click('Habits')
  await click('Edit habit')
  await act(async () => input(query<HTMLInputElement>('.modal input'),'Run'))
  await click('Delete')
  await click('Cancel')
  expect(server.requests('/api/habits/h')).toHaveLength(0)
  await click('Save habit')
  expect(query('.habit-card h3').textContent).toBe('Run')
  await click('Edit habit')
  await click('Delete')
  await click('Delete permanently')
  expect(query('.habit-card')).toBeNull()
  await click('Open menu')
  await click('Timeline')
  expect(query('.habits-strip')).toBeNull()
  name = 'Remote'
  await server.emit('habits')
  expect(query('.habits-strip').textContent).toContain('Remote')
})

it('shares the stream across dates, scopes and Habits and resyncs today on foreground events', async () => {
  const server = serve()
  await act(async () => root.render(<App/>))
  expect(shownDate()).toBe('December 11')
  await click('Previous')
  await click('Month')
  await click('Day')
  await click('Open menu')
  await click('Habits')
  const before = server.requests('/api/habits').length
  await server.emit('habit_logs')
  expect(server.requests('/api/habits').length).toBeGreaterThan(before)
  await click('Open menu')
  await click('Timeline')
  expect(shownDate()).toBe('December 10')
  server.setToday(nextDay)
  await act(async () => document.dispatchEvent(new Event('visibilitychange')))
  expect(shownDate()).toBe('December 10')
  await click('Today')
  expect(shownDate()).toBe('December 12')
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

it('debounces focus drafts, flushes on navigation and preserves new typing during a slow save', async () => {
  vi.useFakeTimers()
  let completeSave: ((response: Response) => void) | undefined
  const focus = (content: string, version: number): DailyFocus => ({content,version,date:day,user_id:'owner',updated_at:0})
  const server = serve({route:(url,request) => {
    if (url.pathname === `/api/focus/${day}` && request.method === 'PUT') return new Promise(resolve => {completeSave = resolve})
  }})
  await act(async () => root.render(<App/>))
  await act(async () => input(query('#focus'),'First edit'))
  await act(async () => vi.advanceTimersByTime(349))
  expect(drafts('focus')).toHaveLength(0)
  await act(async () => vi.advanceTimersByTime(1))
  expect(drafts('focus')).toHaveLength(1)
  await act(async () => input(query('#focus'),'Saved on navigation'))
  await click('Next')
  await click('Previous')
  expect(query<HTMLTextAreaElement>('#focus').value).toBe('Saved on navigation')

  await click('Save focus')
  await act(async () => input(query('#focus'),'New text while saving'))
  await act(async () => completeSave!(json(focus('Saved on navigation',1))))
  expect(query<HTMLTextAreaElement>('#focus').value).toBe('New text while saving')
  await click('Save focus')
  const [, request] = server.requests(`/api/focus/${day}`).filter(([, request]) => request?.method === 'PUT').at(-1)!
  expect(JSON.parse(request?.body as string)).toEqual({content:'New text while saving',base_version:1})
  await act(async () => completeSave!(json(focus('New text while saving',2))))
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
  await click('Save focus')
  await click('Next')
  expect(query<HTMLTextAreaElement>('#focus').value).toBe('Next day focus')
  await act(async () => completeSave!(json({content:'Yesterday’s draft',version:1,date:day})))
  expect(query<HTMLTextAreaElement>('#focus').value).toBe('Next day focus')
  expect(drafts('focus')).toHaveLength(0)
})

it('keeps a detail draft when closing is declined or writes fail and clears it after a successful save', async () => {
  const parent = {...entry('parent','Parent'),children:[entry('child','Child')]}
  let allowSave = false
  serve({initialEntries:[parent],route:(url,request) => {
    if (request.method !== 'PATCH') return
    if (url.pathname === '/api/entries/child') return json({error:'Weak connection'},503)
    if (url.pathname === '/api/entries/parent') {
      const change = JSON.parse(request.body as string)
      return allowSave && change.title
        ? json({...parent,title:change.title,content_md:change.content_md,version:2})
        : json({error:change.archived ? 'Archive unavailable' : 'Save unavailable'},503)
    }
  }})
  const confirm = vi.spyOn(window,'confirm').mockReturnValue(false)
  await act(async () => root.render(<App/>))
  await click('Parent')
  await act(async () => input(query('.body-editor'),'My local draft'))
  const beforeUnload = new Event('beforeunload',{cancelable:true})
  await act(async () => window.dispatchEvent(beforeUnload))
  expect(beforeUnload.defaultPrevented).toBe(true)
  await click('Close')
  expect(query('.modal')).not.toBeNull()
  await click('Complete sub-entry')
  expect(query('.modal [role=alert]').textContent).toContain('Unable to update sub-entry')
  confirm.mockReturnValue(true)
  await click('Archive')
  expect(query('.modal [role=alert]').textContent).toContain('Unable to archive entry')
  await click('Save')
  expect(query('.modal [role=alert]').textContent).toContain('Unable to save entry')
  await click('Close')
  await click('Parent')
  expect(query<HTMLTextAreaElement>('.body-editor').value).toBe('My local draft')
  allowSave = true
  await click('Save')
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
  listen: vi.fn(async (_name: string, _callback: () => void) => ({remove: vi.fn()})),
  minimize: vi.fn(),
}))
vi.mock('@capacitor/core', () => ({Capacitor:{getPlatform:android.platform}}))
vi.mock('@capacitor/app', () => ({App:{addListener:android.listen,minimizeApp:android.minimize}}))

it('handles Android back one layer at a time before minimizing', async () => {
  android.platform.mockReturnValueOnce('android')
  serve()
  await act(async () => root.render(<App/>))
  const back = () => act(async () => android.listen.mock.calls[0][1]())
  await click('Open menu')
  await click('Habits')
  await click('Open menu')
  await back()
  expect(query('.menu-open')).toBeNull()
  expect(query('.topbar strong').textContent).toBe('Habits')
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
  try {
    const sourceRow = container.querySelector<HTMLElement>('[data-entry-id="a"] .gesture-row')!
    act(() => { send(sourceRow, 'pointerdown', 120); vi.advanceTimersByTime(240) })
    act(() => { send(document, 'pointermove', 340) })
    expect(targetZone.classList.contains('drop-hover')).toBe(true)
    expect(targetZone.querySelector<HTMLElement>('.drop-indicator')?.dataset.dropIndex).toBe('1')
    await act(async () => { send(document, 'pointerup', 340) })
    expect(moves).toEqual([{ id: 'a', body: { scope: 'day', scope_key: nextDay, target_index: 1, base_version: 2 } }])
    expect(targetZone.querySelectorAll('.entry-list > .entry-container')).toHaveLength(2)
  } finally {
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
      box.querySelectorAll<HTMLElement>(':scope > .sub-entries > .sub-entry-row').forEach(sub => {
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
      box.querySelectorAll<HTMLElement>(':scope > .sub-entries > .sub-entry-row').forEach(sub => {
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
  const back = () => act(async () => android.listen.mock.calls.at(-1)![1]())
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
  await click('Next')
  await click('June')
  await click('Future Plan')
  await click('Migrate')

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

  // 1. Open Detail for movedOpen (forwarded to 2026-12-15) -> Migrate -> Next day is based on current target (2026-12-16) -> Cancel first -> Confirm
  await click('Moved Open')
  await click('Migrate')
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

  // 2. Open Detail for movedDone (forwarded to 2026-12-16) -> Migrate -> Next day is 2026-12-17 -> confirmation explains original was completed
  await click('Moved Done')
  await click('Migrate')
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
  await click('Jan 1 -> Jan 10')
  await click('Migrate')
  expect(container.querySelectorAll<HTMLButtonElement>('.migrate-quick-btn')[1].dataset.targetKey).toBe('2027-01-11')
  expect(query('.migrate-pool-btn').dataset.targetKey).toBe('2027-W01')
  await click('Close')

  // Deleted forwarded target -> falls back to origin 2026-12-11 -> Next day is 2026-12-12
  await click('Deleted Target')
  await click('Migrate')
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

  // Open left-swipe actions on the row
  await act(async () => {
    swipePointer(row, 'pointerdown', 0, 0)
    swipePointer(document as unknown as HTMLElement, 'pointermove', -80, 30)
    swipePointer(document as unknown as HTMLElement, 'pointerup', -80, 40)
  })
  expect(query('.swipe-viewport').dataset.swipeOpen).toBe('right')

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
