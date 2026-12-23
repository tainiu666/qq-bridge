import nodeCrypto from 'node:crypto';
import nodeFs from 'node:fs';
import nodePath from 'node:path';

// 与旧版 .hashes.json 保持同一格式：{ [sha1前16位]: 文件绝对路径 }。
export function hashMediaBuffer(buf, cryptoImpl = nodeCrypto) {
  return cryptoImpl.createHash('sha1').update(buf).digest('hex').slice(0, 16);
}

function normalizeIndex(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw)) {
    if (typeof key !== 'string' || !key) continue;
    let filePath = null;
    if (typeof value === 'string') filePath = value;
    else if (value && typeof value === 'object' && typeof value.path === 'string') filePath = value.path;
    if (filePath) out[key] = filePath;
  }
  return out;
}

// 索引实例在 registerMediaSaveRoutes 外层跨请求复用。
// 每次 lookup/record/save 先 stat 索引文件，mtimeMs/ctimeMs/size/ino 变化时才重读。
// 保存：同步读取最新 + 合并单个 key + 临时文件 rename 原子替换，不做锁等待与逐文件清理。
export function createHashIndex(options = {}) {
  const fsImpl = options.fs || nodeFs;
  const pathImpl = options.path || nodePath;
  const file = options.file;
  if (typeof file !== 'string' || !file) throw new Error('hash-index: file is required');

  let entries = {};
  let signature = null;
  const pending = new Map();

  function statSignature() {
    try {
      const st = fsImpl.statSync(file);
      return [st.ino, st.size, st.mtimeMs, st.ctimeMs].join(':');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return 'missing';
    }
  }

  function refresh() {
    const next = statSignature();
    if (next === signature) return;
    signature = next;
    if (next === 'missing') { entries = {}; return; }
    try {
      entries = normalizeIndex(JSON.parse(fsImpl.readFileSync(file, 'utf8')));
    } catch (error) {
      if (!(error instanceof SyntaxError)) { signature = null; throw error; }
      entries = {};
    }
  }

  function lookup(hash) {
    try { refresh(); } catch { return null; }
    const filePath = entries[hash];
    if (typeof filePath !== 'string' || !filePath) return null;
    try {
      if (!fsImpl.existsSync(filePath)) return null;
    } catch {
      return null;
    }
    return filePath;
  }

  function record(hash, filePath) {
    if (typeof hash !== 'string' || !hash || typeof filePath !== 'string' || !filePath) return false;
    refresh();
    entries[hash] = filePath;
    pending.set(hash, filePath);
    return true;
  }

  function remove(hash) {
    refresh();
    const existed = Object.prototype.hasOwnProperty.call(entries, hash);
    delete entries[hash];
    pending.set(hash, null);
    return existed;
  }

  function save({ snapshot = true } = {}) {
    refresh();
    for (const [hash, filePath] of pending) {
      if (filePath === null) delete entries[hash];
      else entries[hash] = filePath;
    }
    const tmp = file + '.' + process.pid + '.' + Math.random().toString(36).slice(2, 8) + '.tmp';
    try {
      try { fsImpl.mkdirSync(pathImpl.dirname(file), { recursive: true }); } catch {}
      fsImpl.writeFileSync(tmp, JSON.stringify(entries));
      fsImpl.renameSync(tmp, file);
    } catch (err) {
      try { fsImpl.unlinkSync(tmp); } catch {}
      signature = null;
      throw err;
    }
    pending.clear();
    signature = statSignature();
    if (snapshot) return { ...entries };
  }

  return {
    file,
    lookup,
    record,
    remove,
    save,
    refresh,
    snapshot: () => { refresh(); return { ...entries }; },
  };
}
