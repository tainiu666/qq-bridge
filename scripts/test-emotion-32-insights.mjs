import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { decisionTrace, layers, deliveryComparison, healthCard } from '../src/console-ui/emotion-details.js';

const CSS_PATH = join(dirname(fileURLToPath(import.meta.url)), '../src/console-ui/styles/emotion-details.css');

const XSS = "\"><script>alert('x')</script>";
const IMG = '<img src=x onerror="alert(1)">';
const STYLE_EVIL = '0.5;background:url(javascript:alert(1))';

function countOf(text, needle) {
  let count = 0;
  let from = 0;
  while (true) {
    const idx = text.indexOf(needle, from);
    if (idx === -1) return count;
    count += 1;
    from = idx + needle.length;
  }
}

function fieldBlock(html, field) {
  const marker = 'data-field="' + field + '"';
  const at = html.indexOf(marker);
  assert.ok(at !== -1, 'missing field block: ' + field);
  const open = html.lastIndexOf('<', at);
  const close = html.indexOf('</div>', at);
  assert.ok(open !== -1 && close !== -1, 'malformed field block: ' + field);
  return html.slice(open, close + 6);
}

function rowBlock(html, field) {
  const marker = 'data-field="' + field + '"';
  const at = html.indexOf(marker);
  assert.ok(at !== -1, 'missing row: ' + field);
  const open = html.lastIndexOf('<tr', at);
  const close = html.indexOf('</tr>', at);
  assert.ok(open !== -1 && close !== -1, 'malformed row: ' + field);
  return html.slice(open, close + 5);
}

function layerBlock(html, name) {
  const marker = 'data-layer="' + name + '"';
  const at = html.indexOf(marker);
  assert.ok(at !== -1, 'missing layer: ' + name);
  const next = html.indexOf('data-layer="', at + marker.length);
  return html.slice(at, next === -1 ? html.length : next);
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function localTime(ms) {
  const d = new Date(ms);
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate())
    + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
}

function assertNoInjection(html) {
  for (const payload of [XSS, IMG]) {
    assert.ok(!html.includes(payload), 'raw payload leaked: ' + payload);
  }
  assert.ok(!html.includes('<script'), 'raw script tag leaked');
  assert.ok(!html.includes('<img'), 'raw img tag leaked');
}

function classesOf(html) {
  const set = new Set();
  let from = 0;
  while (true) {
    const start = html.indexOf('class="', from);
    if (start === -1) break;
    const end = html.indexOf('"', start + 7);
    if (end === -1) break;
    for (const token of html.slice(start + 7, end).split(' ')) {
      if (token) set.add(token);
    }
    from = end + 1;
  }
  return set;
}

function cssHasClass(css, cls) {
  let from = 0;
  while (true) {
    const idx = css.indexOf('.' + cls, from);
    if (idx === -1) return false;
    const next = css[idx + 1 + cls.length] || '';
    if (next === '' || !/[A-Za-z0-9_-]/.test(next)) return true;
    from = idx + 1;
  }
}

test('导出契约：四个导出均返回 HTML 字符串且空输入安全', () => {
  for (const fn of [decisionTrace, layers, deliveryComparison, healthCard]) {
    assert.equal(typeof fn, 'function');
  }
  const outputs = [
    decisionTrace(), decisionTrace(null), decisionTrace({}),
    layers(), layers(null, null, null), layers({}, {}, {}),
    deliveryComparison(), deliveryComparison({}), deliveryComparison({ plan: {}, actual: {} }),
    healthCard(), healthCard(null), healthCard({}),
  ];
  for (const html of outputs) {
    assert.equal(typeof html, 'string');
    assert.ok(html.startsWith('<section class="ed-card'), 'card root expected');
    assert.ok(html.endsWith('</section>'), 'card must be closed');
  }
});

