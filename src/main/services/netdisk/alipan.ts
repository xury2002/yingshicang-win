import { randomUUID } from 'node:crypto'
import type { QrLoginSession } from '@shared/types'
import {
  detectMediaFormat,
  fileExt,
  filterVideoAndSubtitles,
  makeAuthError,
  renderQrDataUrl
} from './common'
import type {
  NetdiskPlayRequest,
  NetdiskPlayResolved,
  NetdiskProvider,
  ShareFileItem,
  ShareRef,
  StoredNetdiskAccount
} from './types'

const ALI_API = 'https://api.aliyundrive.com'
const ALI_AUTH = 'https://auth.aliyundrive.com'
const ALI_PASSPORT = 'https://passport.aliyundrive.com'
const ALI_REFERER = 'https://www.alipan.com/'
const ALI_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) aDrive/6.1.0 Chrome/108.0.5359.215 Electron/22.3.27 Safari/537.36'
const MAX_DIR_DEPTH = 5
const MAX_SHARE_FILES = 500

async function aliRequest(
  url: string,
  options: {
    method?: string
    headers?: Record<string, string>
    body?: unknown
    timeoutMs?: number
  } = {}
): Promise<{ status: number; data: any }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 15_000)
  try {
    const headers: Record<string, string> = {
      'User-Agent': ALI_UA,
      Referer: ALI_REFERER,
      Origin: 'https://www.alipan.com',
      Accept: 'application/json, text/plain, */*',
      ...(options.headers ?? {})
    }
    if (options.body !== undefined && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json'
    }
    const res = await fetch(url, {
      method: options.method ?? 'POST',
      headers,
      body:
        options.body === undefined
          ? undefined
          : typeof options.body === 'string'
            ? options.body
            : JSON.stringify(options.body),
      signal: controller.signal
    })
    const text = await res.text()
    let data: any = text
    try {
      data = JSON.parse(text)
    } catch {
      // plain text
    }
    return { status: res.status, data }
  } finally {
    clearTimeout(timer)
  }
}

async function refreshAliToken(refreshToken: string): Promise<{
  accessToken: string
  refreshToken: string
  expiresAt: number
  driveId: string
  nickname?: string
}> {
  const res = await aliRequest(`${ALI_AUTH}/v2/account/token`, {
    method: 'POST',
    body: { refresh_token: refreshToken, grant_type: 'refresh_token' }
  })
  if (res.status === 400 || res.status === 401 || !res.data?.access_token) {
    throw makeAuthError(
      res.data?.message || '阿里云盘 Refresh Token 已失效，请重新扫码',
      'AUTH_EXPIRED'
    )
  }
  const expiresIn = Number(res.data.expires_in ?? 7200) || 7200
  return {
    accessToken: String(res.data.access_token),
    refreshToken: String(res.data.refresh_token || refreshToken),
    expiresAt: Date.now() + expiresIn * 1000,
    driveId: String(res.data.resource_drive_id || res.data.default_drive_id || ''),
    nickname: res.data.nick_name || res.data.user_name || undefined
  }
}

async function ensureFreshAuth(account: StoredNetdiskAccount): Promise<StoredNetdiskAccount> {
  if (!account.refreshToken) {
    throw makeAuthError('未登录阿里云盘', 'UNAUTHENTICATED')
  }
  if (
    account.accessToken &&
    account.driveId &&
    account.expiresAt &&
    account.expiresAt - Date.now() > 5 * 60 * 1000
  ) {
    return account
  }
  const tokenInfo = await refreshAliToken(account.refreshToken)
  return {
    ...account,
    ...tokenInfo,
    expired: false,
    checkedAt: Date.now()
  }
}

function checkAliRes(res: { status: number; data: any }, fallback: string): void {
  if (res.status === 401 || res.data?.code === 'AccessTokenInvalid') {
    throw makeAuthError('阿里云盘登录已过期，请重新扫码', 'AUTH_EXPIRED')
  }
  if (res.status === 429) {
    throw makeAuthError('阿里云盘请求过于频繁，请稍后再试', 'RATE_LIMIT')
  }
  if (res.status >= 400 || res.data?.code) {
    throw new Error(res.data?.message || `${fallback}（${res.data?.code ?? res.status}）`)
  }
}

