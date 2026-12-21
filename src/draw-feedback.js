// 本地配方效果记录 + 推荐 + 提示词构图预检。零第三方依赖，不联网，不碰 ComfyUI。
//
// 设计口径：
//   - recordFeedback 只存「派生信息」：配方名、风格、提示词哈希、主题标签（固定词表）、分数、
//     判定、显式反馈、耗时、seed。原提示词文本一律不落盘（不入库、不进日志）。
//   - 相同事件重复上报视为同一条（按 recipe/style/promptHash/score/verdict/liked/elapsedMs/seed
//     去重），重试不会把样本灌水。
//   - 写文件：短锁（O_EXCL 锁文件 + 过期回收）+ 同目录临时文件 rename 原子替换，多进程并发不丢记录。
//   - recommendRecipes 返回数组，按「效果（显式反馈/质量/耗时）+ 匹配（风格/主题）」排序；
//     小样本向先验收缩（经验贝叶斯式），同类配方按名称去重只留一项。
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../', import.meta.url));

/** 默认反馈文件：<仓>/state/draw-feedback.json，可用 QQB_DRAW_FEEDBACK_FILE 覆盖。 */
export function defaultFeedbackFile() {
  return process.env.QQB_DRAW_FEEDBACK_FILE || path.join(REPO, 'state', 'draw-feedback.json');
}

export const DEFAULT_FEEDBACK_FILE = defaultFeedbackFile();

const FEEDBACK_VERSION = 1;
const MAX_ENTRIES = 1000;
const LOCK_TIMEOUT_MS = 8000;
const LOCK_STALE_MS = 20000;
const VERDICTS = new Set(['PASS', 'WARN', 'NEED_EYES', 'FAIL', 'UNKNOWN']);
const VERDICT_QUALITY = { PASS: 1, WARN: 0.8, NEED_EYES: 0.55, FAIL: 0.1, UNKNOWN: 0.45 };
const VERDICT_ORDER = ['PASS', 'WARN', 'NEED_EYES', 'FAIL', 'UNKNOWN'];

// 主题词表：只存命中的规范标签，不存原句。中英混合，覆盖常见出图题材。
const THEME_RULES = [
  ['portrait', /立绘|肖像|半身像|角色卡|\bportrait\b|\bcharacter sheet\b/i],
  ['solo', /单人|独自|\bsolo\b|\b1girl\b|\b1boy\b/i],
  ['duo', /双人|两人|二人|情侣|搭档|\b2girls\b|\b2boys\b|\b2people\b|\b2 people\b|\bcouple\b|\bduo\b/i],
  ['group', /多人|群像|合照|团队|\bgroup\b|\bmultiple (?:girls|boys|people|others)\b/i],
  ['flower', /花|flower|bloom|blossom|bouquet/i],
  ['night', /夜|月光|星空|\bnight\b|\bmidnight\b|\bstarry\b|\bstarlit\b|\bmoonlit\b/i],
  ['sunset', /黄昏|夕阳|日落|晚霞|\bsunset\b|\bdusk\b|\btwilight\b|\bgolden hour\b/i],
  ['day', /白天|晴天|阳光|日光|\bdaytime\b|\bday\b|\bsunny\b|\bsunlight\b|\bdaylight\b/i],
  ['rain', /雨|\brain\b|\brainy\b/i],
  ['snow', /雪|冬|\bsnow\b|\bsnowy\b|\bwinter\b/i],
  ['sea', /海|沙滩|波浪|\bbeach\b|\bocean\b|\bsea\b|\bcoast\b|\bwave\b/i],
  ['forest', /森林|树林|\bforest\b|\bwoods\b/i],
  ['mountain', /山|\bmountain\b|\bhill\b/i],
  ['city', /城市|都市|街道|街景|\bcity\b|\bstreet\b|\burban\b/i],
  ['indoor', /室内|房间|屋里|卧室|\bindoor\b|\bindoors\b|\broom\b|\bbedroom\b/i],
  ['outdoor', /户外|室外|\boutdoor\b|\boutdoors\b|\boutside\b/i],
  ['food', /美食|食物|料理|蛋糕|咖啡|\bfood\b|\bdessert\b|\bcake\b|\bcoffee\b/i],
  ['animal', /猫|狗|动物|猫耳|\bcat\b|\bdog\b|\banimal\b/i],
  ['wedding', /婚纱|婚礼|\bwedding\b|\bbride\b/i],
  ['dress', /礼服|长裙|连衣裙|\bdress\b|\bgown\b/i],
  ['kimono', /和服|浴衣|\bkimono\b|\byukata\b/i],
  ['uniform', /校服|制服|\buniform\b/i],
  ['armor', /盔甲|铠甲|骑士|\barmor\b|\bknight\b/i],
  ['fantasy', /魔法|奇幻|精灵|\bfantasy\b|\bmagic\b|\belf\b/i],
  ['mecha', /机甲|机器人|高达|\bmecha\b|\brobot\b/i],
  ['cyberpunk', /赛博|霓虹|\bcyberpunk\b|\bneon\b/i],
  ['watercolor', /水彩|水墨|\bwatercolor\b|\bwatercolour\b|\bink wash\b/i],
  ['monochrome', /黑白|单色|\bmonochrome\b|\bgreyscale\b|\bgrayscale\b/i],
  ['action', /战斗|打斗|动作|奔跑|\bbattle\b|\baction\b|\brunning\b/i],
  ['music', /音乐|歌手|吉他|钢琴|\bmusic\b|\bsinger\b|\bguitar\b|\bpiano\b/i],
  ['school', /学校|教室|课堂|\bschool\b|\bclassroom\b/i],
  ['festival', /节日|祭典|烟花|\bfestival\b|\bfireworks\b/i],
];

