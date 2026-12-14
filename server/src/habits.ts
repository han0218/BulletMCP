import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { DomainError } from './entries.ts'
import { today, validDate } from './time.ts'

const maxCount = 10_000
const fields = {
  name: z.string().trim().min(1).max(200),
  icon: z.string().trim().min(1).max(32),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  repeat_days: z.array(z.number().int().min(1).max(7)).min(1).max(7)
    .refine(days => new Set(days).size === days.length),
  daily_goal: z.number().int().min(1).max(maxCount),
  archived: z.union([z.literal(0), z.literal(1)]),
  sort_order: z.number(),
}
const createHabit = z.object({
  name: fields.name, icon: fields.icon.default('check'), color: fields.color.default('#c084fc'),
  repeat_days: fields.repeat_days, daily_goal: fields.daily_goal,
})
const updateHabit = z.object(fields).partial()
const habitCount = z.number().int().min(0).max(maxCount)

export class Habits {
  private db: DatabaseSync
  private zone: string
  constructor(db: DatabaseSync, zone = 'Asia/Shanghai') { this.db = db; this.zone = zone }
  get(user: string, id: string): Record<string, any> {
    const habit = this.db.prepare('SELECT * FROM habits WHERE user_id = ? AND id = ?').get(user, id)
    if (!habit) throw new DomainError(404, 'Habit not found')
    return habit
  }
  create(user: string, input: Record<string, unknown>) {
    const parsed = createHabit.safeParse(input)
    if (!parsed.success) throw new DomainError(400, 'Invalid habit')
    const value = parsed.data
    const id = randomUUID(), now = Date.now()
    this.db.prepare('INSERT INTO habits (id,user_id,name,icon,color,repeat_days,daily_goal,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)').run(id,user,value.name,value.icon,value.color,JSON.stringify(value.repeat_days),value.daily_goal,now,now)
    return this.get(user, id)
  }
  list(user: string, date?: string, includePaused = false) {
    if (date !== undefined && !validDate(date)) throw new DomainError(400, 'Invalid date')
    const habits = this.db.prepare('SELECT * FROM habits WHERE user_id = ? AND (archived = 0 OR ? = 1) ORDER BY archived, sort_order')
      .all(user, Number(includePaused && date === undefined)) as Record<string, any>[]
    const weekday = date ? (new Date(`${date}T00:00:00Z`).getUTCDay() || 7) : 0
    return habits.filter(h => !date || JSON.parse(h.repeat_days).includes(weekday)).map(h => ({ ...h, count: date ? this.db.prepare('SELECT count FROM habit_logs WHERE user_id = ? AND habit_id = ? AND date = ?').get(user,h.id,date)?.count ?? 0 : undefined }))
  }
  delete(user: string, id: string) {
    if (!z.string().uuid().safeParse(id).success) throw new DomainError(400, 'Invalid habit id')
    // The foreign key on habit_logs cascades in the same statement.
    const result = this.db.prepare('DELETE FROM habits WHERE user_id = ? AND id = ?').run(user, id)
    if (!result.changes) throw new DomainError(404, 'Habit not found')
  }
  update(user: string, id: string, input: Record<string, unknown>) {
    this.get(user,id)
    const keys = (Object.keys(fields) as (keyof typeof fields)[]).filter(key => Object.hasOwn(input,key))
    if (!keys.length) throw new DomainError(400,'No fields to update')
    const parsed = updateHabit.safeParse(input)
    if (!parsed.success || keys.some(key => parsed.data[key] === undefined)) throw new DomainError(400, 'Invalid habit update')
    const values = keys.map(key => key === 'repeat_days' ? JSON.stringify(parsed.data[key]) : parsed.data[key] as string | number)
    this.db.prepare(`UPDATE habits SET ${keys.map(key => `${key} = ?`).join(', ')}, updated_at = ?, version = version + 1 WHERE user_id = ? AND id = ?`).run(...values, Date.now(),user,id)
    return this.get(user,id)
  }
  log(user: string, id: string, date: string, value: unknown) {
    if (this.get(user,id).archived) throw new DomainError(409, 'Resume this habit before checking in')
    const parsed = habitCount.safeParse(value)
    if (!validDate(date) || !parsed.success) throw new DomainError(400, 'Invalid habit log')
    const count = parsed.data
    this.db.prepare('INSERT INTO habit_logs (id,user_id,habit_id,date,count,updated_at) VALUES (?,?,?,?,?,?) ON CONFLICT(habit_id,date) DO UPDATE SET count = excluded.count, updated_at = excluded.updated_at WHERE user_id = excluded.user_id').run(randomUUID(),user,id,date,count,Date.now())
    return { habit_id:id, date, count }
  }
  heatmap(user: string, id: string, days = 365) {
    const habit = this.get(user,id)
    if (!Number.isInteger(days) || days < 1 || days > 3660) throw new DomainError(400, 'Invalid days')
    const end = today(this.zone), date = new Date(`${end}T00:00:00Z`)
    date.setUTCDate(date.getUTCDate() - days + 1)
    const start = date.toISOString().slice(0,10)
    const all = this.db.prepare('SELECT date,count FROM habit_logs WHERE user_id = ? AND habit_id = ? AND date <= ? ORDER BY date DESC').all(user,id,end) as {date:string,count:number}[]
    const byDate = new Map(all.map(row => [row.date, row.count]))
    const repeat: number[] = JSON.parse(habit.repeat_days)
    const cursor = new Date(`${end}T00:00:00Z`)
    let streak = 0
    // Today may still be in progress; count the last completed scheduled day.
    let allowToday = true
    for (let i = 0; i < 36600; i++) {
      const day = cursor.toISOString().slice(0,10), weekday = cursor.getUTCDay() || 7
      if (repeat.includes(weekday)) {
        if ((byDate.get(day) ?? 0) >= habit.daily_goal) streak++
        else if (!(allowToday && day === end)) break
        allowToday = false
      }
      cursor.setUTCDate(cursor.getUTCDate()-1)
    }
    return { logs: all.filter(row => row.date >= start).reverse(), streak }
  }
}
