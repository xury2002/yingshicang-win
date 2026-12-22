import type { CheerioAPI } from 'cheerio'
import { fetchJson } from '../http'
import { matchShareUrls, sharesFromPlayUrls } from '../netdisk/manager'
import type { ShareRef } from '../netdisk/types'
import { getSettings } from '../settings'

const SHARE_URL_RE =
  /https?:\/\/(?:(?:pan\.quark\.cn|drive\.uc\.cn|(?:www\.)?(?:alipan|aliyundrive)\.com|cloud\.189\.cn|(?:115|115cdn)\.com)\/(?:s|t)\/[a-zA-Z0-9_-]+|pan\.baidu\.com\/(?:s\/[a-zA-Z0-9_-]+|share\/init\?[^\s"'<>)]*))(?:\?[^\s"'<>)]*)?/gi

const PWD_RE = /(?:提取码|访问码|密码|码)\s*[:：]?\s*([a-zA-Z0-9]{4})/i

function appendPasscode(url: string, contextText: string): string {
  if (!contextText || /[?&]pwd=/i.test(url)) return url
  const m = PWD_RE.exec(contextText)
  if (!m) return url
  const sep = url.includes('?') ? '&' : '?'
  return `${url}${sep}pwd=${m[1]}`
}

/** 从详情页 DOM 与原始 HTML 中提取去重后的网盘分享链接及提取码 */
export function extractShareLinks($: CheerioAPI, rawHtml: string): ShareRef[] {
  const candidates: string[] = []

  $('a[href], [data-url], [data-clipboard-text]').each((_i, el) => {
    const node = $(el)
    const raw =
      node.attr('href') || node.attr('data-url') || node.attr('data-clipboard-text') || ''
    if (!SHARE_URL_RE.test(raw)) {
      SHARE_URL_RE.lastIndex = 0
      return
    }
    SHARE_URL_RE.lastIndex = 0
    const nearby = `${node.text()} ${node.parent().text()} ${node.closest('li,div,tr,p').text()}`
    candidates.push(appendPasscode(raw.trim(), nearby))
  })

  // 兜底扫全页纯文本/脚本中的网盘链接
  for (const m of rawHtml.matchAll(SHARE_URL_RE)) {
    const idx = m.index ?? 0
    const slice = rawHtml.slice(Math.max(0, idx - 40), idx + m[0].length + 60).replace(/<[^>]+>/g, ' ')
    candidates.push(appendPasscode(m[0], slice))
  }

  return matchShareUrls(candidates)
}

const API_NEG_CACHE_TTL_MS = 10 * 60 * 1000
const apiNegCache = new Map<string, number>()

function extractNumericVodId(vodId: string): string {
  const s = String(vodId ?? '').trim()
  const m = /(\d+)(?:\.html)?$/i.exec(s) ?? /(\d+)/.exec(s)
  return m?.[1] ?? ''
}

/**
 * 综合页面提取与苹果CMS详情接口（vod_play_from/vod_play_url）提取网盘分享：
 * 以接口带线路名的结果为基底，再合并页面独有分享；接口关闭/失败时做 10 分钟负缓存。
 */
export async function pickShares(
  $: CheerioAPI,
  rawHtml: string,
  baseUrl: string,
  vodId: string,
  timeout?: number
): Promise<ShareRef[]> {
  const pageShares = extractShareLinks($, rawHtml)
  const numId = extractNumericVodId(vodId)
  let origin = ''
  try {
    origin = new URL(baseUrl).origin
  } catch {
    return pageShares
  }
  if (!origin || !numId) return pageShares

  const negUntil = apiNegCache.get(origin)
  if (negUntil && Date.now() < negUntil) {
    return pageShares
  }

  try {
    const reqTimeout = Math.min(timeout ?? (await getSettings()).timeout, 8000)
    const apiUrl = `${origin}/api.php/provide/vod/?ac=detail&ids=${encodeURIComponent(numId)}`
    const data = await fetchJson<Record<string, any>>(apiUrl, { timeout: reqTimeout })
    const item = Array.isArray(data?.list) ? data.list[0] : undefined
    if (!item) {
      apiNegCache.set(origin, Date.now() + API_NEG_CACHE_TTL_MS)
      return pageShares
    }
    const apiShares = sharesFromPlayUrls(
      String(item.vod_play_from ?? ''),
      String(item.vod_play_url ?? '')
    )
    if (!apiShares.length) {
      apiNegCache.set(origin, Date.now() + API_NEG_CACHE_TTL_MS)
      return pageShares
    }

    const merged: ShareRef[] = [...apiShares]
    const seen = new Set(apiShares.map((s) => `${s.provider}:${s.shareId}`))
    for (const ps of pageShares) {
      const key = `${ps.provider}:${ps.shareId}`
      if (seen.has(key)) continue
      seen.add(key)
      merged.push(ps)
    }
    return merged
  } catch {
    apiNegCache.set(origin, Date.now() + API_NEG_CACHE_TTL_MS)
    return pageShares
  }
}
