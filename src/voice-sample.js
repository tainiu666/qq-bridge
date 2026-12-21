// 学嗓选段增强：纯 JS 声学风险检测 + 主辅参考选择 + 质量元数据。
//
// 设计约束：
//   · 每项风险只给 low / medium / high / unknown 和「是否可靠」；没有静音段就估不了噪声、
//     没有句尾就估不了混响、片段不够就估不了声纹 —— 这些一律 unknown，不参与硬筛。
//   · 多人声检测有说话人标签（spk / speaker / speakerId）时优先用标签；没有才退回
//     「声纹代理」（基频 f0 / 过零率 / 高低频比）或外部嵌入的余弦一致性，并在 reasons 写明来源。
//   · 只有「高置信的 high 风险」才硬筛；全部候选都被筛掉时按分数择优并标 fallback，不抛错。
//   · 合成 PCM 即可单测，不依赖 ffmpeg / 模型文件。
//
// 本文件只做纯计算，不读写磁盘。

export const SAMPLE_DEFAULTS = {
  sampleRate: 16000,
  frameMs: 20,
  clipThreshold: 0.999,
  activeRangeDb: 30,
  activeFloorDb: -45,
  minDurationSec: 0.2
};

// 信噪比（dB）：>=25 低风险，15~25 中风险，<15 高风险
export const NOISE_THRESHOLDS = { lowSnrDb: 25, highSnrDb: 15 };
// 削波：样本触顶比例 >=0.2% 或峰值贴近满刻度 -> 高风险；>=0.02% 或峰值 >= -0.2dB -> 中风险
export const CLIP_THRESHOLDS = { mediumRatio: 0.0002, highRatio: 0.002, mediumPeakDb: -0.2, highPeakDb: -0.1 };
// 混响：以「句尾衰减到 噪声底+8dB 所需时间」为主（20ms/帧），残余能量比作佐证
// 衰减 >=200ms 或残余能量比 >=0.08% -> 高风险；>=80ms 或 >=0.02% -> 中风险
export const REVERB_THRESHOLDS = { lowDecayMs: 80, highDecayMs: 200, lowTail: 0.0002, highTail: 0.0008 };
// 声纹相似度（代理）：>=0.72 低风险，>=0.5 中风险，<0.5 高风险
export const SPEAKER_SIM_THRESHOLDS = { low: 0.72, high: 0.5 };
// 外部说话人嵌入余弦：>=0.75 低风险，>=0.55 中风险，<0.55 高风险
export const EMBEDDING_SIM_THRESHOLDS = { low: 0.75, high: 0.55 };
// 声纹代理各维度的容差（差异达到该值记 0 相似）
export const VOICEPRINT_PROXY_SCALES = { logF0Octave: 0.6, zcr: 0.02, lhRatioLog: 0.8 };

const RISK_WEIGHTS = { noise: 0.25, clipping: 0.25, reverb: 0.2, multiSpeaker: 0.3 };
const LEVEL_RISK = { low: 0, medium: 0.5, high: 1, unknown: 0 };
const LEVEL_ORDER = { unknown: 0, low: 1, medium: 2, high: 3 };

function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
function round(v, digits = 2) { const p = 10 ** digits; return Math.round(v * p) / p; }
function dbOf(power) { return 10 * Math.log10(Math.max(power, 1e-12)); }
function median(values) {
  const a = values.filter((v) => Number.isFinite(v)).sort((x, y) => x - y);
  if (!a.length) return null;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

function riskOf(metric, level, reliable, reasons, evidence = {}) {
  return { metric, level, reliable: !!reliable, risk: reliable ? LEVEL_RISK[level] : null, reasons, evidence };
}
function unknownRisk(metric, reasons, evidence = {}) {
  return riskOf(metric, 'unknown', false, reasons, evidence);
}

function toFloatSamples(input) {
  if (!input) return null;
  if (input.samples) return { samples: input.samples, sampleRate: Number(input.sampleRate) || SAMPLE_DEFAULTS.sampleRate };
  let raw = input;
  if (Array.isArray(raw)) return { samples: Float32Array.from(raw), sampleRate: 0 };
  if (raw instanceof Float32Array) return { samples: raw, sampleRate: 0 };
  if (raw instanceof Int16Array) {
    const out = new Float32Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) out[i] = raw[i] / 32768;
    return { samples: out, sampleRate: 0 };
  }
  if (raw instanceof ArrayBuffer) raw = new Uint8Array(raw);
  if (raw instanceof Uint8Array || Buffer.isBuffer(raw)) {
    const n = Math.floor(raw.length / 2);
    const out = new Float32Array(n);
    for (let i = 0; i < n; i += 1) {
      const lo = raw[raw.byteOffset + i * 2];
      const hi = raw[raw.byteOffset + i * 2 + 1];
      let v = lo | (hi << 8);
      if (v & 0x8000) v -= 0x10000;
      out[i] = v / 32768;
    }
    return { samples: out, sampleRate: 0 };
  }
  return null;
}

/**
 * 分析一段 PCM（Float32 [-1,1] / Int16Array / s16le Buffer / { samples, sampleRate }）。
 * 返回逐项风险 risks 与可复用的声纹代理 proxy。纯 CPU，不调用 ffmpeg。
 */
