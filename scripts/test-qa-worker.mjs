#!/usr/bin/env node
// QA 常驻 worker 验收（自包含、合成 PNG、临时目录，不碰真实 state/服务）。
//
// 覆盖：
//   1) 用 ComfyUI venv Python 启动 worker（port 0，随机 token，状态文件走临时路径）；
//   2) /health、/prescreen、/fish、/sheet 返回合法 JSON；token 校验（错误/缺失 token 拒绝）；
//   3) 第二次 /prescreen 复用已缓存 YOLO 模型（/health 的 models 里有两个权重）；
//   4) 重复启动检测到健康 worker 直接复用，不新起进程；
//   5) qa.py 在 QQB_QA_WORKER=0 下的旧路径仍工作；走 worker 时 detector=ok；
//   6) qa.py 默认自动拉起 detached worker（状态文件在临时目录）；
//   7) /shutdown 后进程退出并删除状态文件。
//
// 找不到带 torch+ultralytics 的 ComfyUI venv Python 时打印 BLOCKED 并以退出码 2 结束，不会假通过。
// 可用 env QQB_QA_COMFY_PY 指定解释器。
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const TOOLS = path.join(ROOT, 'tools');

let passed = 0;
const failures = [];

function ok(cond, msg) { if (!cond) throw new Error(msg || '断言失败'); }
function eq(actual, expected, what) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error((what || '值') + ' 期望 ' + e + '，实际 ' + a);
}
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log('  ok   ' + name);
  } catch (error) {
    failures.push({ name, error: String(error?.message ?? error) });
    console.log('  FAIL ' + name + '\n       ' + String(error?.message ?? error).split('\n').join('\n       '));
  }
}

function findComfyPython() {
  const cands = [process.env.QQB_QA_COMFY_PY, process.env.COMFY_PY,
    'F:/Comfy-Desktop/ComfyUI-Installs/ComfyUI/ComfyUI/.venv/Scripts/python.exe',
    'F:/Comfy-Desktop/ComfyUI-Installs/ComfyUI/.venv/Scripts/python.exe',
    'F:/Comfy-Desktop/ComfyUI-Shared/.venv/Scripts/python.exe',
  ].filter(Boolean);
  for (const py of cands) {
    if (!fs.existsSync(py)) continue;
    try {
      const out = execFileSync(py, ['-c', 'import torch, ultralytics, cv2, PIL, numpy; print("ok")'],
        { encoding: 'utf8', timeout: 180000, windowsHide: true });
      if (String(out).includes('ok')) return py;
    } catch { /* 试下一个 */ }
  }
  return null;
}

const PY = findComfyPython();
if (!PY) {
  console.log('[BLOCKED] 找不到带 torch+ultralytics+cv2+PIL+numpy 的 ComfyUI venv Python；可用 QQB_QA_COMFY_PY 指定。');
  process.exit(2);
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-worker-test-'));
const STATE = path.join(TMP, 'state', 'qa-worker.json');
const IMG = path.join(TMP, 'sample.png');
const OUT_JPG = path.join(TMP, 'prescreen_out.jpg');
const SHEET_JPG = path.join(TMP, 'audit_out.jpg');
const PICK_DIR = path.join(TMP, 'pick');
const PICK_AUTO = path.join(TMP, 'pick-auto');
const LEDGER_DIR = path.join(TMP, 'ledger');
const AUTO_STATE = path.join(TMP, 'autostart', 'qa-worker.json');
const IDLE_STATE = path.join(TMP, 'idle', 'qa-worker.json');

function request(port, pathname, token, body, method = 'POST') {
  return new Promise((resolve) => {
    const raw = body === undefined ? '' : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1', port, path: pathname, method, timeout: 180000,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(raw),
        ...(token ? { 'X-QA-Token': token } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* 非 JSON 保留 text 给断言看 */ }
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.on('error', (e) => resolve({ status: 0, json: null, text: String(e?.message ?? e) }));
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, json: null, text: 'timeout' }); });
    if (raw && method !== 'GET') req.write(raw);
    req.end();
  });
}

