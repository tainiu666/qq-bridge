import { api } from './api.js';
import { refresh } from './overview.js';

// ── 人格管理 ────────────────────────────────────────────────────────────────
// 人格提示词 = roles/<名称>.md，桥接每条消息注入，保存即生效。
let roleEditorState = { mode: 'new', name: '' };
let roleCache = [];
let roleInjectMax = 6000;

function setRoleMsg(text, ok) {
  const el = document.getElementById('roleCreateMsg');
  el.textContent = text;
  el.className = ok === undefined ? 'meta' : (ok ? 'meta ok' : 'meta err');
}

function renderRoleEditor() {
  const editing = roleEditorState.mode === 'edit';
  document.getElementById('roleEditorMeta').textContent = editing
    ? `正在编辑「${roleEditorState.name}」：改完点「保存修改」；改名字会同时重命名文件。`
    : '当前是「新建」模式：填好名称与内容后点「新建人格」；名称与已有的人格同名则会改为保存修改。';
  document.getElementById('roleCreate').textContent = editing ? '保存修改' : '新建人格';
}

function roleEditorWarnings(text) {
  const value = String(text ?? '');
  const warns = [];
  if (value.length > roleInjectMax) warns.push(`超出注入上限：当前 ${value.length} 字符，只有前 ${roleInjectMax} 字符会进入提示词（多余 ${value.length - roleInjectMax} 字符不会生效）`);
  if (/\[SILENT\]|空格分隔|按空格|用空格|空格分句|空格代表|自动转发|回复会自动|输出\s*\[SILENT\]/i.test(value)) {
    warns.push('含旧版仿真专用指令（[SILENT] / 空格分句 / 自动转发），二代仿真下这些行会被自动过滤');
  }
  return warns;
}

function updateRoleEditorWarnings() {
  const warns = roleEditorWarnings(document.getElementById('newRoleContent').value);
  document.getElementById('roleEditorWarnings').textContent = warns.length ? '⚠️ ' + warns.join('；') : '';
}

async function openRoleForEdit(name) {
  setRoleMsg('读取中…');
  const res = await api('/api/roles/content?name=' + encodeURIComponent(name));
  if (!res.ok) { setRoleMsg(res.error || '读取失败', false); return; }
  document.getElementById('newRoleName').value = name;
  document.getElementById('newRoleContent').value = res.content;
  roleEditorState = { mode: 'edit', name };
  renderRoleEditor();
  updateRoleEditorWarnings();
  setRoleMsg(`已载入「${name}」（${res.chars} 字符）`, true);
}

function resetRoleForm() {
  document.getElementById('newRoleName').value = '';
  document.getElementById('newRoleContent').value = '';
  roleEditorState = { mode: 'new', name: '' };
  renderRoleEditor();
  updateRoleEditorWarnings();
  setRoleMsg('');
}

