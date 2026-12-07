// 大肥鱼表情包（dsh-nekowhale-stickers）→ QQ 桥接的发送侧集成。
//
// 背景：表情包插件作者提供了四种通用接口（cordis 服务 / [sticker:名字] 回复标记 /
// MCP server / 数据与 CLI）。qq-bridge 是个独立 Node 进程，不是 cordis 插件，
// 拿不到 ctx.stickers 服务，所以这里走「回复标记 + 本地目录副本」这条路：
//
//   DSH 侧（同一个 agent）：sticker_search 挑一张 → 回复正文里写 [sticker:名字]
//   → 桥接发送前把标记剥出来 → 查本地目录副本 → 懒下载 GIF → 单独发一张表情。
//
// 目录副本优先用本机插件安装目录里的 meta/nekowhale.json（离线可用），
// 没有才退回 DSH 数据目录缓存，最后才走线上 https://kiriyuki.com/meme/kit/nekowhale.json。
// GIF 统一懒下载进 state/nekowhale/packs/<套组>/<文件>，用 meta 里的 sha1 前缀校验。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { safeFetchRawBuffer } from './safe-fetch.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const BRIDGE_ROOT = path.resolve(HERE, '..');
export const STICKER_STORE = path.join(BRIDGE_ROOT, 'state', 'nekowhale');
const META_COPY = path.join(STICKER_STORE, 'meta.json');
// 原子写：meta.json 是表情库索引，写一半被杀会留下半截 JSON，读侧 readJson 回落空表，
// 表现成「表情库突然全丢」。tmp + rename 保证要么旧内容要么新内容。
function writeJsonAtomic(file, obj) {
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now();
  fs.writeFileSync(tmp, JSON.stringify(obj), 'utf8');
  fs.renameSync(tmp, file);
}
const PACK_DIR = path.join(STICKER_STORE, 'packs');
const SITE = 'https://kiriyuki.com';
const REMOTE_META = `${SITE}/meme/kit/nekowhale.json`;
const META_TTL_MS = 6 * 3600 * 1000;
const UA = 'qq-bridge (+nekowhale-stickers)';

/** 纯文本回复里的表情标记：`[sticker:名字]` 或 `[sticker:情绪]`。 */
export const STICKER_MARKER = /\[sticker:([^\]\n]{1,80})\]/gu;

const DSH_HOME = (() => {
  const env = String(process.env.DSH_HOME ?? '').trim();
  if (env) return env;
  const home = process.env.USERPROFILE || process.env.HOME || os.homedir();
  return path.join(home, '.dsh');
})();

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/** 本机插件安装目录里随包发布的目录副本（离线、最快）。 */
function localMetaCandidates() {
  const out = [];
  const envMeta = String(process.env.NEKOWHALE_STICKER_META ?? '').trim();
  if (envMeta) out.push(envMeta);
  const profilesDir = path.join(DSH_HOME, 'profiles');
  try {
    for (const name of fs.readdirSync(profilesDir)) {
      out.push(path.join(profilesDir, name, 'node_modules', 'dsh-nekowhale-stickers', 'meta', 'nekowhale.json'));
    }
  } catch { /* 没有 profiles 目录就算了 */ }
  const dataDir = path.join(DSH_HOME, 'nekowhale-stickers');
  const cacheDir = path.join(dataDir, 'cache', 'meme', 'kit');
  try {
    for (const name of fs.readdirSync(cacheDir)) {
      if (name.endsWith('.json')) out.push(path.join(cacheDir, name));
    }
  } catch { /* 没缓存过就算了 */ }
  out.push(META_COPY);
  return out;
}

function normalize(raw) {
  const stickers = Array.isArray(raw?.stickers) ? raw.stickers : [];
  const items = [];
  for (const s of stickers) {
    const id = String(s?.id ?? '').trim();
    if (!id || !id.includes('/')) continue;
    const [pack, stem] = id.split('/');
    if (!pack || !stem) continue;
    items.push({
      id,
      pack,
      stem,
      file: `${stem}.gif`,
      hash: String(s.hash ?? ''),
      emotion: String(s.emotion ?? ''),
      tags: Array.isArray(s.tags) ? s.tags.map(String) : [],
      use: String(s.use ?? ''),
      desc: String(s.desc ?? ''),
      meme: String(s.meme ?? ''),
      dir: String(s.dir ?? ''),
      en: String(s.en ?? ''),
      code: (/d+$/.test(stem) ? stem.replace(/\d+$/, '') : stem.split('_')[0]) || stem,
      name: (stem.split('_').slice(1).join('_') || stem),
    });
  }
  return {
    site: String(raw?.site ?? SITE).replace(/\/+$/, ''),
    gifBase: String(raw?.gif_base ?? '/media/gif'),
    version: String(raw?.version ?? ''),
    emotions: Array.isArray(raw?.emotions) ? raw.emotions.map(String) : [],
    packs: Array.isArray(raw?.packs) ? raw.packs : [],
    attribution: raw?.attribution ?? null,
    items,
    loadedAt: Date.now(),
    source: '',
  };
}

