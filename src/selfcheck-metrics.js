// 自检聚合统计（独立模块，纯函数/内存态，无 IO、无外部依赖）。
//
// 设计约束：
//   · 只保留固定检测项标识、耗时数字、计数与固定建议文案；
//   · 不保存 detail / hint / 报错原文 / 路径 / 配置值等可能含敏感信息的内容；
//   · 检测项、单次检查项、慢项、异常项全部有上限，未知 id 会被清洗并截断；
//   · 单次运行使用独立 run 句柄，聚合状态只在同步 record/finish 中更新，可安全交错。

const MAX_ID_LENGTH = 48;
const MAX_DURATION_MS = 24 * 60 * 60 * 1000;

const CATEGORY_RULES = [
  {
    category: '媒体服务',
    match: /^(comfyui|gsv|svc|tts|voice($|-)|media)/,
    suggestion: '检查对应媒体服务进程、端口与最近日志；按需唤醒模式下端口未开属于正常态'
  },
  {
    category: '外部依赖',
    match: /^(ffmpeg|ytdlp|yt-dlp|demucs|python|node|dependency)/,
    suggestion: '检查依赖可执行文件或模块路径、版本与配置中的路径'
  },
  {
    category: '配置数据',
    match: /^(voices|profile|config)/,
    suggestion: '检查音色/配置数据与当前激活项，必要时重新选择'
  },
  {
    category: '存储',
    match: /^(disk|storage)/,
    suggestion: '检查磁盘剩余空间与存储路径，清理后再试'
  },
  {
    category: '运行时',
    match: /^(snowluma|dsh|gateway|bridge)/,
    suggestion: '检查网关连接、运行时事件流与进程状态'
  },
  {
    category: '通用',
    match: /.*/,
    suggestion: '查看该检测项的 detail 与 hint 定位根因'
  }
];

function positiveLimit(value, fallback, max) {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) return fallback;
  return Math.min(n, max);
}

/** 检测项 id 只保留安全字符并限长，避免把路径/空白/符号带进统计。 */
export function sanitizeCheckId(id) {
  const raw = typeof id === 'string' ? id.trim().toLowerCase() : '';
  const cleaned = raw
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+/, '')
    .replace(/-+$/, '')
    .slice(0, MAX_ID_LENGTH)
    .replace(/-+$/, '');
  return cleaned || 'unknown';
}

/** 耗时有界：非数字/负数/Infinity 归零，超大值封顶。 */
export function sanitizeDuration(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(Math.min(n, MAX_DURATION_MS));
}

/** 按检测项 id 给出固定分类与处理建议（文案固定，不拼接外部输入）。 */
export function classifyCheck(id) {
  const safeId = sanitizeCheckId(id);
  const rule = CATEGORY_RULES.find((r) => r.match.test(safeId)) || CATEGORY_RULES[CATEGORY_RULES.length - 1];
  return { category: rule.category, suggestion: rule.suggestion };
}

function emptyItem(id) {
  const meta = classifyCheck(id);
  return {
    id,
    runs: 0,
    ok: 0,
    fail: 0,
    totalMs: 0,
    maxMs: 0,
    lastMs: 0,
    lastOk: true,
    consecutiveFailures: 0,
    category: meta.category,
    suggestion: meta.suggestion
  };
}

function clampCounter(n) {
  return Number.isFinite(n) && n > 0 ? Math.min(Math.round(n), Number.MAX_SAFE_INTEGER) : 0;
}

/**
 * 创建一份有界内存统计。
 * @param {object} [options]
 * @param {() => number} [options.now] 合成时钟（测试可注入），默认 Date.now。
 * @param {number} [options.maxItems] 最多保留多少个不同检测项，默认 32。
 * @param {number} [options.maxChecksPerRun] 单次运行最多记录多少项，默认同 maxItems。
 * @param {number} [options.maxSlow] 慢项排序最多返回多少项，默认 5。
 * @param {number} [options.maxAnomalies] 异常项最多返回多少项，默认 8。
 * @param {number} [options.anomalyThreshold] 连续失败达到多少次计入异常，默认 1。
 */
