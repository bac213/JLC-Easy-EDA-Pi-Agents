import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach,expect,test} from 'bun:test';
import {createControl,controlConfig,controlReceipt,betterScore,assessTrial,failedTrial,decide,
  nextTrial,sandboxSnapshot,reserveTrial,finishTrial,loadControl} from '../dist/pcb/block-first/sandboxController.js';
import {prepareLanding,confirmLanding,reconcileLanding,requireLandingResolved,
  hasLandingChecks,observeLanding} from '../dist/pcb/block-first/landingMonitor.js';
import {buildOffloadedJsonSummary} from '../../agent-assets/extensions/eda-tools/offload.ts';
import {createPcbPatchService} from '../dist/pcb/pcbPatchService.js';

const ws=[];
function tmp(){const t=fs.mkdtempSync(path.join(os.tmpdir(),'pcb-v45-'));ws.push(t);return t;}
afterEach(()=>{for(const t of ws.splice(0))fs.rmSync(t,{recursive:true,force:true});});
const xy=(x,y)=>({xNm:x*1e6,yNm:y*1e6});
const bounds=(x,y)=>({minXNm:(x-.3)*1e6,maxXNm:(x+.3)*1e6,minYNm:(y-.3)*1e6,maxYNm:(y+.3)*1e6});
function part(ref,x,y,net){
  return {id:ref,ref,layer:1,rotation:0,fixed:false,holes:[],bounds:bounds(x,y),frame:bounds(x,y),...xy(x,y),
    pins:[{id:ref+'.1',number:'1',layer:1,net,...xy(x,y),bounds:bounds(x,y)}]};
}
const scene={target:{project:'test',pcb:'v45',tab:'a'},selected:[],silk:[],pours:[],vias:[],tracks:[],
  obstacles:[],board:{minXNm:0,minYNm:0,maxXNm:40e6,maxYNm:30e6},boardAreaMm2:1200,boardHoles:[],
  parts:[part('U1',6,10,'A'),part('U2',24,10,'A'),part('U3',6,20,'B'),part('U4',24,20,'B')]};
const groups=[{net:'A',pins:['U1.1','U2.1']},{net:'B',pins:['U3.1','U4.1']}];
const line={net:'A',widthMm:.15,layer:1,pointsMm:[[6,10],[24,10]]};
const track={id:'s',net:'A',widthNm:150000,layer:1,a:xy(6,10),b:xy(24,10)};
const config=(max_trials=3)=>controlConfig({max_trials},{nets:['A','B'],budget_ms:5000},{},[],['L','R']);
const solution=n=>({eligible:true,cause:'open_interface',checkpoint_id:'id-'+n,nets:['B'],blockers:[],
  timed_out:false,unverified:[],score:{board_open:348-n,scope_open:221-n,scope_total:221,
    tight_gaps:1,open_span_mm:7,vias:n,length_mm:n,elapsed_ms:1000}});
