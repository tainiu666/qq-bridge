// ── 梗百科（dsh-memewiki）写入通道 ─────────────────────────────────────────
//
// 插件本体（C:/Users/TaiNiu/.dsh/plugins/dsh-memewiki）只给了「查」的工具
// （search_meme_wiki），写入原本只能靠它的设置页手动点。但她在各个平台上天天刷到新梗，
// 看见了不记就直接丢了——所以这里开一条程序化写入的路。
//
// 直接操作它的 SQLite（data/memes.db，表 memes），字段与插件设置页 /save 完全一致：
//   title / slug / tags / usage / origin / other / summary / aliases 全是 TEXT。
// 注意两个格式约定（照库里 6668 条真实数据来的，别自己发明）：
//   tags    —— 中文顿号「、」分隔（如「动物梗、表情包、反差」）
//   aliases —— 英文逗号分隔（插件用 instr(','||aliases||',') 做匹配，逗号是硬约定）
// Node 24 自带 node:sqlite，不装任何依赖。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// 【2026-12-07 搬家】词库本来寄生在第三方插件 dsh-memewiki 的私有目录里
// （~/.dsh/plugins/dsh-memewiki/data/memes.db）。换机之后那个插件从没装过，
// 于是「本地 6668 条」这句提示词一直在说谎：目录不存在，查询永远落空。
// 现在主库搬进本仓库 state/memewiki/memes.db（落盘位置固定、能随时备份重建；state/ 不进版本库），
// 优先级：QQB_MEMEWIKI_DB（测试/迁移）→ 仓库库 → 旧插件库（老机器兜底，首次建库时整份复制）。
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_DB = path.join(ROOT, 'state', 'memewiki', 'memes.db')
const LEGACY_DB = path.join(os.homedir(), '.dsh', 'plugins', 'dsh-memewiki', 'data', 'memes.db')

let DatabaseSync = null
try {
  ;({ DatabaseSync } = await import('node:sqlite'))
} catch (error) {
  console.warn('[meme-wiki] 这个 Node 没有 node:sqlite，梗百科写入不可用：' + (error?.message ?? error))
}

export function memeWikiDbPath() {
  return String(process.env.QQB_MEMEWIKI_DB || DEFAULT_DB)
}

export function memeWikiReady() {
  return Boolean(DatabaseSync) && fs.existsSync(memeWikiDbPath())
}

// 【2026-12-22】梗库版本号：本进程每次成功增/改/删推进；外部连接写库靠 SQLite data_version 发现。
// 复用一条只读连接读 data_version，不每次重开库，也不往库里写任何东西。
let revisionLocal = 0
let revisionExternal = 0
let revisionDb = null
let revisionDbPath = ''
let revisionDataVersion = null

export function closeRevisionDb() {
  if (revisionDb) revisionExternal += 1
  try { revisionDb && revisionDb.close() } catch {}
  revisionDb = null
  revisionDbPath = ''
  revisionDataVersion = null
}

function readRevisionDataVersion() {
  if (!DatabaseSync) return null
  const file = memeWikiDbPath()
  const resolved = path.resolve(file)
  if (!fs.existsSync(file)) { closeRevisionDb(); return null }
  if (revisionDb && revisionDbPath !== resolved) closeRevisionDb()
  try {
    if (!revisionDb) {
      revisionDb = new DatabaseSync(file, { readOnly: true })
      revisionExternal += 1
      revisionDbPath = resolved
      // 聊天热路径只探测版本，遇写锁立即退回上次版本，下一条消息再查。
      revisionDb.exec('PRAGMA busy_timeout = 0')
    }
    const row = revisionDb.prepare('PRAGMA data_version').get()
    const value = Number(row?.data_version ?? Object.values(row || {})[0])
    return Number.isFinite(value) ? value : null
  } catch {
    // 短时写锁下保留上次的版本基线，下一次再试。
    return null
  }
}

function syncRevisionDataVersion() {
  const dv = readRevisionDataVersion()
  if (dv !== null) revisionDataVersion = dv
}

function noteMemeWikiWrite() {
  revisionLocal += 1
  // 本进程刚提交的改动同步成基线，不算外部写入；也避免一次写入多次提交被重复计数。
  if (revisionDb) syncRevisionDataVersion()
}

