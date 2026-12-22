function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function nonNegative(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

/**
 * 只读降级恢复时合并「磁盘旧快照」与「运行期内存态」：
 *  - 运行期存在的 key（新会话、重建会话、策略更新）一律以运行期为准；
 *  - tombstones（降级期间删除过的 key）抑制磁盘旧映射/旧策略复活；
 *  - resetAll（降级期间整表重置）时磁盘独有旧数据全部作废；
 *  - 其余磁盘独有旧映射保留；
 *  - workspaceEpoch 取较大值，其它顶层字段运行期优先。
 * 不修改入参，返回新对象。
 */
export function mergeRecoveredSessionState(runtime, disk, { tombstones = [], resetAll = false } = {}) {
  const rt = isPlainObject(runtime) ? runtime : {};
  const dk = isPlainObject(disk) ? disk : {};
  const runtimeSessions = isPlainObject(rt.sessions) ? rt.sessions : {};
  const runtimePolicies = isPlainObject(rt.sessionPolicies) ? rt.sessionPolicies : {};
  const diskSessions = isPlainObject(dk.sessions) ? dk.sessions : {};
  const diskPolicies = isPlainObject(dk.sessionPolicies) ? dk.sessionPolicies : {};
  const dead = tombstones instanceof Set
    ? tombstones
    : new Set(Array.isArray(tombstones) ? tombstones : []);

  const mergedSessions = {};
  const mergedPolicies = {};
  if (!resetAll) {
    for (const [key, value] of Object.entries(diskSessions)) {
      if (dead.has(key) || value === undefined) continue;
      if (runtimeSessions[key] === undefined) mergedSessions[key] = value;
    }
    for (const [key, value] of Object.entries(diskPolicies)) {
      if (dead.has(key) || value === undefined) continue;
      if (runtimeSessions[key] === undefined && runtimePolicies[key] === undefined) mergedPolicies[key] = value;
    }
  }
  for (const [key, value] of Object.entries(runtimeSessions)) {
    if (value !== undefined) mergedSessions[key] = value;
  }
  for (const [key, value] of Object.entries(runtimePolicies)) {
    if (value !== undefined) mergedPolicies[key] = value;
  }

  return {
    ...dk,
    ...rt,
    sessions: mergedSessions,
    sessionPolicies: mergedPolicies,
    workspaceEpoch: Math.max(nonNegative(rt.workspaceEpoch), nonNegative(dk.workspaceEpoch))
  };
}

/**
 * loadState / saveState 共用的严格结构校验。
 * 任何一条不合法都视为损坏：load 不覆盖磁盘，save 拒绝写盘。
 * 返回规范化后的新对象（不修改入参）。
 */
export function validateSessionState(parsed) {
  if (!isPlainObject(parsed)) return { ok: false, reason: '顶层不是对象' };
  if (!isPlainObject(parsed.sessions)) return { ok: false, reason: 'sessions 缺失或不是对象' };
  for (const [key, value] of Object.entries(parsed.sessions)) {
    if (typeof value !== 'string' || value.trim() === '') {
      return { ok: false, reason: `sessions["${key}"] 不是非空字符串` };
    }
  }
  if (parsed.sessionPolicies !== undefined) {
    if (!isPlainObject(parsed.sessionPolicies)) return { ok: false, reason: 'sessionPolicies 不是对象' };
    for (const [key, value] of Object.entries(parsed.sessionPolicies)) {
      if (typeof value !== 'string') return { ok: false, reason: `sessionPolicies["${key}"] 不是字符串` };
    }
  }
  if (parsed.workspaceEpoch !== undefined) {
    const epoch = parsed.workspaceEpoch;
    if (!Number.isSafeInteger(epoch) || epoch < 0) return { ok: false, reason: 'workspaceEpoch 不是非负数' };
  }
  return {
    ok: true,
    state: {
      ...parsed,
      sessions: { ...parsed.sessions },
      sessionPolicies: { ...(parsed.sessionPolicies ?? {}) }
    }
  };
}

/** 解析 sessions.json 文本；空文件等价空表，损坏/结构非法返回 ok:false。 */
export function parseSessionStateText(raw) {
  const text = typeof raw === 'string' ? raw : String(raw ?? '');
  const noBom = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (noBom.trim() === '') return { ok: true, state: { sessions: {}, sessionPolicies: {} } };
  let parsed;
  try {
    parsed = JSON.parse(noBom);
  } catch (error) {
    return { ok: false, reason: 'JSON 解析失败' };
  }
  return validateSessionState(parsed);
}
