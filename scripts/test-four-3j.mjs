#!/usr/bin/env node
// 离线行为回归：LoRA 目录优先级 cfg.loraDir > cfg.imageGen.loraDir > 默认目录
// 覆盖 src/console/loras.js（GET /api/loras/list、POST /api/loras/trigger）
// 与冻结的 tools/lora_watch.py（lora_dir）。
// 仅用 Node 内置库 + 本单 .dispatch-tmp 下的合成数据，不访问真实配置、服务和外网。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { registerLorasRoutes } from '../src/console/loras.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const JOB_ROOT = path.resolve(HERE, '..');
const TMP_ROOT = path.join(JOB_ROOT, '.dispatch-tmp');
const DEFAULT_LORA_DIR = 'F:/Comfy-Desktop/ComfyUI-Shared/models/loras';

function makeWorkDir(tag) {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  return fs.mkdtempSync(path.join(TMP_ROOT, `four-3j-${tag}-`));
}

function writeSafetensors(file, outputName) {
  const header = Buffer.from(JSON.stringify({
    __metadata__: { ss_output_name: outputName, ss_tag_frequency: '{}' }
  }), 'utf8');
  const len = Buffer.alloc(8);
  len.writeBigUInt64LE(BigInt(header.length), 0);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.concat([len, header]));
}

function registerRoutes(cfg, stateDir, fsImpl = fs, extra = {}) {
  const routes = new Map();
  const on = (method, route, handler) => routes.set(`${method} ${route}`, handler);
  registerLorasRoutes(on, { cfg, fs: fsImpl, path, STATE_DIR: stateDir, log: () => {}, ...extra });
  return routes;
}

async function invoke(handler, body) {
  const result = { status: 200, payload: null };
  await handler({
    readBody: async () => body ?? {},
    sendJson: (payload, status = 200) => { result.payload = payload; result.status = status; },
  });
  return result;
}

