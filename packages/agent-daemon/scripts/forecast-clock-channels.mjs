// Netlist-only experiment. Reads no placed blocks, scene, sessions or copper.
// The physical side assignment is provisional and never rewrites the schematic.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { parse } from 'yaml';
import { topology, interfaces, crossingNets, relocate, requiredSpan, slots, allocate } from './pcb-channel-capacity.mjs';

const { values } = parseArgs({options:{ project:{type:'string'} }});
if (!values.project) throw new Error('Provide --project <clock workspace>');
const root = path.join(values.project,'.eda-agent');
const read = file=>parse(fs.readFileSync(path.join(root,file),'utf8'));
const brief=read('pcb-brief.yaml');
const constraints=read('pcb-constraints.yaml');
const blocks=brief.modules.map(({id,refs})=>({id,refs}));
const circuits=blocks.map(({id})=>{
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error('Bad module ID');
  return read(path.join('modules',id,'circuit.yaml'));
});
const power = new Set(circuits.flatMap(c=>c.ports.filter(p=>p.dir==='power').map(p=>p.name)));
const model = topology(blocks,circuits.map(c=>c.nets));
const rules = { width:.15,clearance:.15,edge:.15,grid:.127,utilization:.75 };
const spans = n => Object.fromEntries([1,2,3].map(l=>[l,requiredSpan(n,l,rules)]));
const full = [...model.terminals.keys()].filter(n=>n.startsWith('DEC1_'));
// Frozen coverage from the previous, separate replay study. This filter is
// never used to rank placements or determine the complete interface width.
const gaps = new Set(['B12','B13','FE','FSTART','RE','TICK'].map(n=>'DEC1_'+n));
const replay = full.filter(n=>!gaps.has(n));
const from='T3-decoder',to='T3b-decoder2';
const origin=brief.modules.find(m=>m.id===from);
const fixed = new Set([...origin.anchor_refs,...constraints.locked_refs]);
const groups=origin.refs.filter(r=>/^U\d+$/.test(r)).map(ref=>[ref,
  ...brief.decoupling_and_peripherals.filter(p=>p.verified && p.target_ic===ref && p.role==='decoupling').map(p=>p.ref),
]).filter(group=>group.every(r=>!fixed.has(r) && model.owner.get(r)===from));
const groupsWithCaps=groups.filter(group=>group.length>1);
function analyze(refs) {
  const variant=relocate(model,refs,to);
  const nets=crossingNets(variant,[from],full);
  const sample=crossingNets(variant,[from],replay);
  return { refs,nets,signals:nets.length,sample,sampleCount:sample.length,spanMm:spans(nets.length) };
}
const ranking=[];
for (let i=0; i<groupsWithCaps.length; i++) {
  ranking.push(analyze(groupsWithCaps[i]));
  for (const b of groupsWithCaps.slice(i+1)) ranking.push(analyze([...groupsWithCaps[i],...b]));
}
ranking.sort((a,b)=>a.signals-b.signals || a.refs.length-b.refs.length);
const candidates={original:analyze([]),best:ranking[0]};
for (const g of groupsWithCaps.filter(g=>candidates.best.refs.includes(g[0]))) candidates[g[0]]=analyze(g);
const allSignals=interfaces(model,power);
const largeCut=analyze(groups.filter(g=>/^U1[0-8]$/.test(g[0])).flat());
// A trial ladder, not a claim that all three signal layers are equally easy
// to access. Use each physical opening once; no plane capacity is borrowed.
const gateIds=['L1','L2','L16'];
const ladder = [3,6,12,18].map(span=>{
  const counts=slots(span,rules);
  const gates=gateIds.map(id=>({id,slots:counts.budget}));
  return {span,perLayer:counts,trialShortfalls:Object.fromEntries(Object.entries(candidates).map(([id,c])=>{
    const fit=allocate(c.sample.map(net=>({net,allowed:gateIds})),gates);
    return [id,fit.unmatched.length];
  }))};
});
// A coarse adjacency assumption only, with no absolute origin. Rotation is
// allowed later; both owners must transform their matching apertures.
function draft(candidate) {
  const display='T4-time-display';
  const tm=allSignals.find(e=>e.blocks.includes(to) && e.blocks.includes(display)).nets;
  const requests = [
    { id:'decoder', a:from,b:to,exit:'E',entry:'W',nets:candidate.nets },
    { id:'display', a:to,b:display,exit:'N',entry:'S',nets:tm },
  ];
  return {
    status:'needs_escape_probe',
    logicalOwner:from, physicalRegion:to, flexibleRefs:candidate.refs,
    assignedRefs:Object.fromEntries([from,to,display].map(id=>[id,blocks.find(b=>b.id===id).refs
      .filter(r=>!candidate.refs.includes(r)).concat(id===to ? candidate.refs : [])])),
    windows:requests.map(r=>({...r, count:r.nets.length, equalLayersMm:spans(r.nets.length),
      // Verification on both sides and at the common corner still required.
      interval:null, escaped:null, simultaneous:null})),
    excluded:'Power and return, RF1_SIG, PWR_FAIL, unrelated transit, via pockets and local fan-out not budgeted',
  };
}
const report={
  version:'clock-capacity-v1',parts:model.owner.size,netNames:model.terminals.size,rules,
  excludedFromSignalCount:interfaces(model).filter(e=>e.nets.some(n=>power.has(n))).map(e=>({
    blocks:e.blocks,nets:e.nets.filter(n=>power.has(n))})),
  signals:allSignals.map(e=>({...e,signalCount:e.nets.length,spanMm:spans(e.nets.length)})),
  groupSearch:ranking.map(({refs,signals})=>({refs,signals})),candidates,ladder,
  localBuildDrafts:[draft(candidates.original),draft(candidates.best)],
  exploratoryOnly:largeCut,
};
console.log(JSON.stringify(report,null,2));
