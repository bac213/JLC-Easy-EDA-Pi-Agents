import {
  passiveArrayScope,
  peripheralScope,
  scopeSceneToWorkOrder,
  workOrderRegionBoundsNm,
} from './peripheralScope.js';
import { boxInsideBoardPolygonNm } from './boardGeometry.js';
import { placementBox } from './assembly.js';
import { canTurn, canTurnCap, moveBox, movePoint, pose, type Motion } from './pose.js';
import { clear, contains, EDGE, expand, GAP, GRID, REACH, requireState,
  type Scene, type VerifiedDecoupling } from './scene.js';
import type { BoundsNm } from './padBounds.js';
import type { Peripheral, PlacementProblem, Translation } from './peripheralTypes.js';
import { normalizeRef, type ModuleWorkOrder } from './macroWorkOrder.js';

export type Placement = Translation & Motion;
export type ProposedMove = Placement & { ref: string; net: string; pin: string; target: string };
export type Proposal = { anchor: string; moves: ProposedMove[]; skipped: { ref: string; reason: string }[]; assembly?:Scene['assembly']; decoupling?:VerifiedDecoupling[] };
export class PlacementConflict extends Error {}
export { common } from './peripheralScope.js';

export interface PassiveArrayGeometrySummary {
  ok: boolean;
  moduleId: string;
  expectedActiveCount: number;
  placedActiveCount: number;
  collisionCount: number;
  clearanceViolationCount: number;
  outOfBoundsCount: number;
  toroidOrthogonalAllPass: boolean;
  minClearanceMm: number;
}

export interface PassiveArrayTicketMeta {
  workOrder: ModuleWorkOrder;
  stamp: string;
  fixedRefs: string[];
  geometrySummary: PassiveArrayGeometrySummary;
}

function intersectBounds(a: BoundsNm, b: BoundsNm): BoundsNm {
  return {
    minXNm: Math.max(a.minXNm, b.minXNm),
    minYNm: Math.max(a.minYNm, b.minYNm),
    maxXNm: Math.min(a.maxXNm, b.maxXNm),
    maxYNm: Math.min(a.maxYNm, b.maxYNm),
  };
}

/**
 * Hard work-order boundary & scope verifier for ANY local proposal (`ic_star`, `power_loop`, `passive_array`, `hybrid_bank`) (P1-06).
 * Verifies every moved ref belongs to `workOrder.refs`, is NOT DNP, is NOT fixed, and its FULL ROTATED bounding box
 * stays strictly inside both `workOrder.regionBox` and `scene.board`.
 */
function fitsSceneBoardPolygon(scene: Scene, bounds: BoundsNm, edgeMarginNm: number): boolean {
  if (!scene.boardPolygon || scene.boardPolygon.length < 3 || scene.boardOutlineKind === 'rect') {
    return true;
  }
  return boxInsideBoardPolygonNm(bounds, scene.boardPolygon, scene.boardHoles ?? [], edgeMarginNm);
}

export function validateProposalAgainstWorkOrder(
  scene: Scene,
  plan: Proposal,
  workOrder: ModuleWorkOrder,
): void {
  const regionBoundsNm = workOrderRegionBoundsNm(workOrder);
  requireState(contains(scene.board, regionBoundsNm), `工单 ${workOrder.moduleId} 的 regionBox 越出画布板框`);
  const activeRefSet = new Set((workOrder.refs ?? []).map(normalizeRef).filter(Boolean));
  const dnpRefSet = new Set((workOrder.dnpRefs ?? []).map(normalizeRef).filter(Boolean));
  requireState(activeRefSet.size > 0, `工单 ${workOrder.moduleId} 的 refs 白名单为空`);

  const byId = new Map(scene.parts.map((p) => [p.id, p]));
  const seenIds = new Set<string>();
  for (const move of plan.moves) {
    requireState(!seenIds.has(move.id), `方案包含重复移动器件 id=${move.id}`);
    seenIds.add(move.id);
    const body = byId.get(move.id);
    requireState(body, `方案引用了画布中不存在的器件 ${move.ref}`);
    const nr = normalizeRef(body.ref);
    requireState(activeRefSet.has(nr), `工单越界拦截：位号 ${body.ref} 不在工单 ${workOrder.moduleId}.refs 白名单内`);
    requireState(
      !dnpRefSet.has(nr) && body.addIntoBom !== false,
      `工单越界拦截：DNP 位号 ${body.ref} 禁止参与移动`,
    );
    requireState(!body.fixed, `工单越界拦截：固定器件 ${body.ref} 禁止移动`);
    const movedBounds = moveBox(body.bounds, body, move);
    if (!contains(regionBoundsNm, movedBounds)) {
      throw new PlacementConflict(
        `工单越界拦截：器件 ${body.ref} 旋转后包围框超出模块 ${workOrder.moduleId} 的 regionBox`,
      );
    }
    if (!contains(scene.board, movedBounds) || !fitsSceneBoardPolygon(scene, movedBounds, 0)) {
      throw new PlacementConflict(`工单越界拦截：器件 ${body.ref} 旋转后包围框超出板框`);
    }
  }
}

