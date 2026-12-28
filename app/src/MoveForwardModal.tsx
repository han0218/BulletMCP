import { forwardRef, useImperativeHandle, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, X } from 'lucide-react'
import { BottomDrawer, type BottomDrawerHandle } from './BottomDrawer'
import {
  addDays,
  dateKey,
  daysInMonth,
  entryBaseDate,
  formatScopeLong,
  formatScopeTarget,
  keyFor,
  parseDate,
  weekDays,
  weekKey,
} from './lib/date'
import type { Entry, Scope } from './lib/types'

type PickerTab = 'week' | 'month' | 'year'

export const MoveForwardModal = forwardRef<BottomDrawerHandle, {
  entry: Entry
  todayKey: string
  onClose: () => void
  onSelect: (scope: Scope, key: string) => 'close' | 'keep' | void
}>(function MoveForwardModal({
  entry,
  todayKey,
  onClose,
  onSelect,
}, ref) {
  const drawerRef = useRef<BottomDrawerHandle>(null)
  useImperativeHandle(ref, () => ({
    close: () => drawerRef.current?.close(),
    requestClose: () => drawerRef.current?.requestClose(),
  }), [])
  const handleSelect = (targetScope: Scope, targetKey: string) => {
    const decision = onSelect(targetScope, targetKey)
    if (decision === 'keep') return
    drawerRef.current?.close()
  }
  const realToday = parseDate(todayKey)
  const isForwarded = entry.status === 'migrated' || entry.status === 'scheduled'
  const activeForward = isForwarded && entry.forwarded_to && entry.forwarded_to.status !== 'deleted'
    ? entry.forwarded_to
    : null
  const baseAnchor = activeForward ?? entry
  const baseDate = entryBaseDate(baseAnchor, todayKey)
  const nextDayDate = addDays(baseDate, 1)
  const nextDayKey = dateKey(nextDayDate)

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const

  const [tab, setTab] = useState<PickerTab>(
    baseAnchor.scope === 'year' ? 'year' : baseAnchor.scope === 'month' ? 'month' : 'week',
  )
  const [weekCursor, setWeekCursor] = useState<Date>(() => weekDays(baseDate)[0])
  const [monthCursor, setMonthCursor] = useState(() => ({
    year: baseDate.getFullYear(),
    month: baseDate.getMonth(),
  }))
  const [yearCursor, setYearCursor] = useState(() => baseDate.getFullYear())
  const [yearMonthDrill, setYearMonthDrill] = useState<number | null>(null)
  const [customYear, setCustomYear] = useState(() => nextDayDate.getFullYear())
  const [customMonth, setCustomMonth] = useState(() => nextDayDate.getMonth() + 1)
  const [customDay, setCustomDay] = useState(() => nextDayDate.getDate())
  const [customDateBlocked, setCustomDateBlocked] = useState(false)

  const maxCustomDay = new Date(customYear, customMonth, 0).getDate()
  const safeCustomDay = Math.min(customDay, maxCustomDay)
  const customDateIso = `${customYear}-${String(customMonth).padStart(2, '0')}-${String(safeCustomDay).padStart(2, '0')}`
  const customYearOptions = Array.from({ length: 11 }, (_, idx) => realToday.getFullYear() - 3 + idx)
  if (!customYearOptions.includes(customYear)) {
    customYearOptions.push(customYear)
    customYearOptions.sort((a, b) => a - b)
  }

  const isDisabledTarget = (targetScope: Scope, targetKey: string) => {
    if (!isForwarded) {
      return entry.scope === targetScope && entry.scope_key === targetKey
    }
    return !!activeForward && activeForward.scope === targetScope && activeForward.scope_key === targetKey
  }

  const targetTag = (targetScope: Scope, targetKey: string) => {
    if (activeForward && activeForward.scope === targetScope && activeForward.scope_key === targetKey) {
      return 'Current'
    }
    if (entry.scope === targetScope && entry.scope_key === targetKey) {
      return isForwarded ? 'Origin' : 'Current'
    }
    if (targetScope === 'day' && targetKey === todayKey) return 'Today'
    return ''
  }

  const stepMonth = (delta: number, source: 'month' | 'year') => {
    if (source === 'month') {
      setMonthCursor(current => {
        const next = new Date(current.year, current.month + delta, 1, 12)
        return { year: next.getFullYear(), month: next.getMonth() }
      })
    } else if (yearMonthDrill !== null) {
      const next = new Date(yearCursor, yearMonthDrill + delta, 1, 12)
      setYearCursor(next.getFullYear())
      setYearMonthDrill(next.getMonth())
    }
  }

  const renderDayList = (days: Date[], compact = false) => (
    <div className={compact ? 'migrate-list migrate-day-list' : 'migrate-list'}>
      {days.map(day => {
        const key = dateKey(day)
        const disabled = isDisabledTarget('day', key)
        const tag = targetTag('day', key)
        const weekday = day.toLocaleDateString('en-US', { weekday: 'short' })
        const label = compact
          ? day.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
          : day.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
        return (
          <button
            type="button"
            key={key}
            className={`migrate-item${key === todayKey && !disabled ? ' is-today' : ''}${disabled ? ' is-current' : ''}`}
            disabled={disabled}
            data-target-scope="day"
            data-target-key={key}
            onClick={() => handleSelect('day', key)}
          >
            {compact ? (
              <>
                <span className="migrate-day-num">{day.getDate()}</span>
                <span className="migrate-day-wk">{weekday}</span>
              </>
            ) : (
              <>
                <span className="migrate-day-wk">{weekday}</span>
                <span className="migrate-day-label">{label}</span>
              </>
            )}
            {tag && <small className="migrate-tag">{tag}</small>}
          </button>
        )
      })}
    </div>
  )

  const currentWeekDays = weekDays(weekCursor)
  const currentWeekKey = weekKey(weekCursor)
  const weekRange = `${currentWeekDays[0].toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} – ${currentWeekDays[6].toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}`

  const activeMonthYear = tab === 'year' && yearMonthDrill !== null ? yearCursor : monthCursor.year
  const activeMonthIndex = tab === 'year' && yearMonthDrill !== null ? yearMonthDrill : monthCursor.month
  const activeMonthDate = new Date(activeMonthYear, activeMonthIndex, 1, 12)
  const activeMonthKey = keyFor('month', activeMonthDate)
  const activeMonthTitle = activeMonthDate.toLocaleDateString('en-US', { month: 'long', year: 'numeric' })

  return (
    <BottomDrawer ref={drawerRef} className="migrate-modal" hideCloseButton srCloseButton onClose={onClose}>
        <div className="drawer-head">
          <div>
            <p className="eyebrow">{entry.title}</p>
            <h2 className="drawer-title-sm">Move forward</h2>
          </div>
        </div>

        <div className="migrate-quick">
          <button
            type="button"
            className="migrate-quick-btn"
            disabled={isDisabledTarget('day', todayKey)}
            data-target-scope="day"
            data-target-key={todayKey}
            onClick={() => handleSelect('day', todayKey)}
          >
            <span>Today</span>
            <small>{formatScopeTarget('day', todayKey, baseDate.getFullYear())}</small>
          </button>
          <button
            type="button"
            className="migrate-quick-btn"
            disabled={isDisabledTarget('day', nextDayKey)}
            data-target-scope="day"
            data-target-key={nextDayKey}
            onClick={() => handleSelect('day', nextDayKey)}
          >
            <span>Next day</span>
            <small>{formatScopeTarget('day', nextDayKey, realToday.getFullYear())}</small>
          </button>
        </div>

        <div className="migrate-picker">
          <div className="migrate-tabs" role="tablist" aria-label="Time scale">
            {(['week', 'month', 'year'] as const).map(item => (
              <button
                type="button"
                role="tab"
                aria-selected={tab === item}
                key={item}
                className={tab === item ? 'active' : ''}
                onClick={() => {
                  setTab(item)
                  setYearMonthDrill(null)
                }}
              >
                {item[0].toUpperCase() + item.slice(1)}
              </button>
            ))}
          </div>

          <div className="migrate-panel">
            {tab === 'week' && (
              <>
                <div className="migrate-panel-head">
                  <button
                    type="button"
                    className="migrate-nav-btn"
                    aria-label="Previous week"
                    onClick={() => setWeekCursor(current => addDays(current, -7))}
                  >
                    <ChevronLeft />
                  </button>
                  <div className="migrate-period-title">
                    <strong>{currentWeekKey}</strong>
                    <span>{weekRange}</span>
                  </div>
                  <button
                    type="button"
                    className="migrate-nav-btn"
                    aria-label="Next week"
                    onClick={() => setWeekCursor(current => addDays(current, 7))}
                  >
                    <ChevronRight />
                  </button>
                </div>
                <button
                  type="button"
                  className="migrate-pool-btn"
                  disabled={isDisabledTarget('week', currentWeekKey)}
                  data-target-scope="week"
                  data-target-key={currentWeekKey}
                  onClick={() => handleSelect('week', currentWeekKey)}
                >
                  <span>ALL WEEK</span>
                  <small>{targetTag('week', currentWeekKey) || currentWeekKey.slice(5)}</small>
                </button>
                {renderDayList(currentWeekDays)}
              </>
            )}

            {tab === 'month' && (
              <>
                <div className="migrate-panel-head">
                  <button
                    type="button"
                    className="migrate-nav-btn"
                    aria-label="Previous month"
                    onClick={() => stepMonth(-1, 'month')}
                  >
                    <ChevronLeft />
                  </button>
                  <div className="migrate-period-title">
                    <strong>{activeMonthTitle}</strong>
                  </div>
                  <button
                    type="button"
                    className="migrate-nav-btn"
                    aria-label="Next month"
                    onClick={() => stepMonth(1, 'month')}
                  >
                    <ChevronRight />
                  </button>
                </div>
                <button
                  type="button"
                  className="migrate-pool-btn"
                  disabled={isDisabledTarget('month', activeMonthKey)}
                  data-target-scope="month"
                  data-target-key={activeMonthKey}
                  onClick={() => handleSelect('month', activeMonthKey)}
                >
                  <span>ALL MONTH</span>
                  <small>{targetTag('month', activeMonthKey) || activeMonthKey}</small>
                </button>
                {renderDayList(daysInMonth(monthCursor.year, monthCursor.month), true)}
              </>
            )}

            {tab === 'year' && yearMonthDrill === null && (
              <>
                <div className="migrate-panel-head">
                  <button
                    type="button"
                    className="migrate-nav-btn"
                    aria-label="Previous year"
                    onClick={() => setYearCursor(year => year - 1)}
                  >
                    <ChevronLeft />
                  </button>
                  <div className="migrate-period-title">
                    <strong>{yearCursor}</strong>
                  </div>
                  <button
                    type="button"
                    className="migrate-nav-btn"
                    aria-label="Next year"
                    onClick={() => setYearCursor(year => year + 1)}
                  >
                    <ChevronRight />
                  </button>
                </div>
                <button
                  type="button"
                  className="migrate-pool-btn"
                  disabled={isDisabledTarget('year', String(yearCursor))}
                  data-target-scope="year"
                  data-target-key={String(yearCursor)}
                  onClick={() => handleSelect('year', String(yearCursor))}
                >
                  <span>ALL YEAR</span>
                  <small>{targetTag('year', String(yearCursor)) || String(yearCursor)}</small>
                </button>
                <div className="migrate-list migrate-year-months">
                  {Array.from({ length: 12 }, (_, monthIndex) => {
                    const mKey = `${yearCursor}-${String(monthIndex + 1).padStart(2, '0')}`
                    const mName = new Date(yearCursor, monthIndex, 1, 12).toLocaleDateString('en-US', { month: 'long' })
                    const disabled = isDisabledTarget('month', mKey)
                    const tag = targetTag('month', mKey)
                    return (
                      <div className="migrate-year-month-row" key={mKey}>
                        <button
                          type="button"
                          className={`migrate-month-select${disabled ? ' is-current' : ''}`}
                          disabled={disabled}
                          data-target-scope="month"
                          data-target-key={mKey}
                          onClick={() => handleSelect('month', mKey)}
                        >
                          <span>{mName}</span>
                          <small>{tag || 'ALL MONTH'}</small>
                        </button>
                        <button
                          type="button"
                          className="migrate-month-drill"
                          aria-label={`Choose day in ${mName} ${yearCursor}`}
                          onClick={() => setYearMonthDrill(monthIndex)}
                        >
                          <span>Days</span>
                          <ChevronRight size={15} />
                        </button>
                      </div>
                    )
                  })}
                </div>
              </>
            )}

            {tab === 'year' && yearMonthDrill !== null && (
              <>
                <div className="migrate-drill-bar">
                  <button
                    type="button"
                    className="migrate-back-btn"
                    onClick={() => setYearMonthDrill(null)}
                  >
                    <ChevronLeft size={15} />
                    <span>Back to {yearCursor}</span>
                  </button>
                </div>
                <div className="migrate-panel-head">
                  <button
                    type="button"
                    className="migrate-nav-btn"
                    aria-label="Previous month"
                    onClick={() => stepMonth(-1, 'year')}
                  >
                    <ChevronLeft />
                  </button>
                  <div className="migrate-period-title">
                    <strong>{activeMonthTitle}</strong>
                  </div>
                  <button
                    type="button"
                    className="migrate-nav-btn"
                    aria-label="Next month"
                    onClick={() => stepMonth(1, 'year')}
                  >
                    <ChevronRight />
                  </button>
                </div>
                <button
                  type="button"
                  className="migrate-pool-btn"
                  disabled={isDisabledTarget('month', activeMonthKey)}
                  data-target-scope="month"
                  data-target-key={activeMonthKey}
                  onClick={() => handleSelect('month', activeMonthKey)}
                >
                  <span>ALL MONTH</span>
                  <small>{targetTag('month', activeMonthKey) || activeMonthKey}</small>
                </button>
                {renderDayList(daysInMonth(yearCursor, yearMonthDrill), true)}
              </>
            )}
          </div>
        </div>

        <div className="migrate-custom-date">
          <span className="migrate-custom-label">Choose date</span>
          <div className="migrate-date-row">
            <select
              className="migrate-date-select"
              aria-label="Month"
              value={customMonth}
              onChange={event => {
                setCustomMonth(Number(event.target.value))
                setCustomDateBlocked(false)
              }}
            >
              {SHORT_MONTHS.map((label, idx) => (
                <option key={label} value={idx + 1}>{label}</option>
              ))}
            </select>
            <select
              className="migrate-date-select is-day"
              aria-label="Day"
              value={safeCustomDay}
              onChange={event => {
                setCustomDay(Number(event.target.value))
                setCustomDateBlocked(false)
              }}
            >
              {Array.from({ length: maxCustomDay }, (_, idx) => idx + 1).map(dayNum => (
                <option key={dayNum} value={dayNum}>{String(dayNum).padStart(2, '0')}</option>
              ))}
            </select>
            <select
              className="migrate-date-select is-year"
              aria-label="Year"
              value={customYear}
              onChange={event => {
                setCustomYear(Number(event.target.value))
                setCustomDateBlocked(false)
              }}
            >
              {customYearOptions.map(yr => (
                <option key={yr} value={yr}>{yr}</option>
              ))}
            </select>
            <button
              type="button"
              className="migrate-date-apply"
              onClick={() => {
                if (isDisabledTarget('day', customDateIso)) {
                  setCustomDateBlocked(true)
                  return
                }
                setCustomDateBlocked(false)
                handleSelect('day', customDateIso)
              }}
            >
              Move
            </button>
          </div>
          {customDateBlocked && (
            <small className="migrate-custom-hint" role="status">
              Already on this date. Choose a different date.
            </small>
          )}
        </div>
    </BottomDrawer>
  )
})

