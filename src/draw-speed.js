// 速度档位规划：纯函数，只决定试稿候选数/试稿步数。
// 不改 input、不改定稿参数（steps/hires/size/upscale/check），不绕过检查。
// 返回 { variants, draftSteps, notes }：variants<=1 表示不跑试稿；draftSteps 仅试稿用。
import { routeDraw } from './draw-gate.js';

const MODE_VARIANTS = Object.freeze({ direct: 1, balanced: 2, studio: 3 });
const MAX_DRAFTS = 6;
const ALLOWED_DRAFT_STEPS = new Set([12, 20]);

const COMPLEX_RULES = [
  ['多角色', /\b(?:[2-9]|two|three|four|five|six|multiple|several)\s*(?:girls?|boys?|women|men|characters?|people|persons?|figures?)\b|\b(?:couple|duo|trio|group|twins|siblings)\b|双人|多人|两人|二人|三人|四人|情侣|群像|姐妹|兄弟/i],
  ['全身', /\bfull[- ]?body\b|\bfullbody\b|\bhead\s*to\s*toe\b|全身|从头到脚/i],
  ['手持道具', /\b(?:holding|holds?|carrying|carries|wielding|gripping)\b|\bhand[- ]?held\b|手持|手握|握着|拿着|捧着|提着|举着|端着|拎着|撑着|抱着|握伞|持剑|持刀|持枪|手拿|手捧|手举/i],
  ['复杂构图', /\b(?:complex|complicated|intricate|detailed\s+background|busy\s+background|crowded|cluttered|many\s+objects|overlapping|collage|multi[- ]?panel)\b|复杂|繁复|杂乱|凌乱|拥挤|细节丰富|多元素|交错|层次丰富/i],
];

function readMode(raw) {
  if (raw === undefined || raw === null || raw === '') return { given: false };
  const mode = String(raw).trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(MODE_VARIANTS, mode)) return { given: true, mode };
  return { given: true, invalid: true, raw };
}

function readVariants(raw) {
  if (raw === undefined || raw === null || raw === '') return { given: false };
  const n = typeof raw === 'string' && raw.trim() !== '' ? Number(raw.trim()) : raw;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) return { given: true, invalid: true, raw };
  if (n <= 1) return { given: true, value: 1 };
  return { given: true, value: Math.min(MAX_DRAFTS, n), capped: n > MAX_DRAFTS };
}

function readDraftSteps(raw) {
  if (raw === undefined || raw === null || raw === '') return { given: false };
  const n = typeof raw === 'string' && raw.trim() !== '' ? Number(raw.trim()) : raw;
  if (typeof n === 'number' && Number.isInteger(n) && ALLOWED_DRAFT_STEPS.has(n)) return { given: true, value: n };
  return { given: true, invalid: true, raw };
}

// flow（comfy_flow.py，含图生图/改图/ControlNet/分区）与千问链路不支持试稿，一律禁用。
function blockedReason(input) {
  const engine = String(input.engine ?? '').trim().toLowerCase();
  if (engine && engine !== 'hq2' && /flow|qwen|千问/.test(engine)) return 'flow/千问链路不支持试稿';
  const base = String(input.base ?? '').trim().toLowerCase();
  if (/qwen|千问/.test(base)) return '千问链路不支持试稿';
  if (input.image || input.editMode || input.editReference) return 'flow 图生图/改图链路不支持试稿';
  if (input.controlnet || input.controlnetImage || input.spatial || input.denoise != null) return 'flow 链路不支持试稿';
  const route = routeDraw(input);
  if (/qwen|千问/i.test(String(route?.base ?? ''))) return '千问链路不支持试稿';
  return '';
}

function complexityOf(input) {
  const text = String(input.prompt ?? '');
  const hits = [];
  for (const [name, re] of COMPLEX_RULES) if (re.test(text)) hits.push(name);
  if (/\b1girl\b/i.test(text) && /\b1boy\b/i.test(text)) hits.push('多角色');
  if (/full[-_ ]?body/i.test(String(input.framing ?? ''))) hits.push('全身');
  return [...new Set(hits)];
}

function adaptiveSteps(mode, hits, notes) {
  if (mode.given && !mode.invalid && hits.length) {
    notes.push('显式 speed_mode 且多候选涉及' + hits.join('/') + '，试稿用 20 步。');
    return 20;
  }
  notes.push(hits.length
    ? '标准试稿 12 步（未同时满足「显式 speed_mode + 多候选 + 复杂内容」，不自动加到 20）。'
    : '标准试稿 12 步。');
  return 12;
}

export function speedPlan(input = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const notes = [];
  const explicit = readVariants(src.draft_variants ?? src.draftVariants);
  const mode = readMode(src.speed_mode ?? src.speedMode);
  const steps = readDraftSteps(src.draft_steps ?? src.draftSteps);
  const blocked = blockedReason(src);
  let variants = 1;

  if (blocked) {
    notes.push(blocked + '，已禁用试稿，按定稿参数直接出图。');
    if (explicit.given && explicit.value > 1) notes.push('显式 draft_variants 在 flow/千问下不生效。');
    if (mode.given && !mode.invalid) notes.push('speed_mode=' + mode.mode + ' 在 flow/千问下不生效。');
  } else {
    if (explicit.given && !explicit.invalid) {
      variants = explicit.value;
      notes.push('显式 draft_variants=' + variants + ' 优先。');
      if (explicit.capped) notes.push('draft_variants 超过上限 ' + MAX_DRAFTS + '，已按 ' + MAX_DRAFTS + ' 处理。');
      if (mode.given && !mode.invalid) notes.push('speed_mode=' + mode.mode + ' 被显式 draft_variants 覆盖。');
    } else if (explicit.given && explicit.invalid) {
      notes.push('draft_variants 非法，已忽略。');
    }
    if (!explicit.given || explicit.invalid) {
      if (mode.given && !mode.invalid) {
        variants = MODE_VARIANTS[mode.mode];
        notes.push(mode.mode === 'direct'
          ? 'speed_mode=direct：直接高清，不跑试稿。'
          : 'speed_mode=' + mode.mode + '：试稿 ' + variants + ' 张后定稿。');
      } else if (mode.given && mode.invalid) {
        notes.push('speed_mode=' + String(mode.raw) + ' 非法，已忽略，沿用旧行为。');
      } else {
        notes.push('未指定 speed_mode：沿用旧行为（默认不启用试稿）。');
      }
    }
    if (mode.given && mode.invalid && explicit.given && !explicit.invalid) {
      notes.push('speed_mode=' + String(mode.raw) + ' 非法，已忽略。');
    }
  }

  let draftSteps = null;
  if (variants > 1) {
    if (steps.given && !steps.invalid) {
      draftSteps = steps.value;
      notes.push('显式 draft_steps=' + draftSteps + ' 生效。');
    } else {
      if (steps.given && steps.invalid) notes.push('draft_steps=' + String(steps.raw) + ' 非法（仅允许 12 或 20），已忽略。');
      draftSteps = adaptiveSteps(mode, complexityOf(src), notes);
    }
    notes.push('试稿 ' + draftSteps + ' 步只用于低步数试稿；定稿参数与检查保持不变。');
  } else {
    if (steps.given) notes.push('未启用试稿，draft_steps 不生效。');
    notes.push('不跑试稿；直接按定稿参数出图，检查保持开启。');
  }
  return { variants, draftSteps, notes };
}

export default speedPlan;
