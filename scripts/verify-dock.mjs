/**
 * 验证主页按钮展开式主导航、2 秒自动收起、路由切换、首页缓存与手动刷新。
 * 使用 Electron DevTools Protocol 驱动正在运行的开发窗口（默认 9222 端口）。
 */
const CDP = 'http://127.0.0.1:9222'
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const targets = await (await fetch(`${CDP}/json`)).json()
const page = targets.find((target) => target.type === 'page' && /localhost/.test(target.url))
if (!page) throw new Error('未找到运行中的 Electron 页面（请先启动 dev:debug）')

const ws = new WebSocket(page.webSocketDebuggerUrl)
let seq = 0
const pending = new Map()
ws.addEventListener('message', (event) => {
  const message = JSON.parse(event.data)
  if (message.id && pending.has(message.id)) {
    pending.get(message.id)(message)
    pending.delete(message.id)
  }
})
await new Promise((resolve) => ws.addEventListener('open', resolve))

const send = (method, params = {}) => {
  const id = ++seq
  ws.send(JSON.stringify({ id, method, params }))
  return new Promise((resolve, reject) => pending.set(id, (message) => {
    if (message.error) reject(new Error(message.error.message))
    else resolve(message.result)
  }))
}
await send('Runtime.enable')

const evalJs = async (expression) => {
  const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
  return result.result?.value
}
const mouse = (type, x, y, extra = {}) =>
  send('Input.dispatchMouseEvent', { type, x, y, button: 'none', clickCount: 1, ...extra })
const click = async (x, y) => {
  await mouse('mouseMoved', x, y)
  await mouse('mousePressed', x, y, { button: 'left', clickCount: 1 })
  await mouse('mouseReleased', x, y, { button: 'left', clickCount: 1 })
}
const point = (selector, index = 0) => evalJs(`(() => {
  const el = document.querySelectorAll(${JSON.stringify(selector)})[${index}]
  if (!el) return null
  const rect = el.getBoundingClientRect()
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, width: rect.width }
})()`)
const openMenu = async () => {
  const trigger = await point('.ysc-brand-pill')
  await mouse('mouseMoved', trigger.x, trigger.y)
  await wait(900)
  return trigger
}
const chooseNav = async (index) => {
  const item = await point('.ysc-nav-tile', index)
  if (!item) throw new Error(`找不到第 ${index + 1} 个导航图标`)
  await click(item.x, item.y)
  await wait(300)
}

const result = {}
try {
  // 复位到首页，后续检查返回时是否复用已经加载的内容。
  await evalJs('document.querySelector(".ysc-brand").click(); "home"')
  await wait(300)
  result.initial = await evalJs(`({ route: location.hash, cards: document.querySelectorAll('.ysc-card').length,
    loading: document.body.innerText.includes('正在读取'), oldDock: !!document.querySelector('.ysc-dock-wrap') })`)
  if (result.initial.route !== '#/' || !result.initial.cards || result.initial.loading) {
    throw new Error('首页尚未完成首轮加载，无法验证缓存复用')
  }

  await openMenu()
  result.expanded = await evalJs(`(() => {
    const menu = document.querySelector('.ysc-nav-popover')
    const search = document.querySelector('.ysc-head-search')
    return { visible: menu.classList.contains('visible'), width: menu.getBoundingClientRect().width,
      searchLeft: search.getBoundingClientRect().left,
      transparent: getComputedStyle(menu).backgroundColor === 'rgba(0, 0, 0, 0)',
      borderless: getComputedStyle(menu).borderStyle === 'none', items: menu.querySelectorAll('.ysc-nav-tile').length }
  })()`)
  if (!result.expanded.visible || result.expanded.width < 400 || !result.expanded.transparent ||
      !result.expanded.borderless || result.expanded.items !== 9) {
    console.error(JSON.stringify({ initial: result.initial, expanded: result.expanded }, null, 2))
    throw new Error('导航展开、推开搜索栏或无背景样式未通过')
  }

  const firstTile = await point('.ysc-nav-tile', 0)
  await mouse('mouseMoved', firstTile.x, firstTile.y)
  await wait(2100)
  result.staysOpenInside = await evalJs("document.querySelector('.ysc-nav-popover').classList.contains('visible')")
  const viewport = await evalJs('({ width: innerWidth, height: innerHeight })')
  await mouse('mouseMoved', viewport.width - 8, viewport.height - 8)
  await wait(2150)
  result.closesAfterLeave = await evalJs("!document.querySelector('.ysc-nav-popover').classList.contains('visible')")

  await openMenu()
  await chooseNav(2)
  result.liveRoute = await evalJs('location.hash')
  await openMenu()
  await chooseNav(0)
  result.homeAfterReturn = await evalJs(`({ route: location.hash, cards: document.querySelectorAll('.ysc-card').length,
    loading: document.body.innerText.includes('正在读取') })`)
  if (result.homeAfterReturn.route === '#/' && result.homeAfterReturn.cards) {
    const refresh = await evalJs(`(() => [...document.querySelectorAll('.home-top-actions button')]
      .find((button) => button.textContent.includes('刷新'))?.textContent ?? '')()`)
    result.manualRefreshAvailable = refresh.includes('刷新')
    await evalJs(`(() => [...document.querySelectorAll('.home-top-actions button')]
      .find((button) => button.textContent.includes('刷新'))?.click())()`)
    await wait(180)
    result.manualRefreshStarted = await evalJs("!!document.querySelector('.home-top-actions .spin')")
    await wait(15000)
    result.manualRefreshFinished = await evalJs(`!document.querySelector('.home-top-actions .spin') &&
      document.querySelectorAll('.ysc-card').length > 0`)
  }

  console.log('\n=== 主页导航与首页缓存验收 ===')
  console.log(JSON.stringify(result, null, 2))
  const passed = result.initial.cards > 0 && !result.initial.oldDock && result.expanded.visible &&
    result.expanded.width >= 400 && result.expanded.transparent && result.expanded.borderless &&
    result.expanded.items === 9 && result.staysOpenInside && result.closesAfterLeave &&
    result.liveRoute === '#/live' && result.homeAfterReturn.route === '#/' &&
    result.homeAfterReturn.cards > 0 && !result.homeAfterReturn.loading && result.manualRefreshAvailable &&
    result.manualRefreshStarted && result.manualRefreshFinished
  console.log(passed ? '\n✓ 全部通过' : '\n✗ 存在失败项')
  process.exitCode = passed ? 0 : 1
} finally {
  ws.close()
}
