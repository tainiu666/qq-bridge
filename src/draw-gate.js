// 画图链路的「判定 + 参数转译」纯函数，零本仓依赖（只 import node:path）。
//
// 为什么单独一个文件：这些规则同时被三处用到——
//   1) src/mcp-comfy.js 把 MCP 参数转成 comfy_flow.py / draw_hq2.py 的 argv；
//   2) src/bridge.js 在 /api/images/send-file 决定这张图能不能往 QQ 发；
//   3) scripts/test-draw-chain-audit.mjs 做验收测试。
// 放在桥接主程序里没法单测（import 就起服务），放在 MCP 里也一样（要 MCP SDK），
// 所以抽成这个纯模块：只做纯计算，不碰网络、不写盘、不读环境变量、不读凭据。
//
// 判定口径（与 tools/qa.py 一致，Python 侧是事实源，这里只做同一套规则的 JS 镜像）：
//   PASS      技术 ≥85 且结构预筛没抓到硬缺陷 → 可以普通发送
//   WARN      技术 ≥85，只有提示项（漏检/手少/构图提示）→ 可以发，但回执要带提醒
//   NEED_EYES 技术过关但必须人眼/模型过九宫格（露骨图、或结构存疑）→ 只有「绑定这张图」的
//             显式复核确认才发；只生成拼版（comfy_audit 没带 confirm）不算确认
//   FAIL      技术分不够、多脸多手、参数关缩水、文件不可读 → 一律不许发
//   其它/空   → UNKNOWN，按不许发处理（宁可拦下让人跑一次 qa，也不假装通过）
import path from 'node:path';

export const QA_THRESHOLD = 85;

