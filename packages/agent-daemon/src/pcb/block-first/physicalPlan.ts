// Placement-free physical planning. No board coordinates, traces or poses enter the ranking.
import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import type { PcbBrief, PcbConstraints } from '@eda-pi/protocol';
import { readPcbBrief, readPcbConstraintsStrict } from '../briefStore.js';
import { isGroundNet, isPowerRailNet, type BoundaryPortSpec, type ModuleSubUnitSpec } from '../macroWorkOrder.js';
import { normalizeRefKey as refKey } from '../pcbPatch.js';
import type { Scene } from '../scene.js';
import { digest } from './routingMetrics.js';
import { assertValidBlockId } from './recipes.js';
import { channelDemand, sensitiveNet } from './channelDemand.js';

export type Assignment = { id: string; refs: string[] };
export type PhysicalOrder = Assignment & {
  boundaryPorts: Omit<BoundaryPortSpec,'edge'>[];
  subUnits: ModuleSubUnitSpec[];
  opening?:ReturnType<ReturnType<typeof channelDemand>['opening']>;
};
type Nets = Record<string, string[]>;
type Part = {ref: string; fixed?: boolean; addIntoBom?: boolean; pins: {net: string; number: string}[]};
type PlanInput = {
  brief: PcbBrief; constraints: PcbConstraints | null; assignments?: Assignment[];
  circuits: Nets[]; power?: string[]; locked?: string[]; parts?: Part[]; layers?:number[];
  protectedNets?: readonly string[];
};

const canonical = (values: string[]) => [...new Set(values.map(refKey))].sort();
const key = (pin: string) => pin.slice(0, pin.lastIndexOf('.'));
const same = (a: string[], b: string[]) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

export function ownership(groups: Assignment[]) {
  const owner = new Map<string,string>();
  const ids = new Set<string>();
  for (const {id,refs} of groups) {
    if (assertValidBlockId(id) !== id || ids.has(refKey(id)) || !refs.length) throw new Error('空块或重复块 ' + id);
    ids.add(refKey(id));
    for (const raw of refs) {
      const ref = refKey(raw);
      if (!ref || owner.has(ref)) throw new Error('位号缺失或重复归属 ' + ref);
      owner.set(ref,id);
    }
  }
  return owner;
}

// Preserve a complete existing split such as power -> USB + batteries.
// Ignore partial caches as a source of ownership. They are never authoritative.
export function initialAssignments(brief: PcbBrief, existing: Assignment[]) {
  return brief.modules.flatMap(m => {
    if (m.refs.length!==canonical(m.refs).length || m.dnp_refs.length!==canonical(m.dnp_refs).length) {
      throw new Error('模块内位号重复 ' + m.id);
    }
    const refs = canonical([...m.refs, ...m.dnp_refs]);
    if (!refs.length) return [];
    const split = existing.filter(b => b.refs.length && b.refs.every(r => refs.includes(refKey(r))));
    return split.length && same(refs, split.flatMap(b => b.refs.map(refKey)))
      ? split.map(b => ({id:b.id,refs:b.refs.map(refKey).sort()})) : [{id:m.id,refs}];
  });
}

function normalizeCircuits(circuits: Nets[], owner: Map<string,string>) {
  const nets = new Map<string,Set<string>>();
  const names = new Map<string,string>();
  for (const circuit of circuits) for (const [raw,pins] of Object.entries(circuit)) {
    const net = raw.trim();
    if (!net || !Array.isArray(pins)) throw new Error('无效网表 ' + raw);
    const group = nets.get(net) ?? new Set<string>();
    for (const pin of pins) {
      const ref = refKey(key(pin));
      if (!owner.has(ref) || pin.lastIndexOf('.') < 1 || pin.endsWith('.')) throw new Error('端点未归属 ' + pin);
      const name = ref + pin.slice(pin.lastIndexOf('.'));
      if (names.has(name) && names.get(name) !== net) throw new Error('端点网名冲突 ' + name);
      names.set(name,net);
      group.add(name);
    }
    nets.set(net, group);
  }
  return [...nets].map(([net,group])=>({net,pins:[...group].sort()})).sort((a,b)=>a.net.localeCompare(b.net));
}

