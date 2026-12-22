#!/usr/bin/env node
// 离线行为回归：send-voice.mjs 发往桥接的 /api/voice/send 载荷里 volume 字段处理。
// 仅使用 Node 内置模块；把相关源码原样复制到 .dispatch-tmp 下的临时夹具目录运行，
// 用本地假桥接捕获请求。不读真实配置、不访问任何真实服务或外网、不真正发送消息。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const TMP_ROOT = path.join(ROOT, '.dispatch-tmp');
const FIXTURE_FILES = [
  ['scripts/send-voice.mjs', 'scripts/send-voice.mjs'],
  ['src/send-voice-lib.js', 'src/send-voice-lib.js'],
  ['src/ffmpeg-path.js', 'src/ffmpeg-path.js'],
  ['src/voice-core.js', 'src/voice-core.js']
];

function startBridge() {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body = null;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
      requests.push({ method: req.method, url: req.url, body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, messageId: 4242 }));
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        port,
        requests,
        close: () => new Promise((done) => server.close(() => done()))
      });
    });
  });
}

function runCli(script, args, cwd, tmpDir) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: path.dirname(process.execPath),
        SystemRoot: process.env.SystemRoot ?? process.env.SYSTEMROOT ?? '',
        TEMP: tmpDir,
        TMP: tmpDir,
        HOME: tmpDir,
        USERPROFILE: tmpDir
      }
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      reject(new Error('CLI 超时未退出'));
    }, 20000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

async function main() {
  const stamp = `${process.pid}-${Date.now()}`;
  const fixture = path.join(TMP_ROOT, `test-four-3d-${stamp}`);
  let bridge = null;
  try {
    for (const [from, to] of FIXTURE_FILES) {
      const dest = path.join(fixture, to);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(path.join(ROOT, from), dest);
    }
    // 合成夹具配置：只允许测试目标，绝不读取真实配置。
    fs.writeFileSync(path.join(fixture, 'config.json'), JSON.stringify({
      allow: { groups: ['100005'], private: ['100010'] },
      voice: { dir: 'audio' }
    }));
    const audioDir = path.join(fixture, 'audio');
    fs.mkdirSync(audioDir, { recursive: true });
    const audio = path.join(audioDir, 'sample.silk');
    // .silk 会跳过 ffprobe/ffmpeg 探测，测试不需要任何外部音视频工具。
    fs.writeFileSync(audio, Buffer.from('FAKE-SILK-OFFLINE-FIXTURE'));

    bridge = await startBridge();
    const script = path.join(fixture, 'scripts', 'send-voice.mjs');
    const baseArgs = ['send', audio, 'group:100005', '--console-port', String(bridge.port), '--no-verify'];

    async function send(extra) {
      const before = bridge.requests.length;
      const r = await runCli(script, [...baseArgs, ...extra], fixture, fixture);
      assert.equal(r.code, 0, `CLI 退出码应为 0，实际 ${r.code}；stderr=${r.stderr}`);
      assert.equal(bridge.requests.length, before + 1, '应恰好发出一次模拟桥接请求');
      const req = bridge.requests[bridge.requests.length - 1];
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/api/voice/send');
      assert.ok(req.body && typeof req.body === 'object', '请求体应为 JSON 对象');
      assert.equal(req.body.target, 'group:100005');
      assert.equal(req.body.dryRun, false);
      assert.equal(req.body.source, 'cli');
      assert.equal(req.body.verify, false);
      return req.body;
    }

    // 1) 未传 --volume：必须省略该字段，不能补成默认 1。
    const omitted = await send([]);
    assert.equal(Object.prototype.hasOwnProperty.call(omitted, 'volume'), false, '未传 --volume 时载荷不应包含 volume 字段');
    assert.equal('volume' in omitted, false);

    // 2) 显式传值（含 --volume 2 / --volume=0.5 / 显式 1）：原样保留。
    assert.equal((await send(['--volume', '2'])).volume, 2);
    assert.equal((await send(['--volume=0.5'])).volume, 0.5);
    const explicitOne = await send(['--volume', '1']);
    assert.equal(Object.prototype.hasOwnProperty.call(explicitOne, 'volume'), true);
    assert.equal(explicitOne.volume, 1);

    console.log('✅ test-four-3d：4 项离线行为断言全部通过（省略 volume / 显式 2 / 显式 0.5 / 显式 1）');
  } finally {
    if (bridge) await bridge.close();
    fs.rmSync(fixture, { recursive: true, force: true });
    // 若 .dispatch-tmp 已空且是本次创建，则顺手移除，保持工作区干净。
    try {
      if (fs.existsSync(TMP_ROOT) && fs.readdirSync(TMP_ROOT).length === 0) fs.rmdirSync(TMP_ROOT);
    } catch {}
  }
}

main().catch((error) => {
  console.error('❌ test-four-3d 失败：', error?.stack ?? error);
  process.exit(1);
});
