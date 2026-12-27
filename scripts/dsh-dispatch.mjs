import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import {
  createDispatchApi, deliverDispatch, DISPATCH_PRESET,
  isDispatchConnectionError, projectLocalDispatch, readDispatch
} from '../src/dsh-dispatch.mjs';
import { DispatchFiles, dispatchPrompt, supplementParts, supplementText } from '../src/dsh-dispatch-files.mjs';
import { assertApplyAcceptance, dispatchModelOptions } from '../src/dsh-auto-route.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const HELP = `在 DeepSeek Harness 创建可见的 OPS (PTC) 隔离派工会话。

  node scripts/dsh-dispatch.mjs start --title 标题 --task 任务 [--file 文件 ...] [--support 只读文件 ...] [--subagents]
  node scripts/dsh-dispatch.mjs status|watch|recover|pause <任务ID>
  node scripts/dsh-dispatch.mjs followup <任务ID> [--task 补充要求 ...] [--watch]
  node scripts/dsh-dispatch.mjs followup <任务ID> --defer --task 待合并项
  node scripts/dsh-dispatch.mjs steer <任务ID> --task 优先要求 [--watch]
  node scripts/dsh-dispatch.mjs resume <任务ID> [--task 继续要求]
  node scripts/dsh-dispatch.mjs review <任务ID>
  node scripts/dsh-dispatch.mjs verify <任务ID> --digest 摘要 --test 离线测试文件
  node scripts/dsh-dispatch.mjs apply <任务ID> --digest 摘要
  node scripts/dsh-dispatch.mjs cleanup <任务ID>

