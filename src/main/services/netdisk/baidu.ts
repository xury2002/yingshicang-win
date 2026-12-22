import { randomUUID } from 'node:crypto'
import type { QrLoginSession, QrPollResult } from '@shared/types'
import { registerStream } from '../localProxy'
import {
  detectMediaFormat,
  fileExt,
  filterVideoAndSubtitles,
  makeAuthError,
  mergeCookieString
} from './common'
import type {
  NetdiskPlayRequest,
  NetdiskPlayResolved,
  NetdiskProvider,
  ShareFileItem,
  ShareRef,
  StoredNetdiskAccount
} from './types'

const PAN_API = 'https://pan.baidu.com'
const PASSPORT_API = 'https://passport.baidu.com'
const BAIDU_REFERER = 'https://pan.baidu.com/'
const WEB_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const DOWNLOAD_UA = 'netdisk;P2SP;3.0.0.8'
/** 与 Android 版 C8848s 一致的 DLNA UA，配合 /api/mediainfo?clienttype=80&origin=dlna 取不限速原画直链 */
const ANDROID_DLNA_UA =
  'netdisk;1.4.2;22021211RC;android-android;12;JSbridge4.4.0;jointBridge;1.1.0;'

interface BaiduResponse<T = Record<string, unknown>> {
  status: number
  data: T | null
  text: string
  setCookies: string[]
  location: string | null
}

function parseSafeJson<T>(text: string): T | null {
  const trimmed = (text ?? '').trim()
  if (!trimmed) return null
  const unwrapped = trimmed.replace(/^[a-zA-Z0-9_$.]+\(([\s\S]*)\);?$/, '$1')
  // 百度部分接口（如 qrbdusslogin）会返回单引号键名 'data': {...}，同时 64 位 fs_id 需提前转为字符串
  const safeText = unwrapped
    .replace(/([{,]\s*)'([^']+)'\s*:/g, '$1"$2":')
    .replace(/"(fs_id|from_fs_id|uk|shareid)"\s*:\s*(\d{15,})/g, '"$1":"$2"')
  try {
    return JSON.parse(safeText) as T
  } catch {
    return null
  }
}

async function bdFetch<T = Record<string, unknown>>(
  url: string,
  options: {
    method?: 'GET' | 'POST'
    headers?: Record<string, string>
    body?: string
    cookie?: string
    timeoutMs?: number
    redirect?: 'follow' | 'manual'
  } = {}
): Promise<BaiduResponse<T>> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 15_000)
  try {
    const res = await fetch(url, {
      method: options.method ?? 'GET',
      signal: controller.signal,
      redirect: options.redirect ?? 'follow',
      headers: {
        'User-Agent': WEB_UA,
        Referer: BAIDU_REFERER,
        'Accept-Language': 'zh-CN,zh;q=0.9',
        ...(options.cookie ? { Cookie: options.cookie } : {}),
        ...(options.headers ?? {})
      },
      body: options.body
    })
    const text = await res.text()
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : []
    return {
      status: res.status,
      data: parseSafeJson<T>(text),
      text,
      setCookies,
      location: res.headers.get('location')
    }
  } finally {
    clearTimeout(timer)
  }
}

function checkBaiduErr(
  status: number,
  data: { errno?: number; errmsg?: string; show_msg?: string } | null,
  fallback: string
): void {
  const errno = data?.errno
  if (status === 401 || errno === -6 || errno === -1) {
    throw makeAuthError('百度网盘登录已过期，请重新扫码', 'AUTH_EXPIRED')
  }
  if (errno === 31066 || errno === -9 || errno === -12 || errno === -21 || errno === 105) {
    throw makeAuthError(data?.errmsg || data?.show_msg || '百度网盘分享链接无效、已过期或提取码错误', 'SHARE_INVALID')
  }
  if (status === 429 || errno === 31034 || errno === 400001) {
    throw makeAuthError(data?.errmsg || '百度网盘请求过于频繁，请稍后再试', 'RATE_LIMIT')
  }
  if (errno !== undefined && errno !== 0) {
    throw new Error(data?.errmsg || data?.show_msg || `${fallback}（错误码 ${errno}）`)
  }
  if (status >= 400) {
    throw new Error(`${fallback}（HTTP ${status}）`)
  }
}

