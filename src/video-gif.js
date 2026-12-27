// 视频 → GIF（2026-11-25 新增；2026-12-07 修 ffmpeg 解析、失败分档与降档计划）
//
// 为什么需要：QQ 对视频经常静默拦截（no receipt / 921 / highway），发出去群友也播不了。
// 主人定的规则是「发不出去就转 GIF 发，不许切片发一堆图」，所以 GIF 必须是能独立调用的能力，
// 也得能当 sendVideoToQQ 失败后的自动兜底。
//
// 体积策略：GIF 是个无底洞（480p/12fps/8 秒也能到 20MB），所以按「秒数 → fps → 宽度」逐档退让，
// 一旦落到 maxBytes 以下就收工；实在退到最小档还超，就返回超限而不是硬塞（QQ 图片上限 12MB）。
//
// 【2026-12-07 修·P1】旧进程转 GIF 报「超过 6MB」，真实原因是 ffmpeg 根本起不来
// （resolve 出裸 ffmpeg → PATH 里没有 → spawn ENOENT），而旧实现对**每一档**失败都只记
// lastErr 继续往下退，几十次无效转码之后把「启动失败」说成了「退到最小档仍超过 6MB」。
// 现在失败分档，只有「真转出来但太大」才继续降档：
//   · stage=ffmpeg      ：找不到/起不来 ffmpeg（致命，立即返回）
//   · stage=input       ：输入不是可解视频或文件坏（致命，立即返回）
//   · stage=bad-output  ：跑完了但产物不是有效 GIF（立即返回）
//   · stage=too-large   ：确实转出来了，但**最小档**仍超 maxBytes（只有真的跑到最小档才这么报）
//   · stage=timeout     ：总时长超预算，没跑完最小档（不冒充超限）
//
// 【2026-12-07 复核修正】降档顺序改成单调计划 gifLadderPlan：
//   · 第一档严格等于请求上限（width/fps/秒数）；
//   · 之后每一档在三个维度上都不超过请求（不再出现「请求 6fps 却先试 12fps」或 width<256 反向升档）；
//   · 计划最后一档就是全局最小档，档数 ≤ 12，不会被次数上限截在 4s 之前；
//   · 兜底限制改成**总时长预算**，而不是档数上限。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveFfmpeg } from './voice-core.js';
import { videoCommandText } from './share-card.js';
import { runFfmpeg as runFfmpegProcess } from './ffmpeg-run.js';

const STATE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'state');

export const GIF_DEFAULTS = Object.freeze({
  width: 480,
  fps: 12,
  maxSeconds: 8,
  maxBytes: 6 * 1024 * 1024,
  timeoutMs: 90000,
  totalTimeoutMs: 240000
});

// 降档阶梯（请求值不在表里时只取「不超过请求」的档）
const WIDTH_LADDER = [480, 400, 320, 256];
const FPS_LADDER = [12, 10, 8, 6];
const SECONDS_LADDER = [8, 6, 4, 3];
const GIF_SIGNATURES = ['GIF87a', 'GIF89a'];

/**
 * QQ／MCP 可见的失败原因。
 *
 * 【复核要求】只给固定阶段文案：ffmpeg 的 stderr、输入文件路径、下载 URL 一律只进内部日志，
 * 不随 result.error / 接口响应扩散出去。
 */
export const GIF_STAGE_REASON = Object.freeze({
  ffmpeg: '本机没有可用的 ffmpeg（转码组件不可用）',
  input: '这个视频解不开（可能损坏或格式不支持）',
  range: '起始时间已到视频结尾，请选更早的位置',
  'bad-output': '转出来的文件不是有效 GIF',
  'too-large': '压到最小档还是太大',
  timeout: '转码超时'
});

export function gifFailureReason(stage) {
  return GIF_STAGE_REASON[stage] || '转码没成（原因不明）';
}

export function gifFailureText(stage) {
  return '转 GIF 失败：' + gifFailureReason(stage);
}

/**
 * 显式「发 GIF / 转 GIF」意图。
 *
 * 【2026-12-07 修·P1】群员把 X 状态链接和「发GIF」紧贴在一起（查询串末尾成了 s=20发GIF）。
 * 链接净化只会切掉中文，真正决定格式的是**这句话**：明确要求 GIF 就整条链路按 GIF 走，
 * 包括自动下载、并发排队、重启恢复，不能悄悄按 MP4 发出去。
 *
 * 只认显式动词，避免「这视频有 gif 吗」「GIF 是什么」这类提问误触发：
 *   发GIF / 转GIF / 转成GIF / 发个动图 / 做成 GIF / GIF 发一下
 * 否定说法（别发GIF / 不要转GIF / 不用GIF）一律不算。
 */
