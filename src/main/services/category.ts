import type { CategoryBucket, CategoryPage, CategorySub, Site, SiteClass, SiteSearchResult, Vod } from '@shared/types'
import { buildCmsBrowseUrl, buildCmsUrl, asArray, isCmsOk, parseCmsResponse } from './cms'
import { fetchText } from './http'
import { cmsItemToVod } from './search'
import { getSettings } from './settings'
import { getSites, resolveHeader } from './sites'
import { isSpiderSite, spiderCategory, spiderHome } from './spider'

/**
 * 分类浏览。
 *
 * 按当前选中的首页数据源原始分类树生成「顶级大类 → 子分类」目录；
 * 苹果 CMS 的父分类 id 往往查不出内容，需通过 leafIds() 展开到叶子 id 查询。
 */

/** 「作品类型」之外的分类，过滤掉不展示 */
const SKIP = /(解说|演员|明星|资讯|新闻|预告|花絮|伦理|福利|写真|片花|榜单)/

interface ClassCacheEntry {
  at: number
  classes: SiteClass[]
}

/** 分类树半天不会变，缓存 10 分钟，免得每次进目录页都打一轮请求 */
const CLASS_TTL = 10 * 60 * 1000
const classCache = new Map<string, ClassCacheEntry>()
const inflight = new Map<string, Promise<SiteClass[]>>()
/** 换一次配置源就 +1，用来认出「还在飞的那次请求」属于上一套源 */
let categoryGeneration = 0

/**
 * 配置源一变就把分类树缓存清掉。
 * 缓存按站点 key 存，换一整套订阅后 key 不同本来也会自然失效，
 * 但「原地改掉某个源的地址」时 key 可能没变，而它的分类树已经换了，
 * 所以由 index.ts 在增删改/同步配置源时主动作废。
 */
export function clearCategoryCache(): void {
  classCache.clear()
  inflight.clear()
  // inflight.clear() 只是让后来者重新发请求，**已经在飞的那次**跑完照样会
  // 把结果写进 classCache —— 于是上一套源的分类树又盖回来了。用代次号挡住。
  categoryGeneration++
}

function str(value: unknown): string {
  return value === undefined || value === null ? '' : String(value).trim()
}

/** 把 `class` 数组归一化成 {id,name,pid}，缺字段的条目直接丢掉 */
export function normalizeClasses(raw: unknown): SiteClass[] {
  return asArray<Record<string, unknown>>(raw)
    .map((item) => ({
      id: str(item.type_id ?? item.id ?? item.tid),
      name: str(item.type_name ?? item.name ?? item.title),
      pid: str(item.type_pid ?? item.pid ?? '0') || '0'
    }))
    .filter((c) => c.id && c.name)
}

/**
 * 收集某个分类子树下的**叶子** id。
 * 有子分类就往下一路展开（父分类 id 查不出东西），没有子分类就用自己。
 */
export function leafIds(classes: SiteClass[], rootId: string): string[] {
  const children = classes.filter((c) => c.pid === rootId)
  if (!children.length) return [rootId]
  return children.flatMap((c) => leafIds(classes, c.id))
}

async function loadClasses(site: Site): Promise<SiteClass[]> {
  const cached = classCache.get(site.key)
  if (cached && Date.now() - cached.at < CLASS_TTL) return cached.classes

  const pending = inflight.get(site.key)
  if (pending) return pending

  const gen = categoryGeneration

  const task = (async (): Promise<SiteClass[]> => {
    try {
      let classes: SiteClass[]
      if (isSpiderSite(site)) {
        classes = (await spiderHome(site)).classes
      } else {
        const url = buildCmsUrl(site, { ac: 'list' })
        const text = await fetchText(url, { header: await resolveHeader(site, url) })
        const payload = parseCmsResponse(text)
        if (!isCmsOk(payload)) return []
        classes = normalizeClasses((payload as Record<string, unknown>).class)
      }
      // 期间换过配置源就别写回缓存了，否则上一套源的分类树会盖住新的
      if (gen === categoryGeneration) classCache.set(site.key, { at: Date.now(), classes })
      return classes
    } catch {
      // 分类拉不到不该让整个目录页崩掉，当作这个站点没有目录
      return []
    } finally {
      inflight.delete(site.key)
    }
  })()

  inflight.set(site.key, task)
  return task
}

