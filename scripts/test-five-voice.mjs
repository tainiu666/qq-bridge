import { offlinePython } from './offline-python.mjs';
// 第四批验收：繁简统一 / ffmpeg 优先级 / 语音默认值消重
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { transcriptCoverage } from '../src/voice-tune-select.js';
import { resolveFfmpeg, FFMPEG_PROJECT_EXE } from '../src/ffmpeg-path.js';
import { DEFAULT_VOICE_REF } from '../src/voice-defaults.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');
let failed = 0;
const ok = (cond, msg) => { if (cond) console.log('ok - ' + msg); else { failed++; console.error('FAIL - ' + msg); } };

// 1 繁简统一
ok(transcriptCoverage('這隻貓吃飯', '这只猫吃饭') === 1, 'JS transcriptCoverage 繁简归一');
ok(transcriptCoverage('陽們馬來', '阳们马来') === 1, 'JS transcriptCoverage 多字繁简归一');
ok(/from voice_coverage import transcript_coverage/.test(read('scripts/voice-tune-measure.py')), 'measure.py 复用共享覆盖率实现');
ok(!/E:[\\/]+ffmpeg/i.test(read('scripts/voice-tune-measure.py')), 'measure.py 无机器特定 ffmpeg 路径');
const py = offlinePython();
{
  const r = spawnSync(py, ['-B', path.join(root, 'scripts', 'voice_coverage.py'), '這隻貓吃飯', '这只猫吃饭'], { encoding: 'utf8', windowsHide:true });
  ok(r.status === 0 && Math.abs(Number(r.stdout.trim()) - transcriptCoverage('這隻貓吃飯', '这只猫吃饭')) < 1e-6,
    'Python 与 JS 繁简覆盖率一致');
}

// 2 ffmpeg 优先级
const bridge = read('src/bridge.js');
ok(/ffmpegPath:\s*v\.ffmpegPath \|\| process\.env\.FFMPEG_PATH \|\| null/.test(bridge), 'voiceCfg 配置优先于环境变量');
ok(!/process\.env\.FFMPEG_PATH \|\| cfg\.socialV2\?\.voice\?\.ffmpegPath/.test(bridge), 'bridge 其余站点不再环境变量优先');
ok(/resolveFfmpeg\(voiceCfg\(\)\.ffmpegPath\)/.test(bridge), 'Python 子进程注入已解析 ffmpeg');
for (const rel of ['scripts/voice-postprocess.py', 'scripts/wet-clip.py', 'scripts/wet-inject.py', 'scripts/breath-inject.py']) {
  const s = read(rel);
  ok(!/E:[\\/]+ffmpeg/i.test(s), rel + ' 无 E:/ffmpeg 硬编码');
  ok(/os\.environ\.get\(['"]FFMPEG_PATH['"],\s*['"]ffmpeg['"]\)/.test(s), rel + ' 默认回退 PATH 的 ffmpeg');
}
const tmpDir = path.join(root, '.dispatch-tmp'); fs.mkdirSync(tmpDir, { recursive: true });
const exe = path.join(tmpDir, 'ffmpeg-test-exe-' + process.pid + (process.platform === 'win32' ? '.exe' : ''));
fs.writeFileSync(exe, '');
const saved = process.env.FFMPEG_PATH;
try {
  process.env.FFMPEG_PATH = path.join(tmpDir, 'nope-ffmpeg');
  ok(resolveFfmpeg({ ffmpegPath: exe }) === exe, '显式配置压过环境变量');
  process.env.FFMPEG_PATH = exe;
  ok(resolveFfmpeg({}) === exe, '无配置时环境变量生效');
  delete process.env.FFMPEG_PATH;
  const fb = resolveFfmpeg({ ffmpegPath: '' });
  ok(fb === 'ffmpeg' || fb === FFMPEG_PROJECT_EXE, '无效候选回退项目 exe 或 PATH');
} finally {
  if (saved === undefined) delete process.env.FFMPEG_PATH; else process.env.FFMPEG_PATH = saved;
  try { fs.unlinkSync(exe); } catch {}
}

// 3 默认值消重
ok(DEFAULT_VOICE_REF === 'state/voices/cute77/ref.wav', 'voice-defaults 导出默认嗓子路径');
for (const rel of ['src/bridge.js', 'src/voice-synthesis.js']) {
  const s = read(rel);
  ok(!s.includes("'state/voices/cute77/ref.wav'"), rel + ' 不再内联默认嗓子字面量');
  ok(/from '\.\/voice-defaults\.js'/.test(s), rel + ' 从 voice-defaults.js 导入');
}
ok(!/const DEFAULT_VOICE_REF\s*=/.test(read('src/voice-synthesis.js')), 'voice-synthesis 不再本地重定义');

if (failed) { console.error('FAILED ' + failed); process.exit(1); }
console.log('all ok');