const GIF_NEGATED_RE = /(?:别|不要|不用|甭|勿|不许|不必|没必要|不能|不可以|不想)\s*(?:(?:帮我|给我|替我|这|这条|这个|再)\s*)*(?:把[^，。；;,.!！?？\n]{0,8}\s*)?(?:视频|原视频|该视频)?\s*(?:(?:发|转|弄|做|整|压|传)\s*(?:给我|我)?\s*)?(?:成|为|个|一个|一下|下|出来)?\s*(?:gif|动图)/gi;
const GIF_INTENT_RES = [
  /(?:发|转|弄|做|要|来|整|压)\s*(?:给我|我)?\s*(?:个|一个|一张|一份|一段|一条|张|份|段|条|成|为|一下|下|出来)?\s*(?:gif|动图)/i,
  /(?:请|帮我|给我|我要|我想要)\s*(?:发|转|弄|做|来|整|压)\s*(?:给我|我)?\s*(?:个|一个|一张|一份|一段|一条|张|份|段|条|成|为|一下|下|出来)?\s*(?:gif|动图)/i,
  /(?:gif|动图)\s*(?:发|转|来|走)(?:一下|下|一个|个|出来)?/i
];

// 询问能力、时长或做法时不要把问题当成执行指令。明确动作仍由上面的
// 规则识别，例如「发我个 GIF」和「这条转 GIF 发」。
const GIF_QUESTION_RE = /(?:转\s*)?(?:gif|动图)\s*(?:是什么|怎么|如何|多久)|转\s*gif\s*要多久/i;
// 能力/许可询问：能不能转个GIF / 可以发个GIF吗？ / 能把这条转成GIF吗。
// 否定词与 GIF 之间允许「给我/帮我/把这条」等填充词，但不会跨过另一个媒体名。
const GIF_MODAL_PREFIX_RE = /^(?:能不能|能否|可不可以|可以不可以|可以|能|是否|行不行)/i;
const GIF_MODAL_QUESTION_RE = /^(?:能不能|能否|可以|可不可以|能|是否|行不行|可以不可以)\s*(?:(?:帮我|给我|替我|把这条|把这个|把它|这|这条|这个)\s*)*(?:把[^，。；,.!?？\n]{0,12}\s*)?(?:转|发|弄|做|整|压|传)(?:成|为|个|一个|一下|下|出来)?\s*(?:gif|动图)\s*(?:吗|么|呢|？|\?)?$/i;

export function detectGifIntent(text) {
  const raw = String(text ?? '');
  if (!raw || !/gif|动图/i.test(raw)) return false;
  const cleaned = videoCommandText(raw).replace(GIF_NEGATED_RE, ' ');
  const trimmed = cleaned.trim();
  if (GIF_QUESTION_RE.test(trimmed)) return false;
  if (GIF_MODAL_QUESTION_RE.test(trimmed)) return false;
  if (GIF_MODAL_PREFIX_RE.test(trimmed) && /[?？]|吗|么|呢/.test(trimmed)) return false;
  if (/(?:能不能|能否|可不可以|能|可以|是否能|是否|行不行)/.test(trimmed) && /(?:吗|么|呢|[?？])\s*$/.test(trimmed)) return false;
  return GIF_INTENT_RES.some((re) => re.test(cleaned));
}

