import test from 'node:test';
import assert from 'node:assert/strict';
import { createGroupReplyContext } from '../src/group-reply-context.js';

// 注入列表（脚本里全部是本地假依赖，不联网、不写盘）：
//   bot                 mock: getGroupMemberList / getGroupMemberInfo / getMessage
//   log                 记录日志调用的假函数
//   messageWasRecalled  基于内存 Set 的撤回判断假函数
//   segmentsToText      只覆盖引用文本所需 text/at/image/reply 的假渲染
//   convKey             (kind, convId) => `${kind}:${convId}`
//   now                 可推进的虚拟时钟（测 5s/60s/5min/10min TTL 与容量淘汰）
//
// 桥接接入要点（行号对照冻结原件 src/bridge.js，桥接由主会话统一改）：
//   6297  resolveReplyInfo 传给 registerGroupHistoryRoutes
//   6349  resolveReplyTargetV2 传给 registerGroupStickerRoutes
//   6366  resolveReplyTargetV2 传给 registerGroupSendRoutes
//   6367  assertGroupMember 传给 registerGroupSendRoutes
//   8494  resolveReplyTargetV2 调用
//   14377-14587  删掉原定义块（群成员校验/群名查询/引用缓存/引用目标/quotedSenderIds）
//   15903 resolveGroupMemberName；15908 resolveReplyInfo；15918 quotedSenderIds
//   16554-16555  原直接遍历 replyInfoCache 清缓存的循环，改为 clearReplyInfoForConversation(canonical)
//   16603 resolveGroupMemberName
//   17371-17376  const bot 创建后：createGroupReplyContext({ bot, log, messageWasRecalled, segmentsToText, convKey }) 并解构出原名函数
//   17681 startConsoleServer() 在 bot 之后才调用，故 6297/6349/6366/6367 的路由注册引用可在解构后正常求值

// 测试里的「消息段转文本」是假依赖：只覆盖引用文本需要的 text/at/image/reply，行为对照 bridge.js 的 segmentsToText。
async function fakeSegmentsToText(segments, options = {}) {
  if (typeof segments === 'string') return segments.trim();
  const { resolveAtName = null, includeReply = true } = options;
  const out = [];
  for (const seg of segments ?? []) {
    const d = seg?.data ?? {};
    switch (seg?.type) {
      case 'text': out.push(d.text ?? ''); break;
      case 'at': {
        let name = null;
        try { name = resolveAtName ? await resolveAtName(String(d.qq)) : null; } catch { name = null; }
        out.push(name ? `@${name}` : `@${d.qq}`);
        break;
      }
      case 'image': out.push('[图片]'); break;
      case 'reply': if (includeReply) out.push('[引用]'); break;
      default: out.push(`[${seg?.type ?? '未知'}]`); break;
    }
  }
  return out.join('').trim();
}

function createHarness() {
  let currentTime = 1_000_000;
  const calls = {
    getGroupMemberList: [],
    getGroupMemberInfo: [],
    getMessage: [],
    log: [],
    recalledChecks: [],
    segmentCalls: [],
  };
  const recalled = new Set();
  const api = {
    getGroupMemberList: async () => [],
    getGroupMemberInfo: async () => null,
    getMessage: async () => null,
  };
  const bot = {
    getGroupMemberList: async (groupId) => {
      calls.getGroupMemberList.push(groupId);
      return api.getGroupMemberList(groupId);
    },
    getGroupMemberInfo: async (groupId, userId) => {
      calls.getGroupMemberInfo.push([groupId, userId]);
      return api.getGroupMemberInfo(groupId, userId);
    },
    getMessage: async (messageId) => {
      calls.getMessage.push(messageId);
      return api.getMessage(messageId);
    },
  };
  const log = (...args) => { calls.log.push(args); };
  const messageWasRecalled = (key, ref) => {
    calls.recalledChecks.push([key, ref]);
    return recalled.has(`${key}:${ref}`);
  };
  let segmentsToTextHook = null;
  const segmentsToText = async (segments, options = {}) => {
    calls.segmentCalls.push({ segments, options });
    if (segmentsToTextHook) return segmentsToTextHook(segments, options, () => fakeSegmentsToText(segments, options));
    return fakeSegmentsToText(segments, options);
  };
  const convKey = (kind, convId) => `${kind}:${convId}`;
  const ctx = createGroupReplyContext({
    bot, log, messageWasRecalled, segmentsToText, convKey, now: () => currentTime,
  });
  return {
    ctx, calls, recalled, api, bot,
    onSegmentsToText(fn) { segmentsToTextHook = fn; },
    advance(ms) { currentTime += ms; },
    markRecalled(kind, convId, messageId) { recalled.add(`${kind}:${convId}:${messageId}`); },
    unmarkRecalled(kind, convId, messageId) { recalled.delete(`${kind}:${convId}:${messageId}`); },
  };
}

test('工厂返回原名函数、缓存与按会话清理接口', () => {
  const h = createHarness();
  for (const name of [
    'pruneGroupMemberNameCache', 'assertGroupMember', 'resolveGroupMemberName',
    'pruneReplyInfoCache', 'resolveReplyInfo', 'resolveReplyTargetV2', 'quotedSenderIds',
    'clearReplyInfoForConversation',
  ]) {
    assert.equal(typeof h.ctx[name], 'function', `${name} 应为函数`);
  }
  assert.ok(h.ctx.groupMemberNameCache instanceof Map);
  assert.ok(h.ctx.groupMemberIdsCache instanceof Map);
  assert.ok(h.ctx.replyInfoCache instanceof Map);
  // 两个实例的缓存互不共享
  const other = createHarness();
  h.ctx.replyInfoCache.set('group:1:1', { info: null, ts: 0 });
  assert.equal(other.ctx.replyInfoCache.size, 0);
});

