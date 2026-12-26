/** 默认升级通道：项目开源仓库的 GitHub Releases */
export const DEFAULT_UPDATE_REPO = 'xury2002/baomihua-win'

/**
 * 归一化用户填写的升级仓库。
 * 支持 `owner/repo`、`https://github.com/owner/repo`、`.../releases` 等常见写法；
 * 非法输入回退到默认仓库，避免拼出错误的 GitHub API 地址。
 */
export function normalizeUpdateRepo(value: string | undefined | null): string {
  const raw = (value ?? '').trim().replace(/\.git$/i, '')
  const match = /(?:https?:\/\/)?(?:www\.)?github\.com\/+([\w.-]+)\/+([\w.-]+)/i.exec(raw)
  if (match) return `${match[1]}/${match[2]}`
  if (/^[\w.-]+\/[\w.-]+$/.test(raw)) return raw
  return DEFAULT_UPDATE_REPO
}
