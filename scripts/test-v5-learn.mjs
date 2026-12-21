// 学嗓选段 v5 离线验收：全部用合成 PCM / 合成句数据，不起服务、不读真实素材、不改状态。
// 运行：node scripts/test-v5-learn.mjs   （在单目录内，node -B 不适用，脚本自身不写盘）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  analyzePcm, assessMultiSpeaker, aggregateWindowRisks, selectReferenceWindows,
  buildReferenceCandidates, speakerConsistency, buildQualityMeta, summarizeRisks,
  proxySimilarity, cosineSimilarity, hardRejectedByRisks, worstRiskLevel, riskPenalty,
  REVERB_THRESHOLDS, NOISE_THRESHOLDS
} from '../src/voice-sample.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SR = 16000;
let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed += 1;
    process.stdout.write('ok - ' + name + '\n');
  } catch (e) {
    failed += 1;
    failures.push({ name, error: e });
    process.stdout.write('not ok - ' + name + '\n  ' + String(e && e.message || e).split('\n').join('\n  ') + '\n');
  }
}

// ── 合成信号工具 ──────────────────────────────────────────────────────────
function lcg(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return (s / 4294967296) * 2 - 1;
  };
}

function synth({ seconds = 2.4, bursts = [], noise = 0, seed = 7, clip = false }) {
  const n = Math.round(seconds * SR);
  const x = new Float32Array(n);
  if (noise > 0) {
    const rnd = lcg(seed);
    for (let i = 0; i < n; i += 1) x[i] = noise * rnd();
  }
  for (const b of bursts) {
    const start = Math.round((b.start || 0) * SR);
    const len = Math.round(b.dur * SR);
    for (let k = 0; k < len && start + k < n; k += 1) {
      x[start + k] += b.amp * Math.sin(2 * Math.PI * b.freq * (k / SR));
    }
    if (b.reverb) {
      const tailLen = Math.round((b.reverb.duration || 0.8) * SR);
      const gain = b.reverb.gain ?? 0.6;
      const tau = b.reverb.tau ?? 0.05;
      for (let k = 0; k < tailLen && start + len + k < n; k += 1) {
        const t = k / SR;
        x[start + len + k] += b.amp * gain * Math.exp(-t / tau) * Math.sin(2 * Math.PI * b.freq * ((len + k) / SR));
      }
    }
  }
  if (clip) for (let i = 0; i < n; i += 1) x[i] = Math.max(-1, Math.min(1, x[i]));
  return x;
}

const cleanBursts = [
  { start: 0.1, dur: 0.45, amp: 0.35, freq: 160 },
  { start: 0.8, dur: 0.45, amp: 0.35, freq: 160 },
  { start: 1.5, dur: 0.45, amp: 0.35, freq: 160 }
];
const cleanPcm = () => synth({ seconds: 2.4, bursts: cleanBursts, noise: 0.0005 });

function unknownRisk(metric) {
  return { metric, level: 'unknown', reliable: false, risk: null, reasons: ['fixture'] };
}
function fixedRisk(metric, level, reliable = true) {
  return { metric, level, reliable, risk: reliable ? ({ low: 0, medium: 0.5, high: 1 }[level]) : null, reasons: ['fixture ' + level], evidence: {} };
}
function fixedRisks(overrides = {}) {
  const base = {
    noise: fixedRisk('noise', 'low'),
    clipping: fixedRisk('clipping', 'low'),
    reverb: fixedRisk('reverb', 'low'),
    multiSpeaker: fixedRisk('multiSpeaker', 'low')
  };
  return { ...base, ...overrides };
}
function makeSentences(count, opts = {}) {
  const out = [];
  const dur = opts.dur ?? 2.5;
  const step = opts.step ?? 3.0;
  for (let i = 0; i < count; i += 1) {
    const s = i * step;
    out.push({
      s, e: s + dur,
      t: opts.text ? opts.text(i) : '这是第' + (i + 1) + '句测试话术',
      ...(opts.extra ? opts.extra(i) : {})
    });
  }
  return out;
}

