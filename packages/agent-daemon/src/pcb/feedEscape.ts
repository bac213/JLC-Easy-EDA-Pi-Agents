import { clear, contains, EDGE, expand, GAP, GRID, type Body, type Scene } from './scene.js';
import { canTurn, facingTurn, pose, type Turn } from './pose.js';
import { PlacementConflict, type placementPolicy, type Proposal, type ProposedMove } from './peripheralPolicy.js';
import { intersects, measure } from './placementQuality.js';
import { sides, type FeedPort, type FeedSide, type PriorityAdvice, type PriorityNote } from './placementPriority.js';
import type { BoundsNm } from './padBounds.js';
import type { PointNm } from './peripheralTypes.js';

const directions={left:[-1,0],right:[1,0],top:[0,1],bottom:[0,-1]} as const;
const snap=(v:number)=>Math.round(v/GRID)*GRID;
const distance=(a:PointNm,b:PointNm)=>Math.hypot(a.xNm-b.xNm,a.yNm-b.yNm);
type Exit={side:FeedSide;start:PointNm;end:PointNm};
export type FeedReview=Pick<FeedPort,'ref'|'pin'|'rail'> & Partial<Exit> & {preferred?:FeedSide;reason?:string};

// A straight approach to the outside of this RC bank, not proof of a route
// to the regulator. Include other banks, copper, pair tails and bridge slots.
export function openExits(port:FeedPort,placed:Body[],usable:BoundsNm,obstacles:BoundsNm[]):Exit[] {
  const feed=placed.find(c=>c.ref===port.ref)!;
  const p=feed.pins.find(p=>p.number===port.pin && p.net===port.rail)!;
  const bank=placed.filter(c=>c===feed || port.caps.includes(c.ref));
  const exits:Exit[]=[];
  for(const side of sides) {
    const [x,y]=directions[side];
    const reach=Math.max(1_500_000,...bank.map(({bounds:b})=>GAP+
      x*((x>0?b.maxXNm:b.minXNm)-p.xNm)+y*((y>0?b.maxYNm:b.minYNm)-p.yNm)));
    const end={xNm:p.xNm+x*reach,yNm:p.yNm+y*reach};
    const hit=(r:BoundsNm)=>intersects(p,end,expand(r,150_000));
    if(!contains(usable,expand({minXNm:end.xNm,maxXNm:end.xNm,minYNm:end.yNm,maxYNm:end.yNm},150_000)) ||
      feed.pins.some(q=>q!==p && hit(q.bounds)) || placed.some(c=>c!==feed && hit(c.bounds)) ||
      obstacles.some(hit)) continue;
    exits.push({side,start:{xNm:p.xNm,yNm:p.yNm},end});
  }
  return exits.sort((a,b)=>{
    const facing=(e:Exit)=>directions[e.side][0]*(p.xNm-feed.xNm)+directions[e.side][1]*(p.yNm-feed.yNm);
    return facing(b)-facing(a) || distance(a.start,a.end)-distance(b.start,b.end);
  });
}

// Keep every capacitor and all paired poses fixed. Try in-place changes of
// direction, then a single slot just outside each edge of the local bank.
function alternateFeeds(body:Body,m:ProposedMove,port:FeedPort,placed:Body[]) {
  const trials:ProposedMove[]=[];
  if(!canTurn(body)) return trials;
  for(const turn of [undefined,90,180,270] as (Turn|undefined)[]) {
    if(turn!==m.turn) trials.push({...m,turn});
  }
  const caps=placed.filter(c=>port.caps.includes(c.ref));
  if(!caps.length) return trials;
  const p=body.pins.find(p=>p.net===port.rail)!;
  const local=caps.map(c=>c.pins.find(q=>q.net===port.net)!);
  for(const side of sides) {
    const [x,y]=directions[side],turn=facingTurn(body,p,x,y);
    if(turn===undefined) continue;
    const c=pose(body,{dxNm:0,dyNm:0,turn:turn||undefined});
    const near=local.reduce((a,b)=>x*(b.xNm-a.xNm)+y*(b.yNm-a.yNm)>0?b:a);
    const offset=Math.max(...caps.map(({bounds:b})=>x*((x>0?b.maxXNm:b.minXNm)-near.xNm)+
      y*((y>0?b.maxYNm:b.minYNm)-near.yNm)))+GAP+GRID+
      (x?c.bounds.maxXNm-c.bounds.minXNm:c.bounds.maxYNm-c.bounds.minYNm)/2;
    trials.push({...m,turn:turn||undefined,dxNm:snap(near.xNm+x*offset-c.xNm),dyNm:snap(near.yNm+y*offset-c.yNm)});
  }
  return trials;
}

// A bulk capacitor immediately beyond the rail pad can sometimes slide
// sideways. Try immediately beyond either side of its exit, without turning it.
function yieldBulk(port:FeedPort,entry:Proposal,placed:Body[],priorities:PriorityNote[]) {
  const feed=placed.find(c=>c.ref===port.ref)!;
  const pad=feed.pins.find(p=>p.net===port.rail)!;
  const trials:ProposedMove[]=[];
  if(!port.caps.some(ref=>priorities.some(p=>p.ref===ref))) return trials;
  for(const c of placed) {
    if(!port.caps.includes(c.ref) || priorities.some(p=>p.ref===c.ref)) continue;
    const m=entry.moves.find(m=>m.id===c.id)!;
    for(const horizontal of [true,false]) {
      const lo=horizontal?'minXNm':'minYNm',hi=horizontal?'maxXNm':'maxYNm';
      const mid=horizontal?pad.xNm:pad.yNm;
      if(c.bounds[lo]>mid+150_000 || c.bounds[hi]<mid-150_000) continue;
      for(const delta of [mid-GAP-c.bounds[hi],mid+GAP-c.bounds[lo]]) {
        if(Math.abs(delta)>2_500_000) continue;
        trials.push({...m,dxNm:m.dxNm+(horizontal?snap(delta):0),dyNm:m.dyNm+(horizontal?0:snap(delta))});
      }
    }
  }
  return trials;
}

