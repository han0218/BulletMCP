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
  expect(rows[1].style.transform).toBe('translateX(144px)')
  expect(rows[1].parentElement?.querySelector('.swipe-actions:not([inert])')?.classList.contains('swipe-actions-left')).toBe(true)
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
