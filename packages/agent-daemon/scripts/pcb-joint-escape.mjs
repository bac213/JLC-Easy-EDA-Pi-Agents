// Offline pair acceptance. The solver may see synthetic pads. The final
// verifier and the packer's inheritance filter only see real components.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { topology, relocate, crossingNets } from './pcb-channel-capacity.mjs';
import { trial } from './pcb-layout-trials.mjs';
import { applyPatchToSceneInMemory, runLocalPatchDifftest } from '../dist/pcb/localDifftest.js';
import { validatePcbPatchOffline } from '../dist/pcb/pcbPatch.js';
import { measureRouting } from '../dist/pcb/block-first/routingMetrics.js';
import { filterSafeInheritedCopper, compilePlacedBlocksToPcbPatch } from '../dist/pcb/moduleBlock.js';
import { pointToBoxDistanceMm, segmentToBoxDistanceMm } from '../dist/pcb/jlc-dfm/geometry.js';

export const stamp = obj => createHash('sha256').update(JSON.stringify(obj)).digest('hex').slice(0,16);
const nm = n => Math.round(n * 1e6);
const sum = ns => ns.reduce((a,b)=>a+b,0);
export const box = (x,y,X,Y) => ({minXNm:nm(x),minYNm:nm(y),maxXNm:nm(X),maxYNm:nm(Y)});

// A k-pin net visiting b blocks needs k-b local joins and b-1 inter-block
// joins in a spanning tree. Count distinct (ref,pin), including power.
export function connectionBudget(modules,circuits) {
  const {owner,terminals}=topology(modules,circuits);
  const local=Object.fromEntries(modules.map(m=>[m.id,0]));
  let remote=0;
  for (const n of terminals.keys()) {
    if (n==='GND') continue;
    const pins=new Set(circuits.flatMap(c=>c[n]??[]));
    const seen=new Set();
    for (const terminal of pins) {
      const id=owner.get(terminal.split('.')[0]);
      if (seen.has(id)) local[id]++;
      seen.add(id);
    }
    remote+=Math.max(0,seen.size-1);
  }
  const internal=sum(Object.values(local));
  return {total:internal+remote,internal,remote,local};
}

// No placed components, router state or copper in this function. Preserve
// logical page ownership. Publish both physical assignments as one revision.
export function physicalPlan({ modules, circuits, from, to, transfer, rigid, locked, scope }) {
  const original = topology(modules,circuits);
  assert(from !== to && modules.some(m=>m.id===from) && modules.some(m=>m.id===to),'Missing pair');
  const fixed = new Set([...locked,...modules.flatMap(m=>m.anchor_refs??[])]);
  const changed = new Set(transfer);
  assert.equal(changed.size,transfer.length,'Duplicate transfer');
  for (const ref of changed) {
    assert.equal(original.owner.get(ref),from,'Wrong source for '+ref);
    assert(!fixed.has(ref),'Locked or anchored '+ref);
  }
  const next = relocate(original,transfer,to);
  for (const group of rigid) if (group.some(r=>changed.has(r))) {
    assert(group.every(r=>changed.has(r)),'Split group '+group.join(','));
  }
  const refs = [from,to].map(id=>[...next.owner].filter(([,b])=>b===id).map(([r])=>r).sort());
  for (const n of scope) {
    assert([...next.terminals.get(n)].every(r=>[from,to].includes(next.owner.get(r))),'Third block on '+n);
  }
  const cross = crossingNets(next,[from],scope).sort((a,b)=>a.localeCompare(b,'en',{numeric:true}));
  const revision = stamp({modules,circuits,from,to,refs,rigid,locked,scope});
  return {ids:[from,to],revision,refs,cross,transfer};
}

export function verifyMembership(plan, sides) {
  assert.deepEqual(sides.map(s=>s.id),plan.ids,'Wrong pair');
  for (const [i,s] of sides.entries()) {
    assert.equal(s.revision,plan.revision,'Stale assignment');
    assert.deepEqual(s.parts.map(p=>p.ref).sort(),plan.refs[i],'Stale block membership');
  }
}

// Reserve through-via sites. A pin can be approached on different layers
// on the two sides. An actual via is added once, by the seam owner.
export function ports(cross,x,y,pitch=.762) {
  assert(new Set(cross).size===cross.length && Number.isFinite(x+y) && pitch>=.65,'Invalid seam');
  return cross.map((net,k)=>({
    net,xMm:x,yMm:nm(y+(k-(cross.length-1)/2)*pitch)/1e6,diameterMm:.5,holeMm:.3,
  }));
}
export function virtualPad({net,xMm:x,yMm:y,diameterMm},k) {
  const id='__escape_'+k, r=diameterMm/2;
  const bounds=box(x-r,y-r,x+r,y+r);
  const center={xNm:nm(x),yNm:nm(y),layer:12,bounds};
  return {id,ref:id,...center,rotation:0,frame:bounds,holes:[],addIntoBom:true,fixed:true,
    pins:[{...center,id:id+'.1',number:'1',net}]};
}

export function masked(scene) {
  return {...scene,obstacles:[...scene.obstacles,...scene.parts.filter(p=>!p.pins.length).map(p=>({
    id:'unknown:'+p.ref,type:'BoardVoid',net:'',layer:12,bounds:p.bounds,
  }))]};
}

