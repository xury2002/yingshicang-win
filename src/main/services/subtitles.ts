import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, promises as fsp } from 'node:fs'
import { tmpdir } from 'node:os'
import { extname, join, relative } from 'node:path'
import { inflateRawSync } from 'node:zlib'
import iconv from 'iconv-lite'
import type { SubtitleCandidate, SubtitleFetchResult, SubtitleSearchResult } from '@shared/types'

/**
 * 在线字幕搜索与匹配（射手网伪 / assrt.net）：
 * - searchSubtitles：按片名搜索字幕条目，解析标题 / 格式 / 语言 / 下载次数；
 * - fetchSubtitle：打开条目详情拿到下载地址，下载 ZIP/文本字幕并解压、转成 UTF-8 文本，
 *   自动优先选择简体中文 .srt（其次繁体、双语、ass）。
 * 不依赖外部解压库，ZIP 用 zlib.inflateRawSync 解析中央目录。
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const BASE = 'https://assrt.net'
const REQ_TIMEOUT = 15_000

function cleanHtml(s: string): string {
  return s
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
}

function decodeSubtitle(buf: Buffer): string {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.subarray(3).toString('utf8')
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return iconv.decode(buf.subarray(2), 'utf16le')
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    return iconv.decode(buf.subarray(2), 'utf16be')
  }
  const utf8 = buf.toString('utf8')
  const bad = (utf8.match(/\uFFFD/g) || []).length
  if (bad > Math.max(2, Math.floor(utf8.length * 0.002))) {
    try {
      return iconv.decode(buf, 'gb18030')
    } catch {
      return utf8
    }
  }
  return utf8
}

async function fetchBuffer(
  url: string,
  referer = `${BASE}/`
): Promise<{ buf: Buffer; contentType: string; finalUrl: string }> {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Referer: referer, Accept: '*/*' },
    redirect: 'follow',
    signal: AbortSignal.timeout(REQ_TIMEOUT)
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const ab = await res.arrayBuffer()
  return { buf: Buffer.from(ab), contentType: res.headers.get('content-type') || '', finalUrl: res.url }
}

interface ZipEntry {
  name: string
  data: Buffer
}

/** 最小 ZIP 解压：解析中央目录，支持 stored(0) 与 deflate(8) */
function extractZip(buf: Buffer): ZipEntry[] {
  let eocd = -1
  const min = Math.max(0, buf.length - 65_557)
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf[i] === 0x50 && buf[i + 1] === 0x4b && buf[i + 2] === 0x05 && buf[i + 3] === 0x06) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error('不是有效的 ZIP 文件')
  const count = buf.readUInt16LE(eocd + 10)
  let pos = buf.readUInt32LE(eocd + 16)
  const out: ZipEntry[] = []
  for (let n = 0; n < count && pos + 46 <= buf.length; n++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break
    const flags = buf.readUInt16LE(pos + 8)
    const method = buf.readUInt16LE(pos + 10)
    const compSize = buf.readUInt32LE(pos + 20)
    const nameLen = buf.readUInt16LE(pos + 28)
    const extraLen = buf.readUInt16LE(pos + 30)
    const commentLen = buf.readUInt16LE(pos + 32)
    const localOffset = buf.readUInt32LE(pos + 42)
    const nameBytes = buf.subarray(pos + 46, pos + 46 + nameLen)
    const name = flags & 0x800 ? nameBytes.toString('utf8') : decodeSubtitle(nameBytes)
    pos += 46 + nameLen + extraLen + commentLen
    if (!name || name.endsWith('/')) continue
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) continue
    const lNameLen = buf.readUInt16LE(localOffset + 26)
    const lExtraLen = buf.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + lNameLen + lExtraLen
    const comp = buf.subarray(dataStart, Math.min(buf.length, dataStart + compSize))
    try {
      let data: Buffer
      if (method === 0) data = Buffer.from(comp)
      else if (method === 8) data = inflateRawSync(comp)
      else continue
      out.push({ name, data })
    } catch {
      // 单个损坏条目跳过，继续找其它字幕文件
    }
  }
  return out
}

