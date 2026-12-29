import { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { EntryList } from './EntryList'
import type { Entry } from './lib/types'
import { installTouchClickFallback } from './touchClickFallback'
import { useEntryDrag } from './useEntryDrag'

const entry = (id:string) => ({id,title:id,type:'task',status:'open',content_md:'',children:[]} as unknown as Entry)
const actions = {onOpen:vi.fn(),onStatus:vi.fn(),onDelete:vi.fn(),onMigrate:vi.fn(),onDragStart:vi.fn(),draggedEntryId:undefined}
let container:HTMLDivElement
let root:ReturnType<typeof createRoot>
afterEach(()=>{act(()=>root?.unmount());container?.remove();vi.restoreAllMocks();vi.clearAllMocks();vi.useRealTimers()})
it('tracks horizontal movement, snaps without adding a row, closes another row and invokes migrate',()=>{
  Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true})
  container=document.createElement('div');document.body.append(container);root=createRoot(container)
  function Example(){const [open,setOpen]=useState<string|null>(null);return <EntryList entries={[entry('first'),entry('second')]} openSwipe={open} setOpenSwipe={setOpen} {...actions}/>}
  act(()=>root.render(<Example/>))
  const rows=container.querySelectorAll<HTMLElement>('.gesture-row')
  expect(container.querySelectorAll('.swipe-actions[inert]')).toHaveLength(4)
  const pointer=(target:EventTarget,type:string,x:number)=>{const e=new MouseEvent(type,{bubbles:true,button:0,clientX:x,clientY:0});Object.defineProperty(e,'pointerId',{value:1});target.dispatchEvent(e)}
  act(()=>{pointer(rows[0],'pointerdown',100);pointer(document,'pointermove',25)})
  expect(rows[0].style.transform).toBe('translateX(-75px)')
  const rightActions = rows[0].parentElement?.querySelector('.swipe-actions:not([inert])')!
  expect(rightActions.classList.contains('swipe-actions-right')).toBe(true)
  expect(Array.from(rightActions.querySelectorAll('button')).map(b => b.getAttribute('aria-label'))).toEqual(['Delete', 'Migrate'])
  expect(rightActions.querySelector('.action-archive')).toBeNull()
  act(()=>pointer(document,'pointerup',25))
  expect(rows[0].style.transform).toBe('translateX(-96px)')
  expect(container.querySelectorAll('.swipe-viewport')).toHaveLength(2)
  act(()=>{pointer(rows[1],'pointerdown',100);pointer(document,'pointermove',180);pointer(document,'pointerup',180)})
  expect(rows[0].style.transform).toBe('translateX(0px)')
  expect(rows[1].style.transform).toBe('translateX(96px)')
  const leftActions = rows[1].parentElement?.querySelector('.swipe-actions:not([inert])')!
  expect(leftActions.classList.contains('swipe-actions-left')).toBe(true)
  expect(Array.from(leftActions.querySelectorAll('button')).map(b => b.getAttribute('aria-label'))).toEqual(['Complete', 'Cancel'])
  act(()=>{pointer(rows[0],'pointerdown',100);pointer(document,'pointermove',20);pointer(document,'pointerup',20)})
  act(()=>container.querySelector<HTMLButtonElement>('.swipe-actions:not([inert]) [aria-label="Migrate"]')!.click())
  expect(actions.onMigrate).toHaveBeenCalledWith(expect.objectContaining({id:'first'}))
  expect(rows[0].style.transform).toBe('translateX(0px)')
  expect(container.querySelectorAll('.swipe-actions[inert]')).toHaveLength(4)
})

it('suppresses the long-press context menu while retaining it in text editors', () => {
  Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT:true})
  vi.useFakeTimers()
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  const entries = [entry('first')]
  function Example() {
    const drag = useEntryDrag(vi.fn(), vi.fn())
    return <div ref={drag.surfaceRef}>
      <EntryList {...actions} entries={entries} openSwipe={null} setOpenSwipe={vi.fn()} onDragStart={drag.start} draggedEntryId={drag.preview?.entry.id}/>
      <button data-drop-capsule data-drop-scope="week" data-drop-key="2026-W50">Week</button>
      <textarea className="body-editor"/>
      <textarea id="focus"/>
    </div>
  }
  act(() => root.render(<Example/>))
  const mark = container.querySelector('.gesture-row .entry-mark')!
  const capsule = container.querySelector('[data-drop-capsule]')!
  const hitTest = Object.getOwnPropertyDescriptor(document, 'elementFromPoint')
  Object.defineProperty(document, 'elementFromPoint', {configurable:true,value:() => capsule})
  const contextMenuAllowed = (target: Element) => target.dispatchEvent(new MouseEvent('contextmenu', {bubbles:true,cancelable:true}))
  try {
    expect(contextMenuAllowed(mark)).toBe(true)
    act(() => {
      mark.dispatchEvent(new PointerEvent('pointerdown', {bubbles:true,button:0,pointerId:1,isPrimary:true,pointerType:'touch'}))
    })
    expect(contextMenuAllowed(mark)).toBe(false)
    act(() => vi.advanceTimersByTime(240))
    expect(container.querySelector('[data-drag-source]')).not.toBeNull()
    expect(contextMenuAllowed(mark)).toBe(false)
    expect(contextMenuAllowed(capsule)).toBe(false)
    for (const editor of container.querySelectorAll('textarea')) expect(contextMenuAllowed(editor)).toBe(true)

    act(() => document.dispatchEvent(new PointerEvent('pointercancel', {pointerId:1})))
    expect(container.querySelector('[data-drag-source]')).toBeNull()
    expect(contextMenuAllowed(mark)).toBe(true)
    expect(contextMenuAllowed(capsule)).toBe(true)
  } finally {
    if (hitTest) Object.defineProperty(document, 'elementFromPoint', hitTest)
    else Reflect.deleteProperty(document, 'elementFromPoint')
  }
})

const sendPointer = (target: EventTarget, type: string, x = 100) => target.dispatchEvent(
  new PointerEvent(type,{bubbles:true,cancelable:true,clientX:x,button:0,pointerId:1,isPrimary:true,pointerType:'touch'}),
)

it.each(['blur','visibilitychange'])('cancels row swipes and pending long presses on %s', event => {
  vi.useFakeTimers()
  vi.spyOn(document,'visibilityState','get').mockReturnValue('hidden')
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  act(() => root.render(<EntryList {...actions} entries={[entry('first')]} openSwipe={null} setOpenSwipe={vi.fn()}/>))
  const row = container.querySelector<HTMLElement>('.gesture-row')!
  const interrupt = () => (event === 'blur' ? window : document).dispatchEvent(new Event(event))
  act(() => {
    sendPointer(row,'pointerdown')
    interrupt()
    vi.advanceTimersByTime(300)
  })
  expect(actions.onDragStart).not.toHaveBeenCalled()
  act(() => {
    sendPointer(row,'pointerdown')
    sendPointer(document,'pointermove',20)
  })
  expect(row.style.transform).toBe('translateX(-80px)')
  act(() => {
    interrupt()
    sendPointer(document,'pointerup',20)
  })
  expect(row.style.transform).toBe('translateX(0px)')
  expect(row.parentElement?.hasAttribute('data-swipe-tracking')).toBe(false)
})

