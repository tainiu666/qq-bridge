import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
fs.mkdirSync('.tmp', { recursive: true });
import path from 'node:path';
import { backupLocalFile, listBackups, restoreBackup } from '../src/local-backup.js';

function sandbox(t) {
  const dir = fs.mkdtempSync(path.join(path.resolve('.tmp'), 'local-backup-separate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('同分钟独立备份可列举恢复，普通备份保持首份快照', t => {
  const dir = sandbox(t);
  const target = path.join(dir, 'config.json');
  const now = new Date(2026, 11, 22, 15, 16, 0, 0);

  fs.writeFileSync(target, '{"v":1}');
  const normal = backupLocalFile(target, now);
  assert.equal(path.basename(normal), 'config.json.bak-20261222-1516');

  fs.writeFileSync(target, '{"v":2}');
  const first = backupLocalFile(target, now, { separate: true });
  fs.writeFileSync(target, '{"v":3}');
  const second = backupLocalFile(target, now, { separate: true });

  assert.equal(path.basename(first), 'config.json.bak-20261222-1516.1');
  assert.equal(path.basename(second), 'config.json.bak-20261222-1516.2');
  assert.equal(backupLocalFile(target, now), normal);
  assert.equal(fs.readFileSync(normal, 'utf8'), '{"v":1}');
  assert.deepEqual(listBackups(target).map(item => item.name), [
    'config.json.bak-20261222-1516.2',
    'config.json.bak-20261222-1516.1',
    'config.json.bak-20261222-1516',
  ]);

  restoreBackup(target, first);
  assert.equal(fs.readFileSync(target, 'utf8'), '{"v":2}');
});

test('备份工作区清空后独立备份当前版本并可由列表恢复', t => {
  const dir = sandbox(t);
  const target = path.join(dir, 'config.json');
  const now = new Date(2026, 11, 22, 15, 16, 0, 0);

  fs.writeFileSync(target, '{"v":1}');
  backupLocalFile(target, now);
  for (const item of listBackups(target)) fs.rmSync(item.path);

  fs.writeFileSync(target, '{"v":4}');
  const fresh = backupLocalFile(target, now, { separate: true });

  assert.equal(path.basename(fresh), 'config.json.bak-20261222-1516.1');
  assert.deepEqual(listBackups(target).map(item => item.name), [
    'config.json.bak-20261222-1516.1',
  ]);

  restoreBackup(target, fresh);
  assert.equal(fs.readFileSync(target, 'utf8'), '{"v":4}');
});
