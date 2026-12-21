#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  listBackups,
  rotateBackups,
  restoreBackup,
  previewRestore,
  validateBackupJson,
} from '../src/local-backup.js';

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--keep') {
      const value = argv[i + 1];
      if (value === undefined) throw new Error('--keep requires a value');
      flags.keep = value;
      i += 1;
    } else if (arg.startsWith('--')) {
      flags[arg.slice(2)] = true;
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function parseKeep(value) {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) {
    throw new Error('rotation requires an explicit --keep <non-negative integer>');
  }
  return Number(value);
}

function requirePath(value, name) {
  if (typeof value !== 'string' || value.length === 0) throw new Error('missing ' + name + ' path');
  return value;
}

export function runCli(argv) {
  const { positional, flags } = parseArgs(argv);
  const command = positional[0];
  if (command === 'list') {
    const target = requirePath(positional[1], 'target');
    return { target, backups: listBackups(target) };
  }
  if (command === 'validate') {
    const target = requirePath(positional[1], 'target');
    const backup = requirePath(positional[2], 'backup');
    const result = validateBackupJson(target, backup);
    return { ok: true, path: result.path, timestamp: result.timestamp, bytes: result.bytes };
  }
  if (command === 'rotate') {
    const target = requirePath(positional[1], 'target');
    const keep = parseKeep(flags.keep);
    return rotateBackups(target, keep, { apply: flags.apply === true });
  }
  if (command === 'restore') {
    const target = requirePath(positional[1], 'target');
    const backup = requirePath(positional[2], 'backup');
    // Preview and apply use the same validation; .json targets are validated automatically.
    const options = { validateJson: flags.json === true };
    if (flags.apply !== true) {
      return { ...previewRestore(target, backup, options), applied: false, note: 'pass --apply to restore' };
    }
    return { ...restoreBackup(target, backup, options), applied: true };
  }
  throw new Error('usage: local-backup.mjs <list|validate|rotate|restore> <target> [backup] [--keep N] [--apply] [--json]');
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) {
  try {
    const result = runCli(process.argv.slice(2));
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error('local-backup: ' + error.message);
    process.exitCode = 1;
  }
}
