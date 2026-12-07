import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_ATTITUDE, clearAttitude, decayedScore, describeAttitude, detectDisrespect, detectSoothe,
  emptyAttitudeStore, listAttitude, normalizeAttitude, normalizeAttitudeStore,
  recordDisrespect, renderAttitudePrompt, sootheAttitude, tierOf
} from '../src/attitude.js';

const CFG = normalizeAttitude({ threshold: 3, strongThreshold: 6, decayDays: 7 });
const CONV = 'group:780075412';
const T0 = Date.UTC(2026, 9, 26, 12, 0, 0);
// 2026-10-30 起记仇先过「是不是冲她来的」这道闸（detectTargeting）：
// 不是冲她说的脏话一律不算她的账，所以这些 fixture 都要显式 addressedToSelf: true。

function fresh() {
  return emptyAttitudeStore();
}

test('重骂 2 分，轻骂 1 分，普通聊天 0 分', () => {
  assert.equal(detectDisrespect('傻逼').weight, 2);
  assert.equal(detectDisrespect('闭嘴').weight, 2);
  assert.equal(detectDisrespect('傻逼闭嘴').weight, 3, '一条消息最多 3 分，防止一句话刷穿阈值');
  assert.equal(detectDisrespect('别烦').weight, 1);
  assert.equal(detectDisrespect('你好笨啊').weight, 0);
  assert.equal(detectDisrespect('今天群里真热闹').weight, 0);
  assert.equal(detectDisrespect('').weight, 0);
});

test('软化词能抵消：不是骂人就不记账', () => {
  const r = detectDisrespect('你好可爱');
  assert.equal(r.weight, 0);
  const mixed = detectDisrespect('傻子，不过挺可爱的');
  assert.ok(mixed.weight >= 0 && mixed.weight <= 1, '混合语气只留一点分');
});

test('管理员永远豁免，不进名单', () => {
  const store = fresh();
  const out = recordDisrespect(store, { convKey: CONV, userId: '2861213709', name: '爸爸', text: '傻逼', isOwner: true, cfg: CFG, addressedToSelf: true, nowMs: T0 });
  assert.equal(out.changed, false);
  assert.equal(out.reason, 'owner-exempt');
  assert.equal(Object.keys(store.users).length, 0);
});

test('骂够次数就进档：介意 → 冷脸 → 记恨', () => {
  const store = fresh();
  let r = recordDisrespect(store, { convKey: CONV, userId: '111', name: '张三', text: '别烦', cfg: CFG, addressedToSelf: true, nowMs: T0 });
  assert.equal(r.tierAfter, 1);
  r = recordDisrespect(store, { convKey: CONV, userId: '111', name: '张三', text: '傻逼', cfg: CFG, addressedToSelf: true, nowMs: T0 + 1000 });
  assert.equal(r.tierAfter, 2);
  r = recordDisrespect(store, { convKey: CONV, userId: '111', name: '张三', text: '废物闭嘴', cfg: CFG, addressedToSelf: true, nowMs: T0 + 2000 });
  assert.equal(r.tierAfter, 3);
  assert.equal(r.entry.strikes.length, 3);
});

test('记仇有保质期：按天半衰', () => {
  assert.equal(decayedScore(8, T0, T0, 7), 8);
  assert.ok(Math.abs(decayedScore(8, T0, T0 + 7 * 86400000, 7) - 4) < 0.2);
  assert.ok(decayedScore(8, T0, T0 + 30 * 86400000, 7) < 1);
  assert.equal(tierOf(0.5, CFG), 0);
});

test('名单只认本会话，别群的记仇不会串场', () => {
  const store = fresh();
  recordDisrespect(store, { convKey: CONV, userId: '111', name: '张三', text: '傻逼', cfg: CFG, addressedToSelf: true, nowMs: T0 });
  recordDisrespect(store, { convKey: 'private:2861213709', userId: '222', name: '别人', text: '傻逼', cfg: CFG, addressedToSelf: true, nowMs: T0 });
  const list = listAttitude(store, CONV, { cfg: CFG, nowMs: T0 });
  assert.equal(list.length, 1);
  assert.equal(list[0].name, '张三');
});

