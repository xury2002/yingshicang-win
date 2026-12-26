import { app, BrowserWindow, clipboard, dialog, ipcMain, nativeTheme, session, shell } from 'electron'
import type { ThemeMode } from '@shared/types'
import { copyFileSync, cpSync, existsSync, mkdirSync, promises as fsp } from 'node:fs'
import { dirname, join } from 'node:path'
import { IPC } from '@shared/ipc'
import type {
  AppInfo,
  AvailableAppUpdate,
  FavoriteItem,
  HistoryItem,
  NetdiskProviderId,
  SearchOptions,
  SearchResponse
} from '@shared/types'
import { getVodDetail } from './services/detail'
import {
  loadDanmakuEpisode,
  loadDanmakuFromFile,
  loadDanmakuFromUrl,
  matchAndLoadDanmaku,
  searchDanmaku,
  testDanmakuSource
} from './services/danmaku'
import { fetchSubtitle, searchSubtitles } from './services/subtitles'
import { getEpgDay, getEpgNow } from './services/epg'
import { browseCategory, clearCategoryCache, listCategories } from './services/category'
import { clearHomeCache, listHomeSections } from './services/home'
import { clearLiveCache, loadLive, setFavoriteProvider, setSubscriptionProvider } from './services/live'
import {
  addFavorite as addLiveFavorite,
  favoriteSnapshot,
  listFavorites,
  refreshFavorite as refreshLiveFavorite,
  removeFavorite as removeLiveFavorite,
  setFavoriteChangeHandler,
  updateFavorite as updateLiveFavorite
} from './services/liveFavorites'
import {
  addSiteFavorite,
  listSiteFavorites,
  removeSiteFavorite,
  setSiteFavoriteChangeHandler,
  updateSiteFavorite
} from './services/siteFavorites'
import {
  buildConfigShareJson,
  buildShareJson,
  encodeShare,
  importShare,
  inspectShare,
  setShareImportHandler,
  uploadShareJson
} from './services/share'
import {
  addSubscription,
  listSubscriptions,
  refreshAllSubscriptions,
  refreshSubscription,
  removeSubscription,
  setSubscriptionChangeHandler,
  startSubscriptionScheduler,
  stopSubscriptionScheduler,
  subscriptionSnapshot,
  updateSubscription
} from './services/liveSubscriptions'
import { clearHealth, getHealth, markDead, probeLines } from './services/liveHealth'
import { headersFor, resolveRoomUrl } from './services/streamResolve'
import {
  clearFavorites,
  clearHistory,
  getLibrary,
  recordHistory,
  removeFavorite,
  removeHistoryGroup,
  toggleFavorite
} from './services/library'
import { registerHlsProxy, startLocalProxy, stopLocalProxy } from './services/localProxy'
import {
  getTranscodeStatus,
  startTranscode,
  stopTranscode,
  transcodeAvailable
} from './services/transcode'
import {
  buildNetdiskExportData,
  cancelQrLogin,
  checkNetdiskAccounts,
  cleanNetdiskCache,
  cleanupAllOnQuit,
  getNetdiskCredentialForCopy,
  importNetdiskData,
  listNetdiskAccounts,
  logoutNetdisk,
  pollQrLogin,
  setManualCredential,
  startNetdiskPeriodicCleanup,
  startQrLogin
} from './services/netdisk/manager'
import { reloadJsSpiders } from './services/spiders/jsRunner'
import { ensureReachableProxy } from './services/proxy'
import { detectPlayers, openInPlayer } from './services/player'
import type { OpenPlayerOptions } from './services/player'
import { resolvePlayUrl } from './services/parse'
import type { ResolveOptions } from './services/parse'
import { cancelSearch, searchAll } from './services/search'
import { DEFAULT_SETTINGS, getSettings, saveSettings } from './services/settings'
import {
  applyBossKey,
  attachBossKeyWindow,
  disposeBossKey,
  getBossKeyStatus,
  setBossKeySuspended
} from './services/bossKey'
import { buildSitesExportData, getSites, setSiteEnabled, setSitesEnabled, testSite } from './services/sites'
import { addPreset, listPresets } from './services/presets'
import {
  addSource,
  hydrate,
  listSources,
  removeSource,
  setActiveWarehouse,
  syncAll,
  syncSource,
  updateSource
} from './services/sources'
import {
  ensureCompanion,
  getCompanionStatus,
  resetCompanion,
  stopCompanion,
  syncCompanionCloudAccounts
} from './services/companion'
import { flushStore } from './services/store'
import { checkForUpdate } from './services/updates'

