// 夜煞 · 关系修复状态机（纯函数、无 IO、无全局状态）
//
// 在 evolveBond 之后运行：不改变 evolveBond 的规则，只根据它前后的六维变化、
// 事件和记忆维护一份「修复状态」，并把不该立刻放行的信任增量扣住。
// 设计要点：
//   1. 冲突 -> hurt；hurt 时道歉只进入 apologized，不当场恢复信任；
//   2. apologized 后要靠持续的正向行动进入 rebuilding，再逐步回到 steady；
//   3. 重复冲突会升级伤害并额外扣信任；同一种正向事件在冷却内收益递减，
//      单次调用最多推进一格，避免反复刷分；
//   4. 时间会自然淡化伤害与信任债，apologized/rebuilding 也会随时间缓慢推进；
//   5. 所有入参只读，绝不修改 previous / before / after / events。

const DAY_MS = 86400000;
const HOUR_MS = 3600000;
const MIN_MS = 60000;

const BOND_KEYS = Object.freeze(['trust', 'familiarity', 'intimacy', 'respect', 'comfort', 'disappointment']);
const BOND_DEFAULTS = Object.freeze({ trust: 28, familiarity: 18, intimacy: 8, respect: 36, comfort: 42, disappointment: 0 });
const STAGES = Object.freeze(['steady', 'hurt', 'apologized', 'rebuilding']);
const STAGE_SET = new Set(STAGES);

const DAMAGE_HALF_LIFE_MS = 2 * DAY_MS;
const DEBT_HALF_LIFE_MS = 7 * DAY_MS;
const AUTO_PROGRESS_PER_DAY = 8;
const AUTO_IMPROVE_GAP_MS = 2 * DAY_MS;
const CONFLICT_REPEAT_WINDOW_MS = 20 * MIN_MS;
const POSITIVE_COOLDOWN_MS = 10 * MIN_MS;
const BURST_WINDOW_MS = 30 * MIN_MS;
const BURST_FREE_COUNT = 6;
const BURST_HARD_COUNT = 10;
const RECENT_EVENT_TTL_MS = 24 * HOUR_MS;
const RECENT_EVENT_MAX = 64;
const FACTOR_MIN = 0.7;
const FACTOR_MAX = 1.3;

const NEG_EVENT_IDS = new Set(['order', 'tool_use', 'dirty_talk', 'insult', 'ignore_self']);
const POS_EVENT_IDS = new Set(['praise', 'praise_work', 'thanks', 'hug', 'flirt', 'rough_flirt', 'feedback', 'late_night', 'poke', 'sticker', 'media']);
const NEG_EVENT_SEVERITY = Object.freeze({ order: 10, tool_use: 13, dirty_talk: 15, insult: 24, ignore_self: 11 });

const STAGE_REASON = Object.freeze({
  steady: '关系平稳，没有需要修补的裂痕',
  hurt: '刚才的冲突还在疼，先别急着当没事',
  apologized: '道歉听到了，但信任还没恢复，要看后续行动',
  rebuilding: '关系在慢慢修补，信任只恢复了一点点'
});

const STAGE_LABEL = Object.freeze({ steady: '平稳', hurt: '受伤', apologized: '已道歉', rebuilding: '重建中' });