const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms) {
  if (ms > 0) Atomics.wait(sleepBuf, 0, 0, ms);
}

function clamp(value, lo, hi) {
  return value < lo ? lo : value > hi ? hi : value;
}

function round4(value) {
  return Math.round(value * 10000) / 10000;
}

function resolveFile(file) {
  if (file == null) return defaultFeedbackFile();
  const text = String(file).trim();
  return text ? path.resolve(text) : defaultFeedbackFile();
}

function normalizeStyle(value) {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\s+/g, ' ').trim().toLowerCase();
  return text ? text.slice(0, 80) : null;
}

function recipeKey(name) {
  return name.replace(/\s+/g, ' ').trim().toLowerCase();
}

/** 从提示词提取固定词表的主题标签（最多 8 个），返回新数组；不保存原文。 */
export function extractThemes(prompt) {
  const text = typeof prompt === 'string' ? prompt : '';
  if (!text.trim()) return [];
  const out = [];
  for (const [tag, re] of THEME_RULES) {
    if (re.test(text)) out.push(tag);
    if (out.length >= 8) break;
  }
  return out;
}

function normalizeRecipe(value) {
  if (typeof value !== 'string') throw new TypeError('recipe 必须是非空字符串（配方名称）');
  const name = value.replace(/\s+/g, ' ').trim();
  if (!name) throw new TypeError('recipe 必须是非空字符串（配方名称）');
  if (name.length > 80) throw new RangeError('recipe 名称过长（最多 80 字符）');
  return name;
}

function buildEntry(input, recipe) {
  const prompt = typeof input.prompt === 'string' ? input.prompt : '';
  const normPrompt = prompt.replace(/\s+/g, ' ').trim().toLowerCase();
  const promptHash = normPrompt
    ? createHash('sha256').update(normPrompt, 'utf8').digest('hex').slice(0, 16)
    : null;
  const themes = extractThemes(prompt);

  let score = null;
  if (input.score != null && input.score !== '' && typeof input.score !== 'boolean') {
    const n = Number(input.score);
    if (Number.isFinite(n)) score = Math.round(clamp(n, 0, 100) * 10) / 10;
  }
  const rawVerdict = typeof input.verdict === 'string' ? input.verdict.trim().toUpperCase() : '';
  const verdict = VERDICTS.has(rawVerdict) ? rawVerdict : null;
  const liked = typeof input.liked === 'boolean' ? input.liked : null;

  let elapsedMs = null;
  if (input.elapsedMs != null && input.elapsedMs !== '' && typeof input.elapsedMs !== 'boolean') {
    const n = Number(input.elapsedMs);
    if (Number.isFinite(n) && n >= 0) elapsedMs = Math.round(n);
  }

  let seed = null;
  if (typeof input.seed === 'number' && Number.isFinite(input.seed)) seed = input.seed;
  else if (typeof input.seed === 'string' && input.seed.trim()) seed = input.seed.trim().slice(0, 64);

  return {
    ts: Date.now(),
    recipe,
    style: normalizeStyle(input.style),
    promptHash,
    themes,
    score,
    verdict,
    liked,
    elapsedMs,
    seed,
  };
}

function signature(entry) {
  return JSON.stringify([
    recipeKey(entry.recipe),
    entry.style ?? null,
    entry.promptHash ?? null,
    entry.score ?? null,
    entry.verdict ?? null,
    entry.liked ?? null,
    entry.elapsedMs ?? null,
    entry.seed ?? null,
  ]);
}

