import { api } from './api.js';
import { esc, showConsoleToast } from './display.js';

const rawEditor = { revision: null, draft: null, saved: null, busy: false, savedConfig: null, maskSource: null, savedAt: 0, masked: true };

// ── 全部设置（config.json 全量查看 / 编辑）2026-11-12 ──────────────
const RAW_SECRET_KEY_RE = /(token|apikey|api_key|secret|password|accesstoken)/i;
const RAW_MASK_TEXT = '（已脱敏）';
// 脱敏：键名像密钥时，把它下面的**所有字符串**（含数组元素、嵌套对象）一起遮掉。
// 旧实现只遮「值是字符串且键名命中」的字段，令牌数组和嵌套里会漏出来。
function rawMask(node, inSecret = false) {
  if (typeof node === 'string') return inSecret && node ? RAW_MASK_TEXT : node;
  if (Array.isArray(node)) return node.map(item => rawMask(item, inSecret));
  if (!node || typeof node !== 'object') return node;
  const out = {};
  for (const [key, value] of Object.entries(node)) {
    const secret = inSecret || RAW_SECRET_KEY_RE.test(key);
    out[key] = rawMask(value, secret);
  }
  return out;
}
function maskConfigSecrets(node) { return rawMask(node); }
// 判断某个子树里是否含有会被遮掉的真实值：用于「删掉/改名带敏感值的条目」告警。
function rawHasSecret(node, inSecret = false) {
  if (typeof node === 'string') return inSecret && !!node;
  if (Array.isArray(node)) return node.some(item => rawHasSecret(item, inSecret));
  if (!node || typeof node !== 'object') return false;
  return Object.entries(node).some(([key, value]) => rawHasSecret(value, inSecret || RAW_SECRET_KEY_RE.test(key)));
}
// 草稿里是否还残留脱敏占位符：保存前必须处理掉，任何模式下都不许写进配置。
function rawHasPlaceholder(node) {
  if (typeof node === 'string') return node === RAW_MASK_TEXT;
  if (Array.isArray(node)) return node.some(rawHasPlaceholder);
  if (!node || typeof node !== 'object') return false;
  return Object.values(node).some(rawHasPlaceholder);
}
// 这次遮盖是以哪个对象为源生成占位符的。解锁改了令牌再重新遮盖时，
// 源必须换成「当前草稿」，否则保存会把真实值还原回旧令牌。
function rawMaskSource() {
  return rawEditor.maskSource || rawEditor.savedConfig || {};
}
function parseRawDraft(text) {
  if (text === null || text === undefined || text === '') return { ok: false, error: '草稿为空' };
  try { return { ok: true, value: JSON.parse(text) }; }
  catch (error) { return { ok: false, error: (error && error.message) || String(error) }; }
}
// 落盘前按**同一路径**把占位符换回已读对象里的真实值。
// 占位符被移到别处（原文没有敏感值）→ invalid；原文带敏感值的字段被删/改名 → deleted。
// inSecret：父级（键名或数组所在键）是否已处于「敏感上下文」。
// 少了这个上下文，删除/改名敏感字段时 rawHasSecret 会把裸字符串判成「不敏感」而漏报。
function restoreRawPlaceholders(edited, original, path, report, inSecret = false) {
  if (typeof edited === 'string') {
    if (edited === RAW_MASK_TEXT) {
      if (typeof original === 'string' && original) { report.restored.push(path); return original; }
      report.invalid.push(path || '(根)');
      return edited;
    }
    return edited;
  }
  if (Array.isArray(edited)) {
    const source = Array.isArray(original) ? original : [];
    // 没有占位符就不用碰它，用户怎么增删普通数组都行。
    if (!rawHasPlaceholder(edited)) return edited;
    // 与「遮盖后的原文」完全一致：整段原样还原，不需要按位置猜。
    if (Array.isArray(original) && JSON.stringify(edited) === JSON.stringify(rawMask(source, inSecret))) return source;
    const secretSlots = source.filter((item) => rawHasSecret(item, inSecret)).length;
    // 数组里有多项敏感值时，占位符文本完全相同，位置一旦变动就无法确定映射：
    // 宁可不保存，也不能把 A 项的令牌恢复进 B 项。要求解锁后显式编辑。
    if (edited.length !== source.length || secretSlots > 1) {
      report.ambiguous.push(path || '(根数组)');
      return edited;
    }
    const value = edited.map((item, index) => restoreRawPlaceholders(item, source[index], path + '[' + index + ']', report, inSecret));
    for (let index = edited.length; index < source.length; index++) {
      if (rawHasSecret(source[index], inSecret)) report.deleted.push(path + '[' + index + ']');
    }
    return value;
  }
  if (!edited || typeof edited !== 'object') return edited;
  const source = original && typeof original === 'object' && !Array.isArray(original) ? original : {};
  const value = {};
  for (const [key, item] of Object.entries(edited)) {
    const childSecret = inSecret || RAW_SECRET_KEY_RE.test(key);
    value[key] = restoreRawPlaceholders(item, source[key], path ? path + '.' + key : key, report, childSecret);
  }
  for (const key of Object.keys(source)) {
    const childSecret = inSecret || RAW_SECRET_KEY_RE.test(key);
    if (!Object.hasOwn(edited, key) && rawHasSecret(source[key], childSecret)) report.deleted.push(path ? path + '.' + key : key);
  }
  return value;
}
function rawDraftDirty() {
  if (rawEditor.draft === null) return false;
  if (rawEditor.draft === rawEditor.saved) return false;
  if (!rawEditor.masked) return true;
  const parsed = parseRawDraft(rawEditor.draft);
  if (!parsed.ok) return true;
  const report = { invalid: [], deleted: [], ambiguous: [], restored: [] };
  const restored = restoreRawPlaceholders(parsed.value, rawMaskSource(), '', report);
  return JSON.stringify(restored) !== JSON.stringify(rawEditor.savedConfig);
}
// 变更预览：只列键路径与脱敏值；敏感键一律显示「已隐藏」，绝不回显真实令牌。
const RAW_DIFF_LIMIT = 20;
function maskRawDiffValue(value, secret) {
  if (secret) return '已隐藏';
  if (value === undefined) return '（不存在）';
  if (value === null) return 'null';
  if (typeof value === 'object') return Array.isArray(value) ? '数组 ' + value.length + ' 项' : '对象 ' + Object.keys(value).length + ' 项';
  if (typeof value === 'string') return JSON.stringify(value.length > 48 ? value.slice(0, 48) + '…' : value);
  return String(value);
}
function collectRawDiff(before, after, path, out, inSecret) {
  if (out.length >= RAW_DIFF_LIMIT) return;
  const from = before && typeof before === 'object' ? before : {};
  const to = after && typeof after === 'object' ? after : {};
  const keys = new Set([].concat(Object.keys(from), Object.keys(to)));
  for (const key of keys) {
    if (out.length >= RAW_DIFF_LIMIT) return;
    const secret = inSecret || RAW_SECRET_KEY_RE.test(key);
    const childPath = path ? path + '.' + key : key;
    const a = from[key];
    const b = to[key];
    if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
      collectRawDiff(a, b, childPath, out, secret);
      continue;
    }
    let same = false;
    try { same = JSON.stringify(a) === JSON.stringify(b); } catch (error) { same = false; }
    if (same) continue;
    out.push({ path: childPath, before: maskRawDiffValue(a, secret), after: maskRawDiffValue(b, secret) });
  }
}
function hideRawConfigDiff() {
  const box = document.getElementById('rawConfigDiff');
  if (!box) return;
  box.hidden = true;
  box.textContent = '';
}
function renderRawConfigDiff(next, response) {
  const box = document.getElementById('rawConfigDiff');
  if (!box) return;
  const before = rawEditor.savedConfig && typeof rawEditor.savedConfig === 'object' ? rawEditor.savedConfig : {};
  const rows = [];
  try { collectRawDiff(before, next, '', rows, false); } catch (error) { rows.length = 0; }
  if (!rows.length) { hideRawConfigDiff(); return; }
  const rev = response && typeof response.revision === 'string' ? response.revision.slice(0, 8) : '';
  box.hidden = false;
  box.innerHTML = '<b>未保存的改动 ' + rows.length + (rows.length >= RAW_DIFF_LIMIT ? '+' : '') + ' 项'
    + (rev ? '（服务器当前版本 ' + esc(rev) + '）' : '') + '</b>'
    + rows.map(row => '<div><code>' + esc(row.path) + '</code>：' + esc(row.before) + ' → ' + esc(row.after) + '</div>').join('');
}
function showRawConfigDraft() {
  const ta = document.getElementById('rawConfigText');
  const maskEl = document.getElementById('rawConfigMask');
  if (!ta || !maskEl) return;
  const mask = !!maskEl.checked;
  rawEditor.masked = mask;
  ta.dataset.masked = mask ? '1' : '0';
  // 默认脱敏也允许编辑：只有忙/未读取时才只读。
  ta.readOnly = rawEditor.busy || rawEditor.draft === null;
  if (rawEditor.draft === null) { ta.value = ''; return; }
  if (!mask) { ta.value = rawEditor.draft; return; }
  const parsed = parseRawDraft(rawEditor.draft);
  if (!parsed.ok) {
    // 兜底：脱敏状态下**绝不**把可能含真实令牌的草稿原文回显到 textarea。
    // 只给一句安全提示，并锁住编辑（取消勾选后原文会正常回来）。
    ta.value = '（草稿的 JSON 尚未写完，脱敏状态下暂不回显内容；取消勾选「脱敏」即可继续编辑。）';
    ta.readOnly = true;
    return;
  }
  ta.value = JSON.stringify(rawMask(parsed.value), null, 2);
}
async function loadRawConfig(explicitReload = false) {
  const ta = document.getElementById('rawConfigText');
  const status = document.getElementById('rawConfigStatus');
  if (!ta || rawEditor.busy) return;
  if (rawDraftDirty() && (!explicitReload || !confirm('重新读取会覆盖当前草稿，确定继续？'))) return;
  rawEditor.busy = true;
  ta.readOnly = true;
  status.textContent = '读取中…';
  try {
    const r = await api('/api/config/raw');
    if (!r || r.ok !== true) throw new Error((r && r.error) || '读取失败');
    void ensureRawConfigDocs();
    // 后端用磁盘原文 sha256 前 16 位做 revision；旧后端没有这个字段时不带，保持兼容。
    rawEditor.revision = typeof r.revision === 'string' && r.revision ? r.revision : null;
    hideRawConfigDiff();
    const mask = !!document.getElementById('rawConfigMask')?.checked;
    rawEditor.savedConfig = (r.config && typeof r.config === 'object') ? r.config : {};
    // 每次从磁盘读回来的那份就是当前遮盖的源。
    rawEditor.maskSource = rawEditor.savedConfig;
    rawEditor.savedAt = Date.now();
    rawEditor.saved = rawEditor.draft = JSON.stringify(mask ? rawMask(rawEditor.savedConfig) : rawEditor.savedConfig, null, 2);
    if (status) {
      // 读取不是写入：needRestart 是「之前改过但还没重启」的字段，照实说明。
      // 重启范围只认后端返回的列表，页面不另存一份硬编码清单。
      const pendingRestart = Array.isArray(r.needRestart) ? r.needRestart.filter(function (key) { return !!key; }) : [];
      status.textContent = '已读取 ' + Object.keys(r.config || {}).length + ' 个顶层字段'
        + (pendingRestart.length ? '；仍待重启桥接才生效的字段：' + pendingRestart.join('、') : '')
        + (mask ? '（默认脱敏；保存时按同路径还原真实值）' : '');
    }
  } catch (error) {
    if (status) status.textContent = '读取失败：' + ((error && error.message) || error);
  } finally {
    rawEditor.busy = false;
    showRawConfigDraft();
  }
}
async function saveRawConfig() {
  const ta = document.getElementById('rawConfigText');
  const status = document.getElementById('rawConfigStatus');
  if (!ta || rawEditor.busy || rawEditor.draft === null) return;
  const parsed = parseRawDraft(rawEditor.draft);
  if (!parsed.ok) {
    if (status) status.textContent = 'JSON 语法错误：' + parsed.error;
    return;
  }
  if (!parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
    if (status) status.textContent = '顶层必须是 JSON 对象';
    return;
  }
  let next = parsed.value;
  // 不论是否勾选脱敏，都不允许把占位符写进配置：占位符只属于「脱敏视图」。
  if (rawHasPlaceholder(parsed.value)) {
    const report = { invalid: [], deleted: [], ambiguous: [], restored: [] };
    next = restoreRawPlaceholders(parsed.value, rawMaskSource(), '', report);
    if (report.ambiguous.length) {
      if (status) status.textContent = '数组里有多项脱敏值，改动后无法确定哪一项对应哪一项：' + report.ambiguous.slice(0, 3).join('、') + '。请先取消勾选「脱敏」显式编辑这个数组，或把它放回原样。';
      return;
    }
    if (report.invalid.length) {
      if (status) status.textContent = '脱敏占位不能移动或新增：' + report.invalid.slice(0, 3).join('、') + '。请取消勾选「脱敏」显式填写真实值，或把这些字段放回原位。';
      return;
    }
    if (report.deleted.length && !confirm('这些带敏感值的字段在草稿里被删除或改名：\n' + report.deleted.slice(0, 6).join('\n') + '\n\n确认按草稿保存（会丢失这些值）？')) {
      if (status) status.textContent = '已取消保存：草稿删除了带敏感值的字段，请确认后再保存。';
      return;
    }
  }
  rawEditor.busy = true;
  ta.readOnly = true;
  if (status) status.textContent = '保存中…';
  try {
    // 带 revision 提交：别处改过配置时后端回 409，不写盘、不改运行时。
    // 旧后端没有 revision：那时不带这个字段，行为与以前一致。
    const canCheckRevision = typeof rawEditor.revision === 'string' && rawEditor.revision;
    const r = await api('/api/config/raw', 'POST', canCheckRevision ? { config: next, revision: rawEditor.revision } : { config: next });
    if (r && (r.code === 'config_conflict' || r.conflict === true)) {
      // 保草稿：不覆盖 textarea、不更新 saved；只把脱敏后的差异摆出来。
      renderRawConfigDiff(next, r);
      if (status) status.textContent = '配置已被别处修改，这次没有保存：草稿保留，先看下方差异，再点「重新读取」核对。';
      showConsoleToast('配置已被别处修改，草稿已保留');
      return;
    }
    if (!r || r.ok !== true) throw new Error((r && r.error) || '保存失败');
    hideRawConfigDiff();
    if (typeof r.revision === 'string' && r.revision) rawEditor.revision = r.revision;
    showConsoleToast(r.note || 'config.json 已保存');
    rawEditor.savedConfig = next;
    rawEditor.maskSource = next;
    rawEditor.savedAt = Date.now();
    rawEditor.saved = rawEditor.draft = JSON.stringify(document.getElementById('rawConfigMask')?.checked ? rawMask(next) : next, null, 2);
    if (status) status.textContent = r.note || '已保存：敏感值按同路径还原，占位符没有落盘';
  } catch (error) {
    if (status) status.textContent = '保存失败：' + ((error && error.message) || error);
  } finally {
    rawEditor.busy = false;
    showRawConfigDraft();
  }
}
// 保存前也能看差异：复用冲突时那套脱敏渲染，绝不把真实令牌塞进 DOM。
function previewRawConfig() {
  const status = document.getElementById('rawConfigStatus');
  if (rawEditor.busy || rawEditor.draft === null) return;
  if (!rawDraftDirty()) {
    hideRawConfigDiff();
    if (status) status.textContent = '草稿没有改动，无需预览';
    return;
  }
  const parsed = parseRawDraft(rawEditor.draft);
  if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
    if (status) status.textContent = '草稿还不是合法 JSON 对象，无法预览变更';
    return;
  }
  let next = parsed.value;
  // 脱敏草稿里的占位符先按同路径还原，差异才有意义；还原不确定就宁可不预览。
  if (rawHasPlaceholder(next)) {
    const report = { invalid: [], deleted: [], ambiguous: [], restored: [] };
    next = restoreRawPlaceholders(next, rawMaskSource(), '', report);
    if (report.ambiguous.length || report.invalid.length) {
      hideRawConfigDiff();
      if (status) status.textContent = '脱敏占位有改动，暂时无法安全预览；取消勾选「脱敏」后可精确查看（不会写入）';
      return;
    }
  }
  renderRawConfigDiff(next, {});
  if (status) status.textContent = '保存前预览：下面只列变更项，敏感值已隐藏，尚未写入';
}
document.getElementById('rawConfigText').addEventListener('input', function () {
  if (this.readOnly) return;
  rawEditor.draft = this.value;
  const status = document.getElementById('rawConfigStatus');
  if (status) status.textContent = rawDraftDirty() ? '有未保存的修改' : '内容与已读取的配置一致';
  // 改回与已读取一致时，把旧差异收起，避免误导「还有改动」。
  if (!rawDraftDirty()) hideRawConfigDiff();
});
document.getElementById('rawConfigReload')?.addEventListener('click', function () { void loadRawConfig(true); });
document.getElementById('rawConfigSave')?.addEventListener('click', function () { void saveRawConfig(); });
document.getElementById('rawConfigPreview')?.addEventListener('click', function () { previewRawConfig(); });
document.getElementById('rawConfigMask')?.addEventListener('change', function () {
  const status = document.getElementById('rawConfigStatus');
  if (this.checked) {
    const parsed = parseRawDraft(rawEditor.draft);
    if (!parsed.ok) {
      // 不能把可能含真实令牌的原文当成「已遮盖」显示：复原勾选并明确说明仍未隐藏。
      this.checked = false;
      rawEditor.masked = false;
      showRawConfigDraft();
      if (status) status.textContent = '草稿的 JSON 还没写完，无法安全遮盖：勾选已复原，当前内容仍未隐藏（可能含真实令牌）。';
      return;
    }
    // 以**当前草稿**作为这次的遮盖源：解锁后换过的令牌不会被旧值覆盖。
    rawEditor.maskSource = parsed.value;
    showRawConfigDraft();
    if (status) status.textContent = '已重新遮盖敏感值（以当前草稿为源）；保存时会按同路径还原并保留你刚改过的值。';
    return;
  }
  const parsed = parseRawDraft(rawEditor.draft);
  if (!parsed.ok) {
    showRawConfigDraft();
    if (status) status.textContent = '草稿的 JSON 还没写完，先修好再取消脱敏。';
    return;
  }
  const report = { invalid: [], deleted: [], ambiguous: [], restored: [] };
  const restored = restoreRawPlaceholders(parsed.value, rawMaskSource(), '', report);
  rawEditor.draft = JSON.stringify(restored, null, 2);
  showRawConfigDraft();
  if (status) status.textContent = report.ambiguous.length
    ? '数组里有多项脱敏值，无法确定原文位置：这些位置保持占位符，保存会被拦下，请逐个显式填写。'
    : report.invalid.length
      ? '有 ' + report.invalid.length + ' 个占位符不在原文位置，已原样保留；请手动确认这些值。'
      : '已显示真实值（仅本页内存，不会自动保存）。';
});
let rawConfigDocs = null;

