#!/usr/bin/env node
// 画图链路验收（自包含、只用合成数据）。
//
// 覆盖这次审计确认过的五块：
//   1) 参数转译：face / face_denoise / upscale(true|数字|false) 真的落到 argv 上；
//   2) 路由：文生图光辉、image→千问+restyle、显式 SDXL（ckpt/denoise/ControlNet）优先；
//   3) 机器资格：FAIL 不发、NEED_EYES 未复核不发、复核确认后才发、状态未知不发；
//      以及「只生成拼版不算确认」这条边界；
//   4) 双人保护：2girls 不会被「默认单人」判死；少脸只提示不判死；
//   5) 保真：拼版只比角色那一栏、全图 SSIM 不等于锁脸、无法评分不算通过、
//      fidelity=false 与 min_fidelity 冲突报错；顺带失败候选清理。
//
// 用法：
//   node scripts/test-draw-chain-audit.mjs            # 跑全部
//   node scripts/test-draw-chain-audit.mjs --verbose  # 打印每条断言细节
//
// 说明：
// - 不需要 node_modules（只 import 本仓 src/draw-gate.js 与内置模块）。
// - 需要带 numpy+PIL 的 python（跑 fish_check / qa / fidelity_check）。
//   找不到时这部分标记 BLOCKED 并以非零退出——不会把「没跑」当通过。
// - 不读任何凭据、不连 QQ、不连 ComfyUI、不生成需要人工审看的图。
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  cloudSourceFields,
  detectGenerated,
  draftReceiptLine,
  drawVerdict,
  identityGate,
  identityReceiptLine,
  imageSendDecision,
  isInOutputDir,
  jobReceiptLines,
  recipeLintLine,
  routeDraw,
  isLocalizedColorEdit,
  translateFlowArgs,
  translateHq2Args,
} from '../src/draw-gate.js';
import { drawResultFields, summarizeDraws } from '../src/draw-stats.js';
import { isCloudImagePath, isCloudImageSha, recordCloudImage } from '../src/cloud-provenance.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const VERBOSE = process.argv.includes('--verbose');

let passed = 0;
const failures = [];
const blocked = [];
const notes = [];

function check(name, fn) {
  try {
    fn();
    passed += 1;
    if (VERBOSE) console.log('  ok   ' + name);
  } catch (error) {
    failures.push({ name, error: String(error?.message ?? error) });
    console.log('  FAIL ' + name + '\n       ' + String(error?.message ?? error).split('\n').join('\n       '));
  }
}

function eq(actual, expected, what) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error((what || '值') + ' 期望 ' + e + '，实际 ' + a);
}

function ok(cond, msg) {
  if (!cond) throw new Error(msg || '断言失败');
}

function has(args, flag) { return args.includes(flag); }

function flagValue(args, flag) {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

// ---------------------------------------------------------------------------
// python：找得到带 numpy+PIL 的解释器就做真实子进程验收，找不到就 BLOCKED
// ---------------------------------------------------------------------------
function findPython() {
  const cands = [process.env.QQB_AUDIT_PYTHON, process.env.DSH_PYTHON,
    'C:/Users/TaiNiu/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/python/python.exe',
    'F:/Comfy-Desktop/ComfyUI-Installs/ComfyUI/ComfyUI/.venv/Scripts/python.exe',
    'python', 'python3'].filter(Boolean);
  for (const py of cands) {
    try {
      execFileSync(py, ['-c', 'import numpy, PIL; print("ok")'], { encoding: 'utf8', timeout: 60000, windowsHide: true });
      return py;
    } catch { /* 试下一个 */ }
  }
  return null;
}

const PY = findPython();
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'draw-audit-'));

function py(code, { env = null, expectFailure = false } = {}) {
  const file = path.join(TMP, 'step_' + Math.random().toString(36).slice(2, 8) + '.py');
  fs.writeFileSync(file, code, 'utf8');
  try {
    const out = execFileSync(PY, [file], {
      cwd: path.join(ROOT, 'tools'), encoding: 'utf8', timeout: 300000, windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', ...(env || {}) },
    });
    return { code: 0, stdout: String(out) };
  } catch (error) {
    const stdout = String(error?.stdout ?? '');
    const stderr = String(error?.stderr ?? '');
    if (!expectFailure) {
      throw new Error('python 失败（exit ' + (error?.status ?? '?') + '）：' + (stderr || stdout).slice(0, 600));
    }
    return { code: error?.status ?? -1, stdout, stderr };
  }
}

