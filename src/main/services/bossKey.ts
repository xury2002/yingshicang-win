import { globalShortcut, type BrowserWindow } from 'electron'
import { IPC } from '@shared/ipc'
import type { BossKeySettings, BossKeyStatus } from '@shared/types'

let targetWindow: BrowserWindow | null = null
let current: BossKeySettings | null = null
let registeredAccelerator: string | null = null
let lastError: string | undefined
let suspended = false
let hiddenByBossKey = false

function unregisterCurrent(): void {
  if (!registeredAccelerator) return
  try {
    globalShortcut.unregister(registeredAccelerator)
  } catch {
    // 忽略注销失败，下一次注册会覆盖
  }
  registeredAccelerator = null
}

function status(): BossKeyStatus {
  return {
    enabled: Boolean(current?.enabled),
    accelerator: current?.accelerator ?? '',
    registered: Boolean(
      registeredAccelerator && globalShortcut.isRegistered(registeredAccelerator)
    ),
    ...(lastError ? { error: lastError } : {})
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

function registerCurrent(): void {
  if (!current?.enabled || suspended) {
    unregisterCurrent()
    return
  }
  if (
    registeredAccelerator === current.accelerator &&
    globalShortcut.isRegistered(current.accelerator)
  ) {
    lastError = undefined
    return
  }
  unregisterCurrent()
  const accelerator = current.accelerator.trim()
  if (!accelerator) {
    lastError = '未设置快捷键'
    return
  }
  try {
    const ok = globalShortcut.register(accelerator, toggleBossKey)
    if (ok) {
      registeredAccelerator = accelerator
      lastError = undefined
    } else {
      lastError = '快捷键已被其他程序占用或不可用，请更换'
    }
  } catch (err) {
    lastError = `快捷键无效：${(err as Error).message}`
  }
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
    pauseOnHide: settings.pauseOnHide !== false
  }
  lastError = undefined
  registerCurrent()
  return status()
}

export function getBossKeyStatus(): BossKeyStatus {
  return status()
}

/** 录制新快捷键时临时注销旧快捷键，避免按下旧老板键把窗口隐藏 */
export function setBossKeySuspended(flag: boolean): BossKeyStatus {
  if (suspended === flag) return status()
  suspended = flag
  if (flag) {
    unregisterCurrent()
  } else {
    registerCurrent()
  }
  return status()
}

export function disposeBossKey(): void {
  unregisterCurrent()
  suspended = false
  targetWindow = null
}