function readState(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

async function waitHealth(stateFile, timeoutMs = 30000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const st = readState(stateFile);
    if (st && st.port && st.token) {
      const r = await request(st.port, '/health', st.token, {}, 'GET');
      if (r.status === 200 && r.json?.ok === true) return { ...st, _healthPid: r.json.pid };
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return null;
}

function waitExit(child, timeoutMs = 8000) {
  return new Promise((resolve) => {
    if (child.exitCode !== null) return resolve(true);
    const timer = setTimeout(() => resolve(false), timeoutMs);
    child.once('exit', () => { clearTimeout(timer); resolve(true); });
  });
}

function waitFileGone(file, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const end = Date.now() + timeoutMs;
    const tick = () => {
      if (!fs.existsSync(file)) return resolve(true);
      if (Date.now() >= end) return resolve(false);
      setTimeout(tick, 150);
    };
    tick();
  });
}

const workerEnv = (extra = {}) => ({
  ...process.env,
  QQB_QA_WORKER_FILE: STATE,
  QQB_QA_WORKER_IDLE_MIN: '15',
  ...extra,
});

function startWorker(envExtra = {}) {
  const child = spawn(PY, [path.join(TOOLS, 'qa_worker.py')], {
    env: workerEnv(envExtra),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let log = '';
  child.stdout.on('data', (d) => { log += String(d); });
  child.stderr.on('data', (d) => { log += String(d); });
  return { child, getLog: () => log };
}

let worker = null;
let autoState = null;

try {
  // 合成一张有脸型色块与细节的 PNG（避免依赖任何真实图片）
  const gen = path.join(TMP, 'make_image.py');
  fs.writeFileSync(gen, [
    'import sys',
    'from PIL import Image, ImageDraw',
    'w, h = 768, 1024',
    'im = Image.new("RGB", (w, h), (40, 80, 160))',
    'd = ImageDraw.Draw(im)',
    'for y in range(0, h, 16):',
    '    d.line((0, y, w, y), fill=(40 + y % 60, 80, 160 - y % 40), width=1)',
    'd.ellipse((250, 150, 520, 430), fill=(240, 210, 190))',
    'd.ellipse((320, 230, 360, 260), fill=(30, 30, 30))',
    'd.ellipse((420, 230, 460, 260), fill=(30, 30, 30))',
    'd.rectangle((200, 500, 570, 920), fill=(30, 30, 30))',
    'd.rectangle((210, 520, 260, 900), fill=(220, 190, 170))',
    'd.rectangle((510, 520, 560, 900), fill=(220, 190, 170))',
    'im.save(sys.argv[1])',
  ].join('\n'), 'utf8');
  execFileSync(PY, [gen, IMG], { encoding: 'utf8', timeout: 120000, windowsHide: true });

  console.log('== A. 启动常驻 worker（127.0.0.1 临时端口）');
  worker = startWorker();
  let state = await waitHealth(STATE, 30000);
  if (!state) {
    check('worker 启动并写入状态文件', () => {
      throw new Error('health 没就绪；worker 输出：' + worker.getLog().slice(-400));
    });
  } else {
    check('状态文件含 port/pid/token/startedAt/idleMs，且绑定临时端口', () => {
      for (const key of ['port', 'pid', 'token', 'startedAt', 'idleMs']) {
        ok(state[key] !== undefined && state[key] !== null, '缺少字段 ' + key);
      }
      eq(state._healthPid, state.pid, '/health 返回的 pid 应与状态文件一致');
      ok(Number.isInteger(state.port) && state.port > 0, 'port 应为正整数：' + state.port);
      ok(typeof state.token === 'string' && state.token.length >= 16, 'token 应随机且足够长');
      ok(typeof state.idleMs === 'number' && state.idleMs > 0, 'idleMs');
    });

    const badAuth = await request(state.port, '/health', 'wrong-token', {}, 'GET');
    const missingAuth = await request(state.port, '/health', '', {}, 'GET');
    const getOk = await request(state.port, '/health', state.token, {}, 'GET');
    const postOk = await request(state.port, '/health', state.token, {});
    const badPrescreen = await request(state.port, '/prescreen', 'wrong-token', { image: IMG });
    check('token 校验：错误/缺失 token 被拒绝，正确 token 的 GET/POST /health 都通过', () => {
      eq(badAuth.status, 401, '错误 token 应 401');
      eq(missingAuth.status, 401, '缺失 token 应 401');
      eq(badPrescreen.status, 401, '错误 token 调 /prescreen 应 401');
      eq(getOk.status, 200, 'GET /health');
      eq(postOk.status, 200, 'POST /health');
      eq(postOk.json?.ok, true, 'ok');
    });

    const p1 = await request(state.port, '/prescreen', state.token, {
      image: IMG, out: OUT_JPG, conf: 0.35, faces: null, hands: 0,
    });
    check('/prescreen 返回与 CLI 相同的 JSON 结构并产出标注图', () => {
      eq(p1.status, 200, 'HTTP 状态：' + p1.text.slice(0, 200));
      ok(Array.isArray(p1.json?.faces), 'faces 应为数组');
      ok(Array.isArray(p1.json?.hands), 'hands 应为数组');
      ok(Array.isArray(p1.json?.hands_weak), 'hands_weak 应为数组');
      ok(Array.isArray(p1.json?.flags), 'flags 应为数组');
      eq(p1.json?.size, [768, 1024], 'size');
      ok(path.resolve(String(p1.json?.annotated)) === path.resolve(OUT_JPG), 'annotated 路径不对');
      ok(typeof p1.json?.note === 'string' && p1.json.note.length > 0, 'note 缺失');
      ok(fs.existsSync(OUT_JPG), '标注图没生成');
    });

    const p2 = await request(state.port, '/prescreen', state.token, {
      image: IMG, out: OUT_JPG, conf: 0.35, faces: null, hands: 0,
    });
    const healthAfter = await request(state.port, '/health', state.token, {}, 'GET');
    check('第二次 /prescreen 复用缓存模型（两个 YOLO 权重只加载一次）', () => {
      eq(p2.status, 200, 'HTTP 状态');
      eq(p2.json?.size, [768, 1024], 'size');
      const models = healthAfter.json?.models || [];
      ok(models.includes('face_yolov8m.pt'), 'models 缺少 face_yolov8m.pt：' + JSON.stringify(models));
      ok(models.includes('hand_yolov8n.pt'), 'models 缺少 hand_yolov8n.pt：' + JSON.stringify(models));
      eq(models.length, 2, '不应重复缓存同名模型');
    });

    const fishResp = await request(state.port, '/fish', state.token, { image: IMG, profile: 'auto' });
    const cliFish = spawnSync(PY, [path.join(TOOLS, 'fish_check.py'), IMG, '--json'], {
      cwd: ROOT, encoding: 'utf8', timeout: 180000, windowsHide: true,
    });
    let cliJson = null;
    try { cliJson = JSON.parse(String(cliFish.stdout || '').trim())[0]; } catch { /* 让断言报错 */ }
    check('/fish 返回合法 JSON 且与 fish_check CLI 结果一致', () => {
      eq(fishResp.status, 200, 'HTTP 状态：' + fishResp.text.slice(0, 200));
      ok(fishResp.json && typeof fishResp.json.score === 'number', 'score 缺失：' + fishResp.text.slice(0, 200));
      ok(['PASS', 'RETRY'].includes(fishResp.json.verdict), 'verdict 非法：' + fishResp.json.verdict);
      eq(fishResp.json.file, path.basename(IMG), 'file');
      ok(cliJson, 'CLI fish_check 没输出 JSON：' + String(cliFish.stderr || '').slice(0, 300));
      eq(fishResp.json.score, cliJson.score, 'score 应与 CLI 一致');
      eq(fishResp.json.verdict, cliJson.verdict, 'verdict 应与 CLI 一致');
      eq(fishResp.json.size, cliJson.size, 'size 应与 CLI 一致');
    });

    const sheetResp = await request(state.port, '/sheet', state.token, {
      image: IMG, out: SHEET_JPG, hands: p1.json?.hands || [], faces: p1.json?.faces || [], handoff: false,
    });
    check('/sheet 返回结构合法（产出则文件存在）', () => {
      eq(sheetResp.status, 200, 'HTTP 状态：' + sheetResp.text.slice(0, 200));
      eq(sheetResp.json?.ok, true, 'ok');
      if (sheetResp.json?.sheet !== null) {
        ok(typeof sheetResp.json.sheet === 'string' && fs.existsSync(sheetResp.json.sheet), 'sheet 路径无效');
      }
    });

    const reuse = spawnSync(PY, [path.join(TOOLS, 'qa_worker.py')], {
      env: workerEnv(), encoding: 'utf8', timeout: 30000, windowsHide: true,
    });
    check('重复启动检测到健康 worker 直接复用（pid/port 不变）', () => {
      eq(reuse.status, 0, '退出码：' + String(reuse.stderr || '').slice(0, 300));
      const after = readState(STATE);
      eq(after?.pid, state.pid, '状态文件 pid 应保持不变');
      eq(after?.port, state.port, 'port 应保持不变');
    });

    const oldRun = spawnSync(PY, [path.join(TOOLS, 'qa.py'), '--json', '--no-prescreen', IMG], {
      cwd: ROOT, encoding: 'utf8', timeout: 180000, windowsHide: true,
      env: {
        ...workerEnv(), QQB_QA_WORKER: '0', QQB_QA_PICK: PICK_DIR,
        QQB_QA_LEDGER: LEDGER_DIR, COMFY_PY: PY,
      },
    });
    check('qa.py 在 QQB_QA_WORKER=0 下的旧路径仍工作（--no-prescreen 不写账本）', () => {
      ok([0, 1, 2].includes(oldRun.status), '退出码 ' + oldRun.status + '：' + String(oldRun.stderr || '').slice(0, 400));
      const arr = JSON.parse(String(oldRun.stdout || '').trim());
      ok(Array.isArray(arr) && arr.length === 1, '应输出单元素 JSON 数组');
      eq(arr[0].detector, 'disabled', 'detector');
      ok(!fs.existsSync(LEDGER_DIR), '未 --record 不应写账本');
    });

    const workerRun = spawnSync(PY, [path.join(TOOLS, 'qa.py'), '--json', IMG], {
      cwd: ROOT, encoding: 'utf8', timeout: 300000, windowsHide: true,
      env: {
        ...workerEnv(), QQB_QA_WORKER: '1', QQB_QA_PICK: PICK_DIR,
        QQB_QA_LEDGER: LEDGER_DIR, COMFY_PY: PY,
      },
    });
    check('qa.py 优先走 worker 完成结构预筛（detector=ok，输出在 QQB_QA_PICK）', () => {
      ok([0, 1, 2].includes(workerRun.status), '退出码 ' + workerRun.status + '：' + String(workerRun.stderr || '').slice(0, 500));
      const arr = JSON.parse(String(workerRun.stdout || '').trim());
      eq(arr.length, 1, '结果条数');
      eq(arr[0].detector, 'ok', 'detector');
      ok(typeof arr[0].faces === 'number' && arr[0].faces >= 0, 'faces');
      ok(typeof arr[0].hands === 'number' && arr[0].hands >= 0, 'hands');
      const annotatedName = fs.readdirSync(PICK_DIR).find(n => n.startsWith('prescreen_' + path.basename(IMG, '.png')) && n.endsWith('.jpg'));
      const annotated = annotatedName ? path.join(PICK_DIR, annotatedName) : '';
      ok(annotated && fs.existsSync(annotated), '预筛标注图应写到 QQB_QA_PICK 覆盖目录：' + annotated);
      ok(!fs.existsSync(LEDGER_DIR), '未 --record 不应写账本');
    });

    console.log('== B. 自动拉起 detached worker + 退出清理');
    const autoRun = spawnSync(PY, [path.join(TOOLS, 'qa.py'), '--json', IMG], {
      cwd: ROOT, encoding: 'utf8', timeout: 300000, windowsHide: true,
      env: {
        ...process.env, QQB_QA_WORKER: '1', QQB_QA_WORKER_FILE: AUTO_STATE,
        QQB_QA_WORKER_IDLE_MIN: '0.5', QQB_QA_PICK: PICK_AUTO,
        QQB_QA_LEDGER: LEDGER_DIR, COMFY_PY: PY,
      },
    });
    autoState = await waitHealth(AUTO_STATE, 20000);
    check('qa.py 默认自动拉起 detached worker，状态文件写入 QQB_QA_WORKER_FILE', () => {
      ok([0, 1, 2].includes(autoRun.status), '退出码 ' + autoRun.status + '：' + String(autoRun.stderr || '').slice(0, 500));
      const arr = JSON.parse(String(autoRun.stdout || '').trim());
      eq(arr[0].detector, 'ok', 'detector 应来自自动拉起的 worker 预筛');
      ok(autoState, '自动拉起的 worker 状态文件不存在/不健康');
      ok(autoState?.pid && autoState.pid !== state.pid, '应是与常驻 worker 不同的新进程');
    });
    if (autoState) {
      await request(autoState.port, '/shutdown', autoState.token, {});
      const gone = await waitFileGone(AUTO_STATE, 8000);
      check('自动拉起的 worker 收到 /shutdown 后退出并删除状态文件', () => {
        ok(gone, '状态文件 8 秒内未删除');
      });
    }

    console.log('== C. 空闲自动退出与状态文件清理');
    const idleWorker = startWorker({ QQB_QA_WORKER_FILE: IDLE_STATE, QQB_QA_WORKER_IDLE_MIN: '0.02' });
    const idleState = await waitHealth(IDLE_STATE, 20000);
    if (idleState) {
      const idleGone = await waitFileGone(IDLE_STATE, 12000);
      const idleExited = await waitExit(idleWorker.child, 5000);
      check('空闲超过 QQB_QA_WORKER_IDLE_MIN 自动退出并删除状态文件', () => {
        ok(idleGone, '空闲后状态文件 12 秒内未删除');
        ok(idleExited, '空闲后 worker 进程未退出');
      });
    } else {
      check('空闲退出测试的 worker 启动', () => {
        throw new Error('idle worker 没起来：' + idleWorker.getLog().slice(-300));
      });
      try { idleWorker.child.kill(); } catch { /* ignore */ }
    }

    const shut = await request(state.port, '/shutdown', state.token, {});
    const exited = await waitExit(worker.child, 8000);
    check('/shutdown 后主 worker 进程退出并删除状态文件', () => {
      eq(shut.status, 200, '/shutdown 状态');
      ok(exited, 'worker 进程 8 秒内未退出');
      ok(!fs.existsSync(STATE), '状态文件未删除');
    });
  }
} catch (error) {
  failures.push({ name: '未捕获异常', error: String(error?.stack ?? error) });
  console.log('  FAIL 未捕获异常\n       ' + String(error?.stack ?? error));
} finally {
  try {
    if (autoState?.pid) { try { process.kill(autoState.pid); } catch { /* 已退出 */ } }
  } catch { /* ignore */ }
  try { worker?.child?.kill(); } catch { /* ignore */ }
  await new Promise((r) => setTimeout(r, 300));
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* Windows 偶发占用 */ }
}

const total = passed + failures.length;
console.log('\n== 结果');
console.log(`   通过 ${passed}/${total}`);
if (failures.length) {
  console.log('   失败：');
  for (const f of failures) console.log('     - ' + f.name + '：' + f.error);
  process.exit(1);
}
console.log('   OK：worker 启动/鉴权/预筛/技术自检/模型缓存/复用/自动拉起/退出清理 全部通过。');
