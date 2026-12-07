// 实测脚本：node scripts/test-ego-structured.mjs
import { readInlineJson, getDouyinStructured } from '../src/ego-structured.js';

const DOUYIN = 'https://www.douyin.com/video/7695290215321405035';
const BILI = 'https://www.bilibili.com/video/BV1GJ411x7h7';

const t0 = Date.now();
const out = {};

// 1) 通用内联读取（抖音）
try {
  const a = await readInlineJson(DOUYIN);
  out.inline_douyin = {
    ok: a.ok,
    elapsedMs: a.elapsedMs,
    timings: a.timings,
    gotoErr: a.gotoErr,
    inlineErr: a.inlineErr,
    title: a.title,
    sources: (a.sources || []).map((s) => s.name + ':' + s.kind + ':' + s.bytes + (s.parsed ? ':parsed' : ':raw')),
    notes: a.notes,
    scanNodes: a.scan && a.scan.nodes,
    interestingTop: Object.entries((a.scan && a.scan.interesting) || {}).slice(0, 8),
    candidates: (a.scan && a.scan.candidates || []).map((c) => c.path + ' score=' + c.score),
    domVideo: (a.dom && a.dom.videoSrc || []).length,
    error: a.error,
  };
} catch (e) { out.inline_douyin = { threw: String(e && e.message || e) }; }

// 2) 抖音结构化
try {
  const b = await getDouyinStructured(DOUYIN);
  out.douyin = {
    ok: b.ok,
    source: b.source,
    sourcesUsed: b.sourcesUsed,
    aweme_id: b.aweme_id,
    desc: b.desc,
    create_time_text: b.create_time_text,
    author: b.author,
    stats: b.stats,
    video: b.video ? {
      duration_ms: b.video.duration_ms,
      width: b.video.width,
      height: b.video.height,
      cover: (b.video.cover || '').slice(0, 110),
      play_addr: (b.video.play_addr || '').slice(0, 130),
      play_addr_count: (b.video.play_addr_list || []).length,
      bit_rates: (b.video.bit_rates || []).length,
      top_gear: (b.video.bit_rates || [])[0] ? { gear: b.video.bit_rates[0].gear, bit_rate: b.video.bit_rates[0].bit_rate, size: b.video.bit_rates[0].data_size } : null,
      data_size: b.video.data_size,
    } : null,
    music: b.music,
    tags: b.tags,
    detail: b.detail,
    elapsedMs: b.elapsedMs,
    timings: b.timings,
    inlineSources: b.inlineSources,
    error: b.error,
  };
} catch (e) { out.douyin = { threw: String(e && e.message || e) }; }

// 3) B站内联（验证通用性）
try {
  const c = await readInlineJson(BILI, { waitMs: 3000 });
  out.inline_bili = {
    ok: c.ok,
    elapsedMs: c.elapsedMs,
    sources: (c.sources || []).map((s) => s.name + ':' + s.kind + ':' + s.bytes + (s.parsed ? ':parsed' : ':raw')),
    scanNodes: c.scan && c.scan.nodes,
    interestingTop: Object.entries((c.scan && c.scan.interesting) || {}).slice(0, 10),
    candidates: (c.scan && c.scan.candidates || []).slice(0, 3).map((x) => x.path + ' score=' + x.score),
    error: c.error,
  };
} catch (e) { out.inline_bili = { threw: String(e && e.message || e) }; }

out.totalMs = Date.now() - t0;
out.failures = ['inline_douyin', 'douyin', 'inline_bili'].filter((name) => out[name]?.ok !== true);
console.log(JSON.stringify(out, null, 2));
process.exitCode = out.failures.length ? 1 : 0;
