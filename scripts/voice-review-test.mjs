// 语音自检审核的回归用例（自包含：自己用 ffmpeg 造音频，不依赖任何历史文件）。
//   node scripts/voice-review-test.mjs
// 退出码 0 = 全部通过。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { reviewVoiceAudio } from '../src/voice-review.js';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const FF = process.env.FFMPEG_PATH || 'E:/ffmpeg/ffmpeg.exe';
const dir = path.join(ROOT, 'audio', 'review-test');
fs.mkdirSync(dir, { recursive: true });

function make(name, args) {
  const out = path.join(dir, name);
  const r = spawnSync(FF, ['-y', '-hide_banner', '-loglevel', 'error', ...args, out], { encoding: 'utf8', timeout: 60000 });
  if (r.status !== 0 || !fs.existsSync(out)) throw new Error('造音频失败 ' + name + '：' + String(r.stderr || '').slice(0, 200));
  return out;
}

const silent = make('silent.wav', ['-f', 'lavfi', '-i', 'anullsrc=r=32000:cl=mono', '-t', '4', '-c:a', 'pcm_s16le']);
const tone = make('tone.wav', ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=32000:duration=4', '-c:a', 'pcm_s16le']);
const longTrail = make('longtrail.wav', ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=32000:duration=1', '-af', 'apad=pad_dur=9', '-c:a', 'pcm_s16le']);

const LONG = '这是一句用来测试的普通中文句子，大概有三十多个字，正常念完需要七八秒钟。';

const cases = [
  { name: '整条静音必须拦下', file: silent, text: LONG, expect: false },
  { name: '人声明显偏少必须拦下（4 秒垫 40 字）', file: tone, text: LONG, expect: false },
  { name: '短句正常应放行', file: tone, text: '好哦，我在呢。', expect: true },
  { name: '尾部一长段空白必须拦下', file: longTrail, text: '好哦，我在呢。', expect: false },
];

const rows = [];
let failed = 0;
for (const c of cases) {
  const r = await reviewVoiceAudio(c.file, { text: c.text, lang: 'zh', ffmpegPath: FF });
  const pass = c.expect === r.ok;
  if (!pass) failed += 1;
  rows.push({ 用例: c.name, 期望: c.expect ? '放行' : '拦下', 实际: r.ok ? '放行' : '拦下', 结论: pass ? 'OK' : 'FAIL', 判词: r.verdict, 说明: r.summary });
}

try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
console.log(JSON.stringify({ 失败: failed, 用例: rows }, null, 1));
process.exit(failed ? 1 : 0);
