import { Calendar, CalendarDays, CalendarRange, LayoutGrid, X } from 'lucide-react'
import type { CSSProperties, RefObject } from 'react'
import { Mark } from './JournalUI'
import { keyFor } from './lib/date'
import { useI18n } from './lib/i18n'
import type { Entry, Scope } from './lib/types'

const SCOPES: readonly Scope[] = ['day', 'week', 'month', 'year']
const capitalize = (value: string) => value[0].toUpperCase() + value.slice(1)

export function ChromelessTopNav({
  page,
  navScrolled,
  pagerClassName,
  pagerStyle,
  hidden,
  isCalmSynced,
  connected,
  syncLabel,
  onNavigatePage,
  onOpenSettings,
}: {
  page: 'timeline' | 'habits'
  navScrolled: boolean
  pagerClassName?: string
  pagerStyle?: CSSProperties
  hidden?: boolean
  isCalmSynced: boolean
  connected: boolean
  syncLabel: string
  onNavigatePage: (next: 'timeline' | 'habits') => void
  onOpenSettings: () => void
}) {
  const { t } = useI18n()
  return (
    <header
      className={`chromeless-nav${navScrolled ? ' is-scrolled' : ''}${pagerClassName ? ` ${pagerClassName}` : ''}`}
      style={pagerStyle}
      aria-hidden={hidden || undefined}
    >
      <div className="chromeless-nav-inner">
        <nav className="chromeless-tabs" aria-label={t.viewsAria}>
          <button
            type="button"
            className={`chromeless-tab${page === 'timeline' ? ' is-active' : ''}`}
            aria-current={page === 'timeline' ? 'page' : undefined}
            onClick={() => onNavigatePage('timeline')}
          >
            Journal
          </button>
          <span className="chromeless-sep" aria-hidden="true">/</span>
          <button
            type="button"
            className={`chromeless-tab${page === 'habits' ? ' is-active' : ''}`}
            aria-current={page === 'habits' ? 'page' : undefined}
            onClick={() => onNavigatePage('habits')}
          >
            Habits
          </button>
        </nav>
        <button
          type="button"
          className={`connection-state chromeless-sync-btn${isCalmSynced ? ' is-calm' : ''}`}
          aria-label={t.connectionSettingsAria}
          onClick={onOpenSettings}
        >
          {isCalmSynced ? (
            <svg className="chromeless-menu-icon" width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" aria-hidden="true">
              <line x1="3" y1="5" x2="15" y2="5" />
              <line x1="3" y1="9" x2="15" y2="9" />
              <line x1="7" y1="13" x2="15" y2="13" />
            </svg>
          ) : (
            <>
              <span className={connected ? 'dot online' : 'dot'} aria-hidden="true" />
              <span>{syncLabel}</span>
            </>
          )}
        </button>
      </div>
    </header>
  )
}

export function BottomNav({
  scope,
  date,
  badges,
  hidden,
  onSelect,
}: {
  scope: Scope
  date: Date
  badges: Record<Scope, number>
  hidden: boolean
  onSelect: (item: Scope) => void
}) {
  const activeIndex = Math.max(0, SCOPES.indexOf(scope))

  return (
    <>
      <div className={`bottom-scrim${hidden ? ' is-hidden' : ''}`} aria-hidden="true" />
      <nav
        className={`bottom-nav has-indicator${hidden ? ' is-hidden' : ''}`}
        inert={hidden}
        aria-hidden={hidden || undefined}
      >
        <span
          className="bottom-nav-indicator"
          aria-hidden="true"
          data-active-index={activeIndex}
          style={{ transform: `translateX(${activeIndex * 100}%)` }}
        />
        {SCOPES.map(item => (
          <button
            key={item}
            className={scope === item ? 'active' : ''}
            aria-current={scope === item ? 'true' : undefined}
            data-drop-capsule
            data-drop-scope={item}
            data-drop-key={keyFor(item, date)}
            onClick={() => onSelect(item)}
          >
            {({ day: <CalendarDays />, week: <CalendarRange />, month: <Calendar />, year: <LayoutGrid /> })[item]}
            {capitalize(item)}
            {badges[item] > 0 && <span>{badges[item]}</span>}
          </button>
        ))}
      </nav>
    </>
  )
}

export function AddEntryFab({
  hidden,
  onClick,
}: {
  hidden: boolean
  onClick: () => void
}) {
  const { t } = useI18n()
  return (
    <button
      type="button"
      className={`add-button${hidden ? ' is-hidden' : ''}`}
      inert={hidden}
      aria-hidden={hidden || undefined}
      onClick={onClick}
      aria-label={t.newEntry}
    >
      <svg width="20" height="20" viewBox="0 0 20 20" stroke="currentColor" strokeWidth={2} strokeLinecap="round" fill="none" aria-hidden="true" style={{ display: 'block' }}>
        <line x1="4" y1="10" x2="16" y2="10" />
        <line x1="10" y1="4" x2="10" y2="16" />
      </svg>
    </button>
  )
}

export function StatusNotices({
  authError,
  syncError,
  failureText,
  legacyPendingCount,
  hasHabitLogBucket,
  onOpenSettings,
  onDismissFailure,
  onSyncLegacy,
  onDiscardLegacy,
}: {
  authError: boolean
  syncError: string
  failureText: string | null
  legacyPendingCount: number
  hasHabitLogBucket: boolean
  onOpenSettings: () => void
  onDismissFailure: () => void
  onSyncLegacy: () => void
  onDiscardLegacy: () => void
}) {
  const { t } = useI18n()
  return (
    <>
      {authError ? (
        <div className="notice" role="alert">
          <span>{t.authRejectedNotice}</span>
          <button type="button" onClick={onOpenSettings}>{t.settingsButton}</button>
        </div>
      ) : syncError ? (
        <div className="notice" role="alert">
          <span>{syncError}</span>
          <button type="button" onClick={onOpenSettings}>{t.settingsButton}</button>
        </div>
      ) : failureText && (
        <div className="notice is-transient" role="alert">
          <span>{failureText}</span>
          <button type="button" className="notice-dismiss" aria-label={t.dismissAria} onClick={onDismissFailure}>
            <X size={15} />
          </button>
        </div>
      )}
      {!authError && legacyPendingCount > 0 && hasHabitLogBucket && (
        <div className="notice" role="status">
          <span>{t.legacyPendingNotice(legacyPendingCount)}</span>
          <button type="button" onClick={onSyncLegacy}>{t.legacySyncToAccount}</button>
          <button type="button" onClick={onDiscardLegacy}>{t.legacyDiscard}</button>
        </div>
      )}
    </>
  )
}

export function DragPreviewGhost({
  preview,
  previewRef,
}: {
  preview: { entry: Entry; width: number; position: string }
  previewRef: RefObject<HTMLDivElement | null>
}) {
  return (
    <div
      ref={previewRef}
      className="drag-preview"
      aria-hidden="true"
      style={{ width: preview.width, transform: preview.position }}
    >
      <span className="entry-mark"><Mark entry={preview.entry} /></span>
      <span className="drag-preview-title">{preview.entry.title}</span>
    </div>
  )
}

export function UndoDeleteToast({
  closing,
  onUndo,
}: {
  closing: boolean
  onUndo: () => void
}) {
  const { t } = useI18n()
  return (
    <div className={`toast${closing ? ' is-closing' : ''}`} data-toast-state={closing ? 'closing' : 'open'}>
      {t.entryDeletedToast} <button onClick={onUndo}>{t.undo}</button>
    </div>
  )
}
