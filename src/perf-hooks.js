// 轻量性能采样：事件循环延迟、CPU、内存。唯一定时器 unref，不延长进程寿命。
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';

const NULL_DELAY = { meanMs: null, p50Ms: null, p95Ms: null, p99Ms: null, maxMs: null };
const NULL_ELU = { idleMs: null, activeMs: null, utilization: null };
const NULL_CPU = { percent: null, userMs: null, systemMs: null, windowMs: null };
const NULL_MEM = { rssBytes: null, heapUsedBytes: null, heapTotalBytes: null, externalBytes: null, arrayBuffersBytes: null };

function round(value, digits = 2) {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}
function nsToMs(value) {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n / 1e6 : null;
}

export function createPerfHooks({
  intervalMs = 30_000,
  resolutionMs = 20,
  stallThresholdMs = 100,
  monitor = ms => monitorEventLoopDelay({ resolution: ms }),
  perf = performance,
  cpuUsage = () => process.cpuUsage(),
  resourceUsage = () => process.resourceUsage(),
  memoryUsage = () => process.memoryUsage(),
  now = () => Date.now(),
  setInterval: schedule = setInterval,
  clearInterval: cancel = clearInterval,
  log = () => {},
} = {}) {
  const every = Number.isFinite(intervalMs) && intervalMs >= 100 ? Math.floor(intervalMs) : 30_000;
  const resolution = Number.isFinite(resolutionMs) && resolutionMs >= 1 ? Math.floor(resolutionMs) : 20;
  let error = null;
  let histogram = null;
  try { histogram = monitor(resolution); } catch (e) { error = String(e?.message ?? e); }
  let timer = null;
  let histogramOn = false;
  let sampling = false;
  let lastSample = null;
  let delayedWindows = 0;
  const threshold = Number.isFinite(stallThresholdMs) && stallThresholdMs > resolution
    ? stallThresholdMs : Math.max(100, resolution * 2);
  let lastCpu = null;
  let lastCpuAt = null;
  let lastElu = null;
  const bootAt = now();

  const fail = e => { error = String(e?.message ?? e); };

  function readDelay() {
    if (!histogram) return { ...NULL_DELAY };
    try {
      const delay = {
        meanMs: round(nsToMs(histogram.mean)),
        p50Ms: round(nsToMs(histogram.percentile(50))),
        p95Ms: round(nsToMs(histogram.percentile(95))),
        p99Ms: round(nsToMs(histogram.percentile(99))),
        maxMs: round(nsToMs(histogram.max)),
      };
      if (typeof histogram.reset === 'function') histogram.reset();
      return delay;
    } catch (e) { fail(e); return { ...NULL_DELAY }; }
  }
  function readElu() {
    try {
      const cur = perf.eventLoopUtilization();
      const d = lastElu ? perf.eventLoopUtilization(cur, lastElu) : { idle: 0, active: 0, utilization: 0 };
      lastElu = cur;
      return { idleMs: round(d.idle), activeMs: round(d.active), utilization: round(d.utilization, 4) };
    } catch (e) { fail(e); return { ...NULL_ELU }; }
  }
  function readCpu(at) {
    try {
      const usage = cpuUsage() || {};
      const user = Number(usage.user) || 0;
      const system = Number(usage.system) || 0;
      let percent = null, userMs = null, systemMs = null, windowMs = null;
      if (lastCpu && lastCpuAt !== null) {
        windowMs = Math.max(0, at - lastCpuAt);
        const wallUs = windowMs * 1000;
        const du = Math.max(0, user - lastCpu.user);
        const ds = Math.max(0, system - lastCpu.system);
        userMs = round(du / 1000);
        systemMs = round(ds / 1000);
        percent = wallUs > 0 ? round(((du + ds) / wallUs) * 100) : null;
      }
      lastCpu = { user, system };
      lastCpuAt = at;
      return { percent, userMs, systemMs, windowMs };
    } catch (e) { fail(e); return { ...NULL_CPU }; }
  }
  function readMemory() {
    try {
      const m = memoryUsage() || {};
      const pick = v => (Number.isFinite(v) ? v : null);
      return {
        rssBytes: pick(m.rss), heapUsedBytes: pick(m.heapUsed), heapTotalBytes: pick(m.heapTotal),
        externalBytes: pick(m.external), arrayBuffersBytes: pick(m.arrayBuffers),
      };
    } catch (e) { fail(e); return { ...NULL_MEM }; }
  }

  function peakRss() {
    try {
      // Node reports the process high-water mark in KiB, not bytes.
      const kib = resourceUsage()?.maxRSS;
      return Number.isFinite(kib) && kib > 0 ? kib * 1024 : null;
    } catch { return null; }
  }

  function sample() {
    if (sampling && lastSample) return lastSample;
    sampling = true;
    try {
      const at = now();
      const eventLoopDelayMs = readDelay();
      // Count sampling windows, not individual stalls. OS scheduling can also delay the loop.
      if (eventLoopDelayMs.maxMs >= threshold) delayedWindows++;
      lastSample = {
        ts: at,
        uptimeMs: Math.max(0, Math.round(at - bootAt)),
        intervalMs: every,
        eventLoopDelayMs,
        loopStalls: { thresholdMs: threshold, delayedWindows },
        eventLoopUtilization: readElu(),
        cpu: readCpu(at),
        memory: { ...readMemory(), peakRssBytes: peakRss() },
        error: error ? String(error).slice(0, 200) : null,
      };
      error = null;
      return lastSample;
    } finally { sampling = false; }
  }

  function start() {
    if (timer !== null) return true;
    if (histogram && !histogramOn) {
      try { histogram.enable(); histogramOn = true; } catch (e) { fail(e); }
    }
    sample();
    try {
      timer = schedule(() => {
        try { sample(); } catch (e) { try { log('性能采样失败:', e?.message ?? e); } catch {} }
      }, every);
      if (typeof timer?.unref === 'function') timer.unref();
    } catch (e) { timer = null; fail(e); }
    return timer !== null;
  }

  function stop() {
    if (timer !== null) { try { cancel(timer); } catch {} timer = null; }
    if (histogram && histogramOn) { try { histogram.disable(); } catch {} histogramOn = false; }
  }

  return { start, stop, sample, snapshot: () => lastSample ?? sample() };
}
