import { Circle, Minus, Square, SquareCheck, X } from 'lucide-react'
import { getWeekdayLabels, HABIT_ICONS, HabitIcon, resolveMineralColor } from './habits/constants'
import { addDays, dateKey, formatMonthHeading, weekDays } from './lib/date'
import { useI18n } from './lib/i18n'
import type { Entry, Habit } from './lib/types'

const KNOWN_HABIT_ICONS = new Set(HABIT_ICONS.map(item => item.id))
const RING_RADIUS = 16
const RING_CIRCUMFERENCE = Number((2 * Math.PI * RING_RADIUS).toFixed(3))

// High-contrast OLED-legible luminous arc colors mapped from the mineral palette
const LUMINOUS_RING_COLORS: Record<string, string> = {
  '#c9a86a': '#D8C39E', // Warm Gold
  '#749982': '#84B898', // Luminous Sage
  '#b5705c': '#D98C76', // Luminous Terracotta
  '#6d839e': '#79A7D3', // Hydrate Bright Blue
  '#937b96': '#B898BD', // Luminous Plum
  '#cbbda6': '#E2D5BE', // Warm Parchment
}

export function resolveRingColor(hex: string | undefined | null): string {
  const mineral = resolveMineralColor(hex).toLowerCase()
  return LUMINOUS_RING_COLORS[mineral] ?? '#D8C39E'
}

export function Mark({ entry }: { entry: Pick<Entry, 'type' | 'status' | 'forwarded_to'> }) {
  const isForwarded = entry.status === 'migrated' || entry.status === 'scheduled'
  if (isForwarded && entry.forwarded_to?.status === 'deleted') {
    return <X size={16} className="mark-deleted" />
  }
  const Icon =
    entry.type === 'note'
      ? Minus
      : entry.type === 'event'
        ? Circle
        : entry.status === 'completed' || (isForwarded && entry.forwarded_to?.status === 'completed')
          ? SquareCheck
          : Square
  return <Icon size={entry.type === 'event' ? 15 : 19} />
}

export function Ring({ habit }: { habit: Habit; dayKey?: string }) {
  const progress = Math.min(
    1,
    Math.max(0, (habit.count ?? 0) / Math.max(1, habit.daily_goal)),
  )
  const isComplete = progress >= 1
  const color = resolveRingColor(habit.color)
  const iconId = habit.icon.trim().toLowerCase()

  const dashOffset = Number((RING_CIRCUMFERENCE * (1 - progress)).toFixed(3))
  const iconContent = KNOWN_HABIT_ICONS.has(iconId)
    ? <HabitIcon name={iconId} size={14} color="currentColor" strokeWidth={1.7} />
    : habit.icon

  return (
    <span
      className={`ring${isComplete ? ' is-complete' : ''}`}
      style={{ color }}
      data-complete={isComplete ? 'true' : 'false'}
      data-progress={progress}
    >
      <svg className="ring-svg" viewBox="0 0 36 36" aria-hidden="true">
        <circle className="ring-track" cx="18" cy="18" r={RING_RADIUS} />
        <circle
          className={`ring-progress${progress === 0 ? ' is-empty' : ''}`}
          cx="18"
          cy="18"
          r={RING_RADIUS}
          strokeDasharray={RING_CIRCUMFERENCE}
          strokeDashoffset={dashOffset}
          style={{ opacity: progress === 0 ? 0 : 1 }}
          transform="rotate(-90 18 18)"
        />
      </svg>
      <span className={`ring-icon${isComplete ? ' is-complete' : ''}`} aria-hidden="true">
        {iconContent}
      </span>
    </span>
  )
}

export function MiniCalendar({
  date,
  today,
  select,
}: {
  date: Date
  today: string
  select: (date: Date) => void
}) {
  const { locale } = useI18n()
  const first = new Date(date.getFullYear(), date.getMonth(), 1, 12)
  const start = weekDays(first)[0]
  const days = new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate()
  const size = Math.ceil((days + ((first.getDay() + 6) % 7)) / 7) * 7
  return (
    <section className="mini">
      <h3>
        {formatMonthHeading(date, locale)}
      </h3>
      {getWeekdayLabels(locale).map((d, i) => (
        <small key={i}>{d}</small>
      ))}
      {Array.from({ length: size }, (_, i) => {
        const day = addDays(start, i),
          key = dateKey(day)
        return (
          <button
            key={key}
            aria-label={key}
            aria-pressed={key === dateKey(date)}
            aria-current={today === key ? 'date' : undefined}
            className={day.getMonth() === date.getMonth() ? '' : 'outside'}
            onClick={() => select(day)}
          >
            {day.getDate()}
          </button>
        )
      })}
    </section>
  )
}
