// 同一进程只有一个退出流程。信号和控制台重启都先保存，再把锁交给守护进程。
export function createBridgeLifecycle({ process, log, flushEmotionStore, flushAsyncWrites, saveState, releaseLock, traceExit }) {
  let stopping = false;
  let saveGroupState;

  function safely(run, failure) {
    try { run(); }
    catch (error) {
      try { log(failure, error?.message ?? error); } catch {}
    }
  }

  function shutdown(reason) {
    if (stopping) return;
    stopping = true;
    const prefix = reason === 'restart' ? '重启前' : '退出前';
    if (reason === 'SIGINT') safely(() => log('退出中…'), '退出日志写入失败');
    if (reason !== 'fatal') safely(flushEmotionStore, prefix + '保存情绪状态失败:');
    safely(saveState, prefix + '保存会话映射失败:');
    if (reason !== 'fatal' && saveGroupState) safely(saveGroupState, prefix + '保存二代会话状态失败:');
    const finish = () => {
      safely(releaseLock, '释放桥接锁失败:');
      process.exit(reason === 'fatal' ? 1 : 0);
    };
    if (!flushAsyncWrites || reason === 'fatal') return finish();
    return Promise.resolve().then(flushAsyncWrites).catch(error => {
      safely(() => log(prefix + '等待异步写入失败:', error?.message ?? error), '退出日志写入失败');
    }).finally(finish);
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
  };
}
