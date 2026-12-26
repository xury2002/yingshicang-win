import type { LiveHealth, LiveHealthReason } from '@shared/types'
import { isHttpUrl } from '@shared/liveUrl'
import { DEFAULT_UA, matchHeaderRules } from './http'
import { registerDynamicHeaders } from './streamResolve'
import { getSettings } from './settings'
import { getParsed, listSources } from './sources'
import { readStore, writeStore } from './store'

/**
 * 直播线路体检 —— 三层全链路探测。
 *
 * 一条 m3u8 地址「能打开」不等于「能播」。真实链路是三层：
 *   L1 清单     GET 地址本身，返回 #EXTM3U
 *   L2 变体/媒体 master 列表里取第一个变体，或直接取 media 列表的第一个分片
 *   L3 分片     真正拉第一个 .ts/.m4s，拿到 200 才证明能出画面
 * 旧版只读 L1 前 4KB 就判可用，实测存在大量「清单 OK、分片超时」的误判，
 * 表现成「测速说能用、点开却黑屏」。现在只有走到 L3 且分片成功才算 ok。
 *
 * 探测全程只读每个响应的前几 KB 就主动断开 —— 直播流不会结束，绝不能整条拉下来。
 */

const STORE = 'live-health'
/** 每层最多读这么多字节：master/media 播放列表与分片头都在最前面 */
const MAX_BYTES = 32768
/** 探测通的线路 30 分钟内不重复探；不通的 3 分钟后重试（公开源恢复得很快） */
const OK_TTL = 30 * 60 * 1000
const FAIL_TTL = 3 * 60 * 1000
const DEFAULT_TIMEOUT = 6
const MAX_CONCURRENCY = 8
/** 一次 IPC 最多探这么多条，防止界面手滑传进来 800 条把网络打满 */
const MAX_URLS = 60

export type HealthMap = Record<string, LiveHealth>

export function isFresh(h: LiveHealth | undefined, now = Date.now()): boolean {
  if (!h?.at) return false
  return now - h.at < (h.ok ? OK_TTL : FAIL_TTL)
}

interface FetchOutcome {
  status: number
  contentType: string
  text: string
  buf: Buffer
  finalUrl: string
  ms: number
  error?: string
  reason?: LiveHealthReason
}

/** 读一个 URL 的前 MAX_BYTES 字节就断开 */
async function fetchHead(
  url: string,
  timeoutMs: number,
  header: Record<string, string>
): Promise<FetchOutcome> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const started = Date.now()
  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      headers: { 'User-Agent': DEFAULT_UA, Accept: '*/*', ...header }
    })
    const contentType = res.headers.get('content-type') ?? ''
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined)
      return {
        status: res.status,
        contentType,
        text: '',
        buf: Buffer.alloc(0),
        finalUrl: res.url || url,
        ms: Date.now() - started,
        error: `HTTP ${res.status}`,
        reason: 'http'
      }
    }
    let buf = Buffer.alloc(0)
    const reader = res.body?.getReader()
    if (reader) {
      const decoder = new TextDecoder('utf-8')
      while (buf.length < MAX_BYTES) {
        const { done, value } = await reader.read()
        if (done) break
        buf = Buffer.concat([buf, Buffer.from(value)])
      }
      await reader.cancel().catch(() => undefined)
    }
    return {
      status: res.status,
      contentType,
      text: decoderSafe(buf),
      buf,
      finalUrl: res.url || url,
      ms: Date.now() - started
    }
  } catch (err) {
    const e = err as Error
    const cause = (e.cause as { code?: string } | undefined)?.code ?? ''
    let reason: LiveHealthReason = 'network'
    let message = e.message || '网络错误'
    if (e.name === 'AbortError') {
      reason = 'timeout'
      message = `超时（${Math.round(timeoutMs / 1000)}s）`
    } else if (/CERT|SSL|TLS/i.test(cause) || /certificate|ssl/i.test(message)) {
      reason = 'cert'
      message = '证书或 TLS 握手失败'
    } else if (/RESET|ECONNRESET/i.test(cause)) {
      reason = 'reset'
      message = '连接被重置'
    } else if (/REFUSED/i.test(cause)) {
      reason = 'network'
      message = '连接被拒绝'
    } else if (/NOTFOUND|ENOTFOUND/i.test(cause)) {
      reason = 'network'
      message = '域名解析失败'
    }
    return {
      status: 0,
      contentType: '',
      text: '',
      buf: Buffer.alloc(0),
      finalUrl: url,
      ms: Date.now() - started,
      error: message,
      reason
    }
  } finally {
    clearTimeout(timer)
  }
}

