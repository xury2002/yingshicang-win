import * as cheerio from 'cheerio'
import type { Site, Vod, VodDetail } from '@shared/types'
import { absolutize } from '../htmlRules'
import { resolveNetdiskPlay, resolveSharesToLines } from '../netdisk/manager'
import type { NetdiskPlayResolved } from '../netdisk/types'
import type { SpiderAdapter, SpiderCategoryResult, SpiderHomeResult } from '../spider'
import { firstPlayable, unwrapLocalProxy } from './playUrl'
import { pickShares } from './shareExtract'
import { cleanText, parseClasses, parseDetailMeta, parseVodCards, pickAttr } from './wogg'

interface FishExtConfig {
  paths?: {
    category?: string
    search?: string
  }
}

function parseExt(site: Site): FishExtConfig {
  if (!site.ext) return {}
  try {
    const parsed = JSON.parse(site.ext)
    return parsed && typeof parsed === 'object' ? (parsed as FishExtConfig) : {}
  } catch {
    return {}
  }
}

/**
 * FishCloud 通用模板：
 * 按 ext.site 多备用域名通吃木偶 4K、蜡笔、至臻、多多、二小等同源架构 4K 网盘站。
 */
export const fishcloudSpider: SpiderAdapter = {
  id: 'fishcloud',

  async homeContent(site, ctx): Promise<SpiderHomeResult> {
    const { html, baseUrl } = await ctx.fetchHtml(site, '/')
    const $ = cheerio.load(html)
    return {
      classes: parseClasses($),
      list: parseVodCards($, baseUrl, site)
    }
  },

  async categoryContent(site, typeId, page, ctx): Promise<SpiderCategoryResult> {
    const ext = parseExt(site)
    const candidates = ext.paths?.category
      ? [ext.paths.category]
      : [
          '/index.php/vod/show/id/{tid}/page/{pg}.html',
          '/index.php/vodshow/{tid}--------{pg}---.html'
        ]

    let lastErr: Error | null = null
    for (const tpl of candidates) {
      const path = tpl.replace(/\{tid\}/g, encodeURIComponent(typeId)).replace(/\{pg\}/g, String(page))
      try {
        const { html, baseUrl } = await ctx.fetchHtml(site, path)
        const $ = cheerio.load(html)
        const list = parseVodCards($, baseUrl, site)
        let pageCount = list.length ? page + 1 : page
        $('#page a, .page a, .pagination a').each((_i, el) => {
          const href = $(el).attr('href') ?? ''
          const m = /page[=/](\d+)|---(\d+)---\.html/i.exec(href)
          const n = Number(m?.[1] ?? m?.[2] ?? 0)
          if (n > pageCount) pageCount = n
        })
        return { page, pageCount, list }
      } catch (err) {
        lastErr = err as Error
      }
    }
    throw lastErr ?? new Error('分类页加载失败')
  },

  async searchContent(site, wd, limit, ctx): Promise<Vod[]> {
    const ext = parseExt(site)
    const candidates = ext.paths?.search
      ? [ext.paths.search]
      : [
          '/index.php/vod/search/wd/{wd}.html',
          '/index.php/vodsearch/-------------.html?wd={wd}'
        ]

    let lastErr: Error | null = null
    for (const tpl of candidates) {
      const path = tpl.replace(/\{(wd|kw|keyword)\}/gi, encodeURIComponent(wd))
      try {
        const { html, baseUrl } = await ctx.fetchHtml(site, path)
        const $ = cheerio.load(html)
        const list = parseVodCards($, baseUrl, site)
        if (list.length || candidates.length === 1) return list.slice(0, limit)
      } catch (err) {
        lastErr = err as Error
      }
    }
    if (lastErr) throw lastErr
    return []
  },

  async detailContent(site, vodId, ctx): Promise<VodDetail> {
    const target = /^https?:\/\//i.test(vodId) ? vodId : `/index.php/vod/detail/id/${vodId}.html`
    const { html, baseUrl } = await ctx.fetchHtml(site, target)
    const $ = cheerio.load(html)

    const name =
      cleanText($('.module-info-heading h1, h1.page-title, .detail-title, h1').first().text()) ||
      cleanText($('title').text().split('-')[0] ?? '') ||
      vodId
    const pic = absolutize(
      pickAttr($('.module-info-poster img, .poster img, .module-item-pic img').first(), [
        'data-original',
        'data-src',
        'src'
      ]),
      baseUrl
    )
    const meta = parseDetailMeta($)

    const shares = await pickShares($, html, baseUrl, vodId, site.timeout)
    const { lines, notices } = await resolveSharesToLines(shares)

    return {
      vod_id: vodId,
      vod_name: name,
      vod_pic: pic,
      ...meta,
      siteKey: site.key,
      siteName: site.name,
      sourceId: site.sourceId,
      lines,
      netdiskNotices: notices.length ? notices : undefined
    }
  },

  async playerContent(_site, playUrl): Promise<NetdiskPlayResolved> {
    const resolved = await resolveNetdiskPlay(playUrl)
    const picked = firstPlayable(resolved.url) || resolved.url
    return { ...resolved, url: unwrapLocalProxy(picked) }
  }
}
