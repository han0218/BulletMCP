import { Plus } from 'lucide-react'
import type { CSSProperties, ReactNode, RefObject } from 'react'
import { DayFocusAnchor } from './DailyFocusPage'
import type { SetHabitCountOptions } from './habits/useHabitSync'
import { Ring, resolveRingColor } from './JournalUI'
import {
  dateKey,
  formatDaySubtitle,
  formatDayTitle,
  formatMonthHeading,
  formatMonthWeekdayChar,
  formatWeekDayRow,
  formatWeekHeading,
  formatYearMonthCard,
  formatYearMonthLong,
  keyFor,
  parseDate,
  weekDays,
} from './lib/date'
import { useI18n } from './lib/i18n'
import type { Entry, Habit, Scope } from './lib/types'
import { MiniCalendar } from './MiniCalendar'

export type RenderEntryRows = (
  list: Entry[],
  listScope: Scope,
  listKey: string,
  extra?: {
    archiveMode?: 'bar' | 'month-inline'
    monthArchivedExpanded?: boolean
    onToggleMonthArchived?: () => void
  },
) => ReactNode

export function TimelineMasthead({
  scope,
  date,
  todayKey,
  onJumpToday,
}: {
  scope: Scope
  date: Date
  todayKey: string
  onJumpToday: () => void
}) {
  const { locale, t } = useI18n()
  const heading = scope === 'day'
    ? formatDayTitle(date, locale)
    : scope === 'week'
      ? formatWeekHeading(date, locale)
      : scope === 'month'
        ? formatMonthHeading(date, locale)
        : date.getFullYear()
  const subtitle = scope === 'day'
    ? formatDaySubtitle(date, locale)
    : scope === 'week'
      ? t.weekSubtitle
      : scope === 'month'
        ? t.monthSubtitle
        : t.yearSubtitle

  return (
    <section className="date-nav">
      <div className="date-nav-row">
        <h1>{heading}</h1>
        {dateKey(date) !== todayKey && (
          <button type="button" className="today-button" onClick={onJumpToday}>
            {t.todayButton}
          </button>
        )}
      </div>
      <p className="masthead-subtitle">{subtitle}</p>
      <div className="masthead-rule" aria-hidden="true" />
    </section>
  )
}

function DayHabitsStrip({
  dayKey,
  todayKey,
  habits,
  tappedHabitId,
  getDisplayHabit,
  onTapHabit,
  onCheckHabit,
}: {
  dayKey: string
  todayKey: string
  habits: Habit[]
  tappedHabitId: string | null
  getDisplayHabit: (habit: Habit, dayKey: string) => Habit
  onTapHabit: (habitId: string) => void
  onCheckHabit: (habit: Habit, day: string, options?: SetHabitCountOptions) => void
}) {
  return (
    <section className="habits-strip">
      <div className="section-label">Habits</div>
      <div className="habit-pills">
        {habits.map(habit => {
          const displayHabit = getDisplayHabit(habit, dayKey)
          const pillComplete = (displayHabit.count ?? 0) >= Math.max(1, displayHabit.daily_goal)
          const pillClassName = [
            tappedHabitId === habit.id ? 'is-tapped' : '',
            pillComplete ? 'is-complete' : '',
          ].filter(Boolean).join(' ') || undefined
          return (
            <button
              key={habit.id}
              className={pillClassName}
              style={{ '--pill-color': resolveRingColor(displayHabit.color) } as CSSProperties}
              onClick={() => {
                onTapHabit(habit.id)
                onCheckHabit(displayHabit, dayKey, {
                  knownBaselineCount: habit.count ?? 0,
                  isTodayAction: dayKey === todayKey,
                })
              }}
            >
              <Ring habit={displayHabit} dayKey={dayKey} />
              <span>
                {displayHabit.name}
                <small>{displayHabit.count ?? 0} / {displayHabit.daily_goal}</small>
              </span>
            </button>
          )
        })}
      </div>
    </section>
  )
}

