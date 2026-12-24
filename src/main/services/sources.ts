import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { app } from 'electron'
import type { ConfigSource, ParsedConfig, SiteType } from '@shared/types'
import { parseConfig, loadSourceConfig } from './config'
import { getSettings } from './settings'
import { readStore, writeStore } from './store'

const NAME = 'sources'

/** 已解析配置的内存缓存：sourceId -> ParsedConfig */
const parsedCache = new Map<string, ParsedConfig>()
const pendingSyncs = new Map<string, symbol>()
let sources: ConfigSource[] = []
let initialization: Promise<void> | undefined

export async function listSources(): Promise<ConfigSource[]> {
  await hydrate()
  return sources
}

function saveSources(list: ConfigSource[]): void {
  sources = list
  writeStore(NAME, list)
}

/** 启动时用上次成功的原始配置回填缓存，做到「首屏不等网络」 */
export function hydrate(): Promise<void> {
  return (initialization ??= readStore<ConfigSource[]>(NAME, []).then((list) => {
    sources = Array.isArray(list) ? list : []
    for (const source of sources) restoreParsed(source)
  }))
}

function restoreParsed(source: ConfigSource): void {
  parsedCache.delete(source.id)
  if (!source.enabled || !source.raw) return
  try {
    parsedCache.set(
      source.id,
      parseConfig(source.raw, {
        sourceId: source.id,
        sourceName: source.name,
        baseUrl:
          source.activeWarehouse ?? (source.kind === 'url' ? source.url : undefined)
      })
    )
  } catch (err) {
    console.warn(`[sources] 回填 ${source.name} 失败`, err)
  }
}

function setSiteSourceName(parsed: ParsedConfig, name: string): void {
  for (const site of parsed.sites) site.sourceName = name
}

export function getParsed(sourceId: string): ParsedConfig | undefined {
  return parsedCache.get(sourceId)
}