test('assertGroupMember: 成员集合缓存、非成员拒绝、群隔离与 60 秒 TTL 边界', async () => {
  const h = createHarness();
  const lists = new Map([
    [100, [{ user_id: 1001, nickname: '甲' }, { user_id: '1002' }]],
    [200, { data: [{ user_id: 9001 }] }],
  ]);
  h.api.getGroupMemberList = async (gid) => lists.get(gid);
  assert.equal(await h.ctx.assertGroupMember('100', '1001'), null);
  assert.equal(await h.ctx.assertGroupMember(100, 1002), null);
  assert.equal(await h.ctx.assertGroupMember('100', 9001), 'QQ 9001 不是群 100 的成员，已拒绝拍一拍');
  assert.deepEqual(h.calls.getGroupMemberList, [100], 'Number(gid) 调用网关，三次查询共用成员集合缓存');
  h.advance(59_999);
  assert.equal(await h.ctx.assertGroupMember('100', '1001'), null);
  assert.equal(h.calls.getGroupMemberList.length, 1);
  h.advance(1); // 恰好 60000ms：原逻辑为 > TTL 才过期
  assert.equal(await h.ctx.assertGroupMember('100', '1001'), null);
  assert.equal(h.calls.getGroupMemberList.length, 1);
  h.advance(1);
  assert.equal(await h.ctx.assertGroupMember('100', '1001'), null);
  assert.deepEqual(h.calls.getGroupMemberList, [100, 100]);
  // 群隔离：群 200 的成员表不复用群 100 的缓存
  assert.equal(await h.ctx.assertGroupMember(200, '9001'), null);
  assert.equal(await h.ctx.assertGroupMember('200', '1001'), 'QQ 1001 不是群 200 的成员，已拒绝拍一拍');
  assert.deepEqual(h.calls.getGroupMemberList, [100, 100, 200]);
});

test('assertGroupMember: 网关异常/空列表 fail-closed 且不写失败缓存', async () => {
  const h = createHarness();
  let mode = 'throw';
  h.api.getGroupMemberList = async () => {
    if (mode === 'throw') throw new Error('ws down');
    if (mode === 'empty') return { data: [] };
    if (mode === 'null') return null;
    if (mode === 'string') throw 'boom';
    return [{ user_id: 1 }];
  };
  assert.equal(await h.ctx.assertGroupMember(300, 1), '无法获取群 300 的成员列表：ws down');
  mode = 'empty';
  assert.equal(await h.ctx.assertGroupMember(300, 1), '群 300 的成员列表为空，无法校验拍一拍目标');
  mode = 'null';
  assert.equal(await h.ctx.assertGroupMember(300, 1), '群 300 的成员列表为空，无法校验拍一拍目标');
  mode = 'string';
  assert.equal(await h.ctx.assertGroupMember(300, 1), '无法获取群 300 的成员列表：boom');
  mode = 'ok';
  assert.equal(await h.ctx.assertGroupMember(300, 1), null);
  assert.equal(h.calls.getGroupMemberList.length, 5, '失败与空列表都不缓存，每次都会重查');
  assert.equal(h.ctx.groupMemberIdsCache.size, 1);
});

test('assertGroupMember: 超过 50 个群时只清理超过 10 分钟的旧群缓存', async () => {
  const h = createHarness();
  h.api.getGroupMemberList = async () => [{ user_id: 1 }];
  for (let g = 1; g <= 50; g++) await h.ctx.assertGroupMember(g, 1);
  assert.equal(h.ctx.groupMemberIdsCache.size, 50);
  h.advance(10 * 60 * 1000); // 恰好 10 分钟：不满足 > 10 分钟，不清理旧条目
  await h.ctx.assertGroupMember(51, 1);
  assert.equal(h.ctx.groupMemberIdsCache.size, 51);
  h.advance(1);
  await h.ctx.assertGroupMember(52, 1);
  assert.equal(h.ctx.groupMemberIdsCache.has('1'), false);
  assert.equal(h.ctx.groupMemberIdsCache.has('50'), false);
  assert.equal(h.ctx.groupMemberIdsCache.has('51'), true, '仅 1ms 龄的群 51 应保留');
  assert.equal(h.ctx.groupMemberIdsCache.has('52'), true);
  assert.equal(h.ctx.groupMemberIdsCache.size, 2);
});

test('resolveGroupMemberName: 精确查询优先、card > nickname、5 分钟缓存与群隔离', async () => {
  const h = createHarness();
  h.api.getGroupMemberInfo = async (gid, uid) => ({ card: uid === 7 ? '群名片七' : '', nickname: '昵称' });
  assert.equal(await h.ctx.resolveGroupMemberName('100', '7'), '群名片七');
  assert.deepEqual(h.calls.getGroupMemberInfo, [[100, 7]]);
  assert.equal(h.calls.getGroupMemberList.length, 0);
  h.advance(299_999);
  assert.equal(await h.ctx.resolveGroupMemberName(100, 7), '群名片七');
  assert.equal(h.calls.getGroupMemberInfo.length, 1);
  h.advance(1); // 恰好 300000ms：原逻辑为 < TTL 才命中
  assert.equal(await h.ctx.resolveGroupMemberName(100, 7), '群名片七');
  assert.equal(h.calls.getGroupMemberInfo.length, 2);
  // card 为空时取 nickname
  assert.equal(await h.ctx.resolveGroupMemberName(100, '8'), '昵称');
  // 同一个 userId 在不同群不能复用 name 缓存
  assert.equal(await h.ctx.resolveGroupMemberName(200, '7'), '群名片七');
  assert.equal(h.calls.getGroupMemberInfo.length, 4);
  assert.deepEqual(h.calls.getGroupMemberInfo.slice(-2), [[100, 8], [200, 7]]);
});

