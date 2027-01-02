// Counterfactual stress fixture after the netlist-only forecast. Nothing here
// writes to a PCB. Reuse the v39 reconstruction and incremental solver.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { applyPatchToSceneInMemory } from '../dist/pcb/localDifftest.js';
import { buildRoute3DPatchFromScene } from '../dist/pcb/block-first/patchBuilders.js';
import { matchTerminals, screenPlacement, trial } from './pcb-layout-trials.mjs';
import { centerFromPads, freeWindows, sampleSection } from './pcb-channel-capacity.mjs';

const x = 113.25; // mid-gap in the archived placement, only used in replay
export const wave = [
  {ref:'U10',xMm:124,yMm:-64,rotationDeg:0}, {ref:'C28',xMm:118.285,yMm:-55.3,rotationDeg:90},
  {ref:'U11',xMm:140.5,yMm:-64,rotationDeg:0}, {ref:'C29',xMm:134.785,yMm:-55.3,rotationDeg:90},
];
const series = {
  open:[['wave',0],['p100',0],['baseline',0]],
  width:[3,6,12].flatMap(w=>[['wave',w],['p100',w]]),
  offset:[['wave',6,[-87.5,-72.5]],['p100',6,[-87.5,-72.5]],['wave',6,[-72]],
    ['p100',12,[-75]],['p100',18,[-80]],['wave',6,[-80]]],
  split:[['only10',0],['only11',0],['only10',9,[-75]],['only11',10,[-75]],['only10',6,[-75]],['only11',6,[-75]]],
  check:[['p100',12,[-75]],['p100',12],['wave',6,[-87.5,-72.5]],['wave',6,[-72]]],
  widen:[['only10',12,[-75]],['only11',12,[-75]],['only10',18,[-75]],['only11',18,[-75]]],
  common:[['p100',6,[-75]],['wave',6,[-75]],['wave',12,[-75]]],
  nested:[['wave',6,[-75]]],
  median:[['p100',12,'median'],['only10',12,'median'],['only11',12,'median'],['wave',6,'median']],
};

function aperture(scene,width,centers) {
  if (!width) return scene;
  const half = width/(2*centers.length);
  const walls=freeWindows([-160,0],centers.map(c=>[c-half,c+half]));
  const nm=n=>Math.round(n*1e6);
  return { ...scene, obstacles:[...scene.obstacles,...walls.map(([lo,hi],i)=>({
    id:'window'+i,type:'BoardVoid',layer:12,net:'',
    bounds:{minXNm:nm(x-.25),maxXNm:nm(x+.25),minYNm:nm(lo),maxYNm:nm(hi)},
  }))] };
}

export async function replayChannels({ scene,hypotheses,guard,accepted,bus,reference,batch }) {
  const plans = batch==='all' ? Object.values(series).flat() : series[batch];
  assert(Array.isArray(plans),'Use --batch open|width|offset|split|check|widen|common|nested|median|all');
  const left = hypotheses.p100;
  const proposals={baseline:[],p100:left,wave,
    only10:[...wave.slice(0,2),...left.slice(2)],only11:[...left.slice(0,2),...wave.slice(2)]};
  const firstNets=accepted.filter(n=>!bus.includes(n));
  const runs=[];
  for (const [id,width,strategy=[-80],time=30000] of plans) {
    const moves=proposals[id];
    assert(screenPlacement(scene,moves,guard).eligible,'Geometry or guard: '+id);
    const branch=applyPatchToSceneInMemory(scene,{moveParts:moves});
    const {center,nets:physical}=centerFromPads(branch.parts,accepted,x);
    assert.notEqual(center,null);
    const centers=strategy==='median' ? [center] : strategy;
    const sample=aperture(scene,width,centers);
    assert.deepEqual(matchTerminals(branch,reference,accepted).accepted,accepted);
    const tracks=[];
    let committed;
    const options={nets:accepted,timeoutMs:time,layers:[1,2,16]};
    const result=await trial(sample,moves,{...options,firstNets,onPass:r=>{committed=r;}},async(s,o)=>{
      const a=await buildRoute3DPatchFromScene(s,o);
      tracks.push(...(a.patch.addTracks??[]));
      return a;
    });
    const crossings=sampleSection(tracks,x);
    if (width) for (const [, , y] of crossings) {
      assert(centers.some(c=>Math.abs(y-c) <= width/(2*centers.length)-.225+1e-6),'Crossing outside the test opening');
    }
    const seen=new Set(crossings.map(t=>t[0]));
    const missing=physical.filter(n=>!seen.has(n));
    if (result.status==='sample_pass') assert.equal(missing.length,0,'A required crossing is missing');
    runs.push({id,width,centers,time,crossings,...result,physical,missing});
    if (committed && (batch==='nested' || batch==='all') && id==='wave' && width===6 && centers[0]===-75) {
      // Increasing the opening only removes obstacles. A fresh solve may
      // still fail. Re-evaluate a known good patch before discarding it.
      const stamp=()=>createHash('sha256').update(JSON.stringify(committed.patch)).digest('hex').slice(0,16);
      const copper=stamp();
      runs.at(-1).copper=copper;
      for (const span of [12,0]) {
        const replay=await trial(aperture(scene,span,centers),moves,options,async()=>({...committed,durationMs:0,stages:undefined}));
        assert.equal(stamp(),copper);
        runs.push({id,width:span,centers,mode:'reuse_6mm',copper,crossings,...replay,physical,missing});
      }
    }
  }
  return { x, batch, runs };
}
