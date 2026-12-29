import { Minus, Plus } from 'lucide-react'
import { useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import { BottomDrawer, type BottomDrawerHandle } from '../BottomDrawer'
import { useI18n } from '../lib/i18n'
import type { Habit } from '../lib/types'
import {
  DEFAULT_HABIT_COLOR,
  DEFAULT_HABIT_ICON,
  HABIT_ICONS,
  HabitIcon,
  MINERAL_PALETTE,
  getWeekdayLabels,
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

const COLLAPSED_ICON_COUNT = 5

export function HabitEditorModal({
  habit,
  onClose,
  onSubmit,
}: HabitEditorModalProps) {
  const { locale, t } = useI18n()
  const weekdayLabels = getWeekdayLabels(locale)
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

  const drawerRef = useRef<BottomDrawerHandle>(null)
  const nameInputRef = useRef<HTMLInputElement>(null)

  const handleBeforeClose = () => {
    if (busy) return false
    setError('')
    if (confirmingDelete) {
      setConfirmingDelete(false)
      return false
    }
    return true
  }

  const handleCancelClick = () => {
    if (busy) return
    setError('')
    if (confirmingDelete) {
      setConfirmingDelete(false)
      return
    }
    drawerRef.current?.requestClose()
  }

  const runSubmit = async (payload: HabitFormPayload | null) => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await onSubmit(payload)
    } catch (err) {
      setError(err instanceof Error ? err.message : t.habitEditorSaveFailed)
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
      <BottomDrawer
        ref={drawerRef}
        onClose={onClose}
        onBeforeClose={handleBeforeClose}
        className="hm-sheet hm-drawer hm-confirm"
        hideCloseButton
        role="dialog"
        ariaModal
        ariaLabelledBy="hm-delete-title"
      >
        <div className="hm-header">
          <button
            type="button"
            className="hm-header-btn"
            data-modal-close
            disabled={busy}
            onClick={handleCancelClick}
          >
            {t.cancelButton}
          </button>
          <h2 id="hm-delete-title" className="hm-header-title">{t.habitEditorDeleteTitle}</h2>
          <span className="hm-header-spacer" aria-hidden="true" />
        </div>
        <div className="hm-confirm-body">
          <p>{t.habitEditorDeleteBody(habit.name)}</p>
          {error && <p className="hm-error" role="alert">{error}</p>}
          <div className="hm-confirm-actions">
            <button
              type="button"
              className="hm-confirm-cancel"
              disabled={busy}
              onClick={handleCancelClick}
            >
              {t.habitEditorKeep}
            </button>
            <button
              type="button"
              className="hm-confirm-danger"
              disabled={busy}
              onClick={() => void runSubmit(null)}
            >
              {busy ? t.habitEditorDeleting : t.habitEditorDelete}
            </button>
          </div>
        </div>
      </BottomDrawer>
    )
  }

  return (
    <BottomDrawer
      ref={drawerRef}
      onClose={onClose}
      onBeforeClose={handleBeforeClose}
      className="hm-sheet hm-drawer"
      style={{ '--pick-color': color } as CSSProperties}
      hideCloseButton
      role="dialog"
      ariaModal
      ariaLabelledBy="hm-modal-title"
    >
      <div className="hm-header">
        <button
          type="button"
          className="hm-header-btn"
          data-modal-close
          disabled={busy}
          onClick={handleCancelClick}
        >
          {t.cancelButton}
        </button>
        <h2 id="hm-modal-title" className="hm-header-title">
          {habit ? t.habitEditorEditTitle : t.habitEditorNewTitle}
        </h2>
        <button
          type="button"
          className="hm-header-save"
          style={{ color }}
          disabled={!canSave}
          onClick={handleSave}
        >
          {busy ? t.savingButton : t.saveButton}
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
              placeholder={t.habitEditorNamePlaceholder}
              aria-label={t.habitEditorNamePlaceholder}
              maxLength={200}
              required
            />
          </div>

          <div className="hm-section">
            <div className="hm-section-head">
              <span className="hm-label">{t.habitEditorColor}</span>
            </div>
            <div className="hm-swatches" role="radiogroup" aria-label={t.habitEditorColor}>
              {MINERAL_PALETTE.map(item => {
                const active = color.toLowerCase() === item.hex.toLowerCase()
                return (
                  <button
                    key={item.hex}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    aria-label={locale === 'zh-CN' ? item.zhName : item.name}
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
              <span className="hm-label">{t.habitEditorIcon}</span>
              <button
                type="button"
                className="hm-expand-btn"
                onClick={() => setIconsExpanded(prev => !prev)}
                aria-expanded={iconsExpanded}
              >
                {iconsExpanded ? t.habitEditorLess : t.habitEditorMore}
              </button>
            </div>
            <div className="hm-icon-grid" role="radiogroup" aria-label={t.habitEditorIcon}>
              {visibleIcons.map(item => {
                const active = icon === item.id
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    aria-label={locale === 'zh-CN' ? item.zhLabel : item.label}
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
            <span className="hm-row-label">{t.habitEditorDailyGoal}</span>
            <div className="hm-goal-stepper">
              <button
                type="button"
                className="hm-round-btn"
                disabled={goal <= 1}
                onClick={() => setGoal(prev => Math.max(1, prev - 1))}
                aria-label={t.habitEditorDecreaseGoalAria}
              >
                <Minus size={14} strokeWidth={1.6} />
              </button>
              <span className="hm-goal-value">{t.habitEditorGoalValue(goal)}</span>
              <button
                type="button"
                className="hm-round-btn"
                disabled={goal >= 10000}
                onClick={() => setGoal(prev => Math.min(10000, prev + 1))}
                aria-label={t.habitEditorIncreaseGoalAria}
              >
                <Plus size={14} strokeWidth={1.6} />
              </button>
            </div>
          </div>

          <div className="hm-repeat-section">
            <div className="hm-section-head">
              <span className="hm-row-label">{t.habitEditorRepeat}</span>
              <span className="hm-repeat-summary">{formatRepeatSummary(days, locale)}</span>
            </div>
            <div className="hm-weekdays" role="group" aria-label={t.habitEditorRepeatDaysAria}>
              {weekdayLabels.map((label, idx) => {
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
                {habit.archived ? t.habitEditorResume : t.habitEditorPause}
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
                {t.habitEditorDeleteTitle}
              </button>
            </div>
          )}
        </form>
    </BottomDrawer>
  )
}
