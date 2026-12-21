import fs from 'node:fs';
import path from 'node:path';
import { createSongCache } from './song-cache.js';

export function songStages(root, onLog, cache = createSongCache(path.join(root, 'state', 'sing-cache', 'v2'))) {
  return async function stage(name, params, files, targets, produce) {
    let key;
    try {
      key = await cache.key(name, params, files);
      if (await cache.restore(key, targets)) {
        onLog('[sing] 缓存命中 ' + name);
        return targets;
      }
    } catch (error) { onLog('[sing] 跳过缓存读取 ' + name + ' ' + error.message); }
    const result = await produce();
    if (key && result && Object.keys(targets).every(k => result[k])) {
      try { await cache.save(key, result); }
      catch (error) { onLog('[sing] 跳过缓存写入 ' + name + ' ' + error.message); }
    }
    return result;
  };
}

export async function pitchStage(stage, plan, opts, work) {
  const { root, vocal, ref, maxSemi, autoPitch, style } = opts;
  const dir = path.join(path.dirname(ref), 'singing');
  let names = [];
  try { names = fs.readdirSync(dir).filter(n => /\.wav$/i.test(n)).sort(); } catch {}
  const refs = [ref, ...names.map(n => path.join(dir, n))];
  const file = path.join(work, 'pitch.json');
  const params = { maxSemi, autoPitch, style, names };
  const files = [vocal, ...refs, path.join(root, 'scripts', 'song-pitch.py'), path.join(root, 'src', 'song-pitch.js')];
  let fresh;
  await stage('pitch', params, files, { plan: file }, async () => {
    fresh = await plan(opts);
    if (!fresh.range) return null;
    fs.writeFileSync(file, JSON.stringify({ ...fresh, ref: refs.indexOf(fresh.ref) }));
    return { plan: file };
  });
  if (fresh) return fresh;
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  return { ...saved, ref: refs[saved.ref] || ref };
}
