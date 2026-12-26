import { contextBridge, ipcRenderer } from 'electron'
import { IPC } from '@shared/ipc'
import type {
  AppInfo,
  AppSettings,
  AppUpdateResult,
  AvailableAppUpdate,
  BossKeyStatus,
  BossKeyVisibilityEvent,
  LiveSwitchChannelEvent,
  CategoryBucket,
  CategoryPage,
  CompanionStatus,
  ConfigSharePayload,
  ConfigSource,
  DanmakuAnimeOption,
  DanmakuLoadResult,
  DanmakuSource,
  EpgDayResult,
  EpgNowResult,
  SourcePresetInfo,
  FavoriteItem,
  HistoryItem,
  HomeSection,
  LibrarySnapshot,
  LiveFavorite,
  LiveResult,
  ShareInspectResult,
  SharePayload,
  LiveResolved,
  LiveSubscription,
  LiveHealth,
  NetdiskAccountStatus,
  NetdiskProviderId,
  PlayerInfo,
  ParseResult,
  QrLoginSession,
  QrPollResult,
  SearchOptions,
  SearchProgress,
  SearchResponse,
  Site,
  SubtitleCandidate,
  SubtitleFetchResult,
  SubtitleSearchResult,
  SiteFavorite,
  TestResult,
  VodDetail
} from '@shared/types'

