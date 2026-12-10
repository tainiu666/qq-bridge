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
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
// 参数转译与质量判定抽在 draw-gate.js：桥接发图闸、MCP、验收脚本共用同一份口径。
import { drawVerdict, routeDraw, translateFlowArgs, translateHq2Args } from './draw-gate.js';
import { resolveMcpImageOutput, resolveMcpImagePath, stageMcpImageUrl, removeMcpTemporaryImage } from './mcp-image-paths.js';

const REPO = fileURLToPath(new URL('../', import.meta.url));
const FLOW = path.join(REPO, 'tools', 'comfy_flow.py');
const HQ2 = path.join(REPO, 'tools', 'draw_hq2.py');
const REFS = path.join(REPO, 'tools', 'refs.py');
const IMG_COMPARE = path.join(REPO, 'tools', 'img_compare.py'); // 身份对照：并排拼生成图 vs 官方参考
const ANIME_TAGS = path.join(REPO, 'tools', 'anime_tags.py'); // 中文→Danbooru 标签库
const AUDIT = path.join(REPO, 'tools', 'audit_sheet.py'); // 结构审查：九宫格 + FACE + CROTCH + HAND 手部放大（13 块）
const PRESCREEN = path.join(REPO, 'tools', 'detail_prescreen.py');
const QA = path.join(REPO, 'tools', 'qa.py'); // 出图总检：技术关 + 参数关 + 结构关，一份 verdict
// 露骨提示词识别（只用于「出图后必须人眼过」的强提醒，不参与任何打分）
// 2026-12-05 修：旧正则要求「裸」后面跟逗号/空格，所以中文写「裸体」「全裸」反而不触发兜底
// （漏保护）；同时和 qa.py 统一成一套判定：英文按词边界，中文只认明确词元。
const EXPLICIT_RE = new RegExp(
  '(?:^|[,\\s])(?:nude|naked|topless|pussy|vagina|labia|clitoris|vulva|nipple|areola|'
  + 'spread legs|penetration|explicit|nsfw)(?:$|[,\\s])'
  + '|裸体|全裸|赤裸|裸身|露骨|阴部|阴唇|私处|下体|乳晕|张开双腿|m字腿',
  'i'); // 结构预筛：YOLO 查脸/手数量与位置
