import crypto from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const KEY_RE = /^[a-f0-9]{64}$/;
const SHA_RE = /^[a-f0-9]{64}$/;
const BLOB_RE = /^\d+\.bin$/;
const MANIFEST = 'manifest.json';
const VERSION = 1;
const DEFAULT_MAX_BYTES = 2 * 1024 ** 3;
const DEFAULT_MAX_ENTRIES = 256;

function stable(value, seen = new Set()) {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return JSON.stringify(value);
    case 'number':
      if (!Number.isFinite(value)) return JSON.stringify({ $number: String(value) });
      return Object.is(value, -0) ? '-0' : JSON.stringify(value);
    case 'bigint':
      return JSON.stringify({ $bigint: value.toString() });
    case 'undefined':
    case 'function':
    case 'symbol':
      return 'null';
  }
  if (seen.has(value)) throw new Error('缓存参数不能循环引用');
  seen.add(value);
  try {
    if (Array.isArray(value)) return '[' + value.map((item) => stable(item, seen)).join(',') + ']';
    if (value instanceof Date) return JSON.stringify({ $date: value.toISOString() });
    if (Buffer.isBuffer(value)) return JSON.stringify({ $base64: value.toString('base64') });
    const keys = Object.keys(value)
      .filter((key) => {
        const item = value[key];
        return item !== undefined && typeof item !== 'function' && typeof item !== 'symbol';
      })
      .sort();
    return '{' + keys.map((key) => JSON.stringify(key) + ':' + stable(value[key], seen)).join(',') + '}';
  } finally {
    seen.delete(value);
  }
}

async function digestFile(file) {
  const hash = crypto.createHash('sha256');
  let size = 0;
  for await (const chunk of createReadStream(file)) {
    hash.update(chunk);
    size += chunk.length;
  }
  return { sha256: hash.digest('hex'), size };
}

async function copyWithDigest(src, dest) {
  const hash = crypto.createHash('sha256');
  let size = 0;
  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      hash.update(chunk);
      size += chunk.length;
      callback(null, chunk);
    }
  });
  await pipeline(createReadStream(src), meter, createWriteStream(dest, { flags: 'wx' }));
  return { sha256: hash.digest('hex'), size };
}

function normalizeManifest(raw, key) {
  if (!raw || raw.version !== VERSION || raw.key !== key || !Array.isArray(raw.entries) || !raw.entries.length) {
    throw new Error('缓存清单无效');
  }
  const names = new Set();
  const blobs = new Set();
  const entries = [];
  let totalBytes = 0;
  for (const item of raw.entries) {
    if (!item || typeof item !== 'object') throw new Error('缓存条目无效');
    const { name, file, size, sha256 } = item;
    if (typeof name !== 'string' || !name || name.length > 1024 || names.has(name)) throw new Error('缓存逻辑名无效');
    if (typeof file !== 'string' || !BLOB_RE.test(file) || blobs.has(file)) throw new Error('缓存文件项无效');
    if (!Number.isSafeInteger(size) || size < 0) throw new Error('缓存大小无效');
    if (typeof sha256 !== 'string' || !SHA_RE.test(sha256)) throw new Error('缓存哈希无效');
    names.add(name);
    blobs.add(file);
    totalBytes += size;
    entries.push({ name, file, size, sha256 });
  }
  return { version: VERSION, key, entries, totalBytes };
}

async function readManifest(dir, key) {
  const raw = JSON.parse(await fs.readFile(path.join(dir, MANIFEST), 'utf8'));
  return normalizeManifest(raw, key);
}

async function loadVerified(dir, key) {
  const manifest = await readManifest(dir, key);
  for (const entry of manifest.entries) {
    const blob = path.join(dir, entry.file);
    const stat = await fs.stat(blob);
    if (!stat.isFile() || stat.size !== entry.size) throw new Error('缓存文件大小不符');
    const got = await digestFile(blob);
    if (got.size !== entry.size || got.sha256 !== entry.sha256) throw new Error('缓存文件校验失败');
  }
  return manifest;
}

function normalizeMapping(mapping, label) {
  if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) {
    throw new TypeError(label + '必须是逻辑名到路径的对象');
  }
  const pairs = Object.entries(mapping).map(([name, file]) => {
    if (!name || typeof file !== 'string' || !file) throw new TypeError(label + '存在空的逻辑名或路径');
    return [name, file];
  });
  if (!pairs.length) throw new TypeError(label + '不能为空');
  return pairs.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

function limit(value, fallback, min) {
  const n = Number(value);
  return Number.isFinite(n) && n >= min ? Math.floor(n) : fallback;
}

/**
 * 创建本地分阶段文件缓存。入口文件内容全部参与 key，缓存条目先写临时目录再原子改名；
 * restore 会校验清单、大小和 SHA-256；save 后按 LRU 淘汰超限条目。
 * @param {string} root 缓存根目录。
 * @param {{ maxBytes?: number, maxEntries?: number, capacityBytes?: number }} [options]
 */
