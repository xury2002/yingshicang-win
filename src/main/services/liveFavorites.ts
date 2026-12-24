import { randomUUID } from 'node:crypto'
import type { FavoriteChannel, LiveFavorite, LiveSourceStat } from '@shared/types'
import { readStore, writeStore } from './store'
import { parseLiveContent, readSourceText } from './live'

/**
 * 直播源收藏：把用户收藏的可用直播源连同解析出的频道快照一起独立保存。
 * 与配置源、动态订阅分开存放，因此切换或删除配置源都不会让收藏的直播源丢失。
 */

const LIST_KEY = 'live-favorites'

export interface FavoriteSnapshot {
  channels: Array<{ name: string; url: string; group: string; logo?: string; source: string; sourceId: string }>
  sources: LiveSourceStat[]
}

let onChange: (() => void) | null = null

export function setFavoriteChangeHandler(fn: (() => void) | null): void {
  onChange = fn
}

async function list(): Promise<LiveFavorite[]> {
  const data = await readStore<LiveFavorite[]>(LIST_KEY, [])
  return Array.isArray(data) ? data.map((f) => ({ ...f })) : []
}

async function write(list: LiveFavorite[]): Promise<void> {
  writeStore(LIST_KEY, list)
  onChange?.()
}

export async function listFavorites(): Promise<LiveFavorite[]> {
  return list()
}

export async function addFavorite(input: {
  name: string
  note?: string
  url?: string
  originKind?: 'config' | 'subscription'
  channels: FavoriteChannel[]
}): Promise<LiveFavorite> {
  const items = await list()
  const fav: LiveFavorite = {
    id: randomUUID(),
    name: input.name.trim() || '收藏直播源',
    ...(input.note?.trim() ? { note: input.note.trim() } : {}),
    url: (input.url ?? '').trim(),
    ...(input.originKind ? { originKind: input.originKind } : {}),
    channels: input.channels.filter((c) => c.name && c.url),
    addedAt: Date.now()
  }
  await write([...items, fav])
  return fav
}

export async function updateFavorite(
  id: string,
  patch: Partial<Pick<LiveFavorite, 'name' | 'note'>>
): Promise<LiveFavorite | null> {
  const items = await list()
  const idx = items.findIndex((f) => f.id === id)
  if (idx < 0) return null
  const next: LiveFavorite = { ...items[idx] }
  if (typeof patch.name === 'string' && patch.name.trim()) next.name = patch.name.trim()
  if (patch.note !== undefined) {
    const note = patch.note.trim()
    if (note) next.note = note
    else delete next.note
  }
  items[idx] = next
  await write(items)
  return next
}

export async function removeFavorite(id: string): Promise<void> {
  const items = await list()
  await write(items.filter((f) => f.id !== id))
}

/** 重新拉取收藏源地址并更新频道快照；失败时保留旧快照 */
export async function refreshFavorite(id: string): Promise<LiveFavorite | null> {
  const items = await list()
  const idx = items.findIndex((f) => f.id === id)
  if (idx < 0) return null
  const fav = items[idx]
  if (!fav.url) return fav
  try {
    const text = await readSourceText(fav.url, 20)
    const channels = parseLiveContent(text)
    if (!channels.length) return fav
    const next: LiveFavorite = {
      ...fav,
      channels: channels.map((c) => ({ name: c.name, url: c.url, group: c.group, ...(c.logo ? { logo: c.logo } : {}) }))
    }
    items[idx] = next
    await write(items)
    return next
  } catch {
    return fav
  }
}

/** 把收藏的频道与统计交给 live.ts，与配置源、动态订阅一起聚合、测速、排序 */
export async function favoriteSnapshot(): Promise<FavoriteSnapshot> {
  const favs = await list()
  const channels: FavoriteSnapshot['channels'] = []
  const sources: LiveSourceStat[] = []
  for (const fav of favs) {
    const sourceId = `favorite:${fav.id}`
    for (const ch of fav.channels) {
      channels.push({ ...ch, source: fav.name, sourceId })
    }
    sources.push({
      id: sourceId,
      name: fav.name,
      url: fav.url,
      kind: 'favorite',
      favoriteId: fav.id,
      channels: fav.channels.length
    })
  }
  return { channels, sources }
}
