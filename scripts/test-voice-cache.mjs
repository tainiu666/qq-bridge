import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { bridgeHarness } from './audit-bridge-harness.mjs';

test('语音缓存命中不占 GPU，损坏、短音频和换参考音会重合成', async context => {
  const ref = 'state/voices/cute77/ref.wav';
  const localUrl = 'http://127.0.0.1:15080/tts';
  const events = [];
  const fixture = await bridgeHarness({
    files: { [ref]: Buffer.alloc(12000) },
    config: { socialV2: { voice: { enabled: true, dir: 'audio', tts: {
      enabled: true, engine: 'clone', cloneRef: ref, cloneUrl: localUrl, cloneFallback: false,
      cloneBright: false, idleStopMinutes: 3, review: { asrCoverage: false },
    } } } },
    globals: {
      setVoiceIdleMinutes(minutes) { events.push(['idle', minutes]); },
      armVoiceIdleStop() { events.push('arm'); },
      touchVoiceService() { events.push('touch'); },
      async ensureCloneService(config, options) { events.push(['ensure', options.onlyIfRunning]); },
      async fetch(url) {
        assert.equal(url, localUrl);
        events.push('fetch');
        return new Response(Buffer.alloc(65536, 23));
      },
      trimVoiceSilence: () => ({ trimmed: false }),
      reviewVoiceAudio: async () => ({ ok: true, score: 99, metrics: { chars: 7, speech: 2 } }),
      probeReference: file => ({ ok: true, duration: fs.statSync(file).size > 5000 ? 2 : 0.2 }),
    },
  });
  context.after(() => fixture.close());
  const speak = () => fixture.synthesizeVoiceForV2('收到，我马上就来。');
  await assert.rejects(fixture.synthesizeVoiceForV2('   '), /不能为空/);
  assert.equal(events.length, 0);
  const made = await speak();
  assert.equal(made.cached, false);
  assert.deepEqual(events.splice(0), [['idle', 3], ['ensure', false], 'fetch', 'touch']);
  const cached = await speak();
  assert.equal(cached.cached, true);
  assert.equal(cached.path, made.path);
  assert.deepEqual(events, []);
  for (const bytes of [3500, 16]) {
    fs.truncateSync(made.path, bytes);
    assert.equal((await speak()).cached, false);
  }
  fs.appendFileSync(path.join(fixture.temp, ref), 'changed');
  const changed = await speak();
  assert.equal(changed.cached, false);
  assert.notEqual(changed.path, made.path);
  assert.equal(events.filter(entry => entry === 'fetch').length, 3);
  assert.equal(fixture.calls.sent.length, 0);
});
