import { api } from './api.js';
import { esc } from './display.js';

function v2MemorySlot() {
  const sel = document.getElementById('v2MemoryScope');
  const v = sel ? String(sel.value || 'guest') : 'guest';
  return (v === 'owner' || v === 'all') ? v : 'guest';
}
function renderV2Memory(data) {
  const box = document.getElementById('v2MemoryOutput');
  if (!data || !data.ok) {
    box.innerHTML = '<span class="meta">加载失败</span>';
    return;
  }
  const slot = String(data.scope || v2MemorySlot());
  if (slot === 'all') {
    const rawAll = data.raw && typeof data.raw === 'object' ? data.raw : {};
    box.innerHTML = '<div style="padding:8px">'
      + renderMemoryBucketHtml('🧑‍💼 管理员记忆（owner 槽）', rawAll.owner, 'owner', true)
      + renderMemoryBucketHtml('👥 群友记忆（guest 槽）', rawAll.guest, 'guest', true)
      + '<div class="meta">「两槽都看」是只读预览，要改内容请先在上面切到具体某一槽。</div></div>';
    return;
  }
  const title = slot === 'owner' ? '🧑‍💼 管理员记忆（owner 槽）' : '👥 群友记忆（guest 槽）';
  box.innerHTML = '<div style="padding:8px">' + renderMemoryBucketHtml(title, data.raw, slot, false) + '</div>';
}
function renderMemoryBucketHtml(title, rawInput, slotName, readOnly) {
  const raw = rawInput && typeof rawInput === 'object' ? rawInput : {};
  const topics = Array.isArray(raw.activeTopics) ? raw.activeTopics : [];
  const thoughts = Array.isArray(raw.pendingThoughts) ? raw.pendingThoughts : [];
  const impressions = raw.memberImpressions && typeof raw.memberImpressions === 'object' ? raw.memberImpressions : {};
  let html = '<div class="memory-bucket" data-scope="' + esc(String(slotName)) + '"' + (readOnly ? ' data-readonly="1"' : '')
    + '><div style="font-weight:700;margin:0 0 6px">' + esc(title) + '</div>'
    + '<div class="meta">槽：' + esc(String(slotName)) + (readOnly ? '（只读）' : '（可编辑）') + '</div>';
  html += '<div class="memory-section"><b>进行中的话题</b> <button class="small" data-action="clear" data-cat="activeTopic">清空</button>';
  if (!topics.length) html += '<div class="meta">（空）</div>';
  for (const t of topics) {
    const text = esc(String(t?.text || ''));
    const extra = t?.pendingQuestion ? `；待追问：${esc(String(t.pendingQuestion))}` : '';
    html += `<div style="margin:4px 0">📌 ${text}${extra} <button class="small" data-action="edit" data-cat="activeTopic" data-content="${esc(String(t?.text || ''))}">编辑</button> <button class="small" data-action="remove" data-cat="activeTopic" data-content="${esc(String(t?.text || ''))}">删除</button></div>`;
  }
  html += '</div>';
  html += '<div class="memory-section"><b>你想说但还没说的</b> <button class="small" data-action="clear" data-cat="pendingThought">清空</button>';
  if (!thoughts.length) html += '<div class="meta">（空）</div>';
  for (const t of thoughts) {
    html += `<div style="margin:4px 0">💭 ${esc(String(t?.text || ''))}${t?.motivation ? `（${esc(String(t.motivation))}）` : ''} <button class="small" data-action="edit" data-cat="pendingThought" data-content="${esc(String(t?.text || ''))}">编辑</button> <button class="small" data-action="remove" data-cat="pendingThought" data-content="${esc(String(t?.text || ''))}">删除</button></div>`;
  }
  html += '</div>';
  html += '<div class="memory-section"><b>对群友的印象</b> <button class="small" data-action="clear" data-cat="memberImpression">清空</button>';
  const names = Object.keys(impressions);
  if (!names.length) html += '<div class="meta">（空）</div>';
  for (const name of names) {
    const im = impressions[name] || {};
    const traits = Array.isArray(im.traits) ? im.traits : [];
    html += `<div style="margin:4px 0">👤 ${esc(name)}：${traits.length ? esc(traits.join('、')) : '暂无记录'}（互动 ${Number(im.interactionCount) || 0} 次） <button class="small" data-action="edit" data-cat="memberImpression" data-target="${esc(name)}" data-traits="${esc(traits.join(', '))}">编辑</button> <button class="small" data-action="remove" data-cat="memberImpression" data-target="${esc(name)}">删除</button></div>`;
  }
  html += '</div></div>';
  // 「两槽都看」是纯预览：把编辑/删除/清空按钮整段摘掉，避免点了没反应还得看提示。
  if (readOnly) html = html.replace(/ ?<button class="small" data-action[^>]*>[^<]*<\/button>/g, '');
  return html;
}
function loadV2Memory() {
  const key = document.getElementById('v2MemoryKey').value.trim();
  const msg = document.getElementById('v2MemoryMsg');
  if (!key) { msg.textContent = '请输入会话 key'; msg.className = 'meta err'; return; }
  // 没手动选过槽就按 key 自动挑：私聊的记忆落在管理员槽，群聊落在群友槽。
  const sel = document.getElementById('v2MemoryScope');
  if (sel && !sel.dataset.manual) sel.value = key.startsWith('private:') ? 'owner' : 'guest';
  msg.textContent = '加载中…';
  msg.className = 'meta';
  const scope = v2MemorySlot();
  return api('/api/socialV2/memory?key=' + encodeURIComponent(key) + '&scope=' + encodeURIComponent(scope))
    .then(r => {
      renderV2Memory(r);
      msg.textContent = r.ok ? '✅ 已加载' : ('❌ ' + (r.error || '失败'));
      msg.className = r.ok ? 'meta ok' : 'meta err';
    })
    .catch(e => {
      msg.textContent = '❌ ' + (e.message || e);
      msg.className = 'meta err';
    });
}
document.getElementById('v2MemoryLoad').addEventListener('click', loadV2Memory);
document.getElementById('v2MemoryScope').addEventListener('change', () => {
  const sel = document.getElementById('v2MemoryScope');
  if (sel) sel.dataset.manual = '1'; // 手动选过就尊重你的选择，不再按 key 自动改
  const key = document.getElementById('v2MemoryKey').value.trim();
  if (key) loadV2Memory();
});
document.getElementById('v2MemoryClearAll').addEventListener('click', async () => {
  const key = document.getElementById('v2MemoryKey').value.trim();
  const msg = document.getElementById('v2MemoryMsg');
  if (!key) { msg.textContent = '请输入会话 key'; msg.className = 'meta err'; return; }
  const scope = v2MemorySlot();
  if (!confirm(scope === 'all' ? '确定清空该会话【两槽全部】轻量记忆？' : ('确定清空该会话【' + (scope === 'owner' ? '管理员' : '群友') + '槽】轻量记忆？'))) return;
  const r = await api('/api/socialV2/memory-clear', 'POST', { key, category: '', scope });
  msg.textContent = r.ok ? ('✅ 已清空' + (scope === 'all' ? '两槽全部记忆' : (scope === 'owner' ? '管理员槽记忆' : '群友槽记忆'))) : ('❌ ' + (r.error || '失败'));
  msg.className = r.ok ? 'meta ok' : 'meta err';
  if (r.ok) loadV2Memory();
});
document.getElementById('v2MemoryOutput').addEventListener('click', async (ev) => {
  const btn = ev.target.closest('button[data-action]');
  if (!btn) return;
  const key = document.getElementById('v2MemoryKey').value.trim();
  const msg = document.getElementById('v2MemoryMsg');
  if (!key) { msg.textContent = '请输入会话 key'; msg.className = 'meta err'; return; }
  const cat = btn.dataset.cat;
  const action = btn.dataset.action;
  const holder = btn.closest('[data-scope]');
  if (holder && holder.dataset.readonly === '1') {
    msg.textContent = '「两槽都看」是只读的，请先切到具体某一槽再改';
    msg.className = 'meta err';
    return;
  }
  const scope = holder ? String(holder.dataset.scope || 'guest') : v2MemorySlot();
  let r;
  if (action === 'clear') {
    r = await api('/api/socialV2/memory-clear', 'POST', { key, category: cat, scope });
  } else if (action === 'edit') {
    let newContent;
    let newExtra = {};
    if (cat === 'memberImpression') {
      const input = prompt(`编辑对 ${btn.dataset.target} 的印象特质（逗号分隔）：`, btn.dataset.traits || '');
      if (input === null) return;
      newContent = input;
    } else {
      const input = prompt(`编辑${cat === 'activeTopic' ? '话题' : '想法'}内容：`, btn.dataset.content || '');
      if (input === null) return;
      newContent = input;
    }
    r = await api('/api/socialV2/memory-update', 'POST', { key, category: cat, oldContent: btn.dataset.content || '', target: btn.dataset.target || '', newContent, newExtra, scope });
  } else {
    r = await api('/api/socialV2/memory-remove', 'POST', { key, category: cat, content: btn.dataset.content || '', target: btn.dataset.target || '', scope });
  }
  msg.textContent = r.ok ? '✅ 已更新' : ('❌ ' + (r.error || '失败'));
  msg.className = r.ok ? 'meta ok' : 'meta err';
  if (r.ok) loadV2Memory();
});

