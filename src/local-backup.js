import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const BACKUP_INFIX = '.bak-';
const SAFETY_INFIX = '.pre-restore-';
const TIMESTAMP_PATTERN = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(?:\.([1-9]\d{0,8}))?$/;

export function backupLocalFile(file, now = new Date(), options = {}) {
  const pad = value => String(value).padStart(2, '0');
  const date = String(now.getFullYear()) + pad(now.getMonth() + 1) + pad(now.getDate());
  const time = pad(now.getHours()) + pad(now.getMinutes());
  const base = file + '.bak-' + date + '-' + time;

  if (options?.separate === true) {
    for (let sequence = 1; sequence <= 10000; sequence += 1) {
      const backup = base + '.' + sequence;
      try {
        fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
        return backup;
      } catch (error) {
        if (error.code === 'EEXIST') continue;
        if (error.code === 'ENOENT' && !fs.existsSync(file)) return null;
        throw error;
      }
    }
    throw new Error('could not allocate a unique backup name');
  }

  try {
    fs.copyFileSync(file, base, fs.constants.COPYFILE_EXCL);
    return base;
  } catch (error) {
    // Keep the first snapshot of each minute so multiple saves cannot overwrite it.
    if (error.code === 'EEXIST') return base;
    if (error.code === 'ENOENT' && !fs.existsSync(file)) return null;
    throw error;
  }
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

function isValidBackupTimestamp(timestamp) {
  const match = TIMESTAMP_PATTERN.exec(timestamp);
  if (!match) return false;
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  return month >= 1 && month <= 12 && day >= 1 && day <= 31 && hour <= 23 && minute <= 59;
}

function backupIdentityOf(targetBase, backupBase) {
  if (!backupBase.startsWith(targetBase + BACKUP_INFIX)) return null;
  const suffix = backupBase.slice(targetBase.length + BACKUP_INFIX.length);
  const match = TIMESTAMP_PATTERN.exec(suffix);
  if (!match || !isValidBackupTimestamp(suffix)) return null;
  return {
    timestamp: `${match[1]}${match[2]}${match[3]}-${match[4]}${match[5]}`,
    sequence: match[6] ? Number(match[6]) : 0,
  };
}

function backupTimestampOf(targetBase, backupBase) {
  return backupIdentityOf(targetBase, backupBase)?.timestamp ?? null;
}

export function listBackups(file) {
  const dir = path.dirname(file);
  const base = path.basename(file);
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const backups = [];
  const sequences = new Map();
  for (const name of names) {
    const identity = backupIdentityOf(base, name);
    if (identity === null) continue;
    const backupPath = path.join(dir, name);
    let stat;
    try {
      stat = fs.lstatSync(backupPath);
    } catch {
      continue;
    }
    // Only regular files that are not symlinks count as legal backups.
    if (stat.isSymbolicLink() || !stat.isFile()) continue;
    backups.push({
      path: backupPath,
      name,
      timestamp: identity.timestamp,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    });
    sequences.set(name, identity.sequence);
  }
  backups.sort((a, b) => {
    if (a.timestamp !== b.timestamp) return a.timestamp < b.timestamp ? 1 : -1;
    return (sequences.get(b.name) ?? 0) - (sequences.get(a.name) ?? 0);
  });
  return backups;
}

export function listBackupFiles(file) {
  return listBackups(file).map(item => item.path);
}

function assertBackupFor(file, backupPath) {
  if (typeof backupPath !== 'string' || backupPath.length === 0) {
    throw new TypeError('backup path must be a non-empty string');
  }
  const targetResolved = path.resolve(file);
  const backupResolved = path.resolve(backupPath);
  const targetBase = path.basename(targetResolved);
  const backupBase = path.basename(backupResolved);
  const timestamp = backupTimestampOf(targetBase, backupBase);
  if (path.dirname(backupResolved) !== path.dirname(targetResolved) || timestamp === null) {
    throw new Error('backup must be named after the target: ' + targetBase + BACKUP_INFIX + 'YYYYMMDD-HHMM');
  }
  let stat;
  try {
    stat = fs.lstatSync(backupResolved);
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('backup does not exist: ' + backupPath);
    throw error;
  }
  if (stat.isSymbolicLink()) throw new Error('backup must not be a symbolic link');
  if (!stat.isFile()) throw new Error('backup must be a regular file');
  return { path: backupPath, resolved: backupResolved, timestamp, stat };
}

function readBackupBytes(info) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(info.resolved, flags);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error('backup must be a regular file');
    if (info.stat.ino && stat.ino && info.stat.ino !== stat.ino) throw new Error('backup changed while being read');
    if (info.stat.dev && stat.dev && info.stat.dev !== stat.dev) throw new Error('backup changed while being read');
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function parseJsonBytes(bytes) {
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error('backup is not valid UTF-8 JSON');
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error('backup is not valid JSON: ' + error.message);
  }
}

