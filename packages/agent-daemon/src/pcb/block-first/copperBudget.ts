import {applyPatchToSceneInMemory} from '../localDifftest.js';
import {filterSafeInheritedCopper, type InheritedCopperSummary, type PlacedModuleBlock} from '../moduleBlock.js';

type Input=Parameters<typeof filterSafeInheritedCopper>[0];
type Group={net:string;segments:number;vias:number;owners:Set<string>};
export type CopperBudget={
  mode:'single'|'batched'|'deferred'; requested_segments:number;requested_vias:number;
  batch_limit:number;elapsed_ms:number;deferred:string[];
  batches:{segments:number;vias:number;nets:number;kept_segments:number;elapsed_ms:number}[];
};

// The V46 clock fit in 4,800 segments offline. Keep this as the per-pass
// ceiling. A through-via also has to clear features on multiple layers.
// These weights are deterministic scheduling heuristics, not clearance rules.
const BASE=2400,MAX=4800;
function groupsOf(blocks:readonly PlacedModuleBlock[]) {
  const groups=new Map<string,Group>();
  for (const b of blocks) {
    const add=(name:string,segments:number,vias:number)=>{
      const net=name.trim();
      if (!net) return;
      const g=groups.get(net)??{net,segments:0,vias:0,owners:new Set<string>()};
      g.segments+=segments;
      g.vias+=vias;
      g.owners.add(b.blockId);
      groups.set(net,g);
    };
    for (const t of b.localTracksWorld) add(t.net,Math.max(0,t.pointsMm.length-1),0);
    for (const v of b.localViasWorld) add(v.net,0,1);
  }
  return [...groups.values()];
}

export function planCopperBatches(blocks:readonly PlacedModuleBlock[],maxWork=MAX) {
  if (!Number.isInteger(maxWork)||maxWork<100||maxWork>MAX) throw new Error('无效铜线检查预算');
  const groups=groupsOf(blocks);
  const requested_segments=groups.reduce((n,g)=>n+g.segments,0);
  const requested_vias=groups.reduce((n,g)=>n+g.vias,0);
  const work=(g:Group)=>g.segments+2*g.vias;
  const batch_limit=Math.min(maxWork,Math.max(BASE,requested_segments+2*requested_vias));
  const batches:{segments:number;vias:number;nets:Set<string>}[]=[];
  const deferred:Group[]=[];
  // Never separate a seam via or the other owner's half.
  for (const g of groups) {
    if (work(g)>batch_limit) {deferred.push(g);continue;}
    const prev=batches.at(-1);
    if (!prev||prev.segments+2*prev.vias+work(g)>batch_limit)
      batches.push({segments:0,vias:0,nets:new Set()});
    const batch=batches.at(-1)!;
    batch.segments+=g.segments;
    batch.vias+=g.vias;
    batch.nets.add(g.net);
  }
  return {requested_segments,requested_vias,batch_limit,batches,deferred};
}

