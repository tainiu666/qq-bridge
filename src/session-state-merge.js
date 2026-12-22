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
