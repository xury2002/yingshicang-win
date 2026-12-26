/** 站点名的展示与配色：把「👽️┆玩偶┆4K」这类名字整理成爆米花卡片角标的「玩偶 | 4K」形式 */

const EMOJI_RE = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}\u{20E3}\u{2190}-\u{21FF}\u{2B00}-\u{2BFF}]/gu

export function shortSiteName(name: string): string {
  const cleaned = (name ?? '').replace(EMOJI_RE, '').trim()
  if (!cleaned) return '片源'
  const parts = cleaned
    .split(/[┆|｜·•/]+/)
    .map((p) => p.trim())
    .filter(Boolean)
  if (!parts.length) return cleaned
  return parts.join(' | ')
}

const PALETTE = [
  '#2f9bff',
  '#f59e0b',
  '#22c55e',
  '#ec4899',
  '#8b5cf6',
  '#14b8a6',
  '#ef4444',
  '#3b82f6',
  '#e879f9',
  '#f97316'
]

export function siteColor(key: string): string {
  let h = 0
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0
  return PALETTE[h % PALETTE.length]
}