// ── 数据目录：跟着程序走，不写 C 盘用户目录 ────────────────────────────────
// 开发时是项目根下的 data/；打包后是 exe 同级的 data/（免安装便携形态）。
// 必须在 app ready 之前调用，否则 Chromium 已经把缓存写进默认的 userData 了。
const DATA_DIR = join(app.isPackaged ? dirname(app.getPath('exe')) : app.getAppPath(), 'data')

/**
 * 把老版本的数据搬到当前 data 目录，避免升级或改名后配置丢失。
 * 候选位置：默认 userData（旧版遗留）、安装目录上级的旧 data（影音盒子 → 爆米花 改名后
 * 新版本装在子目录时，旧数据仍留在上级目录）、以及上级目录的「影音盒子/data」。
 */
function migrateLegacyData(legacy: string): void {
  // 当前 data 已有配置数据就不再覆盖
  if (existsSync(join(DATA_DIR, 'sources.json')) || existsSync(join(DATA_DIR, 'settings.json'))) return
  const candidates: string[] = []
  if (legacy && legacy !== DATA_DIR) candidates.push(legacy)
  if (app.isPackaged) {
    const parentDir = dirname(dirname(DATA_DIR))
    candidates.push(join(parentDir, 'data'), join(parentDir, '影音盒子', 'data'))
  }
  const files = [
    'settings.json',
    'sources.json',
    'sites.json',
    'netdisk.json',
    'favorites.json',
    'history.json',
    'live-subscriptions.json',
    'live-favorites.json',
    'live-subscription-cache.json',
    'live-health.json',
    'site-favorites.json',
    'shared-sites.json'
  ]
  for (const dir of candidates) {
    if (!dir || dir === DATA_DIR) continue
    let copied = false
    for (const name of files) {
      const from = join(dir, name)
      const to = join(DATA_DIR, name)
      if (existsSync(to) || !existsSync(from)) continue
      try {
        copyFileSync(from, to)
        copied = true
      } catch {
        // 单个文件搬不动就跳过，用默认值重建
      }
    }
    try {
      const spidersFrom = join(dir, 'spiders')
      const spidersTo = join(DATA_DIR, 'spiders')
      if (existsSync(spidersFrom) && !existsSync(spidersTo)) cpSync(spidersFrom, spidersTo, { recursive: true })
    } catch {
      /* ignore */
    }
    if (copied) break
  }
}

function redirectUserData(): void {
  const legacy = app.getPath('userData')
  try {
    mkdirSync(DATA_DIR, { recursive: true })
    app.setPath('userData', DATA_DIR)
    // 缓存单独放一层，让 data/ 根目录只剩我们自己的几个 json
    app.setPath('sessionData', join(DATA_DIR, 'session'))
  } catch (err) {
    // 建不出来（比如装到了只读位置）就退回默认目录，至少保证程序能启动
    console.error('[data] 无法切到便携数据目录，继续用默认目录：', err)
    return
  }
  migrateLegacyData(legacy)
}

redirectUserData()

// 打开 Chromium 的多音轨列表能力：内置播放器可枚举并切换 MKV/MP4 中可解码的音轨。
// 必须在 app ready 之前设置；E-AC-3 等仍不支持的音轨会由兼容性检测回退官方转码流。
app.commandLine.appendSwitch('enable-blink-features', 'AudioVideoTracks')

let mainWindow: BrowserWindow | null = null
let startupUpdate: Promise<AvailableAppUpdate | null> | null = null