it.each(['capture failure','visibilitychange','pagehide'])('releases global scroll locks after drag %s', event => {
  vi.useFakeTimers()
  vi.spyOn(document,'visibilityState','get').mockReturnValue('hidden')
  const hitTest = Object.getOwnPropertyDescriptor(document, 'elementFromPoint')
  Object.defineProperty(document, 'elementFromPoint', {configurable:true,value:() => null})
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  const onMove = vi.fn()
  function Example() {
    const drag = useEntryDrag(onMove,vi.fn())
    return <div ref={drag.surfaceRef}>
      <EntryList {...actions} entries={[entry('first')]} openSwipe={null} setOpenSwipe={vi.fn()} onDragStart={drag.start} draggedEntryId={drag.preview?.entry.id}/>
    </div>
  }
  const initialOverflow = document.body.style.overflow
  document.body.style.overflow = 'auto'
  try {
    act(() => root.render(<Example/>))
    if (event === 'capture failure') Object.defineProperty(container.firstElementChild, 'setPointerCapture', {
      value: () => { throw new DOMException('Pointer ended','NotFoundError') },
    })
    const row = container.querySelector('.gesture-row')!
    act(() => { sendPointer(row,'pointerdown'); vi.advanceTimersByTime(240) })
    if (event !== 'capture failure') {
      expect(document.body.style.overflow).toBe('hidden')
      expect(document.dispatchEvent(new Event('wheel',{cancelable:true}))).toBe(false)
      act(() => (event === 'pagehide' ? window : document).dispatchEvent(new Event(event)))
    }
    expect(document.body.style.overflow).toBe('auto')
    expect(container.querySelector('[data-drag-source]')).toBeNull()
    expect(document.dispatchEvent(new Event('wheel',{cancelable:true}))).toBe(true)
    expect(row.dispatchEvent(new Event('touchmove',{cancelable:true}))).toBe(true)
    act(() => sendPointer(document,'pointerup'))
    expect(onMove).not.toHaveBeenCalled()
  } finally {
    document.body.style.overflow = initialOverflow
    if (hitTest) Object.defineProperty(document, 'elementFromPoint', hitTest)
    else Reflect.deleteProperty(document, 'elementFromPoint')
  }
})

it('keeps archive bar persistent with dimmed disabled 0-count tabs, groups migrated/scheduled entries separately, and shows forwarded tracking badges without counting in COMPLETED', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  const make = (overrides: Partial<Entry>): Entry => ({
    id: 'x', user_id: 'u', type: 'task', status: 'open', title: 'Task', content_md: '',
    scope: 'day', scope_key: '2027-01-01', parent_id: null, sort_order: 0, migrated_from: null,
    archived: 0, deleted_at: null, version: 1, created_at: 0, updated_at: 0, completed_at: null, children: [],
    ...overrides,
  })

  // 1. No archived entries -> all 3 tabs still rendered without "0", dimmed & disabled, non-expandable
  act(() => root.render(
    <EntryList {...actions} entries={[make({ id: 'open1', title: 'Open' })]} openSwipe={null} setOpenSwipe={vi.fn()} />,
  ))
  const emptyTabs = Array.from(container.querySelectorAll<HTMLButtonElement>('.archive-tab'))
  expect(emptyTabs.map(t => t.textContent)).toEqual(['Completed', 'Moved', 'Cancelled'])
  expect(container.querySelectorAll('.archive-sep')).toHaveLength(2)
  for (const tab of emptyTabs) {
    expect(tab.disabled).toBe(true)
    expect(tab.classList.contains('is-empty')).toBe(true)
    act(() => tab.click())
  }
  expect(container.querySelector('.archive-slot')).toBeNull()
  expect(container.querySelectorAll('.entry-list .entry-container')).toHaveLength(1)

  // 2. With migrated (open target), scheduled (completed target), scheduled (deleted target), and completed entry
  act(() => root.render(
    <EntryList
      {...actions}
      entries={[
        make({ id: 'open1', title: 'Open Task' }),
        make({ id: 'done1', title: 'Locally Done', status: 'completed' }),
        make({
          id: 'mov1', title: 'Moved to Week', status: 'migrated',
          forwarded_to: { id: 't1', scope: 'week', scope_key: '2027-W02', status: 'open' },
        }),
        make({
          id: 'mov2', title: 'Done Later', status: 'scheduled',
          forwarded_to: { id: 't2', scope: 'day', scope_key: '2027-01-05', status: 'completed' },
        }),
        make({
          id: 'mov3', title: 'Deleted Later', status: 'scheduled',
          forwarded_to: { id: 't3', scope: 'day', scope_key: '2027-01-06', status: 'deleted' },
        }),
      ]}
      openSwipe={null}
      setOpenSwipe={vi.fn()}
    />,
  ))
  expect(container.querySelectorAll('.entry-list > .entry-container')).toHaveLength(1)
  const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('.archive-tab'))
  // Order strictly Completed · Moved · Cancelled (all 3 persistent; 0-count Cancelled hides "0" and stays dimmed/disabled)
  expect(tabs.map(t => t.textContent)).toEqual(['Completed1', 'Moved3', 'Cancelled'])
  expect(container.querySelector<HTMLButtonElement>('.archive-tab-cancelled')!.disabled).toBe(true)
  const movedTab = container.querySelector<HTMLButtonElement>('.archive-tab-moved')!
  expect(movedTab.getAttribute('aria-selected')).toBe('false')
  expect(container.querySelector('.archive-slot')).toBeNull()

  // Expanding Moved shows plain-text left-aligned rows (no prefix icons) with muted target date text
  act(() => movedTab.click())
  expect(movedTab.getAttribute('aria-selected')).toBe('true')
  const movedSlot = container.querySelector<HTMLElement>('.archive-slot-moved')!
  expect(movedSlot.querySelectorAll('.entry-mark')).toHaveLength(0)
  const targets = Array.from(movedSlot.querySelectorAll('.forwarded-target')).map(el => ({
    text: el.textContent,
    completed: el.classList.contains('is-completed'),
    open: el.classList.contains('is-open'),
    deleted: el.classList.contains('is-deleted'),
  }))
  expect(targets).toEqual([
    { text: 'W02', completed: false, open: true, deleted: false },
    { text: 'Jan 5', completed: true, open: false, deleted: false },
    { text: 'Deleted', completed: false, open: false, deleted: true },
  ])
  const doneRow = movedSlot.querySelector('[data-entry-id="mov2"]')!
  expect(doneRow.querySelector('.entry-row')?.classList.contains('is-forwarded-done')).toBe(true)
  const deletedRow = movedSlot.querySelector('[data-entry-id="mov3"]')!
  expect(deletedRow.querySelector('.entry-row')?.classList.contains('is-forwarded-deleted')).toBe(true)
})

it('switches the second right-swipe action to Restore for cancelled entries and restores to open on click', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  const cancelledEntry = {
    ...entry('c1'),
    status: 'cancelled',
    scope: 'day',
    scope_key: '2026-12-20',
  } as unknown as Entry
  function Example() {
    const [open, setOpen] = useState<string | null>(null)
    return <EntryList entries={[cancelledEntry]} openSwipe={open} setOpenSwipe={setOpen} {...actions} />
  }
  act(() => root.render(<Example />))
  act(() => container.querySelector<HTMLButtonElement>('.archive-tab-cancelled')!.click())
  const slot = container.querySelector<HTMLElement>('.archive-slot-cancelled')!
  const row = slot.querySelector<HTMLElement>('.gesture-row')!
  const pointer = (target: EventTarget, type: string, x: number) => {
    const e = new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: 0 })
    Object.defineProperty(e, 'pointerId', { value: 1 })
    target.dispatchEvent(e)
  }
  act(() => {
    pointer(row, 'pointerdown', 100)
    pointer(document, 'pointermove', 180)
    pointer(document, 'pointerup', 180)
  })
  expect(row.style.transform).toBe('translateX(96px)')
  const leftActions = row.parentElement!.querySelector('.swipe-actions:not([inert])')!
  expect(Array.from(leftActions.querySelectorAll('button')).map(b => b.getAttribute('aria-label'))).toEqual(['Complete', 'Restore'])
  const restoreBtn = leftActions.querySelector<HTMLButtonElement>('.action-restore')!
  expect(restoreBtn).not.toBeNull()
  expect(leftActions.querySelector('.action-cancel')).toBeNull()
  act(() => restoreBtn.click())
  expect(actions.onStatus).toHaveBeenCalledWith(expect.objectContaining({ id: 'c1' }), 'open')
  expect(row.style.transform).toBe('translateX(0px)')
})

