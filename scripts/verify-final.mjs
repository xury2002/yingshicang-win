// 最终打包版验收：产品名、无时钟、播放信息开关、周边运营商直播、虫包可用性
import { setTimeout as sleep } from 'node:timers/promises'

const PORT = process.env.UI_PORT || '9556'

async function findPage() {
  const deadline = Date.now() + 40_000
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/list`, { signal: AbortSignal.timeout(1500) })
      const targets = (await res.json()).filter((t) => t.type === 'page')
      const page = targets.find((t) => t.url.includes('index.html'))
      if (page?.webSocketDebuggerUrl) return page
    } catch {
      // wait
    }
    await sleep(300)
  }
  throw new Error('page not found')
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
  if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text)
  return res.result?.value
}

await send('Runtime.enable')

const out = {}
out.title = await evalJs('document.title')
out.clockRemoved = await evalJs('!document.querySelector(".ysc-clock")')
out.appReady = await evalJs('Boolean(document.querySelector(".ysc-top"))')
out.pinRemoved = await evalJs('!document.querySelector(".ysc-head-right button, .ysc-head-btn")')

// 确保有配置源与站点
out.sites = await evalJs(`(async () => {
  const sources = await window.api.sources.list()
  if (!sources.some(s => s.name === '摸鱼儿')) {
    const src = await window.api.sources.add({ name: '摸鱼儿', url: 'http://www.y456y.com/' })
    await window.api.sources.sync(src.id)
  }
  const sites = await window.api.sites.list()
  return sites.length
})()`)

// 虫包可用性：主动拉起伴生服务并测试一个 csp_jar 站点
out.companion = await evalJs(`(async () => {
  let st = await window.api.companion.status()
  if (!st.running) st = await window.api.companion.restart()
  const sites = await window.api.sites.list()
  const csp = sites.find(s => s.key === 'ShuangXing' && s.type === 'csp_jar')
  if (!csp) return { running: st.running, site: null }
  const r = await window.api.search.run('仙逆', { sites: [csp.key], limitPerSite: 3 })
  return { running: st.running, site: csp.name, ok: r.results[0]?.ok, n: r.results[0]?.list?.length ?? 0,
           message: r.results[0]?.message ?? null }
})()`)

// 内置影视源预设必须为空
out.presets = await evalJs(`window.api.sources.presets().then(p => p.length)`)

// 周边运营商直播：自动省份 + 手动指定广东
out.nearbyAuto = await evalJs(`(async () => {
  const r = await window.api.live.nearby('telecom', 'auto')
  return { location: r.location, province: r.province, provinceKey: r.provinceKey,
           sourceLabel: r.sourceLabel, count: r.channels.length, scanned: r.scannedSources,
           error: r.error ?? null, first: r.channels[0] ? { name: r.channels[0].name, group: r.channels[0].group } : null }
})()`)
out.nearbyGuangdong = await evalJs(`(async () => {
  const r = await window.api.live.nearby('unicom', 'guangdong')
  return { province: r.province, provinceKey: r.provinceKey,
           sourceLabel: r.sourceLabel, count: r.channels.length, scanned: r.scannedSources,
           error: r.error ?? null }
})()`)

// 播放信息开关与升级通道是否在设置页出现
const base = page.url.split('#')[0]
await send('Page.navigate', { url: base + '#/settings?tab=playback' })
await sleep(1200)
out.statsToggle = await evalJs(`document.body.innerText.includes('显示码率和分辨率')`)
await send('Page.navigate', { url: base + '#/settings?tab=about' })
await sleep(1200)
out.updateChannel = await evalJs(`document.body.innerText.includes('xury2002/yingshicang-win')`)

console.log(JSON.stringify(out, null, 2))
ws.close()
