import path from 'node:path';

/** DSH 的 cwd 必须是 state 目录的严格子目录。会话目录可能已被删除，只比较路径。 */
export function isWorkspaceStatePath(cwd, stateDir, {
  platform = process.platform,
  pathApi = platform === 'win32' ? path.win32 : path.posix
} = {}) {
  if (typeof cwd !== 'string' || !pathApi.isAbsolute(cwd)) return false;
  // relative 会解析 . 和 ..，Windows 下同时处理大小写、两种分隔符和不同盘符。
  const relative = pathApi.relative(stateDir, cwd);
  return relative !== '' && relative !== '..'
    && !relative.startsWith('..' + pathApi.sep) && !pathApi.isAbsolute(relative);
}

/** 先备份，再列出根会话，逐个停止并归档。部分失败时保留本地状态供重试。 */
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

  const localError = (code, error) => ({ ok: false, code, error, archivedCount, stoppedCount, candidates });
  try { bumpEpoch(); }
  catch (error) {
    log('清空工作区：代际推进失败：' + messageOf(error));
    return localError('epoch_failed', '远端已处理，本地代际推进失败，未清空本地状态');
  }
  try {
    if (clearLocal() === false) {
      return localError('local_save_failed', '远端已归档，内存已清空，本地保存失败。修复磁盘后再次点击只会重试保存，请勿重启');
    }
  } catch (error) {
    log('清空工作区：本地清理失败：' + messageOf(error));
    return localError('local_clear_failed', '远端已处理，本地清理未完成，请核对状态和备份');
  }
  return { ok: true, archivedCount, stoppedCount, candidates };
}
