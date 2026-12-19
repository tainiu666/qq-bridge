#!/usr/bin/env node
// test-all.mjs — 分层跑 scripts/ 下的 test-*.mjs
//
// 用法:
//   node scripts/test-all.mjs                 # 默认只跑 offline（无外网、无真实服务/配置/QQ 写入）
//   node scripts/test-all.mjs --online        # 额外跑可能访问外网的 online 用例
//   $env:QQ_BRIDGE_TEST_LIVE='1'; node scripts/test-all.mjs --live   # 额外跑会碰真实服务/状态的 live 用例（显式同意）
//   node scripts/test-all.mjs --list          # 只列当前层级会跑的清单（带 [offline]/[online]/[live] 标签）
//   node scripts/test-all.mjs --only voice    # 在当前层级里只跑名字含 voice 的
//   node scripts/test-all.mjs --skip mcp      # 排除名字含 mcp 的
//   node scripts/test-all.mjs --timeout 120   # 单个上限秒数（默认 240：test-audit 单独要跑 6~7 分钟）
//   node scripts/test-all.mjs --fail-fast     # 第一个失败就停
//   node scripts/test-all.mjs --json out.json # 额外存一份结果
// 退出码：0 全过 / 1 有失败或超时 / 2 --live 缺少显式同意
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

// 分层清单（保守原则：拿不准的宁可默认不跑，绝不静默碰正式环境）
// offline：只用夹具/临时目录/纯函数，不访问外网，不碰正式 3100/7799/QQ/DSH；runner 同时强制 QQ_BRIDGE_TEST_LIVE=0。
// online ：可能访问真实外网页面/搜索（只读为主，仍可能有速率限制或临时失败）。
// live   ：会读写真实服务或运行状态（必须显式 --live 且 QQ_BRIDGE_TEST_LIVE=1 才跑）。
const LIVE_TESTS = new Set([
  'test-console.mjs',            // 直接调用本机 3100，会操作真实配置/角色会话
  'test-video-frames.mjs',       // 无参数时读取真实 state/social-v2.json 并下载真实视频、写 state/test-video-grid.jpg
  'test-dsh-session-retire.mjs', // 真实 DSH 会话端到端，需要正在运行的 DSH
  'test-dsh-v2-wait.mjs',        // 真实 DSH 端到端：建 qq-chat-v2 会话并向 DSH 提问，需要运行中的 DSH 和 qq-chat-v2 预设
  'test-mcp-exec.mjs',           // 读取真实 config.json 并以 write 模式启动 @snowluma/mcp，调用真实 SnowLuma query_action
]);
const ONLINE_TESTS = new Set([
  'test-ego-structured.mjs',     // 真浏览器访问 douyin/bilibili 页面
  'test-ego-structured-edge.mjs',// 真浏览器访问 douyin 页面
  'test-mcp-web-search.mjs',     // 经 MCP 调用真实联网搜索/抓取
]);

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i === -1 ? def : (process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : true);
}

const TIMEOUT = Number(arg('timeout', 240)) * 1000;
const ONLY = arg('only', null);
const SKIP = arg('skip', null);
const FAIL_FAST = Boolean(arg('fail-fast', false));
const LIST = Boolean(arg('list', false));
const JSON_OUT = arg('json', null);
const WITH_LIVE = process.argv.includes('--live');
const WITH_ONLINE = process.argv.includes('--online') || WITH_LIVE;
const LIVE_CONSENT = process.env.QQ_BRIDGE_TEST_LIVE === '1';
if (WITH_LIVE && !LIVE_CONSENT) {
  console.error('--live 会跑触碰真实服务/运行状态的用例：确认后请显式设置 QQ_BRIDGE_TEST_LIVE=1 再执行。');
  process.exit(2);
}

if (process.env.QQB_TEST_ALL === '1' && !process.argv.includes('--allow-nested')) {
  console.error('检测到已经在 test-all 里了（QQB_TEST_ALL=1），拒绝再套一层：这会把每个测试都递归重跑一遍。');
  process.exit(0);
}

