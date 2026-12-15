import type { FeedReview } from './feedEscape.js';
import { inside, margin, point, reserve, search, visibility, type Exit, type Track } from './guideSearch.js';
import type { BoundsNm } from './padBounds.js';
import type { PairChannel } from './pairedPlacement.js';
import type { Proposal } from './peripheralPolicy.js';
import type { PointNm } from './peripheralTypes.js';
import { anchorExit } from './placementQuality.js';
import { pose } from './pose.js';
import { ground } from './signalPaths.js';
import { clear, EDGE, expand, type Body, type Pin, type Scene } from './scene.js';

export type RouteGuide={kind:'local'|'exit';ref:string;pin:string;net:string;points:PointNm[];reason?:string};
type Hints={channels:PairChannel[];feeds?:FeedReview[]};
type Job={body:Body;pin:Pin;start:Pin;target?:Pin;lane?:PointNm[];feed?:FeedReview};
const distance=(a:PointNm,b:PointNm)=>Math.hypot(a.xNm-b.xNm,a.yNm-b.yNm);
const edge=(b:BoundsNm,x:number,y:number)=>x>0?b.maxXNm:x<0?-b.minXNm:y>0?b.maxYNm:-b.minYNm;
const clone=(p:PointNm)=>point(p.xNm,p.yNm);

// Other components are solid, even between same-net pads. On a two-pad
// endpoint only open the landing side of the actual pad. Leave the central
// strip closed so a reversed part cannot be reached through its underside.
export function landing(body:Body,p:Pin,clearance=margin) {
  const box=expand(body.bounds,clearance);
  const other=body.pins.find(q=>q!==p);
  if(!other || body.pins.length!==2) return box;
  if(Math.abs(p.xNm-other.xNm)>Math.abs(p.yNm-other.yNm)) {
    if(p.xNm<other.xNm) box.minXNm=p.bounds.maxXNm;
    else box.maxXNm=p.bounds.minXNm;
  } else {
    if(p.yNm<other.yNm) box.minYNm=p.bounds.maxYNm;
    else box.maxYNm=p.bounds.minYNm;
  }
  return box;
}

export function outsideNets(scene:Scene,plan:Proposal,channels:PairChannel[]) {
  const ids=new Set([plan.anchor,...plan.moves.map(m=>m.id)]);
  const bridges=new Set(channels.map(c=>c.bridge?.ref).filter(Boolean));
  const external=new Set<string>();
  for(const c of scene.parts) if(!ids.has(c.id) && c.addIntoBom!==false && !bridges.has(c.ref))
    for(const p of c.pins) if(p.net && !ground.test(p.net)) external.add(p.net);
  return external;
}
export const outerLimit=(anchor:Body,placed:Body[],x:number,y:number)=>Math.max(edge(anchor.bounds,x,y)+1_500_000,
  ...placed.map(c=>edge(c.bounds,x,y)+650_000));

