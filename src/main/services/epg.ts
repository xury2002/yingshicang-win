import type { EpgDayResult, EpgNowResult, EpgProgram } from '@shared/types'

/**
 * 节目单（EPG）解析：读取 XMLTV 格式（M3U 头部 x-tvg-url 或配置源 lives.epg 指定），
 * 按当前频道名匹配 channel / display-name，返回正在播放与接下来的节目。
 * 同一 EPG 文件内存缓存 30 分钟，避免每次换台都重新下载。
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const CACHE_TTL = 30 * 60 * 1000
const MAX_BYTES = 40 * 1024 * 1024
const FETCH_TIMEOUT = 30_000

const epgCache = new Map<string, { at: number; text: string }>()

async function fetchOnce(url: string): Promise<string> {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'application/xml,text/xml,*/*' },
    redirect: 'follow',
    signal: AbortSignal.timeout(FETCH_TIMEOUT)
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const text = await res.text()
  if (text.length > MAX_BYTES) throw new Error('EPG 文件过大')
  return text
}

async function fetchEpgText(url: string): Promise<string> {
  const hit = epgCache.get(url)
  if (hit && Date.now() - hit.at < CACHE_TTL) return hit.text
  let text: string
  if (/^https?:\/\/raw\.githubusercontent\.com\//i.test(url)) {
    // GitHub raw 在国内经常超时：优先走 gh-proxy 镜像，失败再直连
    try {
      text = await fetchOnce(`https://gh-proxy.com/${url}`)
    } catch {
      text = await fetchOnce(url)
    }
  } else {
    text = await fetchOnce(url)
  }
  epgCache.set(url, { at: Date.now(), text })
  return text
}

function decodeEntities(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
    .replace(/&amp;/g, '&')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function normName(s: string): string {
  return String(s || '')
    .toLowerCase()
    .replace(/[\s\-_·•:：]/g, '')
    .trim()
}

function cctvKey(name: string): string {
  const m = /cctv[\s-]*(\d+)\s*(\+)?/i.exec(name)
  return m ? `cctv${Number(m[1])}${m[2] ? '+' : ''}` : ''
}

/** 在 XMLTV 里找出与频道名匹配的 channel id */
function matchChannelIds(xml: string, channelName: string): string[] {
  const target = normName(channelName)
  const cKey = cctvKey(channelName)
  const ids: string[] = []
  const re = /<channel\b[^>]*\bid="([^"]+)"[^>]*>([\s\S]*?)<\/channel>/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(xml))) {
    const id = m[1]
    const names = [...m[2].matchAll(/<display-name[^>]*>([\s\S]*?)<\/display-name>/gi)].map((x) =>
      decodeEntities(x[1])
    )
    const all = [id, ...names].map(normName)
    const exact = all.some((n) => n && (n === target || n.includes(target) || target.includes(n)))
    const byCctv =
      Boolean(cKey) &&
      all.some((n) => n.includes(cKey) || n.replace(/[^a-z0-9+]/g, '') === cKey)
    if (exact || byCctv) ids.push(id)
  }
  return ids
}

