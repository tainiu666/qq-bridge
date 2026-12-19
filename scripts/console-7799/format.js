const $ = (s) => document.querySelector(s);
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
// 时间显示：拉起时刻精确到秒，运行时长按人话给（x 天 x 时 / x 时 x 分 / x 分 x 秒）
const fmtClock = (v) => {
  if (!v) return '—';
  const t = typeof v === 'number' ? v : new Date(v).getTime();
  if (!Number.isFinite(t) || t <= 0) return '—';
  try { return new Date(t).toLocaleTimeString('zh-CN', { hour12: false }); } catch { return '—'; }
};
const fmtDur = (ms) => {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  if (d > 0) return d + ' 天 ' + h + ' 时';
  if (h > 0) return h + ' 时 ' + m + ' 分';
  if (m > 0) return m + ' 分 ' + sec + ' 秒';
  return sec + ' 秒';
};
// 启动耗时：一秒以下给毫秒，超过给一位小数的秒
const fmtSpeed = (ms) => {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return Math.round(ms) + ' 毫秒';
  if (ms < 60000) return (ms / 1000).toFixed(ms < 10000 ? 1 : 0) + ' 秒';
  return fmtDur(ms);
};

// 自检单项三态：只有桥接明确给出 ok:true / ok:false 才算已知。
// standby（配置未启用，不参与判定）和「根本没这一项」都算未知，绝不写成通过。
function checkStateOf(check) {
  const c = check && typeof check === 'object' ? check : null;
  if (!c) return 'unknown';
  if (c.standby === true) return 'unknown';
  if (c.ok === true) return 'ok';
  if (c.ok === false) return 'bad';
  return 'unknown';
}

// 关键 / 非关键：显式 priority 优先；standby / optional / required:false 一律非关键；
// 其余按关键 id 名单判。ComfyUI、TTS 语音克隆、唱歌引擎、备用号这类按需服务不在名单里。
function checkPriorityOf(check) {
  const c = check && typeof check === 'object' ? check : {};
  if (c.standby === true || c.optional === true || c.required === false) return 'optional';
  if (c.priority === 'key' || c.priority === 'critical' || c.required === true) return 'key';
  const KEY = ['bridge', 'dsh', 'qq', 'snowluma', 'account', 'fish', 'state-acl'];
  return KEY.indexOf(String(c.id || '')) >= 0 ? 'key' : 'optional';
}
