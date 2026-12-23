import type { Episode, Line, Site, SiteClass, Vod, VodDetail } from '@shared/types'
import { callCompanion } from '../companion'
import { matchShareUrls, resolveNetdiskPlay, resolveSharesToLines } from '../netdisk/manager'
import type { NetdiskPlayResolved } from '../netdisk/types'
import type { SpiderAdapter, SpiderCategoryResult, SpiderHomeResult } from '../spider'
import { firstPlayable, unwrapLocalProxy } from './playUrl'

/**
 * csp_* 虫包站点适配器（type 3 / dex jar）。
 *
 * 站点请求全部交给 JVM companion 服务（companion-service.jar，内部是
 * android-bridge + dex2jar + unidbg），本文件只负责：
 *   1. TVBox 数据格式 → 应用内部 Vod / VodDetail / Line 结构
 *   2. 虫包返回的网盘分享链接 → 现有网盘模块（登录、转存、原画代理）
 *   3. 虫包返回的直链 / 本地代理地址 → 播放器可播的 NetdiskPlayResolved
 */

function parseMaybeJson(data: unknown): any {
  if (data == null) return null
  if (typeof data === 'string') {
    const text = data.trim()
    if (!text) return null
    try {
      return JSON.parse(text)
    } catch {
      return text
    }
  }
  return data
}

function s(v: unknown): string {
  return v === undefined || v === null ? '' : String(v).trim()
}

