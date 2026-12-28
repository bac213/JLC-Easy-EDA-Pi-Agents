import {
  bboxesOverlap,
  expandBBox,
  mergeBBoxes,
  roundHalf,
  type BBox,
  type PlacedObstacle,
  type SheetSafeArea,
} from '../edaGeometry.js';
import type { DiscoveredCluster, PageFlagPortItem } from './clusterDiscovery.js';
import { shiftBBox, snapGrid } from './helpers.js';

// ============================================================================
// Pin-First Electrical Grid Alignment
// ============================================================================

export interface GridAlignmentPlan {
  dx: number;
  dy: number;
  effectiveGridX: number;
  effectiveGridY: number;
  offGridPinCountBefore: number;
  offGridPinCountAfter: number;
}

function posMod(v: number, g: number): number {
  const r = ((v % g) + g) % g;
  return Math.abs(r - g) < 1e-4 ? 0 : Math.round(r * 100) / 100;
}

function solveAxisGridShift(
  coords: number[],
  mode: 'auto' | 5 | 10,
): { delta: number; effectiveGrid: number; offBefore: number; offAfter: number } {
  if (coords.length === 0) {
    return { delta: 0, effectiveGrid: mode === 'auto' ? 10 : mode, offBefore: 0, offAfter: 0 };
  }

  const evaluateGrid = (g: number) => {
    const residueCounts = new Map<number, number>();
    let offBefore = 0;
    for (const c of coords) {
      const r = posMod(c, g);
      if (r > 0.01 && Math.abs(r - g) > 0.01) offBefore++;
      const bucket = Math.round(r * 2) / 2; // 0.5 resolution
      residueCounts.set(bucket, (residueCounts.get(bucket) ?? 0) + 1);
    }
    // Check if residues are uniform (all pins share one residue modulo g)
    let bestResidue = 0;
    let bestCount = -1;
    let bestShift = 0;
    for (const [res, cnt] of residueCounts.entries()) {
      const shift = res <= g / 2 ? -res : g - res;
      if (cnt > bestCount || (cnt === bestCount && Math.abs(shift) < Math.abs(bestShift))) {
        bestCount = cnt;
        bestResidue = res;
        bestShift = roundHalf(shift);
      }
    }
    const uniform = residueCounts.size === 1;
    let offAfter = 0;
    for (const c of coords) {
      const r = posMod(c + bestShift, g);
      if (r > 0.01 && Math.abs(r - g) > 0.01) offAfter++;
    }
    return {
      g,
      uniform,
      delta: offAfter < offBefore ? bestShift : 0,
      offBefore,
      offAfter: offAfter < offBefore ? offAfter : offBefore,
      bestResidue,
    };
  };

  if (mode === 10 || mode === 5) {
    const res = evaluateGrid(mode);
    return {
      delta: res.delta,
      effectiveGrid: mode,
      offBefore: res.offBefore,
      offAfter: res.offAfter,
    };
  }

  // mode === 'auto': prefer grid=10 if all pins share uniform mod-10 residue;
  // otherwise if symbol has half-grid pins (mixed 0 & 5 mod 10), gracefully use grid=5!
  const g10 = evaluateGrid(10);
  if (g10.uniform) {
    return {
      delta: g10.delta,
      effectiveGrid: 10,
      offBefore: g10.offBefore,
      offAfter: g10.offAfter,
    };
  }
  const g5 = evaluateGrid(5);
  return {
    delta: g5.delta,
    effectiveGrid: 5,
    offBefore: g5.offBefore,
    offAfter: g5.offAfter,
  };
}

export function computePinFirstGridOffset(
  clusterPins: Array<{ x: number; y: number }>,
  mode: 'auto' | 5 | 10 = 'auto',
): GridAlignmentPlan {
  const xs = clusterPins.map((p) => p.x);
  const ys = clusterPins.map((p) => p.y);
  const ax = solveAxisGridShift(xs, mode);
  const ay = solveAxisGridShift(ys, mode);
  return {
    dx: ax.delta,
    dy: ay.delta,
    effectiveGridX: ax.effectiveGrid,
    effectiveGridY: ay.effectiveGrid,
    offGridPinCountBefore: Math.max(ax.offBefore, ay.offBefore),
    offGridPinCountAfter: Math.max(ax.offAfter, ay.offAfter),
  };
}