function decoderSafe(buf: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: false }).decode(buf)
  } catch {
    return buf.toString('utf8')
  }
}

/** 从播放列表里取第一条地址，并判断是 master 还是 media */
function firstEntry(text: string, base: string): { url: string; master: boolean } | null {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  const master = lines.some((l) => l.startsWith('#EXT-X-STREAM-INF'))
  for (const line of lines) {
    if (line.startsWith('#')) continue
    // 跳过 #EXT-X-KEY / #EXT-X-MAP 属性的值行（非注释但不该当地址）
    try {
      return { url: new URL(line, base).href, master }
    } catch {
      continue
    }
  }
  return null
}

/** 判断是不是分片（非 m3u8、且是视频类 content-type） */
function looksLikeSegment(res: FetchOutcome): boolean {
  if (res.error) return false
  if (/#EXTM3U/i.test(res.text)) return false
  if (!res.status || res.status >= 400) return false
  const ct = res.contentType.toLowerCase()
  return /video|mpegurl|octet-stream|mp2t|mp4|ts/i.test(ct)
}

/** 地址本身是否属于「注定不可播」的类型，探测前就拦下，省得白等超时 */
function precheck(url: string): { reason: LiveHealthReason; error: string } | null {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return { reason: 'network', error: '地址格式不合法' }
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  // 本机地址：安卓 TVBox 的本地服务（127.0.0.1:5266/iptv.m3u）在 Windows 上不存在
  if (host === 'localhost' || host === '127.0.0.1' || host === '0.0.0.0' || host === '::1') {
    return { reason: 'local', error: '本机地址，当前设备没有对应服务' }
  }
  // 私网 / 保留地址：公网无法直连
  if (/^10\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host)) {
    return { reason: 'intranet', error: '内网地址，公网无法直连' }
  }
  const m172 = /^172\.(\d+)\./.exec(host)
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) {
    return { reason: 'intranet', error: '内网地址，公网无法直连' }
  }
  // 运营商 IPTV 专网：带 accountinfo / tenantId 鉴权参数，普通宽带拿不到
  if (/(accountinfo|tenantId|GuardEncType)/i.test(parsed.search)) {
    return { reason: 'intranet', error: '运营商专网源，需对应内网与鉴权，公网不可播' }
  }
  return null
}

/* ===================== 编码识别（测速结果展示 + 不可播线路过滤） ===================== */

/** TS 流类型（PMT stream_type）对应的编码名称 */
function codecFromStreamType(type: number): { kind: 'video' | 'audio'; name: string; unsupported?: boolean } | null {
  switch (type) {
    case 0x01:
      return { kind: 'video', name: 'MPEG-1', unsupported: true }
    case 0x02:
      return { kind: 'video', name: 'MPEG-2', unsupported: true }
    case 0x10:
      return { kind: 'video', name: 'MPEG-4', unsupported: true }
    case 0x1b:
      return { kind: 'video', name: 'H.264' }
    case 0x24:
      return { kind: 'video', name: 'HEVC' }
    case 0x03:
    case 0x04:
      return { kind: 'audio', name: 'MP2' }
    case 0x0f:
      return { kind: 'audio', name: 'AAC' }
    case 0x11:
      return { kind: 'audio', name: 'AAC-LATM' }
    case 0x81:
      return { kind: 'audio', name: 'AC3' }
    case 0x87:
      return { kind: 'audio', name: 'EAC3' }
    default:
      return null
  }
}

