import { deflateRawSync, inflateRawSync } from 'node:zlib'
import type {
  FavoriteChannel,
  LiveFavorite,
  ShareInspectResult,
  SharePayload,
  SiteFavorite,
  SiteType
} from '@shared/types'
import { siteFavoriteFingerprint } from './siteFavorites'
import { upsertSharedSitesSource } from './sources'
import { readStore, writeStore } from './store'

/**
 * 本地分享码：把勾选的收藏站点与收藏直播源压缩编码成一段文本码，
 * 对方复制填入即可接收。码内嵌生成时间，接收端校验 1 天内有效。
 * 不依赖任何服务器，也不托管任何内容。
 */

const PREFIX = 'YH1-'
const VALID_MS = 24 * 60 * 60 * 1000
const MAX_CODE_LEN = 2 * 1024 * 1024
const SITE_KEY = 'site-favorites'
const LIVE_KEY = 'live-favorites'

/** 导入完成后由主进程注入，用于通知渲染层刷新收藏并作废直播缓存 */
let onImported: (() => void) | null = null
export function setShareImportHandler(fn: (() => void) | null): void {
  onImported = fn
}

function toBase64Url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function fromBase64Url(text: string): Buffer {
  const pad = text.length % 4 ? '='.repeat(4 - (text.length % 4)) : ''
  return Buffer.from(text.replace(/-/g, '+').replace(/_/g, '/') + pad, 'base64')
}

export function encodeShare(payload: SharePayload): string {
  const json = JSON.stringify({ ...payload, v: 1, createdAt: Date.now() })
  return PREFIX + toBase64Url(deflateRawSync(Buffer.from(json, 'utf8'), { level: 9 }))
}

function sanitizeSiteType(raw: unknown): SiteType {
  if (raw === 0 || raw === 1 || raw === 2 || raw === 3 || raw === 4) return raw
  if (raw === 'netdisk_spider' || raw === 'js_spider' || raw === 't4' || raw === 'csp_jar') return raw
  return 3
}

function sanitizeHeader(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string' && v) out[k] = v
  }
  return Object.keys(out).length ? out : undefined
}

function sanitizeSites(raw: unknown): SiteFavorite[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((x): x is Record<string, unknown> => Boolean(x) && typeof x === 'object')
    .map((x) => ({
      id: String(x.id ?? ''),
      key: String(x.key ?? ''),
      name: String(x.name ?? ''),
      type: sanitizeSiteType(x.type),
      api: String(x.api ?? ''),
      ...(typeof x.sourceName === 'string' && x.sourceName.trim()
        ? { sourceName: x.sourceName.trim() }
        : {}),
      ...(sanitizeHeader(x.header) ? { header: sanitizeHeader(x.header) } : {}),
      ...(typeof x.note === 'string' && x.note.trim() ? { note: x.note.trim() } : {}),
      addedAt: Date.now()
    }))
    .filter((x) => x.key && x.name && x.api)
}

function sanitizeChannels(raw: unknown): FavoriteChannel[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((c): c is Record<string, unknown> => Boolean(c) && typeof c === 'object')
    .map((c) => ({
      name: String(c.name ?? ''),
      url: String(c.url ?? ''),
      group: String(c.group ?? '其它'),
      ...(typeof c.logo === 'string' && c.logo ? { logo: c.logo } : {})
    }))
    .filter((c) => c.name && c.url)
}

function sanitizeLiveSources(raw: unknown): LiveFavorite[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((x): x is Record<string, unknown> => Boolean(x) && typeof x === 'object')
    .map((x) => ({
      id: String(x.id ?? ''),
      name: String(x.name ?? ''),
      ...(typeof x.note === 'string' && x.note.trim() ? { note: x.note.trim() } : {}),
      url: String(x.url ?? ''),
      ...(x.originKind === 'config' || x.originKind === 'subscription'
        ? { originKind: x.originKind as 'config' | 'subscription' }
        : {}),
      channels: sanitizeChannels(x.channels),
      addedAt: Date.now()
    }))
    .filter((x) => x.name && x.channels.length)
}

