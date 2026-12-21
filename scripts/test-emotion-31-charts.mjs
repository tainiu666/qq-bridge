import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { trendChart, behaviorCard, radar, trend, emotionResultText, dateText } from '../src/console-ui/emotion-charts.js';

const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);
const read = file => readFileSync(new URL('../src/console-ui/' + file, import.meta.url), 'utf8');
const css = read('styles/emotion-analytics.css');
const source = read('emotion-charts.js');
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const RANGES = { '1h': HOUR, '24h': 24 * HOUR, '7d': 7 * DAY, '30d': 30 * DAY };
const METRICS = {
  valence: { min: -1, max: 1, label: '心情' },
  affinity: { min: -100, max: 100, label: '好感' },
  trust: { min: 0, max: 100, label: '信任' },
  intimacy: { min: 0, max: 100, label: '亲密' },
  grudge: { min: 0, max: 50, label: '记仇' },
};
const classes = html => [...html.matchAll(/class="([^"]+)"/g)].flatMap(m => m[1].split(/\s+/)).filter(Boolean);
const count = (html, needle) => html.split(needle).length - 1;

test('保留原导出与静态契约', () => {
  assert.equal(typeof radar, 'function');
  assert.equal(typeof trend, 'function');
  assert.equal(typeof emotionResultText, 'function');
  assert.equal(typeof dateText, 'function');
  assert.equal(typeof trendChart, 'function');
  assert.equal(typeof behaviorCard, 'function');
  assert.match(source, /成员关系雷达图/);
  assert.match(source, /近 24 小时心情趋势/);
  assert.match(source, /24 \* 60 \* 60 \* 1000/);
  const now = Date.now();
  const legacy = trend([{ at: now - HOUR, valence: 0.4 }, { at: now - 2 * HOUR, valence: -0.2 }]);
  assert.match(legacy, /^<svg class="ev3-trend"/);
  assert.match(legacy, /近 24 小时心情趋势/);
  assert.match(legacy, /<title>/);
  assert.match(radar({ valence: 1 }, [['valence', '心情']]), /^<svg class="ev3-radar"/);
  assert.match(dateText(now), /\d/);
  assert.match(emotionResultText({ events: [{ label: '开心', weight: 1, fatigue: 0.5 }], before: { label: '平静', valence: 0 }, after: { label: '开心', valence: 0.6 }, affinityChange: 3, grudgeChange: -1 }), /好感 \+3/);
});

test('trendChart 空数据与非法输入回退', () => {
  const empty = trendChart([], '1h', 'valence', NOW);
  assert.match(empty, /^<div class="ec-analytics ec-trend"/);
  assert.match(empty, /<svg class="ec-trend-svg"/);
  assert.match(empty, /data-state="empty"/);
  assert.match(empty, /data-range="1h"/);
  assert.match(empty, /暂无心情记录/);
  assert.equal(count(empty, 'ec-trend-dot'), 0);
  assert.equal(count(empty, 'ec-trend-line'), 0);
  const bad = trendChart([{ at: NOW, valence: 0.2 }, { at: NOW, value: 0.9 }, { at: NOW, valence: 'abc' }, null], 'bogus', 'bogus', new Date(NOW));
  assert.match(bad, /data-state="single"/);
  assert.match(bad, /data-range="24h"/);
  assert.match(bad, /data-metric="valence"/);
  assert.equal(count(bad, 'ec-trend-dot'), 1);
});

test('trendChart 单点：圆点 + tooltip + 引导线，无双点折线', () => {
  const html = trendChart([{ at: NOW - MIN, valence: 0.5 }], '1h', 'valence', NOW);
  assert.match(html, /data-state="single"/);
  assert.equal(count(html, 'ec-trend-dot'), 1);
  assert.equal(count(html, 'ec-trend-line'), 0);
  assert.match(html, /ec-trend-single-guide/);
  assert.match(html, /<title>/);
  assert.match(html, /data-tip="/);
  assert.match(html, /心情 0\.5/);
  assert.match(html, /1 条/);
});

test('trendChart 各区间与指标：轴、网格、折线、tooltip 与窗口过滤', () => {
  for (const [range, span] of Object.entries(RANGES)) {
    for (const [metric, def] of Object.entries(METRICS)) {
      const mid = (def.min + def.max) / 2;
      const pts = [
        { at: NOW - span - MIN, [metric]: def.max, events: [{ id: '旧', w: 1 }] },
        { at: NOW - span / 2, [metric]: mid },
        { at: NOW - span / 4, [metric]: def.max },
        { at: NOW - MIN, [metric]: def.min },
        { at: NOW + 10 * MIN, [metric]: def.max },
      ];
      const html = trendChart(pts, range, metric, NOW);
      assert.match(html, new RegExp('data-range="' + range + '"'));
      assert.match(html, new RegExp('data-metric="' + metric + '"'));
      assert.match(html, /data-state="ready"/);
      assert.equal(count(html, 'ec-trend-dot'), 3, `${range}/${metric} 仅保留窗口内 3 点`);
      assert.match(html, /<polyline class="ec-trend-line"/);
      assert.match(html, /<path class="ec-trend-area"/);
      assert.match(html, /ec-trend-axis/);
      assert.match(html, /ec-trend-grid/);
      assert.ok(count(html, 'ec-trend-x-label') >= 5, 'x 轴刻度');
      assert.ok(count(html, 'ec-trend-y-label') >= 3, 'y 轴刻度');
      assert.match(html, new RegExp('aria-label="近 [^"]*' + def.label + '趋势图"'));
      assert.match(html, /3 条/);
      assert.match(html, new RegExp(def.label));
      assert.doesNotMatch(html, /旧/);
      assert.match(html, /data-tip="/);
      assert.match(html, /<title>/);
    }
  }
});

test('trendChart 越界值被夹紧，XSS 内容被转义', () => {
  const html = trendChart([
    { at: NOW - 2 * MIN, valence: 99, events: [{ id: '<img src=x onerror=alert(1)>', w: '<script>alert(2)</script>' }] },
    { at: NOW - MIN, valence: -99 },
  ], '1h', 'valence', NOW);
  assert.ok(!html.includes('<img'));
  assert.ok(!html.includes('<script>'));
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /&lt;script&gt;alert\(2\)&lt;\/script&gt;/);
  for (const m of html.matchAll(/<circle class="ec-trend-dot"[^>]*cy="([0-9.]+)"/g)) {
    const cy = Number(m[1]);
    assert.ok(cy >= 15 && cy <= 210, '夹紧后坐标在绘图区内: ' + cy);
  }
  assert.match(html, /data-tip="[^"]*&lt;img/);
});

