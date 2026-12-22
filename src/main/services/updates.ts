import type { AppUpdateResult } from '@shared/types'
import { DEFAULT_UPDATE_REPO, normalizeUpdateRepo } from '@shared/updates'
import { decodeResponse, request } from './http'

function parseVersion(version: string): { parts: bigint[]; prerelease: boolean } | null {
  const match = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[\da-z.-]+)?(?:\+[\da-z.-]+)?$/i.exec(version.trim())
  if (!match) return null
  return { parts: match.slice(1, 4).map(BigInt), prerelease: Boolean(match[4]) }
}

export async function checkForUpdate(
  currentVersion: string,
  repository: string = DEFAULT_UPDATE_REPO
): Promise<AppUpdateResult> {
  const current = parseVersion(currentVersion)
  if (!current) return { status: 'error', message: '无法识别当前应用版本号' }
  const repo = normalizeUpdateRepo(repository)
  const latestReleaseApi = `https://api.github.com/repos/${repo}/releases/latest`

  try {
    const response = await request(latestReleaseApi, {
      header: { Accept: 'application/vnd.github+json' },
      timeout: 10,
      allowHttpError: true
    })
    if (response.status === 404) return { status: 'no-release' }
    if (!response.ok) {
      return { status: 'error', message: `检查更新失败，GitHub 返回 HTTP ${response.status}` }
    }

    const release = JSON.parse(decodeResponse(response, 'utf-8')) as {
      tag_name?: unknown
      draft?: boolean
      prerelease?: boolean
    } | null
    if (release?.draft || release?.prerelease) return { status: 'no-release' }
    const tag = typeof release?.tag_name === 'string' ? release.tag_name.trim() : ''
    const latest = parseVersion(tag)
    if (!latest) return { status: 'error', message: '无法识别 GitHub 发布版本号' }
    if (latest.prerelease) return { status: 'no-release' }

    const changedPart = latest.parts.findIndex((part, i) => part !== current.parts[i])
    const available = changedPart < 0 ? current.prerelease : latest.parts[changedPart] > current.parts[changedPart]
    const version = tag.replace(/^v/i, '')
    if (!available) return { status: 'up-to-date', version }
    return {
      status: 'available',
      version,
      releaseUrl: `https://github.com/${repo}/releases/tag/${encodeURIComponent(tag)}`
    }
  } catch {
    return { status: 'error', message: '暂时无法获取 GitHub 发布信息，请稍后重试' }
  }
}
