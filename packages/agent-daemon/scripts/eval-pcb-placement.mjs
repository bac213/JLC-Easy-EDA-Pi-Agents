import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import assert from 'node:assert/strict';
import { tsImport } from 'tsx/esm/api';
import { casesV1 } from './pcb-cases-v1.mjs';

// Offline only. A scene from a probe is data, never code or a write target.
const { comparePeripherals } = await tsImport('../src/pcb/peripheralPlan.ts',import.meta.url);
const { checkedProposal } = await tsImport('../src/pcb/peripheralPolicy.ts',import.meta.url);
const { values } = parseArgs({ options:{ scene:{type:'string'}, json:{type:'boolean'} } });
const samples=casesV1();
if (values.scene) {
  const {version,scene,discover}=JSON.parse(await readFile(values.scene,'utf8'));
  assert.ok(version===1 && Array.isArray(scene?.silk) && scene.parts.every(p=>p.frame),'Expected a version 1 scene with frames and silk');
  samples.push(['local',scene,discover===true?[]:undefined]);
}
const rows=[];
for (const [name,scene,decisions] of samples) {
  const input=JSON.stringify(scene);
  const first=comparePeripherals(scene,decisions);
  const {base,best,initial,score,trials,improved}=first;
  assert.deepEqual(checkedProposal(scene,()=>best.moves,decisions),best);
  assert.ok(base.moves.every(m=>best.moves.some(q=>q.id===m.id)),name+': lost a baseline part');
  const times=[];
  for (let i=0;i<5;i++) {
    const start=performance.now();
    const repeat=comparePeripherals(scene,decisions);
    times.push(performance.now()-start);
    assert.deepEqual(repeat,first,name+': nondeterministic');
  }
  assert.equal(JSON.stringify(scene),input,name+': mutated input');
  rows.push({name,initial,score,trials,improved,medianMs:+times.sort((a,b)=>a-b)[2].toFixed(2)});
}
if (values.json) console.log(JSON.stringify({version:1,rows},null,2));
else {
  const mm=x=>(x/1e6).toFixed(3);
  console.table(rows.map(({name,initial:a,score:b,trials,improved,medianMs})=>({name,count:b.count,turns:b.turns,
    'base mm':mm(a.totalNm),'best mm':mm(b.totalNm),'max mm':mm(b.maxNm),blocked:b.blocked,escape:b.escapeBlocked,
    'MST mm':mm(b.mstNm),crossings:b.crossings,mixedAxes:b.mixedAxes,trials,improved,medianMs})));
  console.log('v1 · synthetic unless local · pad centres and local MST are proxies, not routing or DRC');
}
