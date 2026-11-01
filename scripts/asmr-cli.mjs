#!/usr/bin/env node
// asmr.one 命令行：建索引 / 搜索 / 看音轨 / 学语气 / 列档案。
// 这就是「学 ASMR 语气」的手动入口，桥接里的 MCP 工具走的是同一套 src/asmr.js。
//
// 用法：
//   node scripts/asmr-cli.mjs index  --pages 10 --order dl_count
//   node scripts/asmr-cli.mjs search --q "耳舐め ささやき" --lang JPN --limit 8
//   node scripts/asmr-cli.mjs tracks --work 243448
//   node scripts/asmr-cli.mjs learn  --work 243448 --clips 3 --seconds 8 --lang ja
//   node scripts/asmr-cli.mjs styles
//   node scripts/asmr-cli.mjs preview --id <styleId>      # 用这套语气合成一句试听
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import {
  buildIndex, searchIndex, getTracks, learnStyle, listStyles, getStyle, cutWav, transcribeFile, profileAudio
} from '../src/asmr.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function args(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
      out[k] = v;
    } else {
      out._.push(a);
    }
  }
  return out;
}

const a = args(process.argv.slice(2));
const cmd = a._[0] || 'help';
const log = (m) => console.log(m);

try {
  if (cmd === 'index') {
    const r = await buildIndex(ROOT, {
      pages: Number(a.pages) || 10,
      pageSize: Number(a['page-size']) || 100,
      order: a.order || 'dl_count',
      onLog: log
    });
    log(JSON.stringify(r, null, 1));
  } else if (cmd === 'search') {
    const r = searchIndex(ROOT, {
      q: a.q || '',
      tags: a.tags ? String(a.tags).split(',') : [],
      lang: a.lang || '',
      minSeconds: Number(a.min) || 0,
      limit: Number(a.limit) || 10
    });
    if (!r.indexed) log('索引是空的，先跑：asmr-cli.mjs index --pages 10');
    log(`索引 ${r.indexed} 条，命中 ${r.hits}`);
    for (const w of r.works) {
      log(`${w.id}  ${(w.title || '').slice(0, 46)}  | ${(w.vas || []).join('/')} | ${w.duration}s | ${w.langs.join(',') || '-'} | dl ${w.dl}`);
    }
  } else if (cmd === 'tracks') {
    const r = await getTracks(a.work);
    log(`音轨 ${r.count} 条`);
    r.tracks.slice(0, Number(a.limit) || 12).forEach((t, i) => log(`${i}. ${t.title}  ${Math.round(t.duration)}s  ${t.downloadUrl ? '可下' : '无直链'}`));
  } else if (cmd === 'learn') {
    const r = await learnStyle(ROOT, {
      workId: Number(a.work),
      trackIndex: Number(a.track) || 0,
      clips: Number(a.clips) || 3,
      clipSeconds: Number(a.seconds) || 8,
      lang: a.lang || 'ja',
      onLog: log
    });
    log('参数：' + JSON.stringify(r.style.params));
    log('用词：' + JSON.stringify(r.style.lexicon));
    log('档案 id：' + r.style.id);
  } else if (cmd === 'styles') {
    const r = listStyles(ROOT);
    if (!r.count) log('还没有语气档案，先 learn 一套');
    for (const s of r.styles) {
      log(`${s.id}  ${s.lang}  ${s.params.notes}  speed=${s.params.speed} temp=${s.params.temperature}  「${s.label}」`);
    }
  } else if (cmd === 'show') {
    log(JSON.stringify(getStyle(ROOT, a.id), null, 1));
  } else if (cmd === 'cut') {
    const r = await cutWav(ROOT, { src: a.src, start: Number(a.start) || 0, seconds: Number(a.seconds) || 6, name: a.name || 'probe' });
    log(r.path);
  } else if (cmd === 'asr') {
    const r = await transcribeFile(ROOT, a.file, { lang: a.lang || 'auto', onLog: log });
    log(JSON.stringify(r, null, 1));
  } else if (cmd === 'profile') {
    const r = await profileAudio(ROOT, a.file);
    log(JSON.stringify(r, null, 1));
  } else {
    log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 12).join('\n'));
  }
} catch (error) {
  console.error('失败：' + (error?.message || error));
  process.exitCode = 1;
} finally {
  // 常驻 ASR 服务不退出会挂住进程
  const { stopAsr } = await import('../src/asmr.js');
  stopAsr();
  setTimeout(() => process.exit(process.exitCode || 0), 300);
}
