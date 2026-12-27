#!/usr/bin/env node
// 云端兜底图（DSH dsh-image-gen）质量闸闭环回归：纯函数 + 临时目录 + 合成数据。
// 不读真实 config.json/state，不联网，不启动/重启任何服务，不发真图。
// 跑法：node scripts/test-cloud-gate.mjs [--verbose]
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CLOUD_PROVENANCE_LIMITS,
  classifyCloudProvenance,
  isCloudImagePath,
  isCloudImageSha,
  isDshWorkspaceImagePath,
  recordCloudImage,
  resolveCloudImageDirs,
  resolveCloudProvenanceFile,
} from '../src/cloud-provenance.js';
import { cloudSourceFields, detectGenerated, imageSendDecision } from '../src/draw-gate.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const VERBOSE = process.argv.includes('--verbose');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-cloud-gate-'));
const ENV_KEYS = ['QQB_CLOUD_IMAGE_DIRS', 'QQB_CLOUD_PROVENANCE_FILE', 'DSH_HOME'];
const SAVED_ENV = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

let passed = 0;
const failures = [];

function restoreEnv() {
  for (const key of ENV_KEYS) {
    if (SAVED_ENV[key] === undefined) delete process.env[key];
    else process.env[key] = SAVED_ENV[key];
  }
}

function clearCloudEnv() {
  for (const key of ['QQB_CLOUD_IMAGE_DIRS', 'QQB_CLOUD_PROVENANCE_FILE']) delete process.env[key];
}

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

function sha256(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex');
}

function pngWith(fields) {
  const chunks = Object.entries(fields).map(([k, v]) => {
    const data = Buffer.concat([Buffer.from(k, 'latin1'), Buffer.from([0]), Buffer.from(String(v), 'latin1')]);
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write('tEXt', 4, 'ascii');
    return Buffer.concat([head, data, Buffer.alloc(4)]);
  });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    ...chunks,
  ]);
}

