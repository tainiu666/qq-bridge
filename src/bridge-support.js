// bridge.js 顶层小状态/活动日志/角色状态/身份文件缓存（从 bridge.js 拆出）。
// 依赖由 bridge.js 注入，保留测试夹具对 fs/路径/logger 的替换能力。
export function createBridgeSupport({
  stateDir,
  fs,
  path,
  readJsonSafe,
  atomicWriteJson,
  createCappedLogger,
  localClock,
  redactSensitiveText,
  now = Date.now,
} = {}) {
  const ACTIVITY_LOG = path.join(stateDir, 'qq-activity.log');
  const ROLE_STATE_FILE = path.join(stateDir, 'current-role.json');
// QQ 活动日志：每次收发都追加一行，供 WebUI 侧 agent 汇报 QQ 动态。
const appendActivityLog = createCappedLogger(ACTIVITY_LOG, 500);
function appendActivity(line) {
  // 本地时间：此前用 toISOString() 写的是 UTC，日志时间与本地时间差 8 小时，排查时对不上。
  appendActivityLog(`[${localClock()}] ${redactSensitiveText(String(line).replace(/[\r\n]+/g, ' '))}\n`);
}

// 读取角色/模式状态：{"role": "傲娇助手", "mode": "active"|"silent"}
function readRoleState() {
  return readJsonSafe(ROLE_STATE_FILE, { role: null, mode: 'active' });
}
function writeRoleState(role, mode) {
  atomicWriteJson(ROLE_STATE_FILE, { role: role ?? null, mode: mode ?? 'active' });
}

  function readRoleState() {
    return readJsonSafe(ROLE_STATE_FILE, { role: null, mode: 'active' });
  }
  function writeRoleState(role, mode) {
    atomicWriteJson(ROLE_STATE_FILE, { role: role ?? null, mode: mode ?? 'active' });
  }
let fishIdentityCache = { at: 0, mtimeMs: 0, data: null };
function fishIdentity() {
  const file = path.join(stateDir, 'fish-identity.json');
  // 按文件 mtime 判缓存，不按 300 秒计时：爸爸改完 json 要的是「下一张图立刻变」，
  // 旧写法最多要等 5 分钟才刷新，验证时看起来像没生效。
  let mtimeMs = 0;
  try { mtimeMs = fs.statSync(file).mtimeMs; } catch { /* 文件不在，退回通用锚 */ }
  if (fishIdentityCache.data && fishIdentityCache.mtimeMs === mtimeMs) return fishIdentityCache.data;
  let data = null;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* 没有就退回通用锚 */ }
  fishIdentityCache = { at: now(), mtimeMs, data: data || {} };
  return fishIdentityCache.data;
}


  return { appendActivity, readRoleState, writeRoleState, fishIdentity };
}
