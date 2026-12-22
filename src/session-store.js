import { mergeRecoveredSessionState, parseSessionStateText, validateSessionState } from './session-state-merge.js';

export function createSessionStore({ fs, STATE_FILE, atomicWriteJson, log, getState, setState }) {
  // sessions.json 读不动/读坏时必须**大声失败**，不能静默回落成空映射：
  // 那会让每个 QQ 会话都拿到一个全新的 DSH 会话（上下文全丢），而紧接着的
  // saveState() 会把这份空映射原子写回磁盘 —— 一次截断/占用/写满就变成永久丢失。
  // 与表情库、黑话库一样走「只读不写」降级：保留原文件，等人来处理。
  let stateWritable = true;
  const degradedDeletedSessionKeys = new Set();
  let degradedResetAll = false;
  function loadState() {
    let raw;
    try {
      raw = fs.readFileSync(STATE_FILE, 'utf8');
    } catch (error) {
      setState({ sessions: {}, sessionPolicies: {} });
      if (error?.code !== 'ENOENT') {
        stateWritable = false;
        log(`⚠️ sessions.json 读取失败，已降级为「只读不写」（不会覆盖原文件）：${error?.message ?? error}`);
        return false;
      }
      return true;
    }
    const parsed = parseSessionStateText(raw);
    if (!parsed.ok) {
      setState({ sessions: {}, sessionPolicies: {} });
      stateWritable = false;
      log('⚠️ sessions.json 内容损坏或结构非法，已降级为「只读不写」（不会覆盖原文件，请先备份再修复）：' + parsed.reason);
      return false;
    }
    setState(parsed.state);
    return true;
  }

  let stateReadRetryAt = 0;
  /** 返回 true 表示本次已成功落盘；false 表示只读降级、结构非法或写盘失败（磁盘原文件未被覆盖）。 */
  function saveState() {
    if (!stateWritable) {
      // 只读降级期间每分钟试着重读一次，读得动就与运行期内存态合并后解除降级。
      if (Date.now() < stateReadRetryAt) return false;
      stateReadRetryAt = Date.now() + 60000;
      try {
        const raw = fs.readFileSync(STATE_FILE, 'utf8');
        const parsed = parseSessionStateText(raw);
        if (parsed.ok) {
          setState(mergeRecoveredSessionState(getState(), parsed.state, {
            tombstones: degradedDeletedSessionKeys, resetAll: degradedResetAll
          }));
          degradedDeletedSessionKeys.clear();
          degradedResetAll = false;
          stateWritable = true;
          log('✅ sessions.json 已恢复可写（只读降级解除）');
        } else {
          log('⚠️ sessions.json 仍损坏/结构非法，保持只读：' + parsed.reason);
        }
      } catch { /* 还没修好，下一分钟再试 */ }
      if (!stateWritable) return false;
    }
    const checked = validateSessionState(getState());
    if (!checked.ok) {
      log('⚠️ sessions.json 内存态结构非法，拒绝写盘：' + checked.reason);
      return false;
    }
    try {
      atomicWriteJson(STATE_FILE, checked.state);
      return true;
    } catch (error) {
      log('⚠️ sessions.json 落盘失败（内存映射保留，稍后重试）：' + (error?.message ?? error));
      return false;
    }
  }

  return {
    loadState, saveState,
    get writable() { return stateWritable; },
    forget(key) { if (!stateWritable) degradedDeletedSessionKeys.add(key); },
    reset() { if (!stateWritable) degradedResetAll = true; },
  };
}
