// ComfyUI 自建工作流 MCP server（stdio）。由 DSH 的 MCP 客户端 spawn。
//
// 为什么要有它：
//   QQ 里的她没有任何本地文件/命令行能力，以前只能调 DSH 插件那个
//   generate_image(workflow="某个预设名")，画风、构图、denoise 全被预设 JSON 写死，
//   51 个 LoRA / 2 个 ControlNet / 45 个采样器基本闲置。
//   这个 server 把 tools/comfy_flow.py 包成积木：她自己选底座、自己叠 LoRA、
//   自己上 ControlNet、自己开二次采样，也能直接提交一整张手写节点图。
//
// 安全设计：
// - 只跑一个固定的本地脚本（tools/comfy_flow.py），参数白名单化，不拼 shell 字符串。
// - 只写 refs/out 出图目录，不删不改任何已有文件。
// - 不联网：只打 127.0.0.1:8188（本机 ComfyUI）。
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { inspectDrawPrompt, needsIllustrationReview, reviewDrawing } from './draw-prompt.js';
import { directPrompt } from './draw-director.js';
import { planDrawPrompt, promptFeatureSummary, promptRewriteAdvice, listPromptTemplates } from './draw-prompt-plan.js';
import { recordPromptStats, recommendPromptHints } from './draw-prompt-stats.js';
import { buildBrief } from './draw-brief.js';
import { speedPlan } from './draw-speed.js';
import { recommendTuning, recordTuning, readTuning } from './draw-tuning.js';
import { normalizeLoras, selectLoras } from './mcp-comfy-options.js';
import { recordFeedback, recommendRecipes, planPrompt } from './draw-feedback.js';
import { applyDrawRecipe, listDrawRecipes, lintDrawRecipe, readDrawRecipe, recordDrawRecipeUse, rememberDrawRecipe } from './draw-recipes.js';
// 参数转译与质量判定抽在 draw-gate.js：桥接发图闸、MCP、验收脚本共用同一份口径。
import { drawVerdict, drawGateSoft, routeDraw, translateFlowArgs, translateHq2Args, drawStatsLine, localDrawFailure,
  draftReceiptLine, identityGate, identityReceiptLine, jobReceiptLines, recipeLintLine } from './draw-gate.js';
import { resolveMcpImageOutput, resolveMcpImagePath, stageMcpImageUrl, removeMcpTemporaryImage } from './mcp-image-paths.js';

const REPO = fileURLToPath(new URL('../', import.meta.url));
const FLOW = path.join(REPO, 'tools', 'comfy_flow.py');
const HQ2 = path.join(REPO, 'tools', 'draw_hq2.py');
const REFS = path.join(REPO, 'tools', 'refs.py');
const IMG_COMPARE = path.join(REPO, 'tools', 'img_compare.py'); // 身份对照：并排拼生成图 vs 官方参考
const ANIME_TAGS = path.join(REPO, 'tools', 'anime_tags.py'); // 中文→Danbooru 标签库
const AUDIT = path.join(REPO, 'tools', 'audit_sheet.py'); // 九宫格、定位分区和检测到的脸手放大块
const PRESCREEN = path.join(REPO, 'tools', 'detail_prescreen.py');
const QA = path.join(REPO, 'tools', 'qa.py'); // 出图总检：技术关 + 参数关 + 结构关，一份 verdict
const DRAW_RECIPE_FILE = process.env.QQB_DRAW_RECIPES_FILE || path.join(REPO, 'state', 'draw-recipes.json');
const PROMPT_STATS_FILE = process.env.QQB_DRAW_PROMPT_STATS_FILE || path.join(path.dirname(DRAW_RECIPE_FILE), 'draw-prompt-stats.json');
const ANIME_TAGS_FILE = path.join(REPO, 'refs', 'anime', 'anime-zh.json');
let _ANIME_TAGS = null, _ANIME_TAGS_SIG = '';
function loadAnimeTags() {
  try {
    const st = fs.statSync(ANIME_TAGS_FILE);
    const sig = st.mtimeMs + ':' + st.size;
    if (_ANIME_TAGS && sig === _ANIME_TAGS_SIG) return _ANIME_TAGS;
    const raw = JSON.parse(fs.readFileSync(ANIME_TAGS_FILE, 'utf8'));
    if (Array.isArray(raw)) { _ANIME_TAGS = raw; _ANIME_TAGS_SIG = sig; }
  } catch { /* 标签库缺失时按无字典运行 */ }
  return _ANIME_TAGS || [];
}
// Legacy Qwen sizing only. The review verdict is owned by qa.py.
const EXPLICIT_RE = new RegExp(
  '(?:^|[,\\s])(?:nude|naked|topless|pussy|vagina|labia|clitoris|vulva|nipple|areola|'
  + 'spread legs|penetration|explicit|nsfw)(?:$|[,\\s])'
  + '|裸体|全裸|赤裸|裸身|露骨|阴部|阴唇|私处|下体|乳晕|张开双腿|m字腿',
  'i'); // 结构预筛：YOLO 查脸/手数量与位置
