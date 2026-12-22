// 端到端验证：通过 CDP 驱动真实 Electron 应用，导入摸鱼儿配置、同步、搜索、详情、取播放地址
import { setTimeout as sleep } from 'node:timers/promises'

const PORT = process.env.E2E_PORT || '9333'
const CONFIG_URL = process.env.E2E_CONFIG || 'http://www.y456y.com/'

async function findPage() {
  const deadline = Date.now() + 40_000
  let urls = []
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/list`, { signal: AbortSignal.timeout(1500) })
      const targets = (await res.json()).filter((t) => t.type === 'page')
      urls = targets.map((t) => t.url)
      const page = targets.find((t) => t.url.includes('index.html'))
      if (page?.webSocketDebuggerUrl) return page
    } catch {
      // wait
    }
    await sleep(300)
  }
  throw new Error('page not found: ' + urls.join(', '))
}

const page = await findPage()
console.log('page:', page.url.slice(0, 100))
const ws = new WebSocket(page.webSocketDebuggerUrl)
let seq = 0
const pending = new Map()
ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(ev.data)
  const p = pending.get(msg.id)
  if (!p) return
  pending.delete(msg.id)
  msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result)
})
await new Promise((resolve, reject) => {
  ws.addEventListener('open', resolve, { once: true })
  ws.addEventListener('error', reject, { once: true })
})

function send(method, params = {}) {
  const id = ++seq
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error('CDP timeout ' + method))
    }, 180_000)
    pending.set(id, {
      resolve: (v) => {
        clearTimeout(timer)
        resolve(v)
      },
      reject: (e) => {
        clearTimeout(timer)
        reject(e)
      }
    })
    ws.send(JSON.stringify({ id, method, params }))
  })
}

async function evalJs(expression) {
  const res = await send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true
  })
  if (res.exceptionDetails) {
    throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text)
  }
  return res.result?.value
}

const out = {}

// 1. 添加并同步摸鱼儿配置源
out.source = await evalJs(`(async () => {
  const list = await window.api.sources.list()
  let src = list.find(s => s.url.includes('y456y.com') || s.name.includes('摸鱼儿'))
  if (!src) src = await window.api.sources.add({ name: '摸鱼儿', url: ${JSON.stringify(CONFIG_URL)} })
  const synced = await window.api.sources.sync(src.id)
  return { id: synced.id, error: synced.error ?? null, siteCount: synced.siteCount, liveCount: synced.liveCount,
           warehouses: synced.warehouses?.length ?? 0, activeWarehouse: synced.activeWarehouse ?? null }
})()`)
console.log('1) source synced:', JSON.stringify(out.source))
if (out.source.error) process.exit(1)

// 2. 站点类型统计
out.sites = await evalJs(`(async () => {
  const sites = await window.api.sites.list()
  const byType = {}
  let unsupported = 0
  const jarSites = []
  for (const s of sites) {
    byType[s.type] = (byType[s.type] || 0) + 1
    if (s.unsupported) unsupported++
    if (s.type === 'csp_jar') jarSites.push({ key: s.key, name: s.name, api: s.api, hasJar: Boolean(s.spiderJar), searchable: s.searchable })
  }
  return { total: sites.length, byType, unsupported, jarSites: jarSites.slice(0, 6),
    wogg: sites.filter(s => /wogg/i.test(s.key + s.api)).map(s => ({ key: s.key, name: s.name, type: s.type, template: s.spiderTemplate, sites: s.sites, unsupported: s.unsupported ?? null })) }
})()`)
console.log('2) sites:', JSON.stringify(out.sites, null, 1).slice(0, 1500))

// 3. 搜索：拼图（csp_NiuLai 虫包）+ 玩偶（原生 wogg）
out.search = await evalJs(`(async () => {
  const sites = await window.api.sites.list()
  const pick = (re) => sites.find(s => re.test(s.key + ' ' + s.api + ' ' + s.name))
  const targets = [pick(/拼图|NiuLai/i), pick(/Wogg/i)].filter(Boolean)
  const res = await window.api.search.run('仙逆', { sites: targets.map(s => s.key), limitPerSite: 5 })
  return { ms: res.ms, results: res.results.map(r => ({ site: r.siteName, key: r.siteKey, ok: r.ok, ms: r.ms, msg: r.message, n: r.list.length, first: r.list[0] ? { id: r.list[0].vod_id, name: r.list[0].vod_name, pic: r.list[0].vod_pic } : null })) }
})()`)
console.log('3) search:', JSON.stringify(out.search, null, 1))

// 4. 详情 + 取播放地址：拼图
out.jarDetail = await evalJs(`(async () => {
  const sites = await window.api.sites.list()
  const site = sites.find(s => /拼图|NiuLai/i.test(s.key + ' ' + s.api + ' ' + s.name))
  const res = await window.api.search.run('仙逆', { sites: [site.key], limitPerSite: 3 })
  const vod = res.results[0]?.list?.[0]
  if (!vod) return { error: 'no search result' }
  const d = await window.api.detail.get(site.key, vod.vod_id)
  const line = d.lines[0]
  const ep = line?.episodes?.[0]
  const info = { name: d.vod_name, pic: d.vod_pic, content: (d.vod_content || '').slice(0, 60), lines: d.lines.map(l => ({ name: l.name, eps: l.episodes.length })), firstEp: ep ? { name: ep.name, url: ep.url.slice(0, 80) } : null }
  let play = null
  if (ep) {
    const t0 = Date.now()
    const r = await window.api.parse.resolve(ep.url, { siteKey: site.key, flag: line.name })
    play = { ok: r.ok, ms: Date.now() - t0, parseName: r.parseName, provider: r.provider, url: (r.url || '').slice(0, 160), direct: r.direct, error: r.error ?? null }
  }
  return { info, play }
})()`)
console.log('4) jar detail/play:', JSON.stringify(out.jarDetail, null, 1))

// 5. 玩偶哥哥（原生 wogg 解析）：搜索 + 详情
out.wogg = await evalJs(`(async () => {
  const sites = await window.api.sites.list()
  const site = sites.find(s => /Wogg/i.test(s.key + ' ' + s.api))
  const res = await window.api.search.run('仙逆', { sites: [site.key], limitPerSite: 3 })
  const vod = res.results[0]?.list?.[0]
  const info = { searchOk: res.results[0]?.ok, msg: res.results[0]?.message, vod: vod ? { id: vod.vod_id, name: vod.vod_name } : null }
  if (vod) {
    const d = await window.api.detail.get(site.key, vod.vod_id)
    info.detail = { name: d.vod_name, lines: d.lines.map(l => ({ name: l.name, eps: l.episodes.length, first: l.episodes[0]?.url?.slice(0, 60) })), notices: (d.netdiskNotices || []).map(n => n.message) }
  }
  return info
})()`)
console.log('5) wogg:', JSON.stringify(out.wogg, null, 1))

// 6. companion 状态
out.companion = await evalJs(`window.api.companion.status()`)
console.log('6) companion:', JSON.stringify(out.companion))

ws.close()
console.log('E2E DONE')
process.exit(0)
