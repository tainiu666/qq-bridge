// 探针：抖音搜索「静默拦截」到底靠什么解
//  A 直接访问搜索页（对照组）
//  B 先回首页 /discover 热身，再在同一个标签页里导航到搜索页
//  C 重置会话后（新 profile）先首页再搜索
// 每次都报告：是否解析出搜索结果、正文长度、是否出现验证框、总耗时。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { browseWithCookies, extractItems } from '../src/web-browse.js';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const COOKIE = path.join(ROOT, 'state', 'cookies', 'douyin.txt');
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const SEARCH = 'https://www.douyin.com/search/' + encodeURIComponent('影之刃零');
const HOME = 'https://www.douyin.com/discover';

function summarize(tag, r, secs) {
  const items = extractItems(r.apis || []);
  const n = items.filter((x) => x.site === '抖音搜索').length;
  const by = {};
  for (const it of items) by[it.site] = (by[it.site] || 0) + 1;
  console.log(`${tag} → ${secs.toFixed(1)}s ok=${r.ok} 搜索结果=${n} 条目=${items.length} ${JSON.stringify(by)} text=${r.textLen} apis=${(r.apis || []).length} cap=${r.captcha ? (r.captcha.solved ? 'solved' : r.captcha.note || 'seen') : '-'}${r.ok ? '' : ' err=' + JSON.stringify(r.error || r.note || '')}`);
  return n;
}

async function runA() {
  const t0 = Date.now();
  const r = await browseWithCookies(CHROME, SEARCH, { cookiesFile: COOKIE, scrolls: 1, screenshot: false, timeoutMs: 90000 });
  return summarize('A 直接搜索', r, (Date.now() - t0) / 1000);
}

async function runB() {
  const t0 = Date.now();
  const r = await browseWithCookies(CHROME, HOME, { cookiesFile: COOKIE, scrolls: 1, screenshot: false, timeoutMs: 90000 });
  const homeItems = extractItems(r.apis || []).length;
  console.log(`   （热身首页：条目 ${homeItems} / text ${r.textLen}）`);
  const r2 = await browseWithCookies(CHROME, SEARCH, { cookiesFile: COOKIE, scrolls: 1, screenshot: false, timeoutMs: 90000 });
  return summarize('B 热身+搜索', r2, (Date.now() - t0) / 1000);
}

const which = (process.argv[2] || 'AB').toUpperCase();
if (which.includes('A')) await runA();
if (which.includes('B')) await runB();
if (which.includes('S')) {
  // 连续怼同一个搜索页，专抓「静默拦截」那几次，拦住了立刻试热身恢复
  for (let i = 1; i <= 6; i += 1) {
    const n = await runA();
    if (!n) {
      console.log('   ↳ 被静默拦住了，试热身恢复：');
      const m = await runB();
      console.log(`   ↳ 热身恢复结果：${m} 条`);
    }
  }
}
process.exit(0);
