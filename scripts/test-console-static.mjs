// 控制台静态校验：在无法跑 Playwright 的环境里，替代性地检查 HTML/JS 结构契约。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderConsole } from './build-console.mjs';
// 独立发语音工具在仓库上一级（不在本仓库里）：位置解析与"不在时怎么跳过"走共享口径。
import { hasVoiceTool, skipVoiceTool, voiceToolPath } from './voice-tool-locator.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(ROOT, 'public', 'console.html'), 'utf8');

let bad = 0;
const ok = (cond, name, extra = '') => {
  if (cond) console.log(`  OK   ${name}${extra ? ' — ' + extra : ''}`);
  else { bad++; console.log(`  FAIL ${name}${extra ? ' — ' + extra : ''}`); }
};

ok(html.replace(/\r\n/g, '\n') === await renderConsole(), '控制台源码与单文件产物一致（npm run build:console）');
console.log('## 元素 ID');
const ids = [...html.matchAll(/\sid="([A-Za-z0-9_-]+)"/g)].map((m) => m[1]);
const dups = [...new Set(ids.filter((v, i) => ids.indexOf(v) !== i))];
ok(dups.length === 0, 'ID 唯一', dups.length ? `重复：${dups.join(', ')}` : `共 ${ids.length} 个`);
for (const id of ['voiceList', 'voiceRefreshBtn', 'voiceSendBtn', 'voiceSendTarget', 'voiceSendDryRun', 'voiceMsg']) {
  const n = (html.match(new RegExp(`id="${id}"`, 'g')) ?? []).length;
  ok(n === 1, `语音面板元素 ${id}`, `${n} 处`);
}

console.log('## 视图 / 页面契约');
const views = [...new Set([...html.matchAll(/data-view="([a-z0-9-]+)"/g)].map((m) => m[1]))].sort();
const pages = [...new Set([...html.matchAll(/data-page="([a-z0-9-]+)"/g)].map((m) => m[1]))].sort();
ok(JSON.stringify(views) === JSON.stringify(pages), 'data-view 与 data-page 一一对应', `${views.length} 个：${views.join(', ')}`);

console.log('## 工具开关');
const tools = [...html.matchAll(/data-v2-tool="([A-Za-z]+)"/g)].map((m) => m[1]);
ok(tools.includes('sendVoice'), 'sendVoice 开关存在', `共 ${tools.length} 个开关`);
ok(new Set(tools).size === tools.length, '工具开关无重复');

