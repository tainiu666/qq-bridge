import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { upgrade } from './snowluma-local-v2.mjs';

const [, , file, mode = '--check'] = process.argv;
assert.ok(file && path.basename(file) === 'index.mjs');
assert.ok(['--check', '--apply', '--restore'].includes(mode));
const target = fs.realpathSync(file);
const root = path.dirname(target);
const backup = target + '.bak-local-v2';
const source = fs.readFileSync(target, 'utf8');
const installed = source.includes('group receipt shape v2');
const base = installed ? fs.readFileSync(backup, 'utf8') : source;
assert.equal(JSON.parse(fs.readFileSync(path.join(root,'package.json'))).version,'2.4.2');
assert.ok(base.includes('group receipt diagnostics v1') && base.includes('video negotiation v1'));
const patched = upgrade(base);
if (installed) assert.ok(source === patched, 'Other changes detected, refusing overwrite');
if (mode === '--restore') assert.ok(installed);
const next = mode === '--restore' ? base : patched;
execFileSync(process.execPath, ['--input-type=module','--check'], { input: next });
if (mode !== '--check' && source !== next) {
  if (!fs.existsSync(backup)) fs.copyFileSync(target, backup, fs.constants.COPYFILE_EXCL);
  assert.ok(fs.readFileSync(backup,'utf8') === base);
  const tmp = target + '.local-' + process.pid;
  fs.writeFileSync(tmp, next, {flag:'wx'});
  try {
    assert.ok(fs.readFileSync(target,'utf8') === source);
    fs.renameSync(tmp,target);
  } finally { if(fs.existsSync(tmp)) fs.unlinkSync(tmp); }
}
console.log('Local v2',mode,installed ? 'previous=v2' : 'previous=v1');
