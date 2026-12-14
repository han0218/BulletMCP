import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import App from './App'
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
