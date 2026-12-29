import { addDays, dateKey, dateKeyInTimeZone, parseDate, weekDays } from '../lib/date'
import type { Locale } from '../lib/i18n'
import type { Habit, Heatmap } from '../lib/types'

export function parseRepeatDays(raw: string): number[] {
  try {
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed)) {
      const valid = parsed.filter((n): n is number => typeof n === 'number' && n >= 1 && n <= 7)
      if (valid.length > 0) return [...new Set(valid)].sort((a, b) => a - b)
    }
  } catch {
    // Fallback below
  }
  return [1, 2, 3, 4, 5, 6, 7]
}

export function isoWeekday(date: Date): number {
  return date.getDay() || 7
}

export function buildLogMap(heatmap: Heatmap | undefined): Map<string, number> {
  const map = new Map<string, number>()
  if (!heatmap) return map
  for (const log of heatmap.logs) {
    if (log.count > 0) map.set(log.date, log.count)
  }
  return map
}

export function computeCurrentStreak(
  logMap: Map<string, number>,
  repeatDays: readonly number[],
  dailyGoal: number,
  todayStr: string,
): number {
  if (repeatDays.length === 0) return 0
  const repeatSet = new Set(repeatDays)
  const goal = Math.max(1, dailyGoal)
  let cursor = parseDate(todayStr)
  let streak = 0
  let allowToday = true
  for (let i = 0; i < 3660; i++) {
    const key = dateKey(cursor)
    const wk = isoWeekday(cursor)
    if (repeatSet.has(wk)) {
      if ((logMap.get(key) ?? 0) >= goal) {
        streak++
      } else if (!(allowToday && key === todayStr)) {
        break
      }
      allowToday = false
    }
    cursor = addDays(cursor, -1)
  }
  return streak
}

export interface WindowStreakInfo {
  streak: number
  reachedWindowStart: boolean
}

export function computeWindowStreakInfo(
  logMap: Map<string, number>,
  repeatDays: readonly number[],
  dailyGoal: number,
  todayStr: string,
  windowStart: string,
): WindowStreakInfo {
  if (repeatDays.length === 0) return { streak: 0, reachedWindowStart: false }
  const repeatSet = new Set(repeatDays)
  const goal = Math.max(1, dailyGoal)
  let cursor = parseDate(todayStr)
  let streak = 0
  let allowToday = true
  for (let i = 0; i < 3660; i++) {
    const key = dateKey(cursor)
    if (key < windowStart) {
      return { streak, reachedWindowStart: true }
    }
    const wk = isoWeekday(cursor)
    if (repeatSet.has(wk)) {
      if ((logMap.get(key) ?? 0) >= goal) {
        streak++
      } else if (!(allowToday && key === todayStr)) {
        return { streak, reachedWindowStart: false }
      }
      allowToday = false
    }
    cursor = addDays(cursor, -1)
  }
  return { streak, reachedWindowStart: true }
}

export function computePriorStreakTail(
  heatmap: Heatmap | undefined,
  habit: Pick<Habit, 'daily_goal' | 'repeat_days'>,
  todayStr: string,
  windowStart: string,
): number {
  if (!heatmap || heatmap.streak <= 0) return 0
  const repeat = parseRepeatDays(habit.repeat_days)
  const info = computeWindowStreakInfo(buildLogMap(heatmap), repeat, habit.daily_goal, todayStr, windowStart)
  return info.reachedWindowStart ? Math.max(0, heatmap.streak - info.streak) : 0
}

/**
 * Computes consecutive "Perfect Days" across all active (non-paused) habits:
 * - A day with >= 1 scheduled active habit is perfect iff every scheduled habit meets its daily_goal.
 * - Full rest days (0 scheduled active habits) are skipped without breaking the streak.
 * - Today is not prematurely reset if still incomplete: count backward from yesterday, then +1 if today is already perfect.
 */
