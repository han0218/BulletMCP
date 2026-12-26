import { Minus, Plus } from 'lucide-react'
import { useEffect, useEffectEvent, useRef, useState } from 'react'
import type { Habit } from '../lib/types'
import {
  DEFAULT_HABIT_COLOR,
  DEFAULT_HABIT_ICON,
  HABIT_ICONS,
  HabitIcon,
  MINERAL_PALETTE,
  WEEKDAY_LABELS,
  formatRepeatSummary,
  resolveMineralColor,
} from './constants'
import { parseRepeatDays } from './metrics'

export interface HabitFormPayload {
  name: string
  color: string
  icon: string
  daily_goal: number
  repeat_days: number[]
  archived?: 0 | 1
}

export interface HabitEditorModalProps {
  habit: Habit | null
  onClose: () => void
  onSubmit: (value: HabitFormPayload | null) => Promise<void>
}

const handledModalEsc = new WeakSet<Event>()
const COLLAPSED_ICON_COUNT = 5

export function HabitEditorModal({
  habit,
  onClose,
  onSubmit,
}: HabitEditorModalProps) {
  const initialIcon = habit?.icon ?? DEFAULT_HABIT_ICON
  const initialIconIndex = HABIT_ICONS.findIndex(item => item.id === initialIcon)
  const [name, setName] = useState(habit?.name ?? '')
  const [color, setColor] = useState(() =>
    habit ? resolveMineralColor(habit.color) : DEFAULT_HABIT_COLOR,
  )
  const [icon, setIcon] = useState(initialIcon)
  const [iconsExpanded, setIconsExpanded] = useState(
    initialIconIndex >= COLLAPSED_ICON_COUNT,
  )
  const [goal, setGoal] = useState(habit?.daily_goal ?? 1)
  const [days, setDays] = useState<number[]>(() =>
    habit ? parseRepeatDays(habit.repeat_days) : [1, 2, 3, 4, 5, 6, 7],
  )
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const closeRef = useRef<HTMLButtonElement>(null)
  const nameInputRef = useRef<HTMLInputElement>(null)

  const handleSafeClose = useEffectEvent(() => {
    if (busy) return
    setError('')
    if (confirmingDelete) setConfirmingDelete(false)
    else onClose()
  })

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || handledModalEsc.has(event)) return
      const topClose = Array.from(document.querySelectorAll<HTMLButtonElement>('.modal-close, [data-modal-close]')).at(-1)
      if (!closeRef.current || topClose !== closeRef.current) return
      handledModalEsc.add(event)
      event.preventDefault()
      handleSafeClose()
    }
    document.addEventListener('keydown', onKeyDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [])

  const runSubmit = async (payload: HabitFormPayload | null) => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await onSubmit(payload)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Save failed. Please try again.')
    } finally {
      setBusy(false)
    }
  }

  const canSave = !busy && name.trim().length > 0 && days.length > 0

  const handleSave = () => {
    if (!canSave) return
    void runSubmit({
      name: name.trim(),
      color,
      icon,
      daily_goal: Math.max(1, Math.min(10000, goal)),
      repeat_days: days,
    })
  }

  const handleTogglePause = () => {
    if (!habit || busy || !name.trim() || days.length === 0) return
    void runSubmit({
      name: name.trim(),
      color,
      icon,
      daily_goal: Math.max(1, Math.min(10000, goal)),
      repeat_days: days,
      archived: habit.archived ? 0 : 1,
    })
  }

  const toggleDay = (weekday: number) => {
    setDays(prev =>
      prev.includes(weekday)
        ? prev.filter(d => d !== weekday)
        : [...prev, weekday].sort((a, b) => a - b),
    )
  }

  const visibleIcons = iconsExpanded
    ? HABIT_ICONS
    : HABIT_ICONS.slice(0, COLLAPSED_ICON_COUNT)

  if (habit && confirmingDelete) {
    return (
      <div className="overlay hm-overlay" onClick={handleSafeClose}>
        <div
          className="hm-sheet hm-confirm"
          role="dialog"
          aria-modal="true"
          aria-labelledby="hm-delete-title"
          onClick={event => event.stopPropagation()}
        >
          <div className="hm-header">
            <button
              ref={closeRef}
              type="button"
              className="hm-header-btn"
              data-modal-close
              disabled={busy}
              onClick={handleSafeClose}
            >
              Cancel
            </button>
            <h2 id="hm-delete-title" className="hm-header-title">Delete habit</h2>
            <span className="hm-header-spacer" aria-hidden="true" />
          </div>
          <div className="hm-confirm-body">
            <p>"{habit.name}" and all check-in logs will be permanently deleted.</p>
            {error && <p className="hm-error" role="alert">{error}</p>}
            <div className="hm-confirm-actions">
              <button
                type="button"
                className="hm-confirm-cancel"
                disabled={busy}
                onClick={handleSafeClose}
              >
                Keep
              </button>
              <button
                type="button"
                className="hm-confirm-danger"
                disabled={busy}
                onClick={() => void runSubmit(null)}
              >
                {busy ? 'Deleting…' : 'Delete'}
              </button>
            </div>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="overlay hm-overlay" onClick={handleSafeClose}>
      <div
        className="hm-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="hm-modal-title"
        style={{ '--pick-color': color } as React.CSSProperties}
        onClick={event => event.stopPropagation()}
      >
        <div className="hm-header">
          <button
            ref={closeRef}
            type="button"
            className="hm-header-btn"
            data-modal-close
            disabled={busy}
            onClick={handleSafeClose}
          >
            Cancel
          </button>
          <h2 id="hm-modal-title" className="hm-header-title">
            {habit ? 'Edit habit' : 'New habit'}
          </h2>
          <button
            type="button"
            className="hm-header-save"
            style={{ color }}
            disabled={!canSave}
            onClick={handleSave}
          >
            {busy ? 'Saving…' : 'Save'}
          </button>
        </div>

        <form
          className="hm-body"
          onSubmit={event => {
            event.preventDefault()
            handleSave()
          }}
        >
          <div className="hm-identity-row">
            <div className="hm-preview-badge" aria-hidden="true">
              <HabitIcon name={icon} size={19} color={color} strokeWidth={1.6} />
            </div>
            <input
              ref={nameInputRef}
              type="text"
              className="hm-name-input"
              value={name}
              onChange={event => setName(event.target.value)}
              placeholder="Habit name"
              aria-label="Habit name"
              maxLength={200}
              required
            />
          </div>

          <div className="hm-section">
            <div className="hm-section-head">
              <span className="hm-label">Color</span>
            </div>
            <div className="hm-swatches" role="radiogroup" aria-label="Color">
              {MINERAL_PALETTE.map(item => {
                const active = color.toLowerCase() === item.hex.toLowerCase()
                return (
                  <button
                    key={item.hex}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    aria-label={item.name}
                    className={`hm-swatch${active ? ' is-active' : ''}`}
                    style={{ '--swatch-hex': item.hex } as React.CSSProperties}
                    onClick={() => setColor(item.hex)}
                  >
                    <span className="hm-swatch-dot" />
                  </button>
                )
              })}
            </div>
          </div>

          <div className="hm-section">
            <div className="hm-section-head">
              <span className="hm-label">Icon</span>
              <button
                type="button"
                className="hm-expand-btn"
                onClick={() => setIconsExpanded(prev => !prev)}
                aria-expanded={iconsExpanded}
              >
                {iconsExpanded ? 'Less ▴' : 'More ▾'}
              </button>
            </div>
            <div className="hm-icon-grid" role="radiogroup" aria-label="Icon">
              {visibleIcons.map(item => {
                const active = icon === item.id
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    aria-label={item.label}
                    className={`hm-icon-cell${active ? ' is-active' : ''}`}
                    onClick={() => setIcon(item.id)}
                  >
                    <HabitIcon
                      name={item.id}
                      size={17}
                      color={active ? color : '#969086'}
                      strokeWidth={1.6}
                    />
                  </button>
                )
              })}
            </div>
          </div>

          <div className="hm-divider-row">
            <span className="hm-row-label">Daily goal</span>
            <div className="hm-goal-stepper">
              <button
                type="button"
                className="hm-round-btn"
                disabled={goal <= 1}
                onClick={() => setGoal(prev => Math.max(1, prev - 1))}
                aria-label="Decrease daily goal"
              >
                <Minus size={14} strokeWidth={1.6} />
              </button>
              <span className="hm-goal-value">{goal}×</span>
              <button
                type="button"
                className="hm-round-btn"
                disabled={goal >= 10000}
                onClick={() => setGoal(prev => Math.min(10000, prev + 1))}
                aria-label="Increase daily goal"
              >
                <Plus size={14} strokeWidth={1.6} />
              </button>
            </div>
          </div>

          <div className="hm-repeat-section">
            <div className="hm-section-head">
              <span className="hm-row-label">Repeat</span>
              <span className="hm-repeat-summary">{formatRepeatSummary(days)}</span>
            </div>
            <div className="hm-weekdays" role="group" aria-label="Repeat days">
              {WEEKDAY_LABELS.map((label, idx) => {
                const weekday = idx + 1
                const active = days.includes(weekday)
                return (
                  <button
                    key={weekday}
                    type="button"
                    className={`hm-wk-btn${active ? ' is-active' : ''}`}
                    aria-pressed={active}
                    onClick={() => toggleDay(weekday)}
                  >
                    {label}
                  </button>
                )
              })}
            </div>
          </div>

          {error && <p className="hm-error" role="alert">{error}</p>}

          {habit && (
            <div className="hm-danger-row">
              <button
                type="button"
                className="hm-pause-btn"
                disabled={busy || !name.trim() || days.length === 0}
                onClick={handleTogglePause}
              >
                {habit.archived ? 'Resume habit' : 'Pause habit'}
              </button>
              <button
                type="button"
                className="hm-delete-btn"
                disabled={busy}
                onClick={() => {
                  setError('')
                  setConfirmingDelete(true)
                }}
              >
                Delete habit
              </button>
            </div>
          )}
        </form>
      </div>
    </div>
  )
}
