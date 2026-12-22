import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { inflateSync } from 'node:zlib'
import type {
  DanmakuAnimeOption,
  DanmakuEpisodeOption,
  DanmakuItem,
  DanmakuLoadResult,
  DanmakuSource,
  TestResult
} from '@shared/types'
import { getSettings } from './settings'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const REQ_TIMEOUT = 10_000

const SOURCE_LABEL: Record<DanmakuSource, string> = {
  dandan: '自定义弹幕源',
  tencent: '腾讯视频',
  bilibili: '哔哩哔哩',
  iqiyi: '爱奇艺',
  youku: '优酷'
}

/* ---------- 通用解析与工具 ---------- */

function stripHtml(s: string): string {
  return s.replace(/<[^>]+>/g, '').trim()
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
    .replace(/&amp;/g, '&')
}

function cleanTitle(raw: string): string {
  return raw
    .replace(/[【\[（(][^】\]）)]*[】\]）)]/g, ' ')
    .replace(/\b(4K|2160P|1080P|720P|HDR|DV|HQ|高码|原画|国语|粤语|双语|中字|完结|全\d+集)\b/gi, ' ')
    .replace(/更新至?\d+[集话期]?/g, ' ')
    .replace(/\b(19|20)\d{2}\b$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function normalizeTitle(s: string): string {
  return cleanTitle(s)
    .toLowerCase()
    .replace(/[\s·•:：\-_—《》"'.,!?！？]/g, '')
}

function scoreTitleMatch(query: string, candidate: string): number {
  const q = normalizeTitle(query)
  const c = normalizeTitle(candidate)
  if (!q || !c) return 0
  if (q === c) return 100
  if (c.startsWith(q)) return 85 - Math.min(20, c.length - q.length)
  if (q.startsWith(c)) return 75 - Math.min(20, q.length - c.length)
  if (c.includes(q)) return 65 - Math.min(20, c.length - q.length)
  if (q.includes(c) && c.length >= 2) return 55
  return 0
}

function extractEpisodeNumber(epName?: string, epIndex?: number): number {
  const text = (epName ?? '').trim()
  if (text) {
    const patterns = [
      /第\s*0*(\d{1,4})\s*[集话期回]/i,
      /S\d{1,2}E0*(\d{1,4})/i,
      /(?:EP|E)\s*0*(\d{1,4})\b/i,
      /\b0*(\d{1,4})\s*[集话期]\b/i,
      /(?:^|[^\d])0*(\d{1,4})(?:\s*\.(?:mp4|mkv|ts|avi|flv))?$/i
    ]
    for (const re of patterns) {
      const m = text.match(re)
      if (m) {
        const n = Number(m[1])
        if (n > 0 && n < 5000) return n
      }
    }
  }
  return typeof epIndex === 'number' && epIndex >= 0 ? epIndex + 1 : 1
}

function toHexColor(val: unknown): string {
  if (typeof val === 'string') {
    const s = val.trim()
    if (/^#[0-9a-f]{6}$/i.test(s)) return s
    if (/^[0-9a-f]{6}$/i.test(s)) return `#${s}`
    const n = Number(s)
    if (Number.isFinite(n) && n > 0) return `#${(n & 0xffffff).toString(16).padStart(6, '0')}`
  } else if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
    return `#${(val & 0xffffff).toString(16).padStart(6, '0')}`
  }
  return '#ffffff'
}

function mapBiliMode(raw: number): 0 | 1 | 2 {
  if (raw === 5) return 1
  if (raw === 4) return 2
  return 0
}

function finalizeDanmaku(items: DanmakuItem[]): DanmakuItem[] {
  const valid = items.filter((d) => d.text && Number.isFinite(d.time) && d.time >= 0)
  return valid.sort((a, b) => a.time - b.time)
}

function parseXmlDanmaku(xml: string): DanmakuItem[] {
  const out: DanmakuItem[] = []
  const re = /<d\s+p="([^"]+)">([\s\S]*?)<\/d>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(xml))) {
    const parts = m[1].split(',')
    const time = Number(parts[0])
    const mode = mapBiliMode(Number(parts[1]))
    const color = toHexColor(parts[3])
    const text = decodeXmlEntities(m[2]).trim()
    if (text && Number.isFinite(time)) out.push({ text, time, mode, color })
  }
  return finalizeDanmaku(out)
}

function parseJsonDanmaku(raw: unknown): DanmakuItem[] {
  const out: DanmakuItem[] = []
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue
      const r = item as Record<string, unknown>
      const text = String(r.text ?? r.m ?? r.content ?? '').trim()
      const time = Number(r.time ?? r.t ?? 0)
      const modeRaw = Number(r.mode ?? 0)
      const mode: 0 | 1 | 2 = modeRaw === 1 ? 1 : modeRaw === 2 ? 2 : 0
      if (text && Number.isFinite(time)) {
        out.push({ text, time, mode, color: toHexColor(r.color) })
      }
    }
    return finalizeDanmaku(out)
  }
  if (raw && typeof raw === 'object') {
    const comments = (raw as Record<string, unknown>).comments
    if (Array.isArray(comments)) {
      for (const c of comments) {
        if (!c || typeof c !== 'object') continue
        const r = c as Record<string, unknown>
        const text = String(r.m ?? r.text ?? '').trim()
        const parts = String(r.p ?? '').split(',')
        const time = Number(parts[0])
        const mode = mapBiliMode(Number(parts[1]))
        const color = toHexColor(parts[2])
        if (text && Number.isFinite(time)) out.push({ text, time, mode, color })
      }
      return finalizeDanmaku(out)
    }
  }
  return []
}

