import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { app } from 'electron'
import { headersFor } from './streamResolve'

/**
 * 本地实时音轨转码：把 E-AC-3 / AC-3 / DTS / TrueHD 等内置播放器解不了的音轨
 * 用内置 FFmpeg 实时转成 AAC，视频流直接 copy（不重编码、不损失原画画质），
 * 输出 fMP4 切片 HLS 到本地目录，由本地代理同源提供给 hls.js 播放。
 * 全程在本机完成，视频内容不上传任何第三方。
 */

export interface TranscodeStartResult {
  ok: boolean
  sessionId?: string
  playlistUrl?: string
  error?: string
}

export interface TranscodeStatusResult {
  sessionId: string
  running: boolean
  ready: boolean
  segments: number
  secondsDone: number
  error?: string
}

interface TranscodeSession {
  id: string
  dir: string
  playlistPath: string
  inputUrl: string
  startSeconds: number
  proc: ChildProcess | null
  running: boolean
  ready: boolean
  error?: string
  stderrTail: string[]
  createdAt: number
  lastAccess: number
}

const sessions = new Map<string, TranscodeSession>()
const SESSION_TTL_MS = 15 * 60 * 1000
let gcTimer: NodeJS.Timeout | null = null

export function resolveFfmpegPath(): string | null {
  const candidates: string[] = []
  if (app.isPackaged) {
    candidates.push(path.join(process.resourcesPath, 'ffmpeg', 'ffmpeg.exe'))
  }
  candidates.push(path.join(app.getAppPath(), 'resources', 'ffmpeg', 'ffmpeg.exe'))
  // 允许开发环境系统 PATH 里有 ffmpeg 时兜底
  candidates.push('ffmpeg')
  for (const c of candidates) {
    if (c === 'ffmpeg') return c
    try {
      if (fs.existsSync(c)) return c
    } catch {
      /* 忽略 */
    }
  }
  return null
}

export function transcodeAvailable(): boolean {
  const p = resolveFfmpegPath()
  if (!p) return false
  if (p === 'ffmpeg') return true
  return fs.existsSync(p)
}

function removeDirSafe(dir: string): boolean {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
    return !fs.existsSync(dir)
  } catch {
    return false
  }
}

/** Windows 强杀进程后文件句柄释放略有延迟，失败时后台重试清理 */
function removeDirWithRetry(dir: string): void {
  if (removeDirSafe(dir)) return
  const attempt = (n: number): void => {
    if (removeDirSafe(dir)) return
    if (n < 8) {
      const t = setTimeout(() => attempt(n + 1), 1000)
      t.unref()
    }
  }
  const t = setTimeout(() => attempt(1), 800)
  t.unref()
}

export function stopTranscode(sessionId?: string): void {
  for (const s of sessions.values()) {
    if (sessionId && s.id !== sessionId) continue
    s.running = false
    try {
      s.proc?.kill('SIGKILL')
    } catch {
      /* 忽略已退出 */
    }
    s.proc = null
    removeDirWithRetry(s.dir)
    sessions.delete(s.id)
  }
}

/** 清理上次异常退出或进程退出前未来得及删除的孤儿转码目录（仅限非当前活动会话） */
function cleanOrphanTempDirs(): void {
  try {
    const root = path.join(app.getPath('temp'), 'yh-transcode')
    if (!fs.existsSync(root)) return
    for (const name of fs.readdirSync(root)) {
      if (sessions.has(name) || !/^[A-Za-z0-9-]{8,36}$/.test(name)) continue
      removeDirWithRetry(path.join(root, name))
    }
  } catch {
    /* 忽略 */
  }
}

function startGc(): void {
  if (gcTimer) return
  gcTimer = setInterval(() => {
    const now = Date.now()
    for (const s of sessions.values()) {
      if (now - s.lastAccess > SESSION_TTL_MS) {
        s.running = false
        try {
          s.proc?.kill('SIGKILL')
        } catch {
          /* 忽略 */
        }
        removeDirWithRetry(s.dir)
        sessions.delete(s.id)
      }
    }
    if (!sessions.size && gcTimer) {
      clearInterval(gcTimer)
      gcTimer = null
    }
  }, 60 * 1000)
  gcTimer.unref()
}

