// Archived radio-clock experiment. Only the physicalPlan step is independent
// of placement. Coordinates, windows and route recipes are replay fixtures.
import assert from 'node:assert/strict';
import { applyPatchToSceneInMemory } from '../dist/pcb/localDifftest.js';
import { measureRouting } from '../dist/pcb/block-first/routingMetrics.js';
import { checkPackConnectivity } from '../dist/pcb/block-first/packConnectivity.js';
import { buildRoute3DPatchFromScene } from '../dist/pcb/block-first/patchBuilders.js';
import { screenPlacement, matchTerminals } from './pcb-layout-trials.mjs';
import { wave } from './replay-clock-channels.mjs';
import {
  box, physicalPlan, verifyMembership, ports, virtualPad, masked, probe,
  concatCopper, removeNets, replay, inherit, stamp, checkSandbox, connectionBudget,
} from './pcb-joint-escape.mjs';

const from='T3-decoder',to='T3b-decoder2';
const x=113.25, y=-75;
const recipes={
  // Same boundary, solver and rules. The independent controls have no ports.
  open:['old-local','new-local','new-joint'],
  original:['old-local','old-joint'],
  joint:['new-joint'],
  verify:['new-joint'],
  partition:['new-joint'],
  controller:['new-joint'],
  delivery:['new-joint'],
  automatic:['new-joint'],
  automatic_extend:['new-joint'],
  delivery_extend:['new-joint'],
  stress:['new-late','new-joint'],
  extend:['new-joint'],
  repair:['new-joint'],
  early:['new-joint'],
};

// Negative control. Rigidly move one block including its traces, leaving
// the shared vias with the left block. Never select this placement.
function displaced(scene,moves,sides,patches,targets,i=1,verify) {
  const original=applyPatchToSceneInMemory(scene,{moveParts:moves});
  const dx=i ? 1 : -1;
  const shift=sides[i].parts.map(p=>({ref:p.ref,xMm:p.xNm/1e6+dx,yMm:p.yNm/1e6}));
  const check=screenPlacement(original,shift,{nets:targets});
  if (!check.eligible) return {dx,errors:check.errors};
  const next=masked(applyPatchToSceneInMemory(original,{moveParts:shift}));
  const shifted={
    addTracks:patches[i].addTracks.map(t=>({...t,pointsMm:t.pointsMm.map(([a,b])=>[a+dx,b])})),
    addVias:patches[i].addVias.map(v=>({...v,xMm:v.xMm+dx})),
  };
  const nextSides=sides.map(s=>({...s,parts:next.parts.filter(p=>s.parts.some(q=>q.ref===p.ref))}));
  const step=inherit(next,nextSides,patches.map((p,j)=>i===j?shifted:p),targets);
  return {dx,...step.report,...(verify ? {pack_connectivity:verify(step)} : {})};
}

function sandbox(scene,side,i,sites) {
  const board=box(i?x-1:0,-113.2,i?225.5:x+1,i?-53.4:-64);
  // Extra space behind the seam keeps the synthetic pin away from the
  // solver's board-edge margin. The strip forbids bypassing the interface.
  const edge={id:'edge',layer:12,type:'BoardVoid',net:'',
    bounds:box(i?x-1:x+.48,-113.2,i?x-.48:x+1,-53.4)};
  for (const {ref,bounds:b} of side.parts) {
    assert(b.minXNm>=board.minXNm && b.minYNm>=board.minYNm &&
      b.maxXNm<=board.maxXNm && b.maxYNm<=board.maxYNm,'Clipped '+ref);
  }
  return {...scene,board,parts:[...side.parts,...sites.map(virtualPad)],obstacles:[edge]};
}