const api = {
  info: (): Promise<AppInfo> => ipcRenderer.invoke(IPC.appInfo),
  checkForUpdate: (): Promise<AppUpdateResult> => ipcRenderer.invoke(IPC.appCheckUpdate),
  startupUpdate: (): Promise<AvailableAppUpdate | null> => ipcRenderer.invoke(IPC.appStartupUpdate),
  dismissStartupUpdate: (): void => ipcRenderer.send(IPC.appDismissStartupUpdate),
  openExternal: (url: string): Promise<void> => ipcRenderer.invoke(IPC.openExternal, url),
  window: {
    getAlwaysOnTop: (): Promise<boolean> => ipcRenderer.invoke(IPC.windowGetAlwaysOnTop),
    setAlwaysOnTop: (flag: boolean): Promise<boolean> =>
      ipcRenderer.invoke(IPC.windowSetAlwaysOnTop, flag),
    syncTheme: (resolved: 'light' | 'dark'): void => ipcRenderer.send(IPC.windowSyncTheme, resolved)
  },

  settings: {
    get: (): Promise<AppSettings> => ipcRenderer.invoke(IPC.settingsGet),
    set: (patch: Partial<AppSettings>): Promise<AppSettings> =>
      ipcRenderer.invoke(IPC.settingsSet, patch)
  },

  bossKey: {
    status: (): Promise<BossKeyStatus> => ipcRenderer.invoke(IPC.bossKeyStatus),
    /** 录制新快捷键时临时注销旧全局快捷键 */
    setSuspended: (suspended: boolean): Promise<BossKeyStatus> =>
      ipcRenderer.invoke(IPC.bossKeySuspend, suspended),
    /** 老板键隐藏/恢复窗口事件，返回取消订阅函数 */
    onVisibilityChange: (cb: (event: BossKeyVisibilityEvent) => void): (() => void) => {
      const listener = (_e: unknown, event: BossKeyVisibilityEvent): void => cb(event)
      ipcRenderer.on(IPC.bossKeyVisibility, listener)
      return () => {
        ipcRenderer.removeListener(IPC.bossKeyVisibility, listener)
      }
    },
    /** 全局快捷键切换直播上一个/下一个频道，返回取消订阅函数 */
    onSwitchChannel: (cb: (event: LiveSwitchChannelEvent) => void): (() => void) => {
      const listener = (_e: unknown, event: LiveSwitchChannelEvent): void => cb(event)
      ipcRenderer.on(IPC.liveSwitchChannel, listener)
      return () => {
        ipcRenderer.removeListener(IPC.liveSwitchChannel, listener)
      }
    }
  },

  sources: {
    list: (): Promise<ConfigSource[]> => ipcRenderer.invoke(IPC.sourcesList),
    add: (input: { name?: string; url: string; kind?: 'url' | 'file' }): Promise<ConfigSource> =>
      ipcRenderer.invoke(IPC.sourcesAdd, input),
    update: (
      id: string,
      patch: Partial<Pick<ConfigSource, 'name' | 'url' | 'enabled'>>
    ): Promise<ConfigSource> => ipcRenderer.invoke(IPC.sourcesUpdate, id, patch),
    remove: (id: string): Promise<void> => ipcRenderer.invoke(IPC.sourcesRemove, id),
    sync: (id: string): Promise<ConfigSource | null> => ipcRenderer.invoke(IPC.sourcesSync, id),
    syncAll: (): Promise<ConfigSource[]> => ipcRenderer.invoke(IPC.sourcesSyncAll),
    pickFile: (): Promise<string | null> => ipcRenderer.invoke(IPC.sourcesPickFile),
    presets: (): Promise<SourcePresetInfo[]> => ipcRenderer.invoke(IPC.sourcesPresets),
    addPreset: (id: string): Promise<ConfigSource> => ipcRenderer.invoke(IPC.sourcesAddPreset, id),
    /** 多仓配置源：切换当前子仓并重新同步 */
    setWarehouse: (id: string, url: string): Promise<ConfigSource | null> =>
      ipcRenderer.invoke(IPC.sourcesSetWarehouse, id, url)
  },

  companion: {
    status: (): Promise<CompanionStatus> => ipcRenderer.invoke(IPC.companionStatus),
    restart: (): Promise<CompanionStatus> => ipcRenderer.invoke(IPC.companionRestart)
  },

  sites: {
    list: (): Promise<Site[]> => ipcRenderer.invoke(IPC.sitesList),
    setEnabled: (key: string, enabled: boolean): Promise<void> =>
      ipcRenderer.invoke(IPC.sitesSetEnabled, key, enabled),
    setAllEnabled: (keys: string[], enabled: boolean): Promise<void> =>
      ipcRenderer.invoke(IPC.sitesSetAllEnabled, keys, enabled),
    test: (key: string): Promise<TestResult> => ipcRenderer.invoke(IPC.sitesTest, key),
    exportConfig: (): Promise<{ canceled: boolean; filePath?: string; count: number }> =>
      ipcRenderer.invoke(IPC.sitesExportConfig)
  },

  search: {
    run: (wd: string, options?: SearchOptions): Promise<SearchResponse> =>
      ipcRenderer.invoke(IPC.searchRun, wd, options),
    cancel: (): Promise<void> => ipcRenderer.invoke(IPC.searchCancel),
    /** 订阅进度事件，返回取消订阅的函数 */
    onProgress: (cb: (progress: SearchProgress) => void): (() => void) => {
      const listener = (_e: unknown, progress: SearchProgress): void => cb(progress)
      ipcRenderer.on(IPC.searchProgress, listener)
      return () => {
        ipcRenderer.removeListener(IPC.searchProgress, listener)
      }
    }
  },

  detail: {
    get: (siteKey: string, vodId: string): Promise<VodDetail> =>
      ipcRenderer.invoke(IPC.detailGet, siteKey, vodId)
  },

  category: {
    list: (): Promise<CategoryBucket[]> => ipcRenderer.invoke(IPC.categoryList),
    browse: (bucket: string, sub = '', page = 1): Promise<CategoryPage> =>
      ipcRenderer.invoke(IPC.categoryBrowse, bucket, sub, page)
  },

  home: {
    /** 首页内容位。force=true 时忽略 10 分钟缓存重新拉 */
    sections: (force = false): Promise<HomeSection[]> =>
      ipcRenderer.invoke(IPC.homeSections, force)
  },

  live: {
    load: (force = false): Promise<LiveResult> => ipcRenderer.invoke(IPC.liveLoad, force),
    resolve: (url: string): Promise<LiveResolved> => ipcRenderer.invoke(IPC.liveResolve, url),
    health: (): Promise<Record<string, LiveHealth>> => ipcRenderer.invoke(IPC.liveHealth),
    probe: (
      urls: string[],
      options?: { timeout?: number; force?: boolean }
    ): Promise<Record<string, LiveHealth>> => ipcRenderer.invoke(IPC.liveProbe, urls, options),
    clearHealth: (): Promise<Record<string, LiveHealth>> => ipcRenderer.invoke(IPC.liveClearHealth),
    reportDead: (url: string): Promise<Record<string, LiveHealth>> => ipcRenderer.invoke(IPC.liveReportDead, url),
    /** 动态直播源订阅：地址由用户自行添加，软件不内置任何源 */
    subs: {
      list: (): Promise<LiveSubscription[]> => ipcRenderer.invoke(IPC.liveSubsList),
      add: (input: { name?: string; url: string; refreshMinutes?: number }): Promise<LiveSubscription> =>
        ipcRenderer.invoke(IPC.liveSubsAdd, input),
      update: (
        id: string,
        patch: Partial<Pick<LiveSubscription, 'name' | 'url' | 'enabled' | 'refreshMinutes'>>
      ): Promise<LiveSubscription | null> => ipcRenderer.invoke(IPC.liveSubsUpdate, id, patch),
      remove: (id: string): Promise<void> => ipcRenderer.invoke(IPC.liveSubsRemove, id),
      refresh: (id: string): Promise<LiveSubscription | null> =>
        ipcRenderer.invoke(IPC.liveSubsRefresh, id),
      refreshAll: (): Promise<LiveSubscription[]> => ipcRenderer.invoke(IPC.liveSubsRefreshAll),
      onChanged: (cb: () => void): (() => void) => {
        const listener = (): void => cb()
        ipcRenderer.on(IPC.liveSubsChanged, listener)
        return () => ipcRenderer.removeListener(IPC.liveSubsChanged, listener)
      }
    },
    /** 直播源收藏：频道快照独立保存，切换配置源不丢失 */
    favs: {
      list: (): Promise<LiveFavorite[]> => ipcRenderer.invoke(IPC.liveFavsList),
      add: (input: {
        name: string
        note?: string
        url?: string
        originKind?: 'config' | 'subscription'
        channels: Array<{ name: string; url: string; group: string; logo?: string }>
      }): Promise<LiveFavorite> => ipcRenderer.invoke(IPC.liveFavsAdd, input),
      update: (id: string, patch: { name?: string; note?: string }): Promise<LiveFavorite | null> =>
        ipcRenderer.invoke(IPC.liveFavsUpdate, id, patch),
      remove: (id: string): Promise<void> => ipcRenderer.invoke(IPC.liveFavsRemove, id),
      refresh: (id: string): Promise<LiveFavorite | null> =>
        ipcRenderer.invoke(IPC.liveFavsRefresh, id),
      onChanged: (cb: () => void): (() => void) => {
        const listener = (): void => cb()
        ipcRenderer.on(IPC.liveFavsChanged, listener)
        return () => ipcRenderer.removeListener(IPC.liveFavsChanged, listener)
      }
    },
    /** 收藏影视站点：保存站点关键配置，切换配置源仍可复用与分享 */
    siteFavs: {
      list: (): Promise<SiteFavorite[]> => ipcRenderer.invoke(IPC.siteFavsList),
      add: (input: {
        key: string
        name: string
        type: SiteFavorite['type']
        api: string
        sourceName?: string
        header?: Record<string, string>
        ext?: string
        spiderJar?: string
        note?: string
      }): Promise<SiteFavorite> => ipcRenderer.invoke(IPC.siteFavsAdd, input),
      update: (id: string, patch: { name?: string; note?: string }): Promise<SiteFavorite | null> =>
        ipcRenderer.invoke(IPC.siteFavsUpdate, id, patch),
      remove: (id: string): Promise<void> => ipcRenderer.invoke(IPC.siteFavsRemove, id),
      onChanged: (cb: () => void): (() => void) => {
        const listener = (): void => cb()
        ipcRenderer.on(IPC.siteFavsChanged, listener)
        return () => ipcRenderer.removeListener(IPC.siteFavsChanged, listener)
      }
    },
    /** 分享：勾选站点与直播源打包成标准配置源 JSON，压缩为云端短码；对方导入后自动新建配置源 */
    share: {
      encode: (payload: SharePayload): Promise<string> => ipcRenderer.invoke(IPC.shareEncode, payload),
      buildJson: (payload: SharePayload): Promise<string> =>
        ipcRenderer.invoke(IPC.shareBuildJson, payload),
      buildConfigJson: (payload: ConfigSharePayload): Promise<string> =>
        ipcRenderer.invoke(IPC.shareBuildConfigJson, payload),
      uploadJson: (payload: SharePayload | ConfigSharePayload): Promise<{
        ok: boolean
        code?: string
        url?: string
        error?: string
      }> => ipcRenderer.invoke(IPC.shareUploadJson, payload),
      inspect: (code: string): Promise<ShareInspectResult> => ipcRenderer.invoke(IPC.shareInspect, code),
      import: (
        code: string,
        opts?: { applySites?: boolean }
      ): Promise<{
        ok: boolean
        error?: string
        expired?: boolean
        sites: number
        liveSources: number
        sourceName?: string
      }> => ipcRenderer.invoke(IPC.shareImport, code, opts)
    }
  },

  library: {
    get: (): Promise<LibrarySnapshot> => ipcRenderer.invoke(IPC.libraryGet),
    toggleFavorite: (input: Omit<FavoriteItem, 'addedAt'>): Promise<{ favorited: boolean }> =>
      ipcRenderer.invoke(IPC.libraryToggleFavorite, input),
    removeFavorite: (key: string): Promise<void> =>
      ipcRenderer.invoke(IPC.libraryRemoveFavorite, key),
    clearFavorites: (): Promise<void> => ipcRenderer.invoke(IPC.libraryClearFavorites),
    record: (input: Omit<HistoryItem, 'updatedAt'>): Promise<void> =>
      ipcRenderer.invoke(IPC.libraryRecord, input),
    /** key 是归一化片名（HistoryGroup.key），会删掉这部片在所有源上的记录 */
    removeHistory: (key: string): Promise<void> => ipcRenderer.invoke(IPC.libraryRemoveHistory, key),
    clearHistory: (): Promise<void> => ipcRenderer.invoke(IPC.libraryClearHistory)
  },

  player: {
    detect: (): Promise<PlayerInfo[]> => ipcRenderer.invoke(IPC.playerDetect),
    open: (
      url: string,
      title: string,
      options?: { streamToken?: string; useProxy?: boolean }
    ): Promise<{ player: string; args: string[] }> =>
      ipcRenderer.invoke(IPC.playerOpen, url, title, options)
  },

  /** 本地实时音轨转码：杜比 / DTS 音轨实时转 AAC，视频直拷不损失原画画质 */
  transcode: {
    start: (input: {
      url: string
      startSeconds?: number
      timeoutMs?: number
    }): Promise<{
      ok: boolean
      sessionId?: string
      playlistUrl?: string
      error?: string
    }> => ipcRenderer.invoke(IPC.transcodeStart, input),
    stop: (sessionId?: string): Promise<void> => ipcRenderer.invoke(IPC.transcodeStop, sessionId),
    status: (sessionId: string): Promise<{
      sessionId: string
      running: boolean
      ready: boolean
      segments: number
      secondsDone: number
      error?: string
    }> => ipcRenderer.invoke(IPC.transcodeStatus, sessionId),
    available: (): Promise<boolean> => ipcRenderer.invoke(IPC.transcodeAvailable)
  },

  parse: {
    /** 网页型地址走解析换直链；直链会原样返回（direct=true）；网盘地址走蜘蛛+网盘取链 */
    resolve: (
      url: string,
      options?: { flag?: string; prefer?: string; siteKey?: string }
    ): Promise<ParseResult> => ipcRenderer.invoke(IPC.parseResolve, url, options ?? {}),
    /** 将被 Chromium 拦截的第三方 HLS 流切到主进程本地 HTTP/1.1 代理 */
    proxyHls: (url: string, referer?: string): Promise<string> =>
      ipcRenderer.invoke(IPC.parseProxyHls, url, referer)
  },

  netdisk: {
    list: (): Promise<NetdiskAccountStatus[]> => ipcRenderer.invoke(IPC.netdiskList),
    check: (provider?: NetdiskProviderId): Promise<NetdiskAccountStatus[]> =>
      ipcRenderer.invoke(IPC.netdiskCheck, provider),
    qrStart: (provider: NetdiskProviderId): Promise<QrLoginSession> =>
      ipcRenderer.invoke(IPC.netdiskQrStart, provider),
    qrPoll: (sessionId: string): Promise<QrPollResult> =>
      ipcRenderer.invoke(IPC.netdiskQrPoll, sessionId),
    qrCancel: (sessionId: string): Promise<void> =>
      ipcRenderer.invoke(IPC.netdiskQrCancel, sessionId),
    setCredential: (
      provider: NetdiskProviderId,
      credential: string
    ): Promise<NetdiskAccountStatus> =>
      ipcRenderer.invoke(IPC.netdiskSetCredential, provider, credential),
    logout: (provider: NetdiskProviderId): Promise<NetdiskAccountStatus[]> =>
      ipcRenderer.invoke(IPC.netdiskLogout, provider),
    cleanCache: (
      provider?: NetdiskProviderId
    ): Promise<{ removed: number; errors: string[] }> =>
      ipcRenderer.invoke(IPC.netdiskCleanCache, provider),
    copyConfig: (provider: NetdiskProviderId): Promise<{ label: string; length: number }> =>
      ipcRenderer.invoke(IPC.netdiskCopyConfig, provider),
    exportConfig: (): Promise<{ canceled: boolean; filePath?: string; count: number }> =>
      ipcRenderer.invoke(IPC.netdiskExportConfig),
    importConfig: (): Promise<{
      canceled: boolean
      imported: string[]
      skipped: string[]
      accounts: NetdiskAccountStatus[]
    }> => ipcRenderer.invoke(IPC.netdiskImportConfig)
  },

  spider: {
    reloadJs: (): Promise<{ loaded: string[] }> => ipcRenderer.invoke(IPC.spiderReloadJs)
  },

  danmaku: {
    match: (input: {
      title: string
      epName?: string
      epIndex?: number
      animeId?: string
      source?: DanmakuSource
    }): Promise<DanmakuLoadResult> => ipcRenderer.invoke(IPC.danmakuMatch, input),
    search: (keyword: string): Promise<DanmakuAnimeOption[]> =>
      ipcRenderer.invoke(IPC.danmakuSearch, keyword),
    load: (input: {
      source: DanmakuSource
      episodeId: string
      title?: string
      episodeTitle?: string
      animeId?: string
    }): Promise<DanmakuLoadResult> => ipcRenderer.invoke(IPC.danmakuLoad, input),
    loadUrl: (url: string): Promise<DanmakuLoadResult> =>
      ipcRenderer.invoke(IPC.danmakuLoadUrl, url),
    pickFile: (): Promise<DanmakuLoadResult | null> =>
      ipcRenderer.invoke(IPC.danmakuPickFile),
    test: (apiBase?: string): Promise<TestResult> =>
      ipcRenderer.invoke(IPC.danmakuTest, apiBase)
  },
  epg: {
    now: (channelName: string, epgUrls: string[]): Promise<EpgNowResult> =>
      ipcRenderer.invoke(IPC.epgNow, channelName, epgUrls),
    day: (channelName: string, epgUrls: string[]): Promise<EpgDayResult> =>
      ipcRenderer.invoke(IPC.epgDay, channelName, epgUrls)
  },
  subtitle: {
    search: (keyword: string): Promise<SubtitleSearchResult> =>
      ipcRenderer.invoke(IPC.subtitleSearch, keyword),
    fetch: (id: string): Promise<SubtitleFetchResult> => ipcRenderer.invoke(IPC.subtitleFetch, id)
  }
}

export type DesktopApi = typeof api

contextBridge.exposeInMainWorld('api', api)