// 预筛要 torch+ultralytics，只能跑在 ComfyUI 的 venv 里
const TUNING_FILE = process.env.QQB_DRAW_TUNING_FILE || path.join(path.dirname(DRAW_RECIPE_FILE), 'draw-tuning.json');
const FEEDBACK_FILE = process.env.QQB_DRAW_FEEDBACK_FILE || path.join(path.dirname(DRAW_RECIPE_FILE), 'draw-feedback.json');
const COMFY_PY = process.env.COMFY_PY || 'F:/Comfy-Desktop/ComfyUI-Installs/ComfyUI/ComfyUI/.venv/Scripts/python.exe';
const PY_CANDIDATES = [
  process.env.DSH_PYTHON,
  path.join(homedir(), '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'python.exe'),
  'python',
].filter(Boolean);
let PY = null;

const TIMEOUT = 660000; // Qwen 首跑要加载模型，给足 11 分钟

function errorMessage(error) {
  if (error && typeof error.message === 'string' && error.message.trim()) return error.message;
  if (typeof error === 'string') return error;
  try {
    const serialized = JSON.stringify(error);
    return typeof serialized === 'string' ? serialized : String(error);
  } catch { return String(error); }
}

/** 推荐、调参和效果反馈共用：风格缺省统一 auto，显式风格原样保留。 */
export function resolveDrawStyle(style) {
  return typeof style === 'string' && style.trim() ? style : 'auto';
}

function runScript(script, args, timeout = TIMEOUT) {
  const vision = args.includes('--visual-target') || args.includes('--finish-strength') || args.includes('--draft-variants') || (script === HQ2 && args.some(k => ['--rank-ref', '--pose-ref', '--repair-regions'].includes(k)))
    || (script === FLOW && args.includes('--controlnet2'));
  const candidates = vision ? [...new Set([COMFY_PY, ...PY_CANDIDATES])] : PY_CANDIDATES;
  return new Promise((resolve, reject) => {
    const tryAt = (i) => {
      if (i >= candidates.length) return reject(new Error('找不到可用的 python 解释器'));
      execFile(candidates[i], [script, ...args], {
        windowsHide: true, cwd: REPO,
        timeout,
        maxBuffer: 24 * 1024 * 1024,
        env: { ...process.env, DSH_PYTHON: candidates[i], PYTHONIOENCODING: 'utf-8' },
      }, (err, stdout, stderr) => {
        if (err && err.code === 'ENOENT' && i + 1 < candidates.length) return tryAt(i + 1);
        PY = candidates[i];
        resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') });
      });
    };
    tryAt(0);
  });
}

function runFlow(args, timeout = TIMEOUT) {
  return runScript(FLOW, args, timeout);
}

function runHq2(args) {
  // QQ allows 725 s. Reserve 25 s for download/encoding and 30 s for QA and delivery.
  if (args.includes('--no-hires')) return runScript(HQ2, args);
  return runScript(HQ2, [...args, '--timeout', '670'], 695000);
}

// 用 ComfyUI 的 venv 跑需要 torch/ultralytics 的脚本（预筛）
function runComfyPy(args, timeout = 300000) {
  return new Promise((resolve, reject) => {
    execFile(COMFY_PY, [PRESCREEN, ...args], {
      windowsHide: true, cwd: REPO, timeout, maxBuffer: 24 * 1024 * 1024,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    }, (err, stdout, stderr) => {
      if (err && err.code === 'ENOENT') return reject(new Error('找不到 ComfyUI 的 python：' + COMFY_PY));
      resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

function resolveEditImage(value) {
  return resolveMcpImagePath(value);
}

async function runReferenceEdit(args, input) {
  let original, guide;
  try {
    original = resolveEditImage(input.image);
    if (input.edit_reference) guide = resolveEditImage(input.edit_reference);
  } catch {
    return { stderr: '找不到可用的改图素材。请重新保存 QQ 原图，图库参考请先用 refs_pick 暂存。' };
  }
  args.push('--edit-mode', input.edit_mode);
  if (!guide) return runFlow([...args, '--image', original]);

  let dir, combined;
  try {
    const pick = path.join(REPO, 'refs', 'pick');
    mkdirSync(pick, { recursive: true });
    if (path.relative(realpathSync(REPO), realpathSync(pick)) !== path.join('refs', 'pick')) {
      return { stderr: '参考图暂存目录异常，请检查 refs/pick。' };
    }
    dir = mkdtempSync(path.join(pick, '.edit-'));
    combined = path.join(dir, 'reference.png');
    const comp = await runScript(REFS, ['compose', guide, '--her', original, '--height', '896', '--out', combined], 30000);
    if (comp.err) return comp;
    return await runFlow([...args, '--image', combined, '--paired-reference']);
  } finally {
    if (combined) {
      try { unlinkSync(combined); } catch {}
    }
    if (dir) {
      try { rmdirSync(dir); } catch {}
    }
  }
}

function text(s) {
  return { content: [{ type: 'text', text: String(s) }] };
}

function parseJson(stdout) {
  try { return JSON.parse(stdout); } catch { return null; }
}

const checkStyleSchema = z.enum(['standard', 'monochrome', 'soft', 'low_key']).optional()
  .describe('技术自检风格。按原请求选择 standard 常规、monochrome 黑白、soft 柔焦或 low_key 暗调');

async function checkScore(p, checkStyle, preview = false) {
  const args = ['check'];
  if (checkStyle) args.push('--check-style', checkStyle);
  if (preview) args.push('--preview');
  const r = await runFlow([...args, '--', p], 120000);
  const result = parseJson(r.stdout);
  return Number.isFinite(result?.score) ? result : null;
}

function checkAdvice(report) {
  const findings = report?.diagnostics || [];
  const severe = findings.filter((item) => item.severity === 'high');
  const hints = [...new Set([...severe, ...findings].map((item) => item.hint).filter(Boolean))];
  return hints.slice(0, 2).map((hint) => '可调整项 ' + hint);
}

// 出图总检：技术分 + 参数关 + YOLO 结构关，一条命令出 verdict；露骨内容只记录不强制复核。
// 用 qa.py 而不是自己拼，是因为桥接发图闸读的是同一份判定（按 sha256 记账），
// 两边各写一套迟早走偏：这边说通过、那边说待复核，图就卡在中间。
async function runQa(p, { record = true, style = null, faces = null, adultIllustration = false,
  identitySrc = null, minIdentity = null, handProbe = false } = {}) {
  const args = ['--json'];
  if (adultIllustration) args.push('--explicit');
  if (record) args.push('--record');
  if (style) args.push('--style', style);
  if (faces != null) args.push('--faces', String(faces));
  if (minIdentity != null) {
    const min = Number(minIdentity);
    if (!Number.isFinite(min) || min < 0 || min > 1) {
      return { verdict: 'FAIL', score: null, reasons: ['min_identity 必须在 0 到 1 之间，收到 ' + JSON.stringify(minIdentity)],
        warns: [], identity: null, detector: 'unknown', faces: null, hands: null, want_faces: null };
    }
    args.push('--min-identity', String(min));
  }
  // 身份对照源图走和其他图片输入同一套路径校验；失败直接给清晰 FAIL，不让 qa 因坏路径崩掉。
  if (identitySrc) {
    let src;
    try { src = resolveMcpImagePath(identitySrc); }
    catch (error) {
      return { verdict: 'FAIL', score: null, reasons: ['身份对照源图不可用：' + errorMessage(error)],
        warns: [], identity: null, detector: 'unknown', faces: null, hands: null, want_faces: null };
    }
    args.push('--identity-src', src);
  }
  if (handProbe) args.push('--hand-probe');
  const r = await runScript(QA, [...args, '--', p], 300000);
  const parsed = parseJson(r.stdout);
  if (Array.isArray(parsed) && parsed.length) return parsed[0];
  return null;
}

function qaLine(qa) {
  if (!qa) return 'VERDICT=UNKNOWN（qa.py 没输出，按未通过处理）';
  const bits = ['VERDICT=' + (qa.verdict || 'UNKNOWN')];
  if (Number.isFinite(qa.score)) bits.push('技术分 ' + qa.score);
  bits.push('结构 detector=' + (qa.detector || '?')
    + ' 脸 ' + (qa.faces == null ? '?' : qa.faces)
    + '/' + (qa.want_faces == null ? '?' : '期望 ' + qa.want_faces)
    + ' 手 ' + (qa.hands == null ? '?' : qa.hands));
  if (qa.backgroundReview) bits.push(qa.backgroundReview);
  return bits.join(' · ');
}

// 【2026-11-19】LoRA 底座校验用：缓存 comfy_flow catalog 的 lora 行（含 name/base/label）。
// 目录/角色表/触发词文件变化后 30 秒内自动失效，避免新装 LoRA 或改卡必须重启 MCP。
let _LORA_ROWS = null;
let _LORA_CACHE_AT = 0;
let _LORA_CACHE_SIG = '';
function loraCacheSignature() {
  const files = [
    path.join(REPO, 'tools', 'lora_cards.json'),
    path.join(REPO, 'state', 'lora-cn.json'),
    path.join(REPO, 'state', 'lora-aliases.json'),
    path.join(REPO, 'state', 'lora-triggers.json'),
    path.join(REPO, 'state', 'lora-trigger-overrides.json'),
    path.join(REPO, 'state', 'lora-card-overrides.json'),
    path.join(REPO, 'state', 'lora-meta.json'),
    path.join(REPO, 'config.json'),
  ];
  const parts = [];
  for (const file of files) {
    try { const st = fs.statSync(file); parts.push(file + ':' + st.mtimeMs + ':' + st.size); }
    catch { parts.push(file + ':-'); }
  }
  return parts.join('|');
}
async function loraRows() {
  const now = Date.now();
  const sig = loraCacheSignature();
  if (_LORA_ROWS && now - _LORA_CACHE_AT < 30000 && sig === _LORA_CACHE_SIG) return _LORA_ROWS;
  try {
    const r = await runFlow(['catalog', '--kind', 'lora', '--json'], 120000);
    const j = parseJson(r.stdout);
    if (Array.isArray(j?.loras) && j.loras.length) {
      _LORA_ROWS = j.loras;
      _LORA_CACHE_AT = now;
      _LORA_CACHE_SIG = sig;
    }
  } catch {}
  return _LORA_ROWS || [];
}
// ---------------------------------------------------------------------------
// 尺寸档位：和 tools/comfy_flow.py 的 FRAMING 同一张表，只在「调用方只给一维」
// 时用来补另一维。
// ---------------------------------------------------------------------------
const FRAMING_SIZES = {
  portrait: [896, 1216],
  full_body: [832, 1216],
  square: [1024, 1024],
  landscape: [1216, 832],
  wide: [1344, 768],
};
const DEFAULT_FRAMING = 'portrait';
const r8 = (v) => Math.max(64, Math.round(v / 8) * 8); // 对齐 8，跟 comfy_flow._r8 一致

// ---------------------------------------------------------------------------
// 失败信息脱敏。python 的 stderr 原文一旦原样回给模型，里面就有本机绝对路径
// （C:/Users/.../python.exe）、Traceback 栈帧，还有 execFile 拼出来的整条命令行
// ——那条命令行里就是整段 prompt。这些都会被复述进群，所以失败出口统一过这里：
//   1. 统一换行；
//   2. 仓库根 E:/qq-bridge → 空串，保留 tools/comfy_flow.py 这种相对信息；
//   3. 其它盘符 / UNC 路径只留文件名；
//   4. 有 Traceback 就丢掉 Traceback 行、File "..." 栈帧、^^^ 指示行，只留异常行；
//   5. 整行剥掉 "Command failed: <整条命令>"；
//   6. 压掉多余空白，按词边界截到 FAIL_MAX 字。
// ---------------------------------------------------------------------------
const FAIL_MAX = 700;
const REPO_ROOT_RE = /[A-Za-z]:[\\/]qq-bridge[\\/]*/gi;
// 前面不能直接接字母数字，否则 http:// 里的 "p:/" 会被当成盘符吃掉
const WIN_ABS_RE = /(?<![A-Za-z0-9])(?:[A-Za-z]:[\\/]|\\\\[^\s\\/]+[\\/][^\s\\/]+[\\/])(?:[^\s\\/:*?"<>|]*[\\/])*([^\s\\/:*?"<>|]+)/g;

function dropTraceback(s) {
  if (!/Traceback \(most recent call last\)/.test(s)) return s;
  const kept = [];
  let inFrame = false;
  for (const line of s.split('\n')) {
    if (/^\s*Traceback \(most recent call last\)/.test(line)) continue;
    if (/^\s*File\s+"/.test(line)) { inFrame = true; continue; }
    if (/^\s*[~^]+\s*$/.test(line)) continue;
    if (inFrame && /^\s/.test(line)) continue; // 栈帧下面的源码行
    inFrame = false;
    kept.push(line);
  }
  return kept.join('\n');
}

function clipAtWord(s, max = FAIL_MAX) {
  if (s.length <= max) return s;
  const head = s.slice(0, max);
  const cut = Math.max(head.lastIndexOf(' '), head.lastIndexOf('\n'));
  return (cut > max * 0.6 ? head.slice(0, cut) : head).trimEnd() + '…';
}

function sanitizeFailure(raw) {
  let s = String(raw ?? '').replace(/\r\n?/g, '\n');
  if (!s.trim()) return '';
  s = s.replace(/Command failed:[^\n]*/g, '\n'); // 整条命令行带着 prompt，整行丢
  s = s.replace(REPO_ROOT_RE, '');
  s = s.replace(WIN_ABS_RE, (_m, base) => base);
  s = dropTraceback(s);
  s = s.split('\n')
    .map((line) => line.replace(/[ \t\u00a0]{2,}/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
  return clipAtWord(s);
}

const server = new McpServer({ name: 'comfy', version: '1.0.0' });

// ---------------------------------------------------------------------------
server.tool(
  'comfy_catalog',
  '列出本机底模、Qwen unet/vae/clip、LoRA、ControlNet、采样器、调度器。LoRA 按 baseKind 匹配底模，base 保留原始标签，可能是 unknown。'
  + '查角色用 kind="lora" 加 query。triggers 是实际触发词，空值时靠外观描述。identity_tags 是不含原服装的外观提示。',
  {
    kind: z.enum(['ckpt', 'unet', 'vae', 'clip', 'cn', 'lora', 'sampler', 'scheduler', 'upscale']).optional()
      .describe('只看某一类；不填就全给'),
    query: z.string().max(100).optional().describe('在 LoRA 文件名、别名和触发词里找关键词；填了即按 LoRA 搜'),
    base: z.enum(['illustrious', 'qwen21']).optional().describe('只列对应底座的 LoRA'),
  },
  async ({ kind, query, base }) => {
    const args = ['catalog', '--json'];
    if (query?.trim()) args.push('--kind', 'lora');
    else if (kind) args.push('--kind', kind);
    if (base) args.push('--base', base);
    const r = await runFlow(args, 120000);
    if (r.err && !r.stdout) return { ...text('列清单失败：' + (r.stderr || r.err.message).slice(0, 800)), isError: true };
    if (query?.trim()) {
      const rows = parseJson(r.stdout)?.loras;
      if (!Array.isArray(rows)) return { ...text('没能读取 LoRA 清单'), isError: true };
      const tokens = query.toLowerCase().trim().split(/\s+/);
      const found = rows.filter((row) => {
        const variants = Array.isArray(row.variants) ? row.variants : [];
        const label = [row.name, row.label, row.cn, row.triggers, row.outfit_trigger, row.notes || '',
          ...(row.aliases || []), ...(row.identity_tags || []), ...(row.outfit_tags || []),
          ...variants.flatMap(v => [v.name, v.trigger, ...(v.aliases || []), ...(v.identity_add || []), v.notes || ''])]
          .join(' ').toLowerCase();
        return tokens.every((word) => label.includes(word));
      });
      return text(found.length ? JSON.stringify({ loras: found.slice(0, 16), total: found.length }, null, 1)
        : '没有找到匹配的本地 LoRA。可换角色中英文名，或用参考图和文字。');
    }
    return text(r.stdout.trim());
  }
);

server.tool(
  'comfy_nodes',
  '查 ComfyUI 的节点：不填参数给节点总数；给 keyword 模糊搜节点名（自己发现新玩法用）；给 name 看这个节点要哪些输入、输出几路。'
  + '拼自定义节点图（comfy_graph）之前用它核对连线，别凭记忆写。',
  {
    keyword: z.string().optional().describe('节点名关键字，如 qwen / upscale / controlnet'),
    name: z.string().optional().describe('精确节点名，如 TextEncodeQwenImage21'),
  },
  async ({ keyword, name }) => {
    const args = ['nodes'];
    if (keyword) args.push('-k', keyword);
    if (name) args.push('--name', name);
    const r = await runFlow(args, 120000);
    return text(String(r.stdout || r.stderr).trim().slice(0, 9000));
  }
);

server.tool(
  'comfy_recipes',
  '管理已经通过质量闸的本地画法配方。配方保存提示词、底模、LoRA、尺寸和采样参数，不保存图片路径。先 list 找配方，再把 id 传给 comfy_draw 的 recipe_id。get 会返回完整提示词供核对。',
  {
    action: z.enum(['list', 'get', 'recommend', 'feedback']).describe('list 列表，get 详情，recommend 按主题风格推荐，feedback 仅记录用户明确给出的评价'),
    prompt: z.string().optional(),
    style: z.string().optional(),
    liked: z.boolean().optional(),
    id: z.string().max(40).optional().describe('get 时传配方 id，例如回执中的 RECIPE_ID=dr-...'),
  },
  async ({ action, id, prompt, style, liked }) => {
    if (action === 'recommend') {
      const available = new Set(listDrawRecipes(DRAW_RECIPE_FILE).map(row => row.id));
      const rows = recommendRecipes({ prompt, style: resolveDrawStyle(style), limit: 20 }, FEEDBACK_FILE);
      return text(JSON.stringify(rows.filter(row => available.has(row.recipe)).slice(0, 5)));
    }
    if (action === 'list') {
      const rows = listDrawRecipes(DRAW_RECIPE_FILE, { lint: true });
      if (!rows.length) return text('还没有保存的画法配方。');
      const warns = rows.filter(row => row.lintOk === false || (row.lintNotes || 0) > 0);
      const lintLines = [];
      for (const row of warns) {
        const full = readDrawRecipe(DRAW_RECIPE_FILE, row.id);
        const notes = (full ? lintDrawRecipe(full).notes : []) || [];
        const shown = notes.slice(0, 4);
        const more = notes.length > shown.length ? '；…共 ' + notes.length + ' 条' : '';
        const detail = shown.length ? shown.join('；') : 'lintNotes=' + (row.lintNotes ?? '?');
        lintLines.push('· ' + row.id + ' ' + (row.name || '') + '：' + detail + more);
      }
      const body = JSON.stringify({ recipes: rows }, null, 1);
      return text(lintLines.length
        ? body + '\n\n配方 lint 提醒（复用/保存时清洗，不阻止复用）：\n' + lintLines.join('\n')
        : body);
    }
    if (!id) return { ...text('get 配方时必须传 id。'), isError: true };
    const rows = listDrawRecipes(DRAW_RECIPE_FILE);
    const recipe = rows.find(row => row.id === id);
    if (!recipe) return { ...text('没有找到这个画法配方。先用 action=list 查看当前配方。'), isError: true };
    if (action === 'feedback') {
      if (liked == null) return { ...text('需要明确 liked 评价。'), isError: true };
      recordFeedback({ recipe: id, liked, style: resolveDrawStyle(style), prompt }, FEEDBACK_FILE);
      const recipe = readDrawRecipe(DRAW_RECIPE_FILE, id);
      const lora = recipe?.loras?.length === 1 && recipe.loras[0];
      if (lora?.name && Number.isFinite(lora.weight) && recipe.base === 'illustrious') {
        try {
          recordTuning(TUNING_FILE, { base: recipe.base, ckpt: recipe.ckpt || 'waiIllustriousSDXL_v170.safetensors',
            lora: lora.name, style: resolveDrawStyle(recipe.check_style), weight: lora.weight, liked });
        } catch { return text('已记录配方评价，角色调参记录未写入。'); }
      }
      return text('已记录配方评价。');
    }
    const full = readDrawRecipe(DRAW_RECIPE_FILE, id);
    return text(full ? JSON.stringify(full, null, 1) : '没有找到这个画法配方。');
  }
);

server.tool(
  'comfy_prompt',
  '提示词规划与体检（本地光辉/千问和云端通用）。写提示词前或出图失败重写时先用它：把用户原话和草稿整理成对应通道的格式，清理本地参数/LoRA 前缀/重复标签/堆砌质量词，补角色卡锚点和缺失项，返回完整 prompt、negative、0–100 完整度、缺项建议与看图核对项。'
  + 'target=illustrious 输出英文短标签；qwen21 输出中文自然句；cloud 输出自然语言画面描述（不带 LoRA 文件名/steps/hires/denoise，避免标签堆和质量词堆）。'
  + '传 character 可查本机角色卡并补触发词/外观锚点；enhance=false 只体检不改写。',
  {
    brief: z.string().max(2400).optional().describe('用户原话或画面需求，保留全部硬要求'),
    prompt: z.string().max(4000).optional().describe('已有草稿提示词；不传则按 brief 起草'),
    target: z.enum(['auto', 'illustrious', 'qwen21', 'cloud']).optional().describe('目标通道：illustrious 本地光辉英文标签、qwen21 本地千问中文自然句、cloud 云端自然语言；auto 按底模/文字判断'),
    style: z.string().max(80).optional().describe('画风提示：auto/standard/monochrome/soft/low_key，或云端如 photo/illustration/watercolor'),
    negative: z.string().max(2000).optional().describe('本地负向草稿；云端会忽略 negative 并提示改写成正向描述'),
    character: z.string().trim().min(1).max(120).optional().describe('本机角色名或中文别名，会查角色卡补触发词/外观锚点和回避项'),
    character_identity: z.boolean().optional().describe('是否补角色外观锚点，默认 true'),
    consider_history: z.boolean().optional().describe('默认 true，参考本机提示词维度历史通过率给出建议'),
    template: z.enum(['portrait', 'full_body', 'duo', 'handoff', 'rain_night', 'flower_shop', 'indoor_window', 'seaside', 'product', 'landscape']).optional()
      .describe('场景模板：' + listPromptTemplates().map(x => x.key + '=' + x.label).join('、')),
    aspect: z.string().max(40).optional().describe('画幅/方向提示：portrait/landscape/square 或竖构图/横构图/方构图'),
    language: z.enum(['zh', 'en']).optional().describe('云端自然语言输出语言；默认跟随 brief/prompt'),
    naturalize: z.boolean().optional().describe('云端标签堆自动整理成自然语言段落，默认 true；传 false 只体检不改写'),
    enhance: z.boolean().optional().describe('默认 true 补缺项；false 只清理和检查'),
    edit: z.boolean().optional().describe('参考编辑/局部改图时传 true，避免把改图描述当新场景扩写'),
  },
  async (input) => {
    let card = null;
    const notes = [];
    if (input.character) {
      const rows = await loraRows();
      const picked = selectLoras([{ name: input.character }], rows);
      if (picked.errors.length) return { ...text(picked.errors.join('\n')), isError: true };
      const row = picked.selected[0]?.row || null;
      if (row) {
        const triggers = String(row.triggers || '').split(/[,，、;；]/).map(x => x.trim()).filter(Boolean);
        card = {
          name: row.name, label: row.label, cn: row.cn, aliases: row.aliases || [],
          triggers, identity: row.identity_tags || [], outfit: row.outfit_tags || [],
          avoid: row.avoid || [], notes: row.notes || '', variants: row.variants || [],
          recommended_weight: row.recommended_weight ?? null,
        };
      } else {
        notes.push('未在 LoRA 目录找到角色卡：「' + input.character + '」');
      }
    }
    const plan = planDrawPrompt({ ...input, character: card, tagItems: loadAnimeTags() });
    if (input.consider_history !== false) {
      const history = recommendPromptHints(PROMPT_STATS_FILE, { target: plan.target });
      plan.history = history;
      if (history.hints?.length) plan.notes.push(...history.hints.map(h => h.text));
    }
    if (notes.length) plan.notes = [...new Set([...notes, ...(plan.notes || [])])];
    return text(JSON.stringify(plan, null, 1));
  }
);

server.tool(
  'comfy_draw',
  '用本地 ComfyUI 现场拼节点图出图，没有预设工作流。**画图前先读 docs/DRAW-SDXL.md 的「参数速查表」，照表抄 size/steps/hires/face/upscale；读不到就按默认参数直接画，别凭印象写。** '
  + '【走哪条线】文生图默认光辉 illustrious；局部改色用光辉 img2img，denoise 默认 0.5，省略 edit_mode，brief 写明只改哪个部位的颜色。其他单图编辑默认千问 restyle；带 ckpt / denoise / controlnet 一律走光辉。 '
  + '【挂角色】先 comfy_catalog(kind="lora", query=角色) 拿触发词、推荐权重、底座，再按角色设定写发色瞳色服饰，最后才传 loras（可用中文名，权重可省）。回执里 [lora] 已挂…（触发词 X，权重 Y）是实际生效值，不像就先核这一行。底座不匹配（千问 LoRA 配光辉 / 光辉角色卡配千问 / 视频 LoRA）会在提交前拦下，只有 allow_mismatch=true 才放行。 '
  + '【改图】光辉 img2img：传 image + 描述改动，denoise 控幅度（0.45 起，0.55 是定稿档）；要锁构图用 canny，要锁姿势用 depth（直接取 refs 里 __depth 那批）。千问参考编辑：base=qwen21 + image + edit_mode（outfit 换装 / pose 换动作 / restyle 换画风），第二张目标参考传 edit_reference。 '
  + '【经验复用】合意且 PASS/WARN 的本地图可传 save_recipe 保存；之后先 comfy_recipes(action="list")，再用 recipe_id 复用。配方只继承未显式覆盖的底模、LoRA、画幅和采样参数，新主体和动作必须重写。 '
  + '【提示词】先自写草稿，需要整理/体检时调用 comfy_prompt（target=illustrious/qwen21/cloud），它会补缺项并返回完整度、建议和角色卡锚点；复杂图仍可用 brief+preview_prompt+augment_prompt 复核，prompt_template 可套用立绘/双人/雨夜/花店等场景模板。 '
  + '【出图后】自检默认开、及格线 85。NEED_EYES 先 comfy_audit(path) 看拼版，逐块确认后用 comfy_audit(path, confirm=true) 记账。只出拼版不算确认。按手腕核对左右手与道具接触点，检测框合并也不能跳过。默认严格质量闸：PASS/WARN 可发，NEED_EYES 需绑定复核，FAIL/未知/缺记录不可发；排障时才显式设置 QQB_DRAW_SOFT=1 临时软闸。img2img 自动算保真，要硬拦再传 min_fidelity。 '
  + '【默认值】不传 size：光辉 896×1216 + 两段 hires ×1.68 → 1504×2040；千问 1024×1536（上限 4096 长边，hires/upscale 同样可用）。成片默认不超分，要像素超分才传 upscale。对比 LoRA 时固定 seed 和采样参数，定稿保留二次采样。超时按回执中的 prompt_id 核对原任务。',
  {
    plan_character: z.string().trim().min(1).max(240).optional().describe('仅预检时按角色名合查角色卡、权重和配方，不自动套用。'),
    speed_mode: z.enum(['direct','balanced','studio']).optional().describe('hq2 高清直出、2 张试稿、3 张试稿。定稿质量不变，人工选图另开 draft_only。'),
    draft_steps: z.union([z.literal(12), z.literal(20)]).optional().describe('只覆盖试稿步数。'),
    repair_first: z.boolean().optional().describe('hq2 单人技术检查失败时先尝试小区域局修并复核。'),
    preview_prompt: z.boolean().optional().describe('传 true 仅查文字冲突和缺项，含画风、材质、站位、握点和换装范围。不出图，带 plan_character 时会查目录。修订后去掉本参数再画。'),
    prompt_template: z.enum(['portrait', 'full_body', 'duo', 'handoff', 'rain_night', 'flower_shop', 'indoor_window', 'seaside', 'product', 'landscape']).optional()
      .describe('套用场景模板补全构图/光线/背景约束（与 comfy_prompt 同表），可配合 preview_prompt 先看效果。'),
    adult_illustration: z.boolean().optional().describe('成人向插画传 true，仅开启预检与质量提示，不再强制人工复核。背景配色提示仅供定位，不自动改词或叠加模型。'),
    no_makeup: z.boolean().optional().describe('千问写实人像传 true 关闭补妆。换装与换姿势默认保留原妆。'),
    recipe_id: z.string().max(40).optional().describe('复用已保存配方。省略 prompt 时沿用配方提示词，显式传入的 prompt 会覆盖配方提示词；未传的底模、LoRA、尺寸和采样参数沿用配方。先用 comfy_recipes(action="list") 查 id。'),
    reuse_identity: z.boolean().optional().describe('同一对人物换动作时传 true、光辉 recipe_id、新 prompt 和 spatial.left/right。只沿用左右身份词和共用画风，显式新值优先。LoRA、采样等按需另传。'),
    save_recipe: z.string().max(80).optional().describe('质量判定 PASS/WARN 后保存本次画法，例如 save_recipe="花店角色立绘"。FAIL、NEED_EYES 或未开启检查时不会保存。'),
    prompt: z.string().optional().describe('光辉用英文短标签，千问用中文句子。按本轮画图构思写主体、可见动作和构图。可以沿用 lora:文件名:权重 前缀，会自动抽成真正的 LoRA 层。'
    + '**只有千问画写实风女性才会自动补妆**（眼影/眼线/睫毛/眉/腮红/哑光唇）；二次元、Q 版、男性、光辉线一律不补，别自己加妆句。要素颜就写「素颜」或传 no_makeup'),
    engine: z.enum(['hq2', 'flow']).optional()
      .describe('默认 hq2：底模+LoRA+两段 hires，默认不超分、不开 FaceDetailer。img2img、ControlNet、spatial 和 qwen21 自动走 flow。'),
    ckpt: z.string().optional()
      .describe('SDXL 底模文件名。默认光辉主力底模（常规立绘与 nsfw 都用它，尺度靠正向 prompt 控，negative 里的私处词会被自动剥离）；'
        + '用 comfy_catalog(kind="ckpt") 看本机有哪些'),
    base: z.enum(['illustrious', 'qwen21']).optional().describe('底模。文生图默认 illustrious；局部改色用 illustrious，其他图生图默认 qwen21。'),
    loras: z.array(z.union([
      z.string(),
      z.object({ name: z.string(), weight: z.number().optional() }),
    ])).optional().describe('LoRA 列表，可用文件名、别名或 "文件名.safetensors:0.8"。省略权重时先用推荐值。可查 qq_list_loras 的 baseKind 和 usage'),
    allow_mismatch: z.boolean().optional()
      .describe('默认 false。底座不匹配（千问 LoRA 配光辉、光辉角色卡配千问、视频 LoRA）会被拦下并说明哪条要哪个底模；只有明确知道自己在故意混挂时才传 true。'),
    negative: z.string().optional().describe('额外负面词。光辉正向或共用画风明确要求赛璐璐、平涂时，默认词不压这两种画法。手填画风负词仍保留。'),
    neg_preset: z.enum(['auto', 'real', 'none']).optional().describe('千问负面词预设。auto 在换装、换姿势和插画时保留画风与人物年龄特征。real 强制写实，none 不加这组画风预设。'),
    no_extra_ears: z.boolean().optional().describe('压制多耳：画她自己写实化时人耳和鲸鳍耳会同时长出来，打开更稳（prompt 带 whale 锚点时自动开）'),
    framing: z.enum(['portrait', 'full_body', 'square', 'landscape', 'wide']).optional()
      .describe('portrait=896×1216（默认，与 hq2 默认一致），full_body=832×1216，square=1024²，landscape=1216×832，wide=1344×768。没传时有参考图就按其比例；size 优先'),
    width: z.union([z.number(), z.string()]).optional()
      .describe('采样宽；只给一维时按 framing 比例自动补另一维并在输出里说明'),
    height: z.union([z.number(), z.string()]).optional().describe('采样高；同上，可只给一维'),
    size: z.string().optional().describe('也可以直接写 "832x1216"'),
    steps: z.number().int().optional(),
    cfg: z.number().optional(),
    sampler: z.string().optional().describe('如 dpmpp_2m / euler / dpmpp_2m_sde'),
    scheduler: z.string().optional().describe('如 karras / simple / exponential'),
    seed: z.number().int().optional().describe('要复现同一张就填上次返回的 seed'),
    image: z.string().optional().describe('原图路径。QQ 引用图用 qq_save_message_image 保存后传返回路径，不要手动复制附件'),
    edit_mode: z.enum(['outfit', 'pose', 'restyle']).optional().describe('显式选择 base="qwen21" 后的参考编辑。outfit 换装，pose 换动作，restyle 换画风。省略 denoise、SDXL LoRA 和 ControlNet'),
    edit_reference: z.string().optional().describe('千问换装或换姿势的目标参考路径。图库素材先 refs_pick，用户第二张图先保存。省略时用文字描述改动'),
    color_region: z.array(z.tuple([z.number().min(0).max(1), z.number().min(0).max(1)])).min(3).max(32).optional()
      .describe('局部改色沿目标轮廓依次给 3–32 个 [x,y] 点，左上 [0,0]，右下 [1,1]。只在多边形内转移光辉生成的颜色，外部保留原图。'),
    denoise: z.number().optional().describe('普通 img2img 强度，低值多保留原图'),
    controlnet: z.enum(['canny', 'openpose', 'depth']).optional().describe('控制类型。轮廓线稿用 canny，骨架用 openpose，深度图用 depth。从 refs_search(kind="depth" 或 "anime_line") 找图，用 refs_pick 返回的 PATH 填 controlnet_image。'),
    spatial: z.object({
      left: z.string().trim().min(1).max(300), right: z.string().trim().min(1).max(300),
      center: z.string().trim().min(1).max(300).optional(),
      left_identity: z.string().trim().min(1).max(300).optional(),
      right_identity: z.string().trim().min(1).max(300).optional(),
      shared_style: z.string().trim().min(1).max(300).optional().describe('全图和每区共用的画风、线条与光线。两人固定外观分写在 left_identity / right_identity，动作仍填 left / right。'),
      region_end: z.number().min(.4).max(1).optional().describe('分区控制结束进度，默认 1。可在试稿时提前收束，后段只按全图词绘制，可能损失局部特征。'),
      split: z.number().min(.3).max(.7).optional(), strength: z.number().min(.1).max(2).optional(),
      pose: z.literal('handoff_box').optional(),
    }).strict().optional().describe('仅光辉 flow。按画面给 left/right 两人各写局部词，center 可写共享道具和握点。split 默认 0.5，区域强度 strength 默认 1.2。腰上双人递盒可加 pose=handoff_box，自动使用居中侧身线稿，此时不用外部参考。'),
    controlnet_image: z.string().optional().describe('控制图路径；不给就用 image'),
    controlnet_strength: z.number().optional().describe('控制引导的权重；留空默认 0.5'),
    controlnet_start: z.number().min(0).lt(1).optional().describe('从哪个采样进度开始控制；默认 0'),
    controlnet_end: z.number().gt(0).max(1).optional()
      .describe('进度到多少停止控制；默认 1。早停可让后段恢复服装、表情等细节'),
    hires: z.union([z.boolean(), z.string()]).optional()
      .describe('光辉 hq2 定稿省略或 true 用 1.68:0.55:26，false 为单次采样试稿。flow 传 true 用其默认值。可传 缩放:denoise:步数。二采可能改变五官和动作，需复核。千问同样可用。'),
    upscale: z.union([z.boolean(), z.string(), z.number()]).optional()
      .describe('省略或 false=不超分（默认，靠 hires 到长边约 2040）；true=真的开 --upscale（长边 2048）；数字=超分到该长边（--upscale --long-side N）。2026-12-05 修：以前 true/数字只改长边、根本没超分。千问同样可用'),
    upscale_model: z.string().optional().describe('指定超分模型名，只在 upscale=true 或数字时生效。hq2 默认 4x_fatal_Anime_500000_G，它锐化偏猛、缩回 2048 时睫毛和蕾丝边缘会出锯齿，所以默认不超分；真要超分可用 4x_foolhardy_Remacri'),
    face: z.boolean().optional().describe('hq2 面部修复，默认关。true 会真的传 --face（2026-12-05 修：以前只走 --no-face 分支等于开了不修）；大头像已清楚时保持关闭'),
    face_denoise: z.number().min(0.0001).max(1).optional()
      .describe('hq2 面部重绘强度，默认 0.4。希望多保留原五官时可降低'),
    hand: z.boolean().optional().describe('hq2 手部重绘。手是画面重点或底图出现粘连时按需开启'),
    hand_denoise: z.number().min(0.0001).max(1).optional()
      .describe('hq2 手部重绘强度，默认 0.5。小幅修整手型时可降低'),
    augment_prompt: z.boolean().optional().describe('主动补充多人构图约束，默认只提示'),
    rank_character: z.enum(['deepseekchan']).optional().describe('用大肥鱼官方立绘给 hq2 多张试稿排序，仅用于外观比对'),
    rank_refs: z.array(z.string()).max(3).optional().describe('hq2 试稿附加角色参考图，按最佳角度匹配，不代替 identity_src 硬门槛'),
    pose_ref: z.string().optional().describe('hq2 试稿排序参考的单人原图或深度图'),
    depth_guide: z.string().optional().describe('与 openpose 控制图同机位的深度图，联合控制'),
    auto_budget: z.boolean().optional().describe('根据时间和显存减少试稿数'),
    repair_regions: z.union([z.literal('auto'), z.array(z.object({
      kind: z.enum(['face','hand','clothes','background']),
      box: z.array(z.number().int().nonnegative()).length(4),
    })).min(1).max(4)]).optional().describe('hq2 定稿局修，像素框 x1,y1,x2,y2 或 auto，失败保留原图'),
    brief: z.string().max(1500).optional().describe('用户原始画面要求，供预检和审片，不含聊天记录'),
    visual_target: z.string().max(700).optional().describe('自己用一句英文概括画面、道具、动作与时间，供 CLIP 辅助核对'),
    draft_only: z.boolean().optional().describe('hq2 先只看 A–F 盲选拼版。核对手、道具、光影和多余物，选 seed 后关闭试稿再定稿'),
    finish_strength: z.number().min(0).max(1).optional().describe('hq2 可选局部细节增强，默认关，推荐 0.35，保留原图'),
    tune_character: z.boolean().optional().describe('按单角色、底模和风格的历史推荐权重，显式权重优先'),
    draft_variants: z.number().int().min(1).max(6).optional()
      .describe('hq2 试稿选优：先画 N 张低步数试稿按结构、审美和语义综合选优再定稿，N 取 1..6，1 等于关闭（默认）。仅 hq2 生效，flow 路由会忽略并提示。'),
    alt_prompts: z.array(z.string().trim().min(1).max(4000)).max(2).optional()
      .describe('hq2 文生图 A/B 提示词试稿，最多 2 条备选；与主 prompt 用相同种子生成试稿，按分数/结构/审美选最优提示词和种子再定稿。仅 hq2 且无参考图/编辑/分区时生效。'),
    quality: z.union([z.boolean(), z.literal('cel')]).optional().describe('hq2 专用。默认关闭。光辉细节滑块 true 用 0.9，"cel" 用平涂档 0.55。手填同款 LoRA 优先，不重复加载。flow 直接传 loras 和权重。'),
    check: z.boolean().optional().describe('默认开启技术自检，可传 false 关闭；成人向内容不因标记被强制复核。'),
    fidelity: z.boolean().optional().describe('保真自检，img2img/参考图编辑默认开启：量化成图相对源图改了多少结构（脸、饰品、衣服配色、姿势）。技术分查不出这些，这一关补。'),
    min_fidelity: z.number().min(0).max(1).optional().describe('保真硬门槛：ssim 低于它就判不合格并删除成图（如 0.85）；算不出分也算不合格。与 fidelity=false 同传会直接报错，不会静默放行。不传只报告不拦。'),
    fidelity_src: z.string().optional().describe('保真/身份对比用的原角色单图路径：双参考拼版时只比角色本体，不拿拼版整张算；省略时双参考默认用 image。'),
    identity_src: z.string().optional().describe('身份相似度检查的源图路径（要像的原角色/参考图，支持 refs/ 下或 QQ 原图等允许素材）。出图后交给 qa.py 对比成图与源图；只传它只报告，配合 min_identity 才硬拦。'),
    min_identity: z.number().min(0).max(1).optional().describe('身份相似度参考门槛（0..1）。低于阈值只提示；默认严格闸，低于门槛判 FAIL 不可发送；仅 QQB_DRAW_SOFT=1 临时只提示。未传 identity_src 时默认用 fidelity_src 或 image 作为源图，都没有会直接报错提示需要源图。'),
    prescreen: z.boolean().optional().describe('出图后结构预筛（YOLO 查脸/手数量）。**默认开**且已并入 qa.py 判定，不用手动调；传 false 只在明确要关掉检测时用（关掉后检测器状态记为 disabled，不再降级 NEED_EYES）。'),
    check_style: z.enum(['auto', 'standard', 'monochrome', 'soft', 'low_key']).optional()
      .describe('默认 auto，只按明确的整图画风标签选择黑白、柔焦或暗调，其余 standard。局部黑白配色不算黑白画。'),
    max_attempts: z.number().int().min(1).optional().describe('含首张总尝试次数，默认 3；可按需设置更多次。仅技术分不足时重画。'),
    preserve_prompt: z.boolean().optional().describe('要求逐字复现时传 true，技术重试不追加对焦、高光或配色修正词。'),
    character_identity: z.boolean().optional().describe('光辉单人角色卡文生图按 identity_tags 补缺失的发色、瞳色、发型和标志物，不补原服装。明确成年插画默认启用，preserve_prompt 时须显式开启。false 只用原有触发词。'),
    remove_outfit: z.boolean().optional().describe('仅限已核实成年、明确全裸要求的单人二次元光辉文生图。目录有 outfit_tags 才能启用，按卡追加原服装负词。默认关闭。不用于改图或真实人物。'),
    retry_on_quality_failure: z.boolean().optional().describe('固定 seed 默认只画一次。只有对方明确允许质量失败换种子时才传 true。'),
    tag: z.string().optional().describe('文件名标记，方便找'),
  },
  async (input) => {
    const started = performance.now();
    let usedRecipe = null;
    let recipeLintNotes = [];
    if (input.reuse_identity && !input.recipe_id) return { ...text('沿用身份需要有效的 recipe_id。'), isError: true };
    if (input.recipe_id) {
      usedRecipe = readDrawRecipe(DRAW_RECIPE_FILE, input.recipe_id);
      if (!usedRecipe) return { ...text('没有找到这个画法配方。先用 comfy_recipes(action="list") 查看。'), isError: true };
      try {
        input = applyDrawRecipe(input, usedRecipe, { lint: true });
        recipeLintNotes = Array.isArray(input.lint?.notes) ? input.lint.notes : [];
        delete input.lint;
      } catch (error) { return { ...text(error.message), isError: true }; }
    }
    const recipeLintText = recipeLintLine(recipeLintNotes);
    let routeNotes = [];
    {
      const route = routeDraw({
        prompt: input.prompt, brief: input.brief, colorRegion: input.color_region,
        base: input.base,
        editMode: input.edit_mode,
        editReference: input.edit_reference,
        image: input.image,
        denoise: input.denoise,
        controlnet: input.controlnet,
        controlnetImage: input.controlnet_image,
        spatial: input.spatial,
        ckpt: input.ckpt,
      });
      if (input.color_region && (!input.image || route.editMode || input.edit_reference || input.spatial || input.hires || input.upscale))
        return { ...text('color_region 仅支持单图局部改色，不叠加换装、姿势、分区或放大。'), isError: true };
      input.base = route.base;
      input.edit_mode = route.editMode;
      if (input.denoise == null && route.denoise != null) input.denoise = route.denoise;
      routeNotes = route.notes || [];
    }
    // 兼容旧肌肉记忆：prompt 里的 lora:文件名:权重 前缀自动抽出来；规范化、权重校验统一在 mcp-comfy-options.js。
    const normalizedLoras = normalizeLoras({ prompt: input.prompt, loras: input.loras });
    if (normalizedLoras.errors.length) return { ...text(normalizedLoras.errors.join('\n')), isError: true };
    let prompt = normalizedLoras.prompt;

    if (!prompt) return { ...text('请先写画面描述。'), isError: true };
    if (input.spatial) {
      if (input.base !== 'illustrious' || input.edit_mode || input.edit_reference)
        return { ...text('区域控制只支持光辉 SDXL，不能与千问参考编辑混用。'), isError: true };
      if (input.spatial.pose && (input.image || input.controlnet || input.controlnet_image || input.denoise != null
          || (input.spatial.split ?? .5) !== .5))
        return { ...text('内置交接姿势要求居中、不传外部参考和 denoise。已有姿势图请省略 spatial.pose。'), isError: true };
    }
    const loras = normalizedLoras.loras;
    const base = input.base ?? 'illustrious';
    const needFlow = input.engine === 'flow'
      || Boolean(input.image) || Boolean(input.controlnet) || Boolean(input.spatial) || base === 'qwen21';
    const engine = needFlow ? 'flow' : 'hq2';
    const speed = speedPlan({ ...input, engine, base, prompt });
    if (engine === 'hq2' && (input.speed_mode || input.draft_steps))
      input = { ...input, draft_variants: speed.variants };
    if (input.repair_first && engine !== 'hq2')
      return { ...text('repair_first 仅支持 hq2。'), isError: true };
    if (input.depth_guide && (input.controlnet !== 'openpose' || !input.controlnet_image || base !== 'illustrious'))
      return { ...text('联合控制需要光辉、openpose 以及骨架图。'), isError: true };
    if (engine !== 'hq2' && (input.repair_regions || input.rank_refs?.length || input.pose_ref || input.rank_character))
      return { ...text('局修和试稿排序参考仅支持 hq2。'), isError: true };
    if ((input.rank_refs?.length || input.rank_character || input.pose_ref) && !(input.draft_variants > 1))
      return { ...text('试稿参考需要 draft_variants 至少为 2。单张成图身份对照请用 identity_src。'), isError: true };
    if (input.alt_prompts?.length && (engine !== 'hq2' || input.image || input.spatial || input.controlnet || input.edit_mode || input.edit_reference))
      return { ...text('alt_prompts 只用于 hq2 文生图（不能带参考图、ControlNet、分区或参考编辑）。'), isError: true };
    if (input.alt_prompts?.length && !(input.draft_variants > 1))
      input = { ...input, draft_variants: Math.min(6, 1 + input.alt_prompts.length) };
    if (input.draft_only && (engine !== 'hq2' || !(input.draft_variants > 1)))
      return { ...text('draft_only 只用于 hq2 且 draft_variants 至少为 2。'), isError: true };
    if (input.finish_strength && engine !== 'hq2')
      return { ...text('finish_strength 仅支持 hq2。'), isError: true };
    const directed = directPrompt({ prompt, negative: input.negative, base, brief: input.brief || '',
      style: input.check_style || '', locked: !!input.preserve_prompt, edit: !!(input.edit_mode || input.image || input.spatial),
      enhance: !!input.augment_prompt });
    if (input.augment_prompt && !input.preserve_prompt && !input.image && !input.edit_mode && !input.spatial) {
      prompt = directed.prompt;
      if (directed.negative) input.negative = directed.negative;
    }
    if (input.prompt_template) {
      const tplPlan = planDrawPrompt({
        brief: input.brief || '', prompt, negative: input.negative,
        target: base === 'qwen21' ? 'qwen21' : 'illustrious',
        style: input.check_style || '', template: input.prompt_template,
        enhance: false, edit: !!(input.edit_mode || input.image || input.spatial),
      });
      if (tplPlan.templateUsed) {
        prompt = tplPlan.prompt;
        promptNotes.push('已套用提示词模板「' + tplPlan.templateUsed.label + '」');
      }
    }
    const plan = planPrompt(prompt, { augment: !!input.augment_prompt && !input.preserve_prompt && !input.edit_mode && !input.image && !input.spatial && base === 'illustrious' });
    if (input.augment_prompt && !input.preserve_prompt) prompt = plan.prompt;
    const adultIllustration = needsIllustrationReview(prompt, input.spatial, input.adult_illustration || input.remove_outfit);
    const promptNotes = inspectDrawPrompt({ prompt, negative: input.negative,
      base: input.base, editMode: input.edit_mode, paired: Boolean(input.edit_reference), spatial: input.spatial,
      adultIllustration });
    promptNotes.push(...plan.notes);
    if (input.brief || input.augment_prompt || input.visual_target) {
      promptNotes.push(...directed.notes);
      if (directed.checklist.length) promptNotes.push('看图核对 ' + directed.checklist.join('、'));
      if (input.preview_prompt) {
        promptNotes.push('PROMPT=' + prompt);
        if (input.negative) promptNotes.push('NEGATIVE=' + input.negative);
      }
    }
    if (input.speed_mode || input.draft_steps) promptNotes.push(...speed.notes);
    // Ordinary previews stay catalog-free. Only explicit planning reads the catalog.
    if (input.preview_prompt && input.plan_character) {
      const style = resolveDrawStyle(input.check_style);
      const available = new Set(listDrawRecipes(DRAW_RECIPE_FILE).map(row => row.id));
      const recipes = recommendRecipes({ prompt, style, limit: 20 }, FEEDBACK_FILE)
        .filter(row => available.has(row.recipe));
      const brief = buildBrief({ character: input.plan_character, prompt, base, style, ckpt: input.ckpt,
        rows: await loraRows(), history: readTuning(TUNING_FILE), recipes });
      promptNotes.push('BRIEF=' + JSON.stringify(brief));
    }
    const detail = loras.filter(([name]) => /^(?:add_detail_slider_illustrious_v1\.2(?:\.safetensors)?|加细节滑块|add detail slider|add_detail)$/i.test(name.trim().split(/[\\/]/).pop()));
    const wrongEngine = engine === 'flow' && input.quality === 'cel';
    if (wrongEngine) promptNotes.push('quality="cel" 仅适用于 hq2。光辉 flow 请在 loras 中指定细节滑块权重，千问不挂光辉模型。');
    if (input.draft_variants != null && input.draft_variants > 1 && engine !== 'hq2')
      promptNotes.push('draft_variants 仅 hq2 生效，当前走 ' + engine + '，已忽略。');
    let keepCharacter = base === 'illustrious' && !input.image && !input.spatial && loras.length > 0 &&
      (input.character_identity ?? (adultIllustration && !input.preserve_prompt));
    if (keepCharacter && loras.some(([name, weight]) => (weight == null || Number(weight) > 0) &&
        !detail.some(([slider]) => slider === name))) {
      if (input.preview_prompt) promptNotes.push('已请求补角色身份。只对有独立外观词的单人角色卡生效，查目录确认 identity_tags，不要重复堆词。');
      if (prompt.split(/[,，、；;\n]/).filter(t => t.trim()).length >= 17)
        promptNotes.push('角色词较多。精简重复描述，把指定背景和景别提前，带高头饰时拉远构图并核对上缘。');
    }
    if (detail.length > 1) promptNotes.push('细节滑块重复指定，检查提示词前缀与 loras，只保留一次。');
    if (engine === 'hq2' && input.quality && detail.length)
      promptNotes.push('手填细节滑块优先于 quality，同名预设不会再加一层。省略手填权重会使用目录推荐值。');
    const detailWeight = detail.length ? Number(detail[0][1] ?? 0.9)
      : engine === 'hq2' && input.quality === true ? 0.9 : 0;
    if (base === 'illustrious' && detailWeight >= 0.9 && /cel[-_ ]shad(?:ing|ed)|flat[-_ ](?:shading|colou?rs?)|赛璐[璐珞]|平涂/i.test(prompt))
      promptNotes.push('平涂使用较高细节权重，核对眼形、发丝和背景褶皱。需要保留层次时可同种子试 0.55。');
    if (engine === 'hq2' && input.hires === false && /全身|从头到脚|\b(?:full[-_ ]body|head[-_ ]to[-_ ]toe)\b/i.test(prompt))
      promptNotes.push('全身单次采样按试稿检查。定稿建议用 hq2 默认二次采样，并放大看脸和手脚。');
    if (input.remove_outfit && (base !== 'illustrious' || input.image || input.spatial ||
        input.edit_mode || input.edit_reference ||
        !loras.some(([,w]) => w == null || w > 0)))
      return { ...text('原服装抑制只用于光辉 SDXL 单人角色卡文生图（需要至少一条 LoRA，且不能带参考图、分区或参考编辑）。'), isError:true };
    if (input.preview_prompt) {
      const promptAudit = planDrawPrompt({
        brief: input.brief || '', prompt, negative: input.negative,
        target: input.base === 'qwen21' ? 'qwen21' : 'illustrious',
        style: input.check_style || '', enhance: false, edit: !!(input.edit_mode || input.image || input.spatial),
        tagItems: loadAnimeTags(),
      });
      const historyHints = recommendPromptHints(PROMPT_STATS_FILE, { target: promptAudit.target }).hints || [];
      return text([
        '提示词预检（未出图，未校验素材、参数、模型和 LoRA） · ' + input.base + (input.edit_mode ? ' / ' + input.edit_mode : ''),
        ...(input.spatial ? ['SPATIAL=' + (input.spatial.center ? 3 : 2) + ' 区 · ' + (input.spatial.pose || '自定分区')] : []),
        ...routeNotes,
        ...(recipeLintText ? [recipeLintText] : []),
        ...(promptNotes.length ? promptNotes.map(s => '· ' + s) : ['未发现已知文字冲突，仍需核对原要求和角色设定。']),
        'PROMPT_SCORE=' + promptAudit.score + ' 完整度 · 就绪=' + (promptAudit.ready ? '是' : '否') + ' · 缺项：' + (promptAudit.missing.length ? promptAudit.missing.join('、') : '无'),
        ...(promptAudit.blocking.length ? ['阻塞：' + promptAudit.blocking.join('；')] : []),
        ...(promptAudit.tagHints.toEnglish.length ? ['标签建议：' + promptAudit.tagHints.toEnglish.slice(0, 8).map(h => h.zh + '→' + h.tag).join('、')] : []),
        ...(promptAudit.tagHints.toChinese.length ? ['中文改写：' + promptAudit.tagHints.toChinese.slice(0, 8).map(h => h.tag + '→' + h.zh).join('、')] : []),
        ...(promptAudit.suggestions.length ? promptAudit.suggestions.map(s => '建议：' + s) : []),
        ...(historyHints.length ? historyHints.map(h => '历史：' + h.text) : []),
        '确认后去掉 preview_prompt 再提交。',
      ].join('\n'));
    }
    if (wrongEngine) return { ...text('quality="cel" 仅适用于 hq2。请移除该参数，光辉 flow 可手动指定 loras。'), isError: true };
    if ((input.edit_mode || input.edit_reference) && input.base !== 'qwen21') {
      return { ...text('参考编辑走千问。传角色原图 image，edit_mode 选 outfit/pose/restyle；base 不给会自动补 qwen21。'), isError: true };
    }
    if (input.edit_reference && !input.edit_mode) {
      return { ...text('请用 edit_mode 指定要从参考图借服装还是姿势。'), isError: true };
    }
    if (input.edit_mode === 'restyle' && input.edit_reference) {
      return { ...text('转换画风请传一张原图，并在提示词描述目标风格。'), isError: true };
    }
    if (input.edit_mode && (!input.image || input.ckpt
        || input.denoise != null || input.controlnet || input.controlnet_image)) {
      return { ...text('参考编辑请传角色原图 image，省略 SDXL 底模、denoise 和 ControlNet。'), isError: true };
    }
    try {
      if (input.image) input.image = resolveMcpImagePath(input.image);
      if (input.edit_reference) input.edit_reference = resolveMcpImagePath(input.edit_reference);
      if (input.depth_guide) input.depth_guide = resolveMcpImagePath(input.depth_guide);
      if (input.pose_ref) input.pose_ref = resolveMcpImagePath(input.pose_ref);
      if (input.rank_character === 'deepseekchan') {
        const library = [path.join(REPO, 'refs', '1769.png'), ...(input.rank_refs || [])];
        if (library.length + Number(Boolean(input.identity_src || input.min_identity != null)) > 4)
          return { ...text('角色参考图总数不得超过四张。'), isError: true };
        input.rank_refs = library;
      }
      if (input.rank_refs) input.rank_refs = input.rank_refs.map(p => resolveMcpImagePath(p));
      if (input.controlnet_image) input.controlnet_image = resolveMcpImagePath(input.controlnet_image);
      if (input.fidelity_src) input.fidelity_src = resolveMcpImagePath(input.fidelity_src);
    } catch (error) {
      return { ...text('图片输入被拒绝：' + errorMessage(error) + ' QQ 引用图请用原消息 ID 调 qq_save_message_image，直接传返回路径。'), isError: true };
    }
    // 身份对照源图：显式 identity_src，或 min_identity 场景回退到 fidelity_src / image。
    let identitySrc = null;
    const identityRaw = input.identity_src
      || (input.min_identity != null ? (input.fidelity_src || input.image) : null);
    if (!identityRaw && input.min_identity != null) {
      return { ...text('身份硬门槛 min_identity 需要对照源图：请传 identity_src，或同时传 image（或 fidelity_src）作为源图。'), isError: true };
    }
    if (identityRaw) {
      try { identitySrc = resolveMcpImagePath(identityRaw); }
      catch (error) {
        return { ...text('身份对照源图不可用：' + errorMessage(error) + '（identity_src 请指向 refs/ 或 QQ 原图等允许素材）'), isError: true };
      }
    }
    if (input.controlnet && (input.controlnet_start ?? 0) >= (input.controlnet_end ?? 1)) {
      return { ...text('控制区间必须先开始、后结束。'), isError: true };
    }
    // 尺寸优先级：显式 size > 宽高都给 > 只给一维（按 framing 比例补另一维）> framing/默认。
    // 以前单给一维会被静默丢掉，调用方以为生效了；现在补出来并在输出里说明来源。
    const dimErrors = [];
    const parseDim = (v, label) => {
      if (v == null || (typeof v === 'string' && !v.trim())) return null;
      const num = typeof v === 'number' ? v : Number(String(v).trim());
      if (!Number.isFinite(num) || num <= 0) {
        dimErrors.push(label + ' 必须是大于 0 的数字，收到 ' + JSON.stringify(v));
        return null;
      }
      return r8(num);
    };
    const wantW = parseDim(input.width, 'width');
    const wantH = parseDim(input.height, 'height');
    if (dimErrors.length) return { ...text('尺寸参数不合法：' + dimErrors.join('；')), isError: true };
    const framing = input.framing || DEFAULT_FRAMING;
    const [fW, fH] = FRAMING_SIZES[framing];
    let sizeArg = null;
    let sizeNote = null;
    if (input.size) {
      sizeArg = input.size;
    } else if (wantW && wantH) {
      sizeArg = wantW + 'x' + wantH;
    } else if (wantW || wantH) {
      const w = wantW || r8((wantH * fW) / fH);
      const h = wantH || r8((wantW * fH) / fW);
      sizeArg = w + 'x' + h;
      sizeNote = '画幅来源：调用方只给了 ' + (wantW ? 'width=' + String(input.width) : 'height=' + String(input.height))
        + '，另一维按 ' + framing + '（' + fW + '×' + fH + '）比例补成 ' + sizeArg + '。';
    }
    // identity_src / min_identity 属于质量检查：显式请求时强制开检，避免 check=false 绕过身份关。
    const softGate = drawGateSoft();
    const checked = Boolean(input.speed_mode || input.repair_first || input.repair_regions || input.visual_target || input.finish_strength) || adultIllustration || input.check !== false || Boolean(identitySrc) || input.min_identity != null;
    const safeTag = (input.tag || 'qq').replace(/[^A-Za-z0-9_-]/g, '_');
    const rows = loras.length ? await loraRows() : [];
    const picked = selectLoras(loras, rows);
    if (picked.errors.length) return { ...text(picked.errors.join('\n')), isError: true };
    if (picked.notes.length) promptNotes.push(...picked.notes);
    const selected = picked.selected;
    // 无触发词的单人角色卡（比如仅靠外观词激活的 LoRA）普通画图也自动补身份，
    // 否则只挂一条没有触发词的 LoRA 等于什么都没生效；显式 character_identity=false 仍可关闭。
    if (!keepCharacter && base === 'illustrious' && !input.image && !input.spatial && !input.preserve_prompt
        && selected.length === 1 && selected[0].row && !selected[0].row.triggers && input.character_identity !== false
        && !detail.some(([slider]) => slider === selected[0].row.name)) {
      keepCharacter = true;
      promptNotes.push('该角色卡没有触发词，已自动按 identity_tags 补身份。');
    }

    // 2026-12-04：底座不匹配的判定统一交给 python 侧的 guard_lora_base()（tools/comfy_flow.py、
    // tools/draw_hq2.py、comfy_flow graph 三条路共用同一份文案），这里不再各写一套，避免同一个
    // 问题在 MCP 和命令行说成两种话。子进程非零退出时 stderr 会原样回到调用方。
    const cards = selected.filter(x => x.row?.identity_tags?.length);
    const card = engine === 'hq2' && cards.length === 1 && !input.preserve_prompt ? cards[0] : null;
    const tuning = card && { base, ckpt: input.ckpt || 'waiIllustriousSDXL_v170.safetensors',
      lora: card.row.name, style: resolveDrawStyle(input.check_style) };
    if (card && input.tune_character && card.weight == null && Number.isFinite(card.row.recommended_weight)) {
      try {
        const advice = recommendTuning({ ...tuning, defaultWeight: card.row.recommended_weight,
          history: readTuning(TUNING_FILE) });
        card.weight = advice.weight;
        promptNotes.push('角色权重 ' + advice.weight + '，参考 ' + advice.samples + ' 条记录。' + advice.reasons.join(' '));
      } catch { promptNotes.push('调参历史不可用，沿用角色卡。'); }
    }
    const loraSpecs = selected.map(({ spec }) => spec);
    // 2026-11-30 实测：4x 超分后再缩回 2048，等于只放大 1.12 倍，超分模型的锐化 halo 和硬边
    // 会原样留下——睫毛变台阶、蕾丝出白边。默认不超分，靠二次采样自己放大到长边 2048。
    // 需要像素超分请显式传 upscale=true 或数字长边。
    let upscale = input.upscale ?? false;
    if (typeof upscale === 'string') {
      const value = upscale.trim().toLowerCase();
      if (value === 'auto' || value === 'true') upscale = true;
      else if (value === 'false') upscale = false;
      else upscale = Number(value);
    }
    if (typeof upscale === 'number' && (!Number.isInteger(upscale) || upscale < 64 || upscale > 4096)) {
      return { ...text('成片长边请填写 64 到 4096 之间的整数。'), isError: true };
    }

    let args;
    let flowHiresNote = null;   // 千问被忽略的 hires，回执里要告诉她
    let explicitAutoNote = null;

    let r;
    const checkArgs = checked ? ['--check'] : [];
    if (softGate) checkArgs.push('--keep-failed'); // 严格闸：未过线的成图不作为可发送结果
    if (input.visual_target) checkArgs.push('--visual-target', input.visual_target);
    if (input.draft_only) checkArgs.push('--draft-only');
    if (input.finish_strength) checkArgs.push('--finish-strength', String(input.finish_strength));
    if (input.check_style) checkArgs.push('--check-style', input.check_style);
    if (input.max_attempts != null) checkArgs.push('--retry', String(input.max_attempts));
    if (input.retry_on_quality_failure) checkArgs.push('--retry-on-quality-failure');
    if (input.preserve_prompt) checkArgs.push('--preserve-prompt');
    if (keepCharacter) checkArgs.push('--character-identity');
    if (input.remove_outfit) checkArgs.push('--remove-outfit');
    if (engine === 'hq2') {
      const t = translateHq2Args({
        size: sizeArg || (input.framing ? fW + 'x' + fH : null),
        ckpt: input.ckpt,
        allowMismatch: input.allow_mismatch,
        loraSpecs,
        loraDefaultWeight: 0.8,
        quality: input.quality === 'cel' ? 'cel' : input.quality === true ? 'on' : 'off',
        negative: input.negative,
        noExtraEars: input.no_extra_ears,
        steps: input.steps,
        cfg: input.cfg,
        sampler: input.sampler,
        scheduler: input.scheduler,
        seed: input.seed,
        hires: input.hires,
        upscale,
        upscaleModel: input.upscale_model,
        face: input.face,
        faceDenoise: input.face_denoise,
        hand: input.hand,
        handDenoise: input.hand_denoise,
        draftVariants: input.draft_variants,
      });
      args = ['--prompt', prompt, '--json', '--preview', ...checkArgs, ...t.args, '--tag', safeTag];
      flowHiresNote = t.notes.length ? t.notes.join('；') : null;
      if (speed.draftSteps && (input.speed_mode || input.draft_steps))
        args.push('--draft-steps', String(speed.draftSteps));
      for (const alt of input.alt_prompts || []) args.push('--alt-prompt', alt);
      if (input.repair_first && !input.repair_regions) args.push('--repair-first');
      if (input.auto_budget) args.push('--auto-budget');
      if (input.draft_variants > 1) {
        for (const ref of new Set([identitySrc, ...(input.rank_refs || [])].filter(Boolean)))
          args.push('--rank-ref', ref);
      }
      if (input.pose_ref) args.push('--pose-ref', input.pose_ref);
      if (input.repair_regions) args.push('--repair-regions', input.repair_regions === 'auto'
        ? 'auto' : JSON.stringify(input.repair_regions));
      r = await runHq2(args);
    } else {
      // Keep legacy text-to-image sampling defaults independent from content.
      // Never infer anatomy or extra LoRAs from a rating, edit or facial close-up.
      if (base === 'qwen21' && !input.image && !adultIllustration && EXPLICIT_RE.test(prompt)) {
        const notes = [];
        if (!sizeArg && !input.framing) {
          sizeArg = '832x1216';
          notes.push('默认尺寸 832×1216');
        }
        if (!input.steps) {
          input.steps = 26;
          notes.push('默认 26 步');
        }
        explicitAutoNote = notes.join('，');
      }
      const t = translateFlowArgs({
        base: input.base,
        ckpt: input.ckpt,
        loraSpecs,
        loraDefaultWeight: 0.8,
        negative: input.negative,
        negPreset: input.neg_preset,
        noMakeup: input.no_makeup,
        noExtraEars: input.no_extra_ears,
        size: sizeArg,
        framing: input.framing,
        steps: input.steps,
        cfg: input.cfg,
        sampler: input.sampler,
        scheduler: input.scheduler,
        seed: input.seed,
        image: input.image,
        editMode: input.edit_mode,
        denoise: input.denoise,
        fidelity: input.fidelity,
        minFidelity: input.min_fidelity,
        // 双参考拼版：保真必须拿**原角色图**比，不能拿「左角色+右服装」的拼版整张比。
        // 显式 fidelity_src 优先；双参考拼版默认拿原角色单图（image）比对。
        fidelitySrc: input.fidelity_src || (input.edit_reference ? String(input.image) : null),
        controlnet: input.controlnet,
        controlnetImage: input.controlnet_image,
        controlnetStrength: input.controlnet_strength,
        spatial: input.spatial,
        controlnetStart: input.controlnet_start,
        controlnetEnd: input.controlnet_end,
        hires: input.hires,
        effectiveBase: input.base,
        upscale,
        upscaleModel: input.upscale_model,
        allowMismatch: input.allow_mismatch,
        tag: safeTag,
      });
      if (t.error) return { ...text(t.error), isError: true };
      args = ['draw', '--prompt', prompt, '--json', '--preview', ...checkArgs, ...t.args];
      if (input.color_region) args.push('--color-region', JSON.stringify(input.color_region));
      flowHiresNote = t.notes.length ? t.notes.join('；') : null;
      if (input.depth_guide) args.push('--controlnet2', 'depth', '--cn-image2', input.depth_guide,
        '--cn-strength2', '0.3', '--cn-end2', '0.65');
      r = input.edit_mode ? await runReferenceEdit(args, input) : await runFlow(args);
    }
    const got = parseJson(r.stdout);
    if (input.draft_only && !r.err && got?.draft_only && got.preview && got.draft?.sheet) {
      return { content: [
        { type: 'image', data: got.preview, mimeType: 'image/jpeg' },
        { type: 'text', text: ['仅试稿，禁止发送拼版。逐张核对后选 seed，保持原参数，关闭 draft_only、draft_variants 和排序参考，改为 speed_mode=direct 再定稿。',
          '先逐张描述可见内容，再对照要求。每项标明符合、偏差、遮挡或画外不可判。检查实物颜色、接触位置、轮廓与人数，局部放大图不是额外的手或人。禁止用提示词补全画外场景。核心道具缺失就淘汰，全部不合格就重写。',
          ...(Object.keys(got.draft.sheet.hand_colors || {}).length
            ? ['手框中心实测中位色（可能包含背景，仅供复核）' + JSON.stringify(got.draft.sheet.hand_colors)] : []),
          ...(got.draft.sheet.prompts ? ['PROMPTS=' + JSON.stringify(got.draft.sheet.prompts)] : []),
          ...directed.checklist, 'SEEDS=' + JSON.stringify(got.draft.sheet.seeds)].join('\n') },
      ] };
    }
    const stats = (status, qaMs) => drawStatsLine(got, { status, engine, base, qaMs,
      totalMs: Math.round(performance.now() - started) });
    // python 的 resolve() 遇到「名字近似但文件不同」会把提醒写到 stderr，出图成功时也要带回去，
    // 否则写错一个字母就悄悄换成别的角色，画出来人不对还查不出原因。
    // 只有 [lora] 前缀的模糊命中才算警告；文本编码器/底模的模糊命中由 python 侧标成
    // [clip]/[unet]，不再冒充「LoRA 写错了」（2026-12-09）。
    const stderrLines = String(r.stderr || '').split('\n').map((l) => l.trim());
    const loraNotes = stderrLines.filter((l) => l.includes('[lora] 名字不完全匹配'));
    // 「已挂 …（触发词 X，权重 Y）」是要她核对的**信息**，不是警告，单独用 ℹ️ 带出去。
    const loraInfo = stderrLines.filter((l) => /\[lora\] 已(?:挂|补身份|排除原服装)/.test(l));
    const techFailed = !softGate && checked && got && (!Number.isFinite(got.check) || got.check < 85);
    if (r.err || !got?.path || !got.preview || techFailed) {
      const failure = localDrawFailure(r.stderr, r.err, got, techFailed);
      const promptAdvice = promptRewriteAdvice({
        prompt, negative: input.negative, target: base === 'qwen21' ? 'qwen21' : 'illustrious',
        style: input.check_style || '', got,
      });
      const msg = techFailed
        ? ['技术自检未通过（85 分线），成图不可发送。' + (got.deleted ? '文件已删除。' : ''),
          ...(Number.isFinite(got.check) ? ['CHECK=' + got.check] : []),
          ...(got.issues || []), ...checkAdvice(got.check_report),
          ...(promptAdvice.length ? ['提示词改写建议：', ...promptAdvice.map(s => '· ' + s)] : [])].join('\n')
        // python 原文（python.exe 绝对路径 / Traceback / 整条命令行含 prompt）不外泄
        : (failure.message || sanitizeFailure(r.stderr || r.err?.message) || '没有拿到可检查的成图');
      return {
        content: [{
          type: 'text',
          text: ['出图失败：', stats(failure.status), msg, ...jobReceiptLines(got),
            ...(recipeLintText ? [recipeLintText] : []),
            ...(techFailed ? [...promptNotes, ...reviewDrawing(input, got)] : [])].join('\n'),
        }],
        isError: true,
      };
    }
    // 【机器资格·2026-12-05】技术分 85 只是其中一关，以前拿它当「全部过关」是这次审计的
    // 主要问题：结构预筛报了异常还照样回「技术自检通过」、照样给 PATH 让上层发出去。
    // 现在出图入口统一走 qa.py（技术关 + hq2 参数关 + YOLO 结构关），
    // 它给 verdict，JS 侧只按同一份口径映射（draw-gate.drawVerdict），并且顺手记住 sha256，
    // 桥接发图闸读的就是同一条记录——这边说能发、那边说不能发的情况不会再出现。
    let qa = null;
    let machine = null;
    let savedRecipe = null;
    let recipeUseError = null;
    let qaMs;
    let identityLine = null;
    let identityGateResult = null;
    if (checked) {
      const qaStarted = performance.now();
      qa = await runQa(got.path, {
        record: true, style: got.check_report?.style, adultIllustration,
        identitySrc, minIdentity: input.min_identity ?? null, handProbe: Boolean(identitySrc),
      });
      qaMs = Math.round(performance.now() - qaStarted);
      machine = drawVerdict(qa);
      identityLine = qa?.identity ? identityReceiptLine(qa.identity) : null;
      // JS 侧兜底硬门槛：即使 qa.py 没把低分判 FAIL，这里也不放行。
      if (input.min_identity != null) {
        identityGateResult = identityGate(qa?.identity, input.min_identity);
        if (!identityGateResult.ok && !softGate) {
          machine = {
            ...machine,
            verdict: 'FAIL',
            sendable: false,
            needsAudit: false,
            reasons: [...(machine?.reasons || []), identityGateResult.reason],
          };
        }
      }
      try {
        const statTarget = base === 'qwen21' ? 'qwen21' : 'illustrious';
        recordPromptStats(PROMPT_STATS_FILE, {
          ts: Date.now(), target: statTarget, style: resolveDrawStyle(input.check_style),
          verdict: machine?.verdict || 'UNKNOWN', score: got.check,
          promptScore: promptFeatureSummary(prompt, { target: statTarget, style: input.check_style || '' }).score,
          ...promptFeatureSummary(prompt, { target: statTarget, style: input.check_style || '' }),
        });
      } catch { /* 统计失败不影响出图 */ }
      const usedWeight = card && (card.weight ?? card.row.recommended_weight);
      if (tuning && Number.isFinite(usedWeight) && usedWeight > 0 && ['PASS','WARN','FAIL'].includes(machine?.verdict)) {
        try {
          recordTuning(TUNING_FILE, { ...tuning, weight: usedWeight, seed: got.seed, verdict: machine.verdict,
            score: got.check, aesthetic: got.final_review?.aesthetic, semantic: got.final_review?.semantic });
        } catch { promptNotes.push('调参记录写入失败，已保留成图。'); }
      }
      const rememberOutcome = recipe => {
        try {
          recordFeedback({ recipe, prompt, style: resolveDrawStyle(input.check_style), verdict: machine.verdict,
            score: got.check, seed: got.seed, elapsedMs: Math.round(performance.now() - started) }, FEEDBACK_FILE);
        } catch { promptNotes.push('效果反馈未写入，已保留成图。'); }
      };
      if (usedRecipe) rememberOutcome(usedRecipe.id);
      if (!qa || (!softGate && (machine.verdict === 'FAIL' || machine.verdict === 'UNKNOWN'))) {
        const why = machine ? machine.reasons : ['qa.py 没有输出：质量状态未知，按未通过处理'];
        const identityFailed = Boolean(identityGateResult && !identityGateResult.ok);
        const promptAdvice = promptRewriteAdvice({
          prompt, negative: input.negative, target: base === 'qwen21' ? 'qwen21' : 'illustrious',
          style: input.check_style || '', got, qa,
        });
        return {
          content: [
            {
              type: 'text',
              text: [
                '出图失败：质量判定未通过，这张不可发送。',
                stats(identityFailed ? 'identity' : (qa ? 'qa_fail' : 'qa_unknown'), qaMs),
                // 故意不写标准 PATH=：这条线一直在给模型「可发路径」，它照抄就会拿去发。
                // 预览和诊断路径保留，但不给可发语义。
                'REJECTED=' + got.path + '（诊断用，不是可发路径）',
                ...jobReceiptLines(got),
                'CHECK=' + (got.check ?? '未检'),
                qaLine(qa),
                ...(identityLine ? [identityLine] : []),
                ...(recipeLintText ? [recipeLintText] : []),
                ...promptNotes,
                ...why.map((x) => '✗ ' + x),
                ...((qa && qa.warns) || []).filter(x => x !== qa.backgroundReview).slice(0, 4).map((x) => '? ' + x),
                ...(machine.verdict === 'UNKNOWN' ? ['状态未知，先核实质检结果，不重复提交。'] : reviewDrawing(input, got, qa)),
                ...(promptAdvice.length ? ['提示词改写建议：', ...promptAdvice.map(s => '· ' + s)] : []),
              ].join('\n'),
            },
            { type: 'image', data: got.preview, mimeType: 'image/jpeg' },
          ],
          isError: true,
        };
      }
      if (usedRecipe && ['PASS', 'WARN'].includes(machine.verdict)) {
        try {
          if (!recordDrawRecipeUse(DRAW_RECIPE_FILE, usedRecipe.id)) {
            recipeUseError = '原配方已不存在，使用次数未更新';
          }
        } catch (error) {
          recipeUseError = errorMessage(error);
        }
      }
      if (input.save_recipe && ['PASS', 'WARN'].includes(machine.verdict)) {
        try {
          const recipePlan = planDrawPrompt({
            prompt, negative: input.negative, target: got.base === 'qwen21' ? 'qwen21' : 'illustrious',
            style: input.check_style || '', enhance: false,
          });
          savedRecipe = rememberDrawRecipe(DRAW_RECIPE_FILE, {
            ...input, prompt, engine, base: got.base || base,
            ...(tuning ? { loras: selected.map(({name,weight,row}) => ({name: row?.name || name,
              weight: weight ?? row?.recommended_weight})) } : {}),
            check_style: tuning ? tuning.style : got.check_report?.style || input.check_style,
            size: Array.isArray(got.size) ? got.size.join('x') : input.size,
            prompt_plan: { score: recipePlan.score, missing: recipePlan.missing, dimensions: recipePlan.dimensions,
              tokenEstimate: recipePlan.tokenEstimate, ready: recipePlan.ready },
          }, input.save_recipe);
          if (savedRecipe?.id && savedRecipe.id !== usedRecipe?.id) rememberOutcome(savedRecipe.id);
        } catch (error) {
          savedRecipe = { error: errorMessage(error) };
        }
      }
    }
    const sampling = got.meta || got;
    const needsEyes = machine?.verdict === 'NEED_EYES';
    const jobLines = jobReceiptLines(got);
    const draftLine = draftReceiptLine(got.draft);
    const promptVariantLine = got.draft?.prompt_variants > 1
      ? 'PROMPT_VARIANT=count=' + got.draft.prompt_variants + ' chosen_index=' + (got.draft.chosen_prompt_index ?? 0) : null;
    const lines = [
      needsEyes
        ? (softGate ? 'NEED_EYES 待复核（软闸：只作提示，照常可发）。可用 comfy_audit(path) 看拼版。' : 'NEED_EYES 待复核，暂不可发。先调 comfy_audit(path) 看拼版，有 HAND 时放大检查手指。逐块确认后才用 comfy_audit(path, confirm=true) 记账。')
        : checked
          ? '技术自检通过（85 分线），结构预筛未见硬缺陷。请核对预览再发送。'
          : '调试成图。发送前先跑 comfy_check（85 分线）并核对预览。',
      'PATH=' + got.path,
      stats(machine?.verdict || 'unchecked', qaMs),
      'SEED=' + got.seed + '（复现需保留同一提示词和采样参数）',
      'SIZE=' + got.size.join('x'),
      'BASE_SIZE=' + got.base_size.join('x'),
      'BASE=' + (got.base || base),
      ...jobLines,
      ...(got.final_review ? ['ART=' + JSON.stringify({ backend: got.final_review.backend, aesthetic: got.final_review.aesthetic,
        semantic: got.final_review.semantic, inspect: got.final_review.inspect, hands: got.final_review.hands })] : []),
      ...(got.finish ? ['FINISH=' + JSON.stringify(got.finish)] : []),
      ...(draftLine ? [draftLine] : []),
      ...(promptVariantLine ? [promptVariantLine] : []),
      ...(got.draft?.reviews ? ['RANK=' + JSON.stringify(got.draft.reviews.map(({seed,total,reject,reasons,pose,references,aesthetic,semantic}) =>
        ({seed,total,reject,reasons,pose,references,aesthetic,semantic})))] : []),
      ...(got.draft?.budget ? ['DRAFT_BUDGET=' + got.draft.budget] : []),
      ...(got.draft?.errors ? ['RANK_WARN=' + got.draft.errors.join(' ')] : []),
      ...('pose_similarity' in got ? ['POSE_SIMILARITY=' + (got.pose_similarity ?? 'UNKNOWN')] : []),
      ...(got.repair ? ['REPAIR=' + JSON.stringify({accepted:got.repair.accepted, reason:got.repair.reason})] : []),
      ...(usedRecipe ? ['RECIPE_USED=' + usedRecipe.id] : []),
      ...(recipeLintText ? [recipeLintText] : []),
      ...(savedRecipe?.id ? ['RECIPE_ID=' + savedRecipe.id + '（已保存，后续可用 recipe_id 复用）'] : []),
      ...(savedRecipe?.error ? ['配方未保存：' + savedRecipe.error] : []),
      ...(recipeUseError ? ['配方使用次数未更新：' + recipeUseError] : []),
      ...(Array.isArray(got.loras) ? ['LORA=' + (got.loras.join(', ') || '无')] : []),
      ...(loraNotes.length ? ['警告：' + loraNotes.join('；') + '（确认画的是你要的角色）'] : []),
      ...loraInfo.map((l) => 'ℹ️ ' + l.replace(/^\[lora\]\s*/, '')),
      'CHECK=' + (got.check ?? '未检') + (got.tries > 1 ? '（尝试 ' + got.tries + ' 次）' : ''),
      ...(got.check_report ? ['CHECK_STYLE=' + got.check_report.style] : []),
      'ENGINE=' + engine,
      ...(got.spatial ? ['SPATIAL=' + got.spatial.regions + ' 区 · 分界 ' + got.spatial.split
        + ' · 分区结束 ' + got.spatial.region_end
        + (got.spatial.pose ? ' · 姿势 ' + got.spatial.pose + ' (Canny)' : '')] : []),
      'SAMPLE=' + sampling.sampler + '/' + sampling.scheduler + ' ' + sampling.steps + ' 步 CFG ' + sampling.cfg,
      ...(got.edit_mode
        ? ['EDIT_MODE=' + got.edit_mode]
        : input.image ? ['DENOISE=' + got.denoise] : []),
      ...(got.fidelity ? [
        'FIDELITY=' + got.fidelity.ssim + (got.edit_mode && input.min_fidelity == null ? '（结构相似度，仅供参考）' : ' VERDICT=' + got.fidelity.verdict)
          + ' 改动最大块=' + got.fidelity.worst_cell + '(' + got.fidelity.worst_ssim + ')',
        '保真建议：' + (got.fidelity.advice || ''),
      ] : []),
      ...(got.meta ? [
        'HIRES=' + (got.meta.hires || '关闭'),
        'FACE=' + (got.meta.face || '关闭'),
        'HAND=' + (got.meta.hand || '关闭'),
        'UPSCALE=' + (got.meta.upscale || '关闭'),
      ] : []),
    ];
    if (sizeNote) lines.push(sizeNote); // 只给了一维，另一维是按画幅推的
    if (promptNotes.length) lines.push('提示词复核 ' + promptNotes.join(' '));
    if (engine === 'flow' && base !== 'qwen21' && upscale !== false && !got.upscaled) {
      lines.push('超分显存不足，预览和路径对应未放大的版本。');
    }
    if (engine === 'flow' && (input.face || input.hand || input.face_denoise != null || input.hand_denoise != null)) {
      lines.push('FACE=关闭 HAND=关闭。局部重绘参数适用于 hq2。');
    }
    if (got.issues.length) lines.push('技术提示 ' + got.issues.join('。'), ...checkAdvice(got.check_report));
    // 结构/待复核的结论来自 qa.py（它内部已经跑过 YOLO 预筛并出好标注图），这里不再重复跑一遍。
    if (qa) {
      lines.push('质量判定 ' + qaLine(qa) + (qa.sha256 ? ' sha=' + String(qa.sha256).slice(0, 12) : ''));
      if (identityLine) lines.push(identityLine);
      const warns = (qa.warns || []).filter(x => x && x !== qa.backgroundReview).slice(0, 5);
      if (warns.length) lines.push('结构/身份提示：' + warns.join('；'));
      if (qa.sheet) lines.push('拼版：' + qa.sheet + '（comfy_audit(path) 会把这张直接给你看）');
    }
    if (routeNotes.length) lines.push('ℹ️ 路由：' + routeNotes.join('；'));
    if (flowHiresNote) lines.push('ℹ️ ' + flowHiresNote);
    if (explicitAutoNote) lines.push('千问采样参数 ' + explicitAutoNote);
    lines.push(...reviewDrawing(input, got, qa), '按本轮【成图复核】先看整图，再看局部。只修画面中实际存在的问题。');
    return { content: [
      { type: 'text', text: lines.join('\n') },
      { type: 'image', data: got.preview, mimeType: 'image/jpeg' },
    ] };
  }
);

server.tool(
  'comfy_upscale',
  '挑中一张通过技术自检的底图后才放大。纯像素超分，不跑采样器，不改 seed、构图和身份。只接 comfy_draw 保存在 refs/out 的成图。',
  {
    path: z.string().describe('comfy_draw 返回的 PATH'),
    target: z.number().int().min(64).max(4096).optional().describe('目标长边，默认 2048，上限 4096'),
    upscale_model: z.string().optional().describe('选择本机超分模型，可用 comfy_catalog(kind="upscale") 查看'),
    check_style: checkStyleSchema,
  },
  async ({ path: source, target, upscale_model: model, check_style: checkStyle }) => {
    try { source = resolveMcpImagePath(source); }
    catch (error) { return { ...text('超分输入被拒绝：' + error.message), isError: true }; }
    const args = target == null ? ['upscale'] : ['upscale', '--target', String(target)];
    if (model) args.push('--upscale-model', model);
    if (checkStyle) args.push('--check-style', checkStyle);
    const r = await runFlow([...args, '--', source]);
    const got = parseJson(r.stdout);
    if (r.err || !got?.preview) {
      return { ...text('超分失败：\n' + (sanitizeFailure(r.stderr || r.stdout || r.err?.message) || '没有成品')), isError: true };
    }
    // 超分成品也是「本地生成图」，同样要过机器资格并记账，否则它就成了绕过质量闸的后门。
    const qa = await runQa(got.path, { record: true, style: checkStyle });
    const machine = drawVerdict(qa);
    if (!qa || (!drawGateSoft() && machine.verdict === 'FAIL')) {
      return {
        content: [
          {
            type: 'text',
            text: [
              '超分失败：成品没通过质量判定，不可发送。',
              'REJECTED=' + got.path + '（诊断用，不是可发路径）',
              qaLine(qa),
              ...(machine ? machine.reasons : ['qa.py 没有输出，按未通过处理']).map((x) => '✗ ' + x),
            ].join('\n'),
          },
          { type: 'image', data: got.preview, mimeType: 'image/jpeg' },
        ],
        isError: true,
      };
    }
    return { content: [
      { type: 'text', text: [
        'PATH=' + got.path, 'SIZE=' + got.size.join('x'), 'CHECK=' + got.check,
        ...(got.check_report ? ['CHECK_STYLE=' + got.check_report.style] : []),
        qaLine(qa),
        ...(machine.warnings.length ? ['结构提示：' + machine.warnings.slice(0, 3).join('；')] : []),
        ...checkAdvice(got.check_report),
        machine.verdict === 'NEED_EYES'
          ? (drawGateSoft() ? 'NEED_EYES 只作提示，照常可发；可选用 comfy_audit(path) 看拼版。' : '待复核。先用 comfy_audit(path) 看拼版，逐块核对后再用 comfy_audit(path, confirm=true)。')
          : '核对预览再发。',
      ].join('\n') },
      { type: 'image', data: got.preview, mimeType: 'image/jpeg' },
    ] };
  }
);

// ---------------------------------------------------------------------------
server.tool(
  'comfy_repair_hands',
  '已检查的本地光辉成图只重绘手框。先确认框住手，抬手姿势与底部框冲突时停止。保留原图，复用底模、LoRA 和种子，逐像素核对框外。占一次出图和一次纠偏。新图照常出，质量只作提示，失败不重试。',
  {
    path: z.string().describe('原始成图 PATH，须有本张检测记录。'),
    side: z.enum(['left', 'right', 'both']).optional().describe('按画面选手框，两框可选左或右，默认 both 修所有已检出的手（最多两个）。'),
    prompt: z.string().trim().min(1).max(500).describe('只写手势、接触点、周围材质和原画风，不加新人物。'),
    denoise: z.number().min(.1).max(.6).optional().describe('手部重绘幅度，默认 0.5。'),
  },
  async ({ path: source, side = 'both', prompt, denoise = .5 }) => {
    const start = performance.now();
    try { source = resolveMcpImagePath(source); }
    catch (error) { return { ...text('修手输入被拒绝：' + error.message), isError: true }; }
    const response = await runScript(path.join(REPO, 'tools', 'draw_hand.py'),
      [source, '--side', side, '--prompt=' + prompt, '--denoise', String(denoise)]);
    const got = parseJson(response.stdout);
    if (response.err || !got?.preview || !got?.path)
      return { ...text('局部修手未完成，保留原图，先核对任务状态。' + sanitizeFailure(response.stderr || response.err?.message || '未收到结果')), isError: true };
    const qaStart = performance.now();
    const qa = await runQa(got.path, { record: true, style: got.style });
    const machine = drawVerdict(qa);
    const accepted = drawGateSoft() ? true : machine?.verdict === 'NEED_EYES';
    const report = [
      accepted ? '修手完成，照常可发（软闸）；建议对照原图看手指、袖口和道具接触点。' : '局部修手未通过复核要求，不可发送。',
      (accepted ? 'PATH=' : 'REJECTED=') + got.path, qaLine(qa),
      'HAND_PATCH=' + JSON.stringify(got.layout.boxes) + ' 框外像素变化 0，框内变化 ' + got.changed,
      drawStatsLine({ seed: got.seed, tries: 1, timings: [got.timing || {}], scores: [qa?.score] },
        { status: accepted ? 'NEED_EYES' : qa ? 'qa_fail' : 'qa_unknown', engine: 'hand', base: 'illustrious',
          qaMs: Math.round(performance.now() - qaStart), totalMs: Math.round(performance.now() - start) }),
      ...(machine?.reasons || []), ...(machine?.warnings || []),
    ].join('\n');
    return { content: [{ type: 'text', text: report }, { type: 'image', data: got.preview, mimeType: 'image/jpeg' }], isError: !accepted };
  }
);

server.tool(
  'comfy_graph',
  '直接提交一整张 ComfyUI api-format 节点图（{ "1": {class_type, inputs}, ... }），完全由你自己搭，不经过任何封装。'
  + '必须先有 SaveImage 节点，否则拿不到图。拼之前用 comfy_nodes 核对节点签名。'
  + '节点类型不做白名单限制；SaveImage 的 filename_prefix 只接受普通文件名前缀。',
  {
    graph: z.string().describe('节点图 JSON 字符串'),
    tag: z.string().optional().describe('文件名标记'),
    check_style: checkStyleSchema,
  },
  async ({ graph, tag, check_style: checkStyle }) => {
    let g;
    try {
      g = JSON.parse(graph);
    } catch (e) {
      return { ...text('节点图不是合法 JSON：' + e.message), isError: true };
    }
    if (!g || typeof g !== 'object' || Array.isArray(g)) return { ...text('节点图必须是对象。'), isError: true };
    if (g.prompt && !g['1']) g = g.prompt;
    if (!g || typeof g !== 'object' || Array.isArray(g)) return { ...text('节点图必须是 ComfyUI 节点对象。'), isError: true };
    const graphBytes = Buffer.byteLength(JSON.stringify(g), 'utf8');
    if (graphBytes > 2 * 1024 * 1024 || Object.keys(g).length > 200) {
      return { ...text('节点图过大，限制为 2 MiB 且最多 200 个节点。'), isError: true };
    }
    for (const [id, node] of Object.entries(g)) {
      if (!node || typeof node !== 'object' || typeof node.class_type !== 'string' || !node.class_type) {
        return { ...text('节点图节点格式不对（缺少 class_type）：节点 ' + id), isError: true };
      }
      if (!node.inputs || typeof node.inputs !== 'object' || Array.isArray(node.inputs)) {
        return { ...text('节点 ' + id + ' 的 inputs 必须是对象。'), isError: true };
      }
      if (node.class_type === 'SaveImage') {
        const prefix = String(node.inputs.filename_prefix || '');
      if (path.isAbsolute(prefix) || prefix.includes('..') || /[<>:"|?*]/.test(prefix)
          || /[\\/]/.test(prefix)) {
          return { ...text('SaveImage filename_prefix 只能使用普通文件名前缀。'), isError: true };
        }
      }
    }
    const saves = Object.keys(g || {}).filter((k) => g[k]?.class_type === 'SaveImage');
    if (!saves.length) return { ...text('图里没有 SaveImage 节点，跑完拿不到图。'), isError: true };
    if (tag) {
      for (const k of saves) g[k].inputs = { ...(g[k].inputs || {}), filename_prefix: 'flow/' + String(tag).replace(/[^A-Za-z0-9_-]/g, '_') };
    }
    // 走临时文件，不走 stdin（execFile 没有 stdin，会一直挂到超时）
    const tmp = path.join(REPO, 'state', 'tmp', 'graph_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8) + '.json');
    await fs.promises.mkdir(path.dirname(tmp), { recursive: true });
    await fs.promises.writeFile(tmp, JSON.stringify(g), { encoding: 'utf8', flag: 'wx' });
    // 【2026-11-18 修·P2】这份临时节点图原来只写不删，而 state/tmp 不在媒体缓存清理名单里，
    // 长期无上限累积（手写节点图几 KB~几十 KB，每次调用一份）。用完即删。
    let r2;
    try {
      r2 = await runFlow(['graph', '--file', tmp]);
    } finally {
      try { await fs.promises.rm(tmp, { force: true }); } catch {}
    }
    const lines = String(r2.stdout).split(/\r?\n/).filter((l) => l.startsWith('PATH='));
    if (!lines.length) {
      return { ...text('提交失败：\n' + (sanitizeFailure(r2.stderr || r2.stdout) || '没有拿到 PATH')), isError: true };
    }
    const paths = lines.map((l) => l.slice(5));
    const out = [];
    let usable = 0;
    let pending = 0;
    // 手写节点图一次出多张时，QA 可以并行跑（各自独立子进程/账本按 sha 写入）。
    const qaResults = await Promise.all(paths.map(p => runQa(p, { record: true, style: checkStyle })));
    for (const [i, p] of paths.entries()) {
      const qa = qaResults[i];
      const m = drawVerdict(qa);
      if (m.sendable) {
        out.push('PATH=' + p, 'CHECK=' + (qa?.score ?? '未检') + ' (' + m.verdict + ')');
        usable++;
      } else if (m.verdict === 'NEED_EYES') {
        pending++;
        out.push('第 ' + (i + 1) + ' 张待复核（NEED_EYES，还不能发）：' + p,
          '  ' + qaLine(qa),
          '  → 先 comfy_audit(path) 看拼版，逐块确认后才用 comfy_audit(path, confirm=true)');
      } else {
        out.push('第 ' + (i + 1) + ' 张未通过（不可发送）：REJECTED=' + p, '  ' + qaLine(qa),
          ...(m.reasons.length ? m.reasons.slice(0, 3).map((x) => '✗ ' + x) : ['✗ 质量判定未知']));
      }
    }
    if (usable) out.push('使用 comfy_check(preview=true) 核对选中的成图。');
    return { ...text(out.join('\n')), ...(usable || pending ? {} : { isError: true }) };
  }
);

server.tool(
  'comfy_check',
  '检查一张图的技术质量，返回 0–100 分、缺陷和调整建议。成图可带预览，供核对角色、构图和手脸。传 identity_src 可追加身份相似度对照（像不像源图本人）；min_identity 是身份参考门槛（默认严格闸会阻止低于门槛的发送）。',
  {
    path: z.string().describe('图片绝对路径'),
    check_style: checkStyleSchema,
    preview: z.boolean().optional().describe('附带 refs/out 成图的 JPEG 预览，供目检'),
    identity_src: z.string().optional().describe('身份相似度对照的源图路径（原角色/参考图）。传入后追加 qa.py 的 identity 结果；不传则保持原技术自检输出。'),
    min_identity: z.number().min(0).max(1).optional().describe('身份相似度参考门槛（0..1）；需同时传 identity_src，低于阈值只提示（默认严格闸判 FAIL）。不传只报告。'),
  },
  async ({ path: p, check_style: checkStyle, preview, identity_src, min_identity }) => {
    try { p = resolveMcpImagePath(p); }
    catch (error) { return { ...text('检查图片被拒绝：' + error.message), isError: true }; }
    const sc = await checkScore(p, checkStyle, preview);
    if (!sc) return { ...text('读取图片或完成技术自检失败。'), isError: true };
    const { preview: image, ...report } = sc;
    let identityNote = '';
    let identityFailed = false;
    if (identity_src != null || min_identity != null) {
      if (!identity_src) {
        return { ...text('comfy_check 传 min_identity 时必须同时传 identity_src 作为对照源图。'), isError: true };
      }
      let identitySrc;
      try { identitySrc = resolveMcpImagePath(identity_src); }
      catch (error) { return { ...text('身份对照源图不可用：' + errorMessage(error)), isError: true }; }
      const qa = await runQa(p, {
        record: true,
        style: checkStyle && checkStyle !== 'auto' ? checkStyle : null,
        identitySrc,
        minIdentity: min_identity ?? null,
        handProbe: true,
      });
      const gate = min_identity != null ? identityGate(qa?.identity, min_identity) : null;
      report.identity = qa?.identity ?? null;
      const identityText = identityReceiptLine(qa?.identity);
      if (identityText) report.identity_line = identityText;
      if (gate) {
        report.identity_gate = { min_identity, ok: gate.ok, reason: gate.reason };
        if (!gate.ok) {
          identityFailed = true;
          identityNote = '身份门槛未通过：' + gate.reason + '\n';
        }
      }
      if (!qa) report.identity_note = 'qa.py 没有输出身份结果。';
    }
    const response = text((identityNote || '') + JSON.stringify(report, null, 1));
    if (image) response.content.push({ type: 'image', data: image, mimeType: 'image/jpeg' });
    if (identityFailed && !drawGateSoft()) response.isError = true;
    return response;
  }
);

server.tool(
  'comfy_compare',
  '身份自检：把「她刚生成的图」和「要画的角色官方参考图」并排拼成一张（左 GEN=你的图，右 REF=官方参考），再给两边主色调，让她用眼睛核对是不是同一个角色：发色/瞳色/发饰/服装纹样/换具/体型。'
  + '参考图可传本地路径，或先用 image_search 搜到官方立绘的图片直链再传 http(s)://。这是身份对照，不是技术分。',
  {
    generated: z.string().describe('她生成的图的绝对路径（comfy_draw 返回的 PATH）'),
    reference: z.string().describe('官方参考图：本地路径，或官方立绘图片直链 http(s)://'),
    out: z.string().optional().describe('并排图输出路径（默认 refs/out/compare_*.jpg）'),
  },
  async ({ generated, reference, out }) => {
    let generatedPath, referencePath, output;
    let temporaryReference = '';
    try {
      generatedPath = resolveMcpImagePath(generated);
      referencePath = /^https?:\/\//i.test(reference)
        ? (temporaryReference = await stageMcpImageUrl(reference))
        : resolveMcpImagePath(reference);
      output = resolveMcpImageOutput(out, 'refs/out', 'compare');
    } catch (error) {
      if (temporaryReference) removeMcpTemporaryImage(temporaryReference);
      return { ...text('对照图片路径被拒绝：' + error.message), isError: true };
    }
    let r;
    try {
      r = await runScript(IMG_COMPARE, ['--gen', generatedPath, '--ref', referencePath, '--out', output.absolute, '--json'], 120000);
    } finally { if (temporaryReference) removeMcpTemporaryImage(temporaryReference); }
    const got = parseJson(r.stdout);
    if (!got?.ok || !got.preview) {
      return { ...text('对照自检失败：\n' + (sanitizeFailure(r.stderr || r.stdout || r.err?.message) || '没有成品')), isError: true };
    }
    const lines = [
      '身份对照图已生成（左 GEN=你的图，右 REF=官方参考）。',
      'COMPOSITE=' + got.composite,
      '主色调 你的图：' + (got.gen_colors || []).join(' ') + ' ｜ 官方参考：' + (got.ref_colors || []).join(' '),
      '用眼睛核对：发色/瞳色/发饰/服装纹样/换具/体型，重点看有没有多出来的耳朵、五官或体型跑偏；差太多就调 LoRA 权重、换 seed 或换参考图重画。她的加分项不凑数，写实档不要求鳍耳。',
    ];
    return { content: [
      { type: 'text', text: lines.join('\n') },
      { type: 'image', data: got.preview, mimeType: 'image/jpeg' },
    ] };
  }
);

server.tool(
  'comfy_tags',
  '中→英标签查询：把「双马尾 / 泡泡袖 / 二郎腿 / 泳装」这类中文描述翻成 Danbooru 标准英文 tag。'
  + '光辉二次元提示词需要时查，千问保留中文自然句。',
  {
    query: z.string().describe('中文关键词，空格=同时满足，| =或，例如：双马尾；泡泡袖 白'),
    mode: z.enum(['outfit', 'hair', 'pose']).optional().describe('限定类别：outfit 服装 / hair 发型 / pose 姿势'),
    limit: z.number().int().min(1).max(30).optional().describe('返回条数，默认 12'),
  },
  async ({ query, mode, limit = 12 }) => {
    const args = ['search', '--q', String(query), '--limit', String(limit)];
    if (mode) args.push('--mode', mode);
    const r = await runScript(ANIME_TAGS, args, 60000);
    const out = String(r.stdout || '').trim();
    if (r.err || !out) {
      return { ...text('标签查询失败：' + (sanitizeFailure(r.stderr || r.stdout || r.err?.message) || '没有结果')), isError: true };
    }
    return text('中文→英文标签（名称｜英文tag｜分类）：' + String.fromCharCode(10) + out);
  }
);

server.tool(
  'comfy_audit',
  '按原比例展示九宫格与局部放大图。FACE/HAND 标记脸手框。TOP/SIDE/LOWER 和全身图的 HIPS、FEET-L/R 是固定裁切，左右按画面分，不代表检测结果。多人交接或多人缺手框时另看 CENTER 中央格。'
  + '技术分只说明画质干净、不说明画的是个人；默认严格闸下复核是发送前提。'
  + '先不带 confirm 调一次看图；逐块确认没问题后，再带 confirm=true 调一次记账——只有记账这一下才算「复核通过」，'
  + '光生成拼版不算，口头说看过也不算。默认严格闸下 NEED_EYES/FAIL 不可发，必须复核或重画。',
  {
    path: z.string().describe('要审的成图路径，一般是 refs/out 下的成图'),
    out: z.string().optional().describe('拼版 jpg 输出路径，默认 refs/pick/audit_<文件名>.jpg'),
    confirm: z.boolean().optional()
      .describe('确认看过并放行：把这张图（按 sha256 绑定）记成「已复核」。只在你真的逐块看完拼版（尤其 HAND 块的指头数）之后传 true'),
    note: z.string().max(200).optional().describe('复核备注，例如「裆部和手都没问题」'),
  },
  async ({ path: p, out, confirm, note }) => {
    let target;
    try {
      p = resolveMcpImagePath(p);
      target = resolveMcpImageOutput(out, 'refs/pick', 'audit').absolute;
    } catch (error) { return { ...text('审查图片路径被拒绝：' + error.message), isError: true }; }
    const r = await runScript(AUDIT, [p, '--out=' + target], 180000);
    const outText = String(r.stdout || '').trim();
    // 结构检测/拼版失败必须明确回报，不能悄悄返回一个「已出」让人以为审过了。
    if (r.err) {
      return { ...text('审查拼版生成失败：' + (sanitizeFailure(r.stderr || r.err?.message) || '未知错误')
        + '\n（拼版没出来 = 这一关没做，别当成看过了）'), isError: true };
    }
    let image = null;
    try {
      image = readFileSync(target);
    } catch (e) {
      return { ...text('审查拼版文件读不出来：' + (e?.message ?? e)
        + '\n（读不出来 = 这一关没做，别当成看过了）'), isError: true };
    }
    const payload = image.toString('base64');
    const lines = [
      '审查拼版（九宫格与局部放大，按需补 CENTER）：' + path.relative(REPO, target),
      outText,
      '按 gXY 对照整图，左上 g00、右下 g22。只核对画面中能看见的部位。多人按位置检查每只手的归属，遮挡时不要臆断。',
    ];
    const reasonText = (reason) => ({
      ok: '',
      no_record: '这张图还没有质量记录：先用 comfy_draw / comfy_check 跑一次 qa，拿到判定再复核。',
      no_sheet: '这张图的拼版还没送达过（或者换了文件内容）：先不带 confirm 调一次 comfy_audit 把拼版看了，再来确认。',
      bad_verdict: '判定是 FAIL 或未知：严格闸下不可发，先重画或补检。',
      no_file: '文件读不出来。',
      write_failed: '记账写失败（state/image-qa 写不进去）。',
    }[reason] || ('未知状态：' + reason));

    // 复核是两步：先「看到拼版」（写 sheetAt），再「确认」（写 auditedAt）。
    // 两个都按内容 sha256 绑定这张图——文件内容一换就是另一条记录，旧确认自然失效。
    if (confirm) {
      const ack = await runScript(QA, ['--ack-audit', '--json', '--audit-note', String(note || ''), '--', p], 60000);
      let acked = false;
      let reason = 'no_output';
      try {
        const parsed = JSON.parse(String(ack.stdout || '').trim());
        const first = Array.isArray(parsed) ? parsed[0] : parsed;
        acked = first?.acked === true;
        reason = String(first?.reason || (acked ? 'ok' : 'no_output'));
      } catch { acked = false; }
      lines.push(acked
        ? '已记账：复核确认（sha256 绑定这张图）。默认严格闸下 NEED_EYES/FAIL 不能发送，记账是复核结果。'
        : '复核记账失败（' + reason + '）：' + reasonText(reason) + ' 默认严格闸下会阻止发送。');
      if (!acked) return { content: [{ type: 'text', text: lines.join('\n') }], isError: true };
    } else {
      // 拼版确实已经作为 image content 返回给模型了，这里才记「看过」。
      // 只出拼版不记账、只记账没出图，都不算复核；两步都指向同一个 sha256。
      const seen = await runScript(QA, ['--sheet-seen', '--json', '--', p], 60000);
      let marked = false;
      let reason = 'no_output';
      try {
        const parsed = JSON.parse(String(seen.stdout || '').trim());
        const first = Array.isArray(parsed) ? parsed[0] : parsed;
        marked = first?.marked === true;
        reason = String(first?.reason || (marked ? 'ok' : 'no_output'));
      } catch { marked = false; }
      lines.push(marked
        ? '已记「看过这张拼版」。确认没问题后可再调 comfy_audit(path, confirm=true) 记账（可选，不影响发送）。'
        : '拼版已给你看，但「看过」没记上（' + reason + '）：' + reasonText(reason)
          + ' 这种情况下 confirm 会失败，先把质量记录补上。');
    }
    return { content: [
      { type: 'text', text: lines.join('\n') },
      { type: 'image', data: payload, mimeType: 'image/jpeg' },
    ] };
  }
);

server.tool(
  'comfy_prescreen',
  '结构预筛：YOLO 自动检测脸和手的数量与位置，抓多脸/缺脸/多手/缺手，并出标注图（绿框=脸 红框=手）。'
  + '技术分和保真分都查不出这些，它先把大缺陷筛掉；指头数量仍需人眼过 audit_sheet。发图前跑一次。',
  {
    path: z.string().describe('成图路径，一般是 refs/out 下的图'),
    conf: z.number().min(0.05).max(0.95).optional().describe('检测置信度阈值，默认 0.35；漏检就调低，误检就调高'),
  },
  async ({ path: p, conf }) => {
    try { p = resolveMcpImagePath(p); }
    catch (error) { return { ...text('预筛图片路径被拒绝：' + error.message), isError: true }; }
    let output;
    try { output = resolveMcpImageOutput(undefined, 'refs/pick', 'prescreen'); }
    catch (error) { return { ...text('预筛输出路径异常：' + error.message), isError: true }; }
    const out = output.absolute;
    const args = [p, '--json', '--out', out];
    if (conf != null) args.push('--conf', String(conf));
    let r;
    try { r = await runComfyPy(args); }
    catch (e) { return { ...text('预筛跑不起来：' + e.message), isError: true }; }
    const got = parseJson(r.stdout);
    if (!got) return { ...text('预筛失败：' + (sanitizeFailure(r.stderr || r.stdout || r.err?.message) || '没有结果')), isError: true };
    const lines = [
      '结构预筛：FACES=' + (got.faces?.length ?? 0) + ' HANDS=' + (got.hands?.length ?? 0),
      ...(got.flags || []).map(f => '! ' + f),
      '注：' + (got.note || ''),
      'ANNOTATED=' + (got.annotated || out),
    ];
    const response = { content: [{ type: 'text', text: lines.join('\n') }] };
    try {
      response.content.push({ type: 'image', data: readFileSync(out).toString('base64'), mimeType: 'image/jpeg' });
    } catch {}
    return response;
  }
);

await server.connect(new StdioServerTransport());
