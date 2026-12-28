// Capture synthetic translation problems at the existing policy boundary.
// These records deliberately exclude scene identities and editor data.
import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { casesV1, sample } from './pcb-cases-v1.mjs';
const { placementPolicy } = await import('../src/pcb/peripheralPolicy.ts');
const { solvePeripherals } = await import('../src/pcb/peripheralSolver.ts');
const file=new URL('../../eda-core/src/fixtures.txt',import.meta.url);
const box=b=>[b.minXNm,b.minYNm,b.maxXNm,b.maxYNm];
const point=p=>[p.xNm,p.yNm];
const {values}=parseArgs({options:{update:{type:'boolean'},replay:{type:'boolean'},scene:{type:'string'}}});
if(values.update && (values.replay || values.scene!==undefined))throw Error('Use --update alone for synthetic fixtures');
const cases=casesV1();
cases.push(['crowded',sample(Array.from({length:20},(_,i)=>[(i%10-4.5)*.7,i<10?3.7:-3.7,2.1,1.2,i%2?1:-1]))]);
for(let i=0;i<8;i++) {
  const rows=Array.from({length:4+i},(_,k)=>{
    const t=(Math.floor(k/4)-1)*1.4,v=k%4<2?3.65:-3.65;
    return [...(k%2?[t,v]:[v,t]),1.5+.12*i,.8+.1*(k%3),(k+i)%2?1:-1];
  });
  cases.push(['sides-'+i,sample(rows,[[5.4,0,1,2],[-6,-1,1,3],[0,5,.9,2]])]);
}
function encode(name,input,moves) {
  const {usable,anchor,obstacles,parts,gapNm,gridNm,maxReachNm}=input;
  const fields=[name,...box(usable),...box(anchor),gapNm,gridNm,maxReachNm,obstacles.length,
    ...obstacles.flatMap(box),parts.length,...parts.flatMap(p=>[p.id,...box(p.bounds),...point(p.pin),...point(p.target)]),
    moves.length,...moves.flatMap(m=>[m.id,m.dxNm,m.dyNm])];
  if(fields.some(x=>typeof x==='number'&&!Number.isSafeInteger(x)))throw Error('Non-integer fixture');
  return fields.join(' ');
}
const lines=[];
for(const [name,scene] of cases) {
  let input;
  const {moves}=placementPolicy(scene).check(problem=>{
    input=structuredClone(problem);
    return solvePeripherals(problem);
  });
  lines.push(encode(name,input,moves));
}
const contents=lines.join('\n')+'\n';
if(values.update)await writeFile(file,contents);
else if((await readFile(file,'utf8')).replaceAll('\r\n','\n')!==contents)throw Error('TypeScript placement reference changed');
console.log(lines.length,'synthetic placement fixtures');

// Instrument the offline bundle only. Snapshot each result before its caller
// can append separately fitted neighbours to the returned array.
async function replay() {
  const dir = fileURLToPath(new URL('../src/pcb/', import.meta.url));
  const entry = path.join(dir, '__record_entry__.ts');
  const solver = path.join(dir, 'peripheralSolver.ts');
  const result = await Bun.build({
    entrypoints: [entry],
    format: 'esm',
    target: 'node',
    files: {
      [entry]: `export {comparePeripherals} from './peripheralPlan.ts'; export {calls} from './peripheralSolver.js';`,
    },
    plugins: [{
      name: 'record-translation',
      setup(b) {
        b.onResolve({ filter: /^\.\/peripheralSolver\.js$/ }, () => ({ path: 'record', namespace: 'probe' }));
        b.onLoad({ filter: /^record$/, namespace: 'probe' }, () => ({
          loader: 'ts',
          contents: `
        import {solvePeripherals as solve} from ${JSON.stringify(solver)};
        export const calls=[];
        export function solvePeripherals(problem){
          const moves=solve(problem);
          calls.push(structuredClone([problem,moves]));
          return moves;
        }`,
        }));
      },
    }],
  });
  if (!result.success) throw Error('Bun.build failed: ' + result.logs.map((l) => l.message || String(l)).join('\n'));
  const mod = await import('data:text/javascript;base64,' + Buffer.from(await result.outputs[0].arrayBuffer()).toString('base64'));
  const records=[];
  if(values.scene!==undefined) {
    const {version,scene,discover,toggled}=JSON.parse(await readFile(values.scene,'utf8'));
    if(version!==1 || !Array.isArray(scene?.silk) || !scene.parts.every(p=>p.frame) ||
      (toggled!==undefined && (!Array.isArray(toggled)|| !toggled.every(x=>typeof x==='string'))))
      throw Error('Expected a version 1 scene with frames, silk and optional toggled references');
    cases.push(['local',scene,toggled??(discover===true?[]:undefined)]);
  }
  for(const [name,scene,toggled] of cases) {
    mod.comparePeripherals(scene,toggled);
    if(!mod.calls.length)throw Error('No solver calls captured for '+name);
    for(const [i,[problem,moves]] of mod.calls.entries()){
      // Preserve JS ordering while dropping editor IDs from all diagnostics.
      const ids=new Map(problem.parts.map(p=>p.id).sort().map((id,j)=>[id,String(j).padStart(6,'0')]));
      for(const item of [...problem.parts,...moves])item.id=ids.get(item.id);
      records.push(encode(name+'-'+i,problem,moves));
    }
    mod.calls.length=0;
  }
  const manifest=fileURLToPath(new URL('../../eda-core/Cargo.toml',import.meta.url));
  const test=spawnSync('cargo',['test','--manifest-path',manifest,'--offline','--locked','-j','1','--lib',
    '--','--ignored','--exact','tests::replay','--nocapture','--test-threads=1'],
    {input:records.join('\n')+'\n',encoding:'utf8',stdio:['pipe','pipe','inherit'],windowsHide:true});
  if(test.error)throw test.error;
  process.stdout.write(test.stdout);
  if(test.status!==0 || !test.stdout.includes(`${records.length} solver calls matched`))
    throw Error('Rust replay failed or incomplete');
}
if(values.replay || values.scene!==undefined)await replay();
