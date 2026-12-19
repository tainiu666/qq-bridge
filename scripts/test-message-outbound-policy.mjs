// 离线单测：仅使用 Node 内置模块与注入的假依赖，不启动服务、不联网、不读写真实运行状态。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMessageOutboundPolicy } from '../src/message-outbound-policy.js';

const DEFAULTS = {
  enabled: true,
  voiceGapMinMs: 6000,
  voiceGapMaxMs: 14000,
  sendGapMinMs: 1200,
  sendGapMaxMs: 3200,
  riskCooldownMs: 300000
};

function createHarness(options = {}) {
  const cfg = options.cfg ?? {};
  const clock = { t: options.start ?? 1000000 };
  const sleeps = [];
  const logs = [];
  const randomCalls = [];
  const randomValues = [...(options.randoms ?? [0.5])];
  const random = () => {
    const value = randomValues.length ? randomValues.shift() : 0.5;
    randomCalls.push(value);
    return value;
  };
  const policy = createMessageOutboundPolicy({
    cfg,
    now: () => clock.t,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock.t += ms;
    },
    random,
    log: (line) => logs.push(line),
    conversationKey: options.conversationKey ?? ((key) => String(key ?? ''))
  });
  return { policy, cfg, clock, sleeps, logs, randomCalls };
}

test('工厂返回原名接口，实例与复读历史相互隔离', () => {
  const h = createHarness();
  const { policy } = h;
  for (const name of [
    'qqPaceCfg', 'qqHttpPaceGate', 'qqNoteRiskReply', 'normalizeForDedupe',
    'levenshteinRatio', 'varyIfRepeated', 'rememberSentText', 'clear'
  ]) {
    assert.equal(typeof policy[name], 'function', name);
  }
  assert.ok(policy.recentSentTexts instanceof Map);
  assert.equal(policy.recentSentTexts.size, 0);

  policy.rememberSentText('group:1', '实例隔离的第一条消息。');
  assert.deepEqual(policy.recentSentTexts.get('group:1'), ['实例隔离的第一条消息']);

  const other = createHarness().policy;
  assert.equal(other.recentSentTexts.size, 0);
  assert.equal(
    other.varyIfRepeated('group:1', '实例隔离的第一条消息。', { commit: false }),
    '实例隔离的第一条消息。'
  );
});

test('qqPaceCfg 使用默认值、每次动态读取 cfg，并对非法值回退', () => {
  const h = createHarness({ cfg: {} });
  const { policy, cfg } = h;
  assert.deepEqual(policy.qqPaceCfg(), DEFAULTS);

  cfg.socialV2 = {
    qqPacing: {
      enabled: false,
      voiceGapMinMs: '7000',
      voiceGapMaxMs: 9000,
      sendGapMinMs: 1500,
      sendGapMaxMs: 2500,
      riskCooldownMs: 60000
    }
  };
  assert.deepEqual(policy.qqPaceCfg(), {
    enabled: false,
    voiceGapMinMs: 7000,
    voiceGapMaxMs: 9000,
    sendGapMinMs: 1500,
    sendGapMaxMs: 2500,
    riskCooldownMs: 60000
  });

  cfg.socialV2.qqPacing = {
    enabled: null,
    voiceGapMinMs: 0,
    voiceGapMaxMs: -1,
    sendGapMinMs: Number.NaN,
    sendGapMaxMs: undefined,
    riskCooldownMs: 0
  };
  assert.deepEqual(policy.qqPaceCfg(), { ...DEFAULTS, enabled: true });

  cfg.socialV2.qqPacing = { enabled: 0 };
  assert.equal(policy.qqPaceCfg().enabled, true);
  cfg.socialV2.qqPacing = { enabled: 'false' };
  assert.equal(policy.qqPaceCfg().enabled, true);
  cfg.socialV2.qqPacing = null;
  assert.deepEqual(policy.qqPaceCfg(), DEFAULTS);

  // 也支持 getter 形式：桥接后续即使重新赋值 cfg 变量，也能动态读到新配置。
  let liveCfg = {};
  const livePolicy = createMessageOutboundPolicy({
    cfg: () => liveCfg,
    now: () => 123456,
    sleep: async () => {},
    random: () => 0.5
  });
  assert.deepEqual(livePolicy.qqPaceCfg(), DEFAULTS);
  liveCfg = { socialV2: { qqPacing: { sendGapMinMs: 1234 } } };
  assert.equal(livePolicy.qqPaceCfg().sendGapMinMs, 1234);
});

