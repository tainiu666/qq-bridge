// scripts/test-meme-prefetch.mjs
// 离线回归：梗词预查统一问法识别/提取，不触碰真实配置/状态/网络。
import fs from 'node:fs'
fs.mkdirSync('.tmp', {recursive: true})
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(path.resolve('.tmp'), 'meme-prefetch-'))
const dbFile = path.join(tmp, 'memes.db')
fs.writeFileSync(dbFile, '')
process.env.QQB_MEMEWIKI_DB = dbFile

const { ensureMemeWikiDb, addMemeWiki, memePrefetchText, closeRevisionDb } = await import('../src/meme-wiki.js')

let passed = 0
let failed = 0
function check(name, actual, expected) {
  const ok = typeof expected === 'function' ? expected(actual) : actual === expected
  if (ok) { passed += 1; console.log('  ok  ' + name) }
  else { failed += 1; console.error('  FAIL ' + name + '\n       得到: ' + JSON.stringify(actual)) }
}

try {
  const ensured = ensureMemeWikiDb()
  if (!ensured || ensured.ok === false) throw new Error('建库失败：' + (ensured && ensured.error))
  const seed = [
    { title: '哈基米', summary: '哈基米之歌', origin: '某短视频' },
    { title: '马保国', summary: '马保国梗', aliases: '马头、 马指导, 马保国' },
    { title: '细思极恐', summary: '细思极恐' },
    { title: '什么鬼', summary: '口头吐槽' },
    { title: '是谁啊', summary: '完整词条' },
    { title: '这个杀手不太冷', summary: '完整片名' },
    { title: '杀手不太冷', summary: '易被误剥成的短词' },
    { title: '某个梗', summary: '别名测试', aliases: '别名甲，别名乙、别名丙' },
  ]
  for (const row of seed) {
    const r = addMemeWiki({ ...row, overwrite: true })
    if (!r.ok) throw new Error('写入失败 ' + row.title + ': ' + r.error)
  }
  const hit = (name) => (s) => typeof s === 'string' && s.includes('词库已有「' + name + '」')

  check('什么梗问法', memePrefetchText('哈基米是什么梗'), hit('哈基米'))
  check('什么鬼问法', memePrefetchText('哈基米什么鬼'), hit('哈基米'))
  check('是谁问法', memePrefetchText('细思极恐是谁'), hit('细思极恐'))
  check('是谁啊问法', memePrefetchText('哈基米是谁啊'), hit('哈基米'))
  check('谁啊问法', memePrefetchText('哈基米谁啊'), hit('哈基米'))
  check('什么鬼本身是完整词条', memePrefetchText('什么鬼'), hit('什么鬼'))
  check('是谁啊本身是完整词条', memePrefetchText('是谁啊'), hit('是谁啊'))
  check('先试完整词条再剥前缀', memePrefetchText('这个杀手不太冷是什么梗'), hit('这个杀手不太冷'))
  check('不因去前缀命中短词', memePrefetchText('这个杀手不太冷是什么梗'), (s) => !s.includes('「杀手不太冷」'))
  check('顿号/空格/逗号混排别名', memePrefetchText('马头是什么梗'), hit('马保国'))
  check('全角逗号顿号别名', memePrefetchText('别名丙是什么梗'), hit('某个梗'))
  check('非问句短词精确预查', memePrefetchText('哈基米'), hit('哈基米'))
  check('长闲聊不预查', memePrefetchText('今天天气真不错我们去吃火锅吧大家一起来'), '')
  check('空输入', memePrefetchText('   '), '')
} finally {
  closeRevisionDb()
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
  console.log('\n[test-meme-prefetch] 通过 ' + passed + '，失败 ' + failed)
  process.exitCode = failed ? 1 : 0
}
