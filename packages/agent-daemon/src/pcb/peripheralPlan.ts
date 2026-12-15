import { GRID, type Body, type Scene } from './scene.js';
import { reflow, openReflowGaps } from './assemblyReflow.js';
import { checkedProposal, placementPolicy, PlacementConflict, type Proposal, type ProposedMove } from './peripheralPolicy.js';
import { solvePeripherals } from './peripheralSolver.js';
import { extendPairs, planPairs } from './pairedPlacement.js';
import { orientSeries } from './seriesOrientation.js';
import { priorityRequest, validateAdvice, type PriorityAdvice } from './placementPriority.js';
import { fitBypasses } from './bypassPlacement.js';
import { fitFeeds, initialFeedSides } from './feedEscape.js';
import { relieveExit } from './exitRelief.js';
import { preservesExits, preservesGuides, routeGuides, type RouteGuide } from './routeGuides.js';
import { nonDnpContacts } from './signalPaths.js';
import { signalGroups } from './signalGroups.js';
import type { Peripheral } from './peripheralTypes.js';
import { canTurn, canTurnCap, facingTurn, moveBox, movePoint, pose, type Turn } from './pose.js';
import { anchorExit, capBanks, measure, properCross, type Quality } from './placementQuality.js';
export type { Proposal, ProposedMove } from './peripheralPolicy.js';

// Old clients only understand and consent to translations.
export function planPeripherals(scene: Scene, solve = solvePeripherals) {
  return checkedProposal(scene, solve);
}

type Orientations = Map<string,Turn>;
const turns:Turn[] = [90,180,270];
function faceAnchor(c:Body,p:Peripheral,anchor:Body) {
  const {x,y}=anchorExit(p.target,anchor.bounds);
  return facingTurn(c,p.pin,-x,-y);
}
function better(a:Quality,b:Quality) {
  // A compact parallel bank may trade a small amount of aggregate reach,
  // never a crossing, exit or direct obstruction, for a shared branch.
  if((a.bankCostNm || b.bankCostNm) && a.blocked===b.blocked && a.crossings===b.crossings &&
    a.escapeBlocked===b.escapeBlocked && Math.abs(a.maxNm-b.maxNm)<100_000) {
    const delta=a.totalNm-b.totalNm+Math.max(-400_000,Math.min(400_000,a.bankCostNm-b.bankCostNm));
    if(Math.abs(delta)>=10_000) return delta<0;
  }
  // Ignore noise below 0.01 mm; never rotate just to save rounding error.
  for (const key of ['maxNm','totalNm','blocked','escapeBlocked','crossings','mstNm','mixedAxes','turns'] as const) {
    if (key.endsWith('Nm') && Math.abs(a[key]-b[key])<10_000) continue;
    if (a[key]!==b[key]) return a[key]<b[key];
  }
  return false;
}

// A single bounded group trial, not one greedy rotation per capacitor.
// Leave tuned supply banks and other components in their original slots.
export function alignCapBanks(scene:Scene,plan:Proposal,check:ReturnType<typeof placementPolicy>['check'],
    protectedNets:Set<string>) {
  const bodies=new Map(scene.parts.map(c=>[c.id,c]));
  const placed=plan.moves.map(m=>pose(bodies.get(m.id)!,m));
  const {flips}=capBanks(bodies.get(plan.anchor)!,placed,new Map(plan.moves.map(m=>[m.id,m])),protectedNets);
  if(!flips.size) return plan;
  let candidate:Proposal;
  try {
    candidate=check(()=>plan.moves.map(m=>{
      if(!flips.has(m.id) || !canTurnCap(bodies.get(m.id)!)) return m;
      const turn=(((m.turn??0)+180)%360 || undefined) as Turn|undefined;
      return {...m,turn};
    }));
  } catch(error) {
    if(error instanceof PlacementConflict) return plan;
    throw error;
  }
  const a=measure(scene,plan),b=measure(scene,candidate);
  return b.bankCostNm<a.bankCostNm && b.crossings<=a.crossings && b.escapeBlocked<=a.escapeBlocked &&
    b.totalNm<=a.totalNm && b.maxNm<=a.maxNm ? candidate : plan;
}

