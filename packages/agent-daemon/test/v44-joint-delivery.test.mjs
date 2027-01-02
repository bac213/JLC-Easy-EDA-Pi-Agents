import {test,expect} from 'bun:test';
import {routeJoint,parseJointOptions} from '../dist/pcb/block-first/jointEscape.js';
import {planPorts} from '../dist/pcb/block-first/jointPorts.js';
import {inspectBlockDelivery} from '../dist/pcb/block-first/blockDelivery.js';
import {joinReports} from '../dist/pcb/block-first/jointCheckpoint.js';
import {checkPackConnectivity} from '../dist/pcb/block-first/packConnectivity.js';
import {buildOffloadedJsonSummary} from '../../agent-assets/extensions/eda-tools/offload.ts';

const nm=v=>Math.round(v*1e6);
const box=(x,y,X,Y)=>({minXNm:nm(x),minYNm:nm(y),maxXNm:nm(X),maxYNm:nm(Y)});
const xy=(x,y)=>({xNm:nm(x),yNm:nm(y)});
function part(ref,x,y,net='BUS',number='1',w=.6,h=.6) {
  const bounds=box(x-.8,y-.8,x+.8,y+.8);
  return {ref,id:ref,...xy(x,y),bounds,frame:bounds,fixed:false,addIntoBom:true,holes:[],layer:1,rotation:0,
    pins:[{id:ref+'.'+number,number,net,...xy(x,y),layer:1,bounds:box(x-w/2,y-h/2,x+w/2,y+h/2)}]};
}
function input(parts,groups,nets=['BUS']) {
  const scene={target:{project:'isolated',pcb:'test'},parts,board:box(0,0,45,35),boardAreaMm2:1575,
    boardHoles:[],silk:[],selected:[],vias:[],tracks:[],obstacles:[],pours:[]};
  const placed=groups.map((indices,i)=>({blockId:'B'+i,partsWorld:indices.map(k=>{
    const p=parts[k];
    return {id:p.id,ref:p.ref,xMm:p.xNm/1e6,yMm:p.yNm/1e6,rotationDeg:p.rotation,layer:1};
  }),localTracksWorld:[],localViasWorld:[]}));
  return {scene,placed,nets};
}
const track=(net,pointsMm)=>({net,pointsMm,layer:1,widthMm:.15});
const pair=()=>input([part('U1',6,12),part('U2',26,12)],[[0],[1]]);
test('common three-block tree uses both edges and emits exactly one via per seam',async()=>{
  const fixture=input([part('U1',6,10),part('U2',24,10),part('U3',24,28)],[[0],[1],[2]]);
  const copy=structuredClone(fixture);
  const {report,extras,accepted}=await routeJoint(fixture);
  expect(report.status).toBe('verified');
  expect(report.seams.map(s=>s.axis).sort()).toEqual(['x','y']);
  expect(report.layers).toEqual([1,2]);
  expect(report.retained_connections).toBe(2);
  for (const w of report.seams) for (const p of w.sites)
    expect(extras.addVias.filter(v=>v.xMm===p.xMm&&v.yMm===p.yMm)).toHaveLength(1);
  expect(JSON.stringify({extras,accepted})).not.toContain('__escape_');
  expect(checkPackConnectivity({...fixture,patch:extras,required:report.verified}).report.status).toBe('verified');
  expect(fixture).toEqual(copy);
},45000);
test('rotation changes aperture direction, obstacles choose an alternate window, protected layers and nets are excluded',async()=>{
  const a=pair();
  const p=planPorts(a);
  const site=p.seams[0].sites[0];
  a.scene.obstacles.push({type:'BoardVoid',id:'hole',net:'',layer:12,bounds:box(site.xMm-.1,site.yMm-.1,site.xMm+.1,site.yMm+.1)});
  expect(planPorts(a).seams[0].center_mm).not.toBe(site.yMm);
  const rotated=input([part('U1',10,6),part('U2',10,26)],[[0],[1]]);
  expect(planPorts(rotated).seams[0].axis).toBe('y');
  expect((await routeJoint(rotated)).report.status).toBe('verified');
  await expect(routeJoint({...a,layers:[1,15]})).rejects.toThrow(/层/);
  expect(planPorts({...a,protectedNets:['bus']}).unverified[0].net).toBe('BUS');
  expect(planPorts({...a,placed:a.placed.slice(0,1)}).unverified[0].net).toBe('BUS');
  const incomplete=await routeJoint({...a,expected:new Map([['BUS',['U1.1','U2.1','U3.1']]])});
  expect(incomplete.report.unverified[0].reason).toBe('schematic_terminal_mismatch');
  expect(incomplete.report.attempts).toEqual([]);
  expect(()=>parseJointOptions({nets:['BUS','BUS']})).toThrow();
  expect(()=>parseJointOptions({nets:['BUS'],first_nets:{B0:['OTHER']}})).toThrow();
},45000);
test('actual script copper wins over unrelated preview and records individual external pins',()=>{
  const {scene,placed}=input([part('U1',6,10),part('U2',24,10),part('U3',35,10)],[[0,1],[2]]);
  const v={variantId:'a',partsRel:placed[0].partsWorld,aabb:{minX:4,minY:8,maxX:26,maxY:12},
    localCopperSource:'script',localTracks:[track('BUS',[[6,10],[24,10]])],previewRoute:{routedConns:0}};
  const block={activeVariantId:'a',variants:[v]};
  const good=inspectBlockDelivery(scene,block);
  expect(good.local_groups).toEqual([{net:'BUS',pins:['U1.1','U2.1']}]);
  expect(good.exits[0].external_pads).toBe(1);
  v.localTracks[0].pointsMm[1]=[20,10];
  v.previewRoute.routedConns=1;
  expect(inspectBlockDelivery(scene,block).local_groups).toEqual([]);
  expect(inspectBlockDelivery(scene,block).open_local).toEqual(['BUS']);
});
test('timeout keeps only whole independently verified nets and never promotes omissions on resume',async()=>{
  const f=input([part('U1',6,10,'A'),part('U2',24,10,'A'),part('U3',6,16,'B'),part('U4',24,16,'B')],[[0,1,2,3]],['A','B']);
  const timed=await routeJoint(f,async()=>({budgetStopped:true,unresolved:[{net:'B'}],patch:{
    addTracks:[track('A',[[6,10],[24,10]]),track('B',[[6,16],[14,16]])]}}));
  expect(timed.report.status).toBe('partial');
  expect(timed.report.retained_connections).toBe(1);
  expect(timed.report.unfinished).toEqual(['B']);
  expect(timed.extras.addTracks.map(t=>t.net)).toEqual(['A']);
  expect(timed.report.attempts[0].timeout).toBe(true);
  const retry=await routeJoint({...f,nets:['A']},async()=>({unresolved:[],patch:timed.extras}));
  expect(joinReports(timed.report,retry.report).status).toBe('partial');
  const fake=await routeJoint(f,async()=>({unresolved:[],patch:{addTracks:[track('EXTRA',[[2,2],[3,3]])]}}));
  expect(fake.report.status).toBe('inconclusive');
  expect(fake.extras.addTracks).toHaveLength(0);
});
test('open peer discards the other half, its join via, and offload retains progress and blockers',async()=>{
  const {extras,report}=await routeJoint(pair(),async(local)=>{
    const pad=local.parts.find(p=>p.ref.startsWith('__escape_'));
    const ok=local.parts[0].pins[0].net==='BUS';
    return {unresolved:ok?[]:[{net:'BUS'}],patch:{addTracks:ok?[track('BUS',[[6,12],[pad.xNm/1e6,12]])]:[]}};
  });
  expect(report.unfinished).toEqual(['BUS']);
  expect(extras).toEqual({addTracks:[],addVias:[]});
  const data=buildOffloadedJsonSummary('eda_pcb_block_pack',{ok:false,diagnostics:{
    joint_escape:{...report,checkpoint_id:'done'}}},{path:'test.yaml'});
  expect(data.diagnostics.joint_escape.checkpoint_id).toBe('done');
  expect(data.diagnostics.joint_escape.unfinished).toEqual(['BUS']);
});
for (const [ref,num,net] of [['U24','3','TM1_P01'],['U42','14','VCC_5V']]) {
  test('remove the entire aggressor on a sealed '+ref+'.'+num+' escape',async()=>{
    // Controlled corridor geometry, independent of the radio clock replay.
    const f=input([part(ref,20.2,18,net,num,.45,.25),part('J1',8.5,18.6,net,'1',.5,.5),
      part('A1',20.2,19,'AGG'),part('A2',19.55,16.5,'AGG')],[[0,1,2,3]],['AGG']);
    const walls=[[19,18.42,21,18.42],[19,16.98,21,16.98],[20.68,16.98,20.68,18.42]];
    f.scene.tracks=walls.map(([x,y,X,Y],i)=>({id:'w'+i,net:'OTHER',widthNm:nm(.25),layer:1,a:xy(x,y),b:xy(X,Y)}));
    const {report,extras}=await routeJoint(f,async()=>({unresolved:[],patch:{
      addTracks:[{...track('AGG',[[20.2,19],[19.55,19],[19.55,16.5]]),widthMm:.2}]}}));
    expect(report.sealed).toContainEqual({offender:'AGG',net,pad:ref+'.'+num});
    expect(extras.addTracks).toHaveLength(0);
  });
}