export async function replayEscape({scene,blocks,circuits,hypotheses,accepted,bus,guard,batch,brief,locked,project,window=0}) {
  assert([0,1,2].includes(window),'Select --window 0, 1 or 2');
  assert(Object.hasOwn(recipes,batch),'Use --batch '+Object.keys(recipes).join('|'));
  const names=[...new Set(circuits.flatMap(c=>Object.keys(c)))];
  const reference=Object.fromEntries(names.map(n=>[n,[...new Set(circuits.flatMap(c=>c[n]??[]))]]));
  const allDec=names.filter(n=>n.startsWith('DEC1_'));
  const tm=matchTerminals(scene,reference,names.filter(n=>n.startsWith('TM1_'))).accepted;
  const count=nets=>nets.reduce((s,n)=>s+Math.max(0,reference[n].length-1),0);
  const rigid=brief.decoupling_and_peripherals.filter(p=>p.role==='decoupling' && p.verified)
    .map(p=>[p.target_ic,p.ref]);
  const args={modules:brief.modules,circuits,from,to,rigid,locked,scope:allDec};
  const plans=[[],wave.map(p=>p.ref)].map(transfer=>physicalPlan({...args,transfer}));
  const six=blocks.map(b=>({id:b.blockId,refs:b.partsWorld.map(p=>p.ref)}));
  let partition;
  if (batch==='partition') {
    const {physicalInputs,initialAssignments,planPhysical}=await import('../dist/pcb/block-first/physicalPlan.js');
    const input=physicalInputs(project,initialAssignments(brief,six));
    const ranked=planPhysical(input);
    const winner=ranked.candidates[0];
    assert.deepEqual([...winner.transfer].sort(),wave.map(p=>p.ref).sort());
    const {assignments,required}=ranked.describe(winner);
    for (const [i,id] of plans[1].ids.entries()) {
      assert.deepEqual(assignments.find(g=>g.id===id).refs,plans[1].refs[i]);
    }
    const matches=matchTerminals(scene,reference,required.map(g=>g.net)).accepted;
    assert(matches.every(n=>accepted.includes(n)));
    assert.equal(matches.length,27);
    partition={required,sample:required.filter(g=>matches.includes(g.net))};
  }
  const budgets=plans.map(plan=>connectionBudget(six.map(m=>{
    const i=plan.ids.indexOf(m.id);
    return i<0 ? m : {...m,refs:plan.refs[i]};
  }),circuits));
  const runs=[];
  for (const id of recipes[batch]) {
    const changed=id.startsWith('new');
    const plan=plans[Number(changed)];
    const moves=changed?wave:hypotheses.p100;
    assert(screenPlacement(scene,moves,{...guard,locked}).eligible,'Placement guard');
    const real=masked(applyPatchToSceneInMemory(scene,{moveParts:moves}));
    assert.deepEqual(matchTerminals(real,reference,accepted).accepted,accepted);
    const sides=plan.ids.map((key,i)=>{
      const old=blocks.find(b=>b.blockId===key);
      assert.deepEqual(old.partsWorld.map(p=>p.ref).sort(),plans[0].refs[i]);
      return {id:key,revision:plan.revision,parts:real.parts.filter(p=>plan.refs[i].includes(p.ref))};
    });
    verifyMembership(plan,sides);
    const cross=plan.cross.filter(n=>accepted.includes(n));
    const sites=id.endsWith('local')?[]:ports(cross,x,y);
    const pair={id,revision:plan.revision,cross,sites:sites.length,
      fixture:stamp({plan,moves,sites,accepted,board:real.board}),local:[]};
    runs.push(pair);
    const blocksLocal=sides.map((s,i)=>sandbox(scene,s,i,sites));
    if (['delivery','delivery_extend','automatic','automatic_extend'].includes(batch)) {
      const {routeJoint}=await import('../dist/pcb/block-first/jointEscape.js');
      const placed=sides.map(({id,parts})=>({...blocks.find(b=>b.blockId===id),
        partsWorld:parts.map(p=>({ref:p.ref,id:p.id,xMm:p.xNm/1e6,yMm:p.yNm/1e6,rotationDeg:p.rotation,layer:p.layer}))}));
      const moved=applyPatchToSceneInMemory(scene,{moveParts:moves});
      const expected=new Map(Object.entries(reference));
      const trio=[...placed,blocks.find(b=>b.blockId==='T4-time-display')];
      const result=await routeJoint({scene:moved,placed:trio,expected,nets:accepted,window,budget_ms:60000,layers:[1,2,16],
        via:{holeMm:.3,diameterMm:.5},
        first_nets:{[from]:accepted.filter(n=>!bus.includes(n)),[to]:accepted.filter(n=>n.startsWith('DEC1_A'))},
        ...(batch.startsWith('automatic')?{}:{
          // Match the v41 local board extents and aperture. Do not inject any
          // solved routes, synthetic terminals, or prejoined copper.
          aperture:{line:x,center:y,pitch:.762,order:cross},
          crop:(_,id,local)=>{
            const i=id===from?0:1;
            const bounds=sandbox(scene,sides[i],i,[]);
            return masked({...bounds,parts:[...bounds.parts,...local.parts.filter(p=>p.ref.startsWith('__escape_'))]});
          },
        }),
      });
      pair.delivery=result.report;
      pair.window=window;
      pair.status=result.report.status;
      if (result.accepted.length===2) {
        const joined=result.accepted.map(b=>({addTracks:b.localTracksWorld,addVias:b.localViasWorld}));
        const required=accepted.map(net=>({net,pins:reference[net]}));
        const verify=step=>checkPackConnectivity({scene,patch:step.compiled,placed:step.placed,required}).report;
        const filtered=inherit(real,sides,joined,accepted);
        pair.inherited=filtered.report;
        pair.pack_connectivity=verify(filtered);
        pair.displacedLeft=displaced(scene,moves,sides,joined,accepted,0,verify);
        if (batch==='delivery_extend' && pair.status==='verified') {
          pair.extension=await extend({real,sides,joined,local:masked(blocksLocal[1]),tm,accepted,priority:[],first:false});
        }
        if (batch==='automatic_extend' && pair.status==='verified') {
          let world=applyPatchToSceneInMemory(moved,result.extras);
          const early=n=>/MIN|MU|MT|HR|HH/.test(n);
          const stages=[tm.filter(early),tm.filter(n=>!early(n)),tm];
          const batches=[];
          for (const stage of stages) {
            const pending=measureRouting(world).open;
            const nets=stage.filter(n=>pending.has(n));
            if (!nets.length) continue;
            const extra=await routeJoint({scene:world,placed:trio,expected,nets,budget_ms:45000,layers:[1,2,16],
              via:{holeMm:.3,diameterMm:.5}});
            batches.push(extra.report);
            for (const b of extra.accepted) {
              const index=placed.findIndex(p=>p.blockId===b.blockId);
              joined[index]=concatCopper([joined[index],{addTracks:b.localTracksWorld,addVias:b.localViasWorld}]);
            }
            world=applyPatchToSceneInMemory(world,extra.extras);
          }
          const step=inherit(real,sides,joined,[...accepted,...tm]);
          const all=[...accepted,...tm].map(net=>({net,pins:reference[net]}));
          const retained=[...required,...batches.flatMap(b=>b.verified)];
          const audit=groups=>checkPackConnectivity({scene,patch:step.compiled,placed:step.placed,required:groups}).report;
          const full=audit(all);
          const checked=audit(retained);
          assert.equal(checked.status,'verified');
          assert.equal(full.required_connections,221);
          assert.equal(full.retained_connections,step.report.closed);
          assert.equal(step.report.clean,true);
          pair.extension={batches,final:step.report,verified:checked,all:full};
          const display=names.filter(n=>n.startsWith('TM_'));
          const upper=await routeJoint({scene:world,placed:trio,expected,nets:display});
          assert.equal(upper.report.unverified.length,19);
          assert.equal(upper.report.verified.length,0);
          assert.equal(upper.report.attempts.length,0);
          pair.display=upper.report.unverified;
        }
      }
      continue;
    }
    const patches=[];
    for (const i of [0,1]) {
      const first=i===0 || id.endsWith('late') ? n=>!bus.includes(n) : n=>n.startsWith('DEC1_A');
      const {report,patch}=await probe(blocksLocal[i],accepted,first);
      pair.local.push(report);
      if (patch) patches.push(patch);
    }
    if (patches.length!==2) {
      pair.status='withheld';
      continue;
    }
    assert.equal(pair.local.reduce((s,r)=>s+r.total,0),count(accepted)+(sites.length?1:-1)*cross.length);
    pair.beforeJoin=replay(real,concatCopper(patches),accepted);
    const joined=[concatCopper([patches[0],{addVias:sites}]),patches[1]];
    pair.joined=replay(real,concatCopper(joined),accepted);
    const filtered=inherit(real,sides,joined,accepted);
    pair.inherited=filtered.report;
    pair.status=pair.joined.clean && filtered.report.clean && !filtered.report.droppedNets.length
      ? filtered.report.remaining===0 ? 'sample_pass' : 'partial' : 'rejected';
    if (pair.status==='sample_pass') {
      // The service sees the original empty board AND the actual pack patch,
      // including every part move. Use the schematic as independent evidence.
      const verify=batch!=='verify' ? undefined : step=>checkPackConnectivity({
        scene,patch:step.compiled,placed:step.placed,dropped:step.report.droppedNets,
        required:accepted.map(net=>({net,pins:reference[net]})),
      }).report;
      pair.displaced=displaced(scene,moves,sides,joined,accepted);
      pair.displacedLeft=displaced(scene,moves,sides,joined,accepted,0,verify);
      if (partition) {
        const audit=(step,required)=>checkPackConnectivity({scene,patch:step.compiled,placed:step.placed,
          dropped:step.report.droppedNets,required}).report;
        const summarize=r=>({status:r.status,groups:r.required_groups,required:r.required_connections,
          retained:r.retained_connections,failed_nets:r.failed_nets,shorts:r.shorts,sealed:r.sealed});
        const sample=audit(filtered,partition.sample);
        const full=audit(filtered,partition.required);
        const moved=displaced(scene,moves,sides,joined,accepted,0,step=>audit(step,partition.sample)).pack_connectivity;
        assert.equal(sample.status,'verified');
        assert.equal(full.status,'blocked');
        assert.equal(full.failed_nets.length,24);
        assert.equal(moved.status,'blocked');
        assert.deepEqual([...moved.failed_nets].sort(),[...cross].sort());
        pair.partition={matched:summarize(sample),all:summarize(full),left_shift_mm:-1,shifted:summarize(moved)};
      }
      if (verify) {
        pair.pack_connectivity=verify(filtered);
        assert.equal(pair.pack_connectivity.status,'verified');
        assert.equal(pair.pack_connectivity.retained_connections,count(accepted));
        assert.equal(pair.displacedLeft.pack_connectivity.status,'blocked');
        assert.equal(pair.displacedLeft.pack_connectivity.retained_connections,count(accepted)-cross.length);
        assert.deepEqual(pair.displacedLeft.pack_connectivity.failed_nets.sort(),[...cross].sort());
      }
    }
    if (['extend','repair','early'].includes(batch) && pair.status==='sample_pass') {
      assert.deepEqual(matchTerminals(blocksLocal[1],reference,tm).accepted,tm);
      pair.extension=await extend({real,sides,joined,local:masked(blocksLocal[1]),tm,accepted,
        priority:batch==='extend'?[]:['TM1_DATAEN','TM1_P01','TM1_PAR_OK','TM1_X0','TM1_X4'],
        first:batch==='early'});
    }
    if (batch==='controller' && pair.status==='sample_pass') {
      pair.controller=await compareOrders({real,sides,joined,local:masked(blocksLocal[1]),tm,accepted,reference});
    }
  }
  if (batch==='controller') assert(runs[0].controller,'No verified joint fixture');
  if (batch==='verify') assert(runs[0].pack_connectivity, 'Joint routing did not produce an accepted fixture');
  if (partition) assert(runs[0].partition,'Joint routing did not produce an accepted fixture');
  return {
    batch,x,y,sitePitch:.762,layers:[1,2,16],width:.15,clearance:.15,
    denominators:{schematicNonGround:count(names.filter(n=>n!=='GND')),
      projectedNonGround:measureRouting(scene).metrics.non_gnd,
      decNets:accepted.length,dec:count(accepted),tmNets:tm.length,tm:count(tm)},
    budgets,plans:plans.map(({revision,transfer,refs,cross})=>({revision,transfer,counts:refs.map(a=>a.length),cross})),
    runs,
  };
}

