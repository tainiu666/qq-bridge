import { api } from './api.js';

// ── 二代仿真模式（reserved2）配置 ─────────────────────────────────────────
function v2SlangLevelLabel() {
  const el = document.getElementById('v2SlangLevel');
  const out = document.getElementById('v2SlangLevelVal');
  if (!el || !out) return;
  const v = Math.max(0, Math.min(100, Math.round(Number(el.value) || 0)));
  const tier = v <= 25 ? '正经' : v <= 50 ? '偶尔' : v <= 80 ? '常规' : '放开串';
  out.textContent = v + ' / 100 · ' + tier;
}

let v2FormBaseline = null;
let v2ConfigBusy = false;
function setV2ConfigBusy(busy) {
  v2ConfigBusy = busy;
  for (const name of ['v2ConfigSaveTop', 'v2ConfigSave']) document.getElementById(name).disabled = busy || !v2FormBaseline;
  document.getElementById('v2ConfigRetry').disabled = busy;
}

function showV2ConfigResult(text, success) {
  for (const name of ['v2ConfigMsg', 'v2ConfigTopMsg']) {
    const message = document.getElementById(name);
    message.textContent = text;
    message.className = success ? 'meta ok' : 'meta err';
  }
}

async function loadV2Config() {
  if (v2ConfigBusy) return;
  setV2ConfigBusy(true);
  const retry = document.getElementById('v2ConfigRetry');
  try {
    const r = await api('/api/socialV2/config');
    if (!r.ok || !r.config || typeof r.config !== 'object' || Array.isArray(r.config)) throw new Error(r.error || '未返回有效配置');
    if (v2FormBaseline && Object.keys(v2ConfigChanges(readV2Form(), v2FormBaseline)).length) {
      retry.hidden = true;
      showV2ConfigResult('已恢复连接，保留未保存的修改。保存时只写入修改项。', true);
      return;
    }
    fillV2Config(r.config);
    retry.hidden = true;
    showV2ConfigResult('', true);
  } catch (error) {
    retry.hidden = false;
    showV2ConfigResult('读取二代配置失败，请重试。' + error.message, false);
  } finally {
    setV2ConfigBusy(false);
  }
}

