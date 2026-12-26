import { readFile } from 'node:fs/promises'
import type {
  LiveGroupEntry,
  LiveResult,
  LiveSourceSnapshot,
  LiveSourceStat,
  ParsedConfig
} from '@shared/types'
import { isHttpUrl } from '@shared/liveUrl'
import { getSettings, saveSettings } from './settings'
import { fetchText } from './http'
import { getParsed, listSources } from './sources'
import { prefetchEpg } from './epg'

/**
 * 电视直播源的解析。
 *
 * 配置里的 lives 只有元信息（name / type / url / epg），真正的内容要另外拉一次。
 * 两种格式都要吃：
 *   · m3u —— 标准的 #EXTM3U / #EXTINF:-1 tvg-name="..." group-title="...",显示名
 *   · txt —— 国内常见的「分组名,#genre#」开头，随后每行「频道名,地址」
 * type 字段只能当提示，实际以内容判断（配置写错了也能用）。
 */

export interface RawChannel {
  name: string
  url: string
  group: string
  logo?: string
}

/** 能直接当播放地址的写法（huya:// 与 douyin:// 是房间号，播放前才换成真地址） */
const ADDRESS_RE = /^(https?|rtmp|rtsp|rtp|udp|file|huya|douyin):\/\//i

/**
 * 分组名归一：去除不同用户清单中常见的装饰符，合并含义相同的分组名称。
 */
function stripDecorator(raw: string): string {
  return raw
    .replace(/^[\s•·・*\-—]+/, '')
    .replace(/[「」【】《》[\]（）()]/g, '')
    .trim()
}

const GROUP_ALIAS: Array<{ re: RegExp; name: string }> = [
  { re: /^游戏/, name: '游戏赛事' },
  { re: /^影视/, name: '影视轮播' },
  { re: /^咪咕/, name: '咪咕移动' }
]

function normalizeGroup(raw: string): string {
  const name = stripDecorator(raw)
  if (!name) return '其它'
  if (/^(未分组|其他|其它|默认|default|undefined|null)$/i.test(name)) return '其它'
  for (const alias of GROUP_ALIAS) if (alias.re.test(name)) return alias.name
  return name
}

/** 从 M3U 头部的 x-tvg-url / url-tvg / tvg-url 提取 EPG 地址 */
export function extractM3uEpgUrls(text: string): string[] {
  const line = String(text || '')
    .split(/\r?\n/)
    .find((l) => /^#EXTM3U/i.test(l.trim()))
  if (!line) return []
  const out: string[] = []
  const re = /(?:x-tvg-url|url-tvg|tvg-url)\s*=\s*"([^"]+)"/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(line))) {
    for (const part of m[1].split(/[,|]/)) {
      const u = part.trim()
      if (/^https?:\/\//i.test(u) && !out.includes(u)) out.push(u)
    }
  }
  return out
}

export function parseM3u(text: string): RawChannel[] {
  const out: RawChannel[] = []
  let pending: { name: string; group: string; logo?: string } | null = null

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue

    if (line.startsWith('#EXTINF')) {
      // 属性段在冒号之后、第一个逗号之前；逗号之后的才是显示名
      const body = line.slice(line.indexOf(':') + 1)
      const comma = body.lastIndexOf(',')
      const attrs = comma >= 0 ? body.slice(0, comma) : body
      const label = comma >= 0 ? body.slice(comma + 1).trim() : ''
      const pick = (key: string): string => {
        const m = attrs.match(new RegExp(`${key}="([^"]*)"`, 'i'))
        return m ? m[1].trim() : ''
      }
      const name = pick('tvg-name') || label
      pending = {
        name,
        group: pick('group-title'),
        logo: pick('tvg-logo') || undefined
      }
      continue
    }

    if (line.startsWith('#')) continue

    if (pending) {
      out.push({
        name: pending.name || line,
        url: line,
        group: normalizeGroup(pending.group),
        logo: pending.logo
      })
      pending = null
    }
  }
  return out.filter((c) => c.url && c.name)
}