test('resolveGroupMemberName: info 抛错/为空时回退整群列表并缓存整组，彻底失败返回 null', async () => {
  const h = createHarness();
  h.api.getGroupMemberInfo = async () => { throw new Error('unsupported'); };
  h.api.getGroupMemberList = async () => ({ data: [
    { user_id: 11, card: '十一', nickname: 'n11' },
    { user_id: 12, card: '', nickname: '十二昵称' },
    { user_id: 13, nickname: '' },
  ] });
  assert.equal(await h.ctx.resolveGroupMemberName(100, 11), '十一');
  assert.equal(h.calls.getGroupMemberList.length, 1);
  assert.equal(h.ctx.groupMemberNameCache.get('100:11').name, '十一');
  assert.equal(h.ctx.groupMemberNameCache.get('100:12').name, '十二昵称');
  assert.equal(h.ctx.groupMemberNameCache.has('100:13'), false, '无名字的成员不写缓存');
  // 整组列表回填后，第二个成员命中缓存，不再查 info/list
  assert.equal(await h.ctx.resolveGroupMemberName(100, 12), '十二昵称');
  assert.equal(h.calls.getGroupMemberList.length, 1);
  assert.equal(h.calls.getGroupMemberInfo.length, 1, '成员 12 已由整组回填命中缓存，info 不再调用');
  // 无名成员与不在群的成员：都不缓存负结果，下次重新查询
  assert.equal(await h.ctx.resolveGroupMemberName(100, 13), null);
  assert.equal(h.calls.getGroupMemberList.length, 2);
  assert.equal(await h.ctx.resolveGroupMemberName(100, 99), null);
  const before = h.calls.getGroupMemberList.length;
  assert.equal(await h.ctx.resolveGroupMemberName(100, 99), null);
  assert.equal(h.calls.getGroupMemberList.length, before + 1);

  // info 正常返回但为空对象也走回退
  const h2 = createHarness();
  h2.api.getGroupMemberInfo = async () => ({});
  h2.api.getGroupMemberList = async () => [{ user_id: 21, card: '二一' }];
  assert.equal(await h2.ctx.resolveGroupMemberName(300, '21'), '二一');
  assert.equal(h2.calls.getGroupMemberList.length, 1);

  // info 与 list 都失败 → null，且不抛异常
  const h3 = createHarness();
  h3.api.getGroupMemberInfo = async () => { throw new Error('net'); };
  h3.api.getGroupMemberList = async () => { throw new Error('net'); };
  assert.equal(await h3.ctx.resolveGroupMemberName(400, 1), null);
  assert.equal(h3.ctx.groupMemberNameCache.size, 0);
});

test('pruneGroupMemberNameCache: 超 2000 条丢最旧、超 5 分钟过期清理', async () => {
  const h = createHarness();
  h.api.getGroupMemberInfo = async () => null;
  h.api.getGroupMemberList = async () => Array.from({ length: 2001 }, (_, i) => ({ user_id: i + 1, nickname: `成员${i + 1}` }));
  // 回填 2001 条后立即裁剪到 2000 条：最旧的第 1 条被淘汰，所以这次查询反而取不到名字（保留原逻辑）
  assert.equal(await h.ctx.resolveGroupMemberName(500, '1'), null);
  assert.equal(h.ctx.groupMemberNameCache.size, 2000);
  assert.equal(h.ctx.groupMemberNameCache.has('500:1'), false);
  assert.equal(h.ctx.groupMemberNameCache.has('500:2'), true);
  assert.equal(h.ctx.groupMemberNameCache.get('500:2001').name, '成员2001');
  h.advance(5 * 60 * 1000 + 1);
  h.ctx.pruneGroupMemberNameCache();
  assert.equal(h.ctx.groupMemberNameCache.size, 0);
});

test('resolveReplyInfo: 群引用成功、sender 优先级、@ 名称解析、200 字截断与 10 分钟成功缓存', async () => {
  const h = createHarness();
  let raw = {
    group_id: 100,
    sender: { card: '甲的名片', nickname: '甲', user_id: 1001 },
    message: [
      { type: 'reply', data: { id: '55' } },
      { type: 'text', data: { text: '你好' } },
      { type: 'at', data: { qq: '2002' } },
      { type: 'image', data: {} },
    ],
  };
  h.api.getGroupMemberInfo = async (gid, uid) => ({ card: uid === 2002 ? '被at的人' : '', nickname: 'x' });
  h.api.getMessage = async () => raw;
  const info = await h.ctx.resolveReplyInfo('group', '100', 123);
  assert.deepEqual(info, { sender: '甲的名片', text: '你好@被at的人[图片]', userId: '1001' });
  assert.deepEqual(h.calls.getMessage, [123]);
  assert.ok(h.calls.recalledChecks.some(([k, r]) => k === 'group:100' && r === '123'), '撤回判断用 convKey(kind,convId) + String(messageId)');
  const segCall = h.calls.segmentCalls[0];
  assert.equal(segCall.options.includeReply, false);
  assert.equal(typeof segCall.options.resolveAtName, 'function');
  assert.deepEqual(h.calls.getGroupMemberInfo, [[100, 2002]], '@ 解析走 resolveGroupMemberName 的精确查询');
  h.advance(599_999);
  assert.deepEqual(await h.ctx.resolveReplyInfo('group', '100', 123), info);
  assert.equal(h.calls.getMessage.length, 1, '成功结果在 10 分钟内命中缓存');
  h.advance(1); // 恰好 600000ms：原逻辑 < TTL 才命中，过期重查
  raw = { group_id: 100, sender: { card: '', nickname: '乙', user_id: 1002 }, message: [{ type: 'text', data: { text: '新内容' } }] };
  const refreshed = await h.ctx.resolveReplyInfo('group', '100', 123);
  assert.deepEqual(refreshed, { sender: '乙', text: '新内容', userId: '1002' });
  assert.equal(h.calls.getMessage.length, 2);
  // 200 字截断；无 card/nickname 时 sender 回退 sender.user_id
  raw = { group_id: 100, sender: { user_id: 1 }, message: [{ type: 'text', data: { text: '长'.repeat(260) } }] };
  const long = await h.ctx.resolveReplyInfo('group', '100', 124);
  assert.equal(long.text.length, 200);
  assert.equal(long.text, '长'.repeat(200));
  assert.equal(long.sender, '1');
  assert.equal(long.userId, '1');
});

