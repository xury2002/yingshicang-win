import { randomBytes } from 'node:crypto'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import https from 'node:https'
import { Readable } from 'node:stream'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'

/**
 * 轻量本地流代理（仅绑定 127.0.0.1 随机端口）。
 *
 * 作用：
 *   1. 为浏览器 <video> / hls.js / 不支持命令行传 Cookie 的外部播放器（VLC / MPC-HC）
 *      以及超长 Cookie 场景提供安全回环地址，自动注入 Cookie / Referer / User-Agent；
 *   2. 支持多连接并发分片预读（ChunkPrefetcher）突破网盘单连接限速，或纯流式 pipe + Range/206 透传；
 *   3. 凭证仅保留在主进程内存表内，渲染进程与外部播放器命令行只拿到随机短 Token URL。
 */

export const PREFETCH_CHUNK_SIZE = 1024 * 1024
export const PREFETCH_MAX_CACHED = 32
export const PREFETCH_AHEAD = 8

export interface StreamEntry {
  token: string
  url: string
  headers: Record<string, string>
  fileName: string
  proxyUrl: string
  expiresAt: number
  /** 是否启用多连接分片并发预读加速 */
  accelerate?: boolean
  /** 分片并发数（百度 4，其余 6） */
  concurrency?: number
  /** 302 跳转后的真实 CDN 地址，减少重复 TLS 握手 */
  resolvedUrl?: string
  /** 静态内存响应（例如已换过 adToken 的百度转码 m3u8，免二次回源） */
  staticBody?: Buffer
  staticContentType?: string
  /** 检测到防和谐伪装头部（如 MP4 前拼接 8 字节 PNG 头）时需要剥离的前缀字节数 */
  stripOffset?: number
  detectedMime?: string
  acceptsRanges?: boolean
  /** 剥离 stripOffset 后的逻辑总字节数 */
  totalSize?: number
  probePromise?: Promise<void>
  prefetcher?: ChunkPrefetcher
  /** 累计从上游拉取到的字节数，供播放器右上角实时计算下载速率 */
  bytesDownloaded?: number
}

const DEFAULT_TTL_MS = 2 * 60 * 60 * 1000
const PROBE_CACHE_TTL_MS = 10 * 60 * 1000
const PROBE_CACHE_MAX = 200
const MAX_REDIRECTS = 5
const PROBE_BYTES = 512
const MAX_RETRIES = 2
const entries = new Map<string, StreamEntry>()
const hlsEntries = new Map<string, { url: string; headers: Record<string, string>; expiresAt: number }>()
const probeCache = new Map<
  string,
  {
    stripOffset: number
    detectedMime?: string
    acceptsRanges: boolean
    totalSize?: number
    resolvedUrl?: string
    expiresAt: number
  }
>()
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 32 })
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 32 })

function guessMime(fileName: string): string {
  const lower = fileName.toLowerCase()
  if (lower.endsWith('.mp4') || lower.endsWith('.m4v')) return 'video/mp4'
  if (lower.endsWith('.mkv')) return 'video/x-matroska'
  if (lower.endsWith('.webm')) return 'video/webm'
  if (lower.endsWith('.flv')) return 'video/x-flv'
  if (lower.endsWith('.ts')) return 'video/mp2t'
  if (lower.endsWith('.m3u8')) return 'application/vnd.apple.mpegurl'
  return 'application/octet-stream'
}

/**
 * 检测媒体流开头的防和谐伪装前缀（例如 MP4 前面拼了 8 字节 PNG 文件头），
 * 返回真实媒体魔数的起始字节偏移与对应 MIME。
 */
export function detectFakePrefix(buf: Buffer): { stripOffset: number; mime?: string } {
  const matchAt = (offset: number): string | undefined => {
    if (offset + 8 <= buf.length && buf.toString('ascii', offset + 4, offset + 8) === 'ftyp') {
      const boxSize = buf.readUInt32BE(offset)
      if (boxSize >= 8 && boxSize <= 128) return 'video/mp4'
    }
    if (
      offset + 4 <= buf.length &&
      buf[offset] === 0x1a &&
      buf[offset + 1] === 0x45 &&
      buf[offset + 2] === 0xdf &&
      buf[offset + 3] === 0xa3
    ) {
      return 'video/x-matroska'
    }
    if (
      offset + 4 <= buf.length &&
      buf[offset] === 0x46 &&
      buf[offset + 1] === 0x4c &&
      buf[offset + 2] === 0x56 &&
      buf[offset + 3] === 0x01
    ) {
      return 'video/x-flv'
    }
    return undefined
  }

  const headMime = matchAt(0)
  if (headMime) return { stripOffset: 0, mime: headMime }

  const limit = Math.min(PROBE_BYTES, buf.length) - 4
  for (let i = 1; i <= limit; i++) {
    const mime = matchAt(i)
    if (mime) return { stripOffset: i, mime }
  }
  return { stripOffset: 0 }
}

