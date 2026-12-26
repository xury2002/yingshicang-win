import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { LiveSourceStat, LiveSubscription } from '@shared/types'
import { isHttpUrl } from '@shared/liveUrl'
import { decodeResponse, request } from './http'
import { extractM3uEpgUrls, parseLiveContent } from './live'
import type { SubscriptionSnapshot } from './live'
import { readStore, writeStore } from './store'

/**
 * 动态直播源订阅。
 *
 * 软件本身不内置、不提供任何直播源：这里只负责拉取「用户自己填写」的 m3u / txt 地址，
 * 解析后缓存进本地 data 目录，并把频道并入直播频道池。典型用途是订阅
 * iptv-api / iptv-checker 这类工具定时生成的地址。
 */

const LIST_KEY = 'live-subscriptions'
const CACHE_KEY = 'live-subscription-cache'
/** 单个订阅文件最大 20 MB，避免误填一个巨大的地址把内存吃满 */
const MAX_BYTES = 20 * 1024 * 1024
/** 定时轮询间隔：每分钟检查一次「谁到点了」 */
const TICK_MS = 60 * 1000

type ChannelCache = Record<string, { at: number; epg?: string; channels: Array<{ name: string; url: string; group: string; logo?: string }> }>

/** 正在刷新中的订阅 id，避免定时器与手动刷新撞车 */
const inflight = new Set<string>()
/** 刷新成功后通知主进程作废直播缓存 */
let onChange: (() => void) | null = null
let ticker: NodeJS.Timeout | null = null

export function setSubscriptionChangeHandler(fn: (() => void) | null): void {
  onChange = fn
}

function clampMinutes(value: unknown): number {
  const n = Number(value)
  if (!Number.isFinite(n)) return 60
  return Math.min(1440, Math.max(1, Math.round(n)))
}