test('behaviorCard 中文预览、数值夹紧、事件与依据转义', () => {
  const plan = {
    mood: 'happy',
    secondary: 'shy',
    intensity: 1.5,
    attitude: 'gentle',
    replyStyle: 'warm',
    voiceProfile: 'soft',
    stickerMood: 'cute',
    initiative: 0.42,
    reasons: ['检测到正向事件', '<b>权重</b> 升高'],
    events: [{ id: 'praised', w: 0.8 }, { id: 'teased', w: 1 }, 'legacy-event'],
  };
  const html = behaviorCard(plan);
  assert.match(html, /^<section class="ec-analytics ec-behavior-card"/);
  assert.match(html, /行为预览/);
  assert.match(html, />开心</);
  assert.match(html, /＋ 害羞/);
  assert.match(html, />温柔</);
  assert.match(html, />温暖</);
  assert.match(html, />软萌</);
  assert.match(html, />卖萌</);
  assert.match(html, /aria-valuenow="1"/);
  assert.match(html, /width:100%/);
  assert.match(html, /aria-valuenow="0.42"/);
  assert.match(html, /width:42%/);
  assert.match(html, /已应用事件/);
  assert.match(html, /praised/);
  assert.match(html, /×0\.8/);
  assert.match(html, /legacy-event/);
  assert.match(html, /&lt;b&gt;权重&lt;\/b&gt; 升高/);
  assert.ok(!html.includes('<b>'));
  const minimal = behaviorCard({});
  assert.match(minimal, /暂无判定依据/);
  assert.doesNotMatch(minimal, /已应用事件/);
  assert.match(minimal, /aria-valuenow="0"/);
  assert.equal(behaviorCard().includes('<section'), true);
});

test('behaviorCard 恶意属性与文本全部转义', () => {
  const html = behaviorCard({
    mood: '<img src=x onerror=alert(1)>',
    secondary: '"><svg onload=alert(2)>',
    attitude: '" onmouseover="alert(3)',
    replyStyle: '<script>alert(4)</script>',
    voiceProfile: "'><iframe src=javascript:alert(5)>",
    stickerMood: '<style>body{display:none}</style>',
    reasons: ['<script>alert(6)</script>', '<a href="javascript:alert(7)">x</a>'],
    events: [{ id: '"><img src=x onerror=alert(8)>', w: '<svg onload=alert(9)>' }],
  });
  for (const bad of ['<img', '<svg', '<script', '<iframe', '<style', '<a href', 'onerror="alert', ' onmouseover="alert', ' onload="alert']) {
    assert.ok(!html.includes(bad), '不应出现未转义片段: ' + bad);
  }
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /&lt;script&gt;alert\(6\)&lt;\/script&gt;/);
  assert.match(html, /data-mood="&lt;img src=x onerror=alert\(1\)&gt;"/);
  assert.match(html, /data-attitude="&quot; onmouseover=&quot;alert\(3\)"/);
  const attrs = [...html.matchAll(/(?:data-[a-z-]+|aria-label|aria-valuenow|style)="([^"]*)"/g)];
  assert.ok(attrs.length > 0);
});

test('样式覆盖全部输出类名，含明暗主题与移动端', () => {
  const samples = [
    trendChart([], '1h', 'valence', NOW),
    trendChart([{ at: NOW - MIN, valence: 0.1 }], '1h', 'valence', NOW),
    trendChart([{ at: NOW - 2 * MIN, valence: 0.1, events: [{ id: 'a', w: 1 }] }, { at: NOW - MIN, valence: 0.2 }], '24h', 'valence', NOW),
    behaviorCard({ mood: 'happy', secondary: 'shy', reasons: ['r'], events: [{ id: 'a', w: 1 }], intensity: 0.5, initiative: 0.2 }),
  ];
  const used = new Set(samples.flatMap(classes));
  for (const cls of used) assert.ok(css.includes('.' + cls), 'CSS 缺少类: ' + cls);
  assert.match(css, /@media \(prefers-color-scheme: dark\)/);
  assert.match(css, /\[data-theme="dark"\]/);
  assert.match(css, /\[data-theme="light"\]/);
  assert.match(css, /@media \(max-width: 640px\)/);
  assert.match(css, /prefers-reduced-motion/);
  assert.match(css, /width: 100%/);
});