export function analyzePcm(input, opts = {}) {
  const cfg = { ...SAMPLE_DEFAULTS, ...opts };
  const parsed = toFloatSamples(input);
  if (!parsed) return { ok: false, reason: '不支持的采样数据', risks: emptyRisks('输入不是 PCM 采样'), proxy: null };
  const sampleRate = Number(cfg.sampleRate) || parsed.sampleRate || SAMPLE_DEFAULTS.sampleRate;
  const x = parsed.samples;
  const n = x.length;
  const duration = n / sampleRate;
  if (duration < cfg.minDurationSec) return { ok: false, reason: '音频太短（' + round(duration, 2) + 's），指标不可靠', duration: round(duration, 3), risks: emptyRisks('音频太短'), proxy: null };
  const frameLen = Math.max(1, Math.round(sampleRate * cfg.frameMs / 1000));
  const frameCount = Math.floor(n / frameLen);
  if (frameCount < 2) return { ok: false, reason: '帧数不足', duration: round(duration, 3), risks: emptyRisks('帧数不足'), proxy: null };

  let clipped = 0;
  let maxAbs = 0;
  for (let i = 0; i < n; i += 1) {
    const a = Math.abs(x[i]);
    if (a > maxAbs) maxAbs = a;
    if (a >= cfg.clipThreshold) clipped += 1;
  }
  const frames = [];
  for (let f = 0; f < frameCount; f += 1) {
    const start = f * frameLen;
    let sumSq = 0;
    let zc = 0;
    let prev = x[start];
    for (let i = 0; i < frameLen; i += 1) {
      const v = x[start + i];
      sumSq += v * v;
      if ((v >= 0 && prev < 0) || (v < 0 && prev >= 0)) zc += 1;
      prev = v;
    }
    frames.push({ start, power: sumSq / frameLen, db: dbOf(sumSq / frameLen), zcr: zc / frameLen });
  }
  const allDb = frames.map((f) => f.db).sort((a, b) => a - b);
  const pct = (p) => allDb[Math.min(allDb.length - 1, Math.max(0, Math.floor((allDb.length - 1) * p)))];
  const p10 = pct(0.1);
  const p90 = pct(0.9);
  const dynamicRange = p90 - p10;
  const peakFrameDb = allDb[allDb.length - 1];

  // ── 削波 ──
  const clipRatio = clipped / n;
  const peakDb = dbOf(maxAbs * maxAbs);
  let clipLevel = 'low';
  const clipReasons = [];
  if (clipRatio >= CLIP_THRESHOLDS.highRatio) {
    clipLevel = 'high';
    clipReasons.push('削波样本占 ' + round(clipRatio * 100, 3) + '%（下限 ' + CLIP_THRESHOLDS.highRatio * 100 + '%），波形被削平');
  } else if (clipRatio >= CLIP_THRESHOLDS.mediumRatio) {
    clipLevel = 'medium';
    clipReasons.push('有少量削波样本（' + round(clipRatio * 100, 3) + '%）');
  }
  if (peakDb >= CLIP_THRESHOLDS.highPeakDb && clipLevel !== 'high' && clipRatio >= CLIP_THRESHOLDS.mediumRatio) {
    clipLevel = 'high';
    clipReasons.push('峰值 ' + round(peakDb, 2) + ' dBFS 贴满刻度且已有削波样本');
  } else if (peakDb >= CLIP_THRESHOLDS.mediumPeakDb && clipLevel === 'low') {
    clipLevel = 'medium';
    clipReasons.push('峰值 ' + round(peakDb, 2) + ' dBFS 接近满刻度（可能被限幅）');
  }
  if (!clipReasons.length) clipReasons.push('峰值 ' + round(peakDb, 2) + ' dBFS，未见削波');
  const clipping = riskOf('clipping', clipLevel, true, clipReasons, { clipRatio: round(clipRatio, 6), peakDb: round(peakDb, 2), clippedSamples: clipped });

  // ── 背景噪声 ──
  // 噪声底取帧能量最低的 10% 分位（静音/句间），语音电平取高于噪声底 10dB 的帧中位数。
  // 帧能量几乎恒定（动态范围 <10dB）时无法区分「连续说话」和「底噪」，只报 unknown。
  let noiseFloorDb = null;
  let speechDb = null;
  let snrDb = null;
  let noise;
  const minQuiet = Math.max(2, Math.ceil(frameCount * 0.03));
  const quietCandidates = frames.filter((f) => f.db <= p10 + 6);
  if (peakFrameDb < -60) {
    noise = unknownRisk('noise', ['没有检测到语音帧（可能全是静音）'], { peakFrameDb: round(peakFrameDb, 2) });
  } else if (quietCandidates.length < minQuiet || dynamicRange < 10) {
    noise = unknownRisk('noise', ['帧间能量变化只有 ' + round(dynamicRange, 1) + ' dB / 可用静音帧 ' + quietCandidates.length + '，分不清底噪和连续说话，不硬判'], { dynamicRangeDb: round(dynamicRange, 1), quietFrames: quietCandidates.length });
  } else {
    noiseFloorDb = Math.max(-120, median(quietCandidates.map((f) => f.db)));
    const speechFrames = frames.filter((f) => f.db > noiseFloorDb + 10);
    if (speechFrames.length < Math.max(2, Math.ceil(frameCount * 0.05))) {
      noise = unknownRisk('noise', ['高于噪声底 10dB 的语音帧不足'], { quietFrames: quietCandidates.length });
    } else {
      speechDb = median(speechFrames.map((f) => f.db));
      snrDb = speechDb - noiseFloorDb;
      let level = 'low';
      if (snrDb < NOISE_THRESHOLDS.highSnrDb) level = 'high';
      else if (snrDb < NOISE_THRESHOLDS.lowSnrDb) level = 'medium';
      const reasons = ['信噪比约 ' + round(snrDb, 1) + ' dB（噪声底 ' + round(noiseFloorDb, 1) + ' dB，语音 ' + round(speechDb, 1) + ' dB）'];
      if (level !== 'low') reasons.push(level === 'high' ? '背景噪声明显盖住人声' : '背景噪声偏高，建议换更干净片段');
      noise = riskOf('noise', level, true, reasons, { snrDb: round(snrDb, 1), noiseFloorDb: round(noiseFloorDb, 1), speechDb: round(speechDb, 1), quietFrames: quietCandidates.length });
    }
  }
  const hasNoise = noise.reliable === true && noiseFloorDb != null;
  const activeThreshold = hasNoise ? noiseFloorDb + 15 : Math.max(cfg.activeFloorDb, peakFrameDb - cfg.activeRangeDb);
  const active = frames.map((f) => f.db > activeThreshold);
  const activeFrames = frames.filter((_, i) => active[i]);
  const quietFrames = frames.filter((_, i) => !active[i]);
  const activeCount = activeFrames.length;

  // ── 混响（句尾衰减时间 + 残余能量比，必须能估出噪声底） ──
  let reverb;
  {
    if (!hasNoise) {
      reverb = unknownRisk('reverb', ['噪声底不可靠，分不清句尾残余是混响还是底噪，不硬判'], { boundaries: 0 });
    } else {
      const noisePower = 10 ** (noiseFloorDb / 10);
      const stopDb = noiseFloorDb + 8;
      const loud = frames.map((f) => f.db > noiseFloorDb + 20);
      const loudFrames = frames.filter((_, i) => loud[i]);
      const loudPower = loudFrames.length ? loudFrames.reduce((s, f) => s + f.power, 0) / loudFrames.length : 0;
      const tails = [];
      const decays = [];
      for (let f = 0; f < frames.length - 1; f += 1) {
        if (!loud[f] || loud[f + 1]) continue;
        let sum = 0;
        let used = 0;
        for (let k = 1; k <= 5 && f + k < frames.length && !loud[f + k]; k += 1) {
          sum += Math.max(0, frames[f + k].power - noisePower);
          used += 1;
        }
        if (!used) continue;
        tails.push(sum / used);
        let k = 1;
        while (k <= 50 && f + k < frames.length && !loud[f + k] && frames[f + k].db > stopDb) k += 1;
        if (k > 50) k = 50;
        decays.push(k * cfg.frameMs);
      }
      if (loudFrames.length < 2 || !tails.length || !loudPower) {
        reverb = unknownRisk('reverb', ['明显高出噪声底 20dB 的句尾不足（' + tails.length + ' 处），估不出混响，不硬判'], { boundaries: tails.length });
      } else {
        const tailRatio = clamp((tails.reduce((s, v) => s + v, 0) / tails.length) / loudPower, 0, 10);
        const decayMs = decays.reduce((s, v) => s + v, 0) / decays.length;
        let level = 'low';
        if (decayMs >= REVERB_THRESHOLDS.highDecayMs || tailRatio >= REVERB_THRESHOLDS.highTail) level = 'high';
        else if (decayMs >= REVERB_THRESHOLDS.lowDecayMs || tailRatio >= REVERB_THRESHOLDS.lowTail) level = 'medium';
        const reasons = ['句尾残余能量比 ' + round(tailRatio, 4) + '（' + tails.length + ' 处句尾），衰减约 ' + Math.round(decayMs) + ' ms 才回到底噪'];
        if (level !== 'low') reasons.push(level === 'high' ? '混响/回声很重，参考音会发糊' : '有一定混响，参考音可能不够干');
        reverb = riskOf('reverb', level, true, reasons, { tailRatio: round(tailRatio, 4), decayMs: Math.round(decayMs), boundaries: tails.length });
      }
    }
  }

  // ── 声纹代理（供多人声风险与主辅一致性使用） ──
  const proxyInfo = voiceprintProxyFrom(x, frames, active, frameLen, sampleRate);
  const multiSpeaker = unknownRisk('multiSpeaker', ['需要至少两段带说话人标签/声纹特征的片段'], {});

  return {
    ok: true,
    sampleRate,
    duration: round(duration, 3),
    speechDetected: activeCount >= 2 && peakFrameDb >= -60,
    activeFrames: activeCount,
    quietFrames: quietFrames.length,
    metrics: {
      clipRatio: round(clipRatio, 6),
      peakDb: round(peakDb, 2),
      noiseFloorDb: noiseFloorDb != null ? round(noiseFloorDb, 1) : null,
      speechDb: speechDb != null ? round(speechDb, 1) : null,
      snrDb: snrDb != null ? round(snrDb, 1) : null,
      tailRatio: reverb.evidence?.tailRatio ?? null,
      decayMs: reverb.evidence?.decayMs ?? null,
      f0Mean: proxyInfo.f0Mean != null ? round(proxyInfo.f0Mean, 1) : null,
      zcr: round(proxyInfo.zcrMean, 5),
      lhRatio: proxyInfo.proxy ? round(proxyInfo.proxy[2], 3) : null
    },
    proxy: proxyInfo.proxy,
    f0Mean: proxyInfo.f0Mean,
    risks: { noise, clipping, reverb, multiSpeaker }
  };
}

