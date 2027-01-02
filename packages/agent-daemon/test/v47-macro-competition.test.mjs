import {test, expect} from 'bun:test';
import {maskedMacroRetry} from '../dist/ml/modelRegistry.js';
import {buildOrderedMacroInputs} from '../dist/pcb/macroFloorplanAdvisor.js';
import {comparePacks,rankEvidence,channelEstimate} from '../dist/pcb/block-first/macroCompetition.js';
import {controlReceipt,createControl,controlConfig,decide,nextTrial} from '../dist/pcb/block-first/sandboxController.js';
import {buildOffloadedJsonSummary} from '../../agent-assets/extensions/eda-tools/offload.ts';

const point=(x,y)=>({xNm:x*1e6,yNm:y*1e6});
const box=(x,y,d)=>({minXNm:(x-d)*1e6,maxXNm:(x+d)*1e6,minYNm:(y-d)*1e6,maxYNm:(y+d)*1e6});
function part(ref,x,nets) {
  const bounds=box(x,10,1);
  return {ref,id:ref,...point(x,10),layer:1,name:ref,rotation:0,fixed:false,addIntoBom:true,holes:[],bounds,frame:bounds,
    pins:nets.map((net,i)=>({id:ref+'.'+(i+1),net,number:String(i+1),layer:1,...point(x,10+i*.5),bounds:box(x,10+i*.5,.15)}))};
}
const scene={target:{project:'test',pcb:'v47'},selected:[],silk:[],vias:[],tracks:[],obstacles:[],pours:[],
  board:{minXNm:0,minYNm:0,maxXNm:40e6,maxYNm:30e6},boardHoles:[],boardAreaMm2:1200,
  parts:[part('U1',6,['BUS']),part('U2',24,['BUS'])]};
function fixture(claim={},parts=[part('U1',6,['VCC','VCC','GND']),part('U2',24,['VCC','GND']),part('C1',12,['VCC','GND'])]) {
  const entry={ref:'C1',target_ic:'U1',net:'VCC',verified:true,role:'decoupling',...claim};
  const opts={moduleMap:Object.fromEntries(parts.map(p=>[p.ref,'g'])),
    brief:{modules:[],nets:[],decoupling_and_peripherals:claim===null?[]:[entry]}};
  return buildOrderedMacroInputs({...scene,parts},opts);
}
test('canonical inference does not mutate the scene, pin identity or input tensors on reorder',()=>{
  const parts=[part('U1',6,['VCC','VCC','GND']),part('C1',12,['VCC','GND'])];
  const before=structuredClone(parts);
  const a=fixture({},parts), b=fixture({},parts.toReversed().map(p=>({...p,pins:p.pins.toReversed()})));
  expect(parts).toEqual(before);
  expect(a.meta.refs).toEqual(b.meta.refs);
  expect(a.tensors).toEqual(b.tensors);
  expect(a.meta.decoupSprings).toEqual(b.meta.decoupSprings);
});
test('the CPU workaround only pads a fully masked empty schematic on the known Gemm failure',()=>{
  const msg="Name:'/model/cross_prop/l2_edge/Gemm' Status Message: GEMM: Dimension mismatch, W: {64,9} K: 10 N:64";
  const inputs=fixture().tensors;
  const before=structuredClone(inputs);
  const retry=maskedMacroRetry(inputs,msg);
  expect(inputs).toEqual(before);
  expect(retry.find(t=>t.name==='sch_edge_index').shape).toEqual([2,1]);
  expect(retry.find(t=>t.name==='sch_edge_attr').data).toEqual(new Float32Array(6));
  expect(maskedMacroRetry(retry,msg)).toBeUndefined();
  expect(maskedMacroRetry(inputs,'missing runtime')).toBeUndefined();
  for (const name of ['sch_valid','has_sch']) {
    const live=structuredClone(inputs);
    live.find(t=>t.name===name).data[0]=1;
    expect(maskedMacroRetry(live,msg)).toBeUndefined();
  }
});
test('one verified target, explicit pin restrictions and no fallback on a disputed rail',()=>{
  const a=fixture({target_pin:'2'}).meta;
  expect(a.decoupSprings).toHaveLength(1);
  const s=a.decoupSprings[0];
  expect(a.refs[s.icIdx]).toBe('U1');
  expect(s.icPadsLocal).toHaveLength(1);
  for (const claim of [{target_pin:'3'},{net:'5V'},{verified:false},{dnp:true},{role:'other'},{return_net:'AGND'},null])
    expect(fixture(claim).meta.decoupSprings).toHaveLength(0);
  const parts=[part('U1',6,['VCC','GND']),part('C1',12,['VCC','GND'])];
  expect(fixture(null,parts).meta.decoupSprings).toHaveLength(1);
  expect(fixture({target_ic:'U9'},parts).meta.decoupSprings).toHaveLength(0);
});
function layout(x,cost) {
  const placedBlocks=scene.parts.map((p,i)=>({blockId:'B'+i,partsWorld:[
    {ref:p.ref,id:p.id,xMm:i?x:6,yMm:10,layer:1,rotationDeg:0}],localTracksWorld:[],localViasWorld:[]}));
  return {ok:true,metrics:{interBlockCollisions:0,boardViolations:0,totalWirelengthMm:cost,crossingCount:0},
    placedBlocks,patch:{moveParts:[{ref:'U2',xMm:x,yMm:10,rotationDeg:0,layer:1}]}};
}
test('projected cut includes power, return and sensitive nets without assigning RF to signal trial',()=>{
  const nets=['BUS','VCC','GND','RF1_SIG'];
  const input={scene:{...scene,parts:[part('U1',6,nets),part('U2',24,nets)]},placed:layout(24,0).placedBlocks,
    nets:[],power:['VCC','GND'],brief:{modules:[],nets:[{name:'RF1_SIG',signal_class:'misc'}]}};
  const cut=channelEstimate(input,[1]);
  expect(cut.signal_nets).toBe(1);
  expect(cut.worst).toMatchObject({ground:1,power:1,sensitive:1});
  expect(cut.worst.need_mm).toBeGreaterThan(channelEstimate(input,[1,2]).worst.need_mm);
});
test('geometry wins for better global evidence, ties or an invalid model patch',async()=>{
  const a={style:'macro_prior',hard_errors:0,dropped:0,cost:10,board_open:8};
  const b={...a,style:'compact_flow',cost:60,board_open:6};
  expect(rankEvidence(a,b).winner.style).toBe('compact_flow');
  expect(rankEvidence({...a,board_open:5},b).winner.style).toBe('macro_prior');
  expect(rankEvidence({...b,style:'macro_prior'},b).winner.style).toBe('compact_flow');
  const verdict=await comparePacks(scene,{},layout(.2,1),layout(25,90));
  expect(verdict.style).toBe('compact_flow');
  expect(verdict.decision.candidates[0].rejection).toBeTruthy();
});
const trial=(x,connected)=>({
  report:{verified:connected?[{net:'BUS',pins:['U1.1','U2.1']}]:[],retained_connections:connected?1:0,
    status:connected?'verified':'blocked',attempts:[{elapsed_ms:15}],unverified:[],added_vias:0,added_segments:connected?1:0},
  extras:{addTracks:connected?[{net:'BUS',widthMm:.15,layer:1,pointsMm:[[6,10],[x,10]]}]:[],addVias:[]},accepted:[]});
