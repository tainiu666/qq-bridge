#!/usr/bin/env node
/**
 * 等待功能体检（只读）：回答「大肥鱼到底有没有在调用 qq_wait_for_messages」。
 *
 * 用法：
 *   node scripts/diag-wait.mjs           人类可读
 *   node scripts/diag-wait.mjs --json    机器可读
 *
 * 数据源全部只读：
 *   state/tool-calls.jsonl(+.1)  每次工具调用的 call/result 记账
 *   config.json                  socialV2.tools / wait.* / preSleep*
 *   <dsh>/profiles/<profile>/cordis.patch.yml   尽力找宿主 toolCallTimeoutMs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATE = path.join(ROOT, 'state');
const AS_JSON = process.argv.includes('--json');

function readLines(file) {
  try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean); } catch { return []; }
}

/** 拼接轮转历史（.1 是旧的）+ 当前文件，按时间排序去重无必要，只做统计。 */
function loadRecords() {
  const rows = [];
  for (const f of ['tool-calls.jsonl.1', 'tool-calls.jsonl']) {
    for (const ln of readLines(path.join(STATE, f))) {
      try { rows.push(JSON.parse(ln)); } catch { /* 半行忽略 */ }
    }
  }
  return rows;
}

const WAIT = 'qq_wait_for_messages';
const waitCalls = [];
const perTool = new Map();
const perDay = new Map();

for (const r of loadRecords()) {
  const tool = String(r.tool ?? '');
  if (!tool) continue;
  const t = String(r.time ?? r.at ?? r.ts ?? '');
  const day = t.slice(0, 10);
  if (r.type === 'call') {
    perTool.set(tool, (perTool.get(tool) ?? 0) + 1);
    if (day) perDay.set(day, (perDay.get(day) ?? 0) + 1);
    if (tool.includes(WAIT)) {
      const args = String(r.args ?? '');
      const mTimeout = args.match(/"timeoutMs"\s*:\s*(\d+)/);
      const mPurpose = args.match(/"purpose"\s*:\s*"(\w+)"/);
      waitCalls.push({
        at: t,
        key: r.key ?? '',
        purpose: mPurpose ? mPurpose[1] : 'messages',
        timeoutMs: mTimeout ? Number(mTimeout[1]) : null,
        ok: null,
        waitedSec: null,
      });
    }
  } else if (r.type === 'result' && tool.includes(WAIT)) {
    const last = waitCalls[waitCalls.length - 1];
    if (last && last.ok === null) {
      last.ok = r.ok !== false;
      if (last.at && t) last.waitedSec = Math.max(0, Math.round((Date.parse(t) - Date.parse(last.at)) / 1000));
    }
  }
}

const cfg = (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')); } catch { return {}; } })();
const sv = cfg.socialV2 ?? {};
const waitCfg = sv.wait ?? {};

/** 尽力找宿主工具调用上限：找到就报，找不到就说明是继承值。 */
function hostToolCap() {
  const home = process.env.USERPROFILE || os.homedir();
  const profile = cfg.dshProfile || 'desktop';
  const cands = [
    path.join(home, '.dsh', 'profiles', profile, 'cordis.patch.yml'),
    path.join(home, '.dsh', 'profiles', profile, 'cordis.yml'),
  ];
  for (const f of cands) {
    let txt = '';
    try { txt = fs.readFileSync(f, 'utf8'); } catch { continue; }
    const lines = txt.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/toolCallTimeoutMs\s*:\s*(\d+)/);
      if (!m) continue;
      // 往上找最近的 id:，判断挂在哪个 MCP 条目上
      let owner = '(未知条目)';
      for (let j = i; j >= 0 && j > i - 20; j--) {
        const idm = lines[j].match(/^-\s*id:\s*([\w-]+)/);
        if (idm) { owner = idm[1]; break; }
      }
      return { found: true, value: Number(m[1]), owner, file: f };
    }
  }
  return { found: false, file: cands[0] };
}