it('switches the first right-swipe action to Restore for completed entries and triggers on the first click', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  const completedEntry = {
    ...entry('d1'),
    status: 'completed',
    scope: 'day',
    scope_key: '2026-12-20',
  } as unknown as Entry
  function Example() {
    const [open, setOpen] = useState<string | null>(null)
    return <EntryList entries={[completedEntry]} openSwipe={open} setOpenSwipe={setOpen} {...actions} />
  }
  act(() => root.render(<Example />))
  act(() => container.querySelector<HTMLButtonElement>('.archive-tab-completed')!.click())
  const slot = container.querySelector<HTMLElement>('.archive-slot-completed')!
  const row = slot.querySelector<HTMLElement>('.gesture-row')!
  const pointer = (target: EventTarget, type: string, x: number) => {
    const e = new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: 0 })
    Object.defineProperty(e, 'pointerId', { value: 1 })
    target.dispatchEvent(e)
  }
  act(() => {
    pointer(row, 'pointerdown', 100)
    pointer(document, 'pointermove', 165)
    pointer(document, 'pointerup', 165)
  })
  expect(row.style.transform).toBe('translateX(96px)')
  expect(row.parentElement!.dataset.swipeOpen).toBe('left')
  const leftActions = row.parentElement!.querySelector('.swipe-actions:not([inert])')!
  expect(Array.from(leftActions.querySelectorAll('button')).map(b => b.getAttribute('aria-label'))).toEqual(['Restore', 'Cancel'])
  const restoreBtn = leftActions.querySelector<HTMLButtonElement>('.action-restore')!
  expect(leftActions.querySelector('.action-complete')).toBeNull()
  expect(leftActions.querySelector('.action-cancel')).not.toBeNull()
  // Single click immediately restores to open (even without any trailing click after swipe)
  act(() => {
    pointer(restoreBtn, 'pointerdown', 20)
    pointer(restoreBtn, 'pointerup', 22)
    restoreBtn.click()
  })
  expect(actions.onStatus).toHaveBeenCalledTimes(1)
  expect(actions.onStatus).toHaveBeenCalledWith(expect.objectContaining({ id: 'd1' }), 'open')
  expect(row.style.transform).toBe('translateX(0px)')
})

it('triggers left-swipe and right-swipe action buttons on the very first click with no trailing click after swipe', () => {
  vi.useFakeTimers()
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  const item = {
    ...entry('s1'),
    children: [entry('sub1')],
  } as unknown as Entry
  function Example() {
    const [open, setOpen] = useState<string | null>(null)
    return <EntryList entries={[item]} openSwipe={open} setOpenSwipe={setOpen} {...actions} />
  }
  act(() => root.render(<Example />))
  const row = container.querySelector<HTMLElement>('.gesture-row')!
  const viewport = row.parentElement!
  const pointer = (target: EventTarget, type: string, x: number, y = 10) => {
    const e = new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: y })
    Object.defineProperty(e, 'pointerId', { value: 1 })
    target.dispatchEvent(e)
  }

  // 1. Left swipe open (no trailing click) -> immediately tap Delete with slight pointer jitter -> fires on first click
  act(() => {
    pointer(row, 'pointerdown', 200)
    pointer(document, 'pointermove', 130)
    pointer(document, 'pointerup', 130)
  })
  expect(viewport.dataset.swipeOpen).toBe('right')
  const deleteBtn = viewport.querySelector<HTMLButtonElement>('.swipe-actions-right .action-delete')!
  act(() => {
    pointer(deleteBtn, 'pointerdown', 20, 10)
    pointer(deleteBtn, 'pointermove', 22, 11)
    pointer(deleteBtn, 'pointerup', 22, 11)
    deleteBtn.click()
  })
  expect(actions.onDelete).toHaveBeenCalledTimes(1)
  expect(actions.onDelete).toHaveBeenCalledWith(expect.objectContaining({ id: 's1' }))
  expect(row.style.transform).toBe('translateX(0px)')

  // 2. Right swipe open (no trailing click) -> advance 0ms timer -> tap Complete -> fires on first click
  act(() => {
    pointer(row, 'pointerdown', 100)
    pointer(document, 'pointermove', 160)
    pointer(document, 'pointerup', 160)
    vi.advanceTimersByTime(0)
  })
  expect(viewport.dataset.swipeOpen).toBe('left')
  const completeBtn = viewport.querySelector<HTMLButtonElement>('.swipe-actions-left .action-complete')!
  act(() => {
    pointer(completeBtn, 'pointerdown', 20, 10)
    pointer(completeBtn, 'pointerup', 20, 10)
    completeBtn.click()
  })
  expect(actions.onStatus).toHaveBeenCalledTimes(1)
  expect(actions.onStatus).toHaveBeenCalledWith(expect.objectContaining({ id: 's1' }), 'completed')

  // 3. Swipe without trailing click -> clicking expand-entry is NOT swallowed by stale suppressed flag
  act(() => {
    pointer(row, 'pointerdown', 200)
    pointer(document, 'pointermove', 130)
    pointer(document, 'pointerup', 130)
  })
  const expandBtn = container.querySelector<HTMLButtonElement>('.expand-entry')!
  act(() => {
    pointer(expandBtn, 'pointerdown', 280, 10)
    pointer(expandBtn, 'pointerup', 280, 10)
    expandBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
  })
  expect(expandBtn.getAttribute('aria-expanded')).toBe('true')
})

it('isolates pointerdown, touchstart and click events on swipe action buttons from parent gesture handlers', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  const parentPointerDown = vi.fn()
  const parentTouchStart = vi.fn()
  const parentClick = vi.fn()
  function Example() {
    const [open, setOpen] = useState<string | null>(null)
    return (
      <div onPointerDown={parentPointerDown} onTouchStart={parentTouchStart} onClick={parentClick}>
        <EntryList entries={[entry('iso1')]} openSwipe={open} setOpenSwipe={setOpen} {...actions} />
      </div>
    )
  }
  act(() => root.render(<Example />))
  const row = container.querySelector<HTMLElement>('.gesture-row')!
  const pointer = (target: EventTarget, type: string, x: number) => {
    const e = new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: 10 })
    Object.defineProperty(e, 'pointerId', { value: 1 })
    target.dispatchEvent(e)
  }
  act(() => {
    pointer(row, 'pointerdown', 200)
    pointer(document, 'pointermove', 120)
    pointer(document, 'pointerup', 120)
  })
  parentPointerDown.mockClear()
  parentTouchStart.mockClear()
  parentClick.mockClear()
  const migrateBtn = container.querySelector<HTMLButtonElement>('.swipe-actions-right .action-migrate')!
  act(() => {
    migrateBtn.dispatchEvent(new Event('touchstart', { bubbles: true, cancelable: true }))
    pointer(migrateBtn, 'pointerdown', 280)
    pointer(migrateBtn, 'pointerup', 280)
    migrateBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
  })
  expect(parentPointerDown).not.toHaveBeenCalled()
  expect(parentTouchStart).not.toHaveBeenCalled()
  expect(parentClick).not.toHaveBeenCalled()
  expect(actions.onMigrate).toHaveBeenCalledTimes(1)
})