function emptyRisks(reason) {
  return {
    noise: unknownRisk('noise', [reason], {}),
    clipping: unknownRisk('clipping', [reason], {}),
    reverb: unknownRisk('reverb', [reason], {}),
    multiSpeaker: unknownRisk('multiSpeaker', [reason], {})
  };
}

function voiceprintProxyFrom(x, frames, active, frameLen, sampleRate) {
  const minLag = Math.max(2, Math.floor(sampleRate / 400));
  const maxLag = Math.min(frameLen - 2, Math.floor(sampleRate / 70));
  const activeIdx = [];
  for (let i = 0; i < frames.length; i += 1) if (active[i]) activeIdx.push(i);
  if (!activeIdx.length) return { proxy: null, f0Mean: null, zcrMean: 0 };
  const step = Math.max(1, Math.floor(activeIdx.length / 120));
  const f0s = [];
  let zcrSum = 0;
  let zcrCount = 0;
  for (let a = 0; a < activeIdx.length; a += step) {
    const f = frames[activeIdx[a]];
    zcrSum += f.zcr;
    zcrCount += 1;
    if (f.power < 1e-7) continue;
    let bestLag = 0;
    let bestR = 0;
    const corr = [];
    for (let lag = minLag; lag <= maxLag; lag += 1) {
      let num = 0;
      let s1 = 0;
      let s2 = 0;
      for (let i = 0; i < frameLen - lag; i += 1) {
        const v1 = x[f.start + i];
        const v2 = x[f.start + i + lag];
        num += v1 * v2;
        s1 += v1 * v1;
        s2 += v2 * v2;
      }
      const denom = Math.sqrt(s1 * s2);
      const r = denom > 1e-9 ? num / denom : 0;
      corr.push([lag, r]);
      if (r > bestR) { bestR = r; bestLag = lag; }
    }
    // 取不低于最高相关 90% 的「最小滞后」作基频，避免倍周期（160Hz 误读成 80Hz）
    if (bestR >= 0.35) {
      const pick = corr.find(([, r]) => r >= bestR * 0.9 && r >= 0.35);
      if (pick && pick[0] > minLag) f0s.push(sampleRate / pick[0]);
    }
  }
  const zcrMean = zcrCount ? zcrSum / zcrCount : 0;
  const f0Mean = f0s.length >= 2 ? median(f0s) : null;
  // 高低频比：一阶差分能量近似高频，原始能量近似总能量
  let totalPower = 0;
  let diffPower = 0;
  for (let i = 1; i < x.length; i += 1) {
    totalPower += x[i] * x[i];
    const d = x[i] - x[i - 1];
    diffPower += d * d;
  }
  const lhRatio = Math.max(1e-6, (totalPower + 1e-12) / (diffPower + 1e-12));
  const proxy = f0Mean != null
    ? [Math.log2(f0Mean / 100), zcrMean, Math.log2(lhRatio)]
    : null;
  return { proxy, f0Mean, zcrMean };
}

