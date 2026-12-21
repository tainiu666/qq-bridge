import fs from 'node:fs';
import path from 'node:path';
import {randomBytes,createCipheriv,createDecipheriv,createHash} from 'node:crypto';
import {atomicWriteText} from '../config-store.js';
import {encodeJournal,decodeJournal} from './journal.js';

// 加密回放与产生它的情绪文件绑定。任何一方缺失、损坏或版本不一致时放弃历史重算。
export function openLedger(root) {
  const keyFile=path.join(root,'emotion-replay.key');
  const file=path.join(root,'emotion-replay.bin');
  const state=path.join(root,'emotion.json');
  function key(create) {
    if (create && !fs.existsSync(keyFile)) fs.writeFileSync(keyFile,randomBytes(32),{flag:'wx',mode:0o600});
    const k=fs.readFileSync(keyFile);
    if (k.length!==32) throw Error('回放密钥异常');
    return k;
  }
  const tag=()=>createHash('sha256').update(fs.readFileSync(state)).digest();
  return {
    load(now) {
      if (!fs.existsSync(file)) return [];
      if (fs.statSync(file).size>8*1024*1024) throw Error('回放过大');
      const raw=Buffer.from(fs.readFileSync(file,'utf8'),'base64');
      const cipher=createDecipheriv('aes-256-gcm',key(false),raw.subarray(0,12));
      cipher.setAAD(tag());
      cipher.setAuthTag(raw.subarray(12,28));
      return decodeJournal(Buffer.concat([cipher.update(raw.subarray(28)),cipher.final()]),now);
    },
    save(entries,now,encoded) {
      if (!entries.length) { fs.rmSync(file,{force:true}); return; }
      const iv=randomBytes(12);
      const cipher=createCipheriv('aes-256-gcm',key(true),iv);
      cipher.setAAD(tag());
      const bytes=Buffer.concat([cipher.update(encoded || encodeJournal(entries,now)),cipher.final()]);
      atomicWriteText(file,Buffer.concat([iv,cipher.getAuthTag(),bytes]).toString('base64'));
    }
  };
}
