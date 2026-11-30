import { useEffect, useMemo, useState } from 'react'
import { Bm25Index, pageImageUrl } from './search'
import type { Hit, ManualIndex, Synonyms } from './search'
import { ApiError, askAnswer, askRewrite, describeError } from './api'

const PRODUCT = 's5m2'
const BASE = import.meta.env.BASE_URL
const NOT_FOUND = '说明书中未找到相关内容'
const MAX_SOURCES = 4

type Mode = 'qa' | 'search'

interface Source {
  n: number
  hit: Hit
}

interface Answer {
  text: string
  sources: Source[]
  cited: number[]
  uncited: boolean
}

function checkAnswer(raw: string, sources: Source[]): { text: string; cited: number[]; uncited: boolean } | null {
  const t = raw.trim()
  if (t.startsWith(NOT_FOUND)) return { text: NOT_FOUND, cited: [], uncited: false }
  const valid = new Set(sources.map((s) => s.n))
  const cited = new Set<number>()
  for (const m of t.matchAll(/\[(\d+)\]/g)) if (valid.has(Number(m[1]))) cited.add(Number(m[1]))
  if (cited.size === 0) return null
  const text = t.replace(/\[(\d+)\]/g, (s, d) => (valid.has(Number(d)) ? s : ''))
  const uncited = text.split('\n').some((ln) => ln.replace(/\[\d+\]/g, '').trim().length > 8 && !/\[\d+\]/.test(ln) && !ln.includes('请对照原页图'))
  return { text, cited: [...cited].sort((a, b) => a - b), uncited }
}

