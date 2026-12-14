import path from 'node:path';

/**
 * 清空 QQ 聊天工作区的流程。
 *
 * 所有外部动作通过依赖注入提供，模块本身不读取全局配置，也不直接修改桥接状态。
 * 这让失败回滚和部分成功结果可以在没有 DSH 或 QQ 的情况下稳定验证。
 */
export function isWorkspaceStatePath(cwd, stateDir, { pathApi = path, platform = process.platform } = {}) {
  if (cwd == null || String(cwd).trim() === '') return false;
  const normalizedState = pathApi.resolve(stateDir);
  const normalizedCwd = pathApi.resolve(pathApi.normalize(String(cwd).replace(/\//g, pathApi.sep)));
  const relative = pathApi.relative(normalizedState, normalizedCwd);
  if (!relative || relative === '..' || relative.startsWith('..' + pathApi.sep) || pathApi.isAbsolute(relative)) return false;
  return platform !== 'win32' || relative.toLowerCase() !== '..';
}

export async function runWorkspaceReset({
  api,
  unwrap,
  withTimeout,
  timeoutMs,
  isUnderState,
  backup,
  clearLocal,
  bumpEpoch,
  log = () => {}
} = {}) {
  const messageOf = (error) => String((error && error.message) || error || '未知错误').slice(0, 200);

  try {
    await backup();
  } catch (error) {
    return { ok: false, code: 'backup_failed', error: '工作区状态备份失败，未清空任何会话：' + messageOf(error) };
  }

  let list = null;
  try {
    list = unwrap(await withTimeout(api.sessions.list({}), timeoutMs, 'sessions.list'), 'session.list');
  } catch (error) {
    return { ok: false, code: 'list_failed', error: '读取 DSH 会话列表失败，未清空任何会话：' + messageOf(error) };
  }
  if (!list || !Array.isArray(list.items)) {
    return { ok: false, code: 'list_invalid', error: 'DSH 会话列表结构异常（缺 items），未清空任何会话' };
  }

  const failures = [];
  let archivedCount = 0;
  let stoppedCount = 0;
  let candidates = 0;
  for (const item of list.items) {
    if (!item || typeof item !== 'object') continue;
    if (item.origin === 'subagent' || item.parentSessionId) continue;
    if (!isUnderState(item.cwd)) continue;
    candidates += 1;
    const sessionId = String(item.sessionId || '');
    if (!sessionId) {
      failures.push({ sessionId: '', stage: 'stop', error: '会话缺少 sessionId' });
      continue;
    }
    try {
      await withTimeout(api.stopSessionWork(sessionId), timeoutMs, 'stopSessionWork');
      stoppedCount += 1;
    } catch (error) {
      failures.push({ sessionId, stage: 'stop', error: messageOf(error) });
      continue;
    }
    try {
      unwrap(await withTimeout(api.workspace.archiveSession({ sessionId }), timeoutMs, 'archiveSession'), 'archiveSession');
      archivedCount += 1;
    } catch (error) {
      failures.push({ sessionId, stage: 'archive', error: messageOf(error) });
    }
  }

  if (failures.length) {
    const touch = failures.slice(0, 5)
      .map((f) => f.sessionId + '(' + (f.stage === 'stop' ? '停止失败' : '归档失败') + ')')
      .join('、');
    return {
      ok: false,
      code: 'partial_failure',
      error: failures.length + ' 个会话没能停止或归档（' + touch + (failures.length > 5 ? ' 等' : '') + '），本地映射、令牌与日志保持不变',
      archivedCount,
      stoppedCount,
      candidates,
      failures: failures.slice(0, 20)
    };
  }

  try { bumpEpoch(); } catch (error) { log('清空工作区：代际推进失败（继续清理本地）：' + messageOf(error)); }
  clearLocal();
  return { ok: true, archivedCount, stoppedCount, candidates };
}