test('resolveReplyInfo: 失败/空结果只负缓存 5 秒，非法 id 不请求网关', async () => {
  const h = createHarness();
  let mode = 'throw';
  h.api.getMessage = async () => {
    if (mode === 'throw') throw new Error('网关超时');
    if (mode === 'null') return null;
    return { group_id: 100, sender: { nickname: '恢复' }, user_id: 5, message: [{ type: 'text', data: { text: '好了' } }] };
  };
  assert.equal(await h.ctx.resolveReplyInfo('group', 100, 200), null);
  assert.deepEqual(h.calls.log.at(-1), ['解析引用消息失败:', '网关超时']);
  assert.equal(h.ctx.replyInfoCache.get('group:100:200').info, null);
  h.advance(4_999);
  assert.equal(await h.ctx.resolveReplyInfo('group', 100, 200), null);
  assert.equal(h.calls.getMessage.length, 1, '负缓存期内不重试');
  h.advance(1); // 恰好 5000ms：负缓存到期
  mode = 'null';
  assert.equal(await h.ctx.resolveReplyInfo('group', 100, 200), null);
  assert.equal(h.calls.getMessage.length, 2);
  h.advance(4_999);
  assert.equal(await h.ctx.resolveReplyInfo('group', 100, 200), null);
  assert.equal(h.calls.getMessage.length, 2);
  h.advance(1);
  mode = 'ok';
  const info = await h.ctx.resolveReplyInfo('group', 100, 200);
  assert.deepEqual(info, { sender: '恢复', text: '好了', userId: '5' });
  assert.equal(h.calls.getMessage.length, 3);
  // 超出安全整数：只记日志并负缓存，不调用网关
  assert.equal(await h.ctx.resolveReplyInfo('group', 100, '9007199254740993'), null);
  assert.equal(h.calls.getMessage.length, 3);
  assert.deepEqual(h.calls.log.at(-1), ['引用消息 id 超出安全整数范围，拒绝解析: 9007199254740993']);
  assert.equal(h.ctx.replyInfoCache.get('group:100:9007199254740993').info, null);
  h.advance(4_999);
  assert.equal(await h.ctx.resolveReplyInfo('group', 100, '9007199254740993'), null);
  assert.equal(h.calls.log.length, 2, '负缓存命中时不重复记日志');
  assert.equal(h.ctx.replyInfoCache.get('group:100:9007199254740993').info, null);
});

test('resolveReplyInfo: 群归属不符/缺失拒绝并短缓存，不同群互不串缓存', async () => {
  const h = createHarness();
  const replies = new Map([
    ['301', { group_id: 100, sender: { nickname: 'A' }, message: [] }],
    ['302', { group_id: 200, sender: { nickname: 'B' }, message: [] }],
    ['303', { sender: { nickname: '无归属' }, message: [] }],
  ]);
  h.api.getMessage = async (id) => replies.get(String(id));
  // 群 100 查 302：raw 属于群 200 → 拒绝
  assert.equal(await h.ctx.resolveReplyInfo('group', '100', 302), null);
  assert.equal(h.ctx.replyInfoCache.get('group:100:302').info, null);
  // 群 200 查 302：成功，不受群 100 负缓存影响
  assert.deepEqual(await h.ctx.resolveReplyInfo('group', '200', 302), { sender: 'B', text: '', userId: null });
  assert.equal(h.calls.getMessage.length, 2);
  // 缺 group_id/groupId 视为无法确认归属
  assert.equal(await h.ctx.resolveReplyInfo('group', '100', 303), null);
  // 群 100 查 301 成功
  assert.deepEqual(await h.ctx.resolveReplyInfo('group', 100, 301), { sender: 'A', text: '', userId: null });
  assert.equal(h.calls.getMessage.length, 4);
  // 负缓存期内重复拒绝不再请求网关
  assert.equal(await h.ctx.resolveReplyInfo('group', '100', 302), null);
  assert.equal(h.calls.getMessage.length, 4);
  // 群 200 的成功缓存命中
  assert.deepEqual(await h.ctx.resolveReplyInfo('group', '200', 302), { sender: 'B', text: '', userId: null });
  assert.equal(h.calls.getMessage.length, 4);
  h.advance(5000); // 群 100:302 的 5 秒负缓存到期后重查（仍归属不符 → null）
  assert.equal(await h.ctx.resolveReplyInfo('group', '100', 302), null);
  assert.equal(h.calls.getMessage.length, 5);
});

test('私聊缓存按机器人身份分开，身份切换后重新解析引用', async () => {
  const h = createHarness();
  h.api.getMessage = async () => ({ user_id: 9999, message: '旧机器人' });
  assert.equal((await h.ctx.resolveReplyInfo('private', 5001, 42, 9999)).text, '旧机器人');
  assert.equal(await h.ctx.resolveReplyInfo('private', 5001, 42, 8888), null);
  assert.equal(await h.ctx.resolveReplyInfo('private', 5001, 42), null);
  h.api.getMessage = async () => ({ user_id: 5001, message: '对方发的内容' });
  assert.equal((await h.ctx.resolveReplyInfo('private', 5001, 42, 7777)).text, '对方发的内容');
  assert.equal(h.ctx.clearReplyInfoForConversation('private', 5001), 4, '清理覆盖所有账号身份缓存');
  assert.equal(h.ctx.clearReplyInfoForConversation('private', 5001), 0);
});

test('resolveReplyInfo: 私聊归属（对方/自己、禁群消息、缺失发送者、camelCase 差异）', async () => {
  const h = createHarness();
  const replies = new Map([
    ['401', { user_id: 5001, sender: { nickname: '好友' }, message: [{ type: 'text', data: { text: 'hi' } }] }],
    ['402', { sender: { user_id: 9999, nickname: '机器人自己' }, message: [] }],
    ['403', { group_id: 77, user_id: 5001, sender: { nickname: '群消息' }, message: [] }],
    ['404', { sender: {}, message: [] }],
    ['405', { userId: '5001', sender: { card: '', nickname: 'camelUser' }, message: [] }],
    ['406', { user_id: 7000, sender: { nickname: '其他用户' }, message: [] }],
    ['407', { user_id: 5001, message: [] }],
  ]);
  h.api.getMessage = async (id) => replies.get(String(id));
  // 对方发来的私聊消息成功；私聊 resolveAtName 为 null
  assert.deepEqual(await h.ctx.resolveReplyInfo('private', 5001, 401), { sender: '好友', text: 'hi', userId: '5001' });
  assert.equal(h.calls.segmentCalls.at(-1).options.resolveAtName, null);
  // 机器人自己发的（sender.user_id === selfId）允许
  assert.deepEqual(await h.ctx.resolveReplyInfo('private', '5001', 402, 9999), { sender: '机器人自己', text: '', userId: '9999' });
  // 带群归属的 raw 不能当私聊消息读
  assert.equal(await h.ctx.resolveReplyInfo('private', 5001, 403), null);
  // 没有任何发送者字段 → 拒绝
  assert.equal(await h.ctx.resolveReplyInfo('private', 5001, 404), null);
  // raw.userId 只参与归属校验；senderUserId 仍按原逻辑 raw.sender.user_id ?? raw.user_id（不含 raw.userId）
  assert.deepEqual(await h.ctx.resolveReplyInfo('private', '5001', 405), { sender: 'camelUser', text: '', userId: null });
  // 其他用户且非 selfId → 拒绝
  assert.equal(await h.ctx.resolveReplyInfo('private', 5001, 406, 9999), null);
  // 没有 sender 对象时 sender 与 userId 都回退 raw.user_id
  assert.deepEqual(await h.ctx.resolveReplyInfo('private', 5001, 407), { sender: '5001', text: '', userId: '5001' });
});

