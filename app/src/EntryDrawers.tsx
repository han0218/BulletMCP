import { X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { CSSProperties, FocusEvent as ReactFocusEvent, FormEvent } from 'react'
import { BottomDrawer, type BottomDrawerHandle } from './BottomDrawer'
import { Mark } from './JournalUI'
import { keyFor } from './lib/date'
import { useI18n } from './lib/i18n'
import { ApiError, type Api } from './lib/storage'
import type { Entry, EntryType, Scope } from './lib/types'
import { useDraft, type Draft } from './useDraft'

const ENTRY_TYPES: readonly EntryType[] = ['task', 'note', 'event']
const isText = (value: unknown): value is string => typeof value === 'string'
const message = (error: unknown, action: string) => error instanceof Error ? `${action}: ${error.message}` : action

export function sameEntryChildren(a?: Entry[], b?: Entry[]): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const left = a[i]
    const right = b[i]
    if (
      left.id !== right.id
      || left.version !== right.version
      || left.status !== right.status
      || left.title !== right.title
      || left.sort_order !== right.sort_order
      || left.deleted_at !== right.deleted_at
    ) {
      return false
    }
  }
  return true
}

export function TypeSegmented({
  value,
  disabled,
  skipBlurSave,
  onChange,
}: {
  value: EntryType
  disabled?: boolean
  skipBlurSave?: boolean
  onChange: (next: EntryType) => void
}) {
  const { t } = useI18n()
  const activeIndex = Math.max(0, ENTRY_TYPES.indexOf(value))
  return (
    <div
      className="segmented has-indicator"
      style={{ '--seg-index': activeIndex } as CSSProperties}
    >
      <span className="segmented-indicator" aria-hidden="true" data-seg-index={activeIndex} />
      {ENTRY_TYPES.map(item => (
        <button
          type="button"
          key={item}
          data-skip-blur-save={skipBlurSave ? '' : undefined}
          disabled={disabled}
          className={value === item ? 'active' : ''}
          aria-pressed={value === item}
          onClick={() => onChange(item)}
        >
          {t.entryTypeLabel(item)}
        </button>
      ))}
    </div>
  )
}

export type CreatedParent = { id: string; scope: Scope; scopeKey: string }
export type PendingChild = { id: string; title: string }
export type NewEntrySaveResult = { ok: boolean; parent: CreatedParent | null; createdChildIds: string[] }