function fillV2Config(config) {
    const c = config;
    document.getElementById('v2Enabled').checked = c.enabled !== false;
    document.getElementById('v2AgentPreset').value = c.agentPreset || '';
    document.getElementById('v2ProvideRecommendations').checked = c.provideRecommendations !== false;
    {
      const lvNum = Number(c.slangLevel);
      document.getElementById('v2SlangLevel').value = Number.isFinite(lvNum) ? Math.max(0, Math.min(100, Math.round(lvNum))) : 80;
      v2SlangLevelLabel();
    }
    document.querySelectorAll('[data-v2-tool]').forEach(el => {
      el.defaultChecked = el.checked = c.tools?.[el.dataset.v2Tool] !== false;
    });
    const w = c.wake || {};
    document.getElementById('v2WakeDefaultMode').value = w.defaultMode === 'active' ? 'active' : 'diving';
    document.getElementById('v2RecDefaultInfinite').checked = w.recommendedDefaultInfinite !== false;
    document.getElementById('v2RecSleepMin').value = Math.round((w.recommendedSleepMinMs || 300000) / 60000);
    document.getElementById('v2RecSleepMax').value = Math.round((w.recommendedSleepMaxMs || 7200000) / 60000);
    document.getElementById('v2RecProb').value = w.recommendedProbability ?? 0.05;
    document.getElementById('v2RecKeywords').value = (w.recommendedKeywords || []).join(', ');
    document.getElementById('v2RecAt').checked = w.recommendedAtMention !== false;
    document.getElementById('v2RecName').checked = w.recommendedNameMention !== false;
    document.getElementById('v2RecQuestion').checked = w.recommendedQuestion !== false;
    document.getElementById('v2RecPoke').checked = w.recommendedPoke !== false;
    document.getElementById('v2WakeHint').value = w.recommendedHint || '';
    document.getElementById('v2SleepMinMs').value = (w.sleepMinMs ?? 60000) / 1000;
    document.getElementById('v2SleepMaxMs').value = Math.round((w.sleepMaxMs || 0) / 1000);
    document.getElementById('v2MaxWakeMin').value = w.maxWakePerMinute ?? 4;
    document.getElementById('v2MaxWakeHour').value = w.maxWakePerHour ?? 60;
    document.getElementById('v2BatchWindowMs').value = w.batchWindowMs ?? 5000;
    document.getElementById('v2NoActionLimit').value = w.noActionLimit ?? 3;
    document.getElementById('v2MaxWakeConfigReminders').value = w.maxWakeConfigReminders ?? 2;
    document.getElementById('v2PreSleepWaitEnabled').checked = w.preSleepWaitEnabled !== false;
    const preSleepWaitMs = Number(w.preSleepWaitMs ?? 180000);
    document.getElementById('v2PreSleepWaitMin').value = Number.isFinite(preSleepWaitMs) && preSleepWaitMs >= 0 ? preSleepWaitMs / 60000 : 3;
    const s = c.send || {};
    document.getElementById('v2BurstEnabled').checked = s.burstEnabled !== false;
    document.getElementById('v2BurstMax').value = s.burstMaxMessages ?? 8;
    document.getElementById('v2BurstMin').value = s.burstIntervalMinMs ?? 1000;
    document.getElementById('v2BurstMaxMs').value = s.burstIntervalMaxMs ?? 3000;
    document.getElementById('v2LongGapProb').value = s.longGapProbability ?? 0.2;
    document.getElementById('v2LongGapMin').value = s.longGapMinMs ?? 5000;
    document.getElementById('v2LongGapMax').value = s.longGapMaxMs ?? 10000;
    document.getElementById('v2MaxSendMin').value = s.maxSendPerMinute ?? 8;
    document.getElementById('v2MaxSendHour').value = s.maxSendPerHour ?? 60;
    document.getElementById('v2MaxMsgChars').value = s.maxMessageChars ?? 500;
    document.getElementById('v2MaxGapMs').value = s.maxGapMs ?? 10000;
    document.getElementById('v2GapBaseMs').value = s.gapBaseMs ?? 800;
    document.getElementById('v2GapPerCharMs').value = s.gapPerCharMs ?? 20;
    document.getElementById('v2SendHint').value = s.recommendedHint || '';
    const wt = c.wait || {};
    document.getElementById('v2WaitDefaultMs').value = wt.defaultMs ?? 30000;
    document.getElementById('v2WaitMinMs').value = wt.minMs ?? 5000;
    document.getElementById('v2WaitMaxMs').value = wt.maxMs ?? 600000;
    document.getElementById('v2WaitDefaultQuietMs').value = wt.defaultQuietMs ?? 8000;
    document.getElementById('v2MinQuietAfterNewMs').value = wt.minQuietAfterNewMs ?? 10000;
    document.getElementById('v2AutoReplyCheckSec').value = Math.round((c.autoReplyCheckMs || 30000) / 1000);
    const pa = c.proactive || {};
    document.getElementById('v2ProactiveEnabled').checked = pa.enabled !== false;
    document.getElementById('v2ProactiveIntervalMin').value = Math.round((pa.checkIntervalMinMs || 1800000) / 60000);
    document.getElementById('v2ProactiveIntervalMax').value = Math.round((pa.checkIntervalMaxMs || 5400000) / 60000);
    document.getElementById('v2ProactiveIdleThreshold').value = Math.round((pa.idleThresholdMs || 900000) / 60000);
    document.getElementById('v2ProactiveProbability').value = pa.probability ?? 0.3;
    const stk = c.sticker || {};
    document.getElementById('v2StickerEnabled').checked = stk.enabled !== false;
    document.getElementById('v2StickerSyncTtlSec').value = Math.round((stk.syncTtlMs || 60000) / 1000);
    document.getElementById('v2StickerMaxList').value = stk.maxListCount ?? 100;
    document.getElementById('v2StickerPromptMax').value = stk.promptMaxStickers ?? 8;
    document.getElementById('v2StickerIncludePrompt').checked = stk.includeInPrompt !== false;
    const stkCollect = stk.collect || {};
    document.getElementById('v2StickerCollectEnabled').checked = stkCollect.enabled !== false;
    document.getElementById('v2StickerCollectPerMin').value = stkCollect.maxPerMinute ?? 2;
    document.getElementById('v2StickerCollectPerHour').value = stkCollect.maxPerHour ?? 10;
    document.getElementById('v2StickerCollectRemarkMax').value = stkCollect.maxRemarkChars ?? 20;
    const ctx = c.context || {};
    document.getElementById('v2ContextRecentLimit').value = ctx.recentLimit ?? 100;
    document.getElementById('v2ContextUnreadLimit').value = ctx.unreadLimit ?? 30;
    document.getElementById('v2ContextWindow').value = ctx.contextWindow ?? 20;
    const fb = c.feedback || {};
    document.getElementById('v2FeedbackMaxLength').value = fb.maxLength ?? 500;
    document.getElementById('v2FeedbackNotifyOwner').checked = fb.notifyOwnerOnError === true;
    v2FormBaseline = readV2Form();
}