function clampInt(value, fallback, min, max) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function clampNumber(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function evenInt(value, fallback, min, max) {
  const n = clampInt(value, fallback, min, max);
  return n % 2 === 0 ? n : n - 1;
}

/** 参数归一：fps/width/seconds/startSec 越界只夹紧，不让整次转码炸掉。 */
export function normalizeGifOptions(opts = {}) {
  const width = evenInt(opts.width, GIF_DEFAULTS.width, 64, 2048);
  const fps = clampInt(opts.fps, GIF_DEFAULTS.fps, 1, 30);
  const maxSeconds = clampInt(opts.maxSeconds, GIF_DEFAULTS.maxSeconds, 1, 30);
  const startSec = clampNumber(opts.startSec, 0, 0, 3600);
  const maxBytes = Math.max(65536, Math.round(Number(opts.maxBytes) || GIF_DEFAULTS.maxBytes));
  const timeoutMs = clampInt(opts.timeoutMs, GIF_DEFAULTS.timeoutMs, 5000, 600000);
  const totalTimeoutMs = clampInt(opts.totalTimeoutMs, GIF_DEFAULTS.totalTimeoutMs, 10000, 1800000);
  return { width, fps, maxSeconds, startSec, maxBytes, timeoutMs, totalTimeoutMs };
}

/** 请求值打头、只收「不超过请求」的默认档，严格降序。 */
function descending(top, ladder) {
  const head = Math.round(Number(top));
  const out = [];
  if (Number.isFinite(head) && head > 0) out.push(head);
  for (const value of ladder) {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n) || n <= 0) continue;
    if (Number.isFinite(head) && head > 0 && n >= head) continue;
    if (!out.includes(n)) out.push(n);
  }
  const sorted = out.sort((a, b) => b - a);
  // 请求值可能高于默认阶梯。保留请求首档和全局最小档，最多再留两个
  // 中间档，保证秒数、帧率、宽度三条降档链合计不超过 12 档。
  return sorted.length <= 4 ? sorted : [sorted[0], ...sorted.slice(-3)];
}

/**
 * 降档计划：返回要依次尝试的 { width, fps, seconds } 列表。
 *
 * 约束（复核项逐条落实）：
 *   ① 第一档 === 请求上限；
 *   ② 之后每档三维都不超过请求；
 *   ③ 最后一档 === 全局最小档（width/fps/秒数各自可达最小），保证「最小档仍超过」不是空话；
 *   ④ 档数有限（≤ 12），不会因为次数上限把 4s/3s 截掉；
 *   ⑤ 顺序单调：先降秒数（体积最敏感），再降 fps，最后降宽度。
 */
export function gifLadderPlan(opts = {}) {
  const plan = normalizeGifOptions(opts);
  const secs = descending(plan.maxSeconds, SECONDS_LADDER);
  const fpss = descending(plan.fps, FPS_LADDER);
  const widths = descending(plan.width, WIDTH_LADDER);
  const steps = [];
  const push = (width, fps, seconds) => {
    if (steps.some((s) => s.width === width && s.fps === fps && s.seconds === seconds)) return;
    steps.push({ width, fps, seconds });
  };
  for (const seconds of secs) push(widths[0], fpss[0], seconds);
  const floorSeconds = secs[secs.length - 1];
  for (let j = 1; j < fpss.length; j++) push(widths[0], fpss[j], floorSeconds);
  const floorFps = fpss[fpss.length - 1];
  for (let i = 1; i < widths.length; i++) push(widths[i], floorFps, floorSeconds);
  return steps;
}

async function runFfmpeg(ffmpeg, args, timeoutMs) {
  // 进程与超时统一走 ffmpeg-run.js；这里保留本模块 { ok, code, stderr, error, spawnFailed } 契约。
  const result = await runFfmpegProcess(ffmpeg, args, {
    timeoutMs,
    killSignal: 'SIGKILL',
    stderrLimit: 200000,
  });
  if (result.timedOut) {
    return { ok: false, stderr: result.stderr, error: 'ffmpeg 超时（' + Math.round(timeoutMs / 1000) + 's）' };
  }
  if (result.spawnThrew) {
    return { ok: false, stderr: '', spawnFailed: true, error: 'ffmpeg 启动失败：' + (result.error?.message ?? result.error) };
  }
  if (result.error) {
    return {
      ok: false, stderr: result.stderr,
      spawnFailed: /ENOENT|EACCES|EPERM/i.test(String(result.code || '')),
      error: String(result.error?.message ?? result.error)
    };
  }
  return {
    ok: result.status === 0,
    code: result.status,
    stderr: result.stderr,
    error: result.status === 0 ? '' : 'ffmpeg 退出码 ' + result.status
  };
}

/** 从 ffmpeg stderr 里取 Duration: HH:MM:SS.xx。 */
function probeDuration(ffmpeg, inFile) {
  return new Promise((resolve) => {
    let child;
    try { child = spawn(ffmpeg, ['-hide_banner', '-i', inFile], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] }); }
    catch { resolve(0); return; }
    let buf = '';
    const timeout = setTimeout(() => { try { child.kill(); } catch {} resolve(0); }, 5000);
    child.stderr.on('data', (c) => { buf += c; if (buf.length > 100000) buf = buf.slice(-100000); });
    child.on('close', () => {
      clearTimeout(timeout);
      const m = /Duration:\s*(\d+):(\d{2}):(\d{2})(?:\.(\d+))?/.exec(buf);
      if (!m) { resolve(0); return; }
      resolve(Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number('0.' + (m[4] || '0')));
    });
    child.on('error', () => { clearTimeout(timeout); resolve(0); });
  });
}