function acquireLock(lockPath) {
  const started = Date.now();
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  for (;;) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      } finally {
        fs.closeSync(fd);
      }
      return () => {
        try { fs.unlinkSync(lockPath); } catch { /* 已被回收就忽略 */ }
      };
    } catch (error) {
      if (!error || error.code !== 'EEXIST') throw error;
      let stale = false;
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) stale = true;
      } catch (e) {
        if (e && e.code === 'ENOENT') continue;
      }
      if (stale) {
        try { fs.unlinkSync(lockPath); } catch { /* 别人先回收了 */ }
        continue;
      }
      if (Date.now() - started > LOCK_TIMEOUT_MS) {
        const err = new Error('反馈文件正被其他进程写入，等待锁超时：' + lockPath);
        err.code = 'FEEDBACK_LOCK_TIMEOUT';
        throw err;
      }
      sleepSync(8 + Math.floor(Math.random() * 24));
    }
  }
}

function corruptError(file, detail) {
  const err = new Error('反馈数据文件损坏，已拒绝覆盖：' + file + (detail ? '（' + detail + '）' : ''));
  err.code = 'FEEDBACK_CORRUPT';
  return err;
}

function readStore(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return { version: FEEDBACK_VERSION, updatedAt: 0, entries: [] };
    throw error;
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (error) {
    throw corruptError(file, 'JSON 解析失败');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data) || !Array.isArray(data.entries)) {
    throw corruptError(file, '缺少 entries 数组');
  }
  const entries = data.entries.filter(entry =>
    entry && typeof entry === 'object' && typeof entry.recipe === 'string' && entry.recipe.trim());
  return {
    version: FEEDBACK_VERSION,
    updatedAt: Number.isFinite(data.updatedAt) ? data.updatedAt : 0,
    entries,
  };
}

function writeStore(file, store) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, '.' + path.basename(file) + '.' + process.pid + '.' + Date.now() + '.' + Math.random().toString(36).slice(2, 8) + '.tmp');
  fs.writeFileSync(tmp, JSON.stringify(store, null, 1) + '\n', 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch { /* 清理失败不掩盖原因 */ }
    throw error;
  }
}

/**
 * 记录一次配方效果。
 * @param {{recipe:string, style?:string|null, prompt?:string, score?:number|null, verdict?:string|null,
 *   liked?:boolean|null, elapsedMs?:number|null, seed?:number|string|null}} input
 * @param {string} [file] 可选反馈文件路径，默认 state/draw-feedback.json
 * @returns {{ok:true, entry:object, deduped:boolean, count:number, file:string}}
 */
export function recordFeedback(input, file) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('recordFeedback 需要对象参数');
  }
  const recipe = normalizeRecipe(input.recipe);
  const entry = buildEntry(input, recipe);
  const target = resolveFile(file);
  const release = acquireLock(target + '.lock');
  try {
    const store = readStore(target);
    const sig = signature(entry);
    const index = store.entries.findIndex(existing => signature(existing) === sig);
    let deduped = false;
    if (index >= 0) {
      store.entries[index] = entry;
      deduped = true;
    } else {
      store.entries.push(entry);
    }
    if (store.entries.length > MAX_ENTRIES) {
      store.entries = store.entries.slice(store.entries.length - MAX_ENTRIES);
    }
    store.version = FEEDBACK_VERSION;
    store.updatedAt = Date.now();
    writeStore(target, store);
    return { ok: true, entry: { ...entry, themes: [...entry.themes] }, deduped, count: store.entries.length, file: target };
  } finally {
    release();
  }
}

function entryQuality(entry) {
  const verdict = typeof entry.verdict === 'string' ? entry.verdict.trim().toUpperCase() : '';
  const v = VERDICT_QUALITY[verdict] ?? null;
  let s = null;
  if (entry.score != null && entry.score !== '' && typeof entry.score !== 'boolean') {
    const n = Number(entry.score);
    if (Number.isFinite(n)) s = clamp((n - 55) / 45, 0, 1);
  }
  let q;
  if (v != null && s != null) q = 0.65 * v + 0.35 * s;
  else if (v != null) q = v;
  else if (s != null) q = s;
  else q = 0.5;
  if (verdict === 'FAIL') q = Math.min(q, 0.15);
  if (verdict === 'NEED_EYES') q = Math.min(q, 0.6);
  return q;
}

function entryTimeScore(entry) {
  if (entry.elapsedMs == null || typeof entry.elapsedMs === 'boolean') return null;
  const ms = Number(entry.elapsedMs);
  if (!Number.isFinite(ms) || ms < 0) return null;
  if (ms <= 15000) return 1;
  if (ms >= 300000) return 0.25;
  return 1 - 0.75 * ((ms - 15000) / (300000 - 15000));
}

