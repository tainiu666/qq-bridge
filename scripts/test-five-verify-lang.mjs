import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyLearnedReference } from '../src/voice-clone.js';
import { VERIFY_TEXTS, VERIFY_TEXTS_JA } from '../src/voice-quality.js';

const REPO = fileURLToPath(new URL('..', import.meta.url));

async function runCase(prompt, expectedLang, expectedText) {
  const tmpRoot = path.join(REPO, '.dispatch-tmp');
  fs.mkdirSync(tmpRoot, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(tmpRoot, 'voice-verify-lang-'));
  const oldFetch = globalThis.fetch;
  try {
    const refPath = path.join(tmp, 'ref.wav');
    fs.writeFileSync(refPath, Buffer.alloc(4096));
    fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify({
      socialV2: { voice: { tts: {
        cloneUrl: 'http://stub.invalid/tts',
        review: { learnVerify: true, verifyAttempts: 1, minSpeakerSim: 0.5 }
      } } }
    }));
    const bodies = [];
    const reviews = [];
    globalThis.fetch = async (url, init) => {
      bodies.push(JSON.parse(String(init.body)));
      return new Response(new Uint8Array(2048), { status: 200 });
    };
    await verifyLearnedReference(tmp, {
      refPath,
      promptText: prompt,
      workDir: path.join(tmp, 'work'),
      onLog: () => {},
      transcribe: async () => { throw new Error('review 已失败，不应调用转写'); },
      deps: {
        trimAudio: async () => {},
        reviewAudio: async (file, opts) => {
          reviews.push(opts.lang);
          return { ok: false, verdict: 'stub', summary: 'stub', score: 0 };
        }
      }
    });
    assert.equal(bodies.length, 1);
    assert.equal(bodies[0].text_lang, expectedLang);
    assert.equal(bodies[0].prompt_lang, expectedLang);
    assert.equal(bodies[0].text, expectedText);
    assert.deepEqual(reviews, [expectedLang]);
  } finally {
    globalThis.fetch = oldFetch;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test('日语参考验收：首验与音频自检均为 ja', async () => {
  await runCase('今日はちょっと風が強いから、窓を閉めておいたよ。', 'ja', VERIFY_TEXTS_JA[0]);
});

test('中文参考验收：首验与音频自检均为 zh', async () => {
  await runCase('今天风有点大，我把窗户关上了。', 'zh', VERIFY_TEXTS[0]);
});
