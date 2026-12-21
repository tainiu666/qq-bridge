// 离线验收：src/draw-feedback.js（记录/推荐/planPrompt）以及多进程并发写入。
// 只用合成数据与 .dispatch-tmp 临时目录，不联网、不碰正式服务、不生成图片。
// 运行：node scripts/test-up-recipe.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  DEFAULT_FEEDBACK_FILE,
  defaultFeedbackFile,
  extractThemes,
  planPrompt,
  recommendRecipes,
  recordFeedback,
} from '../src/draw-feedback.js';

const JOB_ROOT = fileURLToPath(new URL('../', import.meta.url));
const MODULE_URL = pathToFileURL(path.join(JOB_ROOT, 'src', 'draw-feedback.js')).href;
const TMP = path.join(JOB_ROOT, '.dispatch-tmp', 'test-up-recipe-' + process.pid);
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });

let seq = 0;
function tmpFile(name) {
  seq += 1;
  return path.join(TMP, name + '-' + seq + '.json');
}

async function main() {
  let passed = 0;
  let failed = 0;
  const failures = [];
  async function test(name, fn) {
    try {
      await fn();
      passed += 1;
      console.log('ok - ' + name);
    } catch (error) {
      failed += 1;
      failures.push({ name, error });
      console.log('FAIL - ' + name + ': ' + (error && error.message ? error.message : String(error)));
    }
  }

  await test('默认文件路径位于 state 下，环境变量可覆盖', () => {
    assert.equal(DEFAULT_FEEDBACK_FILE, path.join(JOB_ROOT, 'state', 'draw-feedback.json'));
    const prev = process.env.QQB_DRAW_FEEDBACK_FILE;
    const custom = path.join(TMP, 'env-default.json');
    try {
      process.env.QQB_DRAW_FEEDBACK_FILE = custom;
      assert.equal(defaultFeedbackFile(), custom);
      // 不传 file 时写到默认/环境覆盖路径
      const r = recordFeedback({ recipe: '环境默认配方', verdict: 'PASS', score: 90 });
      assert.equal(r.file, path.resolve(custom));
      assert.ok(fs.existsSync(custom));
      assert.equal(recommendRecipes({}).length, 1);
    } finally {
      if (prev === undefined) delete process.env.QQB_DRAW_FEEDBACK_FILE;
      else process.env.QQB_DRAW_FEEDBACK_FILE = prev;
    }
  });

  await test('recordFeedback 归一化字段，只落派生信息不存原提示词', () => {
    const file = tmpFile('basic');
    const prompt = '花店里的少女，夜晚灯光，secretword_uniqueterm';
    const r = recordFeedback({
      recipe: '  花店立绘  ', style: 'Illustrious', prompt, score: 92.345, verdict: 'pass',
      liked: true, elapsedMs: 41234.6, seed: 12345,
    }, file);
    assert.equal(r.ok, true);
    assert.equal(r.deduped, false);
    assert.equal(r.count, 1);
    assert.equal(r.entry.recipe, '花店立绘');
    assert.equal(r.entry.style, 'illustrious');
    assert.equal(r.entry.score, 92.3);
    assert.equal(r.entry.verdict, 'PASS');
    assert.equal(r.entry.liked, true);
    assert.equal(r.entry.elapsedMs, 41235);
    assert.equal(r.entry.seed, 12345);
    assert.deepEqual(r.entry.themes, ['flower', 'night']);
    assert.match(r.entry.promptHash, /^[0-9a-f]{16}$/);
    assert.equal(Object.hasOwn(r.entry, 'prompt'), false);

    const raw = fs.readFileSync(file, 'utf8');
    assert.ok(!raw.includes(prompt));
    assert.ok(!raw.includes('secretword'));
    assert.ok(!raw.includes('少女'));
    assert.ok(raw.includes('"promptHash"'));
    const store = JSON.parse(raw);
    assert.equal(store.version, 1);
    assert.equal(store.entries.length, 1);
    assert.equal(Object.hasOwn(store.entries[0], 'prompt'), false);
    assert.ok(!fs.existsSync(file + '.lock'), '写入后锁必须释放');
  });

  await test('recordFeedback 参数校验与宽松兜底', () => {
    const file = tmpFile('validate');
    assert.throws(() => recordFeedback(null, file), /对象/);
    assert.throws(() => recordFeedback([], file), /对象/);
    assert.throws(() => recordFeedback({}, file), /recipe/);
    assert.throws(() => recordFeedback({ recipe: '   ' }, file), /recipe/);
    assert.throws(() => recordFeedback({ recipe: 123 }, file), /recipe/);
    assert.throws(() => recordFeedback({ recipe: 'x'.repeat(81) }, file), /过长/);
    assert.ok(!fs.existsSync(file), '校验失败不应创建文件');

    const r = recordFeedback({
      recipe: '兜底配方', score: 'abc', verdict: 'weird', liked: 'yes', elapsedMs: -5, seed: {},
    }, file);
    assert.equal(r.entry.score, null);
    assert.equal(r.entry.verdict, null);
    assert.equal(r.entry.liked, null);
    assert.equal(r.entry.elapsedMs, null);
    assert.equal(r.entry.seed, null);
    assert.equal(r.entry.promptHash, null);
    assert.deepEqual(r.entry.themes, []);

    const hi = recordFeedback({ recipe: '范围配方', score: 150.44, verdict: 'fail', elapsedMs: 0, seed: 'abc' }, file);
    assert.equal(hi.entry.score, 100);
    assert.equal(hi.entry.verdict, 'FAIL');
    assert.equal(hi.entry.elapsedMs, 0);
    assert.equal(hi.entry.seed, 'abc');
    const lo = recordFeedback({ recipe: '范围配方', score: -9, verdict: 'warn' }, file);
    assert.equal(lo.entry.score, 0);
    assert.equal(lo.entry.verdict, 'WARN');
  });

  await test('重复上报同一事件只保留一条（幂等去重），不同反馈则新增', () => {
    const file = tmpFile('dedupe');
    const payload = {
      recipe: '配方A', style: 'illustrious', prompt: 'night city 2girls',
      score: 90, verdict: 'PASS', liked: true, elapsedMs: 20000, seed: 7,
    };
    assert.equal(recordFeedback(payload, file).deduped, false);
    const second = recordFeedback(payload, file);
    assert.equal(second.deduped, true);
    assert.equal(second.count, 1);
    // 提示词空白/大小写归一后哈希相同 → 同一条
    const sameHash = recordFeedback({ ...payload, prompt: '  Night   City 2girls ' }, file);
    assert.equal(sameHash.deduped, true);
    assert.equal(sameHash.count, 1);
    // recipe 名称大小写/空白归一 → 同一条
    const sameRecipe = recordFeedback({ ...payload, recipe: ' 配方a ' }, file);
    assert.equal(sameRecipe.deduped, true);
    assert.equal(sameRecipe.count, 1);
    // 显式反馈不同 → 新事件
    const disliked = recordFeedback({ ...payload, liked: false }, file);
    assert.equal(disliked.deduped, false);
    assert.equal(disliked.count, 2);
    // 换了 seed → 新事件
    const otherSeed = recordFeedback({ ...payload, seed: 8 }, file);
    assert.equal(otherSeed.count, 3);
    const store = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(store.entries.length, 3);
  });

  await test('推荐：显式反馈（liked）权重最高', () => {
    const file = tmpFile('explicit');
    const base = { verdict: 'PASS', score: 90, elapsedMs: 20000, style: 'illustrious', prompt: 'flower shop night' };
    for (let i = 0; i < 3; i += 1) recordFeedback({ ...base, recipe: '好评配方', liked: true, seed: i }, file);
    for (let i = 0; i < 3; i += 1) recordFeedback({ ...base, recipe: '差评配方', liked: false, seed: i }, file);
    for (let i = 0; i < 3; i += 1) recordFeedback({ ...base, recipe: '无反馈配方', seed: i }, file);
    const rows = recommendRecipes({}, file);
    assert.equal(rows.length, 3, '去重后每个配方只出现一次');
    assert.equal(rows[0].recipe, '好评配方');
    assert.equal(rows[2].recipe, '差评配方');
    const good = rows.find(row => row.recipe === '好评配方');
    const neutral = rows.find(row => row.recipe === '无反馈配方');
    const bad = rows.find(row => row.recipe === '差评配方');
    assert.ok(good.score > neutral.score && neutral.score > bad.score);
    assert.deepEqual(good.explicit, { up: 3, down: 0 });
    assert.deepEqual(bad.explicit, { up: 0, down: 3 });
    assert.ok(good.reasons.some(s => s.includes('好评 3 次')));
    assert.ok(bad.reasons.some(s => s.includes('差评 3 次')));
    assert.ok(neutral.reasons.some(s => s.includes('无显式反馈')));
    assert.ok(typeof good.reason === 'string' && good.reason.length > 0);
  });

  await test('推荐：质量分与 FAIL 过滤', () => {
    const file = tmpFile('quality');
    for (let i = 0; i < 4; i += 1) recordFeedback({ recipe: '高质量配方', verdict: 'PASS', score: 95, elapsedMs: 20000, seed: i }, file);
    for (let i = 0; i < 4; i += 1) recordFeedback({ recipe: '警告配方', verdict: 'WARN', score: 88, elapsedMs: 20000, seed: i }, file);
    for (let i = 0; i < 2; i += 1) recordFeedback({ recipe: '混合配方', verdict: 'PASS', score: 95, elapsedMs: 20000, seed: i }, file);
    for (let i = 2; i < 4; i += 1) recordFeedback({ recipe: '混合配方', verdict: 'FAIL', score: 50, elapsedMs: 20000, seed: i }, file);
    for (let i = 0; i < 3; i += 1) recordFeedback({ recipe: '全失败配方', verdict: 'FAIL', score: 50, elapsedMs: 20000, seed: i }, file);
    const rows = recommendRecipes({ limit: 10 }, file);
    const names = rows.map(row => row.recipe);
    assert.ok(!names.includes('全失败配方'), '全 FAIL 且无好评的配方不进推荐');
    assert.deepEqual(names, ['高质量配方', '警告配方', '混合配方']);
    const high = rows[0];
    const warn = rows[1];
    const mixed = rows[2];
    assert.ok(high.quality > warn.quality && warn.quality > mixed.quality);
    assert.equal(high.topVerdict, 'PASS');
    assert.ok(mixed.quality > 0 && mixed.quality < warn.quality);
  });

  await test('推荐：耗时短的配方占优', () => {
    const file = tmpFile('elapsed');
    for (let i = 0; i < 5; i += 1) recordFeedback({ recipe: '快速配方', verdict: 'PASS', score: 92, elapsedMs: 10000, seed: i }, file);
    for (let i = 0; i < 5; i += 1) recordFeedback({ recipe: '慢速配方', verdict: 'PASS', score: 92, elapsedMs: 240000, seed: i }, file);
    const rows = recommendRecipes({}, file);
    assert.equal(rows[0].recipe, '快速配方');
    assert.ok(rows[0].score > rows[1].score);
    assert.equal(rows[0].avgElapsedMs, 10000);
    assert.ok(rows[1].reasons.some(s => s.includes('平均耗时')));
  });

  await test('推荐：小样本向先验收缩，不靠 1 条记录虚高', () => {
    const file = tmpFile('small');
    recordFeedback({ recipe: '单样本配方', verdict: 'PASS', score: 95, liked: true, elapsedMs: 10000, seed: 1 }, file);
    for (let i = 0; i < 5; i += 1) recordFeedback({ recipe: '多样本配方', verdict: 'PASS', score: 95, liked: true, elapsedMs: 10000, seed: i }, file);
    const rows = recommendRecipes({}, file);
    const one = rows.find(row => row.recipe === '单样本配方');
    const many = rows.find(row => row.recipe === '多样本配方');
    assert.equal(one.samples, 1);
    assert.equal(many.samples, 5);
    assert.ok(many.score > one.score, '同样全好评时样本多者更稳');
    assert.equal(one.confidence, 0.25);
    assert.equal(many.confidence, 0.625);
    assert.ok(one.reasons.some(s => s.includes('小样本')));
    assert.ok(!many.reasons.some(s => s.includes('小样本')));
    assert.ok(one.shrunkQuality < many.shrunkQuality);
    // 单条差评也不至于把多样本配方判死
    recordFeedback({ recipe: '单差评配方', verdict: 'PASS', score: 95, liked: false, elapsedMs: 10000, seed: 1 }, file);
    const again = recommendRecipes({}, file);
    assert.ok(again.find(row => row.recipe === '单差评配方').score > 0);
  });

  await test('推荐：风格与主题匹配提升排名', () => {
    const file = tmpFile('match');
    const base = { verdict: 'PASS', score: 90, liked: true, elapsedMs: 20000 };
    for (let i = 0; i < 2; i += 1) {
      recordFeedback({ ...base, recipe: '夜花配方', style: 'illustrious', prompt: '夜晚 花店 少女 灯光', seed: i }, file);
      recordFeedback({ ...base, recipe: '白天海滩配方', style: 'illustrious', prompt: '白天 海边 沙滩 阳光', seed: i }, file);
      recordFeedback({ ...base, recipe: '千问夜花配方', style: 'qwen21', prompt: '夜晚 花店', seed: i }, file);
    }
    const rows = recommendRecipes({ style: 'Illustrious', prompt: 'night flower shop 少女', limit: 10 }, file);
    assert.deepEqual(rows.map(row => row.recipe), ['夜花配方', '千问夜花配方', '白天海滩配方']);
    const night = rows[0];
    assert.ok(night.matchedThemes.includes('night') && night.matchedThemes.includes('flower'));
    assert.ok(night.styleMatch > night.matchScore * 0 + 0.66);
    assert.ok(night.reasons.some(s => s.includes('风格匹配 illustrious')));
    assert.ok(night.reasons.some(s => s.includes('主题匹配')));
    const qwen = rows[1];
    assert.ok(qwen.reasons.some(s => s.includes('风格不匹配')));
    assert.equal(qwen.themeMatch, night.themeMatch, '主题重叠相同，差异来自风格');
    assert.ok(qwen.styleMatch < night.styleMatch);
    const day = rows[2];
    assert.ok(day.reasons.some(s => s.includes('主题未命中')));

    // 只给风格：风格一致的排前面
    const byStyle = recommendRecipes({ style: 'qwen21', limit: 10 }, file);
    assert.equal(byStyle[0].recipe, '千问夜花配方');
    // 不给上下文：匹配按中性，不因匹配项惩罚
    const plain = recommendRecipes({}, file);
    assert.equal(plain.length, 3);
    for (const row of plain) {
      assert.equal(row.styleMatch, null);
      assert.equal(row.themeMatch, null);
      assert.equal(row.matchScore, 0.5);
    }
  });

  await test('推荐：配方名去重（大小写/空白）与 limit 限制', () => {
    const file = tmpFile('limit');
    for (let i = 0; i < 7; i += 1) {
      recordFeedback({ recipe: '风格配方' + String.fromCharCode(97 + i), verdict: 'PASS', score: 90, seed: i }, file);
    }
    // 同一配方的首尾空白与大小写变体：归并进同一组，不产生重复项
    recordFeedback({ recipe: ' 风格配方a ', verdict: 'PASS', score: 92, seed: 50 }, file);
    recordFeedback({ recipe: '风格配方A', verdict: 'PASS', score: 94, seed: 51 }, file);
    const all = recommendRecipes({ limit: 100 }, file);
    const names = all.map(row => row.recipe.toLowerCase());
    assert.equal(new Set(names).size, names.length, '返回结果里配方名不重复');
    assert.equal(all.length, 7, '7 个不同配方名，变体合并');
    const sample = all.find(row => row.recipe.toLowerCase() === '风格配方a');
    assert.equal(sample.samples, 3, '空白/大小写变体记录归并到同一配方');
    assert.equal(recommendRecipes({ limit: 3 }, file).length, 3);
    assert.equal(recommendRecipes({}, file).length, 5, '默认 limit=5');
    assert.equal(recommendRecipes({ limit: 0 }, file).length, 5);
    assert.equal(recommendRecipes({ limit: '2' }, file).length, 2);
  });

  await test('文件缺失/损坏：推荐降级空数组，写入拒绝覆盖损坏文件', () => {
    const missing = tmpFile('missing');
    assert.deepEqual(recommendRecipes({}, missing), []);
    const corrupt = tmpFile('corrupt');
    fs.writeFileSync(corrupt, '{not json', 'utf8');
    assert.deepEqual(recommendRecipes({}, corrupt), []);
    assert.throws(() => recordFeedback({ recipe: '不会写入' }, corrupt), /损坏/);
    assert.equal(fs.readFileSync(corrupt, 'utf8'), '{not json', '损坏文件不能被覆盖');
    assert.ok(!fs.existsSync(corrupt + '.lock'), '抛错后锁必须释放');
    fs.writeFileSync(corrupt, JSON.stringify({ entries: 'nope' }), 'utf8');
    assert.deepEqual(recommendRecipes({}, corrupt), []);
    assert.throws(() => recordFeedback({ recipe: '不会写入' }, corrupt), /损坏/);
    fs.writeFileSync(corrupt, JSON.stringify([1, 2, 3]), 'utf8');
    assert.throws(() => recordFeedback({ recipe: '不会写入' }, corrupt), /损坏/);
  });

  await test('过期锁可回收，写入不卡死', () => {
    const file = tmpFile('stale-lock');
    const lock = file + '.lock';
    fs.writeFileSync(lock, '{"pid":999999,"at":0}', 'utf8');
    const past = new Date(Date.now() - 60000);
    fs.utimesSync(lock, past, past);
    const r = recordFeedback({ recipe: '回收锁配方', verdict: 'PASS', score: 88 }, file);
    assert.equal(r.ok, true);
    assert.equal(r.count, 1);
    assert.ok(!fs.existsSync(lock));
    assert.equal(recommendRecipes({}, file)[0].recipe, '回收锁配方');
  });

  const workerScript = (body) => [
    'import { recordFeedback } from ' + JSON.stringify(MODULE_URL) + ';',
    'const file = process.argv[1];',
    'const worker = Number(process.argv[2]);',
    body,
  ].join('\n');

  function runWorkers(file, code, count) {
    const jobs = [];
    for (let w = 0; w < count; w += 1) {
      jobs.push(new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', code, file, String(w)], {
          cwd: JOB_ROOT, stdio: ['ignore', 'pipe', 'pipe'],
        });
        let out = '';
        let err = '';
        child.stdout.on('data', chunk => { out += chunk; });
        child.stderr.on('data', chunk => { err += chunk; });
        child.on('error', reject);
        child.on('close', code => {
          if (code === 0) resolve({ out, err });
          else reject(new Error('worker ' + w + ' 退出码 ' + code + '：' + err.slice(0, 400)));
        });
      }));
    }
    return Promise.all(jobs);
  }

  await test('多进程并发写入：4 进程 × 5 条记录不丢不坏', async () => {
    const file = tmpFile('concurrent');
    const code = workerScript([
      'for (let i = 0; i < 5; i += 1) {',
      '  recordFeedback({ recipe: "并发配方-" + (i % 2), style: "illustrious",',
      '    prompt: "worker " + worker + " scene " + i, score: 88, verdict: "PASS",',
      '    liked: i % 2 === 0, elapsedMs: 30000 + i * 1000, seed: worker * 100 + i }, file);',
      '}',
    ].join('\n'));
    await runWorkers(file, code, 4);
    const raw = fs.readFileSync(file, 'utf8');
    const store = JSON.parse(raw);
    assert.equal(store.entries.length, 20);
    assert.equal(new Set(store.entries.map(e => e.seed)).size, 20);
    for (let w = 0; w < 4; w += 1) {
      for (let i = 0; i < 5; i += 1) {
        assert.ok(store.entries.some(e => e.seed === w * 100 + i), '缺 worker ' + w + ' 第 ' + i + ' 条');
      }
    }
    assert.ok(!raw.includes('worker '), '不存原提示词');
    assert.ok(!fs.existsSync(file + '.lock'), '并发后不留锁');
    const leftovers = fs.readdirSync(path.dirname(file)).filter(n => n.startsWith('.' + path.basename(file)) && n.endsWith('.tmp'));
    assert.deepEqual(leftovers, [], '不留临时文件');
    const rows = recommendRecipes({}, file);
    assert.equal(rows.length, 2);
    assert.equal(rows.reduce((sum, row) => sum + row.samples, 0), 20);
  });

  await test('多进程并发写入：相同事件并发只落一条', async () => {
    const file = tmpFile('concurrent-dedupe');
    const code = workerScript([
      'recordFeedback({ recipe: "并发去重配方", style: "illustrious", prompt: "same prompt",',
      '  score: 90, verdict: "PASS", liked: true, elapsedMs: 15000, seed: 42 }, file);',
    ].join('\n'));
    await runWorkers(file, code, 4);
    const store = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(store.entries.length, 1);
    assert.equal(recommendRecipes({}, file)[0].samples, 1);
    assert.ok(!fs.existsSync(file + '.lock'));
  });

  await test('planPrompt：空提示词与无冲突路径', () => {
    const empty = planPrompt('', {});
    assert.equal(empty.prompt, '');
    assert.ok(empty.notes[0].includes('为空'));
    assert.equal(planPrompt(null, { people: 2 }).prompt, '');

    const cleanText = '1girl, flower shop, night, standing, looking at viewer';
    const clean = planPrompt(cleanText, { people: 1, style: 'illustrious' });
    assert.equal(clean.prompt, cleanText);
    assert.deepEqual(clean.notes, []);

    const good2 = '2girls, couple, left girl in red dress, right girl in blue dress, standing side by side, full body';
    const duo = planPrompt(good2, { people: 2, style: 'illustrious' });
    assert.equal(duo.prompt, good2);
    assert.deepEqual(duo.notes, []);
  });

  await test('planPrompt：人数不一致与多人主体遗漏，保守追加且不改原词序', () => {
    const src = '1girl, solo, sitting, flower shop';
    const r = planPrompt(src, { people: 2, style: 'illustrious' });
    assert.ok(r.prompt.startsWith(src), '原提示词词序完整保留');
    assert.ok(r.prompt.endsWith(', clear left-right composition, all subjects fully in frame'));
    assert.ok(r.notes.some(n => n.includes('人数不一致') && n.includes('people=2')));
    assert.ok(r.notes.some(n => n.includes('多人主体遗漏')));
    assert.ok(r.notes.some(n => n.includes('站位区分')));
    assert.ok(r.notes.some(n => n.includes('保守追加')));
    for (const note of r.notes) assert.match(note, /[\u4e00-\u9fff]/, '提示必须是中文');

    const noAug = planPrompt(src, { people: 2, augment: false });
    assert.equal(noAug.prompt, src, 'augment:false 时原样返回');
    assert.ok(noAug.notes.some(n => n.includes('多人主体遗漏')));
    assert.ok(!noAug.notes.some(n => n.includes('保守追加')));

    // 提示词内部人数描述互相冲突
    const inner = planPrompt('1girl, 2girls, standing', {});
    assert.ok(inner.notes.some(n => n.includes('人数互相冲突')));
    assert.ok(inner.notes.some(n => n.includes('站位区分')));
    assert.ok(inner.prompt.endsWith(', clear left-right composition, all subjects fully in frame'));

    // 中文多人：缺人数 + 缺站位，追加中文约束
    const zhSrc = '花店里的少女，站在窗边';
    const zh = planPrompt(zhSrc, { people: 2 });
    assert.ok(zh.prompt.startsWith(zhSrc));
    assert.ok(zh.prompt.includes('画面中两人左右站位分明，主体完整入镜'));
    assert.ok(zh.notes.some(n => n.includes('多人主体遗漏')));
    assert.ok(zh.notes.some(n => n.includes('站位区分')));
    assert.ok(zh.notes.some(n => n.includes('保守追加')));
    for (const note of zh.notes) assert.match(note, /[\u4e00-\u9fff]/);

    // 中文已有站位区分 → 不追加
    const zhDup = planPrompt('双人，左侧少女穿红裙，右侧少女穿蓝裙，并排站立，全身', { people: 2 });
    assert.equal(zhDup.prompt, '双人，左侧少女穿红裙，右侧少女穿蓝裙，并排站立，全身');
    assert.deepEqual(zhDup.notes, []);
  });

  await test('planPrompt：景别/视角/机位/时间/场景/姿态冲突', () => {
    const framing = planPrompt('full body, close-up, standing girl in flower shop', {});
    assert.ok(framing.notes.some(n => n.includes('景别冲突')));
    assert.equal(framing.prompt, 'full body, close-up, standing girl in flower shop');

    const behind = planPrompt('from behind, looking at viewer, standing', {});
    assert.ok(behind.notes.some(n => n.includes('视角冲突')));

    const angle = planPrompt('from above, from below, standing', {});
    assert.ok(angle.notes.some(n => n.includes('机位冲突')));

    const light = planPrompt('白天，阳光，街道，夜晚，灯光', {});
    assert.ok(light.notes.some(n => n.includes('时间/光线冲突')));

    const place = planPrompt('室内的少女，背景是户外森林', {});
    assert.ok(place.notes.some(n => n.includes('场景冲突')));

    const pose = planPrompt('1girl, standing, sitting on chair, flower shop', {});
    assert.ok(pose.notes.some(n => n.includes('姿态冲突')));
    assert.ok(pose.notes.some(n => n.includes('站立') && n.includes('坐姿')));
  });

  await test('planPrompt：风格/语言/长度提醒与人数 0、单人左右方位', () => {
    const ill = planPrompt('花店里的少女，夜晚灯光', { style: 'illustrious' });
    assert.ok(ill.notes.some(n => n.includes('风格与语言不匹配') && n.includes('illustrious')));

    const qw = planPrompt('1girl, flower shop, night, standing', { style: 'qwen21' });
    assert.ok(qw.notes.some(n => n.includes('风格与语言不匹配') && n.includes('qwen21')));

    const mono = planPrompt('1girl, colorful dress, flower shop, standing', { style: 'monochrome' });
    assert.ok(mono.notes.some(n => n.includes('风格冲突')));

    const lowKey = planPrompt('girl, bright daylight, standing, flower shop', { style: 'low_key' });
    assert.ok(lowKey.notes.some(n => n.includes('风格冲突')));

    const zero = planPrompt('安静的海滩，夕阳，空无一人', { people: 0 });
    assert.ok(zero.notes.some(n => n.includes('人数设为 0')));

    const zeroConflict = planPrompt('2girls, flower shop', { people: 0 });
    assert.ok(zeroConflict.notes.some(n => n.includes('人数冲突') && n.includes('people=0')));

    const soloLR = planPrompt('1girl, standing on the left side of flower shop', {});
    assert.ok(soloLR.notes.some(n => n.includes('单人画面出现左右方位词')));
    assert.equal(soloLR.prompt, '1girl, standing on the left side of flower shop');

    const manyTags = Array.from({ length: 61 }, (_, i) => 'detail' + i).join(', ');
    const long = planPrompt(manyTags, {});
    assert.ok(long.notes.some(n => n.includes('提示词偏长')));
    assert.equal(long.prompt, manyTags);
  });

  await test('extractThemes 词表与输出上限', () => {
    assert.deepEqual(extractThemes('花店 夜景 少女 灯光'), ['flower', 'night']);
    assert.deepEqual(extractThemes('白天 海边 沙滩 阳光'), ['day', 'sea']);
    assert.deepEqual(extractThemes(''), []);
    assert.deepEqual(extractThemes(null), []);
    const many = 'flower night day rain snow sea forest mountain city indoor outdoor food cat wedding dress kimono';
    const themes = extractThemes(many);
    assert.equal(themes.length, 8);
    assert.equal(new Set(themes).size, themes.length);
  });

  console.log('');
  console.log('汇总：通过 ' + passed + '，失败 ' + failed);
  if (failed) {
    for (const item of failures) console.log('失败用例：' + item.name + ' → ' + (item.error && item.error.stack ? item.error.stack : item.error));
    process.exitCode = 1;
  }
}

try {
  await main();
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}
