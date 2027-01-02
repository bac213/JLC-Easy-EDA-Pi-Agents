import { afterEach, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBlockFirstService } from '../dist/pcb/block-first/service.js';
import { buildModuleBlockVariantFromPoses } from '../dist/pcb/moduleBlock.js';
import { checkPackConnectivity, parsePackConnections } from '../dist/pcb/block-first/packConnectivity.js';
import { PcbToolLibraryStore } from '../dist/tools/toolLibraryStore.js';
import { buildOffloadedJsonSummary } from '../../agent-assets/extensions/eda-tools/offload.ts';

const nm = x => Math.round(x*1e6);
const pt = (x,y) => ({xNm:nm(x),yNm:nm(y)});
const rect = (x,y,X,Y) => ({minXNm:nm(x),minYNm:nm(y),maxXNm:nm(X),maxYNm:nm(Y)});
function pad(ref,x,y,net='BUS') {
  const p = { ...pt(x,y), layer:1, bounds:rect(x-.4,y-.4,x+.4,y+.4) };
  return { id:ref,ref,...p,frame:p.bounds,name:ref,rotation:0,holes:[],fixed:false,addIntoBom:true,
    pins:[{...p,id:ref+'.1',net,number:'1'}] };
}
const board = {
  target:{project:'p',pcb:'b',tab:'t'}, selected:[], board:rect(0,0,40,24), boardOutlineKind:'rect',
  boardPolygon:[pt(0,0),pt(40,0),pt(40,24),pt(0,24)], boardHoles:[], boardAreaMm2:960,
  parts:[pad('J1',5,10),pad('J2',15,10),pad('J3',25,10)],
  tracks:[],vias:[],pours:[],obstacles:[],silk:[],copperLayers:[1,2].map(id=>({id,name:String(id),signal:true})),
};
const tr = (x1,x2) => ({net:'BUS',widthMm:.15,layer:1,pointsMm:[[x1,10],[x2,10]]});
const track = {id:'t',net:'BUS',widthNm:nm(.15),layer:1,a:pt(5,10),b:pt(15,10)};
const required = [{net:'BUS',pins:['J1.1','J2.1']}];
const check = (scene,patch,required) => checkPackConnectivity({scene,patch,placed:[],required}).report;

test('same global count, same net, different live islands must reject',()=>{
  const r=check({...board,tracks:[track]},{deleteTrackIds:['t'],addTracks:[tr(15,25)]});
  expect(r.before).toBe(r.after);
  expect(r.status).toBe('blocked');
  expect(r.issues[0]).toMatchObject({source:'live',net:'BUS',islands:[['J1.1'],['J2.1']]});
});
test('required subgroups are independent of remaining work on the same net',()=>{
  expect(check(board,{addTracks:[tr(5,15)]},required)).toMatchObject({
    status:'verified',before:2,after:1,retained_connections:1,required_connections:1,
  });
  expect(check(board,{}).status).toBe('unverified');
  expect(check(board,{addTracks:[{...tr(5,15),layer:2}]},required).status).toBe('blocked');
  expect(check(board,{},required).failed_nets).toEqual(['BUS']);
});
test('missing, ambiguous, wrong-net, synthetic and malformed promises cannot pass',()=>{
  const odd=[{net:'BUS',pins:['J1.1','J2.9']}];
  expect(check(board,{},odd).issues[0].missing).toContain('J2.9');
  expect(check(board,{},[{net:'OTHER',pins:required[0].pins}]).status).toBe('blocked');
  const parts=[...board.parts,pad('J1',35,15)];
  expect(check({...board,parts},{addTracks:[tr(5,15)]},required).issues[0].ambiguous).toEqual(['J1.1']);
  for (const bad of [null,{},[...required,...required],[{net:'BUS',pins:['J1.1','__escape_1.1']}],
    [{net:'GND',pins:['J1.1','J2.1']}],[{net:'BUS',pins:['J1.1','j1.1']}],[{net:'BUS',pins:['J1']}]]){
    expect(()=>parsePackConnections(bad)).toThrow();
  }
});
test('fresh foreign-net collision blocks even an undeclared preview',()=>{
  const report=check({...board,parts:[...board.parts,pad('C1',11,10,'OTHER')]},{addTracks:[tr(5,15)]});
  expect(report.shorts).toBeGreaterThan(0);
  expect(report.status).toBe('blocked');
});
test('repeated connector pin numbers preserve existing copper by physical pad ID',()=>{
  const scene=structuredClone(board);
  scene.tracks.push(track);
  scene.parts[0].pins.push({...pad('extra',7,12).pins[0],number:'1'});
  expect(check(scene,{})).toMatchObject({status:'unverified',live_groups:1,preserved_live_groups:1});
  expect(check(scene,{},required).issues[0].ambiguous).toEqual(['J1.1']);
  const result=check(scene,{deleteTrackIds:['t']});
  expect(result.issues[0].islands[0]).toContain('J1.1#J1.1');
});

