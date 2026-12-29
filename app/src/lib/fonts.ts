export const CHINESE_FONTS_CSS_PATH = '/assets/fonts/chinese-fonts.css?v=1'
export const CHINESE_FONTS_CACHE_NAME = 'bullet-chinese-fonts-v1'
const LINK_ELEMENT_ID = 'bullet-chinese-fonts'
const FALLBACK_STYLE_ID = 'bullet-chinese-fonts-fallback'

export function buildChineseFontsUrl(serverUrl: string | null | undefined): string | null {
  const trimmed = serverUrl?.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    const base = trimmed.replace(/\/+$/, '')
    return `${base}${CHINESE_FONTS_CSS_PATH}`
  } catch {
    return null
  }
}

function rewriteFontUrlsToAbsolute(css: string, stylesheetUrl: string): string {
  const baseDir = stylesheetUrl.replace(/\/[^/?#]+(?:\?[^#]*)?(?:#.*)?$/, '')
  return css.replace(/url\(\s*(['"]?)\.\/files\//g, (_match, quote: string) => `url(${quote}${baseDir}/files/`)
}

async function applyCachedFallbackStyle(href: string): Promise<void> {
  if (typeof caches === 'undefined' || typeof document === 'undefined') return
  try {
    const cache = await caches.open(CHINESE_FONTS_CACHE_NAME)
    const cached = await cache.match(href)
    if (!cached) return
    const cssText = await cached.text()
    if (!cssText) return
    const currentLink = document.getElementById(LINK_ELEMENT_ID) as HTMLLinkElement | null
    if (currentLink && currentLink.dataset.fontHref !== href) return
    let styleEl = document.getElementById(FALLBACK_STYLE_ID) as HTMLStyleElement | null
    if (!styleEl) {
      styleEl = document.createElement('style')
      styleEl.id = FALLBACK_STYLE_ID
      document.head.appendChild(styleEl)
    }
    styleEl.dataset.fontHref = href
    styleEl.textContent = rewriteFontUrlsToAbsolute(cssText, href)
  } catch {
    // Ignore Cache Storage errors in restricted contexts.
  }
}

async function warmChineseFontsCache(href: string): Promise<void> {
  if (typeof caches === 'undefined' || typeof fetch !== 'function') return
  try {
    const cache = await caches.open(CHINESE_FONTS_CACHE_NAME)
    const existing = await cache.match(href)
    if (existing) return
    const response = await fetch(href, { mode: 'cors', cache: 'force-cache' })
    if (response.ok) {
      await cache.put(href, response.clone())
    }
  } catch {
    // Non-fatal: browser HTTP cache still handles normal requests.
  }
}

export function ensureChineseFontsLoaded(serverUrl: string | null | undefined): void {
  if (typeof document === 'undefined' || !document.head) return
  const href = buildChineseFontsUrl(serverUrl)
  if (!href) return

  let link = document.getElementById(LINK_ELEMENT_ID) as HTMLLinkElement | null
  if (link && link.dataset.fontHref === href) return

  const fallbackStyle = document.getElementById(FALLBACK_STYLE_ID)
  if (fallbackStyle && fallbackStyle.dataset.fontHref !== href) {
    fallbackStyle.remove()
  }

  if (!link) {
    link = document.createElement('link')
    link.id = LINK_ELEMENT_ID
    link.rel = 'stylesheet'
    link.crossOrigin = 'anonymous'
    document.head.appendChild(link)
  }

  link.dataset.fontHref = href
  link.onload = () => {
    document.getElementById(FALLBACK_STYLE_ID)?.remove()
    void warmChineseFontsCache(href)
  }
  link.onerror = () => {
    void applyCachedFallbackStyle(href)
  }
  link.href = href

  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    void applyCachedFallbackStyle(href)
  }
}