it('supports right-swipe complete/cancel/restore and left-swipe delete/migrate on expanded sub-entries without triggering parent swipe', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  const makeSub = (id: string, status: Entry['status'], extra: Partial<Entry> = {}): Entry => ({
    ...entry(id),
    parent_id: 'p1',
    status,
    scope: 'day',
    scope_key: '2026-12-20',
    ...extra,
  })
  const parent: Entry = {
    ...entry('p1'),
    scope: 'day',
    scope_key: '2026-12-20',
    children: [
      makeSub('sub-open', 'open'),
      makeSub('sub-done', 'completed'),
      makeSub('sub-cancelled', 'cancelled'),
    ],
  }
  function Example() {
    const [open, setOpen] = useState<string | null>(null)
    return <EntryList entries={[parent]} openSwipe={open} setOpenSwipe={setOpen} {...actions} />
  }
  act(() => root.render(<Example />))
  const pointer = (target: EventTarget, type: string, x: number, y = 10) => {
    const e = new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: y })
    Object.defineProperty(e, 'pointerId', { value: 1 })
    target.dispatchEvent(e)
  }
  const swipeRow = (row: HTMLElement, startX: number, endX: number) => {
    act(() => {
      pointer(row, 'pointerdown', startX)
      pointer(document, 'pointermove', endX)
      pointer(document, 'pointerup', endX)
    })
  }

  // Expand sub-entries
  const expandBtn = container.querySelector<HTMLButtonElement>('.expand-entry')!
  act(() => expandBtn.click())
  expect(expandBtn.getAttribute('aria-expanded')).toBe('true')

  const parentRow = container.querySelector<HTMLElement>('[data-entry-id="p1"] > .swipe-viewport > .gesture-row')!
  const subOpenRow = container.querySelector<HTMLElement>('.sub-entry-row[data-entry-id="sub-open"]')!
  const subDoneRow = container.querySelector<HTMLElement>('.sub-entry-row[data-entry-id="sub-done"]')!
  const subCancelledRow = container.querySelector<HTMLElement>('.sub-entry-row[data-entry-id="sub-cancelled"]')!

  // 1. Right-swipe open sub-entry -> Complete + Cancel; parent stays strictly at 0px
  swipeRow(subOpenRow, 100, 180)
  expect(subOpenRow.style.transform).toBe('translateX(96px)')
  expect(parentRow.style.transform).toBe('translateX(0px)')
  expect(parentRow.parentElement!.dataset.swipeOpen).toBeUndefined()
  const openLeft = subOpenRow.parentElement!.querySelector('.swipe-actions:not([inert])')!
  expect(openLeft.classList.contains('swipe-actions-left')).toBe(true)
  expect(Array.from(openLeft.querySelectorAll('button')).map(b => b.getAttribute('aria-label'))).toEqual(['Complete', 'Cancel'])
  act(() => openLeft.querySelector<HTMLButtonElement>('.action-complete')!.click())
  expect(actions.onStatus).toHaveBeenCalledWith(expect.objectContaining({ id: 'sub-open' }), 'completed')
  expect(subOpenRow.style.transform).toBe('translateX(0px)')

  // Cancel on open sub-entry
  swipeRow(subOpenRow, 100, 180)
  act(() => subOpenRow.parentElement!.querySelector<HTMLButtonElement>('.swipe-actions-left .action-cancel')!.click())
  expect(actions.onStatus).toHaveBeenCalledWith(expect.objectContaining({ id: 'sub-open' }), 'cancelled')

  // 2. Right-swipe completed sub-entry -> Restore + Cancel
  swipeRow(subDoneRow, 100, 180)
  expect(subDoneRow.style.transform).toBe('translateX(96px)')
  const doneLeft = subDoneRow.parentElement!.querySelector('.swipe-actions:not([inert])')!
  expect(Array.from(doneLeft.querySelectorAll('button')).map(b => b.getAttribute('aria-label'))).toEqual(['Restore', 'Cancel'])
  expect(doneLeft.querySelector('.action-complete')).toBeNull()
  act(() => doneLeft.querySelector<HTMLButtonElement>('.action-restore')!.click())
  expect(actions.onStatus).toHaveBeenCalledWith(expect.objectContaining({ id: 'sub-done' }), 'open')

  // 3. Right-swipe cancelled sub-entry -> Complete + Restore
  swipeRow(subCancelledRow, 100, 180)
  expect(subCancelledRow.style.transform).toBe('translateX(96px)')
  const cancelledLeft = subCancelledRow.parentElement!.querySelector('.swipe-actions:not([inert])')!
  expect(Array.from(cancelledLeft.querySelectorAll('button')).map(b => b.getAttribute('aria-label'))).toEqual(['Complete', 'Restore'])
  expect(cancelledLeft.querySelector('.action-cancel')).toBeNull()
  act(() => cancelledLeft.querySelector<HTMLButtonElement>('.action-restore')!.click())
  expect(actions.onStatus).toHaveBeenCalledWith(expect.objectContaining({ id: 'sub-cancelled' }), 'open')

  // 4. Left-swipe sub-entry -> only Delete + Migrate (96px, no Archive); parent does not move
  swipeRow(subOpenRow, 200, 120)
  expect(subOpenRow.style.transform).toBe('translateX(-96px)')
  expect(parentRow.style.transform).toBe('translateX(0px)')
  const rightActions = subOpenRow.parentElement!.querySelector('.swipe-actions:not([inert])')!
  expect(rightActions.classList.contains('swipe-actions-right')).toBe(true)
  expect(Array.from(rightActions.querySelectorAll('button')).map(b => b.getAttribute('aria-label'))).toEqual(['Delete', 'Migrate'])
  expect(rightActions.querySelector('.action-archive')).toBeNull()
  act(() => rightActions.querySelector<HTMLButtonElement>('.action-delete')!.click())
  expect(actions.onDelete).toHaveBeenCalledWith(expect.objectContaining({ id: 'sub-open' }))
  expect(subOpenRow.style.transform).toBe('translateX(0px)')

  swipeRow(subOpenRow, 200, 120)
  act(() => subOpenRow.parentElement!.querySelector<HTMLButtonElement>('.swipe-actions-right .action-migrate')!.click())
  expect(actions.onMigrate).toHaveBeenCalledWith(expect.objectContaining({ id: 'sub-open' }))

  // 5. At most one row (parent or sub-entry) stays swiped open at a time
  swipeRow(parentRow, 200, 120)
  expect(parentRow.style.transform).toBe('translateX(-96px)')
  swipeRow(subOpenRow, 200, 120)
  expect(parentRow.style.transform).toBe('translateX(0px)')
  expect(subOpenRow.style.transform).toBe('translateX(-96px)')
  swipeRow(subDoneRow, 100, 180)
  expect(subOpenRow.style.transform).toBe('translateX(0px)')
  expect(subDoneRow.style.transform).toBe('translateX(96px)')
  expect(container.querySelectorAll('.swipe-viewport[data-swipe-open]')).toHaveLength(1)
})