let kitCache = null;
let kitLoading = null;

async function fetchRemoteMeta() {
  const res = await fetch(REMOTE_META, { headers: { 'user-agent': UA } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  try {
    fs.mkdirSync(STICKER_STORE, { recursive: true });
    writeJsonAtomic(META_COPY, json);
  } catch { /* 写不进缓存不影响使用 */ }
  return json;
}

/** 加载目录副本（本地优先、懒刷新）。 */
export function loadStickerKit() {
  if (kitCache) return kitCache;
  if (kitLoading) return kitLoading;
  kitLoading = (async () => {
    for (const file of localMetaCandidates()) {
      const raw = readJson(file);
      if (!raw || !Array.isArray(raw.stickers)) continue;
      const kit = normalize(raw);
      kit.source = file;
      kitCache = kit;
      return kit;
    }
    // 本地一份都没有才联网；线上也失败就用上次落盘的副本（可能过期但能用）。
    try {
      const raw = await fetchRemoteMeta();
      const kit = normalize(raw);
      kit.source = REMOTE_META;
      kitCache = kit;
      return kit;
    } catch (error) {
      const cached = readJson(META_COPY);
      if (cached && Array.isArray(cached.stickers)) {
        const kit = normalize(cached);
        kit.source = META_COPY + '（过期副本：' + (error?.message ?? error) + '）';
        kitCache = kit;
        return kit;
      }
      throw error;
    }
  })().finally(() => { kitLoading = null; });
  return kitLoading;
}

/** 用户在插件里做的开关（state.json：mode=all|allowlist、enabled、disabled） */
function stickerSelection() {
  const file = path.join(DSH_HOME, 'nekowhale-stickers', 'state.json');
  const raw = readJson(file);
  if (!raw || typeof raw !== 'object') return null;
  return {
    mode: String(raw.mode ?? 'all'),
    enabled: new Set((raw.enabled ?? []).map(String)),
    disabled: new Set((raw.disabled ?? []).map(String)),
  };
}

function usable(kit, item, sel) {
  if (!sel) return true;
  if (sel.disabled.has(item.id)) return false;
  if (sel.mode === 'allowlist') return sel.enabled.has(item.id);
  return true;
}

function terms(query) {
  return String(query ?? '')
    .split(/[\s,，、/|]+/u)
    .map((t) => t.trim())
    .filter(Boolean);
}

function scoreItem(item, qs) {
  let score = 0;
  for (const t of qs) {
    if (item.emotion === t) score += 12;
    if (item.tags.includes(t)) score += 7;
    if (item.stem.includes(t) || item.name.includes(t)) score += 9;
    if (item.use.includes(t)) score += 3;
    if (item.desc.includes(t)) score += 2;
    if (item.meme.includes(t)) score += 2;
    if (item.en.toLowerCase().includes(t.toLowerCase())) score += 1;
  }
  return score;
}

/** 按情绪 / 场景检索；query 为空则随机池。 */
export async function searchStickers(query, { limit = 6, emotion = '' } = {}) {
  const kit = await loadStickerKit();
  const sel = stickerSelection();
  let pool = kit.items.filter((item) => usable(kit, item, sel));
  if (emotion) pool = pool.filter((item) => item.emotion === emotion);
  const qs = terms(query);
  if (qs.length === 0) return pool.slice(0, Math.max(1, Math.min(limit, 50))).map((item) => ({ item, score: 0 }));
  const hits = pool
    .map((item) => ({ item, score: scoreItem(item, qs) }))
    .filter((h) => h.score > 0)
    .sort((a, b) => b.score - a.score);
  return hits.slice(0, Math.max(1, Math.min(limit, 50)));
}

/** 把名字 / stem / 编号 / 情绪词解析成一条表情。 */
export async function resolveSticker(ref) {
  const kit = await loadStickerKit();
  const sel = stickerSelection();
  const raw = String(ref ?? '').trim();
  if (!raw) return undefined;
  const pool = kit.items.filter((item) => usable(kit, item, sel));
  const exact = pool.find((item) => item.id === raw)
    ?? pool.find((item) => item.stem === raw)
    ?? pool.find((item) => item.name === raw)
    ?? pool.find((item) => item.code === raw);
  if (exact) return exact;
  // 情绪词：随机取一张（和插件里的 pick() 行为一致）
  const byEmotion = pool.filter((item) => item.emotion === raw);
  if (byEmotion.length) return byEmotion[Math.floor(Math.random() * byEmotion.length)];
  const fuzzy = pool.filter((item) => item.name.includes(raw) || item.stem.includes(raw));
  if (fuzzy.length) return fuzzy[Math.floor(Math.random() * fuzzy.length)];
  return undefined;
}

function sha1Prefix(buf, len = 12) {
  return crypto.createHash('sha1').update(buf).digest('hex').slice(0, len);
}

/** 本地 GIF 路径；没有就按 meta 里的 hash 校验下载。 */
// 单张表情包体积上限（防 CDN 异常大文件把主进程 OOM）
const STICKER_MAX_BYTES = 12 * 1024 * 1024;

export async function ensureStickerFile(item) {
  const kit = await loadStickerKit();
  // 【2026-11-11 修·P2】pack 原来直接拼进路径，meta 里写 '../x' 就能写出一层目录。
  if (!/^[\w\-.\u4e00-\u9fa5]+$/.test(String(item.pack || ''))) throw new Error('表情包名不合法：' + item.pack);
  const dir = path.join(PACK_DIR, item.pack);
  const file = path.join(dir, item.file);
  try {
    const buf = fs.readFileSync(file);
    if (!item.hash || sha1Prefix(buf) === item.hash) return file;
  } catch { /* 还没下载 */ }
  const url = `${kit.site}${kit.gifBase}/${encodeURIComponent(item.pack)}/${encodeURIComponent(item.file)}${item.hash ? `?h=${item.hash}` : ''}`;
  // 【2026-11-11 修·P2】原来直接 fetch + arrayBuffer()：无超时、无体积上限、无内网拦截，
  // CDN 返回异常大文件就能把桥接 OOM（它是整个 QQ 面的单点）。改走全仓统一的 safe-fetch。
  // safeFetchRawBuffer 在 URL 校验失败（内网/协议/端口）时是 throw 而不是返回 ok:false，必须包住。
  let buf;
  try {
    const got = await safeFetchRawBuffer(url, STICKER_MAX_BYTES, { headers: { 'user-agent': UA } });
    if (!got || got.ok === false) throw new Error(got?.error || '未知原因');
    buf = got.buffer;
  } catch (error) {
    throw new Error(`下载 ${item.stem} 失败：${error?.message ?? error}`);
  }
  if (item.hash && sha1Prefix(buf) !== item.hash) throw new Error(`下载 ${item.stem} 失败：校验不通过`);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.part`;
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, file);
  return file;
}

/** 把正文里的 [sticker:xxx] 剥出来；返回干净正文 + 表情引用列表（最多 3 个）。 */
export function parseStickerMarkers(input) {
  const raw = String(input ?? '');
  const refs = [];
  let match;
  STICKER_MARKER.lastIndex = 0;
  while ((match = STICKER_MARKER.exec(raw)) !== null) {
    const ref = match[1].trim();
    if (ref) refs.push(ref);
  }
  STICKER_MARKER.lastIndex = 0;
  const text = raw.replace(STICKER_MARKER, '').replace(/[ \t]{2,}/g, ' ').trim();
  return { text, refs: refs.slice(0, 3), hadMarker: refs.length > 0 };
}

/** 一行简介（给日志/自检用）。 */
export function describeSticker(item) {
  return [item.id, item.emotion, item.tags.join('/'), item.use].filter(Boolean).join('｜');
}

// 提示词里给模型看的一句话说明。情绪词表来自 meta 的 emotions，写死一份保证同步可用
// （提示词拼装是同步的，不能等 loadStickerKit 的异步下载）。
const EMOTION_VOCAB = ['开心', '大笑', '喜欢', '害羞', '得意', '兴奋', '惊讶', '疑惑', '思考', '无语', '难过', '哭', '生气', '害怕', '疲惫', '赞同', '拒绝', '打招呼', '感谢', '道歉', '卖萌', '搞怪', '嘲讽', '安慰', '其他'];

/** 唤醒提示里附带的表情包说明（纯文本，单行到三行）。 */
export function stickerPromptHint() {
  return [
    '【表情包】正文里写 [sticker:名字] 或 [sticker:情绪] 会自动配一张大肥鱼小鲸鱼 GIF 表情（一条消息最多 1 张，放句尾，标记不会出现在气泡里）。',
    '可用情绪：' + EMOTION_VOCAB.join('/') + '；也可以直接写具体动作名，如 [sticker:摸鱼]、[sticker:猫猫搓手]、[sticker:吃零食]、[sticker:玩手机]。',
    '想用就用：语境对得上就随手来一张，接梗、吐槽、撒娇、无语、被戳中、道晚安都行；记不清名字就只写情绪（随机抽一张）。不必凑频率，也不用等别人先发。'
  ].join('\n');
}
