import { fetchCompletion, readCompletion, resolveSettings } from './settings'
import type { ModelSettings, SettingsBindings } from './settings'

export interface AdminBindings extends SettingsBindings {
  ADMIN_ACCESS_TOKEN?: string
  ADMIN_RATE_LIMIT: RateLimit
  ALLOWED_ORIGIN?: string
}

const encoder = new TextEncoder()
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])
const ADMIN_PATHS = new Set(['/admin/login', '/admin/settings', '/admin/password', '/admin/logout'])

function asHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

async function hash(value: string): Promise<string> {
  return asHex(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value))))
}

async function passwordHash(password: string, salt: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits'])
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: encoder.encode(salt), iterations: 100000 }, key, 256)
  return asHex(new Uint8Array(bits))
}

function matches(actual: string, expected: string): boolean {
  return crypto.subtle.timingSafeEqual(encoder.encode(actual), encoder.encode(expected))
}

async function readBody(request: Request): Promise<Record<string, unknown> | null> {
  if (request.headers.get('Content-Type')?.split(';')[0] !== 'application/json' || !request.body) return null
  const reader = request.body.getReader()
  const decoder = new TextDecoder()
  let bytes = 0
  let body = ''
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > 8192) {
        await reader.cancel()
        return null
      }
      body += decoder.decode(value, { stream: true })
    }
    const data: unknown = JSON.parse(body + decoder.decode())
    return data && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : null
  } catch {
    return null
  }
}

function publicSettings(settings: Awaited<ReturnType<typeof resolveSettings>>) {
  return { model: settings.model, keyConfigured: Boolean(settings.apiKey) }
}

async function verifySettings(baseUrl: string, settings: ModelSettings): Promise<string | null> {
  const signal = AbortSignal.timeout(20000)
  try {
    const response = await fetchCompletion(baseUrl, settings, [{ role: 'user', content: '只回复 OK。' }], 200, signal)
    if (response.status === 401 || response.status === 403) return '中转站拒绝访问，请检查 API Key 和模型权限。'
    if (response.status === 404) return '中转站未找到该模型或接口，请检查模型名称。'
    if (response.status === 429) return '中转站已限流或额度不足，请检查账户额度。'
    if (!response.ok) return `中转站试调失败（HTTP ${response.status}）。`
    if (!await readCompletion(response)) return '中转站未返回回答，请检查模型是否支持聊天接口。'
    return null
  } catch {
    return signal.aborted ? '中转站试调超时，请稍后重试。' : '中转站连接失败或响应格式异常，请稍后重试。'
  }
}

export async function handleAdmin(request: Request, url: URL, env: AdminBindings): Promise<Response> {
  const origin = request.headers.get('Origin')
  const local = LOOPBACK_HOSTS.has(url.hostname) && /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(env.ALLOWED_ORIGIN ?? '')
  const minimum = local ? 4 : 10
  const allowed = origin && origin === env.ALLOWED_ORIGIN
  const headers = new Headers({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', Vary: 'Origin' })
  if (allowed) headers.set('Access-Control-Allow-Origin', origin)
  const json = (data: object, status = 200) => Response.json(data, { status, headers })
  if (origin && !allowed) return json({ error: '请求来源不匹配。' }, 403)

  if (!ADMIN_PATHS.has(url.pathname)) return json({ error: '找不到管理接口。' }, 404)
  if (request.method === 'OPTIONS') {
    headers.set('Access-Control-Allow-Methods', 'POST')
    headers.set('Access-Control-Allow-Headers', 'Content-Type, Authorization')
    return new Response(null, { status: 204, headers })
  }
  if (request.method !== 'POST') return json({ error: '请求方式不正确。' }, 405)

  const store = env.MODEL_SETTINGS.getByName('active')
  const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown'
  const unauthorized = () => json({ error: '请先登录管理员。' }, 401)

  if (url.pathname === '/admin/login') {
    if (!(await env.ADMIN_RATE_LIMIT.limit({ key: `login:${ip}` })).success) return json({ error: '尝试次数过多，请一分钟后重试。' }, 429)
    const password = (await readBody(request))?.password
    if (typeof password !== 'string' || !password || password.length > 512) return json({ error: '请输入管理员口令。' }, 400)
    const saved = await store.getAdminPassword()
    const initial = env.ADMIN_ACCESS_TOKEN
    if (!saved && (!initial || initial.length < minimum)) return json({ error: '管理员口令尚未配置。' }, 503)
    const valid = saved
      ? matches(await passwordHash(password, saved.salt), saved.hash)
      : matches(await hash(password), await hash(initial!))
    if (!valid) return json({ error: '管理员口令不正确。' }, 401)
    const token = asHex(crypto.getRandomValues(new Uint8Array(32)))
    if (!await store.startAdminSession(await hash(token), saved?.hash ?? null)) return unauthorized()
    return json({ token, minimum, ...publicSettings(await resolveSettings(env)) })
  }

  const token = request.headers.get('Authorization')?.match(/^Bearer ([a-f0-9]{64})$/)?.[1]
  if (!token) return unauthorized()
  const sessionId = await hash(token)
  if (!await store.hasAdminSession(sessionId)) return unauthorized()

  if (url.pathname === '/admin/logout') {
    await store.endAdminSession(sessionId)
    return json({ ok: true })
  }

  const body = await readBody(request)
  if (url.pathname === '/admin/password') {
    const password = body?.password
    if (typeof password !== 'string' || password.trim() !== password || password.length < minimum || password.length > 512) {
      return json({ error: `新口令需为 ${minimum}–512 个字符，首尾不能有空格。` }, 400)
    }
    const salt = asHex(crypto.getRandomValues(new Uint8Array(16)))
    if (!await store.saveAdminPassword({ salt, hash: await passwordHash(password, salt) }, sessionId)) return unauthorized()
    return json({ ok: true })
  }

  if (!(await env.ADMIN_RATE_LIMIT.limit({ key: `save:${ip}` })).success) return json({ error: '试调次数过多，请一分钟后重试。' }, 429)
  const model = typeof body?.model === 'string' ? body.model.trim() : ''
  const newKey = typeof body?.apiKey === 'string' ? body.apiKey.trim() : ''
  if (!model || model.length > 160 || /[\x00-\x1f\x7f]/.test(model)) return json({ error: '请输入正确的模型名称。' }, 400)
  if (newKey && !/^[\x21-\x7e]{1,512}$/.test(newKey)) return json({ error: 'API Key 含有无效字符或长度超限。' }, 400)

  const current = await resolveSettings(env)
  const candidate = { model, apiKey: newKey || current.apiKey }
  if (!candidate.apiKey) return json({ error: '请先输入 API Key。' }, 400)
  const error = await verifySettings(env.UPSTREAM_BASE_URL, candidate)
  if (error) return json({ error }, 422)
  if (!await current.store.saveSettings(candidate, current.revision, sessionId)) {
    if (!await store.hasAdminSession(sessionId)) return unauthorized()
    return json({ error: '配置刚被更新，请重试。' }, 409)
  }
  return json({ model, keyConfigured: true })
}
