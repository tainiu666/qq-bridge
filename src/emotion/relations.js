import { decayedScore, isGoodwill, tierOf, tierText } from '../attitude.js';
import { DEFAULT_EMOTION, emotionKey, num, r2, dayKeyOf, scoreAtOf } from './state.js';

import {normalizeBond} from './bonds.js';
import {normalizeGrowth, POSITIVE_STAGES} from './adapt.js';

export function ownerLocked(cfg,id) {
  return !!cfg?.ownerQQ && String(cfg.ownerQQ)===String(id);
}

const fullBond={trust:100,familiarity:100,intimacy:100,respect:100,comfort:100,disappointment:0};

export function relationBond(u,at,locked) {
  const bond=normalizeBond(u?.bond,at);
  return locked ? Object.assign(bond,fullBond) : bond;
}

// 身份由当前配置决定，不在存档中永久标记账号。保留记忆、偏好和真实互动次数。
export function lockOwnerRelation(u,at) {
  const g=u.growth;
  if (u.affinity===100 && u.score===0 && !u.gainToday && !u.repair &&
      Object.entries(fullBond).every(([k,v])=>u.bond?.[k]===v) &&
      g?.score===100 && g.harm===0 && g.stability===1 && !g.repair && g.stage===POSITIVE_STAGES.at(-1)) return false;
  u.affinity=100;
  u.score=0;
  u.gainToday=0;
  u.bond=relationBond(u,at,true);
  delete u.bond.resetAt;
  u.growth={...normalizeGrowth(g,at),score:100,harm:0,repair:0,stability:1,stage:POSITIVE_STAGES.at(-1)};
  delete u.repair;
  return true;
}

export function lockOwnerRecords(store,ownerQQ,at=Date.now()) {
  let changed=false;
  if (ownerQQ) for (const u of Object.values(store.users)) {
    if (String(u.userId)===String(ownerQQ) && lockOwnerRelation(u,at)) changed=true;
  }
  return changed;
}

const RELATION_TIERS = Object.freeze([
  { min: 75, key: 'heart', label: '心尖上的人' },
  { min: 45, key: 'close', label: '亲得不行' },
  { min: 20, key: 'familiar', label: '挺熟' },
  { min: -10, key: 'neutral', label: '普通' },
  { min: -35, key: 'wary', label: '膈应' },
  { min: -101, key: 'hostile', label: '仇人' }
]);

export function relationTierOf(affinity) {
  const a = num(affinity, 0);
  for (const t of RELATION_TIERS) {
    if (a >= t.min) return t;
  }
  return RELATION_TIERS[RELATION_TIERS.length - 1];
}

/** 好感按天向 0 回落（21 天半衰），让关系能自愈，不至于一句话记一辈子。 */
export function decayedAffinity(affinity, lastAt, nowMs, days) {
  const a = num(affinity, 0);
  if (a === 0) return 0;
  const d = Math.max(0, (num(nowMs, 0) - num(lastAt, 0)) / 86400000);
  const hl = Math.max(1, num(days, DEFAULT_EMOTION.relationDecayDays));
  if (d <= 0) return a;
  return r2(a * Math.pow(0.5, d / hl));
}

export function getRelation(store, convKey, userId, cfg, nowMs) {
  const c = cfg || DEFAULT_EMOTION;
  const now = num(nowMs, Date.now());
  const key = emotionKey(convKey, userId);
  const u = store?.users?.[key] || null;
  const locked=ownerLocked(c,userId);
  const affinity = locked ? 100 : decayedAffinity(u?.affinity, u?.lastAt, now, c.relationDecayDays);
  const grudge = locked ? 0 : decayedScore(u?.score, scoreAtOf(u), now, c.grudge.decayDays);
  const tier = relationTierOf(affinity);
  return {
    key,
    convKey: String(convKey || ''),
    userId: String(userId || ''),
    name: u?.name || '',
    affinity,
    grudge,
    tier: tier.key,
    label: tier.label,
    lastAt: num(u?.lastAt, 0)
  };
}

/** 某个会话里的关系清单：只列「有态度」的人（好感绝对值够大，或记着仇）。 */
export function listRelations(store, convKey, opts) {
  const c = opts?.cfg || DEFAULT_EMOTION;
  const now = num(opts?.nowMs, Date.now());
  const minAbs = num(opts?.minAbs, 6);
  const out = [];
  for (const [key, u] of Object.entries(store?.users || {})) {
    if (!u || u.convKey !== convKey) continue;
    const locked=ownerLocked(c,u.userId);
    const affinity = locked ? 100 : decayedAffinity(u.affinity, u.lastAt, now, c.relationDecayDays);
    const grudge = locked ? 0 : decayedScore(u.score, scoreAtOf(u), now, c.grudge.decayDays);
    if (Math.abs(affinity) < minAbs && grudge < 1) continue;
    const tier = relationTierOf(affinity);
    out.push({
      key,
      convKey: String(convKey || ''),
      userId: String(u.userId || ''),
      name: u.name || '某个群友',
      affinity,
      grudge,
      tier: tier.key,
      label: tier.label,
      lastAt: num(u.lastAt, 0),
      lastText: (u.strikes && u.strikes.length) ? String(u.strikes[u.strikes.length - 1].text || '') : ''
    });
  }
  out.sort((a, b) => Math.abs(b.affinity) - Math.abs(a.affinity) || b.lastAt - a.lastAt);
  return out;
}

export function listRelationLedger(store, convKey, cfg = DEFAULT_EMOTION, nowMs = Date.now()) {
  const today = dayKeyOf(nowMs);
  return listRelations(store, convKey, { cfg, nowMs, minAbs: 0 }).map((relation) => {
    const entry = store.users[relation.key];
    const grudgeTier = tierOf(relation.grudge, cfg.grudge);
    return {
      userId: relation.userId,
      name: relation.name,
      affinity: relation.affinity,
      relation: relation.label,
      grudge: relation.grudge,
      grudgeLabel: tierText(grudgeTier),
      goodwill: isGoodwill(cfg.grudge, relation.userId, relation.name),
      gainToday: entry.gainDay === today ? r2(num(entry.gainToday, 0)) : 0,
      interactions: num(entry.events, 0),
      lastAt: relation.lastAt,
      recentStrikes: entry.strikes?.length ?? 0,
      lastStrikeAt: num(entry.strikes?.at(-1)?.at, 0)
    };
  });
}
