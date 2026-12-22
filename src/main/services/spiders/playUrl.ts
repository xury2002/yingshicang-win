/**
 * 从 spider 返回的播放地址结构里提取真实可播 URL，并解包库内本地代理（如 127.0.0.1:9997/download?url=<b64>）。
 */

const LOCAL_HOST_RE = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])/i

function collectPlayable(v: unknown, out: string[] = [], depth = 0): string[] {
  if (depth > 3) return out
  if (typeof v === 'string') {
    const t = v.trim()
    if (/^(https?:|\/\/)/i.test(t)) out.push(t)
    return out
  }
  if (Array.isArray(v)) {
    for (const x of v) collectPlayable(x, out, depth + 1)
    return out
  }
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>
    collectPlayable(o.url ?? o.playUrl ?? o.play_url ?? '', out, depth + 1)
  }
  return out
}

/**
 * 递归提取可播 URL（支持 string / [清晰度名, 地址, ...] / { url | playUrl | play_url }），
 * 优先返回非回环地址（127.0.0.1 / localhost / [::1]），仅在全部为回环地址时兜底返回第一条。
 */
export function firstPlayable(v: unknown): string {
  const all = collectPlayable(v)
  return all.find((u) => !LOCAL_HOST_RE.test(u)) ?? all[0] ?? ''
}

/**
 * 若 URL 指向回环地址且带 `url` 查询参数，按 base64url 解码；
 * 仅当解码结果以 http(s):// 开头时替换，否则原样返回。
 */
export function unwrapLocalProxy(u: string): string {
  try {
    const parsed = new URL(u)
    if (!/^(127\.0\.0\.1|localhost|\[::1\])$/i.test(parsed.hostname)) return u
    const raw = parsed.searchParams.get('url')
    if (!raw) return u
    const b64 = raw.replace(/-/g, '+').replace(/_/g, '/')
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4)
    const decoded = Buffer.from(padded, 'base64').toString('utf8').trim()
    return /^https?:\/\//i.test(decoded) ? decoded : u
  } catch {
    return u
  }
}
