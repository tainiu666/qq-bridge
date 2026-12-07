#!/usr/bin/env node
/**
 * 小肥鱼控制台：一个页面看清「开了什么 / 接口指向谁 / 正不正常」，顺手能启停。
 *
 * 为什么单独写一个服务而不是塞进 bridge：
 *   bridge 自己就是要被观察的对象——它挂了的时候，页面得还能开、还能重启它。
 *   所以控制台只依赖 node 标准库，连 token 都自己从 config.json 里读。
 *
 * 端口 7799。启动方式见 scripts/start-console.vbs（桌面快捷方式用它）。
 */
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.CONSOLE_UI_PORT || 7799);
const SNOW_HOME = process.env.SNOWLUMA_HOME || 'E:/SnowLuma';
// 【2026-11-14】控制台自己的启动时刻：页面顶栏要显示「启动于 HH:mm:ss · 已运行 x」，
// 让人一眼知道这次是刚拉起来的还是挂了一整天。
const BOOT_AT = Date.now();
// 控制台自己从进程启动到 http 监听完成花了多久（listen 回调里回填）
let READY_AT = 0;

// 安全重启的报告与锁：由 scripts/restart-all.mjs 写，控制台只读。
// 控制台自己不参与重启（7799 不在 stop-all 的杀名单里，也不该在）。
const RESTART_REPORT = path.join(ROOT, 'state', 'restart-all.json');
const RESTART_LOCK = path.join(ROOT, 'state', 'restart-all.lock');
// 告诉编排器"这次是 7799 点的"：计划任务的 Action 固定，报告里的 trigger 不会自己变。
const RESTART_TRIGGER_HINT = path.join(ROOT, 'state', 'restart-trigger.json');
const RESTART_STALE_MS = 15 * 60 * 1000;

// 关心的端口：键是给人看的名字
const PORTS = {
  3100: '桥接 HTTP',
  15080: '语音克隆 GSV',
  8188: 'ComfyUI 画图',
  5099: 'SnowLuma 控制台',
  3000: '小肥鱼 HTTP',
  3001: '小肥鱼 WS',
  3010: '备用号1 HTTP',
  3011: '备用号1 WS',
  3020: '备用号2 HTTP',
  3021: '备用号2 WS'
};

const readJson = (p, fallback = null) => {
  try { return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')); } catch { return fallback; }
};

function consoleTokenFor(cfg) {
  const configured = String(cfg.consoleToken ?? '').trim();
  if (/^[A-Za-z0-9_-]{16,128}$/.test(configured)) return configured;
  try { return fs.readFileSync(path.join(ROOT, 'state/console-token'), 'utf8').trim(); } catch { return ''; }
}

// 浏览器那边的按钮要有"正在重启"的感觉，所以这里把锁也算进去：
// 锁在 + 持有进程活着 + 没过期 = 正在跑。
function restartState() {
  const report = readJson(RESTART_REPORT);
  const lock = readJson(RESTART_LOCK);
  let running = false;
  if (lock && Number.isFinite(Number(lock.pid))) {
    const age = Date.now() - Number(lock.startedAt || 0);
    if (age >= 0 && age <= RESTART_STALE_MS) {
      try { process.kill(Number(lock.pid), 0); running = true; }
      catch (e) { running = e?.code === 'EPERM'; }
    }
  }
  return {
    running,
    trigger: lock?.trigger || '',
    report: report || null,
    // 报告里可能带一堆历史警告，页面只留最近 3 条，别把卡片撑爆
    warnings: Array.isArray(report?.warnings) ? report.warnings.slice(-3) : []
  };
}

const probePort = (port, host = '127.0.0.1', timeout = 700) => new Promise((resolve) => {
  const sock = new net.Socket();
  let done = false;
  const finish = (ok, error = '') => {
    if (done) return;
    done = true;
    try { sock.destroy(); } catch {}
    resolve({ port, open: ok, error });
  };
  sock.setTimeout(timeout);
  sock.once('connect', () => finish(true));
  sock.once('timeout', () => finish(false, 'timeout'));
  sock.once('error', (e) => finish(false, e.code || 'error'));
  sock.connect(port, host);
});

const fetchJson = async (url, headers = {}, timeout = 2500) => {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const r = await fetch(url, { headers, signal: ctrl.signal });
    const text = await r.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = { raw: text.slice(0, 400) }; }
    return { ok: r.ok, status: r.status, data };
  } catch (error) {
    return { ok: false, status: 0, error: error?.name === 'AbortError' ? '超时' : (error?.message || String(error)) };
  } finally {
    clearTimeout(timer);
  }
};

// SnowLuma 每个号一个 onebot_<uin>.json，里面的 HTTP token 才能问「这个端口是谁」
const onebotAccounts = () => {
  const dir = path.join(SNOW_HOME, 'config');
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => /^onebot_\d+\.json$/.test(n)); } catch { return []; }
  const out = [];
  for (const name of names) {
    const cfg = readJson(path.join(dir, name));
    const http = cfg?.networks?.httpServers?.[0];
    const ws = cfg?.networks?.wsServers?.[0];
    if (!http) continue;
    out.push({
      uin: name.replace(/^onebot_|\.json$/g, ''),
      httpPort: Number(http.port),
      wsPort: Number(ws?.port) || 0,
      httpToken: http.accessToken || '',
      wsToken: ws?.accessToken || ''
    });
  }
  return out;
};

