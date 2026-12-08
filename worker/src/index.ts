import { rewriteSystem, answerSystem } from './prompts'
import { handleAdmin } from './admin'
import type { AdminBindings } from './admin'
import { fetchCompletion, readCompletion, resolveSettings } from './settings'
import type { ModelSettings } from './settings'

export { ModelSettingsStore } from './settings'

export interface Env extends AdminBindings {
  ALLOWED_ORIGIN?: string
  DAILY_LIMIT?: string
  IP_PER_MIN?: string
  IP_PER_DAY?: string
  LIMITER: DurableObjectNamespace
}

interface Snippet {
  n: number
  page: string
  text: string
}

const MAX_QUESTION = 200
const MAX_SNIPPETS = 8
const MAX_SNIPPET_LEN = 800

function cors(env: Env): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN || '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Vary': 'Origin',
  }
}

function json(env: Env, body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...cors(env) },
  })
}

function num(v: string | undefined, d: number): number {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : d
}

function parseSnippets(v: unknown): Snippet[] | null {
  if (!Array.isArray(v) || v.length === 0 || v.length > MAX_SNIPPETS) return null
  const out: Snippet[] = []
  for (const x of v) {
    if (!x || typeof x !== 'object') return null
    const o = x as Record<string, unknown>
    if (typeof o.n !== 'number' || typeof o.page !== 'string' || typeof o.text !== 'string') return null
    out.push({ n: o.n, page: o.page.slice(0, 10), text: o.text.slice(0, MAX_SNIPPET_LEN) })
  }
  return out
}

async function callUpstream(baseUrl: string, settings: ModelSettings, system: string, user: string, maxTokens: number): Promise<string> {
  let lastErr = 'unknown'
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 500 * attempt))
    try {
      const response = await fetchCompletion(baseUrl, settings, [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ], maxTokens)
      if (response.ok) {
        const text = await readCompletion(response)
        if (text) return text
        lastErr = 'empty'
        continue
      }
      lastErr = 'status ' + response.status
      if (response.status < 500 && response.status !== 429) break
    } catch {
      lastErr = 'network or invalid response'
    }
  }
  console.log('upstream failed: ' + lastErr)
  throw new Error('upstream ' + lastErr)
}

function parseKeywords(raw: string): string[] {
  const m = raw.match(/\{[\s\S]*\}/)
  if (!m) return []
  try {
    const o = JSON.parse(m[0]) as { keywords?: unknown }
    if (!Array.isArray(o.keywords)) return []
    return o.keywords.filter((k): k is string => typeof k === 'string').map((k) => k.slice(0, 20)).slice(0, 12)
  } catch {
    return []
  }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url)
    if (url.pathname === '/admin' || url.pathname.startsWith('/admin/')) return handleAdmin(req, url, env)
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(env) })
    if (req.method !== 'POST' || url.pathname !== '/api') return json(env, { error: 'not_found' }, 404)

    let body: Record<string, unknown>
    try {
      body = (await req.json()) as Record<string, unknown>
    } catch {
      return json(env, { error: 'bad_json' }, 400)
    }
    const question = typeof body.question === 'string' ? body.question.trim() : ''
    if (!question || question.length > MAX_QUESTION) return json(env, { error: 'bad_question' }, 400)
    const rawProduct = typeof body.product === 'string' ? body.product.trim() : ''
    const product = rawProduct && rawProduct.length <= 40 && !/[<>{}`"]/.test(rawProduct) && !rawProduct.includes('\n') ? rawProduct : '松下 LUMIX 相机'
    const action = body.action
    if (action !== 'rewrite' && action !== 'answer') return json(env, { error: 'bad_action' }, 400)
    const snippets = action === 'answer' ? parseSnippets(body.snippets) : null
    if (action === 'answer' && !snippets) return json(env, { error: 'bad_snippets' }, 400)

    const ip = req.headers.get('CF-Connecting-IP') ?? 'unknown'
    const stub = env.LIMITER.get(env.LIMITER.idFromName('global'))
    const lim = await stub.fetch('https://limiter/check', {
      method: 'POST',
      body: JSON.stringify({ ip, ipMin: num(env.IP_PER_MIN, 20), ipDay: num(env.IP_PER_DAY, 400), daily: num(env.DAILY_LIMIT, 6000) }),
    })
    const verdict = (await lim.json()) as { ok: boolean; reason?: string }
    if (!verdict.ok) return json(env, { error: 'rate_limited', reason: verdict.reason }, 429)

    try {
      const settings = await resolveSettings(env)
      if (!settings.apiKey) return json(env, { error: 'upstream_failed' }, 502)
      if (action === 'rewrite') {
        const raw = await callUpstream(env.UPSTREAM_BASE_URL, settings, rewriteSystem(product), question, 200)
        return json(env, { keywords: parseKeywords(raw) })
      }
      const ctx = (snippets as Snippet[]).map((s) => '[' + s.n + '] （第 ' + s.page + ' 页）' + s.text).join('\n\n')
      const user = '说明书片段：\n' + ctx + '\n\n客服的问题：' + question
      const text = await callUpstream(env.UPSTREAM_BASE_URL, settings, answerSystem(product), user, 500)
      return json(env, { text })
    } catch {
      return json(env, { error: 'upstream_failed' }, 502)
    }
  },
}

export class Limiter {
  private state: DurableObjectState

  constructor(state: DurableObjectState) {
    this.state = state
  }

  async fetch(req: Request): Promise<Response> {
    const { ip, ipMin, ipDay, daily } = (await req.json()) as { ip: string; ipMin: number; ipDay: number; daily: number }
    const now = Date.now()
    const day = new Date(now + 8 * 3600 * 1000).toISOString().slice(0, 10)
    const minute = Math.floor(now / 60000)
    const st = this.state.storage

    if ((await st.get<string>('day')) !== day) {
      await st.deleteAll()
      await st.put('day', day)
    }
    const kDay = 'g'
    const kIpDay = 'd:' + ip
    const kIpMin = 'm:' + minute + ':' + ip
    const [g, d, m] = await Promise.all([st.get<number>(kDay), st.get<number>(kIpDay), st.get<number>(kIpMin)])
    if ((g ?? 0) >= daily) return Response.json({ ok: false, reason: 'daily_quota' })
    if ((d ?? 0) >= ipDay) return Response.json({ ok: false, reason: 'ip_day' })
    if ((m ?? 0) >= ipMin) return Response.json({ ok: false, reason: 'ip_minute' })
    await st.put({ [kDay]: (g ?? 0) + 1, [kIpDay]: (d ?? 0) + 1, [kIpMin]: (m ?? 0) + 1 })
    return Response.json({ ok: true })
  }
}