test('the original 203,201,194 comparison is order independent and stops at the cap',()=>{
  for(const sequence of [[203,201,194],[194,201,203],[201,203,194]]){
    let c=createControl('test',config());
    for(const n of sequence) c=decide(c,nextTrial(c),solution(n));
    const report=controlReceipt(c);
    expect(report.best.checkpoint_id).toBe('id-203');
    expect(new Set(c.history.map(t=>t.key)).size).toBe(3);
    expect(report.budget.remaining_solver_ms).toBe(0);
    expect(report.stopped).toBe(true);
    expect(nextTrial(c)).toBeUndefined();
  }
  const s=solution(203).score;
  for(const k of ['board_open','scope_open','tight_gaps','open_span_mm','length_mm','vias','elapsed_ms'])
    expect(betterScore(s,{...s,[k]:s[k]+1})).toBeLessThan(0);
});
test('eligibility is a gate, not a bonus, and a different denominator cannot beat a known branch',()=>{
  let c=createControl('test',config(6));
  c=decide(c,nextTrial(c),solution(203));
  const raw=solution(211);
  for(const x of [{...raw,eligible:false},{...raw,score:{...raw.score,scope_total:232}},
      {...raw,unverified:['AFTER_ECO']}]){
    c=decide(c,nextTrial(c),x);
    expect(c.best.checkpoint_id).toBe('id-203');
  }
  expect(controlReceipt(c).next).toBe('check_terminals_and_rules');
  expect(nextTrial(c)).toBeUndefined();
});
test('the next distinct comparison follows the measured failure',()=>{
  for(const [cause,next] of [['timeout','split_batch'],['sealed','reroute_responsible'],['inheritance','reroute_responsible'],['open_interface','move_window']]){
    let c=createControl('test',config(6));
    c=decide(c,nextTrial(c),{...failedTrial('x',cause),timed_out:cause==='timeout',nets:['B']});
    expect(nextTrial(c).kind).toBe(next);
  }
});
test('replays actual endpoints, rejects a changed critical net and never certifies a partial tree',()=>{
  const joint={checkpoint_id:'je_trial',requested:['A','B'],verified:[groups[0]],unfinished:['B'],
    attempts:[{timeout:true}],retained_connections:1,sealed:[],unverified:[]};
  const arg={scene,patch:{addTracks:[line]},placed:[],critical:['A'],joint,elapsed_ms:42,tight_gaps:0,lockedRefs:[]};
  expect(assessTrial(arg)).toMatchObject({eligible:true,cause:'timeout',score:{board_open:1,scope_open:1,scope_total:2}});
  expect(assessTrial({...arg,critical:['B']})).toMatchObject({eligible:false});
  expect(assessTrial({...arg,required:[groups[1]]})).toMatchObject({eligible:false});
  expect(assessTrial({...arg,joint:{...joint,retained_connections:2}}).eligible).toBe(false);
  expect(assessTrial({...arg,patch:{addTracks:[{...line,pointsMm:[[6,10],[18,10]]}]}}).eligible).toBe(false);
  expect(assessTrial({...arg,joint:{...joint,unverified:[{net:'B'}]}}).eligible).toBe(false);
});
test('a changed unprotected primitive ID cannot renew budget, protected geometry and rule changes invalidate scope',()=>{
  const s={...scene,tracks:[track]};
  const stamp=(scene,rules={})=>sandboxSnapshot(scene,[],[],rules,null,null,'legacy');
  const id=stamp(s);
  const same={...scene,tracks:[{...track,id:'new-id'}]};
  expect(stamp(same)).toBe(id);
  expect(stamp(same,{protectedPrimitiveIds:['s']})).not.toBe(stamp(s,{protectedPrimitiveIds:['s']}));
  expect(stamp(s,{constraints:{default_via_diameter_mm:.7}})).not.toBe(id);
  expect(stamp({...s,tracks:[{...track,widthNm:160000}]})).not.toBe(id);
  const a=createControl(id,config());
  const b=createControl(stamp(same),controlConfig({}, {nets:['B','A'],budget_ms:5000},{},[],['L','R']));
  expect(a.id).toBe(createControl(stamp(same),{...b.config,limit:3}).id);
  const dir=tmp();
  const running=reserveTrial(dir,a,nextTrial(a));
  expect(()=>reserveTrial(dir,a,nextTrial(a))).toThrow(/会话/);
  expect(()=>reserveTrial(dir,running,nextTrial(a))).toThrow(/并发/);
  finishTrial(dir,running,solution(203));
  const restored=loadControl(dir,a.id);
  expect(restored.best.checkpoint_id).toBe('id-203');
  expect(controlReceipt(restored).budget.remaining_trials).toBe(2);
  const d=buildOffloadedJsonSummary('eda_pcb_block_pack',{diagnostics:{routing_control:controlReceipt(restored)}},{path:'test.yaml'});
  expect(d.diagnostics.routing_control.best.checkpoint_id).toBe('id-203');
});
test('successful readback ignores regenerated IDs but holds on equal-count net substitution and checks exact ack',async()=>{
  const dir=tmp();
  const intended={...scene,tracks:[track]};
  let p=prepareLanding(dir,scene,intended,'rc_test');
  expect(()=>requireLandingResolved(dir,scene)).toThrow(/暂停/);
  const ok=await confirmLanding(dir,scene,p,'checkpoint',async()=>({...scene,tracks:[{...track,id:'changed',a:track.b,b:track.a}]}));
  expect(ok.status).toBe('matched');
  expect(hasLandingChecks(dir)).toBe(false);
  p=prepareLanding(dir,scene,intended,'rc_test');
  const wrong={...scene,tracks:[{...track,net:'B',a:xy(6,20),b:xy(24,20)}]};
  const hold=await confirmLanding(dir,scene,p,'checkpoint',async()=>wrong);
  expect(hold.status).toBe('hold');
  expect(hold.actual.non_gnd).toBe(hold.expected.non_gnd);
  expect(hold.actual.islands).not.toBe(hold.expected.islands);
  expect(()=>requireLandingResolved(dir,wrong)).toThrow(/checkpoint/);
  expect(reconcileLanding(dir,wrong,hold.expected.stamp).status).toBe('hold');
  expect(reconcileLanding(dir,wrong,hold.actual.stamp).status).toBe('acknowledged');
  expect(hasLandingChecks(dir)).toBe(false);
});
test('unconfirmed readback survives restart without undo and automatically clears only on proven original or expected geometry',async()=>{
  const dir=tmp();
  const p=prepareLanding(dir,scene,{...scene,tracks:[track]},'rc_test');
  const res=await confirmLanding(dir,scene,p,'cp1',async()=>{throw Error('offline');});
  expect(res.status).toBe('hold');
  expect(()=>requireLandingResolved(dir,scene)).toThrow();
  expect(reconcileLanding(dir,scene).status).toBe('original');
  expect(hasLandingChecks(dir)).toBe(false);
  expect(observeLanding(scene).non_gnd).toBe(2);
});
test('the real write queue captures again under its lock and blocks a second write after a divergent acknowledgement',async()=>{
  const dir=tmp();
  let live=structuredClone(scene),writes=0,captures=0,inside=false;
  const cli={async callCliCommand(cmd,params){
    if(cmd==='session.list')return [{sessionId:'s',title:'PCB',headless:false,status:'alive'}];
    expect(inside).toBe(true);
    if(params.args?.ignoreSelection){
      captures++;
      return {scene:structuredClone(live),stamp:'s'+captures};
    }
    if(params.args?.patch){
      writes++;
      live.tracks=[{...track,id:'other-id',b:xy(18,10)}];
      return {ok:true,createdTrackIds:['other-id']};
    }
    throw new Error(cmd);
  }};
  const lock=async fn=>{
    expect(inside).toBe(false);
    inside=true;
    try{return await fn();}finally{inside=false;}
  };
  const req={workspaceDir:dir,patch:{addTracks:[line]},options:{minClearanceMm:.15},
    controlled:{id:'test',staged_id:'staged',expected:{...scene,tracks:[track]}}};
  const p=createPcbPatchService(cli,lock);
  const res=await p.applyPatch(req);
  expect(res.ok).toBe(true);
  expect(res.landing_check.status).toBe('hold');
  expect(res.landing_check.checkpoint_id).toBeTruthy();
  expect(captures).toBe(2);
  const restarted=createPcbPatchService(cli,lock);
  await expect(restarted.applyPatch(req)).rejects.toThrow(/暂停/);
  expect((await restarted.checkLanding(dir)).status).toBe('hold');
  live.tracks=[{...track,id:'recovered'}];
  expect((await restarted.checkLanding(dir)).status).toBe('matched');
  expect(writes).toBe(1);
  expect(hasLandingChecks(dir)).toBe(false);
});