test('禁用时不等待、不读取随机数；恢复后首条才建立时间戳', async () => {
  const h = createHarness({
    start: 5000,
    randoms: [0],
    cfg: { socialV2: { qqPacing: { enabled: false, sendGapMinMs: 1000, sendGapMaxMs: 2000 } } }
  });
  const { policy, cfg, clock, sleeps, logs, randomCalls } = h;

  await policy.qqHttpPaceGate([{ type: 'text' }]);
  await policy.qqHttpPaceGate([{ type: 'record' }]);
  assert.deepEqual(sleeps, []);
  assert.deepEqual(logs, []);
  assert.deepEqual(randomCalls, []);
  assert.equal(clock.t, 5000);

  cfg.socialV2.qqPacing.enabled = true;
  await policy.qqHttpPaceGate([{ type: 'record' }]);
  assert.deepEqual(sleeps, []);
  assert.equal(clock.t, 5000);
  assert.deepEqual(randomCalls, []);

  // 首条语音同时建立语音和通用参照点；同刻再发文本按文本间隔等待。
  await policy.qqHttpPaceGate([{ type: 'text' }]);
  assert.deepEqual(sleeps, [1000]);
  assert.equal(clock.t, 6000);
  assert.deepEqual(randomCalls, [0]);
  assert.deepEqual(logs, ['[风控] 节流：图片等 1.0s（间隔下限 1.0s）']);
});

test('通用发送节流：闭区间随机间隔、已等时间抵扣、等待后刷新时间戳', async () => {
  const h = createHarness({
    start: 10000,
    randoms: [0, 0.999999, 0.5, 0.5],
    cfg: { socialV2: { qqPacing: { sendGapMinMs: 1000, sendGapMaxMs: 2000 } } }
  });
  const { policy, cfg, clock, sleeps, logs, randomCalls } = h;

  await policy.qqHttpPaceGate([{ type: 'text' }]);
  assert.deepEqual(sleeps, []);
  assert.equal(clock.t, 10000);

  // 随机数 0 取闭区间下限 1000；第三条随机数 0.999999 取上限 2000。
  await policy.qqHttpPaceGate([{ type: 'text' }]);
  assert.equal(clock.t, 11000);
  await policy.qqHttpPaceGate([{ type: 'text' }]);
  assert.equal(clock.t, 13000);

  // 已经等待足够久：仍消费随机数，但不 sleep、不记节流日志，只刷新时间戳。
  clock.t += 2500; // 15500
  const logCountBefore = logs.length;
  await policy.qqHttpPaceGate([{ type: 'text' }]);
  assert.equal(clock.t, 15500);
  assert.equal(logs.length, logCountBefore);

  // 动态修改 cfg，下一次调用立刻采用新间隔。
  cfg.socialV2.qqPacing = { sendGapMinMs: 5000, sendGapMaxMs: 5000 };
  clock.t += 300; // 15800，距上次 300ms，新间隔 5000，实际再等 4700ms。
  await policy.qqHttpPaceGate([{ type: 'text' }]);
  assert.equal(clock.t, 20500);
  assert.deepEqual(sleeps, [1000, 2000, 4700]);
  assert.deepEqual(randomCalls, [0, 0.999999, 0.5, 0.5]);
  assert.deepEqual(logs, [
    '[风控] 节流：图片等 1.0s（间隔下限 1.0s）',
    '[风控] 节流：图片等 2.0s（间隔下限 2.0s）',
    '[风控] 节流：图片等 4.7s（间隔下限 5.0s）'
  ]);
});

test('语音使用独立间隔并同时推进通用时间戳；max 小于 min 时钳到 min', async () => {
  const h = createHarness({
    start: 20000,
    randoms: [0, 0, 0],
    cfg: { socialV2: { qqPacing: { voiceGapMinMs: 6000, voiceGapMaxMs: 14000, sendGapMinMs: 1200, sendGapMaxMs: 3200 } } }
  });
  const { policy, clock, sleeps, logs, randomCalls } = h;

  await policy.qqHttpPaceGate([{ type: 'text' }, { type: 'record' }]);
  assert.deepEqual(sleeps, []);
  assert.equal(clock.t, 20000);

  // 文本使用通用时间戳，语音首条已把它设为 20000；随机 0 取文本下限 1200。
  await policy.qqHttpPaceGate([{ type: 'text' }]);
  assert.equal(clock.t, 21200);

  // 语音引用自己的 20000，已过 1200，仍需等 6000-1200=4800。
  await policy.qqHttpPaceGate([{ type: 'record' }]);
  assert.equal(clock.t, 26000);

  // 立即再发语音：引用上一条语音 26000，等满 6000。
  await policy.qqHttpPaceGate([{ type: 'record' }]);
  assert.equal(clock.t, 32000);
  assert.deepEqual(sleeps, [1200, 4800, 6000]);
  assert.deepEqual(randomCalls, [0, 0, 0]);
  assert.deepEqual(logs, [
    '[风控] 节流：图片等 1.2s（间隔下限 1.2s）',
    '[风控] 节流：语音等 4.8s（间隔下限 6.0s）',
    '[风控] 节流：语音等 6.0s（间隔下限 6.0s）'
  ]);

  const clamped = createHarness({
    start: 30000,
    randoms: [0.999],
    cfg: { socialV2: { qqPacing: { sendGapMinMs: 2000, sendGapMaxMs: 500 } } }
  });
  await clamped.policy.qqHttpPaceGate([{ type: 'text' }]);
  await clamped.policy.qqHttpPaceGate([{ type: 'text' }]);
  assert.deepEqual(clamped.sleeps, [2000]);
  assert.deepEqual(clamped.randomCalls, [0.999]);
});

