export function registerVoiceProfileRoutes(on, deps) {
  const {
    authorizeVoiceProfile, ROOT, ttsCfg, listProfiles, switchPatch, applyVoicePatch,
    log, getStyle, listStyles, learnAndInstall, validateFetchUrl
  } = deps;

  function authorize(context, bodyKey) {
    const result = authorizeVoiceProfile(context.req, context.url.searchParams, bodyKey);
    if (result.error) {
      context.sendJson({ ok: false, error: result.error }, result.status);
      return null;
    }
    return result;
  }

  on('GET', '/api/socialV2/voice-profiles', context => {
    if (!authorize(context)) return;
    const tc = ttsCfg();
    const profiles = listProfiles(ROOT, tc.cloneRef);
    context.sendJson({
      ok: true,
      engine: tc.engine,
      active: profiles.find(profile => profile.active)?.name ?? null,
      cloneStyle: tc.cloneStyle,
      cloneBreath: tc.cloneBreath,
      cloneWet: tc.cloneWet,
      count: profiles.length,
      profiles,
      hint: profiles.length
        ? '用 qq_voice_switch 传 name 就能换嗓子，几秒生效、不用重启'
        : '音色库是空的：用 qq_voice_learn 传一个链接或音频文件装一个'
    });
  });

  on('POST', '/api/socialV2/voice-switch', async context => {
    const body = await context.readBody();
    if (!authorize(context, body?.key)) return;
    try {
      const patch = switchPatch(ROOT, body.name);
      applyVoicePatch(patch);
      log('[voice] 音色已切换 → ' + String(body.name) + '（' + patch.cloneRef + '）');
      context.sendJson({
        ok: true,
        active: body.name,
        engine: ttsCfg().engine,
        cloneRef: patch.cloneRef,
        prompt: patch.clonePrompt,
        note: '下一句语音就用这个嗓子，不用重启'
      });
    } catch (error) {
      context.sendJson({ ok: false, error: String(error?.message ?? error) }, 400);
    }
  });

  on('POST', '/api/socialV2/voice-style', async context => {
    const body = await context.readBody();
    if (!authorize(context, body?.key)) return;
    try {
      const want = String(body?.style ?? body?.id ?? '').trim();
      if (!want) {
        applyVoicePatch({ cloneStyle: '' });
        log('[voice] 语气模板已关闭');
        context.sendJson({ ok: true, cloneStyle: '', note: '回到不带模板的默认语气' });
        return;
      }
      const style = getStyle(ROOT, want);
      if (!style) {
        context.sendJson({ ok: false, error: '没有这个语气档案：' + want, styles: listStyles(ROOT, { limit: 30 }) }, 404);
        return;
      }
      applyVoicePatch({ cloneStyle: style.id });
      log('[voice] 语气模板 → ' + style.id + '（' + String(style.label || '') + '）');
      context.sendJson({ ok: true, cloneStyle: style.id, label: style.label, params: style.params, note: '下一句语音就用这个语气，不用重启' });
    } catch (error) {
      context.sendJson({ ok: false, error: String(error?.message ?? error) }, 400);
    }
  });

  on('POST', '/api/socialV2/voice-learn', async context => {
    const body = await context.readBody();
    if (!authorize(context, body?.key)) return;
    const rawName = String(body.name ?? '').trim();
    const guess = String(body.source ?? '').split('?')[0].split(/[\\/]/).pop().replace(/\.[a-z0-9]+$/i, '').slice(0, 24);
    const name = rawName || guess || ('voice' + Date.now().toString(36));
    if (/^https?:\/\//i.test(String(body.source || ''))) {
      try { await validateFetchUrl(String(body.source)); }
      catch (error) { context.sendJson({ ok: false, error: `地址被拒绝：${error?.message ?? error}` }, 403); return; }
    }
    try {
      log('[voice] 开始学嗓子 ' + name + ' ← ' + String(body.source ?? '').slice(0, 120));
      const info = await learnAndInstall(ROOT, {
        name,
        source: body.source,
        separate: body.separate !== false,
        onLog: message => log(message)
      });
      const patch = switchPatch(ROOT, info.name);
      applyVoicePatch(patch);
      log('[voice] 学好了并已切换 → ' + info.name + '（' + info.seconds + 's，' + info.prompt.slice(0, 24) + '）');
      context.sendJson({
        ok: true,
        active: info.name,
        bytes: info.bytes,
        seconds: info.seconds,
        prompt: info.prompt,
        cloneRef: patch.cloneRef,
        note: '已经换成这个嗓子了，下一句话就用它说'
      });
    } catch (error) {
      log('[voice] 学嗓子失败：' + String(error?.message ?? error));
      context.sendJson({ ok: false, error: String(error?.message ?? error) }, 500);
    }
  });
}
