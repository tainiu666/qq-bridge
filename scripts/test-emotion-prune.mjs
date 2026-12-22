import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatPruneReport, pruneEmotionStore, runEmotionPrune } from './emotion-prune.mjs';
import { normalizeEmotionConfig, normalizeEmotionStore } from '../src/emotion.js';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(SCRIPT_DIR, '..');
const CFG = normalizeEmotionConfig({}, { threshold: 3, strongThreshold: 6, decayDays: 7 });
const CONV = 'group:prune-fixture';
const NOW = Date.UTC(2026, 9, 26, 12, 0, 0);
const DAY = 86400000;

function fixtureStore(users) {
  const normalized = {};
  for (const [id, row] of Object.entries(users)) {
    normalized[`${CONV}::${id}`] = {
      convKey: CONV,
      userId: id,
      name: row.name,
      score: row.score ?? 0,
      affinity: row.affinity ?? 0,
      lastAt: row.lastAt ?? NOW,
      firstAt: row.lastAt ?? NOW,
      strikes: row.strikes ?? []
    };
  }
  return normalizeEmotionStore({
    convs: { [CONV]: { moodAt: NOW, lastMessageAt: NOW, lastIncomingAt: NOW } },
    users: normalized
  });
}

test('prune 不拿 strike 重算 live score，也不复活已原谅的人；好感原样保留', () => {
  const store = fixtureStore({
    '111': {
      name: '已经原谅的人', score: 0, affinity: 0,
      strikes: [{ weight: 2, text: 'secret-forgiven-a' }, { weight: 2, text: 'secret-forgiven-b' }]
    },
    '222': {
      name: '只剩好感的人', score: 0, affinity: 40,
      strikes: [{ weight: 2, text: 'secret-warm-strike' }]
    },
    '333': {
      name: '活分数的人', score: 4, affinity: 0,
      strikes: [{ weight: 2, text: 'secret-live-a' }, { weight: 2, text: 'secret-live-b' }, { weight: 2, text: 'secret-live-c' }]
    },
    '444': { name: '好感不够格', score: 0, affinity: 2 },
    '555': { name: '又有账又有好感', score: 4, affinity: -10 },
    '666': { name: '过期记仇', score: 4, affinity: 0, lastAt: NOW - 30 * DAY },
    '777': { name: '过期但好感还在', score: 0, affinity: 20, lastAt: NOW - 30 * DAY }
  });
  const beforeLastAt = Object.fromEntries(Object.entries(store.users).map(([k, u]) => [k, u.lastAt]));
  const summary = pruneEmotionStore(store, CFG, NOW);

  assert.equal(store.users[`${CONV}::111`], undefined, 'score=0 且没有好感的旧账应删掉，而不是从 strike 复活');
  assert.equal(store.users[`${CONV}::222`]?.score, 0, '只剩好感的人必须保留 score=0，不能被 strike 重算');
  assert.equal(store.users[`${CONV}::222`]?.affinity, 40, 'live affinity 必须原样保留');
  assert.equal(store.users[`${CONV}::222`]?.strikes.length, 1, 'strike 只是证据，不在 prune 里改动');
  assert.equal(store.users[`${CONV}::333`]?.score, 4, '活分数是权威值，不许按 Σstrike 重算成 6');
  assert.equal(store.users[`${CONV}::333`]?.strikes.length, 3);
  assert.equal(store.users[`${CONV}::444`], undefined, '好感不到展示阈值、又没有账的行应删掉');
  assert.equal(store.users[`${CONV}::555`]?.score, 4);
  assert.equal(store.users[`${CONV}::555`]?.affinity, -10);
  assert.equal(store.users[`${CONV}::666`], undefined, '有效记仇已经衰减到 1 分以下，应删行');
  assert.equal(store.users[`${CONV}::777`]?.affinity, 20, '有效好感还在的人不能被误删');
  assert.equal(summary.droppedUsers, 3);
  for (const [key, entry] of Object.entries(store.users)) {
    assert.equal(entry.lastAt, beforeLastAt[key], 'prune 不许刷新 lastAt / 记仇衰减时钟：' + key);
  }

  const report = formatPruneReport(summary);
  assert.ok(report.includes('只剩好感的人'));
  assert.ok(!report.includes('secret-forgiven'), '干跑摘要不许回显聊天原文');
  assert.ok(!report.includes('secret-warm-strike'), '干跑摘要不许回显 strike 原文');
});