function formatWakeStatus(r) {
  if (!r || !r.ok) return '<span class="meta">加载失败</span>';
  const wc = r.wakeConfig || {};
  const lines = [];
  const mode = wc.mode === 'active' ? '活跃（任何消息都会唤醒）' : (wc.mode === 'diving' ? '潜水' : (wc.mode || '未知'));
  lines.push(`<div><b>模式：</b>${esc(mode)}</div>`);
  lines.push(`<div><b>无限期：</b>${wc.infinite ? '是' : '否'}</div>`);
  const safety = r.wakeSafety || {};
  const badge = safety.guaranteed ? '🟢 已保证' : '🔴 无保证';
  lines.push(`<div><b>唤醒保证：</b>${badge}${safety.stale ? '（配置较旧，未确认）' : ''}</div>`);
  let next = '';
  if (wc.mode === 'active' || wc.triggers?.anyMessage) {
    next = '任何新消息都会唤醒';
  } else if (wc.sleepUntil) {
    const until = new Date(wc.sleepUntil).getTime();
    const remain = until - Date.now();
    if (!Number.isFinite(remain)) next = '时间格式无效';
    else if (remain > 0) next = `约 ${Math.max(1, Math.round(remain / 1000))} 秒后（${new Date(wc.sleepUntil).toLocaleString()}）`;
    else next = '已到期，等待下一次唤醒';
  } else if (wc.infinite) {
    next = '无限期潜水，等待指定条件';
  } else {
    next = '未设置时间';
  }
  lines.push(`<div><b>下次唤醒：</b>${esc(next)}</div>`);
  const tr = wc.triggers || {};
  const conds = [];
  if (tr.atMention) conds.push('@');
  if (tr.nameMention) conds.push('名字');
  if (Array.isArray(tr.keywords) && tr.keywords.length) conds.push('关键词：' + tr.keywords.join('、'));
  if (Array.isArray(tr.speakerIds) && tr.speakerIds.length) conds.push('指定成员：' + tr.speakerIds.join('、'));
  if (tr.question) conds.push('提问');
  if (tr.poke) conds.push('拍一拍');
  if (tr.anyMessage) conds.push('任何消息');
  if (Number(tr.probability) > 0) conds.push('普通消息概率 ' + Number(tr.probability));
  lines.push(`<div><b>提前唤醒条件：</b>${conds.length ? esc(conds.join('；')) : '（无）'}</div>`);
  lines.push(`<div><b>最近唤醒原因：</b>${esc(r.lastWakeReason || '-')}</div>`);
  lines.push(`<div><b>唤醒次数：</b>${Number(wc.wakeCount) || 0}</div>`);
  if (wc.confirmedAt) {
    const ago = Math.max(0, Math.round((Date.now() - wc.confirmedAt) / 60000));
    lines.push(`<div><b>配置确认：</b>${ago} 分钟前（${esc(wc.confirmedBy || 'unknown')}）</div>`);
  }
  if (r.lastAiReplyAt) {
    const ago = Math.max(0, Math.round((Date.now() - r.lastAiReplyAt) / 60000));
    lines.push(`<div><b>上次发言：</b>${ago} 分钟前</div>`);
  }
  lines.push(`<div><b>未读：</b>${Number(r.unreadCount) || 0} 条</div>`);
  return '<div style="padding:8px">' + lines.join('') + '</div>';
}
function loadV2WakeStatus() {
  const key = document.getElementById('v2WakeKey').value.trim();
  const msg = document.getElementById('v2WakeStatusMsg');
  if (!key) { msg.textContent = '请输入会话 key'; msg.className = 'meta err'; return; }
  msg.textContent = '加载中…';
  msg.className = 'meta';
  return api('/api/socialV2/state?key=' + encodeURIComponent(key))
    .then(r => {
      document.getElementById('v2WakeStatusOutput').innerHTML = formatWakeStatus(r);
      msg.textContent = r.ok ? '✅ 已加载' : ('❌ ' + (r.error || '失败'));
      msg.className = r.ok ? 'meta ok' : 'meta err';
    })
    .catch(e => {
      msg.textContent = '❌ ' + (e.message || e);
      msg.className = 'meta err';
    });
}
document.getElementById('v2WakeStatusLoad').addEventListener('click', loadV2WakeStatus);

