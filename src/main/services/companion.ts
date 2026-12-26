import { app } from 'electron'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, promises as fsp, readdirSync } from 'node:fs'
import http from 'node:http'
import { dirname, isAbsolute, join, resolve as resolvePath } from 'node:path'
import type { CompanionStatus, Site } from '@shared/types'
import { readNetdiskStore } from './netdisk/store'
import { fetchText } from './http'
import { listSources } from './sources'

/**
 * JVM 虫包解析服务（companion-service）的进程管理与 HTTP RPC。
 *
 * 运行时来自修狗TV（qfw66/xiugou-tv，GPL-3.0）的发布包：
 *   resources/companion/jvm/companion-service.jar   —— android-bridge + dex2jar + unidbg（FishGuard 解壳）
 *   resources/companion/jvm/bcprov-jdk18on-1.78.1.jar
 *   resources/companion/jvm/lib-unidbg/             —— unidbg / unicorn / keystone 等
 *   resources/companion/jre/                        —— 随包 JRE 21（找不到时回退系统 Java 21）
 *
 * RPC：
 *   POST /spider/load    { key, api, ext, jar } → 加载站点（首次可能要解加固，10~20s）
 *   POST /spider/call    { siteKey, api, ext, jar, method, ... } → homeContent / categoryContent /
 *                        searchContent / detailContent / playerContent / action
 *   POST /spider/reset   释放全部类加载器
 *   POST /config/cloud-accounts  同步网盘 Cookie（夸克/UC/百度…），让虫包站点能解析网盘资源
 */

const IDLE_STOP_MS = 10 * 60 * 1000
const READY_TIMEOUT_MS = 30_000
const MAX_RESTARTS = 3
const RESTART_WINDOW_MS = 5 * 60 * 1000

interface CompanionState {
  proc: ChildProcessWithoutNullStreams | null
  port: number
  starting: Promise<number> | null
  stopping: boolean
  java: string
  startedAt: number
  coldStartMs: number
  lastError: string
  restarts: number[]
  idleTimer: NodeJS.Timeout | null
  logs: string[]
  generation: number
  /** siteKey → 已加载签名（api|ext|jar），companion 重启后清空 */
  loaded: Map<string, string>
  /** 正在 load 的站点（单飞） */
  loading: Map<string, Promise<void>>
  cloudRevision: number
  quitting: boolean
}

const st: CompanionState = {
  proc: null,
  port: 0,
  starting: null,
  stopping: false,
  java: '',
  startedAt: 0,
  coldStartMs: 0,
  lastError: '',
  restarts: [],
  idleTimer: null,
  logs: [],
  generation: 0,
  loaded: new Map(),
  loading: new Map(),
  cloudRevision: 0,
  quitting: false
}

export function companionRoot(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'companion')
    : join(app.getAppPath(), 'resources', 'companion')
}

function jvmDir(): string {
  return join(companionRoot(), 'jvm')
}

function companionJar(): string {
  return join(jvmDir(), 'companion-service.jar')
}

function bundledJreJava(): string {
  const exe = process.platform === 'win32' ? 'java.exe' : 'java'
  return join(companionRoot(), 'jre', 'bin', exe)
}

export function companionInstalled(): boolean {
  return existsSync(companionJar())
}

function log(line: string): void {
  const text = line.trimEnd()
  if (!text) return
  st.logs.push(text)
  if (st.logs.length > 120) st.logs.splice(0, st.logs.length - 120)
  console.log('[companion]', text.slice(0, 400))
}

function resolveJava(): string {
  if (st.java && existsSync(st.java)) return st.java
  const bundled = bundledJreJava()
  if (existsSync(bundled)) {
    st.java = bundled
    return bundled
  }
  const envJava =
    process.platform === 'win32'
      ? process.env.JAVA_HOME
        ? join(process.env.JAVA_HOME, 'bin', 'java.exe')
        : ''
      : process.env.JAVA_HOME
        ? join(process.env.JAVA_HOME, 'bin', 'java')
        : ''
  if (envJava && existsSync(envJava)) {
    st.java = envJava
    return envJava
  }
  st.java = process.platform === 'win32' ? 'java.exe' : 'java'
  return st.java
}

