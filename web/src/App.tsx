import { useEffect, useMemo, useState } from 'react'
import AdminDialog from './AdminDialog'
import { Bm25Index, pageImageUrl } from './search'
import type { Hit, ManualIndex, Synonyms } from './search'
import { ApiError, askAnswer, askRewrite, describeError } from './api'

const PRODUCT_KEY = 'lumix_qa_product'

type ProductCategory = 'camera' | 'lens'
type CategoryFilter = 'all' | ProductCategory
type MountFilter = 'all' | 'L' | 'M43' | 'fixed'

interface ProductInfo {
  id: string
  name: string
  model: string
  category?: ProductCategory
  mount?: string
  series?: string
  aliases?: string[]
  version?: string
  date?: string
  pages: number
}

const FALLBACK_PRODUCTS: ProductInfo[] = [
  {
    id: 's5m2',
    name: '松下 LUMIX S5M2',
    model: 'DC-S5M2',
    category: 'camera',
    mount: 'L',
    series: 'LUMIX S 全画幅',
    aliases: ['DC-S5M2', 'S5M2', 'S5II'],
    pages: 849,
  },
]
const BASE = import.meta.env.BASE_URL
const NOT_FOUND = '说明书中未找到相关内容'
const MAX_SOURCES = 4
const QUICK_QUESTIONS_BY_CATEGORY: Record<ProductCategory, string[]> = {
  camera: [
    '录视频没声音怎么办',
    '怎么连接手机传照片',
    '对焦不上怎么排查',
    '如何恢复出厂设置',
  ],
  lens: [
    '镜头防抖 O.I.S. 怎么开关',
    'AF 和 MF 对焦模式怎么切换',
    '滤镜口径和最近对焦距离是多少',
    '镜头防尘防溅与保养注意事项',
  ],
}

function normalizeProduct(p: ProductInfo): Required<Pick<ProductInfo, 'id' | 'name' | 'model' | 'category' | 'mount' | 'series' | 'aliases' | 'pages'>> & {
  version: string
  date: string
} {
  const upper = (p.model || '').toUpperCase()
  const inferredCategory: ProductCategory =
    p.category === 'lens' || p.category === 'camera'
      ? p.category
      : /^(S|H)-[A-Z0-9]+$/.test(upper) || p.name.includes('镜头')
        ? 'lens'
        : 'camera'
  const inferredMount =
    p.mount ??
    (/^DC-S[0-9]|^S-[A-Z0-9]+$/.test(upper)
      ? 'L'
      : /^(DC|DMC)-(G|GH|GX|GF|GM|BGH)|^H-[A-Z0-9]+$/.test(upper)
        ? 'M43'
        : /^(DC|DMC)-(LX|FZ|TZ|ZS)/.test(upper)
          ? 'fixed'
          : '')
  const inferredSeries =
    p.series ||
    (inferredCategory === 'lens'
      ? inferredMount === 'L'
        ? 'LUMIX S 镜头'
        : inferredMount === 'M43'
          ? 'LUMIX G / LEICA DG 镜头'
          : 'LUMIX 镜头'
      : inferredMount === 'L'
        ? 'LUMIX S 全画幅'
        : inferredMount === 'M43'
          ? 'LUMIX G 微单'
          : inferredMount === 'fixed'
            ? 'LUMIX 固定镜头'
            : 'LUMIX 相机')
  return {
    id: p.id,
    name: p.name,
    model: p.model,
    category: inferredCategory,
    mount: inferredMount,
    series: inferredSeries,
    aliases: Array.isArray(p.aliases) ? p.aliases : [],
    version: p.version ?? '',
    date: p.date ?? '',
    pages: p.pages,
  }
}

function mountLabel(mount: string): string {
  if (mount === 'L') return 'L 卡口'
  if (mount === 'M43') return 'M43 卡口'
  if (mount === 'fixed') return '固定镜头'
  return ''
}

