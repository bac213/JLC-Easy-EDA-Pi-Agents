import type { PcbBrief, PcbConstraints } from '@eda-pi/protocol';
import { resolveEffectiveDesignRules } from '../designRules.js';
import { isPowerRailNet } from '../macroWorkOrder.js';
import { sensitiveNet } from './channelDemand.js';
import { isGndNetName, resolveNetRoutingRule } from '../localStageService.js';
import { normalizeRefKey as refKey } from '../pcbPatch.js';
import { boxInsideBoardPolygonNm } from '../boardGeometry.js';
import type { BlockLocalVia, PlacedModuleBlock } from '../moduleBlock.js';
import type { Body, Scene } from '../scene.js';
import type { PackConnection } from './packConnectivity.js';

const nm=(v:number)=>Math.round(v*1e6);
const mm=(v:number)=>nm(v)/1e6;
type Axis='x'|'y';
type Span={x:[number,number];y:[number,number]};
type Outline=Span & {bodies:Span[]};
export type Seam={blocks:[string,string]; axis:Axis; line_mm:number; center_mm:number; pitch_mm:number; sites:BlockLocalVia[]};
type Edge={pair:[string,string];axis:Axis;gap:number;line:number;lo:number;hi:number;cost:number};
export type PortInput={
  scene:Scene;
  placed:Pick<PlacedModuleBlock,'blockId'|'partsWorld'>[];
  nets:string[];
  constraints?:PcbConstraints|null;
  protectedNets?:readonly string[];
  expected?:Map<string,string[]>;
  power?:string[];
  brief?:PcbBrief|null;
  window?:number;
  // Follow the shared contour and skip obstructed columns in joint pack trials.
  contour?:boolean;
  // For deterministic replay of previously measured apertures only.
  aperture?:{line:number;center:number;pitch:number;order:string[]};
  via?:{holeMm:number;diameterMm:number};
};

function extent(parts:Body[]):Span {
  if (!parts.length) return {x:[0,0],y:[0,0]};
  return {x:[Math.min(...parts.map(p=>p.bounds.minXNm))/1e6,Math.max(...parts.map(p=>p.bounds.maxXNm))/1e6],
    y:[Math.min(...parts.map(p=>p.bounds.minYNm))/1e6,Math.max(...parts.map(p=>p.bounds.maxYNm))/1e6]};
}
function edge(ids:[string,string],spans:Map<string,Outline>,contour=false):Edge|undefined {
  const a=spans.get(ids[0])!, b=spans.get(ids[1])!;
  const rows:Edge[]=[];
  for (const axis of ['x','y'] as const) {
    const along=axis==='x'?'y':'x';
    const rev=a[axis][0]>b[axis][0] || (a[axis][0]===b[axis][0] && ids[0].localeCompare(ids[1])>0);
    const left=rev?b:a,right=rev?a:b;
    const lo=Math.max(a[along][0],b[along][0]);
    const hi=Math.min(a[along][1],b[along][1]);
    let end=left[axis][1],start=right[axis][0];
    // A protruding switch outside the shared projection does not close the
    // channel. Keep ordinary disjoint boxes (including diagonal pairs) intact.
    if (end>start) {
      if (!contour || hi<=lo) continue;
      const faces=(p:Span)=>p[along][1]>=lo && p[along][0]<=hi;
      end=Math.max(...left.bodies.filter(faces).map(p=>p[axis][1]));
      start=Math.min(...right.bodies.filter(faces).map(p=>p[axis][0]));
      if (end>start || !Number.isFinite(end+start)) continue;
    }
    const gap=start-end;
    const line=(end+start)/2;
    rows.push({pair:rev?[ids[1],ids[0]]:ids,axis,gap,line,lo,hi,cost:gap+Math.max(0,lo-hi)});
  }
  // When both axes are interlocked, prefer the longer shared face. A tiny
  // gap beside a protruding switch is seldom the bus-facing side.
  if (contour && rows.length===2 && rows.every(e=>e.hi>e.lo))
    return rows.sort((x,y)=>(y.hi-y.lo)-(x.hi-x.lo)||x.cost-y.cost)[0];
  return rows.sort((x,y)=>x.cost-y.cost)[0];
}