// Repair a reversed pair on the same edge after pose selection. The original
// footprint grid is per component, so even identical packages need rechecking.
export function uncrossPeripherals(scene:Scene, plan:Proposal, toggled?:string[],limit=16) {
  const bodies=new Map(scene.parts.map(c=>[c.id,c]));
  const anchor=bodies.get(plan.anchor)!;
  const {check}=placementPolicy(scene,toggled);
  function exit(m:ProposedMove) {
    const c=bodies.get(m.id)!;
    const target=anchor.pins.find(p=>p.number===m.target && p.net===m.net)!;
    const pin=movePoint(c.pins.find(p=>p.number===m.pin && p.net===m.net)!,c,m);
    const {x,y}=anchorExit(target,anchor.bounds);
    return {c,m,target,pin,x,y};
  }
  type Exit=ReturnType<typeof exit>;
  const crossed=(a:Exit,b:Exit)=>a.m.net!==b.m.net && properCross(a.pin,a.target,b.pin,b.target);
  function counts(lines:Exit[]) {
    const result=lines.map(()=>0);
    for (let i=0;i<lines.length;i++) for(let j=0;j<i;j++) {
      if (crossed(lines[i],lines[j])) { result[i]++; result[j]++; }
    }
    return result;
  }
  const snap=(delta:number)=>Math.round(delta/GRID)*GRID;
  function swap(a:Exit,b:Exit) {
    const turn=(b.c.rotation+(b.m.turn??0)-a.c.rotation+360)%360;
    return {id:a.c.id, dxNm:snap(b.c.xNm+b.m.dxNm-a.c.xNm), dyNm:snap(b.c.yNm+b.m.dyNm-a.c.yNm),
      ...(turn ? {turn:turn as Turn} : {})};
  }
  let result=plan, quality=measure(scene,plan), attempts=0;
  let exits=plan.moves.map(exit), currentCounts=counts(exits);
  for (let i=0;i<exits.length;i++) for(let j=i+1;j<exits.length;j++) {
    if (!quality.crossings || attempts>=limit) return result;
    const a=exits[i], b=exits[j];
    if (a.x!==b.x || a.y!==b.y || !crossed(a,b) || !canTurn(a.c) || !canTurn(b.c)) continue;
    attempts++;
    let candidate:Proposal;
    try {
      candidate=check(()=>result.moves.map((m,k)=>k===i?swap(a,b):k===j?swap(b,a):m));
    } catch (error) {
      if (error instanceof PlacementConflict) continue;
      throw error;
    }
    const next=candidate.moves.map(exit), nextCounts=counts(next);
    // Crossing partners can switch when two slots trade places. No individual
    // direct link may gain crossings, including links outside the swapped pair.
    if (crossed(next[i],next[j]) || nextCounts.some((n,k)=>n>currentCounts[k])) continue;
    const q=measure(scene,candidate);
    if (q.crossings>=quality.crossings || q.maxNm>quality.maxNm || q.totalNm>quality.totalNm ||
        q.blocked>quality.blocked || q.escapeBlocked>quality.escapeBlocked || q.mstNm>quality.mstNm) continue;
    result=candidate; quality=q; exits=next; currentCounts=nextCounts;
  }
  return result;
}

type PairedResult=ReturnType<typeof planPairs> & {score:Quality};
const standard={poses:17,refits:24,retry:8,uncross:16};
const expanded={poses:49,refits:40,retry:16,uncross:16};
const dense={poses:expanded.poses*5,refits:expanded.refits*5,retry:expanded.retry*5,uncross:expanded.uncross*5};

