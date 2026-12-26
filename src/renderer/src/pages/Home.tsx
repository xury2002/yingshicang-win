import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from 'react'
import { createPortal } from 'react-dom'
import type { AppSettings, Site, SiteFavorite, Vod } from '@shared/types'
import { Link } from 'react-router-dom'
import { EmptyState } from '@/components/EmptyState'
import { VodCard } from '@/components/VodCard'
import { Icon } from '@/components/icons'
import { mergeResults, useApp } from '@/store/useApp'
import { normalizeName } from '@/utils/normalize'

/** 跨详情页往返保留首页滚动位置 */
let savedHomeScroll = 0

function vodYear(vod: Vod): string {
  return vod.vod_year || /(?:19|20)\d{2}/.exec(vod.vod_remarks)?.[0] || ''
}

function vodArea(vod: Vod, category: string): string {
  if (vod.vod_area) return vod.vod_area
  let value = vod.vod_remarks
  const year = vodYear(vod)
  if (year) value = value.replace(year, '')
  if (category) value = value.replace(category, '')
  return value.replace(/^(?:电影|剧集|电视剧|动漫|综艺)/, '')
}

interface HomeProps {
  autoOpenPicker?: boolean
  onPickerAutoOpened?: () => void
}

interface HomeSourcePointerDrag {
  key: string
  pointerId: number
  startX: number
  startY: number
  /** 按下时指针相对 chip 左上角的偏移，保证浮层跟手不跳变 */
  grabX: number
  grabY: number
  dragging: boolean
}

interface HomeSourceDragVisual {
  key: string
  /** 浮层左上角视口坐标，完全跟随鼠标 */
  x: number
  y: number
  action: 'reorder' | 'favorite' | 'delete'
  armed: boolean
}

const POSTER_SIZE_OPTIONS = [
  { value: 'small', label: '小' },
  { value: 'medium', label: '中' },
  { value: 'large', label: '大' }
] as const

const HOME_DISPLAY_OPTIONS = [
  { value: 'poster', label: '海报墙' },
  { value: 'list', label: '列表' }
] as const

type HomeLayoutPatch = Partial<Pick<AppSettings, 'homePosterSize' | 'homeDisplayMode'>>

