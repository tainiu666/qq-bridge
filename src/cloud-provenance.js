// 云端兜底图（DSH dsh-image-gen）来源识别与内容寻址侧车台账。
//
// 调研结论（只读查看 dsh-image-gen / dsh-attachment-local 源码，2026-12-20）：
//   - 云端生图/改图工具最终把成片保存在会话工作区的 <workspaceRoot>/dsh-image-gen/
//     image-<attachmentId 前8位 hex>.<png|jpg|jpeg|webp|gif|svg>，工具结果里的 savedTo 就是它；
//     文件名规则与 dsh-image-gen 的 workspaceImageName/GENERATED_IMAGE_NAME_REGEX 一致。
//   - DSH 附件对象库在 <DSH_HOME>/attachments/v1/objects/<sha2>/<sha256>（无扩展名），
//     dsh-image-gen 的原始图 vault 在 <DSH_HOME>/image-gen/vault/<sha2>/<sha256>.<ext>。
//   - 云端落盘图默认没有 dsh_cloud PNG 文本字段；路径前缀/文件名规则或内容 sha256 侧车
//     是识别它们的可靠依据。带 dsh_cloud 字段的图仍由 draw-gate.detectGenerated 识别。
//
// 本模块只做路径/JSON 计算，不联网、不启动进程、不碰真实服务；写盘只写调用方给的
// 侧车台账路径（默认仓库 state/cloud-images.json，env QQB_CLOUD_PROVENANCE_FILE 覆盖）。
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const WORKSPACE_IMAGE_FOLDER = 'dsh-image-gen';
// dsh-image-gen 的默认工作区保存目录 + 文件名规则（image-<8位以上hex>.<图片扩展名>）。
// 用路径段边界匹配，避免 not-dsh-image-gen/ 之类的相似目录被误认。
const WORKSPACE_IMAGE_RE = /(?:^|\/)dsh-image-gen\/image-[0-9a-f]{8,}\.(?:png|jpe?g|webp|gif|svg)$/i;
const SHA256_RE = /^[0-9a-f]{64}$/i;

// 侧车台账 schema（JSON，版本 1，原子替换，失败安全）：
// { version: 1, updatedAt, count, images: { "<sha256>": {
//   sha256, firstSeenAt, lastSeenAt, provenance, why?, path?, verdict?, score?, bytes?, engine?, model?, at? } } }
// 条数/单条长度/JSON 字节数都有上限，超限按 lastSeenAt 淘汰最旧条目。
export const CLOUD_PROVENANCE_LIMITS = Object.freeze({
  maxBytes: 1024 * 1024,
  maxEntries: 2000,
  maxPathChars: 512,
  maxInfoChars: 160,
});

function normalizePath(value) {
  if (value === undefined || value === null) return '';
  const raw = String(value).trim();
  if (!raw) return '';
  let out = path.resolve(raw).replace(/\\/g, '/');
  if (out.length > 1) out = out.replace(/\/+$/, '');
  return process.platform === 'win32' ? out.toLowerCase() : out;
}

function cleanText(value, max) {
  if (value === undefined || value === null) return '';
  return String(value).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max);
}

function normalizeSha(value) {
  const text = String(value ?? '').trim().toLowerCase();
  return SHA256_RE.test(text) ? text : '';
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function dedupePaths(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const normalized = normalizePath(item);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(path.resolve(String(item).trim()));
  }
  return out;
}

/**
 * 解析云端图目录列表。
 * env.QQB_CLOUD_IMAGE_DIRS 非空时以它为准（path.delimiter 分隔，覆盖默认候选）；
 * 否则使用 <DSH_HOME>/image-gen、<DSH_HOME>/attachments、已存在的
 * <DSH_HOME>/profiles/<name>/image-gen，以及 DSH workspace.json 里各工作区的 dsh-image-gen 目录。
 * @param {Record<string,string|undefined>} [env]
 * @param {{homedir?:string}} [opts]
 * @returns {string[]}
 */
export function resolveCloudImageDirs(env = process.env, opts = {}) {
  const configured = String(env?.QQB_CLOUD_IMAGE_DIRS ?? '').trim();
  if (configured) {
    return dedupePaths(configured.split(path.delimiter).map((part) => {
      let text = part.trim();
      if (text.length >= 2 && ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))) {
        text = text.slice(1, -1).trim();
      }
      return text;
    }).filter(Boolean));
  }
  const home = typeof opts.homedir === 'string' && opts.homedir.trim() ? opts.homedir.trim() : os.homedir();
  const dshHome = String(env?.DSH_HOME ?? '').trim() || path.join(home, '.dsh');
  const found = [
    path.join(dshHome, 'image-gen'),
    path.join(dshHome, 'attachments'),
  ];
  try {
    const profilesRoot = path.join(dshHome, 'profiles');
    for (const entry of fs.readdirSync(profilesRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(profilesRoot, entry.name, 'image-gen');
      try { if (fs.statSync(dir).isDirectory()) found.push(dir); } catch { /* 没有就跳过 */ }
    }
  } catch { /* 没装 profile 也不影响默认目录 */ }
  try {
    const wsFile = path.join(dshHome, 'storages', 'workspace.json');
    const st = fs.statSync(wsFile);
    if (st.isFile() && st.size <= 4 * 1024 * 1024) {
      const parsed = JSON.parse(fs.readFileSync(wsFile, 'utf8'));
      const workspaces = parsed?.tables?.workspaces;
      if (workspaces && typeof workspaces === 'object') {
        for (const ws of Object.values(workspaces)) {
          const root = typeof ws?.path === 'string' ? ws.path.trim() : '';
          if (root) found.push(path.join(root, WORKSPACE_IMAGE_FOLDER));
        }
      }
    }
  } catch { /* workspace.json 读不到时靠文件名规则兜底 */ }
  return dedupePaths(found);
}