async function refreshRoles() {
  try {
    const r = await api('/api/roles');
    if (r.limits?.injectMaxChars) {
      roleInjectMax = Number(r.limits.injectMaxChars) || roleInjectMax;
      const input = document.getElementById('roleInjectMax');
      if (input && document.activeElement !== input) input.value = String(roleInjectMax);
    }
    const names = Array.isArray(r.roles) ? r.roles : [];
    roleCache = Array.isArray(r.summaries) && r.summaries.length === names.length
      ? r.summaries
      : names.map((name) => ({ name, chars: 0, bytes: 0, excerpt: '', truncated: false }));
    const box = document.getElementById('roleList');
    box.replaceChildren();
    if (!roleCache.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.innerHTML = '<strong>还没有人格</strong><p>在「编辑人格提示词」里填名称与内容，点「新建人格」创建第一个。</p>';
      box.appendChild(empty);
    }
    for (const role of roleCache) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'persona-item' + (role.name === r.current ? ' active' : '');
      item.setAttribute('aria-pressed', String(role.name === r.current));
      const head = document.createElement('span');
      head.className = 'persona-item-head';
      const title = document.createElement('strong');
      title.textContent = role.name;
      head.appendChild(title);
      if (role.name === r.current) {
        const badge = document.createElement('span');
        badge.className = 'persona-badge';
        badge.textContent = '启用中';
        head.appendChild(badge);
      }
      if (role.truncated) {
        const badge = document.createElement('span');
        badge.className = 'persona-badge warn';
        badge.textContent = `超出上限`;
        badge.title = `按模式筛选后仍有超出：二代 ${role.charsV2} 字符 / 一代 ${role.charsV1} 字符，上限 ${roleInjectMax}`;
        head.appendChild(badge);
      }
      if (role.hasModeTags) {
        const badge = document.createElement('span');
        badge.className = 'persona-badge';
        badge.textContent = '分代内容';
        badge.title = '该人格含 〔一代〕/〔二代〕 专属小节，只在对应仿真模式下注入';
        head.appendChild(badge);
      }
      const meta = document.createElement('small');
      const split = Number.isFinite(role.charsV1) && role.charsV1 !== role.charsV2;
      const injection = split
        ? `按模式注入：二代 ${role.injectedV2} / 一代 ${role.injectedV1} 字符`
        : `注入 ${role.injectedV2 ?? role.chars} 字符`;
      meta.textContent = `共 ${role.chars} 字符 · ${injection}${role.excerpt ? ' · ' + role.excerpt : ''}`;
      item.append(head, meta);
      item.addEventListener('click', () => openRoleForEdit(role.name));
      box.appendChild(item);
    }
    const hint = document.getElementById('roleListHint');
    if (hint) hint.textContent = roleCache.length ? `共 ${roleCache.length} 个 · 点任意一个载入编辑` : '';
    renderRoleEditor();
  } catch (error) {
    document.getElementById('roleList').textContent = '加载失败：' + (error?.message ?? error);
  }
}

// ── 仿真提示词（预设内置，需重启 DSH 生效）──────────────────────────────────
let simPromptOriginal = '';
let simPromptPreset = 'qq-chat-v2';

function setSimMsg(text, ok) {
  const el = document.getElementById('simPromptMsg');
  el.textContent = text;
  el.className = ok === undefined ? 'meta' : (ok ? 'meta ok' : 'meta err');
}

function setSimEditing(editing) {
  const area = document.getElementById('simPromptText');
  area.readOnly = !editing;
  area.classList.toggle('editing', editing);
  document.getElementById('simPromptEdit').disabled = editing;
  document.getElementById('simPromptSave').disabled = !editing;
  document.getElementById('simPromptCancel').disabled = !editing;
}

async function refreshSimPrompt() {
  simPromptPreset = document.getElementById('simPromptPreset').value || 'qq-chat-v2';
  setSimMsg('读取中…');
  try {
    const r = await api('/api/preset/sim-prompt?preset=' + encodeURIComponent(simPromptPreset));
    const area = document.getElementById('simPromptText');
    if (!r.ok) {
      area.value = '';
      setSimMsg(r.error || '读取失败', false);
      document.getElementById('simPromptStatus').textContent = '不可用';
      return;
    }
    simPromptOriginal = r.content;
    area.value = r.content;
    setSimEditing(false);
    setSimMsg('');
    const status = r.status || {};
    document.getElementById('simPromptStatus').textContent =
      `${status.label || simPromptPreset} · ${r.chars} 字符${status.installed ? ' · 已同步到 DSH' : ' · 尚未同步到 DSH'}`;
    document.getElementById('simPromptWarnings').textContent = (r.warnings || []).length
      ? '⚠️ ' + r.warnings.join('；') : '';
    document.getElementById('simPromptRestart').textContent =
      '改动写入该代预设的源文件并同步到 DSH 的 preset 目录；preset 由 DSH 在会话创建时装配，因此新会话会自动用新版，正在进行的 QQ 会话需重置该会话或重启 DSH。';
  } catch (error) {
    setSimMsg('读取失败：' + (error?.message ?? error), false);
  }
}

// ── DSH 模型与思考强度 ──────────────────────────────────────────────────────
function setModelBusy(busy) {
  document.getElementById('dshModelRefresh').disabled = busy;
  for (const key of ['dshModel', 'dshEffort']) {
    const select = document.getElementById(key + 'Select');
    select.disabled = busy || !select.options.length;
    document.getElementById(key + 'Save').disabled = busy || !select.value;
  }
}

