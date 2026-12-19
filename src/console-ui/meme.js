import { api } from './api.js';

// ── 梗词库（2026-12-07 加）：只读本地 state/memewiki/memes.db ─────────────
const mwState = { q: '', limit: 50, offset: 0, total: 0, sequence: 0, editing: null };
const mwFields = { title: 'mwTitle', aliases: 'mwAliases', tags: 'mwTags', summary: 'mwSummary' };
function editMemeWiki(item) {
  mwState.editing = item;
  for (const [field, id] of Object.entries(mwFields)) document.getElementById(id).value = item?.[field] ?? '';
  document.getElementById('mwTitle').readOnly = !!item;
  document.getElementById('mwAdd').textContent = item ? '保存修改' : '写入词库';
  document.getElementById('mwCancelEdit').hidden = !item;
  if (item) document.getElementById('mwAliases').focus();
  mwSetMsg(item ? '正在编辑「' + item.title + '」' : '', true);
}
function mwEsc(s) {
  return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
  });
}
function mwSetMsg(text, ok) {
  const el = document.getElementById('mwMsg');
  if (!el) return;
  el.textContent = text || '';
  el.style.color = ok === false ? '#c0392b' : '';
}
async function refreshMemeWiki() {
  const sequence = ++mwState.sequence;
  const rows = document.getElementById('mwRows');
  if (rows) rows.innerHTML = '<tr><td colspan="5" class="meta">加载中…</td></tr>';
  try {
    const qs = new URLSearchParams({ q: mwState.q, limit: String(mwState.limit), offset: String(mwState.offset) });
    const r = await api('/api/memewiki?' + qs.toString());
    if (sequence !== mwState.sequence) return;
    if (!r || r.ok === false) throw new Error((r && r.error) || '加载失败');
    mwState.total = Number(r.total) || 0;
    const lastOffset = Math.max(0, Math.ceil(mwState.total / mwState.limit) - 1) * mwState.limit;
    if (mwState.offset > lastOffset) {
      mwState.offset = lastOffset;
      return refreshMemeWiki();
    }
    document.getElementById('mwPrev').disabled = mwState.offset === 0;
    document.getElementById('mwNext').disabled = mwState.offset >= lastOffset;
    const items = r.items || [];
    if (rows) {
      if (!items.length) {
        rows.innerHTML = '<tr><td colspan="5" class="meta">没有匹配的词条</td></tr>';
      } else {
        rows.innerHTML = items.map(function (it) {
          return '<tr><td>' + mwEsc(it.title) + '</td>'
            + '<td class="meta">' + mwEsc(String(it.summary || '').replace(/\s+/g, ' ').slice(0, 120)) + '</td>'
            + '<td class="meta">' + mwEsc(it.aliases || '') + '</td>'
            + '<td class="meta">' + mwEsc(it.tags || '') + '</td>'
            + '<td><button class="small" data-mw-edit>编辑</button> <button class="small" data-mw-del="' + mwEsc(it.title) + '">删</button></td></tr>';
        }).join('');
        rows.querySelectorAll('[data-mw-edit]').forEach((button, index) => {
          button.addEventListener('click', () => editMemeWiki(items[index]));
        });
        rows.querySelectorAll('[data-mw-del]').forEach(function (btn) {
          btn.addEventListener('click', async function () {
            const title = btn.dataset.mwDel;
            if (!confirm('确定从词库删除「' + title + '」？')) return;
            const r2 = await api('/api/memewiki', 'POST', { action: 'delete', title: title }).catch(error => ({ ok: false, error: error.message }));
            if (r2.ok && mwState.editing?.title === title) editMemeWiki(null);
            mwSetMsg(r2 && r2.ok ? '✅ 已删除' : ('❌ ' + ((r2 && r2.error) || '删除失败')), r2 && r2.ok);
            if (r2 && r2.ok) refreshMemeWiki();
          });
        });
      }
    }
    const countEl = document.getElementById('mwCount');
    if (countEl) countEl.textContent = '共 ' + mwState.total + ' 条' + (mwState.q ? '（关键词：' + mwState.q + '）' : '');
    const pageEl = document.getElementById('mwPage');
    if (pageEl) {
      const pages = Math.max(1, Math.ceil(mwState.total / mwState.limit));
      pageEl.textContent = '第 ' + (Math.floor(mwState.offset / mwState.limit) + 1) + ' / ' + pages + ' 页';
    }
  } catch (e) {
    if (sequence !== mwState.sequence) return;
    if (rows) rows.innerHTML = '<tr><td colspan="5" class="meta">加载失败：' + mwEsc(e && e.message) + '</td></tr>';
  }
}
async function loadMemeMiss() {
  const box = document.getElementById('mwMiss');
  if (!box) return;
  try {
    const r = await api('/api/memewiki/miss?days=14');
    const items = (r && r.items) || [];
    if (!items.length) { box.textContent = '最近 14 天没有查不到的记录（说明库够用）'; return; }
    box.innerHTML = items.map(function (it) {
      return '<button class="small" data-mw-miss="' + mwEsc(it.w) + '" style="margin:2px 4px 2px 0">'
        + mwEsc(it.w) + ' ×' + it.n + '</button>';
    }).join('');
    box.querySelectorAll('[data-mw-miss]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        const input = document.getElementById('mwTitle');
        if (mwState.editing) return mwSetMsg('请先保存或取消当前编辑', false);
        if (input) input.value = btn.dataset.mwMiss;
        mwSetMsg('已填入标题，补上摘要和别名再写入', true);
      });
    });
  } catch (e) {
    box.textContent = '缺口记录读取失败';
  }
}
function loadMemeWiki() {
  void refreshMemeWiki();
  void loadMemeMiss();
}
(function bindMemeWiki() {
  const btnSearch = document.getElementById('mwSearch');
  if (btnSearch) btnSearch.addEventListener('click', function () {
    const input = document.getElementById('mwQuery');
    mwState.q = input ? input.value.trim() : '';
    mwState.offset = 0;
    refreshMemeWiki();
  });
  const btnReset = document.getElementById('mwReset');
  if (btnReset) btnReset.addEventListener('click', function () {
    mwState.q = '';
    mwState.offset = 0;
    const input = document.getElementById('mwQuery');
    if (input) input.value = '';
    refreshMemeWiki();
  });
  const btnPrev = document.getElementById('mwPrev');
  if (btnPrev) btnPrev.addEventListener('click', function () {
    mwState.offset = Math.max(0, mwState.offset - mwState.limit);
    refreshMemeWiki();
  });
  const btnNext = document.getElementById('mwNext');
  if (btnNext) btnNext.addEventListener('click', function () {
    if (mwState.offset + mwState.limit < mwState.total) mwState.offset += mwState.limit;
    refreshMemeWiki();
  });
  const btnAdd = document.getElementById('mwAdd');
  document.getElementById('mwCancelEdit').addEventListener('click', () => editMemeWiki(null));
  if (btnAdd) btnAdd.addEventListener('click', async function () {
    const get = function (id) { const el = document.getElementById(id); return el ? el.value.trim() : ''; };
    const title = get('mwTitle');
    if (!title) { mwSetMsg('标题必填', false); return; }
    const editing = mwState.editing;
    const payload = { title };
    for (const [field, id] of Object.entries(mwFields)) {
      if (!editing || get(id) !== String(editing[field] ?? '').trim()) payload[field] = get(id);
    }
    if (editing) {
      if (Object.keys(payload).length === 1) return mwSetMsg('没有待保存的修改', true);
      if (!confirm('确定覆盖「' + title + '」中改动的字段？')) return;
      payload.overwrite = true;
      payload.action = 'update';
    }
    btnAdd.disabled = true;
    const result = await api('/api/memewiki', 'POST', payload).catch(error => ({ ok: false, error: error.message }));
    btnAdd.disabled = false;
    if (!result.ok) return mwSetMsg('❌ ' + (result.error || '写入失败'), false);
    if (!editing && result.existed) return mwSetMsg('已存在同名条目，请在列表中点「编辑」', false);
    if (editing === mwState.editing) editMemeWiki(null);
    mwSetMsg(editing ? '✅ 已保存修改' : '✅ 已写入', true);
    refreshMemeWiki();
  });
  const btnQuery = document.getElementById('mwQuery');
  if (btnQuery) btnQuery.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') { const b = document.getElementById('mwSearch'); if (b) b.click(); }
  });
})();

export { loadMemeWiki };
