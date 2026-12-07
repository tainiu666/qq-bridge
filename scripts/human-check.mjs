// 指纹自检：用 ego 真浏览器打开 bot.sannysoft.com，抓关键项。
// 用法：node scripts/human-check.mjs
import { spawn } from 'node:child_process';
import { findEgoExe } from '../src/ego-browse.js';

const exe = findEgoExe();
if (!exe) { console.log(JSON.stringify({ ok: false, error: '找不到 ego-browser.exe' })); process.exit(1); }

const marker = '__FP__';
const lines = [
  'try {',
  "  const H = await import('file:///E:/qq-bridge/src/human-drive.js');",
  "  const task = await taskSpace('qqb-fingerprint-' + Date.now());",
  "  const page = task.page('p1');",
  "  try { await page.cdp('Page.addScriptToEvaluateOnNewDocument', { source: H.STEALTH_SOURCE }); } catch (e) {}",
  "  await page.goto('https://bot.sannysoft.com', { timeout: 45000 });",
  '  await page.waitForTimeout(2500);',
  '  const r = await page.evaluate(() => {',
  "    const rows = Array.from(document.querySelectorAll('table tr')).map((tr) => (tr.innerText || '').replace(/[ \\t]+/g, ' ').trim()).filter(Boolean);",
  '    return {',
  '      webdriver: navigator.webdriver,',
  '      languages: navigator.languages,',
  '      plugins: navigator.plugins ? navigator.plugins.length : -1,',
  '      ua: navigator.userAgent,',
  '      hardwareConcurrency: navigator.hardwareConcurrency,',
  '      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,',
  "      rows: rows.filter((x) => /webdriver|User Agent|Languages|Plugins|Permission|WebGL|Canvas|Chrome/i.test(x)),",
  '    };',
  '  });',
  '  console.log(' + JSON.stringify(marker) + ' + JSON.stringify(r));',
  '  await task.finish({ keep: [] });',
  '} catch (e) {',
  '  console.log(' + JSON.stringify(marker) + ' + JSON.stringify({ fatal: String((e && e.message) || e) }));',
  '}'
];
const script = lines.join('\n');

const child = spawn(exe, ['nodejs'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
let out = '', err = '';
child.stdout.on('data', (c) => { out += c; });
child.stderr.on('data', (c) => { err += c; });
child.stdin.write(script);
child.stdin.end();
const timer = setTimeout(() => { try { child.kill(); } catch {} }, 90000);

child.on('close', () => {
  clearTimeout(timer);
  const line = (out + '\n' + err).split('\n').reverse().find((l) => l.includes(marker));
  if (!line) { console.log(JSON.stringify({ ok: false, error: 'ego 无输出', stderr: err.slice(-300) })); process.exit(1); }
  let fp;
  try { fp = JSON.parse(line.slice(line.indexOf(marker) + marker.length)); } catch { console.log(JSON.stringify({ ok: false, error: '解析失败', raw: line.slice(0, 200) })); process.exit(1); }
  if (fp.fatal) { console.log(JSON.stringify({ ok: false, error: fp.fatal })); process.exit(1); }
  const rows = fp.rows || [];
  const suspicious = rows.filter((r) => /failed|not a bot|false/i.test(r) && !/not\s*(a\s*)?(bot|automated)/i.test(r));
  console.log(JSON.stringify({
    ok: fp.webdriver === undefined || fp.webdriver === null || fp.webdriver === false,
    webdriver: fp.webdriver,
    languages: fp.languages,
    plugins: fp.plugins,
    timezone: fp.timezone,
    hardwareConcurrency: fp.hardwareConcurrency,
    ua: fp.ua,
    rows: rows.length,
    suspicious: suspicious.slice(0, 8)
  }, null, 2));
});
