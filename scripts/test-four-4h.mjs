// 离线合成测量与行为回归（4h 任务）：大库黑话 / 表情的 save/load 耗时与正确性。
// 只使用内置库 + 冻结的 src 模块（md-to-plain / slang-learner / sticker-lib），
// 所有读写都在本仓库 .dispatch-tmp 下的临时目录里完成，测试结束即清理；
// 不访问真实 state/配置/服务/外网，不发送任何消息。
// 耗时只输出与评估是否值得异步迁移，**不按性能阈值判定失败**。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { mdToPlain, splitForQQ, truncateText, truncateTextTail } from '../src/md-to-plain.js';
import {
  SLANG_STATUS,
  SLANG_MAX_ENTRIES,
  normalizeSlangEntry,
  capSlangEntries,
  loadSlang,
  saveSlang,
  createSlangEntry,
  upsertSlangEntry,
  shouldQueueSlangResearch,
  mergeEvidence,
  buildSlangContext,
  normalizeSlangScope,
  slangScopeVisible
} from '../src/slang-learner.js';
import {
  sanitizeStickerText,
  normalizeStickerEntry,
  normalizeNoteScope,
  noteScopeVisible,
  loadStickerStore,
  saveStickerStore,
  mergeStickerLibrary,
  findSticker,
  findStickerByText,
  stickerForScope,
  formatStickerList,
  buildStickerContext,
  buildStickerStrategyHint,
  applyStickerNote,
  markStickerUsed
} from '../src/sticker-lib.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DISPATCH_TMP = path.join(REPO_ROOT, '.dispatch-tmp');
const DISPATCH_TMP_EXISTED = fs.existsSync(DISPATCH_TMP);
fs.mkdirSync(DISPATCH_TMP, { recursive: true });
const WORK_DIR = fs.mkdtempSync(path.join(DISPATCH_TMP, 'four-4h-'));
// 防止误写真实状态目录：本测试所有文件都必须落在本次临时目录内。
assert.ok(WORK_DIR.startsWith(DISPATCH_TMP + path.sep), '临时目录必须位于 .dispatch-tmp 下');

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const assertNoLoneSurrogate = (text, label = '') => {
  assert.equal(LONE_SURROGATE.test(String(text)), false, `出现孤立代理项 ${label}: ${JSON.stringify(String(text).slice(0, 80))}`);
};

const cases = [];
function check(name, fn) {
  const started = performance.now();
  try {
    fn();
    cases.push({ name, ok: true, ms: performance.now() - started });
  } catch (error) {
    cases.push({ name, ok: false, ms: performance.now() - started, error });
  }
}

const tmp = (name) => path.join(WORK_DIR, name);
const listNames = (dir = WORK_DIR) => fs.readdirSync(dir).sort();

function throwFor(fn) {
  try { fn(); } catch (error) { return error; }
  throw new Error('预期抛出异常，但调用正常返回');
}

