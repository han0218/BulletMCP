import {Mark} from './JournalUI'
import {FileText} from 'lucide-react'
import { Fragment, useEffect, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'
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

const ACTION_WIDTH = 144

export function EntryList({entries,...actions}:{entries:Entry[]} & Actions) {
  const active = entries.filter(entry => !['completed','cancelled'].includes(entry.status))
  const topLineIndex = actions.dropIndicator?.kind === 'line' && actions.dropIndicator.parentId === null ? actions.dropIndicator.index : null
  return <><div className="entry-list">{active.map((entry,index) => <Fragment key={entry.id}>{topLineIndex === index && <div className="drop-indicator" aria-hidden="true" data-drop-index={index}/>}<EntryRow entry={entry} {...actions}/></Fragment>)}{topLineIndex === active.length && active.length > 0 && <div className="drop-indicator" aria-hidden="true" data-drop-index={active.length}/>}</div>{(['completed','cancelled'] as const).map(status => {const group=entries.filter(entry=>entry.status===status);return group.length>0 && <details className="fold" key={status}><summary>{group.length} {status.toUpperCase()}</summary>{group.map(entry=><EntryRow key={entry.id} entry={entry} {...actions}/>)}</details>})}</>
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
  const cleanup=useRef<(()=>void)|null>(null)
  useEffect(()=>()=>cleanup.current?.(),[])
  const down=(event:ReactPointerEvent<HTMLDivElement>)=>{
    if (event.button!==0 || event.isPrimary === false || cleanup.current || dragging || (event.target as HTMLElement).closest('.expand-entry')) return
    event.stopPropagation()
    suppressed.current=false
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
      if(Math.abs(dx)>8 && Math.abs(dx)>Math.abs(dy)*1.3){
        if(e.cancelable)e.preventDefault()
        swiping=true
        setTracking(true)
        setPosition(Math.max(-ACTION_WIDTH,Math.min(ACTION_WIDTH,startOffset+dx)))
      }
    }
    const up=(e:PointerEvent)=>{
      if(e.pointerId!==id)return
      if(swiping){
        suppressed.current=true
        const next=Math.abs(offsetRef.current)>55?Math.sign(offsetRef.current)*ACTION_WIDTH:0
        setPosition(next)
        actions.setOpenSwipe(next?entry.id:null)
      }
      setTracking(false)
      removeListeners()
    }
    const interrupt=()=>{
      suppressed.current=true
      setPosition(startOffset)
      setTracking(false)
      removeListeners()
    }
    const cancel=(e:PointerEvent)=>{if(e.pointerId===id)interrupt()}
    const hidden=()=>{if(document.visibilityState==='hidden')interrupt()}
    const timer=window.setTimeout(()=>{
      removeListeners()
      suppressed.current=true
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
  const act=(fn:()=>void)=>{setPosition(0);actions.setOpenSwipe(null);fn()}
  return <div className="entry-container" data-entry-id={entry.id} data-nest-target={isNestTarget ? 'true' : undefined}>
    <div className="swipe-viewport" data-swipe-side={offset>0?'left':offset<0?'right':undefined} data-drag-source={dragging || undefined} data-swipe-tracking={tracking || undefined}>
    <div className="swipe-actions swipe-actions-left" inert={dragging || offset<=0}><button className="action-complete" aria-label="Complete" onClick={()=>act(()=>actions.onStatus(entry,'completed'))}>✓</button><button className="action-cancel" aria-label="Cancel" onClick={()=>act(()=>actions.onStatus(entry,'cancelled'))}>⊗</button><button className="action-more" aria-label="More" onClick={()=>act(()=>actions.onOpen(entry))}>···</button></div>
    <div className="swipe-actions swipe-actions-right" inert={dragging || offset>=0}><button className="action-delete" aria-label="Delete" onClick={()=>act(()=>actions.onDelete(entry))}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3m3 0-1 13H7L6 7m4 4v5m4-5v5"/></svg></button><button className="action-archive" aria-label="Archive" onClick={()=>act(()=>actions.onArchive(entry))}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h16v4H4zM5 9v10h14V9m-9 4h4"/></svg></button><button className="action-migrate" aria-label="Migrate" onClick={()=>act(()=>actions.onMigrate(entry))}>»</button></div>
    <div className={`entry-row gesture-row ${tracking?'tracking':''}`} style={{transform:`translateX(${offset}px)`}} onPointerDown={down} onContextMenu={event=>{if(cleanup.current)event.preventDefault()}} onClick={event=>{if(event.target===event.currentTarget)guarded(()=>{})}} onClickCapture={event=>{if(suppressed.current && event.detail!==0){suppressed.current=false;event.preventDefault();event.stopPropagation()}}}>
      <button className="entry-mark" aria-label={entry.status==='open'?'Complete task':'Reopen task'} onClick={()=>guarded(()=>entry.type==='task'&&actions.onStatus(entry,entry.status==='completed'?'open':'completed'))}><Mark entry={entry}/></button>
      <button className="entry-text" onClick={()=>guarded(()=>actions.onOpen(entry))}><span>{entry.title}</span>{entry.content_md && <small><FileText size={14}/></small>}</button>
      {(entry.status==='migrated'||entry.status==='scheduled') && <small className="muted">{entry.status}</small>}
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
  const cleanup = useRef<(()=>void)|null>(null)
  useEffect(()=>()=>cleanup.current?.(),[])
  const down = (event:ReactPointerEvent<HTMLDivElement>) => {
    if (event.button!==0 || event.isPrimary === false || cleanup.current || dragging) return
    event.stopPropagation()
    suppressed.current = false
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
    const interrupt = () => { suppressed.current = true; removeListeners() }
    const cancel = (e:PointerEvent) => { if (e.pointerId === id) interrupt() }
    const hidden = () => { if (document.visibilityState === 'hidden') interrupt() }
    const timer = window.setTimeout(() => {
      removeListeners()
      suppressed.current = true
      actions.onDragStart(child,row,{id,x,y,target})
    }, 240)
    document.addEventListener('pointermove',move)
    document.addEventListener('pointerup',up)
    document.addEventListener('pointercancel',cancel)
    window.addEventListener('blur',interrupt)
    document.addEventListener('visibilitychange',hidden)
    cleanup.current = removeListeners
  }
  return <div className="entry-row sub-entry-row" data-entry-id={child.id} data-parent-id={parentId} data-drag-source={dragging || undefined} onPointerDown={down} onContextMenu={event=>{if(cleanup.current)event.preventDefault()}} onClickCapture={event=>{if(suppressed.current && event.detail!==0){suppressed.current=false;event.preventDefault();event.stopPropagation()}}}>
    <button className="entry-mark" aria-label={child.status==='completed'?'Reopen sub-entry':'Complete sub-entry'} onClick={()=>actions.onStatus(child,child.status==='completed'?'open':'completed')}><Mark entry={child}/></button>
    <button className="entry-text" onClick={()=>actions.onOpen(child)}><span>{child.title}</span></button>
  </div>
}
