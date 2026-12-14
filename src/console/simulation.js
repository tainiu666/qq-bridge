export function registerSimulationRoutes(on, deps) {
  const {
    cfg, configStore, deepMergeDefaults, SOCIAL_TOOL_DEFAULTS, normalizeSocialToolFlags, socialV2,
    refreshAllDefaultWakeConfigsV2, log, persistConfigSettings, clearAllSocialV2Timers, setupSleepTimerV2,
    scheduleProactiveCheckV2, saveSocialV2State
  } = deps;

  function prepareSettings(file, body) {
    // current 必须是「当前**生效**的 socialV2」，而不是文件里恰好写着的那一份。
    //
    // config.json 里没有 socialV2 段（或该段不是普通对象）时，旧写法 current={} 会让下面所有
    // `current.xxx ?? 默认` 的兜底全部落空，并把只剩本次提交字段的段落盘。最危险的一处是工具开关
    // 归一化：`typeof merged.tools[k] !== 'boolean'` 时写的是 `current.tools?.[k] !== false` ——
    // current 为空 → undefined !== false → true，于是**一次控制台保存就把默认关闭的
    // setStickerRemark / sendVoice 静默打开**（它们默认 false 是有意的：一个是风险操作，
    // 一个是需要先准备语音库的强表达）。cfg.socialV2 是「文件 + 默认值」深度合并后的运行时配置，
    // 用它兜底才和真正生效的设置一致（也就不会再出现"文件里没有 → 保存一次就变了"）。
    const fileV2 = (file.socialV2 && typeof file.socialV2 === 'object' && !Array.isArray(file.socialV2))
      ? file.socialV2
      : null;
    const current = deepMergeDefaults(cfg.socialV2 ?? {}, fileV2);
    const merged = { ...(fileV2 ?? current), ...body };
    // 子对象必须是非 null 对象；null/数组/基本类型会覆盖默认值导致工具开关被绕过，这里直接保留当前值。
    for (const sub of ['tools', 'wake', 'send', 'wait', 'proactive', 'sticker', 'feedback', 'context', 'voice']) {
      if (body[sub] !== undefined && (body[sub] === null || typeof body[sub] !== 'object' || Array.isArray(body[sub]))) {
        merged[sub] = current[sub] ?? {};
      }
    }
    // 可执行文件位置只接受本机配置/环境变量，HTTP 配置接口不能更换运行的程序。
    if (body.voice && typeof body.voice === 'object' && !Array.isArray(body.voice)) {
      if (Object.prototype.hasOwnProperty.call(body.voice, 'ffmpegPath')) {
        return { error: 'ffmpegPath 只能在本机 config.json 或 FFMPEG_PATH 中配置' };
      }
      const currentVoice = cfg.socialV2?.voice ?? {};
      merged.voice = { ...currentVoice, ...body.voice, ffmpegPath: currentVoice.ffmpegPath ?? '' };
    }
    if (merged.autoReplyCheckMs !== undefined) {
      const n = Number(merged.autoReplyCheckMs);
      merged.autoReplyCheckMs = Number.isFinite(n) ? Math.max(1000, Math.round(n)) : (current.autoReplyCheckMs ?? 30000);
    }
    if (body.tools && typeof body.tools === 'object' && !Array.isArray(body.tools)) {
      for (const [flag, value] of Object.entries(body.tools)) {
        if (Object.hasOwn(SOCIAL_TOOL_DEFAULTS, flag) && typeof value !== 'boolean') {
          return { error: `工具开关 ${flag} 必须是布尔值` };
        }
      }
      merged.tools = normalizeSocialToolFlags({ ...current.tools, ...body.tools });
    }
    // wake：数值与字符串数组归一化
    if (body.wake && typeof body.wake === 'object') {
      merged.wake = { ...(current.wake ?? {}), ...body.wake };
      for (const k of ['sleepMinMs', 'sleepMaxMs', 'recommendedSleepMinMs', 'recommendedSleepMaxMs', 'recommendedProbability', 'batchWindowMs', 'maxWakePerMinute', 'maxWakePerHour', 'noActionLimit', 'maxWakeConfigReminders', 'preSleepWaitMs']) {
        if (merged.wake[k] !== undefined) {
          const n = Number(merged.wake[k]);
          merged.wake[k] = Number.isFinite(n) ? n : current.wake?.[k] ?? 0;
          // 毫秒/次数类字段统一非负取整；概率字段单独 clamp。
          if (k !== 'recommendedProbability') merged.wake[k] = Math.max(0, Math.round(merged.wake[k]));
        }
      }
      if (merged.wake.recommendedProbability !== undefined) merged.wake.recommendedProbability = Math.min(1, Math.max(0, Number(merged.wake.recommendedProbability) || 0));
      if (merged.wake.preSleepWaitEnabled !== undefined) merged.wake.preSleepWaitEnabled = merged.wake.preSleepWaitEnabled === true;
      if (merged.wake.recommendedDefaultInfinite !== undefined) merged.wake.recommendedDefaultInfinite = merged.wake.recommendedDefaultInfinite === true;
      if (merged.wake.recommendedPoke !== undefined) merged.wake.recommendedPoke = merged.wake.recommendedPoke === true;
      if (merged.wake.recommendedKeywords !== undefined) {
        merged.wake.recommendedKeywords = (Array.isArray(merged.wake.recommendedKeywords) ? merged.wake.recommendedKeywords : String(merged.wake.recommendedKeywords).split(/[,，\s]+/)).map(String).filter(Boolean);
      }
      if (merged.wake.defaultMode !== 'active') merged.wake.defaultMode = 'diving';
      if (merged.wake.recommendedHint !== undefined) merged.wake.recommendedHint = String(merged.wake.recommendedHint ?? '');
    }
    // send：数值归一化
    if (body.send && typeof body.send === 'object') {
      merged.send = { ...(current.send ?? {}), ...body.send };
      for (const k of ['burstMaxMessages', 'burstIntervalMinMs', 'burstIntervalMaxMs', 'longGapProbability', 'longGapMinMs', 'longGapMaxMs', 'maxSendPerMinute', 'maxSendPerHour', 'maxMessageChars', 'maxGapMs', 'gapBaseMs', 'gapPerCharMs']) {
        if (merged.send[k] !== undefined) {
          const n = Number(merged.send[k]);
          merged.send[k] = Number.isFinite(n) ? n : current.send?.[k] ?? 0;
          // 次数/毫秒/字符数统一非负取整；概率字段单独 clamp。
          if (k !== 'longGapProbability') merged.send[k] = Math.max(0, Math.round(merged.send[k]));
        }
      }
      if (merged.send.longGapProbability !== undefined) merged.send.longGapProbability = Math.min(1, Math.max(0, Number(merged.send.longGapProbability) || 0));
      if (merged.send.burstEnabled !== undefined) merged.send.burstEnabled = merged.send.burstEnabled === true;
      if (merged.send.recommendedHint !== undefined) merged.send.recommendedHint = String(merged.send.recommendedHint ?? '');
    }
    // wait：数值归一化
    if (body.wait && typeof body.wait === 'object') {
      merged.wait = { ...(current.wait ?? {}), ...body.wait };
      for (const k of ['defaultMs', 'minMs', 'maxMs', 'defaultQuietMs', 'minQuietAfterNewMs']) {
        if (merged.wait[k] !== undefined) {
          const n = Number(merged.wait[k]);
          merged.wait[k] = Number.isFinite(n) ? Math.max(0, Math.round(n)) : current.wait?.[k] ?? 5000;
        }
      }
    }
    // proactive：主动机会参数
    if (body.proactive && typeof body.proactive === 'object') {
      merged.proactive = { ...(current.proactive ?? {}), ...body.proactive };
      for (const k of ['checkIntervalMinMs', 'checkIntervalMaxMs', 'idleThresholdMs', 'probability']) {
        if (merged.proactive[k] !== undefined) {
          const n = Number(merged.proactive[k]);
          merged.proactive[k] = Number.isFinite(n) ? n : current.proactive?.[k] ?? 0;
          // 毫秒类字段统一非负取整；概率字段单独 clamp。
          if (k !== 'probability') merged.proactive[k] = Math.max(0, Math.round(merged.proactive[k]));
        }
      }
      if (merged.proactive.enabled !== undefined) merged.proactive.enabled = merged.proactive.enabled === true;
      if (merged.proactive.probability !== undefined) merged.proactive.probability = Math.min(1, Math.max(0, Number(merged.proactive.probability) || 0));
    }
    // sticker：表情包体系参数归一化
    if (body.sticker && typeof body.sticker === 'object') {
      merged.sticker = { ...(current.sticker ?? {}), ...body.sticker };
      if (merged.sticker.enabled !== undefined) merged.sticker.enabled = merged.sticker.enabled === true;
      for (const k of ['syncTtlMs', 'maxListCount', 'promptMaxStickers']) {
        if (merged.sticker[k] !== undefined) {
          const n = Number(merged.sticker[k]);
          merged.sticker[k] = Number.isFinite(n) ? Math.max(0, Math.round(n)) : current.sticker?.[k] ?? 0;
        }
      }
      if (merged.sticker.maxListCount !== undefined) merged.sticker.maxListCount = Math.min(500, Math.max(1, merged.sticker.maxListCount));
      if (merged.sticker.promptMaxStickers !== undefined) merged.sticker.promptMaxStickers = Math.min(30, Math.max(1, merged.sticker.promptMaxStickers));
      if (merged.sticker.includeInPrompt !== undefined) merged.sticker.includeInPrompt = merged.sticker.includeInPrompt === true;
      if (body.sticker.collect && typeof body.sticker.collect === 'object') {
        merged.sticker.collect = { ...(current.sticker?.collect ?? {}), ...body.sticker.collect };
        if (merged.sticker.collect.enabled !== undefined) merged.sticker.collect.enabled = merged.sticker.collect.enabled === true;
        for (const k of ['maxPerMinute', 'maxPerHour', 'maxRemarkChars']) {
          if (merged.sticker.collect[k] !== undefined) {
            const n = Number(merged.sticker.collect[k]);
            merged.sticker.collect[k] = Number.isFinite(n) ? Math.max(0, Math.round(n)) : current.sticker?.collect?.[k] ?? 0;
          }
        }
      }
    }
    // feedback：数值/布尔归一化
    if (body.feedback && typeof body.feedback === 'object') {
      merged.feedback = { ...(current.feedback ?? {}), ...body.feedback };
      if (merged.feedback.maxLength !== undefined) {
        const n = Number(merged.feedback.maxLength);
        merged.feedback.maxLength = Number.isFinite(n) ? Math.max(1, Math.round(n)) : current.feedback?.maxLength ?? 500;
      }
      if (merged.feedback.notifyOwnerOnError !== undefined) merged.feedback.notifyOwnerOnError = merged.feedback.notifyOwnerOnError === true;
    }
    // context：数值归一化
    if (body.context && typeof body.context === 'object') {
      merged.context = { ...(current.context ?? {}), ...body.context };
      for (const k of ['recentLimit', 'unreadLimit', 'contextWindow']) {
        if (merged.context[k] !== undefined) {
          const n = Number(merged.context[k]);
          merged.context[k] = Number.isFinite(n) ? Math.max(1, Math.round(n)) : current.context?.[k] ?? 20;
        }
      }
      for (const [name, fallback, min, max] of [['wakeMessageLimit', 12, 1, 100], ['wakeRecentLimit', 4, 0, 20], ['wakeMaxChars', 6000, 500, 20000]]) {
        const n = Number(merged.context[name] ?? fallback);
        merged.context[name] = Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
      }
      if (merged.context.inlineWakeMessages !== undefined) merged.context.inlineWakeMessages = merged.context.inlineWakeMessages === true;
    }
    if (merged.enabled !== undefined) merged.enabled = merged.enabled === true;
    if (merged.provideRecommendations !== undefined) merged.provideRecommendations = merged.provideRecommendations === true;
    if (merged.agentPreset !== undefined) merged.agentPreset = String(merged.agentPreset ?? '');
    return { merged };
  }

  on('GET', '/api/socialV2/config', ({ sendJson }) => {
    sendJson({ ok: true, config: cfg.socialV2 ?? {} });
  });

  on('POST', '/api/socialV2/config', async ({ readBody, sendJson }) => {
    const body = await readBody();
    const file = configStore.read();
    const { merged, error } = prepareSettings(file, body);
    if (error) { sendJson({ ok: false, error }, 400); return; }
    // 【2026-11-12】别整体替换：控制台提交的 merged 里没有 wakeConfigs / paused 这类
    // 「设置类」新字段，直接覆盖等于把它们从磁盘上抹掉（改了重启又还原就是这个原因）。
    // 先把磁盘上那份摊开，再盖上本次提交的字段。
    file.socialV2 = { ...(file.socialV2 && typeof file.socialV2 === 'object' && !Array.isArray(file.socialV2) ? file.socialV2 : {}), ...merged };
    configStore.write(file);
    const previousWake = cfg.socialV2?.wake ?? {};
    cfg.socialV2 = deepMergeDefaults(cfg.socialV2 ?? {}, merged);
    if (socialV2.activityPersisted === false) cfg.socialV2.paused = socialV2.paused;
    // 仅当“会影响默认唤醒配置”的字段变化时，才同步到仍使用默认配置的现有会话。
    // 避免只改发送/等待/工具开关时，意外重置正在等待的潜水/唤醒计划。
    const WAKE_DEFAULT_KEYS = [
      'defaultMode', 'recommendedDefaultInfinite',
      'recommendedSleepMinMs', 'recommendedSleepMaxMs',
      'recommendedProbability', 'recommendedKeywords',
      'recommendedAtMention', 'recommendedNameMention', 'recommendedQuestion', 'recommendedPoke',
      'sleepMinMs', 'sleepMaxMs', 'batchWindowMs'
    ];
    const changedKeys = WAKE_DEFAULT_KEYS.filter(name =>
      JSON.stringify(previousWake[name]) !== JSON.stringify(cfg.socialV2.wake?.[name]));
    if (changedKeys.length) {
      const resetDeadline = changedKeys.some(name => ['recommendedDefaultInfinite', 'recommendedSleepMinMs',
        'recommendedSleepMaxMs', 'sleepMinMs', 'sleepMaxMs'].includes(name));
      refreshAllDefaultWakeConfigsV2(resetDeadline);
    }
    log('控制台：二代仿真配置已更新');
    sendJson({ ok: true, config: cfg.socialV2 });
  });

  on('GET', '/api/socialV2/activity', ({ sendJson }) => {
    sendJson({ ok: true, paused: socialV2.paused, persisted: socialV2.activityPersisted });
  });

  on('POST', '/api/socialV2/activity', async ({ readBody, sendJson }) => {
    const body = await readBody();
    const paused = body.paused === true;
    socialV2.paused = paused;
    // 【2026-11-12】暂停开关落进 config.json（config 是权威，state 那份是镜像）。
    cfg.socialV2 = cfg.socialV2 ?? {};
    cfg.socialV2.paused = paused;
    socialV2.activityPersisted = persistConfigSettings((file) => {
      if (Array.isArray(file.socialV2)) throw new Error('二代配置格式错误');
      file.socialV2 = file.socialV2 ?? {};
      file.socialV2.paused = paused;
    }, '暂停开关');
    if (paused) {
      clearAllSocialV2Timers();
      log('控制台：二代 AI 已暂停（唤醒/等待任务已停止）');
    } else {
      log('控制台：二代 AI 已恢复');
      for (const key of socialV2.conversations.keys()) {
        setupSleepTimerV2(key);
        scheduleProactiveCheckV2(key);
      }
    }
    saveSocialV2State();
    const persisted = socialV2.activityPersisted;
    if (persisted) sendJson({ ok: true, paused, persisted });
    else sendJson({ ok: false, paused, persisted, error: '仅本次生效，未持久化。请检查配置后重试。' }, 500, { safeError: true });
  });
}