function buildForwardHeaders(entry: StreamEntry): Record<string, string> {
  const headers: Record<string, string> = {}
  for (const [k, v] of Object.entries(entry.headers)) {
    if (k.toLowerCase() !== 'host' && v) headers[k] = v
  }
  return headers
}

/** 单分片拉取（支持 302 跳转、keepAlive 与退避重试） */
function fetchRangeBuffer(
  entry: StreamEntry,
  upstreamStart: number,
  upstreamEnd: number,
  attempt = 0,
  targetUrl?: string,
  hop = 0
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const urlStr = targetUrl || entry.resolvedUrl || entry.url
    let parsed: URL
    try {
      parsed = new URL(urlStr)
    } catch (e) {
      reject(e)
      return
    }
    const isHttps = parsed.protocol === 'https:'
    const mod = isHttps ? https : http
    const headers = buildForwardHeaders(entry)
    headers.Range = `bytes=${upstreamStart}-${upstreamEnd}`

    const retry = (err: Error): void => {
      if (attempt < MAX_RETRIES) {
        entry.resolvedUrl = undefined
        setTimeout(() => {
          fetchRangeBuffer(entry, upstreamStart, upstreamEnd, attempt + 1).then(resolve, reject)
        }, 250)
      } else {
        reject(err)
      }
    }

    const req = mod.request(
      parsed,
      { method: 'GET', headers, timeout: 25_000, agent: isHttps ? httpsAgent : httpAgent },
      (upRes) => {
        const status = upRes.statusCode ?? 502
        const loc = upRes.headers.location
        if (status >= 300 && status < 400 && loc && hop < MAX_REDIRECTS) {
          upRes.resume()
          try {
            const nextUrl = new URL(loc, parsed).toString()
            fetchRangeBuffer(entry, upstreamStart, upstreamEnd, attempt, nextUrl, hop + 1).then(
              resolve,
              reject
            )
          } catch (e) {
            reject(e)
          }
          return
        }
        if ((status === 502 || status === 503) && attempt < MAX_RETRIES) {
          upRes.resume()
          retry(new Error(`HTTP ${status}`))
          return
        }
        if (status !== 200 && status !== 206) {
          upRes.resume()
          reject(new Error(`Upstream HTTP ${status}`))
          return
        }
        if (hop > 0) entry.resolvedUrl = urlStr
        const chunks: Buffer[] = []
        upRes.on('data', (c: Buffer) => {
          entry.bytesDownloaded = (entry.bytesDownloaded ?? 0) + c.length
          chunks.push(c)
        })
        upRes.on('end', () => resolve(Buffer.concat(chunks)))
        upRes.on('error', (err) => retry(err))
      }
    )
    req.on('timeout', () => req.destroy(new Error('Chunk timeout')))
    req.on('error', (err) => retry(err))
    req.end()
  })
}

/**
 * 多连接并发分片预读器：将上游按 PREFETCH_CHUNK_SIZE 切块并保持最多 concurrency 个并发拉取，
 * 同时向前预读 PREFETCH_AHEAD 片，缓存上限 PREFETCH_MAX_CACHED 片。
 */
export class ChunkPrefetcher {
  private readonly cache = new Map<number, Buffer>()
  private readonly inflight = new Map<number, Promise<Buffer>>()
  private readonly queue: Array<() => void> = []
  private active = 0
  private closed = false
  private readonly totalChunks: number
  private readonly concurrency: number

  constructor(private readonly entry: StreamEntry) {
    const total = entry.totalSize ?? 0
    this.totalChunks = Math.ceil(total / PREFETCH_CHUNK_SIZE)
    this.concurrency = Math.max(1, entry.concurrency ?? 4)
  }