// 发图质量闸默认严格判定。排障时可显式设 QQB_DRAW_SOFT=1 临时只提示不拦。
export function drawGateSoft(env = process.env) {
  const raw = String(env?.QQB_DRAW_SOFT ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
}

export const DRAW_ROUTE_RULE = '【出图：本地优先，云端兜底】默认 comfy_draw。本地确实连不上、显存不足或确认超时未产图才用可用的 generate_image（改图 edit_image），不要传 provider。云端明确报 Service temporarily unavailable（包括 400）或 503 时停止云端重试，若本轮本地未试且允许切换，保留要求和参考图改走一次 comfy_draw。已试过两端就说明原因并停止。超时结果未知先核对原任务，禁止重复提交。参数错误或限定通道不切换；云端内容拒绝就回本地重画，默认严格质量闸，FAIL/NEED_EYES 不直接发送。排障时才显式设置 QQB_DRAW_SOFT=1。换通道要说明，仍须自检。';

export function isCloudDrawing(tool) {
  return tool === 'generate_image' || tool === 'generate_images' || tool === 'edit_image';
}

export function temporaryCloudFailure(message) {
  return /service temporarily unavailable|image request failed \(503\)|HTTP 503\b/i.test(String(message || ''));
}

// Only share an expiry per operation. Never carry prompts or conversation IDs between chats.
export function createDrawRouting(now = Date.now) {
  const until = new Map();
  return {
    observe({ type, tool, ok, error }) {
      if (type !== 'result' || !isCloudDrawing(tool)) return;
      const op = tool === 'edit_image' ? '改图' : '生图';
      if (ok === true) until.delete(op);
      else if (ok === false && temporaryCloudFailure(error)) until.set(op, now() + 120000);
    },
    hint() {
      const active = [...until].filter(([, end]) => end > now()).map(([op]) => op);
      return DRAW_ROUTE_RULE + (active.length
        ? ' 当前云端' + active.join('、') + '刚报临时不可用，本轮避开该通道。若限定该通道请告知稍后重试。' : '');
    },
  };
}

export function localDrawFailure(stderr, err, got, techFailed) {
  if (techFailed) {
    const low = got.check_report?.diagnostics?.some(d => d.issue === 'low_saturation');
    return { status: low ? 'low_saturation' : 'technical' };
  }
  if (got?.fidelity?.gate && got.fidelity.gate !== 'ok') {
    return { status: 'fidelity', message: '参考图保真未达标或无法评分，不能发送。请检查源图与编辑幅度。' };
  }
  const msg = String(stderr || '');
  if (err?.killed || /等图超时|超时（\d+ 秒）没等到输出|timed? ?out|TimeoutError/i.test(msg)) {
    const id = msg.match(/\bprompt_id=([a-f0-9-]{32,36})(?![\w-])/i)?.[1];
    const task = id ? ' prompt_id=' + id : '';
    return { status: 'timeout', message: '等待超时' + task + '，任务可能仍在运行。先查 ComfyUI 队列和历史，不要重复提交。' };
  }
  if (/连不上 ComfyUI/.test(msg)) {
    return { status: 'offline', message: '连不上 ComfyUI。请按本轮画图通道规则处理，已提交的任务先核对结果。' };
  }
  if (/CUDA out of memory|OutOfMemoryError|CUDA_ERROR_OUT_OF_MEMORY|not enough GPU memory/i.test(msg)) {
    return { status: 'oom', message: 'ComfyUI 显存不足。检查排队任务、尺寸和超分设置。' };
  }
  return { status: 'error' };
}

export function drawStatsLine(got, { status, engine, base, totalMs, qaMs }) {
  const times = got?.timings || [];
  const sum = key => times.length && times.every(t => Number.isFinite(t[key]))
    ? times.reduce((n, t) => n + t[key], 0) : undefined;
  const data = { status, engine, base, totalMs, qaMs, queueMs: sum('queueMs'),
    executionMs: sum('executionMs'), checkMs: sum('checkMs'), tries: got?.tries,
    scores: got?.scores?.map(n => n ?? '-').join('/'), seed: got?.seed,
    style: got?.check_report?.style, size: got?.base_size?.join('x'),
    steps: got?.meta?.steps ?? got?.steps, loras: got?.loras?.length,
    colorRetry: got?.color_retry ? 1 : undefined };
  return 'DRAW ' + Object.entries(data).filter(([, value]) => value != null)
    .map(([k, v]) => k + '=' + v).join(' ');
}
export const KNOWN_VERDICTS = Object.freeze(['PASS', 'WARN', 'NEED_EYES', 'FAIL']);

// ---------------------------------------------------------------------------
// 「这张是不是本地画图链路生成的」——决定要不要过质量闸。
// 三条任一成立即算生成图：
//   1) PNG 里有我们自己的 dsh_engine 标记（comfy_flow / draw_hq2 都会写）；
//   2) PNG 里有 ComfyUI 自己写的 prompt / workflow 文本块（comfy_graph 的裸节点图没有
//      dsh_engine，但 ComfyUI 保存时一定带 prompt；comfy_upscale 出来的图同理）；
//   3) 文件在出图目录（refs/out）下——兼容改造前的老图，它们什么标记都没有。
// 网图直链、QQ 上传原图、refs/pick 里的素材、视频都不会命中，保持原行为。
// ---------------------------------------------------------------------------
export function pngTextFields(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) return {};
  if (buf.readUInt32BE(0) !== 0x89504e47 || buf.readUInt32BE(4) !== 0x0d0a1a0a) return {};
  const out = {};
  let off = 8;
  while (off + 12 <= buf.length) {
    const len = buf.readUInt32BE(off);
    if (len < 0 || off + 12 + len > buf.length) break;
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'tEXt') {
      const z = data.indexOf(0);
      if (z > 0) out[data.toString('latin1', 0, z)] = data.toString('latin1', z + 1);
    } else if (type === 'iTXt') {
      const z = data.indexOf(0);
      if (z > 0 && data[z + 1] === 0) {
        const p1 = data.indexOf(0, z + 3);
        const p2 = p1 >= 0 ? data.indexOf(0, p1 + 1) : -1;
        if (p2 >= 0) out[data.toString('latin1', 0, z)] = data.toString('utf8', p2 + 1);
      }
    } else if (type === 'IEND') break;
    off += 12 + len;
  }
  return out;
}

/** 文件是否落在出图目录下（大小写不敏感，兼容 Windows 盘符大小写差异）。 */
export function isInOutputDir(filePath, outDir) {
  if (!filePath || !outDir) return false;
  const norm = (p) => path.resolve(String(p)).replace(/\\/g, '/').toLowerCase();
  const dir = norm(outDir).replace(/\/+$/, '');
  const file = norm(filePath);
  return file.startsWith(dir + '/');
}

// 云端成片来源标记：写入 PNG tEXt 字段，供发图闸门识别「这也是生成图」。
// 只定义纯常量与纯函数，写 PNG / 写 SHA 侧车由 bridge 负责；本模块不碰磁盘。
export const CLOUD_MARKER_FIELD = 'dsh_cloud';
export const CLOUD_PNG_FIELDS = Object.freeze(['dsh_cloud', 'dsh_cloud_engine', 'dsh_cloud_model', 'dsh_cloud_at']);
export const CLOUD_MARKER_VALUE = '1';