/** 递归读取解压目录里的文件（只保留字幕/文本文件，跳过隐藏与临时文件） */
async function walkExtracted(dir: string, root = dir, out: ZipEntry[] = []): Promise<ZipEntry[]> {
  let items: import('node:fs').Dirent[] = []
  try {
    items = await fsp.readdir(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const item of items) {
    const full = join(dir, item.name)
    if (item.isDirectory()) {
      if (out.length < 400) await walkExtracted(full, root, out)
      continue
    }
    if (!/\.(srt|ass|ssa|vtt|txt)$/i.test(item.name) || /^\._/.test(item.name)) continue
    try {
      const stat = await fsp.stat(full)
      if (stat.size <= 0 || stat.size > 8 * 1024 * 1024) continue
      out.push({ name: relative(root, full).replace(/\\/g, '/'), data: await fsp.readFile(full) })
    } catch {
      /* 单个文件读不到就跳过 */
    }
  }
  return out
}

/**
 * RAR 字幕解压：Windows 10/11 自带 bsdtar（System32\tar.exe，libarchive 支持 RAR4/RAR5 只读解压），
 * 把压缩包写到临时目录解出来后读取字幕文本，再清理临时文件。失败时给出可读错误。
 */
async function extractRar(buf: Buffer): Promise<ZipEntry[]> {
  const dir = join(tmpdir(), `ysc-subtitle-${randomUUID()}`)
  const rarPath = join(dir, 'subtitle.rar')
  const outDir = join(dir, 'out')
  await fsp.mkdir(outDir, { recursive: true })
  try {
    await fsp.writeFile(rarPath, buf)
    const winTar = join(process.env.SystemRoot || 'C://Windows', 'System32', 'tar.exe')
    const exe = existsSync(winTar) ? winTar : 'tar'
    await new Promise<void>((resolve, reject) => {
      execFile(exe, ['-xf', rarPath, '-C', outDir], { timeout: 20_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err) => {
        if (err) reject(new Error('RAR 解压失败（系统解压工具不可用或压缩包已损坏）'))
        else resolve()
      })
    })
    return await walkExtracted(outDir)
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

/** 从压缩包条目里挑最合适的字幕并解码返回 */
function pickSubtitleEntry(files: ZipEntry[]): SubtitleFetchResult {
  const subs = files.filter(
    (f) => /\.(srt|ass|ssa|vtt)$/i.test(f.name) && !/__MACOSX/i.test(f.name) && f.data.length > 0
  )
  if (!subs.length) {
    if (files.some((f) => /\.txt$/i.test(f.name))) {
      return { ok: false, error: '该字幕是网盘链接文本，请换一条结果' }
    }
    return { ok: false, error: '压缩包里没有可用的字幕文件' }
  }
  subs.sort((a, b) => scoreSubtitleFile(b.name) - scoreSubtitleFile(a.name))
  const best = subs[0]
  const ext = /\.(srt|ass|ssa|vtt)$/i.exec(best.name)?.[1] || 'srt'
  const content = decodeSubtitle(best.data)
  if (!content.trim()) return { ok: false, error: '字幕内容为空' }
  return {
    ok: true,
    name: best.name.split('/').pop() || best.name,
    format: subtitleFormatFromExt(ext),
    content
  }
}

/** 压缩包内字幕文件打分：优先简体中文 .srt，其次繁体 / 双语 / ass，纯英文靠后 */
function scoreSubtitleFile(name: string): number {
  const base = name.split('/').pop()?.toLowerCase() || name.toLowerCase()
  let score = 0
  if (base.endsWith('.srt')) score += 30
  else if (base.endsWith('.ass') || base.endsWith('.ssa')) score += 20
  else if (base.endsWith('.vtt')) score += 18
  if (/chs|zh-hans|zh_cn|简|中文|中字/.test(base)) score += 45
  if (/cht|zh-hant|zh_tw|繁/.test(base)) score += 25
  if (/eng|english|英文/.test(base) && !/chs|cht|中|双语/.test(base)) score -= 25
  return score
}

function subtitleFormatFromExt(ext: string): 'srt' | 'ass' | 'vtt' {
  const e = ext.toLowerCase()
  if (e === 'ass' || e === 'ssa') return 'ass'
  if (e === 'vtt') return 'vtt'
  return 'srt'
}

export async function searchSubtitles(keyword: string): Promise<SubtitleSearchResult> {
  const query = String(keyword || '').trim()
  if (!query) return { ok: false, query, items: [], error: '请输入片名' }
  try {
    const url = `${BASE}/sub/?searchword=${encodeURIComponent(query)}`
    const { buf } = await fetchBuffer(url)
    const html = decodeSubtitle(buf)
    const items: SubtitleCandidate[] = []
    const blocks = html.split(/class="subitem"/).slice(1)
    for (const block of blocks) {
      const link = /<a[^>]*class="introtitle"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block)
      if (!link) continue
      const href = link[1].trim()
      if (!/\/xml\/sub\/\d+\/\d+\.xml/i.test(href)) continue
      const title = cleanHtml(link[2])
      if (!title) continue
      const fmt = /格式：\s*([^<]+)/.exec(block)
      const lang = /语言：\s*([^<]+)/.exec(block)
      const dl = /下载次数：\s*(\d+)/.exec(block)
      items.push({
        id: href,
        title,
        format: fmt ? cleanHtml(fmt[1]) : undefined,
        language: lang ? cleanHtml(lang[1]) : undefined,
        source: '射手网',
        downloads: dl ? Number(dl[1]) : undefined
      })
    }
    return { ok: true, query, items }
  } catch (err) {
    return { ok: false, query, items: [], error: `字幕搜索失败：${(err as Error).message}` }
  }
}

export async function fetchSubtitle(id: string): Promise<SubtitleFetchResult> {
  try {
    const path = String(id || '').trim()
    if (!/^\/xml\/sub\/\d+\/\d+\.xml$/i.test(path)) return { ok: false, error: '无效的字幕条目' }
    const detailUrl = `${BASE}${path}`
    const detail = decodeSubtitle((await fetchBuffer(detailUrl)).buf)
    const m =
      /href="(\/download\/[^"]+)"/i.exec(detail) || /location\.href='(\/download\/[^']+)'/i.exec(detail)
    if (!m) return { ok: false, error: '该字幕没有可下载的文件' }
    const dlPath = m[1]
    const dlUrl = dlPath.startsWith('http') ? dlPath : `${BASE}${dlPath}`
    const { buf, contentType } = await fetchBuffer(dlUrl, detailUrl)

    // 直接是文本字幕
    const directExt = /\.(srt|ass|ssa|vtt)(?:\?|$)/i.exec(dlPath)?.[1]
    if (directExt || /text\/plain|text\/x-|application\/x-subrip/i.test(contentType)) {
      const ext = (directExt || 'srt').toLowerCase()
      const content = decodeSubtitle(buf)
      if (!content.trim()) return { ok: false, error: '字幕内容为空' }
      return {
        ok: true,
        name: `${path.split('/').pop()?.replace(/\.xml$/i, '') || '字幕'}.${ext}`,
        format: subtitleFormatFromExt(ext),
        content
      }
    }

    // ZIP 压缩包
    if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b) {
      return pickSubtitleEntry(extractZip(buf))
    }

    // RAR 压缩包（Rar!\x1a\x07）
    if (buf.length >= 7 && buf[0] === 0x52 && buf[1] === 0x61 && buf[2] === 0x72 && buf[3] === 0x21) {
      try {
        return pickSubtitleEntry(await extractRar(buf))
      } catch (err) {
        return { ok: false, error: (err as Error).message || 'RAR 解压失败' }
      }
    }
    // 7z 等其它压缩包：也尝试用系统 tar 解压（libarchive 支持 7z）
    if (buf.length >= 6 && buf[0] === 0x37 && buf[1] === 0x7a && buf[2] === 0xbc && buf[3] === 0xaf) {
      try {
        return pickSubtitleEntry(await extractRar(buf))
      } catch {
        return { ok: false, error: '该字幕为 7z 压缩包，暂不支持自动解压，请换一条结果' }
      }
    }
    return { ok: false, error: '无法识别的字幕文件格式' }
  } catch (err) {
    return { ok: false, error: `字幕下载失败：${(err as Error).message}` }
  }
}
