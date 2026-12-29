import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import { useI18n } from './lib/i18n'
import { ApiError } from './lib/storage'
import type { DailyFocus } from './lib/types'
import type { useDayFocusPager } from './useDayFocusPager'
import { useDraft, type Draft } from './useDraft'

const isText = (value: unknown): value is string => typeof value === 'string'
const message = (error: unknown, action: string) => error instanceof Error ? `${action}: ${error.message}` : action

const FOCUS_AUTOSAVE_DELAY_MS = 700

export function DayFocusAnchor({
  hasContent,
  concealed,
  onOpen,
}: {
  hasContent: boolean
  concealed: boolean
  onOpen: () => void
}) {
  const { t } = useI18n()
  return (
    <div className="focus-anchor-wrap">
      <button
        type="button"
        className={`focus-anchor${hasContent ? ' has-content' : ''}${concealed ? ' is-concealed' : ''}`}
        data-focus-anchor
        data-has-content={hasContent ? 'true' : 'false'}
        aria-label={t.focusOpenAria}
        onClick={onOpen}
      >
        <span className="focus-anchor-label">DAILY FOCUS</span>
        <span className="focus-anchor-line" aria-hidden="true" />
      </button>
    </div>
  )
}

export function DayFocusPage({
  pager,
  active,
  editingActive,
  dataSource,
  dayKey,
  focus,
  onEditingChange,
  onContentPresenceChange,
  onSave,
}: {
  pager: ReturnType<typeof useDayFocusPager>
  active: boolean
  editingActive: boolean
  dataSource: string
  dayKey: string
  focus: DailyFocus | null | undefined
  onEditingChange: (editing: boolean) => void
  onContentPresenceChange: (hasContent: boolean) => void
  onSave: (content: string, baseVersion: number) => Promise<DailyFocus>
}) {
  const { t } = useI18n()
  const focusKey = JSON.stringify([dataSource, dayKey])
  return (
    <section
      ref={pager.focusScrollRef}
      className={`day-focus-page${active ? ' is-active' : ''}${pager.dragging ? ' is-dragging' : ''}${pager.settling ? ' is-settling' : ''}${editingActive ? ' is-editing' : ''}`}
      data-day-focus-page={active ? 'active' : 'hidden'}
      aria-hidden={!active || undefined}
      style={pager.focusPageStyle}
      {...pager.focusPageHandlers}
    >
      <div className="day-focus-page-inner">
        <button
          type="button"
          className={`focus-return-bar${pager.returnBarConcealed ? ' is-concealed' : ''}`}
          data-focus-return
          aria-label={t.focusReturnAria}
          onClick={pager.returnToLogPage}
        >
          <span className="focus-return-line" aria-hidden="true" />
          <span className="focus-return-text">{t.focusReturnHint}</span>
        </button>
        <FocusCard
          key={focusKey}
          draftKey={`bullet.draft.focus:${focusKey}`}
          focus={focus}
          active={active}
          viewportHeight={pager.viewportMetrics?.height ?? null}
          scrollContainerRef={pager.focusScrollRef}
          onEditingChange={onEditingChange}
          onContentPresenceChange={onContentPresenceChange}
          onSave={onSave}
        />
      </div>
    </section>
  )
}