test('resolveReplyInfo: 撤回守卫优先于缓存、请求返回后再判撤回、按会话清理正/负缓存不误伤他会话', async () => {
  const h = createHarness();
  const replies = new Map([
    [55, { group_id: 1, sender: { nickname: '甲', user_id: 11 }, message: [{ type: 'text', data: { text: '原文' } }] }],
    [66, null],
    [77, { group_id: 12, sender: { nickname: '十二群' }, message: [] }],
    [88, { group_id: 2, sender: { nickname: '二群' }, message: [] }],
    [99, { user_id: 1, sender: { nickname: '私聊' }, message: [] }],
  ]);
  h.api.getMessage = async (id) => replies.get(Number(id));
  assert.equal((await h.ctx.resolveReplyInfo('group', '1', 55)).text, '原文');
  assert.equal(await h.ctx.resolveReplyInfo('group', '1', 66), null);
  assert.equal((await h.ctx.resolveReplyInfo('group', '12', 77)).sender, '十二群');
  assert.equal((await h.ctx.resolveReplyInfo('group', '2', 88)).sender, '二群');
  assert.equal((await h.ctx.resolveReplyInfo('private', '1', 99)).sender, '私聊');
  assert.equal(h.calls.getMessage.length, 5);
  assert.equal(h.ctx.replyInfoCache.size, 5);
  // 撤回标记先于缓存判断：命中正缓存也直接返回 null，且不请求网关
  h.markRecalled('group', '1', 55);
  assert.equal(await h.ctx.resolveReplyInfo('group', '1', 55), null);
  assert.equal(h.calls.getMessage.length, 5);
  // 桥接 handleRecallNotice 的等价动作：按 canonical 会话 key 清理（正缓存 55 + 负缓存 66）
  assert.equal(h.ctx.clearReplyInfoForConversation('group:1'), 2);
  assert.equal(h.ctx.replyInfoCache.has('group:1:55'), false);
  assert.equal(h.ctx.replyInfoCache.has('group:1:66'), false);
  // 前缀隔离：group:1 不误伤 group:12 / group:2 / private:1
  assert.equal(h.ctx.replyInfoCache.has('group:12:77'), true);
  assert.equal(h.ctx.replyInfoCache.has('group:2:88'), true);
  assert.equal(h.ctx.replyInfoCache.has('private:1:99'), true);
  // 两参数形式清理 group:12
  assert.equal(h.ctx.clearReplyInfoForConversation('group', 12), 1);
  assert.equal(h.ctx.replyInfoCache.has('group:12:77'), false);
  assert.equal(h.ctx.clearReplyInfoForConversation('group:12'), 0);
  assert.equal(h.ctx.clearReplyInfoForConversation(''), 0);
  // 清掉旧缓存并解除撤回标记后重新请求网关，拿到新内容
  h.unmarkRecalled('group', '1', 55);
  replies.set(55, { group_id: 1, sender: { nickname: '甲改名' }, message: [{ type: 'text', data: { text: '新原文' } }] });
  replies.set(66, { group_id: 1, sender: { nickname: '66恢复了' }, message: [] });
  assert.deepEqual(await h.ctx.resolveReplyInfo('group', '1', 55), { sender: '甲改名', text: '新原文', userId: null });
  assert.equal(h.calls.getMessage.length, 6);
  assert.deepEqual(await h.ctx.resolveReplyInfo('group', '1', 66), { sender: '66恢复了', text: '', userId: null });
  assert.equal(h.calls.getMessage.length, 7, '负缓存也被清理，66 重新可查');

  // 请求进行中发生撤回：getMessage 返回后再次判撤回 → null 且不写缓存
  const h2 = createHarness();
  let fetchCount = 0;
  h2.api.getMessage = async () => {
    fetchCount += 1;
    h2.markRecalled('group', '100', '500');
    return { group_id: 100, sender: { nickname: '撤回中' }, message: [] };
  };
  assert.equal(await h2.ctx.resolveReplyInfo('group', '100', 500), null);
  assert.equal(fetchCount, 1);
  assert.equal(h2.ctx.replyInfoCache.has('group:100:500'), false);
  h2.unmarkRecalled('group', '100', '500');
  h2.api.getMessage = async () => { fetchCount += 1; return { group_id: 100, sender: { nickname: '重查' }, message: [] }; };
  assert.equal((await h2.ctx.resolveReplyInfo('group', '100', 500)).sender, '重查');
  assert.equal(fetchCount, 2);
});