// 动态直播订阅与收藏直播源的频道并入直播池；两者不反向依赖 live.ts，避免循环引用
setSubscriptionProvider(() => subscriptionSnapshot())
setFavoriteProvider(() => favoriteSnapshot())
setFavoriteChangeHandler(() => {
  clearLiveCache()
  mainWindow?.webContents.send(IPC.liveFavsChanged)
})
setSiteFavoriteChangeHandler(() => {
  mainWindow?.webContents.send(IPC.siteFavsChanged)
})
setShareImportHandler(() => {
  clearLiveCache()
  clearCategoryCache()
  clearHomeCache()
  mainWindow?.webContents.send(IPC.liveFavsChanged)
  mainWindow?.webContents.send(IPC.siteFavsChanged)
  mainWindow?.webContents.send(IPC.liveSubsChanged)
})
setSubscriptionChangeHandler(() => {
  clearLiveCache()
  mainWindow?.webContents.send(IPC.liveSubsChanged)
})

function windowBgColor(): string {
  return nativeTheme.shouldUseDarkColors ? '#111318' : '#ffffff'
}

function titleBarOverlayOptions(dark = nativeTheme.shouldUseDarkColors): {
  color: string
  symbolColor: string
  height: number
} {
  return {
    color: '#00000000',
    symbolColor: dark ? '#f0f2f5' : '#1f2329',
    height: 55
  }
}

function syncWindowTheme(darkOverride?: boolean): void {
  if (!mainWindow || mainWindow.isDestroyed()) return
  const dark = darkOverride ?? nativeTheme.shouldUseDarkColors
  mainWindow.setBackgroundColor(dark ? '#111318' : '#ffffff')
  if (process.platform === 'win32') {
    mainWindow.setTitleBarOverlay(titleBarOverlayOptions(dark))
  }
}

function applyNativeTheme(mode: ThemeMode = 'system'): void {
  nativeTheme.themeSource = mode
  syncWindowTheme()
}

nativeTheme.on('updated', () => {
  syncWindowTheme()
})

