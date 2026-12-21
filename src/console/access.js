export function registerAccessRoutes(on, deps) {
  const {
    cfg, configStore, normalizeOwnerQQ, reconcileSessionPolicies, log
  } = deps;
  // ── 白名单可视化编辑（写 config.json + 热更新内存） ───────────────────

  on('GET', '/api/whitelist', ({ sendJson }) => {
    sendJson({ allow: cfg.allow ?? { private: [], groups: [] }, deny: cfg.deny ?? { private: [], groups: [] }, ownerQQ: cfg.ownerQQ ?? null });
  });

  on('POST', '/api/whitelist', async ({ readBody, sendJson }) => {
    const body = await readBody();
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      sendJson({ ok: false, error: '名单格式无效' }, 400);
      return;
    }
    const lists = {};
    for (const group of ['allow', 'deny']) {
      lists[group] = {};
      if (body[group] === undefined) continue;
      if (!body[group] || typeof body[group] !== 'object' || Array.isArray(body[group])) {
        sendJson({ ok: false, error: group + ' 名单格式无效' }, 400);
        return;
      }
      for (const field of ['private', 'groups']) {
        const ids = body[group][field];
        if (ids === undefined) continue;
        if (!Array.isArray(ids) || ids.some((id) => !['number', 'string'].includes(typeof id)
            || !/^\d+$/.test(String(id).trim()) || !Number.isSafeInteger(Number(id)) || Number(id) <= 0)) {
          sendJson({ ok: false, error: group + '.' + field + ' 仅接受正整数号码，本次修改未保存' }, 400);
          return;
        }
        lists[group][field] = [...new Set(ids.map(Number))];
      }
    }
    // fail-fast：配置文件损坏时直接 500，绝不回写，避免把整个配置清成只剩 allow/deny/ownerQQ
    const file = configStore.read();
    const allow = {
      private: lists.allow.private ?? (file.allow?.private ?? []),
      groups: lists.allow.groups ?? (file.allow?.groups ?? [])
    };
    const deny = {
      private: lists.deny.private ?? (file.deny?.private ?? []),
      groups: lists.deny.groups ?? (file.deny?.groups ?? [])
    };
    // 管理员 QQ 可在控制台输入；空值=清除管理员（fail-closed），非法值拒绝写入。
    let ownerQQ = cfg.ownerQQ ?? null;
    if (body.ownerQQ !== undefined) {
      try {
        ownerQQ = normalizeOwnerQQ(body.ownerQQ);
      } catch (error) {
        sendJson({ ok: false, error: error?.message ?? 'ownerQQ 无效' }, 400);
        return;
      }
    }
    file.allow = allow;
    file.deny = deny;
    file.ownerQQ = ownerQQ;
    configStore.write(file);
    cfg.allow = { private: allow.private, groups: allow.groups };
    cfg.deny = { private: deny.private, groups: deny.groups };
    cfg.ownerQQ = ownerQQ;
    deps.syncOwnerRelation?.();
    reconcileSessionPolicies();
    log(`控制台：白名单已更新（群: ${allow.groups.join(',') || '无'}，私聊: ${allow.private.join(',') || '无'}，管理员: ${ownerQQ ?? '未设置'}）`);
    sendJson({ ok: true, allow, deny, ownerQQ });
  });
}
