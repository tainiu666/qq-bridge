import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import * as voiceEnsure from '../src/voice-ensure.js';

const ref = 'state/voices/cute77/ref.wav';
const config = JSON.parse(fs.readFileSync('config.json', 'utf8'));
const sourceRef = path.join(process.cwd(), ref);
const port = new URL(config.socialV2.voice.tts.cloneUrl).port || '15080';
const ttsUrl = config.socialV2.voice.tts.cloneUrl;
const requests = [];

function isListening(targetPort) {
  return new Promise(resolve => {
    const socket = net.connect({ host: '127.0.0.1', port: Number(targetPort) });
    const finish = value => { socket.destroy(); resolve(value); };
    socket.setTimeout(500);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

async function waitUntilStopped(timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const listening = await isListening(port);
    const lease = voiceEnsure.readGpuLease();
    if (!listening && !lease?.holder) return;
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  throw new Error('语音服务未在回收期限内停止或释放租约');
}

assert.equal(fs.existsSync(sourceRef), true, '参考音存在');
assert.equal(await isListening(port), false, '测试开始前 TTS 必须处于停止状态');
assert.equal(voiceEnsure.readGpuLease()?.holder || '', '', '测试开始前 GPU 无租约');

voiceEnsure.setVoiceIdleMinutes(0.5);
const fixture = await bridgeHarness({
  files: {
    [ref]: fs.readFileSync(sourceRef),
    'state/voices/cute77/ref.txt': fs.readFileSync(path.join(path.dirname(sourceRef), 'ref.txt'), 'utf8')
  },
  config: {
    socialV2: {
      voice: {
        enabled: true,
        dir: 'audio',
        maxBytes: config.socialV2.voice.maxBytes,
        maxSeconds: config.socialV2.voice.maxSeconds,
        // 这条实机场景必须验证 GPT-SoVITS 本身；克隆失败不能静默降级成 Edge，
        // 否则后面的监听、租约与缓存断言会把备用音色误当成 GPU TTS 通过。
        tts: { ...config.socialV2.voice.tts, cloneFallback: false, idleStopMinutes: 0.5 }
      }
    }
  },
  globals: {
    ensureCloneService: voiceEnsure.ensureCloneService,
    setVoiceIdleMinutes: voiceEnsure.setVoiceIdleMinutes,
    touchVoiceService: voiceEnsure.touchVoiceService,
    async fetch(url, init = {}) {
      if (String(url) === ttsUrl) {
        requests.push({ url: String(url), body: JSON.parse(init.body || '{}') });
        return globalThis.fetch(url, init);
      }
      return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { message_id: 9001 } }) };
    }
  }
});

// bridgeHarness 的通用 files 夹具将非字符串值序列化为 JSON；音频 Buffer
// 必须在夹具创建完成后按字节复制，否则 GPT-SoVITS 会把它当成损坏的 WAV。
fs.copyFileSync(sourceRef, path.join(fixture.temp, ref));

let made;
try {
  const text = '主人，我在呢。';
  const started = Date.now();
  made = await fixture.synthesizeVoiceForV2(text);
  assert.equal(made.cached, false, '首次应真实合成');
  assert.equal(requests.length, 1, '首次只向真实 GPT-SoVITS 发一个请求');
  const audioPath = made.path;
  const hashBefore = await import('node:crypto').then(({ default: crypto }) => crypto.createHash('sha256').update(fs.readFileSync(audioPath)).digest('hex'));
  assert.equal(fs.statSync(audioPath).size > 2000, true, '合成文件非空');
  assert.equal(await isListening(port), true, '冷合成后真实服务监听');
  assert.equal(voiceEnsure.readGpuLease()?.holder, 'tts', '冷合成期间登记 TTS 租约');

  voiceEnsure.setVoiceIdleMinutes(0.5);
  voiceEnsure.touchVoiceService('qa-idle-cache-live');
  await waitUntilStopped();
  assert.equal(await isListening(port), false, '空闲回收后端口关闭');
  assert.equal(voiceEnsure.readGpuLease()?.holder || '', '', '空闲回收后租约释放');

  const cachedStarted = Date.now();
  const cached = await fixture.synthesizeVoiceForV2(text);
  const cachedMs = Date.now() - cachedStarted;
  const hashAfter = await import('node:crypto').then(({ default: crypto }) => crypto.createHash('sha256').update(fs.readFileSync(cached.path)).digest('hex'));
  assert.equal(cached.cached, true, '服务停止后同句应命中磁盘缓存');
  assert.equal(cached.path, audioPath, '缓存路径不变');
  assert.equal(hashAfter, hashBefore, '缓存音频哈希不变');
  assert.equal(requests.length, 1, '缓存命中不得产生第二次合成请求');
  assert.equal(await isListening(port), false, '缓存命中不重新启动服务');
  assert.equal(voiceEnsure.readGpuLease()?.holder || '', '', '缓存命中不重新申请 GPU 租约');

  console.log(JSON.stringify({
    cold: { cached: made.cached, ms: Date.now() - started, bytes: fs.statSync(audioPath).size, sha256: hashBefore },
    reap: { listening: false, lease: null, idleMinutes: 0.5 },
    cacheHit: { cached: cached.cached, ms: cachedMs, sameHash: hashAfter === hashBefore, ttsRequests: requests.length, listening: false, lease: null }
  }, null, 2));
} finally {
  if (await isListening(port)) await voiceEnsure.stopCloneServiceGraceful('qa-idle-cache-cleanup');
  voiceEnsure.releaseGpuLease('tts', 'qa-idle-cache-cleanup');
  voiceEnsure.cancelVoiceIdleStop();
  voiceEnsure.setVoiceIdleMinutes(2);
  await fixture.close();
}
