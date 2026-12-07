// 百度识图 ego(lite) 适配：真浏览器上传反查，替代原生 CDP 上传腿。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { findEgoExe } from './ego-executable.js';

export { findEgoExe };

function runEgo(exe, script, timeoutMs) {
  return new Promise((resolve) => {
    let child;
    try { child = spawn(exe, ['nodejs'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch (e) { resolve({ ok: false, out: '', err: '启动 ego-browser 失败：' + (e && e.message ? e.message : e) }); return; }
    let out = ''; let err = ''; let settled = false;
    const finish = (v) => { if (settled) return; settled = true; clearTimeout(timer); resolve(v); };
    const timer = setTimeout(() => { try { child.kill(); } catch {} finish({ ok: false, out, err: 'ego 超时' }); }, timeoutMs);
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.on('error', (e) => finish({ ok: false, out, err: String(e && e.message ? e.message : e) }));
    child.on('close', (code) => finish({ ok: code === 0, out, err, code }));
    try { child.stdin.write(script); child.stdin.end(); } catch {}
  });
}

function toBuffer(input) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) return Buffer.from(input);
  if (typeof input === 'string') { try { return fs.readFileSync(input); } catch { return null; } }
  return null;
}

function writeTmp(buf) {
  const dir = path.join(os.tmpdir(), 'qqb-baidu-ego');
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, 'baidu-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6) + '.png');
  fs.writeFileSync(f, buf);
  return f;
}

function parseMarker(r, marker) {
  const s = String(r.out || '') + '\n' + String(r.err || '');
  const line = s.split('\n').reverse().find((l) => l.indexOf(marker) >= 0);
  if (!line) return null;
  try { return JSON.parse(line.slice(line.indexOf(marker) + marker.length)); } catch { return null; }
}

export async function baiduImageUploadEgo(input, opts = {}) {
  const started = Date.now();
  const buf = toBuffer(input);
  if (!buf || buf.length < 2000) return { ok: false, error: '图片数据为空或太小', sources: [], ms: 0 };
  const exe = findEgoExe();
  if (!exe) return { ok: false, error: '找不到 ego-browser.exe', sources: [], ms: 0 };
  const tmp = writeTmp(buf);
  const timeoutMs = Math.max(20000, Math.min(150000, Number(opts.timeoutMs) || 45000));
  const marker = '__BAIDU__';
  const script = [
    'try {',
    '  const task = await taskSpace("baidu-" + Date.now());',
    '  const page = task.page("p1");',
    '  await page.goto("https://graph.baidu.com/pcpage/index?tpl_from=pc", { timeout: 45000 });',
    '  await page.waitForSelector("input[type=file]", { state: "attached", timeout: 40000 });',
    '  await page.setInputFiles("input[type=file]", [' + JSON.stringify(tmp) + ']);',
    '  let data = null;',
    '  for (let i = 0; i < 16; i++) {',
    '    await page.waitForTimeout(1200);',
    '    try { data = await page.evaluate(() => ({ url: location.href, title: document.title, inner: (document.body ? document.body.innerText : "").slice(0, 4000), links: Array.from(document.querySelectorAll("a[href]")).map(a => ({ t: (a.innerText || "").trim(), u: a.href })).filter(x => x.t && /^https?:/i.test(x.u)) })); } catch (e) {}',
    '    if (data && /graph\\.baidu\\.com\\/s\\?/.test(data.url) && /图片来源|相似图片|图中(?:可能|是)|相关商品/.test(data.inner) && data.inner.length > 120) break;',
    '  }',
    '  console.log(' + JSON.stringify(marker) + ' + JSON.stringify(data || {}));',
    '  await task.finish({ keep: [] });',
    '} catch (e) { console.log(' + JSON.stringify(marker) + ' + JSON.stringify({ fatal: e && e.message ? e.message : String(e) })); }',
  ].join('\n');
  const r = await runEgo(exe, script, timeoutMs + 25000);
  try { fs.unlinkSync(tmp); } catch {}
  const p = parseMarker(r, marker);
  if (!p) return { ok: false, error: 'ego 无输出或解析失败', sources: [], ms: Date.now() - started };
  if (p.fatal) return { ok: false, error: String(p.fatal).slice(0, 200), sources: [], ms: Date.now() - started };
  const inner = String(p.inner || '');
  const guessM = /图中(?:可能|大概)?是\s*([^\n]{1,40})/.exec(inner);
  const guess = guessM ? guessM[1].trim() : '';
  const lines = inner.split('\n').map((x) => x.trim()).filter(Boolean);
  const startIdx = lines.findIndex((x) => x === '图片来源');
  let endIdx = -1;
  if (startIdx >= 0) { for (let i = startIdx + 2; i < lines.length; i += 1) { if (/相似图片|相关商品|辅助模式/.test(lines[i])) { endIdx = i; break; } } }
  const pairs = [];
  if (startIdx >= 0) { const slice = lines.slice(startIdx + 1, endIdx > startIdx ? endIdx : startIdx + 13); for (let i = 0; i + 1 < slice.length; i += 2) pairs.push({ title: slice[i], site: slice[i + 1] }); }
  const links = Array.isArray(p.links) ? p.links : [];
  const sources = pairs.slice(0, 10).map((pr) => ({ ...pr, url: (links.find((a) => a.t === pr.title && !/^https?:\/\/([^/]+\.)?baidu\.com(\/|$)/i.test(a.u)) || {}).u || '' }));
  return { ok: Boolean(guess) || sources.length > 0, guess, href: String(p.url || ''), sources, text: inner.slice(0, 600), via: 'ego:graph.baidu.com', ms: Date.now() - started, error: sources.length || guess ? '' : '结果页里没解析出结论或来源（可能识别失败）' };
}
