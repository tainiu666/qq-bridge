// 给语音合成加「声音克隆」引擎：engine='clone' 走本地 GPT-SoVITS api_v2（127.0.0.1:9880）
const fs = require('fs');
const F = 'E:/qq-bridge/src/bridge.js';
let s = fs.readFileSync(F, 'utf8');
const bak = F + '.bak-clone-' + new Date().toISOString().replace(/[:.]/g, '-');
fs.copyFileSync(F, bak);

function must(from, to, label) {
  if (!s.includes(from)) throw new Error('锚点缺失: ' + label);
  s = s.replace(from, to);
}

// 1) ttsCfg 增加克隆字段
must(
  "      python: String(t.pythonPath || 'F:/tts/venv/Scripts/python.exe')\n    };",
  "      python: String(t.pythonPath || 'F:/tts/venv/Scripts/python.exe'),\n" +
  "      // 声音克隆：本地 GPT-SoVITS api_v2（零样本，几秒参考音就能仿嗓子）\n" +
  "      cloneUrl: String(t.cloneUrl || 'http://127.0.0.1:9880/tts'),\n" +
  "      cloneRef: String(t.cloneRef || ''),\n" +
  "      clonePrompt: String(t.clonePrompt || ''),\n" +
  "      clonePromptLang: String(t.clonePromptLang || 'zh'),\n" +
  "      cloneTextLang: String(t.cloneTextLang || 'zh'),\n" +
  "      cloneTimeoutMs: Number(t.cloneTimeoutMs) || 180000,\n" +
  "      cloneFallback: t.cloneFallback !== false\n    };", 'ttsCfg fields');

// 2) 输出扩展名随引擎变化 + 缓存戳带上克隆参数
must(
  "    const stamp = crypto.createHash('sha1').update(plain + '|' + tc.engine + '|' + tc.voice + '|' + tc.edgeRate + '|' + tc.pitch + '|' + tc.voiceMatch + '|' + tc.rate + '|' + tc.volume).digest('hex').slice(0, 16);\n" +
  "    const rel = 'tts/' + stamp + '.mp3';\n" +
  "    const outPath = path.join(outDir, stamp + '.mp3');",
  "    const stamp = crypto.createHash('sha1').update(plain + '|' + tc.engine + '|' + tc.voice + '|' + tc.edgeRate + '|' + tc.pitch + '|' + tc.voiceMatch + '|' + tc.rate + '|' + tc.volume + '|' + tc.cloneRef).digest('hex').slice(0, 16);\n" +
  "    const ext = tc.engine === 'clone' ? '.wav' : '.mp3';\n" +
  "    let rel = 'tts/' + stamp + ext;\n" +
  "    let outPath = path.join(outDir, stamp + ext);", 'stamp/ext');

// 3) fillout：克隆分支（失败可回退 edge）
must(
  "    if (tc.engine === 'edge') {",
  "    if (tc.engine === 'clone') {\n" +
  "      const refAbs = path.resolve(ROOT, tc.cloneRef);\n" +
  "      if (!tc.cloneRef || !fs.existsSync(refAbs)) throw new Error('克隆引擎缺少参考音：socialV2.voice.tts.cloneRef=' + tc.cloneRef);\n" +
  "      try {\n" +
  "        const resp = await fetch(tc.cloneUrl, {\n" +
  "          method: 'POST',\n" +
  "          headers: { 'content-type': 'application/json' },\n" +
  "          body: JSON.stringify({\n" +
  "            text: plain,\n" +
  "            text_lang: tc.cloneTextLang,\n" +
  "            ref_audio_path: refAbs,\n" +
  "            prompt_text: tc.clonePrompt,\n" +
  "            prompt_lang: tc.clonePromptLang,\n" +
  "            media_type: 'wav',\n" +
  "            text_split_method: 'cut5',\n" +
  "            streaming_mode: false\n" +
  "          }),\n" +
  "          signal: AbortSignal.timeout(tc.cloneTimeoutMs)\n" +
  "        });\n" +
  "        if (!resp.ok) { const t = await resp.text().catch(function () { return ''; }); throw new Error('HTTP ' + resp.status + ' ' + String(t).slice(0, 200)); }\n" +
  "        const buf = Buffer.from(await resp.arrayBuffer());\n" +
  "        if (buf.length < 2000) throw new Error('合成结果过小（' + buf.length + ' 字节）');\n" +
  "        fs.writeFileSync(outPath, buf);\n" +
  "        try {\n" +
  "          const oldsC = fs.readdirSync(outDir).filter(function (n) { return n.endsWith('.wav'); }).map(function (n) { return { n: n, t: fs.statSync(path.join(outDir, n)).mtimeMs }; }).sort(function (a, b) { return b.t - a.t; });\n" +
  "          for (const o of oldsC.slice(tc.keep)) { try { fs.unlinkSync(path.join(outDir, o.n)); } catch {} }\n" +
  "        } catch {}\n" +
  "        log('[tts] 克隆语音 ' + rel + '（' + plain.length + ' 字，参考 ' + path.basename(refAbs) + '）');\n" +
  "        return { path: outPath, rel: rel, cached: false };\n" +
  "      } catch (e) {\n" +
  "        if (!tc.cloneFallback) throw e;\n" +
  "        log('[tts] 克隆失败，回退 edge：' + (e && e.message ? e.message : e));\n" +
  "        tc.engine = 'edge';\n" +
  "        const stamp2 = crypto.createHash('sha1').update(plain + '|edge|' + tc.voice + '|' + tc.edgeRate + '|' + tc.pitch).digest('hex').slice(0, 16);\n" +
  "        rel = 'tts/' + stamp2 + '.mp3';\n" +
  "        outPath = path.join(outDir, stamp2 + '.mp3');\n" +
  "      }\n" +
  "    }\n\n" +
  "    if (tc.engine === 'edge') {", 'clone branch');

fs.writeFileSync(F, s, 'utf8');
console.log('PATCH_OK backup=' + bak);