/** dsh-image-gen 保存到工作区的默认文件名规则（dsh-image-gen/image-<hex>.<ext>）。 */
export function isDshWorkspaceImagePath(filePath) {
  if (!filePath || typeof filePath !== 'string') return false;
  const normalized = path.resolve(filePath.trim()).replace(/\\/g, '/');
  return WORKSPACE_IMAGE_RE.test(normalized);
}

/**
 * 文件/目录是否属于云端图目录（Windows 大小写不敏感，按路径段边界，防 ../ 与相似前缀）。
 * 默认目录来自 resolveCloudImageDirs()；显式传 dirs 时以该列表做前缀判断。
 * 无论是否传 dirs，dsh-image-gen 默认工作区文件名规则都算云端图。
 * @param {string} filePath
 * @param {string[]} [dirs]
 * @returns {boolean}
 */
export function isCloudImagePath(filePath, dirs) {
  if (!filePath || typeof filePath !== 'string') return false;
  const file = normalizePath(filePath);
  if (!file) return false;
  if (isDshWorkspaceImagePath(filePath)) return true;
  const list = dirs === undefined ? resolveCloudImageDirs() : (Array.isArray(dirs) ? dirs : [dirs]);
  for (const raw of list) {
    const dir = normalizePath(raw);
    if (!dir) continue;
    const prefix = dir.endsWith('/') ? dir : dir + '/';
    if (file === dir || file.startsWith(prefix)) return true;
  }
  return false;
}

/**
 * 纯函数：把云端识别依据归并成日志/侧车用的 provenance。
 * 优先级：cloud_path > cloud_sidecar > cloud_request（调用方 cloud:true）> cloud_metadata（PNG dsh_cloud）> local。
 */
export function classifyCloudProvenance({ cloudPath, cloudSidecar, cloudRequest, why } = {}) {
  const whyText = String(why ?? '');
  if (cloudPath) return { cloud: true, provenance: 'cloud_path', why: whyText || 'cloud_path' };
  if (cloudSidecar) return { cloud: true, provenance: 'cloud_sidecar', why: whyText || 'cloud_sidecar' };
  if (cloudRequest) return { cloud: true, provenance: 'cloud_request', why: whyText || 'cloud_request' };
  if (whyText === 'cloud_metadata') return { cloud: true, provenance: 'cloud_metadata', why: whyText };
  return { cloud: false, provenance: 'local', why: whyText || 'local' };
}

/**
 * 侧车台账路径：env.QQB_CLOUD_PROVENANCE_FILE 优先；否则用 fallback；再否则仓库 state/cloud-images.json。
 */
export function resolveCloudProvenanceFile(fallback, env = process.env) {
  const custom = String(env?.QQB_CLOUD_PROVENANCE_FILE ?? '').trim();
  if (custom) return path.resolve(custom);
  if (fallback && String(fallback).trim()) return path.resolve(String(fallback).trim());
  return path.join(REPO_ROOT, 'state', 'cloud-images.json');
}

function loadLedger(file) {
  let st;
  try { st = fs.statSync(file); } catch (error) { return { status: error?.code === 'ENOENT' ? 'missing' : 'error', ledger: null }; }
  if (!st.isFile()) return { status: 'error', ledger: null };
  if (st.size > CLOUD_PROVENANCE_LIMITS.maxBytes) return { status: 'too_large', ledger: null };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { status: 'corrupt', ledger: null };
    if (!parsed.images || typeof parsed.images !== 'object' || Array.isArray(parsed.images)) return { status: 'corrupt', ledger: null };
    const images = {};
    for (const [key, value] of Object.entries(parsed.images)) {
      const sha = normalizeSha(key);
      if (!sha || !value || typeof value !== 'object' || Array.isArray(value)) continue;
      images[sha] = { ...value, sha256: sha };
    }
    return { status: 'ok', ledger: { version: 1, updatedAt: finiteNumber(parsed.updatedAt) ?? 0, images } };
  } catch { return { status: 'corrupt', ledger: null }; }
}

function ledgerText(ledger) {
  return JSON.stringify(ledger, null, 2) + '\n';
}