export function DayTimelineView({
  date,
  todayKey,
  habits,
  tappedHabitId,
  periodEntries,
  focusHasContent,
  focusAnchorConcealed,
  onSelectDate,
  getDisplayHabit,
  onTapHabit,
  onCheckHabit,
  onNewEntry,
  onOpenFocusPage,
  renderRows,
}: {
  date: Date
  todayKey: string
  habits: Habit[]
  tappedHabitId: string | null
  periodEntries: Entry[]
  focusHasContent: boolean
  focusAnchorConcealed: boolean
  onSelectDate: (next: Date) => void
  getDisplayHabit: (habit: Habit, dayKey: string) => Habit
  onTapHabit: (habitId: string) => void
  onCheckHabit: (habit: Habit, day: string, options?: SetHabitCountOptions) => void
  onNewEntry: () => void
  onOpenFocusPage: () => void
  renderRows: RenderEntryRows
}) {
  const { t } = useI18n()
  const dayKey = dateKey(date)

  // Fragment preserves direct children (.mini, .habits-strip, .day-entries) under .day-view > .view-stage
  // for desktop two-column CSS Grid (display: contents) and directional view-stage animations.
  return (
    <>
      <MiniCalendar date={date} today={todayKey} select={onSelectDate} />
      {habits.length > 0 && (
        <DayHabitsStrip
          dayKey={dayKey}
          todayKey={todayKey}
          habits={habits}
          tappedHabitId={tappedHabitId}
          getDisplayHabit={getDisplayHabit}
          onTapHabit={onTapHabit}
          onCheckHabit={onCheckHabit}
        />
      )}
      <section className="day-entries drop-zone" data-drop-scope="day" data-drop-key={dayKey}>
        <div className="log">
          <div className="section-label">Daily log</div>
          {renderRows(periodEntries, 'day', dayKey)}
          <button className="inline-add" onClick={onNewEntry}>
            <Plus />{t.newEntry}
          </button>
        </div>
        <DayFocusAnchor
          hasContent={focusHasContent}
          concealed={focusAnchorConcealed}
          onOpen={onOpenFocusPage}
        />
      </section>
    </>
  )
}

export function PeriodPoolSection({
  scope,
  date,
  periodEntries,
  hasDragPreview,
  renderRows,
}: {
  scope: Exclude<Scope, 'day'>
  date: Date
  periodEntries: Entry[]
  hasDragPreview: boolean
  renderRows: RenderEntryRows
}) {
  const periodKey = keyFor(scope, date)
  const visible = periodEntries.length > 0 || hasDragPreview
  return (
    <section
      className={`pool drop-zone${!visible ? ' is-collapsed' : ''}`}
      data-drop-scope={scope}
      data-drop-key={periodKey}
    >
      {visible && (
        <>
          <div className="section-label">ALL {scope.toUpperCase()}</div>
          {renderRows(periodEntries, scope, periodKey)}
        </>
      )}
    </section>
  )
}

export function WeekMonthTimelineView({
  scope,
  date,
  todayKey,
  entries,
  hasDragPreview,
  expandedMonthDays,
  onToggleMonthDayArchived,
  onDrillToDay,
  renderRows,
}: {
  scope: 'week' | 'month'
  date: Date
  todayKey: string
  entries: Entry[]
  hasDragPreview: boolean
  expandedMonthDays: ReadonlySet<string>
  onToggleMonthDayArchived: (dayKey: string) => void
  onDrillToDay: (day: Date) => void
  renderRows: RenderEntryRows
}) {
  const { locale, t } = useI18n()

  const days = scope === 'week'
    ? weekDays(date)
    : Array.from(
        { length: new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate() },
        (_, i) => new Date(date.getFullYear(), date.getMonth(), i + 1, 12),
      )

  return (
    <>
      {days.map((day, index) => {
        const key = dateKey(day)
        const label = formatWeekDayRow(day, locale)
        const isToday = key === todayKey
        const monthDay = scope === 'month' ? day : undefined
        const weekStart = monthDay?.getDay() === 1 && index > 0
        const groupItems = entries.filter(item => item.scope === 'day' && item.scope_key === key)
        const hasInlineArchived = groupItems.some(item => item.status !== 'open')

        return (
          <section
            key={key}
            data-drop-scope="day"
            data-drop-key={key}
            className={`date-group drop-zone${monthDay ? ' month-group' : ''}${weekStart ? ' week-start' : ''}${isToday ? ' is-today' : ''}${hasInlineArchived ? ' has-archived' : ''}`}
            onClick={event => {
              if (hasDragPreview || !hasInlineArchived) return
              if ((event.target as HTMLElement).closest('button, .entry-container, summary')) return
              onToggleMonthDayArchived(key)
            }}
          >
            <button
              className="group-label"
              onClick={() => onDrillToDay(day)}
              aria-current={isToday ? 'date' : undefined}
              aria-label={monthDay ? label : undefined}
            >
              {monthDay ? (
                <>
                  <span>{monthDay.getDate()}</span>
                  <span>{formatMonthWeekdayChar(monthDay.getDay(), locale)}</span>
                </>
              ) : (
                <>
                  <span className="week-day-label">{label}</span>
                  {isToday && <span className="week-today-tag">{t.weekTodayTag}</span>}
                </>
              )}
            </button>
            <div className="date-group-entries">
              {renderRows(groupItems, 'day', key, {
                archiveMode: 'month-inline',
                monthArchivedExpanded: expandedMonthDays.has(key),
                onToggleMonthArchived: () => onToggleMonthDayArchived(key),
              })}
            </div>
          </section>
        )
      })}
    </>
  )
}

