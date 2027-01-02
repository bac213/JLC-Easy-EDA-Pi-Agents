import {test,expect} from 'bun:test';
import {inheritCopper,planCopperBatches} from '../dist/pcb/block-first/copperBudget.js';
import {applyPatchToSceneInMemory,runLocalPatchDifftest} from '../dist/pcb/localDifftest.js';
import {previewBudgetMs,searchPlan,shareMs} from '../dist/pcb/block-first/routingBudget.js';
import {controlConfig,createControl,costSamples,decide,nextTrial,failedTrial,controlReceipt}
  from '../dist/pcb/block-first/sandboxController.js';
import {parseJointOptions,routeJoint} from '../dist/pcb/block-first/jointEscape.js';

const nm=x=>Math.round(x*1e6);
const rect=(x,y,X,Y)=>({minXNm:nm(x),minYNm:nm(y),maxXNm:nm(X),maxYNm:nm(Y)});
const scene={parts:[],board:rect(0,0,60,50),tracks:[],vias:[],obstacles:[],pours:[],silk:[],selected:[]};
const track=(net,pointsMm)=>({net,pointsMm,layer:1,widthMm:.15});
const strip=(net,n,y)=>track(net,Array.from({length:n+1},(_,i)=>[2+40*i/n,y]));
const via=(net,xMm,yMm)=>({net,xMm,yMm,holeMm:.3,diameterMm:.5});
const block=(blockId,tracks,vias=[])=>({blockId,partsWorld:[],localTracksWorld:tracks,localViasWorld:vias});
const args=placedBlocks=>({placedBlocks,scene,boardBoundsNm:scene.board,clearanceMm:.15});

