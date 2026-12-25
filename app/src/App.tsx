import { useTimelineSwipe } from './useTimelineSwipe'
import { Menu, ChevronLeft, ChevronRight, Plus, X, BookOpen, ChartNoAxesColumn, Settings2, CalendarDays, CalendarRange, Calendar, LayoutGrid, Sparkle, Flame, Pause, Ellipsis } from 'lucide-react'
import {MiniCalendar, Mark, Ring} from './JournalUI'
import { App as NativeApp } from '@capacitor/app'
import { Capacitor } from '@capacitor/core'
import { useEffect, useEffectEvent, useRef, useState } from 'react'
import type { FocusEvent as ReactFocusEvent } from 'react'
import { useJournal } from './store'
import { ApiError } from './lib/storage'
import type { Api } from './lib/storage'
import { addDays, dateKey, keyFor, parseDate, weekDays } from './lib/date'
import type { Connection, DailyFocus, Entry, EntryType, Habit, Heatmap, Scope } from './lib/types'
import { EntryList } from './EntryList'
import { DeleteCascadeModal, MoveForwardModal, ReassignConfirmModal } from './MoveForwardModal'
import { useEntryDrag, type MoveTarget } from './useEntryDrag'
import { useDraft, type Draft } from './useDraft'
import {
  checkForAppUpdate,
  downloadAndInstallUpdate,
  formatBytes,
  getLocalAppVersion,
  isAndroidUpdaterSupported,
  type AppVersionInfo,
  type AvailableUpdate,
  type DownloadProgress,
} from './appUpdater'
import './style.css'

const scopes: Scope[] = ['day','week','month','year']
const title = (value: string) => value[0].toUpperCase()+value.slice(1)
const shortDate = (date: Date) => date.toLocaleDateString('en-US',{month:'short',day:'numeric',weekday:'short'})
const weekdays = ['S','M','T','W','T','F','S']

