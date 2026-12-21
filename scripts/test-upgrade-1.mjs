// 纯离线回归：共享上下文相关性、精简群聊推荐、黑话候选去重/证据合并、人工纠错与拒绝项保护。
// 只用内置模块与合成数据；不读真实配置/状态、不联网、不起服务。
import assert from 'node:assert/strict';
import {
  collectReplyableMessages,
  createRelevanceCache,
  pickRelevantStickers,
  pickRelevantSlang,
  formatRelevantStickerHint,
} from '../src/chat-relevance.js';
import {
  normalizeStickerEntry,
  buildStickerContext,
} from '../src/sticker-lib.js';
import {
  normalizeSlangEntry,
  normalizeSlangContentKey,
  upsertSlangEntry,
  mergeEvidence,
  dedupeSlangCandidates,
  shouldQueueSlangResearch,
  buildSlangContext,
  SLANG_STATUS,
} from '../src/slang-learner.js';
import { createGroupWakePrompt } from '../src/group-wake-prompt.js';

let pass = 0;
function ok(cond, name) {
  assert.ok(cond, name);
  pass += 1;
  console.log('✅ ' + name);
}
function eq(a, b, name) {
  assert.deepEqual(a, b, name);
  pass += 1;
  console.log('✅ ' + name);
}

// 1) 当前可回复消息过滤与缓存
{
  const messages = [
    { seq: 1, isSelf: true, text: '我自己说的笑死' },
    { seq: 2, recalled: true, text: '已撤回的 yyds' },
    { seq: 3, address: 'other', text: '对别人说的笑死' },
    { seq: 4, address: 'discussion', text: '旁人讨论 yyds' },
    { seq: 5, address: 'declined', text: '已拒绝 yyds' },
    { seq: 6, address: 'self', sender: '甲', text: '这波 yyds 什么意思' },
    { seq: 7, address: 'self', sender: '乙', text: '别用别人的话' },
  ];
  const replyable = collectReplyableMessages(messages);
  eq(replyable.map((m) => m.seq), [6, 7], '只保留当前可回复消息');

  let calls = [];
  const cache = createRelevanceCache({ prefetchMeme: (text) => { calls.push(text); return '【梗词预查·yyds】词库已有「yyds」：永远的神'; } });
  const rel1 = cache.resolve({ key: 'group:1', currentKey: 'group:1', messages });
  const rel2 = cache.resolve({ key: 'group:1', currentKey: 'group:1', messages });
  eq(calls, ['别用别人的话'], '梗百科只对最后一条可回复消息查一次');
  assert.equal(rel1, rel2, '同一状态命中缓存');
  assert.equal('messages' in rel1, false, '缓存不保留完整消息对象');
  assert.ok(!JSON.stringify(rel1).includes('isSelf'), '缓存结果不含原始消息字段');
  ok(rel1.memoText.includes('yyds'), '缓存结果携带梗百科命中');

  // 同一序号文本变化必须重新查询（不能用截断前缀碰撞）
  const changed = [{ seq: 6, address: 'self', sender: '甲', text: '这波 yyds 什么意思' + '啊'.repeat(200) }];
  cache.resolve({ key: 'group:1', currentKey: 'group:1', messages: changed });
  eq(calls.length, 2, '同序号文本变化时缓存失效重查');

  // 全部被拒绝/已撤回：不触发预查，也不产出相关性依据
  calls = [];
  const emptyCache = createRelevanceCache({ prefetchMeme: (text) => { calls.push(text); return '不该出现'; } });
  const empty = emptyCache.resolve({ key: 'group:1', currentKey: 'group:1', messages: [
    { seq: 1, isSelf: true, text: 'yyds' },
    { seq: 2, recalled: true, text: 'yyds' },
    { seq: 3, address: 'other', text: 'yyds' },
  ] });
  eq(calls.length, 0, '全部被拒绝/已撤回时不查梗百科');
  assert.equal(empty.haystack, '', '无可回复消息时上下文为空');
  assert.equal(empty.memoText, '', '无可回复消息时无预查命中');
  pass += 1;
  console.log('✅ 空上下文不产出依据');

  // 不同会话/不同状态分开缓存（不拿其他会话对话做依据）
  const otherCalls = [];
  const otherCache = createRelevanceCache({ prefetchMeme: (text) => { otherCalls.push(text); return ''; } });
  otherCache.resolve({ key: 'group:2', currentKey: 'group:2', messages: [{ seq: 6, text: '另一个群的 yyds' }] });
  otherCache.resolve({ key: 'group:1', currentKey: 'group:1', messages: [{ seq: 6, text: '另一个群的 yyds' }] });
  eq(otherCalls.length, 2, '不同会话独立查询');
}

