// 验证玩偶哥哥播放链路中可自动检查的部分：伴生服务、虫包调用、网盘提示、账号状态
import { setTimeout as sleep } from 'node:timers/promises'

const PORT = process.env.UI_PORT || '9444'

async function findPage() {
  const deadline = Date.now() + 40_000
  let last = []
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/list`, { signal: AbortSignal.timeout(1500) })
      const targets = (await res.json()).filter((t) => t.type === 'page')
      last = targets.map((t) => t.url)
      const page = targets.find((t) => t.url.includes('index.html'))
      if (page?.webSocketDebuggerUrl) return page
    } catch {
      // wait
    }
    await sleep(300)
  }
  throw new Error('page not found: ' + last.join(', '))
}

const page = await findPage()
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
  const res = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
  if (res.exceptionDetails) {
    throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text)
  }
  return res.result?.value
}

const result = await evalJs(`(async () => {
  const out = {}
  out.settings = await window.api.settings.get()
  out.sources = (await window.api.sources.list()).map(s => ({ name: s.name, url: s.url, siteCount: s.siteCount, error: s.error ?? null }))
  out.companion = await window.api.companion.status()
  if (!out.companion.running) out.companion = await window.api.companion.restart()
  out.accounts = await window.api.netdisk.list()

  let sites = await window.api.sites.list()
  const disabledMoyuer = (await window.api.sources.list()).find(s => s.name === '摸鱼儿' && !s.enabled)
  if (disabledMoyuer) {
    await window.api.sources.update(disabledMoyuer.id, { enabled: true })
    await window.api.sources.sync(disabledMoyuer.id)
    sites = await window.api.sites.list()
  }
  if (!sites.length) {
    const src = await window.api.sources.add({ name: '摸鱼儿', url: 'http://www.y456y.com/' })
    await window.api.sources.sync(src.id)
    await window.api.settings.set({ theme: 'dark', accent: '#2fa8ff' })
    sites = await window.api.sites.list()
    out.firstRun = { source: src.name, siteCount: sites.length }
  }
  out.typeStats = sites.reduce((m, s) => { m[String(s.type)] = (m[String(s.type)] || 0) + 1; return m }, {})
  out.cspCandidates = sites.filter(s => s.type === 'csp_jar').slice(0, 12).map(s => ({ key: s.key, api: s.api, name: s.name }))
  const pickCsp = (re) => sites.find(s => s.type === 'csp_jar' && s.enabled && !s.unsupported && re.test(s.key + ' ' + s.api + ' ' + s.name))
  const csp = sites.find(s => s.key === 'ShuangXing') || pickCsp(/.*/)
  if (csp) {
    try {
      const t = await window.api.sites.test(csp.key)
      out.cspTest = { site: csp.name, ok: t.ok, ms: t.ms, message: t.message ?? null }
      const sr = await window.api.search.run('仙逆', { sites: [csp.key], limitPerSite: 3 })
      out.cspSearch = { site: csp.name, ok: sr.results[0]?.ok, n: sr.results[0]?.list?.length ?? 0,
        message: sr.results[0]?.message ?? null }
    } catch (e) {
      out.cspTest = { site: csp.name, error: String(e?.message ?? e) }
    }
  }

  const wogg = sites.find(s => /wogg|玩偶/i.test(s.key + ' ' + s.api + ' ' + s.name))
  out.woggSite = wogg ? { key: wogg.key, name: wogg.name, type: wogg.type, api: wogg.api,
    hasJar: Boolean(wogg.spiderJar), searchable: wogg.searchable } : null
  if (!wogg) return out

  const search = await window.api.search.run('仙逆', { sites: [wogg.key], limitPerSite: 5 })
  const hit = search.results[0]?.list?.[0]
  out.search = { ok: search.results[0]?.ok, ms: search.results[0]?.ms,
    count: search.results[0]?.list?.length ?? 0, message: search.results[0]?.message ?? null,
    first: hit ? { id: hit.vod_id, name: hit.vod_name, pic: hit.vod_pic } : null }
  if (!hit) return out

  const detail = await window.api.detail.get(wogg.key, hit.vod_id)
  out.detail = {
    name: detail.vod_name,
    lines: detail.lines.map(l => ({ name: l.name, episodes: l.episodes.length,
      first: l.episodes[0]?.name ?? null, firstUrl: l.episodes[0]?.url ?? null })),
    notices: detail.netdiskNotices ?? []
  }

  const firstUrl = detail.lines[0]?.episodes?.[0]?.url
  if (firstUrl) {
    try {
      const parsed = await window.api.parse.resolve(firstUrl, { siteKey: wogg.key })
      out.play = {
        parseName: parsed.parseName ?? null,
        direct: parsed.direct ?? null,
        url: parsed.url ? String(parsed.url).slice(0, 260) : null,
        headers: parsed.headers ?? null,
        error: parsed.error ?? null
      }
    } catch (e) {
      out.play = { error: String(e?.message ?? e) }
    }
  }
  return out
})()`)

console.log(JSON.stringify(result, null, 2))
ws.close()