// 说明里的路径是「JSON 属性完整路径」。旧实现取末段 indexOf：allow/deny 同名、
// 深层同名键、甚至值字符串里出现同样的文字都会跳错。这里改成解析当前草稿
// （只读、不改草稿、不缓存真实值），按完整路径在原文里找出键 token 的区间；
// 注释/尾逗号等非法 JSON 直接给明确提示，缺键说明「未配置」而不是跳同名。
// 扫描 JSON 原文：返回每个键 token 的完整路径与 [start, end) 偏移。
function rawConfigScanKeys(text) {
  var source = String(text === null || text === undefined ? '' : text);
  var at = 0;
  var entries = [];
  function fail(message) { throw new Error(message); }
  function skipSpace() {
    while (at < source.length) {
      var code = source.charCodeAt(at);
      if (code === 32 || code === 9 || code === 10 || code === 13) at += 1;
      else return;
    }
  }
  function readStringToken() {
    var start = at;
    if (source.charAt(at) !== '"') fail('这里应该是字符串（位置 ' + (at + 1) + '）');
    at += 1;
    while (at < source.length) {
      var code = source.charCodeAt(at);
      if (code === 92) { at += 2; continue; }
      if (code === 34) {
        at += 1;
        var raw = source.slice(start, at);
        var value;
        try { value = JSON.parse(raw); } catch (error) { fail('字符串转义不合法（位置 ' + (start + 1) + '）'); }
        return { start: start, end: at, value: value };
      }
      at += 1;
    }
    fail('字符串没有结束引号（位置 ' + (start + 1) + '）');
  }
  function readPrimitive() {
    var start = at;
    while (at < source.length) {
      var code = source.charCodeAt(at);
      if (code === 44 || code === 93 || code === 125 || code === 32 || code === 9 || code === 10 || code === 13) break;
      at += 1;
    }
    if (at === start) fail('缺少值（位置 ' + (at + 1) + '）');
    var raw = source.slice(start, at);
    try { JSON.parse(raw); } catch (error) { fail('值不合法（位置 ' + (start + 1) + '）'); }
  }
  function readObject(segments) {
    at += 1;
    skipSpace();
    if (source.charCodeAt(at) === 125) { at += 1; return; }
    for (;;) {
      skipSpace();
      var key = readStringToken();
      skipSpace();
      if (source.charAt(at) !== ':') fail('键后面缺少冒号（位置 ' + (at + 1) + '）');
      at += 1;
      var childPath = segments.concat([key.value]);
      entries.push({ segments: childPath, start: key.start, end: key.end });
      readValue(childPath);
      skipSpace();
      var next = source.charAt(at);
      if (next === ',') { at += 1; continue; }
      if (next.charCodeAt(0) === 125) { at += 1; return; }
      fail('对象里缺少逗号或右花括号（位置 ' + (at + 1) + '）');
    }
  }
  function readArray(segments) {
    at += 1;
    skipSpace();
    if (source.charCodeAt(at) === 93) { at += 1; return; }
    var index = 0;
    for (;;) {
      skipSpace();
      readValue(segments.concat([String(index)]));
      index += 1;
      skipSpace();
      var next = source.charAt(at);
      if (next === ',') { at += 1; continue; }
      if (next.charCodeAt(0) === 93) { at += 1; return; }
      fail('数组里缺少逗号或右方括号（位置 ' + (at + 1) + '）');
    }
  }
  function readValue(segments) {
    skipSpace();
    var ch = source.charAt(at);
    if (ch.charCodeAt(0) === 123) { readObject(segments); return; }
    if (ch.charCodeAt(0) === 91) { readArray(segments); return; }
    if (ch === '"') { readStringToken(); return; }
    readPrimitive();
  }
  try {
    skipSpace();
    var first = source.charAt(at);
    if (first.charCodeAt(0) !== 123 && first.charCodeAt(0) !== 91) fail('顶层应该是 JSON 对象（位置 ' + (at + 1) + '）');
    readValue([]);
    skipSpace();
    if (at < source.length) fail('JSON 结束后还有多余内容（位置 ' + (at + 1) + '）');
  } catch (error) {
    return { ok: false, error: (error && error.message) || String(error), entries: [] };
  }
  // 键按出现顺序入列，一次递增计数即可，避免每个键都从文本起点重数（长配置平方复杂度）。
  var line = 1;
  var cursor = 0;
  for (var i = 0; i < entries.length; i += 1) {
    var entry = entries[i];
    while (cursor < entry.start) {
      if (source.charCodeAt(cursor) === 10) line += 1;
      cursor += 1;
    }
    entry.line = line;
  }
  return { ok: true, error: '', entries: entries };
}
// 按完整路径找键：ok=唯一，missing=未配置，ambiguous=重复/歧义，invalid=草稿非法。
function rawConfigFindKey(text, segments) {
  var scan = rawConfigScanKeys(text);
  if (!scan.ok) return { status: 'invalid', error: scan.error, matches: [] };
  var wanted = [];
  var parts = segments || [];
  for (var i = 0; i < parts.length; i += 1) wanted.push(String(parts[i]));
  if (!wanted.length) return { status: 'invalid', error: '路径为空', matches: [] };
  var matches = [];
  for (var j = 0; j < scan.entries.length; j += 1) {
    var entry = scan.entries[j];
    if (entry.segments.length !== wanted.length) continue;
    var same = true;
    for (var k = 0; k < wanted.length; k += 1) {
      if (String(entry.segments[k]) !== wanted[k]) { same = false; break; }
    }
    if (same) matches.push({ start: entry.start, end: entry.end, line: entry.line });
  }
  if (!matches.length) return { status: 'missing', error: '', matches: [] };
  if (matches.length > 1) return { status: 'ambiguous', error: '', matches: matches };
  return { status: 'ok', error: '', matches: matches };
}
// 人类可读的键路径：键里有 . 或 / 时用 ["..."] 标出来。
function rawConfigPathLabel(segments) {
  var out = '';
  var parts = segments || [];
  for (var i = 0; i < parts.length; i += 1) {
    var key = String(parts[i]);
    var plain = /^[A-Za-z_$][A-Za-z0-9_$-]*$/.test(key);
    if (!plain) out += '[' + JSON.stringify(key) + ']';
    else out += (out ? '.' : '') + key;
  }
  return out;
}
function rawConfigValueAt(root, segments) {
  var node = root;
  var parts = segments || [];
  for (var i = 0; i < parts.length; i += 1) {
    if (node === null || typeof node !== 'object') return undefined;
    if (Array.isArray(node)) {
      var index = Number(parts[i]);
      if (!Number.isInteger(index) || index < 0 || index >= node.length) return undefined;
      node = node[index];
      continue;
    }
    if (!Object.hasOwn(node, String(parts[i]))) return undefined;
    node = node[String(parts[i])];
  }
  return node;
}
// 说明路径不含数组下标和引号；模型 id 这类键自带 . 和 /，所以按「真实键」回溯匹配。
// 字面带点的键和真实嵌套键可能同时满足同一条说明路径：全部返回，交调用方拒绝
// 歧义或让用户选择，绝不静默按长键猜。
function rawConfigSegmentOptions(root, docPath) {
  var options = [];
  var seen = {};
  var rest0 = String(docPath === null || docPath === undefined ? '' : docPath);
  function add(path) {
    var id = JSON.stringify(path);
    if (seen[id]) return;
    seen[id] = true;
    options.push(path);
  }
  function walk(node, rest, prefix) {
    if (!rest) { add(prefix); return; }
    if (node === null || typeof node !== 'object' || Array.isArray(node)) return;
    var keys = Object.keys(node);
    for (var i = 0; i < keys.length; i += 1) {
      var key = keys[i];
      if (rest === key) { add(prefix.concat([key])); continue; }
      if (rest.length > key.length + 1 && rest.slice(0, key.length) === key && rest.charAt(key.length) === '.') {
        walk(node[key], rest.slice(key.length + 1), prefix.concat([key]));
      }
    }
  }
  walk(root, rest0, []);
  return options;
}
// 把说明路径展开成当前草稿里真实存在的属性完整路径；可能多条（模板会话，或
// 字面点键与嵌套键并存）。ambiguous 只表示「同一条说明路径有多种写法」。
function rawConfigExpandDocPath(tree, docPath) {
  var full = String(docPath === null || docPath === undefined ? '' : docPath);
  var star = full.indexOf('*');
  if (star < 0) {
    var options = rawConfigSegmentOptions(tree, full);
    if (!options.length) return { ok: false, reason: 'missing', paths: [], ambiguous: false };
    return { ok: true, reason: 'ok', paths: options, ambiguous: options.length > 1 };
  }
  var prefix = full.slice(0, star);
  var suffix = full.slice(star + 1);
  while (prefix.slice(-1) === '.') prefix = prefix.slice(0, -1);
  while (suffix.charAt(0) === '.') suffix = suffix.slice(1);
  var baseOptions = prefix ? rawConfigSegmentOptions(tree, prefix) : [[]];
  if (!baseOptions.length) return { ok: false, reason: 'missing', paths: [], ambiguous: false };
  var paths = [];
  var seenPaths = {};
  var ambiguous = baseOptions.length > 1;
  var anyKeys = false;
  for (var b = 0; b < baseOptions.length; b += 1) {
    var base = baseOptions[b];
    var node = rawConfigValueAt(tree, base);
    if (node === null || typeof node !== 'object' || Array.isArray(node)) continue;
    var keys = Object.keys(node);
    if (keys.length) anyKeys = true;
    for (var i = 0; i < keys.length; i += 1) {
      var children = suffix ? rawConfigSegmentOptions(node[keys[i]], suffix) : [[]];
      if (!children.length) continue;
      if (children.length > 1) ambiguous = true;
      for (var c = 0; c < children.length; c += 1) {
        var candidate = base.concat([keys[i]]).concat(children[c]);
        var id = JSON.stringify(candidate);
        if (seenPaths[id]) continue;
        seenPaths[id] = true;
        paths.push(candidate);
      }
    }
  }
  if (!paths.length) return { ok: false, reason: anyKeys ? 'missing-child' : 'missing', paths: [], ambiguous: false };
  return { ok: true, reason: 'ok', paths: paths, ambiguous: ambiguous };
}
function rawConfigJumpNote(message, kind) {
  const note = document.getElementById('rawConfigJumpStatus');
  if (!note) return;
  note.textContent = message;
  note.dataset.kind = kind || 'info';
}
// 用一次性镜像 div 量「这个偏移落在第几行、哪个像素」：真实字号/行高/自动折行都算进去。
// 镜像只活这一次调用，finally 里清空并移除，未脱敏原文不会长期留在 DOM；
// 选区仍按原文键的区间设置，单行 JSON 也能定位。
function rawConfigRevealKey(ta, start, end) {
  ta.focus();
  ta.setSelectionRange(start, end);
  const style = window.getComputedStyle(ta);
  const fontSize = parseFloat(style.fontSize) || 12;
  const lineHeight = parseFloat(style.lineHeight) || Math.round(fontSize * 1.75);
  const padLeft = parseFloat(style.paddingLeft) || 0;
  const padRight = parseFloat(style.paddingRight) || 0;
  const mirror = document.createElement('div');
  mirror.setAttribute('aria-hidden', 'true');
  mirror.style.position = 'absolute';
  mirror.style.left = '-10000px';
  mirror.style.top = '0';
  mirror.style.visibility = 'hidden';
  mirror.style.pointerEvents = 'none';
  mirror.style.boxSizing = 'content-box';
  mirror.style.width = Math.max(60, ta.clientWidth - padLeft - padRight) + 'px';
  mirror.style.padding = '0';
  mirror.style.margin = '0';
  mirror.style.border = '0';
  mirror.style.fontFamily = style.fontFamily;
  mirror.style.fontSize = style.fontSize;
  mirror.style.fontWeight = style.fontWeight;
  mirror.style.fontStyle = style.fontStyle;
  mirror.style.letterSpacing = style.letterSpacing;
  mirror.style.lineHeight = style.lineHeight;
  mirror.style.whiteSpace = 'pre-wrap';
  mirror.style.overflowWrap = 'anywhere';
  mirror.style.wordBreak = style.wordBreak;
  document.body.appendChild(mirror);
  let targetTop = 0;
  try {
    const before = document.createElement('span');
    before.textContent = ta.value.slice(0, start);
    const caret = document.createElement('span');
    caret.textContent = String.fromCharCode(8203);
    mirror.appendChild(before);
    mirror.appendChild(caret);
    targetTop = caret.offsetTop;
  } finally {
    mirror.textContent = '';
    mirror.remove();
  }
  ta.scrollTop = Math.max(0, targetTop - lineHeight);
  ta.setSelectionRange(start, end);
}
function rawConfigJumpTo(ta, segments) {
  const label = rawConfigPathLabel(segments);
  const found = rawConfigFindKey(ta.value, segments);
  if (found.status === 'invalid') {
    rawConfigJumpNote('草稿还不是有效 JSON：' + found.error, 'error');
    return;
  }
  if (found.status === 'missing') {
    rawConfigJumpNote('当前草稿里未配置：' + label, 'warn');
    return;
  }
  if (found.status === 'ambiguous') {
    const lines = found.matches.slice(0, 3).map(function (hit) { return '第 ' + hit.line + ' 行'; }).join('、');
    rawConfigJumpNote('这个路径在草稿里出现了 ' + found.matches.length + ' 次（' + lines + '），无法确定要定位哪一处；请手动检查重复键：' + label, 'warn');
    return;
  }
  const hit = found.matches[0];
  rawConfigRevealKey(ta, hit.start, hit.end);
  rawConfigJumpNote('已定位 ' + label + '（第 ' + hit.line + ' 行）', 'ok');
}
// 模板键展开出的多个具体路径：让用户自己选，绝不默认跳第一个。
function rawConfigRenderChoices(row, docPath, paths) {
  const box = document.getElementById('rawConfigDocs');
  if (box) {
    const open = box.querySelectorAll('.raw-config-doc[aria-expanded="true"]');
    for (const other of open) {
      if (other === row) continue;
      other.setAttribute('aria-expanded', 'false');
      const stale = other.nextElementSibling;
      if (stale && stale.classList && stale.classList.contains('raw-config-doc-choices')) stale.remove();
    }
  }
  let host = row.nextElementSibling;
  if (!host || !host.classList || !host.classList.contains('raw-config-doc-choices')) {
    host = document.createElement('div');
    host.className = 'raw-config-doc-choices';
    host.setAttribute('role', 'group');
    host.setAttribute('aria-label', '选择要定位的具体会话键');
    row.insertAdjacentElement('afterend', host);
  }
  host.textContent = '';
  row.setAttribute('aria-expanded', 'true');
  for (const segments of paths) {
    const child = document.createElement('button');
    child.type = 'button';
    child.className = 'raw-config-doc-child';
    child.dataset.path = docPath;
    child.dataset.segs = JSON.stringify(segments);
    child.textContent = rawConfigPathLabel(segments);
    host.appendChild(child);
  }
}
function rawConfigActivateDocRow(row) {
  const ta = document.getElementById('rawConfigText');
  if (!ta || !row) return;
  const docPath = String(row.dataset.path || '');
  if (row.dataset.segs) {
    let segments = null;
    try { segments = JSON.parse(row.dataset.segs); } catch (error) { segments = null; }
    if (segments) { rawConfigJumpTo(ta, segments); return; }
  }
  const parsed = parseRawDraft(ta.value);
  if (!parsed.ok) {
    rawConfigJumpNote('草稿还不是有效 JSON：' + parsed.error, 'error');
    return;
  }
  const expanded = rawConfigExpandDocPath(parsed.value, docPath);
  if (!expanded.ok) {
    rawConfigJumpNote('当前草稿里未配置：' + docPath, 'warn');
    return;
  }
  if (expanded.paths.length > 1) {
    rawConfigRenderChoices(row, docPath, expanded.paths);
    rawConfigJumpNote(expanded.ambiguous
      ? '这条说明能对上 ' + expanded.paths.length + ' 种键写法（字面带点的键和同名嵌套键），请在上面选择要定位的哪一个。'
      : '这个模板对应 ' + expanded.paths.length + ' 个具体会话键，请在上面选择要定位的哪一个。', 'info');
    return;
  }
  rawConfigJumpTo(ta, expanded.paths[0]);
}
let rawConfigDocsLoading = false;
let rawConfigDocsError = '';
function renderRawConfigDocs(filter) {
  const box = document.getElementById('rawConfigDocs');
  if (!box) return;
  const status = document.getElementById('rawConfigDocsStatus');
  const retry = document.getElementById('rawConfigDocsRetry');
  const showRetry = function (visible) { if (retry) retry.hidden = !visible; };
  if (!rawConfigDocs) {
    if (rawConfigDocsError) {
      showRetry(true);
      if (status) status.textContent = '说明加载失败';
      box.innerHTML = '<div role="alert" style="opacity:.9;line-height:1.6">说明加载失败：' + esc(rawConfigDocsError) + '</div>';
      return;
    }
    showRetry(false);
    if (status) status.textContent = rawConfigDocsLoading ? '说明加载中…' : '说明还没加载';
    box.textContent = rawConfigDocsLoading ? '说明加载中…' : '说明还没加载';
    return;
  }
  showRetry(false);
  const q = String(filter || '').trim().toLowerCase();
  const all = Object.keys(rawConfigDocs).sort();
  const rows = all.filter(function (p) { return !q || p.toLowerCase().indexOf(q) >= 0 || String(rawConfigDocs[p]).toLowerCase().indexOf(q) >= 0; });
  if (status) status.textContent = rows.length ? ('匹配 ' + rows.length + ' 条说明（共 ' + all.length + ' 条）') : ('没有匹配的参数（共 ' + all.length + ' 条）');
  box.innerHTML = rows.length
    ? rows.map(function (p) {
        return '<div class="raw-config-doc" role="button" tabindex="0" aria-expanded="false" data-path="' + esc(p) + '">'
          + '<code style="color:#4aa3ff">' + esc(p) + '</code>'
          + (p.indexOf('*') >= 0 ? ' <span class="hint">（按当前配置展开）</span>' : '')
          + '<div style="opacity:.85">' + esc(rawConfigDocs[p]) + '</div></div>';
      }).join('')
    : '<div style="opacity:.7">没有匹配的参数</div>';
}
// 说明加载失败：留在说明区提示，可重试；重试只重打 GET /api/config/docs，
// 不重新读取 config.json、不碰 textarea 和草稿。
async function ensureRawConfigDocs(force) {
  if (rawConfigDocs && !force) return;
  if (rawConfigDocsLoading) return;
  rawConfigDocsLoading = true;
  rawConfigDocsError = '';
  renderRawConfigDocs(document.getElementById('rawConfigFilter')?.value || '');
  try {
    const d = await api('/api/config/docs');
    if (d && d.ok && d.docs) rawConfigDocs = d.docs;
    else throw new Error((d && d.error) || '返回内容不可用');
  } catch (error) {
    rawConfigDocsError = (error && error.message) || String(error);
  } finally {
    rawConfigDocsLoading = false;
  }
  renderRawConfigDocs(document.getElementById('rawConfigFilter')?.value || '');
}
document.getElementById('rawConfigFilter')?.addEventListener('input', function (event) {
  renderRawConfigDocs(event.target.value);
});
document.getElementById('rawConfigDocsRetry')?.addEventListener('click', function () {
  void ensureRawConfigDocs(true);
});
document.getElementById('rawConfigDocs')?.addEventListener('click', function (event) {
  const target = event.target;
  const row = target && typeof target.closest === 'function' ? target.closest('[data-path]') : null;
  if (row) rawConfigActivateDocRow(row);
});
document.getElementById('rawConfigDocs')?.addEventListener('keydown', function (event) {
  if (event.key !== 'Enter' && event.key !== ' ' && event.key !== 'Spacebar') return;
  const target = event.target;
  if (target && target.tagName === 'BUTTON') return;
  const row = target && typeof target.closest === 'function' ? target.closest('[data-path]') : null;
  if (!row) return;
  event.preventDefault();
  rawConfigActivateDocRow(row);
});

export { loadRawConfig };
