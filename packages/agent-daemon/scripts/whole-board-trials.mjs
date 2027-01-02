// Both local and joint solvers start from the same empty copper and route
// the same signal list. All scoring happens on unmasked, real pad names.
import assert from 'node:assert/strict';
import { runBlockPreviewRoute } from '../dist/pcb/blockSynthesizer.js';
import { previewRouteToLocalCopper, filterSafeInheritedCopper } from '../dist/pcb/moduleBlock.js';
import { validatePcbPatchOffline } from '../dist/pcb/pcbPatch.js';
import { applyPatchToSceneInMemory, runLocalPatchDifftest } from '../dist/pcb/localDifftest.js';
import { digest, measureRouting } from '../dist/pcb/block-first/routingMetrics.js';
import { buildRoute3DPatchFromScene } from '../dist/pcb/block-first/patchBuilders.js';
import { checkPackConnectivity } from '../dist/pcb/block-first/packConnectivity.js';
import { planPorts } from '../dist/pcb/block-first/jointPorts.js';
import { routeJoint, combine } from '../dist/pcb/block-first/jointEscape.js';
import { joinReports, readJoint, saveJoint } from '../dist/pcb/block-first/jointCheckpoint.js';
import { assessTrial, createControl, loadControl, reserveTrial, finishTrial } from '../dist/pcb/block-first/sandboxController.js';
import { demand } from './whole-board-input.mjs';

const via={holeMm:.3,diameterMm:.5};
const display=n=>n.startsWith('TM_');
const now=()=>Date.now();
const counts=xs=>Object.fromEntries([...new Set(xs)].map(k=>[k,xs.filter(x=>x===k).length]));
const bundles=placed=>placed.map(b=>({blockId:b.blockId,copper:{addTracks:b.localTracksWorld,addVias:b.localViasWorld}}));

export function audit(cfg,layout,copper) {
  const patch={...copper,moveParts:layout.moveParts};
  const params={scene:cfg.clear,patch,placed:layout.placed,rules:{constraints:cfg.constraints}};
  const {report:r,candidate}=checkPackConnectivity({...params,required:cfg.full});
  assert.equal(r.required_connections,cfg.summary.non_ground);
  assert([...copper.addTracks,...copper.addVias].every(t=>cfg.nets.includes(t.net)));
  assert(copper.addTracks.every(t=>cfg.layers.includes(t.layer)));
  const closed=cfg.scope.filter(g=>!r.failed_nets.includes(g.net));
  const verified=checkPackConnectivity({...params,required:closed});
  const valid=validatePcbPatchOffline(cfg.clear,patch,{minClearanceMm:.15});
  const safe=valid.ok && !verified.errors.length && !candidate.reopened.length;
  const after=candidate.after.metrics;
  return {raw_closed:demand(closed),retained:safe?demand(closed):0,closed_nets:closed.length,
    segments:copper.addTracks.reduce((s,t)=>s+t.pointsMm.length-1,0),
    display_nets:closed.filter(g=>display(g.net)).length,partial_inclusive:r.retained_connections,
    board_open:after.non_gnd,reopened:candidate.reopened.length,full_status:r.status,
    closed_check:verified.report.status,safe,shorts:r.shorts,sealed:r.sealed,protected_hits:r.protected_hits,
    offline_errors:valid.errors.length,example:valid.errors[0]??verified.errors[0],
    vias:after.vias,length_mm:after.length_mm};
}

// Remove incomplete nets and D2 aggressors atomically. Always repeat the
// original acceptance checks, including when the reduced patch is empty.
export function reduceLocal(cfg,layout,copper) {
  const dropped=new Set();
  let rounds=0;
  const initial=measureRouting(applyPatchToSceneInMemory(layout.world,copper));
  for (;;) {
    const diff=runLocalPatchDifftest({scene:layout.world,patch:copper,constraints:cfg.constraints,defaultClearanceMm:.15});
    const reject=new Set(diff.d2SelfSealing.map(d=>d.offendingNet));
    for (const {net} of [...copper.addTracks,...copper.addVias]) if (initial.open.has(net)) reject.add(net);
    const fresh=[...reject].filter(n=>!dropped.has(n));
    if (!fresh.length) break;
    fresh.forEach(n=>dropped.add(n));
    rounds++;
    copper={addTracks:copper.addTracks.filter(t=>!dropped.has(t.net)),addVias:copper.addVias.filter(v=>!dropped.has(v.net))};
  }
  const score=audit(cfg,layout,copper);
  return {...score,rounds,removed:dropped.size,closed_lost:[...dropped].filter(n=>!initial.open.has(n)).length};
}