async function createWindow(): Promise<void> {
  const settings = await getSettings()
  const saved = settings.window
  nativeTheme.themeSource = settings.theme ?? 'system'
  mainWindow = new BrowserWindow({
    width: saved.width || DEFAULT_SETTINGS.window.width,
    height: saved.height || DEFAULT_SETTINGS.window.height,
    minWidth: 1100,
    minHeight: 700,
    show: false,
    // 任务栏悬停与窗口标题统一显示产品名
    title: '爆米花',
    // 根据当前主题设置启动底色，避免瞬间白屏/黑屏闪烁
    backgroundColor: windowBgColor(),
    autoHideMenuBar: true,
    ...(process.platform === 'win32'
      ? {
          titleBarStyle: 'hidden' as const,
          titleBarOverlay: titleBarOverlayOptions()
        }
      : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false,
      // 必须关掉：渲染进程的页面源是 file://，而海报图与 m3u8 分片大多来自
      // 第三方 http(s) 站点，hls.js 用 XHR 拉分片时会被同源策略拦下。
      webSecurity: false
    }
  })

  mainWindow.on('ready-to-show', () => mainWindow?.show())
  attachBossKeyWindow(mainWindow)
  applyBossKey(settings.bossKey ?? DEFAULT_SETTINGS.bossKey!)

  // 窗口尺寸记忆：拖动时防抖 400ms 再落盘，避免频繁写文件
  let resizeTimer: NodeJS.Timeout | null = null
  mainWindow.on('resize', () => {
    if (resizeTimer) clearTimeout(resizeTimer)
    resizeTimer = setTimeout(() => {
      if (!mainWindow || mainWindow.isMaximized() || mainWindow.isMinimized()) return
      const [width, height] = mainWindow.getSize()
      void saveSettings({ window: { width, height } })
    }, 400)
  })

  // 外部链接一律交给系统浏览器，不在应用内开新窗口
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url)
    return { action: 'deny' }
  })

  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (devUrl) {
    void mainWindow.loadURL(devUrl)
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

function registerIpc(): void {
  ipcMain.handle(IPC.appInfo, (): AppInfo => {
    return {
      version: app.getVersion(),
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
      platform: `${process.platform} ${process.arch}`,
      userData: app.getPath('userData')
    }
  })
  ipcMain.handle(IPC.appCheckUpdate, async () => {
    const settings = await getSettings()
    return checkForUpdate(app.getVersion(), settings.updateRepo)
  })
  ipcMain.handle(IPC.appStartupUpdate, () => startupUpdate)
  ipcMain.on(IPC.appDismissStartupUpdate, () => {
    startupUpdate = null
  })

  ipcMain.handle(IPC.openExternal, async (_e, url: string) => {
    if (!/^https?:\/\//i.test(url)) throw new Error('仅支持打开 http/https 链接')
    await shell.openExternal(url)
  })
  ipcMain.handle(IPC.windowGetAlwaysOnTop, () =>
    Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isAlwaysOnTop())
  )
  ipcMain.handle(IPC.windowSetAlwaysOnTop, (_e, flag: boolean) => {
    if (!mainWindow || mainWindow.isDestroyed()) return false
    mainWindow.setAlwaysOnTop(Boolean(flag))
    return mainWindow.isAlwaysOnTop()
  })
  ipcMain.on(IPC.windowSyncTheme, (_e, resolved: 'light' | 'dark') => {
    syncWindowTheme(resolved === 'dark')
  })

  ipcMain.handle(IPC.settingsGet, () => getSettings())
  ipcMain.handle(IPC.settingsSet, async (_e, patch) => {
    if (patch && 'theme' in patch) applyNativeTheme(patch.theme)
    const next = await saveSettings(patch)
    applyBossKey(next.bossKey ?? DEFAULT_SETTINGS.bossKey!)
    if (patch && 'homeSites' in patch) {
      clearHomeCache()
      clearCategoryCache()
    }
    if (
      patch &&
      ('liveDisabledSourceUrls' in patch ||
        'liveRemovedSourceUrls' in patch ||
        'liveSourceMeta' in patch)
    ) {
      clearLiveCache()
    }
    return next
  })
  ipcMain.handle(IPC.bossKeyStatus, () => getBossKeyStatus())
  ipcMain.handle(IPC.bossKeySuspend, (_e, suspended: boolean) =>
    setBossKeySuspended(Boolean(suspended))
  )

  // 配置源一变，直播频道缓存和分类树缓存就作废：否则换完订阅再进「电视直播」
  // 或「分类浏览」还会看到上一个源的分组 / 分类。
  // 放在这里而不是 sources.ts 里，是因为 live.ts / category.ts 都依赖 sources.ts，反向 import 会成环。
  ipcMain.handle(IPC.sourcesList, () => listSources())
  ipcMain.handle(IPC.sourcesAdd, async (_e, input) => {
    const result = await addSource(input)
    clearLiveCache()
    clearCategoryCache()
    clearHomeCache()
    void resetCompanion()
    return result
  })
  ipcMain.handle(IPC.sourcesUpdate, async (_e, id: string, patch) => {
    const result = await updateSource(id, patch)
    clearLiveCache()
    clearCategoryCache()
    clearHomeCache()
    void resetCompanion()
    return result
  })
  ipcMain.handle(IPC.sourcesRemove, async (_e, id: string) => {
    await removeSource(id)
    clearLiveCache()
    clearCategoryCache()
    clearHomeCache()
    void resetCompanion()
  })
  ipcMain.handle(IPC.sourcesSync, async (_e, id: string) => {
    const result = await syncSource(id)
    if (!result) return null
    clearLiveCache()
    clearCategoryCache()
    clearHomeCache()
    void resetCompanion()
    return result
  })
  ipcMain.handle(IPC.sourcesSyncAll, async () => {
    const result = await syncAll()
    if (!result.length) return result
    clearLiveCache()
    clearCategoryCache()
    clearHomeCache()
    void resetCompanion()
    return result
  })
  ipcMain.handle(IPC.sourcesSetWarehouse, async (_e, id: string, url: string) => {
    const result = await setActiveWarehouse(id, url)
    clearLiveCache()
    clearCategoryCache()
    clearHomeCache()
    void resetCompanion()
    return result
  })
  ipcMain.handle(IPC.companionStatus, () => getCompanionStatus())
  ipcMain.handle(IPC.companionRestart, async () => {
    await stopCompanion()
    try {
      await ensureCompanion()
      await syncCompanionCloudAccounts()
    } catch (err) {
      console.warn('[companion] 启动失败', (err as Error).message)
    }
    return getCompanionStatus()
  })
  ipcMain.handle(IPC.sourcesPickFile, async (): Promise<string | null> => {
    if (!mainWindow) return null
    const result = await dialog.showOpenDialog(mainWindow, {
      title: '选择配置文件',
      filters: [{ name: 'JSON 配置', extensions: ['json'] }],
      properties: ['openFile']
    })
    return result.canceled ? null : (result.filePaths[0] ?? null)
  })
  ipcMain.handle(IPC.sourcesPresets, () => listPresets())
  ipcMain.handle(IPC.sourcesAddPreset, (_e, id: string) => addPreset(id))

  ipcMain.handle(IPC.sitesList, () => getSites())
  ipcMain.handle(IPC.sitesSetEnabled, (_e, key: string, enabled: boolean) =>
    setSiteEnabled(key, enabled)
  )
  ipcMain.handle(IPC.sitesSetAllEnabled, (_e, keys: string[], enabled: boolean) =>
    setSitesEnabled(keys, enabled)
  )
  ipcMain.handle(IPC.sitesTest, (_e, key: string) => testSite(key))
  ipcMain.handle(IPC.sitesExportConfig, async () => {
    if (!mainWindow) return { canceled: true, count: 0 }
    const { payload, count } = await buildSitesExportData()
    if (!count) throw new Error('当前没有可导出的已启用来源')
    const result = await dialog.showSaveDialog(mainWindow, {
      title: '导出视频源',
      defaultPath: '爆米花-整理后的视频源.json',
      filters: [{ name: 'JSON 配置', extensions: ['json'] }]
    })
    if (result.canceled || !result.filePath) return { canceled: true, count: 0 }
    await fsp.writeFile(result.filePath, JSON.stringify(payload, null, 2), 'utf8')
    return { canceled: false, filePath: result.filePath, count }
  })

  ipcMain.handle(
    IPC.searchRun,
    async (_e, wd: string, options?: SearchOptions): Promise<SearchResponse> => {
      return searchAll(wd, options ?? {}, (result, done, total) => {
        // 边搜边推：界面可以先把已完成的站点铺出来，不必等最慢的那个
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send(IPC.searchProgress, { wd, done, total, result })
        }
      })
    }
  )
  ipcMain.handle(IPC.searchCancel, () => {
    cancelSearch()
  })

  ipcMain.handle(IPC.detailGet, (_e, siteKey: string, vodId: string) =>
    getVodDetail(siteKey, vodId)
  )

  ipcMain.handle(IPC.categoryList, () => listCategories())
  ipcMain.handle(IPC.categoryBrowse, (_e, bucket: string, sub: string, page: number) =>
    browseCategory(bucket, sub, page)
  )

  // 动态直播订阅：只管理用户自己填写的 m3u / txt 地址，软件不内置任何源
  ipcMain.handle(IPC.liveSubsList, () => listSubscriptions())
  ipcMain.handle(IPC.liveSubsAdd, (_e, input) => addSubscription(input ?? {}))
  ipcMain.handle(IPC.liveSubsUpdate, async (_e, id: string, patch) => {
    const next = await updateSubscription(id, patch ?? {})
    clearLiveCache()
    return next
  })
  ipcMain.handle(IPC.liveSubsRemove, async (_e, id: string) => {
    await removeSubscription(id)
    clearLiveCache()
  })
  ipcMain.handle(IPC.liveSubsRefresh, async (_e, id: string) => {
    const next = await refreshSubscription(id)
    clearLiveCache()
    return next
  })
  ipcMain.handle(IPC.liveSubsRefreshAll, async () => {
    const list = await refreshAllSubscriptions(true)
    clearLiveCache()
    return list
  })
  // 直播源收藏：频道快照独立保存，切换配置源也不会丢失
  ipcMain.handle(IPC.liveFavsList, () => listFavorites())
  ipcMain.handle(IPC.liveFavsAdd, (_e, input) => addLiveFavorite(input ?? { name: '', channels: [] }))
  ipcMain.handle(IPC.liveFavsUpdate, async (_e, id: string, patch) => {
    const next = await updateLiveFavorite(id, patch ?? {})
    clearLiveCache()
    return next
  })
  ipcMain.handle(IPC.liveFavsRemove, async (_e, id: string) => {
    await removeLiveFavorite(id)
    clearLiveCache()
  })
  ipcMain.handle(IPC.liveFavsRefresh, async (_e, id: string) => {
    const next = await refreshLiveFavorite(id)
    clearLiveCache()
    return next
  })
  // 收藏影视站点
  ipcMain.handle(IPC.siteFavsList, () => listSiteFavorites())
  ipcMain.handle(IPC.siteFavsAdd, (_e, input) => addSiteFavorite(input))
  ipcMain.handle(IPC.siteFavsUpdate, async (_e, id: string, patch) => {
    const next = await updateSiteFavorite(id, patch ?? {})
    return next
  })
  ipcMain.handle(IPC.siteFavsRemove, async (_e, id: string) => {
    await removeSiteFavorite(id)
  })
  // 本地分享码与云端 JSON 分享
  ipcMain.handle(IPC.shareEncode, (_e, payload) => encodeShare(payload))
  ipcMain.handle(IPC.shareBuildJson, (_e, payload) => buildShareJson(payload))
  ipcMain.handle(IPC.shareBuildConfigJson, (_e, payload) => buildConfigShareJson(payload))
  ipcMain.handle(IPC.shareUploadJson, (_e, payload) => uploadShareJson(payload))
  ipcMain.handle(IPC.shareInspect, (_e, code: string) => inspectShare(code))
  ipcMain.handle(IPC.shareImport, async (_e, code: string, opts?: { applySites?: boolean }) =>
    importShare(code, opts)
  )

  ipcMain.handle(IPC.liveLoad, (_e, force?: boolean) => loadLive(Boolean(force)))
  ipcMain.handle(IPC.liveResolve, (_e, url: string) => resolveRoomUrl(url))
  ipcMain.handle(IPC.liveHealth, () => getHealth())
  ipcMain.handle(IPC.liveProbe, (_e, urls: string[], options?: { timeout?: number; force?: boolean }) =>
    probeLines(Array.isArray(urls) ? urls : [], options ?? {})
  )
  ipcMain.handle(IPC.liveClearHealth, () => clearHealth())
  ipcMain.handle(IPC.liveReportDead, (_e, url: string) => markDead(String(url ?? '')))

  ipcMain.handle(IPC.libraryGet, () => getLibrary())
  ipcMain.handle(IPC.libraryToggleFavorite, (_e, input: Omit<FavoriteItem, 'addedAt'>) =>
    toggleFavorite(input)
  )
  ipcMain.handle(IPC.libraryRemoveFavorite, (_e, key: string) => removeFavorite(key))
  ipcMain.handle(IPC.libraryClearFavorites, () => clearFavorites())
  ipcMain.handle(IPC.libraryRecord, (_e, input: Omit<HistoryItem, 'updatedAt'>) =>
    recordHistory(input)
  )
  ipcMain.handle(IPC.libraryRemoveHistory, (_e, key: string) => removeHistoryGroup(key))
  ipcMain.handle(IPC.libraryClearHistory, () => clearHistory())

  ipcMain.handle(IPC.playerDetect, () => detectPlayers())
  ipcMain.handle(
    IPC.playerOpen,
    (_e, url: string, title: string, options?: OpenPlayerOptions) => openInPlayer(url, title, options)
  )

  // 本地实时音轨转码（杜比 / DTS 音轨转 AAC，视频不重编码）
  ipcMain.handle(
    IPC.transcodeStart,
    (_e, input: { url: string; startSeconds?: number; timeoutMs?: number }) => startTranscode(input)
  )
  ipcMain.handle(IPC.transcodeStop, (_e, sessionId?: string) => {
    stopTranscode(sessionId)
  })
  ipcMain.handle(IPC.transcodeStatus, (_e, sessionId: string) => getTranscodeStatus(sessionId))
  ipcMain.handle(IPC.transcodeAvailable, () => transcodeAvailable())

  ipcMain.handle(
    IPC.parseResolve,
    (_e, url: string, options: ResolveOptions) => resolvePlayUrl(url, options)
  )
  ipcMain.handle(IPC.parseProxyHls, (_e, url: string, referer?: string) =>
    registerHlsProxy(url, referer ? { Referer: referer } : undefined)
  )

  ipcMain.handle(IPC.homeSections, (_e, force?: boolean) => listHomeSections(force === true))

  ipcMain.handle(IPC.netdiskList, () => listNetdiskAccounts())
  ipcMain.handle(IPC.netdiskCheck, (_e, provider?: NetdiskProviderId) =>
    checkNetdiskAccounts(provider)
  )
  ipcMain.handle(IPC.netdiskQrStart, (_e, provider: NetdiskProviderId) => startQrLogin(provider))
  ipcMain.handle(IPC.netdiskQrPoll, async (_e, sessionId: string) => {
    const res = await pollQrLogin(sessionId)
    if (res.status === 'confirmed') void syncCompanionCloudAccounts()
    return res
  })
  ipcMain.handle(IPC.netdiskQrCancel, (_e, sessionId: string) => cancelQrLogin(sessionId))
  ipcMain.handle(IPC.netdiskSetCredential, async (_e, provider: NetdiskProviderId, credential: string) => {
    const status = await setManualCredential(provider, credential)
    void syncCompanionCloudAccounts()
    return status
  })
  ipcMain.handle(IPC.netdiskLogout, async (_e, provider: NetdiskProviderId) => {
    const list = await logoutNetdisk(provider)
    void syncCompanionCloudAccounts()
    return list
  })
  ipcMain.handle(IPC.netdiskCleanCache, (_e, provider?: NetdiskProviderId) =>
    cleanNetdiskCache(provider)
  )
  ipcMain.handle(IPC.netdiskCopyConfig, async (_e, provider: NetdiskProviderId) => {
    const { secret, label } = await getNetdiskCredentialForCopy(provider)
    clipboard.writeText(secret)
    return { label, length: secret.length }
  })
  ipcMain.handle(IPC.netdiskExportConfig, async () => {
    const { payload, count } = await buildNetdiskExportData()
    if (!count) throw new Error('当前没有已登录的网盘配置可导出')
    if (!mainWindow) return { canceled: true, count: 0 }
    const res = await dialog.showSaveDialog(mainWindow, {
      title: '导出网盘账号配置',
      defaultPath: 'tvbox-netdisk-accounts.json',
      filters: [{ name: 'JSON 配置', extensions: ['json'] }]
    })
    if (res.canceled || !res.filePath) return { canceled: true, count: 0 }
    await fsp.writeFile(res.filePath, JSON.stringify(payload, null, 2), 'utf8')
    return { canceled: false, filePath: res.filePath, count }
  })
  ipcMain.handle(IPC.netdiskImportConfig, async () => {
    if (!mainWindow) return { canceled: true, imported: [], skipped: [], accounts: [] }
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '导入网盘账号配置',
      filters: [{ name: 'JSON 配置', extensions: ['json'] }],
      properties: ['openFile']
    })
    if (res.canceled || !res.filePaths[0]) {
      return { canceled: true, imported: [], skipped: [], accounts: [] }
    }
    const text = await fsp.readFile(res.filePaths[0], 'utf8')
    const raw = JSON.parse(text.replace(/^\uFEFF/, ''))
    const out = await importNetdiskData(raw)
    return { canceled: false, ...out }
  })
  ipcMain.handle(IPC.spiderReloadJs, () => reloadJsSpiders())

  ipcMain.handle(IPC.epgNow, (_e, channelName: string, epgUrls: string[]) => getEpgNow(String(channelName ?? ''), Array.isArray(epgUrls) ? epgUrls.map(String) : []))
  ipcMain.handle(IPC.epgDay, (_e, channelName: string, epgUrls: string[]) => getEpgDay(String(channelName ?? ''), Array.isArray(epgUrls) ? epgUrls.map(String) : []))
  ipcMain.handle(IPC.subtitleSearch, (_e, keyword: string) => searchSubtitles(String(keyword ?? '')))
  ipcMain.handle(IPC.subtitleFetch, (_e, id: string) => fetchSubtitle(String(id ?? '')))
  ipcMain.handle(IPC.danmakuMatch, (_e, input) => matchAndLoadDanmaku(input ?? {}))
  ipcMain.handle(IPC.danmakuSearch, (_e, keyword: string) => searchDanmaku(String(keyword ?? '')))
  ipcMain.handle(IPC.danmakuLoad, (_e, input) => loadDanmakuEpisode(input))
  ipcMain.handle(IPC.danmakuLoadUrl, (_e, url: string) => loadDanmakuFromUrl(String(url ?? '')))
  ipcMain.handle(IPC.danmakuPickFile, async () => {
    if (!mainWindow) return null
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择本地弹幕文件',
      filters: [{ name: '弹幕文件', extensions: ['xml', 'json'] }],
      properties: ['openFile']
    })
    if (res.canceled || !res.filePaths[0]) return null
    return loadDanmakuFromFile(res.filePaths[0])
  })
  ipcMain.handle(IPC.danmakuTest, (_e, apiBase?: string) => testDanmakuSource(apiBase))
}