// 预筛要 torch+ultralytics，只能跑在 ComfyUI 的 venv 里
const COMFY_PY = process.env.COMFY_PY || 'F:/Comfy-Desktop/ComfyUI-Installs/ComfyUI/ComfyUI/.venv/Scripts/python.exe';
const PY_CANDIDATES = [
  process.env.DSH_PYTHON,
  'C:/Users/TaiNiu/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/python/python.exe',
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

function runScript(script, args, timeout = TIMEOUT) {
  return new Promise((resolve, reject) => {
    const tryAt = (i) => {
      if (i >= PY_CANDIDATES.length) return reject(new Error('找不到可用的 python 解释器（试过 ' + PY_CANDIDATES.join(' / ') + '）'));
      execFile(PY_CANDIDATES[i], [script, ...args], {
        cwd: REPO,
        timeout,
        maxBuffer: 24 * 1024 * 1024,
        env: { ...process.env, DSH_PYTHON: PY_CANDIDATES[i], PYTHONIOENCODING: 'utf-8' },
      }, (err, stdout, stderr) => {
        if (err && err.code === 'ENOENT' && i + 1 < PY_CANDIDATES.length) return tryAt(i + 1);
        PY = PY_CANDIDATES[i];
        resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') });
      });
    };
    tryAt(0);
  });
}

function runFlow(args, timeout = TIMEOUT) {
  return runScript(FLOW, args, timeout);
}

function runHq2(args, timeout = TIMEOUT) {
  return runScript(HQ2, args, timeout);
}

// 用 ComfyUI 的 venv 跑需要 torch/ultralytics 的脚本（预筛）
function runComfyPy(args, timeout = 300000) {
  return new Promise((resolve, reject) => {
    execFile(COMFY_PY, [PRESCREEN, ...args], {
      cwd: REPO, timeout, maxBuffer: 24 * 1024 * 1024,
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

// 出图总检：技术分 + 参数关 + YOLO 结构关 + 露骨待复核，一条命令出 verdict。
// 用 qa.py 而不是自己拼，是因为桥接发图闸读的是同一份判定（按 sha256 记账），
// 两边各写一套迟早走偏：这边说通过、那边说待复核，图就卡在中间。
async function runQa(p, { record = true, style = null, faces = null } = {}) {
  const args = ['--json'];
  if (record) args.push('--record');
  if (style) args.push('--style', style);
  if (faces != null) args.push('--faces', String(faces));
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
  return bits.join(' · ');
}

// 【2026-11-19】LoRA 底座校验用：缓存 comfy_flow catalog 的 lora 行（含 name/base/label）。
let _LORA_ROWS = null;
async function loraRows() {
  if (_LORA_ROWS) return _LORA_ROWS;
  try {
    const r = await runFlow(['catalog', '--kind', 'lora', '--json'], 120000);
    const j = parseJson(r.stdout);
    if (Array.isArray(j?.loras) && j.loras.length) _LORA_ROWS = j.loras;
  } catch {}
  return _LORA_ROWS || [];
}
function matchLoraRow(name, rows) {
  const normalize = (value) => String(value || '').trim().toLowerCase().replace(/\.safetensors$/, '');
  const want = normalize(name);
  if (!want) return null;
  const exact = rows.find((r) => normalize(r.name) === want);
  if (exact) return exact;
  const aliases = rows.filter((r) => [r.label, ...(r.aliases || [])].some((alias) => normalize(alias) === want));
  if (aliases.length) return aliases.length === 1 ? aliases[0] : null;
  const sub = rows.filter((r) => normalize(r.name).includes(want) || normalize(r.label).includes(want));
  return sub.length === 1 ? sub[0] : null;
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
  '列出本机 ComfyUI 现在能吃的东西：底模、Qwen unet/vae/clip、全部 LoRA（带底座标签 sdxl_base_v1-0 或 qwen_image_2）、ControlNet、采样器、调度器。'
  + '找角色、画风、手部辅助时用 kind="lora" 加 query。可用 base="qwen21" 筛选本机 Qwen LoRA。已调校的条目有推荐权重、触发词和用法。',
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
        const label = [row.name, row.label, row.triggers, row.outfit_trigger, ...(row.aliases || [])].join(' ').toLowerCase();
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
  'comfy_draw',
  '用本地 ComfyUI 现场拼节点图出图，没有预设工作流。**画图前先读 docs/DRAW-SDXL.md 的「参数速查表」，照表抄 size/steps/hires/face/upscale；读不到就停手问主人，别凭印象写。** '
  + '【走哪条线】文生图默认光辉 illustrious；传 image 不给 base 自动 qwen21 + edit_mode=restyle；带 ckpt / denoise / controlnet 一律走光辉。 '
  + '【挂角色】先 comfy_catalog(kind="lora", query=角色) 拿触发词、推荐权重、底座，再按角色设定写发色瞳色服饰，最后才传 loras（可用中文名，权重可省）。回执里 [lora] 已挂…（触发词 X，权重 Y）是实际生效值，不像就先核这一行。底座不匹配（千问 LoRA 配光辉 / 光辉角色卡配千问 / 视频 LoRA）会在提交前拦下，只有 allow_mismatch=true 才放行。 '
  + '【改图】光辉 img2img：传 image + 描述改动，denoise 控幅度（0.45 起，0.55 是定稿档）；要锁构图用 canny，要锁姿势用 depth（直接取 refs 里 __depth 那批）。千问参考编辑：base=qwen21 + image + edit_mode（outfit 换装 / pose 换动作 / restyle 换画风），第二张目标参考传 edit_reference。 '
  + '【出图后】自检默认开、及格线 85。NEED_EYES 必须两步：先 comfy_audit(path) 看 13 块拼版（含 HAND），逐块看完再 comfy_audit(path, confirm=true) 记账——只出拼版不算确认；FAIL 一律不发。img2img 自动算保真，要硬拦再传 min_fidelity。 '
  + '【默认值】不传 size：光辉 896×1216 + 两段 hires ×1.68 → 1504×2040；千问 1024×1536（上限 2048 长边，hires 对千问无效，要更大只能改 size）。成片默认不超分，要像素超分才传 upscale。对比 LoRA 时固定 seed 并设 hires=false、upscale=false、face=false、hand=false。',
  {
    prompt: z.string().describe('画面描述。可以沿用 lora:文件名:权重 前缀，会自动抽成真正的 LoRA 层。'
    + '**只有千问画写实风女性才会自动补妆**（眼影/眼线/睫毛/眉/腮红/哑光唇）；二次元、Q 版、男性、光辉线一律不补，别自己加妆句。要素颜就写「素颜」或传 no_makeup'),
    engine: z.enum(['hq2', 'flow']).optional()
      .describe('默认 hq2：底模+LoRA+两段 hires，默认不超分、不开 FaceDetailer（实测同分）。img2img、ControlNet 和 qwen21 自动走 flow。'),
    ckpt: z.string().optional()
      .describe('SDXL 底模文件名。默认光辉主力底模（常规立绘与 nsfw 都用它，尺度靠正向 prompt 控，negative 里的私处词会被自动剥离）；'
        + '用 comfy_catalog(kind="ckpt") 看本机有哪些'),
    base: z.enum(['illustrious', 'qwen21']).optional().describe('底模。文生图默认 illustrious；图生图（传 image）不给 base 时默认 qwen21。'),
    loras: z.array(z.union([
      z.string(),
      z.object({ name: z.string(), weight: z.number().optional() }),
    ])).optional().describe('LoRA 列表，可用文件名、别名或 "文件名.safetensors:0.8"。省略权重时先用推荐值。可查 qq_list_loras 的 baseKind 和 usage'),
    allow_mismatch: z.boolean().optional()
      .describe('默认 false。底座不匹配（千问 LoRA 配光辉、光辉角色卡配千问、视频 LoRA）会被拦下并说明哪条要哪个底模；只有明确知道自己在故意混挂时才传 true。'),
    negative: z.string().optional().describe('额外负面词（内置通用负面已在）'),
    neg_preset: z.enum(['auto', 'real', 'none']).optional().describe('负面词预设：auto 在 qwen21 下自动补写实压制（anime/塑料脸/磨皮），real 强制补，none 不补'),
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
    image: z.string().optional().describe('要保留身份的角色原图路径，或普通 img2img 源图路径'),
    edit_mode: z.enum(['outfit', 'pose', 'restyle']).optional().describe('显式选择 base="qwen21" 后的参考编辑。outfit 换装，pose 换动作，restyle 换画风。省略 denoise、SDXL LoRA 和 ControlNet'),
    edit_reference: z.string().optional().describe('千问换装或换姿势的目标参考路径。图库素材先 refs_pick，用户第二张图先保存。省略时用文字描述改动'),
    denoise: z.number().optional().describe('普通 img2img 强度，低值多保留原图'),
    controlnet: z.enum(['canny', 'openpose', 'depth']).optional().describe('控制类型。轮廓线稿用 canny，骨架用 openpose，深度图用 depth。从 refs_search(kind="depth" 或 "anime_line") 找图，用 refs_pick 返回的 PATH 填 controlnet_image。'),
    controlnet_image: z.string().optional().describe('控制图路径；不给就用 image'),
    controlnet_strength: z.number().optional().describe('控制引导的权重；留空默认 0.5'),
    controlnet_start: z.number().min(0).lt(1).optional().describe('从哪个采样进度开始控制；默认 0'),
    controlnet_end: z.number().gt(0).max(1).optional()
      .describe('进度到多少停止控制；默认 1。早停可让后段恢复服装、表情等细节'),
    hires: z.union([z.boolean(), z.string()]).optional().describe('二次采样加倍。**千问（qwen21 / 带 image / edit_mode）不支持，传了会被忽略**，那类图要更大只能改 size（上限 2048）')
      .describe('二次采样：true 时 hq2 用默认 "1.68:0.55:26"（实测最清楚、无锯齿）、flow 用其默认 "1.5:0.45:12"；或自定 "缩放:denoise:步数"。这是细节量的真正来源；denoise 超 0.5 会开始改结构'),
    upscale: z.union([z.boolean(), z.string(), z.number()]).optional()
      .describe('省略或 false=不超分（默认，靠 hires 到长边约 2040）；true=真的开 --upscale（长边 2048）；数字=超分到该长边（--upscale --long-side N）。2026-12-05 修：以前 true/数字只改长边、根本没超分。千问忽略此参数'),
    upscale_model: z.string().optional().describe('指定超分模型名，只在 upscale=true 或数字时生效。hq2 默认 4x_fatal_Anime_500000_G，它锐化偏猛、缩回 2048 时睫毛和蕾丝边缘会出锯齿，所以默认不超分；真要超分可用 4x_foolhardy_Remacri'),
    face: z.boolean().optional().describe('hq2 面部修复，默认关。true 会真的传 --face（2026-12-05 修：以前只走 --no-face 分支等于开了不修）；大头像已清楚时保持关闭'),
    face_denoise: z.number().min(0.0001).max(1).optional()
      .describe('hq2 面部重绘强度，默认 0.4。希望多保留原五官时可降低'),
    hand: z.boolean().optional().describe('hq2 手部重绘。手是画面重点或底图出现粘连时按需开启'),
    hand_denoise: z.number().min(0.0001).max(1).optional()
      .describe('hq2 手部重绘强度，默认 0.5。小幅修整手型时可降低'),
    quality: z.boolean().optional().describe('hq2 专用。默认不加画质 LoRA；true 加光辉细节 LoRA（0.9），false 关闭'),
    check: z.boolean().optional().describe('默认 true：出图自动技术自检'),
    fidelity: z.boolean().optional().describe('保真自检，img2img/参考图编辑默认开启：量化成图相对源图改了多少结构（脸、饰品、衣服配色、姿势）。技术分查不出这些，这一关补。'),
    min_fidelity: z.number().min(0).max(1).optional().describe('保真硬门槛：ssim 低于它就判不合格并删除成图（如 0.85）；算不出分也算不合格。与 fidelity=false 同传会直接报错，不会静默放行。不传只报告不拦。'),
    prescreen: z.boolean().optional().describe('出图后结构预筛（YOLO 查脸/手数量）。**默认开**且已并入 qa.py 判定，不用手动调；传 false 只在明确要关掉检测时用（关掉后检测器状态记为 disabled，不再降级 NEED_EYES）。'),
    check_style: checkStyleSchema,
    tag: z.string().optional().describe('文件名标记，方便找'),
  },
  async (input) => {
    // 2026-11-30 主人要求：图生图默认走千问，不再默认光辉。
    // 显式 base 优先；带 ControlNet / denoise 的仍走光辉 SDXL img2img（千问走不了这两样）。
    // 2026-12-05：路由规则统一到 draw-gate.routeDraw()，和 tools/comfy_flow.py cmd_draw 开头
    // 那段是同一条：文生图默认光辉；传 image 不给 base 走千问并补 restyle；
    // 显式 SDXL 控制项（ckpt / denoise / ControlNet）一定优先走光辉；显式 base 永远优先。
    // 以前漏了 ckpt 和 controlnet_image：带了 SDXL 底模还被判成千问，最后报错或画出怪图。
    let routeNotes = [];
    {
      const route = routeDraw({
        base: input.base,
        editMode: input.edit_mode,
        editReference: input.edit_reference,
        image: input.image,
        denoise: input.denoise,
        controlnet: input.controlnet,
        controlnetImage: input.controlnet_image,
        ckpt: input.ckpt,
      });
      input.base = route.base;
      input.edit_mode = route.editMode;
      routeNotes = route.notes || [];
    }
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
      if (input.controlnet_image) input.controlnet_image = resolveMcpImagePath(input.controlnet_image);
    } catch (error) {
      return { ...text('图片输入被拒绝：' + errorMessage(error)), isError: true };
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
    // 兼容旧肌肉记忆：prompt 里的 lora:xxx:0.8 前缀自动抽出来
    let prompt = String(input.prompt || '');
    const extracted = [];
    prompt = prompt.replace(/(?:^|[,\s])lora:\s*([^:,]+?)\s*:\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+))\s*,?/gi, (_m, name, w) => {
      extracted.push([name.trim(), w]);
      return ', ';
    }).replace(/^\s*,\s*/, '').trim();

    const loras = [...extracted];
    for (const it of (Array.isArray(input.loras) ? input.loras : [])) {
      if (typeof it === 'string') {
        const s = it.trim();
        if (!s) continue;
        const m = s.match(/^(.*?)\s*:\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+))$/);
        loras.push(m ? [m[1].trim(), m[2]] : [s, null]);
      } else if (it && it.name) {
        loras.push([String(it.name), it.weight ?? null]);
      }
    }

    const checked = input.check !== false;
    const safeTag = (input.tag || 'qq').replace(/[^A-Za-z0-9_-]/g, '_');
    const rows = loras.length ? await loraRows() : [];
    const selected = loras.map(([name, weight]) => ({ name, weight, row: matchLoraRow(name, rows) }));
    const base = input.base ?? 'illustrious';
    // hq2 只做文生图；要 img2img / ControlNet / qwen21 写实，只能走 flow
    const needFlow = input.engine === 'flow'
      || Boolean(input.image) || Boolean(input.controlnet) || base === 'qwen21';
    const engine = needFlow ? 'flow' : 'hq2';

    // 2026-12-04：底座不匹配的判定统一交给 python 侧的 guard_lora_base()（tools/comfy_flow.py、
    // tools/draw_hq2.py、comfy_flow graph 三条路共用同一份文案），这里不再各写一套，避免同一个
    // 问题在 MCP 和命令行说成两种话。子进程非零退出时 stderr 会原样回到调用方。
    const loraSpecs = selected.map(({ name, weight, row }) => {
      const resolved = row?.name || name;
      return weight == null ? resolved : resolved + ':' + weight;
    });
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
    if (typeof upscale === 'number' && (!Number.isInteger(upscale) || upscale < 64 || upscale > 2048)) {
      return { ...text('成片长边请填写 64 到 2048 之间的整数。'), isError: true };
    }

    let args;
    let flowHiresNote = null;   // 千问被忽略的 hires，回执里要告诉她
    let explicitAutoNote = null; // 露骨图自动兜底改了什么，回执里要告诉她

    let r;
    const checkArgs = checked ? ['--check'] : [];
    if (input.check_style) checkArgs.push('--check-style', input.check_style);
    if (engine === 'hq2') {
      const t = translateHq2Args({
        size: sizeArg || (input.framing ? fW + 'x' + fH : null),
        ckpt: input.ckpt,
        allowMismatch: input.allow_mismatch,
        loraSpecs,
        loraDefaultWeight: 0.8,
        quality: input.quality === true ? 'on' : 'off',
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
      });
      args = ['--prompt', prompt, '--json', '--preview', ...checkArgs, ...t.args, '--tag', safeTag];
      flowHiresNote = t.notes.length ? t.notes.join('；') : null;
      r = await runHq2(args);
    } else {
      // 2026-12-04 爸爸反馈「千问默认画的又丑又崩，还发出来了」：根因不在提示词写得差，
      // 而在裸体图没兜住——①尺寸超千问原生约 1MP，比例被拉崩；②步数不够画不住复杂解剖；
      // ③不挂解剖 LoRA 时胸、胯、腿必崩。露骨图在这里强制兜底，不靠她自己记得。
      if (EXPLICIT_RE.test(String(input.prompt || ''))) {
        const effBase0 = String(base || input.base || (input.image || input.edit_mode ? 'qwen21' : ''));
        if (!effBase0 || /qwen/i.test(effBase0)) {
          const px = (() => { const m = /(\d+)\s*x\s*(\d+)/.exec(String(sizeArg || '')); return m ? Number(m[1]) * Number(m[2]) : 0 })();
          const add = (s) => { explicitAutoNote = explicitAutoNote ? explicitAutoNote + '；' + s : s };
          if (!px || px > 1080000) { sizeArg = '832x1216'; add('尺寸压到 832×1216（千问原生约 1MP，超了身体比例会被拉崩）'); }
          if (!input.steps || Number(input.steps) < 26) { input.steps = 26; add('步数提到 26（复杂解剖 20 步画不住）'); }
          // 2026-12-05 修：以前无条件挂解剖 LoRA，结果全身站姿也挂了 → 裆部被推到画面焦点，
          // 画出一根凸出的肉柱（实测 ref1nude_00001_.png）。DRAW-EXPLICIT 第 1 节写得很清楚：
          // 全身/半身「别挂解剖 LoRA」，那条 LoRA 只给特写用。
          const isCloseup = /特写|近景|近拍|局部|closeup|close-up|close up|裆部占满|阴部占满/i.test(String(input.prompt || ''));
          if (isCloseup) {
            if (!loraSpecs.some((s) => String(s).includes('解剖特写'))) {
              loraSpecs.push('非角色\\千问-解剖特写\\qwen2_1-femaledVaginus-nsfw-v1_3-fine_L22-31.safetensors:0.75');
              add('自动挂了解剖 LoRA 0.75（特写不挂必崩成肉块）');
            }
          } else {
            // 全身/半身：不挂解剖 LoRA，改用文档实测的安全句，把外阴画成「自然闭合、与肤色一致」，
            // 而不是让模型自由发挥成凸出肉块。已写过类似描述就不重复塞。
            const hasSafe = /外阴|自然闭合|形状秀气/.test(String(input.prompt || ''));
            if (!hasSafe) {
              // 2026-12-09 修：这句以前写在 input.prompt 上，可真正送进 python 的是上面那个
              // 局部 prompt 变量（--prompt 传的就是它），于是回执说「已补安全句」、模型根本没收到。
              prompt = String(prompt || '').replace(/\s*$/, '')
                + ' 下体画成干净整洁的外阴自然闭合、形状秀气含蓄、与周围肤色一致无明显色差。';
              add('全身/半身补了「外阴自然闭合」安全句（露骨全身不挂解剖 LoRA，挂了会凸出成肉柱）');
            } else {
              add('全身/半身不挂解剖 LoRA（挂了会把裆部推成凸出肉柱，要清楚请改特写构图）');
            }
          }
        }
      }
      const t = translateFlowArgs({
        base: input.base,
        ckpt: input.ckpt,
        loraSpecs,
        loraDefaultWeight: 0.8,
        negative: input.negative,
        negPreset: input.neg_preset,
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
        fidelitySrc: input.edit_reference ? String(input.image) : null,
        controlnet: input.controlnet,
        controlnetImage: input.controlnet_image,
        controlnetStrength: input.controlnet_strength,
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
      flowHiresNote = t.notes.length ? t.notes.join('；') : null;
      r = input.edit_mode ? await runReferenceEdit(args, input) : await runFlow(args);
    }
    const got = parseJson(r.stdout);
    // python 的 resolve() 遇到「名字近似但文件不同」会把提醒写到 stderr，出图成功时也要带回去，
    // 否则写错一个字母就悄悄换成别的角色，画出来人不对还查不出原因。
    // 只有 [lora] 前缀的模糊命中才算警告；文本编码器/底模的模糊命中由 python 侧标成
    // [clip]/[unet]，不再冒充「LoRA 写错了」（2026-12-09）。
    const stderrLines = String(r.stderr || '').split('\n').map((l) => l.trim());
    const loraNotes = stderrLines.filter((l) => l.includes('[lora] 名字不完全匹配'));
    // 「已挂 …（触发词 X，权重 Y）」是要她核对的**信息**，不是警告，单独用 ℹ️ 带出去。
    const loraInfo = stderrLines.filter((l) => l.includes('[lora] 已挂'));
    const techFailed = checked && got && (!Number.isFinite(got.check) || got.check < 85);
    if (r.err || !got?.path || !got.preview || techFailed) {
      const msg = techFailed
        ? ['技术自检未通过（85 分线），成图不可发送，文件已删除。',
          ...(Number.isFinite(got.check) ? ['CHECK=' + got.check] : []),
          ...(got.issues || []), ...checkAdvice(got.check_report)].join('\n')
        // python 原文（python.exe 绝对路径 / Traceback / 整条命令行含 prompt）不外泄
        : (sanitizeFailure(r.stderr || r.stdout || r.err?.message) || '没有拿到可检查的成图');
      return {
        content: [{
          type: 'text',
          text: '出图失败：\n' + msg
            + (/\u8fde\u4e0d\u4e0a/.test(msg) ? '\n\u2192 ComfyUI 没开。要么先开，要么这一张改用 generate_image(provider="dashscope") 并告诉对方换了通道。' : ''),
        }],
        isError: true,
      };
    }
    // 【机器资格·2026-12-05】技术分 85 只是其中一关，以前拿它当「全部过关」是这次审计的
    // 主要问题：结构预筛报了异常还照样回「技术自检通过」、照样给 PATH 让上层发出去。
    // 现在出图入口统一走 qa.py（技术关 + hq2 参数关 + YOLO 结构关 + 露骨待复核），
    // 它给 verdict，JS 侧只按同一份口径映射（draw-gate.drawVerdict），并且顺手记住 sha256，
    // 桥接发图闸读的就是同一条记录——这边说能发、那边说不能发的情况不会再出现。
    let qa = null;
    let machine = null;
    if (checked) {
      qa = await runQa(got.path, { record: true, style: input.check_style });
      machine = drawVerdict(qa);
      if (!qa || machine.verdict === 'FAIL') {
        const why = machine ? machine.reasons : ['qa.py 没有输出：质量状态未知，按未通过处理'];
        return {
          content: [
            {
              type: 'text',
              text: [
                '出图失败：质量判定未通过，这张不可发送。',
                // 故意不写标准 PATH=：这条线一直在给模型「可发路径」，它照抄就会拿去发。
                // 预览和诊断路径保留，但不给可发语义。
                'REJECTED=' + got.path + '（诊断用，不是可发路径）',
                'CHECK=' + (got.check ?? '未检'),
                qaLine(qa),
                ...why.map((x) => '✗ ' + x),
                ...((qa && qa.warns) || []).slice(0, 4).map((x) => '? ' + x),
                '按上面这些改：换 seed 重画、改构图或补参数；不要口头声称已经过关。',
              ].join('\n'),
            },
            { type: 'image', data: got.preview, mimeType: 'image/jpeg' },
          ],
          isError: true,
        };
      }
    }
    const sampling = got.meta || got;
    const needsEyes = machine?.verdict === 'NEED_EYES';
    const lines = [
      needsEyes
        ? '技术分过了，但结构判定是 NEED_EYES（待复核）：**还不能发**。先调 comfy_audit(path) 看拼版（含 HAND 手部放大，用来数指头），确认后才用 comfy_audit(path, confirm=true) 记账；只出拼版不算确认，口头说看过也不算。'
        : checked
          ? '技术自检通过（85 分线），结构预筛未见硬缺陷。请核对预览再发送。'
          : '调试成图。发送前先跑 comfy_check（85 分线）并核对预览。',
      'PATH=' + got.path,
      'SEED=' + got.seed + '\uff08\u8981\u4e00\u6a21\u4e00\u6837\u518d\u6765\u4e00\u5f20\u5c31\u586b\u8fd9\u4e2a\u6570\uff09',
      'SIZE=' + got.size.join('x'),
      'BASE_SIZE=' + got.base_size.join('x'),
      'BASE=' + (got.base || base),
      ...(Array.isArray(got.loras) ? ['LORA=' + (got.loras.join(', ') || '无')] : []),
      ...(loraNotes.length ? ['警告：' + loraNotes.join('；') + '（确认画的是你要的角色）'] : []),
      ...loraInfo.map((l) => 'ℹ️ ' + l.replace(/^\[lora\]\s*/, '')),
      'CHECK=' + (got.check ?? '未检') + (got.tries > 1 ? '（尝试 ' + got.tries + ' 次）' : ''),
      ...(got.check_report ? ['CHECK_STYLE=' + got.check_report.style] : []),
      'ENGINE=' + engine,
      'SAMPLE=' + sampling.sampler + '/' + sampling.scheduler + ' ' + sampling.steps + ' 步 CFG ' + sampling.cfg,
      ...(got.edit_mode
        ? ['EDIT_MODE=' + got.edit_mode, '改图后请与角色原图核对脸型、五官和发型，再确认指定的改动。']
        : input.image ? ['DENOISE=' + got.denoise] : []),
      ...(got.fidelity ? [
        'FIDELITY=' + got.fidelity.ssim + ' VERDICT=' + got.fidelity.verdict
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
    if (engine === 'flow' && upscale !== false && !got.upscaled) {
      lines.push('超分显存不足，预览和路径对应未放大的版本。');
    }
    if (engine === 'flow' && (input.face || input.hand || input.face_denoise != null || input.hand_denoise != null)) {
      lines.push('FACE=关闭 HAND=关闭。局部重绘参数适用于 hq2。');
    }
    if (got.issues.length) lines.push('技术提示 ' + got.issues.join('。'), ...checkAdvice(got.check_report));
    // 结构/待复核的结论来自 qa.py（它内部已经跑过 YOLO 预筛并出好标注图），这里不再重复跑一遍。
    if (qa) {
      lines.push('质量判定 ' + qaLine(qa) + (qa.sha256 ? ' sha=' + String(qa.sha256).slice(0, 12) : ''));
      const warns = (qa.warns || []).filter(Boolean).slice(0, 5);
      if (warns.length) lines.push('结构/身份提示：' + warns.join('；'));
      if (qa.sheet) lines.push('拼版：' + qa.sheet + '（comfy_audit(path) 会把这张直接给你看）');
    }
    // 2026-12-03：露骨图的 100 分最会骗人——裆部崩成肉柱也照样满分，这里强制提醒
    if (EXPLICIT_RE.test(String(input.prompt || ''))) {
      const stemX = got.path ? path.basename(got.path).replace(/\.(png|jpe?g|webp)$/i, '') : '';
      lines.push('⚠️ 这是露骨图：分数与 HANDS/FACES 都不能当放行条。必须过 '
        + 'refs/pick/audit_' + stemX + '.jpg 的九宫格：裆部形状（崩成肉柱/拉长/和腿粘连）、四肢连接、'
        + '手指数量，任一崩就换构图重画；确认无问题后用 comfy_audit(path, confirm=true) 记账才允许发送。');
    }
    if (routeNotes.length) lines.push('ℹ️ 路由：' + routeNotes.join('；'));
    if (flowHiresNote) lines.push('ℹ️ ' + flowHiresNote);
    if (explicitAutoNote) lines.push('ℹ️ 露骨图已自动兜底：' + explicitAutoNote + '。这几项是硬要求，别再手动改回去。');
    lines.push('看整图核对角色、人数、动作、构图，再放大看脸和手。画她自己另看双耳（人耳＋鲸鳍耳同时长就是废图）和加分项（蓝渐变发、蓝眼、围裙或鲸鱼元素、鲸尾、鳍耳，凑 2 项就算她），写实档不强求鳍耳。画别的角色按对方自己的特征比对。');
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
    target: z.number().int().min(768).max(2048).optional().describe('目标长边，默认 2048'),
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
    if (!qa || machine.verdict === 'FAIL') {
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
          ? '待复核：先 comfy_audit(path) 看拼版（含 HAND 块数指头），确认后再 comfy_audit(path, confirm=true)。'
          : '核对预览再发。',
      ].join('\n') },
      { type: 'image', data: got.preview, mimeType: 'image/jpeg' },
    ] };
  }
);

// ---------------------------------------------------------------------------
server.tool(
  'comfy_graph',
  '直接提交一整张 ComfyUI api-format 节点图（{ "1": {class_type, inputs}, ... }），完全由你自己搭，不经过任何封装。'
  + '必须先有 SaveImage 节点，否则拿不到图。拼之前用 comfy_nodes 核对节点签名。'
  + '仅允许标准采样与图像处理节点，文件读写节点和自定义节点会被拒绝。',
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
    const nodeTypes = new Set([
      'CheckpointLoaderSimple', 'LoraLoader', 'CLIPTextEncode', 'EmptyLatentImage',
      'LoadImage', 'LoadImageMask', 'VAEEncode', 'VAEDecode', 'KSampler', 'KSamplerAdvanced',
      'ControlNetLoader', 'ControlNetApply', 'ControlNetApplyAdvanced', 'Canny', 'OpenposePreprocessor',
      'DepthAnythingPreprocessor', 'ImageScale', 'ImageScaleBy', 'LatentUpscale', 'SaveImage',
      'CLIPSetLastLayer', 'ConditioningCombine', 'ConditioningConcat', 'ConditioningSetArea',
      'EmptySD3LatentImage', 'FluxGuidance', 'ModelSamplingSD3', 'BasicScheduler',
      'KSamplerSelect', 'RandomNoise', 'BasicGuider', 'SamplerCustomAdvanced', 'VAELoader',
      'CLIPLoader', 'UNETLoader', 'DualCLIPLoader', 'TripleCLIPLoader', 'EmptyLTXVLatentVideo',
      'LTXVConditioning', 'LTXVImgToVideo', 'LTXVEmptyLatentVideo', 'ImageOnlyCheckpointLoader',
    ]);
    const graphBytes = Buffer.byteLength(JSON.stringify(g), 'utf8');
    if (graphBytes > 2 * 1024 * 1024 || Object.keys(g).length > 200) {
      return { ...text('节点图过大，限制为 2 MiB 且最多 200 个节点。'), isError: true };
    }
    for (const [id, node] of Object.entries(g)) {
      if (!node || typeof node !== 'object' || typeof node.class_type !== 'string' || !nodeTypes.has(node.class_type)) {
        return { ...text('节点图包含未允许的节点类型：' + String(node?.class_type || '未知') + '（节点 ' + id + '）。请使用封装出图工具或维护节点白名单。'), isError: true };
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
    for (const [i, p] of paths.entries()) {
      // 手写节点图的产物同样要记账：它落在 refs/out、bridge 发图闸会按 sha256 查这条记录。
      const qa = await runQa(p, { record: true, style: checkStyle });
      const m = drawVerdict(qa);
      if (m.sendable) {
        out.push('PATH=' + p, 'CHECK=' + (qa?.score ?? '未检') + ' (' + m.verdict + ')');
        usable++;
      } else if (m.verdict === 'NEED_EYES') {
        pending++;
        out.push('第 ' + (i + 1) + ' 张待复核（NEED_EYES，还不能发）：' + p,
          '  ' + qaLine(qa),
          '  → 先 comfy_audit(path) 看拼版（含 HAND 块数指头），确认后才 comfy_audit(path, confirm=true)');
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
  '检查一张图的技术质量，返回 0–100 分、缺陷和调整建议。成图可带预览，供核对角色、构图和手脸。',
  {
    path: z.string().describe('图片绝对路径'),
    check_style: checkStyleSchema,
    preview: z.boolean().optional().describe('附带 refs/out 成图的 JPEG 预览，供目检'),
  },
  async ({ path: p, check_style: checkStyle, preview }) => {
    try { p = resolveMcpImagePath(p); }
    catch (error) { return { ...text('检查图片被拒绝：' + error.message), isError: true }; }
    if (preview && !p.toLowerCase().startsWith(path.join(REPO, 'refs', 'out').toLowerCase() + path.sep)) {
      return { ...text('预览需要 refs/out 下的成图。'), isError: true };
    }
    const sc = await checkScore(p, checkStyle, preview);
    if (!sc) return { ...text('读取图片或完成技术自检失败。'), isError: true };
    const { preview: image, ...report } = sc;
    const response = text(JSON.stringify(report, null, 1));
    if (image) response.content.push({ type: 'image', data: image, mimeType: 'image/jpeg' });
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
  + '写图或视频 prompt 前先把中文关键词查成 tag 再拼，别自己硬翻。',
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
  '把成图切成九宫格 + FACE + CROTCH + HAND 手部放大共 13 块拼版（HAND 块专门用来数指头），直接作为图片返回，让你真的看见每一块：手指数量、脚趾是否分开、裆部位置形状、有没有多耳或多肢。'
  + '技术分只说明画质干净、不说明画的是个人，定稿发图前必须过这一关。'
  + '先不带 confirm 调一次看图；逐块确认没问题后，再带 confirm=true 调一次记账——只有记账这一下才算「复核通过」，'
  + '光生成拼版不算，口头说看过也不算。NEED_EYES 的图在记账前发不出去。',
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
    if (r.err && !outText) {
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
      '审查拼版（九宫格 + FACE + CROTCH + HAND 共 13 块）：' + path.relative(REPO, target),
      outText,
      '逐块看：脸（眼鼻嘴、耳朵数）、双手（指头数量/指缝粘连）、双脚（脚趾分开）、裆部（形状位置、有没有和腿粘连）、躯干髋（三条腿/糊成一坨）。',
    ];
    const reasonText = (reason) => ({
      ok: '',
      no_record: '这张图还没有质量记录：先用 comfy_draw / comfy_check 跑一次 qa，拿到判定再复核。',
      no_sheet: '这张图的拼版还没送达过（或者换了文件内容）：先不带 confirm 调一次 comfy_audit 把拼版看了，再来确认。',
      bad_verdict: '判定是 FAIL 或未知：复核确认救不了这一类，得重画。',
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
        ? '已记账：复核确认（sha256 绑定这张图）。NEED_EYES 的图现在可以发了；技术/结构 FAIL 的图仍然发不出去。'
        : '复核记账失败（' + reason + '）：' + reasonText(reason) + ' 没记账就等于没确认，图仍然发不出去。');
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
        ? '已记「看过这张拼版」。逐块确认没问题后，再调 comfy_audit(path, confirm=true) 记账——只出拼版不算确认。'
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
