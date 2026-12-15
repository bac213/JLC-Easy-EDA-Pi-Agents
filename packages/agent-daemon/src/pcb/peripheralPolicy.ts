import { peripheralScope } from './peripheralScope.js';
import { placementBox } from './assembly.js';
import { canTurn, canTurnCap, moveBox, movePoint, type Motion } from './pose.js';
import { clear, contains, EDGE, expand, GAP, GRID, REACH, requireState,
  type Scene, type VerifiedDecoupling } from './scene.js';
import type { Peripheral, PlacementProblem, Translation } from './peripheralTypes.js';

export type Placement = Translation & Motion;
export type ProposedMove = Placement & { ref: string; net: string; pin: string; target: string };
export type Proposal = { anchor: string; moves: ProposedMove[]; skipped: { ref: string; reason: string }[]; assembly?:Scene['assembly']; decoupling?:VerifiedDecoupling[] };
export class PlacementConflict extends Error {}
export { common } from './peripheralScope.js';

export function placementPolicy(scene: Scene, toggled?: string[]) {
  const {anchor,skipped,active,scope,decoupling} = peripheralScope(scene,toggled);
  const labels = new Map<string, Pick<ProposedMove, 'ref' | 'net' | 'pin' | 'target'>>();
  const parts: Peripheral[] = [];
  for (const {body:c,pin,target} of active) {
    parts.push({id:c.id,bounds:placementBox(scene,c),pin,target});
    labels.set(c.id,{ref:c.ref,net:pin.net,pin:pin.number,target:target.number});
  }
  const usable = expand(scene.board, -EDGE);
  requireState(usable.minXNm < usable.maxXNm && usable.minYNm < usable.maxYNm, '板框过小');
  const obstacles = [...scene.parts.filter(c => c !== anchor && !labels.has(c.id)).map(c=>c.bounds),
    ...scene.obstacles.map(o=>o.bounds)].filter(b => !clear(b, usable, GAP));
  const problem: PlacementProblem = { parts, anchor: placementBox(scene,anchor), usable, obstacles,
    gridNm: GRID, gapNm: GAP, maxReachNm: REACH };
  // All pose trials share the same graph, never the mutable solver input.
  // A pose requested by a human or suggested by the Agent is not a solver
  // candidate. Rebuild ownership and geometry, never rank the user's intent.
  const checkEdits = (motions: Placement[]) => validate(scene,anchor.id,problem,new Map(labels),skipped.slice(),motions,decoupling);
  const check = (solve: Solver) => {
    const motions=problem.parts.length ? solve(JSON.parse(JSON.stringify(problem))) : [];
    const plan=checkEdits(motions);
    for(const m of plan.moves) {
      const c=parts.find(p=>p.id===m.id)!;
      const body=scene.parts.find(p=>p.id===m.id)!;
      const pin=movePoint(c.pin,body,m);
      const length=Math.hypot(c.target.xNm-pin.xNm,c.target.yNm-pin.yNm);
      if(length>REACH || length>=Math.hypot(c.target.xNm-c.pin.xNm,c.target.yNm-c.pin.yNm))
        throw new PlacementConflict('自动候选未通过引脚距离复核');
    }
    return plan;
  };
  return {check,checkEdits,scope,anchor};
}

type Solver = (input: PlacementProblem) => Placement[];
export function checkedProposal(scene: Scene, solve: Solver, toggled?: string[]): Proposal {
  return placementPolicy(scene,toggled).check(solve);
}

// Independently check every original body, not just the solver's shortlist.
function validate(scene: Scene, anchor: string, problem: PlacementProblem,
    labels: Map<string, Pick<ProposedMove, 'ref' | 'net' | 'pin' | 'target'>>, skipped: Proposal['skipped'], translations: Placement[], decoupling: VerifiedDecoupling[]): Proposal {
  const moves: ProposedMove[] = [];
  // A staging location has no assembly zone. Reserve its solid as before,
  // then add the rotated envelope at the proposed slot.
  const blocked = scene.parts.map(b => b.id===anchor ? placementBox(scene,b) : b.bounds);
  for (const motion of translations) {
    const { id, dxNm, dyNm, turn } = motion;
    const c = problem.parts.find(p => p.id === id), label = labels.get(id);
    requireState(c && label && [dxNm, dyNm].every(n => Number.isSafeInteger(n) && n % GRID === 0), '非法或重复位移');
    const body = scene.parts.find(p => p.id === id)!;
    requireState(turn === undefined || ([90,180,270].includes(turn) && (canTurn(body) || canTurnCap(body))), '未授权的旋转或封装姿态');
    const envelope = moveBox(c.bounds,body,motion);
    const bounds = moveBox(body.bounds, body, motion);
    if(!blocked.every(b=>clear(b,envelope,GAP))) throw new PlacementConflict('候选未通过占用或装配留空复核');
    if(!contains(problem.usable,bounds)) throw new PlacementConflict('候选超出可用板框或板边间距不足');
    if(!scene.obstacles.every(o=>clear(o.bounds,bounds,GAP))) throw new PlacementConflict('候选与铜线或独立障碍间距不足');
    blocked.push(envelope);
    labels.delete(id);
    moves.push({ id, dxNm, dyNm, ...(turn ? { turn } : {}), ...label });
  }
  for (const [id, {ref}] of labels) {
    const prefix = scene.parts.find(c=>c.id===id)?.addIntoBom === false ? 'DNP（不加入 BOM） · ' : '';
    skipped.push({ref, reason: prefix + '近引脚范围内未找到安全位置'});
  }
  return { anchor, moves, skipped, ...(scene.assembly?.length?{assembly:scene.assembly}:{}), ...(decoupling.length?{decoupling}:{}) };
}
