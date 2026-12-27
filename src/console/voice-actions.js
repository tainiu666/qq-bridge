import { songAnnouncement } from '../sing-outbox.js';
/**
 * 语音动作路由：从 bridge.js 的 router 直连链抽离（原 6933–7428 行）。
 *
 * 沿用 ./voice-profiles.js 的 router.on 模式：on(method, path, handler) 只做精确匹配，
 * 统一鉴权/只读保护留在 bridge 的 routes.dispatch 之前；本模块完整保留每条路由自身的
 * 校验、异步守卫、额度、语音开关、回执状态与错误处理。
 *
 * deps 注入清单（注册时解构的函数/常量）：
 *   配置/鉴权: voiceCfg, v2SessionInterjectionError, agentTokenOk, v2ToolEnabled,
 *              v2SessionAllowed, shouldBlockSilentReply, normalizeConvKeyInput,
 *              unifiedAgentToken, voiceProfileGuard, modeAllowed, parseTargetKey
 *   发送链路: resolveVoicePathForOperator, resolveVoicePathForV2, resolveAudioProcessing,
 *              inspectAudio, describeAudio, voiceBudgetCheck, sendVoiceV2, sendVoiceForV2,
 *              verifyVoiceMessageSent, reportUnconfirmedSend, VoiceRateLimitError,
 *              synthesizeVoiceForV2, resolveReplyAudienceV2, appendActivity, log
 *   语音库/听写: listAudioFiles, canonicalV2Key, onebotHttpAction, validateFetchUrl,
 *              MEDIA_FETCH_ALLOW_PORTS, listenRecord, renderVoiceLine
 *   ASMR/唱歌: searchIndex, getTracks, learnStyle, listStyles, voiceTaskIdentity,
 *              singSong, songReviewWarning, deliverSongV2, songTaskAllowed
 *   运行环境: fetch（解构为 fetchImpl）, AbortSignal, fs, path, ROOT
 *
 * 动态状态（不在注册时解构；每次请求通过 deps 属性读取）：
 *   cfg, currentMode, socialV2, voiceListenActive, voiceListenLimits,
 *   voiceOutbox, singOutbox, emotionReplay
 *
 * 写回项：
 *   deps.voiceListenActive        +1 / -1；接入方必须提供 getter + setter
 *   deps.voiceListenLimits        Map.set / Map.delete（识别限流窗口）
 *   deps.emotionReplay.reply(...) 语音发送成功后的外部情绪回调
 *   deps.voiceOutbox / deps.singOutbox / deps.socialV2  读取状态或调用其方法，对象内部自行维护
 *   deps.cfg                      只读；语音开关经 voiceCfg()，额度经 voiceBudgetCheck 的 finishBudget 回调
 */
