import fs from 'node:fs'
import { Bm25Index } from '../../web/src/search.ts'

const idx = JSON.parse(fs.readFileSync('web/public/data/s5m2/index.json', 'utf-8'))
const syn = JSON.parse(fs.readFileSync('web/public/data/synonyms.json', 'utf-8'))
const engine = new Bm25Index(idx.chunks)
const NL = String.fromCharCode(10)
for (const c of idx.chunks) {
  if (c.page === 22) console.log('p22 chunk', c.id, 'len', c.text.length, c.text.split(NL).join(' / ').slice(0, 120))
}
for (const q of ['相机能防水吗', '对焦不准怎么办', '相机防水吗', '能不能防溅']) {
  const r = engine.search(q, 10, syn)
  console.log(NL + '### ' + q + ' confident=' + r.confident + ' coverage=' + r.coverage.toFixed(2))
  r.hits.forEach((h, i) => console.log('  ' + (i + 1) + ' p' + h.chunk.page + ' [' + h.score.toFixed(1) + '] ' + h.chunk.heading + ' | ' + h.chunk.text.split(NL).join(' ').slice(0, 36)))
}