test('pruneReplyInfoCache: 超 1000 条时先清过期，再淘汰最旧一条；过期条目全部清理', async () => {
  const h = createHarness();
  h.api.getMessage = async () => ({ group_id: 100, sender: { nickname: 'n' }, message: [] });
  for (let i = 1; i <= 1001; i++) await h.ctx.resolveReplyInfo('group', '100', i);
  assert.equal(h.ctx.replyInfoCache.size, 1001);
  h.advance(1);
  // 本次进入时 size=1001 > 1000：未过期，按插入序淘汰最旧一条；随后写入第 1001 条（key 2000）
  await h.ctx.resolveReplyInfo('group', '100', 2000);
  assert.equal(h.ctx.replyInfoCache.size, 1001);
  assert.equal(h.ctx.replyInfoCache.has('group:100:1'), false);
  assert.equal(h.ctx.replyInfoCache.has('group:100:2'), true);
  assert.equal(h.ctx.replyInfoCache.has('group:100:2000'), true);
  // 全部过 10 分钟后再调用：过期条目全部删掉，只留新写入的 3000
  h.advance(10 * 60 * 1000 + 1);
  await h.ctx.resolveReplyInfo('group', '100', 3000);
  assert.equal(h.ctx.replyInfoCache.size, 1);
  assert.equal(h.ctx.replyInfoCache.has('group:100:3000'), true);
  assert.equal(h.ctx.replyInfoCache.has('group:100:2000'), false);
  assert.equal(h.ctx.replyInfoCache.has('group:100:2'), false);
});

test('resolveReplyTargetV2: 本地 seq 优先映射到真实 messageId 并采用远端引用信息', async () => {
  const h = createHarness();
  h.api.getMessage = async () => ({ group_id: 100, sender: { nickname: '原发送人', user_id: 42 }, message: [{ type: 'text', data: { text: '服务端原文' } }] });
  const st = { recentMessages: [
    { seq: 3, messageId: '9001', sender: '本地发送人', text: '本地文本', userId: '42', isSelf: false },
    { seq: 4, messageId: '9002', sender: '自己', text: '自己发的', isSelf: true },
    { seq: 5, messageId: '9003', recalled: true, sender: '被撤回', text: '不该出现' },
  ] };
  const r = await h.ctx.resolveReplyTargetV2(st, 'group', '100', ' 3 ');
  assert.deepEqual(r, { info: { sender: '原发送人', text: '服务端原文', userId: '42' }, messageId: '9001' });
  assert.deepEqual(h.calls.getMessage, [9001], 'seq=3 映射成真实 messageId=9001，不按 3 查网关');
  const r2 = await h.ctx.resolveReplyTargetV2(st, 'group', 100, 4);
  assert.equal(r2.messageId, '9002');
  assert.deepEqual(r2.info, { sender: '原发送人', text: '服务端原文', userId: '42' });
  assert.deepEqual(h.calls.getMessage, [9001, 9002]);
  // 本地命中的消息已撤回：直接 null，不访问网关
  assert.equal(await h.ctx.resolveReplyTargetV2(st, 'group', 100, '5'), null);
  assert.equal(h.calls.getMessage.length, 2);
});

test('resolveReplyTargetV2: 远端解析失败时回退本地字段（text||plain、200 字截断、isSelf userId 置空、保留 seq）', async () => {
  const h = createHarness();
  h.api.getMessage = async () => null;
  const st = { recentMessages: [
    { seq: 7, messageId: '7001', sender: '本地人', text: '', plain: '本'.repeat(230), userId: '88', isSelf: false },
    { seq: 8, messageId: '8001', sender: '她自己', text: '自己说的', userId: '77', isSelf: true },
    { seq: 10, messageId: '10001', sender: '无userId', text: '', plain: '', userId: undefined, isSelf: false },
  ] };
  const r = await h.ctx.resolveReplyTargetV2(st, 'group', 100, '7');
  assert.equal(r.messageId, '7001');
  assert.deepEqual(r.info, { sender: '本地人', text: '本'.repeat(200), userId: '88', messageId: '7001', seq: 7 });
  const r2 = await h.ctx.resolveReplyTargetV2(st, 'group', 100, 8);
  assert.equal(r2.messageId, '8001');
  assert.deepEqual(r2.info, { sender: '她自己', text: '自己说的', userId: null, messageId: '8001', seq: 8 });
  const r3 = await h.ctx.resolveReplyTargetV2(st, 'group', 100, '10');
  assert.deepEqual(r3.info, { sender: '无userId', text: '', userId: null, messageId: '10001', seq: 10 });
  assert.deepEqual(h.calls.getMessage, [7001, 8001, 10001]);
});

test('resolveReplyTargetV2: 直接按真实 messageId 解析、空引用返回 null、seq 与 messageId 同号的回退', async () => {
  const h = createHarness();
  h.api.getMessage = async (id) => String(id) === '333' ? null : { group_id: 100, sender: { card: '', nickname: '服务端', user_id: 7 }, message: [{ type: 'text', data: { text: '直查' } }] };
  const st = { recentMessages: [{ seq: 1, messageId: '111', sender: 'x', text: 'y' }] };
  const r = await h.ctx.resolveReplyTargetV2(st, 'group', '100', ' 222 ');
  assert.deepEqual(r, { info: { sender: '服务端', text: '直查', userId: '7' }, messageId: '222' });
  assert.deepEqual(h.calls.getMessage, [222]);
  // 没有 recentMessages 也能按真实 id 解析，第二次命中引用缓存
  assert.equal((await h.ctx.resolveReplyTargetV2(null, 'group', 100, ' 222 ')).messageId, '222');
  assert.equal(h.calls.getMessage.length, 1);
  // 空/纯空白/缺失引用直接 null，不访问网关
  for (const ref of ['', '   ', null, undefined]) {
    assert.equal(await h.ctx.resolveReplyTargetV2(st, 'group', 100, ref), null);
  }
  assert.equal(await h.ctx.resolveReplyTargetV2(st, 'group', 100, '333'), null);
  assert.deepEqual(h.calls.getMessage, [222, 333]);
  // 本地 seq 与 messageId 相同（'15'）：refStr 查询失败后按 realId 再查，负缓存命中只打一次网关，再回退本地
  const h3 = createHarness();
  h3.api.getMessage = async () => null;
  const st3 = { recentMessages: [{ seq: 15, messageId: '15', sender: '本地', text: '同号', userId: '5', isSelf: false }] };
  const r3 = await h3.ctx.resolveReplyTargetV2(st3, 'group', 100, '15');
  assert.equal(r3.messageId, '15');
  assert.deepEqual(r3.info, { sender: '本地', text: '同号', userId: '5', messageId: '15', seq: 15 });
  assert.deepEqual(h3.calls.getMessage, [15]);
});