it('renders forwarded badges on sub-entries and disables status toggles while allowing Delete and Migrate', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  const makeSub = (id: string, forwarded_to: Entry['forwarded_to']): Entry => ({
    ...entry(id),
    parent_id: 'p1',
    status: 'scheduled',
    scope: 'day',
    scope_key: '2027-01-01',
    forwarded_to,
  })
  const parent: Entry = {
    ...entry('p1'),
    scope: 'day',
    scope_key: '2027-01-01',
    children: [
      makeSub('sub-f-open', { id: 't1', scope: 'day', scope_key: '2027-01-05', status: 'open' }),
      makeSub('sub-f-done', { id: 't2', scope: 'day', scope_key: '2027-01-06', status: 'completed' }),
      makeSub('sub-f-cancel', { id: 't3', scope: 'day', scope_key: '2027-01-07', status: 'cancelled' }),
      makeSub('sub-f-del', { id: 't4', scope: 'day', scope_key: '2027-01-08', status: 'deleted' }),
    ],
  }
  function Example() {
    const [open, setOpen] = useState<string | null>(null)
    return <EntryList entries={[parent]} openSwipe={open} setOpenSwipe={setOpen} {...actions} />
  }
  act(() => root.render(<Example />))
  act(() => container.querySelector<HTMLButtonElement>('.expand-entry')!.click())

  const badges = Array.from(container.querySelectorAll('.sub-entries .forwarded-badge')).map(el => ({
    text: el.textContent,
    cls: el.className,
  }))
  expect(badges).toEqual([
    { text: '→ Jan 5', cls: 'forwarded-badge is-open' },
    { text: '✓ Jan 6', cls: 'forwarded-badge is-completed' },
    { text: '⊗ Jan 7', cls: 'forwarded-badge is-cancelled' },
    { text: 'Deleted', cls: 'forwarded-badge is-deleted' },
  ])
  const doneSub = container.querySelector<HTMLElement>('.sub-entry-row[data-entry-id="sub-f-done"]')!
  expect(doneSub.classList.contains('is-forwarded-done')).toBe(true)
  expect(doneSub.querySelector<HTMLButtonElement>('.entry-mark')!.disabled).toBe(true)
  const delSub = container.querySelector<HTMLElement>('.sub-entry-row[data-entry-id="sub-f-del"]')!
  expect(delSub.classList.contains('is-forwarded-deleted')).toBe(true)
  expect(delSub.querySelector('.mark-deleted')).not.toBeNull()

  const pointer = (target: EventTarget, type: string, x: number) => {
    const e = new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: 10 })
    Object.defineProperty(e, 'pointerId', { value: 1 })
    target.dispatchEvent(e)
  }
  const openFwdSub = container.querySelector<HTMLElement>('.sub-entry-row[data-entry-id="sub-f-open"]')!
  act(() => {
    pointer(openFwdSub, 'pointerdown', 100)
    pointer(document, 'pointermove', 180)
    pointer(document, 'pointerup', 180)
  })
  expect(openFwdSub.parentElement!.querySelector<HTMLButtonElement>('.swipe-actions-left .action-complete')!.disabled).toBe(true)
  expect(openFwdSub.parentElement!.querySelector<HTMLButtonElement>('.swipe-actions-left .action-cancel')!.disabled).toBe(true)
})

it('triggers Delete, Migrate, Complete, Cancel and Restore via global touchClickFallback when native click is dropped, and never double-fires', () => {
  vi.useFakeTimers()
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const cleanupFallback = installTouchClickFallback()
  try {
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    const openItem = { ...entry('p-open'), status: 'open', scope: 'day', scope_key: '2026-12-20' } as unknown as Entry
    const doneItem = { ...entry('p-done'), status: 'completed', scope: 'day', scope_key: '2026-12-20' } as unknown as Entry
    const cancelledItem = { ...entry('p-cancel'), status: 'cancelled', scope: 'day', scope_key: '2026-12-20' } as unknown as Entry
    function Example() {
      const [open, setOpen] = useState<string | null>(null)
      return <EntryList entries={[openItem, doneItem, cancelledItem]} openSwipe={open} setOpenSwipe={setOpen} {...actions} />
    }
    act(() => root.render(<Example />))

    const dispatchPointer = (target: EventTarget, type: string, x: number, y = 10, pointerId = 10) => {
      target.dispatchEvent(new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        button: 0,
        clientX: x,
        clientY: y,
        pointerId,
        pointerType: 'touch',
        isPrimary: true,
      }))
    }
    const swipeRow = (row: HTMLElement, startX: number, endX: number, pointerId: number) => {
      act(() => {
        dispatchPointer(row, 'pointerdown', startX, 10, pointerId)
        dispatchPointer(document, 'pointermove', endX, 10, pointerId)
        dispatchPointer(document, 'pointerup', endX, 10, pointerId)
      })
    }
    const tapWithoutClick = (btn: HTMLButtonElement, pointerId: number, dx = 1, dy = 0) => {
      act(() => {
        dispatchPointer(btn, 'pointerdown', 24, 12, pointerId)
        dispatchPointer(btn, 'pointerup', 24 + dx, 12 + dy, pointerId)
      })
    }

    const openRow = container.querySelector<HTMLElement>('[data-entry-id="p-open"] .gesture-row')!

    // 1. Delete via touchClickFallback (does NOT fire synchronously on pointerup; fires once after 100ms), late click deduped
    swipeRow(openRow, 200, 110, 1)
    const deleteBtn = openRow.parentElement!.querySelector<HTMLButtonElement>('.swipe-actions-right .action-delete')!
    tapWithoutClick(deleteBtn, 2, 1, 0)
    expect(actions.onDelete).not.toHaveBeenCalled()
    act(() => { vi.advanceTimersByTime(100) })
    expect(actions.onDelete).toHaveBeenCalledTimes(1)
    expect(actions.onDelete).toHaveBeenCalledWith(expect.objectContaining({ id: 'p-open' }))
    expect(openRow.style.transform).toBe('translateX(0px)')
    act(() => {
      const late = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })
      deleteBtn.dispatchEvent(late)
      expect(late.defaultPrevented).toBe(true)
    })
    expect(actions.onDelete).toHaveBeenCalledTimes(1)

    // 2. Move Forward (Migrate) via touchClickFallback, delayed native click within 400ms deduped
    swipeRow(openRow, 200, 110, 3)
    const migrateBtn = openRow.parentElement!.querySelector<HTMLButtonElement>('.swipe-actions-right .action-migrate')!
    tapWithoutClick(migrateBtn, 4, 1, 0)
    expect(actions.onMigrate).not.toHaveBeenCalled()
    act(() => { vi.advanceTimersByTime(100) })
    expect(actions.onMigrate).toHaveBeenCalledTimes(1)
    expect(actions.onMigrate).toHaveBeenCalledWith(expect.objectContaining({ id: 'p-open' }))
    expect(openRow.style.transform).toBe('translateX(0px)')
    act(() => {
      vi.advanceTimersByTime(100)
      migrateBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
    })
    expect(actions.onMigrate).toHaveBeenCalledTimes(1)

    // 3. Complete (Done) via touchClickFallback
    swipeRow(openRow, 100, 190, 5)
    const completeBtn = openRow.parentElement!.querySelector<HTMLButtonElement>('.swipe-actions-left .action-complete')!
    tapWithoutClick(completeBtn, 6, 0, 1)
    expect(actions.onStatus).not.toHaveBeenCalled()
    act(() => { vi.advanceTimersByTime(100) })
    expect(actions.onStatus).toHaveBeenCalledTimes(1)
    expect(actions.onStatus).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'p-open' }), 'completed')
    expect(openRow.style.transform).toBe('translateX(0px)')

    // 4. Cancel via touchClickFallback
    swipeRow(openRow, 100, 190, 7)
    const cancelBtn = openRow.parentElement!.querySelector<HTMLButtonElement>('.swipe-actions-left .action-cancel')!
    tapWithoutClick(cancelBtn, 8, 1, 1)
    act(() => { vi.advanceTimersByTime(100) })
    expect(actions.onStatus).toHaveBeenCalledTimes(2)
    expect(actions.onStatus).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'p-open' }), 'cancelled')
    expect(openRow.style.transform).toBe('translateX(0px)')

    // 5. Restore (completed entry) via touchClickFallback
    act(() => container.querySelector<HTMLButtonElement>('.archive-tab-completed')!.click())
    const doneRow = container.querySelector<HTMLElement>('[data-entry-id="p-done"] .gesture-row')!
    swipeRow(doneRow, 100, 190, 9)
    const restoreDoneBtn = doneRow.parentElement!.querySelector<HTMLButtonElement>('.swipe-actions-left .action-restore')!
    tapWithoutClick(restoreDoneBtn, 10, 0, 0)
    act(() => { vi.advanceTimersByTime(100) })
    expect(actions.onStatus).toHaveBeenCalledTimes(3)
    expect(actions.onStatus).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'p-done' }), 'open')
    expect(doneRow.style.transform).toBe('translateX(0px)')

    // 6. Restore (cancelled entry) via touchClickFallback
    act(() => container.querySelector<HTMLButtonElement>('.archive-tab-cancelled')!.click())
    const cancelledRow = container.querySelector<HTMLElement>('[data-entry-id="p-cancel"] .gesture-row')!
    swipeRow(cancelledRow, 100, 190, 11)
    const restoreCancelBtn = cancelledRow.parentElement!.querySelector<HTMLButtonElement>('.swipe-actions-left .action-restore')!
    tapWithoutClick(restoreCancelBtn, 12, 0, 0)
    act(() => { vi.advanceTimersByTime(100) })
    expect(actions.onStatus).toHaveBeenCalledTimes(4)
    expect(actions.onStatus).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'p-cancel' }), 'open')
    expect(cancelledRow.style.transform).toBe('translateX(0px)')

    // 7. Normal native click arriving before 100ms cancels fallback and never double-fires
    swipeRow(openRow, 200, 110, 13)
    act(() => {
      dispatchPointer(deleteBtn, 'pointerdown', 24, 12, 14)
      dispatchPointer(deleteBtn, 'pointerup', 25, 12, 14)
      deleteBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
      vi.advanceTimersByTime(200)
    })
    expect(actions.onDelete).toHaveBeenCalledTimes(2)
    expect(openRow.style.transform).toBe('translateX(0px)')

    // 8. Movement > 12px or pointercancel does NOT trigger fallback
    swipeRow(openRow, 200, 110, 15)
    act(() => {
      dispatchPointer(deleteBtn, 'pointerdown', 24, 12, 16)
      dispatchPointer(deleteBtn, 'pointerup', 40, 12, 16)
      vi.advanceTimersByTime(150)
    })
    expect(actions.onDelete).toHaveBeenCalledTimes(2)
    expect(openRow.style.transform).toBe('translateX(-96px)')

    act(() => {
      dispatchPointer(deleteBtn, 'pointerdown', 24, 12, 17)
      dispatchPointer(deleteBtn, 'pointercancel', 24, 12, 17)
      dispatchPointer(deleteBtn, 'pointerup', 24, 12, 17)
      vi.advanceTimersByTime(150)
    })
    expect(actions.onDelete).toHaveBeenCalledTimes(2)
    expect(openRow.style.transform).toBe('translateX(-96px)')

    // 9. Pure keyboard/click (no pointerup) still triggers action directly
    act(() => {
      deleteBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }))
    })
    expect(actions.onDelete).toHaveBeenCalledTimes(3)
    expect(openRow.style.transform).toBe('translateX(0px)')
  } finally {
    cleanupFallback()
  }
})

