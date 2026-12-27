// 情绪库的读取/写入加固：主文件损坏时从 .bak 恢复，写入前把上一份可解析的库滚成 .bak。
// 单独成模块是为了能离线单测，不用起 bridge。
import fs from 'node:fs';

export function backupPathFor(file) {
  return String(file) + '.bak';
}

// 读取主文件；主文件缺失或损坏时回退到 .bak。
// 返回 status: ok | recovered | missing | corrupt。只有 missing（主库和备份都不存在）
// 才允许调用方走首次上线/迁移；corrupt 必须进只读降级，绝不覆盖。
export function readEmotionFile(file, options = {}) {
  const f = options.fsImpl || fs;
  const readOne = (p) => {
    try {
      const raw = String(f.readFileSync(p, 'utf8')).replace(/^\uFEFF/, '');
      return { ok: true, value: JSON.parse(raw), code: null, error: null };
    } catch (error) {
      return { ok: false, value: null, code: error?.code || null, error };
    }
  };
  const main = readOne(file);
  if (main.ok) return { status: 'ok', value: main.value, error: null, code: null };
  const backup = readOne(backupPathFor(file));
  if (backup.ok) return { status: 'recovered', value: backup.value, error: main.error, code: main.code };
  if (main.code === 'ENOENT' && backup.code === 'ENOENT') {
    return { status: 'missing', value: null, error: main.error, code: 'ENOENT' };
  }
  return { status: 'corrupt', value: null, error: main.error, code: main.code };
}

// 写入前把当前可解析的主文件复制成 .bak；主文件不存在或已损坏时不动备份，
// 免得把上一份好备份盖成坏数据。write 由调用方注入（bridge 用全仓统一的 atomicWriteJson）。
export function writeWithBackup(file, payload, options = {}) {
  const f = options.fsImpl || fs;
  const write = options.write;
  if (typeof write !== 'function') throw new TypeError('writeWithBackup requires options.write');
  let backedUp = false;
  try {
    const raw = String(f.readFileSync(file, 'utf8')).replace(/^\uFEFF/, '');
    JSON.parse(raw);
    f.copyFileSync(file, backupPathFor(file));
    backedUp = true;
  } catch {
    // 没有主文件或主文件已损坏：保留原备份。
  }
  write(file, payload);
  return { backedUp };
}
