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