function readV2Form() {
  function milliseconds(name, fallback) {
    const value = document.getElementById(name).valueAsNumber;
    return Number.isFinite(value) ? Math.max(0, Math.round(value)) : fallback;
  }
  function wakeLimit(name, fallback) {
    const raw = document.getElementById(name).value;
    if (raw == null || String(raw).trim() === '') return fallback;
    const value = Number(raw);
    return Number.isFinite(value) ? Math.max(0, Math.round(value)) : fallback;
  }
  const tools = {};
  document.querySelectorAll('[data-v2-tool]').forEach(el => { tools[el.dataset.v2Tool] = el.checked; });
  const preSleepWaitMin = document.getElementById('v2PreSleepWaitMin').valueAsNumber;
  const body = {
    enabled: document.getElementById('v2Enabled').checked,
    agentPreset: document.getElementById('v2AgentPreset').value.trim(),
    provideRecommendations: document.getElementById('v2ProvideRecommendations').checked,
    slangLevel: Math.max(0, Math.min(100, Math.round(Number(document.getElementById('v2SlangLevel').value) || 0))),
    autoReplyCheckMs: Math.round(Number(document.getElementById('v2AutoReplyCheckSec').value) || 30) * 1000,
    tools,
    wake: {
      defaultMode: document.getElementById('v2WakeDefaultMode').value,
      recommendedDefaultInfinite: document.getElementById('v2RecDefaultInfinite').checked,
      preSleepWaitEnabled: document.getElementById('v2PreSleepWaitEnabled').checked,
      preSleepWaitMs: Math.round((preSleepWaitMin >= 0 ? preSleepWaitMin : 3) * 60000),
      recommendedSleepMinMs: (Math.round(Number(document.getElementById('v2RecSleepMin').value) || 5)) * 60000,
      recommendedSleepMaxMs: (Math.round(Number(document.getElementById('v2RecSleepMax').value) || 120)) * 60000,
      recommendedProbability: Number(document.getElementById('v2RecProb').value) || 0,
      recommendedKeywords: document.getElementById('v2RecKeywords').value.split(/[,，]/).map(s => s.trim()).filter(Boolean),
      recommendedAtMention: document.getElementById('v2RecAt').checked,
      recommendedNameMention: document.getElementById('v2RecName').checked,
      recommendedQuestion: document.getElementById('v2RecQuestion').checked,
      recommendedPoke: document.getElementById('v2RecPoke').checked,
      recommendedHint: document.getElementById('v2WakeHint').value,
      sleepMinMs: milliseconds('v2SleepMinMs', 60) * 1000,
      sleepMaxMs: (Math.round(Number(document.getElementById('v2SleepMaxMs').value) || 0)) * 1000,
      maxWakePerMinute: wakeLimit('v2MaxWakeMin', 4),
      maxWakePerHour: wakeLimit('v2MaxWakeHour', 60),
      batchWindowMs: wakeLimit('v2BatchWindowMs', 5000),
      noActionLimit: Math.round(Number(document.getElementById('v2NoActionLimit').value) || 3),
      maxWakeConfigReminders: Math.round(Number(document.getElementById('v2MaxWakeConfigReminders').value) || 2)
    },
    send: {
      burstEnabled: document.getElementById('v2BurstEnabled').checked,
      burstMaxMessages: Math.round(Number(document.getElementById('v2BurstMax').value) || 8),
      burstIntervalMinMs: milliseconds('v2BurstMin', 1000),
      burstIntervalMaxMs: milliseconds('v2BurstMaxMs', 3000),
      longGapProbability: Number(document.getElementById('v2LongGapProb').value) || 0,
      longGapMinMs: milliseconds('v2LongGapMin', 5000),
      longGapMaxMs: milliseconds('v2LongGapMax', 10000),
      maxSendPerMinute: Math.round(Number(document.getElementById('v2MaxSendMin').value) || 0),
      maxSendPerHour: Math.round(Number(document.getElementById('v2MaxSendHour').value) || 0),
      maxMessageChars: Math.round(Number(document.getElementById('v2MaxMsgChars').value) || 500),
      maxGapMs: Math.round(Number(document.getElementById('v2MaxGapMs').value) || 10000),
      gapBaseMs: milliseconds('v2GapBaseMs', 800),
      gapPerCharMs: milliseconds('v2GapPerCharMs', 20),
      recommendedHint: document.getElementById('v2SendHint').value
    },
    wait: {
      defaultMs: Math.round(Number(document.getElementById('v2WaitDefaultMs').value) || 5000),
      minMs: Math.round(Number(document.getElementById('v2WaitMinMs').value) || 1000),
      maxMs: Math.round(Number(document.getElementById('v2WaitMaxMs').value) || 10000),
      defaultQuietMs: Number.isFinite(Number(document.getElementById('v2WaitDefaultQuietMs').value)) ? Math.max(0, Math.round(Number(document.getElementById('v2WaitDefaultQuietMs').value))) : 8000,
      minQuietAfterNewMs: Number.isFinite(Number(document.getElementById('v2MinQuietAfterNewMs').value)) ? Math.max(0, Math.round(Number(document.getElementById('v2MinQuietAfterNewMs').value))) : 10000
    },
    proactive: {
      enabled: document.getElementById('v2ProactiveEnabled').checked,
      checkIntervalMinMs: Math.round(Number(document.getElementById('v2ProactiveIntervalMin').value) || 30) * 60000,
      checkIntervalMaxMs: Math.round(Number(document.getElementById('v2ProactiveIntervalMax').value) || 90) * 60000,
      idleThresholdMs: Math.round(Number(document.getElementById('v2ProactiveIdleThreshold').value) || 15) * 60000,
      probability: Number(document.getElementById('v2ProactiveProbability').value) || 0
    },
    sticker: {
      enabled: document.getElementById('v2StickerEnabled').checked,
      syncTtlMs: Math.max(1000, Math.round(Number(document.getElementById('v2StickerSyncTtlSec').value) || 60) * 1000),
      maxListCount: Math.min(500, Math.max(1, Math.round(Number(document.getElementById('v2StickerMaxList').value) || 100))),
      includeInPrompt: document.getElementById('v2StickerIncludePrompt').checked,
      promptMaxStickers: Math.min(30, Math.max(1, Math.round(Number(document.getElementById('v2StickerPromptMax').value) || 8))),
      collect: {
        enabled: document.getElementById('v2StickerCollectEnabled').checked,
        maxPerMinute: Math.max(0, Math.round(Number(document.getElementById('v2StickerCollectPerMin').value) || 0)),
        maxPerHour: Math.max(0, Math.round(Number(document.getElementById('v2StickerCollectPerHour').value) || 0)),
        maxRemarkChars: Math.min(50, Math.max(1, Math.round(Number(document.getElementById('v2StickerCollectRemarkMax').value) || 20)))
      }
    },
    context: {
      recentLimit: Math.round(Number(document.getElementById('v2ContextRecentLimit').value) || 100),
      unreadLimit: Math.round(Number(document.getElementById('v2ContextUnreadLimit').value) || 30),
      contextWindow: Math.round(Number(document.getElementById('v2ContextWindow').value) || 20)
    },
    feedback: {
      maxLength: Math.round(Number(document.getElementById('v2FeedbackMaxLength').value) || 500),
      notifyOwnerOnError: document.getElementById('v2FeedbackNotifyOwner').checked
    }
  };
  return body;
}