// ── 声学风险：背景噪声 ────────────────────────────────────────────────────
test('干净人声：噪声/削波/混响都低风险且可靠', () => {
  const r = analyzePcm(cleanPcm(), { sampleRate: SR });
  assert.equal(r.ok, true);
  assert.equal(r.speechDetected, true);
  assert.equal(r.risks.noise.level, 'low');
  assert.equal(r.risks.noise.reliable, true);
  assert.ok(r.metrics.snrDb >= NOISE_THRESHOLDS.lowSnrDb, 'SNR=' + r.metrics.snrDb);
  assert.equal(r.risks.clipping.level, 'low');
  assert.equal(r.risks.clipping.reliable, true);
  assert.equal(r.risks.reverb.level, 'low');
  assert.equal(r.risks.reverb.reliable, true);
  assert.ok(r.risks.reverb.evidence.decayMs <= 60, 'decay=' + r.risks.reverb.evidence.decayMs);
  assert.ok(r.proxy && r.proxy.length === 3, '声纹代理应可用（纯音 f0 可估）');
  assert.ok(r.f0Mean > 120 && r.f0Mean < 220, 'f0=' + r.f0Mean);
});

test('噪声分级：SNR 约 16dB 判中风险、约 10dB 判高风险', () => {
  const mid = analyzePcm(synth({ bursts: cleanBursts, noise: 0.06 }), { sampleRate: SR });
  assert.equal(mid.risks.noise.reliable, true);
  assert.equal(mid.risks.noise.level, 'medium', 'snr=' + mid.metrics.snrDb);
  const high = analyzePcm(synth({ bursts: cleanBursts, noise: 0.12 }), { sampleRate: SR });
  assert.equal(high.risks.noise.reliable, true);
  assert.equal(high.risks.noise.level, 'high', 'snr=' + high.metrics.snrDb);
  assert.ok(high.risks.noise.risk > mid.risks.noise.risk);
});

test('连续纯音/无静音段：噪声风险 unknown，不硬判', () => {
  const r = analyzePcm(synth({ seconds: 2.4, bursts: [{ start: 0, dur: 2.4, amp: 0.3, freq: 180 }] }), { sampleRate: SR });
  assert.equal(r.ok, true);
  assert.equal(r.risks.noise.level, 'unknown');
  assert.equal(r.risks.noise.reliable, false);
  assert.equal(r.risks.noise.risk, null);
  assert.ok(/不硬判/.test(r.risks.noise.reasons.join('')));
});

test('噪声偏高时（语音只高出底噪 20dB 内）混响无法可靠区分 -> unknown', () => {
  const r = analyzePcm(synth({ bursts: cleanBursts, noise: 0.06 }), { sampleRate: SR });
  assert.equal(r.risks.reverb.level, 'unknown');
  assert.equal(r.risks.reverb.reliable, false);
});

test('音频太短 / 空输入：返回 ok:false 且各项 unknown', () => {
  const r = analyzePcm(new Float32Array(160), { sampleRate: SR });
  assert.equal(r.ok, false);
  for (const k of ['noise', 'clipping', 'reverb', 'multiSpeaker']) {
    assert.equal(r.risks[k].level, 'unknown');
    assert.equal(r.risks[k].reliable, false);
  }
  const bad = analyzePcm('not pcm');
  assert.equal(bad.ok, false);
});

// ── 声学风险：削波 ────────────────────────────────────────────────────────
test('削波：过载削平的波形判高风险且可靠', () => {
  const r = analyzePcm(synth({ bursts: cleanBursts.map((b) => ({ ...b, amp: 1.6 })), noise: 0.0005, clip: true }), { sampleRate: SR });
  assert.equal(r.risks.clipping.level, 'high');
  assert.equal(r.risks.clipping.reliable, true);
  assert.ok(r.metrics.clipRatio >= 0.002, 'clipRatio=' + r.metrics.clipRatio);
});

