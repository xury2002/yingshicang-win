// 爆米花 UI 确认截图：通过 CDP 驱动真实 Electron 窗口，抓取首页/搜索/详情/配置页
import { setTimeout as sleep } from 'node:timers/promises'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

const PORT = process.env.UI_PORT || '9333'
const OUT = path.resolve('shots-ysc')
await mkdir(OUT, { recursive: true })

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
    }, 60_000)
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

async function waitFor(expression, timeoutMs = 60_000, label = '') {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await evalJs(expression)) return true
    await sleep(400)
  }
  console.log('wait timeout:', label || expression)
  return false
}

async function goto(hash) {
  const base = page.url.split('#')[0]
  await send('Page.navigate', { url: base + hash })
  await sleep(700)
}

async function shot(name) {
  const res = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
  const file = path.join(OUT, name + '.png')
  await writeFile(file, Buffer.from(res.data, 'base64'))
  console.log('saved', file, 'hash=', await evalJs('location.hash'))
}

await send('Page.enable')
await send('Runtime.enable')
await send('Emulation.setDeviceMetricsOverride', {
  width: 1440,
  height: 900,
  deviceScaleFactor: 1,
  mobile: false
})

// 先固定爆米花深色主题与亮蓝强调色
await evalJs(`(async () => {
  await window.api.settings.set({ theme: 'dark', accent: '#2fa8ff' })
})()`)
const base = page.url.split('#')[0]
await send('Page.reload', { ignoreCache: false })
await waitFor(`Boolean(document.querySelector('.ysc-top')) && !document.querySelector('.boot')`, 40_000, 'app ready')
console.log('theme:', await evalJs(`document.documentElement.dataset.theme`))

// 选一个能返回首页内容的虫包站点
const candidates = await evalJs(`(async () => {
  const sites = await window.api.sites.list()
  const pick = (re) => sites.find(s => re.test(s.key + ' ' + s.api + ' ' + s.name) && !s.unsupported)
  const keys = [pick(/NiuLai|拼图/i)?.key, pick(/Wogg|玩偶/i)?.key, pick(/csp_/i)?.key].filter(Boolean)
  return [...new Set(keys)].slice(0, 4)
})()`)
console.log('home candidates:', JSON.stringify(candidates))

let homeReady = false
for (const key of candidates) {
  const probe = await evalJs(`(async () => {
    await window.api.settings.set({ homeSites: [${JSON.stringify(key)}] })
    const sections = await window.api.home.sections(true)
    return sections.map(s => ({ title: s.title, n: s.items.length }))
  })()`)
  console.log('home probe', key, JSON.stringify(probe))
  if (!probe?.some((s) => s.n > 0)) continue
  await goto('#/')
  await waitFor(`Boolean(document.querySelector('.ysc-top')) && !document.querySelector('.boot')`, 30_000, 'ready after home switch')
  homeReady = await waitFor(`document.querySelectorAll('.ysc-home .poster-grid .ysc-card').length > 0`, 25_000, 'home posters ' + key)
  if (homeReady) {
    console.log('home site picked:', key)
    break
  }
}

await shot('01-home')

// 搜索页：直接走 hash 路由，由页面自身触发聚合搜索
await goto('#/search?wd=' + encodeURIComponent('仙逆'))
await waitFor(`document.querySelectorAll('.ysc-search-grid .ysc-card').length > 0`, 90_000, 'search results')
await waitFor(`!document.querySelector('.ysc-searching')`, 120_000, 'search finished')
await sleep(1500)
await shot('02-search')

// 详情页：优先挑一张有真实海报的卡片
const clicked = await evalJs(`(() => {
  const cards = [...document.querySelectorAll('.ysc-search-grid .ysc-card')]
  const withPoster = cards.find(c => c.querySelector('.poster img'))
  const el = withPoster || cards[0]
  if (!el) return false
  el.click()
  return true
})()`)
console.log('detail clicked:', clicked)
if (clicked) {
  await waitFor(`Boolean(document.querySelector('.ysc-detail .detail-hero'))`, 40_000, 'detail hero')
  await sleep(1500)
  await shot('03-detail')
}

// 配置页 / 线路页
await goto('#/settings?tab=sources')
await sleep(1200)
await shot('04-settings')

await goto('#/sites')
await sleep(1200)
await shot('05-sites')

ws.close()