/** 规整用户填的地址：http(s) 链接、file:// 或本地 m3u/txt 绝对路径 */
function normalizeUrl(raw: string): string {
  const url = String(raw ?? '').trim()
  if (!url) throw new Error('请填写订阅地址')
  if (isHttpUrl(url)) return url
  if (/^file:\/\//i.test(url)) return url
  if (/^[A-Za-z]:[\\/]/.test(url) || url.startsWith('/')) return url
  throw new Error('订阅地址需要是 http/https 链接，或本地 m3u / txt 文件')
}

async function fetchSubscriptionText(url: string): Promise<string> {
  if (isHttpUrl(url)) {
    const res = await request(url, {
      timeout: 20,
      header: { Accept: 'text/plain,application/vnd.apple.mpegurl,application/m3u,*/*' }
    })
    if (res.buffer.length > MAX_BYTES) throw new Error('订阅文件超过 20 MB，已拒绝解析')
    return decodeResponse(res)
  }
  const path = url.replace(/^file:\/\/\/?/i, '')
  return readFile(decodeURIComponent(path), 'utf8')
}

/** 列表返回副本，避免调用方直接改到 store 的内存对象 */
export async function listSubscriptions(): Promise<LiveSubscription[]> {
  const list = await readStore<LiveSubscription[]>(LIST_KEY, [])
  return Array.isArray(list) ? list.map((s) => ({ ...s })) : []
}

async function writeList(list: LiveSubscription[]): Promise<void> {
  writeStore(LIST_KEY, list)
}

async function patchOne(
  id: string,
  patch: Partial<LiveSubscription> | ((s: LiveSubscription) => LiveSubscription)
): Promise<LiveSubscription | null> {
  const list = await listSubscriptions()
  const idx = list.findIndex((s) => s.id === id)
  if (idx < 0) return null
  const before = list[idx]
  const next = typeof patch === 'function' ? patch(before) : { ...before, ...patch }
  list[idx] = next
  await writeList(list)
  return next
}

async function readCache(): Promise<ChannelCache> {
  const cache = await readStore<ChannelCache>(CACHE_KEY, {})
  return cache && typeof cache === 'object' ? cache : {}
}

async function dropCache(id: string): Promise<void> {
  const cache = await readCache()
  delete cache[id]
  writeStore(CACHE_KEY, cache)
}

/** 立即拉取一个订阅；返回更新后的订阅记录（含成功条数或错误） */
export async function refreshSubscription(id: string): Promise<LiveSubscription | null> {
  const list = await listSubscriptions()
  const sub = list.find((s) => s.id === id)
  if (!sub) return null
  if (!sub.enabled) return sub
  // 手动刷新也在飞行中时直接返回当前状态，避免重复打源站
  if (inflight.has(id)) return sub

  inflight.add(id)
  try {
    const text = await fetchSubscriptionText(sub.url)
    const channels = parseLiveContent(text)
    const epg = extractM3uEpgUrls(text)[0]
    if (!channels.length) throw new Error('没有解析出任何频道，请确认地址是 m3u / txt 且内容非空')

    // 刷新过程中若用户停用、删除或改了地址，丢弃旧请求结果，避免回写过期频道
    const current = (await listSubscriptions()).find((s) => s.id === id)
    if (!current || !current.enabled || current.url !== sub.url) return current ?? null

    const now = Date.now()
    const cache = await readCache()
    cache[id] = {
      at: now,
      ...(epg ? { epg } : {}),
      channels: channels.map((c) => ({ name: c.name, url: c.url, group: c.group, ...(c.logo ? { logo: c.logo } : {}) }))
    }
    writeStore(CACHE_KEY, cache)

    const next = await patchOne(id, (cur) => ({
      ...cur,
      lastAt: now,
      lastAttemptAt: now,
      channelCount: channels.length,
      error: undefined
    }))
    onChange?.()
    return next
  } catch (err) {
    const current = (await listSubscriptions()).find((s) => s.id === id)
    if (!current || !current.enabled || current.url !== sub.url) return current ?? null
    const failedAt = Date.now()
    const failed = await patchOne(id, (cur) => ({
      ...cur,
      lastAttemptAt: failedAt,
      error: (err as Error).message || '刷新失败'
    }))
    onChange?.()
    return failed
  } finally {
    inflight.delete(id)
  }
}

/** 到点的订阅全部刷新一遍。force=true 时忽略刷新间隔。 */
export async function refreshAllSubscriptions(force = false): Promise<LiveSubscription[]> {
  const list = await listSubscriptions()
  const due = list.filter((s) => {
    if (!s.enabled) return false
    if (force) return true
    const lastAttempt = s.lastAttemptAt ?? s.lastAt
    if (!lastAttempt) return true
    return Date.now() - lastAttempt >= clampMinutes(s.refreshMinutes) * 60 * 1000
  })
  const refreshed = await Promise.all(due.map((s) => refreshSubscription(s.id)))
  return refreshed.filter((s): s is LiveSubscription => Boolean(s))
}

export async function addSubscription(input: {
  name?: string
  url: string
  refreshMinutes?: number
}): Promise<LiveSubscription> {
  const url = normalizeUrl(input.url)
  const list = await listSubscriptions()
  if (list.some((s) => s.url.toLowerCase() === url.toLowerCase())) {
    throw new Error('这个订阅地址已经添加过了')
  }
  let name = String(input.name ?? '').trim() || `订阅 ${list.length + 1}`
  // 同名订阅会让线路来源标签分不清，自动加个序号
  if (list.some((s) => s.name === name)) {
    let i = 2
    while (list.some((s) => s.name === `${name} (${i})`)) i++
    name = `${name} (${i})`
  }
  const sub: LiveSubscription = {
    id: randomUUID(),
    name,
    url,
    enabled: true,
    refreshMinutes: clampMinutes(input.refreshMinutes ?? 60)
  }
  await writeList([...list, sub])
  // 先建记录再刷新：即使源站挂了，用户也能在列表里看到它并改地址
  return (await refreshSubscription(sub.id)) ?? sub
}

export async function updateSubscription(
  id: string,
  patch: Partial<Pick<LiveSubscription, 'name' | 'url' | 'enabled' | 'refreshMinutes'>>
): Promise<LiveSubscription | null> {
  const list = await listSubscriptions()
  const before = list.find((s) => s.id === id)
  if (!before) return null

  const next: LiveSubscription = { ...before }
  if (typeof patch.name === 'string' && patch.name.trim()) next.name = patch.name.trim()
  if (patch.url !== undefined) {
    const normalized = normalizeUrl(patch.url)
    if (list.some((s) => s.id !== id && s.url.toLowerCase() === normalized.toLowerCase())) {
      throw new Error('这个订阅地址已经被其他订阅使用')
    }
    next.url = normalized
  }
  if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled
  if (patch.refreshMinutes !== undefined) next.refreshMinutes = clampMinutes(patch.refreshMinutes)

  const urlChanged = next.url !== before.url
  const justEnabled = next.enabled && !before.enabled
  const justDisabled = !next.enabled && before.enabled
  if (urlChanged || justDisabled) {
    next.lastAt = undefined
    next.lastAttemptAt = undefined
    next.channelCount = undefined
    next.error = undefined
  }
  const list2 = await listSubscriptions()
  const idx = list2.findIndex((s) => s.id === id)
  if (idx < 0) return null
  list2[idx] = next
  await writeList(list2)

  if (urlChanged || justDisabled) await dropCache(id)
  if (urlChanged || justEnabled) {
    await refreshSubscription(id)
    onChange?.()
    return (await listSubscriptions()).find((s) => s.id === id) ?? null
  }
  onChange?.()
  return next
}

export async function removeSubscription(id: string): Promise<void> {
  const list = await listSubscriptions()
  await writeList(list.filter((s) => s.id !== id))
  await dropCache(id)
  onChange?.()
}

/**
 * 分享导入时批量恢复动态订阅：按地址去重，不阻塞导入；后台异步刷新新订阅。
 * 返回新增条数，0 表示这些订阅地址已存在或地址无效。
 */
export async function importSubscriptions(
  inputs: Array<{ name: string; url: string; refreshMinutes?: number }>
): Promise<number> {
  const list = await listSubscriptions()
  const seen = new Set(list.map((s) => s.url.toLowerCase()))
  const addedIds: string[] = []
  for (const item of inputs) {
    let url: string
    try {
      url = normalizeUrl(item.url)
    } catch {
      continue
    }
    if (!url || seen.has(url.toLowerCase())) continue
    seen.add(url.toLowerCase())
    let name = String(item.name ?? '').trim() || `订阅 ${list.length + 1}`
    if (list.some((s) => s.name === name)) {
      let i = 2
      while (list.some((s) => s.name === `${name} (${i})`)) i++
      name = `${name} (${i})`
    }
    const sub: LiveSubscription = {
      id: randomUUID(),
      name,
      url,
      enabled: true,
      refreshMinutes: clampMinutes(item.refreshMinutes ?? 60)
    }
    list.push(sub)
    addedIds.push(sub.id)
  }
  if (!addedIds.length) return 0
  await writeList(list)
  onChange?.()
  // 后台异步拉取新订阅，不阻塞导入返回；首次拉取成功后订阅频道会自动并入直播池
  void Promise.all(addedIds.map((id) => refreshSubscription(id)))
  return addedIds.length
}

/** 把缓存的订阅频道交给 live.ts，随配置源频道一起聚合、测速、排序 */
export async function subscriptionSnapshot(): Promise<SubscriptionSnapshot> {
  const subs = await listSubscriptions()
  const cache = await readCache()
  const channels: SubscriptionSnapshot['channels'] = []
  const sources: LiveSourceStat[] = []
  const epgUrls: string[] = []

  for (const sub of subs) {
    if (!sub.enabled) continue
    const sourceId = `subscription:${sub.id}`
    const hit = cache[sub.id]
    if (!hit?.channels?.length) {
      if (sub.error) {
        sources.push({
          id: sourceId,
          name: sub.name,
          url: sub.url,
          channels: 0,
          error: sub.error,
          kind: 'subscription',
          subscriptionId: sub.id
        })
      }
      continue
    }
    for (const ch of hit.channels) channels.push({ ...ch, source: sub.name, sourceId })
    if (hit.epg && !epgUrls.includes(hit.epg)) epgUrls.push(hit.epg)
    sources.push({
      id: sourceId,
      name: sub.name,
      url: sub.url,
      channels: hit.channels.length,
      kind: 'subscription',
      subscriptionId: sub.id
    })
  }
  return { channels, sources, epgUrls }
}

/** 主进程启动时调用：立即后台刷新一次，之后每分钟检查到期订阅 */
export function startSubscriptionScheduler(changed?: () => void): void {
  onChange = changed ?? null
  if (ticker) return
  ticker = setInterval(() => {
    void refreshAllSubscriptions(false)
  }, TICK_MS)
  ticker.unref?.()
  // 不阻塞窗口创建，3 秒后再拉第一次，避免和启动时的配置源同步抢网络
  const boot = setTimeout(() => void refreshAllSubscriptions(false), 3000)
  boot.unref?.()
}

export function stopSubscriptionScheduler(): void {
  if (ticker) clearInterval(ticker)
  ticker = null
  onChange = null
}