function cloudText(value, max = 120) {
  if (value === undefined || value === null) return '';
  return String(value).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max);
}

/**
 * 生成要写进云端成片 PNG 的溯源文本字段。纯函数：不读时间、不读环境。
 * 例：{ engine: 'openai-compat', model: 'gpt-image-2.6', at: 1700000000000 }
 *  → { dsh_cloud: '1', dsh_cloud_engine: 'openai-compat', dsh_cloud_model: 'gpt-image-2.6', dsh_cloud_at: '1700000000000' }
 */
export function cloudSourceFields({ engine, model, at } = {}) {
  const out = { [CLOUD_MARKER_FIELD]: CLOUD_MARKER_VALUE };
  const engineText = cloudText(engine, 40);
  if (engineText) out.dsh_cloud_engine = engineText;
  const modelText = cloudText(model, 120);
  if (modelText) out.dsh_cloud_model = modelText;
  const atText = at instanceof Date ? at.toISOString() : cloudText(at, 40);
  if (atText) out.dsh_cloud_at = atText;
  return out;
}

/**
 * @param {Buffer} buf 文件内容（可为空 Buffer）
 * @param {{filePath?:string, outDir?:string, cloudMarker?:unknown, cloudPath?:string}} [opts]
 * @returns {{generated:boolean, why:string}}
 */
export function detectGenerated(buffer, opts = {}) {
  const fields = pngTextFields(buffer);
  // 云端来源优先：PNG 带 dsh_cloud，或调用方已确认是云端产物（cloudMarker/cloudPath）。
  if (Object.hasOwn(fields, CLOUD_MARKER_FIELD) || opts.cloudMarker || opts.cloudPath) {
    return { generated: true, why: 'cloud_metadata' };
  }
  if (fields.dsh_engine) return { generated: true, why: 'dsh_engine' };
  if (fields.prompt || fields.workflow) return { generated: true, why: 'comfy_prompt_block' };
  if (isInOutputDir(opts.filePath, opts.outDir)) return { generated: true, why: 'output_dir' };
  return { generated: false, why: 'not_generated' };
}

export function isGeneratedImage(buffer, opts = {}) {
  return detectGenerated(buffer, opts).generated;
}

/**
 * 把 qa.py 的一条记录换算成「能不能发」。
 * 状态必须是白名单里的四种之一：空值或未知字符串一律 UNKNOWN 不放行
 * （不能因为分数高就把「不知道是什么状态」当成通过）。
 */
export function drawVerdict(rec, opts = {}) {
  const soft = opts.soft === true || (opts.soft === undefined && drawGateSoft(opts.env));
  const threshold = Number.isFinite(opts.threshold) ? opts.threshold : QA_THRESHOLD;
  const audited = opts.audited === true || Boolean(rec && rec.auditedAt);
  const reasons = Array.isArray(rec && rec.reasons) ? [...rec.reasons] : [];
  const warnings = Array.isArray(rec && rec.warns) ? [...rec.warns] : [];
  const score = Number(rec && rec.score);
  const raw = String((rec && rec.verdict) || '').trim().toUpperCase();
  if (!rec) {
    return { verdict: 'UNKNOWN', sendable: soft, needsAudit: false, score: null,
      reasons: ['没有质量记录：没跑过 qa.py，不能当作通过'], warnings, softened: soft };
  }
  if (!KNOWN_VERDICTS.includes(raw)) {
    return { verdict: 'UNKNOWN', sendable: soft, needsAudit: false,
      score: Number.isFinite(score) ? score : null,
      reasons: reasons.concat('质量记录的状态不可识别（' + (raw || '空') + '），不算通过'), warnings, softened: soft };
  }
  if (!Number.isFinite(score)) {
    return { verdict: 'FAIL', sendable: soft, needsAudit: false, score: null,
      reasons: reasons.concat('拿不到技术分（自检脚本不可用或超时），不算通过'), warnings, softened: soft };
  }
  if (score < threshold) {
    return { verdict: 'FAIL', sendable: soft, needsAudit: false, score,
      reasons: reasons.concat('技术分 ' + score + ' < ' + threshold), warnings, softened: soft };
  }
  if (raw === 'FAIL') {
    return { verdict: 'FAIL', sendable: soft, needsAudit: false, score, reasons, warnings, softened: soft };
  }
  if (raw === 'NEED_EYES') {
    // 严格模式要求绑定当前文件的复核确认，软闸仅用于显式排障。
    return { verdict: 'NEED_EYES', sendable: soft || audited, needsAudit: !audited, score, reasons, warnings, softened: soft && !audited };
  }
  return { verdict: raw, sendable: true, needsAudit: false, score, reasons, warnings };
}