  private runWithSlot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new Error('Prefetcher closed'))
    return new Promise<T>((resolve, reject) => {
      const exec = (): void => {
        if (this.closed) {
          reject(new Error('Prefetcher closed'))
          return
        }
        this.active++
        fn()
          .then(resolve, reject)
          .finally(() => {
            this.active--
            const next = this.queue.shift()
            if (next) next()
          })
      }
      if (this.active < this.concurrency) exec()
      else this.queue.push(exec)
    })
  }

  private putCache(index: number, buf: Buffer): void {
    if (this.closed) return
    if (this.cache.has(index)) this.cache.delete(index)
    this.cache.set(index, buf)
    while (this.cache.size > PREFETCH_MAX_CACHED) {
      const oldest = this.cache.keys().next().value
      if (oldest === undefined) break
      this.cache.delete(oldest)
    }
  }

  private loadChunk(index: number): Promise<Buffer> {
    const cached = this.cache.get(index)
    if (cached) {
      this.putCache(index, cached)
      return Promise.resolve(cached)
    }
    const existing = this.inflight.get(index)
    if (existing) return existing

    const totalSize = this.entry.totalSize ?? 0
    const stripOffset = this.entry.stripOffset ?? 0
    const logicalStart = index * PREFETCH_CHUNK_SIZE
    const logicalEnd = Math.min(totalSize - 1, logicalStart + PREFETCH_CHUNK_SIZE - 1)
    const upstreamStart = logicalStart + stripOffset
    const upstreamEnd = logicalEnd + stripOffset

    const task = this.runWithSlot(() =>
      fetchRangeBuffer(this.entry, upstreamStart, upstreamEnd)
    ).then(
      (buf) => {
        this.inflight.delete(index)
        this.putCache(index, buf)
        return buf
      },
      (err) => {
        this.inflight.delete(index)
        throw err
      }
    )
    this.inflight.set(index, task)
    return task
  }

  getChunk(index: number): Promise<Buffer> {
    const p = this.loadChunk(index)
    // 异步向前预读后续分片，避免播放停顿
    const maxAhead = Math.min(this.totalChunks - 1, index + PREFETCH_AHEAD)
    for (let i = index + 1; i <= maxAhead; i++) {
      if (!this.cache.has(i) && !this.inflight.has(i)) {
        void this.loadChunk(i).catch(() => undefined)
      }
    }
    return p
  }

  close(): void {
    this.closed = true
    this.cache.clear()
    this.inflight.clear()
    this.queue.length = 0
  }
}

