import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const APP_DIRS = [
  'C:/Program Files/Citro Labs/ego lite/Application',
  'C:/Program Files (x86)/Citro Labs/ego lite/Application',
];

function isFile(file) {
  try { return Boolean(file && fs.statSync(file, { throwIfNoEntry: false })?.isFile()); }
  catch { return false; }
}

export function findEgoExe(env = process.env, legacyDirs = APP_DIRS) {
  const explicit = String(env.EGO_BROWSER_EXE ?? '').trim();
  if (isFile(explicit)) return explicit;

  const active = path.join(env.USERPROFILE || os.homedir(), '.local', 'share', 'ego', 'active_version_dir', 'ego-browser.exe');
  if (isFile(active)) return active;

  for (const dir of String(env.PATH ?? env.Path ?? '').split(path.delimiter)) {
    const normalized = dir.trim().replace(/^"|"$/g, '');
    if (!path.isAbsolute(normalized)) continue;
    const file = path.join(normalized, 'ego-browser.exe');
    if (isFile(file)) return file;
  }

  for (const dir of legacyDirs) {
    try {
      const versions = fs.readdirSync(dir).filter((entry) => /^\d/.test(entry));
      versions.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      for (const version of versions) {
        const file = path.join(dir, version, 'ego-browser.exe');
        if (isFile(file)) return file;
      }
    } catch { /* 继续查找其他安装目录 */ }
  }
  return '';
}