/** 两段声纹代理的相似度（0~1），各维按容差归一，越像越接近 1。 */
export function proxySimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length < 3 || b.length < 3) return null;
  const s = VOICEPRINT_PROXY_SCALES;
  const parts = {
    f0: 1 - clamp(Math.abs(a[0] - b[0]) / s.logF0Octave, 0, 1),
    zcr: 1 - clamp(Math.abs(a[1] - b[1]) / s.zcr, 0, 1),
    lh: 1 - clamp(Math.abs(a[2] - b[2]) / s.lhRatioLog, 0, 1)
  };
  return clamp((parts.f0 * 0.5 + parts.zcr * 0.25 + parts.lh * 0.25), 0, 1);
}

export function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.length < 4) return null;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na <= 0 || nb <= 0) return null;
  return clamp(dot / Math.sqrt(na * nb), -1, 1);
}

function labelOf(sentence) {
  const raw = sentence?.spk ?? sentence?.speaker ?? sentence?.speakerId ?? sentence?.speaker_id;
  if (raw == null) return null;
  const s = String(raw).trim();
  return s ? s : null;
}
function embeddingOf(sentence) {
  const raw = sentence?.embedding ?? sentence?.voiceprint ?? sentence?.spkEmbedding ?? sentence?.spk_embedding;
  return Array.isArray(raw) && raw.length >= 4 && raw.every((v) => Number.isFinite(Number(v))) ? raw.map(Number) : null;
}
function proxyOf(sentence) {
  const raw = sentence?.acoustic?.proxy ?? sentence?.proxy;
  return Array.isArray(raw) && raw.length >= 3 && raw.every((v) => Number.isFinite(Number(v))) ? raw : null;
}
function durationOf(sentence) {
  const dur = Number(sentence?.e) - Number(sentence?.s);
  if (Number.isFinite(dur) && dur > 0) return dur;
  return Number(sentence?.dur) > 0 ? Number(sentence.dur) : 0;
}

function levelFromSimilarity(meanSim, thresholds) {
  if (meanSim >= thresholds.low) return 'low';
  if (meanSim >= thresholds.high) return 'medium';
  return 'high';
}

/**
 * 多人声风险：有标签优先用标签（占比够高才算可靠）；否则用嵌入余弦；再否则用声纹代理。
 * 只要片段 < 2 或没有任何一种可靠特征，就返回 unknown，不硬判。
 * @param {object[]} sentences 句级片段：{ s, e, t, spk?, embedding?, acoustic?: { proxy } }
 */
