import type { MediaProbe } from '@shared/types'

/**
 * 轻量 Matroska 头部探测：只读取文件前 1 MB，解析 Tracks 里的视频色彩元数据
 * 与音轨编码信息，供内置播放器判断 HDR / Dolby Vision 与不兼容音轨。
 * 不依赖 ffmpeg；解析失败时由调用方回退到文件名初筛。
 */

const MAX_PROBE_BYTES = 1024 * 1024
const ID_EBML = 0x1a45dfa3
const ID_SEGMENT = 0x18538067
const ID_TRACKS = 0x1654ae6b
const ID_CLUSTER = 0x1f43b675
const ID_TRACK_ENTRY = 0xae
const ID_TRACK_TYPE = 0x83
const ID_CODEC_ID = 0x86
const ID_LANGUAGE = 0x22b59c
const ID_NAME = 0x536e
const ID_VIDEO = 0xe0
const ID_AUDIO = 0xe1
const ID_PIXEL_WIDTH = 0xb0
const ID_PIXEL_HEIGHT = 0xba
const ID_COLOUR = 0x55b0
const ID_TRANSFER = 0x55ba
const ID_PRIMARIES = 0x55bb
const ID_BITS_PER_CHANNEL = 0x55b2
const ID_CHANNELS = 0x9f

interface Vint {
  value: number
  length: number
  unknown: boolean
}

function readVint(buf: Buffer, pos: number, isId: boolean): Vint | null {
  if (pos < 0 || pos >= buf.length) return null
  const first = buf[pos]
  if (first === 0) return null
  let mask = 0x80
  let length = 1
  while (length <= 8 && (first & mask) === 0) {
    mask >>= 1
    length++
  }
  if (length > 8 || pos + length > buf.length) return null
  if (isId) {
    let value = first
    for (let i = 1; i < length; i++) value = value * 256 + buf[pos + i]
    return { value, length, unknown: false }
  }
  let value = first & (mask - 1)
  let allOnes = (first & (mask - 1)) === mask - 1
  for (let i = 1; i < length; i++) {
    const b = buf[pos + i]
    value = value * 256 + b
    if (b !== 0xff) allOnes = false
  }
  return { value, length, unknown: allOnes }
}

function forEachChild(
  buf: Buffer,
  start: number,
  end: number,
  cb: (id: number, dataStart: number, dataEnd: number, unknown: boolean) => boolean | void
): void {
  let pos = start
  while (pos < end) {
    const id = readVint(buf, pos, true)
    if (!id) return
    const size = readVint(buf, pos + id.length, false)
    if (!size) return
    const dataStart = pos + id.length + size.length
    if (dataStart > end) return
    const dataEnd = size.unknown ? end : Math.min(end, dataStart + size.value)
    if (cb(id.value, dataStart, dataEnd, size.unknown) === false) return
    if (size.unknown || dataEnd <= pos) return
    pos = dataEnd
  }
}

function readUInt(buf: Buffer, start: number, end: number): number {
  let value = 0
  for (let i = start; i < end && i < start + 8; i++) value = value * 256 + buf[i]
  return value
}

function readStr(buf: Buffer, start: number, end: number): string {
  return buf
    .toString('utf8', start, end)
    .replace(/\0/g, '')
    .trim()
}

function parseColour(buf: Buffer, start: number, end: number, video: NonNullable<MediaProbe['video']>): void {
  forEachChild(buf, start, end, (id, dataStart, dataEnd) => {
    if (id === ID_TRANSFER) video.transfer = readUInt(buf, dataStart, dataEnd)
    else if (id === ID_PRIMARIES) video.primaries = readUInt(buf, dataStart, dataEnd)
    else if (id === ID_BITS_PER_CHANNEL) video.bitDepth = readUInt(buf, dataStart, dataEnd)
  })
}

function parseVideo(buf: Buffer, start: number, end: number, video: NonNullable<MediaProbe['video']>): void {
  forEachChild(buf, start, end, (id, dataStart, dataEnd) => {
    if (id === ID_PIXEL_WIDTH) video.width = readUInt(buf, dataStart, dataEnd)
    else if (id === ID_PIXEL_HEIGHT) video.height = readUInt(buf, dataStart, dataEnd)
    else if (id === ID_COLOUR) parseColour(buf, dataStart, dataEnd, video)
  })
}

function parseAudio(
  buf: Buffer,
  start: number,
  end: number,
  audio: MediaProbe['audio'][number]
): void {
  forEachChild(buf, start, end, (id, dataStart, dataEnd) => {
    if (id === ID_CHANNELS) audio.channels = readUInt(buf, dataStart, dataEnd)
  })
}