function parseDanmakuPayload(rawText: string): DanmakuItem[] {
  const trimmed = rawText.trim()
  if (!trimmed) return []
  if (trimmed.startsWith('<')) return parseXmlDanmaku(trimmed)
  try {
    return parseJsonDanmaku(JSON.parse(trimmed))
  } catch {
    return parseXmlDanmaku(trimmed)
  }
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: { 'User-Agent': UA, ...(init?.headers ?? {}) },
    signal: AbortSignal.timeout(REQ_TIMEOUT)
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return (await res.json()) as T
}

async function runPool<T, R>(items: T[], concurrency: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let idx = 0
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (idx < items.length) {
      const i = idx++
      out[i] = await fn(items[i])
    }
  })
  await Promise.all(workers)
  return out
}

function pickEpisodeByNumber(episodes: DanmakuEpisodeOption[], targetEp: number): DanmakuEpisodeOption | undefined {
  if (!episodes.length) return undefined
  // 先精确按提取的集号匹配
  const exact = episodes.find((ep) => extractEpisodeNumber(ep.title, -1) === targetEp)
  if (exact) return exact
  // 再按顺序索引兜底
  if (targetEp >= 1 && targetEp <= episodes.length) return episodes[targetEp - 1]
  return episodes[0]
}

/* ---------- 1. 腾讯视频直连 ---------- */

interface TencentTab {
  begin?: number
  end?: number
  page_context?: string
}

async function tencentGetPage(cid: string, pageContext = ''): Promise<{
  tabs: TencentTab[]
  episodes: DanmakuEpisodeOption[]
}> {
  const data = await fetchJson<Record<string, unknown>>(
    'https://pbaccess.video.qq.com/trpc.universal_backend_service.page_server_rpc.PageServer/GetPageData?video_appid=3000010&vplatform=2',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://v.qq.com',
        Referer: `https://v.qq.com/x/cover/${cid}.html`
      },
      body: JSON.stringify({
        page_params: {
          req_from: 'web_vsite',
          page_id: 'vsite_episode_list',
          page_type: 'detail_operation',
          id_type: '1',
          page_size: '',
          cid,
          vid: '',
          lid: '',
          page_num: '',
          page_context: pageContext,
          detail_page_type: '1'
        },
        has_cache: 1
      })
    }
  )
  const mod = (data?.data as { module_list_datas?: Array<{ module_datas?: Array<Record<string, unknown>> }> })
    ?.module_list_datas?.[0]?.module_datas?.[0]
  const tabsRaw = (mod?.module_params as { tabs?: string } | undefined)?.tabs
  let tabs: TencentTab[] = []
  if (tabsRaw) {
    try {
      const parsed = JSON.parse(tabsRaw)
      if (Array.isArray(parsed)) tabs = parsed as TencentTab[]
    } catch {
      /* ignore */
    }
  }
  const rawList =
    (mod?.item_data_lists as { item_datas?: Array<{ item_params?: Record<string, unknown> }> } | undefined)
      ?.item_datas ?? []
  const episodes: DanmakuEpisodeOption[] = []
  for (const item of rawList) {
    const p = item?.item_params
    const vid = String(p?.vid ?? '').trim()
    if (!vid) continue
    // 跳过预告片
    if (String(p?.is_trailer ?? '') === '1') continue
    const title = String(p?.title || p?.c_title || p?.union_title || vid).trim()
    episodes.push({ id: vid, title: /^\d+$/.test(title) ? `第${title}集` : title, source: 'tencent' })
  }
  return { tabs, episodes }
}