export function computePerfectDayStreak(
  habits: readonly Habit[],
  heatmaps: Record<string, Heatmap>,
  todayStr: string,
  maxLookbackDays = 3650,
  heatmapMeta?: Record<string, HeatmapWindowMeta>,
): number {
  const active = habits.filter(h => !h.archived)
  if (active.length === 0) return 0

  const entries = active.map(habit => {
    const meta = heatmapMeta?.[habit.id]
    return {
      habit,
      goal: Math.max(1, habit.daily_goal),
      repeatSet: new Set(parseRepeatDays(habit.repeat_days)),
      logMap: buildLogMap(heatmaps[habit.id]),
      windowStart: meta?.windowStart,
      remainingPriorTail: meta?.priorStreakTail ?? 0,
    }
  })

  const evaluateDay = (dayStr: string, weekday: number, isToday: boolean): 'perfect' | 'rest' | 'miss' => {
    let scheduled = 0
    for (const item of entries) {
      if (!item.repeatSet.has(weekday)) continue
      scheduled++
      if (!isToday && item.windowStart && dayStr < item.windowStart) {
        if (item.remainingPriorTail > 0) {
          item.remainingPriorTail--
          continue
        }
        return 'miss'
      }
      const count = isToday
        ? (item.habit.count ?? item.logMap.get(dayStr) ?? 0)
        : (item.logMap.get(dayStr) ?? 0)
      if (count < item.goal) return 'miss'
    }
    return scheduled === 0 ? 'rest' : 'perfect'
  }

  const todayDate = parseDate(todayStr)
  let pastStreak = 0
  let cursor = addDays(todayDate, -1)

  for (let i = 0; i < maxLookbackDays; i++) {
    const status = evaluateDay(dateKey(cursor), isoWeekday(cursor), false)
    if (status === 'perfect') {
      pastStreak++
    } else if (status === 'miss') {
      break
    }
    cursor = addDays(cursor, -1)
  }

  const todayStatus = evaluateDay(todayStr, isoWeekday(todayDate), true)
  return todayStatus === 'perfect' ? pastStreak + 1 : pastStreak
}

export interface HeatmapWindowMeta {
  windowStart: string
  priorStreakTail: number
}

/**
 * Applies a local optimistic check-in update directly to a habit's Heatmap,
 * updating logs and recomputing streak while preserving any continuous streak tail
 * extending before `windowMeta.windowStart`.
 */
export function applyLogToHeatmap(
  heatmap: Heatmap | undefined,
  habit: Pick<Habit, 'daily_goal' | 'repeat_days'>,
  day: string,
  count: number,
  todayStr: string,
  windowMeta?: HeatmapWindowMeta,
): Heatmap {
  const existing = heatmap?.logs ?? []
  const byDate = new Map(existing.map(log => [log.date, log.count]))
  if (count <= 0) byDate.delete(day)
  else byDate.set(day, count)

  const logs = Array.from(byDate.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, value]) => ({ date, count: value }))

  const repeat = parseRepeatDays(habit.repeat_days)
  let streak: number
  if (windowMeta) {
    const info = computeWindowStreakInfo(byDate, repeat, habit.daily_goal, todayStr, windowMeta.windowStart)
    streak = info.streak + (info.reachedWindowStart ? windowMeta.priorStreakTail : 0)
  } else {
    streak = computeCurrentStreak(byDate, repeat, habit.daily_goal, todayStr)
  }
  return { logs, streak }
}

export interface WeeklyBarPoint {
  weekStart: string
  label: string
  completed: number
  scheduled: number
  ratio: number
  isCurrentWeek: boolean
  isActiveWeek: boolean
}

export interface HabitStats {
  currentStreak: number
  longestStreak: number
  last30Rate: number
  totalCheckins: number
  startedDateStr: string
  ageDays: number
  showWeeklyChart: boolean
  weeklyBars: WeeklyBarPoint[]
}

export function getHabitStartDateStr(
  habit: Habit,
  todayStr: string,
  timeZone?: string | null,
): string {
  if (habit.created_at && habit.created_at > 0) {
    const createdKey = dateKeyInTimeZone(habit.created_at, timeZone)
    return createdKey <= todayStr ? createdKey : todayStr
  }
  return todayStr
}