function parseTracks(buf: Buffer, start: number, end: number): MediaProbe | undefined {
  const probe: MediaProbe = { audio: [], subtitles: [], hdr: false, dolbyVision: false }
  forEachChild(buf, start, end, (id, entryStart, entryEnd) => {
    if (id !== ID_TRACK_ENTRY) return
    let trackType = 0
    let codec = ''
    let language = ''
    let title = ''
    let video: NonNullable<MediaProbe['video']> | null = null
    let audio: MediaProbe['audio'][number] | null = null
    forEachChild(buf, entryStart, entryEnd, (childId, dataStart, dataEnd) => {
      if (childId === ID_TRACK_TYPE) trackType = readUInt(buf, dataStart, dataEnd)
      else if (childId === ID_CODEC_ID) codec = readStr(buf, dataStart, dataEnd)
      else if (childId === ID_LANGUAGE) language = readStr(buf, dataStart, dataEnd)
      else if (childId === ID_NAME) title = readStr(buf, dataStart, dataEnd)
      else if (childId === ID_VIDEO) {
        video = {}
        parseVideo(buf, dataStart, dataEnd, video)
      } else if (childId === ID_AUDIO) {
        audio = { codec: '' }
        parseAudio(buf, dataStart, dataEnd, audio)
      }
    })
    const raw = buf.toString('latin1', entryStart, entryEnd)
    if (/dvcC|dvvC|DOVI/i.test(raw)) probe.dolbyVision = true
    if (trackType === 1 && video) {
      probe.video = { codec, ...(video as NonNullable<MediaProbe['video']>) }
    } else if (trackType === 2 && audio) {
      const track = audio as MediaProbe['audio'][number]
      probe.audio.push({ ...track, codec, language: language || undefined, title: title || undefined })
    } else if (trackType === 0x11 && codec) {
      // Matroska TrackType 17 = subtitle：记录内嵌字幕轨，供播放页判断原片是否自带字幕
      probe.subtitles!.push({ codec, language: language || undefined, title: title || undefined })
    }
  })
  if (!probe.video && probe.audio.length === 0) return undefined
  const transfer = probe.video?.transfer
  probe.hdr = Boolean(transfer === 16 || transfer === 18 || probe.dolbyVision)
  return probe
}

/** 解析已经读入内存的 Matroska 头部；不是 MKV 或缺少 Tracks 时返回 undefined */
export function parseMatroska(buf: Buffer): MediaProbe | undefined {
  if (buf.length < 4 || buf.readUInt32BE(0) !== ID_EBML) return undefined
  let pos = 0
  while (pos < buf.length) {
    const id = readVint(buf, pos, true)
    if (!id) return undefined
    const size = readVint(buf, pos + id.length, false)
    if (!size) return undefined
    const dataStart = pos + id.length + size.length
    if (id.value === ID_SEGMENT) {
      const dataEnd = size.unknown ? buf.length : Math.min(buf.length, dataStart + size.value)
      let tracksStart = -1
      let tracksEnd = -1
      let cur = dataStart
      while (cur < dataEnd) {
        const childId = readVint(buf, cur, true)
        if (!childId) break
        const childSize = readVint(buf, cur + childId.length, false)
        if (!childSize) break
        const childStart = cur + childId.length + childSize.length
        if (childId.value === ID_CLUSTER) break
        if (childId.value === ID_TRACKS) {
          tracksStart = childStart
          tracksEnd = childSize.unknown ? dataEnd : Math.min(dataEnd, childStart + childSize.value)
          break
        }
        if (childSize.unknown || childStart + childSize.value <= cur) break
        cur = childStart + childSize.value
      }
      return tracksStart >= 0 ? parseTracks(buf, tracksStart, tracksEnd) : undefined
    }
    if (size.unknown || dataStart + size.value <= pos) return undefined
    pos = dataStart + size.value
  }
  return undefined
}

/** 通过 HTTP Range 读取 MKV 头部并探测媒体信息；超时或失败返回 undefined */
export async function probeMatroskaUrl(
  url: string,
  headers: Record<string, string> = {},
  timeoutMs = 3000
): Promise<MediaProbe | undefined> {
  if (!/^https?:\/\//i.test(url)) return undefined
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      headers: { ...headers, Range: `bytes=0-${MAX_PROBE_BYTES - 1}` },
      redirect: 'follow',
      signal: controller.signal
    })
    if (!res.ok || !res.body) return undefined
    const reader = res.body.getReader()
    const chunks: Buffer[] = []
    let total = 0
    try {
      while (total < MAX_PROBE_BYTES) {
        const { done, value } = await reader.read()
        if (done || !value) break
        chunks.push(Buffer.from(value))
        total += value.byteLength
      }
    } finally {
      await reader.cancel().catch(() => undefined)
    }
    const buf = Buffer.concat(chunks).subarray(0, MAX_PROBE_BYTES)
    if (buf.length < 4 || buf.readUInt32BE(0) !== ID_EBML) return undefined
    return parseMatroska(buf)
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}
