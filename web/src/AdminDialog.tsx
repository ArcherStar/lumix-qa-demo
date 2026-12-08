import { useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { apiBaseUrl } from './api'

interface ModelStatus {
  model: string
  keyConfigured: boolean
}

class AdminError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
  }
}

async function adminRequest<T>(action: string, body: Record<string, string>, token?: string): Promise<T> {
  if (!apiBaseUrl) throw new Error('问答服务地址尚未配置。')
  let response: Response
  try {
    response = await fetch(`${apiBaseUrl}/admin/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(25000),
    })
  } catch {
    throw new Error('无法连接管理服务，请检查网络后重试。')
  }
  const data = await response.json().catch(() => null)
  if (!response.ok || !data) throw new AdminError(data?.error ?? '管理服务暂时不可用。', response.status)
  return data as T
}

export default function AdminDialog() {
  const dialog = useRef<HTMLDialogElement>(null)
  const [token, setToken] = useState('')
  const [settings, setSettings] = useState<ModelStatus | null>(null)
  const [model, setModel] = useState('')
  const [minimum, setMinimum] = useState(10)
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean } | null>(null)

  function clearSession() {
    setToken('')
    setSettings(null)
    setModel('')
  }

  async function run(action: () => Promise<void>) {
    setBusy(true)
    setFeedback(null)
    try {
      await action()
    } catch (error) {
      if (token && error instanceof AdminError && error.status === 401) clearSession()
      setFeedback({ text: error instanceof Error ? error.message : '操作失败，请重试。', error: true })
    } finally {
      setBusy(false)
    }
  }

  function login(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = event.currentTarget
    const password = String(new FormData(form).get('password') ?? '')
    void run(async () => {
      const result = await adminRequest<ModelStatus & { token: string; minimum: number }>('login', { password })
      setToken(result.token)
      setMinimum(result.minimum)
      setSettings({ model: result.model, keyConfigured: result.keyConfigured })
      setModel(result.model)
      form.reset()
    })
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = event.currentTarget
    const apiKey = String(new FormData(form).get('apiKey') ?? '')
    void run(async () => {
      const result = await adminRequest<ModelStatus>('settings', { model, apiKey }, token)
      setSettings(result)
      setModel(result.model)
      form.reset()
      setFeedback({ text: '模型配置已生效。' })
    })
  }

  function changePassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = event.currentTarget
    const values = new FormData(form)
    const password = String(values.get('password') ?? '')
    if (password !== values.get('confirmation')) {
      setFeedback({ text: '两次输入的口令不一致。', error: true })
      return
    }
    void run(async () => {
      await adminRequest('password', { password }, token)
      clearSession()
      setFeedback({ text: '口令已更新，请用新口令登录。' })
    })
  }

  return (
    <>
      <button className="admin-entry" type="button" aria-haspopup="dialog" onClick={() => dialog.current?.showModal()}>管理</button>
      <dialog className="admin-dialog" aria-labelledby="admin-title" ref={dialog} onClose={() => {
        dialog.current?.querySelectorAll('form').forEach((form) => form.reset())
        if (settings) setModel(settings.model)
      }}>
        <div className="admin-heading">
          <h2 id="admin-title">{settings ? '模型设置' : '管理员登录'}</h2>
          <button className="admin-close" type="button" aria-label="关闭管理" onClick={() => dialog.current?.close()}>×</button>
        </div>
        {feedback && <p className={`admin-feedback${feedback.error ? ' is-error' : ''}`} role={feedback.error ? 'alert' : 'status'}>{feedback.text}</p>}
        {!settings ? (
          <form onSubmit={login}>
            <label htmlFor="admin-password">管理员口令</label>
            <input id="admin-password" name="password" type="password" autoComplete="current-password" maxLength={512} required />
            <button className="primary-btn" type="submit" disabled={busy}>{busy ? '登录中…' : '登录'}</button>
          </form>
        ) : (
          <>
            <form onSubmit={save}>
              <p className="admin-hint">当前模型：{settings.model} · API Key {settings.keyConfigured ? '已配置' : '尚未配置'}</p>
              <label htmlFor="admin-model">模型名称</label>
              <input id="admin-model" name="model" value={model} onChange={(event) => setModel(event.target.value)} maxLength={160} spellCheck={false} required />
              <label htmlFor="admin-api-key">新 API Key</label>
              <input id="admin-api-key" name="apiKey" type="password" autoComplete="off" maxLength={512} aria-describedby="admin-key-hint" />
              <small id="admin-key-hint" className="admin-hint">留空继续使用当前 Key。</small>
              <button className="primary-btn" type="submit" disabled={busy}>{busy ? '处理中…' : '测试并保存'}</button>
            </form>
            <details className="admin-password-change">
              <summary>修改口令</summary>
              <form onSubmit={changePassword}>
                <label htmlFor="admin-new-password">新口令</label>
                <input id="admin-new-password" name="password" type="password" autoComplete="new-password" minLength={minimum} maxLength={512} required />
                <label htmlFor="admin-confirm-password">确认新口令</label>
                <input id="admin-confirm-password" name="confirmation" type="password" autoComplete="new-password" minLength={minimum} maxLength={512} required />
                <small className="admin-hint">至少 {minimum} 个字符，修改后需重新登录。</small>
                <button className="ghost" type="submit" disabled={busy}>保存新口令</button>
              </form>
            </details>
            <button className="admin-entry admin-logout" type="button" disabled={busy} onClick={() => void run(async () => {
              await adminRequest('logout', {}, token)
              clearSession()
            })}>退出登录</button>
          </>
        )}
      </dialog>
    </>
  )
}