/**
 * Symmetrically verify and apply a single virtual anchor pre-placement move onto a real Scene
 * for both daemon `confirm` and EasyEDA browser `apply` / `applyCombined` (Plan A).
 * Enforces workOrder whitelist, DNP/fixed protection, GRID alignment, regionBox/boardUsable bounds,
 * and zero collision against all other real-canvas parts and obstacles.
 */
export function verifyAndStageAnchorMove(
  scene: Scene,
  anchorMove: ProposedMove,
  workOrder: ModuleWorkOrder,
): Scene {
  validateProposalAgainstWorkOrder(
    scene,
    { anchor: anchorMove.id, moves: [anchorMove], skipped: [] },
    workOrder,
  );
  const anchor = scene.parts.find((p) => p.id === anchorMove.id);
  requireState(anchor && !anchor.fixed, `主件 ${anchorMove.ref} 不存在或已锁定，无法预落位`);
  requireState(
    Number.isSafeInteger(anchorMove.dxNm) &&
      Number.isSafeInteger(anchorMove.dyNm) &&
      anchorMove.dxNm % GRID === 0 &&
      anchorMove.dyNm % GRID === 0,
    `主件 ${anchor.ref} 预落位坐标非有效栅格整数`,
  );
  requireState(
    anchorMove.turn === undefined ||
      anchorMove.turn === 90 ||
      anchorMove.turn === 180 ||
      anchorMove.turn === 270,
    `主件 ${anchor.ref} 预落位旋转角度非法`,
  );
  const boardUsable = expand(scene.board, -EDGE);
  const regionBoundsNm = workOrderRegionBoundsNm(workOrder);
  const movedBounds = moveBox(anchor.bounds, anchor, anchorMove);
  if (!contains(regionBoundsNm, movedBounds)) {
    throw new PlacementConflict(`主件 ${anchor.ref} 预落位超出工单 ${workOrder.moduleId} regionBox`);
  }
  if (!contains(boardUsable, movedBounds) || !fitsSceneBoardPolygon(scene, movedBounds, EDGE)) {
    throw new PlacementConflict(`主件 ${anchor.ref} 预落位超出可用板框或板边间距不足`);
  }
  if (!scene.parts.every((p) => p.id === anchor.id || clear(p.bounds, movedBounds, GAP))) {
    throw new PlacementConflict(`主件 ${anchor.ref} 预落位与现有器件碰撞或净距不足`);
  }
  if (!scene.obstacles.every((o) => clear(o.bounds, movedBounds, GAP))) {
    throw new PlacementConflict(`主件 ${anchor.ref} 预落位与走线或障碍物碰撞`);
  }
  const stagedAnchor = pose(anchor, anchorMove);
  return {
    ...scene,
    parts: scene.parts.map((p) => (p.id === anchor.id ? stagedAnchor : p)),
  };
}

/**
 * Dedicated 2B `passive_array` / `hybrid_bank` placement policy used symmetrically by BOTH preview and confirm (P1-08).
 * Supports multi-IC spines (`U9/U10`), toroids/inductors, empty canvas selection, immutable fixed parts,
 * external out-of-order obstacle protection, and full rotated-bounds regionBox + clearance checks.
 */
