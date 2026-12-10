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
<title>小肥鱼控制台</title>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'%3E%3Ctext y='.9em' font-size='90'%3E%F0%9F%90%9F%3C/text%3E%3C/svg%3E">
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
  /* 【2026-12-08】完整控制台入口：显眼、同机、不带 token。
     3100 是令牌提示（原生 prompt），点取消只剩白页，所以这里明确画成「入口」而不是跳转。 */
  .full-console{display:inline-flex;align-items:center;gap:8px;padding:10px 18px;border-radius:999px;
    font-size:13.5px;font-weight:700;letter-spacing:.3px;text-decoration:none;color:#06121f;
    background:linear-gradient(180deg,#7cc6ff,#3d92e6);border:1px solid #8fd0ff;
    box-shadow:0 8px 22px rgba(74,168,255,.28);transition:transform .14s,box-shadow .14s}
  .full-console:hover{transform:translateY(-1px);box-shadow:0 12px 26px rgba(74,168,255,.36)}
  .full-console:active{transform:translateY(0)}
  .full-console .lc{font-size:11.5px;font-weight:700;opacity:.7}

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
  .split{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:13px}
  .foot{color:var(--dim);font-size:12px;margin-top:8px;line-height:1.7}
  .toast{position:fixed;right:24px;bottom:24px;background:linear-gradient(180deg,var(--card3),var(--card2));
    border:1px solid var(--accent);padding:12px 18px;border-radius:13px;font-size:13px;opacity:0;
    transition:.25s;pointer-events:none;max-width:min(480px,82vw);box-shadow:0 18px 40px rgba(0,0,0,.5)}
  .toast.show{opacity:1}

  /* 【2026-12-08 首屏】骨架屏：HTML 一到就有形，别让人对着空白卡片区等 /api/state。
     render() 第一次跑就整块换掉，不影响任何既有渲染逻辑。 */
  .skel-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr));gap:12px}
  .skel-card{height:126px;border-radius:var(--r);border:1px solid var(--line);
    background:linear-gradient(100deg,var(--card) 30%,var(--card2) 45%,var(--card) 60%);
    background-size:220% 100%;animation:skel 1.5s ease-in-out infinite}
  @keyframes skel{0%{background-position:120% 0}100%{background-position:-20% 0}}
  /* 【2026-12-08 离线恢复】横幅：读不到状态时出现，不挡任何操作，可手动重试 */
  .offline{display:flex;align-items:center;gap:10px;padding:10px 16px;margin-bottom:14px;
    border-radius:var(--r-md);border:1px solid var(--bad);background:rgba(255,107,122,.10);
    color:var(--txt);font-size:13px}
  .offline[hidden]{display:none}
  .offline[data-tone="warn"]{border-color:var(--warn);background:rgba(246,185,59,.10)}
  .offline[data-recovered="1"]{border-color:var(--ok);background:rgba(47,214,164,.10)}
  .offline .grow{flex:1 1 auto;min-width:0}
  .offline #offlineText{color:var(--txt)}
  @media (prefers-reduced-motion:reduce){.skel-card{animation:none}}

  @media (min-width:1600px){
    .grid{grid-template-columns:repeat(4,1fr)}
  }
  @media (max-width:1200px){
    .grid{grid-template-columns:repeat(auto-fit,minmax(260px,1fr))}
  }
  @media (max-width:900px){
    body{padding:18px 16px 34px}
    .split{grid-template-columns:minmax(0,1fr)}
    .fold > .card{overflow-x:auto}
    #checkTable td:last-child,#bindFoot,.offline .grow{overflow-wrap:anywhere}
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
  /* ===== 卡片分组与卡内排布 · 2026-12-08 ===== */
  /* #cards 这个容器 HTML 里带 class="grid"，会把自己当网格容器，塞进去的分组被压成网格项（实测每列 112px）。
     分组靠内层 .grid 排，所以这里必须把外层还原成普通块。 */
  #cards{display:block;margin-bottom:0}
  #cards > .cgroup{margin-bottom:22px}
  #cards > .cgroup:last-child{margin-bottom:0}
  /* 标题文字要和卡片内文字左对齐（卡片 padding 18px），否则标题比正文左出一截，看着歪 */
  #cards .cgroup > h3{margin:0 0 11px;padding-left:17px;font-size:12.5px;font-weight:650;
    letter-spacing:.4px;color:var(--dim);display:flex;align-items:center;gap:8px}
  #cards .cgroup > h3:before{content:"";width:3px;height:13px;border-radius:2px;
    background:linear-gradient(180deg,var(--accent),var(--accent2))}
  #cards .cgroup > .grid{grid-template-columns:repeat(4,minmax(0,1fr));gap:14px;margin-bottom:0}
  #cards .card{display:flex;flex-direction:column;min-height:126px;padding:14px 18px 13px}
  /* 基础样里的 .name 是 justify-between（原来把状态点甩到右上角），这里必须显式靠左，
     否则「QQ 客户端」会被推到卡片最右边，看着像标题跑丢了。 */
  #cards .card .name{display:flex;align-items:center;justify-content:flex-start;gap:8px;
    font-size:12.5px;font-weight:600;letter-spacing:.3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  #cards .card .name .dot{width:8px;height:8px;margin:0}
  #cards .card .val{margin-top:7px;font-size:20px;line-height:1.25;font-weight:700}
  #cards .card .meta{margin-top:6px;font-size:12px;line-height:1.5;
    display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
  #cards .card .meta.sub2{margin-top:auto;padding-top:10px;color:var(--dim2);font-size:11.5px;
    -webkit-line-clamp:1;font-variant-numeric:tabular-nums}
  /* 重启进度表：第 2/3 列（停止/启动）原来被挤到 20px，was-down 竖着断成两行，
     第一列「SnowLuma WebUI 5099」也被折行。这三列一律不换行，详情列保持可折。 */
  #rsRows td:nth-child(1),#rsRows td:nth-child(2),#rsRows td:nth-child(3),#rsRows th{white-space:nowrap}
  #rsRows td:nth-child(2),#rsRows td:nth-child(3){text-align:center}
  @media (max-width:1400px){#cards .cgroup > .grid{grid-template-columns:repeat(2,minmax(0,1fr))}}
  @media (max-width:760px){#cards .cgroup > .grid{grid-template-columns:minmax(0,1fr)}
    #cards .card{min-height:0}}
  /* ===== 分区折叠 / 工具栏 / 状态色 · 2026-12-08 ===== */
  section.fold > h2{cursor:pointer;user-select:none;transition:color .14s}
  section.fold > h2:hover{color:var(--txt)}
  section.fold > h2:before{content:"▾";display:inline-block;width:13px;color:var(--dim2)}
  section.fold.collapsed > h2:before{content:"▸"}
  section.fold.collapsed > :not(h2){display:none}
  section.fold.collapsed{margin-bottom:14px}
  /* 折叠后明确写出「点击展开」，别让人对着一个标题猜 */
  section.fold.collapsed > h2:after{content:"（点击展开）";font-weight:400;font-size:11px;
    color:var(--dim2);margin-left:5px}
  /* 分区标题下加一条细线，区与区之间有呼吸感 */
  section > h2{border-bottom:1px solid var(--line);padding-bottom:7px;margin-bottom:11px}
  /* 健康检查 10 行，行高收紧一档，整块少占约 120px */
  #checkTable td{padding:6px 12px;font-size:12px}
  #checkTable th{padding:6px 12px}
  .bar-spacer{flex:1 1 auto;min-width:8px}
  button.ghost{background:transparent;border-color:var(--line2);color:var(--dim);padding:9px 14px;box-shadow:none}
  button.ghost:hover{color:var(--txt);border-color:var(--accent);box-shadow:none}
  button.ghost.on{color:var(--warn);border-color:var(--warn)}
  /* 异常项的数值直接染色，扫一眼就能抓到  */
  #cards .card.bad .val{color:var(--bad)}
  #cards .card.warn .val{color:var(--warn)}
  pre{max-height:150px}
  /* 超宽屏（2K/4K 全屏）把内容收在中间，不然全贴着左边长一条 */
  @media (min-width:2200px){body{max-width:2040px;margin:0 auto}}
</style></head>
<body>
<header class="hero">
  <div>
    <h1><span class="logo">🐋</span>小肥鱼控制台</h1>
    <div class="sub"><span>服务状态 · 接口指向 · 一键启停</span><span id="stamp"></span><span id="bootLine"></span></div>
  </div>
  <div class="hero-right">
    <div class="hero-status"><span class="dot" id="dotOverall"></span><span id="txtOverall">检测中…</span></div>
    <a class="full-console" id="fullConsole" href="{{FULL_CONSOLE_URL}}" target="_blank" rel="noopener noreferrer">完整控制台 <span class="lc">{{FULL_CONSOLE_PORT}}</span> →</a>
    <div class="hero-bridge">桥接 <span id="txtBridge">—</span></div>
  </div>
</header>

<div id="dashboard">
<div class="offline" id="offlineBar" hidden><span class="dot bad" id="offlineDot"></span><span class="grow" id="offlineText" role="status"></span><button class="ghost" id="btnRetry">立即重试</button></div>
<div class="bar">
  <button class="primary" id="btnStart">启动全部</button>
  <button class="danger" id="btnStop">关闭全部</button>
  <button class="danger" id="btnRestart" title="停干净 → 等端口释放 → 按依赖序启动 → 逐服务探活">重启桥接和配套服务（保留 DSH）</button>
  <span class="bar-spacer"></span>
  <button class="ghost" id="btnRefresh" title="立刻拉一次状态，不等下一轮">立即刷新</button>
  <button class="ghost" id="btnPause" title="暂停自动刷新，省点 CPU">暂停</button>
</div>

<!-- 2026-12-08：外层「服务」标题删掉——下面已有 3 个分组标题，多一层 h2 只是重复占位 -->
<!-- 【2026-12-08 定位优先】健康检查挪到最前：出故障时第一屏就是「哪一项不对」，
     而不是先滚过一屏卡片才知道「哦，有红的」。异常项在 render() 里排到最上面。 -->
<section class="fold"><h2>健康检查 <span id="checkBrief" style="color:#4aa8ff;text-transform:none;letter-spacing:0"></span></h2>
  <div class="card" style="padding:6px 10px">
  <table><thead><tr><th style="width:40px"></th><th>项目</th><th>详情</th></tr></thead>
  <tbody id="checkTable"></tbody></table></div>
</section>

<!-- 2026-12-08 首屏：先给 8 张占位卡，/api/state 回来前页面不是空的一片 -->
<section class="svc"><div id="cards"><div class="skel-grid" id="skelGrid">
  <div class="skel-card"></div><div class="skel-card"></div><div class="skel-card"></div><div class="skel-card"></div>
  <div class="skel-card"></div><div class="skel-card"></div><div class="skel-card"></div><div class="skel-card"></div>
</div></div></section>

<section id="restartSec" class="fold" style="display:none">
  <h2>安全重启进度</h2>
  <div class="card">
    <div class="name"><span id="rsPhase">—</span><span class="pill" id="rsPill">—</span></div>
    <div class="meta" id="rsMeta" style="margin-top:6px"></div>
    <table style="margin-top:8px"><thead><tr><th style="width:150px">服务</th><th style="width:80px">停止</th><th style="width:80px">启动</th><th>详情</th></tr></thead>
    <tbody id="rsRows"></tbody></table>
  </div>
</section>

<section class="fold"><h2>接口指向（谁在这个端口上说话）</h2>
  <div class="card" style="padding:6px 10px">
  <table><thead><tr><th>端口</th><th>账号</th><th>昵称</th><th>在线</th><th>桥接用</th></tr></thead>
  <tbody id="idTable"></tbody></table></div>
  <div class="foot" id="bindFoot"></div>
</section>

<section class="split">
  <div><h2>启动日志 <span id="lastStart" style="color:#4aa8ff;text-transform:none;letter-spacing:0"></span></h2><pre id="logStart">—</pre></div>
  <div><h2>启动入口 <span style="color:#4aa8ff;text-transform:none;letter-spacing:0">快捷方式 → 7799</span></h2><pre id="logLauncher">—</pre></div>
</section>

<section class="split">
  <div><h2>桥接日志</h2><pre id="logBridge">—</pre></div>
  <div><h2>语音唤醒记录</h2><pre id="logGsvLazy">—</pre></div>
</section>

<section class="fold"><h2>TTS 空闲回收 <span style="color:#4aa8ff;text-transform:none;letter-spacing:0">2 分钟不用就优雅停 · 桥接内置 + guard 兜底</span></h2><pre id="logGsvIdle">—</pre></section>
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

  // 【2026-12-08 卡片重排】12 张卡原来等权平铺：宽屏 4 列时最后一行孤零零一张，
  // 组与组之间没有语义边界，看着就是一堵墙。现在拆成 3 组 × 4 张，每组一个标题，
  // 正好排满每一行；卡内改成 点+名称 → 值 → 说明 → 底部时间，同组卡片等高底对齐。
  const group = (title, cards) => '<div class="cgroup"><h3>' + title + '</h3><div class="grid">' + cards.join('') + '</div></div>';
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
  setHtml('#cards', [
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
    const prio = r.priority === 'key' ? '' : ' <span class="tag">非关键</span>';
    const detail = r.c.detail || (r.state === 'unknown' ? '未知（这一项没有结果）' : '');
    return '<tr><td><span class="dot ' + dot + '"></span></td><td>' + esc(r.c.label || r.c.id) + prio +
      '</td><td style="color:var(--dim2)">' + esc(detail) + '</td></tr>';
  }).join('') : '<tr><td colspan="3" style="color:#8ba0bd">自检未知：桥接没起来或自检请求失败，这一页不能当成「全部通过」</td></tr>';

  // 【2026-12-08】顶栏结论只认三态：未知写「部分未知」，绝不能写成「全部正常」。
  // 端口在监听不再参与判定；ComfyUI / TTS / 备用号停机也不影响这里。
  $('#dotOverall').className = 'dot ' + health.tone;
  $('#txtOverall').textContent = health.text;
  $('#txtOverall').title = health.detail;
  $('#txtBridge').textContent = hKeys.bridge === 'ok'
    ? (hKeys.snowluma === 'ok' ? '已连接' : (hKeys.snowluma === 'bad' ? '未连接' : '连接未知'))
    : (hKeys.bridge === 'bad' ? '无响应' : '未知');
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
    '<td style="color:#8ba0bd">' + esc(s.detail || (Number.isFinite(s.readyInMs) ? (s.readyInMs / 1000).toFixed(1) + ' 秒' : '')) + '</td></tr>'
  ).join('') : '<tr><td colspan="4" style="color:#8ba0bd">' +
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
  el._h = html;
  el.innerHTML = html;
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
    failStreak = 0;
    if (wasOffline) renderOnline('已恢复：控制台在响应');
    return { ok: true, at: data && data.at, state: data };
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    failStreak++;
    $('#txtOverall').textContent = '控制台读不到状态：' + msg;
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
const FOLD_KEY = 'qqb-console-folds';
const loadFolds = () => { try { return JSON.parse(localStorage.getItem(FOLD_KEY) || '{}') || {}; } catch { return {}; } };
const saveFolds = (m) => { try { localStorage.setItem(FOLD_KEY, JSON.stringify(m)); } catch {} };
document.querySelectorAll('section.fold').forEach((sec) => {
  if (sec.id === 'restartSec') return;
  const key = (sec.querySelector('h2') || {}).textContent;
  if (!key) return;
  const saved = loadFolds();
  if (typeof saved[key] === 'boolean') sec.classList.toggle('collapsed', saved[key]);
});
document.querySelectorAll('section.fold > h2').forEach((h) => {
  h.addEventListener('click', () => {
    const sec = h.parentElement;
    sec.classList.toggle('collapsed');
    if (sec.id === 'restartSec') return;
    const saved = loadFolds();
    saved[(h.textContent || '').trim()] = sec.classList.contains('collapsed');
    saveFolds(saved);
  });
});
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
  b.textContent = paused ? '继续' : '暂停';
  b.classList.toggle('on', paused);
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
