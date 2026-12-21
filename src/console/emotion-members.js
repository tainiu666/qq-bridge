// 夜煞 · 情绪中心 · 成员管理（纯函数，无 IO、无全局状态）
// 路由负责身份校验，传入按群和成员拼成的存储键。
import { decayedScore } from '../attitude.js';
import { normalizeGrowth } from '../emotion/adapt.js';
import { ownerLocked, decayedAffinity } from '../emotion/relations.js';
import { scoreAtOf } from '../emotion/state.js';
import { memberTrend } from '../emotion/continuity.js';
import { BOND_BASELINE, BOND_KEYS, normalizeBond } from '../emotion/bonds.js';

// 对群备份生成清分版本，保留账号、互动事实、话题边界与媒体偏好。
export function resetGuestScores(snapshot,ownerQQ,at=Date.now()) {
  const key=snapshot?.key;
  if (!/^group:\d+$/.test(key) || !ownerQQ) throw Error('缺少群或主人身份');
  const users=Object.entries(snapshot.users);
  if (users.some(([id,u])=>u.convKey!==key || id!==key+'::'+u.userId)) throw Error('成员范围不匹配');
  let count=0;
  for (const [,u] of users) {
    if (ownerLocked({ownerQQ},u.userId)) continue;
    const memories=(u.bond?.memories||[]).map(m=>m.type==='conflict'?{...m,resolved:true}:m);
    u.bond={...Object.fromEntries(BOND_KEYS.map(k=>[k,0])),memories,updatedAt:at,resetAt:at};
    u.affinity=u.score=u.gainToday=0;
    delete u.bondBudget;
    u.scoreAt=at;
    u.strikes=[];
    for (const k of ['history','personal','nuance','repair','gainDay']) delete u[k];
    u.growth=normalizeGrowth({...u.growth,score:0,harm:0,stability:0,repair:0,day:{},updatedAt:at,
      timeline:[{at,stage:'陌生人',reason:'群友评分已清零'}]},at);
    count++;
  }
  return count;
}

const ACTIONS = ['edit', 'forgive', 'reset', 'remove'];
const BOND_DIM_SET = new Set(BOND_KEYS);

function fail(status, error) {
  return { ok: false, error, status };
}

function isObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function hasOwn(o, k) {
  return Object.prototype.hasOwnProperty.call(o, k);
}

function numOr(v, fallback) {
  return (typeof v === 'number' && Number.isFinite(v)) ? v : fallback;
}

function clone(v) {
  return v == null ? v : JSON.parse(JSON.stringify(v));
}

function currentDim(bond, dim) {
  const v = bond && typeof bond === 'object' ? bond[dim] : undefined;
  return (typeof v === 'number' && Number.isFinite(v)) ? v : BOND_BASELINE[dim];
}

function hasUnresolvedConflict(bond) {
  return isObject(bond) && Array.isArray(bond.memories)
    && bond.memories.some((m) => isObject(m) && m.type === 'conflict' && m.resolved !== true);
}

/** 只给未解决的冲突打上已解决标记，不动六维与 updatedAt 衰减钟。 */
function resolveConflicts(bond) {
  if (!isObject(bond) || !Array.isArray(bond.memories)) return bond;
  let touched = false;
  const memories = bond.memories.map((m) => {
    if (isObject(m) && m.type === 'conflict' && m.resolved !== true) {
      touched = true;
      return { ...m, resolved: true };
    }
    return m;
  });
  return touched ? { ...bond, memories } : bond;
}

function applyEdit(entry, patch, nowMs, cfg) {
  const next = { ...entry };
  let changed = false;

  // 好感：只有显式给出才改，改值时才刷新它自己的衰减钟 lastAt。
  if (hasOwn(patch, 'affinity')) {
    const v = patch.affinity;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < -100 || v > 100) {
      return fail(400, 'invalid-affinity');
    }
    if (v !== (cfg ? decayedAffinity(entry.affinity,entry.lastAt ?? nowMs,nowMs,cfg.relationDecayDays) : numOr(entry.affinity,0))) {
      next.affinity = v;
      next.lastAt = nowMs;
      changed = true;
    }
  }

  // 记仇：显式置零时同步把未解决的冲突标记为已解决。
  let resolveDueToZero = false;
  if (hasOwn(patch, 'grudge')) {
    const v = patch.grudge;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 50) {
      return fail(400, 'invalid-grudge');
    }
    if (v !== decayedScore(entry.score,scoreAtOf(entry),nowMs,cfg?.grudge?.decayDays)) {
      next.score = v;
      next.scoreAt = nowMs;
      changed = true;
    }
    if (v === 0 && hasUnresolvedConflict(entry.bond)) resolveDueToZero = true;
  }

  // 六维关系刻度：允许只给部分维度，非法键与越界值一律拒绝。
  if (hasOwn(patch, 'bond')) {
    const raw = patch.bond;
    if (!isObject(raw)) return fail(400, 'invalid-bond');
    const dims = {};
    for (const dim of Object.keys(raw)) {
      if (!BOND_DIM_SET.has(dim)) return fail(400, 'invalid-bond-field');
      const v = raw[dim];
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 100) {
        return fail(400, 'invalid-bond-value');
      }
      dims[dim] = v;
    }
    if (!Object.keys(dims).length) return fail(400, 'invalid-bond');
    const base = normalizeBond(entry.bond, nowMs);
    let dimChanged = false;
    for (const [dim, v] of Object.entries(dims)) {
      if (v !== currentDim(base, dim)) { dimChanged = true; break; }
    }
    if (dimChanged) {
      const merged = { ...base, ...dims, updatedAt: nowMs };
      next.bond = normalizeBond(merged, nowMs);
      changed = true;
    }
  }

  if (resolveDueToZero) {
    const target = isObject(next.bond) ? next.bond : entry.bond;
    if (isObject(target)) {
      const resolved = resolveConflicts(target);
      if (resolved !== target) {
        next.bond = resolved;
        changed = true;
      }
    }
  }

  if (!changed) return fail(409, 'noop');
  return { ok: true, next };
}

