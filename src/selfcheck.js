// 桥接自检。
//
// 为什么需要它：媒体链路（出图 / 唱歌 / 语音）跨了四五个外部进程——ComfyUI、
// GPT-SoVITS、ffmpeg、yt-dlp/demucs 的 python 环境——任何一个卡住，模型那边
// 只看到一句「操作失败」，既说不清是哪一节断了。这个模块把「哪节断了」做成
// 结构化结果，由 /api/selfcheck 暴露给 MCP 工具，让 AI 自己就能查。
//
// 2026-11-15：原 runRepair（/api/repair 的五个 comfy/gsv 动作）已删除 —— 前端
// 控制台里从来没有调用入口，动作面也只覆盖外部依赖，属于没人用的死接口。
//
// 设计约束：
//   · 全部探针只读、有超时，任何一个挂掉都不能拖垮整张报告；
//   · 不碰 QQ 侧：这里只管本机媒体链路。

import fs from 'node:fs';
import { FFMPEG_PROJECT_EXE } from './ffmpeg-path.js';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { listProfiles } from './voice-clone.js';
import { svcPaths } from './singing.js';
import { createSelfcheckMetrics } from './selfcheck-metrics.js';

const DEFAULT_COMFY = 'http://127.0.0.1:8188';
const DEFAULT_GSV_URL = 'http://127.0.0.1:15080/tts';
const DEFAULT_GSV_PY = 'F:/tts/gsv/Scripts/python.exe';
const DEFAULT_FFMPEG = FFMPEG_PROJECT_EXE;

// 进程内有界聚合统计：只保存固定标识、数字与固定建议文案，
// 不保存 detail/hint/路径/报错原文；默认跨调用保留，便于观察连续异常。
const defaultSelfcheckMetrics = createSelfcheckMetrics();

/** 带超时的 fetch：探针绝不能把整张报告拖住。 */
async function fetchWithTimeout(url, options = {}, timeoutMs = 6000) {
  return fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
}

/** 跑一条命令并收集 stdout，带超时；失败不抛，返回 { ok, out, err }。 */
function runCapture(cmd, args, timeoutMs = 12000) {
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let child;
    try {
      child = spawn(cmd, args, { windowsHide: true });
    } catch (error) {
      resolve({ ok: false, out: '', err: String(error?.message ?? error) });
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      resolve({ ok: false, out, err: err + '（超时）' });
    }, timeoutMs);
    child.stdout.on('data', (b) => { out += String(b); });
    child.stderr.on('data', (b) => { err += String(b); });
    child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, out, err: String(e?.message ?? e) }); });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, out, err });
    });
  });
}

function fileCheck(p, label) {
  try {
    const st = fs.statSync(p);
    if (!st.isFile()) return { id: 'file', ok: false, detail: `${label} 不是文件：${p}` };
    return { ok: true, detail: `${label} ${Math.round(st.size / 1024 / 1024)}MB` };
  } catch {
    return { ok: false, detail: `${label} 不存在：${p}` };
  }
}

function diskOf(p) {
  try {
    const stat = fs.statfsSync ? fs.statfsSync(path.parse(p).root) : null;
    if (!stat) return null;
    const freeGb = (stat.bavail * stat.bsize) / 1e9;
    return { freeGb: Math.round(freeGb * 10) / 10 };
  } catch {
    return null;
  }
}

/**
 * 跑一遍全部媒体探针。
 * @param {object} options
 * @param {string} options.root 桥接根目录。
 * @param {object} options.cfg 当前 config.json 解析结果。
 * @param {object} [options.runtime] 运行时状态（dshReady / snowluma），由 bridge 传入。
 * @returns {Promise<object>} 结构化报告。
 */
