import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from 'react'
import type { AppSettings, Vod } from '@shared/types'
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
  dragging: boolean
}

interface HomeSourceDragVisual {
  key: string
  offset: number
  action: 'pin' | 'disable'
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
  const [switching, setSwitching] = useState(false)
  const [exportingSources, setExportingSources] = useState(false)
  const [sourceDragVisual, setSourceDragVisual] = useState<HomeSourceDragVisual | null>(null)
  const [disablingSourceKey, setDisablingSourceKey] = useState('')
  const [pinningSourceKey, setPinningSourceKey] = useState('')
  const sourceDragRef = useRef<HomeSourcePointerDrag | null>(null)
  const suppressSourceClickRef = useRef(false)
  const sourceDisableTimerRef = useRef<number | null>(null)
  const sourcePinTimerRef = useRef<number | null>(null)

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
        name: '影音盒子来源配置',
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
      link.download = '影音盒子-整理后的视频源.json'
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

  function onHomeSourcePointerDown(event: ReactPointerEvent<HTMLButtonElement>, key: string): void {
    if (event.pointerType !== 'mouse' || event.button !== 0 || switching || disablingSourceKey) return
    sourceDragRef.current = {
      key,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      dragging: false
    }
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  function onHomeSourcePointerMove(event: ReactPointerEvent<HTMLButtonElement>): void {
    const drag = sourceDragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    const deltaX = event.clientX - drag.startX
    const deltaY = event.clientY - drag.startY
    const verticalGesture = Math.abs(deltaY) >= 8 && Math.abs(deltaY) > Math.abs(deltaX) * 1.15
    const dragging = drag.dragging || verticalGesture
    if (!dragging) return
    event.preventDefault()
    sourceDragRef.current = { ...drag, dragging: true }
    setSourceDragVisual({
      key: drag.key,
      offset: Math.max(-64, Math.min(deltaY, 64)),
      action: deltaY < 0 ? 'pin' : 'disable',
      armed: Math.abs(deltaY) >= 54
    })
  }

  function onHomeSourcePointerUp(event: ReactPointerEvent<HTMLButtonElement>): void {
    const drag = sourceDragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    const deltaX = event.clientX - drag.startX
    const deltaY = event.clientY - drag.startY
    const verticalGesture = Math.abs(deltaY) >= 8 && Math.abs(deltaY) > Math.abs(deltaX) * 1.15
    const didDrag = drag.dragging || verticalGesture
    sourceDragRef.current = null
    setSourceDragVisual(null)
    if (!didDrag) return

    event.preventDefault()
    suppressSourceClickRef.current = true
    window.setTimeout(() => {
      suppressSourceClickRef.current = false
    }, 0)

    if (deltaY <= -54) {
      void pinHomeSource(drag.key)
      return
    }
    if (deltaY < 54) return
    setDisablingSourceKey(drag.key)
    if (sourceDisableTimerRef.current !== null) window.clearTimeout(sourceDisableTimerRef.current)
    sourceDisableTimerRef.current = window.setTimeout(() => {
      void disableHomeSource(drag.key)
    }, 180)
  }

  function onHomeSourcePointerCancel(event: ReactPointerEvent<HTMLButtonElement>): void {
    if (sourceDragRef.current?.pointerId !== event.pointerId) return
    sourceDragRef.current = null
    setSourceDragVisual(null)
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
                点选来源即可切换；按住向上拖动并松开可置顶，向下拖动并松开可停用。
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
          <div className="chips home-source-chips" style={{ marginTop: 10 }}>
            {orderedHomeSupportedSites.map((s) => {
              const active = s.key === selectedKey
              const isDragging = sourceDragVisual?.key === s.key
              const isDropArmed = isDragging && sourceDragVisual.armed && sourceDragVisual.action === 'disable'
              const isPinArmed = isDragging && sourceDragVisual.armed && sourceDragVisual.action === 'pin'
              const isDisabling = disablingSourceKey === s.key
              const isPinning = pinningSourceKey === s.key
              return (
                <button
                  key={s.key}
                  type="button"
                  className={`chip home-source-chip${active ? ' active' : ''}${isDragging ? ' is-dragging' : ''}${isDropArmed ? ' is-drop-armed' : ''}${isPinArmed ? ' is-pin-armed' : ''}${isDisabling ? ' is-disabling' : ''}${isPinning ? ' is-pinning' : ''}`}
                  disabled={switching || isDisabling}
                  title="按住向上拖动可置顶，向下拖动可停用此来源"
                  aria-label={`${s.name}，向上拖动可置顶，向下拖动可停用`}
                  style={isDragging ? { transform: `translate3d(0, ${sourceDragVisual.offset}px, 0) scale(${sourceDragVisual.armed ? 0.96 : 1})` } : undefined}
                  onPointerDown={(event) => onHomeSourcePointerDown(event, s.key)}
                  onPointerMove={onHomeSourcePointerMove}
                  onPointerUp={onHomeSourcePointerUp}
                  onPointerCancel={onHomeSourcePointerCancel}
                  onClick={(event) => onHomeSourceClick(event, s.key)}
                >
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
            className={`home-source-disable-hint${sourceDragVisual ? ' is-visible' : ''}${sourceDragVisual?.armed && sourceDragVisual.action === 'disable' ? ' is-armed' : ''}${sourceDragVisual?.armed && sourceDragVisual.action === 'pin' ? ' is-pin-armed' : ''}`}
            aria-live="polite"
            aria-hidden={!sourceDragVisual}
          >
            <Icon
              name={sourceDragVisual?.action === 'pin' ? (sourceDragVisual.armed ? 'pin' : 'arrow-up') : sourceDragVisual?.armed ? 'trash' : 'arrow-down'}
              size={14}
            />
            <span>
              {sourceDragVisual?.action === 'pin'
                ? sourceDragVisual.armed ? '松开即可将此来源置顶' : '继续向上拖动，松开即可置顶'
                : sourceDragVisual?.armed ? '松开即可停用此来源' : '继续向下拖动，松开即可停用'}
            </span>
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
                  <Link className="btn btn-primary" to="/sites">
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
    </div>
  )
}