test('节流日志阈值严格为 waitMs > 800', async () => {
  const h = createHarness({
    start: 40000,
    cfg: { socialV2: { qqPacing: { sendGapMinMs: 800, sendGapMaxMs: 800 } } }
  });
  await h.policy.qqHttpPaceGate([{ type: 'text' }]);
  await h.policy.qqHttpPaceGate([{ type: 'text' }]);
  assert.deepEqual(h.sleeps, [800]);
  assert.deepEqual(h.logs, []);

  const h2 = createHarness({
    start: 40000,
    cfg: { socialV2: { qqPacing: { sendGapMinMs: 801, sendGapMaxMs: 801 } } }
  });
  await h2.policy.qqHttpPaceGate([{ type: 'text' }]);
  await h2.policy.qqHttpPaceGate([{ type: 'text' }]);
  assert.deepEqual(h2.sleeps, [801]);
  assert.deepEqual(h2.logs, ['[风控] 节流：图片等 0.8s（间隔下限 0.8s）']);
});

test('风控文案匹配、冷却等待、动态冷却时长及冷却结束后继续节流', async () => {
  const h = createHarness({
    start: 100000,
    randoms: [0, 0, 0],
    cfg: { socialV2: { qqPacing: { sendGapMinMs: 1000, sendGapMaxMs: 1000, riskCooldownMs: 60000 } } }
  });
  const { policy, cfg, clock, sleeps, logs, randomCalls } = h;

  assert.equal(policy.qqNoteRiskReply('普通回执'), false);
  assert.deepEqual(logs, []);
  assert.equal(policy.qqNoteRiskReply(null), false);
  assert.equal(policy.qqNoteRiskReply(undefined), false);

  assert.equal(policy.qqNoteRiskReply('操作频繁'), true);
  assert.equal(clock.t, 100000);
  assert.deepEqual(logs, ['[风控] 网关疑似风控：操作频繁 → 暂停发送 1 分钟']);

  clock.t = 105000; // 已进入冷却 5 秒，还需等 55000ms。
  await policy.qqHttpPaceGate([{ type: 'text' }]);
  assert.equal(clock.t, 160000);
  assert.deepEqual(sleeps, [55000]);
  assert.deepEqual(randomCalls, []);
  assert.equal(logs[1], '[风控] 冷却中，本条发送等 55s');

  // 冷却等待结束后是首条发送（建立通用时间戳 160000），再发一条按动态间隔等待。
  await policy.qqHttpPaceGate([{ type: 'text' }]);
  assert.equal(clock.t, 161000);
  assert.deepEqual(sleeps, [55000, 1000]);
  assert.deepEqual(randomCalls, [0]);
  assert.equal(logs[2], '[风控] 节流：图片等 1.0s（间隔下限 1.0s）');

  // 不重建策略，直接改 cfg 中的风控冷却时长，下一次记账立刻生效。
  cfg.socialV2.qqPacing.riskCooldownMs = 30000;
  assert.equal(policy.qqNoteRiskReply('TOO MANY REQUESTS'), true);
  assert.equal(logs.at(-1), '[风控] 网关疑似风控：TOO MANY REQUESTS → 暂停发送 1 分钟');

  clock.t = 171000; // 距 191000 还有 20000ms；距上次通用发送 10000ms，已超过间隔。
  await policy.qqHttpPaceGate([{ type: 'text' }]);
  assert.equal(clock.t, 191000);
  assert.deepEqual(sleeps, [55000, 1000, 20000]);
  assert.deepEqual(randomCalls, [0, 0]);
  assert.equal(logs.at(-1), '[风控] 冷却中，本条发送等 20s');

  // 冷却边界 now === qqRiskCooldownUntil 不再等待。
  assert.equal(policy.qqNoteRiskReply('rate limit'), true); // 直到 221000
  clock.t = 221000;
  const sleepCount = sleeps.length;
  await policy.qqHttpPaceGate([{ type: 'text' }]);
  assert.equal(clock.t, 221000);
  assert.equal(sleeps.length, sleepCount);
  assert.equal(logs.includes('[风控] 冷却中，本条发送等 0s'), false);
});

