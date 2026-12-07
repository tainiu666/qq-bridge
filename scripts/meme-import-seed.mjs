// meme-import-seed.mjs — 把外部 memes.db 的词条并进本地梗库（默认 dry-run）
// 用法: node scripts/meme-import-seed.mjs <外部 memes.db> [--apply]
// 只按 title 去重：本地已有的词条一律不覆盖（本地是权威，手写/更正在这边）。
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { memeWikiDbPath, ensureMemeWikiDb } from '../src/meme-wiki.js'

const src = process.argv[2]
const apply = process.argv.includes('--apply')
if (!src || !fs.existsSync(src)) {
  console.error('用法: node scripts/meme-import-seed.mjs <外部 memes.db> [--apply]')
  process.exit(1)
}
ensureMemeWikiDb()
const dest = memeWikiDbPath()
const db = new DatabaseSync(dest)
db.exec('PRAGMA busy_timeout = 5000')
const attach = src.replace(/'/g, "''")
db.exec(`ATTACH DATABASE '${attach}' AS seed`)

const COLS = ['title', 'slug', 'tags', 'usage', 'origin', 'other', 'summary', 'aliases']
const total = db.prepare('SELECT COUNT(*) AS n FROM seed.memes').get().n
const dup = db.prepare('SELECT COUNT(*) AS n FROM seed.memes s WHERE EXISTS (SELECT 1 FROM main.memes m WHERE m.title = s.title)').get().n
const fresh = total - dup
console.log(`[import] 源库 ${total} 条，本地已有同名 ${dup} 条，可新增 ${fresh} 条 → ${dest}`)
if (!apply) {
  const 样例 = db.prepare('SELECT title FROM seed.memes s WHERE NOT EXISTS (SELECT 1 FROM main.memes m WHERE m.title = s.title) LIMIT 5').all().map((r) => r.title)
  console.log('[import] dry-run，示例可导入：' + 样例.join(' / '))
  db.close()
  process.exit(0)
}
const stmt = db.prepare(`INSERT OR IGNORE INTO main.memes (${COLS.join(',')}) SELECT ${COLS.join(',')} FROM seed.memes`)
const before = db.prepare('SELECT COUNT(*) AS n FROM main.memes').get().n
stmt.run()
const after = db.prepare('SELECT COUNT(*) AS n FROM main.memes').get().n
db.exec('DETACH DATABASE seed')
db.close()
console.log(`[import] 完成：${before} → ${after} 条（新增 ${after - before}）`)