// Grow a tree over participating blocks. A through net spanning three blocks
// gets two shared vias, not three independent pairwise promises.
function tree(ids:string[],spans:Map<string,Outline>,contour?:boolean) {
  const joined=new Set([ids[0]]);
  const result:Edge[]=[];
  while (joined.size<ids.length) {
    let best:Edge|undefined;
    for (const a of joined) for (const b of ids) if (!joined.has(b)) {
      const e=edge([a,b],spans,contour);
      if (e && (!best||e.cost<best.cost)) best=e;
    }
    if (!best) return;
    joined.add(best.pair[0]); joined.add(best.pair[1]);
    result.push(best);
  }
  return result;
}

function portGeometry(input:PortInput) {
  const {scene,placed}=input;
  const owner=new Map<string,string>();
  for (const b of placed) for (const p of b.partsWorld) {
    if (owner.has(refKey(p.ref))) throw new Error('联合逃线发现重复位号 '+p.ref);
    owner.set(refKey(p.ref),b.blockId);
  }
  const spans=new Map(placed.map(b=>{
    const parts=scene.parts.filter(p=>owner.get(refKey(p.ref))===b.blockId);
    return [b.blockId,{...extent(parts),bodies:parts.map(p=>extent([p]))}];
  }));
  const pins=scene.parts.flatMap(p=>p.pins.map(k=>({net:k.net?.trim(),block:owner.get(refKey(p.ref)),
    name:refKey(p.ref)+'.'+k.number,x:k.xNm/1e6,y:k.yNm/1e6})));
  return {pins,spans};
}

// Count each multi-block tree edge once. A projected face is an upper bound
// on an opening, not proof that its pads, planes or vias are routable.
export function projectedChannels(input:PortInput) {
  const {pins,spans}=portGeometry(input);
  const membership=new Map<string,Set<string>>();
  const outside=new Set<string>();
  for (const p of pins) {
    if (!p.net) continue;
    if (!p.block) { outside.add(p.net); continue; }
    const ids=membership.get(p.net)??new Set<string>();
    ids.add(p.block);
    membership.set(p.net,ids);
  }
  const faces=new Map<string,{blocks:[string,string];span_mm:number;nets:string[]}>();
  const crossing:string[]=[],missing:string[]=[];
  for (const net of [...membership.keys()].sort()) {
    const ids=[...membership.get(net)!].sort();
    if (ids.length<2 || outside.has(net)) continue;
    crossing.push(net);
    const edges=tree(ids,spans,true);
    if (!edges) { missing.push(net); continue; }
    for (const e of edges) {
      const key=JSON.stringify(e.pair);
      const face=faces.get(key)??{blocks:e.pair,span_mm:Math.max(0,e.hi-e.lo),nets:[] as string[]};
      face.nets.push(net);
      faces.set(key,face);
    }
  }
  return {faces:[...faces.values()],crossing,missing};
}

