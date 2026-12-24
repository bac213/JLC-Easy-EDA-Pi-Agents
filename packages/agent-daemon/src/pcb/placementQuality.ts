import type { Proposal } from './peripheralPolicy.js';
import { common, ground } from './signalPaths.js';
import { contains, type Body, type Scene, type Pin } from './scene.js';
import type { BoundsNm } from './padBounds.js';
import type { PointNm } from './peripheralTypes.js';
import { pose } from './pose.js';

const distance = (a:PointNm,b:PointNm) => Math.hypot(a.xNm-b.xNm,a.yNm-b.yNm);
// Prim over small local nets, stable input order breaks ties. Not routed length.
export function tree(points: PointNm[]) {
  const edges: {a:PointNm;b:PointNm;length:number}[] = [];
  const rest = points.slice(1), seen = points.slice(0,1);
  while (rest.length) {
    let a = seen[0], index = 0, length = Infinity;
    for (const p of seen) for (const [i,q] of rest.entries()) {
      const d = distance(p,q);
      if (d < length) { length=d; a=p; index=i; }
    }
    const [b] = rest.splice(index,1);
    seen.push(b); edges.push({a,b,length});
  }
  return edges;
}
function side(a:PointNm,b:PointNm,c:PointNm) {
  return Math.sign((b.xNm-a.xNm)*(c.yNm-a.yNm)-(b.yNm-a.yNm)*(c.xNm-a.xNm));
}
export function properCross(a:PointNm,b:PointNm,c:PointNm,d:PointNm) {
  return side(a,b,c)*side(a,b,d)<0 && side(c,d,a)*side(c,d,b)<0;
}
// Segment/box slab test. This measures a blocked direct sightline, NOT DRC.
export function intersects(a:PointNm,b:PointNm,r:BoundsNm) {
  let lo=0, hi=1;
  function clip(x:number,dx:number,min:number,max:number) {
    if (dx===0) return min<=x && x<=max;
    const u=(min-x)/dx, v=(max-x)/dx;
    lo=Math.max(lo,Math.min(u,v)); hi=Math.min(hi,Math.max(u,v));
    return lo<=hi;
  }
  return clip(a.xNm,b.xNm-a.xNm,r.minXNm,r.maxXNm) && clip(a.yNm,b.yNm-a.yNm,r.minYNm,r.maxYNm);
}
// Project a short straight exit from the nearest edge. This is a proxy for
// QFP-style peripheral pads, not a guarantee of fanout or a copper keep-out.
export function anchorExit(t:PointNm,b:BoundsNm) {
  const edges = [[t.xNm-b.minXNm,-1,0],[b.maxXNm-t.xNm,1,0],[t.yNm-b.minYNm,0,-1],[b.maxYNm-t.yNm,0,1]];
  const [depth,x,y]=edges.sort((a,b)=>a[0]-b[0])[0];
  return {depth,x,y};
}
// Only a real parallel bank seeds an alignment preference. Distance is
// measured on its local signal pads, never to any pad of the ground plane.
export function capBanks(anchor:Body,placed:Body[],moves:Map<string,Proposal['moves'][number]>,protectedNets?:Set<string>) {
  const caps=placed.flatMap(c=>{
    const m=moves.get(c.id)!;
    if(!/^C\d+$/i.test(c.ref) || c.addIntoBom!==true || protectedNets?.has(m.net)) return [];
    const pin=c.pins.find(p=>p.number===m.pin) ?? c.pins[0];
    if(!pin) return [];
    const ret=c.pins.find(p=>p!==pin);
    if(!ret || !ground.test(ret.net)) return [];
    const target=anchor.pins.find(p=>p.number===m.target && p.net===m.net) ?? anchor.pins.find(p=>p.number===m.target);
    if(!target) return [];
    const {x,y}=anchorExit(target,anchor.bounds);
    const reversed=x*(pin.xNm-ret.xNm)+y*(pin.yNm-ret.yNm)>0;
    return [{c,pin,target,x,y,rail:ret.net,reversed}];
  });
  const flips=new Set<string>(),members=new Set<string>();
  let cost=0;
  for(const a of caps) {
    if(members.has(a.c.id)) continue;
    const group=caps.filter(b=>b.target===a.target && b.rail===a.rail);
    if(group.length<2) continue;
    for(const b of group) {
      members.add(b.c.id);
      if(b.reversed) flips.add(b.c.id);
    }
    cost+=tree(group.map(b=>b.pin)).reduce((n,e)=>n+e.length,0)/4;
  }
  cost+=flips.size*400_000;
  for(const a of caps) {
    if(!a.reversed || members.has(a.c.id)) continue;
    if(caps.some(b=>members.has(b.c.id) && a.rail===b.rail && a.x===b.x && a.y===b.y &&
      distance(a.target,b.target)<=1_500_000 && distance(a.c,b.c)<=4_000_000)) {
      flips.add(a.c.id);
      cost+=100_000;
    }
  }
  return {flips,bankCostNm:Math.round(cost)};
}

