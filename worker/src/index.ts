import { rewriteSystem, answerSystem } from './prompts'

export interface Env {
  UPSTREAM_BASE_URL: string
  UPSTREAM_API_KEY: string
  MODEL: string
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

async function callUpstream(env: Env, system: string, user: string, maxTokens: number): Promise<string> {
  const base = env.UPSTREAM_BASE_URL.replace(/\/+$/, '')
  const body = JSON.stringify({
    model: env.MODEL,
    temperature: 0.1,
    max_tokens: maxTokens,
    stream: false,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
  })
  let lastErr = 'unknown'
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 500 * attempt))
    try {
      const res = await fetch(base + '/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + env.UPSTREAM_API_KEY },
        body,
      })
      if (res.ok) {
        const data = (await res.json()) as { choices?: { message?: { content?: string } }[] }
        const text = data.choices?.[0]?.message?.content?.trim() ?? ''
        if (text) return text
        lastErr = 'empty'
        continue
      }
      lastErr = 'status ' + res.status
      if (res.status < 500 && res.status !== 429) break
    } catch (e) {
      lastErr = 'network ' + String(e).slice(0, 80)
    }
  }
  console.log('upstream failed: ' + lastErr)
  throw new Error('upstream ' + lastErr)
}

// TEMP-PROBE-START
async function probeUpstream(env: Env, question: string): Promise<unknown> {
  const base = env.UPSTREAM_BASE_URL.replace(/\/+$/, '')
  const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + env.UPSTREAM_API_KEY }
  const q = question
  const msgs = [{ role: 'user', content: q }]
  const variants: { name: string; path: string; body: unknown }[] = [
    { name: 'plain', path: '/chat/completions', body: { model: env.MODEL, max_tokens: 400, messages: msgs } },
    { name: 'chat_tools_web_search', path: '/chat/completions', body: { model: env.MODEL, max_tokens: 400, messages: msgs, tools: [{ type: 'web_search' }] } },
    { name: 'chat_web_search_options', path: '/chat/completions', body: { model: env.MODEL, max_tokens: 400, messages: msgs, web_search_options: {} } },
    { name: 'responses_web_search', path: '/responses', body: { model: env.MODEL, input: q, tools: [{ type: 'web_search' }], max_output_tokens: 600 } },
    { name: 'responses_web_search_preview', path: '/responses', body: { model: env.MODEL, input: q, tools: [{ type: 'web_search_preview' }], max_output_tokens: 600 } },
  ]
  const out: Record<string, unknown> = {}
  for (const v of variants) {
    const t0 = Date.now()
    try {
      const res = await fetch(base + v.path, { method: 'POST', headers, body: JSON.stringify(v.body) })
      const txt = await res.text()
      out[v.name] = { status: res.status, ms: Date.now() - t0, head: txt.slice(0, 700), hasUrl: /https?:\/\//.test(txt), hasAnnotations: /annotations|url_citation|web_search_call/.test(txt) }
    } catch (e) {
      out[v.name] = { error: String(e).slice(0, 120) }
    }
  }
  return out
}
// TEMP-PROBE-END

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
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(env) })
    const url = new URL(req.url)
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
    if (action !== 'rewrite' && action !== 'answer' && action !== 'probe') return json(env, { error: 'bad_action' }, 400)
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

    if (action === 'probe') return json(env, await probeUpstream(env, question))

    try {
      if (action === 'rewrite') {
        const raw = await callUpstream(env, rewriteSystem(product), question, 200)
        return json(env, { keywords: parseKeywords(raw) })
      }
      const ctx = (snippets as Snippet[]).map((s) => '[' + s.n + '] （第 ' + s.page + ' 页）' + s.text).join('\n\n')
      const user = '说明书片段：\n' + ctx + '\n\n客服的问题：' + question
      const text = await callUpstream(env, answerSystem(product), user, 500)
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
