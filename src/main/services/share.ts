import { brotliCompressSync, brotliDecompressSync, deflateRawSync, inflateRawSync, constants as zlibConstants } from 'node:zlib'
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
/** 紧凑编码前缀：去掉 JSON 字段名与冗余字段，改用行文本 + Brotli，长度约降 30%–45% */
const PREFIX_COMPACT = 'YH2-'
const VALID_MS = 24 * 60 * 60 * 1000
const MAX_CODE_LEN = 2 * 1024 * 1024
const SITE_KEY = 'site-favorites'
const LIVE_KEY = 'live-favorites'

/** 云端 JSON 中转：使用免注册公共粘贴服务 paste.rs，上传后返回 5 位字母数字短码 */
const PASTE_BASE = 'https://paste.rs/'
const CLOUD_KEY_RE = /^[A-Za-z0-9]{5}$/
const PASTE_URL_RE = /^(?:https?:\/\/)?paste\.rs\/([A-Za-z0-9]{4,16})\/?$/i
const MAX_JSON_BYTES = 2 * 1024 * 1024
const CLOUD_TIMEOUT_MS = 15000
const CLOUD_UA = 'YingshiBox/1.0'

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

/** 把字段里的制表符 / 换行替换为空格，避免破坏行文本结构 */
function escField(raw: unknown): string {
  return String(raw ?? '').replace(/[\t\n\r]/g, ' ')
}

/** 站点类型：数字码（0–4）与字符串枚举互转，紧凑格式里只存最短形态 */
function encodeSiteType(type: SiteType): string {
  return String(type)
}
function decodeSiteType(raw: string): SiteType {
  if (/^[0-4]$/.test(raw)) return Number(raw) as SiteType
  return sanitizeSiteType(raw)
}

/** 紧凑行文本格式（版本 2），每行以类型标记开头，字段用 \t 分隔：
 *  2\t<秒级时间戳>
 *  S\t<key>\t<type>\t<name>\t<api>[\tH<headerJson>][\tF<sourceName>][\tN<note>]
 *  L\t<name>\t<url>[\tN<note>][\tK<originKind>]
 *  C\t<name>\t<url>\t<group>[\tG<logo>]   （紧跟其所属 L 行）
 */
function encodeCompact(payload: SharePayload, createdAt: number): string {
  const lines: string[] = [`2\t${Math.floor(createdAt / 1000)}`]
  for (const s of payload.sites ?? []) {
    let line = ['S', escField(s.key), encodeSiteType(s.type), escField(s.name), escField(s.api)].join('\t')
    if (s.header && Object.keys(s.header).length) line += `\tH${JSON.stringify(s.header)}`
    if (s.sourceName) line += `\tF${escField(s.sourceName)}`
    if (s.note) line += `\tN${escField(s.note)}`
    lines.push(line)
  }
  for (const l of payload.liveSources ?? []) {
    let line = ['L', escField(l.name), escField(l.url)].join('\t')
    if (l.note) line += `\tN${escField(l.note)}`
    if (l.originKind) line += `\tK${l.originKind}`
    lines.push(line)
    for (const c of l.channels ?? []) {
      let cl = ['C', escField(c.name), escField(c.url), escField(c.group)].join('\t')
      if (c.logo) cl += `\tG${escField(c.logo)}`
      lines.push(cl)
    }
  }
  return lines.join('\n')
}

function decodeCompact(text: string): ShareInspectResult {
  const lines = text.split('\n')
  if (!lines.length) return { ok: false, error: '分享码内容无效' }
  const head = lines[0].split('\t')
  if (head[0] !== '2') return { ok: false, error: '不支持的分享码版本' }
  const createdAt = Number(head[1]) * 1000
  if (!Number.isFinite(createdAt) || createdAt <= 0) return { ok: false, error: '分享码缺少有效时间' }

  const sites: SiteFavorite[] = []
  const liveSources: LiveFavorite[] = []
  let currentLive: LiveFavorite | null = null
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split('\t')
    const tag = cols[0]
    if (tag === 'S') {
      let header: Record<string, string> | undefined
      let sourceName: string | undefined
      let note: string | undefined
      for (let j = 5; j < cols.length; j++) {
        const cell = cols[j]
        const k = cell[0]
        const v = cell.slice(1)
        if (k === 'H') {
          try {
            header = sanitizeHeader(JSON.parse(v))
          } catch {
            /* 忽略损坏的 header */
          }
        } else if (k === 'F') sourceName = v
        else if (k === 'N') note = v
      }
      sites.push({
        id: '',
        key: cols[1] ?? '',
        type: decodeSiteType(cols[2] ?? ''),
        name: cols[3] ?? '',
        api: cols[4] ?? '',
        ...(header ? { header } : {}),
        ...(sourceName ? { sourceName } : {}),
        ...(note ? { note } : {}),
        addedAt: createdAt
      })
    } else if (tag === 'L') {
      let note: string | undefined
      let originKind: 'config' | 'subscription' | undefined
      for (let j = 3; j < cols.length; j++) {
        const cell = cols[j]
        const k = cell[0]
        const v = cell.slice(1)
        if (k === 'N') note = v
        else if (k === 'K' && (v === 'config' || v === 'subscription')) originKind = v
      }
      currentLive = {
        id: '',
        name: cols[1] ?? '',
        url: cols[2] ?? '',
        ...(note ? { note } : {}),
        ...(originKind ? { originKind } : {}),
        channels: [],
        addedAt: createdAt
      }
      liveSources.push(currentLive)
    } else if (tag === 'C' && currentLive) {
      let logo: string | undefined
      for (let j = 4; j < cols.length; j++) {
        const cell = cols[j]
        if (cell[0] === 'G') logo = cell.slice(1)
      }
      currentLive.channels.push({
        name: cols[1] ?? '',
        url: cols[2] ?? '',
        group: cols[3] ?? '其它',
        ...(logo ? { logo } : {})
      })
    }
  }
  return {
    ok: true,
    createdAt,
    sites: sanitizeSites(sites),
    liveSources: sanitizeLiveSources(liveSources)
  }
}