async function tencentSearch(keyword: string, targetEp?: number): Promise<DanmakuAnimeOption[]> {
  const res = await fetchJson<Record<string, unknown>>(
    'https://pbaccess.video.qq.com/trpc.videosearch.mobile_search.MultiTerminalSearch/MbSearch?vplatform=2',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://v.qq.com',
        Referer: 'https://v.qq.com/'
      },
      body: JSON.stringify({
        version: '25042201',
        clientType: 1,
        filterValue: '',
        uuid: '00000000-0000-0000-0000-000000000000',
        retry: 0,
        query: keyword,
        pagenum: 0,
        isPrefetch: true,
        pagesize: 10,
        queryFrom: 0,
        searchDatakey: '',
        transInfo: '',
        isneedQc: true,
        preQid: '',
        adClientInfo: '',
        extraInfo: { isNewMarkLabel: '1', multi_terminal_pc: '1', themeType: '1' }
      })
    }
  )
  const items =
    (res?.data as { normalList?: { itemList?: Array<Record<string, unknown>> } } | undefined)?.normalList?.itemList ??
    []
  const candidates: Array<{ cid: string; title: string; year: string }> = []
  const seen = new Set<string>()
  for (const it of items) {
    const doc = it?.doc as { id?: string; dataType?: number } | undefined
    const vi = it?.videoInfo as { title?: string; year?: string | number } | undefined
    const cid = String(doc?.id ?? '').trim()
    const title = stripHtml(String(vi?.title ?? ''))
    // 腾讯正片 cid 一般 15 位，短片段/解说往往 year=0 且 dataType 非正片
    if (!cid || !title || seen.has(cid)) continue
    if (!vi?.year || String(vi.year) === '0') continue
    seen.add(cid)
    candidates.push({ cid, title, year: String(vi.year) })
    if (candidates.length >= 3) break
  }

  const out: DanmakuAnimeOption[] = []
  for (const cand of candidates) {
    try {
      const first = await tencentGetPage(cand.cid)
      let episodes = first.episodes
      if (first.tabs.length > 1) {
        if (targetEp) {
          const hitTab = first.tabs.find(
            (t) => typeof t.begin === 'number' && typeof t.end === 'number' && targetEp >= t.begin && targetEp <= t.end
          )
          if (hitTab?.page_context) {
            const page = await tencentGetPage(cand.cid, hitTab.page_context)
            if (page.episodes.length) episodes = page.episodes
          }
        } else {
          // 手动搜索弹窗：把其余分 tab 并发拉齐（最多前 8 个 tab，约 240 集）
          const extraTabs = first.tabs.slice(1, 8).filter((t) => t.page_context)
          const pages = await runPool(extraTabs, 4, (t) => tencentGetPage(cand.cid, t.page_context!))
          const map = new Map<string, DanmakuEpisodeOption>()
          for (const e of [...episodes, ...pages.flatMap((p) => p.episodes)]) {
            if (!map.has(e.id)) map.set(e.id, e)
          }
          episodes = [...map.values()]
        }
      }
      if (episodes.length) {
        out.push({
          id: cand.cid,
          title: cand.title,
          type: `腾讯 · ${cand.year}`,
          source: 'tencent',
          episodes
        })
      }
    } catch {
      /* 单个候选失败忽略 */
    }
  }
  return out
}

async function tencentFetchDanmaku(vid: string): Promise<DanmakuItem[]> {
  const base = await fetchJson<{
    segment_index?: Record<string, { segment_name?: string }>
  }>(`https://dm.video.qq.com/barrage/base/${encodeURIComponent(vid)}`, {
    headers: { Referer: 'https://v.qq.com/' }
  })
  const segNames = Object.values(base?.segment_index ?? {})
    .map((s) => s?.segment_name)
    .filter((s): s is string => Boolean(s))
  if (!segNames.length) return []

  const chunks = await runPool(segNames, 6, async (name) => {
    try {
      const seg = await fetchJson<{
        barrage_list?: Array<{ time_offset?: string | number; content?: string; content_style?: string }>
      }>(`https://dm.video.qq.com/barrage/segment/${encodeURIComponent(vid)}/${name}`, {
        headers: { Referer: 'https://v.qq.com/' }
      })
      const items: DanmakuItem[] = []
      for (const d of seg?.barrage_list ?? []) {
        const text = String(d.content ?? '').trim()
        const ms = Number(d.time_offset)
        if (!text || !Number.isFinite(ms)) continue
        let color = '#ffffff'
        if (d.content_style) {
          try {
            const st = JSON.parse(d.content_style) as { color?: string }
            if (st.color) color = toHexColor(st.color)
          } catch {
            /* ignore */
          }
        }
        items.push({ text, time: ms / 1000, mode: 0, color })
      }
      return items
    } catch {
      return []
    }
  })
  return finalizeDanmaku(chunks.flat())
}

/* ---------- 2. 哔哩哔哩直连 ---------- */

async function bilibiliSearch(keyword: string): Promise<DanmakuAnimeOption[]> {
  const types = ['media_bangumi', 'media_ft'] as const
  const searches = await Promise.all(
    types.map((t) =>
      fetchJson<{ data?: { result?: Array<{ season_id?: number; title?: string; season_type_name?: string }> } }>(
        `https://api.bilibili.com/x/web-interface/search/type?search_type=${t}&keyword=${encodeURIComponent(keyword)}`,
        { headers: { Referer: 'https://www.bilibili.com/', Cookie: 'buvid3=infoc' } }
      ).catch(() => ({ data: { result: [] } }))
    )
  )
  const raw = searches.flatMap((s) => s?.data?.result ?? [])
  const seen = new Set<number>()
  const picked: Array<{ seasonId: number; title: string; typeName: string }> = []
  for (const item of raw) {
    if (!item.season_id || seen.has(item.season_id)) continue
    seen.add(item.season_id)
    picked.push({
      seasonId: item.season_id,
      title: stripHtml(String(item.title ?? '')),
      typeName: item.season_type_name || '番剧'
    })
    if (picked.length >= 3) break
  }

  const out: DanmakuAnimeOption[] = []
  for (const p of picked) {
    try {
      const season = await fetchJson<{
        result?: { episodes?: Array<{ cid?: number; title?: string; long_title?: string }> }
      }>(`https://api.bilibili.com/pgc/view/web/season?season_id=${p.seasonId}`, {
        headers: { Referer: 'https://www.bilibili.com/' }
      })
      const episodes: DanmakuEpisodeOption[] = (season?.result?.episodes ?? [])
        .filter((e) => e.cid)
        .map((e) => {
          const t = String(e.title ?? '').trim()
          const label = /^\d+$/.test(t)
            ? `第${t}集${e.long_title ? ` ${e.long_title}` : ''}`
            : t || e.long_title || String(e.cid)
          return { id: String(e.cid), title: label, source: 'bilibili' as const }
        })
      if (episodes.length) {
        out.push({
          id: String(p.seasonId),
          title: p.title,
          type: `B站 · ${p.typeName}`,
          source: 'bilibili',
          episodes
        })
      }
    } catch {
      /* ignore */
    }
  }
  return out
}

