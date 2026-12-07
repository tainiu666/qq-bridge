// 梗百科别名批量回填 —— 2026-12-04
// 背景：库里 6668 条 aliases 全是空的，插件那条别名检索（逗号整项精确比对）等于死代码，
// 于是 yyds / wdnmd / zsqg 这类缩写、英文名、俗称一律查不到。
// 别名来源四路（都要人工能看懂、别写脏）：
//   ① tags 里的英文 / 缩写 token
//   ② 标题括号里的别称
//   ③ 标题自带的 ASCII 段
//   ④ 标题的拼音首字母（--pinyin 才开，依赖 pinyin-pro，只在这里离线用，不进插件运行期）
//
// 用法：node scripts/meme-alias-backfill.mjs [--pinyin] [--show 30]
//       node scripts/meme-alias-backfill.mjs --apply   真写库（先自动备份）
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import os from 'node:os'
import { DatabaseSync } from 'node:sqlite'

const DB = process.env.QQB_MEMEWIKI_DB || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'state', 'memewiki', 'memes.db')
const argv = process.argv.slice(2)
const APPLY = argv.includes('--apply')
const WANT_PY = argv.includes('--pinyin')
const SHOW = (() => { const i = argv.indexOf('--show'); return i >= 0 ? Number(argv[i + 1]) || 20 : 20 })()

// 通用词/泛词：出现在 tag 里只是描述，不是这个梗的名字。写进别名会把查询引到错词条，
// 所以宁可漏 —— 别名写错比没有别名更糟。
const 通用词 = new Set([
  'csgo','cs','cs:go','meme','movie','nba','nfl','lpl','lck','up','mv','bgm','cp','pc','tv','app','ai',
  'vs','ep','pv','dj','cg','vr','ar','id','ip','diy','ok','oh','yeah','fps','rpg','mmo','moba','op','ed',
  'mvp','kpi','token','sleep','xx','xxx','official','youtube','twitter','tiktok','live','game',
])

