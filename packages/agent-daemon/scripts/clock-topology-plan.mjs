// Offline research. This module only consumes schematic pages and role metadata.
// No board scene, pin coordinates, placement outputs or prior route outcomes.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { sensitiveNet } from '../dist/pcb/block-first/channelDemand.js';
import { isPowerRailNet } from '../dist/pcb/macroWorkOrder.js';
import { isGndNetName } from '../dist/pcb/localStageService.js';

const ref = pin => pin.slice(0, pin.lastIndexOf('.'));
const unique = xs => [...new Set(xs)].sort();
const pair = (a,b) => JSON.stringify([a,b].sort());
const increment = (map,k,x=1) => map.set(k,(map.get(k)??0)+x);

export function schematicInput(root) {
  const dir = path.join(root, '.eda-agent');
  const read = f => parse(fs.readFileSync(path.join(dir,f), 'utf8'));
  const brief = read('pcb-brief.yaml');
  const pages = fs.readdirSync(path.join(dir,'modules')).sort().map(id => {
    const page = read(path.join('modules',id,'circuit.yaml'));
    return { id, nets:page.nets, power:page.ports.filter(p=>p.dir==='power').map(p=>p.name),
      parts:page.components.map(({ref,part,pkg})=>({ref,part,pkg})) };
  });
  return {pages, classes:Object.fromEntries(brief.nets.map(n=>[n.name,n.signal_class])),
    power:brief.modules.flatMap(m=>m.power_domains) };
}

export function classify({pages,classes={},power=[]}) {
  const rails = new Set([...power,...pages.flatMap(p=>p.power??[])]);
  const parts = new Map(), terminals = new Map(), pinNet = new Map();
  for (const page of pages) {
    for (const p of page.parts) {
      assert(p.ref && !parts.has(p.ref),'Missing or duplicate component '+p.ref);
      parts.set(p.ref,{owner:page.id,type:p.part && p.pkg ? JSON.stringify([p.part,p.pkg]) : null});
    }
    for (const [n,pins] of Object.entries(page.nets)) for (const pin of pins) {
      assert(pin.includes('.') && (!pinNet.has(pin)||pinNet.get(pin)===n),'Conflicting terminal '+pin);
      pinNet.set(pin,n);
      if (!terminals.has(n)) terminals.set(n,new Set());
      terminals.get(n).add(pin);
    }
  }
  const edges = [...terminals.keys()].sort().map(net=>{
    const pins = [...terminals.get(net)].sort(), refs = unique(pins.map(ref));
    for (const r of refs) assert(parts.has(r),'Unassigned '+r);
    const blocks = unique(refs.map(r=>parts.get(r).owner));
    const groups = blocks.map(id=>({id,pins:pins.filter(p=>parts.get(ref(p)).owner===id)}));
    const cls = classes[net];
    const special = pins.length<2?'singleton':isGndNetName(net)||cls==='power_gnd'?'return':
      rails.has(net)||cls==='power_rail'||isPowerRailNet(net)?'power':
      sensitiveNet(net,cls)?'sensitive':null;
    return {net,pins,refs,groups,special};
  });
  // Parallel links build affinity. A fanout contributes a total weight of one
  // per participating part, not one full vote for every possible pair.
  const links=new Map(), degree=new Map(), patterns=new Map();
  const motifs=new Map(), bundle=new Map();
  // A repeated unit can share an array with its neighbour. Its pin role
  // repeats even if the matching resistor-array pad number changes.
  function ends(e) {
    if(!pattern(e)) return [];
    return e.pins.map((p,i)=>{
      const a=ref(p), b=ref(e.pins[1-i]), type=parts.get(b).type;
      return {a,b,slot:JSON.stringify([parts.get(a).type,p.split('.').at(-1),type]),
        family:JSON.stringify([a,type])};
    });
  }
  function pattern(e) {
    if(e.pins.length!==2 || e.refs.length!==2 || e.refs.some(r=>!parts.get(r).type)) return null;
    return pair(...e.pins.map(p=>[parts.get(ref(p)).type,p.slice(p.lastIndexOf('.')+1)]));
  }
  for (const e of edges) {
    if(e.special) continue;
    for (const a of e.refs) {
      increment(degree,a);
      for (const b of e.refs) if(a<b) increment(links,pair(a,b),1/(e.refs.length-1));
    }
    const k=pattern(e);
    if(k && e.groups.length===1) {
      if(!patterns.has(k)) patterns.set(k,new Set());
      patterns.get(k).add(pair(...e.refs));
      for(const {a,b,slot,family} of ends(e)){
        if(!motifs.has(slot)) motifs.set(slot,[new Set(),new Set()]);
        const [src,dst]=motifs.get(slot);
        src.add(a);dst.add(b);increment(bundle,family);
      }
    }
  }
  return edges.map(e=>{
    const {net,pins,refs,groups,special}=e;
    const facts={net,groups};
    if(special) return {...facts,stage:'review',reason:special};
    if(groups.length>1) return {...facts,stage:'joint',reason:pins.length>groups.length?'branch':'bridge'};
    if(refs.length===1) return {...facts,stage:'early',reason:'same_part'};
    if(pins.length>2) return {...facts,stage:'flex',reason:'fanout'};
    const support=links.get(pair(...refs))??0;
    const share=support/Math.min(...refs.map(r=>degree.get(r)));
    const repeats=patterns.get(pattern(e))?.size??0;
    const stats={support:+support.toFixed(3),share:+share.toFixed(3),repeats};
    // These are hypotheses to test, never permission to freeze unverified copper.
    const repeatedFamily=ends(e).some(({slot,family})=>
      motifs.get(slot).every(s=>s.size>=3) && bundle.get(family)>=3);
    const reason=repeats>=3?'repeated_pin_pair':repeatedFamily?'repeated_family':
      support>=2 && share>=.4?'concentrated_pair':
      refs.some(r=>degree.get(r)===1)?'single_signal_leaf':null;
    return {...facts,...stats,stage:reason?'early':'flex',reason:reason??'distributed_pair'};
  });
}

if (process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  assert(process.argv[2],'Expected snapshot directory');
  console.log(JSON.stringify(classify(schematicInput(path.resolve(process.argv[2]))),null,2));
}
