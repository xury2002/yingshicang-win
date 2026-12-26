import { execFile, fork, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import electronPath from 'electron'
import { build } from 'electron-vite'

const repo = fileURLToPath(new URL('../', import.meta.url))
const runDir = await mkdtemp(join(await realpath(tmpdir()), 'tvbox-selftest-'))
const profile = join(runDir, 'data')
const entry = join(runDir, 'selftest.cjs')
const dependencies = join(runDir, 'node_modules')
const controller = new AbortController()
const interrupt = () => controller.abort(new Error('自检已中断'))
process.once('SIGINT', interrupt)
process.once('SIGTERM', interrupt)

let electron
let tests
let linkedDependencies = false
const running = (child) => child?.pid && child.exitCode === null && child.signalCode === null

async function readDebugPort(stderr, signal) {
  const lines = createInterface({ input: stderr })
  const stop = () => lines.close()
  signal.addEventListener('abort', stop, { once: true })
  try {
    for await (const line of lines) {
      const match = /^DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\/devtools\/browser\//.exec(line)
      if (match) return match[1]
    }
    signal.throwIfAborted()
    throw new Error('Electron 未公布自检调试端口')
  } finally {
    stop()
    signal.removeEventListener('abort', stop)
  }
}

try {
  console.log('正在构建独立的 TVBox 自检实例…')
  await build({ root: repo, build: { outDir: join(runDir, 'out') }, logLevel: 'warn' })
  controller.signal.throwIfAborted()
  await mkdir(profile)
  await symlink(join(repo, 'node_modules'), dependencies, process.platform === 'win32' ? 'junction' : 'dir')
  linkedDependencies = true
  const { name, version } = JSON.parse(await readFile(join(repo, 'package.json'), 'utf8'))
  await writeFile(join(runDir, 'package.json'), JSON.stringify({ name, version, main: 'selftest.cjs' }))
  const startupTag = `v${Number.parseInt(version, 10) + 1}.0.0`
  await writeFile(join(runDir, 'github-release.json'), JSON.stringify({ status: 200, body: { tag_name: startupTag } }))
  // 提前设置两个路径，避免主进程使用项目的 data/ 或迁移默认目录里的旧数据。
  await writeFile(entry, `
const { app, shell } = require('electron')
const { appendFile, readFile, writeFile } = require('node:fs/promises')
const { join } = require('node:path')
if (app.isPackaged) throw new Error('自检需要开发版 Electron')
app.setAppPath(__dirname)
app.setPath('userData', ${JSON.stringify(profile)})
const fetchUpstream = globalThis.fetch
globalThis.fetch = async (input, options) => {
  if (input === 'https://api.github.com/repos/xury2002/baomihua-win/releases/latest') {
    await appendFile(join(__dirname, 'github-release-requests.txt'), 'check\\n', 'utf8')
    const { status, body } = JSON.parse(await readFile(join(__dirname, 'github-release.json'), 'utf8'))
    return Response.json(body, { status })
  }
  return fetchUpstream(input, options)
}
shell.openExternal = async (url) => writeFile(join(__dirname, 'opened-external-url.txt'), url, 'utf8')
require('./out/main/index.js')
`)
  const env = { ...process.env }
  delete env.ELECTRON_RENDERER_URL
  delete env.ELECTRON_RUN_AS_NODE
  controller.signal.throwIfAborted()
  electron = spawn(electronPath, [
    '--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port=0',
    `--user-data-dir=${profile}`,
    runDir
  ], { cwd: runDir, env, stdio: ['ignore', 'inherit', 'pipe'], windowsHide: true })
  electron.stderr.pipe(process.stderr, { end: false })
  const electronExited = once(electron, 'exit').then(([code, signal]) => {
    throw new Error(`自检实例提前退出（${signal ?? code}）`)
  })
  const startup = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)])
  const port = await Promise.race([readDebugPort(electron.stderr, startup), electronExited])
  controller.signal.throwIfAborted()
  tests = fork(fileURLToPath(new URL('./selftest.mjs', import.meta.url)), [runDir, port], {
    stdio: 'inherit',
    windowsHide: true
  })
  const [code, signal] = await Promise.race([
    once(tests, 'close', { signal: controller.signal }),
    electronExited
  ])
  if (signal) throw new Error(`自检进程已停止（${signal}）`)
  process.exitCode = code ?? 1
} catch (err) {
  console.error(controller.signal.reason ?? err)
  process.exitCode = controller.signal.aborted ? 130 : 1
} finally {
  if (running(tests)) {
    const exited = once(tests, 'close')
    tests.kill()
    await exited
  }
  if (running(electron)) {
    const exited = once(electron, 'exit')
    if (process.platform === 'win32') {
      await promisify(execFile)('taskkill.exe', ['/PID', String(electron.pid), '/T', '/F'], {
        windowsHide: true,
        timeout: 10_000
      }).catch(() => electron.kill())
    } else {
      electron.kill('SIGKILL')
    }
    await exited
  }
  if (linkedDependencies) await unlink(dependencies)
  await rm(runDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 })
}