console.log('## 语音面板接线');
ok(/id="voiceRefreshBtn"/.test(html) && /getElementById\('voiceRefreshBtn'\)\.addEventListener/.test(html), '刷新按钮已绑定事件');
ok(/getElementById\('voiceSendBtn'\)\.addEventListener/.test(html), '试发按钮已绑定事件');
ok(/api\('\/api\/voice\/list/.test(html), '面板调用 /api/voice/list（操作者通道，无需 key）');
ok(/api\('\/api\/voice\/send'/.test(html), '面板调用 /api/voice/send');
ok(/typeof loadVoiceLibrary === 'function'|async function loadVoiceLibrary/.test(html), 'loadVoiceLibrary 已定义');

console.log('## JS 语法');
const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
const big = scripts.sort((a, b) => b.length - a.length)[0];
try { new Function(big); ok(true, '主 script 语法可解析', `${big.length} 字符`); }
catch (e) { ok(false, '主 script 语法', e.message); }

console.log('## 语音图形界面的音量控件');
if (!hasVoiceTool()) {
  // 这一整段查的是独立工具自己的页面（voice.html），仓库里没有它。
  skipVoiceTool('voice.html 的音量控件断言（volRange/volLabel/volReset/normBox/loudnessSel/previewBtn、滑块范围、事件绑定、前端 JS 可解析）');
} else {
  const voice = fs.readFileSync(voiceToolPath('public', 'voice.html'), 'utf8');
  const ids = [...voice.matchAll(/\sid="([A-Za-z0-9_-]+)"/g)].map((m) => m[1]);
  const dups = [...new Set(ids.filter((v, i) => ids.indexOf(v) !== i))];
  ok(dups.length === 0, 'voice.html ID 唯一', dups.length ? `重复：${dups.join(', ')}` : `共 ${ids.length} 个`);
  for (const id of ['volRange', 'volLabel', 'volReset', 'normBox', 'loudnessSel', 'previewBtn']) {
    ok(ids.includes(id), `音量控件 ${id}`);
  }
  ok(/id="volRange"[^>]*min="10"[^>]*max="400"/.test(voice), '滑块范围 10%~400%');
  ok(/volRange'\)\.addEventListener\('input'/.test(voice), '滑块 input 事件已绑定');
  ok(/previewBtn'\)\.addEventListener/.test(voice), '试听按钮已绑定');
  ok(/api\/preview/.test(voice), '试听调 /api/preview（听处理后的效果）');
  ok(/body\.normalize = true/.test(voice) && /body\.volume = volValue\(\)/.test(voice), '发送时带上音量设置');
  const scripts = [...voice.matchAll(/<script>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
  try { new Function(scripts[0]); ok(true, 'voice.html 前端 JS 可解析'); }
  catch (e) { ok(false, 'voice.html 前端 JS 可解析', e.message); }
}

console.log('## 一键安全重启全部服务');
for (const id of ['restartAllBtn', 'restartAllMsg', 'restartAllBox']) {
  const n = (html.match(new RegExp(`id="${id}"`, 'g')) ?? []).length;
  ok(n === 1, `重启按钮/进度元素 ${id}`, `${n} 处`);
}
ok(/getElementById\('restartAllBtn'\)\.addEventListener\('click'/.test(html), '重启全部按钮已绑定点击');
ok(/api\('\/api\/services\/restart-all', 'POST'/.test(html), '点击后调 POST /api/services/restart-all');
ok(/apiRead\('\/api\/services\/restart-all\/status',\s*\{\s*timeoutMs:\s*\d+\s*\}\)/.test(html), '有界轮询 GET /api/services/restart-all/status');
// 桥接自己就是被重启的对象，断连必须当"还没回来"，不许弹错误框打断用户。
ok(/catch \{ st = null; \}/.test(html) && /桥接正在重启，等待恢复/.test(html), '断连静默重试、不打断');
ok(/setTimeout\(\(\) => pollRestartAll\(tries \+ 1, tracking\), 2000\)/.test(html), '轮询间隔 2 秒');
ok(/RESTART_ALL_RESULT/.test(html) && /RESTART_ALL_PHASE/.test(html), '有阶段/结果文案映射');
const restartConfirm = html.match(/restartAllBtn'\)\.addEventListener\('click', async \(\) => \{\s*if \(!confirm\('([^']+)'\)\)/)?.[1] || '';
ok(/DSH 将继续运行[^。]+保留/.test(restartConfirm) && /停选定服务.*等端口.*按依赖序启动.*逐个探活/.test(restartConfirm), '确认框写明 DSH 会话保留与重启顺序');
ok(/slice\(0, 4\)|\.slice\(0, 4\)|services || \[\]/.test(html) || /rep\.services || \[\]/.test(html), '逐服务结果按报告渲染');

console.log('## fixture mock 覆盖');
const fixture = fs.readFileSync(path.join(ROOT, 'scripts', 'console-ui-fixture.mjs'), 'utf8');
ok(fixture.includes("case '/api/socialV2/voices'"), 'fixture mock 了 /api/socialV2/voices');
ok(fixture.includes("case '/api/voice/send'"), 'fixture mock 了 /api/voice/send');

console.log('## 重启桥接后的回连');
ok(/function probeBridgeUp\(/.test(html) && /\/api\/status/.test(html), '探活打 /api/status');
ok(/res\.status === 401/.test(html), '401 也算桥接活着（只是令牌过期）');
ok(/function watchBridgeBack\(/.test(html) && /桥接已恢复/.test(html), '有「已恢复（N 秒）」提示');
ok(/watchBridgeBack\(msg, startedAt/.test(html), '点完立刻开始回连轮询');
ok(/r\.upgraded[\s\S]{0,80}trackRestartAll/.test(html), '无守护被升级时转去看重启全部进度');
ok(/正在下发重启指令/.test(html), '点击后先写「正在下发」再等结果');

console.log(bad === 0 ? '\n全部通过' : `\n${bad} 项失败`);
if (bad > 0) process.exit(1);
