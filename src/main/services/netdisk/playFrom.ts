const URL_RE = /https?:\/\/[^\s#$]+/g

/**
 * 将苹果CMS/T4 详情接口返回的 vod_play_from 与 vod_play_url 按 $$$ 对位拆组。
 * 若 vod_play_url 不含 $$$ 或分组均未提取到地址，则退化为按地址出现顺序逐个对位线路名。
 * 此处不做网盘识别，非网盘地址由上层过滤跳过。
 */
export function alignPlayUrls(from: string, url: string): Array<{ name: string; urls: string[] }> {
  const rawFrom = String(from ?? '')
  const rawUrl = String(url ?? '')
  const names = rawFrom ? rawFrom.split('$$$').map((s) => s.trim()) : []

  if (rawUrl.includes('$$$')) {
    const groups = rawUrl.split('$$$').map((part, idx) => ({
      name: names[idx] ?? '',
      urls: part.match(URL_RE) ?? []
    }))
    if (groups.some((g) => g.urls.length > 0)) {
      return groups.filter((g) => g.urls.length > 0)
    }
  }

  const flat = rawUrl.match(URL_RE) ?? []
  return flat.map((u, idx) => ({
    name: names[idx] ?? '',
    urls: [u]
  }))
}
