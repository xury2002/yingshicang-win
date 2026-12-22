import type {
  LiveNearbyChannel,
  LiveNearbyProvider,
  LiveNearbyResult
} from '@shared/types'
import { PROVINCE_PINYIN } from '@shared/liveProvinces'
import { fetchText } from './http'
import { parseM3u } from './live'

/**
 * 周边运营商直播：按 IP 定位省份与运营商，自动从 CHINA-IPTV 分省单播清单
 * 拉取对应省份 / 运营商的最新直播链接。
 *
 * 数据来源：xisohi/CHINA-IPTV（Unicast/<省拼音>/<telecom|unicom|mobile>.txt）
 * 多通道回退：jsDelivr CDN → gh-proxy → GitHub API，避免单一 raw 域名被墙。
 * 省份拼音映射内置在代码里，无需联网即可确定目标文件。
 */

const PROVIDER_RE: Record<LiveNearbyProvider, RegExp> = {
  telecom: /电信|china\s*telecom|\bct\b/i,
  unicom: /联通|china\s*unicom|\bcu\b/i,
  mobile: /移动|china\s*mobile|\bcm\b/i
}

const PROVIDER_LABEL: Record<LiveNearbyProvider, string> = {
  telecom: '电信',
  unicom: '联通',
  mobile: '移动'
}

/** 全国公开清单：当定位省份无对应源或用户手动选择「全国」时使用 */
const PUBLIC_SOURCES = [
  'https://guovin.github.io/iptv-api/result.m3u',
  'https://guovin.github.io/iptv-api/ipv4.m3u',
  'https://dahaili.cn/TXT/CDDX2026IPTV.txt',
  'https://dahaili.cn/TXT/juw.txt',
  'https://dahaili.cn/TXT/tv.m3u'
]

interface Located {
  label: string
  province: string
  provinceKey: string
  detectedProvider: LiveNearbyProvider | null
}

function matchProvider(text: string): LiveNearbyProvider | null {
  for (const key of ['telecom', 'unicom', 'mobile'] as LiveNearbyProvider[]) {
    if (PROVIDER_RE[key].test(text)) return key
  }
  return null
}

function matchProvince(text: string): { province: string; provinceKey: string } | null {
  for (const [name, key] of Object.entries(PROVINCE_PINYIN)) {
    if (text.includes(name)) return { province: name, provinceKey: key }
  }
  return null
}

async function detectLocation(): Promise<Located> {
  const attempts: Array<() => Promise<Located>> = [
    async () => {
      const json = JSON.parse(await fetchText('https://myip.ipip.net/json', { timeout: 8 }))
      const parts: string[] = Array.isArray(json?.data?.location) ? json.data.location : []
      const label = parts.filter(Boolean).join(' ')
      const provinceHit = matchProvince(parts.join(''))
      const provider = matchProvider(parts.join(''))
      return {
        label: label || '未定位',
        province: provinceHit?.province ?? '',
        provinceKey: provinceHit?.provinceKey ?? '',
        detectedProvider: provider
      }
    },
    async () => {
      const json = JSON.parse(await fetchText('https://ipapi.co/json/', { timeout: 8 }))
      const text = `${json?.region ?? ''}${json?.city ?? ''}`
      const provinceHit = matchProvince(text)
      return {
        label: text || '未定位',
        province: provinceHit?.province ?? '',
        provinceKey: provinceHit?.provinceKey ?? '',
        detectedProvider: matchProvider(`${json?.org ?? ''} ${json?.isp ?? ''}`)
      }
    }
  ]
  for (const attempt of attempts) {
    try {
      const located = await attempt()
      if (located.label && located.label !== '未定位') return located
    } catch {
      // 换下一个定位接口
    }
  }
  return { label: '未定位', province: '', provinceKey: '', detectedProvider: null }
}

/** 从多个 CDN 通道拉取同一份分省清单，任一成功即返回 */
async function fetchProvinceList(provinceKey: string, provider: LiveNearbyProvider): Promise<string> {
  const path = `Unicast/${provinceKey}/${provider}.txt`
  const urls = [
    `https://cdn.jsdelivr.net/gh/xisohi/CHINA-IPTV@main/${path}`,
    `https://gh-proxy.com/https://raw.githubusercontent.com/xisohi/CHINA-IPTV/main/${path}`,
    `https://api.github.com/repos/xisohi/CHINA-IPTV/contents/${path}`
  ]
  let lastError = ''
  for (const url of urls) {
    try {
      const text = await fetchText(url, { timeout: 20 })
      if (url.includes('api.github.com')) {
        const json = JSON.parse(text) as { content?: string; encoding?: string }
        if (json.content && json.encoding === 'base64') {
          return Buffer.from(json.content.replace(/\s/g, ''), 'base64').toString('utf8')
        }
        throw new Error('GitHub API 未返回文件内容')
      }
      return text
    } catch (err) {
      lastError = (err as Error).message
    }
  }
  throw new Error(lastError || '所有下载通道均失败')
}

/**
 * 解析 CHINA-IPTV 的分省 txt：
 *   「分组名,#genre#」切换当前分组
 *   「频道名,http://...,...」第一个逗号前是频道名，第二个字段是主播放地址
 * 频道行没有地址（空模板占位）时自动跳过。
 */
