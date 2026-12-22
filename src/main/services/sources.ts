import { randomUUID } from 'node:crypto'
import type { ConfigSource, ParsedConfig } from '@shared/types'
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
