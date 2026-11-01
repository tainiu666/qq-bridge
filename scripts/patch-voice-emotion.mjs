import fs from 'node:fs';
const P = 'E:/qq-bridge/src/bridge.js';
let src = fs.readFileSync(P, 'utf8');
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const bak = P + '.bak-voicemo-' + stamp;
fs.copyFileSync(P, bak);

const HELPER = [
"        // 情绪语音：GPT-SoVITS 没有情感向量，情绪只能从「参考音 + 语速 + 采样温度 + 断句粒度」挤出来。",
"        // 同一句话每次念得一模一样最像机器人，所以再叠一层 ±2.5% 的随机抖动。",
"        const voiceEmotionParams = (t, c) => {",
"          const s = String(t || '');",
"          const clamp = (v, a, b) => Math.max(a, Math.min(b, v));",
"          let speed = 1.06, temp = 0.9, topK = 15, rep = 1.25;",
"          if (/(呜|嘛|啦|呀|好不好|抱抱|亲亲|人家|哼唧|求你)/.test(s)) { speed = 0.97; temp = 0.99; topK = 18; rep = 1.18; }",
"          else if (/(哈哈|嘿嘿|太好了|好耶|开心|爽|哇|真的假的|！！)/.test(s)) { speed = 1.12; temp = 1.0; topK = 20; rep = 1.2; }",
"          else if (/(哼|讨厌|烦|滚|别碰|谁让你|气死|过分|闭嘴|就不)/.test(s)) { speed = 1.15; temp = 0.93; topK = 12; rep = 1.15; }",
"          else if (/(困|睡觉了|累|哈欠|懒得|晚安|唔)/.test(s)) { speed = 0.93; temp = 0.82; topK = 10; rep = 1.3; }",
"          if (s.length <= 12) speed *= 0.97; else if (s.length > 60) speed *= 1.03;",
"          speed = clamp(speed * (1 + (Math.random() - 0.5) * 0.05), 0.88, 1.2);",
"          temp = clamp(temp + (Math.random() - 0.5) * 0.08, 0.6, 1.1);",
"          // 断句：短句整段一口气合成最像人；长句才四句一批，免得气息跑丢",
"          const split = s.length <= 70 ? 'cut0' : 'cut1';",
"          return {",
"            speed_factor: Number(speed.toFixed(3)),",
"            temperature: Number(temp.toFixed(3)),",
"            top_k: Math.round(clamp(topK, 5, 30)),",
"            top_p: clamp(Number(c && c.cloneTopP) || 0.95, 0.5, 1),",
"            repetition_penalty: Number(clamp(rep, 1, 1.5).toFixed(2)),",
"            text_split_method: split",
"          };",
"        };",
""].join('\n');

const OLD = [
"          top_k: tc.cloneTopK,",
"          top_p: tc.cloneTopP,",
"          temperature: tc.cloneTemperature,",
"          speed_factor: tc.cloneSpeed,",
"          repetition_penalty: tc.cloneRepPenalty,"].join('\n');
const NEW = [
"          top_k: ev.top_k,",
"          top_p: ev.top_p,",
"          temperature: ev.temperature,",
"          speed_factor: ev.speed_factor,",
"          repetition_penalty: ev.repetition_penalty,"].join('\n');

let ok = [];
if (!src.includes('voiceEmotionParams')) {
  const i = src.indexOf('        const cloneBody = {');
  if (i < 0) throw new Error('找不到 cloneBody 锚点');
  src = src.slice(0, i) + HELPER + '        const ev = voiceEmotionParams(plain, tc);\n' + src.slice(i);
  ok.push('helper');
} else ok.push('helper已存在');
if (src.includes(OLD)) { src = src.replace(OLD, NEW); ok.push('params'); } else ok.push('params缺失');
const OLD2 = '          text_split_method: tc.cloneTextSplit,';
if (src.includes(OLD2)) { src = src.replace(OLD2, '          text_split_method: ev.text_split_method,'); ok.push('split'); } else ok.push('split缺失');

const OLD3 = '语音要短、要像说话（5~60 字，带语气词和停顿），别把书面大段话念成播报。';
const NEW3 = '语音要像刚张嘴说话：一句话 8~40 字、全用口语词、至少带一个语气词（啊/嘛/啦/呀/哦/诶/哼/呜/欸），句尾不要堆整齐的句号，允许「…」「～」表示拖音；情绪靠词带出来（撒娇就软、开心就快带笑音、生气就短促带「哼」），不要写括号旁白、不要念 emoji/颜文字/数字/英文缩写、不要念书面长句和列表，别把大段话念成播报。';
if (src.includes(OLD3)) { src = src.replace(OLD3, NEW3); ok.push('prompt'); } else ok.push('prompt缺失');

fs.writeFileSync(P, src);
console.log('PATCHED', ok.join(','), 'bak=' + bak);