export function validateBackupJson(file, backupPath) {
  const info = assertBackupFor(file, backupPath);
  const bytes = readBackupBytes(info);
  const value = parseJsonBytes(bytes);
  return { path: backupPath, timestamp: info.timestamp, bytes: bytes.length, value };
}

export function createSafetySnapshot(file, now = new Date()) {
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('target does not exist: ' + file);
    throw error;
  }
  if (stat.isSymbolicLink()) throw new Error('target must not be a symbolic link');
  if (!stat.isFile()) throw new Error('target must be a regular file');
  const dir = path.dirname(file);
  const base = path.basename(file);
  const stamp = String(now.getFullYear()) + pad2(now.getMonth() + 1) + pad2(now.getDate())
    + '-' + pad2(now.getHours()) + pad2(now.getMinutes()) + pad2(now.getSeconds());
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const snapshot = path.join(dir, base + SAFETY_INFIX + stamp + '-' + crypto.randomBytes(4).toString('hex'));
    try {
      fs.copyFileSync(file, snapshot, fs.constants.COPYFILE_EXCL);
      return snapshot;
    } catch (error) {
      if (error.code === 'EEXIST') continue;
      if (error.code === 'ENOENT' && !fs.existsSync(file)) throw new Error('target does not exist: ' + file);
      throw error;
    }
  }
  throw new Error('could not allocate a unique safety snapshot name');
}

function needsJsonValidation(file, options) {
  // .json targets are always validated; validateJson:true can force it for other targets.
  return path.extname(file).toLowerCase() === '.json' || options.validateJson === true;
}

function prepareRestore(file, backupPath, options = {}) {
  const info = assertBackupFor(file, backupPath);
  const bytes = readBackupBytes(info);
  const validateJson = needsJsonValidation(file, options);
  if (validateJson) parseJsonBytes(bytes);
  let targetStat = null;
  try {
    targetStat = fs.lstatSync(file);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (targetStat) {
    if (targetStat.isSymbolicLink()) throw new Error('target must not be a symbolic link');
    if (!targetStat.isFile()) throw new Error('target must be a regular file');
  }
  return { info, bytes, targetStat, validateJson };
}

export function previewRestore(file, backupPath, options = {}) {
  const { info, bytes, targetStat, validateJson } = prepareRestore(file, backupPath, options);
  return {
    target: file,
    backup: backupPath,
    timestamp: info.timestamp,
    bytes: bytes.length,
    validateJson,
    hasOriginal: Boolean(targetStat),
    willSnapshot: Boolean(targetStat),
  };
}

export function restoreBackup(file, backupPath, options = {}) {
  // The safety snapshot of an existing target is mandatory; snapshot:false cannot skip it.
  const { info, bytes, targetStat } = prepareRestore(file, backupPath, options);
  let safetySnapshot = null;
  if (targetStat) safetySnapshot = createSafetySnapshot(file);
  const dir = path.dirname(file);
  const base = path.basename(file);
  const temp = path.join(dir, '.' + base + '.restore-' + process.pid + '-' + crypto.randomBytes(6).toString('hex') + '.tmp');
  const mode = (targetStat ? targetStat.mode : info.stat.mode) & 0o777;
  let fd = null;
  try {
    fd = fs.openSync(temp, 'wx', mode || 0o600);
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(temp, file);
  } catch (error) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
    try { fs.unlinkSync(temp); } catch {}
    throw error;
  }
  try {
    const dirFd = fs.openSync(dir, 'r');
    try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
  } catch {}
  return { target: file, backup: backupPath, safetySnapshot, bytes: bytes.length };
}

function normalizeKeep(keep) {
  if (!Number.isInteger(keep) || keep < 0) {
    throw new TypeError('keep must be an explicit non-negative integer');
  }
  return keep;
}

export function previewRotation(file, keep) {
  normalizeKeep(keep);
  const backups = listBackups(file);
  return {
    target: file,
    keep,
    total: backups.length,
    retained: backups.slice(0, keep),
    removable: backups.slice(keep),
  };
}

export function rotateBackups(file, keep, options = {}) {
  const { apply = false } = options;
  const plan = previewRotation(file, keep);
  if (!apply) return { ...plan, applied: false, deleted: [] };
  const deleted = [];
  for (const item of plan.removable) {
    assertBackupFor(file, item.path);
    fs.unlinkSync(item.path);
    deleted.push(item.path);
  }
  return { ...plan, applied: true, deleted };
}