function touchIdle(): void {
  if (st.idleTimer) clearTimeout(st.idleTimer)
  st.idleTimer = setTimeout(() => {
    if (!st.proc) return
    log('空闲超时，停止 JVM 服务')
    void stopCompanion()
  }, IDLE_STOP_MS)
  if (typeof st.idleTimer.unref === 'function') st.idleTimer.unref()
}

function resetRuntimeState(): void {
  st.proc = null
  st.port = 0
  st.starting = null
  st.loaded.clear()
  st.loading.clear()
  st.cloudRevision = 0
}

/**
 * 预热 FishGuard 原生库缓存。
 * 虫包首次加载时会去 Android files 目录找 libFishGuard-v8-*.so + .md5；
 * 全新安装里这层缓存不存在，spider 会一直返回 "__host_pending__"（站点组件尚未就绪）。
 * 随包带一份已解壳的缓存并在启动 JVM 前补齐，避免首次安装后所有 csp_* 站点不可用。
 */
function seedFishSo(home: string): void {
  const source = join(companionRoot(), 'app_fishso')
  if (!existsSync(source)) return
  const target = join(home, '.xiugou_tv_companion', 'app_fishso')
  try {
    mkdirSync(target, { recursive: true })
    for (const name of readdirSync(source)) {
      const to = join(target, name)
      if (!existsSync(to)) copyFileSync(join(source, name), to)
    }
  } catch (err) {
    log(`原生库缓存预热失败：${(err as Error).message}`)
  }
}

/** 启动 companion（单飞）。返回实际监听端口 */
export function ensureCompanion(): Promise<number> {
  if (st.proc && st.port) {
    touchIdle()
    return Promise.resolve(st.port)
  }
  if (st.starting) return st.starting
  if (!companionInstalled()) {
    return Promise.reject(
      new Error('JVM 虫包运行时缺失（resources/companion/jvm/companion-service.jar）')
    )
  }
  const java = resolveJava()

  st.starting = new Promise<number>((resolve, reject) => {
    const t0 = Date.now()
    const home = join(app.getPath('userData'), 'companion', 'home')
    try {
      mkdirSync(home, { recursive: true })
    } catch {
      // ignore
    }
    seedFishSo(home)
    const args = [
      `-Duser.home=${home}`,
      '-Dfile.encoding=UTF-8',
      '-noverify',
      '-jar',
      companionJar(),
      '--port=0',
      '--stdin-watch=on',
      `--parent-pid=${process.pid}`
    ]
    let proc: ChildProcessWithoutNullStreams
    try {
      proc = spawn(java, args, {
        cwd: jvmDir(),
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe']
      })
    } catch (err) {
      st.lastError = (err as Error).message
      st.starting = null
      reject(err)
      return
    }
    st.proc = proc
    st.stopping = false
    let outBuf = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      st.lastError = 'JVM 虫包服务启动超时（30s）'
      try {
        proc.kill()
      } catch {
        // ignore
      }
      resetRuntimeState()
      reject(new Error(st.lastError))
    }, READY_TIMEOUT_MS)

    const onData = (chunk: Buffer): void => {
      const text = chunk.toString('utf8')
      outBuf += text
      for (const line of text.split(/\r?\n/)) log(line)
      const m = outBuf.match(/\[COMPANION_READY\] PORT=(\d+)/)
      if (m && !settled) {
        settled = true
        clearTimeout(timer)
        st.port = Number(m[1])
        st.startedAt = Date.now()
        st.coldStartMs = Date.now() - t0
        st.lastError = ''
        st.generation++
        touchIdle()
        resolve(st.port)
      }
    }
    proc.stdout.on('data', onData)
    proc.stderr.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString('utf8').split(/\r?\n/)) log(line)
    })
    proc.on('error', (err) => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        st.lastError = err.message
        resetRuntimeState()
        reject(err)
      }
    })
    proc.on('exit', (code, signal) => {
      log(`JVM 服务退出 code=${code} signal=${signal ?? ''}`)
      if (!settled) {
        settled = true
        clearTimeout(timer)
        st.lastError = `JVM 虫包服务启动失败（code=${code}）`
        resetRuntimeState()
        reject(new Error(st.lastError))
        return
      }
      const wasStopping = st.stopping
      resetRuntimeState()
      if (!wasStopping && !st.quitting) {
        // 意外退出：限制重启频率
        const now = Date.now()
        st.restarts = st.restarts.filter((t) => now - t < RESTART_WINDOW_MS)
        if (st.restarts.length < MAX_RESTARTS) {
          st.restarts.push(now)
          log('JVM 服务意外退出，稍后自动重启')
        } else {
          log('JVM 服务频繁崩溃，暂停自动重启')
        }
      }
    })
  }).finally(() => {
    st.starting = null
  })

  return st.starting
}

