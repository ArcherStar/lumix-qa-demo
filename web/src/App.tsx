import { useEffect, useMemo, useState } from 'react'
import { Bm25Index, pageImageUrl } from './search'
import type { Hit, ManualIndex, Synonyms } from './search'
import { ApiError, askAnswer, askRewrite, describeError } from './api'

const PRODUCT = 's5m2'
const BASE = import.meta.env.BASE_URL
const NOT_FOUND = '说明书中未找到相关内容'
const MAX_SOURCES = 4
const QUICK_QUESTIONS = [
  '录视频没声音怎么办',
  '怎么连接手机传照片',
  '对焦不上怎么排查',
  '如何恢复出厂设置',
]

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

interface View {
  query: string
  hits: Hit[] | null
  answer: Answer | null
  note: string
}

interface HistoryItem {
  q: string
  ts: number
  answer: Answer
}

const HISTORY_KEY = 'lumix-qa-history-v1'
const HISTORY_MAX = 30
const EMPTY_VIEW: View = { query: '', hits: null, answer: null, note: '' }

function isHistoryItem(x: unknown): x is HistoryItem {
  if (!x || typeof x !== 'object') return false
  const o = x as Record<string, unknown>
  if (typeof o.q !== 'string' || typeof o.ts !== 'number' || !o.answer || typeof o.answer !== 'object') return false
  const a = o.answer as Record<string, unknown>
  return typeof a.text === 'string' && Array.isArray(a.sources) && Array.isArray(a.cited)
}

function loadHistory(): HistoryItem[] {
  try {
    const v = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]') as unknown
    return Array.isArray(v) ? v.filter(isHistoryItem).slice(0, HISTORY_MAX) : []
  } catch {
    return []
  }
}

