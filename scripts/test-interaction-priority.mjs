import assert from 'node:assert/strict';
import { createGroupWakePrompt } from '../src/group-wake-prompt.js';

const GROUP_KEY = 'group:reserved2';

function makeDeps(overrides = {}) {
  const state = {
    agentToken: 'tok-test',
    lastWakeReason: '',
    recentMessages: [],
    unread: [],
    wakeConfig: { mode: 'active', infinite: true, triggers: { atMention: true, nameMention: true, question: true, keyword: ['鲸鱼'] } },
    lastAiReplyAt: null,
  };
  return {
    usesCompactGroupWakeV2: (key) => String(key).startsWith('group:'),
    wakeReasonSeq: (reason) => {
      const m = /@seq(\d+)$/.exec(String(reason));
      return m ? Number(m[1]) : null;
    },
    cfg: { ownerQQ: '10001', socialV2: { sticker: { enabled: true, includeInPrompt: false }, role: { scopeInGroup: false } } },
    scopeOwnerFor: () => false,
    readRoleState: () => ({ role: 'guest-role' }),
    GUEST_ROLE_NAME: '小鲸鱼',
    groupReplyStyleV2: () => '',
    isDirectedWakeReason: (reason) => /^(?:private|atMention|videoClip|nameMention|poke)(?:@|$)/.test(String(reason)),
    roleSwitchNotice: () => '',
    slotKeyForScope: (key, scope) => `${key}.${scope}`,
    roleForWake: () => ({ text: '', full: false }),
    thisRoundWantsReviewV2: () => false,
    log: () => {},
    buildSlangStyleLineV2: () => '',
    selfIdentityTextV2: () => '',
    drawBriefForWake: () => null,
    officialLookHintV2: () => '',
    IMAGE_HOOK_LINE_V2: '',
    getSocialV2State: () => state,
    slotTokenOf: (token) => token,
    formatMemoryV2: () => '',
    formatParticipationV2: () => '',
    memeWikiCountLabel: () => '0 条',
    stickerPromptHint: () => '',
    buildStickerStrategyHint: () => '',
    buildStickerContext: () => '',
    voiceCfg: () => ({ enabled: false }),
    v2ToolEnabled: () => true,
    thisRoundWantsVoiceV2: () => false,
    VOICE_HOOK_LINE_V2: '',
    preSleepObservationMs: () => 10000,
    replyTimingV2: () => ({ quietMs: 3000, remainingQuietMs: 1000 }),
    describeAge: () => '',
    sanitizeUntrustedText: (s) => String(s ?? ''),
    looksLikeUnfinished: () => false,
    formatInitialPromptV2: () => '',
    buildTimeSenseLine: () => '',
    formatEmotionV2: () => '',
    findV2MessageBySeq: () => null,
    memberAliasHintV2: () => '',
    biliIntroListText: () => '',
    clearBiliIntros: () => {},
    takePendingMediaHandoffs: () => '',
    unreadMessagesV2: (st) => st.unread || [],
    memePrefetchText: () => '',
    resolveChatRelevance: () => null,
    mediaBlocked: () => false,
    stickerEntries: [],
    process,
    ...overrides,
  };
}

// 优先级段必须同时出现：@自己/点名/引用追问、未答先答再潜水，以及保留的五条边界。
const MARKERS = ['明确@你', '点名', '引用你的话继续追问', '优先回答还没答的问题', '再考虑潜水',
  '明确拒绝', '跟别人聊', '已得到回答', '别刷屏', '已启用的工具'];
const PRIORITY_TAG = '【互动优先级·先答未答】';

const branches = [
  'atMention@seq101', 'nameMention@seq102', 'question@seq103', 'keyword:鲸鱼@seq104',
  'anyMessage@seq105', 'probability@seq106', 'videoClip@seq107', 'poke@seq108',
  'timeout', 'replyCheck', 'proactiveCheck', 'catchup', 'bootstrap', 'voicelab',
];

for (const reason of branches) {
  const text = createGroupWakePrompt(makeDeps()).buildWakePromptV2(GROUP_KEY, reason);
  for (const marker of MARKERS) {
    assert.ok(text.includes(marker), `分支 ${reason} 缺少优先级约束：${marker}`);
  }
  assert.equal(text.split(PRIORITY_TAG).length - 1, 1, `分支 ${reason} 优先级段应恰好出现一次`);
}

// 正式安全路径：全量提示词 + 附加段落仍只有一份优先级段。
{
  const api = createGroupWakePrompt(makeDeps());
  const text = api.buildWakePromptSafeV2(GROUP_KEY, 'atMention@seq101');
  assert.equal(text.split(PRIORITY_TAG).length - 1, 1, '安全路径优先级段应恰好一次');
  for (const marker of MARKERS) assert.ok(text.includes(marker), `安全路径缺少：${marker}`);
}

// 兜底提示词分支同样带优先级约束。
{
  const api = createGroupWakePrompt(makeDeps({ mediaBlocked: () => { throw new Error('boom'); } }));
  const text = api.buildWakePromptSafeV2(GROUP_KEY, 'atMention@seq101');
  assert.ok(text.includes('完整唤醒提示词构建失败'), '未走兜底提示');
  for (const marker of MARKERS) assert.ok(text.includes(marker), `兜底缺少：${marker}`);
  assert.equal(text.split(PRIORITY_TAG).length - 1, 1, '兜底优先级段应恰好一次');
}

// 收尾专用回合不能再要求发消息。
{
  const api = createGroupWakePrompt(makeDeps());
  const text = api.buildWakeReminderPromptV2(GROUP_KEY + '.guest');
  assert.ok(!text.includes(PRIORITY_TAG));
}

// 私聊不注入群聊优先级。
{
  const api = createGroupWakePrompt(makeDeps());
  const text = api.buildWakePromptV2('private:10001', 'private');
  assert.ok(!text.includes(PRIORITY_TAG), '私聊不应注入群聊优先级');
  assert.ok(!text.includes('明确@你'), '私聊不应出现群聊 @ 自己规则');
  const reminder = api.buildWakeReminderPromptV2('private:10001');
  assert.ok(!reminder.includes(PRIORITY_TAG), '私聊提醒不应注入群聊优先级');
}

// 工具禁用：仍保留禁用说明，且不要求调用未启用的等待工具。
{
  const api = createGroupWakePrompt(makeDeps({ v2ToolEnabled: () => false }));
  for (const reason of ['atMention@seq101', 'timeout']) {
    const text = api.buildWakePromptSafeV2(GROUP_KEY, reason);
    assert.ok(text.includes('只用已启用的工具'), `工具禁用分支 ${reason} 缺少保留说明`);
    assert.ok(!text.includes('qq_wait_for_messages'), `工具禁用时 ${reason} 仍要求等待工具`);
  }
}

console.log(`interaction priority tests passed: ${branches.length} branches`);