async function ensureCacheFolder(
  auth: StoredNetdiskAccount,
  cacheDirName: string
): Promise<string> {
  const headers = { Authorization: `Bearer ${auth.accessToken}` }
  if (auth.cacheFolderId) {
    const chk = await aliRequest(`${ALI_API}/adrive/v1/file/get`, {
      headers,
      body: { drive_id: auth.driveId, file_id: auth.cacheFolderId }
    })
    if (chk.status === 200 && chk.data?.file_id && !chk.data?.trashed) {
      return String(chk.data.file_id)
    }
  }

  const listRes = await aliRequest(`${ALI_API}/adrive/v3/file/list`, {
    headers,
    body: {
      drive_id: auth.driveId,
      parent_file_id: 'root',
      limit: 100,
      type: 'folder'
    }
  })
  checkAliRes(listRes, '读取阿里云盘根目录失败')
  const existing = (listRes.data?.items ?? []).find(
    (f: any) => f.type === 'folder' && f.name === cacheDirName
  )
  if (existing?.file_id) return String(existing.file_id)

  const createRes = await aliRequest(`${ALI_API}/adrive/v2/file/createWithFolders`, {
    headers,
    body: {
      drive_id: auth.driveId,
      parent_file_id: 'root',
      name: cacheDirName,
      check_name_mode: 'refuse',
      type: 'folder'
    }
  })
  checkAliRes(createRes, '创建阿里云盘临时目录失败')
  return String(createRes.data.file_id)
}