function isObj(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function num(v, fallback) {
  if (v === null || v === undefined || (typeof v === 'string' && v.trim() === '')) return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(v, lo, hi) {
  return v < lo ? lo : (v > hi ? hi : v);
}

function r2(v) {
  return Math.round(v * 100) / 100;
}

function toTime(v, fallback) {
  if (v instanceof Date) {
    const t = v.getTime();
    return Number.isFinite(t) ? t : fallback;
  }
  if (v === null || v === undefined || (typeof v === 'string' && v.trim() === '')) return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function normalizeFactor(v) {
  const n = num(v, 1);
  return r2(clamp(n, FACTOR_MIN, FACTOR_MAX));
}

function cleanReason(v) {
  return String(v ?? '').trim().replace(/\s+/g, ' ').slice(0, 160);
}

function cleanPastTime(v, now) {
  const t = toTime(v, 0);
  if (!(t > 0)) return 0;
  return t > now + 5 * MIN_MS ? now : t;
}

function cleanRecentEvents(raw, now) {
  const list = Array.isArray(raw) ? raw : [];
  const minAt = now - RECENT_EVENT_TTL_MS;
  const out = [];
  for (const e of list) {
    if (!isObj(e)) continue;
    const id = String(e.id ?? '').trim().slice(0, 40);
    if (!id) continue;
    let t = toTime(e.at, NaN);
    if (!Number.isFinite(t) || t <= 0) continue;
    if (t > now + 5 * MIN_MS) t = now;
    if (t < minAt) continue;
    out.push({ id, at: t });
  }
  out.sort((a, b) => a.at - b.at);
  return out.slice(-RECENT_EVENT_MAX);
}

function inferStage(src) {
  const damage = num(src.damage, num(src.severity, num(src.hurt, 0)));
  const progress = num(src.progress, 0);
  const apologyAt = toTime(src.apologyAt, toTime(src.lastApologyAt, 0));
  if (damage >= 8) {
    if (progress >= 25) return 'rebuilding';
    if (apologyAt > 0) return 'apologized';
    return 'hurt';
  }
  if (progress >= 25) return 'rebuilding';
  return 'steady';
}

function cloneMemories(list) {
  const src = Array.isArray(list) ? list : [];
  const out = [];
  for (const m of src) {
    if (!isObj(m)) continue;
    out.push({ ...m });
  }
  return out;
}

function memorySame(a, b) {
  return String(a?.type ?? '') === String(b?.type ?? '')
    && toTime(a?.at, 0) === toTime(b?.at, 0)
    && String(a?.summary ?? '') === String(b?.summary ?? '')
    && String(a?.messageId ?? '') === String(b?.messageId ?? '')
    && Boolean(a?.resolved) === Boolean(b?.resolved);
}

function isPositiveRecord(id) {
  return POS_EVENT_IDS.has(id) || id === 'behavior';
}

/**
 * 清洗并推进修复状态到 at 时刻（只读 raw，不修改）。
 * 时间流逝会自然淡化伤害/信任债，apologized/rebuilding 会缓慢自愈。
 */
export function normalizeRepair(raw, at) {
  const src = isObj(raw) ? raw : {};
  const srcAt = toTime(src.updatedAt, 0);
  let now = toTime(at, NaN);
  if (!Number.isFinite(now)) now = srcAt > 0 ? srcAt : Date.now();
  const stateAt = srcAt > 0 ? srcAt : now;
  const dt = Math.max(0, now - stateAt);

  const rawStage = STAGE_SET.has(src.stage) ? src.stage : inferStage(src);
  let stage = rawStage;
  let damage = clamp(num(src.damage, num(src.severity, num(src.hurt, 0))), 0, 100);
  let progress = clamp(num(src.progress, 0), 0, 100);
  let trustDebt = clamp(num(src.trustDebt, 0), 0, 100);
  let repeats = Math.round(clamp(num(src.repeats, num(src.repeatHits, num(src.repeatCount, 0))), 0, 99));
  let streak = Math.round(clamp(num(src.streak, num(src.positiveStreak, 0)), 0, 999));
  let lastConflictAt = cleanPastTime(src.lastConflictAt, now);
  let apologyAt = cleanPastTime(src.apologyAt ?? src.lastApologyAt, now);
  let lastImproveAt = cleanPastTime(src.lastImproveAt ?? src.lastPositiveAt, now);
  const factor = normalizeFactor(src.factor);
  let recentEvents = cleanRecentEvents(src.recentEvents, now);

  let transitionReason = '';
  const stageChangedByTime = (() => {
    if (!(dt > 0)) return false;
    damage *= Math.pow(0.5, dt / DAMAGE_HALF_LIFE_MS);
    trustDebt *= Math.pow(0.5, dt / DEBT_HALF_LIFE_MS);
    if (stage === 'apologized' || stage === 'rebuilding') {
      progress = clamp(progress + (dt / DAY_MS) * AUTO_PROGRESS_PER_DAY, 0, 100);
      if (lastImproveAt > 0 && now - lastImproveAt > AUTO_IMPROVE_GAP_MS) streak = 0;
    }
    if (stage === 'hurt') {
      if (now - lastConflictAt > AUTO_IMPROVE_GAP_MS) streak = 0;
      if (damage <= 5 && trustDebt <= 8) {
        stage = 'steady';
        transitionReason = '时间让火气慢慢淡了，关系回到平稳';
        return true;
      }
    }
    if (stage === 'apologized' && progress >= 25) {
      stage = 'rebuilding';
      transitionReason = '时间让关系缓过来一些，进入重建';
    }
    if (stage === 'apologized' || stage === 'rebuilding') {
      if ((progress >= 100 && damage <= 15) || (progress >= 80 && damage <= 6 && trustDebt <= 8)) {
        stage = 'steady';
        transitionReason = '时间把情绪淡下去了，关系回到平稳';
        return true;
      }
    }
    return false;
  })();

  if (stage === 'steady' && (stageChangedByTime || stage !== rawStage)) {
    damage = 0;
    progress = 0;
    trustDebt = 0;
    repeats = 0;
    streak = 0;
  }

  let since = toTime(src.since, 0);
  if (stage !== rawStage || !(since > 0)) since = now;
  if (since > now + 5 * MIN_MS) since = now;

  let reason = cleanReason(src.reason);
  if (!reason || stage !== rawStage) reason = transitionReason || STAGE_REASON[stage];

  return {
    stage,
    reason,
    updatedAt: now,
    since,
    damage: r2(clamp(damage, 0, 100)),
    progress: r2(clamp(progress, 0, 100)),
    trustDebt: r2(clamp(trustDebt, 0, 100)),
    repeats,
    streak,
    lastConflictAt,
    apologyAt,
    lastImproveAt,
    factor: r2(factor),
    recentEvents
  };
}

/**
 * 在 evolveBond 之后推进修复状态，并输出受修复状态约束的 bond。
 * opts = { at, events, before, after, factor }
 *   at      事件时间（ms）
 *   events  applied 数组，元素形如 { id, w }
 *   before / after  evolveBond 前后的扁平六维对象（含 memories）
 *   factor  0.7..1.3，超出会夹紧；缺省沿用 previous.factor 或 1
 * 返回 { repair, bond }，不修改任何入参。
 */
export function advanceRepair(previous, opts = {}) {
  const o = isObj(opts) ? opts : {};
  const prev = normalizeRepair(previous, o.at);
  const hasPrevState = isObj(previous);
  const now = prev.updatedAt;
  const factorInput = num(o.factor, NaN);
  const factorValue = Number.isFinite(factorInput) ? normalizeFactor(factorInput) : prev.factor;

  const hasBefore = isObj(o.before);
  const hasAfter = isObj(o.after);
  const beforeRaw = hasBefore ? o.before : {};
  const afterRaw = hasAfter ? o.after : beforeRaw;
  const B = {};
  const A = {};
  const D = {};
  for (const key of BOND_KEYS) {
    let b;
    let a;
    if (!hasBefore && hasAfter) {
      a = clamp(num(afterRaw[key], BOND_DEFAULTS[key]), 0, 100);
      b = a;
    } else {
      b = clamp(num(beforeRaw[key], BOND_DEFAULTS[key]), 0, 100);
      a = hasAfter ? clamp(num(afterRaw[key], b), 0, 100) : b;
    }
    B[key] = b;
    A[key] = a;
    D[key] = a - b;
  }

  const beforeMemories = Array.isArray(beforeRaw.memories) ? beforeRaw.memories.filter(isObj) : [];
  const afterMemories = hasAfter && Array.isArray(afterRaw.memories)
    ? afterRaw.memories.filter(isObj)
    : beforeMemories;
  const beforeUnresolved = beforeMemories.filter((m) => m.type === 'conflict' && m.resolved !== true).length;
  const afterUnresolved = afterMemories.filter((m) => m.type === 'conflict' && m.resolved !== true).length;
  const newConflictMemory = afterMemories.some((m) => m.type === 'conflict' && m.resolved !== true
    && !beforeMemories.some((b) => b.type === 'conflict' && b.resolved !== true && memorySame(b, m)));
  const unresolvedAdded = afterUnresolved > beforeUnresolved || newConflictMemory;
  const newReconcile = afterMemories.some((m) => m.type === 'reconcile' && !beforeMemories.some((b) => memorySame(b, m)));

  const rawEvents = Array.isArray(o.events) ? o.events : [];
  const evs = [];
  const semantic = [];
  const semanticSeen = new Set();
  for (const raw of rawEvents) {
    if (!isObj(raw)) continue;
    const id = String(raw.id ?? '').trim();
    if (!id) continue;
    const w = clamp(num(raw.w ?? raw.weight, 1), 0, 3);
    if (w <= 0) continue;
    const ev = { id, w };
    evs.push(ev);
    if (!semanticSeen.has(id)) {
      semanticSeen.add(id);
      semantic.push(ev);
    }
  }

  const conflictEvents = semantic.filter((e) => NEG_EVENT_IDS.has(e.id));
  const positiveEvents = semantic.filter((e) => POS_EVENT_IDS.has(e.id));
  const apologyEvent = semantic.find((e) => e.id === 'apology') || null;
  const apologySignal = Boolean(apologyEvent) || newReconcile;

  const negDeltaScore = Math.max(0, B.trust - A.trust) * 1.2
    + Math.max(0, B.respect - A.respect) * 0.8
    + Math.max(0, B.comfort - A.comfort) * 0.8
    + Math.max(0, A.disappointment - B.disappointment) * 0.8
    + Math.max(0, B.intimacy - A.intimacy) * 0.3;
  const posDeltaScore = Math.max(0, A.trust - B.trust) * 1.2
    + Math.max(0, A.respect - B.respect) * 0.8
    + Math.max(0, A.comfort - B.comfort) * 0.8
    + Math.max(0, B.disappointment - A.disappointment) * 0.8
    + Math.max(0, A.familiarity - B.familiarity) * 0.2
    + Math.max(0, A.intimacy - B.intimacy) * 0.4;

  const conflictSignal = conflictEvents.length > 0 || unresolvedAdded || (negDeltaScore >= 2.5 && !apologySignal);
  // 只有「从未记录过任何修复状态」的平稳初始态才借用记忆判断旧账；
  // 已经自然淡化回平稳的状态不再被陈年冲突记忆拉回受伤。
  const memoryUsable = !hasPrevState || (prev.stage === 'steady' && prev.lastConflictAt === 0
    && prev.apologyAt === 0 && prev.damage === 0 && prev.trustDebt === 0
    && prev.repeats === 0 && prev.progress === 0);
  const hadUnresolved = prev.damage > 5
    || prev.stage === 'hurt' || prev.stage === 'apologized' || prev.stage === 'rebuilding'
    || (memoryUsable && (beforeUnresolved > 0 || afterUnresolved > 0))
    || unresolvedAdded;

  let stage = prev.stage;
  let since = prev.since;
  let reason = prev.reason;
  let damage = prev.damage;
  let progress = prev.progress;
  let trustDebt = prev.trustDebt;
  let repeats = prev.repeats;
  let streak = prev.streak;
  let lastConflictAt = prev.lastConflictAt;
  let apologyAt = prev.apologyAt;
  let lastImproveAt = prev.lastImproveAt;
  let allowTrustRate = 1;
  let extraTrustPenalty = 0;
  let extraComfortPenalty = 0;
  let extraDisappointment = 0;
  let behaviorRecords = 0;

  if (conflictSignal) {
    const priorUnresolved = prev.damage >= 8 || prev.stage === 'hurt' || prev.stage === 'apologized'
      || prev.stage === 'rebuilding' || (memoryUsable && beforeUnresolved > 0);
    const withinCooldown = prev.lastConflictAt > 0 && now - prev.lastConflictAt < CONFLICT_REPEAT_WINDOW_MS;
    const isRepeat = priorUnresolved || withinCooldown;
    const newRepeats = isRepeat ? Math.min(99, prev.repeats + 1) : 0;

    let eventSeverity = 0;
    for (const e of conflictEvents) {
      eventSeverity += (NEG_EVENT_SEVERITY[e.id] ?? 12) * clamp(e.w, 0.25, 2);
    }
    const deltaSeverity = Math.min(50, negDeltaScore * 2.2);
    const memorySeverity = unresolvedAdded ? 12 : 0;
    const strongest = Math.max(eventSeverity, deltaSeverity, memorySeverity);
    let combined = strongest > 0 ? strongest + 6 : 10;
    if (eventSeverity > 0 && deltaSeverity > 0) combined += Math.min(eventSeverity, deltaSeverity) * 0.2;
    let bump = clamp(combined, 8, 65);
    if (isRepeat) bump += Math.min(28, newRepeats * 8);

    stage = 'hurt';
    since = prev.stage === 'hurt' ? prev.since : now;
    damage = clamp(prev.damage + bump, 0, 100);
    progress = 0;
    streak = 0;
    trustDebt = clamp(Math.max(prev.trustDebt + bump * 0.5, bump * 0.5), 0, 100);
    lastConflictAt = now;
    repeats = newRepeats;
    allowTrustRate = 0;
    if (newRepeats > 0) {
      extraTrustPenalty = Math.min(8, 2 * newRepeats);
      extraComfortPenalty = Math.min(3, 0.5 * newRepeats);
      extraDisappointment = Math.min(6, 1.2 * newRepeats);
    }
    if (newRepeats > 0) {
      reason = apologySignal
        ? '伤害又出现了，还夹着道歉；重复伤害在加深裂痕，道歉不能当场抵账'
        : '同样的伤害又出现了（重复伤害），裂痕在加深，信任必须重新慢慢挣';
    } else if (apologySignal) {
      reason = '伤害和道歉挤在一起，先处理伤害，道歉不能当场抵账';
    } else {
      reason = '刚才的冲突伤到了她，关系先停在受伤状态';
    }
  } else if (apologySignal && hadUnresolved) {
    allowTrustRate = 0;
    if (prev.stage === 'hurt' || prev.stage === 'steady') {
      stage = 'apologized';
      since = now;
      progress = 0;
      streak = 0;
      apologyAt = now;
      trustDebt = clamp(Math.max(prev.trustDebt, prev.damage * 0.6 + 5), 0, 100);
      reason = '对方道歉了，但裂痕还在；信任不会当场恢复，要看之后有没有持续行动';
    } else {
      stage = prev.stage;
      if (!(apologyAt > 0)) apologyAt = now;
      reason = stage === 'rebuilding'
        ? '道歉已经听过了，重建还在继续；重复道歉不加分，要看行动'
        : '道歉已经听过了，重复说不会加分，接下来看持续的行动';
    }
  } else {
    if (apologySignal) apologyAt = now;
    if (stage === 'hurt' || stage === 'apologized' || stage === 'rebuilding') {
      allowTrustRate = 0;
      const hasPositiveEvents = positiveEvents.length > 0;
      const hasPositiveDelta = posDeltaScore >= 0.8 && !apologySignal;
      const hasPositiveEvidence = hasPositiveEvents || hasPositiveDelta;
      if (!hasPositiveEvidence) {
        allowTrustRate = 0;
      } else {
        let primary = 'behavior';
        let primaryW = 1;
        if (hasPositiveEvents) {
          for (const e of positiveEvents) {
            if (e.w > primaryW || primary === 'behavior') {
              primary = e.id;
              primaryW = e.w;
            }
          }
        } else {
          behaviorRecords = 1;
        }
        const priorSame = prev.recentEvents.filter((e) => e.id === primary && now - e.at >= 0 && now - e.at < POSITIVE_COOLDOWN_MS).length;
        const sameMult = priorSame <= 0 ? 1 : (priorSame === 1 ? 0.4 : (priorSame === 2 ? 0.15 : 0));
        const priorBurst = prev.recentEvents.filter((e) => isPositiveRecord(e.id) && now - e.at >= 0 && now - e.at < BURST_WINDOW_MS).length;
        const currentBurst = hasPositiveEvents ? Math.max(1, evs.filter((e) => isPositiveRecord(e.id)).length) : 1;
        const burstCount = priorBurst + currentBurst;
        const burstMult = burstCount <= BURST_FREE_COUNT ? 1 : (burstCount <= BURST_HARD_COUNT ? 0.35 : 0);
        const eff = sameMult * burstMult;
        if (eff > 0) {
          const baseGain = hasPositiveEvents ? 24 : clamp(8 + posDeltaScore * 2.5, 8, 22);
          const hurtScale = stage === 'hurt' ? 0.5 : 1;
          const add = baseGain * factorValue * eff * hurtScale;
          progress = clamp(prev.progress + add, 0, 100);
          streak = prev.streak + 1;
          lastImproveAt = now;
          damage = Math.max(0, prev.damage - 3.5 * factorValue * eff);
          trustDebt = Math.max(0, prev.trustDebt - 5 * factorValue * eff);
          if (stage === 'hurt' && progress >= 25) {
            stage = 'rebuilding';
            since = now;
            reason = '没等到正式道歉，但持续的好表现让关系开始回温';
          } else if (stage === 'hurt') {
            reason = '还在受伤，善意先记着，信任没有立刻回来';
          } else if (stage === 'apologized') {
            stage = 'rebuilding';
            since = now;
            reason = '道歉之后看到了行动，关系进入重建，信任只一点点往回走';
          } else {
            reason = '持续改善中，裂痕在变浅，但信任还得慢慢攒';
          }
          if ((progress >= 100 && damage <= 15) || (progress >= 75 && damage <= 6 && trustDebt <= 8)) {
            stage = 'steady';
            since = now;
            reason = progress >= 100
              ? '持续行动把裂痕补上了，关系回到平稳'
              : '持续的克制和善意让关系自然回到平稳';
            progress = 0;
            damage = 0;
            trustDebt = 0;
            repeats = 0;
            streak = 0;
          }
          if (stage === 'steady') allowTrustRate = 1;
          else if (stage === 'rebuilding') allowTrustRate = Math.min(0.6, 0.3 * factorValue + 0.1 * Math.min(1, progress / 100));
          else allowTrustRate = 0;
        } else {
          allowTrustRate = 0;
          if (stage === 'hurt') reason = '还在受伤，信任没有立刻回来；太密的示好先不算数';
          else if (stage === 'apologized') reason = '道歉之后还没看到新的持续行动，信任先不恢复';
          else reason = '改善太密了，重复刷分不算数，关系按原来的节奏慢慢修';
        }
      }
    }
  }

  const bond = {};
  if (afterRaw.resetAt>0) bond.resetAt=afterRaw.resetAt;
  for (const key of BOND_KEYS) bond[key] = r2(clamp(A[key], 0, 100));
  if (A.trust > B.trust && allowTrustRate < 1) {
    const delta = A.trust - B.trust;
    bond.trust = r2(clamp(B.trust + delta * clamp(allowTrustRate, 0, 1), 0, 100));
  }
  bond.trust = r2(clamp(bond.trust - extraTrustPenalty, 0, 100));
  bond.comfort = r2(clamp(bond.comfort - extraComfortPenalty, 0, 100));
  bond.disappointment = r2(clamp(bond.disappointment + extraDisappointment, 0, 100));
  const bondAt = toTime(afterRaw.updatedAt, 0);
  bond.updatedAt = bondAt > 0 ? bondAt : now;
  bond.memories = cloneMemories(afterMemories);

  const nextEvents = prev.recentEvents.map((e) => ({ ...e }));
  for (const e of evs) nextEvents.push({ id: e.id.slice(0, 40), at: now });
  for (let i = 0; i < behaviorRecords; i += 1) nextEvents.push({ id: 'behavior', at: now });
  nextEvents.sort((a, b) => a.at - b.at);
  const keptEvents = nextEvents.filter((e) => e.at >= now - RECENT_EVENT_TTL_MS).slice(-RECENT_EVENT_MAX);

  const repair = {
    stage,
    reason: cleanReason(reason) || STAGE_REASON[stage],
    updatedAt: now,
    since,
    damage: r2(clamp(damage, 0, 100)),
    progress: r2(clamp(progress, 0, 100)),
    trustDebt: r2(clamp(trustDebt, 0, 100)),
    repeats,
    streak,
    lastConflictAt,
    apologyAt,
    lastImproveAt,
    factor: r2(factorValue),
    recentEvents: keptEvents
  };

  return { repair, bond };
}

/**
 * 给提示词用的中文修复提示；at 缺省取 repair.updatedAt 或当前时间，不修改入参。
 */
export function repairPrompt(repair, at) {
  const state = normalizeRepair(repair, at);
  const label = STAGE_LABEL[state.stage];
  let advice;
  if (state.stage === 'steady') {
    advice = '按平常的节奏相处，不翻旧账，也不要把道歉当成交换好感的筹码。';
  } else if (state.stage === 'hurt') {
    advice = '你受了委屈，可以平静说明边界，暂时保留信任。对方有正事依然认真帮忙。';
  } else if (state.stage === 'apologized') {
    advice = '你听到了道歉，可以缓和语气，信任还要看对方后续的行动。';
  } else {
    advice = '对方在持续改善，你可以慢慢恢复亲近，别反复翻旧账。';
  }
  let progressText = '';
  if (state.stage === 'rebuilding' || state.stage === 'apologized') {
    progressText = `当前重建进度约 ${Math.round(state.progress)}%。`;
  }
  return `【关系修复·${label}】${state.reason}。${progressText}${advice}`;
}

export default { normalizeRepair, advanceRepair, repairPrompt };
