export interface Chunk {
  id: string
  doc: number
  page: number
  label: string
  heading: string
  text: string
}

export interface ManualIndex {
  product: string
  name: string
  version: string
  date: string
  docs: { file: string; pages: number }[]
  chunks: Chunk[]
}

export type Synonyms = Record<string, string[]>

export interface Hit {
  chunk: Chunk
  score: number
  coverage: number
  synHit?: boolean
}

const K1 = 1.5
const B = 0.75

export function tokenize(s: string): string[] {
  const out: string[] = []
  for (const m of s.toLowerCase().matchAll(/[a-z0-9]+|[\u4e00-\u9fff]+/g)) {
    const w = m[0]
    if (/^[a-z0-9]+$/.test(w) || w.length === 1) {
      out.push(w)
      continue
    }
    for (let i = 0; i < w.length - 1; i++) out.push(w.slice(i, i + 2))
  }
  return out
}

export function expandQuery(q: string, syn: Synonyms): string {
  const extra: string[] = []
  for (const [k, v] of Object.entries(syn)) if (q.includes(k)) extra.push(...v)
  return extra.length ? q + ' ' + extra.join(' ') : q
}

const STOP = ['怎么办', '怎么样', '怎样', '怎么', '如何', '为什么', '为何', '可以', '能不能', '能否', '是否', '什么', '哪里', '一下', '请问', '应该', '相机', '吗', '呢', '的', '了']

export function cleanQuery(q: string): string {
  let s = q
  for (const w of STOP) s = s.split(w).join(' ')
  return s
}

const XREF = /(Î|: ?[0-9]{1,3}(?![0-9])|：[0-9]{1,3}(?![0-9]))/g

function xrefRatio(t: string): number {
  const n = (t.match(XREF) ?? []).length
  return n / Math.max(1, t.length / 20)
}

const LOW_VALUE_HEADINGS: [string, number][] = [
  ['可在各拍摄模式下设置的功能列表', 0.4],
  ['可用于复制的默认设置', 0.5],
  ['显示屏/取景器显示', 0.7],
  ['商标和许可', 0.3],
]

function headingPenalty(h: string): number {
  for (const [k, v] of LOW_VALUE_HEADINGS) if (h.includes(k)) return v
  return 1
}

function matchSynonyms(q: string, syn: Synonyms): { keys: string[]; extra: string[] } {
  const keys: string[] = []
  const extra: string[] = []
  for (const [k, v] of Object.entries(syn)) {
    if (q.includes(k)) {
      keys.push(k)
      extra.push(...v)
    }
  }
  return { keys, extra }
}

export const MIN_COVERAGE = 0.15

export interface SearchResult {
  hits: Hit[]
  confident: boolean
  coverage: number
}

export class Bm25Index {
  private chunks: Chunk[]
  private tfs: Map<string, number>[] = []
  private lens: number[] = []
  private df = new Map<string, number>()
  private penalty: number[] = []
  private avgLen = 1

  constructor(chunks: Chunk[]) {
    this.chunks = chunks
    for (const c of chunks) {
      const tokens = tokenize(c.heading + ' ' + c.heading + ' ' + c.text)
      const tf = new Map<string, number>()
      for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1)
      for (const t of tf.keys()) this.df.set(t, (this.df.get(t) ?? 0) + 1)
      this.tfs.push(tf)
      this.lens.push(tokens.length)
      const r = xrefRatio(c.text)
      this.penalty.push(headingPenalty(c.heading) * (r > 0.8 ? 0.5 : r > 0.5 ? 0.75 : r > 0.3 ? 0.9 : 1))
    }
    this.avgLen = this.lens.reduce((a, b) => a + b, 0) / Math.max(1, this.lens.length)
  }

  private idf(t: string): number {
    const n = this.chunks.length
    const df = this.df.get(t) ?? 0
    return Math.log(1 + (n - df + 0.5) / (df + 0.5))
  }

  search(query: string, limit = 8, syn: Synonyms = {}, extraKw: string[] = []): SearchResult {
    const base = [...new Set(tokenize(cleanQuery(query)))]
    const { keys, extra } = matchSynonyms(query, syn)
    const synUsed = extra.length > 0
    const keyTokens = new Set(keys.flatMap((k) => tokenize(k)))
    const synTokens = new Set(tokenize(extra.join(' ')))
    const weight = new Map<string, number>()
    for (const t of base) weight.set(t, keyTokens.has(t) ? 0.4 : 1)
    for (const t of synTokens) weight.set(t, 1.5)
    for (const t of tokenize(extraKw.join(" "))) if (!weight.has(t)) weight.set(t, 1)
    const terms = [...weight.keys()]
    const baseTotal = base.reduce((a, t) => a + this.idf(t), 0)
    const hits: Hit[] = []
    for (let i = 0; i < this.chunks.length; i++) {
      const tf = this.tfs[i]
      let score = 0
      let matched = 0
      let synHit = false
      for (const t of terms) {
        const f = tf.get(t)
        if (!f) continue
        const idf = this.idf(t)
        score += (weight.get(t) ?? 1) * ((idf * f * (K1 + 1)) / (f + K1 * (1 - B + (B * this.lens[i]) / this.avgLen)))
        if (base.includes(t)) matched += idf
        if (synTokens.has(t)) synHit = true
      }
      if (score > 0) {
        hits.push({ chunk: this.chunks[i], score: score * this.penalty[i], coverage: baseTotal > 0 ? matched / baseTotal : 0, synHit })
      }
    }
    hits.sort((a, b) => b.score - a.score)
    const top = hits.slice(0, limit)
    const coverage = top.reduce((m, h) => Math.max(m, h.coverage), 0)
    const hasKw = extraKw.length > 0
    const confident = top.length > 0 && base.length > 0 && (hasKw || coverage >= MIN_COVERAGE || (synUsed && top.some((h) => h.synHit)))
    return { hits: top, confident, coverage }
  }
}

export function pageImageUrl(product: string, doc: number, page: number): string {
  const assetsBase = (import.meta.env.VITE_ASSETS_URL as string | undefined)?.replace(/\/+$/, '')
  const prefix = assetsBase ? `${assetsBase}/` : import.meta.env.BASE_URL
  return `${prefix}data/${product}/pages/${doc}_${String(page).padStart(4, '0')}.webp`
}
