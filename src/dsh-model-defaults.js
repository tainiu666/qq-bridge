// DSH 全局默认模型（agent-default-model）的读取与还原，保证 QQ 会话模型切换不污染其他会话。
export function createDshModelDefaults({ api, log = () => {}, unwrap, sleep, withTimeout, setTimeoutFn = setTimeout, controlTimeoutMs = 15000 } = {}) {
  const DSH_DEFAULT_MODEL_NS = 'agent-default-model';

  /** 把 settings 里的模型三元组规范化；缺 provider/model 视为无效。 */
  function modelTripleOf(layer) {
    if (!layer || typeof layer !== 'object' || Array.isArray(layer)) return null;
    const provider = String(layer.provider ?? '');
    const model = String(layer.model ?? '');
    if (!provider || !model) return null;
    return { provider, model, reasoningEffort: layer.reasoningEffort ? String(layer.reasoningEffort) : '' };
  }

  function sameModelTriple(a, b) {
    return !!a && !!b
      && a.provider === b.provider
      && a.model === b.model
      && String(a.reasoningEffort ?? '') === String(b.reasoningEffort ?? '');
  }

  /** 读 DSH 全局默认模型：user 层写过就用它，否则回退解析值（与 settingFromDshNamespace 同语义）。 */
  async function readDshDefaultModel() {
    const described = unwrap(await api.settings.describe({}), 'settings.describe');
    const ns = (described?.namespaces ?? []).find((entry) => entry?.ns === DSH_DEFAULT_MODEL_NS);
    if (!ns) return null;
    const user = ns.user ?? {};
    const explicit = Object.keys(user).length > 0;
    return modelTripleOf(explicit ? user : ns.value);
  }

  /**
   * 把 selectModel 顺手写进全局默认的那次改动还原成快照。
   * 实测这次写入是异步的：调用后立刻 describe 还看不到，要等一拍才出现，
   * 所以先轮询等它追上来再写回。期间若默认被改成第三种值（有人在 GUI 里手改），
   * 就不动它，避免把用户的改动覆盖掉。
   * 返回 'unchanged' | 'restored' | 'foreign' | 'failed'。
   */
  async function restoreDshDefaultModel(snapshot, selection, retryDelayed = true) {
    if (!snapshot || sameModelTriple(snapshot, selection)) return 'unchanged';
    let current = await readDshDefaultModel().catch(() => null);
    for (let wait = 0; wait < 6 && !sameModelTriple(current, selection); wait += 1) {
      if (current && !sameModelTriple(current, snapshot) && !sameModelTriple(current, selection)) return 'foreign';
      await sleep(400);
      current = await readDshDefaultModel().catch(() => null);
    }
    if (!sameModelTriple(current, selection)) {
      // 写入比轮询窗口还慢（宿主负载高时会出现）：补一次延后复查，避免漏掉这一次污染。
      if (retryDelayed) {
        const timer = setTimeout(() => {
          void restoreDshDefaultModel(snapshot, selection, false).catch(() => {});
        }, 5000);
        timer.unref?.();
      }
      return 'unchanged';
    }
    const patch = { provider: snapshot.provider, model: snapshot.model };
    if (snapshot.reasoningEffort) patch.reasoningEffort = snapshot.reasoningEffort;
    try {
      await withTimeout(api.settings.update({ ns: DSH_DEFAULT_MODEL_NS, patch }), DSH_CONTROL_TIMEOUT_MS, 'settings.update');
      log(`已还原 DSH 全局默认模型为 ${snapshot.provider}/${snapshot.model}${snapshot.reasoningEffort ? ' (' + snapshot.reasoningEffort + ')' : ''}：控制台的模型与思考强度只作用于 QQ 会话`);
      return 'restored';
    } catch (error) {
      log(`⚠️ 还原 DSH 全局默认模型失败（QQ 的模型切换可能已带到其他会话）：${error?.message ?? error}`);
      return 'failed';
    }
  }

  // 会话模型应用去重：每个 DSH 会话在本进程内只 selectModel 一次；
  // 控制台热切换思考强度时递增 modelSelectionEpoch，使旧记录失效并在下一条消息重新应用。
  // 四种 QQ 模式共用 DSH 会话，统一强制使用多模态模型 DeepSeek-V41-Flash（id: deepseek-flash）；
  // 它同时支持 text/image 输入，取代已下线的 deepseek-v4-flash-vision-exp。
  return { DSH_DEFAULT_MODEL_NS, modelTripleOf, sameModelTriple, readDshDefaultModel, restoreDshDefaultModel };
}