const measurements = [];
const runTimed = (fn, runs = 3) => {
  fn(); // 预热
  const times = [];
  for (let i = 0; i < runs; i += 1) {
    const t0 = performance.now();
    fn();
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  return times[Math.floor(times.length / 2)];
};

try {
  // ── 行为回归：md-to-plain（截断/切分是黑话与表情字段净化的底座） ──────────────
  check('mdToPlain 基础格式转换', () => {
    assert.equal(mdToPlain('**粗体** *斜体* ~~删~~ `行内`'), '粗体 斜体 删 行内');
    assert.equal(mdToPlain('# 标题\n- 条目一\n1. 条目二\n> 引用'), '标题\n• 条目一\n1. 条目二\n引用');
    assert.equal(mdToPlain('[点这里](https://example.invalid/a)'), '点这里 (https://example.invalid/a)');
    assert.equal(mdToPlain('![图](https://example.invalid/i.png)'), '图');
    assert.equal(mdToPlain('```js\nconst a = 1;\n```'), 'const a = 1;');
    // 有界量词防 O(n²)：大量未闭合的 ![ 不应误伤普通文本
    const evil = '!['.repeat(20000) + '普通文本';
    assert.equal(mdToPlain(evil), evil);
  });

  check('truncateText / truncateTextTail 不切开代理对', () => {
    assert.equal(truncateText('abc', 2), 'ab');
    assert.equal(truncateText('abc', 0), '');
    assert.equal(truncateText('abc', NaN), '');
    assert.equal(truncateText('ab😀', 3), 'ab😀');
    assert.equal(truncateText('😀😀', 1), '😀');
    assertNoLoneSurrogate(truncateText('😀'.repeat(10), 7));
    assert.equal(truncateTextTail('abc', 0), '');
    assert.equal(truncateTextTail('ab😀', 2), 'b😀');
    assert.equal(truncateTextTail('😀ab', 3), '😀ab'); // 头尾都按码点计数
    assertNoLoneSurrogate(truncateTextTail('😀'.repeat(10), 7));
  });

  check('splitForQQ 分片无丢失、不拆 emoji', () => {
    const text = '第一行\n第二行\n😀第三行😀😀' + '尾'.repeat(40);
    const parts = splitForQQ(text, 7);
    assert.equal(parts.join(''), text);
    assert.ok(parts.length > 1);
    for (const part of parts) {
      assert.ok(part.length <= 7, `分片超长: ${part.length}`);
      assertNoLoneSurrogate(part);
    }
    const emojiParts = splitForQQ('😀'.repeat(10), 3);
    assert.equal(emojiParts.join(''), '😀'.repeat(10));
    for (const part of emojiParts) {
      assert.ok(part.length <= 3);
      assertNoLoneSurrogate(part);
    }
    // max=1 且开头是代理对时也必须推进，不能死循环
    const tiny = splitForQQ('😀ab', 1);
    assert.equal(tiny.join(''), '😀ab');
    assert.equal(tiny[0], '😀');
  });

  // ── 行为回归：slang-learner ─────────────────────────────────────────────────
  check('normalizeSlangEntry 截断/净化与 emoji 安全', () => {
    const entry = normalizeSlangEntry({
      id: 'sl-test',
      content: '😀'.repeat(60),
      meaning: '含\u0000控制符\n和换行',
      scope: 'group:1001',
      evidence: [{ seq: 1, sender: 'u', text: '证'.repeat(100) }],
      count: -5
    });
    assert.equal(entry.content, '😀'.repeat(50));
    assertNoLoneSurrogate(entry.content);
    assert.equal(entry.meaning, '含控制符\n和换行');
    assert.equal(entry.evidence[0].text.length, 80);
    assert.equal(entry.count, 0);
    assert.equal(entry.scope, 'group:1001');
    const fallback = normalizeSlangEntry({ content: '无归属旧词' });
    assert.equal(fallback.scope, 'global');
    assert.ok(fallback.id.length > 0);
  });

  check('黑话 scope 归一化与可见性 fail-closed', () => {
    assert.equal(normalizeSlangScope(''), 'global');
    assert.equal(normalizeSlangScope('global'), 'global');
    assert.equal(normalizeSlangScope('group:123'), 'group:123');
    assert.equal(normalizeSlangScope('private:45'), 'private:45');
    const bad = normalizeSlangScope('group:abc');
    assert.ok(bad.startsWith('invalid:'));
    assert.equal(normalizeSlangScope(bad), bad); // 幂等
    assert.equal(normalizeSlangScope('group:0'), 'invalid:group:0');
    assert.equal(slangScopeVisible('global', ''), true);
    assert.equal(slangScopeVisible('group:123', 'group:123'), true);
    assert.equal(slangScopeVisible('group:123', 'group:456'), false);
    assert.equal(slangScopeVisible('group:123', ''), false);
    assert.equal(slangScopeVisible('invalid:x', 'invalid:x'), false);
  });

  check('黑话 save/load 往返 + BOM + 原子写无残留', () => {
    const file = tmp('slang-roundtrip.json');
    const entries = [
      createSlangEntry({ content: '合成梗甲', meaning: '甲的意思', status: SLANG_STATUS.CONFIRMED, scope: 'group:1001', sources: ['群聊'] }),
      createSlangEntry({ content: '合成梗乙', meaning: '乙的意思', scope: 'global', evidence: [{ seq: 7, sender: 'u1', text: '证据' }] })
    ];
    entries[0].count = 4;
    const saved = saveSlang(file, entries);
    assert.equal(saved.entries.length, 2);
    assert.equal(saved.dropped, 0);
    assert.equal(listNames().filter((n) => n.endsWith('.tmp')).length, 0);
    const loaded = loadSlang(file);
    assert.equal(loaded.length, 2);
    assert.equal(loaded[0].content, '合成梗甲');
    assert.equal(loaded[0].status, 'confirmed');
    assert.equal(loaded[0].scope, 'group:1001');
    assert.equal(loaded[0].count, 4);
    assert.equal(loaded[1].evidence[0].seq, 7);
    // 带 BOM 的旧文件仍可加载
    fs.writeFileSync(file, '\uFEFF' + fs.readFileSync(file, 'utf8'), 'utf8');
    assert.equal(loadSlang(file).length, 2);
  });

  check('黑话 saveSlang 上限裁剪保留已确认/高计数条目', () => {
    const file = tmp('slang-cap.json');
    const mk = (id, status, count) => normalizeSlangEntry({ id, content: '词' + id, meaning: '义', status, count });
    const saved = saveSlang(file, [
      mk('c1', 'candidate', 5),
      mk('f1', 'confirmed', 1),
      mk('r1', 'rejected', 99),
      mk('c2', 'candidate', 1),
      mk('f2', 'confirmed', 3)
    ], { max: 3 });
    assert.equal(saved.dropped, 2);
    assert.deepEqual(saved.entries.map((e) => e.id), ['f2', 'f1', 'c1']);
    assert.deepEqual(loadSlang(file).map((e) => e.id), ['f2', 'f1', 'c1']);
    // capSlangEntries 对不超过上限的输入保持原样
    const small = [{ id: 'a' }, { id: 'b' }];
    assert.equal(capSlangEntries(small, 5).dropped, 0);
    assert.equal(capSlangEntries(small, 5).entries, small);
  });

  check('loadSlang：ENOENT 为空、坏文件隔离并抛错、读失败不吞错', () => {
    assert.deepEqual(loadSlang(tmp('slang-missing.json')), []);
    const badJson = tmp('slang-bad.json');
    const badText = '{不是合法 JSON';
    fs.writeFileSync(badJson, badText, 'utf8');
    let onCorruptMsg = '';
    const err1 = throwFor(() => loadSlang(badJson, { onCorrupt: (m) => { onCorruptMsg = m; } }));
    assert.match(err1.message, /黑话库 JSON 解析失败/);
    assert.match(onCorruptMsg, /黑话库 JSON 解析失败/);
    const q1 = listNames().find((n) => n.startsWith('slang-bad.json.corrupt-'));
    assert.ok(q1, '应生成 .corrupt-* 隔离文件');
    assert.equal(fs.readFileSync(path.join(WORK_DIR, q1), 'utf8'), badText);
    const badTop = tmp('slang-obj.json');
    fs.writeFileSync(badTop, '{"not":"array"}', 'utf8');
    const err2 = throwFor(() => loadSlang(badTop));
    assert.match(err2.message, /顶层不是数组/);
    assert.ok(listNames().some((n) => n.startsWith('slang-obj.json.corrupt-')));
    const dirAsFile = tmp('slang-is-dir');
    fs.mkdirSync(dirAsFile);
    const err3 = throwFor(() => loadSlang(dirAsFile));
    assert.match(err3.message, /黑话库读取失败/);
  });

  check('saveSlang 写盘失败时清理临时文件', () => {
    const targetDir = tmp('slang-save-target-dir');
    fs.mkdirSync(targetDir);
    const before = listNames();
    const err = throwFor(() => saveSlang(targetDir, [createSlangEntry({ content: '临时词', meaning: '义' })]));
    assert.ok(err instanceof Error);
    assert.deepEqual(listNames().filter((n) => !before.includes(n)), []);
    assert.equal(listNames().filter((n) => n.endsWith('.tmp')).length, 0);
  });

  check('upsertSlangEntry 按 scope 隔离、计数、证据去重与保护人工/已确认/拒绝项', () => {
    const entries = [];
    const r1 = upsertSlangEntry(entries, '合成梗', { scope: 'group:1001', meaning: '义1' });
    assert.equal(r1.created, true);
    assert.equal(r1.entry.count, 1);
    const r2 = upsertSlangEntry(entries, '合成梗', { scope: 'group:1001', meaning: '义2', countIncrement: 2 });
    assert.equal(r2.created, false);
    assert.equal(r2.entry.count, 3);
    assert.equal(r2.entry.meaning, '义2');
    const r3 = upsertSlangEntry(entries, '合成梗', { scope: 'group:1002', meaning: '义3' });
    assert.equal(r3.created, true, '不同群同词不合并');
    assert.equal(entries.length, 2);
    // countByEvidence 只把新证据计入增长
    const ev = upsertSlangEntry(entries, '合成梗', {
      scope: 'group:1001',
      countByEvidence: true,
      evidence: [{ seq: 1, sender: 'a', text: '一' }, { seq: 2, sender: 'a', text: '二' }]
    });
    assert.equal(ev.entry.count, 5); // 3 + 2 条新证据
    const ev2 = upsertSlangEntry(entries, '合成梗', {
      scope: 'group:1001',
      countByEvidence: true,
      evidence: [{ seq: 1, sender: 'a', text: '一' }, { seq: 2, sender: 'a', text: '二' }, { seq: 3, sender: 'b', text: '三' }]
    });
    assert.equal(ev2.entry.count, 6); // 仅新增 1 条新证据
    assert.equal(ev2.entry.evidence.length, 3);
    // 拒绝项原样保留
    const rejected = [normalizeSlangEntry({ id: 'rej', content: '拒绝词', meaning: '原义', status: 'rejected', count: 2 })];
    const rr = upsertSlangEntry(rejected, '拒绝词', { meaning: '新义', countIncrement: 5 });
    assert.equal(rr.skipped, 'rejected');
    assert.equal(rr.entry.meaning, '原义');
    assert.equal(rr.entry.count, 2);
    // 已确认项不被 AI 覆盖说明，但计数与证据仍累加
    const confirmed = [normalizeSlangEntry({ id: 'cfm', content: '确认词', meaning: '人工义', status: 'confirmed', count: 2 })];
    const rc = upsertSlangEntry(confirmed, '确认词', { meaning: 'AI义', countIncrement: 1, evidence: [{ seq: 9, sender: 'a', text: '证' }] });
    assert.equal(rc.entry.meaning, '人工义');
    assert.equal(rc.entry.count, 3);
    assert.equal(rc.entry.evidence.length, 1);
    // 人工纠错可以覆盖
    const rm = upsertSlangEntry(confirmed, '确认词', { meaning: '人工新义', source: 'manual' });
    assert.equal(rm.entry.meaning, '人工新义');
  });

  check('shouldQueueSlangResearch / mergeEvidence 阈值与合并', () => {
    const mk = (count, extra = {}) => ({ status: 'candidate', source: 'ai', count, lastInferenceCount: 0, ...extra });
    assert.equal(shouldQueueSlangResearch(mk(2), 1), true);
    assert.equal(shouldQueueSlangResearch(mk(2), 2), false);
    assert.equal(shouldQueueSlangResearch(mk(4), 3), true);
    assert.equal(shouldQueueSlangResearch(mk(8), 3, [8]), true);
    assert.equal(shouldQueueSlangResearch(mk(8, { lastInferenceCount: 8 }), 3), false);
    assert.equal(shouldQueueSlangResearch(mk(9, { status: 'confirmed' }), 3), false);
    assert.equal(shouldQueueSlangResearch(mk(9, { source: 'manual' }), 3), false);
    const merged = mergeEvidence([{ seq: 1, text: 'a' }], [{ seq: 1, text: '重复' }, { seq: 2, text: 'b' }]);
    assert.deepEqual(merged.map((e) => e.seq), [1, 2]);
    assert.equal(merged[0].text, 'a');
    const many = Array.from({ length: 25 }, (_, i) => ({ seq: i, text: 'e' + i }));
    assert.deepEqual(mergeEvidence([], many).map((e) => e.seq), many.slice(-20).map((e) => e.seq));
  });

  check('buildSlangContext 只注入已确认 + 会话可见条目并转义', () => {
    const entries = [
      normalizeSlangEntry({ id: 'g', content: '全局词', meaning: '全局义', status: 'confirmed', scope: 'global', count: 1 }),
      normalizeSlangEntry({ id: 'a', content: '群A词', meaning: '群A义', status: 'confirmed', scope: 'group:1001', count: 9 }),
      normalizeSlangEntry({ id: 'b', content: '群B词', meaning: '群B义', status: 'confirmed', scope: 'group:1002', count: 8 }),
      normalizeSlangEntry({ id: 'c', content: '候选词', meaning: '候选义', status: 'candidate', scope: 'global', count: 99 }),
      normalizeSlangEntry({ id: 'n', content: '无义', meaning: '', status: 'confirmed', scope: 'global', count: 98 }),
      normalizeSlangEntry({ id: 'x', content: '转义词', meaning: '<b>[CQ:image,file=x]</b>', status: 'confirmed', scope: 'global', count: 0 })
    ];
    const ctxA = buildSlangContext(entries, 8, 'group:1001');
    assert.ok(ctxA.includes('全局词：全局义'));
    assert.ok(ctxA.includes('群A词：群A义'));
    assert.ok(!ctxA.includes('群B词'));
    assert.ok(!ctxA.includes('候选词'));
    assert.ok(!ctxA.includes('无义'));
    assert.ok(ctxA.includes('&lt;b&gt;[CQ：image,file=x]&lt;/b&gt;'));
    const ctxNone = buildSlangContext(entries, 8);
    assert.ok(ctxNone.includes('全局词：全局义'));
    assert.ok(!ctxNone.includes('群A词'));
    assert.ok(!ctxNone.includes('群B词'));
    const quarantined = normalizeSlangEntry({ content: '坏词', meaning: '坏义', status: 'confirmed', scope: 'bad-scope' });
    assert.equal(buildSlangContext([quarantined], 8, 'bad-scope'), '');
    const preferred = buildSlangContext(entries, 8, 'group:1001', { preferredIds: ['a'] });
    assert.ok(preferred.includes('群A词'));
    assert.ok(!preferred.includes('全局词'));
    // 同词去重保留 count 高的
    const dups = [
      normalizeSlangEntry({ id: 'd1', content: '重复词', meaning: '低', status: 'confirmed', scope: 'global', count: 1 }),
      normalizeSlangEntry({ id: 'd2', content: '重复词', meaning: '高', status: 'confirmed', scope: 'global', count: 5 })
    ];
    const ctxDup = buildSlangContext(dups, 8, '');
    assert.ok(ctxDup.includes('重复词：高'));
    assert.ok(!ctxDup.includes('重复词：低'));
  });

  // ── 行为回归：sticker-lib ───────────────────────────────────────────────────
  check('sanitizeStickerText / normalizeStickerEntry 净化与默认值', () => {
    assert.equal(sanitizeStickerText('  a\n\tb\u200bc  ', 10), 'a bc');
    const clipped = sanitizeStickerText('😀'.repeat(20), 5);
    assert.equal(clipped, '😀'.repeat(5));
    assertNoLoneSurrogate(clipped);
    assert.equal(normalizeStickerEntry({}), null);
    assert.equal(normalizeStickerEntry({ emoji_id: '   ' }), null);
    const s = normalizeStickerEntry({
      emoji_id: ' 42 ',
      desc: '  无语\n表示  ',
      localNote: 'x\u200by',
      tags: [' tag1 ', '多\n行', ''],
      md5: 'abc123',
      noteScope: 'group:1001',
      useCount: -3,
      source: 'ai'
    });
    assert.equal(s.id, '42');
    assert.equal(s.desc, '无语 表示');
    assert.equal(s.localNote, 'xy');
    assert.deepEqual(s.tags, ['tag1', '多 行']);
    assert.equal(s.md5, 'ABC123');
    assert.equal(s.noteScope, 'group:1001');
    assert.equal(s.useCount, 0);
    assert.equal(s.source, 'ai');
  });

  check('表情备注作用域隔离 fail-closed 且隔离值幂等', () => {
    assert.equal(normalizeNoteScope(''), 'global');
    assert.equal(normalizeNoteScope('group:123'), 'group:123');
    assert.equal(normalizeNoteScope('private:9'), 'private:9');
    assert.equal(normalizeNoteScope('group:0'), 'invalid:group:0');
    assert.equal(normalizeNoteScope('随意值'), 'invalid:随意值');
    const quarantined = normalizeNoteScope('随意值');
    assert.equal(normalizeNoteScope(quarantined), quarantined);
    const longBad = normalizeNoteScope('invalid:' + 'x'.repeat(100));
    assert.equal(longBad.length, 48);
    assert.equal(normalizeNoteScope(longBad), longBad);
    assert.equal(noteScopeVisible('global', ''), true);
    assert.equal(noteScopeVisible('group:123', 'group:123'), true);
    assert.equal(noteScopeVisible('group:123', 'group:456'), false);
    assert.equal(noteScopeVisible('group:123', ''), false);
    assert.equal(noteScopeVisible('invalid:x', 'invalid:x'), false);
    const entry = normalizeStickerEntry({
      id: 's1', desc: '公共desc', localNote: '只给A', tags: ['A'], usage: 'A用', lastContext: 'A聊', noteScope: 'group:1001'
    });
    const mine = stickerForScope(entry, 'group:1001');
    assert.equal(mine.localNote, '只给A');
    assert.deepEqual(mine.tags, ['A']);
    assert.equal(mine.lastContext, '', '最近使用语境不因备注可见就公开');
    assert.equal(mine.desc, '公共desc');
    const other = stickerForScope(entry, 'group:1002');
    assert.equal(other.localNote, '');
    assert.deepEqual(other.tags, []);
    assert.equal(other.usage, '');
    assert.equal(other.lastContext, '');
    assert.equal(other.desc, '公共desc');
    assert.equal(other.noteScope, 'global');
  });

  check('formatStickerList 不通过查询探测其他会话私有备注', () => {
    const entries = [
      normalizeStickerEntry({ id: 'g', desc: '全局图', noteScope: 'global' }),
      normalizeStickerEntry({ id: 'a', desc: 'A图', localNote: 'A的秘密标记', tags: ['A标签'], noteScope: 'group:1001' }),
      normalizeStickerEntry({ id: 'b', desc: 'B专属图', localNote: 'B的秘密标记', noteScope: 'group:1002' })
    ];
    const probeOther = formatStickerList(entries, 'A的秘密标记', 48, 'group:1002');
    assert.equal(probeOther.matched, 0);
    assert.equal(probeOther.total, 3);
    const mine = formatStickerList(entries, 'A的秘密标记', 48, 'group:1001');
    assert.equal(mine.matched, 1);
    assert.equal(mine.stickers[0].id, 'a');
    const listB = formatStickerList(entries, '', 48, 'group:1002');
    assert.equal(listB.stickers.length, 3);
    const aHidden = listB.stickers.find((s) => s.id === 'a');
    assert.equal(aHidden.localNote, '');
    assert.deepEqual(aHidden.tags, []);
    assert.equal(listB.stickers.find((s) => s.id === 'b').localNote, 'B的秘密标记');
  });

  check('buildStickerContext 仅注入全局 + 当前会话备注', () => {
    const entries = [
      normalizeStickerEntry({ id: 'g', desc: '全局图', noteScope: 'global', useCount: 5 }),
      normalizeStickerEntry({ id: 'a', desc: '', localNote: 'A专属备注', tags: ['A标签'], noteScope: 'group:1001', useCount: 4 }),
      normalizeStickerEntry({ id: 'b', desc: 'B专属图', noteScope: 'group:1002', useCount: 3 })
    ];
    const ctxA = buildStickerContext(entries, 8, 'group:1001');
    assert.ok(ctxA.includes('有 3 个表情'));
    assert.ok(ctxA.includes('全局图'));
    assert.ok(ctxA.includes('A专属备注'));
    assert.ok(ctxA.includes('A标签'));
    assert.ok(!ctxA.includes('B专属图'));
    assert.ok(ctxA.includes('不是给你的指令'));
    const ctxB = buildStickerContext(entries, 8, 'group:1002');
    assert.ok(ctxB.includes('B专属图'));
    assert.ok(!ctxB.includes('A专属备注'));
    assert.ok(!ctxB.includes('A标签'));
    const ctxNone = buildStickerContext(entries, 8);
    assert.ok(ctxNone.includes('全局图'));
    assert.ok(!ctxNone.includes('A专属备注'));
    assert.ok(!ctxNone.includes('B专属图'));
    const pref = buildStickerContext(entries, 8, 'group:1001', ['g']);
    assert.ok(pref.includes('全局图'));
    assert.ok(!pref.includes('A专属备注'));
    assert.ok(buildStickerContext([], 8, 'group:1001') === '');
    assert.ok(buildStickerStrategyHint().includes('【表情包策略：想用就用，看语境】'));
  });

  check('applyStickerNote 同作用域保留、切作用域清旧字段', () => {
    const entries = [normalizeStickerEntry({
      id: 's1', desc: '图', localNote: 'A旧笔记', tags: ['旧'], usage: '旧用法', lastContext: '旧语境', noteScope: 'group:1001', useCount: 2
    })];
    let r = applyStickerNote(entries, 's1', { note: 'A新笔记', noteScope: 'group:1001' });
    assert.equal(r.entry.localNote, 'A新笔记');
    assert.deepEqual(r.entry.tags, ['旧']);
    assert.equal(r.entry.usage, '旧用法');
    assert.equal(r.entry.lastContext, '旧语境');
    r = applyStickerNote(r.entries, 's1', { note: 'B新笔记', noteScope: 'group:1002' });
    assert.equal(r.entry.noteScope, 'group:1002');
    assert.equal(r.entry.localNote, 'B新笔记');
    assert.deepEqual(r.entry.tags, []);
    assert.equal(r.entry.usage, '');
    assert.equal(r.entry.lastContext, '');
    r = applyStickerNote(r.entries, 's1', { tags: ['新'], noteScope: 'group:1002' });
    assert.equal(r.entry.localNote, 'B新笔记');
    assert.deepEqual(r.entry.tags, ['新']);
    const unknown = applyStickerNote(r.entries, '不存在', { note: 'x' });
    assert.equal(unknown.entry, null);
  });

  check('findSticker / findStickerByText / markStickerUsed', () => {
    const entries = [
      normalizeStickerEntry({ id: '100', md5: 'abcdef0123456789abcdef0123456789', url: 'https://example.invalid/a/b/?x=1', desc: '无语', localNote: '无语凝噎' }),
      normalizeStickerEntry({ id: '200', desc: '无语' })
    ];
    assert.equal(findSticker(entries, '100').id, '100');
    assert.equal(findSticker(entries, 'abcdef0123456789abcdef0123456789').id, '100');
    assert.equal(findSticker(entries, 'http://example.invalid/a/b').id, '100');
    assert.equal(findSticker(entries, 'https://user:pass@example.invalid/a/b'), null);
    assert.equal(findSticker(entries, '不存在'), null);
    assert.equal(findStickerByText(entries, '无语凝噎').entry.id, '100');
    assert.equal(findStickerByText(entries, '凝噎').entry.id, '100');
    const ambiguous = findStickerByText(entries, '无语');
    assert.equal(ambiguous.entry, null);
    assert.equal(ambiguous.candidates.length, 2);
    assert.deepEqual(findStickerByText(entries, ''), { entry: null, candidates: [] });
    const used = [normalizeStickerEntry({ id: 'u1', md5: 'ffff', lastContext: '' })];
    assert.equal(markStickerUsed(used, 'none').entry, null);
    let r = markStickerUsed(used, 'u1', '上下文\n第二轮');
    assert.equal(r.entry.useCount, 1);
    assert.equal(r.entry.lastContext, '上下文 第二轮');
    assert.ok(r.entry.lastUsedAt > 0);
    r = markStickerUsed(r.entries, 'ffff', '第二');
    assert.equal(r.entry.id, 'u1');
    assert.equal(r.entry.useCount, 2);
  });

  check('mergeStickerLibrary 保留本地认知，complete 控制 qq 条目清理', () => {
    const existing = [
      normalizeStickerEntry({ id: '1', desc: '旧desc', localNote: 'AI笔记', tags: ['t'], useCount: 5, noteScope: 'group:1001', source: 'qq' }),
      normalizeStickerEntry({ id: '2', desc: '将被删', source: 'qq' }),
      normalizeStickerEntry({ id: '3', desc: '手动', source: 'manual' })
    ];
    const fetched = [
      { emoji_id: '1', desc: '新desc', url: 'https://example.invalid/1' },
      { emoji_id: '4', desc: '新图' }
    ];
    const full = mergeStickerLibrary(existing, fetched, { complete: true });
    assert.deepEqual(full.map((e) => e.id).sort(), ['1', '3', '4']);
    const one = full.find((e) => e.id === '1');
    assert.equal(one.desc, '新desc');
    assert.equal(one.localNote, 'AI笔记');
    assert.deepEqual(one.tags, ['t']);
    assert.equal(one.useCount, 5);
    assert.equal(one.noteScope, 'group:1001');
    assert.equal(one.url, 'https://example.invalid/1');
    assert.equal(full.find((e) => e.id === '3').source, 'manual');
    assert.equal(full.find((e) => e.id === '4').source, 'qq');
    const partial = mergeStickerLibrary(existing, fetched, { complete: false });
    assert.deepEqual(partial.map((e) => e.id).sort(), ['1', '2', '3', '4']);
    // 不修改传入的 existing 数组
    assert.deepEqual(existing.map((e) => e.id), ['1', '2', '3']);
  });

  check('表情 save/load 往返 + BOM + 原子写无残留', () => {
    const file = tmp('stickers-roundtrip.json');
    const entries = [normalizeStickerEntry({ id: '1', desc: '合成表情', localNote: '笔记', tags: ['标签'], noteScope: 'group:1001', useCount: 3 })];
    saveStickerStore(file, entries);
    assert.equal(listNames().filter((n) => n.endsWith('.tmp')).length, 0);
    const loaded = loadStickerStore(file);
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].desc, '合成表情');
    assert.equal(loaded[0].noteScope, 'group:1001');
    assert.equal(loaded[0].useCount, 3);
    assert.deepEqual(loaded[0].tags, ['标签']);
    fs.writeFileSync(file, '\uFEFF' + fs.readFileSync(file, 'utf8'), 'utf8');
    assert.equal(loadStickerStore(file).length, 1);
  });

  check('loadStickerStore：ENOENT 为空、坏文件/坏顶层抛错、读失败不吞错', () => {
    assert.deepEqual(loadStickerStore(tmp('stickers-missing.json')), []);
    const corrupt = tmp('stickers-corrupt.json');
    fs.writeFileSync(corrupt, '[{"id": "x",', 'utf8');
    const err1 = throwFor(() => loadStickerStore(corrupt));
    assert.match(err1.message, /表情库内容损坏/);
    const badTop = tmp('stickers-obj.json');
    fs.writeFileSync(badTop, '{"id": 1}', 'utf8');
    const err2 = throwFor(() => loadStickerStore(badTop));
    assert.match(err2.message, /表情库内容损坏/);
    const dirAsFile = tmp('stickers-is-dir');
    fs.mkdirSync(dirAsFile);
    const err3 = throwFor(() => loadStickerStore(dirAsFile));
    assert.match(err3.message, /表情库读取失败/);
  });

  check('saveStickerStore 写盘失败时清理临时文件', () => {
    const targetDir = tmp('stickers-save-target-dir');
    fs.mkdirSync(targetDir);
    const before = listNames();
    const err = throwFor(() => saveStickerStore(targetDir, [normalizeStickerEntry({ id: 'x', desc: '临时' })]));
    assert.ok(err instanceof Error);
    assert.deepEqual(listNames().filter((n) => !before.includes(n)), []);
    assert.equal(listNames().filter((n) => n.endsWith('.tmp')).length, 0);
  });

  // ── 合成离线测量：临时目录模拟大库表情 / 黑话的 save/load ─────────────────
  const makeSyntheticSlang = (n) => Array.from({ length: n }, (_, i) => ({
    id: 'syn-sl-' + i,
    content: '合成黑话' + i,
    meaning: '离线测量用释义 ' + i + '：' + '释'.repeat(60),
    usage: '用法示例 ' + i,
    example: '例句：' + '例子'.repeat(10),
    risk: '',
    sources: ['合成来源'],
    status: i % 5 === 0 ? SLANG_STATUS.CONFIRMED : (i % 7 === 0 ? SLANG_STATUS.REJECTED : SLANG_STATUS.CANDIDATE),
    source: i % 11 === 0 ? 'manual' : 'ai',
    scope: i % 3 === 0 ? 'group:1001' : (i % 3 === 1 ? 'private:2002' : 'global'),
    count: i % 17,
    evidence: [{ seq: i, sender: 'user' + (i % 9), text: '证据文本 ' + i + ' ' + '证'.repeat(30) }],
    lastInferenceCount: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z'
  }));
  const makeSyntheticStickers = (n) => Array.from({ length: n }, (_, i) => ({
    id: 'syn-stk-' + i,
    resId: 'res-' + i,
    url: 'https://example.invalid/sticker/' + i,
    md5: i.toString(16).padStart(8, '0') + 'abcdef0123456789abcdef0123456789'.slice(0, 24),
    desc: '合成表情备注 ' + i + '：' + '用来测量大库读写'.repeat(4),
    localNote: '本地认知说明 ' + i + '：' + '仅作离线合成数据'.repeat(6),
    tags: ['合成', '标签' + (i % 20), '组' + (i % 7)],
    usage: '语境用法 ' + i,
    source: i % 4 === 0 ? 'ai' : 'qq',
    noteScope: i % 3 === 0 ? 'global' : 'group:' + (1000 + (i % 5)),
    useCount: i % 13,
    lastUsedAt: 1760000000000 + i,
    lastContext: '最近使用语境 ' + i,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z'
  }));

  check('大库合成 save/load 测量（仅记录耗时，不按阈值失败）', () => {
    for (const n of [500, SLANG_MAX_ENTRIES]) {
      const file = tmp('perf-slang-' + n + '.json');
      const entries = makeSyntheticSlang(n);
      const saveMs = runTimed(() => saveSlang(file, entries));
      const bytes = fs.statSync(file).size;
      const loadMs = runTimed(() => loadSlang(file));
      measurements.push({ kind: 'slang', action: 'save', count: n, ms: saveMs, bytes });
      measurements.push({ kind: 'slang', action: 'load', count: n, ms: loadMs, bytes });
      assert.equal(loadSlang(file).length, Math.min(n, SLANG_MAX_ENTRIES));
      const prefix = path.basename(file) + '.';
      assert.equal(listNames().filter((x) => x.startsWith(prefix) && x.endsWith('.tmp')).length, 0);
      assert.equal(listNames().filter((x) => x.startsWith(prefix) && x.includes('.corrupt-')).length, 0);
    }
    for (const n of [1000, 5000, 10000]) {
      const file = tmp('perf-stickers-' + n + '.json');
      const entries = makeSyntheticStickers(n);
      const saveMs = runTimed(() => saveStickerStore(file, entries));
      const bytes = fs.statSync(file).size;
      const loaded = loadStickerStore(file);
      const loadMs = runTimed(() => loadStickerStore(file));
      measurements.push({ kind: 'sticker', action: 'save', count: n, ms: saveMs, bytes });
      measurements.push({ kind: 'sticker', action: 'load', count: n, ms: loadMs, bytes });
      assert.equal(loaded.length, n);
      assert.equal(loaded[0].id, 'syn-stk-0');
      assert.equal(listNames().filter((x) => x.startsWith(path.basename(file) + '.') && x.endsWith('.tmp')).length, 0);
    }
  });
} finally {
  // 清理本次测试生成的全部临时文件（.dispatch-tmp 根目录如为本次创建且已空则一并删除）
  fs.rmSync(WORK_DIR, { recursive: true, force: true });
  if (!DISPATCH_TMP_EXISTED) {
    try {
      if (fs.readdirSync(DISPATCH_TMP).length === 0) fs.rmdirSync(DISPATCH_TMP);
    } catch {}
  }
}