/** 梗库版本号：成功写入或外部连接提交后变化，供上层缓存失效判断。 */
export function memeWikiRevision() {
  const dv = readRevisionDataVersion()
  if (dv !== null) {
    if (revisionDataVersion === null) revisionDataVersion = dv
    else if (dv !== revisionDataVersion) {
      revisionExternal += Math.max(1, Math.abs(dv - revisionDataVersion))
      revisionDataVersion = dv
    }
  }
  return revisionLocal + revisionExternal
}

/**
 * 建表 + 老库迁移，幂等，随时可调。
 *
 * 为什么不能"缺表就报错"：换机/换目录之后第一次调用永远是「库不存在」，
 * 那种情况下报错等于把这个工具焊死；自动建表才能让 qq_meme_add 第一次就写进去。
 * 迁移只在「新库不存在、旧插件库存在」时发生，不覆盖任何已有文件。
 */
export function ensureMemeWikiDb() {
  if (!DatabaseSync) return { ok: false, error: '这个 Node 没有 node:sqlite' }
  const file = memeWikiDbPath()
  try { fs.mkdirSync(path.dirname(file), { recursive: true }) } catch {}
  try {
    if (!fs.existsSync(file) && fs.existsSync(LEGACY_DB) && path.resolve(LEGACY_DB) !== path.resolve(file)) {
      fs.copyFileSync(LEGACY_DB, file)
    }
  } catch {}
  let db = null
  try {
    db = new DatabaseSync(file)
    db.exec(`CREATE TABLE IF NOT EXISTS memes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL UNIQUE,
      slug TEXT DEFAULT '',
      tags TEXT DEFAULT '',
      usage TEXT DEFAULT '',
      origin TEXT DEFAULT '',
      other TEXT DEFAULT '',
      summary TEXT DEFAULT '',
      aliases TEXT DEFAULT ''
    )`)
    db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT DEFAULT '')")
    db.exec('CREATE INDEX IF NOT EXISTS idx_memes_title ON memes(title)')
    try { db.exec('PRAGMA busy_timeout = 5000') } catch {}
    try { db.exec('PRAGMA journal_mode = WAL') } catch {}
    const total = Number(db.prepare('SELECT COUNT(*) AS n FROM memes').get().n) || 0
    try {
      const saved = db.prepare("SELECT value FROM meta WHERE key = 'count'").get()
      if (!saved || String(saved.value) !== String(total)) {
        db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('count', ?)").run(String(total))
      }
    } catch {}
    return { ok: true, path: file, total }
  } catch (error) {
    return { ok: false, error: '建库失败：' + (error?.message ?? error) }
  } finally {
    try { db && db.close() } catch {}
  }
}

/**
 * 查梗：标题精确 > 标题模糊 > 标签/摘要/别名。
 *
 * aliases 是英文逗号分隔（插件老约定），用 instr 风格匹配；同时保留 LIKE 兜底，
 * 这样手写成「马头、马指导」这种中文顿号也能命中。
 */
export function searchMemeWiki(query, limit = 5) {
  const q = String(query || '').trim()
  if (!q) return []
  ensureMemeWikiDb()
  const db = openDb()
  if (!db) return []
  const n = Math.min(Math.max(Number(limit) || 5, 1), 10)
  try {
    const like = '%' + q.replace(/[\\%_]/g, '\\$&') + '%'
    return db.prepare(
      'SELECT title, slug, tags, usage, origin, other, summary, aliases FROM memes '
      + "WHERE title = ? OR title LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\' OR aliases LIKE ? ESCAPE '\\' "
      + "ORDER BY CASE WHEN title = ? THEN 0 WHEN title LIKE ? ESCAPE '\\' THEN 1 ELSE 2 END, length(title) ASC LIMIT ?",
    ).all(q, like, like, like, like, q, like, n)
  } catch {
    return []
  } finally {
    try { db.close() } catch {}
  }
}

function openDb() {
  if (!DatabaseSync) return null
  const file = memeWikiDbPath()
  if (!fs.existsSync(file)) return null
  try {
    const db = new DatabaseSync(file)
    // 【2026-11-11 修·P1】默认 journal_mode=delete + busy_timeout=0，而 qq_meme_add（MCP 进程）
    // 与插件设置页保存（DSH 主进程）是**跨进程**并发写同一个库 —— 实测并发时 0ms 就抛
    // "database is locked"，addMemeWiki 直接返回 ok:false，没有重试。
    // 这里改成 WAL + 5 秒忙等，跨进程写会排队而不是立刻失败。
    try { db.exec('PRAGMA busy_timeout = 5000') } catch {}
    try { db.exec('PRAGMA journal_mode = WAL') } catch {}
    return db
  } catch (error) {
    console.warn('[meme-wiki] 打开词库失败：' + (error?.message ?? error))
    return null
  }
}

