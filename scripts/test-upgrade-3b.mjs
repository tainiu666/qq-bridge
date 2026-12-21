// 回合收集器离线行为回归测试（test-upgrade-3b）。
// 只导入纯模块 dsh-turn-collector.js，全部使用合成事件；不读配置/状态、不联网、不启动服务。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { createTurnCollector } = await import(pathToFileURL(path.join(ROOT, 'src/dsh-turn-collector.js')).href);

let failed = 0;
const check = (label, cond, extra = '') => {
  console.log(`${cond ? '✅' : '❌'} ${label}${extra ? ' — ' + extra : ''}`);
  if (!cond) failed += 1;
};
const textEvent = (turn, text, seq) => {
  const event = { type: 'assistant/message', data: { turn, message: { content: [{ type: 'text', text }] } } };
  if (seq !== undefined) event.seq = seq;
  return event;
};
const startEvent = (turn, seq) => {
  const event = { type: 'turn/start', data: { turn } };
  if (seq !== undefined) event.seq = seq;
  return event;
};
const endEvent = (turn, reason = { kind: 'completed' }) => ({ type: 'turn/end', data: { turn, reason } });

// 1. 基本回合与对外结构
{
  const c = createTurnCollector();
  const reason = { kind: 'completed' };
  check('start 返回 null', c.push(startEvent(7)) === null);
  check('has 归一数字键', c.has(7) && c.has('7') && c.size() === 1);
  c.push(textEvent('7', '你', 1));
  c.push(textEvent(7, '好', 2));
  const ended = c.push({ type: 'turn/end', data: { turn: 7, reason } });
  check('end 返回原始 turn 与 reason', ended?.turn === 7 && ended?.reason === reason && ended?.text === '你好', JSON.stringify(ended));
  check('end 后释放状态', !c.has(7) && c.size() === 0 && c.push(endEvent(7)) === null);
  c.push(textEvent(7, '迟到', 3));
  check('end 后迟到消息被忽略', c.size() === 0);
}

// 2. 重连同 turn 重复 start 不丢已收内容
{
  const c = createTurnCollector();
  c.push(startEvent(1));
  c.push(textEvent(1, '已收', 10));
  c.push(startEvent('1'));
  check('重复 start 后仍在跟踪', c.has('1') && c.size() === 1);
  c.push(textEvent(1, '继续', 11));
  const ended = c.push(endEvent('1'));
  check('重复 start 保留已收文本', ended?.text === '已收继续', JSON.stringify(ended));
}

// 3. 重复 assistant/message 按 stable seq 去重，重放不翻倍
{
  const c = createTurnCollector();
  c.push(startEvent(2));
  c.push(textEvent(2, '收到', 20));
  c.push(textEvent(2, '收到', 20));
  check('同 seq 重复消息被忽略', c.push(endEvent(2))?.text === '收到');

  // 重连快照：重复 start + 重放旧 seq + 新 seq
  const r = createTurnCollector();
  r.push(startEvent(5));
  r.push(textEvent(5, '已收', 30));
  r.push(startEvent(5));
  r.push(textEvent(5, '已收', 30));
  r.push(textEvent(5, '新', 31));
  check('重连重放旧 seq 不重复累加', r.push(endEvent(5))?.text === '已收新');
}

// 4. 不同 seq 的同文消息不误吞
{
  const c = createTurnCollector();
  c.push(startEvent(3));
  c.push(textEvent(3, '哈', 40));
  c.push(textEvent(3, '哈', 41));
  c.push(textEvent(3, '哈', '42'));
  check('不同 seq 同文全部保留', c.push(endEvent(3))?.text === '哈哈哈');

  const t = createTurnCollector();
  t.push(startEvent(4));
  t.push(textEvent(4, '甲', 1));
  t.push(textEvent(4, '乙', '1'));
  t.push(textEvent(4, '丙', 7));
  t.push(textEvent(4, '丁', '7'));
  check('数字 seq 与十进制字符串 seq 视为同一序号', t.push(endEvent(4))?.text === '甲丙');
}

// 5. 无 seq / 不可靠 seq 保留兼容行为
{
  const c = createTurnCollector();
  c.push(startEvent(6));
  c.push(textEvent(6, 'x'));
  c.push(textEvent(6, 'x'));
  c.push(textEvent(6, 'y', null));
  c.push(textEvent(6, 'y', undefined));
  c.push(textEvent(6, 'z', { bad: true }));
  c.push(textEvent(6, 'z', Number.NaN));
  c.push(textEvent(6, 'w', ''));
  c.push(textEvent(6, 'v', '   '));
  c.push(textEvent(6, 'v', '   '));
  c.push(textEvent(6, 'u', '\t\n'));
  c.push(textEvent(6, 'u', '\t\n'));
  c.push(textEvent(6, 'i', Infinity));
  c.push(textEvent(6, 'i', Infinity));
  c.push(textEvent(6, 'k', -Infinity));
  c.push(textEvent(6, 'k', -Infinity));
  check('无可靠 seq（含纯空白/非有限）时逐条追加', c.push(endEvent(6))?.text === 'xxyyzzwvvuuiikk');
}