test('削波：正常幅度低风险；接近满刻度未削波只给中风险', () => {
  const normal = analyzePcm(synth({ bursts: cleanBursts.map((b) => ({ ...b, amp: 0.5 })) }), { sampleRate: SR });
  assert.equal(normal.risks.clipping.level, 'low');
  const hot = analyzePcm(synth({ seconds: 2.0, bursts: [{ start: 0.2, dur: 1.4, amp: 0.98, freq: 180 }] }), { sampleRate: SR });
  assert.equal(hot.risks.clipping.level, 'medium', 'peak=' + hot.metrics.peakDb);
});

// ── 声学风险：混响 ────────────────────────────────────────────────────────
test('混响：干声低风险，短衰减中风险，长衰减高风险', () => {
  const dry = analyzePcm(cleanPcm(), { sampleRate: SR });
  const mid = analyzePcm(synth({ seconds: 2.6, bursts: cleanBursts.map((b) => ({ ...b, reverb: { gain: 0.6, tau: 0.05, duration: 0.9 } })), noise: 0.0005 }), { sampleRate: SR });
  const high = analyzePcm(synth({ seconds: 4.6, bursts: cleanBursts.map((b) => ({ ...b, reverb: { gain: 0.7, tau: 0.25, duration: 1.5 } })), noise: 0.0005 }), { sampleRate: SR });
  assert.equal(dry.risks.reverb.level, 'low');
  assert.equal(mid.risks.reverb.reliable, true);
  assert.ok(['medium', 'high'].includes(mid.risks.reverb.level), 'mid level=' + mid.risks.reverb.level + ' decay=' + mid.risks.reverb.evidence.decayMs);
  assert.equal(high.risks.reverb.level, 'high', 'decay=' + high.risks.reverb.evidence.decayMs);
  assert.ok(high.risks.reverb.evidence.decayMs > dry.risks.reverb.evidence.decayMs);
  assert.ok(REVERB_THRESHOLDS.highDecayMs >= 150);
});

// ── 多人声：标签优先，其次嵌入，最后声纹代理 ───────────────────────────────
test('多人声：有说话人标签时优先用标签（同标签低风险 / 混标签高风险）', () => {
  const same = [{ s: 0, e: 2, spk: 'A', acoustic: { proxy: [0.5, 0.02, 2] } }, { s: 2, e: 4, spk: 'A', acoustic: { proxy: [0.1, 0.2, 0.1] } }];
  const rs = assessMultiSpeaker(same);
  assert.equal(rs.level, 'low');
  assert.equal(rs.evidence.source, 'speaker-label');
  const mixed = [{ s: 0, e: 2, speaker: 'A' }, { s: 2, e: 4, speaker: 'B' }];
  const rm = assessMultiSpeaker(mixed);
  assert.equal(rm.level, 'high');
  assert.equal(rm.reliable, true);
  assert.ok(/A \/ B/.test(rm.reasons.join('')));
});

test('多人声：标签只覆盖部分片段（>=60%）时按已标注部分判并写明覆盖', () => {
  const partial = [{ s: 0, e: 2, spk: 'A' }, { s: 2, e: 4, spk: 'A' }, { s: 4, e: 6, t: '未标注' }];
  const r = assessMultiSpeaker(partial);
  assert.equal(r.level, 'low');
  assert.equal(r.evidence.source, 'speaker-label-partial');
  const thin = [{ s: 0, e: 1, spk: 'A' }, { s: 1, e: 10, t: '未标注' }];
  const rt = assessMultiSpeaker(thin);
  assert.equal(rt.level, 'unknown');
  assert.equal(rt.reliable, false);
});

