// 阶段 2 拆分模块的行为级离线回归：直接 import 新模块，不读 bridge.js 源码、不碰真实配置/状态。
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBridgeConfig } from '../src/bridge-config.js';
import { createBridgeRuntime } from '../src/bridge-runtime.js';
import { createBridgeEmotionStore } from '../src/emotion/bridge-store.js';
import { createBridgeRoles } from '../src/bridge-role.js';
import { createBridgeToolLog } from '../src/bridge-tool-log.js';
import { createBridgeInitialPrompts } from '../src/bridge-initial-prompts.js';
import { createBridgeSegments } from '../src/bridge-segments.js';
import { siteProfileKeyV2, browseBackendForV2 } from '../src/bridge-profile.js';
import { createBridgeSupport } from '../src/bridge-support.js';
import { createMediaCacheCleanup } from '../src/media/cache-cleanup.js';
import { createDshModelDefaults } from '../src/dsh-model-defaults.js';
import { canonicalV2Key } from '../src/bridge-keys.js';
import { readJsonSafe, atomicWriteJson } from '../src/config-store.js';
import { createCappedLogger, localClock } from '../src/bridge-log.js';
import { redactSensitiveText } from '../src/agent-tokens.js';
import { truncateText } from '../src/md-to-plain.js';
import { sanitizeRoleName } from '../src/role-store.js';
import { buildRoleHintText } from '../src/role-card.js';
import { readEmotionFile, writeWithBackup } from '../src/emotion/storage.js';
import {
  emptyEmotionStore, normalizeEmotionStore, migrateAttitudeStore, normalizeEmotionConfig,
  observe, formatEmotionPrompt,
} from '../src/emotion.js';
import { ownerIntervention } from '../src/attitude.js';
import { createEmotionReplay } from '../src/emotion-replay.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-bridge-modules-'));
let passed = 0;
const check = async (name, fn) => {
  try { await fn(); passed++; console.log('PASS', name); }
  catch (e) { console.error('FAIL', name, '—', e?.stack ?? e); process.exitCode = 1; }
};

