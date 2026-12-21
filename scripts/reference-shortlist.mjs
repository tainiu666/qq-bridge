import fs from 'node:fs';
import path from 'node:path';
import { rankReferences } from '../src/reference-rank.js';

const dir=path.resolve(process.argv[2]);
const read=p=>JSON.parse(fs.readFileSync(path.join(dir,'scan',p),'utf8'));
const {anchors,chosen}=read('windows.json');
const rows=chosen.map(c=>read(c.id+'.json'));
const selection={};
for(const [name,anchor] of Object.entries(anchors)){
  const ranked=rankReferences(rows.filter(c=>c.target===name&&c.cam>=0.6&&c.cps>=1.3),anchor);
  console.log(name,ranked.map(c=>[c.id,c.score.toFixed(2),c.eres,c.cam,c.mos]));
  if(ranked.length<2)throw Error('需要更多独立片段');
  const [a,b]=ranked;
  const first=a.id+'.wav',second=b.id+'.wav';
  selection[name]=[{aux:[first]},{aux:[first,second]}];
  const main=ranked.find(c=>c.cps>=1.8 && c.mos>=2.5 && !/[a-z0-9]/i.test(c.text));
  if(main)selection[name].push({main:main.id+'.wav',prompt:main.text,aux:[]});
}
if(process.argv.includes('--save'))fs.writeFileSync(path.join(dir,'selection.json'),JSON.stringify(selection,null,2),{flag:'wx'});