async function ensureStreamProbed(entry: StreamEntry): Promise<void> {
  if (entry.staticBody) {
    entry.stripOffset = 0
    entry.acceptsRanges = false
    return
  }
  if (entry.stripOffset !== undefined) return
  if (/\.(m3u8|srt|ass|ssa|vtt)$/i.test(entry.fileName)) {
    entry.stripOffset = 0
    entry.acceptsRanges = false
    return
  }
  const cachedProbe = probeCache.get(entry.url)
  if (cachedProbe && cachedProbe.expiresAt > Date.now()) {
    entry.stripOffset = cachedProbe.stripOffset
    entry.detectedMime = cachedProbe.detectedMime
    entry.acceptsRanges = cachedProbe.acceptsRanges
    entry.totalSize = cachedProbe.totalSize
    if (cachedProbe.resolvedUrl) entry.resolvedUrl = cachedProbe.resolvedUrl
    return
  }
  if (!entry.probePromise) {
    entry.probePromise = (async () => {
      const headers = buildForwardHeaders(entry)
      headers.Range = `bytes=0-${PROBE_BYTES - 1}`
      for (let i = 0; i < 2; i++) {
        try {
          const res = await fetch(entry.url, {
            headers,
            redirect: 'follow',
            signal: AbortSignal.timeout(6_000)
          })
          if (!res.ok || !res.body) {
            if (i === 0 && res.status >= 500) continue
            entry.stripOffset = 0
            entry.acceptsRanges = false
            return
          }
          if (res.url && /^https?:\/\//i.test(res.url)) {
            entry.resolvedUrl = res.url
          }
          const reader = res.body.getReader()
          const chunks: Buffer[] = []
          let total = 0
          try {
            while (total < PROBE_BYTES) {
              const { done, value } = await reader.read()
              if (done || !value) break
              chunks.push(Buffer.from(value))
              total += value.byteLength
            }
          } finally {
            void reader.cancel().catch(() => undefined)
          }
          const buf = Buffer.concat(chunks).subarray(0, PROBE_BYTES)
          const detected = detectFakePrefix(buf)
          entry.stripOffset = detected.stripOffset
          entry.detectedMime = detected.mime

          const cr = res.headers.get('content-range') ?? ''
          const crMatch = /^bytes\s+\d+-\d+\/(\d+)$/i.exec(cr.trim())
          if (res.status === 206 && crMatch) {
            const upstreamTotal = Number(crMatch[1])
            entry.acceptsRanges = true
            entry.totalSize = Math.max(0, upstreamTotal - detected.stripOffset)
          } else if (
            res.headers.get('accept-ranges')?.toLowerCase().includes('bytes') &&
            res.headers.get('content-length')
          ) {
            const upstreamTotal = Number(res.headers.get('content-length'))
            if (Number.isFinite(upstreamTotal) && upstreamTotal > 0) {
              entry.acceptsRanges = true
              entry.totalSize = Math.max(0, upstreamTotal - detected.stripOffset)
            }
          } else {
            entry.acceptsRanges = false
          }
          if (probeCache.size >= PROBE_CACHE_MAX) {
            const oldest = probeCache.keys().next().value
            if (oldest !== undefined) probeCache.delete(oldest)
          }
          probeCache.set(entry.url, {
            stripOffset: entry.stripOffset ?? 0,
            detectedMime: entry.detectedMime,
            acceptsRanges: Boolean(entry.acceptsRanges),
            totalSize: entry.totalSize,
            resolvedUrl: entry.resolvedUrl,
            expiresAt: Date.now() + PROBE_CACHE_TTL_MS
          })
          return
        } catch {
          if (i === 0) await new Promise((r) => setTimeout(r, 200))
        }
      }
      entry.stripOffset = 0
      entry.acceptsRanges = false
    })()
  }
  await entry.probePromise
}

let server: http.Server | null = null
let listenPort = 0
let startPromise: Promise<number> | null = null
let gcTimer: NodeJS.Timeout | null = null

function sanitizeFileName(name: string): string {
  const cleaned = (name || 'video.mp4').replace(/[\\/:*?"<>|\r\n]+/g, '_').trim()
  return cleaned || 'video.mp4'
}

function purgeExpired(): void {
  const now = Date.now()
  for (const [token, entry] of entries) {
    if (entry.expiresAt <= now) {
      entry.prefetcher?.close()
      entries.delete(token)
    }
  }
}

export function startLocalProxy(): Promise<number> {
  if (listenPort > 0 && server?.listening) return Promise.resolve(listenPort)
  if (startPromise) return startPromise

  startPromise = new Promise<number>((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      handleProxyRequest(req, res)
    })
    srv.on('error', (err) => {
      startPromise = null
      reject(err)
    })
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      listenPort = typeof addr === 'object' && addr ? addr.port : 0
      server = srv
      if (!gcTimer) {
        gcTimer = setInterval(purgeExpired, 10 * 60 * 1000)
        gcTimer.unref()
      }
      resolve(listenPort)
    })
  })
  return startPromise
}

export function stopLocalProxy(): Promise<void> {
  if (gcTimer) {
    clearInterval(gcTimer)
    gcTimer = null
  }
  for (const entry of entries.values()) {
    entry.prefetcher?.close()
  }
  entries.clear()
  probeCache.clear()
  listenPort = 0
  startPromise = null
  if (!server) return Promise.resolve()
  const srv = server
  server = null
  return new Promise((resolve) => {
    srv.close(() => resolve())
  })
}

export async function registerStream(input: {
  url: string
  headers?: Record<string, string>
  fileName?: string
  ttlMs?: number
  staticBody?: Buffer
  contentType?: string
  accelerate?: boolean
  concurrency?: number
}): Promise<StreamEntry> {
  const port = await startLocalProxy()
  const token = randomBytes(24).toString('hex')
  const fileName = sanitizeFileName(input.fileName ?? 'stream.mp4')
  const entry: StreamEntry = {
    token,
    url: input.url,
    headers: { ...(input.headers ?? {}) },
    fileName,
    proxyUrl: `http://127.0.0.1:${port}/stream/${token}/${encodeURIComponent(fileName)}`,
    expiresAt: Date.now() + (input.ttlMs ?? DEFAULT_TTL_MS),
    staticBody: input.staticBody,
    staticContentType: input.contentType,
    accelerate: input.accelerate,
    concurrency: input.concurrency
  }
  entries.set(token, entry)
  return entry
}