/**
 * 梗词预查（2026-12-07 加，自研版）：提示词投递前先看「像不像在问梗」，
 * 命中就从本地词库取一条塞进唤醒提示，让她直接接梗，不用先调工具。
 * 只处理短句/问梗句——长段闲聊一律返回空，避免每轮都塞词条占上下文。
 */
const MEME_ASK_FORMS = [
  '是?什么意思', '是?什么梗', '是?什么鬼', '是?什么来头', '是?怎么回事',
  '是?啥意思', '是?啥梗', '是?啥鬼', '是?谁啊', '是?谁', '是?啥', '是?什么',
  '怎么来的', '哪来的', '怎么回事', '出处',
]
const MEME_Q_RE = new RegExp('(?:' + MEME_ASK_FORMS.join('|') + ')')
const MEME_ASK_END_RE = new RegExp('(?:' + MEME_ASK_FORMS.join('|') + ')(?:啊|呀|呢|吗|嘛)?$')
const MEME_ASK_HEAD_RE = /^(?:请问一下|请问|问一下|问下|这个梗|那个梗|这个|那个)[\s:：,，]*/
const MEME_ASK_TERM_RE = new RegExp('([\\u4e00-\\u9fa5A-Za-z0-9]{2,24}?)(?:' + MEME_ASK_FORMS.join('|') + ')', 'g')
const MEME_TRAIL_RE = /[?？!！。，,、~～\s]+$/

function cleanMemeAskEnd(value) {
  const base = String(value || '').replace(MEME_TRAIL_RE, '').trim()
  const cut = base.replace(MEME_ASK_END_RE, '').trim()
  // 剥完不足 2 字说明整句本身就是完整词条（如「什么鬼」「谁啊」），保持原样。
  return cut.length >= 2 ? cut : base
}
function cleanMemeAskHead(value) {
  const base = String(value || '').trim()
  const cut = base.replace(MEME_ASK_HEAD_RE, '').trim()
  return cut.length >= 2 ? cut : base
}

// 主动查词可模糊搜索，自动提示只信完整标题或唯一的完整别名。摘要中提到某词不代表词义相同。
function exactPrefetchMatch(term) {
  ensureMemeWikiDb()
  const db = openDb()
  if (!db) return null
  try {
    const needle = String(term || '').trim().toLocaleLowerCase()
    if (!needle) return null
    const titleMatch = db.prepare('SELECT title, summary, usage, origin FROM memes WHERE title = ? COLLATE NOCASE LIMIT 1').get(needle)
    if (titleMatch) return titleMatch
    const escaped = needle.replace(/[\\%_]/g, '\\$&')
    const rows = db.prepare("SELECT title, summary, usage, origin, aliases FROM memes WHERE aliases <> '' AND lower(aliases) LIKE ? ESCAPE '\\'")
      .all('%' + escaped + '%')
    const hits = new Map()
    for (const row of rows) {
      const parts = String(row.aliases || '').split(/[,，、]/).map((s) => s.trim().toLocaleLowerCase()).filter(Boolean)
      if (parts.includes(needle)) hits.set(row.title, row)
    }
    // 只在唯一命中时返回；别名多个词条撞车时宁可不猜。
    return hits.size === 1 ? [...hits.values()][0] : null
  } finally {
    db.close()
  }
}

