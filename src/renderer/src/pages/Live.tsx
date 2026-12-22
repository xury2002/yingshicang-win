import type { LiveChannelEntry, LiveHealth, LiveNearbyChannel, LiveNearbyProvider } from '@shared/types'
import { PROVINCE_PINYIN } from '@shared/liveProvinces'
import { isHttpUrl, isRoomUrl, roomPlatform } from '@shared/liveUrl'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { NavLink } from 'react-router-dom'
import { EmptyState } from '@/components/EmptyState'
import { Icon } from '@/components/icons'
import { useApp } from '@/store/useApp'
import { createArt } from '@/utils/artplayer'
import { useScrollMemory } from '@/utils/useScrollMemory'

/** 会话内跨路由往返保留直播分组、搜索词与不可用频道开关 */
const savedLiveUi = {
  group: '',
  kw: '',
  showDead: false
}

type HealthMap = Record<string, LiveHealth>

const PROVIDER_LABEL: Record<LiveNearbyProvider, string> = {
  telecom: '电信',
  unicom: '联通',
  mobile: '移动'
}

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
  const sources = useApp((s) => s.sources)
  const notify = useApp((s) => s.notify)

  const [group, setGroup] = useState<string>(() => savedLiveUi.group)
  const [kw, setKw] = useState(() => savedLiveUi.kw)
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

  // 周边运营商直播：自动按 IP 定位省份，从内置分省清单拉取电信 / 联通 / 移动直播
  const [nearbyProvider, setNearbyProvider] = useState<LiveNearbyProvider>('telecom')
  const [nearbyProvinceKey, setNearbyProvinceKey] = useState('auto')
  const [nearbyLocation, setNearbyLocation] = useState('')
  const [nearbyProvince, setNearbyProvince] = useState('')
  const [nearbySourceLabel, setNearbySourceLabel] = useState('')
  const [nearbyDetectedProvider, setNearbyDetectedProvider] = useState<LiveNearbyProvider | null>(null)
  const [nearbyChannels, setNearbyChannels] = useState<LiveNearbyChannel[]>([])
  const [nearbyScanned, setNearbyScanned] = useState(0)
  const [nearbyLoading, setNearbyLoading] = useState(false)
  const [nearbySources, setNearbySources] = useState<string[]>(() => {
    try {
      return JSON.parse(localStorage.getItem('ysc.liveNearbySources') || '[]') as string[]
    } catch {
      return []
    }
  })
  const [sourceDraft, setSourceDraft] = useState('')

  useEffect(() => {
    localStorage.setItem('ysc.liveNearbySources', JSON.stringify(nearbySources))
  }, [nearbySources])

  /** 已经交给主进程探过的地址，避免每次切分组都重探一遍 */
  const warmedRef = useRef<Set<string>>(new Set())

  const stageWrapRef = useRef<HTMLDivElement | null>(null)
  const stageRef = useRef<HTMLDivElement | null>(null)
  const artRef = useRef<ReturnType<typeof createArt> | null>(null)

  const liveSourceCount = sources.reduce((sum, s) => sum + s.liveCount, 0)

  useEffect(() => {
    void loadLive()
  }, [loadLive])

  const rawGroups = live?.groups ?? []

  useEffect(() => {
    savedLiveUi.group = group
    savedLiveUi.kw = kw
    savedLiveUi.showDead = showDead
  }, [group, kw, showDead])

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
   * 聚合所有来源（订阅里的直播 + 周边运营商按省份拉取的源）并归类。
   * 同名频道合并成多线路卡片，方便逐条测速、挑最快的一条播放。
   */
  const mergedPool = useMemo(() => {
    const map = new Map<string, LiveChannelEntry>()
    const add = (name: string, groupName: string, url: string, source: string): void => {
      const key = name.trim()
      if (!key || !url) return
      const existing = map.get(key)
      if (existing) {
        if (!existing.urls.some((u) => u.url === url)) existing.urls.push({ url, source })
      } else {
        map.set(key, { name: key, group: groupName, urls: [{ url, source }] })
      }
    }
    for (const g of rawGroups) {
      for (const c of g.channels) {
        for (const u of c.urls) add(c.name, c.group, u.url, u.source)
      }
    }
    for (const nc of nearbyChannels) {
      add(nc.name, nc.group || '周边运营商', nc.url, nc.source)
    }
    return [...map.values()]
  }, [rawGroups, nearbyChannels])

  /** 央视 / 地方卫视 / 其他频道三类，聚合各地同名频道 */
  const categoryGroups = useMemo(() => {
    const buckets: Record<Exclude<LiveCategory, 'all'>, LiveChannelEntry[]> = {
      cctv: [],
      satellite: [],
      other: []
    }
    for (const c of mergedPool) buckets[categoryOf(c.name, c.group)].push(c)
    return [
      { name: 'cctv', label: '央视', channels: buckets.cctv },
      { name: 'satellite', label: '地方卫视', channels: buckets.satellite },
      { name: 'other', label: '其他频道', channels: buckets.other }
    ]
  }, [mergedPool])

  // 默认落在「央视」；保留会话内选中的分类
  useEffect(() => {
    if (categoryGroups.some((g) => g.name === group)) return
    setGroup('cctv')
  }, [categoryGroups, group])

  const channels = useMemo(() => {
    const word = kw.trim().toLowerCase()
    const base = word
      ? mergedPool.filter((c) => c.name.toLowerCase().includes(word))
      : group === 'all'
        ? mergedPool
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
  }, [mergedPool, categoryGroups, group, kw, health])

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

  // 播放器事件处理里要读到「最新一次选择」，而播放器实例只在 url 变化时重建，
  // 用 ref 兜住，免得同一条地址被两条线路共用时拿到过期的 lineIndex / health。
  const latestRef = useRef({ picked, lineIndex, health })
  useEffect(() => {
    latestRef.current = { picked, lineIndex, health }
  }, [picked, lineIndex, health])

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

  // 换频道/换线路时重建播放器实例 —— Artplayer 的 url 不支持热切换 hls 流
  useEffect(() => {
    if (picking || resolving || resolveError) return
    const el = stageRef.current
    if (!el || !url) return
    el.innerHTML = ''
    const art = createArt(el, {
      url,
      referer: resolved?.referer || undefined,
      accent: settings?.accent,
      live: true
    })
    artRef.current = art

    // 10 秒还没真正开始播放就自动换下一条最快的源
    let watchdog: ReturnType<typeof setTimeout> | null = null
    const clearWatchdog = (): void => {
      if (watchdog) {
        clearTimeout(watchdog)
        watchdog = null
      }
    }
    const onPlaying = (): void => clearWatchdog()
    art.on('video:canplay', onPlaying)
    art.on('video:playing', onPlaying)
    art.on('video:error', () => {
      clearWatchdog()
      const { picked: cur, lineIndex: idx, health: table } = latestRef.current
      if (cur && switchToNextFastest(cur, idx, table, '线路连接失败')) return
      art.notice.show = '这个频道拉流失败，换一条线路试试'
    })
    watchdog = setTimeout(() => {
      const { picked: cur, lineIndex: idx, health: table } = latestRef.current
      if (cur && switchToNextFastest(cur, idx, table, `${CONNECT_TIMEOUT} 秒未连通`)) return
      art.notice.show = `${CONNECT_TIMEOUT} 秒未连通，可换个频道或先做连接测速`
    }, CONNECT_TIMEOUT * 1000)

    return () => {
      clearWatchdog()
      artRef.current = null
      art.destroy(false)
    }
  }, [url, resolved?.referer, settings?.accent, notify, picking, resolving, resolveError, switchToNextFastest])

  /** 点频道：按实测速度挑最快的线路，没测过就先当场测速 */
  const play = useCallback(
    async (channel: LiveChannelEntry): Promise<void> => {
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

  const runNearby = useCallback(
    async (
      provider: LiveNearbyProvider = nearbyProvider,
      provinceKey: string = nearbyProvinceKey
    ): Promise<void> => {
      setNearbyLoading(true)
      try {
        const res = await window.api.live.nearby(provider, provinceKey, nearbySources)
        setNearbyLocation(res.location)
        setNearbyProvince(res.province)
        setNearbySourceLabel(res.sourceLabel)
        setNearbyDetectedProvider(res.detectedProvider)
        setNearbyChannels(res.channels)
        setNearbyScanned(res.scannedSources)
        if (res.error) notify(res.error, 'warn')
      } catch (err) {
        notify(`周边直播搜索失败：${(err as Error).message}`, 'danger')
      } finally {
        setNearbyLoading(false)
      }
    },
    [nearbyProvider, nearbyProvinceKey, nearbySources, notify]
  )

  const addNearbySource = useCallback((): void => {
    const value = sourceDraft.trim()
    if (!/^https?:\/\//i.test(value)) {
      notify('请填写以 http:// 或 https:// 开头的 m3u / txt 地址', 'warn')
      return
    }
    if (nearbySources.includes(value)) {
      notify('这个源已经添加过了', 'warn')
      return
    }
    setNearbySources((prev) => [...prev, value])
    setSourceDraft('')
  }, [nearbySources, sourceDraft, notify])

  // 把播放器拉回视野。频道多的时候（「地方频道」一个分组就有 247 个），
  // 点列表靠下的频道时播放器早就滚出屏幕了，不拉回来就只看得到声音。
  // block:'nearest' 在播放器本来就在视野里时不做任何滚动，所以不用自己算可见性。
  useEffect(() => {
    if (!pickSeq) return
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
    const list = mergedPool.slice(0, 120)
    notify(`正在连接测速 ${list.length} 个频道（${CONNECT_TIMEOUT}s 超时）…`, 'info')
    await warm(list, true)
    notify('连接测速完成，已按速度排序', 'success')
  }, [mergedPool, warm, notify])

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

  if (!liveSourceCount && !live?.total) {
    return (
      <div className="page">
        <div className="page-head">
          <div>
            <div className="page-title">电视直播</div>
            <div className="page-sub">来自已启用订阅中的电视直播频道</div>
          </div>
        </div>
        <EmptyState
          icon={<Icon name="live" size={26} />}
          title="当前配置里没有直播源"
          desc="当前已启用的订阅源暂未包含电视直播频道，可添加带直播列表的配置源后重试。"
          actions={
            <NavLink to="/settings" className="btn btn-primary">
              管理配置源
            </NavLink>
          }
        />
      </div>
    )
  }

  const failed = live?.sources.filter((s) => s.error) ?? []
  const channelCount = mergedPool.length

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <div className="page-title">电视直播</div>
          <div className="page-sub">
            {liveLoading
              ? '正在拉取频道列表…'
              : `央视 ${categoryGroups[0].channels.length} · 地方卫视 ${categoryGroups[1].channels.length} · 共 ${channelCount} 个频道（各地源已聚合，按测速排序）`}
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

      <section className="panel nearby-panel">
        <div className="nearby-head">
          <div>
            <div className="nearby-title">周边运营商直播</div>
            <div className="text-3 fs-12">
              {nearbyLocation ? `当前定位：${nearbyLocation}` : '尚未检测定位'} · 自动定位省份后优先拉取 CHINA-IPTV 分省单播清单
            </div>
            {nearbySourceLabel ? (
              <div className="text-3 fs-12">
                当前结果：{nearbySourceLabel}
                {nearbyDetectedProvider ? ` · 本机网络识别为${PROVIDER_LABEL[nearbyDetectedProvider]}` : ''}
              </div>
            ) : null}
          </div>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={nearbyLoading}
            onClick={() => void runNearby()}
          >
            {nearbyLoading ? <span className="spin" /> : <Icon name="search" size={13} />}
            {nearbyLoading ? '搜索中…' : '搜索周边'}
          </button>
        </div>

        <div className="nearby-source-row">
          <label className="fs-12 text-3 nowrap">省份</label>
          <select
            className="input"
            value={nearbyProvinceKey}
            onChange={(e) => {
              const next = e.target.value
              setNearbyProvinceKey(next)
              void runNearby(nearbyProvider, next)
            }}
          >
            <option value="auto">自动定位（推荐）</option>
            <option value="public">全国公开清单</option>
            {Object.entries(PROVINCE_PINYIN).map(([name, key]) => (
              <option key={key} value={key}>
                {name}
              </option>
            ))}
          </select>
          <span className="text-3 fs-12">
            {nearbyProvince ? `已定位：${nearbyProvince}` : '自动模式按当前 IP 定位省份'}
          </span>
        </div>

        <div className="chips nearby-providers">
          {(['telecom', 'unicom', 'mobile'] as LiveNearbyProvider[]).map((p) => (
            <button
              key={p}
              type="button"
              className={`chip ${nearbyProvider === p ? 'active' : ''}`}
              onClick={() => {
                setNearbyProvider(p)
                void runNearby(p)
              }}
            >
              {PROVIDER_LABEL[p]}
            </button>
          ))}
          <span className="text-3 fs-12" style={{ alignSelf: 'center' }}>
            {nearbyScanned ? `已扫描 ${nearbyScanned} 个清单 · ${nearbyChannels.length} 条结果` : ''}
          </span>
        </div>

        <div className="nearby-source-row">
          <input
            className="input grow"
            placeholder="补充本地运营商清单地址（m3u / txt），留空则只用内置公开源"
            value={sourceDraft}
            onChange={(e) => setSourceDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') addNearbySource()
            }}
          />
          <button type="button" className="btn btn-sm" onClick={addNearbySource}>
            <Icon name="plus" size={13} /> 添加源
          </button>
        </div>
        {nearbySources.length ? (
          <div className="chips" style={{ marginTop: 6 }}>
            {nearbySources.map((s) => (
              <span key={s} className="chip">
                <span className="truncate" style={{ maxWidth: 320 }} title={s}>
                  {s}
                </span>
                <button
                  type="button"
                  title="移除"
                  onClick={() => setNearbySources((prev) => prev.filter((x) => x !== s))}
                >
                  <Icon name="close" size={11} />
                </button>
              </span>
            ))}
          </div>
        ) : null}

        {nearbyChannels.length ? (
          <div className="nearby-list">
            {nearbyChannels.map((c) => (
              <button
                key={`${c.source}-${c.url}`}
                type="button"
                className="nearby-row"
                title={c.url}
                onClick={() =>
                  void play({
                    name: c.name,
                    group: c.group,
                    urls: [{ url: c.url, source: c.source }]
                  })
                }
              >
                <span className="nearby-row-name truncate">{c.name}</span>
                <span className="nearby-row-group truncate">{c.group}</span>
                <span className="nearby-row-go">播放</span>
              </button>
            ))}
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
                <span className="live-group-count">{mergedPool.length}</span>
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
                {resolveError ? (
                  <div className="live-stage live-stage-msg">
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
                  <div className="live-stage live-stage-msg">
                    <span className="spin" />
                    <div className="live-stage-msg-desc">
                      正在向{roomPlatform(rawUrl) ?? '平台'}换播放地址…
                    </div>
                  </div>
                ) : picking ? (
                  <div className="live-stage live-stage-msg">
                    <span className="spin" />
                    <div className="live-stage-msg-desc">正在挑一条能用的线路…</div>
                  </div>
                ) : (
                  <div className="live-stage" ref={stageRef} />
                )}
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