export const alipanProvider: NetdiskProvider = {
  id: 'alipan',
  name: '阿里云盘',
  supported: true,

  matchShareUrl(url: string): ShareRef | null {
    const m = /https?:\/\/(?:www\.)?(?:alipan|aliyundrive)\.com\/s\/([a-zA-Z0-9]+)/i.exec(url)
    if (!m) return null
    let pwd: string | undefined
    try {
      pwd = new URL(url).searchParams.get('pwd') || undefined
    } catch {
      // ignore
    }
    return { provider: 'alipan', shareId: m[1], passcode: pwd, shareUrl: url }
  },

  async startQrLogin(): Promise<QrLoginSession & { internal?: Record<string, unknown> }> {
    const res = await aliRequest(
      `${ALI_PASSPORT}/newlogin/qrcode/generate.do?appName=aliyun_drive&fromSite=52&appEntrance=web_default&isMobile=false&lang=zh_CN&returnUrl=&bizParams=&_bx-v=2.2.3`,
      { method: 'GET', timeoutMs: 10_000 }
    )
    const data = res.data?.content?.data
    if (!data?.codeContent || !data?.t || !data?.ck) {
      throw new Error('获取阿里云盘登录二维码失败')
    }
    return {
      sessionId: randomUUID(),
      provider: 'alipan',
      qrUrl: String(data.codeContent),
      qrImageDataUrl: await renderQrDataUrl(String(data.codeContent)),
      expiresAt: Date.now() + 3 * 60 * 1000,
      internal: { t: data.t, ck: data.ck }
    }
  },

  async pollQrLogin(session) {
    if (Date.now() > session.expiresAt) return { status: 'expired', message: '二维码已过期' }
    const form = new URLSearchParams({
      t: String(session.internal?.t ?? ''),
      ck: String(session.internal?.ck ?? ''),
      appName: 'aliyun_drive',
      appEntrance: 'web_default',
      isMobile: 'false',
      lang: 'zh_CN',
      returnUrl: '',
      fromSite: '52',
      bizParams: '',
      navlanguage: 'zh-CN',
      navPlatform: 'Win32'
    })
    const res = await aliRequest(`${ALI_PASSPORT}/newlogin/qrcode/query.do?appName=aliyun_drive&fromSite=52`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString()
    })
    const data = res.data?.content?.data
    const qrStatus = String(data?.qrCodeStatus ?? '')
    if (qrStatus === 'CONFIRMED') {
      const bizRaw = String(data?.bizExt ?? '')
      let refreshToken = ''
      try {
        const biz = JSON.parse(Buffer.from(bizRaw, 'base64').toString('utf8'))
        refreshToken = biz?.pds_login_result?.refreshToken ?? ''
      } catch {
        // ignore
      }
      if (!refreshToken) return { status: 'error', message: '扫码成功但未解析到 Refresh Token' }
      const account = await alipanProvider.loginWithManual(refreshToken)
      return { status: 'confirmed', message: '登录成功', _account: account }
    }
    if (qrStatus === 'EXPIRED') return { status: 'expired', message: '二维码已过期，请刷新' }
    if (qrStatus === 'SCANED') return { status: 'scanned', message: '已扫码，请在阿里云盘 App 确认' }
    if (qrStatus === 'CANCELED') return { status: 'expired', message: '已取消扫码' }
    return { status: 'pending' }
  },

  async loginWithManual(credential: string): Promise<StoredNetdiskAccount> {
    const refreshToken = credential.replace(/[\r\n\s]+/g, '').trim()
    if (!refreshToken || refreshToken.length < 16) {
      throw new Error('请输入有效的阿里云盘 Refresh Token')
    }
    return alipanProvider.checkStatus({ provider: 'alipan', refreshToken })
  },

  async checkStatus(account: StoredNetdiskAccount): Promise<StoredNetdiskAccount> {
    const auth = await ensureFreshAuth(account)
    const headers = { Authorization: `Bearer ${auth.accessToken}` }
    const [personalRes, userRes] = await Promise.all([
      aliRequest(`${ALI_API}/v2/databox/get_personal_info`, { headers, body: {} }),
      aliRequest(`${ALI_API}/adrive/v2/user/get`, { headers, body: {} })
    ])
    checkAliRes(personalRes, '检测阿里云盘状态失败')
    const space = personalRes.data?.personal_space_info ?? {}
    const rights = personalRes.data?.personal_rights_info ?? {}
    return {
      ...auth,
      nickname: userRes.data?.nick_name || auth.nickname || '阿里云盘用户',
      vipType: rights?.spu_id && rights.spu_id !== 'free' ? String(rights.spu_id) : undefined,
      usedBytes: Number(space.used_size ?? 0) || undefined,
      totalBytes: Number(space.total_size ?? 0) || undefined,
      expired: false,
      checkedAt: Date.now()
    }
  },

  async listShareFiles(account, share): Promise<ShareFileItem[]> {
    const auth = await ensureFreshAuth(account)
    const tokenRes = await aliRequest(`${ALI_API}/v2/share_link/get_share_token`, {
      body: { share_id: share.shareId, share_pwd: share.passcode ?? '' }
    })
    if (tokenRes.status >= 400 || !tokenRes.data?.share_token) {
      throw makeAuthError(
        tokenRes.data?.message || '阿里云盘分享链接无效或提取码错误',
        'SHARE_INVALID'
      )
    }
    const shareToken = String(tokenRes.data.share_token)
    const headers = {
      Authorization: `Bearer ${auth.accessToken}`,
      'x-share-token': shareToken
    }

    const collected: ShareFileItem[] = []
    const walkDir = async (parentId: string, parentPath: string, depth: number): Promise<void> => {
      if (depth > MAX_DIR_DEPTH || collected.length >= MAX_SHARE_FILES) return
      let marker = ''
      for (let page = 0; page < 10; page++) {
        const listRes = await aliRequest(`${ALI_API}/adrive/v2/file/list_by_share`, {
          headers,
          body: {
            share_id: share.shareId,
            parent_file_id: parentId,
            limit: 100,
            marker: marker || undefined,
            order_by: 'name',
            order_direction: 'ASC'
          }
        })
        checkAliRes(listRes, '读取阿里云盘分享目录失败')
        const items = (listRes.data?.items ?? []) as any[]
        if (!items.length) break
        const subDirs: Array<{ id: string; name: string }> = []
        for (const item of items) {
          if (collected.length >= MAX_SHARE_FILES) break
          if (item.type === 'folder') {
            subDirs.push({ id: String(item.file_id), name: String(item.name) })
            continue
          }
          collected.push({
            provider: 'alipan',
            shareId: share.shareId,
            passcode: share.passcode,
            fileId: String(item.file_id),
            fileName: String(item.name ?? ''),
            fileSize: Number(item.size ?? 0) || 0,
            isDir: false,
            parentPath
          })
        }
        for (const d of subDirs) {
          await walkDir(d.id, `${parentPath}/${d.name}`, depth + 1)
        }
        marker = String(listRes.data?.next_marker ?? '')
        if (!marker) break
      }
    }

    await walkDir('root', '', 0)
    return filterVideoAndSubtitles(collected).videos
  },

  async resolvePlay(account, reqInfo: NetdiskPlayRequest): Promise<{
    resolved: NetdiskPlayResolved
    updatedAccount?: Partial<StoredNetdiskAccount>
  }> {
    const auth = await ensureFreshAuth(account)
    const folderId = await ensureCacheFolder(auth, reqInfo.cacheDirName)

    const tokenRes = await aliRequest(`${ALI_API}/v2/share_link/get_share_token`, {
      body: { share_id: reqInfo.shareId, share_pwd: reqInfo.passcode ?? '' }
    })
    if (!tokenRes.data?.share_token) {
      throw makeAuthError('阿里云盘分享链接已失效', 'SHARE_INVALID')
    }
    const shareToken = String(tokenRes.data.share_token)
    const authHeaders = { Authorization: `Bearer ${auth.accessToken}` }

    const copyOne = async (fid: string): Promise<string> => {
      const copyRes = await aliRequest(`${ALI_API}/adrive/v2/file/copy`, {
        headers: { ...authHeaders, 'x-share-token': shareToken },
        body: {
          share_id: reqInfo.shareId,
          file_id: fid,
          to_parent_file_id: folderId,
          to_drive_id: auth.driveId,
          auto_rename: true
        }
      })
      checkAliRes(copyRes, '阿里云盘转存失败')
      return String(copyRes.data.file_id)
    }

    const savedVideoId = await copyOne(reqInfo.fileId)
    const savedSubtitleId = reqInfo.subtitleFileId
      ? await copyOne(reqInfo.subtitleFileId).catch(() => undefined)
      : undefined

    const dlRes = await aliRequest(`${ALI_API}/v2/file/get_download_url`, {
      headers: authHeaders,
      body: { drive_id: auth.driveId, file_id: savedVideoId, expire_sec: 14400 }
    })
    checkAliRes(dlRes, '获取阿里云盘原画直链失败')
    const originalUrl = String(dlRes.data?.url ?? '')
    if (!originalUrl) throw new Error('阿里云盘未返回原画直链')

    let subtitleUrl: string | undefined
    if (savedSubtitleId) {
      const subDl = await aliRequest(`${ALI_API}/v2/file/get_download_url`, {
        headers: authHeaders,
        body: { drive_id: auth.driveId, file_id: savedSubtitleId, expire_sec: 14400 }
      }).catch(() => null)
      subtitleUrl = subDl?.data?.url
    }

    let transcodeUrl: string | undefined
    try {
      const previewRes = await aliRequest(`${ALI_API}/v2/file/get_video_preview_play_info`, {
        headers: authHeaders,
        body: {
          drive_id: auth.driveId,
          file_id: savedVideoId,
          category: 'live_transcoding',
          template_id: ''
        }
      })
      const tasks = (previewRes.data?.video_preview_play_info?.live_transcoding_task_list ?? []) as Array<{
        template_id?: string
        status?: string
        url?: string
      }>
      const rank = ['QHD', 'FHD', 'HD', 'SD', 'LD']
      const ready = tasks.filter((t) => t.url)
      ready.sort((a, b) => {
        const ia = rank.indexOf(String(a.template_id))
        const ib = rank.indexOf(String(b.template_id))
        return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib)
      })
      transcodeUrl = ready[0]?.url
    } catch {
      // 转码失败不影响原画
    }

    const playHeaders = { Referer: ALI_REFERER, 'User-Agent': ALI_UA }
    return {
      resolved: {
        url: originalUrl,
        transcodeUrl,
        headers: playHeaders,
        fileName: reqInfo.fileName,
        fileSize: reqInfo.fileSize,
        format: detectMediaFormat(reqInfo.fileName),
        provider: 'alipan',
        savedFileId: savedVideoId,
        savedSubtitleId,
        subtitles:
          subtitleUrl && reqInfo.subtitleFileName
            ? [
                {
                  name: reqInfo.subtitleFileName,
                  url: subtitleUrl,
                  format:
                    (fileExt(reqInfo.subtitleFileName).slice(1) as 'srt' | 'ass' | 'vtt') || 'srt',
                  headers: playHeaders
                }
              ]
            : undefined
      },
      updatedAccount: {
        accessToken: auth.accessToken,
        refreshToken: auth.refreshToken,
        expiresAt: auth.expiresAt,
        driveId: auth.driveId,
        cacheFolderId: folderId,
        cacheFolderName: reqInfo.cacheDirName
      }
    }
  },

  async cleanupCache(account, options): Promise<{ removedIds: string[]; errors: string[] }> {
    if (!account.refreshToken) return { removedIds: [], errors: [] }
    const auth = await ensureFreshAuth(account)
    const headers = { Authorization: `Bearer ${auth.accessToken}` }
    let targets = [...(options.fileIds ?? [])]
    const errors: string[] = []

    if (options.all) {
      try {
        const folderId = await ensureCacheFolder(auth, options.cacheDirName)
        const listRes = await aliRequest(`${ALI_API}/adrive/v3/file/list`, {
          headers,
          body: { drive_id: auth.driveId, parent_file_id: folderId, limit: 200 }
        })
        checkAliRes(listRes, '列出阿里云盘缓存目录失败')
        const ids = (listRes.data?.items ?? []).map((x: any) => String(x.file_id))
        targets = Array.from(new Set([...targets, ...ids]))
      } catch (err) {
        errors.push((err as Error).message)
      }
    }

    const removedIds: string[] = []
    for (const fileId of targets) {
      try {
        // v3/file/delete 彻底删除（不进回收站，防止空间被回收站占满）
        const res = await aliRequest(`${ALI_API}/adrive/v3/file/delete`, {
          headers,
          body: { drive_id: auth.driveId, file_id: fileId }
        })
        if (res.status < 400) removedIds.push(fileId)
      } catch (err) {
        errors.push((err as Error).message)
      }
    }
    return { removedIds, errors }
  }
}