export function passiveArrayPlacementPolicy(
  scene: Scene,
  workOrder: ModuleWorkOrder,
  expectedFixedRefs?: ReadonlyArray<string>,
) {
  const scope = passiveArrayScope(scene, workOrder, expectedFixedRefs);
  const boardUsable = expand(scene.board, -EDGE);
  requireState(boardUsable.minXNm < boardUsable.maxXNm && boardUsable.minYNm < boardUsable.maxYNm, '板框过小');

  const checkProposal = (
    plan: Proposal,
    opts: { minClearanceNm?: number } = {},
  ): Proposal => {
    const clearanceNm = Math.max(GAP, opts.minClearanceNm ?? GAP);
    validateProposalAgainstWorkOrder(scene, plan, workOrder);

    const movableIds = new Set(scope.movableParts.map((p) => p.id));
    const fixedIds = new Set(scope.fixedParts.map((p) => p.id));
    const externalBounds = [
      ...scope.externalObstacleParts.map((p) => p.bounds),
      ...scope.fixedParts.map((p) => p.bounds),
      ...scope.dnpParts.map((p) => p.bounds),
    ];

    const movedById = new Map<string, { body: (typeof scene.parts)[number]; move: ProposedMove; bounds: BoundsNm }>();
    const verifiedMoves: ProposedMove[] = [];

    for (const move of plan.moves) {
      const body = scope.partById.get(move.id);
      requireState(body && movableIds.has(move.id) && !fixedIds.has(move.id), `阵列方案包含不可移动或固定器件 ${move.ref}`);
      requireState(
        Number.isSafeInteger(move.dxNm) && Number.isSafeInteger(move.dyNm),
        `阵列方案器件 ${body.ref} 位移坐标非安全整数`,
      );
      requireState(
        move.turn === undefined || move.turn === 90 || move.turn === 180 || move.turn === 270,
        `阵列方案器件 ${body.ref} 旋转角度非法`,
      );

      const movedBounds = moveBox(body.bounds, body, move);
      if (!contains(scope.regionBoundsNm, movedBounds)) {
        throw new PlacementConflict(`阵列确认拦截：器件 ${body.ref} 旋转后越出工单 ${workOrder.moduleId} regionBox`);
      }
      if (!contains(boardUsable, movedBounds) || !fitsSceneBoardPolygon(scene, movedBounds, EDGE)) {
        throw new PlacementConflict(`阵列确认拦截：器件 ${body.ref} 超出可用板框或板边边距不足`);
      }
      if (!externalBounds.every((b) => clear(b, movedBounds, clearanceNm))) {
        throw new PlacementConflict(`阵列确认拦截：器件 ${body.ref} 与固定件或工单外障碍物发生碰撞/净距不足`);
      }
      if (!scene.obstacles.every((o) => clear(o.bounds, movedBounds, clearanceNm))) {
        throw new PlacementConflict(`阵列确认拦截：器件 ${body.ref} 与现有走线或独立障碍物净距不足`);
      }
      for (const prev of movedById.values()) {
        if (!clear(prev.bounds, movedBounds, clearanceNm)) {
          throw new PlacementConflict(
            `阵列确认拦截：器件 ${body.ref} 与阵列内器件 ${prev.body.ref} 碰撞或净距不足`,
          );
        }
      }

      movedById.set(move.id, { body, move, bounds: movedBounds });
      verifiedMoves.push({
        id: move.id,
        dxNm: move.dxNm,
        dyNm: move.dyNm,
        ...(move.turn ? { turn: move.turn } : {}),
        ref: body.ref,
        net: move.net,
        pin: move.pin,
        target: move.target,
      });
    }

    // Any unmoved movable active part must also sit cleanly inside regionBox without colliding with moved parts!
    for (const part of scope.movableParts) {
      if (movedById.has(part.id)) continue;
      for (const moved of movedById.values()) {
        if (!clear(part.bounds, moved.bounds, clearanceNm)) {
          throw new PlacementConflict(`阵列确认拦截：移动件 ${moved.body.ref} 与未移动件 ${part.ref} 碰撞`);
        }
      }
    }

    return {
      anchor: plan.anchor,
      moves: verifiedMoves,
      skipped: plan.skipped.map((s) => ({ ...s })),
      ...(plan.assembly?.length ? { assembly: plan.assembly } : {}),
      ...(plan.decoupling?.length ? { decoupling: plan.decoupling } : {}),
    };
  };

  return { scope, checkProposal };
}

