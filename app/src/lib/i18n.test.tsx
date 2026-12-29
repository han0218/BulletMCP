import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from '../App'
import {
  formatDateFull,
  formatDateWithWeekday,
  formatMonthTitle,
  formatRepeatSummary,
  getWeekdayLabels,
} from '../habits/constants'
import { buildYearMatrix } from '../habits/metrics'
import {
  formatDaySubtitle,
  formatDayTitle,
  formatMonthHeading,
  formatMonthWeekdayChar,
  formatScopeLong,
  formatScopeTarget,
  formatWeekDayRow,
  formatWeekHeading,
  formatYearMonthCard,
  parseDate,
} from './date'
import { buildChineseFontsUrl, ensureChineseFontsLoaded } from './fonts'
import {
  applyLocale,
  detectSystemLocale,
  loadLocale,
  LOCALE_STORAGE_KEY,
  saveLocale,
} from './i18n'

function installMemoryStorage() {
  const map = new Map<string, string>()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, String(value)) },
    removeItem: (key: string) => { map.delete(key) },
    clear: () => { map.clear() },
  })
  return map
}

describe('i18n locale detection, persistence, date formatting, and font loader', () => {
  beforeEach(() => {
    installMemoryStorage()
    document.documentElement.removeAttribute('data-locale')
    document.documentElement.lang = 'en'
    document.getElementById('bullet-chinese-fonts')?.remove()
    document.getElementById('bullet-chinese-fonts-fallback')?.remove()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('detects system locale and persists user override', () => {
    expect(detectSystemLocale('zh-CN')).toBe('zh-CN')
    expect(detectSystemLocale('zh-Hans-CN')).toBe('zh-CN')
    expect(detectSystemLocale('zh-TW')).toBe('zh-CN')
    expect(detectSystemLocale('zh')).toBe('zh-CN')
    expect(detectSystemLocale('en-US')).toBe('en')
    expect(detectSystemLocale('ja-JP')).toBe('en')
    expect(detectSystemLocale('')).toBe('en')

    const langSpy = vi.spyOn(navigator, 'language', 'get').mockReturnValue('zh-CN')
    expect(loadLocale()).toBe('zh-CN')
    saveLocale('en')
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('en')
    expect(loadLocale()).toBe('en')
    saveLocale('zh-CN')
    expect(loadLocale()).toBe('zh-CN')
    applyLocale('zh-CN')
    expect(document.documentElement.lang).toBe('zh-CN')
    expect(document.documentElement.dataset.locale).toBe('zh-CN')
    langSpy.mockRestore()
  })

  it('formats Journal and Habits dates accurately in en and zh-CN', () => {
    const tuesday = parseDate('2026-12-29')
    expect(formatDayTitle(tuesday, 'zh-CN')).toBe('12月29日')
    expect(formatDayTitle(tuesday, 'en')).toBe('December 29')
    expect(formatDaySubtitle(tuesday, 'zh-CN')).toBe('周二 · 2026')
    expect(formatDaySubtitle(tuesday, 'en')).toBe('Tuesday · 2026')

    const oct19 = parseDate('2026-10-19')
    expect(formatWeekHeading(oct19, 'zh-CN')).toBe('10月19日 – 10月25日')
    expect(formatWeekDayRow(oct19, 'zh-CN')).toBe('10月19日 周一')

    const nov = parseDate('2026-11-01')
    expect(formatMonthHeading(nov, 'zh-CN')).toBe('2026年11月')
    expect(formatMonthHeading(nov, 'en')).toBe('November 2026')
    expect(formatMonthWeekdayChar(0, 'zh-CN')).toBe('日')
    expect(formatMonthWeekdayChar(1, 'zh-CN')).toBe('一')
    expect(formatMonthWeekdayChar(0, 'en')).toBe('S')

    expect(formatYearMonthCard(0, 'zh-CN')).toBe('一月')
    expect(formatYearMonthCard(11, 'zh-CN')).toBe('十二月')
    expect(formatYearMonthCard(0, 'en')).toBe('Jan')

    expect(formatScopeTarget('day', '2026-12-30', 2026, 'zh-CN')).toBe('12月30日')
    expect(formatScopeTarget('day', '2027-01-02', 2026, 'zh-CN')).toBe('2027年1月2日')
    expect(formatScopeLong('month', '2026-11', 'zh-CN')).toBe('2026年11月')

    expect(getWeekdayLabels('zh-CN')).toEqual(['一', '二', '三', '四', '五', '六', '日'])
    expect(formatRepeatSummary([1, 2, 3, 4, 5, 6, 7], 'zh-CN')).toBe('每日')
    expect(formatRepeatSummary([1, 2, 3, 4, 5], 'zh-CN')).toBe('工作日')
    expect(formatDateFull('2026-12-29', 'zh-CN')).toBe('2026年12月29日')
    expect(formatMonthTitle(2026, 11, 'zh-CN')).toBe('2026年12月')
    expect(formatDateWithWeekday('2026-12-29', false, 'zh-CN')).toBe('12月29日 周二')

    const zhYearMatrix = buildYearMatrix('2026-12-29', 'zh-CN')
    expect(zhYearMatrix.some(col => col.monthLabel === '12月')).toBe(true)
  })

  it('builds and injects Chinese font stylesheet link idempotently', () => {
    expect(buildChineseFontsUrl('https://journal.example.com/')).toBe(
      'https://journal.example.com/assets/fonts/chinese-fonts.css?v=1',
    )
    expect(buildChineseFontsUrl('javascript:alert(1)')).toBeNull()
    expect(buildChineseFontsUrl('')).toBeNull()

    ensureChineseFontsLoaded('https://a.example.com')
    const link = document.getElementById('bullet-chinese-fonts') as HTMLLinkElement | null
    expect(link).not.toBeNull()
    expect(link?.crossOrigin).toBe('anonymous')
    expect(link?.href).toBe('https://a.example.com/assets/fonts/chinese-fonts.css?v=1')

    // Idempotent for same URL
    ensureChineseFontsLoaded('https://a.example.com/')
    expect(document.querySelectorAll('#bullet-chinese-fonts').length).toBe(1)

    // Updates href when serverUrl changes
    ensureChineseFontsLoaded('https://b.example.com')
    expect(link?.href).toBe('https://b.example.com/assets/fonts/chinese-fonts.css?v=1')
  })
})

describe('Bilingual UI integration (zh-CN skeleton boundary & live language switching)', () => {
  let container: HTMLDivElement
  let root: Root
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    installMemoryStorage()
    localStorage.setItem('bullet.connection', JSON.stringify({ url: 'https://api.example.com', token: 'tok' }))
    localStorage.setItem(LOCALE_STORAGE_KEY, 'zh-CN')
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/events')) {
        return new Response(new ReadableStream({ start() {} }), {
          status: 200,
          headers: { 'content-type': 'text/plain' },
        })
      }
      if (url.includes('/api/context')) {
        return Response.json({ today: '2026-12-29', time_zone: 'Asia/Shanghai', user_id: 'u1' })
      }
      if (url.includes('/api/entries')) return Response.json([])
      if (url.includes('/api/badges')) return Response.json({ day: 0, week: 0, month: 0, year: 0 })
      if (url.includes('/api/focus/')) return Response.json(null)
      if (url.includes('/api/habits')) return Response.json([])
      return Response.json({})
    })
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(async () => {
    await act(async () => { root.unmount() })
    container.remove()
    vi.unstubAllGlobals()
  })

  it('preserves English skeleton in zh-CN mode and switches live between 中文 and English in Settings', async () => {
    await act(async () => { root.render(<App />) })
    await act(async () => { await Promise.resolve() })

    // 1. English skeleton preserved
    const topTabs = Array.from(container.querySelectorAll('.chromeless-tab')).map(el => el.textContent)
    expect(topTabs).toEqual(['Journal', 'Habits'])

    const navButtons = Array.from(container.querySelectorAll('.bottom-nav button')).map(el => el.textContent)
    expect(navButtons).toEqual(['Day', 'Week', 'Month', 'Year'])

    const sectionLabels = Array.from(container.querySelectorAll('.section-label')).map(el => el.textContent)
    expect(sectionLabels).toContain('Daily log')
    expect(sectionLabels).toContain('Daily focus')

    // 2. Chinese UI copy on Day view (Page 1 anchor + Page 2 Daily Focus)
    expect(document.documentElement.dataset.locale).toBe('zh-CN')
    const archiveTabs = Array.from(container.querySelectorAll('.archive-tab-label')).map(el => el.textContent)
    expect(archiveTabs).toEqual(['已完成', '已迁移', '已取消'])
    expect(container.querySelector('.focus-anchor-label')?.textContent).toBe('DAILY FOCUS')
    expect(container.querySelector('.focus-return-text')?.textContent).toBe('JOURNAL')
    expect(container.querySelector('.focus-card label')?.textContent).toBe('今天聚焦什么？')
    expect(container.querySelector<HTMLTextAreaElement>('#focus')?.placeholder).toBe('记下一个念头、焦点或复盘…')

    // 3. Switch to Habits and verify OVERVIEW/WEEK stay English while cards/headers are Chinese
    const habitsTab = Array.from(container.querySelectorAll<HTMLButtonElement>('.chromeless-tab')).find(b => b.textContent === 'Habits')!
    await act(async () => { habitsTab.click() })
    await act(async () => { await Promise.resolve() })

    expect(container.querySelector('.hl-overview-label')?.textContent).toBe('OVERVIEW')
    expect(container.querySelector('.hl-col-label')?.textContent).toBe('WEEK')
    const overviewNames = Array.from(container.querySelectorAll('.hl-overview-name')).map(el => el.textContent)
    expect(overviewNames).toEqual(['今日', '连续'])
    const weekHeaders = Array.from(container.querySelectorAll('.hl-ruler-cell span:last-child')).map(el => el.textContent)
    expect(weekHeaders).toEqual(['一', '二', '三', '四', '五', '六', '日'])
    expect(container.querySelector('.hl-new-habit-row')?.textContent).toContain('新建习惯')

    // 4. Open Settings, verify Theme + Language rows and live toggle to English
    const settingsBtn = container.querySelector<HTMLButtonElement>('.chromeless-sync-btn')!
    await act(async () => { settingsBtn.click() })

    expect(container.querySelector('.settings-topbar h2')?.textContent).toBe('连接设置')
    const settingRowLabels = Array.from(container.querySelectorAll('.settings-theme-label')).map(el => el.textContent)
    expect(settingRowLabels).toEqual(['主题', '语言'])

    const themeNames = Array.from(container.querySelectorAll('.settings-theme')[0].querySelectorAll('.theme-option')).map(el => el.textContent)
    expect(themeNames).toEqual(['Obsidian', 'Forest', 'Graphite'])

    const langButtons = Array.from(container.querySelectorAll('.settings-theme')[1].querySelectorAll<HTMLButtonElement>('.theme-option'))
    expect(langButtons.map(b => b.textContent)).toEqual(['中文', 'English'])
    expect(langButtons[0].classList.contains('is-active')).toBe(true)

    // Switch live to English
    await act(async () => { langButtons[1].click() })
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('en')
    expect(document.documentElement.dataset.locale).toBe('en')
    expect(container.querySelector('.settings-topbar h2')?.textContent).toBe('Connection')
    const updatedRowLabels = Array.from(container.querySelectorAll('.settings-theme-label')).map(el => el.textContent)
    expect(updatedRowLabels).toEqual(['Theme', 'Language'])
    expect(langButtons[1].classList.contains('is-active')).toBe(true)

    // Switch back to Journal to verify mirror English skeleton JOURNAL on Page 2
    const journalTab = Array.from(container.querySelectorAll<HTMLButtonElement>('.chromeless-tab')).find(b => b.textContent === 'Journal')!
    await act(async () => { journalTab.click() })
    expect(container.querySelector('.focus-return-text')?.textContent).toBe('JOURNAL')
    expect(container.querySelector('.focus-card label')?.textContent).toBe("What's my focus today?")

    // Chinese font stylesheet remains loaded in en mode (unicode-range loads CJK on demand)
    const fontLink = document.getElementById('bullet-chinese-fonts') as HTMLLinkElement | null
    expect(fontLink?.href).toBe('https://api.example.com/assets/fonts/chinese-fonts.css?v=1')
  })

  it('uses 迁移 copy, swapped header hierarchy, dot-separated footer, and in-drawer dark mini-calendar with zero native selects in zh-CN', async () => {
    const migrateBodies: Array<Record<string, unknown>> = []
    const sampleEntry = {
      id: 'zh-m1',
      user_id: 'u1',
      type: 'task',
      status: 'open',
      title: '准备年度复盘与下月重点计划',
      content_md: '',
      scope: 'day',
      scope_key: '2026-12-29',
      parent_id: null,
      sort_order: 0,
      migrated_from: null,
      archived: 0,
      deleted_at: null,
      version: 1,
      created_at: 0,
      updated_at: 0,
      completed_at: null,
      children: [],
    }
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/api/events')) {
        return new Response(new ReadableStream({ start() {} }), {
          status: 200,
          headers: { 'content-type': 'text/plain' },
        })
      }
      if (url.includes('/api/context')) {
        return Response.json({ today: '2026-12-29', time_zone: 'Asia/Shanghai', user_id: 'u1' })
      }
      if (url.includes('/api/entries/zh-m1/migrate') && init?.method === 'POST') {
        migrateBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
        return Response.json({ ok: true })
      }
      if (url.includes('/api/entries')) return Response.json([sampleEntry])
      if (url.includes('/api/badges')) return Response.json({ day: 1, week: 0, month: 0, year: 0 })
      if (url.includes('/api/focus/')) return Response.json(null)
      if (url.includes('/api/habits')) return Response.json([])
      return Response.json({})
    })

    await act(async () => { root.render(<App />) })
    await act(async () => { await Promise.resolve() })

    // Open Move drawer via swipe Migrate action (aria-label = 迁移)
    const row = container.querySelector<HTMLElement>('[data-entry-id="zh-m1"] .gesture-row')!
    await act(async () => {
      row.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, clientX: 260, clientY: 10, pointerId: 1, isPrimary: true }))
      document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, button: 0, clientX: 180, clientY: 10, pointerId: 1, isPrimary: true }))
      document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, clientX: 180, clientY: 10, pointerId: 1, isPrimary: true }))
    })
    const migrateBtn = container.querySelector<HTMLButtonElement>('[data-entry-id="zh-m1"] .swipe-actions-right .action-migrate')!
    expect(migrateBtn.getAttribute('aria-label')).toBe('迁移')
    await act(async () => { migrateBtn.click() })

    const modal = container.querySelector<HTMLElement>('.migrate-modal')!
    expect(modal).not.toBeNull()
    expect(modal.querySelectorAll('select')).toHaveLength(0)

    // Swapped header hierarchy: small sans eyebrow '迁移' above large serif entry title
    expect(modal.querySelector('.migrate-eyebrow')?.textContent).toBe('迁移')
    expect(modal.querySelector('h2.migrate-entry-title')?.textContent).toBe('准备年度复盘与下月重点计划')

    // Unified borderless bottom bar: left dot-separated date (default next day 2026-12-30), right '迁移'
    const dateTrigger = () => modal.querySelector<HTMLButtonElement>('.migrate-date-trigger')!
    const applyBtn = () => modal.querySelector<HTMLButtonElement>('.migrate-date-apply')!
    expect(dateTrigger().textContent).toBe('2026 · 12 · 30 · 周三')
    expect(applyBtn().textContent).toBe('迁移')

    // Open custom dark mini-calendar
    await act(async () => { dateTrigger().click() })
    expect(modal.querySelector('[data-migrate-view="calendar"]')).not.toBeNull()
    expect(modal.querySelector('.migrate-cal-back')?.textContent).toBe('返回')
    expect(modal.querySelector('.migrate-cal-title')?.textContent).toBe('选择日期')
    expect(modal.querySelector('.migrate-cal-today')?.textContent).toBe('今天')
    expect(modal.querySelector('.migrate-cal-month-label')?.textContent).toBe('2026 · 12')
    expect(Array.from(modal.querySelectorAll('.migrate-cal-weekdays span')).map(el => el.textContent))
      .toEqual(['一', '二', '三', '四', '五', '六', '日'])
    expect(modal.querySelector('[data-calendar-date="2026-12-29"] .migrate-cal-today-dot')).not.toBeNull()
    expect(modal.querySelector('[data-calendar-date="2026-12-30"]')?.classList.contains('is-selected')).toBe(true)

    // Cross-year step to next month (2027 · 01) and pick 2027-01-05 -> footer updates in real time
    await act(async () => { modal.querySelector<HTMLButtonElement>('[aria-label="下个月"]')!.click() })
    expect(modal.querySelector('.migrate-cal-month-label')?.textContent).toBe('2027 · 01')
    await act(async () => { modal.querySelector<HTMLButtonElement>('[data-calendar-date="2027-01-05"]')!.click() })
    expect(modal.querySelector('[data-calendar-date="2027-01-05"]')?.classList.contains('is-selected')).toBe(true)
    expect(dateTrigger().textContent).toBe('2027 · 1 · 5 · 周二')

    // Back to main view preserves the selected date in the shared footer
    await act(async () => { modal.querySelector<HTMLButtonElement>('.migrate-cal-back')!.click() })
    expect(modal.querySelector('[data-migrate-view="main"]')).not.toBeNull()
    expect(dateTrigger().textContent).toBe('2027 · 1 · 5 · 周二')

    // Re-open calendar, click 今天 -> jumps back to 2026 · 12 and selects today (2026-12-29)
    await act(async () => { dateTrigger().click() })
    await act(async () => { modal.querySelector<HTMLButtonElement>('.migrate-cal-today')!.click() })
    expect(modal.querySelector('.migrate-cal-month-label')?.textContent).toBe('2026 · 12')
    expect(dateTrigger().textContent).toBe('2026 · 12 · 29 · 周二')

    // Select 2026-12-31 and click bottom-right 迁移 directly from calendar view
    await act(async () => { modal.querySelector<HTMLButtonElement>('[data-calendar-date="2026-12-31"]')!.click() })
    expect(dateTrigger().textContent).toBe('2026 · 12 · 31 · 周四')
    await act(async () => { applyBtn().click() })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 320)) })
    expect(migrateBodies).toEqual([{ scope: 'day', scope_key: '2026-12-31' }])
  })
})
