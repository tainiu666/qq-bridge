import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  backupLocalFile,
  listBackups,
  listBackupFiles,
  validateBackupJson,
  restoreBackup,
  previewRestore,
  previewRotation,
  rotateBackups,
} from '../src/local-backup.js';

const jobRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpRoot = path.join(jobRoot, '.tmp');
const cliPath = path.join(jobRoot, 'scripts', 'local-backup.mjs');

function makeSandbox(t) {
  fs.mkdirSync(tmpRoot, { recursive: true });
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'test-upgrade-5b-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function at(year, month, day, hour, minute) {
  return new Date(year, month - 1, day, hour, minute, 0, 0);
}

function trySymlink(target, link) {
  try {
    fs.symlinkSync(target, link, 'file');
    return true;
  } catch (error) {
    if (error.code === 'EPERM' || error.code === 'EACCES' || error.code === 'UNKNOWN') return false;
    throw error;
  }
}

function writeBackup(dir, targetName, timestamp, content) {
  const backup = path.join(dir, targetName + '.bak-' + timestamp);
  fs.writeFileSync(backup, content);
  return backup;
}

function runCli(args) {
  return spawnSync(process.execPath, [cliPath, ...args], { encoding: 'utf8', windowsHide: true });
}

test('backupLocalFile keeps original interface and first snapshot per minute', t => {
  const dir = makeSandbox(t);
  const target = path.join(dir, 'state.json');
  assert.equal(backupLocalFile(target, at(2026, 12, 21, 10, 5)), null);
  fs.writeFileSync(target, '{"v":1}');
  const first = backupLocalFile(target, at(2026, 12, 21, 10, 5));
  assert.equal(path.basename(first), 'state.json.bak-20261221-1005');
  assert.equal(fs.readFileSync(first, 'utf8'), '{"v":1}');
  fs.writeFileSync(target, '{"v":2}');
  const sameMinute = backupLocalFile(target, at(2026, 12, 21, 10, 5));
  assert.equal(sameMinute, first);
  assert.equal(fs.readFileSync(first, 'utf8'), '{"v":1}');
  const nextMinute = backupLocalFile(target, at(2026, 12, 21, 10, 6));
  assert.equal(path.basename(nextMinute), 'state.json.bak-20261221-1006');
  assert.equal(fs.readFileSync(nextMinute, 'utf8'), '{"v":2}');
});

test('listBackups only accepts strict target-named regular files and sorts newest first', t => {
  const dir = makeSandbox(t);
  const target = path.join(dir, 'state.json');
  fs.writeFileSync(target, '{"v":0}');
  const old = writeBackup(dir, 'state.json', '20261221-1005', '{"v":1}');
  const newer = writeBackup(dir, 'state.json', '20261221-1007', '{"v":2}');
  writeBackup(dir, 'state.json', '20261221-1007', 'x');
  fs.writeFileSync(path.join(dir, 'state.json.bak-20261221-1007.bak'), 'x');
  fs.writeFileSync(path.join(dir, 'state.json.bak-2026-12-21-1007'), 'x');
  fs.writeFileSync(path.join(dir, 'state.json.bak-20261321-1007'), 'x');
  fs.writeFileSync(path.join(dir, 'state.json.bak-20261221-2507'), 'x');
  fs.writeFileSync(path.join(dir, 'other.json.bak-20261221-1007'), 'x');
  fs.writeFileSync(path.join(dir, 'state.json.pre-restore-20261221-100800-abcd'), 'x');
  fs.mkdirSync(path.join(dir, 'state.json.bak-20261221-1008'));
  const symlink = path.join(dir, 'state.json.bak-20261221-1010');
  const created = trySymlink(target, symlink);
  const backups = listBackups(target);
  assert.deepEqual(backups.map(item => item.timestamp), ['20261221-1007', '20261221-1005']);
  assert.deepEqual(backups.map(item => item.path), [newer, old]);
  assert.deepEqual(listBackupFiles(target), [newer, old]);
  assert.ok(backups.every(item => item.name === path.basename(item.path) && item.size > 0));
  if (created) assert.ok(!listBackupFiles(target).includes(symlink));
  else t.diagnostic('symlink creation not permitted on this host; symlink listing case skipped');
  assert.deepEqual(listBackups(path.join(dir, 'missing', 'state.json')), []);
});

