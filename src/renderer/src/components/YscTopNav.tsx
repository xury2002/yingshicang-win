import { useEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { activeNavId, NAV_TILES } from './navItems'
import { Icon } from './icons'

/**
 * 顶部栏：品牌与主页触发的 macOS 风格导航展开区（主页不再显示搜索框，搜索入口在导航里）。
 */
export function YscTopNav(): JSX.Element {
  const navigate = useNavigate()
  const location = useLocation()

  const [navOpen, setNavOpen] = useState(false)
  const navTriggerRef = useRef<HTMLButtonElement>(null)
  const navCloseTimer = useRef<number | null>(null)
  const suppressNavFocus = useRef(false)

  const params = new URLSearchParams(location.search)
  const tabParam = params.get('tab') ?? ''

  const activeId = useMemo(() => activeNavId(location.pathname, tabParam), [location.pathname, tabParam])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      const target = e.target as HTMLElement | null
      const inEditable =
        target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA' || target?.isContentEditable
      if (inEditable || document.querySelector('.modal-backdrop')) return
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        navigate('/search')
        return
      }
      if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault()
        navigate('/search')
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [navigate])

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
            <span className="ysc-brand-logo">爆米花</span>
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
      </div>
    </header>
  )
}