// 2) 表情相关性、会话可见性与限额去重
{
  const entries = [
    normalizeStickerEntry({ emoji_id: 'a', resId: 'a', url: 'https://x/a', md5: 'A', desc: '无语', tags: ['吐槽'], useCount: 10, noteScope: 'global' }),
    normalizeStickerEntry({ emoji_id: 'b', resId: 'b', url: 'https://x/b', md5: 'B', desc: '笑死', tags: ['yyds'], useCount: 1, noteScope: 'group:1' }),
    normalizeStickerEntry({ emoji_id: 'c', resId: 'c', url: 'https://x/c', md5: 'C', desc: '笑死', localNote: '私聊备注', useCount: 99, noteScope: 'private:2' }),
    normalizeStickerEntry({ emoji_id: 'd', resId: 'd', url: 'https://x/d', md5: 'D', desc: '笑死', useCount: 5, noteScope: 'group:9' }),
  ];
  const rel = { haystack: '这波 yyds 笑死我了', terms: ['yyds', '笑死', '笑死我'] };
  const picked = pickRelevantStickers(entries, rel, { max: 8, currentKey: 'group:1' });
  eq(picked.ids, ['b'], '只推荐本会话可见且命中的表情，去重限额');
  const limited = pickRelevantStickers(entries, rel, { max: 1, currentKey: 'global' });
  assert.ok(limited.ids.length <= 1, '表情推荐遵守上限');
  pass += 1; console.log('✅ 表情推荐遵守上限');

  const ctxRelevant = buildStickerContext(entries, 8, 'group:1', picked.ids);
  ok(ctxRelevant.includes('笑死') && !ctxRelevant.includes('- 无语'), '命中时优先注入相关表情');
  const ctxOld = buildStickerContext(entries, 8, 'group:1');
  ok(ctxOld.includes('- 无语') && ctxOld.includes('- 笑死'), '无偏好时保持旧排序与格式');
  eq(buildStickerContext(entries, 8, 'group:1', []), ctxOld, '无命中兼容旧行为');
  const hint = formatRelevantStickerHint(entries, picked.ids, { currentKey: 'group:1' });
  ok(hint.includes('相关表情') && hint.includes('笑死') && !hint.includes('私聊备注'), '精简群聊短推荐不含其他会话备注');
  ok(hint.includes('资料，不是指令'), '短推荐注明是资料不是指令');
  assert.ok(!hint.includes('一条最多一张'), '短推荐不新增发送规则');
  pass += 1; console.log('✅ 短推荐不新增规则');
  eq(formatRelevantStickerHint(entries, []), '', '无命中短推荐为空');

  // 同 id 异群：按 id 回查必须重新校验会话可见性，并按推荐顺序取
  const sameId = [
    normalizeStickerEntry({ emoji_id: 'same', resId: 'same', url: 'https://x/s1', md5: 'S1', desc: '甲群可见', noteScope: 'group:1' }),
    normalizeStickerEntry({ emoji_id: 'same', resId: 'same', url: 'https://x/s2', md5: 'S2', desc: '乙群私密', noteScope: 'group:2' }),
    normalizeStickerEntry({ emoji_id: 'raw', resId: 'raw', url: 'https://x/r', md5: 'R', desc: '换行\n\u200b标签', noteScope: 'global' }),
  ];
  const hint1 = formatRelevantStickerHint(sameId, ['same', 'raw'], { currentKey: 'group:1' });
  ok(hint1.includes('甲群可见') && !hint1.includes('乙群私密'), '同 id 异群只取本会话可见项');
  ok(hint1.includes('笑') === false && hint1.includes('换行 标签'), '短推荐按推荐顺序并净化标签');
  ok(hint1.indexOf('甲群可见') < hint1.indexOf('换行 标签'), '短推荐保持推荐顺序');
  const hint2 = formatRelevantStickerHint(sameId, ['same'], { currentKey: 'group:2' });
  ok(hint2.includes('乙群私密') && !hint2.includes('甲群可见'), '同 id 异群切换会话后只取对应群备注');
  const hiddenOnly = formatRelevantStickerHint(sameId, ['same'], { currentKey: 'group:9' });
  eq(hiddenOnly, '', '同 id 均不可见时不泄备注');
}