test('decisionTrace：渲染回放字段、trace 判定参数、事件表与计划', () => {
  const html = decisionTrace({
    before: { label: '平静', valence: 0.1 },
    after: { label: '开心', valence: 0.6 },
    affinityChange: 3,
    grudgeChange: -1,
    diagnostics: { empathy: true },
    events: [{ label: '被夸奖', weight: 1.2 }],
    trace: {
      sourceWeight: 0.8,
      relDelta: 0.15,
      cap: 0.5,
      reason: '亲密关系加成',
      events: [{ label: '夸奖', w: 0.9, fatigue: 0.3, relFactor: 1.1 }],
      plan: {
        mood: 'happy', secondary: 'shy', attitude: 'warm', replyStyle: 'playful',
        voiceProfile: 'soft', stickerMood: 'happy', intensity: 0.7, initiative: 0.4,
        reasons: ['对方夸了我'],
      },
    },
  });
  assert.ok(html.includes('判定链'));
  assert.ok(html.includes('回放 + 计划'));
  assert.ok(fieldBlock(html, 'before').includes('平静 +0.1'));
  assert.ok(fieldBlock(html, 'after').includes('开心 +0.6'));
  assert.ok(fieldBlock(html, 'affinityChange').includes('+3'));
  assert.ok(fieldBlock(html, 'grudgeChange').includes('-1'));
  assert.ok(html.includes('被夸奖'));
  assert.ok(html.includes('共情'));
  assert.ok(fieldBlock(html, 'sourceWeight').includes('0.8'));
  assert.ok(fieldBlock(html, 'relDelta').includes('+0.15'));
  assert.ok(fieldBlock(html, 'cap').includes('0.5'));
  assert.ok(fieldBlock(html, 'reason').includes('亲密关系加成'));
  assert.equal(countOf(html, 'data-trace-event="'), 1);
  assert.equal(countOf(html, 'class="ed-trace-event"'), 1);
  assert.ok(html.includes('>夸奖<'));
  assert.ok(html.includes('>0.9<'));
  assert.ok(html.includes('>0.3<'));
  assert.ok(html.includes('>1.1<'));
  for (const label of ['开心', '害羞', '热情', '俏皮', '软萌', '对方夸了我']) {
    assert.ok(html.includes(label), 'plan label missing: ' + label);
  }
  assert.ok(html.includes('70%'));
  assert.ok(html.includes('40%'));
  assert.ok(!html.includes('data-trace-event="1"'));
});

test('decisionTrace：空 trace 输出占位与空态', () => {
  const html = decisionTrace({ trace: { events: [] } });
  assert.ok(html.includes('暂无判定事件。'));
  assert.ok(html.includes('暂无判定依据'));
  assert.equal(countOf(html, 'data-trace-event="'), 0);
});

test('decisionTrace：防注入，所有字段转义', () => {
  const html = decisionTrace({
    before: { label: XSS, valence: IMG },
    after: { label: IMG, valence: XSS },
    affinityChange: XSS,
    grudgeChange: IMG,
    diagnostics: { empathy: XSS },
    events: [{ label: XSS, weight: IMG, fatigue: XSS }],
    trace: {
      sourceWeight: IMG, relDelta: XSS, cap: IMG, reason: XSS,
      events: [{ label: IMG, w: XSS, fatigue: IMG, relFactor: XSS }],
      plan: {
        mood: XSS, secondary: IMG, attitude: XSS, replyStyle: IMG, voiceProfile: XSS,
        stickerMood: IMG, intensity: XSS, initiative: IMG, reasons: [XSS, IMG], compound: XSS,
      },
    },
  });
  assertNoInjection(html);
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(html.includes('&lt;img'));
});

