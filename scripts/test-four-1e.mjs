// 离线回归（four-1e）：唤醒收尾提示、漏收尾提醒、构建失败兜底。
// 只 import 交付源码与冻结依赖，所有外部能力用内存 mock，不读真实配置/状态、不联网、不发消息。
import assert from 'node:assert/strict';
import { createGroupWakePrompt } from '../src/group-wake-prompt.js';

function makeHarness(overrides = {}) {
  const state = { waitEnabled: true, failBuild: false, failFallback: false, logs: [], clearedIntros: [], handoffs: [] };
  const wakeState = {
    agentToken: 'tok-fixture',
    lastWakeReason: 'timeout',
    recentMessages: [],
    unread: [],
    wakeConfig: {},
    lastAiReplyAt: 0
  };
  const deps = {
    usesCompactGroupWakeV2: () => false,
    wakeReasonSeq: (reason) => { const m = /@seq(\d+)$/.exec(String(reason ?? '')); return m ? Number(m[1]) : 0; },
    cfg: { ownerQQ: '10001', socialV2: { role: { scopeInGroup: false }, sticker: { enabled: false } } },
    scopeOwnerFor: () => false,
    readRoleState: () => {
      if (state.failFallback) throw new Error('fallback-role-boom');
      return { role: '测试角色' };
    },
    GUEST_ROLE_NAME: '小鲸鱼',
    groupReplyStyleV2: () => '',
    isDirectedWakeReason: () => false,
    roleSwitchNotice: () => '',
    slotKeyForScope: (key) => key,
    roleForWake: () => ({ text: '角色卡正文', full: true }),
    thisRoundWantsReviewV2: () => false,
    log: (line) => state.logs.push(String(line)),
    buildSlangStyleLineV2: () => '',
    selfIdentityTextV2: () => '【身份】离线测试\n',
    drawBriefForWake: () => null,
    officialLookHintV2: () => '',
    IMAGE_HOOK_LINE_V2: '',
    getSocialV2State: () => wakeState,
    slotTokenOf: (token) => 'guest:' + token,
    formatMemoryV2: () => '',
    formatParticipationV2: () => '',
    memeWikiCountLabel: () => '0 条梗',
    stickerPromptHint: () => '',
    buildStickerStrategyHint: () => '',
    buildStickerContext: () => '',
    voiceCfg: () => ({ enabled: false }),
    v2ToolEnabled: (name) => (name === 'waitMessages' ? state.waitEnabled : false),
    thisRoundWantsVoiceV2: () => false,
    VOICE_HOOK_LINE_V2: '',
    preSleepObservationMs: () => 20000,
    replyTimingV2: () => ({ quietMs: 3000, remainingQuietMs: 0 }),
    describeAge: () => '',
    sanitizeUntrustedText: (value) => String(value ?? ''),
    looksLikeUnfinished: () => false,
    formatInitialPromptV2: () => '',
    buildTimeSenseLine: () => {
      if (state.failBuild) throw new Error('main-build-boom');
      return '【时间】离线\n';
    },
    formatEmotionV2: () => '',
    findV2MessageBySeq: () => null,
    memberAliasHintV2: () => '',
    biliIntroListText: () => '',
    clearBiliIntros: (key) => state.clearedIntros.push(key),
    takePendingMediaHandoffs: (key) => { state.handoffs.push(key); return ''; },
    unreadMessagesV2: () => [],
    memePrefetchText: () => '',
    process: { env: {} },
    stickerEntries: [],
    ...overrides
  };
  const api = createGroupWakePrompt(deps);
  return { api, state, wakeState, deps };
}

let passed = 0;
function step(name, fn) {
  fn();
  passed += 1;
  console.log('ok - ' + name);
}

step('正常唤醒：waitMessages 开启时收尾二选一，并按 needWait 返回建议观察后收尾', () => {
  const h = makeHarness();
  const text = h.api.buildWakePromptV2('group:900', 'atMention@seq7');
  assert.ok(text.includes('【唤醒】group:900'));
  assert.ok(text.includes('原因：atMention@seq7'));
  assert.ok(text.includes('【收尾·两选一】'));
  assert.ok(text.includes('qq_set_wake_config'));
  assert.ok(text.includes('qq_mark_read'));
  assert.ok(text.includes('needWait=true'));
  assert.ok(text.includes('按返回建议先观察'));
  assert.ok(text.includes('已满足（无需再等）'));
  assert.ok(text.includes('桥接不会代等'));
  assert.ok(!text.includes('这一轮不要再补等'));
  assert.ok(!text.includes('桥接会替你收尾'));
});

step('正常唤醒：waitMessages 关闭时仍二选一，但不提等待工具/needWait', () => {
  const h = makeHarness();
  h.state.waitEnabled = false;
  const text = h.api.buildWakePromptV2('group:900', 'timeout');
  assert.ok(text.includes('【收尾·两选一】'));
  assert.ok(text.includes('qq_set_wake_config'));
  assert.ok(text.includes('qq_mark_read'));
  assert.ok(!text.includes('needWait'));
  assert.ok(!text.includes('等待工具'));
  assert.ok(!text.includes('qq_wait_for_messages'));
  assert.ok(!text.includes('【收尾·先等一轮】'));
});

