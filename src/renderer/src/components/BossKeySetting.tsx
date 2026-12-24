import { useCallback, useEffect, useRef, useState } from 'react'
import type { BossKeyStatus } from '@shared/types'
import { Switch } from '@/components/Switch'
import { useApp } from '@/store/useApp'

const DEFAULT_ACCELERATOR = 'Ctrl+Shift+B'
const MODIFIER_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta'])

function formatAccelerator(value: string): string {
  return value
    .split('+')
    .filter(Boolean)
    .map((part) => {
      switch (part.toLowerCase()) {
        case 'commandorcontrol':
        case 'cmdorctrl':
        case 'control':
        case 'ctrl':
          return 'Ctrl'
        case 'command':
        case 'cmd':
          return 'Cmd'
        case 'alt':
        case 'option':
          return 'Alt'
        case 'shift':
          return 'Shift'
        case 'super':
        case 'meta':
          return 'Win'
        default:
          return part.length === 1 ? part.toUpperCase() : part
      }
    })
    .join('+')
}

function buildAccelerator(event: KeyboardEvent): string | null {
  const mods: string[] = []
  if (event.ctrlKey) mods.push('Control')
  if (event.altKey) mods.push('Alt')
  if (event.shiftKey) mods.push('Shift')
  if (event.metaKey) mods.push('Super')
  if (!mods.length) return null
  let key = ''
  if (/^Key[A-Z]$/.test(event.code)) key = event.code.slice(3)
  else if (/^Digit[0-9]$/.test(event.code)) key = event.code.slice(5)
  else if (/^F(?:[1-9]|1[0-2])$/.test(event.key)) key = event.key
  else return null
  return [...mods, key].join('+')
}

