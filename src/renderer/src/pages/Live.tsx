import type { EpgProgram, LiveChannelEntry, LiveFavorite, LiveHealth, LiveSubscription } from '@shared/types'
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

/** 直播源分组筛选：默认只看默认分组，可切换其他分组或全部 */
const LIVE_GROUP_FILTER_KEY = 'ysc-live-group-filter'
const LIVE_GROUP_DEFAULT = '__mohe__'

function readLiveGroupFilter(): string {
  try {
    const v = localStorage.getItem(LIVE_GROUP_FILTER_KEY)
    return v === null ? LIVE_GROUP_DEFAULT : v
  } catch {
    return LIVE_GROUP_DEFAULT
  }
}

/** 去掉分组名前面的国旗等装饰字符，用于按钮与菜单展示 */
function cleanGroupLabel(name: string): string {
  return name.replace(/^[^\u4e00-\u9fa5A-Za-z0-9]+/, '').trim() || name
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

/** 「仅显示可用频道」开关（隐藏所有线路都不可用的频道） */
const ONLY_PLAYABLE_KEY = 'ysc-live-only-playable'
function readOnlyPlayable(): boolean {
  try {
    return localStorage.getItem(ONLY_PLAYABLE_KEY) !== '0'
  } catch {
    return true
  }
}

/** 收藏的直播频道（置顶显示），按频道名保存 */
const FAV_CHANNELS_KEY = 'ysc-live-fav-channels-v1'
function loadFavChannels(): string[] {
  try {
    const raw = localStorage.getItem(FAV_CHANNELS_KEY)
    const arr = raw ? (JSON.parse(raw) as unknown) : []
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

/** 浏览器是否支持 HEVC 视频（Windows 硬件解码可用时 Chromium 才会返回 true） */
let hevcSupportCache: boolean | null = null
function canPlayHevc(): boolean {
  if (hevcSupportCache !== null) return hevcSupportCache
  try {
    const probe = document.createElement('video')
    hevcSupportCache = Boolean(
      probe.canPlayType('video/mp4; codecs="hvc1.1.6.L93.B0"') ||
        (typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported('video/mp4; codecs="hvc1.1.6.L93.B0"'))
    )
  } catch {
    hevcSupportCache = false
  }
  return hevcSupportCache
}

/** 线路的视频编码是否浏览器无法解码（HEVC / MPEG-2 / H.264 10-bit 等） */
function lineUnsupported(h?: LiveHealth): boolean {
  if (!h) return false
  if (h.unsupported) return true
  if (h.videoCodec === 'HEVC') return !canPlayHevc()
  return false
}

/** 线路测速结果摘要：分辨率 · 视频编码（可选音频编码） */
function lineTechText(h?: LiveHealth): string {
  if (!h) return ''
  const parts: string[] = []
  if (h.width && h.height) parts.push(`${h.width}×${h.height}`)
  else if (h.height) parts.push(`${h.height}P`)
  if (h.videoCodec) parts.push(h.videoCodec)
  if (h.audioCodec) parts.push(h.audioCodec)
  return parts.join(' · ')
}

/** 线路完整摘要：分辨率 · 编码 · 延迟 / 失败原因 */
function lineDetailText(h?: LiveHealth): string {
  if (!h) return '未测速'
  if (h.ok) {
    const tech = lineTechText(h)
    return `${tech ? `${tech} · ` : ''}${h.ms}ms`
  }
  if (lineUnsupported(h)) return `${lineTechText(h) || '编码不支持'} · 浏览器不支持`
  return h.error || '不可用'
}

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
    if (h?.ok && !lineUnsupported(h) && (best === undefined || h.ms < best)) best = h.ms
  }
  return best
}

/** 常见地方卫视的电视台顺序（未列出的卫视按名称自然排序排在后面） */
const SATELLITE_ORDER = [
  '湖南卫视',
  '浙江卫视',
  '江苏卫视',
  '东方卫视',
  '北京卫视',
  '安徽卫视',
  '山东卫视',
  '广东卫视',
  '深圳卫视',
  '四川卫视',
  '湖北卫视',
  '天津卫视',
  '河北卫视',
  '河南卫视',
  '黑龙江卫视',
  '吉林卫视',
  '辽宁卫视',
  '江西卫视',
  '东南卫视',
  '福建卫视',
  '广西卫视',
  '云南卫视',
  '贵州卫视',
  '重庆卫视',
  '陕西卫视',
  '甘肃卫视',
  '青海卫视',
  '宁夏卫视',
  '新疆卫视',
  '西藏卫视',
  '内蒙古卫视',
  '海南卫视',
  '旅游卫视',
  '山西卫视',
  '厦门卫视',
  '延边卫视',
  '兵团卫视',
  '三沙卫视',
  '农林卫视'
]
const SATELLITE_RANK = new Map(SATELLITE_ORDER.map((name, i) => [name, i]))

/** 把频道名映射成「电视台顺序」排序键：央视（CCTV-1、2…5+…17、4K/8K）→ 地方卫视 → 其他 */
function tvOrderKey(name: string): { bucket: number; index: number } {
  const raw = String(name || '').trim()
  const cctv4k = /CCTV[\s-]*(4K|8K)/i.exec(raw)
  if (cctv4k) return { bucket: 0, index: 1000 + (/8K/i.test(cctv4k[1]) ? 1 : 0) }
  const cctv = /CCTV[\s-]*(\d+)\s*(\+)?/i.exec(raw)
  if (cctv) return { bucket: 0, index: Number(cctv[1]) * 2 + (cctv[2] ? 1 : 0) }
  if (/央视|中央/.test(raw)) return { bucket: 0, index: 900 }
  const exact = SATELLITE_RANK.get(raw)
  if (exact !== undefined) return { bucket: 1, index: exact }
  if (/卫视|卫星/.test(raw)) {
    const prefix = SATELLITE_ORDER.findIndex((n) => raw.startsWith(n.replace(/卫视$/, '')))
    return { bucket: 1, index: prefix >= 0 ? prefix : 500 }
  }
  return { bucket: 2, index: 0 }
}

/** 频道按电视台顺序排列：央视 → 地方卫视 → 其他，同台按名称自然排序 */
function compareTvOrder(a: string, b: string): number {
  const ka = tvOrderKey(a)
  const kb = tvOrderKey(b)
  if (ka.bucket !== kb.bucket) return ka.bucket - kb.bucket
  if (ka.index !== kb.index) return ka.index - kb.index
  return a.localeCompare(b, 'zh-CN', { numeric: true })
}

/** 记录每个频道最后成功播放的线路，下次选台优先使用（跨重启保留） */
const LAST_LINE_KEY = 'ysc-live-last-line-v1'
let lastLineCache: Record<string, string> | null = null
function loadLastLines(): Record<string, string> {
  try {
    const raw = localStorage.getItem(LAST_LINE_KEY)
    const obj = raw ? JSON.parse(raw) : {}
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {}
  } catch {
    return {}
  }
}
function lastLineOf(name?: string): string {
  if (!name) return ''
  if (!lastLineCache) lastLineCache = loadLastLines()
  return String(lastLineCache[name] || '')
}
function rememberLastLine(name: string, url: string): void {
  if (!name || !url) return
  if (!lastLineCache) lastLineCache = loadLastLines()
  if (lastLineCache[name] === url) return
  lastLineCache[name] = url
  const keys = Object.keys(lastLineCache)
  if (keys.length > 300) delete lastLineCache[keys[0]]
  try {
    localStorage.setItem(LAST_LINE_KEY, JSON.stringify(lastLineCache))
  } catch {
    /* ignore */
  }
}

/**
 * 线路排序：
 * 1) 上次成功播放过的线路优先（可用或尚未测速，且未被标记失败）；
 * 2) 已测通在前、未测次之、已测挂/已标记失败在后；
 * 3) 速度优先：延迟低者在前；速度接近（差值 ≤ max(20ms, min×15%)）时分辨率更高者优先。
 */
function rankedLines(channel: LiveChannelEntry, table: HealthMap, dead?: Set<string>): number[] {
  const last = lastLineOf(channel.name)
  return channel.urls
    .map((u, i) => {
      const h = isHttpUrl(u.url) ? table[u.url] : undefined
      const unsupported = lineUnsupported(h)
      const isDead = Boolean(dead?.has(u.url)) || unsupported
      const ok = Boolean(h?.ok && !isDead)
      const unknown = !h && !isDead
      return {
        i,
        ok,
        unknown,
        ms: h?.ms ?? Number.MAX_SAFE_INTEGER,
        height: Number(h?.height || 0),
        last: Boolean(last) && u.url === last
      }
    })
    .sort((a, b) => {
      const la = a.last && (a.ok || a.unknown)
      const lb = b.last && (b.ok || b.unknown)
      if (la !== lb) return la ? -1 : 1
      const ga = a.ok ? 0 : a.unknown ? 1 : 2
      const gb = b.ok ? 0 : b.unknown ? 1 : 2
      if (ga !== gb) return ga - gb
      const diff = Math.abs(a.ms - b.ms)
      const near = diff <= Math.max(20, Math.min(a.ms, b.ms) * 0.15)
      if (!near) return a.ms - b.ms
      if (a.height !== b.height) return b.height - a.height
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
    else if (h.ok && !lineUnsupported(h)) ok++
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
  const [onlyPlayable, setOnlyPlayable] = useState<boolean>(() => readOnlyPlayable())
  const [favChannels, setFavChannels] = useState<string[]>(() => loadFavChannels())
  const [probing, setProbing] = useState(false)
  const [probeProgress, setProbeProgress] = useState<{ done: number; total: number } | null>(null)
  const probeCancelRef = useRef(false)
  const [picking, setPicking] = useState(false)
  const [lineMenuOpen, setLineMenuOpen] = useState(false)
  const lineMenuRef = useRef<HTMLDivElement | null>(null)

  // 直播源分组筛选（默认魔盒直播，可切换神马直播 / 全部等）
  const [groupFilter, setGroupFilter] = useState<string>(() => readLiveGroupFilter())
  const [groupFilterOpen, setGroupFilterOpen] = useState(false)
  const groupFilterRef = useRef<HTMLDivElement | null>(null)
  // 影视仓 TV 风格直播页：左侧双列分步收起（0=全显示，1=隐藏分类列，2=隐藏频道列）、频道可按速度排序
  const [sideStage, setSideStage] = useState<0 | 1 | 2>(0)
  const [sortBySpeed, setSortBySpeed] = useState(false)
  const [epgInfo, setEpgInfo] = useState<{ current?: EpgProgram; next?: EpgProgram }>({})
  // 节目单弹窗：当天完整节目表、当前节目进度与节目提醒
  const [epgModalOpen, setEpgModalOpen] = useState(false)
  const [epgDayLoading, setEpgDayLoading] = useState(false)
  const [epgDay, setEpgDay] = useState<{ ok: boolean; programs: EpgProgram[]; currentIndex: number; now: number; error?: string }>({
    ok: false,
    programs: [],
    currentIndex: -1,
    now: Date.now()
  })
  const [epgTick, setEpgTick] = useState(() => Date.now())
  const [epgReminders, setEpgReminders] = useState<Record<string, boolean>>({})
  const epgTimersRef = useRef<Map<string, number>>(new Map())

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
  /** 本会话内已确认播放失败的线路，避免反复切回死线路 */
  const deadLinesRef = useRef<Set<string>>(new Set())

  useEffect(() => {
    void loadLive()
  }, [loadLive])

  // 直播页使用全屏深色舞台：给 body 加标记，隐藏页面滚动并压暗顶部栏
  useEffect(() => {
    document.body.classList.add('live-tv-mode')
    return () => document.body.classList.remove('live-tv-mode')
  }, [])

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

  /** 所有原始分组及频道数（来自 M3U group-title），用于筛选按钮菜单 */
  const rawGroupOptions = useMemo(
    () => rawGroups.map((g) => ({ name: g.name, count: g.channels.length })),
    [rawGroups]
  )
  const rawGroupTotal = useMemo(() => rawGroupOptions.reduce((n, g) => n + g.count, 0), [rawGroupOptions])

  /** 把本地保存的筛选值解析成实际生效的分组名；默认只保留「魔盒直播」 */
  const resolvedGroupFilter = useMemo(() => {
    if (groupFilter === LIVE_GROUP_DEFAULT || !groupFilter) {
      const mohe = rawGroups.find((g) => /魔盒/.test(g.name))
      return mohe ? mohe.name : 'all'
    }
    if (groupFilter === 'all') return 'all'
    return rawGroups.some((g) => g.name === groupFilter) ? groupFilter : 'all'
  }, [groupFilter, rawGroups])

  const filteredRawGroups = useMemo(() => {
    if (resolvedGroupFilter === 'all') return rawGroups
    return rawGroups.filter((g) => g.name === resolvedGroupFilter)
  }, [rawGroups, resolvedGroupFilter])

  const chooseGroupFilter = useCallback((value: string): void => {
    setGroupFilter(value)
    setGroupFilterOpen(false)
    try {
      localStorage.setItem(LIVE_GROUP_FILTER_KEY, value)
    } catch {
      /* ignore */
    }
  }, [])

  /** 收藏 / 取消收藏频道（收藏的频道置顶显示） */
  const toggleFavChannel = useCallback((name: string): void => {
    setFavChannels((prev) => {
      const next = prev.includes(name) ? prev.filter((x) => x !== name) : [...prev, name]
      try {
        localStorage.setItem(FAV_CHANNELS_KEY, JSON.stringify(next))
      } catch {
        /* ignore */
      }
      return next
    })
  }, [])

  useEffect(() => {
    if (!groupFilterOpen) return
    const onDown = (e: MouseEvent): void => {
      if (groupFilterRef.current && !groupFilterRef.current.contains(e.target as Node)) {
        setGroupFilterOpen(false)
      }
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setGroupFilterOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [groupFilterOpen])

  // 切换分组筛选后，当前播放的频道不在筛选结果里则清空舞台，避免列表与画面不一致
  useEffect(() => {
    if (!picked || resolvedGroupFilter === 'all') return
    if (picked.group !== resolvedGroupFilter) setPicked(null)
  }, [resolvedGroupFilter, picked])

  useEffect(() => {
    try {
      localStorage.setItem(ONLY_PLAYABLE_KEY, onlyPlayable ? '1' : '0')
    } catch {
      /* ignore */
    }
  }, [onlyPlayable])

  useEffect(() => {
    if (!lineMenuOpen) return
    const onDown = (e: MouseEvent): void => {
      if (lineMenuRef.current && !lineMenuRef.current.contains(e.target as Node)) setLineMenuOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    return () => window.removeEventListener('mousedown', onDown)
  }, [lineMenuOpen])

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
    for (const g of filteredRawGroups) {
      for (const c of g.channels) {
        for (const u of c.urls) add(c.name, c.group, u.url, u.source, u.sourceId)
      }
    }
    return [...map.values()]
  }, [filteredRawGroups])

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

  // 直播源管理已移到设置 → 配置源，直播页始终使用聚合后的全部启用直播源
  const sourcePool = mergedPool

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
    // 「全部频道」是合法选项，不能被下面的兜底逻辑重置回「央视」
    if (group === 'all' || categoryGroups.some((g) => g.name === group)) return
    setGroup('cctv')
  }, [categoryGroups, group])

  const channels = useMemo(() => {
    const word = kw.trim().toLowerCase()
    const base = word
      ? sourcePool.filter((c) => c.name.toLowerCase().includes(word))
      : group === 'all'
        ? sourcePool
        : categoryGroups.find((g) => g.name === group)?.channels ?? []
    // 默认按电视台顺序排列；开启「按速度排序」时按实测最快延迟升序（未测的排在后面）
    let sorted: LiveChannelEntry[]
    if (sortBySpeed) {
      sorted = [...base].sort((a, b) => {
        const am = bestLatency(a, health)
        const bm = bestLatency(b, health)
        if (am === undefined && bm === undefined) return compareTvOrder(a.name, b.name)
        if (am === undefined) return 1
        if (bm === undefined) return -1
        return am - bm
      })
    } else {
      sorted = [...base].sort((a, b) => compareTvOrder(a.name, b.name))
    }
    // 收藏频道置顶（其余保持当前排序）
    if (favChannels.length) {
      const favSet = new Set(favChannels)
      sorted = [...sorted.filter((c) => favSet.has(c.name)), ...sorted.filter((c) => !favSet.has(c.name))]
    }
    return sorted
  }, [sourcePool, categoryGroups, group, kw, sortBySpeed, health, favChannels])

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

  /** 把播放失败的线路标记为不可用（本会话 + 持久化到主进程体检表），避免反复切回 */
  const markLineDead = useCallback((cur: LiveChannelEntry | null, idx: number): void => {
    const failedUrl = cur?.urls[idx]?.url
    if (!failedUrl) return
    const v = artRef.current?.video as HTMLVideoElement | undefined
    const curSrc = v ? v.currentSrc || v.src || '' : ''
    // 切换线路过程中的旧错误事件可能晚到：当前实际播放地址与失败线路不一致时不误标
    if (curSrc && /^https?:/i.test(curSrc) && curSrc !== failedUrl) return
    deadLinesRef.current.add(failedUrl)
    setHealth((prev) => ({
      ...prev,
      [failedUrl]: {
        ...(prev[failedUrl] || { ms: 999999 }),
        ok: false,
        at: Date.now(),
        error: prev[failedUrl]?.error || '播放失败',
        reason: prev[failedUrl]?.reason || 'network'
      }
    }))
    try {
      void window.api.live.reportDead?.(failedUrl)
    } catch {
      /* ignore */
    }
  }, [])

  /** 10 秒连不上或拉流失败时，切到「下一条速度最快」的可用线路（跳过失败线路与上次失败记录） */
  const switchToNextFastest = useCallback(
    (cur: LiveChannelEntry, fromIdx: number, table: HealthMap, reason: string): boolean => {
      const dead = deadLinesRef.current
      const ranked = rankedLines(cur, table, dead).filter(
        (i) => i !== fromIdx && isHttpUrl(cur.urls[i].url) && !dead.has(cur.urls[i].url)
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
      markLineDead(cur, idx)
      if (cur && switchToNextFastest(cur, idx, table, `${CONNECT_TIMEOUT} 秒未连通`)) return
      art.notice.show = `${CONNECT_TIMEOUT} 秒未连通，可换个频道或先做连接测速`
    }, CONNECT_TIMEOUT * 1000)
  }, [clearWatchdog, markLineDead, switchToNextFastest])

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
      art.on('video:playing', () => {
        clearWatchdog()
        // 记录当前频道最后成功播放的线路，下次选这个台时优先使用
        const { picked: cur, lineIndex: idx } = latestRef.current
        const playingUrl = cur?.urls[idx]?.url
        if (cur && playingUrl) {
          rememberLastLine(cur.name, playingUrl)
          deadLinesRef.current.delete(playingUrl)
        }
      })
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
        markLineDead(cur, idx)
        if (cur && switchToNextFastest(cur, idx, table, '线路连接失败')) return
        art.notice.show = '这个频道拉流失败，换一条线路试试'
      })
      return art
    },
    [settings?.accent, clearWatchdog, markLineDead, switchToNextFastest]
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

  /**
   * 点频道：优先使用上次成功播放的线路；否则按「速度优先、接近时分辨率更高」挑可用线路。
   * 没有明确可用线路时立即先起播（记住的/未知线路），后台测速出可用线路再热切换，避免卡住等待。
   */
  const play = useCallback(
    async (channel: LiveChannelEntry): Promise<void> => {
      setManagerCollapsed(true)
      setPicked(channel)
      setPickSeq((n) => n + 1)

      const dead = deadLinesRef.current
      const ranked = rankedLines(channel, health, dead)
      if (!ranked.length) return
      const lastUrl = lastLineOf(channel.name)
      const remembered = lastUrl
        ? ranked.find((i) => {
            const u = channel.urls[i]
            if (!u || u.url !== lastUrl || dead.has(u.url)) return false
            const h = health[u.url]
            return !h || h.ok
          })
        : undefined
      const knownOk = ranked.find(
        (i) => isHttpUrl(channel.urls[i].url) && health[channel.urls[i].url]?.ok && !dead.has(channel.urls[i].url)
      )
      const fastest =
        remembered ?? knownOk ?? ranked.find((i) => !dead.has(channel.urls[i].url)) ?? ranked[0] ?? 0
      setLineIndex(fastest)
      if (health[channel.urls[fastest]?.url]?.ok) return

      // 后台测速：不阻塞起播；测出可用且更合适的线路时再热切换
      const urls = channel.urls.map((u) => u.url).filter(isHttpUrl)
      if (!urls.length) return
      void (async () => {
        try {
          const next = await probe(urls, { timeout: CONNECT_TIMEOUT })
          if (!next) return
          const hit = rankedLines(channel, next, deadLinesRef.current).find(
            (i) => next[channel.urls[i].url]?.ok && !deadLinesRef.current.has(channel.urls[i].url)
          )
          if (hit !== undefined) {
            if (latestRef.current.picked?.name === channel.name && hit !== fastest) setLineIndex(hit)
          } else if (latestRef.current.picked?.name === channel.name) {
            notify(`${channel.name}：${urls.length} 条线路都没拉起来，可以换一个频道试试`, 'warn')
          }
        } catch {
          /* ignore */
        }
      })()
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

  /** 取消正在进行的全部测速（当前小批测完即停） */
  const cancelProbe = useCallback((): void => {
    probeCancelRef.current = true
  }, [])

  /** 测速：测试当前所有频道（全部启用直播源聚合后的全部线路），结果用于按速度排序；显示进度并支持中途取消 */
  const recheck = useCallback(async (): Promise<void> => {
    await window.api.live.clearHealth()
    warmedRef.current = new Set()
    setHealth({})
    const allUrls = [...new Set(sourcePool.flatMap((c) => c.urls.map((u) => u.url)))].filter(isHttpUrl)
    if (!allUrls.length) {
      notify('当前没有可测速的频道线路', 'warn')
      return
    }
    probeCancelRef.current = false
    setProbing(true)
    setProbeProgress({ done: 0, total: allUrls.length })
    let done = 0
    try {
      // 主进程单次最多处理 60 条，这里分批 16 条依次测：既避免一次打满网络，也让取消能及时生效
      const BATCH = 16
      for (let i = 0; i < allUrls.length; i += BATCH) {
        if (probeCancelRef.current) break
        const batch = allUrls.slice(i, i + BATCH)
        for (const u of batch) warmedRef.current.add(u)
        await probe(batch, { force: true })
        done = Math.min(allUrls.length, i + batch.length)
        setProbeProgress({ done, total: allUrls.length })
      }
      if (probeCancelRef.current) {
        notify(`已取消测速（已测 ${done}/${allUrls.length} 条线路，结果已保留）`, 'info')
      } else {
        notify(`全部测速完成：${sourcePool.length} 个频道、${allUrls.length} 条线路，已按速度排序`, 'success')
      }
    } finally {
      setProbing(false)
      setProbeProgress(null)
      probeCancelRef.current = false
    }
  }, [sourcePool, probe, notify])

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

  // 仅显示可用频道：隐藏所有线路都已确认不可用（含编码不支持）的频道；关闭后显示全部
  const shown = onlyPlayable ? visible : channels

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

  // 节目单：按当前频道名与直播源声明的 EPG 地址查询正在播放 / 接下来节目，每分钟刷新
  useEffect(() => {
    const name = picked?.name
    if (!name) {
      setEpgInfo({})
      return
    }
    const urls = live?.epgUrls ?? []
    if (!urls.length) {
      setEpgInfo({})
      return
    }
    let alive = true
    const load = async (): Promise<void> => {
      try {
        const res = await window.api.epg.now(name, urls)
        if (!alive) return
        setEpgInfo(res.ok ? { current: res.current, next: res.next } : {})
      } catch {
        if (alive) setEpgInfo({})
      }
    }
    void load()
    const timer = window.setInterval(() => void load(), 60_000)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [picked?.name, live?.epgUrls])

  // 打开节目单弹窗时拉取当天完整节目表；每 30 秒刷新一次进度
  useEffect(() => {
    if (!epgModalOpen || !picked) return
    let alive = true
    setEpgDayLoading(true)
    setEpgDay((prev) => ({ ...prev, now: Date.now() }))
    void window.api.epg
      .day(picked.name, live?.epgUrls ?? [])
      .then((res) => {
        if (!alive) return
        setEpgDay({ ok: res.ok, programs: res.programs || [], currentIndex: res.currentIndex ?? -1, now: res.now || Date.now(), ...(res.error ? { error: res.error } : {}) })
        setEpgTick(Date.now())
      })
      .catch((err: Error) => {
        if (alive) setEpgDay({ ok: false, programs: [], currentIndex: -1, now: Date.now(), error: err.message })
      })
      .finally(() => {
        if (alive) setEpgDayLoading(false)
      })
    return () => {
      alive = false
    }
  }, [epgModalOpen, picked?.name, live?.epgUrls])

  useEffect(() => {
    if (!epgModalOpen) return
    const timer = window.setInterval(() => setEpgTick(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [epgModalOpen])

  useEffect(
    () => () => {
      for (const t of epgTimersRef.current.values()) window.clearTimeout(t)
      epgTimersRef.current.clear()
    },
    []
  )

  const epgKeyOf = (p: EpgProgram): string => `${p.start}-${p.title}`

  /** 点击节目：正在播出的回到画面，未开始的设置/取消开播提醒，已结束的给出提示 */
  const onEpgProgramClick = (p: EpgProgram, isCurrent: boolean, isPast: boolean): void => {
    const key = epgKeyOf(p)
    if (isCurrent) {
      setEpgModalOpen(false)
      notify(`正在播放：${p.title}`, 'info')
      return
    }
    if (isPast) {
      notify(`「${p.title}」已结束`, 'info')
      return
    }
    const existing = epgTimersRef.current.get(key)
    if (existing) {
      window.clearTimeout(existing)
      epgTimersRef.current.delete(key)
      setEpgReminders((prev) => {
        const next = { ...prev }
        delete next[key]
        return next
      })
      notify(`已取消提醒：${p.title}`, 'info')
      return
    }
    const delay = Math.max(0, p.start - Date.now())
    const timer = window.setTimeout(() => {
      epgTimersRef.current.delete(key)
      setEpgReminders((prev) => {
        const next = { ...prev }
        delete next[key]
        return next
      })
      notify(`节目开始：${p.title}${picked?.name ? `（${picked.name}）` : ''}`, 'success')
    }, delay)
    epgTimersRef.current.set(key, timer)
    setEpgReminders((prev) => ({ ...prev, [key]: true }))
    notify(`已设置提醒：${formatEpgTime(p.start)} 开播「${p.title}」`, 'success')
  }

  const formatEpgTime = (ts: number): string => {
    const d = new Date(ts)
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  }

  const pickedIndex = picked
    ? Math.max(0, shown.findIndex((c) => c.name === picked.name && c.group === picked.group))
    : -1

  const cycleLine = (): void => {
    if (!picked) return
    const ranked = rankedLines(picked, health, deadLinesRef.current)
    // 自动跳过不可用 / 编码不支持的线路（还有可用线路时）
    const usable = ranked.filter((i) => {
      const h = health[picked.urls[i]?.url]
      return !deadLinesRef.current.has(picked.urls[i]?.url) && !lineUnsupported(h) && (!h || h.ok)
    })
    const pool = usable.length ? usable : ranked
    const pos = pool.indexOf(lineIndex)
    const next = pool.length ? pool[(pos + 1) % pool.length] : 0
    setLineIndex(next)
  }

  const runSpeedTest = async (): Promise<void> => {
    setSortBySpeed(true)
    await recheck()
  }

  const toggleFullscreen = (): void => {
    const art = artRef.current
    const inNative = Boolean(document.fullscreenElement)
    if (inNative) {
      void document.exitFullscreen?.().catch(() => undefined)
      return
    }
    const playerEl = art?.template?.$player as HTMLElement | undefined
    const target = playerEl ?? document.documentElement
    void (target.requestFullscreen?.() ?? Promise.resolve()).catch(() => undefined)
  }

  return (
    <div className="page live-tv-page">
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
        <div className={`ltv-shell ltv-side-stage-${sideStage}`}>
          <aside className="ltv-side">
            <div className="ltv-groups">
              <button
                type="button"
                className={`ltv-group${!kw && group === 'all' ? ' active' : ''}`}
                onClick={() => {
                  setKw('')
                  setGroup('all')
                }}
              >
                全部频道
              </button>
              {categoryGroups.map((g) => (
                <button
                  type="button"
                  key={g.name}
                  className={`ltv-group${!kw && g.name === group ? ' active' : ''}`}
                  onClick={() => {
                    setKw('')
                    setGroup(g.name)
                  }}
                >
                  {g.label}
                </button>
              ))}
            </div>
            <div className="ltv-channels">
              {shown.map((c) => {
                const h = healthOf(
                  c.urls.map((u) => u.url),
                  health
                )
                const dead = h.ok === 0 && h.unknown === 0
                const ms = bestLatency(c, health)
                // 最优线路（可用线路里最快/最高清）用于展示分辨率与编码
                const bestUrl = ms !== undefined ? c.urls.find((u) => health[u.url]?.ok && health[u.url]?.ms === ms)?.url : undefined
                const bestTech = bestUrl ? lineTechText(health[bestUrl]) : ''
                const titleParts: string[] = []
                if (h.ok) titleParts.push(`${h.ok} 条线路已确认可用`)
                if (ms !== undefined) titleParts.push(`最快 ${ms}ms`)
                if (bestTech) titleParts.push(bestTech)
                if (dead) {
                  const failed = c.urls.map((u) => health[u.url]).find((x) => x && lineUnsupported(x))
                  titleParts.push(failed ? `${lineTechText(failed)} 浏览器不支持` : '线路均不可用')
                }
                const isFav = favChannels.includes(c.name)
                return (
                  <div
                    role="button"
                    tabIndex={0}
                    key={`${c.group}::${c.name}`}
                    className={`ltv-channel${picked?.name === c.name ? ' active' : ''}${dead ? ' is-dead' : ''}${isFav ? ' is-fav' : ''}`}
                    title={titleParts.length ? titleParts.join(' · ') : undefined}
                    onClick={() => void play(c)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        void play(c)
                      }
                    }}
                  >
                    <span className="ltv-channel-main">
                      <span className="ltv-channel-name truncate">{c.name}</span>
                      <span className="ltv-channel-meta truncate">{bestTech || (dead ? '线路不可用' : '')}</span>
                    </span>
                    <span className="ltv-channel-ms">
                      {dead ? '不可用' : ms !== undefined ? `${ms}ms` : c.urls.length > 1 ? `${c.urls.length} 线` : ''}
                    </span>
                    <button
                      type="button"
                      className={`ltv-channel-star${isFav ? ' is-on' : ''}`}
                      title={isFav ? '取消收藏频道' : '收藏频道（置顶显示）'}
                      aria-label={isFav ? '取消收藏频道' : '收藏频道'}
                      onClick={(e) => {
                        e.stopPropagation()
                        toggleFavChannel(c.name)
                      }}
                    >
                      <Icon name="star" size={13} />
                    </button>
                  </div>
                )
              })}
              {!shown.length ? (
                <div className="ltv-empty">
                  {kw ? '没有匹配的频道。' : hidden.length ? '这个分组下没有可用频道' : '这个分组下没有频道'}
                </div>
              ) : null}
            </div>
          </aside>
          <button
            type="button"
            className="ltv-side-toggle"
            onClick={() => setSideStage((v) => ((v + 1) % 3) as 0 | 1 | 2)}
            title={sideStage === 0 ? '隐藏分类栏' : sideStage === 1 ? '隐藏频道列表' : '展开频道列表'}
          >
            {sideStage === 2 ? '›' : '‹'}
          </button>

          <div className="ltv-main">
            <div className="ltv-stage-wrap" ref={stageWrapRef}>
              {picked ? (
                <>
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
                </>
              ) : (
                <div className="ltv-placeholder">
                  <Icon name="live" size={34} />
                  <div>选择左侧频道开始播放</div>
                </div>
              )}

              <div className="ltv-topbar">
                <div className="live-group-filter ltv-filter" ref={groupFilterRef}>
                  <button
                    type="button"
                    className={`ltv-filter-btn${groupFilterOpen ? ' is-on' : ''}`}
                    disabled={!rawGroups.length}
                    onClick={() => setGroupFilterOpen((v) => !v)}
                    title="按直播源分组筛选频道（魔盒直播 / 神马直播 等）"
                    aria-haspopup="menu"
                    aria-expanded={groupFilterOpen}
                  >
                    <span className="ltv-filter-tag">源</span>
                    <span className="ltv-filter-name">
                      {resolvedGroupFilter === 'all' ? '全部频道' : cleanGroupLabel(resolvedGroupFilter)}
                    </span>
                    <span className="ltv-filter-caret">▾</span>
                  </button>
                  {groupFilterOpen ? (
                    <div className="ltv-filter-menu" role="menu">
                      <button
                        type="button"
                        role="menuitemradio"
                        aria-checked={resolvedGroupFilter === 'all'}
                        className={`ltv-filter-item${resolvedGroupFilter === 'all' ? ' active' : ''}`}
                        onClick={() => chooseGroupFilter('all')}
                      >
                        <span className="ltv-filter-item-name truncate">全部频道</span>
                        <span className="ltv-filter-item-count">{rawGroupTotal}</span>
                      </button>
                      {rawGroupOptions.map((g) => (
                        <button
                          type="button"
                          role="menuitemradio"
                          aria-checked={resolvedGroupFilter === g.name}
                          key={g.name}
                          className={`ltv-filter-item${resolvedGroupFilter === g.name ? ' active' : ''}`}
                          onClick={() => chooseGroupFilter(g.name)}
                          title={g.name}
                        >
                          <span className="ltv-filter-item-name truncate">{cleanGroupLabel(g.name)}</span>
                          <span className="ltv-filter-item-count">{g.count}</span>
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>
                <div className="ltv-topbar-right">
                  <div className={`ltv-search${kw ? ' has-value' : ''}`}>
                    <Icon name="search" size={14} />
                    <input
                      type="text"
                      className="ltv-search-input"
                      placeholder="搜索频道…"
                      value={kw}
                      onChange={(e) => setKw(e.target.value)}
                      aria-label="搜索直播频道"
                    />
                    {kw ? (
                      <button
                        type="button"
                        className="ltv-search-clear"
                        onClick={() => setKw('')}
                        title="清空搜索"
                        aria-label="清空搜索"
                      >
                        <Icon name="close" size={12} />
                      </button>
                    ) : null}
                  </div>
                  <button
                    type="button"
                    className={`ltv-option-btn${onlyPlayable ? ' is-on' : ''}`}
                    onClick={() => setOnlyPlayable((v) => !v)}
                    title={onlyPlayable ? '当前只显示有可用线路的频道，点击显示全部频道' : '当前显示全部频道，点击仅显示有可用线路的频道'}
                  >
                    <span className="ltv-option-dot" />
                    仅显示可用
                  </button>
                </div>
              </div>

              {probeProgress ? (
                <div className="ltv-progress" role="status">
                  <div className="ltv-progress-head">
                    <span className="spin" />
                    <span>正在测速 {probeProgress.done}/{probeProgress.total} 条线路</span>
                    <button type="button" className="ltv-progress-cancel" onClick={cancelProbe}>
                      取消
                    </button>
                  </div>
                  <div className="ltv-progress-bar">
                    <i style={{ width: `${Math.round((probeProgress.done / Math.max(1, probeProgress.total)) * 100)}%` }} />
                  </div>
                </div>
              ) : null}

              {picked ? (
                <div className="ltv-info">
                  <div className="ltv-info-badge">{pickedIndex + 1}</div>
                  <div className="ltv-info-main">
                    <div className="ltv-info-row">
                      <span className="ltv-info-num-text">{pickedIndex + 1}</span>
                      <span className="ltv-info-name truncate" title={picked.name}>
                        {picked.name}
                      </span>
                      <span className="ltv-tag ltv-tag-group" title={picked.group}>
                        {cleanGroupLabel(picked.group)}
                      </span>
                      {picked.urls.length > 1 ? (
                        <div className="ltv-line-picker" ref={lineMenuRef}>
                          <button
                            type="button"
                            className={`ltv-tag ltv-tag-btn${lineMenuOpen ? ' is-open' : ''}`}
                            onClick={() => setLineMenuOpen((v) => !v)}
                            title="查看线路测速结果并切换线路"
                          >
                            线路 {lineIndex + 1}/{picked.urls.length} ▾
                          </button>
                          {lineMenuOpen ? (
                            <div className="ltv-line-menu" role="menu">
                              {picked.urls.map((u, i) => {
                                const lh = health[u.url]
                                const bad = lineUnsupported(lh) || (lh && !lh.ok) || deadLinesRef.current.has(u.url)
                                return (
                                  <button
                                    type="button"
                                    role="menuitemradio"
                                    aria-checked={i === lineIndex}
                                    key={`${u.url}-${i}`}
                                    className={`ltv-line-item${i === lineIndex ? ' active' : ''}${bad ? ' is-dead' : ''}`}
                                    onClick={() => {
                                      setLineIndex(i)
                                      setLineMenuOpen(false)
                                    }}
                                    title={u.url}
                                  >
                                    <span className="ltv-line-index">{i + 1}</span>
                                    <span className="ltv-line-info">
                                      <span className="ltv-line-tech truncate">
                                        {lineTechText(lh) || (lh ? '' : '未测速')}
                                        {lh?.ok && !lineUnsupported(lh) ? ` · ${lh.ms}ms` : ''}
                                      </span>
                                      <span className="ltv-line-state truncate">
                                        {lineUnsupported(lh)
                                          ? `${lineTechText(lh)} · 浏览器不支持`
                                          : lh?.ok
                                            ? '可用'
                                            : lh
                                              ? lh.error || '不可用'
                                              : '未测速'}
                                      </span>
                                    </span>
                                  </button>
                                )
                              })}
                            </div>
                          ) : null}
                        </div>
                      ) : null}
                      <button
                        type="button"
                        className="ltv-tag ltv-tag-epg"
                        onClick={() => setEpgModalOpen(true)}
                      >
                        节目单
                      </button>
                    </div>
                    {rawUrl && health[rawUrl] ? (
                      <div className="ltv-line-meta truncate" title={rawUrl}>
                        {lineDetailText(health[rawUrl])}
                      </div>
                    ) : null}
                    <div className="ltv-info-show" title={epgInfo.current?.desc || undefined}>
                      {epgInfo.current
                        ? `正在播放：${epgInfo.current.title}（${formatEpgTime(epgInfo.current.start)}-${formatEpgTime(epgInfo.current.end)}）`
                        : '正在播放：暂无节目信息'}
                    </div>
                    <div className="ltv-info-next">
                      {epgInfo.next
                        ? `接下来：${formatEpgTime(epgInfo.next.start)} ${epgInfo.next.title}`
                        : '接下来：暂无节目单'}
                    </div>
                  </div>
                </div>
              ) : null}

              <div className="ltv-controls">
                <button type="button" className="ltv-ctrl" onClick={() => stepChannel(-1)}>
                  ‹ 上一台
                </button>
                <button type="button" className="ltv-ctrl" disabled={probing} onClick={() => void runSpeedTest()}>
                  {probing ? '测速中…' : '测速'}
                </button>
                <span className="grow" />
                <button type="button" className="ltv-ctrl" onClick={() => stepChannel(1)}>
                  下一台 ›
                </button>
                <button type="button" className="ltv-ctrl" onClick={toggleFullscreen}>
                  全屏
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {epgModalOpen ? (
        <div className="modal-backdrop" onClick={() => setEpgModalOpen(false)}>
          <div className="modal-card epg-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <div className="modal-title">
                节目单 · {picked?.name || ''}
                <span className="epg-modal-date">
                  {new Date(epgTick).toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'short' })}
                </span>
              </div>
              <button type="button" className="btn btn-sm" onClick={() => setEpgModalOpen(false)}>
                <Icon name="close" size={14} />
              </button>
            </div>
            {epgDayLoading ? (
              <div className="epg-empty">
                <span className="spin" /> 正在加载节目单…
              </div>
            ) : !epgDay.ok || !epgDay.programs.length ? (
              <div className="epg-empty">{epgDay.error || '该频道今天暂无节目单'}</div>
            ) : (
              <div className="epg-list">
                {epgDay.programs.map((p, i) => {
                  const now = Math.max(epgTick, 0)
                  const isCurrent = p.start <= now && p.end > now
                  const isPast = p.end <= now
                  const key = epgKeyOf(p)
                  const reminded = Boolean(epgReminders[key])
                  const progress = isCurrent ? Math.min(100, Math.max(0, ((now - p.start) / Math.max(1, p.end - p.start)) * 100)) : 0
                  return (
                    <button
                      type="button"
                      key={`${p.start}-${p.title}-${i}`}
                      className={`epg-item${isCurrent ? ' is-current' : ''}${isPast ? ' is-past' : ''}`}
                      onClick={() => onEpgProgramClick(p, isCurrent, isPast)}
                      title={p.desc || p.title}
                    >
                      <span className="epg-time">
                        {formatEpgTime(p.start)}
                        <span className="epg-time-end">{formatEpgTime(p.end)}</span>
                      </span>
                      <span className="epg-main">
                        <span className="epg-title truncate">{p.title}</span>
                        {isCurrent ? (
                          <span className="epg-progress">
                            <span className="epg-progress-bar">
                              <i style={{ width: `${progress}%` }} />
                            </span>
                            <span className="epg-progress-text">正在播放 · 已播 {Math.round(progress)}%</span>
                          </span>
                        ) : p.desc ? (
                          <span className="epg-desc truncate">{p.desc}</span>
                        ) : null}
                      </span>
                      <span className="epg-action">
                        {isCurrent ? '播放中' : isPast ? '已结束' : reminded ? '取消提醒' : '提醒我'}
                      </span>
                    </button>
                  )
                })}
              </div>
            )}
          </div>
        </div>
      ) : null}
    </div>
  )
}