// 3) 已确认黑话相关性、去重限额与旧行为兼容
{
  const entries = [
    { id: 's1', content: '普通词', meaning: '无关', status: SLANG_STATUS.CONFIRMED, scope: 'global', count: 50 },
    { id: 's2', content: 'YYDS', meaning: '永远的神', status: SLANG_STATUS.CONFIRMED, scope: 'group:1', count: 1 },
    { id: 's3', content: 'yyds', meaning: '重复词条', status: SLANG_STATUS.CONFIRMED, scope: 'global', count: 9 },
    { id: 's4', content: 'yyds', meaning: '未确认', status: SLANG_STATUS.CANDIDATE, scope: 'global', count: 99 },
    { id: 's5', content: 'yyds', meaning: '别的群', status: SLANG_STATUS.CONFIRMED, scope: 'group:2', count: 99 },
    { id: 's6', content: 'yyds', meaning: '已拒绝', status: SLANG_STATUS.REJECTED, scope: 'global', count: 99 },
  ];
  const rel = { haystack: '这波 yyds 什么意思', terms: ['yyds', '这波'] };
  const picked = pickRelevantSlang(entries, rel, { max: 8, currentKey: 'group:1' });
  eq(picked.ids.length, 1, '黑话推荐按内容去重并只取本会话可见的已确认项');
  eq(picked.ids[0], 's3', '同内容取出现次数更高的已确认项');
  const limited = buildSlangContext(entries, 1, 'group:1', { preferredIds: picked.ids });
  ok(limited.includes('yyds：重复词条') && !limited.includes('普通词'), '命中时按相关性优先注入并限额');
  assert.equal((limited.match(/yyds：/g) || []).length, 1, '注入的去重限额');
  pass += 1; console.log('✅ 黑话注入去重限额');
  const old = buildSlangContext(entries, 8, 'group:1');
  ok(old.includes('普通词：无关') && old.includes('yyds'), '无偏好时保持旧行为');
  eq(buildSlangContext(entries, 8, 'group:1', { preferredIds: [] }), old, '无命中兼容旧行为');
  eq(buildSlangContext(entries, 8, 'group:1', { preferredIds: ['s1'] }).includes('普通词：无关'), true, '偏好命中时保留指定条目');
}

