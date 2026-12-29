import { Plus } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type {
  CSSProperties,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
  ReactNode,
  TouchEvent as ReactTouchEvent,
} from 'react'
import { dateKey, formatDaySubtitle, formatDayTitle, parseDate, weekDays } from '../lib/date'
import { useI18n } from '../lib/i18n'
import type { Habit, Heatmap } from '../lib/types'
import { cancelTouchClickFallback } from '../touchClickFallback'
import { getWeekdayLabels, resolveMineralColor } from './constants'
import { buildLogMap, computePerfectDayStreak, isoWeekday, parseRepeatDays, type HeatmapWindowMeta } from './metrics'

export interface HabitsCoverProps {
  habits: Habit[]
  heatmaps: Record<string, Heatmap>
  heatmapMeta?: Record<string, HeatmapWindowMeta>
  today: string
  enterFromRight?: boolean
  enterMode?: 'from-journal' | 'from-detail' | null
  isHabitTodayReady?: (habit: Habit) => boolean
  onCreateHabit: () => void
  onSelectHabit: (habit: Habit) => void
  onCheckInToday: (habit: Habit) => void
  onTogglePause: (habit: Habit) => void
}

const SWIPE_ACTION_WIDTH = 78

function HabitSwipeRow({
  habitId,
  openSwipeId,
  setOpenSwipeId,
  actionLabel,
  actionTone,
  onAction,
  className,
  style,
  children,
}: {
  habitId: string
  openSwipeId: string | null
  setOpenSwipeId: (id: string | null) => void
  actionLabel: string
  actionTone: 'pause' | 'resume'
  onAction: () => void
  className?: string
  style?: CSSProperties
  children: (guarded: (fn: () => void) => void) => ReactNode
}) {
  const [offset, setOffset] = useState(0)
  const [tracking, setTracking] = useState(false)
  const offsetRef = useRef(0)
  const suppressedRef = useRef(false)
  const suppressTimerRef = useRef<number | undefined>(undefined)
  const cleanupRef = useRef<(() => void) | null>(null)

  const setPosition = (value: number) => {
    offsetRef.current = value
    setOffset(value)
  }

  useEffect(() => {
    if (openSwipeId !== habitId && !tracking) {
      setPosition(0)
    }
  }, [openSwipeId, habitId, tracking])

  const clearSuppressed = () => {
    window.clearTimeout(suppressTimerRef.current)
    suppressTimerRef.current = undefined
    suppressedRef.current = false
  }

  const suppressTrailingClick = () => {
    suppressedRef.current = true
    window.clearTimeout(suppressTimerRef.current)
    suppressTimerRef.current = window.setTimeout(() => {
      suppressTimerRef.current = undefined
      suppressedRef.current = false
    }, 0)
  }

  useEffect(() => {
    return () => {
      cleanupRef.current?.()
      window.clearTimeout(suppressTimerRef.current)
    }
  }, [])

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement).closest('.hl-swipe-actions')) {
      clearSuppressed()
      return
    }
    if (event.button !== 0 || event.isPrimary === false || cleanupRef.current) return
    event.stopPropagation()
    clearSuppressed()
    if (openSwipeId !== habitId) setOpenSwipeId(null)

    const startOffset = offsetRef.current
    const { clientX: startX, clientY: startY, pointerId } = event
    let swiping = false

    const removeListeners = () => {
      document.removeEventListener('pointermove', onMove)
      document.removeEventListener('pointerup', onUp)
      document.removeEventListener('pointercancel', onCancel)
      window.removeEventListener('blur', onInterrupt)
      document.removeEventListener('visibilitychange', onHidden)
      cleanupRef.current = null
    }

    const onMove = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return
      const dx = e.clientX - startX
      const dy = e.clientY - startY
      const wantsHorizontal = Math.abs(dx) > 8 && Math.abs(dx) > Math.abs(dy) * 1.3
      const validDirection = startOffset < 0 || dx < 0
      if (swiping || (wantsHorizontal && validDirection)) {
        if (e.cancelable) e.preventDefault()
        swiping = true
        cancelTouchClickFallback()
        setTracking(true)
        setPosition(Math.max(-SWIPE_ACTION_WIDTH, Math.min(0, startOffset + dx)))
      }
    }

    const onUp = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return
      if (swiping) {
        suppressTrailingClick()
        const next = offsetRef.current < -36 ? -SWIPE_ACTION_WIDTH : 0
        setPosition(next)
        setOpenSwipeId(next ? habitId : null)
      }
      setTracking(false)
      removeListeners()
    }

    const onInterrupt = () => {
      suppressTrailingClick()
      setPosition(startOffset)
      setTracking(false)
      removeListeners()
    }

    const onCancel = (e: PointerEvent) => {
      if (e.pointerId === pointerId) onInterrupt()
    }

    const onHidden = () => {
      if (document.visibilityState === 'hidden') onInterrupt()
    }

    document.addEventListener('pointermove', onMove, { passive: false })
    document.addEventListener('pointerup', onUp)
    document.addEventListener('pointercancel', onCancel)
    window.addEventListener('blur', onInterrupt)
    document.addEventListener('visibilitychange', onHidden)
    cleanupRef.current = removeListeners
  }

  const guarded = (fn: () => void) => {
    if (offsetRef.current !== 0) {
      setPosition(0)
      setOpenSwipeId(null)
      return
    }
    fn()
  }

  const handleActionClick = (event: ReactMouseEvent<HTMLButtonElement>) => {
    event.stopPropagation()
    if (event.currentTarget.disabled || event.currentTarget.closest('[inert]')) return
    clearSuppressed()
    setPosition(0)
    setOpenSwipeId(null)
    onAction()
  }

  const stopActionPointer = (event: ReactPointerEvent<HTMLElement>) => {
    event.stopPropagation()
    clearSuppressed()
  }

  const stopActionTouch = (event: ReactTouchEvent<HTMLElement>) => {
    event.stopPropagation()
    clearSuppressed()
  }

  const isOpen = !tracking && offset < 0

  return (
    <li
      className={`hl-row-item${className ? ` ${className}` : ''}`}
      style={style}
      data-swipe-open={isOpen ? 'right' : undefined}
      data-swipe-tracking={tracking ? 'true' : undefined}
    >
      <div className="hl-swipe-viewport">
        <div
          className="hl-swipe-actions"
          inert={offset >= 0}
          onPointerDown={stopActionPointer}
          onTouchStart={stopActionTouch}
        >
          <button
            type="button"
            className={`hl-swipe-btn is-${actionTone}`}
            onPointerDown={stopActionPointer}
            onTouchStart={stopActionTouch}
            onClick={handleActionClick}
          >
            {actionLabel}
          </button>
        </div>

        <div
          className={`hl-swipe-content${tracking ? ' is-tracking' : ''}`}
          style={{ transform: `translateX(${offset}px)` }}
          onPointerDown={onPointerDown}
          onClickCapture={event => {
            if ((event.target as Element | null)?.closest('.hl-swipe-actions')) {
              clearSuppressed()
              return
            }
            if (suppressedRef.current && event.detail !== 0) {
              clearSuppressed()
              event.preventDefault()
              event.stopPropagation()
              return
            }
            if (suppressedRef.current) clearSuppressed()
          }}
        >
          {children(guarded)}
        </div>
      </div>
    </li>
  )
}

