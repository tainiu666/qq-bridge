// 独立离线回归：chat-relevance 缓存版本失效 + meme-wiki 版本推进/data_version 外部写入。
// 仅用 Node 内置库与冻结源文件；模拟依赖，不访问真实配置/状态/服务/外网。
// 梗库检查放到子进程跑（版本监测连接在子进程退出时释放），本单 .dispatch-tmp/ 下的临时库由父进程清理。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const SELF = fileURLToPath(import.meta.url)
const ROOT = path.resolve(path.dirname(SELF), '..')
const TMP_ROOT = path.join(ROOT, '.dispatch-tmp')
const DB_DIR_NAME = 'test-four-2g-'
const isChild = process.argv[2] === '--meme-wiki-child'

function runStep(counter, name, fn) {
  fn()
  counter.n += 1
  console.log(`  ok ${counter.n} - ${name}`)
}

async function runCacheChecks() {
  const { createRelevanceCache } = await import('../src/chat-relevance.js')
  const counter = { n: 0 }
  const messages = [
    { seq: 1, sender: 'u1', text: '哈基米是什么梗' },
    { seq: 2, sender: 'u2', text: '今天天气不错' },
  ]
  const quiet = { key: 'g:1', messages }

  runStep(counter, '未传 getRevision 时保持原有行为：同消息命中缓存，换消息重查', () => {
    let calls = 0
    const cache = createRelevanceCache({ prefetchMeme: () => `预查${++calls}` })
    const a = cache.resolve(quiet)
    const b = cache.resolve({ ...quiet, messages: messages.map((m) => ({ ...m })) })
    assert.strictEqual(b, a)
    assert.equal(a.memoText, '预查1')
    assert.equal(calls, 1)
    const c = cache.resolve({ ...quiet, messages: [...messages, { seq: 3, sender: 'u1', text: '新消息' }] })
    assert.equal(c.memoText, '预查2')
    assert.equal(calls, 2)
  })

  runStep(counter, 'getRevision 不变时命中缓存，变化后作废并重新预查', () => {
    let rev = 0
    let calls = 0
    const cache = createRelevanceCache({
      getRevision: () => rev,
      prefetchMeme: () => `版本${rev}#${++calls}`,
    })
    const a = cache.resolve(quiet)
    assert.equal(a.memoText, '版本0#1')
    const b = cache.resolve(quiet)
    assert.strictEqual(b, a)
    assert.equal(calls, 1)
    rev = 1
    const c = cache.resolve(quiet)
    assert.equal(c.memoText, '版本1#2')
    assert.notStrictEqual(c, a)
    assert.equal(calls, 2)
    assert.strictEqual(cache.resolve(quiet), c)
    assert.equal(calls, 2)
  })

  runStep(counter, 'getRevision 与 currentKey 共同参与指纹', () => {
    let rev = 'r1'
    let calls = 0
    const cache = createRelevanceCache({ getRevision: () => rev, prefetchMeme: () => String(++calls) })
    cache.resolve({ key: 'g:1', messages })
    cache.resolve({ key: 'g:2', messages })
    assert.equal(calls, 2)
    cache.resolve({ key: 'g:2', messages })
    assert.equal(calls, 2)
    rev = 'r2'
    cache.resolve({ key: 'g:2', messages })
    assert.equal(calls, 3)
  })

  runStep(counter, 'getRevision 抛出异常或非函数时降级处理、不中断缓存', () => {
    let calls = 0
    const thrown = createRelevanceCache({
      getRevision: () => { throw new Error('mock revision failure') },
      prefetchMeme: () => `异常回退${++calls}`,
    })
    const a = thrown.resolve(quiet)
    assert.equal(a.memoText, '异常回退1')
    assert.strictEqual(thrown.resolve(quiet), a)
    assert.equal(calls, 1)
    const notFn = createRelevanceCache({ getRevision: 123, prefetchMeme: () => `非函数${++calls}` })
    assert.equal(notFn.resolve(quiet).memoText, '非函数2')
    assert.equal(calls, 2)
  })

  runStep(counter, '模拟梗库版本变化：同消息重新预查并拿到新释义', () => {
    let revision = 0
    let summary = '旧释义'
    const cache = createRelevanceCache({
      getRevision: () => revision,
      prefetchMeme: () => `【梗】${summary}`,
    })
    const a = cache.resolve(quiet)
    assert.equal(a.memoText, '【梗】旧释义')
    summary = '新释义'
    assert.equal(cache.resolve(quiet).memoText, '【梗】旧释义')
    revision += 1
    const b = cache.resolve(quiet)
    assert.equal(b.memoText, '【梗】新释义')
    assert.notStrictEqual(b, a)
  })

  console.log(`  相关性缓存检查通过：${counter.n} 项`)
}