function pyJson(code, opts) {
  const r = py(code, opts);
  const text = r.stdout.trim();
  const start = text.search(/[[{]/);
  if (start < 0) throw new Error('python 没有输出 JSON：' + text.slice(0, 300));
  return { json: JSON.parse(text.slice(start)), raw: r };
}

// Python 侧通用夹具：造可评分样片 / 拼版 / 成图
const FIXTURE = `
# -*- coding: utf-8 -*-
import json, os, sys
from PIL import Image, ImageDraw, ImageFilter, ImageOps
from PIL.PngImagePlugin import PngInfo

def canvas(size=(1024, 1536)):
    g = Image.linear_gradient("L").resize(size)
    im = ImageOps.colorize(g, "#162548", "#f0d2a1")
    d = ImageDraw.Draw(im)
    for y in range(60, size[1] - 60, 140):
        for x in range(60, size[0] - 60, 140):
            d.ellipse((x, y, x + 70, y + 70), fill="#9b3145", outline="#f6ba8a", width=4)
            d.line((x + 14, y + 30, x + 56, y + 40), fill="#1b2580", width=3)
    return im

def save(im, path, positive="1girl, blue hair", extra=None):
    graph = {
        "3": {"class_type": "KSampler", "inputs": {"positive": ["6", 0], "negative": ["7", 0], "steps": 26}},
        "6": {"class_type": "CLIPTextEncode", "inputs": {"text": positive}},
        "7": {"class_type": "CLIPTextEncode", "inputs": {"text": "worst quality, low quality"}},
    }
    info = PngInfo()
    info.add_text("dsh_engine", "flow")
    info.add_text("dsh_steps", "26")
    info.add_text("dsh_hires", "none")
    info.add_text("prompt", json.dumps(graph, ensure_ascii=False))
    for k, v in (extra or {}).items():
        info.add_text(k, v)
    im.save(path, pnginfo=info)
`;

// ---------------------------------------------------------------------------
console.log('== A. 参数转译（MCP → 命令行）');
// ---------------------------------------------------------------------------
check('hq2 默认关画质 LoRA，显式开启或自动档继续透传', () => {
  eq(flagValue(translateHq2Args({}).args, '--quality'), 'off');
  eq(flagValue(translateHq2Args({ quality: 'on' }).args, '--quality'), 'on');
  eq(flagValue(translateHq2Args({ quality: 'auto' }).args, '--quality'), 'auto');
});

check('hq2 face=true 真的传 --face', () => {
  const { args } = translateHq2Args({ face: true, loraSpecs: [] });
  ok(has(args, '--face'), 'face=true 没传 --face：' + JSON.stringify(args));
  ok(!has(args, '--no-face'), '同时出现 --no-face');
});

check('hq2 face=false 明确关掉', () => {
  const { args } = translateHq2Args({ face: false });
  ok(has(args, '--no-face'), 'face=false 应传 --no-face');
  ok(!has(args, '--face'), '不该传 --face');
});

check('hq2 只给 face_denoise 也开修脸并带强度', () => {
  const { args } = translateHq2Args({ faceDenoise: 0.32 });
  ok(has(args, '--face'), '缺 --face');
  eq(flagValue(args, '--face-denoise'), '0.32', '--face-denoise');
});

check('hq2 upscale=true 真的开 --upscale', () => {
  const { args } = translateHq2Args({ upscale: true });
  ok(has(args, '--upscale'), 'upscale=true 没传 --upscale（旧 bug：只改长边不超分）');
  ok(!has(args, '--long-side'), 'true 不该额外指定长边');
});

check('hq2 upscale=数字 既超分又定长边', () => {
  const { args } = translateHq2Args({ upscale: 1536 });
  ok(has(args, '--upscale'), '数字 upscale 没传 --upscale');
  eq(flagValue(args, '--long-side'), '1536', '--long-side');
});

check('hq2 upscale=false 明确关掉', () => {
  const { args } = translateHq2Args({ upscale: false });
  ok(has(args, '--no-upscale'), 'upscale=false 应传 --no-upscale');
});

check('hq2 hires=false 明确关掉、hand 跟随 hand_denoise', () => {
  const { args } = translateHq2Args({ hires: false, handDenoise: 0.45 });
  ok(has(args, '--no-hires'), '缺 --no-hires');
  ok(has(args, '--hand'), '缺 --hand');
  eq(flagValue(args, '--hand-denoise'), '0.45', '--hand-denoise');
});

check('flow: min_fidelity 与 fidelity=false 冲突必须报错', () => {
  const r = translateFlowArgs({ fidelity: false, minFidelity: 0.9 });
  ok(r.error && /冲突/.test(r.error), '没有明确报错：' + JSON.stringify(r));
});

check('flow: 千问同样透传 hires/upscale', () => {
  const r = translateFlowArgs({ effectiveBase: 'qwen21', hires: '1.5:0.45:12', upscale: 1500 });
  ok(has(r.args, '--hires'), '千问应传 --hires');
  ok(has(r.args, '--upscale'), '千问应传 --upscale');
});

check('flow: 双参考把原角色图传给保真（--fidelity-src）', () => {
  const r = translateFlowArgs({ editMode: 'outfit', image: 'combo.png', fidelitySrc: 'her.png' });
  eq(flagValue(r.args, '--fidelity-src'), 'her.png', '--fidelity-src');
  ok(!has(r.args, '--image'), 'edit_mode 下不该再传 --image');
});

check('hq2 draft_variants：>1 才传 --draft-variants，旧转译参数不变', () => {
  const plain = translateHq2Args({ loraSpecs: ['a.safetensors:0.8'], seed: 7, face: true });
  ok(!has(plain.args, '--draft-variants'), '未传 draftVariants 不应冒出新参数');
  eq(flagValue(translateHq2Args({ draftVariants: 3 }).args, '--draft-variants'), '3', '--draft-variants');
  eq(flagValue(translateHq2Args({ draftVariants: 6 }).args, '--draft-variants'), '6', '--draft-variants 上限');
  ok(!has(translateHq2Args({ draftVariants: 1 }).args, '--draft-variants'), '1 为默认值不应传参数');
  eq(flagValue(plain.args, '--seed'), '7', '旧 seed 参数');
  ok(has(plain.args, '--face'), '旧 face 参数');
  ok(plain.args.includes('a.safetensors:0.8'), '旧 lora 参数');
});

check('flow 转译忽略 draft_variants，参数与未传时完全一致', () => {
  const base = translateFlowArgs({ base: 'illustrious', loraSpecs: [] });
  const withDraft = translateFlowArgs({ base: 'illustrious', loraSpecs: [], draftVariants: 4 });
  ok(!has(withDraft.args, '--draft-variants'), 'flow 不应出现 --draft-variants');
  eq(withDraft.args, base.args, 'flow 参数应保持不变');
});

check('回执新行：IDENTITY / JOB / PROMPT_ID / LEASE_WAIT_MS / RECONCILED / DRAFT', () => {
  const idLine = identityReceiptLine({ backend: 'classic_cv', identity: 0.8342, verdict: 'WARN', reasons: ['r1'], note: 'n1' });
  ok(/^IDENTITY=classic_cv 0\.8342 VERDICT=WARN /.test(idLine), idLine);
  eq(identityReceiptLine({ backend: 'none', identity: null, verdict: 'UNKNOWN' }), 'IDENTITY=none NA VERDICT=UNKNOWN', '算不出显示 NA');
  eq(identityReceiptLine(null), null, '没有 identity 不输出');
  const jobLines = jobReceiptLines({ job_id: 'job-1', prompt_id: 'pid-1', lease_wait_ms: 12, reconciled: { src: 'history', n: 2 } });
  ok(jobLines.includes('JOB=job-1'), JSON.stringify(jobLines));
  ok(jobLines.includes('PROMPT_ID=pid-1'), JSON.stringify(jobLines));
  ok(jobLines.includes('LEASE_WAIT_MS=12'), JSON.stringify(jobLines));
  ok(jobLines.some(l => l.startsWith('RECONCILED=') && /src=history/.test(l)), JSON.stringify(jobLines));
  eq(jobReceiptLines({}), [], '旧结果没有这些字段时不产生新行');
  eq(draftReceiptLine({ variants: 3, chosen: 271828, scores: [88.5, 91, 90] }), 'DRAFT=variants=3 chosen=271828 scores=88.5/91/90', 'draft');
  eq(draftReceiptLine(null), null, '没有 draft 不输出');
});

check('身份硬门槛：低于阈值或算不出判 FAIL；配方 lint 行最多显示 4 条', () => {
  eq(identityGate({ identity: 0.9, backend: 'insightface' }, 0.78).ok, true, '达标');
  eq(identityGate({ identity: 0.5 }, 0.78).ok, false, '低于阈值');
  eq(identityGate(null, 0.78).ok, false, '算不出');
  eq(identityGate({ identity: null }, 0.78).ok, false, '无分数');
  eq(identityGate(null, null).ok, true, '没给门槛不拦');
  const lint = recipeLintLine(['n1', 'n2', 'n3', 'n4', 'n5']);
  ok(lint.startsWith('RECIPE_LINT=') && /n4/.test(lint) && /共 5 条/.test(lint) && !/n5/.test(lint), lint);
  eq(recipeLintLine([]), null, '无告警不输出');
});

check('MCP 接线：identity/draft 进 schema，recipe_id 走 lint，runQa 透传新参数', () => {
  const mcp = fs.readFileSync(path.join(ROOT, 'src', 'mcp-comfy.js'), 'utf8');
  const gate = fs.readFileSync(path.join(ROOT, 'src', 'draw-gate.js'), 'utf8');
  ok(/identity_src:\s*z\.string\(/.test(mcp), '缺 identity_src schema');
  ok(/min_identity:\s*z\.number\(\)\.min\(0\)\.max\(1\)/.test(mcp), '缺 min_identity schema');
  ok(/draft_variants:\s*z\.number\(\)\.int\(\)\.min\(1\)\.max\(6\)/.test(mcp), '缺 draft_variants schema');
  ok(/applyDrawRecipe\(input, usedRecipe, \{ lint: true \}\)/.test(mcp), 'recipe_id 未开启 lint');
  for (const flag of ['--identity-src', '--min-identity', '--hand-probe']) {
    ok(mcp.includes(flag), 'MCP 未透传 ' + flag);
  }
  ok(gate.includes('--draft-variants'), 'translateHq2Args 未接 --draft-variants');
});

// ---------------------------------------------------------------------------
console.log('== B. 路由（底模选择）');
// ---------------------------------------------------------------------------
check('文生图默认光辉', () => {
  eq(routeDraw({}).base, 'illustrious', 'base');
});

check('传 image 不给 base → 千问 + restyle', () => {
  const r = routeDraw({ image: 'x.png' });
  eq(r.base, 'qwen21', 'base');
  eq(r.editMode, 'restyle', 'editMode');
});

check('显式 SDXL 控制项优先走光辉（ckpt / denoise / ControlNet）', () => {
  eq(routeDraw({ image: 'x.png', ckpt: 'a.safetensors' }).base, 'illustrious', 'ckpt');
  eq(routeDraw({ image: 'x.png', denoise: 0.55 }).base, 'illustrious', 'denoise');
  eq(routeDraw({ image: 'x.png', controlnet: 'canny' }).base, 'illustrious', 'controlnet');
  eq(routeDraw({ image: 'x.png', controlnetImage: 'cn.png' }).base, 'illustrious', 'controlnet_image');
});

check('显式千问 + 原图不给模式 → 补 restyle', () => {
  const r = routeDraw({ base: 'qwen21', image: 'x.png' });
  eq(r.base, 'qwen21', 'base');
  eq(r.editMode, 'restyle', 'editMode');
});

check('显式 base 永远优先', () => {
  eq(routeDraw({ base: 'illustrious', image: 'x.png', editMode: 'outfit' }).base, 'illustrious', 'base');
});

check('局部改色不走千问 restyle', () => {
  ok(isLocalizedColorEdit({ image: 'x.png', prompt: '保持原图构图和人物不变，只把裙子的颜色改成粉色，其他部分不动' }), '局部改色识别');
  const r = routeDraw({ image: 'x.png', prompt: '保持原图构图和人物不变，只把裙子的颜色改成粉色，其他部分不动' });
  eq(r.base, 'illustrious', '局部改色底模');
  eq(r.editMode, undefined, '局部改色不带 restyle');
  eq(r.denoise, 0.5, '局部改色默认 denoise');
});

check('旧会话误填千问换风格时，按原始局部改色要求纠正并传递参数', () => {
  const legacy = {image:'x.png', base:'qwen21', editMode:'restyle'};
  const r = routeDraw({...legacy, brief:'把这张图的围裙改成粉色', prompt:'pink apron'});
  eq(r.base, 'illustrious', '旧会话');
  for (const prompt of ['只改围裙颜色','change the apron to pink','只将鞋子染成紫色']) eq(routeDraw({...legacy,prompt}).base,'illustrious',prompt);
  eq(r.editMode, undefined, '清除 restyle');
  const {args} = translateFlowArgs({...r, image:legacy.image});
  eq(args[args.indexOf('--denoise')+1], '0.5', '实际降噪');
  eq(args[args.indexOf('--image')+1], legacy.image, '原图');
  eq(routeDraw({...legacy, colorRegion:[[0,0],[1,0],[1,1]], denoise:.32}).denoise,.32,'显式强度');
  for (const prompt of ['保持原图，只换成水彩画风','只保留红色头饰','只把裙子换成蓝色礼服','不要把头发改成粉色','only one red bird']) {
    eq(routeDraw({...legacy,prompt}).base,'qwen21',prompt);
  }
  for (const editMode of ['pose','outfit']) eq(routeDraw({...legacy,editMode,prompt:'只把裙子改成红色'}).editMode,editMode,'其他编辑');
});

check('普通参考图仍走千问 restyle', () => {
  const r = routeDraw({ image: 'x.png', prompt: '重绘成水彩画风' });
  eq(r.base, 'qwen21', '普通参考编辑底模');
  eq(r.editMode, 'restyle', '普通参考编辑模式');
});

// ---------------------------------------------------------------------------
console.log('== C. 机器资格与发送判定');
// ---------------------------------------------------------------------------
check('判定状态白名单：默认严格闸，显式 soft:true 才临时软闸', () => {
  const strict = { soft: false };
  eq(drawVerdict({ verdict: '', score: 95 }).verdict, 'UNKNOWN', '空状态');
  eq(drawVerdict({ verdict: 'ok', score: 95 }).sendable, false, '默认未知状态不可发');
  eq(drawVerdict({ verdict: 'ok', score: 95 }, strict).sendable, false, '严格模式未知状态不可发');
  eq(drawVerdict({ verdict: 'PASS', score: 95 }).sendable, true, 'PASS');
  eq(drawVerdict({ verdict: 'PASS', score: 70 }).verdict, 'FAIL', '分数不够');
  eq(drawVerdict({ verdict: 'PASS', score: 70 }).sendable, false, '默认低分不可发');
  eq(drawVerdict({ verdict: 'WARN', score: 88 }).sendable, true, 'WARN 可发');
  eq(drawVerdict({ verdict: 'FAIL', score: 99 }).sendable, false, '默认 FAIL 不可发');
  eq(drawVerdict({ verdict: 'FAIL', score: 99 }, strict).sendable, false, '严格模式 FAIL 不发');
  eq(drawVerdict(null).sendable, false, '默认无记录不可发');
  eq(drawVerdict(null, strict).sendable, false, '严格模式无记录不发');
});

check('NEED_EYES：默认严格模式未复核不发，复核后才发', () => {
  const before = drawVerdict({ verdict: 'NEED_EYES', score: 95 });
  eq(before.sendable, false, '默认未复核不可发');
  eq(before.needsAudit, true, 'needsAudit');
  eq(drawVerdict({ verdict: 'NEED_EYES', score: 95 }, { soft: false }).sendable, false, '严格模式未复核应不发');
  const after = drawVerdict({ verdict: 'NEED_EYES', score: 95, auditedAt: 1700000000 }, { soft: false });
  eq(after.sendable, true, '复核后应可发');
});

check('发送夹具：非生成图不受影响（网图/上传图/视频）', () => {
  eq(imageSendDecision(null, { generated: false }).allow, true, '非生成图');
  eq(imageSendDecision(null, { isVideo: true }).allow, true, '视频');
});

check('发送夹具：默认严格模式必须有记录，状态未知/失败一律拦', () => {
  eq(imageSendDecision(null, { generated: true }).code, 'qa_missing', '缺记录严格拦截');
  eq(imageSendDecision(null, { generated: true }).allow, false, '缺记录严格拦截');
  eq(imageSendDecision(null, { generated: true, soft: false }).code, 'qa_missing', '严格缺记录');
  eq(imageSendDecision({ verdict: 'FAIL', score: 96 }, { generated: true }).allow, false, '默认 FAIL 不发');
  eq(imageSendDecision({ verdict: 'FAIL', score: 96 }, { generated: true, soft: false }).allow, false, '严格 FAIL');
  eq(imageSendDecision({ verdict: '', score: 96 }, { generated: true }).allow, false, '默认未知不发');
  eq(imageSendDecision({ verdict: '', score: 96 }, { generated: true, soft: false }).allow, false, '严格未知状态');
});

check('发送夹具：复核记录必须绑定当前文件（sha256 不一致严格模式失效；软闸只提示）', () => {
  const stale = imageSendDecision(
    { verdict: 'NEED_EYES', score: 95, auditedAt: 1, sha256: 'a'.repeat(64) },
    { generated: true, fileSha: 'b'.repeat(64), soft: false });
  eq(stale.allow, false, '换图后旧记录不该放行');
  eq(stale.code, 'qa_stale', 'code');
  const staleSoft = imageSendDecision(
    { verdict: 'NEED_EYES', score: 95, auditedAt: 1, sha256: 'a'.repeat(64) },
    { generated: true, fileSha: 'b'.repeat(64), soft: true });
  eq([staleSoft.allow, staleSoft.code], [true, 'qa_stale_soft'], '显式软闸 sha 只提示');
  const bound = imageSendDecision(
    { verdict: 'NEED_EYES', score: 95, auditedAt: 1, sha256: 'a'.repeat(64) },
    { generated: true, fileSha: 'A'.repeat(64) });
  eq(bound.allow, true, '哈希一致应放行（大小写不敏感）');
});

check('生成图识别：dsh_engine / ComfyUI prompt 块 / 输出目录 三条都要认', () => {
  const pngWith = (fields) => {
    const chunks = Object.entries(fields).map(([k, v]) => {
      const data = Buffer.concat([Buffer.from(k, 'latin1'), Buffer.from([0]), Buffer.from(String(v), 'latin1')]);
      const head = Buffer.alloc(8);
      head.writeUInt32BE(data.length, 0);
      head.write('tEXt', 4, 'ascii');
      const crc = Buffer.alloc(4);
      return Buffer.concat([head, data, crc]);
    });
    return Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      ...chunks,
    ]);
  };
  eq(detectGenerated(pngWith({ dsh_engine: 'flow' })).generated, true, 'dsh_engine');
  eq(detectGenerated(pngWith({ prompt: '{}' })).generated, true, 'comfy prompt 块');
  eq(detectGenerated(Buffer.alloc(0), { filePath: path.join(ROOT, 'refs', 'out', 'a.png'), outDir: path.join(ROOT, 'refs', 'out') }).generated, true, '输出目录');
  eq(detectGenerated(pngWith({ foo: 'bar' }), { filePath: path.join(ROOT, 'refs', 'pick', 'a.png'), outDir: path.join(ROOT, 'refs', 'out') }).generated, false, '普通图');
  eq(isInOutputDir(path.join(ROOT, 'refs', 'out', 'x.png'), path.join(ROOT, 'refs', 'out')), true, 'isInOutputDir');
});

check('云端来源：dsh_cloud 文本字段与调用方标记都算生成图', () => {
  const pngWith = (fields) => {
    const chunks = Object.entries(fields).map(([k, v]) => {
      const data = Buffer.concat([Buffer.from(k, 'latin1'), Buffer.from([0]), Buffer.from(String(v), 'latin1')]);
      const head = Buffer.alloc(8);
      head.writeUInt32BE(data.length, 0);
      head.write('tEXt', 4, 'ascii');
      const crc = Buffer.alloc(4);
      return Buffer.concat([head, data, crc]);
    });
    return Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      ...chunks,
    ]);
  };
  eq(detectGenerated(pngWith({ dsh_cloud: '1' })), { generated: true, why: 'cloud_metadata' }, 'dsh_cloud');
  eq(detectGenerated(pngWith({ dsh_engine: 'flow', dsh_cloud: '1' })).why, 'cloud_metadata', '云端优先');
  eq(detectGenerated(Buffer.alloc(0), { cloudMarker: true }), { generated: true, why: 'cloud_metadata' }, 'cloudMarker');
  eq(detectGenerated(Buffer.alloc(0), { cloudPath: 'x.png' }), { generated: true, why: 'cloud_metadata' }, 'cloudPath');
  eq(detectGenerated(pngWith({ foo: 'bar' })), { generated: false, why: 'not_generated' }, '普通图不误判');
  const fields = cloudSourceFields({ engine: 'openai-compat', model: 'gpt-image-2.6', at: 1700000000000 });
  eq(fields, { dsh_cloud: '1', dsh_cloud_engine: 'openai-compat', dsh_cloud_model: 'gpt-image-2.6', dsh_cloud_at: '1700000000000' }, 'cloudSourceFields');
  eq(detectGenerated(pngWith(fields)).why, 'cloud_metadata', '写回 PNG 后可识别');
  eq(cloudSourceFields({}), { dsh_cloud: '1' }, '空字段只留标记');
});

