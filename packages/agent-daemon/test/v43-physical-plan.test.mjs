import { test, expect, afterEach } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PcbBriefSchema } from '@eda-pi/protocol';
import { planPhysical, initialAssignments } from '../dist/pcb/block-first/physicalPlan.js';
import { readPhysical, checkBlock, mergePromises } from '../dist/pcb/block-first/physicalState.js';
import { createBlockFirstService } from '../dist/pcb/block-first/service.js';
import { PcbToolLibraryStore } from '../dist/tools/toolLibraryStore.js';
import { buildOffloadedJsonSummary } from '../../agent-assets/extensions/eda-tools/offload.ts';

const brief=PcbBriefSchema.parse({project_name:'v43',modules:[
  {id:'L',name:'source',refs:['U1','C1','U2'],anchor_refs:['U2'],power_domains:['VCC']},
  {id:'R',name:'sink',refs:['U3','U4'],anchor_refs:['U3'],power_domains:['VCC']}],
  decoupling_and_peripherals:[{ref:'C1',role:'decoupling',net:'VCC',verified:true,target_ic:'U1'}]});
const nets={A:['U1.1','U3.1'],B:['U1.2','U4.1'],S:['U1.3','U2.1'],VCC:['C1.1']};
const input={brief, constraints:null, circuits:[nets]};
const nm=x=>Math.round(x*1e6);
const point=(x,y)=>({xNm:nm(x),yNm:nm(y)});
const box=(x,y,X,Y)=>({minXNm:nm(x),minYNm:nm(y),maxXNm:nm(X),maxYNm:nm(Y)});
function part(ref,x,y,signals){
  const h=signals.length-.4;
  const bounds=box(x-.6,y-h,x+.6,y+h);
  return {id:ref,ref,name:ref,layer:1,rotation:0,holes:[],fixed:false,addIntoBom:true,
    ...point(x,y),bounds,frame:bounds,pins:signals.map((net,i)=>{
      const yy=y+2*i+1-signals.length;
      return {id:ref+'.'+(i+1),number:String(i+1),net,layer:1,...point(x,yy),bounds:box(x-.3,yy-.3,x+.3,yy+.3)};
    })};
}
const scene={target:{project:'test',pcb:'v43',tab:'t'},board:box(0,0,50,40),boardAreaMm2:2000,
  selected:[],obstacles:[],tracks:[],pours:[],vias:[],silk:[],boardOutlineKind:'rect',boardHoles:[],
  boardPolygon:[point(0,0),point(50,0),point(50,40),point(0,40)],
  copperLayers:[1,2].map(id=>({id,name:String(id),signal:true})),
  parts:[part('U1',18,14,['A','B','S']),part('C1',18,21,['VCC']),part('U2',6,16,['S']),
    part('U3',30,12,['A']),part('U4',30,16,['B'])]};
