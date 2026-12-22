import { useEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { useApp } from '@/store/useApp'
import { Icon, type IconName } from './icons'

interface NavTile {
  id: string
  label: string
  icon: IconName
  to: string
  /** 对应路径下的 tab 参数（用于区分 配置/设置、收藏/历史） */
  tab?: string
}

const NAV_TILES: NavTile[] = [
  { id: 'home', label: '首页', icon: 'home', to: '/' },
  { id: 'history', label: '历史', icon: 'clock', to: '/library?tab=history', tab: 'history' },
  { id: 'live', label: '直播', icon: 'live', to: '/live' },
  { id: 'search', label: '搜索', icon: 'search', to: '/search' },
  { id: 'config', label: '配置', icon: 'layers', to: '/settings?tab=sources', tab: 'sources' },
  { id: 'sites', label: '线路', icon: 'refresh', to: '/sites' },
  { id: 'netdisk', label: '网盘', icon: 'cloud', to: '/netdisk' },
  { id: 'fav', label: '收藏', icon: 'star', to: '/library?tab=favorites', tab: 'favorites' },
  { id: 'settings', label: '设置', icon: 'settings', to: '/settings?tab=general', tab: 'general' }
]

export function YscTopNav(): JSX.Element {
  const navigate = useNavigate()
  const location = useLocation()
  const searchHistory = useApp((s) => s.searchHistory)
  const removeSearchHistory = useApp((s) => s.removeSearchHistory)
  const clearSearchHistory = useApp((s) => s.clearSearchHistory)

  const [keyword, setKeyword] = useState('')
  const [open, setOpen] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  const params = new URLSearchParams(location.search)
  const tabParam = params.get('tab') ?? ''

  const activeId = useMemo(() => {
    const path = location.pathname
    if (path === '/') return 'home'
    if (path.startsWith('/live')) return 'live'
    if (path.startsWith('/search')) return 'search'
    if (path.startsWith('/sites')) return 'sites'
    if (path.startsWith('/netdisk')) return 'netdisk'
    if (path.startsWith('/library')) return tabParam === 'history' ? 'history' : 'fav'
    if (path.startsWith('/settings')) {
      if (tabParam === 'general' || tabParam === 'playback' || tabParam === 'about') return 'settings'
      return 'config'
    }
    return 'home'
  }, [location.pathname, tabParam])

  const activeLabel = NAV_TILES.find((t) => t.id === activeId)?.label ?? '主页'

  useEffect(() => {
    if (location.pathname === '/search') {
      setKeyword(new URLSearchParams(location.search).get('wd') ?? '')
    }
  }, [location])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      const target = e.target as HTMLElement | null
      const inEditable =
        target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA' || target?.isContentEditable
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        inputRef.current?.focus()
        inputRef.current?.select()
        setOpen(true)
        return
      }
      if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey && !inEditable && !document.querySelector('.modal-backdrop')) {
        e.preventDefault()
        inputRef.current?.focus()
        setOpen(true)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  function submit(target?: string): void {
    const wd = (target ?? keyword).trim()
    if (!wd) return
    setKeyword(wd)
    setOpen(false)
    navigate(`/search?wd=${encodeURIComponent(wd)}`, { state: { forceSearch: Date.now() } })
  }

  const filteredHistory = keyword.trim()
    ? searchHistory.filter((h) => h.toLowerCase().includes(keyword.trim().toLowerCase()))
    : searchHistory

  return (
    <header className="ysc-top">
      <div className="ysc-head">
        <button type="button" className="ysc-brand" title="返回首页" onClick={() => navigate('/')}>
          <span className="ysc-brand-logo">影视仓</span>
          <span className="ysc-brand-pill">{activeLabel === '首页' ? '主页' : activeLabel}</span>
        </button>

        <div className="ysc-head-search">
          <span className="ysc-head-search-icon">
            <Icon name="search" size={15} />
          </span>
          <input
            ref={inputRef}
            value={keyword}
            placeholder="搜索影片、剧集、动漫…（回车聚合全部站点）"
            onFocus={() => setOpen(true)}
            onBlur={() => setOpen(false)}
            onChange={(e) => {
              setKeyword(e.target.value)
              setOpen(true)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') submit()
              else if (e.key === 'Escape') setOpen(false)
            }}
          />
          {keyword ? (
            <button
              type="button"
              className="ysc-head-search-clear"
              aria-label="清空搜索词"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                setKeyword('')
                setOpen(true)
                inputRef.current?.focus()
              }}
            >
              <Icon name="close" size={12} />
            </button>
          ) : null}
          {open && filteredHistory.length > 0 ? (
            <div className="ysc-head-history" onMouseDown={(e) => e.preventDefault()}>
              <div className="ysc-head-history-head">
                <span>最近搜索</span>
                <button type="button" onClick={clearSearchHistory}>
                  清空
                </button>
              </div>
              {filteredHistory.map((item) => (
                <div key={item} className="ysc-head-history-item" onClick={() => submit(item)}>
                  <Icon name="clock" size={13} />
                  <span className="truncate">{item}</span>
                  <button
                    type="button"
                    title="删除"
                    onClick={(e) => {
                      e.stopPropagation()
                      removeSearchHistory(item)
                    }}
                  >
                    <Icon name="close" size={11} />
                  </button>
                </div>
              ))}
            </div>
          ) : null}
        </div>

      </div>

      <nav className="ysc-nav" aria-label="主导航">
        {NAV_TILES.map((tile) => (
          <button
            key={tile.id}
            type="button"
            className={`ysc-tile${activeId === tile.id ? ' active' : ''}`}
            onClick={() => navigate(tile.to)}
          >
            <span className="ysc-tile-icon">
              <Icon name={tile.icon} size={22} />
            </span>
            <span className="ysc-tile-label">{tile.label}</span>
          </button>
        ))}
      </nav>
    </header>
  )
}
