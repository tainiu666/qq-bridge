export function createMessageCommands(deps) {
  const {
    log, resetConversation, sendToQQ, readRoleState, GUEST_ROLE_NAME, allowed, sanitizeRoleName, listRoles,
    writeRoleState, path, ROOT, fs, describeEmotion, emotionCfgOf, resetMood, saveEmotionStore,
    listAttitude, describeAttitude, forgive,
  } = deps;

  async function handleChatCommand({ isOwner, key, plainContent, kind, id, roleState, cfg }) {
    if (!isOwner) {
      log(`忽略非管理员斜杠命令 ${key}`);
      return true;
    }
    if (plainContent === '/reset' || plainContent === '/new') {
      const old = deps.state.sessions[key];
      if (old) {
        await resetConversation(key, old);
        await sendToQQ(key, '已重置会话，下次消息将开新上下文');
      }
      return true;
    }
    if (plainContent === '/status') {
      const rs = readRoleState();
      const modeLabel = { chat: '聊天', reserved: '一代仿真', reserved2: '二代仿真', 'closed-agent': '封闭 Agent' };
      const localRole = kind === 'private' || cfg.socialV2?.role?.scopeInGroup === true ? rs.role : GUEST_ROLE_NAME;
      await sendToQQ(key, [
        '会话 ' + key + '（' + (deps.state.sessions[key] || '未创建') + '）',
        '运行模式 ' + (modeLabel[deps.currentMode] || deps.currentMode) + ' · 全局发言 ' + (rs.mode === 'silent' ? '静默' : '正常'),
        '白名单 ' + (allowed(kind, id, cfg) ? '通过' : '拦截') + ' · 当前对你使用的角色 ' + (localRole || '默认')
      ].join('\n'));
      return true;
    }
    if (plainContent === '/role' || plainContent.startsWith('/role ')) {
      const requestedRole = plainContent.slice(5).trim();
      const name = sanitizeRoleName(requestedRole);
      if (!requestedRole) {
        await sendToQQ(key, '全局管理员角色 ' + (roleState.role || '默认') + '\n可选角色 ' + (listRoles().join('、') || '无') + '\n/role 角色名 切换，/role off 清除。');
        return true;
      }
      if (requestedRole === 'off' || requestedRole === 'clear') {
        writeRoleState(null, roleState.mode);
        await sendToQQ(key, '已清除全局管理员角色。');
      } else {
        const roleFile = path.join(ROOT, 'roles', name + '.md');
        if (!fs.existsSync(roleFile)) {
          await sendToQQ(key, `角色「${name}」不存在。角色文件放 qq-bridge/roles/ 目录。`);
        } else {
          writeRoleState(name, roleState.mode);
          await sendToQQ(key, `全局管理员角色已切换为「${name}」。`);
        }
      }
      return true;
    }
    if (plainContent === '/silent' || plainContent === '/quiet') {
      writeRoleState(roleState.role, 'silent');
      await sendToQQ(key, '已开启全局静默，所有会话仅响应管理员。');
      return true;
    }
    if (plainContent === '/active' || plainContent === '/speak') {
      writeRoleState(roleState.role, 'active');
      await sendToQQ(key, '已关闭全局静默，恢复正常回复。');
      return true;
    }
    // 管理员调试用：她现在什么心情、心里怎么排这几个人、语音会被偏成什么样。
    if (plainContent === '/心情' || plainContent === '/mood') {
      await sendToQQ(key, describeEmotion(deps.emotionStore, key, emotionCfgOf(cfg), {
        ownerQQ: String(cfg?.ownerQQ ?? ''),
        ownerLabel: '管理员',
        nowMs: Date.now()
      }));
      return true;
    }
    // 只是把心情拨回基线：关系、记仇、好感一个人都不动（那是 /原谅 的事）。
    if (plainContent === '/心情重置' || plainContent === '/mood-reset') {
      resetMood(deps.emotionStore, key, emotionCfgOf(cfg), Date.now());
      saveEmotionStore();
      await sendToQQ(key, '心情调回基线了（记仇和关系没动，要清记仇用 /原谅）。');
      return true;
    }
    if (plainContent === '/脾气' || plainContent === '/attitude') {
      const entries = listAttitude(deps.emotionStore, key, { cfg: emotionCfgOf(cfg).grudge });
      await sendToQQ(key, describeAttitude(entries));
      return true;
    }
    if (plainContent === '/原谅' || plainContent === '/forgive') {
      const result = forgive(deps.emotionStore, key, '', { cfg: emotionCfgOf(cfg) });
      if (result.changed) saveEmotionStore();
      await sendToQQ(key, result.changed ? `已把 ${result.affected.length} 个人从脾气名单里划掉（只清本会话，好感也回正）。` : '脾气名单本来就是空的。');
      return true;
    }
    if (/^\/(原谅|forgive)\s+.+$/.test(plainContent)) {
      const who = plainContent.replace(/^\/(原谅|forgive)\s+/, '').trim();
      const result = forgive(deps.emotionStore, key, who, { cfg: emotionCfgOf(cfg) });
      if (result.changed) saveEmotionStore();
      let reply;
      if (result.changed) {
        const names = [...new Set((result.affected || []).map((a) => a.name).filter(Boolean))];
        reply = `已原谅「${names.join('、') || who}」（只清本会话，好感也回正）。`;
      } else if (result.reason === 'ambiguous') {
        const names = [...new Set((result.candidates || []).map((c) => c.name).filter(Boolean))].slice(0, 6);
        reply = `「${who}」对上了好几个人（${names.join('、')}），请用 QQ 号或更完整的名字。`;
      } else if (result.reason === 'not-found') {
        reply = `脾气名单里没有「${who}」。`;
      } else {
        reply = `「${who}」没欠着记仇，不用原谅。`;
      }
      await sendToQQ(key, reply);
      return true;
    }
    // 其余 / 开头内容照常发给 DSH（DSH 的斜杠命令原样执行，如 /model）
    return false;
  }

  return { handleChatCommand };
}
