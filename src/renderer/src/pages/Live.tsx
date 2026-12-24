import type { LiveChannelEntry, LiveFavorite, LiveHealth, LiveSubscription } from '@shared/types'
import { isHttpUrl, isRoomUrl, roomPlatform } from '@shared/liveUrl'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { EmptyState } from '@/components/EmptyState'
import { Icon } from '@/components/icons'
import { Switch } from '@/components/Switch'
import { useApp } from '@/store/useApp'
import { createArt } from '@/utils/artplayer'
import { useScrollMemory } from '@/utils/useScrollMemory'

/** 会话内跨路由往返保留直播分组、搜索词与不可用频道开关 */
const savedLiveUi = {
  group: '',
  kw: '',
  showDead: false,
  source: 'all',
  managerCollapsed: false,
  showSourceSearch: false
}

interface LiveSourceRow {
  id: string
  name: string
  note?: string
  kind: 'config' | 'subscription' | 'favorite'
  url: string
  channels: number
  error?: string
  enabled: boolean
  ownerName?: string
  subscription?: LiveSubscription
  favorite?: LiveFavorite
}

type HealthMap = Record<string, LiveHealth>

/** 连接测试 / 播放起播超时（秒）：10 秒连不上就自动切下一条最快线路 */
const CONNECT_TIMEOUT = 10

type LiveCategory = 'all' | 'cctv' | 'satellite' | 'other'

/** 把频道按央视 / 地方卫视归类（优先看频道名，再看原始分组名） */
function categoryOf(name: string, group = ''): Exclude<LiveCategory, 'all'> {
  const text = `${group} ${name}`
  if (/CCTV|央视|中央|CHC|电影频道/i.test(text)) return 'cctv'
  if (/卫视|卫星/.test(text)) return 'satellite'
  return 'other'
}

/** 一个频道所有线路里实测最快的一条延迟（毫秒） */
function bestLatency(channel: LiveChannelEntry, table: HealthMap): number | undefined {
  let best: number | undefined
  for (const u of channel.urls) {
    if (!isHttpUrl(u.url)) continue
    const h = table[u.url]
    if (h?.ok && (best === undefined || h.ms < best)) best = h.ms
  }
  return best
}

/**
 * 按实测速度给频道的线路排序：已测通且最快的在前，未测的次之，已测挂的在最后。
 * 「连不上就切下一个速度最快的源」与「按速度排序」都依赖这个顺序。
 */
function rankedLines(channel: LiveChannelEntry, table: HealthMap): number[] {
  return channel.urls
    .map((u, i) => {
      const h = isHttpUrl(u.url) ? table[u.url] : undefined
      return { i, ok: h?.ok ? true : false, unknown: !h, ms: h?.ms ?? Number.MAX_SAFE_INTEGER }
    })
    .sort((a, b) => {
      if (a.ok !== b.ok) return a.ok ? -1 : 1
      if (a.unknown !== b.unknown) return a.unknown ? -1 : 1
      return a.ms - b.ms
    })
    .map((x) => x.i)
}

/** 一个频道整体的线路状态 */
interface ChannelHealth {
  ok: number
  dead: number
  unknown: number
}

function healthOf(urls: string[], table: HealthMap): ChannelHealth {
  let ok = 0
  let dead = 0
  let unknown = 0
  for (const u of urls) {
    if (!isHttpUrl(u)) {
      unknown++
      continue
    }
    const h = table[u]
    if (!h) unknown++
    else if (h.ok) ok++
    else dead++
  }
  return { ok, dead, unknown }
}