async function bilibiliFetchDanmaku(cid: string): Promise<DanmakuItem[]> {
  const res = await fetch(`https://comment.bilibili.com/${encodeURIComponent(cid)}.xml`, {
    headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/' },
    signal: AbortSignal.timeout(REQ_TIMEOUT)
  })
  if (!res.ok) throw new Error(`B站弹幕 HTTP ${res.status}`)
  return parseXmlDanmaku(await res.text())
}

/* ---------- 3. 爱奇艺直连 ---------- */

async function iqiyiSearch(keyword: string, targetEp?: number): Promise<DanmakuAnimeOption[]> {
  const res = await fetchJson<{
    data?: {
      docinfos?: Array<{
        albumDocInfo?: {
          albumId?: number | string
          albumTitle?: string
          releaseDate?: string
          videoinfos?: Array<{ tvId?: number | string; itemTitle?: string; order?: number }>
        }
      }>
    }
  }>(
    `https://search.video.iqiyi.com/o?if=html5&key=${encodeURIComponent(keyword)}&pageNum=1&pageSize=6`,
    { headers: { Referer: 'https://www.iqiyi.com/' } }
  )
  const docs = res?.data?.docinfos ?? []
  const out: DanmakuAnimeOption[] = []
  const seen = new Set<string>()
  for (const d of docs) {
    const info = d?.albumDocInfo
    const aid = String(info?.albumId ?? '').trim()
    const title = stripHtml(String(info?.albumTitle ?? ''))
    if (!aid || !title || seen.has(aid)) continue
    seen.add(aid)

    let episodes: DanmakuEpisodeOption[] = []
    try {
      const page = targetEp && targetEp > 100 ? Math.ceil(targetEp / 100) : 1
      const epRes = await fetchJson<{
        data?: { epsodelist?: Array<{ tvId?: number | string; order?: number; name?: string; shortTitle?: string }> }
      }>(`https://pcw-api.iqiyi.com/albums/album/avlistinfo?aid=${encodeURIComponent(aid)}&page=${page}&size=100`, {
        headers: { Referer: 'https://www.iqiyi.com/' }
      })
      episodes = (epRes?.data?.epsodelist ?? [])
        .filter((e) => e.tvId)
        .map((e) => ({
          id: String(e.tvId),
          title: e.order ? `第${e.order}集` : String(e.shortTitle || e.name || e.tvId),
          source: 'iqiyi' as const
        }))
    } catch {
      /* 回退到搜索结果里自带的 videoinfos */
    }
    if (!episodes.length && info?.videoinfos?.length) {
      episodes = info.videoinfos
        .filter((v) => v.tvId)
        .map((v) => ({
          id: String(v.tvId),
          title: v.order ? `第${v.order}集` : String(v.itemTitle || v.tvId),
          source: 'iqiyi' as const
        }))
    }
    if (episodes.length) {
      const year = String(info?.releaseDate ?? '').slice(0, 4)
      out.push({
        id: aid,
        title,
        type: year ? `爱奇艺 · ${year}` : '爱奇艺',
        source: 'iqiyi',
        episodes
      })
    }
    if (out.length >= 3) break
  }
  return out
}

