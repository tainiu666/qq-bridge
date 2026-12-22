// 情绪 v3 · 话题边界撤回 / 遗忘残留 / 语义回归（离线合成测试）
// 运行：node --test scripts/test-four-2c.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EPISODE_MAX_ITEMS,
  normalizeEpisodes,
  evolveEpisodes,
  updateTopicBoundary,
  forgetEpisode,
  recallEpisodes,
  editEpisode
} from '../src/emotion/episodes.js';
import { forgetEmotionMessage } from '../src/emotion/prompt.js';
import { analyzeMeaning } from '../src/emotion/semantics.js';

const T0 = 1766200000000;
const MIN = 60000;
const HOUR = 3600000;

function lockedManualState(count = EPISODE_MAX_ITEMS) {
  return normalizeEpisodes({
    items: Array.from({ length: count }, (_, i) => ({
      id: 'm' + i, type: 'manual', summary: '手工' + i, at: T0,
      messageId: '', importance: 0.5, resolved: true, pinned: false, locked: true
    })),
    updatedAt: T0, seq: 1, lastFollowedAt: 0
  }, T0);
}

test('normalizeEpisodes 旧记录：干净状态不多字段，来源元数据缺省时照常兼容', () => {
  const clean = normalizeEpisodes(null, T0);
  assert.deepEqual(Object.keys(clean).sort(), ['items', 'lastFollowedAt', 'seq', 'updatedAt']);
  const legacy = normalizeEpisodes({
    items: [{ id: 'old-1', type: 'exam', summary: '聊到了考试的事', at: T0, messageId: 'B',
      importance: 0.5, resolved: false, pinned: false, locked: false, status: 'blocked' }],
    updatedAt: T0, seq: 1, lastFollowedAt: 0, muted: ['singing'], noFollow: true
  }, T0);
  assert.equal(legacy.items[0].status, 'blocked');
  assert.equal('blockedBy' in legacy, false);
  assert.equal('mutedBy' in legacy, false);
  assert.equal('noFollowBy' in legacy, false);
  const other = forgetEpisode(legacy, 'X');
  assert.equal(other.items.length, 1);
  assert.equal(other.items[0].status, 'blocked');
  assert.equal(other.noFollow, true);
  assert.deepEqual(other.muted, ['singing']);
  const own = forgetEpisode(legacy, 'B');
  assert.equal(own.items.length, 0);
  assert.equal(own.noFollow, true);
  assert.deepEqual(own.muted, ['singing']);
});

test('明确话题拒绝：撤回拒绝 A 恢复 B 条目；撤回 B 保留 A 的阻挡限制', () => {
  const s = evolveEpisodes(null, { text: '明天考试', at: T0, messageId: 'B' });
  assert.equal(s.items.length, 1);
  assert.equal(s.items[0].type, 'exam');
  assert.equal(s.items[0].status, 'pending');
  const id = s.items[0].id;
  const r = evolveEpisodes(s, { text: '别再提考试的事了', at: T0 + MIN, messageId: 'A' });
  assert.equal(r.items[0].status, 'blocked');
  assert.equal(r.items[0].messageId, 'B');
  assert.deepEqual(r.blockedBy[id], { by: ['A'], prev: 'pending' });
  const snap = JSON.stringify(r);
  const afterA = forgetEpisode(r, 'A');
  assert.equal(JSON.stringify(r), snap);
  assert.equal(afterA.items.length, 1);
  assert.equal(afterA.items[0].status, 'pending');
  assert.equal(afterA.items[0].messageId, 'B');
  assert.equal('blockedBy' in afterA, false);
  const afterB = forgetEpisode(r, 'B');
  assert.equal(afterB.items.length, 1);
  assert.equal(afterB.items[0].status, 'blocked');
  assert.equal(afterB.items[0].messageId, 'A');
  assert.deepEqual(afterB.blockedBy[id].by, ['A']);
  const end = forgetEpisode(afterB, 'A');
  assert.equal(end.items.length, 0);
  assert.equal('blockedBy' in end, false);
});