export function diffDays(fromStr: string, toStr: string): number {
  const from = parseDate(fromStr).getTime()
  const to = parseDate(toStr).getTime()
  return Math.max(0, Math.round((to - from) / 86_400_000))
}

export interface ComputeHabitStatsOptions {
  timeZone?: string | null
  windowStart?: string
  priorStreakTail?: number
}

export function computeHabitStats(
  habit: Habit,
  heatmap: Heatmap | undefined,
  todayStr: string,
  options?: ComputeHabitStatsOptions,
): HabitStats {
  const repeat = parseRepeatDays(habit.repeat_days)
  const repeatSet = new Set(repeat)
  const goal = Math.max(1, habit.daily_goal)
  const logMap = buildLogMap(heatmap)
  const todayDate = parseDate(todayStr)

  // Preserve full server streak across truncated windows via priorStreakTail when streak reaches windowStart.
  let currentStreak = 0
  if (heatmap) {
    if (options?.windowStart) {
      const info = computeWindowStreakInfo(logMap, repeat, goal, todayStr, options.windowStart)
      currentStreak = info.streak + (info.reachedWindowStart ? (options.priorStreakTail ?? 0) : 0)
    } else {
      const localCurrent = computeCurrentStreak(logMap, repeat, goal, todayStr)
      currentStreak = Math.max(localCurrent, heatmap.streak)
    }
  }

  // Total check-ins (sum of counts so multi-goal + / - responds immediately; equals completed days for goal=1)
  let totalCheckins = 0
  for (const count of logMap.values()) {
    totalCheckins += count
  }

  // Longest streak across all loaded logs
  let longestStreak = currentStreak
  if (logMap.size > 0) {
    const earliestLog = [...logMap.keys()].sort()[0]
    const span = Math.min(3660, diffDays(earliestLog, todayStr))
    let cursor = parseDate(earliestLog)
    let run = 0
    for (let i = 0; i <= span; i++) {
      const key = dateKey(cursor)
      const wk = isoWeekday(cursor)
      if (repeatSet.has(wk)) {
        if ((logMap.get(key) ?? 0) >= goal) {
          run++
          if (run > longestStreak) longestStreak = run
        } else {
          run = 0
        }
      }
      cursor = addDays(cursor, 1)
    }
  }

  // Last 30 days completion rate (scheduled days in [today-29 .. today])
  let scheduled30 = 0
  let completed30 = 0
  for (let offset = -29; offset <= 0; offset++) {
    const d = addDays(todayDate, offset)
    const key = dateKey(d)
    if (repeatSet.has(isoWeekday(d))) {
      scheduled30++
      if ((logMap.get(key) ?? 0) >= goal) completed30++
    }
  }
  const last30Rate = scheduled30 > 0 ? Math.round((completed30 / scheduled30) * 100) : 0

  const startedDateStr = getHabitStartDateStr(habit, todayStr, options?.timeZone)
  const elapsedDays = diffDays(startedDateStr, todayStr)
  const ageDays = elapsedDays + 1

  // 12-week bar data (Monday-Sunday weeks ending with current week)
  const currentWeekStart = weekDays(todayDate)[0]
  const weeklyBars: WeeklyBarPoint[] = []
  let totalWeeklyCompleted = 0
  for (let w = 11; w >= 0; w--) {
    const start = addDays(currentWeekStart, -w * 7)
    const weekEndStr = dateKey(addDays(start, 6))
    const isActiveWeek = weekEndStr >= startedDateStr
    let completed = 0
    let scheduled = 0
    for (let d = 0; d < 7; d++) {
      const day = addDays(start, d)
      const key = dateKey(day)
      if (key > todayStr || key < startedDateStr) continue
      if (repeatSet.has(isoWeekday(day))) {
        scheduled++
        if ((logMap.get(key) ?? 0) >= goal) completed++
      }
    }
    totalWeeklyCompleted += completed
    const denominator = Math.max(1, scheduled > 0 ? scheduled : repeat.length)
    weeklyBars.push({
      weekStart: dateKey(start),
      label: `${start.getMonth() + 1}/${start.getDate()}`,
      completed,
      scheduled,
      ratio: Math.min(1, completed / denominator),
      isCurrentWeek: w === 0,
      isActiveWeek,
    })
  }

  // Strictly hide 12-week chart when habit is younger than 3 full weeks (21 elapsed days)
  // or when there are zero completed check-ins across the entire 12-week window.
  const showWeeklyChart = elapsedDays >= 21 && totalWeeklyCompleted > 0

  return {
    currentStreak,
    longestStreak,
    last30Rate,
    totalCheckins,
    startedDateStr,
    ageDays,
    showWeeklyChart,
    weeklyBars,
  }
}