it('preserves exact row index during fast LAN delete dissolve, triggers swipe-fling only past full-swipe threshold, and rolls fold counter down on restore', () => {
  vi.useFakeTimers()
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  const make = (id: string, status: Entry['status'] = 'open'): Entry => ({
    ...entry(id),
    parent_id: null,
    status,
    scope: 'day',
    scope_key: '2026-12-20',
  })

  function Harness() {
    const [items, setItems] = useState<Entry[]>([
      make('a1', 'open'),
      make('a2', 'open'),
      make('a3', 'open'),
      make('d1', 'completed'),
      make('d2', 'completed'),
    ])
    const [openSwipe, setOpenSwipe] = useState<string | null>(null)
    return (
      <EntryList
        entries={items}
        openSwipe={openSwipe}
        setOpenSwipe={setOpenSwipe}
        onOpen={vi.fn()}
        onStatus={(target, status) => {
          setItems(prev => prev.map(item => (item.id === target.id ? { ...item, status: status as Entry['status'] } : item)))
        }}
        onDelete={target => {
          // Simulate instant LAN delete returning before 210ms dissolve finishes
          setItems(prev => prev.filter(item => item.id !== target.id))
        }}
        onMigrate={vi.fn()}
        onDragStart={vi.fn()}
        draggedEntryId={undefined}
      />
    )
  }

  act(() => root.render(<Harness />))
  const pointer = (target: EventTarget, type: string, x: number) => {
    const e = new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: 10 })
    Object.defineProperty(e, 'pointerId', { value: 1 })
    target.dispatchEvent(e)
  }

  // 1. Delete first row ('a1'): even though server removed it immediately, frozen snapshot holds it at index 0 (never teleports to end)
  const firstRow = container.querySelector<HTMLElement>('[data-entry-id="a1"] .gesture-row')!
  act(() => {
    pointer(firstRow, 'pointerdown', 200)
    pointer(document, 'pointermove', 120)
    pointer(document, 'pointerup', 120)
  })
  act(() => {
    container.querySelector<HTMLButtonElement>('[data-entry-id="a1"] .action-delete')!.click()
  })
  const idsDuringDelete = Array.from(container.querySelectorAll<HTMLElement>('.entry-list > .entry-container')).map(el => el.dataset.entryId)
  expect(idsDuringDelete).toEqual(['a1', 'a2', 'a3'])
  expect(container.querySelector<HTMLElement>('[data-entry-id="a1"]')?.dataset.exiting).toBe('deleting')
  act(() => { vi.advanceTimersByTime(210) })
  expect(Array.from(container.querySelectorAll<HTMLElement>('.entry-list > .entry-container')).map(el => el.dataset.entryId)).toEqual(['a2', 'a3'])

  // 2. Real horizontal swipe past full-swipe threshold (>=160px) triggers swipe-fling-right
  const secondRow = container.querySelector<HTMLElement>('[data-entry-id="a2"] .gesture-row')!
  act(() => {
    pointer(secondRow, 'pointerdown', 20)
    pointer(document, 'pointermove', 200)
    pointer(document, 'pointerup', 200)
  })
  expect(container.querySelector<HTMLElement>('[data-entry-id="a2"]')?.dataset.exiting).toBe('swipe-fling-right')
  act(() => { vi.advanceTimersByTime(210) })
  expect(container.querySelector('.archive-tab-completed')?.textContent).toBe('Completed3')

  // 3. Restoring one of 3 completed items snaps back (150ms restore-hold), dissolves (210ms), and rolls fold counter down (-1)
  act(() => container.querySelector<HTMLButtonElement>('.archive-tab-completed')!.click())
  const completedSlot = container.querySelector<HTMLElement>('.archive-slot-completed')!
  const doneRow = completedSlot.querySelector<HTMLElement>('[data-entry-id="d1"] .gesture-row')!
  act(() => {
    pointer(doneRow, 'pointerdown', 40)
    pointer(document, 'pointermove', 120)
    pointer(document, 'pointerup', 120)
  })
  act(() => {
    completedSlot.querySelector<HTMLButtonElement>('[data-entry-id="d1"] .action-restore')!.click()
  })
  expect(completedSlot.querySelector<HTMLElement>('[data-entry-id="d1"]')?.dataset.exiting).toBe('restore-hold')
  act(() => { vi.advanceTimersByTime(150) })
  expect(completedSlot.querySelector<HTMLElement>('[data-entry-id="d1"]')?.dataset.exiting).toBe('restore-dissolve')
  act(() => { vi.advanceTimersByTime(210) })
  expect(container.querySelector('.archive-tab-completed')?.textContent).toBe('Completed2')
  expect(container.querySelector('.archive-tab-completed .fold-count-slot')?.classList.contains('is-rolling-down')).toBe(true)
  const restoredNode = container.querySelector<HTMLElement>('.entry-list [data-entry-id="d1"]')!
  expect(restoredNode.dataset.restoreEnter).toBe('true')
  expect(restoredNode.classList.contains('is-restore-entering')).toBe(true)
  act(() => { vi.advanceTimersByTime(290) })
  expect(container.querySelector<HTMLElement>('.entry-list [data-entry-id="d1"]')?.dataset.restoreEnter).toBeUndefined()
})

