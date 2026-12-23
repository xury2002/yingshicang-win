import * as cheerio from 'cheerio'
import type { Site, SiteClass, Vod, VodDetail } from '@shared/types'
import { absolutize } from '../htmlRules'
import { resolveNetdiskPlay, resolveSharesToLines } from '../netdisk/manager'
import type { NetdiskPlayResolved } from '../netdisk/types'
import { pickShares } from './shareExtract'
import type { SpiderAdapter, SpiderCategoryResult, SpiderHomeResult } from '../spider'

interface WoggExtConfig {
  selectors?: Record<string, string>
  paths?: {
    category?: string
    search?: string
  }
}

function parseExt(site: Site): WoggExtConfig {
  if (!site.ext) return {}
  try {
    const parsed = JSON.parse(site.ext)
    return parsed && typeof parsed === 'object' ? (parsed as WoggExtConfig) : {}
  } catch {
    return {}
  }
}

export function cleanText(s: string): string {
  return (s ?? '').replace(/\s+/g, ' ').trim()
}

export function pickAttr($node: cheerio.Cheerio<any>, attrs: string[]): string {
  for (const a of attrs) {
    const v = $node.attr(a)?.trim()
    if (v && !v.startsWith('data:image/gif')) return v
  }
  return ''
}

export function parseVodCards($: cheerio.CheerioAPI, baseUrl: string, site: Site): Vod[] {
  const out: Vod[] = []
  const seen = new Set<string>()
  const selectors = [
    '.module-search-item',
    '.module-items .module-item',
    '.module-card-items .module-card-item',
    '.vodlist .vodlist_item',
    '.search-list .search-item'
  ]

  for (const sel of selectors) {
    const nodes = $(sel)
    if (!nodes.length) continue
    nodes.each((_i, el) => {
      const node = $(el)
      // 优先精确匹配详情页链接（不能与通用 a 写在同一选择器里，否则 Cheerio 按文档顺序会先命中前面的 /vod/play/ 播放链接）
      const detailAnchor = node.find('a[href*="/voddetail/"], a[href*="/detail/"]').first()
      const anchor = detailAnchor.length ? detailAnchor : node.find('a').first()
      const href = anchor.attr('href')?.trim() || node.attr('href')?.trim() || ''
      const title =
        cleanText(
          node
            .find(
              '.module-poster-item-title, .module-card-item-title, .video-info-header h3, .vodlist_title, h3, h4'
            )
            .first()
            .text()
        ) ||
        cleanText(anchor.attr('title') ?? '') ||
        cleanText(anchor.text())
      if (!href || !title) return
      const vodId = absolutize(href, baseUrl)
      if (seen.has(vodId)) return
      seen.add(vodId)
      const img = node.find('img').first()
      const pic = absolutize(pickAttr(img, ['data-original', 'data-src', 'src']), baseUrl)
      const remarks = cleanText(
        node.find('.module-item-note, .module-item-caption, .video-serial, .pic-text, .remarks').first().text()
      )
      const auxTags = node
        .find('.video-info-aux a, .module-info-tag-link a')
        .map((_i, tag) => cleanText($(tag).text()))
        .get()
        .filter(Boolean)
      const yearIndex = auxTags.findIndex((tag) => /^(19|20)\d{2}$/.test(tag))
      const vodYear = yearIndex >= 0 ? auxTags[yearIndex] : ''
      const vodArea = yearIndex >= 0 ? (auxTags[yearIndex + 1] ?? '') : ''
      const typeName = auxTags
        .filter((_tag, index) => index !== yearIndex && (yearIndex < 0 || index !== yearIndex + 1))
        .slice(0, 3)
        .join(' / ')
      const scoreText = cleanText(
        node.find('.module-item-score, .video-score, .score, [class*="score"]').first().text()
      )
      const score = /\d+(?:\.\d+)?/.exec(scoreText)?.[0] ?? ''
      out.push({
        vod_id: vodId,
        vod_name: title,
        vod_pic: pic,
        vod_remarks: remarks,
        vod_year: vodYear,
        vod_area: vodArea,
        vod_actor: '',
        vod_director: '',
        type_name: typeName,
        vod_score: score,
        siteKey: site.key,
        siteName: site.name,
        sourceId: site.sourceId
      })
    })
    if (out.length) break
  }
  return out
}

export function parseClasses($: cheerio.CheerioAPI): SiteClass[] {
  const classes: SiteClass[] = []
  const seen = new Set<string>()
  $(
    'a[href*="/vodtype/"], a[href*="/vodshow/"], a[href*="/vod/show/"], a[href*="/vod/type/"], nav a, .nav-menu-item a'
  ).each((_i, el) => {
    const a = $(el)
    const href = a.attr('href') ?? ''
    const m = /\/vod(?:type|show)\/(\d+)|\/vod\/(?:show|type)\/id\/(\d+)/i.exec(href)
    if (!m) return
    const id = m[1] ?? m[2]
    const name = cleanText(a.text())
    if (!id || !name || name.length > 16 || seen.has(id)) return
    seen.add(id)
    classes.push({ id, name, pid: '0' })
  })
  return classes
}