function stripHtml(html: string): string {
  return (html ?? '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .trim()
}

/** TVBox 的图片地址可能带 `@Headers={...}` 约定后缀或 HTML 转义的 &amp;，展示前清理掉 */
function cleanPic(pic: string): string {
  let url = (pic ?? '').trim()
  const at = url.indexOf('@Headers=')
  if (at > 0) url = url.slice(0, at)
  url = url.replace(/&amp;/g, '&')
  return url
}

export function tvboxItemToVod(raw: Record<string, any>, site: Site): Vod {
  const hits = s(raw.vod_hits ?? raw.vod_hits_str ?? raw.hits)
  return {
    vod_id: s(raw.vod_id ?? raw.id),
    vod_name: s(raw.vod_name ?? raw.name),
    vod_pic: cleanPic(s(raw.vod_pic ?? raw.pic)),
    vod_remarks: s(raw.vod_remarks ?? raw.remarks),
    vod_year: s(raw.vod_year ?? raw.year),
    vod_area: s(raw.vod_area ?? raw.area),
    vod_actor: s(raw.vod_actor ?? raw.actor),
    vod_director: s(raw.vod_director ?? raw.director),
    type_name: s(raw.type_name ?? raw.typeName),
    vod_score: s(raw.vod_score ?? raw.score),
    ...(hits ? { vod_hits: hits } : {}),
    siteKey: site.key,
    siteName: site.name,
    sourceId: site.sourceId
  }
}

function toVodList(raw: unknown, site: Site): Vod[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((item) => item && typeof item === 'object')
    .map((item) => tvboxItemToVod(item as Record<string, any>, site))
    .filter((v) => v.vod_name && v.vod_id)
}

function toClasses(raw: unknown): SiteClass[] {
  if (!Array.isArray(raw)) return []
  const out: SiteClass[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const c = item as Record<string, any>
    const id = s(c.type_id ?? c.id ?? c.tid)
    const name = s(c.type_name ?? c.name)
    if (!id || !name) continue
    out.push({ id, name, pid: s(c.type_pid ?? c.pid) || '0' })
  }
  return out
}

/** TVBox 的 vod_play_from / vod_play_url 拆线路与选集（与 detail.ts 的约定一致） */
export function parseTvboxLines(from: string, url: string, note = ''): Line[] {
  const froms = (from ?? '').split('$$$')
  const groups = (url ?? '').split('$$$')
  const notes = (note ?? '').split('$$$')
  const lines: Line[] = []
  groups.forEach((group, gi) => {
    const name = (froms[gi] || notes[gi] || `线路${gi + 1}`).trim()
    const episodes: Episode[] = []
    for (const segment of group.split('#')) {
      const seg = segment.trim()
      if (!seg) continue
      const split = seg.indexOf('$')
      const epName = split >= 0 ? seg.slice(0, split).trim() : ''
      const epUrl = split >= 0 ? seg.slice(split + 1).trim() : seg
      if (!epUrl) continue
      episodes.push({
        name: epName || `第${episodes.length + 1}集`,
        url: epUrl,
        index: episodes.length
      })
    }
    if (episodes.length) lines.push({ name, episodes })
  })
  return lines
}

/**
 * 虫包返回的线路里，有些是「每集一个网盘分享链接」。
 * 把这些线路交给现有网盘模块（按需转存 + 原画代理）转换成真实剧集。
 */
async function convertShareLines(lines: Line[]): Promise<{ lines: Line[]; notices: Awaited<ReturnType<typeof resolveSharesToLines>>['notices'] }> {
  const out: Line[] = []
  const notices: Awaited<ReturnType<typeof resolveSharesToLines>>['notices'] = []
  for (const line of lines) {
    const urls = line.episodes.map((ep) => ep.url)
    const refs = matchShareUrls(urls)
    if (!refs.length) {
      out.push(line)
      continue
    }
    const shares = refs.map((ref) => ({ ...ref, name: line.name }))
    const converted = await resolveSharesToLines(shares)
    notices.push(...converted.notices)
    if (converted.lines.length) {
      out.push(...converted.lines)
    } else {
      // 未登录/失效时保留原始线路，播放时再提示具体原因
      out.push(line)
    }
  }
  return { lines: out, notices }
}

function guessFormat(url: string, hint?: string): string {
  const h = (hint ?? '').toLowerCase()
  if (h.includes('mpegurl') || h.includes('m3u8')) return 'm3u8'
  if (h.includes('mp4')) return 'mp4'
  if (h && /^[a-z0-9]{2,5}$/.test(h)) return h
  const m = /\.([a-z0-9]{2,5})(?:$|[?#])/i.exec(url)
  return m ? m[1].toLowerCase() : 'mp4'
}

function parseHeaderValue(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  let obj: unknown = raw
  if (typeof raw === 'string') {
    const text = raw.trim()
    if (!text) return out
    try {
      obj = JSON.parse(text)
    } catch {
      return out
    }
  }
  if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      if (typeof v === 'string' && v.trim()) out[k] = v
    }
  }
  return out
}

function looksDirect(url: string): boolean {
  return /^https?:\/\/(?:127\.0\.0\.1|localhost)[:/]/i.test(url) || /\.(m3u8|mp4|flv|mkv|ts)(\?|#|$)/i.test(url)
}

export const cspJarAdapter: SpiderAdapter = {
  id: '__csp_jar__',

  async homeContent(site): Promise<SpiderHomeResult> {
    const data = parseMaybeJson(
      await callCompanion(site, 'homeContent', { filter: true }, { timeoutMs: 120_000 })
    )
    const obj = data && typeof data === 'object' ? data : {}
    return {
      classes: toClasses(obj.class),
      list: toVodList(obj.list, site)
    }
  },

  async categoryContent(site, typeId, page): Promise<SpiderCategoryResult> {
    const data = parseMaybeJson(
      await callCompanion(
        site,
        'categoryContent',
        { tid: String(typeId), pg: String(page), filter: true, extend: '{}' },
        { timeoutMs: 60_000 }
      )
    )
    const obj = data && typeof data === 'object' ? data : {}
    const pageNum = Number(obj.page) || page
    const pageCount = Number(obj.pagecount) || (Array.isArray(obj.list) && obj.list.length ? page + 1 : page)
    return {
      page: pageNum,
      pageCount: Math.max(pageCount, pageNum),
      list: toVodList(obj.list, site)
    }
  },

  async searchContent(site, wd, limit): Promise<Vod[]> {
    const data = parseMaybeJson(
      await callCompanion(site, 'searchContent', { wd, quick: false, pg: '1' }, { timeoutMs: 60_000 })
    )
    const list = Array.isArray(data) ? data : data?.list
    return toVodList(list, site).slice(0, limit)
  },

  async detailContent(site, vodId): Promise<VodDetail> {
    const data = parseMaybeJson(
      await callCompanion(site, 'detailContent', { id: vodId }, { timeoutMs: 90_000 })
    )
    const raw: Record<string, any> | undefined = Array.isArray(data?.list)
      ? data.list[0]
      : data && typeof data === 'object'
        ? data
        : undefined
    if (!raw) throw new Error('虫包站点没有返回该影片的详情')
    const base = tvboxItemToVod(raw, site)
    const rawLines = parseTvboxLines(
      s(raw.vod_play_from),
      s(raw.vod_play_url),
      s(raw.vod_play_note)
    )
    const { lines, notices } = await convertShareLines(rawLines)
    return {
      ...base,
      vod_id: base.vod_id || vodId,
      vod_content: stripHtml(s(raw.vod_content ?? raw.vod_blurb ?? raw.des)),
      lines,
      netdiskNotices: notices.length ? notices : undefined
    }
  },

  async playerContent(site, playUrl, flag): Promise<NetdiskPlayResolved> {
    if (playUrl.startsWith('netdisk://')) return resolveNetdiskPlay(playUrl)
    const data = parseMaybeJson(
      await callCompanion(
        site,
        'playerContent',
        { flag: flag ?? '', id: playUrl, flags: flag ? [flag] : [] },
        { timeoutMs: 120_000 }
      )
    )
    const obj = data && typeof data === 'object' ? data : {}
    let url = s(obj.url)
    if (!url) {
      const text = typeof data === 'string' ? data : ''
      if (/^https?:\/\//i.test(text)) url = text
    }
    if (!url) throw new Error('虫包站点没有返回可播放地址（可能需要先登录网盘或该资源已失效）')

    // 虫包直接把网盘分享链接丢回来：交给网盘模块转存后播放
    if (!looksDirect(url)) {
      const refs = matchShareUrls([url])
      if (refs.length) {
        const converted = await resolveSharesToLines([{ ...refs[0], name: flag || site.name }])
        const first = converted.lines[0]?.episodes[0]
        if (!first) {
          const notice = converted.notices[0]
          throw new Error(notice?.message || '网盘分享解析失败，请先登录对应网盘账号')
        }
        return resolveNetdiskPlay(first.url)
      }
    }

    const headers = parseHeaderValue(obj.header)
    const format = guessFormat(url, s(obj.format))
    const fileName = s(obj.fileName) || `video.${format}`
    return {
      url,
      headers,
      fileName,
      format,
      provider: 'csp',
      label: '虫包'
    }
  }
}

/** 播放地址整理：优先取能直接播放的地址，并去掉内部代理包装 */
export function normalizeJarPlayUrl(url: string): string {
  const picked = firstPlayable(url) || url
  return unwrapLocalProxy(picked)
}