// 输入本身坏掉/不可解的 stderr 特征：这类错误再降档也没用，直接返回 stage=input。
const INPUT_ERROR_RE = /(?:Invalid data found when processing input|moov atom not found|does not contain any stream|No such file or directory|Error opening input|Permission denied|Unknown input format|Unsupported codec|Invalid argument|No such filter|Output file does not contain any stream)/i;

/** 判定一次失败是不是「输入/环境」问题（不可降档）。 */
export function classifyGifFailure(result) {
  if (!result) return '';
  if (result.spawnFailed) return 'ffmpeg';
  if (INPUT_ERROR_RE.test(String(result.stderr || '') + ' ' + String(result.error || ''))) return 'input';
  return '';
}

/** GIF 头校验：44 字节的合法小 GIF 也是有效产物，不按体积判空。 */
function isGifFile(file) {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(6);
      const read = fs.readSync(fd, buf, 0, 6, 0);
      return read === 6 && GIF_SIGNATURES.includes(buf.toString('ascii', 0, 6));
    } finally { fs.closeSync(fd); }
  } catch { return false; }
}

/**
 * 视频转 GIF。按 gifLadderPlan 逐档降，直到体积落进 maxBytes。
 * @param {string} inputFile 本地视频路径
 * @param {object} [opts] width / fps / maxSeconds / maxBytes / startSec / dir / ffmpegPath / timeoutMs / totalTimeoutMs
 *   run / probe 只给测试用（离线注入假 ffmpeg 结果，不 spawn 真实进程）
 * @returns {Promise<object>} { ok, stage, file, bytes, width, fps, seconds, attempts, error }
 */