test('coordinate-free ranking accounts for a newly created interface and increased sink workload',()=>{
  const p=planPhysical(input);
  expect(p.before).toMatchObject({local:{L:1,R:0},remote:2,total:3});
  const c=p.candidates[0];
  expect(c).toMatchObject({from:'L',to:'R',transfer:['U1','C1'],signals_before:2,signals_after:1,
    after:{remote:1,total:3,local:{L:0,R:2}}});
  const order=p.describe(c).orders[1];
  expect(order.boundaryPorts.map(p=>p.net)).toEqual(['S']);
  expect(order.subUnits[0].refs).toEqual(['U1','C1']);
  const moved=scene.parts.map(p=>({...p,xNm:99,yNm:1}));
  expect(planPhysical({...input,parts:moved}).candidates[0].transfer).toEqual(c.transfer);
  expect(brief.modules[0].refs).toEqual(['U1','C1','U2']);
});
test('locks, anchors, DNP, protected exits, RF and power isolation limit moves',()=>{
  for (const change of [
    {locked:['U1']},{constraints:{locked_refs:[{ref:'C1'}]}},
    {constraints:{protected_exits:[{ref:'U1'}]}},{brief:{...brief,dnp_refs:['C1']}},
    {brief:{...brief,nets:[{name:'A',signal_class:'rf'}]}},
    ...[{power_domains:['OTHER']},{anchor_refs:['U1']},{role:'RF'}].map(extra=>({
      brief:{...brief,modules:[{...brief.modules[0],...extra},brief.modules[1]]}})),
  ]) expect(planPhysical({...input,...change}).candidates).toEqual([]);
});
test('existing complete splits survive, duplicate, conflicting or missing members are rejected',()=>{
  const split=initialAssignments(brief,[{id:'L1',refs:['U1','C1']},{id:'L2',refs:['U2']}]);
  expect(split.map(b=>b.id)).toEqual(['L1','L2','R']);
  expect(()=>planPhysical({...input,assignments:split.slice(1)})).toThrow(/位号/);
  expect(()=>planPhysical({...input,assignments:[...split,{id:'Z',refs:['U1']}]})).toThrow(/重复/);
  expect(()=>initialAssignments({modules:[{...brief.modules[0],refs:['u1','U1']}]},[])).toThrow(/重复/);
  expect(()=>planPhysical({...input,circuits:[nets,{OTHER:['U1.1']}]})).toThrow(/冲突/);
  expect(()=>checkBlock({assignments:split},{blockId:'L1',refs:['U1','C1'],activeVariantId:'v',
    variants:[{variantId:'v',partsRel:[{ref:'U1'},{ref:'C1'}]},{variantId:'old',partsRel:[{ref:'U2'}]}]})).toThrow(/成员/);
});
test('multi-block net charged once per extra block and overlapping promises merge',()=>{
  const b={...brief,modules:[...brief.modules,{id:'T',name:'T',refs:['U5'],anchor_refs:[],dnp_refs:[],power_domains:[]}]};
  const p=planPhysical({brief:b,circuits:[{BUS:['U1.1','C1.1','U3.1','U5.1']},{BUS:['U3.1','U5.1']}],constraints:null});
  expect(p.before).toMatchObject({remote:2,total:3});
  expect(mergePromises([{net:'B',pins:['U1.1','U2.2']}],[{net:'B',pins:['U2.2','U3.3']}])[0].pins.sort())
    .toEqual(['U1.1','U2.2','U3.3']);
});
const clean=[];
afterEach(()=>{for(const f of clean.splice(0)) f();});
function setup(){
  const ws=fs.mkdtempSync(path.join(os.tmpdir(),'pcb-v43-'));
  const root=path.join(ws,'.eda-agent');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root,'pcb-brief.yaml'),JSON.stringify(brief));
  const store=new PcbToolLibraryStore(path.join(ws,'tools.db'));
  clean.push(()=>{store.close();fs.rmSync(ws,{recursive:true,force:true});});
  let writes=0;
  let delay;
  const board=structuredClone(scene);
  const restart=()=>createBlockFirstService({toolStore:store,patchService:{
    resolveLockedRefs:()=>new Set(),captureLiveScene:async()=>{const p=delay; delay=undefined; await p; return {scene:board};},
    applyPatch:async({sceneMatches})=>{expect(sceneMatches(board)).toBe(true);writes++;return {ok:true,checkpointId:'cp'};},
  }});
  let svc=restart();
  const action=async(action,opts)=> (await svc.physicalPlanAction({workspaceDir:ws,action,...opts})).physical_plan;
  const begin=async()=>{
    const p=await action('plan');
    expect(p.eligible).toBe(true);
    return action('draft',{candidate_id:p.candidates[0].id});
  };
  const build=(block_id,plan_revision,extra={})=>svc.buildBlock({workspaceDir:ws,block_id,plan_revision,
    params:{preview_route:false},auto_polish:false,
    pinned_world_pos_mm:{xMm:block_id==='L'?6:24,yMm:16},
    script:(block_id==='L'?"blockBuilder.place('U2',0,0);":
      "blockBuilder.place('U1',-6,0);blockBuilder.place('C1',-6,7);blockBuilder.place('U3',6,-2);blockBuilder.place('U4',6,2);")+
      "return blockBuilder.build();",...extra});
  const pack=(plan_revision,extra={})=>svc.packBlocks({workspaceDir:ws,plan_revision,options:{useMacroPrior:false,
    legalizeOnly:true,allowRotation:false},...extra});
  return {ws,root,board,action,begin,build,pack,writes:()=>writes,
    pause:()=>{let release;delay=new Promise(resolve=>{release=resolve;});return release;},
    restart:()=>{svc=restart();},service:()=>svc};
}