export function createSongCache(root, options = {}) {
  if (typeof root !== 'string' || !root.trim()) throw new TypeError('缓存根目录无效');
  const rootDir = path.resolve(root);
  const maxBytes = limit(options.maxBytes ?? options.capacityBytes ?? process.env.SONG_CACHE_MAX_BYTES, DEFAULT_MAX_BYTES, 0);
  const maxEntries = limit(options.maxEntries ?? process.env.SONG_CACHE_MAX_ENTRIES, DEFAULT_MAX_ENTRIES, 1);
  let lastStamp = 0;

  const stamp = () => new Date((lastStamp = Math.max(Date.now(), lastStamp + 1)));
  async function touch(manifestPath) {
    const when = stamp();
    try { await fs.utimes(manifestPath, when, when); } catch {}
  }

  async function evict(keepKey) {
    let names;
    try { names = await fs.readdir(rootDir, { withFileTypes: true }); } catch { return; }
    const entries = [];
    for (const item of names) {
      if (!item.isDirectory() || !KEY_RE.test(item.name)) continue;
      const dir = path.join(rootDir, item.name);
      try {
        const manifest = await readManifest(dir, item.name);
        const mtime = (await fs.stat(path.join(dir, MANIFEST))).mtimeMs;
        entries.push({ key: item.name, totalBytes: manifest.totalBytes, mtime });
      } catch {
        if (item.name !== keepKey) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    }
    entries.sort((a, b) => a.mtime - b.mtime || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    let total = entries.reduce((sum, item) => sum + item.totalBytes, 0);
    while (entries.length > maxEntries || total > maxBytes) {
      const index = entries.findIndex((item) => item.key !== keepKey);
      if (index < 0) break;
      const [victim] = entries.splice(index, 1);
      await fs.rm(path.join(rootDir, victim.key), { recursive: true, force: true }).catch(() => {});
      total -= victim.totalBytes;
    }
  }

  async function key(stage, params, files = []) {
    if (!Array.isArray(files)) throw new TypeError('files 必须是路径数组');
    const digests = [];
    for (const file of files) {
      if (typeof file !== 'string' || !file) throw new TypeError('素材路径无效');
      try {
        const stat = await fs.stat(file);
        if (!stat.isFile()) throw new Error('不是普通文件');
        digests.push(await digestFile(file));
      } catch (error) {
        throw new Error('读取素材失败：' + file + '（' + error.message + '）', { cause: error });
      }
    }
    const payload = stable({ version: VERSION, stage: stage ?? null, params: params ?? null, files: digests });
    return crypto.createHash('sha256').update(payload).digest('hex');
  }

  async function save(cacheKey, outputs) {
    if (typeof cacheKey !== 'string' || !KEY_RE.test(cacheKey)) throw new TypeError('缓存 key 无效');
    const pairs = normalizeMapping(outputs, 'save 输出');
    await fs.mkdir(rootDir, { recursive: true });
    const finalDir = path.join(rootDir, cacheKey);
    let tmpDir = await fs.mkdtemp(path.join(rootDir, '.tmp-'));
    try {
      const entries = [];
      for (let i = 0; i < pairs.length; i++) {
        const [name, src] = pairs[i];
        let stat;
        try { stat = await fs.stat(src); } catch (error) { throw new Error('缓存源不存在：' + src, { cause: error }); }
        if (!stat.isFile()) throw new Error('缓存源不是文件：' + src);
        const file = i + '.bin';
        const { sha256, size } = await copyWithDigest(src, path.join(tmpDir, file));
        entries.push({ name, file, size, sha256 });
      }
      const manifest = {
        version: VERSION,
        key: cacheKey,
        createdAt: new Date().toISOString(),
        totalBytes: entries.reduce((sum, item) => sum + item.size, 0),
        entries
      };
      await fs.writeFile(path.join(tmpDir, MANIFEST), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
      try {
        await fs.rename(tmpDir, finalDir);
        tmpDir = '';
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES', 'EBUSY'].includes(error?.code)) throw error;
        let existing = null;
        try { existing = await loadVerified(finalDir, cacheKey); } catch {}
        const same = existing && existing.entries.length === entries.length
          && existing.entries.every((entry, i) => entry.name === entries[i].name && entry.size === entries[i].size && entry.sha256 === entries[i].sha256);
        if (same) {
          await fs.rm(tmpDir, { recursive: true, force: true });
          tmpDir = '';
        } else {
          await fs.rm(finalDir, { recursive: true, force: true });
          await fs.rename(tmpDir, finalDir);
          tmpDir = '';
        }
      }
      await touch(path.join(finalDir, MANIFEST));
      await evict(cacheKey);
      return true;
    } finally {
      if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async function restore(cacheKey, targets) {
    if (typeof cacheKey !== 'string' || !KEY_RE.test(cacheKey)) return false;
    let pairs;
    try { pairs = normalizeMapping(targets, 'restore 目标'); } catch { return false; }
    const dir = path.join(rootDir, cacheKey);
    let manifest;
    try {
      manifest = await loadVerified(dir, cacheKey);
    } catch {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
      return false;
    }
    const byName = new Map(manifest.entries.map((entry) => [entry.name, entry]));
    if (!pairs.every(([name]) => byName.has(name))) return false;
    const pending = [];
    try {
      for (const [name, target] of pairs) {
        const entry = byName.get(name);
        const parent = path.dirname(target);
        await fs.mkdir(parent, { recursive: true });
        const temp = path.join(parent, '.' + path.basename(target) + '.cache-' + process.pid + '-' + crypto.randomBytes(6).toString('hex'));
        pending.push({ temp, target });
        await fs.copyFile(path.join(dir, entry.file), temp);
      }
      for (const item of pending) {
        await fs.rename(item.temp, item.target);
        item.temp = '';
      }
    } catch {
      for (const item of pending) {
        if (item.temp) await fs.rm(item.temp, { force: true }).catch(() => {});
      }
      return false;
    }
    await touch(path.join(dir, MANIFEST));
    return true;
  }

  return { key, restore, save };
}

export default createSongCache;