test('模拟文件系统链接标记，检查列举、恢复、轮换均不跟随链接', t => {
  const dir = makeSandbox(t);
  const target = path.join(dir, 'demo.json');
  fs.writeFileSync(target, '{"v":1}');
  const backup = writeBackup(dir, 'demo.json', '20261221-1006', '{"v":2}');
  const realStat = fs.lstatSync;
  let link = backup;
  const mock = t.mock.method(fs, 'lstatSync', (file, ...args) => {
    if (file !== link) return realStat(file, ...args);
    return { isSymbolicLink: () => true, isFile: () => true };
  });
  try {
    assert.deepEqual(listBackupFiles(target), []);
    assert.throws(() => validateBackupJson(target, backup), /symbolic link/);
    assert.throws(() => restoreBackup(target, backup), /symbolic link/);
    assert.deepEqual(rotateBackups(target, 0, { apply: true }).deleted, []);
    link = target;
    assert.throws(() => restoreBackup(target, backup), /symbolic link/);
    assert.equal(fs.readFileSync(target, 'utf8'), '{"v":1}');
  } finally {
    mock.mock.restore();
  }
});

test('validateBackupJson checks naming, JSON syntax and symlinks', t => {
  const dir = makeSandbox(t);
  const target = path.join(dir, 'config.json');
  fs.writeFileSync(target, '{"current":true}');
  const valid = writeBackup(dir, 'config.json', '20261221-1001', '{"a":[1,2]}');
  const parsed = validateBackupJson(target, valid);
  assert.deepEqual(parsed.value, { a: [1, 2] });
  assert.equal(parsed.timestamp, '20261221-1001');
  const badJson = writeBackup(dir, 'config.json', '20261221-1002', '{bad');
  assert.throws(() => validateBackupJson(target, badJson), /not valid JSON/);
  const wrongName = writeBackup(dir, 'other.json', '20261221-1003', '{}');
  assert.throws(() => validateBackupJson(target, wrongName), /must be named after the target/);
  const looseName = path.join(dir, 'config.json.bak-20261221-1004-copy');
  fs.writeFileSync(looseName, '{}');
  assert.throws(() => validateBackupJson(target, looseName), /must be named after the target/);
  const directory = path.join(dir, 'config.json.bak-20261221-1005');
  fs.mkdirSync(directory);
  assert.throws(() => validateBackupJson(target, directory), /regular file/);
  const symlink = path.join(dir, 'config.json.bak-20261221-1006');
  if (trySymlink(valid, symlink)) {
    assert.throws(() => validateBackupJson(target, symlink), /symbolic link/);
  } else {
    t.diagnostic('symlink creation not permitted on this host; symlink JSON case skipped');
  }
});

test('restoreBackup snapshots the target, restores atomically and rejects unsafe inputs', t => {
  const dir = makeSandbox(t);
  const target = path.join(dir, 'state.json');
  fs.writeFileSync(target, '{"old":true}');
  const backup = writeBackup(dir, 'state.json', '20261221-1005', '{"new":true}');
  const result = restoreBackup(target, backup, { validateJson: true });
  assert.equal(fs.readFileSync(target, 'utf8'), '{"new":true}');
  assert.equal(fs.readFileSync(backup, 'utf8'), '{"new":true}');
  assert.ok(result.safetySnapshot);
  assert.equal(path.basename(result.safetySnapshot).startsWith('state.json.pre-restore-'), true);
  assert.equal(fs.readFileSync(result.safetySnapshot, 'utf8'), '{"old":true}');
  assert.deepEqual(listBackupFiles(target), [backup]);
  assert.deepEqual(fs.readdirSync(dir).filter(name => name.includes('.restore-')), []);
  const second = restoreBackup(target, backup);
  assert.notEqual(second.safetySnapshot, result.safetySnapshot);
  assert.ok(fs.existsSync(result.safetySnapshot));
  const badBackup = writeBackup(dir, 'state.json', '20261221-1006', '{bad');
  const before = fs.readdirSync(dir).filter(name => name.includes('.pre-restore-')).length;
  assert.throws(() => restoreBackup(target, badBackup, { validateJson: true }), /not valid JSON/);
  assert.equal(fs.readFileSync(target, 'utf8'), '{"new":true}');
  assert.equal(fs.readdirSync(dir).filter(name => name.includes('.pre-restore-')).length, before);
  const missingTarget = path.join(dir, 'missing.json');
  const missingBackup = writeBackup(dir, 'missing.json', '20261221-1007', '{"fresh":true}');
  const missingResult = restoreBackup(missingTarget, missingBackup, { validateJson: true });
  assert.equal(missingResult.safetySnapshot, null);
  assert.equal(fs.readFileSync(missingTarget, 'utf8'), '{"fresh":true}');
  assert.throws(() => restoreBackup(target, path.join(dir, 'other.json.bak-20261221-1005')), /must be named after the target/);
  const badName = path.join(dir, 'state.json.bak-20261221-1005-extra');
  fs.writeFileSync(badName, '{}');
  assert.throws(() => restoreBackup(target, badName), /must be named after the target/);
  const asDirectory = path.join(dir, 'state.json.bak-20261221-1008');
  fs.mkdirSync(asDirectory);
  assert.throws(() => restoreBackup(target, asDirectory), /regular file/);
  const targetDirectory = path.join(dir, 'dir.json');
  fs.mkdirSync(targetDirectory);
  const dirBackup = writeBackup(dir, 'dir.json', '20261221-1009', '{}');
  assert.throws(() => restoreBackup(targetDirectory, dirBackup), /target must be a regular file/);
  const realTarget = path.join(dir, 'real.json');
  fs.writeFileSync(realTarget, '{"real":true}');
  const linkTarget = path.join(dir, 'link.json');
  if (trySymlink(realTarget, linkTarget)) {
    const linkBackup = writeBackup(dir, 'link.json', '20261221-1010', '{"link":true}');
    assert.throws(() => restoreBackup(linkTarget, linkBackup), /target must not be a symbolic link/);
    const backupLink = path.join(dir, 'real.json.bak-20261221-1011');
    assert.ok(trySymlink(backup, backupLink));
    assert.throws(() => restoreBackup(realTarget, backupLink), /symbolic link/);
  } else {
    t.diagnostic('symlink creation not permitted on this host; symlink restore cases skipped');
  }
});