/** 直接按当前选中首页来源的原始分类树生成「顶级大类 → 子分类」目录；未选来源时返回空 */
export async function listCategories(): Promise<CategoryBucket[]> {
  const settings = await getSettings()
  const selectedKey = Array.isArray(settings.homeSites) ? (settings.homeSites[0] ?? '').trim() : ''
  if (!selectedKey) return []

  const site = (await getSites()).find(
    (s) => s.key === selectedKey && s.enabled && !s.unsupported && (s.type === 3 || s.type === 4 || s.type === 'xml_cms' || isSpiderSite(s))
  )
  if (!site) return []

  const classes = await loadClasses(site)
  if (!classes.length) return []

  const byId = new Map(classes.map((c) => [c.id, c]))
  const childrenByPid = new Map<string, SiteClass[]>()
  for (const c of classes) {
    if (c.pid && c.pid !== '0' && byId.has(c.pid)) {
      const arr = childrenByPid.get(c.pid) ?? []
      arr.push(c)
      childrenByPid.set(c.pid, arr)
    }
  }

  // 保留站点原始顶级分类名称与顺序，仅过滤明显的非作品垃圾分类（解说/伦理/资讯等）
  const roots = classes.filter((c) => !c.pid || c.pid === '0' || !byId.has(c.pid))
  const buckets: CategoryBucket[] = []
  const seenNames = new Set<string>()

  for (const root of roots) {
    if (!root.name || SKIP.test(root.name) || seenNames.has(root.name)) continue
    seenNames.add(root.name)
    const directChildren = (childrenByPid.get(root.id) ?? []).filter((c) => c.name && !SKIP.test(c.name))
    if (directChildren.length) {
      const subs: CategorySub[] = directChildren
        .map((child) => ({
          name: child.name,
          sites: [{ siteKey: site.key, siteName: site.name, typeIds: leafIds(classes, child.id) }]
        }))
        .filter((s) => s.sites[0].typeIds.length > 0)
      if (subs.length) buckets.push({ name: root.name, subs })
    } else {
      buckets.push({
        name: root.name,
        subs: [{ name: root.name, sites: [{ siteKey: site.key, siteName: site.name, typeIds: [root.id] }] }]
      })
    }
  }
  return buckets
}

function fail(site: Site, message: string, ms = 0): SiteSearchResult {
  return { siteKey: site.key, siteName: site.name, ok: false, ms, message, list: [] }
}

interface SitePage {
  result: SiteSearchResult
  /** 站点自己报的总页数，拿不到时退回「这一页满不满」的猜测 */
  pageCount: number
}

async function browseSite(
  site: Site,
  typeIds: string[],
  page: number,
  limit: number
): Promise<SitePage> {
  const started = Date.now()
  try {
    if (isSpiderSite(site)) {
      const res = await spiderCategory(site, typeIds[0] ?? '1', page)
      const ms = Date.now() - started
      const list = res.list.slice(0, limit)
      if (!list.length) {
        return { result: fail(site, '这个分类下没有返回内容', ms), pageCount: res.pageCount }
      }
      return {
        result: {
          siteKey: site.key,
          siteName: site.name,
          ok: true,
          ms,
          message: `返回 ${list.length} 条`,
          list
        },
        pageCount: res.pageCount
      }
    }

    // ac=videolist 会把 vod_play_url 一起带回来，详情页就不用再请求一次（XML CMS 用 videolist）
    const url = buildCmsBrowseUrl(site, site.type === 'xml_cms' ? 'videolist' : 'detail', typeIds, page)
    const text = await fetchText(url, { header: await resolveHeader(site, url) })
    const ms = Date.now() - started
    const payload = parseCmsResponse(text)
    if (!isCmsOk(payload)) {
      const msg = str((payload as Record<string, unknown>)?.msg) || '接口返回异常'
      return { result: fail(site, `接口返回异常：${msg}`, ms), pageCount: 0 }
    }
    const body = payload as Record<string, unknown>
    const raw = asArray<Record<string, unknown>>(body.list)
    const list = raw.slice(0, limit).map((item) => cmsItemToVod(item, site))
    // 多数采集站每页固定 20 条，和我们要的 limit 不一定一致，
    // 所以页数优先读接口自己报的 pagecount，读不到才按「这一页满没满」猜
    const reported = Number(body.pagecount)
    const pageCount = Number.isFinite(reported) && reported > 0 ? reported : list.length ? page + 1 : page
    if (!list.length) return { result: fail(site, '这个分类下没有返回内容', ms), pageCount }
    return {
      result: {
        siteKey: site.key,
        siteName: site.name,
        ok: true,
        ms,
        message: `返回 ${list.length} 条`,
        list
      },
      pageCount
    }
  } catch (err) {
    return { result: fail(site, (err as Error).message, Date.now() - started), pageCount: 0 }
  }
}

