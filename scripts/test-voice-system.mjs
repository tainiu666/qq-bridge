// 语音系统整体自检（结构层）：把「独立工具 + qq-bridge 语音系统」的所有入口、依赖、
// 端点、开关、文档一次列全并逐项验证存在性与一致性。
// 这是"完整检查"的机器可读版本，避免只靠人工翻文件漏项。
import fs from 'node:fs';
import { groupToolNames } from '../src/console/group-access.js';
import path from 'node:path';
import { isVoiceOutputEnabled, normalizeSocialToolFlags, SOCIAL_TOOL_DEFAULTS, VOICE_OUTPUT_TOOLS } from '../src/social-tool-flags.js';
import { fileURLToPath, pathToFileURL } from 'node:url';
// 独立发语音工具在仓库上一级（不在本仓库里）：位置解析与"不在时怎么跳过"走共享口径。
import { hasVoiceTool, skipVoiceTool, voiceToolDir, voiceToolPath } from './voice-tool-locator.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 独立发语音工具的入口文件在仓库上一级的 voice-tool/，共享内核仍是本仓库 src/。
let pass = 0;
let fail = 0;
const ok = (cond, name, extra = '') => {
  if (cond) { pass += 1; console.log(`  ✅ ${name}${extra ? ' — ' + extra : ''}`); }
  else { fail += 1; console.error(`  ❌ ${name}${extra ? ' — ' + extra : ''}`); }
};
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const exists = (rel) => fs.existsSync(path.join(ROOT, rel));
// 工具不在本仓库里时这两个返回 null —— 调用方必须先 hasVoiceTool() 守一道，
// 免得"文件不存在"被误当成断言失败（那是跳过，不是失败）。
const readTool = (rel) => (hasVoiceTool() ? fs.readFileSync(voiceToolPath(rel), 'utf8') : null);
const existsTool = (rel) => (hasVoiceTool() ? fs.existsSync(voiceToolPath(rel)) : null);

console.log('## 文件清单（独立工具 = 上一级 voice-tool/，共享内核 = 本仓库 src/）');
if (!hasVoiceTool()) {
  skipVoiceTool('voice-tool/ 的文件清单（voice-gui.mjs / voice-cli.mjs / public/voice.html / 发语音.cmd / config.example.json / config.json / README.md）');
} else {
  for (const rel of ['voice-gui.mjs', 'voice-cli.mjs', 'public/voice.html', '发语音.cmd',
    'config.example.json', 'config.json', 'README.md']) {
    ok(existsTool(rel), `voice-tool/${rel}`);
  }
}
// 这个启动器在仓库**上一级**（和 voice-tool/ 并排），同样不在本仓库里
{
  const rel = path.join('..', '发语音-图形界面.cmd');
  if (fs.existsSync(path.join(ROOT, rel))) ok(true, rel);
  else skipVoiceTool(`上级启动器 ${rel}`);
}
// 这两条与上面「voice-tool/ 文件清单」重复，但保留（由上一级视角再确认一次）
for (const [rel, toolRel] of [['..\\voice-tool\\voice-gui.mjs', 'voice-gui.mjs'],
  ['..\\voice-tool\\voice-cli.mjs', 'voice-cli.mjs']]) {
  if (hasVoiceTool()) ok(fs.existsSync(voiceToolPath(toolRel)), rel);
  else skipVoiceTool(`入口 ${rel}`);
}
// 语音内核、标记解析、GPU 生命周期、串行队列与桥接侧自检，必须都在仓库里。
for (const rel of ['src/voice-core.js', 'src/send-voice-lib.js', 'src/voice-marks.js',
  'src/voice-ensure.js', 'src/voice-outbox.js', 'scripts/test-voice.mjs']) {
  ok(exists(rel), rel);
}
// 这几个脚本属于独立工具的伴生自检：随 ../voice-tool/ 一起分发，本仓库快照里、干净 clone 上
// 都可能没有。缺席时是**跳过**而不是失败 —— 断言它们「存在」只会让 clone 永远红。
for (const rel of ['scripts/send-voice.mjs', 'scripts/test-voice-gui.mjs',
  'scripts/test-encoding.mjs', 'scripts/test-console-static.mjs']) {
  if (exists(rel)) ok(true, rel);
  else skipVoiceTool(`${rel}（随 voice-tool/ 分发，本仓库快照里没有）`);
}

