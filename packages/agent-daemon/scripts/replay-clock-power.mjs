// v47 research only. The snapshot supplies matched pad names and membership.
// Costs below receive no component coordinates, copper or assigned ports.
import assert from 'node:assert/strict';
import path from 'node:path';
import {clockInput} from './whole-board-input.mjs';
import {powerChannels} from '../dist/pcb/block-first/powerChannels.js';
const cfg=clockInput(path.resolve(process.argv[2]));
const groups=cfg.expected;
const topology=[
  ['VBUS_5V',['J1.A9','J1.B9'],['FB1.1']],
  ['VCC_5V',['FB1.2'],['D1.2','R23.1']],
  ['$1N89',['BT3.2'],['BT2.1']],
  ['$1N90',['BT2.2'],['BT1.1']],
  ['VBAT_BK',['BT1.2'],['D2.2']],
  ['VCC_RTC',['D1.1','D2.1'],['C5.1','C6.1']],
  ['RF1_VDD',['R23.2'],['C17.1','C18.1']],
];
const rails=topology.map(([net,sources,check])=>{
  for (const p of check) assert(groups.get(net).includes(p),net+' '+p);
  const width_mm=cfg.constraints.net_rules.find(r=>r.net===net).width_mm;
  return {net,sources,width_mm};
});
const demand=rails.reduce((sum,r)=>sum+groups.get(r.net).length-1,0);
assert.equal(demand,cfg.summary.demand.power);
const ground=['GND'],signals=cfg.nets;
const sensitive=[...groups.keys()].filter(n=>!signals.includes(n)&&!ground.includes(n)&&!rails.some(r=>r.net===n));
const assignments=changed=>new Map(cfg.layout(changed).placed.flatMap(b=>b.partsWorld.map(p=>[p.ref,b.blockId])));
function estimate(changed,margin) {
  const dims={width_mm:.15,clearance_mm:.15,layers:cfg.layers.map(id=>({id,reserved_mm:margin}))};
  return powerChannels({owner:assignments(changed),groups,rails,signals,ground,sensitive,dims});
}
const before=estimate(false,0),after=estimate(true,0);
function compact(model,mode) {
  return model[mode].map(({id,signal_count,power,protected_crossings,ground_pads,signal_only_mm,combined})=>
    ({id,signal_count,power,protected_crossings,ground_pads,signal_only_mm,span_mm:combined.span_mm}));
}
const owner=assignments(true);
const checks=cfg.brief.decoupling_and_peripherals.filter(p=>p.verified&&p.role==='decoupling').map(link=>{
  const power=groups.get(link.net)??[],gnd=groups.get('GND');
  const on=(pins,ref)=>pins.some(p=>p.startsWith(ref+'.'));
  const ref=link.ref,ic=link.target_ic;
  const candidates=power.filter(p=>p.startsWith(ic+'.'));
  const explicit=link.target_pin?ic+'.'+link.target_pin:undefined;
  const supply=on(power,ref)&&(explicit?candidates.includes(explicit):candidates.length>0);
  const target=explicit??(candidates.length===1?candidates[0]:undefined);
  // D1 and FB1 are series elements, not grounded ICs. Never infer which
  // tied-high pin is the IC supply by taking the first matching pad.
  const returns=on(gnd,ref)&&(!/^U\d/.test(ic)||on(gnd,ic));
  return {ref,ic,supply,returns,together:owner.get(ref)===owner.get(ic),target,candidates};
});
const needs_review=checks.filter(c=>!c.together||!c.supply||!c.returns||!c.target);
console.log(JSON.stringify({snapshot:cfg.summary.snapshot,offline:true,power_demand:demand,
  ground_demand:cfg.summary.demand.ground,decoupling:{count:checks.length,needs_review},
  layers:cfg.layers,trees:after.trees,before:compact(before,'star'),star:compact(after,'star'),
  shared:compact(after,'shared'),guard_scenario:compact(estimate(true,.6),'shared')},null,2));