export function planPorts(input:PortInput) {
  const {scene,nets,aperture}=input;
  const {pins,spans}=portGeometry(input);
  const counts=new Map<string,number>();
  for (const p of pins) counts.set(p.name,(counts.get(p.name)??0)+1);
  const groups:PackConnection[]=[];
  const unverified:{net:string;reason:string}[]=[];
  const members=new Map<string,string[]>();
  const edges=new Map<string,{edge:Edge;nets:string[]}>();
  const protectedSet=new Set((input.protectedNets??[]).map(n=>n.toUpperCase()));
  const signal=new Map(input.brief?.nets.map(n=>[n.name,n.signal_class]));
  const domains=new Set([...(input.power??[]),...(input.brief?.modules.flatMap(m=>m.power_domains)??[])]);
  for (const net of nets) {
    const pp=pins.filter(p=>p.net===net);
    if (input.expected) {
      const expected=input.expected.get(net);
      const actual=new Set(pp.map(p=>p.name));
      if (!expected || expected.length!==actual.size || expected.some(name=>!actual.has(name))) {
        unverified.push({net,reason:'schematic_terminal_mismatch'});
        continue;
      }
    }
    const ids=[...new Set(pp.map(p=>p.block!))].sort();
    const unavailable=pp.length<2 || pp.some(p=>!p.block || counts.get(p.name)!==1 || p.name.endsWith('.'));
    if (unavailable || isGndNetName(net) || isPowerRailNet(net) || domains.has(net) ||
        protectedSet.has(net.toUpperCase()) || sensitiveNet(net,signal.get(net)) ||
        ['power_gnd','power_rail'].includes(signal.get(net)??'')) {
      unverified.push({net,reason:unavailable?'missing_or_ambiguous_pad':'protected_or_special_net'});
      continue;
    }
    const links=tree(ids,spans,input.contour);
    if (!links) { unverified.push({net,reason:'no_separating_channel'}); continue; }
    members.set(net,ids);
    groups.push({net,pins:pp.map(p=>p.name).sort()});
    for (const e of links) {
      const key=JSON.stringify(e.pair);
      const entry=edges.get(key)??{edge:e,nets:[]};
      entry.nets.push(net);
      edges.set(key,entry);
    }
  }
  const windows:{choices:Seam[];edge:Edge}[]=[];
  const index=input.window??0;
  for (const {edge:e,nets:names} of edges.values()) {
    const along=e.axis==='x'?'y':'x';
    const position=(n:string)=>{
      const values=pins.filter(p=>p.net===n && e.pair.includes(p.block!)).map(p=>p[along]);
      return values.reduce((a,b)=>a+b,0)/values.length;
    };
    names.sort((a,b)=>aperture ? aperture.order.indexOf(a)-aperture.order.indexOf(b)
      : position(a)-position(b)||a.localeCompare(b,'en',{numeric:true}));
    const effRules = resolveEffectiveDesignRules(scene, input.constraints);
    const rules=names.map(n=>resolveNetRoutingRule(n,{constraints:input.constraints,effectiveRules:effRules,
      defaultViaHoleMm:input.via?.holeMm,defaultViaDiameterMm:input.via?.diameterMm}));
    const maxDia = Math.max(...rules.map(r => r.viaDiameterMm));
    const maxClr = Math.max(effRules.defaultClearanceMm, ...rules.map(r => r.clearanceMm));
    const pitch=mm(Math.max(aperture?.pitch??.762, maxDia + maxClr));
    const center=(e.lo+e.hi)/2;
    const step=Math.max(pitch,Math.abs(e.hi-e.lo)/4);
    const line=mm(aperture?.line??e.line);
    const choices=[0,-1,1].map(k=>{
      const c=mm((aperture?.center??center)+k*step);
      const sites=names.map((net,i)=>{
        const s=mm(c+(i-(names.length-1)/2)*pitch);
        return {net,xMm:e.axis==='x'?line:s,yMm:e.axis==='y'?line:s,
          holeMm:rules[i].viaHoleMm,diameterMm:rules[i].viaDiameterMm};
      });
      return {blocks:e.pair,axis:e.axis,line_mm:line,center_mm:c,pitch_mm:pitch,sites};
    });
    windows.push({choices,edge:e});
  }
  const selected:Seam[]=[];
  const blocked=new Set<string>();
  const reserved:BlockLocalVia[]=[];
  const radius=(s:BlockLocalVia)=>s.diameterMm/2+
    Math.max(.15,resolveNetRoutingRule(s.net,{constraints:input.constraints}).clearanceMm);
  const free=(s:BlockLocalVia)=>{
    const {xMm:x,yMm:y}=s;
    const r=radius(s);
    const d=s.diameterMm/2;
    const edgePad=d+Math.max(.3,r-d);
    const b=scene.board;
    if (nm(x-edgePad)<b.minXNm || nm(x+edgePad)>b.maxXNm || nm(y-edgePad)<b.minYNm || nm(y+edgePad)>b.maxYNm) return false;
    if (scene.boardPolygon?.length || scene.boardHoles?.length) {
      const polygon=scene.boardPolygon?.length?scene.boardPolygon:[
        {xNm:b.minXNm,yNm:b.minYNm},{xNm:b.maxXNm,yNm:b.minYNm},
        {xNm:b.maxXNm,yNm:b.maxYNm},{xNm:b.minXNm,yNm:b.maxYNm}];
      const via={minXNm:nm(x-d),minYNm:nm(y-d),maxXNm:nm(x+d),maxYNm:nm(y+d)};
      if (!boxInsideBoardPolygonNm(via,polygon,scene.boardHoles??[],nm(Math.max(.3,r-d)))) return false;
    }
    const collides=(a:Body['bounds'])=>nm(x+r)>a.minXNm && nm(x-r)<a.maxXNm && nm(y+r)>a.minYNm && nm(y-r)<a.maxYNm;
    const ptSegDistMm = (px: number, py: number, x1: number, y1: number, x2: number, y2: number): number => {
      const dx = x2 - x1, dy = y2 - y1;
      const lenSq = dx * dx + dy * dy;
      if (lenSq <= 1e-12) return Math.hypot(px - x1, py - y1);
      const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
      return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
    };
    const hitsTrack = (scene.tracks ?? []).some((t) => {
      if (t.net?.trim() === s.net) return false;
      const gap = r + (t.widthNm / 2) / 1e6 - 1e-6;
      const x1 = t.a.xNm / 1e6, y1 = t.a.yNm / 1e6, x2 = t.b.xNm / 1e6, y2 = t.b.yNm / 1e6;
      if (x + gap < Math.min(x1, x2) || x - gap > Math.max(x1, x2) ||
          y + gap < Math.min(y1, y2) || y - gap > Math.max(y1, y2)) return false;
      return ptSegDistMm(x, y, x1, y1, x2, y2) < gap;
    });
    return !hitsTrack
      && !reserved.some(v=>Math.hypot(x-v.xMm,y-v.yMm)<Math.max(r+v.diameterMm/2, radius(v)+s.diameterMm/2)-1e-6)
      && !scene.parts.some(p=>p.pins.some(pin=>collides(pin.bounds)) || p.holes?.some(h=>collides(h.bounds)) ||
         (!p.pins.length && collides(p.bounds)))
      && !scene.obstacles.some(o=>((o.type!=='Pour' && o.type!=='Poured') || (o.net && protectedSet.has(o.net.trim().toUpperCase()))) && collides(o.bounds));
  };
  for (const {choices,edge:{lo,hi}} of windows) {
    const ranked=[...choices.slice(index),...choices.slice(0,index)];
    let seam=ranked.find(w=>w.sites.every(free));
    // A single capacitor may split a long bus window. Keep net order,
    // use the most restrictive via envelope, and skip occupied columns.
    if (!seam && input.contour && !aperture) {
      const w=ranked[0],along=w.axis==='x'?'yMm':'xMm';
      const envelope=w.sites.reduce((a,b)=>radius(a)>radius(b)?a:b);
      const worst=radius(envelope);
      const columns:number[]=[];
      for (let i=0;i<4096;i++) {
        const pos=mm(lo+worst+i*w.pitch_mm);
        if (pos>hi-worst) break;
        if (free({...envelope,[along]:pos})) columns.push(pos);
      }
      if (columns.length>=w.sites.length) {
        const coords=columns.sort((a,b)=>Math.abs(a-w.center_mm)-Math.abs(b-w.center_mm))
          .slice(0,w.sites.length).sort((a,b)=>a-b);
        seam={...w,sites:w.sites.map((s,i)=>({...s,[along]:coords[i]}))};
      }
    }
    if (seam) { selected.push(seam); reserved.push(...seam.sites); }
    else for (const s of choices[0].sites) blocked.add(s.net);
  }
  for (const net of blocked) unverified.push({net,reason:'window_blocked'});
  const seams=selected.map(w=>({...w,sites:w.sites.filter(s=>!blocked.has(s.net))})).filter(w=>w.sites.length);
  const options=windows.map(({choices:ws})=>({blocks:ws[0].blocks,axis:ws[0].axis,line_mm:ws[0].line_mm,
    pitch_mm:ws[0].pitch_mm,centers_mm:ws.map(w=>w.center_mm)}));
  return {groups:groups.filter(g=>!blocked.has(g.net)),unverified,members,seams,options};
}

export function temporaryPad(site:BlockLocalVia,i:number):Body {
  const {net,xMm:x,yMm:y,diameterMm:d}=site;
  const id='__escape_'+i;
  const bounds={minXNm:nm(x-d/2),maxXNm:nm(x+d/2),minYNm:nm(y-d/2),maxYNm:nm(y+d/2)};
  const center={xNm:nm(x),yNm:nm(y),layer:12,bounds};
  return {id,ref:id,...center,rotation:0,frame:bounds,holes:[],addIntoBom:true,fixed:true,
    pins:[{...center,id:id+'.1',number:'1',net}]};
}