test('无话题拒绝走兜底路径：阻挡最近 B 条目；撤回兜底拒绝 R 恢复；撤回 B 保留 R 的限制', () => {
  const s = evolveEpisodes(null, { text: '明天考试', at: T0, messageId: 'B' });
  const id = s.items[0].id;
  const f = evolveEpisodes(s, { text: '别再问了', at: T0 + MIN, messageId: 'R' });
  assert.equal(f.items.length, 1);
  assert.equal(f.items[0].status, 'blocked');
  assert.deepEqual(f.blockedBy[id], { by: ['R'], prev: 'pending' });
  const afterR = forgetEpisode(f, 'R');
  assert.equal(afterR.items[0].status, 'pending');
  assert.equal('blockedBy' in afterR, false);
  const afterB = forgetEpisode(f, 'B');
  assert.equal(afterB.items.length, 1);
  assert.equal(afterB.items[0].status, 'blocked');
  assert.equal(afterB.items[0].messageId, 'R');
  assert.equal(forgetEpisode(afterB, 'R').items.length, 0);
  const fresh = evolveEpisodes(null, { text: '别再问了', at: T0, messageId: 'R' });
  assert.equal(fresh.items.length, 1);
  assert.equal(fresh.items[0].type, 'manual');
  assert.equal(fresh.items[0].status, 'blocked');
  assert.equal(fresh.items[0].summary, '明确说过不想再聊这个话题');
  assert.equal(forgetEpisode(fresh, 'R').items.length, 0);
});

test('撤回只解除本消息限制：多条拒绝叠加时逐条释放', () => {
  const s = evolveEpisodes(null, { text: '明天考试', at: T0, messageId: 'B' });
  const id = s.items[0].id;
  const r1 = evolveEpisodes(s, { text: '别再提考试的事了', at: T0 + MIN, messageId: 'A1' });
  const r2 = evolveEpisodes(r1, { text: '别再问考试的事了', at: T0 + 2 * MIN, messageId: 'A2' });
  assert.equal(r2.items[0].status, 'blocked');
  assert.deepEqual(r2.blockedBy[id], { by: ['A1', 'A2'], prev: 'pending' });
  const afterA1 = forgetEpisode(r2, 'A1');
  assert.equal(afterA1.items[0].status, 'blocked');
  assert.deepEqual(afterA1.blockedBy[id].by, ['A2']);
  const afterA2 = forgetEpisode(afterA1, 'A2');
  assert.equal(afterA2.items[0].status, 'pending');
  assert.equal('blockedBy' in afterA2, false);
  const afterB = forgetEpisode(r2, 'B');
  assert.equal(afterB.items[0].messageId, 'A1');
  assert.equal(afterB.items[0].status, 'blocked');
  const afterBA1 = forgetEpisode(afterB, 'A1');
  assert.equal(afterBA1.items[0].messageId, 'A2');
  assert.equal(afterBA1.items[0].status, 'blocked');
  assert.equal(forgetEpisode(afterBA1, 'A2').items.length, 0);
});

test('全局拒绝 noFollow：来源可撤回，别的消息与旧限制不误清，同意可解除', () => {
  const n = evolveEpisodes(null, { text: '以后别关心我的事了', at: T0, messageId: 'N' });
  assert.equal(n.noFollow, true);
  assert.deepEqual(n.noFollowBy, ['N']);
  const other = forgetEpisode(n, 'other');
  assert.equal(other.noFollow, true);
  assert.deepEqual(other.noFollowBy, ['N']);
  const cleared = forgetEpisode(n, 'N');
  assert.equal(cleared.noFollow, false);
  assert.equal('noFollowBy' in cleared, false);
  const n2 = evolveEpisodes(n, { text: '以后别关心我的事了', at: T0 + MIN, messageId: 'N2' });
  assert.equal(n2.noFollow, true);
  assert.deepEqual(n2.noFollowBy, ['N', 'N2']);
  const afterN = forgetEpisode(n2, 'N');
  assert.equal(afterN.noFollow, true);
  assert.deepEqual(afterN.noFollowBy, ['N2']);
  const consent = evolveEpisodes(n, { text: '还是可以继续关心我', at: T0 + MIN, messageId: 'C' });
  assert.equal(consent.noFollow, false);
  assert.equal('noFollowBy' in consent, false);
});

