import type { NetdiskAccountStatus, NetdiskProviderId } from '@shared/types'
import { readStore, writeStore } from '../store'
import type { CacheLedgerEntry, NetdiskStoreData, StoredNetdiskAccount } from './types'

const STORE_NAME = 'netdisk'

const DEFAULT_DATA: NetdiskStoreData = {
  accounts: {},
  cacheFiles: []
}

export async function readNetdiskStore(): Promise<NetdiskStoreData> {
  const data = await readStore<NetdiskStoreData>(STORE_NAME, DEFAULT_DATA)
  return {
    accounts: data?.accounts && typeof data.accounts === 'object' ? data.accounts : {},
    cacheFiles: Array.isArray(data?.cacheFiles) ? data.cacheFiles : []
  }
}

export async function getAccount(provider: NetdiskProviderId): Promise<StoredNetdiskAccount | undefined> {
  const data = await readNetdiskStore()
  return data.accounts[provider]
}

export async function saveAccount(account: StoredNetdiskAccount): Promise<void> {
  const data = await readNetdiskStore()
  data.accounts[account.provider] = account
  writeStore(STORE_NAME, data)
}

export async function updateAccount(
  provider: NetdiskProviderId,
  patch: Partial<StoredNetdiskAccount>
): Promise<StoredNetdiskAccount | undefined> {
  const data = await readNetdiskStore()
  const cur = data.accounts[provider]
  if (!cur) return undefined
  const next = { ...cur, ...patch, provider }
  data.accounts[provider] = next
  writeStore(STORE_NAME, data)
  return next
}

export async function removeAccount(provider: NetdiskProviderId): Promise<void> {
  const data = await readNetdiskStore()
  delete data.accounts[provider]
  data.cacheFiles = data.cacheFiles.filter((f) => f.provider !== provider)
  writeStore(STORE_NAME, data)
}

export async function getCacheLedger(provider?: NetdiskProviderId): Promise<CacheLedgerEntry[]> {
  const data = await readNetdiskStore()
  return provider ? data.cacheFiles.filter((f) => f.provider === provider) : data.cacheFiles
}

export async function recordCacheEntry(entry: CacheLedgerEntry): Promise<void> {
  const data = await readNetdiskStore()
  const filtered = data.cacheFiles.filter(
    (f) => !(f.provider === entry.provider && f.fileId === entry.fileId)
  )
  filtered.push(entry)
  data.cacheFiles = filtered
  writeStore(STORE_NAME, data)
}

export async function removeCacheEntries(provider: NetdiskProviderId, fileIds: string[]): Promise<void> {
  if (!fileIds.length) return
  const drop = new Set(fileIds)
  const data = await readNetdiskStore()
  data.cacheFiles = data.cacheFiles.filter((f) => !(f.provider === provider && drop.has(f.fileId)))
  writeStore(STORE_NAME, data)
}

function maskSecret(secret?: string): string | undefined {
  const s = (secret ?? '').trim()
  if (!s) return undefined
  if (s.length <= 8) return '已配置（****）'
  return `已配置（...${s.slice(-4)}）`
}

export function toPublicAccountStatus(
  provider: NetdiskProviderId,
  name: string,
  supported: boolean,
  account: StoredNetdiskAccount | undefined,
  cacheFileCount: number,
  cacheDirName: string,
  error?: string
): NetdiskAccountStatus {
  const hasCred = Boolean(account?.cookie || account?.refreshToken)
  return {
    provider,
    name,
    supported,
    loggedIn: hasCred && !account?.expired,
    expired: Boolean(account?.expired),
    nickname: account?.nickname,
    usedBytes: account?.usedBytes,
    totalBytes: account?.totalBytes,
    vipType: account?.vipType,
    credentialHint: maskSecret(account?.cookie ?? account?.refreshToken),
    cacheDirName,
    cacheFileCount,
    checkedAt: account?.checkedAt,
    error
  }
}