test('风控识别覆盖原正则，并能与禁用开关独立工作', async () => {
  const cases = [
    '风控', '操作频繁', '达到上限', 'too many requests', 'Rate limit',
    'limit reached', '发送失败', '内容敏感', '违规', 'send group message rejected', 'result=120',
    'RESULT=129'
  ];
  for (const message of cases) {
    const h = createHarness({ start: 1000 });
    assert.equal(h.policy.qqNoteRiskReply(message), true, message);
  }
  for (const message of ['', 'ok', 'result=12', 'result=130', 'sensitive?', null, undefined, 123]) {
    const h = createHarness({ start: 1000 });
    assert.equal(h.policy.qqNoteRiskReply(message), false, String(message));
    assert.deepEqual(h.logs, []);
  }

  const h = createHarness({
    start: 1000,
    cfg: { socialV2: { qqPacing: { enabled: false, riskCooldownMs: 5000 } } }
  });
  assert.equal(h.policy.qqNoteRiskReply('风控'), true);
  await h.policy.qqHttpPaceGate([{ type: 'text' }]);
  assert.deepEqual(h.sleeps, []);
  assert.equal(h.logs.length, 1); // 只有记账时的风控日志，没有 gate 日志。

  h.cfg.socialV2.qqPacing.enabled = true;
  await h.policy.qqHttpPaceGate([{ type: 'text' }]);
  assert.deepEqual(h.sleeps, [5000]);
  assert.equal(h.clock.t, 6000);
  assert.equal(h.logs[1], '[风控] 冷却中，本条发送等 5s');
});

test('归一化、相似度阈值与长文本短路保持原实现', () => {
  const { policy } = createHarness();

  assert.equal(policy.normalizeForDedupe(' 你好，世界！ Hello... '), '你好世界hello');
  assert.equal(policy.normalizeForDedupe('A\u3000B'), 'ab');
  assert.equal(policy.normalizeForDedupe('【甲】——乙（丙）～、；：“引号”‘单引’'), '甲乙丙引号单引');
  assert.equal(policy.normalizeForDedupe(null), '');
  assert.equal(policy.normalizeForDedupe(undefined), '');
  assert.equal(policy.normalizeForDedupe(1234), '1234');

  assert.equal(policy.levenshteinRatio('', 'abc'), 0);
  assert.equal(policy.levenshteinRatio('abc', 'abc'), 1);
  assert.equal(policy.levenshteinRatio('abc', 'xyz'), 0);
  // 8 字改 1 字：1 - 1/8 = 0.875 < 0.88。
  assert.equal(policy.levenshteinRatio('甲乙丙丁戊己庚辛', '甲乙丙丁戊己庚壬'), 0.875);
  // 9 字改 1 字：1 - 1/9 = 0.888... >= 0.88。
  assert.equal(policy.levenshteinRatio('甲乙丙丁戊己庚辛壬', '甲乙丙丁戊己庚辛癸'), 8 / 9);
  // 长度差超过 max(12, b.length * 0.5) 直接返回 0。
  assert.equal(policy.levenshteinRatio('12345678901234', '1'), 0);
  // 长度乘积超过 40000 时不精算，返回 0.5。
  assert.equal(policy.levenshteinRatio('a'.repeat(201), 'b'.repeat(201)), 0.5);

  policy.rememberSentText('group:1', '甲乙丙丁戊己庚辛');
  assert.equal(
    policy.varyIfRepeated('group:1', '甲乙丙丁戊己庚壬', { commit: false }),
    '甲乙丙丁戊己庚壬'
  );
  assert.equal(policy.recentSentTexts.get('group:1').length, 1);

  policy.rememberSentText('group:1', '甲乙丙丁戊己庚辛壬');
  policy.rememberSentText('group:1', '一二三四五六七八九');
  const h2 = createHarness({ randoms: [0, 0.9] });
  h2.policy.rememberSentText('group:1', '一二三四五六七八九');
  assert.equal(
    h2.policy.varyIfRepeated('group:1', '一二三四五六七八十', { commit: false }),
    '一二三四五六七八十～'
  );
  assert.deepEqual(h2.randomCalls, [0, 0.9]);
  assert.equal(h2.policy.recentSentTexts.get('group:1').length, 1);
});