console.log('## 模块依赖解析');
{
  // 每个 entry 都能独立 import（语法 + 相对路径 + 符号都存在）
  const checks = [
    ['src/voice-core.js', 'voice-core'],
    ['src/send-voice-lib.js', 'send-voice-lib（薄转发）'],
  ];
  for (const [rel, label] of checks) {
    try {
      const m = await import(pathToFileURL(path.join(ROOT, rel)).href);
      ok(Object.keys(m).length > 5, `${label} 可 import`, `${Object.keys(m).length} 个导出`);
    } catch (e) { ok(false, `${label} 可 import`, e.message); }
  }
  const core = await import(pathToFileURL(path.join(ROOT, 'src/voice-core.js')).href);
  const shim = await import(pathToFileURL(path.join(ROOT, 'src/send-voice-lib.js')).href);
  const coreKeys = Object.keys(core).sort();
  const shimKeys = Object.keys(shim).sort();
  ok(coreKeys.every((k) => shimKeys.includes(k)), 'shim 覆盖 voice-core 全部导出',
    shimKeys.length >= coreKeys.length ? `${shimKeys.length} 个` : `core=${coreKeys.length} shim=${shimKeys.length}`);
  // shim 必须是转发而不是实现（防止两份实现again 漂移）
  const shimSrc = read('src/send-voice-lib.js');
  ok(/export\s*(?:\*|\{[\s\S]*\})\s*from\s*'\.\/voice-core\.js'/.test(shimSrc), 'send-voice-lib.js 是纯转发（无独立实现）');
  ok(!/function\s+\w+\s*\(/.test(shimSrc), 'send-voice-lib.js 里没有函数实现');
}

console.log('## 独立工具：交互菜单不许自我递归（P1，曾让工具完全不可用）');
if (!hasVoiceTool()) {
  skipVoiceTool('voice-cli.mjs 的交互菜单断言（q() 是否自我递归、ask() 形参名）');
} else {
  // 由来：一次批量替换把 `await ask(rl, prompt)` 改成了 `await q(prompt)`，
  // 而 q 就是那个包装函数本身 → 双击发语音.cmd 的第一个提示就 RangeError。
  // 这类"函数调用自己"的笔误静态查最省事，而且不依赖交互终端。
  const cli = readTool('voice-cli.mjs');
  ok(/const a = await ask\(rl, prompt\)/.test(cli), 'q() 内部调用 ask(rl, …) 而不是自己');
  ok(!/await q\(prompt\)/.test(cli.replace(/^.*早先.*$/m, '')), '没有残留的 await q(prompt) 自我调用');
  // ask 的形参名也不能叫 q（否则内部 rl.question(q) 语义混乱，且容易再次误替换）
  ok(/function ask\(rl, question\)/.test(cli), 'ask() 的形参不叫 q');
}

console.log('## 各入口 import 的符号都真实存在');
{
  const core = await import(pathToFileURL(path.join(ROOT, 'src/voice-core.js')).href);
  // 桥接侧入口用 ROOT 相对路径；独立工具入口在 voice-tool/（经 ../qq-bridge/src/ 引共享内核）
  const entries = [
    { base: voiceToolDir(), rel: 'voice-gui.mjs', tool: true },
    { base: voiceToolDir(), rel: 'voice-cli.mjs', tool: true },
    { base: ROOT, rel: 'scripts/send-voice.mjs', tool: false },
    { base: ROOT, rel: 'src/bridge.js', tool: false }
  ];
  for (const { base, rel, tool } of entries) {
    const file = path.join(base, rel);
    // 工具不在本仓库里时这两个入口文件本来就不存在 —— 跳过（不是失败）。
    if (!fs.existsSync(file)) { skipVoiceTool(`入口 ${rel}（在仓库上一级的 voice-tool/ 里）`); continue; }
    const src = fs.readFileSync(file, 'utf8');
    const blocks = [...src.matchAll(/import\s*\{([^}]*)\}\s*from\s*'([^']*(?:voice-core|send-voice-lib)[^']*)'/g)];
    if (!blocks.length) { ok(true, `${rel} 不直接依赖语音共享库`); continue; }
    // 独立工具必须指向 qq-bridge 的共享内核，而不是自己复制一份
    if (tool) {
      ok(blocks.every((m) => m[2].includes('qq-bridge/src/')), `${rel} 从 qq-bridge/src/ 引共享内核（不复制实现）`);
    }
    const names = blocks.flatMap((m) => m[1].split(',').map((s) => s.trim()).filter(Boolean));
    const missing = names.filter((n) => !(n in core));
    ok(missing.length === 0, `${rel} 的共享库符号都存在`, missing.length ? `缺：${missing.join(', ')}` : `${names.length} 个`);
  }
}