const cap = hostToolCap();
const okCount = waitCalls.filter(w => w.ok === true).length;
const failCount = waitCalls.filter(w => w.ok === false).length;
const answered = okCount + failCount;
const maxWait = waitCalls.reduce((a, w) => Math.max(a, w.waitedSec ?? 0), 0);
const byDay = {};
for (const w of waitCalls) { const d = w.at.slice(0, 10); byDay[d] = (byDay[d] ?? 0) + 1; }
const lastAt = waitCalls.length ? waitCalls[waitCalls.length - 1].at : null;

const verdictParts = [];
if (!waitCalls.length) {
  verdictParts.push('从未调用过等待工具——先看 config.socialV2.tools.waitMessages 是否为 false，再看预设是否被换成非 v2。');
} else {
  verdictParts.push('等待工具在用（共 ' + waitCalls.length + ' 次调用）');
  if (answered) verdictParts.push('成功 ' + okCount + '/' + answered);
  if (maxWait) verdictParts.push('单次最长实际等待 ' + maxWait + 's');
  if (cap.found) verdictParts.push('宿主上限 ' + cap.value + 'ms（' + cap.owner + '）');
  else verdictParts.push('宿主上限未显式声明，继承 DSH 默认值');
  if (lastAt) verdictParts.push('最后一次 ' + lastAt);
}
const verdict = verdictParts.join('；');

const report = {
  wait: { calls: waitCalls.length, ok: okCount, failed: failCount, maxWaitedSec: maxWait, lastAt, byDay, recent: waitCalls.slice(-8) },
  compare: Object.fromEntries([...perTool.entries()].filter(([k]) => /qq_(wait|mark_read|send_message|get_unread|set_wake_config)/.test(k)).sort((a, b) => b[1] - a[1])),
  toolCallDays: Object.fromEntries([...perDay.entries()].sort()),
  config: {
    waitMessages: sv.tools?.waitMessages,
    wait: waitCfg,
    // 这两个是桥接内部默认（bridge.js:1375-1376 preSleepWaitEnabled=true / preSleepWaitMs=300000），
    // config.json 通常不写，写了才算覆盖；这里把「未覆盖」如实标出来。
    preSleepWaitEnabled: sv.preSleepWaitEnabled ?? '(未覆盖，桥接默认 true)',
    preSleepWaitMs: sv.preSleepWaitMs ?? '(未覆盖，桥接默认 300000)',
    paused: sv.paused === true,
  },
  hostToolCap: cap,
  verdict,
};

if (AS_JSON) {
  console.log(JSON.stringify(report, null, 2));
} else {
  const j = '  ';
  console.log('== 等待功能体检（只读）==');
  console.log(j + '结论: ' + verdict);
  console.log('');
  console.log('-- 等待调用 --');
  console.log(j + '调用 ' + waitCalls.length + ' 次 / 成功 ' + okCount + ' / 失败 ' + failCount + ' / 最长实际等待 ' + maxWait + 's');
  if (Object.keys(byDay).length) console.log(j + '按天: ' + Object.entries(byDay).map(([d, n]) => d + '×' + n).join('  '));
  for (const w of waitCalls.slice(-6)) {
    console.log(j + '· ' + w.at + '  ' + w.key + '  ' + w.purpose + '  预算=' + (w.timeoutMs ?? '默认') + '  实等=' + (w.waitedSec ?? '?') + 's  ok=' + (w.ok === null ? '?' : w.ok));
  }
  console.log('');
  console.log('-- 同类工具对照（看它收尾时是等还是直接划走）--');
  for (const [k, v] of Object.entries(report.compare)) console.log(j + k.replace('mcp__snowluma__', '') + ': ' + v);
  console.log('');
  console.log('-- 配置 --');
  console.log(j + 'socialV2.tools.waitMessages = ' + report.config.waitMessages);
  console.log(j + 'socialV2.paused = ' + report.config.paused);
  console.log(j + 'wait = ' + JSON.stringify(waitCfg));
  console.log(j + 'preSleepWaitEnabled = ' + report.config.preSleepWaitEnabled + ' / preSleepWaitMs = ' + report.config.preSleepWaitMs);
  console.log('');
  console.log('-- 宿主单次工具调用上限 --');
  console.log(j + (cap.found ? cap.value + 'ms（' + cap.owner + '，' + cap.file + '）' : '未显式声明，继承 DSH 默认（setup-dsh.mjs 注释记为 60000ms）'));
}