interface RpcOptions {
  timeoutMs?: number
}

function postJson<T = unknown>(path: string, payload: unknown, options: RpcOptions = {}): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (!st.port) {
      reject(new Error('JVM 虫包服务尚未启动'))
      return
    }
    const body = Buffer.from(JSON.stringify(payload ?? {}), 'utf8')
    const req = http.request(
      {
        host: '127.0.0.1',
        port: st.port,
        path,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': body.length
        },
        timeout: options.timeoutMs ?? 60_000
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          try {
            resolve(JSON.parse(text) as T)
          } catch {
            reject(new Error(`JVM 服务返回非 JSON：${text.slice(0, 200)}`))
          }
        })
      }
    )
    req.on('timeout', () => {
      req.destroy(new Error('JVM 虫包调用超时'))
    })
    req.on('error', (err) => reject(err))
    req.end(body)
  })
}

interface CompanionEnvelope {
  code?: number
  data?: unknown
  error?: string
  detail?: string
  stage?: string
  msg?: string
}

const extCache = new Map<string, string>()

/**
 * 站点 ext 可能是内联 JSON，也可能是相对配置源的路径（如 ./ext/feitu.json）或绝对地址。
 * TVBox 会把相对路径按配置地址解析成文件内容再交给 spider.init；这里做同样的事，
 * 否则虫包拿到的是路径字符串，init 解析失败后调用会报 this.b is null 之类的 NPE。
 */