try {
  check('resolveCloudImageDirs：QQB_CLOUD_IMAGE_DIRS 用 path.delimiter 分隔、去重、处理引号', () => {
    const a = path.join(TMP, 'cloud a');
    const b = path.join(TMP, 'cloud-b');
    const env = { QQB_CLOUD_IMAGE_DIRS: '"' + a + '"' + path.delimiter + b + path.delimiter + a + path.delimiter };
    const dirs = resolveCloudImageDirs(env, { homedir: path.join(TMP, 'unused-home') });
    eq(dirs.map((d) => d.toLowerCase()), [path.resolve(a), path.resolve(b)].map((d) => d.toLowerCase()), '显式目录');
  });

  check('resolveCloudImageDirs：默认候选基于 DSH_HOME / homedir，读 workspace.json 推导工作区子目录', () => {
    const home = path.join(TMP, 'fake-home');
    const dsh = path.join(TMP, 'fake-dsh');
    const ws = path.join(TMP, 'fake-ws');
    for (const dir of [
      path.join(dsh, 'image-gen'),
      path.join(dsh, 'attachments'),
      path.join(dsh, 'profiles', 'desktop', 'image-gen'),
      path.join(dsh, 'storages'),
      path.join(ws, 'dsh-image-gen'),
      path.join(home, '.dsh', 'image-gen'),
    ]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dsh, 'storages', 'workspace.json'), JSON.stringify({
      tables: { workspaces: { w1: { path: ws } } },
    }));
    const fromDsh = resolveCloudImageDirs({ DSH_HOME: dsh }, { homedir: home });
    const low = fromDsh.map((d) => d.toLowerCase());
    for (const expected of [
      path.join(dsh, 'image-gen'),
      path.join(dsh, 'attachments'),
      path.join(dsh, 'profiles', 'desktop', 'image-gen'),
      path.join(ws, 'dsh-image-gen'),
    ]) ok(low.includes(path.resolve(expected).toLowerCase()), '缺少默认目录 ' + expected + '，实际 ' + JSON.stringify(fromDsh));
    const fromHome = resolveCloudImageDirs({}, { homedir: home });
    ok(fromHome.map((d) => d.toLowerCase()).includes(path.resolve(home, '.dsh', 'image-gen').toLowerCase()), 'homedir 兜底未生效');
  });

  check('isCloudImagePath：Windows 大小写不敏感、目录/文件、边界前缀与路径穿越', () => {
    const dirA = path.join(TMP, 'pics');
    const dirB = path.join(TMP, 'other-cloud');
    fs.mkdirSync(path.join(dirA, 'sub'), { recursive: true });
    process.env.QQB_CLOUD_IMAGE_DIRS = [dirA, dirB].join(path.delimiter);
    const file = path.join(dirA, 'sub', 'a.png');
    eq(isCloudImagePath(file), true, '目录内文件');
    eq(isCloudImagePath(dirA), true, '目录自身');
    eq(isCloudImagePath(path.join(dirA, 'sub', '..', 'b.jpg')), true, '规范化后仍在目录内');
    if (process.platform === 'win32') eq(isCloudImagePath(file.toUpperCase()), true, 'Windows 大写路径');
    eq(isCloudImagePath(path.join(dirA + '2', 'a.png')), false, '相似前缀目录');
    eq(isCloudImagePath(path.join(dirA, '..', 'elsewhere', 'a.png')), false, '路径穿越');
    eq(isCloudImagePath(path.join(TMP, 'random', 'a.png')), false, '无关路径');
    eq(isCloudImagePath(''), false, '空串');
    eq(isCloudImagePath(null), false, 'null');
  });

  check('isCloudImagePath：dsh-image-gen 工作区默认落盘规则（image-<hex>.<ext>）兜底', () => {
    const ws = path.join(TMP, 'workspace');
    const cloudFile = path.join(ws, 'dsh-image-gen', 'image-0123abcd.png');
    eq(isDshWorkspaceImagePath(cloudFile), true, '默认工作区文件名');
    eq(isCloudImagePath(cloudFile, []), true, '即使显式目录为空也按文件名规则识别');
    eq(isCloudImagePath(path.join(ws, 'dsh-image-gen', 'image-0123ABCD.PNG'), []), true, '扩展名/hex 大小写');
    eq(isCloudImagePath(path.join(ws, 'dsh-image-gen', 'image-0123abcd.webp'), []), true, 'webp');
    eq(isCloudImagePath(path.join(ws, 'not-dsh-image-gen', 'image-0123abcd.png'), []), false, '相似目录名');
    eq(isCloudImagePath(path.join(ws, 'dsh-image-gen', 'other.png'), []), false, '目录内非插件命名文件');
    eq(isCloudImagePath(path.join(ws, 'dsh-image-gen', 'image-xyz.png'), []), false, '非法 hex 名');
    eq(isCloudImagePath(path.join(ws, 'dsh-image-gen', 'image-1234.png'), []), false, '不足 8 位 hex');
  });

  check('classifyCloudProvenance：来源优先级', () => {
    eq(classifyCloudProvenance({ cloudPath: true, cloudSidecar: true, why: 'cloud_metadata' }), { cloud: true, provenance: 'cloud_path', why: 'cloud_metadata' }, '路径优先');
    eq(classifyCloudProvenance({ cloudSidecar: true, why: 'cloud_metadata' }), { cloud: true, provenance: 'cloud_sidecar', why: 'cloud_metadata' }, '侧车');
    eq(classifyCloudProvenance({ cloudRequest: true, why: 'cloud_metadata' }), { cloud: true, provenance: 'cloud_request', why: 'cloud_metadata' }, '请求标记');
    eq(classifyCloudProvenance({ why: 'cloud_metadata' }), { cloud: true, provenance: 'cloud_metadata', why: 'cloud_metadata' }, 'PNG dsh_cloud');
    eq(classifyCloudProvenance({ why: 'not_generated' }), { cloud: false, provenance: 'local', why: 'not_generated' }, '本地/非生成');
  });

  check('侧车台账：读写、按 sha 去重更新、env 覆盖、坏文件/超大文件失败安全、条数上限', () => {
    clearCloudEnv();
    const ledger = path.join(TMP, 'state-test', 'cloud-images.json');
    const sha = sha256('fixture-cloud-1');
    eq(isCloudImageSha(sha, ledger), false, '文件不存在不命中');
    const now = 1700000000000;
    const r1 = recordCloudImage(sha, {
      provenance: 'cloud_path', why: 'cloud_metadata', path: path.join(TMP, 'workspace', 'dsh-image-gen', 'image-0123abcd.png'),
      verdict: 'PASS', score: 91, bytes: 1234, engine: 'openai-compat', model: 'gpt-image-2.6', at: '2026-12-20T00:00:00Z',
    }, ledger, { now });
    eq(r1.ok, true, '写入成功');
    eq(r1.added, true, '首次新增');
    eq(r1.entries, 1, '条数');
    const saved = JSON.parse(fs.readFileSync(ledger, 'utf8'));
    eq(saved.version, 1, 'schema version');
    eq(Object.keys(saved.images), [sha], '按 sha 键');
    eq(saved.images[sha].firstSeenAt, now, 'firstSeenAt');
    eq(saved.images[sha].lastSeenAt, now, 'lastSeenAt');
    eq(saved.images[sha].provenance, 'cloud_path', 'provenance');
    eq(saved.images[sha].why, 'cloud_metadata', 'why');
    eq(saved.images[sha].verdict, 'PASS', 'verdict');
    eq(saved.images[sha].score, 91, 'score');
    eq(saved.images[sha].bytes, 1234, 'bytes');
    eq(isCloudImageSha(sha, ledger), true, '按 sha 命中');
    eq(isCloudImageSha(sha.toUpperCase(), ledger), true, '大写 sha 也命中');
    eq(isCloudImageSha(sha256('other'), ledger), false, '别的 sha 不命中');
    eq(isCloudImageSha('not-a-sha', ledger), false, '非法 sha 不命中');
    eq(fs.readdirSync(path.dirname(ledger)).filter((n) => n.endsWith('.tmp')), [], '原子写临时文件已清理');

    const r2 = recordCloudImage(sha, { provenance: 'cloud_sidecar', verdict: 'WARN' }, ledger, { now: now + 1000 });
    eq(r2.ok, true, '更新成功');
    eq(r2.added, false, '同 sha 更新不算新增');
    eq(r2.entries, 1, '不重复占条数');
    const saved2 = JSON.parse(fs.readFileSync(ledger, 'utf8')).images[sha];
    eq(saved2.firstSeenAt, now, '保留 firstSeenAt');
    eq(saved2.lastSeenAt, now + 1000, '刷新 lastSeenAt');
    eq(saved2.provenance, 'cloud_sidecar', '刷新 provenance');
    eq(saved2.verdict, 'WARN', '刷新 verdict');

    const envLedger = path.join(TMP, 'env-ledger', 'cloud.json');
    process.env.QQB_CLOUD_PROVENANCE_FILE = envLedger;
    const r3 = recordCloudImage(sha, { provenance: 'cloud_sidecar' });
    eq(r3.ok, true, 'env 路径写入');
    eq(r3.file, path.resolve(envLedger), '写入 env 覆盖路径');
    eq(isCloudImageSha(sha), true, 'env 路径读取');
    eq(resolveCloudProvenanceFile(ledger), path.resolve(envLedger), 'env 覆盖显式默认');
    delete process.env.QQB_CLOUD_PROVENANCE_FILE;
    eq(resolveCloudProvenanceFile(ledger), path.resolve(ledger), '无 env 用调用方路径');
    eq(resolveCloudProvenanceFile().toLowerCase().endsWith(path.join('state', 'cloud-images.json').toLowerCase()), true, '无参数默认仓库 state/cloud-images.json');

    const corrupt = path.join(TMP, 'corrupt.json');
    fs.writeFileSync(corrupt, '{not json');
    eq(isCloudImageSha(sha, corrupt), false, '坏 JSON 不抛错且不命中');
    const r4 = recordCloudImage(sha, { provenance: 'cloud_sidecar' }, corrupt, { now });
    eq(r4.ok, true, '坏文件可自愈重写');
    eq(isCloudImageSha(sha, corrupt), true, '重写后可读');

    const huge = path.join(TMP, 'huge.json');
    fs.writeFileSync(huge, 'x'.repeat(CLOUD_PROVENANCE_LIMITS.maxBytes + 16));
    eq(isCloudImageSha(sha, huge), false, '超大台账不读入');
    const r5 = recordCloudImage(sha, {}, huge);
    eq(r5.ok, false, '超大台账拒绝覆盖');
    eq(r5.error, 'ledger_too_large', '错误原因');

    const cap = path.join(TMP, 'cap.json');
    const shas = Array.from({ length: 5 }, (_, i) => sha256('cap-' + i));
    for (let i = 0; i < shas.length; i++) {
      const rr = recordCloudImage(shas[i], { provenance: 'cloud_path' }, cap, { now: 1000 + i, maxEntries: 3 });
      eq(rr.ok, true, 'cap 写入 ' + i);
    }
    const capImages = JSON.parse(fs.readFileSync(cap, 'utf8')).images;
    eq(Object.keys(capImages).length, 3, '条数上限生效');
    ok(!capImages[shas[0]] && !capImages[shas[1]], '淘汰最旧两条');
    ok(capImages[shas[2]] && capImages[shas[3]] && capImages[shas[4]], '保留最新三条');
    eq(recordCloudImage('bad-sha', {}, cap).error, 'invalid_sha256', '非法 sha 拒绝');
  });

  check('生成图识别 + QA 判定：dsh_cloud / 云路径 / 侧车都过闸，本地与非生成图语义不变', () => {
    const fields = cloudSourceFields({ engine: 'openai-compat', model: 'gpt-image-2.6' });
    eq(fields, { dsh_cloud: '1', dsh_cloud_engine: 'openai-compat', dsh_cloud_model: 'gpt-image-2.6' }, 'cloudSourceFields');
    eq(detectGenerated(pngWith(fields)), { generated: true, why: 'cloud_metadata' }, '带 dsh_cloud 的 PNG');
    const cloudPath = path.join(TMP, 'ws', 'dsh-image-gen', 'image-abcdef12.png');
    const cloudMarker = isCloudImagePath(cloudPath);
    eq(cloudMarker, true, '工作区云图路径命中');
    eq(detectGenerated(Buffer.from('not-png'), {
      filePath: cloudPath, outDir: path.join(TMP, 'ws', 'refs', 'out'), cloudPath: cloudMarker,
    }), { generated: true, why: 'cloud_metadata' }, '云路径触发 detectGenerated');
    eq(detectGenerated(Buffer.from('not-png'), {
      filePath: path.join(TMP, 'ws', 'refs', 'pick', 'x.png'), outDir: path.join(TMP, 'ws', 'refs', 'out'),
    }), { generated: false, why: 'not_generated' }, '普通图不误判');
    const sha = sha256('cloud-png-content');
    const sidecar = path.join(TMP, 'state-judge', 'cloud-images.json');
    eq(recordCloudImage(sha, { provenance: 'cloud_path', why: 'cloud_metadata' }, sidecar, { now: 1700000000000 }).ok, true, '记账');
    eq(isCloudImageSha(sha, sidecar), true, '侧车命中');
    eq(detectGenerated(Buffer.from('not-png'), { cloudMarker: isCloudImageSha(sha, sidecar) }), { generated: true, why: 'cloud_metadata' }, '侧车 sha 触发 detectGenerated');
    const missing = imageSendDecision(null, { generated: true, fileSha: sha });
    eq([missing.allow, missing.code, missing.verdict], [false, 'qa_missing', 'UNKNOWN'], '无记录严格拦截');
    const pass = imageSendDecision({ sha256: sha, verdict: 'PASS', score: 92 }, { generated: true, fileSha: sha });
    eq([pass.allow, pass.code, pass.verdict], [true, 'qa_pass', 'PASS'], 'PASS 放行');
    const warn = imageSendDecision({ sha256: sha, verdict: 'WARN', score: 90, warns: ['提示'] }, { generated: true, fileSha: sha });
    eq([warn.allow, warn.code, warn.verdict], [true, 'qa_warn', 'WARN'], 'WARN 放行');
    const fail = imageSendDecision({ sha256: sha, verdict: 'FAIL', score: 40 }, { generated: true, fileSha: sha });
    eq([fail.allow, fail.code, fail.verdict], [false, 'qa_fail', 'FAIL'], 'FAIL 严格拦截');
    const eyes = imageSendDecision({ sha256: sha, verdict: 'NEED_EYES', score: 92 }, { generated: true, fileSha: sha });
    eq([eyes.allow, eyes.code, eyes.verdict], [false, 'qa_needs_eyes', 'NEED_EYES'], 'NEED_EYES 未复核严格拦截');
    const audited = imageSendDecision({ sha256: sha, verdict: 'NEED_EYES', score: 92, auditedAt: '2026-12-20T00:00:00Z' }, { generated: true, fileSha: sha });
    eq([audited.allow, audited.code, audited.verdict], [true, 'qa_audited', 'NEED_EYES'], '复核确认放行');
    const unknown = imageSendDecision({ sha256: sha, verdict: '???', score: 92 }, { generated: true, fileSha: sha });
    eq([unknown.allow, unknown.code, unknown.verdict], [false, 'qa_unknown', 'UNKNOWN'], '未知状态严格拦截');
    const ordinary = imageSendDecision(null, { generated: false });
    eq([ordinary.allow, ordinary.code], [true, 'not_generated'], '非生成图原样放行');
  });

  check('静态接线：imageQualityGate 识别云路径/侧车并写侧车，路由注入、家目录放行云图、可选 cloud:true', () => {
    const bridge = fs.readFileSync(path.join(ROOT, 'src', 'bridge.js'), 'utf8');
    ok(/async function imageQualityGate\(absPath, buffer, opts = \{\}\)/.test(bridge), '签名带 opts.cloudProvenance');
    ok(/cloudApi\?\.isCloudImagePath\?\.\(absPath\)/.test(bridge), 'gate 调 isCloudImagePath');
    ok(/cloudApi\?\.isCloudImageSha\?\.\(sha, opts\.provenanceFile\)/.test(bridge), 'gate 调 isCloudImageSha');
    ok(/detectGenerated\(buffer, \{[\s\S]{0,180}cloudPath, cloudMarker: cloudSidecar \|\| cloudRequest/.test(bridge), 'detectGenerated 传入云端判定');
    ok(/imageSendDecision\(entry, \{ generated: true, fileSha: sha, cloud: cls\.cloud \}\)/.test(bridge), 'QA 判定带云端来源');
    ok(/cloudApi\.recordCloudImage\(sha, \{[\s\S]{0,260}provenance: cls\.provenance/.test(bridge), '放行后写侧车（含 provenance）');
    ok(/return \{ \.\.\.decision, why: det\.why, provenance: cls\.provenance, cloud: cls\.cloud \}/.test(bridge), '返回 provenance/why/cloud');
    const route = fs.readFileSync(path.join(ROOT, 'src', 'media', 'file-send-route.js'), 'utf8');
    ok(/import \* as cloudProvenance from '\.\.\/cloud-provenance\.js'/.test(route), '路由 import cloud-provenance');
    ok(/body\.cloud === true/.test(route), '支持可选 cloud:true');
    ok(/cloudProvenance\.isCloudImagePath\(abs\)/.test(route), '家目录校验认识云图路径');
    ok(/!inState && !inTmp && !inCloud/.test(route), '仅对云图路径破例');
    ok(/cloudProvenance\.resolveCloudProvenanceFile\(path\.join\(STATE_DIR, 'cloud-images\.json'\)\)/.test(route), '侧车默认 state/cloud-images.json');
    ok(/imageQualityGate\(abs, buffer, \{[\s\S]{0,160}cloudProvenance, cloudHint: cloudRequest, provenanceFile/.test(route), '路由把云端识别注入 gate');
    ok(/if \(gate\.cloud\) \{[\s\S]{0,220}gate\.provenance/.test(route), '路由日志记录云端来源');
  });
} finally {
  restoreEnv();
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* Windows 偶发占用 */ }
}

const total = passed + failures.length;
console.log('\n云端质量闸回归：通过 ' + passed + '/' + total);
if (failures.length) {
  console.log('失败：');
  for (const f of failures) console.log('  - ' + f.name);
  process.exit(1);
}
console.log('OK：云图路径识别 / 侧车读写与上限 / detectGenerated + QA 判定语义 / 静态接线 全部通过。');