async function iqiyiFetchDanmaku(tvId: string): Promise<DanmakuItem[]> {
  const id = tvId.trim()
  if (id.length < 4) return []
  const s1 = id.slice(-4, -2)
  const s2 = id.slice(-2)
  // 每片 300 秒（5 分钟），最多拉 24 片（覆盖 120 分钟正片）；连续 2 片为空即停
  const items: DanmakuItem[] = []
  let emptyStreak = 0
  for (let batchStart = 1; batchStart <= 24; batchStart += 4) {
    const parts = [batchStart, batchStart + 1, batchStart + 2, batchStart + 3].filter((p) => p <= 24)
    const batchResults = await Promise.all(
      parts.map(async (part) => {
        try {
          const res = await fetch(`https://cmts.iqiyi.com/bullet/${s1}/${s2}/${id}_300_${part}.z`, {
            headers: { 'User-Agent': UA, Referer: 'https://www.iqiyi.com/' },
            signal: AbortSignal.timeout(REQ_TIMEOUT)
          })
          if (!res.ok) return []
          const buf = Buffer.from(await res.arrayBuffer())
          if (!buf.length) return []
          const xml = inflateSync(buf).toString('utf8')
          const out: DanmakuItem[] = []
          const blockRe = /<bulletInfo>([\s\S]*?)<\/bulletInfo>/g
          let m: RegExpExecArray | null
          while ((m = blockRe.exec(xml))) {
            const b = m[1]
            const content = b.match(/<content>([\s\S]*?)<\/content>/)?.[1]
            const showTime = b.match(/<showTime>(\d+(?:\.\d+)?)<\/showTime>/)?.[1]
            const color = b.match(/<color>([0-9a-fA-F]{6})<\/color>/)?.[1]
            if (content && showTime) {
              const text = decodeXmlEntities(content).trim()
              const time = Number(showTime)
              if (text && Number.isFinite(time)) {
                out.push({ text, time, mode: 0, color: color ? `#${color}` : '#ffffff' })
              }
            }
          }
          return out
        } catch {
          return []
        }
      })
    )
    let gotAny = false
    for (const chunk of batchResults) {
      if (chunk.length) {
        gotAny = true
        items.push(...chunk)
      }
    }
    if (!gotAny) {
      emptyStreak++
      if (emptyStreak >= 1) break
    } else {
      emptyStreak = 0
    }
  }
  return finalizeDanmaku(items)
}

/* ---------- 4. 优酷直连（尽力而为，协议变动时自动降级不报错） ---------- */

async function youkuSearch(keyword: string): Promise<DanmakuAnimeOption[]> {
  const res = await fetchJson<{
    pageComponentList?: Array<{
      commonData?: {
        showId?: string
        titleDTO?: { displayName?: string }
        isYouku?: number
      }
    }>
  }>(`https://search.youku.com/api/search?keyword=${encodeURIComponent(keyword)}&pg=1&pz=5`, {
    headers: { Referer: 'https://so.youku.com/' }
  })
  const shows: Array<{ showId: string; title: string }> = []
  const seen = new Set<string>()
  for (const c of res?.pageComponentList ?? []) {
    const d = c?.commonData
    if (!d?.showId || !d.titleDTO?.displayName || seen.has(d.showId)) continue
    seen.add(d.showId)
    shows.push({ showId: d.showId, title: stripHtml(d.titleDTO.displayName) })
    if (shows.length >= 2) break
  }

  const out: DanmakuAnimeOption[] = []
  for (const s of shows) {
    try {
      const epRes = await fetchJson<{
        videos?: Array<{ id?: string; title?: string; seq?: string | number }>
      }>(
        `https://openapi.youku.com/v2/shows/videos.json?client_id=53e6cc67237fc59a&show_id=${encodeURIComponent(s.showId)}&count=100&page=1`
      )
      const episodes: DanmakuEpisodeOption[] = (epRes?.videos ?? [])
        .filter((v) => v.id)
        .map((v, i) => ({
          id: String(v.id),
          title: v.title ? String(v.title) : `第${v.seq ?? i + 1}集`,
          source: 'youku' as const
        }))
      if (episodes.length) {
        out.push({ id: s.showId, title: s.title, type: '优酷', source: 'youku', episodes })
      }
    } catch {
      /* ignore */
    }
  }
  return out
}

