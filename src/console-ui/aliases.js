import { api } from './api.js';
import { esc } from './display.js';

const box = () => document.getElementById('maBody');
const stat = () => document.getElementById('maStat');
const msgEl = () => document.getElementById('maMsg');
const state = { list: [], groups: new Map(), edits: new Map(), draft: null, sort: 'recent', scope: 'all' };
let loadSeq = 0;
let membersSeq = 0;
// 作用域：群号框留空＝全局（所有群都认），填群号＝只在那一个群生效。
function currentScope() {
  const v = String(document.getElementById('maGroupId')?.value || '').trim();
  if (!v) return '';
  return /^[1-9]\d{4,14}$/.test(v) ? v : null;
}
const aliasKey = (x) => JSON.stringify([x.name, String(x.group || '')]);
function scopeLabel(g) { return g ? '群 ' + g : '全局'; }
function aliasTokens(alias) {
  return String(alias || '').split(/[\/、,，;；]+/).map((s) => s.trim()).filter(Boolean);
}
const CACHE_KEY = 'maMembers-v2';
const MAX_CACHED_GROUPS = 12;
const MEMBER_CACHE_TTL = 7 * 24 * 60 * 60 * 1000;
function memberDirectory({ members, count, truncated }) {
  const byId = new Map();
  const names = new Map();
  for (const member of members) {
    const id = String(member?.userId || '');
    if (!id) continue;
    byId.set(id, member);
    for (const label of [member.card, member.nickname]) {
      const name = String(label || '').trim();
      if (!name) continue;
      if (!names.has(name)) names.set(name, new Set());
      names.get(name).add(id);
    }
  }
  return { byId, names, count, truncated };
}
function loadCachedMembers() {
  try {
    const data = JSON.parse(localStorage.getItem(CACHE_KEY) || '[]');
    if (!Array.isArray(data)) return;
    for (const [group, cached] of data.slice(-MAX_CACHED_GROUPS)) {
      if (/^[1-9]\d{4,14}$/.test(group) && Array.isArray(cached?.members)
          && Date.now() - Number(cached.at || 0) < MEMBER_CACHE_TTL) state.groups.set(group, memberDirectory(cached));
    }
  } catch (e) {}
}
function saveCachedMembers() {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify([...state.groups].map(([group, data]) => [group, {
      members: [...data.byId.values()], count: data.count, truncated: data.truncated, at: Date.now()
    }])));
  } catch (e) {}
}