function categoryLabel(category: ProductCategory): string {
  return category === 'lens' ? '镜头' : '相机'
}

function readInitialProductId(): string {
  try {
    const fromUrl = new URLSearchParams(window.location.search).get('product')?.trim()
    if (fromUrl) return fromUrl
  } catch {
    // 忽略
  }
  try {
    return localStorage.getItem(PRODUCT_KEY) || 's5m2'
  } catch {
    return 's5m2'
  }
}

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
  p?: string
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
  const [products, setProducts] = useState<ProductInfo[]>(FALLBACK_PRODUCTS)
  const [productId, setProductId] = useState<string>(readInitialProductId)
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>('all')
  const [mountFilter, setMountFilter] = useState<MountFilter>('all')
  const [catalogSearch, setCatalogSearch] = useState('')
  const [catalogOpen, setCatalogOpen] = useState(true)
  const [indexes, setIndexes] = useState<Record<string, ManualIndex>>({})
  const index = indexes[productId] ?? null

  useEffect(() => {
    fetch(`${BASE}data/products.json`)
      .then((r) => r.json())
      .then((list: ProductInfo[]) => {
        if (Array.isArray(list) && list.length) {
          setProducts(list)
          setProductId((cur) => (list.some((x) => x.id === cur) ? cur : list[0].id))
        }
      })
      .catch(() => {})
    fetch(`${BASE}data/synonyms.json`)
      .then((r) => r.json())
      .then(setSyn)
      .catch(() => {})
  }, [])

  useEffect(() => {
    if (indexes[productId]) return
    setError('')
    fetch(`${BASE}data/${productId}/index.json`)
      .then((r) => {
        if (!r.ok) throw new Error('HTTP ' + r.status)
        return r.json()
      })
      .then((idx: ManualIndex) => setIndexes((prev) => ({ ...prev, [productId]: idx })))
      .catch((e) => setError(String(e)))
  }, [productId, indexes])

  const catalog = useMemo(() => products.map(normalizeProduct), [products])
  const cameraCount = useMemo(() => catalog.filter((p) => p.category === 'camera').length, [catalog])
  const lensCount = useMemo(() => catalog.filter((p) => p.category === 'lens').length, [catalog])
  const filteredCatalog = useMemo(() => {
    const kw = catalogSearch.trim().toLowerCase()
    return catalog.filter((p) => {
      if (categoryFilter !== 'all' && p.category !== categoryFilter) return false
      if (mountFilter !== 'all' && p.mount !== mountFilter) return false
      if (!kw) return true
      const hay = [p.name, p.model, p.id, p.series, mountLabel(p.mount), ...p.aliases].join(' ').toLowerCase()
      return hay.includes(kw)
    })
  }, [catalog, categoryFilter, mountFilter, catalogSearch])

  const engine = useMemo(() => (index ? new Bm25Index(index.chunks) : null), [index])
  const current = catalog.find((x) => x.id === productId) ?? catalog[0]
  const quickQuestions = QUICK_QUESTIONS_BY_CATEGORY[current.category]
  const productHistory = history.filter((h) => (h.p ?? 's5m2') === productId)
  const totalPages = index?.docs.reduce((sum, d) => sum + d.pages, 0) ?? current.pages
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

  function changeProduct(id: string) {
    if (id === productId || busy) return
    setProductId(id)
    try {
      localStorage.setItem(PRODUCT_KEY, id)
    } catch {
      // 忽略
    }
    try {
      const url = new URL(window.location.href)
      url.searchParams.set('product', id)
      window.history.replaceState(null, '', url.toString())
    } catch {
      // 忽略
    }
    setSaved({ qa: EMPTY_VIEW, search: EMPTY_VIEW })
    setQuery('')
    reset()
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
      const next = [{ q, p: productId, ts: Date.now(), answer: a }, ...prev.filter((h) => !(h.q === q && (h.p ?? 's5m2') === productId))].slice(0, HISTORY_MAX)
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
    setHistory((prev) => {
      const next = prev.filter((h) => (h.p ?? 's5m2') !== productId)
      saveHistory(next)
      return next
    })
  }

  function runSearch(overrideQuery?: string) {
    const q = (overrideQuery ?? query).trim()
    if (!engine || !q) return
    reset()
    const r = engine.search(q, 8, syn)
    setHits(r.hits)
    if (r.hits.length > 0 && !r.confident) setNote('相关度较低，以下结果仅供参考，请核对原文')
  }

  async function runAsk(overrideQuery?: string) {
    const q = (overrideQuery ?? query).trim()
    if (!engine || !q || busy) return
    reset()
    setBusy(true)
    let fallback: Hit[] = []
    try {
      let kw: string[] = []
      try {
        kw = await askRewrite(q, current.name)
      } catch (e) {
        if (e instanceof ApiError && (e.status === 429 || e.reason === 'not_configured')) throw e
      }
      const result = engine.search(q, 8, syn, kw)
      fallback = result.hits
      if (result.hits.length === 0) {
        setAnswer({ text: NOT_FOUND, sources: [], cited: [], uncited: false })
        return
      }
      const sources = result.hits.slice(0, MAX_SOURCES).map((hit, i) => ({ n: i + 1, hit }))
      const snippets = sources.map((s) => ({ n: s.n, page: s.hit.chunk.label, text: s.hit.chunk.text }))
      const raw = await askAnswer(q, snippets, current.name)
      const checked = checkAnswer(raw, sources)
      if (!checked) {
        setHits(fallback)
        setNote('AI 回答缺少有效的来源引用，已改为显示说明书原文')
        return
      }
      setAnswer({ ...checked, sources })
      if (checked.text !== NOT_FOUND) addHistory(q, { ...checked, sources })
    } catch (e) {
      setHits(fallback.length ? fallback : engine.search(q, 8, syn).hits)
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
      setNote(r.hits.length > 0 && !r.confident ? '相关度较低，以下结果仅供参考，请核对原文' : '')
      setCopied(false)
      setHits(r.hits)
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
    const text = body + '\n\n依据：' + (index?.name ?? current.name) + '说明书 第 ' + uniq.join('、') + ' 页'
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
              <span className="model-badge">全系相机与镜头资料库</span>
            </div>
            <h1>松下 LUMIX 相机与镜头说明书中心</h1>
          </div>
          <div className="meta-panel">
            <div className="library-pills">
              <span className="library-stat">
                已收录 {catalog.length} 款（相机 {cameraCount} · 镜头 {lensCount}）
              </span>
              <div className={`status-pill ${error ? 'is-error' : index ? 'is-ready' : 'is-loading'}`}>
                <span className="status-dot" aria-hidden="true" />
                <span>{error ? '索引异常' : index ? `${current.model} · 已就绪` : `${current.model} · 加载中`}</span>
              </div>
            </div>
            <div className="meta">
              当前文档：{current.name}（{totalPages} 页{index?.version || current.version ? ` · ${index?.version || current.version}` : ''}）
            </div>
          </div>
        </div>
      </header>

      <main className="app">
        <section className="catalog-card" aria-label="松下相机与镜头说明书目录">
          <div className="catalog-head">
            <div className="catalog-title-block">
              <div className="catalog-title-row">
                <h2>产品说明书目录</h2>
                <span className="catalog-count">{catalog.length} 本已收录</span>
              </div>
              <p className="catalog-sub">支持松下 LUMIX 全系相机与镜头说明书，按类别、卡口或型号快速切换</p>
            </div>
            <button
              type="button"
              className="ghost catalog-toggle"
              onClick={() => setCatalogOpen((o) => !o)}
              aria-expanded={catalogOpen}
            >
              {catalogOpen ? '收起目录' : '展开全部产品'}
            </button>
          </div>

          {catalogOpen && (
            <div className="catalog-body">
              <div className="catalog-toolbar">
                <div className="category-tabs" role="tablist" aria-label="产品分类">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={categoryFilter === 'all'}
                    className={categoryFilter === 'all' ? 'on' : ''}
                    onClick={() => setCategoryFilter('all')}
                  >
                    全部 <span className="tab-num">{catalog.length}</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={categoryFilter === 'camera'}
                    className={categoryFilter === 'camera' ? 'on' : ''}
                    onClick={() => setCategoryFilter('camera')}
                  >
                    微单相机 <span className="tab-num">{cameraCount}</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={categoryFilter === 'lens'}
                    className={categoryFilter === 'lens' ? 'on' : ''}
                    onClick={() => {
                      setCategoryFilter('lens')
                      if (mountFilter === 'fixed') setMountFilter('all')
                    }}
                  >
                    LUMIX 镜头 <span className="tab-num">{lensCount}</span>
                  </button>
                </div>

                <div className="catalog-search-wrap">
                  <svg className="catalog-search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                    <circle cx="11" cy="11" r="7" />
                    <path d="m20 20-3.5-3.5" />
                  </svg>
                  <input
                    type="text"
                    value={catalogSearch}
                    onChange={(e) => setCatalogSearch(e.target.value)}
                    placeholder="筛选型号或名称（如 S5M2、GH7、S-R2060）"
                    aria-label="筛选产品型号"
                  />
                  {catalogSearch && (
                    <button
                      type="button"
                      className="clear-input small"
                      onClick={() => setCatalogSearch('')}
                      aria-label="清空型号筛选"
                    >
                      ×
                    </button>
                  )}
                </div>
              </div>

              <div className="mount-row" aria-label="卡口与系列筛选">
                <span className="mount-label">卡口 / 类型：</span>
                <button
                  type="button"
                  className={`mount-chip ${mountFilter === 'all' ? 'on' : ''}`}
                  onClick={() => setMountFilter('all')}
                >
                  全部
                </button>
                <button
                  type="button"
                  className={`mount-chip ${mountFilter === 'L' ? 'on' : ''}`}
                  onClick={() => setMountFilter('L')}
                >
                  L 卡口（全画幅）
                </button>
                <button
                  type="button"
                  className={`mount-chip ${mountFilter === 'M43' ? 'on' : ''}`}
                  onClick={() => setMountFilter('M43')}
                >
                  M43 卡口（G/GH）
                </button>
                {categoryFilter !== 'lens' && (
                  <button
                    type="button"
                    className={`mount-chip ${mountFilter === 'fixed' ? 'on' : ''}`}
                    onClick={() => setMountFilter('fixed')}
                  >
                    固定镜头相机
                  </button>
                )}
              </div>

              {filteredCatalog.length > 0 ? (
                <div className="product-grid" role="listbox" aria-label="选择要查阅的说明书">
                  {filteredCatalog.map((item) => {
                    const active = item.id === productId
                    const mLabel = mountLabel(item.mount)
                    return (
                      <button
                        key={item.id}
                        type="button"
                        role="option"
                        aria-selected={active}
                        disabled={busy}
                        className={`product-card ${active ? 'is-active' : ''}`}
                        onClick={() => changeProduct(item.id)}
                      >
                        <div className="product-card-top">
                          <span className={`cat-tag is-${item.category}`}>{categoryLabel(item.category)}</span>
                          {mLabel && <span className="mount-tag">{mLabel}</span>}
                          {active && <span className="active-tag">当前查阅</span>}
                        </div>
                        <div className="product-card-name">{item.name}</div>
                        <div className="product-card-meta">
                          <span className="product-card-model">{item.model}</span>
                          <span>·</span>
                          <span>{item.pages} 页</span>
                        </div>
                      </button>
                    )
                  })}
                </div>
              ) : (
                <div className="catalog-empty">
                  <div className="catalog-empty-title">
                    {catalogSearch.trim()
                      ? `未在已收录说明书中找到“${catalogSearch.trim()}”`
                      : categoryFilter === 'lens'
                        ? '暂未导入松下 LUMIX 镜头说明书'
                        : '当前筛选条件下暂无已收录产品'}
                  </div>
                  <p className="catalog-empty-desc">
                    将对应型号的官方说明书 PDF 放入项目 Manual/ 目录并运行索引脚本，系统会自动识别相机 / 镜头与卡口并加入此处。
                  </p>
                  <button
                    type="button"
                    className="ghost"
                    onClick={() => {
                      setCategoryFilter('all')
                      setMountFilter('all')
                      setCatalogSearch('')
                    }}
                  >
                    查看全部已收录产品（{catalog.length}）
                  </button>
                </div>
              )}
            </div>
          )}
        </section>

        <section className="console-card" aria-label="说明书查询控制台">
          <div className="active-product-bar">
            <div className="active-product-info">
              <span className="active-label">当前说明书</span>
              <span className={`cat-tag is-${current.category}`}>{categoryLabel(current.category)}</span>
              <strong className="active-name">{current.name}</strong>
              <span className="active-code">{current.model}</span>
              {mountLabel(current.mount) && <span className="mount-tag">{mountLabel(current.mount)}</span>}
              <span className="active-pages">{totalPages} 页</span>
            </div>
            {!catalogOpen && (
              <button type="button" className="ghost" onClick={() => setCatalogOpen(true)}>
                切换相机 / 镜头
              </button>
            )}
          </div>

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
                placeholder={
                  mode === 'qa'
                    ? current.category === 'lens'
                      ? `针对 ${current.name} 提问，例如：防抖 O.I.S. 怎么开关`
                      : `针对 ${current.name} 提问，例如：录视频没声音怎么办`
                    : current.category === 'lens'
                      ? `在 ${current.model} 说明书中搜索关键词，例如：O.I.S.、滤镜尺寸`
                      : `在 ${current.model} 说明书中搜索关键词，例如：录音电平`
                }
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
              <span className="quick-label">{current.category === 'lens' ? '镜头常见咨询：' : '常见咨询：'}</span>
              <div className="quick-chips">
                {quickQuestions.map((q) => (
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

        {mode === 'qa' && productHistory.length > 0 && (
          <details className="history">
            <summary>
              <span>{current.model} 最近提问记录</span>
              <span className="count-badge">{productHistory.length}</span>
            </summary>
            <div className="history-body">
              <ul>
                {productHistory.map((h, i) => (
                  <li key={h.ts + '-' + i}>
                    <button className="history-item" onClick={() => openHistory(h)}>
                      <span className="history-q">{h.q}</span>
                      <span className="history-arrow">查看 →</span>
                    </button>
                  </li>
                ))}
              </ul>
              <div className="history-footer">
                <button className="ghost danger-ghost" onClick={clearHistory}>清空当前产品记录</button>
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
            <span>{`正在加载 ${current.model} 官方说明书索引…`}</span>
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
            <p className="meta">
              {current.category === 'lens'
                ? '建议尝试更简短的镜头术语或规格词（如：O.I.S.、AF/MF、对焦环、滤镜尺寸、最近对焦距离）。'
                : '建议尝试更简短的菜单术语或常见功能词（如：录音电平、蓝牙、重设、AF模式）。'}
            </p>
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
        <span>Panasonic LUMIX 相机与镜头官方说明书库 · 当前查阅：{current.name}（{current.model}）</span>
        <div className="footer-actions">
          <span>所有结论请以原页图为最终准绳</span>
          <AdminDialog />
        </div>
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
              <img src={pageImageUrl(productId, viewer.doc, viewer.page)} alt={`第 ${viewer.page} 页`} />
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