export function memePrefetchText(raw) {
  const text = String(raw || '').replace(/\[CQ:[^\]]+\]/g, ' ').replace(/\s+/g, ' ').trim()
  if (!text) return ''
  const isQuestion = MEME_Q_RE.test(text)
  if (!isQuestion && text.length > 12) return ''
  const body = text.replace(MEME_TRAIL_RE, '').trim()
  const cands = []
  const add = (value) => {
    const c = String(value || '').trim()
    if (c.length >= 2 && !cands.includes(c)) cands.push(c)
  }
  // 先原样查完整词条（如「什么鬼」「是谁啊」本身也是词条标题），再做任何剥离。
  add(body)
  for (const match of text.matchAll(/[「『"“]([^」』"”]{1,12})[」』"”]/g)) {
    const q = match[1].trim()
    add(q)
    if (isQuestion) add(cleanMemeAskEnd(q))
  }
  if (isQuestion) {
    const noEnd = cleanMemeAskEnd(body)
    add(noEnd)
    add(cleanMemeAskHead(noEnd))
    add(cleanMemeAskHead(body))
    add(cleanMemeAskEnd(cleanMemeAskHead(body)))
    for (const match of text.matchAll(MEME_ASK_TERM_RE)) {
      const g = match[1].trim()
      add(g)
      add(cleanMemeAskHead(g))
      add(cleanMemeAskEnd(g))
    }
  }
  const cut = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n)
  for (const c of cands) {
    const r = exactPrefetchMatch(c)
    if (!r) continue
    return '【梗词预查·' + c + '】词库已有「' + r.title + '」：' + cut(r.summary || r.usage || r.origin, 140)
      + (r.summary && r.origin ? '（出处：' + cut(r.origin, 80) + '）' : '')
      + '\n只作候选释义，先核对当前话题。语境不符就忽略。'
  }
  return ''
}

/**
 * 记一次「查不到」：追加到 state/memewiki/miss.jsonl（一行一个 JSON）。
 * 2026-12-07 起由本仓库自己记（旧插件的 ~/.dsh/memewiki-miss.jsonl 已经没人写了），
 * scripts/meme-miss-report.mjs 读这个文件出缺口报告。
 */
export function logMemeMiss(query) {
  const q = String(query || '').trim()
  if (!q) return
  try {
    const file = path.join(path.dirname(memeWikiDbPath()), 'miss.jsonl')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    // 字段与旧插件日志（w / t）兼容，脚本不用改就能读；q / at 是给人看的。
    fs.appendFileSync(file, JSON.stringify({ w: q, t: Date.now(), q, at: new Date().toISOString() }) + '\n', 'utf8')
  } catch {}
}

/** 按标题精确找一条（用来判重）。 */
export function findMemeWiki(title) {
  const db = openDb()
  if (!db) return null
  try {
    return db.prepare('SELECT * FROM memes WHERE title = ?').get(String(title || '').trim()) || null
  } catch {
    return null
  } finally {
    try { db.close() } catch {}
  }
}

export function countMemeWiki() {
  const db = openDb()
  if (!db) return null
  try {
    return Number(db.prepare('SELECT COUNT(*) AS n FROM memes').get().n) || 0
  } catch {
    return null
  } finally {
    try { db.close() } catch {}
  }
}

/** 分页列举（控制台用）：按标题字典序，支持 q 模糊匹配。 */
export function listMemeWiki({ q = '', limit = 50, offset = 0 } = {}) {
  ensureMemeWikiDb()
  const db = openDb()
  if (!db) return { total: 0, items: [] }
  try {
    const kw = String(q || '').trim()
    const like = '%' + kw.replace(/[\\%_]/g, '\\$&') + '%'
    const where = kw ? "WHERE title LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\' OR aliases LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\'" : ''
    const args = kw ? [like, like, like, like] : []
    const total = Number(db.prepare('SELECT COUNT(*) AS n FROM memes ' + where).get(...args).n) || 0
    const lim = Math.min(Math.max(Number(limit) || 50, 1), 200)
    const off = Math.max(Number(offset) || 0, 0)
    const items = db.prepare(
      'SELECT title, slug, tags, summary, aliases FROM memes ' + where + ' ORDER BY title LIMIT ? OFFSET ?',
    ).all(...args, lim, off)
    return { total, items }
  } catch {
    return { total: 0, items: [] }
  } finally {
    try { db.close() } catch {}
  }
}

