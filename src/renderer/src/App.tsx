import { useCallback, useEffect, useRef, useState } from 'react'
import { NavLink, Navigate, Route, Routes } from 'react-router-dom'
import { YscTopNav } from '@/components/YscTopNav'
import { Toasts } from '@/components/Toasts'
import { Icon } from '@/components/icons'
import { useApp } from '@/store/useApp'
import { readShareFile } from '@/utils/shareFile'
import type { ShareInspectResult } from '@shared/types'
import { Home } from '@/pages/Home'
import { Search } from '@/pages/Search'
import { Detail } from '@/pages/Detail'
import { Player } from '@/pages/Player'
import { Live } from '@/pages/Live'
import { Library } from '@/pages/Library'
import { Netdisk } from '@/pages/Netdisk'
import { Settings } from '@/pages/Settings'
import '@/styles/pages.css'
import '@/styles/ysc.css'

export default function App(): JSX.Element {
  const ready = useApp((s) => s.ready)
  const init = useApp((s) => s.init)
  const sources = useApp((s) => s.sources)
  // 分享码可能只含直播源（不含站点），导入成功也应允许离开欢迎页进入主界面
  const [shareEntered, setShareEntered] = useState(false)

  useEffect(() => {
    void init()
  }, [init])

  // 老板键隐藏窗口时按设置暂停所有正在播放的音视频，恢复窗口后不自动续播
  useEffect(() => {
    const bossKey = window.api?.bossKey
    if (!bossKey?.onVisibilityChange) return
    return bossKey.onVisibilityChange((event) => {
      if (!event.hidden || !event.pauseOnHide) return
      document.querySelectorAll<HTMLMediaElement>('video, audio').forEach((media) => {
        try {
          media.pause()
        } catch {
          // 忽略媒体元素已销毁等异常
        }
      })
    })
  }, [])

  if (!ready) {
    return (
      <div className="boot">
        <div className="boot-logo">爆</div>
        <div className="boot-text">正在加载本地配置…</div>
      </div>
    )
  }

  const noSources = sources.length === 0 && !shareEntered
  const homeElement = noSources ? <FirstRun onShared={() => setShareEntered(true)} /> : <Home />

  return (
    <div className="app-shell ysc-shell">
      <div className="app-main">
        <YscTopNav />
        <main className="app-content">
          <Routes>
            <Route path="/" element={homeElement} />
            <Route path="/search" element={<Search />} />
            <Route path="/detail/:siteKey/:vodId" element={<Detail />} />
            <Route path="/play/:siteKey/:vodId/:lineIndex/:epIndex" element={<Player />} />
            <Route path="/live" element={<Live />} />
            <Route path="/library" element={<Library />} />
            <Route path="/sites" element={<Navigate to="/settings?tab=sources#site-manager" replace />} />
            <Route path="/netdisk" element={<Netdisk />} />
            <Route path="/settings" element={<Settings />} />
            <Route path="*" element={homeElement} />
          </Routes>
        </main>
      </div>
      <Toasts />
    </div>
  )
}