export async function local(cfg,changed,budget) {
  const start=now();
  const layout=cfg.layout(changed);
  const {world,placed}=layout;
  const masked={...world,parts:world.parts.map(p=>({...p,pins:p.pins.map(k=>cfg.nets.includes(k.net)?k:{...k,net:''})}))};
  const trials=[],results=[];
  for (const [i,b] of placed.entries()) {
    const bb=world.parts.filter(p=>b.partsWorld.some(q=>p.ref===q.ref)).map(p=>p.bounds);
    const aabb={};
    for (const key of ['minX','minY','maxX','maxY'])
      aabb[key]=Math[key.slice(0,3)](...bb.map(x=>x[key+'Nm']))/1e6;
    aabb.width=aabb.maxX-aabb.minX;
    aabb.height=aabb.maxY-aabb.minY;
    const t=now();
    const share=Math.floor((start+budget-t)/(placed.length-i));
    // Reserve time for the legacy preview's second apron or pitch fallback.
    const timeoutMs=share>23000?share-15000:Math.floor(share/2);
    const preview=timeoutMs>=1000?await runBlockPreviewRoute(masked,b,{partsRel:b.partsWorld,aabb},{
      constraints:cfg.constraints,layers:cfg.layers,timeoutMs,viaHoleMm:via.holeMm,viaDiameterMm:via.diameterMm,
      netClearancesMm:{'*':.15},netWidthsMm:{'*':.15},
    }):undefined;
    trials.push({block:b.blockId,ms:now()-t,status:preview?.status??(timeoutMs<1000?'budget':'empty'),
      attempted:preview?.totalConns,unresolved:preview?.unresolved.length,error:preview?.error});
    const {localTracks,localVias}=previewRouteToLocalCopper(preview);
    results.push({...b,localTracksWorld:localTracks,localViasWorld:localVias});
  }
  const solve_ms=now()-start;
  const compare=maxInheritedSegments=>{
    const t=now();
    const inherited=filterSafeInheritedCopper({scene:world,placedBlocks:results,boardBoundsNm:world.board,
      boardPolygonNm:world.boardPolygon,boardHolesNm:world.boardHoles,clearanceMm:.15,maxInheritedSegments});
    const copper=combine(bundles(inherited.placedBlocks).map(b=>b.copper));
    const preview_ms=solve_ms+now()-t;
    const score=audit(cfg,layout,copper);
    const checked_ms=solve_ms+now()-t;
    const reduced=reduceLocal(cfg,layout,copper);
    return {preview_ms,checked_ms,elapsed_ms:solve_ms+now()-t,reduced,
      dropped:inherited.summary.droppedNets.length,...score};
  };
  return {solve_ms,trials,...compare(2400),extended:compare(4800)};
}

// Replay the very same solver responses. The segment cap acts only after
// search, so inputs (except for the wall-clock timeout) must be identical.
export async function compareLimit(options,solver=buildRoute3DPatchFromScene) {
  const cache=[];
  const key=(scene,{timeout_ms,...params},ws)=>digest([scene,params,ws]);
  const t=now();
  const result=await routeJoint({...options,evaluationSegmentLimit:4800,legacySchedule:true},async (...args)=>{
    const entry={key:key(...args)};
    cache.push(entry);
    try {
      const [scene,params,ws]=args;
      entry.result=await solver(scene,{...params,net_clearances_mm:{'*':.15},net_widths_mm:{'*':.15}},ws);
      return entry.result;
    } catch (err) {entry.error=err;throw err;}
  });
  const solve_ms=now()-t;
  let cursor=0;
  const seen=[];
  const baseline=await routeJoint({...options,budget_ms:90000,evaluationSegmentLimit:2400,legacySchedule:true},async (...args)=>{
    seen.push(key(...args));
    const entry=cache[cursor++];
    if (entry.error) throw entry.error;
    return entry.result;
  });
  assert.deepEqual(seen,cache.map(e=>e.key),'Different solver inputs across inheritance limits');
  const r=baseline.report;
  return {result,solve_ms,replay_ms:now()-t-solve_ms,standard:{
    retained:r.retained_connections,segments:r.added_segments,display_nets:r.verified.filter(g=>display(g.net)).length,
    rejected_limit:r.rejected.filter(x=>x.reason.includes('单次继承段数')).length}};
}

