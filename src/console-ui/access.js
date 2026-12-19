import { api, writeConsoleToken } from './api.js';
import { refresh } from './overview.js';

const whitelistFields = [
  ['wlGroups', 'allow', 'groups', '群白名单'], ['wlPrivate', 'allow', 'private', '私聊白名单'],
  ['dnGroups', 'deny', 'groups', '群黑名单'], ['dnPrivate', 'deny', 'private', '私聊黑名单']
];
let whitelistLoaded = false;
async function refreshWhitelist() {
  try {
    const w = await api('/api/whitelist');
    for (const [id, group, field] of whitelistFields) {
      const input = document.getElementById(id);
      input.defaultValue = input.value = w[group][field].join(', ');
    }
    const owner = document.getElementById('ownerQQ');
    owner.defaultValue = owner.value = String(w.ownerQQ ?? '');
    whitelistLoaded = true;
  } catch {
    whitelistLoaded = false;
  }
}

document.getElementById('wlSave').addEventListener('click', async () => {
  if (!whitelistLoaded) {
    await refreshWhitelist();
    alert(whitelistLoaded ? '已重新加载名单，请核对后保存。' : '无法读取当前名单，请检查连接后重试。');
    return;
  }
  const changes = { allow: {}, deny: {} };
  const cleared = [];
  let changed = false;
  for (const [id, group, field, label] of whitelistFields) {
    const input = document.getElementById(id);
    if (input.value !== input.defaultValue) changed = true;
    const tokens = input.value.trim().split(/[,，、;；\s]+/).filter(Boolean);
    const invalid = tokens.filter((v) => !/^\d+$/.test(v) || !Number.isSafeInteger(Number(v)) || Number(v) <= 0);
    if (invalid.length || (!tokens.length && input.value.trim())) {
      input.focus();
      alert(label + '含有无效号码：' + (invalid.join('、') || input.value) + '。请修正后再保存。');
      return;
    }
    if (!tokens.length && input.defaultValue) cleared.push(label);
    changes[group][field] = [...new Set(tokens.map(Number))];
  }
  const owner = document.getElementById('ownerQQ');
  changes.ownerQQ = owner.value.trim();
  if (!changed && owner.value === owner.defaultValue) { alert('名单没有改动'); return; }
  if (cleared.length && !confirm('确定清空' + cleared.join('、') + '？')) return;
  const button = document.getElementById('wlSave');
  button.disabled = true;
  try {
    const r = await api('/api/whitelist', 'POST', changes);
    if (!r.ok) throw new Error(r.error || '保存失败');
    await refreshWhitelist();
    refresh();
    alert('白名单已保存并生效');
  } catch (error) {
    alert('保存失败：' + error.message);
  } finally {
    button.disabled = false;
  }
});

function loadSecurity() {
  api('/api/security').then(r => {
    document.getElementById('secInterceptNotify').checked = r.security?.interceptNotify !== false;
    // state/ 的 ACL 是否收紧（Windows 上需要管理员权限，未提权时会失败）。
    // 明确警示 + 给出可复制的命令，而不是让用户以为已经安全。
    const warn = document.getElementById('stateDirWarn');
    const hardened = r.stateDir?.hardened;
    if (hardened === false) {
      document.getElementById('stateDirPath').textContent = r.stateDir?.path || 'state/';
      document.getElementById('stateDirCmd').textContent = r.stateDir?.manualCommand || '';
      warn.style.display = '';
    } else {
      warn.style.display = 'none';
    }
  }).catch(() => {});
}
document.getElementById('secSave').addEventListener('click', async () => {
  const r = await api('/api/security', 'POST', { interceptNotify: document.getElementById('secInterceptNotify').checked });
  const msg = document.getElementById('secMsg');
  msg.textContent = r.ok ? '✅ 已保存' : ('❌ ' + (r.error || '失败'));
  msg.className = r.ok ? 'meta ok' : 'meta err';
  if (r.ok) loadSecurity();
});
document.getElementById('stateDirReharden').addEventListener('click', async () => {
  const msg = document.getElementById('stateDirMsg');
  msg.textContent = '检测中…';
  const r = await api('/api/security', 'POST', { rehardenStateDir: true });
  msg.textContent = r.hardened === true ? '✅ 权限已收紧' : '❌ 仍未收紧（改 ACL 需要管理员权限；请按上面两种做法之一操作后复检）';
  msg.className = r.hardened === true ? 'meta ok' : 'meta err';
  loadSecurity();
});

async function changeConsoleToken(generate) {
  const input = document.getElementById('consoleTokenInput');
  const msg = document.getElementById('consoleTokenMsg');
  const token = generate ? '' : input.value.trim();
  if (!generate && token && token.length < 16) {
    msg.textContent = '❌ 令牌至少需要 16 位';
    msg.className = 'meta err';
    return;
  }
  const r = await api('/api/console/token', 'POST', { token });
  if (!r.ok) {
    msg.textContent = '❌ ' + (r.error || '修改失败');
    msg.className = 'meta err';
    return;
  }
  // 保存到 localStorage，当前页面继续使用新令牌
  writeConsoleToken(r.token);
  input.value = r.token;
  msg.textContent = r.generated ? '已生成随机令牌，当前页面已自动使用。可点击显示后复制。' : '已保存新令牌';
  msg.className = 'meta ok';
}
document.getElementById('consoleTokenSave').addEventListener('click', () => changeConsoleToken(false));
document.getElementById('consoleTokenRandom').addEventListener('click', () => changeConsoleToken(true));

const tokenToggle = document.createElement('button');
tokenToggle.id = 'consoleTokenToggle'; tokenToggle.className = 'small'; tokenToggle.textContent = '显示令牌'; tokenToggle.type = 'button'; tokenToggle.setAttribute('aria-pressed','false');
tokenToggle.addEventListener('click', () => {
  const input = document.getElementById('consoleTokenInput');
  const visible = input.type === 'password';
  input.type = visible ? 'text' : 'password';
  tokenToggle.textContent = visible ? '隐藏令牌' : '显示令牌';
  tokenToggle.setAttribute('aria-pressed',String(visible));
});
document.getElementById('consoleTokenInput').after(tokenToggle);

export { refreshWhitelist, loadSecurity };