test('多人声：无标签时用声纹代理（同音调低风险 / 异音调高风险）', () => {
  const a = analyzePcm(synth({ seconds: 1.6, bursts: [{ start: 0.1, dur: 0.5, amp: 0.3, freq: 120 }, { start: 0.9, dur: 0.5, amp: 0.3, freq: 120 }], noise: 0.0005 }), { sampleRate: SR });
  const b = analyzePcm(synth({ seconds: 1.6, bursts: [{ start: 0.1, dur: 0.5, amp: 0.3, freq: 130 }, { start: 0.9, dur: 0.5, amp: 0.3, freq: 130 }], noise: 0.0005 }), { sampleRate: SR });
  const c = analyzePcm(synth({ seconds: 1.6, bursts: [{ start: 0.1, dur: 0.5, amp: 0.3, freq: 300 }, { start: 0.9, dur: 0.5, amp: 0.3, freq: 300 }], noise: 0.0005 }), { sampleRate: SR });
  assert.ok(a.proxy && b.proxy && c.proxy);
  const near = assessMultiSpeaker([{ s: 0, e: 1.5, acoustic: { proxy: a.proxy } }, { s: 1.5, e: 3, acoustic: { proxy: b.proxy } }]);
  assert.equal(near.level, 'low', near.reasons.join(''));
  assert.equal(near.evidence.source, 'voiceprint-proxy');
  const far = assessMultiSpeaker([{ s: 0, e: 1.5, acoustic: { proxy: a.proxy } }, { s: 1.5, e: 3, acoustic: { proxy: c.proxy } }]);
  assert.equal(far.level, 'high', far.reasons.join(''));
  assert.ok(proxySimilarity(a.proxy, b.proxy) > proxySimilarity(a.proxy, c.proxy));
});

test('多人声：外部嵌入余弦优先于代理；负相关向量判高风险', () => {
  const s = [
    { s: 0, e: 1, embedding: [1, 0, 0, 0], acoustic: { proxy: [2, 0.2, 0.1] } },
    { s: 1, e: 2, embedding: [0.99, 0.01, 0, 0], acoustic: { proxy: [-1, 0.3, 3] } }
  ];
  const r = assessMultiSpeaker(s);
  assert.equal(r.level, 'low');
  assert.equal(r.evidence.source, 'embedding-cosine');
  assert.ok(cosineSimilarity([1, 0, 0, 0], [0.99, 0.01, 0, 0]) > 0.99);
  const neg = assessMultiSpeaker([{ s: 0, e: 1, embedding: [1, 0, 0, 0] }, { s: 1, e: 2, embedding: [-1, 0, 0, 0] }]);
  assert.equal(neg.level, 'high');
});

test('多人声：信息不足（单段/无特征）返回 unknown，不硬判', () => {
  const r = assessMultiSpeaker([{ s: 0, e: 2, t: '只有一句' }]);
  assert.equal(r.level, 'unknown');
  assert.equal(r.reliable, false);
  const r2 = assessMultiSpeaker([{ s: 0, e: 1, t: 'a' }, { s: 1, e: 2, t: 'b' }]);
  assert.equal(r2.level, 'unknown');
});

// ── 窗口聚合与可靠性 ─────────────────────────────────────────────────────
test('窗口聚合：局部高风险占比 <15% 降为中风险；可靠覆盖不足一半判 unknown', () => {
  const heavy = aggregateWindowRisks([
    { s: 0, e: 1, acoustic: { risks: { noise: fixedRisk('noise', 'high') } } },
    { s: 1, e: 5, acoustic: { risks: { noise: fixedRisk('noise', 'low') } } }
  ], 'noise');
  assert.equal(heavy.level, 'high');
  assert.equal(heavy.reliable, true);
  const local = aggregateWindowRisks([
    { s: 0, e: 0.5, acoustic: { risks: { noise: fixedRisk('noise', 'high') } } },
    { s: 0.5, e: 5, acoustic: { risks: { noise: fixedRisk('noise', 'low') } } }
  ], 'noise');
  assert.equal(local.level, 'medium');
  const thin = aggregateWindowRisks([
    { s: 0, e: 1, acoustic: { risks: { noise: fixedRisk('noise', 'high') } } },
    { s: 1, e: 5, t: '无分析' }
  ], 'noise');
  assert.equal(thin.level, 'unknown');
  assert.equal(thin.reliable, false);
  assert.equal(aggregateWindowRisks([{ s: 0, e: 2, t: '无分析' }], 'noise').level, 'unknown');
});

