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
import { timingSafeEqual } from 'node:crypto';
import { execFile } from 'node:child_process';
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
  if (badItems.length) {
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
    psJson(`$roles = @{ bridge='src\\\\bridge\\.js'; guard='guard\\.mjs'; api='api_v2\\.py'; idle='gsv-idle\\.mjs'; snowluma='index[.]mjs'; hider='hide-console-watch\\.ps1'; qq='QQNT|\\\\\\\\QQ\\.exe' }; $out = @{}; foreach ($k in $roles.Keys) { $out[$k] = @(Get-CimInstance Win32_Process | Where-Object { ($_.CommandLine -match $roles[$k] -or $_.ExecutablePath -match $roles[$k]) -and $_.CommandLine -notmatch 'Get-CimInstance' }).Count }; $out | ConvertTo-Json -Compress`),
    psJson(`$roles = @{ bridge='src\\\\bridge\\.js'; guard='guard\\.mjs'; api='api_v2\\.py'; idle='gsv-idle\\.mjs'; snowluma='index[.]mjs'; hider='hide-console-watch\\.ps1'; qq='QQNT|\\\\\\\\QQ\\.exe' }; $out = @{}; foreach ($k in $roles.Keys) { $p = @(Get-CimInstance Win32_Process | Where-Object { ($_.CommandLine -match $roles[$k] -or $_.ExecutablePath -match $roles[$k]) -and $_.CommandLine -notmatch 'Get-CimInstance' } | Sort-Object CreationDate | Select-Object -First 1); if ($p.Count -gt 0) { $out[$k] = @{ pid = $p[0].ProcessId; startedAt = $p[0].CreationDate.ToUniversalTime().ToString('o') } } }; $out | ConvertTo-Json -Compress`),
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
    restart: restartState()
  };
}

