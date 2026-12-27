import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { inspectGroupVideoUpload, negotiateGroupVideo } from '../../snowluma-video-negotiation.mjs';
import { upgrade } from '../../snowluma-local-v2.mjs';

const [, , file, mode = '--check'] = process.argv;
assert.ok(file && path.basename(file) === 'index.mjs');
assert.ok(['--check', '--apply', '--restore'].includes(mode));
const target = fs.realpathSync(file);
const backup = target + '.bak-video-negotiation-v1';
const source = fs.readFileSync(target, 'utf8');
const old = 'const upload = await requestUpload(true);\n\tawait runPuts(upload);';
const replacement = [inspectGroupVideoUpload.toString(), negotiateGroupVideo.toString(),
  'const upload = await negotiateGroupVideo(params, requestUpload, log);', 'await runPuts(upload);'].join('\n\t');
const oldSkip = 'const uKey = target?.uKey ?? "";\n\t\t\tconst subSize';
const newSkip = 'if (isGroup && oidbCmd === 4586 && label === "video" && !target) continue;\n\t\t\t' + oldSkip;
const oldDone = 'if (!didPut) log.debug("%s fast-upload hit (server already had bytes)", label);';
const newDone = 'if (!didPut && label === "video" && isGroup) log.debug("video negotiation: no PUT requested");\n\t\telse ' + oldDone;
const v2 = source.includes('video negotiation v2');
const patched = v2 || source.includes('video negotiation v1');
const base = patched ? fs.readFileSync(backup, 'utf8') : source;
assert.equal(JSON.parse(fs.readFileSync(path.join(path.dirname(target), 'package.json'))).version, '2.4.2');
let next = base;
for (const [a,b] of [[old,replacement],[oldSkip,newSkip],[oldDone,newDone]]) {
  assert.equal(next.split(a).length, 2, 'Unexpected SnowLuma source, refusing patch');
  next = next.replace(a, () => b);
}
if (v2) {
  assert.ok(mode !== '--restore', 'Restore local-v2 before removing the video negotiation patch');
  next = upgrade(next);
}
if (patched) assert.ok(source === next, 'Runtime has other changes, refusing overwrite');
if (mode === '--restore') { assert.ok(patched); next = base; }
execFileSync(process.execPath, ['--input-type=module','--check'], { input: next });
console.log('Syntax and anchors verified');
if (mode !== '--check' && next !== source) {
  if (!fs.existsSync(backup)) fs.copyFileSync(target, backup, fs.constants.COPYFILE_EXCL);
  assert.ok(fs.readFileSync(backup, 'utf8') === base);
  const tmp = target + '.video-' + process.pid;
  fs.writeFileSync(tmp, next, { flag: 'wx' });
  try {
    assert.ok(fs.readFileSync(target, 'utf8') === source);
    fs.renameSync(tmp, target);
  } finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); }
  console.log(mode, backup);
}
