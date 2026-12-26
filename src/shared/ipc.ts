/** IPC 通道名常量，主进程与渲染进程共用，避免字符串写错 */
export const IPC = {
  appInfo: 'app:info',
  appCheckUpdate: 'app:check-update',
  appStartupUpdate: 'app:startup-update',
  appDismissStartupUpdate: 'app:dismiss-startup-update',
  openExternal: 'app:open-external',
  windowGetAlwaysOnTop: 'window:get-always-on-top',
  windowSetAlwaysOnTop: 'window:set-always-on-top',
  windowSyncTheme: 'window:sync-theme',

  settingsGet: 'settings:get',
  settingsSet: 'settings:set',

  bossKeyStatus: 'boss-key:status',
  bossKeySuspend: 'boss-key:suspend',
  /** 主进程 → 渲染进程：老板键隐藏/恢复窗口 */
  bossKeyVisibility: 'boss-key:visibility',
  /** 主进程 → 渲染进程：全局快捷键切换直播上一个/下一个频道 */
  liveSwitchChannel: 'live:switch-channel',

  sourcesList: 'sources:list',
  sourcesAdd: 'sources:add',
  sourcesUpdate: 'sources:update',
  sourcesRemove: 'sources:remove',
  sourcesSync: 'sources:sync',
  sourcesSyncAll: 'sources:sync-all',
  sourcesPickFile: 'sources:pick-file',
  sourcesPresets: 'sources:presets',
  sourcesAddPreset: 'sources:add-preset',
  sourcesSetWarehouse: 'sources:set-warehouse',

  companionStatus: 'companion:status',
  companionRestart: 'companion:restart',

  sitesList: 'sites:list',
  sitesSetEnabled: 'sites:set-enabled',
  sitesSetAllEnabled: 'sites:set-all-enabled',
  sitesTest: 'sites:test',
  sitesExportConfig: 'sites:export-config',

  searchRun: 'search:run',
  searchCancel: 'search:cancel',
  /** 主进程 → 渲染进程：每完成一个站点推一次 */
  searchProgress: 'search:progress',

  detailGet: 'detail:get',

  categoryList: 'category:list',
  categoryBrowse: 'category:browse',

  liveSubsList: 'live-subs:list',
  liveSubsAdd: 'live-subs:add',
  liveSubsUpdate: 'live-subs:update',
  liveSubsRemove: 'live-subs:remove',
  liveSubsRefresh: 'live-subs:refresh',
  liveSubsRefreshAll: 'live-subs:refresh-all',
  liveSubsChanged: 'live-subs:changed',
  liveFavsList: 'live-favs:list',
  liveFavsAdd: 'live-favs:add',
  liveFavsUpdate: 'live-favs:update',
  liveFavsRemove: 'live-favs:remove',
  liveFavsRefresh: 'live-favs:refresh',
  liveFavsChanged: 'live-favs:changed',
  siteFavsList: 'site-favs:list',
  siteFavsAdd: 'site-favs:add',
  siteFavsUpdate: 'site-favs:update',
  siteFavsRemove: 'site-favs:remove',
  siteFavsChanged: 'site-favs:changed',
  shareEncode: 'share:encode',
  shareBuildJson: 'share:build-json',
  shareBuildConfigJson: 'share:build-config-json',
  shareUploadJson: 'share:upload-json',
  shareInspect: 'share:inspect',
  shareImport: 'share:import',
  liveLoad: 'live:load',
  liveResolve: 'live:resolve',
  /** 读线路体检缓存 */
  liveHealth: 'live:health',
  /** 体检一批线路（点开频道时懒体检 / 切分组时预热） */
  liveProbe: 'live:probe',
  liveClearHealth: 'live:clear-health',
  liveReportDead: 'live:report-dead',

  libraryGet: 'library:get',
  libraryToggleFavorite: 'library:toggle-favorite',
  libraryRemoveFavorite: 'library:remove-favorite',
  libraryClearFavorites: 'library:clear-favorites',
  libraryRecord: 'library:record',
  libraryRemoveHistory: 'library:remove-history-group',
  libraryClearHistory: 'library:clear-history',

  playerDetect: 'player:detect',
  playerOpen: 'player:open',

  transcodeStart: 'transcode:start',
  transcodeStop: 'transcode:stop',
  transcodeStatus: 'transcode:status',
  transcodeAvailable: 'transcode:available',

  parseResolve: 'parse:resolve',
  parseProxyHls: 'parse:proxy-hls',

  /** 首页内容位。force=true 时忽略缓存重新拉一遍 */
  homeSections: 'home:sections',

  netdiskList: 'netdisk:list',
  netdiskCheck: 'netdisk:check',
  netdiskQrStart: 'netdisk:qr-start',
  netdiskQrPoll: 'netdisk:qr-poll',
  netdiskQrCancel: 'netdisk:qr-cancel',
  netdiskSetCredential: 'netdisk:set-credential',
  netdiskLogout: 'netdisk:logout',
  netdiskCleanCache: 'netdisk:clean-cache',
  netdiskCopyConfig: 'netdisk:copy-config',
  netdiskExportConfig: 'netdisk:export-config',
  netdiskImportConfig: 'netdisk:import-config',

  spiderReloadJs: 'spider:reload-js',

  epgNow: 'epg:now',
  epgDay: 'epg:day',
  subtitleSearch: 'subtitle:search',
  subtitleFetch: 'subtitle:fetch',
  danmakuMatch: 'danmaku:match',
  danmakuSearch: 'danmaku:search',
  danmakuLoad: 'danmaku:load',
  danmakuLoadUrl: 'danmaku:load-url',
  danmakuPickFile: 'danmaku:pick-file',
  danmakuTest: 'danmaku:test'
} as const

export type IpcChannel = (typeof IPC)[keyof typeof IPC]
