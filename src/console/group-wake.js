export function registerGroupWakeRoutes(on, deps) {
  const {
    authorizeGroup, v2ToolEnabled, getSocialV2State, requestedReadThroughSeqV2, WAKE_TRIGGER_KEYS,
    pickWakeTriggersV2, cfg, normalizeSpeakerIdsV2, sameWakeConfigV2, isAgentCall, isSleepingConfigV2,
    preSleepWaitBlockedV2, ownerSleepCommandV2, wakeReasonBase, log, appendActivity, unreadCountV2,
    readThroughSeqV2, preSleepObservationMs, saveSocialV2State, acknowledgeMessagesV2, persistConfigSettings,
    wakeConfigUpdatedKeys, canonicalV2Key, wakeConfigMissCount, cancelPendingWakeV2, cancelReplyCheckV2,
    setupSleepTimerV2, computeWakeSafetyV2, wakeReasonSeq, findV2MessageBySeq, scopeOwnerFor,
    normalizeConvKeyInput, modeAllowed, sendWakePromptV2
  } = deps;

  on('POST', '/api/socialV2/wake-config', async ({ req, readBody, sendJson }) => {
    const body = await readBody();
    const key = String(body.key ?? '').trim();
    if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
    if (!authorizeGroup(req, key, 'setWakeConfig', sendJson)) return;
    const st = getSocialV2State(key);
    const throughSeq = requestedReadThroughSeqV2(st, body, !!req.headers['x-agent-token']);
    // 这里也会触发夹取，但响应不暴露它（设置唤醒配置不是「标已读」语义）；
    // 只是把标记清掉，免得残留到下一次 mark_read 的响应里。
    if (st.readClampNote) delete st.readClampNote;
    // Preserve the deployed behavior: with markRead disabled, update wake configuration only.
    const acknowledgeOnClose = Object.prototype.hasOwnProperty.call(body, 'throughSeq') && v2ToolEnabled('markRead');
    const input = body.config && typeof body.config === 'object' && !Array.isArray(body.config) ? body.config : {};
    const current = st.wakeConfig;
    const inputTriggers = input.triggers && typeof input.triggers === 'object' && !Array.isArray(input.triggers) ? input.triggers : {};
    const configFields = ['mode', 'infinite', 'sleepUntil', 'sleepMs', 'triggers', 'batchWindowMs'];
    const unknownFields = [
      ...Object.keys(input).filter((name) => !configFields.includes(name)).map((name) => `config.${name}`),
      ...Object.keys(inputTriggers).filter((name) => !WAKE_TRIGGER_KEYS.includes(name)).map((name) => `triggers.${name}`)
    ];
    if (unknownFields.length) { sendJson({ ok: false, error: `未知唤醒配置字段：${unknownFields.join('、')}` }, 400); return; }
    if (input.mode !== undefined && !['diving', 'active'].includes(input.mode)) {
      sendJson({ ok: false, error: 'mode 必须是 diving（潜水）或 active（活跃）' }, 400); return;
    }
    if (input.triggers !== undefined && (!input.triggers || typeof input.triggers !== 'object' || Array.isArray(input.triggers))) {
      sendJson({ ok: false, error: 'triggers 必须是对象' }, 400); return;
    }
    if (inputTriggers.keywords !== undefined && typeof inputTriggers.keywords !== 'string' && !Array.isArray(inputTriggers.keywords)) {
      sendJson({ ok: false, error: 'keywords 必须是字符串或关键词数组，未修改原配置' }, 400); return;
    }
    const normalizeTriggerBool = (name, fallback) => {
      if (name in inputTriggers) return inputTriggers[name] === true;
      return fallback;
    };
    const rawKeywords = inputTriggers.keywords;
    const nextKeywords = rawKeywords !== undefined
      ? (typeof rawKeywords === 'string' ? rawKeywords.split(/[,，、\s]+/) : rawKeywords)
          .map((k) => String(k ?? '').trim()).filter(Boolean).slice(0, 50).map((k) => k.slice(0, 100))
      : (Array.isArray(current.triggers.keywords) ? current.triggers.keywords.slice(0, 50).map((k) => String(k).slice(0, 100)) : []);
    const next = {
      ...current,
      mode: input.mode === 'active' ? 'active' : input.mode === 'diving' ? 'diving' : current.mode,
      infinite: typeof input.infinite === 'boolean' ? input.infinite : current.infinite,
      sleepUntil: current.sleepUntil,
      triggers: {
        // 只带已知字段（见 WAKE_TRIGGER_KEYS 的说明）；未知键一律丢弃。
        ...pickWakeTriggersV2(inputTriggers, current.triggers),
        atMention: normalizeTriggerBool('atMention', current.triggers.atMention === true),
        nameMention: normalizeTriggerBool('nameMention', current.triggers.nameMention === true),
        question: normalizeTriggerBool('question', current.triggers.question === true),
        anyMessage: normalizeTriggerBool('anyMessage', current.triggers.anyMessage === true),
        poke: normalizeTriggerBool('poke', current.triggers.poke === true),
        keywords: nextKeywords
      },
      // 全局 wake.batchWindowMs 是唯一权威值：AI 不显式传该字段时跟随全局，
      // 不再沿用会话里的旧值（否则旧值会被永久钉死，改全局配置也不生效）。
      batchWindowMs: Number.isFinite(Number(input.batchWindowMs)) && Number(input.batchWindowMs) >= 1000
        ? Math.min(3600000, Math.round(Number(input.batchWindowMs)))
        : (Number(cfg.socialV2?.wake?.batchWindowMs) >= 1000
          ? Math.min(3600000, Math.round(Number(cfg.socialV2.wake.batchWindowMs)))
          : current.batchWindowMs)
    };
    // 从 active 切回 diving 时，若 AI 没显式保留 anyMessage，则清除，避免“潜水=每条都唤醒”的语义矛盾。
    if (next.mode === 'diving' && !('anyMessage' in inputTriggers)) {
      next.triggers.anyMessage = false;
    }
    if (next.mode === 'active') {
      next.infinite = true;
      next.sleepUntil = null;
      next.triggers.anyMessage = true;
    }
    if (typeof input.infinite === 'boolean' && next.mode !== 'active') next.infinite = input.infinite;
    if (next.infinite) {
      next.sleepUntil = null;
    } else if (input.sleepUntil) {
      const d = new Date(String(input.sleepUntil));
      if (!Number.isNaN(d.getTime())) next.sleepUntil = d.toISOString();
    } else if (Number.isFinite(Number(input.sleepMs))) {
      let ms = Math.max(0, Math.round(Number(input.sleepMs)));
      const minMs = Math.max(0, Number(cfg.socialV2?.wake?.sleepMinMs) || 0);
      const maxMs = Number(cfg.socialV2?.wake?.sleepMaxMs) || 0;
      if (ms < minMs) ms = minMs;
      if (maxMs > 0 && ms > maxMs) ms = maxMs;
      next.sleepUntil = new Date(Date.now() + ms).toISOString();
    } else if (!next.sleepUntil && !next.infinite) {
      // 既没有无限也没有时间：使用推荐默认有限时长
      const recMin = Number(cfg.socialV2?.wake?.recommendedSleepMinMs) || 300000;
      const recMax = Number(cfg.socialV2?.wake?.recommendedSleepMaxMs) || 7200000;
      const ms = recMin + Math.random() * Math.max(0, recMax - recMin);
      next.sleepUntil = new Date(Date.now() + Math.round(ms)).toISOString();
    }
    // 对有限 sleepUntil 也做 min/max clamp，防止绕过 sleepMaxMs
    if (!next.infinite && next.sleepUntil) {
      const maxMs = Number(cfg.socialV2?.wake?.sleepMaxMs) || 0;
      const minMs = Math.max(0, Number(cfg.socialV2?.wake?.sleepMinMs) || 0);
      let until = Date.parse(next.sleepUntil);
      if (Number.isFinite(until)) {
        if (minMs > 0 && until < Date.now() + minMs) until = Date.now() + minMs;
        if (maxMs > 0 && until > Date.now() + maxMs) until = Date.now() + maxMs;
        next.sleepUntil = new Date(until).toISOString();
      }
    }
    // 归一化概率
    if (next.triggers.probability !== undefined) {
      next.triggers.probability = Math.min(1, Math.max(0, Number(next.triggers.probability) || 0));
    }
    // 归一化拍一拍触发（只接受布尔，防脏字符串被当成 true）
    if (input.triggers && typeof input.triggers === 'object' && 'poke' in input.triggers) {
      next.triggers.poke = input.triggers.poke === true;
    }
    // 归一化“指定成员”触发：只保留正整数 QQ 号，去重，限制数量；
    // null/undefined/非法值统一清空，避免“null”被当成有效唤醒条件绕过防永眠。
    next.triggers.speakerIds = normalizeSpeakerIdsV2(next.triggers.speakerIds);
    // 私聊不适用“指定成员发言醒来”：清除以免误导/脏数据（私聊仍按原有逻辑每次消息都唤醒）。
    if (key.startsWith('private:')) {
      next.triggers.speakerIds = [];
    }
    // 防止 AI 永眠：无限期潜水必须至少有一个可触发条件
    if (next.infinite) {
      const tr = next.triggers ?? {};
      const hasTrigger = tr.atMention || tr.nameMention || tr.poke || (Array.isArray(tr.keywords) && tr.keywords.length > 0) || tr.question || tr.anyMessage || (Number(tr.probability) > 0) || (Array.isArray(tr.speakerIds) && tr.speakerIds.length > 0);
      if (!hasTrigger) {
        sendJson({ ok: false, error: '无限期潜水必须至少保留一个唤醒条件（@/名字/拍一拍/关键词/提问/anyMessage/概率>0），否则 AI 可能永眠' }, 400);
        return;
      }
    }
    // ── 幂等提交（2026-11-13）────────────────────────────────────
    // 实测她会在一分钟内重复设置同一份唤醒配置（09:37 连发 4 次），每次都重新走
    // 沉睡前观察闸门 → 连发 4 条「还不能立刻设置潜水」，历史上 14% 的
    // set_wake_config 调用栽在这里。同一份配置再提交本来就该是成功。
    // 【2026-11-14 二次修】幂等快捷分支不能在沉睡前观察窗口没满足时接管：
    // 她重复提交同一份潜水配置，本质就是「没等就潜水」，必须落到下面的闸门里被挡回去等一轮。
    const advancesRead = acknowledgeOnClose && throughSeq > (st.lastReadThroughSeq || 0);
    if (!advancesRead && sameWakeConfigV2(st.wakeConfig, next) && !(isAgentCall(req) && isSleepingConfigV2(next) && preSleepWaitBlockedV2(st) && !ownerSleepCommandV2(st) && wakeReasonBase(st.lastWakeReason) !== 'catchup')) {
      log(`[reserved2] 唤醒配置重复提交，按幂等成功处理 ${key}`);
      appendActivity(`${key} 唤醒配置重复提交（幂等成功）`);
      sendJson({
        ok: true,
        idempotent: true,
        key,
        markedCount: 0,
        unreadCount: unreadCountV2(st),
        readThroughSeq: readThroughSeqV2(st),
        wakeConfig: {
          mode: st.wakeConfig.mode,
          infinite: st.wakeConfig.infinite,
          sleepUntil: st.wakeConfig.sleepUntil ?? null,
          triggers: st.wakeConfig.triggers,
          batchWindowMs: st.wakeConfig.batchWindowMs
        },
        note: '这份唤醒配置已经是当前生效值，不用重复设置'
      });
      return;
    }
    // 沉睡前强制观察窗口：除非对方明确结束、或已经安静/等待足够时间，否则不允许 AI 聊两句就设置潜水。
    const catchupTurnV2 = wakeReasonBase(st.lastWakeReason) === 'catchup';
    // 【2026-11-13】主人亲口叫她去睡 → 跳过闸门（方案 B）。
    const ownerSaidSleepOnWake = ownerSleepCommandV2(st);
    if (ownerSaidSleepOnWake) log(`[reserved2] ${key} 主人叫去睡，唤醒配置跳过沉睡前观察`);
    if (isAgentCall(req) && isSleepingConfigV2(next) && !catchupTurnV2 && !ownerSaidSleepOnWake && preSleepWaitBlockedV2(st)) {
      // 2026-11-14：收尾归桥接管，不再让她自己排等待、不再产生第二轮唤醒。
      const _waitMs = preSleepObservationMs();
      // 【2026-11-14 四次修·主人定「让大肥鱼自己等就行了，别让桥接帮她看」】
      // 桥接彻底退出收尾计时：不量安静窗口、不排队代收尾、没有第 2 次兜底。
      // 没等够就一直挡回去，直到她自己 qq_wait_for_messages 等满一轮。
      st.preSleepBlockAt = Date.now();
      saveSocialV2State();
      sendJson({
        ok: false,
        needWait: true,
        key,
        preSleepWaitMs: _waitMs,
        preSleepWaitRemainingMs: _waitMs,
        message: '还不能设潜水：你自己还没等满一轮，桥接不会替你等、也不会替你收尾。现在调 qq_wait_for_messages(purpose="messages", timeoutMs=' + _waitMs + ')：等到人就来接着聊，等满 ' + Math.round(_waitMs / 1000) + ' 秒都没人说话，再回来调 qq_set_wake_config(throughSeq=已读水位, config=…)。不要把这段提示发到群里或私聊里。',
        nextAction: 'qq_wait_for_messages',
        suggested: { purpose: 'messages', timeoutMs: _waitMs }
      }, 409);
      return;
    }
    const markedCount = acknowledgeOnClose ? acknowledgeMessagesV2(st, throughSeq) : 0;
    st.wakeConfig = next;
    // 【2026-11-12】设置类字段统一落盘：控制台/MCP 改的唤醒配置同时写进 config.json，
    // 它才是权威来源；social-v2.json 那份继续留作运行态镜像。
      try {
        const snapshot = {
          mode: next.mode,
          infinite: next.infinite,
          sleepUntil: next.sleepUntil ?? null,
          triggers: next.triggers,
          batchWindowMs: next.batchWindowMs
        };
        cfg.socialV2 = cfg.socialV2 ?? {};
        cfg.socialV2.wakeConfigs = { ...(cfg.socialV2.wakeConfigs ?? {}), [key]: snapshot };
        persistConfigSettings((file) => {
          file.socialV2 = file.socialV2 ?? {};
          file.socialV2.wakeConfigs = { ...(file.socialV2.wakeConfigs ?? {}), [key]: snapshot };
        }, `唤醒配置 ${key}`);
      } catch (error) {
        log('[config] 唤醒配置写回失败：' + (error?.message ?? error));
      }
    st.wakeConfig.lastWakeAt = st.wakeConfig.lastWakeAt || 0;
    st.wakeConfig.wakeCount = st.wakeConfig.wakeCount || 0;
    st.wakeConfig.noActionCount = 0;
    st.wakeConfig.confirmedAt = Date.now();
    st.wakeConfig.confirmedBy = 'set_wake_config';
    st.lastActionAt = Date.now();
    // 已成功设置下一次唤醒：本轮沉睡前观察标记作废，下次想再睡需重新走 5 分钟观察。
    st.preSleepWaitSatisfiedAt = 0;
    st.preSleepWaitObservedAt = 0;
    st.preSleepWaitAccumMs = 0;
    saveSocialV2State();
    wakeConfigUpdatedKeys.add(key); { const _ck = canonicalV2Key(key); if (_ck) wakeConfigUpdatedKeys.add(_ck); }
    wakeConfigMissCount.delete(key);
    cancelPendingWakeV2(st);
    cancelReplyCheckV2(key); // AI 已主动设置新的唤醒配置，取消回复检查
    setupSleepTimerV2(key);
    log(`[reserved2] 更新唤醒配置 ${key}: mode=${next.mode} infinite=${next.infinite} sleepUntil=${next.sleepUntil ?? 'null'}`);
    sendJson({ ok: true, key, markedCount, unreadCount: unreadCountV2(st), readThroughSeq: readThroughSeqV2(st), wakeConfig: next, wakeSafety: computeWakeSafetyV2(next) });
  });

  on('POST', '/api/socialV2/resolve-scope', async ({ readBody, sendJson }) => {
    // 只读诊断：给定 key + reason，回显这条唤醒会被投到哪个槽（owner/guest）。
    // 排查「@ 了她却进不去管理员人格」用；不投递、不改任何状态。
    const body = await readBody();
    const key = String(body.key ?? '').trim();
    const reason = String(body.reason ?? '').trim();
    if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
    const st = getSocialV2State(key);
    const seq = wakeReasonSeq(reason);
    const msg = seq ? findV2MessageBySeq(st, seq) : null;
    const forcedOwner = typeof body.forcedOwner === 'boolean' ? body.forcedOwner : undefined;
    const scopeOwner = scopeOwnerFor(key, reason, forcedOwner);
    sendJson({
      ok: true, key, reason, forcedOwner: forcedOwner ?? null, seq,
      msgFound: !!msg, msgIsOwner: msg ? !!msg.isOwner : null, msgSender: msg ? String(msg.sender || '') : null,
      scopeOwner, scope: scopeOwner ? 'owner' : 'guest'
    });
  });

  on('POST', '/api/socialV2/wake', async ({ readBody, sendJson }) => {
    const body = await readBody();
    const key = String(body.key ?? '').trim();
    const reason = String(body.reason ?? 'admin').trim() || 'admin';
    // silent=true：静默补看（本回合不往 QQ 发任何消息），用于补积压未读。
    const silentWake = body.silent === true;
    if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
    if (deps.currentMode !== 'reserved2') { sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403); return; }
    const keyMatch = /^(group|private):(\d+)$/.exec(normalizeConvKeyInput(key));
    if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
    const kind = keyMatch[1];
    const id = Number(keyMatch[2]);
    if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, deps.currentMode)) {
      sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
      return;
    }
    const st = getSocialV2State(key);
    cancelPendingWakeV2(st);
    // 第一次唤醒必须走 bootstrap：那条 prompt 里带着「二代协议说明 + 操作者为这个会话
    // 预写的初始提示词（群环境/氛围）」。若用手动唤醒的 admin 文案顶掉它，这个会话就
    // 永远拿不到引导 —— 而 bootstrapSent 一旦置真，后续再也不会补发。
    const firstWake = !st.bootstrapSent;
    // bootstrap 也必须带上「是哪条消息触发的」seq：否则它一到 scopeOwnerFor 就退化成
    // 「翻 unread 猜谁在等我」，管理员槽会被判成群友槽（2026-10-29 实测踩过）。
    const reqSeq = wakeReasonSeq(reason);
    const effectiveReason = (firstWake) ? (reqSeq ? `bootstrap@seq${reqSeq}` : 'bootstrap') : reason;
    const status = await sendWakePromptV2(key, effectiveReason, {
      silent: silentWake, requireDelivery: body.requireDelivery === true
    });
    const ok = status === 'delivered' || status === 'queued';
    log(`控制台：手动唤醒 ${key}（${effectiveReason}，${status}）`);
    sendJson({ ok, status, key, reason: effectiveReason, requestedReason: reason, firstWake,
      ...(ok ? {} : { error: status === 'failed' ? '唤醒投递失败' : '本次唤醒已跳过' }) },
      status === 'failed' ? 503 : ok ? 200 : 409);
  });
  // 操作者预写的「会话初始提示词」：控制台专用（AI 既读不到也改不了 —— adminOnlyV2Paths）。
  // 内容只在该会话**首次唤醒**（bootstrap）时注入一次，见 buildWakePromptV2。
}