async function refreshDshModel({ keepEffortStatus = false, keepModelStatus = false } = {}) {
  setModelBusy(true);
  try {
    const r = await api('/api/dsh/model');
    if (r.ok === false) throw new Error(r.error || '读取模型目录失败');
    document.getElementById('dshModelText').textContent = r.model || '-';
    document.getElementById('dshProviderText').textContent = r.provider || '-';
    // 【可选模型 2026-11-27】按 DSH 公布的目录渲染下拉，value 用 provider|||model 组合。
    const modelSelect = document.getElementById('dshModelSelect');
    modelSelect.replaceChildren();
    const groups = r.groups || [];
    for (const g of groups) {
      const og = document.createElement('optgroup');
      og.label = g.name || g.id;
      for (const m of (g.models || [])) {
        const el = document.createElement('option');
        el.value = `${g.id}|||${m.id}`;
        el.textContent = m.name || m.id;
        el.title = `${g.id}/${m.id}`;
        og.appendChild(el);
      }
      modelSelect.appendChild(og);
    }
    modelSelect.value = `${r.provider || ''}|||${r.model || ''}`;
    const totalModels = groups.reduce((n, g) => n + (g.models || []).length, 0);
    document.getElementById('dshModelNote').textContent = totalModels
      ? `可选 ${totalModels} 个模型，来自 ${groups.length} 个提供方。切换后下一条消息生效，只作用于 QQ 的私聊与群聊会话。`
      : '未能读取 DSH 模型目录，请检查 DSH 服务后点击“刷新列表”。';
    if (!keepModelStatus) document.getElementById('dshModelMsg').textContent = '';
    const select = document.getElementById('dshEffortSelect');
    const labels = r.labels || {};
    select.replaceChildren();
    for (const option of (r.options || [])) {
      const el = document.createElement('option');
      el.value = option;
      const info = labels[option] || {};
      const isDefault = option === (r.providerDefault || r.default);
      el.textContent = `${option}${isDefault ? '（默认）' : ''}`;
      if (info.description) el.title = info.description;
      select.appendChild(el);
    }
    select.value = r.reasoningEffort;
    const parts = [];
    if (!select.value && r.reasoningEffort) parts.push(`当前配置的 ${r.reasoningEffort} 不在可选档位中，请重新选择`);
    if (r.providerDefault) parts.push(`DSH 出厂默认是 ${r.providerDefault}`);
    parts.push(r.catalogSource === 'dsh' ? '档位取自 DSH 实际公布的能力' : '未能读取 DSH 能力，档位为内置清单');
    document.getElementById('dshEffortNote').textContent = parts.join('；') + '。';
    document.getElementById('dshEffortSideEffect').textContent = r.globalSideEffect
      ? '注意：切换会同时写入 DSH 的全局默认（~/.dsh/settings.yaml 的 agent-default-model），也就是 Web GUI 里新建会话的默认强度也会跟着变。'
      : '只作用于 QQ 的私聊与群聊会话：桥接设置完会话模型会把 DSH 全局默认还原，Web GUI 和其他会话的默认模型、默认强度不受影响。';
    if (!keepEffortStatus) document.getElementById('dshEffortMsg').textContent = '';
  } catch (error) {
    document.getElementById('dshModelNote').textContent = '读取失败：' + (error?.message ?? error) + '。请刷新列表重试。';
    for (const id of ['dshModelSelect', 'dshEffortSelect']) document.getElementById(id).replaceChildren();
  } finally {
    setModelBusy(false);
  }
}

document.getElementById('dshModelRefresh').addEventListener('click', () => refreshDshModel());
for (const key of ['dshModel', 'dshEffort']) {
  document.getElementById(key + 'Select').addEventListener('change', () => {
    document.getElementById(key + 'Msg').textContent = '';
    setModelBusy(false);
  });
}

