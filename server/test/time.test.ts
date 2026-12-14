import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { isoWeek, scopeKeys, today } from '../src/time.ts'

test('ISO weeks use the week year across New Year', () => {
  assert.equal(isoWeek('2021-01-01'), '2020-W53')
  assert.equal(isoWeek('2024-12-30'), '2025-W01')
  assert.deepEqual(scopeKeys('2021-01-01'), {
    day: '2021-01-01', week: '2020-W53', month: '2021-01', year: '2021',
  })
})

test('today respects the configured user timezone', () => {
  const instant = new Date('2026-12-31T16:30:00Z')
  assert.equal(today('Asia/Shanghai', instant), '2027-01-01')
  assert.equal(today('America/Los_Angeles', instant), '2026-12-31')
})
