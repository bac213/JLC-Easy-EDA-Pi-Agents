import { common, type Proposal } from './peripheralPolicy.js';
import { contains, type Scene, type Pin } from './scene.js';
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
function intersects(a:PointNm,b:PointNm,r:BoundsNm) {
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
export function measure(scene:Scene, plan:Proposal) {
  const moves = new Map(plan.moves.map(m=>[m.id,m]));
  const parts = scene.parts.map(c=>moves.has(c.id)?pose(c,moves.get(c.id)!):c);
  const anchor = parts.find(c=>c.id===plan.anchor)!;
  const placed = parts.filter(c=>moves.has(c.id));
  let escapeBlocked=0;
  for (const p of anchor.pins) {
    const {depth,x,y}=anchorExit(p,anchor.bounds);
    if (depth>1_500_000) continue;
    const end={xNm:p.xNm+x*(depth+1_500_000),yNm:p.yNm+y*(depth+1_500_000)};
    if (placed.some(c=>{
      const m=moves.get(c.id)!;
      return (p.net!==m.net || p.number!==m.target) && intersects(p,end,c.bounds);
    })) escapeBlocked++;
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
    const c=parts.find(c=>c.id===m.id)!;
    const a=c.pins.find(p=>p.number===m.pin && p.net===m.net)!;
    const b=anchor.pins.find(p=>p.number===m.target && p.net===m.net)!;
    const d=Math.round(distance(a,b)); totalNm+=d; maxNm=Math.max(maxNm,d);
    const hit = (r:BoundsNm)=>intersects(a,b,r);
    if (scene.obstacles.some(o=>hit(o.bounds)) || parts.some(p=>p===anchor || p===c ?
      p.pins.some(q=>q.net!==m.net && hit(q.bounds)) : hit(p.bounds))) blocked++;
    const r=c.bounds, u=anchor.bounds;
    const side=r.minXNm>=u.maxXNm?'right':r.maxXNm<=u.minXNm?'left':r.minYNm>=u.maxYNm?'top':'bottom';
    const axes=sides.get(side)??[0,0];
    axes[Math.abs(c.pins[0].xNm-c.pins[1].xNm)>Math.abs(c.pins[0].yNm-c.pins[1].yNm)?0:1]++;
    sides.set(side,axes);
  }
  return { count:plan.moves.length, maxNm, totalNm, blocked, escapeBlocked, crossings,
    mstNm:Math.round(links.reduce((n,e)=>n+e.length,0)), mixedAxes:[...sides.values()].reduce((n,[x,y])=>n+Math.min(x,y),0),
    turns:plan.moves.filter(m=>m.turn).length };
}
export type Quality = ReturnType<typeof measure>;