export function measure(scene:Scene, plan:Proposal, blockedIds?:Set<string>, blockedExits?:Set<Pin>) {
  const moves = new Map(plan.moves.map(m=>[m.id,m]));
  const parts = scene.parts.map(c=>moves.has(c.id)?pose(c,moves.get(c.id)!):c);
  const anchor = parts.find(c=>c.id===plan.anchor)!;
  const placed = parts.filter(c=>moves.has(c.id));
  let escapeBlocked=0;
  for (const p of anchor.pins) {
    // No inferred ground return. Keep the physical pads in obstruction
    // checks below, and keep supply escapes even on shared rails.
    if (!p.net || ground.test(p.net)) continue;
    const {depth,x,y}=anchorExit(p,anchor.bounds);
    if (depth>1_500_000) continue;
    const end={xNm:p.xNm+x*(depth+1_500_000),yNm:p.yNm+y*(depth+1_500_000)};
    if (placed.some(c=>{
      const m=moves.get(c.id)!;
      return (p.net!==m.net || p.number!==m.target) && intersects(p,end,c.bounds);
    })) {
      escapeBlocked++;
      blockedExits?.add(p);
    }
  }
  const nets = new Map<string,Pin[]>();
  for (const c of parts) if (moves.has(c.id)) for (const p of c.pins) {
    if (p.net && !common.test(p.net)) nets.set(p.net,[]);
  }
  for (const c of parts) if (contains(scene.board,c.bounds)) for (const p of c.pins) nets.get(p.net)?.push(p);
  const links = [...nets].flatMap(([net,pins])=>pins.length>8 ? [] : tree(pins).map(e=>({...e,net})));
  let crossings=0, blocked=0, totalNm=0, maxNm=0;
  for (const [i,e] of links.entries()) for (let j=0;j<i;j++) {
    const f=links[j];
    if (e.net!==f.net && properCross(e.a,e.b,f.a,f.b)) crossings++;
  }
  const sides = new Map<string,number[]>();
  for (const m of plan.moves) {
    const c=parts.find(c=>c.id===m.id);
    if (!c) continue;
    const a=c.pins.find(p=>p.number===m.pin && p.net===m.net) ?? c.pins.find(p=>p.number===m.pin) ?? c.pins[0];
    const b=anchor.pins.find(p=>p.number===m.target && p.net===m.net) ?? anchor.pins.find(p=>p.number===m.target) ?? anchor.pins[0];
    if (a && b) {
      const d=Math.round(distance(a,b)); totalNm+=d; maxNm=Math.max(maxNm,d);
      const hit = (r:BoundsNm)=>intersects(a,b,r);
      // Allow legal under-body copper routing: only foreign pads & footprint drill holes (NPTH/slots/vias) block sightlines!
      if (scene.obstacles.some(o=>hit(o.bounds)) || parts.some(p=>
        p.pins.some(q=>q.net!==m.net && hit(q.bounds)) ||
        (p.holes ?? []).some(h=>!(h.net && h.net === m.net) && hit(h.bounds)))) {
        blocked++;
        blockedIds?.add(m.id);
      }
    }
    if (c.pins.length >= 2) {
      const r=c.bounds, u=anchor.bounds;
      const side=r.minXNm>=u.maxXNm?'right':r.maxXNm<=u.minXNm?'left':r.minYNm>=u.maxYNm?'top':'bottom';
      const axes=sides.get(side)??[0,0];
      axes[Math.abs(c.pins[0].xNm-c.pins[1].xNm)>Math.abs(c.pins[0].yNm-c.pins[1].yNm)?0:1]++;
      sides.set(side,axes);
    }
  }
  return { count:plan.moves.length, maxNm, totalNm, blocked, escapeBlocked, crossings,
    bankCostNm:capBanks(anchor,placed,moves).bankCostNm,
    mstNm:Math.round(links.reduce((n,e)=>n+e.length,0)), mixedAxes:[...sides.values()].reduce((n,[x,y])=>n+Math.min(x,y),0),
    turns:plan.moves.filter(m=>m.turn).length };
}
export type Quality = ReturnType<typeof measure>;