export default function App() {
  const journal = useJournal()
  const today = () => journal.today
  const { api, scope, date, entries, habits, focus } = journal
  const [page, setPage] = useState<'timeline'|'habits'>('timeline')
  const [drawer, setDrawer] = useState(false)
  const [settings, setSettings] = useState(!journal.connection)
  const handleBack = useEffectEvent(() => {
    if (drag.cancel()) return
    // The last modal is painted on top. Reuse its close action for draft checks.
    const close = Array.from(document.querySelectorAll<HTMLButtonElement>('.modal-close')).at(-1)
    if (close) {
      close.click()
    } else if (drawer) setDrawer(false)
    else if (page !== 'timeline') setPage('timeline')
    else void NativeApp.minimizeApp()
  })

  useEffect(() => {
    if (Capacitor.getPlatform() !== 'android') return
    const listener = NativeApp.addListener('backButton', () => handleBack())
    return () => { void listener.then(handle => handle.remove()) }
  }, [])

  const [newEntry, setNewEntry] = useState(false)
  const [detail, setDetail] = useState<Entry | null>(null)
  const [migrate, setMigrate] = useState<Entry | null>(null)
  const [reassignConfirm, setReassignConfirm] = useState<{ entry: Entry; scope: Scope; key: string } | null>(null)
  const [reassignBusy, setReassignBusy] = useState(false)
  const [deleteConfirm, setDeleteConfirm] = useState<{ entry: Entry; onDone?: () => void } | null>(null)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [localAppVersion, setLocalAppVersion] = useState<AppVersionInfo | null>(null)
  const [availableUpdate, setAvailableUpdate] = useState<AvailableUpdate | null>(null)
  const [updateModalOpen, setUpdateModalOpen] = useState(false)
  const dismissedUpdateCodeRef = useRef<number | null>(null)
  const checkedUpdateConnectionRef = useRef<string | null>(null)
  const [toast, setToast] = useState<{ entry: Entry; cascadedIds?: string[]; deletedAt?: number } | null>(null)
  const toastTimerRef = useRef<number | undefined>(undefined)
  const activeToast = useRef<{ entry: Entry; cascadedIds?: string[]; deletedAt?: number } | null>(null)
  const mounted = useRef(false)
  const [failure, setFailure] = useState<{ id: number; text: string } | null>(null)
  const failureIdRef = useRef(0)
  const reportFailure = (text: string) => setFailure({ id: ++failureIdRef.current, text })
  const clearFailure = () => setFailure(null)
  const [habitEditor, setHabitEditor] = useState<Habit | 'new' | null>(null)
  const [allHabits, setAllHabits] = useState<Habit[]>([])
  const [heatmaps, setHeatmaps] = useState<Record<string,Heatmap>>({})
  const dataSource = api?.connection.url.replace(/\/$/, '') ?? ''

  const run = async (action: () => Promise<unknown>) => {
    try { await action(); await journal.refresh(); clearFailure() } catch (error) { reportFailure(error instanceof Error ? error.message : 'Something went wrong') }
  }
  useEffect(() => {
    if (!failure) return
    const timer = window.setTimeout(() => {
      setFailure(current => current?.id === failure.id ? null : current)
    }, 4500)
    return () => window.clearTimeout(timer)
  }, [failure])
  useEffect(() => {
    if (!api || page !== 'habits' || journal.authError || !navigator.onLine) return
    let active = true
    const load = async () => {
      try {
        const [list, all] = await Promise.all([
          api.request<Habit[]>(`/api/habits?date=${journal.today}`),
          api.request<Habit[]>('/api/habits?includePaused=1'),
        ])
        if (!active) return
        const counts = new Map(list.map(item => [item.id,item.count]))
        setAllHabits(all.map(item => ({...item,count:counts.get(item.id) ?? 0})))
        const values = await Promise.all(all.map(item => api.request<Heatmap>(`/api/habits/${item.id}/heatmap?days=140`)))
        if (active) setHeatmaps(Object.fromEntries(all.map((item,index) => [item.id,values[index]])))
      } catch (error) {
        if (active) reportFailure(error instanceof Error ? error.message : 'Unable to load habits')
      }
    }
    void load()
    return () => { active = false }
  }, [api,page,journal.today,journal.habitRevision,journal.authError])
  useEffect(() => {
    if (!isAndroidUpdaterSupported()) return
    let active = true
    void getLocalAppVersion()
      .then(info => { if (active && info) setLocalAppVersion(info) })
      .catch(() => {})
    return () => { active = false }
  }, [])
  useEffect(() => {
    if (!isAndroidUpdaterSupported() || !api || !journal.connected || journal.authError) return
    const checkKey = `${api.connection.url.replace(/\/$/, '')}|${api.connection.token}`
    if (checkedUpdateConnectionRef.current === checkKey) return
    let active = true
    void checkForAppUpdate(api)
      .then(result => {
        if (!active) return
        if (result.status === 'up_to_date' || result.status === 'available') {
          checkedUpdateConnectionRef.current = checkKey
          setLocalAppVersion(result.local)
        }
        if (result.status === 'available' && dismissedUpdateCodeRef.current !== result.update.versionCode) {
          setAvailableUpdate(result.update)
          setUpdateModalOpen(true)
        }
      })
      .catch(() => {})
    return () => { active = false }
  }, [api, journal.connected, journal.authError])
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      window.clearTimeout(toastTimerRef.current)
    }
  }, [])
  useEffect(() => {
    setDetail(current => entries.find(item => item.id === current?.id && item.version > current.version) ?? current)
  }, [entries])

  const checkHabit = (habit: Habit, day = dateKey(date)) => run(async () => {
    await api!.request(`/api/habits/${habit.id}/logs/${day}`,'PUT',{count:(habit.count ?? 0) >= habit.daily_goal ? 0 : (habit.count ?? 0)+1})
    journal.refreshHabits()
  })
  const clearToast = () => {
    window.clearTimeout(toastTimerRef.current)
    activeToast.current = null
    setToast(null)
  }
  const showDeleted = (entry: Entry, cascadedIds?: string[], deletedAt?: number) => {
    if (!mounted.current) return
    window.clearTimeout(toastTimerRef.current)
    const next = {
      entry,
      ...(cascadedIds?.length ? { cascadedIds } : {}),
      ...(deletedAt ? { deletedAt } : {}),
    }
    activeToast.current = next
    setToast(next)
    toastTimerRef.current = window.setTimeout(clearToast, 5000)
  }
  const hasActiveForwardedTarget = (entry: Entry) =>
    (entry.status === 'migrated' || entry.status === 'scheduled')
    && !!entry.forwarded_to
    && entry.forwarded_to.status !== 'deleted'
  const remove = (entry: Entry) => {
    if (hasActiveForwardedTarget(entry)) {
      setDeleteConfirm({ entry })
      return
    }
    void run(async () => { await api!.request(`/api/entries/${entry.id}`,'DELETE'); showDeleted(entry) })
  }
  const editStatus = (entry: Entry, status: string) => run(() => api!.request(`/api/entries/${entry.id}`,'PATCH',{status}))
  const items = (filter: (entry: Entry) => boolean) => entries.filter(filter)
  const [openSwipe, setOpenSwipe] = useState<string | null>(null)
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set())
  const toggleExpand = (id: string) => setExpandedIds(prev => {
    const next = new Set(prev)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    return next
  })
  const move = (entry:Entry, target:MoveTarget) => {
    const pending = journal.optimisticMove(entry, target)
    if (target.parentId) {
      setExpandedIds(prev => prev.has(target.parentId!) ? prev : new Set(prev).add(target.parentId!))
    }
    const body: Record<string, unknown> = {
      scope: target.scope,
      scope_key: target.key,
      ...(target.targetIndex !== undefined ? { target_index: target.targetIndex } : {}),
      ...((entry.parent_id ?? null) !== null || target.parentId !== null ? { parent_id: target.parentId } : {}),
      base_version: entry.version,
    }
    void (async () => {
      try {
        await api!.request(`/api/entries/${entry.id}/move`,'POST',body)
        pending.commit()
        await journal.refresh()
        clearFailure()
      } catch (error) {
        pending.rollback()
        reportFailure(error instanceof Error ? error.message : 'Something went wrong')
        void journal.refresh()
      }
    })()
  }
  const drag = useEntryDrag(move, journal.setScope)
  const renderRows = (list: Entry[], listScope: Scope, listKey: string) => <EntryList entries={list} dropIndicator={drag.indicator?.scope === listScope && drag.indicator.key === listKey ? drag.indicator : null} expandedIds={expandedIds} onToggleExpand={toggleExpand} openSwipe={openSwipe} setOpenSwipe={setOpenSwipe} onOpen={setDetail} onStatus={editStatus} onDelete={remove} onMigrate={setMigrate} onDragStart={drag.start} draggedEntryId={drag.preview?.entry.id} />
  const periodEntries = items(entry => entry.scope === scope && entry.scope_key === keyFor(scope,date))
  const moveDate = (direction: number) => {
    const next = new Date(date)
    if (scope === 'day') next.setDate(next.getDate()+direction)
    if (scope === 'week') next.setDate(next.getDate()+direction*7)
    if (scope === 'month') { next.setDate(1); next.setMonth(next.getMonth()+direction) }
    if (scope === 'year') { next.setDate(1); next.setFullYear(next.getFullYear()+direction) }
    journal.setDate(next)
  }
  const swipe = useTimelineSwipe(
    page === 'timeline' && !drag.preview && !drawer && !settings && !newEntry && !detail && !migrate && !reassignConfirm && !deleteConfirm && !habitEditor && !updateModalOpen,
    scope, date, direction => {
      setOpenSwipe(null)
      moveDate(direction)
    },
  )
  const pausedHabits = allHabits.filter(habit => habit.archived)
  function renderHabit(habit: Habit) {
    return <article className={habit.archived ? "habit-card is-paused" : "habit-card"} key={habit.id}>
        <div className="habit-card-head"><button disabled={!!habit.archived} aria-label={habit.name} onClick={()=>checkHabit(habit,today())}>{habit.archived ? <Pause size={22} strokeWidth={1.6}/> : <Ring habit={habit}/>}</button><div><h3>{habit.name}</h3><small>{habit.archived ? 'Paused' : `${habit.count ?? 0} / ${habit.daily_goal} today`}</small></div><button className="edit-habit" onClick={() => setHabitEditor(habit)} aria-label="Edit habit"><Ellipsis/></button></div>
        <div className="streak">{habit.archived ? 'Check-in history' : <><Flame/> {heatmaps[habit.id]?.streak ?? 0} day streak</>}</div>
        <div className="heatmap">{Array.from({length:140},(_,i) => { const day = dateKey(addDays(parseDate(today()),i-139)), count = heatmaps[habit.id]?.logs.find(log => log.date === day)?.count ?? 0; return <span key={day} title={`${day}: ${count}`} style={{backgroundColor:count ? habit.color : undefined,opacity:count ? Math.min(1,.4+count/habit.daily_goal*.6) : 1}} /> })}</div>
      </article>
  }
  const groups: {key:string,label:string,day?:Date}[] = scope === 'week' ? weekDays(date).map(day => ({key:dateKey(day),label:shortDate(day),day})) : scope === 'month' ? Array.from({length:new Date(date.getFullYear(),date.getMonth()+1,0).getDate()},(_,i) => { const day = new Date(date.getFullYear(),date.getMonth(),i+1,12); return {key:dateKey(day),label:shortDate(day),day} }) : scope === 'year' ? Array.from({length:12},(_,i) => ({key:`${date.getFullYear()}-${String(i+1).padStart(2,'0')}`,label:new Date(date.getFullYear(),i,1).toLocaleDateString('en-US',{month:'long'})})) : []
  return <div className={drawer?"app-shell menu-open":"app-shell"} ref={drag.surfaceRef}>
    <header className="topbar"><button className="icon-button" onClick={() => setDrawer(true)} aria-label="Open menu"><Menu/></button><div><div className="eyebrow">My space</div><strong>{page === 'habits' ? 'Habits' : 'Journal'}</strong></div><div className="connection-state"><span className={journal.connected ? 'dot online' : 'dot'} />{journal.authError ? 'Token required' : journal.connected ? 'Synced' : 'Connecting'}</div></header>
    {drawer && <div className="overlay shade" onClick={()=>setDrawer(false)}/>}
    <aside className="rail">
    <div className="brand"><i>b<Sparkle size={13} fill="currentColor"/></i>Journal<button aria-label="Close menu" onClick={()=>setDrawer(false)}><X/></button></div>
    <nav className="pages">{(['timeline','habits'] as const).map(item => <button key={item} className={page===item?'active':''} onClick={()=>{setPage(item);setDrawer(false)}}>{item==='timeline'?<BookOpen/>:<ChartNoAxesColumn/>}{title(item)}</button>)}</nav>
    <div className="rail-footer"><button onClick={()=>{setSettings(true);setDrawer(false)}}><Settings2/>Connection settings</button><div className="connection-state"><span className={journal.connected ? 'dot online' : 'dot'} />{journal.authError ? 'Token required' : journal.connected ? 'Synced' : 'Connecting'}</div></div>
    </aside>
    {page==='timeline' && <nav className="bottom-nav">{scopes.map(item => <button className={scope === item ? 'active' : ''} aria-current={scope === item ? 'true' : undefined} data-drop-capsule data-drop-scope={item} data-drop-key={keyFor(item,date)} key={item} onClick={() => {journal.setScope(item);setOpenSwipe(null)}}>{({day:<CalendarDays/>,week:<CalendarRange/>,month:<Calendar/>,year:<LayoutGrid/>})[item]}{title(item)}{journal.badges[item] > 0 && <span>{journal.badges[item]}</span>}</button>)}</nav>}
    {journal.authError ? (
      <div className="notice" role="alert"><span>The server rejected the API token. Update it in Settings.</span><button type="button" onClick={() => {clearFailure();setSettings(true)}}>Settings</button></div>
    ) : journal.error ? (
      <div className="notice" role="alert"><span>{journal.error}</span><button type="button" onClick={() => {clearFailure();setSettings(true)}}>Settings</button></div>
    ) : failure && (
      <div className="notice is-transient" role="alert"><span>{failure.text}</span><button type="button" className="notice-dismiss" aria-label="Dismiss" onClick={clearFailure}><X size={15}/></button></div>
    )}
    {page === 'timeline' ? <main className={`content ${scope}-view ${scope === 'month' ? 'month-log' : ''}`} data-timeline {...swipe}>
      <div className="date-nav"><button onClick={() => moveDate(-1)} aria-label="Previous"><ChevronLeft/></button><div><p className="eyebrow">{scope==='day'?date.toLocaleDateString('en-US',{weekday:'long'})+' · '+date.getFullYear():title(scope)+' log'}</p><h1>{scope === 'day' ? date.toLocaleDateString('en-US',{month:'long',day:'numeric'}) : scope === 'week' ? `${shortDate(weekDays(date)[0])} – ${shortDate(weekDays(date)[6])}` : scope === 'month' ? date.toLocaleDateString('en-US',{month:'long',year:'numeric'}) : date.getFullYear()}</h1></div><button onClick={() => moveDate(1)} aria-label="Next"><ChevronRight/></button>{dateKey(date) !== today() && <button className="today-button" onClick={() => journal.setDate(parseDate(today()))}>Today</button>}</div>
      {scope==='day' && <MiniCalendar date={date} today={today()} select={journal.setDate}/> }
      {scope === 'day' && habits.length > 0 && <section className="habits-strip"><div className="section-label">Habits</div><div className="habit-pills">{habits.map(habit => <button key={habit.id} onClick={() => checkHabit(habit)}><Ring habit={habit}/><span>{habit.name}<small>{habit.count ?? 0} / {habit.daily_goal}</small></span></button>)}</div></section>}
      {scope !== 'day' && <section className="pool drop-zone" data-drop-scope={scope} data-drop-key={keyFor(scope,date)}><div className="section-label">ALL {scope.toUpperCase()}</div>{renderRows(periodEntries, scope, keyFor(scope,date))}</section>}
      {scope === 'day' ? <section className="day-entries drop-zone" data-drop-scope="day" data-drop-key={dateKey(date)}><div className="log"><div className="section-label">Daily log</div>{renderRows(periodEntries, 'day', dateKey(date))}<button className="inline-add" onClick={()=>setNewEntry(true)}><Plus/>New entry</button></div><FocusCard key={JSON.stringify([dataSource,dateKey(date)])} draftKey={`bullet.draft.focus:${JSON.stringify([dataSource,dateKey(date)])}`} focus={focus} onSave={async (content,base_version) => {
        const saved = await api!.request<DailyFocus>(`/api/focus/${dateKey(date)}`,'PUT',{content,base_version})
        journal.updateFocus(saved)
        return saved
      }} /></section> : groups.map((group,index) => {
        const isToday = group.key === today()
        const monthDay = scope === 'month' ? group.day : undefined
        const weekStart = monthDay?.getDay() === 1 && index > 0
        const childScope = scope === 'year' ? 'month' : 'day'
        const drillDown = () => {
          journal.setDate(group.day ?? parseDate(`${group.key}-01`))
          journal.setScope(childScope)
          setOpenSwipe(null)
        }
        return <section key={group.key} data-drop-scope={childScope} data-drop-key={group.key}
          className={`date-group drop-zone${monthDay ? ' month-group' : ''}${weekStart ? ' week-start' : ''}${isToday ? ' is-today' : ''}`}
          onClick={event => {if (scope === 'year' && !drag.preview && !(event.target as HTMLElement).closest('button, .entry-container, summary')) drillDown()}}>
          <button className="group-label" onClick={drillDown} aria-current={isToday ? 'date' : undefined} aria-label={monthDay ? group.label : undefined}>
            {monthDay ? <><span>{monthDay.getDate()}</span><span>{weekdays[monthDay.getDay()]}</span></> : <>{group.label}{isToday && <span> TODAY</span>}</>}
          </button>
          <div className="date-group-entries">{renderRows(items(item => item.scope === childScope && item.scope_key === group.key), childScope, group.key)}</div>
        </section>
      })}
    </main> : <main className="content"><div className="page-heading"><div><p className="eyebrow">BUILD YOUR RHYTHM</p><h1>Habits</h1></div><button className="outlined" onClick={() => setHabitEditor('new')}>+ New habit</button></div>
      <div className="habit-grid">
        {allHabits.filter(habit => !habit.archived).map(renderHabit)}
        {pausedHabits.length > 0 && <>
          <h2 className="paused-divider">PAUSED · {pausedHabits.length}</h2>
          {pausedHabits.map(renderHabit)}
        </>}
      </div>
    </main>}
    {page === 'timeline' && <button className="add-button" onClick={() => setNewEntry(true)} aria-label="New entry"><Plus/></button>}
    {drag.preview && <div ref={drag.previewRef} className="drag-preview" aria-hidden="true" style={{width:drag.preview.width,transform:drag.preview.position}}>
      <span className="entry-mark"><Mark entry={drag.preview.entry}/></span>
      <span className="drag-preview-title">{drag.preview.entry.title}</span>
    </div>}
    {toast && <div className="toast">Entry deleted <button onClick={() => run(async () => {
      await api!.request(`/api/entries/${toast.entry.id}`,'PATCH',{
        deleted_at:null,
        ...(toast.cascadedIds?.length ? { restore_ids: toast.cascadedIds } : {}),
        ...(toast.cascadedIds?.length && toast.deletedAt ? { expected_deleted_at: toast.deletedAt } : {}),
      })
      if (activeToast.current === toast) clearToast()
    })}>Undo</button></div>}
    {settings && <Settings
      initial={journal.connection}
      api={api}
      appVersion={localAppVersion}
      onVersionLoaded={setLocalAppVersion}
      onUpdateAvailable={update => {
        setAvailableUpdate(update)
        setUpdateModalOpen(true)
      }}
      onClose={() => {setSettings(false);setPage('timeline')}}
      onSave={value => {
        checkedUpdateConnectionRef.current = null
        journal.connect(value)
        setSettings(false)
      }}
    />}
    {updateModalOpen && availableUpdate && api && <UpdateModal
      api={api}
      update={availableUpdate}
      onClose={() => {
        dismissedUpdateCodeRef.current = availableUpdate.versionCode
        setUpdateModalOpen(false)
      }}
    />}
    {newEntry && <NewEntry scope={scope} date={date} onClose={() => setNewEntry(false)} onSave={(value) => run(async () => {await api!.request('/api/entries','POST',value);setNewEntry(false)})} />}
    {detail && <Detail key={JSON.stringify([dataSource,detail.id])} draftKey={`bullet.draft.entry:${JSON.stringify([dataSource,detail.id])}`} entry={detail} api={api!} onClose={() => setDetail(null)} onChanged={() => void journal.refresh()} onOpenChild={setDetail} onDeleted={showDeleted} onRequestCascadeDelete={latest => setDeleteConfirm({ entry: latest, onDone: () => setDetail(null) })} />}
    {migrate && <MoveForwardModal key={migrate.id} entry={migrate} todayKey={journal.today} onClose={() => {setMigrate(null);setReassignConfirm(null)}} onSelect={(targetScope,key) => {
      if (migrate.status === 'migrated' || migrate.status === 'scheduled') {
        setReassignConfirm({ entry: migrate, scope: targetScope, key })
        return
      }
      void run(async () => {
        await api!.request(`/api/entries/${migrate.id}/migrate`,'POST',{scope:targetScope,scope_key:key})
        setMigrate(null)
      })
    }} />}
    {reassignConfirm && <ReassignConfirmModal
      entry={reassignConfirm.entry}
      targetScope={reassignConfirm.scope}
      targetKey={reassignConfirm.key}
      busy={reassignBusy}
      onCancel={() => setReassignConfirm(null)}
      onConfirm={() => {
        if (reassignBusy) return
        setReassignBusy(true)
        void (async () => {
          try {
            await api!.request(`/api/entries/${reassignConfirm.entry.id}/migrate`, 'POST', {
              scope: reassignConfirm.scope,
              scope_key: reassignConfirm.key,
              reassign: true,
            })
            setReassignConfirm(null)
            setMigrate(null)
            await journal.refresh()
            clearFailure()
          } catch (error) {
            setReassignConfirm(null)
            reportFailure(error instanceof Error ? error.message : 'Something went wrong')
          } finally {
            setReassignBusy(false)
          }
        })()
      }}
    />}
    {deleteConfirm && <DeleteCascadeModal
      entry={deleteConfirm.entry}
      busy={deleteBusy}
      onCancel={() => setDeleteConfirm(null)}
      onConfirm={() => {
        if (deleteBusy) return
        setDeleteBusy(true)
        void (async () => {
          try {
            const deleted = await api!.request<Entry & { cascaded_ids?: string[] }>(`/api/entries/${deleteConfirm.entry.id}?cascade=true`, 'DELETE')
            const after = deleteConfirm.onDone
            setDeleteConfirm(null)
            after?.()
            showDeleted(deleteConfirm.entry, deleted?.cascaded_ids, deleted?.deleted_at ?? undefined)
            await journal.refresh()
            clearFailure()
          } catch (error) {
            setDeleteConfirm(null)
            reportFailure(error instanceof Error ? error.message : 'Something went wrong')
          } finally {
            setDeleteBusy(false)
          }
        })()
      }}
    />}
    {habitEditor && <HabitForm habit={habitEditor === 'new' ? null : habitEditor}
      onClose={() => setHabitEditor(null)}
      onSubmit={async value => {
        if (habitEditor === 'new') {
          await api!.request('/api/habits','POST',value)
        } else {
          const path = `/api/habits/${habitEditor.id}`
          if (value) await api!.request(path,'PATCH',value)
          else {
            await api!.request(path,'DELETE')
            setAllHabits(items => items.filter(item => item.id !== habitEditor.id))
          }
        }
        setHabitEditor(null)
        journal.refreshHabits()
        await journal.refresh()
      }} />}
  </div>
}