document.getElementById('roleSet').addEventListener('click', async () => {
  const r = await api('/api/role', 'POST', { role: document.getElementById('roleInput').value.trim() });
  if (r.ok) refreshRoles(); else alert(r.error || '设置失败');
});
document.getElementById('roleClear').addEventListener('click', async () => { await api('/api/role', 'POST', { role: null }); refreshRoles(); refresh(); });
document.getElementById('roleCreate').addEventListener('click', async () => {
  const name = document.getElementById('newRoleName').value.trim();
  const content = document.getElementById('newRoleContent').value.trim();
  if (!name) { setRoleMsg('请先填人格名', false); return; }
  if (!content) { setRoleMsg('人格内容不能为空', false); return; }
  const editing = roleEditorState.mode === 'edit';
  const exists = roleCache.some((role) => role.name === name);
  const renaming = editing && roleEditorState.name !== name;
  const endpoint = renaming ? '/api/roles/rename' : editing || exists ? '/api/roles/update' : '/api/roles/create';
  const payload = renaming ? { from: roleEditorState.name, to: name, content } : { name, content };
  const r = await api(endpoint, 'POST', payload).catch(error => ({ ok: false, error: error.message }));
  setRoleMsg(r.ok ? `✅ 已保存「${name}」` : ('❌ ' + (r.error || '失败')), r.ok);
  if (r.ok) {
    roleEditorState = { mode: 'edit', name };
    document.getElementById('roleEditorWarnings').textContent = (r.warnings || []).length ? '⚠️ ' + r.warnings.join('；') : '';
    await refreshRoles();
  }
});
document.getElementById('roleDuplicate').addEventListener('click', async () => {
  const source = document.getElementById('newRoleName').value.trim();
  const content = document.getElementById('newRoleContent').value.trim();
  const target = (prompt('把当前内容另存为新的人格，名称：', source ? source + '-副本' : '') || '').trim();
  if (!target) return;
  const r = await api('/api/roles/create', 'POST', { name: target, content });
  if (!r.ok) { setRoleMsg('❌ ' + (r.error || '另存失败'), false); return; }
  document.getElementById('newRoleName').value = target;
  roleEditorState = { mode: 'edit', name: target };
  renderRoleEditor();
  setRoleMsg(`✅ 已另存为「${target}」`, true);
  refreshRoles();
});
document.getElementById('roleDelete').addEventListener('click', async () => {
  const name = document.getElementById('newRoleName').value.trim();
  if (!name) { setRoleMsg('请先选择或填写要删除的人格名', false); return; }
  if (!confirm(`确定删除人格「${name}」？该操作不可撤销（roles/${name}.md）。`)) return;
  const r = await api('/api/roles/delete', 'POST', { name });
  if (!r.ok) { setRoleMsg('❌ ' + (r.error || '删除失败'), false); return; }
  resetRoleForm();
  setRoleMsg(r.clearedCurrent ? `已删除「${name}」，并清除了当前启用的人格` : `已删除「${name}」`, true);
  refreshRoles();
  refresh();
});
document.getElementById('roleFormReset').addEventListener('click', () => resetRoleForm());
document.getElementById('newRoleContent').addEventListener('input', updateRoleEditorWarnings);