export function assessMultiSpeaker(sentences, opts = {}) {
  const list = (Array.isArray(sentences) ? sentences : []).filter(Boolean);
  const totalDur = list.reduce((s, x) => s + Math.max(durationOf(x), 0.01), 0);
  const labeled = list.map((x) => ({ x, label: labelOf(x), dur: Math.max(durationOf(x), 0.01) })).filter((v) => v.label != null);
  const labeledDur = labeled.reduce((s, v) => s + v.dur, 0);
  if (labeled.length && labeled.length === list.length && totalDur > 0) {
    const byLabel = new Map();
    for (const v of labeled) byLabel.set(v.label, (byLabel.get(v.label) || 0) + v.dur);
    const sorted = [...byLabel.entries()].sort((a, b) => b[1] - a[1]);
    const dominant = sorted[0][1] / labeledDur;
    const labels = sorted.map(([k]) => k);
    const evidence = { source: 'speaker-label', labels, dominantShare: round(dominant, 3), segments: list.length };
    if (labels.length === 1) {
      return riskOf('multiSpeaker', 'low', true, ['说话人标签唯一（' + labels[0] + '，' + list.length + ' 段）'], evidence);
    }
    const level = dominant >= 0.9 ? 'medium' : 'high';
    return riskOf('multiSpeaker', level, true, ['同一窗口出现 ' + labels.length + ' 个说话人标签：' + labels.join(' / ') + '（主说话人占 ' + Math.round(dominant * 100) + '%）'], evidence);
  }
  if (labeled.length && totalDur > 0 && labeledDur / totalDur >= 0.6) {
    // 标签只覆盖部分片段：按已标注部分判，理由里说明覆盖比例
    const byLabel = new Map();
    for (const v of labeled) byLabel.set(v.label, (byLabel.get(v.label) || 0) + v.dur);
    const sorted = [...byLabel.entries()].sort((a, b) => b[1] - a[1]);
    const dominant = sorted[0][1] / labeledDur;
    const labels = sorted.map(([k]) => k);
    const evidence = { source: 'speaker-label-partial', labels, dominantShare: round(dominant, 3), coverage: round(labeledDur / totalDur, 3) };
    if (labels.length === 1) return riskOf('multiSpeaker', 'low', true, ['已标注片段说话人唯一（' + labels[0] + '，覆盖 ' + Math.round(labeledDur / totalDur * 100) + '%）'], evidence);
    return riskOf('multiSpeaker', dominant >= 0.9 ? 'medium' : 'high', true, ['已标注片段出现 ' + labels.length + ' 个说话人标签：' + labels.join(' / ') + '（覆盖 ' + Math.round(labeledDur / totalDur * 100) + '%）'], evidence);
  }

  // 外部说话人嵌入
  const emb = list.map((x) => embeddingOf(x));
  if (emb.length >= 2 && emb.every(Boolean)) {
    let sum = 0;
    let count = 0;
    let min = 1;
    for (let i = 0; i < emb.length; i += 1) {
      for (let j = i + 1; j < emb.length; j += 1) {
        const sim = cosineSimilarity(emb[i], emb[j]);
        if (sim == null) return unknownRisk('multiSpeaker', ['说话人嵌入不可用'], {});
        sum += sim;
        count += 1;
        if (sim < min) min = sim;
      }
    }
    const meanSim = sum / count;
    const level = levelFromSimilarity(meanSim, EMBEDDING_SIM_THRESHOLDS);
    const reasons = ['说话人嵌入平均余弦 ' + round(meanSim, 3) + '，最低 ' + round(min, 3) + '（' + list.length + ' 段）'];
    if (level !== 'low') reasons.push(level === 'high' ? '片段间声纹差异大，可能混入别人的声音' : '声纹一致性一般，可能有少量他人声音/变调');
    return riskOf('multiSpeaker', level, true, reasons, { source: 'embedding-cosine', meanSimilarity: round(meanSim, 3), minSimilarity: round(min, 3), segments: list.length });
  }

  // 声纹代理
  const proxies = list.map((x) => proxyOf(x));
  if (proxies.length >= 2 && proxies.every(Boolean)) {
    let sum = 0;
    let count = 0;
    let min = 1;
    for (let i = 0; i < proxies.length; i += 1) {
      for (let j = i + 1; j < proxies.length; j += 1) {
        const sim = proxySimilarity(proxies[i], proxies[j]);
        if (sim == null) return unknownRisk('multiSpeaker', ['声纹代理特征不可用'], {});
        sum += sim;
        count += 1;
        if (sim < min) min = sim;
      }
    }
    const meanSim = sum / count;
    const level = levelFromSimilarity(meanSim, SPEAKER_SIM_THRESHOLDS);
    const evidence = { source: 'voiceprint-proxy', meanSimilarity: round(meanSim, 3), minSimilarity: round(min, 3), segments: list.length, note: 'f0/过零率/高低频比代理，非真实声纹' };
    if (list.length < (opts.minProxySegments || 2)) return unknownRisk('multiSpeaker', ['片段不足，声纹代理不可靠'], evidence);
    const reasons = ['声纹代理一致度 ' + round(meanSim, 3) + '（最低 ' + round(min, 3) + '，' + list.length + ' 段，f0/过零率/高低频比）'];
    if (level !== 'low') reasons.push(level === 'high' ? '代理特征差异大，可能不是同一个人（仅作风险提示）' : '代理特征有波动，可能换人/情绪变化（仅作风险提示）');
    return riskOf('multiSpeaker', level, true, reasons, evidence);
  }

  // 单段带标签的情况
  if (labeled.length && totalDur > 0) {
    const labels = [...new Set(labeled.map((v) => v.label))];
    if (labels.length === 1 && labeled.length === list.length) return riskOf('multiSpeaker', 'low', true, ['说话人标签唯一（' + labels[0] + '）'], { source: 'speaker-label', labels });
  }
  return unknownRisk('multiSpeaker', ['没有说话人标签 / 嵌入 / 声纹代理（需至少 2 段），不硬判'], { segments: list.length });
}