export function FocusCard({
  draftKey,
  focus,
  active,
  viewportHeight,
  scrollContainerRef,
  onEditingChange,
  onContentPresenceChange,
  onSave,
}: {
  draftKey: string
  focus: DailyFocus | null | undefined
  active: boolean
  viewportHeight: number | null
  scrollContainerRef: RefObject<HTMLElement | null>
  onEditingChange: (editing: boolean) => void
  onContentPresenceChange: (hasContent: boolean) => void
  onSave: (content: string, baseVersion: number) => Promise<DailyFocus>
}) {
  const { t } = useI18n()
  const draft = useDraft(draftKey, isText)
  const [saving, setSaving] = useState(false)
  const inFlight = useRef(false)
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState<{ latest: DailyFocus | null } | null>(null)
  const conflictRef = useRef<{ latest: DailyFocus | null } | null>(null)
  const [saved, setSaved] = useState<DailyFocus | null>(null)
  const latest = focus && focus.version >= (saved?.version ?? 0) ? focus : saved
  const latestRef = useRef<DailyFocus | null | undefined>(latest)
  latestRef.current = latest
  const onSaveRef = useRef(onSave)
  onSaveRef.current = onSave
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const mountedRef = useRef(true)
  const composingRef = useRef(false)
  const hasLocalEditRef = useRef(false)
  const autosaveTimerRef = useRef<number | undefined>(undefined)
  const flushAfterInFlightRef = useRef(false)
  const displayValue = draft.draft?.value ?? latest?.content ?? ''
  const hasContent = displayValue.trim().length > 0

  useEffect(() => {
    onContentPresenceChange(hasContent)
  }, [hasContent, onContentPresenceChange])

  const syncTextareaHeight = useCallback(() => {
    const el = textareaRef.current
    if (!el) return
    const scroller = scrollContainerRef.current
    const prevScrollTop = scroller?.scrollTop ?? 0
    el.style.height = 'auto'
    const nextHeight = el.scrollHeight
    if (nextHeight > 0) {
      el.style.height = `${nextHeight}px`
    }
    if (scroller && scroller.scrollTop !== prevScrollTop) {
      scroller.scrollTop = prevScrollTop
    }
  }, [scrollContainerRef])

  const ensureCaretComfort = useCallback(() => {
    const el = textareaRef.current
    const scroller = scrollContainerRef.current
    if (!el || !scroller || !active || document.activeElement !== el) return
    const caretPos = el.selectionEnd ?? el.value.length
    if (caretPos >= el.value.length - 1) {
      const targetTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
      if (scroller.scrollTop < targetTop - 4) {
        scroller.scrollTop = targetTop
      }
      return
    }
    const ratio = el.value.length > 0 ? caretPos / el.value.length : 0
    const approxCaretY = el.offsetTop + el.scrollHeight * ratio
    if (approxCaretY > scroller.scrollTop + scroller.clientHeight - 56 || approxCaretY < scroller.scrollTop + 48) {
      scroller.scrollTop = Math.max(0, approxCaretY - scroller.clientHeight * 0.55)
    }
  }, [active, scrollContainerRef])

  useLayoutEffect(() => {
    syncTextareaHeight()
    ensureCaretComfort()
  }, [displayValue, active, viewportHeight, syncTextareaHeight, ensureCaretComfort])

  useEffect(() => {
    if (!active) return
    const onResize = () => {
      syncTextareaHeight()
      ensureCaretComfort()
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [active, syncTextareaHeight, ensureCaretComfort])

  const clearAutosaveTimer = () => {
    if (autosaveTimerRef.current !== undefined) {
      window.clearTimeout(autosaveTimerRef.current)
      autosaveTimerRef.current = undefined
    }
  }

  const save = async (retryVersion?: number) => {
    clearAutosaveTimer()
    const pending = draft.latest()
    if (!pending) {
      hasLocalEditRef.current = false
      return
    }
    if (conflictRef.current && retryVersion === undefined) return
    if (inFlight.current) {
      flushAfterInFlightRef.current = true
      return
    }
    const savedContent = latestRef.current?.content ?? ''
    if (retryVersion === undefined && pending.value === savedContent) {
      hasLocalEditRef.current = false
      if (mountedRef.current) {
        draft.clear()
        setError('')
      }
      return
    }
    inFlight.current = true
    if (mountedRef.current) {
      setSaving(true)
      setError('')
    }
    try {
      let currentPending: Draft<string> | null = pending
      let overrideVersion = retryVersion
      while (currentPending) {
        if (overrideVersion === undefined && currentPending.value === (latestRef.current?.content ?? '')) {
          hasLocalEditRef.current = false
          if (mountedRef.current) draft.clear()
          break
        }
        const submitted = currentPending
        const result = await onSaveRef.current(submitted.value, overrideVersion ?? submitted.baseVersion)
        overrideVersion = undefined
        latestRef.current = result
        if (mountedRef.current) {
          setSaved(result)
          setConflict(null)
        }
        conflictRef.current = null
        draft.saved(submitted, result.version)
        const nextPending = draft.latest()
        if (!nextPending) {
          hasLocalEditRef.current = false
          flushAfterInFlightRef.current = false
          break
        }
        if (flushAfterInFlightRef.current || !mountedRef.current) {
          flushAfterInFlightRef.current = false
          currentPending = nextPending
          continue
        }
        break
      }
    } catch (err) {
      flushAfterInFlightRef.current = false
      if (mountedRef.current) {
        if (err instanceof ApiError && err.status === 409) {
          const nextConflict = { latest: err.current as DailyFocus | null }
          conflictRef.current = nextConflict
          setConflict(nextConflict)
        } else {
          setError(message(err, t.focusSaveError))
        }
      }
    } finally {
      inFlight.current = false
      if (mountedRef.current) setSaving(false)
    }
  }

  const scheduleAutosave = () => {
    clearAutosaveTimer()
    if (composingRef.current || conflictRef.current) return
    autosaveTimerRef.current = window.setTimeout(() => {
      autosaveTimerRef.current = undefined
      if (!mountedRef.current || composingRef.current || conflictRef.current) return
      void save()
    }, FOCUS_AUTOSAVE_DELAY_MS)
  }

  const saveRef = useRef(save)
  saveRef.current = save
  const restoredCheckedRef = useRef(false)

  useEffect(() => {
    if (restoredCheckedRef.current || focus === undefined) return
    restoredCheckedRef.current = true
    if (hasLocalEditRef.current || inFlight.current) return
    const pending = draft.latest()
    if (!pending) return
    if (pending.value === (latestRef.current?.content ?? '')) {
      draft.clear()
      return
    }
    hasLocalEditRef.current = true
    scheduleAutosave()
  }, [focus])

  useEffect(() => {
    mountedRef.current = true
    const flushNow = () => {
      clearAutosaveTimer()
      composingRef.current = false
      if (!hasLocalEditRef.current) return
      void saveRef.current()
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') flushNow()
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('pagehide', flushNow)
    return () => {
      mountedRef.current = false
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('pagehide', flushNow)
      flushNow()
    }
  }, [draftKey])

  return (
    <section className="focus-card">
      <div className="section-label">Daily focus</div>
      <label htmlFor="focus">{t.focusQuestion}</label>
      <textarea
        ref={textareaRef}
        id="focus"
        rows={1}
        placeholder={t.focusPlaceholder}
        value={displayValue}
        onFocus={() => {
          onEditingChange(true)
          window.requestAnimationFrame(() => ensureCaretComfort())
        }}
        onCompositionStart={() => {
          composingRef.current = true
          clearAutosaveTimer()
        }}
        onCompositionEnd={event => {
          composingRef.current = false
          const nextValue = event.currentTarget.value
          if (!inFlight.current && nextValue === (latestRef.current?.content ?? '')) {
            hasLocalEditRef.current = false
            clearAutosaveTimer()
            draft.clear()
            setError('')
            return
          }
          hasLocalEditRef.current = true
          if (draft.latest()?.value !== nextValue) draft.edit(nextValue, latestRef.current?.version ?? 0)
          scheduleAutosave()
        }}
        onChange={event => {
          const nextValue = event.target.value
          if (!composingRef.current && !inFlight.current && nextValue === (latestRef.current?.content ?? '')) {
            hasLocalEditRef.current = false
            clearAutosaveTimer()
            draft.clear()
            setError('')
            return
          }
          hasLocalEditRef.current = true
          draft.edit(nextValue, latestRef.current?.version ?? 0)
          scheduleAutosave()
        }}
        onBlur={() => {
          onEditingChange(false)
          composingRef.current = false
          clearAutosaveTimer()
          void save()
        }}
      />
      {error && (
        <p className="error" role="alert">
          {error}{' '}
          <button type="button" className="focus-retry" disabled={saving} onClick={() => void save()}>
            {t.focusRetry}
          </button>
        </p>
      )}
      {draft.storageError && <p className="error" role="alert">{t.focusDraftStorageUnavailable}</p>}
      {conflict && (
        <div className="conflict">
          <strong>{t.focusConflictTitle}</strong>
          <p>{t.focusConflictBody}</p>
          <button disabled={saving} onClick={() => void save(conflict.latest?.version ?? 0)}>{t.focusOverwrite}</button>
          <button
            disabled={saving}
            onClick={() => {
              setSaved(conflict.latest)
              draft.clear()
              conflictRef.current = null
              setConflict(null)
            }}
          >
            {t.focusLoadLatest}
          </button>
        </div>
      )}
    </section>
  )
}