console.log('## qq-bridge 语音系统：路由与开关');
{
  const bridge = read('src/bridge.js');
  const actions = read('src/console/voice-actions.js');
  for (const route of ["'/api/voice/send'", "'/api/send/voice'", "'/api/socialV2/send-voice'", "'/api/voice/list'", "'/api/socialV2/voices'"]) {
    ok(actions.includes(route), `路由 ${route}`);
  }
  ok(/v2ToolEnabled\('sendVoice'\)/.test(actions), 'AI 路由受 tools.sendVoice 开关控制');
  ok(/voiceBudgetCheck/.test(bridge) && /voiceBudgetCommit/.test(bridge), '语音额度：检查与记账分离');
  ok(/assertOutboundAuditOk/.test(bridge), '语音文件名审计存在');
  ok(/verifyVoiceMessageSent/.test(actions), '发送后回读校验存在');
  ok(/shouldBlockSilentReply\(key\)/.test(actions), 'AI 语音尊重静默模式');
  ok(/allowAbsolutePath/.test(bridge), 'AI 绝对路径受配置约束');
  // 操作者通道不应被 AI 开关挡住（否则默认关闭时你自己也发不了）
  const opStart = actions.indexOf('async function handleOperatorVoiceSend(');
  const agentStart = actions.indexOf('async function handleAiVoiceSend(');
  const opSection = actions.slice(opStart, agentStart);
  ok(opStart > 0 && agentStart > opStart, '操作者与 AI 语音路由分开');
  ok(!/if \(!voice\.enabled\)/.test(opSection), '操作者通道不被 voice.enabled 挡住（默认关闭时仍可手动试发）');
  const agentSection = actions.slice(agentStart, actions.indexOf('async function handleVoicesList(', agentStart));
  ok(/if \(!voice\.enabled\)/.test(agentSection), 'AI 通道受 voice.enabled 挡住');
}

console.log('## qq-bridge 语音系统：MCP 工具与开关映射');
{
  const mcp = read('src/mcp-snowluma-safe.js');
  ok(mcp.includes("'qq_send_voice'"), '注册 qq_send_voice');
  ok(mcp.includes("'qq_list_voices'"), '注册 qq_list_voices');
  ok(!isVoiceOutputEnabled() && !isVoiceOutputEnabled({ enabled: false }), '缺省和显式关闭时禁用语音输出');
  ok(!isVoiceOutputEnabled({ enabled: 'false' }) && isVoiceOutputEnabled({ enabled: 'true' }), '兼容旧版语音输出布尔字符串');
  ok(groupToolNames.sendVoice === VOICE_OUTPUT_TOOLS.join(' / '), 'qq_get_prompt 与 MCP 共用语音输出工具清单');
  ok(SOCIAL_TOOL_DEFAULTS.sendVoice === false && normalizeSocialToolFlags({ sendVoice: true }).sendVoice === true, '共享语音开关默认关闭且可显式启用');
  const ex = JSON.parse(read('config.example.json'));
  // 这一段查的是**「出厂默认就该是关的」**这类契约 —— 权威声明是随仓库发布的
  // config.example.json。**刻意不查用户的 config.json**（早期版本查的是它，两个毛病）：
  //   ① 它是 .gitignore 的本机配置，全新 clone 里不存在 ⇒ 读取直接崩；
  //   ② AI 发语音是受支持的功能，用户按文档打开后，断言**用户当前状态**的测试会变红
  //      —— 测试不该因为用户用了功能而失败；
  //   ③ 用户编辑器给 config.json 写个 UTF-8 BOM 也会让裸 JSON.parse 崩
  //      （桥接自己的 readJsonSafe 有去 BOM，所以生产路径不受影响，但脚本读法粗糙）。
  // 用户当前值只提示、不判定（见下）。
  ok(ex.socialV2?.tools?.sendVoice === false, 'config.example.json: tools.sendVoice=false（出厂默认关）');
  ok(ex.socialV2?.voice?.enabled === false, 'config.example.json: voice.enabled=false（出厂默认关）');
  try {
    const local = JSON.parse(read('config.json').replace(/^\uFEFF/, ''));
    console.log(`  ℹ  你本机的值（仅供参考，不参与判定）：tools.sendVoice=${local.socialV2?.tools?.sendVoice} / voice.enabled=${local.socialV2?.voice?.enabled}`);
  } catch {
    console.log('  ℹ  本机没有 config.json（不入库）—— 本段只查随仓库发布的出厂默认');
  }
}

