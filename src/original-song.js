import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { resolveSongSource, matchesOriginal, downloadDirectAudio } from './song-source.js';
import { exportSongAudio } from './singing.js';
import { songStages } from './song-stages.js';

export async function prepareOriginal(root, query, {
  libDir = path.resolve(root, 'audio'), maxSeconds = 60, maxBytes = 20 * 1024 * 1024,
  resolve = resolveSongSource, download = downloadDirectAudio, onLog = () => {}, check = () => {}
} = {}) {
  const q = String(query || '').trim().replace(/[《》]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!q || q.length > 120 || /[\\/\[\]]|^[a-z]+:/i.test(q)) throw Error('请用歌名点歌，也可以加上歌手名');
  const seconds = Math.floor(Math.min(60, maxSeconds, (maxBytes - 4096) / 176400));
  if (!(seconds >= 6)) throw Error('当前语音大小或时长限制过低');
  check();
  const hit = await resolve(q, { root, original: true, onLog });
  if (!hit || !matchesOriginal(q,hit) || !/^https?:\/\//i.test(hit.url) ||
      !(hit.duration >= 60 && hit.duration <= 480)) throw Error('没找到匹配的完整原曲，请核对歌名和歌手');
  check();
  fs.mkdirSync(libDir,{recursive:true});
  const tmp = fs.mkdtempSync(path.join(libDir,'.play-'));
  const base = 'play-' + randomUUID();
  let output;
  const dispose = () => {
    for (const part of output?.segments?.length ? output.segments : output ? [output] : []) {
      try { fs.unlinkSync(path.join(libDir,part.name)); } catch {}
    }
  };
  try {
    const target = path.join(tmp,'track.wav');
    const stage = songStages(root,onLog);
    const { audio } = await stage('original', { url:hit.url, duration:hit.duration, day:Math.floor(Date.now()/86400000) },
      [], {audio:target}, async () => {
        await download({url:hit.url,headers:hit.headers,out:target,maxSeconds:481});
        return {audio:target};
      });
    check();
    output = await exportSongAudio(audio,libDir,base,{maxSeconds:481,segmentSeconds:seconds,split:true});
    if (Math.abs(output.seconds-hit.duration)>3 || output.seconds<60) throw Error('音源不完整，已停止发送');
    const clean = s => String(s || '').replace(/[\[\]\r\n]/g,'').slice(0,60);
    return {...output,original:true,title:clean(hit.title),artist:clean(hit.artist),dispose};
  } catch(error) {
    dispose();
    onLog('[play] 原曲处理失败 ' + String(error?.message).replace(/https?:\/\/\S+/g,'[音源]').slice(0,120));
    throw Error('原曲下载或分段失败，请稍后再试');
  } finally {
    fs.rmSync(tmp,{recursive:true,force:true});
  }
}
