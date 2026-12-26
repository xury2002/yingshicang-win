import Artplayer from 'artplayer'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom'
import type {
  DanmakuAnimeOption,
  DanmakuItem,
  DanmakuLoadResult,
  DanmakuSettings,
  DanmakuSource,
  ParseResult,
  SubtitleCandidate,
  SubtitleTrack
} from '@shared/types'
import { EmptyState } from '@/components/EmptyState'
import { Poster } from '@/components/Poster'
import { Icon } from '@/components/icons'
import { detailKey, useApp } from '@/store/useApp'
import { createArt, getHlsTimeCuts, getVideoAudioTracks, loadArtDanmaku } from '@/utils/artplayer'
import { formatBytes, formatClock } from '@/utils/format'
import { toFilteredHlsTime, toOriginalHlsTime } from '@/utils/hlsAds'
import {
  buildEpisodeGroups,
  detectHdrRisk,
  extractEpisodeNumber,
  findEpisodeGroupIndex,
  isDirectMedia,
  isLikelyUnsupportedAudioCodec,
  isNetdiskUri,
  matchEpisodeIndex,
  pickPlayableLine
} from '@/utils/media'

const PLAYBACK_TOAST_DURATION = 6000

function originalPlayhead(art: Artplayer | null): number {
  return toOriginalHlsTime(art?.currentTime || 0, getHlsTimeCuts(art))
}

function centerActiveInBox(box: HTMLElement | null, selector: string, resetIfMissing = false): void {
  if (!box) return
  const active = box.querySelector<HTMLElement>(selector)
  if (!active) {
    if (resetIfMissing) box.scrollTop = 0
    return
  }
  const bRect = box.getBoundingClientRect()
  const aRect = active.getBoundingClientRect()
  const top = box.scrollTop + (aRect.top - bRect.top) - (box.clientHeight - aRect.height) / 2
  box.scrollTop = Math.max(0, top)
}

/** 从搜索结果里挑最合适的一条字幕：片名匹配 + 简体中文 + srt/ass + 下载量 */
function pickBestSubtitleCandidate(items: SubtitleCandidate[], title: string): SubtitleCandidate | null {
  const usable = items.filter((s) => !/sup|idx/i.test(s.format || ''))
  if (!usable.length) return null
  const q = title.toLowerCase().replace(/\s+/g, '')
  const score = (s: SubtitleCandidate): number => {
    let n = 0
    const t = `${s.title || ''}`.toLowerCase().replace(/\s+/g, '')
    if (q && t.includes(q)) n += 60
    else if (q && t.length >= 2 && q.includes(t.replace(/[（(].*?[）)]/g, ''))) n += 25
    const lang = `${s.language || ''} ${s.title || ''}`
    if (/简|chs|chinese|中字|中文/.test(lang)) n += 35
    if (/繁|cht/.test(lang)) n += 18
    if (/英|eng|english/i.test(lang) && !/简|繁|中|chs|cht/.test(lang)) n -= 15
    const fmt = `${s.format || ''}`.toLowerCase()
    if (/srt|subrip/.test(fmt)) n += 15
    if (/ass|ssa/.test(fmt)) n += 10
    if (typeof s.downloads === 'number') n += Math.min(15, Math.log10(Math.max(1, s.downloads)) * 5)
    return n
  }
  return [...usable].sort((a, b) => score(b) - score(a))[0] ?? null
}

/** 倍速记忆：用户选择的播放倍速保存在本地，换集/重启后沿用 */
const RATE_KEY = 'ysc-playback-rate-v1'
const RATE_OPTIONS = [0.5, 0.75, 1, 1.25, 1.5, 2]
function loadPlaybackRate(): number {
  try {
    const n = Number(localStorage.getItem(RATE_KEY) || '1')
    return RATE_OPTIONS.includes(n) ? n : 1
  } catch {
    return 1
  }
}
function savePlaybackRate(rate: number): void {
  try {
    localStorage.setItem(RATE_KEY, String(rate))
  } catch {
    /* ignore */
  }
}

/** 片头跳过：按「站点 + 影片」记住片头结束位置（秒），默认 90 秒 */
const INTRO_SKIP_KEY = 'ysc-intro-skip-v1'
const DEFAULT_INTRO_SEC = 90
function loadIntroMap(): Record<string, number> {
  try {
    const obj = JSON.parse(localStorage.getItem(INTRO_SKIP_KEY) || '{}')
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {}
  } catch {
    return {}
  }
}
function loadIntroSkip(siteKey: string, vodId: string): number {
  const v = Number(loadIntroMap()[`${siteKey}:${vodId}`] || 0)
  return Number.isFinite(v) && v > 0 && v <= 600 ? v : 0
}
function saveIntroSkip(siteKey: string, vodId: string, sec: number): void {
  try {
    const map = loadIntroMap()
    map[`${siteKey}:${vodId}`] = sec
    const keys = Object.keys(map)
    if (keys.length > 500) delete map[keys[0]]
    localStorage.setItem(INTRO_SKIP_KEY, JSON.stringify(map))
  } catch {
    /* ignore */
  }
}
/** 字幕样式设置（延迟 / 字号 / 颜色 / 背景 / 加粗），保存在本地，下次播放沿用 */
interface SubtitleStyleSettings {
  delay: number
  fontSize: number
  color: string
  background: number
  bold: boolean
}
const SUB_STYLE_KEY = 'ysc-subtitle-style-v1'
const SUB_COLORS = ['#ffffff', '#ffe066', '#7dd3fc', '#a7f3d0']
const DEFAULT_SUB_STYLE: SubtitleStyleSettings = {
  delay: 0,
  fontSize: 24,
  color: '#ffffff',
  background: 0.55,
  bold: true
}
function loadSubStyle(): SubtitleStyleSettings {
  try {
    const raw = localStorage.getItem(SUB_STYLE_KEY)
    const obj = raw ? (JSON.parse(raw) as Partial<SubtitleStyleSettings>) : {}
    const delay = Number(obj.delay)
    const fontSize = Number(obj.fontSize)
    const background = Number(obj.background)
    return {
      delay: Number.isFinite(delay) ? Math.max(-10, Math.min(10, Math.round(delay * 10) / 10)) : DEFAULT_SUB_STYLE.delay,
      fontSize: Number.isFinite(fontSize) ? Math.max(14, Math.min(48, Math.round(fontSize))) : DEFAULT_SUB_STYLE.fontSize,
      color: typeof obj.color === 'string' && /^#[0-9a-f]{6}$/i.test(obj.color) ? obj.color : DEFAULT_SUB_STYLE.color,
      background: Number.isFinite(background) ? Math.max(0, Math.min(0.9, Math.round(background * 100) / 100)) : DEFAULT_SUB_STYLE.background,
      bold: obj.bold !== false
    }
  } catch {
    return { ...DEFAULT_SUB_STYLE }
  }
}

/** 把字幕样式套用到当前 Artplayer 实例（$subtitle 字幕层 + 延迟） */
function applySubtitleStyleToArt(
  art: ReturnType<typeof createArt> | null,
  style: SubtitleStyleSettings,
  withOffset: boolean
): void {
  if (!art) return
  const tpl = art.template as unknown as { $subtitle?: HTMLElement; $player?: HTMLElement }
  const subEl = tpl.$subtitle
  if (subEl) {
    subEl.style.fontSize = `${style.fontSize}px`
    subEl.style.color = style.color
    subEl.style.fontWeight = style.bold ? '700' : '500'
    subEl.style.background = style.background > 0 ? `rgba(0, 0, 0, ${style.background})` : 'transparent'
    subEl.style.padding = style.background > 0 ? '2px 10px' : '0'
    subEl.style.borderRadius = '6px'
    subEl.style.lineHeight = '1.35'
    subEl.style.textShadow = '0 1px 3px rgba(0, 0, 0, 0.95), 0 0 6px rgba(0, 0, 0, 0.75)'
  }
  try {
    tpl.$player?.style.setProperty('--art-subtitle-font-size', `${style.fontSize}px`)
  } catch {
    /* ignore */
  }
  if (withOffset) {
    try {
      // Artplayer 偏移范围 -10 ~ 10 秒；没有字幕 cue 时 setter 会直接忽略
      art.subtitleOffset = style.delay
    } catch {
      /* ignore */
    }
  }
}