/** 删除一条（控制台用）。返回 changed 表示是否真删掉。 */
export function removeMemeWiki(title) {
  const t = String(title || '').trim()
  if (!t) return { ok: false, error: '标题不能空' }
  ensureMemeWikiDb()
  const db = openDb()
  if (!db) return { ok: false, error: '词库不可写' }
  try {
    const res = db.prepare('DELETE FROM memes WHERE title = ?').run(t)
    const changed = Number(res.changes) || 0
    if (changed > 0) {
      // 顺手维护 meta.count，避免下次读操作兜底补写计数时把只读查询误当成外部写入。
      try {
        const n = Number(db.prepare('SELECT COUNT(*) AS n FROM memes').get().n) || 0
        const saved = db.prepare("SELECT value FROM meta WHERE key = 'count'").get()
        if (!saved || String(saved.value) !== String(n)) {
          db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('count', ?)").run(String(n))
        }
      } catch {}
      noteMemeWikiWrite()
    }
    return { ok: true, changed, total: countMemeWiki() }
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) }
  } finally {
    try { db.close() } catch {}
  }
}

/** 读未命中记录（控制台缺口面板）：按词聚合，返回 [{w, n, lastAt}]。 */
export function readMemeMiss(days = 14, limit = 50) {
  const file = path.join(path.dirname(memeWikiDbPath()), 'miss.jsonl')
  if (!fs.existsSync(file)) return []
  const since = Date.now() - Math.max(1, Number(days) || 14) * 86400000
  const map = new Map()
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue
    let rec
    try { rec = JSON.parse(line) } catch { continue }
    const tNum = Number(rec.t)
    const at = Number.isFinite(tNum) && tNum > 0 ? tNum : Date.parse(String(rec.at ?? rec.t ?? ''))
    if (!(at >= since)) continue
    const w = String(rec.w || rec.q || '').trim()
    if (!w) continue
    const cur = map.get(w) || { w, n: 0, lastAt: 0 }
    cur.n += 1
    if (at > cur.lastAt) cur.lastAt = at
    map.set(w, cur)
  }
  return [...map.values()].sort((a, b) => b.n - a.n || b.lastAt - a.lastAt).slice(0, Math.min(Math.max(Number(limit) || 50, 1), 200))
}

/**
 * 新增/更新一条梗。
 * 已存在且 overwrite=false 时直接返回 existing，不覆盖（免得自动刷站把她手写的词条冲掉）。
 * aliases 不传时沿用库里原来的（插件 /save 也是这个规则）。
 */
export function addMemeWiki(input = {}) {
  const title = String(input.title || '').trim()
  if (!title) return { ok: false, error: '标题不能空' }
  if (title.length > 60) return { ok: false, error: '标题太长了（≤60 字）' }
  ensureMemeWikiDb()
  const db = openDb()
  if (!db) return { ok: false, error: '词库不可写（没有 node:sqlite 或建库失败）' }
  try {
    const old = db.prepare('SELECT * FROM memes WHERE title = ?').get(title)
    if (!old && input.updateOnly) return { ok: false, error: '词条已不存在，请刷新列表' }
    if (old && input.overwrite !== true) {
      return { ok: true, existed: true, title, item: old }
    }
    // 【2026-11-11 修·P0】INSERT OR REPLACE 是**整行重建**，原来只有 aliases 做了旧值回填，
    // 其余字段一律 String(input.x || '')。于是调用方传 overwrite=true 只想改一句话，
    // 就把原有的 tags / usage / origin / summary 全部清空 —— 而 qq_meme_add 的描述恰好写着
    // 「要改就传 overwrite=true」，模型照做就会毁掉原词条。现在每个字段都按需回填旧值。
    const keep = (field, fallback) => (input[field] !== undefined
      ? String(input[field] || '')
      : String((old && old[field]) || fallback || ''))
    const aliases = keep('aliases', '')
    db.prepare(
      'INSERT OR REPLACE INTO memes (title, slug, tags, usage, origin, other, summary, aliases) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      title,
      keep('slug', title),
      keep('tags', ''),
      keep('usage', ''),
      keep('origin', ''),
      keep('other', ''),
      keep('summary', ''),
      aliases,
    )
    // 顺手维护 meta.count，设置页显示的总数才准
    try {
      const n = Number(db.prepare('SELECT COUNT(*) AS n FROM memes').get().n) || 0
      const saved = db.prepare("SELECT value FROM meta WHERE key = 'count'").get()
      if (!saved || String(saved.value) !== String(n)) {
        db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('count', ?)").run(String(n))
      }
    } catch {}
    noteMemeWikiWrite()
    return { ok: true, existed: Boolean(old), title, total: countMemeWiki() }
  } catch (error) {
    return { ok: false, error: '写入失败：' + (error?.message ?? error) }
  } finally {
    try { db.close() } catch {}
  }
}
