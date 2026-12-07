// ego(lite) 取整页 HTML（2026-11-24 新增）
//
// 为什么单独一层：image-lookup 的 X 搜索解析全建立在搜索页 HTML 上（verticalGridItem /
// pbs.twimg.com 的正则），而 native 路径要靠 renderWithCookies + wb-profile-x 才能登录后
// 拿到那个页面。ego 里本来就有登录态，取 innerHTML 交给同一套解析即可，profile 就能退役。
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
    const timer = setTimeout(() => { try { child.kill(); } catch { /* */ } finish({ ok: false, out, err: 'ego 超时' }); }, timeoutMs);
    child.stdout.on('data', (c) => { out += c; if (out.length > 12000000) out = out.slice(-12000000); });
    child.stderr.on('data', (c) => { err += c; if (err.length > 2000000) err = err.slice(-2000000); });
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

/**
 * 用 ego 真档案打开一个页面，返回整页 innerHTML。登录态、代理、指纹全走 ego 自己那套。
 * @returns {Promise<{ok:boolean, html?:string, title?:string, url?:string, error?:string}>}
 */
export async function egoPageHtml(target, opts = {}) {
  const url = String(target || '').trim();
  if (!/^https?:\/\//i.test(url)) return { ok: false, error: '链接不合法' };
  const exe = findEgoExe();
  if (!exe) return { ok: false, error: '找不到 ego-browser.exe' };
  const timeoutMs = Math.max(20000, Math.min(180000, Number(opts.timeoutMs) || 60000));
  const waitMs = Math.max(300, Math.min(15000, Number(opts.waitMs) || 3000));
  const scrolls = Math.max(0, Math.min(8, Number(opts.scrolls) || 0));
  const marker = '__EGOPAGE__';
  const script = [
    'try {',
    '  const task = await taskSpace("egopage-" + Date.now());',
    '  const page = task.page("p1");',
    '  let ge = "";',
    '  try { await page.goto(' + JSON.stringify(url) + ', { timeout: 45000 }); } catch (e) { ge = e && e.message ? e.message : String(e); }',
    '  await page.waitForTimeout(' + waitMs + ');',
    '  for (let i = 0; i < ' + scrolls + '; i += 1) {',
    '    await page.evaluate(() => { window.scrollBy(0, 1500); });',
    '    await page.waitForTimeout(1600);',
    '  }',
    '  let html = ""; try { html = await page.evaluate(() => document.documentElement ? document.documentElement.innerHTML : ""); } catch (e) {}',
    '  let title = ""; try { title = await page.evaluate(() => document.title || ""); } catch (e) {}',
    '  let href = ""; try { href = await page.url(); } catch (e) {}',
    '  console.log(' + JSON.stringify(marker) + ' + JSON.stringify({ ge: ge, href: href, title: title, html: html }));',
    '  await task.finish({ keep: [] });',
    '} catch (e) { console.log(' + JSON.stringify(marker) + ' + JSON.stringify({ fatal: e && e.message ? e.message : String(e) })); }'
  ].join('\n');
  const r = await runEgo(exe, script, timeoutMs + 30000);
  const p = parseMarker(r, marker);
  if (!p) return { ok: false, error: 'ego 无输出或解析失败' };
  if (p.fatal) return { ok: false, error: String(p.fatal).slice(0, 200) };
  const html = String(p.html || '');
  if (!html) return { ok: false, error: 'ego 没取到 HTML' + (p.ge ? '（' + String(p.ge).slice(0, 80) + '）' : '') };
  return { ok: true, html, title: String(p.title || ''), url: String(p.href || url) };
}
