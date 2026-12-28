// 人格卡读取、按对象切人格、热切换提示与注入节奏（从 bridge.js main() 拆出）。
export function createBridgeRoles({
  rolesDir, stateDir, fs, path, cfg, readJsonSafe, atomicWriteJson, readRoleState,
  sanitizeRoleName, buildRoleHintText, personaCapsule, getRoleInjectMaxChars,
  getSocialV2State, getSessionId,
} = {}) {
  // 缓存 key 为两个文件的 mtime，mtime 未变时直接返回，避免每次同步读文件。
  let roleHintCache = { key: '', raw: '' };
  // 原始人格卡（按 mtime 缓存，不截断）。
  function roleRawContent() {
    try {
      const rs = readRoleState();
      if (!rs.role) return '';
      // 读取点也必须校验人格名：写入点（控制台 /role 命令）都过 sanitizeRoleName，
      // 但 state/current-role.json 是**用户可直接编辑**的文件。没有这道校验时，
      // {"role":"../../../../Users/Public/x"} 会让 roles/ 之外的文件被读进来并注入每一条提示词。
      const safeName = sanitizeRoleName(rs.role);
      if (!safeName || safeName.includes('..')) return '';
      const roleFile = path.join(rolesDir, safeName + '.md');
      const resolved = path.resolve(roleFile);
      if (!resolved.startsWith(path.resolve(rolesDir) + path.sep)) return '';
      if (!fs.existsSync(resolved)) return '';
      const stateStat = fs.statSync(path.join(stateDir, 'current-role.json'));
      const roleStat = fs.statSync(roleFile);
      // 缓存 key 必须带上**文件名与文件大小**，不能只看 mtime：
      // ① 有些文件系统 mtime 只有秒级粒度（或时钟回拨），同一 tick 内把角色卡重写成新人格，
      //    两个 mtime 完全相同 → 缓存命中 → 注入的还是旧人格，而且是每条提示词都错；
      //    带上名字后，切换角色（例如 a.md → b.md）永远不会误命中。
      // ② 同名的原地重写若长度变了（大多数编辑都会变），size 变化也能击穿缓存。
      // 代价只是多几次 stat，比"热注入路径上一直发旧人格"划算得多。
      const cacheKey = `${safeName}:${stateStat.mtimeMs}:${stateStat.size}:${roleStat.mtimeMs}:${roleStat.size}`;
      if (roleHintCache.key === cacheKey) return roleHintCache.raw;
      const raw = fs.readFileSync(roleFile, 'utf8');
      roleHintCache = { key: cacheKey, raw };
      return raw;
    } catch {
      return '';
    }
  }
  // 按仿真模式取用：先用标题里的 〔一代〕/〔二代〕 标记筛掉另一模式的专属小节，
  // **再**按上限截断——这样另一模式的内容不会白白占掉本次的注入预算。
  function roleHintForMode(mode) {
    // 选小节、二代过滤、分场景去重与按上限精简统一由 role-card.js 完成，
    // 保证「先筛掉另一模式内容再截断」不会浪费注入预算。
    return buildRoleHintText(roleRawContent(), mode, getRoleInjectMaxChars());
  }
  function currentRoleHint() {
    return roleHintForMode('v1');
  }


  // 【按对象切人格】管理员（ownerQQ）走 state/current-role.json 指定的角色卡（可全尺度），
  // 其他群友固定走「小鲸鱼」人格卡（2026-10-30 起对爸爸放开尺度，群里跟着玩但不起头拐色情）。
  // 人格卡按名字直接读文件，与 currentRoleHint* 解耦，两版互不污染。
  const GUEST_ROLE_NAME = '小鲸鱼';
  function roleCardByName(name, mode) {
    try {
      const safeName = sanitizeRoleName(String(name || ''));
      if (!safeName || safeName.includes('..')) return '';
      const file = path.join(rolesDir, safeName + '.md');
      const resolved = path.resolve(file);
      if (!resolved.startsWith(path.resolve(rolesDir) + path.sep)) return '';
      if (!fs.existsSync(resolved)) return '';
      return buildRoleHintText(fs.readFileSync(resolved, 'utf8'), mode, getRoleInjectMaxChars());
    } catch { return ''; }
  }
  function roleForPromptScope(key, mode) {
    try {
      const st = getSocialV2State(key);
      const lastIn = [...(Array.isArray(st.recentMessages) ? st.recentMessages : [])].reverse().find((m) => m && !m.isSelf);
      const isOwner = !!lastIn?.isOwner;
      const isPrivateChat = String(key || '').startsWith('private:');
      const name = isOwner && (isPrivateChat || cfg.socialV2?.role?.scopeInGroup === true) ? (readRoleState().role || null) : GUEST_ROLE_NAME;
      return { name, hint: name ? roleCardByName(name, mode) : '', scope: isOwner ? 'owner' : 'guest' };
    } catch {
      return { name: GUEST_ROLE_NAME, hint: '', scope: 'unknown' };
    }
  }
  // 【按对象切人格·旧调度路径】退场/主动开话题/摘要投喂也用同一判定，取不到二代状态时退回当前角色卡。
  // 【人格热切换标记】记住每个会话上一轮注入的角色名；换了就插一句话压住历史里旧人格的语气与称呼。
  const ROLE_SWITCH_FILE = path.join(stateDir, 'role-injected.json');
  function roleSwitchNotice(key, roleName) {
    const cur = String(roleName || "").trim();
    let prev = null;
    try {
      const st = readJsonSafe(ROLE_SWITCH_FILE, {});
      prev = st && typeof st[key] === "string" ? st[key] : null;
    } catch (e) { prev = null; }
    // 切回「默认人格」（cur 为空）也必须压一句：否则旧角色卡的语气会一直残留在上下文里。
    if (!cur) {
      if (!prev) return "";
      try {
        const st = readJsonSafe(ROLE_SWITCH_FILE, {});
        delete st[key];
        atomicWriteJson(ROLE_SWITCH_FILE, st);
      } catch (e) { /* 写失败不能中断回合 */ }
      return "【人格已切换·硬约束】上一轮你扮演的是「" + prev + "」，现在回到默认人格（没有角色卡）。之前那些语气、称呼、尺度、口头习惯都属于那张旧卡，不代表现在；从这一句起按你的默认身份说话，不要解释切换、不要提这件事、不要道歉。\n\n";
    }
    if (prev === cur) return "";
    try {
      const st = readJsonSafe(ROLE_SWITCH_FILE, {});
      st[key] = roleName;
      atomicWriteJson(ROLE_SWITCH_FILE, st);
    } catch (e) { /* write failure must not break the turn */ }
    if (!prev) return "";
    return "【人格已切换·硬约束】上一轮你扮演的是「" + prev + "」，现在换成「" + roleName + "」。之前对话里的语气、称呼、尺度、口头习惯都属于上一个人格，不代表现在；从这一句起完全按当前角色卡说话，不要解释切换、不要提这件事、不要道歉。\n\n";
  }
  // [role-switch-marker]
  // 【按对象切人格·旧调度路径】退场/主动开话题/摘要投喂是「对群里所有人说话」，强制微骚版；私聊只有管理员，用当前角色。
  function roleHintForScope(key, mode, forceGuest = false) {
    if (String(key || '').startsWith('private:')) return roleHintForMode(mode);
    if (forceGuest) return roleCardByName(GUEST_ROLE_NAME, mode);
    try {
      const st = getSocialV2State(key);
      const lastIn = [...(Array.isArray(st.recentMessages) ? st.recentMessages : [])].reverse().find((m) => m && !m.isSelf);
      if (lastIn) return (lastIn.isOwner && String(key || '').startsWith('private:')) ? roleHintForMode(mode) : roleCardByName(GUEST_ROLE_NAME, mode);
    } catch { /* 退回默认 */ }
    return roleHintForMode(mode);
  }

  // ── 角色卡注入节奏 ────────────────────────────────────────────────────────
  // 每次唤醒都拼完整角色卡（常见 3~6k 字符 ≈ 2~4k token 输入）成本很高。
  // 策略：① 角色名/卡文件变化 → 立刻全量注入并重置计数；
  //       ② 之后每 injectEveryNWakes 次唤醒注入一次全卡；
  //       ③ 其余唤醒只给一行提醒（模型已在本会话里看过卡，且随时可 qq_get_prompt 复查）。
  // 计数按会话存 state/role-inject.json —— 不能塞进 getSocialV2State()：
  // social-v2.json 的持久化只写白名单字段，自定义字段会被静默丢弃。
  function roleCardSignature(roleName = null) {
    const rs = readRoleState();
    const role = String(roleName ?? rs.role ?? '').trim();
    if (!role) return '';
    const safeName = sanitizeRoleName(role);
    if (!safeName) return '';
    try {
      const st = fs.statSync(path.join(rolesDir, safeName + '.md'));
      return `${safeName}:${Math.round(st.mtimeMs)}:${st.size}`;
    } catch {
      return `${safeName}:missing`;
    }
  }

  const ROLE_INJECT_FILE = path.join(stateDir, 'role-inject.json');
  let roleInjectMap = null;
  function invalidateRoleAfterCompaction(slot) {
    const store = roleInjectStore();
    if (!store[slot]) return;
    delete store[slot];
    saveRoleInjectStore();
  }

  function roleInjectStore() {
    if (roleInjectMap) return roleInjectMap;
    try { roleInjectMap = JSON.parse(fs.readFileSync(ROLE_INJECT_FILE, 'utf8')) || {}; }
    catch { roleInjectMap = {}; }
    return roleInjectMap;
  }
  function saveRoleInjectStore() {
    try {
      fs.mkdirSync(stateDir, { recursive: true });
      atomicWriteJson(ROLE_INJECT_FILE, roleInjectMap ?? {});
    } catch {}
  }

  /**
   * 决定这次唤醒注入「全卡」还是「一行提醒」。
   * @param {string|null} key 会话 key（null = 不计数，直接全量）
   * @param {{ allowStub?: boolean, forceFull?: boolean }} opts
   * @returns {{ text: string, full: boolean }}
   */
  function roleForWake(key, { allowStub = true, forceFull = false, roleName = null } = {}) {
    const rs = readRoleState();
    // roleName 让「按对象切人格」也能吃节奏注入：管理员槽传 current-role 的角色，
    // 群友槽传 GUEST_ROLE_NAME，两者各记各的计数（sig 里带角色名）。
    const role = String(roleName ?? rs.role ?? '').trim();
    if (!role) return { text: '', full: false };
    const every = Math.max(1, Number(cfg.role?.injectEveryNWakes) || 4);
    // 签名里带上**当前 DSH 会话 id**：/reset、换模式、换 preset 都会重建会话，
    // 新会话的上下文是空的，必须立刻重新全量注入 —— 只按角色卡文件签名的话，
    // 计数器会跨会话延续，重置后前几轮只有一行提醒、人格等于没注入。
    const sessionTag = key ? String(getSessionId(key) ?? '') : '';
    const sig = `${roleCardSignature(role)}@${sessionTag}`;
    // 非当前角色（群友槽）不能走 currentRoleHintV2（那读的是 current-role.json），按名字直接读卡。
    const fullText = () => (role !== String(rs.role ?? '').trim() ? (roleCardByName(role, 'v2') || '') : currentRoleHintV2());
    let full = true;
    if (key && allowStub) {
      const store = roleInjectStore();
      const rec = store[key] && typeof store[key] === 'object' ? store[key] : { sig: '', n: 0 };
      const n = Math.max(0, Number(rec.n) || 0);
      const now = Date.now();
      // 同一次唤醒里 buildWakePromptV2 可能被调用两次（投递 + 复核），
      // 8 秒内重复构建沿用上次判定，避免「每 4 轮」被消耗成「每 2 轮」。
      const dedupeMs = Number.isFinite(Number(cfg.role?.injectDedupeWindowMs)) ? Number(cfg.role.injectDedupeWindowMs) : 8000;
      const sameWake = dedupeMs > 0 && rec.lastAt && now - Number(rec.lastAt) < dedupeMs && rec.sig === sig;
      if (rec.sig !== sig) {
        rec.sig = sig;
        rec.n = 1;
        rec.lastFull = true;
        rec.lastAt = now;
        full = true;
      } else if (sameWake) {
        full = forceFull || rec.lastFull === true;
        rec.lastFull = full;
      } else {
        full = forceFull || every <= 1 || n % every === 0;
        rec.n = n + 1;
        rec.lastFull = full;
        rec.lastAt = now;
      }
      store[key] = rec;
      saveRoleInjectStore();
    }
    if (!full) {
      const card = fullText();
      const core = card.length > 1500 ? personaCapsule(card, 1100) : '';
      return {
        text: `【当前角色】${role}。角色卡已在本会话前面完整给过，沿用卡里的称呼和语气。需要复核时调用 qq_get_prompt。${core ? '\n【角色要点】\n' + core : ''}`,
        full: false
      };
    }
    return { text: fullText(), full: true };
  }

  function currentRoleHintV2() {
    // 二代的一代指令过滤 + 回复示例空格改写已移入 role-card.js 的 buildRoleHintText，
    // 与按预算精简走同一条管线，避免先截断再过滤浪费角色卡预算。
    return roleHintForMode('v2');
  }
  return {
    GUEST_ROLE_NAME, roleRawContent, roleHintForMode, currentRoleHint,
    roleCardByName, roleForPromptScope, roleSwitchNotice, roleHintForScope,
    roleCardSignature, invalidateRoleAfterCompaction, roleInjectStore, saveRoleInjectStore,
    roleForWake, currentRoleHintV2,
  };
}
