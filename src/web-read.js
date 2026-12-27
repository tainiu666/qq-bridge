// 网页正文抓取（给 QQ 桥接的智能体用）。
//
// 为什么需要它：mcp-web-search-safe 的 web_fetch 是纯 HTTP（undici），拿不到需要
// JS 的页面 —— 百度贴吧就是典型：`tieba.baidu.com/f?kw=…` 与 `c.tieba.baidu.com/p/…`
// 一律返回 403「百度安全验证」，r.jina.ai、rsshub 这些代理也全被挡（实测 2026-10-28）。
// 而真实浏览器带同一份 profile 的时候：第一次是被挑战，第二次就 200 拿到完整 DOM
// （实测 43632 字节验证页 → 808957 字节「抗压背锅吧吧-百度贴吧」）。
//
// 所以这里走「headless 浏览器优先、纯 HTTP 兜底」：
//   1. 校验 URL（复用 safe-fetch 的内网/凭据拦截，绝不让它变成 SSRF 跳板）
//   2. 用 Edge/Chrome 的 `--headless=new --dump-dom` 渲染，profile 持久化在 state 下
//      （挑战页会写 cookie，第二次开始就过了）
//   3. 命中验证页就重试一次；仍失败 or 没有浏览器 → 退回 safeFetch 纯文本
//   4. HTML → 纯文本（去脚本、去标签、decode 实体、压空行），限长返回

import { spawn } from 'node:child_process';
import { createHtmlExtractor } from './native-html.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { safeFetch, validateFetchUrl } from './safe-fetch.js';
import { renderWithCookies } from './web-read-cookies.js';
import { browseViaEgo } from './ego-browse.js';

// —— 拟人层（2026-11-21）：无头兜底通道也加同站间隔 + 随机停顿，避免读页像脚本 ——
const rdHumanState = new Map();
const rdSleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rdRnd = (a, b) => a + Math.floor(Math.random() * (b - a + 1));


const CHALLENGE_RE = /百度安全验证|Just a moment|Checking your browser|人机验证|请完成.*验证|安全验证|cf-browser-verification|challenge-platform/i;

/** 候选浏览器（按顺序）。允许用环境变量覆盖，方便以后换 Chrome/Chromium。 */
function browserCandidates() {
  const list = [];
  const fromEnv = String(process.env.WEB_READ_BROWSER || '').trim();
  if (fromEnv) list.push(fromEnv);
  // 2026-11-11：主人登录态全在 Chrome，改成 Chrome 优先。
  // 顺序会影响全部走 findBrowser 的链路：qq_browse / qq_read_page / 登录器。
  list.push(
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    path.join(os.homedir(), 'AppData', 'Local', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe'
  );
  return list;
}

/** 找到第一个存在的浏览器可执行文件；没有返回 null（调用方退回纯 HTTP）。 */
export function findBrowser() {
  for (const candidate of browserCandidates()) {
    try {
      if (candidate && fs.existsSync(candidate)) return candidate;
    } catch {}
  }
  return null;
}

function runDump(browserPath, url, { profileDir, timeoutMs = 35000, virtualTimeBudget = 9000 }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(browserPath, [
        '--headless=new',
        '--disable-gpu',
        '--disable-extensions',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-networking',
        '--mute-audio',
        `--user-data-dir=${profileDir}`,
        `--virtual-time-budget=${virtualTimeBudget}`,
        '--dump-dom',
        url
      ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ ok: false, error: `浏览器启动失败：${error?.message ?? error}` });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGKILL'); } catch {}
      resolve({ ok: false, error: `渲染超时（${Math.round(timeoutMs / 1000)}s）`, partial: stdout });
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      if (stdout.length > 12 * 1024 * 1024) { try { child.kill('SIGKILL'); } catch {} }
    });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, error: `浏览器异常：${error?.message ?? error}` });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!stdout.trim()) {
        resolve({ ok: false, error: `浏览器未输出 DOM（exit=${code}）${stderr ? '：' + stderr.split('\n').filter(Boolean).slice(-2).join(' ').slice(-160) : ''}` });
        return;
      }
      resolve({ ok: true, html: stdout });
    });
  });
}

const ENTITY_MAP = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ldquo: '“', rdquo: '”',
  lsquo: '‘', rsquo: '’', hellip: '…', mdash: '—', ndash: '–', middot: '·', times: '×'
};