test('quotedSenderIds: 只遍历 reply 段、按 userId 去重、忽略缺失 userId 与异常形态', async () => {
  const h = createHarness();
  const seen = [];
  const replies = { '1': { userId: 11 }, '2': { userId: '11' }, '3': { userId: null }, '4': null };
  const resolveReply = async (id) => { seen.push(id); return replies[id]; };
  const message = [
    { type: 'reply', data: { id: 1 } },
    { type: 'text', data: { text: 'x' } },
    { type: 'reply', data: { id: 2 } },
    { type: 'reply', data: { id: 3 } },
    { type: 'reply', data: { id: 4 } },
    { type: 'reply', data: { id: null } },
    { type: 'reply', data: {} },
    { type: 'reply' },
    { type: 'image', data: { id: 99 } },
  ];
  const senders = await h.ctx.quotedSenderIds(message, resolveReply);
  assert.ok(senders instanceof Set);
  assert.deepEqual([...senders], ['11']);
  assert.deepEqual(seen, ['1', '2', '3', '4']);
  // 非数组安全返回空集合，不再调用 resolveReply
  assert.deepEqual([...(await h.ctx.quotedSenderIds(null, resolveReply))], []);
  assert.deepEqual([...(await h.ctx.quotedSenderIds({ type: 'reply', data: { id: 1 } }, resolveReply))], []);
  assert.deepEqual(seen, ['1', '2', '3', '4']);
  // id=0 也算有效（!= null）
  assert.deepEqual([...(await h.ctx.quotedSenderIds([{ type: 'reply', data: { id: 0 } }], async () => ({ userId: '0' })))], ['0']);
  // 空消息/未传 resolveReply 也没有 reply 段可处理
  assert.deepEqual([...(await h.ctx.quotedSenderIds([], resolveReply))], []);
});

test('quotedSenderIds 与真实 resolveReplyInfo 组合：从引用段收集被引用者 userId', async () => {
  const h = createHarness();
  h.api.getMessage = async () => ({ group_id: 100, sender: { nickname: '被引用者', user_id: 555 }, message: [{ type: 'text', data: { text: 'x' } }] });
  const resolveReply = (id) => h.ctx.resolveReplyInfo('group', '100', id);
  const senders = await h.ctx.quotedSenderIds([
    { type: 'reply', data: { id: '42' } },
    { type: 'reply', data: { id: 42 } },
  ], resolveReply);
  assert.deepEqual([...senders], ['555']);
  assert.deepEqual(h.calls.getMessage, [42], 'String(42) 与 "42" 共用同一个引用缓存 key');
});


// ---- 并发/失效时序回归：解析引用期间撤回或清缓存，不得返回或写回旧正文 ----

test('resolveReplyInfo: getMessage 等待期间清缓存，进行中的结果作废且不写回', async () => {
  const h = createHarness();
  h.api.getMessage = () => new Promise((resolve) => { h.resolveGet = resolve; });
  const pending = h.ctx.resolveReplyInfo('group', '100', 601);
  assert.equal(h.calls.getMessage.length, 1);
  assert.equal(h.ctx.clearReplyInfoForConversation('group', 100), 0);
  h.resolveGet({ group_id: 100, sender: { nickname: '旧' }, message: [{ type: 'text', data: { text: '旧正文' } }] });
  assert.equal(await pending, null, '清缓存后不得返回清缓存前发起的结果');
  assert.equal(h.ctx.replyInfoCache.has('group:100:601'), false, '清缓存后不得把旧结果写回');

  h.api.getMessage = async () => ({ group_id: 100, sender: { nickname: '新' }, message: [{ type: 'text', data: { text: '新正文' } }] });
  const retried = await h.ctx.resolveReplyInfo('group', '100', 601);
  assert.equal(retried.text, '新正文');
  assert.equal(h.calls.getMessage.length, 2, '失效后重试必须重新请求网关');
  assert.equal(h.ctx.replyInfoCache.get('group:100:601').info.text, '新正文');
});

test('resolveReplyInfo: segmentsToText 等待期间撤回或清缓存，不得返回/写回旧正文', async () => {
  for (const action of ['recall', 'clear']) {
    const h = createHarness();
    const id = action === 'recall' ? 602 : 603;
    h.api.getMessage = async () => ({ group_id: 100, sender: { nickname: '旧' }, message: [{ type: 'text', data: { text: '旧正文' } }] });
    h.onSegmentsToText(async (segments, options, fallback) => {
      if (action === 'recall') h.markRecalled('group', '100', id);
      else h.ctx.clearReplyInfoForConversation('group', '100');
      return fallback();
    });
    assert.equal(await h.ctx.resolveReplyInfo('group', '100', id), null, action + ': 渲染等待期间失效后应返回 null');
    assert.equal(h.ctx.replyInfoCache.has('group:100:' + id), false, action + ': 渲染等待期间失效后不得写回缓存');

    if (action === 'recall') h.unmarkRecalled('group', '100', id);
    h.onSegmentsToText(null);
    h.api.getMessage = async () => ({ group_id: 100, sender: { nickname: '新' }, message: [{ type: 'text', data: { text: '新正文' } }] });
    const retried = await h.ctx.resolveReplyInfo('group', '100', id);
    assert.equal(retried.text, '新正文');
    assert.equal(h.calls.getMessage.length, 2, action + ': 重试必须重新请求网关');
  }
});