function formatElapsed(ms) {
  if (!Number.isFinite(ms)) return '-';
  if (ms < 1000) return Math.round(ms) + ' ms';
  if (ms < 60000) return (ms / 1000).toFixed(1) + ' 秒';
  return (ms / 60000).toFixed(1) + ' 分钟';
}

/**
 * 按当前风格/主题推荐配方。每个配方只出现一次。
 * @param {{style?:string, prompt?:string, limit?:number}} [options]
 * @param {string} [file]
 * @returns {Array<object>}
 */
export function recommendRecipes(options = {}, file) {
  const opts = options && typeof options === 'object' ? options : {};
  const target = resolveFile(file);
  let store;
  try {
    store = readStore(target);
  } catch {
    // 文件缺失或损坏：推荐降级为空数组，不抛错拖垮出图
    return [];
  }
  const entries = store.entries;
  if (!entries.length) return [];

  const queryStyle = normalizeStyle(opts.style);
  const queryThemes = extractThemes(typeof opts.prompt === 'string' ? opts.prompt : '');
  const limitRaw = Number(opts.limit);
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(50, Math.floor(limitRaw)) : 5;

  // 按配方名去重（忽略大小写与多余空白），保留最近一次显示名。
  const groups = new Map();
  for (const entry of entries) {
    const key = recipeKey(entry.recipe);
    let group = groups.get(key);
    if (!group) {
      group = { key, name: entry.recipe.trim(), list: [] };
      groups.set(key, group);
    }
    group.list.push(entry);
    if ((entry.ts ?? 0) >= (group.lastTs ?? 0)) {
      group.lastTs = entry.ts ?? 0;
      group.name = entry.recipe.trim();
    }
  }

  const rows = [];
  for (const group of groups.values()) {
    const list = group.list;
    const n = list.length;
    let qSum = 0;
    let tSum = 0;
    let tN = 0;
    let up = 0;
    let down = 0;
    let explicitN = 0;
    let styleN = 0;
    let styleHit = 0;
    let themeSimSum = 0;
    let themeHitEntries = 0;
    let elapsedSum = 0;
    let elapsedN = 0;
    let lastUsedAt = 0;
    const styleCounts = new Map();
    const themeCounts = new Map();
    const verdictCounts = new Map();

    for (const entry of list) {
      qSum += entryQuality(entry);
      const t = entryTimeScore(entry);
      if (t != null) { tSum += t; tN += 1; }
      if (entry.liked === true) { up += 1; explicitN += 1; }
      else if (entry.liked === false) { down += 1; explicitN += 1; }
      const style = typeof entry.style === 'string' ? entry.style : null;
      if (style) {
        styleCounts.set(style, (styleCounts.get(style) || 0) + 1);
        if (queryStyle) {
          styleN += 1;
          if (style === queryStyle) styleHit += 1;
        }
      }
      const themes = Array.isArray(entry.themes) ? entry.themes.filter(x => typeof x === 'string') : [];
      for (const th of themes) themeCounts.set(th, (themeCounts.get(th) || 0) + 1);
      if (queryThemes.length) {
        const set = new Set(themes);
        const overlap = queryThemes.filter(th => set.has(th));
        themeSimSum += overlap.length / queryThemes.length;
        if (overlap.length) themeHitEntries += 1;
      }
      const ems = Number(entry.elapsedMs);
      if (entry.elapsedMs != null && typeof entry.elapsedMs !== 'boolean' && Number.isFinite(ems) && ems >= 0) {
        elapsedSum += ems;
        elapsedN += 1;
      }
      if (Number.isFinite(entry.ts) && entry.ts > lastUsedAt) lastUsedAt = entry.ts;
      const verdict = typeof entry.verdict === 'string' ? entry.verdict.trim().toUpperCase() : '';
      if (VERDICTS.has(verdict)) verdictCounts.set(verdict, (verdictCounts.get(verdict) || 0) + 1);
    }

    const qualityAvg = qSum / n;
    // 全 FAIL 且没人点过赞的配方不进推荐。
    if (up === 0 && qualityAvg < 0.30) continue;

    // 小样本收缩：先验权重 K=3（质量）、K=3（耗时）、K=2（显式反馈）。
    const shrunkQuality = (0.5 * 3 + qSum) / (3 + n);
    const shrunkTime = (0.6 * 3 + tSum) / (3 + tN);
    const shrunkExplicit = explicitN ? (0.5 * 2 + up) / (2 + explicitN) : 0.5;
    const base = 0.40 * shrunkQuality + 0.15 * shrunkTime + 0.45 * shrunkExplicit;

    const styleScore = queryStyle ? (styleN ? (styleHit + 1) / (styleN + 2) : 0.5) : null;
    const themeScore = queryThemes.length ? (themeSimSum + 0.4) / (n + 2) : null;
    const matchParts = [];
    if (styleScore != null) matchParts.push([0.45, styleScore]);
    if (themeScore != null) matchParts.push([0.55, themeScore]);
    let match = 0.5;
    if (matchParts.length) {
      const weight = matchParts.reduce((sum, [w]) => sum + w, 0);
      match = matchParts.reduce((sum, [w, v]) => sum + w * v, 0) / weight;
    }
    const total = 0.60 * base + 0.40 * match;

    const topStyle = [...styleCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? null;
    let topVerdict = null;
    let topVerdictN = 0;
    for (const v of VERDICT_ORDER) {
      const c = verdictCounts.get(v) || 0;
      if (c > topVerdictN) { topVerdict = v; topVerdictN = c; }
    }
    const matchedThemes = queryThemes
      .filter(th => themeCounts.has(th))
      .sort((a, b) => themeCounts.get(b) - themeCounts.get(a));
    const avgElapsedMs = elapsedN ? Math.round(elapsedSum / elapsedN) : null;

    const reasons = [];
    reasons.push('综合分 ' + round4(total).toFixed(2) + '（效果 ' + round4(base).toFixed(2) + ' + 匹配 ' + round4(match).toFixed(2) + '）');
    if (explicitN) {
      reasons.push('显式反馈：' + (up ? '好评 ' + up + ' 次' : '') + (up && down ? '、' : '') + (down ? '差评 ' + down + ' 次' : ''));
    } else {
      reasons.push('无显式反馈，按中性计');
    }
    reasons.push('质量均值 ' + qualityAvg.toFixed(2) + (topVerdict ? '（' + topVerdict + ' 为主）' : ''));
    if (avgElapsedMs != null) reasons.push('平均耗时 ' + formatElapsed(avgElapsedMs));
    else reasons.push('无耗时记录，按中性计');
    if (styleScore != null) {
      if (styleN === 0) reasons.push('无风格记录，风格按中性计');
      else if (styleHit > 0) reasons.push('风格匹配 ' + queryStyle + '（' + styleHit + '/' + styleN + ' 条）');
      else reasons.push('风格不匹配：查询 ' + queryStyle + '，记录风格为 ' + (topStyle || '无') + '（' + styleN + ' 条有风格记录）');
    }
    if (themeScore != null) {
      if (matchedThemes.length) reasons.push('主题匹配 ' + matchedThemes.join('、') + '（' + themeHitEntries + '/' + n + ' 条命中）');
      else reasons.push('主题未命中：查询主题 ' + queryThemes.join('、') + '（' + n + ' 条记录均无重叠）');
    }
    reasons.push('样本 ' + n + ' 条' + (n < 3 ? '（小样本，已向先验收缩）' : ''));

    rows.push({
      recipe: group.name,
      score: round4(total),
      baseScore: round4(base),
      matchScore: round4(match),
      confidence: round4(n / (n + 3)),
      samples: n,
      quality: round4(qualityAvg),
      shrunkQuality: round4(shrunkQuality),
      explicit: { up, down },
      styleMatch: styleScore == null ? null : round4(styleScore),
      themeMatch: themeScore == null ? null : round4(themeScore),
      matchedThemes,
      topStyle,
      topVerdict,
      avgElapsedMs,
      lastUsedAt,
      reason: reasons.join('；'),
      reasons,
    });
  }

  rows.sort((a, b) =>
    b.score - a.score
    || (b.explicit.up - b.explicit.down) - (a.explicit.up - a.explicit.down)
    || b.samples - a.samples
    || b.lastUsedAt - a.lastUsedAt
    || a.recipe.localeCompare(b.recipe, 'zh'));

  return rows.slice(0, limit);
}

// ---------------------------------------------------------------------------
// planPrompt：提示词构图预检。只分析 + 可选地保守追加一条构图约束，绝不删改原词序。
// ---------------------------------------------------------------------------

const RE_CJK = /[\u3400-\u9fff]/;
const RE_FULL_BODY = /全身|浑身|\bfull[-_ ]?body\b|\bhead[-_ ]to[-_ ]toe\b/i;
const RE_CLOSE_FRAMING = /特写|近景|大头照|胸像|半身|\bclose[-_ ]?up\b|\bheadshot\b|\bbust\b/i;
const RE_SEPARATION = /\bleft\b|\bright\b|左侧|右侧|左边|右边|左方|右方|并排|一左一右|两侧|前景|背景|\bside[- ]by[- ]side\b|\bforeground\b|\bbackground\b|\bnext to each other\b|\bon the left\b|\bon the right\b/i;
const RE_BEHIND = /背影|背对(?:镜头|观众|画面)|背后视角|从背后|\bfrom behind\b|\bfrom back\b|\bback view\b|\bback[- ]facing\b/i;
const RE_LOOK_VIEWER = /看镜头|看向镜头|看着镜头|直视镜头|面向镜头|正脸|\blook(?:ing)? at (?:the )?viewer\b|\beye contact\b|\bfacing (?:the )?viewer\b|\bfront view\b/i;
const RE_ABOVE = /俯视|俯拍|鸟瞰|从上往下|\bfrom above\b|\bhigh angle\b|\bbird'?s[- ]eye\b/i;
const RE_BELOW = /仰视|仰拍|从下往上|\bfrom below\b|\blow angle\b|\bworm'?s[- ]eye\b/i;
const RE_DAY = /白天|晴天|阳光|日光|正午|清晨|上午|\bdaytime\b|\bday\b|\bsunny\b|\bsunlight\b|\bmorning\b/i;
const RE_NIGHT = /夜晚|夜景|夜色|深夜|夜|\bnight\b|\bmidnight\b|\bstarry\b|\bstarlit\b|\bmoonlit\b|\bevening\b/i;
const RE_INDOOR = /室内|房间|屋里|屋内|卧室|客厅|\bindoor\b|\bindoors\b|\broom\b|\bbedroom\b|\bclassroom\b|\bkitchen\b/i;
const RE_OUTDOOR = /户外|室外|野外|街道|街景|森林|树林|沙滩|海边|草原|山顶|\boutdoor\b|\boutdoors\b|\boutside\b|\bstreet\b|\bforest\b|\bbeach\b|\bmountain\b|\bfield\b/i;

const POSE_GROUPS = [
  ['standing', /站立|站着|站姿|\bstanding\b|\bstand\b/i],
  ['sitting', /坐着|坐姿|坐在|\bsitting\b|\bsit\b|\bseiza\b/i],
  ['lying', /躺着|躺下|卧姿|仰卧|侧卧|趴着|\blying\b|\blaying\b|\blying down\b/i],
  ['kneeling', /跪着|跪姿|单膝跪地|\bkneeling\b/i],
  ['walking', /行走|走着|走路|\bwalking\b|\bwalk\b/i],
  ['running', /奔跑|跑步|跑动|\brunning\b|\brun\b/i],
  ['jumping', /跳跃|跳起|腾空|\bjumping\b|\bjump\b/i],
];
const POSE_LABELS = {
  standing: '站立', sitting: '坐姿', lying: '躺卧', kneeling: '跪姿',
  walking: '行走', running: '奔跑', jumping: '跳跃',
};
const POSE_CONFLICTS = [
  ['standing', 'sitting'], ['standing', 'lying'], ['standing', 'kneeling'],
  ['sitting', 'lying'], ['kneeling', 'lying'],
  ['walking', 'sitting'], ['walking', 'lying'],
  ['running', 'sitting'], ['running', 'lying'], ['running', 'kneeling'],
  ['jumping', 'sitting'], ['jumping', 'lying'], ['jumping', 'kneeling'],
];

const ZH_DIGITS = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };

function zhNumber(text) {
  if (/^\d+$/.test(text)) return Number(text);
  if (text.length === 1) return ZH_DIGITS[text] || 0;
  if (text === '十一') return 11;
  if (text === '十二') return 12;
  if (text.startsWith('十')) return 10 + (ZH_DIGITS[text[1]] || 0);
  if (text.endsWith('十')) return (ZH_DIGITS[text[0]] || 0) * 10;
  return 0;
}

function zhPeople(n) {
  if (n === 2) return '两人';
  if (n === 3) return '三人';
  if (n === 4) return '四人';
  return String(n) + ' 人';
}

function inferPeople(text) {
  const hits = [];
  const tagRe = /\b(\d+)\s*(girls?|boys?|others?|people|persons?|characters?)\b/gi;
  let m;
  while ((m = tagRe.exec(text))) {
    const n = Number(m[1]);
    if (Number.isFinite(n) && n > 0) hits.push({ count: Math.min(n, 9), evidence: m[0].trim() });
  }
  const multiple = /\b(multiple (?:girls|boys|people|others|characters)|group shot|group)\b/i.exec(text);
  if (multiple) hits.push({ count: 3, evidence: multiple[0] });
  const enCounts = [['two', 2], ['three', 3], ['four', 4], ['five', 5], ['six', 6]];
  for (const [word, count] of enCounts) {
    const re = new RegExp('\\b' + word + '\\s+(?:girls?|boys?|people|persons?|characters?|women|men|friends|sisters|brothers)\\b', 'i');
    const hit = re.exec(text);
    if (hit) hits.push({ count, evidence: hit[0] });
  }
  const couple = /\b(couple|duo|twins|pair)\b/i.exec(text);
  if (couple) hits.push({ count: 2, evidence: couple[0] });
  const solo = /\b(solo|1girl|1boy)\b/i.exec(text);
  if (solo) hits.push({ count: 1, evidence: solo[0] });
  const zhNum = /([0-9一二两三四五六七八九十]+)\s*(?:个|名|位)?\s*人/.exec(text);
  if (zhNum && !/(?:空无|没有|无)$/.test(text.slice(0, zhNum.index))) {
    const n = zhNumber(zhNum[1]);
    if (n > 0) hits.push({ count: n, evidence: zhNum[0] });
  }
  const zhMap = [
    [3, /三人|三个人|三人组|三姐妹/],
    [2, /双人|两人|二人|两个人|一对|情侣|搭档/],
    [3, /多人|群像|合照|众人|团队|一群人/],
    [1, /单人|独自|一个人|(?<!空无)(?<!没有)(?<!无)一人/],
  ];
  for (const [count, re] of zhMap) {
    const hit = re.exec(text);
    if (hit) hits.push({ count, evidence: hit[0] });
  }
  const counts = [...new Set(hits.map(hit => hit.count))].sort((a, b) => a - b);
  return {
    counts,
    count: counts.length ? counts[counts.length - 1] : 0,
    evidence: [...new Set(hits.map(hit => hit.evidence))],
  };
}

