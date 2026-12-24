import { globalShortcut, type BrowserWindow } from 'electron'
import { IPC } from '@shared/ipc'
import type { BossKeySettings, BossKeyStatus } from '@shared/types'

let targetWindow: BrowserWindow | null = null
let current: BossKeySettings | null = null
let registeredAccelerator: string | null = null
let registeredPrev: string | null = null
let registeredNext: string | null = null
let lastError: string | undefined
let prevError: string | undefined
let nextError: string | undefined
let suspended = false
let hiddenByBossKey = false

type Slot = 'boss' | 'prev' | 'next'

function unregisterSlot(slot: Slot): void {
  const key =
    slot === 'boss' ? registeredAccelerator : slot === 'prev' ? registeredPrev : registeredNext
  if (!key) return
  try {
    globalShortcut.unregister(key)
  } catch {
    // 忽略注销失败，下一次注册会覆盖
  }
  if (slot === 'boss') registeredAccelerator = null
  else if (slot === 'prev') registeredPrev = null
  else registeredNext = null
}

function unregisterAll(): void {
  unregisterSlot('boss')
  unregisterSlot('prev')
  unregisterSlot('next')
}

function status(): BossKeyStatus {
  const prev = (current?.prevChannel ?? '').trim()
  const next = (current?.nextChannel ?? '').trim()
  return {
    enabled: Boolean(current?.enabled),
    accelerator: current?.accelerator ?? '',
    registered: Boolean(
      registeredAccelerator && globalShortcut.isRegistered(registeredAccelerator)
    ),
    ...(lastError ? { error: lastError } : {}),
    prevChannel: prev,
    nextChannel: next,
    prevRegistered: Boolean(registeredPrev && globalShortcut.isRegistered(registeredPrev)),
    nextRegistered: Boolean(registeredNext && globalShortcut.isRegistered(registeredNext)),
    ...(prevError ? { prevError } : {}),
    ...(nextError ? { nextError } : {})
  }
}

function hideForBossKey(win: BrowserWindow): void {
  const pauseOnHide = current?.pauseOnHide !== false
  // 先通知渲染进程暂停音视频，再隐藏窗口，避免声音多响一拍
  win.webContents.send(IPC.bossKeyVisibility, { hidden: true, pauseOnHide })
  win.hide()
  win.setSkipTaskbar(true)
  hiddenByBossKey = true
}

function showFromBossKey(win: BrowserWindow): void {
  hiddenByBossKey = false
  win.setSkipTaskbar(false)
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
  win.webContents.send(IPC.bossKeyVisibility, {
    hidden: false,
    pauseOnHide: current?.pauseOnHide !== false
  })
}

function toggleBossKey(): void {
  const win = targetWindow
  if (!win || win.isDestroyed()) return
  if (win.isVisible() && !win.isMinimized()) hideForBossKey(win)
  else showFromBossKey(win)
}

function switchChannel(dir: -1 | 1): void {
  const win = targetWindow
  if (!win || win.isDestroyed()) return
  win.webContents.send(IPC.liveSwitchChannel, { dir })
}

function registerSlot(slot: Slot, accelerator: string, handler: () => void): string | undefined {
  const cur = slot === 'boss' ? registeredAccelerator : slot === 'prev' ? registeredPrev : registeredNext
  const normalized = accelerator.trim()
  if (!normalized) {
    unregisterSlot(slot)
    return undefined
  }
  if (cur === normalized && globalShortcut.isRegistered(normalized)) return undefined
  unregisterSlot(slot)
  try {
    if (globalShortcut.register(normalized, handler)) {
      if (slot === 'boss') registeredAccelerator = normalized
      else if (slot === 'prev') registeredPrev = normalized
      else registeredNext = normalized
      return undefined
    }
    return '快捷键已被其他程序占用或不可用，请更换'
  } catch (err) {
    return `快捷键无效：${(err as Error).message}`
  }
}

function registerCurrent(): void {
  if (suspended) {
    unregisterAll()
    return
  }
  lastError = undefined
  prevError = undefined
  nextError = undefined
  if (current?.enabled) {
    lastError = registerSlot('boss', current.accelerator, toggleBossKey)
  } else {
    unregisterSlot('boss')
  }
  // 切台快捷键独立于老板键开关，单独按各自是否填写启用
  prevError = registerSlot('prev', current?.prevChannel ?? '', () => switchChannel(-1))
  nextError = registerSlot('next', current?.nextChannel ?? '', () => switchChannel(1))
}

export function attachBossKeyWindow(win: BrowserWindow): void {
  targetWindow = win
  win.on('closed', () => {
    if (targetWindow === win) targetWindow = null
  })
  // 被系统/其他方式重新显示时，恢复任务栏图标并通知渲染进程
  win.on('show', () => {
    if (!hiddenByBossKey) return
    hiddenByBossKey = false
    win.setSkipTaskbar(false)
    win.webContents.send(IPC.bossKeyVisibility, {
      hidden: false,
      pauseOnHide: current?.pauseOnHide !== false
    })
  })
}

export function applyBossKey(settings: BossKeySettings): BossKeyStatus {
  current = {
    enabled: Boolean(settings.enabled),
    accelerator: (settings.accelerator ?? '').trim(),
    pauseOnHide: settings.pauseOnHide !== false,
    prevChannel: (settings.prevChannel ?? '').trim(),
    nextChannel: (settings.nextChannel ?? '').trim()
  }
  registerCurrent()
  return status()
}

export function getBossKeyStatus(): BossKeyStatus {
  return status()
}

/** 录制新快捷键时临时注销旧全局快捷键，避免按下旧老板键把窗口隐藏 / 触发切台 */
export function setBossKeySuspended(flag: boolean): BossKeyStatus {
  if (suspended === flag) return status()
  suspended = flag
  if (flag) unregisterAll()
  else registerCurrent()
  return status()
}

export function disposeBossKey(): void {
  unregisterAll()
  suspended = false
  targetWindow = null
}