function applyForgive(entry, nowMs) {
  const next = { ...entry };
  let changed = !!entry.repair && entry.repair.stage !== 'steady';
  if (numOr(entry.score, 0) > 0) {
    next.score = 0;
    next.scoreAt = nowMs;
    changed = true;
  }
  if (hasUnresolvedConflict(entry.bond)) {
    next.bond = resolveConflicts(entry.bond);
    changed = true;
  }
  if (!changed) return fail(409, 'noop');
  return { ok: true, next };
}

function applyReset(entry, nowMs) {
  const bondMissing = !isObject(entry.bond);
  let dimsDiffer = false;
  if (!bondMissing) {
    for (const dim of BOND_KEYS) {
      if (numOr(entry.bond[dim], BOND_BASELINE[dim]) !== BOND_BASELINE[dim]) {
        dimsDiffer = true;
        break;
      }
    }
  }
  const unresolved = hasUnresolvedConflict(entry.bond);
  const changed = numOr(entry.affinity, 0) !== 0 || numOr(entry.score, 0) !== 0
    || bondMissing || dimsDiffer || unresolved || !!entry.personal || !!entry.growth || !!entry.repair;
  if (!changed) return fail(409, 'noop');

  const prevBond = isObject(entry.bond) ? entry.bond : {};
  const prevMemories = Array.isArray(prevBond.memories) ? prevBond.memories : [];
  const memories = prevMemories.map((m) => (
    isObject(m) && m.type === 'conflict' ? { ...m, resolved: true } : m
  ));
  const bond = {};
  for (const dim of BOND_KEYS) bond[dim] = BOND_BASELINE[dim];
  bond.updatedAt = nowMs;
  bond.memories = memories;

  // 亲和/记仇归零；events/strikes/firstAt/lastAt/gainDay/gainToday 等互动历史与每日额度原样保留。
  const next = { ...entry, affinity: 0, score: 0, scoreAt: nowMs, bond };
  return { ok: true, next };
}

/**
 * 对指定已存在成员原地修改。
 * @returns {{ok:true,before:object,after:object,name:string}|{ok:false,error:string,status:number}}
 */
export function editMember(store, key, userId, patch, cfg, now) {
  if (cfg?.ownerQQ && String(cfg.ownerQQ)===String(userId)) return fail(409,'owner-locked');

  if (!isObject(store) || !isObject(store.users)) return fail(400, 'invalid-store');
  const userKey = String(key ?? '');
  if (!userKey) return fail(400, 'invalid-key');
  if (!isObject(patch)) return fail(400, 'invalid-patch');
  const nowMs = (typeof now === 'number' && Number.isFinite(now)) ? now : Date.now();

  const entry = store.users[userKey];
  if (!isObject(entry)) return fail(404, 'member-not-found');
  if (entry.userId !== undefined && entry.userId !== null && userId !== undefined
    && String(entry.userId) !== String(userId)) {
    return fail(404, 'member-not-found');
  }

  const action = patch.action === undefined ? 'edit' : patch.action;
  if (!ACTIONS.includes(action)) return fail(400, 'invalid-action');

  if (action === 'remove') {
    if (patch.confirmRemove !== true) return fail(400, 'confirm-remove-required');
    const before = clone(entry);
    delete store.users[userKey];
    return { ok: true, before, after: null, name: before.name || '' };
  }

  let result;
  if (action === 'edit') result = applyEdit(entry, patch, nowMs, cfg);
  else if (action === 'forgive') result = applyForgive(entry, nowMs);
  else result = applyReset(entry, nowMs);
  if (!result.ok) return result;

  // 全部校验通过后才一次性落盘，失败路径对 store 零写入。
  const before = clone(entry);
  if (action !== 'edit' || patch.grudge === 0) {
    delete result.next.repair;
    delete result.next.nuance;
    if (action==='reset') delete result.next.growth;
    else if (result.next.growth) result.next.growth={...result.next.growth,harm:0,repair:0};
    delete result.next.personal;
  }
  if (cfg?.v31) memberTrend(result.next, cfg, nowMs, '管理员' + ({edit:'调整',forgive:'原谅',reset:'重置'})[action]);
  store.users[userKey] = result.next;
  const after = clone(result.next);
  return { ok: true, before, after, name: after.name || before.name || '' };
}
