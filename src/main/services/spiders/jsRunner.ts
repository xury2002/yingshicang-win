import * as cheerio from 'cheerio'
import { app } from 'electron'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import vm from 'node:vm'
import type { Site, VodDetail } from '@shared/types'
import { fetchText } from '../http'
import { resolveNetdiskPlay, resolveSharesToLines } from '../netdisk/manager'
import type { NetdiskPlayResolved } from '../netdisk/types'
import type { SpiderAdapter, SpiderCategoryResult, SpiderHomeResult } from '../spider'
import { firstPlayable, unwrapLocalProxy } from './playUrl'
import { extractShareLinks } from './shareExtract'

interface CompiledJsSpider {
  mtimeMs: number
  exports: Record<string, any>
}

const scriptCache = new Map<string, CompiledJsSpider>()
const EXEC_TIMEOUT_MS = 15_000

export function spidersDir(): string {
  return join(app.getPath('userData'), 'spiders')
}

export function reloadJsSpiders(): { loaded: string[] } {
  scriptCache.clear()
  const dir = spidersDir()
  mkdirSync(dir, { recursive: true })
  const files = readdirSync(dir).filter((f) => f.endsWith('.js'))
  return { loaded: files }
}

function loadJsExports(site: Site): Record<string, any> {
  const fileName = (site.spiderTemplate || site.api || `${site.key}.js`).replace(/^.*[\\/]/, '')
  const normalized = fileName.endsWith('.js') ? fileName : `${fileName}.js`
  const fullPath = join(spidersDir(), normalized)
  if (!existsSync(fullPath)) {
    throw new Error(`未找到外置 JS 规则文件：${fullPath}`)
  }

  const stat = statSync(fullPath)
  const cached = scriptCache.get(fullPath)
  if (cached && cached.mtimeMs === stat.mtimeMs) return cached.exports

  const code = readFileSync(fullPath, 'utf8')
  const moduleObj = { exports: {} as Record<string, any> }

  const sandbox: Record<string, unknown> = {
    module: moduleObj,
    exports: moduleObj.exports,
    URL,
    URLSearchParams,
    console: {
      log: (...args: unknown[]) => console.log(`[js_spider:${normalized}]`, ...args),
      warn: (...args: unknown[]) => console.warn(`[js_spider:${normalized}]`, ...args),
      error: (...args: unknown[]) => console.error(`[js_spider:${normalized}]`, ...args)
    },
    httpGet: (url: string, header?: Record<string, string>) => fetchText(url, { header }),
    httpPost: (url: string, body: string, header?: Record<string, string>) =>
      fetchText(url, { method: 'POST', body, header }),
    cheerioLoad: (html: string) => cheerio.load(html),
    extractShares: (html: string) => extractShareLinks(cheerio.load(html), html),
    resolveSharesToLines,
    resolveNetdiskPlay
  }

  vm.runInNewContext(code, sandbox, {
    filename: normalized,
    timeout: 2000
  })

  const exported =
    moduleObj.exports && Object.keys(moduleObj.exports).length
      ? moduleObj.exports
      : ((sandbox.exports as Record<string, any>) ?? {})
  scriptCache.set(fullPath, { mtimeMs: stat.mtimeMs, exports: exported })
  return exported
}

function withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) =>
      setTimeout(() => reject(new Error(`外置 JS 规则 ${label} 超时（15s）`)), EXEC_TIMEOUT_MS)
    )
  ])
}

export const jsSpiderAdapter: SpiderAdapter = {
  id: '__js_spider__',

  async homeContent(site, ctx): Promise<SpiderHomeResult> {
    const mod = loadJsExports(site)
    if (typeof mod.homeContent !== 'function') {
      return { classes: [], list: [] }
    }
    const res = await withTimeout(Promise.resolve(mod.homeContent(site, ctx)), 'homeContent')
    return {
      classes: Array.isArray(res?.classes) ? res.classes : [],
      list: Array.isArray(res?.list) ? res.list : []
    }
  },

  async categoryContent(site, typeId, page, ctx): Promise<SpiderCategoryResult> {
    const mod = loadJsExports(site)
    if (typeof mod.categoryContent !== 'function') {
      throw new Error('该 JS 规则未实现 categoryContent')
    }
    const res = await withTimeout(
      Promise.resolve(mod.categoryContent(site, typeId, page, ctx)),
      'categoryContent'
    )
    return {
      page: Number(res?.page ?? page) || page,
      pageCount: Number(res?.pageCount ?? page) || page,
      list: Array.isArray(res?.list) ? res.list : []
    }
  },

  async searchContent(site, wd, limit, ctx) {
    const mod = loadJsExports(site)
    if (typeof mod.searchContent !== 'function') {
      throw new Error('该 JS 规则未实现 searchContent')
    }
    const res = await withTimeout(
      Promise.resolve(mod.searchContent(site, wd, limit, ctx)),
      'searchContent'
    )
    return Array.isArray(res) ? res.slice(0, limit) : []
  },

  async detailContent(site, vodId, ctx): Promise<VodDetail> {
    const mod = loadJsExports(site)
    if (typeof mod.detailContent !== 'function') {
      throw new Error('该 JS 规则未实现 detailContent')
    }
    return withTimeout(Promise.resolve(mod.detailContent(site, vodId, ctx)), 'detailContent')
  },

  async playerContent(site, playUrl, flag): Promise<NetdiskPlayResolved> {
    const mod = loadJsExports(site)
    if (typeof mod.playerContent === 'function') {
      const res = await withTimeout(
        Promise.resolve(mod.playerContent(site, playUrl, flag)),
        'playerContent'
      )
      const picked = firstPlayable(res?.url) || String(res?.url ?? playUrl)
      return { ...res, url: unwrapLocalProxy(picked) }
    }
    const resolved = await resolveNetdiskPlay(playUrl)
    const picked = firstPlayable(resolved.url) || resolved.url
    return { ...resolved, url: unwrapLocalProxy(picked) }
  }
}