// ── 选段：主辅选择、风险规避、旧接口兼容、兜底 ───────────────────────────
test('选段：无任何声学数据时退化为旧排序，字段齐全', () => {
  const sentences = makeSentences(8);
  const base = buildReferenceCandidates(sentences).sort((a, b) => b.score - a.score || b.rate - a.rate);
  const picked = selectReferenceWindows(sentences, { max: 3, minSpacingSec: 12 });
  assert.ok(picked.length >= 1 && picked.length <= 3);
  assert.equal(picked[0].s, base[0].s);
  assert.equal(picked[0].e, base[0].e);
  assert.deepEqual(picked[0].flags, []);
  assert.ok(['ref', 'aux1', 'aux2'].includes(picked[0].role));
  assert.equal(picked[0].role, 'ref');
  for (const w of picked) {
    assert.equal(typeof w.s, 'number');
    assert.equal(typeof w.e, 'number');
    assert.equal(typeof w.dur, 'number');
    assert.equal(typeof w.text, 'string');
    assert.equal(typeof w.rate, 'number');
    assert.equal(typeof w.score, 'number');
    assert.ok(w.risks && w.risks.noise && w.risks.multiSpeaker);
    assert.ok(w.riskSummary && w.riskSummary.noise);
    assert.ok(w.quality && w.quality.worstRisk === 'unknown');
  }
  for (let i = 1; i < picked.length; i += 1) {
    assert.ok(Math.abs(picked[i].s - picked[0].s) >= 12);
  }
});

test('选段：高置信高风险候选被筛掉，低风险候选上位', () => {
  const clean = makeSentences(8);
  const blind = selectReferenceWindows(clean, { max: 3, minSpacingSec: 12 });
  const target = blind[0].sentenceRange;
  const poisoned = makeSentences(8, {
    extra: (i) => (i >= target[0] && i <= target[1] ? { acoustic: { risks: fixedRisks({ noise: fixedRisk('noise', 'high') }) } } : { acoustic: { risks: fixedRisks() } })
  });
  const picked = selectReferenceWindows(poisoned, { max: 3, minSpacingSec: 12 });
  assert.ok(picked.length >= 1);
  assert.ok(!(picked[0].sentenceRange[0] === target[0] && picked[0].sentenceRange[1] === target[1]), '被污染窗口不应成为主参考');
  assert.equal(picked[0].role, 'ref');
  assert.equal(picked[0].risks.noise.level, 'low');
  assert.ok(!picked.some((w) => w.risks.noise.level === 'high' && w.risks.noise.reliable));
});

test('选段：全部候选高风险时兜底不抛错，并标 all-rejected-fallback', () => {
  const allBad = makeSentences(6, { extra: () => ({ acoustic: { risks: fixedRisks({ noise: fixedRisk('noise', 'high') }) } }) });
  const picked = selectReferenceWindows(allBad, { max: 3, minSpacingSec: 12 });
  assert.ok(picked.length >= 1);
  assert.equal(picked[0].role, 'ref');
  assert.equal(picked[0].fallback, true);
  assert.ok(picked[0].flags.includes('high-risk'));
  assert.ok(picked[0].flags.includes('all-rejected-fallback'));
});

