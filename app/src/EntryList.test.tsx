import { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { EntryList } from './EntryList'
import type { Entry } from './lib/types'
import { useEntryDrag } from './useEntryDrag'

const entry = (id:string) => ({id,title:id,type:'task',status:'open',content_md:'',children:[]} as unknown as Entry)
const actions = {onOpen:vi.fn(),onStatus:vi.fn(),onDelete:vi.fn(),onArchive:vi.fn(),onMigrate:vi.fn(),onDragStart:vi.fn(),draggedEntryId:undefined}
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
  expect(rows[0].parentElement?.querySelector('.swipe-actions:not([inert])')?.classList.contains('swipe-actions-right')).toBe(true)
  act(()=>pointer(document,'pointerup',25))
  expect(rows[0].style.transform).toBe('translateX(-144px)')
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

it('hides MOVED FORWARD group when empty, groups migrated/scheduled entries separately, and shows forwarded tracking badges without counting in COMPLETED', () => {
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

  // 1. No migrated/scheduled entries -> strictly no MOVED FORWARD fold rendered
  act(() => root.render(
    <EntryList {...actions} entries={[make({ id: 'open1', title: 'Open' })]} openSwipe={null} setOpenSwipe={vi.fn()} />,
  ))
  expect(container.querySelector('.fold-moved')).toBeNull()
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
  const folds = Array.from(container.querySelectorAll('details.fold'))
  expect(folds.map(f => f.querySelector('summary')?.textContent)).toEqual(['1 COMPLETED', '3 MOVED FORWARD'])
  const movedFold = container.querySelector<HTMLDetailsElement>('.fold-moved')!
  expect(movedFold.open).toBe(false)
  const badges = Array.from(movedFold.querySelectorAll('.forwarded-badge')).map(el => ({
    text: el.textContent,
    completed: el.classList.contains('is-completed'),
    open: el.classList.contains('is-open'),
    deleted: el.classList.contains('is-deleted'),
  }))
  expect(badges).toEqual([
    { text: '→ W02', completed: false, open: true, deleted: false },
    { text: '✓ Jan 5', completed: true, open: false, deleted: false },
    { text: 'Deleted', completed: false, open: false, deleted: true },
  ])
  // Completed forwarded target displays checked checkbox (SquareCheck)
  const doneRow = movedFold.querySelector('[data-entry-id="mov2"]')!
  expect(doneRow.querySelector('.entry-row')?.classList.contains('is-forwarded-done')).toBe(true)
  expect(doneRow.querySelector('.entry-mark .lucide-square-check')).not.toBeNull()
  // Deleted forwarded target displays unboxed X mark + strikethrough class + Deleted pill
  const deletedRow = movedFold.querySelector('[data-entry-id="mov3"]')!
  expect(deletedRow.querySelector('.entry-row')?.classList.contains('is-forwarded-deleted')).toBe(true)
  expect(deletedRow.querySelector('.entry-mark .mark-deleted')).not.toBeNull()
  expect(deletedRow.querySelector('.entry-mark .lucide-square')).toBeNull()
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
  const fold = container.querySelector<HTMLDetailsElement>('details.fold-cancelled')!
  fold.open = true
  const row = fold.querySelector<HTMLElement>('.gesture-row')!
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
  const fold = container.querySelector<HTMLDetailsElement>('details.fold-completed')!
  fold.open = true
  const row = fold.querySelector<HTMLElement>('.gesture-row')!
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