// ============================================================================
// Out-of-Sheet Homing & Generous 2D Macro Reflow Planner
// ============================================================================

export interface ClusterLayoutBox {
  id: string;
  title: string;
  contentBBox: BBox;
}

export interface PlannedClusterMove {
  cluster_id: string;
  dx: number;
  dy: number;
  before_bbox: BBox;
  after_bbox: BBox;
  reason: string;
}

export interface ReflowPlanResult {
  ok: boolean;
  sheet_overflow: boolean;
  moves: PlannedClusterMove[];
  used_gap: number;
  suggested_sheet_size?: string;
  suggested_split_clusters?: string[];
  notes: string[];
}

// A4 = 1170x825 (official), A3 = 1655x1170 (measured live); kept in sync with edaGeometry SHEET_PRESETS.
const SHEET_SIZE_ORDER: Array<{ name: string; width: number; height: number }> = [
  { name: 'A4', width: 1170, height: 825 },
  { name: 'A3', width: 1655, height: 1170 },
  { name: 'A2', width: 2335, height: 1650 },
  { name: 'A1', width: 3305, height: 2335 },
  { name: 'A0', width: 4675, height: 3305 },
];

function isRectValidInSheet(box: BBox, safeArea: SheetSafeArea, edgePad = 15): boolean {
  if (!safeArea.has_sheet || !safeArea.drawable_bbox) return true;
  const db = safeArea.drawable_bbox;
  if (
    box.minX < db.minX + edgePad ||
    box.maxX > db.maxX - edgePad ||
    box.minY < db.minY + edgePad ||
    box.maxY > db.maxY - edgePad
  ) {
    return false;
  }
  if (safeArea.title_block_bbox) {
    const tb = expandBBox(safeArea.title_block_bbox, 15);
    if (bboxesOverlap(box, tb)) return false;
  }
  return true;
}

function framedClusterBBox(content: BBox, padSide: number, padTop: number): BBox {
  return {
    minX: roundHalf(content.minX - padSide),
    minY: roundHalf(content.minY - padSide),
    maxX: roundHalf(content.maxX + padSide),
    maxY: roundHalf(content.maxY + padTop),
  };
}