export async function joint(cfg,dir,budget,controlled) {
  const started=now();
  const layout=cfg.layout(true);
  const {placed,world}=layout;
  const opts={scene:world,placed,via,layers:cfg.layers,nets:cfg.nets,window:0,contour:true,
    workspaceDir:cfg.workspaceDir,expected:cfg.expected,brief:cfg.brief,constraints:cfg.constraints};
  const ports=planPorts(opts);
  const seam=cfg.nets.filter(n=>ports.members.get(n)?.length>1);
  const stamp=cfg.summary.snapshot;
  const config={joint:{nets:cfg.nets,budget_ms:budget},critical:[],limit:2,
    block_ids:placed.map(b=>b.blockId),required:[],options:{}};
  let control=createControl(stamp,config);
  const trials=[];
  let previous,all=[],spent=0;
  for (let index=0;index<(controlled?2:1);index++) {
    const t=now();
    const nets=index?previous.unfinished:cfg.nets;
    if (!nets.length) break;
    const budget_ms=index?budget-spent:controlled?Math.floor(budget*2/3):budget;
    if (budget_ms<1000) break;
    // A second priority split left less than 1.3 s for the final batch
    // in the pilot. Use the remaining slice in a single call per block.
    const priority=index?[]:seam;
    const first_nets=Object.fromEntries(placed.map(b=>[b.blockId,priority]));
    const plan={kind:index?'repair':'base',joint:{nets,first_nets,budget_ms,window:index},options:{}};
    const running=controlled?reserveTrial(dir,control,plan):undefined;
    const scene=index?applyPatchToSceneInMemory(world,combine(all.map(b=>b.copper))):world;
    const {result,solve_ms,replay_ms,standard}=await compareLimit({...opts,...plan.joint,scene});
    spent+=solve_ms;
    all.push(...bundles(result.accepted));
    previous=joinReports(previous,result.report);
    const copper=combine(all.map(b=>b.copper));
    const score=audit(cfg,layout,copper);
    assert.equal(score.raw_closed,previous.retained_connections,'combined endpoint count changed');
    const checkpoint_id=saveJoint(dir,{stamp,epoch:'offline',poses:placed.map(b=>({blockId:b.blockId,partsWorld:b.partsWorld})),
      bundles:all,required:previous.verified,report:previous});
    const measured=assessTrial({scene:cfg.clear,patch:{...copper,moveParts:layout.moveParts},placed,
      rules:{constraints:cfg.constraints},joint:{...previous,checkpoint_id},critical:[],elapsed_ms:now()-started,
      lockedRefs:[],tight_gaps:0});
    if (controlled) control=finishTrial(dir,running,measured);
    const r=result.report;
    trials.push({budget_ms,solve_ms,replay_ms,standard,elapsed_ms:now()-t,requested:nets.length,failed:r.unfinished.length,
      unverified:r.unverified.length,rejected:counts(r.rejected.map(x=>x.reason)),sealed_removed:r.sealed.length,
      calls:r.attempts.map(a=>({block:a.block,nets:a.nets.length,failed:a.unresolved.length,timeout:a.timeout,error:a.error})),
      ...score,eligible:measured.eligible,kept:controlled?control.history.at(-1).kept:undefined});
    if (!measured.eligible) break;
  }
  const best=controlled?loadControl(dir,control.id).best:undefined;
  const picked=controlled?(best?.step??0)-1:0;
  if (best) {
    const restored=readJoint(dir,best.checkpoint_id,'offline');
    assert.equal(restored.stamp,stamp);
    assert.deepEqual(restored.poses,placed.map(b=>({blockId:b.blockId,partsWorld:b.partsWorld})));
    const score=audit(cfg,layout,combine(restored.bundles.map(b=>b.copper)));
    assert(score.safe);
    assert.equal(score.retained,trials[picked].retained);
  }
  return {solve_ms:spent,elapsed_ms:now()-started,trials,picked,
    retained:trials[picked]?.retained??0,display_nets:trials[picked]?.display_nets??0,
    restored:!!best,controller:controlled?control.id:undefined};
}