try {
  const stateDir = path.join(tmp, 'state');
  fs.mkdirSync(stateDir, { recursive: true });

  await check('bridge-config：模式归一、快照 hash、默认配置与持久化', () => {
    const configFile = path.join(tmp, 'config.json');
    const initial = { consolePort: 0, allow: { groups: ['123'] }, deny: {}, dsh: { model: 'deepseek-flash' }, socialV2: { send: { maxSendPerMinute: 3 } } };
    fs.writeFileSync(configFile, '\uFEFF' + JSON.stringify(initial));
    const api = createBridgeConfig({ root: tmp, stateDir, log: () => {} });
    assert.equal(api.normalizeModeInput('simulation'), 'reserved2');
    assert.equal(api.normalizeModeInput('bad'), null);
    assert.equal(api.settingFromDshNamespace({ user: { mode: 'chat' }, value: { mode: 'reserved2' } }, 'mode'), 'chat');
    assert.equal(api.settingFromDshNamespace({ value: { mode: 'reserved2' } }, 'mode'), 'reserved2');
    const snapshot = api.readConfigSnapshot(configFile);
    assert.equal(snapshot.config.consolePort, 0);
    assert.equal(snapshot.revision, crypto.createHash('sha256').update(fs.readFileSync(configFile)).digest('hex').slice(0, 16));
    const loaded = api.loadConfig(snapshot.config, { startup: false });
    assert.equal(loaded.consolePort, 0);
    assert.equal(loaded.socialV2.send.maxSendPerMinute, 3);
    assert.equal(loaded.socialV2.send.maxSendPerHour, 60);
    assert.equal(api.deepMergeDefaults({ a: { b: 1 } }, { a: null, c: 2 }).a.b, 1);
    assert.equal(api.normalizeOwnerQQ('10001'), 10001);
    assert.equal(api.ignoredSender('9', { ownerQQ: 1, ignore: { sendQQ: ['9'] } }), true);
    api.persistConfigSettings((file) => { file.demo = 1; }, 'test');
    assert.equal(JSON.parse(fs.readFileSync(configFile, 'utf8')).demo, 1);
    api.setRoleInjectMaxChars(1234);
    assert.equal(api.getRoleInjectMaxChars(), 1234);
  });

  await check('bridge-runtime：锁读写/释放与重启文件', () => {
    const proc = { pid: 43210, platform: process.platform, execPath: 'node', kill: () => {}, exit: (code) => { throw new Error('exit ' + code); } };
    const rt = createBridgeRuntime({
      root: tmp, stateDir, fs, path, processRef: proc, execFile: () => {},
      execFileSync: () => { throw new Error('not registered'); }, readJsonSafe, atomicWriteJson, log: () => {},
      setTimeoutFn: (fn) => { return { unref() {} }; },
    });
    rt.acquireLock();
    const rec = rt.readLockRecord();
    assert.equal(rec.pid, proc.pid);
    assert.equal(rt.restartTaskRegistered(), false);
    rt.writeRestartLaunch({ attempt: 1, ok: true });
    assert.equal(JSON.parse(fs.readFileSync(rt.RESTART_LAUNCH_FILE, 'utf8')).ok, true);
    rt.releaseLock();
    assert.equal(fs.existsSync(rt.LOCK_FILE), false);
  });

  await check('emotion store：保存/读取与只读降级', () => {
    const emotionFile = path.join(stateDir, 'emotion.json');
    const make = () => createBridgeEmotionStore({
      stateDir, emotionFile, attitudeFile: path.join(stateDir, 'attitude.json'), fs, atomicWriteJson,
      readEmotionFile, writeWithBackup, normalizeEmotionStore, emptyEmotionStore, migrateAttitudeStore,
      normalizeEmotionConfig, createEmotionReplay, observe, ownerIntervention, formatEmotionPrompt,
      log: () => {}, setTimeoutFn: () => ({ unref() {} }), clearTimeoutFn: () => {},
    });
    const er = make();
    er.emotionStore.convs = er.emotionStore.convs || {};
    er.saveEmotionStore();
    assert.equal(er.flushEmotionStore(), true);
    assert.equal(fs.existsSync(emotionFile), true);
    assert.equal(er.emotionCfgOf({ ownerQQ: 9 }).ownerQQ, 9);
    fs.writeFileSync(emotionFile, '{bad json');
    const broken = make();
    assert.equal(broken.emotionWritable, false);
    assert.equal(broken.flushEmotionStore(), false);
    assert.equal(fs.readFileSync(emotionFile, 'utf8'), '{bad json');
  });

  await check('bridge-role：角色卡读取、切换提示与注入节奏', () => {
    const rolesDir = path.join(stateDir, 'roles');
    fs.mkdirSync(rolesDir, { recursive: true });
    fs.writeFileSync(path.join(rolesDir, '测试人格.md'), '# 测试\n\n- 称呼：宝宝。\n');
    fs.writeFileSync(path.join(stateDir, 'current-role.json'), JSON.stringify({ role: '测试人格', mode: 'active' }));
    const roleState = { role: '测试人格', mode: 'active' };
    const cfg = { role: { injectEveryNWakes: 2, injectDedupeWindowMs: 0 }, socialV2: { role: { scopeInGroup: false } } };
    const roles = createBridgeRoles({
      rolesDir, stateDir, fs, path, cfg, readJsonSafe, atomicWriteJson,
      readRoleState: () => roleState, sanitizeRoleName, buildRoleHintText,
      personaCapsule: (s, n) => String(s).slice(0, n), getRoleInjectMaxChars: () => 4000,
      getSocialV2State: () => ({ recentMessages: [] }), getSessionId: () => 's1',
    });
    assert.match(roles.roleRawContent(), /称呼：宝宝/);
    assert.match(roles.roleHintForMode('v2'), /宝宝/);
    const first = roles.roleForWake('private:1');
    assert.equal(first.full, true);
    const second = roles.roleForWake('private:1');
    assert.equal(second.full, false);
    assert.equal(roles.roleSwitchNotice('private:1', '小鲸鱼'), '');
    assert.match(roles.roleSwitchNotice('private:1', '测试人格'), /人格已切换/);
    assert.equal(fs.existsSync(path.join(stateDir, 'role-injected.json')), true);
    assert.equal(roles.GUEST_ROLE_NAME, '小鲸鱼');
  });

  await check('bridge-tool-log：反馈/工具日志与参数脱敏', () => {
    const feedbackFile = path.join(stateDir, 'feedback.json');
    const toolLogFile = path.join(stateDir, 'tool-calls.jsonl');
    const observed = [];
    const api = createBridgeToolLog({
      stateDir, fs, feedbackFile, toolLogFile, readJsonSafe, atomicWriteJson,
      createCappedLogger, createDrawRouting: () => ({ observe: (e) => observed.push(e) }),
      redactSensitiveText, truncateText, log: () => {},
    });
    api.appendFeedbackEntry({ message: 'hello' });
    assert.equal(api.readFeedbackEntries().length, 1);
    api.appendToolLog({ name: 'demo', args: JSON.stringify({ token: 'topsecret', ok: 1 }), error: 'secret-error' });
    const rows = api.readToolLog();
    assert.equal(rows.length, 1);
    assert.equal(observed.length, 1);
    assert.equal(String(rows[0].args).includes('topsecret'), false);
    assert.match(String(rows[0].args), /\*\*\*/);
    const sanitized = api.sanitizeToolArgs(JSON.stringify(JSON.stringify({ authorization: 'abc', x: 1 })));
    assert.equal(String(sanitized).includes('abc'), false);
    assert.match(String(sanitized), /"x":1/);
  });

  await check('initial-prompts：读写、上限、删除与损坏只读', () => {
    const pdir = path.join(tmp, 'ip');
    fs.mkdirSync(pdir, { recursive: true });
    const cfg = { socialV2: { initialPromptMaxChars: 12 } };
    const make = () => createBridgeInitialPrompts({
      stateDir: pdir, cfg, fs, path, log: () => {}, atomicWriteJson, canonicalV2Key, truncateText,
    });
    const ip = make();
    assert.equal(ip.initialPromptMaxChars(), 100);
    ip.loadInitialPrompts();
    assert.equal(ip.setInitialPrompt('group:0456', 'abc').ok, true);
    assert.equal(ip.getInitialPrompt('group:456').text, 'abc');
    assert.equal(ip.setInitialPrompt('group:456', 'x'.repeat(101)).ok, false);
    assert.match(ip.formatInitialPromptV2('group:456'), /群聊环境/);
    assert.equal(ip.setInitialPrompt('group:456', '').deleted, true);
    fs.writeFileSync(path.join(pdir, 'initial-prompts.json'), '{bad');
    const broken = make();
    broken.loadInitialPrompts();
    assert.equal(broken.initialPromptsWritable, false);
    assert.equal(broken.setInitialPrompt('group:456', 'abc').statusCode, 500);
  });

  await check('bridge-segments：消息段转文本与语音转写', async () => {
    const root2 = path.join(tmp, 'seg');
    fs.mkdirSync(path.join(root2, 'state'), { recursive: true });
    fs.writeFileSync(path.join(root2, 'config.json'), JSON.stringify({ socialV2: { voice: { listen: { enabled: true, lang: 'ja' } } } }));
    const api = createBridgeSegments({
      root: root2, path, log: () => {},
      readJsonSafe,
      listenRecord: async (root, data, opts) => { assert.equal(root, root2); assert.equal(opts.lang, 'ja'); return { ok: true, text: 'こんにちは' }; },
      renderVoiceLine: (res) => `[语音:${res.text}]`,
      parseShareCard: () => ({ title: '卡片标题', desc: 'desc', url: 'https://example.com' }),
      forwardIdFromData: () => 'fwd1',
    });
    const text = await api.segmentsToText([
      { type: 'text', data: { text: 'hi' } },
      { type: 'at', data: { qq: 'all' } },
      { type: 'face', data: { id: 1 } },
      { type: 'mface', data: { summary: '开心' } },
      { type: 'image', data: {} },
      { type: 'record', data: { file: 'a.amr' } },
      { type: 'ark', data: { data: '{}' } },
      { type: 'markdown', data: { content: '**md**' } },
      { type: 'forward', data: {} },
    ]);
    assert.match(text, /^hi@全体成员\[表情1\]\[表情:开心\]\[图片\]\[语音:こんにちは\]\[卡片:卡片标题｜desc｜链接:https:\/\/example\.com\]\*\*md\*\*\[转发消息 id=fwd1\]$/);
  });

  await check('bridge-profile：站点 profile 与浏览后端选择', () => {
    assert.equal(siteProfileKeyV2('https://v.douyin.com/x'), 'douyin');
    assert.equal(siteProfileKeyV2('https://x.com/a/status/1'), 'X');
    assert.equal(siteProfileKeyV2('https://zhihu.com/question/1'), 'zhihu');
    assert.equal(siteProfileKeyV2('https://example.com'), 'web');
    assert.equal(browseBackendForV2('https://x.com/a', { socialV2: { browse: { backend: 'ego' } } }), 'native');
    assert.equal(browseBackendForV2('https://douyin.com/a', { socialV2: { browse: { backend: 'ego' } } }), 'ego');
    assert.equal(browseBackendForV2('https://douyin.com/a', { socialV2: { browse: { backend: 'mixed', egoHosts: ['x.com'] } } }), 'native');
  });

  await check('bridge-support 与 media-cache-cleanup：角色状态/活动日志/缓存清理', () => {
    const supState = path.join(tmp, 'sup');
    fs.mkdirSync(supState, { recursive: true });
    const support = createBridgeSupport({
      stateDir: supState, fs, path, readJsonSafe, atomicWriteJson,
      createCappedLogger, localClock, redactSensitiveText, now: () => 1700000000000,
    });
    support.writeRoleState('测试人格', 'active');
    assert.equal(support.readRoleState().role, '测试人格');
    support.appendActivity('hello\nworld');
    assert.match(fs.readFileSync(path.join(supState, 'qq-activity.log'), 'utf8'), /hello world/);
    fs.writeFileSync(path.join(supState, 'fish-identity.json'), JSON.stringify({ cn: { oneLine: '蓝鱼' } }));
    assert.equal(support.fishIdentity().cn.oneLine, '蓝鱼');
    fs.writeFileSync(path.join(supState, 'fish-identity.json'), JSON.stringify({ cn: { oneLine: '新蓝鱼' } }));
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(path.join(supState, 'fish-identity.json'), future, future);
    assert.equal(support.fishIdentity().cn.oneLine, '新蓝鱼');

    const root3 = path.join(tmp, 'cache');
    const state3 = path.join(root3, 'state');
    fs.mkdirSync(path.join(state3, 'bili', 'covers'), { recursive: true });
    const old = Date.now() - 48 * 3600 * 1000;
    const makeFile = (p, t) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, 'x'); fs.utimesSync(p, new Date(t), new Date(t)); };
    const oldVid = path.join(state3, 'bili', 'old.mp4');
    const newVid = path.join(state3, 'bili', 'new.mp4');
    const oldCover = path.join(state3, 'bili', 'covers', 'old.cover.jpg');
    const protectedVid = path.join(state3, 'bili', 'pending.mp4');
    makeFile(oldVid, old); makeFile(newVid, Date.now()); makeFile(oldCover, old); makeFile(protectedVid, old);
    fs.writeFileSync(path.join(state3, 'pending-video.json'), JSON.stringify({ items: [{ file: protectedVid }] }));
    const cleanup = createMediaCacheCleanup({
      root: root3, stateDir: state3, fs, path, log: () => {},
      biliCoversDir: (d) => path.join(d, 'covers'),
    });
    const res = cleanup.cleanupMediaCachesV2();
    assert.equal(fs.existsSync(oldVid), false);
    assert.equal(fs.existsSync(oldCover), false);
    assert.equal(fs.existsSync(newVid), true);
    assert.equal(fs.existsSync(protectedVid), true);
    assert.equal(res.removed, 2);
  });

  await check('dsh-model-defaults：user 层优先与全局默认还原', async () => {
    const calls = { update: [] };
    let phase = 0;
    const api = {
      settings: {
        describe: async () => ({
          namespaces: [{
            ns: 'agent-default-model',
            user: phase === 0 ? { provider: 'p', model: 'm', reasoningEffort: 'high' } : {},
            value: phase === 2 ? { provider: 'p2', model: 'm2' } : { provider: 'p', model: 'm', reasoningEffort: 'high' },
          }],
        }),
        update: async (payload) => { calls.update.push(payload); phase = 1; return { ok: true }; },
      },
    };
    const mod = createDshModelDefaults({
      api, log: () => {}, unwrap: (x) => x, sleep: async () => {},
      withTimeout: (p) => p, setTimeoutFn: () => ({ unref() {} }), controlTimeoutMs: 1000,
    });
    const snapshot = await mod.readDshDefaultModel();
    assert.equal(snapshot.model, 'm');
    assert.equal(await mod.restoreDshDefaultModel(snapshot, snapshot), 'unchanged');
    const selection = { provider: 'p2', model: 'm2', reasoningEffort: '' };
    phase = 2; // 模拟 selectModel 已把全局默认改成 QQ 的选择
    const restored = await mod.restoreDshDefaultModel({ provider: 'p', model: 'm', reasoningEffort: 'high' }, selection);
    assert.equal(restored, 'restored');
    assert.equal(calls.update.length, 1);
    assert.equal(calls.update[0].patch.model, 'm');
  });
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`bridge 拆分模块回归：${passed} 项通过`);
