import { clear, GAP, type Scene } from './scene.js';
import { placementBox } from './assembly.js';
import type { BoundsNm } from './padBounds.js';
import { placementPolicy, PlacementConflict, type Proposal, type ProposedMove } from './peripheralPolicy.js';
import { pose, canTurnCap, type Turn } from './pose.js';
import { solvePeripherals } from './peripheralSolver.js';
import { intersects, measure } from './placementQuality.js';
import type { PriorityAdvice, PriorityNote, PriorityRequest } from './placementPriority.js';

// Pair corridors are already fixed. Try just the preferred capacitor first,
// then allow its own local bank to yield. No cross-bank or recursive search.
export function fitBypasses(scene:Scene,plan:Proposal,check:ReturnType<typeof placementPolicy>['check'],
    reserved:BoundsNm[],request:PriorityRequest,advice?:PriorityAdvice) {
  const bodies=new Map(scene.parts.map(c=>[c.id,c]));
  const anchor=bodies.get(plan.anchor)!;
  const moved=(m:ProposedMove)=>pose(bodies.get(m.id)!,m);
  function link(m:ProposedMove) {
    const p=moved(m).pins.find(p=>p.number===m.pin)!;
    const t=anchor.pins.find(p=>p.number===m.target && p.net===m.net)!;
    return {p,t,d:Math.hypot(p.xNm-t.xNm,p.yNm-t.yNm)};
  }
  const priorities:PriorityNote[]=[];
  let best=plan,budget=32;
  const protectedIds=new Set<string>();
  for(const bank of request.groups) {
    const choice=advice?.choices.find(a=>bank.caps.some(c=>c.ref===a.ref));
    const ref=choice?.ref??bank.caps[0].ref;
    const preferred=best.moves.find(m=>m.ref===ref)!;
    const body=bodies.get(preferred.id)!;
    const peers=best.moves.filter(m=>m.ref!==ref && (m.ref===bank.feedRef || bank.caps.some(c=>c.ref===m.ref)));
    const entry=best;
    const blocked=new Set<string>(), baseline=measure(scene,entry,blocked);
    function rank(candidate:Proposal,hit:Set<string>) {
      const m=candidate.moves.find(v=>v.id===preferred.id)!;
      const {p,t,d}=link(m);
      const nearest=peers.every(peer=>d<=link(candidate.moves.find(v=>v.id===peer.id)!).d);
      return {blocked:hit.has(m.id) || reserved.some(r=>intersects(p,t,r)),d,nearest};
    }
    let current=rank(entry,blocked);
    const turns:(Turn|undefined)[]=canTurnCap(body)?[undefined,90,180,270]:[preferred.turn];
    for(const refit of [false,true]) {
      if(refit && current.nearest && !current.blocked) break;
      const rest=refit?peers:[];
      const keep=entry.moves.filter(m=>m!==preferred && !rest.includes(m)).map(m=>placementBox(scene,moved(m)));
      for(const turn of turns) {
        if(budget<(refit?2:1)) break;
        let candidate:Proposal;
        try {
          candidate=check(problem=>{
            const obstacles=[...problem.obstacles,...reserved,...keep];
            function fit(moves:ProposedMove[]) {
              const parts=moves.map(m=>{
                const c=pose(bodies.get(m.id)!,{dxNm:0,dyNm:0,turn:m.turn});
                const pin=c.pins.find(p=>p.number===m.pin)!;
                return {...problem.parts.find(p=>p.id===m.id)!,pin,bounds:placementBox(scene,c)};
              });
              budget--;
              const result=solvePeripherals({...problem,parts,obstacles});
              if(result.length!==parts.length) throw new PlacementConflict();
              return result.map(v=>{
                const move={...moves.find(m=>m.id===v.id)!,...v};
                const c=moved(move);
                if(reserved.some(r=>!clear(c.bounds,r,GAP))) throw new PlacementConflict();
                obstacles.push(placementBox(scene,c));
                return move;
              });
            }
            const changes=fit([{...preferred,turn}]);
            if(rest.length) changes.push(...fit(rest));
            return entry.moves.map(m=>changes.find(v=>v.id===m.id)??m);
          });
        } catch(error) {
          if(error instanceof PlacementConflict) continue;
          throw error;
        }
        const hit=new Set<string>(),q=measure(scene,candidate,hit);
        if(q.crossings>baseline.crossings || q.escapeBlocked>baseline.escapeBlocked || q.blocked>baseline.blocked ||
          [...hit].some(id=>!blocked.has(id) && (protectedIds.has(id) || !rest.some(m=>m.id===id)))) continue;
        const next=rank(candidate,hit);
        if(next.blocked || next.d>current.d+10_000 || (current.nearest && !next.nearest)) continue;
        if(!current.blocked && next.nearest===current.nearest && next.d+10_000>=current.d) continue;
        best=candidate; current=next;
      }
    }
    protectedIds.add(preferred.id);
    priorities.push({ref,source:choice?'advisor':'rule',met:current.nearest && !current.blocked,
      reason:choice?.reason??('并联电容中容量最小 · '+bank.caps[0].value+' · '+bank.rail)});
  }
  return {best,priorities};
}