// Accept only whole TM1 nets. A timed-out batch is never a certificate.
// Extract closed nets, remove their conflicting bundles, and replay against
// the original local draft AND the real board. Preserve the last good pair.
async function extend({real,sides,joined,local,tm,accepted,priority,first,capture}) {
  const targets=[...accepted,...tm];
  const batches=[];
  let right=joined[1];
  const assess=(candidate,scope)=>{
    const localTargets=[...accepted.filter(n=>local.parts.some(p=>p.pins.some(k=>k.net===n))),...scope];
    return {
      local:checkSandbox(local,candidate,localTargets),
      combined:replay(real,concatCopper([joined[0],candidate]),[...accepted,...scope]),
    };
  };
  const checkpoints=[];
  const sample=async nets=>{
    if (!nets.length) return;
    const branch=applyPatchToSceneInMemory(local,right);
    const result=await buildRoute3DPatchFromScene(branch,{
      nets,layers:[1,2,16],timeout_ms:45000,track_width_mm:.15,clearance_mm:.15,
      via_hole_mm:.30,via_diameter_mm:.50,allow_fine_pitch_neck_down:false,
      probe_mode:true,protect_unrouted_escapes:true,incremental:true,corner_style:'none',
    });
    const budget=Boolean(result.budgetStopped || result.fallbackTimedOut);
    const extra=concatCopper([result.patch]);
    assert([...extra.addTracks,...extra.addVias].every(p=>nets.includes(p.net)),'Unexpected nets');
    const full=concatCopper([right,extra]);
    const raw=assess(full,tm);
    const excluded=new Set([...raw.local.open,...raw.combined.open,...result.unresolved.map(u=>u.net)]
      .filter(n=>nets.includes(n)));
    const record={nets:nets.length,budget,rustMs:result.durationMs,solverOpen:result.unresolved.length,
      rawClosed:raw.combined.closed,rawClean:raw.combined.clean,rawSealed:raw.combined.sealed};
    batches.push(record);
    const prior=measureRouting(branch);
    for (;;) {
      const keep=tm.filter(n=>!prior.open.has(n) || (nets.includes(n) && !excluded.has(n)));
      const reduced=concatCopper([right,removeNets(extra,excluded)]);
      const candidate=assess(reduced,keep);
      const {local:a,combined:b}=candidate;
      const cut=new Set([...a.sealed,...b.sealed].map(([n])=>n).filter(n=>nets.includes(n) && !excluded.has(n)));
      if (cut.size) {
        for (const n of cut) excluded.add(n);
        continue;
      }
      const filtered=inherit(real,sides,[joined[0],reduced],targets).report;
      record.excluded=[...excluded].sort();
      record.retained=keep.length;
      record.closed=filtered.closed;
      record.segments=filtered.totalTrackSegments;
      record.accepted=a.clean && b.clean && !a.remaining && !b.remaining && filtered.clean &&
        !filtered.droppedNets.length && filtered.closed===b.closed;
      if (record.accepted) {
        right=reduced;
        checkpoints.push({stamp:filtered.stamp,closed:filtered.closed});
      }
      break;
    }
  };
  // Route the minute/hour groups before the selection logic, then try any
  // remaining nets once more without changing accepted copper.
  const early=n=>/MIN|MU|MT|HR|HH/.test(n);
  assert(priority.every(n=>tm.includes(n) && !early(n)));
  if (!first) await sample(tm.filter(early));
  await sample(priority);
  if (first) await sample(tm.filter(early));
  await sample(tm.filter(n=>!early(n) && !priority.includes(n)));
  const open=measureRouting(applyPatchToSceneInMemory(local,right)).open;
  await sample(tm.filter(n=>open.has(n)));
  const inherited=inherit(real,sides,[joined[0],right],targets);
  capture?.(inherited);
  const final=inherited.report;
  assert(final.clean && !final.droppedNets.length && final.open.every(n=>tm.includes(n)));
  return {priority,batches,checkpoints,final};
}