// Only actual placements determine direction. Staging coordinates have no
// meaning, but their nets still require a way out of this neighbourhood.
export function routeGuides(scene:Scene,plan:Proposal,hints?:Hints) {
  const byId=new Map(scene.parts.map(c=>[c.id,c]));
  const anchor=byId.get(plan.anchor)!;
  const placed=plan.moves.map(m=>pose(byId.get(m.id)!,m));
  const ids=new Set([anchor.id,...placed.map(c=>c.id)]);
  const channels=hints?.channels??[];
  const lanes=new Map(channels.flatMap(c=>c.lanes.map(l=>[l.ref,l.points] as const)));
  const external=outsideNets(scene,plan,channels),fixed:BoundsNm[]=[];
  const extent=(x:number,y:number)=>outerLimit(anchor,placed,x,y);
  // Stop all searches at the same perimeter. A trace that ducks around
  // the tip of an escape would close the channel just outside the preview.
  const window={minXNm:-extent(-1,0),maxXNm:extent(1,0),minYNm:-extent(0,-1),maxYNm:extent(0,1)};
  for(const {end} of hints?.feeds??[]) if(end) {
    window.minXNm=Math.min(window.minXNm,end.xNm);window.maxXNm=Math.max(window.maxXNm,end.xNm);
    window.minYNm=Math.min(window.minYNm,end.yNm);window.maxYNm=Math.max(window.maxYNm,end.yNm);
  }
  for(const c of scene.parts) if(!ids.has(c.id)) {
    if(!clear(c.bounds,window,margin)) fixed.push(expand(c.bounds,margin));
  }
  for(const o of scene.obstacles) if(!clear(o.bounds,window,margin)) fixed.push(expand(o.bounds,margin));
  const pads=[anchor,...placed].flatMap(c=>c.pins.map(p=>({net:p.net,b:expand(p.bounds,margin)})));
  const bodies=placed.map(c=>({solid:expand(c.bounds,margin),ports:new Map(c.pins.map(p=>[p,landing(c,p)]))}));
  const local:Job[]=[],exits:Job[]=[];
  const linked=new Set<Pin>();
  for(const [i,m] of plan.moves.entries()) {
    const body=placed[i];
    if(body.addIntoBom===false) continue;
    const pin=body.pins.find(p=>p.net===m.net && p.number===m.pin)!;
    const start=anchor.pins.find(p=>p.net===m.net && p.number===m.target)!;
    linked.add(pin);linked.add(start);
    local.push({body,start,pin,target:pin,lane:lanes.get(body.ref)});
  }
  const live=[anchor,...placed].filter(c=>c.addIntoBom!==false);
  const roots=new Map<string,Pin>();
  for(const p of linked) if(anchor.pins.includes(p)) roots.set(p.net,p);
  for(const body of live) for(const pin of body.pins) {
    if(!pin.net || ground.test(pin.net) || (body!==anchor && linked.has(pin))) continue;
    if(!external.has(pin.net)) {
      if(linked.has(pin)) continue;
      const start=roots.get(pin.net);
      if(!start) roots.set(pin.net,pin);
      else if(body!==anchor) local.push({body,start,pin,target:pin});
      continue;
    }
    const feed=hints?.feeds?.find(f=>f.ref===body.ref && f.pin===pin.number && f.rail===pin.net);
    exits.push({body,start:pin,pin,feed});
  }
  const safe=expand(scene.board,-EDGE);
  const board={minXNm:Math.max(safe.minXNm,window.minXNm),maxXNm:Math.min(safe.maxXNm,window.maxXNm),
    minYNm:Math.max(safe.minYNm,window.minYNm),maxYNm:Math.min(safe.maxYNm,window.maxYNm)};
  const length=(j:Job)=>distance(j.start,j.pin);
  local.sort((a,b)=>length(a)-length(b));
  const locked=[...local.filter(j=>j.lane),...exits.filter(j=>j.feed?.end)];
  const targets=local.filter(j=>!j.lane),out=exits.filter(j=>!j.feed?.end);
  function trial(order:Job[]) {
    const tracks:Track[]=[],routes:RouteGuide[]=[];
    // A neighbouring signal should not turn across a pad which has not
    // had its turn yet. Protect the short lead on each active edge pad.
    for(const j of order) if(anchor.pins.includes(j.start)) {
      const {x,y,depth}=anchorExit(j.start,anchor.bounds);
      if(depth<=1_500_000) reserve(tracks,j.start.net,[j.start,
        point(j.start.xNm+x*(depth+margin),j.start.yNm+y*(depth+margin))]);
    }
    const trunks=new Map<Pin,Pin[]>(),budget={left:2400};
    for(const {body,pin,start,target,lane,feed} of order) {
      const net=pin.net;
      const route:RouteGuide={kind:target?'local':'exit',ref:body.ref,pin:pin.number,net,points:[clone(start)]};
      routes.push(route);
      if(start.layer!==anchor.layer || pin.layer!==anchor.layer) {route.reason='需核对层别';continue;}
      const boxes=fixed.concat(pads.filter(p=>p.net!==net).map(p=>p.b));
      const bodyIndex=boxes.length;
      for(const {solid,ports} of bodies) boxes.push(ports.get(start)??ports.get(pin)??solid);
      if(!lane) for(const c of channels) if(c.bridge) boxes.push(expand(c.bridge.bounds,margin));
      const free=visibility(board,boxes,tracks,net);
      const fromAnchor=anchor.pins.includes(start);
      const {x,y,depth}=anchorExit(start,anchor.bounds);
      const prefix=[clone(start)];
      if(fromAnchor) prefix.push(point(start.xNm+x*(depth+margin),start.yNm+y*(depth+margin)));
      let path:PointNm[]|undefined;
      const branches=trunks.get(start)??[];
      if(!inside(start,board)) route.reason='起点靠近板边';
      else if(lane) {
        if(lane.slice(1).every((p,i)=>free(lane[i],p))) path=lane.map(clone);
        else route.reason='成组通道间距待核';
      } else if(feed?.start && feed.end) {
        const dx=Math.sign(feed.end.xNm-feed.start.xNm),dy=Math.sign(feed.end.yNm-feed.start.yNm);
        boxes.push(anchor.bounds);
        if(free(feed.start,feed.end)) path=search([clone(feed.start),clone(feed.end)],
          {x:dx,y:dy,limit:edge(window,dx,dy)},free,budget);
        else route.reason='供电入口冲突';
      } else if(fromAnchor && !free(start,prefix[1])) route.reason='焊盘出口受阻';
      else {
        boxes.push(anchor.bounds);
        if(target) {
          // A second bypass can branch off the first pad on this same pin.
          const nearest=branches.slice().sort((a,b)=>distance(a,pin)-distance(b,pin))[0];
          if(nearest && distance(nearest,pin)<distance(start,pin)) {
            // Only a real branch from this pad may use its landing.
            const i=bodies.findIndex(b=>b.ports.has(nearest));
            if(i>=0) {
              const branch=boxes.slice();
              branch[bodyIndex+i]=bodies[i].ports.get(nearest)!;
              path=search([clone(nearest)],pin,visibility(board,branch,tracks,net),budget);
            }
          }
          path??=search(prefix,pin,free,budget);
        } else {
          const goal:Exit={x,y,limit:edge(window,x,y)};
          if(goal.limit>edge(board,x,y)) route.reason='外缘超出板边';
          else path=search(prefix,goal,free,budget);
        }
      }
      if(!path || path.length<2) {
        route.reason??=budget.left?'未找到避障路径':'搜索预算已用完';
        continue;
      }
      route.points=path;
      reserve(tracks,net,path);
      if(target) {branches.push(pin);trunks.set(start,branches);}
    }
    return routes;
  }
  const first=trial([...locked,...out,...targets]);
  const missed=(routes:RouteGuide[])=>routes.filter(r=>r.reason).length;
  const retry=new Set(first.filter(r=>r.kind==='local' && r.reason).map(r=>r.net));
  if(!missed(first) || !out.length) return first;
  // Give the stranded nets (including their shared trunks) one earlier turn.
  const early=targets.filter(j=>retry.has(j.pin.net)),late=targets.filter(j=>!retry.has(j.pin.net));
  const reverse=out.slice().reverse();
  const next=trial([...locked,...early,...reverse,...late]);
  if(missed(next)>=missed(first)) return first;
  if(preservesExits(first,next)) return next;
  // One final pass protects exits displaced by that retry. In particular,
  // a difficult bus on one edge need not undo a repair on another edge.
  const displaced=reverse.filter(j=>next.some(r=>r.kind==='exit' && r.reason && r.ref===j.body.ref && r.pin===j.pin.number));
  const last=trial([...locked,...displaced,...early,...reverse.filter(j=>!displaced.includes(j)),...late]);
  return missed(last)<missed(first) && preservesExits(first,last)?last:first;
}

export function preservesGuides(before:RouteGuide[],after:RouteGuide[]) {
  return before.every(r=>r.reason || after.some(s=>!s.reason && r.kind===s.kind &&
    r.ref===s.ref && r.net===s.net && r.pin===s.pin));
}

export function preservesExits(before:RouteGuide[],after:RouteGuide[]) {
  return before.every(a=>a.kind!=='exit' || a.reason || after.some(b=>
    b.kind==='exit' && !b.reason && b.ref===a.ref && b.pin===a.pin && b.net===a.net));
}