function packRowsInSheet(
  items: ClusterLayoutBox[],
  safeArea: SheetSafeArea,
  gap: number,
  padSide: number,
  padTop: number,
  edgePad = 15,
): { fits: boolean; placements: Map<string, { dx: number; dy: number; after: BBox }> } {
  const db = safeArea.drawable_bbox ?? { minX: 25, minY: 25, maxX: 1140, maxY: 800 };
  // Always round usable sheet bounds strictly INWARD to the 10-grid so rounding never causes false overflows!
  const usableMinX = Math.ceil((db.minX + edgePad) / 10) * 10;
  const usableMaxX = Math.floor((db.maxX - edgePad) / 10) * 10;
  const usableMinY = Math.ceil((db.minY + edgePad) / 10) * 10;
  const usableMaxY = Math.floor((db.maxY - edgePad) / 10) * 10;
  const tb = safeArea.title_block_bbox ? expandBBox(safeArea.title_block_bbox, 15) : undefined;

  type PlacedRowItem = {
    item: ClusterLayoutBox;
    framedW: number;
    framedH: number;
    targetMinX: number;
    targetMaxY: number;
  };

  const rows: Array<{ yTop: number; height: number; maxXAllowed: number; entries: PlacedRowItem[] }> = [];
  let curTopY = usableMaxY;
  let curX = usableMinX;
  let rowHeight = 0;
  let curRowEntries: PlacedRowItem[] = [];

  const getRowMaxX = (rowTopY: number, neededH: number): number => {
    if (!tb) return usableMaxX;
    const rowBottomY = rowTopY - neededH;
    if (rowBottomY < tb.maxY) {
      return Math.min(usableMaxX, snapGrid(tb.minX - 10, 10));
    }
    return usableMaxX;
  };

  for (const item of items) {
    const fb = framedClusterBBox(item.contentBBox, padSide, padTop);
    const w = roundHalf(fb.maxX - fb.minX);
    const h = roundHalf(fb.maxY - fb.minY);

    let maxXAllowed = getRowMaxX(curTopY, Math.max(rowHeight, h));
    if (curRowEntries.length > 0 && curX + w > maxXAllowed) {
      // Flush current row
      rows.push({ yTop: curTopY, height: rowHeight, maxXAllowed, entries: curRowEntries });
      curTopY = snapGrid(curTopY - rowHeight - gap, 10);
      curX = usableMinX;
      rowHeight = 0;
      curRowEntries = [];
      maxXAllowed = getRowMaxX(curTopY, h);
    }

    // Check if item fits at curX, curTopY
    if (curX + w > maxXAllowed || curTopY - h < usableMinY) {
      return { fits: false, placements: new Map() };
    }

    curRowEntries.push({
      item,
      framedW: w,
      framedH: h,
      targetMinX: curX,
      targetMaxY: curTopY,
    });
    curX = snapGrid(curX + w + gap, 10);
    rowHeight = Math.max(rowHeight, h);
  }

  if (curRowEntries.length > 0) {
    rows.push({
      yTop: curTopY,
      height: rowHeight,
      maxXAllowed: getRowMaxX(curTopY, rowHeight),
      entries: curRowEntries,
    });
  }

  // Vertically center rows nicely inside the upper zone if there is spare room and all rows stay valid
  const placements = new Map<string, { dx: number; dy: number; after: BBox }>();
  const allBoxes: BBox[] = [];
  for (const row of rows) {
    // Center row horizontally within its allowed width if generous spare room exists
    const rowRight =
      row.entries.length > 0
        ? row.entries[row.entries.length - 1].targetMinX +
          row.entries[row.entries.length - 1].framedW
        : usableMinX;
    const freeX = Math.max(0, row.maxXAllowed - rowRight);
    const centerShiftX = snapGrid(freeX / 2, 10);

    for (const e of row.entries) {
      const fb = framedClusterBBox(e.item.contentBBox, padSide, padTop);
      // Vertically center shorter items in the same row
      const rowCenterDrop = snapGrid((row.height - e.framedH) / 2, 10);
      const targetFramedMinX = e.targetMinX + centerShiftX;
      const targetFramedMaxY = e.targetMaxY - rowCenterDrop;
      // Round dy downward (never exceed usableMaxY) and dx inward so off-grid bbox edges never trip edgePad!
      let dx = Math.ceil((targetFramedMinX - fb.minX) / 10) * 10;
      if (fb.maxX + dx > row.maxXAllowed) {
        dx = Math.floor((row.maxXAllowed - fb.maxX) / 10) * 10;
      }
      const dy = Math.floor((targetFramedMaxY - fb.maxY) / 10) * 10;
      const afterContent = shiftBBox(e.item.contentBBox, dx, dy);
      const afterFramed = framedClusterBBox(afterContent, padSide, padTop);
      if (!isRectValidInSheet(afterFramed, safeArea, edgePad - 5)) {
        return { fits: false, placements: new Map() };
      }
      placements.set(e.item.id, { dx, dy, after: afterContent });
      allBoxes.push(afterFramed);
    }
  }

  // Optional gentle vertical centering if entire packed union stays above title block
  const union = mergeBBoxes(allBoxes);
  if (union) {
    const floorY = tb && union.maxX > tb.minX ? tb.maxY + 10 : usableMinY;
    const freeY = Math.max(0, union.minY - floorY);
    const shiftDown = snapGrid(freeY / 2, 10);
    if (shiftDown >= 20) {
      let allSafe = true;
      for (const [, p] of placements.entries()) {
        const cand = framedClusterBBox(shiftBBox(p.after, 0, -shiftDown), padSide, padTop);
        if (!isRectValidInSheet(cand, safeArea, edgePad - 5)) {
          allSafe = false;
          break;
        }
      }
      if (allSafe) {
        for (const [id, p] of placements.entries()) {
          placements.set(id, {
            dx: p.dx,
            dy: p.dy - shiftDown,
            after: shiftBBox(p.after, 0, -shiftDown),
          });
        }
      }
    }
  }

  return { fits: true, placements };
}

