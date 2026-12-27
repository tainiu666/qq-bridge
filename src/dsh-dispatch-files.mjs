import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';

const JOB_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const SCRATCH_DIR = '.dispatch-tmp';
const LOCAL_ROOTS = new Set(['.codex', '.dsh', 'state', 'logs', 'config.json', SCRATCH_DIR]);
const hash = (bytes) => bytes === null ? null : createHash('sha256').update(bytes).digest('hex');

export function dispatchPrompt(text, names, workSubdir, { support = [], subagents = false } = {}) {
  const location = workSubdir
    ? `本次任务使用工作区内的 ${workSubdir} 子目录。读取、修改和测试都以这个子目录为工作目录。`
    : '使用当前隔离工作目录。';
  const scope = names.length ? names.join('、') : '本任务只有提示词';
  const frozen = support.length ? '只读验收依赖（派工已冻结原件，可 import 或调用，不得修改，不计入交付 diff 与合入）：' + support.join('、') + '。\n' : '';
  const parallel = subagents ? '可交给子代理的只有文件范围互不重叠的独立任务或纯只读检查；主会话负责聚合和一次验收，禁止多个代理并写同一文件。\n' : '';
  return `[Codex 派工 · OPS (PTC)]\n${location}\n源码范围为 ${scope}。请在这个范围内阅读和修改。\n${frozen}${parallel}` +
    '只操作本单的目录和会话。共享的 QQ 桥接、鱼的会话、ComfyUI 和其他服务保持运行，使用合成数据离线验收。' +
    '需要线上验收或重载时，把具体步骤交给 Codex。\n' +
    `探针脚本、日志、缓存和测试输出都放在本单的 ${SCRATCH_DIR}/。如目录已清理，需要时重建。` +
    'Python 测试用 -B 或 PYTHONDONTWRITEBYTECODE=1。每轮结束前清理自己生成的临时文件，保留交付文件和验收结论。' +
    '完成时报告改动、测试结果和阻塞项。\n\n' + text;
}

export function supplementText(parts) {
  // Pending drafts keep their order; new --task text is appended after them.
  return parts.join('\n\n');
}

export function supplementParts({ held = [], drafts = [], tasks = [] } = {}) {
  // Older held queue items first, then local drafts, then the new --task text.
  return [...held, ...drafts, ...tasks];
}