function buildArgs(url: string, dir: string, startSeconds: number): string[] {
  const isHttp = /^https?:/i.test(url)
  const args: string[] = [
    '-hide_banner',
    '-nostdin',
    '-loglevel', 'warning',
    '-y'
  ]
  if (isHttp) {
    args.push(
      '-reconnect', '1',
      '-reconnect_streamed', '1',
      '-reconnect_delay_max', '5',
      '-rw_timeout', '15000000'
    )
    const h = headersFor(url) || {}
    const lines: string[] = []
    for (const [k, v] of Object.entries(h)) {
      if (!v || k.toLowerCase() === 'host') continue
      lines.push(`${k}: ${String(v).replace(/[\r\n]/g, ' ')}`)
    }
    if (lines.length) args.push('-headers', lines.join('\r\n') + '\r\n')
  }
  if (startSeconds > 0.5) args.push('-ss', startSeconds.toFixed(2))
  args.push(
    '-probesize', '32M',
    '-analyzeduration', '5M',
    '-i', url,
    '-map', '0:v:0',
    '-map', '0:a:0?',
    '-c:v', 'copy',
    '-max_muxing_queue_size', '1024',
    '-c:a', 'aac',
    '-b:a', '192k',
    '-ac', '2',
    '-f', 'hls',
    '-hls_time', '4',
    '-hls_list_size', '0',
    '-hls_playlist_type', 'event',
    '-hls_segment_type', 'fmp4',
    // 用相对文件名并配合 spawn 的 cwd=dir：既保证文件落在会话目录，又让 m3u8 引用相对 URI
    '-hls_fmp4_init_filename', 'init.mp4',
    '-hls_segment_filename', 'seg_%05d.m4s',
    'index.m3u8'
  )
  return args
}

async function waitForFirstPlaylist(s: TranscodeSession, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (s.error) return false
    try {
      const text = await fsp.readFile(s.playlistPath, 'utf8')
      if (text.includes('#EXTINF:')) {
        s.ready = true
        return true
      }
    } catch {
      /* 尚未生成 */
    }
    await new Promise((r) => setTimeout(r, 250))
  }
  return false
}

/**
 * 启动实时音轨转码。同一时间只保留一个转码会话（新转码开始会停掉旧会话并清理其临时文件）。
 * startSeconds：从原画当前播放位置开始转码，避免用户丢失观看进度。
 */
