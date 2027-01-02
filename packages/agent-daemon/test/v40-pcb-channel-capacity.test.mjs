import test from 'node:test';
import assert from 'node:assert/strict';
import {
  topology, crossingNets, interfaces, relocate, slots, requiredSpan, freeWindows, allocate, sampleSection, auditFaces, centerFromPads,
} from '../scripts/pcb-channel-capacity.mjs';

const modules=[{id:'a',refs:['U1','C1','U2']},{id:'b',refs:['U3']},{id:'c',refs:['U4']}];
const circuits=[
  {A:['U1.1','U3.1'],B:['U2.1','U2.2','U3.2','U4.2'],S:['U1.2','U2.3'],GND:['C1.1','U1.3']},
  {B:['U3.2','U4.2'],GND:['U3.3','U4.3']},
];
const rules={width:.15,clearance:.15,grid:.127,utilization:.75};
test('one hyperedge per cut, even for a net on three blocks with duplicated terminals',()=>{
  const t=topology(modules,circuits);
  const signals=interfaces(t,new Set(['GND']));
  assert.equal(signals.length,2);
  assert.deepEqual(signals[1],{blocks:['a','b','c'],nets:['B']});
  assert.deepEqual(crossingNets(t,['a'],['A','B','S','B']),['A','B']);
  assert.deepEqual(crossingNets(t,['a','b'],['A','B','S']),['B']);
});
test('moving a rigid group can replace a cut net with a new one without mutating the netlist',()=>{
  const t=topology(modules,circuits);
  const after=relocate(t,['U1','C1'],'b');
  assert.deepEqual(crossingNets(after,['a'],['A','B','S']),['B','S']);
  assert.equal(t.owner.get('U1'),'a');
  assert.equal(after.terminals,t.terminals);
  assert.throws(()=>relocate(t,['U9'],'b'),/Missing component/);
  assert.throws(()=>topology([...modules,{id:'d',refs:['U1']}],circuits),/Ambiguous/);
  assert.throws(()=>topology(modules,[...circuits,{Y:['U1.1']}]),/Contradictory/);
  assert.throws(()=>topology(modules,[{X:['U5.1']}]),/Unmapped/);
});
test('reserve both boundaries, round pitch up, and derate each layer separately',()=>{
  assert.deepEqual(slots(3,rules),{ideal:9,onGrid:7,budget:5});
  assert.deepEqual(requiredSpan(17,3,rules),{ideal:1.95,onGrid:2.482,budget:3.244});
  assert.equal(requiredSpan(0,1,rules).budget,0);
  assert.deepEqual(slots(.2,rules),{ideal:0,onGrid:0,budget:0});
  assert.throws(()=>slots(2,{...rules,grid:0}));
  assert.throws(()=>requiredSpan(8,0,rules));
});
test('sizing and counting are inverse on the selected rule grid',()=>{
  for(let n=1;n<=60;n++) for (let k=1;k<=4;k++) {
    const widths=requiredSpan(n,k,rules);
    for(const metric of ['ideal','onGrid','budget']) {
      const width=widths[metric];
      assert.ok(k*slots(width,rules)[metric]>=n);
      assert.ok(k*slots(width-.0001,rules)[metric]<n);
    }
  }
});
test('merge overlapping occlusions and never turn fragmented space into a continuous opening',()=>{
  const openings=freeWindows([0,10],[[3,4],[0,1],[4,5],[3.1,4.2],[-2,-1],[9,12]]);
  assert.deepEqual(openings,[[1,3],[5,9]]);
  assert.deepEqual(freeWindows([0,5],[[-1,8]]),[]);
  assert.ok(slots(6,rules).budget > 2*slots(3,rules).budget);
});
test('cannot spend idle layer capacity on ineligible nets, even when total slots suffice',()=>{
  const gates=[{id:'T',slots:1},{id:'B',slots:2}];
  const both={net:'b',allowed:['T','B']};
  const fixed={net:'f',allowed:['T']};
  assert.deepEqual(allocate([both,fixed,{net:'x',allowed:['T']}],gates).unmatched,['x']);
  const fit=allocate([both,{net:'f',allowed:['T','C']},{net:'x',allowed:['T','C']}],
    [...gates,{id:'C',slots:1}]);
  assert.deepEqual(fit.unmatched,[]);
  assert.equal(fit.usage.find(g=>g.id==='B').nets[0],'b');
  assert.throws(()=>allocate([both,both],gates),/Duplicate/);
});
test('a trunk crossing twice costs two events but is still one net',()=>{
  const tracks=[{net:'N',layer:1,pointsMm:[[0,0],[2,2],[2,3],[0,5]]}];
  assert.deepEqual(sampleSection(tracks,1),[['N',1,1],['N',1,4]]);
});
test('the window estimate needs trial pads on both sides and ignores distant same-side branches',()=>{
  const pin=(net,x,y)=>({net,xNm:x*1e6,yNm:y*1e6});
  const parts=[{pins:[pin('A',0,99),pin('A',4,2),pin('A',6,4),pin('B',3,8),pin('B',7,12),pin('C',1,0)]}];
  assert.deepEqual(centerFromPads(parts,['A','B','C'],5),{nets:['A','B'],center:6});
  assert.equal(centerFromPads(parts,['C'],5).center,null);
});
test('opposite labels need not face a specified interface, even if same-block chords cross',()=>{
  const port=(side,net,worldXMm,worldYMm)=>({side,net,worldXMm,worldYMm});
  const a={ports:[port('W','N',0,0),port('E','X',0,2)]};
  const b={ports:[port('E','N',3,2),port('W','X',3,0)]};
  const result=auditFaces(a,b,['N','X','Y'],'E','W');
  assert.equal(result.opposite,2);
  assert.equal(result.facing,1);
  assert.equal(result.chordCrossings,1);
  assert.deepEqual(result.missing,['Y']);
});
