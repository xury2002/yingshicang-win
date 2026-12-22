// 验证两个老牌配置源在自动迁移/容错逻辑下的同步结果
import { setTimeout as sleep } from 'node:timers/promises'

const PORT = process.env.UI_PORT || '9568'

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

const samplePath = process.env.SAMPLE_FILE || ''
const result = await evalJs(`(async () => {
  const specs = [
    { name: '摸鱼', url: 'http://我不是.摸鱼儿.cc' },
    { name: '饭太硬', url: 'http://www.饭太硬.net/tv' }
  ]
  const samplePath = ${JSON.stringify(samplePath)}
  const before = await window.api.sources.list()
  for (const spec of specs) {
    if (!before.some(s => s.url === spec.url)) {
      await window.api.sources.add({ name: spec.name, url: spec.url, kind: 'url' })
    }
  }
  if (samplePath && !before.some(s => s.url === samplePath)) {
    await window.api.sources.add({ name: '旧版内置源', url: samplePath, kind: 'file' })
  }
  const added = await window.api.sources.list()
  for (const spec of specs) {
    const src = added.find(s => s.url === spec.url)
    if (src) await window.api.sources.sync(src.id)
  }
  if (samplePath) {
    const src = added.find(s => s.url === samplePath)
    if (src) await window.api.sources.sync(src.id)
  }
  const after = await window.api.sources.list()
  const urls = [...specs.map(spec => spec.url), samplePath].filter(Boolean)
  return after
    .filter(s => urls.includes(s.url))
    .map(s => ({ name: s.name, url: s.url, sites: s.siteCount, lives: s.liveCount, error: s.error ?? null }))
})()`)

console.log(JSON.stringify(result, null, 2))
ws.close()