console.log('## qq-bridge 语音系统：控制台与 preset');
{
  const html = read('public/console.html');
  ok(html.includes('data-v2-tool="sendVoice"'), '控制台有 sendVoice 工具开关');
  ok(html.includes('id="voiceList"') && html.includes('id="voiceSendBtn"'), '控制台有语音库调试面板');
  ok(/api\/voice\/list/.test(html) && /api\/voice\/send/.test(html), '面板调用操作者端点');
  const preset = read(path.join('dsh', 'agent-presets', 'qq-chat-v2', 'agent.cordis.yml'));
  ok(preset.includes('qq_send_voice') && preset.includes('qq_list_voices'), 'qq-chat-v2 人设描述语音能力');
  // 2026-12-08 起语音主路径是正文标记（[voice:…] / [语音:…] / [sing:…]），工具组只是备选，
  // 而且默认不出现在工具表里。人设必须把这两件事都写清楚 —— 旧文案「语音默认关闭」已经不存在了。
  ok(preset.includes('[voice:') && preset.includes('[语音:'), '人设给出 [voice:…] / [语音:…] 标记写法');
  ok(preset.includes('[sing:'), '人设给出 [sing:…] 唱歌标记');
  ok(/看不见就是正常状态/.test(preset), '人设说明语音工具组默认看不见是正常状态');
  // DSH 0.1.7 起守卫的权威实现只有一份，在 qq-agent-presets bundle 里
  // （dsh/agent-presets/<preset>/qq-tool-restrict.mjs 只是 re-export 壳）。
  ok(read(path.join('plugins', 'qq-agent-presets', 'qq-tool-restrict-lean7.mjs')).includes("'mcp__snowluma__'"),
    'preset 白名单前缀放行语音工具');
}

console.log('## 语音链路三个模块（2026-12-08 从 bridge.js 抽出）');
{
  // 抽出来的目的就是「能被单测碰到」：标记解析、GPU 生命周期、串行出站队列。
  // 结构层只钉「导出还在 + bridge 真的在用」，行为由 scripts/test-voice.mjs 覆盖。
  const marks = await import(pathToFileURL(path.join(ROOT, 'src/voice-marks.js')).href);
  ok(typeof marks.parseVoiceMarkers === 'function', 'voice-marks.js 导出 parseVoiceMarkers');
  ok(JSON.stringify(marks.VOICE_MARK_PROFILES) === JSON.stringify(['daily', 'sweet', 'spicy', 'explain', 'coax', 'sad', 'angry', 'sleepy', 'excited', 'whisper']),
    '音色档白名单与预设一致', String(marks.VOICE_MARK_PROFILES));
  ok(Number(marks.VOICE_MARK_MAX_CHARS) > 0, '标记长度上限已定义', String(marks.VOICE_MARK_MAX_CHARS));
  const ensure = await import(pathToFileURL(path.join(ROOT, 'src/voice-ensure.js')).href);
  for (const name of ['ensureCloneService', 'touchVoiceService', 'setVoiceIdleMinutes', 'armVoiceIdleStop', 'reconcileVoiceState']) {
    ok(typeof ensure[name] === 'function', `voice-ensure.js 导出 ${name}`);
  }
  const outbox = await import(pathToFileURL(path.join(ROOT, 'src/voice-outbox.js')).href);
  ok(typeof outbox.createVoiceOutbox === 'function', 'voice-outbox.js 导出 createVoiceOutbox');
  const throws = (() => { try { outbox.createVoiceOutbox({}); return false; } catch { return true; } })();
  ok(throws, 'createVoiceOutbox 缺依赖时立即报错（不许静默建出空队列）');
  const bridgeSrc = read('src/bridge.js');
  for (const spec of ['./voice-ensure.js', './voice-marks.js', './voice-outbox.js']) {
    ok(bridgeSrc.includes(`from '${spec}'`), `bridge.js 使用 ${spec}`);
  }
  ok(/voiceOutbox\./.test(bridgeSrc), 'bridge.js 的语音走串行出站队列');
  // 语音/ASMR/唱歌整组挂在 sendVoice 一个开关下（默认关）。
  const mcp = read('src/mcp-snowluma-safe.js');
  for (const tool of ['qq_send_voice', 'qq_list_voices', 'qq_voice_switch', 'qq_sing_song']) {
    ok(mcp.includes(`'${tool}'`), `MCP 注册 ${tool}`);
  }
}