// ── 初始提示词（每个会话一份，只在 AI 首次唤醒时注入一次） ────────────────────
const v2InitPromptTextEl = document.getElementById('v2InitPromptText');
function v2InitPromptKeyValue() { return document.getElementById('v2InitPromptKey').value.trim(); }
function setV2InitPromptMsg(text, kind) {
  const msg = document.getElementById('v2InitPromptMsg');
  msg.textContent = text;
  msg.className = 'meta' + (kind ? ' ' + kind : '');
}
function updateV2InitPromptCount() {
  document.getElementById('v2InitPromptCount').textContent = String(v2InitPromptTextEl.value.length);
}
function applyV2InitPromptMax(maxChars) {
  const max = Math.round(Number(maxChars));
  if (!Number.isFinite(max) || max <= 0) return;
  document.getElementById('v2InitPromptMax').textContent = String(max);
  v2InitPromptTextEl.maxLength = max;
}
function renderV2InitPromptEntries(entries) {
  const box = document.getElementById('v2InitPromptList');
  if (!Array.isArray(entries) || !entries.length) { box.textContent = '（还没有任何会话设置初始提示词）'; return; }
  box.innerHTML = entries.map((e) => {
    const when = Number(e.updatedAt) > 0 ? new Date(Number(e.updatedAt)).toLocaleString() : '未知时间';
    return `<div style="margin:3px 0"><code>${esc(e.key)}</code> · ${Number(e.chars) || 0} 字符 · ${esc(when)} <button class="small" data-init-prompt-key="${esc(e.key)}">编辑</button></div>`;
  }).join('');
}
const promptDrafts = new Map();
const promptWrites = new Map();
let promptLoadVersion = 0;
let editablePromptKey = '';
function setPromptEditable(key) {
  editablePromptKey = key;
  v2InitPromptTextEl.disabled = !key;
  const save = document.getElementById('v2InitPromptSave');
  save.disabled = !key;
  save.textContent = key ? '保存到 ' + key : '保存';
  document.getElementById('v2InitPromptClear').disabled = !key;
}
function resetPromptView() {
  ++promptLoadVersion;
  setPromptEditable('');
  v2InitPromptTextEl.value = '';
  updateV2InitPromptCount();
  setV2InitPromptMsg('');
}
async function loadV2InitialPrompt() {
  const key = v2InitPromptKeyValue();
  resetPromptView();
  const version = promptLoadVersion;
  setV2InitPromptMsg('加载中…');
  try {
    if (promptWrites.has(key)) await promptWrites.get(key);
    if (version !== promptLoadVersion) return;
    const r = await api('/api/socialV2/initial-prompt' + (key ? '?key=' + encodeURIComponent(key) : ''));
    if (version !== promptLoadVersion || key !== v2InitPromptKeyValue()) return;
    if (!r.ok) throw new Error(r.error || '加载失败');
    applyV2InitPromptMax(r.maxChars);
    if (!key) {
      renderV2InitPromptEntries(r.entries);
      setV2InitPromptMsg('共 ' + (r.entries || []).length + ' 条');
      return;
    }
    const hasDraft = promptDrafts.has(key);
    v2InitPromptTextEl.value = hasDraft ? promptDrafts.get(key) : (r.text || '');
    updateV2InitPromptCount();
    document.getElementById('v2InitPromptList').textContent = r.exists ? '该会话已有初始提示词。' : '该会话还没有初始提示词。';
    if (r.writable === false) { setV2InitPromptMsg('文件只读', 'err'); return; }
    setPromptEditable(key);
    setV2InitPromptMsg(hasDraft ? '已恢复此会话的未保存草稿' : '已加载 ' + key);
  } catch (e) {
    if (version === promptLoadVersion) setV2InitPromptMsg('加载失败：' + (e.message || e), 'err');
  }
}
async function saveV2InitialPrompt(remove = false) {
  const key = editablePromptKey;
  if (!key || key !== v2InitPromptKeyValue() || promptWrites.has(key)) return;
  const text = v2InitPromptTextEl.value;
  if ((remove || !text.trim()) && !confirm('确定删除 ' + key + ' 的初始提示词？')) return;
  const version = promptLoadVersion;
  setPromptEditable('');
  setV2InitPromptMsg('保存中…');
  const write = (async () => {
    try {
      const body = remove ? { key, delete: true } : { key, text };
      const r = await api('/api/socialV2/initial-prompt', 'POST', body);
      if (!r.ok) throw new Error(r.error || '保存失败');
      promptDrafts.delete(key);
      if (version !== promptLoadVersion) return;
      if (remove || r.deleted) {
        v2InitPromptTextEl.value = '';
        updateV2InitPromptCount();
      }
      document.getElementById('v2InitPromptList').textContent = remove || r.deleted ? '该会话还没有初始提示词。' : '该会话已有初始提示词。';
      setV2InitPromptMsg((remove || r.deleted ? '已删除 ' : '已保存到 ') + key, 'ok');
    } catch (e) {
      if (version === promptLoadVersion) setV2InitPromptMsg('保存失败：' + (e.message || e), 'err');
    } finally {
      if (version === promptLoadVersion) setPromptEditable(key);
    }
  })();
  promptWrites.set(key, write);
  try { await write; } finally { promptWrites.delete(key); }
}
setPromptEditable('');
document.getElementById('v2InitPromptKey').addEventListener('input', resetPromptView);
document.getElementById('v2InitPromptKey').addEventListener('change', loadV2InitialPrompt);
document.getElementById('v2InitPromptLoad').addEventListener('click', loadV2InitialPrompt);
document.getElementById('v2InitPromptSave').addEventListener('click', () => saveV2InitialPrompt());
document.getElementById('v2InitPromptClear').addEventListener('click', () => saveV2InitialPrompt(true));
v2InitPromptTextEl.addEventListener('input', () => {
  if (editablePromptKey) promptDrafts.set(editablePromptKey, v2InitPromptTextEl.value);
  updateV2InitPromptCount();
});
document.getElementById('v2InitPromptList').addEventListener('click', (ev) => {
  const btn = ev.target.closest('button[data-init-prompt-key]');
  if (!btn) return;
  document.getElementById('v2InitPromptKey').value = btn.dataset.initPromptKey || '';
  loadV2InitialPrompt();
});