export async function registerHlsProxy(
  url: string,
  headers?: Record<string, string>,
  ttlMs = DEFAULT_TTL_MS
): Promise<string> {
  const port = await startLocalProxy()
  const token = randomBytes(20).toString('hex')
  hlsEntries.set(token, {
    url,
    headers: { ...(headers ?? {}) },
    expiresAt: Date.now() + ttlMs
  })
  return `http://127.0.0.1:${port}/hls/${token}/index.m3u8`
}

function rewriteM3u8(body: string, baseUrl: string, proxyEndpoint: string): string {
  const toProxy = (raw: string): string => {
    try {
      const abs = new URL(raw.trim(), baseUrl).href
      return `${proxyEndpoint}?u=${encodeURIComponent(abs)}`
    } catch {
      return raw
    }
  }
  return body
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim()
      if (!trimmed) return line
      if (trimmed.startsWith('#')) {
        return line.replace(/URI="([^"]+)"/gi, (_m, uri: string) => `URI="${toProxy(uri)}"`)
      }
      return toProxy(trimmed)
    })
    .join('\n')
}

async function handleHlsProxy(
  token: string,
  clientReq: IncomingMessage,
  clientRes: ServerResponse
): Promise<void> {
  const entry = hlsEntries.get(token)
  if (!entry || entry.expiresAt <= Date.now()) {
    if (entry) hlsEntries.delete(token)
    clientRes.writeHead(410, { 'access-control-allow-origin': '*', 'content-type': 'text/plain; charset=utf-8' })
    clientRes.end('HLS proxy token expired')
    return
  }
  const reqUrl = new URL(clientReq.url ?? '/', `http://${clientReq.headers.host || '127.0.0.1'}`)
  const targetUrl = reqUrl.searchParams.get('u') || entry.url
  if (!/^https?:\/\//i.test(targetUrl)) {
    clientRes.writeHead(400, { 'access-control-allow-origin': '*' })
    clientRes.end('Invalid URL')
    return
  }

  const upstream = await fetch(targetUrl, {
    redirect: 'follow',
    headers: {
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      ...entry.headers,
      ...(clientReq.headers.range ? { Range: clientReq.headers.range } : {})
    },
    signal: AbortSignal.timeout(20_000)
  })
  if (clientRes.destroyed) {
    void upstream.body?.cancel().catch(() => undefined)
    return
  }
  const ct = upstream.headers.get('content-type') ?? ''
  const isPlaylist = /\.m3u8(\?|$)/i.test(upstream.url) || /mpegurl/i.test(ct)
  if (isPlaylist && upstream.ok) {
    const text = await upstream.text()
    const proxyEndpoint = `${reqUrl.origin}/hls/${token}/item`
    const rewritten = rewriteM3u8(text, upstream.url || targetUrl, proxyEndpoint)
    clientRes.writeHead(200, {
      'access-control-allow-origin': '*',
      'cache-control': 'no-cache',
      'content-type': 'application/vnd.apple.mpegurl; charset=utf-8'
    })
    clientRes.end(rewritten)
    return
  }

  const outHeaders: Record<string, string> = {
    'access-control-allow-origin': '*',
    'content-type': ct || 'application/octet-stream'
  }
  for (const name of ['content-length', 'content-range', 'accept-ranges']) {
    const value = upstream.headers.get(name)
    if (value) outHeaders[name] = value
  }
  clientRes.writeHead(upstream.status, outHeaders)
  if (!upstream.body) {
    clientRes.end()
    return
  }
  const nodeStream = Readable.fromWeb(upstream.body as unknown as NodeReadableStream)
  nodeStream.on('error', () => {
    if (!clientRes.destroyed) clientRes.destroy()
  })
  clientRes.once('close', () => nodeStream.destroy())
  nodeStream.pipe(clientRes)
}

export function getStreamEntry(token: string): StreamEntry | undefined {
  const entry = entries.get(token)
  if (!entry) return undefined
  if (entry.expiresAt <= Date.now()) {
    entry.prefetcher?.close()
    entries.delete(token)
    return undefined
  }
  return entry
}