test('json targets validate automatically, snapshots cannot be skipped, and bad JSON writes nothing', t => {
  const dir = makeSandbox(t);
  const target = path.join(dir, 'state.json');
  fs.writeFileSync(target, '{"safe":true}');
  const snapshotCount = () => fs.readdirSync(dir).filter(name => name.includes('.pre-restore-')).length;
  const tempCount = () => fs.readdirSync(dir).filter(name => name.includes('.restore-')).length;
  const bad = writeBackup(dir, 'state.json', '20261221-1101', '{bad');
  assert.throws(() => previewRestore(target, bad), /not valid JSON/);
  assert.throws(() => restoreBackup(target, bad), /not valid JSON/);
  assert.throws(() => restoreBackup(target, bad, { validateJson: false }), /not valid JSON/);
  assert.throws(() => restoreBackup(target, bad, { snapshot: false }), /not valid JSON/);
  assert.equal(fs.readFileSync(target, 'utf8'), '{"safe":true}');
  assert.equal(snapshotCount(), 0);
  assert.equal(tempCount(), 0);
  const good = writeBackup(dir, 'state.json', '20261221-1102', '{"v":2}');
  const preview = previewRestore(target, good);
  assert.equal(preview.validateJson, true);
  assert.equal(preview.hasOriginal, true);
  assert.equal(preview.willSnapshot, true);
  assert.equal(fs.readFileSync(target, 'utf8'), '{"safe":true}');
  assert.equal(snapshotCount(), 0);
  const result = restoreBackup(target, good, { snapshot: false });
  assert.ok(result.safetySnapshot);
  assert.equal(fs.readFileSync(result.safetySnapshot, 'utf8'), '{"safe":true}');
  assert.equal(fs.readFileSync(target, 'utf8'), '{"v":2}');
  assert.equal(tempCount(), 0);
  const upper = path.join(dir, 'upper.JSON');
  fs.writeFileSync(upper, '{"ok":true}');
  const upperBad = writeBackup(dir, 'upper.JSON', '20261221-1103', '{bad');
  assert.throws(() => restoreBackup(upper, upperBad), /not valid JSON/);
  assert.equal(fs.readFileSync(upper, 'utf8'), '{"ok":true}');
  const missing = path.join(dir, 'fresh.json');
  const missingBad = writeBackup(dir, 'fresh.json', '20261221-1104', '{bad');
  assert.throws(() => restoreBackup(missing, missingBad), /not valid JSON/);
  assert.equal(fs.existsSync(missing), false);
  const plain = path.join(dir, 'notes.txt');
  fs.writeFileSync(plain, 'old text');
  const plainBackup = writeBackup(dir, 'notes.txt', '20261221-1105', 'new text');
  const plainPreview = previewRestore(plain, plainBackup);
  assert.equal(plainPreview.validateJson, false);
  assert.equal(plainPreview.willSnapshot, true);
  const plainResult = restoreBackup(plain, plainBackup, { snapshot: false });
  assert.equal(fs.readFileSync(plain, 'utf8'), 'new text');
  assert.equal(fs.readFileSync(plainResult.safetySnapshot, 'utf8'), 'old text');
  const plainBad = writeBackup(dir, 'notes.txt', '20261221-1106', '{bad');
  assert.throws(() => restoreBackup(plain, plainBad, { validateJson: true }), /not valid JSON/);
  assert.equal(fs.readFileSync(plain, 'utf8'), 'new text');
  const missingPlain = path.join(dir, 'fresh.txt');
  const missingPlainBackup = writeBackup(dir, 'fresh.txt', '20261221-1107', '{not json');
  const missingPlainResult = restoreBackup(missingPlain, missingPlainBackup);
  assert.equal(missingPlainResult.safetySnapshot, null);
  assert.equal(fs.readFileSync(missingPlain, 'utf8'), '{not json');
});

