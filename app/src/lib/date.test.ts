import { describe, expect, it } from 'vitest'
import { addDays, dateKey, keyFor, weekDays, weekKey } from './date'

describe('time views', () => {
  it('uses ISO week years across New Year', () => {
    expect(weekKey(new Date(2021,0,1,12))).toBe('2020-W53')
    expect(weekKey(new Date(2024,11,30,12))).toBe('2025-W01')
    expect(weekDays(new Date(2025,0,1,12)).map(dateKey)).toEqual(['2024-12-30','2024-12-31','2025-01-01','2025-01-02','2025-01-03','2025-01-04','2025-01-05'])
    expect(keyFor('month', addDays(new Date(2024,11,31,12),1))).toBe('2025-01')
  })
})