function exitOptions(scene:Scene,plan:Proposal,reserved:BoundsNm[],ports:FeedPort[]) {
  const moving=new Set(plan.moves.map(m=>m.id));
  const usable=expand(scene.board,-EDGE);
  const obstacles=[...reserved,...[...scene.parts.filter(c=>!moving.has(c.id)),...scene.obstacles]
    .map(c=>c.bounds).filter(r=>!clear(scene.board,r,GAP))];
  return (placed:Body[])=>ports.map(p=>openExits(p,placed,usable,obstacles));
}

export function initialFeedSides(scene:Scene,plan:Proposal,reserved:BoundsNm[],ports:FeedPort[]) {
  if(!ports.length) return [];
  const placed=plan.moves.map(m=>pose(scene.parts.find(c=>c.id===m.id)!,m));
  const exits=exitOptions(scene,plan,reserved,ports)(placed);
  return ports.map((p,i)=>({...p,initialSides:exits[i].map(e=>e.side)}));
}

export function inspectFeeds(scene:Scene,plan:Proposal,placed:Body[],reserved:BoundsNm[],ports:FeedPort[],prior:FeedReview[]) {
  const available=exitOptions(scene,plan,reserved,ports)(placed);
  return ports.map(({ref,pin,rail},i)=>{
    const old=prior.find(f=>f.ref===ref && f.pin===pin);
    const exit=available[i].find(e=>e.side===old?.preferred)??available[i][0];
    return {ref,pin,rail,...exit,...(old?.preferred?{preferred:old.preferred,reason:old.reason}:{})};
  });
}

export function fitFeeds(scene:Scene,plan:Proposal,check:ReturnType<typeof placementPolicy>['check'],
    reserved:BoundsNm[],ports:FeedPort[],priorities:PriorityNote[],advice?:PriorityAdvice) {
  const feeds:FeedReview[]=[];
  if(!ports.length) return {best:plan,feeds};
  const bodies=new Map(scene.parts.map(c=>[c.id,c]));
  const anchor=bodies.get(plan.anchor)!;
  const positions=(p:Proposal)=>p.moves.map(m=>pose(bodies.get(m.id)!,m));
  const options=exitOptions(scene,plan,reserved,ports);
  let best=plan,available=options(positions(plan)),budget=24;
  for(const [i,port] of ports.entries()) {
    if(available[i].length || !budget) continue;
    const entry=best,placed=positions(entry);
    const m=entry.moves.find(m=>m.ref===port.ref)!;
    const body=bodies.get(m.id)!;
    const t=anchor.pins.find(p=>p.number===m.target && p.net===m.net)!;
    const localDistance=(c:Body)=>distance(t,c.pins.find(p=>p.net===port.net)!);
    const preferred=placed.find(c=>port.caps.includes(c.ref) && priorities.some(p=>p.ref===c.ref));
    const blocked=new Set<string>(),baseline=measure(scene,entry,blocked);
    const requested=advice?.exits?.find(e=>e.ref===port.ref);
    let cost=Infinity,matched=false;
    for(const trial of [...alternateFeeds(body,m,port,placed),...yieldBulk(port,entry,placed,priorities)]) {
      if(!budget) break;
      budget--;
      const c=pose(bodies.get(trial.id)!,trial),old=placed.find(c=>c.id===trial.id)!;
      if(reserved.some(r=>!clear(c.bounds,r,GAP)) ||
        (preferred && localDistance(preferred)<=localDistance(old) && localDistance(preferred)>localDistance(c))) continue;
      let candidate:Proposal;
      try {
        candidate=check(()=>entry.moves.map(v=>v.id===trial.id?trial:v));
      } catch(error) {
        if(error instanceof PlacementConflict) continue;
        throw error;
      }
      const next=options(positions(candidate));
      if(!next[i].length || next.some((list,j)=>j!==i && !list.length && available[j].length)) continue;
      const hit=new Set<string>(),q=measure(scene,candidate,hit);
      if(q.crossings>baseline.crossings || q.escapeBlocked>baseline.escapeBlocked ||
        [...hit].some(id=>!blocked.has(id)) || q.mstNm>baseline.mstNm+1_000_000) continue;
      const match=next[i].some(e=>e.side===requested?.side);
      const score=distance(c,old)+localDistance(c)-localDistance(old);
      if(match && !matched || match===matched && score<cost) {
        cost=score;matched=match;best=candidate;available=next;
      }
    }
  }
  for(const [i,{ref,pin,rail}] of ports.entries()) {
    const pref=advice?.exits?.find(e=>e.ref===ref);
    const exit=available[i].find(e=>e.side===pref?.side)??available[i][0];
    feeds.push({ref,pin,rail,...exit,...(pref?{preferred:pref.side,reason:pref.reason}:{})});
  }
  return {best,feeds};
}
