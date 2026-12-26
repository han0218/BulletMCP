import { Check, Circle, Minus, Square, SquareCheck, X } from 'lucide-react'
import { HABIT_ICONS, HabitIcon, resolveMineralColor } from './habits/constants'
import { addDays, dateKey, weekDays } from './lib/date'
import type { Entry, Habit } from './lib/types'

const KNOWN_HABIT_ICONS = new Set(HABIT_ICONS.map(item => item.id))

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

export function Ring({ habit }: { habit: Habit }) {
  const progress = Math.min(
    1,
    (habit.count ?? 0) / Math.max(1, habit.daily_goal),
  )
  const color = resolveMineralColor(habit.color)
  const iconId = habit.icon.trim().toLowerCase()
  return (
    <span className="ring" style={{ color }}>
      <svg viewBox="0 0 36 36" aria-hidden>
        <circle cx="18" cy="18" r="16" opacity=".26" />
        {progress > 0 && (
          <circle
            cx="18"
            cy="18"
            r="16"
            pathLength="1"
            strokeDasharray={progress + ' 1'}
            transform="rotate(-90 18 18)"
          />
        )}
      </svg>
      {progress === 1
        ? <Check />
        : iconId === 'check'
          ? null
          : KNOWN_HABIT_ICONS.has(iconId)
            ? <HabitIcon name={iconId} size={14} color="currentColor" strokeWidth={1.6} />
            : habit.icon}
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
  const first = new Date(date.getFullYear(), date.getMonth(), 1, 12)
  const start = weekDays(first)[0]
  const days = new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate()
  const size = Math.ceil((days + ((first.getDay() + 6) % 7)) / 7) * 7
  return (
    <section className="mini">
      <h3>
        {date.toLocaleDateString('en-US', { month: 'long', year: 'numeric' })}
      </h3>
      {'MTWTFSS'.split('').map((d, i) => (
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