/** 解析 HLS master 播放列表里的 CODECS 属性（avc1 / hvc1 / mp4a 等） */
export function parseCodecString(raw: string): { videoCodec?: string; audioCodec?: string; unsupported?: boolean } {
  const out: { videoCodec?: string; audioCodec?: string; unsupported?: boolean } = {}
  const list = String(raw || '')
    .split(',')
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean)
  for (const c of list) {
    if (/^avc1|^avc3/.test(c)) {
      out.videoCodec = 'H.264'
      // avc1.PPCCLL：PP=42 基线 / 4D 主体 / 58 扩展 / 64 高 / 6E 高10 / 7A 高4:2:2
      const m = /^avc[13]\.([0-9a-f]{2})/.exec(c)
      if (m && ['6e', '7a', 'f4'].includes(m[1])) {
        out.videoCodec = m[1] === '6e' ? 'H.264 10-bit' : 'H.264 High 4:2:2'
        out.unsupported = true
      }
    } else if (/^hvc1|^hev1/.test(c)) {
      out.videoCodec = 'HEVC'
    } else if (/^mp4a\.40/.test(c)) {
      out.audioCodec = 'AAC'
    } else if (/^mp4a\.(69|6b)/.test(c)) {
      out.audioCodec = 'MP3'
    } else if (/^mp4a\.(a5|a6)/.test(c)) {
      out.audioCodec = 'AC3'
    } else if (/^ec-3/.test(c)) {
      out.audioCodec = 'EAC3'
    } else if (/^ac-3/.test(c)) {
      out.audioCodec = 'AC3'
    } else if (/^mp2/.test(c)) {
      out.audioCodec = 'MP2'
    }
  }
  return out
}

/** 去掉 H.264 NAL 里的防竞争字节 00 00 03 → 00 00 */
function unescapeNal(nal: Buffer): Buffer {
  const out: number[] = []
  for (let i = 0; i < nal.length; i++) {
    if (i + 2 < nal.length && nal[i] === 0 && nal[i + 1] === 0 && nal[i + 2] === 3) {
      out.push(0, 0)
      i += 2
    } else {
      out.push(nal[i])
    }
  }
  return Buffer.from(out)
}

class BitReader {
  private pos = 0
  constructor(private readonly data: Buffer) {}
  u(n: number): number {
    let v = 0
    for (let i = 0; i < n; i++) {
      const byte = this.data[this.pos >> 3] ?? 0
      const bit = (byte >> (7 - (this.pos & 7))) & 1
      v = (v << 1) | bit
      this.pos++
    }
    return v >>> 0
  }
  ue(): number {
    let zeros = 0
    while (this.pos < this.data.length * 8 && this.u(1) === 0) {
      zeros++
      if (zeros > 31) return 0
    }
    if (!zeros) return 0
    return (1 << zeros) - 1 + this.u(zeros)
  }
  se(): number {
    const v = this.ue()
    return v & 1 ? (v + 1) >> 1 : -(v >> 1)
  }
}

/** 解析 H.264 SPS，返回分辨率与 profile_idc */
function parseH264Sps(nal: Buffer): { width: number; height: number; profile: number } | null {
  try {
    // nal 含 1 字节 NAL 头（0x67），RBSP 从下一字节开始
    const rbsp = unescapeNal(nal.subarray(1))
    const r = new BitReader(rbsp)
    const profile = r.u(8)
    r.u(8) // constraint flags
    r.u(8) // level_idc
    r.ue() // seq_parameter_set_id
    let chromaFormat = 1
    if ([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].includes(profile)) {
      chromaFormat = r.ue()
      if (chromaFormat === 3) r.u(1)
      r.ue() // bit_depth_luma_minus8
      r.ue() // bit_depth_chroma_minus8
      r.u(1) // qpprime_y_zero_transform_bypass_flag
      if (r.u(1)) {
        const count = chromaFormat !== 3 ? 8 : 12
        for (let i = 0; i < count; i++) {
          if (!r.u(1)) continue
          const size = i < 6 ? 16 : 64
          let last = 8
          let next = 8
          for (let j = 0; j < size; j++) {
            if (next !== 0) next = (last + r.se() + 256) % 256
            last = next === 0 ? last : next
          }
        }
      }
    }
    r.ue() // log2_max_frame_num_minus4
    const pocType = r.ue()
    if (pocType === 0) {
      r.ue()
    } else if (pocType === 1) {
      r.u(1)
      r.se()
      r.se()
      const numRef = r.ue()
      for (let i = 0; i < numRef; i++) r.se()
    }
    r.ue() // max_num_ref_frames
    r.u(1) // gaps_in_frame_num_value_allowed_flag
    const widthMbs = r.ue() + 1
    const heightMapUnits = r.ue() + 1
    const frameMbsOnly = r.u(1)
    if (!frameMbsOnly) r.u(1)
    r.u(1) // direct_8x8_inference_flag
    let cropL = 0
    let cropR = 0
    let cropT = 0
    let cropB = 0
    if (r.u(1)) {
      cropL = r.ue()
      cropR = r.ue()
      cropT = r.ue()
      cropB = r.ue()
    }
    const cropUnitX = chromaFormat === 0 ? 1 : chromaFormat === 3 ? 1 : 2
    const cropUnitY = (chromaFormat === 0 ? 1 : chromaFormat === 1 ? 2 : 1) * (2 - frameMbsOnly)
    const width = widthMbs * 16 - (cropL + cropR) * cropUnitX
    const height = (2 - frameMbsOnly) * heightMapUnits * 16 - (cropT + cropB) * cropUnitY
    if (width <= 0 || height <= 0 || width > 16384 || height > 16384) return null
    return { width, height, profile }
  } catch {
    return null
  }
}