function handleProxyRequest(clientReq: IncomingMessage, clientRes: ServerResponse): void {
  void handleProxyRequestAsync(clientReq, clientRes).catch((err) => {
    if (!clientRes.headersSent) {
      clientRes.writeHead(502, {
        'content-type': 'text/plain; charset=utf-8',
        'timing-allow-origin': '*'
      })
    }
    if (!clientRes.writableEnded) {
      clientRes.end(`Proxy error: ${(err as Error).message}`)
    }
  })
}

async function serveAccelerated(
  entry: StreamEntry,
  rawRange: string,
  clientRes: ServerResponse
): Promise<void> {
  const totalSize = entry.totalSize ?? 0
  let start = 0
  let end = totalSize - 1
  let isRange = false

  if (rawRange) {
    const m = /^bytes=(\d*)-(\d*)$/i.exec(rawRange)
    if (m && (m[1] || m[2])) {
      isRange = true
      if (m[1]) {
        start = Number(m[1])
        end = m[2] ? Math.min(totalSize - 1, Number(m[2])) : totalSize - 1
      } else {
        const suffix = Number(m[2])
        start = Math.max(0, totalSize - suffix)
        end = totalSize - 1
      }
      if (start >= totalSize || start > end) {
        clientRes.writeHead(416, {
          'access-control-allow-origin': '*',
          'timing-allow-origin': '*',
          'content-range': `bytes */${totalSize}`
        })
        clientRes.end()
        return
      }
    }
  }

  if (!entry.prefetcher) {
    entry.prefetcher = new ChunkPrefetcher(entry)
  }

  const outHeaders: Record<string, string> = {
    'access-control-allow-origin': '*',
    'access-control-expose-headers': 'Content-Range, Content-Length, Accept-Ranges',
    'timing-allow-origin': '*',
    'accept-ranges': 'bytes',
    'content-type': entry.detectedMime || guessMime(entry.fileName),
    'content-length': String(end - start + 1)
  }
  if (isRange) {
    outHeaders['content-range'] = `bytes ${start}-${end}/${totalSize}`
  }
  clientRes.socket?.setNoDelay(true)
  clientRes.writeHead(isRange ? 206 : 200, outHeaders)
  clientRes.flushHeaders()

  let aborted = false
  clientRes.once('close', () => {
    if (!clientRes.writableEnded) aborted = true
  })

  let pos = start
  while (pos <= end && !aborted && !clientRes.destroyed && !clientRes.writableEnded) {
    const chunkIndex = Math.floor(pos / PREFETCH_CHUNK_SIZE)
    const chunkBuf = await entry.prefetcher.getChunk(chunkIndex)
    if (aborted || clientRes.destroyed || clientRes.writableEnded) return

    const chunkOrigin = chunkIndex * PREFETCH_CHUNK_SIZE
    const sliceStart = pos - chunkOrigin
    const sliceEnd = Math.min(chunkBuf.length, end - chunkOrigin + 1)
    if (sliceStart >= sliceEnd) break

    const slice = chunkBuf.subarray(sliceStart, sliceEnd)
    pos += slice.length

    if (!clientRes.write(slice)) {
      await new Promise<void>((resolve) => {
        const onDone = (): void => {
          clientRes.off('drain', onDone)
          clientRes.off('close', onDone)
          resolve()
        }
        clientRes.once('drain', onDone)
        clientRes.once('close', onDone)
      })
    }
  }
  if (!aborted && !clientRes.destroyed && !clientRes.writableEnded) {
    clientRes.end()
  }
}

