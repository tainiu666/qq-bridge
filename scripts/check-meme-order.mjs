// 查梗链路守卫 —— 2026-11-14
// 背景：桥接（src/bridge.js）原来只教 search_meme_wiki，角色卡（qq-chat-v2/agent.cordis.yml）
// 教的是 qq_slang_query，两个渠道各说各的；实测 23 小时里 search_meme_wiki 调用 0 次。
// 2026-12-07：那两个名字都是幽灵（插件没装 / 内置搜索插件已删），改成桥接自己注册的
// ① qq_meme_search → ② qq_slang_query → ③ mcp__web-search-safe__web_search。
// 本脚本守住这条顺序，并顺带验 slangLevel（串子程度）四档真的渲染出不同文案。
// 用法：npm run check:meme   （失败退出码 1）
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BRIDGE = path.join(ROOT, 'src', 'bridge.js')
const YML = path.join(ROOT, 'dsh', 'agent-presets', 'qq-chat-v2', 'agent.cordis.yml')

const fails = []
const ok = (cond, msg) => { if (!cond) fails.push(msg) }

const bridge = fs.readFileSync(BRIDGE, 'utf8')
const yml = fs.existsSync(YML) ? fs.readFileSync(YML, 'utf8') : ''

// 1) 三段阶梯必须都在，且顺序是「先梗百科」
ok(bridge.includes('① qq_meme_search'), 'bridge.js 缺 ① qq_meme_search')
ok(bridge.includes('② qq_slang_query'), 'bridge.js 缺 ② qq_slang_query')
ok(bridge.includes('③ mcp__web-search-safe__web_search'), 'bridge.js 缺 ③ mcp__web-search-safe__web_search')
ok(bridge.indexOf('① qq_meme_search') < bridge.indexOf('② qq_slang_query'), 'bridge.js ①② 顺序反了')
ok(bridge.indexOf('② qq_slang_query') < bridge.indexOf('③ mcp__web-search-safe__web_search'), 'bridge.js ②③ 顺序反了')

// 2) 旧的单渠道文案不许回来
ok(!bridge.includes('先调 search_meme_wiki 查一次再开口'), 'bridge.js 还留着旧单渠道查梗文案')

// 3) 语气层（串子程度）必须真的挂进 roleLine
ok(bridge.includes('function buildSlangStyleLineV2()'), 'bridge.js 缺 buildSlangStyleLineV2()')
ok(bridge.includes('cfg.socialV2?.slangLevel'), 'buildSlangStyleLineV2 没读 socialV2.slangLevel')
ok(/const roleLine = slangStyleLine \+ roleCardLine/.test(bridge), '唤醒角色段缺少串子语气和角色卡')
ok(/const base = [^\n]+\+ roleLine [^\n]+\+ groupReplyLine;/.test(bridge), '群聊回复对象提醒应靠近唤醒提示末尾')
ok(bridge.includes("const slangStyleLine = scopeOwner ? '' : buildSlangStyleLineV2();"), 'buildWakePromptV2 没按回复对象调用 buildSlangStyleLineV2')

// 4) 角色卡同一顺序
ok(yml.includes('① qq_meme_search'), 'agent.cordis.yml 缺 ① qq_meme_search')
ok(yml.includes('② qq_slang_query'), 'agent.cordis.yml 缺 ② qq_slang_query')
ok(yml.includes('③ mcp__web-search-safe__web_search'), 'agent.cordis.yml 缺 ③ 上网')
ok(!yml.includes('不确定且经常出现的词/梗先 qq_slang_query'), 'agent.cordis.yml 还留着旧单渠道文案')

// 5) 四档真的渲染成不同文案（抠出函数源码用假 cfg 跑）
function extractFn(src, name) {
  const head = 'function ' + name + '() {'
  const i = src.indexOf(head)
  if (i < 0) return ''
  let d = 0
  for (let p = i + head.length - 1; p < src.length; p++) {
    if (src[p] === '{') d++
    else if (src[p] === '}') { d--; if (d === 0) return src.slice(i, p + 1) }
  }
  return ''
}
const fnSrc = extractFn(bridge, 'buildSlangStyleLineV2')
if (!fnSrc) {
  fails.push('抠不出 buildSlangStyleLineV2 源码，四档渲染无法验证')
} else {
  const render = (v) => new Function('cfg', fnSrc + '\nreturn buildSlangStyleLineV2();')({ socialV2: { slangLevel: v } })
  const tiers = [[0, '正经'], [30, '偶尔'], [60, '常规'], [100, '放开串']]
  const texts = []
  for (const [v, want] of tiers) {
    const text = render(v)
    texts.push(text)
    ok(text.includes(want), 'slangLevel=' + v + ' 没渲染出「' + want + '」档')
    ok(text.includes(String(v) + '/100'), 'slangLevel=' + v + ' 的档位数字没进提示词')
  }
  ok(texts[3].includes('梗合适才用') && !texts[3].includes('至少带一处梗'), '放开串档应按场景用梗');
  ok(new Set(texts).size === 4, '四档渲染结果不互不相同，档位等于没生效')
}

if (fails.length) {
  console.error('[check:meme] 失败 ' + fails.length + ' 项：')
  for (const f of fails) console.error('  - ' + f)
  process.exit(1)
}
console.log('[check:meme] OK —— 查梗三段顺序 + 串子程度四档渲染都在')