export function parseTxt(text: string): RawChannel[] {
  const out: RawChannel[] = []
  let group = '其它'

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('//')) continue

    // 「央视频道,#genre#」——#genre# 也可能写成 #genre 或 #类型#
    if (/#genre#?/i.test(line)) {
      group = normalizeGroup(line.split(',')[0])
      continue
    }
    if (line.startsWith('#')) continue

    const idx = line.indexOf(',')
    if (idx <= 0) continue
    const name = line.slice(0, idx).trim()
    const url = line.slice(idx + 1).trim()
    // 有些 txt 会把一堆地址塞在同一行，用 # 分隔
    if (!url) continue
    if (ADDRESS_RE.test(url)) {
      out.push({ name, url, group })
      continue
    }
    for (const piece of url.split('#')) {
      const one = piece.trim()
      if (one) out.push({ name, url: one, group })
    }
  }
  return out
}

/** 按内容判断格式：有 #EXTM3U / #EXTINF 就是 m3u，其余当 txt */
export function parseLiveContent(text: string): RawChannel[] {
  return /#EXTM3U|#EXTINF/i.test(text) ? parseM3u(text) : parseTxt(text)
}

export async function readSourceText(url: string, timeout: number): Promise<string> {
  if (isHttpUrl(url)) return fetchText(url, { timeout })
  // 本地文件：支持 file:/// 与 Windows 盘符路径
  const path = url.replace(/^file:\/\/\/?/i, '')
  return readFile(decodeURIComponent(path), 'utf8')
}

async function readSource(source: { url: string }, timeout: number): Promise<string> {
  return readSourceText(source.url, timeout)
}

/** 合并同一频道的多条线路：同名频道收成一张卡，卡上列出来自哪些源 */
function mergeChannels(raw: Array<RawChannel & { source: string; sourceId?: string }>): LiveGroupEntry[] {
  const byName = new Map<string, LiveGroupEntry['channels'][number]>()

  for (const ch of raw) {
    const key = ch.name
    const hit = byName.get(key)
    if (hit) {
      if (!hit.urls.some((u) => u.url === ch.url)) {
        hit.urls.push({ url: ch.url, source: ch.source, ...(ch.sourceId ? { sourceId: ch.sourceId } : {}) })
      }
      if (!hit.logo && ch.logo) hit.logo = ch.logo
      continue
    }
    byName.set(key, {
      name: ch.name,
      group: ch.group,
      logo: ch.logo,
      urls: [{ url: ch.url, source: ch.source, ...(ch.sourceId ? { sourceId: ch.sourceId } : {}) }]
    })
  }

  const groups = new Map<string, LiveGroupEntry>()
  for (const ch of byName.values()) {
    let g = groups.get(ch.group)
    if (!g) {
      g = { name: ch.group, channels: [] }
      groups.set(ch.group, g)
    }
    g.channels.push(ch)
  }
  for (const g of groups.values()) g.channels.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))

  // 「其它」永远排最后，其余按频道数从多到少
  return [...groups.values()].sort((a, b) => {
    if (a.name === '其它') return 1
    if (b.name === '其它') return -1
    return b.channels.length - a.channels.length || a.name.localeCompare(b.name, 'zh-CN')
  })
}

export interface CollectedLiveSource {
  id: string
  name: string
  url: string
  configSourceId?: string
  configSourceName?: string
}

