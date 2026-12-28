#!/usr/bin/env node
// 4G 离线行为回归：查梗阶梯新入口（src/group-wake-prompt.js）+ 睡前先等一轮文案/闸门。
// 只依赖 node 内置库、工作区冻结文件与模拟 deps；不读真实配置/状态、不联网、不发消息。
// 用法：node scripts/test-four-4g.mjs   退出码 0=通过，1=失败
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createGroupWakePrompt } from '../src/group-wake-prompt.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BRIDGE = path.join(ROOT, 'src', 'bridge.js')
const bridgeSrc = fs.readFileSync(BRIDGE, 'utf8')

const fails = []
const ok = (cond, msg) => { if (!cond) fails.push(msg) }

function extractFn(src, name) {
  const m = new RegExp('function ' + name + '\\([^)]*\\)\\s*\\{').exec(src)
  if (!m) return ''
  const start = m.index
  let d = 0
  for (let p = src.indexOf('{', start); p < src.length; p++) {
    if (src[p] === '{') d++
    else if (src[p] === '}') { d--; if (d === 0) return src.slice(start, p + 1) }
  }
  return ''
}

function makeSlangBuilder(level) {
  const fnSrc = extractFn(bridgeSrc, 'buildSlangStyleLineV2')
  if (!fnSrc) throw new Error('抠不出 buildSlangStyleLineV2 源码')
  return new Function('cfg', fnSrc + '\nreturn buildSlangStyleLineV2;')({ socialV2: { slangLevel: level } })
}

function renderWake(options = {}) {
  const cfg = {
    ownerQQ: '10001',
    socialV2: { slangLevel: options.slangLevel ?? 80, sticker: { enabled: false }, role: { scopeInGroup: false } },
  }
  const slangFn = makeSlangBuilder(options.slangLevel ?? 80)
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
    groupReplyStyleV2: () => '【群聊回复对象提醒·mock】',
    isDirectedWakeReason: () => true,
    roleSwitchNotice: () => '',
    slotKeyForScope: (key) => key,
    roleForWake: () => ({ text: '角色卡正文：测试用群友人格。', full: true }),
    thisRoundWantsReviewV2: () => false,
    log: () => {},
    buildSlangStyleLineV2: () => { slangCalls++; return slangFn() },
    selfIdentityTextV2: () => '【身份】测试身份\n\n',
    drawBriefForWake: () => null,
    officialLookHintV2: () => '',
    IMAGE_HOOK_LINE_V2: '',
    getSocialV2State: () => state,
    slotTokenOf: () => 'test-token',
    formatMemoryV2: () => '',
    formatParticipationV2: () => '',
    memeWikiCountLabel: options.failMemeCount ? () => { throw new Error('mock memeWikiCountLabel fail') } : () => '共 1 条',
    stickerPromptHint: () => '',
    buildStickerStrategyHint: () => '',
    buildStickerContext: () => '',
    voiceCfg: () => ({ enabled: false }),
    v2ToolEnabled: (name) => name === 'waitMessages' && options.waitEnabled !== false,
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
    biliIntroListText: options.failIntro ? () => { throw new Error('mock biliIntroListText fail') } : () => '',
    clearBiliIntros: () => {},
    takePendingMediaHandoffs: () => '',
    unreadMessagesV2: () => [],
    memePrefetchText: () => '',
    process,
  }
  const { buildWakePromptV2, buildWakePromptSafeV2 } = createGroupWakePrompt(deps)
  const key = options.key ?? 'group:424242'
  const reason = options.reason ?? 'atMention'
  let text = ''
  try {
    text = buildWakePromptV2(key, reason, options.scopeOwner === true)
  } catch (error) {
    if (!options.failMemeCount) throw error
  }
  return {
    text,
    slangCalls,
    buildSafe: (k = key, r = reason, owner = options.scopeOwner === true) => buildWakePromptSafeV2(k, r, owner),
  }
}