export interface MonthCell {
  key: string
  dayNum: number
  inMonth: boolean
  isFuture: boolean
  isToday: boolean
}

export function buildMonthGrid(year: number, monthIndex: number, todayStr: string): MonthCell[] {
  const firstOfMonth = new Date(year, monthIndex, 1, 12)
  const start = weekDays(firstOfMonth)[0]
  const totalDays = new Date(year, monthIndex + 1, 0).getDate()
  const leadingOffset = (firstOfMonth.getDay() + 6) % 7
  const cellCount = Math.ceil((totalDays + leadingOffset) / 7) * 7

  const cells: MonthCell[] = []
  for (let i = 0; i < cellCount; i++) {
    const dt = addDays(start, i)
    const key = dateKey(dt)
    cells.push({
      key,
      dayNum: dt.getDate(),
      inMonth: dt.getMonth() === monthIndex,
      isFuture: key > todayStr,
      isToday: key === todayStr,
    })
  }
  return cells
}

export interface YearColumn {
  weekStart: string
  monthLabel: string | null
  days: {
    key: string
    isFuture: boolean
    isToday: boolean
  }[]
}

const MONTH_ABBR_EN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const
const MONTH_ABBR_ZH = ['1月', '2月', '3月', '4月', '5月', '6月', '7月', '8月', '9月', '10月', '11月', '12月'] as const

/**
 * Builds a 53-week Monday-first matrix ending in the week of `todayStr`,
 * with non-overlapping single-line month markers aligned to columns.
 */
export function buildYearMatrix(todayStr: string, locale: Locale = 'en'): YearColumn[] {
  const monthLabels = locale === 'zh-CN' ? MONTH_ABBR_ZH : MONTH_ABBR_EN
  const todayDate = parseDate(todayStr)
  const currentWeekStart = weekDays(todayDate)[0]
  const totalWeeks = 53
  const columns: YearColumn[] = []
  let lastMonthLabeled = -1

  for (let w = totalWeeks - 1; w >= 0; w--) {
    const start = addDays(currentWeekStart, -w * 7)
    const days = Array.from({ length: 7 }, (_, i) => {
      const d = addDays(start, i)
      const key = dateKey(d)
      return {
        key,
        isFuture: key > todayStr,
        isToday: key === todayStr,
      }
    })
    // Label the column where a new month begins (day 1..7 appears in the week),
    // skipping the very first column if its month only has a partial tail before the next month.
    const firstDayInWeek = days.find(item => item.key.endsWith('-01'))
    let monthLabel: string | null = null
    if (firstDayInWeek) {
      const m = Number(firstDayInWeek.key.slice(5, 7))
      if (m !== lastMonthLabeled) {
        monthLabel = monthLabels[m - 1] ?? String(m)
        lastMonthLabeled = m
      }
    } else if (columns.length === 0) {
      const m = start.getMonth() + 1
      monthLabel = monthLabels[m - 1] ?? String(m)
      lastMonthLabeled = m
    }
    columns.push({
      weekStart: dateKey(start),
      monthLabel,
      days,
    })
  }
  return columns
}