function v2ConfigChanges(form, baseline) {
  const changes = {};
  for (const [name, value] of Object.entries(form)) {
    if (JSON.stringify(value) === JSON.stringify(baseline[name])) continue;
    changes[name] = value && typeof value === 'object' && !Array.isArray(value)
      ? v2ConfigChanges(value, baseline[name] ?? {}) : value;
  }
  return changes;
}

async function saveV2Config() {
  if (!v2FormBaseline || v2ConfigBusy) return;
  const submitted = readV2Form();
  const changes = v2ConfigChanges(submitted, v2FormBaseline);
  if (!Object.keys(changes).length) return showV2ConfigResult('没有待保存的修改', true);
  setV2ConfigBusy(true);
  try {
    const result = await api('/api/socialV2/config', 'POST', changes);
    if (!result.ok) throw new Error(result.error || '保存失败');
    v2FormBaseline = submitted;
    const pending = Object.keys(v2ConfigChanges(readV2Form(), submitted)).length > 0;
    if (result.config && !pending) fillV2Config(result.config);
    document.getElementById('v2ConfigRetry').hidden = true;
    const message = changes.tools ? '工具开关已保存，需刷新的工具清单将在 DSH 重启后更新。当前 DSH 会话会在重启时中断。' : '✅ 已保存';
    showV2ConfigResult(message + (pending ? ' 仍有新修改未保存。' : ''), true);
  } catch (error) {
    showV2ConfigResult('❌ ' + error.message, false);
  } finally {
    setV2ConfigBusy(false);
  }
}

