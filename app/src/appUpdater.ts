import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'
import type { Api } from './lib/storage'

export interface AppVersionInfo {
  versionName: string
  versionCode: number
}

export interface DownloadProgress {
  received: number
  total: number
  percent: number
}

export interface InstallResult {
  status: 'installing' | 'permission_required'
}

export interface AppUpdaterNativePlugin {
  getAppVersion(): Promise<AppVersionInfo>
  downloadAndInstall(options: {
    url: string
    token?: string
    expectedSha256: string
    expectedSize?: number
    version: string
  }): Promise<InstallResult>
  addListener(
    eventName: 'downloadProgress',
    listenerFunc: (event: DownloadProgress) => void,
  ): Promise<PluginListenerHandle>
}

export type RemoteUpdateResponse =
  | { available: false }
  | {
      available: true
      version: string
      versionCode: number
      sha256: string
      size: number
      notes: string
      publishedAt: string
    }

export interface AvailableUpdate {
  version: string
  versionCode: number
  sha256: string
  size: number
  notes: string
  publishedAt: string
  localVersionName: string
  localVersionCode: number
}

export type UpdateCheckResult =
  | { status: 'unsupported' }
  | { status: 'up_to_date'; local: AppVersionInfo }
  | { status: 'available'; local: AppVersionInfo; update: AvailableUpdate }

const defaultPlugin = registerPlugin<AppUpdaterNativePlugin>('AppUpdater')
let activePlugin: AppUpdaterNativePlugin = defaultPlugin

export function setAppUpdaterPluginForTests(plugin: AppUpdaterNativePlugin | null) {
  activePlugin = plugin ?? defaultPlugin
}

export function isAndroidUpdaterSupported(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android'
}

export async function getLocalAppVersion(): Promise<AppVersionInfo | null> {
  if (!isAndroidUpdaterSupported()) return null
  const info = await activePlugin.getAppVersion()
  return {
    versionName: String(info.versionName ?? ''),
    versionCode: Number(info.versionCode ?? 0),
  }
}

export function isUpdateAvailable(
  remote: RemoteUpdateResponse,
  local: AppVersionInfo,
): remote is Extract<RemoteUpdateResponse, { available: true }> {
  return remote.available === true && Number.isFinite(remote.versionCode) && remote.versionCode > local.versionCode
}

export type UpdateChannel = 'beta' | 'stable'

export function getUpdateChannel(raw: unknown = import.meta.env.VITE_UPDATE_CHANNEL): UpdateChannel {
  const normalized = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  return normalized === 'stable' ? 'stable' : 'beta'
}

export async function checkForAppUpdate(
  api: Api,
  channel: UpdateChannel = getUpdateChannel(),
): Promise<UpdateCheckResult> {
  if (!isAndroidUpdaterSupported()) return { status: 'unsupported' }
  const local = await getLocalAppVersion()
  if (!local) return { status: 'unsupported' }
  const params = new URLSearchParams({ channel })
  const remote = await api.request<RemoteUpdateResponse>(`/api/app/update?${params.toString()}`)
  if (isUpdateAvailable(remote, local)) {
    return {
      status: 'available',
      local,
      update: {
        version: remote.version,
        versionCode: remote.versionCode,
        sha256: remote.sha256,
        size: remote.size,
        notes: remote.notes,
        publishedAt: remote.publishedAt,
        localVersionName: local.versionName,
        localVersionCode: local.versionCode,
      },
    }
  }
  return { status: 'up_to_date', local }
}

export async function downloadAndInstallUpdate(
  api: Api,
  update: Pick<AvailableUpdate, 'sha256' | 'version'> & { size?: number },
  onProgress?: (progress: DownloadProgress) => void,
  channel: UpdateChannel = getUpdateChannel(),
): Promise<InstallResult> {
  if (!isAndroidUpdaterSupported()) {
    throw new Error('In-app updates are only supported on Android')
  }
  let handle: PluginListenerHandle | undefined
  if (onProgress) {
    handle = await activePlugin.addListener('downloadProgress', progress => {
      onProgress({
        received: Number(progress.received ?? 0),
        total: Number(progress.total ?? -1),
        percent: Number(progress.percent ?? -1),
      })
    })
  }
  try {
    const baseUrl = api.connection.url.replace(/\/$/, '')
    const params = new URLSearchParams({ sha256: update.sha256, channel })
    return await activePlugin.downloadAndInstall({
      url: `${baseUrl}/api/app/update/apk?${params.toString()}`,
      ...(api.connection.token ? { token: api.connection.token } : {}),
      expectedSha256: update.sha256,
      ...(typeof update.size === 'number' && Number.isFinite(update.size) && update.size > 0 ? { expectedSize: update.size } : {}),
      version: update.version,
    })
  } finally {
    await handle?.remove()
  }
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let index = 0
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024
    index++
  }
  return index === 0 ? `${Math.round(value)} ${units[index]}` : `${value.toFixed(1)} ${units[index]}`
}