test('选段：辅助参考优先和主参考同一说话人', () => {
  const sentences = makeSentences(9, {
    extra: (i) => ({ spk: i < 6 ? 'A' : 'B' })
  });
  // 3~5 号句（同 A）加一点中风险噪声，惩罚分数但仍应优先于异说话人的 B
  for (let i = 3; i <= 5; i += 1) {
    sentences[i].acoustic = { risks: fixedRisks({ noise: fixedRisk('noise', 'medium') }) };
  }
  for (const i of [0, 1, 2, 6, 7, 8]) sentences[i].acoustic = { risks: fixedRisks() };
  const picked = selectReferenceWindows(sentences, { max: 3, minSpacingSec: 8 });
  assert.equal(picked.length, 3);
  assert.deepEqual(picked.map((w) => w.role), ['ref', 'aux1', 'aux2']);
  assert.equal(picked[0].sentenceRange[0], 0);
  assert.equal(picked[1].sentenceRange[0], 3);
  assert.equal(picked[1].quality.consistency, 1);
  assert.equal(picked[2].sentenceRange[0], 6);
  assert.equal(picked[2].quality.consistency, 0);
});

test('选段：无达标窗口时给 8 秒兜底窗口，字段与旧接口一致', () => {
  const sentences = [{ s: 1, e: 2.5, t: '短句' }];
  const picked = selectReferenceWindows(sentences);
  assert.equal(picked.length, 1);
  assert.equal(picked[0].s, 1);
  assert.equal(picked[0].e, 2.5);
  assert.equal(picked[0].rate, 0);
  assert.ok(picked[0].flags.includes('fallback-window'));
  assert.equal(picked[0].role, 'ref');
});

test('选段：使用 analyzePcm 产出的真实合成风险（噪声段被降权）', () => {
  // 9 句：0~2 干净，3~5 叠强噪声，6~8 干净
  const clean = analyzePcm(cleanPcm(), { sampleRate: SR });
  const noisy = analyzePcm(synth({ bursts: cleanBursts, noise: 0.12 }), { sampleRate: SR });
  assert.equal(noisy.risks.noise.level, 'high');
  const sentences = makeSentences(9, {
    extra: (i) => ({ acoustic: { risks: (i >= 3 && i <= 5) ? noisy.risks : clean.risks, proxy: (i >= 3 && i <= 5) ? noisy.proxy : clean.proxy } })
  });
  const picked = selectReferenceWindows(sentences, { max: 3, minSpacingSec: 12 });
  assert.ok(picked.length >= 1);
  for (const w of picked) {
    const inNoisy = w.sentenceRange[0] >= 3 && w.sentenceRange[1] <= 5;
    assert.equal(inNoisy, false, '强噪声窗口不应入选：' + JSON.stringify(w.sentenceRange));
  }
  assert.equal(worstRiskLevel(picked[0].risks), 'low');
});

test('风险工具：penalty / hardRejected / worst / summarize', () => {
  const low = fixedRisks();
  assert.equal(riskPenalty(low), 0);
  assert.equal(hardRejectedByRisks(low), false);
  const unk = { ...low, noise: unknownRisk('noise') };
  assert.equal(hardRejectedByRisks(unk), false);
  const unreliableHigh = { ...low, noise: fixedRisk('noise', 'high', false) };
  assert.equal(hardRejectedByRisks(unreliableHigh), false);
  assert.equal(riskPenalty(unreliableHigh), 0);
  const med = { ...low, noise: fixedRisk('noise', 'medium') };
  assert.ok(riskPenalty(med) > 0 && riskPenalty(med) < 1);
  assert.equal(worstRiskLevel(med), 'medium');
  assert.equal(hardRejectedByRisks({ ...low, clipping: fixedRisk('clipping', 'high') }), true);
  const sum = summarizeRisks(med);
  assert.equal(sum.noise.level, 'medium');
  assert.equal(sum.clipping.level, 'low');
});

