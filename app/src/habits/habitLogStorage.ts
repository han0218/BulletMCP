import { shortSha256Hex } from '../lib/hash'

const PENDING_HABIT_LOGS_KEY_PREFIX = 'bullet.pendingHabitLogs:'

export interface PersistedHabitLogIntent {
  habitId: string
  day: string
  count: number
  updatedAt: number
  intentVersion: string
}

let persistedIntentSeq = 0
export function nextIntentVersion(): string {
  return `${Date.now()}-${++persistedIntentSeq}`
}

export function habitLogStorageBucket(
  serverUrl: string,
  userId: string | null | undefined,
  token: string,
): string {
  const normalizedUrl = serverUrl.replace(/\/$/, '')
  if (!normalizedUrl) return ''
  const stableUser = userId?.trim()
  if (stableUser) return `${normalizedUrl}|u:${stableUser}`
  if (token) return `${normalizedUrl}|t:${shortSha256Hex(token, 16)}`
  return `${normalizedUrl}|anon`
}

export function pendingHabitLogsStorageKey(
  serverUrl: string,
  userId: string | null | undefined,
  token: string,
): string {
  const bucket = habitLogStorageBucket(serverUrl, userId, token)
  return bucket ? `${PENDING_HABIT_LOGS_KEY_PREFIX}${bucket}` : ''
}

export function tokenFallbackHabitLogBucket(serverUrl: string, token: string): string {
  const normalizedUrl = serverUrl.replace(/\/$/, '')
  if (!normalizedUrl || !token) return ''
  return `${normalizedUrl}|t:${shortSha256Hex(token, 16)}`
}

export function readPersistedHabitLogs(source: string): Record<string, PersistedHabitLogIntent> {
  if (!source) return {}
  try {
    const raw = localStorage.getItem(`${PENDING_HABIT_LOGS_KEY_PREFIX}${source}`)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const result: Record<string, PersistedHabitLogIntent> = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (
        value
        && typeof value === 'object'
        && typeof (value as PersistedHabitLogIntent).habitId === 'string'
        && typeof (value as PersistedHabitLogIntent).day === 'string'
        && typeof (value as PersistedHabitLogIntent).count === 'number'
      ) {
        const rawIntent = value as Partial<PersistedHabitLogIntent>
        const updatedAt = typeof rawIntent.updatedAt === 'number' ? rawIntent.updatedAt : 0
        result[key] = {
          habitId: rawIntent.habitId!,
          day: rawIntent.day!,
          count: rawIntent.count!,
          updatedAt,
          intentVersion: typeof rawIntent.intentVersion === 'string'
            ? rawIntent.intentVersion
            : `legacy-${updatedAt}`,
        }
      }
    }
    return result
  } catch {
    return {}
  }
}

export function writePersistedHabitLog(source: string, key: string, intent: PersistedHabitLogIntent) {
  if (!source) return
  try {
    const current = readPersistedHabitLogs(source)
    current[key] = intent
    localStorage.setItem(`${PENDING_HABIT_LOGS_KEY_PREFIX}${source}`, JSON.stringify(current))
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

export function deletePersistedHabitLogIfMatching(source: string, key: string, expectedIntentVersion: string) {
  if (!source) return
  try {
    const current = readPersistedHabitLogs(source)
    const existing = current[key]
    if (!existing || existing.intentVersion !== expectedIntentVersion) return
    delete current[key]
    const storageKey = `${PENDING_HABIT_LOGS_KEY_PREFIX}${source}`
    if (Object.keys(current).length === 0) localStorage.removeItem(storageKey)
    else localStorage.setItem(storageKey, JSON.stringify(current))
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

export function migratePersistedHabitLogBucket(fromBucket: string, toBucket: string): number {
  if (!fromBucket || !toBucket || fromBucket === toBucket) return 0
  const fromEntries = readPersistedHabitLogs(fromBucket)
  const keys = Object.keys(fromEntries)
  if (keys.length === 0) return 0
  try {
    const merged = readPersistedHabitLogs(toBucket)
    for (const [key, intent] of Object.entries(fromEntries)) {
      const existing = merged[key]
      if (!existing || intent.updatedAt > existing.updatedAt) {
        merged[key] = intent
      }
    }
    localStorage.setItem(`${PENDING_HABIT_LOGS_KEY_PREFIX}${toBucket}`, JSON.stringify(merged))
    localStorage.removeItem(`${PENDING_HABIT_LOGS_KEY_PREFIX}${fromBucket}`)
    return keys.length
  } catch {
    return 0
  }
}

export function clearPersistedHabitLogBucket(bucket: string) {
  if (!bucket) return
  try {
    localStorage.removeItem(`${PENDING_HABIT_LOGS_KEY_PREFIX}${bucket}`)
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}