test('layers：五层各 8 维 + 成长与关系时间线', () => {
  const globalVector = { moodValues: [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8] };
  const groupVector = { moodValues: { happy: 0.9, sad: 0.1, calm: 0.5 } };
  const t1 = Date.UTC(2025, 0, 2, 3, 4, 5);
  const t2 = Date.UTC(2025, 1, 3, 4, 5, 6);
  const html = layers(
    {
      personal: {
        mood: { label: '开心', moodValues: [0.5, 0.4, 0.3, 0.2, 0.1, 0.2, 0.3, 0.4] },
        reaction: { mood: { label: '被夸后', moodValues: { joy: 0.85, trust: 0.7, shy: 0.6 } } },
      },
      plan: { moodValues: [0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9], compound: ['开心', '害羞'] },
      growth: {
        stage: '熟悉',
        days: 42,
        timeline: [
          { at: t1, stage: '初识', reason: '第一次聊天' },
          { at: t2, stage: '熟悉', reason: '一起打游戏' },
        ],
        preferences: ['喜欢猫', '夜猫子'],
        reason: '连续互动 7 天',
      },
    },
    globalVector,
    groupVector,
  );
  assert.ok(html.includes('五层 8 维叠加'));
  for (const name of ['global', 'group', 'personal', 'immediate', 'final']) {
    const block = layerBlock(html, name);
    assert.equal(countOf(block, 'class="ed-dim"'), 8, name + ' must show 8 dims');
  }
  assert.equal(countOf(html, 'class="ed-dim"'), 40);
  assert.ok(html.indexOf('data-layer="global"') < html.indexOf('data-layer="group"'));
  assert.ok(html.indexOf('data-layer="group"') < html.indexOf('data-layer="personal"'));
  assert.ok(html.indexOf('data-layer="personal"') < html.indexOf('data-layer="immediate"'));
  assert.ok(html.indexOf('data-layer="immediate"') < html.indexOf('data-layer="final"'));
  const globalBlock = layerBlock(html, 'global');
  assert.ok(globalBlock.includes('data-dim="joy"'));
  assert.ok(globalBlock.includes('width:10%'));
  assert.ok(globalBlock.includes('width:80%'));
  assert.ok(globalBlock.includes('>0.1<'));
  const groupBlock = layerBlock(html, 'group');
  assert.ok(groupBlock.includes('data-dim="happy"'));
  assert.ok(groupBlock.includes('width:90%'));
  assert.ok(groupBlock.includes('width:10%'));
  assert.ok(groupBlock.includes('开心'));
  const personalBlock = layerBlock(html, 'personal');
  assert.ok(personalBlock.includes('ed-layer-tag'));
  assert.ok(personalBlock.includes('开心'));
  const immediateBlock = layerBlock(html, 'immediate');
  assert.ok(immediateBlock.includes('被夸后'));
  assert.ok(immediateBlock.includes('width:85%'));
  const finalBlock = layerBlock(html, 'final');
  assert.ok(finalBlock.includes('width:90%'));
  assert.ok(html.includes('初识'));
  assert.ok(html.includes('第一次聊天'));
  assert.ok(html.includes('一起打游戏'));
  assert.ok(html.includes(localTime(t1)));
  assert.ok(html.includes(localTime(t2)));
  assert.ok(fieldBlock(html, 'stage').includes('熟悉'));
  assert.ok(fieldBlock(html, 'days').includes('42 天'));
  assert.ok(fieldBlock(html, 'compound').includes('开心、害羞'));
  assert.ok(html.includes('喜欢猫'));
  assert.ok(html.includes('夜猫子'));
  assert.ok(html.includes('连续互动 7 天'));
  assert.equal(countOf(html, 'class="ed-timeline-item"'), 2);
});

test('layers：有符号向量按 -1..1 归一化，短数组补足 8 维', () => {
  const html = layers(null, { moodValues: [-1, 0, 1] }, { values: [65, 30] });
  const globalBlock = layerBlock(html, 'global');
  assert.equal(countOf(globalBlock, 'class="ed-dim"'), 8);
  assert.ok(globalBlock.includes('width:0%'));
  assert.ok(globalBlock.includes('width:50%'));
  assert.ok(globalBlock.includes('width:100%'));
  assert.equal(countOf(globalBlock, '>—<'), 5);
  const groupBlock = layerBlock(html, 'group');
  assert.ok(groupBlock.includes('width:65%'));
  assert.ok(groupBlock.includes('width:30%'));
  assert.equal(countOf(groupBlock, '>—<'), 6);
  assert.ok(html.includes('暂无关系时间线记录。'));
  assert.ok(html.includes('暂无偏好记录'));
});

test('layers：标签/偏好/时间线转义，8 维数值拒绝样式注入', () => {
  const html = layers(
    {
      personal: {
        mood: { label: XSS, moodValues: [STYLE_EVIL, 0.5, 0.25] },
        reaction: { mood: IMG },
      },
      plan: { moodValues: [XSS, IMG, STYLE_EVIL], compound: [XSS, IMG] },
      growth: {
        stage: XSS,
        days: IMG,
        timeline: [
          { at: XSS, stage: IMG, reason: XSS },
          { at: Date.UTC(2025, 2, 1), stage: XSS, reason: IMG },
        ],
        preferences: [XSS, IMG, { [XSS]: IMG }],
        reason: IMG,
      },
    },
    { moodValues: [STYLE_EVIL, 0.5, -0.5] },
    { moodValues: { [XSS]: 0.4, [IMG]: 0.6 } },
  );
  assertNoInjection(html);
  assert.ok(!html.includes('background:url('));
  assert.ok(!html.toLowerCase().includes('javascript:'));
  assert.ok(!html.includes('width:0.5;'));
  assert.ok(html.includes('&lt;script&gt;'));
  assert.equal(countOf(html, 'class="ed-dim"'), 40);
});

