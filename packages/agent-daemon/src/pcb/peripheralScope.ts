import { bomLabel, clear, contains, EDGE, expand, GAP, GRID, requireState, type Body, type Pin, type Scene, type VerifiedDecoupling } from './scene.js';
import type { BoundsNm } from './padBounds.js';
import { moveBox, pose, type Motion, type Turn } from './pose.js';
import { isValidRegionBox, normalizeRef, type ModuleWorkOrder } from './macroWorkOrder.js';
import { common, ground, signalPaths, type SignalPath, type SignalIndex } from './signalPaths.js';
import type { SignalRole, PairGroup } from './signalGroups.js';
export { common };

export function workOrderRegionBoundsNm(workOrder: ModuleWorkOrder): BoundsNm {
  requireState(isValidRegionBox(workOrder.regionBox), `工单 ${workOrder.moduleId} 的 regionBox 无效`);
  return {
    minXNm: Math.round(workOrder.regionBox.minXMm * 1e6),
    minYNm: Math.round(workOrder.regionBox.minYMm * 1e6),
    maxXNm: Math.round(workOrder.regionBox.maxXMm * 1e6),
    maxYNm: Math.round(workOrder.regionBox.maxYMm * 1e6),
  };
}

export interface PassiveArrayScopeResult {
  workOrder: ModuleWorkOrder;
  regionBoundsNm: BoundsNm;
  activeParts: Body[];
  movableParts: Body[];
  fixedParts: Body[];
  dnpParts: Body[];
  externalObstacleParts: Body[];
  partById: Map<string, Body>;
  activeRefSet: Set<string>;
  dnpRefSet: Set<string>;
  fixedRefSet: Set<string>;
}

/**
 * Dedicated 2B passive_array / hybrid_bank work-order scope resolver (P1-08).
 * Allows empty editor selection, multi-IC switch spines (e.g. U9/U10), inductors/toroids,
 * and passives strictly within `workOrder.refs`, keeping all out-of-order and fixed parts as obstacles.
 */
export function passiveArrayScope(
  scene: Scene,
  workOrder: ModuleWorkOrder,
  extraFixedRefs?: ReadonlyArray<string>,
): PassiveArrayScopeResult {
  requireState(
    workOrder && (workOrder.archetype === 'passive_array' || workOrder.archetype === 'hybrid_bank'),
    '阵列作用域仅适用于 passive_array / hybrid_bank 工单',
  );
  const regionBoundsNm = workOrderRegionBoundsNm(workOrder);
  requireState(
    contains(scene.board, regionBoundsNm),
    `阵列工单 ${workOrder.moduleId} 的 regionBox 越出画布板框`,
  );

  const dnpRefSet = new Set((workOrder.dnpRefs ?? []).map(normalizeRef).filter(Boolean));
  const activeRefSet = new Set<string>();
  for (const r of workOrder.refs ?? []) {
    const nr = normalizeRef(r);
    if (!nr) continue;
    requireState(!activeRefSet.has(nr), `阵列工单 ${workOrder.moduleId} 存在重复位号 ${r}`);
    requireState(!dnpRefSet.has(nr), `阵列工单 ${workOrder.moduleId} 位号 ${r} 同时出现在 refs 与 dnpRefs`);
    activeRefSet.add(nr);
  }
  requireState(activeRefSet.size > 0, `阵列工单 ${workOrder.moduleId} 的 refs 白名单为空`);

  const extraFixedSet = new Set((extraFixedRefs ?? []).map(normalizeRef).filter(Boolean));
  const refCounts = new Map<string, number>();
  for (const part of scene.parts) {
    const nr = normalizeRef(part.ref);
    refCounts.set(nr, (refCounts.get(nr) ?? 0) + 1);
  }
  for (const nr of activeRefSet) {
    requireState((refCounts.get(nr) ?? 0) <= 1, `画布中阵列工单位号 ${nr} 重复，拒绝执行`);
  }

  const activeParts: Body[] = [];
  const movableParts: Body[] = [];
  const fixedParts: Body[] = [];
  const dnpParts: Body[] = [];
  const externalObstacleParts: Body[] = [];
  const partById = new Map<string, Body>();
  const fixedRefSet = new Set<string>();
  const foundActive = new Set<string>();

  for (const part of scene.parts) {
    partById.set(part.id, part);
    const nr = normalizeRef(part.ref);
    if (dnpRefSet.has(nr) || (activeRefSet.has(nr) && part.addIntoBom === false)) {
      if (activeRefSet.has(nr) && part.addIntoBom === false) {
        throw new Error(`阵列工单 ${workOrder.moduleId} 的活动位号 ${part.ref} 在画布中为 DNP (addIntoBom=false)`);
      }
      dnpParts.push(part);
      continue;
    }
    if (activeRefSet.has(nr)) {
      foundActive.add(nr);
      activeParts.push(part);
      if (part.fixed || extraFixedSet.has(nr)) {
        fixedParts.push(part);
        fixedRefSet.add(nr);
      } else {
        movableParts.push(part);
      }
    } else {
      externalObstacleParts.push(part);
    }
  }

  const missing = [...activeRefSet].filter((nr) => !foundActive.has(nr));
  requireState(
    missing.length === 0,
    `阵列工单 ${workOrder.moduleId} 缺少画布器件: ${missing.join(', ')}`,
  );

  return {
    workOrder,
    regionBoundsNm,
    activeParts,
    movableParts,
    fixedParts,
    dnpParts,
    externalObstacleParts,
    partById,
    activeRefSet,
    dnpRefSet,
    fixedRefSet,
  };
}