function msg(text, bad) {
  const el = msgEl();
  if (!el) return;
  el.textContent = text || '';
  el.style.color = bad ? '#e03131' : '';
}
function memberMatch(row) {
  const directory = state.groups.get(String(row.group || currentScope() || ''));
  const name = String(row.name || '').trim();
  if (!directory || !name) return {};
  if (directory.byId.has(name)) return { member: directory.byId.get(name) };
  const ids = directory.names.get(name);
  if (ids?.size === 1) return { member: directory.byId.get(ids.values().next().value) };
  return { duplicate: ids?.size || 0 };
}
function fmtTime(t) {
  const d = new Date(Number(t || 0));
  if (!t || Number.isNaN(d.getTime())) return '—';
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}
function avatarHtml(m) {
  const qq = m && m.userId ? String(m.userId) : '';
  if (!qq) return '<span class="ma-avatar-empty" title="没匹配到群成员，填群号拉一次">?</span>';
  // 走桥接的同源代理：CSP 是 default-src 'self'，直连 q1.qlogo.cn 会被浏览器拦。
  return '<span class="ma-avatar-wrap">'
    + '<img class="ma-avatar" alt="" loading="lazy" src="/api/avatar?qq=' + encodeURIComponent(qq) + '&s=100"'
    + ' onload="this.nextElementSibling.style.display=\'none\'" onerror="if(!this.dataset.r){this.dataset.r=\'1\';this.src=this.src+\'&r=\'+Date.now();}else{this.style.display=\'none\';}">'
    + '<span class="ma-avatar-empty" title="头像没取到">?</span>'
    + '</span>';
}
function filtered() {
  const q = String(document.getElementById('maSearch')?.value || '').trim().toLowerCase();
  const scope = currentScope();
  return state.list
    .map((x, i) => [x, i])
    .filter(([x]) => {
      const g = String(x.group || '');
      if (state.scope === 'global' && g) return false;
      if (state.scope === 'group' && (!scope || g !== scope)) return false;
      if (!q) return true;
      const m = memberMatch(x).member || {};
      return [x.name, x.alias, x.note, g, m.card, m.nickname, m.userId].join(' ').toLowerCase().includes(q);
    });
}
function rowHtml(x, idx, isDraft) {
  const edit = isDraft ? x : state.edits.get(aliasKey(x));
  const fields = edit || x;
  const { member: m, duplicate } = memberMatch({ ...x, name: fields.name });
  const qq = m && m.userId ? String(m.userId) : '';
  const hint = m ? (m.card && m.card !== x.name ? '群名片：' + m.card : (m.nickname && m.nickname !== x.name ? '昵称：' + m.nickname : '')) : '';
  const badge = duplicate > 1
    ? '<span class="ma-badge bad" title="群内多人同名，可用 QQ 号区分">重名 ×' + duplicate + '</span>'
    : (m ? '<span class="ma-badge ok">已匹配</span>' : '<span class="ma-badge">未匹配</span>');
  const attrs = isDraft ? ' data-draft="1"' : ' data-idx="' + idx + '"';
  return '<tr' + attrs + (isDraft ? ' class="ma-new"' : '') + '>'
    + '<td class="ma-cell-avatar">' + avatarHtml(m) + '</td>'
    + '<td data-label="名字"><input type="text" data-f="name" maxlength="40" value="' + esc(fields.name || '') + '"' + (hint ? ' title="' + esc(hint) + '"' : '')
    + (!x.group || x.group === currentScope() ? ' list="maMemberList"' : '') + ' placeholder="群名片、昵称或 QQ 号">' + badge + '</td>'
    + '<td class="ma-qq" data-label="QQ">' + (qq ? esc(qq) : '<span class="meta">—</span>') + '</td>'
    + '<td data-label="外号"><input type="text" data-f="alias" maxlength="40" value="' + esc(fields.alias || '') + '" placeholder="外号，多个用 / 分隔">'
      + (isDraft ? '' : '<div class="ma-tags">' + aliasTokens(x.alias).map((t) => '<button class="ma-tag" type="button" data-copy="' + esc(t) + '" title="点一下复制这个叫法">' + esc(t) + '</button>').join('') + '</div>')
      + '<span class="ma-scope' + (x.group ? ' grp' : '') + '">' + esc(scopeLabel(String(x.group || ''))) + '</span>'
    + (x.locked ? '<span class="ma-lock" title="锁定条目只能由控制台修改或删除">锁定</span>' : '') + '</td>'
    + '<td data-label="备注"><input type="text" data-f="note" maxlength="80" value="' + esc(fields.note || '') + '" placeholder="备注（谁指定的、怎么叫；最多 80 字）"></td>'
    + '<td class="meta" data-label="更新时间">' + (isDraft ? '新增' : edit ? '未保存' : fmtTime(x.at)) + '</td>'
    + '<td class="ma-cell-actions"><button class="small" data-act="save" type="button">保存</button>'
    + (isDraft ? ' <button class="small" data-act="cancel" type="button">取消</button>'
               : ' <button class="small" data-act="lock" type="button" title="锁定条目只能由控制台修改或删除">' + (x.locked ? '解锁' : '锁定') + '</button>'
                 + ' <button class="small danger" data-act="del" type="button">删除</button>') + '</td>'
    + '</tr>';
}
function render() {
  const el = box();
  if (!el) return;
  const rows = filtered();
  rows.sort((a, b) => state.sort === 'name'
    ? String(a[0].name || '').localeCompare(String(b[0].name || ''), 'zh')
    : (Number(b[0].at) || 0) - (Number(a[0].at) || 0));
  const parts = [];
  if (state.draft) parts.push(rowHtml(state.draft, -1, true));
  for (const [x, i] of rows) parts.push(rowHtml(x, i, false));
  el.innerHTML = parts.length ? parts.join('') : '<tr><td colspan="7" class="meta">' + (state.list.length ? '没有匹配的外号。' : '还没有外号，点「新增一条」开始。') + '</td></tr>';
  // 名字输入框挂 maMemberList：一点就能从拉到的群成员里挑，避免名字打错对不上。
  const dl = document.getElementById('maMemberList');
  if (dl) {
    const opts = [];
    const directory = state.groups.get(currentScope());
    for (const m of directory?.byId.values() || []) {
      const name = m.card || m.nickname || String(m.userId);
      const value = (directory.names.get(name.trim())?.size || 0) > 1 ? String(m.userId) : name;
      opts.push('<option value="' + esc(value) + '">' + esc(name + ' · ' + m.userId) + '</option>');
    }
    dl.innerHTML = opts.join('');
  }
  if (stat()) {
    const matched = state.list.filter((x) => memberMatch(x).member).length;
    const scopeNow = currentScope();
    const inScope = scopeNow ? state.list.filter((x) => String(x.group || '') === scopeNow).length : 0;
    const hints = [];
    if (state.list.length > 60) hints.push('提示词只带最近 60 条');
    if (state.list.length > 180) hints.push('接近 200 条上限，新增时优先清理最旧的未锁定条目');
    if (state.edits.size) hints.push(state.edits.size + ' 条未保存');
    const directory = state.groups.get(scopeNow);
    if (directory?.truncated) hints.push('成员仅返回 ' + directory.byId.size + ' / ' + directory.count + ' 人');
    stat().textContent = '共 ' + state.list.length + ' 条（全局 ' + state.list.filter((x) => !x.group).length + '）' + (scopeNow ? ' · 本群 ' + inScope : '') + (state.groups.size ? ' · 匹配 ' + matched + ' · 已缓存 ' + state.groups.size + ' 个群' : '') + (hints.length ? ' · ' + hints.join(' · ') : '');
    if (stat()) stat().style.color = state.list.length > 180 ? '#e03131' : '';
  }
}
function editingAliases() {
  const selected = document.activeElement;
  return state.draft || state.edits.size || (selected?.tagName === 'INPUT' && selected.closest('#section-member-aliases'));
}
async function load(silent, automatic = false) {
  const seq = ++loadSeq;
  try {
    const r = await api('/api/socialV2/alias', 'POST', { action: 'list' });
    if (seq !== loadSeq || (automatic && editingAliases())) return;
    if (!r || r.ok !== true) throw new Error(r?.error || '读取失败');
    state.list = Array.isArray(r.aliases) ? r.aliases : [];
    render();
    if (!silent) msg('');
  } catch (e) {
    if (seq === loadSeq) msg('× ' + (e?.message || e), true);
  }
}
// 她在 QQ 侧也会改这张表（2026-12-04 实测 14:45 就改过一次），所以进页面后每 20 秒轻量刷一次。
let autoTimer = null;
function ensureAutoRefresh() {
  if (autoTimer) return;
  autoTimer = setInterval(() => {
    const el = document.getElementById('section-member-aliases');
    if (!el || el.hidden || editingAliases()) return;
    void load(true, true);
  }, 20000);
}
function readRow(tr) {
  const val = (f) => String(tr.querySelector('[data-f="' + f + '"]')?.value ?? '');
  return { name: val('name'), alias: val('alias'), note: val('note') };
}
const saving = new Set();
async function saveRow(tr) {
  const item = Object.fromEntries(Object.entries(readRow(tr)).map(([key, value]) => [key, value.trim()]));
  if (!item.name || !item.alias) { msg('× 名字和外号都得填', true); return; }
  const isDraft = tr.dataset.draft === '1';
  const old = isDraft ? null : state.list[Number(tr.dataset.idx)];
  const original = isDraft ? state.draft : old;
  if (!original) return;
  const rowKey = isDraft ? '' : aliasKey(old);
  if (saving.has(rowKey)) return;
  saving.add(rowKey);
  const snapshot = isDraft ? state.draft : state.edits.get(rowKey);
  try {
    const payload = { ...item, group: String(original.group || '') };
    if (old && old.name !== item.name) {
      payload.action = 'rename';
      payload.previousName = old.name;
    }
    const r = await api('/api/socialV2/alias', 'POST', payload);
    if (!r || r.ok !== true) throw new Error(r?.error || '保存失败');
    const latest = isDraft ? state.draft : state.edits.get(rowKey);
    if (isDraft) {
      if (latest === snapshot) state.draft = null;
    } else {
      state.edits.delete(rowKey);
      if (latest && latest !== snapshot) state.edits.set(aliasKey(payload), latest);
    }
    msg('已保存：' + item.name + ' → ' + item.alias);
    await load(true);
  } catch (e) { msg('× ' + (e?.message || e), true); }
  finally { saving.delete(rowKey); }
}
async function lockRow(tr) {
  const x = state.list[Number(tr.dataset.idx)];
  if (!x) return;
  try {
    const r = await api('/api/socialV2/alias', 'POST', { action: 'lock', name: x.name, group: String(x.group || ''), locked: !x.locked });
    if (!r || r.ok !== true) throw new Error(r?.error || '锁定失败');
    msg((x.locked ? '已解锁：' : '已锁定（只允许控制台改删）：') + x.name);
    await load(true);
  } catch (e) { msg('× ' + (e?.message || e), true); }
}
async function delRow(tr) {
  const x = state.list[Number(tr.dataset.idx)];
  if (!x) return;
  if (!confirm('删除「' + x.name + ' → ' + x.alias + '」？')) return;
  try {
    const r = await api('/api/socialV2/alias', 'POST', { action: 'remove', name: x.name, group: String(x.group || '') });
    if (!r || r.ok !== true) throw new Error(r?.error || '删除失败');
    state.edits.delete(aliasKey(x));
    msg('已删除：' + x.name);
    await load(true);
  } catch (e) { msg('× ' + (e?.message || e), true); }
}
async function fetchMembers() {
  const gid = currentScope();
  if (!gid) { msg('× 先填正确的群号', true); return; }
  try { localStorage.setItem('maGroupId', gid); } catch (e) {}
  const seq = ++membersSeq;
  msg('正在拉群成员…');
  try {
    const r = await api('/api/socialV2/group-members?key=group:' + encodeURIComponent(gid) + '&all=1');
    if (seq !== membersSeq) return;
    if (!r || r.ok !== true) throw new Error(r?.error || '拉取失败');
    const directory = memberDirectory({ ...r, members: r.members || [] });
    state.groups.delete(gid);
    state.groups.set(gid, directory);
    if (state.groups.size > MAX_CACHED_GROUPS) state.groups.delete(state.groups.keys().next().value);
    saveCachedMembers();
    render();
    const count = directory.byId.size;
    msg('群 ' + gid + ' · 已读取 ' + count + (r.truncated ? ' / ' + r.count : '') + ' 位成员');
  } catch (e) { if (seq === membersSeq) msg('× ' + (e?.message || e), true); }
}
function wire() {
  const el = document.getElementById('section-member-aliases');
  if (!el || el.dataset.wired === '1') return;
  el.dataset.wired = '1';
  const gidInput = document.getElementById('maGroupId');
  try {
    const saved = localStorage.getItem('maGroupId');
    if (gidInput && saved) gidInput.value = saved;
  } catch (e) {}
  loadCachedMembers();
  document.getElementById('maFetchMembers')?.addEventListener('click', () => void fetchMembers());
  document.getElementById('maClearMembers')?.addEventListener('click', () => {
    state.groups.clear();
    try { localStorage.removeItem(CACHE_KEY); } catch (e) {}
    render();
    msg('已清除本机成员缓存');
  });
  document.getElementById('maReload')?.addEventListener('click', () => void load(false));
  ensureAutoRefresh();
  document.getElementById('maAdd')?.addEventListener('click', () => {
    const group = currentScope();
    if (!state.draft && group === null) { msg('× 请填写有效群号，或留空新增全局外号', true); return; }
    if (!state.draft) state.draft = { name: '', alias: '', note: '', group };
    render();
    box()?.querySelector('tr[data-draft="1"] input')?.focus();
  });
  document.getElementById('maSearch')?.addEventListener('input', () => render());
  const scopeSel = document.getElementById('maScope');
  if (scopeSel) { scopeSel.value = state.scope; scopeSel.addEventListener('change', (ev) => { state.scope = ev.target.value; render(); }); }
  document.getElementById('maGroupId')?.addEventListener('input', () => render());
  const sortSel = document.getElementById('maSort');
  if (sortSel) { sortSel.value = state.sort; sortSel.addEventListener('change', (ev) => { state.sort = ev.target.value; render(); }); }
  document.getElementById('maDownload')?.addEventListener('click', () => {
    try {
      const blob = new Blob([exportAliases(2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'member-aliases-' + new Date().toISOString().slice(0, 10) + '.json';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
      msg('已下载 ' + state.list.length + ' 条');
    } catch (e) { msg('× 下载失败：' + (e?.message || e), true); }
  });
  const fileInput = document.getElementById('maImportFile');
  document.getElementById('maImportBtn')?.addEventListener('click', () => fileInput?.click());
  fileInput?.addEventListener('change', async () => {
    const file = fileInput.files && fileInput.files[0];
    if (!file) return;
    fileInput.value = '';
    try {
      const text = await file.text();
      const data = JSON.parse(text);
      const rows = Array.isArray(data) ? data : (Array.isArray(data?.aliases) ? data.aliases : null);
      if (!rows) throw new Error('文件里没有 aliases 数组');
      if (!rows.length || rows.length > 200) throw new Error('文件须含 1 到 200 条外号');
      if (!confirm('导入 ' + rows.length + ' 条？将按名字和群号合并，并恢复文件中的锁定状态。')) return;
      const r = await api('/api/socialV2/alias', 'POST', { action: 'import', aliases: rows });
      if (!r?.ok) throw new Error(r?.error || '导入失败');
      msg('导入完成：成功 ' + r.imported + ' 条');
      await load(true);
    } catch (e) { msg('× 导入失败：' + (e?.message || e), true); }
  });
  document.getElementById('maCopy')?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(exportAliases(1));
      msg('已复制 ' + state.list.length + ' 条到剪贴板');
    } catch (e) { msg('× 复制失败：' + (e?.message || e), true); }
  });
  box()?.addEventListener('input', (ev) => {
    if (!ev.target.matches('input[data-f]')) return;
    const tr = ev.target.closest('tr');
    if (!tr) return;
    const fields = readRow(tr);
    if (tr.dataset.draft === '1' && state.draft) {
      state.draft = { ...state.draft, ...fields };
      return;
    }
    const row = state.list[Number(tr.dataset.idx)];
    if (!row) return;
    const edited = Object.entries(fields).some(([key, value]) => value !== String(row[key] || ''));
    if (edited) state.edits.set(aliasKey(row), fields);
    else state.edits.delete(aliasKey(row));
    tr.cells[5].textContent = edited ? '未保存' : fmtTime(row.at);
  });
  box()?.addEventListener('click', async (ev) => {
    const copyBtn = ev.target.closest('button[data-copy]');
    if (copyBtn) {
      const text = copyBtn.dataset.copy || '';
      try { await navigator.clipboard.writeText(text); msg('已复制叫法：' + text); } catch (e) { msg('× 复制失败：' + (e?.message || e), true); }
      return;
    }
    const btn = ev.target.closest('button[data-act]');
    if (!btn) return;
    const tr = btn.closest('tr');
    if (!tr) return;
    if (btn.dataset.act === 'save') void saveRow(tr);
    else if (btn.dataset.act === 'del') void delRow(tr);
    else if (btn.dataset.act === 'lock') void lockRow(tr);
    else if (btn.dataset.act === 'cancel') { state.draft = null; render(); }
  });
  box()?.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Enter') return;
    const tr = ev.target.closest('tr');
    if (tr) { ev.preventDefault(); void saveRow(tr); }
  });
}
function exportAliases(indent) {
  return JSON.stringify({ aliases: state.list.map((row) => ({ ...row, locked: row.locked === true })) }, null, indent);
}

function loadMemberAliases() {
  wire();
  return load(false);
}

export { loadMemberAliases };