/**
 * 发图夹具：决定 /api/images/send-file 里这张图过不过。
 * 只拦「本地画图链路生成的图」；视频、网图直链、QQ 上传的原图保持原行为。
 *
 * entry 必须按**当前文件内容**的 sha256 取（bridge 就是这么查的）。这里再校验一次
 * entry.sha256 与 opts.fileSha 是否一致：防止有人把别的图的合格记录拿来给这张图背书。
 *
 * @returns {{allow:boolean, code:string, message:string, verdict?:string}}
 */
export function imageSendDecision(entry, opts = {}) {
  if (opts.isVideo) return { allow: true, code: 'video', message: '' };
  if (!opts.generated) return { allow: true, code: 'not_generated', message: '' };
  const soft = opts.soft === true || (opts.soft === undefined && drawGateSoft(opts.env));
  if (!entry) {
    if (soft) return { allow: true, code: 'qa_missing_soft', verdict: 'UNKNOWN', message: '软闸放行：这张生成图还没有质量记录，按提示放行（不再拦发）。' };
    return { allow: false, code: 'qa_missing', verdict: 'UNKNOWN',
      message: '这张是本地生成图，但还没有质量记录。先跑 qa.py / comfy_check 拿到技术分与结构判定，再发。' };
  }
  if (opts.fileSha && entry.sha256 && String(entry.sha256).toLowerCase() !== String(opts.fileSha).toLowerCase()) {
    return soft ? { allow: true, code: 'qa_stale_soft', verdict: 'UNKNOWN', message: '软闸放行：sha256 不一致只提示不拦发。' } : { allow: false, code: 'qa_stale', verdict: 'UNKNOWN',
      message: '质量记录绑的不是这张图（sha256 不一致）：记录已过期或被换了文件。重新跑一次 qa.py。' };
  }
  const v = drawVerdict({
    verdict: entry.verdict, score: entry.score,
    reasons: entry.reasons || [], warns: entry.warns || [],
    auditedAt: entry.auditedAt
  }, { threshold: opts.threshold });
  if (v.verdict === 'FAIL') {
    if (soft) return { allow: true, code: 'qa_fail_soft', verdict: 'FAIL', message: '软闸放行：质量判定 FAIL（' + (v.reasons.join('；') || '结构或技术提示') + '），只作提示，不拦发。' };
    return { allow: false, code: 'qa_fail', verdict: 'FAIL',
      message: '这张图质量判定 FAIL，不许普通发送：' + (v.reasons.join('；') || '结构或技术不过关')
        + '。换种子/换构图重画，不要口头声称已经过关。' };
  }
  if (v.verdict === 'NEED_EYES') {
    if (soft && !entry.auditedAt) return { allow: true, code: 'qa_needs_eyes_soft', verdict: 'NEED_EYES', message: '软闸放行：待复核图（NEED_EYES）只作提示，不拦发。' };
    if (v.sendable) {
      return { allow: true, code: 'qa_audited', verdict: 'NEED_EYES',
        message: '待复核图已有绑定本文件的复核确认（comfy_audit confirm），按人工确认放行。' };
    }
    return { allow: false, code: 'qa_needs_eyes', verdict: 'NEED_EYES',
      message: '这张图是待复核（NEED_EYES）：技术分只说明画质干净，结构必须过九宫格。'
        + '先调 comfy_audit(path) 看 13 块拼版（含 HAND 手部放大，用来数指头），'
        + '逐块看完才用 comfy_audit(path, confirm=true) 记账；'
        + '只生成拼版不算确认，口头宣称也不算。' };
  }
  if (v.verdict === 'UNKNOWN') {
    if (soft) return { allow: true, code: 'qa_unknown_soft', verdict: 'UNKNOWN', message: '软闸放行：质量状态不可识别，只作提示，不拦发。' };
    return { allow: false, code: 'qa_unknown', verdict: 'UNKNOWN',
      message: '质量状态不可识别或记录不完整，先重跑 qa.py 再发。' };
  }
  return { allow: true, code: v.verdict === 'WARN' ? 'qa_warn' : 'qa_pass', verdict: v.verdict,
    message: v.verdict === 'WARN'
      ? (opts.cloud ? '云端图已放行。WARN 是提醒，不代表细节判定失败，不要仅因 WARN 转回本地重画。' : '已放行，但有结构提示要自己核对：')
        + (v.warnings.slice(0, 3).join('；') || '见 qa.py 输出')
      : '' };
}

