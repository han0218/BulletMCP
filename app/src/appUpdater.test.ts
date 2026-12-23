import { Capacitor } from '@capacitor/core'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  checkForAppUpdate,
  downloadAndInstallUpdate,
  formatBytes,
  getLocalAppVersion,
  getUpdateChannel,
  isAndroidUpdaterSupported,
  setAppUpdaterPluginForTests,
  type AppUpdaterNativePlugin,
  type DownloadProgress,
} from './appUpdater'
import { Api } from './lib/storage'

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })

afterEach(() => {
  setAppUpdaterPluginForTests(null)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('appUpdater', () => {
  it('safely skips on non-Android / web platforms without network calls', async () => {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(false)
    vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('web')
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    expect(isAndroidUpdaterSupported()).toBe(false)
    expect(await getLocalAppVersion()).toBeNull()

    const api = new Api({ url: 'https://bullet.example.com', token: 'secret' })
    expect(await checkForAppUpdate(api)).toEqual({ status: 'unsupported' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('compares remote versionCode against local versionCode on native Android', async () => {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true)
    vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android')

    const plugin: AppUpdaterNativePlugin = {
      getAppVersion: vi.fn(async () => ({ versionName: '1.3.0', versionCode: 6 })),
      downloadAndInstall: vi.fn(async () => ({ status: 'installing' as const })),
      addListener: vi.fn(async () => ({ remove: vi.fn(async () => {}) })),
    }
    setAppUpdaterPluginForTests(plugin)

    const api = new Api({ url: 'https://bullet.example.com/', token: 'tok' })

    // No release published
    vi.stubGlobal('fetch', vi.fn(async () => json({ available: false })))
    expect(await checkForAppUpdate(api)).toEqual({
      status: 'up_to_date',
      local: { versionName: '1.3.0', versionCode: 6 },
    })

    // Same versionCode -> up to date
    vi.stubGlobal('fetch', vi.fn(async () => json({
      available: true,
      version: '1.3.0',
      versionCode: 6,
      sha256: 'a'.repeat(64),
      size: 1024,
      notes: '',
      publishedAt: '2026-12-22T00:00:00Z',
    })))
    expect(await checkForAppUpdate(api)).toEqual({
      status: 'up_to_date',
      local: { versionName: '1.3.0', versionCode: 6 },
    })

    // Newer versionCode -> available
    vi.stubGlobal('fetch', vi.fn(async () => json({
      available: true,
      version: '1.4.0',
      versionCode: 7,
      sha256: 'b'.repeat(64),
      size: 10_485_760,
      notes: 'Added in-app update',
      publishedAt: '2026-12-22T01:00:00Z',
    })))
    expect(await checkForAppUpdate(api)).toEqual({
      status: 'available',
      local: { versionName: '1.3.0', versionCode: 6 },
      update: {
        version: '1.4.0',
        versionCode: 7,
        sha256: 'b'.repeat(64),
        size: 10_485_760,
        notes: 'Added in-app update',
        publishedAt: '2026-12-22T01:00:00Z',
        localVersionName: '1.3.0',
        localVersionCode: 6,
      },
    })
  })

  it('streams download progress, passes token & sha256, and cleans up listener', async () => {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true)
    vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android')

    const remove = vi.fn(async () => {})
    let emit: ((event: DownloadProgress) => void) | undefined
    const downloadAndInstall = vi.fn(async () => {
      emit?.({ received: 512, total: 1024, percent: 50 })
      emit?.({ received: 1024, total: 1024, percent: 100 })
      return { status: 'permission_required' as const }
    })

    setAppUpdaterPluginForTests({
      getAppVersion: vi.fn(async () => ({ versionName: '1.3.0', versionCode: 6 })),
      downloadAndInstall,
      addListener: vi.fn(async (_event, listener) => {
        emit = listener
        return { remove }
      }),
    })

    const api = new Api({ url: 'https://bullet.example.com/', token: 'my-token' })
    const seen: DownloadProgress[] = []
    const result = await downloadAndInstallUpdate(
      api,
      { version: '1.4.0', sha256: 'c'.repeat(64), size: 1024 },
      progress => seen.push(progress),
    )

    expect(result).toEqual({ status: 'permission_required' })
    expect(downloadAndInstall).toHaveBeenCalledWith({
      url: `https://bullet.example.com/api/app/update/apk?sha256=${'c'.repeat(64)}&channel=beta`,
      token: 'my-token',
      expectedSha256: 'c'.repeat(64),
      expectedSize: 1024,
      version: '1.4.0',
    })
    expect(seen).toEqual([
      { received: 512, total: 1024, percent: 50 },
      { received: 1024, total: 1024, percent: 100 },
    ])
    expect(remove).toHaveBeenCalledTimes(1)
    expect(formatBytes(10_485_760)).toBe('10.0 MB')
  })

  it('resolves update channel from VITE_UPDATE_CHANNEL and passes ?channel= to check and download', async () => {
    expect(getUpdateChannel(undefined)).toBe('beta')
    expect(getUpdateChannel('')).toBe('beta')
    expect(getUpdateChannel('unknown')).toBe('beta')
    expect(getUpdateChannel('beta')).toBe('beta')
    expect(getUpdateChannel('stable')).toBe('stable')
    expect(getUpdateChannel(' STABLE ')).toBe('stable')

    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true)
    vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android')
    vi.stubEnv('VITE_UPDATE_CHANNEL', 'stable')

    const downloadAndInstall = vi.fn(async () => ({ status: 'installing' as const }))
    setAppUpdaterPluginForTests({
      getAppVersion: vi.fn(async () => ({ versionName: '1.4.0', versionCode: 7 })),
      downloadAndInstall,
      addListener: vi.fn(async () => ({ remove: vi.fn(async () => {}) })),
    })

    const fetchMock = vi.fn(async () => json({ available: false }))
    vi.stubGlobal('fetch', fetchMock)

    const api = new Api({ url: 'https://bullet.example.com/', token: 'tok' })
    await checkForAppUpdate(api)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect((fetchMock.mock.calls[0] as unknown as [string])[0]).toBe('https://bullet.example.com/api/app/update?channel=stable')

    await downloadAndInstallUpdate(api, { version: '1.5.0', sha256: 'd'.repeat(64), size: 2048 })
    expect(downloadAndInstall).toHaveBeenCalledWith({
      url: `https://bullet.example.com/api/app/update/apk?sha256=${'d'.repeat(64)}&channel=stable`,
      token: 'tok',
      expectedSha256: 'd'.repeat(64),
      expectedSize: 2048,
      version: '1.5.0',
    })

    // Explicit channel override works regardless of env var
    fetchMock.mockClear()
    await checkForAppUpdate(api, 'beta')
    expect((fetchMock.mock.calls[0] as unknown as [string])[0]).toBe('https://bullet.example.com/api/app/update?channel=beta')
  })
})
