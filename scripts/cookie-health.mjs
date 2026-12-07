#!/usr/bin/env node
/**
 * cookie-health.mjs —— 检查 state/cookies/*.txt 里各家登录态还有没有效。
 *
 * 为什么需要它：那些 txt 会被浏览链路「验证通过后回写」，所以文件修改时间一直在更新，
 * 跟票有没有过期完全无关。B站就出现过 SESSDATA 三十天有效期早过了、文件却是当天时间戳，
 * 结果她一刷站就是空的。文件时间不能当证据，只能问服务端。
 *
 * 判定分两类：
 *   1) 有公开接口的（X / 贴吧 / B站）：拿 cookie 直接问服务端，结论可信。
 *   2) 没有轻量接口的（抖音 / 小红书）：只能看关键票在不在、有没有过期时间，
 *      结论标成「待浏览器复核」——别把它当准的。
 *
 * 用法：
 *   node scripts/cookie-health.mjs            # 所有人看的人话报告
 *   node scripts/cookie-health.mjs --json     # 给上层解析
 *   node scripts/cookie-health.mjs --alert    # 只输出失效/待复核的，全好就静默（给计划任务用）
 * 退出码：0 = 全部有效或无需关注；1 = 有站点失效（--alert 模式下可用于触发提醒）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const COOKIE_DIR = path.join(ROOT, 'state', 'cookies');

const args = process.argv.slice(2);
const AS_JSON = args.includes('--json');
const ALERT_ONLY = args.includes('--alert');
const NOTIFY = args.includes('--notify');

const BRIDGE_BASE = 'http://127.0.0.1:3100';
const OWNER_KEY = 'private:2861213709';

/** 通过桥接 API 给主人发一条私聊（走 agentToken + console-token，和 voice-test.mjs 同一套） */
async function notifyOwner(text) {
  try {
    // agentToken 在 social-v2.json 的 conversations 里，不在 sessions.json（那是 sessionId 映射）
    const social = JSON.parse(fs.readFileSync(path.join(ROOT, 'state', 'social-v2.json'), 'utf8'));
    const conv = social.conversations?.[OWNER_KEY] || Object.values(social.conversations || {})[0];
    const agentToken = conv?.agentToken;
    if (!agentToken) return { ok: false, error: 'social-v2.json 里没有 agentToken' };
    const consoleToken = fs.readFileSync(path.join(ROOT, 'state', 'console-token'), 'utf8').trim();
    const resp = await fetch(BRIDGE_BASE + '/api/socialV2/send-message', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-agent-token': agentToken,
        'x-console-token': consoleToken,
      },
      // force + 有效 console-token 才会放行：外部进程没有 QQ 来源登记，
      // 不带 force 会被 v2SessionInterjectionError 当「会话内对话」拦成 403。
      body: JSON.stringify({ key: OWNER_KEY, messages: text, force: true }),
    });
    const body = await resp.text();
    return { ok: resp.ok, status: resp.status, body: body.slice(0, 200) };
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
}

/** 站点定义：files 里按顺序找第一个存在的；keys 是「没有它就必然没登录」的关键票 */
const SITES = [
  {
    id: 'x',
    label: 'X / 推特',
    files: ['x.txt', 'twitter.txt'],
    keys: ['auth_token', 'ct0'],
    domains: ['x.com', 'twitter.com'],
  },
  {
    id: 'tieba',
    label: '百度贴吧',
    // 贴吧的文件名是拼音缩写 bdtb.txt，不是「百度贴吧.txt」——别被外壳的显示骗了，
    // 用 fs.readdirSync 打出来的才是真名。其余几个别名留着兼容别的导出方式。
    files: ['bdtb.txt', '百度贴吧.txt', 'BaiduTieba.txt', 'tieba.txt'],
    keys: ['BDUSS'],
    domains: ['baidu.com', 'tieba.baidu.com'],
  },
  {
    id: 'bilibili',
    label: 'B站',
    files: ['bilibili.txt'],
    keys: ['SESSDATA'],
    domains: ['bilibili.com'],
  },
  {
    id: 'douyin',
    label: '抖音',
    files: ['douyin.txt'],
    keys: ['sessionid', 'sessionid_ss', 'sid_tt'],
    domains: ['douyin.com'],
  },
  {
    id: 'xiaohongshu',
    label: '小红书',
    files: ['xhs.txt', 'xiaohongshu.txt', 'xiaohongshu.txt'],
    keys: ['web_session'],
    domains: ['xiaohongshu.com'],
  },
];

/** 解析 Netscape cookie 文件 → [{domain, expiry, name, value}] */
function parseNetscape(text) {
  const out = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = raw.split('\t');
    if (parts.length < 7) continue;
    const [domain, , , , expiry, name, ...rest] = parts;
    out.push({
      domain: String(domain || '').trim(),
      expiry: Number(expiry) || 0,
      name: String(name || '').trim(),
      value: rest.join('\t').trim(),
    });
  }
  return out;
}

