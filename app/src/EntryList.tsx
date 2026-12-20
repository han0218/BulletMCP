import {Mark} from './JournalUI'
import {FileText, RotateCcw} from 'lucide-react'
import { Fragment, useEffect, useRef, useState } from 'react'
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, TouchEvent as ReactTouchEvent } from 'react'
import { formatScopeTarget, scopeYear } from './lib/date'
import type { Entry } from './lib/types'
import type { DropIndicator, StartEntryDrag } from './useEntryDrag'

type Actions = {
  onOpen: (entry:Entry)=>void
  onStatus: (entry:Entry,status:string)=>void
  onDelete: (entry:Entry)=>void
  onArchive: (entry:Entry)=>void
  onMigrate: (entry:Entry)=>void
  onDragStart: StartEntryDrag
  draggedEntryId: string | undefined
  openSwipe: string | null
  setOpenSwipe: (id:string | null)=>void
  dropIndicator?: DropIndicator | null
  expandedIds?: ReadonlySet<string>
  onToggleExpand?: (id:string)=>void
}

const LEFT_ACTION_WIDTH = 96
const RIGHT_ACTION_WIDTH = 144

const isForwardedEntry = (entry: Entry) => entry.status === 'migrated' || entry.status === 'scheduled'

export function EntryList({entries,...actions}:{entries:Entry[]} & Actions) {
  const active = entries.filter(entry => !['completed','cancelled','migrated','scheduled'].includes(entry.status))
  const completed = entries.filter(entry => entry.status === 'completed')
  const cancelled = entries.filter(entry => entry.status === 'cancelled')
  const moved = entries.filter(isForwardedEntry)
  const topLineIndex = actions.dropIndicator?.kind === 'line' && actions.dropIndicator.parentId === null ? actions.dropIndicator.index : null
  return <><div className="entry-list">{active.map((entry,index) => <Fragment key={entry.id}>{topLineIndex === index && <div className="drop-indicator" aria-hidden="true" data-drop-index={index}/>}<EntryRow entry={entry} {...actions}/></Fragment>)}{topLineIndex === active.length && active.length > 0 && <div className="drop-indicator" aria-hidden="true" data-drop-index={active.length}/>}</div>{completed.length > 0 && <details className="fold fold-completed"><summary>{completed.length} COMPLETED</summary>{completed.map(entry=><EntryRow key={entry.id} entry={entry} {...actions}/>)}</details>}{cancelled.length > 0 && <details className="fold fold-cancelled"><summary>{cancelled.length} CANCELLED</summary>{cancelled.map(entry=><EntryRow key={entry.id} entry={entry} {...actions}/>)}</details>}{moved.length > 0 && <details className="fold fold-moved"><summary>{moved.length} MOVED FORWARD</summary>{moved.map(entry=><EntryRow key={entry.id} entry={entry} {...actions}/>)}</details>}</>
}