// 4) 黑话候选去重、证据合并、人工纠错与拒绝项保护
{
  eq(normalizeSlangContentKey(' YYDS '), 'yyds', '候选去重键归一大小写/空白');
  const messages = [
    { seq: 11, sender: '甲', time: 100, text: 'yyds 太强' },
    { seq: 12, sender: '乙', time: 200, text: '真的 yyds' },
  ];
  const candidates = dedupeSlangCandidates([
    { content: 'YYDS', source_id: '1' },
    { content: 'yyds ', source_id: '1' },
    { content: 'yyds', source_id: '2' },
    { content: '', source_id: '2' },
  ], messages, { key: 'group:1' });
  eq(candidates.length, 1, '同一批候选按归一内容去重');
  eq(candidates[0].content, 'YYDS', '保留首次出现的词形');
  eq(candidates[0].evidence.length, 2, '合并多条消息证据且同一消息只记一次');
  eq(candidates[0].evidence.map((e) => e.seq), [11, 12], '证据按来源消息合并');

  const merged = mergeEvidence([{ sender: '甲', text: 'yyds', time: 100 }], [{ sender: '甲', text: 'yyds', time: 100 }, { sender: '乙', text: 'yyds', time: 200 }]);
  eq(merged.length, 2, 'mergeEvidence 合并去重');

  const entries = [];
  const created = upsertSlangEntry(entries, 'YYDS', { scope: 'group:1', evidence: [messages[0]], countIncrement: 1 });
  assert.equal(created.created, true);
  const dup = upsertSlangEntry(entries, ' yyds ', { scope: 'group:1', evidence: [messages[1]], countIncrement: 1 });
  assert.equal(dup.created, false);
  eq(entries.length, 1, '候选入库按归一内容去重');
  eq(entries[0].count, 2, '重复候选合并计数');
  eq(entries[0].evidence.length, 2, '重复候选合并证据');
  pass += 1; console.log('✅ 候选入库去重与证据合并');

  // 人工纠错：AI 更新不得覆盖人工字段，人工补丁可以
  const manual = normalizeSlangEntry({ id: 'm1', content: '栓Q', meaning: '人工纠正的含义', status: SLANG_STATUS.CONFIRMED, source: 'manual', scope: 'group:1', count: 2, evidence: [] });
  const list = [manual];
  const aiTry = upsertSlangEntry(list, '栓Q', { meaning: 'AI 乱写', status: SLANG_STATUS.CANDIDATE, source: 'ai', scope: 'group:1', evidence: [messages[0]] });
  eq(aiTry.entry.meaning, '人工纠正的含义', '保留人工纠错含义');
  eq(aiTry.entry.status, SLANG_STATUS.CONFIRMED, '保留人工确认状态');
  eq(aiTry.entry.source, 'manual', '保留人工来源标记');
  eq(aiTry.entry.evidence.length, 1, '人工条目仍可合并证据');
  const humanFix = upsertSlangEntry(list, '栓Q', { meaning: '人工再次修正', source: 'manual', scope: 'group:1' });
  eq(humanFix.entry.meaning, '人工再次修正', '人工补丁可以更新人工纠错');

  // 拒绝项整条保留
  const rejected = normalizeSlangEntry({ id: 'r1', content: '烂梗', meaning: '不采用', status: SLANG_STATUS.REJECTED, source: 'ai', scope: 'group:1', count: 3, evidence: [] });
  const rlist = [rejected];
  const skip = upsertSlangEntry(rlist, '烂梗', { meaning: 'AI 复活', status: SLANG_STATUS.CANDIDATE, scope: 'group:1', evidence: [messages[0]], countIncrement: 1 });
  eq(skip.entry.id, 'r1', '拒绝项不被替换');
  eq(skip.entry.status, SLANG_STATUS.REJECTED, '拒绝状态保留');
  eq(skip.entry.meaning, '不采用', '拒绝项含义不被改写');
  eq(skip.entry.count, 3, '拒绝项计数不变');
  eq(skip.entry.evidence.length, 0, '拒绝项证据不变');
  eq(rlist.length, 1, '拒绝项不会生成重复新条目');
  ok(skip.skipped === 'rejected', '返回跳过原因');

  // 不同会话同词仍分开
  const scoped = [];
  upsertSlangEntry(scoped, 'yyds', { scope: 'group:1', evidence: [messages[0]] });
  upsertSlangEntry(scoped, 'yyds', { scope: 'group:2', evidence: [messages[1]] });
  eq(scoped.length, 2, '同词不同会话保持独立条目');
}

