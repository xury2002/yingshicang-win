/**
 * 直播源里「房间号频道」的写法。
 *
 * 虎牙和抖音的临时播放地址可能失效，用户清单可使用房间号标识，播放前再换取播放地址。
 * 主进程（streamResolve.ts）和渲染进程（Live 页的加载态）都要认这个写法，所以放在 shared。
 */
export const ROOM_URL_RE = /^(huya|douyin):\/\/(\d+)$/i

export function isRoomUrl(url: string): boolean {
  return ROOM_URL_RE.test((url ?? '').trim())
}

/** 房间号频道属于哪个平台，用来在界面上说人话 */
export function roomPlatform(url: string): string | null {
  const m = (url ?? '').trim().match(ROOM_URL_RE)
  if (!m) return null
  return m[1].toLowerCase() === 'huya' ? '虎牙' : '抖音'
}

/**
 * 是不是能直接发请求的 http(s) 地址。
 *
 * 主进程（拉直播源、体检线路）和渲染进程（判断哪些线路能提前体检）都要用：
 * `huya://` 这类房间号得现场换地址，既不能直接请求，也不该被当成坏线路。
 */
export function isHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test((url ?? '').trim())
}
