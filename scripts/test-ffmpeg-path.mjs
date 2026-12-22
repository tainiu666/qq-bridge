// 离线回归：ffmpeg 路径解析统一实现（src/ffmpeg-path.js）与 voice-core 的兼容 re-export。
// 不碰真实服务；临时文件放 .tmp/ 并清理。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const shared = await import(pathToFileURL(path.join(repoRoot, 'src', 'ffmpeg-path.js')).href);
const core = await import(pathToFileURL(path.join(repoRoot, 'src', 'voice-core.js')).href);
const { resolveFfmpeg, FFMPEG_PROJECT_DIR, FFMPEG_PROJECT_EXE, FFPROBE_PROJECT_EXE } = shared;

let pass = 0;
let fail = 0;
function ok(cond, name, extra = '') {
  if (cond) { pass += 1; console.log(`  ✓ ${name}${extra ? ' — ' + extra : ''}`); }
  else { fail += 1; console.error(`  ✗ ${name}${extra ? ' — ' + extra : ''}`); }
}
function isRealFileOrBare(p) {
  if (p === 'ffmpeg') return true;
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

console.log('## 常量与模块边界');
{
  const exeName = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const probeName = process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe';
  ok(FFMPEG_PROJECT_DIR === path.resolve(repoRoot, 'tools', 'ffmpeg'), 'FFMPEG_PROJECT_DIR 指向仓库 tools/ffmpeg');
  ok(FFMPEG_PROJECT_EXE === path.join(FFMPEG_PROJECT_DIR, exeName), 'FFMPEG_PROJECT_EXE 带平台可执行名');
  ok(FFPROBE_PROJECT_EXE === path.join(FFMPEG_PROJECT_DIR, probeName), 'FFPROBE_PROJECT_EXE 带平台可执行名');
  ok(core.resolveFfmpeg === shared.resolveFfmpeg, 'voice-core.js re-export 同一个 resolveFfmpeg');
  ok(typeof core.resolveFfmpeg === 'function', 'voice-core.js 继续导出 resolveFfmpeg');
  ok(core.FFMPEG_PROJECT_DIR === FFMPEG_PROJECT_DIR && core.FFMPEG_PROJECT_EXE === FFMPEG_PROJECT_EXE
    && core.FFPROBE_PROJECT_EXE === FFPROBE_PROJECT_EXE, 'voice-core.js 继续导出路径常量');
  const hasMachinePath = (s) => s.toLowerCase().includes('e:/ffmpeg') || s.toLowerCase().includes('e:' + String.fromCharCode(92) + 'ffmpeg');
  for (const rel of ['src/ffmpeg-path.js', 'src/voice-core.js', 'src/voice-quality.js', 'src/voice-review.js']) {
    const src = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
    ok(!hasMachinePath(src), `${rel} 不含 E:/ffmpeg 机器特定路径`);
  }
  for (const rel of ['src/voice-quality.js', 'src/voice-review.js']) {
    const src = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
    ok(/import\s*\{[^}]*resolveFfmpeg[^}]*\}\s*from\s*'\.\/ffmpeg-path\.js'/.test(src), `${rel} 从 ffmpeg-path.js 引入 resolveFfmpeg`);
    ok(!/function\s+resolveFfmpeg\s*\(/.test(src), `${rel} 不再保留本地 resolveFfmpeg 副本`);
  }
  const coreSrc = fs.readFileSync(path.join(repoRoot, 'src', 'voice-core.js'), 'utf8');
  ok(/export\s*\{[^}]*resolveFfmpeg[^}]*\}/.test(coreSrc), 'voice-core.js 显式 re-export resolveFfmpeg');
  ok(!/function\s+resolveFfmpeg\s*\(/.test(coreSrc), 'voice-core.js 不再保留 resolveFfmpeg 实现');
}

