const fs = require('fs');
const p = 'E:/qq-bridge/src/bridge.js';
let s = fs.readFileSync(p, 'utf8');
const bak = 'E:/qq-bridge/src/bridge.js.bak-cleanup-' + new Date().toISOString().replace(/[:.]/g,'-');
fs.writeFileSync(bak, s);
const out = [];

// 1 删死函数块（notifyStudyStartV2 + STUDY_SITE_HINTS + studySitesV2 + nextStudyFocusV2）
const A1 = '  function notifyStudyStartV2(key, reason) {';
const A2 = '  // [studyreport] 自习结束只报一句';
const i1 = s.indexOf(A1), i2 = s.indexOf(A2);
if (i1 >= 0 && i2 > i1) { s = s.slice(0, i1) + s.slice(i2); out.push('OK removed study block (' + (i2 - i1) + ' chars)'); }
else out.push('SKIP study block ' + i1 + '/' + i2);

// 2 删 cancelProactiveCheckV2
const B1 = '  function cancelProactiveCheckV2(key) {';
const B2 = '  function scheduleProactiveCheckV2(key) {';
const j1 = s.indexOf(B1), j2 = s.indexOf(B2);
if (j1 >= 0 && j2 > j1) { s = s.slice(0, j1) + s.slice(j2); out.push('OK removed cancelProactiveCheckV2'); }
else out.push('SKIP cancelProactive ' + j1 + '/' + j2);

// 3 saveSocialV2State 快照短路
const C1 = '      atomicWriteJson(SOCIAL_V2_FILE, obj);';
if (s.includes(C1) && !s.includes('lastSocialV2Snapshot')) {
  s = s.replace(C1, '      const snapshot = JSON.stringify(obj);\n      if (snapshot === lastSocialV2Snapshot) return;\n      lastSocialV2Snapshot = snapshot;\n' + C1);
  out.push('OK snapshot short-circuit');
} else out.push('SKIP shortcircuit');
const D1 = '  function saveSocialV2State() {';
if (s.includes(D1) && !s.includes('let lastSocialV2Snapshot')) {
  s = s.replace(D1, '  let lastSocialV2Snapshot = null;\n\n' + D1);
  out.push('OK declared lastSocialV2Snapshot');
} else out.push('SKIP decl');

// 4 等待断开日志补参数
const E1 = '            log(`[wait] 客户端提前断开（未收到响应）：${key} 已等 ${Math.round(waitedMs / 1000)}s`);';
if (s.includes(E1)) {
  const rep = '            let wp = \'\';\n            try { wp = `（客户端预算 timeoutMs=${Math.round(Number(body.timeoutMs) || 0)}ms quietMs=${Math.round(Number(body.quietMs) || 0)}ms purpose=${String(body.purpose || \'messages\')}）`; } catch { /* body 尚未解析 */ }\n            log(`[wait] 客户端提前断开（未收到响应）：${key} 已等 ${Math.round(waitedMs / 1000)}s${wp}`);';
  s = s.replace(E1, rep);
  out.push('OK wait log enriched');
} else out.push('SKIP wait log');

fs.writeFileSync(p, s);
console.log(out.join('\n'));
console.log('bak=' + bak);