document.getElementById('v2ConfigSave').addEventListener('click', saveV2Config);
document.getElementById('v2ConfigSaveTop').addEventListener('click', saveV2Config);
document.getElementById('v2ConfigRetry').addEventListener('click', loadV2Config);

let v2ActivitySequence = 0;
async function refreshV2Activity(paused) {
  const sequence = ++v2ActivitySequence;
  const status = document.getElementById('v2ActivityStatus');
  const retry = document.getElementById('v2ActivityRetry');
  const writing = typeof paused === 'boolean';
  const buttons = ['v2PauseBtn', 'v2ResumeBtn', 'v2ActivityRetry'].map(name => document.getElementById(name));
  if (writing) buttons.forEach(button => { button.disabled = true; });
  try {
    const result = await api('/api/socialV2/activity', writing ? 'POST' : 'GET', writing ? { paused } : undefined);
    if (sequence !== v2ActivitySequence) return;
    if ((!result.ok && result.persisted !== false) || typeof result.paused !== 'boolean') throw new Error(result.error || '无法读取');
    retry.hidden = result.persisted !== false;
    retry.onclick = () => refreshV2Activity(result.paused);
    status.textContent = (result.paused ? '已暂停' : '运行中') + (retry.hidden ? '' : '，仅本次生效，未持久化');
    status.className = result.paused || !retry.hidden ? 'meta err' : 'meta ok';
  } catch (error) {
    if (sequence !== v2ActivitySequence) return;
    retry.hidden = true;
    status.textContent = '状态未知，请刷新。' + error.message;
    status.className = 'meta err';
  } finally {
    if (writing) buttons.forEach(button => { button.disabled = false; });
  }
}
document.getElementById('v2PauseBtn').addEventListener('click', () => refreshV2Activity(true));
document.getElementById('v2ResumeBtn').addEventListener('click', () => refreshV2Activity(false));
document.getElementById('v2ResetBtn').addEventListener('click', async () => {
  if (!confirm('确定重置二代 AI 状态？\n将清空所有二代会话、唤醒配置、未读消息和定时器；工具调用日志会保留。')) return;
  const r = await api('/api/socialV2/reset', 'POST', {}).catch(error => ({ ok: false, error: error.message }));
  showV2ConfigResult(r.ok ? '✅ 已重置二代状态' : ('❌ ' + (r.error || '失败')), r.ok);
  if (!r.ok) return;
  refreshV2Activity();
  document.getElementById('v2AllStatesOutput').textContent = '（全部会话状态：空）';
  document.getElementById('v2StateOutput').textContent = '（空）';
});

document.getElementById('v2SlangLevel').addEventListener('input', v2SlangLevelLabel);

export { loadV2Config, saveV2Config, refreshV2Activity };