function EntryRow({entry,...actions}:{entry:Entry} & Actions) {
  const [localExpanded,setLocalExpanded]=useState(false), [offset,setOffset]=useState(0), [tracking,setTracking]=useState(false)
  const expanded = actions.onToggleExpand ? !!actions.expandedIds?.has(entry.id) : localExpanded
  const toggleExpanded = () => actions.onToggleExpand ? actions.onToggleExpand(entry.id) : setLocalExpanded(!localExpanded)
  const isNestTarget = actions.dropIndicator?.kind === 'nest' && actions.dropIndicator.targetId === entry.id
  const subLineIndex = actions.dropIndicator?.kind === 'line' && actions.dropIndicator.parentId === entry.id ? actions.dropIndicator.index : null
  const dragging = actions.draggedEntryId === entry.id
  const offsetRef=useRef(0)
  const setPosition=(value:number)=>{offsetRef.current=value;setOffset(value)}
  useEffect(()=>{if(actions.openSwipe!==entry.id && !tracking)setPosition(0)},[actions.openSwipe,entry.id,tracking])
  const suppressed=useRef(false)
  const suppressTimer=useRef<number|undefined>(undefined)
  const clearSuppressed=()=>{window.clearTimeout(suppressTimer.current);suppressTimer.current=undefined;suppressed.current=false}
  const suppressTrailingClick=()=>{
    suppressed.current=true
    window.clearTimeout(suppressTimer.current)
    suppressTimer.current=window.setTimeout(()=>{suppressTimer.current=undefined;suppressed.current=false},0)
  }
  const cleanup=useRef<(()=>void)|null>(null)
  useEffect(()=>()=>{cleanup.current?.();window.clearTimeout(suppressTimer.current)},[])
  const down=(event:ReactPointerEvent<HTMLDivElement>)=>{
    if ((event.target as HTMLElement).closest('.swipe-actions')) {
      clearSuppressed()
      return
    }
    if ((event.target as HTMLElement).closest('.expand-entry')) {
      clearSuppressed()
      return
    }
    if (event.button!==0 || event.isPrimary === false || cleanup.current || dragging) return
    event.stopPropagation()
    clearSuppressed()
    if(actions.openSwipe!==entry.id)actions.setOpenSwipe(null)
    const startOffset=offsetRef.current
    const row=event.currentTarget
    const {clientX:x,clientY:y,pointerId:id,target}=event
    let swiping=false
    const removeListeners=()=>{
      window.clearTimeout(timer)
      document.removeEventListener('pointermove',move)
      document.removeEventListener('pointerup',up)
      document.removeEventListener('pointercancel',cancel)
      window.removeEventListener('blur',interrupt)
      document.removeEventListener('visibilitychange',hidden)
      cleanup.current=null
    }
    const move=(e:PointerEvent)=>{
      if(e.pointerId!==id)return
      const dx=e.clientX-x,dy=e.clientY-y
      if(Math.hypot(dx,dy)>8)window.clearTimeout(timer)
      if(swiping || (Math.abs(dx)>8 && Math.abs(dx)>Math.abs(dy)*1.3)){
        if(e.cancelable)e.preventDefault()
        swiping=true
        setTracking(true)
        setPosition(Math.max(-RIGHT_ACTION_WIDTH,Math.min(LEFT_ACTION_WIDTH,startOffset+dx)))
      }
    }
    const up=(e:PointerEvent)=>{
      if(e.pointerId!==id)return
      if(swiping){
        suppressTrailingClick()
        const next=offsetRef.current>40?LEFT_ACTION_WIDTH:offsetRef.current<-55?-RIGHT_ACTION_WIDTH:0
        setPosition(next)
        actions.setOpenSwipe(next?entry.id:null)
      }
      setTracking(false)
      removeListeners()
    }
    const interrupt=()=>{
      suppressTrailingClick()
      setPosition(startOffset)
      setTracking(false)
      removeListeners()
    }
    const cancel=(e:PointerEvent)=>{if(e.pointerId===id)interrupt()}
    const hidden=()=>{if(document.visibilityState==='hidden')interrupt()}
    const timer=window.setTimeout(()=>{
      removeListeners()
      suppressTrailingClick()
      actions.onDragStart(entry,row,{id,x,y,target})
      setPosition(0)
      setTracking(false)
      actions.setOpenSwipe(null)
    },240)
    document.addEventListener('pointermove',move,{passive:false})
    document.addEventListener('pointerup',up)
    document.addEventListener('pointercancel',cancel)
    window.addEventListener('blur',interrupt)
    document.addEventListener('visibilitychange',hidden)
    cleanup.current=removeListeners
  }
  const guarded=(fn:()=>void)=>{if(offsetRef.current){setPosition(0);actions.setOpenSwipe(null);return}fn()}
  const act=(event:ReactMouseEvent<HTMLButtonElement>,fn:()=>void)=>{event.stopPropagation();clearSuppressed();setPosition(0);actions.setOpenSwipe(null);fn()}
  const forwarded = isForwardedEntry(entry)
  const isCompleted = entry.status === 'completed'
  const isCancelled = entry.status === 'cancelled'
  const target = entry.forwarded_to
  const targetLabel = target ? formatScopeTarget(target.scope, target.scope_key, scopeYear(entry.scope_key)) : null
  const forwardedDone = forwarded && target?.status === 'completed'
  const forwardedDeleted = forwarded && target?.status === 'deleted'
  const swipeOpenSide = !tracking && !dragging && offset > 0 ? 'left' : !tracking && !dragging && offset < 0 ? 'right' : undefined
  const stopActionPointer = (event: ReactPointerEvent<HTMLElement>) => {
    event.stopPropagation()
    clearSuppressed()
  }
  const stopActionTouch = (event: ReactTouchEvent<HTMLElement>) => {
    event.stopPropagation()
    clearSuppressed()
  }
  const actionGuard = {
    onPointerDown: stopActionPointer,
    onTouchStart: stopActionTouch,
  }
  return <div className="entry-container" data-entry-id={entry.id} data-nest-target={isNestTarget ? 'true' : undefined}>
    <div className="swipe-viewport" data-swipe-side={offset>0?'left':offset<0?'right':undefined} data-swipe-open={swipeOpenSide} data-drag-source={dragging || undefined} data-swipe-tracking={tracking || undefined}>
    <div className="swipe-actions swipe-actions-left" inert={dragging || offset<=0} {...actionGuard}>{isCompleted ? <button type="button" className="action-restore" aria-label="Restore" {...actionGuard} onClick={event=>act(event,()=>actions.onStatus(entry,'open'))}><RotateCcw aria-hidden="true"/></button> : <button type="button" className="action-complete" aria-label="Complete" disabled={forwarded} {...actionGuard} onClick={event=>act(event,()=>actions.onStatus(entry,'completed'))}>✓</button>}{isCancelled ? <button type="button" className="action-restore" aria-label="Restore" {...actionGuard} onClick={event=>act(event,()=>actions.onStatus(entry,'open'))}><RotateCcw aria-hidden="true"/></button> : <button type="button" className="action-cancel" aria-label="Cancel" disabled={forwarded} {...actionGuard} onClick={event=>act(event,()=>actions.onStatus(entry,'cancelled'))}>⊗</button>}</div>
    <div className="swipe-actions swipe-actions-right" inert={dragging || offset>=0} {...actionGuard}><button type="button" className="action-delete" aria-label="Delete" {...actionGuard} onClick={event=>act(event,()=>actions.onDelete(entry))}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3m3 0-1 13H7L6 7m4 4v5m4-5v5"/></svg></button><button type="button" className="action-archive" aria-label="Archive" {...actionGuard} onClick={event=>act(event,()=>actions.onArchive(entry))}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h16v4H4zM5 9v10h14V9m-9 4h4"/></svg></button><button type="button" className="action-migrate" aria-label="Migrate" {...actionGuard} onClick={event=>act(event,()=>actions.onMigrate(entry))}>»</button></div>
    <div className={`entry-row gesture-row ${tracking?'tracking':''}${forwardedDone?' is-forwarded-done':''}${forwardedDeleted?' is-forwarded-deleted':''}`} style={{transform:`translateX(${offset}px)`}} onPointerDown={down} onContextMenu={event=>{if(cleanup.current)event.preventDefault()}} onClick={event=>{if(event.target===event.currentTarget)guarded(()=>{})}} onClickCapture={event=>{if((event.target as Element | null)?.closest('.swipe-actions')){clearSuppressed();return}if(suppressed.current && event.detail!==0){clearSuppressed();event.preventDefault();event.stopPropagation()}}}>
      <button className="entry-mark" disabled={forwarded} aria-label={forwardedDeleted?'Target deleted':forwarded?'Moved forward':entry.status==='open'?'Complete task':'Reopen task'} onClick={()=>guarded(()=>!forwarded&&entry.type==='task'&&actions.onStatus(entry,entry.status==='completed'?'open':'completed'))}><Mark entry={entry}/></button>
      <button className="entry-text" onClick={()=>guarded(()=>actions.onOpen(entry))}><span>{entry.title}</span>{entry.content_md && <small><FileText size={14}/></small>}</button>
      {forwarded && (
        target?.status === 'deleted'
          ? <span className="forwarded-badge is-deleted">Deleted</span>
          : target?.status === 'completed'
            ? <span className="forwarded-badge is-completed">✓ {targetLabel}</span>
            : target?.status === 'cancelled'
              ? <span className="forwarded-badge is-cancelled">⊗ {targetLabel}</span>
              : target
                ? <span className="forwarded-badge is-open">→ {targetLabel}</span>
                : <span className="forwarded-badge is-missing">{entry.status}</span>
      )}
      {!!entry.children?.length && <button className="expand-entry" aria-label={`${expanded?'Collapse':'Expand'} ${entry.children.length} sub-entries`} aria-expanded={expanded} onClick={event=>{event.stopPropagation();toggleExpanded()}}>{entry.children.length} {expanded?'⌃':'⌄'}</button>}
    </div>
    </div>
    {expanded && !!entry.children?.length && <div className="sub-entries" data-sub-list={entry.id}>
      {entry.children.map((child,index) => <Fragment key={child.id}>
        {subLineIndex === index && <div className="drop-indicator sub-drop-indicator" aria-hidden="true" data-drop-parent={entry.id} data-drop-index={index}/>}
        <SubEntryRow child={child} parentId={entry.id} {...actions}/>
      </Fragment>)}
      {subLineIndex === entry.children.length && <div className="drop-indicator sub-drop-indicator" aria-hidden="true" data-drop-parent={entry.id} data-drop-index={entry.children.length}/>}
    </div>}
  </div>
}