test('变体改写：去尾标点、固定尾词与五档尾词、头词随机及前缀防重复', () => {
  const h = createHarness({ randoms: [0.99, 0, 0] });
  const original = '今天天气真不错！';
  h.policy.rememberSentText('group:1', original);
  const varied = h.policy.varyIfRepeated('group:1', original, { commit: false });
  assert.equal(varied, '欸，今天天气真不错，');
  assert.deepEqual(h.randomCalls, [0.99, 0, 0]);
  assert.deepEqual(h.logs, [
    '[去重] 近似重复已换说法：今天天气真不错！… → 欸，今天天气真不错，…'
  ]);
  assert.deepEqual(h.policy.recentSentTexts.get('group:1'), ['今天天气真不错']);

  const tails = ['～', '。', '…', '！', '，'];
  for (let i = 0; i < tails.length; i++) {
    const tailRng = i / tails.length + 0.01;
    const hTail = createHarness({ randoms: [tailRng, 0.9] });
    hTail.policy.rememberSentText('group:1', '相同的消息内容');
    assert.equal(
      hTail.policy.varyIfRepeated('group:1', '相同的消息内容！！！～ ', { commit: false }),
      '相同的消息内容' + tails[i],
      'tail ' + i
    );
    assert.deepEqual(hTail.randomCalls, [tailRng, 0.9]);
  }

  const heads = ['欸，', '嗯，', '啊，', '唔，', '呃，'];
  for (let i = 0; i < heads.length; i++) {
    const headRng = i / heads.length + 0.01;
    const hHead = createHarness({ randoms: [0.9, 0.1, headRng] });
    hHead.policy.rememberSentText('group:1', '原句内容够长了');
    assert.equal(
      hHead.policy.varyIfRepeated('group:1', '原句内容够长了。', { commit: false }),
      heads[i] + '原句内容够长了，'
    );
    assert.deepEqual(hHead.randomCalls, [0.9, 0.1, headRng]);
  }

  // 已经以语气词开头时不再加头，且 && 短路不再消费第三次随机数。
  const hPrefix = createHarness({ randoms: [0, 0] });
  hPrefix.policy.rememberSentText('group:1', '你好呀今天真开心');
  assert.equal(
    hPrefix.policy.varyIfRepeated('group:1', '欸，你好呀今天真开心', { commit: false }),
    '欸，你好呀今天真开心～'
  );
  assert.deepEqual(hPrefix.randomCalls, [0, 0]);
});

test('短文本不参与复读判定与记账；默认 commit=true 与显式 commit=false 语义保持', () => {
  const h = createHarness();
  const { policy } = h;
  assert.equal(policy.varyIfRepeated('group:1', '嗯嗯'), '嗯嗯');
  assert.equal(policy.varyIfRepeated('group:1', 'a b', { commit: true }), 'a b');
  policy.rememberSentText('group:1', 'abc');
  policy.rememberSentText('group:1', 'a b');
  assert.equal(policy.recentSentTexts.size, 0);
  assert.deepEqual(h.randomCalls, []);

  const hDefault = createHarness({ randoms: [0.9, 0.9] });
  assert.equal(
    hDefault.policy.varyIfRepeated('group:1', '默认提交的消息内容'),
    '默认提交的消息内容'
  );
  assert.deepEqual(hDefault.policy.recentSentTexts.get('group:1'), ['默认提交的消息内容']);
  assert.equal(
    hDefault.policy.varyIfRepeated('group:1', '默认提交的消息内容', { commit: false }),
    '默认提交的消息内容，'
  );
  assert.deepEqual(hDefault.randomCalls, [0.9, 0.9]);
  assert.deepEqual(hDefault.policy.recentSentTexts.get('group:1'), ['默认提交的消息内容']);
});

test('发送前预检不记账、失败重试不被误判，确认发送后才 rememberSentText', () => {
  const h = createHarness({ randoms: [0.5, 0.9, 0.5, 0.9, 0.9, 0.9] });
  const { policy } = h;
  const original = '今天天气真不错！';
  const norm = policy.normalizeForDedupe(original);

  // 首次发送：预检无历史不改写、不记账。
  assert.equal(policy.varyIfRepeated('group:1', original, { commit: false }), original);
  assert.equal(policy.recentSentTexts.size, 0);

  // 发送失败后重试：仍无历史，不会被误判为复读。
  assert.equal(policy.varyIfRepeated('group:1', original, { commit: false }), original);
  assert.equal(policy.recentSentTexts.size, 0);
  assert.deepEqual(h.randomCalls, []);

  // 确认发送成功，才写入历史。
  policy.rememberSentText('group:1', original);
  assert.deepEqual(policy.recentSentTexts.get('group:1'), [norm]);

  // 下一次发送预检命中复读并生成变体，但 commit:false 不改变历史。
  const variant = policy.varyIfRepeated('group:1', original, { commit: false });
  assert.equal(variant, '今天天气真不错…');
  assert.deepEqual(policy.recentSentTexts.get('group:1'), [norm]);

  // 这次发送失败，没有 rememberSentText。重试同一原文得到同一变体，历史仍只有原句。
  const retryVariant = policy.varyIfRepeated('group:1', original, { commit: false });
  assert.equal(retryVariant, '今天天气真不错…');
  assert.deepEqual(policy.recentSentTexts.get('group:1'), [norm]);
  assert.deepEqual(h.randomCalls, [0.5, 0.9, 0.5, 0.9]);

  // 发送成功后记账变体（归一化后与原文相同），此后历史包含成功记录的两条。
  policy.rememberSentText('group:1', retryVariant);
  assert.deepEqual(policy.recentSentTexts.get('group:1'), [norm, norm]);

  const nextVariant = policy.varyIfRepeated('group:1', original, { commit: false });
  assert.equal(nextVariant, '今天天气真不错，');
  assert.deepEqual(h.randomCalls, [0.5, 0.9, 0.5, 0.9, 0.9, 0.9]);
  assert.deepEqual(policy.recentSentTexts.get('group:1'), [norm, norm]);
});