async function handleProxyRequestAsync(
  clientReq: IncomingMessage,
  clientRes: ServerResponse
): Promise<void> {
  const rawPath = (clientReq.url ?? '').split('?')[0]
  if (rawPath.startsWith('/transcode/')) {
    const { handleTranscodeHttp } = await import('./transcode')
    await handleTranscodeHttp(clientReq, clientRes)
    return
  }
  const statsMatch = /^\/stats\/([a-f0-9]{16,64})$/i.exec(rawPath)
  if (statsMatch) {
    const statEntry = getStreamEntry(statsMatch[1])
    if (!statEntry) {
      clientRes.writeHead(404, {
        'access-control-allow-origin': '*',
        'content-type': 'application/json; charset=utf-8'
      })
      clientRes.end('{"bytes":0}')
      return
    }
    clientRes.writeHead(200, {
      'access-control-allow-origin': '*',
      'cache-control': 'no-store',
      'content-type': 'application/json; charset=utf-8'
    })
    clientRes.end(JSON.stringify({ bytes: statEntry.bytesDownloaded ?? 0 }))
    return
  }
  const hlsMatch = /^\/hls\/([a-f0-9]{16,64})(?:\/|$)/i.exec(rawPath)
  if (hlsMatch) {
    await handleHlsProxy(hlsMatch[1], clientReq, clientRes)
    return
  }
  const m = /^\/stream\/([a-f0-9]{16,64})(?:\/|$)/i.exec(rawPath)
  if (!m) {
    clientRes.writeHead(404, {
      'content-type': 'text/plain; charset=utf-8',
      'timing-allow-origin': '*'
    })
    clientRes.end('Not found')
    return
  }

  const entry = getStreamEntry(m[1])
  if (!entry) {
    clientRes.writeHead(410, {
      'content-type': 'text/plain; charset=utf-8',
      'timing-allow-origin': '*'
    })
    clientRes.end('Stream token expired')
    return
  }

  const method = clientReq.method === 'HEAD' ? 'HEAD' : 'GET'
  if (entry.staticBody) {
    clientRes.writeHead(200, {
      'access-control-allow-origin': '*',
      'timing-allow-origin': '*',
      'content-type': entry.staticContentType ?? 'application/octet-stream',
      'content-length': String(entry.staticBody.length),
      'cache-control': 'no-cache'
    })
    if (method === 'HEAD') clientRes.end()
    else clientRes.end(entry.staticBody)
    return
  }

  await ensureStreamProbed(entry)
  if (clientRes.destroyed || clientRes.writableEnded) return

  const rawRange = typeof clientReq.headers.range === 'string' ? clientReq.headers.range.trim() : ''
  if (method === 'GET' && entry.accelerate && entry.acceptsRanges && (entry.totalSize ?? 0) > 0) {
    await serveAccelerated(entry, rawRange, clientRes)
    return
  }

  const stripOffset = entry.stripOffset ?? 0
  const forwardHeaders = buildForwardHeaders(entry)

  let clientWantedFull = false
  if (rawRange) {
    if (stripOffset > 0) {
      const rm = /^bytes=(\d+)-(\d*)$/i.exec(rawRange)
      if (rm) {
        const start = Number(rm[1]) + stripOffset
        const end = rm[2] ? String(Number(rm[2]) + stripOffset) : ''
        forwardHeaders.Range = `bytes=${start}-${end}`
      } else {
        forwardHeaders.Range = rawRange
      }
    } else {
      forwardHeaders.Range = rawRange
    }
  } else if (stripOffset > 0 && method === 'GET') {
    forwardHeaders.Range = `bytes=${stripOffset}-`
    clientWantedFull = true
  }

  if (typeof clientReq.headers['if-range'] === 'string') {
    forwardHeaders['If-Range'] = clientReq.headers['if-range']
  }

  pipeUpstream(entry.resolvedUrl || entry.url, method, forwardHeaders, clientRes, 0, {
    entry,
    stripOffset,
    detectedMime: entry.detectedMime,
    clientWantedFull,
    attempt: 0
  })
}