export function placementPolicy(scene: Scene, toggled?: string[], workOrder?: ModuleWorkOrder) {
  const effectiveScene = workOrder ? scopeSceneToWorkOrder(scene, workOrder).scopedScene : scene;
  const {anchor,skipped,active,scope,decoupling} = peripheralScope(effectiveScene,toggled);
  const workOrderActiveSet = workOrder
    ? new Set((workOrder.refs ?? []).map(normalizeRef).filter(Boolean))
    : null;
  const workOrderDnpSet = workOrder
    ? new Set((workOrder.dnpRefs ?? []).map(normalizeRef).filter(Boolean))
    : null;
  const workOrderRegionNm = workOrder ? workOrderRegionBoundsNm(workOrder) : null;

  if (workOrderActiveSet && !workOrderActiveSet.has(normalizeRef(anchor.ref))) {
    throw new PlacementConflict(`工单越界拦截：主件 ${anchor.ref} 不在工单 ${workOrder!.moduleId}.refs 中`);
  }

  const labels = new Map<string, Pick<ProposedMove, 'ref' | 'net' | 'pin' | 'target'>>();
  const parts: Peripheral[] = [];
  const filteredSkipped = skipped.slice();
  for (const {body:c,pin,target} of active) {
    const nr = normalizeRef(c.ref);
    if (workOrderActiveSet && !workOrderActiveSet.has(nr)) {
      filteredSkipped.push({ ref: c.ref, reason: `不在工单 ${workOrder!.moduleId}.refs 白名单内` });
      continue;
    }
    if (workOrderDnpSet && (workOrderDnpSet.has(nr) || c.addIntoBom === false)) {
      filteredSkipped.push({ ref: c.ref, reason: `工单 ${workOrder!.moduleId} 已排除 DNP 器件` });
      continue;
    }
    parts.push({id:c.id,bounds:placementBox(effectiveScene,c),pin,target});
    labels.set(c.id,{ref:c.ref,net:pin.net,pin:pin.number,target:target.number});
  }
  const boardUsable = expand(effectiveScene.board, -EDGE);
  const usable = workOrderRegionNm ? intersectBounds(boardUsable, workOrderRegionNm) : boardUsable;
  requireState(usable.minXNm < usable.maxXNm && usable.minYNm < usable.maxYNm, '板框或工单可用区域过小');
  const obstacles = [...effectiveScene.parts.filter(c => c !== anchor && !labels.has(c.id)).map(c=>c.bounds),
    ...effectiveScene.obstacles.map(o=>o.bounds)].filter(b => !clear(b, usable, GAP));
  const problem: PlacementProblem = { parts, anchor: placementBox(effectiveScene,anchor), usable, obstacles,
    gridNm: GRID, gapNm: GAP, maxReachNm: REACH };
  // All pose trials share the same graph, never the mutable solver input.
  // A pose requested by a human or suggested by the Agent is not a solver
  // candidate. Rebuild ownership and geometry, never rank the user's intent.
  const checkEdits = (motions: Placement[]) => {
    const plan = validate(effectiveScene,anchor.id,problem,new Map(labels),filteredSkipped.slice(),motions,decoupling);
    if (workOrder) validateProposalAgainstWorkOrder(effectiveScene, plan, workOrder);
    return plan;
  };
  const check = (solve: Solver) => {
    const motions=problem.parts.length ? solve(JSON.parse(JSON.stringify(problem))) : [];
    const plan=checkEdits(motions);
    for(const m of plan.moves) {
      const c=parts.find(p=>p.id===m.id)!;
      const body=effectiveScene.parts.find(p=>p.id===m.id)!;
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
    if(!contains(problem.usable,bounds) || !fitsSceneBoardPolygon(scene, bounds, EDGE)) throw new PlacementConflict('候选超出可用板框或板边间距不足');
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
