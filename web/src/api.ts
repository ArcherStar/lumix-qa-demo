export const apiBaseUrl = (import.meta.env.VITE_API_URL as string | undefined)?.replace(/\/+$/, '') ?? ''

export const apiConfigured = apiBaseUrl !== ''

export interface Snippet {
  n: number
  page: string
  text: string
}

export class ApiError extends Error {
  status: number
  reason: string

  constructor(status: number, reason: string) {
    super('api ' + status + ' ' + reason)
    this.status = status
    this.reason = reason
  }
}

async function post<T>(body: unknown): Promise<T> {
  if (!apiConfigured) throw new ApiError(0, 'not_configured')
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 30000)
  try {
    const res = await fetch(apiBaseUrl + '/api', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    })
    const data = (await res.json().catch(() => ({}))) as { error?: string; reason?: string }
    if (!res.ok) throw new ApiError(res.status, data.reason ?? data.error ?? 'unknown')
    return data as T
  } catch (e) {
    if (e instanceof ApiError) throw e
    throw new ApiError(-1, 'network')
  } finally {
    clearTimeout(timer)
  }
}

export async function askRewrite(question: string, product = ''): Promise<string[]> {
  const r = await post<{ keywords?: string[] }>({ action: 'rewrite', question, product })
  return Array.isArray(r.keywords) ? r.keywords : []
}

export async function askAnswer(question: string, snippets: Snippet[], product = ''): Promise<string> {
  const r = await post<{ text?: string }>({ action: 'answer', question, snippets, product })
  return r.text ?? ''
}

export function describeError(e: unknown): string {
  if (!(e instanceof ApiError)) return '出现未知错误'
  if (e.reason === 'not_configured') return '尚未配置问答接口'
  if (e.status === 429) {
    if (e.reason === 'daily_quota') return '今日问答额度已用完'
    if (e.reason === 'ip_day') return '您今天的提问次数已达上限'
    return '提问太频繁，请稍后再试'
  }
  if (e.status === -1) return '网络连接失败或超时'
  return 'AI 服务暂时不可用'
}