function liveNets(parts: Part[], allowedRefs?: Set<string>) {
  const nets: Nets = Object.create(null);
  for (const p of parts) {
    const rk = refKey(p.ref);
    if (allowedRefs && !allowedRefs.has(rk)) continue;
    for (const pin of p.pins) {
      const net = pin.net?.trim();
      const num = pin.number?.trim();
      if (net && num) {
        (nets[net] ??= []).push(rk + '.' + num);
      }
    }
  }
  return nets;
}

// Evidence for the reviewer, never an implicit schematic edit or a waiver.
// A subset, a split rail, a reused name or duplicate pads are not aliases.
export function compareTerminalNames(entries:{net:string;pins:string[]}[],live:Nets) {
  const sources=new Map(entries.map(e=>[e.net,e.pins]));
  const byPins=new Map<string,string[]>();
  const signature=(pins:string[])=>JSON.stringify([...pins].sort());
  const padUse=new Map<string,number>();
  for (const [net,pins] of Object.entries(live)) {
    for (const p of pins) padUse.set(p,(padUse.get(p)??0)+1);
    const sig=signature(pins);
    byPins.set(sig,[...byPins.get(sig)??[],net]);
  }
  const aliases:{schematic:string;pcb:string;terminals:number}[]=[];
  const unmatched:string[]=[];
  const accounted=new Set<string>();
  for (const {net,pins} of entries) {
    const candidates=byPins.get(signature(pins))??[];
    const board=candidates[0];
    if (candidates.length!==1 || !pins.length || pins.some(p=>padUse.get(p)!==1) ||
        accounted.has(board) || (board!==net && (sources.has(board)||Object.hasOwn(live,net)))) {
      unmatched.push(net);
      continue;
    }
    accounted.add(board);
    if (net!==board) aliases.push({schematic:net,pcb:board,terminals:pins.length});
  }
  return {aliases,unmatched,unaccounted_pcb:Object.keys(live).filter(n=>!accounted.has(n)).sort()};
}