async function loadV2SessionOptions() {
  const sel = document.getElementById('v2SessionSelect');
  const prev = sel.value;
  try {
    const r = await api('/api/status');
    const groups = Array.isArray(r.allowGroups) ? r.allowGroups : [];
    const privates = Array.isArray(r.allowPrivate) ? r.allowPrivate : [];
    const options = [{ value: '', label: '选择白名单群/私聊…' }];
    for (const g of groups) options.push({ value: 'group:' + g, label: '群 ' + g });
    for (const p of privates) options.push({ value: 'private:' + p, label: '私聊 ' + p });
    sel.innerHTML = options.map((o) => `<option value="${esc(o.value)}">${esc(o.label)}</option>`).join('');
    if (prev && options.some((o) => o.value === prev)) sel.value = prev;
  } catch (e) {
    sel.innerHTML = '<option value="">无法加载白名单</option>';
  }
}
document.getElementById('v2SessionRefresh').addEventListener('click', loadV2SessionOptions);
document.getElementById('v2SessionSelect').addEventListener('change', (ev) => {
  const key = ev.target.value;
  if (!key) return;
  document.getElementById('v2StateKey').value = key;
  document.getElementById('v2MemoryKey').value = key;
  document.getElementById('v2WakeKey').value = key;
  document.getElementById('v2InitPromptKey').value = key;
  loadV2InitialPrompt();
});

export { loadV2SessionOptions };