export async function runSelfcheck({ root, cfg = {}, runtime = {}, metrics = defaultSelfcheckMetrics } = {}) {
  const activeMetrics = metrics && typeof metrics.startRun === 'function' ? metrics : defaultSelfcheckMetrics;
  const clock = typeof activeMetrics.now === 'function' ? () => activeMetrics.now() : Date.now;
  const runMetrics = activeMetrics.startRun();
  const comfyBase = String(cfg?.imageGen?.comfyuiBaseURL || DEFAULT_COMFY).replace(/\/+$/, '');
  const gsvUrl = String(cfg?.socialV2?.voice?.tts?.cloneUrl || DEFAULT_GSV_URL);
  const gsvPython = String(cfg?.socialV2?.voice?.tts?.pythonPath || DEFAULT_GSV_PY);
  const ffmpeg = String(cfg?.socialV2?.voice?.ffmpegPath || DEFAULT_FFMPEG);
  // 唱歌/下载音源走的是 singing.js 的 GSV venv（SING_DEMUCS_PY），
  // 跟 TTS 的 pythonPath 不是一个环境；用错了探针会误报「模块缺失」。
  const singPy = String(process.env.SING_DEMUCS_PY || DEFAULT_GSV_PY);
  const activeVoiceRef = String(cfg?.socialV2?.voice?.tts?.cloneRef || '');
  const checks = [];

  // ── 出图：ComfyUI 活着没、队列堵没堵 ────────────────────────────────
  const comfy = { id: 'comfyui', label: '出图 ComfyUI', ok: false, detail: '', hint: '' };
  const comfyStartedAt = clock();
  try {
    const started = Date.now();
    const stats = await fetchWithTimeout(`${comfyBase}/system_stats`, {}, 6000);
    if (!stats.ok) throw new Error(`HTTP ${stats.status}`);
    const body = await stats.json();
    const sys = body?.system ?? {};
    const gpu = Array.isArray(body?.devices) ? body.devices[0] : null;
    let queueLine = '未能读取队列状态';
    try {
      const q = await fetchWithTimeout(`${comfyBase}/queue`, {}, 4000);
      if (!q.ok) throw new Error('HTTP ' + q.status);
      const qb = await q.json();
      const running = qb?.queue_running?.length ?? 0;
      const pending = qb?.queue_pending?.length ?? 0;
      queueLine = running + pending === 0 ? '队列空' : `队列 ${running} 在跑 / ${pending} 排队`;
      if (running + pending > 0) comfy.hint = '新的生成请求会排队，可在 ComfyUI 查看当前任务和等待时长';
    } catch { /* 队列读不到不影响结论 */ }
    comfy.ok = true;
    comfy.detail = `响应 ${Date.now() - started}ms · ${queueLine}`
      + (gpu ? ` · 显存 ${Math.round((gpu.vram_free ?? 0) / 1e9)}/${Math.round((gpu.vram_total ?? 0) / 1e9)}GB` : '')
      + (sys.ram_free ? ` · 内存 ${Math.round(sys.ram_free / 1e9)}/${Math.round(sys.ram_total / 1e9)}GB` : '');
  } catch (error) {
    comfy.detail = `连不上 ${comfyBase}：${String(error?.message ?? error).slice(0, 120)}`;
    comfy.hint = 'ComfyUI 没起来或端口变了：本地出图会全挂，可先改用 provider=dashscope 出图，再让人把 ComfyUI 拉起来';
  }
  checks.push(comfy);
  runMetrics.record(comfy.id, clock() - comfyStartedAt, comfy.ok);

  // ── 语音克隆服务 ─────────────────────────────────────────────────
  const gsv = { id: 'gsv', label: '语音克隆 GSV', ok: false, detail: '', hint: '' };
  const gsvStartedAt = clock();
  let probeUrl;
  try {
    probeUrl = new URL(gsvUrl);
    if (probeUrl.pathname === '/') probeUrl.pathname = '/tts';
    const response = await fetchWithTimeout(probeUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}'
    }, 8000);
    const validationResponse = response.status === 400 || response.status === 422;
    gsv.ok = response.ok || validationResponse;
    gsv.detail = 'HTTP ' + response.status
      + (validationResponse ? '，推理接口已响应参数校验' : gsv.ok ? '，推理接口可达' : '，推理接口不可用');
    await response.body?.cancel().catch(() => {});
  } catch (error) {
    // 2026-12-02：语音服务改成「按需唤醒、平时关着省显存」，所以端口没开是**正常态**，
    // 不是故障。以前这里一律判 BAD，导致按需模式下自检永远红。
    // 只有「端口开着但不响应」（超时/报错）才算真故障——那说明它卡住了。
    const causeCode = String(error?.cause?.code || error?.code || '');
    const refused = causeCode === 'ECONNREFUSED' && ['127.0.0.1', 'localhost'].includes(probeUrl?.hostname);
    if (refused) {
      gsv.ok = true;
      gsv.standby = true;
      gsv.detail = '未启动（按需唤醒，首次合成约 6~17 秒）';
      gsv.hint = '';
    } else {
      gsv.detail = '推理接口请求失败：' + (causeCode || String(error?.message ?? error)).slice(0, 80);
      gsv.hint = '检查语音配置中的 cloneUrl 及 GPT-SoVITS 服务日志（端口开着却不应答＝卡住了）';
    }
  }
  if (!gsv.ok && !gsv.hint) gsv.hint = '检查语音配置中的 cloneUrl 及 GPT-SoVITS 服务日志';
  checks.push(gsv);
  runMetrics.record(gsv.id, clock() - gsvStartedAt, gsv.ok);

  // ── 唱歌依赖：ffmpeg / yt-dlp / demucs ───────────────────────────
  const ffStartedAt = clock();
  const ff = fileCheck(ffmpeg, 'ffmpeg');
  const ffCheck = {
    id: 'ffmpeg',
    label: 'ffmpeg',
    ok: ff.ok,
    detail: ff.detail,
    hint: ff.ok ? '' : '切片、探测时长、转码都靠它；唱歌和语音条会整条挂'
  };
  checks.push(ffCheck);
  runMetrics.record(ffCheck.id, clock() - ffStartedAt, ffCheck.ok);

  const ytdlp = { id: 'ytdlp', label: 'yt-dlp（下载音源）', ok: false, detail: '', hint: '' };
  const ytdlpStartedAt = clock();
  const ytv = await runCapture(singPy, ['-m', 'yt_dlp', '--version'], 20000);
  ytdlp.ok = ytv.ok;
  ytdlp.detail = ytv.ok ? `版本 ${ytv.out.trim().split(/\r?\n/).pop()}` : `跑不起来：${(ytv.err || ytv.out).trim().slice(0, 120)}`;
  if (!ytdlp.ok) ytdlp.hint = '唱歌没法从链接/歌名拿音源：只能唱语音库里已有的文件';
  checks.push(ytdlp);
  runMetrics.record(ytdlp.id, clock() - ytdlpStartedAt, ytdlp.ok);

  const demucs = { id: 'demucs', label: 'demucs（分离人声）', ok: false, detail: '', hint: '' };
  const demucsStartedAt = clock();
  const dm = await runCapture(singPy, ['-c', 'import demucs; print(demucs.__version__)'], 25000);
  demucs.ok = dm.ok;
  demucs.detail = dm.ok ? `模块 ${dm.out.trim().split(/\r?\n/).pop()}` : `导不进来：${(dm.err || dm.out).trim().split(/\r?\n/).pop()?.slice(0, 120)}`;
  if (!demucs.ok) demucs.hint = '唱歌会退化成「直接用原音」，伴奏去不掉；separate=false 可绕过';
  checks.push(demucs);
  runMetrics.record(demucs.id, clock() - demucsStartedAt, demucs.ok);

  // ── 唱转引擎（seed-vc）：2026-12-01 加 ───────────────────────────
  // 这一项以前完全没检查：2026-12 磁盘上 seed-vc-main 被整个挪走后，
  // 自检全绿、但一开唱就 spawn ENOENT，日志里只有一行。三件套缺一件都是硬故障。
  const svcStartedAt = clock();
  const svc = svcPaths((cfg && cfg.socialV2 && cfg.socialV2.singing) || {});
  const svcScriptPath = path.isAbsolute(svc.script) ? svc.script : path.join(svc.dir, svc.script);
  const svcCkptPath = path.isAbsolute(svc.checkpoint) ? svc.checkpoint : path.join(svc.dir, svc.checkpoint);
  const svcConfPath = path.isAbsolute(svc.config) ? svc.config : path.join(svc.dir, svc.config);
  const svcMissing = [];
  if (!fs.existsSync(svc.dir)) svcMissing.push('仓库目录');
  if (!fs.existsSync(svcScriptPath)) svcMissing.push('svc_sing.py');
  if (!fs.existsSync(svcCkptPath)) svcMissing.push('唱转权重');
  if (!fs.existsSync(svcConfPath)) svcMissing.push('模型配置');
  const svcOk = svcMissing.length === 0;
  const svcCheck = {
    id: 'svc',
    label: 'seed-vc（唱转引擎）',
    ok: svcOk,
    detail: svcOk ? svc.dir + ' · ' + path.basename(svcCkptPath) : '缺 ' + svcMissing.join('、') + '（' + svc.dir + '）',
    hint: svcOk ? '' : '唱歌会一开就 ENOENT：把 seed-vc 仓库 / checkpoints 权重 / configs 预设放回 ' + svc.dir + '，或在 config.json 的 socialV2.singing.svcDir 指到新位置'
  };
  checks.push(svcCheck);
  runMetrics.record(svcCheck.id, clock() - svcStartedAt, svcCheck.ok);

  // ── 音色库 ───────────────────────────────────────────────────────
  const voices = { id: 'voices', label: '音色库', ok: false, detail: '', hint: '' };
  const voicesStartedAt = clock();
  try {
    const list = typeof listProfiles === 'function' ? listProfiles(root, activeVoiceRef) : [];
    const activeName = (list.find((x) => x.active) || {}).name || '';
    voices.ok = list.length > 0 && Boolean(activeName);
    voices.detail = `共 ${list.length} 个嗓子，当前 ${activeName || '（未选）'}`;
    if (!voices.ok) voices.hint = 'active 为空或没有嗓子：qq_voice_profiles 看清单，必要时 qq_voice_switch 切回 kobo-clean';
  } catch (error) {
    voices.detail = `读不出来：${String(error?.message ?? error).slice(0, 120)}`;
  }
  checks.push(voices);
  runMetrics.record(voices.id, clock() - voicesStartedAt, voices.ok);

  // ── 磁盘 ─────────────────────────────────────────────────────────
  const diskStartedAt = clock();
  const disk = diskOf(ffmpeg);
  if (disk) {
    const diskCheck = {
      id: 'disk',
      label: '磁盘空间',
      ok: disk.freeGb > 3,
      detail: `剩余 ${disk.freeGb}GB`,
      hint: disk.freeGb > 3 ? '' : '空间不够时出图和下载都会莫名其妙失败'
    };
    checks.push(diskCheck);
    runMetrics.record(diskCheck.id, clock() - diskStartedAt, diskCheck.ok);
  }

  // ── 运行时状态（由 bridge 注入，不重复探测）────────────────────────
  if (runtime.snowluma) {
    const snowlumaStartedAt = clock();
    const s = runtime.snowluma;
    const snowlumaCheck = {
      id: 'snowluma',
      label: 'QQ 网关 SnowLuma',
      ok: Boolean(s.connected && s.accountOnline && s.good !== false),
      detail: `connected=${s.connected} online=${s.accountOnline} good=${s.good ?? 'unknown'}` + (s.hint ? ` · ${s.hint}` : ''),
      hint: s.good === false ? '网关报告不健康，检查 SnowLuma 的运行状态' : s.connected ? '' : '检查 SnowLuma 的连接状态'
    };
    checks.push(snowlumaCheck);
    runMetrics.record(snowlumaCheck.id, clock() - snowlumaStartedAt, snowlumaCheck.ok);
  }
  if (runtime.dsh !== undefined) {
    const dshStartedAt = clock();
    const dshCheck = {
      id: 'dsh',
      label: 'DSH 宿主',
      ok: Boolean(runtime.dsh),
      detail: runtime.dsh ? '就绪' : '未就绪',
      hint: runtime.dsh ? '' : '事件流没接上，出图和说话都不会有结果'
    };
    checks.push(dshCheck);
    runMetrics.record(dshCheck.id, clock() - dshStartedAt, dshCheck.ok);
  }

  const broken = checks.filter((c) => !c.ok);
  const metricsReport = runMetrics.finish();
  // 顶层刻意不用 `ok`：桥接的 agentApi 见到 body.ok === false 会当成业务失败抛错，
  // 而「某项不通」是自检的正常结论，必须原样交到模型手里。
  // metrics 为附加字段：只含固定标识、耗时数字与固定建议，不改变原有字段语义。
  return {
    healthy: broken.length === 0,
    at: new Date().toISOString(),
    summary: broken.length === 0
      ? '所有媒体链路都通'
      : `${broken.length}/${checks.length} 项不通：${broken.map((c) => c.label).join('、')}`,
    checks,
    metrics: metricsReport
  };
}