test('满额全是锁定/pinned：拒绝只写 muted 与来源；撤回该消息只清对应类型', () => {
  const pool = lockedManualState();
  const muted = evolveEpisodes(pool, { text: '别再提考试的事了', at: T0 + MIN, messageId: 'M' });
  assert.deepEqual(muted.muted, ['exam']);
  assert.deepEqual(muted.mutedBy, { exam: ['M'] });
  assert.equal(muted.items.length, EPISODE_MAX_ITEMS);
  assert.ok(muted.items.every((it) => it.locked && it.status === 'completed'));
  assert.deepEqual(forgetEpisode(muted, 'other').muted, ['exam']);
  const afterM = forgetEpisode(muted, 'M');
  assert.equal('muted' in afterM, false);
  assert.equal('mutedBy' in afterM, false);
  assert.equal(afterM.items.length, EPISODE_MAX_ITEMS);
  const muted2 = evolveEpisodes(muted, { text: '别再提考试的事了', at: T0 + 2 * MIN, messageId: 'M2' });
  assert.deepEqual(muted2.mutedBy, { exam: ['M', 'M2'] });
  const afterM1 = forgetEpisode(muted2, 'M');
  assert.deepEqual(afterM1.muted, ['exam']);
  assert.deepEqual(afterM1.mutedBy, { exam: ['M2'] });
  const afterM2 = forgetEpisode(afterM1, 'M2');
  assert.equal('muted' in afterM2, false);
  const consent = evolveEpisodes(muted, { text: '可以聊考试了', at: T0 + 2 * MIN, messageId: 'C' });
  assert.equal('muted' in consent, false);
  assert.equal('mutedBy' in consent, false);
  assert.equal(consent.items.length, EPISODE_MAX_ITEMS);
});

test('locked 保护：拒绝不改锁定条目，撤回不撤锁定条目也不误改其状态', () => {
  const s = evolveEpisodes(null, { text: '明天考试', at: T0, messageId: 'B' });
  const id = s.items[0].id;
  const locked = editEpisode(s, { action: 'edit', id, locked: true }, T0 + MIN);
  const r = evolveEpisodes(locked, { text: '别再提考试的事了', at: T0 + 2 * MIN, messageId: 'A' });
  const lockedIt = r.items.find((it) => it.id === id);
  assert.equal(lockedIt.status, 'pending');
  assert.equal(lockedIt.locked, true);
  assert.equal(lockedIt.messageId, 'B');
  assert.equal(r.items.length, 2);
  const marker = r.items.find((it) => it.id !== id);
  assert.equal(marker.status, 'blocked');
  assert.equal(marker.type, 'exam');
  assert.equal(marker.messageId, 'A');
  const afterA = forgetEpisode(r, 'A');
  assert.equal(afterA.items.length, 1);
  assert.equal(afterA.items[0].id, id);
  assert.equal(afterA.items[0].status, 'pending');
  const afterB = forgetEpisode(afterA, 'B');
  assert.equal(afterB.items.length, 1);
  assert.equal(afterB.items[0].id, id);
  assert.equal(afterB.items[0].locked, true);
  const blocked = evolveEpisodes(s, { text: '别再提考试的事了', at: T0 + MIN, messageId: 'A' });
  const lockedBlocked = editEpisode(blocked, { action: 'edit', id, locked: true }, T0 + 2 * MIN);
  const kept = forgetEpisode(lockedBlocked, 'A');
  assert.equal(kept.items[0].id, id);
  assert.equal(kept.items[0].status, 'blocked');
  assert.equal(kept.items[0].messageId, 'B');
});