export function createSelfcheckMetrics(options = {}) {
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const maxItems = positiveLimit(options.maxItems, 32, 128);
  const maxChecksPerRun = positiveLimit(options.maxChecksPerRun, maxItems, 128);
  const maxSlow = positiveLimit(options.maxSlow, 5, 32);
  const maxAnomalies = positiveLimit(options.maxAnomalies, 8, 64);
  const anomalyThreshold = positiveLimit(options.anomalyThreshold, 1, 100);

  const items = new Map();
  let runs = 0;
  let totalRunMs = 0;
  let maxRunMs = 0;
  let totalChecks = 0;

  function updateItem(id, ms, ok) {
    let entry = items.get(id);
    if (entry) {
      items.delete(id); // 重新插入实现 LRU，超上限时淘汰最久未出现的项
    } else {
      entry = emptyItem(id);
    }
    entry.runs += 1;
    if (ok) {
      entry.ok += 1;
      entry.consecutiveFailures = 0;
    } else {
      entry.fail += 1;
      entry.consecutiveFailures = Math.min(entry.consecutiveFailures + 1, Number.MAX_SAFE_INTEGER);
    }
    entry.totalMs = clampCounter(entry.totalMs + ms);
    entry.maxMs = Math.max(entry.maxMs, ms);
    entry.lastMs = ms;
    entry.lastOk = ok;
    items.set(id, entry);
    while (items.size > maxItems) {
      const oldest = items.keys().next().value;
      items.delete(oldest);
    }
  }

  function buildAggregate() {
    const list = [...items.values()].map((it) => ({
      ...it,
      avgMs: it.runs > 0 ? Math.round(it.totalMs / it.runs) : 0
    }));
    return {
      runs,
      totalMs: totalRunMs,
      maxRunMs,
      avgRunMs: runs > 0 ? Math.round(totalRunMs / runs) : 0,
      checks: totalChecks,
      items: list
    };
  }

  /** 直接记录一次检测项结果（等价于单次运行只含这一项）。 */
  function record(id, ms, ok) {
    const safeId = sanitizeCheckId(id);
    const duration = sanitizeDuration(ms);
    updateItem(safeId, duration, Boolean(ok));
    return true;
  }

  function startRun() {
    const startedAt = now();
    const records = new Map();
    let finished = false;
    let report = null;

    function runRecord(id, ms, ok) {
      if (finished) return false;
      const safeId = sanitizeCheckId(id);
      if (!records.has(safeId) && records.size >= maxChecksPerRun) return false;
      const duration = sanitizeDuration(ms);
      const okBool = Boolean(ok);
      records.set(safeId, { id: safeId, ms: duration, ok: okBool });
      updateItem(safeId, duration, okBool);
      return true;
    }

    function finish() {
      if (finished) return report;
      finished = true;
      const totalMs = sanitizeDuration(now() - startedAt);
      runs += 1;
      totalRunMs = clampCounter(totalRunMs + totalMs);
      maxRunMs = Math.max(maxRunMs, totalMs);
      totalChecks = clampCounter(totalChecks + records.size);

      const checks = [...records.values()].map((rec) => {
        const item = items.get(rec.id);
        const meta = classifyCheck(rec.id);
        return {
          id: rec.id,
          ms: rec.ms,
          ok: rec.ok,
          consecutiveFailures: item ? item.consecutiveFailures : 0,
          category: meta.category,
          suggestion: meta.suggestion
        };
      });

      const slow = [...checks]
        .sort((a, b) => (b.ms - a.ms) || a.id.localeCompare(b.id))
        .slice(0, maxSlow)
        .map(({ id, ms, ok }) => ({ id, ms, ok }));

      const anomalies = [...items.values()]
        .filter((it) => it.consecutiveFailures >= anomalyThreshold && it.consecutiveFailures > 0)
        .sort((a, b) => (b.consecutiveFailures - a.consecutiveFailures) || a.id.localeCompare(b.id))
        .slice(0, maxAnomalies)
        .map(({ id, consecutiveFailures, category, suggestion }) => ({
          id, consecutiveFailures, category, suggestion
        }));

      report = {
        run: { totalMs, checkCount: checks.length },
        checks,
        slow,
        anomalies,
        aggregate: buildAggregate()
      };
      return report;
    }

    return { record: runRecord, finish };
  }

  return {
    now: () => now(),
    record,
    startRun,
    snapshot: buildAggregate
  };
}
