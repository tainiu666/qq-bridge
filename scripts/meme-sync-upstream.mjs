// meme-sync-upstream.mjs — 从上游仓库同步梗词条（默认只体检，--apply 才并库）
// 上游: https://github.com/thawline/dsh-memewiki 的 data/memes.db（结构与本库一致）
// 用法: node scripts/meme-sync-upstream.mjs [--apply] [--url <raw 地址>]
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { memeWikiDbPath, ensureMemeWikiDb } from '../src/meme-wiki.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const APPLY = argv.includes('--apply')
const URL_FLAG = argv.indexOf('--url')
const SRC = URL_FLAG >= 0 ? String(argv[URL_FLAG + 1] || '') : 'https://raw.githubusercontent.com/thawline/dsh-memewiki/main/data/memes.db'
const TMP = path.join(ROOT, '.dispatch-tmp', 'memewiki-upstream', 'memes.db')
const STATE = path.join(ROOT, 'state', 'memewiki', 'upstream.json')
const COLS = ['title', 'slug', 'tags', 'usage', 'origin', 'other', 'summary', 'aliases']

fs.mkdirSync(path.dirname(TMP), { recursive: true })
console.log('[sync] 拉取 ' + SRC)
const res = await fetch(SRC, { signal: AbortSignal.timeout(120000) })
if (!res.ok) {
  console.error('[sync] 下载失败 HTTP ' + res.status)
  process.exit(1)
}
const buf = Buffer.from(await res.arrayBuffer())
fs.writeFileSync(TMP, buf)
const sha = crypto.createHash('sha256').update(buf).digest('hex')
console.log('[sync] 已下载 ' + (buf.length / 1048576).toFixed(1) + 'MB sha=' + sha.slice(0, 12))

ensureMemeWikiDb()
const db = new DatabaseSync(memeWikiDbPath())
db.exec('PRAGMA busy_timeout = 5000')
db.exec("ATTACH DATABASE '" + TMP.replace(/'/g, "''") + "' AS up")
const upTotal = db.prepare('SELECT COUNT(*) AS n FROM up.memes').get().n
const dup = db.prepare('SELECT COUNT(*) AS n FROM up.memes u WHERE EXISTS (SELECT 1 FROM main.memes m WHERE m.title = u.title)').get().n
const localTotal = db.prepare('SELECT COUNT(*) AS n FROM main.memes').get().n
console.log('[sync] 上游 ' + upTotal + ' 条, 本地 ' + localTotal + ' 条, 本地已有同名 ' + dup + ' 条, 可新增 ' + (upTotal - dup) + ' 条')

let added = 0
if (APPLY) {
  const stmt = db.prepare('INSERT OR IGNORE INTO main.memes (' + COLS.join(',') + ') SELECT ' + COLS.join(',') + ' FROM up.memes')
  stmt.run()
  added = db.prepare('SELECT COUNT(*) AS n FROM main.memes').get().n - localTotal
  const meta = { at: new Date().toISOString(), url: SRC, sha256: sha, upstreamTotal: upTotal, localBefore: localTotal, added }
  fs.writeFileSync(STATE, JSON.stringify(meta, null, 2))
  console.log('[sync] 完成：新增 ' + added + ' 条，现库 ' + (localTotal + added) + ' 条；记录 → ' + STATE)
} else {
  console.log('[sync] dry-run（加 --apply 才并库）')
}
db.exec('DETACH DATABASE up')
db.close()
