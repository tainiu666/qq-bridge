#!/usr/bin/env node
// 收尾「先等一轮再睡」文案与接线一致性守护（2026-11-14 二次修）。
//
// 沉睡前用 qq_wait_for_messages(purpose="messages") 按工具给出的观察窗口自行等一轮。
// 没等够就一直被挡回来（needWait=true），桥接不量安静窗口、不排队、没有任何兜底通道。
// 行为由 scripts/test-presleep-gate.mjs 实测（打真实 HTTP 端点），文案由本脚本守护。
// 本脚本断言：旧「不用自己等」话术不再复活、新口径确实写进实现和她能看到的所有文案。
//
// 用法：node scripts/check-presleep-copy.mjs   退出码 0=通过，1=有违规

import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');

const TARGETS = [
  'src/bridge.js',
  'dsh/agent-presets/qq-chat-v2/agent.cordis.yml',
  'dsh/agent-presets/qq-chat-v2-owner/agent.cordis.yml',
  'plugins/qq-agent-presets/presets/qq-chat-v2.patch.yml',
  'src/mcp-snowluma-safe.js',
  'config.json'
];

// 这些句子等于在教模型「不用等，桥接全包」——现行设计下都是错的。
const BANNED = [
  '安静够了立刻生效',
  '桥接自己会看最近',
  'queued=true',
  '桥接才兜底',
  '兜底期间',
  '桥接自动收尾',
  '不用自己等',
  '不用你等',
  '不用再调 qq_wait_for_messages',
  '不用补 qq_wait_for_messages',
  '不用补等',
  '桥接会把这次收尾排进内部队列',
  '默认 3 分钟',
  '180000＝3 分钟',
  '90000/300000'
];

const violations = [];
const warnings = [];

function plainOf(rel) {
  const abs = path.join(ROOT, rel);
  if (!fs.existsSync(abs)) { violations.push(rel + ': 文件不存在'); return ''; }
  return fs.readFileSync(abs, 'utf8').replaceAll('\\"', '"');
}

for (const rel of TARGETS) {
  const plain = plainOf(rel);
  if (!plain) continue;
  const lines = plain.split(/\r?\n/);
  for (const bad of BANNED) {
    lines.forEach((line, i) => {
      if (line.includes(bad)) violations.push(rel + ':' + (i + 1) + ' 出现旧话术「' + bad + '」');
    });
  }
  if (!plain.includes('qq_set_wake_config')) violations.push(rel + ': 缺收尾动作 qq_set_wake_config');
  if (!plain.includes('qq_wait_for_messages')) violations.push(rel + ': 缺等待动作 qq_wait_for_messages');
}

// 实现面：先等再收尾的零件必须在，缺一个就是「声明了没接线」。
const bridge = plainOf('src/bridge.js');
if (bridge) {
  for (const sym of ['needWait', 'queueAutoCloseV2', 'maybeAutoCloseV2', 'autoClosePending']) {
    if (!bridge.includes(sym)) violations.push('src/bridge.js: 缺零件 ' + sym);
  }
  if (!bridge.includes('needWait: true')) violations.push('src/bridge.js: 闸门必须仍用 needWait:true 挡回');
  // 兜底拆掉后，「她自己等满才放行」只能靠行为自测守住：这份脚本不许被删。
  const gateTestPath = path.join(ROOT, 'scripts', 'test-presleep-gate.mjs');
  if (!fs.existsSync(gateTestPath)) {
    violations.push('scripts/test-presleep-gate.mjs 不见了：收尾闸门自测是唯一能证明兜底没复活的东西');
  } else {
    const gt = fs.readFileSync(gateTestPath, 'utf8');
    for (const kw of ['needWait', 'autoClosePending', 'qq_wait_for_messages']) {
      if (!gt.includes(kw)) violations.push('scripts/test-presleep-gate.mjs 缺断言关键词 ' + kw);
    }
  }
  if (/queueAutoCloseV2\(st, key, '(markRead|wakeConfig)'/.test(bridge)) violations.push('src/bridge.js: 兜底排队调用又回来了（2026-11-14 四次修已拆除）');
  if (!bridge.includes('撤销排队')) violations.push('src/bridge.js: 新消息未撤销自动收尾排队');
  if (/桥接会把这次收尾排进内部队列/.test(bridge)) violations.push('src/bridge.js: 仍有「排进内部队列」旧话术');
}

// 阈值与文案必须同源：config.json 是权威值。
try {
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
  const ms = cfg?.socialV2?.wake?.preSleepWaitMs;
  if (ms !== undefined && (!Number.isFinite(ms) || ms < 0)) violations.push('config.json preSleepWaitMs 必须是非负毫秒数');
  const hint = String(cfg?.socialV2?.wake?.recommendedHint ?? '');
  if (!hint.includes('qq_wait_for_messages')) violations.push('config.json recommendedHint 未要求先等待');
  if (!hint.includes('needWait')) violations.push('config.json recommendedHint 未说明 needWait=true 的含义');
  // 【2026-11-14 二次修·主人点过名】控制台「唤醒推荐提示（给 AI 看的文字）」显示的就是这些
  // recommendedHint——它们散落在 socialV2.wake 以及每个会话槽里，改收尾口径时**必须全部同步**，
  // 漏一个控制台就还印着旧话术。这里递归把每个 recommendedHint 都查一遍。
  const hints = [];
  const walk = (node, at) => {
    if (!node || typeof node !== 'object') return;
    for (const [k, v] of Object.entries(node)) {
      if (k === 'recommendedHint' && typeof v === 'string') hints.push({ at: at + '.' + k, v });
      else if (v && typeof v === 'object') walk(v, at + '.' + k);
    }
  };
  walk(cfg, 'config');
  if (hints.length === 0) violations.push('config.json 里找不到任何 recommendedHint');
  for (const h of hints) {
    for (const bad of BANNED) {
      if (h.v.includes(bad)) violations.push(h.at + ' 出现旧话术「' + bad + '」');
    }
    const isWakeHint = h.at.includes('.wake.');
    if (isWakeHint && !h.v.includes('qq_set_wake_config')) violations.push(h.at + ': 缺收尾动作 qq_set_wake_config');
  }
  const wakeHint = hints.find((h) => h.at === 'config.socialV2.wake.recommendedHint');
  if (wakeHint && !wakeHint.v.includes('qq_wait_for_messages')) violations.push('config.socialV2.wake.recommendedHint 未要求先等待');
} catch (e) {
  violations.push('读取 config.json 失败：' + e.message);
}
const example = JSON.parse(plainOf('config.example.json'));
const suggestedDefault = Number(/preSleepWaitMs:\s*(\d+)/.exec(bridge)?.[1]);
if (example?.socialV2?.wake?.preSleepWaitMs !== suggestedDefault) {
  violations.push('示例配置与桥接的收尾观察默认值不一致');
}

if (warnings.length) {
  console.log('⚠ 警告：');
  for (const w of warnings) console.log('  - ' + w);
}

if (violations.length) {
  console.log('✗ 收尾文案/接线不一致（' + violations.length + ' 处）：');
  for (const v of violations) console.log('  - ' + v);
  process.exit(1);
}
console.log('✓ 收尾先等一轮：文案与接线一致（' + TARGETS.length + ' 个面）');
