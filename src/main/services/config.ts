import { app } from 'electron'
import { existsSync, promises as fs } from 'node:fs'
import { join } from 'node:path'
import { domainToASCII } from 'node:url'
import type {
  ConfigSource,
  HeaderRule,
  HtmlRules,
  LiveSource,
  ParseItem,
  ParsedConfig,
  Site,
  SiteType
} from '@shared/types'
import { DEFAULT_UA, decodeResponse, parseLooseJson, request } from './http'

/**
 * 配置解析层：同时吃 TVBox 兼容方言与本项目简洁方言。
 * 设计原则是「只做覆盖不做新增语义」——扩展字段对安卓 TVBox 无副作用。
 */

const STRING_TYPE_MAP: Record<string, SiteType> = {
  cms: 3,
  maccms: 3,
  apple: 3,
  apples: 3,
  '苹果cms': 3,
  api: 4,
  json: 4,
  xml: 'xml_cms',
  xmlcms: 'xml_cms',
  html: 1,
  web: 1,
  rule: 1,
  rules: 1,
  page: 1,
  spider: 0,
  jar: 0,
  aggregate: 0,
  other: 2,
  netdisk_spider: 'netdisk_spider',
  netdisk: 'netdisk_spider',
  pan: 'netdisk_spider',
  js_spider: 'js_spider',
  js: 'js_spider',
  t4: 't4'
}

/** 内置 csp_* 蜘蛛名到原生模板名的映射（不区分大小写） */
const CSP_TEMPLATE_MAP: Record<string, string> = {
  csp_wogg: 'wogg',
  csp_wogg4k: 'wogg',
  csp_woggpan: 'wogg',
  csp_fishcloud: 'fishcloud',
  csp_muou: 'fishcloud',
  csp_mogg: 'fishcloud',
  csp_labi: 'fishcloud',
  csp_zhizhen: 'fishcloud',
  csp_duoduo: 'fishcloud',
  csp_erxiao: 'fishcloud',
  csp_huban: 'fishcloud',
  csp_huajuan: 'fishcloud',
  csp_shayang: 'fishcloud',
  csp_baling: 'fishcloud',
  csp_ouge: 'fishcloud',
  csp_xiaomi: 'fishcloud'
}

/** 稳定短哈希，用于在没有 key 时生成站点标识 */
function shortHash(input: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(36)
}

function normalizeHttpUrl(raw: string): string {
  const s = raw.trim().replace(/\/+$/, '')
  if (!s) return ''
  if (/^https?:\/\//i.test(s)) return s
  if (/^[\w.-]+\.[a-z]{2,}/i.test(s)) return `https://${s}`
  return ''
}

/** 中文域名必须转成 punycode，否则 Node/Chromium 的 DNS 解析会直接失败 */
function normalizeFetchUrl(raw: string): string {
  const s = raw.trim()
  if (!s) return ''
  try {
    const u = new URL(s)
    const ascii = domainToASCII(u.hostname)
    if (ascii) u.hostname = ascii
    return u.toString()
  } catch {
    return s
  }
}

function parseExtObject(rawExt: unknown): Record<string, any> | null {
  if (!rawExt) return null
  if (typeof rawExt === 'object' && !Array.isArray(rawExt)) return rawExt as Record<string, any>
  if (typeof rawExt === 'string') {
    const trimmed = rawExt.trim()
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, any>
        }
      } catch {
        // 不是 JSON 字符串，继续按纯字符串处理
      }
    }
  }
  return null
}

