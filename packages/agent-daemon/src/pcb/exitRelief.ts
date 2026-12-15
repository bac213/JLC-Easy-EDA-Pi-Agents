import { clear, expand, GAP, GRID, type Pin, type Scene } from './scene.js';
import { type BoundsNm } from './padBounds.js';
import { type placementPolicy, PlacementConflict, type Proposal } from './peripheralPolicy.js';
import { anchorExit, intersects, measure } from './placementQuality.js';
import { canTurnCap, pose, type Turn } from './pose.js';
import type { FeedReview } from './feedEscape.js';
import type { PriorityNote } from './placementPriority.js';
import type { PairChannel } from './pairedPlacement.js';
import { outerLimit, outsideNets } from './routeGuides.js';

// One local edit after pairing and supply checks. Keep the full pre-edit
// proposal available for comparison. No recursive solving or new ownership.
export function relieveExit(scene:Scene,before:Proposal,check:ReturnType<typeof placementPolicy>['check'],
    reserved:BoundsNm[],feeds:FeedReview[],priorities:PriorityNote[],channels:PairChannel[]=[]) {
  const bodies=new Map(scene.parts.map(c=>[c.id,c]));
  const anchor=bodies.get(before.anchor)!;
  const blocked=new Set<string>(),exits=new Set<Pin>();
  const baseline=measure(scene,before,blocked,exits);
  const groundNet=/^[ADP]?GND\d*$/i;
  const approaches=[...exits].map(p=>{
    const {x,y,depth}=anchorExit(p,anchor.bounds);
    const end={xNm:p.xNm+x*(depth+1_500_000),yNm:p.yNm+y*(depth+1_500_000)};
    return {p,end,x,y};
  });
  const placed=before.moves.map(m=>pose(bodies.get(m.id)!,m));
  const external=outsideNets(scene,before,channels);
  for(const p of anchor.pins) {
    if(exits.has(p) || !external.has(p.net)) continue;
    const {x,y,depth}=anchorExit(p,anchor.bounds);
    if(depth>1_500_000) continue;
    const d=outerLimit(anchor,placed,x,y)-x*p.xNm-y*p.yNm;
    const end={xNm:p.xNm+x*d,yNm:p.yNm+y*d};
    if(placed.some((c,i)=>before.moves[i].net!==p.net && intersects(p,end,c.bounds)))
      approaches.push({p,end,x,y});
  }
  const moving=new Set(before.moves.map(m=>m.id));
  const fixed=[...reserved,...scene.parts.filter(c=>c!==anchor && !moving.has(c.id)).map(c=>c.bounds),
    ...scene.obstacles.map(o=>o.bounds)];
  // Leave tuned banks intact, including the extent used for each feed guide.
  const protectedNets=new Set(before.moves.filter(m=>priorities.some(p=>p.ref===m.ref) ||
    feeds.some(f=>f.ref===m.ref)).map(m=>m.net));
  type Option={best:Proposal;score:typeof baseline;relief:{ref:string;before:Proposal;
    pins:Pick<Pin,'number'|'net'>[];deltaNm:number}};
  let chosen:Option|undefined,budget=24;
  for(const [i,m] of before.moves.entries()) {
    const old=placed[i],r=old.bounds;
    if(!/^C\d+$/i.test(m.ref) || old.addIntoBom!==true ||
      !old.pins.some(p=>p.number!==m.pin && groundNet.test(p.net))) continue;
    if(protectedNets.has(m.net)) continue;
    const body=bodies.get(m.id)!;
    const reversed=(((m.turn??0)+180)%360 || undefined) as Turn|undefined;
    const turns=canTurnCap(body)?[m.turn,reversed]:[m.turn];
    const shifts:number[][]=[];
    for(const {p,x,y,end} of approaches) {
      if(p.net===m.net || !intersects(p,end,r)) continue;
      // Slide clear on either side, or back away just beyond the exit.
      const low=x?r.minYNm:r.minXNm,high=x?r.maxYNm:r.maxXNm,mid=x?p.yNm:p.xNm;
      const back=x?(x>0?end.xNm-r.minXNm:r.maxXNm-end.xNm):(y>0?end.yNm-r.minYNm:r.maxYNm-end.yNm);
      const steps=(n:number)=>(Math.floor((n+150_000)/GRID)+1)*GRID;
      for(const d of [-steps(high-mid),steps(mid-low)]) shifts.push(x?[0,d]:[d,0]);
      shifts.push([x*steps(back),y*steps(back)]);
    }
    const seen=new Set<string>();
    for(const [dx,dy] of shifts) for(const turn of turns) {
      if(!budget) return chosen;
      if(!dx && !dy && turn===m.turn) continue;
      const key=dx+','+dy+','+turn;
      if(seen.has(key) || Math.abs(dx)+Math.abs(dy)>1_500_000) continue;
      seen.add(key);
      const move={...m,turn,dxNm:m.dxNm+dx,dyNm:m.dyNm+dy};
      const c=pose(body,move);
      if(reserved.some(b=>!clear(c.bounds,b,GAP)) ||
        feeds.some(f=>f.start && f.end && intersects(f.start,f.end,expand(c.bounds,150_000)))) continue;
      budget--;
      let best:Proposal;
      try {
        best=check(()=>before.moves.map((v,j)=>j===i?move:v));
      } catch(error) {
        if(error instanceof PlacementConflict) continue;
        throw error;
      }
      const hit=new Set<string>(),after=new Set<Pin>();
      const score=measure(scene,best,hit,after);
      if(score.crossings>baseline.crossings || score.totalNm>baseline.totalNm+1_500_000 ||
        [...hit].some(id=>!blocked.has(id)) || [...after].some(pin=>!exits.has(pin))) continue;
      const pins=approaches.filter(a=>{
        if(after.has(a.p) || a.p.net===m.net || !intersects(a.p,a.end,old.bounds)) return false;
        const hit=(b:BoundsNm)=>intersects(a.p,a.end,expand(b,150_000));
        return !hit(c.bounds) && !fixed.some(hit) &&
          !placed.some((other,j)=>i!==j && before.moves[j].net!==a.p.net && hit(other.bounds));
      }).map(({p})=>({number:p.number,net:p.net}));
      if(!pins.length) continue;
      const deltaNm=score.totalNm-baseline.totalNm;
      if(!chosen || score.blocked<chosen.score.blocked ||
        (score.blocked===chosen.score.blocked && (pins.length>chosen.relief.pins.length ||
        (pins.length===chosen.relief.pins.length && deltaNm<chosen.relief.deltaNm)))) {
        chosen={best,score,relief:{ref:m.ref,before,pins,deltaNm}};
      }
    }
  }
  return chosen;
}