// ── 质量元数据 ────────────────────────────────────────────────────────────
test('质量元数据：schema/风险摘要/角色序列化，旧语音质量字段保留', () => {
  const sentences = makeSentences(6, {
    extra: () => ({ spk: 'A', acoustic: { risks: fixedRisks({ noise: fixedRisk('noise', 'medium') }) } })
  });
  const picked = selectReferenceWindows(sentences, { max: 3, minSpacingSec: 12 });
  const refQuality = { score: 82, verdict: '合格', metrics: { duration: 8.2, speechSeconds: 7.1, speechRatio: 0.87, peakDb: -1.2 } };
  const meta = buildQualityMeta({ name: '合成测试', source: 'file', createdAt: 1766000000000, windows: picked, refQuality, verify: { attempts: [{ ok: true }, { ok: true }] } });
  assert.equal(meta.schema, 'voice-sample-quality/v1');
  assert.equal(meta.name, '合成测试');
  assert.equal(meta.summary.refQualityScore, 82);
  assert.equal(meta.summary.refVerdict, '合格');
  assert.equal(meta.summary.verifyTries, 2);
  assert.equal(meta.summary.worstRisk, 'medium');
  assert.equal(meta.samples.length, picked.length);
  assert.equal(meta.samples[0].role, 'ref');
  assert.ok(meta.samples[0].risks && meta.samples[0].risks.noise.level === 'medium');
  assert.ok(Array.isArray(meta.samples[0].riskReasons.noise));
  assert.ok(meta.risks.noise.level === 'medium');
  assert.equal(JSON.parse(JSON.stringify(meta)).schema, meta.schema);
});

test('质量元数据：缺省/空分片/null 分数不崩，风险标 unknown', () => {
  const empty = buildQualityMeta({});
  assert.equal(empty.schema, 'voice-sample-quality/v1');
  assert.equal(empty.samples.length, 0);
  assert.equal(empty.summary.worstRisk, 'unknown');
  assert.ok(empty.notes.length >= 1);
  const one = buildQualityMeta({ windows: [{ role: 'ref', s: 0, e: 8, dur: 8, score: null, baseScore: null, risks: null, flags: ['single-window'] }] });
  assert.equal(one.samples[0].score, null);
  assert.equal(one.samples[0].baseScore, null);
  assert.equal(one.summary.worstRisk, 'unknown');
  assert.ok(one.summary.flags.includes('single-window'));
});

// ── 旧接口 / 集成静态约束 ────────────────────────────────────────────────
test('voice-clone 保留旧导出并接入 voice-sample 质量链路', () => {
  const file = path.join(HERE, '..', 'src', 'voice-clone.js');
  const src = fs.readFileSync(file, 'utf8');
  for (const name of ['normalizeVoiceName', 'listProfiles', 'detectPromptLang', 'switchPatch', 'pickBestWindow', 'pickReferenceWindows', 'stopAsrServer', 'learnAndInstall']) {
    assert.ok(new RegExp('export (async )?function ' + name + '\\(').test(src), '缺少旧导出 ' + name);
  }
  assert.ok(/from '\.\/voice-sample\.js'/.test(src), '未引入 voice-sample.js');
  assert.ok(/selectReferenceWindows\(/.test(src), '选段未委托 selectReferenceWindows');
  assert.ok(/attachSentenceAcoustics\(media, lines, work, onLog\)/.test(src), '未在选段前分析句子声学风险');
  assert.ok(/buildQualityMeta\(\{/.test(src), '未写质量元数据');
  assert.ok(/score: graded\.score, speechSeconds: graded\.metrics\.speechSeconds, speechRatio: graded\.metrics\.speechRatio/.test(src), '旧 quality 字段丢失');
  assert.ok(/writeFileSync\(path\.join\(outDir, 'ref\.json'\)/.test(src), '仍应写 ref.json');
  assert.ok(/return \{ name, bytes: size, seconds:/.test(src), 'learnAndInstall 返回值结构被破坏');
});

// ── 汇总 ──────────────────────────────────────────────────────────────────
process.stdout.write('\n' + passed + ' passed, ' + failed + ' failed\n');
if (failed) {
  for (const f of failures) process.stdout.write('FAIL: ' + f.name + '\n  ' + String(f.error && f.error.stack || f.error) + '\n');
  process.exitCode = 1;
}
