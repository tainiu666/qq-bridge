// 听懂别人发来的语音条。
//
// 背景：QQ 语音段（record）在桥接里以前只会被拍平成一行「[语音]」，模型对里头
// 说什么一无所知 —— 群里有人发日语语音、发娇喘、发唱歌，全都等于聋了。
// 这条链路补上耳朵：record 段自带 url（multimedia.nt.qq.com.cn 直链，格式多为
// .amr / .silk 转出来的 amr），下载 → ffmpeg 转 16k 单声道 wav → SenseVoice
// 自动判语种转写 → 把文字塞回消息里给模型看。
//
// 设计要点：
// 1. 语音文件按「file 名 + 体积」缓存，同一条语音反复被引用时只转一次；
// 2. 转写文本按 messageId 缓存，避免同一句在「引用解析」里再算一遍；
// 3. 全程有超时兜底：转不出来就退回「[语音]」，绝不让一条语音卡住整条消息管道；
// 4. 只认 SnowLuma 给的 url，不去猜内网路径。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { transcribeFile, stopAsr, warmupAsr } from './asmr.js';

const FFMPEG = process.env.FFMPEG_PATH || 'E:/ffmpeg/ffmpeg.exe';
// QQ 语音条本体是 SILK v3（文件名叫 xxx.amr，但内容是 #!SILK_V3），
// ffmpeg 根本不认这格式 —— 必须先用 silk_v3_decoder 解成裸 pcm 再转 wav。
const SILK_DEC = process.env.SILK_DECODER_PATH || 'E:/qq-bridge/tools/silk_v3_decoder.exe';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36';

/** messageId → { text, lang, emotion, at } */
const TEXT_CACHE = new Map();
/** 语音文件指纹 → 转换后的 wav 绝对路径 */
const FILE_CACHE = new Map();
const MAX_CACHE = 400;

export function clearVoiceListenCache() {
  TEXT_CACHE.clear();
  FILE_CACHE.clear();
}

export function voiceListenCacheSize() {
  return { texts: TEXT_CACHE.size, files: FILE_CACHE.size };
}

function dirOf(root) {
  const d = path.join(root, 'state', 'asr', 'inbox');
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function runFfmpeg(args, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    execFile(FFMPEG, args, { timeout: timeoutMs, windowsHide: true }, (err, _stdout, stderr) => {
      if (err) reject(new Error(`ffmpeg 失败：${String(stderr || err.message).slice(0, 200)}`));
      else resolve(String(stderr || ''));
    });
  });
}

export function isSilk(file) {
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(10);
    fs.readSync(fd, buf, 0, 10, 0);
    fs.closeSync(fd);
    return buf.includes('SILK_V3');
  } catch {
    return false;
  }
}

/**
 * SILK v3 → 16k 单声道 wav。
 * silk_v3_decoder.exe 的输出固定是 24000Hz s16le 单声道裸流，而且会往 stdout
 * 狂刷 "Packets decoded: N" —— 必须 ignore stdio，否则几秒钟能刷几千行。
 */
function decodeSilk(src, wavPath) {
  return new Promise((resolve, reject) => {
    const pcm = src.replace(/\.[^.]+$/, '') + '.pcm';
    const dec = execFile(SILK_DEC, [src, pcm], { timeout: 60000, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'] }, (err) => {
      if (err) return reject(new Error(`silk 解码失败：${err.message}`));
      if (!fs.existsSync(pcm) || fs.statSync(pcm).size < 2000) return reject(new Error('silk 解码产出为空'));
      execFile(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 's16le', '-ar', '24000', '-ac', '1', '-i', pcm, '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wavPath], { timeout: 60000, windowsHide: true }, (e2, _o, se) => {
        try { fs.unlinkSync(pcm); } catch {}
        if (e2) return reject(new Error(`pcm→wav 失败：${String(se || e2.message).slice(0, 160)}`));
        resolve(wavPath);
      });
    });
  });
}

