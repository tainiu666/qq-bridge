export function registerModelsRoutes(on, deps) {
  const {
    cfg, configStore, REASONING_EFFORT_OPTIONS, withTimeout, fetchModelCatalog, unwrap, log,
    REASONING_EFFORT_DEFAULT, normalizeReasoningEffort
  } = deps;

  let modelCatalogInFlight = null;
  const modelCatalogErrorLogged = new Set();

  function saveSelection(patch) {
    const file = configStore.read();
    file.dsh = { ...(file.dsh ?? {}), ...patch };
    configStore.write(file);
    cfg.dsh = { ...(cfg.dsh ?? {}), ...patch };
    deps.invalidateModelSelection();
  }
  // ── DSH 模型与思考强度 ───────────────────────────────────────────────

  on('GET', '/api/dsh/model', async ({ sendJson }) => {
    const selection = cfg.dsh;
    const provider = String(selection?.provider || 'deepseek-official');
    const model = String(selection?.model || 'deepseek-flash');
    // 档位优先取 DSH 实际公布的能力（DSH 换档位词汇或换 provider 时自动跟随），失败退回内置白名单。
    let options = REASONING_EFFORT_OPTIONS.filter(id => ['low', 'high', 'max'].includes(id));
    let labels = {};
    let providerDefault = null;
    let catalogSource = 'fallback';
    // 【控制台可选模型 2026-11-27】把 DSH 公布的 provider→模型目录一并回给前端，
    // 让管理员在控制台直接挑，而不是只能读 config.json 里写死的那一个。
    let modelGroups = [];
    try {
      if (!modelCatalogInFlight) {
        modelCatalogInFlight = withTimeout(fetchModelCatalog(), 3000, 'DSH 模型目录')
          .finally(() => { modelCatalogInFlight = null; });
      }
      const catalog = unwrap(await modelCatalogInFlight, 'session.modelCatalog');
      modelGroups = (catalog?.groups ?? [])
        .map((g) => ({
          id: String(g?.id ?? ''),
          name: String(g?.name ?? g?.id ?? ''),
          models: (g?.models ?? [])
            .map((m) => ({ id: String(m?.id ?? ''), name: String(m?.name ?? m?.id ?? '') }))
            .filter((m) => m.id),
        }))
        .filter((g) => g.id && g.models.length);
      const group = (catalog?.groups ?? []).find((g) => g?.id === provider);
      const entry = (group?.models ?? []).find((m) => m?.id === model);
      const efforts = entry?.reasoning?.efforts ?? [];
      const advertised = efforts.map((e) => String(e?.id ?? '')).filter((id) => REASONING_EFFORT_OPTIONS.includes(id));
      if (advertised.length) {
        options = advertised;
        labels = Object.fromEntries(efforts.map((e) => [String(e.id), { name: e.name ?? '', description: e.description ?? '' }]));
        providerDefault = entry.reasoning.defaultEffort ?? null;
        catalogSource = 'dsh';
      }
    } catch (error) {
      // 同一条失败原因只记一次：控制台每次刷新都会打这条接口，否则日志会被刷爆。
      const reason = String(error?.message ?? error);
      if (!modelCatalogErrorLogged.has(reason)) {
        modelCatalogErrorLogged.add(reason);
        log(`读取 DSH 模型能力失败，思考强度暂用内置清单：${reason}`);
      }
    }
    sendJson({
      provider,
      model,
      reasoningEffort: String(selection?.reasoningEffort || REASONING_EFFORT_DEFAULT),
      options,
      labels,
      default: REASONING_EFFORT_DEFAULT,
      providerDefault,
      catalogSource,
      // 可选模型目录：groups[].models[]，前端据此渲染下拉框。
      groups: modelGroups,
      // 这两个选项只作用于 QQ 的会话：桥接在每次 selectModel 后会把
      // agent-default-model 还原（见 restoreDshDefaultModel），不再改 DSH 全局默认。
      globalSideEffect: false,
    });
  });
  // 【控制台可选模型 2026-11-27】切换要用的 provider/model。
  // 语义与 effort 保持一致：写 config.json → 递增 modelSelectionEpoch →
  // 已在跑的会话在下一条消息重新 selectModel，不需要重启桥接或 DSH。

  on('POST', '/api/dsh/model', async ({ readBody, sendJson }) => {
    const body = await readBody();
    const provider = String(body?.provider ?? '').trim();
    const model = String(body?.model ?? '').trim();
    if (!provider || !model) { sendJson({ ok: false, error: 'provider 与 model 都不能为空' }, 400); return; }
    if (!/^[A-Za-z0-9._:/-]{1,120}$/.test(provider) || !/^[A-Za-z0-9._:/-]{1,120}$/.test(model)) {
      sendJson({ ok: false, error: 'provider/model 含有不允许的字符' }, 400);
      return;
    }
    // 必须在 DSH 公布的目录里，避免写进一个根本不存在的组合让 QQ 侧哑掉。
    let known = false;
    try {
      const catalog = unwrap(await withTimeout(fetchModelCatalog(), 5000, 'DSH 模型目录'), 'session.modelCatalog');
      const group = (catalog?.groups ?? []).find((g) => String(g?.id ?? '') === provider);
      known = !!group && (group.models ?? []).some((m) => String(m?.id ?? '') === model);
    } catch (error) {
      sendJson({ ok: false, error: '读取 DSH 模型目录失败，暂不能切换：' + String(error?.message ?? error) }, 502);
      return;
    }
    if (!known) { sendJson({ ok: false, error: `${provider}/${model} 不在 DSH 公布的模型目录里` }, 400); return; }
    saveSelection({ provider, model });
    log(`控制台：DSH 模型已切换为 ${provider}/${model}（对已有会话于下一条消息生效）`);
    // 只作用于 QQ 会话：selectModel 写下的全局默认由 restoreDshDefaultModel 还原。
    sendJson({ ok: true, provider, model, globalSideEffect: false });
  });

  on('POST', '/api/dsh/effort', async ({ readBody, sendJson }) => {
    const body = await readBody();
    let effort;
    try { effort = normalizeReasoningEffort(body.reasoningEffort); }
    catch (error) { sendJson({ ok: false, error: error?.message ?? '思考强度无效' }, 400); return; }
    // fail-fast：配置损坏时直接 500，绝不回写（与白名单接口同语义）
    saveSelection({ reasoningEffort: effort });
    log(`控制台：DSH 思考强度已设为 ${effort}（对已有会话于下一条消息生效）`);
    sendJson({ ok: true, reasoningEffort: effort });
  });
}
