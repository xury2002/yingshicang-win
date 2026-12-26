/**
 * 分享文件：纯本地文本文件，支持两种形态
 *  - .yhshare：内容即本地压缩分享码（YH2- / YH1- 开头）
 *  - .json：标准配置源 JSON（sites + lives，可直接导入配置源）或旧版分享 JSON
 * 导入时读取文本后统一复用现有分享解析与导入逻辑。
 */

const EXT = '.yhshare'
const EXT_JSON = '.json'

function stamp(): string {
  const d = new Date()
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`
}

function triggerDownload(text: string, filename: string, mime: string): void {
  const blob = new Blob([text], { type: mime })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/** 把分享码导出为 .yhshare 文件并触发下载 */
export function downloadShareFile(code: string): void {
  triggerDownload(code.trim(), `爆米花分享-${stamp()}${EXT}`, 'text/plain;charset=utf-8')
}

/** 把可读分享 JSON 导出为 .json 文件并触发下载 */
export function downloadShareJsonFile(json: string): void {
  triggerDownload(json.trim(), `爆米花分享-${stamp()}${EXT_JSON}`, 'application/json;charset=utf-8')
}

/** 读取 .yhshare 或 .json 分享文件，返回其中的分享文本 */
export async function readShareFile(file: File): Promise<string> {
  const text = (await file.text()).replace(/^\uFEFF/, '').trim()
  if (!text) throw new Error('文件内容为空')
  if (text.startsWith('{')) return text
  if (/^YH[12]-/.test(text)) return text
  throw new Error('不是有效的 .yhshare 或 .json 分享文件')
}