function decodeRaw(code: string): ShareInspectResult {
  const text = code.trim()
  if (!text) return { ok: false, error: '请填入分享码' }
  if (!text.startsWith(PREFIX)) return { ok: false, error: '分享码格式不正确' }
  if (text.length > MAX_CODE_LEN) return { ok: false, error: '分享码过长' }
  let data: unknown
  try {
    const json = inflateRawSync(fromBase64Url(text.slice(PREFIX.length))).toString('utf8')
    data = JSON.parse(json)
  } catch {
    return { ok: false, error: '分享码已损坏或无法解析' }
  }
  if (!data || typeof data !== 'object') return { ok: false, error: '分享码内容无效' }
  const obj = data as Record<string, unknown>
  if (obj.v !== 1) return { ok: false, error: '不支持的分享码版本' }
  const createdAt = Number(obj.createdAt)
  if (!Number.isFinite(createdAt) || createdAt <= 0) return { ok: false, error: '分享码缺少有效时间' }
  const age = Date.now() - createdAt
  if (age > VALID_MS) return { ok: false, expired: true, createdAt, error: '分享码已超过 1 天有效期' }
  if (age < -60 * 1000) return { ok: false, error: '分享码时间异常，请检查系统时间' }
  return {
    ok: true,
    createdAt,
    sites: sanitizeSites(obj.sites),
    liveSources: sanitizeLiveSources(obj.liveSources)
  }
}

export function inspectShare(code: string): ShareInspectResult {
  return decodeRaw(code)
}

/** 校验并导入分享码内容到本地收藏，返回新增条数 */
export async function importShare(
  code: string,
  opts?: { applySites?: boolean }
): Promise<{
  ok: boolean
  error?: string
  expired?: boolean
  sites: number
  liveSources: number
}> {
  const res = decodeRaw(code)
  if (!res.ok) {
    return { ok: false, error: res.error, expired: res.expired, sites: 0, liveSources: 0 }
  }
  const incomingSites = res.sites ?? []
  const incomingLive = res.liveSources ?? []

  const sites = await readStore<SiteFavorite[]>(SITE_KEY, [])
  const live = await readStore<LiveFavorite[]>(LIVE_KEY, [])
  const siteFp = (f: SiteFavorite): string => siteFavoriteFingerprint(f)
  const liveFp = (f: LiveFavorite): string =>
    `${f.name}::${f.url}::${f.channels[0]?.url ?? ''}`
  const siteSeen = new Set((Array.isArray(sites) ? sites : []).map(siteFp))
  const liveSeen = new Set((Array.isArray(live) ? live : []).map(liveFp))

  const nextSites = [...(Array.isArray(sites) ? sites : [])]
  let addedSites = 0
  for (const f of incomingSites) {
    const fp = siteFp(f)
    if (siteSeen.has(fp)) continue
    siteSeen.add(fp)
    nextSites.push({ ...f, id: `${f.id}-${Date.now().toString(36)}` })
    addedSites++
  }
  const nextLive = [...(Array.isArray(live) ? live : [])]
  let addedLive = 0
  for (const f of incomingLive) {
    const fp = liveFp(f)
    if (liveSeen.has(fp)) continue
    liveSeen.add(fp)
    nextLive.push({ ...f, id: `${f.id}-${Date.now().toString(36)}` })
    addedLive++
  }

  if (addedSites) writeStore(SITE_KEY, nextSites)
  if (addedLive) writeStore(LIVE_KEY, nextLive)
  if (addedSites || addedLive) onImported?.()
  // 全新安装的欢迎页导入分享码时，把站点一并落地成本地配置源，
  // 否则收藏站点不会进入可搜索列表，用户仍卡在欢迎页无法观看。
  if (opts?.applySites && incomingSites.length) {
    await upsertSharedSitesSource(incomingSites)
  }
  return { ok: true, sites: addedSites, liveSources: addedLive }
}
