import assert from 'node:assert/strict';
import fs from 'node:fs';
import {parseArgs} from 'node:util';
import {parse} from 'yaml';
import {initialAssignments,physicalInputs,planPhysical} from '../dist/pcb/block-first/physicalPlan.js';
const {values:{project,pins}}=parseArgs({options:{project:{type:'string'},pins:{type:'string'}}});
assert(project,'--project is required');
const input=physicalInputs(project);
const usb=input.brief.modules.find(m=>m.id==='T1-power');
const battery=['BT1','BT2','BT3'];
// The archived power split is the only extra input to ranking. The optional
// pin sample is opened only AFTER ranking, to measure verification coverage.
input.assignments=initialAssignments(input.brief,[
  {id:'T1-batt',refs:battery},
  {id:'T1-usb',refs:usb.refs.filter(r=>!battery.includes(r))},
]);
const result=planPhysical(input);
const {before,candidates,tried,plan_id}=result;
const top=candidates[0];
assert.deepEqual([...top.transfer].sort(),['C28','C29','U10','U11']);
assert.deepEqual([top.from,top.to],['T3-decoder','T3b-decoder2']);
assert.deepEqual([top.signals_before,top.signals_after],[30,17]);
assert.deepEqual([before.remote,top.after.remote,before.local[top.to],top.after.local[top.to]],[56,43,217,250]);
assert.equal(before.total,top.after.total);
const {assignments,required,orders}=result.describe(top);
assert.equal(required.length,51);
assert.equal(required.filter(g=>g.net.startsWith('TM_')).length,19);
assert(required.some(g=>g.net==='RF1_SIG'));
const summary={
  plan_id, tried, improving:candidates.length, net_count:new Set(input.circuits.flatMap(c=>Object.keys(c))).size,
  before, candidates:candidates.slice(0,6),
  blocks:orders.map(o=>({id:o.id,refs_before:input.assignments.find(g=>g.id===o.id).refs.length,
    refs_after:o.refs.length,signal_ports_after:o.boundaryPorts.length})),
  affected_signals:required.length, required_connections:required.reduce((sum,g)=>sum+g.pins.length-1,0),
};
if (pins) {
  const sample=parse(fs.readFileSync(pins,'utf8')).analysis.partsOnNetVcc;
  const refs=assignments.flatMap(g=>g.refs);
  const sampled=new Map(sample.map(p=>[p.ref,p.pins]));
  assert.equal(sampled.size,sample.length);
  assert(sample.every(p=>refs.includes(p.ref)));
  const parts=refs.map(ref=>({ref,pins:sampled.get(ref)??[]}));
  const {coverage}=planPhysical({...input,parts});
  const missing=required.filter(g=>coverage.mismatches.includes(g.net)).map(g=>g.net).sort();
  summary.pin_sample={refs:refs.length,sampled_refs:sample.length,pads:sample.flatMap(p=>p.pins).length,
    mismatched_nets:coverage.mismatches.length,matched_affected:required.length-missing.length,
    missing_affected:missing,eligible:!coverage.mismatches.length && !coverage.extra.length && !coverage.missing.length};
  assert.equal(summary.pin_sample.eligible,false,'This regression uses a partial archive, not a complete PCB.');
  assert.equal(missing.length,24);
}
console.log(JSON.stringify(summary,null,2));