const tierOf = (f) => LIVE_TESTS.has(f) ? 'live' : (ONLINE_TESTS.has(f) ? 'online' : 'offline');
const allowedTier = (t) => t === 'offline' || (t === 'online' && WITH_ONLINE) || (t === 'live' && WITH_LIVE && LIVE_CONSENT);
const all = fs.readdirSync(path.join(ROOT, 'scripts'))
  .filter(f => /^test-.*\.mjs$/.test(f) && f !== 'test-all.mjs')
  .sort();
let files = all.filter(f => allowedTier(tierOf(f)));
const skippedByTier = all.length - files.length;
if (ONLY) files = files.filter(f => f.includes(String(ONLY)));
if (SKIP) files = files.filter(f => !f.includes(String(SKIP)));

if (!files.length) { console.error('没有匹配的 test-*.mjs（当前层级：' + (WITH_LIVE ? 'live' : WITH_ONLINE ? 'offline+online' : 'offline') + '）'); process.exit(1); }
if (LIST) {
  for (const f of files) console.log('[' + tierOf(f).padEnd(7) + '] ' + f);
  console.log('共 ' + files.length + ' 个' + (skippedByTier ? ('；按层级跳过 ' + skippedByTier + ' 个（online 加 --online，live 加 --live 且 QQ_BRIDGE_TEST_LIVE=1）') : ''));
  process.exit(0);
}

console.error('测试层级：' + (WITH_LIVE ? 'offline + online + live' : WITH_ONLINE ? 'offline + online' : 'offline') + '，共 ' + files.length + ' 个' + (skippedByTier ? '，按层级跳过 ' + skippedByTier + ' 个' : ''));
const rows = [];
const t0 = Date.now();
for (const [i, file] of files.entries()) {
  const started = Date.now();
  const tier = tierOf(file);
  const r = spawnSync(process.execPath, [path.join('scripts', file)], {
    cwd: ROOT, encoding: 'utf8', timeout: TIMEOUT,
    env: { ...process.env, QQB_TEST_ALL: '1', QQ_BRIDGE_TEST_LIVE: (tier === 'live' && WITH_LIVE && LIVE_CONSENT) ? '1' : '0' },
  });
  const ms = Date.now() - started;
  const timedOut = r.error && r.error.code === 'ETIMEDOUT';
  const ok = !timedOut && r.status === 0;
  const tail = (String(r.stderr || '') + String(r.stdout || '')).trim().split(/\r?\n/).filter(Boolean).slice(-6);
  rows.push({ file, tier, ok, timedOut, code: r.status, ms, tail });
  const tag = ok ? 'PASS' : (timedOut ? 'TIME' : 'FAIL');
  console.error('[' + String(i + 1).padStart(String(files.length).length) + '/' + files.length + '] ' + tag + '  [' + tier + '] ' + file + '  ' + (ms / 1000).toFixed(1) + 's');
  if (!ok) for (const line of tail) console.error('        ' + line);
  if (!ok && FAIL_FAST) {
    console.error('--fail-fast：停在这里');
    process.exitCode = 1;
    break;
  }
}

const pass = rows.filter(r => r.ok).length;
const fail = rows.filter(r => !r.ok && !r.timedOut);
const time = rows.filter(r => r.timedOut);
const secs = ((Date.now() - t0) / 1000).toFixed(1);

console.log('\n===== 汇总：' + pass + '/' + rows.length + ' 通过   失败 ' + fail.length + '   超时 ' + time.length + '   用时 ' + secs + 's   按层级跳过 ' + skippedByTier + ' =====');
for (const r of rows) {
  if (!r.ok) console.log('  ' + (r.timedOut ? 'TIME' : 'FAIL') + ' [' + r.tier + '] ' + r.file + ' (exit=' + r.code + ')');
}
if (JSON_OUT) {
  const outPath = path.isAbsolute(String(JSON_OUT)) ? String(JSON_OUT) : path.resolve(ROOT, String(JSON_OUT));
  fs.writeFileSync(outPath, JSON.stringify({ at: new Date().toISOString(), tier: WITH_LIVE ? 'live' : WITH_ONLINE ? 'online' : 'offline', secs: Number(secs), skippedByTier, rows }, null, 2), 'utf8');
  console.log('结果已写入 ' + outPath);
}
if (fail.length || time.length) process.exitCode = 1;
