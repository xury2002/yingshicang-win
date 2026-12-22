import type { NetdiskProviderId } from '@shared/types'
import type { NetdiskProvider, ShareRef } from './types'

function createPlaceholderProvider(
  id: NetdiskProviderId,
  name: string,
  sharePattern: RegExp
): NetdiskProvider {
  const notReady = async (): Promise<never> => {
    throw new Error(`${name}暂未开放，已预留扩展接口`)
  }
  return {
    id,
    name,
    supported: false,
    matchShareUrl(url: string): ShareRef | null {
      const m = sharePattern.exec(url)
      if (!m) return null
      return { provider: id, shareId: m[1], shareUrl: url }
    },
    startQrLogin: notReady,
    pollQrLogin: notReady,
    loginWithManual: notReady,
    checkStatus: notReady,
    listShareFiles: notReady,
    resolvePlay: notReady,
    async cleanupCache() {
      return { removedIds: [], errors: [] }
    }
  }
}

export const tianyiProvider = createPlaceholderProvider(
  'tianyi',
  '天翼云盘',
  /https?:\/\/cloud\.189\.cn\/(?:t|web\/share)\/?([a-zA-Z0-9_-]+)/i
)

export const pan115Provider = createPlaceholderProvider(
  'pan115',
  '115 网盘',
  /https?:\/\/(?:115|115cdn)\.com\/s\/([a-zA-Z0-9]+)/i
)