/** 从 TS 分片头部解析视频/音频编码与分辨率（PAT → PMT → H.264 SPS） */
export function parseTsCodecs(buf: Buffer): {
  videoCodec?: string
  audioCodec?: string
  width?: number
  height?: number
  unsupported?: boolean
} {
  const info: { videoCodec?: string; audioCodec?: string; width?: number; height?: number; unsupported?: boolean } = {}
  if (buf.length < 188 * 2) return info
  let start = -1
  for (let i = 0; i < Math.min(188, buf.length); i++) {
    if (buf[i] === 0x47) {
      start = i
      break
    }
  }
  if (start < 0) return info
  const pmtPids = new Set<number>()
  const streams: Array<{ pid: number; type: number }> = []
  const videoChunks: Buffer[] = []
  for (let off = start; off + 188 <= buf.length; off += 188) {
    if (buf[off] !== 0x47) continue
    const pusi = (buf[off + 1] & 0x40) !== 0
    const pid = ((buf[off + 1] & 0x1f) << 8) | buf[off + 2]
    const afc = (buf[off + 3] >> 4) & 0x3
    if (!(afc & 1)) continue
    let p = off + 4
    if (afc & 2) p += 1 + buf[p]
    if (p >= off + 188) continue
    if (pid === 0 && pusi) {
      // PAT：跳过 pointer_field 后解析 program → PMT PID
      p += 1 + buf[p]
      const sectionLen = ((buf[p + 1] & 0x0f) << 8) | buf[p + 2]
      const end = Math.min(off + 188, p + 3 + sectionLen - 4)
      let q = p + 8
      while (q + 4 <= end) {
        const prog = (buf[q] << 8) | buf[q + 1]
        const mapPid = ((buf[q + 2] & 0x1f) << 8) | buf[q + 3]
        if (prog !== 0) pmtPids.add(mapPid)
        q += 4
      }
    } else if (pusi && pmtPids.has(pid) && !streams.length) {
      // PMT：解析每个 elementary stream 的 stream_type
      p += 1 + buf[p]
      const sectionLen = ((buf[p + 1] & 0x0f) << 8) | buf[p + 2]
      const infoLen = ((buf[p + 10] & 0x0f) << 8) | buf[p + 11]
      let q = p + 12 + infoLen
      const end = Math.min(off + 188, p + 3 + sectionLen - 4)
      while (q + 5 <= end) {
        const st = buf[q]
        const epid = ((buf[q + 1] & 0x1f) << 8) | buf[q + 2]
        const esLen = ((buf[q + 3] & 0x0f) << 8) | buf[q + 4]
        streams.push({ pid: epid, type: st })
        q += 5 + esLen
      }
    }
  }
  let videoPid = -1
  for (const st of streams) {
    const c = codecFromStreamType(st.type)
    if (!c) continue
    if (c.kind === 'video' && !info.videoCodec) {
      info.videoCodec = c.name
      videoPid = st.pid
      if (c.unsupported) info.unsupported = true
    } else if (c.kind === 'audio' && !info.audioCodec) {
      info.audioCodec = c.name
    }
  }
  // H.264：收集视频 PES 负载，找 SPS（NAL type 7）解析分辨率与 profile
  if (info.videoCodec === 'H.264' && videoPid >= 0) {
    for (let off = start; off + 188 <= buf.length; off += 188) {
      if (buf[off] !== 0x47) continue
      const pid = ((buf[off + 1] & 0x1f) << 8) | buf[off + 2]
      if (pid !== videoPid) continue
      const afc = (buf[off + 3] >> 4) & 0x3
      if (!(afc & 1)) continue
      let p = off + 4
      if (afc & 2) p += 1 + buf[p]
      if (p < off + 188) videoChunks.push(buf.subarray(p, off + 188))
    }
    if (videoChunks.length) {
      const data = Buffer.concat(videoChunks)
      for (let i = 0; i + 4 < data.length; i++) {
        const sc3 = data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1
        const sc4 = data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 0 && data[i + 3] === 1
        if (!sc3 && !sc4) continue
        const nalStart = i + (sc4 ? 4 : 3)
        const header = data[nalStart]
        if ((header & 0x1f) !== 7) {
          if (sc4) i += 3
          continue
        }
        let nalEnd = data.length
        for (let j = nalStart + 1; j + 2 < data.length; j++) {
          if (data[j] === 0 && data[j + 1] === 0 && (data[j + 2] === 1 || (j + 3 < data.length && data[j + 2] === 0 && data[j + 3] === 1))) {
            nalEnd = j
            break
          }
        }
        const sps = parseH264Sps(data.subarray(nalStart, nalEnd))
        if (sps) {
          info.width = sps.width
          info.height = sps.height
          if (sps.profile === 110 || sps.profile === 244) {
            info.videoCodec = sps.profile === 110 ? 'H.264 10-bit' : 'H.264 High 4:2:2'
            info.unsupported = true
          } else if (sps.profile === 122) {
            info.videoCodec = 'H.264 High 4:2:2'
            info.unsupported = true
          }
        }
        break
      }
    }
  }
  return info
}