test('prune 的记仇衰减看 scoreAt；老记录没有 scoreAt 时回落 lastAt', () => {
  const store = normalizeEmotionStore({
    convs: { [CONV]: { moodAt: NOW, lastMessageAt: NOW, lastIncomingAt: NOW } },
    users: {
      [`${CONV}::901`]: {
        convKey: CONV, userId: '901', name: '新档', score: 4, affinity: 0,
        scoreAt: NOW - 30 * DAY, lastAt: NOW
      },
      [`${CONV}::902`]: {
        convKey: CONV, userId: '902', name: '老档', score: 4, affinity: 0,
        lastAt: NOW - 30 * DAY
      }
    }
  });
  pruneEmotionStore(store, CFG, NOW);
  assert.equal(store.users[`${CONV}::901`], undefined, 'scoreAt 已过期就该清，不能看被好感刷新的 lastAt');
  assert.equal(store.users[`${CONV}::902`], undefined, '老档用 lastAt 兜底同样会过期');
});

test('prune 默认干跑；只有显式 --apply 才在隔离 fixture 里安全写回并留备份', () => {
  const tmpRoot = path.join(ROOT, '.tmp');
  fs.mkdirSync(tmpRoot, { recursive: true });
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'emotion-prune-'));
  try {
    const stateDir = path.join(dir, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    const file = path.join(stateDir, 'emotion.json');
    const configFile = path.join(dir, 'config.json');
    const seed = {
      version: 2,
      convs: { [CONV]: { moodAt: NOW, lastMessageAt: NOW, lastIncomingAt: NOW } },
      users: {
        [`${CONV}::111`]: {
          convKey: CONV, userId: '111', name: '已原谅', score: 0, affinity: 0,
          lastAt: NOW, strikes: [{ weight: 2, text: 'secret-dry-run-text' }]
        },
        [`${CONV}::222`]: {
          convKey: CONV, userId: '222', name: '好感还在', score: 0, affinity: 40, lastAt: NOW
        },
        [`${CONV}::333`]: {
          convKey: CONV, userId: '333', name: '活分数', score: 4, affinity: 0,
          lastAt: NOW, strikes: [{ weight: 2, text: 'a' }, { weight: 2, text: 'b' }, { weight: 2, text: 'c' }]
        }
      }
    };
    fs.writeFileSync(file, JSON.stringify(seed, null, 2));
    fs.writeFileSync(configFile, JSON.stringify({
      socialV2: { emotion: {}, attitude: { threshold: 3, strongThreshold: 6, decayDays: 7 } }
    }));
    const original = fs.readFileSync(file, 'utf8');

    const dry = runEmotionPrune({ file, configFile, nowMs: NOW });
    assert.equal(dry.changed, true);
    assert.equal(dry.wrote, false);
    assert.equal(fs.readFileSync(file, 'utf8'), original, '干跑绝不能动文件');
    assert.equal(fs.readdirSync(stateDir).filter((n) => n.includes('.bak-')).length, 0);

    const applied = runEmotionPrune({ file, configFile, apply: true, nowMs: NOW });
    assert.equal(applied.wrote, true);
    const backups = fs.readdirSync(stateDir).filter((n) => n.startsWith('emotion.json.bak-'));
    assert.equal(backups.length, 1);
    assert.match(backups[0], /^emotion\.json\.bak-\d{8}-\d{4}(?:-\d+)?$/);
    assert.equal(fs.readFileSync(path.join(stateDir, backups[0]), 'utf8'), original, '备份必须是写回前的原文件');

    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(saved.users[`${CONV}::111`], undefined, '默认干跑后再显式 apply：该删的删，凭证据不复活');
    assert.equal(saved.users[`${CONV}::222`]?.score, 0, 'write 后 score 也不许被 strike 重算');
    assert.equal(saved.users[`${CONV}::222`]?.affinity, 40);
    assert.equal(saved.users[`${CONV}::333`]?.score, 4, 'write 后 live score 仍是 4');

    const again = runEmotionPrune({ file, configFile, apply: true, nowMs: NOW });
    assert.equal(again.changed, false);
    assert.equal(again.wrote, false);
    assert.equal(fs.readdirSync(stateDir).filter((n) => n.startsWith('emotion.json.bak-')).length, 1, '没变化不该重复备份');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
