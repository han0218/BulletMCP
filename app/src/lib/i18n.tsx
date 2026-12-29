import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import type { EntryType } from './types'

export type Locale = 'zh-CN' | 'en'

export interface LocaleOption {
  id: Locale
  label: string
}

export const LOCALE_STORAGE_KEY = 'bullet.locale'

export const LOCALES: readonly LocaleOption[] = [
  { id: 'zh-CN', label: '中文' },
  { id: 'en', label: 'English' },
] as const

export function isLocale(value: unknown): value is Locale {
  return value === 'zh-CN' || value === 'en'
}

export function detectSystemLocale(language?: string | null): Locale {
  const raw = language ?? (typeof navigator !== 'undefined' ? navigator.language : '')
  if (typeof raw === 'string' && raw.trim().toLowerCase().startsWith('zh')) {
    return 'zh-CN'
  }
  return 'en'
}

export function loadLocale(): Locale {
  try {
    const saved = localStorage.getItem(LOCALE_STORAGE_KEY)
    if (isLocale(saved)) return saved
  } catch {
    // Ignore storage access errors.
  }
  return detectSystemLocale()
}

export function saveLocale(locale: Locale): void {
  try {
    localStorage.setItem(LOCALE_STORAGE_KEY, locale)
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

export function applyLocale(locale: Locale): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  root.lang = locale
  root.dataset.locale = locale
}

export interface Messages {
  // Navigation & Topbar (Journal/Habits & Day/Week/Month/Year stay English as skeleton)
  viewsAria: string
  connectionSettingsAria: string
  settingsButton: string
  dismissAria: string
  closeAria: string

  // Sync status
  syncTokenRequired: string
  syncOffline: string
  syncIssue: string
  syncSynced: string
  syncConnecting: string
  authRejectedNotice: string
  legacyPendingNotice: (count: number) => string
  legacySyncToAccount: string
  legacyDiscard: string

  // Masthead & Timeline
  todayButton: string
  weekTodayTag: string
  weekSubtitle: string
  monthSubtitle: string
  yearSubtitle: string
  openYearMonth: (label: string) => string
  newEntry: string

  // Archive Bar & Entry List
  archivedEntriesAria: string
  toggleArchivedAria: (count: number) => string
  archiveCompleted: string
  archiveMoved: string
  archiveCancelled: string
  swipeComplete: string
  swipeCancel: string
  swipeRestore: string
  swipeDelete: string
  swipeMigrate: string
  markTargetDeleted: string
  markMovedForward: string
  markReopenSub: string
  markCompleteSub: string
  markCompleteTask: string
  markReopenTask: string
  forwardedDeleted: string
  expandSubEntries: (expanded: boolean, count: number) => string
  entryDeletedToast: string
  undo: string

  // Daily Focus
  focusQuestion: string
  focusPlaceholder: string
  focusReturnHint: string
  focusOpenAria: string
  focusReturnAria: string
  focusSaveError: string
  focusRetry: string
  focusDraftStorageUnavailable: string
  focusConflictTitle: string
  focusConflictBody: string
  focusOverwrite: string
  focusLoadLatest: string

  // Entry Types & Drawers (NewEntry / Detail)
  entryTypeLabel: (type: EntryType) => string
  titleAria: string
  noteAria: string
  newEntryTitlePlaceholder: string
  notePlaceholder: string
  subEntriesLabel: string
  removeSubEntryAria: (title: string) => string
  addSubEntryPlaceholder: string
  addButton: string
  addingButton: string
  retryButton: string
  doneButton: string
  cancelButton: string
  saveButton: string
  savingButton: string
  savedButton: string
  detailLoadError: string
  detailSaveError: string
  detailChangeTypeError: string
  detailUpdateSubError: string
  detailAddSubError: string
  detailDraftStorageUnavailable: string
  detailConflictTitle: string
  detailConflictBody: string
  entryPartialSubError: (msg: string) => string
  genericError: string

  // Move Forward / Reassign / Delete Cascade
  moveForwardTitle: string
  moveForwardEyebrow: string
  moveNextDay: string
  moveTimeScaleAria: string
  moveTabLabel: (tab: 'week' | 'month' | 'year') => string
  movePrevWeekAria: string
  moveNextWeekAria: string
  movePrevMonthAria: string
  moveNextMonthAria: string
  movePrevYearAria: string
  moveNextYearAria: string
  moveAllWeek: string
  moveAllMonth: string
  moveAllYear: string
  moveTagCurrent: string
  moveTagOrigin: string
  moveTagToday: string
  moveDaysBtn: string
  moveChooseDayInMonthAria: (monthName: string, year: number) => string
  moveBackToYear: (year: number) => string
  moveChooseDate: string
  moveCalendarBack: string
  moveOpenCalendarAria: string
  moveApply: string
  moveAlreadyOnDate: string
  reassignHeadingReturnOpen: string
  reassignHeadingReturnClosed: string
  reassignHeadingNewOpen: string
  reassignHeadingNewClosed: string
  reassignDescReturnOpen: (title: string, current: string, next: string) => string
  reassignDescReturnCompleted: (title: string, current: string, next: string) => string
  reassignDescReturnCancelled: (title: string, current: string, next: string) => string
  reassignDescReturnDeleted: (title: string, current: string, next: string) => string
  reassignDescReturnInactive: (title: string, next: string) => string
  reassignDescNewOpen: (title: string, current: string, next: string) => string
  reassignDescNewCompleted: (title: string, current: string, next: string) => string
  reassignDescNewCancelled: (title: string, current: string, next: string) => string
  reassignDescNewDeleted: (title: string, current: string, next: string) => string
  reassignDescNewInactive: (title: string, next: string) => string
  reassignConfirm: string
  reassignMoving: string
  deleteCascadeTitle: string
  deleteCascadeTargetFallback: string
  deleteCascadeBody: (title: string, target: string) => string
  deleteCascadeConfirm: string
  deleteCascadeDeleting: string

  // Habits Cover
  habitsOverviewAria: string
  habitsOverviewToday: string
  habitsOverviewTodayAria: (completed: number, scheduled: number) => string
  habitsOverviewStreak: string
  habitsOverviewStreakAria: (days: number) => string
  habitsDaysUnit: (days: number) => string
  habitsThisWeekAria: string
  habitsEmpty: string
  habitsRestDay: string
  habitsStreakLabel: (days: number) => string
  habitsPause: string
  habitsResume: string
  habitsCheckInAria: (name: string) => string
  habitsRestTooltip: (day: string) => string
  habitsNewHabit: string
  habitsPausedSectionAria: string
  habitsPausedDivider: (count: number) => string
  habitsPausedTag: string
  habitsLoadError: string
  habitsHistoryLoadError: string
  habitsRateLimitRetry: (sec: number) => string
  habitsRateLimitShort: string
  habitsDateUpdated: string
  habitsCheckInSaveError: string
  habitsPauseSyncError: string
  habitsActionFailed: string

  // Habit Detail
  habitBackAria: string
  habitEditAria: string
  habitSubtitle: (paused: boolean, repeat: string, goal: number, started: string) => string
  habitTodayCheckInAria: string
  habitDecreaseTodayAria: string
  habitIncreaseTodayAria: string
  habitUndoCheckInAria: string
  habitCompleteCheckInAria: string
  habitTodayCountAria: (count: number, goal: number) => string
  habitSealPaused: string
  habitSealDone: string
  habitSealNotYet: string
  habitSealCaptionToday: string
  habitStatsAria: string
  habitMetricDays: (days: number) => string
  habitMetricStreak: string
  habitMetricBest: string
  habitMetricLast30: string
  habitMetricYearTotal: string
  habitHistoryAria: string
  habitHistoryViewAria: string
  habitTabMonth: string
  habitTabYear: string
  habitPastYear: string
  habitRetroToday: string
  habitRetroLoading: string
  habitRetroOutsideRange: string
  habitRetroAdjustLog: string
  habitRetroDecreaseAria: string
  habitRetroIncreaseAria: string
  habitWeeklyTrendAria: string
  habitWeeklyTitle: string
  habitWeeklyAvg: (avg: string) => string
  habitWeeklyAvgAria: (avg: string) => string
  habitWeeklyNow: string

  // Habit Editor
  habitEditorDeleteTitle: string
  habitEditorDeleteBody: (name: string) => string
  habitEditorKeep: string
  habitEditorDelete: string
  habitEditorDeleting: string
  habitEditorEditTitle: string
  habitEditorNewTitle: string
  habitEditorNamePlaceholder: string
  habitEditorColor: string
  habitEditorIcon: string
  habitEditorMore: string
  habitEditorLess: string
  habitEditorDailyGoal: string
  habitEditorGoalValue: (goal: number) => string
  habitEditorDecreaseGoalAria: string
  habitEditorIncreaseGoalAria: string
  habitEditorRepeat: string
  habitEditorRepeatDaysAria: string
  habitEditorResume: string
  habitEditorPause: string
  habitEditorSaveFailed: string

  // Settings (Connection) & App Update
  settingsTitle: string
  settingsIntro: string
  settingsSyncNow: string
  settingsSyncing: string
  settingsServerAddress: string
  settingsApiToken: string
  settingsApiTokenPlaceholder: string
  settingsTheme: string
  settingsThemeAria: string
  settingsLanguage: string
  settingsAppUpdatesAria: string
  settingsVersion: string
  settingsCheckUpdates: string
  settingsCheckingUpdates: string
  settingsUpToDate: string
  settingsVersionAvailable: (version: string) => string
  settingsUpdatesAndroidOnly: string
  settingsCheckUpdatesError: string
  updateEyebrow: string
  updateDownloading: string
  updateDownloadingBtn: string
  updateVerified: string
  updateStatus: string
  updateAllowUnknownTitle: string
  updateAllowUnknownBody: string
  updateInstallerOpened: string
  updateLater: string
  updateNow: string
  updateInstallError: string
}

const EN_MESSAGES: Messages = {
  viewsAria: 'Views',
  connectionSettingsAria: 'Connection settings',
  settingsButton: 'Settings',
  dismissAria: 'Dismiss',
  closeAria: 'Close',

  syncTokenRequired: 'Token required',
  syncOffline: 'Offline',
  syncIssue: 'Sync issue',
  syncSynced: 'Synced',
  syncConnecting: 'Connecting',
  authRejectedNotice: 'The server rejected the API token. Update it in Settings.',
  legacyPendingNotice: count => `Found ${count} unsynced habit check-in${count === 1 ? '' : 's'} from a previous version.`,
  legacySyncToAccount: 'Sync to this account',
  legacyDiscard: 'Discard',

  todayButton: 'Today',
  weekTodayTag: 'TODAY',
  weekSubtitle: 'Week log',
  monthSubtitle: 'Month log',
  yearSubtitle: 'Annual index',
  openYearMonth: label => `Open ${label}`,
  newEntry: 'New entry',

  archivedEntriesAria: 'Archived entries',
  toggleArchivedAria: count => `Toggle ${count} archived entries`,
  archiveCompleted: 'Completed',
  archiveMoved: 'Moved',
  archiveCancelled: 'Cancelled',
  swipeComplete: 'Complete',
  swipeCancel: 'Cancel',
  swipeRestore: 'Restore',
  swipeDelete: 'Delete',
  swipeMigrate: 'Migrate',
  markTargetDeleted: 'Target deleted',
  markMovedForward: 'Moved forward',
  markReopenSub: 'Reopen sub-entry',
  markCompleteSub: 'Complete sub-entry',
  markCompleteTask: 'Complete task',
  markReopenTask: 'Reopen task',
  forwardedDeleted: 'Deleted',
  expandSubEntries: (expanded, count) => `${expanded ? 'Collapse' : 'Expand'} ${count} sub-entries`,
  entryDeletedToast: 'Entry deleted',
  undo: 'Undo',

  focusQuestion: "What's my focus today?",
  focusPlaceholder: 'A thought, a focus, a reflection…',
  focusReturnHint: 'JOURNAL',
  focusOpenAria: 'Open Daily Focus',
  focusReturnAria: 'Return to Daily Log',
  focusSaveError: 'Unable to save daily focus',
  focusRetry: 'Retry',
  focusDraftStorageUnavailable: 'Local draft storage is unavailable. Keep this page open until you save.',
  focusConflictTitle: 'Daily focus changed on another device.',
  focusConflictBody: 'Choose which version to keep.',
  focusOverwrite: 'Overwrite',
  focusLoadLatest: 'Load latest',

  entryTypeLabel: type => type[0].toUpperCase() + type.slice(1),
  titleAria: 'Title',
  noteAria: 'Note',
  newEntryTitlePlaceholder: 'Write an entry…',
  notePlaceholder: 'Write a note...',
  subEntriesLabel: 'SUB-ENTRIES',
  removeSubEntryAria: title => `Remove ${title}`,
  addSubEntryPlaceholder: '+ Add sub-entry',
  addButton: 'Add',
  addingButton: 'Adding…',
  retryButton: 'Retry',
  doneButton: 'Done',
  cancelButton: 'Cancel',
  saveButton: 'Save',
  savingButton: 'Saving…',
  savedButton: 'Saved',
  detailLoadError: 'Unable to load entry',
  detailSaveError: 'Unable to save entry',
  detailChangeTypeError: 'Unable to change entry type',
  detailUpdateSubError: 'Unable to update sub-entry',
  detailAddSubError: 'Unable to add sub-entry',
  detailDraftStorageUnavailable: 'Local draft storage is unavailable. Keep this entry open until you save.',
  detailConflictTitle: 'This entry changed on another device.',
  detailConflictBody: 'Choose which version to keep.',
  entryPartialSubError: msg => `Entry saved, but some sub-entries failed: ${msg}`,
  genericError: 'Something went wrong',

  moveForwardTitle: 'Move forward',
  moveForwardEyebrow: 'Move forward',
  moveNextDay: 'Next day',
  moveTimeScaleAria: 'Time scale',
  moveTabLabel: tab => tab[0].toUpperCase() + tab.slice(1),
  movePrevWeekAria: 'Previous week',
  moveNextWeekAria: 'Next week',
  movePrevMonthAria: 'Previous month',
  moveNextMonthAria: 'Next month',
  movePrevYearAria: 'Previous year',
  moveNextYearAria: 'Next year',
  moveAllWeek: 'ALL WEEK',
  moveAllMonth: 'ALL MONTH',
  moveAllYear: 'ALL YEAR',
  moveTagCurrent: 'Current',
  moveTagOrigin: 'Origin',
  moveTagToday: 'Today',
  moveDaysBtn: 'Days',
  moveChooseDayInMonthAria: (monthName, year) => `Choose day in ${monthName} ${year}`,
  moveBackToYear: year => `Back to ${year}`,
  moveChooseDate: 'Choose date',
  moveCalendarBack: 'Back',
  moveOpenCalendarAria: 'Open calendar date picker',
  moveApply: 'Move',
  moveAlreadyOnDate: 'Already on this date. Choose a different date.',
  reassignHeadingReturnOpen: 'Move back to original date?',
  reassignHeadingReturnClosed: 'Restore original task?',
  reassignHeadingNewOpen: 'Move to a new date?',
  reassignHeadingNewClosed: 'Schedule as a new task?',
  reassignDescReturnOpen: (title, current, next) => `“${title}” is currently moved to ${current}. Move it back to ${next} and undo the forward?`,
  reassignDescReturnCompleted: (title, current, next) => `“${title}” was already completed on ${current}. Confirm to reopen it on ${next}.`,
  reassignDescReturnCancelled: (title, current, next) => `“${title}” was cancelled on ${current}. Confirm to reopen it on ${next}.`,
  reassignDescReturnDeleted: (title, current, next) => `The forwarded copy of “${title}” on ${current} was deleted. Confirm to restore it as an open task on ${next}.`,
  reassignDescReturnInactive: (title, next) => `The previous copy of “${title}” is no longer active. Confirm to restore it as an open task on ${next}.`,
  reassignDescNewOpen: (title, current, next) => `“${title}” is currently moved to ${current}. Move it to ${next} instead?`,
  reassignDescNewCompleted: (title, current, next) => `“${title}” was already completed on ${current}. Confirm to schedule it as a new open task on ${next}.`,
  reassignDescNewCancelled: (title, current, next) => `“${title}” was cancelled on ${current}. Confirm to schedule it as a new open task on ${next}.`,
  reassignDescNewDeleted: (title, current, next) => `The forwarded copy of “${title}” on ${current} was deleted. Confirm to schedule it as a new open task on ${next}.`,
  reassignDescNewInactive: (title, next) => `The previous copy of “${title}” is no longer active. Confirm to schedule it as a new open task on ${next}.`,
  reassignConfirm: 'Confirm',
  reassignMoving: 'Moving…',
  deleteCascadeTitle: 'Delete linked task too?',
  deleteCascadeTargetFallback: 'the target date',
  deleteCascadeBody: (title, target) => `Deleting “${title}” will also delete the task on ${target}.`,
  deleteCascadeConfirm: 'Delete both',
  deleteCascadeDeleting: 'Deleting…',

  habitsOverviewAria: "Today's overview",
  habitsOverviewToday: 'Today',
  habitsOverviewTodayAria: (completed, scheduled) => `Today: ${completed} of ${scheduled} completed`,
  habitsOverviewStreak: 'Streak',
  habitsOverviewStreakAria: days => `Streak: ${days} ${days === 1 ? 'day' : 'days'}`,
  habitsDaysUnit: days => (days === 1 ? 'day' : 'days'),
  habitsThisWeekAria: 'This week',
  habitsEmpty: 'No habits yet',
  habitsRestDay: 'Rest day',
  habitsStreakLabel: days => `${days}d streak`,
  habitsPause: 'Pause',
  habitsResume: 'Resume',
  habitsCheckInAria: name => `Check in ${name}`,
  habitsRestTooltip: day => `${day}: Rest`,
  habitsNewHabit: 'New habit',
  habitsPausedSectionAria: 'Paused habits',
  habitsPausedDivider: count => `Paused · ${count}`,
  habitsPausedTag: 'Paused',
  habitsLoadError: 'Unable to load habits',
  habitsHistoryLoadError: 'Unable to load habit history',
  habitsRateLimitRetry: sec => `Too many requests. Try again in ${sec}s.`,
  habitsRateLimitShort: 'Too many requests. Please try again shortly.',
  habitsDateUpdated: 'Date updated. Please confirm today’s check-in.',
  habitsCheckInSaveError: 'Unable to save check-in',
  habitsPauseSyncError: 'Could not sync pending check-in before pausing. Please try again.',
  habitsActionFailed: 'Action failed. Please try again.',

  habitBackAria: 'Back',
  habitEditAria: 'Edit habit',
  habitSubtitle: (paused, repeat, goal, started) => `${paused ? 'Paused · ' : ''}${repeat} · ${goal}/day · Since ${started}`,
  habitTodayCheckInAria: "Today's check-in",
  habitDecreaseTodayAria: "Decrease today's count",
  habitIncreaseTodayAria: "Increase today's count",
  habitUndoCheckInAria: 'Undo today check-in',
  habitCompleteCheckInAria: 'Complete today check-in',
  habitTodayCountAria: (count, goal) => `Today ${count} / ${goal}`,
  habitSealPaused: 'Paused',
  habitSealDone: 'Done',
  habitSealNotYet: 'Not yet',
  habitSealCaptionToday: 'Today',
  habitStatsAria: 'Statistics',
  habitMetricDays: days => `${days}d`,
  habitMetricStreak: 'Streak',
  habitMetricBest: 'Best',
  habitMetricLast30: 'Last 30d',
  habitMetricYearTotal: 'Year total',
  habitHistoryAria: 'History',
  habitHistoryViewAria: 'History view',
  habitTabMonth: 'Month',
  habitTabYear: 'Year',
  habitPastYear: 'Past year',
  habitRetroToday: 'Today',
  habitRetroLoading: 'Loading history…',
  habitRetroOutsideRange: 'Outside editable range',
  habitRetroAdjustLog: 'Adjust log',
  habitRetroDecreaseAria: 'Decrease count for this day',
  habitRetroIncreaseAria: 'Increase count for this day',
  habitWeeklyTrendAria: '12-week trend',
  habitWeeklyTitle: '12 weeks',
  habitWeeklyAvg: avg => `Avg ${avg}/wk`,
  habitWeeklyAvgAria: avg => `Average ${avg} days per week over the past 12 weeks`,
  habitWeeklyNow: 'Now',

  habitEditorDeleteTitle: 'Delete habit',
  habitEditorDeleteBody: name => `"${name}" and all check-in logs will be permanently deleted.`,
  habitEditorKeep: 'Keep',
  habitEditorDelete: 'Delete',
  habitEditorDeleting: 'Deleting…',
  habitEditorEditTitle: 'Edit habit',
  habitEditorNewTitle: 'New habit',
  habitEditorNamePlaceholder: 'Habit name',
  habitEditorColor: 'Color',
  habitEditorIcon: 'Icon',
  habitEditorMore: 'More ▾',
  habitEditorLess: 'Less ▴',
  habitEditorDailyGoal: 'Daily goal',
  habitEditorGoalValue: goal => `${goal}×`,
  habitEditorDecreaseGoalAria: 'Decrease daily goal',
  habitEditorIncreaseGoalAria: 'Increase daily goal',
  habitEditorRepeat: 'Repeat',
  habitEditorRepeatDaysAria: 'Repeat days',
  habitEditorResume: 'Resume habit',
  habitEditorPause: 'Pause habit',
  habitEditorSaveFailed: 'Save failed. Please try again.',

  settingsTitle: 'Connection',
  settingsIntro: 'Connect your journal to your server.',
  settingsSyncNow: 'Sync now',
  settingsSyncing: 'Syncing…',
  settingsServerAddress: 'Server address',
  settingsApiToken: 'API token (optional)',
  settingsApiTokenPlaceholder: 'Paste token if enabled',
  settingsTheme: 'Theme',
  settingsThemeAria: 'Background theme',
  settingsLanguage: 'Language',
  settingsAppUpdatesAria: 'App updates',
  settingsVersion: 'Version',
  settingsCheckUpdates: 'Check updates',
  settingsCheckingUpdates: 'Checking…',
  settingsUpToDate: 'Up to date',
  settingsVersionAvailable: version => `Version ${version} available`,
  settingsUpdatesAndroidOnly: 'In-app updates are available on Android.',
  settingsCheckUpdatesError: 'Unable to check for updates',
  updateEyebrow: 'APP UPDATE',
  updateDownloading: 'Downloading update…',
  updateDownloadingBtn: 'Downloading…',
  updateVerified: 'Download verified',
  updateStatus: 'Download status',
  updateAllowUnknownTitle: 'Allow installing unknown apps',
  updateAllowUnknownBody: 'Enable “Allow from this source” for Bullet in Android settings, then return here and tap Update now again.',
  updateInstallerOpened: 'Android installer opened. Follow the prompt to finish updating.',
  updateLater: 'Later',
  updateNow: 'Update now',
  updateInstallError: 'Unable to install update',
}

const ZH_MESSAGES: Messages = {
  viewsAria: '视图切换',
  connectionSettingsAria: '连接设置',
  settingsButton: '设置',
  dismissAria: '关闭提示',
  closeAria: '关闭',

  syncTokenRequired: '需要密钥',
  syncOffline: '离线',
  syncIssue: '同步异常',
  syncSynced: '已同步',
  syncConnecting: '连接中',
  authRejectedNotice: '服务器拒绝了 API 密钥，请在设置中更新。',
  legacyPendingNotice: count => `发现 ${count} 条旧版本未同步的习惯打卡记录。`,
  legacySyncToAccount: '同步到当前账号',
  legacyDiscard: '丢弃',

  todayButton: '今天',
  weekTodayTag: '今天',
  weekSubtitle: '本周记录',
  monthSubtitle: '本月记录',
  yearSubtitle: '年度索引',
  openYearMonth: label => `打开${label}`,
  newEntry: '新建条目',

  archivedEntriesAria: '归档条目',
  toggleArchivedAria: count => `展开或收起 ${count} 条归档条目`,
  archiveCompleted: '已完成',
  archiveMoved: '已迁移',
  archiveCancelled: '已取消',
  swipeComplete: '完成',
  swipeCancel: '取消',
  swipeRestore: '恢复',
  swipeDelete: '删除',
  swipeMigrate: '迁移',
  markTargetDeleted: '目标已删除',
  markMovedForward: '已迁移',
  markReopenSub: '重新打开子条目',
  markCompleteSub: '完成子条目',
  markCompleteTask: '完成任务',
  markReopenTask: '重新打开任务',
  forwardedDeleted: '已删除',
  expandSubEntries: (expanded, count) => `${expanded ? '收起' : '展开'} ${count} 条子条目`,
  entryDeletedToast: '条目已删除',
  undo: '撤销',

  focusQuestion: '今天聚焦什么？',
  focusPlaceholder: '记下一个念头、焦点或复盘…',
  focusReturnHint: 'JOURNAL',
  focusOpenAria: '进入今日聚焦',
  focusReturnAria: '返回日常记录',
  focusSaveError: '保存今日聚焦失败',
  focusRetry: '重试',
  focusDraftStorageUnavailable: '本地草稿存储不可用，请保持此页面打开直到保存完成。',
  focusConflictTitle: '今日聚焦已在其他设备修改。',
  focusConflictBody: '请选择要保留的版本。',
  focusOverwrite: '覆盖',
  focusLoadLatest: '加载最新',

  entryTypeLabel: type => (type === 'task' ? '任务' : type === 'note' ? '笔记' : '事件'),
  titleAria: '标题',
  noteAria: '备注',
  newEntryTitlePlaceholder: '写下条目…',
  notePlaceholder: '写下备注…',
  subEntriesLabel: '子条目',
  removeSubEntryAria: title => `移除 ${title}`,
  addSubEntryPlaceholder: '+ 添加子条目…',
  addButton: '添加',
  addingButton: '添加中…',
  retryButton: '重试',
  doneButton: '完成',
  cancelButton: '取消',
  saveButton: '保存',
  savingButton: '保存中…',
  savedButton: '已保存',
  detailLoadError: '加载条目失败',
  detailSaveError: '保存条目失败',
  detailChangeTypeError: '切换条目类型失败',
  detailUpdateSubError: '更新子条目失败',
  detailAddSubError: '添加子条目失败',
  detailDraftStorageUnavailable: '本地草稿存储不可用，请保持此条目打开直到保存完成。',
  detailConflictTitle: '该条目已在其他设备修改。',
  detailConflictBody: '请选择要保留的版本。',
  entryPartialSubError: msg => `主条目已保存，但部分子条目失败：${msg}`,
  genericError: '操作失败，请稍后重试',

  moveForwardTitle: '迁移',
  moveForwardEyebrow: '迁移',
  moveNextDay: '次日',
  moveTimeScaleAria: '时间尺度',
  moveTabLabel: tab => (tab === 'week' ? '周' : tab === 'month' ? '月' : '年'),
  movePrevWeekAria: '上一周',
  moveNextWeekAria: '下一周',
  movePrevMonthAria: '上个月',
  moveNextMonthAria: '下个月',
  movePrevYearAria: '上一年',
  moveNextYearAria: '下一年',
  moveAllWeek: '整周',
  moveAllMonth: '整月',
  moveAllYear: '全年',
  moveTagCurrent: '当前',
  moveTagOrigin: '原日期',
  moveTagToday: '今天',
  moveDaysBtn: '按日',
  moveChooseDayInMonthAria: (monthName, year) => `选择 ${year}年${monthName} 的日期`,
  moveBackToYear: year => `返回 ${year}年`,
  moveChooseDate: '选择日期',
  moveCalendarBack: '返回',
  moveOpenCalendarAria: '打开日期选择月历',
  moveApply: '迁移',
  moveAlreadyOnDate: '已在此日期，请选择其他日期。',
  reassignHeadingReturnOpen: '移回原日期？',
  reassignHeadingReturnClosed: '恢复原任务？',
  reassignHeadingNewOpen: '移至新日期？',
  reassignHeadingNewClosed: '安排为新任务？',
  reassignDescReturnOpen: (title, current, next) => `“${title}”当前已迁移至 ${current}。是否移回 ${next} 并撤销迁移？`,
  reassignDescReturnCompleted: (title, current, next) => `“${title}”已于 ${current} 完成。确认在 ${next} 重新打开吗？`,
  reassignDescReturnCancelled: (title, current, next) => `“${title}”已于 ${current} 取消。确认在 ${next} 重新打开吗？`,
  reassignDescReturnDeleted: (title, current, next) => `“${title}”在 ${current} 的迁移副本已被删除。确认在 ${next} 恢复为待办任务吗？`,
  reassignDescReturnInactive: (title, next) => `“${title}”之前的迁移副本已失效。确认在 ${next} 恢复为待办任务吗？`,
  reassignDescNewOpen: (title, current, next) => `“${title}”当前已迁移至 ${current}。是否改移至 ${next}？`,
  reassignDescNewCompleted: (title, current, next) => `“${title}”已于 ${current} 完成。确认在 ${next} 安排为新的待办任务吗？`,
  reassignDescNewCancelled: (title, current, next) => `“${title}”已于 ${current} 取消。确认在 ${next} 安排为新的待办任务吗？`,
  reassignDescNewDeleted: (title, current, next) => `“${title}”在 ${current} 的迁移副本已被删除。确认在 ${next} 安排为新的待办任务吗？`,
  reassignDescNewInactive: (title, next) => `“${title}”之前的迁移副本已失效。确认在 ${next} 安排为新的待办任务吗？`,
  reassignConfirm: '确认',
  reassignMoving: '迁移中…',
  deleteCascadeTitle: '同时删除关联任务？',
  deleteCascadeTargetFallback: '目标日期',
  deleteCascadeBody: (title, target) => `删除“${title}”也会同时删除位于 ${target} 的迁移任务。`,
  deleteCascadeConfirm: '同时删除',
  deleteCascadeDeleting: '删除中…',

  habitsOverviewAria: '今日概览',
  habitsOverviewToday: '今日',
  habitsOverviewTodayAria: (completed, scheduled) => `今日：已完成 ${completed} / ${scheduled}`,
  habitsOverviewStreak: '连续',
  habitsOverviewStreakAria: days => `连续 ${days} 天`,
  habitsDaysUnit: () => '天',
  habitsThisWeekAria: '本周',
  habitsEmpty: '还没有习惯',
  habitsRestDay: '休息日',
  habitsStreakLabel: days => `连续 ${days} 天`,
  habitsPause: '暂停',
  habitsResume: '恢复',
  habitsCheckInAria: name => `打卡 ${name}`,
  habitsRestTooltip: day => `${day}：休息`,
  habitsNewHabit: '新建习惯',
  habitsPausedSectionAria: '已暂停习惯',
  habitsPausedDivider: count => `已暂停 · ${count}`,
  habitsPausedTag: '已暂停',
  habitsLoadError: '加载习惯失败',
  habitsHistoryLoadError: '加载习惯历史失败',
  habitsRateLimitRetry: sec => `请求过于频繁，请 ${sec} 秒后再试。`,
  habitsRateLimitShort: '请求过于频繁，请稍后再试。',
  habitsDateUpdated: '日期已更新，请重新确认今日打卡。',
  habitsCheckInSaveError: '保存打卡失败',
  habitsPauseSyncError: '暂停前未能同步待提交打卡，请重试。',
  habitsActionFailed: '操作失败，请重试。',

  habitBackAria: '返回',
  habitEditAria: '编辑习惯',
  habitSubtitle: (paused, repeat, goal, started) => `${paused ? '已暂停 · ' : ''}${repeat} · ${goal}次/天 · 始于 ${started}`,
  habitTodayCheckInAria: '今日打卡',
  habitDecreaseTodayAria: '减少今日次数',
  habitIncreaseTodayAria: '增加今日次数',
  habitUndoCheckInAria: '撤销今日打卡',
  habitCompleteCheckInAria: '完成今日打卡',
  habitTodayCountAria: (count, goal) => `今日 ${count} / ${goal}`,
  habitSealPaused: '已暂停',
  habitSealDone: '已完成',
  habitSealNotYet: '未完成',
  habitSealCaptionToday: '今天',
  habitStatsAria: '统计数据',
  habitMetricDays: days => `${days}天`,
  habitMetricStreak: '当前连续',
  habitMetricBest: '最长连续',
  habitMetricLast30: '近30天',
  habitMetricYearTotal: '年度累计',
  habitHistoryAria: '打卡记录',
  habitHistoryViewAria: '记录视图',
  habitTabMonth: '月',
  habitTabYear: '年',
  habitPastYear: '过去一年',
  habitRetroToday: '今天',
  habitRetroLoading: '加载历史中…',
  habitRetroOutsideRange: '超出可编辑范围',
  habitRetroAdjustLog: '调整记录',
  habitRetroDecreaseAria: '减少该日次数',
  habitRetroIncreaseAria: '增加该日次数',
  habitWeeklyTrendAria: '近 12 周趋势',
  habitWeeklyTitle: '近 12 周',
  habitWeeklyAvg: avg => `周均 ${avg} 天`,
  habitWeeklyAvgAria: avg => `过去 12 周平均每周完成 ${avg} 天`,
  habitWeeklyNow: '本周',

  habitEditorDeleteTitle: '删除习惯',
  habitEditorDeleteBody: name => `“${name}”及所有打卡记录将被永久删除。`,
  habitEditorKeep: '保留',
  habitEditorDelete: '删除',
  habitEditorDeleting: '删除中…',
  habitEditorEditTitle: '编辑习惯',
  habitEditorNewTitle: '新建习惯',
  habitEditorNamePlaceholder: '习惯名称',
  habitEditorColor: '颜色',
  habitEditorIcon: '图标',
  habitEditorMore: '展开 ▾',
  habitEditorLess: '收起 ▴',
  habitEditorDailyGoal: '每日目标',
  habitEditorGoalValue: goal => `${goal}次`,
  habitEditorDecreaseGoalAria: '减少每日目标',
  habitEditorIncreaseGoalAria: '增加每日目标',
  habitEditorRepeat: '重复',
  habitEditorRepeatDaysAria: '重复日期',
  habitEditorResume: '恢复习惯',
  habitEditorPause: '暂停习惯',
  habitEditorSaveFailed: '保存失败，请重试。',

  settingsTitle: '连接设置',
  settingsIntro: '将你的日记连接到服务器。',
  settingsSyncNow: '立即同步',
  settingsSyncing: '同步中…',
  settingsServerAddress: '服务器地址',
  settingsApiToken: 'API 密钥（选填）',
  settingsApiTokenPlaceholder: '如已开启验证，请粘贴密钥',
  settingsTheme: '主题',
  settingsThemeAria: '背景主题',
  settingsLanguage: '语言',
  settingsAppUpdatesAria: '应用更新',
  settingsVersion: '版本',
  settingsCheckUpdates: '检查更新',
  settingsCheckingUpdates: '检查中…',
  settingsUpToDate: '已是最新版本',
  settingsVersionAvailable: version => `发现新版本 ${version}`,
  settingsUpdatesAndroidOnly: '应用内更新仅支持 Android 客户端。',
  settingsCheckUpdatesError: '检查更新失败',
  updateEyebrow: '应用更新',
  updateDownloading: '正在下载更新…',
  updateDownloadingBtn: '下载中…',
  updateVerified: '下载已校验',
  updateStatus: '下载状态',
  updateAllowUnknownTitle: '允许安装未知来源应用',
  updateAllowUnknownBody: '请在 Android 设置中为 Bullet 开启“允许来自此来源”，然后返回此处再次点击立即更新。',
  updateInstallerOpened: '已打开 Android 安装程序，请按提示完成更新。',
  updateLater: '稍后',
  updateNow: '立即更新',
  updateInstallError: '安装更新失败',
}

export function getMessages(locale: Locale): Messages {
  return locale === 'zh-CN' ? ZH_MESSAGES : EN_MESSAGES
}

export interface I18nContextValue {
  locale: Locale
  setLocale: (next: Locale) => void
  t: Messages
}

const I18nContext = createContext<I18nContextValue>({
  locale: 'en',
  setLocale: () => {},
  t: EN_MESSAGES,
})

export function I18nProvider({
  initialLocale,
  children,
}: {
  initialLocale?: Locale
  children: ReactNode
}) {
  const [locale, setLocaleState] = useState<Locale>(() => initialLocale ?? loadLocale())

  useEffect(() => {
    applyLocale(locale)
  }, [locale])

  const setLocale = useCallback((next: Locale) => {
    setLocaleState(next)
    saveLocale(next)
    applyLocale(next)
  }, [])

  const value = useMemo<I18nContextValue>(
    () => ({ locale, setLocale, t: getMessages(locale) }),
    [locale, setLocale],
  )

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>
}

export function useI18n(): I18nContextValue {
  return useContext(I18nContext)
}