function cookieHeaderFor(cookies, domains) {
  const picked = cookies.filter((c) => {
    const d = c.domain.replace(/^\./, '').toLowerCase();
    return domains.some((want) => d === want || d.endsWith('.' + want) || want.endsWith('.' + d));
  });
  if (!picked.length) return { header: '', picked };
  return { header: picked.map((c) => `${c.name}=${c.value}`).join('; '), picked };
}

function findCookie(cookies, name) {
  return cookies.find((c) => c.name === name) || null;
}

/** 有效期判断：0 = 会话 cookie（关浏览器就没了，算未知） */
function expiryState(cookie) {
  if (!cookie) return { ok: false, text: '不存在' };
  if (!cookie.expiry) return { ok: true, text: '会话级（无固定期限）' };
  const ms = cookie.expiry * 1000 - Date.now();
  if (ms <= 0) return { ok: false, text: '已过期 ' + fmtSpan(-ms) + ' 前' };
  return { ok: true, text: '还剩 ' + fmtSpan(ms) };
}

function fmtSpan(ms) {
  const d = Math.floor(ms / 86400000);
  if (d >= 1) return d + ' 天';
  const h = Math.floor(ms / 3600000);
  if (h >= 1) return h + ' 小时';
  return Math.max(0, Math.floor(ms / 60000)) + ' 分钟';
}

async function httpJson(url, headers, timeoutMs = 15000) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const resp = await fetch(url, { headers, signal: ac.signal, redirect: 'follow' });
    const body = await resp.text();
    let json = null;
    try { json = JSON.parse(body); } catch { /* 不是 json 就留 null */ }
    return { status: resp.status, json, body };
  } finally {
    clearTimeout(timer);
  }
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/** X：v1.1 的 account/settings、verify_credentials 全被下线了（一律 404 code 34），
 *  改成看 https://x.com/home 的 SSR 结果：带着有效票据访问时页面里会有自己的 screen_name，
 *  未登录会被弹去 i/flow/login 或只给登录引导。 */
async function checkX(cookies) {
  const { header } = cookieHeaderFor(cookies, ['x.com', 'twitter.com']);
  const ct0 = findCookie(cookies, 'ct0');
  if (!header) return { state: 'missing', detail: '没有 x.com 的 cookie' };
  if (!ct0) return { state: 'missing', detail: '缺少 ct0（CSRF 票）' };
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 25000);
  let html = '';
  let status = 0;
  try {
    const resp = await fetch('https://x.com/home', {
      headers: {
        cookie: header,
        'user-agent': UA,
        accept: 'text/html,application/xhtml+xml',
        'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
      },
      redirect: 'follow',
      signal: ac.signal,
    });
    status = resp.status;
    html = await resp.text();
  } catch (error) {
    return { state: 'error', detail: `请求失败：${error?.message ?? error}` };
  } finally {
    clearTimeout(timer);
  }
  if (status !== 200) return { state: 'unknown', detail: `HTTP ${status}` };
  const nameMatch = html.match(/"screen_name":"([^"]+)"/);
  const loginWall = /i\/flow\/login|"loginForm"|Log in to X/.test(html);
  if (nameMatch && !loginWall) return { state: 'ok', detail: '@' + nameMatch[1] };
  if (loginWall && !nameMatch) return { state: 'expired', detail: '被弹到登录引导页，票据不被接受' };
  if (nameMatch) return { state: 'ok', detail: '@' + nameMatch[1] + '（页面同时出现登录引导，建议浏览器复核）' };
  return { state: 'unknown', detail: '拿不到 screen_name，也无法判定' };
}

/** 贴吧：dc/common/tbs 是标准的登录判定口 */
async function checkTieba(cookies) {
  const { header } = cookieHeaderFor(cookies, ['baidu.com', 'tieba.baidu.com']);
  if (!header) return { state: 'missing', detail: '没有 baidu.com 的 cookie' };
  const r = await httpJson('https://tieba.baidu.com/dc/common/tbs', {
    cookie: header, 'user-agent': UA, accept: 'application/json',
  });
  if (r.json && typeof r.json.is_login !== 'undefined') {
    return r.json.is_login === 1
      ? { state: 'ok', detail: `is_login=1${r.json.user_name ? '（' + r.json.user_name + '）' : ''}` }
      : { state: 'expired', detail: 'is_login=0，服务端不认' };
  }
  return { state: 'unknown', detail: `HTTP ${r.status}，返回不是预期 JSON` };
}

