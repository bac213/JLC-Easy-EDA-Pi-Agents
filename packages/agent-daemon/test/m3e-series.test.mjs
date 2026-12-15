import test from 'node:test';
import assert from 'node:assert/strict';
import {tsImport} from 'tsx/esm/api';
import {sample} from '../scripts/pcb-cases-v1.mjs';
const use=n=>tsImport('../src/pcb/'+n+'.ts',import.meta.url);
const {comparePeripherals}=await use('peripheralPlan');
const {checkedProposal}=await use('peripheralPolicy');
const {pose}=await use('pose');
const {measure,intersects}=await use('placementQuality');
const {orientSeries}=await use('seriesOrientation');

function clock() {
  const s=sample([[-3.2,1.6,3,1.5],[3.2,2.3,3,1.7],[3.2,2.3,4,2],
    [3.2,2.3,3,1.7,-1],[3.2,2.3,4,2],[3.2,2.3,3,1.5],[3.2,0,3,1.5,1,'CLOCK']]);
  const [u,...parts]=s.parts,r=parts.at(-1);
  u.bounds.minYNm=-3500000;u.bounds.maxYNm=3500000;
  u.pins=[u.pins[0],u.pins[1],u.pins[6]];
  for(const c of s.parts)c.addIntoBom=true;
  for(const c of parts.slice(1,-1)){c.pins[0].net='S1';c.addIntoBom=false;}
  parts[3].addIntoBom=true;
  const peer=structuredClone(parts[0]);
  peer.id=peer.ref='U2';
  for(const p of peer.pins){p.net='CLOCK';p.id='U2.'+p.number;}
  s.parts.push(peer);
  const toggled=parts.slice(1).map(c=>c.ref);
  return {s,u,r,peer,toggled};
}

test('series: even the last approved part gets a facing check after extended pose search',()=>{
  const {s,u,r,toggled}=clock(),original=structuredClone(s);
  const {base,best,score,trials}=comparePeripherals(s,toggled);
  assert.ok(trials>17 && trials<=49);
  const c=pose(r,best.moves.find(m=>m.id===r.id));
  assert.ok(!intersects(c.pins[0],u.pins[2],c.pins[1].bounds));
  assert.equal(c.rotation,180);
  assert.deepEqual(best.moves.map(m=>m.id),base.moves.map(m=>m.id));
  assert.deepEqual(checkedProposal(s,()=>best.moves,toggled),best);
  assert.deepEqual(score,measure(s,best));
  assert.deepEqual(s,original);
});

function single(x=34,y=0) {
  const {s,r,peer}=clock();
  s.selected=[s.parts[0].id,r.id];
  const remote=pose(peer,{dxNm:x*1e6-peer.xNm,dyNm:y*1e6-peer.yNm});
  remote.pins[x>0?0:1].net='OTHER';
  s.parts=[s.parts[0],r,remote];
  const toggled=[r.ref];
  const plan=checkedProposal(s,()=>[{id:r.id,dxNm:-988*50800,dyNm:0}],toggled);
  return {s,r,remote,plan,toggled};
}

test('series: ignore staging positions, preserve slots and identities',()=>{
  for(const x of [-34,34,14]){
    const {s,plan,toggled}=single(x);
    const after=orientSeries(s,plan,toggled);
    assert.deepEqual(after.moves,[{...plan.moves[0],turn:180}]);
    assert.deepEqual(orientSeries(s,after,toggled),after);
    assert.equal(plan.moves[0].turn,undefined);
  }
});

test('series: do not transfer a blocked exit to a placed far pad, or infer a path through a spare',()=>{
  for(const change of [({r})=>r.addIntoBom=false,({remote})=>remote.addIntoBom=false,
    ({remote})=>delete remote.addIntoBom,({s,remote})=>s.parts.push({...remote,id:'dup',ref:'U3'}),
    ({s})=>s.obstacles.push({id:'stub',net:'CLOCK',type:'Line',layer:1,bounds:s.parts[2].bounds})]){
    const f=single();change(f);
    assert.deepEqual(orientSeries(f.s,f.plan,f.toggled),f.plan);
  }
  const {s,plan,toggled}=single(-12);
  assert.deepEqual(orientSeries(s,plan,toggled),plan);
  const back=single(14);
  back.remote.pins[0].net='CLOCK';
  back.remote.pins[1].net='OTHER';
  assert.deepEqual(orientSeries(back.s,back.plan,back.toggled),back.plan);
});

test('series: a fixed far connection may not cut across an established pair guide or reservation',()=>{
  const {s,plan,toggled}=single(14);
  const lanes=[{ref:'R20',points:[{xNm:9000000,yNm:-1000000},{xNm:9000000,yNm:1000000}]}];
  assert.deepEqual(orientSeries(s,plan,toggled,[{lanes}]),plan);
  const bridge={ref:'C20',bounds:{minXNm:8500000,maxXNm:9500000,minYNm:-300000,maxYNm:300000}};
  assert.deepEqual(orientSeries(s,plan,toggled,[{lanes:[],bridge}]),plan);
});