/** 解析 XMLTV 时间：20261226160000 +0800 */
function parseXmltvTime(raw: string): number {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?\s*([+-]\d{4})?/.exec(String(raw || '').trim())
  if (!m) return NaN
  const tz = m[7] ? `${m[7].slice(0, 3)}:${m[7].slice(3)}` : '+08:00'
  return Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6] || '00'}${tz}`)
}

/** 解析 XMLTV 里指定频道集合的节目，保留 end > minEnd 的条目 */
function parseProgrammes(xml: string, ids: string[], minEnd: number): EpgProgram[] {
  const idSet = new Set(ids)
  const programmes: EpgProgram[] = []
  const re = /<programme\b([^>]*)>([\s\S]*?)<\/programme>/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(xml))) {
    const attrs = m[1]
    const ch = /channel="([^"]+)"/i.exec(attrs)?.[1]
    if (!ch || !idSet.has(ch)) continue
    const start = parseXmltvTime(/start="([^"]+)"/i.exec(attrs)?.[1] || '')
    const end = parseXmltvTime(/stop="([^"]+)"/i.exec(attrs)?.[1] || '')
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue
    if (end <= minEnd) continue
    const title = decodeEntities(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(m[2])?.[1] || '')
    if (!title) continue
    const desc = decodeEntities(/<desc[^>]*>([\s\S]*?)<\/desc>/i.exec(m[2])?.[1] || '')
    programmes.push({ title, start, end, ...(desc ? { desc } : {}) })
  }
  programmes.sort((a, b) => a.start - b.start)
  return programmes
}

function cleanEpgUrls(epgUrls: string[]): string[] {
  return [...new Set((epgUrls || []).map((u) => String(u || '').trim()).filter((u) => /^https?:\/\//i.test(u)))]
}

export async function getEpgNow(channelName: string, epgUrls: string[]): Promise<EpgNowResult> {
  const name = String(channelName || '').trim()
  if (!name) return { ok: false, error: '缺少频道名' }
  const urls = cleanEpgUrls(epgUrls)
  if (!urls.length) return { ok: false, error: '未配置节目单源' }
  let lastErr = ''
  for (const url of urls) {
    try {
      const xml = await fetchEpgText(url)
      const ids = matchChannelIds(xml, name)
      if (!ids.length) {
        lastErr = '节目单中未找到该频道'
        continue
      }
      const now = Date.now()
      const programmes = parseProgrammes(xml, ids, now - 6 * 3600_000)
      const current = programmes.find((p) => p.start <= now && p.end > now)
      const next = programmes.find((p) => p.start > now)
      if (current || next) {
        return {
          ok: true,
          channel: name,
          ...(current ? { current } : {}),
          ...(next ? { next } : {})
        }
      }
      lastErr = '该频道暂无节目单'
    } catch (err) {
      lastErr = (err as Error).message || '节目单加载失败'
    }
  }
  return { ok: false, error: lastErr || '暂无节目单' }
}

/** 当天完整节目表（本地时区 00:00 ~ 24:00），用于直播页「节目单」弹窗 */
export async function getEpgDay(channelName: string, epgUrls: string[]): Promise<EpgDayResult> {
  const now = Date.now()
  const name = String(channelName || '').trim()
  if (!name) return { ok: false, programs: [], currentIndex: -1, now, error: '缺少频道名' }
  const urls = cleanEpgUrls(epgUrls)
  if (!urls.length) return { ok: false, programs: [], currentIndex: -1, now, error: '未配置节目单源' }
  const dayStart = new Date(now)
  dayStart.setHours(0, 0, 0, 0)
  const startTs = dayStart.getTime()
  const endTs = startTs + 24 * 3600_000
  let lastErr = ''
  for (const url of urls) {
    try {
      const xml = await fetchEpgText(url)
      const ids = matchChannelIds(xml, name)
      if (!ids.length) {
        lastErr = '节目单中未找到该频道'
        continue
      }
      const all = parseProgrammes(xml, ids, startTs - 12 * 3600_000)
      const programs = all.filter((p) => p.end > startTs && p.start < endTs)
      if (!programs.length) {
        lastErr = '该频道今天暂无节目单'
        continue
      }
      const currentIndex = programs.findIndex((p) => p.start <= now && p.end > now)
      return { ok: true, channel: name, programs, currentIndex, now }
    } catch (err) {
      lastErr = (err as Error).message || '节目单加载失败'
    }
  }
  return { ok: false, programs: [], currentIndex: -1, now, error: lastErr || '暂无节目单' }
}

export function prefetchEpg(urls: string[]): void {
  for (const u of urls || []) {
    if (/^https?:\/\//i.test(u)) void fetchEpgText(u).catch(() => undefined)
  }
}

export function clearEpgCache(): void {
  epgCache.clear()
}