interface ProbeOutcome {
  ok: boolean
  ms: number
  width?: number
  height?: number
  videoCodec?: string
  audioCodec?: string
  unsupported?: boolean
  bandwidth?: number
  error?: string
  reason?: LiveHealthReason
  level: 1 | 2 | 3
  contentType?: string
}

/** 三层全链路探测一条地址 */
async function probeOne(url: string, timeout: number, header: Record<string, string>): Promise<ProbeOutcome> {
  const started = Date.now()
  const elapsed = (): number => Date.now() - started

  const bad = precheck(url)
  if (bad) return { ok: false, ms: 0, level: 1, ...bad }

  // L1：清单
  const l1 = await fetchHead(url, timeout * 1000, header)
  if (l1.error) return { ok: false, ms: elapsed(), level: 1, error: l1.error, reason: l1.reason }
  if (!/#EXTM3U/i.test(l1.text)) {
    return {
      ok: false,
      ms: elapsed(),
      level: 1,
      error: l1.contentType ? `不是 m3u8（${l1.contentType.split(';')[0]}）` : '返回的不是 m3u8',
      reason: 'notm3u8'
    }
  }

  const bands = [...l1.text.matchAll(/BANDWIDTH=(\d+)/gi)].map((m) => Number(m[1]))
  const resList = [...l1.text.matchAll(/RESOLUTION=(\d+)x(\d+)/gi)].map((m) => ({ w: Number(m[1]), h: Number(m[2]) }))
  const bestRes = resList.sort((a, b) => b.w * b.h - a.w * a.h)[0]
  const playlistCodecs = parseCodecString(/CODECS="([^"]+)"/i.exec(l1.text)?.[1] || '')
  const quality = {
    bandwidth: bands.length ? Math.max(...bands) : undefined,
    ...(bestRes ? { width: bestRes.w, height: bestRes.h } : {}),
    ...playlistCodecs
  }

  const entry = firstEntry(l1.text, l1.finalUrl)
  if (!entry) return { ok: false, ms: elapsed(), level: 1, error: '播放列表为空', reason: 'empty', ...quality }

  // L2：master 取变体；media 直接取分片
  const l2 = await fetchHead(entry.url, timeout * 1000, header)
  if (l2.error) {
    return {
      ok: false,
      ms: elapsed(),
      level: 2,
      error: `子地址${l2.error}`,
      reason: entry.master ? l2.reason : 'segment',
      ...quality
    }
  }

  if (!entry.master) {
    // L2 就是分片本身
    if (looksLikeSegment(l2)) {
      const ts = parseTsCodecs(l2.buf)
      return { ok: true, ms: elapsed(), level: 3, contentType: l2.contentType.split(';')[0], ...quality, ...ts }
    }
    return {
      ok: false,
      ms: elapsed(),
      level: 2,
      error: l2.status >= 400 ? `分片 HTTP ${l2.status}` : '分片地址无响应',
      reason: 'segment',
      ...quality
    }
  }

  // master：L2 是变体清单，还要再进一级拿分片
  if (!/#EXTM3U/i.test(l2.text)) {
    return { ok: false, ms: elapsed(), level: 2, error: '变体不是 m3u8', reason: 'notm3u8', ...quality }
  }
  const entry2 = firstEntry(l2.text, l2.finalUrl)
  if (!entry2) return { ok: false, ms: elapsed(), level: 2, error: '变体列表为空', reason: 'empty', ...quality }

  const l3 = await fetchHead(entry2.url, timeout * 1000, header)
  if (looksLikeSegment(l3)) {
    const ts = parseTsCodecs(l3.buf)
    return { ok: true, ms: elapsed(), level: 3, contentType: l3.contentType.split(';')[0], ...quality, ...ts }
  }
  return {
    ok: false,
    ms: elapsed(),
    level: 3,
    error: l3.error ? `分片${l3.error}` : l3.status >= 400 ? `分片 HTTP ${l3.status}` : '分片地址无响应',
    reason: 'segment',
    ...quality
  }
}