test('updateTopicBoundary 独立处理拒绝，其他内容原样返回', () => {
  const exam = evolveEpisodes(null, { text: '明天考试', at: T0, messageId: 'B' });
  const refused = updateTopicBoundary(exam, { text: '别再提考试的事了', at: T0 + MIN, messageId: 'A' });
  assert.equal(refused.items[0].status, 'blocked');
  const fallback = updateTopicBoundary(exam, { text: '别再问了', at: T0 + MIN, messageId: 'A' });
  assert.equal(fallback.items[0].status, 'blocked');
  const untouched = updateTopicBoundary(refused, { text: '今天天气不错', at: T0 + 2 * MIN, messageId: 'Z' });
  assert.equal(untouched, refused);
  assert.equal(forgetEpisode(fallback, 'A').items[0].status, 'pending');
});

test('撤回拒绝后恢复召回，阻挡期间不召回，同意只解除对应话题', () => {
  const base = evolveEpisodes(null, { text: '明天考试', at: T0, messageId: 'B' });
  const blocked = evolveEpisodes(base, { text: '别再问了', at: T0 + MIN, messageId: 'R' });
  assert.equal(recallEpisodes(blocked, { text: '考试', at: T0 + 2 * MIN }), '');
  const restored = forgetEpisode(blocked, 'R');
  assert.equal(recallEpisodes(restored, { text: '考试', at: T0 + 2 * MIN }), '【经历提示】聊到了考试的事');
  assert.equal(recallEpisodes(restored, { text: '考试', at: T0 + 2 * MIN, proactive: true }).includes('【主动关心】'), true);
  const consent = evolveEpisodes(blocked, { text: '可以聊考试了', at: T0 + 2 * MIN, messageId: 'C' });
  assert.equal(consent.items[0].status, 'pending');
  assert.equal('blockedBy' in consent, false);
});

test('forgetEmotionMessage：清理该消息的 episodes/concern/strikes，保留锁定项、媒体限制与其他消息数据', () => {
  const ep = evolveEpisodes(null, { text: '以后别关心我的事了', at: T0, messageId: 'm1' });
  const store = {
    users: {
      u1: { convKey: 'group:1', episodes: ep, concern: { messageId: 'm1', at: T0 },
        strikes: [{ messageId: 'm1' }, { messageId: 'm2' }], mediaLimits: { sticker: true } },
      u2: { convKey: 'group:2', episodes: ep, concern: { messageId: 'm1', at: T0 } }
    },
    convs: { 'group:1': {} }
  };
  assert.equal(forgetEmotionMessage(store, 'group:1', 'm1'), true);
  assert.equal(store.users.u1.episodes.noFollow, false);
  assert.equal('noFollowBy' in store.users.u1.episodes, false);
  assert.equal(store.users.u1.concern, undefined);
  assert.deepEqual(store.users.u1.strikes, [{ messageId: 'm2' }]);
  assert.deepEqual(store.users.u1.mediaLimits, { sticker: true });
  assert.equal(store.users.u2.episodes.noFollow, true);
  assert.equal(store.users.u2.concern.messageId, 'm1');
  assert.equal(forgetEmotionMessage(store, 'group:1', 'm1'), false);
  assert.equal(forgetEmotionMessage(store, 'private:1', 'm1'), false);
  assert.equal(forgetEmotionMessage(store, 'group:1', ''), false);
  const base = evolveEpisodes(null, { text: '明天考试', at: T0, messageId: 'm3' });
  const locked = editEpisode(base, { action: 'edit', id: base.items[0].id, locked: true }, T0 + MIN);
  const store2 = { users: { u1: { convKey: 'group:1', episodes: locked } }, convs: { 'group:1': {} } };
  assert.equal(forgetEmotionMessage(store2, 'group:1', 'm3'), false);
  assert.equal(store2.users.u1.episodes.items.length, 1);
  assert.equal(store2.users.u1.episodes.items[0].locked, true);
});

