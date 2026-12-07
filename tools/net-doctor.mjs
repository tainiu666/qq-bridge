#!/usr/bin/env node
// 外部源可用性体检（2026-11-15 建；同日按爸爸要求去掉系统代理，只测直连）
//
// 出站一律直连（本机 TUN 透明接管）。这个脚本解决的是另一件事：把每个关键源挨个打一遍，
// 记录 {ok, via, status, ms} 到 state/net-status.json（10 分钟 TTL），上层按它跳过坏源，
// 不再每轮在坏源上白等。
//
// 「站点用不了」的成因分四类，别混为一谈：
//   1) 指纹被拦 → node fetch 403 / curl 200（ascii2d、cn.bing.com），已由 http-client 自动换 curl 兜底
//   2) IP 信誉/限流 → Google Lens 恒挑战、syndication 429，程序侧只能退避
//   3) 人机校验 → iqdb botcheck=failed，已弃用
//   4) 接口改版下线 → Yandex JSON 空块、X v1.1 timeline 404，换源
//
// 用法：node tools/net-doctor.mjs [--json] [--strict]
import { httpRequest, netStatusSnapshot } from '../src/http-client.js';

const SOURCES = [
  { name: 'Bing 图搜(www)', url: 'https://www.bing.com/images/search?q=cosplay&form=HDRSC2', critical: true },
  { name: 'Bing 图搜(cn)', url: 'https://cn.bing.com/images/search?q=cosplay', critical: false },
  { name: '百度主站', url: 'https://www.baidu.com/', critical: false },
  { name: '百度识图', url: 'https://graph.baidu.com/', critical: false },
  { name: 'SauceNAO', url: 'https://saucenao.com/', critical: true },
  { name: 'ascii2d', url: 'https://ascii2d.net/', critical: false },
  { name: 'iqdb', url: 'https://iqdb.org/', critical: false },
  { name: 'trace.moe', url: 'https://trace.moe/', critical: false },
  { name: 'X syndication', url: 'https://syndication.twitter.com/srv/timeline-profile/screen-name/Aqua_Cosplay', critical: true },
  { name: 'X 主站', url: 'https://x.com/robots.txt', critical: false },
  { name: '图床 pbs.twimg', url: 'https://pbs.twimg.com/media/HOU19asagAAEF67?format=jpg&name=240x240', critical: false },
  { name: 'Google', url: 'https://www.google.com/', critical: false },
  { name: 'Google Lens', url: 'https://lens.google.com/', critical: false },
  { name: 'Yandex 图搜', url: 'https://yandex.com/images/', critical: false }
];

const jsonMode = process.argv.includes('--json');
const strict = process.argv.includes('--strict');
const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
const secs = (ms) => String(Math.round((ms || 0) / 100) / 10).padStart(6) + 's';

if (!jsonMode) console.log('出站：全直连（TUN 接管）\n');

const rows = [];
for (const s of SOURCES) {
  const started = Date.now();
  const r = await httpRequest(s.url, { timeoutMs: 12000 });
  // 3xx 也算活（站点在正常工作）；429 说明连得上但被限流，与「打不开」是两回事
  const alive = r.ok || (r.status >= 300 && r.status < 500 && r.status !== 404);
  const row = { name: s.name, host: hostOf(s.url), critical: s.critical, ok: alive, via: r.via, status: r.status, rateLimited: r.status === 429, ms: r.ms || Date.now() - started, error: alive ? '' : (r.error || '') };
  rows.push(row);
  if (!jsonMode) {
    const mark = row.ok ? (row.rateLimited ? '🟡' : '✅') : '❌';
    let line = mark + ' ' + s.name.padEnd(15) + secs(row.ms) + '  ' + String(row.via).padEnd(6) + ' ' + String(row.status).padEnd(4);
    if (!row.ok) line += '  ' + (row.error || '').slice(0, 40);
    else if (row.rateLimited) line += '  已连上但被限流(429)';
    console.log(line);
  }
}

const okCount = rows.filter((r) => r.ok).length;
const deadCritical = rows.filter((r) => r.critical && !r.ok);
if (jsonMode) {
  console.log(JSON.stringify({ total: rows.length, ok: okCount, deadCritical: deadCritical.map((r) => r.name), rows, status: netStatusSnapshot() }, null, 2));
} else {
  console.log('');
  console.log('合计 ' + rows.length + ' 个源：可用 ' + okCount + '，不可用 ' + (rows.length - okCount));
  if (deadCritical.length) console.log('  ⚠ 关键源不可用：' + deadCritical.map((r) => r.name).join('、'));
  console.log('档案已写入 state/net-status.json（10 分钟 TTL，上层按它跳过坏源）');
}
process.exit(strict && deadCritical.length ? 1 : 0);
