#!/usr/bin/env node
// GSV 空闲回收：连续 --idle-min 分钟（默认 20）没有语音合成就停掉 api_v2，把 2GB+ 显存还回去。
// 心跳由 src/voice-ensure.js 的 touchVoiceService() 写 state/gsv-lastuse.json。
// 用法：node scripts/gsv-idle.mjs [--once] [--idle-min=20]
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOST = '127.0.0.1';
const PORT = 15080;
const HEARTBEAT = path.join(ROOT, 'state', 'gsv-lastuse.json');
const LOG_FILE = path.join(ROOT, 'state', 'gsv-idle.log');
const argv = process.argv.slice(2);
const ONCE = argv.includes('--once');
const idleArg = argv.find((a) => a.startsWith('--idle-min='));
// 2026-12-02：默认空闲阈值 20 → 5 分钟。爸爸要求「用的时候再启动、平时别占显存」，
// 2GB 白占 20 分钟太浪费；5 分钟足够覆盖一轮连续对话，超了就还卡。
const IDLE_MIN = Math.max(1, Number(idleArg ? idleArg.split('=')[1] : (process.env.GSV_IDLE_MIN || 5)));
const IDLE_MS = IDLE_MIN * 60000;
const TICK_MS = 60000;
// 反向让位：出图要显存，她只要闲着够久就把卡还给 ComfyUI，
// 不必死等满 IDLE_MIN。默认闲置 3 分钟 + 有人在画图 = 立刻退。
const COMFY = String(process.env.COMFYUI_BASE || 'http://127.0.0.1:8188').replace(/\/+$/, '');
const COMBO_IDLE_MS = Math.max(1, Number(process.env.GSV_COMFY_YIELD_MIN || 3)) * 60000;

/** ComfyUI 队列里还有几个任务（拿不到就当 0，不阻塞回收判断）。 */
async function comfyBusy() {
  try {
    const r = await fetch(COMFY + '/queue', { signal: AbortSignal.timeout(3000) });
    if (!r.ok) return 0;
    const d = await r.json();
    return (d?.queue_running?.length ?? 0) + (d?.queue_pending?.length ?? 0);
  } catch { return 0; }
}

function log(msg) {
  const line = new Date().toLocaleString('sv-SE') + '  ' + msg + '\n';
  try {
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 1024 * 1024) fs.renameSync(LOG_FILE, LOG_FILE + '.1');
    fs.appendFileSync(LOG_FILE, line, 'utf8');
  } catch {}
}

function isOpen(port, ms = 800) {
  return new Promise((resolve) => {
    const s = net.connect({ host: HOST, port });
    let settled = false;
    const done = (v) => { if (settled) return; settled = true; try { s.destroy(); } catch {} resolve(v); };
    s.setTimeout(ms);
    s.once('connect', () => done(true));
    s.once('timeout', () => done(false));
    s.once('error', () => done(false));
  });
}

function lastUse() {
  try {
    const j = JSON.parse(fs.readFileSync(HEARTBEAT, 'utf8'));
    const at = Number(j && j.at);
    return Number.isFinite(at) ? at : 0;
  } catch { return 0; }
}

function apiPids() {
  const ps = "Get-CimInstance Win32_Process -Filter \"Name='python.exe'\" | Where-Object { $_.CommandLine -match 'api_v2' } | ForEach-Object { $_.ProcessId }";
  try {
    const out = execFileSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      encoding: 'utf8', timeout: 25000, windowsHide: true
    });
    return out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).map(Number).filter((n) => Number.isInteger(n) && n > 0);
  } catch (e) { log('查进程失败：' + e.message); return []; }
}

let running = false;
async function tick() {
  if (running) return;
  running = true;
  try {
    if (!(await isOpen(PORT))) return;
    const at = lastUse();
    if (!at) { log('端口在听但没有心跳记录，跳过（不杀，避免误伤手动启动的实例）'); return; }
    const idleMs = Date.now() - at;
    if (idleMs < IDLE_MS) {
      // 还没到正常回收线，但如果有人正在出图、而她已经闲了够久，就提前让位。
      if (idleMs >= COMBO_IDLE_MS && (await comfyBusy()) > 0) {
        const pids = apiPids();
        for (const pid of pids) {
          try {
            process.kill(pid);
            log('ComfyUI 在画图 + TTS 闲置 ' + Math.round(idleMs / 60000) + ' 分钟，提前让位 pid=' + pid);
          } catch (e) { log('让位停 pid=' + pid + ' 失败：' + e.message); }
        }
      }
      return;
    }
    const pids = apiPids();
    if (!pids.length) { log('端口在听但没找到 api_v2 进程，跳过'); return; }
    for (const pid of pids) {
      try { process.kill(pid); log('空闲 ' + Math.round(idleMs / 60000) + ' 分钟，停掉 api_v2 pid=' + pid); }
      catch (e) { log('停 pid=' + pid + ' 失败：' + e.message); }
    }
  } finally { running = false; }
}

log('启动，空闲阈值 ' + IDLE_MIN + ' 分钟' + (ONCE ? '（单轮模式）' : ''));
if (ONCE) { await tick(); log('单轮结束'); process.exit(0); }
await tick();
setInterval(() => { void tick(); }, TICK_MS);