const psJson = (script, timeout = 6000) => new Promise((resolve) => {
  execFile('pwsh', ['-NoProfile', '-NonInteractive', '-Command', script],
    { timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
    (error, stdout) => {
      if (error && !stdout) return resolve(null);
      try { resolve(JSON.parse(String(stdout).trim())); } catch { resolve(null); }
    });
});

/**
 * GPU 显存占用（MB）。8G 卡上画图 / 说话 / 唱歌互相抢显存，
 * 这是控制台最该露一眼的数字——以前整页都看不到显存，出图慢了只能靠猜。
 * @returns {Promise<{usedMB:number,totalMB:number,util:number}|null>}
 */
const getVram = () => new Promise((resolve) => {
  execFile('nvidia-smi',
    ['--query-gpu=memory.used,memory.total,utilization.gpu', '--format=csv,noheader,nounits'],
    { timeout: 6000, windowsHide: true },
    (error, stdout) => {
      if (error && !stdout) return resolve(null);
      const first = String(stdout).trim().split(/\r?\n/)[0] || '';
      const parts = first.split(',').map((s) => Number(String(s).trim()));
      if (!Number.isFinite(parts[0])) return resolve(null);
      resolve({ usedMB: parts[0], totalMB: parts[1], util: parts[2] });
    });
});

async function collectState(cfg, consoleToken) {
  const sl = cfg.snowluma || {};
  const configuredPort = Number(cfg.consolePort);
  const bridgePort = Number.isInteger(configuredPort) && configuredPort > 0 && configuredPort <= 65535 ? configuredPort : 3100;
  const bridgeBase = 'http://127.0.0.1:' + bridgePort;
  const portsToProbe = [...new Set(Object.keys(PORTS).map(Number).map(port => port === 3100 ? bridgePort : port))];

  const accounts = onebotAccounts();
  const [portStates, tasks, procCounts, procStart, bridgeStatus, selfcheck, gpu] = await Promise.all([
    Promise.all(portsToProbe.map((p) => probePort(p))),
    psJson("Get-ScheduledTask | Where-Object { $_.TaskName -like 'QQBridge-*' -or $_.TaskName -eq 'QQBridge-HideConsole' } | ForEach-Object { @{ name = $_.TaskName; state = $_.State.ToString() } } | ConvertTo-Json -Compress"),
    psJson(`$roles = @{ bridge='src\\\\bridge\\.js'; guard='guard\\.mjs'; api='api_v2\\.py'; idle='gsv-idle\\.mjs'; snowluma='index[.]mjs'; hider='hide-console-watch\\.ps1'; qq='QQNT|\\\\\\\\QQ\\.exe' }; $out = @{}; foreach ($k in $roles.Keys) { $out[$k] = @(Get-CimInstance Win32_Process | Where-Object { ($_.CommandLine -match $roles[$k] -or $_.ExecutablePath -match $roles[$k]) -and $_.CommandLine -notmatch 'Get-CimInstance' }).Count }; $out | ConvertTo-Json -Compress`),
    psJson(`$roles = @{ bridge='src\\\\bridge\\.js'; guard='guard\\.mjs'; api='api_v2\\.py'; idle='gsv-idle\\.mjs'; snowluma='index[.]mjs'; hider='hide-console-watch\\.ps1'; qq='QQNT|\\\\\\\\QQ\\.exe' }; $out = @{}; foreach ($k in $roles.Keys) { $p = @(Get-CimInstance Win32_Process | Where-Object { ($_.CommandLine -match $roles[$k] -or $_.ExecutablePath -match $roles[$k]) -and $_.CommandLine -notmatch 'Get-CimInstance' } | Sort-Object CreationDate | Select-Object -First 1); if ($p.Count -gt 0) { $out[$k] = @{ pid = $p[0].ProcessId; startedAt = $p[0].CreationDate.ToUniversalTime().ToString('o') } } }; $out | ConvertTo-Json -Compress`),
    fetchJson(bridgeBase + '/api/status', { 'x-console-token': consoleToken }),
    fetchJson(bridgeBase + '/api/selfcheck', { 'x-console-token': consoleToken }),
    getVram()
  ]);

  // 每个账号端口后面到底是谁：拿它自己的 HTTP token 问 get_login_info
  const identities = await Promise.all(accounts.map(async (a) => {
    const r = await fetchJson(`http://127.0.0.1:${a.httpPort}/get_login_info`, { Authorization: `Bearer ${a.httpToken}` }, 1200);
    return {
      ...a,
      httpToken: undefined,
      wsToken: undefined,
      online: r.ok && r.data?.status === 'ok',
      uin: String(r.data?.data?.user_id ?? a.uin),
      nickname: r.data?.data?.nickname ?? '',
      // 端口根本没开的时候不要甩 fetch failed 给用户看，直接说人话
      error: r.ok ? '' : (r.status ? `HTTP ${r.status}` : '端口未开')
    };
  }));

  // 桥接当前指向哪个端口
  const wsTarget = String(sl.wsUrl || '');
  const httpTarget = String(sl.httpUrl || '');
  for (const id of identities) {
    id.bridgeWs = wsTarget.includes(`:${id.wsPort}`);
    id.bridgeHttp = httpTarget.includes(`:${id.httpPort}`);
  }

  const tasksList = Array.isArray(tasks) ? tasks : (tasks ? [tasks] : []);
  const ports = portStates.map((p) => ({
    ...p,
    label: p.port === bridgePort ? '桥接 HTTP' : PORTS[p.port],
    // 按需服务即使没监听也要标明，否则页面上看起来像是坏了
    lazy: p.port === 15080 || p.port === 9880
  }));

  return {
    at: new Date().toISOString(),
    // 控制台自己的启动时刻：页面顶栏直接显示，别让人猜这次是不是刚拉起来的
    console: {
      startedAt: BOOT_AT,
      uptimeMs: Date.now() - BOOT_AT,
      readyInMs: READY_AT ? READY_AT - BOOT_AT : null,
      pid: process.pid,
      port: PORT
    },
    // 每个角色的进程拉起时刻（取最早那个），键同 procs
    procStart: procStart || {},
    // state/start-all.log 的最后写入时间 = 最近一次「启动全部」动作的时间
    startLogMtime: (() => {
      try { return fs.statSync(path.join(ROOT, 'state/start-all.log')).mtimeMs; } catch { return 0; }
    })(),
    ports,
    // 显存一眼可见：读不到就是 null，页面显示「读不到」而不是瞎猜
    gpu: gpu || null,
    tasks: tasksList,
    procs: procCounts || {},
    identities,
    bind: {
      httpUrl: sl.httpUrl || '',
      wsUrl: sl.wsUrl || '',
      follow: sl.followDiscoveredEndpoint !== false,
      httpToken: sl.accessToken ? '(已配置)' : '(空)',
      wsToken: sl.wsAccessToken ? '(已配置)' : '(未配置)'
    },
    bridge: {
      port: bridgePort,
      reachable: bridgeStatus.ok,
      error: bridgeStatus.error || '',
      snowluma: bridgeStatus.data?.snowluma || null,
      mode: bridgeStatus.data?.mode || ''
    },
    selfcheck: Array.isArray(selfcheck.data) ? selfcheck.data : (selfcheck.data?.checks || []),
    restart: restartState()
  };
}

const runTask = (name) => new Promise((resolve) => {
  execFile('schtasks.exe', ['/run', '/tn', name], { timeout: 20000, windowsHide: true },
    (error, stdout, stderr) => resolve({
      ok: !error, name,
      output: String(stdout || stderr || '').trim().slice(0, 300),
      error: error ? (error.message || '') : ''
    }));
});

const tailFile = (rel, n = 14) => {
  try {
    const lines = fs.readFileSync(path.join(ROOT, rel), 'utf8').split(/\r?\n/).filter(Boolean);
    return lines.slice(-n);
  } catch { return []; }
};

// state/gsv-lazy.log 里混着 api_v2 自己的 uvicorn 输出（INFO:/WARNING: 开头），
// 直接 tail 会被刷屏、看不到我们写的中文行。这里只留自己写的。
const tailLazyLog = (rel, n = 8) => tailFile(rel, n * 8)
  .filter((l) => !/^(INFO|WARNING|ERROR|DEBUG):/.test(String(l).trim()))
  .slice(-n);

const server = http.createServer(async (req, res) => {
  const send = (code, body, type = 'application/json; charset=utf-8') => {
    res.writeHead(code, {
      'content-type': type,
      'cache-control': 'no-store',
      'content-security-policy': "frame-ancestors 'none'",
      'x-content-type-options': 'nosniff'
    });
    res.end(body);
  };

  const host = String(req.headers.host || '').toLowerCase();
  const port = req.socket.localPort;
  if (host !== '127.0.0.1:' + port && host !== 'localhost:' + port) {
    return send(403, JSON.stringify({ ok: false, error: '仅支持通过本机地址访问运维台' }));
  }
  let url;
  try { url = new URL(req.url, 'http://' + host); }
  catch { return send(400, JSON.stringify({ ok: false, error: '请求地址无效' })); }
  if (url.host !== host || (req.headers.origin && req.headers.origin !== 'http://' + host)) {
    return send(403, JSON.stringify({ ok: false, error: '请求来源不匹配' }));
  }

  try {
    if (req.method === 'GET' && url.pathname === '/') return send(200, HTML, 'text/html; charset=utf-8');
    const cfg = readJson(path.join(ROOT, 'config.json'), {});
    const consoleToken = consoleTokenFor(cfg || {});
    // 【2026-11-29 主人要求】取消控制台访问令牌锁：本机回环访问不再校验 x-console-token。
    // consoleToken 仍保留，collectState 用它去访问 bridge 的 /api/status。
    if (req.method === 'GET' && url.pathname === '/api/state') return send(200, JSON.stringify(await collectState(cfg || {}, consoleToken)));
    if (req.method === 'GET' && url.pathname === '/api/logs') {
      return send(200, JSON.stringify({
        start: tailFile('state/start-all.log'),
        bridge: tailFile('state/bridge.log', 10),
        stop: tailFile('state/stop-all.log'),
        restart: tailFile('state/restart-all.log', 16),
        // 语音按需链路的两本账：管家几点收回的、合成前何时唤醒的（2026-12-02 加）
        gsvIdle: tailFile('state/gsv-idle.log', 10),
        gsvLazy: tailLazyLog('state/gsv-lazy.log', 10)
      }));
    }
    if (url.pathname === '/api/action' && req.method === 'POST') {
      if (!/^application\/json(?:;|$)/i.test(String(req.headers['content-type'] || ''))) {
        return send(415, JSON.stringify({ ok: false, error: '需要 JSON 请求' }));
      }
      let body = '';
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        body += chunk;
        if (body.length > 4096) return send(413, JSON.stringify({ ok: false, error: '请求过大' }));
      }
      let action = '';
      try { action = JSON.parse(body || '{}').action; } catch {}
      if (action === 'start') return send(200, JSON.stringify(await runTask('QQBridge-Start')));
      if (action === 'stop') return send(200, JSON.stringify(await runTask('QQBridge-Stop')));
      // 重启走计划任务：它由任务调度服务直接创建进程，不在本控制台的进程树里，
      // 所以 stop-all 把我们之外的东西全杀掉时，重启流程照样能跑完。
      if (action === 'restart') {
        try { fs.writeFileSync(RESTART_TRIGGER_HINT, JSON.stringify({ trigger: 'console', at: Date.now() }), 'utf8'); } catch {}
        return send(200, JSON.stringify(await runTask('QQBridge-Restart')));
      }
      return send(400, JSON.stringify({ ok: false, error: '未知动作' }));
    }
    return send(404, JSON.stringify({ ok: false, error: 'not found' }));
  } catch (error) {
    return send(500, JSON.stringify({ ok: false, error: error?.message || String(error) }));
  }
});