/**
 * 把同一个站点上多个子分类的结果交替穿插成一条列表。
 * 直接首尾相接的话，第一屏会全是某个子分类的片子；交替取能让第一屏就有各种类型。
 * 顺带按 vod_id 去重（同一个片子在站点的多个分类下都可能出现）。
 */
function interleave(lists: Vod[][]): Vod[] {
  const out: Vod[] = []
  const seen = new Set<string>()
  const depth = Math.max(0, ...lists.map((l) => l.length))
  for (let i = 0; i < depth; i++) {
    for (const list of lists) {
      const vod = list[i]
      if (!vod || seen.has(vod.vod_id)) continue
      seen.add(vod.vod_id)
      out.push(vod)
    }
  }
  return out
}

/**
 * 打开某个大类（可选某个子分类）的一页。
 * `sub` 传空串表示「全部」，这时会把该大类下**每个**子分类都查一遍再合并。
 */
export async function browseCategory(bucket: string, sub = '', page = 1): Promise<CategoryPage> {
  const categories = await listCategories()
  const target = categories.find((c) => c.name === bucket)
  if (!target) throw new Error(`没有找到「${bucket}」这个分类`)

  const picked = sub ? target.subs.filter((s) => s.name === sub) : target.subs
  if (!picked.length) throw new Error(`「${bucket}」下没有「${sub}」这个子分类`)

  const limit = 30
  const all = await getSites()
  const byKey = new Map(all.map((s) => [s.key, s]))

  // 一个子分类一个请求。**不能把多个叶子 id 塞进同一次请求**：重复的 t 参数
  // 服务端只认最后一个（实测 t=6&t=7 的 total 等于 t=7，返回的也全是喜剧片），
  // 所以「全部」只能分开查、拿回结果以后自己合并。
  interface Job {
    siteKey: string
    siteName: string
    site: Site
    ids: string[]
  }
  const jobs: Job[] = []
  for (const s of picked) {
    for (const entry of s.sites) {
      const site = byKey.get(entry.siteKey)
      if (site) jobs.push({ siteKey: entry.siteKey, siteName: entry.siteName, site, ids: entry.typeIds })
    }
  }

  const settings = await getSettings()
  const concurrency = Math.max(1, Math.min(32, settings.concurrency ?? 8))
  const pages: SitePage[] = new Array(jobs.length)
  let cursor = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = cursor++
      if (index >= jobs.length) return
      const job = jobs[index]
      pages[index] = await browseSite(job.site, job.ids, page, limit)
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, () => worker()))

  // 按站点归拢，同一站点的多个子分类合并成一条结果（界面上一站一个 chip）
  const perSite = new Map<string, { siteName: string; results: SiteSearchResult[] }>()
  for (let i = 0; i < jobs.length; i++) {
    const slot = perSite.get(jobs[i].siteKey) ?? { siteName: jobs[i].siteName, results: [] }
    slot.results.push(pages[i].result)
    perSite.set(jobs[i].siteKey, slot)
  }

  const results: SiteSearchResult[] = []
  // 一个站点能翻多深，取决于它**最浅**的那个子分类——只有每个子分类都还有第 N 页，
  // 合并出来的第 N 页才是完整的
  const siteDepth: number[] = []
  for (const [siteKey, slot] of perSite) {
    const ok = slot.results.filter((r) => r.ok)
    const list = interleave(ok.map((r) => r.list)).slice(0, limit)
    if (!list.length) {
      results.push(
        slot.results.find((r) => !r.ok) ?? {
          siteKey,
          siteName: slot.siteName,
          ok: false,
          ms: 0,
          message: '这个分类下没有返回内容',
          list: []
        }
      )
      continue
    }
    const depths = jobs
      .map((job, i) => (job.siteKey === siteKey ? pages[i].pageCount : 0))
      .filter((n) => n > 0)
    if (depths.length) siteDepth.push(Math.min(...depths))
    results.push({
      siteKey,
      siteName: slot.siteName,
      ok: true,
      ms: Math.max(...slot.results.map((r) => r.ms)),
      message: `返回 ${list.length} 条`,
      list
    })
  }

  // 各站点能翻到的深度不一样，取最深的那个，界面上至少能一直翻到某一站到底
  const pageCount = Math.max(page, ...siteDepth)
  return { page, pageCount, bucket, sub, results }
}
