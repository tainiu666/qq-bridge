#!/usr/bin/env node
/**
 * 小肥鱼控制台：一个页面看清「开了什么 / 接口指向谁 / 正不正常」，顺手能启停。
 *
 * 为什么单独写一个服务而不是塞进 bridge：
 *   bridge 自己就是要被观察的对象——它挂了的时候，页面得还能开、还能重启它。
 *   所以控制台只依赖 node 标准库，连 token 都自己从 config.json 里读。
 *
 * 端口 7799。桌面快捷方式通过 scripts/start-console-lite.vbs 启动。
 */
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { voiceWatchdogSettings } from '../src/voice-ensure.js';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
// 【2026-12-08】CONSOLE_UI_ROOT：离线回归把 config/state 指到临时目录用，
// 生产不设这个环境变量时仍然是「脚本上一级」，与原来完全一致。
const ROOT = process.env.CONSOLE_UI_ROOT ? path.resolve(process.env.CONSOLE_UI_ROOT) : path.resolve(SCRIPT_DIR, '..');
const PORT = Number(process.env.CONSOLE_UI_PORT || 7799);
// 【2026-12-08】只有「直接运行」才 listen：被离线回归 import 时只导出纯逻辑，
// 不占端口、不起预热定时器、不 spawn pwsh。node scripts/console-ui.mjs 行为完全不变。
const ENTRY = (() => {
  const arg = process.argv[1] ? path.resolve(process.argv[1]) : '';
  const self = fileURLToPath(import.meta.url);
  if (!arg) return false;
  return arg === self || (process.platform === 'win32' && arg.toLowerCase() === self.toLowerCase());
})();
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
import {actions,launchAction,currentOperation} from './ops-control.mjs';
import {taskCount} from './ops-worker.mjs';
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

// 【2026-12-08】本次尝试 id：页面自己点的重启必须能和「这一轮」的报告对上，
// 否则刚点完就会看到上一轮那份「已结束」。形如 a-<base36>-<4 位随机>。
const ATTEMPT_RE = /^[a-z0-9-]{1,40}$/;
function newAttemptId() {
  const tail = Math.random().toString(36).slice(2, 6).padEnd(4, '0');
  const id = 'a-' + Date.now().toString(36) + '-' + tail;
  return ATTEMPT_RE.test(id) ? id : 'a-' + Date.now().toString(36) + '-0000';
}

// 纯函数（页面里也有一份同名实现）：该显示哪一份重启报告。
// 自己发起过（pendingAttempt）而手里的报告不是这一次 → 返回空串 = 「等待本次重启报告…」；
// 没发起过就沿用旧行为，有历史报告显示历史报告。
// running 只影响页面文案（进行中/等待中），不参与「这一轮 vs 上一轮」的判定。
function pickRestartAttempt(input) {
  const src = input && typeof input === 'object' ? input : {};
  const report = src.reportAttempt ? String(src.reportAttempt) : '';
  const pending = src.pendingAttempt ? String(src.pendingAttempt) : '';
  if (pending) return report === pending ? report : '';
  if (report) return report;
  return '';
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
    // 本次尝试 id（报告优先，锁兜底）。页面拿它和自己发起的 attempt 对齐，
    // 对不上就说明这一轮还没写报告，不能把上一轮的历史报告当成本次结果。
    attempt: String(report?.attempt || lock?.attempt || ''),
    report: report || null,
    // 报告里可能带一堆历史警告，页面只留最近 3 条，别把卡片撑爆
    warnings: Array.isArray(report?.warnings) ? report.warnings.slice(-3) : []
  };
}

