import { getWeekdayLabels } from './habits/constants'
import { addDays, dateKey, formatMonthHeading, weekDays } from './lib/date'
import { useI18n } from './lib/i18n'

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