/**
 * 汇总一个窗口内各句的声学风险（noise / clipping / reverb）。
 * 可靠分析覆盖不足一半时返回 unknown；最差等级只占很小比例时降一级，避免局部瑕疵误杀整段。
 */
export function aggregateWindowRisks(sentences, metric) {
  const list = (Array.isArray(sentences) ? sentences : []).filter(Boolean);
  const entries = [];
  let total = 0;
  for (const x of list) {
    const dur = Math.max(durationOf(x), 0.01);
    total += dur;
    const r = x?.risks?.[metric] ?? x?.acoustic?.risks?.[metric];
    if (r && r.metric === metric) entries.push({ r, dur });
  }
  const reliable = entries.filter((e) => e.r && e.r.reliable !== false && e.r.level && e.r.level !== 'unknown');
  const reliableDur = reliable.reduce((s, e) => s + e.dur, 0);
  if (!entries.length) {
    if (metric === 'multiSpeaker') return assessMultiSpeaker(list);
    return unknownRisk(metric, ['缺少该窗口的声学分析结果'], {});
  }
  if (metric === 'multiSpeaker') return assessMultiSpeaker(list);
  if (!reliable.length || total <= 0 || reliableDur / total < 0.5) {
    return unknownRisk(metric, ['可靠分析只覆盖 ' + Math.round(total > 0 ? reliableDur / total * 100 : 0) + '% 片段，不硬判'], { coverage: round(total > 0 ? reliableDur / total : 0, 2) });
  }
  // 按时长加权
  const shares = { low: 0, medium: 0, high: 0 };
  const reasons = [];
  const evidence = { source: 'aggregate', segments: reliable.length, coverage: round(reliableDur / total, 2) };
  for (const e of reliable) {
    shares[e.r.level] = (shares[e.r.level] || 0) + e.dur;
  }
  let worst = 'low';
  for (const lv of ['low', 'medium', 'high']) if (shares[lv] > 0) worst = lv;
  const worstShare = shares[worst] / reliableDur;
  let level = worst;
  if (worst === 'high' && worstShare < 0.15) level = 'medium';
  if (worst === 'medium' && worstShare < 0.1) level = 'low';
  for (const e of reliable) if (e.r.reasons?.length) reasons.push(e.r.reasons.join('；'));
  const uniq = [...new Set(reasons)].slice(0, 3);
  if (worstShare < 1) uniq.push('高风险片段时长占 ' + Math.round(worstShare * 100) + '%');
  evidence.levelShare = { low: round(shares.low / reliableDur, 2), medium: round(shares.medium / reliableDur, 2), high: round(shares.high / reliableDur, 2) };
  return riskOf(metric, level, true, uniq, evidence);
}

/** 对窗口的所有声学风险 + 多人声做评估。 */
export function assessWindowRisks(sentences, opts = {}) {
  const list = Array.isArray(sentences) ? sentences : [];
  return {
    noise: aggregateWindowRisks(list, 'noise'),
    clipping: aggregateWindowRisks(list, 'clipping'),
    reverb: aggregateWindowRisks(list, 'reverb'),
    multiSpeaker: assessMultiSpeaker(list, opts)
  };
}

export function riskPenalty(risks) {
  let penalty = 0;
  for (const key of Object.keys(RISK_WEIGHTS)) {
    const r = risks?.[key];
    if (!r || r.reliable === false || r.level === 'unknown') continue;
    penalty += RISK_WEIGHTS[key] * (LEVEL_RISK[r.level] || 0);
  }
  return clamp(penalty, 0, 1);
}
export function worstRiskLevel(risks) {
  let worst = 'unknown';
  for (const key of Object.keys(RISK_WEIGHTS)) {
    const lv = risks?.[key]?.level || 'unknown';
    if (LEVEL_ORDER[lv] > LEVEL_ORDER[worst]) worst = lv;
  }
  // 只要有可靠的低风险项，unknown 不算最差
  if (worst === 'unknown') {
    const anyReliable = Object.keys(RISK_WEIGHTS).some((k) => risks?.[k]?.reliable);
    if (anyReliable) return 'low';
  }
  return worst;
}
export function hardRejectedByRisks(risks) {
  return Object.keys(RISK_WEIGHTS).some((k) => {
    const r = risks?.[k];
    return r && r.reliable !== false && r.level === 'high';
  });
}
export function summarizeRisks(risks) {
  const out = {};
  for (const k of Object.keys(RISK_WEIGHTS)) {
    const r = risks?.[k];
    out[k] = r ? { level: r.level, reliable: r.reliable !== false, risk: r.reliable === false ? null : r.risk } : { level: 'unknown', reliable: false, risk: null };
  }
  return out;
}

/** 生成候选窗口（5~9.5s、连续句间停顿 <=0.7s、去标点 >=8 字），公式与旧实现一致。 */
export function buildReferenceCandidates(sentences, opts = {}) {
  const gapSec = Number(opts.maxGapSec) > 0 ? Number(opts.maxGapSec) : 0.7;
  const minDur = Number(opts.minDurationSec) > 0 ? Number(opts.minDurationSec) : 5;
  const maxDur = Number(opts.maxDurationSec) > 0 ? Number(opts.maxDurationSec) : 9.5;
  const minChars = Number(opts.minChars) > 0 ? Number(opts.minChars) : 8;
  const list = (Array.isArray(sentences) ? sentences : []).filter((s) => s && Number(s.e) > Number(s.s) && String(s.t || '').trim());
  const cands = [];
  for (let i = 0; i < list.length; i += 1) {
    let text = '';
    for (let j = i; j < list.length && j < i + 4; j += 1) {
      if (j > i && Number(list[j].s) - Number(list[j - 1].e) > gapSec) break;
      text += String(list[j].t || '');
      const dur = Number(list[j].e) - Number(list[i].s);
      if (dur < minDur) continue;
      if (dur > maxDur) break;
      const chars = text.replace(/[^\u4e00-\u9fffA-Za-z0-9]/g, '').length;
      if (chars < minChars) continue;
      const rate = chars / dur;
      const rateScore = 1 - Math.min(1, Math.abs(rate - 3.6) / 3);
      const durScore = 1 - Math.min(1, Math.abs(dur - 7.5) / 3.5);
      cands.push({ i, j, s: Number(list[i].s), e: Number(list[j].e), dur, text, rate, chars, score: rateScore * 0.55 + durScore * 0.45 });
    }
  }
  return cands;
}