/** 生成可读的分享 JSON 文本（含 createdAt，用于导出 .json 文件与上传云端） */
export function buildShareJson(payload: SharePayload): string {
  return JSON.stringify(
    { v: 1, createdAt: Date.now(), sites: payload.sites ?? [], liveSources: payload.liveSources ?? [] },
    null,
    2
  )
}

/** 校验一份分享内容对象的结构与 1 天有效期 */
export function inspectShareObject(data: unknown): ShareInspectResult {
  if (!data || typeof data !== 'object') return { ok: false, error: '分享内容无效' }
  const obj = data as Record<string, unknown>
  if (obj.v !== 1) return { ok: false, error: '不支持的分享内容版本' }
  const createdAt = Number(obj.createdAt)
  if (!Number.isFinite(createdAt) || createdAt <= 0) return { ok: false, error: '分享内容缺少有效时间' }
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

/** 解析分享 JSON 文本（云端取回或本地 .json 文件） */
export function inspectShareJson(text: string): ShareInspectResult {
  const raw = text.trim().replace(/^\uFEFF/, '')
  if (!raw) return { ok: false, error: '分享内容为空' }
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch {
    return { ok: false, error: 'JSON 内容已损坏或无法解析' }
  }
  return inspectShareObject(data)
}

export function encodeShare(payload: SharePayload): string {
  const createdAt = Date.now()
  const json = JSON.stringify({ ...payload, v: 1, createdAt })
  const compact = encodeCompact(payload, createdAt)
  const compressed = brotliCompressSync(Buffer.from(compact, 'utf8'), {
    params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 }
  })
  // 极端情况下 Brotli 反而变大，则退回旧格式，保证不会更差
  if (compressed.length >= Buffer.byteLength(json, 'utf8')) {
    return PREFIX + toBase64Url(deflateRawSync(Buffer.from(json, 'utf8'), { level: 9 }))
  }
  return PREFIX_COMPACT + toBase64Url(compressed)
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
  const isCompact = text.startsWith(PREFIX_COMPACT)
  const isLegacy = text.startsWith(PREFIX)
  if (!isCompact && !isLegacy) return { ok: false, error: '分享码格式不正确' }
  if (text.length > MAX_CODE_LEN) return { ok: false, error: '分享码过长' }
  const prefix = isCompact ? PREFIX_COMPACT : PREFIX
  let res: ShareInspectResult
  try {
    const plain = isCompact
      ? brotliDecompressSync(fromBase64Url(text.slice(prefix.length))).toString('utf8')
      : inflateRawSync(fromBase64Url(text.slice(prefix.length))).toString('utf8')
    if (isCompact) {
      res = decodeCompact(plain)
    } else {
      const data: unknown = JSON.parse(plain)
      if (!data || typeof data !== 'object') return { ok: false, error: '分享码内容无效' }
      const obj = data as Record<string, unknown>
      if (obj.v !== 1) return { ok: false, error: '不支持的分享码版本' }
      const createdAt = Number(obj.createdAt)
      if (!Number.isFinite(createdAt) || createdAt <= 0) return { ok: false, error: '分享码缺少有效时间' }
      res = {
        ok: true,
        createdAt,
        sites: sanitizeSites(obj.sites),
        liveSources: sanitizeLiveSources(obj.liveSources)
      }
    }
  } catch {
    return { ok: false, error: '分享码已损坏或无法解析' }
  }
  if (!res.ok) return res
  const createdAt = res.createdAt ?? 0
  const age = Date.now() - createdAt
  if (age > VALID_MS) return { ok: false, expired: true, createdAt, error: '分享码已超过 1 天有效期' }
  if (age < -60 * 1000) return { ok: false, error: '分享码时间异常，请检查系统时间' }
  return res
}