// ---------------------------------------------------------------------------
// 参数转译：MCP 的布尔/数字开关 → 命令行开关。
// 这里的三个 bug 是审计确认过的，改完必须由 scripts/test-draw-chain-audit.mjs 锁住：
//   1) face=true 以前只走 --no-face 分支，等于「开了也不修脸」；
//   2) upscale=true 以前只改 --long-side，不传 --upscale，等于「说要超分但没超分」；
//   3) upscale=数字 同理，长边传了、超分没开。
// 明确 false 必须保留成 --no-face / --no-upscale（默认本来就是关，但显式声明要能说清楚）。
// ---------------------------------------------------------------------------

/** MCP comfy_draw → tools/draw_hq2.py 的 argv（不含 --json/--preview 之类由外层加）。 */
export function translateHq2Args(input = {}) {
  const args = [];
  const notes = [];
  if (input.size) args.push('--size', String(input.size));
  if (input.ckpt) args.push('--ckpt', String(input.ckpt));
  if (input.allowMismatch) args.push('--allow-mismatch');
  args.push('--loras', (input.loraSpecs || []).join(','),
    '--lora-default-weight', String(input.loraDefaultWeight ?? 0.8),
    '--quality', String(input.quality ?? 'off'));
  if (input.negative) args.push('--extra-negative=' + String(input.negative));
  if (input.noExtraEars) args.push('--no-extra-ears');
  if (input.steps) args.push('--steps', String(input.steps));
  if (input.cfg != null) args.push('--cfg', String(input.cfg));
  if (input.sampler) args.push('--sampler', String(input.sampler));
  if (input.scheduler) args.push('--scheduler', String(input.scheduler));
  if (input.seed != null) args.push('--seed', String(input.seed));

  if (input.hires === false) args.push('--no-hires');
  else if (typeof input.hires === 'string' && input.hires.trim()) args.push('--hires=' + input.hires.trim());

  // 超分：true → 真的开 --upscale（长边用脚本默认 2048）；数字 → 开超分并指定长边；false → 明确关。
  if (input.upscale === true) {
    args.push('--upscale');
  } else if (typeof input.upscale === 'number') {
    args.push('--upscale', '--long-side', String(input.upscale));
  } else if (input.upscale === false) {
    args.push('--no-upscale');
  }
  if (input.upscaleModel) args.push('--upscale-model', String(input.upscaleModel));

  // 修脸：true → 真的开 --face；false → --no-face；给了 face_denoise 也开脸并带上强度。
  const faceOn = input.face === true || input.faceDenoise != null;
  if (faceOn) {
    args.push('--face');
    if (input.faceDenoise != null) args.push('--face-denoise', String(input.faceDenoise));
    if (input.face === false) notes.push('face=false 但给了 face_denoise：以 face_denoise 为准开了修脸，若要完全关掉请两个都别传。');
  } else if (input.face === false) {
    args.push('--no-face');
  }

  const handOn = input.hand === true || input.handDenoise != null;
  if (handOn) {
    args.push('--hand');
    if (input.handDenoise != null) args.push('--hand-denoise', String(input.handDenoise));
  }

  // 试稿选优：仅 hq2 支持，1 是默认值（不传），>1 才加 --draft-variants。
  if (Number.isInteger(input.draftVariants) && input.draftVariants > 1) {
    args.push('--draft-variants', String(input.draftVariants));
  }
  return { args, notes };
}

