import type { Body, Scene } from './scene.js';
import { checkedProposal, placementPolicy } from './peripheralPolicy.js';
import { solvePeripherals } from './peripheralSolver.js';
import type { PlacementProblem, Peripheral } from './peripheralTypes.js';
import { canTurn, moveBox, movePoint, type Turn } from './pose.js';
import { anchorExit, measure, type Quality } from './placementQuality.js';
export type { Proposal, ProposedMove } from './peripheralPolicy.js';

// Old clients only understand and consent to translations.
export function planPeripherals(scene: Scene, solve = solvePeripherals) {
  return checkedProposal(scene, solve);
}

type Orientations = Map<string,Turn>;
const turns:Turn[] = [90,180,270];
function faceAnchor(c:Body,p:Peripheral,{anchor:b}:PlacementProblem) {
  const {x,y}=anchorExit(p.target,b);
  return turns.find(turn=>{
    const q=movePoint(p.pin,c,{turn,dxNm:0,dyNm:0});
    return Math.sign(q.xNm-c.xNm)===-x && Math.sign(q.yNm-c.yNm)===-y;
  });
}
function better(a:Quality,b:Quality) {
  // Ignore noise below 0.01 mm; never rotate just to save rounding error.
  for (const key of ['maxNm','totalNm','blocked','escapeBlocked','crossings','mstNm','mixedAxes','turns'] as const) {
    if (key.endsWith('Nm') && Math.abs(a[key]-b[key])<10_000) continue;
    if (a[key]!==b[key]) return a[key]<b[key];
  }
  return false;
}

// Search over *input poses*, reusing the bounded translation solver. Policy
// reconstructs each result independently against the original, unrotated scene.
export function comparePeripherals(scene: Scene, toggled?: string[]) {
  const {check,scope}=placementPolicy(scene,toggled);
  const bodies=new Map(scene.parts.map(c=>[c.id,c]));
  const eligible:string[]=[], radial:Orientations=new Map();
  const base=check(problem=>{
    for(const p of problem.parts) {
      const c=bodies.get(p.id)!;
      if (!canTurn(c)) continue;
      eligible.push(p.id);
      const turn=faceAnchor(c,p,problem);
      if (turn) radial.set(p.id,turn);
    }
    return solvePeripherals(problem);
  });
  let best=base;
  const initial=measure(scene,base);
  let score=initial;
  const seen=new Set<string>(['[]']);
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
    // Never trade reach, direct access or crossings for a prettier row.
    if ((initial.count>0 && q.maxNm>initial.maxNm) || q.blocked>initial.blocked || q.crossings>initial.crossings) return;
    if (q.count===initial.count && (q.totalNm>initial.totalNm || q.escapeBlocked>initial.escapeBlocked)) return;
    if (q.count>score.count || q.count===score.count && better(q,score)) { best=candidate; score=q; }
  }
  consider(radial);
  for (const turn of turns) consider(new Map(eligible.map(id=>[id,turn])));
  // Limited local alternatives, never a 4^N search or a wall-clock cutoff.
  for (const id of eligible) {
    for (const turn of [undefined,...turns]) {
      if (seen.size>=17) break;
      const trial:Orientations=new Map();
      for (const m of best.moves) if (m.turn && m.id!==id) trial.set(m.id,m.turn);
      if (turn) trial.set(id,turn);
      consider(trial);
    }
  }
  return {base,best,initial,score,trials:seen.size,...(scope ? {scope} : {})};
}