it('keeps swipe action buttons fixed-width without stretching, hides right actions past full left-swipe threshold, smoothly resets row to 0px, opens Migrate without triggering Delete or Detail, and keeps right-swipe identical to v1.6.1', () => {
  vi.useFakeTimers()
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  const item: Entry = {
    ...entry('fl1'),
    parent_id: null,
    status: 'open',
    scope: 'day',
    scope_key: '2026-12-20',
  }
  function Example() {
    const [open, setOpen] = useState<string | null>(null)
    return <EntryList entries={[item]} openSwipe={open} setOpenSwipe={setOpen} {...actions} />
  }
  act(() => root.render(<Example />))
  const row = container.querySelector<HTMLElement>('[data-entry-id="fl1"] .gesture-row')!
  const viewport = row.parentElement!
  Object.defineProperty(row, 'offsetWidth', { configurable: true, value: 360 }) // threshold = max(160, round(360 * 0.48)) = 173
  const rightTray = viewport.querySelector<HTMLElement>('.swipe-actions-right')!
  const deleteBtn = rightTray.querySelector<HTMLButtonElement>('.action-delete')!
  const migrateBtn = rightTray.querySelector<HTMLButtonElement>('.action-migrate')!
  const leftTray = viewport.querySelector<HTMLElement>('.swipe-actions-left')!
  const completeBtn = leftTray.querySelector<HTMLButtonElement>('.action-complete')!
  const cancelBtn = leftTray.querySelector<HTMLButtonElement>('.action-cancel')!
  const textBtn = row.querySelector<HTMLButtonElement>('.entry-text')!

  const pointer = (target: EventTarget, type: string, x: number) => {
    const e = new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: 10 })
    Object.defineProperty(e, 'pointerId', { value: 1 })
    target.dispatchEvent(e)
  }

  // 1. Drag left past 96px but below 173px threshold -> buttons stay fixed-width (no inline width stretching) and visible
  act(() => {
    pointer(row, 'pointerdown', 300)
    pointer(document, 'pointermove', 180) // dx = -120
  })
  expect(row.style.transform).toBe('translateX(-120px)')
  expect(viewport.dataset.swipeFull).toBeUndefined()
  expect(rightTray.style.width).toBe('')
  expect(rightTray.hasAttribute('inert')).toBe(false)
  expect(migrateBtn.classList.contains('is-full-armed')).toBe(false)
  expect(deleteBtn.classList.contains('is-full-collapsed')).toBe(false)

  // 2. Continue past 173px threshold (dx = -190) -> right actions immediately hide (no stretching pill bar)
  act(() => {
    pointer(document, 'pointermove', 110) // dx = -190
  })
  expect(row.style.transform).toBe('translateX(-190px)')
  expect(viewport.dataset.swipeFull).toBe('right')
  expect(rightTray.style.width).toBe('')
  expect(rightTray.classList.contains('is-full-active')).toBe(false)
  expect(rightTray.hasAttribute('inert')).toBe(true)
  expect(migrateBtn.classList.contains('is-full-armed')).toBe(false)
  expect(deleteBtn.classList.contains('is-full-collapsed')).toBe(false)

  // 3. Pull back under threshold before releasing -> right actions reappear and snap to -96px without invoking Migrate or Delete
  act(() => {
    pointer(document, 'pointermove', 180) // dx = -120
  })
  expect(viewport.dataset.swipeFull).toBeUndefined()
  expect(rightTray.hasAttribute('inert')).toBe(false)
  act(() => {
    pointer(document, 'pointerup', 180)
  })
  expect(row.style.transform).toBe('translateX(-96px)')
  expect(actions.onMigrate).not.toHaveBeenCalled()
  expect(actions.onDelete).not.toHaveBeenCalled()

  // Close snapped row
  act(() => { textBtn.click() })
  expect(row.style.transform).toBe('translateX(0px)')
  expect(actions.onOpen).not.toHaveBeenCalled()

  // 4. Full left-swipe past threshold and release -> immediately resets to 0px, keeps right actions hidden during reset, invokes Migrate once, blocks trailing click & Delete
  act(() => {
    pointer(textBtn, 'pointerdown', 300)
    pointer(document, 'pointermove', 110) // dx = -190
    pointer(document, 'pointerup', 110)
    textBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
  })
  expect(row.style.transform).toBe('translateX(0px)')
  expect(viewport.dataset.swipeOpen).toBeUndefined()
  expect(viewport.dataset.swipeTracking).toBeUndefined()
  expect(viewport.dataset.swipeFull).toBeUndefined()
  expect(viewport.dataset.swipeResetting).toBe('right')
  expect(rightTray.hasAttribute('inert')).toBe(true)
  expect(rightTray.style.width).toBe('')
  expect(actions.onMigrate).toHaveBeenCalledTimes(1)
  expect(actions.onMigrate).toHaveBeenCalledWith(expect.objectContaining({ id: 'fl1' }))
  expect(actions.onDelete).not.toHaveBeenCalled()
  expect(actions.onOpen).not.toHaveBeenCalled()

  // Reset hide guard clears cleanly after 220ms
  act(() => { vi.advanceTimersByTime(220) })
  expect(viewport.dataset.swipeResetting).toBeUndefined()

  // 5. Right-swipe remains 100% identical to v1.6.1: no stretching, no is-full-armed/collapsed, no data-swipe-full
  act(() => {
    pointer(row, 'pointerdown', 20)
    pointer(document, 'pointermove', 210) // dx = +190
  })
  expect(viewport.dataset.swipeFull).toBeUndefined()
  expect(leftTray.style.width).toBe('')
  expect(leftTray.classList.contains('is-full-active')).toBe(false)
  expect(completeBtn.classList.contains('is-full-armed')).toBe(false)
  expect(cancelBtn.classList.contains('is-full-collapsed')).toBe(false)
  act(() => {
    pointer(document, 'pointermove', 60) // pull back to dx = +40 -> cancel before release
    pointer(document, 'pointerup', 60)
  })
  expect(row.style.transform).toBe('translateX(0px)')
})

