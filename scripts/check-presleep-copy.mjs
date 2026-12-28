#!/usr/bin/env node
// 收尾「先等一轮再睡」文案与接线一致性守护（2026-11-14 二次修）。
//
// 沉睡前用 qq_wait_for_messages(purpose="messages") 按工具给出的观察窗口自行等一轮。
// 没等够就一直被挡回来（needWait=true），桥接不量安静窗口、不排队、没有任何兜底通道。
// 行为由 scripts/test-presleep-gate.mjs 实测（打真实 HTTP 端点），文案由本脚本守护。
// 2026-12-22：唤醒提示词已拆到 src/group-wake-prompt.js，新入口一并纳入文案面；
// config.json 里的旧 recommendedHint 是已知将改的旧提醒，不再当权威面依赖。
// 本脚本断言：旧「不用自己等」话术不再复活、新口径确实写进实现和她能看到的所有新文案。
//
// 用法：node scripts/check-presleep-copy.mjs   退出码 0=通过，1=有违规

import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');

const TARGETS = [
  'src/bridge.js',
  'src/bridge-config.js',
  'src/group-wake-prompt.js',
  'dsh/agent-presets/qq-chat-v2/agent.cordis.yml',
  'dsh/agent-presets/qq-chat-v2-owner/agent.cordis.yml',
  'plugins/qq-agent-presets/presets/qq-chat-v2.patch.yml',
  'src/mcp-snowluma-safe.js'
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

const allTargets = [];
for (const rel of TARGETS) {
  const plain = plainOf(rel);
  if (!plain) continue;
  allTargets.push(plain);
  const lines = plain.split(/\r?\n/);
  for (const bad of BANNED) {
    lines.forEach((line, i) => {
      if (line.includes(bad)) violations.push(rel + ':' + (i + 1) + ' 出现旧话术「' + bad + '」');
    });
  }
}
// 动作名可以分布在默认配置/唤醒提示词等多个文案面，整体必须覆盖两个入口动作。
const allCopy = allTargets.join('\n');
if (!allCopy.includes('qq_set_wake_config')) violations.push('文案面缺收尾动作 qq_set_wake_config');
if (!allCopy.includes('qq_wait_for_messages')) violations.push('文案面缺等待动作 qq_wait_for_messages');

// 实现面：先等再收尾的零件必须在，缺一个就是「声明了没接线」。
const bridge = plainOf('src/bridge.js');
const bridgeConfig = plainOf('src/bridge-config.js');
const promptPath = path.join(ROOT, 'src', 'group-wake-prompt.js');
const promptSrc = fs.existsSync(promptPath) ? fs.readFileSync(promptPath, 'utf8') : '';
if (bridge) {
  for (const sym of ['needWait', 'queueAutoCloseV2', 'maybeAutoCloseV2', 'autoClosePending']) {
    if (!bridge.includes(sym)) violations.push('src/bridge.js: 缺零件 ' + sym);
  }
  // 2026-12-22：闸门实现已拆到 group-wake.js（bridge 只做接线），needWait=true 的挡回语义
  // 在 mcp-snowluma-safe.js 与唤醒提示词里体现，逐面守住。
  if (!bridge.includes('preSleepWaitBlockedV2') || !bridge.includes('groupWakePolicy.preSleepWaitBlocked')) {
    violations.push('src/bridge.js: 沉睡前等待闸门接线不见（preSleepWaitBlockedV2）');
  }
  const safePath = path.join(ROOT, 'src', 'mcp-snowluma-safe.js');
  const safeSrc = fs.existsSync(safePath) ? fs.readFileSync(safePath, 'utf8') : '';
  if (!safeSrc.includes('body.needWait === true')) violations.push('src/mcp-snowluma-safe.js: 缺 needWait=true 挡回处理');
  if (!promptSrc.includes('needWait=true')) violations.push('src/group-wake-prompt.js: 唤醒提示词缺 needWait=true 含义');
  // 兜底拆掉后，「她自己等满才放行」只能靠行为自测守住：这份脚本不许被删。
  const gateTestPath = path.join(ROOT, 'scripts', 'test-presleep-gate.mjs');
  const offlineTestPath = path.join(ROOT, 'scripts', 'test-four-4g.mjs');
  const gateTest = fs.existsSync(gateTestPath) ? gateTestPath : (fs.existsSync(offlineTestPath) ? offlineTestPath : '');
  if (!gateTest) {
    violations.push('scripts/test-presleep-gate.mjs 不见了：收尾闸门自测是唯一能证明兜底没复活的东西');
  } else {
    const gt = fs.readFileSync(gateTest, 'utf8');
    for (const kw of ['needWait', 'autoClosePending', 'qq_wait_for_messages']) {
      if (!gt.includes(kw)) violations.push(path.basename(gateTest) + ' 缺断言关键词 ' + kw);
    }
  }
  if (/queueAutoCloseV2\(st, key, '(markRead|wakeConfig)'/.test(bridge)) violations.push('src/bridge.js: 兜底排队调用又回来了（2026-11-14 四次修已拆除）');
  if (!/function queueAutoCloseV2\(st\)\s*\{\s*if \(st\) delete st\.autoClosePending/.test(bridge)) {
    violations.push('src/bridge.js: 新消息未撤销自动收尾排队（queueAutoCloseV2 应清掉 autoClosePending）');
  }
  if (!/function maybeAutoCloseV2\(\)\s*\{\s*return false;?\s*\}/.test(bridge)) {
    violations.push('src/bridge.js: 自动收尾兜底 maybeAutoCloseV2 又回来了');
  }
  if (/桥接会把这次收尾排进内部队列/.test(bridge)) violations.push('src/bridge.js: 仍有「排进内部队列」旧话术');
}

// 新入口：src/group-wake-prompt.js 必须真的带「先等一轮」文案与收尾动作（旧提醒将改，不依赖它）。
if (promptSrc) {
  if (!promptSrc.includes('【收尾·先等一轮】')) violations.push('src/group-wake-prompt.js: 缺「先等一轮」收尾段');
  if (!promptSrc.includes('qq_wait_for_messages(purpose="messages"')) violations.push('src/group-wake-prompt.js: 沉睡前观察未要求 purpose="messages"');
  if (!promptSrc.includes('桥接不会替你等')) violations.push('src/group-wake-prompt.js: 未说明桥接不会代等/收尾');
}

// config.json / config.example.json 是运行时/示例配置，不在仓库快照里；存在时才核数值本身。
// 旧 recommendedHint（已知将改的旧提醒）不再作为权威文案来源。
const configPath = path.join(ROOT, 'config.json');
if (!process.argv.includes('--offline') && fs.existsSync(configPath)) {
  try {
    const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const ms = cfg?.socialV2?.wake?.preSleepWaitMs;
    if (ms !== undefined && (!Number.isFinite(ms) || ms < 0)) violations.push('config.json preSleepWaitMs 必须是非负毫秒数');
  } catch (e) {
    violations.push('读取 config.json 失败：' + e.message);
  }
}
const examplePath = path.join(ROOT, 'config.example.json');
if (fs.existsSync(examplePath)) {
  try {
    const example = JSON.parse(fs.readFileSync(examplePath, 'utf8'));
    const suggestedDefault = Number(/preSleepWaitMs:\s*(\d+)/.exec(bridgeConfig || bridge)?.[1]);
    if (Number.isFinite(suggestedDefault) && example?.socialV2?.wake?.preSleepWaitMs !== suggestedDefault) {
      violations.push('示例配置与桥接的收尾观察默认值不一致');
    }
  } catch (e) {
    violations.push('读取 config.example.json 失败：' + e.message);
  }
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