// 拦截默认目录访问，避免任何场景真的去读机器上的 F:/Comfy-Desktop。
function blockDefaultDir(fsImpl, root) {
  const blocked = path.resolve(root).toLowerCase();
  const isBlocked = (p) => {
    if (p === undefined || p === null) return false;
    const abs = path.resolve(String(p)).toLowerCase();
    return abs === blocked || abs.startsWith(blocked + path.sep);
  };
  return new Proxy(fsImpl, {
    get(target, prop) {
      if (prop === 'promises') return blockDefaultDir(target.promises, root);
      if (['readFile', 'open', 'stat', 'readdir'].includes(prop)) {
        return async (p, ...args) => {
          if (isBlocked(p)) throw new Error('fixture blocked default directory');
          return target[prop](p, ...args);
        };
      }
      if (prop === 'existsSync') {
        return (p) => (isBlocked(p) ? false : target.existsSync(p));
      }
      if (prop === 'readdirSync' || prop === 'statSync' || prop === 'readFileSync' || prop === 'openSync') {
        return (p, ...rest) => {
          if (isBlocked(p)) throw new Error(`测试禁止访问默认 LoRA 目录：${p}`);
          return target[prop](p, ...rest);
        };
      }
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

async function testListDirPriority() {
  const work = makeWorkDir('list');
  try {
    const dirLora = path.join(work, 'cfg-lora');
    const dirImageGen = path.join(work, 'imagegen-lora');
    const stateDir = path.join(work, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    writeSafetensors(path.join(dirLora, 'from-lora.safetensors'), 'FromLora');
    writeSafetensors(path.join(dirImageGen, 'from-imagegen.safetensors'), 'FromImageGen');

    // 1) 两个都配：cfg.loraDir 优先
    const meta = path.join(stateDir, 'lora-meta.json');
    fs.writeFileSync(meta, JSON.stringify({ 'from-lora.safetensors': { base: 'fixture', triggers: 'example' } }));
    let reads = 0, stats = 0;
    let routes = registerRoutes({ loraDir: dirLora, imageGen: { loraDir: dirImageGen } }, stateDir, {
      ...fs,
      promises: {
        ...fs.promises,
        readFile(file, ...args) {
          if (file === meta) reads++;
          return fs.promises.readFile(file, ...args);
        },
        stat(file, ...args) {
          if (String(file).endsWith('.safetensors')) stats++;
          return fs.promises.stat(file, ...args);
        }
      }
    });
    const list = routes.get('GET /api/loras/list');
    let [res, concurrent] = await Promise.all([invoke(list), invoke(list)]);
    assert.deepEqual(concurrent.payload, res.payload);
    assert.equal(res.status, 200);
    assert.equal(res.payload.ok, true);
    assert.equal(reads, 1);
    assert.equal(stats, 1);
    assert.equal(res.payload.loras[0].base, 'fixture');
    assert.equal((await invoke(list)).payload.cached, true);
    assert.equal(reads, 1);
    fs.writeFileSync(path.join(stateDir, 'lora-rank.json'), JSON.stringify({
      'from-lora.safetensors': { score: 7 }
    }));
    const updated = await invoke(list);
    assert.equal(updated.payload.loras[0].rank, 7);
    assert.equal(reads, 2);
    assert.equal(res.payload.dir, dirLora);
    assert.deepEqual(res.payload.loras.map((x) => x.file), ['from-lora.safetensors']);

    // 2) cfg.loraDir 为空串：落到 cfg.imageGen.loraDir
    routes = registerRoutes({ loraDir: '', imageGen: { loraDir: dirImageGen } }, stateDir);
    res = await invoke(routes.get('GET /api/loras/list'));
    assert.equal(res.payload.ok, true);
    assert.equal(res.payload.dir, dirImageGen);
    assert.deepEqual(res.payload.loras.map((x) => x.file), ['from-imagegen.safetensors']);

    // 3) 只配 cfg.imageGen.loraDir
    routes = registerRoutes({ imageGen: { loraDir: dirImageGen } }, stateDir);
    res = await invoke(routes.get('GET /api/loras/list'));
    assert.equal(res.payload.ok, true);
    assert.equal(res.payload.dir, dirImageGen);

    // 4) 都不配：回落默认目录（fs 已拦截，不碰真实磁盘）
    routes = registerRoutes({}, stateDir, blockDefaultDir(fs, DEFAULT_LORA_DIR));
    res = await invoke(routes.get('GET /api/loras/list'));
    assert.equal(res.status, 200);
    assert.equal(res.payload.ok, true);
    assert.equal(res.payload.dir, DEFAULT_LORA_DIR);
    assert.equal(res.payload.count, 0);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

async function testTriggerDirPriority() {
  const work = makeWorkDir('trigger');
  try {
    const dirLora = path.join(work, 'cfg-lora');
    const dirImageGen = path.join(work, 'imagegen-lora');
    const stateDir = path.join(work, 'state');
    fs.mkdirSync(dirLora, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    writeSafetensors(path.join(dirImageGen, 'char.safetensors'), 'Char');
    const storeFile = path.join(stateDir, 'lora-trigger-overrides.json');

    // 1) 两个都配：文件只在 imageGen 目录 → 必须按 cfg.loraDir 校验并拒绝
    let routes = registerRoutes({ loraDir: dirLora, imageGen: { loraDir: dirImageGen } }, stateDir);
    let res = await invoke(routes.get('POST /api/loras/trigger'), { file: 'char.safetensors', trigger: 'trig' });
    assert.equal(res.status, 400);
    assert.equal(res.payload.ok, false);
    assert.equal(fs.existsSync(storeFile), false);

    // 2) 只配 imageGen.loraDir：校验通过并写覆盖表
    routes = registerRoutes({ imageGen: { loraDir: dirImageGen } }, stateDir);
    res = await invoke(routes.get('POST /api/loras/trigger'), { file: 'char.safetensors', trigger: 'trig' });
    assert.equal(res.status, 200);
    assert.equal(res.payload.ok, true);
    assert.equal(res.payload.file, 'char.safetensors');
    assert.equal(res.payload.trigger, 'trig');
    assert.deepEqual(JSON.parse(fs.readFileSync(storeFile, 'utf8')), { 'char.safetensors': 'trig' });

    // 3) 覆盖表立刻生效：列表读到同一目录与手填触发词
    res = await invoke(routes.get('GET /api/loras/list'));
    assert.equal(res.payload.dir, dirImageGen);
    assert.equal(res.payload.loras.length, 1);
    assert.equal(res.payload.loras[0].file, 'char.safetensors');
    assert.equal(res.payload.loras[0].trigger, 'trig');

    // 4) 清空触发词 → 删除覆盖项
    res = await invoke(routes.get('POST /api/loras/trigger'), { file: 'char.safetensors', trigger: '' });
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(fs.readFileSync(storeFile, 'utf8')), {});

    // 5) 都不配：回落默认目录（拦截真实磁盘）
    routes = registerRoutes({}, stateDir, blockDefaultDir(fs, DEFAULT_LORA_DIR));
    res = await invoke(routes.get('POST /api/loras/trigger'), { file: 'char.safetensors', trigger: 'x' });
    assert.equal(res.status, 400);
    assert.equal(res.payload.ok, false);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

function testPythonLoraDirPriority() {
  const work = makeWorkDir('py');
  try {
    const dirs = {
      lora: path.join(work, 'cfg-lora'),
      imageGen: path.join(work, 'imagegen-lora'),
      d1: path.join(work, 'default-1'),
      d2: path.join(work, 'default-2'),
    };
    for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
    const probeFile = path.join(work, 'probe_lora_dir.py');
    fs.writeFileSync(probeFile, [
      'import importlib.util, json, os, sys',
      'mod_path, work = sys.argv[1], sys.argv[2]',
      'spec = importlib.util.spec_from_file_location("lora_watch_frozen", mod_path)',
      'm = importlib.util.module_from_spec(spec)',
      'spec.loader.exec_module(m)',
      'd = lambda n: os.path.join(work, n)',
      'm.DEFAULT_DIRS = [d("default-1"), d("default-2")]',
      'out = {}',
      'def check(name, cfg):',
      '    m.CFG = os.path.join(work, name + ".json")',
      '    with open(m.CFG, "w", encoding="utf-8") as f:',
      '        json.dump(cfg, f)',
      '    out[name] = m.lora_dir()',
      'check("both", {"loraDir": d("cfg-lora"), "imageGen": {"loraDir": d("imagegen-lora")}})',
      'check("empty_lora", {"loraDir": "", "imageGen": {"loraDir": d("imagegen-lora")}})',
      'check("imagegen_only", {"imageGen": {"loraDir": d("imagegen-lora")}})',
      'check("lora_missing", {"loraDir": d("nope"), "imageGen": {"loraDir": d("imagegen-lora")}})',
      'check("none", {})',
      'os.rmdir(d("default-1"))',
      'check("none_d1_gone", {})',
      'os.rmdir(d("default-2"))',
      'check("no_defaults", {})',
      'print(json.dumps(out, ensure_ascii=False))',
    ].join('\n'), 'utf8');

    const modulePath = path.join(JOB_ROOT, 'tools', 'lora_watch.py');
    const pyArgs = ['-B', probeFile, modulePath, work];
    // Windows 上 PATH 里的 python 常是 .cmd 包装器，Node 直接 spawn 会命中商店占位符；
    // 走 shell 等价于在终端执行 python -B。
    const run = process.platform === 'win32'
      ? spawnSync(`python ${pyArgs.map((a) => `"${a}"`).join(' ')}`, {
          shell: true,
          encoding: 'utf8',
          env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
        })
      : spawnSync('python', pyArgs, {
          encoding: 'utf8',
          env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
        });
    assert.equal(run.status, 0, `python 退出码 ${run.status}：${run.stderr || run.stdout}`);
    const out = JSON.parse(run.stdout.trim().split(/\r?\n/).pop());
    assert.equal(out.both, dirs.lora);
    assert.equal(out.empty_lora, dirs.imageGen);
    assert.equal(out.imagegen_only, dirs.imageGen);
    assert.equal(out.lora_missing, dirs.imageGen);
    assert.equal(out.none, dirs.d1);
    assert.equal(out.none_d1_gone, dirs.d2);
    assert.equal(out.no_defaults, dirs.d1);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

async function testCardOverrides() {
  const work = makeWorkDir('card');
  try {
    const dirLora = path.join(work, 'loras');
    const stateDir = path.join(work, 'state');
    const cardsFile = path.join(work, 'lora_cards.json');
    fs.mkdirSync(dirLora, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    writeSafetensors(path.join(dirLora, 'hero.safetensors'), 'Hero');
    fs.writeFileSync(path.join(stateDir, 'lora-meta.json'), JSON.stringify({ 'hero.safetensors': { triggers: 'oldtrig' } }));
    fs.writeFileSync(cardsFile, JSON.stringify({
      version: 1,
      cards: { 'hero.safetensors': { identity: ['green hair', 'green eyes'], outfit: ['white shirt'], notes: 'base note' } },
    }));
    const routes = registerRoutes({ loraDir: dirLora }, stateDir, fs, { loraCardsFile: cardsFile });
    const list = routes.get('GET /api/loras/list');
    const save = routes.get('POST /api/loras/card');

    let res = await invoke(list);
    assert.equal(res.status, 200);
    let row = res.payload.loras[0];
    assert.deepEqual(row.identityTags, ['green hair', 'green eyes']);
    assert.deepEqual(row.outfitTags, ['white shirt']);
    assert.equal(row.notes, 'base note');
    assert.equal(row.hasCard, true);
    assert.deepEqual(row.cardIssues, []);
    assert.equal(row.trigger, 'oldtrig');

    // 字段级覆盖：只改服装，身份与备注保留内置值
    res = await invoke(save, { file: 'hero.safetensors', outfit: 'red dress' });
    assert.equal(res.status, 200);
    assert.equal(res.payload.ok, true);
    res = await invoke(list);
    row = res.payload.loras[0];
    assert.deepEqual(row.identityTags, ['green hair', 'green eyes']);
    assert.deepEqual(row.outfitTags, ['red dress']);
    assert.equal(row.notes, 'base note');
    assert.equal(row.trigger, 'oldtrig');

    // 缺瞳色告警；同时改触发词
    res = await invoke(save, { file: 'hero.safetensors', identity: 'green hair', trigger: 'heroX' });
    assert.equal(res.payload.ok, true);
    res = await invoke(list);
    row = res.payload.loras[0];
    assert.deepEqual(row.identityTags, ['green hair']);
    assert.deepEqual(row.outfitTags, ['red dress']);
    assert.ok(row.cardIssues.includes('缺瞳色'));
    assert.equal(row.trigger, 'heroX');

    // 显式清空服装/备注能覆盖内置值
    res = await invoke(save, { file: 'hero.safetensors', identity: 'green hair, green eyes', outfit: '', notes: '' });
    assert.equal(res.payload.ok, true);
    res = await invoke(list);
    row = res.payload.loras[0];
    assert.deepEqual(row.outfitTags, []);
    assert.equal(row.notes, '');
    assert.deepEqual(row.cardIssues, []);

    // 恢复内置卡：删覆盖并清触发词覆盖
    res = await invoke(save, { file: 'hero.safetensors', reset: true });
    assert.equal(res.payload.ok, true);
    res = await invoke(list);
    row = res.payload.loras[0];
    assert.deepEqual(row.identityTags, ['green hair', 'green eyes']);
    assert.deepEqual(row.outfitTags, ['white shirt']);
    assert.equal(row.notes, 'base note');
    assert.equal(row.trigger, 'oldtrig');

    // 越界路径拒绝
    res = await invoke(save, { file: '../evil.safetensors', identity: 'x' });
    assert.equal(res.status, 400);
    assert.equal(res.payload.ok, false);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

const cases = [
  ['loras.js GET /api/loras/list 目录优先级', testListDirPriority],
  ['loras.js POST /api/loras/trigger 目录优先级 + 覆盖表回读', testTriggerDirPriority],
  ['tools/lora_watch.py lora_dir() 目录优先级', testPythonLoraDirPriority],
  ['loras.js POST /api/loras/card 角色卡编辑/覆盖/恢复/越界', testCardOverrides],
];
let failed = 0;
for (const [name, fn] of cases) {
  try {
    await fn();
    console.log(`PASS ${name}`);
  } catch (error) {
    failed++;
    console.error(`FAIL ${name}`);
    console.error(error?.stack || String(error));
  }
}
if (failed) {
  console.error(`four-3j 离线回归：${cases.length - failed}/${cases.length} 通过`);
  process.exit(1);
}
console.log(`four-3j 离线回归：${cases.length}/${cases.length} 通过`);
