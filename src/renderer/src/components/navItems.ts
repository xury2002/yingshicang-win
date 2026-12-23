import type { IconName } from './icons'

export interface NavTile {
  id: string
  label: string
  icon: IconName
  to: string
  /** 对应路径下的 tab 参数（用于区分 配置/设置、收藏/历史） */
  tab?: string
}

export const NAV_TILES: NavTile[] = [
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

/** 根据当前路由算出高亮哪个导航项 */
export function activeNavId(pathname: string, tabParam: string): string {
  if (pathname === '/') return 'home'
  if (pathname.startsWith('/live')) return 'live'
  if (pathname.startsWith('/search')) return 'search'
  if (pathname.startsWith('/sites')) return 'sites'
  if (pathname.startsWith('/netdisk')) return 'netdisk'
  if (pathname.startsWith('/library')) return tabParam === 'history' ? 'history' : 'fav'
  if (pathname.startsWith('/settings')) {
    if (tabParam === 'general' || tabParam === 'playback' || tabParam === 'about') return 'settings'
    return 'config'
  }
  return 'home'
}