test('deliveryComparison：逐项比较计划与实际并汇总', () => {
  const html = deliveryComparison({
    plan: { channel: 'qq', profile: 'soft', stickerMood: 'happy', length: 12, reply: '今天也很开心' },
    actual: { channel: 'qq', profile: 'soft', stickerMood: 'sad', length: 14, confirmed: true, reply: '今天有点累' },
  });
  assert.equal(countOf(html, 'class="ed-compare-row"'), 5);
  assert.ok(rowBlock(html, 'channel').includes('data-state="match"'));
  assert.ok(rowBlock(html, 'profile').includes('data-state="match"'));
  assert.ok(rowBlock(html, 'stickerMood').includes('data-state="mismatch"'));
  assert.ok(rowBlock(html, 'length').includes('data-state="mismatch"'));
  assert.ok(rowBlock(html, 'confirmed').includes('data-state="match"'));
  assert.ok(rowBlock(html, 'confirmed').includes('已确认'));
  assert.ok(rowBlock(html, 'stickerMood').includes('不一致'));
  assert.ok(html.includes('一致 3 项'));
  assert.ok(html.includes('不一致 2 项'));
  assert.ok(html.includes('未知 0 项'));
  assert.ok(html.includes('3/5 一致'));
  assert.ok(html.includes('今天也很开心'));
  assert.ok(html.includes('今天有点累'));
  assert.equal(countOf(html, 'class="ed-reply-block"'), 2);
});

test('deliveryComparison：缺字段记为未知，confirmed=false 记为不一致', () => {
  const empty = deliveryComparison({});
  assert.equal(countOf(empty, 'class="ed-compare-row"'), 5);
  assert.equal(countOf(empty, 'data-state="unknown"><th'), 5);
  assert.ok(empty.includes('未知 5 项'));
  assert.ok(empty.includes('0/5 一致'));
  assert.ok(!empty.includes('class="ed-reply-block"'));

  const partial = deliveryComparison({ plan: { channel: 'qq' }, actual: { channel: 'qq', confirmed: false, length: 0 } });
  assert.ok(rowBlock(partial, 'channel').includes('data-state="match"'));
  assert.ok(rowBlock(partial, 'confirmed').includes('data-state="mismatch"'));
  assert.ok(rowBlock(partial, 'confirmed').includes('未确认'));
  assert.ok(rowBlock(partial, 'length').includes('data-state="unknown"'));
  assert.ok(partial.includes('一致 1 项'));
  assert.ok(partial.includes('不一致 1 项'));
  assert.ok(partial.includes('未知 3 项'));
});

test('deliveryComparison：字段与回复文本转义', () => {
  const html = deliveryComparison({
    plan: { channel: XSS, profile: IMG, stickerMood: XSS, length: IMG, reply: XSS, confirmed: IMG },
    actual: { channel: XSS, profile: IMG, stickerMood: IMG, length: XSS, confirmed: IMG, reply: IMG },
  });
  assertNoInjection(html);
  assert.equal(countOf(html, 'class="ed-compare-row"'), 5);
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(html.includes('&lt;img'));
});

test('healthCard：状态、容量、计数、保存时间与告警', () => {
  const saved = Date.UTC(2025, 5, 1, 2, 3, 4);
  const html = healthCard({
    writable: true, bytes: 1536, replayable: false, entries: 12, members: 3, memories: 45,
    lastSavedAt: saved, alerts: ['回放积压', '磁盘紧张'],
  });
  assert.ok(html.includes('data-tone="warn"'));
  assert.ok(html.includes('2 条告警'));
  assert.ok(fieldBlock(html, 'writable').includes('可写'));
  assert.ok(fieldBlock(html, 'replayable').includes('不可回放'));
  assert.ok(fieldBlock(html, 'bytes').includes('1.5 KB'));
  assert.ok(fieldBlock(html, 'entries').includes('12'));
  assert.ok(fieldBlock(html, 'members').includes('3'));
  assert.ok(fieldBlock(html, 'memories').includes('45'));
  assert.ok(fieldBlock(html, 'lastSavedAt').includes(localTime(saved)));
  assert.ok(html.includes('回放积压'));
  assert.ok(html.includes('磁盘紧张'));
  assert.equal(countOf(html, 'class="ed-list-item ed-alert"'), 2);

  const ok = healthCard({
    writable: false, bytes: 0, replayable: true, entries: 0, members: 0, memories: 0,
    lastSavedAt: 0, alerts: [],
  });
  assert.ok(ok.includes('data-tone="ok"'));
  assert.ok(ok.includes('>正常<'));
  assert.ok(fieldBlock(ok, 'writable').includes('只读'));
  assert.ok(fieldBlock(ok, 'replayable').includes('可回放'));
  assert.ok(fieldBlock(ok, 'bytes').includes('0 B'));
  assert.ok(fieldBlock(ok, 'lastSavedAt').includes('—'));
  assert.ok(ok.includes('暂无告警。'));

  const unknown = healthCard(null);
  assert.ok(unknown.includes('data-tone="unknown"'));
  assert.ok(unknown.includes('待确认'));
  assert.ok(fieldBlock(unknown, 'writable').includes('未知'));
  assert.ok(unknown.includes('暂无告警。'));
});