export function YearIndexView({
  date,
  todayKey,
  entries,
  hasDragPreview,
  expandedYearMonth,
  onExpandYearMonth,
  yearDetailRef,
  onDrillToMonth,
  renderRows,
}: {
  date: Date
  todayKey: string
  entries: Entry[]
  hasDragPreview: boolean
  expandedYearMonth: string | null
  onExpandYearMonth: (monthKey: string) => void
  yearDetailRef: RefObject<HTMLElement | null>
  onDrillToMonth: (monthStart: Date) => void
  renderRows: RenderEntryRows
}) {
  const { locale, t } = useI18n()
  const year = date.getFullYear()

  const groups = Array.from({ length: 12 }, (_, i) => ({
    key: `${year}-${String(i + 1).padStart(2, '0')}`,
    label: formatYearMonthLong(year, i, locale),
  }))
  const currentMonthKey = todayKey.slice(0, 7)
  const selectedYearGroup = expandedYearMonth ? groups.find(g => g.key === expandedYearMonth) ?? null : null
  const selectedYearEntries = selectedYearGroup
    ? entries.filter(item => item.scope === 'month' && item.scope_key === selectedYearGroup.key)
    : []

  return (
    <div className="year-index">
      <div className="year-index-grid">
        {groups.map((group, index) => {
          const monthItems = entries.filter(item => item.scope === 'month' && item.scope_key === group.key)
          const isCurrentMonth = group.key === currentMonthKey
          const isSelected = expandedYearMonth === group.key
          const shortMonth = formatYearMonthCard(index, locale)
          const drillToMonth = () => onDrillToMonth(parseDate(`${group.key}-01`))
          const handleCellClick = () => {
            if (hasDragPreview) return
            if (monthItems.length > 0 && !isSelected) {
              onExpandYearMonth(group.key)
            } else {
              drillToMonth()
            }
          }
          return (
            <button
              type="button"
              key={group.key}
              data-drop-scope="month"
              data-drop-key={group.key}
              aria-label={group.label}
              aria-current={isCurrentMonth ? 'date' : undefined}
              aria-expanded={monthItems.length > 0 ? isSelected : undefined}
              className={`year-month-cell drop-zone${monthItems.length > 0 ? ' has-entries' : ''}${isCurrentMonth ? ' is-current-month' : ''}${isSelected ? ' is-expanded' : ''}`}
              onClick={handleCellClick}
            >
              <span className="year-month-top">
                <span className="year-month-num">{String(index + 1).padStart(2, '0')}</span>
                {monthItems.length > 0 && <span className="year-month-count">{monthItems.length}</span>}
              </span>
              <span className="year-month-name">{shortMonth}</span>
            </button>
          )
        })}
      </div>
      {selectedYearGroup && (
        <section ref={yearDetailRef} className="year-month-detail" data-year-month-detail={selectedYearGroup.key}>
          <div className="year-month-detail-head">
            <span className="section-label">{selectedYearGroup.label}</span>
            <button
              type="button"
              className="drawer-text-action"
              onClick={() => onDrillToMonth(parseDate(`${selectedYearGroup.key}-01`))}
            >
              {t.openYearMonth(selectedYearGroup.label)}
            </button>
          </div>
          {renderRows(selectedYearEntries, 'month', selectedYearGroup.key)}
        </section>
      )}
    </div>
  )
}
