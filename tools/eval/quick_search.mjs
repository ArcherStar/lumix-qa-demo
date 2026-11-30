import fs from 'node:fs'
import { Bm25Index } from '../../web/src/search.ts'

const idx = JSON.parse(fs.readFileSync('web/public/data/s5m2/index.json', 'utf-8'))
const syn = JSON.parse(fs.readFileSync('web/public/data/synonyms.json', 'utf-8'))
const engine = new Bm25Index(idx.chunks)
const qs = ['电池能用多久', '恢复出厂设置', '对焦不准怎么办', '相机能防水吗', '录视频没声音', '怎么给相机充电', '如何连接手机', '怎么设置快门速度', '录音电平怎么调', '实时合成怎么用', '今天天气怎么样']
const NL = String.fromCharCode(10)
for (const q of qs) {
  const r = engine.search(q, 4, syn)
  console.log(NL + '### ' + q + '  confident=' + r.confident + ' coverage=' + r.coverage.toFixed(2))
  for (const h of r.hits) {
    console.log('  p' + h.chunk.page + ' [' + h.score.toFixed(1) + ' cov=' + h.coverage.toFixed(2) + '] ' + h.chunk.heading + ' | ' + h.chunk.text.split(NL).join(' ').slice(0, 40))
  }
}