export interface ShareImportResult {
  ok: boolean
  error?: string
  expired?: boolean
  sites: number
  liveSources: number
}

export interface CloudUploadResult {
  ok: boolean
  code?: string
  url?: string
  error?: string
}

/** 把分享 JSON 文本上传到公共粘贴服务，返回 5 位字母数字短码 */
export async function uploadShareJson(payload: SharePayload): Promise<CloudUploadResult> {
  const json = buildShareJson(payload)
  if (Buffer.byteLength(json, 'utf8') > MAX_JSON_BYTES) {
    return { ok: false, error: '分享内容过大，无法上传云端，请改用本地分享码或 .yhshare 文件' }
  }
  try {
    const res = await fetch(PASTE_BASE, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'User-Agent': CLOUD_UA },
      body: json,
      signal: AbortSignal.timeout(CLOUD_TIMEOUT_MS)
    })
    if (!res.ok) return { ok: false, error: `云端上传失败（HTTP ${res.status}），请稍后重试` }
    const body = (await res.text()).trim()
    const code = body.match(PASTE_URL_RE)?.[1] ?? body.split('/').pop()?.trim()
    if (!code || !CLOUD_KEY_RE.test(code)) {
      return { ok: false, error: '云端返回的短码格式异常，请改用本地分享码' }
    }
    return { ok: true, code, url: `${PASTE_BASE}${code}` }
  } catch (err) {
    return { ok: false, error: `无法连接云端分享服务：${(err as Error).message}` }
  }
}

/** 凭 5 位短码（或 paste.rs 链接）从云端取回 JSON 并校验 */
async function fetchCloudJson(input: string): Promise<ShareInspectResult> {
  const trimmed = input.trim().replace(/^\uFEFF/, '')
  const code = trimmed.match(PASTE_URL_RE)?.[1] ?? trimmed
  if (!CLOUD_KEY_RE.test(code)) {
    return { ok: false, error: '云端短码应为 5 位字母数字，请检查后重试' }
  }
  try {
    const res = await fetch(`${PASTE_BASE}${code}`, {
      method: 'GET',
      headers: { 'User-Agent': CLOUD_UA },
      signal: AbortSignal.timeout(CLOUD_TIMEOUT_MS)
    })
    if (res.status === 404) return { ok: false, error: '云端短码不存在或已过期' }
    if (!res.ok) return { ok: false, error: `云端取回失败（HTTP ${res.status}）` }
    const text = await res.text()
    if (Buffer.byteLength(text, 'utf8') > MAX_JSON_BYTES) {
      return { ok: false, error: '云端分享内容过大' }
    }
    const inspected = inspectShareJson(text)
    if (!inspected.ok) {
      return {
        ok: false,
        expired: inspected.expired,
        createdAt: inspected.createdAt,
        error: inspected.expired
          ? '云端分享已超过 1 天有效期'
          : (inspected.error ?? '云端内容不是有效的分享 JSON')
      }
    }
    return inspected
  } catch (err) {
    return { ok: false, error: `无法连接云端分享服务：${(err as Error).message}` }
  }
}

/** 统一解析入口：自动识别本地压缩分享码（YH1/YH2）、分享 JSON 文本、云端 5 位短码 */
export async function inspectShare(code: string): Promise<ShareInspectResult> {
  const text = code.trim().replace(/^\uFEFF/, '')
  if (!text) return { ok: false, error: '请填入分享码' }
  if (text.startsWith(PREFIX_COMPACT) || text.startsWith(PREFIX)) return decodeRaw(text)
  if (text.startsWith('{')) return inspectShareJson(text)
  if (PASTE_URL_RE.test(text) || CLOUD_KEY_RE.test(text)) return fetchCloudJson(text)
  return { ok: false, error: '分享码格式不正确（支持 YH 分享码、5 位云端短码或分享 JSON）' }
}

/** 将已校验的分享内容落库到本地收藏，返回新增条数 */
export async function importInspectedShare(
  res: ShareInspectResult,
  opts?: { applySites?: boolean }
): Promise<ShareImportResult> {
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

/** 校验并导入分享内容（自动识别分享码 / JSON / 云端短码）到本地收藏，返回新增条数 */
export async function importShare(
  code: string,
  opts?: { applySites?: boolean }
): Promise<ShareImportResult> {
  return importInspectedShare(await inspectShare(code), opts)
}