test('split one budget, recheck endpoints, hand off the selected copper only and record both costs',async()=>{
  const received=[],budgets=[];
  const ctx={probe:{input:{nets:['BUS'],budget_ms:5001},accept:x=>received.push(x)}};
  const solve=async a=>{
    budgets.push(a.budget_ms);
    return trial(a.scene.parts[1].xNm/1e6,a.placed[1].partsWorld[0].xMm===25);
  };
  const result=await comparePacks(scene,{},layout(23,5),layout(25,80),ctx,solve);
  expect(budgets).toEqual([2500,2500]);
  expect(received).toHaveLength(1);
  expect(received[0].report.retained_connections).toBe(1);
  expect(result.style).toBe('compact_flow');
  expect(result.decision.eligible).toBe(true);
  const macro={used:true,selected:false,styleChosen:result.style,decision:result.decision};
  const c=createControl('state',controlConfig({},{nets:['BUS']},{},[],['B0','B1']));
  const receipt=controlReceipt(decide(c,nextTrial(c),{macro,cause:'test',eligible:false,unverified:[],nets:[],blockers:[]}));
  expect(receipt.budget.measured_solver_ms).toBe(30);
  expect(receipt.macro).toMatchObject({proposed:1,selected:0,kept:0,paired:1});
  const compact=buildOffloadedJsonSummary('eda_pcb_block_pack',{macro_prior:macro},{path:'test.yaml'});
  expect(compact.macro_prior.decision.mode).toBe('paired_joint');
});
test('a fabricated connection, zero progress and two invalid layouts never produce approved copper',async()=>{
  const ctx={probe:{input:{nets:['BUS'],budget_ms:4000},accept:()=>{throw Error('unexpected approval')}}};
  const result=await comparePacks(scene,{},layout(23,5),layout(25,80),ctx,async a=>trial(10,a.scene.parts[1].xNm===23e6));
  expect(result.decision).toMatchObject({eligible:false,reason:'no_eligible_candidate'});
  expect(result.decision.candidates.every(x=>x.hard_errors>0)).toBe(true);
  const invalid=await comparePacks(scene,{},layout(.2,5),layout(42,80),ctx,async()=>{throw Error('unexpected probe')});
  expect(invalid.decision.eligible).toBe(false);
});
test('a rejected board edge changes placement on the next funded trial without overriding explicit settings',()=>{
  const step=opts=>{
    const c=createControl('edge',controlConfig({max_trials:2},{nets:['BUS']},opts,[],['A','B']));
    const rejected={eligible:false,cause:'geometry',nets:[],blockers:[],unverified:[],
      macro:{decision:{candidates:[{boundary:true}]}}};
    return nextTrial(decide(c,nextTrial(c),rejected));
  };
  expect(step({})).toMatchObject({kind:'inset_blocks',options:{edgeClearanceMm:2}});
  expect(step({edgeClearanceMm:1}).options.edgeClearanceMm).toBe(1);
  expect(step({legalizeOnly:true}).kind).not.toBe('inset_blocks');
});
test('a small ceiling or identical placements cannot cause an extra solve',async()=>{
  for (const [x,budget_ms,mode] of [[25,1999,'single_budget'],[23,5000,'identical']]) {
    const ctx={probe:{input:{nets:['BUS'],budget_ms},accept:()=>{throw Error('unexpected approval')}}};
    const result=await comparePacks(scene,{},layout(23,5),layout(x,80),ctx,async()=>{throw Error('unexpected probe')});
    expect(result.decision.mode).toBe(mode);
  }
});