export function BossKeySetting(): JSX.Element {
  const settings = useApp((s) => s.settings)
  const updateSettings = useApp((s) => s.updateSettings)
  const notify = useApp((s) => s.notify)
  const boss = settings?.bossKey ?? {
    enabled: false,
    accelerator: DEFAULT_ACCELERATOR,
    pauseOnHide: true
  }
  const [recording, setRecording] = useState(false)
  const [status, setStatus] = useState<BossKeyStatus | null>(null)
  const [error, setError] = useState('')
  const recordingRef = useRef(false)
  recordingRef.current = recording

  const refreshStatus = useCallback(async (): Promise<void> => {
    try {
      if (!window.api?.bossKey) return
      const next = await window.api.bossKey.status()
      setStatus(next)
      if (!next.enabled) setError('')
    } catch (err) {
      setError((err as Error).message)
    }
  }, [])

  useEffect(() => {
    void refreshStatus()
  }, [refreshStatus, boss.enabled, boss.accelerator])

  useEffect(() => {
    if (!recording) return
    const onKeyDown = (event: KeyboardEvent): void => {
      event.preventDefault()
      event.stopPropagation()
      if (event.key === 'Escape') {
        setRecording(false)
        setError('')
        void window.api.bossKey
          .setSuspended(false)
          .then(setStatus)
          .catch(() => undefined)
        return
      }
      if (MODIFIER_KEYS.has(event.key)) return
      const accelerator = buildAccelerator(event)
      if (!accelerator) {
        setError('请按 Ctrl / Alt / Shift 之一加字母、数字或 F1–F12；Esc 取消')
        return
      }
      setRecording(false)
      setError('')
      void (async () => {
        try {
          await updateSettings({
            bossKey: { ...boss, accelerator, enabled: true }
          })
          const next = await window.api.bossKey.setSuspended(false)
          setStatus(next)
          if (next.registered) {
            notify(`老板键已设置为 ${formatAccelerator(accelerator)}`, 'success')
          } else if (next.error) {
            setError(next.error)
            notify(next.error, 'warn')
          }
        } catch (err) {
          setError((err as Error).message)
          void window.api.bossKey.setSuspended(false).catch(() => undefined)
        }
      })()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [recording, boss, notify, updateSettings])

  useEffect(() => {
    return () => {
      if (recordingRef.current && window.api?.bossKey) {
        void window.api.bossKey.setSuspended(false).catch(() => undefined)
      }
    }
  }, [])

  const startRecording = (): void => {
    if (!window.api?.bossKey) {
      setError('当前版本不支持老板键，请更新应用后重试')
      return
    }
    setError('')
    void window.api.bossKey
      .setSuspended(true)
      .then((next) => {
        setStatus(next)
        setRecording(true)
      })
      .catch((err: Error) => setError(err.message))
  }

  const cancelRecording = (): void => {
    setRecording(false)
    setError('')
    void window.api.bossKey
      .setSuspended(false)
      .then(setStatus)
      .catch(() => undefined)
  }

  const toggleEnabled = (next: boolean): void => {
    void (async () => {
      try {
        await updateSettings({ bossKey: { ...boss, enabled: next } })
        const state = await window.api.bossKey.status()
        setStatus(state)
        if (next && !state.registered) {
          setError(state.error || '快捷键未生效，请更换快捷键')
        } else {
          setError('')
          if (next) notify(`老板键已启用：${formatAccelerator(boss.accelerator)}`, 'success')
        }
      } catch (err) {
        setError((err as Error).message)
      }
    })()
  }

  const togglePause = (next: boolean): void => {
    void updateSettings({ bossKey: { ...boss, pauseOnHide: next } })
  }

  const statusText = recording
    ? '正在录制快捷键，请按下新的组合键（Esc 或点击按钮取消）'
    : error
      ? error
      : boss.enabled && status?.registered
        ? `已生效：按 ${formatAccelerator(status.accelerator || boss.accelerator)} 隐藏 / 恢复窗口`
        : boss.enabled && status && !status.registered
          ? status.error || '快捷键未生效，可能被其他程序占用，请更换快捷键'
          : '未启用'

  return (
    <section className="setting-group">
      <div className="section-head">
        <div className="section-title">老板键</div>
        <div className="section-more">全局快捷键，一键隐藏 / 恢复窗口</div>
      </div>
      <div className="panel">
        <div className="setting-row">
          <div className="setting-row-info">
            <div className="setting-row-title">启用老板键</div>
            <div className="setting-row-desc">
              按下快捷键立即隐藏窗口与任务栏图标；再按一次恢复。隐藏后应用仍在后台运行。
            </div>
          </div>
          <div className="setting-row-ctrl">
            <Switch checked={boss.enabled} onChange={toggleEnabled} />
          </div>
        </div>
        <div className="setting-row">
          <div className="setting-row-info">
            <div className="setting-row-title">快捷键</div>
            <div className="setting-row-desc">
              点击后按下组合键，至少包含 Ctrl / Alt / Shift 之一，支持字母、数字与 F1–F12；Esc 取消。
            </div>
          </div>
          <div className="setting-row-ctrl" style={{ width: 220 }}>
            <button
              type="button"
              className={`btn btn-sm${recording ? ' btn-primary' : ''}`}
              style={{ width: '100%', justifyContent: 'center' }}
              onClick={() => {
                if (recording) cancelRecording()
                else startRecording()
              }}
            >
              {recording ? '请按下新的组合键…' : formatAccelerator(boss.accelerator || DEFAULT_ACCELERATOR)}
            </button>
          </div>
        </div>
        <div className="setting-row">
          <div className="setting-row-info">
            <div className="setting-row-title">隐藏时暂停播放</div>
            <div className="setting-row-desc">
              避免隐藏窗口后视频或直播声音继续播放；恢复窗口后不会自动续播。
            </div>
          </div>
          <div className="setting-row-ctrl">
            <Switch checked={boss.pauseOnHide !== false} onChange={togglePause} />
          </div>
        </div>
        <div className="field-hint" style={error ? { color: 'var(--danger)' } : undefined}>
          {statusText}
        </div>
      </div>
    </section>
  )
}
