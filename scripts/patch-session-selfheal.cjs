const fs = require('fs');
const p = 'E:/qq-bridge/src/bridge.js';
let s = fs.readFileSync(p, 'utf8');
const bak = 'E:/qq-bridge/src/bridge.js.bak-selfheal-' + new Date().toISOString().replace(/[:.]/g,'-');
fs.writeFileSync(bak, s);
const old = [
  "          } else if (frame.type === 'stream/error') {",
  "            log('事件流错误:', frame.error);",
  "          }"
].join('\n');
const rep = [
  "          } else if (frame.type === 'stream/error') {",
  "            log('事件流错误:', frame.error);",
  "            // [selfheal] 宿主侧会话消失（DSH 重启/归档/换端口）：那个回合永远不会有 turn/end，",
  "            // 忙标记和 30 分钟租约就白等着——整段时间里这个会话的 @ 全被当成「繁忙」暂存。",
  "            // 既然宿主明说 not-found，就直接退役该槽，下次唤醒会自己重建会话。",
  "            try {",
  "              const errText = JSON.stringify(frame.error ?? {});",
  "              if (/session\\/not-found/i.test(errText)) {",
  "                const gone = String(frame.error?.details?.sessionId || (errText.match(/session \\\"([^\\\"]+)\\\"/) || [])[1] || '');",
  "                let hitKey = '';",
  "                if (gone) {",
  "                  for (const [k, sid] of Object.entries(state.sessions || {})) { if (String(sid) === gone) { hitKey = k; break; } }",
  "                }",
  "                if (hitKey) {",
  "                  log(`[自愈] 宿主侧会话已消失（${gone}）：退役 ${hitKey}，下次唤醒自动重建`);",
  "                  try { retireSessionOne(hitKey); } catch (error) { log('[自愈] 退役失败:', error?.message ?? error); }",
  "                } else if (gone) {",
  "                  v2TurnStartAt.delete(gone);",
  "                  log(`[自愈] 宿主侧会话已消失（${gone}）：本地无映射，仅清回合记录`);",
  "                }",
  "              }",
  "            } catch (error) { log('[自愈] 处理会话消失失败:', error?.message ?? error); }",
  "          }"
].join('\n');
if (!s.includes(old)) { console.log('ANCHOR_NOT_FOUND'); process.exit(1); }
if (s.includes('[selfheal] 宿主侧会话消失')) { console.log('ALREADY_PATCHED'); process.exit(0); }
s = s.replace(old, rep);
fs.writeFileSync(p, s);
console.log('PATCH_OK');
console.log('bak=' + bak);