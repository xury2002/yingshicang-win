// 生成应用图标：build/icon.png（512×512）+ build/icon.ico（16/24/32/48/64/128/256）
// 源图：resources/icon-source.jpg（爆米花图标）。用随包内置的 ffmpeg 缩放后加圆角透明遮罩，
// PNG 用 zlib 自己编，ICO 直接内嵌 PNG，不依赖额外图像库。
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const build = join(root, 'build')
const src = join(root, 'resources', 'icon-source.jpg')
const ffmpeg = join(root, 'resources', 'ffmpeg', 'ffmpeg.exe')
mkdirSync(build, { recursive: true })
if (!existsSync(src)) throw new Error(`缺少图标源图：${src}`)
if (!existsSync(ffmpeg)) throw new Error(`缺少内置 ffmpeg：${ffmpeg}`)

// 圆角半径比例与旧图标一致（26..486 圆角 116 ≈ 22.6%）
const RADIUS_RATIO = 0.22
const SS = 4

function insideRoundRect(x, y, size, r) {
  const min = 0
  const max = size
  if (x < min || x > max || y < min || y > max) return false
  const cx = Math.min(Math.max(x, min + r), max - r)
  const cy = Math.min(Math.max(y, min + r), max - r)
  const dx = x - cx
  const dy = y - cy
  return dx * dx + dy * dy <= r * r
}

/** 用 ffmpeg 把源图缩放到 size×size，再给四角加圆角透明遮罩 */
function render(size) {
  const raw = execFileSync(
    ffmpeg,
    ['-v', 'error', '-i', src, '-vf', `scale=${size}:${size}:flags=lanczos`, '-f', 'rawvideo', '-pix_fmt', 'rgba', '-'],
    { maxBuffer: size * size * 4 + 1024 * 1024 }
  )
  if (raw.length !== size * size * 4) throw new Error(`ffmpeg 输出尺寸异常：${raw.length}`)
  const out = Buffer.from(raw)
  const r = size * RADIUS_RATIO
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      // 先快速判断：远离四角的像素直接保留不透明
      const nearCorner = (px < r && py < r) || (px >= size - r && py < r) || (px < r && py >= size - r) || (px >= size - r && py >= size - r)
      if (!nearCorner) continue
      let hit = 0
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          if (insideRoundRect(px + (sx + 0.5) / SS, py + (sy + 0.5) / SS, size, r)) hit++
        }
      }
      const i = (py * size + px) * 4
      if (hit === 0) {
        out[i + 3] = 0
      } else if (hit < SS * SS) {
        out[i + 3] = Math.round((hit / (SS * SS)) * 255)
      }
    }
  }
  return out
}

// ---------- PNG 编码 ----------

const CRC_TABLE = (() => {
  const t = new Int32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c
  }
  return t
})()

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body), 0)
  return Buffer.concat([len, body, crc])
}

function encodePng(size, rgba) {
  const stride = size * 4
  const raw = Buffer.alloc((stride + 1) * size)
  for (let y = 0; y < size; y++) {
    raw[y * (stride + 1)] = 0 // filter: none
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ])
}

// ---------- 输出 ----------

const png512 = encodePng(512, render(512))
writeFileSync(join(build, 'icon.png'), png512)
console.log(`wrote ${join(build, 'icon.png')}  ${png512.length} bytes`)

const sizes = [16, 24, 32, 48, 64, 128, 256]
const blobs = sizes.map((s) => encodePng(s, render(s)))

const header = Buffer.alloc(6)
header.writeUInt16LE(0, 0)
header.writeUInt16LE(1, 2)
header.writeUInt16LE(sizes.length, 4)
const entries = Buffer.alloc(16 * sizes.length)
let offset = 6 + entries.length
sizes.forEach((s, i) => {
  const o = i * 16
  entries[o] = s >= 256 ? 0 : s
  entries[o + 1] = s >= 256 ? 0 : s
  entries[o + 2] = 0
  entries[o + 3] = 0
  entries.writeUInt16LE(1, o + 4)
  entries.writeUInt16LE(32, o + 6)
  entries.writeUInt32LE(blobs[i].length, o + 8)
  entries.writeUInt32LE(offset, o + 12)
  offset += blobs[i].length
})
const ico = Buffer.concat([header, entries, ...blobs])
writeFileSync(join(build, 'icon.ico'), ico)
console.log(`wrote ${join(build, 'icon.ico')}  ${ico.length} bytes  (${sizes.join('/')})`)
