import {
  Apple,
  BookOpen,
  Brain,
  Check,
  Circle,
  Code2,
  Coffee,
  Droplets,
  Dumbbell,
  Flame,
  Footprints,
  Headphones,
  Heart,
  Moon,
  PenLine,
  type LucideIcon,
} from 'lucide-react'
import type { Locale } from '../lib/i18n'

export interface MineralColor {
  hex: string
  name: string
  zhName: string
}

export const MINERAL_PALETTE: readonly MineralColor[] = [
  { hex: '#c9a86a', name: 'Pine Gold', zhName: '松金色' },
  { hex: '#749982', name: 'Moss Sage', zhName: '苔藓绿' },
  { hex: '#b5705c', name: 'Terracotta', zhName: '赤陶红' },
  { hex: '#6d839e', name: 'Slate Blue', zhName: '石板蓝' },
  { hex: '#937b96', name: 'Dusty Plum', zhName: '烟灰梅' },
  { hex: '#cbbda6', name: 'Warm Parchment', zhName: '暖羊皮' },
] as const

export const DEFAULT_HABIT_COLOR = MINERAL_PALETTE[0].hex
export const DEFAULT_HABIT_ICON = 'book-open'

export const WEEKDAY_LABELS = ['M', 'T', 'W', 'T', 'F', 'S', 'S'] as const
export const WEEKDAY_LABELS_ZH = ['一', '二', '三', '四', '五', '六', '日'] as const
export const WEEKDAY_SHORT_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const
export const WEEKDAY_SHORT_NAMES_ZH = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'] as const
export const MONTH_ABBR_EN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const

export function getWeekdayLabels(locale: Locale = 'en'): readonly string[] {
  return locale === 'zh-CN' ? WEEKDAY_LABELS_ZH : WEEKDAY_LABELS
}

export interface HabitIconDef {
  id: string
  label: string
  zhLabel: string
  component: LucideIcon
}

export const HABIT_ICONS: readonly HabitIconDef[] = [
  // Row 1 (shown when collapsed)
  { id: 'book-open', label: 'Reading', zhLabel: '阅读', component: BookOpen },
  { id: 'headphones', label: 'Listening', zhLabel: '聆听', component: Headphones },
  { id: 'dumbbell', label: 'Strength', zhLabel: '力量', component: Dumbbell },
  { id: 'circle', label: 'Meditation', zhLabel: '冥想', component: Circle },
  { id: 'droplets', label: 'Hydration', zhLabel: '饮水', component: Droplets },
  // Row 2 & 3 (shown when expanded)
  { id: 'check', label: 'Check-in', zhLabel: '打卡', component: Check },
  { id: 'footprints', label: 'Walking', zhLabel: '步行', component: Footprints },
  { id: 'pen-line', label: 'Writing', zhLabel: '写作', component: PenLine },
  { id: 'brain', label: 'Focus', zhLabel: '专注', component: Brain },
  { id: 'heart', label: 'Wellness', zhLabel: '健康', component: Heart },
  { id: 'coffee', label: 'Morning', zhLabel: '晨间', component: Coffee },
  { id: 'moon', label: 'Sleep', zhLabel: '睡眠', component: Moon },
  { id: 'flame', label: 'Streak', zhLabel: '坚持', component: Flame },
  { id: 'code-2', label: 'Coding', zhLabel: '编程', component: Code2 },
  { id: 'apple', label: 'Nutrition', zhLabel: '营养', component: Apple },
] as const

const ICON_MAP = new Map<string, LucideIcon>(HABIT_ICONS.map(item => [item.id, item.component]))

export function getHabitIconComponent(iconName: string): LucideIcon {
  const key = iconName.trim().toLowerCase()
  return ICON_MAP.get(key) ?? Check
}

export function HabitIcon({
  name,
  size = 14,
  color,
  strokeWidth = 1.6,
  className,
}: {
  name: string
  size?: number
  color?: string
  strokeWidth?: number
  className?: string
}) {
  const Icon = getHabitIconComponent(name)
  return (
    <Icon
      size={size}
      color={color}
      strokeWidth={strokeWidth}
      className={className}
      aria-hidden="true"
    />
  )
}

