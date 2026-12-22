import { useCallback, useEffect, useRef, useState } from 'react'
import type { NetdiskAccountStatus, NetdiskProviderId, QrLoginSession } from '@shared/types'
import { Icon } from './icons'

interface Props {
  provider: NetdiskProviderId
  providerName: string
  initialMode?: 'qr' | 'manual'
  onClose: () => void
  onSuccess: (account: NetdiskAccountStatus | undefined) => void
}

export function QrLoginModal({
  provider,
  providerName,
  initialMode = 'qr',
  onClose,
  onSuccess
}: Props): JSX.Element {
  const [mode, setMode] = useState<'qr' | 'manual'>(initialMode)
  const [session, setSession] = useState<QrLoginSession | null>(null)
  const [status, setStatus] = useState<'loading' | 'pending' | 'scanned' | 'expired' | 'error'>('loading')
  const [message, setMessage] = useState('正在生成安全二维码…')
  const [credential, setCredential] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const sessionIdRef = useRef('')

  const cancelCurrent = useCallback((): void => {
    if (sessionIdRef.current) {
      void window.api.netdisk.qrCancel(sessionIdRef.current)
      sessionIdRef.current = ''
    }
  }, [])

  const startQr = useCallback(async (): Promise<void> => {
    cancelCurrent()
    setStatus('loading')
    setMessage('正在生成二维码…')
    setSession(null)
    try {
      const next = await window.api.netdisk.qrStart(provider)
      sessionIdRef.current = next.sessionId
      setSession(next)
      setStatus('pending')
      setMessage(`请使用${providerName} App 扫描二维码`)
    } catch (err) {
      setStatus('error')
      setMessage((err as Error).message)
    }
  }, [cancelCurrent, provider, providerName])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  useEffect(() => {
    if (mode === 'qr') {
      void startQr()
    } else {
      cancelCurrent()
    }
    return () => cancelCurrent()
  }, [mode, startQr, cancelCurrent])

  useEffect(() => {
    if (mode !== 'qr' || !session || (status !== 'pending' && status !== 'scanned')) return
    let polling = false
    const timer = setInterval(async () => {
      if (polling) return
      polling = true
      try {
        const res = await window.api.netdisk.qrPoll(session.sessionId)
        if (res.status === 'confirmed') {
          clearInterval(timer)
          sessionIdRef.current = ''
          onSuccess(res.account)
        } else if (res.status === 'scanned') {
          setStatus('scanned')
          setMessage(res.message ?? '已扫码，请在手机端确认登录')
        } else if (res.status === 'expired') {
          clearInterval(timer)
          sessionIdRef.current = ''
          setStatus('expired')
          setMessage(res.message ?? '二维码已过期，请点击刷新')
        } else if (res.status === 'error') {
          clearInterval(timer)
          sessionIdRef.current = ''
          setStatus('error')
          setMessage(res.message ?? '扫码登录失败')
        }
      } catch (err) {
        setStatus('error')
        setMessage((err as Error).message)
      } finally {
        polling = false
      }
    }, 2000)
    return () => clearInterval(timer)
  }, [mode, session, status, onSuccess])

  const submitManual = async (): Promise<void> => {
    if (!credential.trim()) return
    setSubmitting(true)
    try {
      const account = await window.api.netdisk.setCredential(provider, credential.trim())
      onSuccess(account)
    } catch (err) {
      setStatus('error')
      setMessage((err as Error).message)
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <div className="modal-title">登录{providerName}</div>
          <button type="button" className="btn btn-sm" onClick={onClose}>
            <Icon name="close" size={14} />
          </button>
        </div>

        <div className="chips" style={{ marginBottom: 14 }}>
          <button
            type="button"
            className={`chip ${mode === 'qr' ? 'active' : ''}`}
            onClick={() => setMode('qr')}
          >
            <Icon name="qrcode" size={13} /> 扫码登录
          </button>
          <button
            type="button"
            className={`chip ${mode === 'manual' ? 'active' : ''}`}
            onClick={() => setMode('manual')}
          >
            <Icon name="link" size={13} /> 手动粘贴 {provider === 'alipan' ? 'Refresh Token' : 'Cookie'}
          </button>
        </div>

        {mode === 'qr' ? (
          <div className="qr-box">
            <div className="qr-frame">
              {status === 'loading' ? (
                <span className="spin" />
              ) : session?.qrImageDataUrl ? (
                <img src={session.qrImageDataUrl} alt={`${providerName}登录二维码`} />
              ) : (
                <Icon name="alert" size={28} />
              )}
              {(status === 'expired' || status === 'error') && (
                <button type="button" className="qr-overlay btn btn-sm btn-primary" onClick={() => void startQr()}>
                  <Icon name="refresh" size={13} /> 刷新二维码
                </button>
              )}
            </div>
            <div className={`fs-13 ${status === 'error' || status === 'expired' ? 'text-danger' : 'text-2'}`}>
              {message}
            </div>
            <div className="fs-12 text-3">
              二维码在本地生成，登录凭证仅保存在本机，不会上传至第三方。
            </div>
          </div>
        ) : (
          <div className="field">
            <label>{provider === 'alipan' ? '阿里云盘 Refresh Token' : `${providerName} Cookie`}</label>
            <textarea
              className="input mono"
              rows={4}
              placeholder={
                provider === 'alipan'
                  ? '粘贴从网页端 localStorage.token 拿到的 refresh_token…'
                  : provider === 'baidu'
                    ? '粘贴百度网盘 Cookie（含 BDUSS 与 STOKEN，或仅粘贴 BDUSS 值）…'
                    : '粘贴完整 Cookie 字符串（含 __pus / __puus 等登录凭证）…'
              }
              value={credential}
              onChange={(e) => setCredential(e.target.value)}
            />
            {status === 'error' ? <div className="fs-12 text-danger">{message}</div> : null}
            <div className="hstack" style={{ justifyContent: 'flex-end', marginTop: 8 }}>
              <button type="button" className="btn btn-sm" onClick={onClose}>
                取消
              </button>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={submitting || !credential.trim()}
                onClick={() => void submitManual()}
              >
                {submitting ? <span className="spin" /> : <Icon name="check" size={13} />} 验证并保存
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
