import {test,expect} from 'bun:test';
import {PcbBriefSchema} from '@eda-pi/protocol';
import {powerChannels,requiredOpening} from '../dist/pcb/block-first/powerChannels.js';
import {planPhysical} from '../dist/pcb/block-first/physicalPlan.js';
const dims={width_mm:.15,clearance_mm:.15,layers:[{id:1,reserved_mm:0},{id:2,reserved_mm:0}]};
test('branch widths, layer reservations and outer clearances consume real channel space',()=>{
  expect(requiredOpening(4,[],dims).span_mm).toBe(.75);
  expect(requiredOpening(4,[.5],dims).span_mm).toBe(1.1);
  const guarded={...dims,layers:dims.layers.map(l=>({...l,reserved_mm:.6}))};
  expect(requiredOpening(4,[.5],guarded).span_mm).toBe(1.7);
  expect(()=>requiredOpening(1,[],{...dims,layers:[]})).toThrow();
  expect(()=>requiredOpening(1,[NaN],dims)).toThrow();
});
test('multi-drop rails and signals count distinct modules, preserving separate protected nets',()=>{
  const input={dims,owner:new Map([['J','input'],['A','decoder'],['B','display']]),
    groups:new Map([['V',['J.1','A.1','A.2','B.1']],['D',['A.3','B.2','B.3']],['RF',['J.2','A.4']],['GND',['J.4','B.4']]]),
    rails:[{net:'V',sources:['J.1'],width_mm:.5}],signals:['D'],ground:['GND'],sensitive:['RF']};
  const out=powerChannels(input);
  expect(out.trees[0].loads.decoder).toBe(2);
  expect(out.trees[0].shared[1]).toEqual({net:'V',from:'decoder',to:'display'});
  expect(out.shared.find(t=>t.id==='decoder')).toMatchObject({signal_count:1,protected_crossings:['RF'],power:['V','V']});
  expect(()=>powerChannels({...input,ground:[]})).toThrow();
  expect(()=>powerChannels({...input,rails:[{net:'V',sources:['J.2'],width_mm:.5}]})).toThrow();
});
test('a timing capacitor incorrectly recorded as decoupling cannot be bound to the IC',()=>{
  const brief=PcbBriefSchema.parse({project_name:'test',modules:[{id:'logic',name:'logic',refs:['U1','C1','R1'],power_domains:['VCC']}],
    decoupling_and_peripherals:[{ref:'C1',role:'decoupling',net:'VCC',verified:true,target_ic:'U1'}]});
  const cfg={brief,constraints:null,circuits:[{VCC:['U1.1'],GND:['U1.2','C1.2'],RC:['R1.1','C1.1']}]};
  const result=planPhysical(cfg);
  expect(result.coverage.decoupling_conflicts[0]).toMatchObject({ref:'C1',reason:'capacitor_not_on_rail'});
  expect(result.describe().orders[0].subUnits).toEqual([]);
  expect(result.frozen).toContain('C1');
  expect(brief.decoupling_and_peripherals[0].verified).toBeTrue();
});
test('physical work orders budget power, return and sensitive traces before any coordinates exist',()=>{
  const brief=PcbBriefSchema.parse({project_name:'cut',modules:[
    {id:'A',name:'A',refs:['U1','C1']},{id:'B',name:'B',refs:['U2']}]});
  const circuits=[{VCC:['C1.1','U1.1','U2.1'],GND:['C1.2','U1.2','U2.2'],
    RF1_SIG:['U1.3','U2.3'],DATA:['U1.4','U2.4']}];
  const widths=layers=>planPhysical({brief,constraints:null,circuits,layers}).describe().orders.map(o=>o.opening);
  const [one,other]=widths([1]);
  expect(one).toEqual(other);
  expect(one).toMatchObject({signal:1,power:1,ground:1,sensitive:1});
  expect(one.need_mm).toBeGreaterThan(widths([1,2])[0].need_mm);
  expect(widths([1,1])[0]).toEqual(one);
});
