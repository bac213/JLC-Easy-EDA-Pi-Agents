import type { Body,Scene } from '../scene.js';
import { resolveDefaultRoutingLayers } from '../scene.js';
import { normalizeRefKey } from '../pcbPatch.js';

type Owner={blockId:string;refs:string[]};
export type CostSample={block:string;units:number;elapsed_ms:number;timeout:boolean};
type Load={contacts:number;dense:number;cross:number};
type Job={block:string;nets:string[];units:number};
export type SearchBudget={
  source:'explicit'|'estimated';limit_ms:number;estimated_ms:number;
  connections:number;crossings:number;dense_pads:number;layers:number;
  jobs:number;feedback_blocks:number;elapsed_ms:number;
};

const clamp=(n:number,min:number,max:number)=>Math.max(min,Math.min(max,n));
// Use local package density so unused board area (e.g. batteries) cannot
// hide dense control logic. The estimate never changes manufacturing rules.
function dense(p:Body) {
  const b=p.bounds;
  const area=(b.maxXNm-b.minXNm)*(b.maxYNm-b.minYNm)/1e12;
  return p.pins.length>=4 && area>0 && p.pins.length/area>.35;
}
export function previewBudgetMs(parts:Body[],connections:number,layers:number) {
  const crowded=parts.filter(dense).reduce((n,p)=>n+p.pins.length,0);
  return clamp(Math.ceil((4000+connections*160+crowded*12)*layerCost(layers)/500)*500,5000,30000);
}
const layerCost=(layers:number)=>layers<=1?1.35:layers===2?1.1:1;

export function searchPlan(scene:Scene,owners:Owner[],nets:string[],options:{
  layers?:number[];budget_ms?:number;first_nets?:Record<string,string[]>;
  feedback?:CostSample[];seams?:{blocks:[string,string];sites:{net:string}[]}[];
}={}) {
  const wanted=new Set(nets);
  const byRef=new Map(owners.flatMap(b=>b.refs.map(ref=>[normalizeRefKey(ref),b.blockId] as const)));
  const loads=new Map(owners.map(b=>[b.blockId,new Map<string,Load>()]));
  const members=new Map<string,Set<string>>();
  let pads=0,dense_pads=0,crossings=0;
  for (const p of scene.parts) {
    const block=byRef.get(normalizeRefKey(p.ref));
    if (!block) continue;
    const local=loads.get(block)!;
    const crowded=dense(p);
    for (const k of p.pins) {
      const n=k.net?.trim();
      if (!wanted.has(n)) continue;
      const row=local.get(n)??{contacts:0,dense:0,cross:0};
      row.contacts++;
      pads++;
      if (crowded) { row.dense++;dense_pads++; }
      local.set(n,row);
      if (!members.has(n)) members.set(n,new Set());
      members.get(n)!.add(block);
    }
  }
  for (const [net,blocks] of members) {
    crossings+=blocks.size-1;
    // Before packing, estimate one aperture per participating owner.
    if (!options.seams && blocks.size>1) for (const b of blocks) loads.get(b)!.get(net)!.cross++;
  }
  for (const seam of options.seams??[]) for (const {net} of seam.sites) for (const b of seam.blocks) {
    const row=loads.get(b)?.get(net);
    if (row) row.cross++;
  }
  const layers=options.layers?.length??resolveDefaultRoutingLayers(scene).length;
  const connections=pads-members.size;
  const estimated_ms=clamp(Math.ceil((4500+connections*160+crossings*400+dense_pads*12)*
    layerCost(layers)/1000)*1000,6000,90000);
  const jobs:Job[]=[];
  // A timed-out block gets more of the NEXT trial, never more total time.
  // Bound the effect of a slow sample and ignore missing/invalid samples.
  const multipliers=new Map<string,number>();
  for (const s of options.feedback??[]) {
    if (!(s.units>0 && Number.isFinite(s.elapsed_ms) && s.elapsed_ms>=0)) continue;
    const ratio=clamp(s.elapsed_ms/s.units/160,.65,1.5);
    multipliers.set(s.block,s.timeout?1.35:1+(ratio-1)*.5);
  }
  for (const [block,local] of loads) {
    const first=new Set(options.first_nets?.[block]);
    const names=[...local.keys()].sort();
    for (const group of [names.filter(n=>first.has(n)),names.filter(n=>!first.has(n))]) {
      if (!group.length) continue;
      const weight=group.reduce((sum,n)=>{
        const row=local.get(n)!;
        return sum+Math.max(1,row.contacts+row.cross-1)+row.cross*1.5+row.dense*.15;
      },0);
      jobs.push({block,nets:group,units:Math.ceil((weight+4)*(multipliers.get(block)??1))});
    }
  }
  const budget:SearchBudget={source:options.budget_ms===undefined?'estimated':'explicit',
    limit_ms:options.budget_ms??estimated_ms,estimated_ms,connections,crossings,dense_pads,layers,
    jobs:jobs.length,feedback_blocks:multipliers.size,elapsed_ms:0};
  return {jobs,budget};
}

// Reserve a share even for small blocks. Each slice is recomputed at dispatch
// so fast stages give their unused time back to all remaining stages.
export function shareMs(remaining:number,weights:number[]) {
  if (remaining<=0||!weights.length) return 0;
  const floor=Math.min(750,Math.floor(remaining/weights.length));
  return Math.floor(floor+(remaining-floor*weights.length)*weights[0]/weights.reduce((s,x)=>s+x,0));
}
