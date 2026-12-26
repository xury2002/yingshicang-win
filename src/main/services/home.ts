import type { HomeSection, Site } from '@shared/types'
import { asArray, buildCmsBrowseUrl, buildCmsUrl, isCmsOk, parseCmsResponse } from './cms'
import { fetchText } from './http'
import { cmsItemToVod } from './search'
import { getSettings } from './settings'
import { getSites, resolveHeader } from './sites'
import { isSpiderSite, spiderCategory, spiderHome } from './spider'

/** 每个内容位最多放多少条。首页是横向滑动的，太多没必要，也省流量 */
const LIMIT = 24
/** 首页内容位缓存多久。首页是每次启动都看的第一个页面，不缓存等于每次启动都打一遍所有源 */
const TTL = 10 * 60 * 1000
/**
 * 失败的那几条只缓存 1 分钟。
 *
 * 「fetch failed」很多时候是一次网络的抖动（实测素博第一次拉就失败、紧接着重试就好了），
 * 按 10 分钟缓存下来会让用户盯着一条错误的横条看很久。
 */
const ERROR_TTL = 60 * 1000

interface Plan {
  key: string
  title: string
  origin: 'config' | 'default'
  site: Site
  typeId?: string
}

/** 支持首页内容位的站点类型：苹果CMS 与 原生蜘蛛/JS/T4 */
function isHomeSupported(site: Site): boolean {
  const hasEndpoint = isSpiderSite(site) ? Boolean(site.sites?.length || site.api) : Boolean(site.api)
  return (site.type === 3 || site.type === 4 || site.type === 'xml_cms' || isSpiderSite(site)) && site.enabled && !site.unsupported && hasEndpoint
}

async function buildPlan(): Promise<{ plans: Plan[]; missing: HomeSection[] }> {
  const settings = await getSettings()
  const selectedKey = Array.isArray(settings.homeSites) ? (settings.homeSites[0] ?? '').trim() : ''
  if (!selectedKey) return { plans: [], missing: [] }

  const sites = (await getSites()).filter((s) => s.enabled)
  const site = sites.find((s) => s.key === selectedKey)
  if (!site || !isHomeSupported(site)) return { plans: [], missing: [] }

  return {
    plans: [
      {
        key: `${site.key}::latest`,
        title: `${site.name} · 推荐更新`,
        origin: 'config',
        site
      }
    ],
    missing: []
  }
}

async function loadSection(plan: Plan): Promise<HomeSection> {
  const base = {
    key: plan.key,
    title: plan.title,
    origin: plan.origin,
    siteKey: plan.site.key,
    siteName: plan.site.name
  }
  try {
    if (isSpiderSite(plan.site)) {
      const homeRes = plan.typeId ? null : await spiderHome(plan.site)
      let items = plan.typeId
        ? (await spiderCategory(plan.site, plan.typeId, 1)).list
        : homeRes!.list
      // 不少 XPath 虫包的 homeContent 只返回分类、列表为空，此时退回第一个分类取内容
      if (!items.length && !plan.typeId && homeRes?.classes.length) {
        const first = homeRes.classes.find((c) => c.id)
        if (first) items = (await spiderCategory(plan.site, first.id, 1)).list
      }
      items = items.slice(0, LIMIT)
      if (!items.length) return { ...base, items: [], error: '这一个内容位没有返回数据' }
      return { ...base, items }
    }

    // ac=detail 会连 vod_play_url 一起带回来，点进详情就不用再请求一次
    const ac = plan.site.type === 'xml_cms' ? 'videolist' : 'detail'
    const url = plan.typeId
      ? buildCmsBrowseUrl(plan.site, ac, [plan.typeId], 1)
      : buildCmsUrl(plan.site, { ac, pg: 1 })
    const text = await fetchText(url, { header: await resolveHeader(plan.site, url) })
    const payload = parseCmsResponse(text)
    if (!isCmsOk(payload)) {
      const msg = String((payload as Record<string, unknown>)?.msg ?? '') || 'code 非成功'
      return { ...base, items: [], error: `接口返回异常：${msg}` }
    }
    const items = asArray<Record<string, unknown>>((payload as Record<string, unknown>)?.list)
      .slice(0, LIMIT)
      .map((item) => cmsItemToVod(item, plan.site))
    if (!items.length) return { ...base, items: [], error: '这一个内容位没有返回数据' }
    return { ...base, items }
  } catch (err) {
    return { ...base, items: [], error: (err as Error).message }
  }
}

let cache: { sig: string; at: number; sections: HomeSection[] } | null = null

/**
 * 首页内容位。配置里有 `home.sections` 就按配置来，没有就每个可用源给一条「最近更新」。
 *
 * 拉取是**失败不抛**的：某个源挂了只让那一条内容位自己显示错误，
 * 不能让整个首页白屏。
 */
export async function listHomeSections(force = false): Promise<HomeSection[]> {
  const { plans, missing } = await buildPlan()
  if (!plans.length) {
    cache = null
    return []
  }
  const sig = plans.map((p) => p.key).join('|')

  if (!force && cache && cache.sig === sig) {
    const age = Date.now() - cache.at
    // 上一次有拉失败的内容位时只用短 TTL，让抖动过的源很快有机会翻身
    const limit = cache.sections.some((s) => s.error) ? ERROR_TTL : TTL
    if (age < limit) return [...cache.sections, ...missing]
  }

  const settings = await getSettings()
  const concurrency = Math.max(1, Math.min(32, settings.concurrency ?? 8))
  const sections: HomeSection[] = new Array(plans.length)
  let cursor = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = cursor++
      if (index >= plans.length) return
      sections[index] = await loadSection(plans[index])
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, plans.length) }, () => worker()))

  const filled = sections.filter(Boolean)
  cache = { sig, at: Date.now(), sections: filled }
  return [...filled, ...missing]
}

/** 站点列表变了（换源、启用开关）就得让缓存失效 */
export function clearHomeCache(): void {
  cache = null
}
