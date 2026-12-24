import { randomUUID } from 'node:crypto'
import type { SiteFavorite, SiteType } from '@shared/types'
import { readStore, writeStore } from './store'

/**
 * 收藏影视站点：保存站点关键配置（key / name / type / api / header 等）。
 * 与配置源分开存放，因此切换或移除配置源后，收藏的站点依然可复用与分享。
 */

const LIST_KEY = 'site-favorites'

let onChange: (() => void) | null = null

export function setSiteFavoriteChangeHandler(fn: (() => void) | null): void {
  onChange = fn
}

/** 站点内容指纹：同一 key + api 视为同一个站点 */
export function siteFavoriteFingerprint(f: Pick<SiteFavorite, 'key' | 'api'>): string {
  return `${f.key}::${f.api}`
}

async function list(): Promise<SiteFavorite[]> {
  const data = await readStore<SiteFavorite[]>(LIST_KEY, [])
  return Array.isArray(data) ? data.map((f) => ({ ...f })) : []
}

async function write(items: SiteFavorite[]): Promise<void> {
  writeStore(LIST_KEY, items)
  onChange?.()
}

export async function listSiteFavorites(): Promise<SiteFavorite[]> {
  return list()
}

/**
 * 收藏站点；若同指纹站点已收藏，则更新其名称/备注/来源信息而不重复添加。
 */
export async function addSiteFavorite(input: {
  key: string
  name: string
  type: SiteType
  api: string
  sourceName?: string
  header?: Record<string, string>
  ext?: string
  spiderJar?: string
  note?: string
}): Promise<SiteFavorite> {
  const items = await list()
  const fp = siteFavoriteFingerprint(input)
  const existing = items.find((f) => siteFavoriteFingerprint(f) === fp)
  if (existing) {
    const next: SiteFavorite = {
      ...existing,
      name: input.name.trim() || existing.name,
      ...(input.sourceName ? { sourceName: input.sourceName } : {}),
      ...(input.header ? { header: input.header } : {}),
      ...(input.ext ? { ext: input.ext } : {}),
      ...(input.spiderJar ? { spiderJar: input.spiderJar } : {}),
      ...(input.note !== undefined
        ? input.note.trim()
          ? { note: input.note.trim() }
          : { note: undefined }
        : {})
    }
    if (!next.note) delete next.note
    items[items.indexOf(existing)] = next
    await write(items)
    return next
  }
  const fav: SiteFavorite = {
    id: randomUUID(),
    key: input.key,
    name: input.name.trim() || input.key,
    type: input.type,
    api: input.api,
    ...(input.sourceName ? { sourceName: input.sourceName } : {}),
    ...(input.header ? { header: input.header } : {}),
    ...(input.ext ? { ext: input.ext } : {}),
    ...(input.spiderJar ? { spiderJar: input.spiderJar } : {}),
    ...(input.note?.trim() ? { note: input.note.trim() } : {}),
    addedAt: Date.now()
  }
  await write([...items, fav])
  return fav
}

export async function updateSiteFavorite(
  id: string,
  patch: Partial<Pick<SiteFavorite, 'name' | 'note'>>
): Promise<SiteFavorite | null> {
  const items = await list()
  const idx = items.findIndex((f) => f.id === id)
  if (idx < 0) return null
  const next: SiteFavorite = { ...items[idx] }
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

export async function removeSiteFavorite(id: string): Promise<void> {
  const items = await list()
  await write(items.filter((f) => f.id !== id))
}
