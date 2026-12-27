// 绘制简报：把角色卡与配方推荐压成安全摘要。纯函数，不读文件、不联网、不回显原始 prompt。
import { recommendTuning } from './draw-tuning.js';

const MAX_CARDS = 3;
const MAX_RECIPES = 3;
const norm = v => (typeof v === 'string' || typeof v === 'number')
  ? String(v).replace(/\s+/g, ' ').trim().toLowerCase() : '';
const clean = (v, max = 80) => {
  const s = typeof v === 'string' || typeof v === 'number' ? String(v).replace(/\s+/g, ' ').trim() : '';
  return s.slice(0, max);
};
const list = (v, max) => {
  const raw = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[,，、;；]/) : [];
  const out = [];
  for (const x of raw) {
    const s = clean(x, 80);
    if (s && !out.includes(s)) out.push(s);
    if (out.length >= max) break;
  }
  return out;
};
const weightOf = v => {
  const n = Number(v);
  return v != null && v !== '' && typeof v !== 'boolean' && Number.isFinite(n) && n >= 0 && n <= 2 ? n : 0.8;
};
const nameKeys = row => {
  const keys = new Set();
  const aliases = Array.isArray(row.aliases) ? row.aliases : typeof row.aliases === 'string' ? [row.aliases] : [];
  for (const v of [row.name, row.label, ...aliases]) { const k = norm(v); if (k) keys.add(k); }
  return [...keys];
};
const baseOk = (row, baseNorm) => {
  const rb = norm(row.baseKind || row.base);
  return !baseNorm || !rb || rb === baseNorm;
};
const mentions = (text, key) => {
  if (!text || !key) return false;
  if (/^[\x20-\x7e]+$/.test(key)) {
    const esc = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp('(^|[^a-z0-9])' + esc + '($|[^a-z0-9])', 'i').test(text);
  }
  return text.includes(key);
};
const resolve = (rows, query, baseNorm) => {
  const q = norm(query);
  if (!q) return { row: null, reason: 'none' };
  const exact = rows.filter(row => nameKeys(row).includes(q));
  if (!exact.length) return { row: null, reason: 'none' };
  const compat = exact.filter(row => baseOk(row, baseNorm));
  if (!compat.length) return { row: null, reason: 'base' };
  if (compat.length > 1) return { row: null, reason: 'ambiguous', labels: compat.map(r => clean(r.label || r.name, 40)) };
  return { row: compat[0], reason: 'ok' };
};

export function buildBrief(input = {}) {
  const opts = input && typeof input === 'object' ? input : {};
  const rows = (Array.isArray(opts.rows) ? opts.rows : []).filter(r => r && typeof r === 'object');
  const baseNorm = norm(opts.base);
  const notes = [];
  const cards = [];
  const picked = new Set();

  const cardFor = row => {
    const weight = weightOf(row.recommended_weight);
    const t = recommendTuning({ base: opts.base, ckpt: opts.ckpt, style: opts.style, lora: row.name, history: opts.history, defaultWeight: weight });
    const tuningReasons = (Array.isArray(t && t.reasons) ? t.reasons : []).slice(0, 3).map(s => clean(s, 120)).filter(Boolean);
    const variants = (Array.isArray(row.variants) ? row.variants : [])
      .slice(0, 6)
      .map(v => ({
        name: clean(v && v.name, 40),
        trigger: clean(v && v.trigger, 120),
        aliases: list(v && v.aliases, 6),
        appearance: list(v && v.identity_add, 8),
        notes: clean(v && v.notes, 120),
      }))
      .filter(v => v.name || v.trigger);
    return {
      name: clean(row.name, 512),
      label: clean(row.label, 80) || clean(row.name, 80),
      cn: clean(row.cn, 80),
      triggers: list(row.triggers, 8),
      appearance: list(row.identity_tags, 8),
      outfit: list(row.outfit_tags, 12),
      outfit_trigger: clean(row.outfit_trigger, 120),
      avoid: list(row.avoid, 8),
      notes: clean(row.notes, 200),
      variants,
      recommended_weight: weight,
      tuning: {
        weight: weightOf(t && t.weight),
        confidence: Number.isFinite(t && t.confidence) ? t.confidence : 0,
        samples: Number.isFinite(t && t.samples) ? t.samples : 0,
        reasons: tuningReasons,
      },
    };
  };
  const addRow = row => { picked.add(row); cards.push(cardFor(row)); };

  const wanted = [];
  if (Array.isArray(opts.character)) {
    for (const x of opts.character) { const s = clean(x, 80); if (s) wanted.push(s); }
  } else if (typeof opts.character === 'string') {
    for (const x of opts.character.split(/[,，、;；]/)) { const s = clean(x, 80); if (s) wanted.push(s); }
  }

  if (wanted.length) {
    for (const name of wanted) {
      const res = resolve(rows, name, baseNorm);
      if (res.reason === 'ok') {
        if (picked.has(res.row)) continue;
        if (cards.length >= MAX_CARDS) { notes.push('角色卡最多 ' + MAX_CARDS + ' 张，超出的未加入'); break; }
        addRow(res.row);
      } else if (res.reason === 'ambiguous') {
        notes.push('角色名命中多张卡（' + res.labels.join(' / ') + '），存在歧义，未选用');
      } else if (res.reason === 'base') {
        notes.push('角色卡存在，但底模与当前 base 不一致，未选用');
      } else {
        notes.push('未找到精确匹配的角色卡');
      }
    }
  } else {
    const text = typeof opts.prompt === 'string' ? opts.prompt.toLowerCase() : '';
    if (text.trim()) {
      const keys = [];
      for (const row of rows) for (const k of nameKeys(row)) if (!keys.includes(k) && mentions(text, k)) keys.push(k);
      const hits = rows.filter(row => keys.some(k => nameKeys(row).includes(k)));
      if (hits.length === 1) {
        if (baseOk(hits[0], baseNorm)) addRow(hits[0]);
        else notes.push('角色卡存在，但底模与当前 base 不一致，未选用');
      } else if (hits.length > 1) {
        notes.push('提示词命中多张候选角色卡（' + hits.slice(0, 6).map(r => clean(r.label || r.name, 40)).join(' / ') + '），存在歧义，未选用');
      }
    }
  }
  if (!cards.length && !notes.length) notes.push('未匹配到角色卡');

  const recipeRows = Array.isArray(opts.recipes) ? opts.recipes : [];
  const recipes = [];
  for (const r of recipeRows) {
    if (!r || typeof r !== 'object') continue;
    const recipe = clean(r.recipe, 80);
    if (!recipe) continue;
    recipes.push({
      recipe,
      score: Number.isFinite(r.score) ? r.score : null,
      samples: Number.isFinite(r.samples) ? r.samples : null,
      topStyle: clean(r.topStyle, 40) || null,
      matchedThemes: list(r.matchedThemes, 8),
      reason: clean(r.reason, 160),
    });
    if (recipes.length >= MAX_RECIPES) break;
  }
  if (!recipes.length) notes.push('无配方推荐');
  return { cards, recipes, notes };
}