/**
 * 提示词构图/人数预检。返回 {prompt, notes}，notes 为中文提示。
 * 默认（augment !== false）只在「多人且没有站位区分」时于末尾追加一句构图约束，
 * 原文词序完整保留；augment:false 时 prompt 原样返回。
 * @param {string} prompt
 * @param {{people?:number, style?:string, augment?:boolean}} [options]
 */
export function planPrompt(prompt, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const original = (typeof prompt === 'string' ? prompt : prompt == null ? '' : String(prompt)).trim();
  const notes = [];
  if (!original) {
    notes.push('提示词为空：至少写清主体、人数、动作和景别，再提交出图。');
    return { prompt: '', notes };
  }

  const zh = RE_CJK.test(original);
  const inferred = inferPeople(original);

  let people = null;
  if (opts.people != null && opts.people !== '' && typeof opts.people !== 'boolean') {
    const n = Number(opts.people);
    if (Number.isFinite(n) && n >= 0) people = Math.trunc(n);
    else notes.push('人数参数无效（people=' + String(opts.people) + '），已按提示词推断。');
  }
  const effectivePeople = people != null ? people : (inferred.count || 1);

  if (inferred.counts.length > 1) {
    notes.push('提示词内人数互相冲突（' + inferred.evidence.join(' / ') + '），模型可能随机取一个；只保留一种人数写法。');
  }
  if (people != null && inferred.counts.length && !inferred.counts.includes(people)) {
    notes.push('人数不一致：参数 people=' + people + '，提示词写的是 ' + inferred.evidence.join(' / ') + '（约 ' + inferred.count + ' 人）。以提示词为准会导致多人主体遗漏或人数不符，先统一。');
  }
  if (effectivePeople === 0) {
    if (inferred.count > 0) {
      notes.push('人数冲突：people=0（空景），但提示词含人物描述 ' + inferred.evidence.join(' / ') + '；删掉人物词或改人数。');
    } else {
      notes.push('人数设为 0（纯场景）：确认提示词里没有角色、少女、人物等主体词。');
    }
  }

  const fullBody = RE_FULL_BODY.test(original);
  const closeFraming = RE_CLOSE_FRAMING.test(original);
  const hasSeparation = RE_SEPARATION.test(original);

  if (effectivePeople >= 2) {
    if (inferred.count < 2) {
      notes.push('多人主体遗漏：要求 ' + effectivePeople + ' 人，但提示词没写明人数（如 ' + (zh ? '两人/双人' : '2girls/2boys/two people') + '），模型容易只画一个人；补上人数词。');
    }
    if (!hasSeparation) {
      notes.push('多人缺少站位区分（left/right、并排、前景/背景等）：人物容易融合、漏人或多画手脚；分别写左侧/右侧人物的外观与动作。');
    }
    if (closeFraming && !fullBody) {
      notes.push('多人 + 特写/半身景别：第二个人容易被裁出画面；改用中景/全身，或明确两人同框入镜。');
    }
  }
  if (effectivePeople === 1 && /\b(?:on|at|to) (?:the )?(?:left|right)\b|(?:站|坐|位于|画面)(?:在)?[左右][侧边]/i.test(original)) {
    notes.push('单人画面出现左右方位词：left/right 可能被模型当成第二个人的位置或构图指令；单人图建议直接写人物动作和景别。');
  }

  if (fullBody && closeFraming) {
    notes.push('景别冲突：同时写了全身与特写/半身，模型会随机取其一；选定主景别（例如全身入镜，再写面部清晰）。');
  }
  if (RE_BEHIND.test(original) && RE_LOOK_VIEWER.test(original)) {
    notes.push('视角冲突：同时要求背影/背对镜头和看镜头/正脸，二者互斥；改为侧身回眸（looking back）或删掉其中一个。');
  }
  if (RE_ABOVE.test(original) && RE_BELOW.test(original)) {
    notes.push('机位冲突：同时写了俯视和仰视，机位二选一；需要大场景纵深时改为平视或只保留一个角度。');
  }
  if (RE_DAY.test(original) && RE_NIGHT.test(original)) {
    notes.push('时间/光线冲突：同时出现白天/阳光和夜晚/夜景，光照会互相抵消；确定一个时段，夜景就删掉阳光、晴天等词。');
  }
  if (RE_INDOOR.test(original) && RE_OUTDOOR.test(original)) {
    notes.push('场景冲突：同时出现室内和户外/街道/森林等词，背景会被拼在一起或只保留一侧；保留一个主场景，另一个改成窗外/远处等从属描述。');
  }

  const activePose = POSE_GROUPS.filter(([, re]) => re.test(original)).map(([name]) => name);
  const poseHits = [];
  for (const [a, b] of POSE_CONFLICTS) {
    if (activePose.includes(a) && activePose.includes(b)) poseHits.push(POSE_LABELS[a] + '与' + POSE_LABELS[b]);
  }
  if (poseHits.length) {
    notes.push('姿态冲突：' + [...new Set(poseHits)].join('、') + '。同一画面只保留一个主姿态，动作过程不要并列两个静态姿态。');
  }

  const style = typeof opts.style === 'string' ? opts.style.trim().toLowerCase() : '';
  if (style) {
    const isQwen = /qwen|千问/.test(style);
    const isIllustrious = /illustrious|光辉/.test(style);
    if (isIllustrious && zh) {
      notes.push('风格与语言不匹配：' + style + ' 用英文短标签更稳，中文句子里的细节常被忽略；建议改写成英文标签，并保留主体、动作和景别。');
    }
    if (isQwen && !zh) {
      notes.push('风格与语言不匹配：' + style + ' 面向中文自然句，纯英文标签堆叠的细节容易丢失；建议改写成中文描述句，仅保留必要的专有名词。');
    }
    if (/monochrome|黑白/.test(style) && /彩色|colorful|vivid colors?|vibrant colors?|\bfull color\b/i.test(original)) {
      notes.push('风格冲突：风格为 ' + style + '（单色），但提示词要求彩色/多彩；删掉彩色词或改用非单色风格。');
    }
    if (/low_key|暗调|低调/.test(style) && /明亮|bright|high[- ]key|daylight|阳光/i.test(original)) {
      notes.push('风格冲突：风格为 ' + style + '（暗调），提示词却要求明亮/高调光线；统一光线基调。');
    }
  }

  const tokens = original.split(/[,，、;；\n]+/).map(s => s.trim()).filter(Boolean);
  if (original.length > 1500 || tokens.length > 60) {
    notes.push('提示词偏长（' + original.length + ' 字符 / ' + tokens.length + ' 段）：后段内容容易被模型稀释或截断；把主体、人数、动作和景别放前面，删掉重复风格词。');
  }

  let out = original;
  if (opts.augment !== false && effectivePeople >= 2 && !hasSeparation) {
    let addition;
    if (zh) {
      addition = '画面中' + zhPeople(effectivePeople) + '左右站位分明，主体完整入镜。';
      const sep = /[。.!！?？;；,，]$/.test(out) ? '' : '；';
      out = out + sep + addition;
    } else {
      addition = 'clear left-right composition, all subjects fully in frame';
      const sep = /,$/.test(out) ? ' ' : ', ';
      out = out + sep + addition;
    }
    notes.push('已保守追加构图约束（原提示词词序未改动）：「' + addition + '」；不需要追加时传 augment:false。');
  }

  return { prompt: out, notes };
}