export function registerVoiceActionRoutes(on, deps) {
  const {
    voiceCfg, v2SessionInterjectionError, parseTargetKey, modeAllowed,
    resolveVoicePathForOperator, resolveAudioProcessing, inspectAudio, describeAudio,
    voiceBudgetCheck, sendVoiceV2, verifyVoiceMessageSent, reportUnconfirmedSend,
    VoiceRateLimitError, appendActivity, log,
    agentTokenOk, v2ToolEnabled, v2SessionAllowed, shouldBlockSilentReply,
    normalizeConvKeyInput, resolveReplyAudienceV2, synthesizeVoiceForV2,
    resolveVoicePathForV2, sendVoiceForV2, listAudioFiles,
    canonicalV2Key, unifiedAgentToken, onebotHttpAction, validateFetchUrl,
    listenRecord, renderVoiceLine, searchIndex, getTracks, learnStyle, listStyles,
    voiceProfileGuard, voiceTaskIdentity, singSong, songReviewWarning, deliverSongV2, songTaskAllowed,
    fs, path, ROOT, MEDIA_FETCH_ALLOW_PORTS, fetch: fetchImpl, AbortSignal
  } = deps;

  // 路由注册（别名共用同一个处理器；顺序与旧 if 链一致）
  on('POST', '/api/voice/send', handleOperatorVoiceSend);
  on('POST', '/api/send/voice', handleOperatorVoiceSend);
  on('POST', '/api/socialV2/send-voice', handleAiVoiceSend);
  on('GET', '/api/socialV2/voices', handleVoicesList);
  on('GET', '/api/voice/list', handleVoicesList);
  on('POST', '/api/voice/listen', handleVoiceListen);
  on('POST', '/api/asmr/search', handleAsmrSearch);
  on('POST', '/api/asmr/tracks', handleAsmrTracks);
  on('POST', '/api/asmr/learn', handleAsmrLearn);
  on('GET', '/api/asmr/styles', handleAsmrStyles);
  on('GET', '/api/voice/stats', handleVoiceStats);
  on('POST', '/api/socialV2/sing', handleSing);

  // 处理器
  // ── 语音发送（操作者通道：CLI / 控制台，凭 consoleToken） ──────────────
  //
  // 与 /api/send/* 的 agent 通道分开：操作者可能不在任何 QQ 会话里，
  // 所以不套「会话/模式」闸门，但白名单 + 语音限流 + 文件名审计一个都不少。
  async function handleOperatorVoiceSend(context) {
    const { req, url, readBody, sendJson } = context;
    const cfg = deps.cfg;
    const body = await readBody();
    const agentToken = String(req.headers['x-agent-token'] ?? '').trim();
    const voice = voiceCfg();
    // 注意：这里是**操作者通道**（CLI / 控制台面板 / 图形界面），由控制台令牌鉴权。
    // socialV2.voice.enabled 是「AI 能不能发语音」的总闸，不该连你手动试发一起关掉——
    // 否则"默认不启用"会变成"谁都发不了"，连放音频试一下都做不到。
    // AI 通道的开关在 /api/socialV2/send-voice 里单独判定。
    // /api/send/voice 是 AI 工具入口：带 agent token 时一律按 agent 规则走，
    // 避免 AI 借用操作者通道绕过「只能发自己会话」的限制。
    if (url.pathname === '/api/send/voice' && agentToken) {
      sendJson({
        ok: false,
        error: 'AI 请改用 /api/socialV2/send-voice（带 key + token）'
      }, 403);
      return;
    }
    const key = String(body.target ?? body.key ?? '').trim();
    const originError = v2SessionInterjectionError(req, key, body);
    if (originError) { sendJson({ ok: false, error: originError }, 403); return; }
    const parsedTarget = parseTargetKey(key);
    if (!parsedTarget) { sendJson({ ok: false, error: 'target 格式应为 group:群号 或 private:QQ号' }, 400); return; }
    if (!modeAllowed(key, parsedTarget.kind, Number(parsedTarget.id), cfg, deps.currentMode)) {
      const a = cfg.allow ?? {};
      sendJson({
        ok: false,
        error: `目标 ${key} 不在白名单内（config.json allow.groups / allow.private：群 ${(a.groups ?? []).join(', ') || '空'}；私聊 ${(a.private ?? []).join(', ') || '空'}）`
      }, 403);
      return;
    }
    let resolved;
    try {
      resolved = resolveVoicePathForOperator(body.file ?? body.path ?? '');
    } catch (error) {
      sendJson({ ok: false, error: error?.message ?? String(error) }, 400);
      return;
    }
    // 音量参数先校验（写错了当场告诉你，不要等到发的时候才炸）
    try {
      resolveAudioProcessing({
        volume: body.volume ?? voice.defaultVolume,
        normalize: body.normalize === true,
        loudness: body.loudness ?? voice.loudness
      });
    } catch (error) {
      sendJson({ ok: false, error: error.message }, 400);
      return;
    }
    const probe = await inspectAudio(resolved.path, { maxBytes: voice.maxBytes, maxSeconds: voice.maxSeconds, ffmpegPath: voice.ffmpegPath });
    if (!probe.ok) { sendJson({ ok: false, error: probe.error }, 400); return; }
    const preview = {
      key,
      file: resolved.path,
      via: resolved.via,
      bytes: probe.size,
      duration: probe.duration,
      codec: probe.codec,
      detail: describeAudio(probe),
      warnings: probe.warnings ?? [],
      limits: { maxSeconds: voice.maxSeconds, maxBytes: voice.maxBytes, maxPerMinute: voice.maxPerMinute, maxPerHour: voice.maxPerHour }
    };
    if (body.dryRun === true) { sendJson({ ok: true, dryRun: true, ...preview }); return; }
    let finishBudget;
    try {
      finishBudget = voiceBudgetCheck('operator:cli', voice);
      const sent = await sendVoiceV2(key, resolved.path, {
        guard: false,
        audit: true,
        audio: {
          volume: body.volume ?? voice.defaultVolume,
          normalize: body.normalize === true,
          loudness: body.loudness ?? voice.loudness
        }
      });
      finishBudget(true);
      log(`[voice] (操作者) ${key} 已发送语音 ${path.basename(resolved.path)} (${sent.detail}${sent.audioMode === 'original' ? '' : '，' + sent.audioProcessing}, messageId=${sent.messageId ?? '?'})`);
      appendActivity(`${key} [voice] (操作者) 发送语音 ${path.basename(resolved.path)} (${sent.detail})`);
      // CLI 默认要落地校验（--verify 之外也能给出可信证据）；readback 仅在做"收到的语音"实验时用。
      const verification = body.verify === false ? null : await verifyVoiceMessageSent(sent.messageId);
      let readbackText = null;
      if (body.readback === true && sent.messageId != null) {
        try {
          const httpUrl = String(cfg.snowluma?.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
          const res = await fetchImpl(`${httpUrl}/fetch_ptt_text`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              ...(cfg.snowluma?.accessToken ? { authorization: `Bearer ${cfg.snowluma.accessToken}` } : {})
            },
            body: JSON.stringify({ message_id: String(sent.messageId) }),
            signal: AbortSignal.timeout(30000)
          });
          const rb = await res.json().catch(() => ({}));
          if (res.ok && rb.status === 'ok' && rb.retcode === 0) readbackText = rb.data?.text ?? '';
        } catch (error) {
          log(`[voice] 转写回读失败：${error?.message ?? error}`);
        }
      }
      sendJson({
        ok: true,
        ...preview,
        messageId: sent.messageId,
        // 【2026-11-11 修·P2】verified 原来只有一个布尔：网关抽风 / retcode 非 0 / 响应结构变了
        // 全都会变成 verified:false，和「这条语音根本没落地」完全无法区分 —— 她会因此
        // 否认一条其实已经发出去的语音。现在拆成三态：
        //   verified=true            回读看到 record 段，真的发出去了
        //   verifyAttempted=true     做了回读但没能确认（网关异常/超时），状态未知
        //   verifyFailed=true        同上，给模型一个显式的「别断言已发」信号
        verified: verification?.confirmed === true,
        verifyAttempted: Boolean(verification),
        verifyFailed: Boolean(verification) && verification?.confirmed !== true,
        readback: readbackText,
        audioProcessing: sent.audioProcessing,
        volume: sent.volume,
        loudness: sent.loudness
      });
    } catch (error) {
      if (error.deliveryStatus === 'unconfirmed') return reportUnconfirmedSend(sendJson);
      if (error instanceof VoiceRateLimitError) {
        sendJson({ ok: false, error: error.message }, 429);
        return;
      }
      sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
    } finally {
      finishBudget?.();
    }
    return;
  }

  // ── 语音发送（AI 通道：reserved2 + agent token，只能发自己那个会话） ────
  async function handleAiVoiceSend(context) {
    const { req, url, readBody, sendJson } = context;
    const cfg = deps.cfg;
    const body = await readBody();
    const token = String(body.token ?? req.headers['x-agent-token'] ?? '').trim();
    const key = String(body.key ?? body.target ?? '').trim();
    // 【会话内对话·硬拦截】这一轮是主人在 DSH 会话里手打出来的（非桥接投递），不许往群里倒。
    const v2Interject = v2SessionInterjectionError(req, key, body);
    if (v2Interject) { sendJson({ ok: false, error: v2Interject }, 403); return; }
    const voice = voiceCfg();
    if (!voice.enabled) { sendJson({ ok: false, error: '语音功能已关闭' }, 403); return; }
    if (!key) { sendJson({ ok: false, error: 'key 不能为空（格式 group:群号 或 private:QQ号）' }, 400); return; }
    if (deps.currentMode !== 'reserved2') { sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403); return; }
    if (!token) { sendJson({ ok: false, error: 'reserved2 模式发送必须携带 agent token' }, 403); return; }
    if (!agentTokenOk(key, token)) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
    if (!v2ToolEnabled('sendVoice')) { sendJson({ ok: false, error: '工具未启用：qq_send_voice' }, 403); return; }
    if (!v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
    if (shouldBlockSilentReply(key)) { sendJson({ ok: false, error: '静默模式已开启，当前不允许发送' }, 403); return; }
    const keyMatch = /^(group|private):(\d+)$/.exec(normalizeConvKeyInput(key));
    if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
    const kind = keyMatch[1];
    const id = Number(keyMatch[2]);
    if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, deps.currentMode)) {
      sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
      return;
    }
    // [tts] 带 text 就现场合成：她不用事先准备音频也能开口说话。
    // 合成产物落在语音库 tts/ 子目录里，因此后续的白名单/审计/限流全部照旧生效。
    const audience = resolveReplyAudienceV2(key, { targetSeq: body.targetSeq, atUserId: body.atUserId, replyToMessageId: body.replyToMessageId });
    let ttsRel = '';
    if (body.send!==false && !body.dryRun && deps.mediaBlocked?.(key,'voice',audience,true))
      return sendJson({ok:false,error:'对方已拒绝语音，请使用文字'},409);
    let voiceMood = null;
    let ttsDegraded = null;
    if (!body.voice && !body.file && body.text) {
      try {
        const made = await synthesizeVoiceForV2(String(body.text), { convKey: kind + ':' + id, audience });
        ttsRel = made.rel;
        voiceMood = made.moodBias;
        ttsDegraded = made.degraded || null;
        log('[tts] 语音已就绪 ' + made.rel + (made.cached ? '（命中缓存）' : ''));
      } catch (error) {
        sendJson({ ok: false, error: '语音合成失败：' + (error?.message ?? String(error)) }, 500);
        return;
      }
    }
    const voiceRef = ttsRel || body.voice || body.file || '';
    // 只要名字（解析）不要内容（预览）：dry-run 也必须经过与真发相同的解析与校验。
    let resolved;
    try {
      resolved = resolveVoicePathForV2(voiceRef);
    } catch (error) {
      sendJson({ ok: false, error: error?.message ?? String(error) }, 400);
      return;
    }
    try {
      if (body.dryRun === true) {
        const probe = await inspectAudio(resolved.path, { maxBytes: voice.maxBytes, maxSeconds: voice.maxSeconds, ffmpegPath: voice.ffmpegPath });
        if (!probe.ok) { sendJson({ ok: false, error: probe.error }, 400); return; }
        // dryRun 是「先听一下再决定发不发」，降级痕迹必须同样可见，
        // 否则这条只合成不发的一路永远看不见自己其实走的是 edge 通用音色。
        sendJson({
          ok: true, dryRun: true, key, file: resolved.path, detail: describeAudio(probe),
          warnings: ttsDegraded ? [`音色克隆失败，这条是 edge 通用音色：${ttsDegraded.reason}`] : undefined
        });
        return;
      }
      const sent = await sendVoiceForV2(key, voiceRef, {
        beforePosting:()=>{ if (deps.mediaBlocked?.(key,'voice',audience)) throw Error('语音授权已失效'); },
        label: body.label ? String(body.label).slice(0, 100) : '',
        verify: body.verify,
        readback: body.readback === true,
        // AI 也可以调音量（默认走 config 的 defaultVolume）
        audio: (body.volume !== undefined || body.normalize === true || body.loudness !== undefined)
          ? { volume: body.volume, normalize: body.normalize === true, loudness: body.loudness }
          : null
      });
      if (sent.sendStatus!=='unconfirmed') deps.emotionReplay.reply(key, audience, 'voice', voiceMood);
      sendJson({
        ok: true,
        key,
        messageId: sent.messageId,
        file: path.basename(sent.file),
        detail: sent.detail,
        audioProcessing: sent.audioProcessing,
        // verified=true 表示已用 get_msg 回读到这条消息的 record 段（"真的发出去了"的硬证据）
        verified: sent.verification?.confirmed === true,
        readback: sent.readback,
        // 克隆失败静默回退 edge 的那一轮，必须让模型看见：否则它会以为"这就是她的声音"。
        warnings: ttsDegraded
          ? [...(Array.isArray(sent.warnings) ? sent.warnings : []), `音色克隆失败，这条是 edge 通用音色：${ttsDegraded.reason}`]
          : sent.warnings
      });
    } catch (error) {
      if (error.deliveryStatus === 'unconfirmed') return reportUnconfirmedSend(sendJson);
      if (error instanceof VoiceRateLimitError) {
        sendJson({ ok: false, error: error.message }, 429);
        return;
      }
      sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
    }
    return;
  }

  // 语音库列表。两条通道共用：
  //   - 带 agent token（AI 的 qq_list_voices）→ 必须带 key，校验会话白名单/工具开关；
  //   - 不带 agent token（控制台调试面板 / CLI）→ 只需控制台令牌，不需要 key。
  // 返回一律只有文件名/大小/时长，**不含绝对路径**（AI 侧防路径外泄，控制台侧由试发接口解析）。
  async function handleVoicesList(context) {
    const { req, url, readBody, sendJson } = context;
    const key = String(url.searchParams.get('key') ?? '').trim();
    const voice = voiceCfg();
    const agentCall = Boolean(req.headers['x-agent-token']);
    // 与发送接口同样的分层：voice.enabled 只关 AI 通道；操作者（控制台面板）仍可列语音库。
    if (agentCall && !voice.enabled) { sendJson({ ok: false, error: '语音功能已关闭' }, 403); return; }
    if (agentCall && !key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
    if (agentCall && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
    if (agentCall && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
    if (agentCall && !v2ToolEnabled('sendVoice')) { sendJson({ ok: false, error: '工具未启用：qq_send_voice' }, 403); return; }
    const wantProbe = url.searchParams.get('probe') !== '0';
    try {
      const files = listAudioFiles(voice.dir);
      const items = [];
      for (const f of files.slice(0, 100)) {
        const entry = { name: path.relative(voice.dir, f).split(path.sep).join('/') };
        if (wantProbe) {
          const info = await inspectAudio(f, { maxBytes: voice.maxBytes, maxSeconds: voice.maxSeconds, ffmpegPath: voice.ffmpegPath });
          entry.ok = info.ok;
          entry.bytes = info.size;
          entry.detail = info.ok ? describeAudio(info) : null;
          entry.seconds = info.duration ?? null;
          if (!info.ok) entry.error = info.error;
        }
        items.push(entry);
      }
      sendJson({
        ok: true,
        key: key || null,
        dir: agentCall ? undefined : voice.dir,
        count: items.length,
        voices: items,
        // 【2026-11-11 修·P2】limits 原来只报分钟/小时两档，而工具描述写着「受时长与频率上限约束
        // （见 limits）」—— 实际执行还有日额度与 23:00-8:00 减半（2359-2366）。模型据此会误判还能发。
        limits: {
          maxSeconds: voice.maxSeconds,
          maxBytes: voice.maxBytes,
          maxPerMinute: voice.maxPerMinute,
          maxPerHour: voice.maxPerHour,
          maxPerDayGroup: voice.maxPerDayGroup,
          maxPerDayPrivate: voice.maxPerDayPrivate,
          nightQuietHalf: true
        },
        // ⚠️ 提示语里也不能出现绝对路径：AI 通道下同样要脱敏（dir 字段已经抑制了，
        // 但这里的模板字符串曾无条件插值 voice.dir —— 等于从旁边的字段又漏出去一次）。
        hint: items.length
          ? '用 qq_send_voice 传 name 即可把其中一个当语音发出去'
          : (agentCall ? '语音库为空：请让管理员先把音频放进语音库' : `语音库为空：把音频文件放进 ${voice.dir} 后重试`)
      });
    } catch (error) {
      sendJson({ ok: false, error: `读取语音库失败：${error?.message ?? error}` }, 500);
    }
    return;
  }

  // ── 听懂语音条：收进来的 record 段也能转成文字（日语/中文/英语自动判） ──
  async function handleVoiceListen(context) {
    const { req, url, readBody, sendJson } = context;
    const socialV2 = deps.socialV2;
    const voiceListenLimits = deps.voiceListenLimits;
    const body = await readBody();
    try {
      const key = canonicalV2Key(body.key);
      const supplied = unifiedAgentToken(req, body);
      const token = supplied.token || '';
      if (!key || supplied.error) {
        sendJson({ ok: false, error: supplied.error || '需要有效的会话 key' }, 400);
        return;
      }
      if (!token || !agentTokenOk(key, token)) {
        sendJson({ ok: false, error: '需要与会话匹配的有效 agent token' }, 403);
        return;
      }
      const hasMessageId = body.messageId != null && String(body.messageId).trim() !== '';
      const hasSeq = body.seq != null;
      const hasUrl = body.url != null && String(body.url).trim() !== '';
      if (Number(hasMessageId) + Number(hasSeq) + Number(hasUrl) !== 1) {
        sendJson({ ok: false, error: 'messageId、seq、url 需要且只能传一个' }, 400);
        return;
      }
      if (hasSeq && (!Number.isSafeInteger(body.seq) || body.seq <= 0)) {
        sendJson({ ok: false, error: 'seq 必须是正安全整数' }, 400);
        return;
      }
      if (hasMessageId && String(body.messageId).trim().length > 64) {
        sendJson({ ok: false, error: 'messageId 太长' }, 400);
        return;
      }
      if (body.data) {
        sendJson({ ok: false, error: '不接受直接传入语音数据，请传当前会话 messageId 或公网 URL' }, 400);
        return;
      }
      const now = Date.now();
      if (deps.voiceListenActive >= 2) { sendJson({ ok: false, error: '语音识别队列已满，请稍后再试' }, 429); return; }
      deps.voiceListenActive += 1;
      try {
        let data = null;
        const suppliedRef = hasSeq ? String(body.seq) : String(body.messageId ?? '').trim();
        if (hasMessageId || hasSeq) {
          // 消息必须同时出现在请求 token 所属会话的本地缓存中，不能跨会话借 messageId。
          // seq 是明确独立的字段。旧 MCP 调用仍可用 messageId 传 seq，升级期间保持兼容。
          const numericRef = Number(suppliedRef);
          const conv = socialV2.conversations.get(key);
          const pool = [...(conv?.recentMessages || []), ...(conv?.pendingCatchup || []), ...(conv?.unread || [])];
          const hit = hasSeq
            ? pool.find((message) => message && Number(message.seq) === numericRef)
            : pool.find((message) => message && String(message.messageId ?? '') === suppliedRef)
              || pool.find((message) => message && Number.isSafeInteger(numericRef)
                && numericRef > 0 && Number(message.seq) === numericRef);
          const realMessageId = hit && Number.isSafeInteger(Number(hit.messageId))
            ? Number(hit.messageId)
            : null;
          if (!hit || realMessageId === null || realMessageId === 0) {
            sendJson({ ok: false, error: '这条消息不属于当前会话或不在桥接缓存中，拒绝转写' }, 403);
            return;
          }
          const got = await onebotHttpAction('get_msg', { message_id: realMessageId });
          const segs = got?.data?.message ?? got?.message ?? [];
          const record = (Array.isArray(segs) ? segs : []).find((s) => s?.type === 'record');
          data = record?.data ? { ...record.data, messageId: `${key}\0${realMessageId}` } : null;
          if (!data) { sendJson({ ok: false, error: '这条消息里没有语音段' }, 404); return; }
        }
        if (!data && hasUrl) {
          const rawVoiceUrl = String(body.url).trim();
          if (rawVoiceUrl.length > 2048) { sendJson({ ok: false, error: '语音 URL 太长' }, 400); return; }
          try {
            await validateFetchUrl(rawVoiceUrl, { allowPorts: MEDIA_FETCH_ALLOW_PORTS });
          } catch (error) {
            sendJson({ ok: false, error: `地址被拒绝：${error?.message ?? error}` }, 403);
            return;
          }
          data = { url: rawVoiceUrl, file: String(body.file || '') };
        }
        if (!data) { sendJson({ ok: false, error: '要给我 seq、messageId 或 url 其中一个' }, 400); return; }
        const bucket = voiceListenLimits.get(key) || [];
        const recent = bucket.filter((at) => now - at < 60_000);
        if (recent.length >= 5) { sendJson({ ok: false, error: '语音识别太频繁，请稍后再试' }, 429); return; }
        recent.push(now);
        voiceListenLimits.set(key, recent);
        if (voiceListenLimits.size > 500) {
          for (const [rateKey, stamps] of voiceListenLimits) {
            if (!stamps.some((at) => now - at < 60_000)) voiceListenLimits.delete(rateKey);
          }
        }
        const cacheMessageId = data.messageId
          || ((hasMessageId || hasSeq) ? `${key}\0${suppliedRef}` : '');
        const res = await listenRecord(ROOT, data, { lang: String(body.lang || 'auto'), messageId: String(cacheMessageId) });
        sendJson({ ok: !!res?.ok, ...res, line: renderVoiceLine(res) });
      } finally { deps.voiceListenActive -= 1; }
    } catch (error) {
      sendJson({ ok: false, error: String(error?.message ?? error) }, 500);
    }
    return;
  }

  // ── ASMR 素材库：搜作品 / 看音轨 / 学语气 / 列已学语气 ──
  async function handleAsmrSearch(context) {
    const { req, url, readBody, sendJson } = context;
    const body = await readBody();
    try {
      const hits = searchIndex(ROOT, {
        q: String(body.q || ''),
        tags: Array.isArray(body.tags) ? body.tags : undefined,
        lang: String(body.lang || ''),
        minSeconds: Number(body.minSeconds) || 0,
        maxSeconds: Number(body.maxSeconds) || 0,
        limit: Math.min(30, Number(body.limit) || 8)
      });
      sendJson(hits);
    } catch (error) { sendJson({ ok: false, error: String(error?.message ?? error) }, 500); }
    return;
  }

  async function handleAsmrTracks(context) {
    const { req, url, readBody, sendJson } = context;
    const body = await readBody();
    try {
      const got = await getTracks(Number(body.workId));
      const audio = (got.tracks || []).filter((t) => t.isAudio);
      const lim = Math.min(60, Number(body.limit) || 25);
      sendJson({ ok: true, count: audio.length, tracks: audio.slice(0, lim) });
    } catch (error) { sendJson({ ok: false, error: String(error?.message ?? error) }, 500); }
    return;
  }

  async function handleAsmrLearn(context) {
    const { req, url, readBody, sendJson } = context;
    const body = await readBody();
    try {
      log('[asmr] 开始学语气 work=' + body.workId + ' track=' + body.trackIndex + ' clips=' + (body.clips || 2));
      const style = await learnStyle(ROOT, {
        workId: Number(body.workId),
        trackIndex: Number(body.trackIndex) || 0,
        clips: Math.min(6, Number(body.clips) || 2),
        clipSeconds: Number(body.clipSeconds) || 8,
        lang: String(body.lang || 'ja'),
        onLog: (m) => log(m)
      });
      sendJson({ ok: true, style });
    } catch (error) {
      log('[asmr] 学语气失败：' + String(error?.message ?? error));
      sendJson({ ok: false, error: String(error?.message ?? error) }, 500);
    }
    return;
  }

  async function handleAsmrStyles(context) {
    const { req, url, readBody, sendJson } = context;
    try {
      sendJson(listStyles(ROOT, { lang: url.searchParams.get('lang') || '', limit: 30 }));
    } catch (error) { sendJson({ ok: false, error: String(error?.message ?? error) }, 500); }
    return;
  }

  // 【2026-12-08】语音链路观测：队列积压、发送成败、降级记录、最近 50 条明细。
  async function handleVoiceStats(context) {
    const { req, url, readBody, sendJson } = context;
    const recent = (() => {
      try {
        const p = path.join(ROOT, 'state', 'voice-stats.jsonl');
        const rows = fs.readFileSync(p, 'utf8').trim().split(/\r?\n/);
        return rows.slice(-50).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
      } catch { return []; }
    })();
    sendJson({
      ok: true,
      outbox: { pending: deps.voiceOutbox.size(), busy: deps.voiceOutbox.isBusy(), ...deps.voiceOutbox.stats },
      sing: deps.singOutbox.snapshot(),
      recent
    });
    return;
  }

  async function handleSing(context) {
    const { req, url, readBody, sendJson } = context;
    const body = await readBody();
    const gv = voiceProfileGuard(req, body?.key);
    if (gv.error) { sendJson({ ok: false, error: gv.error }, gv.status); return; }
    const originError = body.send === false ? null : v2SessionInterjectionError(req, gv.key, body);
    if (originError) { sendJson({ ok: false, error: originError }, 403); return; }
    const singKey = String(body.key || '').trim();
    const audience=singKey && body.send!==false ? resolveReplyAudienceV2(singKey,body) : null;
    if (audience && deps.mediaBlocked?.(singKey,'sing',audience,true))
      return sendJson({ok:false,error:'对方已拒绝主动唱歌'},409);
    const job = singKey && body.send !== false ? { key: singKey,audience,mediaKind:'sing', ...voiceTaskIdentity(singKey) } : null;
    try {
      log('[sing] 开始唱 ' + String(body.source ?? '').slice(0, 120));
      let announced = false;
      const onSource = async meta => {
        if (!job || !deps.notifySong || announced) return;
        if (!songTaskAllowed(job)) throw new Error('唱歌任务已失效');
        announced = true;
        try { await deps.notifySong(singKey, songAnnouncement(meta)); }
        catch { log('[sing] 报幕未确认，不自动重发'); }
        if (!songTaskAllowed(job)) throw new Error('唱歌任务已失效');
      };
      const info = await singSong(ROOT, {
        ...(job && deps.notifySong ? {onSource} : {}),
        source: body.source,
        voice: body.voice,
        name: body.name,
        separate: body.separate !== false,
        maxSeconds: body.maxSeconds,
        segmentSeconds: body.segmentSeconds,
        split: body.split,
        review: body.review,
        reviewMinScore: body.reviewMinScore,
        autoCloneOriginal: body.autoCloneOriginal,
        ...(typeof body.style === 'string' && body.style.trim() ? { style: body.style.trim() } : {}),
        onLog: (m) => log(m)
      });
      if (body.send === false) { sendJson(info); return; }
      const warning = songReviewWarning(info);
      if (warning && body.forceSend !== true) {
        sendJson({ ...info, sent: [], warning: warning + '要硬发请传 forceSend=true。' });
        return;
      }
      if (!singKey) { sendJson({ ...info, sent: [], warning: '没给 key：只生成了音频，没有发送' }); return; }
      await onSource(info.source);
      const { sent, landed, unconfirmed, cancelled } = await deliverSongV2(singKey, info, () => {
        if (!songTaskAllowed(job)) throw new Error('唱歌任务已失效');
      });
      log('[sing] 已确认 ' + landed + '/' + sent.length + ' 条语音条');
      const notes = [];
      if (cancelled) notes.push('任务已取消，后续分段已停止，请勿整首重发');
      if (unconfirmed) notes.push('有 ' + unconfirmed + ' 段回执未确认，请先核对消息');
      sendJson({ ...info, sent, cancelled, ...(notes.length ? { warning: notes.join('。') } : {}) });
    } catch (error) {
      log('[sing] 失败：' + String(error?.message ?? error));
      sendJson({ ok: false, error: String(error?.message ?? error) }, 500);
    }
    return;
  }

}