// shortcut: 优酷 mopen.youku.danmu.list 内层签名风控可能变化；返回空时自动回退其他源，不阻塞匹配
async function youkuFetchDanmaku(vid: string): Promise<DanmakuItem[]> {
  try {
    const cnaRes = await fetch('https://log.mmstat.com/eg.js', {
      headers: { 'User-Agent': UA },
      signal: AbortSignal.timeout(5000)
    })
    const cnaCookies = cnaRes.headers.getSetCookie ? cnaRes.headers.getSetCookie() : []
    const cna = cnaCookies.map((c) => c.match(/cna=([^;]+)/)?.[1]).find(Boolean) || '0'
    const appKey = '24679788'
    const api = 'mopen.youku.danmu.list'
    const initRes = await fetch(
      `https://acs.youku.com/h5/${api}/1.0/?jsv=2.7.0&appKey=${appKey}&t=${Date.now()}&api=${api}&v=1.0&type=originaljson&dataType=json&data=%7B%7D`,
      { headers: { 'User-Agent': UA, Referer: 'https://v.youku.com/', Cookie: `cna=${cna}` }, signal: AbortSignal.timeout(6000) }
    )
    const setCookies = (initRes.headers.getSetCookie ? initRes.headers.getSetCookie() : []).map((c) => c.split(';')[0])
    const cookieStr = [`cna=${cna}`, ...setCookies].join('; ')
    const token = cookieStr.match(/_m_h5_tk=([^_;]+)/)?.[1]
    if (!token) return []

    const out: DanmakuItem[] = []
    for (let mat = 0; mat < 15; mat++) {
      const ctime = Date.now()
      const msg = { ctime, ctype: 10004, cver: 'v1.0', guid: cna, mat, mcount: 1, pid: 0, sver: '3.1.0', type: 1, vid }
      const msgEnc = Buffer.from(JSON.stringify(msg)).toString('base64')
      const sign = createHash('md5').update(`${msgEnc}MkmCflSGuxKZSWut`).digest('hex')
      const data = JSON.stringify({ ...msg, msg: msgEnc, sign })
      const t = Date.now()
      const h5Sign = createHash('md5').update(`${token}&${t}&${appKey}&${data}`).digest('hex')
      const dmRes = await fetch(
        `https://acs.youku.com/h5/${api}/1.0/?jsv=2.7.0&appKey=${appKey}&t=${t}&sign=${h5Sign}&api=${api}&v=1.0&type=originaljson&dataType=json`,
        {
          method: 'POST',
          headers: {
            'User-Agent': UA,
            'Content-Type': 'application/x-www-form-urlencoded',
            Cookie: cookieStr,
            Origin: 'https://v.youku.com',
            Referer: 'https://v.youku.com/'
          },
          body: `data=${encodeURIComponent(data)}`,
          signal: AbortSignal.timeout(6000)
        }
      )
      const dmJson = (await dmRes.json()) as { data?: { result?: string } }
      const inner = dmJson?.data?.result ? (JSON.parse(dmJson.data.result) as { code?: string | number; data?: { result?: Array<{ playat?: number; content?: string }> } }) : null
      if (!inner || String(inner.code) === '-1') break
      const list = inner?.data?.result ?? []
      if (!list.length && mat > 2) break
      for (const item of list) {
        const text = String(item.content ?? '').trim()
        const ms = Number(item.playat)
        if (text && Number.isFinite(ms)) out.push({ text, time: ms / 1000, mode: 0, color: '#ffffff' })
      }
    }
    return finalizeDanmaku(out)
  } catch {
    return []
  }
}

/* ---------- 5. 自定义弹幕 API（兼容弹弹play v2 / LogVar danmu_api） ---------- */

function normalizeApiBase(raw?: string): string {
  return (raw ?? '').trim().replace(/\/+$/, '')
}

async function customApiSearch(apiBase: string, keyword: string): Promise<DanmakuAnimeOption[]> {
  const base = normalizeApiBase(apiBase)
  if (!base) return []
  const res = await fetchJson<{
    animes?: Array<{ animeId?: number | string; animeTitle?: string; typeDescription?: string; type?: string }>
  }>(`${base}/api/v2/search/anime?keyword=${encodeURIComponent(keyword)}`)
  const animes = (res?.animes ?? []).slice(0, 5)
  const out: DanmakuAnimeOption[] = []
  for (const a of animes) {
    if (!a.animeId || !a.animeTitle) continue
    try {
      const bangumi = await fetchJson<{
        bangumi?: { episodes?: Array<{ episodeId?: number | string; episodeTitle?: string }> }
      }>(`${base}/api/v2/bangumi/${encodeURIComponent(String(a.animeId))}`)
      const episodes: DanmakuEpisodeOption[] = (bangumi?.bangumi?.episodes ?? [])
        .filter((e) => e.episodeId)
        .map((e) => ({
          id: String(e.episodeId),
          title: String(e.episodeTitle ?? e.episodeId),
          source: 'dandan' as const
        }))
      if (episodes.length) {
        out.push({
          id: String(a.animeId),
          title: a.animeTitle,
          type: a.typeDescription || a.type || '自定义源',
          source: 'dandan',
          episodes
        })
      }
    } catch {
      /* ignore */
    }
  }
  return out
}

async function customApiFetchDanmaku(apiBase: string, episodeId: string): Promise<DanmakuItem[]> {
  const base = normalizeApiBase(apiBase)
  if (!base) throw new Error('未配置自定义弹幕接口地址')
  const res = await fetch(
    `${base}/api/v2/comment/${encodeURIComponent(episodeId)}?withRelated=true&format=json`,
    { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(REQ_TIMEOUT) }
  )
  if (!res.ok) throw new Error(`自定义弹幕源 HTTP ${res.status}`)
  return parseDanmakuPayload(await res.text())
}

/* ---------- 对外服务接口 ---------- */

async function fetchBySource(source: DanmakuSource, episodeId: string, apiBase: string): Promise<DanmakuItem[]> {
  switch (source) {
    case 'tencent':
      return tencentFetchDanmaku(episodeId)
    case 'bilibili':
      return bilibiliFetchDanmaku(episodeId)
    case 'iqiyi':
      return iqiyiFetchDanmaku(episodeId)
    case 'youku':
      return youkuFetchDanmaku(episodeId)
    case 'dandan':
      return customApiFetchDanmaku(apiBase, episodeId)
  }
}

