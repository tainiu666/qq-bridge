const fs = require('fs');
const asr = JSON.parse(fs.readFileSync('E:/qq-bridge/state/voices/_raw/asr_clip.json', 'utf8'));
const cfg = JSON.parse(fs.readFileSync('E:/qq-bridge/config.json', 'utf8'));
const base = String((cfg.snowluma && cfg.snowluma.httpUrl) || 'http://127.0.0.1:3000').replace(/\/+$/, '');
const tok = (cfg.snowluma && cfg.snowluma.accessToken) || '';
const items = Object.keys(asr).sort();
(async () => {
  let n = 0;
  for (const ref of items) {
    n++;
    const res = await fetch('http://127.0.0.1:9880/tts', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '爸爸，你听听这个声音，是不是干净多了？', text_lang: 'zh', ref_audio_path: ref, prompt_text: asr[ref], prompt_lang: 'zh', media_type: 'wav', text_split_method: 'cut5', streaming_mode: false }),
      signal: AbortSignal.timeout(200000)
    });
    const buf = Buffer.from(await res.arrayBuffer());
    if (!res.ok) { console.log('FAIL', n, res.status, buf.toString('utf8').slice(0, 150)); continue; }
    const out = 'F:/tts/refs/clean' + n + '.wav';
    fs.writeFileSync(out, buf);
    const r = await fetch(base + '/send_private_msg', {
      method: 'POST', headers: { 'content-type': 'application/json', ...(tok ? { authorization: 'Bearer ' + tok } : {}) },
      body: JSON.stringify({ user_id: 2861213709, message: [{ type: 'text', data: { text: '干净版' + n + '：' } }, { type: 'record', data: { file: out } }] }),
      signal: AbortSignal.timeout(90000)
    });
    const b = await r.json().catch(() => ({}));
    console.log('OK', n, ref.split('/').slice(-2)[0], buf.length, 'send', b.status, b.retcode);
  }
})();