function pipeUpstream(
  targetUrl: string,
  method: 'GET' | 'HEAD',
  headers: Record<string, string>,
  clientRes: ServerResponse,
  hop: number,
  opts: {
    entry: StreamEntry
    stripOffset: number
    detectedMime?: string
    clientWantedFull: boolean
    attempt: number
  }
): void {
  let parsed: URL
  try {
    parsed = new URL(targetUrl)
  } catch {
    if (!clientRes.headersSent) clientRes.writeHead(400, { 'timing-allow-origin': '*' })
    clientRes.end('Bad upstream URL')
    return
  }

  const isHttps = parsed.protocol === 'https:'
  const mod = isHttps ? https : http
  let req: http.ClientRequest
  const onResClose = (): void => {
    if (!clientRes.writableEnded) req.destroy()
  }
  const scheduleRetry = (): boolean => {
    if (clientRes.destroyed || clientRes.writableEnded || clientRes.headersSent) return false
    if (opts.attempt >= MAX_RETRIES) return false
    opts.entry.resolvedUrl = undefined
    const timer = setTimeout(() => {
      if (clientRes.destroyed || clientRes.writableEnded || clientRes.headersSent) return
      pipeUpstream(opts.entry.url, method, headers, clientRes, 0, {
        ...opts,
        attempt: opts.attempt + 1
      })
    }, 250)
    timer.unref()
    return true
  }

  req = mod.request(
    parsed,
    { method, headers, timeout: 25_000, agent: isHttps ? httpsAgent : httpAgent },
    (upRes) => {
      const status = upRes.statusCode ?? 502
      const loc = upRes.headers.location
      if (status >= 300 && status < 400 && loc && hop < MAX_REDIRECTS) {
        upRes.resume()
        clientRes.off('close', onResClose)
        try {
          const nextUrl = new URL(loc, parsed).toString()
          pipeUpstream(nextUrl, method, headers, clientRes, hop + 1, opts)
          return
        } catch {
          // fallback to sending response
        }
      }

      if ((status === 502 || status === 503) && !clientRes.headersSent && opts.attempt < MAX_RETRIES) {
        upRes.resume()
        clientRes.off('close', onResClose)
        if (scheduleRetry()) return
      }

      if (hop > 0 && status >= 200 && status < 300) {
        opts.entry.resolvedUrl = targetUrl
      }

      const outHeaders: Record<string, string | string[]> = {
        'access-control-allow-origin': '*',
        'access-control-expose-headers': 'Content-Range, Content-Length, Accept-Ranges',
        'timing-allow-origin': '*'
      }
      for (const key of [
        'content-type',
        'content-length',
        'content-range',
        'accept-ranges',
        'etag',
        'last-modified',
        'cache-control'
      ]) {
        const val = upRes.headers[key]
        if (val !== undefined) outHeaders[key] = val
      }

      let outStatus = status
      if (opts.stripOffset > 0) {
        if (opts.clientWantedFull && status === 206) {
          outStatus = 200
          delete outHeaders['content-range']
        } else if (status === 206 && typeof outHeaders['content-range'] === 'string') {
          const cr = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(outHeaders['content-range'].trim())
          if (cr) {
            const s = Math.max(0, Number(cr[1]) - opts.stripOffset)
            const e = Math.max(0, Number(cr[2]) - opts.stripOffset)
            const t =
              cr[3] === '*' ? '*' : String(Math.max(0, Number(cr[3]) - opts.stripOffset))
            outHeaders['content-range'] = `bytes ${s}-${e}/${t}`
          }
        } else if (status === 200 && typeof outHeaders['content-length'] === 'string') {
          const total = Number(outHeaders['content-length'])
          if (Number.isFinite(total)) {
            outHeaders['content-length'] = String(Math.max(0, total - opts.stripOffset))
          }
        }
      }

      if (opts.detectedMime) {
        const curType = String(outHeaders['content-type'] ?? '')
        if (!curType || /^(?:application\/octet-stream|image\/|audio\/|binary\/)/i.test(curType)) {
          outHeaders['content-type'] = opts.detectedMime
        }
      }

      outHeaders['access-control-allow-origin'] = '*'
      outHeaders['access-control-expose-headers'] = 'Content-Range, Content-Length, Accept-Ranges'
      outHeaders['timing-allow-origin'] = '*'
      clientRes.socket?.setNoDelay(true)
      clientRes.writeHead(outStatus, outHeaders)
      clientRes.flushHeaders()
      if (method === 'HEAD') {
        upRes.resume()
        clientRes.end()
        return
      }
      upRes.on('data', (c: Buffer) => {
        opts.entry.bytesDownloaded = (opts.entry.bytesDownloaded ?? 0) + c.length
      })
      upRes.pipe(clientRes)
    }
  )

  // 仅监听 clientRes.close（clientReq.close 在 Node 24 下收完无 body GET 头就会触发，会误杀上游）
  clientRes.once('close', onResClose)

  req.on('timeout', () => {
    req.destroy(new Error('Upstream timeout'))
  })
  req.on('error', (err) => {
    clientRes.off('close', onResClose)
    if (scheduleRetry()) return
    if (clientRes.destroyed || clientRes.writableEnded) return
    if (!clientRes.headersSent) {
      clientRes.writeHead(502, {
        'content-type': 'text/plain; charset=utf-8',
        'timing-allow-origin': '*'
      })
    }
    clientRes.end(`Proxy error: ${err.message}`)
  })
  req.end()
}
