import { useCallback, useEffect, useMemo, useState } from 'react'
import type { LiveFavorite, ShareInspectResult, SiteFavorite } from '@shared/types'
import { EmptyState } from '@/components/EmptyState'
import { Icon } from '@/components/icons'
import { useApp } from '@/store/useApp'
import { relativeTime } from '@/utils/format'

const VALID_HINT = '分享码有效期 1 天，过期后无法接收；对方填入即可导入到自己的收藏。'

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
    default:
      return '站点'
  }
}

/** 手动勾选收藏的站点与直播源，生成分享码；或填入分享码接收他人分享 */
export function ShareCenter(): JSX.Element {
  const notify = useApp((s) => s.notify)
  const [sites, setSites] = useState<SiteFavorite[]>([])
  const [liveSources, setLiveSources] = useState<LiveFavorite[]>([])
  const [selSites, setSelSites] = useState<string[]>([])
  const [selLive, setSelLive] = useState<string[]>([])
  const [shareCode, setShareCode] = useState('')
  const [generating, setGenerating] = useState(false)
  const [receiveCode, setReceiveCode] = useState('')
  const [inspecting, setInspecting] = useState(false)
  const [inspectResult, setInspectResult] = useState<ShareInspectResult | null>(null)
  const [importing, setImporting] = useState(false)

  const reload = useCallback(async (): Promise<void> => {
    try {
      const [s, v] = await Promise.all([
        window.api.live.siteFavs.list(),
        window.api.live.favs.list()
      ])
      setSites(s)
      setLiveSources(v)
      setSelSites((prev) => prev.filter((id) => s.some((x) => x.id === id)))
      setSelLive((prev) => prev.filter((id) => v.some((x) => x.id === id)))
    } catch (err) {
      notify(`读取收藏失败：${(err as Error).message}`, 'danger')
    }
  }, [notify])

  useEffect(() => {
    void reload()
    const off1 = window.api.live.siteFavs.onChanged(() => void reload())
    const off2 = window.api.live.favs.onChanged(() => void reload())
    return () => {
      off1()
      off2()
    }
  }, [reload])

  const toggle = (list: string[], id: string, set: (v: string[]) => void): void => {
    set(list.includes(id) ? list.filter((x) => x !== id) : [...list, id])
  }

  const selectedCount = selSites.length + selLive.length
  const allSelected = selectedCount > 0

  const generate = useCallback(async (): Promise<void> => {
    if (!allSelected) return
    setGenerating(true)
    try {
      const code = await window.api.live.share.encode({
        v: 1,
        createdAt: Date.now(),
        sites: sites.filter((f) => selSites.includes(f.id)),
        liveSources: liveSources.filter((f) => selLive.includes(f.id))
      })
      setShareCode(code)
      notify(`已生成分享码（${selSites.length} 个站点、${selLive.length} 个直播源），1 天内有效`, 'success')
    } catch (err) {
      notify(`生成分享码失败：${(err as Error).message}`, 'danger')
    } finally {
      setGenerating(false)
    }
  }, [allSelected, sites, liveSources, selSites, selLive, notify])

  const copyCode = useCallback(async (): Promise<void> => {
    if (!shareCode) return
    try {
      await navigator.clipboard.writeText(shareCode)
      notify('分享码已复制，发给其他用户填入即可接收', 'success')
    } catch {
      notify('复制失败，请手动选中分享码复制', 'warn')
    }
  }, [shareCode, notify])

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

  const doImport = useCallback(async (): Promise<void> => {
    setImporting(true)
    try {
      const res = await window.api.live.share.import(receiveCode)
      if (!res.ok) {
        setInspectResult({ ok: false, expired: res.expired, error: res.error })
        notify(res.error ?? '导入失败', 'warn')
        return
      }
      notify(`已接收分享：新增 ${res.sites} 个站点、${res.liveSources} 个直播源`, 'success')
      setReceiveCode('')
      setInspectResult(null)
      await reload()
    } catch (err) {
      notify(`导入分享失败：${(err as Error).message}`, 'danger')
    } finally {
      setImporting(false)
    }
  }, [receiveCode, reload, notify])

  const removeSite = useCallback(
    async (fav: SiteFavorite): Promise<void> => {
      await window.api.live.siteFavs.remove(fav.id)
      await reload()
      notify(`已取消收藏站点「${fav.name}」`, 'success')
    },
    [reload, notify]
  )
  const removeLive = useCallback(
    async (fav: LiveFavorite): Promise<void> => {
      await window.api.live.favs.remove(fav.id)
      await reload()
      notify(`已取消收藏直播源「${fav.name}」`, 'success')
    },
    [reload, notify]
  )

  const empty = !sites.length && !liveSources.length
  const countLabel = useMemo(
    () => `已收藏 ${sites.length} 个站点 · ${liveSources.length} 个直播源`,
    [sites.length, liveSources.length]
  )

  return (
    <div className="share-center">
      <div className="panel share-panel">
        <div className="section-head">
          <div>
            <div className="section-title">生成分享码</div>
            <div className="text-3 fs-12">
              {countLabel}。勾选要分享的收藏站点与直播源，生成一段文本分享码；{VALID_HINT}
            </div>
          </div>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={!allSelected || generating}
            onClick={() => void generate()}
          >
            {generating ? <span className="spin" /> : <Icon name="link" size={13} />}
            生成分享码（{selectedCount}）
          </button>
        </div>

        {empty ? (
          <EmptyState
            icon={<Icon name="star" size={26} />}
            title="还没有收藏的站点或直播源"
            desc="在首页「选择首页来源」旁点「收藏站点」收藏影视站点，或在电视直播页收藏直播源，之后即可在此勾选分享。"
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
            {liveSources.length ? (
              <div className="share-pick-col">
                <div className="share-pick-title">收藏的直播源（{liveSources.length}）</div>
                <div className="share-pick-list">
                  {liveSources.map((f) => {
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
                              {f.channels.length} 条线路
                              {f.note ? ` · ${f.note}` : ''}
                            </span>
                          </span>
                        </label>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          title="取消收藏此直播源"
                          onClick={() => void removeLive(f)}
                        >
                          <Icon name="trash" size={13} />
                        </button>
                      </div>
                    )
                  })}
                </div>
              </div>
            ) : null}
          </div>
        )}

        {shareCode ? (
          <div className="share-code-box">
            <div className="share-code-head">
              <span className="text-3 fs-12">生成的分享码（1 天内有效）</span>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => void copyCode()}>
                <Icon name="link" size={13} />
                复制分享码
              </button>
            </div>
            <textarea className="input share-code-text" readOnly value={shareCode} rows={4} />
          </div>
        ) : null}
      </div>

      <div className="panel share-panel">
        <div className="section-head">
          <div>
            <div className="section-title">接收分享</div>
            <div className="text-3 fs-12">填入其他用户发来的分享码，可先预览内容再导入；超过 1 天有效期的分享码无法接收。</div>
          </div>
        </div>
        <div className="share-receive-row">
          <textarea
            className="input share-code-text"
            placeholder="在此粘贴分享码（以 YH1- 开头）"
            value={receiveCode}
            rows={3}
            onChange={(e) => {
              setReceiveCode(e.target.value)
              setInspectResult(null)
            }}
          />
          <div className="share-receive-actions">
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
              导入收藏
            </button>
          </div>
        </div>
        {inspectResult ? (
          inspectResult.ok ? (
            <div className="share-inspect ok">
              <Icon name="check" size={14} />
              <span>
                分享有效 · 生成于 {inspectResult.createdAt ? relativeTime(inspectResult.createdAt) : '未知时间'} ·
                含 {inspectResult.sites?.length ?? 0} 个站点、{inspectResult.liveSources?.length ?? 0} 个直播源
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