/** B站：nav 接口 isLogin 是权威 */
async function checkBilibili(cookies) {
  const { header } = cookieHeaderFor(cookies, ['bilibili.com']);
  if (!header) return { state: 'missing', detail: '没有 bilibili.com 的 cookie' };
  const r = await httpJson('https://api.bilibili.com/x/web-interface/nav', {
    cookie: header, 'user-agent': UA, referer: 'https://www.bilibili.com/', accept: 'application/json',
  });
  if (r.json?.data) {
    const d = r.json.data;
    if (d.isLogin) return { state: 'ok', detail: `已登录：${d.uname || '(无名)'}` };
    return { state: 'expired', detail: `isLogin=false（code ${r.json.code}：${r.json.message || ''}）` };
  }
  return { state: 'unknown', detail: `HTTP ${r.status}` };
}

/** 没有轻量接口的站：只能看关键票在不在、有没有过期 */
function checkByCookieOnly(cookies, site) {
  const present = site.keys.filter((k) => findCookie(cookies, k));
  if (!present.length) return { state: 'missing', detail: `关键票一个都没有（${site.keys.join(' / ')}）` };
  const main = findCookie(cookies, present[0]);
  const exp = expiryState(main);
  if (!exp.ok && exp.text.startsWith('已过期')) {
    return { state: 'expired', detail: `${present[0]} ${exp.text}` };
  }
  return {
    state: 'unverified',
    detail: `关键票在（${present.join(' / ')}），${present[0]} ${exp.text}；没有公开接口，得靠浏览器实际刷一次才算数`,
  };
}

async function main() {
  if (!fs.existsSync(COOKIE_DIR)) {
    console.error('找不到 cookies 目录：' + COOKIE_DIR);
    process.exit(2);
  }

  const results = [];
  for (const site of SITES) {
    const file = site.files.map((f) => path.join(COOKIE_DIR, f)).find((p) => fs.existsSync(p));
    if (!file) {
      results.push({ id: site.id, label: site.label, file: null, state: 'missing', detail: '没有 cookie 文件' });
      continue;
    }
    const cookies = parseNetscape(fs.readFileSync(file, 'utf8'));
    let outcome;
    try {
      if (site.id === 'x') outcome = await checkX(cookies);
      else if (site.id === 'tieba') outcome = await checkTieba(cookies);
      else if (site.id === 'bilibili') outcome = await checkBilibili(cookies);
      else outcome = checkByCookieOnly(cookies, site);
    } catch (error) {
      outcome = { state: 'error', detail: `检查出错：${error?.message ?? error}` };
    }
    results.push({
      id: site.id,
      label: site.label,
      file: path.basename(file),
      cookies: cookies.length,
      mtime: fs.statSync(file).mtime.toISOString(),
      ...outcome,
    });
  }

  const bad = results.filter((r) => r.state === 'expired' || r.state === 'missing' || r.state === 'error');
  const unverified = results.filter((r) => r.state === 'unverified');
  const ok = results.filter((r) => r.state === 'ok');

  const payload = {
    checkedAt: new Date().toISOString(),
    summary: { ok: ok.length, expiredOrMissing: bad.length, unverified: unverified.length, total: results.length },
    results,
  };

  // 落一份快照，方便事后翻
  try {
    fs.writeFileSync(path.join(ROOT, 'state', 'cookie-health.json'), JSON.stringify(payload, null, 2));
  } catch { /* 写不进去不影响主流程 */ }

  if (AS_JSON) {
    console.log(JSON.stringify(payload, null, 2));
  } else if (!ALERT_ONLY || bad.length) {
    const mark = { ok: 'OK  ', expired: '失效', missing: '缺失', error: '出错', unverified: '待验' };
    console.log('cookie 健康检查  ' + new Date().toLocaleString('zh-CN'));
    console.log('-'.repeat(72));
    for (const r of results) {
      console.log(`${(mark[r.state] || r.state).padEnd(4)} ${r.label.padEnd(10)} ${r.detail}`);
    }
    console.log('-'.repeat(72));
    console.log(`合计 ${results.length} 站：有效 ${ok.length}｜失效或缺失 ${bad.length}｜待浏览器复核 ${unverified.length}`);
    if (bad.length) {
      console.log('要补的：' + bad.map((r) => r.label).join('、') + '（浏览器重新登录后导出 Netscape 格式覆盖对应 txt）');
    }
  }

  // 过期了就直接告诉主人，不等他去刷站才发现
  if (NOTIFY && bad.length) {
    const text = [
      'cookie 体检：' + bad.map((r) => r.label + (r.state === 'expired' ? ' 失效了' : ' 不可用')).join('、'),
      bad.map((r) => r.label + '：' + r.detail).join('；'),
      '要补就浏览器重新登录后导出覆盖对应 txt',
    ].join('\n');
    const sent = await notifyOwner(text);
    if (!AS_JSON) console.log('通知主人：' + (sent.ok ? '已发送' : '失败 ' + (sent.error || 'HTTP ' + sent.status)));
  }

  // --alert 是给计划任务用的：有失效时它已经会主动发消息了，退出码就别再标成失败
  // （任务计划程序会把非 0 记为「上次运行失败」，天天飘红没意义）。
  process.exit(ALERT_ONLY ? 0 : (bad.length ? 1 : 0));
}

main();
