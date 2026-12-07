// 通用网络用语补库 —— 2026-12-04
// 背景：内置 6668 条是 B 站/贴吧向的梗表，yyds / zqsg / xswl 这类通用缩写压根不在库里，
// 别名补得再全也查不到——缺的是条目本身，不是叫法。
// 本脚本内置一批人工核对过的常用词条，只补缺、绝不覆盖已有条目（含人工手写的）。
// 用法：node scripts/meme-seed-common.mjs          只统计（默认 dry-run）
//       node scripts/meme-seed-common.mjs --apply  真写库（先自动备份）
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const DB = process.env.QQB_MEMEWIKI_DB || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'state', 'memewiki', 'memes.db')
const APPLY = process.argv.slice(2).includes('--apply')
const 标签 = '网络用语、通用缩写、日常'

// 格式：标题|别名(英文逗号)|含义|怎么用
const 原始 = "yyds|永远的神,yongyuandeshen|拼音首字母缩写，「永远的神」，表达极度认可或崇拜。|夸人、夸作品、夸操作时用，如「这波操作 yyds」。\nzqsg|真情实感,zhenqingshigan|「真情实感」的拼音首字母，指投入了真感情、不敷衍。|形容追剧追星很投入，也用于反讽「这话没 zqsg」。\nxswl|笑死我了,xiaosiwole|「笑死我了」的拼音首字母，表示被逗到极致。|看到好笑内容直接回 xswl，比「哈哈哈」更夸张。\nawsl|啊我死了,awoxile|「啊我死了」的拼音首字母，表示被可爱到或激动到受不了。|看到萌宠、可爱角色、喜欢的人时用。\nnsdd|你说得对,nishuodidui|「你说得对」的拼音首字母，表示认同对方。|同意对方观点时用，也可用来敷衍式附和。\nbdjw|不懂就问,budongjiuwen|「不懂就问」的拼音首字母，提问前的礼貌起手式。|群里问不熟悉的词时先说一句 bdjw。\nu1s1|有一说一,youyishuoyi|「有一说一」的数字谐音缩写，表示客观陈述。|讲中立评价前起手，如「u1s1，这操作确实菜」。\ndddd|懂的都懂,dongdedoudong|「懂的都懂」的拼音首字母，暗示这事不用明说。|说到大家都心知肚明的事时收尾用。\nyygq|阴阳怪气,yinyangguaiqi|「阴阳怪气」的拼音首字母，指说话带刺、表面夸实则讽。|形容或自嘲说话方式时用。\nxdm|兄弟们,xiongdimen|「兄弟们」的拼音首字母，对同好群体的称呼。|群里开讲前的称呼，如「xdm 听我说」。\ngkd|搞快点,gaokuadian|「搞快点」的拼音首字母，催更、催动。|等更新、等回复时催一句。\nsrds|虽然但是,suirandanshi|「虽然但是」的拼音首字母，表达转折。|先承认对方一点再反驳时用。\npyq|朋友圈,pengyouquan|「朋友圈」的拼音首字母。|聊微信动态时用，如「这条 pyq 笑死」。\nnbcs|nobody cares,没人在意|英文 nobody cares 的缩写，意思是「没人在意」。|对无人关心的消息甩一句，带轻嘲。\n栓Q|拴Q,thank you,shuanQ|英文 thank you 的中文谐音，带无奈、无语的自嘲。|遇到无语或感激但憋屈的事时用。\n摆烂|bailan|明知做不好，干脆不再努力，任其烂下去。|形容放弃挣扎的状态，或自嘲。\n内卷|neijuan|同行之间无意义的过度竞争，投入越来越大、收益不变。|形容无谓加班、层层加码的竞争。\nemo|emo了,yiyu|情绪低落、突然伤感的状态，源自情绪硬核音乐。|说自己丧、心情差时用，如「今天有点 emo」。\n破防|pofang|心理防线被击穿，被戳到痛处而情绪失控。|被一句话说到心里、或被破掉体面时用。\n社死|社会性死亡|当众出丑到社会形象崩塌。|形容尴尬到极点的场面。\n下头|xiatou|因为对方某些行为瞬间失去好感，兴致被打断。|形容行为让人反感、扫兴。\n上头|shangtou|一时冲动被情绪带着走，也指对某事沉迷。|形容冲动消费、追剧入迷。\n爹味|diewei|好为人师、居高临下说教的气质。|形容爱讲道理、摆长辈架子的人。\n拉胯|lakua|表现糟糕、掉链子。|形容发挥差、质量差。\n天花板|tianhuaban|某个领域里的最高水平、上限。|夸人夸物到顶时用，如「演技天花板」。\n出圈|chuquan|从小圈子火到大众视野。|形容作品、梗被更多人知道。\n打工人|dagongren|上班族的自嘲称呼，强调打工挣钱的身份。|自嘲上班辛苦时用。\n干饭|ganfan|吃饭，语气豪迈。|「干饭了」表示去吃饭。\n摸鱼|moyu|上班或上课时偷懒。|形容划水、偷懒。\n牛马|niuma|自嘲像牛马一样被使唤干活的人。|吐槽加班、被压榨时用。\n躺平|tangping|放弃内卷、低欲望地生活。|形容不再拼命竞争的状态。\n蚌埠住了|绷不住了,bengbuzhule|「绷不住了」的谐音，指忍不住笑或哭。|快笑出来或快哭出来时用。\n芭比Q|芭比Q了,barbecue|英文 barbecue 的谐音，意思是「完了、完蛋了」。|事情搞砸时用。\n尊嘟假嘟|真的假的,zhenjiade|「真的假的」的卖萌谐音说法。|表示惊讶，或撒娇式追问。\n绝绝子|juejuezi|「绝了」的夸张说法，可褒可贬。|夸到极致或吐槽到极致都能用。\n无语子|wuyuzi|「无语」的卖萌变体。|无语但又想软一点说时用。\n针不戳|真不错,zhenbucuo|「真不错」的谐音卖萌说法。|认可、夸奖时用。\n好家伙|haojiahuo|感叹词，表示惊讶或无语。|看到离谱的事时脱口而出。\n麻了|male|麻木了、无语到没反应。|形容反复受挫之后的疲惫。\n抽象|chouxiang|形容言行离谱、难以理解，源自直播圈的「抽象话」。|看到离谱操作时用。\n药丸|要完,yaowan|「要完」的谐音，表示要完蛋了。|事情不妙时用。\n老六|laoliu|游戏里躲起来阴人的玩家。|形容不正面刚、偷袭的人。\n急了|jile|形容对方情绪失控、被戳中后跳脚。|对线时一句「急了」就够了。\n乐子人|leziren|只看热闹、不站队的人。|形容纯图一乐的态度。\n串子|反串,chuanzi|故意说反话挑事、带节奏的人。|形容喜欢抬杠引战的人。"

