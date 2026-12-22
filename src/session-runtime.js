import fs from 'node:fs';
import path from 'node:path';

export function createSessionRuntime(deps) {
  const {
    getState, getSessionEpoch, getCurrentMode, getDshPresetIds,
    slotKeyForScope, sessionPolicy, isSessionAllowedInCurrentMode, modePreset,
    isCurrentSession, ensureChatModel, retireSession, retireSessionOne,
    sessionCreation, unwrap, encodeSelfKey, withTimeout, saveState, log,
    BOUND_SESSION_ID_RE, cfg, api, reverse, STATE_DIR, DSH_CONTROL_TIMEOUT_MS,
  } = deps;

  async function ensureSession(key, scope) {
    // 作用域和历史槽位的兼容规则由调用方统一决定。
    const slot = slotKeyForScope(key, scope);
    const epoch = getSessionEpoch();
    const policy = sessionPolicy(slot);
    if (!isSessionAllowedInCurrentMode(key)) throw new Error(`当前模式不允许会话 ${key}`);
    let existing = getState().sessions[slot];
    // 升级兼容：旧版本建的会话 id 由 DSH 自生成（session-…），解不出 QQ 会话 key，
    // 新的执行期闸门会把这类会话的全部带 key 工具调用拒掉（表现为「机器人突然不能用
    // 任何 QQ 工具」）。这里一次性退役重建；历史仍留在 DSH 里，不会丢。
    if (existing && !BOUND_SESSION_ID_RE.test(String(existing))) {
      log(`会话 ${slot} 的 id 不是执行期绑定形态（${existing}），退役并按新规则重建`);
      retireSession(slot, existing);
      existing = getState().sessions[slot];
    }
    if (existing) {
      // reset/清空工作区期间旧映射可能尚未清理；发现代际不匹配必须丢弃旧会话，防止复活。
      if (!isCurrentSession(slot, existing)) {
        retireSession(slot, existing);
      } else {
        const applied = await ensureChatModel(existing);
        // DSH 侧会话已不存在（DSH 重启、异常退出、归档竞态）：本地映射已经失效，
        // 必须退役并重建，否则每条消息都会对着一个不存在的会话重试 selectModel。
        if (applied === 'corrupt') {
          if (epoch !== getSessionEpoch() || !isCurrentSession(slot, existing)) throw new Error('会话已更换，停止恢复旧会话');
          retireSessionOne(slot, existing, { preserveConversation: true, keepStoredLog: true });
          log('[自愈] 当前会话日志损坏，保留旧日志并重新建立会话');
        } else if (applied === 'not-found') {
          log(`会话 ${slot} 在 DSH 侧已不存在，退役本地映射并在本次调用中重建`);
          retireSession(slot, existing);
        } else {
          if (epoch !== getSessionEpoch() || !isCurrentSession(slot, existing)) throw new Error('会话创建期间已重置或权限已变化');
          return existing;
        }
      }
    }
    // 并发创建合并、跨代隔离与过期丢弃统一交给纯模块 session-creation.js；
    // 这里只注入权限、preset 校验、状态提交与归档副作用。
    return sessionCreation.ensure({
      slot, epoch, policy,
      isAllowed: () => isSessionAllowedInCurrentMode(key),
      isCurrent: () => epoch === getSessionEpoch() && policy === sessionPolicy(slot),
      existing: () => {
        const sid = getState().sessions[slot];
        return sid && isCurrentSession(slot, sid) ? sid : null;
      },
      create: async () => {
        const dir = cfg.sessionCwd ? String(cfg.sessionCwd) : path.join(STATE_DIR, 'agents');
        fs.mkdirSync(dir, { recursive: true });
        let sessionId;
        let lastError = null;
        const preset = modePreset(key, getCurrentMode(), cfg);
        // 非 closed-agent（chat / reserved / reserved2，会话可能属于 QQ 群）必须 fail-closed：
        // 拿不到 qq-chat* 就拒绝建会话，绝不让 DSH 用默认 preset（standard）顶上——那会把
        // bash/文件读写等本地工具暴露给 QQ 群里的任何人（见 RULES.md「无本地工具」）。
        // closed-agent 仅 owner 私聊、本来就用完整工具面，回退不构成提权。
        const strictPreset = getCurrentMode() !== 'closed-agent';
        if (strictPreset && !preset) {
          const mode = getCurrentMode();
          const wanted = mode === 'reserved2' ? (cfg.socialV2?.agentPreset || cfg.agentPreset) : cfg.agentPreset;
          throw new Error(`拒绝为 ${key} 创建会话：模式 ${mode} 需要 preset "${wanted}"，但它不在 DSH 可用清单中（${getDshPresetIds().join(', ') || '未知'}）。回退到 DSH 默认 preset 会把本地工具暴露给 QQ 群；请先运行 node scripts/setup-dsh.mjs 并重启 DSH。`);
        }
        // 归组：所有 QQ 会话挂到同一个 workspace（幂等创建），GUI 里不再散落「未分组」
        // 创建顺序有安全含义：
        //   1) workspace + agentPreset —— 正常路径；
        //   2) workspace 无 preset     —— 仅 closed-agent 允许的降级（那里本就是完整工具面）；
        //      群聊模式绝不走这一步：DSH 会给「无 preset 会话」套上默认 preset（standard）。
        for (const withPreset of strictPreset ? [true] : [true, false]) {
          try {
            const wsValue = unwrap(await api.workspace.create({ path: dir }), 'workspace.create');
            if (wsValue.created && cfg.workspaceTitle) {
              await api.workspace.rename({ workspaceId: wsValue.workspace.workspaceId, title: cfg.workspaceTitle });
            }
            const params = { workspaceId: wsValue.workspace.workspaceId };
            if (withPreset && preset) params.agentPreset = preset;
            // 预分配带会话身份的 sessionId：preset 里的 qq-tool-restrict 守卫据此判断
            // 「这次调用是不是当前会话」，这个值模型看不到也改不了（见 encodeSelfKey）。
            const boundSessionId = encodeSelfKey(key);
            if (boundSessionId) params.sessionId = boundSessionId;
            const value = unwrap(await api.sessions.create(params), 'session.create');
            sessionId = value.sessionId;
            if (withPreset && preset) {
              log(`会话 ${key} 已挂载 preset ${preset}`);
            } else if (preset) {
              log(`⚠️ 会话 ${key} 未能挂载 preset ${preset}（${lastError?.message ?? '未知原因'}），已降级为无 preset 会话；请检查 ~/.dsh/.agent-presets/${preset} 后重启 DSH`);
            }
            break;
          } catch (error) {
            lastError = error;
          }
        }
        if (!sessionId) {
          const mode = getCurrentMode();
          throw new Error(`无法为 ${key} 创建 DSH 会话（模式 ${mode}，preset ${preset ?? '无'}）：${lastError?.message ?? '未知原因'}。已拒绝退化为 DSH 默认 preset 会话——那会把本地工具暴露给 QQ 群。`);
        }
        // 新版 DSH 事件流需要显式 follow 该会话，否则收不到 turn 事件。
        api.events.follow(sessionId);
        return sessionId;
      },
      commit: async (sessionId) => {
        const state = getState();
        state.sessions[slot] = sessionId;
        state.sessionPolicies[slot] = policy;
        reverse.set(sessionId, slot);
        saveState();
        await ensureChatModel(sessionId);
        if (epoch !== getSessionEpoch() || !isCurrentSession(slot, sessionId)) {
          if (getState().sessions[slot] === sessionId) retireSession(slot);
          throw new Error('会话创建期间已重置或权限已变化');
        }
        const mode = getCurrentMode();
        log(`新会话 ${key} -> ${sessionId}（模式 ${mode}，preset: ${modePreset(key, mode, cfg) ?? '默认'}）`);
        return sessionId;
      },
      discard: async (sessionId) => {
        if (getState().sessions[slot] === sessionId) {
          retireSession(slot);
          return;
        }
        try { await withTimeout(api.workspace.archiveSession({ sessionId }), DSH_CONTROL_TIMEOUT_MS, 'archiveSession'); } catch {}
      },
      onDiscard: (sessionId) => {
        log(`会话创建期间发生 reset，丢弃 ${key} 的新会话（${sessionId}）`);
      },
      allowedError: () => new Error(`当前模式不允许会话 ${key}`),
      staleError: () => new Error('会话创建期间已重置或权限已变化'),
      discardError: () => new Error('会话创建期间已重置，丢弃新会话'),
    });
  }

  return { ensureSession };
}