// 6. end 后释放去重记录，同 turn 重新开始可重新收集
{
  const c = createTurnCollector();
  c.push(startEvent(8));
  c.push(textEvent(8, '旧', 80));
  c.push(endEvent(8));
  c.push(startEvent(8));
  c.push(textEvent(8, '新', 80));
  check('end 后同 seq 可在新回合重新收集', c.push(endEvent(8))?.text === '新');
}

// 7. 并发回合与混合数字/字符串键交错
{
  const c = createTurnCollector();
  c.push(startEvent(1));
  c.push(startEvent('2'));
  c.push(textEvent('1', 'A', 1));
  c.push(textEvent(2, 'B', 2));
  c.push(textEvent(1, 'a', 3));
  c.push(textEvent('2', 'b', 4));
  check('并发回合都在跟踪', c.size() === 2 && c.has(1) && c.has('2'));
  const e2 = c.push(endEvent(2));
  check('先结束回合 2 文本正确', e2?.turn === 2 && e2?.text === 'Bb', JSON.stringify(e2));
  check('回合 1 仍保留', c.size() === 1 && c.has('1') && !c.has('2'));
  const e1 = c.push(endEvent('1'));
  check('后结束回合 1 文本正确', e1?.turn === '1' && e1?.text === 'Aa', JSON.stringify(e1));
  check('全部结束清理干净', c.size() === 0);
}

// 8. 流式分块仍被忽略，多 text 块拼接、非 text 块忽略
{
  const c = createTurnCollector();
  c.push(startEvent(9));
  c.push({ type: 'assistant/chunk', data: { turn: 9, delta: '不应累加' }, seq: 90 });
  c.push({ type: 'assistant/message', data: { turn: 9, message: { content: [
    { type: 'text', text: '甲' }, { type: 'thinking', text: '思路' },
    { type: 'text', text: '乙' }, { type: 'text', text: 3 }, null,
  ] } }, seq: 91 });
  check('chunk 忽略且只拼 text 块', c.push(endEvent(9))?.text === '甲乙');
}

// 9. 异常事件不抛错
{
  const c = createTurnCollector();
  const weird = [null, undefined, 42, 'turn/start', [], {}, { type: 'unknown' },
    { type: 'turn/start' }, { type: 'turn/start', data: null },
    { type: 'assistant/message' }, { type: 'assistant/message', data: { turn: 1, message: null } },
    { type: 'assistant/message', data: { turn: 1, message: { content: { bad: true } } }, seq: 1 },
    { type: 'assistant/message', data: { turn: 1, message: { content: 'abc' } }, seq: 2 },
    { type: 'turn/end' }, { type: 'turn/end', data: null },
  ];
  let threw = false;
  try { for (const ev of weird) c.push(ev); } catch { threw = true; }
  check('异常/缺失字段事件不抛错', !threw);
  c.push(startEvent(1));
  c.push({ type: 'assistant/message', data: { turn: 1, message: null }, seq: 3 });
  c.push({ type: 'assistant/message', data: { turn: 1, message: { content: { bad: true } } }, seq: 4 });
  c.push({ type: 'assistant/message', data: { turn: 1, message: { content: 'abc' } }, seq: 5 });
  c.push({ type: 'assistant/message', data: { turn: 1, message: { content: [null, { type: 'text', text: 'ok' }] } }, seq: 6 });
  c.push({ type: 'assistant/message', data: { turn: 1, message: { content: [null, { type: 'text', text: 'ok' }] } }, seq: 6 });
  // 缺 content 的畸形消息不占去重键：同 seq 重放修复后必须能收集
  c.push({ type: 'assistant/message', data: { turn: 1, message: { role: 'assistant' } }, seq: 7 });
  c.push({ type: 'assistant/message', data: { turn: 1, message: undefined }, seq: 8 });
  c.push({ type: 'assistant/message', data: { turn: 1, message: { content: [null, { type: 'text', text: '修复7' }] } }, seq: 7 });
  c.push({ type: 'assistant/message', data: { turn: 1, message: { content: [null, { type: 'text', text: '修复8' }] } }, seq: 8 });
  check('畸形 message 缺 content 不占去重键且修复后可收', c.push(endEvent(1))?.text === 'ok修复7修复8');
  check('异常结束事件不残留状态', c.size() === 0);
}

// 10. 生产接入：dsh-client 保留原导出，实现来自纯模块（静态检查，避免加载其外部依赖）
{
  const source = fs.readFileSync(path.join(ROOT, 'src/dsh-client.js'), 'utf8');
  check('dsh-client 再导出 createTurnCollector', /export\s*\{[^}]*\bcreateTurnCollector\b[^}]*\}\s*from\s*['"]\.\/dsh-turn-collector\.js['"]/.test(source));
  check('dsh-client 不再内联收集器实现', !/export\s+function\s+createTurnCollector\b/.test(source));
  const turnsSource = fs.readFileSync(path.join(ROOT, 'src/message-turns.js'), 'utf8');
  check('message-turns 仍通过注入依赖使用 createTurnCollector', /createTurnCollector\s*,/.test(turnsSource) && /collector\s*=\s*createTurnCollector\(\)/.test(turnsSource));
}

console.log(failed === 0 ? '\n✅ 回合收集器升级回归通过（test-upgrade-3b）' : `\n❌ ${failed} 项失败`);
process.exit(failed === 0 ? 0 : 1);
