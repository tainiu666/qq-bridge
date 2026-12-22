import { consoleRead } from './api.js';
import { refresh, refreshPresets } from './overview.js';
import { refreshRoles, refreshSimPrompt, refreshDshModel } from './persona.js';
import { refreshWhitelist, loadSecurity } from './access.js';
import { refreshSessionsCount, refreshPendingCount } from './sessions.js';
import { loadV2Config, saveV2Config, refreshV2Activity } from './social-config.js';
import { loadV2ToolLog } from './social-inspector.js';
import { loadV2SessionOptions } from './social-memory.js';
import { refreshSlang, loadSlangConfig } from './slang.js';
import { currentConsolePage, startNavigation, refreshPageData } from './navigation.js';
import './operations.js';

// 兼容旧版控制台的浏览器调用入口。
Object.assign(window, { consoleRead, refresh, saveV2Config, loadV2Config, refreshV2Activity, refreshSlang });

startNavigation();
// 同一 key 的在途任务合并；settle（含失败）后释放，下一轮可重试。
function createCoalescer() {
  const inflight = new Map();
  return (key, task) => {
    if (inflight.has(key)) return inflight.get(key);
    let base;
    try { base = Promise.resolve(task()); } catch (e) { base = Promise.reject(e); }
    const p = base.finally(() => { if (inflight.get(key) === p) inflight.delete(key); });
    inflight.set(key, p);
    return p;
  };
}
const coalesceRefresh = createCoalescer();
function pollOnce(key, task) {
  void coalesceRefresh(key, task).catch(error => console.warn('刷新失败', error));
}
pollOnce('refresh', refresh);
refreshRoles();
refreshWhitelist();
refreshPresets();
loadV2Config();
refreshV2Activity();
loadV2ToolLog();
loadV2SessionOptions();
loadSlangConfig();
loadSecurity();
refreshSimPrompt();
refreshDshModel();
// 会话页的列表加载同时更新计数，其他页面只需要角标。
if (currentConsolePage !== 'sessions') {
  pollOnce('refreshSessionsCount', refreshSessionsCount);
  pollOnce('refreshPendingCount', refreshPendingCount);
}
// 3 秒轮询只刷可见的关键指标；隐藏标签页完全暂停，恢复可见时补刷当前页。
const CONSOLE_POLL_MS = 3000;
let consolePollTick = 0;
function consolePollTickOnce() {
  if (document.hidden) return;
  consolePollTick += 1;
  pollOnce('refresh', refresh);
  const page = currentConsolePage;
  // 投递面板有独立的 5 秒刷新开关。
  if (page !== 'operations') pollOnce('page:' + page, () => refreshPageData(page));
  if (page === 'sessions') return;
  // 非当前页：待处理只更新角标数字（约 6 秒），会话映射约 30 秒数一次，且绝不重画表格。
  if (consolePollTick % 2 === 0) pollOnce('refreshPendingCount', refreshPendingCount);
  if (consolePollTick % 10 === 0) pollOnce('refreshSessionsCount', refreshSessionsCount);
}
setInterval(consolePollTickOnce, CONSOLE_POLL_MS);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  consolePollTick = 0;
  pollOnce('refresh', refresh);
  pollOnce('page:' + currentConsolePage, () => refreshPageData(currentConsolePage));
});
// 主题切换（纯前端，不发任何请求；选择写入 localStorage，未选择时跟随系统）
(function () {
  var root = document.documentElement;
  var button = document.getElementById('themeToggle');
  var media = window.matchMedia('(prefers-color-scheme: dark)');
  function stored() {
    try { return localStorage.getItem('qq-console-theme'); } catch (error) { return null; }
  }
  function apply(theme, persist) {
    root.dataset.theme = theme;
    if (persist) { try { localStorage.setItem('qq-console-theme', theme); } catch (error) {} }
    var dark = theme === 'dark';
    button.textContent = dark ? '☀' : '☾';
    button.setAttribute('aria-pressed', String(dark));
    button.setAttribute('aria-label', dark ? '切换浅色模式' : '切换深色模式');
    button.title = dark ? '切换到浅色主题' : '切换到深色主题';
  }
  apply(root.dataset.theme === 'dark' ? 'dark' : 'light', false);
  button.addEventListener('click', function () {
    apply(root.dataset.theme === 'dark' ? 'light' : 'dark', true);
  });
  media.addEventListener('change', function (event) {
    if (!stored()) apply(event.matches ? 'dark' : 'light', false);
  });
})();
