// 查梗链路守卫 —— 2026-11-14
// 背景：桥接（src/bridge.js）原来只教 search_meme_wiki，角色卡（qq-chat-v2/agent.cordis.yml）
// 教的是 qq_slang_query，两个渠道各说各的；实测 23 小时里 search_meme_wiki 调用 0 次。
// 2026-12-07：那两个名字都是幽灵（插件没装 / 内置搜索插件已删），改成桥接自己注册的
// ① qq_meme_search → ② qq_slang_query → ③ mcp__web-search-safe__web_search。
// 2026-12-22：唤醒提示词拆到 src/group-wake-prompt.js，阶梯与 roleLine/base 顺序改在那边核，
// 并实际跑一遍生成结果；bridge.js 只继续核 buildSlangStyleLineV2 的渲染。
// 本脚本守住这条顺序，并顺带验 slangLevel（串子程度）四档真的渲染出不同文案。
// 用法：npm run check:meme   （失败退出码 1）
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createGroupWakePrompt } from '../src/group-wake-prompt.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BRIDGE = path.join(ROOT, 'src', 'bridge.js')
const GROUP_PROMPT = path.join(ROOT, 'src', 'group-wake-prompt.js')
const YML = path.join(ROOT, 'dsh', 'agent-presets', 'qq-chat-v2', 'agent.cordis.yml')

const fails = []
const ok = (cond, msg) => { if (!cond) fails.push(msg) }

const bridge = fs.readFileSync(BRIDGE, 'utf8')
const promptSrc = fs.readFileSync(GROUP_PROMPT, 'utf8')
const yml = fs.existsSync(YML) ? fs.readFileSync(YML, 'utf8') : ''