test('planning is read-only and a divergent live netlist cannot select an old candidate',async()=>{
  const s=setup();
  for(const id of ['L','R']){
    const dir=path.join(s.root,'modules',id);
    fs.mkdirSync(dir,{recursive:true});
    fs.writeFileSync(path.join(dir,'circuit.yaml'),JSON.stringify({nets:id==='L'?nets:{}}));
  }
  const p=await s.action('plan');
  expect(p.eligible).toBe(true);
  expect(fs.existsSync(path.join(s.root,'pcb-physical-plan.json'))).toBe(false);
  s.board.parts[0].pins[0].net='changed';
  expect((await s.action('plan')).eligible).toBe(false);
  await expect(s.action('draft',{candidate_id:p.candidates[0].id})).rejects.toThrow(/同步/);
  expect(s.writes()).toBe(0);
});
test('rebuild both sides in isolation, refuse an open seam, then switch once after Rust and v42 pass',async()=>{
  const s=setup();
  const d=await s.begin();
  const revision=d.plan_revision;
  expect(d.phase).toBe('draft');
  expect(d.required_nets.sort()).toEqual(['A','B','S']);
  await expect(s.build('L',undefined)).rejects.toThrow(/版本/);
  await expect(s.build('L',revision,{refs:['U1','U2']})).rejects.toThrow(/成员/);
  await expect(s.build('L',revision,{nudges:[{ref:'U2',dx_mm:1}]})).rejects.toThrow(/重建/);
  await s.build('L',revision);
  expect(s.service().listBlocks(s.ws)).toHaveLength(0);
  await expect(s.pack(revision)).rejects.toThrow(/成员/);
  s.restart();
  expect(s.service().blockPlanStatus(s.ws).physical_plan.pending).toEqual(['R']);
  expect(s.service().blockPlanStatus(s.ws).physical_plan.orders).toEqual(d.orders);
  await s.build('R',revision);
  expect(s.service().blockPlanStatus(s.ws).physical_plan.pending).toEqual([]);
  await expect(s.pack(revision,{apply:true})).rejects.toThrow(/直接写板/);
  await expect(s.pack(revision,{accept_plan:true,options:{virtualBoardMm:{width:60,height:40}}})).rejects.toThrow(/虚拟板/);
  const failed=await s.pack(revision,{accept_plan:true});
  expect(failed.ok).toBe(false);
  expect(failed.pack_connectivity.failed_nets.sort()).toEqual(['A','B','S']);
  expect(failed.staged_id).toBeUndefined();
  expect(readPhysical(s.ws).active).toBeUndefined();
  const trial=await s.pack(revision,{trial_interfaces:true});
  expect(trial.validation_errors).toEqual([]);
  expect(trial.ok).toBe(true);
  expect(trial.staged_id).toBeUndefined();
  expect(trial.pack_connectivity.retained_connections).toBe(3);
  expect(trial.diagnostics.interface_trial.status).toBe('proposed');
  s.restart();
  const promoted=await s.pack(revision,{trial_interfaces:true,accept_plan:true});
  expect(promoted.ok).toBe(true);
  expect(promoted.diagnostics.interface_trial.status).toBe('replayed');
  expect(promoted.patch).toEqual(trial.patch);
  expect(promoted.physical_plan.phase).toBe('active');
  const current=promoted.physical_plan.plan_revision;
  expect(current).not.toBe(revision);
  expect(promoted.staged_id).toBeTruthy();
  expect(s.writes()).toBe(0);
  expect(s.service().listBlocks(s.ws)).toHaveLength(2);
  const request={workspaceDir:s.ws,staged_id:promoted.staged_id};
  const review=await s.service().reviewStagedPatch(request);
  expect(review.ready_to_land).toBe(true);
  await expect(s.build('L',revision)).rejects.toThrow(/版本/);
  const rolled=await s.action('rollback',{plan_revision:current});
  expect(rolled.phase).toBe('legacy');
  expect((await s.service().applyStagedPatch(request)).ok).toBe(false);
  expect(s.writes()).toBe(0);
  expect(JSON.parse(fs.readFileSync(path.join(s.root,'pcb-brief.yaml'),'utf8'))).toEqual(brief);
},45000);
test('preview copper is invalidated by geometry and discarded on block edits',async()=>{
  const s=setup();
  const r=(await s.begin()).plan_revision;
  await s.build('L',r);
  await s.build('R',r);
  const trial=await s.pack(r,{trial_interfaces:true});
  expect(trial.ok).toBe(true);
  const a=readPhysical(s.ws).draft.trial;
  expect(a.tracks.length).toBeGreaterThan(0);
  s.board.board.maxXNm+=nm(1);
  const second=await s.pack(r,{trial_interfaces:true});
  expect(second.diagnostics.interface_trial.status).toBe('proposed');
  expect(second.ok).toBe(true);
  expect(readPhysical(s.ws).draft.trial.stamp).not.toBe(a.stamp);
  await s.build('L',r);
  expect(readPhysical(s.ws).draft.trial).toBeUndefined();
  expect(s.writes()).toBe(0);
},45000);
test('v44 draft survives restart and a joint checkpoint is rechecked before promotion and review',async()=>{
  const s=setup();
  const r=(await s.begin()).plan_revision;
  const left=await s.build('L',r);
  expect(left.block.delivery.exits).toEqual([{net:'S',pins:['U2.1'],external_pads:1}]);
  await s.build('R',r);
  const joint_escape={nets:['A','B','S']};
  await expect(s.pack(r,{joint_escape,accept_plan:true})).rejects.toThrow(/记录/);
  await expect(s.pack(r,{joint_escape,trial_interfaces:true})).rejects.toThrow(/不能/);
  const first=await s.pack(r,{joint_escape:{nets:['S']}});
  expect(first.staged_id).toBeUndefined();
  expect(first.ok).toBe(false); // A and B are still mandatory.
  const id=first.diagnostics.joint_escape.checkpoint_id;
  expect(id).toBeTruthy();
  s.restart();
  const trial=await s.pack(r,{joint_escape_id:id,joint_escape:{nets:['A','B']}});
  expect(trial.validation_errors).toEqual([]);
  expect(trial.staged_id).toBeUndefined();
  expect(trial.physical_plan.phase).toBe('draft');
  const joint_escape_id=trial.diagnostics.joint_escape.checkpoint_id;
  expect(joint_escape_id).not.toBe(id);
  expect(trial.diagnostics.joint_escape.retained_connections).toBe(3);
  s.board.board.maxXNm+=nm(1);
  await expect(s.pack(r,{joint_escape_id,accept_plan:true})).rejects.toThrow(/过期/);
  s.board.board.maxXNm-=nm(1);
  const final=await s.pack(r,{joint_escape_id,accept_plan:true});
  expect(final.ok).toBe(true);
  expect(final.patch).toEqual(trial.patch);
  expect(final.diagnostics.joint_escape.reused).toBe(true);
  expect(final.physical_plan.phase).toBe('active');
  const request={workspaceDir:s.ws,staged_id:final.staged_id};
  expect((await s.service().reviewStagedPatch(request)).ready_to_land).toBe(true);
  const active=final.physical_plan.plan_revision;
  await expect(s.pack(active,{joint_escape_id})).rejects.toThrow(/过期/);
  await s.action('rollback',{plan_revision:active});
  expect((await s.service().applyStagedPatch(request)).ok).toBe(false);
  expect(s.writes()).toBe(0);
},60000);
test('v45 comparison is preview only, replays copper across restarts, and checks snapshot and budget',async()=>{
  const s=setup();
  const r=(await s.begin()).plan_revision;
  await s.build('L',r);await s.build('R',r);
  const unrelated={id:'w1',net:'other',layer:1,widthNm:nm(.15),a:point(41,32),b:point(42,32)};
  s.board.tracks.push(unrelated);
  const start={routing_control:{max_trials:2,critical_nets:['S']},joint_escape:{nets:['A','S','B'],budget_ms:5000}};
  const first=await s.pack(r,start);
  const receipt=first.diagnostics.routing_control;
  expect(first.staged_id).toBeUndefined();
  expect(receipt.best?.score?.scope_open).toBe(0);
  expect(receipt.budget.remaining_solver_ms).toBe(5000);
  const control_id=receipt.control_id;
  const resume=action=>s.pack(r,{options:{},routing_control:{action,control_id}});
  s.restart();
  unrelated.id='w2';
  const snapshot=await s.service().runTool({workspaceDir:s.ws,tool_id:'analyze.routing_global'});
  expect(snapshot.routing_global.sandbox_comparisons[0].control_id).toBe(control_id);
  expect(snapshot.routing_global.estimate.source).toBe('captured');
  const restored=await resume('restore');
  expect(restored.patch).toEqual(first.patch);
  expect(restored.diagnostics.routing_control.restored).toBe(true);
  expect(restored.diagnostics.routing_control.round).toBe(1);
  expect(restored.staged_id).toBeUndefined();
  const next=await resume('advance');
  expect(next.diagnostics.routing_control.round).toBe(2);
  expect(next.diagnostics.routing_control.current.window).not.toBe(receipt.current.window);
  expect(next.diagnostics.routing_control.budget.remaining_trials).toBe(0);
  const replay=await resume('advance');
  expect(replay.diagnostics.routing_control.round).toBe(2);
  expect(replay.diagnostics.routing_control.best.checkpoint_id).toBe(next.diagnostics.routing_control.best.checkpoint_id);
  expect(replay.patch).toEqual(next.patch);
  expect(replay.staged_id).toBeUndefined();
  expect(s.service().listStagedPatches(s.ws)).toEqual([]);
  unrelated.b.xNm+=nm(.1);
  await expect(resume('restore')).rejects.toThrow(/快照/);
  unrelated.b.xNm-=nm(.1);
  await expect(s.pack(r,{...start,apply:true})).rejects.toThrow(/沙箱/);
  const staged=await s.pack(r,{accept_plan:true,joint_escape_id:replay.diagnostics.routing_control.best.checkpoint_id});
  expect(staged.patch).toEqual(next.patch);
  expect(staged.staged_id).toBeTruthy();
  expect(s.writes()).toBe(0);
},60000);
test('late completion and sandbox tool cannot write stale membership, including after rollback',async()=>{
  const s=setup();
  const d=await s.begin();
  const r=d.plan_revision;
  const release=s.pause();
  const pending=s.build('L',r);
  await s.action('rollback',{plan_revision:r});
  release();
  await expect(pending).rejects.toThrow(/版本/);
  const rev=(await s.begin()).plan_revision;
  expect(rev).not.toEqual(r);
  await expect(s.service().runTool({workspaceDir:s.ws,mode:'sandbox',block_id:'L',params:{plan_revision:rev,preview_route:false},
    script:"blockBuilder.place('U1',0,0);return blockBuilder.build();"})).rejects.toThrow(/成员/);
  expect(()=>s.service().deleteBlocks({workspaceDir:s.ws,block_id:'L',plan_revision:r})).toThrow(/版本/);
  expect(s.service().blockPlanStatus(s.ws).physical_plan.pending).toHaveLength(2);
  expect(s.writes()).toBe(0);
},30000);
test('a change in pad geometry or a lock invalidates the draft, and rollback remains available',async()=>{
  const s=setup();
  const {plan_revision}=await s.begin();
  s.board.parts[0].pins[0].holeWidthNm=300000;
  await expect(s.build('L',plan_revision)).rejects.toThrow(/已变化/);
  delete s.board.parts[0].pins[0].holeWidthNm;
  s.board.parts[0].fixed=true;
  await expect(s.build('L',plan_revision)).rejects.toThrow(/已变化/);
  expect((await s.action('rollback',{plan_revision})).phase).toBe('legacy');
});
test('offloaded plan still exposes candidate IDs and version to the parent',()=>{
  const data=buildOffloadedJsonSummary('eda_pcb_block_build',{ok:true,physical_plan:{
    phase:'draft',plan_revision:'r',candidates:[{id:'best'}],orders:new Array(100).fill('details'),
  }},{path:'test.yaml'});
  expect(data.physical_plan.plan_revision).toBe('r');
  expect(data.physical_plan.candidates[0].id).toBe('best');
});