export function Live(): JSX.Element {
  const live = useApp((s) => s.live)
  const liveLoading = useApp((s) => s.liveLoading)
  const loadLive = useApp((s) => s.loadLive)
  const settings = useApp((s) => s.settings)
  const updateSettings = useApp((s) => s.updateSettings)
  const notify = useApp((s) => s.notify)

  const [group, setGroup] = useState<string>(() => savedLiveUi.group)
  const [kw, setKw] = useState(() => savedLiveUi.kw)
  const [selectedSourceId, setSelectedSourceId] = useState<string>(() => savedLiveUi.source || 'all')
  const [picked, setPicked] = useState<LiveChannelEntry | null>(null)
  const [lineIndex, setLineIndex] = useState(0)
  // 每点一次频道就加一，用来触发「把播放器拉回视野」那个 effect。
  // 不能拿 picked 当依赖：重复点同一个频道时 picked 的引用没变，effect 不会再跑。
  const [pickSeq, setPickSeq] = useState(0)

  // 线路体检表：url -> 结果。用来优先播活的线路、把死频道藏起来
  const [health, setHealth] = useState<HealthMap>({})
  const [showDead, setShowDead] = useState(() => savedLiveUi.showDead)
  const [probing, setProbing] = useState(false)
  const [picking, setPicking] = useState(false)

  // 动态直播订阅：只管理用户主动提供的地址，不内置任何源
  const [subscriptions, setSubscriptions] = useState<LiveSubscription[]>([])
  const [subsLoading, setSubsLoading] = useState(false)
  const [subsRefreshing, setSubsRefreshing] = useState<string[]>([])
  const [subsRefreshAll, setSubsRefreshAll] = useState(false)
  const [subNameDraft, setSubNameDraft] = useState('')
  const [subUrlDraft, setSubUrlDraft] = useState('')
  const [subIntervalDraft, setSubIntervalDraft] = useState('60')
  const [addingSub, setAddingSub] = useState(false)

  // 合并后的直播源管理面板：折叠 / 搜索 / 编辑名称备注
  const [managerCollapsed, setManagerCollapsed] = useState(() => savedLiveUi.managerCollapsed)
  const [showSourceSearch, setShowSourceSearch] = useState(() => savedLiveUi.showSourceSearch)
  const [sourceKw, setSourceKw] = useState('')
  const [favorites, setFavorites] = useState<LiveFavorite[]>([])
  const [editingSourceId, setEditingSourceId] = useState<string | null>(null)
  const [editNameDraft, setEditNameDraft] = useState('')
  const [editNoteDraft, setEditNoteDraft] = useState('')
  const [editIntervalDraft, setEditIntervalDraft] = useState('60')
  const [savingEdit, setSavingEdit] = useState(false)

  /** 已经交给主进程探过的地址，避免每次切分组都重探一遍 */
  const warmedRef = useRef<Set<string>>(new Set())

  const stageWrapRef = useRef<HTMLDivElement | null>(null)
  const stageRef = useRef<HTMLDivElement | null>(null)
  const artRef = useRef<ReturnType<typeof createArt> | null>(null)

  useEffect(() => {
    void loadLive()
  }, [loadLive])

  const reloadSubscriptions = useCallback(async (): Promise<LiveSubscription[]> => {
    setSubsLoading(true)
    try {
      const list = await window.api.live.subs.list()
      setSubscriptions(list)
      return list
    } catch (err) {
      notify(`读取动态直播订阅失败：${(err as Error).message}`, 'danger')
      return []
    } finally {
      setSubsLoading(false)
    }
  }, [notify])

  useEffect(() => {
    void reloadSubscriptions()
    return window.api.live.subs.onChanged(() => {
      void reloadSubscriptions()
      void loadLive(true)
    })
  }, [reloadSubscriptions, loadLive])

  const reloadFavorites = useCallback(async (): Promise<LiveFavorite[]> => {
    try {
      const list = await window.api.live.favs.list()
      setFavorites(list)
      return list
    } catch (err) {
      notify(`读取直播源收藏失败：${(err as Error).message}`, 'danger')
      return []
    }
  }, [notify])

  useEffect(() => {
    void reloadFavorites()
    return window.api.live.favs.onChanged(() => {
      void reloadFavorites()
      void loadLive(true)
    })
  }, [reloadFavorites, loadLive])

  const rawGroups = live?.groups ?? []

  useEffect(() => {
    savedLiveUi.group = group
    savedLiveUi.kw = kw
    savedLiveUi.showDead = showDead
    savedLiveUi.managerCollapsed = managerCollapsed
    savedLiveUi.showSourceSearch = showSourceSearch
  }, [group, kw, showDead, managerCollapsed, showSourceSearch])

  useScrollMemory('live:main', '.app-content', Boolean(live?.total))
  useScrollMemory('live:groups', '.live-group-list', Boolean(live?.total))

  // 频道列表换了（重新拉取过）就把「探过」的记录清掉，并把上次的体检结果读回来
  useEffect(() => {
    warmedRef.current = new Set()
    void window.api.live
      .health()
      .then(setHealth)
      .catch(() => undefined)
  }, [live])

  /**
   * 聚合已启用的用户配置源与用户自填订阅中的频道并归类。
   * 同名频道合并成多线路卡片，方便逐条测速、挑最快的一条播放。
   */
  const mergedPool = useMemo(() => {
    const map = new Map<string, LiveChannelEntry>()
    const add = (name: string, groupName: string, url: string, source: string, sourceId?: string): void => {
      const key = name.trim()
      if (!key || !url) return
      const existing = map.get(key)
      if (existing) {
        if (!existing.urls.some((u) => u.url === url)) {
          existing.urls.push({ url, source, ...(sourceId ? { sourceId } : {}) })
        }
      } else {
        map.set(key, { name: key, group: groupName, urls: [{ url, source, ...(sourceId ? { sourceId } : {}) }] })
      }
    }
    for (const g of rawGroups) {
      for (const c of g.channels) {
        for (const u of c.urls) add(c.name, c.group, u.url, u.source, u.sourceId)
      }
    }
    return [...map.values()]
  }, [rawGroups])

  const sourceRows = useMemo<LiveSourceRow[]>(() => {
    const meta = settings?.liveSourceMeta ?? {}
    const configRows: LiveSourceRow[] = (live?.sources ?? [])
      .filter((s) => s.kind !== 'subscription' && s.kind !== 'favorite')
      .map((s) => {
        const id = s.id || `config:${s.url}`
        return {
          id,
          name: meta[id]?.name || s.name,
          note: meta[id]?.note,
          kind: 'config',
          url: s.url,
          channels: s.channels,
          error: s.error,
          enabled: !s.disabled,
          ownerName: s.configSourceName
        }
      })
    const subRows: LiveSourceRow[] = subscriptions.map((sub) => {
      const stat = (live?.sources ?? []).find((s) => s.subscriptionId === sub.id || s.url === sub.url)
      const id = `subscription:${sub.id}`
      return {
        id,
        name: meta[id]?.name || sub.name,
        note: meta[id]?.note,
        kind: 'subscription',
        url: sub.url,
        channels: stat?.channels ?? sub.channelCount ?? 0,
        error: stat?.error ?? sub.error,
        enabled: sub.enabled,
        subscription: sub
      }
    })
    const favoriteRows: LiveSourceRow[] = favorites.map((fav) => {
      const id = `favorite:${fav.id}`
      return {
        id,
        name: fav.name,
        note: fav.note,
        kind: 'favorite',
        url: fav.url,
        channels: fav.channels.length,
        enabled: true,
        favorite: fav
      }
    })
    // 收藏源置顶，切换配置源后依然稳稳排在最前
    return [...favoriteRows, ...configRows, ...subRows]
  }, [live, subscriptions, favorites, settings?.liveSourceMeta])

  // 选择单个直播源时只保留该源的线路；选择「全部源」时保持聚合结果
  const sourcePool = useMemo(() => {
    if (selectedSourceId === 'all') return mergedPool
    return mergedPool
      .map((c) => ({ ...c, urls: c.urls.filter((u) => u.sourceId === selectedSourceId) }))
      .filter((c) => c.urls.length > 0)
  }, [mergedPool, selectedSourceId])

  useEffect(() => {
    if (selectedSourceId === 'all') return
    const row = sourceRows.find((r) => r.id === selectedSourceId)
    if (!row || !row.enabled) setSelectedSourceId('all')
  }, [sourceRows, selectedSourceId])

  useEffect(() => {
    savedLiveUi.source = selectedSourceId
    setPicked(null)
    setLineIndex(0)
  }, [selectedSourceId])

  /** 央视 / 地方卫视 / 其他频道三类，聚合各地同名频道 */
  const categoryGroups = useMemo(() => {
    const buckets: Record<Exclude<LiveCategory, 'all'>, LiveChannelEntry[]> = {
      cctv: [],
      satellite: [],
      other: []
    }
    for (const c of sourcePool) buckets[categoryOf(c.name, c.group)].push(c)
    return [
      { name: 'cctv', label: '央视', channels: buckets.cctv },
      { name: 'satellite', label: '地方卫视', channels: buckets.satellite },
      { name: 'other', label: '其他频道', channels: buckets.other }
    ]
  }, [sourcePool])

  // 默认落在「央视」；保留会话内选中的分类
  useEffect(() => {
    if (categoryGroups.some((g) => g.name === group)) return
    setGroup('cctv')
  }, [categoryGroups, group])

  const channels = useMemo(() => {
    const word = kw.trim().toLowerCase()
    const base = word
      ? sourcePool.filter((c) => c.name.toLowerCase().includes(word))
      : group === 'all'
        ? sourcePool
        : categoryGroups.find((g) => g.name === group)?.channels ?? []
    // 按实测最快延迟排序；未测的排在已测通的后面
    return [...base].sort((a, b) => {
      const am = bestLatency(a, health)
      const bm = bestLatency(b, health)
      if (am === undefined && bm === undefined) return 0
      if (am === undefined) return 1
      if (bm === undefined) return -1
      return am - bm
    })
  }, [sourcePool, categoryGroups, group, kw, health])

  /** 某条线路的体检结果，用来在切线路的 chip 上打点 */
  const urlHealth = useCallback(
    (target: string): LiveHealth | undefined => (isHttpUrl(target) ? health[target] : undefined),
    [health]
  )

  const probe = useCallback(
    async (urls: string[], options?: { force?: boolean; timeout?: number }): Promise<HealthMap | null> => {
      if (!urls.length) return null
      try {
        const next = await window.api.live.probe(urls, {
          timeout: CONNECT_TIMEOUT,
          ...options
        })
        setHealth(next)
        return next
      } catch (err) {
        notify(`连接测试失败：${(err as Error).message}`, 'danger')
        return null
      }
    },
    [notify]
  )

  /**
   * 后台连接测速：公开直播源里死链很多，与其等用户一条条点，不如一进分类就悄悄
   * 把它们试出来 —— 死频道自动沉下去，并按实测速度排好最快线路。
   */
  const warm = useCallback(
    async (list: LiveChannelEntry[], force = false): Promise<void> => {
      const urls = [...new Set(list.flatMap((c) => c.urls.map((u) => u.url)))]
        .filter(isHttpUrl)
        .filter((u) => force || !warmedRef.current.has(u))
      if (!urls.length) return
      for (const u of urls) warmedRef.current.add(u)
      setProbing(true)
      try {
        // 主进程单次上限 60 条，这里再分小批，避免把同一条 CDN 打限速
        for (let i = 0; i < urls.length; i += 30) {
          const next = await probe(urls.slice(i, i + 30), { force })
          if (!next) break
        }
      } finally {
        setProbing(false)
      }
    },
    [probe]
  )

  useEffect(() => {
    if (!channels.length) return
    const timer = setTimeout(() => void warm(channels.slice(0, 60)), 400)
    return () => clearTimeout(timer)
  }, [channels, warm])

  const rawUrl = picked?.urls[lineIndex]?.url ?? ''

  const [resolved, setResolved] = useState<{ url: string; referer: string; line?: string } | null>(null)
  const [resolving, setResolving] = useState(false)
  const [resolveError, setResolveError] = useState('')
  const [retrySeq, setRetrySeq] = useState(0)

  // 房间号频道（huya:// / douyin://）没有现成地址，点开时才去平台换。
  // 换出来的地址带防盗链参数，只能当场用，所以不做任何缓存。
  useEffect(() => {
    if (!rawUrl) {
      setResolved(null)
      setResolveError('')
      setResolving(false)
      return
    }
    if (!isRoomUrl(rawUrl)) {
      setResolved({ url: rawUrl, referer: '' })
      setResolveError('')
      setResolving(false)
      return
    }
    let cancelled = false
    setResolving(true)
    setResolved(null)
    setResolveError('')
    void window.api.live
      .resolve(rawUrl)
      .then((r) => {
        if (!cancelled) setResolved(r)
      })
      .catch((err: Error) => {
        if (!cancelled) setResolveError(err.message)
      })
      .finally(() => {
        if (!cancelled) setResolving(false)
      })
    return () => {
      cancelled = true
    }
  }, [rawUrl, retrySeq])

  const url = resolved?.url ?? ''

  // 播放器实例常驻不重建，事件处理里要读到「最新一次选择」，
  // 用 ref 兜住，免得拿到过期的 picked / lineIndex / health / referer。
  const latestRef = useRef({ picked, lineIndex, health, referer: resolved?.referer || '' })
  useEffect(() => {
    latestRef.current = { picked, lineIndex, health, referer: resolved?.referer || '' }
  }, [picked, lineIndex, health, resolved?.referer])
  const urlRef = useRef(url)
  urlRef.current = url

  /** 10 秒连不上或拉流失败时，切到「下一条速度最快」的线路 */
  const switchToNextFastest = useCallback(
    (cur: LiveChannelEntry, fromIdx: number, table: HealthMap, reason: string): boolean => {
      const ranked = rankedLines(cur, table).filter(
        (i) => i !== fromIdx && isHttpUrl(cur.urls[i].url)
      )
      const alive = ranked.filter((i) => table[cur.urls[i].url]?.ok)
      const unknown = ranked.filter((i) => !table[cur.urls[i].url])
      const next = alive[0] ?? unknown[0]
      if (next === undefined) return false
      setLineIndex(next)
      notify(`${cur.name}：${reason}，已切到下一条最快线路（${next + 1}/${cur.urls.length}）`, 'warn')
      return true
    },
    [notify]
  )

  const watchdogRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const loadedUrlRef = useRef('')
  const clearWatchdog = useCallback((): void => {
    if (watchdogRef.current) {
      clearTimeout(watchdogRef.current)
      watchdogRef.current = null
    }
  }, [])
  /** 10 秒还没真正开始播放就自动换下一条最快的源 */
  const armWatchdog = useCallback((): void => {
    clearWatchdog()
    const art = artRef.current
    if (!art) return
    watchdogRef.current = setTimeout(() => {
      const { picked: cur, lineIndex: idx, health: table } = latestRef.current
      if (cur && switchToNextFastest(cur, idx, table, `${CONNECT_TIMEOUT} 秒未连通`)) return
      art.notice.show = `${CONNECT_TIMEOUT} 秒未连通，可换个频道或先做连接测速`
    }, CONNECT_TIMEOUT * 1000)
  }, [clearWatchdog, switchToNextFastest])

  // 常驻播放器实例：换台用 switchUrl 热切换，不 el.innerHTML='' / destroy 重建，
  // 这样全屏（原生或网页全屏）绑在实例 DOM 上，换台不会跳出全屏。
  const ensureArt = useCallback(
    (initialUrl: string): ReturnType<typeof createArt> | null => {
      const el = stageRef.current
      if (!el || !initialUrl) return artRef.current
      if (artRef.current) return artRef.current
      const art = createArt(el, {
        url: initialUrl,
        referer: () => latestRef.current.referer,
        accent: settings?.accent,
        live: true,
        hotSwitch: true
      })
      artRef.current = art
      loadedUrlRef.current = initialUrl
      art.on('video:canplay', clearWatchdog)
      art.on('video:playing', clearWatchdog)
      // 全屏（原生或网页全屏）切台时保持纯画面：隐藏控制栏、通知与页面级 toast / 鼠标指针
      const syncCinema = (): void => {
        const full = Boolean(document.fullscreenElement) || Boolean(art.fullscreenWeb)
        if (full) {
          document.body.classList.add('live-cinema')
          art.controls.show = false
          art.notice.show = ''
        } else {
          document.body.classList.remove('live-cinema')
          art.controls.show = true
        }
      }
      art.on('fullscreenWeb', syncCinema)
      art.on('fullscreen', syncCinema)
      document.addEventListener('fullscreenchange', syncCinema)
      art.on('destroy', () => document.removeEventListener('fullscreenchange', syncCinema))
      art.on('video:error', () => {
        clearWatchdog()
        const { picked: cur, lineIndex: idx, health: table } = latestRef.current
        if (cur && switchToNextFastest(cur, idx, table, '线路连接失败')) return
        art.notice.show = '这个频道拉流失败，换一条线路试试'
      })
      return art
    },
    [settings?.accent, clearWatchdog, switchToNextFastest]
  )

  // 仅在主题色变化 / 组件卸载时销毁重建实例，避免换台时销毁导致全屏跳出
  useEffect(
    () => () => {
      clearWatchdog()
      document.body.classList.remove('live-cinema')
      artRef.current?.destroy(false)
      artRef.current = null
      loadedUrlRef.current = ''
    },
    [settings?.accent, clearWatchdog]
  )

  // 换台 / 换线路时热切换地址（保住全屏），并重启 10 秒看门狗
  useEffect(() => {
    if (!url || resolveError) return
    const art = ensureArt(url)
    if (!art) return
    if (picking || resolving) return
    if (loadedUrlRef.current !== url) {
      loadedUrlRef.current = url
      void art.switchUrl(url).catch(() => undefined)
    }
    armWatchdog()
  }, [url, resolved?.referer, settings?.accent, picking, resolving, resolveError, ensureArt, armWatchdog])

  /** 点频道：按实测速度挑最快的线路，没测过就先当场测速 */
  const play = useCallback(
    async (channel: LiveChannelEntry): Promise<void> => {
      // 点击任意频道后自动收起直播源管理，给下方直播界面留出空间
      setManagerCollapsed(true)
      setPicked(channel)
      setPickSeq((n) => n + 1)

      const ranked = rankedLines(channel, health)
      const fastest =
        ranked.find((i) => isHttpUrl(channel.urls[i].url) && health[channel.urls[i].url]?.ok) ??
        ranked[0] ??
        0
      setLineIndex(fastest)
      if (health[channel.urls[fastest]?.url]?.ok) return

      const urls = channel.urls.map((u) => u.url).filter(isHttpUrl)
      if (!urls.length) return
      setPicking(true)
      try {
        const next = await probe(urls, { timeout: CONNECT_TIMEOUT })
        const hit = next ? rankedLines(channel, next).find((i) => next[channel.urls[i].url]?.ok) : undefined
        if (hit !== undefined && hit > 0) setLineIndex(hit)
        else if (next && hit === undefined) {
          notify(`${channel.name}：${urls.length} 条线路都没拉起来，可以换一个频道试试`, 'warn')
        }
      } finally {
        setPicking(false)
      }
    },
    [health, notify, probe]
  )

  const addLiveSubscription = useCallback(async (): Promise<void> => {
    const url = subUrlDraft.trim()
    if (!/^https?:\/\//i.test(url)) {
      notify('请输入以 http:// 或 https:// 开头的动态 m3u / txt 地址', 'warn')
      return
    }
    const refreshMinutes = Number(subIntervalDraft)
    if (!Number.isInteger(refreshMinutes) || refreshMinutes < 1 || refreshMinutes > 1440) {
      notify('自动刷新间隔需为 1 到 1440 分钟', 'warn')
      return
    }
    setAddingSub(true)
    try {
      const sub = await window.api.live.subs.add({
        name: subNameDraft.trim() || undefined,
        url,
        refreshMinutes
      })
      setSubNameDraft('')
      setSubUrlDraft('')
      await reloadSubscriptions()
      await loadLive(true)
      notify(
        sub.error
          ? `已添加「${sub.name}」，但暂时无法刷新：${sub.error}`
          : `已添加「${sub.name}」，解析到 ${sub.channelCount ?? 0} 个频道`,
        sub.error ? 'warn' : 'success'
      )
    } catch (err) {
      notify(`添加动态订阅失败：${(err as Error).message}`, 'danger')
    } finally {
      setAddingSub(false)
    }
  }, [subUrlDraft, subIntervalDraft, subNameDraft, reloadSubscriptions, loadLive, notify])

  const refreshLiveSubscription = useCallback(
    async (id: string): Promise<void> => {
      setSubsRefreshing((prev) => (prev.includes(id) ? prev : [...prev, id]))
      try {
        const sub = await window.api.live.subs.refresh(id)
        await reloadSubscriptions()
        await loadLive(true)
        if (sub?.error) notify(`刷新「${sub.name}」失败：${sub.error}`, 'warn')
        else if (sub) notify(`「${sub.name}」已刷新，${sub.channelCount ?? 0} 个频道`, 'success')
      } catch (err) {
        notify(`刷新动态订阅失败：${(err as Error).message}`, 'danger')
      } finally {
        setSubsRefreshing((prev) => prev.filter((x) => x !== id))
      }
    },
    [reloadSubscriptions, loadLive, notify]
  )

  const refreshAllLiveSubscriptions = useCallback(async (): Promise<void> => {
    setSubsRefreshAll(true)
    try {
      const list = await window.api.live.subs.refreshAll()
      await reloadSubscriptions()
      await loadLive(true)
      const failedCount = list.filter((s) => s.error).length
      notify(
        failedCount
          ? `动态订阅刷新完成：${list.length - failedCount} 个成功，${failedCount} 个失败`
          : `动态订阅刷新完成：${list.length} 个订阅`,
        failedCount ? 'warn' : 'success'
      )
    } catch (err) {
      notify(`刷新动态订阅失败：${(err as Error).message}`, 'danger')
    } finally {
      setSubsRefreshAll(false)
    }
  }, [reloadSubscriptions, loadLive, notify])

  const updateLiveSubscription = useCallback(
    async (id: string, patch: Partial<Pick<LiveSubscription, 'enabled' | 'refreshMinutes'>>): Promise<void> => {
      try {
        const updated = await window.api.live.subs.update(id, patch)
        if (updated) setSubscriptions((prev) => prev.map((s) => (s.id === id ? updated : s)))
        await reloadSubscriptions()
        await loadLive(true)
      } catch (err) {
        notify(`更新动态订阅失败：${(err as Error).message}`, 'danger')
      }
    },
    [reloadSubscriptions, loadLive, notify]
  )

  const removeLiveSubscription = useCallback(
    async (sub: LiveSubscription): Promise<void> => {
      try {
        await window.api.live.subs.remove(sub.id)
        await reloadSubscriptions()
        await loadLive(true)
        notify(`已移除动态订阅「${sub.name}」`, 'success')
      } catch (err) {
        notify(`移除动态订阅失败：${(err as Error).message}`, 'danger')
      }
    },
    [reloadSubscriptions, loadLive, notify]
  )

  const toggleLiveSource = useCallback(
    async (row: LiveSourceRow, next: boolean): Promise<void> => {
      try {
        if (row.kind === 'config') {
          const current = useApp.getState().settings?.liveDisabledSourceUrls ?? []
          const nextList = next
            ? current.filter((u) => u !== row.url)
            : [...new Set([...current, row.url])]
          await updateSettings({ liveDisabledSourceUrls: nextList })
          await loadLive(true)
          notify(next ? `已启用直播源「${row.name}」` : `已停用直播源「${row.name}」`, 'success')
        } else if (row.subscription) {
          await updateLiveSubscription(row.subscription.id, { enabled: next })
        }
      } catch (err) {
        notify(`切换直播源失败：${(err as Error).message}`, 'danger')
      }
    },
    [updateSettings, loadLive, notify, updateLiveSubscription]
  )

  /** 手动删除直播源：配置源加入已删除列表，订阅/收藏直接移除 */
  const deleteLiveSource = useCallback(
    async (row: LiveSourceRow): Promise<void> => {
      try {
        if (row.kind === 'config') {
          const current = useApp.getState().settings?.liveRemovedSourceUrls ?? []
          await updateSettings({ liveRemovedSourceUrls: [...new Set([...current, row.url])] })
          await loadLive(true)
        } else if (row.subscription) {
          await removeLiveSubscription(row.subscription)
        } else if (row.favorite) {
          await window.api.live.favs.remove(row.favorite.id)
          await reloadFavorites()
          await loadLive(true)
        }
        if (selectedSourceId === row.id) setSelectedSourceId('all')
        notify(`已删除直播源「${row.name}」`, 'success')
      } catch (err) {
        notify(`删除直播源失败：${(err as Error).message}`, 'danger')
      }
    },
    [updateSettings, loadLive, removeLiveSubscription, reloadFavorites, notify, selectedSourceId]
  )

  /** 恢复此前被删除或失败自动清理的配置源直播源 */
  const restoreRemovedSources = useCallback(async (): Promise<void> => {
    try {
      await updateSettings({ liveRemovedSourceUrls: [] })
      await loadLive(true)
      notify('已恢复此前删除的直播源，失效的源会再次自动清理', 'success')
    } catch (err) {
      notify(`恢复直播源失败：${(err as Error).message}`, 'danger')
    }
  }, [updateSettings, loadLive, notify])

  /** 收藏一个直播源：从当前聚合频道里取出该源的频道快照，独立保存 */
  const favoriteLiveSource = useCallback(
    async (row: LiveSourceRow): Promise<void> => {
      const channels = mergedPool.flatMap((c) =>
        c.urls
          .filter((u) => u.sourceId === row.id)
          .map((u) => ({ name: c.name, url: u.url, group: c.group, ...(c.logo ? { logo: c.logo } : {}) }))
      )
      if (!channels.length) {
        notify('这个直播源还没有可用的频道，暂时无法收藏', 'warn')
        return
      }
      try {
        await window.api.live.favs.add({
          name: row.name,
          ...(row.note ? { note: row.note } : {}),
          url: row.url,
          originKind: row.kind === 'subscription' ? 'subscription' : 'config',
          channels
        })
        await reloadFavorites()
        await loadLive(true)
        notify(`已收藏「${row.name}」（${channels.length} 条线路），切换配置源也不会丢失`, 'success')
      } catch (err) {
        notify(`收藏直播源失败：${(err as Error).message}`, 'danger')
      }
    },
    [mergedPool, reloadFavorites, loadLive, notify]
  )

  const refreshFavoriteSource = useCallback(
    async (fav: LiveFavorite): Promise<void> => {
      try {
        await window.api.live.favs.refresh(fav.id)
        await reloadFavorites()
        await loadLive(true)
        notify(`已刷新收藏「${fav.name}」`, 'success')
      } catch (err) {
        notify(`刷新收藏失败：${(err as Error).message}`, 'danger')
      }
    },
    [reloadFavorites, loadLive, notify]
  )

  const startEditSource = useCallback((row: LiveSourceRow): void => {
    setEditingSourceId(row.id)
    setEditNameDraft(row.name)
    setEditNoteDraft(row.note ?? '')
    setEditIntervalDraft(String(row.subscription?.refreshMinutes ?? 60))
  }, [])

  const saveEditSource = useCallback(
    async (row: LiveSourceRow): Promise<void> => {
      const name = editNameDraft.trim()
      const note = editNoteDraft.trim()
      setSavingEdit(true)
      try {
        if (row.kind === 'favorite' && row.favorite) {
          await window.api.live.favs.update(row.favorite.id, { name: name || row.name, note })
          await reloadFavorites()
        } else {
          const meta = { ...(useApp.getState().settings?.liveSourceMeta ?? {}) }
          meta[row.id] = { ...(name ? { name } : {}), ...(note ? { note } : {}) }
          await updateSettings({ liveSourceMeta: meta })
          if (row.kind === 'subscription' && row.subscription) {
            const patch: Partial<Pick<LiveSubscription, 'name' | 'refreshMinutes'>> = {
              refreshMinutes: Number(editIntervalDraft) || row.subscription.refreshMinutes
            }
            if (name) patch.name = name
            await window.api.live.subs.update(row.subscription.id, patch)
            await reloadSubscriptions()
          }
        }
        await loadLive(true)
        setEditingSourceId(null)
        notify(`已保存「${name || row.name}」的名称与备注`, 'success')
      } catch (err) {
        notify(`保存直播源信息失败：${(err as Error).message}`, 'danger')
      } finally {
        setSavingEdit(false)
      }
    },
    [
      editNameDraft,
      editNoteDraft,
      editIntervalDraft,
      reloadFavorites,
      reloadSubscriptions,
      updateSettings,
      loadLive,
      notify
    ]
  )

  /** 按搜索词过滤源列表 */
  const filteredSourceRows = useMemo(() => {
    const word = sourceKw.trim().toLowerCase()
    if (!word) return sourceRows
    return sourceRows.filter(
      (r) =>
        r.name.toLowerCase().includes(word) ||
        (r.note ?? '').toLowerCase().includes(word) ||
        (r.ownerName ?? '').toLowerCase().includes(word) ||
        r.url.toLowerCase().includes(word)
    )
  }, [sourceRows, sourceKw])

  // 把播放器拉回视野。频道多的时候（「地方频道」一个分组就有 247 个），
  // 点列表靠下的频道时播放器早就滚出屏幕了，不拉回来就只看得到声音。
  // block:'nearest' 在播放器本来就在视野里时不做任何滚动，所以不用自己算可见性。
  useEffect(() => {
    if (!pickSeq) return
    // 全屏下换台不要滚动页面，避免干扰全屏播放器
    if (document.fullscreenElement || document.querySelector('.art-fullscreen-web')) return
    stageWrapRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
  }, [pickSeq])

  const openExternal = useCallback(async (): Promise<void> => {
    if (!picked || !url) return
    try {
      await window.api.player.open(url, picked.name)
    } catch (err) {
      notify(`打开外部播放器失败：${(err as Error).message}`, 'danger')
    }
  }, [picked, url, notify])

  const copyUrl = useCallback(async (): Promise<void> => {
    if (!url) return
    await navigator.clipboard.writeText(url)
    notify('播放地址已复制', 'success')
  }, [url, notify])

  const recheck = useCallback(async (): Promise<void> => {
    await window.api.live.clearHealth()
    warmedRef.current = new Set()
    setHealth({})
    const list = sourcePool.slice(0, 120)
    notify(`正在连接测速 ${list.length} 个频道（${CONNECT_TIMEOUT}s 超时）…`, 'info')
    await warm(list, true)
    notify('连接测速完成，已按速度排序', 'success')
  }, [sourcePool, warm, notify])

  /**
   * 判定不可用 = 所有能探的线路都探过且全挂、又没有房间号线路可试。
   * 还没探过的频道一律照常显示 —— 体检是后台慢慢做的，不能让界面闪来闪去。
   */
  const { visible, hidden } = useMemo(() => {
    const alive: LiveChannelEntry[] = []
    const dead: LiveChannelEntry[] = []
    for (const c of channels) {
      const h = healthOf(
        c.urls.map((u) => u.url),
        health
      )
      if (h.ok === 0 && h.unknown === 0) dead.push(c)
      else alive.push(c)
    }
    return { visible: alive, hidden: dead }
  }, [channels, health])

  const shown = showDead ? channels : visible

  const failed = live?.sources.filter((s) => s.error && !s.disabled) ?? []
  const channelCount = sourcePool.length
  const enabledSourceCount = sourceRows.filter((r) => r.enabled).length

  /** 在当前可见频道列表里循环切换：dir=1 下一个，dir=-1 上一个 */
  const stepChannel = useCallback(
    (dir: 1 | -1): void => {
      if (!shown.length) return
      const idx = picked
        ? shown.findIndex((c) => c.name === picked.name && c.group === picked.group)
        : -1
      const next = idx < 0 ? (dir > 0 ? 0 : shown.length - 1) : (idx + dir + shown.length) % shown.length
      if (next === idx) return
      void play(shown[next])
    },
    [shown, picked, play]
  )
  const stepChannelRef = useRef(stepChannel)
  stepChannelRef.current = stepChannel

  // 触摸板双指横滑（wheel deltaX）+ 键盘左右方向键 / Enter 全屏，仅在本页挂载期间生效
  useEffect(() => {
    const isTyping = (target: EventTarget | null): boolean => {
      const el = target as HTMLElement | null
      if (!el) return false
      const tag = el.tagName
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable
    }

    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return
      if (isTyping(e.target)) return
      const art = artRef.current
      // Enter：进入 / 退出原生全屏（覆盖 Windows 任务栏）；ESC：退出全屏
      if (e.key === 'Enter' || e.key === 'Escape') {
        if (!art) return
        const inNative = Boolean(document.fullscreenElement)
        const inWeb = Boolean(art.fullscreenWeb)
        if (e.key === 'Escape' && !inNative && !inWeb) return
        e.preventDefault()
        e.stopPropagation()
        if (e.key === 'Enter' && !inNative && !inWeb) {
          // 原生全屏走 Fullscreen API，会连同任务栏一起隐藏；加载元数据前 art.fullscreen 可能未就绪，故直接对播放器元素请求
          const playerEl = art.template?.$player as HTMLElement | undefined
          const target = playerEl ?? document.documentElement
          void (target.requestFullscreen?.() ?? Promise.resolve()).catch(() => undefined)
        } else {
          if (inWeb) art.fullscreenWeb = false
          if (inNative) void document.exitFullscreen?.().catch(() => undefined)
        }
        return
      }
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return
      e.preventDefault()
      e.stopPropagation()
      stepChannelRef.current(e.key === 'ArrowRight' ? 1 : -1)
    }

    // 一次连续横滑手势只切一个台：触发后上锁，直到手指离开（横向 wheel 停歇超过阈值）
    // 或转为纵向滚动才解锁，保证不管滑多远都只切一次。
    let accX = 0
    let lastWheelAt = 0
    let gestureLocked = false
    let gestureDir = 0
    const GESTURE_GAP_MS = 160
    const onWheel = (e: WheelEvent): void => {
      if (isTyping(e.target)) return
      // Chromium 把触摸板双指横滑转成带 deltaX 的 wheel；deltaMode=1 是行，归一到像素
      const dx = e.deltaMode === 1 ? e.deltaX * 16 : e.deltaMode === 2 ? e.deltaX * 400 : e.deltaX
      // 纵向为主（普通页面滚动）不拦截，并解锁手势
      if (Math.abs(dx) < Math.abs(e.deltaY) || Math.abs(dx) < 1) {
        accX = 0
        gestureLocked = false
        gestureDir = 0
        return
      }
      const now = Date.now()
      // 两次横滑事件间隔超过阈值，视为已抬手、开始新手势
      if (now - lastWheelAt > GESTURE_GAP_MS) {
        accX = 0
        gestureLocked = false
        gestureDir = 0
      }
      lastWheelAt = now
      // 阻止横向滚动 / 浏览器返回手势，纵向滚动已在上面放行
      e.preventDefault()
      e.stopPropagation()
      if (gestureLocked) return
      if (!gestureDir) gestureDir = dx > 0 ? 1 : -1
      // 反向滑动视为修正，不累计反方向的距离
      if (dx * gestureDir > 0) accX += dx
      if (Math.abs(accX) >= 60) {
        // 触摸板右滑（deltaX>0）切上一个，左滑（deltaX<0）切下一个
        stepChannelRef.current(accX > 0 ? -1 : 1)
        gestureLocked = true
        accX = 0
      }
    }

    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('wheel', onWheel, { passive: false, capture: true })
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('wheel', onWheel, true)
    }
  }, [])

  // 老板键设置里录制的「上一个台 / 下一个台」全局快捷键
  useEffect(() => {
    const api = window.api?.bossKey
    if (!api?.onSwitchChannel) return
    return api.onSwitchChannel((event) => {
      stepChannelRef.current(event.dir)
    })
  }, [])

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <div className="page-title">电视直播</div>
          <div className="page-sub">
            {liveLoading
              ? '正在读取已添加的频道清单…'
              : `央视 ${categoryGroups[0].channels.length} · 地方卫视 ${categoryGroups[1].channels.length} · 共 ${channelCount} 个频道（已添加清单聚合，按测速排序）`}
          </div>
        </div>
        <div className="page-actions">
          {probing ? (
            <span className="page-actions-note">
              <span className="spin" />
              正在连接测速…
            </span>
          ) : null}
          <button
            type="button"
            className="btn btn-ghost"
            disabled={probing || liveLoading}
            onClick={() => void recheck()}
          >
            <Icon name="check" size={14} />
            连接测速（10s）
          </button>
          <button
            type="button"
            className="btn btn-ghost"
            disabled={liveLoading}
            onClick={() => void loadLive(true)}
          >
            {liveLoading ? <span className="spin" /> : <Icon name="refresh" size={14} />}
            重新拉取
          </button>
        </div>
      </div>

      <section className={`panel live-source-panel${managerCollapsed ? ' is-collapsed' : ''}`}>
        <div className="live-source-head">
          <div className="live-source-heading">
            <div className="live-subscription-title">直播源管理</div>
            <div className="text-3 fs-12">
              配置源导入、动态订阅与收藏的直播源都汇总于此；点选“全部源”或单个源切换频道列表。
            </div>
          </div>
          <div className="live-source-tools">
            <span className="text-3 fs-12">
              已启用 {enabledSourceCount} / {sourceRows.length} 个源 · 已收藏 {favorites.length} 个
            </span>
            <button
              type="button"
              className={`btn btn-ghost btn-sm${showSourceSearch ? ' is-on' : ''}`}
              onClick={() => {
                setShowSourceSearch((v) => !v)
                setManagerCollapsed(false)
              }}
              title="展开或隐藏直播源搜索"
            >
              <Icon name="search" size={13} />
              搜索
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => setManagerCollapsed((v) => !v)}
              title={managerCollapsed ? '展开直播源管理' : '收起管理面板，给下方直播界面留空间'}
            >
              <Icon name={managerCollapsed ? 'chevron-right' : 'chevron-left'} size={13} />
              {managerCollapsed ? '展开' : '收起'}
            </button>
          </div>
        </div>

        {!managerCollapsed ? (
          <div className="live-source-body">
            {showSourceSearch ? (
              <div className="live-source-search">
                <div className="search-box">
                  <span className="search-icon">
                    <Icon name="search" size={14} />
                  </span>
                  <input
                    placeholder="搜索直播源名称 / 备注 / 归属 / 地址"
                    value={sourceKw}
                    onChange={(e) => setSourceKw(e.target.value)}
                  />
                </div>
                {sourceKw ? (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => setSourceKw('')}
                    title="清空搜索"
                  >
                    <Icon name="close" size={13} />
                  </button>
                ) : null}
              </div>
            ) : null}

            <div className="live-source-list">
              <button
                type="button"
                className={`live-source-row live-source-all${selectedSourceId === 'all' ? ' active' : ''}`}
                onClick={() => setSelectedSourceId('all')}
              >
                <span className="live-source-radio" aria-hidden="true" />
                <span className="live-source-main">
                  <span className="live-source-name">全部源</span>
                  <span className="text-3 fs-12">合并所有已启用的直播源</span>
                </span>
                <span className="live-source-count">{mergedPool.length} 个频道</span>
              </button>
              {filteredSourceRows.map((row) => {
                const active = selectedSourceId === row.id
                const refreshing =
                  row.kind === 'subscription' && row.subscription
                    ? subsRefreshing.includes(row.subscription.id)
                    : false
                const editing = editingSourceId === row.id
                return (
                  <div
                    className={`live-source-row${active ? ' active' : ''}${row.enabled ? '' : ' is-disabled'}${editing ? ' is-editing' : ''}`}
                    key={row.id}
                  >
                    <button
                      type="button"
                      className="live-source-pick"
                      disabled={!row.enabled}
                      onClick={() => setSelectedSourceId(row.id)}
                      title={row.enabled ? `只显示「${row.name}」的频道` : '请先启用该直播源'}
                    >
                      <span className="live-source-radio" aria-hidden="true" />
                      <span className="live-source-main">
                        <span className="live-source-name truncate" title={row.name}>
                          {row.kind === 'favorite' ? <Icon name="star" size={12} /> : null}
                          {row.name}
                        </span>
                        <span className="live-source-meta">
                          <span className="tag tag-outline">
                            {row.kind === 'favorite'
                              ? '已收藏'
                              : row.kind === 'config'
                                ? `配置源${row.ownerName ? ` · ${row.ownerName}` : ''}`
                                : '动态订阅'}
                          </span>
                          {row.note ? (
                            <span className="live-source-note truncate" title={row.note}>
                              {row.note}
                            </span>
                          ) : null}
                          <span
                            className={`text-3 fs-12${row.error ? ' text-danger' : ''}`}
                            title={row.error || undefined}
                          >
                            {row.error ? `失败：${row.error}` : `${row.channels} 个频道`}
                          </span>
                          {row.subscription ? (
                            <span className="text-3 fs-12">
                              每 {row.subscription.refreshMinutes} 分钟
                              {row.subscription.lastAt
                                ? ` · ${new Date(row.subscription.lastAt).toLocaleString()}`
                                : ' · 尚未成功刷新'}
                            </span>
                          ) : null}
                        </span>
                      </span>
                    </button>
                    <div className="live-source-actions">
                      {row.kind !== 'favorite' ? (
                        <Switch
                          checked={row.enabled}
                          onChange={(next) => void toggleLiveSource(row, next)}
                          title={row.enabled ? '停用此直播源' : '启用此直播源'}
                        />
                      ) : null}
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        disabled={row.kind === 'config' ? liveLoading : !row.enabled || refreshing}
                        onClick={() =>
                          row.kind === 'config'
                            ? void loadLive(true)
                            : row.kind === 'favorite' && row.favorite
                              ? void refreshFavoriteSource(row.favorite)
                              : row.subscription && void refreshLiveSubscription(row.subscription.id)
                        }
                        title="重新拉取此直播源"
                      >
                        {refreshing || (row.kind === 'config' && liveLoading) ? (
                          <span className="spin" />
                        ) : (
                          <Icon name="refresh" size={13} />
                        )}
                        刷新
                      </button>
                      {row.kind !== 'favorite' ? (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => void favoriteLiveSource(row)}
                          title="收藏此直播源（频道快照独立保存，切换配置源不丢失）"
                        >
                          <Icon name="star" size={13} />
                          收藏
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => (editing ? setEditingSourceId(null) : startEditSource(row))}
                        title="修改名称与备注"
                      >
                        <Icon name="pencil" size={13} />
                        编辑
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => void deleteLiveSource(row)}
                        title={row.kind === 'favorite' ? '取消收藏' : '删除此直播源'}
                      >
                        <Icon name="trash" size={13} />
                        删除
                      </button>
                    </div>
                  </div>
                )
              })}
              {editingSourceId ? (
                <div className="live-source-editor panel">
                  <div className="live-source-editor-row">
                    <label className="grow">
                      <span className="text-3 fs-12">名称</span>
                      <input
                        className="input"
                        value={editNameDraft}
                        placeholder="直播源名称"
                        onChange={(e) => setEditNameDraft(e.target.value)}
                      />
                    </label>
                    <label className="grow">
                      <span className="text-3 fs-12">备注</span>
                      <input
                        className="input"
                        value={editNoteDraft}
                        placeholder="给这个直播源写点备注"
                        onChange={(e) => setEditNoteDraft(e.target.value)}
                      />
                    </label>
                    {sourceRows.find((r) => r.id === editingSourceId)?.kind === 'subscription' ? (
                      <label className="live-subscription-interval">
                        <span>每</span>
                        <select
                          className="input"
                          value={editIntervalDraft}
                          onChange={(e) => setEditIntervalDraft(e.target.value)}
                        >
                          {[1, 5, 15, 30, 60, 120, 360, 720, 1440].map((minutes) => (
                            <option key={minutes} value={minutes}>{minutes}</option>
                          ))}
                        </select>
                        <span>分钟刷新</span>
                      </label>
                    ) : null}
                  </div>
                  <div className="live-source-editor-actions">
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => setEditingSourceId(null)}
                      disabled={savingEdit}
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={savingEdit}
                      onClick={() => {
                        const row = sourceRows.find((r) => r.id === editingSourceId)
                        if (row) void saveEditSource(row)
                      }}
                    >
                      {savingEdit ? <span className="spin" /> : <Icon name="check" size={13} />}
                      保存
                    </button>
                  </div>
                </div>
              ) : null}
              {!sourceRows.length ? (
                <div className="field-hint">
                  还没有直播源。可在“设置 → 配置源”导入包含直播的配置源，或在下方添加动态订阅。
                </div>
              ) : null}
              {sourceRows.length && !filteredSourceRows.length ? (
                <div className="field-hint">没有匹配的直播源。</div>
              ) : null}
            </div>

            {Boolean(settings?.liveRemovedSourceUrls?.length) ? (
              <div className="live-source-footer">
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => void restoreRemovedSources()}
                  title="重新拉取此前删除或失败自动清理的配置源直播源"
                >
                  <Icon name="refresh" size={13} />
                  恢复已删除的直播源（{settings?.liveRemovedSourceUrls?.length}）
                </button>
              </div>
            ) : null}

            <div className="live-subscription-block">
              <div className="live-subscription-head">
                <div>
                  <div className="live-subscription-title">添加动态直播源订阅</div>
                  <div className="text-3 fs-12">
                    填写你自己的 m3u / txt 地址，可定时自动刷新；本软件不提供或内置任何直播源。
                  </div>
                </div>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  disabled={subsRefreshAll || subsLoading || !subscriptions.some((s) => s.enabled)}
                  onClick={() => void refreshAllLiveSubscriptions()}
                >
                  {subsRefreshAll ? <span className="spin" /> : <Icon name="refresh" size={13} />}
                  全部刷新
                </button>
              </div>

              <div className="live-subscription-form">
                <input
                  className="input live-subscription-name"
                  placeholder="名称（可选）"
                  value={subNameDraft}
                  onChange={(e) => setSubNameDraft(e.target.value)}
                />
                <input
                  className="input grow"
                  type="url"
                  placeholder="粘贴你自己的 m3u / txt 订阅地址（http:// 或 https://）"
                  value={subUrlDraft}
                  onChange={(e) => setSubUrlDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void addLiveSubscription()
                  }}
                />
                <label className="live-subscription-interval">
                  <span>每</span>
                  <input
                    className="input"
                    type="number"
                    min={1}
                    max={1440}
                    step={1}
                    value={subIntervalDraft}
                    onChange={(e) => setSubIntervalDraft(e.target.value)}
                    aria-label="自动刷新间隔分钟"
                  />
                  <span>分钟</span>
                </label>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={addingSub || !subUrlDraft.trim()}
                  onClick={() => void addLiveSubscription()}
                >
                  {addingSub ? <span className="spin" /> : <Icon name="plus" size={13} />}
                  添加订阅
                </button>
              </div>
            </div>
          </div>
        ) : null}
      </section>

      {failed.length ? (
        <div className="banner banner-warn">
          {failed.length} 个直播源没拉到频道：{failed.map((s) => s.name).join('、')}
          <br />
          <span className="text-3 fs-12">{failed[0].error}</span>
        </div>
      ) : null}

      {live && !live.total ? (
        <EmptyState
          icon={<Icon name="live" size={26} />}
          title="直播源里没有解析出频道"
          desc="可能是源已失效，或者用的是本站还不支持的格式。点右上角「重新拉取」再试一次。"
        />
      ) : null}

      {live?.total ? (
        <div className="live-layout">
          <aside className="live-groups">
            <div className="live-search">
              <Icon name="search" size={14} />
              <input
                className="input"
                placeholder="搜频道名"
                value={kw}
                onChange={(e) => setKw(e.target.value)}
              />
            </div>
            <div className="live-group-list">
              <button
                type="button"
                className={`live-group${!kw && group === 'all' ? ' active' : ''}`}
                onClick={() => {
                  setKw('')
                  setGroup('all')
                }}
              >
                <span className="grow truncate">全部频道</span>
                <span className="live-group-count">{sourcePool.length}</span>
              </button>
              {categoryGroups
                .filter((g) => g.channels.length)
                .map((g) => (
                  <button
                    type="button"
                    key={g.name}
                    className={`live-group${!kw && g.name === group ? ' active' : ''}`}
                    onClick={() => {
                      setKw('')
                      setGroup(g.name)
                    }}
                  >
                    <span className="grow truncate">{g.label}</span>
                    <span className="live-group-count">{g.channels.length}</span>
                  </button>
                ))}
            </div>
          </aside>

          <div className="live-main">
            {picked ? (
              <div className="live-stage-wrap" ref={stageWrapRef}>
                <div className="live-stage-head">
                  <span className="live-stage-name">{picked.name}</span>
                  <span className="tag tag-outline">{picked.group}</span>
                  {picked.urls.length > 1 ? (
                    <span className="source-chips">
                      {picked.urls.map((u, i) => {
                        const h = urlHealth(u.url)
                        return (
                          <button
                            type="button"
                            key={u.url}
                            className={`chip chip-source${i === lineIndex ? ' active' : ''}`}
                            title={h ? `${u.url}（${h.ok ? `正常 ${h.ms}ms` : h.error}）` : u.url}
                            onClick={() => setLineIndex(i)}
                          >
                            {i === lineIndex ? <Icon name="check" size={12} /> : null}
                            {h ? <span className={`dot ${h.ok ? 'ok' : 'bad'}`} /> : null}
                            {u.source}
                          </button>
                        )
                      })}
                    </span>
                  ) : null}
                  <span className="grow" />
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={!url}
                    onClick={() => void openExternal()}
                  >
                    <Icon name="external" size={13} />
                    外部播放器
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={!url}
                    onClick={() => void copyUrl()}
                  >
                    <Icon name="link" size={13} />
                    复制地址
                  </button>
                </div>
                <div className="live-stage-holder">
                  <div className="live-stage" ref={stageRef} />
                  {resolveError ? (
                    <div className="live-stage-overlay live-stage-msg">
                      <Icon name="alert" size={22} />
                      <div className="live-stage-msg-title">换不到播放地址</div>
                      <div className="live-stage-msg-desc">{resolveError}</div>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => setRetrySeq((n) => n + 1)}
                      >
                        <Icon name="refresh" size={13} />
                        重试
                      </button>
                    </div>
                  ) : resolving ? (
                    <div className="live-stage-overlay live-stage-msg">
                      <span className="spin" />
                      <div className="live-stage-msg-desc">
                        正在向{roomPlatform(rawUrl) ?? '平台'}换播放地址…
                      </div>
                    </div>
                  ) : picking ? (
                    <div className="live-stage-overlay live-stage-msg">
                      <span className="spin" />
                      <div className="live-stage-msg-desc">正在挑一条能用的线路…</div>
                    </div>
                  ) : null}
                </div>
                <div className="player-url mono" title={url || rawUrl}>
                  <span className="player-url-text">{url || rawUrl}</span>
                </div>
              </div>
            ) : null}

            <div className="panel panel-body-pad live-channels-panel">
              <div className="live-channels-head">
                <span>
                  共 {channels.length} 个频道 · 已按连接速度排序
                  {hidden.length ? ` · 其中 ${hidden.length} 个没探到可用线路` : ''}
                </span>
                <span className="grow" />
                <span
                  className="live-switch-hint"
                  title="Enter 进入/退出全屏，ESC 退出全屏；触摸板双指左右滑动一次切一个台，或按键盘 ← / → 方向键切换频道"
                >
                  ← → 或触摸板左右滑切台 · Enter 全屏
                </span>
                {hidden.length || showDead ? (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => setShowDead((v) => !v)}
                  >
                    {showDead ? `隐藏这 ${hidden.length} 个不可用` : `显示 ${hidden.length} 个不可用`}
                  </button>
                ) : null}
              </div>

              <div className="live-channels">
                {shown.map((c) => {
                  const h = healthOf(
                    c.urls.map((u) => u.url),
                    health
                  )
                  const dead = h.ok === 0 && h.unknown === 0
                  const ms = bestLatency(c, health)
                  return (
                    <button
                      type="button"
                      key={`${c.group}::${c.name}`}
                      className={`live-channel${picked?.name === c.name ? ' active' : ''}${dead ? ' is-dead' : ''}`}
                      title={h.ok ? `${h.ok} 条线路已确认可用${ms !== undefined ? `，最快 ${ms}ms` : ''}` : undefined}
                      onClick={() => void play(c)}
                    >
                      <span className="live-channel-name truncate">{c.name}</span>
                      {dead ? (
                        <span className="live-channel-lines live-channel-dead">不可用</span>
                      ) : ms !== undefined ? (
                        <span className="live-channel-lines live-channel-speed">{ms}ms</span>
                      ) : c.urls.length > 1 ? (
                        <span className="live-channel-lines">
                          {h.ok ? `${h.ok}/${c.urls.length} 线` : `${c.urls.length} 线`}
                        </span>
                      ) : null}
                    </button>
                  )
                })}
                {!shown.length ? (
                  <div className="field-hint">
                    {kw
                      ? '没有匹配的频道。'
                      : hidden.length
                        ? `这个分组下 ${hidden.length} 个频道都没探到可用线路，可以点上面的「显示」看看。`
                        : '这个分组下没有频道。'}
                  </div>
                ) : null}
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
