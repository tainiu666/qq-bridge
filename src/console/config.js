export function registerConfigRoutes(on, deps) {
  const {
    CONFIG_DOCS, configStore, cfg, isDeepStrictEqual, loadConfig, refreshAllDefaultWakeConfigsV2,
    reconcileSessionPolicies, log
  } = deps;
  const pendingRestartConfig = new Map();
  // ── 整份 config.json 的读取 / 保存（2026-11-12，爸爸要「web 设置页能看到全部设置」）──
  // 目的：控制台里有专门 UI 的设置只有那几个，剩下的（阈值、超时、媒体上限、唤醒参数、
  // 定价、主动机会、语音克隆参数……）以前只能手动开文件改。这里给一个权威入口：
  // 读整份、看全量、原子保存，保存后原地同步到运行时 cfg（不整体替换对象，避免闭包拿旧值）。
  // 配置项中文说明（每个键是做什么的），前端「全部设置」右侧说明栏用。

  on('GET', '/api/config/docs', ({ sendJson }) => {
    sendJson({ ok: true, docs: CONFIG_DOCS });
  });

  on('GET', '/api/config/raw', ({ sendJson }) => {
    try {
      // config 与 revision 必须来自同一次读取快照，否则可能把新版本号配给旧配置。
      const snapshot = configStore.snapshot();
      sendJson({ ok: true, file: 'config.json', config: snapshot.config, revision: snapshot.revision, needRestart: [...pendingRestartConfig.keys()] });
    } catch (error) {
      sendJson({ ok: false, error: String(error?.message ?? error) }, 500);
    }
  });

  on('POST', '/api/config/raw', async ({ readBody, sendJson }) => {
    const body = await readBody();
    // 乐观锁：控制台带上次 GET 拿到的 revision 回来。不匹配说明别处已经改过盘上的配置，
    // 这时绝不写盘（否则把别人的改动覆盖掉）、也不改运行时，只让前端重新读取再保存。
    // 旧调用不带 revision，行为与以前完全一致；任何错误响应都不回显配置内容或令牌。
    const sentRevision = typeof body?.revision === 'string' ? body.revision.trim() : '';
    // 冲突判定与下面写盘前的 previous 用**同一份**快照：版本号与配置必须能对上。
    const disk = configStore.snapshot();
    if (sentRevision && sentRevision !== disk.revision) {
      sendJson({
        ok: false,
        code: 'config_conflict',
        error: '配置已被其他改动更新，请重新读取后再保存',
        revision: disk.revision
      }, 409);
      return;
    }
    const next = body?.config;
    if (!next || typeof next !== 'object' || Array.isArray(next)) {
      sendJson({ ok: false, error: 'config 必须是 JSON 对象' }, 400);
      return;
    }
    const previous = disk.config;
    const required = ['dsh', 'allow', 'socialV2'];
    const records = [...required, 'snowluma', 'deny', 'ignore', 'role', 'social', 'slang', 'security'];
    const invalid = records.filter((key) => {
      const value = next[key];
      if (value === undefined) return required.includes(key) && Object.hasOwn(previous, key);
      return !value || typeof value !== 'object' || Array.isArray(value);
    });
    if (invalid.length || !Object.keys(next).length) {
      sendJson({ ok: false, error: `配置段必须是 JSON 对象，且需保留原有的关键段：${invalid.join('、') || required.join('、')}` }, 400);
      return;
    }
    if (next.consolePort != null && (!Number.isInteger(next.consolePort) || next.consolePort < 0 || next.consolePort > 65535 ||
        (next.consolePort === 0 && previous.consolePort !== 0 && cfg.consolePort !== 0))) {
      sendJson({ ok: false, error: 'consolePort 必须是 1 到 65535 之间的整数' }, 400);
      return;
    }
    const changed = [...new Set([...Object.keys(previous), ...Object.keys(next)])]
      .filter(key => !isDeepStrictEqual(previous[key], next[key]));
    const restartOnly = new Set(['consolePort', 'consoleToken', 'snowluma', 'dsh', 'pricing']);
    let normalized;
    try {
      normalized = loadConfig(next, { startup: false });
      if (changed.length) {
        configStore.backup();
        configStore.write(next);
      }
    } catch (error) {
      sendJson({ ok: false, error: `写入失败：${error?.message ?? error}` }, 500);
      return;
    }
    for (const key of changed) {
      if (restartOnly.has(key)) {
        if (!pendingRestartConfig.has(key)) pendingRestartConfig.set(key, previous[key]);
        if (isDeepStrictEqual(pendingRestartConfig.get(key), next[key])) pendingRestartConfig.delete(key);
      } else if (Object.hasOwn(normalized, key)) {
        Object.defineProperty(cfg, key, { value: normalized[key], writable: true, enumerable: true, configurable: true });
      } else {
        delete cfg[key];
      }
    }
    if (changed.includes('role')) deps.updateRoleLimit(cfg.role?.maxInjectChars);
    if (changed.includes('socialV2')) refreshAllDefaultWakeConfigsV2();
    if (changed.some(key => ['allow', 'deny', 'ownerQQ', 'allowAllWhenEmpty', 'agentPreset', 'socialV2'].includes(key))) {
      reconcileSessionPolicies();
    }
    const added = changed.filter(key => !Object.hasOwn(previous, key));
    const removed = changed.filter(key => !Object.hasOwn(next, key)).length;
    const needRestart = [...pendingRestartConfig.keys()];
    log(`[config] 控制台保存整份 config.json（新增 ${added.length} 项，移除 ${removed} 项）`);
    sendJson({
      ok: true,
      // 保存成功后回新的 revision：前端直接拿它做下一次保存的乐观锁基准。
      revision: configStore.snapshot().revision,
      added,
      removed,
      needRestart,
      note: needRestart.length
        ? `已写入。重启桥接后生效的字段：${needRestart.join('、')}`
        : '已写入并同步到运行时'
    });
  });
}