function writeLedgerAtomic(file, text) {
  let dir;
  try { dir = path.dirname(file); fs.mkdirSync(dir, { recursive: true }); }
  catch { return { ok: false, error: 'mkdir_failed' }; }
  const tmp = path.join(dir, '.' + path.basename(file) + '.' + process.pid + '.' + crypto.randomBytes(6).toString('hex') + '.tmp');
  try {
    fs.writeFileSync(tmp, text, { flag: 'wx' });
    fs.renameSync(tmp, file);
    return { ok: true, bytes: Buffer.byteLength(text) };
  } catch {
    try { fs.unlinkSync(tmp); } catch { /* 临时文件可能没建起来 */ }
    return { ok: false, error: 'write_failed' };
  }
}

/** 按 sha256 查侧车台账；文件缺失/损坏/超限/非法 sha 一律返回 false，不抛错。 */
export function isCloudImageSha(sha256, file, env = process.env) {
  const sha = normalizeSha(sha256);
  if (!sha) return false;
  try {
    const target = resolveCloudProvenanceFile(file, env);
    const loaded = loadLedger(target);
    return loaded.status === 'ok' && Object.hasOwn(loaded.ledger.images, sha);
  } catch { return false; }
}

/**
 * 写入/更新一条云端图台账记录。失败安全（不抛错），原子替换，条数与字节双重上限。
 * @param {string} sha256 图片内容 sha256（64 hex）
 * @param {{provenance?:string,why?:string,path?:string,verdict?:string,score?:number,bytes?:number,engine?:string,model?:string,at?:string}} [info]
 * @param {string} [file] 台账路径；省略时用 env.QQB_CLOUD_PROVENANCE_FILE / 默认路径
 * @param {{now?:number,maxEntries?:number,maxBytes?:number,env?:Record<string,string|undefined>}} [opts]
 * @returns {{ok:boolean,error?:string,file?:string,sha256?:string,added?:boolean,entries?:number,bytes?:number}}
 */
export function recordCloudImage(sha256, info = {}, file, opts = {}) {
  const sha = normalizeSha(sha256);
  if (!sha) return { ok: false, error: 'invalid_sha256' };
  const target = resolveCloudProvenanceFile(file, opts.env || process.env);
  const maxEntries = Number.isInteger(opts.maxEntries) && opts.maxEntries > 0 ? opts.maxEntries : CLOUD_PROVENANCE_LIMITS.maxEntries;
  const maxBytes = Number.isInteger(opts.maxBytes) && opts.maxBytes > 0 ? opts.maxBytes : CLOUD_PROVENANCE_LIMITS.maxBytes;
  const now = finiteNumber(opts.now) ?? Date.now();
  const loaded = loadLedger(target);
  if (loaded.status === 'too_large') return { ok: false, error: 'ledger_too_large' };
  const images = loaded.status === 'ok' ? { ...loaded.ledger.images } : {};
  const prev = images[sha] && typeof images[sha] === 'object' ? images[sha] : null;
  const entry = {
    sha256: sha,
    firstSeenAt: finiteNumber(prev?.firstSeenAt) ?? now,
    lastSeenAt: now,
    provenance: cleanText(info?.provenance, 48) || 'cloud',
  };
  const why = cleanText(info?.why, 64);
  if (why) entry.why = why;
  const filePath = cleanText(info?.path, CLOUD_PROVENANCE_LIMITS.maxPathChars);
  if (filePath) entry.path = filePath;
  const verdict = cleanText(info?.verdict, 32);
  if (verdict) entry.verdict = verdict;
  const score = finiteNumber(info?.score);
  if (score !== undefined) entry.score = score;
  const bytes = finiteNumber(info?.bytes);
  if (bytes !== undefined && bytes >= 0) entry.bytes = Math.trunc(bytes);
  const engine = cleanText(info?.engine, 64);
  if (engine) entry.engine = engine;
  const model = cleanText(info?.model, 120);
  if (model) entry.model = model;
  const at = cleanText(info?.at, 48);
  if (at) entry.at = at;
  images[sha] = entry;
  const sorted = Object.entries(images).sort((a, b) => (finiteNumber(a[1]?.lastSeenAt) ?? 0) - (finiteNumber(b[1]?.lastSeenAt) ?? 0));
  while (sorted.length > maxEntries) {
    const dropAt = sorted.findIndex(([key]) => key !== sha);
    if (dropAt < 0) break;
    const [[key]] = sorted.splice(dropAt, 1);
    delete images[key];
  }
  let ledger = { version: 1, updatedAt: now, count: Object.keys(images).length, images };
  let text = ledgerText(ledger);
  while (Buffer.byteLength(text) > maxBytes) {
    const oldest = sorted.find(([key]) => key !== sha && Object.hasOwn(images, key));
    if (!oldest) break;
    delete images[oldest[0]];
    const idx = sorted.indexOf(oldest);
    if (idx >= 0) sorted.splice(idx, 1);
    ledger = { version: 1, updatedAt: now, count: Object.keys(images).length, images };
    text = ledgerText(ledger);
  }
  if (Buffer.byteLength(text) > maxBytes) return { ok: false, error: 'ledger_too_large' };
  const written = writeLedgerAtomic(target, text);
  if (!written.ok) return { ok: false, error: written.error };
  return { ok: true, file: target, sha256: sha, added: !prev, entries: Object.keys(images).length, bytes: written.bytes };
}