/**
 * Scope a Scene's selection strictly to an `ic_star` / `power_loop` work order's active refs
 * while keeping EVERY out-of-order part in `scene.parts` as a solid obstacle (P1-06).
 */
export function scopeSceneToWorkOrder(scene: Scene, workOrder: ModuleWorkOrder): {
  scopedScene: Scene;
  regionBoundsNm: BoundsNm;
  activeRefSet: Set<string>;
  dnpRefSet: Set<string>;
} {
  const regionBoundsNm = workOrderRegionBoundsNm(workOrder);
  requireState(
    contains(scene.board, regionBoundsNm),
    `工单 ${workOrder.moduleId} 的 regionBox 越出画布板框`,
  );
  const dnpRefSet = new Set((workOrder.dnpRefs ?? []).map(normalizeRef).filter(Boolean));
  const activeRefSet = new Set<string>();
  for (const r of workOrder.refs ?? []) {
    const nr = normalizeRef(r);
    if (!nr) continue;
    requireState(!dnpRefSet.has(nr), `工单 ${workOrder.moduleId} 位号 ${r} 同时出现在 refs 与 dnpRefs`);
    activeRefSet.add(nr);
  }
  requireState(activeRefSet.size > 0, `工单 ${workOrder.moduleId} 的 refs 白名单为空`);

  const activeBodies = scene.parts.filter(
    (p) => activeRefSet.has(normalizeRef(p.ref)) && !dnpRefSet.has(normalizeRef(p.ref)) && p.addIntoBom !== false,
  );
  requireState(activeBodies.length > 0, `工单 ${workOrder.moduleId} 在画布中未找到任何活动器件`);

  // Restrict selection strictly to active parts belonging to this work order (never allowing out-of-order refs!)
  const activeIdSet = new Set(activeBodies.map((b) => b.id));
  const filteredSelected = scene.selected.filter((id) => activeIdSet.has(id));
  const hasSelectedInBoardAnchor = filteredSelected.some((id) => {
    const b = activeBodies.find((p) => p.id === id);
    return Boolean(b && !passive(b) && contains(scene.board, b.bounds));
  });
  const selected =
    filteredSelected.length >= 2 ||
    (filteredSelected.length === 1 && (activeBodies.length === 1 || hasSelectedInBoardAnchor))
      ? filteredSelected
      : activeBodies.map((b) => b.id).sort();

  return {
    scopedScene: {
      ...scene,
      selected,
    },
    regionBoundsNm,
    activeRefSet,
    dnpRefSet,
  };
}

export interface FloorplanAnchorHint {
  ref: string;
  x_mm: number;
  y_mm: number;
  rotation?: number;
}

export interface ModuleAnchorSummary {
  ref: string;
  name?: string;
  pin_count: number;
  in_board: boolean;
  in_region: boolean;
  x_mm: number;
  y_mm: number;
  planned_mm?: { x: number; y: number; rotation?: number };
}

export interface VirtualAnchorMoveSpec {
  id: string;
  dxNm: number;
  dyNm: number;
  turn?: Turn;
  ref: string;
  net: string;
  pin: string;
  target: string;
  source: 'floorplan' | 'region_center';
  targetXMm: number;
  targetYMm: number;
}