test('rotation previews by default and deletes only strict regular backups when explicitly applied', t => {
  const dir = makeSandbox(t);
  const target = path.join(dir, 'state.json');
  fs.writeFileSync(target, '{"current":true}');
  const paths = ['20261221-1001', '20261221-1002', '20261221-1003', '20261221-1004', '20261221-1005']
    .map(stamp => writeBackup(dir, 'state.json', stamp, JSON.stringify({ stamp })));
  const safety = path.join(dir, 'state.json.pre-restore-20261221-101000-abcd');
  fs.writeFileSync(safety, '{}');
  fs.writeFileSync(path.join(dir, 'unrelated.txt'), 'keep');
  fs.writeFileSync(path.join(dir, 'state.json.bak-20261221-1005.bak'), 'keep');
  fs.mkdirSync(path.join(dir, 'state.json.bak-20261221-1006'));
  const symlink = path.join(dir, 'state.json.bak-20261221-1007');
  const symlinkCreated = trySymlink(target, symlink);
  const preview = previewRotation(target, 2);
  assert.equal(preview.total, 5);
  assert.deepEqual(preview.retained.map(item => item.timestamp), ['20261221-1005', '20261221-1004']);
  assert.deepEqual(preview.removable.map(item => item.timestamp), ['20261221-1003', '20261221-1002', '20261221-1001']);
  const dryRun = rotateBackups(target, 2);
  assert.equal(dryRun.applied, false);
  assert.deepEqual(dryRun.deleted, []);
  assert.ok(paths.every(file => fs.existsSync(file)));
  const applied = rotateBackups(target, 2, { apply: true });
  assert.equal(applied.applied, true);
  assert.deepEqual(applied.deleted, [paths[2], paths[1], paths[0]]);
  assert.equal(fs.existsSync(paths[0]), false);
  assert.equal(fs.existsSync(paths[1]), false);
  assert.equal(fs.existsSync(paths[2]), false);
  assert.equal(fs.existsSync(paths[3]), true);
  assert.equal(fs.existsSync(paths[4]), true);
  assert.equal(fs.readFileSync(target, 'utf8'), '{"current":true}');
  assert.equal(fs.existsSync(safety), true);
  assert.equal(fs.existsSync(path.join(dir, 'unrelated.txt')), true);
  assert.equal(fs.existsSync(path.join(dir, 'state.json.bak-20261221-1005.bak')), true);
  assert.equal(fs.existsSync(path.join(dir, 'state.json.bak-20261221-1006')), true);
  if (symlinkCreated) assert.equal(fs.existsSync(symlink), true);
  assert.deepEqual(listBackupFiles(target), [paths[4], paths[3]]);
  const removeAll = rotateBackups(target, 0, { apply: true });
  assert.deepEqual(removeAll.deleted, [paths[4], paths[3]]);
  assert.deepEqual(listBackupFiles(target), []);
  for (const keep of [-1, 1.5, '2', undefined, NaN, null]) {
    assert.throws(() => previewRotation(target, keep), /explicit non-negative integer/);
    assert.throws(() => rotateBackups(target, keep, { apply: true }), /explicit non-negative integer/);
  }
});