function hexToRgb(hex: string): [number, number, number] | null {
  const match = /^#?([0-9a-f]{6})$/i.exec(hex.trim())
  if (!match) return null
  const value = parseInt(match[1], 16)
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255]
}

const PALETTE_SET = new Set(MINERAL_PALETTE.map(item => item.hex.toLowerCase()))

/**
 * Maps any habit color to the 6-color mineral ink palette.
 * Exact palette matches pass through unchanged; legacy neon colors map to
 * the perceptually nearest mineral ink so no neon color leaks into Habits UI.
 */
export function resolveMineralColor(hex: string | undefined | null): string {
  if (!hex) return DEFAULT_HABIT_COLOR
  const normalized = hex.trim().toLowerCase()
  if (PALETTE_SET.has(normalized)) return normalized
  if (normalized === '#c084fc') return '#937b96'
  const rgb = hexToRgb(normalized)
  if (!rgb) return DEFAULT_HABIT_COLOR
  let bestHex = DEFAULT_HABIT_COLOR
  let bestDist = Infinity
  for (const item of MINERAL_PALETTE) {
    const candidate = hexToRgb(item.hex)
    if (!candidate) continue
    const dr = rgb[0] - candidate[0]
    const dg = rgb[1] - candidate[1]
    const db = rgb[2] - candidate[2]
    const dist = dr * dr * 0.3 + dg * dg * 0.59 + db * db * 0.11
    if (dist < bestDist) {
      bestDist = dist
      bestHex = item.hex
    }
  }
  return bestHex
}

export function formatRepeatSummary(days: readonly number[], locale: Locale = 'en'): string {
  const sorted = [...new Set(days)].filter(d => d >= 1 && d <= 7).sort((a, b) => a - b)
  if (locale === 'zh-CN') {
    if (sorted.length === 7) return '每日'
    if (sorted.length === 5 && sorted.every((d, i) => d === i + 1)) return '工作日'
    if (sorted.length === 2 && sorted[0] === 6 && sorted[1] === 7) return '周末'
    if (sorted.length > 0) {
      return sorted.map(d => WEEKDAY_SHORT_NAMES_ZH[d - 1]).join('、')
    }
    return '未安排'
  }
  if (sorted.length === 7) return 'Daily'
  if (sorted.length === 5 && sorted.every((d, i) => d === i + 1)) return 'Weekdays'
  if (sorted.length === 2 && sorted[0] === 6 && sorted[1] === 7) return 'Weekends'
  if (sorted.length > 0) {
    return sorted.map(d => WEEKDAY_SHORT_NAMES[d - 1]).join(', ')
  }
  return 'Unscheduled'
}

export function formatDateFull(dateStr: string, locale: Locale = 'en'): string {
  const [y, m, d] = dateStr.split('-').map(Number)
  if (!y || !m || !d) return dateStr
  if (locale === 'zh-CN') return `${y}年${m}月${d}日`
  return `${MONTH_ABBR_EN[m - 1] ?? m} ${d}, ${y}`
}

export function formatMonthTitle(year: number, monthIndex: number, locale: Locale = 'en'): string {
  if (locale === 'zh-CN') return `${year}年${monthIndex + 1}月`
  return `${MONTH_ABBR_EN[monthIndex] ?? monthIndex + 1} ${year}`
}

export function formatDateWithWeekday(dateStr: string, includeYear = false, locale: Locale = 'en'): string {
  const [y, m, d] = dateStr.split('-').map(Number)
  if (!y || !m || !d) return dateStr
  const dt = new Date(y, m - 1, d, 12)
  const wkIndex = (dt.getDay() + 6) % 7
  if (locale === 'zh-CN') {
    const datePart = includeYear ? `${y}年${m}月${d}日` : `${m}月${d}日`
    return `${datePart} ${WEEKDAY_SHORT_NAMES_ZH[wkIndex]}`
  }
  const month = MONTH_ABBR_EN[m - 1] ?? String(m)
  const datePart = includeYear ? `${month} ${d}, ${y}` : `${month} ${d}`
  return `${WEEKDAY_SHORT_NAMES[wkIndex]}, ${datePart}`
}