export interface WorkOrderSandboxStagingResult {
  stagedScene: Scene;
  regionBoundsNm: BoundsNm;
  activeRefSet: Set<string>;
  dnpRefSet: Set<string>;
  selectedAnchorRef: string;
  virtualAnchorMove?: VirtualAnchorMoveSpec;
  moduleAnchors: ModuleAnchorSummary[];
}

function intersectBoundsNm(a: BoundsNm, b: BoundsNm): BoundsNm {
  return {
    minXNm: Math.max(a.minXNm, b.minXNm),
    minYNm: Math.max(a.minYNm, b.minYNm),
    maxXNm: Math.min(a.maxXNm, b.maxXNm),
    maxYNm: Math.min(a.maxYNm, b.maxYNm),
  };
}

/**
 * Plan A · V4 Work-Order Zero-Selection Sandbox Stager for `ic_star` / `power_loop` modules.
 *
 * 1. Never requires manual EasyEDA canvas box-selection (`scene.selected` can be empty).
 * 2. Preserves the existing single-in-board-anchor fast path untouched when `anchorRef` is omitted
 *    and the work order already has a single non-passive anchor placed inside `scene.board`.
 * 3. When components are still outside the board outline (right after SCH -> PCB conversion) OR
 *    a module contains multiple non-passive anchors (e.g., USB `J1` + LDO `U1` + ESD `U2`):
 *    - Picks the requested `anchorRef` or the primary IC/anchor in `workOrder.refs`;
 *    - If the chosen anchor is outside `regionBox` / `boardUsable`, computes a collision-free
 *      grid-aligned virtual pre-placement inside `intersect(boardUsable, regionBox)` (preferring
 *      P1 `pcb-floorplan.yaml` anchor coordinates, falling back to region center spiral search);
 *    - Scopes `stagedScene.selected` strictly to `[anchor.id, ...activePassivesInWorkOrder]` so
 *      `peripheralScope` sees exactly 1 in-board anchor while keeping all sibling/external parts
 *      as solid obstacles.
 */