test('CLI lists, validates, previews rotation and restores only when explicitly applied', t => {
  const dir = makeSandbox(t);
  const target = path.join(dir, 'state.json');
  fs.writeFileSync(target, '{"v":3}');
  const older = writeBackup(dir, 'state.json', '20261221-1004', '{"v":1}');
  const newer = writeBackup(dir, 'state.json', '20261221-1005', '{"v":2}');
  const invalid = writeBackup(dir, 'state.json', '20261221-1003', '{bad');
  let result = runCli(['list', target]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).backups.map(item => item.timestamp), ['20261221-1005', '20261221-1004', '20261221-1003']);
  result = runCli(['validate', target, newer]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).ok, true);
  result = runCli(['validate', target, invalid]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /not valid JSON/);
  result = runCli(['rotate', target]);
  assert.equal(result.status, 1);
  result = runCli(['rotate', target, '--keep', '1']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).applied, false);
  assert.ok([older, newer, invalid].every(file => fs.existsSync(file)));
  result = runCli(['rotate', target, '--keep', '1', '--apply']);
  assert.equal(result.status, 0, result.stderr);
  const rotated = JSON.parse(result.stdout);
  assert.equal(rotated.applied, true);
  assert.equal(rotated.deleted.length, 2);
  assert.equal(fs.existsSync(invalid), false);
  assert.equal(fs.existsSync(older), false);
  assert.equal(fs.existsSync(newer), true);
  result = runCli(['restore', target, newer]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).applied, false);
  assert.equal(fs.readFileSync(target, 'utf8'), '{"v":3}');
  assert.equal(fs.readdirSync(dir).filter(name => name.includes('.pre-restore-')).length, 0);
  result = runCli(['restore', target, newer, '--apply', '--json']);
  assert.equal(result.status, 0, result.stderr);
  const restored = JSON.parse(result.stdout);
  assert.equal(restored.applied, true);
  assert.equal(fs.readFileSync(target, 'utf8'), '{"v":2}');
  assert.equal(fs.readFileSync(restored.safetySnapshot, 'utf8'), '{"v":3}');
  assert.ok(fs.existsSync(newer));
  const bad = writeBackup(dir, 'state.json', '20261221-1007', '{bad');
  result = runCli(['restore', target, bad, '--apply', '--json']);
  assert.equal(result.status, 1);
  assert.equal(fs.readFileSync(target, 'utf8'), '{"v":2}');
  result = runCli(['restore', target, path.join(dir, 'state.json.bak-20261221-1005-extra'), '--apply']);
  assert.equal(result.status, 1);
  result = runCli(['restore', target, path.join(dir, 'other.bak-20261221-1005'), '--apply']);
  assert.equal(result.status, 1);
});

test('CLI auto-validates .json targets in both preview and apply without --json', t => {
  const dir = makeSandbox(t);
  const target = path.join(dir, 'state.json');
  fs.writeFileSync(target, '{"live":1}');
  const snapshotCount = () => fs.readdirSync(dir).filter(name => name.includes('.pre-restore-')).length;
  const bad = writeBackup(dir, 'state.json', '20261221-1201', '{bad');
  const good = writeBackup(dir, 'state.json', '20261221-1202', '{"live":2}');
  let result = runCli(['restore', target, bad]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /not valid JSON/);
  result = runCli(['restore', target, bad, '--apply']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /not valid JSON/);
  assert.equal(fs.readFileSync(target, 'utf8'), '{"live":1}');
  assert.equal(snapshotCount(), 0);
  assert.deepEqual(fs.readdirSync(dir).filter(name => name.includes('.restore-')), []);
  result = runCli(['restore', target, good]);
  assert.equal(result.status, 0, result.stderr);
  const preview = JSON.parse(result.stdout);
  assert.equal(preview.applied, false);
  assert.equal(preview.validateJson, true);
  assert.equal(preview.willSnapshot, true);
  assert.equal(fs.readFileSync(target, 'utf8'), '{"live":1}');
  assert.equal(snapshotCount(), 0);
  result = runCli(['restore', target, good, '--apply']);
  assert.equal(result.status, 0, result.stderr);
  const applied = JSON.parse(result.stdout);
  assert.equal(applied.applied, true);
  assert.ok(applied.safetySnapshot);
  assert.equal(fs.readFileSync(target, 'utf8'), '{"live":2}');
  assert.equal(fs.readFileSync(applied.safetySnapshot, 'utf8'), '{"live":1}');
  const plain = path.join(dir, 'notes.txt');
  fs.writeFileSync(plain, 'old');
  const plainBackup = writeBackup(dir, 'notes.txt', '20261221-1203', 'new');
  result = runCli(['restore', plain, plainBackup, '--apply']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(plain, 'utf8'), 'new');
});