/** 首次启动：还没有任何配置源，引导用户导入订阅配置或填入分享码接收分享 */
function FirstRun({ onShared }: { onShared: () => void }): JSX.Element {
  const notify = useApp((s) => s.notify)
  const refreshSources = useApp((s) => s.refreshSources)
  const refreshSites = useApp((s) => s.refreshSites)
  const [code, setCode] = useState('')
  const [inspecting, setInspecting] = useState(false)
  const [inspectResult, setInspectResult] = useState<ShareInspectResult | null>(null)
  const [importing, setImporting] = useState(false)
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  const onPickFile = useCallback(async (file: File): Promise<void> => {
    try {
      const text = await readShareFile(file)
      setCode(text)
      setInspectResult(null)
      notify(`已读取分享文件「${file.name}」，可解析预览或直接导入`, 'success')
    } catch (err) {
      notify(`读取分享文件失败：${(err as Error).message}`, 'danger')
    }
  }, [notify])

  const inspect = useCallback(async (): Promise<void> => {
    setInspectResult(null)
    if (!code.trim()) {
      notify('请先填入分享码', 'warn')
      return
    }
    setInspecting(true)
    try {
      setInspectResult(await window.api.live.share.inspect(code))
    } catch (err) {
      notify(`解析分享码失败：${(err as Error).message}`, 'danger')
    } finally {
      setInspecting(false)
    }
  }, [code, notify])

  const doImport = useCallback(async (): Promise<void> => {
    setImporting(true)
    try {
      // 新配置源分享会自动新建为一条配置源；旧分享由 applySites 落地站点，导入后即可搜索观看
      const res = await window.api.live.share.import(code, { applySites: true })
      if (!res.ok) {
        setInspectResult({ ok: false, expired: res.expired, error: res.error })
        notify(res.error ?? '导入失败', 'warn')
        return
      }
      notify(
        res.sourceName
          ? `已新建配置源「${res.sourceName}」：${res.sites} 个站点、${res.liveSources} 条直播订阅`
          : `已接收分享：新增 ${res.sites} 个站点、${res.liveSources} 个直播源`,
        'success'
      )
      setCode('')
      setInspectResult(null)
      await Promise.all([refreshSources(), refreshSites()])
      // 若分享里只有直播源、没有站点，配置源仍为 0，手动允许进入主界面查看直播
      if (!res.sites) onShared()
    } catch (err) {
      notify(`导入分享失败：${(err as Error).message}`, 'danger')
    } finally {
      setImporting(false)
    }
  }, [code, refreshSources, refreshSites, onShared, notify])

  return (
    <div className="page">
      <div className="first-run">
        <div className="first-run-logo">爆</div>
        <h1 className="first-run-title">欢迎使用爆米花</h1>
        <p className="first-run-desc">
          不内置任何影视站点内容。添加配置源（支持单仓 / 多仓 / 猫源 jar 虫包）即可开始搜索与观看；如需播放 4K 网盘资源，可再前往「网盘」扫码登录。
        </p>
        <div className="first-run-actions">
          <NavLink to="/settings" className="btn btn-primary">
            导入订阅配置
          </NavLink>
          <NavLink to="/netdisk" className="btn">
            登录网盘账号（可选）
          </NavLink>
        </div>

        <div className="first-run-share">
          <div className="first-run-share-title">
            <Icon name="link" size={14} />
            已有朋友发来的 5 位云端短码、分享码或分享文件？填入即可接收站点与直播源
          </div>
          <textarea
            className="input first-run-share-code"
            rows={3}
            placeholder="填入 5 位云端短码，或粘贴 YH 分享码 / 分享 JSON，或点「从文件读取」"
            value={code}
            onChange={(e) => {
              setCode(e.target.value)
              setInspectResult(null)
            }}
          />
          <div className="first-run-share-actions">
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
              disabled={!code.trim() || inspecting}
              onClick={() => void inspect()}
            >
              {inspecting ? <span className="spin" /> : <Icon name="search" size={13} />}
              解析预览
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={!code.trim() || importing || inspecting}
              onClick={() => void doImport()}
            >
              {importing ? <span className="spin" /> : <Icon name="download" size={13} />}
              导入分享
            </button>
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
                        ? `（其中 ${inspectResult.config.subscriptionCount} 条为动态订阅）`
                        : ''}
                      · 导入后自动新建为一条配置源
                    </>
                  ) : (
                    <>
                      分享有效 · 含 {inspectResult.sites?.length ?? 0} 个站点、
                      {inspectResult.liveSources?.length ?? 0} 个直播源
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

        <div className="first-run-steps">
          <div className="first-run-step">
            <span className="first-run-num">1</span>
            <div>
              <b>添加配置源</b>
              <div className="text-3 fs-12">前往设置导入自己的订阅地址 / 本地 JSON，支持单仓、多仓与虫包 jar</div>
            </div>
          </div>
          <div className="first-run-step">
            <span className="first-run-num">2</span>
            <div>
              <b>登录网盘账号（可选）</b>
              <div className="text-3 fs-12">在「网盘账号」扫码登录夸克 / UC / 阿里 / 百度网盘，解锁 4K 原画播放</div>
            </div>
          </div>
          <div className="first-run-step">
            <span className="first-run-num">3</span>
            <div>
              <b>搜索并开始观看</b>
              <div className="text-3 fs-12">支持多源聚合搜索、广告过滤、弹幕与外部播放器硬解</div>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