export async function searchDanmaku(keyword: string): Promise<DanmakuAnimeOption[]> {
  const q = cleanTitle(keyword) || keyword.trim()
  if (!q) return []
  const settings = await getSettings()
  const apiBase = normalizeApiBase(settings.danmaku?.apiBase)

  const tasks: Array<Promise<DanmakuAnimeOption[]>> = [
    tencentSearch(q).catch(() => []),
    bilibiliSearch(q).catch(() => []),
    iqiyiSearch(q).catch(() => []),
    youkuSearch(q).catch(() => [])
  ]
  if (apiBase) tasks.unshift(customApiSearch(apiBase, q).catch(() => []))

  const results = (await Promise.all(tasks)).flat()
  results.sort((a, b) => scoreTitleMatch(q, b.title) - scoreTitleMatch(q, a.title))
  return results
}

export async function loadDanmakuEpisode(input: {
  source: DanmakuSource
  episodeId: string
  title?: string
  episodeTitle?: string
  animeId?: string
}): Promise<DanmakuLoadResult> {
  const settings = await getSettings()
  const apiBase = normalizeApiBase(settings.danmaku?.apiBase)
  try {
    const items = await fetchBySource(input.source, input.episodeId, apiBase)
    if (!items.length) {
      return {
        ok: false,
        source: SOURCE_LABEL[input.source] ?? input.source,
        title: input.title,
        episodeTitle: input.episodeTitle,
        animeId: input.animeId,
        episodeId: input.episodeId,
        items: [],
        error: '该集暂无弹幕'
      }
    }
    return {
      ok: true,
      source: SOURCE_LABEL[input.source] ?? input.source,
      title: input.title,
      episodeTitle: input.episodeTitle,
      animeId: input.animeId,
      episodeId: input.episodeId,
      items
    }
  } catch (err) {
    return {
      ok: false,
      source: SOURCE_LABEL[input.source] ?? input.source,
      title: input.title,
      episodeTitle: input.episodeTitle,
      items: [],
      error: (err as Error).message
    }
  }
}

export async function matchAndLoadDanmaku(input: {
  title?: string
  epName?: string
  epIndex?: number
  animeId?: string
  source?: DanmakuSource
}): Promise<DanmakuLoadResult> {
  const rawTitle = (input.title ?? '').trim()
  if (!rawTitle) return { ok: false, source: '', items: [], error: '缺少影片标题' }
  const q = cleanTitle(rawTitle) || rawTitle
  const targetEp = extractEpisodeNumber(input.epName, input.epIndex)
  const settings = await getSettings()
  const apiBase = normalizeApiBase(settings.danmaku?.apiBase)

  // 若用户在当前剧已手动锁定了某一弹幕剧目，换集时直接沿用该剧目
  if (input.animeId && input.source) {
    try {
      let animeList: DanmakuAnimeOption[] = []
      if (input.source === 'tencent') {
        const first = await tencentGetPage(input.animeId)
        let episodes = first.episodes
        const hitTab = first.tabs.find(
          (t) => typeof t.begin === 'number' && typeof t.end === 'number' && targetEp >= t.begin && targetEp <= t.end
        )
        if (hitTab?.page_context) {
          const page = await tencentGetPage(input.animeId, hitTab.page_context)
          if (page.episodes.length) episodes = page.episodes
        }
        if (episodes.length) animeList = [{ id: input.animeId, title: q, source: 'tencent', episodes }]
      } else if (input.source === 'dandan' && apiBase) {
        const bangumi = await fetchJson<{
          bangumi?: { episodes?: Array<{ episodeId?: number | string; episodeTitle?: string }> }
        }>(`${apiBase}/api/v2/bangumi/${encodeURIComponent(input.animeId)}`)
        const episodes = (bangumi?.bangumi?.episodes ?? [])
          .filter((e) => e.episodeId)
          .map((e) => ({ id: String(e.episodeId), title: String(e.episodeTitle ?? e.episodeId), source: 'dandan' as const }))
        if (episodes.length) animeList = [{ id: input.animeId, title: q, source: 'dandan', episodes }]
      } else if (input.source === 'bilibili') {
        const season = await fetchJson<{
          result?: { episodes?: Array<{ cid?: number; title?: string; long_title?: string }> }
        }>(`https://api.bilibili.com/pgc/view/web/season?season_id=${encodeURIComponent(input.animeId)}`, {
          headers: { Referer: 'https://www.bilibili.com/' }
        })
        const episodes = (season?.result?.episodes ?? [])
          .filter((e) => e.cid)
          .map((e) => ({ id: String(e.cid), title: String(e.title ?? e.cid), source: 'bilibili' as const }))
        if (episodes.length) animeList = [{ id: input.animeId, title: q, source: 'bilibili', episodes }]
      } else if (input.source === 'iqiyi') {
        const page = targetEp > 100 ? Math.ceil(targetEp / 100) : 1
        const epRes = await fetchJson<{
          data?: { epsodelist?: Array<{ tvId?: number | string; order?: number; name?: string }> }
        }>(`https://pcw-api.iqiyi.com/albums/album/avlistinfo?aid=${encodeURIComponent(input.animeId)}&page=${page}&size=100`, {
          headers: { Referer: 'https://www.iqiyi.com/' }
        })
        const episodes = (epRes?.data?.epsodelist ?? [])
          .filter((e) => e.tvId)
          .map((e) => ({ id: String(e.tvId), title: e.order ? `第${e.order}集` : String(e.name ?? e.tvId), source: 'iqiyi' as const }))
        if (episodes.length) animeList = [{ id: input.animeId, title: q, source: 'iqiyi', episodes }]
      }
      const ep = pickEpisodeByNumber(animeList[0]?.episodes ?? [], targetEp)
      if (ep) {
        const res = await loadDanmakuEpisode({
          source: input.source,
          episodeId: ep.id,
          title: animeList[0].title,
          episodeTitle: ep.title,
          animeId: input.animeId
        })
        if (res.ok) return res
      }
    } catch {
      /* 锁定源失败后自动走常规多源匹配 */
    }
  }

  // 常规自动匹配：自定义 API 优先（若已配置），同时并行检索内置腾讯/B站/爱奇艺/优酷
  const tasks: Array<Promise<DanmakuAnimeOption[]>> = [
    tencentSearch(q, targetEp).catch(() => []),
    bilibiliSearch(q).catch(() => []),
    iqiyiSearch(q, targetEp).catch(() => []),
    youkuSearch(q).catch(() => [])
  ]
  if (apiBase) tasks.unshift(customApiSearch(apiBase, q).catch(() => []))

  const all = (await Promise.all(tasks)).flat()
  const ranked = all
    .map((a) => ({
      anime: a,
      score: scoreTitleMatch(q, a.title) + (a.source === 'dandan' ? 5 : 0)
    }))
    .filter((x) => x.score >= 50)
    .sort((a, b) => b.score - a.score)

  for (const { anime } of ranked.slice(0, 5)) {
    const ep = pickEpisodeByNumber(anime.episodes, targetEp)
    if (!ep) continue
    const res = await loadDanmakuEpisode({
      source: anime.source,
      episodeId: ep.id,
      title: anime.title,
      episodeTitle: ep.title,
      animeId: anime.id
    })
    if (res.ok) return res
  }

  return { ok: false, source: '', items: [], error: '未自动匹配到弹幕，可点击弹幕按钮手动搜索' }
}