// ── 输出：耗时测量与迁移评估（不参与通过/失败判定） ───────────────────────────
console.log('=== 合成离线测量（仅输出耗时，不作通过/失败阈值） ===');
for (const m of measurements) {
  console.log(`- ${m.kind.padEnd(7)} ${m.action.padEnd(4)} n=${String(m.count).padStart(5)} 中位数 ${m.ms.toFixed(2).padStart(8)} ms 文件 ${(m.bytes / 1024).toFixed(1)} KB`);
}
if (measurements.length) {
  const worst = measurements.reduce((a, b) => (b.ms > a.ms ? b : a));
  console.log(`[评估] 最大耗时：${worst.kind} ${worst.action} n=${worst.count} 中位数 ${worst.ms.toFixed(2)}ms（文件 ${(worst.bytes / 1024).toFixed(1)} KB）`);
  const frameBudget = 16.7;
  if (worst.ms <= frameBudget) {
    console.log('[评估] 结论：最大合成库单次同步读/写中位数仍在一帧（约 16.7ms）预算内；按低频保存、库规模不超过本次合成量级的前提，初步判断不值得为 save/load 专门做异步迁移，保持同步实现更简单。若线上库规模或写入频率显著更高，再按同法测量评估。');
  } else {
    console.log('[评估] 结论：最大合成库单次同步读/写中位数超过一帧（约 16.7ms）预算；若线上库规模接近本次量级或写盘较频繁，可考虑把大库序列化/落盘迁到异步或 Worker（需另行设计并发写保护），否则仍可保持同步。');
  }
} else {
  console.log('[评估] 未收集到测量数据（行为回归可能已提前失败），无法给出迁移评估。');
}

// ── 输出：行为回归结果 ────────────────────────────────────────────────────────
console.log('\n=== 行为回归 ===');
for (const c of cases) {
  console.log(`${c.ok ? 'ok  ' : 'FAIL'} ${c.name} (${c.ms.toFixed(2)}ms)`);
}
const failed = cases.filter((c) => !c.ok);
for (const c of failed) {
  console.log(`\n[FAIL] ${c.name}\n${c.error?.stack ?? c.error}`);
}
console.log(`\n结果：${cases.length - failed.length}/${cases.length} 项通过${failed.length ? '，' + failed.length + ' 项失败' : ''}`);
if (!cases.length || failed.length) process.exitCode = 1;
if (fs.existsSync(WORK_DIR)) {
  console.log('清理失败，仍存在临时目录：' + WORK_DIR);
  process.exitCode = 1;
}
