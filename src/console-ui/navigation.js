import { focusSession, refreshSessions, refreshPending } from './sessions.js';
import { loadVoiceLibrary } from './voice.js';
import { openEmotionCenter } from './relations.js';
import { refreshV2Activity } from './social-config.js';
import { setSlangTab, refreshSlang } from './slang.js';
import { refreshUsageChart, refreshUsage, refreshUsageRecent } from './usage.js';
import { loadRawConfig } from './raw-config.js';
import { loadMemberAliases } from './aliases.js';
import { loadLoraRoles } from './lora.js';
import { loadMemeWiki } from './meme.js';
import { openDeliveries } from './deliveries.js';

// Presentation layer: keep every existing control mounted so drafts and API contracts survive navigation.
const consolePages = {
  overview: ['运行总览', '让每一次连接，都自然发生。', '掌握桥接状态，轻松管理你的 QQ 智能伙伴。'],
  sessions: ['会话与审批', '让每一段对话，都有迹可循。', '查看 QQ 与 DSH 的会话映射，以及等待你回复的审批和提问。'],
  persona: ['人格与角色', '给你的伙伴，一点独特个性。', '选择已有角色，或用自己的语言写下新的性格与表达方式。'],
  emotion: ['情绪中心', '情绪中心', '查看群聊心情和成员关系，回放互动，调整大肥鱼的反应。'],
  'social-v2': ['二代仿真', '自主参与，恰到好处。', '管理 AI 的工具、唤醒与发言节奏。展开需要调整的分组，修改后保存参数。'],
  slang: ['黑话词库', '读懂群聊里的，言外之意。', '从候选到确认，让 AI 逐渐熟悉大家的表达习惯。'],
  memewiki: ['梗词库', '每个梗，都有出处。', '本地 SQLite 词库（state/memewiki/memes.db）：搜索、新增、改别名，另附「她查不到的词」补库清单。'],
  'member-aliases': ['群友外号', '听见外号，就知道是谁。', '维护群友外号对照表：填名字加外号与备注，保存后立刻生效。'],
  'lora-roles': ['LoRA 角色表', '每个角色，都有自己的触发词。', '按角色分组查看已装 LoRA：中文名、触发词、底座、大小与同角色多版本建议，点触发词即可复制。'],
  usage: ['令牌与花费', '每一次思考，都算得清楚。', '实时查看 AI 的 token 消耗与花费，可下钻到每个群、每个好友、每一轮对话。'],
  access: ['访问与安全', '明确边界，安心连接。', '管理允许对话的对象、管理员权限与控制台访问凭证。'],
  operations: ['调试与运维', '让桥接，始终井然有序。', '测试消息、引导 AI，或维护桥接进程与会话工作区。'],
  'raw-config': ['全部设置', '编辑 config.json', '保存后会生成备份，并提示哪些字段需要重启桥接。'],
  reference: ['工具参考', '每一种能力，都清晰可见。', '查看桥接提供给 DSH 的 MCP 工具与用途。']
};
let currentConsolePage = 'overview';