// 【2026-12-08】健康结论只认真实依据，不再看「端口在监听」：
//   ① 桥接 HTTP 可达  ② DSH 就绪（bridge.dshReady）  ③ SnowLuma 真连上（connected）
//   ④ 账号在线（accountOnline）——③④ 合起来就是需求里的「SnowLuma 真实连接且账号在线」。
// 每项三态：'ok' 健康 / 'bad' 异常 / 'unknown' 未知（数据源缺失一律未知）。
// overall 也是三态（'ok' / 'unknown' / 'bad'），tone 给页面 CSS 用（ok / warn / bad）。
// 关键：'unknown' 绝不能被写成「全部正常」。
// ComfyUI(8188)、TTS/语音克隆(15080)、唱歌引擎、备用号端口都不进这个函数：
// 它们按需拉起、停机是设计状态，不参与整体结论。
function computeServiceHealth(state) {
  const s = state && typeof state === 'object' ? state : {};
  const bridge = s.bridge && typeof s.bridge === 'object' ? s.bridge : null;
  const sl = bridge && bridge.snowluma && typeof bridge.snowluma === 'object' ? bridge.snowluma : null;
  const boolOrNull = (v) => (v === true ? true : (v === false ? false : null));
  const checks = Array.isArray(s.selfcheck) ? s.selfcheck : [];
  const failed = (id) => checks.some((check) => check?.id === id && check.ok === false && !check.standby);
  const reachable = bridge ? boolOrNull(bridge.reachable) : null;
  const dshReady = failed('dsh') ? false : boolOrNull(bridge?.dshReady);
  const connected = failed('snowluma') ? false : boolOrNull(bridge?.connected ?? sl?.connected);
  const accountOnline = bridge && typeof bridge.accountOnline === 'boolean'
    ? bridge.accountOnline
    : (sl ? boolOrNull(sl.accountOnline) : null);
  const tri = (v) => (v === true ? 'ok' : (v === false ? 'bad' : 'unknown'));
  const items = [
    { id: 'bridge', label: '桥接 HTTP', state: tri(reachable), value: reachable },
    { id: 'dsh', label: 'DSH 就绪', state: tri(dshReady), value: dshReady },
    { id: 'snowluma', label: 'SnowLuma 连接', state: tri(connected), value: connected },
    { id: 'account', label: '账号在线', state: tri(accountOnline), value: accountOnline }
  ];
  const guard=s.procs?.guard;
  const desk=s.desktop;
  if(reachable===true && Number.isInteger(guard)){
    items.push({id:'guard',label:'单实例守护',state:tri(guard===1),value:guard});
    if(desk){
      const fresh=Number.isFinite(desk.at)&&Date.now()-desk.at<45000;
      const active=fresh&&desk.status==='ready'&&desk.pid>0;
      items.push({id:'supervisor',label:desk.paused?'自动拉起暂停':!fresh?'桌面守护状态过期':'桌面守护',state:desk.paused?'unknown':tri(active),value:active});
    }
  }
  const keys = {};
  for (const it of items) keys[it.id] = it.state;
  const badItems = items.filter((i) => i.state === 'bad');
  const unknownItems = items.filter((i) => i.state === 'unknown');
  // 「全部停着」：桥接明确不通 + QQ 进程 0 + 所有端口都没监听。这是停机而不是故障，
  // 顶栏该写第三种措辞，比笼统的「有异常」实话。
  const procs = s.procs && typeof s.procs === 'object' ? s.procs : {};
  const ports = Array.isArray(s.ports) ? s.ports : [];
  const anyPort = ports.some((p) => !!(p && p.open));
  const allDown = reachable === false && !(Number(procs.qq) > 0) && !anyPort;
  const namesOf = (st) => items.filter((i) => i.state === st).map((i) => i.label).join('、');
  let overall = 'ok';
  let tone = 'ok';
  let text = '全部正常';
  let detail = '桥接可达 · DSH 已就绪 · SnowLuma 已连接且账号在线';
  const intentional = s.operation?.action==='stop'&&s.operation.result==='ok'&&!s.operation.running
    && reachable===false&&procs.guard===0&&procs.bridge===0;
  if (intentional) {
    overall='stopped';tone='unknown';text='已关闭';detail='已按要求停止桥接与守护，QQ 与 DSH 独立运行';
  } else if (s.operation?.running) {
    overall='running';tone='warn';text='操作中';detail=s.operation.detail;
  } else if (badItems.length) {
    overall = 'bad';
    tone = 'bad';
    text = allDown ? '全部停着' : '有异常';
    detail = '异常：' + namesOf('bad');
    if (unknownItems.length) detail += '；未知：' + namesOf('unknown');
  } else if (unknownItems.length) {
    overall = 'unknown';
    tone = 'warn';
    text = '部分未知';
    detail = '未知：' + namesOf('unknown') + '（数据源缺失，先不当故障）';
  }
  return {
    overall, tone, level: tone, text, detail, keys, items, allDown,
    badCount: badItems.length,
    unknownCount: unknownItems.length,
    okCount: items.length - badItems.length - unknownItems.length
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
  const tFetch = Date.now();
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
    perf.fetch += Date.now() - tFetch;
    clearTimeout(timer);
  }
};