test('resolveReplyTargetV2: seq 本地兜底在撤回后不返回旧正文', async () => {
  const st = { recentMessages: [
    { seq: 3, messageId: '9001', sender: '本地旧', text: '旧兜底', userId: '42', isSelf: false },
  ] };

  // 已标记撤回的本地消息：远端失败时也不能用本地旧正文兜底
  const h0 = createHarness();
  h0.api.getMessage = async () => null;
  h0.markRecalled('group', '100', '9001');
  assert.equal(await h0.ctx.resolveReplyTargetV2(st, 'group', '100', '3'), null);
  assert.equal(h0.ctx.replyInfoCache.has('group:100:9001'), false);

  // getMessage 等待期间撤回：不得回退本地旧正文
  const h1 = createHarness();
  h1.api.getMessage = () => new Promise((resolve) => { h1.resolveGet = resolve; });
  const p1 = h1.ctx.resolveReplyTargetV2(st, 'group', '100', '3');
  assert.deepEqual(h1.calls.getMessage, [9001]);
  h1.markRecalled('group', '100', '9001');
  h1.resolveGet({ group_id: 100, sender: { nickname: '旧' }, message: [{ type: 'text', data: { text: '旧正文' } }] });
  assert.equal(await p1, null);
  assert.equal(h1.ctx.replyInfoCache.has('group:100:9001'), false);

  // segmentsToText 等待期间撤回：不得返回远端旧正文，也不得写缓存
  const h2 = createHarness();
  h2.api.getMessage = async () => ({ group_id: 100, sender: { nickname: '旧' }, message: [{ type: 'text', data: { text: '旧正文' } }] });
  h2.onSegmentsToText(async (segments, options, fallback) => {
    h2.markRecalled('group', '100', '9001');
    return fallback();
  });
  assert.equal(await h2.ctx.resolveReplyTargetV2(st, 'group', '100', '3'), null);
  assert.equal(h2.ctx.replyInfoCache.has('group:100:9001'), false);
});

test('resolveReplyTargetV2: seq 解析等待期间清缓存，不返回旧兜底也不写回缓存；重试拿新内容', async () => {
  const st = { recentMessages: [
    { seq: 3, messageId: '9001', sender: '本地旧', text: '旧兜底', userId: '42', isSelf: false },
  ] };
  for (const where of ['getMessage', 'segmentsToText']) {
    const h = createHarness();
    if (where === 'getMessage') {
      h.api.getMessage = () => new Promise((resolve) => { h.resolveGet = resolve; });
    } else {
      h.api.getMessage = async () => ({ group_id: 100, sender: { nickname: '旧' }, message: [{ type: 'text', data: { text: '旧正文' } }] });
      h.onSegmentsToText(async (segments, options, fallback) => {
        h.ctx.clearReplyInfoForConversation('group:100');
        return fallback();
      });
    }
    const pending = h.ctx.resolveReplyTargetV2(st, 'group', 100, '3');
    if (where === 'getMessage') {
      h.ctx.clearReplyInfoForConversation('group', '100');
      h.resolveGet({ group_id: 100, sender: { nickname: '旧' }, message: [{ type: 'text', data: { text: '旧正文' } }] });
    }
    assert.equal(await pending, null, where + ': 清缓存发生在解析中时不得返回旧内容');
    assert.equal(h.ctx.replyInfoCache.has('group:100:9001'), false, where + ': 清缓存发生在解析中时不得写回缓存');

    h.onSegmentsToText(null);
    h.api.getMessage = async () => ({ group_id: 100, sender: { nickname: '新' }, message: [{ type: 'text', data: { text: '新正文' } }] });
    const retried = await h.ctx.resolveReplyTargetV2(st, 'group', 100, '3');
    assert.equal(retried.messageId, '9001');
    assert.equal(retried.info.text, '新正文', where + ': 失效后重试应重新取到新正文');
    assert.equal(h.calls.getMessage.length, 2, where + ': 重试必须重新请求网关');
  }
});

test('异步并发写入遵守缓存上限，过期后释放旧条目', async () => {
  const h = createHarness();
  h.api.getMessage = async (id) => ({ group_id: 100, sender: { nickname: 'n' }, message: [{ type: 'text', data: { text: 't' + id } }] });
  const total = 1200;
  const results = await Promise.all(Array.from({ length: total }, (_, i) => h.ctx.resolveReplyInfo('group', '100', i + 1)));
  assert.equal(results.filter(Boolean).length, total);
  assert.equal(h.calls.segmentCalls.length, total, '1200 次 getMessage 均进入异步渲染等待');
  assert.ok(h.ctx.replyInfoCache.size <= 1001, '并发写入后缓存不得超过上限，实际 ' + h.ctx.replyInfoCache.size);
  assert.equal(h.ctx.replyInfoCache.size, 1001);
  assert.equal(h.ctx.replyInfoCache.has('group:100:1'), false, '最旧条目应被淘汰');
  assert.equal(h.ctx.replyInfoCache.has('group:100:199'), false, '超过上限后最旧的已完成条目应被淘汰');
  assert.equal(h.ctx.replyInfoCache.has('group:100:200'), true, '保留写入顺序最新的 1001 条');
  assert.equal(h.ctx.replyInfoCache.has('group:100:201'), true);
  assert.equal(h.ctx.replyInfoCache.has('group:100:1200'), true);

  h.advance(10 * 60 * 1000 + 1);
  const fresh = await h.ctx.resolveReplyInfo('group', '100', 5000);
  assert.equal(fresh.text, 't5000');
  assert.equal(h.calls.getMessage.length, total + 1);
  assert.equal(h.ctx.replyInfoCache.size, 1, '过期条目应在下一次解析时释放，只留下新条目');
  assert.equal(h.ctx.replyInfoCache.has('group:100:5000'), true);
  assert.equal(h.ctx.replyInfoCache.has('group:100:1200'), false);
});

test('pruneReplyInfoCache: 未超容量时也清理过期条目，不误删未过期条目', async () => {
  const h = createHarness();
  h.api.getMessage = async () => ({ group_id: 100, sender: { nickname: 'n' }, message: [] });
  await h.ctx.resolveReplyInfo('group', '100', 701);
  await h.ctx.resolveReplyInfo('group', '100', 702);
  assert.equal(h.ctx.replyInfoCache.size, 2);
  h.advance(10 * 60 * 1000 + 1);
  await h.ctx.resolveReplyInfo('group', '100', 703);
  assert.equal(h.ctx.replyInfoCache.has('group:100:701'), false);
  assert.equal(h.ctx.replyInfoCache.has('group:100:702'), false);
  assert.equal(h.ctx.replyInfoCache.has('group:100:703'), true);
  assert.equal(h.ctx.replyInfoCache.size, 1);
});
