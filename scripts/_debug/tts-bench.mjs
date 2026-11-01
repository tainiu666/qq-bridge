const body = {
  text: '爸爸今天乖不乖呀，我可是一直在等你想我。',
  text_lang: 'zh',
  ref_audio_path: 'E:/qq-bridge/state/voices/炫神3/ref.wav',
  prompt_text: '你最多算是一个我的录播，把我完者录播放上去。',
  prompt_lang: 'zh',
  streaming_mode: false,
};
const t0 = Date.now();
const res = await fetch('http://127.0.0.1:9880/tts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const buf = Buffer.from(await res.arrayBuffer());
console.log(res.status, ((Date.now() - t0) / 1000).toFixed(1) + 's', 'bytes', buf.length, res.headers.get('content-type'));