test('语义：反讽与转述引用不当作真心正面评价', () => {
  const quoted = analyzeMeaning({ text: '她原话是“画得真难看”', targeted: true });
  assert.equal(quoted.text, '');
  assert.ok(quoted.reason.includes('转述/引用'));
  assert.equal(quoted.uncertain, false);
  const quotedPraise = analyzeMeaning({ text: '她说“你好可爱啊”', targeted: true });
  assert.equal(quotedPraise.text, '');
  assert.ok(quotedPraise.reason.includes('转述/引用'));
  const sarcasm = analyzeMeaning({ text: '画得真好，呵呵', targeted: true });
  assert.equal(sarcasm.text, '呵呵');
  assert.ok(sarcasm.reason.includes('反讽'));
  assert.ok(!sarcasm.text.includes('画得真好'));
  const quotedSarcasm = analyzeMeaning({ text: '“画得真好” 呵呵', targeted: true });
  assert.ok(quotedSarcasm.reason.includes('反讽'));
  assert.equal(quotedSarcasm.text, '');
  const reported = analyzeMeaning({ text: '他跟我说“别再问了”', targeted: true });
  assert.equal(reported.text, '他跟我说“别再问了”');
  assert.equal(reported.uncertain, false);
});

test('语义：直接批评保留作品负反馈，玩笑夸奖仍算正面', () => {
  const critique = analyzeMeaning({ text: '这张图画得不行，构图歪了，线条糊了', targeted: true });
  assert.equal(critique.text, '这张图画得不行，构图歪了，线条糊了');
  assert.ok(critique.reason.includes('保留作品反馈'));
  assert.equal(critique.uncertain, false);
  const singCritique = analyzeMeaning({ text: '你唱得真难听', targeted: true });
  assert.equal(singCritique.text, '你唱得真难听');
  assert.ok(!singCritique.reason.includes('反讽'));
  const realPraise = analyzeMeaning({ text: '这张图画得真好，配色很漂亮', targeted: true });
  assert.equal(realPraise.text, '这张图画得真好，配色很漂亮');
  assert.ok(realPraise.reason.includes('保留作品反馈'));
  const jokePraise = analyzeMeaning({ text: '我开玩笑的，你唱得真好', targeted: true });
  assert.equal(jokePraise.text, '我开玩笑的，你唱得真好');
  assert.ok(jokePraise.reason.includes('保留作品反馈'));
});

test('episodes 语义：反讽/引用不落正面夸奖，直接批评不伪造正反馈', () => {
  const pos = evolveEpisodes(null, { text: '你唱得真好听', at: T0, messageId: 's-pos' });
  assert.equal(pos.items.length, 1);
  assert.equal(pos.items[0].type, 'singing');
  assert.equal(pos.items[0].status, 'completed');
  assert.equal(pos.items[0].summary, '认真听了她唱歌并给了反馈');
  const neg = evolveEpisodes(null, { text: '你唱得真难听', at: T0, messageId: 's-neg' });
  assert.deepEqual(neg.items, []);
  const sarc = evolveEpisodes(null, { text: '唱完啦，唱得真好，呵呵', at: T0, messageId: 's-sarc' });
  assert.equal(sarc.items.length, 1);
  assert.equal(sarc.items[0].type, 'singing');
  assert.equal(sarc.items[0].status, 'pending');
  assert.equal(sarc.items[0].summary, '聊到了唱歌的事');
  const reported = evolveEpisodes(null, { text: '他原话是作品画得真好看', at: T0, messageId: 's-rep' });
  assert.deepEqual(reported.items, []);
  const heard = evolveEpisodes(null, { text: '听说作品画得真好看', at: T0, messageId: 's-hear' });
  assert.deepEqual(heard.items, []);
  const crit = evolveEpisodes(null, { text: '这张图画得真难看', at: T0, messageId: 's-crit' });
  assert.deepEqual(crit.items, []);
  const critWork = evolveEpisodes(null, { text: '作品画得真难看', at: T0, messageId: 's-crit2' });
  assert.equal(critWork.items.length, 1);
  assert.equal(critWork.items[0].type, 'creation');
  assert.equal(critWork.items[0].summary, '认真看了她的创作并给了反馈');
});

test('撤回无关消息不改写同群其他人的旧记录', () => {
  const episodes = { items: [{ messageId: 'original' }], noFollow: true };
  const user = { convKey: 'group:fixture', episodes };
  assert.equal(forgetEmotionMessage({ users: { user } }, user.convKey, 'another'), false);
  assert.equal(user.episodes, episodes);
});
