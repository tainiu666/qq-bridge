// 工具调用统计 —— 2026-11-14
// 读 state/tool-calls.jsonl（桥接真实落账的每次 MCP 工具调用），按工具名汇总。
// 用途：验证「她到底有没有在查梗」这种行为改动是否真的发生，而不是只看代码改了没。
// 用法：npm run tally:tools
//       npm run tally:tools -- --hours 24
//       npm run tally:tools -- --top 15
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const FILE = path.join(ROOT, 'state', 'tool-calls.jsonl')

const argv = process.argv.slice(2)
function argNum(flag, dflt) {
  const i = argv.indexOf(flag)
  if (i < 0) return dflt
  const n = Number(argv[i + 1])
  return Number.isFinite(n) ? n : dflt
}
const hours = argNum('--hours', 0)
const top = argNum('--top', 0)

if (!fs.existsSync(FILE)) { console.error('[tally] 没有 ' + FILE); process.exit(1) }

const lines = fs.readFileSync(FILE, 'utf8').split(/\r?\n/).filter(Boolean)
const since = hours > 0 ? Date.now() - hours * 3600 * 1000 : 0
const counts = new Map()
const fails = new Map()
let used = 0, skipped = 0, first = '', last = ''
for (const line of lines) {
  let rec
  try { rec = JSON.parse(line) } catch { skipped++; continue }
  const t = rec.time ? Date.parse(rec.time) : 0
  if (since && !(t >= since)) { skipped++; continue }
  const name = String(rec.tool || rec.name || '')
  if (!name) { skipped++; continue }
  used++
  if (!first || (rec.time && rec.time < first)) first = rec.time
  if (!last || (rec.time && rec.time > last)) last = rec.time
  counts.set(name, (counts.get(name) || 0) + 1)
  if (rec.ok === false) fails.set(name, (fails.get(name) || 0) + 1)
}

const rows = [...counts.entries()].sort((a, b) => b[1] - a[1])
const show = top > 0 ? rows.slice(0, top) : rows
console.log('[tally] ' + used + ' 次调用 / ' + rows.length + ' 种工具' + (hours ? '（最近 ' + hours + ' 小时）' : '（全部）'))
console.log('[tally] 时间范围 ' + (first || '-') + ' → ' + (last || '-') + (skipped ? '；跳过 ' + skipped + ' 行' : ''))
const w = Math.max(4, ...show.map(([n]) => n.length))
for (const [name, n] of show) {
  const f = fails.get(name) || 0
  console.log('  ' + name.padEnd(w) + '  ' + String(n).padStart(5) + (f ? '  （失败 ' + f + '）' : ''))
}
const meme = (counts.get('mcp__snowluma__qq_meme_search') || 0) + (counts.get('qq_meme_search') || 0)
const memeAdd = (counts.get('mcp__snowluma__qq_meme_add') || 0) + (counts.get('qq_meme_add') || 0)
const slang = (counts.get('mcp__snowluma__qq_slang_query') || 0) + (counts.get('qq_slang_query') || 0)
console.log('[tally] 查梗 qq_meme_search = ' + meme + ' 次（写入 qq_meme_add = ' + memeAdd + ' 次）；qq_slang_query = ' + slang + ' 次')
