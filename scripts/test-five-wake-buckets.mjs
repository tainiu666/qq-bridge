// 纯离线回归：group-state 的定向唤醒桶持久化、重启恢复、独立清理。
// 不读写真实配置/状态，不联网，不启动服务。
import assert from 'node:assert/strict';
import { createGroupState, normalizeWakeTimesV2 } from '../src/group-state.js';

const NOW = new Date(2026, 5, 15, 12, 0, 0).getTime();
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const KEY1 = 'group:10001';
const KEY2 = 'group:10002';
const FILE = '/virtual/state/social-v2.json';

function makeEnv(raw) {
  let diskText = raw == null ? null : JSON.stringify(raw);
  const fakeFs = {
    statSync() {
      if (diskText == null) { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; }
      return { size: diskText.length, mtimeMs: 100 };
    },
    readFileSync() {
      if (diskText == null) { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; }
      return diskText;
    }
  };
  const deps = {
    cfg: { socialV2: {} },
    fs: fakeFs,
    SOCIAL_V2_FILE: FILE,
    atomicWriteTextSynced(file, text) { assert.equal(file, FILE); diskText = text; },
    rememberAgentToken() {},
    log() {},
    canonicalV2Key(key) { return /^(group|private):\d+$/.test(key) ? key : null; },
    baseKeyOfConv(key) { return String(key).split('#')[0]; },
    configWakeConfigForV2() { return null; },
    scheduleProactiveCheckV2() {},
    setupSleepTimerV2() {},
    clearTimeout() {}
  };
  const api = createGroupState(deps);
  return { api, get disk() { return diskText; } };
}

let pass = 0;
function ok(cond, name) { assert.ok(cond, name); pass += 1; console.log('✅ ' + name); }
function eq(a, b, name) { assert.deepEqual(a, b, name); pass += 1; console.log('✅ ' + name); }

const realNow = Date.now;
Date.now = () => NOW;
try {
  eq(normalizeWakeTimesV2([String(NOW-10), NOW-20, 20, -1, NaN, NOW + 1, NOW - 2 * HOUR, null], NOW), [NOW-20, NOW-10],
    '清洗：只留 1 小时内有效时间戳并升序排列');

  // 1) 新会话两桶独立存在
  {
    const env = makeEnv(null);
    const st = env.api.getSocialV2State(KEY1);
    eq(st.wakeTimes, [], '新状态普通桶为空');
    eq(st.directedWakeTimes, [], '新状态定向桶为空');
    ok(st.wakeTimes !== st.directedWakeTimes, '两桶不是同一个数组');
    st.wakeTimes.push(NOW - 5 * MIN);
    st.directedWakeTimes.push(NOW - 2 * MIN);
    env.api.saveSocialV2State();
    const saved = JSON.parse(env.disk).conversations[KEY1];
    eq(saved.wakeTimes, [NOW - 5 * MIN], '落盘保留普通桶');
    eq(saved.directedWakeTimes, [NOW - 2 * MIN], '落盘保留定向桶');
  }

  // 2) 重启恢复：两桶各自恢复；旧文件缺定向桶回落空数组；脏/过期数据被清洗
  {
    const raw = {
      paused: false,
      conversations: {
        [KEY1]: {
          wakeConfig: {},
          wakeTimes: [NOW - 30 * MIN, NOW - 2 * HOUR, 'bad', NOW + 5 * MIN],
          directedWakeTimes: [NOW - 10 * MIN, NOW - 10 * MIN - 5000, NOW - 2 * HOUR, null, 'x', NOW + 5000],
          recentMessages: [], unread: []
        },
        [KEY2]: {
          wakeConfig: {},
          wakeTimes: [NOW - 15 * MIN],
          recentMessages: [], unread: []
        }
      }
    };
    const env = makeEnv(raw);
    env.api.loadSocialV2State();
    const s1 = env.api.socialV2.conversations.get(KEY1);
    eq(s1.wakeTimes, [NOW - 30 * MIN], '重启后普通桶保留 1 小时内历史并清洗脏值');
    eq(s1.directedWakeTimes, [NOW - 10 * MIN - 5000, NOW - 10 * MIN], '重启后定向桶保留历史并清洗脏值');
    ok(s1.wakeTimes !== s1.directedWakeTimes, '重启后两桶仍相互独立');
    const s2 = env.api.socialV2.conversations.get(KEY2);
    eq(s2.wakeTimes, [NOW - 15 * MIN], '旧文件缺定向桶不影响普通桶');
    eq(s2.directedWakeTimes, [], '旧文件缺定向桶回落为空数组');

    env.api.saveSocialV2State();
    const env2 = makeEnv(JSON.parse(env.disk));
    env2.api.loadSocialV2State();
    const r1 = env2.api.socialV2.conversations.get(KEY1);
    eq(r1.directedWakeTimes, s1.directedWakeTimes, '再次重启后定向桶历史不丢');
    eq(r1.wakeTimes, s1.wakeTimes, '再次重启后普通桶历史不丢');
  }

  // 3) 落盘清理互不影响：定向桶超限/脏值清理时，普通桶原样保留
  {
    const env = makeEnv(null);
    const st = env.api.getSocialV2State(KEY1);
    st.wakeTimes = [NOW - 10 * MIN];
    st.directedWakeTimes = Array.from({ length: 205 }, (_, i) => NOW - 1000 * (i + 1));
    st.directedWakeTimes.push(NOW + 1000, NOW - 2 * HOUR, 'bad', null);
    env.api.saveSocialV2State();
    const saved = JSON.parse(env.disk).conversations[KEY1];
    eq(saved.wakeTimes, [NOW - 10 * MIN], '定向桶清理不影响普通桶内容');
    eq(saved.directedWakeTimes.length, 200, '定向桶落盘封顶 200 条');
    ok(saved.directedWakeTimes.every((t) => typeof t === 'number' && t <= NOW && NOW - t < HOUR),
      '定向桶落盘不含非法/未来/过期记录');
    ok(saved.directedWakeTimes[0] < saved.directedWakeTimes[saved.directedWakeTimes.length - 1],
      '定向桶按时间升序，保留最近记录');
    eq(st.directedWakeTimes.length, 209, '落盘清洗不修改运行态数组');
    eq(st.wakeTimes, [NOW - 10 * MIN], '落盘清洗不修改运行态普通桶');
  }
} finally {
  Date.now = realNow;
}

console.log('\n全部通过：' + pass + ' 项');