function saveHistory(list: HistoryItem[]) {
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(list))
  } catch {
    // 存储已满或被禁用时忽略，不影响问答
  }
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
  const [zoomed, setZoomed] = useState(false)
  const [saved, setSaved] = useState<Record<Mode, View>>({ qa: EMPTY_VIEW, search: EMPTY_VIEW })
  const [history, setHistory] = useState<HistoryItem[]>(loadHistory)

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
  const totalPages = index?.docs.reduce((sum, d) => sum + d.pages, 0) ?? 0
  const viewerMaxPages = index?.docs[viewer?.doc ?? 0]?.pages ?? 0

  useEffect(() => {
    if (!viewer) {
      setZoomed(false)
      return
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        setViewer(null)
      } else if (e.key === 'ArrowLeft') {
        setViewer((v) => (v && v.page > 1 ? { ...v, page: v.page - 1 } : v))
      } else if (e.key === 'ArrowRight') {
        setViewer((v) => (v && v.page < viewerMaxPages ? { ...v, page: v.page + 1 } : v))
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [viewer, viewerMaxPages])

  function reset() {
    setHits(null)
    setAnswer(null)
    setNote('')
    setCopied(false)
  }

  function switchMode(next: Mode) {
    if (next === mode || busy) return
    const target = saved[next]
    setSaved({ ...saved, [mode]: { query, hits, answer, note } })
    setMode(next)
    setQuery(target.query)
    setHits(target.hits)
    setAnswer(target.answer)
    setNote(target.note)
    setCopied(false)
  }

  function addHistory(q: string, a: Answer) {
    setHistory((prev) => {
      const next = [{ q, ts: Date.now(), answer: a }, ...prev.filter((h) => h.q !== q)].slice(0, HISTORY_MAX)
      saveHistory(next)
      return next
    })
  }

  function openHistory(h: HistoryItem) {
    setQuery(h.q)
    setHits(null)
    setAnswer(h.answer)
    setNote('')
    setCopied(false)
  }

  function clearHistory() {
    setHistory([])
    saveHistory([])
  }

  function runSearch(overrideQuery?: string) {
    const q = (overrideQuery ?? query).trim()
    if (!engine || !q) return
    reset()
    const r = engine.search(q, 8, syn)
    setHits(r.confident ? r.hits : [])
  }

  async function runAsk(overrideQuery?: string) {
    const q = (overrideQuery ?? query).trim()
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
      addHistory(q, { ...checked, sources })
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

  function askQuickQuestion(q: string) {
    if (!engine || busy) return
    setQuery(q)
    if (mode !== 'qa') {
      setSaved({ ...saved, [mode]: { query, hits, answer, note } })
      setMode('qa')
    }
    void runAsk(q)
  }

  function switchToSearchWithQuery() {
    if (busy) return
    const q = query.trim()
    setSaved({ ...saved, [mode]: { query, hits, answer, note } })
    setMode('search')
    setQuery(q)
    if (q && engine) {
      const r = engine.search(q, 8, syn)
      setAnswer(null)
      setNote('')
      setCopied(false)
      setHits(r.confident ? r.hits : [])
    } else {
      reset()
    }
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
        <button key={i} className="chip" onClick={() => openSource(src)} title={`查看第 ${src.hit.chunk.label} 页原页图`}>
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

  const notFound = answer?.text === NOT_FOUND

  return (
    <div className="shell">
      <header className="topbar">
        <div className="topbar-stripe" aria-hidden="true" />
        <div className="topbar-inner">
          <div className="brand-block">
            <div className="brand-marks">
              <span className="brand-panasonic">Panasonic</span>
              <span className="brand-divider" aria-hidden="true" />
              <span className="brand-lumix">
                <span className="rec-dot" aria-hidden="true" />
                LUMIX
              </span>
              <span className="model-badge">DC-S5M2</span>
            </div>
            <h1>{index?.name ?? '松下 LUMIX S5M2'} 说明书智能问答助手</h1>
          </div>
          <div className="meta-panel">
            <div className={`status-pill ${error ? 'is-error' : index ? 'is-ready' : 'is-loading'}`}>
              <span className="status-dot" aria-hidden="true" />
              <span>{error ? '索引异常' : index ? `已就绪 · ${totalPages} 页` : '加载索引中'}</span>
            </div>
            <div className="meta">
              说明书版本：{index?.version || '完整指南'}
              {index?.date ? ` · ${index.date}` : ''}
            </div>
          </div>
        </div>
      </header>

      <main className="app">
        <section className="console-card" aria-label="说明书查询控制台">
          <div className="console-head">
            <div className="tabs" role="tablist" aria-label="查询模式">
              <button
                role="tab"
                aria-selected={mode === 'qa'}
                className={mode === 'qa' ? 'on' : ''}
                disabled={busy}
                onClick={() => switchMode('qa')}
              >
                <span className="tab-dot" aria-hidden="true" />
                智能问答
              </button>
              <button
                role="tab"
                aria-selected={mode === 'search'}
                className={mode === 'search' ? 'on' : ''}
                disabled={busy}
                onClick={() => switchMode('search')}
              >
                <span className="tab-dot" aria-hidden="true" />
                原文搜索
              </button>
            </div>
            <span className="mode-hint">
              {mode === 'qa' ? '严格依据官方说明书生成步骤并标注页码' : '使用关键词快速定位说明书原始章节'}
            </span>
          </div>

          <div className="bar">
            <div className="input-wrap">
              <svg className="search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                <circle cx="11" cy="11" r="7" />
                <path d="m20 20-3.5-3.5" />
              </svg>
              <input
                value={query}
                placeholder={mode === 'qa' ? '输入客户问题，例如：录视频没声音怎么办' : '输入说明书关键词，例如：录音电平'}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && submit()}
              />
              {query && !busy && (
                <button className="clear-input" type="button" onClick={() => setQuery('')} aria-label="清空输入">
                  ×
                </button>
              )}
            </div>
            <button className="primary-btn" onClick={submit} disabled={!engine || busy || !query.trim()}>
              {busy ? (
                <>
                  <span className="spinner" aria-hidden="true" />
                  检索生成中…
                </>
              ) : mode === 'qa' ? (
                '提问'
              ) : (
                '搜索'
              )}
            </button>
          </div>

          {mode === 'qa' && !answer && !busy && (
            <div className="quick-row">
              <span className="quick-label">常见咨询：</span>
              <div className="quick-chips">
                {QUICK_QUESTIONS.map((q) => (
                  <button
                    key={q}
                    type="button"
                    className="quick-chip"
                    disabled={!engine || busy}
                    onClick={() => askQuickQuestion(q)}
                  >
                    {q}
                  </button>
                ))}
              </div>
            </div>
          )}
        </section>

        {mode === 'qa' && history.length > 0 && (
          <details className="history">
            <summary>
              <span>最近提问记录</span>
              <span className="count-badge">{history.length}</span>
            </summary>
            <div className="history-body">
              <ul>
                {history.map((h, i) => (
                  <li key={h.ts + '-' + i}>
                    <button className="history-item" onClick={() => openHistory(h)}>
                      <span className="history-q">{h.q}</span>
                      <span className="history-arrow">查看 →</span>
                    </button>
                  </li>
                ))}
              </ul>
              <div className="history-footer">
                <button className="ghost danger-ghost" onClick={clearHistory}>清空历史记录</button>
              </div>
            </div>
          </details>
        )}

        {error && (
          <div className="banner err-banner" role="alert">
            <strong>说明书索引加载失败：</strong>
            <span>{error}</span>
          </div>
        )}

        {!index && !error && (
          <div className="loading-card">
            <span className="spinner dark" aria-hidden="true" />
            <span>正在加载 DC-S5M2 官方说明书索引…</span>
          </div>
        )}

        {busy && (
          <div className="loading-card active-qa">
            <span className="spinner dark" aria-hidden="true" />
            <span>正在检索说明书条目并核对来源页码…</span>
          </div>
        )}

        {note && (
          <div className="banner note-banner">
            <span>{note}</span>
          </div>
        )}

        {answer && (
          <section className={'answer' + (notFound ? ' nf' : '')} aria-label="说明书解答">
            <div className="answer-head">
              <div className="answer-title-group">
                <span className="answer-badge">{notFound ? '未命中内容' : '官方说明书依据'}</span>
                {!notFound && answer.cited.length > 0 && (
                  <span className="answer-sub">已引用 {answer.cited.length} 处原文页码</span>
                )}
              </div>
              {!notFound && (
                <button className={'ghost copy-btn' + (copied ? ' copied' : '')} onClick={() => copyAnswer(answer)}>
                  {copied ? '✓ 已复制回答和页码' : '复制回答和页码'}
                </button>
              )}
            </div>

            <div className="answer-body">
              {answer.text.split('\n').map((ln, i) => (
                <p key={i}>{renderLine(ln, answer.sources)}</p>
              ))}
            </div>

            {answer.uncited && (
              <p className="warn">部分语句没有标注来源，请以说明书原文与原页图为准。</p>
            )}

            {!notFound && (
              <div className="srcs">
                <div className="srcs-title">参考说明书片段（点击可展开原文与原页图）</div>
                {answer.sources.map((s) => {
                  const isCited = answer.cited.includes(s.n)
                  return (
                    <details key={s.n} open={isCited} className={isCited ? 'is-cited' : 'is-extra'}>
                      <summary>
                        <span className="src-index">[{s.n}]</span>
                        <span className="src-page">第 {s.hit.chunk.label} 页</span>
                        <span className="src-heading">{s.hit.chunk.heading}</span>
                        {!isCited && <span className="src-unused">参考候选</span>}
                      </summary>
                      <div className="src-content">
                        <pre>{s.hit.chunk.text}</pre>
                        <div className="src-actions">
                          <button className="ghost page-btn" onClick={() => openSource(s)}>
                            查看原页图（第 {s.hit.chunk.label} 页）
                          </button>
                        </div>
                      </div>
                    </details>
                  )
                })}
              </div>
            )}

            {notFound && (
              <div className="nf-actions">
                <span className="meta">可尝试改用设备菜单名称，或直接切换到原文搜索核对。</span>
                <button className="ghost" onClick={switchToSearchWithQuery}>用当前词在「原文搜索」中查找</button>
              </div>
            )}
          </section>
        )}

        {hits && hits.length === 0 && (
          <div className="empty-card">
            <div className="empty-title">{NOT_FOUND}</div>
            <p className="meta">建议尝试更简短的菜单术语或常见功能词（如：录音电平、蓝牙、重设、AF模式）。</p>
          </div>
        )}

        {hits && hits.length > 0 && (
          <section className="hits-section" aria-label="说明书检索结果">
            <div className="hits-head">
              <span>匹配到 {hits.length} 条说明书原文</span>
              <span className="hits-tip">点击卡片查看原页扫描图</span>
            </div>
            <ul className="hits">
              {hits.map((h) => (
                <li key={h.chunk.id} onClick={() => setViewer({ doc: h.chunk.doc, page: h.chunk.page })}>
                  <div className="cite-row">
                    <span className="cite-page">第 {h.chunk.label} 页</span>
                    <span className="cite-heading">{h.chunk.heading}</span>
                    <span className="cite-open">原页图 ↗</span>
                  </div>
                  <pre>{h.chunk.text}</pre>
                </li>
              ))}
            </ul>
          </section>
        )}
      </main>

      <footer className="footer">
        <span>Panasonic LUMIX DC-S5M2 · 官方说明书检索与客服辅助系统</span>
        <span>所有结论请以原页图为最终准绳</span>
      </footer>

      {viewer && (
        <div className="viewer" onClick={() => setViewer(null)}>
          <div className={`panel ${zoomed ? 'is-zoomed' : ''}`} onClick={(e) => e.stopPropagation()}>
            <div className="nav">
              <div className="nav-group">
                <button className="nav-btn" disabled={viewer.page <= 1} onClick={() => setViewer({ ...viewer, page: viewer.page - 1 })}>
                  ← 上一页
                </button>
                <span className="nav-page">PDF 第 {viewer.page} / {viewerMaxPages} 页</span>
                <button className="nav-btn" disabled={viewer.page >= viewerMaxPages} onClick={() => setViewer({ ...viewer, page: viewer.page + 1 })}>
                  下一页 →
                </button>
              </div>
              <div className="nav-group">
                <button className="nav-btn secondary" onClick={() => setZoomed((z) => !z)}>
                  {zoomed ? '适应屏幕' : '放大细节'}
                </button>
                <button className="nav-btn close-btn" onClick={() => setViewer(null)}>关闭 (Esc)</button>
              </div>
            </div>
            <div className="panel-img-wrap">
              <img src={pageImageUrl(PRODUCT, viewer.doc, viewer.page)} alt={`第 ${viewer.page} 页`} />
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