// Once the single-part sweep runs out, try nearby pads together. Visit each
// rank across the whole edge before spending another slot on the same pair.
function* neighbourAngles(anchor:Body,parts:Peripheral[],seed:Proposal,rounded:Set<string>) {
  const options=parts.map(p=>{
    const {x,y}=anchorExit(p.target,anchor.bounds);
    const current=seed.moves.find(m=>m.id===p.id)?.turn??0;
    const alternatives=(rounded.has(p.id)?[180]:[180,90,270]).map(d=>(current+d)%360);
    return {id:p.id,x,y,t:p.target,alternatives};
  });
  const pairs=options.flatMap((a,i)=>options.slice(i+1).flatMap(b=>{
    if(a.x!==b.x || a.y!==b.y) return [];
    const distance=Math.hypot(a.t.xNm-b.t.xNm,a.t.yNm-b.t.yNm);
    const rotations=a.alternatives.flatMap(x=>b.alternatives.map(y=>[x,y]));
    return [{a,b,distance,rotations}];
  })).sort((a,b)=>a.distance-b.distance);
  const initial:Orientations=new Map();
  for(const m of seed.moves) if(m.turn) initial.set(m.id,m.turn);
  for(let rank=0;rank<9;rank++) for(const {a,b,rotations} of pairs) {
    if(!rotations[rank]) continue;
    const trial=new Map(initial);
    const [x,y]=rotations[rank];
    if(x) trial.set(a.id,x as Turn); else trial.delete(a.id);
    if(y) trial.set(b.id,y as Turn); else trial.delete(b.id);
    yield trial;
  }
}

type Finalist=Pick<PairedResult,'best'|'channels'|'unresolved'|'score'|'reserved'> & {
  priorities:ReturnType<typeof fitBypasses>['priorities'];
  feeds:ReturnType<typeof fitFeeds>['feeds'];
};
function keepsChannels(a:Finalist['channels'],b:Finalist['channels']) {
  return a.every(c=>b.some(d=>c.lanes.every((l,i)=>l.ref===d.lanes[i]?.ref)));
}
// Compare fully evaluated layouts. A shorter pose seed by itself cannot
// displace a working layout. Ties stay with the first, cheaper result.
type Reviewed=Omit<Finalist,'reserved'>;
export function preferExpanded(a:Reviewed,b:Reviewed,guideGain=false) {
  const p=a.score,q=b.score;
  if(q.crossings>p.crossings || q.blocked>p.blocked || q.escapeBlocked>p.escapeBlocked ||
    !a.best.moves.every(m=>b.best.moves.some(n=>n.id===m.id)) ||
    !keepsChannels(a.channels,b.channels) || b.unresolved.length>a.unresolved.length ||
    a.priorities.some(c=>c.met && !b.priorities.some(d=>d.ref===c.ref && d.met)) ||
    a.feeds.some(f=>f.side && !b.feeds.some(g=>g.ref===f.ref && g.pin===f.pin && g.side &&
      (f.side!==f.preferred || g.side===f.preferred)))) return false;
  const gained=q.count>p.count || b.channels.length>a.channels.length ||
    b.priorities.filter(c=>c.met).length>a.priorities.filter(c=>c.met).length ||
    b.feeds.filter(f=>f.side).length>a.feeds.filter(f=>f.side).length;
  // Only trade aggregate reach for a newly placed part or functional gain.
  if(gained) return true;
  if(guideGain) return q.totalNm<=p.totalNm+1_500_000 && q.maxNm<=p.maxNm+500_000;
  if(q.totalNm>p.totalNm) return false;
  return q.crossings<p.crossings || q.blocked<p.blocked || q.escapeBlocked<p.escapeBlocked ||
    (q.maxNm<=p.maxNm && better(q,p));
}
export function preferChannels(a:PairedResult,b:PairedResult) {
  return b.channels.length>a.channels.length &&
    keepsChannels(a.channels,b.channels) &&
    a.best.moves.length===b.best.moves.length && a.best.moves.every(m=>b.best.moves.some(n=>n.id===m.id)) &&
    b.score.crossings<=a.score.crossings && b.score.blocked<=a.score.blocked &&
    b.score.escapeBlocked<=a.score.escapeBlocked;
}

