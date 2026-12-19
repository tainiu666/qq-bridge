export function registerConfigRoutes(on, deps) {
  const {
    CONFIG_DOCS, configStore, cfg, isDeepStrictEqual, loadConfig, refreshAllDefaultWakeConfigsV2,
    reconcileSessionPolicies, socialV2, setSocialPaused, log
  } = deps;
  const restartOnly = new Set(['consolePort', 'consoleToken', 'snowluma', 'dsh', 'pricing']);
  const configuredDshBaseUrl = deps.configuredDshBaseUrl ?? cfg.dsh?.baseUrl;

  function pendingRestartKeys(normalized) {
    return [...restartOnly].filter(key => {
      if (key !== 'dsh' || !cfg.dsh || !normalized.dsh) return !isDeepStrictEqual(cfg[key], normalized[key]);
      // 自动发现只改变运行地址。启动配置和当前地址都可直接使用。
      const runtime = { ...cfg.dsh };
      const configured = { ...normalized.dsh };
      if (configured.baseUrl === configuredDshBaseUrl) runtime.baseUrl = configuredDshBaseUrl;
      if (!runtime.authTokenExplicit && !configured.authTokenExplicit) runtime.authToken = configured.authToken;
      return !isDeepStrictEqual(runtime, configured);
    });
  }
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
      const needRestart = pendingRestartKeys(loadConfig(snapshot.config, { startup: false }));
      sendJson({ ok: true, file: 'config.json', config: snapshot.config, revision: snapshot.revision, needRestart });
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
    if (next.socialV2?.paused !== undefined && typeof next.socialV2.paused !== 'boolean') {
      sendJson({ ok: false, error: 'socialV2.paused 必须是布尔值' }, 400);
      return;
    }
    const keys = [...new Set([...Object.keys(previous), ...Object.keys(next)])];
    const changed = keys.filter(key => !isDeepStrictEqual(previous[key], next[key]));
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
    // 仅在内存中保留动态会话设置，避免把临时覆盖值写进其他配置的保存请求。
    if (normalized.socialV2 && cfg.socialV2?.wakeConfigs &&
        isDeepStrictEqual(next.socialV2?.wakeConfigs, previous.socialV2?.wakeConfigs)) {
      normalized.socialV2.wakeConfigs = cfg.socialV2.wakeConfigs;
    }
    const paused = next.socialV2?.paused;
    const keepTemporaryPause = socialV2?.activityPersisted === false && paused === previous.socialV2?.paused;
    if (normalized.socialV2 && socialV2 && (paused === undefined || keepTemporaryPause)) {
      normalized.socialV2.paused = socialV2.paused;
    }
    const applied = keys.filter(key => !restartOnly.has(key) && (key !== 'ownerQQ' || changed.includes(key))
      && !isDeepStrictEqual(cfg[key], normalized[key]));
    for (const key of applied) {
      if (Object.hasOwn(normalized, key)) {
        Object.defineProperty(cfg, key, { value: normalized[key], writable: true, enumerable: true, configurable: true });
      } else {
        delete cfg[key];
      }
    }
    if (socialV2 && typeof paused === 'boolean' && !keepTemporaryPause) {
      if (socialV2.paused !== paused) setSocialPaused(paused);
      socialV2.activityPersisted = true;
    }
    if (applied.includes('role')) deps.updateRoleLimit(cfg.role?.maxInjectChars);
    if (applied.includes('socialV2')) refreshAllDefaultWakeConfigsV2();
    if (applied.some(key => ['allow', 'deny', 'ownerQQ', 'allowAllWhenEmpty', 'agentPreset', 'socialV2'].includes(key))) {
      reconcileSessionPolicies();
    }
    const added = changed.filter(key => !Object.hasOwn(previous, key));
    const removed = changed.filter(key => !Object.hasOwn(next, key)).length;
    const needRestart = pendingRestartKeys(normalized);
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
