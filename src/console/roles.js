export function registerRolesRoutes(on, deps) {
  const {
    readRoleState, sanitizeRoleName, fs, path, ROOT, writeRoleState, log, roleSummaries, ROLE_NAME_MAX,
    ROLE_CONTENT_MAX_BYTES, validateRoleName, roleFilePath, readRoleContent, roleWarnings, roleCharStats,
    roleSectionReport, applyRoleInjectLimit, readConfigObject, atomicWriteJson, cfg, validateRoleContent,
    writeRoleContent
  } = deps;

  on('POST', '/api/role', async ({ readBody, sendJson }) => {
    const body = await readBody();
    const rs = readRoleState();
    if (body.role && typeof body.role === 'string') {
      const name = sanitizeRoleName(body.role);
      if (!fs.existsSync(path.join(ROOT, 'roles', name + '.md'))) {
        sendJson({ ok: false, error: `角色「${name}」不存在（roles/${name}.md）` }, 400);
        return;
      }
      writeRoleState(name, rs.mode);
      log(`控制台：角色已设置为 ${name}`);
      sendJson({ ok: true, role: name });
    } else {
      writeRoleState(null, rs.mode);
      log('控制台：角色已清除');
      sendJson({ ok: true, role: null });
    }
  });

  on('POST', '/api/role-mode', async ({ readBody, sendJson }) => {
    const body = await readBody();
    const rs = readRoleState();
    const mode = body.mode === 'silent' ? 'silent' : 'active';
    writeRoleState(rs.role, mode);
    log(`控制台：静默模式 ${mode === 'silent' ? '开启' : '关闭'}`);
    sendJson({ ok: true, roleMode: mode });
  });
  // ── 人格管理 ──────────────────────────────────────────────────────────

  on('GET', '/api/roles', ({ sendJson }) => {
    const rs = readRoleState();
    const summaries = roleSummaries();
    sendJson({
      // roles 保持「人格名字符串数组」的既有契约（scripts/test-console.mjs 等调用方依赖它）；
      // 富信息放在 summaries 里，新老调用方互不影响。
      roles: summaries.map((role) => role.name),
      summaries,
      current: rs.role ?? null,
      limits: { nameMax: ROLE_NAME_MAX, contentMaxBytes: ROLE_CONTENT_MAX_BYTES, injectMaxChars: deps.roleInjectMaxChars },
    });
  });

  on('GET', '/api/roles/content', ({ url, sendJson }) => {
    let name;
    try { name = validateRoleName(url.searchParams.get('name')); } catch (error) { sendJson({ ok: false, error: error.message }, 400); return; }
    if (!fs.existsSync(roleFilePath(name))) { sendJson({ ok: false, error: `人格「${name}」不存在` }, 404); return; }
    const content = readRoleContent(name);
    sendJson({
      ok: true,
      name,
      content,
      chars: content.length,
      bytes: Buffer.byteLength(content, 'utf8'),
      warnings: roleWarnings(content),
      limits: { injectMaxChars: deps.roleInjectMaxChars },
      stats: roleCharStats(content),
      // 每个小节在各模式下是否会被注入，供控制台预览「这条规则到底生不生效」
      sections: { v1: roleSectionReport(content, 'v1'), v2: roleSectionReport(content, 'v2') },
    });
  });

  on('POST', '/api/roles/limit', async ({ readBody, sendJson }) => {
    const body = await readBody();
    const next = applyRoleInjectLimit(body.maxInjectChars);
    const configFile = path.join(ROOT, 'config.json');
    try {
      const file = deps.configStore ? { ...(deps.configStore.read() ?? {}) } : readConfigObject(configFile);
      file.role = { ...(file.role ?? {}), maxInjectChars: next };
      if (deps.configStore) {
        deps.configStore.backup();
        deps.configStore.write(file);
      } else {
        atomicWriteJson(configFile, file);
      }
    } catch (error) {
      sendJson({ ok: false, error: `写入失败：${error?.message ?? error}` }, 500);
      return;
    }
    cfg.role = { ...(cfg.role ?? {}), maxInjectChars: next };
    deps.roleInjectMaxChars = next;
    log(`控制台：人格注入上限已设为 ${next} 字符（下一条消息生效）`);
    sendJson({ ok: true, maxInjectChars: next, limits: { injectMaxChars: next } });
  });

  on('POST', '/api/roles/create', async ({ readBody, sendJson }) => {
    const body = await readBody();
    let name; let content;
    try { name = validateRoleName(body.name); content = validateRoleContent(body.content); }
    catch (error) { sendJson({ ok: false, error: error.message }, 400); return; }
    if (fs.existsSync(roleFilePath(name))) { sendJson({ ok: false, error: `人格「${name}」已存在` }, 400); return; }
    writeRoleContent(name, content);
    log(`控制台：创建人格「${name}」（${content.length} 字符）`);
    sendJson({ ok: true, role: name, warnings: roleWarnings(content) });
  });

  on('POST', '/api/roles/update', async ({ readBody, sendJson }) => {
    const body = await readBody();
    let name; let content;
    try { name = validateRoleName(body.name); content = validateRoleContent(body.content); }
    catch (error) { sendJson({ ok: false, error: error.message }, 400); return; }
    if (!fs.existsSync(roleFilePath(name))) { sendJson({ ok: false, error: `人格「${name}」不存在` }, 404); return; }
    writeRoleContent(name, content);
    log(`控制台：更新人格「${name}」（${content.length} 字符）`);
    sendJson({ ok: true, role: name, chars: content.length, warnings: roleWarnings(content) });
  });

  on('POST', '/api/roles/rename', async ({ readBody, sendJson }) => {
    const body = await readBody();
    let from; let to; let content;
    try {
      from = validateRoleName(body.from);
      to = validateRoleName(body.to);
      if (Object.hasOwn(body, 'content')) content = validateRoleContent(body.content);
    }
    catch (error) { sendJson({ ok: false, error: error.message }, 400); return; }
    if (from === to) { sendJson({ ok: true, role: to, renamed: false }); return; }
    if (!fs.existsSync(roleFilePath(from))) { sendJson({ ok: false, error: `人格「${from}」不存在` }, 404); return; }
    if (fs.existsSync(roleFilePath(to))) { sendJson({ ok: false, error: `人格「${to}」已存在` }, 400); return; }
    const rs = readRoleState();
    const switched = rs.role === from;
    if (content) writeRoleContent(to, content);
    else fs.renameSync(roleFilePath(from), roleFilePath(to));
    let followed = false;
    try {
      if (switched) {
        writeRoleState(to, rs.mode);
        followed = true;
      }
      if (content) fs.unlinkSync(roleFilePath(from));
    } catch (error) {
      if (followed) writeRoleState(from, rs.mode);
      if (content) fs.unlinkSync(roleFilePath(to));
      else fs.renameSync(roleFilePath(to), roleFilePath(from));
      throw error;
    }
    log(`控制台：人格重命名「${from}」→「${to}」${switched ? '（当前启用中，已跟随切换）' : ''}`);
    sendJson({ ok: true, role: to, renamed: true, currentFollowed: switched, warnings: content ? roleWarnings(content) : [] });
  });

  on('POST', '/api/roles/delete', async ({ readBody, sendJson }) => {
    const body = await readBody();
    let name;
    try { name = validateRoleName(body.name); } catch (error) { sendJson({ ok: false, error: error.message }, 400); return; }
    if (!fs.existsSync(roleFilePath(name))) { sendJson({ ok: false, error: `人格「${name}」不存在` }, 404); return; }
    fs.rmSync(roleFilePath(name));
    const rs = readRoleState();
    const cleared = rs.role === name;
    if (cleared) writeRoleState(null, rs.mode);
    log(`控制台：删除人格「${name}」${cleared ? '（该人格正在启用，已同时清除当前人格）' : ''}`);
    sendJson({ ok: true, deleted: name, clearedCurrent: cleared });
  });
}
