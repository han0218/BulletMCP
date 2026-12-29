import type { Locale } from './i18n'
import type { Scope } from './types'

const EN_WEEKDAY_CHARS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'] as const
const ZH_WEEKDAY_CHARS = ['日', '一', '二', '三', '四', '五', '六'] as const
const ZH_WEEKDAY_SHORT = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const
const ZH_MONTH_NAMES = ['一月', '二月', '三月', '四月', '五月', '六月', '七月', '八月', '九月', '十月', '十一月', '十二月'] as const
export const dateKey = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2,'0')}-${String(date.getDate()).padStart(2,'0')}`
export function dateKeyInTimeZone(date: Date | number, timeZone?: string | null): string {
  const value = typeof date === 'number' ? new Date(date) : date
  if (timeZone) {
    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).formatToParts(value)
      const year = parts.find(item => item.type === 'year')?.value
      const month = parts.find(item => item.type === 'month')?.value
      const day = parts.find(item => item.type === 'day')?.value
      if (year && month && day) return `${year}-${month}-${day}`
    } catch {
      // Fall back to device local date if timezone identifier is unsupported.
    }
  }
  return dateKey(value)
}
export function msSinceMidnightInTimeZone(timeZone?: string | null, nowMs = Date.now()): number {
  const now = new Date(nowMs)
  let hour = now.getHours()
  let minute = now.getMinutes()
  let second = now.getSeconds()
  if (timeZone) {
    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone,
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
      }).formatToParts(now)
      const h = Number(parts.find(item => item.type === 'hour')?.value)
      const m = Number(parts.find(item => item.type === 'minute')?.value)
      const s = Number(parts.find(item => item.type === 'second')?.value)
      if (!Number.isNaN(h) && !Number.isNaN(m) && !Number.isNaN(s)) {
        hour = h === 24 ? 0 : h
        minute = m
        second = s
      }
    } catch {
      // Keep local clock components as fallback.
    }
  }
  return (hour * 3600 + minute * 60 + second) * 1000 + (nowMs % 1000)
}
export function msUntilNextMidnightInTimeZone(timeZone?: string | null, nowMs = Date.now()): number {
  const now = new Date(nowMs)
  const currentDay = dateKeyInTimeZone(now, timeZone)
  let hour = now.getHours()
  let minute = now.getMinutes()
  let second = now.getSeconds()
  if (timeZone) {
    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone,
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
      }).formatToParts(now)
      const h = Number(parts.find(item => item.type === 'hour')?.value)
      const m = Number(parts.find(item => item.type === 'minute')?.value)
      const s = Number(parts.find(item => item.type === 'second')?.value)
      if (!Number.isNaN(h) && !Number.isNaN(m) && !Number.isNaN(s)) {
        hour = h === 24 ? 0 : h
        minute = m
        second = s
      }
    } catch {
      // Keep local clock components as fallback.
    }
  }
  const remainingSec = (23 - hour) * 3600 + (59 - minute) * 60 + (60 - second)
  const approxMidnight = nowMs - (nowMs % 1000) + remainingSec * 1000
  // Handle DST spring-forward (23h day) and fall-back (25h day) around midnight.
  const candidates = [approxMidnight - 3_600_000, approxMidnight, approxMidnight + 3_600_000]
  let target = approxMidnight + 3_600_000
  for (const candidate of candidates) {
    if (candidate > nowMs && dateKeyInTimeZone(candidate, timeZone) !== currentDay) {
      target = candidate
      break
    }
  }
  return Math.max(1000, target - nowMs + 1000)
}
export const parseDate = (value: string) => new Date(`${value}T12:00:00`)
export function addDays(date: Date, count: number) { const result = new Date(date); result.setDate(result.getDate()+count); return result }
export function weekKey(date: Date) {
  const value = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()))
  value.setUTCDate(value.getUTCDate()+4-(value.getUTCDay() || 7))
  const year = value.getUTCFullYear(), first = new Date(Date.UTC(year,0,1))
  return `${year}-W${String(Math.ceil(((value.getTime()-first.getTime())/86400000+1)/7)).padStart(2,'0')}`
}
export function keyFor(scope: Scope, date: Date) {
  if (scope === 'day') return dateKey(date)
  if (scope === 'week') return weekKey(date)
  if (scope === 'month') return dateKey(date).slice(0,7)
  return String(date.getFullYear())
}
export function weekDays(date: Date) {
  const start = addDays(date, -((date.getDay()+6)%7))
  return Array.from({length:7}, (_, i) => addDays(start,i))
}
export function parseIsoWeekStart(value: string): Date {
  const year = Number(value.slice(0, 4))
  const week = Number(value.slice(6, 8))
  const jan4 = new Date(year, 0, 4, 12)
  const jan4Weekday = (jan4.getDay() + 6) % 7
  return addDays(jan4, (week - 1) * 7 - jan4Weekday)
}
export function entryBaseDate(entry: { scope: Scope; scope_key: string }, fallbackToday: string): Date {
  const key = entry.scope_key
  if (entry.scope === 'day' && /^\d{4}-\d{2}-\d{2}$/.test(key)) return parseDate(key)
  if (entry.scope === 'week' && /^\d{4}-W\d{2}$/.test(key)) return parseIsoWeekStart(key)
  if (entry.scope === 'month' && /^\d{4}-\d{2}$/.test(key)) return parseDate(`${key}-01`)
  if (entry.scope === 'year' && /^\d{4}$/.test(key)) return parseDate(`${key}-01-01`)
  return parseDate(fallbackToday)
}
export function daysInMonth(year: number, monthIndex: number): Date[] {
  const count = new Date(year, monthIndex + 1, 0).getDate()
  return Array.from({ length: count }, (_, i) => new Date(year, monthIndex, i + 1, 12))
}
export function scopeYear(scopeKey: string): number {
  return Number(scopeKey.slice(0, 4))
}
export function formatDayTitle(date: Date, locale: Locale = 'en'): string {
  if (locale === 'zh-CN') return `${date.getMonth() + 1}月${date.getDate()}日`
  return date.toLocaleDateString('en-US', { month: 'long', day: 'numeric' })
}
export function formatDaySubtitle(date: Date, locale: Locale = 'en'): string {
  if (locale === 'zh-CN') return `${ZH_WEEKDAY_SHORT[date.getDay()]} · ${date.getFullYear()}`
  return `${date.toLocaleDateString('en-US', { weekday: 'long' })} · ${date.getFullYear()}`
}
export function formatWeekDayRow(date: Date, locale: Locale = 'en'): string {
  if (locale === 'zh-CN') return `${date.getMonth() + 1}月${date.getDate()}日 ${ZH_WEEKDAY_SHORT[date.getDay()]}`
  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', weekday: 'short' })
}
export function formatWeekHeading(date: Date, locale: Locale = 'en'): string {
  const days = weekDays(date)
  if (locale === 'zh-CN') {
    return `${days[0].getMonth() + 1}月${days[0].getDate()}日 – ${days[6].getMonth() + 1}月${days[6].getDate()}日`
  }
  return `${formatWeekDayRow(days[0], 'en')} – ${formatWeekDayRow(days[6], 'en')}`
}
export function formatMonthHeading(date: Date, locale: Locale = 'en'): string {
  if (locale === 'zh-CN') return `${date.getFullYear()}年${date.getMonth() + 1}月`
  return date.toLocaleDateString('en-US', { month: 'long', year: 'numeric' })
}
export function formatMonthWeekdayChar(dayOfWeek: number, locale: Locale = 'en'): string {
  return locale === 'zh-CN' ? ZH_WEEKDAY_CHARS[dayOfWeek] : EN_WEEKDAY_CHARS[dayOfWeek]
}
export function formatYearMonthCard(monthIndex: number, locale: Locale = 'en'): string {
  if (locale === 'zh-CN') return ZH_MONTH_NAMES[monthIndex] ?? `${monthIndex + 1}月`
  return new Date(2026, monthIndex, 1, 12).toLocaleDateString('en-US', { month: 'short' })
}
export function formatYearMonthLong(year: number, monthIndex: number, locale: Locale = 'en'): string {
  if (locale === 'zh-CN') return ZH_MONTH_NAMES[monthIndex] ?? `${monthIndex + 1}月`
  return new Date(year, monthIndex, 1, 12).toLocaleDateString('en-US', { month: 'long' })
}
export function formatScopeTarget(scope: Scope, scopeKey: string, referenceYear?: number, locale: Locale = 'en'): string {
  const year = scopeYear(scopeKey)
  const sameYear = referenceYear !== undefined && year === referenceYear
  if (locale === 'zh-CN') {
    if (scope === 'day') {
      const d = parseDate(scopeKey)
      return sameYear
        ? `${d.getMonth() + 1}月${d.getDate()}日`
        : `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`
    }
    if (scope === 'week') {
      const code = scopeKey.slice(5)
      return sameYear ? code : scopeKey
    }
    if (scope === 'month') {
      const monthNum = Number(scopeKey.slice(5, 7))
      return sameYear ? `${monthNum}月` : `${year}年${monthNum}月`
    }
    return `${scopeKey}年`
  }
  if (scope === 'day') {
    const d = parseDate(scopeKey)
    return sameYear
      ? d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
      : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
  }
  if (scope === 'week') {
    const code = scopeKey.slice(5)
    return sameYear ? code : scopeKey
  }
  if (scope === 'month') {
    const d = parseDate(`${scopeKey}-01`)
    return sameYear
      ? d.toLocaleDateString('en-US', { month: 'short' })
      : d.toLocaleDateString('en-US', { month: 'short', year: 'numeric' })
  }
  return scopeKey
}
export function formatScopeLong(scope: Scope, scopeKey: string, locale: Locale = 'en'): string {
  if (locale === 'zh-CN') {
    if (scope === 'day') {
      const d = parseDate(scopeKey)
      return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${ZH_WEEKDAY_SHORT[d.getDay()]}`
    }
    if (scope === 'week') {
      const days = weekDays(parseIsoWeekStart(scopeKey))
      const start = `${days[0].getMonth() + 1}月${days[0].getDate()}日`
      const end = `${days[6].getFullYear()}年${days[6].getMonth() + 1}月${days[6].getDate()}日`
      return `${scopeKey}（${start} – ${end}）`
    }
    if (scope === 'month') {
      const d = parseDate(`${scopeKey}-01`)
      return `${d.getFullYear()}年${d.getMonth() + 1}月`
    }
    return `${scopeKey}年`
  }
  if (scope === 'day') {
    return parseDate(scopeKey).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })
  }
  if (scope === 'week') {
    const days = weekDays(parseIsoWeekStart(scopeKey))
    const start = days[0].toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
    const end = days[6].toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
    return `${scopeKey} (${start} – ${end})`
  }
  if (scope === 'month') {
    return parseDate(`${scopeKey}-01`).toLocaleDateString('en-US', { month: 'long', year: 'numeric' })
  }
  return `Year ${scopeKey}`
}