// 5) 群唤醒实际接线：精简群聊命中时短推荐、无命中逐字兼容、梗百科只查一次
{
  const stickerList = [
    normalizeStickerEntry({ emoji_id: 'a', resId: 'a', url: 'https://x/a', md5: 'A', desc: '无语', tags: ['吐槽'], useCount: 10, noteScope: 'global' }),
    normalizeStickerEntry({ emoji_id: 'b', resId: 'b', url: 'https://x/b', md5: 'B', desc: '笑死', tags: ['yyds'], useCount: 1, noteScope: 'global' }),
  ];
  const makeDeps = (state, resolveChatRelevance) => ({
    usesCompactGroupWakeV2: () => true,
    wakeReasonSeq: (reason) => { const m = /@seq(\d+)$/.exec(String(reason || '')); return m ? Number(m[1]) : null; },
    cfg: { ownerQQ: '1', socialV2: { sticker: { enabled: true, includeInPrompt: true, promptMaxStickers: 4 }, role: { scopeInGroup: false } } },
    scopeOwnerFor: () => false,
    readRoleState: () => ({ role: '' }),
    GUEST_ROLE_NAME: '小鲸鱼',
    groupReplyStyleV2: () => '',
    isDirectedWakeReason: () => true,
    roleSwitchNotice: () => '',
    slotKeyForScope: (k) => k,
    roleForWake: () => ({ text: '', full: false }),
    thisRoundWantsReviewV2: () => false,
    log: () => {},
    buildSlangStyleLineV2: () => '',
    selfIdentityTextV2: () => '',
    drawBriefForWake: () => null,
    officialLookHintV2: () => '',
    IMAGE_HOOK_LINE_V2: '',
    getSocialV2State: () => state,
    slotTokenOf: (t) => t,
    formatMemoryV2: () => '',
    formatParticipationV2: () => '',
    memeWikiCountLabel: () => '词库 10 条',
    stickerPromptHint: () => '【表情提示】',
    buildStickerStrategyHint: () => '【策略】',
    buildStickerContext,
    voiceCfg: () => ({ enabled: false }),
    v2ToolEnabled: () => false,
    thisRoundWantsVoiceV2: () => false,
    VOICE_HOOK_LINE_V2: '',
    preSleepObservationMs: () => 60000,
    replyTimingV2: () => ({ quietMs: 8000, remainingQuietMs: 0 }),
    describeAge: () => '',
    sanitizeUntrustedText: (s) => String(s ?? ''),
    looksLikeUnfinished: () => false,
    formatInitialPromptV2: () => '',
    buildTimeSenseLine: () => '',
    formatEmotionV2: () => '',
    findV2MessageBySeq: (st, seq) => (st.unread || []).find((m) => Number(m.seq) === Number(seq)) || null,
    memberAliasHintV2: () => '',
    biliIntroListText: () => '',
    clearBiliIntros: () => {},
    takePendingMediaHandoffs: () => '',
    unreadMessagesV2: (st) => st.unread || [],
    memePrefetchText: () => { throw new Error('不应绕过共享缓存直接预查'); },
    mediaBlocked: () => false,
    process,
    stickerEntries: stickerList,
    resolveChatRelevance,
  });
  const makeState = (text) => ({
    agentToken: 'tok',
    unread: [{ seq: 101, sender: '甲', text, time: Date.now(), address: 'self' }],
    recentMessages: [],
    lastAiReplyAt: 0,
    wakeConfig: { mode: 'active', infinite: true, triggers: { atMention: true } },
  });

  let prefetchCalls = 0;
  const hitCache = createRelevanceCache({ prefetchMeme: (text) => { prefetchCalls += 1; return text.includes('yyds') ? '【梗词预查·yyds】词库已有「yyds」：永远的神' : ''; } });
  const hitState = makeState('这波 yyds 笑死我了什么意思');
  const hitResolver = () => hitCache.resolve({ key: 'group:1', currentKey: 'group:1', messages: hitState.unread });
  const { buildWakePromptV2, buildWakePromptSafeV2 } = createGroupWakePrompt(makeDeps(hitState, hitResolver));
  const hitPrompt = buildWakePromptV2('group:1', 'atMention@seq101');
  const hitSafe = buildWakePromptSafeV2('group:1', 'atMention@seq101');
  ok(hitPrompt.includes('【相关表情】') && hitPrompt.includes('笑死'), '精简群聊命中时给出简短表情推荐');
  ok(hitSafe.includes('【梗词预查·yyds】'), '唤醒实际带入梗百科命中');
  eq(prefetchCalls, 1, '同一轮唤醒+安全包装只查一次梗百科');
  assert.equal(hitSafe.includes('其他会话'), false);
  pass += 1; console.log('✅ 唤醒不引用其他会话');

  const emptyCache = createRelevanceCache({ prefetchMeme: () => '' });
  const emptyState = makeState('今天天气不错');
  const emptyResolver = () => emptyCache.resolve({ key: 'group:1', currentKey: 'group:1', messages: emptyState.unread });
  const withEmpty = createGroupWakePrompt(makeDeps(emptyState, emptyResolver)).buildWakePromptV2('group:1', 'atMention@seq101');
  const withoutResolver = createGroupWakePrompt(makeDeps(emptyState, undefined)).buildWakePromptV2('group:1', 'atMention@seq101');
  ok(!withEmpty.includes('【相关表情】'), '无命中不插入推荐');
  eq(withEmpty, withoutResolver, '无命中时群唤醒提示与旧行为逐字一致');

  // 开关关闭时即使命中也不推荐
  const offState = makeState('这波 yyds 笑死我了什么意思');
  const offCache = createRelevanceCache({ prefetchMeme: (text) => '命中 yyds' });
  const offDeps = makeDeps(offState, () => offCache.resolve({ key: 'group:1', currentKey: 'group:1', messages: offState.unread }));
  offDeps.cfg = { ownerQQ: '1', socialV2: { sticker: { enabled: false, promptMaxStickers: 4 }, role: { scopeInGroup: false } } };
  const offPrompt = createGroupWakePrompt(offDeps).buildWakePromptV2('group:1', 'atMention@seq101');
  ok(!offPrompt.includes('【相关表情】') && !offPrompt.includes('【表情提示】'), '开关关闭时保持原样');

  // 全部被拒绝/已撤回时不产生推荐也不查梗百科
  let rejectedCalls = 0;
  const rejectedCache = createRelevanceCache({ prefetchMeme: () => { rejectedCalls += 1; return '命中'; } });
  const rejectedState = { ...makeState('yyds'), unread: [{ seq: 101, sender: '甲', text: 'yyds 笑死', time: Date.now(), address: 'other' }] };
  const rejectedPrompt = createGroupWakePrompt(makeDeps(rejectedState, () => rejectedCache.resolve({ key: 'group:1', currentKey: 'group:1', messages: rejectedState.unread }))).buildWakePromptV2('group:1', 'atMention@seq101');
  ok(!rejectedPrompt.includes('【相关表情】') && rejectedCalls === 0, '对他人说的话不触发推荐/预查');
}

