import type { Scope } from './types'
export const dateKey = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2,'0')}-${String(date.getDate()).padStart(2,'0')}`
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
export function formatScopeTarget(scope: Scope, scopeKey: string, referenceYear?: number): string {
  const year = scopeYear(scopeKey)
  const sameYear = referenceYear !== undefined && year === referenceYear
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
export function formatScopeLong(scope: Scope, scopeKey: string): string {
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