function 抽别名(row) {
  const out = []
  const 脏 = new Set()
  const push = (raw, kind) => {
    const t = String(raw || '').replace(/\s+/g, ' ').trim()
    if (t.length < 2 || t.length > 24) return
    if (t === String(row.title || '')) return
    if (!/[\u4e00-\u9fa5A-Za-z0-9]/.test(t)) return
    if (/^[xX]{2,}$/.test(t)) return                 // XX / XXX 是词条里的占位符，不是名字
    if (/^[0-9]+$/.test(t)) return                    // 纯数字不做别名
    if (通用词.has(t.toLowerCase())) return
    if (!/[\u4e00-\u9fa5]/.test(t)) {
      if (t.length < 4 && !/^[A-Z0-9]{3,}$/.test(t)) return
    }
    if (脏.has(t.toLowerCase())) return
    脏.add(t.toLowerCase())
    out.push({ v: t, kind })
  }

  for (const tag of String(row.tags || '').split('、')) {
    const m = String(tag).match(/[A-Za-z][A-Za-z0-9:._'\-]{1,}/g)
    if (!m) continue
    for (const token of m) {
      push(token, 'tag-en')
      if (/[:._\-]/.test(token)) push(token.replace(/[:._\-]/g, ''), 'tag-en')
    }
  }
  const 括号 = String(row.title || '').match(/[（(]([^）)]{2,20})[）)]/)
  if (括号) push(括号[1], 'title-bracket')
  const ascii = String(row.title || '').match(/[A-Za-z][A-Za-z0-9]{1,}/g)
  if (ascii) for (const a of ascii) push(a, 'title-en')
  const 去尾 = String(row.title || '').replace(/(是什么梗|这个梗|的梗|梗|事件|名场面)$/, '').trim()
  if (去尾 && 去尾 !== String(row.title || '')) push(去尾, 'title-trim')
  return out
}

if (!fs.existsSync(DB)) { console.error('[alias] 找不到词库：' + DB); process.exit(1) }
if (APPLY) {
  const d = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  const bak = DB + '.bak-' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' + pad(d.getHours()) + pad(d.getMinutes())
  fs.copyFileSync(DB, bak)
  console.log('[alias] 已备份 → ' + bak)
}

const db = new DatabaseSync(DB)
try { db.exec('PRAGMA busy_timeout = 5000') } catch (e) {}
try { db.exec('PRAGMA journal_mode = WAL') } catch (e) {}

const 全部 = db.prepare('SELECT rowid, title, tags, aliases FROM memes').all()
const 总 = 全部.length

// 待写：title -> [{v, kind}]。先收四路候选，再去重合并，最后统一落盘。
const 待写 = new Map()
const 统计 = new Map()
const 占用 = new Set()   // 已被任何条目当作标题/别名的值（小写），拼音通道不许撞它们
for (const r of 全部) {
  占用.add(String(r.title || '').toLowerCase())
  for (const a of String(r.aliases || '').split(',')) {
    const t = a.trim().toLowerCase()
    if (t) 占用.add(t)
  }
}

let 已有 = 0
const 原值 = new Map()   // title -> 原始 aliases 文本，写入时当 CAS 旧值
for (const row of 全部) {
  const raw = String(row.aliases || '').trim()
  原值.set(row.title, raw)
  if (raw) { 已有++; continue }
  const 候选 = 抽别名(row)
  if (!候选.length) continue
  待写.set(row.title, 候选)
}

// ④ 拼音通道：先试首字母（全库唯一才加），撞车就退回全拼
let 拼音可用 = 0
let 全拼可用 = 0
if (WANT_PY) {
  let pinyin = null
  try { ({ pinyin } = await import('pinyin-pro')) } catch (e) {
    console.warn('[alias] 没装 pinyin-pro，跳过拼音通道（npm i --no-save pinyin-pro）')
  }
  if (pinyin) {
    const 首 = (text) => {
      try {
        return pinyin(String(text || ''), { pattern: 'first', toneType: 'none', type: 'array' })
          .join('').toLowerCase().replace(/[^a-z0-9]/g, '')
      } catch (e) { return '' }
    }
    const 全 = (text) => {
      try {
        return pinyin(String(text || ''), { pattern: 'complete', toneType: 'none', type: 'array' })
          .join('').toLowerCase().replace(/[^a-z0-9]/g, '')
      } catch (e) { return '' }
    }
    const 计数 = new Map()
    const 全计数 = new Map()
    for (const r of 全部) {
      const s = 首(r.title)
      if (s && s.length >= 2) 计数.set(s, (计数.get(s) || 0) + 1)
      const p = 全(r.title)
      if (p && p.length >= 4) 全计数.set(p, (全计数.get(p) || 0) + 1)
    }
    for (const r of 全部) {
      const 现有 = String(r.aliases || '').trim()
      const s = 首(r.title)
      let 值 = ''
      let kind = 'pinyin-initial'
      if (s && s.length >= 2 && (计数.get(s) || 0) <= 1 && !占用.has(s)) 值 = s
      if (!值) {
        // 已经有了任何别名（首字母/英文名）就别再塞全拼——那只是把 aliases 堆长，检索价值几乎为零。
        // 只给「一条别名都没有」的条目兜底：首字母撞车（两字标题尤其多）或撞到别人的名字时退回全拼，
        // 「至少把字打全也能查到」，比留空强。
        if (现有 || (待写.get(r.title) || []).length) continue
        const p = 全(r.title)
        if (p && p.length >= 4 && (全计数.get(p) || 0) <= 1 && !占用.has(p)) { 值 = p; kind = 'pinyin-full' }
      }
      if (!值) continue
      占用.add(值)
      // 已有英文别名的热门词条也要补：「康神开播了」有 cxy 之类，但群里打的是 kskbl
      const 现 = 待写.get(r.title) || (现有
        ? 现有.split(',').map((v) => ({ v: v.trim(), kind: 'existing' })).filter((c) => c.v)
        : [])
      现.push({ v: 值, kind })
      待写.set(r.title, 现)
      if (kind === 'pinyin-full') 全拼可用++
      else 拼音可用++
    }
  }
}

const 样本 = []
for (const [title, 候选] of 待写.entries()) {
  for (const c of 候选) 统计.set(c.kind, (统计.get(c.kind) || 0) + 1)
  if (样本.length < SHOW) 样本.push(title + '  →  ' + 候选.map(c => c.v).join(','))
}

console.log('[alias] 词库 ' + 总 + ' 条，已有别名 ' + 已有 + ' 条，本次待补 ' + 待写.size + ' 条')
console.log('[alias] 拼音通道：首字母 ' + 拼音可用 + ' 条，首字母撞车退回全拼 ' + 全拼可用 + ' 条（都要求全库唯一）')
for (const [k, n] of [...统计.entries()].sort((a, b) => b[1] - a[1])) console.log('  ' + k + '  ' + n)
console.log('[alias] 样本：')
for (const s of 样本) console.log('  ' + s)

if (!APPLY) {
  console.log('[alias] dry-run，未写库。确认干净后加 --apply 落盘。')
  process.exit(0)
}

const stmt = db.prepare("UPDATE memes SET aliases = ? WHERE title = ? AND IFNULL(aliases, '') = ?")
let 写 = 0
db.exec('BEGIN')
try {
  for (const [title, 候选] of 待写.entries()) {
    const 值 = 候选.slice(0, 8).map(c => c.v).join(',')
    const r = stmt.run(值, title, 原值.get(title) || '')
    写 += Number(r.changes) || 0
  }
  db.exec('COMMIT')
} catch (e) {
  try { db.exec('ROLLBACK') } catch (e2) {}
  console.error('[alias] 写入失败，已回滚：' + (e && e.message))
  process.exit(1)
}
try {
  const n = db.prepare('SELECT COUNT(*) AS n FROM memes').get().n
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('count', ?)").run(String(n))
} catch (e) {}
const 覆盖 = db.prepare("SELECT COUNT(*) AS n FROM memes WHERE aliases IS NOT NULL AND trim(aliases) <> ''").get().n
db.close()
console.log('[alias] 已写入 ' + 写 + ' 条；现在库里有别名的共 ' + 覆盖 + ' / ' + 总 + ' 条')