function StampMark({
  state,
  ratio,
  isToday,
  title,
}: {
  state: 'done' | 'partial' | 'miss' | 'rest' | 'future'
  ratio: number
  isToday: boolean
  title?: string
}) {
  if (state === 'done') {
    return <span className="hl-stamp-done" title={title} aria-hidden={!title} />
  }
  if (state === 'partial') {
    return (
      <span className="hl-stamp-liquid" title={title} aria-hidden={!title}>
        <span
          className="hl-stamp-fill"
          style={{ '--fill-ratio': ratio } as CSSProperties}
        />
      </span>
    )
  }
  if (state === 'miss') {
    return (
      <span
        className={`hl-dot-miss${isToday ? ' is-today' : ''}`}
        title={title}
        aria-hidden={!title}
      />
    )
  }
  if (state === 'rest') {
    return <span className="hl-dot-rest" title={title} aria-hidden={!title} />
  }
  return <span className="hl-dot-future" title={title} aria-hidden={!title} />
}

function TodaySegmentedRing({
  scheduled,
  completed,
}: {
  scheduled: number
  completed: number
}) {
  const cx = 18
  const cy = 18
  const r = 14
  const strokeWidth = 4.5
  const isAllDone = scheduled > 0 && completed >= scheduled

  const polarToCartesian = (deg: number) => {
    const rad = (deg * Math.PI) / 180
    return {
      x: Number((cx + r * Math.cos(rad)).toFixed(3)),
      y: Number((cy + r * Math.sin(rad)).toFixed(3)),
    }
  }

  const renderSegments = () => {
    if (scheduled === 0) {
      return (
        <circle
          className="hl-ring-track"
          cx={cx}
          cy={cy}
          r={r}
          fill="none"
          strokeWidth={strokeWidth}
        />
      )
    }
    if (scheduled === 1) {
      return (
        <circle
          className={`hl-ring-seg${completed >= 1 ? ' is-done' : ''}`}
          cx={cx}
          cy={cy}
          r={r}
          fill="none"
          strokeWidth={strokeWidth}
        />
      )
    }
    const step = 360 / scheduled
    const gapDeg = Math.min(10, Math.max(4, 360 / (scheduled * 5)))
    return Array.from({ length: scheduled }, (_, idx) => {
      const startDeg = -90 + idx * step + gapDeg / 2
      const endDeg = -90 + (idx + 1) * step - gapDeg / 2
      const start = polarToCartesian(startDeg)
      const end = polarToCartesian(endDeg)
      const largeArc = endDeg - startDeg > 180 ? 1 : 0
      const d = `M ${start.x} ${start.y} A ${r} ${r} 0 ${largeArc} 1 ${end.x} ${end.y}`
      return (
        <path
          key={idx}
          className={`hl-ring-seg${idx < completed ? ' is-done' : ''}`}
          d={d}
          fill="none"
          strokeWidth={strokeWidth}
          strokeLinecap="butt"
        />
      )
    })
  }

  return (
    <svg
      className="hl-today-ring"
      viewBox="0 0 36 36"
      width="36"
      height="36"
      aria-hidden="true"
      data-scheduled={scheduled}
      data-completed={completed}
      data-all-done={isAllDone ? 'true' : 'false'}
    >
      {renderSegments()}
      <circle
        className={`hl-ring-dot${isAllDone ? ' is-done' : ''}`}
        cx={cx}
        cy={cy}
        r={2}
      />
    </svg>
  )
}