function suggestSheetSizeForClusters(
  items: ClusterLayoutBox[],
  gap: number,
  padSide: number,
  padTop: number,
  showTitleBlock = true,
): string {
  for (const preset of SHEET_SIZE_ORDER) {
    const fakeSafe: SheetSafeArea = {
      has_sheet: true,
      page_size: preset.name,
      show_title_block: showTitleBlock,
      drawable_bbox: { minX: 25, minY: 25, maxX: preset.width - 25, maxY: preset.height - 25 },
      ...(showTitleBlock
        ? {
            title_block_bbox: {
              minX: preset.width - 25 - 665,
              minY: 25,
              maxX: preset.width - 25,
              maxY: 190,
            },
          }
        : {}),
    };
    if (packRowsInSheet(items, fakeSafe, gap, padSide, padTop).fits) {
      return preset.name;
    }
  }
  return 'A0（或拆分为多张原理图页）';
}

/**
 * Order independent physical clusters in natural schematic reading flow (left -> right, top -> bottom):
 * power/signal inlets (connectors, VBUS/VBAT) -> charging/core ICs -> downstream regulators/peripherals.
 */
export function orderClustersByElectricalFlow(
  clusters: DiscoveredCluster[],
  pageData: { flagsAndPorts: PageFlagPortItem[]; obstacles: PlacedObstacle[] },
): string[] {
  const fpById = new Map(pageData.flagsAndPorts.map((fp) => [fp.primitiveId, fp]));
  const obsById = new Map(pageData.obstacles.map((o) => [o.primitiveId, o]));
  const rankOf = (cl: DiscoveredCluster): [number, number, number] => {
    const hasConnector = cl.refs.some((r) => /^J\d+/i.test(r));
    const fps = cl.flagPortIds
      .map((id) => fpById.get(id))
      .filter((x): x is PageFlagPortItem => Boolean(x));
    const flagNets = fps.map((fp) => fp.net.toUpperCase());
    const hasInletPower = flagNets.some((n) => /^(VBUS|VIN|VBAT|DC_IN|PWR_IN|5V_IN)/.test(n));
    const hasMidPower = flagNets.some((n) => /^(VSYS|VCC_PRE|VCHG)/.test(n));
    const hasInPort = fps.some((fp) => fp.kind === 'netport' && fp.direction === 'IN');
    const hasOutPort = fps.some((fp) => fp.kind === 'netport' && fp.direction === 'OUT');
    const maxPins = cl.componentIds.reduce((m, id) => Math.max(m, obsById.get(id)?.pinCount ?? 0), 0);

    let tier = 2;
    if (hasConnector && hasInletPower) tier = 0;
    else if (hasConnector && !hasOutPort) tier = 0;
    else if (hasInletPower && hasMidPower) tier = 1;
    else if (hasInPort && !hasOutPort) tier = 1;
    else if (maxPins >= 16) tier = 2;
    else if (hasOutPort && !hasInPort) tier = 3;
    else if (hasConnector && hasOutPort) tier = 4;

    const yBand = -Math.round(cl.contentBBox.maxY / 300);
    return [tier, yBand, cl.contentBBox.minX];
  };
  return clusters
    .slice()
    .sort((a, b) => {
      const ra = rankOf(a);
      const rb = rankOf(b);
      return ra[0] - rb[0] || ra[1] - rb[1] || ra[2] - rb[2] || a.id.localeCompare(b.id);
    })
    .map((c) => c.id);
}