export function planPhysical(input: PlanInput) {
  const {brief,constraints,parts} = input;
  const logical = initialAssignments(brief,[]);
  const original = ownership(logical);
  const base = (input.assignments ?? logical).map(b=>({id:b.id, refs:b.refs.map(refKey).sort()}));
  const owner = ownership(base);
  if (!same([...original.keys()],[...owner.keys()])) throw new Error('物理分组与交接位号不一致');
  const entries = normalizeCircuits(input.circuits,owner);
  if (!entries.length) throw new Error('缺少可核验网表，无法规划');
  const live = parts && liveNets(parts);
  const mismatches = live ? entries.filter(e=>!same(e.pins,[...new Set(live[e.net] ?? [])])).map(e=>e.net) : [];
  if (live) {
    const known = new Set(entries.map(e=>e.net));
    for (const n of Object.keys(live)) if (!known.has(n)) mismatches.push(n);
  }
  const missing = parts ? [...owner.keys()].filter(r=>!parts.some(p=>refKey(p.ref)===r)) : [];
  const extra = parts ? parts.filter(p=>!owner.has(refKey(p.ref)) && (p.addIntoBom!==false || p.pins.length)).map(p=>p.ref) : [];
  if (parts && canonical(parts.map(p=>p.ref)).length !== parts.length) throw new Error('实板位号重复');
  const power = new Set([...(input.power ?? []),...brief.modules.flatMap(m=>m.power_domains),
    ...brief.nets.filter(n=>n.signal_class==='power_rail').map(n=>n.name)]);
  const ground = new Set(brief.nets.filter(n=>n.signal_class==='power_gnd').map(n=>n.name));
  const meta = new Map(brief.nets.map(n=>[n.name,n.signal_class]));
  const nets = entries.filter(e=>!ground.has(e.net) && !isGroundNet(e.net)).map(e=>({
    ...e,rail:power.has(e.net) || isPowerRailNet(e.net),refs:e.pins.map(key),
  }));
  const protectedUpper = new Set((input.protectedNets ?? []).map(n => n.toUpperCase()));
  const frozen = new Set(canonical([
    ...(input.locked ?? []), ...(constraints?.locked_refs ?? []).map(p=>p.ref), ...brief.dnp_refs,
    ...brief.modules.flatMap(m=>[...m.anchor_refs,...m.dnp_refs]),
    ...(constraints?.protected_exits ?? []).map(p=>p.ref),
    ...(parts ?? []).filter(p=>p.fixed || p.addIntoBom===false).map(p=>p.ref),
    ...nets.filter(e=>
      ['rf','analog_sensitive','clock','diff_pair'].includes(meta.get(e.net) ?? '') ||
      sensitiveNet(e.net, meta.get(e.net)) ||
      protectedUpper.has(e.net.toUpperCase())
    ).flatMap(e=>e.refs),
  ]));
  // A brief's verified flag can predate a netlist edit. A fully populated
  // capacitor with neither pad on the claimed rail cannot justify moving an
  // IC. Do not infer a supply pin from the first tied-high logic input.
  const terminalNets=new Map<string,string[]>();
  const byPin=new Map<string,string>();
  for (const e of entries) for (const pin of e.pins) {
    byPin.set(pin,e.net);
    const ref=key(pin);
    terminalNets.set(ref,[...terminalNets.get(ref)??[],e.net]);
  }
  const decoupling_conflicts:{ref:string;ic:string;expected:string;actual:string[];reason:string}[]=[];
  const links = brief.decoupling_and_peripherals.filter(p=>{
    if (!p.verified||p.role!=='decoupling'||!p.net) return true;
    const ref=refKey(p.ref),ic=refKey(p.target_ic),actual=terminalNets.get(ref)??[];
    const target=p.target_pin?byPin.get(ic+'.'+p.target_pin):undefined;
    const reason=actual.length>=2&&!actual.includes(p.net)?'capacitor_not_on_rail':
      target && target!==p.net?'target_pin_on_other_net':undefined;
    if (!reason) return true;
    decoupling_conflicts.push({ref,ic,expected:p.net,actual:reason==='target_pin_on_other_net'?[target!]:actual,reason});
    frozen.add(ref);
    frozen.add(ic);
    return false;
  });
  for (const p of links) if (!p.verified) { frozen.add(refKey(p.target_ic)); frozen.add(refKey(p.ref)); }
  const pairs = [...links.filter(p=>p.verified && (p.role==='decoupling' || p.priority_near)),
    ...(constraints?.priority_targets ?? [])];
  const rigid = new Map<string,string[]>();
  for (const p of links.filter(p=>p.verified && p.role==='decoupling')) {
    const ic = refKey(p.target_ic);
    if (rigid.has(ic)) continue;
    const refs = new Set([ic]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const link of pairs) {
        const a=refKey(link.target_ic), b=refKey(link.ref);
        if (refs.has(a) !== refs.has(b)) { refs.add(a); refs.add(b); changed=true; }
      }
    }
    if ([...refs].some(r=>!owner.has(r) || frozen.has(r) || owner.get(r)!==owner.get(ic))) continue;
    if (![...refs].some(ref=>rigid.has(ref))) rigid.set(ic,[ic,...[...refs].filter(r=>r!==ic).sort()]);
  }
  function budget(map: Map<string,string>) {
    const local = new Map(base.map(b=>[b.id,0]));
    let remote=0,signal=0;
    for (const n of nets) {
      const seen = new Set<string>();
      for (const ref of n.refs) {
        const id=map.get(ref)!;
        if (seen.has(id)) local.set(id,local.get(id)!+1);
        seen.add(id);
      }
      const count = Math.max(0,seen.size-1);
      remote+=count;
      if (!n.rail) signal+=count;
    }
    return {local:Object.fromEntries(local), remote,signal,total:remote+[...local.values()].reduce((a,b)=>a+b,0)};
  }
  function edges(map: Map<string,string>) {
    return nets.filter(n=>!n.rail).map(n=>({
      net:n.net,pins:n.pins,blocks:[...new Set(n.refs.map(r=>map.get(r)!))].sort(),
    })).filter(e=>e.blocks.length>1);
  }
  const interfaces = edges(owner);
  const before = budget(owner);
  const modules = new Map(brief.modules.map(m=>[m.id,m]));
  const domain = (id: string) => {
    const refs = base.find(b=>b.id===id)!.refs;
    const sources = [...new Set(refs.map(r=>original.get(r)!))].map(k=>modules.get(k)!);
    const keys = new Set(sources.map(m=>JSON.stringify([...m.power_domains].sort())));
    return keys.size===1 && !sources.some(m=>m.archetype==='power_loop' ||
      /\bRF\b|射频|天线|模拟隔离/i.test([m.id,m.role,m.isolation_note].join(' '))) ? [...keys][0] : undefined;
  };
  const plan_id = digest([base,entries,brief,constraints,[...power].sort(),[...frozen].sort(),missing,extra,mismatches]);
  type Candidate = { id:string; from:string; to:string; transfer:string[]; signals_before:number;
    signals_after:number; after:ReturnType<typeof budget>; impacted:string[] };
  const candidates: Candidate[] = [];
  const tried = new Set<string>();
  for (const {id:from,refs} of base) {
    const source = domain(from);
    if (!source) continue;
    const adjacent = new Set(interfaces.filter(e=>e.blocks.includes(from)).flatMap(e=>e.blocks));
    const groups=[...rigid.values()].filter(g=>owner.get(g[0])===from);
    for (const to of adjacent) {
      if (to===from || domain(to)!==source) continue;
      const incident = interfaces.filter(e=>e.blocks.includes(from) && e.blocks.includes(to));
      const contacts = new Set(incident.flatMap(e=>e.pins.map(key)));
      // Bound the pair search to the groups with most cross-boundary pads.
      const movable = groups.filter(g=>g.some(r=>contacts.has(r)))
        .sort((a,b)=>b.filter(r=>contacts.has(r)).length-a.filter(r=>contacts.has(r)).length || a[0].localeCompare(b[0]))
        .slice(0,24);
      function tryTransfer(transfer: string[]) {
        if (new Set(transfer).size!==transfer.length || transfer.length>=refs.length) return;
        const id=digest([plan_id,from,to,[...transfer].sort()]);
        if (tried.has(id)) return;
        tried.add(id);
        const next=new Map(owner);
        for (const ref of transfer) next.set(ref,to);
        const after=budget(next);
        if (after.remote>before.remote || after.signal>=before.signal) return;
        const affected=edges(next).filter(e=>e.blocks.includes(from) || e.blocks.includes(to));
        const signals_after=affected.filter(e=>e.blocks.includes(from) && e.blocks.includes(to)).length;
        if (signals_after>=incident.length) return;
        candidates.push({id,from,to,transfer,signals_before:incident.length,signals_after,after,
          impacted:[...new Set(affected.flatMap(e=>e.blocks).concat(from,to))].sort()});
      }
      movable.forEach((g,i)=>{
        tryTransfer(g);
        for (const other of movable.slice(i+1)) tryTransfer([...g,...other]);
      });
    }
  }
  candidates.sort((a,b)=>a.after.remote-b.after.remote || a.after.signal-b.after.signal ||
    Math.max(...Object.values(a.after.local))-Math.max(...Object.values(b.after.local)) ||
    a.transfer.length-b.transfer.length || a.id.localeCompare(b.id));
  const demand=input.layers?.length?channelDemand(input,input.layers):undefined;
  const describe = (candidate?: Candidate) => {
    const next = new Map(owner);
    if (candidate) for (const ref of candidate.transfer) next.set(ref,candidate.to);
    const assignments=base.map(({id})=>({id,refs:[...next].filter(([,b])=>b===id).map(([r])=>r).sort()}));
    const boundary = edges(next);
    const orders:PhysicalOrder[]=assignments.map(({id,refs})=>{
      const boundaryPorts: Omit<BoundaryPortSpec,'edge'>[] = boundary.filter(e=>e.blocks.includes(id))
        .map(e=>({net:e.net,direction:'bi',signalClass:meta.get(e.net) ?? 'misc'}));
      const subUnits: ModuleSubUnitSpec[] = [...rigid].filter(([ic])=>next.get(ic)===id).map(([ic,group])=>({
        unitId:ic,archetype:'ic_star',role:'ic_core',refs:group,anchorRefs:[ic],
      }));
      // Count both supply and return crossings, including those excluded
      // from the signal handoff list. Membership, not pin coordinates, defines the cut.
      const crossing=entries.filter(e=>{
        const members=new Set(e.pins.map(p=>next.get(key(p))));
        return members.size>1 && members.has(id);
      });
      return {id,refs,boundaryPorts,subUnits,
        ...(demand?{opening:demand.opening(crossing.map(e=>e.net))}:{})};
    });
    // A signal that became internal still needs a route. Keep the union
    // of both boundaries, including interfaces to unchanged neighbours.
    const changed=candidate ? [candidate.from,candidate.to] : [];
    const affected=[...interfaces,...boundary].filter(e=>e.blocks.some(id=>changed.includes(id)));
    const required=[...new Map(affected.map(({net,pins})=>[net,{net,pins}])).values()];
    return {assignments,boundary,orders,required};
  };
  return {plan_id, before,base,interfaces, candidates, tried:tried.size, describe,
    coverage:{missing,extra,mismatches,checked:!!parts,
      ...(decoupling_conflicts.length?{decoupling_conflicts}:{}),
      ...(live && mismatches.length?{terminal_review:compareTerminalNames(entries,live)}:{})},
    frozen:[...frozen].sort()};
}

