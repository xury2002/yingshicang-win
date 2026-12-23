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
const MAX_BYTES = 4096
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

interface ProbeOutcome {
  ok: boolean
  ms: number
  height?: number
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
  const heights = [...l1.text.matchAll(/RESOLUTION=\d+x(\d+)/gi)].map((m) => Number(m[1]))
  const quality = {
    bandwidth: bands.length ? Math.max(...bands) : undefined,
    height: heights.length ? Math.max(...heights) : undefined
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
      return { ok: true, ms: elapsed(), level: 3, contentType: l2.contentType.split(';')[0], ...quality }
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
    return { ok: true, ms: elapsed(), level: 3, contentType: l3.contentType.split(';')[0], ...quality }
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
        ...(o.height ? { height: o.height } : {}),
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
