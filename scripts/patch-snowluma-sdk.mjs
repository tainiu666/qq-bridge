// 修复 @snowluma 系列 npm 包的发布打包 bug：dist 内的相对导入缺少 .js 扩展名，
// 纯 Node ESM 无法解析（bundler 可以）。postinstall 时对每个包 dist 下所有 .js
// 文件做机械修补：仅当目标文件存在时才补扩展名，否则保持原样。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const TARGETS = ['@snowluma/sdk', '@snowluma/mcp'];

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

let total = 0;
for (const pkg of TARGETS) {
  const distRoot = path.join(ROOT, 'node_modules', pkg, 'dist');
  if (!fs.existsSync(distRoot)) {
    console.log(`[patch-snowluma] ${pkg}: dist 不存在，跳过`);
    continue;
  }
  let patched = 0;
  for (const file of walk(distRoot)) {
    if (!file.endsWith('.js')) continue;
    const src = fs.readFileSync(file, 'utf8');
    const next = src.replace(/from\s+'(\.[^']+)'/g, (m, spec) => {
      if (spec.endsWith('.js') || spec.endsWith('.json')) return m;
      const target = path.resolve(path.dirname(file), spec);
      if (fs.existsSync(target + '.js')) return m.replace(spec, spec + '.js');
      if (fs.existsSync(target + '.json')) return m.replace(spec, spec + '.json');
      return m;
    });
    if (next !== src) {
      fs.writeFileSync(file, next);
      patched += 1;
    }
  }
  console.log(`[patch-snowluma] ${pkg}: 修补了 ${patched} 个文件`);
  total += patched;
}
// ─────────────────────────────────────────────────────────────────────────────
// 2026-11-05 审计修复：WebSocket 客户端的「迟到 close」会把新连接打掉。
//
// SDK 的 connect() 在 open 之前给 socket 挂了 close 监听，回调里无条件
// `this.socket = null` 然后 handleClose()。而 bridge 的 token 自愈会
// `bot.close()` → `bot.connect()` 立刻换一条新连接；旧 socket 的 close 事件
// 往往在新 socket 已经赋值之后才送达，于是 `this.socket = null` 把**新**连接
// 的引用清掉 —— isConnected 变 false、request() 报 "not open"、close 回调再
// 触发一次 scheduleReconnect，形成两路重连互相打断（日志里表现为连续 1006）。
//
// 修法：close 回调先确认「这个 socket 还是当前 socket」，否则直接返回。
const SOCKET_GUARD_MARK = 'qq-bridge patch: 迟到的旧 socket close';
const SOCKET_GUARD = `if (this.socket && this.socket !== socket) return; // ${SOCKET_GUARD_MARK}`;
const SDK_CLIENT = path.join(ROOT, 'node_modules', '@snowluma', 'sdk', 'dist', 'client', 'websocket-client.js');
if (fs.existsSync(SDK_CLIENT)) {
  let src = fs.readFileSync(SDK_CLIENT, 'utf8');
  if (src.includes(SOCKET_GUARD_MARK)) {
    console.log('[patch-snowluma] sdk: socket 代际守卫已存在');
  } else {
    // 精确锚点：connect() 里给 socket 挂 close 监听的那三行
    const anchor = "addSocketListener(socket, 'close', (...args) => {\n";
    const idx = src.indexOf(anchor);
    if (idx < 0) {
      console.log('[patch-snowluma] sdk: 找不到 close 监听锚点，跳过 socket 守卫（SDK 版本可能已变）');
    } else {
      const insertAt = idx + anchor.length;
      const indent = ' '.repeat(20);
      src = src.slice(0, insertAt) + indent + SOCKET_GUARD + '\n' + src.slice(insertAt);
      fs.writeFileSync(SDK_CLIENT, src);
      console.log('[patch-snowluma] sdk: 已注入 socket 代际守卫');
    }
  }
} else {
  console.log('[patch-snowluma] sdk: websocket-client.js 不存在，跳过 socket 守卫');
}

console.log(`[patch-snowluma] 合计 ${total} 个文件`);