// ── 仿真提示词 ──────────────────────────────────────────────────────────────
document.getElementById('simPromptEdit').addEventListener('click', () => {
  setSimEditing(true);
  setSimMsg('编辑中：改完点「保存并同步到 DSH」。保存会先备份，并做 YAML 与安全不变量校验。');
});
document.getElementById('simPromptCancel').addEventListener('click', () => {
  document.getElementById('simPromptText').value = simPromptOriginal;
  setSimEditing(false);
  setSimMsg('已放弃修改');
});
document.getElementById('simPromptPreset').addEventListener('change', () => { refreshSimPrompt(); });
document.getElementById('simPromptSave').addEventListener('click', async () => {
  const content = document.getElementById('simPromptText').value;
  if (!confirm('保存会改写该代预设的源文件并同步到 DSH 的 preset 目录（新会话生效，进行中的会话需重置或重启 DSH）。确定继续？')) return;
  setSimMsg('保存中…');
  const r = await api('/api/preset/sim-prompt', 'POST', { preset: simPromptPreset, content });
  if (!r.ok) { setSimMsg('❌ ' + (r.error || '保存失败'), false); return; }
  if (r.unchanged) {
    simPromptOriginal = content;
    setSimEditing(false);
    setSimMsg('内容没有变化，未写入文件（避免无谓地重排预设格式）', true);
    return;
  }
  simPromptOriginal = content;
  setSimEditing(false);
  setSimMsg(`✅ 已保存${r.synced ? '并同步到 DSH' : ''}；重启 DSH 后生效`, true);
  document.getElementById('simPromptWarnings').textContent = (r.warnings || []).length ? '⚠️ ' + r.warnings.join('；') : '';
  document.getElementById('simPromptStatus').textContent = `${r.status?.label || simPromptPreset} · ${content.length} 字符 · 已保存，待重启 DSH`;
});
document.getElementById('simPromptRestore').addEventListener('click', async () => {
  if (!confirm('还原到该代预设上一次保存前的备份？当前改动会丢失（原文件会先自动备份）。')) return;
  const r = await api('/api/preset/sim-prompt/restore', 'POST', { preset: simPromptPreset });
  if (!r.ok) { setSimMsg('❌ ' + (r.error || '还原失败'), false); return; }
  setSimMsg(`✅ 已还原（${r.restoredFrom}）；重启 DSH 后生效`, true);
  refreshSimPrompt();
});

// ── 人格注入上限 ────────────────────────────────────────────────────────────
document.getElementById('roleInjectMaxSave').addEventListener('click', async () => {
  const msg = document.getElementById('roleInjectMaxMsg');
  const value = Number(document.getElementById('roleInjectMax').value);
  if (!Number.isFinite(value) || value < 1000 || value > 20000) { msg.textContent = '请输入 1000~20000 之间的整数'; msg.className = 'meta err'; return; }
  const r = await api('/api/roles/limit', 'POST', { maxInjectChars: value });
  msg.textContent = r.ok ? `✅ 已设为 ${r.maxInjectChars} 字符，下一条消息生效` : ('❌ ' + (r.error || '保存失败'));
  msg.className = r.ok ? 'meta ok' : 'meta err';
  if (r.ok) refreshRoles();
});

// ── DSH 模型切换 ────────────────────────────────────────────────────────────
document.getElementById('dshModelSave').addEventListener('click', async () => {
  const raw = document.getElementById('dshModelSelect').value || '';
  const sep = raw.indexOf('|||');
  const msg = document.getElementById('dshModelMsg');
  if (sep < 0) { msg.textContent = '请先选一个模型'; msg.className = 'meta err'; return; }
  const provider = raw.slice(0, sep);
  const model = raw.slice(sep + 3);
  msg.textContent = '切换中…';
  msg.className = 'meta';
  setModelBusy(true);
  const r = await api('/api/dsh/model', 'POST', { provider, model }).catch(error => ({ ok: false, error: error.message }));
  msg.textContent = r.ok
    ? `✅ 已切到 ${r.provider}/${r.model}，下一条消息生效；只改 QQ 会话，不影响 DSH 全局默认`
    : ('❌ ' + (r.error || '切换失败'));
  msg.className = r.ok ? 'meta ok' : 'meta err';
  if (r.ok) await refreshDshModel({ keepModelStatus: true });
  else setModelBusy(false);
});
// ── DSH 思考强度 ────────────────────────────────────────────────────────────
document.getElementById('dshEffortSave').addEventListener('click', async () => {
  const effort = document.getElementById('dshEffortSelect').value;
  const msg = document.getElementById('dshEffortMsg');
  msg.textContent = '保存中…';
  msg.className = 'meta';
  setModelBusy(true);
  const r = await api('/api/dsh/effort', 'POST', { reasoningEffort: effort }).catch(error => ({ ok: false, error: error.message }));
  msg.textContent = r.ok ? `✅ 已设为 ${r.reasoningEffort}，下一条消息生效（只作用于 QQ 会话）` : ('❌ ' + (r.error || '保存失败'));
  msg.className = r.ok ? 'meta ok' : 'meta err';
  if (r.ok) await refreshDshModel({ keepEffortStatus: true });
  else setModelBusy(false);
});

export { refreshRoles, refreshSimPrompt, refreshDshModel };
