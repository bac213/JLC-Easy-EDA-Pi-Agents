import { peripheralScope } from './peripheralScope.js';
import { canTurn, moveBox, movePoint, type Motion } from './pose.js';
import { clear, contains, EDGE, expand, GAP, GRID, REACH, requireState,
  type Scene } from './scene.js';
import type { Peripheral, PlacementProblem, Translation } from './peripheralTypes.js';

export type Placement = Translation & Motion;
export type ProposedMove = Placement & { ref: string; net: string; pin: string; target: string };
export type Proposal = { anchor: string; moves: ProposedMove[]; skipped: { ref: string; reason: string }[] };
export { common } from './peripheralScope.js';

export function placementPolicy(scene: Scene, toggled?: string[]) {
  const {anchor,skipped,active,scope} = peripheralScope(scene,toggled);
  const labels = new Map<string, Pick<ProposedMove, 'ref' | 'net' | 'pin' | 'target'>>();
  const parts: Peripheral[] = [];
  for (const {body:c,pin,target} of active) {
    parts.push({id:c.id,bounds:c.bounds,pin,target});
    labels.set(c.id,{ref:c.ref,net:pin.net,pin:pin.number,target:target.number});
  }
  const usable = expand(scene.board, -EDGE);
  requireState(usable.minXNm < usable.maxXNm && usable.minYNm < usable.maxYNm, '板框过小');
  const obstacles = [...scene.parts.filter(c => c !== anchor && !labels.has(c.id)), ...scene.obstacles]
    .map(c => c.bounds).filter(b => !clear(b, usable, GAP));
  const problem: PlacementProblem = { parts, anchor: anchor.bounds, usable, obstacles,
    gridNm: GRID, gapNm: GAP, maxReachNm: REACH };
  // All pose trials share the same graph, never the mutable solver input.
  const check = (solve: Solver) => validate(scene,anchor.id,problem,new Map(labels),skipped.slice(),solve);
  return {check,scope};
}

type Solver = (input: PlacementProblem) => Placement[];
export function checkedProposal(scene: Scene, solve: Solver, toggled?: string[]): Proposal {
  return placementPolicy(scene,toggled).check(solve);
}

// Independently check every original body, not just the solver's shortlist.
function validate(scene: Scene, anchor: string, problem: PlacementProblem,
    labels: Map<string, Pick<ProposedMove, 'ref' | 'net' | 'pin' | 'target'>>, skipped: Proposal['skipped'], solve: Solver): Proposal {
  const translations = problem.parts.length ? solve(JSON.parse(JSON.stringify(problem))) : [];
  const moves: ProposedMove[] = [];
  const blocked = [...scene.parts, ...scene.obstacles].map(b => b.bounds);
  for (const motion of translations) {
    const { id, dxNm, dyNm, turn } = motion;
    const c = problem.parts.find(p => p.id === id), label = labels.get(id);
    requireState(c && label && [dxNm, dyNm].every(n => Number.isSafeInteger(n) && n % GRID === 0), '非法或重复位移');
    const body = scene.parts.find(p => p.id === id)!;
    requireState(turn === undefined || ([90,180,270].includes(turn) && canTurn(body)), '未授权的旋转或封装姿态');
    const bounds = moveBox(c.bounds, body, motion), pin = movePoint(c.pin, body, motion);
    const dx = c.target.xNm - c.pin.xNm, dy = c.target.yNm - c.pin.yNm;
    const length = Math.hypot(c.target.xNm - pin.xNm, c.target.yNm - pin.yNm);
    requireState(contains(problem.usable, bounds) && blocked.every(b => clear(b, bounds, GAP)) &&
      length <= REACH && length < Math.hypot(dx, dy), '候选未通过边距、占用或引脚距离复核');
    blocked.push(bounds);
    labels.delete(id);
    moves.push({ id, dxNm, dyNm, ...(turn ? { turn } : {}), ...label });
  }
  for (const { ref } of labels.values()) skipped.push({ ref, reason: '近引脚范围内未找到安全位置' });
  return { anchor, moves, skipped };
}
