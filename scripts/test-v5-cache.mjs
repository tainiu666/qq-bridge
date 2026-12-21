import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSongCache } from '../src/song-cache.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const jobDir = path.resolve(here, '..');
const tmpRoot = path.join(jobDir, '.tmp', 'test-v5-cache-' + process.pid + '-' + Date.now());

async function main() {
  await fs.mkdir(tmpRoot, { recursive: true });
  const srcDir = path.join(tmpRoot, 'src');
  await fs.mkdir(srcDir, { recursive: true });
  const model = path.join(srcDir, 'seed-vc.pth');
  const config = path.join(srcDir, 'svc.yml');
  const vocal = path.join(srcDir, 'vocal.wav');
  const instrumental = path.join(srcDir, 'instrumental.wav');
  await fs.writeFile(model, Buffer.from('model-material-v1'));
  await fs.writeFile(config, 'steps: 30\ncfg: 1.0\nsemi: 0\n');
  await fs.writeFile(vocal, Buffer.from('vocal-material-v1'));
  await fs.writeFile(instrumental, Buffer.from('instrumental-material-v1'));

  const cacheRoot = path.join(tmpRoot, 'cache');
  const cache = createSongCache(cacheRoot);
  for (const method of ['key', 'restore', 'save']) assert.equal(typeof cache[method], 'function');

  const params = { model: 'seed-vc', config: { steps: 30, cfg: 1.0 }, semi: 0 };
  const files = [model, config, vocal];
  const pendingKey = cache.key('svc', params, files);
  assert.ok(pendingKey instanceof Promise, 'key 必须返回 Promise');
  const key1 = await pendingKey;
  assert.match(key1, /^[a-f0-9]{64}$/);
  assert.equal(await cache.key('svc', { semi: 0, config: { cfg: 1.0, steps: 30 }, model: 'seed-vc' }, files), key1, '参数键顺序不应影响 key');
  assert.notEqual(await cache.key('demucs', params, files), key1, '阶段变化必须换 key');
  assert.notEqual(await cache.key('svc', { ...params, config: { ...params.config, steps: 31 } }, files), key1, '配置变化必须换 key');
  assert.notEqual(await cache.key('svc', params, [model, vocal, config]), key1, '素材顺序变化必须换 key');

  for (const [file, label] of [[model, '模型'], [config, '配置'], [vocal, '素材']]) {
    const original = await fs.readFile(file);
    await fs.appendFile(file, Buffer.from('-changed'));
    assert.notEqual(await cache.key('svc', params, files), key1, label + '内容变化必须换 key');
    await fs.writeFile(file, original);
    assert.equal(await cache.key('svc', params, files), key1, label + '恢复后 key 应复原');
  }

  const savePromise = cache.save(key1, { vocal, instrumental });
  assert.ok(savePromise instanceof Promise, 'save 必须返回 Promise');
  assert.equal(await savePromise, true);

  const outDir = path.join(tmpRoot, 'out');
  const outVocal = path.join(outDir, 'vocal.wav');
  const outInstrumental = path.join(outDir, 'instrumental.wav');
  const restorePromise = cache.restore(key1, { vocal: outVocal, instrumental: outInstrumental });
  assert.ok(restorePromise instanceof Promise, 'restore 必须返回 Promise');
  assert.equal(await restorePromise, true);
  assert.deepEqual(await fs.readFile(outVocal), await fs.readFile(vocal));
  assert.deepEqual(await fs.readFile(outInstrumental), await fs.readFile(instrumental));

  const subset = path.join(outDir, 'subset-vocal.wav');
  assert.equal(await cache.restore(key1, { vocal: subset }), true);
  assert.deepEqual(await fs.readFile(subset), await fs.readFile(vocal));
  const unknownTarget = path.join(outDir, 'unknown.wav');
  assert.equal(await cache.restore(key1, { vocal: unknownTarget, missing: path.join(outDir, 'x.wav') }), false);
  await assert.rejects(fs.access(unknownTarget));
  assert.equal(await cache.restore('not-a-key', { vocal: unknownTarget }), false);

  const originalVocal = await fs.readFile(vocal);
  await fs.appendFile(vocal, Buffer.from('-new-take'));
  const key2 = await cache.key('svc', params, files);
  assert.notEqual(key2, key1, '素材变更后应得到新 key');
  assert.equal(await cache.restore(key2, { vocal: path.join(outDir, 'miss.wav'), instrumental: path.join(outDir, 'miss2.wav') }), false, '新 key 未生成前必须 miss');
  await fs.writeFile(vocal, originalVocal);
  assert.equal(await cache.key('svc', params, files), key1);

  const entryDir = path.join(cacheRoot, key1);
  const manifestPath = path.join(entryDir, 'manifest.json');
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  const vocalEntry = manifest.entries.find((entry) => entry.name === 'vocal');
  const blob = path.join(entryDir, vocalEntry.file);
  const corrupted = await fs.readFile(blob);
  corrupted[0] ^= 0xff;
  await fs.writeFile(blob, corrupted);
  const keepTarget = path.join(outDir, 'keep-vocal.wav');
  const freshTarget = path.join(outDir, 'fresh-instrumental.wav');
  await fs.writeFile(keepTarget, 'do-not-clobber');
  assert.equal(await cache.restore(key1, { vocal: keepTarget, instrumental: freshTarget }), false, '损坏缓存必须拒绝');
  assert.equal(await fs.readFile(keepTarget, 'utf8'), 'do-not-clobber', '损坏缓存不能覆盖已有目标');
  await assert.rejects(fs.access(freshTarget), '校验失败时不能写出任何一轨');

  assert.equal(await cache.save(key1, { vocal, instrumental }), true);
  const repairedVocal = path.join(outDir, 'repaired-vocal.wav');
  const repairedInstrumental = path.join(outDir, 'repaired-instrumental.wav');
  assert.equal(await cache.restore(key1, { vocal: repairedVocal, instrumental: repairedInstrumental }), true);
  assert.deepEqual(await fs.readFile(repairedVocal), await fs.readFile(vocal));
  assert.deepEqual(await fs.readFile(repairedInstrumental), await fs.readFile(instrumental));

  await fs.writeFile(manifestPath, '{broken');
  assert.equal(await cache.restore(key1, { vocal: path.join(outDir, 'broken.wav') }), false, '损坏清单必须拒绝');
  assert.equal(await cache.save(key1, { vocal, instrumental }), true);
  const afterManifest = path.join(outDir, 'after-manifest.wav');
  assert.equal(await cache.restore(key1, { vocal: afterManifest }), true);
  assert.deepEqual(await fs.readFile(afterManifest), await fs.readFile(vocal));

  const capRoot = path.join(tmpRoot, 'cache-cap');
  const cap = createSongCache(capRoot, { maxBytes: 40 });
  const capKeys = [];
  for (let i = 1; i <= 3; i++) {
    const file = path.join(tmpRoot, 'cap-take-' + i + '.wav');
    await fs.writeFile(file, Buffer.alloc(20, i));
    const capKey = await cap.key('cap', { take: i }, [file]);
    assert.equal(await cap.save(capKey, { track: file }), true);
    capKeys.push(capKey);
  }
  assert.equal(new Set(capKeys).size, 3);
  assert.equal(await cap.restore(capKeys[0], { track: path.join(outDir, 'evicted.wav') }), false, '超出容量应淘汰最旧条目');
  assert.equal(await cap.restore(capKeys[1], { track: path.join(outDir, 'cap2.wav') }), true);
  assert.equal(await cap.restore(capKeys[2], { track: path.join(outDir, 'cap3.wav') }), true);
  assert.equal((await fs.readdir(capRoot)).some((name) => name.startsWith('.tmp-')), false, '不应残留临时目录');
}

try {
  await main();
  console.log('PASS test-v5-cache: 分阶段 key、模型/配置/素材失效、多轨存取、损坏校验、原子发布清理、容量淘汰');
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await fs.rm(tmpRoot, { recursive: true, force: true });
}
