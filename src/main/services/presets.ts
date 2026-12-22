import type { ConfigSource, SourcePresetInfo } from '@shared/types'

/**
 * 内置影视源预设已移除。
 *
 * 应用不再内置任何影视站点内容，也不再提供「一键添加内置影视源」模板，
 * 全新启动时由用户自行导入订阅地址或本地 JSON 配置。
 * 保留本模块是为了维持 IPC / 类型契约稳定（返回空列表）。
 */

export interface SourcePreset {
  id: string
  name: string
  desc: string
  siteCount: number
  liveCount: number
  config: Record<string, unknown>
}

export const SOURCE_PRESETS: SourcePreset[] = []

export function listPresets(): SourcePresetInfo[] {
  return []
}

export async function addPreset(_id: string): Promise<ConfigSource> {
  throw new Error('本版本已移除内置影视源预设，请手动导入订阅地址')
}

export function refreshPresetFile(_url: string): void {
  // 无内置预设，空操作
}