/** 补齐 pan.baidu.com 作用域的 STOKEN 与 csrfToken（百度 /api/* 校验 csrfToken，缺它一律 errno=-6） */
async function ensurePanStoken(rawCookie: string, force = false): Promise<string> {
  let cookie = rawCookie.trim()
  if (!force && /\bBDUSS=/i.test(cookie) && /\bSTOKEN=/i.test(cookie) && /\bcsrfToken=/i.test(cookie)) {
    return cookie
  }
  const hasBduss = /\bBDUSS=([^;]+)/i.exec(cookie)
  const mergeSafe = (setCookies: string[]): void => {
    if (!setCookies.length) return
    const filtered = setCookies.filter(
      (sc) => !(/^STOKEN=/i.test(sc.trim()) && /domain=passport\.baidu\.com/i.test(sc))
    )
    if (filtered.length) {
      cookie = mergeCookieString(cookie, filtered)
      if (hasBduss && !/\bBDUSS=/i.test(cookie)) {
        cookie = mergeCookieString(cookie, [`BDUSS=${hasBduss[1]}`])
      }
    }
  }

  if (force || !/\bSTOKEN=/i.test(cookie)) {
    let current = `${PASSPORT_API}/v3/login/api/auth/?return_type=3&tpl=netdisk&u=${encodeURIComponent(`${PAN_API}/disk/main`)}`
    for (let hop = 0; hop < 8; hop++) {
      const res = await bdFetch(current, { cookie, redirect: 'manual', timeoutMs: 10_000 })
      mergeSafe(res.setCookies)
      if (res.location) {
        try {
          const nextUrl = new URL(res.location, current)
          const qsStoken = nextUrl.searchParams.get('stoken')
          if (qsStoken) cookie = mergeCookieString(cookie, [`STOKEN=${qsStoken}`])
          if (res.status >= 300 && res.status < 400) {
            current = nextUrl.toString()
            continue
          }
        } catch {
          break
        }
      }
      break
    }
  }

  // 访问网盘主页以触发下发/轮换 csrfToken、PANPSC 与网盘域 STOKEN
  if (force || !/\bcsrfToken=/i.test(cookie)) {
    const mainRes = await bdFetch(`${PAN_API}/disk/main`, { cookie, timeoutMs: 10_000 })
    mergeSafe(mainRes.setCookies)
  }

  return cookie
}

async function fetchBdstoken(cookie: string): Promise<string> {
  const fields = encodeURIComponent(JSON.stringify(['bdstoken']))
  const res = await bdFetch<{ errno?: number; result?: { bdstoken?: string } }>(
    `${PAN_API}/api/gettemplatevariable?channel=chunlei&web=1&app_id=250528&clienttype=0&fields=${fields}`,
    { cookie }
  )
  checkBaiduErr(res.status, res.data, '获取百度网盘 bdstoken 失败')
  const token = res.data?.result?.bdstoken
  if (!token) {
    throw makeAuthError('百度网盘未返回 bdstoken，请检查登录状态', 'AUTH_EXPIRED')
  }
  return token
}

interface BaiduRawItem {
  fs_id: string | number
  server_filename: string
  path: string
  size?: number
  isdir?: number | string
}

interface ShareContext {
  shareId: string
  uk: string
  cookie: string
  rootList?: BaiduRawItem[]
}

function normalizeBdclnd(raw: string): string {
  const s = String(raw ?? '').trim()
  if (!s) return ''
  // share/verify 返回的 randsk 已做 URL 编码（含 %2B/%2F/%3D），不能二次 encodeURIComponent
  return /%[0-9a-fA-F]{2}/.test(s) ? s : encodeURIComponent(s)
}

function wxSekeyToBdclnd(raw: string): string {
  const s = String(raw ?? '').trim()
  if (!s) return ''
  // wxlist 返回的 seckey 是微信 URL-Safe Base64（- _ ~ 替代 + / =），需还原为标准 randsk 再编码
  const normalized = s.replace(/-/g, '+').replace(/_/g, '/').replace(/~/g, '=')
  return /%[0-9a-fA-F]{2}/.test(normalized) ? normalized : encodeURIComponent(normalized)
}

function toWxShortUrl(surl: string): string {
  const s = surl.trim()
  if (!s) return s
  return s.startsWith('1') && s.length >= 23 ? s : `1${s}`
}