test('会话隔离使用注入的 conversationKey 归一化，历史最多保留 12 条且可清空', () => {
  const bridgeLikeKey = (key) => {
    const raw = String(key ?? '').trim().replace(/[.#:~]guest$/i, '');
    const m = /^(group|private):(\d+)$/.exec(raw);
    return m ? m[1] + ':' + Number(m[2]) : String(key ?? '');
  };
  const h = createHarness({
    randoms: [0.9, 0.9, 0.9, 0.9],
    conversationKey: bridgeLikeKey
  });
  const { policy } = h;

  policy.rememberSentText('group:001', '群一的消息内容');
  assert.deepEqual([...policy.recentSentTexts.keys()], ['group:1']);
  assert.deepEqual(policy.recentSentTexts.get('group:1'), ['群一的消息内容']);

  // group:1.guest 与原群一封槽共享归一化后的会话 key。
  assert.equal(
    policy.varyIfRepeated('group:1.guest', '群一的消息内容', { commit: false }),
    '群一的消息内容，'
  );
  assert.equal(policy.varyIfRepeated('group:2', '群一的消息内容', { commit: false }), '群一的消息内容');
  assert.equal(policy.varyIfRepeated('private:1', '群一的消息内容', { commit: false }), '群一的消息内容');
  assert.deepEqual(policy.recentSentTexts.get('group:1'), ['群一的消息内容']);

  policy.rememberSentText('group:0002', '第二群的不同内容');
  assert.deepEqual(policy.recentSentTexts.get('group:2'), ['第二群的不同内容']);

  // 原 clear 等价入口：清空后同名文本不再被判重。
  policy.clear();
  assert.equal(policy.recentSentTexts.size, 0);
  assert.equal(policy.varyIfRepeated('group:1', '群一的消息内容', { commit: false }), '群一的消息内容');

  const historyPolicy = createHarness().policy;
  for (let i = 1; i <= 13; i++) {
    historyPolicy.rememberSentText('group:9', '第' + i + '条不同的消息');
  }
  const history = historyPolicy.recentSentTexts.get('group:9');
  assert.equal(history.length, 12);
  assert.equal(history[0], '第13条不同的消息');
  assert.equal(history[1], '第12条不同的消息');
  assert.equal(history.at(-1), '第2条不同的消息');
  assert.equal(history.includes('第1条不同的消息'), false);

  // 直接使用返回的 Map.clear() 也可清空。
  historyPolicy.recentSentTexts.clear();
  assert.equal(historyPolicy.recentSentTexts.size, 0);
});

// ── 并发节流与复读历史回收回归（离线虚拟时钟） ──────────────────────────────

/**
 * 可并发驱动的虚拟时钟夹具：sleep 不直接推进时钟，而是登记一个虚拟定时器，
 * 由测试在需要时统一推进到最早到期点并放行，从而真实交错多个 gate 调用。
 */
function createTimedHarness(options = {}) {
  const cfg = options.cfg ?? {};
  const clock = { t: options.start ?? 1000000 };
  const timers = [];
  const sleeps = [];
  const logs = [];
  const randomValues = [...(options.randoms ?? [0.5])];
  const randomCalls = [];
  const random = () => {
    const value = randomValues.length ? randomValues.shift() : 0.5;
    randomCalls.push(value);
    return value;
  };
  const sleep = (ms) => new Promise((resolve) => {
    sleeps.push(ms);
    timers.push({ at: clock.t + ms, resolve });
  });
  const policy = createMessageOutboundPolicy({
    cfg,
    now: () => clock.t,
    sleep,
    random,
    log: (line) => logs.push(line)
  });
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  async function advanceTo(target) {
    await flush();
    for (;;) {
      let earliest = Infinity;
      for (const timer of timers) {
        if (timer.at <= target && timer.at < earliest) earliest = timer.at;
      }
      if (earliest === Infinity) break;
      clock.t = Math.max(clock.t, earliest);
      const due = timers.filter((timer) => timer.at <= clock.t);
      for (const timer of due) timers.splice(timers.indexOf(timer), 1);
      for (const timer of due) timer.resolve();
      await flush();
    }
    if (target > clock.t) clock.t = target;
    await flush();
  }
  async function runAll() {
    await flush();
    while (timers.length) {
      let earliest = Infinity;
      for (const timer of timers) if (timer.at < earliest) earliest = timer.at;
      await advanceTo(earliest);
    }
    await flush();
  }
  return { policy, cfg, clock, timers, sleeps, logs, randomCalls, advanceTo, runAll };
}

test('并发节流：两个群同一时刻醒来同时发文字，按预约槽位依次放行', async () => {
  const start = 1_000_000;
  const h = createTimedHarness({
    start,
    randoms: [0.5, 0.5, 0.5],
    cfg: { socialV2: { qqPacing: { sendGapMinMs: 1200, sendGapMaxMs: 1200 } } }
  });

  // 先发一条建立通用参照点；随后两个群在同一虚拟时刻并发调用 gate。
  await h.policy.qqHttpPaceGate([{ type: 'text' }]);
  assert.equal(h.clock.t, start);

  const sent = [];
  const groupA = h.policy.qqHttpPaceGate([{ type: 'text' }]).then(() => sent.push(['group:A', h.clock.t]));
  const groupB = h.policy.qqHttpPaceGate([{ type: 'text' }]).then(() => sent.push(['group:B', h.clock.t]));
  await Promise.all([groupA, groupB, h.runAll()]);

  assert.deepEqual(sent, [['group:A', start + 1200], ['group:B', start + 2400]]);
  assert.ok(sent[1][1] - sent[0][1] >= 1200, '跨群并发文字的实际放行间隔不能小于配置间隔');
  assert.deepEqual(h.sleeps, [1200, 2400]);
});

test('并发节流：两个群同时发语音，语音预约槽位不穿透', async () => {
  const start = 2_000_000;
  const h = createTimedHarness({
    start,
    randoms: [0.5, 0.5, 0.5],
    cfg: { socialV2: { qqPacing: { voiceGapMinMs: 6000, voiceGapMaxMs: 6000, sendGapMinMs: 1200, sendGapMaxMs: 1200 } } }
  });

  await h.policy.qqHttpPaceGate([{ type: 'record' }]);
  await h.advanceTo(start + 1000);

  const sent = [];
  const groupA = h.policy.qqHttpPaceGate([{ type: 'record' }]).then(() => sent.push(['group:A', h.clock.t]));
  const groupB = h.policy.qqHttpPaceGate([{ type: 'record' }]).then(() => sent.push(['group:B', h.clock.t]));
  await Promise.all([groupA, groupB, h.runAll()]);

  assert.deepEqual(sent, [['group:A', start + 6000], ['group:B', start + 12000]]);
  assert.ok(sent[1][1] - sent[0][1] >= 6000, '跨群并发语音的实际放行间隔不能小于语音间隔');
  assert.deepEqual(h.sleeps, [5000, 11000]);
});

test('语音长等待不串到文字：语音预约期间的文字按自己的间隔独立放行', async () => {
  const start = 3_000_000;
  const h = createTimedHarness({
    start,
    randoms: [0.5, 0.5, 0.5, 0.5],
    cfg: { socialV2: { qqPacing: { voiceGapMinMs: 6000, voiceGapMaxMs: 6000, sendGapMinMs: 1200, sendGapMaxMs: 1200 } } }
  });

  // 首条语音同时建立语音和通用参照点（都在 start）。
  await h.policy.qqHttpPaceGate([{ type: 'record' }]);
  await h.advanceTo(start + 1000);

  const sent = [];
  const voice = h.policy.qqHttpPaceGate([{ type: 'record' }]).then(() => sent.push(['voice', h.clock.t]));
  const textA = h.policy.qqHttpPaceGate([{ type: 'text' }]).then(() => sent.push(['text:A', h.clock.t]));
  const textB = h.policy.qqHttpPaceGate([{ type: 'text' }]).then(() => sent.push(['text:B', h.clock.t]));
  await Promise.all([voice, textA, textB, h.runAll()]);

  // 文字 A 在 start+1200 放行（距首条语音刚满文字间隔），文字 B 在 start+2400；
  // 语音等到自己的 start+6000，文字没有跟着语音一起等到 6000 之后。
  assert.deepEqual(sent, [
    ['text:A', start + 1200],
    ['text:B', start + 2400],
    ['voice', start + 6000]
  ]);
  // sleeps 按调用发起顺序登记：语音先登记 5000，随后文字 A 200、文字 B 1400。
  assert.deepEqual(h.sleeps, [5000, 200, 1400]);

  // 语音真正发出后仍刷新通用参照点：此时再发文字要按文字间隔等待。
  const afterVoice = [];
  const textC = h.policy.qqHttpPaceGate([{ type: 'text' }]).then(() => afterVoice.push(h.clock.t));
  await Promise.all([textC, h.runAll()]);
  assert.deepEqual(afterVoice, [start + 7200]);
  assert.deepEqual(h.randomCalls, [0.5, 0.5, 0.5, 0.5]);
});

test('定时器延迟后同时到期，仍从实际放行时间起算下一条间隔', async () => {
  const h = createTimedHarness({ cfg: { socialV2: { qqPacing: { sendGapMinMs: 100, sendGapMaxMs: 100 } } } });
  const send = () => h.policy.qqHttpPaceGate([{ type: 'text' }]).then(() => h.clock.t);
  await send();
  const a = send();
  const b = send();
  h.clock.t += 400;
  await h.runAll();
  assert.equal((await b) - (await a), 100);
});

test('节流等待中收到新的冷却通知，已排队的消息也要等到冷却结束', async () => {
  const h = createTimedHarness({ start: 10000, cfg: { socialV2: { qqPacing: { riskCooldownMs: 60000 } } } });
  await h.policy.qqHttpPaceGate([]);
  const pending = h.policy.qqHttpPaceGate([]).then(() => h.clock.t);
  await h.advanceTo(10100);
  h.policy.qqNoteRiskReply('操作频繁');
  await h.runAll();
  assert.equal(await pending, 70100);
});

test('暂停冷却期间的并发调用：冷却后仍按槽位依次放行', async () => {
  const start = 4_000_000;
  const h = createTimedHarness({
    start,
    randoms: [0.5, 0.5, 0.5],
    cfg: { socialV2: { qqPacing: { sendGapMinMs: 1200, sendGapMaxMs: 1200, riskCooldownMs: 60000 } } }
  });

  await h.policy.qqHttpPaceGate([{ type: 'text' }]);
  assert.equal(h.policy.qqNoteRiskReply('操作频繁'), true);
  await h.advanceTo(start + 5000);

  const sent = [];
  const groupA = h.policy.qqHttpPaceGate([{ type: 'text' }]).then(() => sent.push(['group:A', h.clock.t]));
  const groupB = h.policy.qqHttpPaceGate([{ type: 'text' }]).then(() => sent.push(['group:B', h.clock.t]));
  await Promise.all([groupA, groupB, h.runAll()]);

  assert.deepEqual(sent, [['group:A', start + 60000], ['group:B', start + 61200]]);
  assert.deepEqual(h.sleeps, [55000, 55000, 1200]);
});

test('复读历史按现有 10 分钟去重时间窗回收不活跃会话，活跃会话续期保留', () => {
  const start = 5_000_000;
  const h = createHarness({ start });
  const { policy, clock } = h;
  const TTL = 10 * 60 * 1000;

  policy.rememberSentText('group:1', '不活跃会话的消息内容');
  policy.rememberSentText('group:2', '活跃会话的消息内容');
  clock.t = start + TTL - 1;
  assert.equal(policy.recentSentTexts.has('group:1'), true);
  policy.rememberSentText('group:2', '活跃会话的第二条内容'); // 活跃会话续期

  clock.t = start + TTL; // group:1 正好满窗；group:2 距最近发送仅 1ms
  policy.rememberSentText('group:3', '触发回收的新会话消息');

  assert.equal(policy.recentSentTexts.has('group:1'), false);
  assert.equal(policy.recentSentTexts.has('group:2'), true);
  assert.deepEqual(policy.recentSentTexts.get('group:2'), ['活跃会话的第二条内容', '活跃会话的消息内容']);
  assert.equal(policy.recentSentTexts.has('group:3'), true);

  // 过期后同一会话重新出现：旧历史已释放，不会把新消息拼成重复历史。
  policy.rememberSentText('group:1', '不活跃会话的消息内容');
  assert.deepEqual(policy.recentSentTexts.get('group:1'), ['不活跃会话的消息内容']);

  // clear 同时清空时间簿记，后续复用不受残留时间戳影响。
  policy.clear();
  assert.equal(policy.recentSentTexts.size, 0);
  policy.rememberSentText('group:2', '清空之后的新消息');
  assert.deepEqual(policy.recentSentTexts.get('group:2'), ['清空之后的新消息']);
});

test('过期会话在复读预检时不再命中旧历史，也不消耗随机数', () => {
  const start = 6_000_000;
  const h = createHarness({ start });
  const { policy, clock } = h;
  const original = '今天天气真不错！';

  policy.rememberSentText('group:1', original);
  clock.t = start + 10 * 60 * 1000;

  assert.equal(policy.varyIfRepeated('group:1', original, { commit: false }), original);
  assert.equal(policy.recentSentTexts.has('group:1'), false);
  assert.deepEqual(h.randomCalls, []);
});