const cleanup=[];
afterEach(()=>{for(const f of cleanup.splice(0)) f();});
function setup() {
  const workspaceDir=fs.mkdtempSync(path.join(os.tmpdir(),'pcb-v42-'));
  const root=path.join(workspaceDir,'.eda-agent');
  fs.mkdirSync(path.join(root,'pcb-blocks'),{recursive:true});
  fs.writeFileSync(path.join(root,'pcb-brief.yaml'),[
    'schema_version: pcb-brief/v1','source: agent_contract','project_name: test',
    'modules: []','nets:','  - name: BUS','    pins: [J1.1, J2.1, J3.1]',
  ].join('\n'));
  const file=path.join(root,'pcb-blocks','L.json');
  const variant=buildModuleBlockVariantFromPoses({scene:board,variantId:'v',label:'test',preserveOrigin:true,
    poses:[{ref:'J1',xMm:-5,yMm:0,rotationDeg:0},{ref:'J2',xMm:5,yMm:0,rotationDeg:0}],
    localTracks:[{...tr(-5,5),pointsMm:[[-5,0],[5,0]]}]});
  const block={blockId:'L',strategy:'test',activeVariantId:'v',refs:['J1','J2'],variants:[variant],
    pinnedWorldPosMm:{xMm:10,yMm:10,rotationDeg:0},createdAt:new Date().toISOString()};
  fs.writeFileSync(file,JSON.stringify(block));
  let scene=structuredClone(board);
  const store=new PcbToolLibraryStore(path.join(workspaceDir,'store.db'));
  cleanup.push(()=>{store.close();fs.rmSync(workspaceDir,{recursive:true,force:true});});
  let writes=0;
  let changeDuringWrite=false;
  const restart=()=>createBlockFirstService({toolStore:store,patchService:{
    captureLiveScene:async()=>({scene}),resolveLockedRefs:()=>new Set(),
    applyPatch:async({sceneMatches})=>{
      expect(typeof sceneMatches).toBe('function');
      if (changeDuringWrite) scene={...scene,tracks:[track]};
      if (!sceneMatches(scene)) return {ok:false,validation:{summary:{},errors:['drift']}};
      writes++;
      return {ok:true,checkpointId:'test'};
    },
  }});
  let svc=restart();
  const pack=(opts={},apply=false,groups=required)=>svc.packBlocks({workspaceDir,
    options:{useMacroPrior:false,allowRotation:false,legalizeOnly:true,...opts},
    required_connections:groups,apply});
  return {scene,pack,writes:()=>writes,change:()=>{changeDuringWrite=true;},restart:()=>{svc=restart();},
    mutateBlock:()=>fs.writeFileSync(file,JSON.stringify({...block,refs:['J1']})),
    review:staged_id=>svc.reviewStagedPatch({staged_id,workspaceDir}),
    apply:staged_id=>svc.applyStagedPatch({staged_id,workspaceDir}),
    stagedFile:id=>path.join(root,'pcb-staged',id+'.json')};
}
test('pack, review and commit bind declared groups to actual inherited copper',async()=>{
  const s=setup();
  const pack=await s.pack();
  expect(pack.validation_errors).toEqual([]);
  expect(pack.staged_id).toBeTruthy();
  expect(pack.pack_connectivity.status).toBe('verified');
  expect(pack.routing_global.outcome).toBe('preview');
  expect((await s.review(pack.staged_id)).ready_to_land).toBe(true);
  const res=await s.apply(pack.staged_id);
  expect(res.ok).toBe(true);
  expect(res.routing_global.estimate.source).toBe('projected');
  expect(s.writes()).toBe(1);
},30000);
test('a foreign pad forces a real inheritance drop and identifies the affected block',async()=>{
  const s=setup();
  s.scene.parts.push(pad('X1',10,10,'OTHER'));
  const pack=await s.pack();
  expect(pack.pack_connectivity.dropped[0]).toMatchObject({blockId:'L',net:'BUS'});
  expect(pack.pack_connectivity.retained_connections).toBe(0);
  expect(pack.staged_id).toBeUndefined();
  expect(s.writes()).toBe(0);
});
test('restart reuses valid on-disk input and supersedes the old pack on a new stage',async()=>{
  const s=setup();
  const old=await s.pack();
  s.restart();
  expect((await s.review(old.staged_id)).ready_to_land).toBe(true);
  const next=await s.pack();
  expect((await s.review(old.staged_id)).ready_to_land).toBe(false);
  expect((await s.apply(old.staged_id)).ok).toBe(false);
  s.restart();
  expect((await s.apply(next.staged_id)).ok).toBe(true);
  expect(s.writes()).toBe(1);
});
test('filtered or disabled copper fails preview and direct write, with no stage',async()=>{
  const s=setup();
  for (const apply of [false,true]){
    const p=await s.pack({includeLocalCopper:false},apply);
    expect(p.ok).toBe(false);
    expect(p.pack_connectivity.issues[0].blocks).toEqual(['L']);
    expect(p.staged_id).toBeUndefined();
  }
  expect(s.writes()).toBe(0);
});
test('virtual pack is only a forecast, legacy placement without promises stays available',async()=>{
  const s=setup();
  const virtualBoardMm={width:40,height:24,originX:0,originY:0};
  const virtual=await s.pack({virtualBoardMm});
  expect(virtual.staged_id).toBeUndefined();
  expect(virtual.pack_connectivity.virtual).toBe(true);
  await expect(s.pack({virtualBoardMm},true)).rejects.toThrow(/虚拟/);
  const draft=await s.pack({includeLocalCopper:false},false,[]);
  expect(draft.pack_connectivity.status).toBe('unverified');
  expect(draft.staged_id).toBeTruthy();
  expect(s.writes()).toBe(0);
});
test('moving copper with the same segment count invalidates pending review and apply',async()=>{
  const s=setup();
  s.scene.tracks.push({...track,id:'t2',a:pt(4,20),b:pt(10,20)});
  const p=await s.pack();
  s.scene.tracks[0].a.xNm+=nm(1);
  const review=await s.review(p.staged_id);
  expect(review.pack_connectivity.stale).toBe(true);
  expect(review.ready_to_land).toBe(false);
  expect((await s.apply(p.staged_id)).ok).toBe(false);
  expect(s.writes()).toBe(0);
});
test('superseded, legacy and changed-block packs must be regenerated',async()=>{
  const s=setup();
  const old=await s.pack();
  const p=await s.pack();
  expect((await s.apply(old.staged_id)).ok).toBe(false);
  const file=s.stagedFile(p.staged_id);
  const json=JSON.parse(fs.readFileSync(file,'utf8'));
  delete json.pack_guard;
  fs.writeFileSync(file,JSON.stringify(json));
  expect((await s.apply(p.staged_id)).ok).toBe(false);
  const last=await s.pack();
  s.mutateBlock();
  expect((await s.review(last.staged_id)).ready_to_land).toBe(false);
  expect((await s.apply(last.staged_id)).ok).toBe(false);
  expect(s.writes()).toBe(0);
});
test('commit queue detects a changed board in both landing paths',async()=>{
  for(const direct of [true,false]){
    const s=setup();
    s.change();
    const p=await s.pack({},direct);
    expect((direct?p:await s.apply(p.staged_id)).ok).toBe(false);
    expect(s.writes()).toBe(0);
  }
});
test('large tool offload keeps failures and workflow state visible',()=>{
  const report=check(board,{},required);
  for(const tool of ['eda_pcb_patch','eda_pcb_block_pack']){
    const out=buildOffloadedJsonSummary(tool,{ok:false,pack_connectivity:report,
      routing_global:{outcome:'preview'}},{path:'test.yaml'});
    expect(out.pack_connectivity.failed_nets).toEqual(['BUS']);
    expect(out.pack_connectivity.issues[0].islands.length).toBe(2);
    expect(out.routing_global.outcome).toBe('preview');
  }
});