void app.whenReady().then(async () => {
  app.setAppUserModelId('com.yingshicang.win')

  await ensureReachableProxy()
  const startupSettings = await getSettings()
  startupUpdate = checkForUpdate(app.getVersion(), startupSettings.updateRepo).then((result) =>
    result.status === 'available' ? result : null
  )
  await startLocalProxy()
  startNetdiskPeriodicCleanup()

  // 房间号频道（huya:// / douyin://）及网盘转码流需要会话层补请求头，
  // 因为 hls.js 无法设置 Referer/Cookie 等 forbidden headers。
  session.defaultSession.webRequest.onBeforeSendHeaders(
    { urls: ['*://*/*'] },
    (details, callback) => {
      const extra = headersFor(details.url)
      if (extra) Object.assign(details.requestHeaders, extra)
      callback({ requestHeaders: details.requestHeaders })
    }
  )

  registerIpc()
  await hydrate()
  await createWindow()
  // 订阅刷新成功后作废直播缓存，界面下次 loadLive 就能看到新频道
  startSubscriptionScheduler(() => {
    clearLiveCache()
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send(IPC.liveSubsChanged)
    }
  })

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) void createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
app.on('will-quit', () => {
  disposeBossKey()
})

let quitCleaning = false
app.on('before-quit', (e) => {
  if (!quitCleaning) {
    quitCleaning = true
    disposeBossKey()
    stopSubscriptionScheduler()
    e.preventDefault()
    void Promise.race([
      cleanupAllOnQuit().catch(() => undefined),
      new Promise<void>((r) => setTimeout(r, 2500))
    ])
      .then(() => {
        stopTranscode()
        return Promise.all([stopLocalProxy(), stopCompanion(), flushStore()])
      })
      .finally(() => app.exit(0))
  }
})
