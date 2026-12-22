import { randomUUID } from 'node:crypto'
import type { NetdiskProviderId, QrLoginSession } from '@shared/types'
import {
  detectMediaFormat,
  fileExt,
  filterVideoAndSubtitles,
  makeAuthError,
  mergeCookieString,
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

export interface QuarkLikeConfig {
  id: NetdiskProviderId
  name: string
  sharePattern: RegExp
  driveBase: string
  accountInfoUrl: string
  referer: string
  userAgent: string
  prParam: string
  casBase: string
  casMethod?: 'GET' | 'POST'
  casReferer?: string
  casUserAgent?: string
  accountInfoExtraQs?: string
  qrClientId: string
  qrUrlBuilder: (token: string) => string
}

interface ApiResult<T = any> {
  status: number
  data: T
  setCookies: string[]
}

const MAX_DIR_DEPTH = 5
const MAX_SHARE_FILES = 500
const STOKEN_TTL_MS = 10 * 60 * 1000

export function createQuarkLikeProvider(cfg: QuarkLikeConfig): NetdiskProvider {
  const qsBase = `pr=${encodeURIComponent(cfg.prParam)}&fr=pc`
  /** stoken 与 listShareFiles 返回的 share_fid_token 绑定，短时缓存以供后续转存匹配 */
  const stokenCache = new Map<string, { stoken: string; at: number }>()

  async function req<T = any>(
    url: string,
    options: {
      method?: string
      cookie?: string
      body?: unknown
      headers?: Record<string, string>
      timeoutMs?: number
    } = {}
  ): Promise<ApiResult<T>> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 15_000)
    try {
      const origin = new URL(cfg.referer).origin
      const headers: Record<string, string> = {
        'User-Agent': cfg.userAgent,
        Accept: 'application/json, text/plain, */*',
        Referer: cfg.referer,
        Origin: origin,
        ...(options.cookie ? { Cookie: options.cookie } : {}),
        ...(options.headers ?? {})
      }
      const rawBody =
        options.body === undefined
          ? undefined
          : typeof options.body === 'string'
            ? options.body
            : JSON.stringify(options.body)
      if (rawBody !== undefined && !headers['Content-Type']) {
        headers['Content-Type'] = 'application/json'
      }
      const res = await fetch(url, {
        method: options.method ?? 'GET',
        headers,
        body: rawBody,
        signal: controller.signal,
        redirect: 'follow'
      })
      const setCookies =
        typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : []
      const text = await res.text()
      let data: any = text
      try {
        data = JSON.parse(text)
      } catch {
        // plain text fallback
      }
      return { status: res.status, data, setCookies }
    } finally {
      clearTimeout(timer)
    }
  }

  function checkCode(res: ApiResult<any>, fallbackMsg: string): void {
    const code = res.data?.code ?? res.data?.status
    const msg = String(res.data?.message ?? res.data?.msg ?? '')
    if (
      res.status === 401 ||
      code === 401 ||
      code === 31001 ||
      code === 31002 ||
      (res.status === 403 && !code) ||
      /未登录|登录.*过期|auth/i.test(msg)
    ) {
      throw makeAuthError(`${cfg.name}登录已过期，请重新扫码`, 'AUTH_EXPIRED')
    }
    if (res.status === 429) {
      throw makeAuthError(`${cfg.name}请求过于频繁，请稍后再试`, 'RATE_LIMIT')
    }
    if (res.status >= 400 || (typeof res.data?.code === 'number' && res.data.code !== 0)) {
      throw new Error(msg || `${fallbackMsg}（HTTP ${res.status}）`)
    }
  }

  async function fetchShareToken(
    cookie: string,
    shareId: string,
    passcode?: string,
    forceRefresh = false
  ): Promise<string> {
    const key = `${shareId}:${passcode ?? ''}`
    const cached = !forceRefresh ? stokenCache.get(key) : undefined
    if (cached && Date.now() - cached.at < STOKEN_TTL_MS) {
      return cached.stoken
    }
    const tokenRes = await req(`${cfg.driveBase}/share/sharepage/token?${qsBase}`, {
      method: 'POST',
      cookie,
      body: { pwd_id: shareId, passcode: passcode ?? '' }
    })
    checkCode(tokenRes, `解析${cfg.name}分享链接失败`)
    const stoken = tokenRes.data?.data?.stoken
    if (!stoken) throw makeAuthError(`${cfg.name}分享链接已失效或需要提取码`, 'SHARE_INVALID')
    stokenCache.set(key, { stoken: String(stoken), at: Date.now() })
    return String(stoken)
  }

  async function ensureCacheFolder(
    cookie: string,
    cacheDirName: string,
    knownFolderId?: string
  ): Promise<string> {
    if (knownFolderId) {
      const check = await req(
        `${cfg.driveBase}/file/sort?${qsBase}&pdir_fid=${encodeURIComponent(knownFolderId)}&_page=1&_size=1`,
        { cookie }
      )
      if (check.status === 200 && check.data?.code === 0) return knownFolderId
    }

    const rootRes = await req(
      `${cfg.driveBase}/file/sort?${qsBase}&pdir_fid=0&_page=1&_size=100&_fetch_total=1`,
      { cookie }
    )
    checkCode(rootRes, `读取${cfg.name}根目录失败`)
    const list = (rootRes.data?.data?.list ?? []) as Array<{
      fid: string
      file_name: string
      dir: boolean
    }>
    const existing = list.find((f) => f.dir && f.file_name === cacheDirName)
    if (existing?.fid) return existing.fid

    const createRes = await req(`${cfg.driveBase}/file?${qsBase}`, {
      method: 'POST',
      cookie,
      body: { pdir_fid: '0', file_name: cacheDirName, dir_path: '', dir_init_lock: false }
    })
    checkCode(createRes, '创建临时转存目录失败')
    const fid = createRes.data?.data?.fid
    if (!fid) throw new Error(`创建${cfg.name}临时转存目录未返回 fid`)
    return String(fid)
  }

  async function pollTask(cookie: string, taskId: string): Promise<any> {
    for (let i = 0; i < 15; i++) {
      const res = await req(
        `${cfg.driveBase}/task?${qsBase}&task_id=${encodeURIComponent(taskId)}&retry_index=${i}`,
        { cookie }
      )
      checkCode(res, '查询转存任务失败')
      const data = res.data?.data
      if (data?.status === 2) return data
      if (data?.status === 3) throw new Error(data?.task_title || `${cfg.name}转存失败`)
      await new Promise((r) => setTimeout(r, 400))
    }
    throw new Error(`${cfg.name}转存任务超时`)
  }

  const provider: NetdiskProvider = {
    id: cfg.id,
    name: cfg.name,
    supported: true,

    matchShareUrl(url: string): ShareRef | null {
      const m = cfg.sharePattern.exec(url)
      if (!m) return null
      let pwd: string | undefined
      try {
        pwd = new URL(url).searchParams.get('pwd') || undefined
      } catch {
        // ignore
      }
      return {
        provider: cfg.id,
        shareId: m[1],
        passcode: pwd,
        shareUrl: url
      }
    },

    async startQrLogin(): Promise<QrLoginSession & { internal?: Record<string, unknown> }> {
      const requestId = cfg.casMethod === 'POST' ? String(Date.now()) : randomUUID()
      const casHeaders =
        cfg.casReferer || cfg.casUserAgent
          ? {
              ...(cfg.casReferer ? { Referer: cfg.casReferer, Origin: new URL(cfg.casReferer).origin } : {}),
              ...(cfg.casUserAgent ? { 'User-Agent': cfg.casUserAgent } : {})
            }
          : undefined
      const res =
        cfg.casMethod === 'POST'
          ? await req(`${cfg.casBase}/cas/ajax/getTokenForQrcodeLogin`, {
              method: 'POST',
              headers: {
                ...casHeaders,
                'Content-Type': 'application/x-www-form-urlencoded'
              },
              body: `client_id=${encodeURIComponent(cfg.qrClientId)}&v=1.2&request_id=${encodeURIComponent(requestId)}`,
              timeoutMs: 10_000
            })
          : await req(
              `${cfg.casBase}/cas/ajax/getTokenForQrcodeLogin` +
                `?client_id=${cfg.qrClientId}&v=1.2&request_id=${encodeURIComponent(requestId)}`,
              { headers: casHeaders, timeoutMs: 10_000 }
            )
      const token = res.data?.data?.members?.token
      if (!token) throw new Error(`获取${cfg.name}登录二维码失败`)
      const casCookie = mergeCookieString('', res.setCookies)
      const qrUrl = cfg.qrUrlBuilder(String(token))
      return {
        sessionId: randomUUID(),
        provider: cfg.id,
        qrUrl,
        qrImageDataUrl: await renderQrDataUrl(qrUrl),
        expiresAt: Date.now() + 3 * 60 * 1000,
        internal: { token, requestId, casCookie }
      }
    },

    async pollQrLogin(session) {
      if (Date.now() > session.expiresAt) return { status: 'expired', message: '二维码已过期' }
      const token = String(session.internal?.token ?? '')
      const requestId =
        cfg.casMethod === 'POST' ? String(Date.now()) : String(session.internal?.requestId ?? '')
      let casCookie = String(session.internal?.casCookie ?? '')
      const casHeaders =
        cfg.casReferer || cfg.casUserAgent
          ? {
              ...(cfg.casReferer ? { Referer: cfg.casReferer, Origin: new URL(cfg.casReferer).origin } : {}),
              ...(cfg.casUserAgent ? { 'User-Agent': cfg.casUserAgent } : {})
            }
          : undefined
      const res =
        cfg.casMethod === 'POST'
          ? await req(`${cfg.casBase}/cas/ajax/getServiceTicketByQrcodeToken`, {
              method: 'POST',
              cookie: casCookie || undefined,
              headers: {
                ...casHeaders,
                'Content-Type': 'application/x-www-form-urlencoded'
              },
              body:
                `client_id=${encodeURIComponent(cfg.qrClientId)}&v=1.2` +
                `&request_id=${encodeURIComponent(requestId)}&token=${encodeURIComponent(token)}`
            })
          : await req(
              `${cfg.casBase}/cas/ajax/getServiceTicketByQrcodeToken` +
                `?client_id=${cfg.qrClientId}&v=1.2&token=${encodeURIComponent(token)}&request_id=${encodeURIComponent(requestId)}`,
              { cookie: casCookie || undefined, headers: casHeaders }
            )
      casCookie = mergeCookieString(casCookie, res.setCookies)
      if (session.internal) session.internal.casCookie = casCookie

      const status = res.data?.status
      if (status === 2000000) {
        const st = res.data?.data?.members?.service_ticket
        if (!st) return { status: 'error', message: '未拿到 service_ticket' }
        const infoRes = await req(
          `${cfg.accountInfoUrl}?st=${encodeURIComponent(st)}${cfg.accountInfoExtraQs ?? ''}`,
          { cookie: casCookie || undefined }
        )
        if (infoRes.data && infoRes.data.success === false) {
          return {
            status: 'error',
            message: String(infoRes.data.msg || infoRes.data.code || '换取登录凭证失败')
          }
        }
        let cookie = mergeCookieString(casCookie, infoRes.setCookies)
        const drivePing = await req(`${cfg.driveBase}/config?${qsBase}&uc_param_str=`, {
          cookie: cookie || undefined
        })
        cookie = mergeCookieString(cookie, drivePing.setCookies)
        if (!cookie) return { status: 'error', message: '扫码成功但未获取到 Cookie' }
        const account = await provider.checkStatus({
          provider: cfg.id,
          cookie,
          nickname: infoRes.data?.data?.nickname || undefined
        })
        return { status: 'confirmed', message: '登录成功', _account: account }
      }
      if (status === 50004002 || status === 40001001) {
        return { status: 'expired', message: '二维码已失效，请刷新' }
      }
      if (status === 50004003 || res.data?.data?.members?.scan_status === 1) {
        return { status: 'scanned', message: '已扫码，请在客户端确认登录' }
      }
      return { status: 'pending' }
    },

    async loginWithManual(credential: string): Promise<StoredNetdiskAccount> {
      const cookie = credential.replace(/[\r\n]+/g, '').trim()
      if (!cookie || !cookie.includes('=')) {
        throw new Error(`请输入有效的${cfg.name} Cookie`)
      }
      return provider.checkStatus({ provider: cfg.id, cookie })
    },

    async checkStatus(account: StoredNetdiskAccount): Promise<StoredNetdiskAccount> {
      if (!account.cookie) throw makeAuthError(`未登录${cfg.name}`, 'UNAUTHENTICATED')
      const [infoRes, memberRes] = await Promise.all([
        req(`${cfg.accountInfoUrl}?fr=pc&platform=pc`, { cookie: account.cookie }),
        req(`${cfg.driveBase}/member?${qsBase}&fetch_subscribe=true&_ch=home`, {
          cookie: account.cookie
        })
      ])
      checkCode(memberRes, `检测${cfg.name}状态失败`)
      const mergedCookie = mergeCookieString(account.cookie, [
        ...(infoRes.data?.success !== false ? infoRes.setCookies : []),
        ...memberRes.setCookies
      ])
      const mData = memberRes.data?.data ?? {}
      const iData = infoRes.data?.data ?? {}
      const vipType =
        mData.member_type && mData.member_type !== 'NORMAL' ? String(mData.member_type) : undefined
      return {
        ...account,
        cookie: mergedCookie,
        nickname: iData.nickname || account.nickname || `${cfg.name}用户`,
        vipType,
        usedBytes: Number(mData.use_capacity ?? 0) || undefined,
        totalBytes: Number(mData.total_capacity ?? 0) || undefined,
        expired: false,
        checkedAt: Date.now()
      }
    },

    async listShareFiles(account, share): Promise<ShareFileItem[]> {
      if (!account.cookie) throw makeAuthError(`请先登录${cfg.name}`, 'UNAUTHENTICATED')
      const stoken = await fetchShareToken(account.cookie, share.shareId, share.passcode)

      const collected: ShareFileItem[] = []
      const walkDir = async (pdirFid: string, parentPath: string, depth: number): Promise<void> => {
        if (depth > MAX_DIR_DEPTH || collected.length >= MAX_SHARE_FILES) return
        for (let page = 1; page <= 10; page++) {
          const detailRes = await req(
            `${cfg.driveBase}/share/sharepage/detail?${qsBase}&pwd_id=${encodeURIComponent(
              share.shareId
            )}&stoken=${encodeURIComponent(stoken)}&pdir_fid=${encodeURIComponent(
              pdirFid
            )}&_page=${page}&_size=100&_fetch_total=1&_sort=file_type:asc,file_name:asc`,
            { cookie: account.cookie }
          )
          checkCode(detailRes, `读取${cfg.name}分享目录失败`)
          const list = (detailRes.data?.data?.list ?? []) as any[]
          if (!list.length) break
          const subDirs: Array<{ fid: string; name: string }> = []
          for (const item of list) {
            if (collected.length >= MAX_SHARE_FILES) break
            const isDir = Boolean(item.dir)
            const fileName = String(item.file_name ?? '')
            if (isDir) {
              subDirs.push({ fid: String(item.fid), name: fileName })
              continue
            }
            collected.push({
              provider: cfg.id,
              shareId: share.shareId,
              passcode: share.passcode,
              fileId: String(item.fid),
              fileName,
              fileSize: Number(item.size ?? 0) || 0,
              isDir: false,
              parentPath,
              shareFidToken: item.share_fid_token ? String(item.share_fid_token) : undefined
            })
          }
          for (const d of subDirs) {
            await walkDir(d.fid, `${parentPath}/${d.name}`, depth + 1)
          }
          const total = Number(detailRes.data?.metadata?._total ?? 0)
          if (list.length < 100 || page * 100 >= total) break
        }
      }

      await walkDir('0', '', 0)
      return filterVideoAndSubtitles(collected).videos
    },

    async resolvePlay(account, reqInfo: NetdiskPlayRequest): Promise<{
      resolved: NetdiskPlayResolved
      updatedAccount?: Partial<StoredNetdiskAccount>
    }> {
      if (!account.cookie) throw makeAuthError(`请先登录${cfg.name}`, 'UNAUTHENTICATED')
      const folderId = await ensureCacheFolder(
        account.cookie,
        reqInfo.cacheDirName,
        account.cacheFolderId
      )

      let stoken = await fetchShareToken(account.cookie, reqInfo.shareId, reqInfo.passcode)

      const fidList = [reqInfo.fileId]
      const tokenList = [reqInfo.shareFidToken ?? '']
      if (reqInfo.subtitleFileId && reqInfo.subtitleShareFidToken) {
        fidList.push(reqInfo.subtitleFileId)
        tokenList.push(reqInfo.subtitleShareFidToken)
      }

      const doSave = (curStoken: string, curTokens: string[]) =>
        req(`${cfg.driveBase}/share/sharepage/save?${qsBase}`, {
          method: 'POST',
          cookie: account.cookie!,
          body: {
            fid_list: fidList,
            fid_token_list: curTokens,
            to_pdir_fid: folderId,
            pwd_id: reqInfo.shareId,
            stoken: curStoken,
            pdir_fid: '0',
            scene: 'link'
          }
        })

      let saveRes = await doSave(stoken, tokenList)
      if (saveRes.data?.code === 41020) {
        // share_fid_token 与旧 stoken 绑定（如重开客户端直接播历史），刷新一次同批次 token 再试
        stoken = await fetchShareToken(account.cookie, reqInfo.shareId, reqInfo.passcode, true)
        const freshItems = await provider.listShareFiles(account, {
          provider: cfg.id,
          shareId: reqInfo.shareId,
          passcode: reqInfo.passcode,
          shareUrl: ''
        })
        const matched = freshItems.find((f) => f.fileId === reqInfo.fileId)
        if (matched?.shareFidToken) {
          const freshTokens = [matched.shareFidToken]
          if (reqInfo.subtitleFileId) {
            const subTok =
              matched.subtitles?.find((s) => s.fileId === reqInfo.subtitleFileId)?.shareFidToken ??
              tokenList[1] ??
              ''
            freshTokens.push(subTok)
          }
          saveRes = await doSave(stoken, freshTokens)
        }
      }
      checkCode(saveRes, `${cfg.name}单集转存失败`)
      const taskId = saveRes.data?.data?.task_id
      let savedFids: string[] =
        saveRes.data?.data?.save_as?.save_as_top_fids ??
        saveRes.data?.data?.task_resp?.data?.save_as?.save_as_top_fids ??
        []
      if (taskId && !savedFids.length) {
        const taskData = await pollTask(account.cookie, String(taskId))
        savedFids = taskData?.save_as?.save_as_top_fids ?? []
      }
      const savedVideoId = savedFids[0]
      if (!savedVideoId) throw new Error(`${cfg.name}转存成功但未返回文件 ID`)
      const savedSubtitleId = savedFids[1]

      const headers = {
        Cookie: account.cookie,
        Referer: cfg.referer,
        'User-Agent': cfg.userAgent
      }

      // 参考 Android 版 T.java / k0.java：夸克附加 acquire_dl_token，UC 附加 sys/ve/ut 参数
      const dlBody: Record<string, unknown> = {
        fids: savedSubtitleId ? [savedVideoId, savedSubtitleId] : [savedVideoId]
      }
      let dlUrl = `${cfg.driveBase}/file/download?${qsBase}`
      if (cfg.id === 'quark') {
        try {
          const ts = Date.now()
          const tokRes = await req(
            'https://drive-social-api.quark.cn/1/clouddrive/chat/conv/file/acquire_dl_token?pr=ucpro&fr=pc&sys=darwin&ve=3.19',
            {
              method: 'POST',
              cookie: account.cookie,
              body: {
                conversation_id: `300000${ts}`,
                conversation_type: 3,
                msg_id: `${ts}000`
              }
            }
          )
          const dlToken = tokRes.data?.data?.token
          if (typeof dlToken === 'string' && dlToken) dlBody.token = dlToken
        } catch {
          // 忽略 token 失败，回退常规下载请求
        }
      } else if (cfg.id === 'uc') {
        try {
          const utRes = await fetch('https://pc-api.uc.cn/1/clouddrive/file', {
            headers,
            signal: AbortSignal.timeout(5_000)
          })
          const ut = (await utRes.text()).trim()
          if (ut && !ut.startsWith('<') && !ut.startsWith('{')) {
            dlUrl = `${cfg.driveBase}/file/download?pr=UCBrowser&fr=pc&sys=win32&ve=1.8.6&ut=${encodeURIComponent(ut)}`
          }
        } catch {
          // 回退默认 download 参数
        }
      }

      const downloadRes = await req(dlUrl, {
        method: 'POST',
        cookie: account.cookie,
        body: dlBody
      })
      checkCode(downloadRes, `获取${cfg.name}原画直链失败`)
      const dlList = (downloadRes.data?.data ?? []) as Array<{ fid: string; download_url?: string }>
      const originalUrl =
        dlList.find((d) => d.fid === savedVideoId)?.download_url || dlList[0]?.download_url
      if (!originalUrl) throw new Error(`${cfg.name}未返回原画下载地址`)

      const subtitleUrl = savedSubtitleId
        ? dlList.find((d) => d.fid === savedSubtitleId)?.download_url
        : undefined

      let transcodeUrl: string | undefined
      try {
        const playRes = await req(`${cfg.driveBase}/file/v2/play?${qsBase}`, {
          method: 'POST',
          cookie: account.cookie,
          body: {
            fid: savedVideoId,
            resolutions: 'normal,low,high,super,2k,4k',
            supports: 'fhd,m3u8'
          }
        })
        const videoList = (playRes.data?.data?.video_list ?? []) as Array<{
          resolution?: string
          video_info?: { url?: string }
        }>
        const rank = ['4k', '2k', 'super', 'high', 'normal', 'low']
        videoList.sort((a, b) => {
          const ia = rank.indexOf((a.resolution ?? '').toLowerCase())
          const ib = rank.indexOf((b.resolution ?? '').toLowerCase())
          return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib)
        })
        transcodeUrl = videoList.find((v) => v.video_info?.url)?.video_info?.url
      } catch {
        // 转码接口失败不影响原画直链
      }

      return {
        resolved: {
          url: originalUrl,
          transcodeUrl,
          headers,
          fileName: reqInfo.fileName,
          fileSize: reqInfo.fileSize,
          format: detectMediaFormat(reqInfo.fileName),
          provider: cfg.id,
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
                    headers
                  }
                ]
              : undefined
        },
        updatedAccount: { cacheFolderId: folderId, cacheFolderName: reqInfo.cacheDirName }
      }
    },

    async cleanupCache(account, options): Promise<{ removedIds: string[]; errors: string[] }> {
      if (!account.cookie) return { removedIds: [], errors: [] }
      let targets = [...(options.fileIds ?? [])]
      const errors: string[] = []

      if (options.all) {
        try {
          const folderId = await ensureCacheFolder(
            account.cookie,
            options.cacheDirName,
            account.cacheFolderId
          )
          const res = await req(
            `${cfg.driveBase}/file/sort?${qsBase}&pdir_fid=${encodeURIComponent(folderId)}&_page=1&_size=200`,
            { cookie: account.cookie }
          )
          checkCode(res, '列出缓存目录失败')
          const list = (res.data?.data?.list ?? []) as Array<{ fid: string }>
          targets = Array.from(new Set([...targets, ...list.map((x) => String(x.fid))]))
        } catch (err) {
          errors.push((err as Error).message)
        }
      }

      if (!targets.length) return { removedIds: [], errors }

      try {
        const delRes = await req(`${cfg.driveBase}/file/delete?${qsBase}`, {
          method: 'POST',
          cookie: account.cookie,
          body: { action_type: 2, filelist: targets, exclude_fids: [] }
        })
        checkCode(delRes, `删除${cfg.name}缓存失败`)
        return { removedIds: targets, errors }
      } catch (err) {
        errors.push((err as Error).message)
        return { removedIds: [], errors }
      }
    }
  }

  return provider
}
