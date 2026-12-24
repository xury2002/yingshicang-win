import { useCallback, useEffect, useRef, useState } from 'react'
import type { BossKeySettings, BossKeyStatus } from '@shared/types'
import { Switch } from '@/components/Switch'
import { useApp } from '@/store/useApp'

const DEFAULT_ACCELERATOR = 'Ctrl+Shift+B'
const MODIFIER_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta'])
type RecordSlot = 'boss' | 'prev' | 'next'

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

const SLOT_LABEL: Record<RecordSlot, string> = {
  boss: '老板键',
  prev: '切换上一个台',
  next: '切换下一个台'
}

export function BossKeySetting(): JSX.Element {
  const settings = useApp((s) => s.settings)
  const updateSettings = useApp((s) => s.updateSettings)
  const notify = useApp((s) => s.notify)
  const boss: BossKeySettings = settings?.bossKey ?? {
    enabled: false,
    accelerator: DEFAULT_ACCELERATOR,
    pauseOnHide: true
  }
  const [recording, setRecording] = useState<RecordSlot | null>(null)
  const [status, setStatus] = useState<BossKeyStatus | null>(null)
  const [error, setError] = useState('')
  const recordingRef = useRef<RecordSlot | null>(null)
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
  }, [refreshStatus, boss.enabled, boss.accelerator, boss.prevChannel, boss.nextChannel])

  useEffect(() => {
    if (!recording) return
    const onKeyDown = (event: KeyboardEvent): void => {
      event.preventDefault()
      event.stopPropagation()
      const slot = recording
      if (event.key === 'Escape' || event.key === 'Delete' || event.key === 'Backspace') {
        const clear = event.key !== 'Escape'
        setRecording(null)
        setError('')
        void (async () => {
          try {
            if (clear) {
              const patch: Partial<BossKeySettings> =
                slot === 'boss'
                  ? { accelerator: '' }
                  : slot === 'prev'
                    ? { prevChannel: '' }
                    : { nextChannel: '' }
              await updateSettings({ bossKey: { ...boss, ...patch } })
              notify(`已清除${SLOT_LABEL[slot]}快捷键`, 'success')
            }
            const next = await window.api.bossKey.setSuspended(false)
            setStatus(next)
          } catch (err) {
            setError((err as Error).message)
            void window.api.bossKey.setSuspended(false).catch(() => undefined)
          }
        })()
        return
      }
      if (MODIFIER_KEYS.has(event.key)) return
      const accelerator = buildAccelerator(event)
      if (!accelerator) {
        setError('请按 Ctrl / Alt / Shift 之一加字母、数字或 F1–F12；Esc 取消、Delete 清除')
        return
      }
      setRecording(null)
      setError('')
      void (async () => {
        try {
          const patch: Partial<BossKeySettings> =
            slot === 'boss'
              ? { accelerator, enabled: true }
              : slot === 'prev'
                ? { prevChannel: accelerator }
                : { nextChannel: accelerator }
          await updateSettings({ bossKey: { ...boss, ...patch } })
          const next = await window.api.bossKey.setSuspended(false)
          setStatus(next)
          const slotError =
            slot === 'boss' ? next.error : slot === 'prev' ? next.prevError : next.nextError
          const slotRegistered =
            slot === 'boss'
              ? next.registered
              : slot === 'prev'
                ? next.prevRegistered
                : next.nextRegistered
          if (slotRegistered) {
            notify(`${SLOT_LABEL[slot]}已设置为 ${formatAccelerator(accelerator)}`, 'success')
          } else if (slotError) {
            setError(slotError)
            notify(slotError, 'warn')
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

  const startRecording = (slot: RecordSlot): void => {
    if (!window.api?.bossKey) {
      setError('当前版本不支持全局快捷键，请更新应用后重试')
      return
    }
    setError('')
    void window.api.bossKey
      .setSuspended(true)
      .then((next) => {
        setStatus(next)
        setRecording(slot)
      })
      .catch((err: Error) => setError(err.message))
  }

  const cancelRecording = (): void => {
    setRecording(null)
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

  const clearChannelKey = (slot: 'prev' | 'next'): void => {
    const patch: Partial<BossKeySettings> =
      slot === 'prev' ? { prevChannel: '' } : { nextChannel: '' }
    void updateSettings({ bossKey: { ...boss, ...patch } })
  }

  const statusText = recording
    ? `正在录制${SLOT_LABEL[recording]}，请按下新的组合键（Esc 取消、Delete 清除）`
    : error
      ? error
      : boss.enabled && status?.registered
        ? `已生效：按 ${formatAccelerator(status.accelerator || boss.accelerator)} 隐藏 / 恢复窗口`
        : boss.enabled && status && !status.registered
          ? status.error || '快捷键未生效，可能被其他程序占用，请更换快捷键'
          : '未启用'

  const renderKeyButton = (slot: RecordSlot, value: string, registered?: boolean): JSX.Element => {
    const active = recording === slot
    return (
      <div className="setting-row-ctrl" style={{ width: 220, display: 'flex', gap: 6 }}>
        <button
          type="button"
          className={`btn btn-sm${active ? ' btn-primary' : ''}`}
          style={{ flex: 1, justifyContent: 'center' }}
          onClick={() => {
            if (active) cancelRecording()
            else startRecording(slot)
          }}
        >
          {active
            ? '请按下新的组合键…'
            : value
              ? formatAccelerator(value)
              : '点击录制快捷键'}
        </button>
        {slot !== 'boss' && value && !active ? (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            title={`清除${SLOT_LABEL[slot]}快捷键`}
            onClick={() => clearChannelKey(slot)}
          >
            清除
          </button>
        ) : null}
        {value && registered === false && !active ? (
          <span className="tag tag-outline" title="快捷键未生效，可能被占用">
            未生效
          </span>
        ) : null}
      </div>
    )
  }

  return (
    <section className="setting-group">
      <div className="section-head">
        <div className="section-title">老板键</div>
        <div className="section-more">全局快捷键，一键隐藏 / 恢复窗口与直播切台</div>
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
              点击后按下组合键，至少包含 Ctrl / Alt / Shift 之一，支持字母、数字与 F1–F12；Esc 取消、Delete 清除。
            </div>
          </div>
          {renderKeyButton('boss', boss.accelerator || DEFAULT_ACCELERATOR, status?.registered)}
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
        <div className="setting-row">
          <div className="setting-row-info">
            <div className="setting-row-title">切换上一个台</div>
            <div className="setting-row-desc">
              在直播页按此全局快捷键切到上一个频道；与触摸板右滑、键盘 ← 方向键等效。
            </div>
          </div>
          {renderKeyButton('prev', boss.prevChannel || '', status?.prevRegistered)}
        </div>
        <div className="setting-row">
          <div className="setting-row-info">
            <div className="setting-row-title">切换下一个台</div>
            <div className="setting-row-desc">
              在直播页按此全局快捷键切到下一个频道；与触摸板左滑、键盘 → 方向键等效。
            </div>
          </div>
          {renderKeyButton('next', boss.nextChannel || '', status?.nextRegistered)}
        </div>
        <div className="field-hint" style={error ? { color: 'var(--danger)' } : undefined}>
          {statusText}
        </div>
      </div>
    </section>
  )
}