const runTask = (name) => new Promise((resolve) => {
  // 动作失败必须变成一条可读的 {ok:false,error}，而不是 500。
  // 页面上的 toast 就是靠这个字段告诉人「到底哪一步没成」。
  try {
    execFile('schtasks.exe', ['/run', '/tn', name], { timeout: 20000, windowsHide: true },
      (error, stdout, stderr) => resolve({
        ok: !error, name,
        output: String(stdout || stderr || '').trim().slice(0, 300),
        error: error ? (error.message || '') : ''
      }));
  } catch (e) {
    resolve({ ok: false, name, output: '', error: e?.message || String(e) });
  }
});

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
        stop: tailFile('state/stop-all.log'),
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
      if (action === 'start') return send(200, JSON.stringify(await runTask('QQBridge-Start')));
      if (action === 'stop') return send(200, JSON.stringify(await runTask('QQBridge-Stop')));
      // 重启走计划任务：它由任务调度服务直接创建进程，不在本控制台的进程树里，
      // 所以 stop-all 把我们之外的东西全杀掉时，重启流程照样能跑完。
      if (action === 'restart') {
        // 本次尝试 id 一起写进 trigger.json：编排器把它带进报告，页面只认这一轮，
        // 不会刚点完就显示上一次的「已结束」。attempt 也回给页面（同一个值）。
        const attempt = newAttemptId();
        try {
          fs.writeFileSync(RESTART_TRIGGER_HINT, JSON.stringify({ trigger: 'console', attempt, at: Date.now() }), 'utf8');
        } catch {}
        const result = await runTask('QQBridge-Restart');
        return send(200, JSON.stringify({ ...result, attempt }));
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

const HTML = String.raw`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#f8f1f3" media="(prefers-color-scheme:light)">
<meta name="theme-color" content="#0d0a0b" media="(prefers-color-scheme:dark)">
<title>小肥鱼控制台</title>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'%3E%3Ctext y='.9em' font-size='90'%3E%F0%9F%90%9F%3C/text%3E%3C/svg%3E">
<style>
  :root{
    color-scheme:light dark;
    /* 语义色板：浅/深两套外观只换值，规则只写一遍（2026-12-14 视觉升级）。
       暖中性底 + 玫红强调 + 青绿 ok：中性色不再是冷灰，白卡落在暖白上会「亮」起来，
       这就是旧版粉橙玻璃想给人的暖意，只是现在靠底色和一种强调色给，不靠十层渐变。 */
    /* 底色比上一版再暖一档：白卡要能从底上「浮」出来，太淡就糊成一片（实测 #fbf7f8 时卡与底的差只有 3 个色阶）。 */
    --bg:#f8f1f3; --surface:#ffffff; --surface-2:#fdfafb; --surface-3:#f4edef;
    --sep:rgba(72,42,55,.13); --sep-strong:rgba(72,42,55,.26);
    --label:#1f1a1d; --label-2:#6b5f66; --label-3:#9c8d95;
    --accent:#c2185b; --accent-press:#a1134d; --accent-fill:#c2185b; --accent-fill-hover:#a1134d; --accent-soft:rgba(194,24,91,.10);
    --ok:#127a63; --ok-soft:rgba(18,122,99,.10);
    --warn:#9a5b00; --warn-soft:rgba(154,91,0,.10);
    --bad:#b3261e; --bad-soft:rgba(179,38,30,.09);
    --glass:rgba(255,252,253,.52);
    /* toast 浮在内容上方，字要读得清，所以比工具栏再实一点 */
    --glass-strong:rgba(255,252,253,.68);
    --shadow-1:0 1px 2px rgba(75,35,50,.06);
    --shadow-2:0 12px 32px rgba(75,35,50,.16);
    --r-lg:16px; --r:12px; --r-sm:8px; --r-pill:999px;
    /* 字号直接对齐 macOS 内建文字样式：Caption 11 / Callout 12 / Body 13 / Title 3 15 / Title 2 17 / Title 1 22 / Large Title 26 */
    --fs-1:11px; --fs-2:12px; --fs-3:13px; --fs-4:15px; --fs-5:17px; --fs-6:22px; --fs-7:26px;
    --content:1600px;
    --ease:cubic-bezier(.2,.7,.3,1);
  }
  @media (prefers-color-scheme:dark){
    :root{
      /* 深色也用暖中性（偏棕的黑），不是纯黑的冷灰——同一个色系换亮度，只是一个变量的差。 */
      --bg:#0d0a0b; --surface:#1c1819; --surface-2:#151112; --surface-3:#2a2426;
      --sep:rgba(240,225,232,.14); --sep-strong:rgba(240,225,232,.28);
      --label:#f7f3f4; --label-2:#a89aa1; --label-3:#8d8188;
      --accent:#ff6b9d; --accent-press:#ff9cbd; --accent-fill:#c2185b; --accent-fill-hover:#a1134d; --accent-soft:rgba(255,107,157,.16);
      --ok:#3ddc97; --ok-soft:rgba(61,220,151,.16);
      --warn:#ffc152; --warn-soft:rgba(255,193,82,.16);
      --bad:#ff6f61; --bad-soft:rgba(255,111,97,.16);
      --glass:rgba(28,24,25,.52);
      --glass-strong:rgba(26,22,23,.7);
      --shadow-1:0 1px 2px rgba(0,0,0,.5);
      --shadow-2:0 14px 36px rgba(0,0,0,.6);
    }
  }
  *{box-sizing:border-box}
  html{background:var(--bg)}
  body{margin:0 auto;max-width:var(--content);padding:22px 28px 56px;color:var(--label);
    font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI Variable Text","Segoe UI","Microsoft YaHei",system-ui,sans-serif;
    font-size:var(--fs-3);line-height:1.55;
    background:radial-gradient(820px 360px at 50% -6%,var(--accent-soft),transparent 72%) no-repeat;
    -webkit-font-smoothing:antialiased}
  ::selection{background:var(--accent-soft)}
  ::-webkit-scrollbar{width:10px;height:10px}
  ::-webkit-scrollbar-thumb{background:var(--sep-strong);border-radius:99px;border:3px solid transparent;background-clip:content-box}
  ::-webkit-scrollbar-thumb:hover{background:var(--label-3);background-clip:content-box}
  :focus-visible{outline:2px solid var(--accent);outline-offset:2px;border-radius:4px}
  @media (prefers-reduced-motion:reduce){
    *,*:before,*:after{animation-duration:.001ms!important;animation-iteration-count:1!important;transition-duration:.001ms!important}
  }
  header.hero{display:flex;align-items:center;justify-content:space-between;gap:20px;padding:15px 18px;
    margin-bottom:12px;border-radius:var(--r-lg);background:var(--surface)}
  .brand{display:flex;align-items:center;gap:13px;min-width:0}
  .tile{width:40px;height:40px;flex:none;display:flex;align-items:center;justify-content:center;
    border-radius:12px;background:var(--accent-soft)}
  .mark{width:22px;height:22px;display:block;fill:var(--accent)}
  h1{margin:0;font-size:var(--fs-6);line-height:1.18;font-weight:650;letter-spacing:-.012em}
  .sub{display:flex;flex-wrap:wrap;align-items:center;gap:2px 10px;margin-top:4px;
    font-size:var(--fs-2);color:var(--label-2);font-variant-numeric:tabular-nums}
  .sub > span + span:before{content:"·";margin-right:9px;color:var(--label-3)}
  .hero-right{display:flex;flex-direction:column;align-items:flex-end;gap:8px;flex:none}
  /* 整页结论是主角：按 layout.md「按重要性排序」给它 Title 1 的字号，而不是塞进 13px 的药丸里。
     状态点保留缓慢呼吸，用来说明「在实时刷新」，不是装饰动画。 */
  .hero-status{display:inline-flex;align-items:center;gap:10px;font-size:var(--fs-6);font-weight:650;
    letter-spacing:-.012em;line-height:1.2;white-space:nowrap}
  .hero-status .dot{width:10px;height:10px}
  .hero-status .dot.ok{animation:breathe 3.2s ease-in-out infinite}
  @keyframes breathe{0%,100%{opacity:1}50%{opacity:.45}}
  .hs-sub{display:inline-flex;align-items:center;gap:5px;font-size:var(--fs-2);color:var(--label-2)}
  .full-console{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 12px;border-radius:var(--r-pill);
    border:1px solid var(--sep-strong);background:var(--surface);color:var(--label);text-decoration:none;
    font-size:var(--fs-2);font-weight:600;transition:background .16s var(--ease),border-color .16s var(--ease),color .16s var(--ease)}
  .full-console:hover{background:var(--accent-soft);border-color:var(--accent);color:var(--accent-press)}
  .full-console .lc{font-variant-numeric:tabular-nums;color:var(--label-2);font-weight:500}
  .full-console:hover .lc{color:inherit}
  /* 工具栏＝「功能层」：贴视口顶部、玻璃材质，内容从它下面滚过去。
     内容层（卡片/表格/日志）一律实心，不叠毛玻璃——两层混用是之前最乱的地方。 */
  .bar{position:sticky;top:0;z-index:30;display:flex;align-items:center;gap:8px;flex-wrap:wrap;
    margin:0 -28px 14px;padding:9px 28px;background:var(--glass);
    -webkit-backdrop-filter:saturate(200%) blur(16px);backdrop-filter:saturate(200%) blur(16px);
    box-shadow:inset 0 1px 0 rgba(255,255,255,.7),inset 0 -1px 0 rgba(255,255,255,.26)}
  /* 镜面高光：贴在上下缘的一道亮线，不是描边 */
  .bar:before{content:"";position:absolute;inset:0;pointer-events:none;
    background:linear-gradient(180deg,rgba(255,255,255,.4),rgba(255,255,255,0) 44%,rgba(255,255,255,.12))}
  .lgdefs{position:absolute;width:0;height:0;overflow:hidden}
  /* 滚动边缘效果（layout.md › Visual hierarchy 里的 scroll edge effect）：内容从工具栏底下淡出，
     不用一条硬边框去切。 */
  .bar:after{content:"";position:absolute;left:0;right:0;bottom:-18px;height:18px;pointer-events:none;
    background:linear-gradient(to bottom,var(--glass),transparent)}
  @supports not ((-webkit-backdrop-filter:blur(1px)) or (backdrop-filter:blur(1px))){.bar{background:var(--surface)}}
  @media (prefers-reduced-transparency:reduce){.bar{-webkit-backdrop-filter:none;backdrop-filter:none;background:var(--surface)}}
  button{display:inline-flex;align-items:center;gap:7px;height:32px;padding:0 13px;border-radius:var(--r-sm);
    border:1px solid var(--sep-strong);background:var(--surface);color:var(--label);
    font-family:inherit;font-size:var(--fs-3);font-weight:600;line-height:1;cursor:pointer;white-space:nowrap;
    transition:background .16s var(--ease),border-color .16s var(--ease),color .16s var(--ease)}
  button:hover{background:var(--surface-3)}
  button:active{background:var(--sep)}
  /* 主按钮用 --accent-fill：深色下 #0a84ff 配白字只有 3.65:1，换深一档才够 4.5。 */
  button.primary{background:var(--accent-fill);border-color:transparent;color:#fff}
  button.primary:hover,button.primary:active{background:var(--accent-fill-hover)}
  button.danger{color:var(--bad)}
  button.danger:hover,button.danger:active{background:var(--bad-soft);border-color:var(--bad)}
  button.ghost{background:transparent;border-color:transparent;color:var(--label-2)}
  button.ghost:hover{background:var(--surface-3);color:var(--label)}
  button.ghost.on{color:var(--warn);background:var(--warn-soft)}
  button:disabled,button:disabled:hover{opacity:.4;cursor:default;background:var(--surface);border-color:var(--sep)}
  .ico{width:15px;height:15px;flex:none;display:block}
  .ico.fill{fill:currentColor;stroke:none}
  .bar-spacer{flex:1 1 auto;min-width:6px}
  .bar-stamp{display:inline-flex;align-items:center;gap:6px;margin-right:2px;
    font-size:var(--fs-2);color:var(--label-2);font-variant-numeric:tabular-nums}
  .bar-stamp-k{color:var(--label-2)}
  .dot{display:inline-block;width:7px;height:7px;flex:none;border-radius:50%;background:var(--label-3)}
  .dot.ok{background:var(--ok)} .dot.warn{background:var(--warn)} .dot.bad{background:var(--bad)}
  .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:10px;margin-bottom:18px}
  /* 内容层分块靠「白卡落在灰底 + 负空间」，不靠一圈圈描边：macOS 的分组列表就是这样，
     一屏十几个描边框反而看不出分组（layout.md › Visual hierarchy）。 */
  .card{position:relative;background:var(--surface);border-radius:var(--r);
    transition:background .16s var(--ease)}
  .card.ok{box-shadow:inset 3px 0 0 var(--ok)}
  .card.warn{box-shadow:inset 3px 0 0 var(--warn)}
  .card.bad{box-shadow:inset 3px 0 0 var(--bad);background:var(--bad-soft)}
  .card .name{display:flex;align-items:center;gap:7px;font-size:var(--fs-2);font-weight:600;color:var(--label-2)}
  .card .val{margin-top:6px;font-size:var(--fs-7);line-height:1.12;font-weight:650;letter-spacing:-.022em;
    font-variant-numeric:tabular-nums;word-break:break-word}
  .card .meta{margin-top:4px;font-size:var(--fs-2);line-height:1.45;color:var(--label-2);
    display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
  .card > table{background:transparent;border:none;border-radius:0}
  .card > table th{background:transparent}
  #cards{display:block;margin-bottom:0}
  #cardsFull > .cgroup{margin-bottom:18px}
  #cardsFull > .cgroup:last-child{margin-bottom:0}
  /* 分组标题按 macOS 的分组列表来：13px 半粗 + 次级色，不加装饰竖条。
     强调只留一处——卡片左侧那条 3px 状态轨。 */
  #cardsFull .cgroup > h3{display:flex;align-items:center;gap:8px;margin:0 0 8px;padding:0 2px;
    font-size:var(--fs-3);font-weight:600;color:var(--label-2)}
  #cardsFull .cgroup > .grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;margin:0}
  #cardsFull .card{display:flex;flex-direction:column;min-height:112px;padding:12px 14px 11px}
  #cardsFull .card .name{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  #cardsFull .card .meta.sub2{margin-top:auto;padding-top:9px;font-size:var(--fs-1);
    color:var(--label-2);-webkit-line-clamp:1;letter-spacing:.01em}
  #cardsFull .card.bad .val{color:var(--bad)}
  #cardsFull .card.warn .val{color:var(--warn)}
  .gchip{margin-left:auto;padding:1px 8px;border-radius:var(--r-pill);font-size:var(--fs-1);font-weight:600;letter-spacing:.02em}
  .gchip.warn{color:var(--warn);background:var(--warn-soft)}
  .gchip.bad{color:var(--bad);background:var(--bad-soft)}
  section{margin-bottom:22px}
  section > h2{display:flex;align-items:center;gap:8px;margin:0 0 9px;padding-bottom:7px;
    border-bottom:1px solid var(--sep);font-size:var(--fs-3);font-weight:600;color:var(--label)}
  .sec-hint{font-weight:500;font-size:var(--fs-2);color:var(--label-2);letter-spacing:0}
  table{width:100%;border-collapse:separate;border-spacing:0;font-size:var(--fs-3);
    background:var(--surface);border-radius:var(--r);overflow:hidden}
  th,td{text-align:left;padding:8px 12px;border-bottom:1px solid var(--sep);vertical-align:middle}
  th{font-size:var(--fs-1);font-weight:600;letter-spacing:.05em;color:var(--label-2);background:var(--surface-3);white-space:nowrap}
  tbody tr:last-child td{border-bottom:none}
  tbody tr:hover td{background:var(--surface-3)}
  td.num{text-align:right;font-variant-numeric:tabular-nums}
  .empty{color:var(--label-2);font-size:var(--fs-2)}
  .dim-2{color:var(--label-2)}
  code{font-family:ui-monospace,"SF Mono",Consolas,monospace;font-size:11.5px;padding:1px 5px;
    border-radius:5px;background:var(--surface-3);border:1px solid var(--sep);color:var(--label)}
  .tag{display:inline-flex;align-items:center;height:19px;padding:0 8px;border-radius:var(--r-pill);
    font-size:var(--fs-1);font-weight:600;letter-spacing:.02em;background:var(--surface-3);color:var(--label-2)}
  .tag.on{background:var(--ok-soft);color:var(--ok)}
  .tag.used{background:var(--accent-soft);color:var(--accent-press)}
  .tag.bad{background:var(--bad-soft);color:var(--bad)}
  /* 自检表 10 行里 8 行是「非关键」，标多数等于没标；改成只标关键项。 */
  .tag.key{background:var(--surface-3);color:var(--label)}
  .pill{display:inline-flex;align-items:center;gap:6px;height:24px;padding:0 10px;border-radius:var(--r-pill);
    background:var(--surface-3);border:1px solid var(--sep);font-size:var(--fs-2);font-weight:600;color:var(--label-2)}
  pre{margin:0;padding:10px 12px;border-radius:var(--r);background:var(--surface-2);border:1px solid var(--sep);
    overflow:auto;max-height:170px;font-family:ui-monospace,"SF Mono",Consolas,monospace;
    font-size:11.5px;line-height:1.6;color:var(--label-2);white-space:pre-wrap;overflow-wrap:anywhere}
  .split{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px}
  .foot{margin-top:8px;font-size:var(--fs-2);color:var(--label-2);line-height:1.65}
  /* toast 是浮在内容上的临时层，属于「功能层」，所以它也上玻璃——连折射一起。
     底色比工具栏实一点（--glass-strong），不然 13px 的字压在花背景上读不清。 */
  .toast{position:fixed;right:20px;bottom:20px;max-width:min(460px,84vw);padding:11px 16px;border-radius:12px;
    background:var(--glass-strong);border:1px solid var(--sep);font-size:var(--fs-3);
    box-shadow:var(--shadow-2),inset 0 1px 0 rgba(255,255,255,.6);
    -webkit-backdrop-filter:saturate(180%) blur(18px);backdrop-filter:saturate(180%) blur(18px);
    color:var(--label);opacity:0;transform:translateY(6px);pointer-events:none;
    transition:opacity .2s var(--ease),transform .2s var(--ease)}
  .toast.show{opacity:1;transform:none}
  .skel-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px}
  .skel-card{height:112px;border-radius:var(--r);background:var(--surface);animation:skel 1.6s ease-in-out infinite}
  @keyframes skel{0%,100%{opacity:.55}50%{opacity:1}}
  .offline{display:flex;align-items:center;gap:10px;margin-bottom:12px;padding:9px 14px;border-radius:var(--r);
    background:var(--bad-soft);font-size:var(--fs-2);color:var(--label)}
  .offline[hidden]{display:none}
  .offline[data-tone="warn"]{border-color:var(--warn);background:var(--warn-soft)}
  .offline[data-recovered="1"]{border-color:var(--ok);background:var(--ok-soft)}
  .offline .grow{flex:1 1 auto;min-width:0}
  section.fold > h2{cursor:pointer;user-select:none;transition:color .14s var(--ease)}
  section.fold > h2:hover{color:var(--accent-press)}
  section.fold > h2:before{content:"";width:6px;height:6px;flex:none;margin-right:2px;
    border-right:1.6px solid var(--label-3);border-bottom:1.6px solid var(--label-3);
    transform:translateY(-1px) rotate(45deg);transition:transform .18s var(--ease)}
  section.fold.collapsed > h2:before{transform:translateX(-1px) rotate(-45deg)}
  section.fold.collapsed{margin-bottom:14px}
  section.fold.collapsed > h2:after{content:"点击展开";margin-left:auto;font-weight:500;font-size:var(--fs-1);color:var(--label-2)}
  /* ── 动效（2026-12-14 第三轮，主人「没有什么动效了吗」）────────────────────
     原则：只动有信息量的地方——数据变了、区块开合、按钮按下、刷新真的发出请求。
     不重播入场动画、不做无意义呼吸（整页结论那枚点除外，它表示「在实时刷新」）。
     全部动效都被上面那条 prefers-reduced-motion 的 * 规则清零。 */
  @keyframes cardIn{from{opacity:0;transform:translateY(7px) scale(.996)}to{opacity:1;transform:none}}
  @keyframes valFlash{0%{background:var(--accent-soft);box-shadow:0 0 0 3px var(--accent-soft)}
    100%{background:transparent;box-shadow:0 0 0 0 transparent}}
  @keyframes statusPulse{0%{opacity:.45;transform:translateY(-1px)}100%{opacity:1;transform:none}}
  @keyframes spin{from{transform:rotate(0)}to{transform:rotate(360deg)}}
  /* 首屏卡片依次浮现：只在第一次拿到数据时播一次（body 还没加 .booted），
     之后每 5 秒重建 DOM 不会再放——否则整页会一直闪。 */
  body:not(.booted) #cardsFull .card{animation:cardIn .44s cubic-bezier(.32,.72,0,1) both}
  body:not(.booted) #cardsFull .card:nth-child(2){animation-delay:.04s}
  body:not(.booted) #cardsFull .card:nth-child(3){animation-delay:.08s}
  body:not(.booted) #cardsFull .card:nth-child(4){animation-delay:.12s}
  /* 数值变了闪一下：告诉人「这个数刚更新过」，不是装饰。 */
  .card .val.flash{border-radius:6px;animation:valFlash .95s var(--ease) both}
  .hero-status.changed{animation:statusPulse .46s cubic-bezier(.32,.72,0,1)}
  .ico{transform-origin:50% 50%}
  #btnRefresh .ico.spin{animation:spin .62s cubic-bezier(.4,0,.2,1)}
  .dot{transition:background-color .3s var(--ease),box-shadow .3s var(--ease)}
  button{transition:background .14s var(--ease),border-color .14s var(--ease),color .14s var(--ease),
    transform .12s var(--ease),opacity .14s var(--ease)}
  button:active:not(:disabled){transform:scale(.97)}
  /* 折叠靠高度过渡：子节点被包进 .fbody > .finner（脚本末尾 wrapFolds），
     grid-template-rows 1fr ↔ 0fr 才有东西可插值；display:none 是瞬切，没法过渡。 */
  section.fold > .fbody{display:grid;grid-template-rows:1fr;transition:grid-template-rows .3s var(--ease)}
  section.fold > .fbody > .finner{overflow:hidden;min-height:0}
  section.fold.collapsed > .fbody{grid-template-rows:0fr}

  #checkTable td{padding:6px 12px;font-size:var(--fs-2)}
  #checkTable th{padding:6px 12px}
  #rsRows td:nth-child(1),#rsRows td:nth-child(2),#rsRows td:nth-child(3),#rsRows th{white-space:nowrap}
  #rsRows td:nth-child(2),#rsRows td:nth-child(3){text-align:center}
  @media (max-width:1400px){#cardsFull .cgroup > .grid,.skel-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}
  @media (max-width:900px){
    body{padding:16px 16px 40px}
    .bar{margin:0 -16px 12px;padding:8px 16px}
    header.hero{flex-direction:column;align-items:flex-start;padding:14px}
    .hero-right{align-items:flex-start;width:100%}
    .split{grid-template-columns:minmax(0,1fr)}
    .fold .card{overflow-x:auto}
    #checkTable td:last-child,#bindFoot{overflow-wrap:anywhere}
  }
  @media (max-width:640px){#cardsFull .cgroup > .grid,.skel-grid{grid-template-columns:minmax(0,1fr)}}
  /* 跳转链接：键盘用户 Tab 第一下就能跳过整块顶栏（web interface guidelines › Accessibility）。 */
  .skip{position:fixed;left:12px;top:-60px;z-index:100;padding:8px 14px;border-radius:var(--r-sm);
    background:var(--accent-fill);color:#fff;font-size:var(--fs-3);text-decoration:none;
    transition:top .16s var(--ease)}
  .skip:focus{top:12px}
  /* 吸顶工具栏会盖住聚焦元素，给可聚焦/可跳转目标留出高度（同 guidelines › Focus States）。 */
  :focus-visible,#cards,section[id]{scroll-margin-top:76px}
  /* 资源条（2026-12-14 第五轮）：这一页第一次出现「会随时间变化的图形」。
     换颜色只能让人觉得「不一样」，趋势线才让人觉得「升级了」。 */
  .viz{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;margin:0 0 14px}
  .viz-cell{background:var(--surface);border-radius:var(--r);padding:11px 13px 10px;
    display:flex;flex-direction:column;gap:7px;min-width:0}
  .viz-h{display:flex;align-items:baseline;justify-content:space-between;gap:8px;min-width:0}
  .viz-h > span{font-size:var(--fs-2);color:var(--label-2);white-space:nowrap}
  .viz-h > b{font-size:var(--fs-4);font-weight:650;letter-spacing:-.012em;
    font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .viz-bar{height:6px;border-radius:99px;background:var(--surface-3);overflow:hidden}
  .viz-bar > i{display:block;height:100%;width:0;border-radius:99px;background:var(--accent);
    transition:width .55s var(--ease),background-color .3s var(--ease)}
  .viz-cell.warn .viz-bar > i{background:var(--warn)}
  .viz-cell.bad .viz-bar > i{background:var(--bad)}
  .viz-cell.warn .viz-h > b{color:var(--warn)}
  .viz-cell.bad .viz-h > b{color:var(--bad)}
  .spark{width:100%;height:22px;display:block}
  .spark polyline{fill:none;stroke:var(--accent);stroke-width:1.5;stroke-linejoin:round;stroke-linecap:round;
    vector-effect:non-scaling-stroke;opacity:.9}
  .viz-note{font-size:var(--fs-1);color:var(--label-2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  @media (max-width:1400px){.viz{grid-template-columns:repeat(2,minmax(0,1fr))}}
  @media (max-width:640px){.viz{grid-template-columns:minmax(0,1fr)}}
  /* 状态带（2026-12-14 第六轮）：12 张等权卡片压成三行胶囊，扫一眼就有全局；
     完整卡片整体挪进「服务明细」折叠区——信息一条没删，只是不占首屏。 */
  #cards.strip{display:flex;flex-direction:column;gap:8px;margin-bottom:0}
  .strip-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
  .slabel{font-size:var(--fs-1);color:var(--label-3);min-width:62px;letter-spacing:.02em}
  .schip{display:inline-flex;align-items:center;gap:7px;padding:6px 12px;border-radius:999px;
    background:var(--surface);font-size:var(--fs-2);color:var(--label-2);white-space:nowrap;
    transition:background-color .3s var(--ease)}
  .schip b{font-size:var(--fs-3);font-weight:650;color:var(--label);font-variant-numeric:tabular-nums}
  .schip .dot{width:7px;height:7px}
  .schip.bad{background:rgba(179,38,30,.10)}
  .schip.bad b{color:var(--bad)}
  .schip.warn{background:rgba(154,91,0,.12)}
  .schip.warn b{color:var(--warn)}
  @media (prefers-color-scheme:dark){
    .schip.bad{background:rgba(255,111,97,.15)}
    .schip.warn{background:rgba(255,193,82,.15)}
  }
  /* 首屏放大：进门先看清「谁、怎么样」。原来 h1 22px、结论 22px，跟正文差不多重。 */
  header.hero{padding:22px 26px}
  header.hero h1{font-size:clamp(26px,2.3vw,32px);letter-spacing:-.026em}
  header.hero .tile{width:46px;height:46px;border-radius:15px}
  header.hero .mark{width:30px;height:30px}
  .hero-status{font-size:26px;letter-spacing:-.022em;gap:9px}
  .hero-status .dot{width:12px;height:12px}
  /* 液态玻璃要「背后有东西」才看得出来。拆完骨架后整页一屏装完，吸顶条几乎永远
     没有内容从它背后经过 —— 那就等于没有玻璃。改成 iOS 那种悬浮工具条：永远浮在
     内容之上，折射随时可见。 */
  .bar{position:fixed;left:50%;top:auto;bottom:20px;transform:translateX(-50%);z-index:60;
    margin:0;padding:10px 16px;border-radius:999px;width:auto;max-width:calc(100vw - 32px);
    background:rgba(255,252,253,.34);
    box-shadow:0 18px 44px rgba(75,35,50,.20),inset 0 1px 0 rgba(255,255,255,.9),
      inset 0 -1px 0 rgba(255,255,255,.34),inset 0 0 0 1px rgba(255,255,255,.42)}
  .bar:after{display:none}
  .bar:before{background:linear-gradient(135deg,rgba(255,255,255,.55),rgba(255,255,255,0) 46%,rgba(255,255,255,.16))}
  body{padding-bottom:92px}
  @media (prefers-color-scheme:dark){
    .bar{background:rgba(26,22,23,.44);
      box-shadow:0 18px 44px rgba(0,0,0,.55),inset 0 1px 0 rgba(255,255,255,.32),
        inset 0 -1px 0 rgba(255,255,255,.1),inset 0 0 0 1px rgba(255,255,255,.15)}
  }
  /* 折射要有「可弯的东西」才看得见：纯白底上玻璃＝透明。给页面底部铺一层斜细纹，
     玻璃浮上去，纹路被真实弯折——这才是液态玻璃的可见证据（也当装饰用，6% 透明度）。 */
  .wave{position:fixed;left:0;right:0;bottom:0;height:220px;z-index:0;pointer-events:none;opacity:.75;
    background-image:repeating-linear-gradient(128deg,rgba(194,24,91,.10) 0 1px,rgba(194,24,91,0) 1px 15px),
      repeating-linear-gradient(38deg,rgba(18,122,99,.07) 0 1px,rgba(18,122,99,0) 1px 17px);
    -webkit-mask-image:linear-gradient(180deg,transparent,#000 55%);mask-image:linear-gradient(180deg,transparent,#000 55%)}
  @media (prefers-color-scheme:dark){
    .wave{opacity:.9;background-image:repeating-linear-gradient(128deg,rgba(255,107,157,.13) 0 1px,rgba(255,107,157,0) 1px 15px),
      repeating-linear-gradient(38deg,rgba(61,220,151,.09) 0 1px,rgba(61,220,151,0) 1px 17px)}
  }
  /* 玻璃本体：带色偏的玻璃 + 一圈镜面亮边（用 mask 抠出 1px 光环，白底上也能看见） */
  /* 【2026-12-14 纠正】Chromium 的 backdrop-filter 不吃 SVG 位移滤镜：实测把 feDisplacementMap 的
     scale 从 0 拉到 400，像素零变化 —— 折射从来没生效过。所以这里回到「做得到的玻璃」：
     强雾化 + 高饱和 + 色偏 + 镜面边，这些是真的会被渲染出来的。 */
  .bar{background:linear-gradient(135deg,rgba(255,244,248,.30),rgba(240,250,255,.26));
    box-shadow:0 20px 50px rgba(75,35,50,.22),inset 0 1px 0 rgba(255,255,255,.95),
      inset 0 -1px 0 rgba(255,255,255,.45),inset 0 0 0 1px rgba(255,255,255,.55)}
  .bar:after{display:block;content:"";position:absolute;inset:0;border-radius:inherit;pointer-events:none;
    padding:1.5px;
    background:conic-gradient(from 210deg,rgba(255,255,255,.95),rgba(255,255,255,.05) 32%,rgba(255,255,255,.75) 52%,rgba(255,255,255,.04) 72%,rgba(255,255,255,.9));
    -webkit-mask:linear-gradient(#000 0 0) content-box,linear-gradient(#000 0 0);
    -webkit-mask-composite:xor;mask:linear-gradient(#000 0 0) content-box,linear-gradient(#000 0 0);
    mask-composite:exclude}
  @media (prefers-color-scheme:dark){
    .bar{background:linear-gradient(135deg,rgba(40,32,36,.42),rgba(30,38,42,.38));
      box-shadow:0 20px 50px rgba(0,0,0,.6),inset 0 1px 0 rgba(255,255,255,.4),
        inset 0 -1px 0 rgba(255,255,255,.12),inset 0 0 0 1px rgba(255,255,255,.2)}
    .bar:after{background:conic-gradient(from 210deg,rgba(255,255,255,.75),rgba(255,255,255,.03) 32%,rgba(255,255,255,.55) 52%,rgba(255,255,255,.03) 72%,rgba(255,255,255,.7))}
  }
  /* 玻璃在纯白底上永远看不见 —— 没有东西可透。苹果的玻璃之所以明显，是因为它背后
     永远压着一张有颜色、有层次的壁纸。这里给页面铺三团极淡的色雾（不抢内容，只在纸面
     上留色），玻璃浮上去立刻能看出「雾」和色偏。 */
  body{background-color:var(--bg);background-image:
    radial-gradient(58% 46% at 8% 2%,rgba(194,24,91,.13),rgba(194,24,91,0) 72%),
    radial-gradient(46% 40% at 96% 0%,rgba(18,122,99,.11),rgba(18,122,99,0) 70%),
    radial-gradient(62% 50% at 50% 104%,rgba(194,24,91,.16),rgba(194,24,91,0) 74%);
    background-attachment:fixed}
  @media (prefers-color-scheme:dark){
    body{background-image:
      radial-gradient(58% 46% at 8% 2%,rgba(255,107,157,.15),rgba(255,107,157,0) 72%),
      radial-gradient(46% 40% at 96% 0%,rgba(61,220,151,.12),rgba(61,220,151,0) 70%),
      radial-gradient(62% 50% at 50% 104%,rgba(255,107,157,.17),rgba(255,107,157,0) 74%)}
  }
  .wave{opacity:.5}
  /* 标题断行更均衡，避免最后一行只剩一两个字。 */
  h1,section > h2,.hero-status{text-wrap:balance}
</style></head>
<body>
<div class="wave" aria-hidden="true"></div>
<!-- 真·液态玻璃：折射靠 SVG 位移贴图（中心不动、越靠边越强）。Chromium 里 backdrop-filter 能引用它；
     不支持的浏览器把整条声明丢掉，自动退回上面那条普通 blur —— 两条并排写就是这个目的。 -->
<svg class="lgdefs" aria-hidden="true" focusable="false"><filter id="lgDist" x="0%" y="0%" width="100%" height="100%" color-interpolation-filters="sRGB">
  <feImage href="data:image/png;base64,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" preserveAspectRatio="none" result="map"/>
  <feGaussianBlur in="SourceGraphic" stdDeviation="2" result="soft"/>
  <feColorMatrix in="soft" type="saturate" values="1.75" result="sat"/>
  <feDisplacementMap in="sat" in2="map" scale="64" xChannelSelector="R" yChannelSelector="G"/>
</filter></svg>
<a class="skip" href="#cards">跳到主内容</a>
<header class="hero">
  <div class="brand">
    <div class="tile" aria-hidden="true"><svg class="mark" viewBox="0 0 24 24"><path d="M2.4 12c2.6-3.7 6-5.6 9.9-5.6 3 0 5.6 1.1 7.6 3.2l1.8-2.9v10.6l-1.8-2.9c-2 2.1-4.6 3.2-7.6 3.2-3.9 0-7.3-1.9-9.9-5.6z"/><circle cx="8.2" cy="10.7" r="1.05" fill="var(--bg)"/></svg></div>
    <div>
      <h1>小肥鱼控制台</h1>
      <div class="sub"><span>服务状态 · 接口指向 · 一键启停</span><span id="bootLine"></span></div>
    </div>
  </div>
  <div class="hero-right">
    <div class="hero-status"><span class="dot" id="dotOverall"></span><span id="txtOverall">检测中…</span></div>
    <div class="hs-sub">桥接 <span id="txtBridge">—</span></div>
    <a class="full-console" id="fullConsole" href="{{FULL_CONSOLE_URL}}" target="_blank" rel="noopener noreferrer">完整控制台 <span class="lc">{{FULL_CONSOLE_PORT}}</span> ↗</a>
  </div>
</header>

<div id="dashboard">
<div class="bar">
  <button class="primary" id="btnStart" title="按依赖顺序把所有服务拉起来"><svg class="ico fill" viewBox="0 0 16 16" aria-hidden="true"><path d="M4.6 2.9a.6.6 0 0 1 .9-.5l7.2 4.7a.7.7 0 0 1 0 1.2l-7.2 4.7a.6.6 0 0 1-.9-.5z"/></svg>启动全部</button>
  <button id="btnRestart" title="停干净 → 等端口释放 → 按依赖序启动 → 逐服务探活"><svg class="ico" viewBox="0 0 16 16" aria-hidden="true" stroke="currentColor" fill="none" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M13 8a5 5 0 1 1-1.7-3.7"/><path d="M13.2 2.9v2.7h-2.7"/></svg>重启</button>
  <button class="danger" id="btnStop" title="关闭全部服务（QQ 客户端不关）"><svg class="ico fill" viewBox="0 0 16 16" aria-hidden="true"><rect x="3.6" y="3.6" width="8.8" height="8.8" rx="1.8"/></svg>关闭全部</button>
  <span class="bar-spacer"></span>
  <span class="bar-stamp"><span class="bar-stamp-k">更新于</span><span id="stamp">—</span></span>
  <button class="ghost" id="btnRefresh" title="立刻拉一次状态，不等下一轮"><svg class="ico" viewBox="0 0 16 16" aria-hidden="true" stroke="currentColor" fill="none" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2.7 8a5.3 5.3 0 0 1 9.1-3.7"/><path d="M13.3 8a5.3 5.3 0 0 1-9.1 3.7"/><path d="M11.8 1.7v2.7H9.1"/><path d="M4.2 14.3v-2.7h2.7"/></svg>立即刷新</button>
  <button class="ghost" id="btnPause" title="暂停自动刷新，省点 CPU" aria-pressed="false"><span id="icoPause"><svg class="ico fill" viewBox="0 0 16 16" aria-hidden="true"><rect x="4.3" y="2.8" width="2.5" height="10.4" rx="1.1"/><rect x="9.2" y="2.8" width="2.5" height="10.4" rx="1.1"/></svg></span><span id="icoPlay" hidden><svg class="ico fill" viewBox="0 0 16 16" aria-hidden="true"><path d="M4.6 2.9a.6.6 0 0 1 .9-.5l7.2 4.7a.7.7 0 0 1 0 1.2l-7.2 4.7a.6.6 0 0 1-.9-.5z"/></svg></span><span id="txtPause">暂停</span></button>
</div>
<div class="offline" id="offlineBar" hidden><span class="dot bad" id="offlineDot"></span><span class="grow" id="offlineText" role="status"></span><button class="ghost" id="btnRetry">立即重试</button></div>

<!-- 2026-12-08：外层「服务」标题删掉——下面已有 3 个分组标题，多一层 h2 只是重复占位 -->
<!-- 【2026-12-08 定位优先】健康检查挪到最前：出故障时第一屏就是「哪一项不对」，
     而不是先滚过一屏卡片才知道「哦，有红的」。异常项在 render() 里排到最上面。 -->
<section class="fold collapsed"><h2>健康检查 <span id="checkBrief" class="sec-hint"></span></h2>
  <div class="card" style="padding:6px 10px">
  <table><thead><tr><th scope="col" style="width:40px"></th><th scope="col">项目</th><th scope="col">详情</th></tr></thead>
  <tbody id="checkTable"></tbody></table></div>
</section>

<!-- 2026-12-08 首屏：先给 8 张占位卡，/api/state 回来前页面不是空的一片 -->
<section class="viz" id="viz" aria-label="资源概览">
  <div class="viz-cell" id="vizVramCell"><div class="viz-h"><span>显存</span><b id="vizVramVal">—</b></div>
    <div class="viz-bar"><i id="vizVramBar"></i></div><svg class="spark" id="vizVramSpark" viewBox="0 0 100 22" preserveAspectRatio="none"></svg></div>
  <div class="viz-cell" id="vizUtilCell"><div class="viz-h"><span>GPU 占用</span><b id="vizUtilVal">—</b></div>
    <div class="viz-bar"><i id="vizUtilBar"></i></div><svg class="spark" id="vizUtilSpark" viewBox="0 0 100 22" preserveAspectRatio="none"></svg></div>
  <div class="viz-cell" id="vizProcCell"><div class="viz-h"><span>进程</span><b id="vizProcVal">—</b></div>
    <div class="viz-note" id="vizProcNote">—</div><svg class="spark" id="vizProcSpark" viewBox="0 0 100 22" preserveAspectRatio="none"></svg></div>
  <div class="viz-cell" id="vizDiskCell"><div class="viz-h"><span>磁盘剩余</span><b id="vizDiskVal">—</b></div>
    <div class="viz-note" id="vizDiskNote">—</div></div>
</section>
<section class="svc">
<div id="cards" class="strip"><div class="skel-grid" id="skelGrid">
  <div class="skel-card"></div><div class="skel-card"></div><div class="skel-card"></div><div class="skel-card"></div>
  <div class="skel-card"></div><div class="skel-card"></div><div class="skel-card"></div><div class="skel-card"></div>
</div></div>
<section class="fold collapsed"><h2>服务明细 <span class="sec-hint">12 项逐条</span></h2><div id="cardsFull"></div></section>
</section>

<section id="restartSec" class="fold" style="display:none">
  <h2>安全重启进度</h2>
  <div class="card">
    <div class="name"><span id="rsPhase">—</span><span class="pill" id="rsPill">—</span></div>
    <div class="meta" id="rsMeta" style="margin-top:6px"></div>
    <table style="margin-top:8px"><thead><tr><th scope="col" style="width:150px">服务</th><th scope="col" style="width:80px">停止</th><th scope="col" style="width:80px">启动</th><th scope="col">详情</th></tr></thead>
    <tbody id="rsRows"></tbody></table>
  </div>
</section>

<section class="fold collapsed"><h2>接口指向（谁在这个端口上说话）</h2>
  <div class="card" style="padding:6px 10px">
  <table><thead><tr><th scope="col">端口</th><th scope="col">账号</th><th scope="col">昵称</th><th scope="col">在线</th><th scope="col">桥接用</th></tr></thead>
  <tbody id="idTable"></tbody></table></div>
  <div class="foot" id="bindFoot"></div>
</section>

<section class="fold collapsed"><h2>启动日志 <span id="lastStart" class="sec-hint"></span></h2><pre id="logStart">—</pre></section>
<section class="fold collapsed"><h2>启动入口 <span class="sec-hint">快捷方式 → 7799</span></h2><pre id="logLauncher">—</pre></section>
<section class="fold collapsed"><h2>桥接日志</h2><pre id="logBridge">—</pre></section>
<section class="fold collapsed"><h2>语音唤醒记录</h2><pre id="logGsvLazy">—</pre></section>

<section class="fold collapsed"><h2>TTS 空闲回收 <span class="sec-hint">2 分钟不用就优雅停 · 桥接内置 + guard 兜底</span></h2><pre id="logGsvIdle">—</pre></section>
</div>

<div class="toast" id="toast" role="status" aria-live="polite"></div>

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

${computeServiceHealth.toString()}

// 自检单项三态：只有桥接明确给出 ok:true / ok:false 才算已知。
// standby（配置未启用，不参与判定）和「根本没这一项」都算未知，绝不写成通过。
function checkStateOf(check) {
  const c = check && typeof check === 'object' ? check : null;
  if (!c) return 'unknown';
  if (c.standby === true) return 'unknown';
  if (c.ok === true) return 'ok';
  if (c.ok === false) return 'bad';
  return 'unknown';
}

// 关键 / 非关键：显式 priority 优先；standby / optional / required:false 一律非关键；
// 其余按关键 id 名单判。ComfyUI、TTS 语音克隆、唱歌引擎、备用号这类按需服务不在名单里。
function checkPriorityOf(check) {
  const c = check && typeof check === 'object' ? check : {};
  if (c.standby === true || c.optional === true || c.required === false) return 'optional';
  if (c.priority === 'key' || c.priority === 'critical' || c.required === true) return 'key';
  const KEY = ['bridge', 'dsh', 'qq', 'snowluma', 'account', 'fish', 'state-acl'];
  return KEY.indexOf(String(c.id || '')) >= 0 ? 'key' : 'optional';
}

let busy = false;
function toast(msg, ms = 3200) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(t._t); t._t = setTimeout(() => t.classList.remove('show'), ms);
}

// 【2026-12-08 重排】状态点原来被 justify-between 甩到卡片右上角，孤零零一个点像脏东西。
// 现在放名字左边（12px 圆点 + 名字同一行），卡片改成纵向 flex：名称/值/meta 定高，
// 底部那行（拉起时间·启动耗时）用 margin-top:auto 贴底 —— 同一个网格里所有卡片等高、底对齐。
function card(name, value, meta, state, boot, speed) {
  const sub = [];
  if (boot) sub.push('拉起于 ' + boot);
  if (Number.isFinite(speed)) sub.push('启动 ' + fmtSpeed(speed));
  return '<div class="card ' + (state || '') + '">' +
    '<div class="name"><span class="dot ' + (state || '') + '"></span><span>' + esc(name) + '</span></div>' +
    '<div class="val">' + esc(value) + '</div>' +
    '<div class="meta">' + esc(meta) + '</div>' +
    (sub.length ? '<div class="meta sub2">' + esc(sub.join(' · ')) + '</div>' : '') +
    '</div>';
}

// 资源条：把「显存 / GPU / 进程」三个数字变成条 + 最近 4 分钟的趋势线。
// 5 秒一采、留 48 个点；页面一直开着就能看到它随负载起伏，这比换个配色更容易让人感到「在动」。
const vizHist = { vram: [], util: [], proc: [] };
const VIZ_MAX = 48;
function pushHist(arr, v) {
  if (!Number.isFinite(v)) return;
  arr.push(v);
  if (arr.length > VIZ_MAX) arr.shift();
}
// 自动量程（数据自己的 min..max），留 8% 上下边距，免得线贴边
function sparkPoints(arr) {
  if (!arr || arr.length < 2) return '';
  const hi = Math.max.apply(null, arr);
  const lo = Math.min.apply(null, arr);
  const span = Math.max(hi - lo, hi * 0.08, 1e-6);
  const mid = (hi + lo) / 2;
  return arr.map((v, i) => {
    const x = (i / (arr.length - 1)) * 100;
    const y = 11 - ((v - mid) / span) * 18;
    return x.toFixed(2) + ',' + Math.max(1, Math.min(21, y)).toFixed(2);
  }).join(' ');
}
function setSpark(id, arr) {
  const el = $(id);
  if (!el) return;
  const pts = sparkPoints(arr);
  const html = pts ? '<polyline points="' + pts + '"/>' : '';
  if (el._h !== html) { el._h = html; el.innerHTML = html; }
}
function renderViz(s, gpu, proc) {
  const g = gpu || {};
  const used = Number(g.usedMB), total = Number(g.totalMB), util = Number(g.util);
  pushHist(vizHist.vram, used);
  pushHist(vizHist.util, util);
  pushHist(vizHist.proc, Number(proc && proc.qq) || 0);

  const vr = total > 0 ? Math.max(0, Math.min(1, used / total)) : 0;
  const vramVal = $('#vizVramVal'), vramBar = $('#vizVramBar'), vramCell = $('#vizVramCell');
  if (vramVal) vramVal.textContent = total > 0 ? (used + ' / ' + total + ' MiB') : '—';
  if (vramBar) vramBar.style.width = (vr * 100).toFixed(1) + '%';
  if (vramCell) vramCell.className = 'viz-cell' + (vr > 0.92 ? ' bad' : vr > 0.8 ? ' warn' : '');
  setSpark('#vizVramSpark', vizHist.vram);

  const ur = Number.isFinite(util) ? Math.max(0, Math.min(100, util)) : 0;
  const utilVal = $('#vizUtilVal'), utilBar = $('#vizUtilBar'), utilCell = $('#vizUtilCell');
  if (utilVal) utilVal.textContent = Number.isFinite(util) ? util + '%' : '—';
  if (utilBar) utilBar.style.width = ur + '%';
  if (utilCell) utilCell.className = 'viz-cell' + (ur > 92 ? ' warn' : '');
  setSpark('#vizUtilSpark', vizHist.util);

  const qq = Number(proc && proc.qq) || 0;
  const pv = $('#vizProcVal'), pn = $('#vizProcNote');
  if (pv) pv.textContent = qq + ' 个';
  if (pn) pn.textContent = '桥接 ' + ((proc && proc.bridge) || 0) + ' · 守护 ' + ((proc && proc.guard) || 0) +
    ' · 网关 ' + ((proc && proc.snowluma) || 0);
  setSpark('#vizProcSpark', vizHist.proc);

  // 磁盘只有自检详情里带「剩余 X GB」，解析出来；拿不到就照实写「未上报」
  const checks = Array.isArray(s.selfcheck) ? s.selfcheck : [];
  const disk = checks.filter((c) => c && typeof c === 'object')
    .find((c) => /磁盘|disk/i.test(String(c.id || '') + String(c.label || '')));
  const m = disk ? /剩余\s*([\d.]+)\s*(TB|GB|MB)/i.exec(String(disk.detail || '')) : null;
  const dv = $('#vizDiskVal'), dn = $('#vizDiskNote');
  if (dv) dv.textContent = m ? (m[1] + ' ' + m[2].toUpperCase()) : '—';
  if (dn) dn.textContent = disk ? (m ? '自检上报 · 可写' : String(disk.detail || '').slice(0, 24)) : '自检未上报';
}

// 状态带：把已经渲染好的卡片压成「点 + 名称 + 数值」的胶囊，细节塞进 title。
// 从 DOM 反读、不另写一份数据——卡片怎么算的，胶囊就怎么显示，永远不会两套口径。
function buildStrip() {
  const host = $('#cardsFull');
  if (!host) return;
  const rows = [...host.querySelectorAll('.cgroup')].map((g) => {
    const h3 = g.querySelector('h3');
    const title = h3
      ? [...h3.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('').trim()
      : '';
    // 「显存」在资源条里已经是一条带趋势线的进度条，胶囊里再写一遍纯属重复
    const chips = [...g.querySelectorAll('.card')].filter((c) => {
      const n = c.querySelector('.name');
      return !n || n.textContent.trim() !== '显存';
    }).map((c) => {
      const st = c.classList.contains('bad') ? 'bad' : c.classList.contains('warn') ? 'warn'
        : c.classList.contains('ok') ? 'ok' : '';
      const txt = (sel) => { const el = c.querySelector(sel); return el ? el.textContent.replace(/\s+/g, ' ').trim() : ''; };
      const name = txt('.name'), val = txt('.val'), meta = txt('.meta'), foot = txt('.meta.sub2');
      const tip = [name, val, meta, foot].filter(Boolean).join(' · ');
      return '<span class="schip ' + st + '" title="' + esc(tip) + '"><i class="dot ' + st + '"></i>' +
        esc(name) + ' <b>' + esc(val) + '</b></span>';
    }).join('');
    return '<div class="strip-row"><span class="slabel">' + esc(title) + '</span>' + chips + '</div>';
  }).join('');
  setHtml('#cards', rows);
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
  const gsvPort = s.voice?.port ?? 15080;
  const voiceIdleMinutes = s.voice?.idleMinutes ?? 2;
  const gsvOk = port(gsvPort).open;
  const gpu = s.gpu || null;
  // 唱歌引擎（seed-vc）只在自检里有：主页也该一眼看到能不能唱
  const svcCheck = (s.selfcheck || []).find((c) => c.id === 'svc') || null;
  // 整页结论、卡片、顶栏共用同一份三态判定，避免各处口径不一致
  const health = computeServiceHealth(s);
  // 顶栏：控制台自己是几点被拉起来的、已经跑了多久
  const bootLine = document.getElementById('bootLine');
  if (bootLine) {
    if (s.console && s.console.startedAt) {
      const ready = Number.isFinite(s.console.readyInMs) ? ' · 拉起 ' + fmtSpeed(s.console.readyInMs) : '';
      bootLine.textContent = '控制台启动于 ' + fmtClock(s.console.startedAt) +
        ' · 已运行 ' + fmtDur(Date.now() - Number(s.console.startedAt)) + ready +
        ' · PID ' + s.console.pid;
    } else {
      bootLine.textContent = '';
    }
  }
  // 「启动日志」标题旁：最近一次启动全部是什么时候（按 start-all.log 的最后写入时间）
  const lastStart = document.getElementById('lastStart');
  if (lastStart) {
    lastStart.textContent = s.startLogMtime ? '最近一次启动 ' + fmtClock(s.startLogMtime) : '';
  }

  // 【2026-12-08 卡片重排】12 张卡原来等权平铺：宽屏 4 列时最后一行孤零零一张，
  // 组与组之间没有语义边界，看着就是一堵墙。现在拆成 3 组 × 4 张，每组一个标题，
  // 正好排满每一行；卡内改成 点+名称 → 值 → 说明 → 底部时间，同组卡片等高底对齐。
  // 组标题右边挂一枚小结：这一组有几项要看一眼，不用逐张卡扫。
  const group = (title, cards) => {
    const bad = cards.filter((h) => h.indexOf('card bad') >= 0).length;
    const warn = cards.filter((h) => h.indexOf('card warn') >= 0).length;
    const chip = bad ? '<span class="gchip bad">' + bad + ' 项异常</span>'
      : (warn ? '<span class="gchip warn">' + warn + ' 项注意</span>' : '');
    return '<div class="cgroup"><h3>' + title + chip + '</h3><div class="grid">' + cards.join('') + '</div></div>';
  };
  // 【2026-12-08 健康判定】卡片状态一律三态：ok=真实依据齐全 / bad=明确异常 / warn=未知 / ''=按需停机。
  // 端口在监听只说明「端口在监听」，不再等于正常；SnowLuma 看真连上 + 账号在线。
  const hKeys = health.keys;
  const snowState = (hKeys.snowluma === 'ok' && hKeys.account === 'ok') ? 'ok'
    : ((hKeys.snowluma === 'bad' || hKeys.account === 'bad') ? 'bad' : 'warn');
  const snowValue = hKeys.snowluma === 'ok' ? '已连接' : (hKeys.snowluma === 'bad' ? '未连接' : '连接未知');
  const accountText = hKeys.account === 'ok' ? '账号在线' : (hKeys.account === 'bad' ? '账号离线' : '账号未知');
  const bridgeValue = hKeys.bridge === 'ok' ? 'HTTP 可达' : (hKeys.bridge === 'bad' ? '无响应' : '状态未知');
  const dshText = hKeys.dsh === 'ok' ? 'DSH 已就绪' : (hKeys.dsh === 'bad' ? 'DSH 未就绪' : 'DSH 未知');
  const bridgeMeta = hKeys.bridge === 'ok'
    ? (dshText + ' · 模式 ' + (s.bridge.mode || '?') + ' · ' + bridgePort)
    : (hKeys.bridge === 'bad'
      ? (bridgePort + ' 读不到 /api/status' + (s.bridge.error ? '（' + s.bridge.error + '）' : ''))
      : (bridgePort + ' 状态未知'));
  const fishOk = port(3000).open && port(3001).open;
  const fishState = !fishOk ? 'bad' : (hKeys.account === 'bad' ? 'bad' : (hKeys.account === 'ok' ? 'ok' : 'warn'));
  const svcState = svcCheck ? (svcCheck.standby ? '' : (svcCheck.ok ? 'ok' : 'warn')) : 'warn';
  setHtml('#cardsFull', [
    group('账号与链路', [
      card('QQ 客户端', (proc.qq || 0) + ' 个进程',
        (proc.qq ? '本体在跑，SnowLuma 才能注入' : '没开，账号不会上线') + ' · ' + accountText,
        proc.qq ? 'ok' : 'bad', bootOf('qq'), speedOf('qq')),
      // SnowLuma 卡片：看「已连接 / 未连接 / 连接未知」+「账号在线 / 离线 / 未知」，5099 只作地址说明
      card('SnowLuma 网关', snowValue, accountText + ' · hook 宿主 5099', snowState, bootOf('snowluma'), speedOf('snowluma')),
      // 小肥鱼卡片：端口只是入口，账号在不在线才是重点
      card('小肥鱼账号链路', fishOk ? 'HTTP+WS 都在' : '缺端口', '3000 / 3001 · ' + accountText,
        fishState, '', speedOf('fish')),
      // 桥接卡片：可达 / DSH 就绪 / 未就绪 / 未知 分别写清，不再只看端口
      card('桥接', bridgeValue, bridgeMeta,
        hKeys.bridge === 'ok' ? (hKeys.dsh === 'ok' ? 'ok' : 'warn') : (hKeys.bridge === 'bad' ? 'bad' : 'warn'),
        bootOf('bridge'), speedOf('bridge'))
    ]),
    group('能力', [
      // 语音克隆是按需唤醒的（2026-12-02 起）：平时端口没监听是设计状态，绝不能再判红。
      // 真正的故障是「端口开着却不响应」，那件事归自检的 gsv 项管。
      card('语音克隆', gsvOk ? '端口就绪' : '按需待命',
         'GPT-SoVITS · ' + gsvPort + (gsvOk ? '' : '（开口才拉起，6~17 秒；停机是设计状态）'),
        gsvOk ? 'ok' : '', bootOf('api'), speedOf('api')),
      // 唱歌引擎缺件只提示（warn），不进整体结论
      card('唱歌引擎', svcCheck ? (svcCheck.standby ? '未启用' : (svcCheck.ok ? '就绪' : '缺件')) : '未知',
        svcCheck
          ? (svcCheck.ok ? 'seed-vc · 唱一次起一个进程，唱完就退'
            : String(svcCheck.detail || '读不到自检详情').slice(0, 60))
          : '读不到自检结果（桥接可能没起）',
        svcState),
      // ComfyUI 空闲会自己卸模型、端口关着是设计状态：只写「歇着」，不判故障
      card('画图引擎', port(8188).open ? '在线' : '歇着', 'ComfyUI · 8188（按需，停机不算故障）',
        port(8188).open ? 'ok' : '', '', speedOf('comfyui')),
      card('语音心跳', sl.lastPacketAgoMs != null ? Math.round(sl.lastPacketAgoMs / 1000) + ' 秒前' : '—',
        sl.lastPacketKind || '还没收到包',
        sl.connected === true ? (sl.silent ? 'warn' : 'ok') : 'warn')
    ]),
    group('守护与资源', [
      // 【2026-12-08】回收已搬进桥接：gsv-idle 常驻进程退役，它不在跑是设计状态。
      // 原来这里把「idle 进程数=0」判成失败并警告「显存会一直被占」——纯假警报。
      // 非关键项：没人回收只给黄色提示，不把整页判成故障。
      card('空闲回收', proc.bridge ? '桥接内置' : proc.guard ? '守护接管' : '没在跑',
        (proc.bridge || proc.guard)
          ? ('空闲 ' + voiceIdleMinutes + ' 分钟后回收，守护使用同一阈值' +
             (proc.idle ? '；另外手动起的旧 gsv-idle：' + proc.idle + ' 个' : ''))
          : '桥接和 guard 都不在，没人回收 → 语音服务会一直占显存',
        (proc.bridge || proc.guard) ? 'ok' : 'warn', '', ''),
      card('显存', gpu ? (gpu.usedMB + ' / ' + gpu.totalMB + ' MiB') : '读不到',
        (gpu && Number.isFinite(gpu.util) ? ('GPU 占用 ' + gpu.util + '%') : 'nvidia-smi 不可用') +
          ' · ' + (port(8188).open ? 'ComfyUI 在跑' : 'ComfyUI 歇着') +
          ' / ' + (gsvOk ? 'TTS 在跑' : 'TTS 待命'),
        gpu ? (gpu.usedMB / (gpu.totalMB || 1) > 0.9 ? 'warn' : 'ok') : 'warn'),
      card('看门狗', (proc.guard || 0) + ' 个', '挂了会拉起桥接', proc.guard ? 'ok' : 'warn', bootOf('guard'), speedOf('guard')),
      card('藏黑框', (proc.hider || 0) + ' 个', '只隐藏 SnowLuma 的控制台', proc.hider ? 'ok' : 'warn', bootOf('hider'), speedOf('hider'))
    ])
  ].join(''));

  buildStrip();
  renderViz(s, gpu, proc);

  const ident = s.identities || [];
  $('#idTable').innerHTML = ident.length ? ident.map((a) =>
    '<tr><td><code>' + esc(a.httpPort) + '</code> / <code>' + esc(a.wsPort) + '</code></td>' +
    '<td>' + esc(a.uin) + '</td><td>' + (a.nickname ? esc(a.nickname) : '<span class="dim-2">' + esc(a.error || '未登录') + '</span>') + '</td>' +
    '<td><span class="tag ' + (a.online ? 'on' : '') + '">' + (a.online ? '在线' : '离线') + '</span></td>' +
    '<td>' + (a.bridgeWs || a.bridgeHttp ? '<span class="tag used">当前使用</span>' : '<span class="tag">—</span>') + '</td></tr>'
  ).join('') : '<tr><td colspan="5" class="empty">读不到 SnowLuma 的账号配置</td></tr>';

  $('#bindFoot').innerHTML = '桥接指向：HTTP <code>' + esc(s.bind.httpUrl || '未设置') + '</code> · WS <code>' +
    esc(s.bind.wsUrl || '未设置') + '</code> · 端点跟随 <code>' + (s.bind.follow ? '开' : '关') + '</code>' +
    ' · HTTP token ' + esc(s.bind.httpToken) + ' · WS token ' + esc(s.bind.wsToken);

  // 【2026-12-08 自检三态】异常项排最前；关键项异常才算异常，非关键（standby / 按需服务）只提示；
  // 自检为空或请求失败 → 「未知」，绝不能写成「全部通过」。
  const checks = Array.isArray(s.selfcheck) ? s.selfcheck.filter((c) => c && typeof c === 'object') : [];
  const rows = checks.map((c) => ({ c: c, state: checkStateOf(c), priority: checkPriorityOf(c) }));
  const order = { bad: 0, unknown: 1, ok: 2 };
  rows.sort((a, b) => {
    const byState = order[a.state] - order[b.state];
    if (byState) return byState;
    if (a.priority === b.priority) return 0;
    return a.priority === 'key' ? -1 : 1;
  });
  const keyBad = rows.filter((r) => r.priority === 'key' && r.state === 'bad').length;
  const keyUnknown = rows.filter((r) => r.priority === 'key' && r.state === 'unknown').length;
  const softBad = rows.filter((r) => r.priority !== 'key' && r.state === 'bad').length;
  const checkBrief = $('#checkBrief');
  if (checkBrief) {
    let brief = '· 关键项全部正常';
    let tone = 'var(--ok)';
    if (!rows.length) {
      brief = '· 自检未知（拿不到结果）';
      tone = 'var(--warn)';
    } else if (keyBad) {
      brief = '· ' + keyBad + ' 项关键异常' + (softBad ? '（另有 ' + softBad + ' 项非关键提示）' : '');
      tone = 'var(--bad)';
    } else if (keyUnknown) {
      brief = '· ' + keyUnknown + ' 项关键未知' + (softBad ? '（另有 ' + softBad + ' 项非关键提示）' : '');
      tone = 'var(--warn)';
    } else if (softBad) {
      brief = '· 关键项全部正常（' + softBad + ' 项非关键提示）';
    }
    checkBrief.textContent = brief;
    checkBrief.style.color = tone;
  }
  // 完整控制台入口按 state.bridge.port 校正（config.consolePort 可能改过），仍然不带 token
  const fullLink = document.getElementById('fullConsole');
  if (fullLink) {
    const linkPort = Number(s.bridge && s.bridge.port) || 3100;
    const linkUrl = 'http://127.0.0.1:' + linkPort + '/';
    if (fullLink.getAttribute('href') !== linkUrl) fullLink.setAttribute('href', linkUrl);
    const label = fullLink.querySelector('.lc');
    if (label) label.textContent = String(linkPort);
  }
  $('#checkTable').innerHTML = rows.length ? rows.map((r) => {
    const dot = r.state === 'ok' ? 'ok' : (r.state === 'bad' ? 'bad' : 'warn');
    const prio = r.priority === 'key' ? ' <span class="tag key">关键</span>' : '';
    const detail = r.c.detail || (r.state === 'unknown' ? '未知（这一项没有结果）' : '');
    return '<tr><td><span class="dot ' + dot + '"></span></td><td>' + esc(r.c.label || r.c.id) + prio +
      '</td><td class="dim-2">' + esc(detail) + '</td></tr>';
  }).join('') : '<tr><td colspan="3" class="empty">自检未知：桥接没起来或自检请求失败，这一页不能当成「全部通过」</td></tr>';

  // 【2026-12-08】顶栏结论只认三态：未知写「部分未知」，绝不能写成「全部正常」。
  // 端口在监听不再参与判定；ComfyUI / TTS / 备用号停机也不影响这里。
  $('#dotOverall').className = 'dot ' + health.tone;
  setOverall(health.text);
  $('#txtOverall').title = health.detail;
  $('#txtBridge').textContent = hKeys.bridge === 'ok'
    ? (hKeys.snowluma === 'ok' ? '已连接' : (hKeys.snowluma === 'bad' ? '未连接' : '连接未知'))
    : (hKeys.bridge === 'bad' ? '无响应' : '未知');
  $('#stamp').textContent = new Date(s.at).toLocaleTimeString('zh-CN');
  renderTasks(s.tasks || []);
  renderRestart(s.restart);
  syncFoldAria();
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
  if (v === 'failed' || v === 'timeout') return '<span class="tag bad">' + v + '</span>';
  return '<span class="tag">' + esc(v) + '</span>';
}

// 本次页面自己发起的重启 attempt：只显示与它对应的那一轮报告。
// 放 sessionStorage 是为了刷新页面后还能继续等这一轮，不会退回上一轮的历史结论。
let pendingRestartAttempt = (() => {
  try { return sessionStorage.getItem('qqb-restart-attempt') || ''; } catch { return ''; }
})();
function rememberRestartAttempt(id) {
  pendingRestartAttempt = id ? String(id) : '';
  try {
    if (pendingRestartAttempt) sessionStorage.setItem('qqb-restart-attempt', pendingRestartAttempt);
    else sessionStorage.removeItem('qqb-restart-attempt');
  } catch {}
}
// 纯函数（与后端同名同义）：该显示哪一份报告。返回空串 = 「等待本次重启报告…」，
// 也就是绝不把上一轮历史报告当成本次结果。只依赖入参，便于从页面源码里抽出来单测。
function pickRestartAttempt(input) {
  const src = input && typeof input === 'object' ? input : {};
  const report = src.reportAttempt ? String(src.reportAttempt) : '';
  const pending = src.pendingAttempt ? String(src.pendingAttempt) : '';
  if (pending) return report === pending ? report : '';
  if (report) return report;
  return '';
}

function renderRestart(rs) {
  const sec = $('#restartSec');
  if (!sec) return;
  const rep = rs && rs.report;
  const pending = pendingRestartAttempt;
  const shownAttempt = pickRestartAttempt({
    running: !!(rs && rs.running),
    reportAttempt: rep && rep.attempt,
    pendingAttempt: pending
  });
  const waitingOwn = !!(pending && shownAttempt !== pending);
  // 自己发起的那一轮还没写报告时，卡片也要在，但只写「等待本次重启报告…」
  if (!rs || (!rs.running && !rep && !pending)) { sec.style.display = 'none'; return; }
  sec.style.display = '';
  // 已结束的历史报告默认收起（只留标题行摘要），进行中自动展开。
  // 只在「进行中 → 结束」这一次切换时折叠，用户手动展开后不会被下一轮刷新再收起来。
  const wasRunning = sec.dataset.running === '1';
  sec.dataset.running = rs.running ? '1' : '0';
  if (rs.running || waitingOwn) sec.classList.remove('collapsed');
  else if (wasRunning || sec.dataset.init !== '1') sec.classList.add('collapsed');
  sec.dataset.init = '1';

  const rb = $('#btnRestart');
  if (rb) rb.disabled = !!rs.running;

  $('#rsPhase').textContent = waitingOwn
    ? ('等待本次重启报告…' + (rs.running ? '（进行中）' : ''))
    : ((RS_PHASE[rep?.phase] || rep?.phase || '—') +
      (rs.running ? '（进行中）' : '') + (rep?.trigger ? ' · 由 ' + rep.trigger + ' 发起' : ''));

  const state = waitingOwn ? 'warn'
    : (rs.running ? 'warn' : (rep?.result === 'ok' ? 'ok' : (rep?.result === 'failed' ? 'bad' : 'warn')));
  $('#rsPill').innerHTML = '<span class="dot ' + state + '"></span><span>' +
    (waitingOwn ? '等待报告' : (rs.running ? '运行中' : (RS_RESULT[rep?.result] || '—'))) + '</span>';

  const bits = [];
  if (waitingOwn) {
    bits.push('本次尝试 ' + pending);
    bits.push('只显示这一轮的报告，上一轮的历史结论不算数');
    if (rs.warnings && rs.warnings.length) bits.push(rs.warnings.join('；'));
  } else {
    const when = rep?.finishedAt || rep?.startedAt;
    if (when) bits.push(new Date(when).toLocaleString('zh-CN'));
    if (Number.isFinite(rep?.durationMs)) bits.push('耗时 ' + (rep.durationMs / 1000).toFixed(1) + ' 秒');
    if (rep?.release) bits.push(rep.release.ok ? '端口已全部释放' : '端口释放不完整');
    if (rs.warnings && rs.warnings.length) bits.push(rs.warnings.join('；'));
  }
  $('#rsMeta').textContent = bits.join(' · ');

  const svcRows = waitingOwn ? [] : (rep?.services || []);
  $('#rsRows').innerHTML = svcRows.length ? svcRows.map((s) =>
    '<tr><td>' + esc(s.label) + (s.port ? ' <code>' + esc(s.port) + '</code>' : '') + '</td>' +
    '<td>' + tag(s.stop) + '</td><td>' + tag(s.start) + '</td>' +
    '<td class="empty">' + esc(s.detail || (Number.isFinite(s.readyInMs) ? (s.readyInMs / 1000).toFixed(1) + ' 秒' : '')) + '</td></tr>'
  ).join('') : '<tr><td colspan="4" class="empty">' +
    (waitingOwn ? '等待本次重启报告…（不拿上一轮的明细充数）' : '还没有明细') + '</td></tr>';

  // 这一轮的报告已经对上并且结束：清掉 pending，回归「显示历史报告」的旧行为。
  if (!waitingOwn && pending && shownAttempt === pending && rep && !rs.running) {
    const finished = rep.phase === 'done' || !!rep.result;
    if (finished) rememberRestartAttempt('');
  }
}

let refreshing = false;
// 【2026-12-08 离线恢复】请求必须带超时。原来 fetch 没有超时，控制台重启那几秒
// 请求会一直挂着，refreshing 卡在 true，页面此后再也不刷新——看起来就是「死了」。
// 现在 8 秒必返回，失败交给退避重试。
const REQ_TIMEOUT_MS = 8000;
async function consoleRequest(route, options = {}, timeout = REQ_TIMEOUT_MS) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const response = await fetch(route, { ...options, cache: 'no-store', signal: ctrl.signal });
    const text = await response.text();
    let data;
    try { data = JSON.parse(text); } catch {}
    if (!response.ok) throw new Error((data && data.error) || ('HTTP ' + response.status));
    if (!data || typeof data !== 'object') throw new Error('控制台返回的数据格式无效');
    return data;
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error('请求超时（' + (timeout / 1000) + ' 秒）');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

// 【2026-12-08 优化】内容没变就不重写 DOM。
// 原来每 5 秒把 13 张卡片 innerHTML 全量重建：选中文本被清、hover 会闪、整块重排。
// 用元素上的 _h 记住上次写进去的 HTML，一模一样就跳过。
let paused = false;
function setHtml(id, html) {
  const el = $(id);
  if (!el) return;
  if (el._h === html) return;
  const before = (id === '#cardsFull' || id === 'cards') ? cardValues(el) : null;
  el._h = html;
  el.innerHTML = html;
  if (before) flashValues(el, before);
}

// 【动效】数值变了闪一下：重建前记下「卡片名 → 数值」，重建后逐个比，只给真变了的加 .flash。
// 不加这个，卡片每 5 秒原地重建一次，人根本看不出哪个数字刚动过。
function cardValues(root) {
  const m = new Map();
  root.querySelectorAll('.card').forEach((c) => {
    const n = c.querySelector('.name');
    const v = c.querySelector('.val');
    if (n && v) m.set(n.textContent.trim(), v.textContent.trim());
  });
  return m;
}
function flashValues(root, before) {
  root.querySelectorAll('.card').forEach((c) => {
    const n = c.querySelector('.name');
    const v = c.querySelector('.val');
    if (!n || !v) return;
    const prev = before.get(n.textContent.trim());
    if (prev === undefined || prev === v.textContent.trim()) return;
    v.classList.add('flash');
  });
}

function setLog(id, lines) {
  const el = $(id);
  if (!el) return;
  const txt = (lines || []).slice(-10).join('\n') || '—';
  if (el.textContent !== txt) el.textContent = txt;
}

// 【2026-12-08 离线恢复】离线条：要写清「第几次失败、几秒后重试」，并且能手动重试。
// 只改顶栏文字等于没说——页面看起来还是「一动不动」。
function renderOffline(text, tone) {
  const bar = $('#offlineBar');
  if (!bar) return;
  const dot = $('#offlineDot');
  if (dot) dot.className = 'dot ' + (tone === 'warn' ? 'warn' : 'bad');
  const el = $('#offlineText');
  if (el) el.textContent = text;
  bar.dataset.recovered = '0';
  bar.dataset.tone = tone === 'warn' ? 'warn' : 'bad';
  clearTimeout(bar._t);
  bar.hidden = false;
}

function renderOnline(note) {
  const bar = $('#offlineBar');
  if (!bar || bar.hidden) return;
  const dot = $('#offlineDot');
  if (dot) dot.className = 'dot ok';
  const el = $('#offlineText');
  if (el) el.textContent = note || '已恢复：控制台在响应';
  bar.dataset.recovered = '1';
  bar.dataset.tone = 'ok';
  clearTimeout(bar._t);
  bar._t = setTimeout(() => { bar.hidden = true; }, 4000);
}

// 【2026-12-08 刷新语义】三个手动入口（立即刷新 / 立即重试 / R 键）都要真采：
//   · 一律带 fresh=1；暂停只停自动轮询，手动照常工作；
//   · 同一时刻只允许一个 /api/state；撞上正在进行的请求就排队（pendingManual），不静默丢；
//   · 提示语必须等请求结果回来再写，不能点完先喊「已刷新」。
let pendingManual = false;

async function refresh(force = false) {
  // 暂停只停自动轮询：强制请求（手动刷新 / 重试 / R）照常进行
  if (!force && paused) { scheduleRefresh(); return { ok: false, skipped: true, error: '自动刷新已暂停' }; }
  if (refreshing) {
    // 手动刷新撞上轮询/上一份请求：记下来，等当前这一份结束立刻补做，而不是丢掉
    if (force) pendingManual = true;
    return { ok: false, queued: true, error: '正在刷新，这一次已排队' };
  }
  clearTimeout(refreshTimer);
  refreshTimer = null;
  refreshing = true;
  const route = '/api/state' + (force ? '?fresh=1' : '');
  const refreshLogs = consoleRequest('/api/logs').then((logs) => {
    setLog('#logStart', logs.start);
    setLog('#logBridge', logs.bridge);
    setLog('#logGsvIdle', logs.gsvIdle);
    setLog('#logGsvLazy', logs.gsvLazy);
    setLog('#logLauncher', logs.launcher);
  }).catch(() => {});
  try {
    const wasOffline = failStreak > 0;
    const data = await consoleRequest(route);
    render(data);
    markBooted();
    failStreak = 0;
    if (wasOffline) renderOnline('已恢复：控制台在响应');
    return { ok: true, at: data && data.at, state: data };
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    failStreak++;
    setOverall('控制台读不到状态：' + msg);
    $('#dotOverall').className = 'dot bad';
    const next = paused ? '自动刷新已暂停，点「立即重试」或按 R' : Math.round(pollDelay() / 1000) + ' 秒后自动重试';
    renderOffline('控制台暂时读不到状态：' + msg + '（' + next + '）');
    return { ok: false, error: msg };
  } finally {
    await refreshLogs;
    refreshing = false;
    if (pendingManual) {
      // 排队的手动刷新：立刻补一份 fresh，并且同样「结果回来再提示」。
      // 只补一份（连点也不会刷爆）：走 manualRefresh，成功/失败都会给出真实结论。
      pendingManual = false;
      setTimeout(() => { void manualRefresh(); }, 0);
    } else {
      scheduleRefresh();
    }
  }
}

// 三个手动入口统一走这里：结果回来再提示；失败说清真实错误和下一步
async function manualRefresh() {
  const ico = document.querySelector('#btnRefresh .ico');
  if (ico) { ico.classList.remove('spin'); void ico.getBoundingClientRect(); ico.classList.add('spin'); }
  const r = await refresh(true);
  if (r && r.ok) toast('已刷新 · ' + fmtClock(r.at || Date.now()));
  else if (r && r.queued) toast('正在刷新，这一次已排队，结果回来再提示…', 2600);
  else toast('刷新失败：' + ((r && r.error) || '未知错误') + '（稍后自动重试，也可点「立即重试」或按 R）', 7000);
  return r;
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
    }, 23000);
    // 记住本次重启的 attempt：页面只显示与它对应的那一轮报告，不把上一轮历史报告当本次结果
    if (action === 'restart' && d && d.ok && d.attempt) rememberRestartAttempt(d.attempt);
    toast(d.ok ? meta.done : ('失败：' + (d.error || d.output)), d.ok ? 5000 : 7000);
  } catch (e) {
    toast('指令发送失败：' + e.message, 7000);
  } finally {
    busy = false;
    for (const id of ['#btnStart', '#btnStop', '#btnRestart']) $(id).disabled = false;
    setTimeout(() => { void refresh(true); }, 1200);
  }
}

$('#btnStart').onclick = () => act('start');
$('#btnStop').onclick = () => act('stop');
$('#btnRestart').onclick = () => act('restart');
// 2026-12-08：轮询改成「有界退避 + 自调度」。
// 正常前台 5 秒、后台 15 秒；连续失败按 2→4→8→16→30 秒退避，恢复后立刻回到 5 秒。
let refreshTimer = null;
let failStreak = 0;
function pollDelay() {
  if (failStreak > 0) return Math.min(30000, 2000 * Math.pow(2, Math.min(failStreak - 1, 4)));
  return document.hidden ? 15000 : 5000;
}
function scheduleRefresh() {
  // 只留一个 timer：清掉旧的再设。visibilitychange / 暂停恢复 / 动作后刷新
  // 都只可能留下这一份轮询，不会叠出双份。
  clearTimeout(refreshTimer);
  refreshTimer = null;
  if (paused || refreshing) return;
  refreshTimer = setTimeout(() => { refreshTimer = null; void refresh(); }, pollDelay());
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) scheduleRefresh();
  else void refresh();
});

// 分区折叠：点标题切换，并且把状态记进 localStorage —— 你收起「健康检查」之后
// 刷新页面不会被弹回来（重启进度那条由 renderRestart 自己管，这里跳过它）。
// v2：2026-12-14 改版把折叠键换成「标题纯文字」，旧键（带结论那版）已失效，换库避免套用
// 几个月前的旧折叠状态（实测旧库里存着 {"健康检查":true}，打开就是收起的，看不出哪一项不对）。
const FOLD_KEY = 'qqb-console-folds-v3';  // 2026-12-14：默认折叠变了，换新库，免得旧偏好把新默认顶掉
const loadFolds = () => { try { return JSON.parse(localStorage.getItem(FOLD_KEY) || '{}') || {}; } catch { return {}; } };
const saveFolds = (m) => { try { localStorage.setItem(FOLD_KEY, JSON.stringify(m)); } catch {} };
// 折叠键用「标题里的纯文字」：原来用 h2.textContent，而健康检查标题后面跟着会变的结论
// （· 关键项全部正常 / · 1 项关键异常），一变就等于换了个键，记住的展开状态就丢。
function foldKeyOf(h) {
  let k = '';
  for (const n of h.childNodes) if (n.nodeType === 3) k += n.textContent;
  return k.trim();
}
function syncFoldAria() {
  document.querySelectorAll('section.fold > h2').forEach((h) => {
    h.setAttribute('aria-expanded', h.parentElement.classList.contains('collapsed') ? 'false' : 'true');
  });
}
// 【动效】折叠要能「动画着」收放，就不能用 display:none（那只能瞬切）。
// 把每个折叠分区的非标题子节点包进 .fbody > .finner，靠 grid-template-rows 1fr↔0fr 过渡高度。
document.querySelectorAll('section.fold').forEach((sec) => {
  const h = sec.querySelector('h2');
  if (!h || sec.querySelector(':scope > .fbody')) return;
  const outer = document.createElement('div');
  outer.className = 'fbody';
  const inner = document.createElement('div');
  inner.className = 'finner';
  let n = h.nextSibling;
  while (n) { const next = n.nextSibling; inner.appendChild(n); n = next; }
  outer.appendChild(inner);
  sec.appendChild(outer);
});

// 【动效】整页结论变化时轻弹一下：文字真的换了才播，避免每 5 秒都动。
let lastOverall = '';
function setOverall(text) {
  const el = $('#txtOverall');
  if (!el || el.textContent === text) return;
  el.textContent = text;
  const box = el.closest('.hero-status');
  if (box && lastOverall) {
    box.classList.remove('changed');
    void box.offsetWidth;
    box.classList.add('changed');
  }
  lastOverall = text;
}

// 【动效】首屏卡片入场动画只放一次：数据落地后 0.7 秒把 .booted 挂上，
// 之后卡片重建就只剩数值闪动，不会整块重播。
function markBooted() {
  if (document.body.classList.contains('booted') || document.body.dataset.booting === '1') return;
  document.body.dataset.booting = '1';
  setTimeout(() => { document.body.classList.add('booted'); }, 700);
}

document.querySelectorAll('section.fold').forEach((sec) => {
  if (sec.id === 'restartSec') return;
  const key = foldKeyOf(sec.querySelector('h2') || document.createElement('h2'));
  if (!key) return;
  const saved = loadFolds();
  if (typeof saved[key] === 'boolean') sec.classList.toggle('collapsed', saved[key]);
});
// 标题当按钮用：键盘 Enter / 空格也能开合，读屏能读到 aria-expanded。
document.querySelectorAll('section.fold > h2').forEach((h) => {
  const sec = h.parentElement;
  const toggle = () => {
    sec.classList.toggle('collapsed');
    syncFoldAria();
    if (sec.id === 'restartSec') return;
    const saved = loadFolds();
    saved[foldKeyOf(h)] = sec.classList.contains('collapsed');
    saveFolds(saved);
  };
  h.setAttribute('role', 'button');
  h.setAttribute('tabindex', '0');
  h.addEventListener('click', toggle);
  h.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ' && e.key !== 'Spacebar') return;
    e.preventDefault();
    toggle();
  });
});
syncFoldAria();
// 键盘：R 立即刷新、P 暂停/继续（输入框里敲不拦）
document.addEventListener('keydown', (e) => {
  if (e.target && /^(input|textarea|select)$/i.test(e.target.tagName)) return;
  // R 必须真采（fresh=1）并且等结果再提示；暂停时也照常工作
  if (e.key === 'r' || e.key === 'R') { if (e.ctrlKey || e.metaKey || e.altKey) return; void manualRefresh(); }
  else if (e.key === 'p' || e.key === 'P') $('#btnPause').click();
});
// 立即刷新 / 暂停轮询（页面开着的时候不想让它一直转就按暂停）
$('#btnRefresh').onclick = () => { void manualRefresh(); };
$('#btnPause').onclick = () => {
  paused = !paused;
  const b = $('#btnPause');
  $('#txtPause').textContent = paused ? '继续' : '暂停';
  $('#icoPause').hidden = paused;
  $('#icoPlay').hidden = !paused;
  b.classList.toggle('on', paused);
  b.setAttribute('aria-pressed', paused ? 'true' : 'false');
  if (paused) { clearTimeout(refreshTimer); refreshTimer = null; scheduleRefresh(); }
  else void refresh();
  toast(paused ? '已暂停自动刷新（手动刷新 / 重试 / R 仍然可用）' : '已恢复自动刷新');
};

$('#btnRetry').onclick = () => { void manualRefresh(); };
void refresh();
</script>
</body></html>`;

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