export function stageWorkOrderAnchorForSandbox(
  scene: Scene,
  workOrder: ModuleWorkOrder,
  opts: {
    anchorRef?: string;
    floorplanAnchors?: ReadonlyArray<FloorplanAnchorHint>;
    discover?: boolean;
  } = {},
): WorkOrderSandboxStagingResult {
  const regionBoundsNm = workOrderRegionBoundsNm(workOrder);
  requireState(
    contains(scene.board, regionBoundsNm),
    `工单 ${workOrder.moduleId} 的 regionBox 越出画布板框`,
  );
  const dnpRefSet = new Set((workOrder.dnpRefs ?? []).map(normalizeRef).filter(Boolean));
  const activeRefSet = new Set<string>();
  for (const r of workOrder.refs ?? []) {
    const nr = normalizeRef(r);
    if (!nr) continue;
    requireState(!dnpRefSet.has(nr), `工单 ${workOrder.moduleId} 位号 ${r} 同时出现在 refs 与 dnpRefs`);
    activeRefSet.add(nr);
  }
  requireState(activeRefSet.size > 0, `工单 ${workOrder.moduleId} 的 refs 白名单为空`);

  const activeBodies = scene.parts.filter(
    (p) =>
      activeRefSet.has(normalizeRef(p.ref)) &&
      !dnpRefSet.has(normalizeRef(p.ref)) &&
      p.addIntoBom !== false,
  );
  requireState(activeBodies.length > 0, `工单 ${workOrder.moduleId} 在画布中未找到任何活动器件`);

  const hintByRef = new Map<string, FloorplanAnchorHint>();
  for (const h of opts.floorplanAnchors ?? []) {
    const nr = normalizeRef(h.ref);
    if (nr && Number.isFinite(h.x_mm) && Number.isFinite(h.y_mm)) {
      hintByRef.set(nr, h);
    }
  }

  const nonPassives = activeBodies.filter((b) => !passive(b));
  const activePassives = activeBodies.filter((b) => passive(b));
  const anchorCandidates = nonPassives.length > 0 ? nonPassives : activeBodies;

  const anchorRank = (b: Body): number => {
    const nr = normalizeRef(b.ref);
    const isIc = /^(U|IC)\d*/.test(nr);
    const hasHint = hintByRef.has(nr);
    return (isIc ? 10000 : 0) + (hasHint ? 1000 : 0) + b.pins.length * 10;
  };
  const sortedAnchors = anchorCandidates.slice().sort((a, b) => {
    const diff = anchorRank(b) - anchorRank(a);
    if (diff !== 0) return diff;
    return a.ref.localeCompare(b.ref, undefined, { numeric: true });
  });

  const moduleAnchors: ModuleAnchorSummary[] = sortedAnchors.map((b) => {
    const hint = hintByRef.get(normalizeRef(b.ref));
    return {
      ref: b.ref,
      ...(b.name ? { name: b.name } : {}),
      pin_count: b.pins.length,
      in_board: contains(scene.board, b.bounds),
      in_region: contains(regionBoundsNm, b.bounds),
      x_mm: Math.round((b.xNm / 1e6) * 1000) / 1000,
      y_mm: Math.round((b.yNm / 1e6) * 1000) / 1000,
      ...(hint
        ? {
            planned_mm: {
              x: hint.x_mm,
              y: hint.y_mm,
              ...(hint.rotation !== undefined ? { rotation: hint.rotation } : {}),
            },
          }
        : {}),
    };
  });

  const requestedAnchorNorm = opts.anchorRef ? normalizeRef(opts.anchorRef) : '';
  const discoverMode = opts.discover === true;
  const inBoardAnchors = sortedAnchors.filter((b) => contains(scene.board, b.bounds));
  const inBoardIcs = activeBodies.filter((b) => /^U\d/i.test(b.ref) && contains(scene.board, b.bounds));
  const icCount = activeBodies.filter((b) => /^U\d/i.test(b.ref)).length;

  // Existing V4 fast path aligned with `peripheralScope(scene, toggled)`:
  // - discover=false: `anchors = selected.filter(isIc)` needs 1 in-board U-IC & >=2 selected parts.
  // - discover=true:  `anchors = inside.filter(!passive)` needs 1 in-board non-passive anchor.
  const canUseFastPath =
    !requestedAnchorNorm &&
    (discoverMode
      ? inBoardAnchors.length === 1
      : inBoardIcs.length === 1 && icCount === 1 && activeBodies.length >= 2);
  if (canUseFastPath) {
    const scoped = scopeSceneToWorkOrder(scene, workOrder);
    return {
      stagedScene: scoped.scopedScene,
      regionBoundsNm: scoped.regionBoundsNm,
      activeRefSet: scoped.activeRefSet,
      dnpRefSet: scoped.dnpRefSet,
      selectedAnchorRef: (discoverMode ? inBoardAnchors[0] : inBoardIcs[0]).ref,
      moduleAnchors,
    };
  }

  let targetAnchor: Body | undefined;
  if (requestedAnchorNorm) {
    targetAnchor = activeBodies.find((b) => normalizeRef(b.ref) === requestedAnchorNorm);
    requireState(
      targetAnchor,
      `指定主件 ${opts.anchorRef} 不在工单 ${workOrder.moduleId} 的活跃白名单 (${workOrder.refs.join(', ')}) 中`,
    );
  } else if (inBoardAnchors.length >= 1) {
    targetAnchor = inBoardAnchors[0];
  } else {
    targetAnchor = sortedAnchors[0];
  }

  const boardUsable = expand(scene.board, -EDGE);
  const usableBox = intersectBoundsNm(boardUsable, regionBoundsNm);
  requireState(
    usableBox.minXNm < usableBox.maxXNm && usableBox.minYNm < usableBox.maxYNm,
    `工单 ${workOrder.moduleId} 在板框内可用区域过小`,
  );

  let virtualAnchorMove: VirtualAnchorMoveSpec | undefined;
  let stagedParts = scene.parts;

  if (!contains(usableBox, targetAnchor.bounds)) {
    requireState(
      !targetAnchor.fixed,
      `主件 ${targetAnchor.ref} 已锁定且位于工单 ${workOrder.moduleId} 区域或板框之外，无法在沙盒内虚拟预落位`,
    );

    const hint = hintByRef.get(normalizeRef(targetAnchor.ref));
    let desiredTurn: Turn | undefined;
    if (hint?.rotation !== undefined && Number.isFinite(hint.rotation)) {
      const delta = ((((Math.round(hint.rotation / 90) * 90 - Math.round(targetAnchor.rotation)) % 360) + 360) % 360);
      if (delta === 90 || delta === 180 || delta === 270) {
        desiredTurn = delta;
      }
    }

    const otherPartBounds = scene.parts
      .filter((p) => p.id !== targetAnchor!.id)
      .map((p) => p.bounds);
    const obstacleBounds = scene.obstacles.map((o) => o.bounds);

    const tryPose = (centerXNm: number, centerYNm: number, turn?: Turn): Motion | null => {
      const rotBoundsAtOrigin = moveBox(targetAnchor!.bounds, targetAnchor!, {
        dxNm: 0,
        dyNm: 0,
        ...(turn ? { turn } : {}),
      });
      // Clamp desired center so rotated bounds stay inside usableBox
      const offMinX = rotBoundsAtOrigin.minXNm - targetAnchor!.xNm;
      const offMaxX = rotBoundsAtOrigin.maxXNm - targetAnchor!.xNm;
      const offMinY = rotBoundsAtOrigin.minYNm - targetAnchor!.yNm;
      const offMaxY = rotBoundsAtOrigin.maxYNm - targetAnchor!.yNm;
      const minAllowX = usableBox.minXNm - offMinX;
      const maxAllowX = usableBox.maxXNm - offMaxX;
      const minAllowY = usableBox.minYNm - offMinY;
      const maxAllowY = usableBox.maxYNm - offMaxY;
      if (minAllowX > maxAllowX || minAllowY > maxAllowY) return null;

      const clampedX = Math.max(minAllowX, Math.min(maxAllowX, centerXNm));
      const clampedY = Math.max(minAllowY, Math.min(maxAllowY, centerYNm));
      const dxNm = Math.round((clampedX - targetAnchor!.xNm) / GRID) * GRID;
      const dyNm = Math.round((clampedY - targetAnchor!.yNm) / GRID) * GRID;
      const motion: Motion = { dxNm, dyNm, ...(turn ? { turn } : {}) };
      const movedBounds = moveBox(targetAnchor!.bounds, targetAnchor!, motion);
      if (!contains(usableBox, movedBounds)) return null;
      if (!otherPartBounds.every((b) => clear(b, movedBounds, GAP))) return null;
      if (!obstacleBounds.every((b) => clear(b, movedBounds, GAP))) return null;
      return motion;
    };

    const seedXNm = hint ? Math.round(hint.x_mm * 1e6) : Math.round((usableBox.minXNm + usableBox.maxXNm) / 2);
    const seedYNm = hint ? Math.round(hint.y_mm * 1e6) : Math.round((usableBox.minYNm + usableBox.maxYNm) / 2);
    const source: 'floorplan' | 'region_center' = hint ? 'floorplan' : 'region_center';

    const turnsToTry: Array<Turn | undefined> = desiredTurn ? [desiredTurn, undefined, 90, 180, 270] : [undefined, 90, 180, 270];
    const dedupTurns = Array.from(new Set(turnsToTry));

    let chosenMotion: Motion | null = null;
    for (const t of dedupTurns) {
      chosenMotion = tryPose(seedXNm, seedYNm, t);
      if (chosenMotion) break;
    }

    if (!chosenMotion) {
      // Spiral / coarse grid scan inside usableBox around seed
      const stepNm = 500_000; // 0.5 mm (10x GRID)
      const maxSpanX = usableBox.maxXNm - usableBox.minXNm;
      const maxSpanY = usableBox.maxYNm - usableBox.minYNm;
      const maxSteps = Math.min(80, Math.ceil(Math.max(maxSpanX, maxSpanY) / stepNm) + 2);
      outer: for (const t of dedupTurns) {
        for (let r = 1; r <= maxSteps; r++) {
          const d = r * stepNm;
          const ringPoints: Array<[number, number]> = [
            [seedXNm + d, seedYNm],
            [seedXNm - d, seedYNm],
            [seedXNm, seedYNm + d],
            [seedXNm, seedYNm - d],
            [seedXNm + d, seedYNm + d],
            [seedXNm - d, seedYNm + d],
            [seedXNm + d, seedYNm - d],
            [seedXNm - d, seedYNm - d],
          ];
          for (const [cx, cy] of ringPoints) {
            const m = tryPose(cx, cy, t);
            if (m) {
              chosenMotion = m;
              break outer;
            }
          }
        }
      }
    }

    requireState(
      chosenMotion,
      `工单 ${workOrder.moduleId} 的 regionBox 内无法为主件 ${targetAnchor.ref} 找到无碰撞落位（请检查板框尺寸或该区域已摆器件）`,
    );

    const stagedAnchor = pose(targetAnchor, chosenMotion);
    const primaryPin = targetAnchor.pins.find((p) => p.net) ?? targetAnchor.pins[0];
    virtualAnchorMove = {
      id: targetAnchor.id,
      dxNm: chosenMotion.dxNm,
      dyNm: chosenMotion.dyNm,
      ...(chosenMotion.turn ? { turn: chosenMotion.turn } : {}),
      ref: targetAnchor.ref,
      net: primaryPin?.net ?? '',
      pin: primaryPin?.number ?? '1',
      target: primaryPin?.number ?? '1',
      source,
      targetXMm: Math.round((stagedAnchor.xNm / 1e6) * 1000) / 1000,
      targetYMm: Math.round((stagedAnchor.yNm / 1e6) * 1000) / 1000,
    };
    stagedParts = scene.parts.map((p) => (p.id === targetAnchor!.id ? stagedAnchor : p));
  }

  // Strictly select focused anchor + compatible peripherals so multi-anchor modules never trigger
  // peripheralScope's single-anchor error (in non-discover mode, keep non-U parts like L/D/R/C so selected.length >= 2).
  const focusedSelected = discoverMode
    ? [
        targetAnchor.id,
        ...activePassives.filter((p) => p.id !== targetAnchor!.id).map((p) => p.id),
      ]
    : [
        targetAnchor.id,
        ...activeBodies
          .filter((p) => p.id !== targetAnchor!.id && !/^U\d/i.test(p.ref))
          .map((p) => p.id),
      ];

  return {
    stagedScene: {
      ...scene,
      parts: stagedParts,
      selected: focusedSelected,
    },
    regionBoundsNm,
    activeRefSet,
    dnpRefSet,
    selectedAnchorRef: targetAnchor.ref,
    ...(virtualAnchorMove ? { virtualAnchorMove } : {}),
    moduleAnchors,
  };
}
const passive = (c: Body) => /^[RC]\d+$/i.test(c.ref) && c.pins.length === 2;
export type Link = {
  role?: SignalRole;
  paths?: SignalPath[]; incomplete?: boolean; verifiedBrief?: true;
  name?: string; dnp?: boolean; endpoints: { ref: string; pin: string; name?: string; net: string; dnp?: boolean }[];
  ref: string; net: string; target: string; other: string; peers: string[]; ask: boolean; active: boolean;
};
export type Scope = { single: boolean; outline: boolean; overLimit: boolean; links: Link[];
  groups: ({kind?:'shunt';net:string; refs:string[]}|PairGroup)[] };
