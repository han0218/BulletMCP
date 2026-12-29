import { ChevronLeft, ChevronRight, Ellipsis, Minus, Plus } from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { addDays, dateKey, parseDate } from '../lib/date'
import { useI18n } from '../lib/i18n'
import type { Habit, Heatmap } from '../lib/types'
import {
  HabitIcon,
  getWeekdayLabels,
  formatDateFull,
  formatDateWithWeekday,
  formatMonthTitle,
  formatRepeatSummary,
  resolveMineralColor,
} from './constants'
import {
  buildLogMap,
  buildMonthGrid,
  buildYearMatrix,
  computeHabitStats,
  parseRepeatDays,
} from './metrics'

export interface HabitDetailProps {
  habit: Habit
  heatmap: Heatmap | undefined
  today: string
  timeZone?: string | null
  windowStart?: string
  priorStreakTail?: number
  todayReady?: boolean
  fullHistoryStart?: string | null
  enterFromCover?: boolean
  onBack: () => void
  onEdit: (habit: Habit) => void
  onSetCount: (habit: Habit, day: string, nextCount: number) => void
}

export function HabitDetail({
  habit,
  heatmap,
  today,
  timeZone,
  windowStart,
  priorStreakTail,
  todayReady = true,
  fullHistoryStart = null,
  enterFromCover = true,
  onBack,
  onEdit,
  onSetCount,
}: HabitDetailProps) {
  const { locale, t } = useI18n()
  const weekdayLabels = getWeekdayLabels(locale)
  const color = resolveMineralColor(habit.color)
  const goal = Math.max(1, habit.daily_goal)
  const isPaused = !!habit.archived
  const repeatDays = useMemo(() => parseRepeatDays(habit.repeat_days), [habit.repeat_days])
  const repeatSet = useMemo(() => new Set(repeatDays), [repeatDays])
  const logMap = useMemo(() => buildLogMap(heatmap), [heatmap])
  const todayCount = habit.count ?? logMap.get(today) ?? 0

  const stats = useMemo(
    () => computeHabitStats(habit, heatmap, today, { timeZone, windowStart, priorStreakTail }),
    [habit, heatmap, today, timeZone, windowStart, priorStreakTail],
  )

  const todayDate = parseDate(today)
  const todayYear = todayDate.getFullYear()
  const todayMonth = todayDate.getMonth()
  const fallbackWindowStart = useMemo(
    () => dateKey(addDays(parseDate(today), -364)),
    [today],
  )
  const earliestEditableDate = fullHistoryStart ?? fallbackWindowStart
  const earliestDateObj = parseDate(earliestEditableDate)
  const earliestYear = earliestDateObj.getFullYear()
  const earliestMonth = earliestDateObj.getMonth()
  const isFullHistoryLoaded = fullHistoryStart !== null

  const [calendarMode, setCalendarMode] = useState<'month' | 'year'>('month')
  const [viewYear, setViewYear] = useState(todayYear)
  const [viewMonth, setViewMonth] = useState(todayMonth)
  const [selectedDate, setSelectedDate] = useState<string | null>(null)
  const yearScrollRef = useRef<HTMLDivElement>(null)

  // Reset viewed month when switching to a different habit
  useEffect(() => {
    const dt = parseDate(today)
    setViewYear(dt.getFullYear())
    setViewMonth(dt.getMonth())
    setSelectedDate(null)
    setCalendarMode('month')
  }, [habit.id, today])

  // Auto-scroll year matrix to rightmost current month
  useLayoutEffect(() => {
    if (calendarMode !== 'year') return
    const el = yearScrollRef.current
    if (!el) return
    el.scrollLeft = el.scrollWidth
    const frame = window.requestAnimationFrame(() => {
      if (yearScrollRef.current) {
        yearScrollRef.current.scrollLeft = yearScrollRef.current.scrollWidth
      }
    })
    return () => window.cancelAnimationFrame(frame)
  }, [calendarMode, habit.id])

  const monthCells = useMemo(
    () => buildMonthGrid(viewYear, viewMonth, today),
    [viewYear, viewMonth, today],
  )

  const yearColumns = useMemo(() => buildYearMatrix(today, locale), [today, locale])

  const isAtCurrentMonth = viewYear === todayYear && viewMonth === todayMonth
  const isAtEarliestMonth = viewYear < earliestYear || (viewYear === earliestYear && viewMonth <= earliestMonth)

  const stepMonth = (delta: number) => {
    const next = new Date(viewYear, viewMonth + delta, 1, 12)
    if (next.getFullYear() > todayYear || (next.getFullYear() === todayYear && next.getMonth() > todayMonth)) {
      return
    }
    if (next.getFullYear() < earliestYear || (next.getFullYear() === earliestYear && next.getMonth() < earliestMonth)) {
      return
    }
    setViewYear(next.getFullYear())
    setViewMonth(next.getMonth())
  }

  const progress = Math.min(1, todayCount / goal)
  const isDoneToday = todayCount >= goal
  const sealRadius = 47
  const sealCircumference = 2 * Math.PI * sealRadius

  const handleSealTap = () => {
    if (isPaused || !todayReady) return
    if (goal === 1) {
      onSetCount(habit, today, todayCount >= 1 ? 0 : 1)
    } else {
      onSetCount(habit, today, todayCount >= goal ? 0 : todayCount + 1)
    }
  }

  const handleTodayDelta = (delta: number) => {
    if (isPaused || !todayReady) return
    const next = Math.max(0, Math.min(10000, todayCount + delta))
    if (next !== todayCount) onSetCount(habit, today, next)
  }

  const selectedCount = selectedDate
    ? (selectedDate === today ? todayCount : (logMap.get(selectedDate) ?? 0))
    : 0
  const canEditSelectedDate = !!selectedDate && !isPaused && (
    selectedDate === today
      ? todayReady
      : (isFullHistoryLoaded && selectedDate >= fullHistoryStart! && selectedDate <= today)
  )

  const handleSelectedDelta = (delta: number) => {
    if (!selectedDate || !canEditSelectedDate) return
    const next = Math.max(0, Math.min(10000, selectedCount + delta))
    if (next !== selectedCount) onSetCount(habit, selectedDate, next)
  }

  const avgWeekly = useMemo(() => {
    const activeWeeks = stats.weeklyBars.filter(item => item.isActiveWeek)
    if (!activeWeeks.length) return '0'
    const total = activeWeeks.reduce((sum, item) => sum + item.completed, 0)
    const avg = total / activeWeeks.length
    return avg >= 10 || Number.isInteger(avg) ? String(Math.round(avg)) : avg.toFixed(1)
  }, [stats.weeklyBars])

  return (
    <div
      className={`hd-screen${enterFromCover ? ' is-push-enter' : ''}`}
      data-habit-detail="true"
      style={{ '--habit-color': color } as React.CSSProperties}
    >
      <header className="hd-nav">
        <div className="hd-nav-inner">
          <button
            type="button"
            className="hd-nav-btn"
            onClick={onBack}
            aria-label={t.habitBackAria}
          >
            <ChevronLeft size={20} strokeWidth={1.6} />
          </button>
          <h1 className="hd-nav-title">{habit.name}</h1>
          <button
            type="button"
            className="hd-nav-btn"
            onClick={() => onEdit(habit)}
            aria-label={t.habitEditAria}
          >
            <Ellipsis size={19} strokeWidth={1.6} />
          </button>
        </div>
      </header>

      <div className="hd-body">
        <p className="hd-subtitle">
          {t.habitSubtitle(isPaused, formatRepeatSummary(repeatDays, locale), goal, formatDateFull(stats.startedDateStr, locale))}
        </p>

        <section className="hd-seal-section" aria-label={t.habitTodayCheckInAria}>
          {goal > 1 && (
            <button
              type="button"
              className="hd-stepper-btn"
              onClick={() => handleTodayDelta(-1)}
              disabled={isPaused || !todayReady || todayCount <= 0}
              aria-label={t.habitDecreaseTodayAria}
            >
              <Minus size={18} strokeWidth={1.5} />
            </button>
          )}

          <button
            type="button"
            className={`hd-seal${isDoneToday ? ' is-done' : ''}${isPaused ? ' is-paused' : ''}`}
            onClick={handleSealTap}
            disabled={isPaused || !todayReady}
            aria-label={goal === 1 ? (isDoneToday ? t.habitUndoCheckInAria : t.habitCompleteCheckInAria) : t.habitTodayCountAria(todayCount, goal)}
            aria-pressed={goal === 1 ? isDoneToday : undefined}
          >
            <svg className="hd-seal-svg" viewBox="0 0 124 124" aria-hidden="true">
              <defs>
                <linearGradient id={`hd-recess-${habit.id}`} x1="0%" y1="0%" x2="0%" y2="100%">
                  <stop offset="0%" stopColor="#0f0e0c" />
                  <stop offset="100%" stopColor="#1c1a17" />
                </linearGradient>
              </defs>
              {/* Recessed physical seal body (restrained halo unified with Journal pure luminous arc) */}
              <circle
                cx="62"
                cy="62"
                r="59"
                fill={`url(#hd-recess-${habit.id})`}
                stroke="rgba(255, 255, 255, 0.06)"
                strokeWidth="1"
              />
              {/* Subtle top bevel inner rim */}
              <path
                d="M 28 20 A 57.5 57.5 0 0 1 96 20"
                fill="none"
                stroke="rgba(255, 255, 255, 0.07)"
                strokeWidth="0.6"
                strokeLinecap="round"
              />
              {/* 4 subtle cardinal index points */}
              <circle cx="62" cy="8.5" r="0.9" fill="rgba(255, 255, 255, 0.14)" />
              <circle cx="115.5" cy="62" r="0.9" fill="rgba(255, 255, 255, 0.14)" />
              <circle cx="62" cy="115.5" r="0.9" fill="rgba(255, 255, 255, 0.14)" />
              <circle cx="8.5" cy="62" r="0.9" fill="rgba(255, 255, 255, 0.14)" />
              {/* Inner progress track */}
              <circle
                cx="62"
                cy="62"
                r={sealRadius}
                fill="none"
                stroke="#292621"
                strokeWidth="2.1"
              />
              {/* Progress arc: strictly omitted when progress === 0 to avoid 12-o'clock round-cap dot */}
              {progress > 0 && progress < 1 && (
                <circle
                  cx="62"
                  cy="62"
                  r={sealRadius}
                  fill="none"
                  stroke={color}
                  strokeWidth="2.6"
                  strokeLinecap="round"
                  strokeDasharray={`${progress * sealCircumference} ${sealCircumference}`}
                  transform="rotate(-90 62 62)"
                  className="hd-seal-arc"
                />
              )}
              {progress >= 1 && (
                <circle
                  cx="62"
                  cy="62"
                  r={sealRadius}
                  fill="none"
                  stroke={color}
                  strokeWidth="2.6"
                  className="hd-seal-arc"
                />
              )}
            </svg>

            <span className="hd-seal-content">
              <span className="hd-seal-icon">
                <HabitIcon
                  name={habit.icon}
                  size={17}
                  color={todayCount > 0 ? color : '#8c867c'}
                  strokeWidth={1.6}
                />
              </span>
              <span className="hd-seal-value">
                {isPaused
                  ? t.habitSealPaused
                  : goal === 1
                    ? (isDoneToday ? t.habitSealDone : t.habitSealNotYet)
                    : `${todayCount} / ${goal}`}
              </span>
              <span className="hd-seal-caption">{t.habitSealCaptionToday}</span>
            </span>
          </button>

          {goal > 1 && (
            <button
              type="button"
              className="hd-stepper-btn"
              onClick={() => handleTodayDelta(1)}
              disabled={isPaused || !todayReady}
              aria-label={t.habitIncreaseTodayAria}
            >
              <Plus size={18} strokeWidth={1.5} />
            </button>
          )}
        </section>

        <section className="hd-metrics" aria-label={t.habitStatsAria}>
          <div className="hd-metric">
            <strong>{t.habitMetricDays(stats.currentStreak)}</strong>
            <span>{t.habitMetricStreak}</span>
          </div>
          <div className="hd-metric">
            <strong>{t.habitMetricDays(stats.longestStreak)}</strong>
            <span>{t.habitMetricBest}</span>
          </div>
          <div className="hd-metric">
            <strong>{stats.last30Rate}%</strong>
            <span>{t.habitMetricLast30}</span>
          </div>
          <div className="hd-metric">
            <strong>{stats.totalCheckins}</strong>
            <span>{t.habitMetricYearTotal}</span>
          </div>
        </section>

        <section className="hd-calendar-section" aria-label={t.habitHistoryAria}>
          <div className="hd-cal-toolbar">
            <div className="hd-view-tabs" role="tablist" aria-label={t.habitHistoryViewAria}>
              <button
                type="button"
                role="tab"
                aria-selected={calendarMode === 'month'}
                className={calendarMode === 'month' ? 'is-active' : ''}
                onClick={() => setCalendarMode('month')}
              >
                {t.habitTabMonth}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={calendarMode === 'year'}
                className={calendarMode === 'year' ? 'is-active' : ''}
                onClick={() => setCalendarMode('year')}
              >
                {t.habitTabYear}
              </button>
            </div>

            {calendarMode === 'month' ? (
              <div className="hd-month-nav">
                <button
                  type="button"
                  className="hd-month-arrow"
                  onClick={() => stepMonth(-1)}
                  disabled={isAtEarliestMonth}
                  aria-label={t.movePrevMonthAria}
                >
                  <ChevronLeft size={16} strokeWidth={1.6} />
                </button>
                <span className="hd-month-label">{formatMonthTitle(viewYear, viewMonth, locale)}</span>
                <button
                  type="button"
                  className="hd-month-arrow"
                  onClick={() => stepMonth(1)}
                  disabled={isAtCurrentMonth}
                  aria-label={t.moveNextMonthAria}
                >
                  <ChevronRight size={16} strokeWidth={1.6} />
                </button>
              </div>
            ) : (
              <span className="hd-year-caption">{t.habitPastYear}</span>
            )}
          </div>

          {calendarMode === 'month' ? (
            <div className="hd-month-cal">
              <div className="hd-month-weekdays" aria-hidden="true">
                {weekdayLabels.map((wk, idx) => (
                  <span
                    key={idx}
                    className={repeatSet.has(idx + 1) ? undefined : 'is-rest-wk'}
                  >
                    {wk}
                  </span>
                ))}
              </div>
              <div className="hd-month-grid">
                {monthCells.map((cell, index) => {
                  const weekday = (index % 7) + 1
                  const isScheduled = repeatSet.has(weekday)
                  const count = cell.isToday ? todayCount : (logMap.get(cell.key) ?? 0)
                  const done = cell.inMonth && !cell.isFuture && count >= goal
                  const partial = cell.inMonth && !cell.isFuture && count > 0 && count < goal
                  const isRest = cell.inMonth && !cell.isFuture && !isScheduled && count === 0
                  const ratio = Math.min(1, count / goal)
                  const isSelected = selectedDate === cell.key
                  const isOutOfHistoryWindow = !cell.isFuture && !cell.isToday && cell.key < earliestEditableDate
                  const clickable = cell.inMonth && !cell.isFuture && (
                    cell.isToday
                      ? todayReady
                      : (isFullHistoryLoaded && cell.key >= fullHistoryStart!)
                  )
                  const todayDotDark = cell.isToday && done && color.toLowerCase() === '#c9a86a'

                  return (
                    <button
                      key={cell.key}
                      type="button"
                      disabled={!clickable}
                      className={`hd-day-cell${!cell.inMonth ? ' is-outside' : ''}${cell.isFuture || isOutOfHistoryWindow ? ' is-future' : ''}${isRest ? ' is-rest' : ''}${cell.isToday ? ' is-today' : ''}${done ? ' is-done' : ''}${partial ? ' is-partial' : ''}${isSelected ? ' is-selected' : ''}`}
                      onClick={() => setSelectedDate(prev => prev === cell.key ? null : cell.key)}
                      aria-label={cell.key}
                      aria-pressed={isSelected}
                    >
                      <span className="hd-day-frame">
                        <span className="hd-day-box">
                          {partial && (
                            <span
                              className="hd-day-liquid"
                              style={{ '--fill-ratio': ratio } as React.CSSProperties}
                              aria-hidden="true"
                            />
                          )}
                          <span className="hd-day-num">{cell.dayNum}</span>
                          {cell.isToday && (
                            <span
                              className={`hd-today-gold-dot${todayDotDark ? ' is-dark' : ''}`}
                              aria-hidden="true"
                            />
                          )}
                        </span>
                        {isSelected && (
                          <span className="hd-reticle" aria-hidden="true">
                            <i className="c-tl" />
                            <i className="c-tr" />
                            <i className="c-bl" />
                            <i className="c-br" />
                          </span>
                        )}
                      </span>
                    </button>
                  )
                })}
              </div>
            </div>
          ) : (
            <div className="hd-year-wrap" ref={yearScrollRef}>
              <div
                className="hd-year-matrix"
                style={{ '--year-cols': yearColumns.length } as React.CSSProperties}
              >
                <div className="hd-year-months" aria-hidden="true">
                  {yearColumns.map(col => (
                    <span key={col.weekStart} className="hd-year-month-cell">
                      {col.monthLabel ?? ''}
                    </span>
                  ))}
                </div>
                <div className="hd-year-grid">
                  {yearColumns.map(col => (
                    <div key={col.weekStart} className="hd-year-col">
                      {col.days.map(day => {
                        const count = day.isToday ? todayCount : (logMap.get(day.key) ?? 0)
                        const done = !day.isFuture && count >= goal
                        const partial = !day.isFuture && count > 0 && count < goal
                        const isSelected = selectedDate === day.key
                        const isOutOfHistoryWindow = !day.isFuture && !day.isToday && day.key < earliestEditableDate
                        const yearCellClickable = !day.isFuture && (
                          day.isToday
                            ? todayReady
                            : (isFullHistoryLoaded && day.key >= fullHistoryStart!)
                        )
                        return (
                          <button
                            key={day.key}
                            type="button"
                            disabled={!yearCellClickable}
                            className={`hd-year-cell${day.isFuture || isOutOfHistoryWindow ? ' is-future' : done ? ' is-done' : partial ? ' is-partial' : ' is-empty'}${day.isToday ? ' is-today' : ''}${isSelected ? ' is-selected' : ''}`}
                            aria-label={`${day.key} ${count} / ${goal}`}
                            aria-pressed={isSelected}
                            onClick={() => setSelectedDate(prev => prev === day.key ? null : day.key)}
                          />
                        )
                      })}
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {selectedDate && (
            <div className="hd-retro-bar">
              <div className="hd-retro-info">
                <strong>
                  {formatDateWithWeekday(
                    selectedDate,
                    selectedDate.slice(0, 4) !== today.slice(0, 4),
                    locale,
                  )}
                </strong>
                <span>
                  {selectedDate === today
                    ? t.habitRetroToday
                    : !isFullHistoryLoaded
                      ? t.habitRetroLoading
                      : selectedDate < fullHistoryStart!
                        ? t.habitRetroOutsideRange
                        : t.habitRetroAdjustLog}
                </span>
              </div>
              <div className="hd-retro-controls">
                <button
                  type="button"
                  className="hd-round-btn"
                  disabled={!canEditSelectedDate || selectedCount <= 0}
                  onClick={() => handleSelectedDelta(-1)}
                  aria-label={t.habitRetroDecreaseAria}
                >
                  <Minus size={14} strokeWidth={1.6} />
                </button>
                <span className="hd-retro-count">
                  {selectedCount} / {goal}
                </span>
                <button
                  type="button"
                  className="hd-round-btn"
                  disabled={!canEditSelectedDate}
                  onClick={() => handleSelectedDelta(1)}
                  aria-label={t.habitRetroIncreaseAria}
                >
                  <Plus size={14} strokeWidth={1.6} />
                </button>
              </div>
            </div>
          )}
        </section>

        {stats.showWeeklyChart && (
          <section className="hd-weekly-section" aria-label={t.habitWeeklyTrendAria}>
            <div className="hd-weekly-head">
              <h2>{t.habitWeeklyTitle}</h2>
              <span>{t.habitWeeklyAvg(avgWeekly)}</span>
            </div>
            <div className="hd-weekly-bars" role="img" aria-label={t.habitWeeklyAvgAria(avgWeekly)}>
              {stats.weeklyBars.map((bar, index) => (
                <div
                  key={bar.weekStart}
                  className={`hd-weekly-col${bar.isCurrentWeek ? ' is-current' : ''}`}
                  title={`${bar.weekStart}: ${bar.completed} / ${bar.scheduled}`}
                >
                  <div className="hd-weekly-track">
                    {bar.completed > 0 && (
                      <span
                        className="hd-weekly-fill"
                        style={{ height: `${Math.max(12, Math.round(bar.ratio * 100))}%` }}
                      />
                    )}
                  </div>
                  <span className="hd-weekly-tick">
                    {index === 0 || index === 5 || index === 11 ? (bar.isCurrentWeek ? t.habitWeeklyNow : bar.label) : ''}
                  </span>
                </div>
              ))}
            </div>
          </section>
        )}
      </div>
    </div>
  )
}