step('漏收尾提醒：与唤醒收尾一致，保留二选一，needWait 按返回建议观察后收尾且已满足无需等', () => {
  const h = makeHarness();
  const text = h.api.buildWakeReminderPromptV2('group:900');
  assert.ok(text.includes('【提醒·上一轮没收尾】'));
  assert.ok(text.includes('二选一'));
  assert.ok(text.includes('qq_set_wake_config(key="group:900"'));
  assert.ok(text.includes('qq_mark_read(key="group:900"'));
  assert.ok(text.includes('throughSeq 用你这轮处理到的 lastUnreadSeq'));
  assert.ok(text.includes('needWait=true'));
  assert.ok(text.includes('按返回建议先观察'));
  assert.ok(text.includes('已满足（无需再等）'));
  assert.ok(text.includes('桥接不会代等'));
  assert.ok(!text.includes('这一轮不要再补等'));
  assert.ok(!text.includes('桥接会替你收尾'));
  assert.ok(!text.includes('桥接会替你等'));
});

step('漏收尾提醒：waitMessages 关闭时不提等待/needWait，依然二选一', () => {
  const h = makeHarness();
  h.state.waitEnabled = false;
  const text = h.api.buildWakeReminderPromptV2('group:900.owner');
  assert.ok(text.includes('【提醒·上一轮没收尾】group:900 '));
  assert.ok(text.includes('二选一'));
  assert.ok(text.includes('qq_set_wake_config(key="group:900"'));
  assert.ok(text.includes('qq_mark_read(key="group:900"'));
  assert.ok(!text.includes('needWait'));
  assert.ok(!text.includes('等待工具'));
  assert.ok(!text.includes('桥接会替你收尾'));
});

step('安全包装：构建成功时就是正常唤醒，不触发兜底', () => {
  const h = makeHarness();
  const text = h.api.buildWakePromptSafeV2('group:900', 'timeout');
  assert.ok(text.includes('【唤醒】group:900'));
  assert.ok(text.includes('【收尾·两选一】'));
  assert.ok(text.includes('【视频分享】'));
  assert.ok(!text.includes('构建失败'));
  assert.ok(h.state.logs.every((line) => !line.includes('唤醒提示词构建失败')));
});

step('安全包装：主构建失败时回退为正常唤醒提示，不冒充漏收尾提醒', () => {
  const h = makeHarness();
  h.state.failBuild = true;
  const text = h.api.buildWakePromptSafeV2('group:900', 'atMention@seq7');
  assert.ok(h.state.logs.some((line) => line.includes('唤醒提示词构建失败')));
  assert.ok(text.includes('【唤醒】group:900'));
  assert.ok(text.includes('原因：atMention@seq7'));
  assert.ok(text.includes('精简唤醒提示'));
  assert.ok(!text.includes('上一轮没收尾'));
  assert.ok(!text.includes('既没设置下一次唤醒'));
  assert.ok(!text.includes('提醒·'));
  assert.ok(text.includes('收尾二选一'));
  assert.ok(text.includes('qq_set_wake_config'));
  assert.ok(text.includes('qq_mark_read'));
  assert.ok(text.includes('needWait=true'));
  assert.ok(text.includes('已满足无需再等'));
  assert.ok(text.includes('【当前角色】小鲸鱼'));
  assert.ok(text.includes('【会话令牌】guest:tok-fixture'));
  assert.ok(text.includes('【身份】离线测试'));
  assert.ok(text.includes('【视频分享】'));
  assert.ok(!text.includes('完整唤醒提示词构建失败：'));
});

step('安全包装：主构建失败且等待工具关闭时，兜底不出现 needWait', () => {
  const h = makeHarness();
  h.state.failBuild = true;
  h.state.waitEnabled = false;
  const text = h.api.buildWakePromptSafeV2('group:900', 'timeout');
  assert.ok(text.includes('【唤醒】group:900'));
  assert.ok(text.includes('收尾二选一'));
  assert.ok(!text.includes('needWait'));
  assert.ok(!text.includes('上一轮没收尾'));
});

step('安全包装：兜底也失败时落最小内联唤醒，仍不是漏收尾消息', () => {
  const h = makeHarness();
  h.state.failBuild = true;
  h.state.failFallback = true;
  const text = h.api.buildWakePromptSafeV2('group:900', 'poke');
  assert.ok(text.includes('【唤醒】group:900'));
  assert.ok(text.includes('原因：poke'));
  assert.ok(text.includes('完整唤醒提示词构建失败：main-build-boom'));
  assert.ok(text.includes('精简提示也失败：fallback-role-boom'));
  assert.ok(!text.includes('上一轮没收尾'));
  assert.ok(!text.includes('提醒·'));
  assert.ok(text.includes('【视频分享】'));
});

step('安全包装：私聊 owner 的兜底保留角色卡角色名', () => {
  const h = makeHarness();
  h.state.failBuild = true;
  const text = h.api.buildWakePromptSafeV2('private:10001', 'atMention@seq9');
  assert.ok(text.includes('【当前角色】测试角色'));
  assert.ok(text.includes('【唤醒】private:10001'));
  assert.ok(text.includes('原因：atMention@seq9'));
  assert.ok(!text.includes('上一轮没收尾'));
});

step('原曲点歌与翻唱分开，私聊群里提示一致', () => {
  for (const key of ['group:900','private:900']) {
    const h=makeHarness({voiceCfg:()=>({enabled:true}),VOICE_HOOK_LINE_V2:'语音已启用'});
    const text=h.api.buildWakePromptV2(key,'atMention@seq7');
    assert.ok(text.includes('[play:歌名 歌手]'));
    assert.ok(text.includes('[sing:歌名]'));
  }
});

console.log('PASS ' + passed + ' checks');
