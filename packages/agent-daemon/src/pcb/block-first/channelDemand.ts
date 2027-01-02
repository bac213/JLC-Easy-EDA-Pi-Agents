import type {PcbBrief,PcbConstraints} from '@eda-pi/protocol';
import {classifyNetHeuristic} from '../briefStore.js';
import {isGndNetName,resolveNetRoutingRule} from '../localStageService.js';
import {isPowerRailNet} from '../macroWorkOrder.js';
import {requiredOpening} from './powerChannels.js';

// An explicit class takes precedence. Miscellaneous labels should not erase named RF/clock nets.
export function sensitiveNet(net:string, kind?:string) {
  const resolved=!kind || kind==='misc' ? classifyNetHeuristic(net).signal_class : kind;
  return ['rf','analog_sensitive','diff_pair','clock'].includes(resolved);
}

type Inputs={
  brief?:PcbBrief|null; constraints?:PcbConstraints|null;
  power?:string[]; protectedNets?:readonly string[];
};

// Shared by the placement-free module boundary and a projected face after packing.
// One lane per distinct net, with an extra clearance on both sides of sensitive nets.
// No inferred source pad, split power branches, or promise of continuous return copper.
export function channelDemand(input:Inputs,layerIds:readonly number[]) {
  const types=new Map(input.brief?.nets.map(n=>[n.name.trim().toUpperCase(),n.signal_class]));
  const power=new Set([...(input.power??[]),...(input.brief?.modules.flatMap(m=>m.power_domains)??[])].map(n=>n.trim().toUpperCase()));
  const protectedNets=new Set(input.protectedNets?.map(n=>n.trim().toUpperCase()));
  const layers=[...new Set(layerIds)].map(id=>({id,reserved_mm:0}));
  const kind=(n:string)=>{
    const k=n.trim().toUpperCase();
    if (isGndNetName(n)||types.get(k)==='power_gnd') return 'ground';
    if (power.has(k)||isPowerRailNet(n)||types.get(k)==='power_rail') return 'power';
    if (protectedNets.has(k)||sensitiveNet(n,types.get(k))) return 'sensitive';
    return 'signal';
  };
  function opening(names:string[]) {
    const counts={signal:0,power:0,ground:0,sensitive:0};
    const traces=[...new Set(names)].map(n=>{
      const type=kind(n);
      counts[type]++;
      return {type,...resolveNetRoutingRule(n,{constraints:input.constraints})};
    });
    // Use per-net clearance excess rather than letting one HV clearance inflate every normal trace.
    const baseClear = .15;
    const widths = traces.map(r => {
      const c = Math.max(baseClear, r.clearanceMm);
      const extraClear = Math.max(0, c - baseClear);
      return r.widthMm + extraClear * 2 + (r.type === 'sensitive' ? 2 * c : 0);
    });
    const need=requiredOpening(0,widths,{width_mm:.15,clearance_mm:baseClear,layers});
    return {...counts,need_mm:need.span_mm,layers:need.layers.map(l=>({layer:l.layer,span_mm:l.span_mm}))};
  }
  return {kind,opening};
}