export function NewEntryDrawer({
  scope,
  date,
  onClose,
  onSave,
}: {
  scope: Scope
  date: Date
  onClose: () => void
  onSave: (entry: object, subItems: PendingChild[], existingParent: CreatedParent | null) => Promise<NewEntrySaveResult>
}) {
  const { t } = useI18n()
  const [text, setText] = useState('')
  const [note, setNote] = useState('')
  const [type, setType] = useState<EntryType>('task')
  const [pendingChildren, setPendingChildren] = useState<PendingChild[]>([])
  const [childDraft, setChildDraft] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [emptyHint, setEmptyHint] = useState(false)
  const [createdParent, setCreatedParent] = useState<CreatedParent | null>(null)
  const drawerRef = useRef<BottomDrawerHandle>(null)
  const titleInputRef = useRef<HTMLInputElement>(null)
  const pendingChildSeqRef = useRef(0)
  const submittingRef = useRef(false)
  const completedRef = useRef(false)
  const createdParentRef = useRef<CreatedParent | null>(null)
  const trimmed = text.trim()

  const addPendingChild = () => {
    const nextTitle = childDraft.trim()
    if (!nextTitle) return
    setPendingChildren(prev => [...prev, { id: `pending-${++pendingChildSeqRef.current}`, title: nextTitle }])
    setChildDraft('')
  }

  const removePendingChild = (id: string) => {
    setPendingChildren(prev => prev.filter(item => item.id !== id))
  }

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (submittingRef.current || completedRef.current) return
    if (!createdParentRef.current && !trimmed) {
      setEmptyHint(true)
      titleInputRef.current?.focus()
      return
    }
    const draftTitle = childDraft.trim()
    let subItems = pendingChildren
    if (draftTitle) {
      const nextChild = { id: `pending-${++pendingChildSeqRef.current}`, title: draftTitle }
      subItems = [...pendingChildren, nextChild]
      setPendingChildren(subItems)
      setChildDraft('')
    }
    if (createdParentRef.current && subItems.length === 0) {
      completedRef.current = true
      submittingRef.current = true
      setSubmitting(true)
      drawerRef.current?.close()
      return
    }
    submittingRef.current = true
    setSubmitting(true)
    try {
      const payload: Record<string, unknown> = { title: trimmed, type, scope, scope_key: keyFor(scope, date) }
      if (note.trim()) payload.content_md = note
      const result = await onSave(payload, subItems, createdParentRef.current)
      if (result.parent) {
        createdParentRef.current = result.parent
        setCreatedParent(result.parent)
      }
      if (result.createdChildIds.length > 0) {
        const done = new Set(result.createdChildIds)
        setPendingChildren(prev => prev.filter(item => !done.has(item.id)))
      }
      if (result.ok) {
        completedRef.current = true
        drawerRef.current?.close()
        return
      }
    } finally {
      if (!completedRef.current) {
        submittingRef.current = false
        setSubmitting(false)
      }
    }
  }

  const hasPendingSubs = pendingChildren.length > 0 || !!childDraft.trim()

  return (
    <BottomDrawer
      ref={drawerRef}
      className="entry-drawer new-entry-drawer"
      hideCloseButton
      srCloseButton
      onBeforeClose={() => !submittingRef.current}
      onClose={onClose}
    >
      <div className="entry-drawer-head">
        <TypeSegmented value={type} disabled={submitting || !!createdParent} onChange={setType} />
      </div>
      <div className="entry-drawer-body">
        <form id="new-entry-form" className="editorial-form" noValidate onSubmit={event => void handleSubmit(event)}>
          <input
            ref={titleInputRef}
            className={`detail-title editorial-title-input${emptyHint ? ' is-invalid-quiet' : ''}`}
            aria-label={t.titleAria}
            aria-invalid={emptyHint || undefined}
            placeholder={t.newEntryTitlePlaceholder}
            value={text}
            disabled={submitting || !!createdParent}
            onChange={event => {
              setText(event.target.value)
              if (emptyHint && event.target.value.trim()) setEmptyHint(false)
            }}
            autoFocus
          />
          <textarea
            className="body-editor"
            aria-label={t.noteAria}
            placeholder={t.notePlaceholder}
            value={note}
            disabled={submitting || !!createdParent}
            onChange={event => setNote(event.target.value)}
          />
        </form>
        <div className="section-label detail-section">{t.subEntriesLabel}</div>
        {pendingChildren.map(item => (
          <div className="entry-row detail-sub-row" key={item.id}>
            <span className="entry-mark" aria-hidden="true">
              <Mark entry={{ type: 'task', status: 'open' } as Entry} />
            </span>
            <span className="entry-text"><span>{item.title}</span></span>
            <button
              type="button"
              className="drawer-sub-remove"
              aria-label={t.removeSubEntryAria(item.title)}
              disabled={submitting}
              onClick={() => removePendingChild(item.id)}
            >
              <X size={14} />
            </button>
          </div>
        ))}
        <div className="inline-form detail-sub-form">
          <input
            placeholder={t.addSubEntryPlaceholder}
            value={childDraft}
            disabled={submitting}
            onChange={event => setChildDraft(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing && childDraft.trim()) {
                event.preventDefault()
                addPendingChild()
              }
            }}
          />
          <button
            type="button"
            className="drawer-text-action"
            disabled={submitting || !childDraft.trim()}
            onClick={addPendingChild}
          >
            {t.addButton}
          </button>
        </div>
      </div>
      <div className="entry-drawer-footer">
        <button
          type="button"
          className="drawer-footer-cancel"
          disabled={submitting}
          onClick={() => drawerRef.current?.requestClose()}
        >
          {t.cancelButton}
        </button>
        <button
          type="submit"
          form="new-entry-form"
          className="drawer-footer-save"
          disabled={submitting || (!createdParent && !trimmed)}
        >
          {submitting ? t.addingButton : createdParent ? (hasPendingSubs ? t.retryButton : t.doneButton) : t.addButton}
        </button>
      </div>
    </BottomDrawer>
  )
}