test('healthCard：告警与数值字段转义，非法告警类型安全降级', () => {
  const html = healthCard({
    writable: XSS, bytes: IMG, replayable: XSS, entries: IMG, members: XSS, memories: IMG,
    lastSavedAt: XSS, alerts: [XSS, IMG, null, ''],
  });
  assertNoInjection(html);
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(html.includes('2 条告警'));
  const single = healthCard({ alerts: XSS, entries: 1 });
  assertNoInjection(single);
  assert.ok(single.includes('1 条告警'));
  const invalid = healthCard({ alerts: { note: XSS } });
  assertNoInjection(invalid);
  assert.ok(!invalid.includes('条告警'));
});

test('emotion-details.css：移动端、暗色与关键组件类齐全', () => {
  const css = readFileSync(CSS_PATH, 'utf8');
  assert.ok(css.includes('.ed-card'));
  assert.ok(css.includes('@media (max-width: 640px)'));
  assert.ok(css.includes('@media (prefers-color-scheme: dark)'));
  assert.ok(css.includes('[data-theme="dark"] .ed-card'));
  assert.ok(css.includes('prefers-reduced-motion: reduce'));
  for (const cls of ['ed-trace', 'ed-layer-grid', 'ed-dim-fill', 'ed-timeline', 'ed-compare-table', 'ed-reply-pair', 'ed-health-grid', 'ed-alert']) {
    assert.ok(cssHasClass(css, cls), 'CSS missing class: ' + cls);
  }
});

test('渲染结果使用的所有 class 都在 emotion-details.css 中有定义', () => {
  const css = readFileSync(CSS_PATH, 'utf8');
  const t = Date.UTC(2025, 0, 2, 3, 4, 5);
  const samples = [
    decisionTrace({
      before: { label: '平静', valence: 0.1 },
      after: { label: '开心', valence: 0.6 },
      affinityChange: 3, grudgeChange: -1, diagnostics: { empathy: true }, events: [{ label: '被夸奖', weight: 1.2 }],
      trace: {
        sourceWeight: 0.8, relDelta: 0.15, cap: 0.5, reason: '亲密加成',
        events: [{ label: '夸奖', w: 0.9, fatigue: 0.3, relFactor: 1.1 }],
        plan: { mood: 'happy', attitude: 'warm', intensity: 0.7, initiative: 0.4, reasons: ['对方夸了我'], compound: ['开心', '害羞'] },
      },
    }),
    layers({
      personal: { mood: { label: '开心', moodValues: [0.5, 0.4] }, reaction: { mood: [0.2, 0.3] } },
      plan: { moodValues: [0.1, 0.2], compound: ['开心'] },
      growth: { stage: '熟悉', days: 42, timeline: [{ at: t, stage: '初识', reason: '第一次聊天' }], preferences: ['喜欢猫'], reason: '连续互动' },
    }, { moodValues: [0.1] }, { moodValues: [0.2] }),
    deliveryComparison({
      plan: { channel: 'qq', profile: 'soft', stickerMood: 'happy', length: 12, reply: '计划回复' },
      actual: { channel: 'qq', profile: 'soft', stickerMood: 'sad', length: 14, confirmed: true, reply: '实际回复' },
    }),
    healthCard({ writable: true, bytes: 1536, replayable: false, entries: 12, members: 3, memories: 45, lastSavedAt: t, alerts: ['回放积压'] }),
    healthCard({}),
  ];
  const missing = new Set();
  for (const html of samples) {
    for (const cls of classesOf(html)) {
      if (!cssHasClass(css, cls)) missing.add(cls);
    }
  }
  assert.equal(missing.size, 0, '未定义的 class: ' + Array.from(missing).join(', '));
});