type Match = { body: Body; pin: Pin; target: Pin; link?: Link };

// Only the external workbench explicitly opts into network discovery. Never
// mutate the editor selection or substitute a synthetic one for the transaction.
export function peripheralScope(scene: Scene, toggled?: string[]) {
  const discover = toggled !== undefined;
  const ids = new Set(scene.selected);
  requireState(ids.size === scene.selected.length, '选区重复');
  const outline = discover && ids.delete(scene.outlineId);
  const selected = scene.parts.filter(c => ids.has(c.id));
  requireState(selected.length === ids.size, '选区含线段、焊盘或文本，请只选器件（可含已识别的板框）');
  const inside = selected.filter(c => contains(scene.board,c.bounds));
  const isIc = (c:Body) => /^U\d/i.test(c.ref);
  const anchors = discover ? (inside.length === 1 ? inside : inside.filter(c => !passive(c))) : selected.filter(isIc);
  requireState(anchors.length === 1 && (discover || selected.length >= 2), discover ?
    '请单选一颗已放入板框的主件，或连同板外 R/C 一起框选' : '请选择一颗已摆好的 U 位号主件及其板外电阻、电容');
  const anchor = anchors[0];
  requireState(contains(scene.board,anchor.bounds), '请先将主件完整放入板框');
  if (discover) requireState(anchor.ref && anchor.pins.length, '主件缺少位号或焊盘');

  const byNet: SignalIndex = new Map();
  const pathsByNet = new Map<string,ReturnType<typeof signalPaths>>();
  const refs = new Map<string,number>();
  for (const body of scene.parts) {
    const key = body.ref.toUpperCase();
    refs.set(key,(refs.get(key) ?? 0)+1);
    for (const pin of body.pins) if (pin.net) {
      const entries = byNet.get(pin.net) ?? [];
      entries.push({body,pin}); byNet.set(pin.net,entries);
    }
  }
  if (discover) requireState(refs.get(anchor.ref.toUpperCase()) === 1, '主件位号重复');
  const single = discover && selected.length === 1;
  const direct = new Set<Body>();
  // One hop only. Never collect the whole board via a ground return. Shared
  // supply pairs are diagnostics, not permission to place decouplers.
  if (single) for (const net of new Set(anchor.pins.map(p=>p.net))) {
    if (!net || ground.test(net)) continue;
    for (const {body} of byNet.get(net) ?? []) {
      if (passive(body) && (!common.test(net) || body.pins.every(p=>common.test(p.net)))) direct.add(body);
    }
  }
  const skipped: {ref:string; reason:string}[] = [];
  const matches: Match[] = [];
  const verifiedDecouplingMap = new Map<string, VerifiedDecoupling>();
  for (const item of scene.decoupling ?? []) {
    if (item.targetIc.toUpperCase() === anchor.ref.toUpperCase()) {
      verifiedDecouplingMap.set(item.ref.toUpperCase(), item);
    }
  }
  const usedDecoupling = new Map<string, VerifiedDecoupling>();
  function candidate(c: Body) {
    if (!passive(c)) return '仅支持两脚 R/C';
    if (refs.get(c.ref.toUpperCase()) !== 1) return '位号重复';
    if (c.fixed) return '已锁定、编组或含受保护图元';
    if (!discover && c.addIntoBom === false) return '请在外围整理的归属页手动纳入';
    if (![1,2].includes(c.layer) || c.layer !== anchor.layer || c.pins.some(p=>p.layer !== c.layer)) return '非同面贴片';
    if (!clear(c.bounds,scene.board,GAP)) return '保留板内或压边器件';
    if (scene.obstacles.some(o=>!clear(c.bounds,o.bounds,GAP))) return '与现有走线或独立图元邻接';
    const pairs = c.pins.flatMap(pin=>!pin.net || common.test(pin.net) ? [] :
      anchor.pins.filter(t=>t.net === pin.net).map(target=>({pin,target})));
    let verifiedDecoupling: VerifiedDecoupling | undefined;
    if (!pairs.length && c.pins.every(p=>common.test(p.net))) {
      const binding = verifiedDecouplingMap.get(c.ref.toUpperCase());
      if (binding) {
        const powerPin = c.pins.find(p => p.net === binding.net && !ground.test(p.net));
        const targetPin = powerPin
          ? anchor.pins.find(t => t.number === binding.targetPin && t.net === binding.net)
          : undefined;
        if (powerPin && targetPin) {
          pairs.push({ pin: powerPin, target: targetPin });
          verifiedDecoupling = {
            ref: c.ref,
            targetIc: anchor.ref,
            targetPin: targetPin.number,
            net: powerPin.net,
          };
        }
      }
      if (!verifiedDecoupling) {
        return `${c.pins.map(p=>p.net).join(' / ')} · 仅电源地，需确认供电归属`;
      }
    }
    if (discover && pairs.length===2 && pairs[0].pin.net!==pairs[1].pin.net &&
        anchor.addIntoBom===true && c.addIntoBom===true) {
      const [a,b]=pairs;
      const opposite=/^R/i.test(c.ref)?/^C\d+$/i:/^R\d+$/i;
      const parallel=(byNet.get(a.pin.net)??[]).filter(({body})=>body!==anchor && opposite.test(body.ref) &&
        body.pins.length===2 && body.addIntoBom===true && refs.get(body.ref.toUpperCase())===1 &&
        body.pins.some(p=>p.net===b.pin.net));
      const pins=pairs.map(p=>anchor.ref+'.'+p.target.number).join(' / ');
      return parallel.length===1 ? `与 ${parallel[0].body.ref} 并联 RC · 跨接 ${pins}，保留原位` :
        `跨接 ${pins}，需指定目标脚`;
    }
    if (pairs.length !== 1) return pairs.length ? '对应多个主件焊盘，需指定目标脚' : '没有与主件直接相连的信号脚';
    const {pin,target} = pairs[0];
    const neighbours = new Set(byNet.get(pin.net)!.map(p=>p.body));
    if (!verifiedDecoupling && neighbours.size > 8) return `${pin.net} · 高扇出网络`;
    if (!verifiedDecoupling && !discover && [...neighbours].some(p=>p !== anchor && isIc(p))) return '多主件或高扇出网络';
    if (verifiedDecoupling
      ? scene.obstacles.some(o=>o.net === pin.net && !clear(target.bounds, o.bounds, GAP))
      : scene.obstacles.some(o=>o.net === pin.net)) return '目标信号已有走线或独立图元';
    if (verifiedDecoupling) usedDecoupling.set(c.ref.toUpperCase(), verifiedDecoupling);
    if (!discover) { matches.push({body:c,pin,target}); return; }
    const other = c.pins.find(p=>p !== pin)!.net;
    // Parallel parts or multiple signal branches can mean separate local
    // networks even if the selected device is the only direct IC endpoint.
    // Consult the whole net, not just the box selection. Do not traverse a
    // series component to claim another net as a placement target.
    const branches = new Set<Body>(), parallel = new Set<Body>();
    for (const body of neighbours) {
      if (body === anchor || !passive(body)) continue;
      const far = body.pins.find(p=>p.net !== pin.net)?.net;
      if (far && !common.test(far)) branches.add(body);
      if (far === other && body.ref[0].toUpperCase() === c.ref[0].toUpperCase()) parallel.add(body);
    }
    const endpoints: Link['endpoints'] = [];
    sides: for (const net of new Set([pin.net,other])) {
      if (!net || common.test(net)) continue;
      for (const {body,pin:end} of byNet.get(net) ?? []) {
        if (body === anchor || body === c) continue;
        if (passive(body) && !(net === pin.net && (parallel.has(body) || (branches.size > 1 && branches.has(body))))) continue;
        endpoints.push({ref:body.ref || '?',pin:end.number,name:body.name,net,...bomLabel(body)});
        if (endpoints.length >= 8) break sides;
      }
    }
    // Keep the original string labels for existing workbench versions.
    const peers = endpoints.map(e=>`${e.ref}.${e.pin} (${e.net})`);
    // The additional evidence can only narrow automatic placement. Ownership,
    // target pads and the candidate set are still strictly one hop.
    let signal=pathsByNet.get(pin.net);
    if (!signal) {
      signal=signalPaths(byNet,refs,anchor,pin.net);
      pathsByNet.set(pin.net,signal);
    }
    const paths=signal.paths.filter(p=>p.via[0].ref!==c.ref || p.via.length>1);
    const ask = c.addIntoBom === false || endpoints.length > 0 || !common.test(other) || paths.length>0 || signal.uncertain;
    const link:Link = {ref:c.ref,name:c.name,...bomLabel(c),endpoints,net:pin.net,target:target.number,other,peers,ask,active:!ask,...(verifiedDecoupling ? {verifiedBrief:true} : {})};
    if (paths.length) link.paths=paths;
    if (signal.uncertain) link.incomplete=true;
    matches.push({body:c,pin,target,link});
  }
  for (const c of single ? direct : selected) {
    if (c === anchor) continue;
    const reason = candidate(c);
    if (reason) skipped.push({ref:c.ref,reason:c.addIntoBom === false ? `DNP（不加入 BOM） · ${reason}` : reason});
  }
  let scope: Scope | undefined;
  if (discover) {
    const links = matches.map(m=>m.link!);
    const overLimit = links.filter(l=>l.active).length > 24;
    const changed = new Set(toggled);
    requireState(changed.size === toggled.length && [...changed].every(ref=>links.some(l=>l.ref===ref)), '归属变更不在本次候选内');
    for (const link of links) link.active = (!overLimit && link.active) !== changed.has(link.ref);
    // Each candidate has exactly one anchor pin on its net. Only offer bulk
    // selection for confirmed populated shunts, never a series or spare part.
    const groupsByNet=new Map<string,string[]>();
    for (const {body,link} of matches) {
      if (!link?.ask || link.incomplete || body.addIntoBom!==true || !common.test(link.other)) continue;
      const group=groupsByNet.get(link.net)??[];
      group.push(link.ref); groupsByNet.set(link.net,group);
    }
    const groups=[...groupsByNet].filter(([,refs])=>refs.length>1).map(([net,refs])=>({net,refs:refs.sort()}));
    scope = {single,outline,overLimit,links,groups};
  }
  const active = matches.filter(m=>m.link?.active !== false);
  requireState(active.length <= 24,'单次最多整理 24 件，请减小选区');
  const decoupling = [...usedDecoupling.values()].sort((a, b) =>
    a.ref.localeCompare(b.ref, 'en', { numeric: true }),
  );
  return {anchor,skipped,active,scope,decoupling};
}