check('云端兜底：路径规则与内容 sha 侧车把云图送进同一质量闸', () => {
  const ws = path.join(TMP, 'cloud-ws');
  const cloudFile = path.join(ws, 'dsh-image-gen', 'image-0123abcd.png');
  eq(isCloudImagePath(cloudFile, []), true, 'dsh-image-gen/image-<hex> 命名');
  eq(isCloudImagePath(path.join(ws, 'not-dsh-image-gen', 'image-0123abcd.png'), []), false, '相似目录不误认');
  const ledger = path.join(TMP, 'cloud-images.json');
  const sha = 'b'.repeat(64);
  eq(isCloudImageSha(sha, ledger), false, '缺省台账不命中');
  const written = recordCloudImage(sha, { provenance: 'cloud_path', why: 'cloud_metadata' }, ledger, { now: 1700000000000 });
  eq(written.ok, true, '侧车写入');
  eq(isCloudImageSha(sha.toUpperCase(), ledger), true, 'sha 命中（大小写不敏感）');
  eq(detectGenerated(Buffer.alloc(0), { cloudMarker: isCloudImageSha(sha, ledger) }).why, 'cloud_metadata', '侧车命中按云图过闸');
  const bridge = fs.readFileSync(path.join(ROOT, 'src', 'bridge.js'), 'utf8');
  ok(/cloudApi\?\.isCloudImagePath\?\.\(absPath\)/.test(bridge) && /cloudApi\.recordCloudImage\(/.test(bridge), 'imageQualityGate 未接云图识别/侧车');
  const route = fs.readFileSync(path.join(ROOT, 'src', 'media', 'file-send-route.js'), 'utf8');
  ok(/cloudProvenance\.isCloudImagePath\(abs\)/.test(route) && /cloudHint: cloudRequest/.test(route), '发图路由未传云端来源');
});

check('统计：新增状态进入白名单，失败原因映射补全', () => {
  for (const status of ['timeout_reconciled', 'identity', 'cloud_qa']) {
    eq(drawResultFields('mcp__comfy__comfy_draw', 'DRAW status=' + status + ' engine=hq2 base=illustrious', 1500).draw.status, status, status);
  }
  const local = summarizeDraws([
    { type: 'call', ts: '2026-12-20T00:00:00.000Z', tool: 'mcp__comfy__comfy_draw', sessionId: 's', key: 'a' },
    { type: 'result', ts: '2026-12-20T00:00:01.000Z', tool: 'mcp__comfy__comfy_draw', sessionId: 's', key: 'a', ok: false, draw: { status: 'identity' } },
    { type: 'call', ts: '2026-12-20T00:00:02.000Z', tool: 'mcp__comfy__comfy_draw', sessionId: 's', key: 'b' },
    { type: 'result', ts: '2026-12-20T00:00:03.000Z', tool: 'mcp__comfy__comfy_draw', sessionId: 's', key: 'b', ok: false, draw: { status: 'timeout_reconciled' } },
  ]).find(row => row.channel === 'local');
  eq(local.failures['身份一致性'], 1, 'identity cause');
  eq(local.failures['超时'], 1, 'timeout_reconciled cause');
  eq(local.ok, 0, 'ok count');
  eq(local.needsReview, 0, 'needsReview');
});

// ---------------------------------------------------------------------------
console.log('== D. Python 侧真实行为（合成数据 / 真实子进程）');
// ---------------------------------------------------------------------------
if (!PY) {
  blocked.push('python（numpy+PIL）不可用：技术自检 / qa 记账 / 保真 / 清理这四组没跑');
  console.log('  BLOCKED python 不可用，D 组整组没跑');
} else {
  notes.push('python: ' + PY);

  check('hq2 命令行默认无画质 LoRA，开启使用推荐的 0.9，手动权重不重复叠加', () => {
    const { json } = pyJson(`
import contextlib, io, json, os, sys
sys.path.insert(0, os.getcwd())
import draw_hq2 as hq2

name = "style/add_detail_slider_illustrious_v1.2.safetensors"
hq2.resolve_ckpt = lambda value: "fixture.safetensors"
hq2.resolve = lambda kind, value, required=False: name
hq2.resolve_lora_layers = lambda values, fallback: values
hq2.guard_lora_base = lambda *args: None
hq2.lora_tuning = lambda value: {}
hq2.lora_prompt = lambda prompt, layers, **kwargs: prompt

def simulate(flags):
    def inspect(args):
        graph, _ = hq2.build_graph(args)
        return {"layers": [[item["inputs"]["lora_name"], item["inputs"]["strength_model"]]
                           for item in graph.values() if item["class_type"] == "LoraLoader"]}
    hq2.run = inspect
    sys.argv = ["draw_hq2.py", "--prompt", "a blue ceramic teapot", "--json"] + flags
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        try:
            hq2.main()
        except SystemExit as e:
            assert e.code == 0
    return json.loads(out.getvalue())["layers"]

print(json.dumps([simulate([]), simulate(["--quality", "on"]),
                  simulate(["--quality", "on", "--loras", name + ":0.6"])]))
`);
    const name = 'style/add_detail_slider_illustrious_v1.2.safetensors';
    eq(json, [[], [[name, 0.9]], [[name, 0.6]]]);
  });

  // D1 技术自检回归（含这次修的两条：柔焦 80.0 / 暗调 74.9 必须过，真糊真黑仍拦）
  const fishTest = path.join(ROOT, 'tools', 'test_fish_check.py');
  if (!fs.existsSync(fishTest)) {
    blocked.push('缺 tools/test_fish_check.py');
  } else {
    // unittest 把 "OK / Ran N tests" 写在 stderr，stdout 是空的——不能只从 stdout 找 OK。
    // 用 spawnSync 同时拿退出码和两路输出；判定以退出码为准。
    const runFish = spawnSync(PY, [fishTest, '-v'], {
      cwd: path.join(ROOT, 'tools'), encoding: 'utf8', timeout: 300000, windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    });
    const okRun = runFish.status === 0;
    const combined = String(runFish.stdout || '') + String(runFish.stderr || '');
    const m = /Ran (\d+) tests/.exec(combined);
    const count = m ? m[1] : '?';
    check('技术自检回归：' + count + ' 条全过（含柔焦/暗调两条）', () => {
      if (!okRun) throw new Error('test_fish_check 退出码 ' + runFish.status + '：' + combined.slice(-600));
      eq(count !== '?', true, '应能读到用例条数（Ran N tests）');
      // 期望值不动：这次修的是评分逻辑，不是把预期改松。
      ok(Number(count) >= 7, '用例数少于 7 条（原来的 7 条被删了？）：' + count);
    });
  }

  // D2 qa.py：判定 + 记账 + 复核确认（含「只出拼版不算确认」）
  const qaProbe = FIXTURE + `
import json, os, subprocess, sys
sys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'tools'))})
QA = os.path.join(${JSON.stringify(ROOT)}, "tools", "qa.py")
PY = sys.executable
tmp = ${JSON.stringify(TMP)}

good = os.path.join(tmp, "good.png"); save(canvas(), good, "1girl, blue hair, detailed")
explicit = os.path.join(tmp, "explicit.png"); save(canvas(), explicit, "1girl, nude, spread legs, detailed")
bad = os.path.join(tmp, "bad.png"); save(canvas().filter(ImageFilter.GaussianBlur(6.0)), bad, "1girl, detailed")
two = os.path.join(tmp, "two.png"); save(canvas(), two, "2girls, standing, detailed")
cn_two = os.path.join(tmp, "cn_two.png"); save(canvas(), cn_two, "两个成年人并肩合照，蓝色头发，细节丰富")
unknown = os.path.join(tmp, "unknown.png"); save(canvas(), unknown, "蓝色渐变长卷发人像，细节丰富")
crop = os.path.join(tmp, "crop.png"); save(canvas(), crop, "面部特写，半身，蓝色头发")

def run(*args, env=None):
    e = dict(os.environ); e.update(env or {})
    r = subprocess.run([PY, QA, *args], capture_output=True, text=True, encoding="utf-8", env=e)
    try: j = json.loads((r.stdout or "").strip())
    except Exception: j = None
    return r.returncode, j, (r.stderr or "")

def one(path, *extra, env=None):
    rc, j, err = run("--json", *extra, path, env=env)
    return rc, (j[0] if isinstance(j, list) and j else {}), err

out = {}
rc, rec, _ = one(good, "--no-prescreen", "--record")
out["good"] = {"rc": rc, **{k: rec.get(k) for k in ("verdict", "sendable", "detector", "sha256", "score")}}
rc, rec, _ = one(explicit, "--no-prescreen", "--record")
out["explicit"] = {"rc": rc, **{k: rec.get(k) for k in ("verdict", "sendable", "explicit", "sha256")}}
# 先跑一次 qa 出拼版（只是评分，没有「送达拼版」）之后，NEED_EYES 仍然不能发
rc, rec, _ = one(explicit, "--no-prescreen")
out["explicit_after_sheet_only"] = {"verdict": rec.get("verdict"), "sendable": rec.get("sendable")}
# 复核协议：先确认（应被拒）→ 再看拼版 → 再确认（应通过）
rc, j, _ = run("--ack-audit", "--json", explicit)
first_ack = (j or [{}])[0]
out["ack_before_look"] = {"rc": rc, "acked": first_ack.get("acked"), "reason": first_ack.get("reason")}
rc, j, _ = run("--sheet-seen", "--json", explicit)
out["sheet_seen"] = {"rc": rc, "marked": (j or [{}])[0].get("marked"), "reason": (j or [{}])[0].get("reason")}
rc, j, _ = run("--ack-audit", "--json", "--audit-note", "合成验收", explicit)
out["ack_after_look"] = {"rc": rc, "acked": (j or [{}])[0].get("acked"), "reason": (j or [{}])[0].get("reason")}
rc, rec, _ = one(explicit, "--no-prescreen", "--record")
out["explicit_acked"] = {"verdict": rec.get("verdict"), "audited": rec.get("audited"), "sendable": rec.get("sendable")}
# 换图：看的是 A，确认的却是 B（内容变了）→ 必须重看，确认应被拒
import shutil
swapped = os.path.join(tmp, "swapped.png")
save(canvas().filter(ImageFilter.GaussianBlur(0.8)), swapped, "1girl, nude, spread legs, detailed")
rc, j, _ = run("--ack-audit", "--json", swapped)
sw = (j or [{}])[0]
out["ack_after_swap"] = {"rc": rc, "acked": sw.get("acked"), "reason": sw.get("reason")}
# FAIL 的图不允许被「确认」翻案
rc, rec_bad, _ = one(bad, "--no-prescreen", "--record")
rc, j, _ = run("--sheet-seen", "--json", bad)
rc, j, _ = run("--ack-audit", "--json", bad)
out["ack_on_fail"] = {"rc": rc, "acked": (j or [{}])[0].get("acked"), "reason": (j or [{}])[0].get("reason")}
rc, rec, _ = one(bad, "--no-prescreen")
out["bad_after_ack"] = {"verdict": rec.get("verdict"), "sendable": rec.get("sendable")}
rc, rec, _ = one(two, "--no-prescreen")
out["two"] = {"rc": rc, "want_faces": rec.get("want_faces"), "expect": rec.get("expect_faces")}
rc, rec, _ = one(cn_two, "--no-prescreen")
out["cn_two"] = {"rc": rc, "want_faces": rec.get("want_faces"), "expect": rec.get("expect_faces")}
rc, rec, _ = one(unknown, "--no-prescreen")
out["unknown"] = {"rc": rc, "want_faces": rec.get("want_faces"), "expect": rec.get("expect_faces")}
rc, rec, _ = one(crop, "--no-prescreen")
out["crop"] = {"crop": rec.get("crop"), "want_faces": rec.get("want_faces")}
# 直接对 judge() 注入「检测到两张脸」的结构结果：验未知人数不按 1 硬卡、裁切不误判
sys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'tools'))})
import qa as qamod
fake = {"size": [1024, 1536], "hands": [], "flags": [],
        "faces": [{"box": [100, 100, 300, 300]}, {"box": [520, 100, 720, 300]}]}
goodf = {"score": 95.0, "diagnostics": [], "issues": []}
out["judge"] = {
    "unknown": qamod.judge(goodf, fake, None, 0, False)[0],
    "want2": qamod.judge(goodf, fake, 2, 0, False)[0],
    "want1": qamod.judge(goodf, fake, 1, 0, False)[0],
    "want1_crop": qamod.judge(goodf, fake, 1, 0, True)[0],
}
rc, rec, _ = one(good, "--record", env={"COMFY_PY": os.path.join(tmp, "no-python.exe")})
out["detector_down"] = {"rc": rc, "verdict": rec.get("verdict"), "sendable": rec.get("sendable"), "detector": rec.get("detector")}
print(json.dumps(out, ensure_ascii=False))
`;
  const { json: qaOut } = pyJson(qaProbe);
  check('qa：合格图 PASS 且可发，状态写进记录', () => {
    eq(qaOut.good.verdict, 'PASS', 'verdict');
    eq(qaOut.good.sendable, true, 'sendable');
    ok(qaOut.good.sha256 && qaOut.good.sha256.length === 64, 'sha256 应为 64 位');
  });
  check('qa：露骨图不再强制待复核，技术过关可发', () => {
    eq(qaOut.explicit.verdict, 'PASS', 'verdict');
    eq(qaOut.explicit.sendable, true, 'sendable');
    eq(qaOut.explicit.explicit, true, 'explicit');
  });
  check('qa：露骨图出拼版后也按同一判定放行', () => {
    eq(qaOut.explicit_after_sheet_only.verdict, 'PASS', 'verdict');
    eq(qaOut.explicit_after_sheet_only.sendable, true, 'sendable');
  });
  check('复核协议：没看过拼版就直接确认 → 必须被拒', () => {
    eq(qaOut.ack_before_look.acked, false, 'acked');
    eq(qaOut.ack_before_look.reason, 'no_sheet', 'reason');
  });
  check('复核协议：先真的送出拼版（sheet-seen）才允许确认', () => {
    eq(qaOut.sheet_seen.marked, true, 'marked');
    eq(qaOut.ack_after_look.acked, true, 'acked');
    eq(qaOut.ack_after_look.reason, 'ok', 'reason');
    eq(qaOut.explicit_acked.audited, true, 'audited');
    eq(qaOut.explicit_acked.sendable, true, 'sendable');
    eq(qaOut.explicit_acked.verdict, 'PASS', '判定本身不变，只是允许发');
  });
  check('复核协议：看过 A 之后文件换成 B → 确认必须失效（内容绑定）', () => {
    eq(qaOut.ack_after_swap.acked, false, 'acked');
    eq(qaOut.ack_after_swap.reason, 'no_record', '换图后应视为没记录');
  });
  check('复核协议：FAIL 的图不能被「确认」翻案', () => {
    eq(qaOut.ack_on_fail.acked, false, 'acked');
    eq(qaOut.ack_on_fail.reason, 'bad_verdict', 'reason');
    eq(qaOut.bad_after_ack.verdict, 'FAIL', 'verdict');
    eq(qaOut.bad_after_ack.sendable, false, 'sendable');
  });
  check('qa：双人图按提示词推断期望脸数（不被默认单人误杀）', () => {
    eq(qaOut.two.want_faces, 2, 'want_faces');
    eq(qaOut.two.expect, 'prompt', '推断来源');
  });
  check('qa：中文双人描述也要认出 2 人（千问主推中文）', () => {
    eq(qaOut.cn_two.want_faces, 2, 'want_faces');
    eq(qaOut.cn_two.expect, 'prompt', '推断来源');
  });
  check('qa：提示词没说人数 → 不设硬上限（不回落 1）', () => {
    eq(qaOut.unknown.want_faces, null, 'want_faces');
    eq(qaOut.unknown.expect, 'unknown', '推断来源');
  });
  check('qa：明确裁切/特写构图被识别', () => {
    eq(qaOut.crop.crop, true, 'crop');
  });
  check('判定矩阵：未知人数 + 两张脸 = 待复核，不硬判 FAIL；裁切构图不误判', () => {
    eq(qaOut.judge.unknown, 'NEED_EYES', '未知人数多脸');
    eq(qaOut.judge.want2, 'PASS', '明确双人');
    eq(qaOut.judge.want1, 'FAIL', '明确单人却两张脸');
    eq(qaOut.judge.want1_crop, 'NEED_EYES', '裁切构图：不硬判，转待复核');
  });
  check('qa：结构检测不可用 → 只留提示，不降级拦截', () => {
    eq(qaOut.detector_down.detector, 'unavailable', 'detector');
    eq(qaOut.detector_down.verdict, 'PASS', 'verdict');
    eq(qaOut.detector_down.sendable, true, 'sendable');
  });

  // D3 保真：拼版只比角色那一栏 / 普通图取全 / 无法评分不通过 / 硬门槛真的拦
  const fidProbe = FIXTURE + `
import json, os, subprocess, sys
from PIL import ImageEnhance
FID = os.path.join(${JSON.stringify(ROOT)}, "tools", "fidelity_check.py")
PY = sys.executable
tmp = ${JSON.stringify(TMP)}

def person(w=600, h=900):
    im = Image.new("RGB", (w, h), (236, 228, 214)); d = ImageDraw.Draw(im)
    d.ellipse((w*0.28, h*0.06, w*0.72, h*0.30), fill=(238, 206, 180))
    d.rectangle((w*0.30, h*0.30, w*0.70, h*0.78), fill=(70, 120, 200))
    for i in range(9):
        d.line((w*0.30, h*(0.34+i*0.05), w*0.70, h*(0.36+i*0.05)), fill=(250, 250, 250), width=3)
    return im

A = person()
B = Image.new("RGB", (520, 900), (248, 248, 248)); d = ImageDraw.Draw(B)
d.polygon([(60,120),(460,120),(400,860),(120,860)], fill=(180,60,90))
GAP = 20
comp = Image.new("RGB", (A.width + GAP + B.width, 900), (255, 255, 255))
comp.paste(A, (0, 0)); comp.paste(B, (A.width + GAP, 0))
ImageDraw.Draw(comp).line([(A.width + GAP//2, 0), (A.width + GAP//2, 900)], fill=(215, 215, 215), width=2)
her = os.path.join(tmp, "her.png"); A.save(her)
meta = os.path.join(tmp, "combo_meta.png")
info = PngInfo(); info.add_text("qq_reference_left_size", "%dx%d" % A.size); comp.save(meta, pnginfo=info)
legacy = os.path.join(tmp, "combo_legacy.png"); comp.save(legacy)
plain = Image.new("RGB", (900, 900), (200, 180, 160)); d = ImageDraw.Draw(plain)
d.rectangle((0, 0, 449, 900), fill=(40, 90, 160)); d.rectangle((450, 0, 455, 900), fill=(215, 215, 215))
plainp = os.path.join(tmp, "plain_seam.png"); plain.save(plainp)
gen = ImageEnhance.Brightness(A).enhance(1.03).resize((700, 1050))
genp = os.path.join(tmp, "fid_gen.png"); gen.save(genp)
# 大幅改结构（换衣服换背景）→ SSIM 低，用来验硬门槛
other = Image.new("RGB", A.size, (30, 30, 60)); d = ImageDraw.Draw(other)
d.ellipse((A.width*0.40, A.height*0.10, A.width*0.60, A.height*0.30), fill=(255, 220, 0))
otherp = os.path.join(tmp, "fid_other.png"); other.save(otherp)

def run(*args):
    r = subprocess.run([PY, FID, *args], capture_output=True, text=True, encoding="utf-8")
    try: j = json.loads((r.stdout or "").strip())
    except Exception: j = None
    return r.returncode, j, (r.stderr or "")

def panel(*args):
    rc, j, err = run("--json", *args)
    return rc, (j or {}).get("panel"), (j or {}).get("ssim"), err

out = {}
out["meta"] = panel("--src", meta, "--gen", genp)
out["plain"] = panel("--src", plainp, "--gen", genp)
out["legacy_auto"] = panel("--src", legacy, "--gen", genp)
out["legacy_paired"] = panel("--src", legacy, "--gen", genp, "--paired-reference")
out["forced_left_plain"] = panel("--src", plainp, "--gen", genp, "--src-panel", "left")
rc, j, err = run("--src", os.path.join(tmp, "missing.png"), "--gen", genp, "--min-ssim", "0.8")
out["missing_src"] = [rc, None, None]
rc, j, err = run("--src", her, "--gen", otherp, "--min-ssim", "0.9", "--json")
out["hard_gate"] = [rc, (j or {}).get("ssim"), (j or {}).get("verdict")]
print(json.dumps(out, ensure_ascii=False))
`;
  const { json: fid } = pyJson(fidProbe);
  check('保真：带布局元数据的拼版只比角色那一栏', () => {
    eq(fid.meta[1], 'left', 'panel');
    ok(fid.meta[2] > 0.9, '角色栏 ssim 应该高，实际 ' + fid.meta[2]);
  });
  check('保真：普通照片里的竖灰线不会被当成拼版', () => {
    eq(fid.plain[1], 'whole', 'panel');
    eq(fid.legacy_auto[1], 'whole', '无元数据默认不猜');
  });
  check('保真：显式 --paired-reference 才按灰缝认旧拼版', () => {
    eq(fid.legacy_paired[1], 'left', 'panel');
    ok(fid.legacy_paired[2] > 0.9, 'ssim 应高');
  });
  check('保真：显式取左栏但源图不是拼版 → 报错退出 2（不猜、不算分）', () => {
    eq(fid.forced_left_plain[0], 2, 'exit code');
    eq(fid.forced_left_plain[1], null, '不该给出 panel');
  });
  check('保真：源图不存在 → 无法评分（退出 2），不是「通过」', () => {
    eq(fid.missing_src[0], 2, 'exit code');
  });
  check('保真：min_fidelity 硬门槛真的拦下结构大改', () => {
    eq(fid.hard_gate[0], 1, 'exit code 应为 1');
    eq(fid.hard_gate[2], 'FAIL', 'verdict');
  });

  // D4 失败候选清理：只删本次生成且自身没达标的那批
  const cleanProbe = `
import json, os, sys, tempfile
sys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'tools'))})
from comfy_flow import cleanup_candidates

tmp = ${JSON.stringify(TMP)}
d = os.path.join(tmp, "cleanup"); os.makedirs(d, exist_ok=True)
def touch(name):
    p = os.path.join(d, name)
    open(p, "wb").write(b"x")
    return p

a, b, keep = touch("cand_a.png"), touch("cand_b.png"), touch("final_pass.png")
removed = cleanup_candidates([a, b], False)
print(json.dumps({
    "removed": len(removed),
    "a_gone": not os.path.exists(a),
    "b_gone": not os.path.exists(b),
    "unrelated_kept": os.path.exists(keep),
}))
kept_a = touch("cand_c.png")
removed2 = cleanup_candidates([kept_a], True)
print(json.dumps({"keep_failed_removed": len(removed2), "kept": os.path.exists(kept_a)}))
`;
  const cleanOut = py(cleanProbe).stdout.trim().split('\n').map((l) => JSON.parse(l));
  check('清理：只删本次候选，不动无关文件', () => {
    eq(cleanOut[0].removed, 2, '删除数');
    eq(cleanOut[0].a_gone, true, 'a');
    eq(cleanOut[0].b_gone, true, 'b');
    eq(cleanOut[0].unrelated_kept, true, '无关文件被误删');
  });
  check('清理：--keep-failed 一个都不删', () => {
    eq(cleanOut[1].keep_failed_removed, 0, '删除数');
    eq(cleanOut[1].kept, true, 'keep-failed 应保留');
  });

  // D5 接线检查：flow / hq2 都真的走了这套清理（静态断言）
  check('接线：comfy_flow 与 draw_hq2 都调用 cleanup_candidates', () => {
    const flow = fs.readFileSync(path.join(ROOT, 'tools', 'comfy_flow.py'), 'utf8');
    const hq2 = fs.readFileSync(path.join(ROOT, 'tools', 'draw_hq2.py'), 'utf8');
    ok(/def cleanup_candidates/.test(flow), 'comfy_flow 没有清理函数');
    ok(/cleanup_candidates\(/.test(flow), 'comfy_flow 没调用清理');
    ok(/from comfy_flow import[\s\S]{0,400}cleanup_candidates/.test(hq2), 'draw_hq2 没导入清理函数');
    ok(/cleanup_candidates\(/.test(hq2), 'draw_hq2 没调用清理');
  });
  check('接线：MCP 出图入口接的是 qa.py 判定，而不是只看技术分', () => {
    const mcp = fs.readFileSync(path.join(ROOT, 'src', 'mcp-comfy.js'), 'utf8');
    ok(/runQa\(/.test(mcp), 'MCP 没有调用 qa.py');
    ok(/drawVerdict\(/.test(mcp), 'MCP 没有用统一判定');
    ok(/confirm=true/.test(mcp), 'comfy_audit 没提确认入口');
  });
  check('接线：桥接发图端点有质量闸', () => {
    const bridge = fs.readFileSync(path.join(ROOT, 'src', 'bridge.js'), 'utf8');
    ok(/imageQualityGate\(/.test(bridge), '桥接没有质量闸');
    ok(/draw-gate\.js/.test(bridge), '桥接没引入共享判定');
  });
}

// 清理本脚本在 state/image-qa 里产生的记录：只删 path 指向本次临时目录的那些
try {
  const ledger = path.join(ROOT, 'state', 'image-qa');
  if (fs.existsSync(ledger)) {
    for (const f of fs.readdirSync(ledger)) {
      if (!f.endsWith('.json')) continue;
      try {
        const rec = JSON.parse(fs.readFileSync(path.join(ledger, f), 'utf8'));
        const p = String(rec?.path || '');
        if (p && path.resolve(p).startsWith(path.resolve(TMP) + path.sep)) {
          fs.unlinkSync(path.join(ledger, f));
        }
      } catch { /* 别人的记录不碰 */ }
    }
  }
} catch { /* 清理失败不影响结论 */ }
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* Windows 偶发占用 */ }

// ---------------------------------------------------------------------------
const total = passed + failures.length;
console.log('\n== 结果');
if (notes.length) console.log('   ' + notes.join('\n   '));
console.log(`   通过 ${passed}/${total}`);
if (blocked.length) {
  console.log('   BLOCKED：' + blocked.join('；'));
}
if (failures.length) {
  console.log('   失败：');
  for (const f of failures) console.log('     - ' + f.name);
  process.exit(1);
}
if (blocked.length) {
  console.log('   有未执行的分组，不能算通过。');
  process.exit(2);
}
console.log('   OK：参数转译 / 路由 / 机器资格 / 双人保护 / 保真 / 技术自检 / 候选清理 全部通过。');