export default function App() {
  const [index, setIndex] = useState<ManualIndex | null>(null)
  const [syn, setSyn] = useState<Synonyms>({})
  const [error, setError] = useState('')
  const [mode, setMode] = useState<Mode>('qa')
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)
  const [hits, setHits] = useState<Hit[] | null>(null)
  const [answer, setAnswer] = useState<Answer | null>(null)
  const [note, setNote] = useState('')
  const [copied, setCopied] = useState(false)
  const [viewer, setViewer] = useState<{ doc: number; page: number } | null>(null)

  useEffect(() => {
    Promise.all([
      fetch(`${BASE}data/${PRODUCT}/index.json`).then((r) => r.json()),
      fetch(`${BASE}data/synonyms.json`).then((r) => r.json()).catch(() => ({})),
    ])
      .then(([idx, s]) => {
        setIndex(idx)
        setSyn(s)
      })
      .catch((e) => setError(String(e)))
  }, [])

  const engine = useMemo(() => (index ? new Bm25Index(index.chunks) : null), [index])

  function reset() {
    setHits(null)
    setAnswer(null)
    setNote('')
    setCopied(false)
  }

  function runSearch() {
    const q = query.trim()
    if (!engine || !q) return
    reset()
    const r = engine.search(q, 8, syn)
    setHits(r.confident ? r.hits : [])
  }

  async function runAsk() {
    const q = query.trim()
    if (!engine || !q || busy) return
    reset()
    const first = engine.search(q, 8, syn)
    if (!first.confident) {
      setAnswer({ text: NOT_FOUND, sources: [], cited: [], uncited: false })
      return
    }
    let fallback: Hit[] = first.hits
    setBusy(true)
    try {
      let result = first
      try {
        const kw = await askRewrite(q)
        if (kw.length) result = engine.search(q, 8, syn, kw)
      } catch (e) {
        if (e instanceof ApiError && (e.status === 429 || e.reason === 'not_configured')) throw e
      }
      fallback = result.hits
      const sources = result.hits.slice(0, MAX_SOURCES).map((hit, i) => ({ n: i + 1, hit }))
      const snippets = sources.map((s) => ({ n: s.n, page: s.hit.chunk.label, text: s.hit.chunk.text }))
      const raw = await askAnswer(q, snippets)
      const checked = checkAnswer(raw, sources)
      if (!checked) {
        setHits(fallback)
        setNote('AI 回答缺少有效的来源引用，已改为显示说明书原文')
        return
      }
      setAnswer({ ...checked, sources })
    } catch (e) {
      setHits(fallback)
      setNote(describeError(e) + '，已改为显示说明书原文')
    } finally {
      setBusy(false)
    }
  }

  function submit() {
    if (mode === 'qa') void runAsk()
    else runSearch()
  }

  function openSource(s: Source) {
    setViewer({ doc: s.hit.chunk.doc, page: s.hit.chunk.page })
  }

  function renderLine(line: string, sources: Source[]) {
    return line.split(/(\[\d+\])/g).map((part, i) => {
      const m = part.match(/^\[(\d+)\]$/)
      if (!m) return part
      const src = sources.find((s) => s.n === Number(m[1]))
      if (!src) return null
      return (
        <button key={i} className="chip" onClick={() => openSource(src)}>
          第{src.hit.chunk.label}页
        </button>
      )
    })
  }

  async function copyAnswer(a: Answer) {
    const body = a.text.replace(/\s*\[\d+\]/g, '')
    const pages = a.cited.map((n) => a.sources.find((s) => s.n === n)?.hit.chunk.label).filter(Boolean)
    const uniq = [...new Set(pages)]
    const text = body + '\n\n依据：' + (index?.name ?? 'S5M2') + '说明书 第 ' + uniq.join('、') + ' 页'
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      setNote('复制失败，请手动选择文字复制')
    }
  }

  const pages = index?.docs[viewer?.doc ?? 0]?.pages ?? 0
  const notFound = answer?.text === NOT_FOUND

  return (
    <div className="app">
      <header>
        <h1>{index?.name ?? '松下 LUMIX S5M2'} 说明书助手</h1>
        <div className="meta">说明书版本：{index?.version || '未标注'} {index?.date}</div>
      </header>
      <div className="tabs">
        <button className={mode === 'qa' ? 'on' : ''} onClick={() => { setMode('qa'); reset() }}>问答</button>
        <button className={mode === 'search' ? 'on' : ''} onClick={() => { setMode('search'); reset() }}>搜索</button>
      </div>
      <div className="bar">
        <input
          value={query}
          placeholder={mode === 'qa' ? '输入客户的问题，例如：录视频没声音怎么办' : '输入关键词，例如：录音电平'}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && submit()}
        />
        <button onClick={submit} disabled={!engine || busy}>{busy ? '思考中…' : mode === 'qa' ? '提问' : '搜索'}</button>
      </div>
      {error && <p className="err">加载失败：{error}</p>}
      {!index && !error && <p>正在加载说明书索引…</p>}
      {note && <p className="note">{note}</p>}
      {answer && (
        <div className={'answer' + (notFound ? ' nf' : '')}>
          {answer.text.split('\n').map((ln, i) => (
            <p key={i}>{renderLine(ln, answer.sources)}</p>
          ))}
          {answer.uncited && <p className="warn">部分语句没有标注来源，请以下方原文为准。</p>}
          {!notFound && (
            <>
              <button className="ghost" onClick={() => copyAnswer(answer)}>{copied ? '已复制' : '复制回答和页码'}</button>
              <div className="srcs">
                {answer.sources.map((s) => (
                  <details key={s.n} open={answer.cited.includes(s.n)}>
                    <summary onClick={() => undefined}>
                      [{s.n}] 第 {s.hit.chunk.label} 页 · {s.hit.chunk.heading}
                      {!answer.cited.includes(s.n) && '（未被引用）'}
                    </summary>
                    <pre>{s.hit.chunk.text}</pre>
                    <button className="ghost" onClick={() => openSource(s)}>查看原页图</button>
                  </details>
                ))}
              </div>
            </>
          )}
          {notFound && <p className="meta">可以切换到「搜索」模式，用关键词直接查说明书。</p>}
        </div>
      )}
      {hits && hits.length === 0 && <p>{NOT_FOUND}</p>}
      <ul className="hits">
        {hits?.map((h) => (
          <li key={h.chunk.id} onClick={() => setViewer({ doc: h.chunk.doc, page: h.chunk.page })}>
            <div className="cite">第 {h.chunk.label} 页 · {h.chunk.heading}</div>
            <pre>{h.chunk.text}</pre>
          </li>
        ))}
      </ul>
      {viewer && (
        <div className="viewer" onClick={() => setViewer(null)}>
          <div className="panel" onClick={(e) => e.stopPropagation()}>
            <div className="nav">
              <button disabled={viewer.page <= 1} onClick={() => setViewer({ ...viewer, page: viewer.page - 1 })}>上一页</button>
              <span>PDF 第 {viewer.page} / {pages} 页</span>
              <button disabled={viewer.page >= pages} onClick={() => setViewer({ ...viewer, page: viewer.page + 1 })}>下一页</button>
              <button onClick={() => setViewer(null)}>关闭</button>
            </div>
            <img src={pageImageUrl(PRODUCT, viewer.doc, viewer.page)} alt={`第 ${viewer.page} 页`} />
          </div>
        </div>
      )}
    </div>
  )
}
