// 同一进程只有一个退出流程。信号和控制台重启都先保存，再把锁交给守护进程。
// 正常退出时对异步存盘的等待有上限：超时会记录并回调，不静默吞掉，也不重复退出。
export const ASYNC_FLUSH_WAIT_MS = 5_000;

export function createBridgeLifecycle({
  process, log, flushEmotionStore, flushAsyncWrites, saveState, releaseLock, traceExit,
  flushTimeoutMs = ASYNC_FLUSH_WAIT_MS, onFlushTimeout,
  setTimeout: scheduleTimeout = setTimeout, clearTimeout: cancelTimeout = clearTimeout,
}) {
  let stopping = false;
  let shutdownPromise = null;
  let shutdownReason = null;
  let finished = false;
  let timedOut = false;
  let saveGroupState;
  const timeoutMs = Number.isFinite(flushTimeoutMs) && flushTimeoutMs >= 0
    ? Math.floor(flushTimeoutMs)
    : ASYNC_FLUSH_WAIT_MS;

  function safely(run, failure) {
    try { run(); }
    catch (error) {
      try { log(failure, error?.message ?? error); } catch {}
    }
  }

  // 等 flushAsyncWrites 落定或超时，谁先到算谁；flush 结束后一定清掉计时器。
  function waitForFlush(prefix) {
    return new Promise(resolve => {
      let settled = false;
      let timer = null;
      const settle = outcome => {
        if (settled) return;
        settled = true;
        if (timer !== null) {
          try { cancelTimeout(timer); } catch {}
          timer = null;
        }
        resolve(outcome);
      };
      try {
        timer = scheduleTimeout(() => { timer = null; settle('timeout'); }, timeoutMs);
      } catch (error) {
        safely(() => log(prefix + '注册异步存盘超时计时器失败，按超时处理:', error?.message ?? error), '退出日志写入失败');
        settle('timeout');
      }
      Promise.resolve().then(flushAsyncWrites).then(
        result => {
          if (result?.ok === false) {
            safely(() => log(prefix + '异步写入未确认文件数', result.unconfirmedFiles), '退出日志写入失败');
            settle('failed');
          } else settle('flushed');
        },
        error => {
          safely(() => log(prefix + '等待异步写入失败:', error?.message ?? error), '退出日志写入失败');
          settle('failed');
        },
      );
    });
  }

  function shutdown(reason) {
    if (stopping) return shutdownPromise;
    stopping = true;
    shutdownReason = reason;
    const prefix = reason === 'restart' ? '重启前' : '退出前';
    if (reason === 'SIGINT') safely(() => log('退出中…'), '退出日志写入失败');
    if (reason !== 'fatal') safely(flushEmotionStore, prefix + '保存情绪状态失败:');
    safely(saveState, prefix + '保存会话映射失败:');
    if (reason !== 'fatal' && saveGroupState) safely(saveGroupState, prefix + '保存二代会话状态失败:');
    const finish = () => {
      if (finished) return;
      finished = true;
      safely(releaseLock, '释放桥接锁失败:');
      process.exit(reason === 'fatal' ? 1 : 0);
    };
    if (!flushAsyncWrites || reason === 'fatal') {
      finish();
      return shutdownPromise;
    }
    shutdownPromise = waitForFlush(prefix).then(outcome => {
      if (outcome === 'timeout') {
        timedOut = true;
        safely(
          () => log(prefix + '等待异步存盘超时（' + timeoutMs + 'ms），可能有数据未落盘，继续退出'),
          '退出日志写入失败',
        );
        if (onFlushTimeout) {
          try { onFlushTimeout({ reason, timeoutMs, exitCode: reason === 'fatal' ? 1 : 0 }); }
          catch (error) { safely(() => log(prefix + '异步存盘超时回调失败:', error?.message ?? error), '超时日志写入失败'); }
        }
      }
      finish();
    });
    return shutdownPromise;
  }

  function listen() {
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('unhandledRejection', error => log('未处理异常:', error?.stack ?? error?.message ?? error));
    process.on('uncaughtException', error => {
      const stack = String(error?.stack ?? '');
      const message = String(error?.message ?? '');
      // SnowLuma 重载时 undici 偶发空消息的关闭异常，交由 SDK 自动重连。
      if (!message && /undici|#onSocketClose/i.test(stack)) {
        try { log('忽略 socket 关闭期异常（不退出）:', stack.split('\n').slice(0, 2).join(' | ')); } catch {}
        return;
      }
      try { log('致命异常（进程即将退出）:', stack || message || error); } catch {}
      shutdown('fatal');
    });
    process.on('exit', code => {
      try { traceExit(code); } catch {}
      // 启动失败、直接退出以及正常释放时发生错误的兜底。releaseLock 会核对 PID。
      try { releaseLock(); } catch {}
    });
  }

  return {
    listen,
    // 群聊存储在 main 内加载完成后才可保存，避免启动中断时写入空状态。
    setGroupSaver(save) { saveGroupState = save; },
    restart() { return shutdown('restart'); },
    getShutdownState() {
      return { stopping, finished, timedOut, reason: shutdownReason, timeoutMs };
    },
  };
}