function decodeEntities(text) {
  return String(text).replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (all, body) => {
    if (body[0] === '#') {
      const isHex = body[1] === 'x' || body[1] === 'X';
      const code = parseInt(body.slice(isHex ? 2 : 1), isHex ? 16 : 10);
      if (!Number.isFinite(code) || code < 1 || code > 0x10ffff) return all;
      try { return String.fromCodePoint(code); } catch { return all; }
    }
    const key = body.toLowerCase();
    return Object.prototype.hasOwnProperty.call(ENTITY_MAP, key) ? ENTITY_MAP[key] : all;
  });
}

/** HTML → 纯文本（够用就行：去掉不可见块，块级标签换行，压掉连续空白）。 */
export function htmlToText(html) {
  let s = String(html ?? '');
  s = s.replace(/<!--[\s\S]*?-->/g, ' ');
  s = s.replace(/<(script|style|noscript|svg|template|iframe)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<\/(p|div|li|tr|h[1-6]|section|article|header|footer|blockquote|dd|dt|pre)>/gi, '\n');
  s = s.replace(/<(p|div|li|tr|h[1-6]|section|article|blockquote|dd|dt|pre)\b[^>]*>/gi, '\n');
  s = s.replace(/<td\b[^>]*>/gi, ' ');
  s = s.replace(/<[^>]+>/g, ' ');
  s = decodeEntities(s);
  s = s.replace(/\r/g, '');
  s = s.replace(/[ \t\u00a0]+/g, ' ');
  s = s.replace(/ *\n */g, '\n');
  s = s.replace(/\n{3,}/g, '\n\n');
  return s.trim();
}

const htmlExtractor = createHtmlExtractor(htmlToText);
export const htmlExtractionStats = htmlExtractor.stats;

/**
 * 抓一页正文。
 * @param {string} url http/https
 * @param {object} [opts]
 * @param {number} [opts.maxChars] 返回文本上限（默认 20000，模型侧别再自己截）
 * @param {boolean} [opts.render] false = 强制走纯 HTTP（快，但贴吧这类会 403）
 * @param {string} [opts.profileDir] 浏览器 profile 目录（默认 state/web-read-profile）
 * @param {number} [opts.timeoutMs] 单次渲染上限
 * @returns {Promise<{ok:boolean, url:string, via:string, title?:string, text?:string, chars?:number, bytes?:number, error?:string, note?:string}>}
 */
