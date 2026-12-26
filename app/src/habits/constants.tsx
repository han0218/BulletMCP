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

export interface MineralColor {
  hex: string
  name: string
}

export const MINERAL_PALETTE: readonly MineralColor[] = [
  { hex: '#c9a86a', name: 'Pine Gold' },
  { hex: '#749982', name: 'Moss Sage' },
  { hex: '#b5705c', name: 'Terracotta' },
  { hex: '#6d839e', name: 'Slate Blue' },
  { hex: '#937b96', name: 'Dusty Plum' },
  { hex: '#cbbda6', name: 'Warm Parchment' },
] as const

export const DEFAULT_HABIT_COLOR = MINERAL_PALETTE[0].hex
export const DEFAULT_HABIT_ICON = 'book-open'

export const WEEKDAY_LABELS = ['M', 'T', 'W', 'T', 'F', 'S', 'S'] as const
export const WEEKDAY_SHORT_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const
export const MONTH_ABBR_EN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const

export interface HabitIconDef {
  id: string
  label: string
  component: LucideIcon
}

export const HABIT_ICONS: readonly HabitIconDef[] = [
  // Row 1 (shown when collapsed)
  { id: 'book-open', label: 'Reading', component: BookOpen },
  { id: 'headphones', label: 'Listening', component: Headphones },
  { id: 'dumbbell', label: 'Strength', component: Dumbbell },
  { id: 'circle', label: 'Meditation', component: Circle },
  { id: 'droplets', label: 'Hydration', component: Droplets },
  // Row 2 & 3 (shown when expanded)
  { id: 'check', label: 'Check-in', component: Check },
  { id: 'footprints', label: 'Walking', component: Footprints },
  { id: 'pen-line', label: 'Writing', component: PenLine },
  { id: 'brain', label: 'Focus', component: Brain },
  { id: 'heart', label: 'Wellness', component: Heart },
  { id: 'coffee', label: 'Morning', component: Coffee },
  { id: 'moon', label: 'Sleep', component: Moon },
  { id: 'flame', label: 'Streak', component: Flame },
  { id: 'code-2', label: 'Coding', component: Code2 },
  { id: 'apple', label: 'Nutrition', component: Apple },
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

export function formatRepeatSummary(days: readonly number[]): string {
  const sorted = [...new Set(days)].filter(d => d >= 1 && d <= 7).sort((a, b) => a - b)
  if (sorted.length === 7) return 'Daily'
  if (sorted.length === 5 && sorted.every((d, i) => d === i + 1)) return 'Weekdays'
  if (sorted.length === 2 && sorted[0] === 6 && sorted[1] === 7) return 'Weekends'
  if (sorted.length > 0) {
    return sorted.map(d => WEEKDAY_SHORT_NAMES[d - 1]).join(', ')
  }
  return 'Unscheduled'
}

export function formatDateFull(dateStr: string): string {
  const [y, m, d] = dateStr.split('-').map(Number)
  if (!y || !m || !d) return dateStr
  return `${MONTH_ABBR_EN[m - 1] ?? m} ${d}, ${y}`
}

export function formatMonthTitle(year: number, monthIndex: number): string {
  return `${MONTH_ABBR_EN[monthIndex] ?? monthIndex + 1} ${year}`
}

export function formatDateWithWeekday(dateStr: string, includeYear = false): string {
  const [y, m, d] = dateStr.split('-').map(Number)
  if (!y || !m || !d) return dateStr
  const dt = new Date(y, m - 1, d, 12)
  const wkIndex = (dt.getDay() + 6) % 7
  const month = MONTH_ABBR_EN[m - 1] ?? String(m)
  const datePart = includeYear ? `${month} ${d}, ${y}` : `${month} ${d}`
  return `${WEEKDAY_SHORT_NAMES[wkIndex]}, ${datePart}`
}