it('supports full left-swipe Move trigger and reset for Moved and Completed archived entries in bar and month-inline modes', () => {
  vi.useFakeTimers()
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  const make = (id: string, overrides: Partial<Entry>): Entry => ({
    ...entry(id),
    parent_id: null,
    scope: 'day',
    scope_key: '2026-12-20',
    ...overrides,
  })
  const movedItem = make('mov-full', {
    title: 'Moved Task',
    status: 'migrated',
    forwarded_to: { id: 't-next', scope: 'day', scope_key: '2026-12-21', status: 'open' },
  })
  const completedItem = make('done-full', {
    title: 'Completed Task',
    status: 'completed',
  })
  const pointer = (target: EventTarget, type: string, x: number) => {
    const e = new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: 10 })
    Object.defineProperty(e, 'pointerId', { value: 1 })
    target.dispatchEvent(e)
  }

  function BarExample() {
    const [open, setOpen] = useState<string | null>(null)
    return <EntryList entries={[movedItem, completedItem]} openSwipe={open} setOpenSwipe={setOpen} {...actions} />
  }
  act(() => root.render(<BarExample />))

  // 1. Expand Moved archive tab -> full left-swipe hides right actions without stretching, resets to 0px, invokes onMigrate, never triggers Delete/Open
  act(() => container.querySelector<HTMLButtonElement>('.archive-tab-moved')!.click())
  const movedSlot = container.querySelector<HTMLElement>('.archive-slot-moved')!
  const movedRow = movedSlot.querySelector<HTMLElement>('[data-entry-id="mov-full"] .gesture-row')!
  const movedViewport = movedRow.parentElement!
  const movedRightTray = movedViewport.querySelector<HTMLElement>('.swipe-actions-right')!
  const movedTextBtn = movedRow.querySelector<HTMLButtonElement>('.entry-text')!

  act(() => {
    pointer(movedTextBtn, 'pointerdown', 240)
    pointer(document, 'pointermove', 60) // dx = -180 >= 160
  })
  expect(movedViewport.dataset.swipeFull).toBe('right')
  expect(movedRightTray.style.width).toBe('')
  expect(movedRightTray.hasAttribute('inert')).toBe(true)
  act(() => {
    pointer(document, 'pointerup', 60)
    movedTextBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
  })
  expect(movedRow.style.transform).toBe('translateX(0px)')
  expect(movedViewport.dataset.swipeOpen).toBeUndefined()
  expect(movedViewport.dataset.swipeFull).toBeUndefined()
  expect(actions.onMigrate).toHaveBeenCalledTimes(1)
  expect(actions.onMigrate).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'mov-full' }))
  expect(actions.onDelete).not.toHaveBeenCalled()
  expect(actions.onOpen).not.toHaveBeenCalled()

  // 2. Expand Completed archive tab -> same full left-swipe Move behavior
  act(() => container.querySelector<HTMLButtonElement>('.archive-tab-completed')!.click())
  const completedSlot = container.querySelector<HTMLElement>('.archive-slot-completed')!
  const doneRow = completedSlot.querySelector<HTMLElement>('[data-entry-id="done-full"] .gesture-row')!
  act(() => {
    pointer(doneRow, 'pointerdown', 240)
    pointer(document, 'pointermove', 60)
    pointer(document, 'pointerup', 60)
  })
  expect(doneRow.style.transform).toBe('translateX(0px)')
  expect(actions.onMigrate).toHaveBeenCalledTimes(2)
  expect(actions.onMigrate).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'done-full' }))
  expect(actions.onDelete).not.toHaveBeenCalled()

  // 3. Week/Month inline archive mode -> Moved entry also supports full left-swipe Move trigger
  function InlineExample() {
    const [open, setOpen] = useState<string | null>(null)
    return <EntryList entries={[movedItem]} archiveMode="month-inline" openSwipe={open} setOpenSwipe={setOpen} {...actions} />
  }
  act(() => root.render(<InlineExample />))
  act(() => container.querySelector<HTMLButtonElement>('.month-archive-summary')!.click())
  const inlineMovedRow = container.querySelector<HTMLElement>('.month-archive-slot [data-entry-id="mov-full"] .gesture-row')!
  act(() => {
    pointer(inlineMovedRow, 'pointerdown', 240)
    pointer(document, 'pointermove', 60)
  })
  expect(inlineMovedRow.parentElement?.dataset.swipeFull).toBe('right')
  act(() => {
    pointer(document, 'pointerup', 60)
  })
  expect(inlineMovedRow.style.transform).toBe('translateX(0px)')
  expect(actions.onMigrate).toHaveBeenCalledTimes(3)
  expect(actions.onDelete).not.toHaveBeenCalled()
})

it('blocks full left-swipe and never triggers Delete or Migrate when Move button is not rendered', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  const pointer = (target: EventTarget, type: string, x: number) => {
    const e = new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: 10 })
    Object.defineProperty(e, 'pointerId', { value: 1 })
    target.dispatchEvent(e)
  }

  // Case 1: onMigrate omitted
  function NoMigrateProp() {
    const [open, setOpen] = useState<string | null>(null)
    return (
      <EntryList
        entries={[entry('no-prop')]}
        openSwipe={open}
        setOpenSwipe={setOpen}
        onOpen={actions.onOpen}
        onStatus={actions.onStatus}
        onDelete={actions.onDelete}
        onDragStart={actions.onDragStart}
        draggedEntryId={undefined}
      />
    )
  }
  act(() => root.render(<NoMigrateProp />))
  const row1 = container.querySelector<HTMLElement>('[data-entry-id="no-prop"] .gesture-row')!
  const vp1 = row1.parentElement!
  expect(vp1.querySelector('.action-migrate')).toBeNull()
  expect(vp1.querySelector('.swipe-actions-right')?.classList.contains('is-single-action')).toBe(true)

  act(() => {
    pointer(row1, 'pointerdown', 300)
    pointer(document, 'pointermove', 40) // dx = -260
  })
  expect(row1.style.transform).toBe('translateX(-48px)')
  expect(vp1.dataset.swipeFull).toBeUndefined()
  act(() => {
    pointer(document, 'pointerup', 40)
  })
  expect(row1.style.transform).toBe('translateX(-48px)')
  expect(actions.onDelete).not.toHaveBeenCalled()
  expect(actions.onMigrate).not.toHaveBeenCalled()

  // Case 2: canMigrate returns false for a specific row
  function SelectiveMigrate() {
    const [open, setOpen] = useState<string | null>(null)
    return (
      <EntryList
        entries={[entry('blocked'), entry('allowed')]}
        openSwipe={open}
        setOpenSwipe={setOpen}
        canMigrate={e => e.id === 'allowed'}
        {...actions}
      />
    )
  }
  act(() => root.render(<SelectiveMigrate />))
  const blockedRow = container.querySelector<HTMLElement>('[data-entry-id="blocked"] .gesture-row')!
  expect(blockedRow.parentElement!.querySelector('.action-migrate')).toBeNull()
  act(() => {
    pointer(blockedRow, 'pointerdown', 300)
    pointer(document, 'pointermove', 40)
    pointer(document, 'pointerup', 40)
  })
  expect(blockedRow.style.transform).toBe('translateX(-48px)')
  expect(blockedRow.parentElement!.dataset.swipeFull).toBeUndefined()
  expect(actions.onMigrate).not.toHaveBeenCalled()
  expect(actions.onDelete).not.toHaveBeenCalled()

  // Allowed sibling row still triggers full left-swipe Migrate cleanly
  const allowedRow = container.querySelector<HTMLElement>('[data-entry-id="allowed"] .gesture-row')!
  act(() => {
    pointer(allowedRow, 'pointerdown', 300)
    pointer(document, 'pointermove', 100)
    pointer(document, 'pointerup', 100)
  })
  expect(allowedRow.style.transform).toBe('translateX(0px)')
  expect(actions.onMigrate).toHaveBeenCalledTimes(1)
  expect(actions.onMigrate).toHaveBeenCalledWith(expect.objectContaining({ id: 'allowed' }))
  expect(actions.onDelete).not.toHaveBeenCalled()
})

it('cancels touchClickFallback during full left-swipe so no delayed detail open or delete fires on Android WebView', () => {
  vi.useFakeTimers()
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const cleanupFallback = installTouchClickFallback()
  try {
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    function Example() {
      const [open, setOpen] = useState<string | null>(null)
      return <EntryList entries={[entry('t-full')]} openSwipe={open} setOpenSwipe={setOpen} {...actions} />
    }
    act(() => root.render(<Example />))
    const row = container.querySelector<HTMLElement>('[data-entry-id="t-full"] .gesture-row')!
    const textBtn = row.querySelector<HTMLButtonElement>('.entry-text')!
    const dispatchTouch = (target: EventTarget, type: string, x: number) => {
      target.dispatchEvent(new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        button: 0,
        clientX: x,
        clientY: 10,
        pointerId: 7,
        pointerType: 'touch',
        isPrimary: true,
      }))
    }
    act(() => {
      dispatchTouch(textBtn, 'pointerdown', 260)
      dispatchTouch(document, 'pointermove', 80)
      dispatchTouch(document, 'pointerup', 80)
      vi.advanceTimersByTime(300)
    })
    expect(row.style.transform).toBe('translateX(0px)')
    expect(actions.onMigrate).toHaveBeenCalledTimes(1)
    expect(actions.onOpen).not.toHaveBeenCalled()
    expect(actions.onDelete).not.toHaveBeenCalled()
  } finally {
    cleanupFallback()
  }
})