/** 解析 ext.site / ext.domains / ext 中的多备用域名数组（主域名在前，去重） */
export function parseExtSites(rawExt: unknown, rawApi = ''): string[] {
  const candidates: string[] = []
  const pushVal = (v: unknown): void => {
    if (!v) return
    if (Array.isArray(v)) {
      for (const item of v) pushVal(item)
      return
    }
    if (typeof v === 'string') {
      for (const part of v.split(/[,\n|;]+/)) {
        const u = normalizeHttpUrl(part)
        if (u) candidates.push(u)
      }
    }
  }

  const extObj = parseExtObject(rawExt)
  if (extObj) {
    pushVal(extObj.site)
    pushVal(extObj.sites)
    pushVal(extObj.domains)
    pushVal(extObj.domain)
    pushVal(extObj.url)
  } else if (typeof rawExt === 'string') {
    const trimmed = rawExt.trim()
    if (/^https?:\/\//i.test(trimmed) || /^[\w.-]+\.[a-z]{2,}/i.test(trimmed)) {
      pushVal(trimmed)
    }
  }

  // 若 api 本身也是 http(s) 地址且 ext 没给域名（如某些 T4/网盘改写），兜底收进列表
  if (!candidates.length && /^https?:\/\//i.test(rawApi)) {
    const u = normalizeHttpUrl(rawApi)
    if (u) candidates.push(u)
  }

  return Array.from(new Set(candidates))
}

function findLocalJsSpider(candidates: string[]): string | undefined {
  try {
    const dir = join(app.getPath('userData'), 'spiders')
    if (!existsSync(dir)) return undefined
    for (const raw of candidates) {
      const base = raw.trim().replace(/\.js$/i, '')
      if (!base) continue
      const name = `${base}.js`
      if (existsSync(join(dir, name))) return name
    }
  } catch {
    // 单元测试或 app 未就绪时忽略
  }
  return undefined
}

