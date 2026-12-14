// ego 真档案 → Netscape cookies.txt（2026-11-24 新增）
//
// 为什么需要：yt-dlp 的 --cookies-from-browser 只认它自己认识的官方浏览器 profile，
// ego 是自带 --user-data-dir 的独立 Chromium，喂不进去；而新版 Edge/Chrome 的 cookie
// 走 App-Bound 加密，yt-dlp 解不开（日志里的 "Failed to decrypt with DPAPI"，issue 10927）。
// ego 这边用 CDP Network.getAllCookies 直接拿明文，写一份 Netscape 文件最省事。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { findEgoExe } from './ego-executable.js';

export { findEgoExe };

// 脚本走 stdin，stdout/stderr 两路都收（ego 的 console.log 有时落到 stderr）。
function runEgo(exe, script, timeoutMs) {
  return new Promise((resolve) => {
    let child;
    try { child = spawn(exe, ['nodejs'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch (e) { resolve({ ok: false, out: '', err: '启动 ego-browser 失败：' + (e && e.message ? e.message : e) }); return; }
    let out = ''; let err = ''; let settled = false;
    const finish = (v) => { if (settled) return; settled = true; clearTimeout(timer); resolve(v); };
    const timer = setTimeout(() => { try { child.kill(); } catch { /* */ } finish({ ok: false, out, err: 'ego 超时' }); }, timeoutMs);
    child.stdout.on('data', (c) => { out += c; if (out.length > 6000000) out = out.slice(-6000000); });
    child.stderr.on('data', (c) => { err += c; if (err.length > 8000000) err = err.slice(-8000000); });
    child.on('error', (e) => finish({ ok: false, out, err: String(e && e.message ? e.message : e) }));
    child.on('close', (code) => finish({ ok: code === 0, out, err, code }));
    try { child.stdin.write(script); child.stdin.end(); } catch { /* */ }
  });
}

function parseMarker(r, marker) {
  const combined = String(r.out || '') + '\n' + String(r.err || '');
  const line = combined.split('\n').reverse().find((l) => l.indexOf(marker) >= 0);
  if (!line) return null;
  try { return JSON.parse(line.slice(line.indexOf(marker) + marker.length)); } catch { return null; }
}

const normDomain = (d) => {
  let s = String(d || '').trim().toLowerCase();
  if (s.charAt(0) === '.') s = s.slice(1);
  return s;
};

/**
 * 把 ego 真档案里指定域的 cookie 导成 yt-dlp 能吃的 Netscape cookies.txt。
 * @param {string[]} domains 目标域（如 ['x.com','twitter.com']）
 * @param {string} outFile 落盘路径
 * @returns {Promise<{ok:boolean, file?:string, count?:number, error?:string}>}
 */
export async function dumpEgoCookiesNetscape(domains, outFile, opts = {}) {
  const list = (Array.isArray(domains) ? domains : [domains]).map(normDomain).filter(Boolean);
  if (!list.length) return { ok: false, error: '缺少目标域' };
  if (!outFile) return { ok: false, error: '缺少输出路径' };
  const exe = findEgoExe();
  if (!exe) return { ok: false, error: '找不到 ego-browser.exe' };
  const timeoutMs = Math.max(20000, Math.min(120000, Number(opts.timeoutMs) || 60000));
  const marker = '__EGOCK__';
  // 【2026-12-11 修】原来一律 goto about:blank。ego 的 task space 有自己的档案上下文，
  // 不落到目标站首页就经常拿不到该域 cookie（实测 x.com 一直空，而用户 Profile 1 里明明登录着）。
  // 先访问目标站再取，行为与 getXCookiesEgo（x-api-ego.js 里 goto x.com/home）对齐。
  const isX = list.some((d) => /(?:^|\.)x\.com$|(?:^|\.)twitter\.com$/.test(d));
  const isBili = list.some((d) => String(d).includes('bilibili'));
  const visitUrl = isX ? 'https://x.com/home' : (isBili ? 'https://www.bilibili.com/' : 'about:blank');
  const script = [
    'try {',
    '  const task = await taskSpace("egock-" + Date.now());',
    '  const page = task.page("p1");',
    '  try { await page.goto(' + JSON.stringify(visitUrl) + ', { timeout: 25000 }); } catch (e) {}',
    '  try { await page.waitForTimeout(1200); } catch (e) {}',
    '  let cookies = [];',
    '  try {',
    '    const c = await page.cdp("Network.getAllCookies", {});',
    '    const all = (c && c.cookies) ? c.cookies : [];',
    '    const want = ' + JSON.stringify(list) + ';',
    '    cookies = all.filter(function (k) {',
    '      if (!k || !k.name) return false;',
    '      let d = String(k.domain || "");',
    '      if (d.charAt(0) === ".") d = d.slice(1);',
    '      d = d.toLowerCase();',
    '      return want.some(function (w) { return d === w || d.slice(-(w.length + 1)) === "." + w; });',
    '    }).map(function (k) { return { name: k.name, value: k.value, domain: k.domain, path: k.path || "/", secure: !!k.secure, expires: Number(k.expires) || 0 }; });',
    '  } catch (e) {}',
    '  console.log(' + JSON.stringify(marker) + ' + JSON.stringify({ cookies: cookies }));',
    '  await task.finish({ keep: [] });',
    '} catch (e) { console.log(' + JSON.stringify(marker) + ' + JSON.stringify({ fatal: e && e.message ? e.message : String(e) })); }'
  ].join('\n');
  const r = await runEgo(exe, script, timeoutMs);
  const p = parseMarker(r, marker);
  if (!p) return { ok: false, error: 'ego 无输出或解析失败' };
  if (p.fatal) return { ok: false, error: String(p.fatal).slice(0, 160) };
  const jar = Array.isArray(p.cookies) ? p.cookies : [];
  if (!jar.length) return { ok: false, error: 'ego 档案里没有该域的 cookie（登录态可能过期）' };
  writeNetscapeCookies(jar, outFile);
  return { ok: true, file: outFile, count: jar.length };
}

/** 把 CDP 拿到的 cookie 数组写成 yt-dlp 能吃的 Netscape cookies.txt（先写 .tmp 再原子替换）。 */
export function writeNetscapeCookies(cookies, outFile) {
  const clean = (v) => String(v ?? '').split(String.fromCharCode(9)).join(' ').split(String.fromCharCode(10)).join(' ').split(String.fromCharCode(13)).join(' ');
  const lines = ['# Netscape HTTP Cookie File', '# generated by qq-bridge (CDP Network.getAllCookies)', ''];
  for (const c of Array.isArray(cookies) ? cookies : []) {
    if (!c || !c.name) continue;
    const domain = clean(c.domain);
    if (!domain) continue;
    const sub = domain.charAt(0) === '.' ? 'TRUE' : 'FALSE';
    const exp = Number(c.expires) > 0 ? String(Math.floor(Number(c.expires))) : '0';
    lines.push([domain, sub, clean(c.path) || '/', c.secure ? 'TRUE' : 'FALSE', exp, clean(c.name), clean(c.value)].join('\t'));
  }
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const tmp = outFile + '.tmp';
  fs.writeFileSync(tmp, lines.join('\n') + '\n', 'utf8');
  fs.renameSync(tmp, outFile);
  return lines.length - 3;
}