export async function readPage(url, opts = {}) {
  const maxChars = Math.max(500, Math.min(200000, Number(opts.maxChars) || 20000));
  const dep = opts.deps && typeof opts.deps === 'object' ? opts.deps : {};
  const validateUrl = dep.validateFetchUrl || validateFetchUrl;
  const fetchText = dep.safeFetch || safeFetch;
  const extract = dep.extractHtml || htmlExtractor.extract;
  const renderPage = dep.renderWithCookies || renderWithCookies;
  const egoBrowse = dep.browseViaEgo || browseViaEgo;
  const locateBrowser = dep.findBrowser || findBrowser;
  // validateFetchUrl 返回 { url, ip, addresses }，被拒绝时是 throw —— 两件事都不能当成字符串/null。
  let checked;
  try {
    checked = await validateUrl(String(url ?? ''));
  } catch (error) {
    return { ok: false, url: String(url ?? ''), via: 'none', error: `URL 被拒绝：${error?.message ?? error}` };
  }
  const target = typeof checked === 'string' ? checked : String(checked?.url ?? '');
  if (!target) return { ok: false, url: String(url ?? ''), via: 'none', error: 'URL 不合法或指向内网/本机地址（已拒绝）' };
  // 必须换成正斜杠：Chromium 的 --user-data-dir 拿到含反斜杠的值会当成无效值丢掉，
  // 退回用户默认 profile，被单实例锁抢走后只能 dump 出「新建标签页」。
  const profileDir = String(opts.profileDir || path.join(os.tmpdir(), 'qqb-webread-profile')).replace(/\\/g, '/');
  const render = opts.render !== false;
  const notes = [];

  // 【拟人】走无头兜底时补上同站间隔与随机停顿；backend=ego 时 browseViaEgo 自己已经做过，避免双等。
  if (render && opts.backend !== 'ego' && String(process.env.QQB_HUMAN ?? '1') !== '0') {
    let h = '';
    try { h = new URL(target).hostname.toLowerCase(); } catch (e) {}
    if (h) {
      const isX = /(^|\.)x\.com$|twitter\.com$/.test(h);
      const last = rdHumanState.get(h) || 0;
      const wait = (isX ? 9000 : 2500) - (Date.now() - last);
      if (wait > 0 && wait < 60000) await rdSleep(wait);
      rdHumanState.set(h, Date.now());
      await rdSleep(rdRnd(300, 1400));
    }
  }

  // ego 后端优先（共享用户登录态，直接读正文；失败再走原生浏览器/HTTP）
  if (render && opts.backend === 'ego') {
    try {
      const eg = await egoBrowse(target, { timeoutMs: opts.timeoutMs || 35000 });
      const egText = String(eg?.text ?? '');
      if (eg && eg.ok && egText && (eg.wall === true || CHALLENGE_RE.test(egText.slice(0, 4000)))) {
        notes.push('ego 命中登录墙/验证页（不作为正文），改走 native/HTTP');
      } else if (eg && eg.ok && egText) {
        return { ok: true, url: target, via: 'ego', title: eg.title || '', text: egText.slice(0, maxChars), chars: Math.min(egText.length, maxChars), bytes: egText.length };
      } else {
        notes.push('ego 未取到正文：' + String((eg && eg.error) || '').slice(0, 80));
      }
    } catch (e) { notes.push('ego 异常：' + String((e && e.message) || e).slice(0, 80)); }
  }

  // ego 成功时根本不碰 Chrome；只有要回落到 native 才去找本机浏览器。
  const browser = render ? locateBrowser() : null;
  if (browser) {
    for (let attempt = 1; attempt <= 2; attempt += 1) {

      const res = await renderPage(browser, target, {
        profileDir,
        timeoutMs: opts.timeoutMs || 35000,
        cookiesFile: opts.cookiesFile,
      });

      if (!res.ok) {
        notes.push(`第${attempt}次渲染失败：${res.error}`);
        if (res.busy) break;
        continue;
      }

      if (CHALLENGE_RE.test(res.html.slice(0, 4000))) {
        notes.push(`第${attempt}次命中验证页`);
        continue; // 挑战页通常已写入 cookie，第二次多半就过
      }
      const text = await extract(res.html);
      const title = (/<title[^>]*>([\s\S]*?)<\/title>/i.exec(res.html)?.[1] || '').trim();
      if (!text) { notes.push(`第${attempt}次渲染无正文`); continue; }
      return {
        ok: true,
        url: target,
        via: 'browser',
        title: decodeEntities(title),
        text: text.slice(0, maxChars),
        chars: Math.min(text.length, maxChars),
        bytes: res.html.length,
        note: notes.length ? notes.join('；') : undefined
      };
    }
  } else if (render) {
    notes.push('本机没有可用的 Edge/Chrome，退回纯 HTTP');
  }

  // 兜底：纯 HTTP（快、无需浏览器；贴吧/小红书这类会拿到验证页文本）
  try {
    const fetched = await fetchText(target, maxChars);
    const body = typeof fetched === 'string' ? fetched : String(fetched?.body ?? fetched?.text ?? '');
    const text = /^\s*</.test(body) ? await extract(body) : body;
    if (!text) {
      return { ok: false, url: target, via: 'http', error: 'HTTP 抓取无正文', note: notes.join('；') || undefined };
    }
    if (CHALLENGE_RE.test(body.slice(0, 4000))) {
      notes.push('HTTP 路径命中验证页（内容不作为正文）');
      return { ok: false, url: target, via: 'http', error: 'HTTP 抓取命中登录墙/验证页，未取到正文', note: notes.join('；') || undefined };
    }
    return {
      ok: true,
      url: target,
      via: 'http',
      text: text.slice(0, maxChars),
      chars: Math.min(text.length, maxChars),
      bytes: body.length,
      note: notes.join('；') || undefined
    };
  } catch (error) {
    return { ok: false, url: target, via: 'http', error: `抓取失败：${error?.message ?? error}`, note: notes.join('；') || undefined };
  }
}