server.listen(PORT, '127.0.0.1', () => {
  READY_AT = Date.now();
  console.log(`小肥鱼控制台 http://127.0.0.1:${server.address().port}`);
});

const HTML = String.raw`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>小肥鱼控制台</title>
<style>
  :root{
    --bg:#070c16; --bg2:#0b1424;
    --card:#101a2c; --card2:#16223a; --card3:#1b2a46;
    --line:#1d2a44; --line2:#2b3d60;
    --txt:#e9f0fa; --dim:#93a7c4; --dim2:#5f7ea8;
    --ok:#2fd6a4; --warn:#f6b93b; --bad:#ff6b7a;
    --accent:#4aa8ff; --accent2:#8b5cf6;
    --shadow:0 14px 34px rgba(0,0,0,.42);
    --r:14px;--r-sm:8px;--r-md:10px;--r-lg:14px;
    --fs-xs:11.5px;--fs-sm:12.5px;--fs-md:13px;--fs-base:14px;--fs-lg:18px;--fs-xl:20px;
    --sp-1:4px;--sp-2:8px;--sp-3:12px;--sp-4:16px;--sp-5:22px;
  }
  *{box-sizing:border-box}
  body{margin:0;color:var(--txt);padding:26px 30px 48px;
    font:14px/1.62 "Segoe UI","Microsoft YaHei",system-ui,sans-serif;
    background:
      radial-gradient(1100px 460px at 50% -12%, rgba(74,168,255,.09), transparent 70%),
      linear-gradient(180deg,var(--bg2),var(--bg) 46%);
    background-attachment:fixed}
  ::-webkit-scrollbar{width:11px;height:11px}
  ::-webkit-scrollbar-thumb{background:var(--line2);border-radius:99px;border:3px solid transparent;background-clip:content-box}
  ::-webkit-scrollbar-thumb:hover{background:#3a5079;background-clip:content-box}

  header.hero{display:flex;justify-content:space-between;align-items:center;gap:18px;
    padding:14px 18px;margin-bottom:14px;border-radius:var(--r);position:relative;overflow:hidden;
    border:1px solid var(--line);
    background:linear-gradient(135deg,rgba(74,168,255,.10),rgba(139,92,246,.07) 55%,transparent);
    box-shadow:var(--shadow)}
  header.hero:after{content:"";position:absolute;inset:0;pointer-events:none;
    background:radial-gradient(420px 120px at 0% 0%,rgba(74,168,255,.16),transparent 70%)}
  h1{font-size:20px;margin:0;letter-spacing:.4px;display:flex;align-items:center;gap:9px}
  h1 .logo{font-size:24px;filter:drop-shadow(0 0 10px rgba(74,168,255,.55))}
  .sub{color:var(--dim);font-size:12px;margin-top:6px;display:flex;flex-wrap:wrap;gap:9px;align-items:center}
  .sub #bootLine{color:var(--accent);font-variant-numeric:tabular-nums}
  .sub #stamp{font-variant-numeric:tabular-nums}
  .hero-right{display:flex;flex-direction:column;gap:8px;align-items:flex-end}
  .hero-status{display:inline-flex;align-items:center;gap:10px;padding:9px 17px;border-radius:999px;
    border:1px solid var(--line2);background:rgba(9,15,26,.66);font-size:14px;font-weight:650}
  .hero-status .dot{width:10px;height:10px}
  .hero-bridge{font-size:12px;color:var(--dim);font-variant-numeric:tabular-nums}

  .bar{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:20px}
  button{border:1px solid var(--line2);background:linear-gradient(180deg,var(--card3),var(--card2));color:var(--txt);
    padding:9px 16px;border-radius:var(--r-md);font-size:13px;font-family:inherit;cursor:pointer;white-space:normal;text-align:left;
    transition:transform .14s,border-color .14s,box-shadow .14s}
  button:hover{border-color:var(--accent);transform:translateY(-1px);box-shadow:0 8px 20px rgba(74,168,255,.18)}
  button:active{transform:translateY(0)}
  button.primary{background:linear-gradient(180deg,#3d92e6,#1f66b3);border-color:#5aa4ec;font-weight:650}
  button.danger{background:linear-gradient(180deg,#b03a48,#822634);border-color:#cf5b6a}
  button:disabled{opacity:.45;cursor:default;transform:none;box-shadow:none}

  .pill{display:inline-flex;align-items:center;gap:7px;padding:6px 13px;border-radius:999px;
    background:rgba(16,26,44,.86);border:1px solid var(--line);font-size:12px;color:var(--dim)}
  .dot{width:8px;height:8px;border-radius:50%;background:var(--dim);box-shadow:0 0 0 3px rgba(255,255,255,.04);flex:0 0 auto}
  .dot.ok{background:var(--ok);box-shadow:0 0 10px var(--ok);animation:pulse 2.4s ease-in-out infinite}
  .dot.warn{background:var(--warn);box-shadow:0 0 10px var(--warn)}
  .dot.bad{background:var(--bad);box-shadow:0 0 10px var(--bad)}
  @keyframes pulse{0%,100%{opacity:1}50%{opacity:.45}}

  .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:12px;margin-bottom:20px}
  .card{position:relative;background:linear-gradient(165deg,var(--card2),var(--card));border:1px solid var(--line);
    border-radius:var(--r);padding:15px 17px;transition:transform .16s,border-color .16s,box-shadow .16s}
  .card:hover{border-color:var(--line2)}
  .card.ok{box-shadow:inset 3px 0 0 var(--ok)}
  .card.warn{box-shadow:inset 3px 0 0 var(--warn)}
  .card.bad{box-shadow:inset 3px 0 0 var(--bad)}
  .card .name{font-size:12.5px;color:var(--dim);display:flex;justify-content:space-between;align-items:center;gap:8px}
  .card .val{font-size:18px;font-weight:650;margin-top:7px;word-break:break-all;letter-spacing:.2px;font-variant-numeric:tabular-nums}
  .card .meta{font-size:12px;color:var(--dim);margin-top:5px;font-variant-numeric:tabular-nums}
  .card > table{background:transparent;border:none;border-radius:0}
  .card > table th{background:transparent}

  section{margin-bottom:24px}
  section > h2{font-size:var(--fs-sm);color:var(--dim);font-weight:650;letter-spacing:.4px;margin:0 0 10px;
    display:flex;align-items:center;gap:9px}
  section > h2:before{content:"";width:3px;height:14px;border-radius:2px;
    background:linear-gradient(180deg,var(--accent),var(--accent2))}

  table{width:100%;border-collapse:separate;border-spacing:0;font-size:13px;
    background:linear-gradient(180deg,var(--card2),var(--card));border:1px solid var(--line);
    border-radius:14px;overflow:hidden}
  th,td{text-align:left;padding:10px 13px;border-bottom:1px solid var(--line);vertical-align:middle}
  th{color:var(--dim);font-weight:600;font-size:var(--fs-xs);letter-spacing:.4px;background:rgba(5,10,20,.72)}
  td.num{font-variant-numeric:tabular-nums;text-align:right}
  tbody tr{transition:background .14s}
  tbody tr:hover{background:rgba(74,168,255,.045)}
  tr:last-child td{border-bottom:none}

  code{background:#070d18;border:1px solid var(--line);padding:1px 7px;border-radius:7px;font-size:12px;color:#9ec5ff}
  .tag{font-size:11px;padding:2.5px 9px;border-radius:999px;border:1px solid var(--line);color:var(--dim)}
  .tag.on{color:#06111c;background:var(--ok);border-color:transparent;font-weight:700}
  .tag.used{color:#06111c;background:var(--accent);border-color:transparent;font-weight:700}

  pre{margin:0;background:#050a12;border:1px solid var(--line);border-radius:var(--r-sm);padding:12px 14px;overflow:auto;
    max-height:210px;font-size:12px;color:#9fb4d0;line-height:1.62;font-family:ui-monospace,Consolas,monospace}
  .split{display:grid;grid-template-columns:1fr 1fr;gap:13px}
  .foot{color:var(--dim);font-size:12px;margin-top:8px;line-height:1.7}
  .toast{position:fixed;right:24px;bottom:24px;background:linear-gradient(180deg,var(--card3),var(--card2));
    border:1px solid var(--accent);padding:12px 18px;border-radius:13px;font-size:13px;opacity:0;
    transition:.25s;pointer-events:none;max-width:min(480px,82vw);box-shadow:0 18px 40px rgba(0,0,0,.5)}
  .toast.show{opacity:1}

  @media (min-width:1600px){
    .grid{grid-template-columns:repeat(4,1fr)}
  }
  @media (max-width:1200px){
    .grid{grid-template-columns:repeat(auto-fit,minmax(260px,1fr))}
  }
  @media (max-width:900px){
    body{padding:18px 16px 34px}
    .split{grid-template-columns:1fr}
    header.hero{flex-direction:column;align-items:flex-start}
    .hero-right{align-items:flex-start}
  }

  /* @@THEME_BEGIN@@ */
  /* ===== 浅色玻璃 · 粉橙（白天模式）· 2026-11-24 ===== */
:root{
  --bg:#fdf7f8;--bg2:#fbf0ec;
  --card:rgba(255,255,255,.74);--card2:rgba(255,255,255,.82);--card3:rgba(255,255,255,.94);
  --line:rgba(92,32,46,.10);--line2:rgba(92,32,46,.18);
  --txt:#2a1a22;--dim:#6d5661;--dim2:#8a7480;
  --ok:#0f9d75;--warn:#b7791f;--bad:#d1435b;
  --accent:#ec4899;--accent2:#fb923c;
  --r:20px;--shadow:0 18px 44px rgba(92,32,46,.10);
}
body{background:radial-gradient(900px 600px at 12% -10%,rgba(244,114,182,.15),transparent 60%),radial-gradient(880px 580px at 88% -6%,rgba(251,146,60,.13),transparent 62%),linear-gradient(180deg,#fffafb,#fbf0ec);background-attachment:fixed}
::-webkit-scrollbar-thumb{background:rgba(92,32,46,.18)}
::-webkit-scrollbar-thumb:hover{background:rgba(236,72,153,.32)}
header.hero{background:rgba(255,255,255,.74);border-color:var(--line);backdrop-filter:blur(18px);box-shadow:0 16px 40px rgba(92,32,46,.10)}
header.hero:after{background:radial-gradient(520px 160px at 0% 0%,rgba(244,114,182,.16),transparent 72%)}
h1{color:var(--txt)}
h1 .logo{filter:drop-shadow(0 0 10px rgba(236,72,153,.38))}
.sub{color:var(--dim)}
.sub #bootLine{color:var(--accent)}
.hero-status{background:rgba(255,255,255,.8);border-color:var(--line2);color:var(--txt)}
.hero-bridge{color:var(--dim)}
.card{background:rgba(255,255,255,.74);border-color:var(--line);backdrop-filter:blur(16px);border-radius:20px;box-shadow:0 12px 30px rgba(92,32,46,.08)}
.card:hover{background:rgba(255,255,255,.88);border-color:rgba(236,72,153,.22);box-shadow:0 18px 44px rgba(92,32,46,.12)}
.card .name{color:var(--dim)}
.card .val{color:var(--txt);font-size:21px}
.card .meta{color:var(--dim)}
.dot.ok{animation:glow 2.8s ease-in-out infinite;box-shadow:0 0 0 4px rgba(15,157,117,.16)}
@keyframes glow{0%,100%{box-shadow:0 0 0 4px rgba(15,157,117,.16)}50%{box-shadow:0 0 0 8px rgba(15,157,117,.06)}}
table{background:rgba(255,255,255,.72);border-color:var(--line);border-radius:16px}
th{background:rgba(92,32,46,.035);border-bottom:1px solid var(--line);color:var(--dim2)}
td{border-bottom:1px solid var(--line)}
tbody tr:hover{background:rgba(236,72,153,.045)}
button{background:rgba(255,255,255,.92);border-color:var(--line2);color:var(--txt);border-radius:12px;box-shadow:0 1px 2px rgba(92,32,46,.06)}
button:hover{border-color:var(--accent);box-shadow:0 8px 20px rgba(236,72,153,.15)}
button.primary{background:linear-gradient(135deg,#f472b6,#fb923c);border-color:transparent;color:#fff;font-weight:700}
button.danger{background:rgba(209,67,91,.08);border-color:rgba(209,67,91,.28);color:#b93a4f}
section>h2{color:var(--dim);letter-spacing:.5px}
section>h2:before{background:linear-gradient(180deg,var(--accent),var(--accent2))}
code{background:rgba(236,72,153,.08);border-color:rgba(236,72,153,.18);color:#b4246b}
pre{background:rgba(255,255,255,.78);border-color:var(--line);color:#4a3540}
.tag{color:var(--dim);border-color:var(--line2)}
.tag.on{color:#fff;background:var(--ok);border-color:transparent}
.tag.used{color:#fff;background:var(--accent);border-color:transparent}
.pill{background:rgba(255,255,255,.82);border-color:var(--line);color:var(--dim)}
.toast{background:rgba(255,255,255,.97);border-color:var(--accent);color:var(--txt);box-shadow:0 18px 40px rgba(92,32,46,.16)}
.foot{color:var(--dim)}
  /* @@THEME_END@@ */
</style></head>
<body>
<header class="hero">
  <div>
    <h1><span class="logo">🐋</span>小肥鱼控制台</h1>
    <div class="sub"><span>服务状态 · 接口指向 · 一键启停</span><span id="stamp"></span><span id="bootLine"></span></div>
  </div>
  <div class="hero-right">
    <div class="hero-status"><span class="dot" id="dotOverall"></span><span id="txtOverall">检测中…</span></div>
    <div class="hero-bridge">桥接 <span id="txtBridge">—</span></div>
  </div>
</header>

<div id="dashboard">
<div class="bar">
  <button class="primary" id="btnStart">启动全部</button>
  <button class="danger" id="btnStop">关闭全部</button>
  <button class="danger" id="btnRestart" title="停干净 → 等端口释放 → 按依赖序启动 → 逐服务探活">重启桥接和配套服务（保留 DSH）</button>
</div>

<section><h2>服务</h2><div class="grid" id="cards"></div></section>

<section id="restartSec" style="display:none">
  <h2>安全重启进度</h2>
  <div class="card">
    <div class="name"><span id="rsPhase">—</span><span class="pill" id="rsPill">—</span></div>
    <div class="meta" id="rsMeta" style="margin-top:6px"></div>
    <table style="margin-top:8px"><thead><tr><th style="width:150px">服务</th><th style="width:80px">停止</th><th style="width:80px">启动</th><th>详情</th></tr></thead>
    <tbody id="rsRows"></tbody></table>
  </div>
</section>

<section><h2>接口指向（谁在这个端口上说话）</h2>
  <div class="card" style="padding:6px 10px">
  <table><thead><tr><th>端口</th><th>账号</th><th>昵称</th><th>在线</th><th>桥接用</th></tr></thead>
  <tbody id="idTable"></tbody></table></div>
  <div class="foot" id="bindFoot"></div>
</section>

<section><h2>健康检查</h2>
  <div class="card" style="padding:6px 10px">
  <table><thead><tr><th style="width:40px"></th><th>项目</th><th>详情</th></tr></thead>
  <tbody id="checkTable"></tbody></table></div>
</section>

<section class="split">
  <div><h2>启动日志 <span id="lastStart" style="color:#4aa8ff;text-transform:none;letter-spacing:0"></span></h2><pre id="logStart">—</pre></div>
  <div><h2>桥接日志</h2><pre id="logBridge">—</pre></div>
</section>

<section class="split">
  <div><h2>语音空闲管家 <span style="color:#4aa8ff;text-transform:none;letter-spacing:0">几点把她回收了</span></h2><pre id="logGsvIdle">—</pre></div>
  <div><h2>语音唤醒记录</h2><pre id="logGsvLazy">—</pre></div>
</section>
</div>

<div class="toast" id="toast"></div>

<script>
const $ = (s) => document.querySelector(s);
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
const dotClass = (ok, warn) => ok ? 'ok' : (warn ? 'warn' : 'bad');
// 时间显示：拉起时刻精确到秒，运行时长按人话给（x 天 x 时 / x 时 x 分 / x 分 x 秒）
const fmtClock = (v) => {
  if (!v) return '—';
  const t = typeof v === 'number' ? v : new Date(v).getTime();
  if (!Number.isFinite(t) || t <= 0) return '—';
  try { return new Date(t).toLocaleTimeString('zh-CN', { hour12: false }); } catch { return '—'; }
};
const fmtDur = (ms) => {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  if (d > 0) return d + ' 天 ' + h + ' 时';
  if (h > 0) return h + ' 时 ' + m + ' 分';
  if (m > 0) return m + ' 分 ' + sec + ' 秒';
  return sec + ' 秒';
};
// 启动耗时：一秒以下给毫秒，超过给一位小数的秒
const fmtSpeed = (ms) => {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return Math.round(ms) + ' 毫秒';
  if (ms < 60000) return (ms / 1000).toFixed(ms < 10000 ? 1 : 0) + ' 秒';
  return fmtDur(ms);
};

let busy = false;
function toast(msg, ms = 3200) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(t._t); t._t = setTimeout(() => t.classList.remove('show'), ms);
}

function card(name, value, meta, state, boot, speed) {
  const sub = [];
  if (boot) sub.push('拉起于 ' + boot);
  if (Number.isFinite(speed)) sub.push('启动 ' + fmtSpeed(speed));
  return '<div class="card ' + (state || '') + '"><div class="name"><span>' + esc(name) + '</span>' +
    '<span class="dot ' + state + '"></span></div>' +
    '<div class="val">' + esc(value) + '</div><div class="meta">' + esc(meta) + '</div>' +
    (sub.length ? '<div class="meta" style="color:var(--dim2)">' + esc(sub.join(' · ')) + '</div>' : '') + '</div>';
}

function render(s) {
  const port = (p) => s.ports.find((x) => x.port === p) || { open: false };
  const proc = s.procs || {};
  const ps = s.procStart || {};
  // 每个角色最早的进程拉起时刻（ISO 字符串），取不到就给空串、卡片不显示那一行
  const bootOf = (k) => (ps[k] && ps[k].startedAt ? fmtClock(ps[k].startedAt) : '');
  // 启动速度：最近一次「安全重启全部」报告里每个服务的实测就绪耗时（readyInMs）。
  // 常驻进程没法事后补测，只有重启时会量一次，所以这里明确标成「最近一次」的数据。
  const repSvc = (s.restart && s.restart.report && s.restart.report.services) || [];
  const speedByLabel = (label) => {
    const hit = repSvc.find((x) => x && x.label === label);
    return hit && Number.isFinite(hit.readyInMs) ? hit.readyInMs : NaN;
  };
  // 卡片标题和重启报告里的服务名不是一套叫法，显式对齐，不靠猜
  const SPEED_LABEL = {
    qq: 'QQ 客户端', snowluma: 'SnowLuma WebUI', fish: '小肥鱼 HTTP',
    bridge: '桥接 HTTP', api: '语音克隆 GSV', comfyui: 'ComfyUI 画图',
    guard: '看门狗', hider: '藏黑框'
  };
  const speedOf = (k) => (SPEED_LABEL[k] ? speedByLabel(SPEED_LABEL[k]) : NaN);
  const sl = s.bridge.snowluma || {};
  const bridgePort = s.bridge.port;
  const gsvOk = port(15080).open;
  const gpu = s.gpu || null;
  // 唱歌引擎（seed-vc）只在自检里有：主页也该一眼看到能不能唱
  const svcCheck = (s.selfcheck || []).find((c) => c.id === 'svc') || null;
  // 顶栏：控制台自己是几点被拉起来的、已经跑了多久
  const bootLine = document.getElementById('bootLine');
  if (bootLine) {
    if (s.console && s.console.startedAt) {
      const ready = Number.isFinite(s.console.readyInMs) ? ' · 拉起 ' + fmtSpeed(s.console.readyInMs) : '';
      bootLine.textContent = '· 控制台启动于 ' + fmtClock(s.console.startedAt) +
        ' · 已运行 ' + fmtDur(Date.now() - Number(s.console.startedAt)) + ready +
        ' · PID ' + s.console.pid;
    } else {
      bootLine.textContent = '';
    }
  }
  // 「启动日志」标题旁：最近一次启动全部是什么时候（按 start-all.log 的最后写入时间）
  const lastStart = document.getElementById('lastStart');
  if (lastStart) {
    lastStart.textContent = s.startLogMtime ? '· 最近一次启动 ' + fmtClock(s.startLogMtime) : '';
  }

  $('#cards').innerHTML = [
    card('QQ 客户端', (proc.qq || 0) + ' 个进程', proc.qq ? '本体在跑，SnowLuma 才能注入' : '没开，账号不会上线', proc.qq ? 'ok' : 'bad', bootOf('qq'), speedOf('qq')),
    card('SnowLuma 网关', port(5099).open ? '在线' : '离线', 'hook 宿主 · 5099',
      port(5099).open ? 'ok' : 'bad', bootOf('snowluma'), speedOf('snowluma')),
    card('小肥鱼账号链路', port(3000).open && port(3001).open ? 'HTTP+WS 都在' : '缺端口',
      '3000 / 3001', port(3000).open && port(3001).open ? 'ok' : 'bad', '', speedOf('fish')),
    card('桥接', s.bridge.reachable ? (sl.connected ? '已连 SnowLuma' : '没连上') : '无响应',
      s.bridge.reachable ? ('模式 ' + (s.bridge.mode || '?') + ' · ' + bridgePort) : (bridgePort + ' 无法读取状态'),
      s.bridge.reachable ? dotClass(sl.connected, !sl.connected) : 'bad', bootOf('bridge'), speedOf('bridge')),
    // 语音克隆是按需唤醒的（2026-12-02 起）：平时端口没监听是设计状态，绝不能再判红。
    // 真正的故障是「端口开着却不响应」，那件事归自检的 gsv 项管。
    card('语音克隆', gsvOk ? '端口就绪' : '按需待命',
      'GPT-SoVITS · 15080' + (gsvOk ? '' : '（开口才拉起，6~17 秒）'),
      gsvOk ? 'ok' : '', bootOf('api'), speedOf('api')),
    card('唱歌引擎', svcCheck && svcCheck.ok ? '就绪' : '缺件',
      svcCheck && svcCheck.ok ? 'seed-vc · 唱一次起一个进程，唱完就退'
        : (svcCheck ? String(svcCheck.detail).slice(0, 60) : '读不到自检结果（桥接可能没起）'),
      svcCheck && svcCheck.ok ? 'ok' : 'bad'),
    card('空闲管家', (proc.idle || 0) + ' 个',
      proc.idle ? '按时回收语音服务，省约 2GB 显存'
        : '没在跑！语音服务将永不被回收，显存会一直被占',
      proc.idle ? 'ok' : 'warn', bootOf('idle'), speedOf('idle')),
    card('显存', gpu ? (gpu.usedMB + ' / ' + gpu.totalMB + ' MiB') : '读不到',
      (gpu && Number.isFinite(gpu.util) ? ('GPU 占用 ' + gpu.util + '%') : 'nvidia-smi 不可用') +
        ' · ' + (port(8188).open ? 'ComfyUI 在跑' : 'ComfyUI 歇着') +
        ' / ' + (gsvOk ? 'TTS 在跑' : 'TTS 待命'),
      gpu ? (gpu.usedMB / (gpu.totalMB || 1) > 0.9 ? 'warn' : 'ok') : 'warn'),
    card('画图引擎', port(8188).open ? '在线' : '离线', 'ComfyUI · 8188（空闲会自己卸模型）',
      port(8188).open ? 'ok' : 'bad', '', speedOf('comfyui')),
    card('语音心跳', sl.lastPacketAgoMs != null ? Math.round(sl.lastPacketAgoMs / 1000) + ' 秒前' : '—',
      sl.lastPacketKind || '还没收到包', sl.silent ? 'warn' : (sl.connected ? 'ok' : 'bad')),
    card('看门狗', (proc.guard || 0) + ' 个', '挂了会拉起桥接', proc.guard ? 'ok' : 'warn', bootOf('guard'), speedOf('guard')),
    card('藏黑框', (proc.hider || 0) + ' 个', '只隐藏 SnowLuma 的控制台', proc.hider ? 'ok' : 'warn', bootOf('hider'), speedOf('hider'))
  ].join('');

  const ident = s.identities || [];
  $('#idTable').innerHTML = ident.length ? ident.map((a) =>
    '<tr><td><code>' + esc(a.httpPort) + '</code> / <code>' + esc(a.wsPort) + '</code></td>' +
    '<td>' + esc(a.uin) + '</td><td>' + (a.nickname ? esc(a.nickname) : '<span style="color:var(--dim2)">' + esc(a.error || '未登录') + '</span>') + '</td>' +
    '<td><span class="tag ' + (a.online ? 'on' : '') + '">' + (a.online ? '在线' : '离线') + '</span></td>' +
    '<td>' + (a.bridgeWs || a.bridgeHttp ? '<span class="tag used">当前使用</span>' : '<span class="tag">—</span>') + '</td></tr>'
  ).join('') : '<tr><td colspan="5" style="color:#8ba0bd">读不到 SnowLuma 的账号配置</td></tr>';

  $('#bindFoot').innerHTML = '桥接指向：HTTP <code>' + esc(s.bind.httpUrl || '未设置') + '</code> · WS <code>' +
    esc(s.bind.wsUrl || '未设置') + '</code> · 端点跟随 <code>' + (s.bind.follow ? '开' : '关') + '</code>' +
    ' · HTTP token ' + esc(s.bind.httpToken) + ' · WS token ' + esc(s.bind.wsToken);

  const checks = s.selfcheck || [];
  $('#checkTable').innerHTML = checks.length ? checks.map((c) =>
    '<tr><td><span class="dot ' + (c.ok ? 'ok' : 'bad') + '"></span></td><td>' + esc(c.label || c.id) +
    '</td><td style="color:var(--dim2)">' + esc(c.detail) + '</td></tr>'
  ).join('') : '<tr><td colspan="3" style="color:#8ba0bd">桥接没起来，暂时拿不到自检结果</td></tr>';

  // 15080 不再计入「是否全部正常」：它是按需服务，平时关着才是设计状态。
  const allOk = proc.qq > 0 && port(5099).open && port(3000).open && port(3001).open && s.bridge.reachable;
  const any = port(3000).open || port(bridgePort).open || port(5099).open;
  $('#dotOverall').className = 'dot ' + (allOk ? 'ok' : (any ? 'warn' : 'bad'));
  $('#txtOverall').textContent = allOk ? '全部正常' : (any ? '部分在跑' : '全部停着');
  $('#txtBridge').textContent = s.bridge.reachable ? (sl.connected ? '已连接' : '未连接') : '无响应';
  $('#stamp').textContent = '· ' + new Date(s.at).toLocaleTimeString('zh-CN');
  renderTasks(s.tasks || []);
  renderRestart(s.restart);
}

function renderTasks(tasks) {
  const map = {};
  for (const t of tasks) map[t.name] = t.state;
  const el = document.querySelector('#bindFoot');
  el.dataset.tasks = JSON.stringify(map);
}

const RS_PHASE = { init: '准备', baseline: '记录基线', stopping: '正在停止', releasing: '等端口释放',
  launching: '正在启动', verifying: '正在探活', done: '已结束' };
const RS_RESULT = { ok: '全部正常', degraded: '部分降级', failed: '有关键失败', busy: '已在重启中' };

function tag(v) {
  if (!v) return '<span class="tag">—</span>';
  if (v === 'ready' || v === 'closed') return '<span class="tag on">' + v + '</span>';
  if (v === 'slow' || v === 'forced') return '<span class="tag used">' + v + '</span>';
  if (v === 'failed' || v === 'timeout') return '<span class="tag" style="color:#ff6b7a;border-color:#ff6b7a">' + v + '</span>';
  return '<span class="tag">' + esc(v) + '</span>';
}

function renderRestart(rs) {
  const sec = $('#restartSec');
  if (!sec) return;
  const rep = rs && rs.report;
  if (!rs || (!rs.running && !rep)) { sec.style.display = 'none'; return; }
  sec.style.display = '';

  const rb = $('#btnRestart');
  if (rb) rb.disabled = !!rs.running;

  $('#rsPhase').textContent = (RS_PHASE[rep?.phase] || rep?.phase || '—') +
    (rs.running ? '（进行中）' : '') + (rep?.trigger ? ' · 由 ' + rep.trigger + ' 发起' : '');

  const state = rs.running ? 'warn' : (rep?.result === 'ok' ? 'ok' : (rep?.result === 'failed' ? 'bad' : 'warn'));
  $('#rsPill').innerHTML = '<span class="dot ' + state + '"></span><span>' +
    (rs.running ? '运行中' : (RS_RESULT[rep?.result] || '—')) + '</span>';

  const when = rep?.finishedAt || rep?.startedAt;
  const bits = [];
  if (when) bits.push(new Date(when).toLocaleString('zh-CN'));
  if (Number.isFinite(rep?.durationMs)) bits.push('耗时 ' + (rep.durationMs / 1000).toFixed(1) + ' 秒');
  if (rep?.release) bits.push(rep.release.ok ? '端口已全部释放' : '端口释放不完整');
  if (rs.warnings && rs.warnings.length) bits.push(rs.warnings.join('；'));
  $('#rsMeta').textContent = bits.join(' · ');

  const rows = rep?.services || [];
  $('#rsRows').innerHTML = rows.length ? rows.map((s) =>
    '<tr><td>' + esc(s.label) + (s.port ? ' <code>' + esc(s.port) + '</code>' : '') + '</td>' +
    '<td>' + tag(s.stop) + '</td><td>' + tag(s.start) + '</td>' +
    '<td style="color:#8ba0bd">' + esc(s.detail || (Number.isFinite(s.readyInMs) ? (s.readyInMs / 1000).toFixed(1) + ' 秒' : '')) + '</td></tr>'
  ).join('') : '<tr><td colspan="4" style="color:#8ba0bd">还没有明细</td></tr>';
}

let refreshing = false;
async function consoleRequest(route, options = {}) {
  const response = await fetch(route, { ...options, cache: 'no-store' });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'HTTP ' + response.status);
  return data;
}

async function refresh() {
  if (refreshing) return;
  refreshing = true;
  try {
    const [state, lg] = await Promise.all([consoleRequest('/api/state'), consoleRequest('/api/logs')]);
    render(state);
    $('#logStart').textContent = (lg.start || []).slice(-10).join('\n') || '—';
    $('#logBridge').textContent = (lg.bridge || []).slice(-10).join('\n') || '—';
    $('#logGsvIdle').textContent = (lg.gsvIdle || []).slice(-10).join('\n') || '—';
    $('#logGsvLazy').textContent = (lg.gsvLazy || []).slice(-10).join('\n') || '—';
  } catch (e) {
    $('#txtOverall').textContent = '控制台读不到状态：' + e.message;
    $('#dotOverall').className = 'dot bad';
  } finally {
    refreshing = false;
  }
}

const ACT = {
  start: { tip: '正在启动…（SnowLuma 注入 + 模型加载，约 60~180 秒）', done: '启动指令已下达，看下面的日志' },
  stop: { tip: '正在关闭…', done: '关闭指令已下达', confirm: '确定关闭全部服务？（QQ 客户端不会被关）' },
  restart: {
    tip: '正在安全重启…先停干净、等端口释放、再按依赖序拉起，约 60~240 秒，别关这个页面',
    done: '重启指令已下达，进度看「安全重启进度」',
    confirm: '确定重启桥接和配套服务？DSH 和当前 DSH 会话将保留。\n\n流程：停止已确认归属的进程 → 等端口释放 → 按依赖顺序启动 → 逐个探活。'
  }
};

async function act(action) {
  if (busy) return;
  const meta = ACT[action] || {};
  if (meta.confirm && !confirm(meta.confirm)) return;
  busy = true;
  for (const id of ['#btnStart', '#btnStop', '#btnRestart']) $(id).disabled = true;
  toast(meta.tip, 90000);
  try {
    const d = await consoleRequest('/api/action', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action })
    });
    toast(d.ok ? meta.done : ('失败：' + (d.error || d.output)), d.ok ? 5000 : 7000);
  } catch (e) {
    toast('指令发送失败：' + e.message, 7000);
  } finally {
    busy = false;
    for (const id of ['#btnStart', '#btnStop', '#btnRestart']) $(id).disabled = false;
    setTimeout(refresh, 1200);
  }
}

$('#btnStart').onclick = () => act('start');
$('#btnStop').onclick = () => act('stop');
$('#btnRestart').onclick = () => act('restart');
refresh();
setInterval(refresh, 3000);
</script>
</body></html>`;