function setConsolePage(page, { updateHash = true, focus = false, target = '', deliveryFilter } = {}) {
  if (!Object.hasOwn(consolePages, page)) page = 'overview';
  currentConsolePage = page;
  document.querySelectorAll('[data-page]').forEach(el => { el.hidden = el.dataset.page !== page; });
  document.querySelectorAll('#mainNav [data-view]').forEach(button => {
    const selected = button.dataset.view === page;
    button.classList.toggle('active', selected);
    if (selected) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
  document.getElementById('breadcrumbPage').textContent = consolePages[page][0];
  // 标题用真实页面名；那句诗意文案降为副标题，避免「标题不是页面名」。
  document.getElementById('pageTitle').textContent = consolePages[page][0];
  document.getElementById('pageDescription').textContent = consolePages[page][2];
  document.title = consolePages[page][0] + ' · QQ 桥接控制台';
  // 全部设置：进入这一页时重新读一次磁盘，避免看到过期内容。
  if (page === 'raw-config') void loadRawConfig();
  if (page === 'lora-roles') void loadLoraRoles();
  if (page === 'member-aliases') void loadMemberAliases();
  if (page === 'memewiki') loadMemeWiki();
  if (updateHash && location.hash !== '#' + page) history.pushState({}, '', '#' + page);
  closeConsoleSearch();
  // 语音库按需加载：进入二代仿真页时才探测（避免每次开控制台都压网关）。
  if (page === 'social-v2') {
    void loadVoiceLibrary();

  }
  if (page === 'emotion') void openEmotionCenter();
  renderNavAll();
  void refreshPageData(page, deliveryFilter);
  if (focus) {
    document.getElementById('mainContent').focus({ preventScroll: true });
    document.getElementById(target || 'mainContent')?.scrollIntoView({ block: 'start', behavior: 'instant' });
  }
}
// 侧栏「全部页面」：保留原有分组，只额外给一个能直达任意页的入口，并标出当前位置。
function renderNavAll() {
  const box = document.getElementById('navAllList');
  if (!box) return;
  if (!box.childElementCount) {
    const fragment = document.createDocumentFragment();
    for (const [id, meta] of Object.entries(consolePages)) {
      const link = document.createElement('a');
      link.href = '#' + id;
      link.dataset.navAll = id;
      link.textContent = meta[0];
      link.addEventListener('click', (event) => {
        event.preventDefault();
        setConsolePage(id, { focus: true });
        const details = document.getElementById('navAll');
        if (details) details.open = false;
      });
      fragment.appendChild(link);
    }
    box.appendChild(fragment);
  }
  box.querySelectorAll('[data-nav-all]').forEach(link => {
    if (link.dataset.navAll === currentConsolePage) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
}
document.querySelectorAll('[data-view]').forEach(button => button.addEventListener('click', () => {
  setConsolePage(button.dataset.view, { focus: true, target: button.dataset.target });
}));
window.addEventListener('hashchange', () => {
  const page = location.hash.slice(1);
  if (Object.hasOwn(consolePages, page) || !page) setConsolePage(page, { updateHash: false });
});
document.querySelector('.skip-link').addEventListener('click', event => {
  event.preventDefault();
  document.getElementById('mainContent').focus();
  document.getElementById('mainContent').scrollIntoView({ block: 'start', behavior: 'instant' });
});
// 进入/恢复到某一页时立刻刷新该页自己的数据（隐藏标签页期间不发请求）。
function refreshPageData(page, deliveryFilter) {
  if (page === 'sessions') return Promise.allSettled([refreshSessions(), refreshPending()]);
  if (page === 'slang') return Promise.allSettled([refreshSlang()]);
  if (page === 'social-v2') return Promise.allSettled([refreshV2Activity()]);
  if (page === 'usage') return Promise.allSettled([refreshUsage(), refreshUsageChart(), refreshUsageRecent()]);
  if (page === 'operations') return openDeliveries(deliveryFilter);
  return Promise.resolve();
}

// Attach real accessible names to the original form controls, including paired min/max inputs.
document.querySelectorAll('input,select,textarea').forEach(input => {
  if (input.labels?.length || input.hasAttribute('aria-label')) return;
  let label = input.previousElementSibling;
  while (label && label.tagName !== 'LABEL') label = label.previousElementSibling;
  if (label) {
    const siblings = [];
    let next = label.nextElementSibling;
    while (next && next.tagName !== 'LABEL') {
      if (next.matches('input,select,textarea')) siblings.push(next);
      next = next.nextElementSibling;
    }
    input.setAttribute('aria-label', label.textContent.trim() + (siblings.length > 1 ? (siblings.indexOf(input) === 0 ? '（下限）' : '（上限）') : ''));
  } else {
    const names = { consoleTokenInput: '新的控制台访问令牌', closedPreset: '封闭 Agent 使用的 DSH 预设', tsKind: '测试消息目标类型', aiNotifyKind: '后台提醒目标类型', v2SessionSelect: '二代仿真白名单会话', slangLimitCand: '候选词显示数量', slangLimitConfirmed: '已确认词显示数量', slangLimitRejected: '已拒绝词显示数量' };
    input.setAttribute('aria-label', names[input.id] || input.placeholder || input.closest('section')?.querySelector('h2')?.textContent || '设置');
  }
});
const primaryActions = ['roleSet','roleCreate','v2ConfigSave','v2ConfigSaveTop','wlSave','secSave','consoleTokenSave','tsSend','aiNotifySend','slangAdd','slangConfigSave','slangModalDirectConfirm','maAdd','selfcheckRun'];
primaryActions.forEach(id => document.getElementById(id)?.classList.add('primary'));
document.querySelectorAll('.meta[id$="Msg"], .meta[id$="Msg2"]').forEach(el => el.setAttribute('role','status'));
document.getElementById('section-mode').querySelector('h2').dataset.note = '选择后即时生效';
document.getElementById('section-activity').querySelector('h2').dataset.note = '每 3 秒自动同步';

const searchInput = document.getElementById('consoleSearch');
const searchResults = document.getElementById('searchResults');
const featureIndex = [];
document.querySelectorAll('section[data-page]').forEach(section => {
  const page = section.dataset.page;
  if (page === 'emotion') {
    const aliases = {mood:'群聊心情',relations:'好感 记仇 原谅 关系重置',memory:'冲突 和解',events:'情绪回放 纠正',simulate:'试算',settings:'灵敏度 半衰期'};
    section.querySelectorAll('[data-pane]').forEach(target => featureIndex.push({
      page, target, label:target.textContent, alias:aliases[target.dataset.pane]
    }));
    return;
  }
  featureIndex.push({ page, label: section.querySelector('h2').textContent, target: section });
  section.querySelectorAll('details.settings-group>summary,input,textarea,select').forEach(el => {
    let label = el.tagName === 'SUMMARY' ? el.textContent : (el.getAttribute('aria-label') || el.labels?.[0]?.textContent || el.placeholder);
    if (label) featureIndex.push({ page, label: label.trim(), target: el });
  });
});
// 别名表：用户搜的是口语（发图 / 图集 / GIF / 回执 / 重启），索引里只有控件名。
// 命中后仍走同一套「切页 → 展开祖先 details → 滚动聚焦」，不另开一套跳转逻辑。
[
  ['发图 发送图片 图片发送 发照片', '最近媒体投递 · 图片发送记录', 'section-video-deliveries', { mediaType: 'image' }],
  ['图片 照片 图像', '最近媒体投递 · 图片', 'section-video-deliveries', { mediaType: 'image' }],
  ['图集 多图 九宫格', '最近媒体投递 · 图集', 'section-video-deliveries', { mediaType: 'gallery' }],
  ['GIF 动图 视频转换 GIF 转换', '最近媒体投递 · GIF', 'section-video-deliveries', { mediaType: 'gif' }],
  ['回执 未确认 投递结果', '最近媒体投递 · 回执 / 未确认', 'section-video-deliveries', { status: 'unconfirmed' }],
  ['重启 重启桥接 重起 安全重启', '重启桥接', 'restartBtn'],
].forEach(([words, label, id, deliveryFilter]) => {
  const target = document.getElementById(id);
  if (!target) return;
  featureIndex.push({ page: 'operations', label, target, alias: words, deliveryFilter });
});
function searchHaystack(entry) {
  return (consolePages[entry.page][0] + entry.label + entry.target.id + (entry.alias || '')).toLowerCase();
}
function closeConsoleSearch() { searchResults.hidden = true; searchInput.setAttribute('aria-expanded','false'); }
searchInput.addEventListener('input', () => {
  const query = searchInput.value.trim().toLowerCase();
  searchResults.replaceChildren();
  if (!query) return closeConsoleSearch();
  const matches = featureIndex.filter(entry => searchHaystack(entry).includes(query)).slice(0,12);
  if (!matches.length) { const empty = document.createElement('p'); empty.textContent = '未找到匹配功能，试试「唤醒」「白名单」或「表情」。'; searchResults.append(empty); }
  matches.forEach(entry => {
    const button = document.createElement('button');
    const title = document.createElement('span'); title.textContent = entry.label;
    const caption = document.createElement('small'); caption.textContent = consolePages[entry.page][0];
    button.append(title,caption);
    button.addEventListener('click', () => {
      setConsolePage(entry.page, { deliveryFilter: entry.deliveryFilter });
      if (entry.page === 'emotion') entry.target.click();
      let ancestor = entry.target.closest('details');
      while (ancestor) { ancestor.open = true; ancestor = ancestor.parentElement.closest('details'); }
      if (entry.target.closest('.slang-panel')) {
        const panels = { slangPanelCandidate: 'candidate', slangPanelConfirmed: 'confirmed', slangPanelRejected: 'rejected' };
        setSlangTab(panels[entry.target.closest('.slang-panel').id]);
      }
      entry.target.scrollIntoView({ block:'center', behavior:'instant' });
      if (!entry.target.hasAttribute('tabindex') && !entry.target.matches('input,textarea,select,button,summary')) entry.target.tabIndex = -1;
      entry.target.focus({ preventScroll:true });
      entry.target.classList.add('search-highlight');
      setTimeout(() => entry.target.classList.remove('search-highlight'), 2000);
    });
    searchResults.append(button);
  });
  searchResults.hidden = false;
  searchInput.setAttribute('aria-expanded','true');
});
searchInput.addEventListener('keydown', event => {
  if (event.key === 'Escape') closeConsoleSearch();
  if ((event.key === 'ArrowDown' || event.key === 'Enter') && !searchResults.hidden) { event.preventDefault(); searchResults.querySelector('button')?.focus(); }
});
document.addEventListener('click', event => { if (!event.target.closest('.search-wrap')) closeConsoleSearch(); });
searchResults.addEventListener('keydown', event => { if (event.key === 'Escape') { closeConsoleSearch(); searchInput.focus(); } });

document.getElementById('pendingList').addEventListener('click', (event) => {
  const session = event.target.closest('[data-goto-session]');
  if (session) {
    setConsolePage('sessions');
    focusSession(session.dataset.gotoSession || '');
    return;
  }
  const delivery = event.target.closest('[data-view-delivery]');
  if (delivery) {
    setConsolePage('operations', { deliveryFilter: { scope: delivery.dataset.viewDelivery || '' } });
  }
});

function startNavigation() {
  setConsolePage(location.hash.slice(1), { updateHash: false });
}

export { currentConsolePage, startNavigation, refreshPageData };
