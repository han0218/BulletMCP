export type ThemeId = 'warm-obsidian' | 'forest' | 'graphite'

export interface ThemeOption {
  id: ThemeId
  label: string
  bg: string
}

export const THEME_STORAGE_KEY = 'bullet.theme'
export const DEFAULT_THEME: ThemeId = 'warm-obsidian'

export const THEMES: readonly ThemeOption[] = [
  { id: 'warm-obsidian', label: 'Obsidian', bg: '#141311' },
  { id: 'forest', label: 'Forest', bg: '#111614' },
  { id: 'graphite', label: 'Graphite', bg: '#191919' },
] as const

export function isThemeId(value: unknown): value is ThemeId {
  return value === 'warm-obsidian' || value === 'forest' || value === 'graphite'
}

export function loadTheme(): ThemeId {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY)
    return isThemeId(saved) ? saved : DEFAULT_THEME
  } catch {
    return DEFAULT_THEME
  }
}

export function saveTheme(theme: ThemeId): void {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, theme)
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

export function getThemeMeta(theme: ThemeId): ThemeOption {
  return THEMES.find(item => item.id === theme) ?? THEMES[0]
}

export function applyTheme(theme: ThemeId): void {
  const meta = getThemeMeta(theme)
  if (typeof document === 'undefined') return
  const root = document.documentElement
  root.dataset.theme = meta.id
  root.style.setProperty('--app-bg', meta.bg)
  root.style.backgroundColor = meta.bg
  if (document.body) {
    document.body.style.backgroundColor = meta.bg
  }
  const themeColorMeta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
  if (themeColorMeta) {
    themeColorMeta.setAttribute('content', meta.bg)
  }
}