export function dispatchFileName(value) {
  const supplied = String(value).replaceAll('\\', '/');
  const name = supplied.replace(/^\.\//, '');
  const parts = name.split('/');
  if (!name || parts.some((part) => !part || part === '.' || part === '..' || /[:\x00-\x1f]/.test(part)
    || (process.platform === 'win32' && (/[. ]$|[<>"|?*]/.test(part) || /^(?:NUL|CON|PRN|AUX|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(part))))) {
    throw new Error(`需要仓库内的相对文件路径：${value}`);
  }
  if (LOCAL_ROOTS.has(parts[0].toLowerCase()) || parts.some((part) => /^\.git$/i.test(part) || /^\.env(?:\.|$)/i.test(part))) {
    throw new Error(`本地状态或配置不进入 DSH 副本：${name}`);
  }
  return name;
}

function fileAt(root, name) {
  if (!fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`派工目录不可用：${root}`);
  let file = root;
  const parts = dispatchFileName(name).split('/');
  for (const [index, part] of parts.entries()) {
    file = path.join(file, part);
    const info = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!info) return null;
    if (info.isSymbolicLink() || (index < parts.length - 1 ? !info.isDirectory() : !info.isFile())) {
      throw new Error(`只接受工作区里的普通文件：${name}`);
    }
  }
  return { bytes: fs.readFileSync(file), mode: fs.statSync(file).mode };
}

function replaceFile(file, bytes, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.dsh-${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, bytes, { flag: 'wx', mode: mode ?? 0o600 });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

export class DispatchFiles {
  constructor(root) {
    this.root = fs.realpathSync(root);
    this.state = path.join(this.root, 'state', 'dsh-dispatch');
  }

  directory(id) {
    if (!JOB_ID.test(String(id))) throw new Error('需要完整的 DSH 任务 ID');
    return path.join(this.state, id);
  }

  read(id) {
    const job = JSON.parse(fs.readFileSync(path.join(this.directory(id), 'job.json'), 'utf8'));
    if (job.id !== id || job.version !== 1) throw new Error('DSH 任务记录格式无效');
    return job;
  }

  save(job) {
    this.saveArtifact(job.id, 'job.json', `${JSON.stringify(job, null, 2)}\n`);
  }

  saveArtifact(id, name, bytes) {
    replaceFile(path.join(this.directory(id), name), bytes);
  }

  workspaceRoot() {
    const binding = path.join(this.state, 'workspace.json');
    const existing = fs.existsSync(binding);
    const key = process.platform === 'win32' ? this.root.toLowerCase() : this.root;
    const root = existing ? JSON.parse(fs.readFileSync(binding, 'utf8')).path
      : path.join(os.tmpdir(), `qqb-dsh-dispatch-${hash(Buffer.from(key)).slice(0, 16)}`);
    if (typeof root !== 'string' || !path.isAbsolute(root)) throw new Error('DSH 共享工作区路径无效');
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const workspace = fs.realpathSync(root);
    const contains = (parent, child) => {
      const relative = path.relative(parent, child);
      return !relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
    };
    if (contains(workspace, this.root) || contains(this.root, workspace)) {
      throw new Error('DSH 共享工作区须位于主仓库之外');
    }
    if (!existing) replaceFile(binding, `${JSON.stringify({ path: workspace }, null, 2)}\n`);
    return workspace;
  }

  create({ title, base, provider, model, modelPolicy = 'pinned', prompt, files, support = [], requiredTests = [], subagents = false }) {
    const names = files.map(dispatchFileName).sort();
    const frozen = support.map(dispatchFileName).sort();
    const keys = names.map((name) => process.platform === 'win32' ? name.toLowerCase() : name);
    const frozenKeys = frozen.map((name) => process.platform === 'win32' ? name.toLowerCase() : name);
    if (new Set(keys).size !== keys.length) throw new Error('同一个文件只能派发一次');
    if (new Set(frozenKeys).size !== frozenKeys.length) throw new Error('同一个只读依赖只能列一次');
    if (frozenKeys.some((name) => keys.includes(name))) throw new Error('同一文件不能同时是 --file 和 --support');
    const testable = new Map([...names, ...frozen].map((name) => [name.toLowerCase(), name]));
    const required = [];
    for (const value of requiredTests) {
      const name = dispatchFileName(value);
      const matched = testable.get(name.toLowerCase());
      if (!matched) throw new Error(`必跑测试必须来自 --file 或 --support：${name}`);
      if (!required.includes(matched)) required.push(matched);
    }
    const all = [...keys, ...frozenKeys];
    if (all.some((name) => all.some((other) => other.startsWith(`${name}/`)))) throw new Error('文件清单包含父子路径冲突');
    const originals = names.map((name) => fileAt(this.root, name));
    const retained = frozen.map((name) => {
      const original = fileAt(this.root, name);
      if (!original) throw new Error(`只读验收依赖不存在：${name}`);
      return original;
    });
    const id = randomUUID();
    const workspaceRoot = this.workspaceRoot();
    const workSubdir = `job-${id}`;
    const workspace = path.join(workspaceRoot, workSubdir);
    fs.mkdirSync(workspace, { mode: 0o700 });
    fs.mkdirSync(path.join(workspace, SCRATCH_DIR), { mode: 0o700 });
    const manifest = names.map((name, index) => {
      const original = originals[index];
      if (original) {
        replaceFile(path.join(this.directory(id), 'original', name), original.bytes, original.mode);
        replaceFile(path.join(workspace, name), original.bytes, original.mode);
      }
      return { name, original: hash(original?.bytes ?? null), mode: original?.mode };
    });
    const dependencies = frozen.map((name, index) => {
      const original = retained[index];
      replaceFile(path.join(this.directory(id), 'support-original', name), original.bytes, original.mode);
      replaceFile(path.join(workspace, name), original.bytes, original.mode);
      return { name, original: hash(original.bytes), mode: original.mode };
    });
    const job = {
      version: 1, id, title, base, provider, model, modelPolicy, workspaceRoot, workSubdir, workspace, files: manifest,
      support: dependencies, requiredTests: required, drafts: [], subagents: Boolean(subagents),
      workspaceTitle: 'qq-bridge · Codex 派工', sessionId: `session-${randomUUID()}`,
      sessionReady: false, paused: false,
      messages: [{ id: randomUUID(), mode: 'queue', accepted: false,
        text: dispatchPrompt(prompt, names, workSubdir, { support: frozen, subagents }) }]
    };
    this.save(job);
    return job;
  }

  async lock(id, action) {
    const file = path.join(this.directory(id), 'lock');
    let fd;
    try {
      fd = fs.openSync(file, 'wx');
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const pid = Number(fs.readFileSync(file, 'utf8'));
      if (Number.isSafeInteger(pid) && pid > 0) {
        try { process.kill(pid, 0); }
        catch (lookup) {
          if (lookup.code === 'ESRCH') {
            fs.unlinkSync(file);
            return this.lock(id, action);
          }
        }
      }
      throw new Error('另一条命令正在修改这个派工任务');
    }
    try {
      fs.writeFileSync(fd, String(process.pid));
      return await action();
    } finally {
      fs.closeSync(fd);
      fs.unlinkSync(file);
    }
  }

  snapshot(job) {
    const entries = job.files.map((entry) => {
      const staged = fileAt(job.workspace, entry.name);
      return { ...entry, current: hash(staged?.bytes ?? null), bytes: staged?.bytes ?? null };
    });
    // A tampered worker copy (missing, replaced or linked) only marks the dependency
    // as changed; review and tests still use the dispatch-retained original.
    const support = (job.support ?? []).map((entry) => {
      let current = null;
      try { current = hash(fileAt(job.workspace, entry.name)?.bytes ?? null); } catch { current = null; }
      return { ...entry, current };
    });
    const material = entries.map(({ name, original, current }) => [name, original, current]);
    // Jobs without frozen dependencies keep their original digest material.
    const bound = support.map(({ name, original }) => ['support', name, original]);
    const digest = hash(Buffer.from(JSON.stringify(bound.length ? [...material, ...bound] : material)));
    return { digest, entries, support, changes: entries.filter((entry) => entry.current !== entry.original) };
  }

  supportOriginal(job, entry) {
    const file = path.join(this.directory(job.id), 'support-original', entry.name);
    const bytes = fs.readFileSync(file);
    if (hash(bytes) !== entry.original) throw new Error(`只读依赖原件已损坏：${entry.name}`);
    return bytes;
  }

  draftTexts(job) {
    return (job.drafts ?? []).map((draft) => draft.text);
  }

  deferDrafts(job, texts) {
    job.drafts ??= [];
    for (const text of texts) job.drafts.push({ id: randomUUID(), text });
    return job.drafts.length;
  }

  takeDrafts(job) {
    // Drafts become one queued turn and are cleared in the same save().
    const drafts = this.draftTexts(job);
    job.drafts = [];
    return drafts;
  }

  assertNoDrafts(job, id) {
    const count = (job.drafts ?? []).length;
    if (count) throw new Error('还有 ' + count + ' 条待合并补充，请先执行 node scripts/dsh-dispatch.mjs followup ' + id + ' 合并发送');
  }

  cleanScratch(job) {
    if (!JOB_ID.test(job.id) || !job.workspaceRoot) return false;
    const root = this.workspaceRoot();
    const workspace = path.join(root, `job-${job.id}`);
    if (job.workspaceRoot !== root || job.workspace !== workspace) return false;
    if (!fs.lstatSync(workspace, { throwIfNoEntry: false })?.isDirectory() || fs.realpathSync(workspace) !== workspace) {
      return false;
    }
    const scratch = path.join(workspace, SCRATCH_DIR);
    const info = fs.lstatSync(scratch, { throwIfNoEntry: false });
    if (!info) return false;
    if (!info.isDirectory() || fs.realpathSync(scratch) !== scratch) throw new Error('派工临时目录不是本单的普通目录');
    fs.rmSync(scratch, { recursive: true });
    return true;
  }

  review(job, snapshot) {
    const before = path.join(this.directory(job.id), 'original');
    const missing = process.platform === 'win32' ? 'NUL' : '/dev/null';

    // 2026-12-08：这台机器上根本没装 git，原来 review 直接抛「spawnSync git ENOENT」，
    // 审查/验收两条链路全断。现在先找 git（环境变量 → PATH → 常见安装路径），
    // 找不到就用内置行级对比兜底，并在产物头部写明「这不是 git 的正式 diff」。
    function resolveGit() {
      const cands = [
        process.env.QQB_GIT,
        process.env.GIT_EXE,
        'git',
        'C:/Program Files/Git/cmd/git.exe',
        'C:/Program Files/Git/bin/git.exe',
        'C:/Program Files (x86)/Git/cmd/git.exe'
      ];
      for (const c of cands) {
        if (!c) continue;
        const r = spawnSync(c, ['--version'], { encoding: 'utf8', timeout: 10000, windowsHide: true });
        if (!r.error && r.status === 0) return c;
      }
      return null;
    }

    function fallbackDiff(from, to, name, why) {
      const read = (p) => {
        if (p === 'NUL' || p === '/dev/null') return null;
        try { return fs.readFileSync(p, 'utf8'); } catch { return null; }
      };
      const a = read(from);
      const b = read(to);
      const head = `# ${name}: ${why}，改用内置行级对比（不是 git 的正式 diff）\n`;
      if (a === null && b === null) return head + '# 两个状态都没有这个文件\n';
      const al = a === null ? null : a.split(/\r?\n/);
      const bl = b === null ? null : b.split(/\r?\n/);
      if ((al && al.length > 1200) || (bl && bl.length > 1200)) {
        const size = (x) => (x === null ? 'absent' : x.length + 'B');
        return head + `# 文件超过 1200 行，只给尺寸：original=${size(a)} current=${size(b)}\n`;
      }
      const A = al ?? [];
      const B = bl ?? [];
      const n = A.length;
      const m = B.length;
      const w = m + 1;
      const dp = new Int32Array((n + 1) * w);
      for (let i = n - 1; i >= 0; i -= 1) {
        for (let j = m - 1; j >= 0; j -= 1) {
          dp[i * w + j] = A[i] === B[j]
            ? dp[(i + 1) * w + j + 1] + 1
            : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
        }
      }
      const out = [];
      let i = 0;
      let j = 0;
      while (i < n && j < m) {
        if (A[i] === B[j]) { out.push(' ' + A[i]); i += 1; j += 1; }
        else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) { out.push('-' + A[i]); i += 1; }
        else { out.push('+' + B[j]); j += 1; }
      }
      while (i < n) { out.push('-' + A[i]); i += 1; }
      while (j < m) { out.push('+' + B[j]); j += 1; }
      return head + out.join('\n') + '\n';
    }

    const git = resolveGit();
    const diffOne = (from, to, name) => {
      if (git) {
        const r = spawnSync(git, ['diff', '--no-index', '--no-color', '--', from, to], {
          encoding: 'utf8', timeout: 15000, maxBuffer: 16 * 1024 * 1024, windowsHide: true
        });
        if (!r.error && (r.status === 0 || r.status === 1)) return r.stdout;
      }
      return fallbackDiff(from, to, name, git ? 'git 调用失败' : '这台机器没有 git');
    };

    const output = this.withSnapshot(job, snapshot, (frozen) => snapshot.changes.map((entry) => {
      const from = entry.original === null ? missing : path.join(before, entry.name);
      const to = entry.current === null ? missing : path.join(frozen, entry.name);
      return diffOne(from, to, entry.name);
    }).join(''));
    const artifact = `review-${snapshot.digest}.diff`;
    this.saveArtifact(job.id, artifact, output);
    return path.join(this.directory(job.id), artifact);
  }

  verify(job, snapshot, tests) {
    const required = (job.requiredTests ?? []).map(dispatchFileName);
    const unique = [...new Set([...tests.map(dispatchFileName), ...required])];
    const frozen = snapshot.support ?? [];
    const usable = (name) => snapshot.entries.some((entry) => entry.name === name && entry.bytes !== null)
      || frozen.some((entry) => entry.name === name);
    if (required.some(name => !usable(name))) throw new Error("必跑测试不在待验收快照中");
    if (!unique.length || unique.some((name) => !usable(name))) {
      throw new Error('至少指定一个在待验收快照中的 --test 文件');
    }
    return this.withSnapshot(job, snapshot, (audit) => {
      const scratch = path.join(audit, SCRATCH_DIR);
      fs.mkdirSync(scratch);
      const isolation = process.allowedNodeEnvironmentFlags.has('--test-isolation')
        ? '--test-isolation=none' : '--experimental-test-isolation=none';
      const result = spawnSync(process.execPath, ['--test', isolation, ...unique.map((name) => `./${name}`)], {
        stdio: 'inherit', cwd: audit, timeout: 180000, windowsHide: true,
        env: { ...process.env, TMPDIR: scratch, TMP: scratch, TEMP: scratch, PYTHONDONTWRITEBYTECODE: '1' }
      });
      if (result.error || result.status !== 0) throw new Error(`离线回归失败：${result.error?.message || result.status}`);
      return unique;
    });
  }

  withSnapshot(job, snapshot, action) {
    // Review and tests consume the same frozen bytes and ignore incidental files
    // in the worker's directory.
    const parent = fs.realpathSync(this.directory(job.id));
    const frozen = fs.mkdtempSync(path.join(parent, 'snapshot-'));
    try {
      for (const entry of snapshot.entries) {
        if (entry.bytes !== null) replaceFile(path.join(frozen, entry.name), entry.bytes, entry.mode);
      }
      // Frozen dependencies come from the dispatch-retained originals, never the
      // worker's mutable copy, and every original is hash-checked on the way in.
      for (const entry of snapshot.support ?? []) {
        replaceFile(path.join(frozen, entry.name), this.supportOriginal(job, entry), entry.mode);
      }
      return action(frozen);
    } finally {
      if (fs.existsSync(frozen) && fs.realpathSync(frozen) === frozen && path.dirname(frozen) === parent) {
        fs.rmSync(frozen, { recursive: true, force: true });
      }
    }
  }

  apply(job, snapshot, { resume = false } = {}) {
    const written = [];
    const liveHash = (entry) => hash(fileAt(this.root, entry.name)?.bytes ?? null);
    const assertUnchanged = (entry) => {
      if (liveHash(entry) !== entry.original) {
        throw new Error(`工作区里已有人改过 ${entry.name}，请审查合并后重新派工`);
      }
    };
    const remaining = resume ? snapshot.changes.filter((entry) => liveHash(entry) !== entry.current) : snapshot.changes;
    try {
      for (const entry of remaining) assertUnchanged(entry);
      for (const entry of remaining) {
        assertUnchanged(entry);
        const target = path.join(this.root, entry.name);
        if (entry.bytes === null) fs.unlinkSync(target);
        else replaceFile(target, entry.bytes, entry.mode);
        written.push(entry);
      }
    } catch (error) {
      const rollbackFailures = [];
      for (const entry of written.reverse()) {
        try {
          if (liveHash(entry) !== entry.current) throw new Error('文件已再次变化');
          const target = path.join(this.root, entry.name);
          if (entry.original === null) fs.unlinkSync(target);
          else replaceFile(target, fs.readFileSync(path.join(this.directory(job.id), 'original', entry.name)), entry.mode);
        } catch { rollbackFailures.push(entry.name); }
      }
      if (rollbackFailures.length) throw new Error(`${error.message}；需人工恢复 ${rollbackFailures.join('、')}`, { cause: error });
      throw error;
    }
  }
}
