import { describe, expect, it } from 'vitest'
import {
  addDays,
  dateKey,
  dateKeyInTimeZone,
  entryBaseDate,
  formatScopeTarget,
  keyFor,
  msUntilNextMidnightInTimeZone,
  parseIsoWeekStart,
  weekDays,
  weekKey,
} from './date'

describe('time views', () => {
  it('uses ISO week years across New Year', () => {
    expect(weekKey(new Date(2021,0,1,12))).toBe('2020-W53')
    expect(weekKey(new Date(2024,11,30,12))).toBe('2025-W01')
    expect(weekDays(new Date(2025,0,1,12)).map(dateKey)).toEqual(['2024-12-30','2024-12-31','2025-01-01','2025-01-02','2025-01-03','2025-01-04','2025-01-05'])
    expect(keyFor('month', addDays(new Date(2024,11,31,12),1))).toBe('2025-01')
  })

  it('resolves entry base dates across scopes including 2027 next day and ISO week starts', () => {
    expect(dateKey(parseIsoWeekStart('2025-W01'))).toBe('2024-12-30')
    expect(dateKey(parseIsoWeekStart('2020-W53'))).toBe('2020-12-28')
    const base2027 = entryBaseDate({ scope: 'day', scope_key: '2027-06-15' }, '2026-12-19')
    expect(dateKey(base2027)).toBe('2027-06-15')
    expect(dateKey(addDays(base2027, 1))).toBe('2027-06-16')
    expect(dateKey(entryBaseDate({ scope: 'week', scope_key: '2027-W01' }, '2026-12-19'))).toBe('2027-01-04')
    expect(dateKey(entryBaseDate({ scope: 'month', scope_key: '2027-08' }, '2026-12-19'))).toBe('2027-08-01')
    expect(dateKey(entryBaseDate({ scope: 'year', scope_key: '2027' }, '2026-12-19'))).toBe('2027-01-01')
  })

  it('formats forwarded target labels concisely with year only when crossing years', () => {
    expect(formatScopeTarget('day', '2027-01-05', 2027)).toBe('Jan 5')
    expect(formatScopeTarget('day', '2027-01-05', 2026)).toBe('Jan 5, 2027')
    expect(formatScopeTarget('week', '2027-W02', 2027)).toBe('W02')
    expect(formatScopeTarget('week', '2027-W02', 2026)).toBe('2027-W02')
    expect(formatScopeTarget('month', '2027-03', 2027)).toBe('Mar')
    expect(formatScopeTarget('year', '2027', 2027)).toBe('2027')
  })

  it('formats dates and computes next midnight delay in a specific server timezone', () => {
    const utcTs = Date.parse('2026-12-25T20:00:00Z')
    expect(dateKeyInTimeZone(utcTs, 'Asia/Shanghai')).toBe('2026-12-26')
    expect(dateKeyInTimeZone(utcTs, 'America/New_York')).toBe('2026-12-25')

    // 23:59:55 in Asia/Shanghai -> 5s to midnight + 1s cushion = 6000ms
    const beforeMidnightShanghai = Date.parse('2026-12-26T15:59:55Z')
    expect(msUntilNextMidnightInTimeZone('Asia/Shanghai', beforeMidnightShanghai)).toBe(6000)

    // 23:59:50 in America/New_York (EST, UTC-5) -> 10s + 1s cushion = 11000ms
    const beforeMidnightNy = Date.parse('2026-12-27T04:59:50Z')
    expect(msUntilNextMidnightInTimeZone('America/New_York', beforeMidnightNy)).toBe(11000)
  })
})