export function physicalInputs(workspaceDir:string, assignments?:Assignment[], parts?:Part[], locked?:string[]):PlanInput {
  const brief=readPcbBrief(workspaceDir);
  if (!brief) throw new Error('物理分组需要有效的 pcb-brief.yaml');
  const constraints=readPcbConstraintsStrict(workspaceDir);
  const files=brief.modules.map(m=>path.join(workspaceDir,'.eda-agent','modules',assertValidBlockId(m.id),'circuit.yaml'));
  const power:string[]=[];
  let circuits:Nets[];
  if (files.length && files.every(file=>fs.existsSync(file))) {
    circuits=files.map(file=>{
      const circuit=parse(fs.readFileSync(file,'utf8'));
      if (!circuit?.nets || typeof circuit.nets!=='object' || Array.isArray(circuit.nets)) throw new Error('无效的电路网表');
      for (const port of circuit.ports ?? []) if (port.dir==='power') power.push(port.name);
      return circuit.nets;
    });
  } else {
    if (!parts?.length) throw new Error('缺少完整的模块网表和实板端点，无法计算物理分组');
    // Only synthesize fallback circuits for refs belonging to brief.modules so extra/unassigned
    // mechanical parts (e.g. grounded mounting holes, fiducials) populate coverage.extra cleanly
    // instead of crashing normalizeCircuits with 端点未归属.
    const allowedRefs = new Set(
      brief.modules.flatMap(m => [...m.refs, ...m.dnp_refs]).map(refKey),
    );
    circuits=[liveNets(parts, allowedRefs)];
  }
  return {brief,constraints,assignments,circuits,power,parts,locked};
}