// Search over *input poses*, reusing the bounded translation solver. Policy
// reconstructs each result independently against the original, unrotated scene.
export function preparePeripherals(scene: Scene, toggled?: string[], previous?:Proposal) {
  const {check,scope,anchor}=placementPolicy(scene,toggled);
  const bodies=new Map(scene.parts.map(c=>[c.id,c]));
  const eligible:string[]=[], roundedCaps:string[]=[], radial:Orientations=new Map();
  const rotatable:Peripheral[]=[];
  let activeCount=0;
  const base=check(problem=>{
    activeCount=problem.parts.length;
    for(const p of problem.parts) {
      const c=bodies.get(p.id)!;
      if (!canTurn(c)) {
        if (canTurnCap(c)) { roundedCaps.push(p.id);rotatable.push(p); }
        continue;
      }
      eligible.push(p.id);
      rotatable.push(p);
      const turn=faceAnchor(c,p,anchor);
      if (turn) radial.set(p.id,turn);
    }
    return solvePeripherals(problem);
  });
  let best=base;
  const initial=measure(scene,base);
  let score=initial;
  const seen=new Set<string>(['[]']);
  const shortlist:{plan:Proposal;quality:Quality}[]=[];
  let denseBaseline:Quality|undefined;
  function consider(angles:Orientations) {
    const key=JSON.stringify([...angles].sort(([a],[b])=>a<b?-1:a>b?1:0));
    if (seen.has(key)) return;
    seen.add(key);
    const candidate=check(problem=>{
      const parts=problem.parts.map(p=>{
        const turn=angles.get(p.id);
        if (!turn) return p;
        const c=bodies.get(p.id)!, m={turn,dxNm:0,dyNm:0};
        return {...p,bounds:moveBox(p.bounds,c,m),pin:movePoint(p.pin,c,m)};
      });
      const done=solvePeripherals({...problem,parts});
      return done.flatMap(v=>{
        const turn=angles.get(v.id);
        if (!turn) return [v];
        // Solver tests shortening relative to its rotated input. Also compare
        // to the actual pre-rotation distance, including near-edge cases.
        const p=problem.parts.find(p=>p.id===v.id)!;
        const q=movePoint(p.pin,bodies.get(v.id)!,{...v,turn});
        const t=p.target;
        return Math.hypot(q.xNm-t.xNm,q.yNm-t.yNm)<Math.hypot(p.pin.xNm-t.xNm,p.pin.yNm-t.yNm)?[{...v,turn}]:[];
      });
    });
    if (base.moves.some(m=>!candidate.moves.some(v=>v.id===m.id))) return;
    const q=measure(scene,candidate);
    if(denseBaseline && q.count>=denseBaseline.count && q.blocked<=denseBaseline.blocked &&
      q.crossings<=denseBaseline.crossings && q.escapeBlocked<=denseBaseline.escapeBlocked) {
      shortlist.push({plan:candidate,quality:q});
    }
    // Never trade reach, direct access or crossings for a prettier row.
    if ((initial.count>0 && q.maxNm>initial.maxNm) || q.blocked>initial.blocked || q.crossings>initial.crossings) return;
    if (q.count===initial.count && (q.totalNm>initial.totalNm || q.escapeBlocked>initial.escapeBlocked)) return;
    if (q.count>score.count || q.count===score.count && better(q,score)) { best=candidate; score=q; }
  }
  consider(radial);
  for (const turn of turns) consider(new Map(eligible.map(id=>[id,turn])));
  // Resume the exact same sequence rather than rescanning earlier poses.
  const variants=eligible.flatMap(id=>[undefined,...turns].map(turn=>({id,turn})));
  // Keep the first pose seeds intact. Use spare slots, or reserve the
  // end of the expanded budget, for half turns of rounded capacitors.
  const halfTurns=roundedCaps.map(id=>({id,turn:180 as const}));
  let cursor=0;
  function advance(limit:number) {
    while((cursor<variants.length || halfTurns.length) && seen.size<limit) {
      const reserve=limit===expanded.poses && limit-seen.size<=halfTurns.length;
      const {id,turn}=reserve || cursor===variants.length ? halfTurns.shift()! : variants[cursor++];
      const trial:Orientations=new Map();
      for (const m of best.moves) if (m.turn && m.id!==id) trial.set(m.id,m.turn);
      if (turn) trial.set(id,turn);
      consider(trial);
    }
  }
  const contacts=nonDnpContacts(scene.parts);
  const shifted=previous && scope && reflow(scene,previous,anchor,check);
  function pairSeed(seed:Proposal,refits:number):PairedResult {
    const paired=planPairs(scene,seed,toggled,contacts,refits);
    const oriented=orientSeries(scene,paired.best,toggled,paired.channels,contacts);
    return {...paired,best:oriented,score:oriented===best?score:measure(scene,oriented)};
  }
  function arrange(limits:typeof standard,source=best,quality=score) {
    const seed=quality.crossings?uncrossPeripherals(scene,source,toggled,limits.uncross):source;
    let result=pairSeed(seed,limits.refits);
    if(result.unresolved.length && base!==seed && base.moves.length===seed.moves.length) {
      const alternative=pairSeed(base,limits.retry);
      if(preferChannels(result,alternative)) result=alternative;
    }
    return result;
  }
  advance(standard.poses);
  const checkpoint=best;
  const first=arrange(standard);
  const stable=previous && scope && extendPairs(scene,previous,first.best,contacts,check);
  const incumbent=stable??first;
  const request=priorityRequest(scene,incumbent.best,contacts,incumbent.channels,incumbent.unresolved);
  request.ports=initialFeedSides(scene,incumbent.best,incumbent.reserved,request.ports);
  let challenger:PairedResult|undefined;
  const crowded=first.score.blocked || first.score.escapeBlocked || first.score.crossings ||
    first.best.moves.length<activeCount;
  if(!stable && (first.unresolved.length || (seen.size===standard.poses && crowded))) {
    advance(expanded.poses);
    if(best!==checkpoint || first.unresolved.length) challenger=arrange(expanded);
  }
  // Freeze the previous 49-pose result before searching compound rotations.
  // No extra pass for an already stable incremental placement or a clear row.
  const deep:PairedResult[]=[];
  if(!stable && activeCount>=8 && (crowded || first.unresolved.length ||
    routeGuides(scene,first.best,first).some(r=>r.reason))) {
    const previousSeed=best, max=score.maxNm;
    denseBaseline=score;
    advance(dense.poses);
    for(const angles of neighbourAngles(anchor,rotatable,previousSeed,new Set(roundedCaps))) {
      if(seen.size>=dense.poses) break;
      consider(angles);
    }
    shortlist.sort(({quality:a},{quality:b})=>b.count-a.count || Number(a.maxNm>max)-Number(b.maxNm>max) ||
      a.crossings-b.crossings ||
      a.escapeBlocked-b.escapeBlocked || a.blocked-b.blocked || a.maxNm-b.maxNm || a.totalNm-b.totalNm);
    const primary=shortlist[0];
    if(primary) deep.push(arrange(dense,primary.plan,primary.quality));
    else if(first.unresolved.length) deep.push(arrange(dense));
    // Only the top seed gets the full pair budget. Also try the compact
    // winner and a small topology shortlist without re-running every pose.
    if(best!==previousSeed && best!==primary?.plan && (primary || !first.unresolved.length))
      deep.push(arrange(standard));
    if(!first.channels.length && !first.unresolved.length)
      for(const entry of shortlist.slice(1,4)) if(entry.plan!==best)
        deep.push(arrange(standard,entry.plan,entry.quality));
  }
  function complete(result:PairedResult,local:typeof request,advice?:PriorityAdvice):Finalist {
    const {channels,unresolved,reserved}=result;
    const fit=fitBypasses(scene,result.best,check,reserved,local,advice);
    const supply=fitFeeds(scene,fit.best,check,reserved,local.ports,fit.priorities,advice);
    return {...supply,priorities:fit.priorities,channels,unresolved,reserved,
      score:supply.best===result.best?result.score:measure(scene,supply.best)};
  }
  function finish(raw?:unknown) {
    const advice=validateAdvice(request,raw);
    const original=complete(incumbent,request,advice);
    function finalize(candidate:Finalist) {
      let initialRoutes=routeGuides(scene,candidate.best,candidate);
      if(!stable) {
        const protectedRefs=new Set([...candidate.priorities,...candidate.feeds].map(p=>p.ref));
        const protectedNets=new Set(candidate.best.moves.filter(m=>protectedRefs.has(m.ref)).map(m=>m.net));
        const aligned=alignCapBanks(scene,candidate.best,check,protectedNets);
        if(aligned!==candidate.best) {
          const routes=routeGuides(scene,aligned,candidate);
          if(preservesGuides(initialRoutes,routes)) {
            candidate={...candidate,best:aligned,score:measure(scene,aligned)};
            initialRoutes=routes;
          }
        }
      }
      const {reserved,...selected}=candidate;
      const relief=!stable && candidate.best.moves.some(m=>/^C\d+$/i.test(m.ref))
        ? relieveExit(scene,candidate.best,check,reserved,candidate.feeds,candidate.priorities,candidate.channels) : undefined;
      if(relief) {
        const routes=routeGuides(scene,relief.best,candidate);
        if(preservesExits(initialRoutes,routes) &&
          routes.filter(r=>r.reason).length<=initialRoutes.filter(r=>r.reason).length)
          return {result:{...selected,...relief},routes};
      }
      return {result:{...selected,relief:undefined},routes:initialRoutes};
    }
    let winner=finalize(original),improved=false;
    if(challenger) {
      const local=priorityRequest(scene,challenger.best,contacts,challenger.channels,challenger.unresolved);
      const checked=validateAdvice(local,advice);
      // Only compare candidates that can honour the same approved advice.
      if(!advice || checked) {
        const extra=complete(challenger,local,checked);
        if(preferExpanded(original,extra)) {
          // Adding a series part changes the escape net. Only compare the
          // same terminals when both finalists have the same membership.
          const alternative=finalize(extra);
          if(extra.best.moves.length!==original.best.moves.length || preservesExits(winner.routes,alternative.routes)) {
            winner=alternative;improved=true;
          }
        }
      }
    }
    for(const candidate of deep) {
      const local=priorityRequest(scene,candidate.best,contacts,candidate.channels,candidate.unresolved);
      const checked=validateAdvice(local,advice);
      if(advice && !checked) continue;
      const alternative=finalize(complete(candidate,local,checked));
      if(!preservesGuides(winner.routes,alternative.routes)) continue;
      const a=winner.result,b=alternative.result;
      const solved=(routes:RouteGuide[])=>routes.filter(r=>!r.reason).length;
      const gain=solved(alternative.routes)>solved(winner.routes);
      if(!gain && b.score.count===a.score.count && b.score.maxNm>a.score.maxNm) continue;
      if(preferExpanded(a,b,gain)) {winner=alternative;improved=true;}
    }
    if(shifted && winner.result.best.moves.every(m=>shifted.moves.some(s=>s.id===m.id))) {
      const prior=winner.result;
      const {routes,...details}=openReflowGaps(scene,shifted,check,prior.priorities,prior.feeds);
      const {score}=details;
      const missing=(rs:RouteGuide[])=>rs.filter(r=>r.reason).length;
      const safe=keepsChannels(prior.channels,details.channels) &&
        details.unresolved.length<=prior.unresolved.length && score.crossings<=prior.score.crossings &&
        prior.priorities.every(p=>!p.met || details.priorities.some(q=>q.ref===p.ref && q.met)) &&
        prior.feeds.every(f=>!f.preferred || f.preferred!==f.side ||
          details.feeds.some(g=>g.ref===f.ref && g.side===f.preferred));
      if(safe && (missing(routes)<missing(winner.routes) ||
        (preservesGuides(winner.routes,routes) && score.escapeBlocked<=prior.score.escapeBlocked &&
          score.blocked<=prior.score.blocked))) {
        winner={result:{...details,relief:undefined},routes};
      }
    }
    return {base,...winner.result,initial,trials:seen.size,improved,
      ...(scope ? {scope:signalGroups(scene,bodies.get(best.anchor)!,scope,contacts)} : {})};
  }
  return {request,finish};
}

export function comparePeripherals(scene:Scene,toggled?:string[],previous?:Proposal,advice?:unknown) {
  return preparePeripherals(scene,toggled,previous).finish(advice);
}