export function concatCopper(patches) {
  return {addTracks:patches.flatMap(p=>p.addTracks??[]),addVias:patches.flatMap(p=>p.addVias??[])};
}
export function removeNets(patch,excluded) {
  const keep = p=>!excluded.has(p.net);
  return {addTracks:patch.addTracks.filter(keep),addVias:patch.addVias.filter(keep)};
}

export async function probe(block, targets, first, timeoutMs=30000) {
  const counts=new Map();
  for (const p of block.parts) for (const pin of p.pins) counts.set(pin.net,(counts.get(pin.net)??0)+1);
  const nets=targets.filter(n=>counts.get(n)>=2);
  const stage=nets.filter(first);
  let patch;
  const report=await trial(block,[],{nets,layers:[1,2,16],timeoutMs,
    firstNets:stage.length && stage.length<nets.length ? stage : undefined,
    onPass:r=>{patch=concatCopper([r.patch]);}});
  return {patch,report:{...report,nets:nets.length}};
}

// The production inheritance pass intentionally skips BoardVoid. Check
// unknown packages independently, including neighbours absent in the sandbox.
export function maskConflicts(obstacles, patch, clearance=.15) {
  const violations=[];
  for (const {id,bounds:b,type} of obstacles) {
    if (type!=='BoardVoid') continue;
    const rect=[b.minXNm,b.minYNm,b.maxXNm,b.maxYNm].map(n=>n/1e6);
    const hits=new Set();
    for (const {net,xMm,yMm,diameterMm} of patch.addVias) {
      if (pointToBoxDistanceMm(xMm,yMm,...rect)<diameterMm/2+clearance-1e-6) hits.add(net);
    }
    for (const {net,pointsMm:p,widthMm} of patch.addTracks) for (let k=1;k<p.length;k++) {
      const [x1,y1]=p[k-1], [x2,y2]=p[k], gap=widthMm/2+clearance-1e-6;
      if (Math.max(x1,x2)+gap<rect[0] || Math.min(x1,x2)-gap>rect[2] ||
          Math.max(y1,y2)+gap<rect[1] || Math.min(y1,y2)-gap>rect[3]) continue;
      if (segmentToBoxDistanceMm({x1,y1,x2,y2},...rect)<gap) hits.add(net);
    }
    for (const net of hits) violations.push([id,net]);
  }
  return violations;
}

export function replay(scene, patch, targets) {
  assert(!scene.parts.some(p=>p.ref.startsWith('__escape_')),'Synthetic pin leaked');
  return checkSandbox(scene,patch,targets);
}

export function checkSandbox(scene,patch,targets) {
  const before=measureRouting(scene);
  const after=measureRouting(applyPatchToSceneInMemory(scene,patch));
  const count=m=>sum(targets.map(n=>m.open.get(n)??0));
  const remaining=count(after);
  const diff=runLocalPatchDifftest({scene,patch,unresolvedNets:[],defaultClearanceMm:.15,allowViaEscape:true});
  const validation=validatePcbPatchOffline(scene,patch,{minClearanceMm:.15});
  const masks=maskConflicts(scene.obstacles,patch);
  const reopened=[...after.open].filter(([n,k])=>k>(before.open.get(n)??0)).map(([n])=>n);
  const clean=diff.ok && !validation.errors.length && !masks.length && !reopened.length;
  return {
    clean, total:count(before),closed:count(before)-remaining,remaining,
    open:targets.filter(n=>after.open.has(n)),reopened,afterAll:after.metrics.non_gnd,
    shorts:diff.d1NewShorts.length,sealed:diff.d2SelfSealing.map(s=>[s.offendingNet,s.sealedNet,s.padKey]),
    protectedHits:diff.d3ProtectedViolations.length,warnings:diff.d2Warnings?.length??0,
    masks,errors:validation.errors.slice(0,3),copperMm:after.metrics.length_mm,vias:after.metrics.vias,
  };
}

export function inherit(scene,sides,patches,targets) {
  const placedBlocks=sides.map(({id,parts},i)=>({
    blockId:id,partsWorld:parts.map(p=>({id:p.id,ref:p.ref,xMm:p.xNm/1e6,yMm:p.yNm/1e6,rotationDeg:p.rotation,layer:p.layer})),
    localCopperSource:'preview_route',localTracksWorld:patches[i].addTracks,localViasWorld:patches[i].addVias,
  }));
  const out=filterSafeInheritedCopper({scene,placedBlocks,boardBoundsNm:scene.board,clearanceMm:.15});
  const {totalTrackSegments,totalVias,droppedNets}=out.summary;
  // Scene is already in the final pose. Compile and take only the copper
  // from the packer's patch, never apply the same moves a second time.
  const compiled=compilePlacedBlocksToPcbPatch(out.placedBlocks,{includeLocalCopper:true});
  const patch=concatCopper([compiled]);
  const check=replay(scene,patch,targets);
  return {patch,compiled,placed:out.placedBlocks,report:{totalTrackSegments,totalVias,droppedNets,stamp:stamp(patch),...check}};
}