const handledEscapeEvents = new WeakSet<Event>()

function Modal({children,onClose}:{children:React.ReactNode,onClose:()=>void}) {
  const closeRef = useRef<HTMLButtonElement>(null)
  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.isComposing || handledEscapeEvents.has(event)) return
    const topClose = Array.from(document.querySelectorAll<HTMLButtonElement>('.modal-close')).at(-1)
    if (!closeRef.current || topClose !== closeRef.current) return
    handledEscapeEvents.add(event)
    event.preventDefault()
    onClose()
  })
  useEffect(() => {
    document.addEventListener('keydown', onKeyDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [])
  return <div className="overlay modal-overlay" onClick={onClose}><div className="modal" onClick={event => event.stopPropagation()}><button ref={closeRef} type="button" className="modal-close" data-skip-blur-save onClick={onClose} aria-label="Close"><X/></button>{children}</div></div>
}

type ManualCheckState =
  | { kind: 'idle' }
  | { kind: 'checking' }
  | { kind: 'up_to_date' }
  | { kind: 'available'; version: string }
  | { kind: 'error'; message: string }

function Settings({
  initial,
  api,
  appVersion,
  onVersionLoaded,
  onUpdateAvailable,
  onClose,
  onSave,
}: {
  initial: Connection | null
  api: Api | null
  appVersion: AppVersionInfo | null
  onVersionLoaded: (info: AppVersionInfo) => void
  onUpdateAvailable: (update: AvailableUpdate) => void
  onClose: () => void
  onSave: (value: Connection) => void
}) {
  const [url, setUrl] = useState(initial?.url ?? window.location.origin)
  const [token, setToken] = useState(initial?.token ?? '')
  const [checkState, setCheckState] = useState<ManualCheckState>({ kind: 'idle' })
  const updaterSupported = isAndroidUpdaterSupported()
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  useEffect(() => {
    if (!updaterSupported || appVersion) return
    let active = true
    void getLocalAppVersion()
      .then(info => { if (active && info) onVersionLoaded(info) })
      .catch(() => {})
    return () => { active = false }
  }, [updaterSupported, appVersion, onVersionLoaded])

  const handleCheckUpdates = () => {
    if (!api || checkState.kind === 'checking') return
    setCheckState({ kind: 'checking' })
    void checkForAppUpdate(api)
      .then(result => {
        if (!mountedRef.current) return
        if (result.status === 'unsupported') {
          setCheckState({ kind: 'idle' })
          return
        }
        onVersionLoaded(result.local)
        if (result.status === 'available') {
          setCheckState({ kind: 'available', version: result.update.version })
          onUpdateAvailable(result.update)
        } else {
          setCheckState({ kind: 'up_to_date' })
        }
      })
      .catch(error => {
        if (!mountedRef.current) return
        setCheckState({
          kind: 'error',
          message: error instanceof Error ? error.message : 'Unable to check for updates',
        })
      })
  }

  return <Modal onClose={onClose}>
    <h2>Connection</h2>
    <p className="muted">Connect your journal to your server.</p>
    <form onSubmit={event => {event.preventDefault();onSave({url,token})}}>
      <label>Server address<input type="url" value={url} onChange={event => setUrl(event.target.value)} required /></label>
      <label>API token (optional)<input type="password" value={token} onChange={event => setToken(event.target.value)} /></label>
      <button className="primary">Save connection</button>
    </form>
    {updaterSupported && <section className="settings-update" aria-label="App updates">
      <div className="section-label">APP UPDATES</div>
      <div className="settings-update-row">
        <div>
          <strong>Current version</strong>
          <p className="muted">
            {appVersion ? `v${appVersion.versionName} (${appVersion.versionCode})` : 'Loading…'}
          </p>
        </div>
        <button
          type="button"
          className="outlined"
          disabled={!api || checkState.kind === 'checking'}
          onClick={handleCheckUpdates}
        >
          {checkState.kind === 'checking' ? 'Checking…' : 'Check for updates'}
        </button>
      </div>
      {checkState.kind === 'up_to_date' && <p className="update-status is-ok">Up to date</p>}
      {checkState.kind === 'available' && <p className="update-status is-available">Version {checkState.version} available</p>}
      {checkState.kind === 'error' && <p className="error" role="alert">{checkState.message}</p>}
    </section>}
  </Modal>
}

function UpdateModal({
  api,
  update,
  onClose,
}: {
  api: Api
  update: AvailableUpdate
  onClose: () => void
}) {
  const [downloading, setDownloading] = useState(false)
  const [progress, setProgress] = useState<DownloadProgress | null>(null)
  const [permissionRequired, setPermissionRequired] = useState(false)
  const [installerOpened, setInstallerOpened] = useState(false)
  const [error, setError] = useState('')
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const startDownload = () => {
    if (downloading) return
    setDownloading(true)
    setError('')
    setPermissionRequired(false)
    setInstallerOpened(false)
    setProgress({ received: 0, total: update.size, percent: 0 })
    void downloadAndInstallUpdate(api, update, next => {
      if (mountedRef.current) setProgress(next)
    })
      .then(result => {
        if (!mountedRef.current) return
        if (result.status === 'permission_required') {
          setPermissionRequired(true)
        } else {
          setInstallerOpened(true)
        }
      })
      .catch(err => {
        if (!mountedRef.current) return
        setError(err instanceof Error ? err.message : 'Unable to install update')
      })
      .finally(() => {
        if (mountedRef.current) setDownloading(false)
      })
  }

  const pct = progress && progress.percent >= 0 ? Math.min(100, Math.max(0, progress.percent)) : null

  return <Modal onClose={() => { if (!downloading) onClose() }}>
    <div className="update-modal">
      <p className="eyebrow">APP UPDATE</p>
      <h2>Version {update.version} available</h2>
      <p className="muted update-meta">
        v{update.localVersionName} → v{update.version} · {formatBytes(update.size)}
      </p>
      {update.notes && <p className="update-notes">{update.notes}</p>}
      {(downloading || progress) && <div className="update-progress" aria-live="polite">
        <div className="update-progress-head">
          <span>{downloading ? 'Downloading update…' : installerOpened ? 'Download verified' : permissionRequired ? 'Download verified' : 'Download status'}</span>
          <span>
            {pct !== null ? `${pct}%` : ''}
            {progress && progress.total > 0
              ? ` · ${formatBytes(progress.received)} / ${formatBytes(progress.total)}`
              : progress && progress.received > 0
                ? ` · ${formatBytes(progress.received)}`
                : ''}
          </span>
        </div>
        <div className="update-progress-track" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct ?? undefined}>
          <div className={`update-progress-fill${pct === null ? ' is-indeterminate' : ''}`} style={pct !== null ? { width: `${pct}%` } : undefined} />
        </div>
      </div>}
      {permissionRequired && <div className="update-callout" role="status">
        <strong>Allow installing unknown apps</strong>
        <p>Enable “Allow from this source” for Bullet in Android settings, then return here and tap Update now again.</p>
      </div>}
      {installerOpened && <p className="update-status is-ok" role="status">Android installer opened. Follow the prompt to finish updating.</p>}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="reassign-actions update-actions">
        <button type="button" className="outlined" disabled={downloading} onClick={onClose}>Later</button>
        <button type="button" className="primary" disabled={downloading} onClick={startDownload}>
          {downloading ? 'Downloading…' : 'Update now'}
        </button>
      </div>
    </div>
  </Modal>
}