export async function videoToGif(inputFile, opts = {}) {
  const inFile = String(inputFile || '').trim();
  if (!inFile) return { ok: false, stage: 'input', error: '缺少视频路径', attempts: 0 };
  if (!fs.existsSync(inFile)) return { ok: false, stage: 'input', error: '视频不存在：' + inFile, attempts: 0 };
  let st = null;
  try { st = fs.statSync(inFile); } catch {}
  if (!st || !st.isFile() || st.size < 512) {
    return { ok: false, stage: 'input', error: '视频文件是空的或不是普通文件：' + inFile, attempts: 0 };
  }
  const plan = normalizeGifOptions(opts);
  const steps = gifLadderPlan(plan);
  const ffmpeg = resolveFfmpeg({ ffmpegPath: opts.ffmpegPath ?? null });
  // resolveFfmpeg 只返回确实存在的候选路径，否则交回裸命令名让 spawn 按 PATH 试；
  // 这里先判一次，能立刻把「没有 ffmpeg」和「转出来太大」分开。
  const absolute = path.isAbsolute(ffmpeg);
  if (!absolute && !/^ffmpeg(?:\.exe)?$/i.test(ffmpeg)) {
    return { ok: false, stage: 'ffmpeg', error: '找不到可用的 ffmpeg（' + ffmpeg + '）', attempts: 0 };
  }
  if (absolute && !fs.existsSync(ffmpeg)) {
    return { ok: false, stage: 'ffmpeg', error: 'ffmpeg 不存在：' + ffmpeg, attempts: 0 };
  }
  const run = typeof opts.run === 'function' ? opts.run : runFfmpeg;
  const probe = typeof opts.probe === 'function' ? opts.probe : probeDuration;
  const outDir = String(opts.dir || path.join(STATE_DIR, 'gif-cache'));
  try { fs.mkdirSync(outDir, { recursive: true }); } catch {}
  const duration = await probe(ffmpeg, inFile);
  if (duration > 0 && plan.startSec >= duration) {
    return { ok: false, stage: 'range', error: gifFailureText('range'), attempts: 0, duration };
  }
  const base = path.basename(inFile).replace(/\.[^.]+$/, '').replace(/[^0-9A-Za-z_-]+/g, '_').slice(0, 40) || 'video';
  // 同一 basename、同一毫秒的并发转换（两个会话同时要同一条视频）也必须各写各的：
  // 时间戳 + 随机后缀，绝不共用输出路径。
  const unique = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  const outFile = path.join(outDir, base + '-' + unique + '.gif');

  const deadline = Date.now() + plan.totalTimeoutMs;
  let attempts = 0;
  let lastErr = '';
  let sawTooBig = false;
  let sawBadOutput = false;
  let sawTimeout = false;
  let lastFailureStage = '';
  let lastStep = steps[0];
  for (const step of steps) {
    if (Date.now() > deadline) {
      return {
        ok: false,
        stage: 'timeout',
        error: 'GIF 转换超过总时长预算（已试 ' + attempts + ' 档，没跑到最小档）',
        attempts
      };
    }
    attempts += 1;
    lastStep = step;
    const filter = 'fps=' + step.fps + ',scale=' + step.width + ':-2:flags=lanczos,split[a][b];'
      + '[a]palettegen=max_colors=128:stats_mode=diff[p];'
      + '[b][p]paletteuse=dither=bayer:bayer_scale=3:diff_mode=rectangle';
    // palettegen 要等输入结束才生成调色板，仅限制输出会让每一档都解码整段视频。
    const args = ['-hide_banner', '-y', '-ss', String(plan.startSec), '-t', String(step.seconds),
      '-i', inFile, '-t', String(step.seconds),
      '-filter_complex', filter, '-loop', '0', outFile];
    const remainingMs = Math.max(1, deadline - Date.now());
    const attemptTimeoutMs = Math.min(plan.timeoutMs, remainingMs);
    const r = await run(ffmpeg, args, attemptTimeoutMs);
    if (!r.ok) {
      const stage = classifyGifFailure(r);
      // 启动失败 / 输入坏：降档没有任何意义，立刻收工并保留真实原因（只进内部日志）。
      if (stage) {
        try { fs.unlinkSync(outFile); } catch {}
        return {
          ok: false,
          stage,
          error: (stage === 'ffmpeg'
            ? 'ffmpeg 启动失败（' + String(r.error || 'ENOENT').slice(0, 120) + '）'
            : '输入视频无法解码（' + String(r.error || '').slice(0, 120) + '）'),
          attempts
        };
      }
      if (/超时/i.test(String(r.error || '')) || /timeout/i.test(String(r.stderr || ''))) {
        sawTimeout = true;
        lastFailureStage = 'timeout';
      }
      lastErr = r.error || 'ffmpeg 失败';
      try { fs.unlinkSync(outFile); } catch {}
      continue;
    }
    let bytes = 0;
    try { bytes = fs.statSync(outFile).size; } catch {}
    // 体积小不代表无效：44 字节的合法 GIF 也算成功，只按 GIF 签名 + 非空判断。
    if (!bytes || !isGifFile(outFile)) {
      sawBadOutput = true;
      lastFailureStage = 'bad-output';
      lastErr = '产物不是有效 GIF';
      try { fs.unlinkSync(outFile); } catch {}
      continue;
    }
    if (bytes <= plan.maxBytes) {
      const actualSeconds = await probeDuration(ffmpeg, outFile);
      const estimate = duration > plan.startSec ? Math.min(step.seconds, duration - plan.startSec) : step.seconds;
      return { ok: true, stage: 'ok', file: outFile, bytes, width: step.width, fps: step.fps,
        seconds: actualSeconds || estimate, attempts, duration };
    }
    sawTooBig = true;
    lastFailureStage = 'too-large';
    lastErr = '档位 ' + step.width + 'px/' + step.fps + 'fps/' + step.seconds + 's 仍有 ' + (bytes / 1048576).toFixed(1) + 'MB';
    try { fs.unlinkSync(outFile); } catch {}
  }
  if (lastFailureStage === 'timeout' || sawTimeout) {
    return { ok: false, stage: 'timeout', error: 'GIF 转换超过总时长预算或档位超时', attempts };
  }
  if (lastFailureStage === 'bad-output' || (sawBadOutput && !sawTooBig)) {
    return { ok: false, stage: 'bad-output', error: 'GIF 转码产物无效：' + lastErr, attempts };
  }
  if (sawTooBig) {
    // 只有真的跑完了计划里的最后一档（最小档）才会走到这里。
    return {
      ok: false,
      stage: 'too-large',
      error: '最小档 ' + lastStep.width + 'px/' + lastStep.fps + 'fps/' + lastStep.seconds + 's 仍超过 '
        + (plan.maxBytes / 1048576).toFixed(0) + 'MB（' + lastErr + '）',
      attempts
    };
  }
  return { ok: false, stage: 'input', error: 'GIF 转码没有产出可用文件：' + (lastErr || '未知原因'), attempts };
}
