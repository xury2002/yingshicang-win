import { extname } from 'node:path'
import QRCode from 'qrcode'
import type { NetdiskProviderId } from '@shared/types'
import type { NetdiskAuthError, NetdiskPlayRequest, ShareFileItem } from './types'

export const VIDEO_EXTS = new Set([
  '.mp4',
  '.mkv',
  '.ts',
  '.flv',
  '.mov',
  '.avi',
  '.webm',
  '.m4v',
  '.rmvb',
  '.wmv',
  '.iso',
  '.mpg',
  '.mpeg'
])

export const SUBTITLE_EXTS = new Set(['.srt', '.ass', '.ssa', '.vtt'])

const DISGUISED_VIDEO_MIN_BYTES = 50 * 1024 * 1024
const EXCLUDED_EXTS = new Set([
  '.exe',
  '.msi',
  '.apk',
  '.dmg',
  '.pkg',
  '.bat',
  '.cmd',
  '.dll',
  '.sys',
  '.zip',
  '.rar',
  '.7z',
  '.tar',
  '.gz',
  '.bz2',
  '.xz',
  '.z01'
])

const AD_NAME_RE =
  /(广告|宣传|扫码|公众号|微信号?|加群|防失联|网址|发布页|备用域名|sample|trailer|预告|福利)/i

export function fileExt(name: string): string {
  return extname(name || '').toLowerCase()
}

export function isVideoFileName(name: string): boolean {
  return VIDEO_EXTS.has(fileExt(name))
}

export function isSubtitleFileName(name: string): boolean {
  return SUBTITLE_EXTS.has(fileExt(name))
}

/** 网盘分享常把视频改名为 .mp3 等防和谐，体积 >= 50MB 且非字幕/可执行/压缩包文件视为视频 */
export function isDisguisedVideoFile(name: string, size: number): boolean {
  const ext = fileExt(name)
  if (!ext || VIDEO_EXTS.has(ext) || SUBTITLE_EXTS.has(ext) || EXCLUDED_EXTS.has(ext)) return false
  return size >= DISGUISED_VIDEO_MIN_BYTES
}

export function detectMediaFormat(name: string): string {
  const ext = fileExt(name)
  return VIDEO_EXTS.has(ext) ? ext.slice(1) : 'mp4'
}

/** 过滤非视频、广告推广及伴随大体积正片出现的贴片小视频 */
export function filterVideoAndSubtitles(items: ShareFileItem[]): {
  videos: ShareFileItem[]
  subtitles: ShareFileItem[]
} {
  const rawVideos = items.filter(
    (f) => !f.isDir && (isVideoFileName(f.fileName) || isDisguisedVideoFile(f.fileName, f.fileSize))
  )
  const subtitles = items.filter((f) => !f.isDir && isSubtitleFileName(f.fileName))

  const hasFeatureFilm = rawVideos.some((v) => v.fileSize > 120 * 1024 * 1024)
  const videos = rawVideos.filter((v) => {
    if (AD_NAME_RE.test(v.fileName)) return false
    if (hasFeatureFilm && v.fileSize > 0 && v.fileSize < 8 * 1024 * 1024) return false
    return true
  })

  // 给每条视频匹配同目录下同名（或同集号）的外挂字幕
  const subByDir = new Map<string, ShareFileItem[]>()
  for (const s of subtitles) {
    const arr = subByDir.get(s.parentPath) ?? []
    arr.push(s)
    subByDir.set(s.parentPath, arr)
  }

  for (const v of videos) {
    const dirSubs = subByDir.get(v.parentPath) ?? subtitles
    if (!dirSubs.length) continue
    const stem = stripExt(v.fileName).toLowerCase()
    const ep = extractEpisodeSortKey(v.fileName)
    const matched = dirSubs.filter((s) => {
      const subStem = stripExt(s.fileName).toLowerCase()
      if (subStem === stem || subStem.startsWith(stem) || stem.startsWith(subStem)) return true
      if (ep.hasNumber) {
        const sep = extractEpisodeSortKey(s.fileName)
        return sep.hasNumber && sep.season === ep.season && sep.episode === ep.episode
      }
      return false
    })
    if (matched.length) {
      v.subtitles = matched.map((m) => ({
        fileId: m.fileId,
        fileName: m.fileName,
        shareFidToken: m.shareFidToken
      }))
    }
  }

  return { videos: naturalSortFiles(videos), subtitles }
}

function stripExt(name: string): string {
  const ext = fileExt(name)
  return ext ? name.slice(0, -ext.length) : name
}

interface SortKey {
  hasNumber: boolean
  explicit: boolean
  season: number
  episode: number
}

export function extractEpisodeSortKey(name: string): SortKey {
  const base = stripExt(name)
  const se = /\bS(\d{1,3})\s*[._-]?E(\d{1,4})\b/i.exec(base)
  if (se) {
    return { hasNumber: true, explicit: true, season: Number(se[1]), episode: Number(se[2]) }
  }
  const ep = /(?:第\s*(\d{1,4})\s*[集话期回篇]|(?:EP?|集)\s*0*(\d{1,4})\b)/i.exec(base)
  if (ep) {
    const num = Number(ep[1] ?? ep[2])
    if (Number.isFinite(num)) {
      return { hasNumber: true, explicit: true, season: 1, episode: num }
    }
  }
  // 匹配文件名里的独立 2~3 位数字序号（避开年份、分辨率、编码、帧率与声道如 DDP2.0/5.1）
  const cleaned = base
    .replace(/\b(?:2160|1080|720|480)[pi]\b/gi, ' ')
    .replace(/\b(?:4k|8k|60fps|120fps|10bit|8bit|hdr\d*\+?)\b/gi, ' ')
    .replace(/\b(?:x|h)\.?(?:264|265)\b/gi, ' ')
    .replace(/\b(?:ddp?|dts|aac|ac3|atmos|truehd)?\s*(?:2\.0|5\.1|7\.1)\b/gi, ' ')
    .replace(/\b(?:19|20)\d{2}\b/g, ' ')
  const nums = [...cleaned.matchAll(/(?:^|[\s._\-\[\(])(\d{1,3})(?=$|[\s._\-\]\)])/g)]
  if (nums.length) {
    const last = Number(nums[nums.length - 1][1])
    if (Number.isFinite(last) && last > 0) {
      return { hasNumber: true, explicit: false, season: 1, episode: last }
    }
  }
  return { hasNumber: false, explicit: false, season: 0, episode: 0 }
}

