// ASMR 语气学习：从 asmr.one 抓日语/中文音声片段 → 转写 + 音频画像 → 提炼成「语气档案」，
// 供语音合成换气口、换节奏、换句子长短。不下载整张专辑，只按需咬小段。
//
// 为什么不去调站内搜索接口：api.asmr.one 的 keyword / tags 参数目前被忽略（实测传什么都回同一批），
// 只有 order/sort 生效。所以策略反过来——按下载量/发售日把作品元数据拉成本地索引，
// 想搜什么就在本地筛（标题、声优、时长、标签、是否有日语版），一次建索引反复用。
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { safeFetchRawBuffer } from './safe-fetch.js';

export const ASMR_BASE = process.env.ASMR_BASE || 'https://api.asmr.one';
export const ASMR_WEB = 'https://asmr.one';
const FFMPEG = process.env.FFMPEG_PATH || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'ffmpeg', 'ffmpeg.exe');
const GSV_PY = process.env.VOICE_CLONE_PY || 'F:/tts/gsv/Scripts/python.exe';
// 常驻 ASR 的内存策略：默认 8 分钟没活就退场（以前 15 分钟，6GB 的 commit 太占）。
const ASR_IDLE_MS = Number(process.env.QQB_ASR_IDLE_MS || 480000);
// 预热点只在这个时间窗内「最近用过语音」时才拉，避免桥接一启动就白占 6GB。
const ASR_WARM_MS = Number(process.env.QQB_ASR_WARM_MS || 3 * 3600 * 1000);
const ASR_STAMP_REL = 'state/asr-last-use.json';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

const INDEX_REL = 'state/asmr/index.json';
const STYLES_REL = 'state/asmr/styles.json';
const CLIPS_REL = 'state/asmr/clips';
const CACHE_REL = 'state/asmr/cache';

function abs(root, rel) { return path.join(root, rel); }
function ensureDir(p) { try { fs.mkdirSync(p, { recursive: true }); } catch {} }
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJson(file, data) {
  ensureDir(path.dirname(file));
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 1), 'utf8');
  fs.renameSync(tmp, file);
}