// 【2026-12-08 优化】桥接的 HTTP 查询也缓存。
// /api/selfcheck 要跑一整套探测（跑完要几百毫秒到几秒），状态面板每 5 秒问一次纯浪费；
// /api/status 和 get_login_info 都是秒级不变的东西。动作后统一清掉。
const jsonCache = new Map();
const fetchJsonCached = (url, headers = {}, timeout = 2500, ttl = 8000) => {
  const hit = jsonCache.get(url);
  if (hit && Date.now() - hit.at < ttl) return Promise.resolve(hit.data);
  return fetchJson(url, headers, timeout).then((data) => {
    jsonCache.set(url, { at: Date.now(), data });
    return data;
  });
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

// 【2026-12-08 优化】PowerShell 查询加 8 秒缓存 + 单飞。
// 原来前端每 3 秒刷新一次 /api/state，每次都现 spawn 两次 pwsh 全表扫进程，
// 实测 1.4~1.5 秒/次 → 半个核一直耗在状态面板上。现在同一脚本 8 秒内复用结果，
// 并发请求共享同一个 pending，动作（启动/停止/重启）后立刻清缓存。
const PS_TTL = 20000;
const psCache = new Map();
// 2026-12-08：分项耗时账。冷启动那 1.4 秒到底花在哪，别再靠猜。
// 只在 /api/state?timing=1 时回传，平时零成本（就是几个 Date.now()）。
const perf = { ps: 0, fetch: 0, vram: 0, probe: 0 };
const invalidatePsCache = () => { psCache.clear(); };
const psJson = (script, timeout = 6000, ttl = PS_TTL) => {
  const hit = psCache.get(script);
  if (hit) {
    if (hit.pending) return hit.pending;
    if (Date.now() - hit.at < ttl) return Promise.resolve(hit.data);
  }
  const tPs = Date.now();
  const pending = new Promise((resolve) => {
    // 进程探测失败时，仍显示其他服务的状态。
    try {
      execFile('pwsh', ['-NoProfile', '-NonInteractive', '-Command', script],
        { timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
        (error, stdout) => {
          let data = null;
          if (!(error && !stdout)) {
            try { data = JSON.parse(String(stdout).trim()); } catch { data = null; }
          }
          resolve(data);
        });
    } catch {
      resolve(null);
    }
  }).then((data) => {
    perf.ps += Date.now() - tPs;
    if (psCache.get(script)?.pending === pending) psCache.set(script, { at: Date.now(), data });
    return data;
  });
  psCache.set(script, { at: 0, data: hit ? hit.data : null, pending });
  return pending;
};

/**
 * GPU 显存占用（MB）。8G 卡上画图 / 说话 / 唱歌互相抢显存，
 * 这是控制台最该露一眼的数字——以前整页都看不到显存，出图慢了只能靠猜。
 * @returns {Promise<{usedMB:number,totalMB:number,util:number}|null>}
 */
// 显存读数同样 8 秒缓存：nvidia-smi 每次要起一个进程，3 秒一问纯属浪费。
let vramCache = { at: 0, data: null };
const getVram = () => {
  if (vramCache.data && Date.now() - vramCache.at < PS_TTL) return Promise.resolve(vramCache.data);
  return new Promise((resolve) => {
    // 同上：nvidia-smi 拉不起来（没有驱动 / 沙箱禁止）就是「读不到」，不是故障
    try {
      execFile('nvidia-smi',
        ['--query-gpu=memory.used,memory.total,utilization.gpu', '--format=csv,noheader,nounits'],
        { timeout: 6000, windowsHide: true },
        (error, stdout) => {
          if (error && !stdout) return resolve(vramCache.data || null);
          const first = String(stdout).trim().split(/\r?\n/)[0] || '';
          const parts = first.split(',').map((s) => Number(String(s).trim()));
          if (!Number.isFinite(parts[0])) return resolve(vramCache.data || null);
          const data = { usedMB: parts[0], totalMB: parts[1], util: parts[2] };
          vramCache = { at: Date.now(), data };
          resolve(data);
        });
    } catch {
      resolve(vramCache.data || null);
    }
  });
};

// 【2026-12-08】桥接端口的唯一算法：config.consolePort 合法就用它，否则 3100。
// /api/state 和「完整控制台」入口共用这一个函数，页面链接不会和状态里的 port 打架。
function bridgePortFromConfig(cfg) {
  const p = Number(cfg?.consolePort);
  return Number.isInteger(p) && p > 0 && p <= 65535 ? p : 3100;
}

async function collectState(cfg, consoleToken) {
  perf.ps = 0; perf.fetch = 0; perf.vram = 0; perf.probe = 0;
  const sl = cfg.snowluma || {};
  const bridgePort = bridgePortFromConfig(cfg);
  const bridgeBase = 'http://127.0.0.1:' + bridgePort;
  const voice = voiceWatchdogSettings(cfg.socialV2?.voice?.tts);
  const targets = { ...PORTS, [voice.port]: PORTS[15080], [bridgePort]: PORTS[3100] };
  if (voice.port !== 15080 && bridgePort !== 15080) delete targets[15080];
  if (bridgePort !== 3100 && voice.port !== 3100) delete targets[3100];
  const portsToProbe = Object.keys(targets).map(Number);

  const accounts = onebotAccounts();
  const [portStates, tasks, procCounts, procStart, bridgeStatus, selfcheck, gpu] = await Promise.all([
    Promise.all(portsToProbe.map((p) => probePort(p))),
    psJson("Get-ScheduledTask | Where-Object { $_.TaskName -like 'QQBridge-*' -or $_.TaskName -eq 'QQBridge-HideConsole' } | ForEach-Object { @{ name = $_.TaskName; state = $_.State.ToString() } } | ConvertTo-Json -Compress"),
    psJson(`$roles = @{ bridge='src\\\\bridge\\.js'; guard='guard\\.mjs'; api='api_v2\\.py'; idle='gsv-idle\\.mjs'; snowluma='index[.]mjs'; hider='hide-console-watch\\.ps1'; qq='QQNT|\\\\\\\\QQ\\.exe' }; $out = @{}; foreach ($k in $roles.Keys) { $out[$k] = @(Get-CimInstance Win32_Process | Where-Object { ($k -ne 'guard' -or $_.Name -eq 'node.exe') -and ($_.CommandLine -match $roles[$k] -or $_.ExecutablePath -match $roles[$k]) -and $_.CommandLine -notmatch 'Get-CimInstance' }).Count }; $out | ConvertTo-Json -Compress`),
    psJson(`$roles = @{ bridge='src\\\\bridge\\.js'; guard='guard\\.mjs'; api='api_v2\\.py'; idle='gsv-idle\\.mjs'; snowluma='index[.]mjs'; hider='hide-console-watch\\.ps1'; qq='QQNT|\\\\\\\\QQ\\.exe' }; $out = @{}; foreach ($k in $roles.Keys) { $p = @(Get-CimInstance Win32_Process | Where-Object { ($k -ne 'guard' -or $_.Name -eq 'node.exe') -and ($_.CommandLine -match $roles[$k] -or $_.ExecutablePath -match $roles[$k]) -and $_.CommandLine -notmatch 'Get-CimInstance' } | Sort-Object CreationDate | Select-Object -First 1); if ($p.Count -gt 0) { $out[$k] = @{ pid = $p[0].ProcessId; startedAt = $p[0].CreationDate.ToUniversalTime().ToString('o') } } }; $out | ConvertTo-Json -Compress`),
    fetchJsonCached(bridgeBase + '/api/status', { 'x-console-token': consoleToken }, 2500, 4000),
    fetchJsonCached(bridgeBase + '/api/selfcheck', { 'x-console-token': consoleToken }, 6000, 30000),
    getVram()
  ]);

  // 每个账号端口后面到底是谁：拿它自己的 HTTP token 问 get_login_info
  const identities = await Promise.all(accounts.map(async (a) => {
    const r = await fetchJsonCached(`http://127.0.0.1:${a.httpPort}/get_login_info`, { Authorization: `Bearer ${a.httpToken}` }, 1200, 5000);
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

  // 【2026-12-08】把「端口在监听」换成真实依据，并且一律三态：
  //   true / false = 桥接明确告诉我们的；null = 旧桥接没这个字段、没 snowluma、拿不到状态 → 未知。
  // 未知既不能算健康，也不能算故障，页面必须原样显示「未知」。
  const bridgeData = bridgeStatus.ok ? (bridgeStatus.data || {}) : null;
  const bridgeSnow = bridgeData && bridgeData.snowluma && typeof bridgeData.snowluma === 'object'
    ? bridgeData.snowluma : null;
  const triOf = (v) => (v === true ? true : (v === false ? false : null));
  const dshReady = triOf(bridgeData?.dshReady);
  const dshReadyAt = (() => {
    const raw = bridgeData?.dshReadyAt ?? bridgeData?.boot?.dshReadyAt ?? null;
    const t = Number(raw);
    return Number.isFinite(t) && t > 0 ? t : null;
  })();
  // get_login_info 只有账号身份，在线状态使用网关上报的标志。
  const accountOnline = bridgeSnow && typeof bridgeSnow.accountOnline === 'boolean'
    ? bridgeSnow.accountOnline
    : (bridgeData && typeof bridgeData.accountOnline === 'boolean'
      ? bridgeData.accountOnline
      : null);
  const snowConnected = bridgeSnow && typeof bridgeSnow.connected === 'boolean' ? bridgeSnow.connected : null;
  // 合成项：真连上 且 账号在线 才算好；任一项明确为假就是 false；其余是 null（未知）。
  const snowlumaGood = snowConnected === true && accountOnline === true
    ? true
    : (snowConnected === false || accountOnline === false ? false : null);

  const desktop=readJson(path.join(ROOT,'state','dsh-supervisor.json'))||{};
  if(procCounts?.guard===0||!desktop.at||Date.now()-desktop.at>45000){
    Object.assign(desktop,{status:'stale',paused:false,pid:null,nextRetryAt:null,detail:'守护未运行或状态过期，等待新的心跳'});
  }
  const tasksList = Array.isArray(tasks) ? tasks : (tasks ? [tasks] : []);
  const ports = portStates.map((p) => ({
    ...p,
    label: targets[p.port],
    // 按需服务即使没监听也要标明，否则页面上看起来像是坏了
    lazy: p.port === voice.port || p.port === 9880
  }));

  return {
    at: new Date().toISOString(),
    voice,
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
      mode: bridgeStatus.data?.mode || '',
      // 健康判定的三条真实依据（缺数据一律 null = 未知，页面不能当健康）
      connected: snowConnected,
      dshReady,
      dshReadyAt,
      accountOnline,
      snowlumaGood
    },
    selfcheck: Array.isArray(selfcheck.data) ? selfcheck.data : (selfcheck.data?.checks || []),
    operation: currentOperation(ROOT),
    desktop: {...desktop,
      port:bridgeData?.boot?.dshPort??null,busy:await taskCount(bridgeData?.boot?.dshPort,cfg)},
    restart: restartState()
  };
}

// 7799 直接交给独立工作进程，收到互斥锁持有者确认后才提示已受理。
export function fullRestart(attempt,launch=spawn) {
  return launchAction(ROOT,'restartFull',attempt,launch);
}

// 【2026-12-08 优化】只读文件尾部，不再整份读进来。
// 原来每次刷新都把整个日志读进内存再 split，bridge-stdout.log 已经 2.4MB、
// gsv-task.log 2.8MB，日志只会越长越大，3 秒一次全量读迟早把 IO 和 GC 拖满。
// 现在最多读尾部 128KB（够 10~80 行），按行切，跨行的半个字先丢掉。
const TAIL_BYTES = 128 * 1024;
// size+mtime 没变就直接返回上次的行。日志多数时间不动，
// 前端每 5 秒来问一次，6 个文件全读一遍纯属白干。
const tailCache = new Map();
const tailFile = (rel, n = 14) => {
  try {
    const p = path.join(ROOT, rel);
    const stat = fs.statSync(p);
    const key = p + '|' + n;
    const hit = tailCache.get(key);
    if (hit && hit.size === stat.size && hit.mtime === stat.mtimeMs) return hit.lines;
    const size = stat.size;
    const start = Math.max(0, size - TAIL_BYTES);
    const len = size - start;
    if (len <= 0) return [];
    const buf = Buffer.alloc(len);
    const fd = fs.openSync(p, 'r');
    try { fs.readSync(fd, buf, 0, len, start); } finally { fs.closeSync(fd); }
    let text = buf.toString('utf8');
    if (start > 0) {
      const nl = text.indexOf('\n');
      text = nl >= 0 ? text.slice(nl + 1) : text; // 丢掉被截断的半行
    }
    const lines = text.split(/\r?\n/).filter(Boolean).slice(-n);
    tailCache.set(key, { size: stat.size, mtime: stat.mtimeMs, lines });
    return lines;
  } catch { return []; }
};

// ── 缓存预热（2026-12-08）──────────────────────────────────────────────
// 冷采一次要 1.4 秒（两次 pwsh 全表扫进程），别让用户等这一下。
// 有人看着页面时服务自己每 6 秒采一次，用户请求永远命中 8 秒缓存；
// 一分钟没人看就停，不在没人用的时候烧 CPU。
// 【2026-12-08】/api/state 采集单飞：同一时刻只允许一份 collectState。
// 并发请求共享同一个 in-flight promise；带 fresh=1 的请求排在已有采集之后，
// 而不是并行再开一份（两份 pwsh 全表扫进程会把半个核吃满）。
let stateInFlight = null;
const clearStateCaches = () => {
  invalidatePsCache();
  jsonCache.clear();
  vramCache = { at: 0, data: null };
};
function collectStateShared(cfg, token, fresh = false) {
  if (!fresh && stateInFlight) return stateInFlight;
  const prev = stateInFlight ? stateInFlight.catch(() => {}) : Promise.resolve();
  const run = fresh
    ? prev.then(() => { clearStateCaches(); return collectState(cfg, token); })
    : prev.then(() => collectState(cfg, token));
  const shared = run.finally(() => { if (stateInFlight === shared) stateInFlight = null; });
  stateInFlight = shared;
  return shared;
}

let lastClientHit = 0;
let warming = false;
const warmLog = (msg) => {
  try { fs.appendFileSync(path.join(ROOT, 'state', 'console-ui.log'), new Date().toISOString() + ' [warm] ' + msg + '\n'); } catch {}
};
async function warmLoop() {
  if (warming) { warmLog('skip: 上一轮还没完'); return; }
  // 用户请求正在采的时候不再真采第二份，等它结束下一轮再来
  if (stateInFlight) { warmLog('skip: 有请求正在采集'); return; }
  const idle = Date.now() - lastClientHit;
  // lastClientHit 还是 0 = 服务刚起、还没人访问过：先采一次，
  // 免得用户打开页面第一下干等 1.4 秒。
  if (lastClientHit !== 0 && idle > 60000) {
    warmLog('skip: 已 ' + Math.round(idle / 1000) + ' 秒没人看');
    return;
  }
  warming = true;
  const t0 = Date.now();
  try {
    // 必须强制真采：只在缓存过期后才采会出现「TTL 边界空窗」——
    // 预热命中缓存时不续期，过期那几秒用户请求只能自己等 1.4 秒。
    // 走 collectStateShared(fresh) 而不是直接 collectState：和用户请求共用同一条单飞队列。
    const cfg = readJson(path.join(ROOT, 'config.json'), {}) || {};
    await collectStateShared(cfg, consoleTokenFor(cfg), true);
    // 只有真实探测（>500ms）才写日志，不然每 15 秒一行很快把日志刷满
    const cost = Date.now() - t0;
    if (cost > 500) warmLog('真实探测 ' + cost + 'ms');
  } catch (e) { warmLog('error: ' + (e && e.message ? e.message : String(e))); } finally { warming = false; }
}
// 间隔 5 秒 < 缓存 TTL 8 秒：只要有人看着，请求永远命中热缓存。
// 只在直接运行时起定时器：被 import 时不能自己烧 CPU / spawn pwsh。
if (ENTRY) {
  const warmTimer = setInterval(() => { void warmLoop(); }, 15000);
  // 服务起来 2 秒先预热一次，首个访问者也不用等
  setTimeout(() => { void warmLoop(); }, 2000);
  if (warmTimer.unref) warmTimer.unref();
}

// state/gsv-lazy.log 里混着 api_v2 自己的 uvicorn 输出（INFO:/WARNING: 开头），
// 直接 tail 会被刷屏、看不到我们写的中文行。这里只留自己写的。
const tailLazyLog = (rel, n = 8) => tailFile(rel, n * 8)
  .filter((l) => !/^(INFO|WARNING|ERROR|DEBUG):/.test(String(l).trim()))
  .slice(-n);

const launchSessions = new Map();
function consumeLaunchProof(proof, token) {
  if (!/^[a-f0-9]{64}$/.test(proof)) return null;
  const file = path.join(ROOT, 'state', 'console-launch.sha256');
  try {
    const age = Date.now() - fs.statSync(file).mtimeMs;
    if (age < -1000 || age > 30000) return null;
    const digest = createHash('sha256').update(Buffer.from(proof, 'hex')).digest('hex');
    if (fs.readFileSync(file, 'utf8') !== digest) return null;
    fs.unlinkSync(file);
  } catch { return null; }
  const session = randomBytes(32).toString('hex');
  if (launchSessions.size >= 16) launchSessions.delete(launchSessions.keys().next().value);
  launchSessions.set(session, { token, until: Date.now() + 8 * 3600000 });
  return session;
}

const server = http.createServer(async (req, res) => {
  const send = (code, body, type = 'application/json; charset=utf-8') => {
    res.writeHead(code, {
      'content-type': type,
      // 启动器靠这个头判定「是不是自家运维台」，旧版本靠 HTML 里的固定 DOM id 兜底
      'x-qqbridge-console': 'console-ui',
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
    if (req.method === 'GET' && url.pathname === '/') {
      // 【2026-12-08 主人要求】首屏给一个显眼的「完整控制台」入口：
      // 只指向本机 127.0.0.1、不带任何 token；端口用 config.consolePort（缺省 3100）。
      // 前端拿到 /api/state 后会用 state.bridge.port 再校正一次（那才是真在听的端口）。
      const cfgForLink = readJson(path.join(ROOT, 'config.json'), {}) || {};
      const linkPort = bridgePortFromConfig(cfgForLink);
      const linkUrl = 'http://127.0.0.1:' + linkPort + '/';
      const page = HTML.split('{{FULL_CONSOLE_URL}}').join(linkUrl)
        .split('{{FULL_CONSOLE_PORT}}').join(String(linkPort));
      return send(200, page, 'text/html; charset=utf-8');
    }
    // 【2026-12-08】轻量存活探针：启动器只想知道「进程在不在监听」，
    // 不该为一次探活跑完整 collectState（两轮 pwsh + nvidia-smi）。
    // 放在 Host/Origin 校验之后，安全策略一条不少；任何 2xx 都算活着。
    if (req.method === 'GET' && url.pathname === '/healthz') {
      return send(200, JSON.stringify({
        ok: true,
        pid: process.pid,
        port,
        bootAt: BOOT_AT,
        uptimeMs: Date.now() - BOOT_AT,
        readyInMs: READY_AT ? READY_AT - BOOT_AT : null,
        at: new Date().toISOString()
      }));
    }
    const cfg = readJson(path.join(ROOT, 'config.json'), {});
    const consoleToken = consoleTokenFor(cfg || {});
    if (req.method === 'POST' && ['/api/launch', '/api/full-console'].includes(url.pathname)) {
      if (!consoleToken || req.headers.origin !== 'http://' + host || req.headers['content-type'] !== 'application/json') {
        return send(403, '{"ok":false}');
      }
      if (url.pathname === '/api/launch') {
        const session = consumeLaunchProof(req.headers['x-launch-proof'] || '', consoleToken);
        return session ? send(200, JSON.stringify({ session })) : send(401, '{"ok":false}');
      }
      const grant = launchSessions.get(req.headers['x-launch-session']);
      const supplied = Buffer.from(req.headers['x-console-token'] || '');
      const expected = Buffer.from(consoleToken);
      if (!(grant && grant.until > Date.now() && grant.token === consoleToken)
          && !(supplied.length === expected.length && timingSafeEqual(supplied, expected))) {
        return send(401, '{"ok":false}');
      }
      const bridgePort = bridgePortFromConfig(cfg || {});
      try {
        const response = await fetch('http://127.0.0.1:' + bridgePort + '/api/console/desktop-login', {
          method: 'POST', headers: { 'x-console-token': consoleToken, 'content-type': 'application/json' },
          body: '{}', redirect: 'error', signal: AbortSignal.timeout(4000)
        });
        const code = response.ok && (await response.json()).code;
        if (/^[a-f0-9]{64}$/.test(code)) return send(200, JSON.stringify({ code, port: bridgePort }));
      } catch {}
      return send(503, JSON.stringify({ error: '完整控制台暂时不可用，请确认桥接已启动。' }));
    }
    // 【2026-11-29 主人要求】取消控制台访问令牌锁：本机回环访问不再校验 x-console-token。
    // consoleToken 仍保留，collectState 用它去访问 bridge 的 /api/status。
    if (req.method === 'GET' && url.pathname === '/api/state') {
      lastClientHit = Date.now();
      // ?fresh=1 强制真采（页面「立即刷新」/「立即重试」/ R 键都带它）：
      // 走单飞队列串在已有采集之后，不并行开第二份；不带 fresh 的并发请求共享同一个 in-flight promise。
      const fresh = url.searchParams.get('fresh') === '1';
      const tAll = Date.now();
      const st = await collectStateShared(cfg || {}, consoleToken, fresh);
      // ?timing=1 才回传耗时账，平时不占字段
      if (url.searchParams.get('timing') === '1') {
        st.timing = { total: Date.now() - tAll, ps: perf.ps, fetch: perf.fetch, vram: perf.vram };
      }
      return send(200, JSON.stringify(st));
    }
    if (req.method === 'GET' && url.pathname === '/api/logs') {
      lastClientHit = Date.now();
      return send(200, JSON.stringify({
        start: tailFile('state/start-all.log'),
        // 【2026-12-08】启动入口自己的一本账：VBS/ps1 都写 state/start-console.log。
        // 快捷方式点下去没反应、或者 7799 起不来，这里能直接看到失败原因。
        launcher: tailFile('state/start-console.log', 16),
        bridge: tailFile('state/bridge.log', 10),
        operations: tailFile('state/ops-history.jsonl',40).flatMap(line=>{
          try{
            const o=JSON.parse(line);
            const title={start:'启动',stop:'关闭',restart:'安全重启',restartFull:'完整重启',dshStart:'启动 DSH',dshPause:'暂停守护',dshResume:'恢复守护',dshRestart:'重启 DSH'}[o.action];
            return [new Date(o.finishedAt).toLocaleString('sv-SE')+'  '+title+'  '+o.detail+'  '+((o.finishedAt-o.startedAt)/1000).toFixed(1)+' 秒'];
          }catch{return []}
        }),
        desktop: tailFile('state/guard.log',150).filter(line=>line.includes('[DSH]')).slice(-30),
        stop: tailFile('state/ops-stop.log',30).flatMap(line=>{
          try{
            const o=JSON.parse(line);
            return [new Date(o.at).toLocaleString('sv-SE')+'  '+(o.dshOnly?'单独关闭 DSH':o.withDsh?'服务与 DSH':'服务')+'  已停止 '+o.stopped+' 个进程，剩余 '+(o.remaining+o.dshRemaining)+' 个'];
          }catch{return []}
        }),
        restart: tailFile('state/restart-all.log', 16),
        // 语音按需链路的两本账：管家几点收回的、合成前何时唤醒的（2026-12-02 加）
        // 【2026-12-08】旧管家 gsv-idle.mjs 已退役（回收搬进桥接 + guard 看门狗），
        // 不能再照抄它的日志：那个文件不再更新，面板永远停在「—」，看着就像没生效。
        // 现在现场合成状态行（生效阈值 / 心跳 / 租约 / 旧日志仅作对照）。
        gsvIdle: (() => {
          const lines = [];
          const cfg = readJson(path.join(ROOT, 'config.json'), {});
          const voice = voiceWatchdogSettings(cfg?.socialV2?.voice?.tts);
          lines.push('模式：桥接内置回收，端口 ' + voice.port + '，空闲 ' + voice.idleMinutes + ' 分钟');
          lines.push('兜底：guard 使用相同空闲阈值，无心跳宽限 15 分钟。唱歌租约生效期间暂缓回收。');
          const hb = readJson(path.join(ROOT, 'state', 'gsv-lastuse.json'), null);
          if (hb && Number(hb.at) > 0) {
            const ago = Math.max(0, Date.now() - Number(hb.at));
            const agoText = ago < 60000 ? Math.round(ago / 1000) + ' 秒前'
              : (ago < 3600000 ? Math.round(ago / 60000) + ' 分钟前' : Math.round(ago / 3600000) + ' 小时前');
            lines.push('最近心跳：' + agoText + (hb.reason ? '（' + hb.reason + '）' : ''));
          } else {
            lines.push('最近心跳：无记录（服务没起过，或心跳文件被清）');
          }
          const lease = readJson(path.join(ROOT, 'state', 'gpu-lease.json'), null);
          lines.push('GPU 租约：' + (lease && lease.holder
            ? ('被 ' + lease.holder + ' 占用' + (lease.note ? '（' + lease.note + '）' : ''))
            : '空闲'));
          const legacy = tailFile('state/gsv-idle.log', 4);
          if (legacy && legacy.length) lines.push('— 旧管家日志（退役，仅供对照）—', ...legacy);
          return lines;
        })(),
        gsvLazy: tailLazyLog('state/gsv-lazy.log', 10)
      }));
    }
    if (url.pathname === '/api/action' && req.method === 'POST') {
      // 【2026-12-19】运维动作必须带控制台令牌（与 3100 共用 config.consoleToken / state/console-token）。
      // 本机任意进程都能访问回环端口，仅靠 Host/Origin 检查挡不住本地调用方；读接口保持免令牌，只拦写动作。
      const providedActionToken = String(req.headers['x-console-token'] || '');
      const aTok = Buffer.from(providedActionToken, 'utf8');
      const bTok = Buffer.from(String(consoleToken || ''), 'utf8');
      if (!consoleToken) {
        return send(503, JSON.stringify({ ok: false, error: '未配置控制台令牌：请先在 config.json 设置 consoleToken（16-128 位）或生成 state/console-token' }));
      }
      if (aTok.length !== bTok.length || !timingSafeEqual(aTok, bTok)) {
        return send(401, JSON.stringify({ ok: false, error: '需要控制台令牌（x-console-token）' }));
      }
      // 动作会让进程/端口大变，缓存必须立刻作废，否则面板会拿 8 秒前的旧数据
      clearStateCaches();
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
      if(actions.includes(action)){
        if(restartState().running)return send(409,JSON.stringify({ok:false,error:'重启流程正在运行'}));
        if(ROOT!==path.resolve(SCRIPT_DIR,'..'))return send(503,JSON.stringify({ok:false,error:'隔离控制台不执行正式动作'}));
        const result=await launchAction(ROOT,action,newAttemptId());
        return send(result.ok?200:result.busy?409:500,JSON.stringify(result));
      }
      return send(400, JSON.stringify({ ok: false, error: '未知动作' }));
    }
    return send(404, JSON.stringify({ ok: false, error: 'not found' }));
  } catch (error) {
    return send(500, JSON.stringify({ ok: false, error: error?.message || String(error) }));
  }
});

// 【2026-12-08】端口冲突要给一句人话，而不是一段未捕获异常堆栈。
// 退出码 2 = 端口被占（启动器据此判定「冲突」并报告占用者），1 = 其它监听失败。
server.on('error', (error) => {
  const code = error?.code || '';
  if (code === 'EADDRINUSE') {
    console.error('[console-ui] 端口 ' + PORT + ' 已被占用：' + (error?.message || 'EADDRINUSE'));
    console.error('[console-ui] 处理：先确认 7799 上是不是已经有一份控制台；要换端口就设 CONSOLE_UI_PORT 再重启启动器。');
    process.exit(2);
  }
  console.error('[console-ui] 监听失败：' + (error?.message || String(error)));
  process.exit(1);
});

// 【2026-12-08】只有直接运行才监听；被 import 时保持安静，纯逻辑可离线单测。
if (ENTRY) {
  server.listen(PORT, '127.0.0.1', () => {
    READY_AT = Date.now();
    console.log(`小肥鱼控制台 http://127.0.0.1:${server.address().port}`);
  });
}

// 启动时装配，GET / 与离线回归共用同一份页面。资源路径跟脚本走，和运行时配置目录独立。
function buildPage() {
  const read = (name, encoding = 'utf8') => fs.readFileSync(path.join(SCRIPT_DIR, 'console-7799', name), encoding);
  const script = [
    computeServiceHealth.toString(), pickRestartAttempt.toString(),
    read('format.js'), read('dashboard.js'), read('views.js'), read('poll.js')
  ].join('\n');
  return read('index.html')
    .replace('/* styles */', () => read('style.css'))
    .replace('/* app */', () => script)
    .replace(/\{\{asset:([a-z0-9.-]+)\}\}/g, (_, file) => read('assets/' + file, 'base64'));
}

const HTML = buildPage();

// 【2026-12-08】离线回归入口：纯逻辑 + 页面模板都导出，import 时不监听、不起定时器。
// 直接运行时这些 export 不改变任何行为。
const PAGE_HTML = HTML;
export {
  PAGE_HTML,
  computeServiceHealth,
  pickRestartAttempt,
  restartState,
  collectState,
  collectStateShared,
  newAttemptId,
  server
};