test('提示词段落带上名字、档位和硬规矩；空名单返回空串', () => {
  const store = fresh();
  assert.equal(renderAttitudePrompt([], {}), '');
  recordDisrespect(store, { convKey: CONV, userId: '111', name: '张三', text: '傻逼闭嘴', cfg: CFG, addressedToSelf: true, nowMs: T0 });
  recordDisrespect(store, { convKey: CONV, userId: '111', name: '张三', text: '废物', cfg: CFG, addressedToSelf: true, nowMs: T0 + 1000 });
  recordDisrespect(store, { convKey: CONV, userId: '111', name: '张三', text: '垃圾', cfg: CFG, addressedToSelf: true, nowMs: T0 + 2000 });
  const text = renderAttitudePrompt(listAttitude(store, CONV, { cfg: CFG, nowMs: T0 + 3000 }), { ownerLabel: '管理员' });
  assert.ok(text.includes('张三'));
  assert.ok(text.includes('记恨') || text.includes('冷脸'));
  assert.ok(text.includes('不许撒娇'));
  assert.ok(text.includes('照旧'));
  assert.ok(!/^$/.test(text));
});

test('明确 @ 别人时，名字/第二人称不能替她认领；没有结构化收件人时兜底照旧', () => {
  const blocked = fresh();
  const blockedOut = recordDisrespect(blocked, {
    convKey: CONV, userId: '111', name: '张三', text: '欧鲸鲸你这傻逼',
    targetText: '@李四 欧鲸鲸你这傻逼', addressedToOther: true,
    cfg: CFG, nowMs: T0
  });
  assert.equal(blockedOut.changed, false);
  assert.equal(blockedOut.reason, 'not-targeted');
  assert.equal(Object.keys(blocked.users).length, 0);

  const implicit = fresh();
  const implicitOut = recordDisrespect(implicit, {
    convKey: CONV, userId: '111', name: '张三', text: '欧鲸鲸你这傻逼',
    cfg: CFG, nowMs: T0
  });
  assert.equal(implicitOut.changed, true, '没有 @ 别人时，原有的名字兜底仍要记账');
});

test('管理员可以按名字/QQ 号/全清赦免', () => {
  const store = fresh();
  for (const [id, name] of [['111', '张三'], ['222', '李四']]) {
    recordDisrespect(store, { convKey: CONV, userId: id, name, text: '傻逼', cfg: CFG, addressedToSelf: true, nowMs: T0 });
  }
  assert.equal(clearAttitude(store, CONV, '张三'), 1);
  assert.equal(listAttitude(store, CONV, { cfg: CFG, nowMs: T0 }).length, 1);
  assert.equal(clearAttitude(store, CONV, '222'), 1);
  assert.equal(clearAttitude(store, CONV, ''), 0);
});

test('人数上限：单个会话不会无限膨胀', () => {
  const store = fresh();
  const cfg = normalizeAttitude({ ...CFG, maxUsersPerSession: 3 });
  for (let i = 0; i < 6; i += 1) {
    recordDisrespect(store, { convKey: CONV, userId: String(100 + i), name: 'u' + i, text: '傻逼', cfg, addressedToSelf: true, nowMs: T0 + i });
  }
  const list = listAttitude(store, CONV, { cfg, nowMs: T0 + 10 });
  assert.ok(list.length <= 3, '应被裁到 3 人，实际 ' + list.length);
});

test('存档反序列化不炸，脏数据被洗干净', () => {
  const store = normalizeAttitudeStore({ users: { 'x::1': { score: 'NaN', strikes: 'bad' } } });
  assert.equal(Object.keys(store.users).length, 1);
  assert.equal(store.users['x::1'].score, 0);
  assert.deepEqual(store.users['x::1'].strikes, []);
  assert.deepEqual(normalizeAttitudeStore(null).users, {});
  assert.equal(normalizeAttitude({}).threshold, DEFAULT_ATTITUDE.threshold);
});

test('哄人判定：抱抱/别气了算，单个「抱」不算', () => {
  assert.equal(detectSoothe('抱抱，别生气了').soothe, true);
  assert.equal(detectSoothe('抱').soothe, false);
  assert.equal(detectSoothe('亲亲你').soothe, true);
  assert.equal(detectSoothe('今天天气不错').soothe, false);
  assert.equal(detectSoothe('原谅王五吧').target, '王五');
  assert.equal(detectSoothe('算了').soothe, true);
});