try {
  // 1) 实际生成群唤醒提示词：查梗三段阶梯在而且顺序对
  const guest = renderWake({ slangLevel: 80 })
  const g1 = guest.text.indexOf('① qq_meme_search')
  const g2 = guest.text.search(/②[^\n]*qq_slang_query/)
  const g3 = guest.text.search(/③[^\n]*mcp__web-search-safe__web_search/)
  ok(g1 >= 0 && g2 > g1 && g3 > g2, '实际生成的群唤醒提示词查梗阶梯缺失或顺序不对')
  ok(!guest.text.includes('先调 search_meme_wiki 查一次再开口'), '实际生成的群唤醒提示词还出现旧单渠道文案')
  ok(guest.slangCalls === 1, '群友槽生成时应调用 buildSlangStyleLineV2 一次，实际 ' + guest.slangCalls)
  ok(guest.text.includes('角色卡正文：测试用群友人格。'), '实际生成的群唤醒提示词没带角色卡')
  ok(guest.text.indexOf('【说话声口') >= 0 && guest.text.indexOf('【说话声口') < guest.text.indexOf('【角色卡'), '串子语气没排在角色卡前')
  ok(guest.text.includes('【群聊回复对象提醒·mock】【唤醒】group:424242'), '群聊回复对象提醒没靠近唤醒提示末尾')
  ok(guest.text.indexOf('【收尾·先等一轮】') < guest.text.indexOf('【群聊回复对象提醒·mock】'), '先等一轮段应排在回复对象提醒之前')

  // 2) 串子程度四档真的改变生成成品
  const tiers = [[0, '正经'], [30, '偶尔'], [60, '常规'], [100, '放开串']]
  const texts = []
  for (const [lv, want] of tiers) {
    const w = renderWake({ slangLevel: lv })
    texts.push(w.text)
    ok(w.text.includes('【说话声口·串子程度 ' + lv + '/100 · ' + want + '档】'), 'slangLevel=' + lv + ' 没渲染出「' + want + '」档')
  }
  ok(new Set(texts).size === 4, '四档生成结果不互不相同')
  ok(texts[3].includes('梗合适才用') && !texts[3].includes('至少带一处梗'), '放开串档不应强制每轮带梗')

  // 3) 按回复对象决定是否调用串子语气
  const ownerGroup = renderWake({ scopeOwner: true, slangLevel: 80 })
  ok(ownerGroup.slangCalls === 0 && !ownerGroup.text.includes('【说话声口'), 'owner 群槽不该调用串子语气')
  const ownerPrivate = renderWake({ key: 'private:10001', slangLevel: 80 })
  ok(ownerPrivate.slangCalls === 0 && !ownerPrivate.text.includes('【说话声口'), '私聊 owner 槽不该调用串子语气')
  ok(ownerPrivate.text.includes('测试主人角色'), '私聊 owner 槽应使用 current-role 角色')

  // 4) 睡前先等一轮文案来自新入口
  ok(guest.text.includes('【收尾·先等一轮】'), '群唤醒提示词缺「先等一轮」收尾段')
  ok(guest.text.includes('qq_wait_for_messages(purpose="messages", timeoutMs=180000)'), '沉睡前观察未给出 purpose="messages" 的等待调用')
  ok(guest.text.includes('needWait=true'), '唤醒提示词未说明 needWait=true')
  ok(guest.text.includes('桥接不会替你等'), '唤醒提示词未说明桥接不会代等')
  ok(guest.text.includes('qq_set_wake_config'), '唤醒提示词缺收尾动作 qq_set_wake_config')
  const noWait = renderWake({ waitEnabled: false })
  ok(!noWait.text.includes('【收尾·先等一轮】'), 'waitMessages 工具关闭时不应注入先等一轮段')

  // 5) 旧自动收尾队列保持停用（抽函数真跑）
  const queueSrc = extractFn(bridgeSrc, 'queueAutoCloseV2')
  ok(!!queueSrc, '抠不出 queueAutoCloseV2 源码')
  if (queueSrc) {
    const st = { autoClosePending: { key: 'group:1' } }
    const ret = new Function('st', queueSrc + '\nreturn queueAutoCloseV2(st);')(st)
    ok(ret && ret.waitMs === 0 && ret.remaining === 0, 'queueAutoCloseV2 应保持停用返回值')
    ok(!('autoClosePending' in st), 'queueAutoCloseV2 应清掉 autoClosePending（新消息撤销自动收尾排队）')
  }
  const maybeSrc = extractFn(bridgeSrc, 'maybeAutoCloseV2')
  ok(!!maybeSrc, '抠不出 maybeAutoCloseV2 源码')
  if (maybeSrc) {
    ok(new Function(maybeSrc + '\nreturn maybeAutoCloseV2();')() === false, 'maybeAutoCloseV2 兜底应保持 false')
  }

  // 6) 构建异常时安全兜底仍给最小提示（走新入口的 buildWakePromptSafeV2）
  const broken = renderWake({ failMemeCount: true, failIntro: true })
  const safeText = broken.buildSafe('group:424242', 'atMention', false)
  ok(typeof safeText === 'string' && safeText.includes('【唤醒】group:424242'), 'buildWakePromptSafeV2 兜底未返回可投递提示')
  ok(safeText.includes('提示词构建失败'), 'buildWakePromptSafeV2 未标明构建失败')
} catch (error) {
  fails.push('行为测试异常：' + ((error && error.message) || error))
}

function runScript(scriptPath, cwd = ROOT) {
  return spawnSync(process.execPath, [scriptPath, '--offline'], { cwd, encoding: 'utf8', windowsHide: true, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } })
}