/** MCP comfy_draw → tools/comfy_flow.py draw 的 argv（不含子命令 'draw'，也不含 --json/--preview；调用方已补 draw）。 */
export function translateFlowArgs(input = {}) {
  const args = [];
  const notes = [];
  if (input.spatial) {
    if ([input.base, input.effectiveBase].some(x => x && x !== 'illustrious') || input.editMode)
      return { error: '区域控制只支持光辉 SDXL，不能与千问参考编辑混用。' };
    args.push('--spatial', JSON.stringify(input.spatial));
  }
  if (input.base) args.push('--base', String(input.base));
  if (input.ckpt) args.push('--ckpt', String(input.ckpt));
  args.push('--lora-default-weight', String(input.loraDefaultWeight ?? 0.8));
  for (const spec of input.loraSpecs || []) args.push('--lora', spec);
  if (input.negative) args.push('--negative', String(input.negative));
  if (input.negPreset) args.push('--neg-preset', String(input.negPreset));
  if (input.noMakeup) args.push('--no-makeup');
  if (input.noExtraEars) args.push('--no-extra-ears');
  if (input.size) args.push('--size', String(input.size));
  if (input.framing) args.push('--framing', String(input.framing));
  if (input.steps) args.push('--steps', String(input.steps));
  if (input.cfg != null) args.push('--cfg', String(input.cfg));
  if (input.sampler) args.push('--sampler', String(input.sampler));
  if (input.scheduler) args.push('--scheduler', String(input.scheduler));
  if (input.seed != null) args.push('--seed', String(input.seed));
  if (input.image && !input.editMode) args.push('--image', String(input.image));
  if (input.denoise != null) args.push('--denoise', String(input.denoise));

  // 保真：false 与 min_fidelity 同时给是自相矛盾，必须明确报错。
  if (input.fidelity === false && input.minFidelity != null) {
    return { error: 'min_fidelity 与 fidelity=false 冲突：要么关掉保真（不传 min_fidelity），要么保留硬门槛。' };
  }
  if (input.fidelity === false) args.push('--no-fidelity');
  if (input.minFidelity != null) args.push('--min-fidelity', String(input.minFidelity));
  if (input.fidelitySrc) args.push('--fidelity-src', String(input.fidelitySrc));
  if (input.pairedReference) args.push('--paired-reference');

  if (input.controlnet) {
    args.push('--controlnet', String(input.controlnet));
    if (input.controlnetImage) args.push('--cn-image', String(input.controlnetImage));
    if (input.controlnetStrength != null) args.push('--cn-strength', String(input.controlnetStrength));
    if (input.controlnetStart != null) args.push('--cn-start', String(input.controlnetStart));
    if (input.controlnetEnd != null) args.push('--cn-end', String(input.controlnetEnd));
  }

  if (input.hires) {
    args.push('--hires');
    if (typeof input.hires === 'string' && input.hires.trim()) args.push(input.hires.trim());
  }
  if (input.upscale !== false && input.upscale !== undefined && input.upscale !== null) {
    args.push('--upscale', input.upscale === true ? 'auto' : String(input.upscale));
  }
  if (input.upscaleModel) args.push('--upscale-model', String(input.upscaleModel));
  if (input.allowMismatch) args.push('--allow-mismatch');
  if (input.tag) args.push('--tag', String(input.tag));
  return { args, notes };
}

