import { useEffect } from 'react'
import { NavLink, Navigate, Route, Routes } from 'react-router-dom'
import { YscTopNav } from '@/components/YscTopNav'
import { Toasts } from '@/components/Toasts'
import { useApp } from '@/store/useApp'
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
        <div className="boot-logo">影</div>
        <div className="boot-text">正在加载本地配置…</div>
      </div>
    )
  }

  const noSources = sources.length === 0
  const homeElement = noSources ? <FirstRun /> : <Home />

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

/** 首次启动：还没有任何配置源，引导用户先导入订阅或一键添加内置模板 */
function FirstRun(): JSX.Element {
  return (
    <div className="page">
      <div className="first-run">
        <div className="first-run-logo">影</div>
        <h1 className="first-run-title">欢迎使用影音盒子</h1>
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