/** 任意音频（amr/silk/mp3/wav…）→ 16k 单声道 wav */
export async function toWav(src, wavPath) {
  if (isSilk(src)) return decodeSilk(src, wavPath);
  await runFfmpeg(['-hide_banner', '-loglevel', 'error', '-y', '-i', src, '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wavPath]);
  if (!fs.existsSync(wavPath) || fs.statSync(wavPath).size < 2000) throw new Error('转出来的 wav 太小');
  return wavPath;
}

/**
 * 把一个 record 段变成能喂给 ASR 的 16k wav。
 * data 就是 OneBot 段里的 data：{ file, url, path? }
 */
export async function materialize(root, data) {
  const file = String(data?.file || '');
  const url = String(data?.url || '');
  // 本地已经有可读路径就直接用（某些实现会直接给 path）
  const local = String(data?.path || '');
  if (local && fs.existsSync(local) && fs.statSync(local).size > 1000) {
    const st = fs.statSync(local);
    const key = `local:${local}:${st.size}`;
    if (FILE_CACHE.has(key)) return FILE_CACHE.get(key);
    const wav = path.join(dirOf(root), `${crypto.createHash('sha1').update(key).digest('hex').slice(0, 12)}.wav`);
    try { await toWav(local, wav); FILE_CACHE.set(key, wav); return wav; } catch { FILE_CACHE.set(key, local); return local; }
  }
  if (!url) throw new Error('语音段没有可下载地址');
  const ext = (path.extname(file || '') || '.amr').toLowerCase();
  const dir = dirOf(root);
  const src = path.join(dir, `${crypto.createHash('sha1').update(url).digest('hex').slice(0, 16)}${ext}`);
  if (!fs.existsSync(src) || fs.statSync(src).size < 500) {
    const res = await fetch(url, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error(`语音下载 HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 500) throw new Error(`语音文件太小（${buf.length} 字节）`);
    fs.writeFileSync(src, buf);
  }
  const st = fs.statSync(src);
  const key = `${src}:${st.size}`;
  if (FILE_CACHE.has(key)) return FILE_CACHE.get(key);
  // .amr/.silk/.slk 都是 ffmpeg 能吃或至少尝试过的；转不出来就直接用原文件碰运气
  const wav = path.join(dir, `${path.basename(src, path.extname(src))}.wav`);
  try {
    await toWav(src, wav);
  } catch (error) {
    if (process.env.QQB_VOICE_DEBUG) console.error('[voice-listen] 转码失败', src, error?.message || error);
    FILE_CACHE.set(key, src);
    return src;
  }
  FILE_CACHE.set(key, wav);
  return wav;
}

/**
 * 听一条语音。
 * @returns {Promise<{ok:boolean, text:string, lang:string, emotion:string, fromCache?:boolean, error?:string}>}
 */
export async function listenRecord(root, data, { lang = 'auto', timeoutMs = 25000, messageId = '' } = {}) {
  // 缓存键：优先 messageId；引用解析拿不到 id 时退化成 url 指纹，
  // 这样同一条语音被「引用原文」再解析一遍也能直接命中，不用重跑 ASR。
  const cacheKey = String(messageId || (data?.url ? 'u:' + crypto.createHash('sha1').update(String(data.url)).digest('hex').slice(0, 16) : ''));
  if (cacheKey && TEXT_CACHE.has(cacheKey)) return { ...TEXT_CACHE.get(cacheKey), fromCache: true };
  const work = (async () => {
    const wav = await materialize(root, data);
    const tr = await transcribeFile(root, wav, { lang });
    const out = {
      ok: true,
      text: String(tr?.text || '').trim(),
      lang: String(tr?.lang || ''),
      emotion: String(tr?.emotion || ''),
      segments: Array.isArray(tr?.segments) ? tr.segments.slice(0, 6) : []
    };
    if (cacheKey) {
      if (TEXT_CACHE.size > MAX_CACHE) TEXT_CACHE.clear();
      TEXT_CACHE.set(cacheKey, out);
    }
    return out;
  })();
  const guard = new Promise((resolve) => setTimeout(() => resolve({ ok: false, text: '', lang: '', emotion: '', error: '转写超时' }), timeoutMs));
  return Promise.race([work, guard]).catch((error) => ({ ok: false, text: '', lang: '', emotion: '', error: String(error?.message || error) }));
}

/**
 * 把转写结果拍成一行给模型看的文本。
 * 语种不是中文时把语种标出来，方便她判断「这条是日语」；
 * 有情绪/事件标签（SenseVoice 给的 Laughter/Breath/Speech）也带上。
 */
export function renderVoiceLine(res) {
  if (!res?.ok) return '[语音]';
  const text = String(res.text || '').trim();
  const tag = [];
  if (res.lang && res.lang !== 'zh') tag.push(res.lang);
  if (res.emotion && res.emotion !== 'EMO_UNKNOWN') tag.push(res.emotion.toLowerCase());
  const tail = tag.length ? `(${tag.join('/')})` : '';
  if (!text) return `[语音${tail}]`;
  return `[语音${tail}:${text}]`;
}

export { stopAsr, warmupAsr };