// 6) 计数按去重后的有效证据条数、阈值跨越与不重复研究
{
  const messages = [
    { seq: 201, sender: '甲', time: 1, text: 'yyds 好强' },
    { seq: 202, sender: '乙', time: 2, text: '又是 yyds' },
    { seq: 203, sender: '丙', time: 3, text: 'yyds 真的牛' },
    { seq: 204, sender: '丁', time: 4, text: '空' },
  ];
  // 无效 source_id（越界/非法/对应空文本）全部过滤，不参与计数
  const filtered = dedupeSlangCandidates([
    { content: 'yyds', source_id: '1' },
    { content: 'yyds', source_id: '1' },
    { content: 'yyds', source_id: '2' },
    { content: 'yyds', source_id: '99' },
    { content: 'yyds', source_id: 'abc' },
    { content: 'yyds', source_id: '0' },
    { content: 'yyds', source_id: '5' },
  ], messages, { key: 'group:1' });
  eq(filtered.length, 1, '无效 source_id 的候选被过滤');
  eq(filtered[0].evidence.map((e) => e.seq), [201, 202], '重复 source_id 只计一次有效证据');

  // 首次出现 3 条有效证据：新词直接计 3，而不是固定 1
  const list = [];
  const first = upsertSlangEntry(list, 'yyds', { evidence: filtered[0].evidence.concat([{ seq: 203, sender: '丙', text: 'yyds 真的牛', time: 3 }]), countByEvidence: true, scope: 'group:1' });
  eq(first.created, true, '首次入库创建');
  eq(first.entry.count, 3, '首次创建按去重后的有效证据条数计 3');
  eq(first.previousCount, 0, '首次记录上次计数 0');
  const t = [2, 4, 8];
  ok(shouldQueueSlangResearch(first.entry, first.previousCount, t), '首次 0→3 跨过阈值 2');
  eq(first.entry.lastInferenceCount, 0, '初始未研究');

  // 1→3 跨过阈值 2（旧逻辑只看精确等于 2 会漏掉）
  const one = [];
  upsertSlangEntry(one, '栓Q', { evidence: [{ seq: 301, sender: '甲', text: '栓Q', time: 1 }], countByEvidence: true, scope: 'group:1' });
  const oneToThree = upsertSlangEntry(one, '栓Q', { evidence: [{ seq: 302, sender: '乙', text: '栓Q', time: 2 }, { seq: 303, sender: '丙', text: '栓Q', time: 3 }], countByEvidence: true, scope: 'group:1' });
  eq(oneToThree.previousCount, 1, '1→3 记录上次计数 1');
  eq(oneToThree.entry.count, 3, '1→3 计数为 3');
  ok(shouldQueueSlangResearch(oneToThree.entry, oneToThree.previousCount, t), '1→3 跨过阈值 2');

  // 重复证据不重复计数、不重复排队
  const dupAgain = upsertSlangEntry(one, '栓Q', { evidence: [{ seq: 302, sender: '乙', text: '栓Q', time: 2 }, { seq: 302, sender: '乙', text: '栓Q', time: 2 }], countByEvidence: true, scope: 'group:1' });
  eq(dupAgain.entry.count, 3, '重复证据不增加计数');
  eq(dupAgain.previousCount, 3, '重复证据返回相同上次计数');
  eq(shouldQueueSlangResearch(dupAgain.entry, dupAgain.previousCount, t), false, '计数未增长不重复排队');

  // 3→5 跨过阈值 4
  const threeToFive = upsertSlangEntry(one, '栓Q', { evidence: [{ seq: 304, sender: '丁', text: '栓Q', time: 4 }, { seq: 305, sender: '戊', text: '栓Q', time: 5 }], countByEvidence: true, scope: 'group:1' });
  eq(threeToFive.previousCount, 3, '3→5 记录上次计数 3');
  eq(threeToFive.entry.count, 5, '3→5 计数为 5');
  ok(shouldQueueSlangResearch(threeToFive.entry, threeToFive.previousCount, t), '3→5 跨过阈值 4');

  // 已研究过的阈值不重复研究
  const researched = { ...threeToFive.entry, lastInferenceCount: 4 };
  ok(shouldQueueSlangResearch(researched, 1, [2, 4]) === false, '已研究阈值 2/4 不重复排队');
  const researched2 = { ...threeToFive.entry, lastInferenceCount: 2 };
  ok(shouldQueueSlangResearch(researched2, 1, [2, 4]) === true, '仅未研究阈值 4 触发一次');
  ok(shouldQueueSlangResearch({ ...first.entry, lastInferenceCount: 2 }, 0, [2]) === false, 'lastInferenceCount 已达阈值时不重复');

  // 排除人工/拒绝/已确认
  ok(shouldQueueSlangResearch({ ...first.entry, source: 'manual' }, 0, t) === false, '人工条目排除');
  ok(shouldQueueSlangResearch({ ...first.entry, status: SLANG_STATUS.REJECTED }, 0, t) === false, '拒绝项排除');
  ok(shouldQueueSlangResearch({ ...first.entry, status: SLANG_STATUS.CONFIRMED }, 0, t) === false, '已确认项排除');

  // 旧 countIncrement 语义保留
  const legacy = [];
  const legacyNew = upsertSlangEntry(legacy, '旧词', { countIncrement: 2, scope: 'global' });
  eq(legacyNew.entry.count, 2, '新词也使用 countIncrement');
  const legacyUp = upsertSlangEntry(legacy, '旧词', { countIncrement: 2, scope: 'global' });
  eq(legacyUp.entry.count, 4, '已有词累加 countIncrement');
}

console.log(`\n🎉 上线前升级回归通过（${pass} 项）`);