export async function startTranscode(input: {
  url: string
  startSeconds?: number
  timeoutMs?: number
}): Promise<TranscodeStartResult> {
  if (!input?.url || typeof input.url !== 'string') {
    return { ok: false, error: '缺少转码源地址' }
  }
  if (!transcodeAvailable()) {
    return { ok: false, error: '内置转码组件缺失，请使用外部播放器' }
  }
  const ffmpeg = resolveFfmpegPath()
  if (!ffmpeg) return { ok: false, error: '未找到 FFmpeg' }

  stopTranscode()
  cleanOrphanTempDirs()
  const id = randomUUID().slice(0, 8)
  const dir = path.join(app.getPath('temp'), 'yh-transcode', id)
  const playlistPath = path.join(dir, 'index.m3u8')
  try {
    fs.mkdirSync(dir, { recursive: true })
  } catch (err) {
    return { ok: false, error: `无法创建转码临时目录：${(err as Error).message}` }
  }

  const startSeconds = Math.max(0, Number(input.startSeconds ?? 0) || 0)
  const s: TranscodeSession = {
    id,
    dir,
    playlistPath,
    inputUrl: input.url,
    startSeconds,
    proc: null,
    running: true,
    ready: false,
    stderrTail: [],
    createdAt: Date.now(),
    lastAccess: Date.now()
  }
  sessions.set(id, s)
  startGc()

  let proc: ChildProcess
  try {
    proc = spawn(ffmpeg, buildArgs(input.url, dir, startSeconds), {
      cwd: dir,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    })
  } catch (err) {
    s.error = `转码启动失败：${(err as Error).message}`
    sessions.delete(id)
    removeDirSafe(dir)
    return { ok: false, error: s.error }
  }
  s.proc = proc
  const recordErr = (chunk: Buffer): void => {
    for (const line of chunk.toString('utf8').split(/\r?\n/)) {
      if (line.trim()) {
        s.stderrTail.push(line.trim())
        if (s.stderrTail.length > 12) s.stderrTail.shift()
      }
    }
  }
  proc.stderr?.on('data', recordErr)
  proc.stdout?.on('data', () => undefined)
  proc.on('error', (err) => {
    s.error = `转码进程异常：${err.message}`
    s.running = false
  })
  proc.on('exit', (code) => {
    s.running = false
    if (!s.ready && !s.error) {
      s.error =
        s.stderrTail.slice(-2).join('；').slice(0, 200) ||
        `转码进程提前退出（退出码 ${code}）`
    }
  })

  const ok = await waitForFirstPlaylist(s, input.timeoutMs ?? 30_000)
  if (!ok) {
    const msg = s.error || '本地音轨转码超时未出流，可能是源站响应较慢，可稍后重试或使用外部播放器'
    stopTranscode(id)
    return { ok: false, error: msg }
  }

  const { startLocalProxy } = await import('./localProxy')
  const port = await startLocalProxy()
  return {
    ok: true,
    sessionId: id,
    playlistUrl: `http://127.0.0.1:${port}/transcode/${id}/index.m3u8`
  }
}

export function getTranscodeStatus(sessionId: string): TranscodeStatusResult {
  const s = sessions.get(sessionId)
  if (!s) return { sessionId, running: false, ready: false, segments: 0, secondsDone: 0, error: '转码会话已结束' }
  let segments = 0
  try {
    const text = fs.readFileSync(s.playlistPath, 'utf8')
    segments = (text.match(/#EXTINF:/g) || []).length
  } catch {
    segments = 0
  }
  return {
    sessionId,
    running: s.running,
    ready: s.ready,
    segments,
    secondsDone: segments * 4,
    ...(s.error ? { error: s.error } : {})
  }
}

function setCors(res: ServerResponse): void {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', '*')
  res.setHeader('Access-Control-Allow-Private-Network', 'true')
}

/** 挂载到本地代理同一 HTTP 服务的 /transcode/<id>/<file> 路由 */
export async function handleTranscodeHttp(
  req: IncomingMessage,
  res: ServerResponse
): Promise<boolean> {
  const rawUrl = req.url || ''
  if (!rawUrl.startsWith('/transcode/')) return false
  setCors(res)
  if (req.method === 'OPTIONS') {
    res.writeHead(204)
    res.end()
    return true
  }
  const parts = rawUrl.split('?')[0].split('/').filter(Boolean)
  // ['transcode', sessionId, file]
  const [, sessionId, file] = parts
  const s = sessions.get(sessionId || '')
  if (!s || !file || !/^[A-Za-z0-9_.-]+$/.test(file) || file.includes('..')) {
    res.writeHead(404)
    res.end('not found')
    return true
  }
  const filePath = path.join(s.dir, file)
  try {
    if (file.endsWith('.m3u8')) {
      const text = await fsp.readFile(filePath, 'utf8')
      s.lastAccess = Date.now()
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
        'Cache-Control': 'no-store'
      })
      res.end(text)
      return true
    }
    if (file.endsWith('.m4s') || file === 'init.mp4') {
      s.lastAccess = Date.now()
      const stat = await fsp.stat(filePath)
      res.writeHead(200, {
        'Content-Type': 'video/mp4',
        'Content-Length': String(stat.size),
        'Cache-Control': 'public, max-age=3600'
      })
      fs.createReadStream(filePath).pipe(res)
      return true
    }
  } catch {
    res.writeHead(404)
    res.end('segment not ready')
    return true
  }
  res.writeHead(404)
  res.end('not found')
  return true
}