export async function addSource(input: {
  name?: string
  url: string
  kind?: 'url' | 'file'
}): Promise<ConfigSource> {
  const url = input.url.trim()
  if (!url) throw new Error('地址不能为空')
  const kind = input.kind ?? (/^https?:\/\//i.test(url) ? 'url' : 'file')
  await hydrate()
  if (sources.some((s) => s.url === url)) throw new Error('该配置源已存在')

  const source: ConfigSource = {
    id: randomUUID(),
    name: (input.name || '').trim() || guessName(url, kind),
    url,
    kind,
    enabled: true,
    lastSync: 0,
    siteCount: 0,
    liveCount: 0,
    parseCount: 0
  }
  saveSources([...sources, source])
  return source
}

function guessName(url: string, kind: 'url' | 'file'): string {
  if (kind === 'file') {
    const base = url.split(/[\\/]/).pop() ?? '本地配置'
    return base.replace(/\.json$/i, '')
  }
  try {
    return new URL(url).hostname
  } catch {
    return '远程配置'
  }
}

export async function updateSource(
  id: string,
  patch: Partial<Pick<ConfigSource, 'name' | 'url' | 'enabled'>>
): Promise<ConfigSource> {
  await hydrate()
  const current = sources.find((s) => s.id === id)
  if (!current) throw new Error('配置源不存在')
  const next: ConfigSource = { ...current, ...patch }
  const urlChanged = next.url !== current.url
  const enabledChanged = next.enabled !== current.enabled
  if (urlChanged) {
    next.kind = /^https?:\/\//i.test(next.url) ? 'url' : 'file'
    next.lastSync = 0
    next.siteCount = 0
    next.liveCount = 0
    next.parseCount = 0
    delete next.raw
    delete next.notice
    delete next.error
    delete next.warehouses
    delete next.activeWarehouse
  }
  if (urlChanged || enabledChanged) {
    pendingSyncs.delete(id)
    restoreParsed(next)
  } else if (next.name !== current.name) {
    const parsed = parsedCache.get(id)
    if (parsed) setSiteSourceName(parsed, next.name)
  }
  saveSources(sources.map((s) => (s.id === id ? next : s)))
  return next
}

export async function removeSource(id: string): Promise<void> {
  await hydrate()
  saveSources(sources.filter((s) => s.id !== id))
  parsedCache.delete(id)
  pendingSyncs.delete(id)
}

export async function syncSource(id: string, onlyEnabled = false): Promise<ConfigSource | null> {
  await hydrate()
  const source = sources.find((s) => s.id === id)
  if (!source || (onlyEnabled && !source.enabled)) return null
  const request = Symbol()
  pendingSyncs.set(id, request)

  let parsed: ParsedConfig | undefined
  let warehouses: Array<{ name: string; url: string }> | undefined
  let activeWarehouse: string | undefined
  let error: string | undefined
  try {
    const { timeout } = await getSettings()
    if (pendingSyncs.get(id) !== request) return null
    if (source.kind === 'file') {
      const { refreshPresetFile } = await import('./presets')
      if (pendingSyncs.get(id) !== request) return null
      refreshPresetFile(source.url)
    }
    const loaded = await loadSourceConfig(source, timeout)
    parsed = loaded.parsed
    warehouses = loaded.warehouses
    activeWarehouse = loaded.activeWarehouse
  } catch (err) {
    error = (err as Error).message
  }

  // 网络请求结束后，用当前列表提交；删除、换地址或切换启用状态会使请求失效。
  if (pendingSyncs.get(id) !== request) return null
  pendingSyncs.delete(id)
  const current = sources.find((s) => s.id === id)
  if (!current) return null
  const next: ConfigSource = { ...current, error }
  if (parsed) {
    next.raw = parsed.raw
    next.lastSync = Date.now()
    next.name ??= parsed.name
    next.notice = parsed.notice
    next.siteCount = parsed.sites.length
    next.liveCount = parsed.lives.length
    next.parseCount = parsed.parses.length
    next.warehouses = warehouses
    next.activeWarehouse = activeWarehouse
    if (next.enabled) {
      setSiteSourceName(parsed, next.name)
      parsedCache.set(id, parsed)
    }
  }
  saveSources(sources.map((s) => (s.id === id ? next : s)))
  return next
}

/** 切换多仓配置源当前选中的子仓，并立即重新同步 */
export async function setActiveWarehouse(id: string, url: string): Promise<ConfigSource | null> {
  await hydrate()
  const current = sources.find((s) => s.id === id)
  if (!current) throw new Error('配置源不存在')
  if (!current.warehouses?.some((w) => w.url === url)) throw new Error('该子仓不在多仓清单里')
  saveSources(sources.map((s) => (s.id === id ? { ...s, activeWarehouse: url, lastSync: 0 } : s)))
  return syncSource(id)
}

export async function syncAll(onlyEnabled = true): Promise<ConfigSource[]> {
  const list = await listSources()
  const targets = list.filter((s) => !onlyEnabled || s.enabled)
  const results: ConfigSource[] = []
  // 顺序同步即可：站点数量有限，避免同时打太多源触发风控
  for (const source of targets) {
    const result = await syncSource(source.id, onlyEnabled)
    if (result) results.push(result)
  }
  return results
}

/**
 * 把分享码导入的站点落地成一份本地配置源，让全新安装的用户接收分享后，
 * 站点立刻进入可搜索列表、配置源非空，欢迎页自动切到首页即可观看。
 * 反复导入按 key 合并去重，不会重复建源。
 */
export async function upsertSharedSitesSource(
  incoming: Array<{
    key: string
    name: string
    type: SiteType
    api: string
    header?: Record<string, string>
    ext?: string
    spiderJar?: string
  }>
): Promise<void> {
  if (!incoming.length) return
  await hydrate()
  const file = join(app.getPath('userData'), 'shared-sites.json')
  let existing: Array<Record<string, unknown>> = []
  try {
    const text = await fs.readFile(file, 'utf-8')
    const parsed = JSON.parse(text) as { sites?: Array<Record<string, unknown>> }
    if (Array.isArray(parsed?.sites)) existing = parsed.sites
  } catch {
    /* 首次导入 */
  }
  const merged = [...existing]
  const indexByKey = new Map(merged.map((s, idx) => [String(s.key ?? ''), idx]))
  let changed = false
  for (const f of incoming) {
    if (!f.key) continue
    const idx = indexByKey.get(f.key)
    if (idx !== undefined) {
      // 旧分享可能没带 ext / spiderJar，新分享补上时回填，避免重复导入仍灰显
      const patch: Record<string, unknown> = {}
      if (f.spiderJar && !merged[idx].jar) patch.jar = f.spiderJar
      if (f.ext && !merged[idx].ext) patch.ext = f.ext
      if (Object.keys(patch).length) {
        merged[idx] = { ...merged[idx], ...patch }
        changed = true
      }
      continue
    }
    indexByKey.set(f.key, merged.length)
    merged.push({
      key: f.key,
      name: f.name,
      type: f.type,
      api: f.api,
      ...(f.header ? { header: f.header } : {}),
      // netdisk_spider 站点的域名列表等在 ext 中，缺失会被误判为 csp_jar 而灰显
      ...(f.ext ? { ext: f.ext } : {}),
      // 虫包 Spider 站点的 jar 地址：落地为站点自身的 jar 字段，供 config.ts 解析 spiderJar
      ...(f.spiderJar ? { jar: f.spiderJar } : {})
    })
    changed = true
  }
  if (!changed) return
  await fs.writeFile(file, JSON.stringify({ name: '分享导入的站点', sites: merged }, null, 2), 'utf-8')
  let source = sources.find((s) => s.url === file)
  if (!source) source = await addSource({ name: '分享导入的站点', url: file, kind: 'file' })
  await syncSource(source.id)
}