export async function loadDanmakuFromUrl(url: string): Promise<DanmakuLoadResult> {
  const target = url.trim()
  if (!/^https?:\/\//i.test(target)) {
    return { ok: false, source: '链接', items: [], error: '请输入有效的 http/https 弹幕链接' }
  }
  try {
    const res = await fetch(target, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(REQ_TIMEOUT) })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const items = parseDanmakuPayload(await res.text())
    return items.length
      ? { ok: true, source: '链接', title: target, items }
      : { ok: false, source: '链接', items: [], error: '未解析到有效弹幕' }
  } catch (err) {
    return { ok: false, source: '链接', items: [], error: (err as Error).message }
  }
}

export async function loadDanmakuFromFile(filePath: string): Promise<DanmakuLoadResult> {
  try {
    const content = await readFile(filePath, 'utf8')
    const items = parseDanmakuPayload(content)
    const name = filePath.split(/[\\/]/).pop() ?? filePath
    return items.length
      ? { ok: true, source: '本地文件', title: name, items }
      : { ok: false, source: '本地文件', items: [], error: '文件中未解析到有效弹幕' }
  } catch (err) {
    return { ok: false, source: '本地文件', items: [], error: (err as Error).message }
  }
}

export async function testDanmakuSource(apiBaseOverride?: string): Promise<TestResult> {
  const started = Date.now()
  const settings = await getSettings()
  const apiBase = normalizeApiBase(apiBaseOverride !== undefined ? apiBaseOverride : settings.danmaku?.apiBase)

  if (apiBase) {
    try {
      const list = await customApiSearch(apiBase, '斗破苍穹')
      return {
        ok: true,
        ms: Date.now() - started,
        message: list.length
          ? `自定义弹幕源连通正常（命中 ${list.length} 部剧目）`
          : '自定义弹幕源连通正常（示例词未命中）'
      }
    } catch (err) {
      return {
        ok: false,
        ms: Date.now() - started,
        message: `自定义弹幕源连接失败：${(err as Error).message}`
      }
    }
  }

  // 未配置自定义地址时，检测内置腾讯 / B站 / 爱奇艺直连连通性
  const checks = await Promise.all([
    tencentSearch('斗破苍穹年番', 1)
      .then((l) => (l.length ? '腾讯✓' : '腾讯✗'))
      .catch(() => '腾讯✗'),
    bilibiliSearch('凡人修仙传')
      .then((l) => (l.length ? 'B站✓' : 'B站✗'))
      .catch(() => 'B站✗'),
    iqiyiSearch('狂飙', 1)
      .then((l) => (l.length ? '爱奇艺✓' : '爱奇艺✗'))
      .catch(() => '爱奇艺✗')
  ])
  const okCount = checks.filter((c) => c.endsWith('✓')).length
  return {
    ok: okCount > 0,
    ms: Date.now() - started,
    message: `内置弹幕源检测：${checks.join(' · ')}`
  }
}
