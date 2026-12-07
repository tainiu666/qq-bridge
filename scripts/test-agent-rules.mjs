import fs from 'node:fs';

const ROOT = 'E:/qq-bridge';
const read = (p) => fs.readFileSync(ROOT + '/' + p, 'utf8');
const lines = (p) => read(p).split(/\r?\n/);

// ---- 抽出大肥鱼实际看到的三个 sink ----
const bridgeLines = lines('src/bridge.js');
// 1) 短钩子：每轮都注入
const hookIdx = bridgeLines.findIndex((l) => l.includes('const IMAGE_HOOK_LINE_V2'));
let hook = '';
for (let i = hookIdx; i < hookIdx + 4 && i < bridgeLines.length; i++) {
  hook += bridgeLines[i];
  if (bridgeLines[i].includes('[要画图时]') || bridgeLines[i].includes('【要画图时】')) break;
}
// 2) 画图轮完整注入：officialLookHintV2 函数体 + buildPromptRecipeV2 函数体
const strip = (arr) => arr.filter((l) => !/^\s*\/\//.test(l)).join('\n');
const fnBody = (name, max = 260) => {
  const s = bridgeLines.findIndex((l) => l.includes('function ' + name));
  if (s < 0) return '';
  let depth = 0, out = [];
  for (let i = s; i < Math.min(s + max, bridgeLines.length); i++) {
    out.push(bridgeLines[i]);
    depth += (bridgeLines[i].match(/\{/g) || []).length - (bridgeLines[i].match(/\}/g) || []).length;
    if (i > s && depth <= 0) break;
  }
  return strip(out);
};
const full = fnBody('officialLookHintV2') + '\n' + fnBody('buildPromptRecipeV2');
// 3) MCP 描述：去掉纯注释行
const mcp = strip(lines('src/mcp-comfy.js'));
// 4) 三份预设
const presets = ['qq-chat-v2', 'qq-chat-v2-owner']
  .map((f) => [f, read('dsh/agent-presets/' + f + '/agent.cordis.yml')]);

const SINKS = { hook, full, mcp, preset: presets };

// 每条：id、正则、必须出现的 sink（'any' = 至少一处；数组 = 每个都要）
const RULES = [
  ['默认链路', /文生图默认光辉|底模默认光辉|默认光辉/, ['preset', 'hook']],
  ['画自己挂LoRA', /loras=\["大肥鱼"\]|挂 loras="大肥鱼"|loras=\[\\?"大肥鱼/, ['preset']],
  ['身份锚点', /whale-fin ears|蓝渐变卷发/, ['preset']],
  ['触发词先查', /先查触发词|先 comfy_catalog\(kind="lora"/, ['preset', 'mcp']],
  ['妆容仅千问写实', /只有千问画写实风女性|千问画写实风女性/, ['preset', 'mcp', 'full']],
  ['妆容可关', /no_makeup|--no-makeup|素颜/, ['mcp']],
  ['13块拼版', /13 块/, ['mcp']],
  ['审核两步', /comfy_audit\(path, confirm=true\)/, ['mcp', 'preset']],
  ['露骨不自动PASS', /露骨图永远不自动 ?PASS|露骨图一律 NEED_EYES|露骨图.{0,10}不.{0,6}自动/, ['preset', 'mcp']],
  ['解剖LoRA特写only', /特写.{0,6}才挂解剖|全身\/半身.{0,8}不挂/, ['preset']],
  ['露点细节显式写', /detailed pussy|nip+les, detailed/, ['preset']],
  ['年龄不拒答', /年龄|拒答/, ['preset']],
  ['真人参考图', /真人实拍|真人 cos|二次元化/, ['preset']],
  ['下模型工具', /qq_download_model/, ['preset']],
  ['发图工具', /qq_send_local_image/, ['preset']],
  ['千问禁写词', /成熟|身材丰满/, ['preset']],
  ['千问hires无效', /hires 只对光辉有效|千问.{0,12}hires.{0,10}忽略|hires 无效/, ['mcp']],
  ['upscale真生效', /upscale=.?.?真|upscale 真生效|真的开超分/, ['mcp']],
  ['底座混挂被拦', /底座不匹配/, ['mcp']],
  ['参考图当ControlNet', /controlnet_image/, ['full', 'mcp']],
  ['视频出图', /comfy_video/, ['preset', 'mcp']],
];
const FORBIDDEN = [
  ['旧块数11', /11 块/],
  ['旧九宫格说法', /必须人眼过 ?audit 九宫格|必须人眼过九宫格/],
  ['旧解剖规则', /裸体图必须.{0,10}挂解剖/],
  ['旧upcale错说', /hires 和 upscale.{0,10}都无效|两个都无效/],
  ['OpenPose', /OpenPose 骨架/],
  ['已删工作流', /refs\/workflows|tools\/draw\.py/],
];

const sinkHas = (name, src) => RULES.length && new RegExp('').test('') && (src ? new RegExp(src.source, src.flags).test(
  name === 'preset' ? presets.map(([, t]) => t).join('\n') : name === 'hook' ? hook : name === 'full' ? full : mcp
) : false);

let fails = 0;
console.log('=== 能力覆盖（QQ 侧运行期） ===');
for (const [id, re, where] of RULES) {
  const res = where.map((w) => [w, sinkHas(w, re)]);
  const ok = where.includes('any') ? res.some(([, v]) => v) : res.every(([, v]) => v);
  if (!ok) fails++;
  console.log((ok ? 'OK  ' : 'FAIL') + ' ' + id + '  [' + res.map(([w, v]) => w + (v ? '✓' : '✗')).join(' ') + ']');
}
console.log('\n=== 失效说法残留 ===');
for (const [id, re] of FORBIDDEN) {
  const hits = [];
  if (re.test(hook)) hits.push('hook');
  if (re.test(full)) hits.push('full');
  if (re.test(mcp)) hits.push('mcp');
  for (const [f, t] of presets) if (re.test(t)) hits.push(f);
  if (hits.length) { fails++; console.log('FAIL ' + id + '  [' + hits.join(' ') + ']'); }
  else console.log('OK   ' + id);
}

// ================= 运行期一致性（删 v1 后新增） =================
console.log('\n=== 运行期一致性 ===');
const envFails = [];
const presetDirs = fs.readdirSync(ROOT + '/dsh/agent-presets').filter((d) => fs.statSync(ROOT + '/dsh/agent-presets/' + d).isDirectory());
if (presetDirs.includes('qq-chat')) envFails.push('agent-presets 里还有已删的 qq-chat 目录');
for (const need of ['qq-chat-v2', 'qq-chat-v2-owner']) if (!presetDirs.includes(need)) envFails.push('缺少预设目录 ' + need);
const patchDir = ROOT + '/plugins/qq-agent-presets/presets';
const patches = fs.existsSync(patchDir) ? fs.readdirSync(patchDir).filter((f) => f.endsWith('.patch.yml')) : [];
if (patches.includes('qq-chat.patch.yml')) envFails.push('残留 qq-chat.patch.yml');
const cfg = JSON.parse(read('config.json'));
if (cfg.agentPreset === 'qq-chat') envFails.push('config.agentPreset 仍指向已删的 qq-chat');
if (cfg.slang && cfg.slang.learnerPreset === 'qq-chat') envFails.push('config.slang.learnerPreset 仍指向已删的 qq-chat');
const bridgeSrc = read('src/bridge.js');
if (/v1: 'qq-chat'/.test(bridgeSrc)) envFails.push('bridge PRESET_NAMES.v1 仍映射已删预设');
if (bridgeSrc.includes("?? 'qq-chat'") || bridgeSrc.includes("learnerPreset: 'qq-chat'")) envFails.push('bridge 默认值仍是 qq-chat');
if (read('src/core/session-router.mjs').includes("['qq-chat']")) envFails.push('session-router 仍解析到 qq-chat');
// 【2026-12-06 事故后加】bundle 的 package.json 声明了哪些 overlay 就必须有对应文件：
// 删预设只删文件、漏改这里，DSH 校验安装包时读不到 overlay 会否掉**整个** bundle，
// 两份预设一起从可用清单消失（桥接报「preset 不在 DSH 可用清单」，会话创建被拒）。
const bundlePkg = JSON.parse(read('plugins/qq-agent-presets/package.json'));
const declared = (bundlePkg?.dsh?.bundle?.patch ?? []).map((p) => String(p).replace('./presets/', '')).sort();
const actualPatch = patches.slice().sort();
if (declared.join(',') !== actualPatch.join(',')) {
  envFails.push('bundle package.json 声明的 patch 与实际文件不一致：声明[' + declared.join(',') + '] 实际[' + actualPatch.join(',') + ']');
}
console.log('预设目录: ' + presetDirs.sort().join(', '));
console.log('补丁文件: ' + patches.sort().join(', '));
console.log('config.agentPreset=' + cfg.agentPreset + ' / learnerPreset=' + (cfg.slang && cfg.slang.learnerPreset));
if (envFails.length) for (const e of envFails) console.log('FAIL ' + e);
else console.log('OK   预设目录/补丁/config/路由 全部指向两份 v2');
fails += envFails.length;

console.log('\n' + (fails ? '总计 ' + fails + ' 项待修' : '全部通过'));
process.exit(fails ? 1 : 0);