test('candidate demand replaces the old 2400-segment cutoff and retains whole seams',()=>{
  const bs=[block('L',[strip('A',1230,5),strip('B',60,15)],[via('A',42,5)]),
    block('R',[strip('A',1200,8)])];
  const copy=structuredClone(bs);
  const {summary,placedBlocks}=inheritCopper(args(bs));
  expect(summary.budget.mode).toBe('single');
  expect(summary.totalTrackSegments).toBe(2490);
  expect(summary.totalVias).toBe(1);
  expect(placedBlocks).toEqual(copy);
  expect(bs).toEqual(copy);
  expect(planCopperBatches(bs,2450).batches.map(b=>[...b.nets])).toEqual([['A'],['B']]);
});
test('a conflict with a previous batch rejects both halves but preserves unrelated copper',()=>{
  const bs=[block('L',[strip('A',80,7),strip('B',35,12)]),
    block('R',[track('B',[[8,5],[8,10]])],[via('B',8,10)])];
  const result=inheritCopper(args(bs),100);
  expect(result.summary.budget.mode).toBe('batched');
  expect(result.summary.droppedNets.map(d=>d.net)).toEqual(['B','B']);
  expect(result.placedBlocks.flatMap(b=>b.localTracksWorld.map(t=>t.net))).toEqual(['A']);
  expect(result.summary.totalVias).toBe(0);
  expect(result.summary.totalTrackSegments).toBe(80);
});
test('an oversized net including its opposite via is deferred intact',()=>{
  const bs=[block('A',[strip('N',101,10),strip('Y',6,15)]),block('B',[],[via('N',42,10)])];
  const {summary}=inheritCopper(args(bs),100);
  expect(summary.budget.deferred).toEqual(['N']);
  expect(summary.droppedNets).toHaveLength(2);
  expect(summary.totalTrackSegments).toBe(6);
  expect(summary.totalVias).toBe(0);
  expect(()=>planCopperBatches(bs,Infinity)).toThrow();
  const parsed=parseJointOptions({nets:['N'],feedback:[],legacySchedule:true,maxWork:90000});
  expect(parsed.feedback).toBeUndefined();
  expect(parsed.legacySchedule).toBeUndefined();
  expect(parsed.maxWork).toBeUndefined();
});
test('incremental simulation cannot mistake a short against previous copper for a self hit',()=>{
  const a=applyPatchToSceneInMemory(scene,{addTracks:[strip('A',1,7)],addVias:[via('A',5,7)]});
  const patch={addTracks:[track('B',[[10,5],[10,8]])],addVias:[via('B',20,15)]};
  const b=applyPatchToSceneInMemory(a,patch);
  expect(new Set(b.tracks.map(t=>t.id)).size).toBe(2);
  expect(new Set(b.vias.map(t=>t.id)).size).toBe(2);
  expect(runLocalPatchDifftest({scene:a,patch}).d1NewShorts.length).toBeGreaterThan(0);
});
function part(ref,x,y,net) {
  const bounds=rect(x-1,y-1,x+1,y+1);
  return {ref,id:ref,bounds,frame:bounds,layer:1,rotation:0,xNm:nm(x),yNm:nm(y),holes:[],fixed:false,
    pins:[{net,number:'1',id:ref+'.1',layer:1,xNm:nm(x),yNm:nm(y),bounds:rect(x-.3,y-.3,x+.3,y+.3)}]};
}
const parts=[part('U1',5,6,'A'),part('U2',12,6,'A'),part('U3',5,14,'B'),part('U4',12,14,'B')];
const local={...scene,parts};
const owners=[{blockId:'L',refs:['U1','U3']},{blockId:'R',refs:['U2','U4']}];
test('the estimator responds to topology, layers, observed timeouts and explicit ceilings',()=>{
  const basic=searchPlan(local,[{blockId:'both',refs:parts.map(p=>p.ref)}],['A','B']);
  const mixed=searchPlan(local,owners,['A','B']);
  expect(mixed.budget.crossings).toBe(2);
  expect(basic.budget.crossings).toBe(0);
  const feedback=costSamples({attempts:[{block:'L',units:10,elapsed_ms:600,timeout:true},
    {block:'L',units:2,elapsed_ms:10,timeout:false}]});
  expect(feedback).toEqual([{block:'L',units:12,elapsed_ms:610,timeout:true}]);
  const observed=searchPlan(local,owners,['A','B'],{budget_ms:1234,feedback});
  expect(observed.budget.limit_ms).toBe(1234);
  expect(observed.jobs[0].units).toBeGreaterThan(observed.jobs[1].units);
  expect(shareMs(8000,[10,90])).toBeLessThan(shareMs(8000,[90,10]));
  expect(shareMs(8000,[10])).toBe(8000);
  expect(shareMs(-1,[10])).toBe(0);
  expect(previewBudgetMs(parts,100,1)).toBeGreaterThan(previewBudgetMs(parts,100,3));
  expect(previewBudgetMs(parts,1000,1)).toBe(30000);
  expect(previewBudgetMs(parts,1,2)).toBe(5000);
});
test('priority and ordinary stages both get time, and all acceptance checks still run',async()=>{
  const placed=[{...block('L',[]),partsWorld:parts.map(p=>({id:p.id,ref:p.ref,layer:1,
    xMm:p.xNm/1e6,yMm:p.yNm/1e6,rotationDeg:0}))}];
  const limits=[];
  const {report}=await routeJoint({scene:local,placed,nets:['A','B'],first_nets:{L:['B']},budget_ms:2000},
    async(_scene,opts)=>{
      limits.push(opts.timeout_ms);
      const n=opts.nets[0],y=n==='A'?6:14;
      return {patch:{addTracks:[track(n,[[5,y],[12,y]])]},unresolved:[]};
    });
  expect(report.status).toBe('verified');
  expect(report.search_budget.limit_ms).toBe(2000);
  expect(report.attempts.map(a=>a.nets)).toEqual([['B'],['A']]);
  expect(limits[0]).toBeLessThanOrEqual(1000);
  expect(limits[1]).toBeGreaterThan(limits[0]);
  expect(limits[1]).toBeLessThanOrEqual(2000);
});
test('an automatic controller stops at a plateau without changing explicit user limits',()=>{
  const config=controlConfig({}, {nets:['A','B']},{},[],['L','R'],{scene:local,blocks:owners});
  let c=createControl('f',config);
  expect(c.config.automatic).toBe(true);
  for (let i=0;i<3;i++) c=decide(c,nextTrial(c),failedTrial('geometry','geometry'));
  expect(nextTrial(c)).toBeUndefined();
  expect(controlReceipt(c).budget.remaining_solver_ms).toBe(0);
  const fixed=controlConfig({max_trials:8},{nets:['A','B'],budget_ms:4000},{},[],['L','R'],{scene:local,blocks:owners});
  expect(fixed.limit).toBe(8);
  expect(fixed.joint.budget_ms).toBe(4000);
  expect(fixed.autoRounds).toBeUndefined();
});
