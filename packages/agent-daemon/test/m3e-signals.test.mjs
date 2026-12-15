import assert from 'node:assert/strict';
import test from 'node:test';
import {tsImport} from 'tsx/esm/api';
import {sample} from '../scripts/pcb-cases-v1.mjs';
const {peripheralScope}=await tsImport('../src/pcb/peripheralScope.ts',import.meta.url);
const {comparePeripherals}=await tsImport('../src/pcb/peripheralPlan.ts',import.meta.url);

function fixture() {
  const s=sample([[0,-3.5],[1,-3.5],[2,-3.5],[3,-3.5]]);
  const [u,pull,r,j,c]=s.parts;
  u.pins=u.pins.slice(0,1);
  u.pins[0].net='IN';
  function set(p,ref,n1,n2) {
    p.ref=ref;p.addIntoBom=true;
    p.pins[0].net=n1;p.pins[1].net=n2;
  }
  set(pull,'R1','IN','D3V3');
  set(r,'R2','IN','OUT');r.name='100Ω';
  set(j,'J1','OUT','GND');j.name='Header';
  set(c,'C1','OUT','AGND');
  s.selected=[u.id,pull.id];
  return {s,u,pull,r,j,c};
}
test('signal: a bead-fed local rail is distinguished from spare branches and signal shunts',()=>{
  const {s,u,pull,r,j,c}=fixture();u.addIntoBom=true;s.selected=[u.id];
  c.pins[0].net='IN';
  r.ref='L1';r.pins[1].net='A5V';j.pins[0].net='A5V';
  pull.addIntoBom=false;
  const link=()=>comparePeripherals(s,[]).scope.links.find(l=>l.ref==='C1');
  assert.deepEqual(link().role,{kind:'bypass',via:'L1',rail:'A5V'});
  assert.equal(link().active,false);
  assert.equal(comparePeripherals(s,[]).scope.links.find(l=>l.ref==='R1').role,undefined);
  for (const change of [()=>r.addIntoBom=false,()=>r.addIntoBom=undefined,()=>r.pins[1].net='AGND']){
    change();assert.notEqual(link().role?.kind,'bypass');r.addIntoBom=true;
  }
  r.pins[1].net='A5V';j.pins[0].net='IN';
  assert.notEqual(link().role?.kind,'bypass');
  assert.equal(c.pins[0].net,'IN');
});
test('signal: parallel RC between two anchor nets is shown on hold, never assigned to one pin',()=>{
  const {s,u,pull,c}=fixture();u.addIntoBom=true;s.selected=[u.id];
  c.pins[0].net='IN';
  u.pins.push({...u.pins[0],number:'9',net:'FB'});
  pull.pins[1].net=c.pins[1].net='FB';
  const result=comparePeripherals(s,[]);
  for(const ref of ['R1','C1']){
    const held=result.best.skipped.find(p=>p.ref===ref);
    assert.match(held.reason,/并联 RC/);assert.match(held.reason,/U1\.1/);assert.match(held.reason,/U1\.9/);
    assert.throws(()=>comparePeripherals(s,[ref]),/候选/);
  }
  c.addIntoBom=false;
  assert.doesNotMatch(comparePeripherals(s,[]).best.skipped.find(p=>p.ref==='R1').reason,/并联 RC/);
});
test('signal: a series link, a bias and a ground branch have distinct roles on the same net',()=>{
  const {s,u,c}=fixture();u.addIntoBom=true;s.selected=[u.id];
  c.pins[0].net='IN';
  const {links,groups}=comparePeripherals(s,[]).scope;
  const role=ref=>links.find(l=>l.ref===ref).role;
  assert.deepEqual(role('R1'),{kind:'bias',rail:'D3V3'});
  assert.deepEqual(role('C1'),{kind:'shunt',rail:'AGND'});
  assert.deepEqual(role('R2'),{kind:'series'});
  assert.deepEqual(groups.map(g=>g.refs),[['C1','R1']]);
});
test('signal: outside the box, a series resistor reveals the far endpoint without granting ownership',()=>{
  const {s}=fixture();
  const before=structuredClone(s);
  const {scope,active}=peripheralScope(s,[]);
  assert.equal(scope.links.length,1);
  const [link]=scope.links;
  assert.equal(link.ask,true);assert.equal(active.length,0);
  assert.deepEqual(link.paths,[{via:[{ref:'R2',name:'100Ω',net:'OUT'}],ref:'J1',pin:'1',name:'Header'}]);
  assert.throws(()=>peripheralScope(s,['C1']),/候选/);
  const [m]=peripheralScope(s,['R1']).active;
  assert.equal(m.target.net,'IN');assert.equal(m.body.ref,'R1');
  assert.deepEqual(s,before);
});
test('signal: ambiguous series destinations and duplicate feed references do not prove roles',()=>{
  const {s,u,r,j,c,pull}=fixture();u.addIntoBom=true;s.selected=[u.id];
  const link=ref=>comparePeripherals(s,[]).scope.links.find(l=>l.ref===ref);
  c.ref='J2';
  assert.equal(link('R2').role,undefined);
  c.ref='j1';c.pins[0].net='UNRELATED';
  assert.equal(link('R2').role,undefined);
  c.ref='C1';c.pins[0].net='IN';pull.addIntoBom=false;
  r.ref='L1';r.pins[1].net='A5V';j.ref='l1';
  assert.notEqual(link('C1').role?.kind,'bypass');
});
test('signal: unused parts, coupling capacitors and rail networks never create conducting paths',()=>{
  for (const edit of [({r})=>r.addIntoBom=false,({j})=>j.addIntoBom=false,({r})=>r.ref='C3',
    ({r,j})=>r.pins[1].net=j.pins[0].net='A5V_QSD']) {
    const f=fixture();edit(f);
    assert.equal(peripheralScope(f.s,[]).scope.links[0].paths,undefined);
  }
});
test('signal: two series resistors, loop and high fanout are bounded, stable and never add candidates',()=>{
  const {s,c,j}=fixture();
  c.ref='R3';c.pins[1].net='LAST';j.pins[0].net='LAST';
  const path=()=>peripheralScope(s,[]).scope.links[0].paths;
  assert.deepEqual(path()[0].via.map(v=>v.ref),['R2','R3']);
  c.pins[1].net='IN';
  assert.equal(path(),undefined);
  c.pins[1].net='LAST';
  for(let i=0;i<10;i++)s.parts.push({...j,id:'p'+i,ref:'J'+(10+i)});
  assert.equal(path(),undefined);
  assert.equal(peripheralScope(s,[]).active.length,0);
});
test('signal: incomplete population is not reported as a confirmed path, and the user can still choose',()=>{
  const {s,r}=fixture();
  delete r.addIntoBom;
  const [link]=peripheralScope(s,[]).scope.links;
  assert.equal(link.incomplete,true);
  assert.equal(link.paths,undefined);
  assert.equal(link.active,false);
  assert.equal(peripheralScope(s,['R1']).active.length,1);
});
