import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ConfigSharePayload, LiveFavorite, LiveSourceSnapshot, ShareInspectResult, SiteFavorite } from '@shared/types'
import { EmptyState } from '@/components/EmptyState'
import { Icon } from '@/components/icons'
import { useApp } from '@/store/useApp'
import { relativeTime } from '@/utils/format'
import { downloadShareJsonFile, readShareFile } from '@/utils/shareFile'

const VALID_HINT = '云端短码有效期 1 天；对方填入后会自动新建为一条配置源，站点与直播源立即生效。'

function siteTypeLabel(type: SiteFavorite['type']): string {
  switch (type) {
    case 0:
      return 'Java 蜘蛛'
    case 1:
      return '网页规则'
    case 2:
      return '未知'
    case 3:
      return '苹果CMS'
    case 4:
      return 'CMS 变体'
    case 'netdisk_spider':
      return '网盘模板'
    case 'js_spider':
      return 'JS 规则'
    case 't4':
      return 'T4 接口'
    case 'csp_jar':
      return '虫包站'
    case 'xml_cms':
      return 'XML CMS'
    default:
      return '站点'
  }
}

/** 手动勾选收藏的站点与直播源，生成云端短码或导出 JSON；也可填入云端短码/分享码/文件接收他人分享 */
export function ShareCenter(): JSX.Element {
  const notify = useApp((s) => s.notify)
  const refreshSources = useApp((s) => s.refreshSources)
  const refreshSites = useApp((s) => s.refreshSites)
  const [configName, setConfigName] = useState('我的精选分享')
  const [sites, setSites] = useState<SiteFavorite[]>([])
  /** 当前已加载站点按 key 索引的 ext / spider.jar，用于给旧收藏补全 */
  const [jarByKey, setJarByKey] = useState<Record<string, string>>({})
  const [extByKey, setExtByKey] = useState<Record<string, string>>({})
  const [liveSources, setLiveSources] = useState<LiveFavorite[]>([])
  const [livePool, setLivePool] = useState<LiveSourceSnapshot[]>([])
  /** 动态订阅按 url 索引的刷新间隔（分钟），分享时随 subscriptions 一起传递 */
  const [refreshByUrl, setRefreshByUrl] = useState<Record<string, number>>({})
  const [poolLoading, setPoolLoading] = useState(false)
  const [selSites, setSelSites] = useState<string[]>([])
  const [selLive, setSelLive] = useState<string[]>([])
  const [cloudCode, setCloudCode] = useState('')
  const [cloudUploading, setCloudUploading] = useState(false)
  const [receiveCode, setReceiveCode] = useState('')
  const [inspecting, setInspecting] = useState(false)
  const [inspectResult, setInspectResult] = useState<ShareInspectResult | null>(null)
  const [importing, setImporting] = useState(false)
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  const reload = useCallback(async (): Promise<void> => {
    try {
      const [s, v, loaded] = await Promise.all([
        window.api.live.siteFavs.list(),
        window.api.live.favs.list(),
        window.api.sites.list()
      ])
      const jars: Record<string, string> = {}
      const exts: Record<string, string> = {}
      for (const site of loaded) {
        const jar = site.spiderJar ?? site.jar
        if (jar) jars[site.key] = jar
        if (site.ext) exts[site.key] = site.ext
      }
      setJarByKey(jars)
      setExtByKey(exts)
      setSites(s)
      setLiveSources(v)
      setSelSites((prev) => prev.filter((id) => s.some((x) => x.id === id)))
    } catch (err) {
      notify(`读取收藏失败：${(err as Error).message}`, 'danger')
    }
  }, [notify])

  /** 直播页汇总到的全部直播源（收藏 / 动态订阅 / 配置源），都可勾选，不必先收藏 */
  const reloadPool = useCallback(async (force = false): Promise<void> => {
    setPoolLoading(true)
    try {
      const [res, subs] = await Promise.all([window.api.live.load(force), window.api.live.subs.list()])
      const snaps = res.sourceSnapshots ?? []
      const refresh: Record<string, number> = {}
      for (const s of subs) refresh[s.url.toLowerCase()] = s.refreshMinutes
      setRefreshByUrl(refresh)
      setLivePool(snaps)
      setSelLive((prev) => prev.filter((id) => snaps.some((x) => x.id === id)))
    } catch (err) {
      notify(`读取直播页直播源失败：${(err as Error).message}`, 'warn')
    } finally {
      setPoolLoading(false)
    }
  }, [notify])

  useEffect(() => {
    void reload()
    void reloadPool()
    const off1 = window.api.live.siteFavs.onChanged(() => void reload())
    const off2 = window.api.live.favs.onChanged(() => {
      void reload()
      void reloadPool()
    })
    const off3 = window.api.live.subs.onChanged(() => void reloadPool())
    return () => {
      off1()
      off2()
      off3()
    }
  }, [reload, reloadPool])

  const toggle = (list: string[], id: string, set: (v: string[]) => void): void => {
    set(list.includes(id) ? list.filter((x) => x !== id) : [...list, id])
  }

  const selectedCount = selSites.length + selLive.length
  const allSelected = selectedCount > 0

  /** 把勾选的站点与直播源打包成一份标准配置源 JSON（可被软件「配置源」直接导入） */
  const payload = useCallback((): ConfigSharePayload => ({
    format: 'tvbox-desktop/1',
    name: configName.trim() || '我的精选分享',
    // 旧版收藏可能没保存 ext / spiderJar，从当前已加载站点按 key 补全，保证导入后可用
    sites: sites
      .filter((f) => selSites.includes(f.id))
      .map((f) => {
        const jar = f.spiderJar ?? jarByKey[f.key]
        const ext = f.ext ?? extByKey[f.key]
        return {
          key: f.key,
          name: f.name,
          type: f.type,
          api: f.api,
          ...(f.header ? { header: f.header } : {}),
          ...(ext ? { ext } : {}),
          ...(jar ? { jar } : {})
        }
      }),
    // 配置源 lives 存订阅地址（m3u / txt），保证导出的 JSON 作为标准配置源完整可用
    lives: livePool
      .filter((f) => selLive.includes(f.id) && /^https?:\/\//i.test(f.url))
      .map((f) => ({ name: f.name, type: 0, url: f.url })),
    // 动态订阅源单独标记：对方导入后恢复为动态订阅（定时联网刷新），而非静态配置源 lives
    subscriptions: livePool
      .filter((f) => selLive.includes(f.id) && f.kind === 'subscription' && /^https?:\/\//i.test(f.url))
      .map((f) => ({
        name: f.name,
        url: f.url,
        ...(refreshByUrl[f.url.toLowerCase()] ? { refreshMinutes: refreshByUrl[f.url.toLowerCase()] } : {})
      }))
  }), [configName, sites, jarByKey, extByKey, livePool, selSites, selLive, refreshByUrl])

  /** 把分享 JSON 上传到公共粘贴服务，得到 5 位云端短码 */
  const uploadCloud = useCallback(async (): Promise<void> => {
    if (!allSelected) return
    setCloudUploading(true)
    try {
      const res = await window.api.live.share.uploadJson(payload())
      if (!res.ok || !res.code) {
        notify(res.error ?? '生成云端短码失败', 'warn')
        return
      }
      setCloudCode(res.code)
      notify(`已生成云端短码 ${res.code}，对方填入后会自动新建为一条配置源，1 天内有效`, 'success')
    } catch (err) {
      notify(`生成云端短码失败：${(err as Error).message}`, 'danger')
    } finally {
      setCloudUploading(false)
    }
  }, [allSelected, payload, notify])

  /** 导出标准配置源 JSON 文件（可直接作为配置源导入，长期有效） */
  const exportJson = useCallback(async (): Promise<void> => {
    if (!allSelected) return
    try {
      const json = await window.api.live.share.buildConfigJson(payload())
      downloadShareJsonFile(json)
      notify('已导出配置源 JSON 文件，对方可在「配置源」中直接导入', 'success')
    } catch (err) {
      notify(`导出配置源 JSON 文件失败：${(err as Error).message}`, 'danger')
    }
  }, [allSelected, payload, notify])

  const copyText = useCallback(
    async (text: string, okMsg: string): Promise<void> => {
      if (!text) return
      try {
        await navigator.clipboard.writeText(text)
        notify(okMsg, 'success')
      } catch {
        notify('复制失败，请手动选中复制', 'warn')
      }
    },
    [notify]
  )

  const copyCloudCode = useCallback(
    () => copyText(cloudCode, `云端短码 ${cloudCode} 已复制，发给对方填入即可接收`),
    [copyText, cloudCode]
  )

  const inspect = useCallback(async (): Promise<void> => {
    setInspectResult(null)
    if (!receiveCode.trim()) {
      notify('请先填入分享码', 'warn')
      return
    }
    setInspecting(true)
    try {
      const res = await window.api.live.share.inspect(receiveCode)
      setInspectResult(res)
    } catch (err) {
      notify(`解析分享码失败：${(err as Error).message}`, 'danger')
    } finally {
      setInspecting(false)
    }
  }, [receiveCode, notify])

  const onPickFile = useCallback(async (file: File): Promise<void> => {
    try {
      const text = await readShareFile(file)
      setReceiveCode(text)
      setInspectResult(null)
      notify(`已读取分享文件「${file.name}」，可解析预览或直接导入`, 'success')
    } catch (err) {
      notify(`读取分享文件失败：${(err as Error).message}`, 'danger')
    }
  }, [notify])

  const doImport = useCallback(async (): Promise<void> => {
    setImporting(true)
    try {
      const res = await window.api.live.share.import(receiveCode)
      if (!res.ok) {
        setInspectResult({ ok: false, expired: res.expired, error: res.error })
        notify(res.error ?? '导入失败', 'warn')
        return
      }
      if (res.sourceName) {
        notify(`已新建配置源「${res.sourceName}」：${res.sites} 个站点、${res.liveSources} 条直播订阅`, 'success')
      } else {
        notify(`已接收分享：新增 ${res.sites} 个站点、${res.liveSources} 个直播源`, 'success')
      }
      setReceiveCode('')
      setInspectResult(null)
      await Promise.all([reload(), refreshSources(), refreshSites()])
    } catch (err) {
      notify(`导入分享失败：${(err as Error).message}`, 'danger')
    } finally {
      setImporting(false)
    }
  }, [receiveCode, reload, refreshSources, refreshSites, notify])

  const removeSite = useCallback(
    async (fav: SiteFavorite): Promise<void> => {
      await window.api.live.siteFavs.remove(fav.id)
      await reload()
      notify(`已取消收藏站点「${fav.name}」`, 'success')
    },
    [reload, notify]
  )
  const removeLive = useCallback(
    async (snap: LiveSourceSnapshot): Promise<void> => {
      const target =
        liveSources.find((x) => x.id === snap.id.replace(/^favorite:/, '')) ??
        liveSources.find((x) => x.name === snap.name && x.url === snap.url)
      if (!target) return
      await window.api.live.favs.remove(target.id)
      await reload()
      await reloadPool()
      notify(`已取消收藏直播源「${snap.name}」（仍可在下方列表勾选分享）`, 'success')
    },
    [liveSources, reload, reloadPool, notify]
  )

  const empty = !sites.length && !livePool.length
  const countLabel = useMemo(
    () =>
      `已收藏 ${sites.length} 个站点 · 直播页共 ${livePool.length} 个可勾选直播源（含 ${liveSources.length} 个已收藏）`,
    [sites.length, livePool.length, liveSources.length]
  )
  const liveKindLabel = (kind?: LiveSourceSnapshot['kind']): string =>
    kind === 'favorite' ? '收藏' : kind === 'subscription' ? '订阅' : '配置源'

  return (
    <div className="share-center">
      <div className="panel share-panel">
        <div className="section-head">
          <div>
            <div className="section-title">打包精选配置为云端短码</div>
            <div className="text-3 fs-12">
              {countLabel}。勾选喜欢的点播站点与直播源，打包成一份标准配置源 JSON（直播源按订阅地址保存），
              压缩为云端短码；{VALID_HINT}
            </div>
          </div>
          <div className="share-gen-actions">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={!allSelected || cloudUploading}
              onClick={() => void uploadCloud()}
            >
              {cloudUploading ? <span className="spin" /> : <Icon name="link" size={13} />}
              生成云端短码（{selectedCount}）
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={!allSelected}
              onClick={() => void exportJson()}
            >
              <Icon name="download" size={13} />
              导出配置源 JSON
            </button>
          </div>
        </div>

        <div className="share-config-name">
          <span className="text-3 fs-12">配置源名称</span>
          <input
            className="input"
            type="text"
            maxLength={60}
            placeholder="给这份精选配置起个名字"
            value={configName}
            onChange={(e) => setConfigName(e.target.value)}
          />
        </div>

        {poolLoading && !livePool.length ? (
          <div className="share-pool-loading">
            <span className="spin" />
            <span>正在汇总直播页全部直播源（含未收藏 / 订阅 / 配置源）…</span>
          </div>
        ) : empty ? (
          <EmptyState
            icon={<Icon name="star" size={26} />}
            title="还没有可分享的站点或直播源"
            desc="在首页「选择首页来源」旁点星标收藏影视站点；直播源无需收藏即可勾选，前往「电视直播」导入含频道列表的配置源或添加动态订阅后，点上方刷新即可。"
          />
        ) : (
          <div className="share-pick-grid">
            {sites.length ? (
              <div className="share-pick-col">
                <div className="share-pick-title">收藏的站点（{sites.length}）</div>
                <div className="share-pick-list">
                  {sites.map((f) => {
                    const checked = selSites.includes(f.id)
                    return (
                      <div className={`share-pick-row${checked ? ' checked' : ''}`} key={f.id}>
                        <label className="share-pick-check">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggle(selSites, f.id, setSelSites)}
                          />
                          <span className="share-pick-info">
                            <span className="share-pick-name truncate" title={f.name}>
                              {f.name}
                            </span>
                            <span className="text-3 fs-12 truncate">
                              {siteTypeLabel(f.type)}
                              {f.sourceName ? ` · 来自 ${f.sourceName}` : ''}
                              {f.note ? ` · ${f.note}` : ''}
                            </span>
                          </span>
                        </label>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          title="取消收藏此站点"
                          onClick={() => void removeSite(f)}
                        >
                          <Icon name="trash" size={13} />
                        </button>
                      </div>
                    )
                  })}
                </div>
              </div>
            ) : null}
            <div className="share-pick-col">
              <div className="share-pick-head">
                <span className="share-pick-title">直播源（{livePool.length}）</span>
                <div className="share-pick-tools">
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={poolLoading}
                    onClick={() => void reloadPool(true)}
                  >
                    {poolLoading ? <span className="spin" /> : <Icon name="refresh" size={12} />}
                    刷新
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={!livePool.length}
                    onClick={() =>
                      setSelLive(selLive.length === livePool.length ? [] : livePool.map((x) => x.id))
                    }
                  >
                    {selLive.length === livePool.length && livePool.length ? '全不选' : '全选'}
                  </button>
                </div>
              </div>
              {livePool.length ? (
                <div className="share-pick-list">
                  {livePool.map((f) => {
                    const checked = selLive.includes(f.id)
                    return (
                      <div className={`share-pick-row${checked ? ' checked' : ''}`} key={f.id}>
                        <label className="share-pick-check">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggle(selLive, f.id, setSelLive)}
                          />
                          <span className="share-pick-info">
                            <span className="share-pick-name truncate" title={f.name}>
                              {f.name}
                            </span>
                            <span className="text-3 fs-12 truncate">
                              {liveKindLabel(f.kind)} · {f.channels.length} 条线路
                              {f.note ? ` · ${f.note}` : ''}
                            </span>
                          </span>
                        </label>
                        {f.kind === 'favorite' ? (
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            title="取消收藏此直播源（取消后仍可在列表勾选分享）"
                            onClick={() => void removeLive(f)}
                          >
                            <Icon name="trash" size={13} />
                          </button>
                        ) : null}
                      </div>
                    )
                  })}
                </div>
              ) : (
                <div className="text-3 fs-12 share-pick-empty">
                  直播页暂未汇总到直播源，可点「刷新」重新拉取，或前往「电视直播」添加动态订阅。
                </div>
              )}
            </div>
          </div>
        )}

        {cloudCode ? (
          <div className="share-cloud-box">
            <div className="share-cloud-label">
              <Icon name="link" size={13} />
              云端短码（1 天内有效，对方在「接收分享」填入即可自动新建为一条配置源）
            </div>
            <div className="share-cloud-row">
              <span className="share-cloud-code">{cloudCode}</span>
              <button type="button" className="btn btn-primary btn-sm" onClick={() => void copyCloudCode()}>
                <Icon name="link" size={13} />
                复制短码
              </button>
            </div>
          </div>
        ) : null}

      </div>

      <div className="panel share-panel">
        <div className="section-head">
          <div>
            <div className="section-title">接收分享 / 导入配置源</div>
            <div className="text-3 fs-12">
              填入 5 位云端短码、粘贴分享 JSON，或选择配置源 .json / .yhshare 文件，可先预览再导入；
              导入后自动新建为一条配置源（兼容旧版分享码与收藏导入）。
            </div>
          </div>
        </div>
        <div className="share-receive-row">
          <textarea
            className="input share-code-text"
            placeholder="填入 5 位云端短码，或粘贴 YH 分享码 / 分享 JSON，或点下方「从文件读取」"
            value={receiveCode}
            rows={3}
            onChange={(e) => {
              setReceiveCode(e.target.value)
              setInspectResult(null)
            }}
          />
          <div className="share-receive-actions">
            <input
              ref={fileInputRef}
              type="file"
              accept=".yhshare,.json,text/plain"
              style={{ display: 'none' }}
              onChange={(e) => {
                const f = e.target.files?.[0]
                if (f) void onPickFile(f)
                e.target.value = ''
              }}
            />
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => fileInputRef.current?.click()}
            >
              <Icon name="file" size={13} />
              从文件读取
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={!receiveCode.trim() || inspecting}
              onClick={() => void inspect()}
            >
              {inspecting ? <span className="spin" /> : <Icon name="search" size={13} />}
              解析预览
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={!receiveCode.trim() || importing || inspecting}
              onClick={() => void doImport()}
            >
              {importing ? <span className="spin" /> : <Icon name="download" size={13} />}
              导入为新配置源
            </button>
          </div>
        </div>
        {inspectResult ? (
          inspectResult.ok ? (
            <div className="share-inspect ok">
              <Icon name="check" size={14} />
              <span>
                {inspectResult.config ? (
                  <>
                    配置源「{inspectResult.config.name}」· 含 {inspectResult.config.siteCount} 个站点、
                    {inspectResult.config.liveCount} 条直播订阅
                    {inspectResult.config.subscriptionCount
                      ? `（其中 ${inspectResult.config.subscriptionCount} 条为动态订阅，导入后保持定时刷新）`
                      : ''}
                    · 导入后自动新建为一条配置源
                  </>
                ) : (
                  <>
                    分享有效 · 生成于{' '}
                    {inspectResult.createdAt ? relativeTime(inspectResult.createdAt) : '未知时间'} · 含{' '}
                    {inspectResult.sites?.length ?? 0} 个站点、{inspectResult.liveSources?.length ?? 0} 个直播源
                    （旧版分享，导入到收藏）
                  </>
                )}
              </span>
            </div>
          ) : (
            <div className="share-inspect bad">
              <Icon name="alert" size={14} />
              <span>{inspectResult.error ?? '分享码无效'}</span>
            </div>
          )
        ) : null}
      </div>
    </div>
  )
}