const 词条 = 原始.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => {
  const [t, a, s, u] = line.split('|')
  return { t: t.trim(), a: (a || '').trim(), s: (s || '').trim(), u: (u || '').trim() }
})

if (!fs.existsSync(DB)) { console.error('[seed] 找不到词库：' + DB); process.exit(1) }
const db = new DatabaseSync(DB)
try { db.exec('PRAGMA busy_timeout = 5000') } catch (e) {}
try { db.exec('PRAGMA journal_mode = WAL') } catch (e) {}

const 已有集 = new Set(db.prepare('SELECT title FROM memes').all().map((r) => String(r.title)))
const 待加 = 词条.filter((e) => e.t && !已有集.has(e.t))
const 跳过 = 词条.length - 待加.length

console.log('[seed] 内置 ' + 词条.length + ' 条，库里已有 ' + 跳过 + ' 条，本次可补 ' + 待加.length + ' 条')
for (const e of 待加.slice(0, 10)) console.log('  ' + e.t + '  →  ' + e.a + '  ｜' + e.s.slice(0, 26))

if (!APPLY) { console.log('[seed] dry-run，未写库。确认后加 --apply。'); process.exit(0) }

const d = new Date()
const pad = (n) => String(n).padStart(2, '0')
const bak = DB + '.bak-' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' + pad(d.getHours()) + pad(d.getMinutes())
fs.copyFileSync(DB, bak)
console.log('[seed] 已备份 → ' + bak)

const ins = db.prepare('INSERT INTO memes (title, slug, tags, usage, origin, other, summary, aliases) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
let 写 = 0
db.exec('BEGIN')
try {
  for (const e of 待加) {
    const r = ins.run(e.t, e.t, 标签, e.u, '', '', e.s, e.a)
    写 += Number(r.changes) || 0
  }
  db.exec('COMMIT')
} catch (err) {
  try { db.exec('ROLLBACK') } catch (e2) {}
  console.error('[seed] 写入失败，已回滚：' + (err && err.message))
  process.exit(1)
}
try {
  const n = db.prepare('SELECT COUNT(*) AS n FROM memes').get().n
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('count', ?)").run(String(n))
} catch (e) {}
const 总 = db.prepare('SELECT COUNT(*) AS n FROM memes').get().n
db.close()
console.log('[seed] 已写入 ' + 写 + ' 条；词库现在共 ' + 总 + ' 条')