function singleLabel(list) {
  const labels = new Set();
  for (const x of list) {
    const l = labelOf(x);
    if (l == null) return null;
    labels.add(l);
  }
  return labels.size === 1 ? [...labels][0] : null;
}

/** 两段窗口的说话人一致性（1 最像，null 表示没有可靠依据），优先标签，其次嵌入，最后代理。 */
export function speakerConsistency(aSentences, bSentences) {
  const la = singleLabel(aSentences || []);
  const lb = singleLabel(bSentences || []);
  if (la != null && lb != null) return la === lb ? 1 : 0;
  const ea = (aSentences || []).map(embeddingOf);
  const eb = (bSentences || []).map(embeddingOf);
  if (ea.length && eb.length && ea.every(Boolean) && eb.every(Boolean)) {
    let sum = 0;
    let count = 0;
    for (const x of ea) for (const y of eb) {
      const s = cosineSimilarity(x, y);
      if (s != null) { sum += s; count += 1; }
    }
    if (count) return clamp(sum / count, 0, 1);
  }
  const pa = (aSentences || []).map(proxyOf).filter(Boolean);
  const pb = (bSentences || []).map(proxyOf).filter(Boolean);
  if (pa.length && pb.length) {
    let sum = 0;
    let count = 0;
    for (const x of pa) for (const y of pb) {
      const s = proxySimilarity(x, y);
      if (s != null) { sum += s; count += 1; }
    }
    if (count) return clamp(sum / count, 0, 1);
  }
  return null;
}

/**
 * 增强选段：先按旧公式生成候选，再叠加声学风险与多人声风险打分，选主参考 + 最多 2 段辅助参考。
 * 兼容旧 pickReferenceWindows 的返回字段（s/e/dur/text/rate/score），额外给 role / risks / flags / quality。
 *
 * @param {object[]} sentences ASR 句：{ s, e, t, spk?, speaker? , embedding?, acoustic?: { risks, proxy } }
 * @param {object} opts { max=3, minSpacingSec=12, maxGapSec=0.7, minDurationSec=5, maxDurationSec=9.5, minChars=8 }
 */
export function selectReferenceWindows(sentences, opts = {}) {
  const max = Math.max(1, Number(opts.max) || 3);
  const spacing = Number(opts.minSpacingSec) > 0 ? Number(opts.minSpacingSec) : 12;
  const list = (Array.isArray(sentences) ? sentences : []).filter((s) => s && Number(s.e) > Number(s.s) && String(s.t || '').trim());
  const base = buildReferenceCandidates(list, opts);
  const cands = base.map((c) => {
    const slice = list.slice(c.i, c.j + 1);
    const risks = assessWindowRisks(slice, opts);
    const penalty = riskPenalty(risks);
    const rejected = hardRejectedByRisks(risks);
    // 无任何声学信息时退化为旧分数排序（0.65*base+0.35 单调于 base），保证旧调用行为稳定
    const score = clamp(0.65 * c.score + 0.35 * (1 - penalty), 0, 1);
    const flags = [];
    if (rejected) flags.push('high-risk');
    for (const k of Object.keys(RISK_WEIGHTS)) {
      const r = risks[k];
      if (r.reliable !== false && (r.level === 'medium' || r.level === 'high')) flags.push(k + ':' + r.level);
    }
    return { ...c, slice, risks, penalty, rejected, finalScore: score, flags };
  });
  cands.sort((a, b) => b.finalScore - a.finalScore || b.score - a.score || b.rate - a.rate);

  let pool = cands.filter((c) => !c.rejected);
  let fallback = false;
  if (!pool.length && cands.length) { pool = cands.slice(); fallback = true; }
  const picked = [];
  if (pool.length) {
    const primary = pool[0];
    picked.push({ c: primary, role: 'ref' });
    const rest = pool.slice(1);
    // 辅助参考：同样的分数下优先和主参考同一说话人（标签/嵌入/代理一致度越高越好）
    const enriched = rest.map((c) => {
      const consistency = speakerConsistency(primary.slice, c.slice);
      const adjusted = c.finalScore + (consistency != null ? 0.12 * consistency : 0);
      return { c, consistency, adjusted };
    }).sort((a, b) => b.adjusted - a.adjusted || b.c.finalScore - a.c.finalScore);
    for (const item of enriched) {
      if (picked.length >= max) break;
      if (picked.some((p) => Math.abs(p.c.s - item.c.s) < spacing)) continue;
      picked.push({ c: item.c, role: picked.length === 1 ? 'aux1' : 'aux2', consistency: item.consistency });
    }
  }
  const build = (entry, idx) => {
    const c = entry.c;
    const flags = [...c.flags];
    if (fallback) flags.push('all-rejected-fallback');
    return {
      s: c.s, e: c.e, dur: c.dur, text: c.text, rate: c.rate,
      score: round(c.finalScore, 4), baseScore: round(c.score, 4),
      role: entry.role, fallback,
      risks: c.risks, riskSummary: summarizeRisks(c.risks),
      flags, sentenceRange: [c.i, c.j],
      quality: { score: round(c.finalScore, 4), baseScore: round(c.score, 4), penalty: round(c.penalty, 4), rejected: c.rejected, worstRisk: worstRiskLevel(c.risks), consistency: entry.consistency ?? null }
    };
  };
  const out = picked.map(build);
  if (!out.length && list.length) {
    // 旧实现的兜底：没有任何达标窗口也给一段（首句起 8 秒），风险照常评估
    const s = Number(list[0].s);
    const e = Math.min(s + 8, Number(list[list.length - 1].e));
    const slice = list;
    const risks = assessWindowRisks(slice, opts);
    out.push({
      s, e, dur: e - s, text: list.map((x) => x.t).join(''), rate: 0, score: 0, baseScore: 0,
      role: 'ref', fallback: true, risks, riskSummary: summarizeRisks(risks),
      flags: ['fallback-window'], sentenceRange: [0, list.length - 1],
      quality: { score: 0, baseScore: 0, penalty: riskPenalty(risks), rejected: false, worstRisk: worstRiskLevel(risks), consistency: null }
    });
  }
  return out;
}