console.log('## 各消费模块统一复用 ffmpeg-path.js（防回归）');
{
  const migrated = [
    'src/asmr.js',
    'src/song-source.js',
    'src/voice-clone.js',
    'src/voice-listen.js',
    'src/voice-synthesis.js',
    'src/selfcheck.js',
    'src/media/image-sender.js',
    'src/media/video-frames-route.js',
    'src/media/video-gif-route.js',
    'src/media/save-route.js',
    'src/media/video-clip-handler.js',
    'src/media/video-sender.js',
    'src/media/video-workers.js',
  ];
  const importRe = /import\s*\{[^}]*\b(?:resolveFfmpeg|resolveMediaFfmpegPath|FFMPEG_PROJECT_EXE)\b[^}]*\}\s*from\s*['"](?:\.\.?\/)+ffmpeg-path\.js['"]/;
  const hardcodedRe = /path\.(?:join|resolve)\([^\n]*['"]tools['"][^\n]*['"]ffmpeg['"]/;
  for (const rel of migrated) {
    const src = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
    ok(importRe.test(src), `${rel} 从 ffmpeg-path.js 引入统一解析/默认路径`);
    ok(!hardcodedRe.test(src), `${rel} 不再内联 path.join(... 'tools', 'ffmpeg' ...) 硬编码`);
  }
}

console.log('## 候选顺序与旧调用签名兼容');
const tmpRoot = path.join(repoRoot, '.tmp');
fs.mkdirSync(tmpRoot, { recursive: true });
const tmpDir = fs.mkdtempSync(path.join(tmpRoot, 'ffmpeg-path-test-'));
const oldEnv = process.env.FFMPEG_PATH;
const oldCustom = process.env.TEST_FFMPEG_PATH_ALT;
try {
  const exeA = path.join(tmpDir, process.platform === 'win32' ? 'ffmpeg-a.exe' : 'ffmpeg-a');
  const exeB = path.join(tmpDir, process.platform === 'win32' ? 'ffmpeg-b.exe' : 'ffmpeg-b');
  const exeC = path.join(tmpDir, process.platform === 'win32' ? 'ffmpeg-c.exe' : 'ffmpeg-c');
  fs.writeFileSync(exeA, 'a');
  fs.writeFileSync(exeB, 'b');
  fs.writeFileSync(exeC, 'c');
  const missing = path.join(tmpDir, 'does-not-exist-ffmpeg');
  const fallback = fs.existsSync(FFMPEG_PROJECT_EXE) ? FFMPEG_PROJECT_EXE : 'ffmpeg';

  ok(resolveFfmpeg({ ffmpegPath: exeA }) === exeA, '{ffmpegPath} 对象签名命中显式文件');
  ok(resolveFfmpeg({ explicit: exeA }) === exeA, '{explicit} 对象签名命中显式文件');
  const mediaEnv = { FFMPEG_PATH: exeB };
  const config = { socialV2: { voice: { ffmpegPath: exeA } }, voice: { ffmpegPath: exeC } };
  assert.equal(shared.resolveMediaFfmpegPath(config, mediaEnv), exeA);
  assert.equal(shared.resolveMediaFfmpegPath({ voice: config.voice }, mediaEnv), exeC);
  assert.equal(shared.resolveMediaFfmpegPath({}, mediaEnv), exeB);
  assert.equal(shared.resolveMediaFfmpegPath({ voice: { ffmpegPath: missing } }, mediaEnv), exeB);
  ok(resolveFfmpeg(exeA) === exeA, '位置参数签名（voice-quality/review 旧用法）命中显式文件');
  ok(resolveFfmpeg('ffmpeg') === 'ffmpeg', '显式 ffmpeg 直接返回裸命令名');

  process.env.FFMPEG_PATH = exeB;
  ok(resolveFfmpeg() === exeB, '无参调用读取 FFMPEG_PATH');
  ok(resolveFfmpeg({ ffmpegPath: null }) === exeB, 'ffmpegPath:null 跳过显式回落环境变量');
  ok(resolveFfmpeg(missing) === exeB, '不存在的显式路径被跳过，回落环境变量');
  ok(resolveFfmpeg({ ffmpegPath: missing }) === exeB, '不存在的 ffmpegPath 被跳过，回落环境变量');
  ok(resolveFfmpeg({ ffmpegPath: exeA }) === exeA, '显式优先于环境变量');
  ok(resolveFfmpeg({ explicit: exeA }) === exeA, 'explicit 优先于环境变量');

  process.env.TEST_FFMPEG_PATH_ALT = exeC;
  ok(resolveFfmpeg({ envVar: 'TEST_FFMPEG_PATH_ALT' }) === exeC, '对象 envVar 生效');
  ok(resolveFfmpeg({ ffmpegPath: null, envVar: 'TEST_FFMPEG_PATH_ALT' }) === exeC, '自定义环境变量优先于默认 FFMPEG_PATH');
  ok(resolveFfmpeg(undefined, { envVar: 'TEST_FFMPEG_PATH_ALT' }) === exeC, '第二参数 envVar 兼容');

  delete process.env.FFMPEG_PATH;
  ok(resolveFfmpeg() === fallback, '无显式/无环境变量时命中项目自带或回退 PATH', fallback);
  ok(resolveFfmpeg({ ffmpegPath: missing }) === fallback, '不存在的显式路径不会原样返回', fallback);
  ok(resolveFfmpeg(missing) === fallback, '位置参数不存在路径不会原样返回', fallback);
  ok(isRealFileOrBare(resolveFfmpeg({ ffmpegPath: missing })), '返回结果要么是真实文件要么是裸 ffmpeg');
  delete process.env.TEST_FFMPEG_PATH_ALT;
  process.env.FFMPEG_PATH = missing;
  ok(resolveFfmpeg() === fallback, '不存在的 FFMPEG_PATH 被跳过');
} finally {
  if (oldEnv === undefined) delete process.env.FFMPEG_PATH; else process.env.FFMPEG_PATH = oldEnv;
  if (oldCustom === undefined) delete process.env.TEST_FFMPEG_PATH_ALT; else process.env.TEST_FFMPEG_PATH_ALT = oldCustom;
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
if (fail > 0) process.exit(1);
