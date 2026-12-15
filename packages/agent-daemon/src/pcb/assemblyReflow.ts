import { edgeOffset } from './assembly.js';
import { inspectEdit } from './placementEdit.js';
import { PlacementConflict, type placementPolicy, type Proposal } from './peripheralPolicy.js';
import { anchorExit, measure } from './placementQuality.js';
import { pose } from './pose.js';
import { preservesGuides, routeGuides } from './routeGuides.js';
import { GRID, REACH, type Body, type Scene } from './scene.js';
import type { FeedReview } from './feedEscape.js';
import type { PriorityNote } from './placementPriority.js';

type Check=ReturnType<typeof placementPolicy>['check'];

// Use the real electrical edge even for corner components or a one-sided
// courtyard. All rows in a bank translate together, preserving pad order.
export function reflow(scene:Scene,previous:Proposal,anchor:Body,check:Check) {
  if(previous.anchor!==anchor.id || !previous.moves.length) return;
  const rule=(s:Pick<Scene,'assembly'>)=>s.assembly?.find(r=>r.ref===anchor.ref)?.edges;
  if(JSON.stringify(rule(previous))===JSON.stringify(rule(scene))) return;
  const offsets=previous.moves.map(m=>{
    const pad=anchor.pins.find(p=>p.number===m.target && p.net===m.net)!;
    const {x,y}=anchorExit(pad,anchor.bounds);
    const delta=edgeOffset(scene,anchor,x,y)-edgeOffset(previous,anchor,x,y);
    return {m,pad,x,y,delta};
  });
  // A bank may already have some unused room at its inner edge. If a
  // rigid shift would exceed the reach limit, take up only the necessary
  // slack across the entire branch. Never loosen the actual clearance.
  const byPad=new Map<typeof anchor.pins[number],number>();
  for(const {m,pad,x,y,delta} of offsets) {
    if(delta<=0) continue;
    const c=pose(scene.parts.find(p=>p.id===m.id)!,m);
    const p=c.pins.find(p=>p.number===m.pin)!;
    const dx=p.xNm-pad.xNm,dy=p.yNm-pad.yNm;
    const span=Math.sqrt(Math.max(0,REACH**2-(x*dy-y*dx)**2));
    const limit=Math.floor((span-x*dx-y*dy)/GRID)*GRID;
    byPad.set(pad,Math.min(byPad.get(pad)??delta,Math.max(0,limit)));
  }
  const moves=offsets.map(({m,x,y,pad,delta})=>{
    const shift=byPad.get(pad)??delta;
    return {...m,dxNm:m.dxNm+x*shift,dyNm:m.dyNm+y*shift};
  });
  try {
    return check(()=>moves);
  } catch(error) {
    if(error instanceof PlacementConflict) return;
    throw error;
  }
}

// Widen a local throat by three grid lines (~0.15 mm). Only try neighbours
// on the same edge, once per part. Never exchange an existing guide for
// a different one, even if the aggregate count would improve.
export function openReflowGaps(scene:Scene,plan:Proposal,check:Check,notes:PriorityNote[],feeds:FeedReview[]) {
  const bodies=new Map(scene.parts.map(c=>[c.id,c]));
  const anchor=bodies.get(plan.anchor)!;
  const inspect=(best:Proposal)=>{
    const details=inspectEdit(scene,best,notes,feeds);
    return {best,...details,score:measure(scene,best),routes:routeGuides(scene,best,details)};
  };
  let current=inspect(plan);
  const fixed=new Set([...notes,...feeds,...current.channels.flatMap(c=>c.lanes)].map(x=>x.ref));
  const parts=plan.moves.map(m=>{
    const body=pose(bodies.get(m.id)!,m);
    const target=anchor.pins.find(p=>p.number===m.target && p.net===m.net)!;
    return {m,body,target,...anchorExit(target,anchor.bounds)};
  });
  let budget=12;
  const moved=new Set<string>();
  for(const route of current.routes.filter(r=>r.reason)) {
    const missed=(r:typeof route)=>r.reason && r.ref===route.ref && r.pin===route.pin && r.net===route.net && r.kind===route.kind;
    if(!current.routes.some(missed)) continue;
    const source=parts.find(p=>p.body.ref===route.ref);
    const origin=route.kind==='local' && source?source.target:route.points[0];
    const {x,y}=source??anchorExit(origin,anchor.bounds);
    const along=(p:typeof origin)=>x*(p.yNm-origin.yNm)-y*(p.xNm-origin.xNm);
    const choices=parts.filter(p=>p.x===x && p.y===y && !fixed.has(p.m.ref) &&
      !moved.has(p.m.id) && !p.body.fixed && p.body.addIntoBom!==false && Math.abs(along(p.body))<=4e6)
      .sort((a,b)=>Number(b.m.net===route.net)-Number(a.m.net===route.net) ||
        Math.abs(along(a.body))-Math.abs(along(b.body)));
    for(const {m,body,target} of choices) {
      if(budget<=0) return current;
      budget--;
      const tangent=along(body);
      const step=3*GRID*Math.sign(Math.abs(tangent)<200_000 ? x*(target.yNm-anchor.yNm)-y*(target.xNm-anchor.xNm) : tangent);
      if(!step) continue;
      let candidate:Proposal;
      try {
        candidate=check(()=>current.best.moves.map(v=>v.id!==m.id?v:
          {...v,dxNm:v.dxNm-y*step,dyNm:v.dyNm+x*step}));
      } catch(error) {
        if(error instanceof PlacementConflict) continue;
        throw error;
      }
      const next=inspect(candidate);
      if(next.routes.some(missed) || !preservesGuides(current.routes,next.routes) ||
        next.score.crossings>current.score.crossings || next.score.blocked>current.score.blocked ||
        next.score.escapeBlocked>current.score.escapeBlocked ||
        current.channels.some(c=>!next.channels.some(d=>c.lanes.every((l,i)=>l.ref===d.lanes[i]?.ref))) ||
        current.feeds.some(f=>f.side && !next.feeds.some(g=>g.ref===f.ref && g.side===f.side)) ||
        current.priorities.some(p=>p.met && !next.priorities.some(q=>q.ref===p.ref && q.met))) continue;
      moved.add(m.id);
      current=next;
      break;
    }
  }
  return current;
}
