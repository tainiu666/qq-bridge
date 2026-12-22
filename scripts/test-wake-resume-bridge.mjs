// All sessions, files and transports belong to the offline bridge harness.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const key = 'group:456';
const file = 'state/social-v2.json';
const disk = h => JSON.parse(fs.readFileSync(path.join(h.temp, file), 'utf8'));
const row = h => disk(h).conversations[key];
const append = h => h.appendSocialV2Message(key, 'fixture', 'wake fixture', 'wake fixture', false, false, 1);

async function run(saved, fn) {
  const h = await bridgeHarness({
    config: { socialV2: { proactive: { enabled: false } } },
    files: saved ? { [file]: JSON.stringify(saved) } : {}
  });
  try {
    h.setMode('reserved2');
    return await fn(h, h.getSocialV2State(key));
  } finally { await h.close(); }
}

async function checkpoint(kind = 'batch') {
  return run(null, async (h, st) => {
    append(h);
    if (kind === 'busy') h.deferBusyWakeV2(key, st, 'atMention', 1, false, 'guest');
    else if (kind === 'limit') {
      st.wakeTimes = Array(4).fill(Date.now());
      assert.equal(await h.sendWakePromptV2(key, 'anyMessage@seq1', { forcedOwner: false }), 'queued');
    } else h.scheduleWakeV2(key, 'atMention', { seq: 1, owner: false });
    const saved = disk(h);
    const tasks = saved.conversations[key].restartWakes;
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].seq, 1);
    assert.equal(tasks[0].owner, false);
    assert.equal(tasks[0].reason, kind === 'limit' ? 'anyMessage' : 'atMention');
    if (kind !== 'busy') assert.ok(tasks[0].due > Date.now());
    tasks[0].due = Date.now() - 1;
    saved.conversations[key].wakeTimes = [];
    return saved;
  });
}

async function until(condition) {
  for (let n = 0; n < 150 && !condition(); n++) await delay(20);
  assert.ok(condition(), 'expected wake transition');
}

test('offline prompt queue survives a second restart before session creation', async () => {
  const saved = await run(null, async h => {
    append(h);
    h.setReady(false);
    assert.equal(await h.sendWakePromptV2(key, 'atMention@seq1', { forcedOwner: false }), 'queued');
    assert.equal(row(h).restartWakes[0].seq, 1);
    return disk(h);
  });
  await run(saved, async (h, st) => {
    h.socialLoopTick();
    await until(() => st.maxDeliveredSeq === 1);
    assert.equal(h.calls.prompts.length, 1);
    assert.equal(row(h).restartWakes.length, 0);
  });
});

test('withdrawal during preparation invalidates a recovered wake before RPC', async () => {
  await run(null, async (h, st) => {
    append(h);
    st.restartWakes = [{ reason: 'atMention', owner: false, seq: 1, due: Date.now() }];
    const pending = h.deliverPromptNow(key, '', {
      scope: 'guest', wakeReason: 'atMention@seq1', requireDelivery: true,
      recovery: { state: st, seq: 1, owner: false }
    });
    st.unread[0].recalled = true;
    assert.equal((await pending).skipped, true);
    assert.equal(h.calls.prompts.length, 0);
  });
});

for (const kind of ['batch', 'busy', 'limit']) {
  test(kind + ' survives restart, respects offline/pause and is delivered only once', async () => {
    const saved = await checkpoint(kind);
    const delivered = await run(saved, async (h, st) => {
      h.setReady(false);
      h.socialLoopTick();
      h.setReady(true);
      h.socialV2.paused = true;
      h.socialLoopTick();
      assert.equal(h.calls.prompts.length, 0);
      assert.equal(st.restartWakes.length, 1);
      h.socialV2.paused = false;
      const accept = h.api.sessions.prompt;
      h.api.sessions.prompt = async args => {
        assert.equal(row(h).restartWakes.length, 0, 'claim before RPC');
        return accept(args);
      };
      for (let i = 0; i < 4; i++) h.socialLoopTick();
      await until(() => h.calls.prompts.length && st.maxDeliveredSeq === 1);
      assert.equal(h.calls.prompts.length, 1);
      assert.match(h.calls.prompts[0].content[0].text, /wake fixture/);
      return disk(h);
    });
    await run(delivered, async (h, st) => {
      assert.equal(st.restartWakes.length, 0);
      assert.equal(st.maxDeliveredSeq, 1);
      h.socialLoopTick();
      await delay(30);
      assert.equal(h.calls.prompts.length, 0);
    });
  });
}

test('old unread alone, recalled or displayed items never start recovery', async () => {
  for (const mode of ['old', 'recalled', 'seen']) {
    const saved = await checkpoint();
    const v = saved.conversations[key];
    if (mode === 'old') delete v.restartWakes;
    if (mode === 'recalled') v.unread[0].recalled = true;
    if (mode === 'seen') v.modelSeenSeqs = [1];
    await run(saved, async (h, st) => {
      h.socialLoopTick();
      await delay(30);
      assert.equal(st.restartWakes.length, 0);
      assert.equal(h.calls.prompts.length, 0);
    });
  }
});

test('explicit rejection backs off, an ambiguous RPC is not replayed', async () => {
  for (const unknown of [false, true]) {
    const saved = await checkpoint();
    const v = saved.conversations[key];
    v.unread.push({ ...v.unread[0], seq: 2, messageId: 'second', text: 'another message' });
    v.lastUnreadSeq = 2;
    v.restartWakes.push({ ...v.restartWakes[0], reason: 'anyMessage', seq: 2 });
    await run(saved, async (h, st) => {
      let attempts = 0;
      h.api.sessions.prompt = async () => {
        attempts++;
        if (unknown) throw new Error('fixture: receipt unavailable');
        return { result: { ok: false, error: { code: 'fixture', message: 'rejected' } } };
      };
      h.socialLoopTick();
      await until(() => attempts === 1);
      await delay(30);
      h.socialLoopTick();
      await delay(30);
      assert.equal(attempts, 1);
      assert.equal(row(h).restartWakes.length, unknown ? 0 : 2);
      if (!unknown) assert.ok(st.restartWakes[0].due > Date.now());
    });
  }
});