type EntryText = { title: string; content: string }
const isEntryText = (value: unknown): value is EntryText =>
  typeof value === 'object' && value !== null && 'title' in value && typeof value.title === 'string' &&
  'content' in value && typeof value.content === 'string'

const DETAIL_AUTOSAVE_DELAY_MS = 600
const DETAIL_SAVED_FEEDBACK_MS = 1800
const isSameEntryText = (draftValue: EntryText, entry: Pick<Entry, 'title' | 'content_md'>) =>
  draftValue.title === entry.title && draftValue.content === entry.content_md

export function EntryDetailDrawer({
  draftKey,
  entry,
  api,
  onClose,
  onChanged,
  beginEntryMutation,
  onOpenChild,
}: {
  draftKey: string
  entry: Entry
  api: Api
  onClose: () => void
  onChanged: () => void
  beginEntryMutation: () => { succeed: () => void; fail: () => void }
  onOpenChild: (entry: Entry) => void
}) {
  const { t } = useI18n()
  const [data, setData] = useState(entry)
  const dataRef = useRef(data)
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState<Entry | null>(null)
  const conflictRef = useRef<Entry | null>(null)
  const [busy, setBusy] = useState('')
  const [manualSaving, setManualSaving] = useState(false)
  const [needsManualSave, setNeedsManualSave] = useState(false)
  const [justSaved, setJustSaved] = useState(false)
  const inFlight = useRef(false)
  const actionInFlightRef = useRef(false)
  const manualSavingRef = useRef(false)
  const everAutosavedRef = useRef(false)
  const editSeqRef = useRef(0)
  const flushPromiseRef = useRef<Promise<boolean> | null>(null)
  const flushOptionsRef = useRef<{ drainAll: boolean; overrideVersion?: number }>({
    drainAll: false,
  })
  const autosaveTimerRef = useRef<number | undefined>(undefined)
  const savedFeedbackTimerRef = useRef<number | undefined>(undefined)
  const closingRef = useRef(false)
  const closeFailedForDraftRef = useRef<Draft<EntryText> | null>(null)
  const mountedRef = useRef(true)
  const loadSequence = useRef(0)
  const loadedEntryIdRef = useRef<string | null>(null)
  const drawerRef = useRef<BottomDrawerHandle>(null)
  const draft = useDraft(draftKey, isEntryText)
  const child = useDraft(`${draftKey}:child`, isText)
  const { title: heading, content } = draft.draft?.value ?? { title: data.title, content: data.content_md }
  const hasTextChanges = !!draft.draft && !isSameEntryText(draft.draft.value, data)
  const controlsBusy = !!busy || manualSaving
  const canSave = !controlsBusy && !conflict && (needsManualSave || hasTextChanges)
  const path = `/api/entries/${entry.id}`
  const load = () => api.request<Entry>(path)

  const setLatest = (next: Entry) => {
    if (next.version >= dataRef.current.version) {
      dataRef.current = { ...dataRef.current, ...next }
    }
    setData(current => next.version >= current.version ? { ...current, ...next } : current)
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
    if (entry.children === undefined) return
    if (sameEntryChildren(entry.children, dataRef.current.children)) return
    dataRef.current = { ...dataRef.current, children: entry.children }
    setData(current => ({ ...current, children: entry.children }))
  }, [entry.children])

  useEffect(() => {
    const hasAuthoritativeChildren = entry.parent_id !== null || entry.children !== undefined
    if (
      loadedEntryIdRef.current === entry.id
      && entry.version <= dataRef.current.version
      && hasAuthoritativeChildren
    ) {
      return
    }
    loadedEntryIdRef.current = entry.id
    const sequence = ++loadSequence.current
    void load()
      .then(result => { if (sequence === loadSequence.current) setLatest(result) })
      .catch(err => { if (sequence === loadSequence.current) setError(message(err, t.detailLoadError)) })
    return () => { loadSequence.current++ }
  }, [api, entry.id, entry.version])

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
    const mutation = beginEntryMutation()
    try {
      await work()
      mutation.succeed()
      onChanged()
    } catch (err) {
      mutation.fail()
      if (mountedRef.current) setError(message(err, action))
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
    const mutation = beginEntryMutation()
    try {
      const result = await api.request<Entry>(path, 'PATCH', {
        title: pending.value.title,
        content_md: pending.value.content,
        base_version: version ?? pending.baseVersion,
      })
      mutation.succeed()
      if (mountedRef.current) setLatest(result)
      else if (result.version >= dataRef.current.version) dataRef.current = { ...dataRef.current, ...result }
      everAutosavedRef.current = true
      draft.saved(pending, result.version)
      if (mountedRef.current) updateConflict(null)
      closeFailedForDraftRef.current = null
      onChanged()
      return true
    } catch (err) {
      mutation.fail()
      closeFailedForDraftRef.current = pending
      if (mountedRef.current) {
        if (err instanceof ApiError && err.status === 409 && err.current) updateConflict(err.current as Entry)
        else setError(message(err, t.detailSaveError))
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

  const prepareClose = (): boolean | Promise<boolean> => {
    if (closingRef.current) return false
    clearAutosaveTimer()
    const pending = draft.latest()
    const dirty = !!pending && !isSameEntryText(pending.value, dataRef.current)
    if (!flushPromiseRef.current && !dirty) {
      if (inFlight.current) return false
      if (pending) draft.clear()
      return true
    }
    if (!flushPromiseRef.current && closeFailedForDraftRef.current && pending === closeFailedForDraftRef.current) {
      if (inFlight.current) return false
      draft.flush()
      return true
    }
    if (inFlight.current && !flushPromiseRef.current) return false
    closingRef.current = true
    return flushTextSave(undefined, { drainAll: true }).then(ok => {
      closingRef.current = false
      if (ok) return true
      closeFailedForDraftRef.current = draft.latest()
      draft.flush()
      return false
    })
  }

  const closeAndRun = (action: () => void) => {
    const result = prepareClose()
    if (typeof result === 'boolean') {
      if (result) action()
      return
    }
    void result.then(ok => {
      if (ok) action()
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
      await perform(t.detailChangeTypeError, async () => {
        const next = await api.request<Entry>(path, 'PATCH', { type: item })
        setLatest(next)
      })
    })()
  }

  const toggleChild = (item: Entry) => void perform(t.detailUpdateSubError, async () => {
    const updated = await api.request<Entry>(`/api/entries/${item.id}`, 'PATCH', { status: item.status === 'completed' ? 'open' : 'completed' })
    loadSequence.current++
    setData(current => ({ ...current, children: current.children?.map(row => row.id === updated.id ? updated : row) }))
  })

  const addChild = () => {
    const pending = child.draft
    if (!pending?.value.trim()) return
    void perform(t.detailAddSubError, async () => {
      const added = await api.request<Entry>('/api/entries', 'POST', {
        title: pending.value,
        type: 'task',
        scope: data.scope,
        scope_key: data.scope_key,
        parent_id: data.id,
      })
      loadSequence.current++
      child.saved(pending, 0)
      setData(current => ({ ...current, children: [...(current.children ?? []).filter(item => item.id !== added.id), added] }))
    })
  }

  const handleSaveAndClose = () => {
    if (manualSavingRef.current || closingRef.current) return
    clearAutosaveTimer()
    closeFailedForDraftRef.current = null
    if (!hasPendingTextChanges() && !flushPromiseRef.current) {
      if (draft.latest()) draft.clear()
      if (!conflictRef.current) {
        setError('')
        setNeedsManualSave(false)
        everAutosavedRef.current = false
        drawerRef.current?.close()
      }
      return
    }
    manualSavingRef.current = true
    setManualSaving(true)
    void flushTextSave(undefined, { drainAll: true }).then(ok => {
      manualSavingRef.current = false
      if (!mountedRef.current) return
      setManualSaving(false)
      if (ok) {
        setNeedsManualSave(false)
        everAutosavedRef.current = false
        drawerRef.current?.close()
      }
    })
  }

  return (
    <BottomDrawer ref={drawerRef} className="entry-drawer detail-drawer" hideCloseButton srCloseButton onClose={onClose} onBeforeClose={prepareClose}>
      <div className="entry-drawer-head">
        <TypeSegmented value={data.type} disabled={controlsBusy} skipBlurSave onChange={changeType} />
      </div>
      <div className="entry-drawer-body">
        <input
          className="detail-title editorial-title-input"
          value={heading}
          disabled={busy === 'action'}
          onChange={event => editText({ title: event.target.value, content })}
          onBlur={handleFieldBlur}
          aria-label={t.titleAria}
        />
        <textarea
          className="body-editor"
          placeholder={t.notePlaceholder}
          value={content}
          disabled={busy === 'action'}
          onChange={event => editText({ title: heading, content: event.target.value })}
          onBlur={handleFieldBlur}
        />
        {error && (
          <p className="error" role="alert">
            {error}{' '}
            {canSave && (
              <button type="button" className="focus-retry" data-skip-blur-save disabled={controlsBusy} onClick={() => save()}>
                {t.retryButton}
              </button>
            )}
          </p>
        )}
        {(draft.storageError || child.storageError) && <p className="error" role="alert">{t.detailDraftStorageUnavailable}</p>}
        {conflict && (
          <div className="conflict">
            <strong>{t.detailConflictTitle}</strong>
            <p>{t.detailConflictBody}</p>
            <button type="button" data-skip-blur-save disabled={controlsBusy} onClick={() => save(conflict.version)}>
              {t.focusOverwrite}
            </button>
            <button
              type="button"
              data-skip-blur-save
              disabled={controlsBusy}
              onClick={() => {
                setLatest(conflict)
                draft.clear()
                updateConflict(null)
                closeFailedForDraftRef.current = null
                setNeedsManualSave(false)
                everAutosavedRef.current = false
              }}
            >
              {t.focusLoadLatest}
            </button>
          </div>
        )}
        <div className="section-label detail-section">{t.subEntriesLabel}</div>
        {data.children?.map(item => (
          <div className="entry-row detail-sub-row" key={item.id}>
            <button
              type="button"
              className="entry-mark"
              data-skip-blur-save
              aria-label={item.status === 'completed' ? t.markReopenSub : t.markCompleteSub}
              disabled={controlsBusy}
              onClick={() => toggleChild(item)}
            >
              <Mark entry={item} />
            </button>
            <button
              type="button"
              className="entry-text"
              data-skip-blur-save
              onClick={() => closeAndRun(() => onOpenChild(item))}
            >
              {item.title}
            </button>
          </div>
        ))}
        <div className="inline-form detail-sub-form">
          <input
            placeholder={t.addSubEntryPlaceholder}
            value={child.draft?.value ?? ''}
            disabled={busy === 'action'}
            onChange={event => child.edit(event.target.value, 0)}
            onKeyDown={event => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing && child.draft?.value.trim()) {
                event.preventDefault()
                addChild()
              }
            }}
          />
          <button
            type="button"
            className="drawer-text-action"
            data-skip-blur-save
            disabled={controlsBusy || !child.draft?.value.trim()}
            onClick={addChild}
          >
            {t.addButton}
          </button>
        </div>
      </div>
      <div className="entry-drawer-footer">
        <button type="button" className="drawer-footer-cancel" data-skip-blur-save disabled={controlsBusy} onClick={() => drawerRef.current?.requestClose()}>
          {t.cancelButton}
        </button>
        <button type="button" className="drawer-footer-save" data-skip-blur-save disabled={controlsBusy || !!conflict} onClick={handleSaveAndClose}>
          {manualSaving ? t.savingButton : justSaved ? t.savedButton : t.saveButton}
        </button>
      </div>
    </BottomDrawer>
  )
}
