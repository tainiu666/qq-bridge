#!/usr/bin/env node
// test-four-4j.mjs — 本单离线行为回归（仅 node 内置库；夹具全部在系统临时目录合成，不碰真实状态/服务/外网）
// 覆盖：
//   1. package.json 的 build:console 脚本与 frozen build-console.mjs 的生成 / --check 行为（模拟 @rollup/wasm-node）
//   2. run-upgrade-tests.mjs：逐个独立子进程、强制离线、防自递归、失败继续跑完并汇总、超时、与 frozen test-all.mjs 衔接
//   3. pr-base-guard.yml 里的 bash 脚本（假 gh）：dev 存在才改指，dev 不存在保持原目标分支
//   4. ci.yml：push 分支兼容 local-sync-*（保留 main/dev）与新增作业接线
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const IS_WIN = process.platform === 'win32';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qqb-four-4j-'));

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log('PASS ' + name); }
  else { failed++; console.error('FAIL ' + name + (detail ? ' :: ' + detail : '')); }
}
function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}
function cleanEnv(extra) {
  const env = { ...process.env };
  delete env.QQB_UPGRADE_RUNNER;
  delete env.QQB_TEST_ALL;
  return { ...env, ...(extra || {}) };
}
function toPosix(p) {
  let s = String(p).replace(/\\/g, '/');
  if (IS_WIN) s = s.replace(/^([A-Za-z]):\//, (_, d) => '/' + d.toLowerCase() + '/');
  return s;
}
function samePath(a, b) {
  const x = path.resolve(a);
  const y = path.resolve(b);
  return IS_WIN ? x.toLowerCase() === y.toLowerCase() : x === y;
}
function runNode(args, cwd, env) {
  const r = spawnSync(process.execPath, args, { cwd, encoding: 'utf8', env, timeout: 90000, windowsHide: true });
  return { code: r.status, out: r.stdout || '', err: r.stderr || '', error: r.error };
}
function findBash() {
  if (!IS_WIN) {
    const r = spawnSync('bash', ['--version'], { encoding: 'utf8', timeout: 10000, windowsHide: true });
    return !r.error && r.status === 0 ? 'bash' : null;
  }
  // Windows 上要给 spawnSync 绝对路径：伪造的 PATH 是 POSIX 形式，Windows 无法靠它找 bash.exe。
  const dirs = [];
  for (const key of ['PATH', 'Path']) for (const d of String(process.env[key] || '').split(';')) if (d) dirs.push(d);
  const candidates = [...dirs.map(d => path.join(d, 'bash.exe')), 'C:/Program Files/Git/bin/bash.exe', 'C:/Program Files/Git/usr/bin/bash.exe'];
  for (const c of candidates) {
    if (!fs.existsSync(c)) continue;
    try {
      const r = spawnSync(c, ['--version'], { encoding: 'utf8', timeout: 10000, windowsHide: true });
      if (!r.error && r.status === 0) return c;
    } catch {}
  }
  return null;
}
const BASH = findBash();
function bashEnv(extraPath, extra) {
  const env = cleanEnv(extra);
  const cur = (IS_WIN ? (process.env.PATH || process.env.Path || '') : (process.env.PATH || ''));
  if (IS_WIN) {
    const entries = [extraPath, ...cur.split(';').filter(Boolean)].filter(Boolean).map(toPosix);
    env.PATH = entries.join(':');
    env.Path = env.PATH;
  } else {
    env.PATH = [toPosix(extraPath), cur].filter(Boolean).join(':');
  }
  return env;
}

// ---- YAML 轻量提取（只读本仓库的固定结构，够用即可） ----
function extractRunBlocks(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const blocks = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)run:\s*\|\s*$/.exec(lines[i]);
    if (!m) continue;
    const indent = m[1].length;
    const body = [];
    let j = i + 1;
    for (; j < lines.length; j++) {
      const line = lines[j];
      if (line.trim() === '') { body.push(''); continue; }
      const lead = line.match(/^\s*/)[0].length;
      if (lead <= indent) break;
      body.push(line);
    }
    const nonEmpty = body.filter(l => l.trim() !== '');
    if (nonEmpty.length) {
      const minIndent = Math.min(...nonEmpty.map(l => l.match(/^\s*/)[0].length));
      blocks.push(body.map(l => (l.trim() === '' ? '' : l.slice(minIndent))).join('\n').replace(/\s+$/, ''));
    }
    i = j - 1;
  }
  return blocks;
}
function extractPushBranches(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let inPush = false;
  let pushIndent = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*push:\s*$/.test(line)) { inPush = true; pushIndent = line.match(/^\s*/)[0].length; continue; }
    if (!inPush) continue;
    if (line.trim() && line.match(/^\s*/)[0].length <= pushIndent) break;
    const m = /^\s*branches:\s*(.*)$/.exec(line);
    if (!m) continue;
    const raw = m[1].trim();
    if (raw.startsWith('[')) {
      return raw.replace(/^\[|\]$/g, '').split(',').map(s => s.trim().replace(/^['\"]|['\"]$/g, '')).filter(Boolean);
    }
    const out = [];
    for (let j = i + 1; j < lines.length; j++) {
      const lm = /^\s*-\s*(.+?)\s*$/.exec(lines[j]);
      if (!lm) break;
      out.push(lm[1].replace(/^['\"]|['\"]$/g, ''));
    }
    return out;
  }
  return [];
}
function jobBlock(text, name) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const start = lines.findIndex(l => new RegExp('^  ' + name + ':\\s*$').test(l));
  if (start === -1) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^  [A-Za-z0-9_-]+:\s*$/.test(lines[i])) { end = i; break; }
  }
  return lines.slice(start, end).join('\n');
}
function globToRegExp(p) {
  return new RegExp('^' + p.split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
}

try {
  // ---------- 1. package.json build:console + frozen build-console.mjs 行为 ----------
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const buildScript = pkg.scripts && pkg.scripts['build:console'];
  check('package.json 声明 build:console → scripts/build-console.mjs', buildScript === 'node scripts/build-console.mjs', '实际: ' + buildScript);
  check('package.json 声明 build:console:check 带 --check', pkg.scripts['build:console:check'] === 'node scripts/build-console.mjs --check', '实际: ' + pkg.scripts['build:console:check']);
  const buildEntry = (typeof buildScript === 'string' ? buildScript.split(/\s+/).slice(1) : ['scripts/build-console.mjs']);

  const cDir = path.join(TMP, 'console');
  write(path.join(cDir, 'scripts/build-console.mjs'), fs.readFileSync(path.join(ROOT, 'scripts/build-console.mjs'), 'utf8'));
  fs.mkdirSync(path.join(cDir, 'public'), { recursive: true });
  write(path.join(cDir, 'src/console-ui/index.html'), [
    '<!doctype html>',
    '<html><head><style>',
    '<!-- include styles/app.css -->',
    '</style></head><body>',
    '<!-- include views/home.html -->',
    '<script>',
    '<!-- include main.js -->',
    '</script>',
    '</body></html>',
  ].join('\n') + '\n');
  write(path.join(cDir, 'src/console-ui/main.js'), "document.body.dataset.console = 'synthetic-4j';\n");
  write(path.join(cDir, 'src/console-ui/styles/app.css'), 'body { color: #123456; }\n');
  write(path.join(cDir, 'src/console-ui/views/home.html'), '<main id="home">合成夹具</main>\n');
  write(path.join(cDir, 'node_modules/@rollup/wasm-node/package.json'), JSON.stringify({ name: '@rollup/wasm-node', version: '0.0.0', type: 'module', main: 'index.js', exports: './index.js' }));
  write(path.join(cDir, 'node_modules/@rollup/wasm-node/index.js'), [
    "import fs from 'node:fs';",
    'export async function rollup(options) {',
    "  if (!options || typeof options.onwarn !== 'function') throw new Error('mock rollup: onwarn missing');",
    '  return {',
    '    async generate(outputOptions) {',
    "      if (!outputOptions || outputOptions.format !== 'iife') throw new Error('mock rollup: format should be iife');",
    "      const code = fs.readFileSync(options.input, 'utf8');",
    "      return { output: [{ type: 'chunk', code }] };",
    '    },',
    '    async close() {},',
    '  };',
    '}',
    '',
  ].join('\n'));

  let r = runNode(buildEntry, cDir, cleanEnv());
  check('build-console 生成成功', r.code === 0, 'exit=' + r.code + ' ' + (r.err || r.out).slice(0, 300));
  const htmlPath = path.join(cDir, 'public/console.html');
  const html = fs.existsSync(htmlPath) ? fs.readFileSync(htmlPath, 'utf8') : '';
  check('生成的 console.html 内联了脚本/样式/视图', html.includes('synthetic-4j') && html.includes('color: #123456') && html.includes('id="home"'), html.slice(0, 200));
  check('生成的 console.html 使用 CRLF', html.includes('\r\n'), '未找到 CRLF');
  r = runNode([...buildEntry, '--check'], cDir, cleanEnv());
  check('build-console --check 一致时通过', r.code === 0, 'exit=' + r.code + ' ' + (r.err || '').slice(0, 200));
  fs.writeFileSync(htmlPath, html.replace(/\r\n/g, '\n'));
  r = runNode([...buildEntry, '--check'], cDir, cleanEnv());
  check('build-console --check 容忍仅 LF/CRLF 差异', r.code === 0, 'exit=' + r.code + ' ' + (r.err || '').slice(0, 200));
  fs.writeFileSync(htmlPath, html + '<!-- drift -->\r\n');
  r = runNode([...buildEntry, '--check'], cDir, cleanEnv());
  check('build-console --check 产物漂移时失败', r.code !== 0, 'exit=' + r.code);
  r = runNode(buildEntry, cDir, cleanEnv());
  check('build-console 重新生成修复漂移', r.code === 0, 'exit=' + r.code);
  r = runNode([...buildEntry, '--check'], cDir, cleanEnv());
  check('修复后 --check 通过', r.code === 0, 'exit=' + r.code);
  write(path.join(cDir, 'src/console-ui/main.js'), "document.write('</script>');\n");
  r = runNode(buildEntry, cDir, cleanEnv());
  check('build-console 拒绝未转义的结束标签', r.code !== 0 && /结束标签/.test(r.err), 'exit=' + r.code + ' ' + r.err.slice(0, 200));
  write(path.join(cDir, 'src/console-ui/main.js'), "document.body.dataset.console = 'synthetic-4j';\n");

  // ---------- 2. run-upgrade-tests.mjs 行为 ----------
  const uDir = path.join(TMP, 'upgrade');
  const uScripts = path.join(uDir, 'scripts');
  const runnerSrc = fs.readFileSync(path.join(ROOT, 'scripts/run-upgrade-tests.mjs'), 'utf8');
  write(path.join(uScripts, 'run-upgrade-tests.mjs'), runnerSrc);
  write(path.join(uScripts, 'test-all.mjs'), fs.readFileSync(path.join(ROOT, 'scripts/test-all.mjs'), 'utf8'));
  const marker = path.join(uDir, 'marker.jsonl');
  const markerEnv = { QQB_MARKER_FILE: marker };
  const recLines = (file, extraCheck) => [
    "import fs from 'node:fs';",
    "const rec = { file: '" + file + "', pid: process.pid, ppid: process.ppid, live: process.env.QQ_BRIDGE_TEST_LIVE, nested: process.env.QQB_UPGRADE_RUNNER, cwd: process.cwd(), args: process.argv.slice(2) };",
    "fs.appendFileSync(process.env.QQB_MARKER_FILE, JSON.stringify(rec) + '\\n');",
    extraCheck,
    '',
  ].join('\n');
  write(path.join(uScripts, 'test-upgrade-alpha.mjs'), recLines('test-upgrade-alpha.mjs', "if (rec.live !== '0' || rec.nested !== '1') process.exit(3);"));
  write(path.join(uScripts, 'test-four-beta.mjs'), recLines('test-four-beta.mjs', "if (rec.live !== '0' || rec.nested !== '1') process.exit(4);"));
  write(path.join(uScripts, 'test-gamma.mjs'), [
    "import fs from 'node:fs';",
    "fs.appendFileSync(process.env.QQB_MARKER_FILE, JSON.stringify({ file: 'test-gamma.mjs', pid: process.pid }) + '\\n');",
    '',
  ].join('\n'));
  write(path.join(uScripts, 'test-console.mjs'), 'process.exit(0);\n');
  const readMarkers = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l)) : []);
  const resetMarkers = () => fs.rmSync(marker, { force: true });

  resetMarkers();
  r = runNode(['scripts/run-upgrade-tests.mjs'], uDir, cleanEnv({ ...markerEnv, QQ_BRIDGE_TEST_LIVE: '1' }));
  check('runner 全过时退出 0', r.code === 0, 'exit=' + r.code + ' ' + r.err.slice(-300));
  let marks = readMarkers(marker);
  const alpha = marks.find(m => m.file === 'test-upgrade-alpha.mjs');
  const beta = marks.find(m => m.file === 'test-four-beta.mjs');
  check('runner 分别独立运行 test-upgrade-* 与 test-four-*', marks.length === 2 && !!alpha && !!beta, JSON.stringify(marks.map(m => m.file)));
  check('runner 强制子进程离线（父进程 LIVE=1 仍被覆盖为 0）', marks.length === 2 && marks.every(m => m.live === '0'), JSON.stringify(marks.map(m => m.live)));
  check('runner 给子进程打上防递归标记', marks.length === 2 && marks.every(m => m.nested === '1'), JSON.stringify(marks.map(m => m.nested)));
  check('每个测试是独立子进程（PID 互不同且不同于父 runner）', marks.length === 2 && alpha && beta && alpha.pid !== beta.pid && alpha.ppid === beta.ppid && alpha.pid !== alpha.ppid && beta.pid !== beta.ppid, JSON.stringify(marks.map(m => ({ pid: m.pid, ppid: m.ppid }))));
  check('子进程工作目录是项目根且无多余参数', marks.length === 2 && marks.every(m => samePath(m.cwd, uDir) && m.args.length === 0), JSON.stringify(marks.map(m => ({ cwd: m.cwd, args: m.args }))));
  check('runner 不运行不匹配的 test-*.mjs 与其他脚本', !marks.some(m => m.file === 'test-gamma.mjs'), JSON.stringify(marks.map(m => m.file)));
  check('runner 汇总输出 2/2 通过', /2\/2 通过/.test(r.out), r.out.slice(-200));

  r = runNode(['scripts/run-upgrade-tests.mjs', '--list'], uDir, cleanEnv(markerEnv));
  check('runner --list 只列 test-upgrade-* 与 test-four-*', r.code === 0 && r.out.includes('test-upgrade-alpha.mjs') && r.out.includes('test-four-beta.mjs') && !r.out.includes('test-gamma.mjs') && !r.out.includes('test-all.mjs'), r.out);

  write(path.join(uScripts, 'test-upgrade-gamma-fail.mjs'), [
    "import fs from 'node:fs';",
    "fs.appendFileSync(process.env.QQB_MARKER_FILE, JSON.stringify({ file: 'test-upgrade-gamma-fail.mjs' }) + '\\n');",
    'process.exit(7);',
    '',
  ].join('\n'));
  write(path.join(uScripts, 'test-four-delta.mjs'), [
    "import fs from 'node:fs';",
    "fs.appendFileSync(process.env.QQB_MARKER_FILE, JSON.stringify({ file: 'test-four-delta.mjs', live: process.env.QQ_BRIDGE_TEST_LIVE }) + '\\n');",
    '',
  ].join('\n'));
  resetMarkers();
  r = runNode(['scripts/run-upgrade-tests.mjs'], uDir, cleanEnv({ ...markerEnv, QQ_BRIDGE_TEST_LIVE: '1' }));
  marks = readMarkers(marker);
  check('有失败时 runner 退出 1', r.code === 1, 'exit=' + r.code);
  check('失败后仍跑完全部用例（含排在后面的 test-four-delta）', ['test-upgrade-alpha.mjs', 'test-four-beta.mjs', 'test-four-delta.mjs', 'test-upgrade-gamma-fail.mjs'].every(f => marks.some(m => m.file === f)), JSON.stringify(marks.map(m => m.file)));
  check('汇总里标出失败文件与退出码', r.out.includes('FAIL test-upgrade-gamma-fail.mjs (exit=7)') && r.out.includes('失败 1'), r.out.slice(-400));
  check('强制离线在有失败时同样生效', marks.filter(m => m.file === 'test-four-delta.mjs').every(m => m.live === '0'), JSON.stringify(marks.map(m => ({ f: m.file, live: m.live }))));

  resetMarkers();
  r = runNode(['scripts/run-upgrade-tests.mjs'], uDir, cleanEnv({ ...markerEnv, QQB_UPGRADE_RUNNER: '1' }));
  check('已在 runner 内（QQB_UPGRADE_RUNNER=1）时拒绝递归且不执行任何用例', r.code === 0 && readMarkers(marker).length === 0 && /递归/.test(r.err), 'exit=' + r.code + ' marks=' + readMarkers(marker).length + ' err=' + r.err.slice(0, 200));
  resetMarkers();
  r = runNode(['scripts/run-upgrade-tests.mjs', '--allow-nested'], uDir, cleanEnv({ ...markerEnv, QQB_UPGRADE_RUNNER: '1' }));
  check('只有 --allow-nested 才允许嵌套执行', r.code === 1 && readMarkers(marker).length === 4, 'exit=' + r.code + ' marks=' + readMarkers(marker).length);

  const slowDir = path.join(TMP, 'slow');
  write(path.join(slowDir, 'scripts/run-upgrade-tests.mjs'), runnerSrc);
  write(path.join(slowDir, 'scripts/test-four-slow.mjs'), 'setTimeout(() => {}, 5000);\n');
  r = runNode(['scripts/run-upgrade-tests.mjs', '--timeout', '0.3'], slowDir, cleanEnv());
  check('超时用例被终止并计入超时', r.code === 1 && /TIME test-four-slow\.mjs/.test(r.out) && /超时 1/.test(r.out), 'exit=' + r.code + ' out=' + r.out.slice(-300));

  const selfDir = path.join(TMP, 'self');
  write(path.join(selfDir, 'scripts/test-four-selfrunner.mjs'), runnerSrc);
  write(path.join(selfDir, 'scripts/test-upgrade-ok.mjs'), [
    "import fs from 'node:fs';",
    "fs.appendFileSync(process.env.QQB_MARKER_FILE, JSON.stringify({ file: 'test-upgrade-ok.mjs', pid: process.pid }) + '\\n');",
    '',
  ].join('\n'));
  const selfMarker = path.join(selfDir, 'marker.jsonl');
  r = runNode(['scripts/test-four-selfrunner.mjs'], selfDir, cleanEnv({ QQB_MARKER_FILE: selfMarker }));
  const selfMarks = readMarkers(selfMarker);
  check('runner 自身即使匹配 test-four-* 也不递归运行自己', r.code === 0 && selfMarks.length === 1 && selfMarks[0].file === 'test-upgrade-ok.mjs', 'exit=' + r.code + ' marks=' + JSON.stringify(selfMarks.map(m => m.file)) + ' ' + r.err.slice(-200));

  r = runNode(['scripts/test-all.mjs', '--list'], uDir, cleanEnv());
  const listOut = r.out;
  check('冻结 test-all 离线清单会包含 test-four-*/test-upgrade-* 且不含 runner 名', r.code === 0 && ['test-four-beta.mjs', 'test-four-delta.mjs', 'test-upgrade-alpha.mjs', 'test-upgrade-gamma-fail.mjs', 'test-gamma.mjs'].every(f => listOut.includes(f)) && !listOut.includes('run-upgrade-tests.mjs'), listOut.slice(-500));
  check('冻结 test-all 默认不跑 live 档（合成 test-console.mjs）', !listOut.includes('test-console.mjs'), listOut.slice(-500));

  // ---------- 3. pr-base-guard.yml 的 run 脚本真实行为（假 gh） ----------
  const ymlGuard = fs.readFileSync(path.join(ROOT, '.github/workflows/pr-base-guard.yml'), 'utf8');
  const guardBlocks = extractRunBlocks(ymlGuard);
  check('pr-base-guard.yml 恰有一个 run 脚本块', guardBlocks.length === 1 && guardBlocks[0].length > 20, 'blocks=' + guardBlocks.length);
  const gDir = path.join(TMP, 'guard');
  write(path.join(gDir, 'guard.sh'), (guardBlocks[0] || '').replace(/\r\n/g, '\n') + '\n');
  const gBin = path.join(gDir, 'bin');
  write(path.join(gBin, 'gh'), [
    '#!/usr/bin/env bash',
    'printf \'%s\\n\' "$*" >> "$QQB_GH_LOG"',
    'if [ "$1" = "api" ]; then',
    '  case "$2" in',
    '    *"/branches/dev")',
    '      if [ "$QQB_DEV_EXISTS" = "1" ]; then',
    '        exit 0',
    '      fi',
    '      if [ "$QQB_DEV_EXISTS" = "error" ]; then exit 2; fi',
    '      echo "gh: Not Found (HTTP 404)" >&2',
    '      exit 1',
    '      ;;',
    '  esac',
    'fi',
    'exit 0',
    '',
  ].join('\n'));
  function runGuard(devExists) {
    const logFile = path.join(gDir, 'gh-' + (devExists ? 'yes' : 'no') + '.log');
    fs.rmSync(logFile, { force: true });
    if (!BASH) return { code: null, out: '', err: '未找到 bash', log: [], error: new Error('no bash') };
    const env = bashEnv(gBin, { GH_TOKEN: 'fake-token', GITHUB_REPOSITORY: 'owner/repo', PR_NUMBER: '42', QQB_GH_LOG: toPosix(logFile), QQB_DEV_EXISTS: devExists === null ? 'error' : devExists ? '1' : '0' });
    const rr = spawnSync(BASH, ['guard.sh'], { cwd: gDir, encoding: 'utf8', env, timeout: 30000, windowsHide: true });
    const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split(/\r?\n/).filter(Boolean) : [];
    return { code: rr.status, out: rr.stdout || '', err: rr.stderr || '', log, error: rr.error };
  }
  check('能找到 bash 以执行 PR 守卫脚本', !!BASH, 'PATH 中没有可用 bash');
  let g = runGuard(true);
  check('PR 守卫：dev 存在时先查 dev 再把 PR 改指 dev', g.code === 0 && g.log.some(l => l.startsWith('api repos/owner/repo/branches/dev')) && g.log.includes('pr edit 42 --repo owner/repo --base dev'), JSON.stringify({ code: g.code, log: g.log, err: g.err.slice(0, 200), spawnError: g.error && g.error.message }));
  g = runGuard(false);
  check('PR 守卫：dev 不存在时不调用 gh pr edit', g.code === 0 && g.log.some(l => l.startsWith('api repos/owner/repo/branches/dev')) && !g.log.some(l => l.startsWith('pr edit')), JSON.stringify({ code: g.code, log: g.log, err: g.err.slice(0, 200), spawnError: g.error && g.error.message }));
  check('PR 守卫：dev 不存在时保持原目标分支并说明', g.code === 0 && /dev 分支不存在/.test(g.out), JSON.stringify({ out: g.out, err: g.err.slice(0, 200), spawnError: g.error && g.error.message }));

  g = runGuard(null);
  check('探测异常时守卫报错且不改指', g.code === 1 && !g.log.some(l => l.startsWith('pr edit')), g.err);

  // ---------- 4. ci.yml 分支与作业接线 ----------
  const ymlCi = fs.readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf8').replace(/\r\n/g, '\n');
  const patterns = extractPushBranches(ymlCi);
  const matches = b => patterns.some(p => globToRegExp(p).test(b));
  check('CI push 分支保留 main 与 dev', patterns.includes('main') && patterns.includes('dev'), JSON.stringify(patterns));
  check('CI push 兼容 local-sync-* 分支名', ['local-sync-1', 'local-sync-feat/x', 'local-sync-'].every(matches), JSON.stringify(patterns));
  check('CI push 不误匹配其他分支', ['feature/x', 'release', 'localsync-1', 'local-sync'].filter(matches).length === 0, JSON.stringify(patterns));
  for (const j of ['syntax', 'privacy', 'audit', 'console', 'upgrade']) {
    check('ci.yml 包含作业 ' + j, !!jobBlock(ymlCi, j), '缺失');
  }
  const consoleJob = jobBlock(ymlCi, 'console') || '';
  const upgradeJob = jobBlock(ymlCi, 'upgrade') || '';
  check('console 作业执行 npm run build:console -- --check', /run: npm run build:console -- --check/.test(consoleJob), consoleJob.slice(-300));
  check('upgrade 作业用 run-upgrade-tests.mjs 逐个跑 test-upgrade-*/test-four-*', /run: node scripts\/run-upgrade-tests\.mjs/.test(upgradeJob), upgradeJob.slice(-300));
  check('upgrade 作业显式强制离线（QQ_BRIDGE_TEST_LIVE: 0）', /QQ_BRIDGE_TEST_LIVE:\s*'?0'?/.test(upgradeJob), upgradeJob.slice(-300));
  check('upgrade runner 名不匹配 test-*.mjs，避开 test-all 递归', !/^test-.*\.mjs$/.test('run-upgrade-tests.mjs'));
  check('原有 CI 步骤保留（syntax/privacy/audit）', ymlCi.includes('node --check') && ymlCi.includes('node scripts/privacy-scan.mjs --tracked-only') && ymlCi.includes('npm audit --omit=dev --audit-level=high') && ymlCi.includes('run: npm run test:audit'), '原步骤缺失');
} catch (err) {
  failed++;
  console.error('FAIL 未捕获异常: ' + (err && err.stack ? err.stack : err));
} finally {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
}
console.log('\n===== four-4j 行为回归：' + passed + ' 通过 / ' + failed + ' 失败 =====');
if (failed) process.exitCode = 1;