export function HabitsCover({
  habits,
  heatmaps,
  heatmapMeta,
  today,
  enterFromRight = false,
  enterMode = null,
  isHabitTodayReady,
  onCreateHabit,
  onSelectHabit,
  onCheckInToday,
  onTogglePause,
}: HabitsCoverProps) {
  const { locale, t } = useI18n()
  const weekdayLabels = getWeekdayLabels(locale)
  const isFromJournal = enterMode === 'from-journal' || (enterMode === null && enterFromRight)
  const isFromDetail = enterMode === 'from-detail'
  const [openSwipeId, setOpenSwipeId] = useState<string | null>(null)
  const todayDate = parseDate(today)
  const todayWeekday = isoWeekday(todayDate)
  const currentWeek = weekDays(todayDate)
  const weekDaysMeta = currentWeek.map(d => ({
    key: dateKey(d),
    weekday: isoWeekday(d),
  }))

  const todayTitle = formatDayTitle(todayDate, locale)
  const todaySubtitle = formatDaySubtitle(todayDate, locale)

  const activeHabits = habits.filter(h => !h.archived)
  const pausedHabits = habits.filter(h => !!h.archived)

  // Stable two-tier ordering: today's scheduled habits first, rest-day habits below.
  // Completion state never changes row order so checking in never causes row jumps.
  const scheduledToday = activeHabits.filter(h => parseRepeatDays(h.repeat_days).includes(todayWeekday))
  const restTodayHabits = activeHabits.filter(h => !parseRepeatDays(h.repeat_days).includes(todayWeekday))
  const orderedActiveHabits = [...scheduledToday, ...restTodayHabits]
  const completedToday = scheduledToday.filter(h => {
    const count = h.count ?? buildLogMap(heatmaps[h.id]).get(today) ?? 0
    return count >= Math.max(1, h.daily_goal)
  }).length
  const perfectStreak = computePerfectDayStreak(habits, heatmaps, today, 3650, heatmapMeta)

  return (
    <div
      className={`hl-screen${isFromDetail ? ' is-pop-from-detail' : ''}`}
      data-enter-mode={enterMode ?? (isFromJournal ? 'from-journal' : undefined)}
      onClick={() => { if (openSwipeId) setOpenSwipeId(null) }}
    >
      <div className="hl-body">
        <section className="hl-masthead" aria-label={t.habitsOverviewAria}>
          <div className="hl-masthead-row">
            <h1 className="hl-title">{todayTitle}</h1>
          </div>
          <p className="masthead-subtitle hl-subtitle">{todaySubtitle}</p>
          <div className="hl-masthead-rule" aria-hidden="true" />
        </section>

        <div
          className={`view-stage${isFromJournal ? ' is-enter-from-right' : ''}`}
          data-view-stage="habits"
        >
        <section className="hl-overview" aria-label="Overview">
          <div className="hl-overview-label">OVERVIEW</div>
          <div className="hl-overview-grid">
            <div
              className="hl-overview-card hl-overview-today"
              aria-label={t.habitsOverviewTodayAria(completedToday, scheduledToday.length)}
            >
              <span className="hl-overview-name">{t.habitsOverviewToday}</span>
              <TodaySegmentedRing
                scheduled={scheduledToday.length}
                completed={completedToday}
              />
            </div>
            <div
              className="hl-overview-card hl-overview-streak"
              aria-label={t.habitsOverviewStreakAria(perfectStreak)}
            >
              <span className="hl-overview-name">{t.habitsOverviewStreak}</span>
              <span className="hl-streak-value">
                <strong>{perfectStreak}</strong>
                <span>{t.habitsDaysUnit(perfectStreak)}</span>
              </span>
            </div>
          </div>
        </section>

        <div className="hl-ledger">
          <div className="hl-col-head" role="row" aria-label={t.habitsThisWeekAria}>
            <span className="hl-col-label">WEEK</span>
            <div className="hl-ruler">
              {weekdayLabels.map((label, idx) => {
                const { key } = weekDaysMeta[idx]
                const isToday = key === today
                const isFuture = key > today
                return (
                  <div
                    key={key}
                    className={`hl-ruler-cell${isToday ? ' is-today' : ''}${isFuture ? ' is-future' : ''}`}
                  >
                    {isToday && <span className="hl-gold-dot" aria-hidden="true" />}
                    <span>{label}</span>
                  </div>
                )
              })}
            </div>
          </div>

          {activeHabits.length === 0 ? (
            <p className="hl-empty-hint">{t.habitsEmpty}</p>
          ) : (
            <ul className="hl-list" role="list">
              {orderedActiveHabits.map(habit => {
                const color = resolveMineralColor(habit.color)
                const goal = Math.max(1, habit.daily_goal)
                const repeatDays = parseRepeatDays(habit.repeat_days)
                const repeatSet = new Set(repeatDays)
                const isScheduledToday = repeatSet.has(todayWeekday)
                const heatmap = heatmaps[habit.id]
                const hasHeatmap = heatmap !== undefined
                const logMap = buildLogMap(heatmap)
                const todayCount = habit.count ?? logMap.get(today) ?? 0
                const streak = heatmap?.streak ?? 0
                const isDoneToday = todayCount >= goal
                const isPartialToday = todayCount > 0 && todayCount < goal
                const isRestToday = !isScheduledToday

                let metaText: string | null = null
                if (isRestToday && todayCount === 0) {
                  metaText = t.habitsRestDay
                } else if (isDoneToday) {
                  if (hasHeatmap) {
                    const days = Math.max(1, streak)
                    metaText = goal > 1 ? `${t.habitsStreakLabel(days)} · ${todayCount}/${goal}` : t.habitsStreakLabel(days)
                  } else if (goal > 1) {
                    metaText = `${todayCount}/${goal}`
                  }
                } else if (isPartialToday) {
                  metaText = hasHeatmap && streak > 0 ? `${t.habitsStreakLabel(streak)} · ${todayCount}/${goal}` : `${todayCount}/${goal}`
                } else if (hasHeatmap && streak > 0) {
                  metaText = t.habitsStreakLabel(streak)
                }

                return (
                  <HabitSwipeRow
                    key={habit.id}
                    habitId={habit.id}
                    openSwipeId={openSwipeId}
                    setOpenSwipeId={setOpenSwipeId}
                    actionLabel={t.habitsPause}
                    actionTone="pause"
                    onAction={() => onTogglePause(habit)}
                    style={{ '--habit-color': color } as CSSProperties}
                  >
                    {guarded => (
                      <div
                        className={`hl-row${isRestToday ? ' is-rest-today' : ''}${isDoneToday ? ' is-done-today' : ''}`}
                        onClick={event => {
                          event.stopPropagation()
                          guarded(() => onSelectHabit(habit))
                        }}
                      >
                        <button
                          type="button"
                          className="hl-row-main"
                          aria-label={habit.name}
                          onClick={event => {
                            event.stopPropagation()
                            guarded(() => onSelectHabit(habit))
                          }}
                        >
                          <span className="hl-row-name">{habit.name}</span>
                          {metaText && (
                            <span className={`hl-row-meta${isDoneToday && !isRestToday ? ' is-done-meta' : ''}`}>
                              {metaText}
                            </span>
                          )}
                        </button>

                        <div className="hl-strip">
                          {weekDaysMeta.map(({ key: day, weekday }) => {
                            const isToday = day === today
                            const isFuture = day > today
                            const isScheduled = repeatSet.has(weekday)
                            const count = isToday ? todayCount : (logMap.get(day) ?? 0)
                            const ratio = Math.min(1, count / goal)

                            let state: 'done' | 'partial' | 'miss' | 'rest' | 'future'
                            if (isFuture) {
                              state = 'future'
                            } else if (count >= goal) {
                              state = 'done'
                            } else if (count > 0) {
                              state = 'partial'
                            } else if (!isScheduled) {
                              state = 'rest'
                            } else {
                              state = 'miss'
                            }

                            const canTapToday = isToday && (isScheduled || count > 0)
                            const todayReady = isHabitTodayReady ? isHabitTodayReady(habit) : true

                            if (canTapToday) {
                              return (
                                <div key={day} className="hl-day-slot is-today-slot">
                                  <button
                                    type="button"
                                    className="hl-today-hit"
                                    disabled={!todayReady}
                                    aria-label={t.habitsCheckInAria(habit.name)}
                                    aria-pressed={state === 'done'}
                                    onClick={event => {
                                      event.stopPropagation()
                                      guarded(() => onCheckInToday(habit))
                                    }}
                                  >
                                    <StampMark state={state} ratio={ratio} isToday />
                                  </button>
                                </div>
                              )
                            }

                            return (
                              <div key={day} className="hl-day-slot">
                                <StampMark
                                  state={state}
                                  ratio={ratio}
                                  isToday={isToday}
                                  title={isFuture ? day : !isScheduled && count === 0 ? t.habitsRestTooltip(day) : `${day}: ${count} / ${goal}`}
                                />
                              </div>
                            )
                          })}
                        </div>
                      </div>
                    )}
                  </HabitSwipeRow>
                )
              })}
            </ul>
          )}
          <button
            type="button"
            className="hl-new-habit-row"
            onClick={onCreateHabit}
          >
            <Plus size={14} strokeWidth={1.5} aria-hidden="true" />
            <span>{t.habitsNewHabit}</span>
          </button>
        </div>

        {pausedHabits.length > 0 && (
          <section className="hl-paused-section" aria-label={t.habitsPausedSectionAria}>
            <h2 className="hl-paused-divider">{t.habitsPausedDivider(pausedHabits.length)}</h2>
            <ul className="hl-list hl-paused-list" role="list">
              {pausedHabits.map(habit => (
                <HabitSwipeRow
                  key={habit.id}
                  habitId={habit.id}
                  openSwipeId={openSwipeId}
                  setOpenSwipeId={setOpenSwipeId}
                  actionLabel={t.habitsResume}
                  actionTone="resume"
                  onAction={() => onTogglePause(habit)}
                  className="is-paused"
                >
                  {guarded => (
                    <button
                      type="button"
                      className="hl-paused-row-btn"
                      onClick={event => {
                        event.stopPropagation()
                        guarded(() => onSelectHabit(habit))
                      }}
                    >
                      <span className="hl-row-name">{habit.name}</span>
                      <span className="hl-paused-tag">{t.habitsPausedTag}</span>
                    </button>
                  )}
                </HabitSwipeRow>
              ))}
            </ul>
          </section>
        )}
        </div>
      </div>
    </div>
  )
}