async function openShareContext(
  cookie: string,
  surl: string,
  passcode?: string
): Promise<ShareContext> {
  let shareCookie = cookie

  if (passcode) {
    const vRes = await bdFetch<{ errno?: number; randsk?: string; errmsg?: string }>(
      `${PAN_API}/share/verify?surl=${encodeURIComponent(surl)}&t=${Date.now()}&channel=chunlei&web=1&app_id=250528&clienttype=0`,
      {
        method: 'POST',
        cookie: shareCookie,
        headers: {
          Referer: `${PAN_API}/share/init?surl=${encodeURIComponent(surl)}`,
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        body: `pwd=${encodeURIComponent(passcode)}&vcode=&vcode_str=`
      }
    )
    if (vRes.setCookies.length) {
      shareCookie = mergeCookieString(shareCookie, vRes.setCookies)
    }
    if (vRes.data?.errno !== 0 && vRes.data?.errno !== undefined) {
      if (vRes.data.errno === -9 || vRes.data.errno === -12 || vRes.data.errno === 105) {
        throw makeAuthError('百度网盘分享提取码错误或分享已失效', 'SHARE_INVALID')
      }
      checkBaiduErr(vRes.status, vRes.data, '校验百度网盘提取码失败')
    }
    if (vRes.data?.randsk) {
      const bdclnd = normalizeBdclnd(String(vRes.data.randsk))
      if (bdclnd) {
        shareCookie = mergeCookieString(shareCookie, [`BDCLND=${bdclnd}`])
      }
    }
  }

  // 优先用 wxlist（POST + shorturl 带前导 1）：一跳直接拿 shareid、uk、seckey 与根目录列表
  const wxShortUrl = toWxShortUrl(surl)
  const wxRes = await bdFetch<{
    errno?: number
    errmsg?: string
    data?: {
      shareid?: string | number
      uk?: string | number
      seckey?: string
      list?: BaiduRawItem[]
    }
  }>(`${PAN_API}/share/wxlist?channel=weixin&version=2.2.2&clienttype=25&web=1`, {
    method: 'POST',
    cookie: shareCookie,
    headers: {
      'User-Agent': 'netdisk',
      Referer: `${PAN_API}/disk/home`,
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body:
      `shorturl=${encodeURIComponent(wxShortUrl)}&dir=&root=1` +
      `&pwd=${encodeURIComponent(passcode ?? '')}&page=1&num=100&order=time`
  })

  if (wxRes.data?.errno === 0 && wxRes.data.data?.shareid && wxRes.data.data?.uk) {
    // 若 share/verify 已写入合法 BDCLND，绝不覆盖；仅无 BDCLND 时才由 wxlist seckey 转换补齐
    if (wxRes.data.data.seckey && !/\bBDCLND=[^;]+/i.test(shareCookie)) {
      const bdclnd = wxSekeyToBdclnd(String(wxRes.data.data.seckey))
      if (bdclnd) {
        shareCookie = mergeCookieString(shareCookie, [`BDCLND=${bdclnd}`])
      }
    }
    return {
      shareId: String(wxRes.data.data.shareid),
      uk: String(wxRes.data.data.uk),
      cookie: shareCookie,
      rootList: wxRes.data.data.list ?? []
    }
  }

  // 兜底：从分享网页 HTML 提取 shareid 与分享者 share_uk（切勿先匹配页面上的当前登录用户 uk）
  const pageRes = await bdFetch(`${PAN_API}/s/1${encodeURIComponent(surl)}`, {
    cookie: shareCookie,
    headers: { Accept: 'text/html,application/xhtml+xml,*/*' }
  })
  if (pageRes.setCookies.length) {
    shareCookie = mergeCookieString(shareCookie, pageRes.setCookies)
  }
  const sidMatch = /"shareid"\s*:\s*"?(\d+)"?/i.exec(pageRes.text)
  const ukMatch =
    /"share_uk"\s*:\s*"?(\d+)"?/i.exec(pageRes.text) ?? /"uk"\s*:\s*"?(\d+)"?/i.exec(pageRes.text)
  if (sidMatch && ukMatch) {
    return {
      shareId: sidMatch[1],
      uk: ukMatch[1],
      cookie: shareCookie
    }
  }

  if (wxRes.data?.errno !== undefined && wxRes.data.errno !== 0) {
    if (wxRes.data.errno === -9 || wxRes.data.errno === -62 || wxRes.data.errno === 105) {
      throw makeAuthError('百度网盘分享需要提取码或链接已失效', 'SHARE_INVALID')
    }
    checkBaiduErr(wxRes.status, wxRes.data, '解析百度网盘分享失败')
  }
  throw makeAuthError('百度网盘分享链接无效或已被取消', 'SHARE_INVALID')
}

async function listShareDir(
  ctx: ShareContext,
  surl: string,
  dir: string | undefined,
  page: number,
  passcode?: string
): Promise<BaiduRawItem[]> {
  if (!dir && page === 1 && ctx.rootList?.length) {
    return ctx.rootList
  }
  const url =
    `${PAN_API}/share/list?uk=${encodeURIComponent(ctx.uk)}&shareid=${encodeURIComponent(ctx.shareId)}` +
    `&order=other&desc=1&showempty=0&web=1&page=${page}&num=100` +
    (dir ? `&dir=${encodeURIComponent(dir)}` : '&root=1') +
    `&channel=chunlei&app_id=250528&clienttype=0`
  const res = await bdFetch<{ errno?: number; errmsg?: string; list?: BaiduRawItem[] }>(url, {
    cookie: ctx.cookie,
    headers: { Referer: `${PAN_API}/s/1${encodeURIComponent(surl)}` }
  })
  if (res.data?.errno === 0 && Array.isArray(res.data.list)) {
    return res.data.list
  }

  // 若 web share/list 受限，回退到 wxlist POST 分页列目录
  if (dir) {
    const wxDir = await bdFetch<{ errno?: number; errmsg?: string; data?: { list?: BaiduRawItem[] } }>(
      `${PAN_API}/share/wxlist?channel=weixin&version=2.2.2&clienttype=25&web=1`,
      {
        method: 'POST',
        cookie: ctx.cookie,
        headers: {
          'User-Agent': 'netdisk',
          Referer: `${PAN_API}/disk/home`,
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        body:
          `shorturl=${encodeURIComponent(toWxShortUrl(surl))}&dir=${encodeURIComponent(dir)}&root=0` +
          `&pwd=${encodeURIComponent(passcode ?? '')}&page=${page}&num=100&order=time`
      }
    )
    if (wxDir.data?.errno === 0 && Array.isArray(wxDir.data.data?.list)) {
      return wxDir.data.data.list
    }
    checkBaiduErr(wxDir.status, wxDir.data, '读取百度网盘分享目录失败')
  }

  checkBaiduErr(res.status, res.data, '读取百度网盘分享目录失败')
  return []
}

async function ensureCacheDir(cookie: string, bdstoken: string, cacheDirName: string): Promise<void> {
  const target = `/${cacheDirName.replace(/^\/+|\/+$/g, '')}`
  const res = await bdFetch<{ errno?: number; errmsg?: string }>(
    `${PAN_API}/api/create?a=commit&channel=chunlei&web=1&app_id=250528&bdstoken=${encodeURIComponent(bdstoken)}&clienttype=0`,
    {
      method: 'POST',
      cookie,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `path=${encodeURIComponent(target)}&isdir=1&block_list=%5B%5D`
    }
  )
  // -8 表示目录已存在
  if (res.data?.errno === 0 || res.data?.errno === -8) return
  checkBaiduErr(res.status, res.data, '创建百度网盘缓存目录失败')
}

export const baiduProvider: NetdiskProvider = {
  id: 'baidu',
  name: '百度网盘',
  supported: true,

  matchShareUrl(url: string): ShareRef | null {
    const trimmed = (url ?? '').trim()
    let rawId = ''
    const mShort = /https?:\/\/pan\.baidu\.com\/s\/([a-zA-Z0-9_-]+)/i.exec(trimmed)
    if (mShort) {
      rawId = mShort[1]
      if (rawId.startsWith('1') && rawId.length > 1) rawId = rawId.slice(1)
    } else {
      const mInit = /https?:\/\/pan\.baidu\.com\/share\/init\?[^#\s]*\bsurl=([a-zA-Z0-9_-]+)/i.exec(trimmed)
      if (!mInit) return null
      rawId = mInit[1]
    }

    let pwd: string | undefined
    try {
      pwd = new URL(trimmed).searchParams.get('pwd') || undefined
    } catch {
      const pm = /[?&]pwd=([^&#\s]+)/i.exec(trimmed)
      if (pm) pwd = decodeURIComponent(pm[1])
    }
    return { provider: 'baidu', shareId: rawId, passcode: pwd, shareUrl: url }
  },

  async startQrLogin(): Promise<QrLoginSession & { internal?: Record<string, unknown> }> {
    const res = await bdFetch<{ errno?: number; sign?: string; imgurl?: string; prompt?: string }>(
      `${PASSPORT_API}/v2/api/getqrcode?lp=pc&qrloginfrom=pc&gid=&callback=&apiver=v3&tt=${Date.now()}&tpl=netdisk`,
      { headers: { Referer: `${PASSPORT_API}/` } }
    )
    const sign = res.data?.sign
    const imgurl = res.data?.imgurl
    if (res.data?.errno !== 0 || !sign || !imgurl) {
      throw new Error(res.data?.prompt || '获取百度网盘登录二维码失败')
    }

    const qrUrl = imgurl.startsWith('http') ? imgurl : `https://${imgurl}`
    const imgRes = await fetch(qrUrl, {
      headers: { 'User-Agent': WEB_UA, Referer: `${PASSPORT_API}/` }
    })
    if (!imgRes.ok) {
      throw new Error(`下载百度网盘二维码图片失败（HTTP ${imgRes.status}）`)
    }
    const buf = Buffer.from(await imgRes.arrayBuffer())
    const qrImageDataUrl = `data:image/png;base64,${buf.toString('base64')}`

    return {
      sessionId: randomUUID(),
      provider: 'baidu',
      qrUrl,
      qrImageDataUrl,
      expiresAt: Date.now() + 180_000,
      internal: {
        sign,
        cookie: mergeCookieString('', res.setCookies)
      }
    }
  },

  async pollQrLogin(session): Promise<QrPollResult & { _account?: StoredNetdiskAccount }> {
    if (Date.now() > session.expiresAt) {
      return { status: 'expired', message: '二维码已过期，请刷新' }
    }
    const sign = String(session.internal?.sign ?? '')
    if (!sign) return { status: 'expired', message: '扫码会话无效' }
    let cookie = String(session.internal?.cookie ?? '')

    let pollRes: BaiduResponse<{ errno?: number; channel_v?: string }>
    try {
      pollRes = await bdFetch<{ errno?: number; channel_v?: string }>(
        `${PASSPORT_API}/channel/unicast?channel_id=${encodeURIComponent(sign)}&tpl=netdisk&apiver=v3&tt=${Date.now()}&_=${Date.now()}`,
        {
          cookie,
          headers: { Referer: `${PASSPORT_API}/` },
          // unicast 是长轮询，短超时后返回 pending 配合前端每 2s 轮询与随时取消
          timeoutMs: 5_000
        }
      )
    } catch (err) {
      const e = err as Error
      if (e.name === 'AbortError') {
        return { status: 'pending', message: '请使用百度网盘或百度 App 扫描二维码' }
      }
      throw err
    }

    if (pollRes.setCookies.length) {
      cookie = mergeCookieString(cookie, pollRes.setCookies)
      if (session.internal) session.internal.cookie = cookie
    }

    const errno = pollRes.data?.errno
    if (errno === 1) {
      return { status: 'pending', message: '请使用百度网盘或百度 App 扫描二维码' }
    }
    if (errno !== 0 || !pollRes.data?.channel_v) {
      return { status: 'pending', message: '等待扫码中…' }
    }

    let channelData: { status?: number; v?: string; msg?: string }
    try {
      channelData = JSON.parse(pollRes.data.channel_v) as { status?: number; v?: string; msg?: string }
    } catch {
      return { status: 'pending', message: '等待扫码确认…' }
    }

    if (channelData.status === 1) {
      return { status: 'scanned', message: '已扫码，请在百度网盘 / 百度 App 确认登录' }
    }
    if (channelData.status === 2) {
      return { status: 'expired', message: '扫码已取消或过期，请刷新二维码' }
    }
    if (channelData.status === 0 && channelData.v) {
      const bdussd = String(channelData.v)
      const nowSec = Math.floor(Date.now() / 1000)
      const loginUrl =
        `${PASSPORT_API}/v3/login/main/qrbdusslogin?v=${Date.now()}&bduss=${encodeURIComponent(bdussd)}` +
        `&u=${encodeURIComponent(`${PAN_API}/`)}&loginVersion=v4&qrcode=1&tpl=netdisk&apiver=v3&tt=${Date.now()}&alg=v1&time=${nowSec}`
      const loginRes = await bdFetch<{
        code?: string | number
        message?: string
        errInfo?: { no?: string; msg?: string }
        data?: { bduss?: string; stoken?: string; stokenList?: string; displayname?: string }
      }>(loginUrl, {
        cookie,
        headers: { Referer: `${PASSPORT_API}/` }
      })
      const errNo = String(loginRes.data?.errInfo?.no ?? loginRes.data?.code ?? '')
      if (errNo && errNo !== '0' && errNo !== '110000') {
        throw makeAuthError(
          loginRes.data?.errInfo?.msg || loginRes.data?.message || `百度扫码确认失败（${errNo}）`,
          'AUTH_EXPIRED'
        )
      }
      const panCookies = loginRes.setCookies.filter(
        (sc) => !(/^STOKEN=/i.test(sc.trim()) && /domain=passport\.baidu\.com/i.test(sc))
      )
      cookie = mergeCookieString(cookie, panCookies)
      const extraCookies: string[] = []
      if (loginRes.data?.data?.bduss && !/\bBDUSS=/i.test(cookie)) {
        extraCookies.push(`BDUSS=${loginRes.data.data.bduss}`)
      }
      if (loginRes.data?.data?.stoken && !/\bSTOKEN=/i.test(cookie)) {
        extraCookies.push(`STOKEN=${loginRes.data.data.stoken}`)
      }
      if (loginRes.data?.data?.stokenList && !/\bSTOKEN=/i.test(cookie)) {
        const rawList = String(loginRes.data.data.stokenList)
        const mNetdisk = /netdisk#([^"&,\]]+)/i.exec(rawList)
        if (mNetdisk?.[1]) extraCookies.push(`STOKEN=${mNetdisk[1]}`)
      }
      if (extraCookies.length) {
        cookie = mergeCookieString(cookie, extraCookies)
      }
      if (!/\bBDUSS=/i.test(cookie)) {
        throw makeAuthError('百度扫码完成但未获取到 BDUSS，请刷新二维码重试', 'AUTH_EXPIRED')
      }
      cookie = await ensurePanStoken(cookie, !/\bSTOKEN=/i.test(cookie))
      const cookieKeys = cookie
        .split(';')
        .map((s) => s.split('=')[0]?.trim())
        .filter(Boolean)
      try {
        const account = await baiduProvider.checkStatus({ provider: 'baidu', cookie })
        return { status: 'confirmed', message: '百度网盘登录成功', _account: account }
      } catch (err) {
        console.warn('[baidu] post-qr checkStatus failed', {
          cookieKeys,
          hasStoken: /\bSTOKEN=/i.test(cookie),
          err: (err as Error).message
        })
        throw err
      }
    }

    return { status: 'pending', message: '等待扫码确认…' }
  },

  async loginWithManual(credential: string): Promise<StoredNetdiskAccount> {
    const cleaned = credential.replace(/[\r\n]+/g, '').trim()
    if (!cleaned) {
      throw new Error('请输入有效的百度网盘 Cookie（至少需包含 BDUSS）')
    }
    let cookie = cleaned
    if (!cleaned.includes('=') && cleaned.length >= 20 && !/\s/.test(cleaned)) {
      cookie = `BDUSS=${cleaned}`
    } else if (!/\bBDUSS=/i.test(cleaned)) {
      throw new Error('百度网盘 Cookie 缺少关键字段 BDUSS，请完整复制网页 Cookie 或直接粘贴 BDUSS 值')
    }
    cookie = await ensurePanStoken(cookie)
    return baiduProvider.checkStatus({ provider: 'baidu', cookie })
  },

  async checkStatus(account: StoredNetdiskAccount): Promise<StoredNetdiskAccount> {
    if (!account.cookie) throw makeAuthError('未登录百度网盘', 'UNAUTHENTICATED')
    const cookie = await ensurePanStoken(account.cookie)

    const [quotaRes, infoRes] = await Promise.all([
      bdFetch<{ errno?: number; errmsg?: string; total?: number; used?: number }>(
        `${PAN_API}/api/quota?checkfree=1&checkexpire=1&channel=chunlei&web=1&app_id=250528&clienttype=0`,
        { cookie }
      ),
      bdFetch<{
        errno?: number
        login_info?: { username?: string; uk?: number; vip_type?: number }
      }>(`${PAN_API}/api/loginStatus?clienttype=0&app_id=250528&web=1&channel=chunlei`, { cookie })
    ])

    checkBaiduErr(quotaRes.status, quotaRes.data, '检测百度网盘状态失败')
    const vipLevel = infoRes.data?.login_info?.vip_type
    const vipType =
      vipLevel === 2 ? '超级会员' : vipLevel === 1 ? '普通会员' : vipLevel === 0 ? '普通用户' : account.vipType

    return {
      ...account,
      cookie,
      nickname: infoRes.data?.login_info?.username || account.nickname || '百度网盘用户',
      vipType,
      usedBytes: quotaRes.data?.used ?? account.usedBytes,
      totalBytes: quotaRes.data?.total ?? account.totalBytes,
      expired: false,
      checkedAt: Date.now()
    }
  },

  async listShareFiles(account: StoredNetdiskAccount, share: ShareRef): Promise<ShareFileItem[]> {
    if (!account.cookie) throw makeAuthError('未登录百度网盘', 'UNAUTHENTICATED')
    const cookie = await ensurePanStoken(account.cookie)
    const ctx = await openShareContext(cookie, share.shareId, share.passcode)

    const collected: ShareFileItem[] = []
    const walk = async (dir: string | undefined, depth: number): Promise<void> => {
      if (depth > 5 || collected.length >= 500) return
      for (let page = 1; page <= 5; page++) {
        const list = await listShareDir(ctx, share.shareId, dir, page, share.passcode)
        if (!list.length) break
        for (const item of list) {
          const isDir = Number(item.isdir ?? 0) === 1
          const itemPath = String(item.path ?? `/${item.server_filename}`)
          const lastSlash = itemPath.lastIndexOf('/')
          const parentPath = lastSlash > 0 ? itemPath.slice(0, lastSlash) : '/'
          if (isDir) {
            await walk(itemPath, depth + 1)
          } else {
            collected.push({
              provider: 'baidu',
              shareId: share.shareId,
              passcode: share.passcode,
              fileId: String(item.fs_id),
              fileName: String(item.server_filename || 'video.mp4'),
              fileSize: Number(item.size ?? 0),
              isDir: false,
              parentPath
            })
          }
          if (collected.length >= 500) break
        }
        if (list.length < 100 || collected.length >= 500) break
      }
    }

    await walk(undefined, 0)
    const { videos } = filterVideoAndSubtitles(collected)
    return videos
  },

  async resolvePlay(
    account: StoredNetdiskAccount,
    req: NetdiskPlayRequest
  ): Promise<{ resolved: NetdiskPlayResolved; updatedAccount?: Partial<StoredNetdiskAccount> }> {
    if (!account.cookie) throw makeAuthError('未登录百度网盘', 'UNAUTHENTICATED')
    const cookie = await ensurePanStoken(account.cookie)
    const bdstoken = await fetchBdstoken(cookie)
    const cleanDir = req.cacheDirName.replace(/^\/+|\/+$/g, '') || 'TVBoxDesktop_Cache'
    await ensureCacheDir(cookie, bdstoken, cleanDir)

    const ctx = await openShareContext(cookie, req.shareId, req.passcode)
    const fsIds = [req.fileId, ...(req.subtitleFileId ? [req.subtitleFileId] : [])]
    const transferRes = await bdFetch<{
      errno?: number
      errmsg?: string
      show_msg?: string
      extra?: {
        list?: Array<{ from?: string; from_fs_id?: string | number; to?: string; to_fs_id?: string | number }>
      }
    }>(
      `${PAN_API}/share/transfer?shareid=${encodeURIComponent(ctx.shareId)}&from=${encodeURIComponent(ctx.uk)}` +
        `&ondup=newcopy&async=1&channel=chunlei&web=1&app_id=250528&bdstoken=${encodeURIComponent(bdstoken)}&clienttype=0`,
      {
        method: 'POST',
        cookie: ctx.cookie,
        headers: {
          Referer: `${PAN_API}/s/1${encodeURIComponent(req.shareId)}`,
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        body: `fsidlist=${encodeURIComponent(`[${fsIds.join(',')}]`)}&path=${encodeURIComponent(`/${cleanDir}`)}`
      }
    )
    // errno 12 表示目标文件已存在，其余非 0 按错误处理
    if (transferRes.data?.errno !== 0 && transferRes.data?.errno !== 12) {
      checkBaiduErr(transferRes.status, transferRes.data, '百度网盘单集转存失败')
    }

    const transferredList = transferRes.data?.extra?.list ?? []
    const savedVideoPath =
      transferredList.find((x) => String(x.from_fs_id ?? '') === String(req.fileId))?.to ||
      transferredList[0]?.to ||
      `/${cleanDir}/${req.fileName}`
    const savedSubPath = req.subtitleFileId
      ? transferredList.find((x) => String(x.from_fs_id ?? '') === String(req.subtitleFileId))?.to ||
        (req.subtitleFileName ? `/${cleanDir}/${req.subtitleFileName}` : undefined)
      : undefined

    // 优先按 Android 逻辑走 /api/mediainfo?clienttype=80&origin=dlna 获取不限速原画直链（即便 errno=133 也会返回 info.dlink）
    let dlink = ''
    let usedDlna = false
    try {
      const dlnaRes = await bdFetch<{ errno?: number; info?: { dlink?: string } }>(
        `${PAN_API}/api/mediainfo?type=M3U8_FLV_264_480&path=${encodeURIComponent(savedVideoPath)}&clienttype=80&origin=dlna`,
        {
          cookie,
          headers: {
            'User-Agent': ANDROID_DLNA_UA,
            Referer: BAIDU_REFERER,
            Connection: 'Keep-Alive'
          },
          timeoutMs: 10_000
        }
      )
      if (dlnaRes.data?.info?.dlink) {
        dlink = dlnaRes.data.info.dlink
        usedDlna = true
      }
    } catch {
      // 降级到 /api/filemetas?dlink=1
    }

    let infoList: Array<{ path?: string; dlink?: string; size?: number; filename?: string; server_filename?: string }> = []
    if (!dlink || savedSubPath) {
      const metaTargets = !dlink && savedSubPath ? [savedVideoPath, savedSubPath] : [!dlink ? savedVideoPath : savedSubPath!]
      const metaRes = await bdFetch<{
        errno?: number
        errmsg?: string
        info?: Array<{ path?: string; dlink?: string; size?: number; filename?: string; server_filename?: string }>
      }>(
        `${PAN_API}/api/filemetas?dlink=1&target=${encodeURIComponent(JSON.stringify(metaTargets))}` +
          `&channel=chunlei&web=1&app_id=250528&clienttype=0`,
        {
          cookie,
          headers: { 'User-Agent': DOWNLOAD_UA }
        }
      )
      if (!dlink) {
        checkBaiduErr(metaRes.status, metaRes.data, '获取百度网盘原画直链失败')
      }
      infoList = metaRes.data?.info ?? []
    }

    const videoMeta = infoList.find((i) => i.path === savedVideoPath) ?? infoList[0]
    if (!dlink) {
      dlink = videoMeta?.dlink ?? ''
    }
    if (!dlink) {
      throw new Error('百度网盘未返回原画直链（dlink）')
    }

    const playHeaders: Record<string, string> = {
      Cookie: cookie,
      'User-Agent': usedDlna ? ANDROID_DLNA_UA : DOWNLOAD_UA,
      Referer: BAIDU_REFERER
    }

    const actualName = videoMeta?.server_filename || videoMeta?.filename || req.fileName
    const format = detectMediaFormat(actualName)
    const browserNativeVideo = /^(mp4|m4v|webm)$/i.test(format)

    // 仅当未拿到 DLNA 不限速直链、或封装非浏览器原生格式（如 MKV/TS）时，再探测官方转码流作为兜底
    let transcodeUrl: string | undefined
    if (!usedDlna || !browserNativeVideo) {
      for (const tpl of ['M3U8_AUTO_1080', 'M3U8_AUTO_720', 'M3U8_AUTO_480']) {
        const streamApi =
          `${PAN_API}/rest/2.0/xpan/file?method=streaming&path=${encodeURIComponent(savedVideoPath)}` +
          `&type=${tpl}&app_id=250528&clienttype=0&channel=chunlei&web=1`
        try {
          const probe = await bdFetch<{ errno?: number; adToken?: string }>(streamApi, {
            cookie,
            timeoutMs: 8_000
          })
          let m3u8Text = probe.status === 200 && probe.text.includes('#EXTM3U') ? probe.text : ''
          if (!m3u8Text && probe.data?.errno === 133 && probe.data.adToken) {
            const withAd = await bdFetch(
              `${streamApi}&adToken=${encodeURIComponent(probe.data.adToken)}`,
              { cookie, timeoutMs: 8_000 }
            )
            if (withAd.status === 200 && withAd.text.includes('#EXTM3U')) {
              m3u8Text = withAd.text
            }
          }
          if (m3u8Text) {
            const entry = await registerStream({
              url: streamApi,
              headers: playHeaders,
              fileName: 'transcode.m3u8',
              staticBody: Buffer.from(m3u8Text, 'utf-8'),
              contentType: 'application/vnd.apple.mpegurl'
            })
            transcodeUrl = entry.proxyUrl
            break
          }
        } catch {
          // 忽略单个清晰度失败，继续降级或仅保留原画直链
        }
      }
    }

    const subMeta = savedSubPath ? infoList.find((i) => i.path === savedSubPath) : undefined
    const subtitles =
      subMeta?.dlink && req.subtitleFileName
        ? [
            {
              name: req.subtitleFileName,
              url: subMeta.dlink,
              format: (fileExt(req.subtitleFileName).slice(1) as 'srt' | 'ass' | 'vtt') || 'srt',
              headers: { Cookie: cookie, 'User-Agent': DOWNLOAD_UA, Referer: BAIDU_REFERER }
            }
          ]
        : undefined

    return {
      resolved: {
        url: dlink,
        transcodeUrl,
        headers: playHeaders,
        fileName: actualName,
        fileSize: videoMeta?.size ?? req.fileSize,
        format,
        provider: 'baidu',
        savedFileId: savedVideoPath,
        savedSubtitleId: savedSubPath,
        subtitles
      },
      updatedAccount: {
        cookie,
        cacheFolderName: cleanDir
      }
    }
  },

  async cleanupCache(
    account: StoredNetdiskAccount,
    options: { fileIds?: string[]; all?: boolean; cacheDirName: string }
  ): Promise<{ removedIds: string[]; errors: string[] }> {
    if (!account.cookie) return { removedIds: [], errors: [] }
    const cookie = await ensurePanStoken(account.cookie)
    const cleanDir = options.cacheDirName.replace(/^\/+|\/+$/g, '') || 'TVBoxDesktop_Cache'
    const targets = new Set<string>(
      (options.fileIds ?? []).map((p) => p.trim()).filter((p) => p.startsWith('/'))
    )
    const errors: string[] = []

    if (options.all) {
      try {
        const listRes = await bdFetch<{ errno?: number; list?: Array<{ path?: string }> }>(
          `${PAN_API}/api/list?dir=${encodeURIComponent(`/${cleanDir}`)}&order=time&desc=1&num=200` +
            `&web=1&channel=chunlei&app_id=250528&clienttype=0`,
          { cookie }
        )
        if (listRes.data?.errno === 0) {
          for (const item of listRes.data.list ?? []) {
            if (item.path) targets.add(item.path)
          }
        }
      } catch (err) {
        errors.push((err as Error).message)
      }
    }

    const filelist = [...targets]
    if (!filelist.length) return { removedIds: [], errors }

    try {
      const bdstoken = await fetchBdstoken(cookie)
      const delRes = await bdFetch<{ errno?: number; errmsg?: string }>(
        `${PAN_API}/api/filemanager?opera=delete&async=2&onnest=fail&channel=chunlei&web=1&app_id=250528` +
          `&bdstoken=${encodeURIComponent(bdstoken)}&clienttype=0`,
        {
          method: 'POST',
          cookie,
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: `filelist=${encodeURIComponent(JSON.stringify(filelist))}`
        }
      )
      checkBaiduErr(delRes.status, delRes.data, '清理百度网盘临时目录失败')
      return { removedIds: filelist, errors }
    } catch (err) {
      errors.push((err as Error).message)
      return { removedIds: [], errors }
    }
  }
}