async function resolveSiteExt(site: Site): Promise<string> {
  const raw = (site.ext ?? '').trim()
  if (!raw) return ''
  if (raw.startsWith('{') || raw.startsWith('[')) return raw
  const pathLike = /^(\.{0,2}[\\/]|https?:\/\/)/i.test(raw) || /\.json(\?|#|$)/i.test(raw)
  if (!pathLike) return raw

  const loadUrl = async (target: string): Promise<string> => {
    const hit = extCache.get(target)
    if (hit !== undefined) return hit
    try {
      const text = (await fetchText(target, { timeout: 20 })).trim()
      if (text) {
        extCache.set(target, text)
        return text
      }
    } catch {
      /* 拉不到就退回原值，让虫包自己报错 */
    }
    return ''
  }

  if (/^https?:\/\//i.test(raw)) return (await loadUrl(raw)) || raw

  const sources = await listSources()
  const source = sources.find((s) => s.id === site.sourceId)
  const base = source?.activeWarehouse || source?.url || ''
  if (!base) return raw
  if (/^https?:\/\//i.test(base)) {
    let target: string
    try {
      target = new URL(raw, base).href
    } catch {
      return raw
    }
    return (await loadUrl(target)) || raw
  }
  try {
    const abs = isAbsolute(raw) ? raw : resolvePath(dirname(base), raw)
    return (await fsp.readFile(abs, 'utf8')).trim() || raw
  } catch {
    return raw
  }
}

async function siteSignature(site: Site): Promise<string> {
  return `${site.api}|${await resolveSiteExt(site)}|${site.spiderJar ?? site.jar ?? ''}`
}

async function siteLoadPayload(site: Site): Promise<Record<string, string>> {
  return {
    key: site.key,
    api: site.api,
    ext: await resolveSiteExt(site),
    jar: site.spiderJar ?? site.jar ?? '',
    originalKey: site.key
  }
}

/** 确保站点已在 JVM 里加载（同一个站点单飞；已加载且签名未变则跳过） */
export async function ensureCompanionSite(site: Site): Promise<void> {
  const jar = site.spiderJar ?? site.jar ?? ''
  if (!jar) throw new Error('站点缺少 spider jar 地址')
  await ensureCompanion()
  const sig = await siteSignature(site)
  if (st.loaded.get(site.key) === sig) {
    touchIdle()
    return
  }
  const pending = st.loading.get(site.key)
  if (pending) {
    await pending
    if (st.loaded.get(site.key) === sig) return
  }
  const task = (async () => {
    const res = await postJson<CompanionEnvelope>('/spider/load', await siteLoadPayload(site), {
      timeoutMs: 120_000
    })
    if (res.code !== 0) {
      throw new Error(res.detail || res.error || res.msg || `虫包站点加载失败（${site.api}）`)
    }
    st.loaded.set(site.key, sig)
  })()
  st.loading.set(site.key, task)
  try {
    await task
  } finally {
    st.loading.delete(site.key)
  }
}

/**
 * 调用虫包站点方法（homeContent / categoryContent / searchContent / detailContent / playerContent）。
 * 返回 spider 原始返回值：可能是对象，也可能是 JSON 字符串。
 */
export async function callCompanion(
  site: Site,
  method: string,
  args: Record<string, unknown> = {},
  options: RpcOptions = {}
): Promise<unknown> {
  await ensureCompanionSite(site)
  const payload = {
    siteKey: site.key,
    api: site.api,
    ext: await resolveSiteExt(site),
    jar: site.spiderJar ?? site.jar ?? '',
    originalKey: site.key,
    method,
    ...args
  }
  const res = await postJson<CompanionEnvelope>('/spider/call', payload, {
    timeoutMs: options.timeoutMs ?? 60_000
  })
  touchIdle()
  if (res.code !== 0) {
    throw new Error(res.detail || res.error || res.msg || `虫包调用失败（${method}）`)
  }
  return res.data
}

/** 清空 JVM 里的站点实例（换配置源 / 重新同步时调用） */
export async function resetCompanion(): Promise<void> {
  if (!st.proc || !st.port) return
  try {
    await postJson('/spider/reset', {}, { timeoutMs: 10_000 })
  } catch (err) {
    console.warn('[companion] reset 失败', (err as Error).message)
  }
  st.loaded.clear()
  st.loading.clear()
  st.cloudRevision = 0
}

export async function stopCompanion(): Promise<void> {
  if (st.idleTimer) {
    clearTimeout(st.idleTimer)
    st.idleTimer = null
  }
  const proc = st.proc
  if (!proc) return
  st.stopping = true
  st.quitting = true
  try {
    proc.stdin.end()
  } catch {
    // ignore
  }
  await new Promise<void>((resolve) => {
    let done = false
    const finish = (): void => {
      if (done) return
      done = true
      resolve()
    }
    proc.once('exit', finish)
    setTimeout(() => {
      if (!done) {
        try {
          proc.kill()
        } catch {
          // ignore
        }
      }
      setTimeout(finish, 500)
    }, 2000)
  })
  resetRuntimeState()
}

/**
 * 把本应用已登录的网盘 Cookie 同步给 companion，
 * 让 csp_* 虫包站点（如 csp_Wogg / csp_NiuLai 等网盘站）能直接解析网盘资源。
 */
export async function syncCompanionCloudAccounts(): Promise<boolean> {
  if (!st.proc || !st.port) return false
  try {
    const store = await readNetdiskStore()
    const accounts: Record<string, unknown> = {}
    const quark = store.accounts.quark
    if (quark?.cookie && !quark.expired) {
      accounts.quark = { provider: 'quark', cookie: quark.cookie }
    }
    const uc = store.accounts.uc
    if (uc?.cookie && !uc.expired) {
      accounts.uc = { provider: 'uc', cookie: uc.cookie }
    }
    const baidu = store.accounts.baidu
    if (baidu?.cookie && !baidu.expired) {
      accounts.baidu = { provider: 'baidu', cookie: baidu.cookie }
    }
    st.cloudRevision = Math.max(st.cloudRevision + 1, Date.now())
    const res = await postJson<CompanionEnvelope>(
      '/config/cloud-accounts',
      { revision: st.cloudRevision, accounts },
      { timeoutMs: 10_000 }
    )
    return res.code === undefined || res.code === 0
  } catch (err) {
    console.warn('[companion] 同步网盘账号失败', (err as Error).message)
    return false
  }
}

export function getCompanionStatus(): CompanionStatus {
  return {
    installed: companionInstalled(),
    running: Boolean(st.proc && st.port),
    port: st.port,
    java: st.java || resolveJava(),
    coldStartMs: st.coldStartMs,
    lastError: st.lastError,
    loadedSites: st.loaded.size
  }
}
