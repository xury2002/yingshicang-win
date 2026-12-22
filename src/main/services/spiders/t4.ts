import type { Site, SiteClass, Vod, VodDetail } from '@shared/types'
import { parseLines } from '../detail'
import { fetchJson } from '../http'
import { resolveNetdiskPlay, resolveSharesToLines, sharesFromPlayUrls } from '../netdisk/manager'
import type { NetdiskPlayResolved } from '../netdisk/types'
import { cmsItemToVod } from '../search'
import { getSettings } from '../settings'
import type { SpiderAdapter, SpiderCategoryResult, SpiderHomeResult } from '../spider'
import { firstPlayable, unwrapLocalProxy } from './playUrl'

function buildT4Url(site: Site, params: Record<string, string | number | undefined>): string {
  const u = new URL(site.api)
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== '') u.searchParams.set(k, String(v))
  }
  if (site.ext && !u.searchParams.has('ext')) u.searchParams.set('ext', site.ext)
  return u.toString()
}

export const t4SpiderAdapter: SpiderAdapter = {
  id: '__t4__',

  async homeContent(site): Promise<SpiderHomeResult> {
    const timeout = site.timeout ?? (await getSettings()).timeout
    const data = await fetchJson<Record<string, any>>(buildT4Url(site, { ac: 'list' }), {
      header: site.header,
      timeout
    })
    const classes: SiteClass[] = Array.isArray(data.class)
      ? data.class.map((c: any) => ({
          id: String(c.type_id ?? c.id ?? ''),
          name: String(c.type_name ?? c.name ?? ''),
          pid: String(c.type_pid ?? '0')
        }))
      : []
    const list: Vod[] = Array.isArray(data.list) ? data.list.map((x: any) => cmsItemToVod(x, site)) : []
    return { classes, list }
  },

  async categoryContent(site, typeId, page): Promise<SpiderCategoryResult> {
    const timeout = site.timeout ?? (await getSettings()).timeout
    const data = await fetchJson<Record<string, any>>(
      buildT4Url(site, { ac: 'detail', t: typeId, pg: page }),
      { header: site.header, timeout }
    )
    const list = Array.isArray(data.list) ? data.list.map((x: any) => cmsItemToVod(x, site)) : []
    const pageCount = Number(data.pagecount) || (list.length ? page + 1 : page)
    return { page, pageCount, list }
  },

  async searchContent(site, wd, limit): Promise<Vod[]> {
    const timeout = site.timeout ?? (await getSettings()).timeout
    const data = await fetchJson<Record<string, any>>(
      buildT4Url(site, { wd, pg: 1 }),
      { header: site.header, timeout }
    )
    const list = Array.isArray(data.list) ? data.list.map((x: any) => cmsItemToVod(x, site)) : []
    return list.slice(0, limit)
  },

  async detailContent(site, vodId): Promise<VodDetail> {
    const timeout = site.timeout ?? (await getSettings()).timeout
    const data = await fetchJson<Record<string, any>>(
      buildT4Url(site, { ac: 'detail', ids: vodId }),
      { header: site.header, timeout }
    )
    const raw = Array.isArray(data.list) ? data.list[0] : data
    if (!raw) throw new Error('T4 详情接口未返回影片信息')
    const base = cmsItemToVod(raw, site)
    const rawFrom = String(raw.vod_play_from ?? '')
    const rawUrl = String(raw.vod_play_url ?? '')

    // 若 T4 直接返回了网盘分享链接，按 vod_play_from 对位交由 netdisk 解析为目录剧集。
    const shares = sharesFromPlayUrls(rawFrom, rawUrl)
    if (shares.length) {
      const { lines, notices } = await resolveSharesToLines(shares)
      return {
        ...base,
        vod_content: String(raw.vod_content ?? ''),
        lines,
        netdiskNotices: notices.length ? notices : undefined
      }
    }

    return {
      ...base,
      vod_content: String(raw.vod_content ?? ''),
      lines: parseLines(rawFrom, rawUrl, String(raw.vod_play_note ?? ''))
    }
  },

  async playerContent(site, playUrl, flag): Promise<NetdiskPlayResolved> {
    if (playUrl.startsWith('netdisk://')) {
      return resolveNetdiskPlay(playUrl)
    }
    const timeout = site.timeout ?? (await getSettings()).timeout
    const data = await fetchJson<Record<string, any>>(
      buildT4Url(site, { play: playUrl, flag }),
      { header: site.header, timeout }
    )
    const picked = firstPlayable(data.url) || String(data.url ?? playUrl)
    const url = unwrapLocalProxy(picked)
    return {
      url,
      headers: (data.header && typeof data.header === 'object' ? data.header : {}) as Record<
        string,
        string
      >,
      fileName: 't4-stream.mp4',
      format: url.includes('.m3u8') ? 'm3u8' : 'mp4',
      provider: 'quark'
    }
  }
}