// 1) 三段阶梯必须都在，且顺序是「先梗百科」（在唤醒提示词新入口里）
const step1At = promptSrc.search(/['"]① qq_meme_search/)
const step2At = promptSrc.search(/['"]② [^\n]*qq_slang_query/)
const step3At = promptSrc.search(/['"]③ [^\n]*mcp__web-search-safe__web_search/)
ok(step1At >= 0, 'group-wake-prompt.js 缺 ① qq_meme_search')
ok(step2At >= 0, 'group-wake-prompt.js 缺 ② qq_slang_query')
ok(step3At >= 0, 'group-wake-prompt.js 缺 ③ mcp__web-search-safe__web_search')
ok(step1At < step2At, 'group-wake-prompt.js ①② 顺序反了')
ok(step2At < step3At, 'group-wake-prompt.js ②③ 顺序反了')

// 2) 旧的单渠道文案不许回来
ok(!bridge.includes('先调 search_meme_wiki 查一次再开口'), 'bridge.js 还留着旧单渠道查梗文案')
ok(!promptSrc.includes('先调 search_meme_wiki 查一次再开口'), 'group-wake-prompt.js 还留着旧单渠道查梗文案')

// 3) 语气层（串子程度）必须真的挂进 roleLine
ok(bridge.includes('function buildSlangStyleLineV2()'), 'bridge.js 缺 buildSlangStyleLineV2()')
ok(bridge.includes('cfg.socialV2?.slangLevel'), 'buildSlangStyleLineV2 没读 socialV2.slangLevel')
ok(/const roleLine = slangStyleLine \+ roleCardLine/.test(promptSrc), '唤醒角色段缺少串子语气和角色卡')
ok(/const base = [^\n]+\+ roleLine [^\n]+\+ groupReplyLine;/.test(promptSrc), '群聊回复对象提醒应靠近唤醒提示末尾')
ok(promptSrc.includes("const slangStyleLine = scopeOwner ? '' : buildSlangStyleLineV2();"), 'buildWakePromptV2 没按回复对象调用 buildSlangStyleLineV2')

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

// 6) 实际跑一遍 group-wake-prompt 生成群唤醒提示词，确认阶梯/语气/角色卡/末尾提醒真的落到成品里
function makeGroupWake(options = {}) {
  const cfg = {
    ownerQQ: '10001',
    socialV2: { slangLevel: options.slangLevel ?? 80, sticker: { enabled: false }, role: { scopeInGroup: false } },
  }
  const slangFn = fnSrc ? new Function('cfg', fnSrc + '\nreturn buildSlangStyleLineV2;')(cfg) : null
  let slangCalls = 0
  const state = {
    agentToken: 'test-token', unread: [], recentMessages: [], lastAiReplyAt: null,
    wakeConfig: { mode: 'active', infinite: true, triggers: { atMention: true } },
  }
  const deps = {
    usesCompactGroupWakeV2: () => false,
    wakeReasonSeq: () => null,
    cfg,
    scopeOwnerFor: () => options.scopeOwner === true,
    readRoleState: () => ({ role: '测试主人角色' }),
    GUEST_ROLE_NAME: '小鲸鱼',
    groupReplyStyleV2: () => options.groupReply ?? '【群聊回复对象提醒·mock】',
    isDirectedWakeReason: () => true,
    roleSwitchNotice: () => '',
    slotKeyForScope: (key) => key,
    roleForWake: () => ({ text: options.roleText ?? '角色卡正文：测试用群友人格。', full: true }),
    thisRoundWantsReviewV2: () => false,
    log: () => {},
    buildSlangStyleLineV2: () => { slangCalls++; return slangFn ? slangFn() : '' },
    selfIdentityTextV2: () => '【身份】测试身份\n\n',
    drawBriefForWake: () => null,
    officialLookHintV2: () => '',
    IMAGE_HOOK_LINE_V2: '',
    getSocialV2State: () => state,
    slotTokenOf: () => 'test-token',
    formatMemoryV2: () => '',
    formatParticipationV2: () => '',
    memeWikiCountLabel: () => '共 1 条',
    stickerPromptHint: () => '',
    buildStickerStrategyHint: () => '',
    buildStickerContext: () => '',
    voiceCfg: () => ({ enabled: false }),
    v2ToolEnabled: (name) => name === 'waitMessages',
    thisRoundWantsVoiceV2: () => false,
    VOICE_HOOK_LINE_V2: '',
    preSleepObservationMs: () => 180000,
    replyTimingV2: () => ({ quietMs: 120000, remainingQuietMs: 60000 }),
    describeAge: () => '',
    sanitizeUntrustedText: (s) => String(s),
    looksLikeUnfinished: () => false,
    formatInitialPromptV2: () => '',
    buildTimeSenseLine: () => '',
    formatEmotionV2: () => '',
    findV2MessageBySeq: () => null,
    memberAliasHintV2: () => '',
    biliIntroListText: () => '',
    clearBiliIntros: () => {},
    takePendingMediaHandoffs: () => '',
    unreadMessagesV2: () => [],
    memePrefetchText: () => '',
    process,
  }
  const { buildWakePromptV2 } = createGroupWakePrompt(deps)
  const key = options.key ?? 'group:424242'
  const reason = options.reason ?? 'atMention'
  return { text: buildWakePromptV2(key, reason, options.scopeOwner === true), slangCalls }
}

try {
  const groupWake = makeGroupWake()
  const g1 = groupWake.text.indexOf('① qq_meme_search')
  const g2 = groupWake.text.search(/②[^\n]*qq_slang_query/)
  const g3 = groupWake.text.search(/③[^\n]*mcp__web-search-safe__web_search/)
  ok(g1 >= 0 && g2 > g1 && g3 > g2, '实际生成的群唤醒提示词查梗阶梯缺失或顺序不对')
  ok(groupWake.text.includes('【说话声口·串子程度 80/100 · 常规档】'), '实际生成的群唤醒提示词缺串子语气档')
  ok(groupWake.text.includes('角色卡正文：测试用群友人格。'), '实际生成的群唤醒提示词缺角色卡')
  ok(groupWake.text.indexOf('【说话声口') < groupWake.text.indexOf('【角色卡'), '实际生成时串子语气没有排在角色卡前')
  ok(groupWake.text.includes('【群聊回复对象提醒·mock】【唤醒】group:424242'), '群聊回复对象提醒没有落在唤醒提示末尾')
  ok(groupWake.slangCalls === 1, '实际生成时没有按回复对象调用 buildSlangStyleLineV2')
  ok(groupWake.text.includes('【收尾·先等一轮】') && groupWake.text.includes('needWait=true'), '实际生成的群唤醒提示词缺睡前先等一轮文案')
  const ownerWake = makeGroupWake({ scopeOwner: true })
  ok(ownerWake.slangCalls === 0 && !ownerWake.text.includes('【说话声口'), 'owner 槽不应再调用串子语气')
} catch (error) {
  fails.push('实际生成 group-wake-prompt 失败：' + ((error && error.message) || error))
}

if (fails.length) {
  console.error('[check:meme] 失败 ' + fails.length + ' 项：')
  for (const f of fails) console.error('  - ' + f)
  process.exit(1)
}
console.log('[check:meme] OK —— 查梗三段顺序 + 串子程度四档渲染都在')