export function naturalSortFiles<T extends { fileName: string }>(items: T[]): T[] {
  return [...items].sort((a, b) => {
    const ka = extractEpisodeSortKey(a.fileName)
    const kb = extractEpisodeSortKey(b.fileName)
    if (ka.hasNumber && kb.hasNumber) {
      if (ka.season !== kb.season) return ka.season - kb.season
      if (ka.episode !== kb.episode) return ka.episode - kb.episode
    }
    return a.fileName.localeCompare(b.fileName, 'zh-Hans-CN', { numeric: true })
  })
}

export function formatEpisodeDisplayName(fileName: string, size?: number): string {
  const stem = stripExt(fileName).trim()
  const ep = extractEpisodeSortKey(fileName)
  const sizeTag = size && size > 0 ? `[${formatBytes(size)}] ` : ''
  if (ep.explicit && stem.length > 28) {
    const prefix = ep.season > 1 ? `S${String(ep.season).padStart(2, '0')}E` : '第'
    const suffix = ep.season > 1 ? String(ep.episode).padStart(2, '0') : `${ep.episode}集`
    return `${sizeTag}${prefix}${suffix}`
  }
  return `${sizeTag}${stem}`
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return ''
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let val = bytes
  let idx = 0
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024
    idx++
  }
  return `${val >= 10 || idx < 2 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`
}

export function encodeNetdiskUri(item: ShareFileItem): string {
  const qs = new URLSearchParams()
  qs.set('name', item.fileName)
  if (item.fileSize > 0) qs.set('size', String(item.fileSize))
  if (item.passcode) qs.set('pwd', item.passcode)
  if (item.shareFidToken) qs.set('ftok', item.shareFidToken)
  if (item.subtitles?.length) {
    qs.set('subId', item.subtitles[0].fileId)
    qs.set('subName', item.subtitles[0].fileName)
    if (item.subtitles[0].shareFidToken) qs.set('subTok', item.subtitles[0].shareFidToken)
  }
  return `netdisk://${item.provider}/${encodeURIComponent(item.shareId)}/${encodeURIComponent(item.fileId)}?${qs.toString()}`
}

export function decodeNetdiskUri(raw: string): Omit<NetdiskPlayRequest, 'cacheDirName'> | null {
  if (!raw || !raw.startsWith('netdisk://')) return null
  try {
    const u = new URL(raw)
    const provider = u.hostname.toLowerCase() as NetdiskProviderId
    const parts = u.pathname.replace(/^\/+/, '').split('/')
    if (parts.length < 2) return null
    const shareId = decodeURIComponent(parts[0])
    const fileId = decodeURIComponent(parts[1])
    const q = u.searchParams
    return {
      provider,
      shareId,
      fileId,
      passcode: q.get('pwd') || undefined,
      fileName: q.get('name') || `${fileId}.mp4`,
      fileSize: Number(q.get('size') || 0) || undefined,
      shareFidToken: q.get('ftok') || undefined,
      subtitleFileId: q.get('subId') || undefined,
      subtitleFileName: q.get('subName') || undefined,
      subtitleShareFidToken: q.get('subTok') || undefined
    }
  } catch {
    return null
  }
}

export function makeAuthError(
  message: string,
  code: NetdiskAuthError['code'] = 'AUTH_EXPIRED'
): NetdiskAuthError {
  const err = new Error(message) as NetdiskAuthError
  err.code = code
  return err
}

export async function renderQrDataUrl(text: string): Promise<string> {
  return QRCode.toDataURL(text, {
    width: 220,
    margin: 2,
    color: { dark: '#1f2329', light: '#ffffff' }
  })
}

/** 从响应 Set-Cookie 头合并增量 Cookie 到现有 Cookie 串（自动忽略空值并处理删除指令） */
export function mergeCookieString(existing: string, setCookies: string[]): string {
  const jar = new Map<string, string>()
  for (const part of (existing || '').split(';')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    const k = part.slice(0, eq).trim()
    const v = part.slice(eq + 1).trim()
    if (k && v) jar.set(k, v)
  }
  for (const raw of setCookies) {
    const segs = raw.split(';')
    const first = segs[0] ?? ''
    const eq = first.indexOf('=')
    if (eq <= 0) continue
    const k = first.slice(0, eq).trim()
    const v = first.slice(eq + 1).trim()
    if (!k) continue
    const attrs = segs.slice(1).join(';').toLowerCase()
    const isDelete =
      !v ||
      /\bmax-age\s*=\s*0\b/.test(attrs) ||
      /\bexpires\s*=\s*[^;]*\b1970\b/.test(attrs)
    if (isDelete) {
      jar.delete(k)
    } else {
      jar.set(k, v)
    }
  }
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
}