async function runMemeWikiChecks(dbPath) {
  process.env.QQB_MEMEWIKI_DB = dbPath
  const mw = await import('../src/meme-wiki.js')
  const { createRelevanceCache } = await import('../src/chat-relevance.js')
  const { DatabaseSync } = await import('node:sqlite')
  const dir = path.dirname(dbPath)
  const counter = { n: 0 }
  const statMain = () => {
    const st = fs.statSync(dbPath)
    return { size: st.size, mtimeMs: st.mtimeMs }
  }
  const files = () => fs.readdirSync(dir).sort()

  runStep(counter, '库不存在时 memeWikiRevision 可读且不建库不写文件', () => {
    assert.equal(fs.existsSync(dbPath), false)
    const a = mw.memeWikiRevision()
    const b = mw.memeWikiRevision()
    assert.equal(typeof a, 'number')
    assert.equal(a, b)
    assert.equal(fs.existsSync(dbPath), false)
  })

  assert.equal(mw.ensureMemeWikiDb().ok, true)
  const rBase = mw.memeWikiRevision()

  runStep(counter, '建库后版本稳定，空标题新增失败不推进版本', () => {
    assert.equal(mw.memeWikiRevision(), rBase)
    const bad = mw.addMemeWiki({ title: '   ' })
    assert.equal(bad.ok, false)
    assert.equal(mw.memeWikiRevision(), rBase)
  })

  let rAfterAdd = 0
  runStep(counter, '成功新增词条推进版本', () => {
    const res = mw.addMemeWiki({ title: '哈基米', summary: '旧释义', tags: '测试', aliases: 'hajimi' })
    assert.equal(res.ok, true)
    assert.equal(res.existed, false)
    rAfterAdd = mw.memeWikiRevision()
    assert.ok(rAfterAdd > rBase)
    assert.equal(mw.findMemeWiki('哈基米').summary, '旧释义')
  })

  runStep(counter, '已存在且不覆盖时不推进版本、不改内容', () => {
    const res = mw.addMemeWiki({ title: '哈基米', summary: '不应覆盖' })
    assert.equal(res.ok, true)
    assert.equal(res.existed, true)
    assert.equal(mw.memeWikiRevision(), rAfterAdd)
    assert.equal(mw.findMemeWiki('哈基米').summary, '旧释义')
  })

  let rAfterUpdate = 0
  runStep(counter, '成功覆盖修改推进版本并更新内容', () => {
    const res = mw.addMemeWiki({ title: '哈基米', summary: '新释义', overwrite: true })
    assert.equal(res.ok, true)
    assert.equal(res.existed, true)
    rAfterUpdate = mw.memeWikiRevision()
    assert.ok(rAfterUpdate > rAfterAdd)
    assert.equal(mw.findMemeWiki('哈基米').summary, '新释义')
  })

  runStep(counter, '重复读取版本不推进、不写库也不新增文件', () => {
    const beforeMain = statMain()
    const beforeFiles = files()
    const a = mw.memeWikiRevision()
    const b = mw.memeWikiRevision()
    const c = mw.memeWikiRevision()
    assert.equal(a, b)
    assert.equal(b, c)
    assert.equal(a, rAfterUpdate)
    const afterMain = statMain()
    assert.equal(afterMain.size, beforeMain.size)
    assert.equal(afterMain.mtimeMs, beforeMain.mtimeMs)
    assert.deepEqual(files(), beforeFiles)
  })

  let rAfterExternal = 0
  runStep(counter, '外部 SQLite 连接 UPDATE 后版本推进', () => {
    const ext = new DatabaseSync(dbPath)
    try {
      ext.prepare('UPDATE memes SET summary = ? WHERE title = ?').run('外部更新', '哈基米')
    } finally {
      ext.close()
    }
    rAfterExternal = mw.memeWikiRevision()
    assert.ok(rAfterExternal > rAfterUpdate)
    assert.equal(mw.findMemeWiki('哈基米').summary, '外部更新')
  })

  let rAfterCacheInvalidation = 0
  runStep(counter, 'createRelevanceCache 接 memeWikiRevision：外部更新失效缓存并重新预查', () => {
    let prefetchCalls = 0
    const cache = createRelevanceCache({
      getRevision: mw.memeWikiRevision,
      prefetchMeme: () => {
        prefetchCalls += 1
        return String(mw.findMemeWiki('哈基米')?.summary ?? '')
      },
    })
    const request = { key: 'g:1', messages: [{ seq: 9, sender: 'tester', text: '哈基米是什么梗' }] }
    const first = cache.resolve(request)
    assert.equal(prefetchCalls, 1)
    assert.equal(first.memoText, '外部更新')
    assert.strictEqual(cache.resolve(request), first)
    assert.equal(prefetchCalls, 1)
    const ext = new DatabaseSync(dbPath)
    try {
      ext.prepare('UPDATE memes SET summary = ? WHERE title = ?').run('外部更新2', '哈基米')
    } finally {
      ext.close()
    }
    const second = cache.resolve(request)
    assert.equal(prefetchCalls, 2)
    assert.notStrictEqual(second, first)
    assert.equal(second.memoText, '外部更新2')
    rAfterCacheInvalidation = mw.memeWikiRevision()
    assert.ok(rAfterCacheInvalidation > rAfterExternal)
  })

  let rAfterExternalInsert = 0
  runStep(counter, '外部 SQLite 连接 INSERT 后版本推进', () => {
    const ext = new DatabaseSync(dbPath)
    try {
      ext.prepare('INSERT INTO memes (title, summary) VALUES (?, ?)').run('外部新增', '来源')
    } finally {
      ext.close()
    }
    rAfterExternalInsert = mw.memeWikiRevision()
    assert.ok(rAfterExternalInsert > rAfterCacheInvalidation)
  })

  let rAfterSecondAdd = 0
  runStep(counter, '外部写入后本进程新增仍推进版本并同步计数', () => {
    const res = mw.addMemeWiki({ title: '第二个梗', summary: '第二个' })
    assert.equal(res.ok, true)
    rAfterSecondAdd = mw.memeWikiRevision()
    assert.ok(rAfterSecondAdd > rAfterExternalInsert)
    assert.equal(mw.findMemeWiki('第二个梗').summary, '第二个')
  })

  runStep(counter, '删除不存在的词条不推进版本', () => {
    const res = mw.removeMemeWiki('不存在的梗')
    assert.equal(res.ok, true)
    assert.equal(res.changed, 0)
    assert.equal(mw.memeWikiRevision(), rAfterSecondAdd)
  })

  let rAfterRemove = 0
  runStep(counter, '成功删除词条推进版本', () => {
    const res = mw.removeMemeWiki('第二个梗')
    assert.equal(res.ok, true)
    assert.equal(res.changed, 1)
    rAfterRemove = mw.memeWikiRevision()
    assert.ok(rAfterRemove > rAfterSecondAdd)
    assert.equal(mw.findMemeWiki('第二个梗'), null)
  })

  runStep(counter, '删除后只读查询不会误推进版本（meta.count 已同步）', () => {
    assert.equal(mw.listMemeWiki({ q: '哈基米' }).total, 1)
    assert.equal(mw.memeWikiRevision(), rAfterRemove)
  })

  runStep(counter, '外部 SQLite 连接 DELETE 后版本推进', () => {
    const ext = new DatabaseSync(dbPath)
    try {
      ext.prepare('DELETE FROM memes WHERE title = ?').run('外部新增')
    } finally {
      ext.close()
    }
    assert.ok(mw.memeWikiRevision() > rAfterRemove)
  })

  console.log(`  梗库版本检查通过：${counter.n} 项`)
}

if (isChild) {
  const dbPath = process.argv[3]
  if (!dbPath) throw new Error('缺少子进程梗库路径')
  await runMemeWikiChecks(dbPath)
} else {
  fs.mkdirSync(TMP_ROOT, { recursive: true })
  console.log('test-four-2g: 离线回归开始')
  await runCacheChecks()
  const tmpDir = fs.mkdtempSync(path.join(TMP_ROOT, DB_DIR_NAME))
  const dbPath = path.join(tmpDir, 'memes.db')
  try {
    const child = spawnSync(process.execPath, [SELF, '--meme-wiki-child', dbPath], {
      cwd: ROOT,
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, QQB_MEMEWIKI_DB: dbPath, NODE_OPTIONS: '' },
    })
    if (child.stdout) process.stdout.write(child.stdout)
    if (child.stderr) process.stderr.write(child.stderr)
    assert.equal(child.error, undefined)
    assert.equal(child.status, 0, `梗库子进程退出码 ${child.status}`)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
  console.log('test-four-2g: 全部通过')
}
