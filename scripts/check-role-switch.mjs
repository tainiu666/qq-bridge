import fs from 'node:fs';
import path from 'node:path';
const src = fs.readFileSync('E:/qq-bridge/src/bridge.js','utf8');
const START = '  // 【人格热切换标记】';
const END = '// [role-switch-marker]';
const a = src.indexOf(START), b = src.indexOf(END);
if (a < 0 || b < 0) { console.log('EXTRACT_FAIL', a, b); process.exit(1); }
let body = src.slice(a, b);
const TMP = 'E:/qq-bridge/state/_role_switch_test.json';
try { fs.unlinkSync(TMP); } catch {}
const before = body;
body = body.replace('path.join(STATE_DIR, "role-injected.json")', JSON.stringify(TMP));
if (body === before) { console.log('CONST_REPLACE_FAIL'); process.exit(1); }
console.log('BODY_LEN', body.length, '| 含定义:', /const ROLE_SWITCH_FILE/.test(body));
const readJsonSafe = (f, fb) => { try { return JSON.parse(fs.readFileSync(f,'utf8')); } catch { return fb; } };
const atomicWriteJson = (f, o) => fs.writeFileSync(f, JSON.stringify(o));
let fn;
try {
  fn = new Function('fs','path','STATE_DIR','readJsonSafe','atomicWriteJson', body + '\n return roleSwitchNotice;')(fs, path, 'E:/qq-bridge/state', readJsonSafe, atomicWriteJson);
} catch (e) { console.log('BUILD_FAIL', e.message); process.exit(1); }
const run = (k, r) => { try { return fn(k, r); } catch (e) { return 'ERR:' + e.message; } };
const out1 = run('group:1','肉便器');
console.log('1 首次(无记录):', out1 === '' ? '[空=不提示]' : out1, '| 文件:', fs.existsSync(TMP) ? fs.readFileSync(TMP,'utf8') : 'MISSING');
const out2 = run('group:1','肉便器');
console.log('2 同角色再调:', out2 === '' ? '[空]' : out2);
fs.writeFileSync(TMP, JSON.stringify({'group:1':'傲娇助手'}));
const out3 = run('group:1','肉便器');
console.log('3 换成肉便器:', (out3 === '' ? '[空!错误]' : '提示'), '| 含旧名:', /傲娇助手/.test(out3), '含新名:', /肉便器/.test(out3), '| 文件:', fs.readFileSync(TMP,'utf8'));
fs.writeFileSync(TMP, JSON.stringify({'group:1':'傲娇助手'}));
const out4 = run('private:2','肉便器');
console.log('4 另一会话首次:', out4 === '' ? '[空]' : out4, '| 文件:', fs.readFileSync(TMP,'utf8'));
console.log('SAMPLE:', JSON.stringify(out3));
try { fs.unlinkSync(TMP); } catch {}
