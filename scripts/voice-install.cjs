// 装一个新音色：把任意音频转成克隆引擎要的参考音，并切成当前音色。
// 用法：node scripts/voice-install.cjs <音频文件> <音色名> "<这段音频里说的原话>"
// 产物：state/voices/<音色名>/ref.wav + ref.txt，并把 config.json 的
//       socialV2.voice.tts.cloneRef / clonePrompt 指过去（重启桥接后生效）。
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const FF = 'E:/ffmpeg/ffmpeg.exe';
const ROOT = 'E:/qq-bridge';
const [src, name, prompt] = process.argv.slice(2);
if (!src || !name || !prompt) {
  console.error('用法：node scripts/voice-install.cjs <音频文件> <音色名> "<参考音原话>"');
  process.exit(2);
}
if (!fs.existsSync(src)) { console.error('找不到音频：' + src); process.exit(2); }
const dir = path.join(ROOT, 'state', 'voices', name.replace(/[^\w\u4e00-\u9fff-]/g, ''));
fs.mkdirSync(dir, { recursive: true });
const out = path.join(dir, 'ref.wav');
execFileSync(FF, ['-y', '-i', src, '-ar', '32000', '-ac', '1', '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11', out], { stdio: 'pipe', timeout: 120000 });
const sz = fs.statSync(out).size;
if (sz < 20000) { console.error('参考音太短或转码失败（' + sz + ' 字节），至少 5 秒清晰人声'); process.exit(1); }
fs.writeFileSync(path.join(dir, 'ref.txt'), prompt, 'utf8');

const cfgPath = path.join(ROOT, 'config.json');
const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
const rel = 'state/voices/' + path.basename(dir) + '/ref.wav';
cfg.socialV2 = cfg.socialV2 || {};
cfg.socialV2.voice = cfg.socialV2.voice || {};
cfg.socialV2.voice.tts = cfg.socialV2.voice.tts || {};
cfg.socialV2.voice.tts.engine = 'clone';
cfg.socialV2.voice.tts.cloneRef = rel;
cfg.socialV2.voice.tts.clonePrompt = prompt;
fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
console.log('音色已装：' + rel + '（' + Math.round(sz / 1024) + ' KB，参考原话 ' + prompt.length + ' 字）');
console.log('重启桥接后生效：powershell.exe -NoProfile -File scripts/restart-bridge.ps1');
