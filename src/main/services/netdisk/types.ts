import type {
  NetdiskAccountStatus,
  NetdiskProviderId,
  QrLoginSession,
  QrPollResult,
  SubtitleTrack
} from '@shared/types'

export interface ShareRef {
  provider: NetdiskProviderId
  shareId: string
  passcode?: string
  shareUrl: string
  /** 来自站点详情 vod_play_from 同组线路名 */
  name?: string
}

export interface ShareFileItem {
  provider: NetdiskProviderId
  shareId: string
  passcode?: string
  fileId: string
  fileName: string
  fileSize: number
  isDir: boolean
  parentPath: string
  /** 夸克/UC 列目录返回的文件 token，转存时需要 */
  shareFidToken?: string
  /** 匹配到的同目录外挂字幕 */
  subtitles?: Array<{
    fileId: string
    fileName: string
    shareFidToken?: string
  }>
}

export interface NetdiskPlayRequest {
  provider: NetdiskProviderId
  shareId: string
  passcode?: string
  fileId: string
  fileName: string
  fileSize?: number
  shareFidToken?: string
  /** 若该集带了外挂字幕 */
  subtitleFileId?: string
  subtitleFileName?: string
  subtitleShareFidToken?: string
  cacheDirName: string
}

export interface NetdiskPlayResolved {
  /** 4K 原画直链 */
  url: string
  /** 网盘官方转码流（m3u8 / mp4，适合内嵌播放器） */
  transcodeUrl?: string
  /** 请求原画/转码流必须携带的请求头（仅限主进程代理与外部播放器使用） */
  headers: Record<string, string>
  fileName: string
  fileSize?: number
  format: string
  provider: NetdiskProviderId | 'csp'
  /** 界面展示用的来源名（不填则用 provider 大写） */
  label?: string
  /** 本次转存后的网盘内文件 id（用于账本记录与后续防爆盘清理） */
  savedFileId?: string
  savedSubtitleId?: string
  subtitles?: Array<SubtitleTrack & { headers?: Record<string, string> }>
}

export interface CacheLedgerEntry {
  provider: NetdiskProviderId
  fileId: string
  fileName: string
  sourceKey: string
  savedAt: number
  /** 若伴随转存了外挂字幕，一并记录以便联动清理 */
  extraFileIds?: string[]
}

export interface StoredNetdiskAccount {
  provider: NetdiskProviderId
  cookie?: string
  refreshToken?: string
  accessToken?: string
  expiresAt?: number
  driveId?: string
  nickname?: string
  vipType?: string
  usedBytes?: number
  totalBytes?: number
  cacheFolderId?: string
  cacheFolderName?: string
  expired?: boolean
  checkedAt?: number
}

export interface NetdiskStoreData {
  accounts: Partial<Record<NetdiskProviderId, StoredNetdiskAccount>>
  cacheFiles: CacheLedgerEntry[]
}

export interface NetdiskAuthError extends Error {
  code?: 'AUTH_EXPIRED' | 'UNAUTHENTICATED' | 'RATE_LIMIT' | 'SHARE_INVALID'
}

export interface NetdiskProvider {
  readonly id: NetdiskProviderId
  readonly name: string
  readonly supported: boolean

  matchShareUrl(url: string): ShareRef | null

  startQrLogin(): Promise<QrLoginSession & { internal?: Record<string, unknown> }>
  pollQrLogin(
    session: QrLoginSession & { internal?: Record<string, unknown> }
  ): Promise<QrPollResult & { _account?: StoredNetdiskAccount }>
  cancelQrLogin?(sessionId: string): void

  loginWithManual(credential: string): Promise<StoredNetdiskAccount>
  checkStatus(account: StoredNetdiskAccount): Promise<StoredNetdiskAccount>

  listShareFiles(account: StoredNetdiskAccount, share: ShareRef): Promise<ShareFileItem[]>
  resolvePlay(
    account: StoredNetdiskAccount,
    req: NetdiskPlayRequest
  ): Promise<{ resolved: NetdiskPlayResolved; updatedAccount?: Partial<StoredNetdiskAccount> }>

  cleanupCache(
    account: StoredNetdiskAccount,
    options: { fileIds?: string[]; all?: boolean; cacheDirName: string }
  ): Promise<{ removedIds: string[]; errors: string[] }>

  toStatus?(account: StoredNetdiskAccount | undefined, cacheFileCount: number, cacheDirName: string): NetdiskAccountStatus
}
