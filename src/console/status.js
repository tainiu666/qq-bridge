import { chatLatency } from '../chat-observer.js';
import { htmlExtractionStats } from '../web-read.js';
import { chatCoreStatus } from '../chat-core.js';
import { readDrawStats } from '../draw-stats.js';
import { getWorkerStats } from '../voice-worker.js';
import { createPerfHooks } from '../perf-hooks.js';
import { downloadBudget, transcodeBudget } from '../resource-budget.js';
import { queueMetricsSnapshot } from '../queue-metrics.js';
import { getAsyncWriteStats, getAsyncWriteDiagnostics } from '../config-store.js';

let perf;
export function registerStatusRoutes(on, deps) {
  if (!perf) {
    perf = createPerfHooks();
    perf.start();
  }
  const {
    fs, path, ROOT, netStatusSnapshot, readRoleState, bootSnapshot, socialV2, cfg, snowlumaHealthSnapshot,
    readActivityTail, isAgentCall, canonicalV2Key, agentTokenOk, isSessionAllowedInCurrentMode,
    runSelfcheck, unwrap, api
  } = deps;

  on('GET', '/', ({ res, SECURITY_HEADERS }) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...SECURITY_HEADERS });
    try {
      res.end(fs.readFileSync(path.join(ROOT, 'public', 'console.html'), 'utf8'));
    } catch {
      res.end('控制台页面缺失：qq-bridge/public/console.html');
    }
  });

  on('GET', '/api/net/status', ({ sendJson }) => {
    // 外部源可用性档案（tools/net-doctor.mjs 与请求层自动写入），只读、不含任何密钥。
    sendJson({ status: netStatusSnapshot(), source: 'state/net-status.json', ttlMs: 600000 });
  });

  on('GET', '/api/status', ({ req, sendJson }) => {
    const rs = readRoleState();
    // 带 agent token 的调用来自 QQ 群里的 AI：只能拿到它自己该知道的运行状态。
    // activity 是**全局**收发摘要（含其它群的发言片段与告警），ownerQQ/白名单属于管理信息，
    // 都不能给到会话级主体，否则 A 群的 AI 能读到 B 群的内容。
    // 判定「是不是智能体调用」必须同时看 x-agent-call：无令牌的智能体调用
    // （旧只读工具的模式探测）不带 x-agent-token，但它同样**绝不能**拿到管理端字段
    // —— ownerQQ / 白名单 / activity（含其它群的发言片段）是跨群管理信息。
    // 只认 token 会让这类请求落到下面的完整对象上，等于把 A 群的 AI 变成管理端。
    if (req.headers['x-agent-token'] || req.headers['x-agent-call'] !== undefined) {
      sendJson({
        mode: deps.currentMode,
        role: rs.role ?? null,
        roleMode: rs.mode ?? 'active',
        dshReady: deps.dshReady,
        boot: bootSnapshot(),
        socialV2Paused: socialV2.paused,
      });
      return;
    }
    sendJson({
      mode: deps.currentMode,
      chatLatency: chatLatency.summary(),
      htmlExtraction: htmlExtractionStats(),
      chatCore: chatCoreStatus(),
      closedAgentPreset: deps.closedAgentPreset,
      role: rs.role ?? null,
      roleMode: rs.mode ?? 'active',
      dshReady: deps.dshReady,
      boot: bootSnapshot(),
      ownerQQ: cfg.ownerQQ ?? null,
      allowGroups: cfg.allow?.groups ?? [],
      allowPrivate: cfg.allow?.private ?? [],
      socialV2Paused: socialV2.paused,
      // 上游健康只给操作者看：它包含网关诊断信息（good/hint），
      // 属于管理侧观测，不该进 QQ 会话里那个受限的智能体视图。
      snowluma: snowlumaHealthSnapshot(),
      hookWatchdog: deps.hookWatchdogRef ? deps.hookWatchdogRef.snapshot() : null,
      queueMetrics: queueMetricsSnapshot(),
      performance: perf.snapshot(),
      sendQueue: deps.sendQueueSnapshot?.() ?? null,
      voiceWorker: getWorkerStats(),
      resourcePressure: { downloads: downloadBudget.pressure(), transcodes: transcodeBudget.pressure() },
      resources: { downloads: downloadBudget.snapshot(), transcodes: transcodeBudget.snapshot() },
      asyncStorage: getAsyncWriteStats(),
      writeQueue: getAsyncWriteDiagnostics(),
      activity: readActivityTail(100)
    });
  });

  on('GET', '/api/selfcheck', async ({ req, url, sendJson }) => {
    const agent = isAgentCall(req);
    const key = canonicalV2Key(url.searchParams.get('key'));
    if (agent && (!key || !agentTokenOk(key, req.headers['x-agent-token']) || !isSessionAllowedInCurrentMode(key))) {
      sendJson({ ok: false, error: '自检需要当前会话的有效令牌' }, 403);
      return;
    }
    try {
      const report = await runSelfcheck({
        root: ROOT,
        cfg,
        runtime: { dsh: deps.dshReady, snowluma: snowlumaHealthSnapshot() }
      });
      // 音色降级留痕：克隆合成失败时 TTS 会静默回退 edge 通用音色，
      // 听感上只是「换了个人」，不主动报出来就等于没发现。
      const degradeAgeMs = deps.lastTtsDegrade ? Date.now() - deps.lastTtsDegrade.at : Infinity;
      if (report && Array.isArray(report.checks) && degradeAgeMs < 60 * 60 * 1000) {
        report.checks.push({
          id: 'tts-degrade',
          label: '语音音色降级',
          ok: false,
          detail: `${Math.max(1, Math.round(degradeAgeMs / 60000))} 分钟前克隆失败、已回退 edge 通用音色：${deps.lastTtsDegrade.reason}`,
          hint: '先确认 cloneUrl 端口真的在监听（gsv 那条 ok 才说明端口对），再看 state/voices 里参考音是否还在'
        });
        report.healthy = false;
        report.summary = `${report.checks.filter((c) => !c.ok).length}/${report.checks.length} 项不通：${report.checks.filter((c) => !c.ok).map((c) => c.label).join('、')}`;
      }
      if (agent) {
        const { healthy, at, summary, checks } = report;
        sendJson({ healthy, at, summary, checks: checks.map(({ id, label, ok, standby }) => ({
          id, label, ok, ...(standby ? { standby: true } : {})
        })) });
      } else {
        const draws = await readDrawStats(ROOT).catch(() => null);
        sendJson({ ...report, draws });
      }
    } catch (error) {
      sendJson({ healthy: false, error: agent ? '自检未能完成，请稍后重试' : String(error?.message ?? error) }, 500);
    }
  });

  on('GET', '/api/presets', async ({ sendJson }) => {
    let presets = [];
    try {
      const { presets: list } = unwrap(await api.agentPresets.list({}), 'agentPreset.list');
      presets = list.map((p) => ({ id: p.id, trust: p.trust ?? 'system' }));
    } catch {}
    sendJson({ presets });
  });
}