test('管理员一抱：分数顺下去一大半（记恨→介意）', () => {
  const store = fresh();
  recordDisrespect(store, { convKey: CONV, userId: '111', name: '张三', text: '傻逼', cfg: CFG, addressedToSelf: true, nowMs: T0 });
  recordDisrespect(store, { convKey: CONV, userId: '111', name: '张三', text: '废物', cfg: CFG, addressedToSelf: true, nowMs: T0 });
  recordDisrespect(store, { convKey: CONV, userId: '111', name: '张三', text: '垃圾', cfg: CFG, addressedToSelf: true, nowMs: T0 });
  const before = listAttitude(store, CONV, { cfg: CFG, nowMs: T0 })[0].score;
  const res = sootheAttitude(store, CONV, { cfg: CFG, nowMs: T0 });
  assert.ok(res.changed);
  const after = listAttitude(store, CONV, { cfg: CFG, nowMs: T0 })[0];
  assert.ok(after.score < before, '抱一下必须降分：' + before + '→' + after.score);
  assert.equal(after.score, 2.1, '6 分 ×0.35 = 2.1');
  assert.equal(after.tier, 1, '6 分被哄一下直接掉到介意档');
});

test('哄到 1 分以下就真的翻篇（从名单里消失）', () => {
  const store = fresh();
  recordDisrespect(store, { convKey: CONV, userId: '111', name: '张三', text: '笨', cfg: CFG, addressedToSelf: true, nowMs: T0 });
  recordDisrespect(store, { convKey: CONV, userId: '111', name: '张三', text: '丑', cfg: CFG, addressedToSelf: true, nowMs: T0 });
  sootheAttitude(store, CONV, { cfg: CFG, nowMs: T0 });
  assert.equal(listAttitude(store, CONV, { cfg: CFG, nowMs: T0 }).length, 0, '气全消了就不该再挂着');
});

test('点名原谅：只清那一个人，别人照样记着', () => {
  const store = fresh();
  for (const [id, name] of [['111', '张三'], ['222', '李四']]) {
    recordDisrespect(store, { convKey: CONV, userId: id, name, text: '傻逼', cfg: CFG, addressedToSelf: true, nowMs: T0 });
  }
  const res = sootheAttitude(store, CONV, { cfg: CFG, nowMs: T0, who: '张三' });
  assert.equal(res.affected.length, 1);
  assert.equal(listAttitude(store, CONV, { cfg: CFG, nowMs: T0 }).length, 1);
  assert.ok(listAttitude(store, CONV, { cfg: CFG, nowMs: T0 })[0].name === '李四');
});

test('记仇用独立 scoreAt：旧账不会被后来的好感/哄人刷新时钟', () => {
  const store = normalizeAttitudeStore({
    users: {
      'group:1::9': {
        convKey: 'group:1', userId: '9', name: '王五', score: 8,
        scoreAt: T0 - 7 * 86400000, lastAt: T0
      }
    }
  });
  const old = listAttitude(store, 'group:1', { cfg: CFG, nowMs: T0 });
  assert.equal(old.length, 1);
  assert.ok(Math.abs(old[0].score - 4) < 0.2, '衰减看 scoreAt，不看被好感刷新过的 lastAt：' + old[0].score);
  const legacy = normalizeAttitudeStore({
    users: { 'group:1::10': { convKey: 'group:1', userId: '10', name: '老档', score: 8, lastAt: T0 - 7 * 86400000 } }
  });
  const fallback = listAttitude(legacy, 'group:1', { cfg: CFG, nowMs: T0 });
  assert.ok(Math.abs(fallback[0].score - 4) < 0.2, '老记录没有 scoreAt 时用 lastAt 兜底：' + fallback[0].score);
  const beforeLastAt = legacy.users['group:1::10'].lastAt;
  sootheAttitude(legacy, 'group:1', { cfg: CFG, nowMs: T0 });
  assert.equal(legacy.users['group:1::10'].lastAt, beforeLastAt, '哄人只动 scoreAt，不给 lastAt 续命');
  assert.equal(legacy.users['group:1::10'].scoreAt, T0);
});

test('管理员清单文本能读', () => {
  const store = fresh();
  recordDisrespect(store, { convKey: CONV, userId: '111', name: '张三', text: '傻逼', cfg: CFG, addressedToSelf: true, nowMs: T0 });
  const text = describeAttitude(listAttitude(store, CONV, { cfg: CFG, nowMs: T0 }));
  assert.ok(text.includes('张三'));
  assert.ok(text.includes('111'));
  assert.ok(describeAttitude([]).includes('空的'));
});
