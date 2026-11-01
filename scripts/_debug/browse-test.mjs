import fs from 'node:fs';
import { browseWithCookies } from '../../src/web-browse.js';

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const COOKIE_DIR = 'E:/qq-bridge/state/cookies/';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';

const url = process.argv[2];
const cookieFile = process.argv[3] ? COOKIE_DIR + process.argv[3] : '';
const scrolls = Number(process.argv[4] || 8);

function walk(o, visit, depth = 0) {
  if (!o || typeof o !== 'object' || depth > 14) return;
  if (Array.isArray(o)) { for (const v of o) walk(v, visit, depth + 1); return; }
  for (const k of Object.keys(o)) { visit(k, o[k], o); walk(o[k], visit, depth + 1); }
}

const out = await browseWithCookies(CHROME, url, {
  cookiesFile: cookieFile,
  profileDir: 'E:/qq-bridge/state/web-browse-profile',
  scrolls,
  timeoutMs: 70000,
  userAgent: UA,
});

console.log('ok=' + out.ok + ' secs=' + out.secs + ' injected=' + out.injected + ' title=' + String(out.title || out.error || '').slice(0, 60));
console.log('apis=' + (out.apis || []).length + ' shots=' + (out.shots || []).length + ' textLen=' + out.textLen);

const douyin = [];
const xhs = [];
for (const api of out.apis || []) {
  let json;
  try { json = JSON.parse(api.body); } catch { continue; }
  walk(json, (k, v) => {
    if (k === 'aweme_list' && Array.isArray(v) && v.length) douyin.push(...v.filter((x) => x && (x.desc || x.video)));
    if (k === 'note_card' && v && typeof v === 'object' && (v.display_title || v.desc)) xhs.push(v);
  });
}

console.log('--- api urls');
for (const a of out.apis || []) {
  let keys = '';
  try { const j = JSON.parse(a.body); if (j && typeof j === 'object') keys = Object.keys(j).slice(0, 6).join(','); } catch {}
  console.log('  ' + a.status + ' ' + a.len + ' ' + String(a.url).replace(/\?.*$/, '').slice(0, 110) + ' {' + keys + '}');
}

console.log('--- douyin items: ' + douyin.length);
if (douyin.length) {
  for (const a of douyin.slice(0, 6)) {
    const desc = String(a.desc || '').replace(/\s+/g, ' ').slice(0, 70);
    const nick = String((a.author && a.author.nickname) || '').slice(0, 20);
    const st = a.statistics || {};
    const vl = a.video && a.video.play_addr && a.video.play_addr.url_list;
    const vurl = Array.isArray(vl) && vl.length ? String(vl[0]).slice(0, 70) : '';
    const dur = a.video && a.video.duration ? Math.round(a.video.duration / 1000) + 's' : '';
    console.log('  [' + nick + '] ' + desc + ' | 赞' + (st.digg_count || 0) + ' 评' + (st.comment_count || 0) + ' ' + dur);
    if (vurl) console.log('     video: ' + vurl);
  }
}

console.log('--- xhs notes: ' + xhs.length);
if (xhs.length) {
  for (const n of xhs.slice(0, 6)) {
    console.log('  [' + String((n.user && n.user.nickname) || '') + '] ' + String(n.display_title || n.desc || '').replace(/\s+/g, ' ').slice(0, 60) + ' | 赞' + String((n.interact_info && n.interact_info.liked_count) || '') + ' type=' + String(n.type || ''));
  }
}

fs.mkdirSync('E:/qq-bridge/state/browse-shots', { recursive: true });
const dump = 'E:/qq-bridge/state/browse-shots/last.json';
fs.writeFileSync(dump, JSON.stringify({ url, title: out.title, textLen: out.textLen, text: out.text, apis: out.apis }, null, 0));
console.log('dump: ' + dump);

if ((out.shots || []).length) {
  fs.mkdirSync('E:/qq-bridge/state/browse-shots', { recursive: true });
  out.shots.slice(0, 3).forEach((b64, i) => {
    const p = 'E:/qq-bridge/state/browse-shots/' + Date.now() + '-' + i + '.jpg';
    fs.writeFileSync(p, Buffer.from(b64, 'base64'));
    console.log('shot: ' + p);
  });
}
