// 梗库缺口报告 —— 2026-12-04
// 读 state/memewiki/miss.jsonl（qq_meme_search 查不到时由 src/meme-wiki.js 记下的词），按词聚合，
// 再拿真实词库做相近判断，直接给出结论：
//   [别名可救] 库里已有这条，只是叫法对不上 → 补 aliases 就行
//   [缺条目]   库里真没有 → 该用 qq_meme_add 补，或从外部词表导入
//   [已收录]   现在能查到了（说明上次报告之后补上了）
//
// 用法：node scripts/meme-miss-report.mjs [--days 14] [--top 30] [--json]
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import os from 'node:os'
import { DatabaseSync } from 'node:sqlite'

const MISSL = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'state', 'memewiki', 'miss.jsonl')
const DB = process.env.QQB_MEMEWIKI_DB || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'state', 'memewiki', 'memes.db')
const argv = process.argv.slice(2)
const days = (() => { const i = argv.indexOf('--days'); return i >= 0 ? Number(argv[i + 1]) || 14 : 14 })()
const top = (() => { const i = argv.indexOf('--top'); return i >= 0 ? Number(argv[i + 1]) || 30 : 30 })()
const asJson = argv.includes('--json')

if (!fs.existsSync(MISSL)) {
  console.log('[miss] 还没有任何未命中记录：' + MISSL)
  console.log('[miss] qq_meme_search 查不到时会由 src/meme-wiki.js 往这里追加一行（重启桥接后生效）')
  process.exit(0)
}

const since = Date.now() - days * 86400000
const 计数 = new Map()
let 读 = 0
let 跳过 = 0
for (const line of fs.readFileSync(MISSL, 'utf8').split(/\r?\n/)) {
  if (!line.trim()) continue
  let rec
  try { rec = JSON.parse(line) } catch (e) { 跳过++; continue }
  // t 可能是毫秒数（新日志 Date.now()）也可能是 ISO 串（旧插件），两种都吃。
  const tNum = Number(rec.t)
  const t = Number.isFinite(tNum) && tNum > 0 ? tNum : Date.parse(String(rec.t ?? rec.at ?? ''))
  if (!(t >= since)) continue
  const w = String(rec.w || rec.q || '').trim()
  if (!w) continue
  读++
  const key = w.toLowerCase()
  const cur = 计数.get(key) || { w, n: 0, last: '' }
  cur.n++
  if (!cur.last || rec.t > cur.last) cur.last = rec.t
  计数.set(key, cur)
}

// 词库可能还没建（第一次 qq_meme_search 才建表）：这时只报未命中词，不炸。
let db = null
try {
  db = new DatabaseSync(DB, { readOnly: true })
} catch {
  db = null
}
if (!db) {
  console.log('[miss] 词库还没建：' + DB + '（第一次 qq_meme_search 会自动建库）')
  console.log('[miss] 先只列未命中词（' + 计数.size + ' 个）：')
  for (const [, v] of 计数) console.log('  ' + v.w + '  ×' + v.n)
  process.exit(0)
}
const 全部标题 = db.prepare('SELECT title, aliases FROM memes').all()
const 首字 = new Map()
for (const r of 全部标题) {
  const k = String(r.title || '').slice(0, 2)
  if (!k) continue
  const arr = 首字.get(k) || []
  arr.push(r.title)
  首字.set(k, arr)
}

function 判(w) {
  const 精 = db.prepare('SELECT title FROM memes WHERE title = ?').get(w)
  if (精) return { kind: '已收录', near: 精.title }
  const 前 = db.prepare("SELECT title FROM memes WHERE lower(title) LIKE lower(?) || '%' ORDER BY length(title) ASC LIMIT 1").get(w)
  if (前) return { kind: '别名可救', near: 前.title }
  if (w.length >= 2) {
    const 反 = db.prepare('SELECT title FROM memes WHERE length(title) >= 2 AND instr(?, title) > 0 ORDER BY length(title) DESC LIMIT 1').get(w)
    if (反) return { kind: '别名可救', near: 反.title }
    if (w.length >= 3) {
      const 正 = db.prepare('SELECT title FROM memes WHERE instr(title, ?) > 0 ORDER BY length(title) ASC LIMIT 1').get(w)
      if (正) return { kind: '别名可救', near: 正.title }
    }
  }
  // 同前两字扫一遍，抓「写错一个字」的近邻
  const cand = 首字.get(String(w).slice(0, 2)) || []
  for (const t of cand.slice(0, 40)) {
    const a = String(t).toLowerCase()
    const b = String(w).toLowerCase()
    if (a === b) continue
    if (Math.abs(a.length - b.length) > 1) continue
    let d = 0
    for (let i = 0, j = 0; i < a.length && j < b.length && d <= 1;) {
      if (a[i] === b[j]) { i++; j++; continue }
      d++
      if (a.length > b.length) i++
      else if (b.length > a.length) j++
      else { i++; j++ }
    }
    if (d <= 1) return { kind: '别名可救', near: t }
  }
  return { kind: '缺条目', near: '' }
}

const rows = [...计数.values()].sort((a, b) => b.n - a.n).slice(0, top)
const out = rows.map((r) => ({ ...r, ...判(r.w) }))

if (asJson) { console.log(JSON.stringify({ days, total: 读, skipped: 跳过, items: out }, null, 2)); process.exit(0) }
console.log('[miss] 最近 ' + days + ' 天 ' + 读 + ' 次未命中 / ' + 计数.size + ' 个不同词' + (跳过 ? '；坏行 ' + 跳过 : ''))
const 分组 = new Map()
for (const r of out) { const a = 分组.get(r.kind) || []; a.push(r); 分组.set(r.kind, a) }
for (const [kind, list] of 分组) console.log('  ' + kind + '  ' + list.length)
console.log('')
const w1 = Math.max(4, ...out.map((r) => r.w.length))
for (const r of out) {
  console.log('  ' + r.w.padEnd(w1) + '  x' + String(r.n).padStart(3) + '  ' + r.kind + (r.near ? ' → ' + r.near : '') + '  (' + r.last.slice(0, 16).replace('T', ' ') + ')')
}
db.close()