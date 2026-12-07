import fs from 'node:fs';

export function backupLocalFile(file, now = new Date()) {
  const pad = value => String(value).padStart(2, '0');
  const date = String(now.getFullYear()) + pad(now.getMonth() + 1) + pad(now.getDate());
  const time = pad(now.getHours()) + pad(now.getMinutes());
  const backup = file + '.bak-' + date + '-' + time;
  try {
    fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
    return backup;
  } catch (error) {
    // Keep the first snapshot of each minute so multiple saves cannot overwrite it.
    if (error.code === 'EEXIST') return backup;
    if (error.code === 'ENOENT' && !fs.existsSync(file)) return null;
    throw error;
  }
}
