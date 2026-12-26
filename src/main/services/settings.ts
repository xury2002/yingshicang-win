import type { AppSettings } from '@shared/types'
import { DEFAULT_UPDATE_REPO } from '@shared/updates'
import { DEFAULT_UA } from './http'
import { readStore, writeStore } from './store'

const NAME = 'settings'

export const DEFAULT_SETTINGS: AppSettings = {
  concurrency: 8,
  timeout: 20,
  userAgent: DEFAULT_UA,
  theme: 'system',
  accent: '#FF6A1A',
  density: 'compact',
  sidebarCollapsed: false,
  homeSites: [],
  homeSiteOrder: [],
  homePosterSize: 'medium',
  homeDisplayMode: 'poster',
  externalPlayer: { command: '', args: ['{url}'], prefer: ['PotPlayer', 'mpv', 'VLC'] },
  window: { width: 1440, height: 900 },
  netdisk: {
    cacheDirName: 'TVBoxDesktop_Cache',
    maxCacheFiles: 10,
    cleanOnQuit: true,
    preferTranscodeEmbedded: true
  },
  danmaku: {
    enabled: true,
    apiBase: '',
    opacity: 0.8,
    fontSize: 22,
    area: 50,
    speed: 7,
    antiOverlap: true,
    modes: [0, 1, 2]
  },
  filterAds: true,
  showPlaybackStats: false,
  compatGuard: 'auto',
  bossKey: { enabled: false, accelerator: 'Ctrl+Shift+B', pauseOnHide: true },
  liveDisabledSourceUrls: [],
  liveRemovedSourceUrls: [],
  liveSourceMeta: {},
  updateRepo: DEFAULT_UPDATE_REPO
}

/** 旧版默认蓝色强调色：未自定义过的老用户统一迁移到爆米花橙红 */
const LEGACY_BLUE_ACCENTS = new Set(['#2563eb', '#0a84ff', '#007aff'])

/** 仓库改名前的默认升级仓库：老配置里保存的旧地址自动迁到新仓库 */
const LEGACY_UPDATE_REPOS = new Set(['xury2002/yingshicang-win'])

export async function getSettings(): Promise<AppSettings> {
  const stored = await readStore<Partial<AppSettings>>(NAME, {})
  const storedAccent = typeof stored.accent === 'string' ? stored.accent.trim() : ''
  const accent = storedAccent && !LEGACY_BLUE_ACCENTS.has(storedAccent.toLowerCase()) ? storedAccent : DEFAULT_SETTINGS.accent
  const storedRepo = typeof stored.updateRepo === 'string' ? stored.updateRepo.trim() : ''
  const updateRepo = !storedRepo || LEGACY_UPDATE_REPOS.has(storedRepo.toLowerCase()) ? DEFAULT_SETTINGS.updateRepo : storedRepo
  return {
    ...DEFAULT_SETTINGS,
    ...stored,
    accent,
    updateRepo,
    homeSites: Array.isArray(stored.homeSites) ? stored.homeSites.filter((x) => typeof x === 'string' && x) : [],
    homeSiteOrder: Array.isArray(stored.homeSiteOrder)
      ? [...new Set(stored.homeSiteOrder.filter((x) => typeof x === 'string' && x))]
      : [],
    homePosterSize:
      stored.homePosterSize === 'small' || stored.homePosterSize === 'large' ? stored.homePosterSize : 'medium',
    homeDisplayMode: stored.homeDisplayMode === 'list' ? 'list' : 'poster',
    compatGuard: stored.compatGuard === 'prompt' || stored.compatGuard === 'off' ? stored.compatGuard : 'auto',
    bossKey: {
      enabled: Boolean(stored.bossKey?.enabled),
      accelerator:
        typeof stored.bossKey?.accelerator === 'string' && stored.bossKey.accelerator.trim()
          ? stored.bossKey.accelerator.trim()
          : DEFAULT_SETTINGS.bossKey!.accelerator,
      pauseOnHide: stored.bossKey?.pauseOnHide !== false,
      prevChannel:
        typeof stored.bossKey?.prevChannel === 'string' ? stored.bossKey.prevChannel.trim() : '',
      nextChannel:
        typeof stored.bossKey?.nextChannel === 'string' ? stored.bossKey.nextChannel.trim() : ''
    },
    liveDisabledSourceUrls: Array.isArray(stored.liveDisabledSourceUrls)
      ? [
          ...new Set(
            stored.liveDisabledSourceUrls.filter(
              (x): x is string => typeof x === 'string' && x.length > 0
            )
          )
        ]
      : [],
    liveRemovedSourceUrls: Array.isArray(stored.liveRemovedSourceUrls)
      ? [
          ...new Set(
            stored.liveRemovedSourceUrls.filter(
              (x): x is string => typeof x === 'string' && x.length > 0
            )
          )
        ]
      : [],
    liveSourceMeta:
      stored.liveSourceMeta && typeof stored.liveSourceMeta === 'object'
        ? Object.fromEntries(
            Object.entries(stored.liveSourceMeta)
              .filter(([, v]) => v && typeof v === 'object')
              .map(([k, v]) => [
                k,
                {
                  ...(typeof v.name === 'string' && v.name.trim() ? { name: v.name.trim() } : {}),
                  ...(typeof v.note === 'string' && v.note.trim() ? { note: v.note.trim() } : {})
                }
              ])
          )
        : {},
    externalPlayer: { ...DEFAULT_SETTINGS.externalPlayer, ...(stored.externalPlayer ?? {}) },
    window: { ...DEFAULT_SETTINGS.window, ...(stored.window ?? {}) },
    netdisk: { ...DEFAULT_SETTINGS.netdisk, ...(stored.netdisk ?? {}) },
    danmaku: {
      ...DEFAULT_SETTINGS.danmaku,
      ...(stored.danmaku ?? {}),
      modes: Array.isArray(stored.danmaku?.modes) ? stored.danmaku.modes : DEFAULT_SETTINGS.danmaku.modes
    }
  }
}

export async function saveSettings(patch: Partial<AppSettings>): Promise<AppSettings> {
  const next = { ...(await getSettings()), ...patch }
  writeStore(NAME, next)
  return next
}