console.log('## 文档');
{
  // docs/guides/VOICE.md 描述的是仓库上一级那个独立工具（voice-cli.mjs / voice-gui.mjs / 启动器 .cmd），
  // 且在 .gitignore 里（含本机真实路径的本地专属文档，不入库），所以干净 clone 上必然不存在。
  // 缺文件时跳过而不是 ENOENT 崩掉整条回归 —— 注意这是跳过，不是通过。
  const voiceDoc = path.join('docs', 'guides', 'VOICE.md');
  if (exists(voiceDoc)) {
    const voice = read(voiceDoc);
    for (const needle of ['图形界面', 'voice-gui.mjs', 'voice-cli.mjs', '默认是关的', '发语音-图形界面.cmd']) {
      ok(voice.includes(needle), 'docs/guides/VOICE.md 提到「' + needle + '」');
    }
  } else {
    console.log('  ⏭  跳过：docs/guides/VOICE.md 的内容断言（该文档随 ../voice-tool/ 一起分发，本机没有）');
    console.log(`     想跑这些断言：把 voice-tool/ 放到 ${voiceToolDir()}（或设 QQ_BRIDGE_VOICE_TOOL_DIR），并放入它的 VOICE.md。`);
    console.log('     注意：这是跳过，不是通过 —— 本机没有覆盖到这部分。');
  }
  ok(read('docs/README.md').includes('FOLDER_MAP.md'), 'docs/README.md 索引链接到 FOLDER_MAP.md');
  ok(exists(path.join('docs', 'FOLDER_MAP.md')), 'docs/FOLDER_MAP.md 存在');
}

console.log('## 独立工具的配置解析（env → voice-tool/config.json → ../qq-bridge/config.json → 默认值）');
if (!hasVoiceTool()) {
  skipVoiceTool('voice-cli.mjs / voice-gui.mjs 的配置解析断言（5 个环境变量、两个 config.json 的读取顺序、SnowLuma 默认路径、共享内核指向）及其 config.json/config.example.json 一致性');
} else {
  const cli = readTool('voice-cli.mjs');
  const gui = readTool('voice-gui.mjs');
  for (const [label, src] of [['voice-cli.mjs', cli], ['voice-gui.mjs', gui]]) {
    ok(/SNOWLUMA_HTTP_URL/.test(src) && /SNOWLUMA_TOKEN/.test(src) && /SNOWLUMA_HOME/.test(src)
      && /VOICE_DIR/.test(src) && /FFMPEG_PATH/.test(src), `${label} 认全部 5 个环境变量`);
    ok(/voice-tool|__dirname, 'config\.json'/.test(src) || /LOCAL_CONFIG_PATH/.test(src), `${label} 读自己的 config.json`);
    ok(/LEGACY_CONFIG_PATH|'\.\.', 'qq-bridge'/.test(src), `${label} 兼容读 ../qq-bridge/config.json`);
    ok(/DEFAULT_SNOWLUMA_HOME/.test(src), `${label} 带内置 SnowLuma 默认路径`);
    ok(/qq-bridge\/src\/voice-core\.js/.test(src), `${label} 共享内核指向 qq-bridge（单一实现）`);
  }
  const cfg = JSON.parse(readTool('config.json'));
  const ex = JSON.parse(readTool('config.example.json'));
  // config.example.json 里的 "_comment*" 只是给人看的说明键，不参与比较
  const keys = (o) => Object.keys(o).filter((k) => !k.startsWith('_')).sort();
  ok(JSON.stringify(keys(cfg)) === JSON.stringify(keys(ex)),
    'config.json 与 config.example.json 顶层键一致', keys(cfg).join(', '));
  ok(String(cfg.voice?.voiceDir ?? '').includes('qq-bridge/audio'),
    'config.json 默认仍用 qq-bridge/audio（用户已有音频继续可见）', String(cfg.voice?.voiceDir));
  ok(!/^(?:[A-Za-z]:[\\/]|\\\\)/.test(String(cfg.voice?.voiceDir)),
    'voiceDir 是相对路径（不写死本机绝对路径，便于拷贝）');
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
if (fail > 0) process.exit(1);