export function Player(): JSX.Element {
  const params = useParams()
  const siteKey = params.siteKey ?? ''
  const vodId = params.vodId ?? ''
  const lineIndex = Number(params.lineIndex ?? 0) || 0
  const epIndex = Number(params.epIndex ?? 0) || 0

  const navigate = useNavigate()
  const location = useLocation()
  const playbackPath = location.pathname
  const sites = useApp((s) => s.sites)
  const details = useApp((s) => s.details)
  const loadDetail = useApp((s) => s.loadDetail)
  const settings = useApp((s) => s.settings)
  const updateSettings = useApp((s) => s.updateSettings)
  const notify = useApp((s) => s.notify)
  const dismiss = useApp((s) => s.dismiss)
  const recordHistory = useApp((s) => s.recordHistory)

  const containerRef = useRef<HTMLDivElement>(null)
  const episodeListRef = useRef<HTMLDivElement>(null)
  const dmAnimeListRef = useRef<HTMLDivElement>(null)
  const dmEpListRef = useRef<HTMLDivElement>(null)
  const artRef = useRef<Artplayer | null>(null)
  /** 同一集播放失败时最多自动切一次线路，避免循环切线 */
  const autoSwitchedEpRef = useRef('')
  const playbackRef = useRef<{
    path: string
    adToastShown: boolean
    danmakuItems: DanmakuItem[]
    pendingDanmakuToast: boolean
  } | null>(null)
  const lockedAnimeRef = useRef<{
    vodKey: string
    animeId: string
    source: DanmakuSource
  } | null>(null)
  const danmakuSettingsRef = useRef<DanmakuSettings>({
    enabled: true,
    apiBase: '',
    opacity: 0.8,
    fontSize: 22,
    area: 50,
    speed: 7,
    antiOverlap: true,
    modes: [0, 1, 2]
  })
  if (settings?.danmaku) danmakuSettingsRef.current = settings.danmaku

  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [hint, setHint] = useState('')
  /** 正在向解析接口或网盘换地址 */
  const [resolving, setResolving] = useState(false)
  /** 这一次是靠哪条路换出的地址，或者为什么没换出来 */
  const [resolveNote, setResolveNote] = useState('')
  const [resolved, setResolved] = useState<ParseResult | null>(null)
  const [codecWarn, setCodecWarn] = useState(false)
  const [usingTranscode, setUsingTranscode] = useState(false)
  const [hasTranscode, setHasTranscode] = useState(false)
  const [liveTranscoding, setLiveTranscoding] = useState(false)
  const [tcStarting, setTcStarting] = useState(false)
  const [compatNotice, setCompatNotice] = useState<{ type: 'audio' | 'hdr'; text: string } | null>(null)
  const compatActionRef = useRef<{
    switchToCompat: () => void
    switchToOriginal: () => void
    transcodeLocal?: () => void
  } | null>(null)
  const [authError, setAuthError] = useState(false)
  const [capacityError, setCapacityError] = useState(false)

  // 弹幕状态与手动匹配弹窗
  const [dmLoading, setDmLoading] = useState(false)
  const [dmInfo, setDmInfo] = useState<{
    count: number
    source: string
    label: string
    animeId?: string
    episodeId?: string
    error?: string
  }>({ count: 0, source: '', label: '' })
  const [dmModalOpen, setDmModalOpen] = useState(false)
  const [dmKeyword, setDmKeyword] = useState('')
  const [dmSearching, setDmSearching] = useState(false)
  const [dmAnimes, setDmAnimes] = useState<DanmakuAnimeOption[]>([])
  const [dmSelectedAnimeId, setDmSelectedAnimeId] = useState('')
  const [dmUrlInput, setDmUrlInput] = useState('')
  const [dmActionBusy, setDmActionBusy] = useState(false)
  const [dmEpReversed, setDmEpReversed] = useState(false)
  const [dmEpGroupIndex, setDmEpGroupIndex] = useState(0)

  // 字幕：自动判断原片是否自带字幕；没有时后台自动搜索匹配，也可手动搜索
  const [subStatus, setSubStatus] = useState<'idle' | 'checking' | 'original' | 'searching' | 'matched' | 'none' | 'error'>('idle')
  const [subLabel, setSubLabel] = useState('')
  const [subModalOpen, setSubModalOpen] = useState(false)
  const [subKeyword, setSubKeyword] = useState('')
  const [subSearching, setSubSearching] = useState(false)
  const [subCandidates, setSubCandidates] = useState<SubtitleCandidate[]>([])
  const [subBusyId, setSubBusyId] = useState('')
  const subCheckedKeyRef = useRef('')
  const subContentRef = useRef<{ content: string; name: string; format: string } | null>(null)
  const subBlobUrlsRef = useRef<string[]>([])
  // 字幕样式设置（延迟 / 字号 / 颜色 / 背景 / 加粗），本地持久化
  const [subStyle, setSubStyle] = useState<SubtitleStyleSettings>(() => loadSubStyle())
  const subStyleRef = useRef(subStyle)

  // 倍速记忆 / 片头跳过 / 播放列表
  const [playbackRate, setPlaybackRate] = useState<number>(() => loadPlaybackRate())
  const [introSkip, setIntroSkip] = useState<number>(() => loadIntroSkip(siteKey, vodId))
  const introSkipRef = useRef(introSkip)
  const [showSkipIntro, setShowSkipIntro] = useState(false)
  const [playlistOpen, setPlaylistOpen] = useState(false)

  // 换影片时重新读取该影片的片头位置
  useEffect(() => {
    const v = loadIntroSkip(siteKey, vodId)
    introSkipRef.current = v
    setIntroSkip(v)
    setShowSkipIntro(false)
  }, [siteKey, vodId])

  const updateSubStyle = useCallback((patch: Partial<SubtitleStyleSettings>): void => {
    setSubStyle((prev) => {
      const next: SubtitleStyleSettings = {
        ...prev,
        ...patch,
        delay: Math.max(-10, Math.min(10, Math.round((patch.delay ?? prev.delay) * 10) / 10)),
        fontSize: Math.max(14, Math.min(48, Math.round(patch.fontSize ?? prev.fontSize))),
        background: Math.max(0, Math.min(0.9, Math.round((patch.background ?? prev.background) * 100) / 100))
      }
      subStyleRef.current = next
      try {
        localStorage.setItem(SUB_STYLE_KEY, JSON.stringify(next))
      } catch {
        /* ignore */
      }
      return next
    })
  }, [])

  // 设置变化时即时套用到当前播放器（字幕层样式 + 延迟）
  useEffect(() => {
    subStyleRef.current = subStyle
    applySubtitleStyleToArt(artRef.current, subStyle, true)
  }, [subStyle])

  /** 切换播放倍速并记住（长按 3× 快进是临时的，不写入记忆） */
  const changeRate = useCallback(
    (rate: number): void => {
      const next = RATE_OPTIONS.includes(rate) ? rate : 1
      const art = artRef.current
      if (art) art.playbackRate = next
      setPlaybackRate(next)
      savePlaybackRate(next)
    },
    []
  )

  const cycleRate = useCallback((): void => {
    const idx = RATE_OPTIONS.indexOf(playbackRate)
    changeRate(RATE_OPTIONS[(idx + 1) % RATE_OPTIONS.length] ?? 1)
  }, [playbackRate, changeRate])

  /** 跳过片头：跳到记住的片头结束位置（首次默认 90 秒），并按影片记住 */
  const skipIntro = useCallback((): void => {
    const art = artRef.current
    if (!art) return
    const target = introSkipRef.current || DEFAULT_INTRO_SEC
    try {
      art.currentTime = target
    } catch {
      /* ignore */
    }
    saveIntroSkip(siteKey, vodId, target)
    introSkipRef.current = target
    setIntroSkip(target)
    setShowSkipIntro(false)
    notify(`已跳过片头（${formatClock(target)}）`, 'success', PLAYBACK_TOAST_DURATION)
  }, [siteKey, vodId, notify])

  // 播放列表弹窗 Esc 关闭
  useEffect(() => {
    if (!playlistOpen) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setPlaylistOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [playlistOpen])
  const [epReversed, setEpReversed] = useState(false)
  const [epGroupIndex, setEpGroupIndex] = useState(0)
  const [sideCollapsed, setSideCollapsed] = useState(false)
  /** 画面右上角可选显示的分辨率 / 码率 */
  const [playStats, setPlayStats] = useState<{
    width: number
    height: number
    mbps: number | null
  } | null>(null)

  const detail = details[detailKey(siteKey, vodId)]
  const site = sites.find((s) => s.key === siteKey)
  const line = detail?.lines[lineIndex]
  const episode = line?.episodes[epIndex]

  // 播放页快捷键：空格 播放/暂停，回车 全屏/退出全屏。
  // Artplayer 内置 Space 热键已禁用，这里作为唯一入口，避免点击播放器后双重触发相互抵消。
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key !== ' ' && e.key !== 'Enter') return
      if (e.repeat || e.ctrlKey || e.metaKey || e.altKey) return
      const target = e.target as HTMLElement | null
      const tag = target?.tagName
      if (
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        tag === 'SELECT' ||
        target?.isContentEditable ||
        document.querySelector('.modal-backdrop')
      ) {
        return
      }
      // 播放器控制栏按钮/链接获得焦点时仍交给空格切播放暂停；
      // 页面其它按钮（选集、外部播放器等）则保留其默认空格行为
      const inPlayer = Boolean(target?.closest('.art-video-player'))
      if (!inPlayer && (tag === 'BUTTON' || tag === 'A')) return
      const art = artRef.current
      if (!art?.video) return
      e.preventDefault()
      if (e.key === ' ') {
        if (art.playing) art.pause()
        else void art.play()
      } else {
        art.fullscreen = !art.fullscreen
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  useEffect(() => {
    if (!settings?.showPlaybackStats) {
      setPlayStats(null)
      return
    }
    const update = (): void => {
      const video = artRef.current?.video as HTMLVideoElement | undefined
      if (!video) return
      const width = video.videoWidth || 0
      const height = video.videoHeight || 0
      const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0
      let mbps: number | null = null
      if (duration && episode?.size) {
        mbps = (episode.size * 8) / duration / 1_000_000
      }
      if (mbps === null && duration && video.currentSrc) {
        const entry = performance
          .getEntriesByType('resource')
          .filter((e) => e.name === video.currentSrc)
          .pop() as PerformanceResourceTiming | undefined
        const bytes = entry?.encodedBodySize || entry?.transferSize || 0
        if (bytes) mbps = (bytes * 8) / duration / 1_000_000
      }
      if (width || mbps !== null) setPlayStats({ width, height, mbps })
    }
    update()
    const timer = window.setInterval(update, 1000)
    return () => window.clearInterval(timer)
  }, [settings?.showPlaybackStats, episode?.size, episode?.url])

  const referer = useMemo(() => {
    const api = site?.api ?? ''
    if (!/^https?:\/\//i.test(api)) return undefined
    try {
      return `${new URL(api).origin}/`
    } catch {
      return undefined
    }
  }, [site?.api])

  /** 把字幕文本通过 blob URL 套用到当前 ArtPlayer 实例（支持 srt / ass / vtt） */
  const applySubtitleContent = useCallback(
    async (content: string, name: string, format?: string): Promise<boolean> => {
      const art = artRef.current
      if (!art) return false
      const type = format === 'ass' ? 'ass' : format === 'vtt' ? 'vtt' : 'srt'
      const blob = new Blob([content], { type: 'text/plain;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      subBlobUrlsRef.current.push(url)
      try {
        const subEl = (art.template as unknown as { $subtitle?: HTMLElement } | undefined)?.$subtitle
        if (subEl) subEl.style.display = ''
        await art.subtitle.switch(url, { name, type, encoding: 'utf-8', escape: false })
        const track = art.subtitle.textTrack
        if (track) track.mode = 'hidden'
        // 应用已保存的字幕样式与延迟（切换字幕后重新套用）
        applySubtitleStyleToArt(art, subStyleRef.current, true)
        return true
      } catch {
        return false
      }
    },
    []
  )

  useEffect(() => {
    let alive = true
    setLoading(true)
    setError('')
    setDmAnimes([])
    setDmSelectedAnimeId('')
    loadDetail(siteKey, vodId)
      .then(() => {
        if (alive) setLoading(false)
      })
      .catch((err: Error) => {
        if (alive) {
          setError(err.message)
          setLoading(false)
        }
      })
    return () => {
      alive = false
    }
  }, [siteKey, vodId, loadDetail])

  // 换集时重建播放器实例：Artplayer 的 url 不支持热切换 hls 流。
  //
  // 很多采集站的线路给的不是直链，而是一个分享页地址（素博的 subyun 线路就是
  // https://play.xluuss.com/play/nelOoxJd 这种）。这种地址直接丢给 Artplayer 只会报错，
  // 所以先让主进程解析一遍：它通常自己读一遍那个页面就能拿到 m3u8，读不出来才问解析接口。
  useEffect(() => {
    if (playbackRef.current?.path !== playbackPath) {
      playbackRef.current = { path: playbackPath, adToastShown: false, danmakuItems: [], pendingDanmakuToast: false }
    }
    const playback = playbackRef.current
    const el = containerRef.current
    if (loading || !el || !episode) return
    el.innerHTML = ''
    setHint('')
    setError('')
    setResolving(false)
    setResolveNote('')
    setResolved(null)
    setCodecWarn(false)
    setUsingTranscode(false)
    setHasTranscode(false)
    setLiveTranscoding(false)
    setTcStarting(false)
    setCompatNotice(null)
    compatActionRef.current = null
    setAuthError(false)
    setCapacityError(false)

    let alive = true
    let art: Artplayer | null = null
    let originalUrl = ''
    let originalSubtitles: SubtitleTrack[] | undefined
    let transcodeUrl: string | undefined
    let manualOriginal = false
    // 本地实时音轨转码：FFmpeg 用 -ss 从 startSeconds 起转，输出 HLS 时间轴从 0 开始
    let liveTcActive = false
    let liveTcBaseSec = 0
    let tcStartingFlag = false
    let tcSessionId: string | undefined
    let lastSaved = 0
    const raw = episode.url
    const epKey = `${siteKey}:${vodId}:${epIndex}`

    const tryAutoSwitchLine = (): boolean => {
      if (!detail || detail.lines.length < 2) return false
      if (autoSwitchedEpRef.current === epKey) return false
      for (let offset = 1; offset < detail.lines.length; offset++) {
        const nextIdx = (lineIndex + offset) % detail.lines.length
        const nextLine = detail.lines[nextIdx]
        if (!nextLine?.episodes.length) continue
        autoSwitchedEpRef.current = epKey
        const matched = matchEpisodeIndex(nextLine.episodes, episode.name, epIndex)
        const curSec = Math.floor(originalPlayhead(artRef.current))
        notify(`当前线路播放失败，已自动切换至「${nextLine.name}」`, 'warn')
        navigate(
          `/play/${encodeURIComponent(siteKey)}/${encodeURIComponent(vodId)}/${nextIdx}/${matched.index}`,
          { replace: true, state: matched.matched && curSec > 1 ? { resumeAt: curSec } : undefined }
        )
        return true
      }
      return false
    }

    // 计算本集起播续播秒数：优先取切线传入的 resumeAt，其次取历史记录中本集的保存进度
    const stateResumeAt = Number((location.state as { resumeAt?: number } | null)?.resumeAt ?? 0)
    let pendingResumeSec = Number.isFinite(stateResumeAt) && stateResumeAt > 1 ? Math.floor(stateResumeAt) : 0
    let explicitResume = pendingResumeSec > 0
    if (!pendingResumeSec) {
      const curEpNum = extractEpisodeNumber(episode.name)
      for (const g of useApp.getState().history) {
        const hit = g.items.find((i) => i.siteKey === siteKey && i.vodId === vodId)
        if (!hit || hit.position <= 5) continue
        const sameEp =
          (hit.lineIndex === lineIndex && hit.epIndex === epIndex) ||
          hit.epName === episode.name ||
          (curEpNum !== null && extractEpisodeNumber(hit.epName) === curEpNum)
        if (sameEp && (!hit.duration || hit.position < hit.duration - 10)) {
          pendingResumeSec = Math.floor(hit.position)
        }
        break
      }
    }
    let resumedOnce = false

    // 当前播放位置换算回原片时间轴秒数（本地转码流需加上起始偏移）
    const currentPosInOriginal = (): number => {
      if (!art) return 0
      if (liveTcActive) return liveTcBaseSec + (art.currentTime || 0)
      return originalPlayhead(art)
    }

    const save = (force = false): void => {
      if (!art) return
      const curPos = Math.floor(currentPosInOriginal())
      // 尚未完成自动续播跳转时，不以 0 秒覆盖历史进度
      if (pendingResumeSec > 0 && !resumedOnce && curPos === 0) return
      const now = Date.now()
      if (!force && now - lastSaved < 5000) return
      lastSaved = now
      void recordHistory({
        siteKey,
        siteName: site?.name ?? siteKey,
        vodId,
        name: detail?.vod_name ?? siteKey,
        pic: detail?.vod_pic,
        lineIndex,
        epIndex,
        epName: episode.name,
        position: curPos,
        duration: Number.isFinite(art.duration)
          ? Math.floor((liveTcActive ? liveTcBaseSec + art.duration : toOriginalHlsTime(art.duration, getHlsTimeCuts(art))))
          : 0
      })
    }

    const mount = (
      url: string,
      subtitles?: SubtitleTrack[],
      isTranscode = false,
      opts?: { localTc?: boolean; localTcBaseSec?: number; skipResume?: boolean }
    ): void => {
      const prevPosInOriginal = currentPosInOriginal()
      if (art) {
        if (resumedOnce || pendingResumeSec <= 0) {
          pendingResumeSec = prevPosInOriginal
          explicitResume = pendingResumeSec > 0
        }
        resumedOnce = false
      }
      const isLocalTc = Boolean(opts?.localTc)
      liveTcActive = isLocalTc
      liveTcBaseSec = isLocalTc ? Math.max(0, opts?.localTcBaseSec ?? 0) : 0
      setLiveTranscoding(isLocalTc)
      if (opts?.skipResume) {
        // 本地实时转码流已由 FFmpeg -ss 定位到原片进度，HLS 时间轴从 0 开始，禁止二次续播跳转
        pendingResumeSec = 0
        explicitResume = false
        resumedOnce = true
      }
      el.innerHTML = ''
      art?.destroy(false)
      setUsingTranscode(isTranscode)
      if (isTranscode) manualOriginal = false
      const fallbackToTranscode = (reason: string): boolean => {
        if (!transcodeUrl || !alive || isTranscode) return false
        setCodecWarn(false)
        setError('')
        setCompatNotice(null)
        setResolveNote(`${reason}，已自动回退至官方转码流`)
        notify(`${reason}，已自动切换至官方转码流`, 'info')
        mount(transcodeUrl, originalSubtitles, true)
        return true
      }
      let hlsFallbackUsed = /^http:\/\/127\.0\.0\.1:/i.test(url)
      const createdArt = createArt(el, {
        url,
        referer,
        accent: settings?.accent,
        disableSpaceHotkey: true,
        filterAds: isLocalTc ? false : settings?.filterAds !== false,
        onHlsAdsFiltered: (count, duration) => {
          if (!alive || playback.adToastShown) return
          playback.adToastShown = true
          const sec = Math.round(duration * 10) / 10
          notify(
            sec > 0 ? `已过滤 ${count} 条广告，过滤时长 ${sec}s` : `已过滤 ${count} 条广告`,
            'success',
            PLAYBACK_TOAST_DURATION
          )
        },
        subtitles,
        danmaku: {
          items: playback.danmakuItems,
          settings: danmakuSettingsRef.current,
          onLoaded: (count) => {
            if (!alive || !playback.pendingDanmakuToast || count === 0) return
            playback.pendingDanmakuToast = false
            notify(`已加载 ${count} 条弹幕`, 'success', PLAYBACK_TOAST_DURATION)
          },
          onSettingsChange: (patch) => {
            const next = { ...danmakuSettingsRef.current, ...patch }
            danmakuSettingsRef.current = next
            void updateSettings({ danmaku: next })
          }
        },
        onVideoNoFrame: () => {
          if (!alive || artRef.current !== art) return
          if (!fallbackToTranscode('原画编码暂不支持内嵌解码')) setCodecWarn(true)
        },
        onHlsNetworkFallback: () => {
          if (hlsFallbackUsed || !alive || !/^https?:/i.test(url)) return false
          hlsFallbackUsed = true
          void window.api.parse
            .proxyHls(url, referer)
            .then((proxyUrl) => {
              if (!alive || artRef.current !== art) return
              setResolveNote('已自动切换稳定通道播放')
              mount(proxyUrl, subtitles, isTranscode)
            })
            .catch(() => undefined)
          return true
        }
      })
      art = createdArt
      artRef.current = createdArt
      applySubtitleStyleToArt(createdArt, subStyleRef.current, false)
      // 倍速记忆：起播时恢复上次选择的倍速；用户在播放器设置里改倍速时自动记住
      {
        const savedRate = loadPlaybackRate()
        if (savedRate !== 1) createdArt.playbackRate = savedRate
        setPlaybackRate(savedRate)
        let rateTimer: number | null = null
        createdArt.on('video:ratechange', () => {
          const r = createdArt.playbackRate
          if (rateTimer !== null) window.clearTimeout(rateTimer)
          rateTimer = window.setTimeout(() => {
            rateTimer = null
            if (!alive || artRef.current !== createdArt) return
            if (r === 3) return // 长按快进的临时 3× 不写入记忆
            if (RATE_OPTIONS.includes(r)) {
              setPlaybackRate(r)
              savePlaybackRate(r)
            }
          }, 700)
        })
      }
      // 片头跳过：播放进度在片头范围内时显示「跳过片头」按钮
      createdArt.on('video:timeupdate', () => {
        if (!alive || artRef.current !== createdArt) return
        const t = createdArt.currentTime || 0
        const dur = Number.isFinite(createdArt.duration) ? createdArt.duration : 0
        if (dur > 0 && dur < 180) {
          setShowSkipIntro(false)
          return
        }
        const target = introSkipRef.current || DEFAULT_INTRO_SEC
        setShowSkipIntro(t >= 1 && t < target - 2)
      })
      // 同一集切换原画 / 兼容线路后，重新套用已匹配的在线字幕
      if (subContentRef.current && !(subtitles && subtitles.length > 0)) {
        const savedSub = subContentRef.current
        void applySubtitleContent(savedSub.content, savedSub.name, savedSub.format)
      }

      // 兼容性检测：音轨无法被 Chromium 解码时，视频仍能正常出画但完全无声。
      // 播放 2.5 秒后检查实际解码字节，连续复查仍为 0 才判定失败，避免起播缓冲误判。
      let audioTimer: number | null = null
      let audioChecks = 0
      let audioTrackFixed = false
      let audioDone = false
      const clearAudioTimer = (): void => {
        if (audioTimer !== null) {
          window.clearTimeout(audioTimer)
          audioTimer = null
        }
      }
      const handleAudioIssue = (): void => {
        if (!alive || artRef.current !== art) return
        const guard = useApp.getState().settings?.compatGuard ?? 'auto'
        if (guard === 'off') return
        if (isLocalTc) {
          setCompatNotice({ type: 'audio', text: '音轨转码流仍未检测到声音，建议改用外部播放器播放。' })
          notify('音轨转码后仍未检测到声音，请使用外部播放器', 'warn')
          return
        }
        setCompatNotice({
          type: 'audio',
          text: isTranscode
            ? '兼容线路仍未检测到声音，建议改用外部播放器播放。'
            : '检测到当前音轨无法被内置播放器解码，可能出现画面正常但没有声音的情况。'
        })
        if (guard === 'auto' && !isTranscode && !manualOriginal) {
          if (transcodeUrl) {
            fallbackToTranscode('检测到音轨无法内嵌解码')
            return
          }
          if (!tcStartingFlag) {
            void startLiveTranscode('检测到音轨无法内嵌解码')
            return
          }
        }
        notify(
          isTranscode
            ? '兼容线路仍未检测到声音，请使用外部播放器'
            : transcodeUrl
              ? '检测到音轨无法内嵌解码，可切换兼容线路或使用外部播放器'
              : '检测到音轨无法内嵌解码，可点击「本地音轨转码」保留原画画质，或使用外部播放器',
          'warn'
        )
      }
      const checkAudio = (): void => {
        audioTimer = null
        if (!alive || artRef.current !== art || !art || audioDone) return
        const guard = useApp.getState().settings?.compatGuard ?? 'auto'
        if (guard === 'off') {
          audioDone = true
          return
        }
        const video = art.video as (HTMLVideoElement & { webkitAudioDecodedByteCount?: number }) | undefined
        if (!video || video.paused || video.videoWidth <= 0) return
        if (video.readyState < 2 || video.currentTime < 0.4) {
          if (audioChecks < 1) {
            audioChecks++
            audioTimer = window.setTimeout(checkAudio, 1500)
          }
          return
        }
        const tracks = getVideoAudioTracks(video)
        if (tracks.length > 0 && !tracks.some((t) => t.enabled)) {
          if (!audioTrackFixed) {
            audioTrackFixed = true
            tracks[0].enabled = true
            audioTimer = window.setTimeout(checkAudio, 1200)
            return
          }
        }
        const decoded = video.webkitAudioDecodedByteCount
        if (decoded === undefined) {
          audioDone = true
          return
        }
        if (decoded > 0) {
          audioDone = true
          return
        }
        if (audioChecks < 2) {
          audioChecks++
          audioTimer = window.setTimeout(checkAudio, 1500)
          return
        }
        audioDone = true
        handleAudioIssue()
      }
      const scheduleAudioCheck = (): void => {
        if (audioDone) return
        clearAudioTimer()
        audioTimer = window.setTimeout(checkAudio, 2500)
      }
      art.on('destroy', clearAudioTimer)

      const applyResume = (): void => {
        if (!alive || !art || artRef.current !== art || resumedOnce || pendingResumeSec <= 0) return
        const dur = Number.isFinite(art.duration) ? art.duration : 0
        const resumeAt = toFilteredHlsTime(pendingResumeSec, getHlsTimeCuts(art))
        if (!explicitResume && dur > 0 && resumeAt >= dur - 10) {
          resumedOnce = true
          return
        }
        resumedOnce = true
        const target = dur > 0 ? Math.min(resumeAt, Math.max(0, dur - 2)) : resumeAt
        if (target > 0) {
          art.currentTime = target
          art.notice.show = `已续播至 ${formatClock(target)}`
        }
      }

      art.on('video:loadedmetadata', applyResume)
      art.on('video:canplay', () => {
        if (!alive || artRef.current !== art) return
        setError('')
        applyResume()
      })
      art.on('video:playing', () => {
        if (!alive || artRef.current !== art) return
        setError('')
        scheduleAudioCheck()
      })
      art.on('video:error', () => {
        if (!alive || artRef.current !== art) return
        const code = art?.video?.error?.code
        // 忽略切集/切流中止或浏览器瞬态重试未写入 mediaError 的误报
        if (!code || code === 1) return
        if (fallbackToTranscode('原画解码失败')) return
        if (!tryAutoSwitchLine()) {
          setError('视频加载失败，可能是地址已失效、需要 Referer，或者需要重新登录网盘。')
        }
      })
      if (!pendingResumeSec) save(true)
      art.on('video:timeupdate', () => save())
      art.on('video:pause', () => save(true))
      art.on('video:ended', () => save(true))
    }

    const stopLocalTranscode = (): void => {
      const sid = tcSessionId
      tcSessionId = undefined
      liveTcActive = false
      liveTcBaseSec = 0
      if (window.api.transcode) void window.api.transcode.stop(sid).catch(() => undefined)
    }

    const startLiveTranscode = async (reason: string): Promise<void> => {
      if (!alive || tcStartingFlag || liveTcActive) return
      if (!window.api.transcode) {
        notify('当前环境不支持本地音轨转码', 'warn')
        return
      }
      const src = originalUrl
      if (!src) {
        notify('原画地址尚未就绪，请稍后再试', 'warn')
        return
      }
      const available = await window.api.transcode.available().catch(() => false)
      if (!alive || !available) {
        if (alive) notify('未检测到内置音轨转码组件，请使用外部播放器', 'warn')
        return
      }
      const pos = Math.max(0, currentPosInOriginal())
      tcStartingFlag = true
      setTcStarting(true)
      setCompatNotice({
        type: 'audio',
        text: `${reason}，正在本地实时转码音轨（转为 AAC、保留原画画质）…`
      })
      setResolveNote('正在启动本地音轨转码：视频直拷原画，仅实时转码杜比/DTS 音轨，首次启动约需几秒…')
      try {
        const res = await window.api.transcode.start({
          url: src,
          startSeconds: Math.round(pos * 100) / 100,
          timeoutMs: 35_000
        })
        if (!alive) {
          if (res.sessionId) void window.api.transcode.stop(res.sessionId).catch(() => undefined)
          return
        }
        if (!res.ok || !res.playlistUrl) {
          tcStartingFlag = false
          setTcStarting(false)
          const msg = res.error || '本地音轨转码启动失败'
          setResolveNote(msg)
          if (transcodeUrl && !manualOriginal) {
            setCompatNotice(null)
            mount(transcodeUrl, originalSubtitles, true)
            setResolveNote('本地音轨转码未成功，已回退至官方转码流')
            notify(`${msg}，已回退至官方转码流`, 'warn')
            return
          }
          setCompatNotice({
            type: 'audio',
            text: `本地音轨转码未能启动（${msg}）。可重试「本地音轨转码」或使用外部播放器。`
          })
          notify(`本地音轨转码失败：${msg}`, 'warn')
          return
        }
        tcSessionId = res.sessionId
        tcStartingFlag = false
        setTcStarting(false)
        setCompatNotice(null)
        setCodecWarn(false)
        setError('')
        mount(res.playlistUrl, originalSubtitles, true, {
          localTc: true,
          localTcBaseSec: pos,
          skipResume: true
        })
        setResolveNote(
          `已启用本地实时音轨转码：视频原画直拷 · 音轨实时转 AAC · 从 ${formatClock(pos)} 继续播放`
        )
        notify('音轨已实时转为 AAC，原画画质保持不变', 'success')
      } catch (err) {
        if (!alive) return
        tcStartingFlag = false
        setTcStarting(false)
        const msg = (err as Error).message || '本地音轨转码异常'
        setCompatNotice({ type: 'audio', text: `本地音轨转码失败：${msg}` })
        notify(msg, 'warn')
      }
    }

    const boot = async (): Promise<void> => {
      if (isDirectMedia(raw)) {
        originalUrl = raw
        originalSubtitles = undefined
        transcodeUrl = undefined
        compatActionRef.current = {
          switchToCompat: () => undefined,
          switchToOriginal: () => {
            if (!alive) return
            manualOriginal = true
            mount(raw, undefined, false)
            stopLocalTranscode()
            setCompatNotice(null)
            setResolveNote('已切回原画')
          },
          transcodeLocal: () => void startLiveTranscode('手动启动音轨转码')
        }
        setHasTranscode(false)
        mount(raw, undefined, false)
        return
      }
      setResolving(true)
      try {
        const r = await window.api.parse.resolve(raw, { siteKey, flag: line?.name })
        if (!alive) return
        setResolved(r)
        if (r.ok) {
          // 默认优先播放原画直链；检测到不兼容音轨/HDR 时回退官方转码流
          const playUrl = r.proxyUrl || r.url
          originalUrl = playUrl
          originalSubtitles = r.subtitles
          transcodeUrl = r.transcodeUrl && r.transcodeUrl !== playUrl ? r.transcodeUrl : undefined
          setHasTranscode(Boolean(transcodeUrl))
          compatActionRef.current = {
            switchToCompat: () => {
              const next = transcodeUrl
              if (!alive || !next) return
              mount(next, originalSubtitles, true)
              stopLocalTranscode()
              setCompatNotice(null)
              setResolveNote('已切换至官方转码流')
            },
            switchToOriginal: () => {
              const next = originalUrl
              if (!alive || !next) return
              manualOriginal = true
              mount(next, originalSubtitles, false)
              stopLocalTranscode()
              setCompatNotice(null)
              setResolveNote('已切回原画')
            },
            transcodeLocal: () => void startLiveTranscode('手动启动音轨转码')
          }
          setResolveNote(
            r.direct
              ? '这个地址本来就是直链'
              : `「${r.parseName ?? '解析接口'}」已就绪 · ${r.ms}ms`
          )
          const guard = useApp.getState().settings?.compatGuard ?? 'auto'
          const media = r.mediaInfo
          const audioList = media?.audio ?? []
          const hdr =
            guard === 'off'
              ? null
              : media?.dolbyVision
                ? 'dv'
                : media?.hdr
                  ? 'hdr'
                  : detectHdrRisk(r.fileName || episode?.name)
          const audioRisk =
            guard !== 'off' &&
            audioList.length > 0 &&
            audioList.every((a) => isLikelyUnsupportedAudioCodec(a.codec))
          if (hdr || audioRisk) {
            const label = hdr
              ? hdr === 'dv'
                ? 'Dolby Vision'
                : 'HDR/HLG'
              : '当前音轨（E-AC-3/AC-3 等）'
            const noticeText = hdr
              ? `检测到 ${label} 片源，内置播放器可能出现偏色或发灰。${
                  transcodeUrl ? '建议切换兼容线路或使用外部播放器。' : '请使用外部播放器。'
                }`
              : `检测到${label}无法被内置播放器解码，可能出现画面正常但没有声音的情况。${
                  transcodeUrl
                    ? '建议切换兼容线路或使用外部播放器。'
                    : '可本地实时转码音轨（保留原画画质）或使用外部播放器。'
                }`
            if (audioRisk && !hdr && guard === 'auto') {
              // 原画画质优先：先立即出原画画面的同时，后台启动本地实时音轨转码
              mount(playUrl, r.subtitles, false)
              setCompatNotice({
                type: 'audio',
                text: '检测到音轨（E-AC-3/AC-3/DTS 等）可能无法内嵌解码，正在准备本地实时音轨转码…'
              })
              void startLiveTranscode('检测到音轨无法内嵌解码')
            } else if (guard === 'auto' && transcodeUrl) {
              setResolveNote(
                hdr
                  ? `检测到 ${label} 片源，已切换至官方转码流`
                  : '检测到音轨无法内嵌解码，已切换至官方转码流'
              )
              notify(
                hdr
                  ? `检测到 ${label} 片源，已自动切换至官方转码流`
                  : '检测到音轨无法内嵌解码，已自动切换至官方转码流',
                'info'
              )
              mount(transcodeUrl, r.subtitles, true)
            } else {
              mount(playUrl, r.subtitles, false)
              setCompatNotice({ type: hdr ? 'hdr' : 'audio', text: noticeText })
            }
          } else {
            mount(playUrl, r.subtitles, false)
          }
        } else {
          const msg = (r.error ?? '没能换出播放地址').replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, '')
          const isAuth = /过期|未登录|扫码/.test(msg)
          const isCap = /空间不足|容量不足|capacity\s*limit/i.test(msg)
          if (isAuth) setAuthError(true)
          if (isCap) setCapacityError(true)
          if (!isAuth && tryAutoSwitchLine()) return
          setResolveNote(msg)
          setError(`未能获取播放地址：${msg}`)
        }
      } catch (err) {
        if (alive) {
          const msg = (err as Error).message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, '')
          const isAuth = /过期|未登录|扫码/.test(msg)
          const isCap = /空间不足|容量不足|capacity\s*limit/i.test(msg)
          if (isAuth) setAuthError(true)
          if (isCap) setCapacityError(true)
          if (!isAuth && tryAutoSwitchLine()) return
          setError(msg)
        }
      } finally {
        if (alive) setResolving(false)
      }
    }
    void boot()

    return () => {
      save(true)
      alive = false
      tcStartingFlag = false
      stopLocalTranscode()
      artRef.current = null
      compatActionRef.current = null
      art?.destroy(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, playbackPath, episode?.url, referer, settings?.accent])

  const applyDanmakuResult = useCallback((res: DanmakuLoadResult, automatic = false): void => {
    const playback = playbackRef.current
    if (playback?.path !== playbackPath) return
    playback.danmakuItems = res.items
    playback.pendingDanmakuToast = automatic && res.ok && res.items.length > 0
    loadArtDanmaku(artRef.current, res.items)
    const label = [res.title, res.episodeTitle].filter(Boolean).join(' · ')
    setDmInfo({
      count: res.items.length,
      source: res.source,
      label,
      animeId: res.ok ? res.animeId : undefined,
      episodeId: res.ok ? res.episodeId : undefined,
      error: res.ok ? undefined : res.error
    })
  }, [playbackPath])

  // 后台异步自动匹配当前集弹幕，不阻塞视频起播
  useEffect(() => {
    const title = detail?.vod_name?.trim()
    const playback = playbackRef.current
    if (!title || !episode?.url || !playback) return
    let alive = true
    const empty: DanmakuItem[] = []
    playback.danmakuItems = empty
    playback.pendingDanmakuToast = false
    loadArtDanmaku(artRef.current, empty)
    setDmLoading(true)
    setDmInfo({ count: 0, source: '', label: '' })
    const matchingToast = notify('正在匹配本集弹幕…', 'info', PLAYBACK_TOAST_DURATION)

    const curVodKey = detailKey(siteKey, vodId)
    const locked = lockedAnimeRef.current?.vodKey === curVodKey ? lockedAnimeRef.current : null

    void window.api.danmaku
      .match({
        title,
        epName: episode.name,
        epIndex,
        animeId: locked?.animeId,
        source: locked?.source
      })
      .then((res) => {
        if (!alive || playback.danmakuItems !== empty) return
        applyDanmakuResult(res, true)
        if (!res.ok || res.items.length === 0) {
          notify('本集未匹配到弹幕', 'info', PLAYBACK_TOAST_DURATION)
        }
      })
      .catch(() => {
        if (alive && playback.danmakuItems === empty) {
          setDmInfo({ count: 0, source: '', label: '', error: '弹幕匹配失败' })
          notify('弹幕匹配失败', 'warn', PLAYBACK_TOAST_DURATION)
        }
      })
      .finally(() => {
        if (!alive) return
        dismiss(matchingToast)
        setDmLoading(false)
      })

    return () => {
      alive = false
      dismiss(matchingToast)
    }
  }, [detail?.vod_name, episode?.url, episode?.name, epIndex, siteKey, vodId, applyDanmakuResult, notify, dismiss])

  // 换集 / 换线路时重置字幕状态并释放旧 blob URL
  useEffect(() => {
    subCheckedKeyRef.current = ''
    subContentRef.current = null
    for (const u of subBlobUrlsRef.current) URL.revokeObjectURL(u)
    subBlobUrlsRef.current = []
    setSubStatus('idle')
    setSubLabel('')
    setSubCandidates([])
    setSubModalOpen(false)
  }, [playbackPath])

  useEffect(
    () => () => {
      for (const u of subBlobUrlsRef.current) URL.revokeObjectURL(u)
      subBlobUrlsRef.current = []
    },
    []
  )

  // 字幕自动检测：原片自带字幕（外挂 / MKV 内嵌 / 播放器文本轨）→ 不再搜索；
  // 否则按片名后台自动搜索并匹配一条中文字幕。
  useEffect(() => {
    if (loading || !episode || !detail) return
    const key = `${playbackPath}::${episode.url}`
    if (subCheckedKeyRef.current === key) return
    if (resolved && !resolved.ok) {
      subCheckedKeyRef.current = key
      setSubStatus('error')
      setSubLabel(resolved.error || '解析失败')
      return
    }
    let alive = true
    const run = async (): Promise<void> => {
      let video: HTMLVideoElement | null = null
      for (let i = 0; i < 60 && alive; i++) {
        video = artRef.current?.video ?? null
        if (video && video.readyState >= 1) break
        if (error) break
        await new Promise((r) => window.setTimeout(r, 200))
      }
      if (!alive || subCheckedKeyRef.current === key) return
      subCheckedKeyRef.current = key
      if (!video) {
        if (error) {
          setSubStatus('error')
          setSubLabel(error)
        }
        return
      }
      const sidecar = resolved?.subtitles?.length ?? 0
      const embedded = resolved?.mediaInfo?.subtitles?.length ?? 0
      const tracks = Array.from(video.textTracks ?? []).filter(
        (t) => (t.kind === 'subtitles' || t.kind === 'captions') && t.label !== 'Artplayer'
      )
      if (sidecar > 0 || embedded > 0 || tracks.length > 0) {
        setSubStatus('original')
        setSubLabel(
          sidecar > 0
            ? `原片自带外挂字幕（${sidecar} 条）`
            : embedded > 0
              ? `原片内嵌字幕（${embedded} 条）`
              : '原片自带字幕'
        )
        return
      }
      const title = detail.vod_name?.trim()
      if (!title) {
        setSubStatus('none')
        return
      }
      setSubStatus('searching')
      setSubLabel('正在自动搜索字幕…')
      try {
        const res = await window.api.subtitle.search(title)
        if (!alive) return
        const best = res.ok ? pickBestSubtitleCandidate(res.items || [], title) : null
        if (!best) {
          setSubStatus('none')
          setSubLabel(res.error || '未找到匹配字幕')
          return
        }
        const fetched = await window.api.subtitle.fetch(best.id)
        if (!alive) return
        if (!fetched.ok || !fetched.content) {
          setSubStatus('none')
          setSubLabel(fetched.error || '字幕下载失败')
          return
        }
        const name = fetched.name || best.title
        const format = fetched.format || 'srt'
        subContentRef.current = { content: fetched.content, name, format }
        const applied = await applySubtitleContent(fetched.content, name, format)
        if (!alive) return
        if (applied) {
          setSubStatus('matched')
          setSubLabel(`${name} · ${best.source}`)
          notify(`已自动匹配字幕：${name}`, 'success', PLAYBACK_TOAST_DURATION)
        } else {
          setSubStatus('none')
          setSubLabel('字幕加载失败')
        }
      } catch (err) {
        if (alive) {
          setSubStatus('error')
          setSubLabel((err as Error).message || '字幕搜索失败')
        }
      }
    }
    void run()
    return () => {
      alive = false
    }
  }, [loading, playbackPath, episode, detail?.vod_name, resolved, error, applySubtitleContent, notify])

  const runDmSearch = useCallback(async (kw: string, preferredAnimeId?: string): Promise<void> => {
    const q = kw.trim()
    if (!q) return
    setDmSearching(true)
    try {
      const list = await window.api.danmaku.search(q)
      setDmAnimes(list)
      const hit = preferredAnimeId ? list.find((a) => a.id === preferredAnimeId) : undefined
      setDmSelectedAnimeId(hit?.id ?? list[0]?.id ?? '')
    } catch (err) {
      notify(`弹幕搜索失败：${(err as Error).message}`, 'danger')
    } finally {
      setDmSearching(false)
    }
  }, [notify])

  const openDmModal = useCallback((): void => {
    const kw = detail?.vod_name?.trim() ?? ''
    setDmKeyword(kw)
    setDmModalOpen(true)
    if (dmAnimes.length) {
      if (dmInfo.animeId && dmAnimes.some((a) => a.id === dmInfo.animeId)) {
        setDmSelectedAnimeId(dmInfo.animeId)
      }
      return
    }
    if (kw) void runDmSearch(kw, dmInfo.animeId)
  }, [detail?.vod_name, dmAnimes, dmInfo.animeId, runDmSearch])

  const pickDmEpisode = useCallback(
    async (anime: DanmakuAnimeOption, epId: string, epTitle: string): Promise<void> => {
      setDmActionBusy(true)
      try {
        const res = await window.api.danmaku.load({
          source: anime.source,
          episodeId: epId,
          title: anime.title,
          episodeTitle: epTitle,
          animeId: anime.id
        })
        applyDanmakuResult(res)
        lockedAnimeRef.current = {
          vodKey: detailKey(siteKey, vodId),
          animeId: anime.id,
          source: anime.source
        }
        if (res.ok) {
          notify(`已加载 ${res.items.length} 条弹幕（${anime.title} · ${epTitle}）`, 'success')
          setDmModalOpen(false)
        } else {
          notify(res.error ?? '该集暂无弹幕', 'warn')
        }
      } finally {
        setDmActionBusy(false)
      }
    },
    [applyDanmakuResult, notify, siteKey, vodId]
  )

  const importLocalDm = useCallback(async (): Promise<void> => {
    setDmActionBusy(true)
    try {
      const res = await window.api.danmaku.pickFile()
      if (!res) return
      applyDanmakuResult(res)
      if (res.ok) {
        notify(`已导入本地弹幕 ${res.items.length} 条`, 'success')
        setDmModalOpen(false)
      } else {
        notify(res.error ?? '未解析到有效弹幕', 'warn')
      }
    } finally {
      setDmActionBusy(false)
    }
  }, [applyDanmakuResult, notify])

  const loadDmUrl = useCallback(async (): Promise<void> => {
    const u = dmUrlInput.trim()
    if (!u) return
    setDmActionBusy(true)
    try {
      const res = await window.api.danmaku.loadUrl(u)
      applyDanmakuResult(res)
      if (res.ok) {
        notify(`已加载链接弹幕 ${res.items.length} 条`, 'success')
        setDmModalOpen(false)
      } else {
        notify(res.error ?? '未解析到有效弹幕', 'warn')
      }
    } finally {
      setDmActionBusy(false)
    }
  }, [dmUrlInput, applyDanmakuResult, notify])

  const runSubSearch = useCallback(
    async (kw: string): Promise<void> => {
      const q = kw.trim()
      if (!q) return
      setSubSearching(true)
      try {
        const res = await window.api.subtitle.search(q)
        setSubCandidates(res.items || [])
        if (!res.ok && res.error) notify(res.error, 'warn')
      } catch (err) {
        notify(`字幕搜索失败：${(err as Error).message}`, 'danger')
      } finally {
        setSubSearching(false)
      }
    },
    [notify]
  )

  const openSubModal = useCallback((): void => {
    const kw = detail?.vod_name?.trim() ?? ''
    setSubKeyword(kw)
    setSubModalOpen(true)
    // 原片自带字幕时只提示无需搜索，不自动发起搜索；用户手动点搜索仍可替换
    if (subStatus !== 'original' && !subCandidates.length && kw) void runSubSearch(kw)
  }, [detail?.vod_name, subStatus, subCandidates.length, runSubSearch])

  const useSubtitleCandidate = useCallback(
    async (cand: SubtitleCandidate): Promise<void> => {
      setSubBusyId(cand.id)
      try {
        const fetched = await window.api.subtitle.fetch(cand.id)
        if (!fetched.ok || !fetched.content) {
          notify(fetched.error || '字幕下载失败', 'warn')
          return
        }
        const name = fetched.name || cand.title
        const format = fetched.format || 'srt'
        subContentRef.current = { content: fetched.content, name, format }
        const ok = await applySubtitleContent(fetched.content, name, format)
        if (!ok) {
          notify('字幕加载失败', 'warn')
          return
        }
        setSubStatus('matched')
        setSubLabel(`${name} · ${cand.source}`)
        setSubModalOpen(false)
        notify(`已加载字幕：${name}`, 'success')
      } catch (err) {
        notify(`字幕加载失败：${(err as Error).message}`, 'danger')
      } finally {
        setSubBusyId('')
      }
    },
    [applySubtitleContent, notify]
  )

  const disableSubtitle = useCallback((): void => {
    const art = artRef.current
    if (art) {
      const subEl = (art.template as unknown as { $subtitle?: HTMLElement } | undefined)?.$subtitle
      if (subEl) subEl.style.display = 'none'
      const track = art.subtitle.textTrack
      if (track) track.mode = 'disabled'
    }
    subContentRef.current = null
    setSubStatus('none')
    setSubLabel('字幕已关闭')
  }, [])

  const openExternal = useCallback(async (): Promise<void> => {
    if (!episode) return
    try {
      let token = resolved?.streamToken
      let targetUrl = (resolved?.ok ? resolved.proxyUrl || resolved.url : '') || episode.url
      if (isNetdiskUri(targetUrl) && !token) {
        setResolving(true)
        const r = await window.api.parse.resolve(targetUrl, { siteKey, flag: line?.name })
        setResolved(r)
        token = r.streamToken
        targetUrl = r.proxyUrl || r.url
        setResolving(false)
      }
      const result = await window.api.player.open(
        targetUrl,
        `${detail?.vod_name ?? ''} ${episode.name}`.trim(),
        token ? { streamToken: token } : undefined
      )
      notify(`已交给外部播放器：${result.player.split(/[\\/]/).pop()}`, 'success')
    } catch (err) {
      setResolving(false)
      notify((err as Error).message, 'danger')
    }
  }, [episode, resolved?.streamToken, siteKey, line?.name, detail?.vod_name, notify])

  /** 把地址丢给系统默认浏览器 / 下载器 */
  const openInBrowser = useCallback(async (): Promise<void> => {
    if (!episode) return
    try {
      await window.api.openExternal(episode.url)
      notify('已用系统默认浏览器打开这个地址', 'success')
    } catch (err) {
      notify((err as Error).message, 'danger')
    }
  }, [episode, notify])

  // 从别的片源切过来时链接只带 /0/0，而第 0 条线路常常是网页分享页。
  // 只在「第 0 线路 + 第 0 集 + 当前地址不是直链」时自动纠一次，
  // 用户自己选的线路不会被改掉。
  const autoFixed = useRef('')
  useEffect(() => {
    if (!detail || lineIndex !== 0 || epIndex !== 0) return
    const key = detailKey(siteKey, vodId)
    if (autoFixed.current === key) return
    if (isDirectMedia(detail.lines[0]?.episodes[0]?.url ?? '')) return
    const better = pickPlayableLine(detail.lines)
    if (better === 0) return
    autoFixed.current = key
    navigate(`/play/${encodeURIComponent(siteKey)}/${encodeURIComponent(vodId)}/${better}/0`, {
      replace: true
    })
  }, [detail, lineIndex, epIndex, siteKey, vodId, navigate])

  // 当前线路放不了、但另一条线路看起来是直链时，给一个一键切换的入口。
  // 这个 useMemo 必须在下面任何提前 return 之前，否则会打乱 hooks 顺序。
  const direct = isDirectMedia(episode?.url ?? '') || isNetdiskUri(episode?.url ?? '')
  const betterLine = useMemo(() => {
    if (direct || !detail) return -1
    const i = pickPlayableLine(detail.lines)
    const first = detail.lines[i]?.episodes[0]?.url ?? ''
    return i !== lineIndex && (isDirectMedia(first) || isNetdiskUri(first)) ? i : -1
  }, [direct, detail, lineIndex])

  const episodes = line?.episodes ?? []
  const episodeGroups = useMemo(
    () => buildEpisodeGroups(episodes, epReversed),
    [episodes, epReversed]
  )

  useEffect(() => {
    if (!episodeGroups.length) {
      setEpGroupIndex(0)
      return
    }
    setEpGroupIndex(findEpisodeGroupIndex(episodeGroups, epIndex))
  }, [lineIndex, epIndex, epReversed, episodeGroups])

  const safeGroupIndex = Math.min(epGroupIndex, Math.max(0, episodeGroups.length - 1))

  // 进播放页、切集、切换正倒序、切分组或重新展开侧栏时，自动把右侧选集框内当前高亮集滚动到视野居中；切到其他分组时回到顶部
  useLayoutEffect(() => {
    if (sideCollapsed) return
    const center = (): void => centerActiveInBox(episodeListRef.current, '.episode.active', true)
    center()
    const raf = requestAnimationFrame(center)
    return () => cancelAnimationFrame(raf)
  }, [lineIndex, epIndex, epReversed, safeGroupIndex, sideCollapsed, episodes.length])

  const dmChosen = useMemo(
    () => dmAnimes.find((a) => a.id === dmSelectedAnimeId) ?? dmAnimes[0] ?? null,
    [dmAnimes, dmSelectedAnimeId]
  )
  const dmEpGroups = useMemo(
    () => buildEpisodeGroups(dmChosen?.episodes ?? [], dmEpReversed),
    [dmChosen, dmEpReversed]
  )

  useEffect(() => {
    if (!dmModalOpen) return
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setDmModalOpen(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [dmModalOpen])

  useEffect(() => {
    if (!dmModalOpen || !dmEpGroups.length) {
      setDmEpGroupIndex(0)
      return
    }
    const matchesAnime = Boolean(dmInfo.episodeId && (!dmInfo.animeId || dmChosen?.id === dmInfo.animeId))
    if (matchesAnime) {
      const hit = dmEpGroups.findIndex((g) => g.items.some((ep) => ep.id === dmInfo.episodeId))
      setDmEpGroupIndex(hit >= 0 ? hit : 0)
    } else {
      setDmEpGroupIndex(0)
    }
  }, [dmModalOpen, dmChosen?.id, dmEpReversed, dmEpGroups, dmInfo.animeId, dmInfo.episodeId])

  const safeDmGroupIndex = Math.min(dmEpGroupIndex, Math.max(0, dmEpGroups.length - 1))

  // 打开弹幕弹窗、加载搜索结果、切换剧目/分组/正倒序时，居中定位已加载的剧目与集数；切到未匹配剧目或分组时停在顶部
  useLayoutEffect(() => {
    if (!dmModalOpen) return
    const syncScroll = (): void => {
      centerActiveInBox(dmAnimeListRef.current, '.chip.active')
      centerActiveInBox(dmEpListRef.current, '.episode.active', true)
    }
    syncScroll()
    const raf = requestAnimationFrame(syncScroll)
    return () => cancelAnimationFrame(raf)
  }, [dmModalOpen, dmSelectedAnimeId, dmEpReversed, safeDmGroupIndex, dmInfo.animeId, dmInfo.episodeId, dmAnimes])

  if (loading && !detail) {
    return (
      <div className="page">
        <div className="detail-loading">
          <span className="spin" />
          正在准备播放…
        </div>
      </div>
    )
  }

  if (error && !detail) {
    return (
      <div className="page">
        <EmptyState
          icon={<Icon name="alert" size={26} />}
          title="无法播放"
          desc={error}
          actions={
            <button type="button" className="btn" onClick={() => navigate(-1)}>
              返回
            </button>
          }
        />
      </div>
    )
  }

  if (!detail || !episode) {
    return (
      <div className="page">
        <EmptyState
          icon={<Icon name="screen-off" size={26} />}
          title="找不到这一集"
          desc="线路或剧集可能已经变更，回到详情页重新选择。"
          actions={
            <Link
              className="btn btn-primary"
              to={`/detail/${encodeURIComponent(siteKey)}/${encodeURIComponent(vodId)}`}
            >
              回到详情页
            </Link>
          }
        />
      </div>
    )
  }

  const shownEpisodes = episodeGroups[safeGroupIndex]?.items ?? []
  const prev = epIndex > 0 ? epIndex - 1 : -1
  const next = epIndex < episodes.length - 1 ? epIndex + 1 : -1
  const goTo = (index: number): void => {
    navigate(
      `/play/${encodeURIComponent(siteKey)}/${encodeURIComponent(vodId)}/${lineIndex}/${index}`,
      { replace: true }
    )
  }

  return (
    <div className="page page-player">
      <div className="detail-head">
        <button type="button" className="btn btn-sm" onClick={() => navigate(-1)}>
          <Icon name="chevron-left" size={14} /> 返回
        </button>
        <span className="detail-title-inline" title={detail.vod_name}>
          {detail.vod_name}
        </span>
        <span className="text-3 fs-12">
          {line?.name} · {episode.name}
        </span>
      </div>

      <div className={`player-layout ${sideCollapsed ? 'side-collapsed' : ''}`}>
        <div className="player-main">
          <div className="player-stage">
            <div ref={containerRef} className="player-stage-inner" />
            {settings?.showPlaybackStats && playStats ? (
              <div className="player-stats" title="分辨率与估算码率">
                {playStats.width > 0 ? (
                  <span>
                    {playStats.width}×{playStats.height}
                  </span>
                ) : null}
                {playStats.mbps !== null ? (
                  <span>{playStats.mbps.toFixed(1)} Mbps</span>
                ) : null}
              </div>
            ) : null}
            {resolving ? (
              <div className="player-stage-note">
                <span className="spin" />
                这条线路给的不是直链，正在换播放地址…
              </div>
            ) : null}
            {showSkipIntro && !error && !resolving ? (
              <button type="button" className="player-skip-intro" onClick={skipIntro} title="跳到片头之后继续播放，并按影片记住片头位置">
                <Icon name="play" size={12} /> 跳过片头{introSkip ? ` · ${formatClock(introSkip)}` : ' · 1:30'}
              </button>
            ) : null}
          </div>

          {!resolving && resolveNote ? (
            <div className="player-note">
              <Icon name="info" size={13} />
              {resolveNote}
            </div>
          ) : null}

          <div className="player-bar">
            <span className="player-shortcut-hint">空格 播放/暂停 · 回车 全屏</span>
            <button
              type="button"
              className="btn btn-sm"
              disabled={prev < 0}
              onClick={() => goTo(prev)}
            >
              <Icon name="chevron-left" size={13} /> 上一集
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={next < 0}
              onClick={() => goTo(next)}
            >
              下一集 <Icon name="chevron-right" size={13} />
            </button>
            <button
              type="button"
              className="btn btn-sm"
              title="打开播放列表（线路与剧集）"
              onClick={() => setPlaylistOpen(true)}
            >
              <Icon name="layers" size={13} /> 播放列表
            </button>
            <button
              type="button"
              className="btn btn-sm"
              title="切换播放倍速（自动记住，下次播放沿用）"
              onClick={cycleRate}
            >
              {playbackRate === 1 ? '倍速 1×' : `倍速 ${playbackRate}×`}
            </button>
            <span className="grow" />
            <button
              type="button"
              className="btn btn-sm"
              title={dmInfo.label ? `${dmInfo.source} · ${dmInfo.label}` : '手动匹配或导入本地弹幕'}
              onClick={openDmModal}
            >
              {dmLoading ? <span className="spin" /> : null}
              弹幕{dmLoading ? '匹配中…' : ''}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              title={
                subStatus === 'original'
                  ? subLabel || '原片自带字幕，无需搜索'
                  : subStatus === 'matched'
                    ? `当前字幕：${subLabel}`
                    : '搜索匹配中文字幕'
              }
              onClick={openSubModal}
            >
              {subStatus === 'searching' ? <span className="spin" /> : <Icon name="file" size={13} />}
              字幕{subStatus === 'searching' ? '匹配中…' : subStatus === 'original' ? '·原片' : ''}
            </button>
            {hasTranscode || liveTranscoding ? (
              <>
                <button
                  type="button"
                  className={`chip chip-sm${usingTranscode ? '' : ' active'}`}
                  disabled={!usingTranscode}
                  title="播放原画直链"
                  onClick={() => compatActionRef.current?.switchToOriginal()}
                >
                  原画
                </button>
                {liveTranscoding ? (
                  <button
                    type="button"
                    className="chip chip-sm active"
                    disabled
                    title="本地实时将杜比/DTS音轨转为 AAC，视频原画直拷"
                  >
                    音轨转码
                  </button>
                ) : (
                  <button
                    type="button"
                    className={`chip chip-sm${usingTranscode ? ' active' : ''}`}
                    disabled={usingTranscode}
                    title="播放官方转码流（H.264/AAC，画质可能较低，兼容性更好）"
                    onClick={() => compatActionRef.current?.switchToCompat()}
                  >
                    兼容线路
                  </button>
                )}
              </>
            ) : null}
            {!liveTranscoding && !usingTranscode && (resolved?.ok || isDirectMedia(episode?.url ?? '')) ? (
              <button
                type="button"
                className="btn btn-sm"
                disabled={tcStarting}
                title="本地实时将杜比/DTS等音轨转为 AAC，视频直拷保持原画画质"
                onClick={() => compatActionRef.current?.transcodeLocal?.()}
              >
                {tcStarting ? <span className="spin" /> : null}
                {tcStarting ? ' 转码准备中…' : ' 音轨转码'}
              </button>
            ) : null}
            <button type="button" className="btn btn-sm" onClick={() => void openExternal()}>
              <Icon name="external" size={13} /> 外部播放器
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                const copyTarget = resolved?.proxyUrl || episode.url
                void navigator.clipboard.writeText(copyTarget).then(
                  () => setHint('地址已复制到剪贴板'),
                  () => setHint('复制失败，可以手动选中下面的地址')
                )
              }}
            >
              <Icon name="link" size={13} /> 复制地址
            </button>
            {sideCollapsed ? (
              <button
                type="button"
                className="btn btn-sm player-side-expand"
                aria-label="展开右侧选集面板"
                title="展开选集面板"
                onClick={() => setSideCollapsed(false)}
              >
                <Icon name="chevron-left" size={13} /> 展开选集
              </button>
            ) : null}
          </div>

          {authError ? (
            <div className="banner banner-warn">
              网盘凭证未配置或已过期，请先完成登录：
              <Link to="/netdisk" style={{ marginLeft: 8, fontWeight: 600 }}>
                前往网盘账号扫码 →
              </Link>
            </div>
          ) : null}

          {compatNotice && !error ? (
            <div className="banner banner-warn">
              {compatNotice.text}
              {hasTranscode && !usingTranscode ? (
                <button
                  type="button"
                  className="btn btn-sm"
                  style={{ marginLeft: 8 }}
                  onClick={() => compatActionRef.current?.switchToCompat()}
                >
                  切换兼容线路
                </button>
              ) : null}
              {compatNotice.type === 'audio' && !liveTranscoding && !usingTranscode ? (
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  style={{ marginLeft: 8 }}
                  disabled={tcStarting}
                  onClick={() => compatActionRef.current?.transcodeLocal?.()}
                >
                  {tcStarting ? '正在启动转码…' : '本地音轨转码（保留原画）'}
                </button>
              ) : null}
              <button
                type="button"
                className="btn btn-sm"
                style={{ marginLeft: 8 }}
                onClick={() => void openExternal()}
              >
                外部播放器
              </button>
            </div>
          ) : null}

          {codecWarn && !error ? (
            <div className="banner banner-warn">
              当前原画格式在内置播放器中可能无法正常出画：
              <button
                type="button"
                className="btn btn-sm"
                style={{ marginLeft: 8 }}
                onClick={() => void openExternal()}
              >
                外部播放器播 4K 原画
              </button>
            </div>
          ) : null}

          {error ? (
            <div className="banner banner-danger">
              {/capacity\s*limit/i.test(error)
                ? '当前网盘可用空间不足，请前往网盘账号清理空间或切换其它线路'
                : error}
              {capacityError ? (
                <Link to="/netdisk" style={{ marginLeft: 8, fontWeight: 600 }}>
                  前往网盘账号 →
                </Link>
              ) : null}
            </div>
          ) : null}

          {!direct && betterLine >= 0 ? (
            <div className="banner banner-info">
              这条线路放不出来时，可以试试
              <Link
                to={`/play/${encodeURIComponent(siteKey)}/${encodeURIComponent(vodId)}/${betterLine}/0`}
              >
                「{detail.lines[betterLine].name}」
              </Link>
            </div>
          ) : null}

          {hint ? <div className="banner banner-info">{hint}</div> : null}

          <button
            type="button"
            className="player-url mono"
            title={`点击用系统默认浏览器打开：\n${resolved?.proxyUrl || episode.url}`}
            onClick={() => void openInBrowser()}
          >
            <span className="player-url-text">
              {resolved?.fileName
                ? `${(resolved.provider ?? '').toUpperCase()} · ${resolved.fileName}${
                    resolved.fileSize ? ` (${formatBytes(resolved.fileSize)})` : ''
                  }`
                : episode.url}
            </span>
            <span className="player-url-go">
              <Icon name="external" size={12} />
              浏览器打开
            </span>
          </button>
        </div>

        <div className="player-side-wrap" aria-hidden={sideCollapsed}>
          <aside className="player-side">
          <div className="player-side-head">
            <Poster src={detail.vod_pic} name={detail.vod_name} className="poster-side" />
            <div className="grow" style={{ minWidth: 0 }}>
              <div className="player-side-title">{detail.vod_name}</div>
              <div className="text-3 fs-12">{line?.name}</div>
              <div className="text-3 fs-12">
                第 {epIndex + 1} / {episodes.length} 集
              </div>
            </div>
            <button
              type="button"
              className="btn btn-sm btn-ghost player-side-collapse"
              aria-label="收起右侧选集面板"
              title="收起选集面板"
              onClick={() => setSideCollapsed(true)}
            >
              <Icon name="chevron-right" size={14} />
            </button>
          </div>

          <div className="player-sources">
            <div className="player-side-label">
              <span>线路</span>
              <span className="text-3 fs-12">{detail.lines.length} 条</span>
            </div>
            <div className="source-chips">
              {detail.lines.map((l, i) => {
                const active = i === lineIndex
                return active ? (
                  <span className="chip chip-source active" key={`${l.name}-${i}`} title={`${l.name} · 正在播放`}>
                    <Icon name="check" size={12} />
                    {l.name}
                    <span className="chip-count">{l.episodes.length}</span>
                  </span>
                ) : (
                  <button
                    key={`${l.name}-${i}`}
                    type="button"
                    className="chip chip-source"
                    title={`切换到「${l.name}」`}
                    onClick={() => {
                      const matched = matchEpisodeIndex(l.episodes, episode.name, epIndex)
                      const curSec = Math.floor(originalPlayhead(artRef.current))
                      if (!matched.matched) {
                        const targetName = l.episodes[matched.index]?.name || `第 ${matched.index + 1} 集`
                        notify(`目标线路未找到同集，已切至 ${targetName}`, 'info')
                      }
                      navigate(
                        `/play/${encodeURIComponent(siteKey)}/${encodeURIComponent(vodId)}/${i}/${matched.index}`,
                        {
                          replace: true,
                          state: matched.matched && curSec > 1 ? { resumeAt: curSec } : undefined
                        }
                      )
                    }}
                  >
                    {l.name}
                    <span className="chip-count">{l.episodes.length}</span>
                  </button>
                )
              })}
            </div>
          </div>

          <div className="player-side-label">
            <span>选集</span>
            {episodes.length > 1 ? (
              <button type="button" className="btn btn-sm" onClick={() => setEpReversed((v) => !v)}>
                <Icon name="filter" size={12} /> {epReversed ? '正序' : '倒序'}
              </button>
            ) : null}
          </div>

          {episodeGroups.length > 1 ? (
            <div className="ep-group-tabs ep-group-tabs-sm" role="tablist" aria-label="集数分组">
              {episodeGroups.map((g, i) => (
                <button
                  key={g.label}
                  type="button"
                  role="tab"
                  aria-selected={i === safeGroupIndex}
                  className={`ep-group-tab ${i === safeGroupIndex ? 'active' : ''}`}
                  onClick={() => setEpGroupIndex(i)}
                >
                  {g.label}
                </button>
              ))}
            </div>
          ) : null}

          <div ref={episodeListRef} className="player-episodes">
            {shownEpisodes.map((ep) => (
              <button
                key={`${ep.index}-${ep.url}`}
                type="button"
                className={`episode episode-sm ${ep.index === epIndex ? 'active' : ''}`}
                onClick={() => goTo(ep.index)}
                title={ep.name}
              >
                {ep.name}
              </button>
            ))}
          </div>
          </aside>
        </div>
      </div>

      {dmModalOpen ? (
        <div className="modal-backdrop" onClick={() => setDmModalOpen(false)}>
          <div
            className="modal-card"
            style={{ maxWidth: 620, width: '92vw' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-head">
              <div className="modal-title">弹幕匹配与导入</div>
              <button type="button" className="btn btn-sm" onClick={() => setDmModalOpen(false)}>
                <Icon name="close" size={14} />
              </button>
            </div>

            <div className="banner banner-info" style={{ marginBottom: 12 }}>
              {dmInfo.count > 0
                ? `当前已加载 ${dmInfo.count} 条（${dmInfo.source}${dmInfo.label ? ` · ${dmInfo.label}` : ''}）`
                : dmInfo.error || '当前未加载弹幕，可搜索剧集或导入本地 XML 文件'}
            </div>

            <form
              className="hstack"
              style={{ gap: 8, marginBottom: 12 }}
              onSubmit={(e) => {
                e.preventDefault()
                void runDmSearch(dmKeyword)
              }}
            >
              <input
                className="input grow"
                placeholder="输入片名搜索弹幕库…"
                value={dmKeyword}
                onChange={(e) => setDmKeyword(e.target.value)}
              />
              <button
                type="submit"
                className="btn btn-sm btn-primary"
                disabled={dmSearching || !dmKeyword.trim()}
              >
                {dmSearching ? <span className="spin" /> : <Icon name="search" size={13} />} 搜索
              </button>
            </form>

            {dmAnimes.length ? (
              <>
                <div ref={dmAnimeListRef} className="chips" style={{ marginBottom: 10, maxHeight: 84, overflowY: 'auto' }}>
                  {dmAnimes.map((a) => (
                    <button
                      key={`${a.source}-${a.id}`}
                      type="button"
                      className={`chip ${dmSelectedAnimeId === a.id ? 'active' : ''}`}
                      onClick={() => setDmSelectedAnimeId(a.id)}
                    >
                      {a.title}
                      {a.type ? <span className="chip-count">{a.type}</span> : null}
                    </button>
                  ))}
                </div>
                {dmChosen ? (
                  <>
                    <div className="player-side-label" style={{ marginBottom: 6 }}>
                      <span>选集</span>
                      {dmChosen.episodes.length > 1 ? (
                        <button type="button" className="btn btn-sm" onClick={() => setDmEpReversed((v) => !v)}>
                          <Icon name="filter" size={12} /> {dmEpReversed ? '正序' : '倒序'}
                        </button>
                      ) : null}
                    </div>
                    {dmEpGroups.length > 1 ? (
                      <div
                        className="ep-group-tabs ep-group-tabs-sm"
                        role="tablist"
                        aria-label="弹幕集数分组"
                        style={{ marginBottom: 8 }}
                      >
                        {dmEpGroups.map((g, i) => (
                          <button
                            key={g.label}
                            type="button"
                            role="tab"
                            aria-selected={i === safeDmGroupIndex}
                            className={`ep-group-tab ${i === safeDmGroupIndex ? 'active' : ''}`}
                            onClick={() => setDmEpGroupIndex(i)}
                          >
                            {g.label}
                          </button>
                        ))}
                      </div>
                    ) : null}
                    <div
                      ref={dmEpListRef}
                      style={{
                        display: 'grid',
                        gridTemplateColumns: 'repeat(auto-fill, minmax(112px, 1fr))',
                        gap: 6,
                        maxHeight: 210,
                        overflowY: 'auto',
                        padding: 2,
                        marginBottom: 12
                      }}
                    >
                      {(dmEpGroups[safeDmGroupIndex]?.items ?? []).map((ep) => {
                        const isMatchedEp = Boolean(
                          dmInfo.episodeId &&
                            ep.id === dmInfo.episodeId &&
                            (!dmInfo.animeId || dmChosen.id === dmInfo.animeId)
                        )
                        return (
                          <button
                            key={ep.id}
                            type="button"
                            className={`episode episode-sm ${isMatchedEp ? 'active' : ''}`}
                            disabled={dmActionBusy}
                            title={ep.title}
                            onClick={() => void pickDmEpisode(dmChosen, ep.id, ep.title)}
                          >
                            {ep.title}
                          </button>
                        )
                      })}
                    </div>
                  </>
                ) : null}
              </>
            ) : !dmSearching ? (
              <div className="fs-12 text-3" style={{ marginBottom: 12 }}>
                暂未搜到匹配剧目，可缩短关键词重试（或在设置页配置自定义 danmu_api 地址）
              </div>
            ) : null}

            <div className="divider" />

            <div className="hstack" style={{ gap: 8, marginTop: 10 }}>
              <button
                type="button"
                className="btn btn-sm"
                disabled={dmActionBusy}
                onClick={() => void importLocalDm()}
              >
                导入本地 XML / JSON
              </button>
              <input
                className="input grow"
                placeholder="或粘贴 B站 XML / 弹幕接口直链…"
                value={dmUrlInput}
                onChange={(e) => setDmUrlInput(e.target.value)}
              />
              <button
                type="button"
                className="btn btn-sm"
                disabled={dmActionBusy || !dmUrlInput.trim()}
                onClick={() => void loadDmUrl()}
              >
                加载链接
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {playlistOpen ? (
        <div className="modal-backdrop" onClick={() => setPlaylistOpen(false)}>
          <div className="modal-card playlist-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <div className="modal-title">
                播放列表 · {detail.vod_name}
                <span className="playlist-count">{episodes.length} 集</span>
              </div>
              <button type="button" className="btn btn-sm" onClick={() => setPlaylistOpen(false)}>
                <Icon name="close" size={14} />
              </button>
            </div>
            {detail.lines.length > 1 ? (
              <div className="playlist-lines">
                {detail.lines.map((l, i) => (
                  <button
                    type="button"
                    key={`${l.name}-${i}`}
                    className={`chip chip-sm${i === lineIndex ? ' active' : ''}`}
                    title={l.name}
                    onClick={() => {
                      setPlaylistOpen(false)
                      navigate(`/play/${encodeURIComponent(siteKey)}/${encodeURIComponent(vodId)}/${i}/0`, {
                        replace: true
                      })
                    }}
                  >
                    {l.name}
                    <span className="chip-count">{l.episodes.length}</span>
                  </button>
                ))}
              </div>
            ) : null}
            <div className="playlist-episodes">
              {episodes.map((ep, i) => (
                <button
                  type="button"
                  key={`${ep.name}-${i}`}
                  className={`playlist-ep${i === epIndex ? ' active' : ''}`}
                  title={ep.name}
                  onClick={() => {
                    setPlaylistOpen(false)
                    goTo(i)
                  }}
                >
                  <span className="truncate">{ep.name}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      ) : null}

      {subModalOpen ? (
        <div className="modal-backdrop" onClick={() => setSubModalOpen(false)}>
          <div
            className="modal-card"
            style={{ maxWidth: 640, width: '92vw' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-head">
              <div className="modal-title">字幕搜索与匹配</div>
              <button type="button" className="btn btn-sm" onClick={() => setSubModalOpen(false)}>
                <Icon name="close" size={14} />
              </button>
            </div>

            <div
              className={`banner ${subStatus === 'error' || subStatus === 'none' ? 'banner-warn' : 'banner-info'}`}
              style={{ marginBottom: 12 }}
            >
              {subStatus === 'original'
                ? `${subLabel || '原片自带字幕'}，无需再搜索字幕`
                : subStatus === 'matched'
                  ? `当前字幕：${subLabel}`
                  : subStatus === 'searching'
                    ? '正在自动搜索匹配字幕…'
                    : subLabel || '原片未检测到字幕，可搜索片名匹配中文字幕'}
            </div>

            <div className="sub-style-panel">
              <div className="sub-style-row">
                <span className="sub-style-label">延迟</span>
                <button
                  type="button"
                  className="btn btn-sm"
                  title="字幕出现太晚时调小（整体提前）"
                  onClick={() => updateSubStyle({ delay: Math.max(-10, subStyleRef.current.delay - 0.5) })}
                >
                  −0.5s
                </button>
                <span className="sub-style-value">
                  {subStyle.delay > 0 ? '+' : ''}
                  {subStyle.delay.toFixed(1)}s
                </span>
                <button
                  type="button"
                  className="btn btn-sm"
                  title="字幕出现太早时调大（整体延后）"
                  onClick={() => updateSubStyle({ delay: Math.min(10, subStyleRef.current.delay + 0.5) })}
                >
                  +0.5s
                </button>
                <button type="button" className="btn btn-sm" onClick={() => updateSubStyle({ delay: 0 })}>
                  归零
                </button>
                <span className="sub-style-hint">字幕偏早调大、偏晚调小，自动保存</span>
              </div>
              <div className="sub-style-row">
                <span className="sub-style-label">字号</span>
                <input
                  type="range"
                  min={14}
                  max={48}
                  step={1}
                  value={subStyle.fontSize}
                  onChange={(e) => updateSubStyle({ fontSize: Number(e.target.value) })}
                />
                <span className="sub-style-value">{subStyle.fontSize}px</span>
                <span className="sub-style-label" style={{ marginLeft: 10 }}>
                  颜色
                </span>
                {SUB_COLORS.map((c) => (
                  <button
                    type="button"
                    key={c}
                    className={`sub-color-dot${subStyle.color.toLowerCase() === c ? ' active' : ''}`}
                    style={{ background: c }}
                    title={`字幕颜色 ${c}`}
                    onClick={() => updateSubStyle({ color: c })}
                  />
                ))}
                <button
                  type="button"
                  className={`btn btn-sm${subStyle.bold ? ' is-on' : ''}`}
                  onClick={() => updateSubStyle({ bold: !subStyle.bold })}
                >
                  加粗
                </button>
              </div>
              <div className="sub-style-row">
                <span className="sub-style-label">背景</span>
                <input
                  type="range"
                  min={0}
                  max={0.9}
                  step={0.05}
                  value={subStyle.background}
                  onChange={(e) => updateSubStyle({ background: Number(e.target.value) })}
                />
                <span className="sub-style-value">{Math.round(subStyle.background * 100)}%</span>
                <span className="sub-style-hint">下次播放自动沿用上次的字幕设置</span>
              </div>
            </div>

            <form
              className="hstack"
              style={{ gap: 8, marginBottom: 12 }}
              onSubmit={(e) => {
                e.preventDefault()
                void runSubSearch(subKeyword)
              }}
            >
              <input
                className="input grow"
                placeholder="输入片名搜索字幕…"
                value={subKeyword}
                onChange={(e) => setSubKeyword(e.target.value)}
              />
              <button type="submit" className="btn btn-sm btn-primary" disabled={subSearching || !subKeyword.trim()}>
                {subSearching ? <span className="spin" /> : <Icon name="search" size={13} />} 搜索
              </button>
            </form>

            {subCandidates.length ? (
              <div className="sub-list">
                {subCandidates.map((cand) => (
                  <div key={cand.id} className="sub-item">
                    <div className="sub-item-main">
                      <div className="sub-item-title truncate" title={cand.title}>
                        {cand.title}
                      </div>
                      <div className="sub-item-meta">
                        {cand.format ? <span className="tag tag-outline">{cand.format}</span> : null}
                        {cand.language ? <span className="tag tag-outline">{cand.language}</span> : null}
                        <span className="text-3 fs-12">
                          {cand.source}
                          {cand.downloads ? ` · 下载 ${cand.downloads}` : ''}
                        </span>
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      disabled={subBusyId !== ''}
                      onClick={() => void useSubtitleCandidate(cand)}
                    >
                      {subBusyId === cand.id ? <span className="spin" /> : null} 使用
                    </button>
                  </div>
                ))}
              </div>
            ) : !subSearching ? (
              <div className="fs-12 text-3" style={{ marginBottom: 12 }}>
                {subStatus === 'original'
                  ? '原片自带字幕，通常不需要再搜索；如需替换可手动搜索片名。'
                  : '没有搜到字幕，可尝试缩短片名或只保留片名关键字后重试。'}
              </div>
            ) : null}

            {subStatus === 'matched' ? (
              <>
                <div className="divider" />
                <div className="hstack" style={{ marginTop: 10 }}>
                  <button type="button" className="btn btn-sm" onClick={disableSubtitle}>
                    关闭字幕
                  </button>
                </div>
              </>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  )
}