/**
 * 生成写进 ref.json 的质量元数据（可 JSON 序列化，schema 固定便于排查）。
 * @param {object} input { name, windows, refQuality, verify, source, createdAt }
 *   windows: [{ role, s, e, dur, score, baseScore, rate, risks, flags }]
 *   refQuality: voice-quality.gradeReference 的结果（可空）
 */
export function buildQualityMeta(input = {}) {
  const windows = Array.isArray(input.windows) ? input.windows : [];
  const samples = windows.map((w, idx) => {
    const risks = w.risks || {};
    return {
      role: w.role || (idx === 0 ? 'ref' : 'aux' + idx),
      startSec: w.s != null && Number.isFinite(Number(w.s)) ? round(Number(w.s), 2) : null,
      endSec: w.e != null && Number.isFinite(Number(w.e)) ? round(Number(w.e), 2) : null,
      durationSec: w.dur != null && Number.isFinite(Number(w.dur)) ? round(Number(w.dur), 2) : null,
      rate: w.rate != null && Number.isFinite(Number(w.rate)) ? round(Number(w.rate), 2) : null,
      score: w.score != null && Number.isFinite(Number(w.score)) ? round(Number(w.score), 4) : null,
      baseScore: w.baseScore != null && Number.isFinite(Number(w.baseScore)) ? round(Number(w.baseScore), 4) : null,
      speaker: w.speaker ?? null,
      flags: Array.isArray(w.flags) ? w.flags.slice(0, 8) : [],
      risks: summarizeRisks(risks),
      riskReasons: Object.fromEntries(Object.keys(RISK_WEIGHTS).map((k) => [k, Array.isArray(risks?.[k]?.reasons) ? risks[k].reasons.slice(0, 3) : []]))
    };
  });
  const anyRisks = {};
  for (const k of Object.keys(RISK_WEIGHTS)) {
    // 以主参考为主，主参考 unknown 时看辅助参考
    let chosen = windows[0]?.risks?.[k] || null;
    if (!chosen || chosen.level === 'unknown' || chosen.reliable === false) {
      const alt = windows.find((w) => w.risks?.[k] && w.risks[k].level !== 'unknown' && w.risks[k].reliable !== false);
      if (alt) chosen = alt.risks[k];
    }
    anyRisks[k] = chosen ? { level: chosen.level, reliable: chosen.reliable !== false, risk: chosen.reliable === false ? null : chosen.risk } : { level: 'unknown', reliable: false, risk: null };
  }
  const worst = Object.values(anyRisks).reduce((acc, r) => LEVEL_ORDER[r.level] > LEVEL_ORDER[acc] ? r.level : acc, 'unknown');
  const relWorst = Object.values(anyRisks).some((r) => r.reliable && r.level !== 'unknown') ? worst : 'unknown';
  const refQ = input.refQuality || null;
  const flags = [...new Set(samples.flatMap((s) => s.flags))];
  const notes = [];
  if (!windows.length) notes.push('没有选段信息');
  if (relWorst === 'unknown') notes.push('声学风险指标不足，未做可靠判定（不硬判）');
  if (flags.includes('all-rejected-fallback')) notes.push('所有候选都有高置信高风险，按分数兜底选择');
  return {
    schema: 'voice-sample-quality/v1',
    generatedAt: Number(input.createdAt) || Date.now(),
    name: input.name ? String(input.name) : null,
    source: input.source || null,
    summary: {
      verdict: relWorst === 'high' ? '高风险' : relWorst === 'medium' ? '有风险提示' : relWorst === 'low' ? '良好' : '未知',
      worstRisk: relWorst,
      refQualityScore: refQ && refQ.score != null && Number.isFinite(Number(refQ.score)) ? Number(refQ.score) : null,
      refVerdict: refQ?.verdict || null,
      metrics: refQ?.metrics ? { duration: refQ.metrics.duration ?? null, speechSeconds: refQ.metrics.speechSeconds ?? null, speechRatio: refQ.metrics.speechRatio ?? null, peakDb: refQ.metrics.peakDb ?? null, breathRatio: refQ.metrics.breathRatio ?? null } : null,
      verifyTries: Array.isArray(input.verify?.attempts) ? input.verify.attempts.length : null,
      flags
    },
    risks: anyRisks,
    samples,
    notes
  };
}