async function getJson(url, { timeoutMs = 30000 } = {}) {
  const res = await fetch(url, {
    headers: { accept: 'application/json', 'user-agent': UA },
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url.slice(0, 120)}`);
  return await res.json();
}

function run(cmd, args, { timeoutMs = 180000, cwd } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    const timer = setTimeout(() => { try { p.kill(); } catch {} reject(new Error('超时')); }, timeoutMs);
    p.stdout?.on('data', (d) => { out += d.toString(); });
    p.stderr?.on('data', (d) => { err += d.toString(); });
    p.on('error', (e) => { clearTimeout(timer); reject(e); });
    p.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve({ out, err });
      else reject(new Error(`${path.basename(String(cmd))} 退出码 ${code}：${(err || out).slice(-400)}`));
    });
  });
}

// ── 作品索引：拉元数据 → 精简 → 落盘 ───────────────────────────────────────
/** 远端字段常常"有时候是数组、有时候是对象"，统一摊平再用。 */
function toArr(x) {
  if (Array.isArray(x)) return x;
  if (x && typeof x === 'object') return Object.values(x);
  return [];
}

function slim(w) {
  return {
    id: w.id,
    title: String(w.title || '').slice(0, 200),
    circle: w.circle?.name || w.name || '',
    release: w.release || '',
    duration: Number(w.duration) || 0,
    dl: Number(w.dl_count) || 0,
    rate: Number(w.rate_average_2dp) || 0,
    vas: toArr(w.vas).map((v) => (v && typeof v === 'object' ? v.name : v)).filter(Boolean).slice(0, 6),
    tags: toArr(w.tags).map((t) => (t && typeof t === 'object' ? t.name : t)).filter(Boolean).slice(0, 12),
    langs: toArr(w.language_editions).map((e) => (e && typeof e === 'object' ? e.lang : e)).filter(Boolean),
    workno: w.source_id || '',
    hasSubtitle: w.has_subtitle === true
  };
}

/**
 * 建/更新本地索引。纯拉元数据，不碰音频。
 * order: dl_count（热门优先）| release（新作优先）| price | rate
 */
export async function buildIndex(root, { pages = 20, pageSize = 100, order = 'dl_count', onLog } = {}) {
  const file = abs(root, INDEX_REL);
  const db = readJson(file, { version: 1, updatedAt: 0, works: {} });
  const before = Object.keys(db.works).length;
  let added = 0;
  for (let page = 1; page <= pages; page += 1) {
    try {
      const data = await getJson(`${ASMR_BASE}/api/works?page=${page}&pageSize=${pageSize}&order=${order}&sort=desc`, { timeoutMs: 45000 });
      const list = data?.works || [];
      for (const w of list) {
        const s = slim(w);
        if (!s.id) continue;
        if (!db.works[s.id]) added += 1;
        db.works[s.id] = { ...(db.works[s.id] || {}), ...s };
      }
      if (onLog) onLog(`[asmr] 索引第 ${page} 页：+${list.length} 条（累计 ${Object.keys(db.works).length}）`);
      if (!list.length) break;
    } catch (error) {
      if (onLog) onLog(`[asmr] 第 ${page} 页失败：${error?.message ?? error}`);
      break;
    }
  }
  db.version = 1;
  db.updatedAt = Date.now();
  writeJson(file, db);
  return { total: Object.keys(db.works).length, added, before, order, pages };
}

/** 本地搜索：关键词命中标题 / 声优 / 社团 / 标签，可按语言与时长过滤。 */
export function searchIndex(root, { q = '', tags = [], lang = '', minSeconds = 0, maxSeconds = 0, limit = 12 } = {}) {
  const db = readJson(abs(root, INDEX_REL), { works: {} });
  const all = Object.values(db.works || {});
  const words = String(q || '').toLowerCase().split(/[\s,，、]+/).filter(Boolean);
  const wantTags = (Array.isArray(tags) ? tags : []).map((t) => String(t).toLowerCase()).filter(Boolean);
  const out = [];
  for (const w of all) {
    const hay = (w.title + ' ' + w.vas.join(' ') + ' ' + w.circle + ' ' + w.tags.join(' ')).toLowerCase();
    if (words.length && !words.every((x) => hay.includes(x))) continue;
    if (wantTags.length && !wantTags.every((t) => w.tags.some((x) => String(x).toLowerCase().includes(t)))) continue;
    if (lang && !(w.langs || []).includes(lang)) continue;
    if (minSeconds && w.duration < minSeconds) continue;
    if (maxSeconds && w.duration > maxSeconds) continue;
    out.push(w);
  }
  out.sort((a, b) => b.dl - a.dl);
  return { ok: true, indexed: all.length, hits: out.length, works: out.slice(0, Math.max(1, Math.min(50, limit))) };
}

// ── 音轨：拍平成 audio 列表 ────────────────────────────────────────────────
export function flattenTracks(nodes, out = []) {
  if (Array.isArray(nodes)) {
    for (const n of nodes) flattenTracks(n, out);
    return out;
  }
  if (!nodes || typeof nodes !== 'object') return out;
  if (nodes.type === 'audio') {
    const title = String(nodes.title || '');
    const m = /\.(mp3|flac|wav|m4a|ogg|opus)$/i.exec(String(nodes.mediaDownloadUrl || nodes.mediaStreamUrl || ''));
    out.push({
      isAudio: true,
      title: title.slice(0, 160),
      duration: Number(nodes.duration) || 0,
      size: Number(nodes.size) || 0,
      // 扩展名：学语气优先挑 mp3（体积小、同样字节数能覆盖更长的时长）
      ext: (m ? m[1] : '').toLowerCase(),
      streamUrl: nodes.mediaStreamUrl || '',
      downloadUrl: nodes.mediaDownloadUrl || '',
      hash: nodes.hash || ''
    });
  }
  for (const c of nodes.children || []) flattenTracks(c, out);
  return out;
}

export async function getTracks(workId) {
  const data = await getJson(`${ASMR_BASE}/api/tracks/${encodeURIComponent(workId)}`, { timeoutMs: 45000 });
  const list = flattenTracks(data);
  return { ok: true, workId, count: list.length, tracks: list };
}

/** 作品详情（标题/声优/标签/时长），给索引里没有的新作品兜底。 */
export async function getWork(workId) {
  const w = await getJson(`${ASMR_BASE}/api/work/${encodeURIComponent(workId)}`, { timeoutMs: 30000 });
  return { ok: true, work: slim(w), raw: { description: String(w.description || '').slice(0, 1200) } };
}

// ── 抓音频：只咬开头一段字节，不整张下 ──────────────────────────────────────
/**
 * 下载音频的前 maxBytes 字节（Range 请求）。asmr.one 的直链支持 206。
 * 目的是「能切出若干分钟试听」，不是收藏。
 * 注意：音源有 mp3 / flac / wav 三种，扩展名按 URL 猜，猜不到给 .bin（ffmpeg 自己会探测格式）。
 */
export async function fetchAudioHead(root, { url, maxBytes = 10 * 1024 * 1024, tag = 'clip' } = {}) {
  if (!url) throw new Error('缺少音频直链');
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes > 40 * 1024 * 1024) {
    throw new Error('音频头部大小必须在 1 到 40 MiB 之间');
  }
  const parsed = new URL(String(url));
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('音频地址仅允许 HTTP(S)');
  const dir = abs(root, CACHE_REL);
  ensureDir(dir);
  const safeTag = String(tag).replace(/[^\w.-]/g, '_').slice(0, 60);
  let ext = '.bin';
  try {
    const p = new URL(url).pathname.toLowerCase();
    const m = /\.(mp3|flac|wav|m4a|ogg|opus|aac)$/.exec(p);
    if (m) ext = '.' + m[1];
  } catch {}
  // 学一次语气要落一个 12~40MB 的音频头部，状态目录不能无限长 —— 只留最近 8 个，
  // 学完就能删；多留几个是为了同一条音轨反复调参时不用重下。
  try {
    const olds = fs.readdirSync(dir)
      .map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    for (const o of olds.slice(8)) { try { fs.unlinkSync(path.join(dir, o.f)); } catch {} }
  } catch {}
  const out = path.join(dir, `${safeTag}-${Date.now().toString(36)}${ext}`);
  const fetched = await safeFetchRawBuffer(parsed.toString(), maxBytes, {
    timeoutMs: 120000,
    userAgent: UA,
    range: `bytes=0-${maxBytes - 1}`,
    maxRedirects: 5
  });
  if (![200, 206].includes(fetched.statusCode)) throw new Error(`音频下载 HTTP ${fetched.statusCode}`);
  const buf = fetched.buffer;
  if (buf.length < 20000) throw new Error(`音频太小（${buf.length} 字节），直链可能要登录`);
  fs.writeFileSync(out, buf);
  return {
    path: out,
    bytes: buf.length,
    partial: fetched.statusCode === 206,
    contentType: fetched.contentType,
    ext
  };
}

/** 从 mp3/flac 里切一段成 GPT-SoVITS 吃得下的 wav（32k 单声道）。 */
export async function cutWav(root, { src, start = 0, seconds = 6, name = 'cut' } = {}) {
  const dir = abs(root, CLIPS_REL);
  ensureDir(dir);
  const file = path.join(dir, `${String(name).replace(/[^\w.-]/g, '_').slice(0, 40)}-${Date.now().toString(36)}.wav`);
  await run(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-ss', String(Math.max(0, Number(start) || 0)), '-t', String(Math.max(0.5, Number(seconds) || 6)), '-i', src, '-ac', '1', '-ar', '32000', '-c:a', 'pcm_s16le', file], { timeoutMs: 120000 });
  const st = fs.statSync(file);
  if (st.size < 4000) { try { fs.unlinkSync(file); } catch {} throw new Error('切片太小，可能起点超出已下载范围'); }
  return { path: file, bytes: st.size };
}

/** 探一个（可能不完整的）音频文件真实可解码时长。 */
export async function probeDuration(file) {
  try {
    const { err } = await run(FFMPEG, ['-hide_banner', '-i', file, '-f', 'null', '-'], { timeoutMs: 60000 });
    return pickSeconds(err);
  } catch (e) {
    return pickSeconds(String(e?.message || ''));
  }
}
function pickSeconds(txt) {
  const m = [...String(txt || '').matchAll(/time=(\d+):(\d+):(\d+\.?\d*)/g)].pop();
  if (m) return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  const d = /Duration:\s*(\d+):(\d+):(\d+\.?\d*)/.exec(String(txt || ''));
  if (d) return Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]);
  return 0;
}

// ── 转写 & 画像：复用常驻 ASR 服务与画像脚本 ────────────────────────────────
const asrState = { proc: null, buf: '', waiters: [], ready: false, idle: null };

export function stopAsr() {
  if (asrState.idle) { clearTimeout(asrState.idle); asrState.idle = null; }
  const p = asrState.proc;
  asrState.proc = null;
  asrState.ready = false;
  asrState.waiters = [];
  if (p) { try { p.kill(); } catch {} }
}

function asrProcess(root, onLog) {
  const cur = asrState.proc;
  if (cur && cur.exitCode === null && !cur.killed) {
    // 【2026-11-11 修·P1】缓存命中要**续期** idle。idle 定时器原来只在 spawn 时设一次，
    // 命中缓存直接 return 不续期 → 一次超过 8 分钟的学习（asmr_learn 常见）会被自己的
    // stopAsr 中途杀掉，剩下的转写全部 reject。voice-clone.js:210-213 有正确写法可对照。
    if (asrState.idle) clearTimeout(asrState.idle);
    asrState.idle = setTimeout(() => stopAsr(), ASR_IDLE_MS);
    if (asrState.idle.unref) asrState.idle.unref();
    return cur;
  }
  const p = spawn(GSV_PY, [path.join(root, 'scripts', 'asr-multi-server.py'), 'cuda'], {
    cwd: root,
    windowsHide: true,
    env: { ...process.env, CUDA_VISIBLE_DEVICES: '0', PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', MODELSCOPE_CACHE: 'F:/tts/ms-cache' },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  p._buf = '';
  p.stdout?.setEncoding('utf8');
  p.stdout?.on('data', (chunk) => {
    p._buf += chunk;
    let i;
    while ((i = p._buf.indexOf('\n')) >= 0) {
      const line = p._buf.slice(0, i).trim();
      p._buf = p._buf.slice(i + 1);
      if (!line) continue;
      if (line.startsWith('READY')) { asrState.ready = true; touchAsrStamp(root); onLog?.('[asmr] 多语种转写服务就绪'); continue; }
      if (line.startsWith('CUDA_REQUIRED')) { onLog?.('[asmr] 转写服务起不来：' + line.slice(15, 150)); continue; }
      if (!line.startsWith('{')) continue;
      let msg = null;
      try { msg = JSON.parse(line); } catch { continue; }
      const w = asrState.waiters.shift();
      if (w) w.resolve(msg);
    }
  });
  p.stderr?.on('data', () => {});
  p.on('error', () => {});
  // 【2026-11-11 修·P0】stdin 也要挂 error：往已退出的进程 write 会 emit 'error'，
  // 没有监听就是未捕获异常，直接打死整个桥接进程（QQ 面单点）。
  p.stdin?.on('error', () => {});
  p.on('exit', () => {
    for (const w of asrState.waiters) w.reject(new Error('转写服务已退出'));
    asrState.waiters = [];
    if (asrState.proc === p) { asrState.proc = null; asrState.ready = false; }
  });
  asrState.proc = p;
  if (asrState.idle) clearTimeout(asrState.idle);
  asrState.idle = setTimeout(() => stopAsr(), ASR_IDLE_MS);
  if (asrState.idle.unref) asrState.idle.unref();
  return p;
}

function touchAsrStamp(root) {
  try { fs.writeFileSync(abs(root, ASR_STAMP_REL), JSON.stringify({ at: Date.now() }), 'utf8'); } catch {}
}

function asrUsedRecently(root) {
  try {
    const at = Number(JSON.parse(fs.readFileSync(abs(root, ASR_STAMP_REL), 'utf8')).at || 0);
    return at > 0 && Date.now() - at < ASR_WARM_MS;
  } catch { return false; }
}

/**
 * 预热点：免得第一条语音干等模型加载（约 8~10 秒）。
 * 但不是无脑预热 —— 6GB 的常驻内存得省着用：
 *   QQB_ASR_WARMUP=1  每次都预热（老行为）
 *   QQB_ASR_WARMUP=0  从不预热
 *   默认 auto：最近 3 小时（QQB_ASR_WARM_MS）用过语音才预热，否则留给第一次真用。
 */
export function warmupAsr(root) {
  const mode = String(process.env.QQB_ASR_WARMUP || 'auto');
  if (mode === '0') return false;
  if (mode !== '1' && !asrUsedRecently(root)) return false;
  try { asrProcess(root, () => {}); return true; } catch { return false; }
}

/** 转写一个音频文件（lang: auto/zh/ja/en/ko/yue）。 */
export async function transcribeFile(root, file, { lang = 'auto', onLog, timeoutMs = 240000 } = {}) {
  const p = asrProcess(root, onLog);
  const deadline = Date.now() + 120000;
  while (!asrState.ready && Date.now() < deadline) {
    if (p.exitCode !== null) throw new Error('转写服务没起来');
    await new Promise((r) => setTimeout(r, 250));
  }
  // 【2026-11-11 修·P0】超时必须把自己从队列里摘掉。
  // 原来超时只 clearTimeout，waiter 仍留在 asrState.waiters 里；而响应侧是 waiters.shift()
  // 无 id 关联 —— 于是一次超时之后，下一条语音的响应会被这个僵尸 waiter 取走，
  // 之后每条都错位一格：她读到的是**上一条**的转写，表现为「突然听不懂任何语音，重启才恢复」。
  const waiter = {};
  const req = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const idx = asrState.waiters.indexOf(waiter);
      if (idx >= 0) asrState.waiters.splice(idx, 1);
      reject(new Error('转写超时'));
    }, timeoutMs);
    waiter.resolve = (v) => { clearTimeout(timer); resolve(v); };
    waiter.reject = (e) => {
      clearTimeout(timer);
      const idx = asrState.waiters.indexOf(waiter);
      if (idx >= 0) asrState.waiters.splice(idx, 1);
      reject(e);
    };
    asrState.waiters.push(waiter);
  });
  try {
    p.stdin.write(JSON.stringify({ audio: file, lang }) + '\n');
  } catch (error) {
    const idx = asrState.waiters.indexOf(waiter);
    if (idx >= 0) asrState.waiters.splice(idx, 1);
    try { waiter.reject(new Error('转写请求写不进去：' + (error?.message ?? error))); } catch {}
  }
  return await req;
}

/** 音频画像（气声比例、F0、停顿节奏）。 */
export async function profileAudio(root, file, { timeoutMs = 120000 } = {}) {
  const { out } = await run(GSV_PY, [path.join(root, 'scripts', 'audio-profile.py'), file], { timeoutMs });
  const line = out.split('\n').map((x) => x.trim()).find((x) => x.startsWith('{'));
  if (!line) throw new Error('画像没有输出');
  return JSON.parse(line);
}

// ── 语气档案：把「一段声音」压成「一组能用的参数 + 一份用词偏好」 ──────────────
/** 从画像 + 转写推导合成参数。数字都在实测区间里，越界的往中点收。 */
export function deriveParams(profile = {}, transcript = {}) {
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const f0 = Number(profile.f0Mean) || 260;
  const swing = Number(profile.moaningSwing || profile.loudnessSwing || 0.2);
  const breath = Number(profile.breathRatio) || 0.2;
  const sil = Number(profile.silenceAvg) || 0.4;
  const speech = Number(profile.speechRatio) || 0.6;
  // 女声音高越高、气声越多 = 越软越飘 → 语速更低、温度更高、top_k 更小（收敛成"气声味"）
  let speed = 1.0 - (f0 - 240) / 1400 - breath * 0.12 - Math.max(0, swing - 0.2) * 0.15;
  let temp = 0.86 + breath * 0.35 + Math.max(0, swing - 0.15) * 0.5;
  let topK = Math.round(14 - breath * 6 + (1 - speech) * 6);
  // 停顿多的素材，句子要切得更碎（cut5 = 按标点切；cut1 = 按句切；cut0 = 整段）
  const split = sil > 0.7 ? 'cut5' : (sil > 0.4 ? 'cut1' : 'cut0');
  return {
    speed: Number(clamp(speed, 0.82, 1.16).toFixed(3)),
    temperature: Number(clamp(temp, 0.7, 1.05).toFixed(3)),
    topK: clamp(topK, 6, 24),
    rep: 1.2,
    split,
    notes: `F0 ${Math.round(f0)}Hz / 气声 ${(breath * 100).toFixed(0)}% / 停顿 ${sil.toFixed(2)}s`
  };
}

const FILLER_RE = /(ん+[っぁあ]?|はぁ+|ふぅ+|あぁ+|やぁ+ん|だめ|いや|ねぇ|ちょっと|すごい|きもち|ぁ…|ぅ…|っ…)/gu;
const END_RE = /[^。！？!?]{1,8}[。！？!?]?\s*$/u;

/** 从日语/中文转写里抽语气词与句尾习惯。 */
export function harvestLexicon(texts = []) {
  const fillers = new Map();
  const ends = new Map();
  for (const raw of texts) {
    const t = String(raw || '');
    if (!t) continue;
    for (const m of t.matchAll(FILLER_RE)) {
      const k = m[0].replace(/\s/g, '');
      fillers.set(k, (fillers.get(k) || 0) + 1);
    }
    for (const seg of t.split(/[。！？!?、，,]+/)) {
      const s = seg.trim();
      if (s.length < 2) continue;
      const tail = (s.match(END_RE) || [''])[0].slice(-3);
      if (tail.length >= 2) ends.set(tail, (ends.get(tail) || 0) + 1);
    }
  }
  const top = (map, n) => [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, c]) => ({ t: k, n: c }));
  return { fillers: top(fillers, 12), ends: top(ends, 8) };
}

function styleIdOf(work, trackTitle) {
  const base = String(trackTitle || work?.title || 'style').replace(/[\s\/\\:*?"<>|]+/g, '_').slice(0, 24);
  return `asmr-${work?.id || 'x'}-${base}`;
}

/**
 * 学一套语气：抓音轨 → 咬若干段 → 转写 → 画像 → 合成参数 → 存档案。
 * 只保存参数与用词，不保存长音频（片段文件保留，作试听/可选参考音）。
 */
export async function learnStyle(root, {
  workId,
  trackIndex = 0,
  clips = 3,
  clipSeconds = 8,
  lang = 'ja',
  index = null,
  skipIntro = 60,
  onLog
} = {}) {
  const log = onLog || (() => {});
  if (!workId) throw new Error('要给一个作品 id（先用 asmr_search 找）');
  const work = index && index.works && index.works[workId] ? index.works[workId] : (await getWork(workId)).work;
  const tracks = await getTracks(workId);
  const all = (tracks.tracks || []).filter((t) => t.downloadUrl || t.streamUrl);
  if (!all.length) throw new Error(`作品 ${workId} 没有可下载的音轨`);
  // mp3 优先：同样的 10MB，mp3 能覆盖十几分钟，flac 只有一分钟，学语气不需要无损
  const mp3s = all.filter((t) => /\.mp3(\?|$)/i.test(t.downloadUrl || t.streamUrl || ''));
  // 没有 mp3 时不能按原顺序挑：flac 作品常常单轨 400~660MB（约 340KB/s），
  // 按体积升序挑最小的几条，才能在同样头部预算里覆盖到更多秒数。
  const pool = mp3s.length >= 1 ? mp3s : [...all].sort((a, b) => (Number(a.size) || 0) - (Number(b.size) || 0));
  const pick = pool[Math.max(0, Math.min(pool.length - 1, Number(trackIndex) || 0))];
  log(`[asmr] 作品《${(work.title || '').slice(0, 40)}》音轨 ${pool.indexOf(pick) + 1}/${pool.length}（${mp3s.length ? 'mp3' : all === pool ? '全集' : 'flac'}）：${pick.title}（${pick.duration}s）`);
  // 头部预算按格式给：flac 约 340KB/s，12MB 只够 35 秒（全落在开场报幕），40MB 才跨进正片；
  // mp3 约 38KB/s，12MB 已覆盖 5 分钟以上，不必多取。
  const urlLooksFlac = String(pick.downloadUrl || pick.streamUrl || '').toLowerCase().includes('.flac');
  const headBudget = urlLooksFlac ? 40 * 1024 * 1024 : 12 * 1024 * 1024;
  const head = await fetchAudioHead(root, { url: pick.downloadUrl || pick.streamUrl, maxBytes: headBudget, tag: `${workId}-${trackIndex}` });
  log(`[asmr] 已取音频头部 ${(head.bytes / 1048576).toFixed(1)}MB（${head.ext}）`);
  // 用 ffmpeg 探真实可解码时长（部分文件也能读出，比按码率猜可靠）
  const probed = await probeDuration(head.path);
  const usable = Math.max(6, Math.min(Number(pick.duration) || 600, probed || Math.floor(head.bytes / 1024 / (head.ext === '.flac' ? 190 : 20))));
  log(`[asmr] 这段字节实际可解码 ${usable.toFixed(1)} 秒，在里头取 ${clipSeconds}s × ${clips} 段`);
  const samples = [];
  const texts = [];
  const profiles = [];
  const n = Math.max(1, Math.min(6, Number(clips) || 3));
  // 候选多切一倍：报幕/闲聊段和「真喘」段的画像差得远，全靠后面的打分挑。
  const cand = Math.min(12, n * 2);
  const room = Math.max(0, usable - clipSeconds - 2);
  // 跳过开头：ASMR 作品前 40~60 秒基本是「作品介绍+社团名+注意事项」，
  // 那段的 F0/语速是播报腔，学进去只会让她说话像客服。
  const skip = Math.min(Math.max(0, room - clipSeconds), Number(skipIntro) || 0);
  const base = room > skip + 8 ? skip : (room > 12 ? 12 : 0);
  const cands = [];
  for (let i = 0; i < cand; i += 1) {
    const start = Math.round(base + (room - base) * ((cand === 1 ? 0.5 : i / (cand - 1)) * 0.94 + 0.03));
    try {
      const cut = await cutWav(root, { src: head.path, start, seconds: clipSeconds, name: `${workId}-c${i}` });
      const tr = await transcribeFile(root, cut.path, { lang, onLog: log });
      const pr = await profileAudio(root, cut.path);
      if (!pr?.ok) continue;
      const text = String(tr?.text || '').trim();
      // 打分：气声比例是这份素材的灵魂；纯喘（没有成句文字）加分；播报腔（字多、气声低）减分
      const words = text.replace(/[。、，,.!?！？\s]/g, '').length;
      const score =
        (Number(pr.breathRatio) || 0) * 3
        + (words === 0 ? 0.35 : 0)
        + (Number(pr.speechRatio) > 0.45 ? 0.15 : 0)
        - Math.min(0.4, words / 80)
        - (Number(pr.silenceAvg) > 1.6 ? 0.2 : 0);
      cands.push({
        file: path.relative(abs(root, CLIPS_REL), cut.path).split(path.sep).join('/'),
        abs: cut.path,
        s: start,
        dur: clipSeconds,
        text: text.slice(0, 200),
        words,
        score: Number(score.toFixed(3)),
        emo: tr?.emotion || '',
        event: tr?.event || '',
        profile: pr
      });
      log(`[asmr] 候选 ${i + 1}/${cand} @${start}s 气声 ${(Number(pr.breathRatio) * 100).toFixed(0)}% 得分 ${score.toFixed(2)}${text ? ' · ' + text.slice(0, 28) : ' · （纯喘）'}`);
    } catch (error) {
      log(`[asmr] 候选 ${i + 1} 跳过：${error?.message ?? error}`);
    }
  }
  // 只留得分最高的 n 段，其余候选文件删掉，别把 state 撑爆
  cands.sort((a, b) => b.score - a.score);
  const keep = cands.slice(0, n);
  const keepSet = new Set(keep.map((x) => x.abs));
  for (const c of cands) { if (!keepSet.has(c.abs)) { try { fs.unlinkSync(c.abs); } catch {} } }
  for (const c of keep) {
    samples.push(c);
    if (c.text) texts.push(c.text);
    profiles.push(c.profile);
  }
  if (!samples.length) throw new Error('一段都没切出来（音轨可能太大或直链失效）');
  // 多段取中位数，避免某一段静音把参数拖偏
  const med = (arr) => {
    const s = arr.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
    return s.length ? s[Math.floor(s.length / 2)] : 0;
  };
  const agg = {
    f0Mean: med(profiles.map((p) => p.f0Mean)),
    breathRatio: med(profiles.map((p) => p.breathRatio)),
    silenceAvg: med(profiles.map((p) => p.silenceAvg)),
    speechRatio: med(profiles.map((p) => p.speechRatio)),
    loudnessSwing: med(profiles.map((p) => p.loudnessSwing)),
    centroidHz: med(profiles.map((p) => p.centroidHz))
  };
  const params = deriveParams(agg, {});
  const lexicon = harvestLexicon(texts);
  const id = styleIdOf(work, pick.title);
  const db = readJson(abs(root, STYLES_REL), { version: 1, styles: [] });
  const entry = {
    id,
    lang,
    label: `${work.title || ''}`.slice(0, 60),
    source: {
      workId: Number(workId),
      title: work.title || '',
      vas: work.vas || [],
      tags: work.tags || [],
      track: pick.title,
      url: `${ASMR_WEB}/works/${workId}`
    },
    params,
    profile: agg,
    lexicon,
    samples: samples.map(({ abs: _a, ...rest }) => rest),
    createdAt: Date.now()
  };
  db.version = 1;
  db.styles = (db.styles || []).filter((s) => s.id !== id).concat(entry);
  writeJson(abs(root, STYLES_REL), db);
  return { ok: true, style: entry, clips: samples.length, usableSeconds: Math.round(usable) };
}

export function listStyles(root, { lang = '', limit = 20 } = {}) {
  const db = readJson(abs(root, STYLES_REL), { styles: [] });
  let list = db.styles || [];
  if (lang) list = list.filter((s) => !s.lang || s.lang === lang);
  list = [...list].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return { ok: true, count: list.length, styles: list.slice(0, limit) };
}

// 语气档案按文件 mtime+size 做内存缓存：合成每句都会读一次 styles.json（41KB），
// 但只有 learnStyle / removeStyle 改文件，没必要每次重新 parse。
let styleCache = { key: '', db: null };

export function getStyle(root, id) {
  const file = abs(root, STYLES_REL);
  let key = file;
  try { const st = fs.statSync(file); key += ':' + st.mtimeMs + ':' + st.size; } catch {}
  if (!styleCache.db || styleCache.key !== key) {
    styleCache = { key, db: readJson(file, { styles: [] }) };
  }
  return (styleCache.db.styles || []).find((s) => s.id === id) || null;
}

export function removeStyle(root, id) {
  const db = readJson(abs(root, STYLES_REL), { styles: [] });
  const before = (db.styles || []).length;
  db.styles = (db.styles || []).filter((s) => s.id !== id);
  writeJson(abs(root, STYLES_REL), db);
  return { ok: true, removed: before - (db.styles || []).length };
}

/** 从**本地音频文件**学语气（自己下的 mp3/wav/m4a，不是 asmr.one 上的作品）。
 *
 *  跟 learnStyle 的区别只有「素材从哪来」：那边先用 Range 下 12~40MB 头部再切，
 *  这边文件已经在盘上，按真实时长均匀切。打分 / 聚合 / 存档是同一套，所以学出来的
 *  档案跟在线作品一模一样能用（qq_voice_switch 的 cloneStyle 直接引 id）。
 *
 *  skipIntro 默认 0：本地素材一般已经是剪好的正片，没有「欢迎光临本店」那种报幕腔。
 */
export async function learnStyleFromFile(root, {
  file,
  clips = 3,
  clipSeconds = 8,
  lang = 'auto',
  skipIntro = 0,
  label = '',
  onLog
} = {}) {
  const log = onLog || (() => {});
  if (!file) throw new Error('要给一个本地音频路径');
  const src = path.resolve(String(file));
  if (!fs.existsSync(src)) throw new Error('文件不存在：' + src);
  const usable = await probeDuration(src);
  if (!usable || usable < clipSeconds + 2) throw new Error('读不出时长或音频太短（' + usable + ' 秒）');
  const baseName = path.basename(src).replace(/.[^.]+$/, '');
  const n = Math.max(1, Math.min(6, Number(clips) || 3));
  const cand = Math.min(12, n * 2);
  const room = Math.max(0, usable - clipSeconds - 1);
  const skip = Math.min(room, Math.max(0, Number(skipIntro) || 0));
  log('[asmr] 本地素材《' + baseName.slice(0, 40) + '》' + usable.toFixed(1) + 's，切 ' + clipSeconds + 's × ' + n + ' 段（候选 ' + cand + '）');
  const cands = [];
  for (let i = 0; i < cand; i += 1) {
    const start = Math.round(skip + (room - skip) * ((cand === 1 ? 0.5 : i / (cand - 1)) * 0.94 + 0.03));
    try {
      const cut = await cutWav(root, { src, start, seconds: clipSeconds, name: 'local-c' + i });
      const tr = await transcribeFile(root, cut.path, { lang, onLog: log });
      const pr = await profileAudio(root, cut.path);
      if (!pr || !pr.ok) { try { fs.unlinkSync(cut.path); } catch {} continue; }
      const text = String(tr?.text || '').trim();
      // 打分口径与 learnStyle 完全一致：气声是灵魂，纯喘加分，播报腔（字多、气声低）减分
      const words = text.replace(/[。、，,.!?！？s]/g, '').length;
      const score =
        (Number(pr.breathRatio) || 0) * 3
        + (words === 0 ? 0.35 : 0)
        + (Number(pr.speechRatio) > 0.45 ? 0.15 : 0)
        - Math.min(0.4, words / 80)
        - (Number(pr.silenceAvg) > 1.6 ? 0.2 : 0);
      cands.push({
        file: path.relative(abs(root, CLIPS_REL), cut.path).split(path.sep).join('/'),
        abs: cut.path,
        s: start,
        dur: clipSeconds,
        text: text.slice(0, 200),
        words,
        score: Number(score.toFixed(3)),
        emo: tr?.emotion || '',
        event: tr?.event || '',
        profile: pr
      });
      log('[asmr] 候选 ' + (i + 1) + '/' + cand + ' @' + start + 's 气声 ' + (Number(pr.breathRatio) * 100).toFixed(0) + '% 得分 ' + score.toFixed(2) + (text ? ' · ' + text.slice(0, 26) : ' · （纯喘）'));
    } catch (error) {
      log('[asmr] 候选 ' + (i + 1) + ' 跳过：' + String(error?.message ?? error));
    }
  }
  cands.sort((a, b) => b.score - a.score);
  const keep = cands.slice(0, n);
  const kept = new Set(keep.map((x) => x.abs));
  for (const c of cands) { if (!kept.has(c.abs)) { try { fs.unlinkSync(c.abs); } catch {} } }
  if (!keep.length) throw new Error('一段都没切出来');
  const profiles = keep.map((c) => c.profile);
  const texts = keep.map((c) => c.text).filter(Boolean);
  const med = (arr) => {
    const a = arr.filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
    return a.length ? a[Math.floor(a.length / 2)] : 0;
  };
  const agg = {
    f0Mean: med(profiles.map((x) => x.f0Mean)),
    f0Std: med(profiles.map((x) => x.f0Std)),
    breathRatio: med(profiles.map((x) => x.breathRatio)),
    silenceAvg: med(profiles.map((x) => x.silenceAvg)),
    speechRatio: med(profiles.map((x) => x.speechRatio)),
    loudnessSwing: med(profiles.map((x) => x.loudnessSwing)),
    centroidHz: med(profiles.map((x) => x.centroidHz))
  };
  const params = deriveParams(agg, {});
  const lexicon = harvestLexicon(texts);
  const id = 'local-' + baseName.replace(/[^w一-龥.-]+/g, '_').slice(0, 44);
  const db = readJson(abs(root, STYLES_REL), { version: 1, styles: [] });
  const entry = {
    id,
    lang,
    label: String(label || baseName).slice(0, 60),
    source: { localFile: src, title: baseName, track: path.basename(src), kind: 'local' },
    params,
    profile: agg,
    lexicon,
    samples: keep.map(({ abs: _a, ...rest }) => rest),
    createdAt: Date.now()
  };
  db.version = 1;
  db.styles = (db.styles || []).filter((x) => x.id !== id).concat(entry);
  writeJson(abs(root, STYLES_REL), db);
  return { ok: true, style: entry, clips: keep.length, usableSeconds: Math.round(usable) };
}