const isText = (value: unknown): value is string => typeof value === 'string'
const message = (error: unknown, action: string) => error instanceof Error ? `${action}: ${error.message}` : action

function FocusCard({draftKey,focus,onSave}:{draftKey:string,focus:DailyFocus|null|undefined,onSave:(content:string,baseVersion:number)=>Promise<DailyFocus>}) {
  const draft = useDraft(draftKey, isText)
  const [saving,setSaving] = useState(false)
  const inFlight = useRef(false)
  const [error,setError] = useState('')
  const [conflict,setConflict] = useState<{latest: DailyFocus | null} | null>(null)
  const [saved,setSaved] = useState<DailyFocus | null>(null)
  const latest = focus && focus.version >= (saved?.version ?? 0) ? focus : saved
  const save = async (retryVersion?: number) => {
    const pending = draft.draft
    if (!pending || inFlight.current || (conflict && retryVersion === undefined)) return
    inFlight.current = true
    setSaving(true)
    setError('')
    try {
      const result = await onSave(pending.value, retryVersion ?? pending.baseVersion)
      setSaved(result)
      draft.saved(pending, result.version)
      setConflict(null)
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) setConflict({latest:err.current as DailyFocus | null})
      else setError(message(err,'Unable to save daily focus'))
    } finally {
      inFlight.current = false
      setSaving(false)
    }
  }
  return <section className="focus-card"><div className="section-label"><Sparkle/>Daily focus</div><label htmlFor="focus">What's my focus today?</label>
    <textarea id="focus" placeholder="A thought, a focus, a reflection…" value={draft.draft?.value ?? latest?.content ?? ''} onChange={event => draft.edit(event.target.value,latest?.version ?? 0)} onBlur={event => {
      if (event.relatedTarget instanceof Node && event.currentTarget.parentElement?.contains(event.relatedTarget)) return
      void save()
    }} />
    {(draft.draft || saving) && <button className="outlined" disabled={saving || !!conflict} onClick={() => void save()}>{saving ? 'Saving…' : 'Save focus'}</button>}
    {error && <p className="error" role="alert">{error}</p>}
    {draft.storageError && <p className="error" role="alert">Local draft storage is unavailable. Keep this page open until you save.</p>}
    {conflict && <div className="conflict"><strong>Daily focus changed on another device.</strong><p>Choose which version to keep.</p>
      <button disabled={saving} onClick={() => void save(conflict.latest?.version ?? 0)}>Overwrite</button>
      <button disabled={saving} onClick={() => {setSaved(conflict.latest);draft.clear();setConflict(null)}}>Load latest</button>
    </div>}
  </section>
}
function NewEntry({scope,date,onClose,onSave}:{scope:Scope,date:Date,onClose:()=>void,onSave:(entry:object)=>void}) {
  const [text,setText] = useState(''), [type,setType] = useState<EntryType>('task')
  return <Modal onClose={onClose}><p className="eyebrow">{title(scope)} · {keyFor(scope,date)}</p><h2>New entry</h2><form onSubmit={event => {event.preventDefault();onSave({title:text,type,scope,scope_key:keyFor(scope,date)})}}><label>Title<input value={text} onChange={event => setText(event.target.value)} autoFocus required /></label><div className="segmented">{(['task','note','event'] as EntryType[]).map(item => <button type="button" className={type===item?'active':''} onClick={() => setType(item)} key={item}>{title(item)}</button>)}</div><button className="primary">Add entry</button></form></Modal>
}
type EntryText = {title: string, content: string}
const isEntryText = (value: unknown): value is EntryText =>
  typeof value === 'object' && value !== null && 'title' in value && typeof value.title === 'string' &&
  'content' in value && typeof value.content === 'string'

