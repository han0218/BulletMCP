import { X } from 'lucide-react'
import { useEffect, useEffectEvent, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import pkg from '../package.json'
import {
  checkForAppUpdate,
  downloadAndInstallUpdate,
  formatBytes,
  getLocalAppVersion,
  isAndroidUpdaterSupported,
  type AppVersionInfo,
  type AvailableUpdate,
  type DownloadProgress,
  type UpdateCheckResult,
} from './appUpdater'
import { BottomDrawer, type BottomDrawerHandle } from './BottomDrawer'
import { LOCALES, useI18n } from './lib/i18n'
import type { Api } from './lib/storage'
import { THEMES, type ThemeId } from './lib/theme'
import type { Connection } from './lib/types'

const FALLBACK_APP_VERSION = pkg.version

export type UpdateCheckOutcome =
  | { stale: true }
  | { stale: false; result: UpdateCheckResult }
  | { stale: false; error: unknown }

export function useAppUpdater(api: Api | null, connected: boolean, authError: boolean) {
  const [localAppVersion, setLocalAppVersion] = useState<AppVersionInfo | null>(null)
  const [availableUpdate, setAvailableUpdate] = useState<AvailableUpdate | null>(null)
  const [updateModalOpen, setUpdateModalOpen] = useState(false)
  const dismissedUpdateCodeRef = useRef<number | null>(null)
  const checkedUpdateConnectionRef = useRef<string | null>(null)
  const updateCheckSeqRef = useRef(0)

  const runUpdateCheck = async (
    targetApi: Api,
    mode: 'auto' | 'manual',
  ): Promise<UpdateCheckOutcome> => {
    const seq = ++updateCheckSeqRef.current
    const checkKey = `${targetApi.connection.url.replace(/\/$/, '')}|${targetApi.connection.token}`
    try {
      const result = await checkForAppUpdate(targetApi)
      if (updateCheckSeqRef.current !== seq) return { stale: true }
      if (result.status === 'up_to_date' || result.status === 'available') {
        checkedUpdateConnectionRef.current = checkKey
        setLocalAppVersion(result.local)
      }
      if (result.status === 'available') {
        if (mode === 'manual' || dismissedUpdateCodeRef.current !== result.update.versionCode) {
          setAvailableUpdate(result.update)
          setUpdateModalOpen(true)
        }
      }
      return { stale: false, result }
    } catch (error) {
      if (updateCheckSeqRef.current !== seq) return { stale: true }
      return { stale: false, error }
    }
  }

  useEffect(() => {
    if (!isAndroidUpdaterSupported()) return
    let active = true
    void getLocalAppVersion()
      .then(info => { if (active && info) setLocalAppVersion(info) })
      .catch(() => {})
    return () => { active = false }
  }, [])

  useEffect(() => {
    if (!isAndroidUpdaterSupported() || !api || !connected || authError) return
    const checkKey = `${api.connection.url.replace(/\/$/, '')}|${api.connection.token}`
    if (checkedUpdateConnectionRef.current === checkKey) return
    void runUpdateCheck(api, 'auto')
    return () => { updateCheckSeqRef.current += 1 }
  }, [api, connected, authError])

  const resetForConnectionChange = () => {
    updateCheckSeqRef.current += 1
    checkedUpdateConnectionRef.current = null
  }

  const dismissUpdateModal = () => {
    if (availableUpdate) {
      dismissedUpdateCodeRef.current = availableUpdate.versionCode
    }
    setUpdateModalOpen(false)
  }

  return {
    localAppVersion,
    setLocalAppVersion,
    availableUpdate,
    updateModalOpen,
    runUpdateCheck,
    resetForConnectionChange,
    dismissUpdateModal,
  }
}

const handledEscapeEvents = new WeakSet<Event>()

export function Modal({ children, onClose }: { children: ReactNode; onClose: () => void }) {
  const { t } = useI18n()
  const closeRef = useRef<HTMLButtonElement>(null)
  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.isComposing || handledEscapeEvents.has(event)) return
    const topClose = Array.from(document.querySelectorAll<HTMLButtonElement>('.modal-close, [data-modal-close]')).at(-1)
    if (!closeRef.current || topClose !== closeRef.current) return
    handledEscapeEvents.add(event)
    event.preventDefault()
    onClose()
  })
  useEffect(() => {
    document.addEventListener('keydown', onKeyDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [])
  return (
    <div className="overlay modal-overlay" onClick={onClose}>
      <div className="modal" onClick={event => event.stopPropagation()}>
        <button ref={closeRef} type="button" className="modal-close" data-skip-blur-save onClick={onClose} aria-label={t.closeAria}>
          <X />
        </button>
        {children}
      </div>
    </div>
  )
}

type ManualCheckState =
  | { kind: 'idle' }
  | { kind: 'checking' }
  | { kind: 'up_to_date' }
  | { kind: 'available'; version: string }
  | { kind: 'unsupported' }
  | { kind: 'error'; message: string }

export function SettingsDrawer({
  initial,
  api,
  connected,
  authError,
  syncError,
  theme,
  onSelectTheme,
  onSyncNow,
  appVersion,
  onVersionLoaded,
  onCheckUpdates,
  onClose,
  onSave,
}: {
  initial: Connection | null
  api: Api | null
  connected: boolean
  authError: boolean
  syncError: string
  theme: ThemeId
  onSelectTheme: (theme: ThemeId) => void
  onSyncNow: () => Promise<void>
  appVersion: AppVersionInfo | null
  onVersionLoaded: (info: AppVersionInfo) => void
  onCheckUpdates: (targetApi: Api) => Promise<UpdateCheckOutcome>
  onClose: () => void
  onSave: (value: Connection) => void
}) {
  const { locale, setLocale, t } = useI18n()
  const [url, setUrl] = useState(initial?.url ?? window.location.origin)
  const [token, setToken] = useState(initial?.token ?? '')
  const [syncing, setSyncing] = useState(false)
  const [checkState, setCheckState] = useState<ManualCheckState>({ kind: 'idle' })
  const updaterSupported = isAndroidUpdaterSupported()
  const mountedRef = useRef(true)
  const drawerRef = useRef<BottomDrawerHandle>(null)
  const statusText = authError ? t.syncTokenRequired : !navigator.onLine ? t.syncOffline : syncError ? t.syncIssue : connected ? t.syncSynced : t.syncConnecting

  const handleSyncNow = () => {
    if (!api || syncing) return
    setSyncing(true)
    void onSyncNow().finally(() => {
      if (mountedRef.current) setSyncing(false)
    })
  }

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  useEffect(() => {
    if (!updaterSupported || appVersion) return
    let active = true
    void getLocalAppVersion()
      .then(info => { if (active && info) onVersionLoaded(info) })
      .catch(() => {})
    return () => { active = false }
  }, [updaterSupported, appVersion, onVersionLoaded])

  const handleCheckUpdates = () => {
    if (!api || checkState.kind === 'checking') return
    if (!updaterSupported) {
      setCheckState({ kind: 'unsupported' })
      return
    }
    setCheckState({ kind: 'checking' })
    void onCheckUpdates(api)
      .then(outcome => {
        if (!mountedRef.current) return
        if (outcome.stale) {
          setCheckState(current => (current.kind === 'checking' ? { kind: 'idle' } : current))
          return
        }
        if ('error' in outcome) {
          setCheckState({
            kind: 'error',
            message: outcome.error instanceof Error ? outcome.error.message : t.settingsCheckUpdatesError,
          })
          return
        }
        const { result } = outcome
        if (result.status === 'unsupported') {
          setCheckState({ kind: 'unsupported' })
          return
        }
        if (result.status === 'available') {
          setCheckState({ kind: 'available', version: result.update.version })
        } else {
          setCheckState({ kind: 'up_to_date' })
        }
      })
  }

  const displayVersion = appVersion ? `v${appVersion.versionName}` : `v${FALLBACK_APP_VERSION}`

  return (
    <BottomDrawer ref={drawerRef} className="settings-drawer" hideCloseButton srCloseButton onClose={onClose}>
      <div className="drawer-topbar is-symmetric settings-topbar">
        <button type="button" className="drawer-text-cancel" onClick={() => drawerRef.current?.requestClose()}>{t.cancelButton}</button>
        <h2 className="drawer-title-serif">{t.settingsTitle}</h2>
        <button type="submit" form="connection-form" className="drawer-text-action">{t.saveButton}</button>
      </div>
      <p className="muted settings-intro">{t.settingsIntro}</p>
      <div className="settings-status-row">
        <span className="settings-status-meta">
          <span className={connected && !authError && !syncError ? 'dot online' : 'dot'} aria-hidden="true" />
          <span>{statusText}</span>
        </span>
        <button type="button" className="drawer-text-action settings-sync-btn" disabled={!api || syncing} onClick={handleSyncNow}>
          {syncing ? t.settingsSyncing : t.settingsSyncNow}
        </button>
      </div>
      <form
        id="connection-form"
        className="editorial-form settings-form"
        onSubmit={event => {
          event.preventDefault()
          onSave({ url, token })
          drawerRef.current?.close()
        }}
      >
        <label className="editorial-field">
          {t.settingsServerAddress}
          <input type="url" value={url} onChange={event => setUrl(event.target.value)} required />
        </label>
        <label className="editorial-field">
          {t.settingsApiToken}
          <input type="password" placeholder={t.settingsApiTokenPlaceholder} value={token} onChange={event => setToken(event.target.value)} />
        </label>
      </form>
      <section className="settings-theme" aria-label={t.settingsTheme}>
        <div className="settings-theme-row">
          <span className="settings-theme-label">{t.settingsTheme}</span>
          <div className="theme-options" role="radiogroup" aria-label={t.settingsThemeAria}>
            {THEMES.map((option, idx) => {
              const active = theme === option.id
              return (
                <span key={option.id} className="theme-option-group">
                  {idx > 0 && <span className="theme-sep" aria-hidden="true">/</span>}
                  <button
                    type="button"
                    role="radio"
                    aria-checked={active}
                    className={`theme-option${active ? ' is-active' : ''}`}
                    onClick={() => onSelectTheme(option.id)}
                  >
                    {option.label}
                  </button>
                </span>
              )
            })}
          </div>
        </div>
      </section>
      <section className="settings-theme" aria-label={t.settingsLanguage}>
        <div className="settings-theme-row">
          <span className="settings-theme-label">{t.settingsLanguage}</span>
          <div className="theme-options" role="radiogroup" aria-label={t.settingsLanguage}>
            {LOCALES.map((option, idx) => {
              const active = locale === option.id
              return (
                <span key={option.id} className="theme-option-group">
                  {idx > 0 && <span className="theme-sep" aria-hidden="true">/</span>}
                  <button
                    type="button"
                    role="radio"
                    aria-checked={active}
                    className={`theme-option${active ? ' is-active' : ''}`}
                    onClick={() => setLocale(option.id)}
                  >
                    {option.label}
                  </button>
                </span>
              )
            })}
          </div>
        </div>
      </section>
      <section className="settings-update" aria-label={t.settingsAppUpdatesAria}>
        <div className="settings-update-row">
          <div className="settings-version-meta">
            <span className="settings-version-label">{t.settingsVersion}</span>
            <span className="settings-version-num">{displayVersion}</span>
          </div>
          <button
            type="button"
            className="drawer-text-action settings-update-btn"
            disabled={!api || checkState.kind === 'checking'}
            onClick={handleCheckUpdates}
          >
            {checkState.kind === 'checking' ? t.settingsCheckingUpdates : t.settingsCheckUpdates}
          </button>
        </div>
        {checkState.kind === 'up_to_date' && <p className="update-status is-ok">{t.settingsUpToDate}</p>}
        {checkState.kind === 'available' && <p className="update-status is-available">{t.settingsVersionAvailable(checkState.version)}</p>}
        {checkState.kind === 'unsupported' && <p className="update-status is-muted">{t.settingsUpdatesAndroidOnly}</p>}
        {checkState.kind === 'error' && <p className="error" role="alert">{checkState.message}</p>}
      </section>
    </BottomDrawer>
  )
}

export function UpdateModal({
  api,
  update,
  onClose,
}: {
  api: Api
  update: AvailableUpdate
  onClose: () => void
}) {
  const { t } = useI18n()
  const [downloading, setDownloading] = useState(false)
  const [progress, setProgress] = useState<DownloadProgress | null>(null)
  const [permissionRequired, setPermissionRequired] = useState(false)
  const [installerOpened, setInstallerOpened] = useState(false)
  const [error, setError] = useState('')
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const startDownload = () => {
    if (downloading) return
    setDownloading(true)
    setError('')
    setPermissionRequired(false)
    setInstallerOpened(false)
    setProgress({ received: 0, total: update.size, percent: 0 })
    void downloadAndInstallUpdate(api, update, next => {
      if (mountedRef.current) setProgress(next)
    })
      .then(result => {
        if (!mountedRef.current) return
        if (result.status === 'permission_required') {
          setPermissionRequired(true)
        } else {
          setInstallerOpened(true)
        }
      })
      .catch(err => {
        if (!mountedRef.current) return
        setError(err instanceof Error ? err.message : t.updateInstallError)
      })
      .finally(() => {
        if (mountedRef.current) setDownloading(false)
      })
  }

  const pct = progress && progress.percent >= 0 ? Math.min(100, Math.max(0, progress.percent)) : null

  return (
    <Modal onClose={() => { if (!downloading) onClose() }}>
      <div className="update-modal">
        <p className="eyebrow">{t.updateEyebrow}</p>
        <h2>{t.settingsVersionAvailable(update.version)}</h2>
        <p className="muted update-meta">
          v{update.localVersionName} → v{update.version} · {formatBytes(update.size)}
        </p>
        {update.notes && <p className="update-notes">{update.notes}</p>}
        {(downloading || progress) && (
          <div className="update-progress" aria-live="polite">
            <div className="update-progress-head">
              <span>{downloading ? t.updateDownloading : installerOpened ? t.updateVerified : permissionRequired ? t.updateVerified : t.updateStatus}</span>
              <span>
                {pct !== null ? `${pct}%` : ''}
                {progress && progress.total > 0
                  ? ` · ${formatBytes(progress.received)} / ${formatBytes(progress.total)}`
                  : progress && progress.received > 0
                    ? ` · ${formatBytes(progress.received)}`
                    : ''}
              </span>
            </div>
            <div className="update-progress-track" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct ?? undefined}>
              <div className={`update-progress-fill${pct === null ? ' is-indeterminate' : ''}`} style={pct !== null ? { width: `${pct}%` } : undefined} />
            </div>
          </div>
        )}
        {permissionRequired && (
          <div className="update-callout" role="status">
            <strong>{t.updateAllowUnknownTitle}</strong>
            <p>{t.updateAllowUnknownBody}</p>
          </div>
        )}
        {installerOpened && <p className="update-status is-ok" role="status">{t.updateInstallerOpened}</p>}
        {error && <p className="error" role="alert">{error}</p>}
        <div className="reassign-actions update-actions">
          <button type="button" className="outlined" disabled={downloading} onClick={onClose}>{t.updateLater}</button>
          <button type="button" className="primary" disabled={downloading} onClick={startDownload}>
            {downloading ? t.updateDownloadingBtn : t.updateNow}
          </button>
        </div>
      </div>
    </Modal>
  )
}