export function Home({ autoOpenPicker = false, onPickerAutoOpened }: HomeProps = {}): JSX.Element {
  const sites = useApp((s) => s.sites)
  const home = useApp((s) => s.home)
  const homeLoading = useApp((s) => s.homeLoading)
  const homeLoaded = useApp((s) => s.homeLoaded)
  const loadHome = useApp((s) => s.loadHome)
  const categories = useApp((s) => s.categories)
  const categoriesLoading = useApp((s) => s.categoriesLoading)
  const loadCategories = useApp((s) => s.loadCategories)
  const browse = useApp((s) => s.browse)
  const browseCategory = useApp((s) => s.browseCategory)
  const browseMore = useApp((s) => s.browseMore)
  const clearBrowse = useApp((s) => s.clearBrowse)
  const settings = useApp((s) => s.settings)
  const updateSettings = useApp((s) => s.updateSettings)
  const setSiteEnabled = useApp((s) => s.setSiteEnabled)
  const notify = useApp((s) => s.notify)

  const selectedKey = settings?.homeSites?.[0] ?? ''
  const homePosterSize = settings?.homePosterSize ?? 'medium'
  const homeDisplayMode = settings?.homeDisplayMode ?? 'poster'

  const [pickerOpen, setPickerOpen] = useState(false)
  const [layoutControlsOpen, setLayoutControlsOpen] = useState(false)
  const [siteFavs, setSiteFavs] = useState<SiteFavorite[]>([])
  const [switching, setSwitching] = useState(false)
  const [exportingSources, setExportingSources] = useState(false)
  const [sourceDragVisual, setSourceDragVisual] = useState<HomeSourceDragVisual | null>(null)
  /** 拖拽中实时预览的排序顺序（key 列表）；松手后清空，回落到 settings.homeSiteOrder */
  const [previewOrder, setPreviewOrder] = useState<string[] | null>(null)
  const previewOrderRef = useRef<string[] | null>(null)
  /** FLIP 动画：记录每个 chip 在顺序变化前的位置 */
  const chipRectsRef = useRef<Map<string, DOMRect>>(new Map())
  const [disablingSourceKey, setDisablingSourceKey] = useState('')
  const [pinningSourceKey, setPinningSourceKey] = useState('')
  const sourceDragRef = useRef<HomeSourcePointerDrag | null>(null)
  const sourceChipsRef = useRef<HTMLDivElement>(null)
  const favDropRef = useRef<HTMLDivElement>(null)
  const delDropRef = useRef<HTMLDivElement>(null)
  const suppressSourceClickRef = useRef(false)
  const sourceDisableTimerRef = useRef<number | null>(null)
  const sourcePinTimerRef = useRef<number | null>(null)
  const dragRafRef = useRef<number | null>(null)
  const pendingPointerRef = useRef<{ x: number; y: number } | null>(null)
  /** 全局指针监听指向的最新处理函数，避免依赖会被重排/置为 pointer-events:none 的 DOM 节点捕获 */
  const dragHandlersRef = useRef<{
    move: (e: PointerEvent) => void
    up: (e: PointerEvent) => void
    cancel: (e: PointerEvent) => void
  } | null>(null)

  useEffect(() => {
    const onMove = (e: PointerEvent) => dragHandlersRef.current?.move(e)
    const onUp = (e: PointerEvent) => dragHandlersRef.current?.up(e)
    const onCancel = (e: PointerEvent) => dragHandlersRef.current?.cancel(e)
    window.addEventListener('pointermove', onMove, true)
    window.addEventListener('pointerup', onUp, true)
    window.addEventListener('pointercancel', onCancel, true)
    return () => {
      window.removeEventListener('pointermove', onMove, true)
      window.removeEventListener('pointerup', onUp, true)
      window.removeEventListener('pointercancel', onCancel, true)
      if (dragRafRef.current !== null) cancelAnimationFrame(dragRafRef.current)
    }
  }, [])

  useEffect(
    () => () => {
      if (sourceDisableTimerRef.current !== null) window.clearTimeout(sourceDisableTimerRef.current)
      if (sourcePinTimerRef.current !== null) window.clearTimeout(sourcePinTimerRef.current)
    },
    []
  )

  // 选中分类后再次点击同一分类按钮，切换筛选条件的显示状态
  const [filterPanelBucket, setFilterPanelBucket] = useState('')
  const [selectedFilters, setSelectedFilters] = useState<Record<string, string>>({})

  const homeSupportedSites = useMemo(
    () =>
      sites.filter(
        (s) =>
          s.enabled &&
          !s.unsupported &&
          (s.type === 3 ||
            s.type === 4 ||
            s.type === 'xml_cms' ||
            s.type === 'netdisk_spider' ||
            s.type === 'js_spider' ||
            s.type === 't4' ||
            s.type === 'csp_jar')
      ),
    [sites]
  )

  const orderedHomeSupportedSites = useMemo(() => {
    const rank = new Map((settings?.homeSiteOrder ?? []).map((key, index) => [key, index]))
    return [...homeSupportedSites].sort(
      (a, b) => (rank.get(a.key) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.key) ?? Number.MAX_SAFE_INTEGER)
    )
  }, [homeSupportedSites, settings?.homeSiteOrder])

  const selectedSite = useMemo(
    () => homeSupportedSites.find((s) => s.key === selectedKey) ?? null,
    [homeSupportedSites, selectedKey]
  )

  useEffect(() => {
    if (!autoOpenPicker) return
    if (selectedSite) {
      onPickerAutoOpened?.()
      return
    }
    if (homeSupportedSites.length) {
      setPickerOpen(true)
      onPickerAutoOpened?.()
    }
  }, [autoOpenPicker, selectedSite, homeSupportedSites.length, onPickerAutoOpened])

  // 仅在已选中有效首页来源时才拉取该站的推荐内容位与分类标签
  useEffect(() => {
    if (!selectedSite) return
    if (!homeLoaded && !homeLoading) void loadHome()
  }, [selectedSite, homeLoaded, homeLoading, loadHome])

  useEffect(() => {
    if (!selectedSite) return
    if (!categories.length && !categoriesLoading) void loadCategories()
  }, [selectedSite, categories.length, categoriesLoading, loadCategories])

  // 在 DOM 卸载前同步记录滚动位置，并在返回首页绘制前同步恢复，避免卸载后容器高度坍塌把 scrollTop 归零覆盖
  useLayoutEffect(() => {
    const container = document.querySelector('.app-content')
    if (!container) return
    let alive = true
    if (savedHomeScroll > 0) {
      const target = savedHomeScroll
      container.scrollTop = target
      requestAnimationFrame(() => {
        if (alive) container.scrollTop = target
      })
    }
    const onScroll = (): void => {
      savedHomeScroll = container.scrollTop
    }
    container.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      alive = false
      savedHomeScroll = container.scrollTop
      container.removeEventListener('scroll', onScroll)
    }
  }, [])

  const isCategory = Boolean(selectedSite && browse.bucket)
  const filterPanelOpen = Boolean(browse.bucket) && filterPanelBucket === browse.bucket

  // 分类浏览翻页保序（避免下一页同片名合并后把老卡片顶乱）
  const orderRef = useRef<{ key: string; map: Map<string, number>; seq: number }>({
    key: '',
    map: new Map(),
    seq: 0
  })
  const orderKey = `${selectedKey}::${browse.bucket}::${browse.sub}`
  const previousOrder =
    isCategory && browse.page > 1 && orderRef.current.key === orderKey
      ? orderRef.current.map
      : undefined

  const { merged } = useMemo(
    () =>
      isCategory
        ? mergeResults(browse.results, { keyword: '', previousOrder })
        : { merged: [] },
    [isCategory, browse.results, previousOrder]
  )

  useEffect(() => {
    if (!isCategory) return
    const order = orderRef.current
    if (order.key !== orderKey || browse.page <= 1) {
      order.key = orderKey
      order.map = new Map()
      order.seq = 0
    }
    for (const v of merged) {
      const k = normalizeName(v.vod_name)
      if (!order.map.has(k)) order.map.set(k, order.seq++)
    }
  }, [isCategory, merged, orderKey, browse.page])

  // 分类浏览向下滚动自动加载
  const sentinelRef = useRef<HTMLDivElement | null>(null)
  const [atBottom, setAtBottom] = useState(false)
  const sentinelVisible = isCategory && !browse.running
  const canLoadMore =
    sentinelVisible && !filterPanelBucket && !browse.error && browse.page < browse.pageCount && !browse.running

  useEffect(() => {
    const el = sentinelRef.current
    if (!el) return
    const io = new IntersectionObserver(
      (entries) => setAtBottom(entries.some((e) => e.isIntersecting)),
      { rootMargin: '500px 0px' }
    )
    io.observe(el)
    return () => io.disconnect()
  }, [sentinelVisible, browse.bucket, browse.sub])

  useEffect(() => {
    if (!atBottom || !canLoadMore || browse.loadingMore) return
    void browseMore()
  }, [atBottom, canLoadMore, browse.loadingMore, browse.page, browseMore])

  const failedSites = useMemo(
    () => (isCategory ? browse.results.filter((r) => !r.ok) : []),
    [isCategory, browse.results]
  )

  function pickRecommend(): void {
    setFilterPanelBucket('')
    setSelectedFilters({})
    clearBrowse()
    savedHomeScroll = 0
    document.querySelector('.app-content')?.scrollTo({ top: 0 })
  }

  function pickCategory(name: string): void {
    setPickerOpen(false)
    setFilterPanelBucket('')
    setSelectedFilters({})
    savedHomeScroll = 0
    document.querySelector('.app-content')?.scrollTo({ top: 0 })
    void browseCategory(name, '')
  }

  function toggleCategoryFilter(name: string): void {
    if (browse.bucket !== name) {
      pickCategory(name)
      return
    }
    setFilterPanelBucket((current) => (current === name ? '' : name))
  }

  /** 点选即切首页数据源（参考安卓 TVBox：同步刷新推荐内容位与顶部大类标签） */
  function saveHomeLayout(patch: HomeLayoutPatch): void {
    void updateSettings(patch).catch((err: unknown) => {
      notify(`布局设置保存失败：${(err as Error).message}`, 'danger')
    })
  }

  async function selectHomeSite(key: string): Promise<void> {
    if (switching) return
    setPickerOpen(false)
    if (key === selectedKey) return
    setSwitching(true)
    setFilterPanelBucket('')
    setSelectedFilters({})
    clearBrowse()
    savedHomeScroll = 0
    document.querySelector('.app-content')?.scrollTo({ top: 0 })
    try {
      await updateSettings({ homeSites: key ? [key] : [] })
      await Promise.all([loadHome(true), loadCategories()])
    } finally {
      setSwitching(false)
    }
  }

  async function disableHomeSource(key: string): Promise<void> {
    const sourceName = sites.find((site) => site.key === key)?.name ?? '该影视源'
    try {
      await setSiteEnabled(key, false)
      if (key === selectedKey) {
        await updateSettings({ homeSites: [] })
        clearBrowse()
        setFilterPanelBucket('')
        setSelectedFilters({})
        savedHomeScroll = 0
      }
      notify(`${sourceName} 已停用`, 'success')
    } catch (err) {
      notify(`停用失败：${(err as Error).message}`, 'danger')
    } finally {
      setDisablingSourceKey('')
      sourceDisableTimerRef.current = null
    }
  }

  async function pinHomeSource(key: string): Promise<void> {
    const sourceName = sites.find((site) => site.key === key)?.name ?? '该来源'
    const nextOrder = [key, ...orderedHomeSupportedSites.map((site) => site.key).filter((siteKey) => siteKey !== key)]
    setPinningSourceKey(key)
    if (sourcePinTimerRef.current !== null) window.clearTimeout(sourcePinTimerRef.current)
    sourcePinTimerRef.current = window.setTimeout(() => {
      setPinningSourceKey('')
      sourcePinTimerRef.current = null
    }, 420)
    try {
      await updateSettings({ homeSiteOrder: nextOrder })
      notify(`${sourceName} 已置顶`, 'success')
    } catch (err) {
      if (sourcePinTimerRef.current !== null) window.clearTimeout(sourcePinTimerRef.current)
      sourcePinTimerRef.current = null
      setPinningSourceKey('')
      notify(`置顶失败：${(err as Error).message}`, 'danger')
    }
  }

  async function exportHomeSources(): Promise<void> {
    setExportingSources(true)
    try {
      const exportConfig = window.api.sites?.exportConfig
      if (typeof exportConfig === 'function') {
        const result = await exportConfig()
        if (!result.canceled) {
          notify(`已导出 ${result.count} 个视频源（顺序已保留）到 ${result.filePath}`, 'success')
        }
        return
      }

      // 兼容正在运行的旧版 preload：若新 IPC API 尚未加载，用浏览器下载保存同一份顺序配置。
      const payload = {
        format: 'tvbox-desktop/1',
        name: '爆米花来源配置',
        notice: '已按首页来源列表顺序导出。',
        sites: orderedHomeSupportedSites.map((site, order) => ({
          key: site.key,
          name: site.name,
          type: site.type,
          api: site.api,
          ext: site.ext,
          jar: site.spiderJar ?? site.jar,
          searchable: site.searchable ? 1 : 0,
          quickSearch: site.quickSearch ? 1 : 0,
          filterable: site.filterable ? 1 : 0,
          playerType: site.playerType,
          categories: site.categories,
          style: site.style,
          header: site.header,
          timeout: site.timeout,
          rules: site.rules,
          enabled: site.enabled,
          order
        }))
      }
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = '爆米花-整理后的视频源.json'
      document.body.appendChild(link)
      link.click()
      link.remove()
      window.setTimeout(() => URL.revokeObjectURL(url), 1000)
      notify(`已导出 ${payload.sites.length} 个视频源（顺序已保留），文件已下载到浏览器默认下载位置`, 'success')
    } catch (err) {
      notify(`导出失败：${(err as Error).message}`, 'danger')
    } finally {
      setExportingSources(false)
    }
  }

  // 收藏站点：独立保存，切换配置源后仍可在分享中心勾选分享
  useEffect(() => {
    const api = window.api?.live?.siteFavs
    if (!api) return
    void api.list().then(setSiteFavs).catch(() => undefined)
    return api.onChanged(() => {
      void api.list().then(setSiteFavs).catch(() => undefined)
    })
  }, [])

  const siteFavKey = (s: Pick<Site, 'key' | 'api'>): string => `${s.key}::${s.api}`
  const siteFavKeys = useMemo(() => new Set(siteFavs.map(siteFavKey)), [siteFavs])

  /** 拖到左侧收藏框：收藏该来源站点；已收藏则提示，不做取消 */
  async function favoriteHomeSource(key: string): Promise<void> {
    const api = window.api?.live?.siteFavs
    const s = sites.find((site) => site.key === key)
    if (!api || !s) return
    const fp = siteFavKey(s)
    if (siteFavKeys.has(fp)) {
      notify(`「${s.name}」已在收藏站点中`, 'info')
      return
    }
    try {
      await api.add({
        key: s.key,
        name: s.name,
        type: s.type,
        api: s.api,
        ...(s.sourceName ? { sourceName: s.sourceName } : {}),
        ...(s.header ? { header: s.header } : {}),
        ...(s.ext ? { ext: s.ext } : {}),
        ...(s.spiderJar ?? s.jar ? { spiderJar: s.spiderJar ?? s.jar } : {})
      })
      setSiteFavs(await api.list())
      notify(`已收藏站点「${s.name}」，左上角已加星标，可在「收藏与历史 → 站点与分享」勾选分享`, 'success')
    } catch (err) {
      notify(`收藏站点失败：${(err as Error).message}`, 'danger')
    }
  }

  /** 把 key 插入到顺序列表的指定位置 */
  function reorderList(keys: string[], key: string, insertAt: number): string[] {
    const remaining = keys.filter((k) => k !== key)
    const next = [...remaining]
    next.splice(Math.max(0, Math.min(insertAt, remaining.length)), 0, key)
    return next
  }

  /** FLIP 第一步：重排前先归位并记录各 chip 的布局位置（先批量写、再批量读，避免布局抖动） */
  function captureChipRects(): void {
    const container = sourceChipsRef.current
    if (!container) return
    const els = Array.from(container.querySelectorAll<HTMLElement>('[data-site-key]'))
    els.forEach((el) => {
      el.style.transition = 'none'
      el.style.transform = ''
    })
    const map = new Map<string, DOMRect>()
    els.forEach((el) => {
      const key = el.dataset.siteKey
      if (key) map.set(key, el.getBoundingClientRect())
    })
    chipRectsRef.current = map
  }

  /** 清理 FLIP 留在 chip 上的内联样式 */
  function clearChipInlineStyles(): void {
    sourceChipsRef.current?.querySelectorAll<HTMLElement>('[data-site-key]').forEach((el) => {
      el.style.transition = ''
      el.style.transform = ''
    })
  }

  /** FLIP 第二步：DOM 顺序变化后，把其它 chip 从旧位置平滑挤到新位置 */
  useLayoutEffect(() => {
    const prev = chipRectsRef.current
    if (!prev.size) {
      clearChipInlineStyles()
      return
    }
    const container = sourceChipsRef.current
    if (!container) return
    const els = Array.from(container.querySelectorAll<HTMLElement>('[data-site-key]'))
    // 先一次性读取所有新位置，再统一写入 transform，避免读写交替触发多次强制布局
    const deltas: Array<{ el: HTMLElement; dx: number; dy: number }> = []
    els.forEach((el) => {
      const key = el.dataset.siteKey
      if (!key) return
      const old = prev.get(key)
      if (!old || el.classList.contains('is-placeholder')) {
        el.style.transition = ''
        el.style.transform = ''
        return
      }
      const now = el.getBoundingClientRect()
      const dx = old.left - now.left
      const dy = old.top - now.top
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) {
        el.style.transition = ''
        el.style.transform = ''
        return
      }
      deltas.push({ el, dx, dy })
    })
    deltas.forEach(({ el, dx, dy }) => {
      el.style.transition = 'none'
      el.style.transform = `translate3d(${dx}px, ${dy}px, 0)`
    })
    if (deltas.length) {
      requestAnimationFrame(() => {
        deltas.forEach(({ el }) => {
          el.style.transition = 'transform 200ms cubic-bezier(0.2, 0, 0, 1)'
          el.style.transform = ''
        })
      })
    }
    chipRectsRef.current = new Map()
  }, [previewOrder])

  /** 松手后把预览顺序持久化到 homeSiteOrder */
  async function commitHomeOrder(next: string[], movedKey: string): Promise<void> {
    const current = orderedHomeSupportedSites.map((s) => s.key)
    if (next.every((k, idx) => k === current[idx])) return
    setPinningSourceKey(movedKey)
    if (sourcePinTimerRef.current !== null) window.clearTimeout(sourcePinTimerRef.current)
    sourcePinTimerRef.current = window.setTimeout(() => {
      setPinningSourceKey('')
      sourcePinTimerRef.current = null
    }, 420)
    try {
      await updateSettings({ homeSiteOrder: next })
      const name = sites.find((site) => site.key === movedKey)?.name ?? '该来源'
      notify(`${name} 已调整位置`, 'success')
    } catch (err) {
      if (sourcePinTimerRef.current !== null) window.clearTimeout(sourcePinTimerRef.current)
      sourcePinTimerRef.current = null
      setPinningSourceKey('')
      notify(`调整位置失败：${(err as Error).message}`, 'danger')
    }
  }

  /** 根据指针坐标找到最近的其它来源 chip，返回目标 key 与插入位置 */
  function findReorderDrop(
    x: number,
    y: number,
    draggedKey: string,
    keys: string[]
  ): { targetKey: string; insertAt: number } | null {
    const container = sourceChipsRef.current
    if (!container) return null
    let best: { key: string; cx: number; cy: number; height: number } | null = null
    let bestDist = Infinity
    container.querySelectorAll<HTMLElement>('[data-site-key]').forEach((btn) => {
      const key = btn.dataset.siteKey
      if (!key || key === draggedKey) return
      const rect = btn.getBoundingClientRect()
      const cx = rect.left + rect.width / 2
      const cy = rect.top + rect.height / 2
      const dist = Math.hypot(x - cx, y - cy)
      if (dist < bestDist) {
        bestDist = dist
        best = { key, cx, cy, height: rect.height }
      }
    })
    if (!best || bestDist > 120) return null
    const target = best as { key: string; cx: number; cy: number; height: number }
    const remaining = keys.filter((k) => k !== draggedKey)
    const targetIndex = remaining.indexOf(target.key)
    if (targetIndex < 0) return null
    // 同一行按水平方向、跨行按垂直方向决定插入到目标之前或之后；
    // 中心附近留死区并沿用上一帧相对位置，避免在临界点来回抖动
    let after: boolean
    if (Math.abs(y - target.cy) <= target.height * 0.8) {
      if (Math.abs(x - target.cx) <= 10) {
        const prevOrder = previewOrderRef.current
        const prevSelf = prevOrder ? prevOrder.indexOf(draggedKey) : -1
        const prevTarget = prevOrder ? prevOrder.indexOf(target.key) : -1
        after = prevSelf >= 0 && prevTarget >= 0 ? prevSelf > prevTarget : x > target.cx
      } else {
        after = x > target.cx
      }
    } else {
      after = y > target.cy
    }
    return { targetKey: target.key, insertAt: after ? targetIndex + 1 : targetIndex }
  }

  function hitDropZone(x: number, y: number, el: HTMLDivElement | null): boolean {
    if (!el) return false
    const rect = el.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return false
    const pad = 26
    return x >= rect.left - pad && x <= rect.right + pad && y >= rect.top - pad && y <= rect.bottom + pad
  }

  function dropActionAt(x: number, y: number): 'favorite' | 'delete' | null {
    if (hitDropZone(x, y, favDropRef.current)) return 'favorite'
    if (hitDropZone(x, y, delDropRef.current)) return 'delete'
    return null
  }

  function onHomeSourcePointerDown(event: ReactPointerEvent<HTMLButtonElement>, key: string): void {
    if (event.pointerType !== 'mouse' || event.button !== 0 || switching || disablingSourceKey) return
    const rect = event.currentTarget.getBoundingClientRect()
    sourceDragRef.current = {
      key,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      grabX: event.clientX - rect.left,
      grabY: event.clientY - rect.top,
      dragging: false
    }
    previewOrderRef.current = null
    pendingPointerRef.current = null
    // 不使用 setPointerCapture：被拖 chip 会变成 is-placeholder(pointer-events:none)
    // 且 React 会按新顺序移动该 DOM 节点，都会隐式释放 capture，导致「卡住 / 松手掉不下去」。
    // 改由 window 全局监听 pointermove / pointerup / pointercancel 接管。
    event.preventDefault()
  }

  /** 每帧最多执行一次拖拽计算，避免高频 pointermove 反复触发强制布局而卡顿 */
  function flushDragFrame(): void {
    const drag = sourceDragRef.current
    const point = pendingPointerRef.current
    if (!drag || !point) return
    const deltaX = point.x - drag.startX
    const deltaY = point.y - drag.startY
    const moved = Math.abs(deltaY) >= 6 || Math.abs(deltaX) >= 6
    const dragging = drag.dragging || moved
    if (!dragging) return
    sourceDragRef.current = { ...drag, dragging: true }

    const dropAction = dropActionAt(point.x, point.y)
    const baseKeys = previewOrderRef.current ?? orderedHomeSupportedSites.map((s) => s.key)
    const reorder = dropAction ? null : findReorderDrop(point.x, point.y, drag.key, baseKeys)

    // 拖到下方收藏/删除框时把列表收回到原始顺序，避免留下残留的挤开位置
    if (dropAction) {
      if (previewOrderRef.current !== null) {
        previewOrderRef.current = null
        setPreviewOrder(null)
      }
    } else if (reorder) {
      const next = reorderList(baseKeys, drag.key, reorder.insertAt)
      if (next.some((k, idx) => k !== baseKeys[idx])) {
        captureChipRects()
        previewOrderRef.current = next
        setPreviewOrder(next)
      }
    }

    const action: HomeSourceDragVisual['action'] = dropAction ?? 'reorder'
    const armed = Boolean(dropAction) || Boolean(reorder)
    setSourceDragVisual({
      key: drag.key,
      x: point.x - drag.grabX,
      y: point.y - drag.grabY,
      action,
      armed
    })
  }

  function onHomeSourcePointerMove(event: PointerEvent): void {
    const drag = sourceDragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    event.preventDefault()
    pendingPointerRef.current = { x: event.clientX, y: event.clientY }
    if (dragRafRef.current === null) {
      dragRafRef.current = requestAnimationFrame(() => {
        dragRafRef.current = null
        flushDragFrame()
      })
    }
  }

  function onHomeSourcePointerUp(event: PointerEvent): void {
    const drag = sourceDragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    // 先把最后一帧补算完，保证松手瞬间的落点判定准确
    if (dragRafRef.current !== null) {
      cancelAnimationFrame(dragRafRef.current)
      dragRafRef.current = null
    }
    pendingPointerRef.current = { x: event.clientX, y: event.clientY }
    flushDragFrame()

    const deltaX = event.clientX - drag.startX
    const deltaY = event.clientY - drag.startY
    const moved = Math.abs(deltaY) >= 6 || Math.abs(deltaX) >= 6
    const didDrag = drag.dragging || moved
    const finalPreview = previewOrderRef.current
    sourceDragRef.current = null
    previewOrderRef.current = null
    pendingPointerRef.current = null
    setSourceDragVisual(null)
    setPreviewOrder(null)
    chipRectsRef.current = new Map()
    clearChipInlineStyles()
    if (!didDrag) return

    event.preventDefault()
    suppressSourceClickRef.current = true
    window.setTimeout(() => {
      suppressSourceClickRef.current = false
    }, 0)

    // 拖到下方左侧五角星：收藏站点
    const dropAction = dropActionAt(event.clientX, event.clientY)
    if (dropAction === 'favorite') {
      void favoriteHomeSource(drag.key)
      return
    }
    // 拖到下方右侧垃圾桶：删除（停用）来源
    if (dropAction === 'delete') {
      setDisablingSourceKey(drag.key)
      if (sourceDisableTimerRef.current !== null) window.clearTimeout(sourceDisableTimerRef.current)
      sourceDisableTimerRef.current = window.setTimeout(() => {
        void disableHomeSource(drag.key)
      }, 180)
      return
    }
    // 松手提交实时排序结果
    if (finalPreview) {
      void commitHomeOrder(finalPreview, drag.key)
      return
    }
    // 向上拖出来源区域：置顶
    if (deltaY <= -54 && Math.abs(deltaY) >= Math.abs(deltaX)) {
      void pinHomeSource(drag.key)
    }
  }

  function onHomeSourcePointerCancel(event: PointerEvent): void {
    if (sourceDragRef.current?.pointerId !== event.pointerId) return
    if (dragRafRef.current !== null) {
      cancelAnimationFrame(dragRafRef.current)
      dragRafRef.current = null
    }
    sourceDragRef.current = null
    previewOrderRef.current = null
    pendingPointerRef.current = null
    setSourceDragVisual(null)
    setPreviewOrder(null)
    chipRectsRef.current = new Map()
    clearChipInlineStyles()
  }

  // 每次渲染同步最新处理函数给全局监听
  dragHandlersRef.current = {
    move: onHomeSourcePointerMove,
    up: onHomeSourcePointerUp,
    cancel: onHomeSourcePointerCancel
  }

  function onHomeSourceClick(event: ReactMouseEvent<HTMLButtonElement>, key: string): void {
    if (suppressSourceClickRef.current) {
      suppressSourceClickRef.current = false
      event.preventDefault()
      return
    }
    void selectHomeSite(key)
  }

  const filterOptions = useMemo(() => {
    const unique = (values: string[]): string[] => [...new Set(values.map((v) => v.trim()).filter((v) => v && v !== '全部'))]
    const split = (value: string): string[] => value.split(/[\/、,，|·]/).map((x) => x.trim()).filter(Boolean)
    const years = unique(merged.map(vodYear)).sort((a, b) => b.localeCompare(a, 'zh-CN'))
    const categoryGenres = categories.find((c) => c.name === browse.bucket)?.subs
      .map((s) => s.name)
      .filter((name) => name !== browse.bucket) ?? []
    const discoveredGenres = merged.flatMap((v) => split(v.type_name))
    const genres = unique([...categoryGenres, ...discoveredGenres])
    const areas = unique(merged.flatMap((v) => split(vodArea(v, browse.bucket))))
    return [
      { key: 'genre', label: '类型', options: genres },
      { key: 'area', label: '地区', options: areas },
      { key: 'year', label: '年份', options: years }
    ]
  }, [merged, categories, browse.bucket])

  const sortOptions = [
    { key: 'time', label: '时间' },
    { key: 'popularity', label: '人气' },
    { key: 'score', label: '评分' }
  ]

  const filteredMerged = useMemo(() => {
    const filtered = merged.filter((vod) => {
      if (selectedFilters.year && vodYear(vod) !== selectedFilters.year) return false
      if (selectedFilters.genre && !vod.type_name.toLowerCase().includes(selectedFilters.genre.toLowerCase())) return false
      if (selectedFilters.area && !vodArea(vod, browse.bucket).toLowerCase().includes(selectedFilters.area.toLowerCase())) return false
      return true
    })
    const metric = (value: string | undefined): number => {
      const raw = value?.trim() ?? ''
      const parsed = Number.parseFloat(raw.replace(/[^\d.-]/g, ''))
      if (!Number.isFinite(parsed)) return 0
      if (raw.includes('亿')) return parsed * 100_000_000
      if (raw.includes('万')) return parsed * 10_000
      return parsed
    }
    if (!isCategory || !selectedFilters.sort) return filtered
    const sortKey = selectedFilters.sort
    return filtered
      .map((vod, index) => ({ vod, index }))
      .sort((a, b) => {
        const difference = sortKey === 'time'
          ? metric(vodYear(b.vod)) - metric(vodYear(a.vod))
          : sortKey === 'score'
            ? metric(b.vod.vod_score) - metric(a.vod.vod_score)
            : metric(b.vod.vod_hits) - metric(a.vod.vod_hits)
        return difference || a.index - b.index
      })
      .map(({ vod }) => vod)
  }, [isCategory, merged, selectedFilters, browse.bucket])

  const chooseFilter = (key: string, value: string): void => {
    setSelectedFilters((current) => ({ ...current, [key]: current[key] === value ? '' : value }))
  }

  return (
    <div className="page ysc-home" data-poster-size={homePosterSize} data-display-mode={homeDisplayMode}>
      <div className="home-top-bar">
        <div className="chips home-cat-tabs">
          {selectedSite ? (
            <>
              <button
                type="button"
                className={`chip ${!isCategory ? 'active' : ''}`}
                onClick={pickRecommend}
              >
                推荐
              </button>
              {categories.map((c) => {
                const expanded = filterPanelBucket === c.name
                const active = browse.bucket === c.name
                return (
                  <button
                    key={c.name}
                    type="button"
                    className={`chip ${active ? 'active' : ''}`}
                    onClick={() => toggleCategoryFilter(c.name)}
                    aria-expanded={expanded}
                    aria-label={active ? `${c.name}${expanded ? '，收起筛选' : '，展开筛选'}` : c.name}
                  >
                    {c.name}
                    {active ? <Icon name="filter" size={13} /> : null}
                  </button>
                )
              })}
              {categoriesLoading && !categories.length ? (
                <span className="text-3 fs-12 hstack" style={{ gap: 6, marginLeft: 4 }}>
                  <span className="spin" /> 读取分类…
                </span>
              ) : null}
            </>
          ) : (
            <span className="fs-13 text-3">未选择首页来源</span>
          )}
        </div>

        <div className="home-top-actions">
          <button
            type="button"
            className={`btn btn-sm ${pickerOpen ? 'btn-primary' : ''}`}
            disabled={switching}
            onClick={() => setPickerOpen((v) => !v)}
          >
            {switching ? <span className="spin" /> : <Icon name="layers" size={13} />}
            {selectedSite ? selectedSite.name : '选择首页来源'}
          </button>

          {selectedSite ? (
            <button
              type="button"
              className={`btn btn-sm ${layoutControlsOpen ? 'btn-primary' : ''}`}
              aria-expanded={layoutControlsOpen}
              aria-controls="home-layout-controls"
              onClick={() => setLayoutControlsOpen((open) => !open)}
              title="调整首页海报尺寸与展示方式"
            >
              <Icon name="grid" size={13} /> 布局
            </button>
          ) : null}

          {selectedSite && !isCategory ? (
            <button
              type="button"
              className="btn btn-sm"
              disabled={homeLoading || switching}
              onClick={() => void Promise.all([loadHome(true), loadCategories()])}
            >
              {homeLoading ? <span className="spin" /> : <Icon name="refresh" size={13} />} 刷新
            </button>
          ) : null}

          {isCategory ? (
            <button
              type="button"
              className="btn btn-sm"
              disabled={browse.running}
              onClick={() => void browseCategory(browse.bucket, browse.sub)}
            >
              {browse.running ? <span className="spin" /> : <Icon name="refresh" size={13} />} 刷新
            </button>
          ) : null}
        </div>
      </div>

      {layoutControlsOpen && selectedSite ? (
        <div id="home-layout-controls" className="panel home-layout-controls">
          <div className="home-layout-controls-head">
            <div>
              <div className="home-layout-controls-title">首页显示布局</div>
              <div className="home-layout-controls-desc">调整后会自动保存，并应用到推荐与分类内容。</div>
            </div>
          </div>
          <div className="home-layout-control-row">
            <span className="home-layout-control-label">海报尺寸</span>
            <div className="chips home-layout-control-options" role="group" aria-label="海报尺寸">
              {POSTER_SIZE_OPTIONS.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  className={`chip chip-sm${homePosterSize === option.value ? ' active' : ''}`}
                  aria-pressed={homePosterSize === option.value}
                  onClick={() => saveHomeLayout({ homePosterSize: option.value })}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </div>
          <div className="home-layout-control-row">
            <span className="home-layout-control-label">展示方式</span>
            <div className="chips home-layout-control-options" role="group" aria-label="展示方式">
              {HOME_DISPLAY_OPTIONS.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  className={`chip chip-sm${homeDisplayMode === option.value ? ' active' : ''}`}
                  aria-pressed={homeDisplayMode === option.value}
                  onClick={() => saveHomeLayout({ homeDisplayMode: option.value })}
                >
                  {option.value === 'poster' ? <Icon name="grid" size={12} /> : <Icon name="layers" size={12} />}
                  {option.label}
                </button>
              ))}
            </div>
          </div>
        </div>
      ) : null}

      {pickerOpen ? (
        <div className="panel home-source-picker">
          <div className="home-source-picker-head">
            <div>
              <div className="fs-13" style={{ fontWeight: 600 }}>
                选择首页来源
              </div>
              <div className="fs-12 text-3">
                点选来源即可切换；按住向上下左右拖动可调整位置，拖到下方左侧收藏、右侧删除。
              </div>
            </div>
            <div className="home-source-picker-actions">
              <button
                type="button"
                className="btn btn-sm"
                disabled={switching || exportingSources || !homeSupportedSites.length}
                onClick={() => void exportHomeSources()}
                title="导出当前已启用来源，并保留列表顺序"
              >
                {exportingSources ? <span className="spin" /> : <Icon name="download" size={13} />}
                导出源
              </button>
              {selectedSite ? (
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={switching || exportingSources}
                  onClick={() => void selectHomeSite('')}
                >
                  取消选择
                </button>
              ) : null}
            </div>
          </div>
          <div className="chips home-source-chips" ref={sourceChipsRef} style={{ marginTop: 10 }}>
            {(previewOrder ?? orderedHomeSupportedSites.map((s) => s.key))
              .map((key) => orderedHomeSupportedSites.find((s) => s.key === key))
              .filter((s): s is Site => Boolean(s))
              .map((s) => {
                const active = s.key === selectedKey
                const isDragging = sourceDragVisual?.key === s.key
                const isDisabling = disablingSourceKey === s.key
                const isPinning = pinningSourceKey === s.key
                const faved = siteFavKeys.has(siteFavKey(s))
                return (
                  <button
                    key={s.key}
                    data-site-key={s.key}
                    type="button"
                    className={`chip home-source-chip${active ? ' active' : ''}${isDragging ? ' is-placeholder' : ''}${isDisabling ? ' is-disabling' : ''}${isPinning ? ' is-pinning' : ''}`}
                    disabled={switching || isDisabling}
                    title="按住向上下左右拖动可调整位置，拖到下方左侧收藏、右侧删除"
                    aria-label={`${s.name}，按住可向上下左右拖动调整位置，拖到下方左侧收藏或右侧删除`}
                    onPointerDown={(event) => onHomeSourcePointerDown(event, s.key)}
                    onClick={(event) => onHomeSourceClick(event, s.key)}
                  >
                    {faved ? (
                      <span className="home-site-fav-badge" title="已收藏站点" aria-label="已收藏站点">
                        ★
                      </span>
                    ) : null}
                    {active ? <Icon name="check" size={12} /> : null}
                    {s.name}
                  </button>
                )
              })}
            {!homeSupportedSites.length ? (
              <span className="fs-12 text-3">暂无可用影视源，请先到「影视源」页启用。</span>
            ) : null}
          </div>
          <div
            className={`home-source-dropbar${sourceDragVisual ? ' is-visible' : ''}`}
            aria-live="polite"
            aria-hidden={!sourceDragVisual}
          >
            <div
              ref={favDropRef}
              className={`home-source-dropzone is-fav${sourceDragVisual?.armed && sourceDragVisual.action === 'favorite' ? ' is-armed' : ''}`}
            >
              <Icon name="star" size={26} />
              <span>收藏</span>
            </div>
            <div
              ref={delDropRef}
              className={`home-source-dropzone is-del${sourceDragVisual?.armed && sourceDragVisual.action === 'delete' ? ' is-armed' : ''}`}
            >
              <Icon name="trash" size={26} />
              <span>删除</span>
            </div>
            <div className="home-source-dropbar-tip">
              {sourceDragVisual?.action === 'favorite'
                ? '松开即可收藏此站点'
                : sourceDragVisual?.action === 'delete' && sourceDragVisual.armed
                  ? '松开即可删除此来源'
                  : sourceDragVisual?.action === 'reorder' && sourceDragVisual.armed
                    ? '松开即可调整位置'
                    : '拖到左侧收藏 · 拖到右侧删除'}
            </div>
          </div>
        </div>
      ) : null}

      {/* 分类筛选紧贴分类按钮，并在第一排影片海报之前展开。 */}
      <div
        className={`home-filter-reveal${filterPanelOpen ? ' is-open' : ''}`}
        aria-hidden={!filterPanelOpen}
        inert={!filterPanelOpen}
      >
        <div className="home-filter-reveal-inner">
          <section className="home-filter-panel" aria-label={`${browse.bucket}筛选条件`}>
            {Object.values(selectedFilters).some(Boolean) ? (
              <div className="home-filter-panel-status">
                <span className="text-3 fs-12">匹配 {filteredMerged.length} 条</span>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => setSelectedFilters({})}>
                  清除筛选
                </button>
              </div>
            ) : null}
            <div className="home-filter-rows">
              {filterOptions.map((filter) => (
                <div className="home-filter-row" key={filter.key} data-filter={filter.key}>
                  <div className="home-filter-label">{filter.label}</div>
                  <div className="home-filter-options">
                    <button
                      type="button"
                      className={`chip chip-sm${selectedFilters[filter.key] ? '' : ' active'}`}
                      onClick={() => setSelectedFilters((current) => ({ ...current, [filter.key]: '' }))}
                    >
                      全部
                    </button>
                    {filter.options.length ? filter.options.map((option) => (
                      <button
                        type="button"
                        key={option}
                        className={`chip chip-sm${selectedFilters[filter.key] === option ? ' active' : ''}`}
                        onClick={() => chooseFilter(filter.key, option)}
                      >
                        {option}
                      </button>
                    )) : <span className="text-3 fs-12">当前源未提供此项</span>}
                  </div>
                </div>
              ))}
              <div className="home-filter-row" data-filter="sort">
                <div className="home-filter-label">排序</div>
                <div className="home-filter-options">
                  {sortOptions.map((option) => (
                    <button
                      type="button"
                      key={option.key}
                      className={`chip chip-sm${selectedFilters.sort === option.key ? ' active' : ''}`}
                      onClick={() => chooseFilter('sort', option.key)}
                      title={option.key === 'popularity' ? '按来源提供的人气数据排序；若无数据则保持来源顺序' : undefined}
                    >
                      {option.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </section>
        </div>
      </div>

      {!isCategory ? (
        <>
          {!selectedSite ? (
            <EmptyState
              icon={<Icon name="layers" size={26} />}
              title="未选择首页来源"
              desc="选择一个影视源后，首页将展示该站的推荐更新与分类内容。"
              actions={
                homeSupportedSites.length ? (
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => setPickerOpen(true)}
                  >
                    选择首页来源
                  </button>
                ) : (
                  <Link className="btn btn-primary" to="/settings?tab=sources#site-manager">
                    前往影视源
                  </Link>
                )
              }
            />
          ) : (
            <>
              {home.length
                ? home.map((section) => (
                    <div className="section" key={section.key}>
                      <div className="section-head">
                        <div className="section-title">{section.title}</div>
                        <div className="section-more">
                          {section.error ? (
                            <span className="text-3" title={section.error}>
                              {section.error}
                            </span>
                          ) : (
                            <span className="text-3">{section.items.length} 条</span>
                          )}
                        </div>
                      </div>
                      {section.items.length ? (
                        <div className="poster-grid">
                          {section.items.map((vod) => (
                            <VodCard key={`${vod.siteKey}-${vod.vod_id}`} vod={vod} layout={homeDisplayMode} />
                          ))}
                        </div>
                      ) : null}
                    </div>
                  ))
                : null}

              {(homeLoading || switching) && !home.length ? (
                <div className="section">
                  <div className="section-head">
                    <div className="section-title">正在读取「{selectedSite.name}」的最近更新…</div>
                  </div>
                  <div className="poster-grid">
                    {Array.from({ length: 6 }, (_, i) => (
                      <div className="vod-card" key={i}>
                        <span className="skeleton sk-poster" />
                        <div className="vod-card-body">
                          <span className="skeleton sk-line" />
                          <span className="skeleton sk-line-short" />
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
            </>
          )}
        </>
      ) : (
        <>
          {browse.running || browse.results.length ? (
            filteredMerged.length ? (
              <div className="poster-grid">
                {filteredMerged.map((vod) => (
                  <VodCard key={`${vod.siteKey}-${vod.vod_id}`} vod={vod} layout={homeDisplayMode} />
                ))}
              </div>
            ) : (
              <EmptyState
                title={browse.running ? '正在加载…' : '没有匹配的影片'}
                desc={
                  browse.running
                    ? '正在拉取分类内容…'
                    : Object.values(selectedFilters).some(Boolean)
                      ? '当前已加载内容没有匹配项，可清除筛选或继续向下加载。'
                      : '换个分类试试，或切换其他首页来源。'
                }
              />
            )
          ) : null}


          {!browse.running ? (
            <div className="load-more" ref={sentinelRef}>
              {browse.error ? (
                <>
                  <span className="text-3 fs-13">下一页加载失败：{browse.error}</span>
                  <button type="button" className="btn" onClick={() => void browseMore()}>
                    <Icon name="refresh" size={13} />
                    重试
                  </button>
                </>
              ) : browse.loadingMore ? (
                <span className="text-3 fs-13 hstack" style={{ gap: 8 }}>
                  <span className="spin" />
                  正在加载第 {browse.page + 1} / {browse.pageCount} 页…
                </span>
              ) : browse.page < browse.pageCount ? (
                filterPanelBucket ? (
                  <div className="hstack" style={{ gap: 8 }}>
                    <span className="text-3 fs-13">筛选面板展开中，自动加载已暂停 · 第 {browse.page} / {browse.pageCount} 页</span>
                    <button type="button" className="btn btn-sm" onClick={() => void browseMore()}>
                      继续加载
                    </button>
                  </div>
                ) : (
                  <span className="text-3 fs-13">
                    向下滚动自动加载 · 第 {browse.page} / {browse.pageCount} 页
                  </span>
                )
              ) : (
                <span className="text-3 fs-13">已经到底了 · 共 {browse.page} 页</span>
              )}
            </div>
          ) : null}

          {!browse.running && browse.results.length && failedSites.length ? (
            <details className="failed-sites">
              <summary>
                加载失败
                <span className="text-3 fs-12">（点击查看原因）</span>
              </summary>
              <div className="list">
                {failedSites.map((r) => (
                  <div className="list-row" key={r.siteKey}>
                    <div className="list-row-main">
                      <div className="list-row-title">{r.siteName}</div>
                      <div className="list-row-sub">{r.message}</div>
                    </div>
                  </div>
                ))}
              </div>
            </details>
          ) : null}
        </>
      )}
      {sourceDragVisual
        ? createPortal(
            <div
              className={`home-source-ghost${sourceDragVisual.action === 'favorite' && sourceDragVisual.armed ? ' is-fav' : ''}${sourceDragVisual.action === 'delete' && sourceDragVisual.armed ? ' is-del' : ''}`}
              style={{ left: sourceDragVisual.x, top: sourceDragVisual.y }}
            >
              {(() => {
                const s = orderedHomeSupportedSites.find((site) => site.key === sourceDragVisual.key)
                if (!s) return null
                const faved = siteFavKeys.has(siteFavKey(s))
                const active = s.key === selectedKey
                return (
                  <span className="chip home-source-chip is-ghost">
                    {faved ? <span className="home-site-fav-badge">★</span> : null}
                    {active ? <Icon name="check" size={12} /> : null}
                    {s.name}
                  </span>
                )
              })()}
            </div>,
            document.body
          )
        : null}
    </div>
  )
}