const DETAIL_AUTOSAVE_DELAY_MS = 600
const DETAIL_SAVED_FEEDBACK_MS = 1800
const isSameEntryText = (draftValue: EntryText, entry: Pick<Entry, 'title' | 'content_md'>) =>
  draftValue.title === entry.title && draftValue.content === entry.content_md

function Detail({draftKey,entry,api,onClose,onChanged,onOpenChild,onDeleted,onRequestCascadeDelete}:{
  draftKey:string, entry:Entry, api:Api, onClose:()=>void, onChanged:()=>void,
  onOpenChild:(entry:Entry)=>void, onDeleted:(entry:Entry)=>void, onRequestCascadeDelete:(latest:Entry)=>void
}) {
  const [data,setData] = useState(entry)
  const dataRef = useRef(data)
  const [error,setError] = useState('')
  const [conflict,setConflict] = useState<Entry|null>(null)
  const conflictRef = useRef<Entry|null>(null)
  const [busy,setBusy] = useState('')
  const [manualSaving,setManualSaving] = useState(false)
  const [needsManualSave,setNeedsManualSave] = useState(false)
  const [justSaved,setJustSaved] = useState(false)
  const inFlight = useRef(false)
  const actionInFlightRef = useRef(false)
  const manualSavingRef = useRef(false)
  const everAutosavedRef = useRef(false)
  const editSeqRef = useRef(0)
  const flushPromiseRef = useRef<Promise<boolean> | null>(null)
  const flushOptionsRef = useRef<{ drainAll: boolean, overrideVersion?: number }>({
    drainAll: false,
  })
  const autosaveTimerRef = useRef<number | undefined>(undefined)
  const savedFeedbackTimerRef = useRef<number | undefined>(undefined)
  const closingRef = useRef(false)
  const closeFailedForDraftRef = useRef<Draft<EntryText> | null>(null)
  const mountedRef = useRef(true)
  const loadSequence = useRef(0)
  const draft = useDraft(draftKey,isEntryText)
  const child = useDraft(`${draftKey}:child`,isText)
  const {title:heading,content} = draft.draft?.value ?? {title:data.title,content:data.content_md}
  const hasTextChanges = !!draft.draft && !isSameEntryText(draft.draft.value, data)
  const controlsBusy = !!busy || manualSaving
  const canSave = !controlsBusy && !conflict && (needsManualSave || hasTextChanges)
  const path = `/api/entries/${entry.id}`
  const load = () => api.request<Entry>(path)
  const setLatest = (next: Entry) => {
    if (next.version >= dataRef.current.version) {
      dataRef.current = {...dataRef.current,...next}
    }
    setData(current => next.version >= current.version ? {...current,...next} : current)
  }
  const updateConflict = (next: Entry | null) => {
    conflictRef.current = next
    setConflict(next)
  }
  const clearAutosaveTimer = () => {
    window.clearTimeout(autosaveTimerRef.current)
    autosaveTimerRef.current = undefined
  }
  const clearSavedFeedback = () => {
    window.clearTimeout(savedFeedbackTimerRef.current)
    savedFeedbackTimerRef.current = undefined
    setJustSaved(false)
  }
  const showSavedFeedback = () => {
    if (!mountedRef.current) return
    window.clearTimeout(savedFeedbackTimerRef.current)
    setJustSaved(true)
    savedFeedbackTimerRef.current = window.setTimeout(() => {
      savedFeedbackTimerRef.current = undefined
      if (mountedRef.current) setJustSaved(false)
    }, DETAIL_SAVED_FEEDBACK_MS)
  }
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      clearAutosaveTimer()
      window.clearTimeout(savedFeedbackTimerRef.current)
    }
  }, [])
  useEffect(() => {
    const sequence = ++loadSequence.current
    void load().then(result => { if (sequence === loadSequence.current) setLatest(result) })
      .catch(err => { if (sequence === loadSequence.current) setError(message(err,'Unable to load entry')) })
    return () => { loadSequence.current++ }
  }, [api,entry.id,entry.version])
  const perform = async (action: string, work: () => Promise<void>) => {
    if (actionInFlightRef.current) return
    if (flushPromiseRef.current) {
      await flushPromiseRef.current
    }
    if (inFlight.current || actionInFlightRef.current || !mountedRef.current) return
    actionInFlightRef.current = true
    inFlight.current = true
    setBusy('action')
    setError('')
    try { await work(); onChanged() }
    catch (err) {
      if (mountedRef.current) setError(message(err,action))
    } finally {
      inFlight.current = false
      actionInFlightRef.current = false
      if (mountedRef.current) setBusy('')
    }
  }
  const hasPendingTextChanges = () => {
    const pending = draft.latest()
    return !!pending && !isSameEntryText(pending.value, dataRef.current)
  }
  const runTextSave = async (pending: Draft<EntryText>, version?: number): Promise<boolean> => {
    if (conflictRef.current && version === undefined) return false
    if (inFlight.current) return false
    inFlight.current = true
    if (mountedRef.current) setError('')
    try {
      const result = await api.request<Entry>(path,'PATCH',{
        title:pending.value.title,
        content_md:pending.value.content,
        base_version:version ?? pending.baseVersion,
      })
      if (mountedRef.current) setLatest(result)
      else if (result.version >= dataRef.current.version) dataRef.current = {...dataRef.current,...result}
      everAutosavedRef.current = true
      draft.saved(pending,result.version)
      if (mountedRef.current) updateConflict(null)
      closeFailedForDraftRef.current = null
      onChanged()
      return true
    } catch (err) {
      closeFailedForDraftRef.current = pending
      if (mountedRef.current) {
        if (err instanceof ApiError && err.status === 409 && err.current) updateConflict(err.current as Entry)
        else setError(message(err,'Unable to save entry'))
      }
      return false
    } finally {
      inFlight.current = false
    }
  }
  const flushTextSave = (
    version?: number,
    { drainAll = true }: { drainAll?: boolean } = {},
  ): Promise<boolean> => {
    clearAutosaveTimer()
    if (flushPromiseRef.current) {
      if (drainAll) flushOptionsRef.current.drainAll = true
      if (version !== undefined) flushOptionsRef.current.overrideVersion = version
      return flushPromiseRef.current
    }
    flushOptionsRef.current = { drainAll, overrideVersion: version }
    const task = (async () => {
      try {
        while (true) {
          if (!flushOptionsRef.current.drainAll && autosaveTimerRef.current !== undefined) return true
          const pending = draft.latest()
          if (!pending || isSameEntryText(pending.value, dataRef.current)) {
            if (pending) draft.clear()
            return true
          }
          if (inFlight.current) return false
          const overrideVersion = flushOptionsRef.current.overrideVersion
          flushOptionsRef.current.overrideVersion = undefined
          const ok = await runTextSave(pending, overrideVersion)
          if (!ok) return false
        }
      } finally {
        flushPromiseRef.current = null
        flushOptionsRef.current = { drainAll: false }
      }
    })()
    flushPromiseRef.current = task
    return task
  }
  const scheduleAutosave = () => {
    clearAutosaveTimer()
    if (conflictRef.current) return
    autosaveTimerRef.current = window.setTimeout(() => {
      autosaveTimerRef.current = undefined
      if (!mountedRef.current || closingRef.current) return
      if (actionInFlightRef.current) {
        scheduleAutosave()
        return
      }
      void flushTextSave(undefined, { drainAll: false })
    }, DETAIL_AUTOSAVE_DELAY_MS)
  }
  const editText = (next: EntryText) => {
    editSeqRef.current++
    clearSavedFeedback()
    closeFailedForDraftRef.current = null
    if (!flushPromiseRef.current && isSameEntryText(next, dataRef.current)) {
      clearAutosaveTimer()
      draft.clear()
      setError('')
      if (!everAutosavedRef.current) setNeedsManualSave(false)
      return
    }
    setNeedsManualSave(true)
    draft.edit(next, dataRef.current.version)
    scheduleAutosave()
  }
  const handleFieldBlur = (event: ReactFocusEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    if (event.relatedTarget instanceof HTMLElement && event.relatedTarget.closest('[data-skip-blur-save]')) return
    if (closingRef.current || conflictRef.current) return
    clearAutosaveTimer()
    if (!flushPromiseRef.current && !hasPendingTextChanges()) {
      if (draft.latest()) draft.clear()
      return
    }
    void flushTextSave(undefined, { drainAll: false })
  }
  const save = (version?: number) => {
    if (manualSavingRef.current) return
    clearAutosaveTimer()
    closeFailedForDraftRef.current = null
    if (version === undefined && !hasPendingTextChanges() && !flushPromiseRef.current) {
      if (draft.latest()) draft.clear()
      if (!conflictRef.current) {
        setError('')
        setNeedsManualSave(false)
        everAutosavedRef.current = false
        showSavedFeedback()
      }
      return
    }
    const seqAtStart = editSeqRef.current
    manualSavingRef.current = true
    setManualSaving(true)
    void flushTextSave(version, { drainAll: true }).then(ok => {
      manualSavingRef.current = false
      if (!mountedRef.current) return
      setManualSaving(false)
      if (ok && !closingRef.current && !hasPendingTextChanges() && editSeqRef.current === seqAtStart) {
        setNeedsManualSave(false)
        everAutosavedRef.current = false
        showSavedFeedback()
      }
    })
  }
  const closeAndRun = (action: () => void) => {
    if (closingRef.current) return
    clearAutosaveTimer()
    const pending = draft.latest()
    const dirty = !!pending && !isSameEntryText(pending.value, dataRef.current)
    if (!flushPromiseRef.current && !dirty) {
      if (inFlight.current) return
      if (pending) draft.clear()
      action()
      return
    }
    if (!flushPromiseRef.current && closeFailedForDraftRef.current && pending === closeFailedForDraftRef.current) {
      if (inFlight.current) return
      draft.flush()
      action()
      return
    }
    if (inFlight.current && !flushPromiseRef.current) return
    closingRef.current = true
    void flushTextSave(undefined, { drainAll: true }).then(ok => {
      closingRef.current = false
      if (ok) {
        action()
      } else {
        closeFailedForDraftRef.current = draft.latest()
        draft.flush()
      }
    })
  }
  const changeType = (item: EntryType) => {
    if (dataRef.current.type === item) return
    clearAutosaveTimer()
    void (async () => {
      if (flushPromiseRef.current || hasPendingTextChanges()) {
        const ok = await flushTextSave()
        if (!ok) return
      }
      await perform('Unable to change entry type', async () => {
        const next = await api.request<Entry>(path,'PATCH',{type:item})
        setLatest(next)
      })
    })()
  }
  const handleDelete = () => {
    if (actionInFlightRef.current || closingRef.current) return
    clearAutosaveTimer()
    void (async () => {
      if (flushPromiseRef.current) {
        await flushPromiseRef.current
      }
      if (!mountedRef.current || closingRef.current) return
      const current = dataRef.current
      if ((current.status === 'migrated' || current.status === 'scheduled') && current.forwarded_to && current.forwarded_to.status !== 'deleted') {
        onRequestCascadeDelete(current)
        return
      }
      await perform('Unable to delete entry', async () => {
        await api.request(path,'DELETE')
        draft.clear()
        onDeleted(current)
        onClose()
      })
    })()
  }
  const toggleChild = (item: Entry) => void perform('Unable to update sub-entry', async () => {
    const updated = await api.request<Entry>(`/api/entries/${item.id}`,'PATCH',{status:item.status==='completed'?'open':'completed'})
    loadSequence.current++
    setData(current => ({...current,children:current.children?.map(row => row.id === updated.id ? updated : row)}))
  })
  const addChild = () => {
    const pending = child.draft
    if (!pending?.value.trim()) return
    void perform('Unable to add sub-entry', async () => {
      const added = await api.request<Entry>('/api/entries','POST',{title:pending.value,type:'task',scope:data.scope,scope_key:data.scope_key,parent_id:data.id})
      loadSequence.current++
      child.saved(pending, 0)
      setData(current => ({...current,children:[...(current.children ?? []).filter(item => item.id !== added.id),added]}))
    })
  }
  return <Modal onClose={() => closeAndRun(onClose)}><p className="eyebrow">{title(data.scope)} · {data.scope_key}</p>
    <input className="detail-title" value={heading} disabled={busy === 'action'} onChange={event => editText({title:event.target.value,content})} onBlur={handleFieldBlur} aria-label="Title"/>
    <textarea className="body-editor" placeholder="Write a note…" value={content} disabled={busy === 'action'} onChange={event => editText({title:heading,content:event.target.value})} onBlur={handleFieldBlur} />
    <button type="button" className="primary" data-skip-blur-save disabled={!canSave} onClick={() => save()}>{manualSaving ? 'Saving…' : justSaved ? 'Saved' : 'Save'}</button>
    {error && <p className="error" role="alert">{error}</p>}
    {(draft.storageError || child.storageError) && <p className="error" role="alert">Local draft storage is unavailable. Keep this entry open until you save.</p>}
    {conflict && <div className="conflict"><strong>This entry changed on another device.</strong><p>Choose which version to keep.</p><button type="button" data-skip-blur-save disabled={controlsBusy} onClick={() => save(conflict.version)}>Overwrite</button><button type="button" data-skip-blur-save disabled={controlsBusy} onClick={() => {setLatest(conflict);draft.clear();updateConflict(null);closeFailedForDraftRef.current = null;setNeedsManualSave(false);everAutosavedRef.current = false}}>Load latest</button></div>}
    <div className="section-label detail-section">SUB-ENTRIES</div>
    {data.children?.map(item => <div className="entry-row" key={item.id}>
      <button type="button" className="entry-mark" data-skip-blur-save aria-label={item.status==='completed'?'Reopen sub-entry':'Complete sub-entry'} disabled={controlsBusy} onClick={() => toggleChild(item)}><Mark entry={item} /></button>
      <button type="button" className="entry-text" data-skip-blur-save onClick={() => closeAndRun(() => onOpenChild(item))}>{item.title}</button>
    </div>)}
    <div className="inline-form"><input placeholder="Add a sub-entry" value={child.draft?.value ?? ''} disabled={busy === 'action'} onChange={event => child.edit(event.target.value,0)} /><button type="button" data-skip-blur-save disabled={controlsBusy || !child.draft?.value.trim()} onClick={addChild}>Add</button></div>
    <div className="section-label detail-section">TYPE</div>
    <div className="segmented">{(['task','note','event'] as EntryType[]).map(item => <button type="button" key={item} data-skip-blur-save disabled={controlsBusy} className={data.type===item?'active':''} onClick={() => changeType(item)}>{title(item)}</button>)}</div>
    <div className="detail-actions">
      <button type="button" className="danger" data-skip-blur-save disabled={controlsBusy} onClick={handleDelete}>Delete</button>
    </div>
  </Modal>
}
function HabitForm({habit,onClose,onSubmit}:{
  habit: Habit | null
  onClose: () => void
  onSubmit: (value: object | null) => Promise<void>
}) {
  const [confirming,setConfirming] = useState(false)
  const [busy,setBusy] = useState(false)
  const [error,setError] = useState('')
  const submit = async (value: object | null) => {
    if (busy) return
    setBusy(true)
    setError('')
    try { await onSubmit(value) }
    catch (err) { setError(err instanceof Error ? err.message : 'Unable to update habit') }
    finally { setBusy(false) }
  }
  const close = () => {
    if (busy) return
    setError('')
    if (confirming) setConfirming(false)
    else onClose()
  }
  const [name,setName] = useState(habit?.name ?? ''), [color,setColor] = useState(habit?.color ?? '#c084fc'), [icon,setIcon] = useState(habit?.icon ?? 'check'), [goal,setGoal] = useState(habit?.daily_goal ?? 1), [days,setDays] = useState<number[]>(habit ? JSON.parse(habit.repeat_days) : [1,2,3,4,5,6,7])
  if (habit && confirming) return <Modal onClose={close}>
    <h2>Delete habit?</h2>
    <p className="muted">“{habit.name}” and all its check-ins will be permanently deleted. This cannot be undone.</p>
    {error && <p className="error" role="alert">{error}</p>}
    <button className="primary" disabled={busy} onClick={close}>Cancel</button>
    <button className="habit-delete" disabled={busy} onClick={() => void submit(null)}>Delete permanently</button>
  </Modal>
  return <Modal onClose={close}><h2>{habit ? 'Edit habit' : 'New habit'}</h2>
  <form onSubmit={event => {
    event.preventDefault()
    const toggle = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('name') === 'togglePause'
    void submit({name,color,icon,daily_goal:goal,repeat_days:days,
      ...(habit && toggle ? {archived:habit.archived ? 0 : 1} : {})})
  }}>
    <label>Name<input value={name} onChange={event => setName(event.target.value)} required /></label>
    <label>Icon<input value={icon} onChange={event => setIcon(event.target.value)} /></label>
    <label>Color<input type="color" value={color} onChange={event => setColor(event.target.value)} /></label>
    <label>Daily goal<input type="number" min="1" max="10000" value={goal} onChange={event => setGoal(Number(event.target.value))} required /></label>
    <div className="section-label">REPEAT</div><div className="weekdays">{['M','T','W','T','F','S','S'].map((day,i) => <button type="button" key={i} className={days.includes(i+1)?'active':''} onClick={() => setDays(days.includes(i+1) ? days.filter(value => value!==i+1) : [...days,i+1].sort())}>{day}</button>)}</div>
    <div className="habit-actions">
      <button className="primary" disabled={busy || !days.length}>Save habit</button>
      {habit && <>
        <button className="outlined" name="togglePause" disabled={busy || !days.length}>{habit.archived ? 'Resume habit' : 'Pause habit'}</button>
        <button type="button" className="habit-delete" disabled={busy} onClick={() => {setError('');setConfirming(true)}}>Delete</button>
      </>}
    </div>
  </form>
    {error && <p className="error" role="alert">{error}</p>}
  </Modal>
}