/** 并发池：直播源同一台 CDN 上可能挂着几十条线路，一次性并发会被限速 */
async function pool<T, R>(items: T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let cursor = 0
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      for (;;) {
        const i = cursor++
        if (i >= items.length) return
        out[i] = await run(items[i])
      }
    })
  )
  return out
}

export async function getHealth(): Promise<HealthMap> {
  return readStore<HealthMap>(STORE, {})
}

export async function clearHealth(): Promise<HealthMap> {
  writeStore<HealthMap>(STORE, {})
  return {}
}

/** 播放失败（video error / 看门狗超时）时把线路标记为不可用，避免反复切回死线路 */
export async function markDead(url: string): Promise<HealthMap> {
  const store = await getHealth()
  const key = String(url || '').trim()
  if (!key || !isHttpUrl(key)) return store
  const prev = store[key]
  store[key] = {
    ...(prev || { ms: 999999 }),
    ok: false,
    at: Date.now(),
    error: prev?.error || '播放失败',
    reason: prev?.reason || 'network'
  }
  writeStore(STORE, store)
  return store
}

/**
 * 体检一批地址，结果并进缓存后返回**整张表**。
 * 传进来的地址无论新旧都会被重探（调用方只在「需要知道当下结果」时才调）。
 */
export async function probeLines(
  urls: string[],
  options: { timeout?: number; force?: boolean } = {}
): Promise<HealthMap> {
  const settings = await getSettings()
  const store = await getHealth()
  const now = Date.now()

  const unique = [...new Set(urls.map((u) => u.trim()).filter(Boolean))]
  const targets = unique.filter(isHttpUrl)
  const todo = options.force
    ? targets
    : targets.filter((u) => !isFresh(store[u], now)).slice(0, MAX_URLS)

  if (todo.length) {
    const timeout = options.timeout ?? Math.min(settings.timeout, DEFAULT_TIMEOUT * 2)
    // 和站点请求一样走「全局 headers 规则」：不少直播网关校验 Referer / UA，
    // 不带就一律 403，会把好线路误判成死的
    const rules = (await listSources())
      .filter((s) => s.enabled)
      .flatMap((s) => getParsed(s.id)?.headers ?? [])
    const outcomes = await pool(todo, MAX_CONCURRENCY, (url) => {
      const matched = matchHeaderRules(url, rules)
      // 探测通过的请求头规则同步注册到会话层：hls.js 无法直接设置 Referer/Cookie，
      // 播放时由 webRequest.onBeforeSendHeaders 自动补上，避免「探测能用、播放 403」。
      if (Object.keys(matched).length) registerDynamicHeaders(url, matched)
      return probeOne(url, timeout, { 'User-Agent': settings.userAgent, ...matched })
    })
    for (let i = 0; i < todo.length; i++) {
      const o = outcomes[i]
      store[todo[i]] = {
        ok: o.ok,
        ms: o.ms,
        at: Date.now(),
        level: o.level,
        ...(o.width ? { width: o.width } : {}),
        ...(o.height ? { height: o.height } : {}),
        ...(o.videoCodec ? { videoCodec: o.videoCodec } : {}),
        ...(o.audioCodec ? { audioCodec: o.audioCodec } : {}),
        ...(o.unsupported ? { unsupported: true } : {}),
        ...(o.bandwidth ? { bandwidth: o.bandwidth } : {}),
        ...(o.contentType ? { contentType: o.contentType } : {}),
        ...(o.error ? { error: o.error } : {}),
        ...(o.reason ? { reason: o.reason } : {})
      }
    }
    writeStore(STORE, store)
  }

  return store
}