export function ReassignConfirmModal({
  entry,
  targetScope,
  targetKey,
  busy,
  closing = false,
  onCancel,
  onConfirm,
}: {
  entry: Entry
  targetScope: Scope
  targetKey: string
  busy: boolean
  closing?: boolean
  onCancel: () => void
  onConfirm: () => void
}) {
  const forwarded = entry.forwarded_to
  const nextLabel = formatScopeLong(targetScope, targetKey)
  const currentLabel = forwarded ? formatScopeLong(forwarded.scope, forwarded.scope_key) : null

  const isCompleted = forwarded?.status === 'completed'
  const isCancelled = forwarded?.status === 'cancelled'
  const isDeleted = forwarded?.status === 'deleted'
  const isOpen = forwarded?.status === 'open'
  const isReturnToOrigin = targetScope === entry.scope && targetKey === entry.scope_key

  const heading = isReturnToOrigin
    ? (isOpen ? 'Move back to original date?' : 'Restore original task?')
    : (isOpen ? 'Move to a new date?' : 'Schedule as a new task?')
  const description = isReturnToOrigin
    ? (isOpen && currentLabel
      ? `“${entry.title}” is currently moved to ${currentLabel}. Move it back to ${nextLabel} and undo the forward?`
      : isCompleted && currentLabel
        ? `“${entry.title}” was already completed on ${currentLabel}. Confirm to reopen it on ${nextLabel}.`
        : isCancelled && currentLabel
          ? `“${entry.title}” was cancelled on ${currentLabel}. Confirm to reopen it on ${nextLabel}.`
          : isDeleted && currentLabel
            ? `The forwarded copy of “${entry.title}” on ${currentLabel} was deleted. Confirm to restore it as an open task on ${nextLabel}.`
            : `The previous copy of “${entry.title}” is no longer active. Confirm to restore it as an open task on ${nextLabel}.`)
    : (isOpen && currentLabel
      ? `“${entry.title}” is currently moved to ${currentLabel}. Move it to ${nextLabel} instead?`
      : isCompleted && currentLabel
        ? `“${entry.title}” was already completed on ${currentLabel}. Confirm to schedule it as a new open task on ${nextLabel}.`
        : isCancelled && currentLabel
          ? `“${entry.title}” was cancelled on ${currentLabel}. Confirm to schedule it as a new open task on ${nextLabel}.`
          : isDeleted && currentLabel
            ? `The forwarded copy of “${entry.title}” on ${currentLabel} was deleted. Confirm to schedule it as a new open task on ${nextLabel}.`
            : `The previous copy of “${entry.title}” is no longer active. Confirm to schedule it as a new open task on ${nextLabel}.`)

  return (
    <div
      className={`overlay modal-overlay confirm-overlay${closing ? ' is-closing' : ''}`}
      data-confirm-state={closing ? 'closing' : 'open'}
      onClick={busy || closing ? undefined : onCancel}
    >
      <div className="modal confirm-modal reassign-modal" onClick={event => event.stopPropagation()}>
        <button type="button" className="modal-close" disabled={busy || closing} onClick={onCancel} aria-label="Close">
          <X />
        </button>
        <p className="eyebrow">Move forward</p>
        <h2>{heading}</h2>
        <p className="muted reassign-copy">{description}</p>
        <div className="reassign-actions">
          <button type="button" className="outlined" disabled={busy || closing} onClick={onCancel}>
            Cancel
          </button>
          <button type="button" className="primary" disabled={busy || closing} onClick={onConfirm}>
            {busy ? 'Moving…' : 'Confirm'}
          </button>
        </div>
      </div>
    </div>
  )
}

export function DeleteCascadeModal({
  entry,
  busy,
  onCancel,
  onConfirm,
}: {
  entry: Entry
  busy: boolean
  onCancel: () => void
  onConfirm: () => void
}) {
  const targetLabel = entry.forwarded_to
    ? formatScopeLong(entry.forwarded_to.scope, entry.forwarded_to.scope_key)
    : 'the target date'
  return (
    <div className="overlay modal-overlay confirm-overlay" onClick={busy ? undefined : onCancel}>
      <div className="modal confirm-modal delete-cascade-modal" onClick={event => event.stopPropagation()}>
        <button type="button" className="modal-close" disabled={busy} onClick={onCancel} aria-label="Close">
          <X />
        </button>
        <p className="eyebrow">Move forward</p>
        <h2>Delete linked task too?</h2>
        <p className="muted reassign-copy">
          Deleting “{entry.title}” will also delete the task on {targetLabel}.
        </p>
        <div className="reassign-actions">
          <button type="button" className="outlined" disabled={busy} onClick={onCancel}>
            Cancel
          </button>
          <button type="button" className="danger-confirm" disabled={busy} onClick={onConfirm}>
            {busy ? 'Deleting…' : 'Delete both'}
          </button>
        </div>
      </div>
    </div>
  )
}
