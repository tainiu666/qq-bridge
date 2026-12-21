import test from 'node:test';
import assert from 'node:assert/strict';
import { appraise } from '../src/emotion/appraisal.js';

const cfg = { mode: 'default', silenceMinutes: 180, lateNightCooldownMin: 120 };
function ids(text) {
  const r = appraise({ text, isOwner: false, addressedToSelf: true, hour: 12, gapMinutes: 1 }, cfg, { affinity: 40 });
  return r.events.map((e) => e.id);
}
const ATTACK = ['insult', 'dirty_talk', 'rough_flirt', 'gossip', 'order', 'tool_use'];

test('直接寻址时吐槽语音/模型不算攻击', () => {
  for (const text of ['我讨厌你发语音', '你这个模型太垃圾了']) {
    const got = ids(text);
    assert.deepEqual(got.filter((id) => ATTACK.includes(id)), [], text);
  }
});

test('同句里的人身攻击照常扣分', () => {
  assert.ok(ids('我讨厌语音，你真蠢').includes('insult'));
  assert.ok(ids('你真蠢').includes('insult'));
  assert.ok(ids('我讨厌你').includes('insult'));
});

test('否定感谢不加分，替别人道谢仍算', () => {
  for (const text of ['不谢谢你', '我不感谢你']) {
    assert.ok(!ids(text).includes('thanks'), text);
  }
  assert.ok(ids('我替小明谢谢你').includes('thanks'));
  assert.ok(ids('谢谢').includes('thanks'));
});

test('第三人称的抱抱和转述的夸奖不加分', () => {
  assert.ok(!ids('他抱抱我').includes('hug'));
  assert.ok(!ids('你好可爱，这是小明说的').includes('praise'));
  assert.ok(!ids('小明说你好可爱').includes('praise'));
});

test('正向表达保持原样', () => {
  assert.ok(ids('抱抱').includes('hug'));
  assert.ok(ids('你好可爱').includes('praise'));
});
