const fs = require('fs');
const { execFileSync } = require('child_process');
const ASR = 'E:/qq-bridge/state/voices/_raw/asr.json';
const RAW = 'E:/qq-bridge/state/voices/_raw/BV1b9vZBNEz1.wav';
const FF = 'E:/ffmpeg/ffmpeg.exe';
const lines = JSON.parse(fs.readFileSync(ASR, 'utf8'));

// 合并相邻句成 5~9 秒的窗口：句子间隙 <=0.7s 视为连着说
const cands = [];
for (let i = 0; i < lines.length; i++) {
  let s = lines[i].s, e = lines[i].e, txt = lines[i].t;
  for (let j = i + 1; j < lines.length; j++) {
    if (lines[j].s - e > 0.7) break;
    e = lines[j].e; txt += lines[j].t;
    if (e - s > 9) break;
  }
  const dur = e - s;
  if (dur >= 5 && dur <= 9.5) cands.push({ s, e, dur: +dur.toFixed(2), txt, score: txt.length / dur });
}
cands.sort((a, b) => b.score - a.score);
const picked = [];
for (const c of cands) {
  if (picked.some(p => Math.abs(p.s - c.s) < 12)) continue;
  picked.push(c);
  if (picked.length >= 3) break;
}
console.log('CANDS ' + cands.length + ' -> ' + picked.map(p => p.s + '-' + p.e).join(' , '));

(async () => {
  const out = [];
  for (let n = 0; n < picked.length; n++) {
    const c = picked[n];
    const cutWav = 'F:/tts/refs/cand' + (n + 1) + '.wav';
    execFileSync(FF, ['-y', '-ss', String(c.s), '-to', String(c.e), '-i', RAW, '-ac', '1', '-ar', '32000', cutWav], { stdio: 'pipe', timeout: 120000 });
    const res = await fetch('http://127.0.0.1:9880/tts', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '爸爸，你听听这个声音是不是你要的那个人。', text_lang: 'zh', ref_audio_path: cutWav.replace(/\//g, '/'), prompt_text: c.txt, prompt_lang: 'zh', media_type: 'wav', text_split_method: 'cut5', streaming_mode: false }),
      signal: AbortSignal.timeout(200000)
    });
    const buf = Buffer.from(await res.arrayBuffer());
    const outPath = 'F:/tts/refs/sample' + (n + 1) + '.wav';
    if (!res.ok) { console.log('FAIL', n + 1, res.status, buf.toString('utf8').slice(0, 200)); continue; }
    fs.writeFileSync(outPath, buf);
    out.push({ n: n + 1, outPath, dur: c.dur, text: c.txt, bytes: buf.length });
    console.log('OK', n + 1, c.s + '-' + c.e, buf.length);
  }
  fs.writeFileSync('E:/qq-bridge/state/voices/_raw/picked.json', JSON.stringify({ picked, out }, null, 1), 'utf8');

  // 三条样音直接发到私聊，让用户挑
  const cfg = JSON.parse(fs.readFileSync('E:/qq-bridge/config.json', 'utf8'));
  const base = String((cfg.snowluma && cfg.snowluma.httpUrl) || 'http://127.0.0.1:3000').replace(/\/+$/, '');
  const tok = (cfg.snowluma && cfg.snowluma.accessToken) || '';
  for (const o of out) {
    const r = await fetch(base + '/send_private_msg', {
      method: 'POST', headers: { 'content-type': 'application/json', ...(tok ? { authorization: 'Bearer ' + tok } : {}) },
      body: JSON.stringify({ user_id: 2861213709, message: [{ type: 'text', data: { text: '样本' + o.n + '：' } }, { type: 'record', data: { file: o.outPath } }] }),
      signal: AbortSignal.timeout(90000)
    });
    const b = await r.json().catch(() => ({}));
    console.log('SEND', o.n, r.status, b.status, b.retcode);
  }
})();