function hashLiveUrl(url: string): string {
  let hash = 2166136261
  for (let i = 0; i < url.length; i++) {
    hash ^= url.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(36)
}

/** 从所有启用配置源里收集 lives，并去重 */
export function collectLiveSources(parsed: ParsedConfig[]): CollectedLiveSource[] {
  const seen = new Set<string>()
  const out: CollectedLiveSource[] = []
  for (const config of parsed) {
    for (const live of config.lives) {
      const url = (live.url ?? '').trim()
      if (!url || seen.has(url)) continue
      seen.add(url)
      out.push({
        id: `config:${config.sourceId ?? 'unknown'}:${hashLiveUrl(url)}`,
        name: live.name || url,
        url,
        configSourceId: config.sourceId,
        configSourceName: config.name
      })
    }
  }
  return out
}

let cache: { at: number; result: LiveResult } | null = null
const TTL = 10 * 60 * 1000
/** 换一次配置源就 +1，用来认出「还在飞的那次加载」属于上一套源 */
let generation = 0

/**
 * 动态直播订阅的频道来源，由主进程启动时注入。
 * 这里不直接 import 订阅服务：订阅服务要复用本文件的 m3u/txt 解析器，
 * 反向 import 会成环。注入后订阅刷新成功也能顺手作废这份缓存。
 */
export interface SubscriptionSnapshot {
  channels: Array<RawChannel & { source: string; sourceId?: string }>
  sources: LiveSourceStat[]
  epgUrls?: string[]
}
let subscriptionProvider: (() => Promise<SubscriptionSnapshot>) | null = null

export function setSubscriptionProvider(fn: (() => Promise<SubscriptionSnapshot>) | null): void {
  subscriptionProvider = fn
  cache = null
}

/** 收藏直播源的频道来源，由主进程启动时注入（回环依赖同订阅服务） */
export interface FavoriteProviderSnapshot {
  channels: Array<{ name: string; url: string; group: string; logo?: string; source: string; sourceId: string }>
  sources: LiveSourceStat[]
}
let favoriteProvider: (() => Promise<FavoriteProviderSnapshot>) | null = null

export function setFavoriteProvider(fn: (() => Promise<FavoriteProviderSnapshot>) | null): void {
  favoriteProvider = fn
  cache = null
}

export function clearLiveCache(): void {
  cache = null
  // 光清 cache 不够：很可能正好有一次 loadLive 还在飞，它跑完会把**上一个源**
  // 的结果写回 cache。表现成「同步完新订阅再进电视直播，看到的还是旧分组」，
  // 而且只在换源和首次加载撞上时才复现（自检第一次跑必挂就是这么来的）。
  generation++
}

export async function loadLive(force = false): Promise<LiveResult> {
  if (!force && cache && Date.now() - cache.at < TTL) return cache.result

  const gen = generation

  const list = await listSources()
  const parsed: ParsedConfig[] = []
  for (const s of list) {
    if (!s.enabled) continue
    const p = getParsed(s.id)
    // 用用户给配置源起的名字展示归属，避免同仓配置名与实际源名不一致
    if (p) parsed.push({ ...p, sourceId: s.id, name: s.name })
  }
  const sources = collectLiveSources(parsed)

  const settings = await getSettings()
  const disabledUrls = new Set(settings.liveDisabledSourceUrls ?? [])
  const removedUrls = new Set(settings.liveRemovedSourceUrls ?? [])
  const meta = settings.liveSourceMeta ?? {}
  const customName = (id: string, fallback: string): string => meta[id]?.name?.trim() || fallback
  const stats: LiveSourceStat[] = []
  const epgUrls = new Set<string>()
  for (const config of parsed) {
    for (const live of config.lives) {
      const epg = String(live.epg ?? '').trim()
      if (/^https?:\/\//i.test(epg)) epgUrls.add(epg)
    }
  }
  const all: Array<RawChannel & { source: string; sourceId?: string }> = []
  /** 拉取失败的配置源直播源，自动清理掉，避免每次进入都显示一堆失效源 */
  const autoRemovedUrls: string[] = []

  // 用户自己添加的动态直播订阅（软件不内置任何源）
  if (subscriptionProvider) {
    try {
      const snap = await subscriptionProvider()
      for (const ch of snap.channels) {
        all.push({ ...ch, source: ch.sourceId ? customName(ch.sourceId, ch.source) : ch.source })
      }
      for (const s of snap.sources) stats.push({ ...s, name: customName(s.id, s.name) })
      for (const u of snap.epgUrls ?? []) epgUrls.add(u)
    } catch (err) {
      console.warn('[live] 读取动态订阅频道失败', err)
    }
  }

  // 用户收藏的直播源：频道快照独立保存，切换或删除配置源都不会丢失
  if (favoriteProvider) {
    try {
      const snap = await favoriteProvider()
      for (const ch of snap.channels) {
        all.push({ ...ch, source: ch.sourceId ? customName(ch.sourceId, ch.source) : ch.source })
      }
      for (const s of snap.sources) stats.push({ ...s, name: customName(s.id, s.name) })
    } catch (err) {
      console.warn('[live] 读取收藏直播源失败', err)
    }
  }

  await Promise.all(
    sources.map(async (source) => {
      // 用户手动删除或此前失败自动清理掉的源，不再拉取、不再展示
      if (removedUrls.has(source.url)) return
      const name = customName(source.id, source.name)
      const base = {
        id: source.id,
        name,
        url: source.url,
        kind: 'config' as const,
        configSourceId: source.configSourceId,
        configSourceName: source.configSourceName
      }
      if (disabledUrls.has(source.url)) {
        stats.push({ ...base, channels: 0, disabled: true })
        return
      }
      try {
        const text = await readSource(source, settings.timeout)
        for (const u of extractM3uEpgUrls(text)) epgUrls.add(u)
        const channels = parseLiveContent(text)
        if (!channels.length) {
          autoRemovedUrls.push(source.url)
          return
        }
        for (const ch of channels) all.push({ ...ch, source: name, sourceId: source.id })
        stats.push({ ...base, channels: channels.length })
      } catch {
        autoRemovedUrls.push(source.url)
      }
    })
  )

  // 拉取失败即自动删除：持久化到已移除列表，下次进直播页不会再出现
  if (autoRemovedUrls.length) {
    const merged = [...new Set([...removedUrls, ...autoRemovedUrls])]
    await saveSettings({ liveRemovedSourceUrls: merged })
    for (const url of autoRemovedUrls) removedUrls.add(url)
  }

  const groups = mergeChannels(all)
  // 按源分组的频道快照：收藏 / 动态订阅 / 配置源直播源都带上原始频道，供分享页任意勾选
  const snapMap = new Map<string, LiveSourceSnapshot>()
  for (const ch of all) {
    const sid = ch.sourceId || ch.source
    let snap = snapMap.get(sid)
    if (!snap) {
      snap = {
        id: sid,
        name: ch.source || sid,
        url: '',
        channels: []
      }
      snapMap.set(sid, snap)
    }
    snap.channels.push({
      name: ch.name,
      url: ch.url,
      group: ch.group,
      ...(ch.logo ? { logo: ch.logo } : {})
    })
  }
  const statById = new Map(stats.map((s) => [s.id, s]))
  const sourceSnapshots: LiveSourceSnapshot[] = []
  for (const [sid, snap] of snapMap) {
    const stat = statById.get(sid)
    if (!stat || !snap.channels.length) continue
    sourceSnapshots.push({
      id: sid,
      name: stat.name,
      url: stat.url,
      ...(meta[sid]?.note?.trim() ? { note: meta[sid].note.trim() } : {}),
      ...(stat.kind ? { kind: stat.kind } : {}),
      channels: snap.channels
    })
  }
  const result: LiveResult = {
    groups,
    total: all.length,
    sources: stats,
    sourceSnapshots,
    removedSourceUrls: [...removedUrls],
    ...(epgUrls.size ? { epgUrls: [...epgUrls] } : {})
  }
  // 期间换过配置源就说明这份结果已经过期了，别写回缓存 —— 照旧把本次结果
  // 返回给调用方（它要的就是当下这一次），但不让它污染下一次。
  if (gen === generation) cache = { at: Date.now(), result }
  if (epgUrls.size) prefetchEpg([...epgUrls])
  return result
}
