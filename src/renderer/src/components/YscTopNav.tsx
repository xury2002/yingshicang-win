import { useEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { useApp } from '@/store/useApp'
import { activeNavId, NAV_TILES } from './navItems'
import { Icon } from './icons'

/**
 * 顶部栏：品牌、主页触发的 macOS 风格导航展开区与全局搜索。
 */
export function YscTopNav(): JSX.Element {
  const navigate = useNavigate()
  const location = useLocation()
  const searchHistory = useApp((s) => s.searchHistory)
  const removeSearchHistory = useApp((s) => s.removeSearchHistory)
  const clearSearchHistory = useApp((s) => s.clearSearchHistory)

  const [keyword, setKeyword] = useState('')
  const [open, setOpen] = useState(false)
  const [navOpen, setNavOpen] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const navTriggerRef = useRef<HTMLButtonElement>(null)
  const navCloseTimer = useRef<number | null>(null)
  const suppressNavFocus = useRef(false)

  const params = new URLSearchParams(location.search)
  const tabParam = params.get('tab') ?? ''

  const activeId = useMemo(() => activeNavId(location.pathname, tabParam), [location.pathname, tabParam])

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

  const clearNavClose = (): void => {
    if (navCloseTimer.current !== null) {
      window.clearTimeout(navCloseTimer.current)
      navCloseTimer.current = null
    }
  }

  const showNav = (): void => {
    clearNavClose()
    setNavOpen(true)
  }

  const scheduleNavClose = (): void => {
    clearNavClose()
    navCloseTimer.current = window.setTimeout(() => {
      navCloseTimer.current = null
      setNavOpen(false)
    }, 2000)
  }

  const closeNav = (restoreFocus = false): void => {
    clearNavClose()
    setNavOpen(false)
    if (restoreFocus) {
      suppressNavFocus.current = true
      navTriggerRef.current?.focus()
      suppressNavFocus.current = false
    }
  }

  useEffect(() => () => clearNavClose(), [])

  return (
    <header className="ysc-top">
      <div className="ysc-head">
        <div
          className="ysc-nav-launcher"
          onMouseEnter={showNav}
          onMouseLeave={scheduleNavClose}
          onFocus={() => {
            if (!suppressNavFocus.current) showNav()
          }}
          onBlur={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) scheduleNavClose()
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && navOpen) {
              e.preventDefault()
              e.stopPropagation()
              closeNav(true)
            }
          }}
        >
          <button
            type="button"
            className="ysc-brand"
            title="返回首页"
            onClick={() => {
              if (location.pathname !== '/') navigate('/')
              closeNav()
            }}
          >
            <span className="ysc-brand-logo">影音盒子</span>
          </button>
          <button
            ref={navTriggerRef}
            type="button"
            className={`ysc-brand-pill${activeId === 'home' ? ' active' : ''}`}
            aria-label="主页，悬停展开主导航"
            aria-expanded={navOpen}
            aria-controls="ysc-main-nav"
            onClick={() => {
              if (location.pathname !== '/') navigate('/')
              closeNav()
            }}
          >
            主页
            <Icon name="chevron-right" size={12} />
          </button>
          <div
            id="ysc-main-nav"
            className={`ysc-nav-popover${navOpen ? ' visible' : ''}`}
            role="toolbar"
            aria-label="主导航"
            aria-hidden={!navOpen}
            inert={!navOpen}
            onMouseEnter={showNav}
          >
            {NAV_TILES.map((tile) => (
              <button
                key={tile.id}
                type="button"
                className={`ysc-nav-tile${activeId === tile.id ? ' active' : ''}`}
                title={tile.label}
                onClick={() => {
                  if (!(tile.id === 'home' && location.pathname === '/')) navigate(tile.to)
                  closeNav(true)
                }}
              >
                <span className="ysc-nav-tile-icon">
                  <Icon name={tile.icon} size={21} />
                </span>
                <span className="ysc-nav-tile-label">{tile.label}</span>
              </button>
            ))}
          </div>
        </div>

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
    </header>
  )
}
