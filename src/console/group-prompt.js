import { groupToolNames } from './group-access.js';
import { VOICE_INPUT_TOOLS } from '../social-tool-flags.js';

function voiceSummary(voice, toolsEnabled, voiceLibrary) {
  if (!voice.enabled) return { enabled: false };
  const files = toolsEnabled ? voiceLibrary() : [];
  return {
    enabled: true,
    total: files.length,
    names: files.slice(0, 12).map(file => file.name),
    maxSeconds: voice.maxSeconds,
    hint: '点歌放原曲写 [play:歌名 歌手]，歌手可省。' + (toolsEnabled
      ? '可用 qq_list_voices 查看语音库，再用 qq_send_voice 把其中一个当语音发出去'
      : '语音用 [voice:要说的话]，唱歌用 [sing:歌名或链接]。')
  };
}

export function registerGroupPromptRoutes(on, deps) {
  const {
    authorizeGroup, getSocialV2State, cfg, syncStickerLibrary, readRoleState, normalizeSocialToolFlags,
    voiceCfg, stickerEnabled, selfIdentityTextV2, roleForPromptScope, groupReplyStyleV2, replyTimingV2,
    unreadCountV2, computeWakeSafetyV2, slotScopeOfToken, formatMemoryV2, formatParticipationV2,
    confirmedSlangListV2, buildSlangContext, buildStickerContext, buildStickerStrategyHint,
    stickerPromptHint, voiceLibrary, initialPrompts, initialPromptMaxChars, canonicalV2Key, setInitialPrompt,
    log
  } = deps;

  on('GET', '/api/socialV2/prompt', async ({ req, url, sendJson }) => {
    const key = String(url.searchParams.get('key') ?? '').trim();
    if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
    if (!authorizeGroup(req, key, 'getPrompt', sendJson)) return;
    const st = getSocialV2State(key);
    // 让 prompt 里的表情摘要尽量新鲜：按 TTL 同步一次 QQ 收藏表情（失败不阻塞）。
    if (cfg.socialV2?.sticker?.enabled !== false) {
      try { await syncStickerLibrary(false); } catch {}
    }
    const roleState = readRoleState();
    const tools = normalizeSocialToolFlags(cfg.socialV2?.tools);
    const voice = voiceCfg();
    const stickerToolFlags = new Set(['listStickers', 'getStickerImage', 'sendSticker', 'setStickerRemark', 'stickerNote', 'collectSticker']);
    const enabledTools = [];
    for (const [flag, name] of Object.entries(groupToolNames)) {
      if (!tools[flag] || (stickerToolFlags.has(flag) && !stickerEnabled())) continue;
      if (flag === 'sendVoice' && !voice.enabled) continue;
      enabledTools.push(name);
    }
    if (tools.sendVoice) enabledTools.push(VOICE_INPUT_TOOLS.join(' / '));
    sendJson({
      ok: true,
      key,
      time: new Date().toISOString(),
      // 机器人自己的身份：agent 需要它才能把「@樰」对到自己身上（issue #29）。
      self: {
        nickname: deps.selfDisplayName || null,
        userId: deps.selfUserId || null,
        line: selfIdentityTextV2().trim() || null
      },
      role: roleForPromptScope(key, deps.currentMode === 'reserved2' ? 'v2' : 'v1'),
      ...(deps.currentMode === 'reserved2' && key.startsWith('group:') ? { replyStyle: groupReplyStyleV2().trim() } : {}),
      recommended: cfg.socialV2?.provideRecommendations === false ? null : {
        wake: cfg.socialV2?.wake ?? {},
        send: cfg.socialV2?.send ?? {},
        wait: cfg.socialV2?.wait ?? {},
        proactive: cfg.socialV2?.proactive ?? {}
      },
      enabledTools,
      replyTiming: replyTimingV2(key, st),
      unreadCount: unreadCountV2(st),
      recentCount: st.recentMessages.length,
      currentWakeConfig: st.wakeConfig,
      wakeSafety: computeWakeSafetyV2(st.wakeConfig),
      // 记忆只回本槽那一份：群友槽的令牌看不到管理员槽的记忆（反之亦然）。
      memoryScope: slotScopeOfToken(key, req.headers['x-agent-token']) === 'owner' ? 'owner' : 'guest',
      memory: formatMemoryV2(st, slotScopeOfToken(key, req.headers['x-agent-token']) === 'owner' ? 'owner' : 'guest'),
      participation: formatParticipationV2(st),
      slang: {
        enabled: cfg.slang?.enabled !== false,
        entries: confirmedSlangListV2(key),
        block: buildSlangContext(deps.slangEntries, cfg.slang?.injectMax ?? 8, key)
      },
      stickers: {
        enabled: cfg.socialV2?.sticker?.enabled !== false,
        total: deps.stickerEntries.length,
        context: cfg.socialV2?.sticker?.includeInPrompt !== false ? buildStickerContext(deps.stickerEntries, cfg.socialV2?.sticker?.promptMaxStickers ?? 8, key) : '',
        strategy: cfg.socialV2?.sticker?.includeInPrompt !== false ? buildStickerStrategyHint() : '',
        nekowhale: cfg.socialV2?.sticker?.includeInPrompt !== false ? stickerPromptHint() : ''
      },
      voices: voiceSummary(voice, tools.sendVoice, voiceLibrary)
    });
  });

  on('GET', '/api/socialV2/initial-prompt', ({ url, sendJson }) => {
    const key = String(url.searchParams.get('key') ?? '').trim();
    if (!key) {
      const entries = [...initialPrompts.entries()]
        .map(([entryKey, entry]) => ({
          key: entryKey,
          chars: entry.text.length,
          createdAt: entry.createdAt || 0,
          updatedAt: entry.updatedAt || 0,
          preview: entry.text.replace(/\s+/g, ' ').slice(0, 80)
        }))
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      sendJson({ ok: true, entries, maxChars: initialPromptMaxChars(), writable: deps.initialPromptsWritable });
      return;
    }
    const canonical = canonicalV2Key(key);
    if (!canonical) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
    const entry = initialPrompts.get(canonical) ?? null;
    sendJson({
      ok: true,
      key: canonical,
      exists: !!entry,
      text: entry?.text ?? '',
      createdAt: entry?.createdAt || 0,
      updatedAt: entry?.updatedAt || 0,
      maxChars: initialPromptMaxChars(),
      writable: deps.initialPromptsWritable
    });
  });

  on('POST', '/api/socialV2/initial-prompt', async ({ readBody, sendJson }) => {
    const body = await readBody();
    const key = String(body.key ?? '').trim();
    const explicitDelete = body.delete === true;
    // 只接受 { key, text: string } 或 { key, delete: true }：
    // 缺 text 时不当作"清空"（否则一次漏字段的调用就把操作者写的内容删了）。
    if (!explicitDelete && typeof body.text !== 'string') {
      sendJson({ ok: false, error: 'text 必须是字符串（留空表示删除），或用 delete:true 显式删除' }, 400);
      return;
    }
    const result = setInitialPrompt(key, explicitDelete ? '' : body.text);
    if (!result.ok) { sendJson({ ok: false, error: result.error }, result.statusCode ?? 400); return; }
    log(`控制台：${result.deleted ? '已删除' : '已保存'}会话初始提示词 ${result.key}${result.deleted ? '' : `（${result.chars} 字符，仅首次唤醒注入）`}`);
    sendJson({
      ok: true,
      key: result.key,
      deleted: result.deleted,
      chars: result.chars,
      exists: !!result.entry,
      updatedAt: result.entry?.updatedAt || 0,
      maxChars: initialPromptMaxChars()
    });
  });
}
