import { test,expect } from 'bun:test';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { exampleInput } from '../scripts/whole-board-555.mjs';
import { emptyBoard,reconcile,terminals } from '../scripts/whole-board-input.mjs';
import { compareLimit } from '../scripts/whole-board-trials.mjs';
import { partitionCopper } from '../scripts/verify-whole-batches.mjs';
import { compareTerminalNames } from '../dist/pcb/block-first/physicalPlan.js';
import { boardProgress, measureRouting } from '../dist/pcb/block-first/routingMetrics.js';
import { joinReports } from '../dist/pcb/block-first/jointCheckpoint.js';
import { parseJointOptions,routeJoint } from '../dist/pcb/block-first/jointEscape.js';
import { planPorts } from '../dist/pcb/block-first/jointPorts.js';
import { applyPatchToSceneInMemory } from '../dist/pcb/localDifftest.js';

const nm=x=>Math.round(x*1e6);
const point=(x,y)=>({xNm:nm(x),yNm:nm(y)});
const box=(x,y,X,Y)=>({minXNm:nm(x),minYNm:nm(y),maxXNm:nm(X),maxYNm:nm(Y)});
function part(ref,x,y,net='BUS') {
  const bounds=box(x-1,y-1,x+1,y+1);
  return {ref,id:ref,...point(x,y),bounds,frame:bounds,fixed:false,addIntoBom:true,holes:[],layer:1,rotation:0,
    pins:[{id:ref+'.1',number:'1',net,...point(x,y),layer:1,bounds:box(x-.3,y-.3,x+.3,y+.3)}]};
}
function world(...groups) {
  const scene={target:{project:'offline',pcb:'v46'},parts:groups.flat(),board:box(0,0,44,32),boardAreaMm2:1408,
    boardHoles:[],silk:[],selected:[],vias:[],tracks:[],obstacles:[],pours:[]};
  const placed=groups.map((g,i)=>({blockId:'B'+i,partsWorld:g.map(p=>({
    ref:p.ref,id:p.id,xMm:p.xNm/1e6,yMm:p.yNm/1e6,layer:1,rotationDeg:0})),localTracksWorld:[],localViasWorld:[]}));
  return {scene,placed,nets:['BUS']};
}
const track=(net,pointsMm)=>({net,pointsMm,widthMm:.15,layer:1});
test('only a full unique terminal set explains a rename, without editing the source',()=>{
  const design=[{A:['u1.1','U2.1']},{A:['U2.1','U3.1']}];
  const live=new Map([['$8',['U2.1','U1.1','U3.1']],['$9',['D1.1','R2.1']]]);
  const copy=structuredClone(design);
  const review=compareTerminalNames([{net:'A',pins:['U1.1','U2.1','U3.1']}],Object.fromEntries(live));
  expect(review.aliases).toEqual([{schematic:'A',pcb:'$8',terminals:3}]);
  expect(review.unaccounted_pcb).toEqual(['$9']);
  expect(()=>reconcile(design,live)).toThrow();
  expect(()=>reconcile(design,live,{'$9':['D1.2','R2.1']})).toThrow();
  expect(reconcile(design,live,{'$9':['R2.1','D1.1']}).groups.size).toBe(2);
  expect(design).toEqual(copy);
  expect(()=>reconcile([design[0]],live)).toThrow();
  expect(()=>reconcile([{A:['U1.1']}],new Map([['B',['U1.1']],['A',['U2.1']]]))).toThrow();
  expect(()=>terminals([part('U1',1,2),part('U1',3,3)])).toThrow();
});
test('empty replay keeps slots, masks and mechanical pads and refuses orphaned copper',()=>{
  const {scene}=world([part('U1',3,3)]);
  scene.boardHoles.push([point(4,5),point(6,5),point(6,6)]);
  scene.obstacles=['Pad','Line','Via','BoardVoid','Pour'].map((type,i)=>({type,id:String(i)}));
  scene.tracks=[{id:'1'}];scene.vias=[{id:'2'}];scene.pours=[{id:'4'}];
  const copy=structuredClone(scene),bare=emptyBoard(scene);
  expect(scene).toEqual(copy);
  expect(bare.obstacles.map(o=>o.type)).toEqual(['Pad','BoardVoid']);
  expect(bare.boardHoles).toEqual(scene.boardHoles);
  expect(()=>emptyBoard({...scene,tracks:[]})).toThrow();
});
test('a partly connected three-terminal tree does not get whole-net credit',()=>{
  const {scene}=world([part('U1',5,5),part('U2',10,5),part('U3',15,5),part('D1',5,12,'GND'),part('D2',10,12,'GND')]);
  const branch=xs=>applyPatchToSceneInMemory(scene,{addTracks:[track('BUS',xs.map(x=>[x,5]))]});
  expect(boardProgress(measureRouting(branch([5,10])))).toEqual({non_gnd_required:2,whole_net_connections:0,
    partial_connections:1,ambiguous_demand:0,ground_demand:1});
  const joined=branch([5,10,15]);
  expect(boardProgress(measureRouting(joined)).whole_net_connections).toBe(2);
  joined.parts[1].ref='U1';
  expect(boardProgress(measureRouting(joined)).ambiguous_demand).toBe(2);
});
test('a protruding switch outside the actual bus projection does not occupy its aperture',()=>{
  const cfg=world([part('A',9,8),part('X',30,8)],[part('B',9,18),part('Y',30,18),part('SW',3,8,'KEY')]);
  expect(planPorts(cfg).unverified[0].reason).toBe('no_separating_channel');
  const port=planPorts({...cfg,contour:true}).seams[0];
  expect(port.axis).toBe('y');
  expect(port.line_mm).toBe(13);
  cfg.scene.obstacles.push({id:'mask',type:'BoardVoid',bounds:box(13,12,26,14)});
  const split=planPorts({...cfg,contour:true}).seams[0].sites[0];
  expect(split.xMm<13||split.xMm>26).toBeTrue();
  cfg.scene.boardHoles=[[point(1,11),point(36,11),point(36,15),point(1,15)]];
  expect(planPorts({...cfg,contour:true}).unverified[0].reason).toBe('window_blocked');
});
test('replay changes only the inheritance cap, and internal experiment options cannot reach landing',async()=>{
  const cfg=world([part('A',5,8),part('B',25,8)]);
  let count=0;
  const run=async()=>{count++;return {patch:{addTracks:[track('BUS',[[5,8],[25,8]])]},unresolved:[]};};
  const {result,standard}=await compareLimit(cfg,run);
  expect(count).toBe(1);
  expect(standard.retained).toBe(1);
  expect(result.report.retained_connections).toBe(1);
  const options=parseJointOptions({nets:['BUS'],contour:true,evaluationSegmentLimit:5000});
  expect(options.contour).toBeUndefined();
  expect(options.evaluationSegmentLimit).toBeUndefined();
  const timeout=await routeJoint(cfg,async()=>{throw Error('worker request timed out');});
  expect(timeout.report.attempts[0].timeout).toBeTrue();
  expect(timeout.report.verified).toHaveLength(0);
  const limited=await routeJoint({...cfg,evaluationSegmentLimit:100},async()=>({
    patch:{addTracks:[track('BUS',Array.from({length:102},(_,i)=>[5+20*i/101,8]))]},unresolved:[]}));
  expect(limited.report.deferred_by_limit).toEqual(['BUS']);
  expect(limited.extras.addTracks).toHaveLength(0);
  expect(joinReports(limited.report,result.report).deferred_by_limit).toEqual([]);
});
test('the batch boundary never separates branches or seam vias from their original net',()=>{
  const copper={addTracks:['A','B','A'].map(net=>track(net,[[1,1],[2,1]])),addVias:[{net:'A'},{net:'B'}]};
  const groups=partitionCopper(copper,2);
  expect(groups.map(g=>[g.size,...g.nets])).toEqual([[2,'A'],[1,'B']]);
  expect(()=>partitionCopper(copper,1)).toThrow();
});
const exampleDir=fileURLToPath(new URL('../../../examples/case-02-breath-555/run-01-deepseek/project/',import.meta.url));
test.skipIf(!fs.existsSync(exampleDir))('independent two-layer 555 example reconstructs real pads and excludes power',()=>{
  const name=fs.readdirSync(exampleDir).find(f=>f.endsWith('.epro2'));
  const fixture=exampleInput(path.join(exampleDir,name));
  expect(fixture.summary).toMatchObject({pads:132,parts:48,layers:[1,2],non_ground:65,signal_demand:39,
    matching_trace_endpoints:94,checked_non_ground_pads:96});
  expect(fixture.nets).not.toContain('GND_BAT');
  expect(fixture.layout(true).placed).toHaveLength(7);
});