// 旧会话可能显式填了 qwen21 + restyle，单图局部改色需要优先纠正。
export function isLocalizedColorEdit(input = {}) {
  if (!input.image || input.editReference || input.spatial ||
      (input.editMode && input.editMode !== 'restyle')) return false;
  if (input.colorRegion) return true;
  const color = /[红橙黄绿青蓝紫粉黑白灰棕金银褐靛]|色系|#[\da-f]{6}\b|\b(?:pink|red|blue|green|yellow|purple|orange|black|white|gold|silver|teal|brown|grey|gray)\b/i;
  return [input.brief, input.prompt].some(value => String(value || '').split(/[\n。！？；;]/).some(line => {
    if (/整张图|全图|整体色调|全局|entire image|whole image/i.test(line)) return false;
    return line.split(/[,，]/).some(part => {
      if (/(?:别|不要|禁止|无需|不必|不能|不)(?:把|将|改|换)|(?:换成|改为|变成|改成).{0,15}(?:画风|风格|连衣裙|套装|礼服)/.test(part)) return false;
      if (/^(?:只|仅)(?:改|换).{1,20}颜色/.test(part.trim())) return true;
      if (/局部(?:改色|换色|调色)|(?:把|将|只改|仅改|只换|仅换|给).{1,30}(?:改色|换色|调色)/.test(part)) return true;
      const change = part.match(/(.+?)(?:改成|改为|换成|换为|变成|调成|染成|涂成|变为|调为|颜色为|颜色改|改到|染为)(.+)/);
      if (change && color.test(change[2]) && !/^(?:把|将)?(?:这张图|图片|画面|原图)$/.test(change[1].trim())) return true;
      return /\b(?:recolou?r|tint|change|turn|paint|dye|make|switch)\b/i.test(part) && color.test(part)
        && /\b(?:only|just|recolou?r|tint|change .{1,50} to|keep the rest|leave everything else)\b/i.test(line)
        && !/\b(?:do not|don't|style|outfit change)\b/i.test(part);
    });
  }));
}

export function routeDraw(input = {}) {
  if (isLocalizedColorEdit(input)) {
    const denoise = input.denoise ?? 0.5;
    return { base: 'illustrious', editMode: undefined, denoise,
      notes: ['局部改色使用光辉 img2img，denoise=' + denoise + '。对照原图检查目标颜色和其他区域，未达标时说明原因，禁止用脚本反复试坐标。'] };
  }
  const explicitSdxl = Boolean(input.ckpt || input.denoise != null
    || input.controlnet || input.controlnetImage || input.spatial);
  const out = { base: input.base, editMode: input.editMode, denoise: input.denoise, notes: [] };
  if (!out.base) {
    if (input.editMode || input.editReference) out.base = 'qwen21';
    else if (input.image && !explicitSdxl) { out.base = 'qwen21'; out.editMode = 'restyle'; out.notes.push('图生图默认千问，已补 edit_mode=restyle'); }
    else out.base = 'illustrious';
  }
  // 显式千问 + 原图但没给模式：CLI 会直接报错，这里按同一条规则补 restyle，别把非法组合传下去。
  if (out.base === 'qwen21' && input.image && !out.editMode && !explicitSdxl) {
    out.editMode = 'restyle';
    out.notes.push('千问改图必须带模式，已补 restyle');
  }
  return out;
}

// ---------------------------------------------------------------------------
// 画图回执渲染：python/MCP 新字段（身份、任务号、租约、对账、试稿、配方 lint）
// 统一在 JS 侧格式化，字段缺失时返回空，不改动旧回执内容。
// ---------------------------------------------------------------------------
function receiptText(value, max = 200) {
  const s = String(value ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, Math.max(0, max - 1)) + '…' : s;
}

function receiptSummary(value, max = 200) {
  if (value == null || value === false || value === '') return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return receiptText(value, max);
  if (Array.isArray(value)) {
    return receiptText(value.map(item => receiptSummary(item, 80)).filter(Boolean).join('，'), max);
  }
  if (typeof value === 'object') {
    const parts = [];
    for (const [key, item] of Object.entries(value)) {
      if (item == null || typeof item === 'object') continue;
      parts.push(key + '=' + receiptText(item, 80));
      if (parts.join(' ').length >= max) break;
    }
    if (parts.length) return receiptText(parts.join(' '), max);
    try { return receiptText(JSON.stringify(value), max); } catch { return ''; }
  }
  return '';
}

/** 出图回执的任务号/租约/对账行；字段不存在则不输出。 */
export function jobReceiptLines(got) {
  if (!got || typeof got !== 'object') return [];
  const lines = [];
  const job = receiptText(got.job_id, 120);
  if (job) lines.push('JOB=' + job);
  const promptId = receiptText(got.prompt_id, 120);
  if (promptId) lines.push('PROMPT_ID=' + promptId);
  const wait = Number(got.lease_wait_ms);
  if (got.lease_wait_ms != null && Number.isFinite(wait) && wait > 0) lines.push('LEASE_WAIT_MS=' + Math.round(wait));
  const reconciled = receiptSummary(got.reconciled, 240);
  if (reconciled) lines.push('RECONCILED=' + reconciled);
  return lines;
}

/** hq2 试稿选优回执行；兼容 variants/chosen/scores 与少量别名。 */
export function draftReceiptLine(draft) {
  if (draft == null || draft === false) return null;
  if (typeof draft !== 'object' || Array.isArray(draft)) {
    const text = receiptSummary(draft, 120);
    return text ? 'DRAFT=' + text : null;
  }
  const variants = draft.variants ?? draft.variant_count ?? draft.count ?? draft.n;
  const chosen = draft.chosen ?? draft.chosen_seed ?? draft.chosenSeed ?? draft.seed ?? draft.chosen_index;
  const rawScores = Array.isArray(draft.scores) ? draft.scores
    : Array.isArray(draft.candidates)
      ? draft.candidates.map(c => (c && typeof c === 'object') ? (c.score ?? c.check ?? c.scores) : c)
      : null;
  const bits = [];
  if (variants != null) bits.push('variants=' + receiptText(variants, 20));
  if (chosen != null) bits.push('chosen=' + receiptText(chosen, 60));
  if (rawScores && rawScores.length) {
    bits.push('scores=' + rawScores.map(v => {
      if (v == null) return '-';
      if (Array.isArray(v)) return v.map(x => x == null ? '-' : String(x)).join(',');
      const num = Number(v);
      return Number.isFinite(num) ? String(Math.round(num * 100) / 100) : receiptText(v, 40);
    }).join('/'));
  }
  return bits.length ? 'DRAFT=' + bits.join(' ') : null;
}

/** qa.identity 存在时的一行回执：IDENTITY=<backend> <score|NA> VERDICT=<...> 摘要。 */
export function identityReceiptLine(identity) {
  if (!identity || typeof identity !== 'object') return null;
  const backend = receiptText(identity.backend || identity.identity_backend || 'unknown', 40) || 'unknown';
  const raw = identity.identity ?? identity.score;
  const score = raw != null && raw !== '' && Number.isFinite(Number(raw)) ? Number(raw).toFixed(4) : 'NA';
  const verdict = receiptText(identity.verdict || 'UNKNOWN', 24).toUpperCase();
  const parts = [];
  if (Array.isArray(identity.reasons)) {
    for (const item of identity.reasons) {
      const text = receiptText(item, 160);
      if (text) parts.push(text);
    }
  }
  if (identity.note) {
    const text = receiptText(identity.note, 200);
    if (text) parts.push(text);
  }
  const summary = receiptText([...new Set(parts)].join('；'), 260);
  return 'IDENTITY=' + backend + ' ' + score + ' VERDICT=' + verdict + (summary ? ' ' + summary : '');
}

/**
 * 身份硬门槛：与 tools/qa.py 的 apply_identity 同一套规则。
 *   没给门槛 → 不拦（UNKNOWN / DIFFERENT 也只记提示，保持旧行为）
 *   KEEP/WARN → 认记录里的 passed（布尔）；没给就按 available && 有分 && 分 >= 门槛算
 *   DIFFERENT → 有门槛一律 FAIL，分数再高也不放行
 *   其它/UNKNOWN/NO_FACE/不可用 → 有门槛一律 FAIL（无法确认就不算通过）
 */
export function identityGate(identity, minIdentity) {
  if (minIdentity == null || minIdentity === '') return { ok: true, value: null, reason: '' };
  const min = Number(minIdentity);
  if (!Number.isFinite(min) || min < 0 || min > 1) {
    return {
      ok: false,
      value: null,
      reason: '身份：min_identity 必须在 0..1 之间（收到 '
        + JSON.stringify(minIdentity) + '），硬门槛不通过'
    };
  }
  const rec = identity && typeof identity === 'object' && !Array.isArray(identity) ? identity : null;
  const raw = rec ? (rec.identity ?? rec.score) : null;
  const value = raw != null && String(raw).trim() !== '' && Number.isFinite(Number(raw)) ? Number(raw) : null;
  const scoreText = value == null ? 'N/A' : value.toFixed(4);
  const minText = min.toFixed(2);
  const backend = String((rec && rec.backend) || 'none');
  const verdict = (String((rec && rec.verdict) || 'UNKNOWN').trim().toUpperCase()) || 'UNKNOWN';
  // 旧版只返回相似度数值。显式 UNKNOWN 或 DIFFERENT 仍按总检拒绝。
  if (rec && rec.verdict == null && rec.available == null && rec.passed == null && value != null && value >= min) {
    return { ok: true, value, reason: '' };
  }
  let passed = rec ? rec.passed : undefined;
  if (typeof passed !== 'boolean') {
    passed = Boolean(rec && rec.available) && value != null && value >= min;
  }
  if (verdict === 'KEEP' || verdict === 'WARN') {
    if (!passed || value == null || value < min) {
      return { ok: false, value, reason: '身份：相似度 ' + scoreText + ' 低于 min_identity ' + minText
        + '（backend=' + backend + ', verdict=' + verdict + '），硬门槛不通过' };
    }
    return { ok: true, value, reason: '' };
  }
  if (verdict === 'DIFFERENT') {
    return { ok: false, value, reason: '身份：相似度 ' + scoreText + ' 与源图明显不同（backend=' + backend
      + '），min_identity ' + minText + ' 不通过' };
  }
  return { ok: false, value, reason: '身份：无法确认身份（verdict=' + verdict + ', similarity=' + scoreText
    + '），未达 min_identity ' + minText + '（backend=' + backend + '），算不出分不算通过' };
}

/** 配方 lint 回执行：最多显示 max 条，过长截断；无 notes 返回 null。 */
export function recipeLintLine(notes, max = 4) {
  const rawList = Array.isArray(notes) ? notes : (notes == null ? [] : [notes]);
  const list = rawList
    .map(s => (typeof s === 'string' || typeof s === 'number') ? receiptText(s, 140) : '')
    .filter(Boolean);
  if (!list.length) return null;
  const limit = Math.max(1, Number.isFinite(Number(max)) ? Math.trunc(Number(max)) : 4);
  const shown = list.slice(0, limit);
  const more = list.length > shown.length ? '；…共 ' + list.length + ' 条' : '';
  return receiptText('RECIPE_LINT=' + shown.join('；') + more, 520);
}
