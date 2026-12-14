import crypto from 'node:crypto';

export function registerSecurityRoutes(on, deps) {
  const {
    cfg, configStore, STATE_DIR, manualDirCommand, path, log, atomicWriteText
  } = deps;
  // ── 安全拦截通知设置 ─────────────────────────────────────────────────

  on('GET', '/api/security', ({ sendJson }) => {
    sendJson({
      security: cfg.security ?? { interceptNotify: true },
      // state/ 的 ACL 收紧结果：Windows 上改 ACL 需要管理员权限，未提权时会失败。
      // 控制台据此显示警告与可复制的命令（而不是让用户以为已经安全）。
      // 命令必须取自 state-acl 的**安全**版本：把 (OI)(CI) 授权和 /T 混在一句里
      // 会把子文件 DACL 清空，用户照抄就会把自己的 state/ 弄坏。
      stateDir: {
        hardened: deps.stateDirHardened,
        path: STATE_DIR,
        manualCommand: process.platform === 'win32'
          ? manualDirCommand(STATE_DIR)
          : `chmod 700 "${STATE_DIR}"`
      }
    });
  });

  on('POST', '/api/security', async ({ readBody, sendJson }) => {
    const body = await readBody();
    // 支持从控制台**重试**收紧 state/ 权限（用户在管理员终端里配好了权限/换了启动方式后）。
    if (body.rehardenStateDir === true) {
      deps.reharden();
      sendJson({ ok: deps.stateDirHardened === true, hardened: deps.stateDirHardened, path: STATE_DIR });
      return;
    }
    const file = configStore.read();
    const next = { ...(file.security ?? {}), ...body };
    if (next.interceptNotify !== undefined) next.interceptNotify = Boolean(next.interceptNotify);
    file.security = next;
    configStore.write(file);
    cfg.security = { ...(cfg.security ?? {}), ...next };
    log(`控制台：安全拦截通知已更新（interceptNotify=${cfg.security.interceptNotify}）`);
    sendJson({ ok: true, security: cfg.security });
  });
  // ── 控制台访问令牌（可手动修改/生成随机） ─────────────────────────────

  on('POST', '/api/console/token', async ({ readBody, sendJson }) => {
    const body = await readBody();
    let newToken = String(body.token ?? '').trim();
    const generated = !newToken;
    if (generated) {
      newToken = crypto.randomBytes(24).toString('hex');
    }
    if (newToken.length < 16) {
      sendJson({ ok: false, error: '控制台访问令牌至少需要 16 位；留空可生成随机令牌' }, 400);
      return;
    }
    if (newToken.length > 128) {
      sendJson({ ok: false, error: '控制台访问令牌不能超过 128 位' }, 400);
      return;
    }
    if (!/^[A-Za-z0-9_-]+$/.test(newToken)) {
      sendJson({ ok: false, error: '控制台访问令牌只能包含字母、数字、下划线或短横线' }, 400);
      return;
    }
    const file = configStore.read();
    // 手动令牌写入 config.json（用户可见、可再改）；随机令牌写入 state/console-token 并清空 config 中的手动值。
    const configured = generated ? '' : newToken;
    configStore.write({ ...file, consoleToken: configured });
    try {
      atomicWriteText(path.join(STATE_DIR, 'console-token'), newToken);
    } catch (error) {
      // 第二次写入失败时恢复配置；保留外部新增的设置及他人刚换过的令牌。
      try {
        const latest = configStore.read();
        if (latest.consoleToken === configured) {
          if (Object.hasOwn(file, 'consoleToken')) latest.consoleToken = file.consoleToken;
          else delete latest.consoleToken;
          configStore.write(latest);
        }
      } catch {
        log('控制台：令牌文件写入失败，配置回滚也失败，请在重启前检查令牌配置');
      }
      throw error;
    }
    cfg.consoleToken = configured;
    deps.activateToken(newToken);
    log(`控制台：访问令牌已${generated ? '重新生成' : '手动修改'}（不记录完整值）`);
    sendJson({ ok: true, token: newToken, generated });
  });
}