export function parseDetailMeta($: cheerio.CheerioAPI): {
  vod_remarks: string
  vod_year: string
  vod_area: string
  vod_actor: string
  vod_director: string
  type_name: string
  vod_score: string
  vod_content: string
} {
  let vod_remarks = cleanText($('.module-info-tag-link').first().text())
  let vod_year = ''
  let vod_area = ''
  let vod_actor = ''
  let vod_director = ''
  let type_name = ''
  let vod_score = ''
  let vod_content = cleanText(
    $('.module-info-introduction-content, .vod_content, .detail-content').first().text()
  )

  const auxTags = $('.video-info-aux a, .module-info-tag-link a')
    .map((_i, el) => cleanText($(el).text()))
    .get()
    .filter(Boolean)
  if (auxTags.length) {
    const yearIdx = auxTags.findIndex((t) => /^(19|20)\d{2}$/.test(t))
    if (yearIdx >= 0) {
      vod_year = auxTags[yearIdx]
      if (auxTags[yearIdx + 1]) vod_area = auxTags[yearIdx + 1]
    }
    const types = auxTags.filter((t, i) => i !== yearIdx && (yearIdx < 0 || i !== yearIdx + 1))
    if (types.length) type_name = types.slice(0, 3).join(' / ')
  }

  $('.video-info-items, .module-info-item').each((_i, el) => {
    const row = $(el)
    const label = cleanText(
      row.find('.video-info-itemtitle, .module-info-item-title').first().text()
    )
    if (!label) return
    const valNode = row.find('.video-info-item, .module-info-item-content').first()
    if (!valNode.length) return

    const joinLinks = (): string => {
      const links = valNode
        .find('a')
        .map((_j, a) => cleanText($(a).text()))
        .get()
        .filter(Boolean)
      return links.length ? links.join(' / ') : cleanText(valNode.text()).replace(/^\/+|\/+$/g, '').trim()
    }

    if (label.includes('导演')) {
      vod_director = joinLinks()
    } else if (label.includes('主演') || label.includes('演员')) {
      vod_actor = joinLinks()
    } else if (label.includes('年代') || label.includes('年份') || label.includes('上映')) {
      vod_year = joinLinks() || vod_year
    } else if (label.includes('地区')) {
      vod_area = joinLinks() || vod_area
    } else if (label.includes('备注') || label.includes('更新') || label.includes('状态')) {
      vod_remarks = cleanText(valNode.text()) || vod_remarks
    } else if (label.includes('豆瓣') || label.includes('评分')) {
      const m = /\d+(?:\.\d+)?/.exec(valNode.text())
      if (m) vod_score = m[0]
    } else if (label.includes('剧情') || label.includes('简介')) {
      const fullNode = valNode.find('.sqjj_a').first()
      const clone = (fullNode.length ? fullNode : valNode).clone()
      clone.find('.zk_jj, .sq_jj, a, script, style').remove()
      const txt = cleanText(clone.text()).replace(/\[(?:展开全部|收起部分)\]/g, '').trim()
      if (txt) vod_content = txt
    }
  })

  return {
    vod_remarks,
    vod_year,
    vod_area,
    vod_actor,
    vod_director,
    type_name,
    vod_score,
    vod_content
  }
}

export const woggSpider: SpiderAdapter = {
  id: 'wogg',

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
    const tpl = ext.paths?.category || '/index.php/vodshow/{tid}--------{pg}---.html'
    const path = tpl.replace(/\{tid\}/g, encodeURIComponent(typeId)).replace(/\{pg\}/g, String(page))
    const { html, baseUrl } = await ctx.fetchHtml(site, path)
    const $ = cheerio.load(html)
    const list = parseVodCards($, baseUrl, site)
    let pageCount = list.length ? page + 1 : page
    $('#page a, .page a, .pagination a').each((_i, el) => {
      const href = $(el).attr('href') ?? ''
      const m = /---(\d+)---\.html|page[=/](\d+)/i.exec(href)
      const n = Number(m?.[1] ?? m?.[2] ?? 0)
      if (n > pageCount) pageCount = n
    })
    return { page, pageCount, list }
  },

  async searchContent(site, wd, limit, ctx): Promise<Vod[]> {
    const ext = parseExt(site)
    const candidates = ext.paths?.search
      ? [ext.paths.search]
      : [
          '/index.php/vodsearch/-------------.html?wd={wd}',
          '/vodsearch/-------------.html?wd={wd}'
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
    const target = /^https?:\/\//i.test(vodId) ? vodId : `/index.php/voddetail/${vodId}.html`
    const { html, baseUrl } = await ctx.fetchHtml(site, target)
    const $ = cheerio.load(html)

    const name =
      cleanText($('.module-info-heading h1, h1.page-title, h1').first().text()) ||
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
    return resolveNetdiskPlay(playUrl)
  }
}