// Pure sandbox filtering. Only the caller's original merged patch can proceed
// to endpoint/DRC checks. No intermediate batch is ever staged or applied.
export function inheritCopper(input:Omit<Input,'maxInheritedSegments'>,maxWork=MAX,maxTotalOps?:number) {
  const started=Date.now();
  const {placedBlocks,scene}=input;
  const plan=planCopperBatches(placedBlocks,maxWork);
  const budget:CopperBudget={mode:plan.deferred.length?'deferred':plan.batches.length>1?'batched':'single',
    requested_segments:plan.requested_segments,requested_vias:plan.requested_vias,batch_limit:plan.batch_limit,
    elapsed_ms:0,deferred:plan.deferred.map(g=>g.net),batches:[]};
  const summary:InheritedCopperSummary={enabled:true,totalTrackSegments:0,totalVias:0,inheritedNets:[],droppedNets:[],budget};
  for (const g of plan.deferred) for (const blockId of g.owners) {
    summary.droppedNets.push({blockId,net:g.net,segmentLimit:maxWork,
      reason:'单网超出整批容量，已整网延期（'+g.segments+' 段，'+g.vias+' 个过孔）'});
  }
  const merged:PlacedModuleBlock[]=placedBlocks.map(b=>({...b,localTracksWorld:[],localViasWorld:[]}));
  const netOpsMap = new Map<string, number>();
  for (const b of placedBlocks) {
    for (const t of b.localTracksWorld) {
      const n = t.net.trim();
      if (n) netOpsMap.set(n, (netOpsMap.get(n) ?? 0) + Math.max(0, t.pointsMm.length - 1));
    }
    for (const v of b.localViasWorld) {
      const n = v.net.trim();
      if (n) netOpsMap.set(n, (netOpsMap.get(n) ?? 0) + 1);
    }
  }
  let usedTotalOps = 0;
  for (const [index,batch] of plan.batches.entries()) {
    const t=Date.now();
    // Respect optional live-write total-ops ceiling (e.g. 4000 - moveParts) atomically per whole net
    // so merged multi-batch output never silently exceeds validatePcbPatchOffline's maxOps gate.
    const activeBatchNets = new Set<string>();
    if (typeof maxTotalOps === 'number' && Number.isFinite(maxTotalOps) && maxTotalOps > 0) {
      let projected = usedTotalOps;
      for (const net of batch.nets) {
        const ops = netOpsMap.get(net) ?? 0;
        if (projected + ops > maxTotalOps) {
          if (!budget.deferred.includes(net)) budget.deferred.push(net);
          budget.mode = 'deferred';
          for (const b of placedBlocks) {
            const hasNet = b.localTracksWorld.some(tr => tr.net.trim() === net) ||
              b.localViasWorld.some(vi => vi.net.trim() === net);
            if (hasNet) {
              summary.droppedNets.push({
                blockId: b.blockId, net, segmentLimit: maxTotalOps,
                reason: `合并铜皮超出单次补丁写板上限 (${projected + ops} > ${maxTotalOps})，已整网延期`,
              });
            }
          }
          continue;
        }
        projected += ops;
        activeBatchNets.add(net);
      }
    } else {
      for (const net of batch.nets) activeBatchNets.add(net);
    }
    if (activeBatchNets.size === 0) continue;
    // Rebuild from the original snapshot to keep generated primitive IDs
    // unique and all earlier batches visible to the exact clearance checks.
    const branch=index===0?scene:applyPatchToSceneInMemory(scene,{
      addTracks:merged.flatMap(b=>b.localTracksWorld),addVias:merged.flatMap(b=>b.localViasWorld)});
    const included=(op:{net:string})=>activeBatchNets.has(op.net.trim());
    const subset=placedBlocks.map(b=>({...b,localTracksWorld:b.localTracksWorld.filter(included),
      localViasWorld:b.localViasWorld.filter(included)}));
    const out=filterSafeInheritedCopper({...input,scene:branch,placedBlocks:subset,maxInheritedSegments:plan.batch_limit});
    const failed=new Set(out.summary.droppedNets.map(d=>d.net));
    summary.droppedNets.push(...out.summary.droppedNets);
    let kept_segments=0;
    let kept_vias=0;
    for (const entry of out.summary.inheritedNets) {
      if (failed.has(entry.net)) {
        summary.droppedNets.push({blockId:entry.blockId,net:entry.net,reason:'同网另一块未通过，整网退回'});
        continue;
      }
      summary.inheritedNets.push(entry);
      kept_segments+=entry.trackSegments;
      kept_vias+=entry.vias;
      summary.totalVias+=entry.vias;
    }
    summary.totalTrackSegments+=kept_segments;
    usedTotalOps += kept_segments + kept_vias;
    for (const [i,b] of out.placedBlocks.entries()) {
      for (const t of b.localTracksWorld) if (!failed.has(t.net.trim())) merged[i].localTracksWorld.push(t);
      for (const v of b.localViasWorld) if (!failed.has(v.net.trim())) merged[i].localViasWorld.push(v);
    }
    budget.batches.push({segments:batch.segments,vias:batch.vias,nets:activeBatchNets.size,kept_segments,elapsed_ms:Date.now()-t});
  }
  budget.elapsed_ms=Date.now()-started;
  return {placedBlocks:merged,summary};
}