export function physicalSource(workspaceDir:string,scene:Scene,locked:string[]) {
  const input=physicalInputs(workspaceDir,undefined,scene.parts,locked);
  const size=(b:Scene['parts'][number]['bounds'])=>[b.maxXNm-b.minXNm,b.maxYNm-b.minYNm].sort((a,b)=>a-b);
  // Absolute positions are intentionally excluded. Topology, footprint, stackup, lock,
  // DNP, power domain or rule changes invalidate the physical assignment.
  return digest([scene.target.project,scene.target.pcb,scene.copperLayers,input.brief,input.constraints,input.circuits,
    [...input.power ?? []].sort(),[...locked].sort(),scene.parts.map(p=>[p.ref,p.id,p.uniqueId,p.name,p.fixed,p.addIntoBom,
      size(p.bounds),
      p.pins.map(k=>[k.id,k.number,k.layer,k.net,size(k.bounds),k.holeWidthNm,k.holeHeightNm,k.metallized]).sort(),
      p.holes?.map(h=>[h.id,h.kind,h.net,size(h.bounds)]).sort()]).sort()]);
}

// A partially captured multi-drop net can still have two or more real pads.
// Require exact terminal equality wherever a full schematic is available.
export function jointNetlist(workspaceDir:string,scene:Scene) {
  const input=physicalInputs(workspaceDir,undefined,scene.parts);
  const entries=normalizeCircuits(input.circuits,ownership(initialAssignments(input.brief,[])));
  return {expected:new Map(entries.map(e=>[e.net,e.pins])),power:input.power,
    stamp:digest([entries,input.power])};
}