function SubEntryRow({child,parentId,...actions}:{child:Entry,parentId:string} & Actions) {
  const dragging = actions.draggedEntryId === child.id
  const suppressed = useRef(false)
  const suppressTimer = useRef<number | undefined>(undefined)
  const clearSuppressed = () => { window.clearTimeout(suppressTimer.current); suppressTimer.current = undefined; suppressed.current = false }
  const suppressTrailingClick = () => {
    suppressed.current = true
    window.clearTimeout(suppressTimer.current)
    suppressTimer.current = window.setTimeout(() => { suppressTimer.current = undefined; suppressed.current = false }, 0)
  }
  const cleanup = useRef<(()=>void)|null>(null)
  useEffect(()=>()=>{cleanup.current?.();window.clearTimeout(suppressTimer.current)},[])
  const down = (event:ReactPointerEvent<HTMLDivElement>) => {
    if (event.button!==0 || event.isPrimary === false || cleanup.current || dragging) return
    event.stopPropagation()
    clearSuppressed()
    actions.setOpenSwipe(null)
    const row = event.currentTarget
    const {clientX:x,clientY:y,pointerId:id,target} = event
    const removeListeners = () => {
      window.clearTimeout(timer)
      document.removeEventListener('pointermove',move)
      document.removeEventListener('pointerup',up)
      document.removeEventListener('pointercancel',cancel)
      window.removeEventListener('blur',interrupt)
      document.removeEventListener('visibilitychange',hidden)
      cleanup.current = null
    }
    const move = (e:PointerEvent) => {
      if (e.pointerId !== id) return
      if (Math.hypot(e.clientX - x, e.clientY - y) > 8) removeListeners()
    }
    const up = (e:PointerEvent) => { if (e.pointerId === id) removeListeners() }
    const interrupt = () => { suppressTrailingClick(); removeListeners() }
    const cancel = (e:PointerEvent) => { if (e.pointerId === id) interrupt() }
    const hidden = () => { if (document.visibilityState === 'hidden') interrupt() }
    const timer = window.setTimeout(() => {
      removeListeners()
      suppressTrailingClick()
      actions.onDragStart(child,row,{id,x,y,target})
    }, 240)
    document.addEventListener('pointermove',move)
    document.addEventListener('pointerup',up)
    document.addEventListener('pointercancel',cancel)
    window.addEventListener('blur',interrupt)
    document.addEventListener('visibilitychange',hidden)
    cleanup.current = removeListeners
  }
  return <div className="entry-row sub-entry-row" data-entry-id={child.id} data-parent-id={parentId} data-drag-source={dragging || undefined} onPointerDown={down} onContextMenu={event=>{if(cleanup.current)event.preventDefault()}} onClickCapture={event=>{if(suppressed.current && event.detail!==0){clearSuppressed();event.preventDefault();event.stopPropagation()}}}>
    <button className="entry-mark" aria-label={child.status==='completed'?'Reopen sub-entry':'Complete sub-entry'} onClick={()=>actions.onStatus(child,child.status==='completed'?'open':'completed')}><Mark entry={child}/></button>
    <button className="entry-text" onClick={()=>actions.onOpen(child)}><span>{child.title}</span></button>
  </div>
}