function normalizeApi(raw: string): string {
  const api = (raw ?? '').trim()
  if (!api) return ''
  if (/^https?:\/\//i.test(api)) return api
  if (/^(proxy|file|assets|clan|to)`?:\/\//i.test(api)) return api
  if (/^csp_/i.test(api) || /\.js$/i.test(api)) return api
  // 形如 cms1.example.com/api.php/provide/vod/ 的裸域名
  if (/^[\w.-]+\.[a-z]{2,}/i.test(api)) return `https://${api}`
  return api
}

function resolveSpiderClassification(
  rawType: unknown,
  api: string,
  key: string,
  extObj: Record<string, any> | null,
  rules?: HtmlRules
): { type: SiteType; spiderTemplate?: string; unsupported?: string } {
  const apiLower = api.trim().toLowerCase()
  const extTemplate =
    typeof extObj?.template === 'string' ? extObj.template.trim().toLowerCase() : undefined
  const isCspApi = /^csp_/i.test(apiLower)
  const typeKey = typeof rawType === 'string' ? rawType.trim().toLowerCase() : ''

  // 1. 显式外置 JS 规则或 .js 路径
  if (typeKey === 'js_spider' || typeKey === 'js' || /\.js(\?|$)/i.test(apiLower)) {
    const jsName = /\.js$/i.test(api) ? api : findLocalJsSpider([api, key])
    return { type: 'js_spider', spiderTemplate: jsName || api }
  }

  // 2. 显式 T4 远程协议
  if (typeKey === 't4') {
    return { type: 't4' }
  }

  // 3. 原生网盘蜘蛛：显式声明 netdisk_spider / ext.template / 命中 csp_* 模板
  if (typeKey === 'netdisk_spider' || typeKey === 'netdisk' || typeKey === 'pan') {
    const tpl = extTemplate || CSP_TEMPLATE_MAP[apiLower] || 'fishcloud'
    return { type: 'netdisk_spider', spiderTemplate: tpl }
  }

  // 4. 修正 TVBox 中 type: 3 + api: csp_* 的历史误判（绝不能当成苹果 CMS）
  if (isCspApi) {
    if (extTemplate && (extTemplate === 'wogg' || extTemplate === 'fishcloud')) {
      return { type: 'netdisk_spider', spiderTemplate: extTemplate }
    }
    const mappedTpl = CSP_TEMPLATE_MAP[apiLower]
    if (mappedTpl) {
      return { type: 'netdisk_spider', spiderTemplate: mappedTpl }
    }
    const localJs = findLocalJsSpider([api, key])
    if (localJs) {
      return { type: 'js_spider', spiderTemplate: localJs }
    }
    // 其余 csp_* 走 JVM 虫包解析服务（companion-service 跑 dex jar）
    return { type: 'csp_jar', spiderTemplate: api }
  }

  // 5. 若 ext.template 指定了已知模板，也视为网盘蜘蛛
  if (extTemplate === 'wogg' || extTemplate === 'fishcloud') {
    return { type: 'netdisk_spider', spiderTemplate: extTemplate }
  }

  // 6. 传统站点类型归类（TVBox 约定：0=XML CMS，1=JSON CMS，3=Spider；本应用另外用 1 表示带 rules 的网页规则）
  if (typeof rawType === 'number' && [0, 1, 2, 3, 4].includes(rawType)) {
    const isHttp = /^https?:\/\//i.test(api)
    // TVBox 的 type 0 + http 接口是 XML CMS（如 api.php/provide/vod/at/xml/、api.php?ac=list）
    if (rawType === 0 && isHttp) return { type: 'xml_cms' }
    // TVBox 的 type 1 + http 接口且没有 HTML 解析规则是 JSON 苹果 CMS，不是网页规则
    if (rawType === 1 && isHttp && !(rules && (rules.list || rules.search))) return { type: 3 }
    return { type: rawType as SiteType }
  }
  if (typeKey) {
    const mapped = STRING_TYPE_MAP[typeKey]
    if (mapped !== undefined) return { type: mapped }
    const asNum = Number(typeKey)
    if (Number.isInteger(asNum) && asNum >= 0 && asNum <= 4) {
      return { type: asNum as SiteType }
    }
    return { type: 2 }
  }
  if (rules && (rules.list || rules.search)) return { type: 1 }
  if (/at\/xml|\/xml(\/|\?|$)/i.test(api)) return { type: 'xml_cms' }
  if (/provide\/vod|api\.php|\/vod\//i.test(api)) return { type: 3 }
  if (api) return { type: 4 }
  return { type: 2 }
}

function flag(raw: unknown, fallback = false): boolean {
  if (raw === undefined || raw === null) return fallback
  if (typeof raw === 'boolean') return raw
  const n = Number(raw)
  if (!Number.isNaN(n)) return n !== 0
  const s = String(raw).toLowerCase()
  return s === 'true' || s === 'yes' || s === '1'
}

function normalizeRules(raw: unknown): HtmlRules | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const r = raw as Record<string, unknown>
  const pick = (...keys: string[]): string | undefined => {
    for (const k of keys) {
      const v = r[k]
      if (typeof v === 'string' && v.trim()) return v.trim()
    }
    return undefined
  }
  const rules: HtmlRules = {
    list: pick('list', 'vodList', 'listRule'),
    name: pick('name', 'vodName', 'title'),
    link: pick('link', 'vodLink', 'href'),
    pic: pick('pic', 'vodPic', 'image'),
    remarks: pick('remarks', 'vodRemarks', 'note'),
    search: pick('search', 'searchUrl'),
    detailName: pick('detailName'),
    detailContent: pick('detailContent', 'content'),
    playList: pick('playList', 'playFrom'),
    playItem: pick('playItem', 'playUrl')
  }
  const cleaned = Object.fromEntries(
    Object.entries(rules).filter(([, v]) => typeof v === 'string' && v)
  ) as HtmlRules
  return Object.keys(cleaned).length ? cleaned : undefined
}

export interface SiteNormalizeContext {
  sourceId: string
  sourceName: string
  defaults?: { timeout?: number; header?: Record<string, string> }
  /** 配置源地址，用于把 ./jar 之类的相对路径还原成绝对地址 */
  baseUrl?: string
  /** 配置级 spider jar 地址（TVBox 配置顶层 spider 字段） */
  spiderJar?: string
}

function normalizeJarUrl(raw: string, baseUrl?: string): string {
  const v = (raw ?? '').trim()
  if (!v) return ''
  if (/^https?:\/\//i.test(v)) return v
  if (baseUrl) {
    try {
      return new URL(v, baseUrl).toString()
    } catch {
      // ignore
    }
  }
  return v
}

export function normalizeSite(input: unknown, ctx: SiteNormalizeContext): Site | null {
  if (!input || typeof input !== 'object') return null
  const raw = input as Record<string, any>
  const name = String(raw.name ?? raw.title ?? '').trim()
  const api = normalizeApi(String(raw.api ?? raw.url ?? raw.ext?.api ?? ''))
  if (!name && !api) return null

  const extObj = parseExtObject(raw.ext)
  const rules = normalizeRules(raw.rules ?? extObj?.rules)
  const key = String(raw.key ?? raw.id ?? `csp_${shortHash(`${name}|${api}`)}`).trim()
  const classified = resolveSpiderClassification(raw.type, api, key, extObj, rules)
  let type = classified.type
  let spiderTemplate = classified.spiderTemplate
  const sites =
    type === 'netdisk_spider' || type === 'js_spider'
      ? parseExtSites(raw.ext, /^https?:\/\//i.test(api) ? api : '')
      : undefined

  // 命中原生网盘模板（csp_Wogg / csp_FishCloud）但 ext 里没有可用域名时，
  // 原生解析跑不起来，退回 JVM 虫包解析，由 jar 自己处理站点域名。
  if (type === 'netdisk_spider' && !sites?.length && /^csp_/i.test(api)) {
    type = 'csp_jar'
    spiderTemplate = api
  }

  const rawJar = typeof raw.jar === 'string' ? raw.jar : typeof raw.spiderJar === 'string' ? raw.spiderJar : ''
  const ownJar = rawJar ? normalizeJarUrl(rawJar, ctx.baseUrl) : undefined

  const site: Site = {
    key,
    name: name || key,
    type,
    api,
    ext: typeof raw.ext === 'string' ? raw.ext : raw.ext ? JSON.stringify(raw.ext) : undefined,
    jar: ownJar || undefined,
    searchable: flag(raw.searchable, true),
    quickSearch: flag(raw.quickSearch, flag(raw.searchable, true)),
    filterable: flag(raw.filterable, type === 3 || type === 4 || type === 'xml_cms' || type === 'netdisk_spider' || type === 't4' || type === 'csp_jar'),
    playerType: Number(raw.playerType ?? 1) || 1,
    categories: Array.isArray(raw.categories) ? raw.categories.map(String) : undefined,
    style:
      raw.style && typeof raw.style === 'object'
        ? { type: raw.style.type, ratio: Number(raw.style.ratio) || undefined }
        : undefined,
    header: {
      ...(ctx.defaults?.header ?? {}),
      ...(raw.header && typeof raw.header === 'object' ? raw.header : {})
    },
    timeout: Number(raw.timeout) || ctx.defaults?.timeout,
    sourceId: ctx.sourceId,
    sourceName: ctx.sourceName,
    enabled: flag(raw.enabled, true),
    order: raw.order !== undefined && Number.isFinite(Number(raw.order)) ? Number(raw.order) : undefined,
    rules,
    spiderTemplate,
    spiderJar: type === 'csp_jar' ? ownJar || ctx.spiderJar : undefined,
    sites: sites?.length ? sites : undefined
  }
  if (!Object.keys(site.header ?? {}).length) delete site.header

  // 桌面端不支持的能力，显式标注原因，UI 上灰显而不是静默丢弃
  if (classified.unsupported) {
    site.unsupported = classified.unsupported
    site.searchable = false
    site.quickSearch = false
  } else if (type === 'netdisk_spider') {
    if (!site.sites?.length) {
      site.unsupported = '网盘蜘蛛缺少站点域名（请在 ext.site 配置至少一个网址）'
      site.searchable = false
      site.quickSearch = false
    }
  } else if (type === 'js_spider') {
    if (!site.spiderTemplate && !site.api) {
      site.unsupported = '缺少外置 JS 规则路径'
      site.searchable = false
      site.quickSearch = false
    }
  } else if (type === 't4') {
    if (!/^https?:\/\//i.test(site.api)) {
      site.unsupported = 'T4 站点需要 http(s):// 接口地址'
      site.searchable = false
      site.quickSearch = false
    }
  } else if (type === 'csp_jar') {
    if (!site.spiderJar) {
      site.unsupported = '该站点需要配套 Spider（jar/dex），但配置里没有可用的 spider 地址'
      site.searchable = false
      site.quickSearch = false
    }
  } else if (!site.api || /^(proxy|assets|file|clan|to):/i.test(site.api)) {
    site.unsupported = '该站点依赖内置 Spider 或本地资源，桌面端无法直接请求'
    site.searchable = false
    site.quickSearch = false
  } else if (type === 0) {
    // 走到这里的 type 0 是「没有 http 接口」的旧式 Java Spider，桌面端无法运行；
    // 带 http 接口的 type 0 已在上面归类为 XML CMS
    site.unsupported = '需要配套 Spider（jar/dex），桌面端无法运行'
    site.searchable = false
    site.quickSearch = false
  } else if (type === 2) {
    site.unsupported = '未知站点类型，暂不支持'
    site.searchable = false
    site.quickSearch = false
  }
  return site
}

function normalizeParses(raw: unknown): ParseItem[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map((item): ParseItem | null => {
      if (!item || typeof item !== 'object') return null
      const p = item as Record<string, any>
      const url = String(p.url ?? '').trim()
      if (!url) return null
      return {
        name: String(p.name ?? '未命名解析'),
        type: Number(p.type ?? 1) || 1,
        url,
        ext: p.ext
      }
    })
    .filter((x): x is ParseItem => x !== null)
}

function normalizeLives(raw: unknown): LiveSource[] {
  if (!Array.isArray(raw)) return []
  const out: LiveSource[] = []
  for (const item of raw) {
    if (typeof item === 'string') {
      out.push({ name: '直播源', type: 0, url: item })
      continue
    }
    if (!item || typeof item !== 'object') continue
    const l = item as Record<string, any>
    const url = String(l.url ?? '').trim()
    if (!url || /^(proxy|assets|clan|file|to):/i.test(url)) continue
    out.push({
      name: String(l.name ?? '直播源'),
      type: l.type ?? 0,
      url,
      epg: l.epg ? String(l.epg) : undefined
    })
  }
  return out
}

function normalizeHeaderRules(raw: unknown): HeaderRule[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map((item): HeaderRule | null => {
      if (!item || typeof item !== 'object') return null
      const h = item as Record<string, any>
      if (!h.host || !h.header) return null
      return { host: String(h.host), header: h.header as Record<string, string> }
    })
    .filter((x): x is HeaderRule => x !== null)
}

/** 把任意一份配置 JSON 归一化成内部结构 */
export function parseConfig(rawInput: unknown, ctx: SiteNormalizeContext): ParsedConfig {
  const raw = (rawInput ?? {}) as Record<string, any>
  const ext = (raw.tvboxDesktop ?? {}) as Record<string, any>
  const settings = (raw.settings ?? {}) as Record<string, any>

  const defaults = {
    timeout: Number(ext.timeout ?? settings.timeout ?? ctx.defaults?.timeout) || undefined,
    header: {
      ...(ctx.defaults?.header ?? {}),
      ...(raw.header && typeof raw.header === 'object' ? raw.header : {})
    }
  }

  // TVBox 配置顶层 spider 字段：形如 "https://host/spider.jar;md5;xxxx"，去掉校验后缀
  const rawSpider = typeof raw.spider === 'string' ? raw.spider.trim() : ''
  const spiderJar = rawSpider
    ? normalizeJarUrl(rawSpider.split(';')[0].trim(), ctx.baseUrl)
    : undefined
  const siteCtx: SiteNormalizeContext = { ...ctx, defaults, spiderJar }

  const sitesRaw = Array.isArray(raw.sites) ? raw.sites : []
  const seen = new Set<string>()
  const sites: Site[] = []
  for (const item of sitesRaw) {
    const site = normalizeSite(item, siteCtx)
    if (!site) continue
    if (seen.has(site.key)) continue
    seen.add(site.key)
    sites.push(site)
  }

  return {
    sourceId: ctx.sourceId,
    name: String(raw.name ?? ext.name ?? ctx.sourceName ?? '未命名配置'),
    notice: raw.notice ? String(raw.notice) : undefined,
    sites,
    parses: normalizeParses(raw.parses),
    lives: normalizeLives(raw.lives),
    flags: Array.isArray(raw.flags) ? raw.flags.map(String) : [],
    headers: normalizeHeaderRules(raw.headers ?? settings.headers),
    spiderJar: spiderJar || undefined,
    theme: (raw.theme ?? ext.theme) as ParsedConfig['theme'],
    externalPlayer: (raw.externalPlayer ?? ext.externalPlayer) as ParsedConfig['externalPlayer'],
    home: (raw.home ?? ext.home) as ParsedConfig['home'],
    raw: rawInput
  }
}

/** 拉取（或读取本地）一份配置源，返回归一化结果 */
export async function loadConfigSource(
  source: Pick<ConfigSource, 'id' | 'name' | 'url' | 'kind'>,
  timeout = 20
): Promise<ParsedConfig> {
  const loaded = await loadSourceConfig(source, timeout)
  return loaded.parsed
}

export interface LoadedSourceConfig {
  parsed: ParsedConfig
  /** 多仓清单（{"urls":[{name,url}]}）展开后的子仓列表 */
  warehouses?: Array<{ name: string; url: string }>
  /** 本次实际加载的子仓地址 */
  activeWarehouse?: string
}

/**
 * 识别 TVBox / 爆米花兼容的「多仓」清单：{"urls":[{"name":"...","url":"..."}]}。
 * 普通单仓配置也有 sites 字段，所以只有「有 urls 且没有 sites」才当作多仓。
 */
export function extractWarehouses(
  raw: unknown,
  baseUrl: string
): Array<{ name: string; url: string }> | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, any>
  if (!Array.isArray(r.urls) || !r.urls.length) return null
  if (Array.isArray(r.sites) && r.sites.length) return null
  const out: Array<{ name: string; url: string }> = []
  const seen = new Set<string>()
  for (const item of r.urls) {
    const rawUrl = typeof item === 'string' ? item : item?.url
    if (!rawUrl || typeof rawUrl !== 'string') continue
    let url = rawUrl.trim()
    if (!url) continue
    if (baseUrl) {
      try {
        url = new URL(url, baseUrl).toString()
      } catch {
        // 保留原值
      }
    }
    if (seen.has(url)) continue
    seen.add(url)
    const name = (typeof item === 'object' && item?.name ? String(item.name) : '').trim() || url
    out.push({ name, url })
  }
  return out.length ? out : null
}

/** 单次拉取并解析配置，错误信息保留内容类型，避免只报 JSON.parse 的晦涩提示 */
async function fetchConfigCandidate(url: string, ua: string, timeout: number): Promise<unknown> {
  let res
  try {
    res = await request(url, {
      timeout,
      header: { 'User-Agent': ua, Accept: 'application/json,text/plain,*/*' },
      allowHttpError: true
    })
  } catch (err) {
    const msg = (err as Error).message || ''
    if (/fetch failed|ENOTFOUND|EAI_AGAIN/i.test(msg)) {
      throw new Error('网络连接失败（域名可能已失效或被网络拦截）')
    }
    throw err
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`)

  const buffer = res.buffer
  const contentType = String(res.headers['content-type'] ?? '')
  const isJpeg = buffer.length > 2 && buffer[0] === 0xff && buffer[1] === 0xd8
  const isPng = buffer.length > 4 && buffer[0] === 0x89 && buffer[1] === 0x50
  const isBinaryType =
    /^image\//i.test(contentType) ||
    /^application\/(octet-stream|zip|pdf|wasm)/i.test(contentType) ||
    /^audio\//i.test(contentType) ||
    /^video\//i.test(contentType)
  if (isJpeg || isPng || isBinaryType) {
    throw new Error(`返回的是${isJpeg ? ' JPEG 图片' : isPng ? ' PNG 图片' : `「${contentType || '二进制'}」`}，不是 JSON 配置`)
  }

  const text = decodeResponse(res, 'utf-8')
  try {
    return parseLooseJson(text)
  } catch {
    const clean = text.replace(/^\uFEFF/, '').trim().replace(/[\x00-\x1f]+/g, ' ')
    if (/^</.test(clean)) {
      throw new Error('返回的是网页/HTML，不是 JSON 配置（该地址可能已失效或需要特定 UA）')
    }
    const snippet = clean.slice(0, 80)
    throw new Error(`返回内容不是合法 JSON${snippet ? `：${snippet}` : ''}`)
  }
}

async function fetchConfigJson(
  url: string,
  kind: 'url' | 'file',
  timeout: number
): Promise<unknown> {
  if (kind === 'file') {
    const text = await fs.readFile(url, 'utf-8')
    return JSON.parse(text.replace(/^\uFEFF/, ''))
  }

  // 仅请求用户明确填写的地址；按 TVBox 生态惯例尝试 okhttp UA 与浏览器 UA。
  const candidate = normalizeFetchUrl(url)
  const eachTimeout = Math.max(5, Math.min(timeout, 8))
  let lastError = '未知错误'
  for (const ua of ['okhttp/3.15', DEFAULT_UA]) {
    try {
      return await fetchConfigCandidate(candidate, ua, eachTimeout)
    } catch (err) {
      lastError = (err as Error).message
    }
  }
  throw new Error(`配置源获取失败：${lastError}`)
}

/**
 * 拉取配置源：自动识别单仓 / 多仓（{"urls":[...]}），多仓时拉取选中的子仓配置。
 * 子仓本身还是多仓时最多再展开一层，避免异常配置无限递归。
 */
export async function loadSourceConfig(
  source: Pick<ConfigSource, 'id' | 'name' | 'url' | 'kind' | 'activeWarehouse'>,
  timeout = 20
): Promise<LoadedSourceConfig> {
  const json = await fetchConfigJson(source.url, source.kind, timeout)
  const baseUrl = source.kind === 'url' ? source.url : undefined
  const warehouses = extractWarehouses(json, baseUrl ?? '')
  if (!warehouses) {
    return {
      parsed: parseConfig(json, {
        sourceId: source.id,
        sourceName: source.name,
        defaults: { timeout },
        baseUrl
      })
    }
  }

  const activeUrl =
    source.activeWarehouse && warehouses.some((w) => w.url === source.activeWarehouse)
      ? source.activeWarehouse
      : warehouses[0].url
  const isRemote = /^https?:\/\//i.test(activeUrl)
  const subJson = await fetchConfigJson(activeUrl, isRemote ? 'url' : 'file', timeout)
  const inner = extractWarehouses(subJson, isRemote ? activeUrl : '')
  let finalJson = subJson
  let finalBase = isRemote ? activeUrl : undefined
  if (inner) {
    const innerUrl = inner[0].url
    const innerRemote = /^https?:\/\//i.test(innerUrl)
    finalJson = await fetchConfigJson(innerUrl, innerRemote ? 'url' : 'file', timeout)
    finalBase = innerRemote ? innerUrl : undefined
  }
  return {
    parsed: parseConfig(finalJson, {
      sourceId: source.id,
      sourceName: source.name,
      defaults: { timeout },
      baseUrl: finalBase
    }),
    warehouses,
    activeWarehouse: activeUrl
  }
}