// 7) 两个守卫脚本在当前离线工作区都通过
const memeCheck = runScript(path.join(ROOT, 'scripts', 'check-meme-order.mjs'))
ok(memeCheck.status === 0, 'check-meme-order 应通过，实际退出码 ' + memeCheck.status + '：' + String(memeCheck.stderr || memeCheck.stdout || '').trim())
ok(String(memeCheck.stdout || '').includes('[check:meme] OK'), 'check-meme-order 未输出 OK')
const presleepCheck = runScript(path.join(ROOT, 'scripts', 'check-presleep-copy.mjs'))
ok(presleepCheck.status === 0, 'check-presleep-copy 应通过，实际退出码 ' + presleepCheck.status + '：' + String(presleepCheck.stdout || presleepCheck.stderr || '').trim())
ok(String(presleepCheck.stdout || '').includes('收尾先等一轮：文案与接线一致'), 'check-presleep-copy 未输出一致结论')

// 8) 临时夹具反向回归：改坏新入口时两个守卫必须真的失败（临时文件只落 .dispatch-tmp 并清理）
const tmpBase = path.join(ROOT, '.dispatch-tmp')
fs.mkdirSync(tmpBase, { recursive: true })
let fixture = ''
try {
  fixture = fs.mkdtempSync(path.join(tmpBase, 'four-4g-'))
  const COPY = [
    'scripts/check-meme-order.mjs',
    'scripts/check-presleep-copy.mjs',
    'scripts/test-four-4g.mjs',
    'src/bridge.js',
    'src/bridge-config.js',
    'src/group-wake-prompt.js',
    'src/chat-relevance.js',
    'src/chat-questions.js',
    'src/chat-threads.js',
    'src/chat-core.js',
    'src/history-batch-index.js',
    'src/chat-expression.js',
    'src/chat-empathy.js',
    'src/sticker-lib.js',
    'src/slang-learner.js',
    'src/md-to-plain.js',
    'src/mcp-snowluma-safe.js',
    'dsh/agent-presets/qq-chat-v2/agent.cordis.yml',
    'dsh/agent-presets/qq-chat-v2-owner/agent.cordis.yml',
    'plugins/qq-agent-presets/presets/qq-chat-v2.patch.yml',
  ]
  for (const rel of COPY) {
    const src = path.join(ROOT, rel)
    const dst = path.join(fixture, rel)
    fs.mkdirSync(path.dirname(dst), { recursive: true })
    fs.copyFileSync(src, dst)
  }
  const fxMeme = runScript(path.join(fixture, 'scripts', 'check-meme-order.mjs'), fixture)
  ok(fxMeme.status === 0, '临时夹具上的 check-meme-order 应通过：' + String(fxMeme.stderr || fxMeme.stdout || '').trim())
  const fxPrompt = path.join(fixture, 'src', 'group-wake-prompt.js')
  const original = fs.readFileSync(fxPrompt, 'utf8')
  fs.writeFileSync(fxPrompt, original.replace('② ① 没有或意思对不上，再 qq_slang_query', '② ① 没有或意思对不上，再 qq_slang_nope'))
  const fxMemeBad = runScript(path.join(fixture, 'scripts', 'check-meme-order.mjs'), fixture)
  ok(fxMemeBad.status === 1, '删掉新入口阶梯的临时夹具应被 check-meme-order 挡下，实际退出码 ' + fxMemeBad.status)
  const badOut = String(fxMemeBad.stderr || '') + String(fxMemeBad.stdout || '')
  ok(badOut.includes('group-wake-prompt.js') || badOut.includes('查梗阶梯'), 'check-meme-order 失败信息未指到新入口')
  fs.writeFileSync(fxPrompt, original + '\n// 桥接自动收尾\n')
  const fxPresleepBad = runScript(path.join(fixture, 'scripts', 'check-presleep-copy.mjs'), fixture)
  ok(fxPresleepBad.status === 1, '新入口混入旧收尾话术的临时夹具应被 check-presleep-copy 挡下，实际退出码 ' + fxPresleepBad.status)
  const badPresleep = String(fxPresleepBad.stdout || '') + String(fxPresleepBad.stderr || '')
  ok(badPresleep.includes('group-wake-prompt.js') && badPresleep.includes('桥接自动收尾'), 'check-presleep-copy 失败信息未指到新入口/旧话术')
} catch (error) {
  fails.push('临时夹具回归异常：' + ((error && error.message) || error))
} finally {
  if (fixture) fs.rmSync(fixture, { recursive: true, force: true })
}

if (fails.length) {
  console.error('[test-four-4g] 失败 ' + fails.length + ' 项：')
  for (const f of fails) console.error('  - ' + f)
  process.exit(1)
}
console.log('[test-four-4g] OK —— 查梗新入口实际生成 + 睡前先等一轮行为回归通过')