// Hold the verified decoder layout fixed. Only the order of the minute/hour
// networks changes. Up to four 45-second calls are available to each branch.
async function compareOrders(input) {
  const {mkdtempSync,rmSync}=await import('node:fs');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const {assessTrial,createControl,reserveTrial,finishTrial,loadControl,controlReceipt}=await import('../dist/pcb/block-first/sandboxController.js');
  const {saveJoint,readJoint}=await import('../dist/pcb/block-first/jointCheckpoint.js');
  const {real,tm,accepted,reference}=input;
  const nets=[...accepted,...tm];
  const ids=input.sides.map(s=>s.id);
  const workspace=mkdtempSync(join(tmpdir(),'clock-control-'));
  const priority=['TM1_DATAEN','TM1_P01','TM1_PAR_OK','TM1_X0','TM1_X4'];
  const grouped=tm.filter(n=>/MIN|MU|MT|HR|HH/.test(n));
  const targets=nets.map(net=>({net,pins:reference[net]}));
  const previous=stamp({real,nets});
  const config={joint:{nets,budget_ms:180000},critical:accepted,limit:3,block_ids:ids,required:[],options:{}};
  let control=createControl(previous,config);
  const branches=[];
  try {
    for (const kind of ['extend','repair','early']) {
      const first=kind==='early';
      const hard=kind==='extend'?[]:priority;
      const order=first?[hard,grouped]:[grouped,hard];
      const plan={kind,joint:{...config.joint,first_nets:{[to]:order.flat()}},options:{}};
      const started=Date.now();
      const running=reserveTrial(workspace,control,plan);
      let step;
      const branch=await extend({...input,first,priority:hard,capture:s=>{step=s;}});
      const failed=new Set(branch.final.open);
      const verified=targets.filter(g=>!failed.has(g.net));
      const report={requested:nets,verified,unfinished:[...failed],unverified:[],sealed:[],rejected:[],
        attempts:branch.batches.map(b=>({timeout:b.budget})),retained_connections:branch.final.closed,
        status:'partial',windows:[],seams:[],layers:[1,2,16]};
      const poses=input.sides.flatMap(s=>s.parts.map(p=>({ref:p.ref,xNm:p.xNm,yNm:p.yNm,rotation:p.rotation,layer:p.layer})));
      const record={stamp:previous,epoch:'offline',poses,required:verified,report,
        bundles:step.placed.map(b=>({blockId:b.blockId,copper:{addTracks:b.localTracksWorld,addVias:b.localViasWorld}}))};
      const checkpoint_id=saveJoint(workspace,record);
      const measured=assessTrial({scene:real,patch:step.patch,placed:step.placed,
        joint:{...report,checkpoint_id},critical:accepted,elapsed_ms:Date.now()-started,lockedRefs:[],tight_gaps:0});
      assert(measured.eligible,JSON.stringify(measured));
      assert.equal(measured.score.scope_total,221);
      assert.equal(measured.score.scope_open,branch.final.remaining);
      control=finishTrial(workspace,running,measured);
      branches.push({kind,closed:branch.final.closed,board_open:measured.score.board_open,
        vias:measured.score.vias,length_mm:measured.score.length_mm,open:branch.final.open,
        solver_ms:branch.batches.reduce((s,b)=>s+b.rustMs,0),timed_out:measured.timed_out,
        retained_best:221-control.best.score.scope_open,won:control.history.at(-1).kept});
    }
    const restarted=loadControl(workspace,control.id);
    const best=readJoint(workspace,restarted.best.checkpoint_id,'offline');
    assert.equal(best.stamp,stamp({real,nets}));
    const placed=input.sides.map(s=>({blockId:s.id,partsWorld:s.parts.map(p=>({ref:p.ref}))}));
    const patch=concatCopper(best.bundles.map(b=>b.copper));
    const audit=required=>checkPackConnectivity({scene:real,patch,placed,required}).report;
    const scope=audit(targets),retained=audit(best.required);
    assert.equal(retained.status,'verified');
    assert.equal(scope.retained_connections,Math.max(...branches.map(b=>b.closed)));
    return {branches,selected:restarted.best.plan.kind,restored:scope.retained_connections,
      verified_groups:retained.required_groups,scope_status:scope.status,coverage:scope.required_connections,
      budget:controlReceipt(restarted).budget,temporary_records_removed:true};
  } finally {rmSync(workspace,{recursive:true,force:true});}
}