export function planHomingAndReflow(
  clusters: ClusterLayoutBox[],
  safeArea: SheetSafeArea,
  options: {
    mode: 'home_only' | 'reflow';
    moduleGap?: number;
    framePadSide?: number;
    framePadTop?: number;
    clusterOrder?: string[];
    explicitMoves?: Array<{ cluster_id: string; dx: number; dy: number }>;
  },
): ReflowPlanResult {
  const requestedGap = Math.max(40, options.moduleGap ?? 110);
  const padSide = options.framePadSide ?? 35;
  const padTop = options.framePadTop ?? 55;
  const notes: string[] = [];

  if (clusters.length === 0) {
    return { ok: true, sheet_overflow: false, moves: [], used_gap: requestedGap, notes: ['当前页无器件模块'] };
  }

  // Handle explicit manual moves first if caller specified them
  if (Array.isArray(options.explicitMoves) && options.explicitMoves.length > 0) {
    const byId = new Map(clusters.map((c) => [c.id, c]));
    const moves: PlannedClusterMove[] = [];
    for (const em of options.explicitMoves) {
      const cl = byId.get(em.cluster_id);
      if (!cl) {
        notes.push(`未找到模块岛 ${em.cluster_id}，已跳过`);
        continue;
      }
      const dx = snapGrid(em.dx, 5);
      const dy = snapGrid(em.dy, 5);
      if (dx === 0 && dy === 0) continue;
      const after = shiftBBox(cl.contentBBox, dx, dy);
      if (!isRectValidInSheet(framedClusterBBox(after, padSide, padTop), safeArea, 10)) {
        notes.push(`警告：显式移动 ${em.cluster_id} 后可能靠近或超出图框边界`);
      }
      moves.push({
        cluster_id: cl.id,
        dx,
        dy,
        before_bbox: cl.contentBBox,
        after_bbox: after,
        reason: '显式指定刚体平移',
      });
    }
    return { ok: true, sheet_overflow: false, moves, used_gap: requestedGap, notes };
  }

  // Reorder if clusterOrder provided
  let ordered = [...clusters];
  if (Array.isArray(options.clusterOrder) && options.clusterOrder.length > 0) {
    const rank = new Map(options.clusterOrder.map((id, i) => [id.toLowerCase(), i]));
    ordered.sort((a, b) => {
      const ra = rank.get(a.id.toLowerCase()) ?? 9999;
      const rb = rank.get(b.id.toLowerCase()) ?? 9999;
      return ra - rb;
    });
  }

  if (options.mode === 'home_only') {
    // Identify valid stationary clusters vs violating clusters (out-of-sheet / hit title block / overlapping)
    const framedBoxes = new Map<string, BBox>();
    for (const c of ordered) {
      framedBoxes.set(c.id, framedClusterBBox(c.contentBBox, padSide, padTop));
    }

    const badIds = new Set<string>();
    for (const c of ordered) {
      const fb = framedBoxes.get(c.id)!;
      if (!isRectValidInSheet(fb, safeArea, 10)) {
        badIds.add(c.id);
      }
    }
    for (let i = 0; i < ordered.length; i++) {
      for (let j = i + 1; j < ordered.length; j++) {
        const a = ordered[i];
        const b = ordered[j];
        if (bboxesOverlap(expandBBox(a.contentBBox, 20), expandBBox(b.contentBBox, 20))) {
          badIds.add(b.id);
        }
      }
    }

    if (badIds.size === 0) {
      return {
        ok: true,
        sheet_overflow: false,
        moves: [],
        used_gap: requestedGap,
        notes: ['全部模块均在安全图框内且无重叠，无需出页归位。'],
      };
    }

    // Try minimal-disturbance homing for ONLY the bad clusters around stationary ones
    const stationaryBoxes: BBox[] = ordered
      .filter((c) => !badIds.has(c.id))
      .map((c) => framedBoxes.get(c.id)!);

    const db = safeArea.drawable_bbox ?? { minX: 25, minY: 25, maxX: 1140, maxY: 800 };
    const minimalMoves: PlannedClusterMove[] = [];
    let minimalOk = true;

    for (const c of ordered.filter((x) => badIds.has(x.id))) {
      const fb = framedBoxes.get(c.id)!;
      const w = fb.maxX - fb.minX;
      const h = fb.maxY - fb.minY;
      const origCx = (fb.minX + fb.maxX) / 2;
      const origCy = (fb.minY + fb.maxY) / 2;

      let bestCand: { dx: number; dy: number; dist: number; afterFramed: BBox } | undefined;
      const step = 30;
      for (let y = snapGrid(db.maxY - 15, 10); y - h >= db.minY + 15; y -= step) {
        for (let x = snapGrid(db.minX + 15, 10); x + w <= db.maxX - 15; x += step) {
          const dx = snapGrid(x - fb.minX, 10);
          const dy = snapGrid(y - fb.maxY, 10);
          const candFramed = shiftBBox(fb, dx, dy);
          if (!isRectValidInSheet(candFramed, safeArea, 10)) continue;
          const collides = stationaryBoxes.some((sb) =>
            bboxesOverlap(expandBBox(candFramed, 25), sb),
          );
          if (collides) continue;
          const cx = (candFramed.minX + candFramed.maxX) / 2;
          const cy = (candFramed.minY + candFramed.maxY) / 2;
          const dist = Math.hypot(cx - origCx, cy - origCy);
          if (!bestCand || dist < bestCand.dist) {
            bestCand = { dx, dy, dist, afterFramed: candFramed };
          }
        }
      }

      if (!bestCand) {
        minimalOk = false;
        break;
      }
      stationaryBoxes.push(bestCand.afterFramed);
      minimalMoves.push({
        cluster_id: c.id,
        dx: bestCand.dx,
        dy: bestCand.dy,
        before_bbox: c.contentBBox,
        after_bbox: shiftBBox(c.contentBBox, bestCand.dx, bestCand.dy),
        reason: '出页/撞标题栏/重叠模块刚体归位',
      });
    }

    if (minimalOk) {
      return {
        ok: true,
        sheet_overflow: false,
        moves: minimalMoves,
        used_gap: requestedGap,
        notes: [`已对 ${minimalMoves.length} 个越界或碰撞模块规划最小扰动刚体归位。`],
      };
    }

    // Fall through to full reflow check if stationary layout left no slot
    notes.push('局部空位不足以直接塞回越界模块，已尝试全页宽松重排测算。');
  }

  // Full reflow mode: try generous gap first, step down gently before declaring overflow
  const gapCandidates = Array.from(new Set([requestedGap, 90, 65, 45])).filter(
    (g) => g <= requestedGap,
  );
  for (const gap of gapCandidates) {
    const packed = packRowsInSheet(ordered, safeArea, gap, padSide, padTop);
    if (packed.fits) {
      const moves: PlannedClusterMove[] = [];
      for (const c of ordered) {
        const p = packed.placements.get(c.id);
        if (!p) continue;
        if (p.dx === 0 && p.dy === 0) continue;
        moves.push({
          cluster_id: c.id,
          dx: p.dx,
          dy: p.dy,
          before_bbox: c.contentBBox,
          after_bbox: p.after,
          reason: options.mode === 'reflow' ? `整页宽松版面重排 (gap=${gap})` : `整页联动归位 (gap=${gap})`,
        });
      }
      if (gap < requestedGap) {
        notes.push(`按默认间距 ${requestedGap} 较紧凑，已自适应调整至 ${gap} 以完整容纳入当前 ${safeArea.page_size ?? 'A4'} 图幅。`);
      }
      return {
        ok: true,
        sheet_overflow: false,
        moves,
        used_gap: gap,
        notes,
      };
    }
  }

  // Genuine sheet overflow — NEVER cram/overlap!
  const suggestedSize = suggestSheetSizeForClusters(
    ordered,
    Math.max(80, requestedGap),
    padSide,
    padTop,
    safeArea.show_title_block !== false,
  );
  // Suggest splitting out trailing/peripheral clusters until remaining clusters fit
  const splitCandidates: string[] = [];
  const remaining = [...ordered];
  while (remaining.length > 1) {
    const popped = remaining.pop()!;
    splitCandidates.push(popped.id);
    if (packRowsInSheet(remaining, safeArea, 80, padSide, padTop).fits) {
      break;
    }
  }

  const overflowNotes: string[] = [
    `当前图幅 (${safeArea.page_size ?? 'A4'}) 无法在不叠图的前提下容纳本页全部 ${ordered.length} 个模块。`,
    `建议方案 A：调用 eda_sch_edit(action="update_page", page_properties={ page_size: "${suggestedSize}", show_title_block: false }) 将图幅放大至 ${suggestedSize} 并关闭明细表；`,
  ];
  if (splitCandidates.length > 0) {
    overflowNotes.push(
      `建议方案 B：将外设/独立模块 [${splitCandidates.join(', ')}] 拆分至新原理图页。`,
    );
  }

  return {
    ok: false,
    sheet_overflow: true,
    moves: [],
    used_gap: requestedGap,
    suggested_sheet_size: suggestedSize,
    suggested_split_clusters: splitCandidates,
    notes: overflowNotes,
  };
}