function parseProvinceTxt(text: string, source: string): LiveNearbyChannel[] {
  const out: LiveNearbyChannel[] = []
  let group = '运营商直播'
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    if (line.endsWith('#genre#')) {
      group = line.replace(/#genre#\s*$/, '').replace(/,+$/, '').trim() || '运营商直播'
      continue
    }
    const comma = line.indexOf(',')
    if (comma < 1) continue
    const name = line.slice(0, comma).trim()
    const rest = line.slice(comma + 1)
    const url = rest.split(',')[0].trim()
    if (!name || !/^(https?|rtmp|rtsp):\/\//i.test(url)) continue
    out.push({ name, group, url, source })
  }
  return out
}

function parseGenericTxt(text: string, source: string): LiveNearbyChannel[] {
  const out: LiveNearbyChannel[] = []
  let group = '运营商直播'
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    if (line.endsWith('#genre#')) {
      group = line.replace(/#genre#\s*$/, '').replace(/,+$/, '').trim() || '运营商直播'
      continue
    }
    const parts = line.split(',').map((p) => p.trim())
    const urlIdx = parts.findIndex((p) => /^(https?|rtmp|rtsp|rtp|udp):\/\//i.test(p))
    if (urlIdx < 1) continue
    out.push({
      name: parts[urlIdx - 1],
      group: parts[urlIdx + 1] && !parts[urlIdx + 1].includes('=') ? parts[urlIdx + 1] : group,
      url: parts[urlIdx],
      source
    })
  }
  return out
}

/**
 * @param provider 运营商
 * @param provinceKey 指定省份拼音；'auto' / 空 = 按 IP 定位；'public' = 全国公开清单
 * @param extraSources 用户补充的自定义清单地址
 */
export async function searchNearbyLive(
  provider: LiveNearbyProvider,
  provinceKey = 'auto',
  extraSources: string[] = []
): Promise<LiveNearbyResult> {
  const located = await detectLocation()
  const key = provinceKey === 'auto' || !provinceKey ? located.provinceKey : provinceKey
  const province = key && key !== 'public'
    ? Object.entries(PROVINCE_PINYIN).find(([, v]) => v === key)?.[0] ?? located.province
    : ''
  const label = PROVIDER_LABEL[provider] ?? '电信'

  const found: LiveNearbyChannel[] = []
  const seen = new Set<string>()
  const errors: string[] = []
  let scannedSources = 0
  let sourceLabel = ''
  let useProvinceSource = Boolean(key && key !== 'public')

  // 1) 优先按省份 + 运营商拉内置分省清单
  if (useProvinceSource) {
    const source = `CHINA-IPTV/${key}/${provider}.txt`
    try {
      const text = await fetchProvinceList(key, provider)
      scannedSources++
      const list = parseProvinceTxt(text, source)
      for (const item of list) {
        if (seen.has(item.url)) continue
        seen.add(item.url)
        found.push(item)
      }
      sourceLabel = `${province}${label} · CHINA-IPTV 单播`
    } catch (err) {
      errors.push(`分省源 ${source}：${(err as Error).message}`)
      useProvinceSource = false
    }
  }

  // 2) 分省源无内容或不可用，回退到全国公开清单按运营商关键词过滤
  if (!found.length) {
    const re = PROVIDER_RE[provider] ?? PROVIDER_RE.telecom
    await Promise.all(
      PUBLIC_SOURCES.map(async (source) => {
        try {
          const text = await fetchText(source, { timeout: 20 })
          scannedSources++
          const list = /#EXTM3U/i.test(text)
            ? parseM3u(text).map((c) => ({ name: c.name, group: c.group, url: c.url, source }))
            : parseGenericTxt(text, source)
          for (const item of list) {
            if (!re.test(`${item.group} ${item.name}`)) continue
            if (seen.has(item.url)) continue
            seen.add(item.url)
            found.push(item)
          }
        } catch (err) {
          errors.push(`${source}: ${(err as Error).message}`)
        }
      })
    )
    sourceLabel = `全国公开清单 · ${label}`
  }

  // 3) 用户补充的自定义清单，始终一并扫描
  const custom = extraSources.filter((s) => /^https?:\/\//i.test(s) && !PUBLIC_SOURCES.includes(s))
  if (custom.length) {
    await Promise.all(
      custom.map(async (source) => {
        try {
          const text = await fetchText(source, { timeout: 20 })
          scannedSources++
          const list = /#EXTM3U/i.test(text)
            ? parseM3u(text).map((c) => ({ name: c.name, group: c.group, url: c.url, source }))
            : parseGenericTxt(text, source)
          for (const item of list) {
            if (seen.has(item.url)) continue
            seen.add(item.url)
            found.push(item)
          }
        } catch (err) {
          errors.push(`${source}: ${(err as Error).message}`)
        }
      })
    )
  }

  const channels = found.slice(0, 100)
  return {
    location: located.label,
    province,
    provinceKey: key || 'public',
    detectedProvider: located.detectedProvider,
    provider,
    channels,
    scannedSources,
    sourceLabel,
    error: channels.length
      ? undefined
      : `未找到${province ? `「${province}」` : ''}${label}直播链接（已扫描 ${scannedSources} 个清单，定位：${located.label}）${errors.length ? `。${errors[0]}` : ''}`
  }
}