--file、--task、--support 和 --test 可重复；多条 --task 合并成一条排队补充。--base 只接受本机 DSH 地址，默认自动发现。
start、followup、steer、resume、recover 可加 --watch。followup 不带 --task 时合并发送已有草稿。
steer 直接插入正在运行的原会话，不能和 --defer 同用。
--defer 只存本地草稿，不能和 --watch 同用。
--support 冻结只读验收依赖，不计入交付 diff 和合入；--subagents 在提示词里加并行约定。
--provider 和 --model 只用于 start，须成对提供。省略时首次读取 DSH 默认线路后固定。线路不符时停止投递，不修改宿主默认值。
watch 输出状态变化、草稿数、队列总数和己方排队数，可用 --timeout-ms 和 --after-seq 接续监看。`;

function emit(type, data) {
  console.log(JSON.stringify({ type, ...data }));
}

function integer(value, fallback, minimum) {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < minimum) throw new Error(`无效数字：${value}`);
  return n;
}

function baseHint(override, saved) {
  if (override || process.env.DSH_BASE_URL || saved) return override || process.env.DSH_BASE_URL || saved;
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8').replace(/^\ufeff/, ''))?.dsh?.baseUrl; }
  catch { return undefined; }
}

function taskTexts(options) {
  return (options.task ?? []).map((text) => String(text).trim()).filter(Boolean);
}

function requireTasks(options) {
  const tasks = taskTexts(options);
  if (!tasks.length) throw new Error('需要 --task 任务内容');
  return tasks;
}

function promptOptions(job) {
  return { support: (job.support ?? []).map((entry) => entry.name), subagents: job.subagents === true };
}

function dispatchText(job, text) {
  return dispatchPrompt(text, job.files.map((entry) => entry.name), job.workSubdir, promptOptions(job));
}

function routeInfo(job) {
  return { modelPolicy: job.modelPolicy ?? 'pinned', provider: job.provider, model: job.model };
}

function statusInfo(job, summary) {
  return {
    jobId: job.id, sessionId: job.sessionId, workspaceTitle: job.workspaceTitle, title: job.title,
    support: (job.support ?? []).map(entry => entry.name), drafts: (job.drafts ?? []).length,
    lastDispatchAttemptAt: job.lastDispatchAttemptAt ?? null, lastDispatchError: job.lastDispatchError ?? null,
    ...routeInfo(job), ...summary,
  };
}

async function watch(files, job, api, options) {
  const timeout = integer(options['timeout-ms'], 1800000, 1);
  const deadline = Date.now() + timeout;
  let seen = integer(options['after-seq'], -1, -1);
  let events = [];
  let last;
  let offline;
  const shownInputs = new Set();
  do {
    job = files.read(job.id);
    // Only monitor reads run here. All job writes and locks have already finished.
    // A pending discovery or RPC can outlive the caller's entire watch budget.
    let timer;
    let next;
    try {
      next = await Promise.race([
        readDispatchResilient(api, job, events),
        new Promise(resolve => { timer = setTimeout(resolve, Math.max(0, deadline - Date.now())); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    if (!next) {
      // Flush before exiting this read-only CLI, even if transport handles remain open.
      const timeoutEvent = { type: 'watch-timeout', jobId: job.id, sessionId: job.sessionId,
        afterSeq: seen, connection: offline ? 'unavailable' : 'timeout' };
      process.stdout.write(JSON.stringify(timeoutEvent) + '\n', () => process.exit(0));
      return;
    }
    const { summary } = next;
    if (summary.connection === 'unavailable') {
      if (!offline) {
        emit('connection', { status: 'reconnecting', jobId: job.id, message: summary.connectionError });
        emit('status', statusInfo(job, summary));
      }
      offline = summary.connectionError;
      last = undefined;
      await delay(Math.max(0, Math.min(2000, deadline - Date.now())));
      continue;
    }
    if (offline) emit('connection', { status: 'connected', jobId: job.id, sessionId: job.sessionId, base: api.base });
    offline = undefined;
    events = next.events;
    for (const update of summary.updates.filter((item) => item.seq > seen)) {
      if (update.messageId && shownInputs.has(update.messageId)) continue;
      if (update.messageId) shownInputs.add(update.messageId);
      emit('progress', update);
    }
    for (const input of summary.pendingUserInputs) {
      if (shownInputs.has(input.messageId)) continue;
      shownInputs.add(input.messageId);
      emit('progress', { kind: 'user-input-queued', ...input });
    }
    seen = Math.max(seen, summary.cursor);
    const key = [summary.status, summary.tool, summary.turn?.seq, job.drafts?.length, summary.queued,
      summary.ownQueued, summary.connection, summary.sessionMissing].join('/');
    if (last !== key) {
      emit('status', { ...statusInfo(job, summary), updates: undefined, base: api.base });
      last = key;
    }
    if (summary.sessionMissing || ['completed', 'failed', 'paused'].includes(summary.status)) return;
    await delay(Math.max(0, Math.min(2500, deadline - Date.now())));
  } while (Date.now() < deadline);
  emit('watch-timeout', { jobId: job.id, sessionId: job.sessionId, afterSeq: seen,
    ...(offline ? { connection: 'unavailable', message: offline } : {}) });
}

async function completed(api, job) {
  const { summary } = await readDispatch(api, job);
  if (summary.status !== 'completed' || !summary.turn) throw new Error(`DSH 任务状态：${summary.label}；验收需要已完成的回合`);
  return summary.turn.seq;
}

async function readDispatchResilient(api, job, events = []) {
  if (!job.sessionReady) return { events, summary: projectLocalDispatch(job) };
  try {
    const result = await readDispatch(api, job, events);
    return { ...result, summary: { ...result.summary, connection: 'connected' } };
  } catch (error) {
    if (error.code !== 'session/not-found' && !isDispatchConnectionError(error)) throw error;
    return { events, summary: projectLocalDispatch(job, error) };
  }
}

async function deliverAndRemember(files, job, api, save) {
  if (job.paused || job.messages.every(message => message.accepted)) return;
  try {
    return await deliverDispatch(api, job, current => {
      current.lastDispatchAttemptAt = Date.now();
      delete current.lastDispatchError;
      save(current);
    });
  } catch (error) {
    try {
      const current = files.read(job.id);
      current.lastDispatchAttemptAt = Date.now();
      current.lastDispatchError = {
        code: error?.code ?? null,
        message: String(error?.message ?? error),
        recoverable: isDispatchConnectionError(error) || error.code === 'DISPATCH_ADMISSION_TIMEOUT',
      };
      files.save(current);
    } catch {
      // Preserve the original dispatch error if the diagnostic write itself fails.
    }
    throw error;
  }
}

function acceptDigest(options, snapshot) {
  if (options.digest !== snapshot.digest) throw new Error(`待验收内容发生变化或摘要缺失。当前摘要 ${snapshot.digest}，请先执行 review`);
}

function cleanJobScratch(files, job) {
  try {
    const removed = files.cleanScratch(job);
    emit('cleanup', { jobId: job.id, removed });
  } catch (error) {
    emit('cleanup', { jobId: job.id, removed: false, warning: error.message });
    return false;
  }
  return true;
}

async function cleanCompletedScratch(files, job, api, turnSeq) {
  try {
    const { summary } = await readDispatch(api, job);
    if (summary.status === 'completed' && summary.turn?.seq === turnSeq) cleanJobScratch(files, job);
  } catch (error) {
    emit('cleanup', { jobId: job.id, removed: false, warning: '未能确认会话已空闲：' + error.message });
  }
}

async function main() {
  const { values: options, positionals: [command, id, ...extra] } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' }, watch: { type: 'boolean' }, title: { type: 'string' },
      task: { type: 'string', multiple: true, default: [] },
      file: { type: 'string', multiple: true, default: [] },
      'require-test': { type: 'string', multiple: true, default: [] },
      support: { type: 'string', multiple: true, default: [] },
      defer: { type: 'boolean' }, subagents: { type: 'boolean' }, base: { type: 'string' },
      provider: { type: 'string' }, model: { type: 'string' }, digest: { type: 'string' },
      test: { type: 'string', multiple: true, default: [] },
      'timeout-ms': { type: 'string' }, 'after-seq': { type: 'string' }
    }
  });
  if (options.help || !command) { console.log(HELP); return; }
  if (!['start', 'status', 'watch', 'recover', 'followup', 'steer', 'pause', 'resume', 'review', 'verify', 'apply', 'cleanup'].includes(command)
      || extra.length || (command === 'start' ? id !== undefined : !id)) throw new Error('参数不正确，见 --help');

  if (command !== 'start' && options.support.length) throw new Error('--support 只用于 start');
  if (command !== 'start' && (options.provider !== undefined || options.model !== undefined)) {
    throw new Error('--provider 和 --model 只用于 start，已有任务沿用原线路');
  }
  if (command === 'watch' || options.watch) {
    if (integer(options['timeout-ms'], 1800000, 1) > 2147483647) throw new Error('--timeout-ms 超出计时器范围');
    integer(options['after-seq'], -1, -1);
  }
  if (options.defer && command !== 'followup') throw new Error('--defer 只用于 followup');
  if (options.defer && options.watch) throw new Error('--defer 只写本地草稿并完全离线，不能和 --watch 一起用');
  const files = new DispatchFiles(ROOT);
  let job;
  if (command === 'start') {
    const { provider, model } = dispatchModelOptions(options);
    const base = baseHint(options.base);
    const api = createDispatchApi({ base });
    job = files.create({ title: options.title?.trim() || 'Codex 派工', base,
      prompt: requireTasks(options).join('\n\n'), files: options.file, support: options.support,
      requiredTests: options['require-test'], subagents: options.subagents,
      provider: provider ?? null, model: model ?? null,
      modelPolicy: provider ? 'pinned' : 'follow-default' });
    emit('created', { jobId: job.id, sessionId: job.sessionId, workspaceTitle: job.workspaceTitle, title: job.title,
      preset: DISPATCH_PRESET, ...routeInfo(job), support: (job.support ?? []).map((entry) => entry.name), subagents: job.subagents });
    let timingsMs;
    try {
      timingsMs = await files.lock(job.id, () => deliverAndRemember(files, job, api, (data) => files.save(data)));
    } catch (error) {
      emit('dispatch-failed', { jobId: job.id, sessionId: job.sessionId, recoverable: isDispatchConnectionError(error), message: error.message });
      throw error;
    }
    emit('dispatched', { timingsMs, jobId: job.id, sessionId: job.sessionId, workspaceTitle: job.workspaceTitle, base: api.base,
      preset: DISPATCH_PRESET, ...routeInfo(job) });
    if (options.watch) return watch(files, job, api, options);
    return;
  }

  job = files.read(id);
  const api = createDispatchApi({ base: baseHint(options.base, job.base) });
  if (command === 'watch') return watch(files, job, api, options);
  if (command === 'status') {
    const { summary } = await readDispatchResilient(api, job);
    emit('status', statusInfo(job, summary));
    return;
  }

  const canWatch = options.watch && ['followup', 'steer', 'resume', 'recover'].includes(command);
  await files.lock(id, async () => {
    job = files.read(id);
    if (['review', 'verify', 'apply'].includes(command)) files.assertNoDrafts(job, id);
    if (canWatch && command !== 'recover' && !options.defer && options['after-seq'] === undefined && job.sessionReady) {
      const state = await api.read('session/state', { sessionId: job.sessionId });
      const cursor = state.cursor;
      if (Number.isSafeInteger(cursor) && cursor >= -1) options['after-seq'] = String(cursor);
    }
    const save = (data) => files.save(data);
    if (command === 'recover') {
      await deliverAndRemember(files, job, api, save);
      if (!canWatch) emit('status', statusInfo(job, (await readDispatchResilient(api, job)).summary));
      return;
    }
    if (command === 'pause') {
      job.paused = true;
      save(job);
      if (job.sessionReady) {
        const state = await api.read('session/state', { sessionId: job.sessionId });
        for (const item of state.queue ?? []) {
          const sent = job.messages.find((message) => message.id === item.rpcId);
          if (!sent) continue;
          try {
            await api.write('session/updateQueue', { sessionId: job.sessionId, itemId: item.id, action: { kind: 'remove' } });
            sent.held = true;
            sent.accepted = true;
            save(job);
          } catch (error) {
            if (error.code !== 'session/queue-item-not-found') throw error;
          }
        }
        const after = await api.read('session/state', { sessionId: job.sessionId });
        if (after.running) await api.write('session/cancel', { sessionId: job.sessionId });
      }
      emit('pause-requested', { jobId: id, sessionId: job.sessionId });
      return;
    }
    if (command === 'steer') {
      if (job.applied || job.applying) throw new Error('已开始合入的任务请另开一单，保留原验收记录');
      const tasks = requireTasks(options);
      if (!job.sessionReady) throw new Error('派工会话尚未建立，不能插入优先消息');
      if (job.paused) throw new Error('任务已暂停，请用 resume 恢复后再插入优先消息');
      if (files.draftTexts(job).length) throw new Error('本地仍有待合并草稿，请先用 followup 发出');
      job.messages.push({ id: randomUUID(), mode: 'steer', text: dispatchText(job, supplementText(tasks)), accepted: false });
      save(job);
      await deliverAndRemember(files, job, api, save);
      emit('steered', { jobId: id, sessionId: job.sessionId, base: api.base });
      return;
    }

    const followup = command === 'followup';
    if (followup || command === 'resume') {
      if (job.applied || job.applying) throw new Error('已开始合入的任务请另开一单，保留原验收记录');
      const tasks = taskTexts(options);
      if (followup) {
        if (options.defer) {
          if (!tasks.length) throw new Error('需要 --task 任务内容');
          const total = files.deferDrafts(job, tasks);
          save(job);
          emit('deferred', { jobId: id, sessionId: job.sessionId, drafts: total });
          return;
        }
        if (!tasks.length && !files.draftTexts(job).length) throw new Error('需要 --task 任务内容，或先用 --defer 暂存补充');
        if (job.paused) throw new Error('任务已暂停，请用 --defer 暂存补充，再用 resume 一次合并发送');
      } else {
        const { summary } = await readDispatch(api, job);
        if (job.sessionReady && !['paused', 'failed'].includes(summary.status)) {
          throw new Error('当前状态 ' + summary.label + '；执行中的补充请用 followup 排队');
        }
        job.paused = false;
      }
      const held = command === 'resume' ? job.messages.filter((message) => message.held) : [];
      const parts = supplementParts({ held: held.map((message) => message.text), drafts: files.takeDrafts(job), tasks });
      if (!parts.length && !job.sessionReady) {
        save(job);
        await deliverAndRemember(files, job, api, save);
        emit('dispatched', { jobId: id, sessionId: job.sessionId, base: api.base, drafts: 0, tasks: 0 });
        return;
      }
      if (!parts.length) parts.push('请在原隔离目录继续上一轮任务。');
      for (const message of held) delete message.held;
      job.messages.push({ id: randomUUID(), mode: 'queue', text: dispatchText(job, supplementText(parts)), accepted: false });
      save(job);
      await deliverAndRemember(files, job, api, save);
      emit('dispatched', { jobId: id, sessionId: job.sessionId, base: api.base });
      return;
    }

    if (command === 'cleanup') {
      const { summary } = await readDispatch(api, job);
      if (!['completed', 'failed', 'paused', 'ready'].includes(summary.status)) {
        throw new Error(`DSH 任务状态：${summary.label}；先等本单停稳再清理`);
      }
      if (!cleanJobScratch(files, job)) process.exitCode = 1;
      return;
    }

    if (command === 'apply' && job.applied) {
      if (job.applied.digest !== options.digest) throw new Error('任务已按另一摘要合入');
      emit('applied', { jobId: id, ...job.applied });
      return;
    }
    const turnSeq = await completed(api, job);
    const snapshot = files.snapshot(job);
    const changes = snapshot.changes.map(({ name, original, current }) => ({
      name, kind: original === null ? 'add' : current === null ? 'delete' : 'modify'
    }));
    if (command === 'review') {
      const patch = files.review(job, snapshot);
      emit('review', { jobId: id, digest: snapshot.digest, turnSeq, patch, changes,
        support: snapshot.support.map((entry) => ({ name: entry.name, tampered: entry.current !== entry.original })) });
      await cleanCompletedScratch(files, job, api, turnSeq);
      return;
    }
    acceptDigest(options, snapshot);
    if (command === 'verify') {
      const patch = path.join(files.directory(id), `review-${snapshot.digest}.diff`);
      if (!fs.existsSync(patch)) throw new Error('请先执行 review 并审查该摘要的 diff');
      const tests = files.verify(job, snapshot, options.test);
      if (turnSeq !== await completed(api, job) || files.snapshot(job).digest !== snapshot.digest) {
        throw new Error('验证期间 DSH 会话或快照发生变化，请重新审查');
      }
      job.verified = { digest: snapshot.digest, turnSeq, tests };
      save(job);
      emit('verified', { jobId: id, ...job.verified, changes, support: snapshot.support.map((entry) => entry.name) });
      return;
    }
    if (job.verified?.digest !== snapshot.digest || job.verified.turnSeq !== turnSeq) {
      throw new Error('这一版补丁需要先通过 verify');
    }
    // Keep the existing digest/turn checks and add the shared route-layer guard
    // immediately before any workspace write. This is the final apply gate.
    assertApplyAcceptance({ job, snapshot, dshStatus: 'completed' });
    const resume = !!job.applying;
    if (resume && (job.applying.digest !== snapshot.digest || job.applying.turnSeq !== turnSeq)) {
      throw new Error('有一次未结束的合入，请先用原摘要核对工作区和备份');
    }
    job.applying = { digest: snapshot.digest, turnSeq };
    save(job);
    files.apply(job, snapshot, { resume });
    delete job.applying;
    job.applied = { digest: snapshot.digest, turnSeq, changes };
    save(job);
    emit('applied', { jobId: id, ...job.applied });
    await cleanCompletedScratch(files, job, api, turnSeq);
  });
  if (canWatch) return watch(files, job, api, options);
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });
