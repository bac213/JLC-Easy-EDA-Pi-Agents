import { resolveEffectiveDesignRules } from '../designRules.js';
import { resolveDefaultRoutingLayers, type Scene } from '../scene.js';
import { normalizeRefKey as refKey, validatePcbPatchOffline, type PcbPatch } from '../pcbPatch.js';
import { applyPatchToSceneInMemory, runLocalPatchDifftest } from '../localDifftest.js';
import { resolveNetRoutingRule } from '../localStageService.js';
import { filterSafeInheritedCopper, type PlacedModuleBlock } from '../moduleBlock.js';
import { pointToBoxDistanceMm, segmentToBoxDistanceMm } from '../jlc-dfm/geometry.js';
import { buildRoute3DPatchFromScene } from './patchBuilders.js';
import { measureRouting } from './routingMetrics.js';
import { checkPackConnectivity, type PackConnection } from './packConnectivity.js';
import { planPorts, temporaryPad, type PortInput } from './jointPorts.js';
import { inheritCopper,type CopperBudget } from './copperBudget.js';
import {searchPlan,shareMs,type CostSample,type SearchBudget} from './routingBudget.js';

export type Copper = Required<Pick<PcbPatch,'addTracks'|'addVias'>>;
export type JointOptions = {
  nets:string[]; window?:number; budget_ms?:number; layers?:number[];
  first_nets?:Record<string,string[]>;
  include_power_return?:boolean;
  power_nets?:string[];
  critical_power_nets?:string[];
  order_mode?:'signal_first'|'power_first';
  persist_return_copper?:boolean;
};
type JointInput = Omit<PortInput,'placed'> & JointOptions & {
  placed: PlacedModuleBlock[];
  workspaceDir?: string;
  protectedPrimitiveIds?: string[];
  // Offline fixture can constrain the search to a measured subregion.
  crop?: (world:Scene,block:string,local:Scene)=>Scene;
  // Experiment only. Never forwarded by parseJointOptions or checkpoint replay.
  evaluationSegmentLimit?:number;
  feedback?:CostSample[];
  // Recorded pre-v46.2 scheduling for matched offline experiments only.
  legacySchedule?:boolean;
  estimatedBudget?:boolean;
};
export function parseJointOptions(raw:unknown):JointOptions {
  const value=raw as JointOptions;
  const strings=(a:unknown):a is string[]=>Array.isArray(a)&&a.every(n=>typeof n==='string' && n.trim()===n && n.length>0);
  if (!value || !strings(value.nets) || !value.nets.length || new Set(value.nets).size!==value.nets.length)
    throw new Error('joint_escape.nets 需要非空且不重复的真实网名');
  if (value.window!==undefined && ![0,1,2].includes(value.window)) throw new Error('window 只能是 0、1、2');
  if (value.budget_ms!==undefined && (!Number.isInteger(value.budget_ms)||value.budget_ms<1000||value.budget_ms>90000))
    throw new Error('budget_ms 超出 1000 至 90000 ms');
  if (value.layers!==undefined && (!Array.isArray(value.layers)||!value.layers.length||!value.layers.every(Number.isInteger)))
    throw new Error('layers 必须指定有效布线层');
  if (value.first_nets!==undefined && (!value.first_nets || typeof value.first_nets!=='object' ||
      Array.isArray(value.first_nets)||Object.values(value.first_nets).some(a=>!strings(a)||a.some(n=>!value.nets.includes(n)))))
    throw new Error('first_nets 只能指定范围内的网络');
  if (value.include_power_return!==undefined && typeof value.include_power_return!=='boolean')
    throw new Error('include_power_return 必须是布尔值');
  if (value.power_nets!==undefined && (!strings(value.power_nets) || new Set(value.power_nets).size!==value.power_nets.length))
    throw new Error('power_nets 需要非空且不重复的供电网名');
  if (value.critical_power_nets!==undefined && (!strings(value.critical_power_nets) || new Set(value.critical_power_nets).size!==value.critical_power_nets.length))
    throw new Error('critical_power_nets 需要非空且不重复的关键供电网名');
  if (value.order_mode!==undefined && !['signal_first','power_first'].includes(value.order_mode))
    throw new Error('order_mode 仅支持 signal_first 或 power_first');
  if (value.persist_return_copper!==undefined && typeof value.persist_return_copper!=='boolean')
    throw new Error('persist_return_copper 必须是布尔值');
  // Never pass through caller-supplied rules, fixture hooks or copper.
  const {nets,window,budget_ms,layers,first_nets,include_power_return,power_nets,critical_power_nets,order_mode,persist_return_copper}=value;
  return {
    nets,window,budget_ms,layers,first_nets,
    ...(include_power_return!==undefined ? {include_power_return} : {}),
    ...(power_nets!==undefined ? {power_nets} : {}),
    ...(critical_power_nets!==undefined ? {critical_power_nets} : {}),
    ...(order_mode!==undefined ? {order_mode} : {}),
    ...(persist_return_copper!==undefined ? {persist_return_copper} : {}),
  };
}

export const copperOf=(patch:PcbPatch):Copper=>({addTracks:patch.addTracks??[],addVias:patch.addVias??[]});
export const combine=(patches:PcbPatch[]):Copper=>({addTracks:patches.flatMap(p=>p.addTracks??[]),addVias:patches.flatMap(p=>p.addVias??[])});
const without=(c:Copper,rejected:Set<string>):Copper=>({
  addTracks:c.addTracks.filter(t=>!rejected.has(t.net)),addVias:c.addVias.filter(v=>!rejected.has(v.net)),
});
export const appendCopper=(base:PcbPatch,extra:Copper):PcbPatch=>({...base,...combine([base,extra])});

function maskUnknown(s:Scene):Scene {
  return {...s,obstacles:[...s.obstacles,...s.parts.filter(p=>!p.pins.length).map(p=>({
    id:'unknown:'+p.ref,type:'BoardVoid',layer:12,net:'',bounds:p.bounds,
  }))]};
}

// Inheritance normally skips BoardVoid. Treat missing pad geometry, holes and
// reserved strips as physical obstacles even if the solver returned success.
function maskHits(scene:Scene,c:Copper,clearance:(net:string)=>number) {
  const hits=new Set<string>();
  for (const {bounds:b,type} of scene.obstacles) {
    if (type!=='BoardVoid') continue;
    const rect=[b.minXNm/1e6,b.minYNm/1e6,b.maxXNm/1e6,b.maxYNm/1e6] as const;
    for (const v of c.addVias)
      if (pointToBoxDistanceMm(v.xMm,v.yMm,...rect)<v.diameterMm/2+clearance(v.net)-1e-6) hits.add(v.net);
    for (const {net,pointsMm:p,widthMm} of c.addTracks) for (let k=1;k<p.length;k++) {
      const [x1,y1]=p[k-1],[x2,y2]=p[k],gap=widthMm/2+clearance(net)-1e-6;
      if (Math.max(x1,x2)+gap<rect[0] || Math.min(x1,x2)-gap>rect[2] ||
          Math.max(y1,y2)+gap<rect[1] || Math.min(y1,y2)-gap>rect[3]) continue;
      if (segmentToBoxDistanceMm({x1,y1,x2,y2},...rect)<gap) hits.add(net);
    }
  }
  return hits;
}

type Side = {block:string;own:Set<string>;local:Scene;targets:string[];copper:Copper};
type Solver=typeof buildRoute3DPatchFromScene;
type Sealed={offender:string;net:string;pad?:string};
type Attempt={block:string;nets:string[];unresolved:string[];timeout:boolean;error?:string;elapsed_ms?:number;
  allocated_ms?:number;units?:number};
export type JointReport = {
  status:'verified'|'partial'|'inconclusive'|'blocked';
  requested:string[];
  verified:PackConnection[];
  unfinished:string[];
  unverified:{net:string;reason:string}[];
  attempts:Attempt[];
  sealed:Sealed[];
  rejected:{net:string;reason:string}[];
  deferred_by_limit?:string[];
  inheritance?:CopperBudget;
  search_budget?:SearchBudget;
  windows:ReturnType<typeof planPorts>['options'];
  seams:ReturnType<typeof planPorts>['seams'];
  layers:number[];
  retained_connections:number;
  added_segments:number;
  added_vias:number;
  checkpoint_id?:string;
  reused?:boolean;
};

export async function routeJoint(input:JointInput,runner:Solver=buildRoute3DPatchFromScene) {
  const {scene,placed,nets,constraints,workspaceDir}=input;
  if (scene.parts.some(p=>/^__escape_/i.test(p.ref))) throw new Error('场景位号与临时端点冲突');
  const allowed=resolveDefaultRoutingLayers(scene);
  const layers=[...new Set(input.layers??allowed)];
  if (!layers.length || layers.some(l=>!allowed.includes(l))) throw new Error('联合逃线不可使用未启用的层或参考平面');
  const rules={constraints,protectedNets:input.protectedNets,protectedPrimitiveIds:input.protectedPrimitiveIds};
  const before=measureRouting(scene,true);
  const done:PackConnection[]=[];
  const plan=planPorts(input);
  const targets=plan.groups.filter(g=>{
    if (before.open.has(g.net)) return true;
    done.push(g);
    return false;
  });
  const targetSet=new Set(targets.map(g=>g.net));
  const seams=plan.seams.map(w=>({...w,sites:w.sites.filter(s=>targetSet.has(s.net))})).filter(w=>w.sites.length);
  if (seams.length && layers.length<2) throw new Error('共用接合过孔需要至少两个可布线层');
  const report:JointReport={status:'blocked',requested:nets,verified:[],unfinished:[],unverified:plan.unverified,
    attempts:[],sealed:[],rejected:[],windows:plan.options,seams,layers,
    retained_connections:0,added_segments:0,added_vias:0};
  const effRules = resolveEffectiveDesignRules(scene, constraints, workspaceDir);
  const clearanceMap=Object.fromEntries(nets.map(n=>[n,Math.max(effRules.defaultClearanceMm,resolveNetRoutingRule(n,{constraints,effectiveRules:effRules}).clearanceMm)]));
  const clearance=(net:string)=>clearanceMap[net]??.15;
  const sides:Side[]=[];
  const excluded=new Set<string>();
  const reject=(n:string,reason:string)=>{
    if (!targetSet.has(n)||excluded.has(n)) return;
    excluded.add(n); report.rejected.push({net:n,reason});
  };
  const participants=placed.filter(b=>targets.some(g=>plan.members.get(g.net)!.includes(b.blockId)));
  const {jobs,budget}=searchPlan(scene,participants.map(b=>({blockId:b.blockId,refs:b.partsWorld.map(p=>p.ref)})),
    [...targetSet],{...input,layers,seams});
  if (input.estimatedBudget) budget.source='estimated';
  report.search_budget=budget;
  const searchStart=Date.now(),deadline=searchStart+budget.limit_ms;
  let cursor=0;
  const masked=maskUnknown(scene);
  let world=masked;
  for (const [idx,b] of participants.entries()) {
    const block=b.blockId;
    const own=new Set(b.partsWorld.map(p=>refKey(p.ref)));
    const padSites=seams.filter(w=>w.blocks.includes(block)).flatMap(w=>w.sites);
    const otherSites=seams.filter(w=>!w.blocks.includes(block)).flatMap(w=>w.sites);
    const buildLocal = (baseWorld: Scene, activeFilter?: Set<string>): Scene => {
      const activePadSites = activeFilter ? padSites.filter(s => !activeFilter.has(s.net)) : padSites;
      const activeOtherSites = activeFilter ? otherSites.filter(s => !activeFilter.has(s.net)) : otherSites;
      const parts = baseWorld.parts.map(p => own.has(refKey(p.ref)) ? p : { ...p, pins: p.pins.map(k => ({ ...k, net: '' })) });
      let loc: Scene = {
        ...baseWorld,
        parts: [...parts, ...activePadSites.map(temporaryPad)],
        obstacles: [
          ...baseWorld.obstacles,
          ...activeOtherSites.map(temporaryPad).map(p => ({ id: 'reserved:' + p.id, bounds: p.bounds, layer: 12, net: '', type: 'BoardVoid' })),
        ],
      };
      if (input.crop) loc = input.crop(scene, block, loc);
      return loc;
    };
    const local = buildLocal(world);
    const stages=jobs.filter(j=>j.block===block);
    const side:Side={block,own,local,targets:stages.flatMap(j=>j.nets),copper:combine([])};
    sides.push(side);
    const stop=Date.now()+Math.floor((deadline-Date.now())/(participants.length-idx));
    for (const job of stages) {
      const index=cursor++;
      const batch=job.nets.filter(n=>!excluded.has(n));
      if (!batch.length) continue;
      const attempt:Attempt={block,nets:batch,unresolved:[],timeout:false,units:job.units};
      report.attempts.push(attempt);
      const current=applyPatchToSceneInMemory(local,side.copper);
      const weights=jobs.slice(index).filter(j=>j.nets.some(n=>!excluded.has(n))).map(j=>j.units);
      const remaining=input.legacySchedule?Math.max(0,stop-Date.now()):shareMs(deadline-Date.now(),weights);
      attempt.allocated_ms=remaining;
      if (remaining<50) {
        attempt.timeout=true;
        attempt.elapsed_ms=0;
        attempt.unresolved=batch;
        for (const n of batch) reject(n,'timeout');
        continue;
      }
      const started=Date.now();
      try {
        const result=await runner(current,{nets:batch,layers,timeout_ms:remaining,probe_mode:true,incremental:true,
          protect_unrouted_escapes:true,allow_fine_pitch_neck_down:false,corner_style:'none',
          ...(input.via?{
            via_hole_mm:Math.max(effRules.minViaHoleMm,input.via.holeMm),
            via_diameter_mm:Math.max(effRules.minViaDiameterMm,input.via.diameterMm),
            track_width_mm:effRules.defaultTrackWidthMm,
          }:{track_width_mm:effRules.defaultTrackWidthMm}),
          clearance_mm:effRules.defaultClearanceMm,protected_nets:input.protectedNets,protected_primitive_ids:input.protectedPrimitiveIds},workspaceDir);
        attempt.timeout=!!(result.budgetStopped||result.fallbackTimedOut);
        const extra=copperOf(result.patch);
        if ([...extra.addTracks,...extra.addVias].some(op=>!batch.includes(op.net)) ||
            extra.addTracks.some(t=>!layers.includes(t.layer))) throw new Error('试布超出本轮网络或层范围');
        const measured=measureRouting(applyPatchToSceneInMemory(current,extra));
        attempt.unresolved=batch.filter(n=>measured.open.has(n)||result.unresolved.some(u=>u.net===n));
        for (const n of attempt.unresolved) reject(n,attempt.timeout?'timeout':'unresolved');
        side.copper=combine([side.copper,without(extra,excluded)]);
      } catch (err) {
        attempt.unresolved=batch;
        attempt.error=String(err).slice(0,240);
        attempt.timeout=/timed out|timeout|ETIMEDOUT/i.test(attempt.error);
        for (const n of batch) reject(n,attempt.timeout?'timeout':'solver_error');
      } finally {
        attempt.elapsed_ms=Date.now()-started;
      }
    }
    // Subsequent owners see copper already claimed by their neighbours.
    world=applyPatchToSceneInMemory(world,side.copper);
  }
  budget.elapsed_ms=Date.now()-searchStart;

  // One owner emits each real through-via. A failed net loses both halves
  // and every seam via, even if one of its local trees looked complete.
  const bundles=sides.map((s,i)=>{
    const sites=seams.filter(w=>w.blocks[0]===s.block).flatMap(w=>w.sites);
    return {...participants[i],localTracksWorld:s.copper.addTracks,
      localViasWorld:[...s.copper.addVias,...sites],localCopperSource:'joint_escape' as const};
  });
  let extras:Copper=combine([]);
  let accepted:PlacedModuleBlock[]=[];
  const assess=(branch:Scene,patch:Copper,scope:string[])=>{
    if (!patch.addTracks.length && !patch.addVias.length) {
      if (!scope.length) return true;
      const after = measureRouting(branch);
      const open = scope.filter(n => after.open.has(n));
      for (const n of open) reject(n, 'open_after_filter');
      return !open.length;
    }
    const diff=runLocalPatchDifftest({scene:branch,patch,...rules,defaultClearanceMm:.15,
      netClearancesMm:clearanceMap,allowViaEscape:layers.length>1});
    for (const d of diff.d1NewShorts) {
      if (d.netA && targetSet.has(d.netA)) reject(d.netA, 'short');
      if (d.netB && targetSet.has(d.netB)) reject(d.netB, 'short');
    }
    for (const d of diff.d3ProtectedViolations) {
      if (d.net && targetSet.has(d.net)) reject(d.net, 'protected_copper');
    }
    for (const d of diff.d2SelfSealing) {
      const hit={offender:d.offendingNet,net:d.sealedNet,pad:d.padKey};
      if (!report.sealed.some(s=>s.offender===hit.offender&&s.pad===hit.pad)) report.sealed.push(hit);
      reject(d.offendingNet,'sealed_pad');
    }
    const after=measureRouting(applyPatchToSceneInMemory(branch,patch));
    const open=scope.filter(n=>after.open.has(n));
    for (const n of open) reject(n,'open_after_filter');
    const masks=maskHits(branch,patch,clearance);
    for (const n of masks) reject(n,'keepout');
    const validation=validatePcbPatchOffline(branch,patch,{minClearanceMm:.15});
    return diff.ok && !open.length && !masks.size && validation.ok;
  };
  // Re-run the checks after every exclusion. Removing one entire signal can
  // free another pad, but the previous result is never a certificate for it.
  // Also rebuild each side's branch from `masked` + only non-excluded earlier copper so
  // excluded nets never remain baked as phantom obstacles.
  for (;;) {
    const count=excluded.size;
    const active=targets.filter(g=>!excluded.has(g.net));
    if (!active.length) break;
    const placedBlocks=bundles.map(b=>({...b,localTracksWorld:b.localTracksWorld.filter(t=>!excluded.has(t.net)),
      localViasWorld:b.localViasWorld.filter(v=>!excluded.has(v.net))}));
    let clean=true;
    let rebuiltWorld = masked;
    for (const s of sides) {
      const sideCopper = without(s.copper, excluded);
      const sideScope = s.targets.filter(n => !excluded.has(n));
      if (sideCopper.addTracks.length || sideCopper.addVias.length || sideScope.length) {
        const padSites = seams.filter(w => w.blocks.includes(s.block)).flatMap(w => w.sites).filter(st => !excluded.has(st.net));
        const otherSites = seams.filter(w => !w.blocks.includes(s.block)).flatMap(w => w.sites).filter(st => !excluded.has(st.net));
        const parts = rebuiltWorld.parts.map(p => s.own.has(refKey(p.ref)) ? p : { ...p, pins: p.pins.map(k => ({ ...k, net: '' })) });
        let sideLocal: Scene = {
          ...rebuiltWorld,
          parts: [...parts, ...padSites.map(temporaryPad)],
          obstacles: [
            ...rebuiltWorld.obstacles,
            ...otherSites.map(temporaryPad).map(p => ({ id: 'reserved:' + p.id, bounds: p.bounds, layer: 12, net: '', type: 'BoardVoid' })),
          ],
        };
        if (input.crop) sideLocal = input.crop(scene, s.block, sideLocal);
        if (!assess(sideLocal, sideCopper, sideScope)) clean = false;
        rebuiltWorld = applyPatchToSceneInMemory(rebuiltWorld, sideCopper);
      }
    }
    const movePartsCount = placed.reduce((acc, b) => acc + b.partsWorld.length, 0);
    const liveSafeCopperOps = Math.max(200, 4000 - movePartsCount);
    const args={scene:masked,placedBlocks,boardBoundsNm:scene.board,boardPolygonNm:scene.boardPolygon,
      boardHolesNm:scene.boardHoles,clearanceMm:.15,resolveNetClearanceMm:clearance};
    const inherited=input.evaluationSegmentLimit===undefined ? inheritCopper(args, undefined, liveSafeCopperOps)
      : filterSafeInheritedCopper({...args,maxInheritedSegments:input.evaluationSegmentLimit});
    if (inherited.summary.budget) report.inheritance=inherited.summary.budget;
    for (const d of inherited.summary.droppedNets) {
      if (d.segmentLimit && !excluded.has(d.net)) (report.deferred_by_limit??=[]).push(d.net);
      reject(d.net,'inheritance: '+d.reason);
    }
    const candidate=combine(inherited.placedBlocks.map(b=>({addTracks:b.localTracksWorld,addVias:b.localViasWorld})));
    if (!assess(masked,candidate,active.map(g=>g.net))) clean=false;
    if (count!==excluded.size) continue;
    const audit=checkPackConnectivity({scene,patch:candidate,placed,required:[...done,...active],rules});
    for (const n of audit.report.failed_nets) reject(n,'endpoint_mismatch');
    if (count!==excluded.size) continue;
    if (!clean || audit.errors.length) {
      for (const g of active) reject(g.net,audit.errors[0]??'local_validation');
      break;
    }
    accepted=inherited.placedBlocks;
    extras=candidate;
    done.push(...active);
    break;
  }
  report.verified=done;
  report.unfinished=targets.filter(g=>excluded.has(g.net)).map(g=>g.net);
  report.retained_connections=done.reduce((sum,g)=>sum+g.pins.length-1,0);
  report.added_segments=extras.addTracks.reduce((sum,t)=>sum+t.pointsMm.length-1,0);
  report.added_vias=extras.addVias.length;
  const timed=report.attempts.some(a=>a.timeout||a.error);
  report.status=done.length===nets.length?'verified':done.length?'partial':timed?'inconclusive':'blocked';
  return {report,extras,accepted};
}
