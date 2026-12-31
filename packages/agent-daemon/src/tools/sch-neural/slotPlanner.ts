// Extracted from schNeuralAdvisor.ts
import { dirVectorFromRotation, estimateDraftComponentEnvelope, mergeBBoxes, normalizeRotation90, roundHalf, transformLocalBBox, transformLocalPoint, type BBox, type PlacedObstacle, type Point2D, type SheetSafeArea, type SymbolGeometry } from '../edaGeometry.js';
import { type AttachSide, isLocalSeriesRailNet, isPolarizedSchComponent } from './schema.js';
import type { DraftComponentInput, DraftLayoutPrior, DraftNetInput, DraftPlannedSlot, InternalDraftComp, InternalDraftNet } from './draftContracts.js';
import { buildDraftTensors } from './draftTensors.js';
import { type WeavePatternInfo, extractWeavePatterns, pinSideAfterRotation } from './draftWeaveAndOrder.js';

export interface OrthogonalSlotPlannerOptions {
  /** Optional raw component + net specs to unlock exact anchor-pin alignment, port corridors & Weave grouping */
  components?: readonly DraftComponentInput[];
  nets?: readonly DraftNetInput[];
  /** Corridor scale multiplier (default 1.0; virtual Draft-Judge compares 1.0 vs 1.25) */
  corridorScale?: number;
  /** Where to place decoupling cap banks: 'beside_pin' (near VIN/VOUT) or 'below_bank' (aligned row under IC) */
  decouplePlacement?: 'beside_pin' | 'below_bank';
  /** Inter-block gap during drafting desk placement (default 220 so blocks wire in isolation before tidy pack-back) */
  blockGap?: number;
}

export function bboxForPlacedSymbol(
  cx: number,
  cy: number,
  rot: 0 | 90 | 180 | 270,
  geom?: SymbolGeometry,
  fallbackW = 60,
  fallbackH = 40,
): BBox {
  if (geom) {
    return transformLocalBBox(geom.fullBBox, cx, cy, rot, false);
  }
  const w = rot === 90 || rot === 270 ? fallbackH : fallbackW;
  const h = rot === 90 || rot === 270 ? fallbackW : fallbackH;
  return { minX: cx - w / 2, minY: cy - h / 2, maxX: cx + w / 2, maxY: cy + h / 2 };
}

function worldPinForPlacedSymbol(
  cx: number,
  cy: number,
  rot: 0 | 90 | 180 | 270,
  pinNumber: string,
  geom?: SymbolGeometry,
): { x: number; y: number; rotation: 0 | 90 | 180 | 270; side: AttachSide } | null {
  if (!geom) return null;
  const up = pinNumber.trim().toUpperCase();
  const gp =
    geom.pins.find((p) => p.pinNumber.toUpperCase() === up) ??
    geom.pins.find((p) => p.pinName.toUpperCase() === up);
  if (!gp) return null;
  const pt = transformLocalPoint(gp.x, gp.y, cx, cy, rot, false);
  const wRot = normalizeRotation90(gp.rotation + rot);
  return {
    x: pt.x,
    y: pt.y,
    rotation: wRot,
    side: pinSideAfterRotation(gp.x, gp.y, gp.rotation, rot),
  };
}

/**
 * Post-placement 2-pin non-polarized orientation optimizer.
 * Given exact placed `(x, y)` coordinates within a block, tests `rot` vs `(rot + 180) % 360`
 * for symmetric 2-pin components (`R`, `C`, `L`, `FB`, `XTAL`, non-polarized) whose pins have
 * equal power/GND priority (e.g. series resistors `R6`/`R8`/`R10`, crystals `Y1`, feedback `R9`),
 * flipping 180° whenever that strictly brings pins closer to their connected neighbor pins —
 * completely eliminating backwards wrap-around pretzels!
 */
function optimizeBlock2PinOrientations(
  slots: DraftPlannedSlot[],
  compByRef: ReadonlyMap<string, InternalDraftComp>,
  netByName: ReadonlyMap<string, InternalDraftNet>,
  geomByRef?: ReadonlyMap<string, SymbolGeometry>,
  lockedRefs?: ReadonlySet<string>,
): string[] {
  const flipped: string[] = [];
  if (!geomByRef || slots.length < 2) return flipped;

  const slotByRef = new Map(slots.map((s) => [s.ref.toUpperCase(), s]));
  const compByIdx = new Map<number, InternalDraftComp>();
  for (const c of compByRef.values()) compByIdx.set(c.idx, c);

  const neighborCentroid = (net: InternalDraftNet, excludeRefUp: string): Point2D | null => {
    let sx = 0;
    let sy = 0;
    let count = 0;
    for (const { ci, pinNum } of net.pinRefs) {
      const peerComp = compByIdx.get(ci);
      if (!peerComp) continue;
      const peerUp = peerComp.ref.toUpperCase();
      if (peerUp === excludeRefUp) continue;
      const peerSlot = slotByRef.get(peerUp);
      if (!peerSlot) continue;
      const peerGeom = geomByRef.get(peerComp.ref) ?? geomByRef.get(peerUp);
      const wp = worldPinForPlacedSymbol(peerSlot.x, peerSlot.y, peerSlot.rotation, pinNum, peerGeom);
      if (wp) {
        sx += wp.x;
        sy += wp.y;
      } else {
        sx += peerSlot.x;
        sy += peerSlot.y;
      }
      count++;
    }
    return count > 0 ? { x: sx / count, y: sy / count } : null;
  };

  for (const sl of slots) {
    const refUp = sl.ref.toUpperCase();
    if (lockedRefs?.has(refUp)) continue;
    const comp = compByRef.get(sl.ref);
    const geom = geomByRef.get(sl.ref) ?? geomByRef.get(refUp);
    if (!comp || !geom || geom.pins.length !== 2 || comp.pins.length !== 2) continue;
    const isPassive2Pin =
      comp.category === 'R' ||
      comp.category === 'C' ||
      comp.category === 'L' ||
      comp.category === 'FB' ||
      comp.category === 'XTAL';
    const isSeriesDiodeOrLed = comp.category === 'D';
    if (!isPassive2Pin && !isSeriesDiodeOrLed) continue;

    const [p0, p1] = comp.pins;
    const n0 = p0.netName ? netByName.get(p0.netName) : undefined;
    const n1 = p1.netName ? netByName.get(p1.netName) : undefined;
    if (!n0 || !n1 || n0.name === n1.name) continue;

    const curRot = normalizeRotation90(sl.rotation);
    const flipRot = normalizeRotation90(curRot + 180);

    // 1. Vertical 2-pin non-polarized passive carrying a global power or GND rail (e.g. R8 VBAT_1S -> VBAT_CAP_NODE):
    //    strictly enforce global positive power UP and GND DOWN so standalone/series power resistors never land upside-down!
    if (isPassive2Pin && !isPolarizedSchComponent(comp.category, comp.value, comp.libId)) {
      const n0GlobalPosPwr = n0.isPower && !n0.isGnd && !n0.isNegRail && !isLocalSeriesRailNet(n0.name);
      const n1GlobalPosPwr = n1.isPower && !n1.isGnd && !n1.isNegRail && !isLocalSeriesRailNet(n1.name);
      if (
        n0GlobalPosPwr !== n1GlobalPosPwr ||
        n0.isPower !== n1.isPower ||
        n0.isGnd !== n1.isGnd ||
        n0.isNegRail !== n1.isNegRail
      ) {
        const wp0 = worldPinForPlacedSymbol(sl.x, sl.y, curRot, p0.number, geom);
        const wp1 = worldPinForPlacedSymbol(sl.x, sl.y, curRot, p1.number, geom);
        if (wp0 && wp1 && Math.abs(wp0.x - wp1.x) <= 2 && Math.abs(wp0.y - wp1.y) >= 10) {
          const p0PosPower = n0GlobalPosPwr || (n0.isPower && !n0.isGnd && !n0.isNegRail && !n1.isPower);
          const p1PosPower = n1GlobalPosPwr || (n1.isPower && !n1.isGnd && !n1.isNegRail && !n0.isPower);
          const powerWrongWay =
            (p0PosPower && !p1PosPower && wp0.y < wp1.y) ||
            (p1PosPower && !p0PosPower && wp1.y < wp0.y);
          const gndWrongWay =
            (n0.isGnd && !n1.isGnd && wp0.y > wp1.y) ||
            (n1.isGnd && !n0.isGnd && wp1.y > wp0.y);
          if (powerWrongWay || gndWrongWay) {
            sl.rotation = flipRot;
            sl.pose_note = `按上正下地极性自动纠正 ${flipRot}°（消除倒置电源/地符）`;
            flipped.push(sl.ref);
          }
        }
        continue;
      }
    } else if (n0.isPower !== n1.isPower || n0.isGnd !== n1.isGnd || n0.isNegRail !== n1.isNegRail) {
      // Polarized 2-pin component across Power/GND (e.g. shunt LED or polarized cap): preserve schematic polarity
      continue;
    }

    if (isPassive2Pin && isPolarizedSchComponent(comp.category, comp.value, comp.libId)) continue;

    // 2. Equal-priority signal 2-pin components (non-polarized passives AND series diodes/LEDs like D2):
    //    rotating 180° preserves pin numbering (A/K) while pointing each pin toward its actual connected neighbor!
    const c0 = neighborCentroid(n0, refUp);
    const c1 = neighborCentroid(n1, refUp);
    if (!c0 && !c1) continue;

    const evalCost = (rot: 0 | 90 | 180 | 270): number => {
      const wp0 = worldPinForPlacedSymbol(sl.x, sl.y, rot, p0.number, geom);
      const wp1 = worldPinForPlacedSymbol(sl.x, sl.y, rot, p1.number, geom);
      if (!wp0 || !wp1) return 1e9;
      let cost = 0;
      if (c0) cost += Math.abs(wp0.x - c0.x) + Math.abs(wp0.y - c0.y);
      if (c1) cost += Math.abs(wp1.x - c1.x) + Math.abs(wp1.y - c1.y);
      return cost;
    };

    // When both neighbor centroids sit on the same side of the 2-pin component along its pin axis
    // (e.g. c0.x < c1.x <= xL < xR), L1 Manhattan sums are mathematically identical for 0° and 180°
    // even though one orientation crosses wires / wraps around the body ("pretzel").
    // Breaking L1 ties by signed pin-axis alignment `(wp1 - wp0) · (c1 - c0)` (equivalent to
    // minimizing squared Euclidean distance) strictly picks the non-crossing orientation.
    const evalAxisAlignment = (rot: 0 | 90 | 180 | 270): number => {
      if (!c0 || !c1) return 0;
      const wp0 = worldPinForPlacedSymbol(sl.x, sl.y, rot, p0.number, geom);
      const wp1 = worldPinForPlacedSymbol(sl.x, sl.y, rot, p1.number, geom);
      if (!wp0 || !wp1) return 0;
      const dx = wp1.x - wp0.x;
      const dy = wp1.y - wp0.y;
      const span = Math.hypot(dx, dy);
      if (span < 1) return 0;
      return (dx * (c1.x - c0.x) + dy * (c1.y - c0.y)) / span;
    };

    const curCost = evalCost(curRot);
    const flipCost = evalCost(flipRot);
    const l1ClearlyBetter = flipCost + 5 < curCost;
    const l1TiedAxisBetter =
      c0 != null &&
      c1 != null &&
      Math.abs(flipCost - curCost) <= 5 &&
      evalAxisAlignment(flipRot) > evalAxisAlignment(curRot) + 10;

    if (l1ClearlyBetter || l1TiedAxisBetter) {
      sl.rotation = flipRot;
      sl.pose_note = `按邻居引脚朝向自动翻转 ${flipRot}°（消除绕背走线）`;
      flipped.push(sl.ref);
    }
  }
  return flipped;
}

/**
 * Public helper for `schBlockSandbox`: auto-orients non-polarized 2-pin passives in a block
 * based on exact neighbor pin positions (skipping any ref whose rotation was explicitly overridden).
 */
export function autoOrient2PinSlots(
  slots: Array<{ ref: string; x: number; y: number; rotation: 0 | 90 | 180 | 270; value?: string; libId?: string }>,
  nets: readonly DraftNetInput[],
  geomByRef: ReadonlyMap<string, SymbolGeometry>,
  lockedRefs?: ReadonlySet<string>,
): string[] {
  const built = buildDraftTensors(
    slots.map((s) => ({
      ref: s.ref,
      value: s.value ?? '',
      libId: s.libId ?? '',
      geometry: geomByRef.get(s.ref) ?? geomByRef.get(s.ref.toUpperCase()),
    })),
    nets,
  );
  const compByRef = new Map(built.comps.map((c) => [c.ref, c]));
  const netByName = new Map(built.nets.map((n) => [n.name, n]));
  const wrapped: DraftPlannedSlot[] = slots.map((s) => ({
    ref: s.ref,
    x: s.x,
    y: s.y,
    rotation: s.rotation,
    block_id: 0,
  }));
  const flipped = optimizeBlock2PinOrientations(wrapped, compByRef, netByName, geomByRef, lockedRefs);
  for (let i = 0; i < slots.length; i++) {
    slots[i].rotation = wrapped[i].rotation;
  }
  return flipped;
}

/**
 * Corridor-aware deterministic orthogonal slot planner guided by `Draft` prior.
 * Features:
 *  - Anchor-first macro ordering (left -> right by inlet/DAG flow, wrapping cleanly to lower rows on A3/A4)
 *  - Generous IC wiring corridors (`>= 160` + extra `+140` on NetPort-bearing sides)
 *  - Exact pin-side alignment with `±20` perpendicular T-branch offset & stagger for pull-ups/pull-downs/dividers
 *  - Aligned horizontal decoupling banks (beside VIN/VOUT pin or cleanly below large ICs)
 *  - Vertical rail stacking for LED+R indicator chains
 *  - Hard zero-overlap, title-block avoidance, and 10-unit (100-mil) grid snapping
 */
export function planOrthogonalSlotsFromDraft(
  prior: DraftLayoutPrior,
  safeArea: SheetSafeArea,
  existingObstacles: readonly PlacedObstacle[],
  startHint?: { x?: number; y?: number },
  geomByRef?: ReadonlyMap<string, SymbolGeometry>,
  opts: OrthogonalSlotPlannerOptions = {},
): DraftPlannedSlot[] {
  const area = safeArea.recommended_main_area ?? safeArea.drawable_bbox ?? {
    minX: 40,
    minY: 215,
    maxX: 1130,
    maxY: 785,
  };
  const titleBlock = safeArea.show_title_block === false ? undefined : safeArea.title_block_bbox;
  const snap10 = (v: number) => Math.round(v / 10) * 10;
  const scale = Math.max(0.85, Math.min(1.6, opts.corridorScale ?? 1.0));
  const decMode = opts.decouplePlacement ?? 'beside_pin';

  const byRef = new Map(prior.components.map((c) => [c.ref, c]));
  const existingBoxes: BBox[] = existingObstacles.map((o) => o.fullBBox);

  // Reconstruct lightweight net & pattern tables when components/nets are provided
  const built =
    opts.components && opts.components.length > 0
      ? buildDraftTensors(opts.components, opts.nets)
      : null;
  const patterns = built ? extractWeavePatterns(built.comps, built.nets) : new Map<number, WeavePatternInfo>();
  const compByRef = built ? new Map(built.comps.map((c) => [c.ref, c])) : new Map<string, InternalDraftComp>();
  const netByName = built ? new Map(built.nets.map((n) => [n.name, n])) : new Map<string, InternalDraftNet>();
  const netPolicyByName = new Map(prior.nets.map((n) => [n.net, n.policy]));

  // Single consistent predicate shared with `buildDraftWiringGuide`:
  // Only actual NetPort nets reserve NetPort corridors (never intra-block 2-4 part local wires or same-side self-loops!).
  const isNaturalPortNet = (
    net: InternalDraftNet,
    comps: readonly InternalDraftComp[],
    blockOfRef: ReadonlyMap<string, number>,
  ): boolean => {
    if (net.isPower || net.isGnd || net.isNegRail) return false;
    if (net.pinRefs.length <= 1) return true; // cross-page single-pin signal
    const blocks = new Set(net.compIndices.map((idx) => blockOfRef.get(comps[idx].ref)));
    if (blocks.size > 1) return true; // inter-block signal ALWAYS uses NetPort!
    if (net.compIndices.length === 1 && net.pinRefs.length >= 2) {
      // Same-IC multi-pin net: direct wire if on the SAME side (e.g. DIV2_FB on U2 left),
      // NetPort only if jumping across opposite sides of the IC (e.g. U3.6 left -> U3.11 right).
      const comp = comps[net.compIndices[0]];
      const sides = new Set(
        net.pinRefs
          .map(({ pinNum }) => comp.pins.find((p) => p.number === pinNum)?.libSide)
          .filter((s): s is AttachSide => Boolean(s)),
      );
      return sides.size >= 2;
    }
    return net.compIndices.length >= 5;
  };

  // Measure EXACT per-side NetPort corridor requirement from real port names on each (comp, side)
  const portBearingSides = new Map<string, Set<AttachSide>>();
  const portCorridorByCompSide = new Map<string, number>();
  if (built) {
    const blockOfRef = new Map(prior.components.map((c) => [c.ref, c.block_id]));
    for (const c of built.comps) {
      if (c.pins.length < 3) continue;
      const sides = new Set<AttachSide>();
      const maxLenBySide = new Map<AttachSide, number>();
      for (const sp of c.pins) {
        if (!sp.netName) continue;
        const net = netByName.get(sp.netName);
        if (!net || !isNaturalPortNet(net, built.comps, blockOfRef)) continue;
        sides.add(sp.libSide);
        const cur = maxLenBySide.get(sp.libSide) ?? 0;
        maxLenBySide.set(sp.libSide, Math.max(cur, net.name.length));
      }
      if (sides.size > 0) portBearingSides.set(c.ref, sides);
      for (const [side, maxLen] of maxLenBySide.entries()) {
        // Lead wire (25) + NetPort glyph+text (20 + maxLen * 7) + breathing clearance (25)
        portCorridorByCompSide.set(`${c.ref}:${side}`, snap10(45 + Math.min(20, maxLen) * 7 + 25));
      }
    }
  }

  const getPortCorridor = (ref: string, side: AttachSide): number =>
    portCorridorByCompSide.get(`${ref}:${side}`) ?? 0;

  const boxesOverlap = (a: BBox, b: BBox, pad: number): boolean =>
    a.minX - pad < b.maxX && a.maxX + pad > b.minX && a.minY - pad < b.maxY && a.maxY + pad > b.minY;

  // Single-source physical envelope including Ref/Value text, power/GND flags, AND exact side-specific NetPort reach!
  const envelopeForPlacedSymbol = (
    ref: string,
    cx: number,
    cy: number,
    rot: 0 | 90 | 180 | 270,
    geom?: SymbolGeometry,
  ): { fullBox: BBox; envBox: BBox } => {
    const fullBox = bboxForPlacedSymbol(cx, cy, rot, geom);
    const bodyBox = geom ? transformLocalBBox(geom.bodyBBox, cx, cy, rot, false) : fullBox;
    const comp = compByRef.get(ref);
    const pinCount = comp?.pins.length ?? geom?.pins.length ?? 2;
    let hasPowerFlag = false;
    let hasGndFlag = false;
    if (comp) {
      for (const sp of comp.pins) {
        if (!sp.netName) continue;
        const net = netByName.get(sp.netName);
        if (!net) continue;
        if (net.isGnd || net.isNegRail) hasGndFlag = true;
        else if (net.isPower) hasPowerFlag = true;
      }
    }
    const baseEnv = estimateDraftComponentEnvelope(bodyBox, fullBox, pinCount, {
      refText: ref,
      valueText: comp?.value,
      hasPowerFlag,
      hasGndFlag,
      maxLabelLen: 0,
      textExtras: {
        originX: cx,
        originY: cy,
        rotation: rot,
        mirror: false,
        textAnchors: geom?.textAnchors,
        pins: geom?.pins.map((p) => {
          const wp = transformLocalPoint(p.x, p.y, cx, cy, rot, false);
          return { x: wp.x, y: wp.y, rotation: normalizeRotation90(p.rotation + rot) };
        }),
      },
    });
    // Expand ONLY the specific sides that actually carry NetPorts (zero blind symmetric bloat!)
    const leftPort = getPortCorridor(ref, 'L');
    const rightPort = getPortCorridor(ref, 'R');
    const topPort = getPortCorridor(ref, 'T');
    const botPort = getPortCorridor(ref, 'B');
    const envBox: BBox = {
      minX: roundHalf(baseEnv.minX - (leftPort > 0 ? Math.max(45, leftPort - 15) : 0)),
      maxX: roundHalf(baseEnv.maxX + (rightPort > 0 ? Math.max(45, rightPort - 15) : 0)),
      minY: roundHalf(baseEnv.minY - (botPort > 0 ? Math.max(30, botPort - 25) : 0)),
      maxY: roundHalf(baseEnv.maxY + (topPort > 0 ? Math.max(30, topPort - 25) : 0)),
    };
    return { fullBox, envBox };
  };

  // =========================================================================
  // PHASE 1: Local Block Synthesis around (0, 0) — zero sheet-wall distortion,
  //          compact intra-subcircuit pitch, exact pin-side port/flag corridors,
  //          and exact measured `localBBox` per logical block!
  // =========================================================================
  interface SynthesizedBlock {
    block_id: number;
    slots: DraftPlannedSlot[];
    localBBox: BBox;
    width: number;
    height: number;
  }

  const synthesizedBlocks: SynthesizedBlock[] = [];

  for (const blk of prior.blocks) {
    const blkRefs = blk.refs.filter((r) => byRef.has(r));
    if (blkRefs.length === 0) continue;

    const localOccupied: BBox[] = [];
    const localPlacedMap = new Map<
      string,
      { x: number; y: number; rotation: 0 | 90 | 180 | 270; box: BBox; envBox: BBox }
    >();
    const localBoxes: BBox[] = [];
    const localSlots: DraftPlannedSlot[] = [];

    const overlapsLocal = (box: BBox, pad: number): boolean =>
      localOccupied.some((o) => boxesOverlap(box, o, pad));

    const placeLocalFree = (
      ref: string,
      targetX: number,
      targetY: number,
      rot: 0 | 90 | 180 | 270,
      pad = 16,
      stepX = 30,
      stepY = 30,
    ): { x: number; y: number; box: BBox; envBox: BBox } => {
      const geom = geomByRef?.get(ref);
      const tx = snap10(targetX);
      const ty = snap10(targetY);
      const envPad = Math.max(10, Math.round(pad * 0.55));
      for (let ring = 0; ring <= 20; ring++) {
        const offsets: Array<[number, number]> =
          ring === 0
            ? [[0, 0]]
            : [
                [0, -ring * stepY],
                [0, ring * stepY],
                [ring * stepX, 0],
                [-ring * stepX, 0],
                [ring * stepX, -ring * stepY],
                [-ring * stepX, -ring * stepY],
                [ring * stepX, ring * stepY],
                [-ring * stepX, ring * stepY],
              ];
        for (const [ox, oy] of offsets) {
          const cx = snap10(tx + ox);
          const cy = snap10(ty + oy);
          const { fullBox, envBox } = envelopeForPlacedSymbol(ref, cx, cy, rot, geom);
          if (!overlapsLocal(envBox, envPad)) {
            localOccupied.push(envBox);
            return { x: cx, y: cy, box: fullBox, envBox };
          }
        }
      }
      const { fullBox, envBox } = envelopeForPlacedSymbol(ref, tx, ty, rot, geom);
      localOccupied.push(envBox);
      return { x: tx, y: ty, box: fullBox, envBox };
    };

    // Exclude multi-pin XTALs and functional 2-terminal leaf switches (SW1/SW2) from top-level anchors
    const multiPinRefs = blkRefs.filter((r) => {
      const c = compByRef.get(r);
      const g = geomByRef?.get(r);
      const cp = byRef.get(r);
      const pat = c ? patterns.get(c.idx) : undefined;
      if (pat?.anchorRef) return false;
      const isXtalSat = c?.category === 'XTAL' && Boolean(cp?.anchor_ref);
      return !isXtalSat && (c?.pins.length ?? g?.pins.length ?? 0) >= 3;
    });
    const satRefs = blkRefs.filter((r) => !multiPinRefs.includes(r));

    const analyzeSidePowerCorridor = (
      ancRef: string,
      side: AttachSide,
      portCorr: number,
    ): {
      isDenseIcSide: boolean;
      powerPinCount: number;
      corridorWidth: number;
    } => {
      const ancComp = compByRef.get(ancRef);
      if (!ancComp) return { isDenseIcSide: false, powerPinCount: 0, corridorWidth: 0 };
      let sidePinCount = 0;
      let powerPinCount = 0;
      const pwrCountByNet = new Map<string, number>();
      for (const sp of ancComp.pins) {
        if (sp.libSide !== side) continue;
        sidePinCount++;
        if (!sp.netName) continue;
        const n = netByName.get(sp.netName);
        if (n && (n.isPower || n.isGnd || n.isNegRail)) {
          powerPinCount++;
          pwrCountByNet.set(n.name, (pwrCountByNet.get(n.name) ?? 0) + 1);
        }
      }
      const isDenseIcSide = sidePinCount >= 10 || ancComp.pins.length >= 16;
      if (!isDenseIcSide) {
        const legacyPwr = powerPinCount >= 3 ? 95 : powerPinCount >= 2 ? 80 : 0;
        return { isDenseIcSide: false, powerPinCount, corridorWidth: Math.max(portCorr, legacyPwr) };
      }
      let multiPinRailCount = 0;
      let singlePinPwrCount = 0;
      for (const cnt of pwrCountByNet.values()) {
        if (cnt >= 2) multiPinRailCount++;
        else singlePinPwrCount++;
      }
      // Dense multi-pin IC (PMIC/MCU/SoC): reserve full Zone 1 inner corridor for vertical power/GND rails,
      // outer NetPort column, and single-pin LDO staircase so peripheral components never jam into IC rails!
      const railCorr = multiPinRailCount > 0 ? Math.min(100, 30 + multiPinRailCount * 20) : 0;
      const stairCorr =
        singlePinPwrCount >= 5 ? 120 : singlePinPwrCount >= 3 ? 75 : singlePinPwrCount >= 1 ? 35 : 0;
      const corridorWidth = snap10(
        Math.min(250, Math.max(portCorr + railCorr, railCorr + stairCorr, portCorr, 100)),
      );
      return { isDenseIcSide: true, powerPinCount, corridorWidth };
    };

    // 1. Place block's primary multi-pin anchor(s) around local (0, 0)
    let anchorCursorX = 0;
    for (let ai = 0; ai < multiPinRefs.length; ai++) {
      const ref = multiPinRefs[ai];
      const cp = byRef.get(ref)!;
      const geom = geomByRef?.get(ref);
      const rot = cp.suggested_rotation_deg;
      const tmpBox = bboxForPlacedSymbol(0, 0, rot, geom);
      const halfW = (tmpBox.maxX - tmpBox.minX) / 2;

      let targetX = ai === 0 ? 0 : snap10(anchorCursorX + halfW);
      let targetY = 0;

      if (ai > 0 && built) {
        const myComp = compByRef.get(ref);
        const prevRef = multiPinRefs[ai - 1];
        const prevPlaced = localPlacedMap.get(prevRef);
        const prevGeom = geomByRef?.get(prevRef);
        if (myComp && prevPlaced) {
          const prevRightPort = getPortCorridor(prevRef, 'R');
          const sharedYs: number[] = [];
          const sharedOutDxs: number[] = [];
          const sharedOutDys: number[] = [];
          for (const sp of myComp.pins) {
            if (!sp.netName) continue;
            const net = netByName.get(sp.netName);
            if (!net || net.isPower || net.isGnd) continue;
            if (netPolicyByName.get(net.name) === 'net_label') continue;
            const prevComp = compByRef.get(prevRef);
            if (!prevComp) continue;
            for (const pp of prevComp.pins) {
              if (pp.netName === sp.netName) {
                const wp = worldPinForPlacedSymbol(prevPlaced.x, prevPlaced.y, prevPlaced.rotation, pp.number, prevGeom);
                if (wp) {
                  sharedYs.push(wp.y);
                  const pv = dirVectorFromRotation(wp.rotation);
                  sharedOutDxs.push(pv.dx);
                  sharedOutDys.push(pv.dy);
                }
              }
            }
          }
          const meanDx = sharedOutDxs.length > 0 ? sharedOutDxs.reduce((a, b) => a + b, 0) / sharedOutDxs.length : 1;
          const meanDy = sharedOutDys.length > 0 ? sharedOutDys.reduce((a, b) => a + b, 0) / sharedOutDys.length : 0;
          // If a secondary multi-pin part (e.g. power switch SW1) shares NO direct signal nets with the host IC
          // (power-rail-only), give the host IC's right-side signal branches generous clearance instead of parking in their lane!
          const gap =
            sharedYs.length === 0
              ? Math.max(snap10(220 * scale), prevRightPort + 100)
              : Math.max(snap10(130 * scale), prevRightPort + 40);
          if (meanDx < -0.5) {
            targetX = snap10(prevPlaced.box.minX - gap - halfW);
          } else if (meanDy < -0.5 && Math.abs(meanDx) < 0.3) {
            targetX = snap10(prevPlaced.x);
            targetY = snap10(prevPlaced.box.minY - Math.round(140 * scale));
          } else {
            targetX = snap10(prevPlaced.box.maxX + gap + halfW);
          }
          if (sharedYs.length > 0 && !(meanDy < -0.5 && Math.abs(meanDx) < 0.3)) {
            targetY = snap10(sharedYs.reduce((a, b) => a + b, 0) / sharedYs.length);
          }
        }
      }

      const placed = placeLocalFree(ref, targetX, targetY, rot, Math.round(28 * scale), 40, 40);
      localPlacedMap.set(ref, { x: placed.x, y: placed.y, rotation: rot, box: placed.box, envBox: placed.envBox });
      localBoxes.push(placed.envBox);
      anchorCursorX = snap10(placed.box.maxX + Math.max(snap10(130 * scale), getPortCorridor(ref, 'R') + 40));
      localSlots.push({
        ref,
        x: placed.x,
        y: placed.y,
        rotation: rot,
        block_id: blk.block_id,
        role: cp.weave_role ?? (ai === 0 ? 'anchor' : 'downstream_ic'),
        ...(cp.pose_note ? { pose_note: cp.pose_note } : {}),
      });
    }

    // 2. Partition block satellites into decoupling caps, side-anchored pin branches, and special/standalone satellites
    const decoupleByAnchor = new Map<string, string[]>();
    const sideBranchBuckets = new Map<string, { ancRef: string; side: 'L' | 'R'; byNet: Map<string, string[]> }>();
    const nonBranchSats: string[] = [];

    for (const ref of satRefs) {
      const cp = byRef.get(ref)!;
      const sc = compByRef.get(ref);
      const pat = sc ? patterns.get(sc.idx) : undefined;
      const role = pat?.role ?? cp.weave_role ?? 'general';
      const ancRef = pat?.anchorRef ?? cp.anchor_ref;

      if (role === 'shunt_decouple' && ancRef && localPlacedMap.has(ancRef)) {
        const arr = decoupleByAnchor.get(ancRef) ?? [];
        arr.push(ref);
        decoupleByAnchor.set(ancRef, arr);
        continue;
      }

      const isBranchRole =
        role === 'shunt_pullup' ||
        role === 'shunt_pulldown' ||
        role === 'divider_hi' ||
        role === 'divider_lo' ||
        role === 'series_passive';
      if (isBranchRole && ancRef && localPlacedMap.has(ancRef)) {
        const ancPlaced = localPlacedMap.get(ancRef)!;
        const ancGeom = geomByRef?.get(ancRef);
        const ancPinWorld = pat?.anchorPinNumber
          ? worldPinForPlacedSymbol(ancPlaced.x, ancPlaced.y, ancPlaced.rotation, pat.anchorPinNumber, ancGeom)
          : null;
        const side: AttachSide = ancPinWorld?.side ?? pat?.anchorPinSide ?? cp.attach_side ?? 'R';
        if (side === 'L' || side === 'R') {
          const bKey = `${ancRef}:${side}`;
          let bucket = sideBranchBuckets.get(bKey);
          if (!bucket) {
            bucket = { ancRef, side, byNet: new Map() };
            sideBranchBuckets.set(bKey, bucket);
          }
          const netKey = pat?.signalNet ?? ref;
          const list = bucket.byNet.get(netKey) ?? [];
          list.push(ref);
          bucket.byNet.set(netKey, list);
          continue;
        }
      }

      nonBranchSats.push(ref);
    }

    const roleOrder: Record<string, number> = {
      downstream_ic: 0,
      series_passive: 1,
      divider_hi: 2,
      divider_lo: 3,
      shunt_pullup: 4,
      shunt_pulldown: 5,
      local_fb: 6,
      remote_fb: 7,
      series_rail_top: 8,
      series_rail_bottom: 9,
      general: 10,
    };
    nonBranchSats.sort((a, b) => {
      const ra = roleOrder[byRef.get(a)?.weave_role ?? 'general'] ?? 10;
      const rb = roleOrder[byRef.get(b)?.weave_role ?? 'general'] ?? 10;
      return ra - rb || a.localeCompare(b);
    });

    const ancBranchBoxes = new Map<string, BBox[]>();
    const trackAncBox = (ancRef: string, box: BBox) => {
      const arr = ancBranchBoxes.get(ancRef) ?? [];
      arr.push(box);
      ancBranchBoxes.set(ancRef, arr);
    };

    // 2a. Non-branch satellites (local_fb above IC or vertically beside same-side pins, LED+R vertical stack, XTAL, FB1)
    const sideFbReservedX = new Map<string, number>();
    let standaloneIdx = 0;
    let seriesTopIdx = 0;
    for (const ref of nonBranchSats) {
      const cp = byRef.get(ref)!;
      const sc = compByRef.get(ref);
      const pat = sc ? patterns.get(sc.idx) : undefined;
      const geom = geomByRef?.get(ref);
      const rot = cp.suggested_rotation_deg;
      const role = pat?.role ?? cp.weave_role ?? 'general';
      const ancRef = pat?.anchorRef ?? cp.anchor_ref;
      const ancPlaced = ancRef ? localPlacedMap.get(ancRef) : undefined;
      const ancGeom = ancRef ? geomByRef?.get(ancRef) : undefined;

      let targetX = 0;
      let targetY = 0;
      let placedSameSideFbKey: string | undefined;

      if (role === 'series_rail_top') {
        targetX = snap10(seriesTopIdx * snap10(85 * scale));
        targetY = 40;
        seriesTopIdx++;
      } else if (role === 'series_rail_bottom' && pat?.pairIdx !== undefined && built) {
        const topRef = built.comps[pat.pairIdx]?.ref;
        const topPlaced = topRef ? localPlacedMap.get(topRef) : undefined;
        if (topPlaced) {
          targetX = topPlaced.x;
          const myH = bboxForPlacedSymbol(0, 0, rot, geom);
          targetY = snap10(topPlaced.box.minY - 35 - (myH.maxY - myH.minY) / 2);
        } else {
          targetX = 0;
          targetY = -35;
        }
      } else if (role === 'divider_lo' && pat?.pairIdx !== undefined && built) {
        const hiRef = built.comps[pat.pairIdx]?.ref;
        const hiPlaced = hiRef ? localPlacedMap.get(hiRef) : undefined;
        if (hiPlaced) {
          targetX = hiPlaced.x;
          const myH = bboxForPlacedSymbol(0, 0, rot, geom);
          targetY = snap10(hiPlaced.box.minY - 25 - (myH.maxY - myH.minY) / 2);
        }
      } else if (ancPlaced && ancRef) {
        const ancPinNum = pat?.anchorPinNumber;
        const ancPinWorld = ancPinNum
          ? worldPinForPlacedSymbol(ancPlaced.x, ancPlaced.y, ancPlaced.rotation, ancPinNum, ancGeom)
          : null;
        const side: AttachSide = ancPinWorld?.side ?? pat?.anchorPinSide ?? cp.attach_side ?? 'R';
        const portCorr = getPortCorridor(ancRef, side);
        const gap = Math.max(snap10(60 * scale), portCorr);
        if (role === 'local_fb' || role === 'remote_fb') {
          // If this feedback bridge connects two pins on the SAME vertical side (L or R) of the IC
          // (e.g. Pierce oscillator 10M feedback R9 across U1.11 & U1.10), place it vertically right beside
          // those pins instead of throwing it across the top of the IC!
          const myBox0 = bboxForPlacedSymbol(0, 0, rot, geom);
          const isVertBridge = (myBox0.maxY - myBox0.minY) > (myBox0.maxX - myBox0.minX);
          const ancComp = compByRef.get(ancRef);
          const bridgePinYs: number[] = [];
          const bridgeSides = new Set<AttachSide>();
          if (sc && ancComp && isVertBridge) {
            for (const sp of sc.pins) {
              if (!sp.netName) continue;
              const matchPin = ancComp.pins.find((ap) => ap.netName === sp.netName);
              if (!matchPin) continue;
              const wp = worldPinForPlacedSymbol(ancPlaced.x, ancPlaced.y, ancPlaced.rotation, matchPin.number, ancGeom);
              if (wp) {
                bridgePinYs.push(wp.y);
                bridgeSides.add(wp.side);
              }
            }
          }
          if (isVertBridge && bridgeSides.size === 1 && (bridgeSides.has('L') || bridgeSides.has('R'))) {
            const bSide: AttachSide = bridgeSides.has('L') ? 'L' : 'R';
            const bDir = bSide === 'L' ? -1 : 1;
            const bPortCorr = getPortCorridor(ancRef, bSide);
            const bGap = Math.max(snap10(55 * scale), bPortCorr);
            const myHalfW = (myBox0.maxX - myBox0.minX) / 2;
            const edgeX = bDir < 0 ? ancPlaced.box.minX : ancPlaced.box.maxX;
            targetX = snap10(edgeX + bDir * (bGap + myHalfW));
            targetY =
              bridgePinYs.length >= 2
                ? snap10((Math.min(...bridgePinYs) + Math.max(...bridgePinYs)) / 2)
                : (ancPinWorld?.y ?? ancPlaced.y);
            placedSameSideFbKey = `${ancRef}:${bSide}`;
          } else {
            targetX = ancPlaced.x;
            targetY = snap10(ancPlaced.box.maxY + Math.round(55 * scale));
          }
        } else if (role === 'downstream_ic' && sc?.category === 'XTAL') {
          const myBox0 = bboxForPlacedSymbol(0, 0, rot, geom);
          const myHalfW = (myBox0.maxX - myBox0.minX) / 2;
          const xtalCorr = analyzeSidePowerCorridor(ancRef, side, portCorr);
          const xtalGap = xtalCorr.isDenseIcSide
            ? Math.max(gap, snap10((xtalCorr.corridorWidth + 80) * scale))
            : gap;
          targetX = snap10(side === 'L' ? ancPlaced.box.minX - xtalGap - myHalfW : ancPlaced.box.maxX + xtalGap + myHalfW);
          targetY = snap10((ancPinWorld?.y ?? ancPlaced.y) + Math.round(40 * scale));
        } else {
          const myBox0 = bboxForPlacedSymbol(0, 0, rot, geom);
          const myHalfH = (myBox0.maxY - myBox0.minY) / 2;
          targetX = ancPlaced.x;
          targetY = side === 'T'
            ? snap10(ancPlaced.box.maxY + gap + myHalfH)
            : snap10(ancPlaced.box.minY - gap - myHalfH);
        }
      } else if (multiPinRefs.length > 0 && localPlacedMap.has(multiPinRefs[0])) {
        // Inline power-rail passive absorbed into an anchor block (e.g. FB1 ferrite bead or C3+R8 on VBAT):
        // nest neatly above the block anchor with full vertical headroom for downward GND symbols & IC designator!
        const mainAnc = localPlacedMap.get(multiPinRefs[0])!;
        const myBox0 = bboxForPlacedSymbol(0, 0, rot, geom);
        const myHalfH = (myBox0.maxY - myBox0.minY) / 2;
        targetX = snap10(mainAnc.x + standaloneIdx * snap10(80 * scale));
        targetY = snap10(
          Math.max(
            mainAnc.box.maxY + Math.round(90 * scale),
            mainAnc.envBox.maxY + myHalfH + Math.round(45 * scale),
          ),
        );
        standaloneIdx++;
      } else {
        targetX = snap10(standaloneIdx * snap10(75 * scale));
        targetY = 0;
        standaloneIdx++;
      }

      const placed = placeLocalFree(ref, targetX, targetY, rot, Math.round(18 * scale), 30, 30);
      if (placedSameSideFbKey) {
        const isLeft = placedSameSideFbKey.endsWith(':L');
        const prev = sideFbReservedX.get(placedSameSideFbKey);
        const edge = isLeft ? placed.box.minX : placed.box.maxX;
        sideFbReservedX.set(
          placedSameSideFbKey,
          prev === undefined ? edge : (isLeft ? Math.min(prev, edge) : Math.max(prev, edge)),
        );
      }
      localPlacedMap.set(ref, { x: placed.x, y: placed.y, rotation: rot, box: placed.box, envBox: placed.envBox });
      localBoxes.push(placed.envBox);
      if (ancRef) trackAncBox(ancRef, placed.envBox);
      localSlots.push({
        ref,
        x: placed.x,
        y: placed.y,
        rotation: rot,
        block_id: blk.block_id,
        role,
        ...(ancRef ? { anchor_ref: ancRef } : {}),
        ...(cp.pose_note ? { pose_note: cp.pose_note } : {}),
      });
    }

    // 2b. Compact, zero-overlap Per-Pin-Branch layout for L/R satellites (around local (0, 0))
    for (const { ancRef, side, byNet } of sideBranchBuckets.values()) {
      const ancPlaced = localPlacedMap.get(ancRef)!;
      const ancGeom = geomByRef?.get(ancRef);
      const dxDir = side === 'L' ? -1 : 1;
      const portCorr = getPortCorridor(ancRef, side);
      const sideCorrInfo = analyzeSidePowerCorridor(ancRef, side, portCorr);
      // Tight on clean small-IC sides (~60); generous Zone 1 corridor on dense multi-pin IC sides
      // carrying vertical power/GND trunks + NetPorts + LDO staircase!
      const baseGap = Math.max(
        snap10(55 * scale),
        snap10(sideCorrInfo.corridorWidth * Math.min(1.12, scale)),
      );
      const colStep = snap10(60 * scale);
      const seriesGap = snap10(40 * scale);
      const sideEdgeX = dxDir < 0 ? ancPlaced.box.minX : ancPlaced.box.maxX;

      interface PinBranchDesc {
        netKey: string;
        ancPinNum?: string;
        ancPinWorld: { x: number; y: number; rotation: 0 | 90 | 180 | 270; side: AttachSide } | null;
        baseY: number;
        railY: number;
        pullups: string[];
        pulldowns: string[];
        seriesParts: string[];
        farLeaves: Array<{ ref: string; pairedSeriesRef: string }>;
        aboveH: number;
        belowH: number;
        isSimplePulldown: boolean;
        isSimplePullup: boolean;
      }

      const branches: PinBranchDesc[] = [];
      for (const [netKey, bRefs] of byNet.entries()) {
        const seriesRefSet = new Set<string>();
        const seriesParts: string[] = [];
        for (const r of bRefs) {
          const sc = compByRef.get(r);
          const pat = sc ? patterns.get(sc.idx) : undefined;
          const role = pat?.role ?? byRef.get(r)?.weave_role ?? 'general';
          if (role === 'series_passive') {
            seriesRefSet.add(r);
            seriesParts.push(r);
          }
        }
        const pullups: string[] = [];
        const pulldowns: string[] = [];
        const farLeaves: Array<{ ref: string; pairedSeriesRef: string }> = [];
        let ancPinNum: string | undefined;
        for (const r of bRefs) {
          const sc = compByRef.get(r);
          const pat = sc ? patterns.get(sc.idx) : undefined;
          if (!ancPinNum && pat?.anchorPinNumber) ancPinNum = pat.anchorPinNumber;
          if (seriesRefSet.has(r)) continue;
          const pairedRef = pat?.pairIdx !== undefined && built ? built.comps[pat.pairIdx]?.ref : undefined;
          if (pairedRef && seriesRefSet.has(pairedRef)) {
            farLeaves.push({ ref: r, pairedSeriesRef: pairedRef });
            continue;
          }
          const role = pat?.role ?? byRef.get(r)?.weave_role ?? 'general';
          if (role === 'shunt_pullup' || role === 'divider_hi') pullups.push(r);
          else pulldowns.push(r);
        }
        const catRank = (r: string) => {
          const cat = compByRef.get(r)?.category;
          return cat === 'R' ? 0 : cat === 'C' ? 1 : cat === 'D' ? 2 : 3;
        };
        pullups.sort((a, b) => catRank(a) - catRank(b) || a.localeCompare(b));
        pulldowns.sort((a, b) => catRank(a) - catRank(b) || a.localeCompare(b));
        seriesParts.sort((a, b) => a.localeCompare(b));

        const ancPinWorld = ancPinNum
          ? worldPinForPlacedSymbol(ancPlaced.x, ancPlaced.y, ancPlaced.rotation, ancPinNum, ancGeom)
          : null;
        const baseY = ancPinWorld?.y ?? ancPlaced.y;
        const hasVertFarLeaf = farLeaves.some((fl) => (compByRef.get(fl.ref)?.pins.length ?? 2) === 2);
        const aboveH = pullups.length > 0 ? Math.round(75 * scale) : Math.round(25 * scale);
        const belowH = pulldowns.length > 0 || hasVertFarLeaf ? Math.round(75 * scale) : Math.round(30 * scale);
        const isSimplePulldown =
          pullups.length === 0 && seriesParts.length === 0 && farLeaves.length === 0 && pulldowns.length === 1;
        const isSimplePullup =
          pulldowns.length === 0 && seriesParts.length === 0 && farLeaves.length === 0 && pullups.length === 1;

        branches.push({
          netKey,
          ancPinNum,
          ancPinWorld,
          baseY,
          railY: snap10(baseY),
          pullups,
          pulldowns,
          seriesParts,
          farLeaves,
          aboveH,
          belowH,
          isSimplePulldown,
          isSimplePullup,
        });
      }

      branches.sort((a, b) => b.baseY - a.baseY || a.netKey.localeCompare(b.netKey));
      const allSimplePulldown = branches.length >= 2 && branches.every((b) => b.isSimplePulldown);
      const allSimplePullup = branches.length >= 2 && branches.every((b) => b.isSimplePullup);

      // Cleanly center non-overlapping Y-lanes around the anchor pins' midpoint (no floor/ceiling distortion!),
      // while capping a pure pull-down top branch at its pin's own baseY so its wire drops cleanly with zero upward hump!
      if (branches.length >= 2 && !allSimplePulldown && !allSimplePullup) {
        const seps: number[] = [];
        let totalSpan = 0;
        for (let bi = 1; bi < branches.length; bi++) {
          const minSep = snap10(branches[bi - 1].belowH + branches[bi].aboveH + 15);
          seps.push(minSep);
          totalSpan += minSep;
        }
        const midBaseY = (branches[0].baseY + branches[branches.length - 1].baseY) / 2;
        const rawTopRailY = snap10(midBaseY + totalSpan / 2);
        const topIsPurePulldown =
          branches[0].pullups.length === 0 &&
          branches[0].seriesParts.length === 0 &&
          branches[0].pulldowns.length > 0;
        branches[0].railY = topIsPurePulldown
          ? Math.min(rawTopRailY, snap10(branches[0].baseY))
          : rawTopRailY;
        for (let bi = 1; bi < branches.length; bi++) {
          branches[bi].railY = snap10(branches[bi - 1].railY - seps[bi - 1]);
        }
      }

      const emitLocalBranchPart = (
        ref: string,
        tx: number,
        ty: number,
      ): { x: number; y: number; box: BBox } => {
        const cp = byRef.get(ref)!;
        const sc = compByRef.get(ref);
        const pat = sc ? patterns.get(sc.idx) : undefined;
        const role = pat?.role ?? cp.weave_role ?? 'general';
        const rot = cp.suggested_rotation_deg;
        const placed = placeLocalFree(ref, tx, ty, rot, Math.round(16 * scale), 30, 30);
        localPlacedMap.set(ref, { x: placed.x, y: placed.y, rotation: rot, box: placed.box, envBox: placed.envBox });
        localBoxes.push(placed.envBox);
        trackAncBox(ancRef, placed.envBox);
        localSlots.push({
          ref,
          x: placed.x,
          y: placed.y,
          rotation: rot,
          block_id: blk.block_id,
          role,
          anchor_ref: ancRef,
          ...(cp.pose_note ? { pose_note: cp.pose_note } : {}),
        });
        return { x: placed.x, y: placed.y, box: placed.box };
      };

      const fbOuterEdge = sideFbReservedX.get(`${ancRef}:${side}`);
      for (let bi = 0; bi < branches.length; bi++) {
        const br = branches[bi];
        const pinX = br.ancPinWorld?.x ?? sideEdgeX;
        let extraStairCol = 0;
        if (allSimplePulldown) extraStairCol = branches.length - 1 - bi;
        else if (allSimplePullup) extraStairCol = bi;

        // Guarantee nearest edge (including value/ref text envelope!) of the first column clears
        // the full port corridor AND any same-side vertical feedback bridge so pullup & pulldown share identical X!
        let firstInnerReach = 15;
        for (const candRef of [br.pullups[0], br.pulldowns[0], br.seriesParts[0]]) {
          if (!candRef) continue;
          const cRot = byRef.get(candRef)!.suggested_rotation_deg;
          const { envBox: env0 } = envelopeForPlacedSymbol(candRef, 0, 0, cRot, geomByRef?.get(candRef));
          const inner = dxDir < 0 ? Math.ceil(env0.maxX) : Math.ceil(-env0.minX);
          firstInnerReach = Math.max(firstInnerReach, inner + 10);
        }
        const branchPartCount =
          br.pullups.length + br.pulldowns.length + br.seriesParts.length + br.farLeaves.length;
        const isMultiPartBranch = branchPartCount >= 2 || br.farLeaves.length > 0;
        // Zone 2 outer pull-out on dense multi-pin ICs: pull multi-component sub-circuits (e.g. VFB3
        // divider+comp cap R80+R79+C201, VDC divider R100+R86, PWRON RC+diode) cleanly out past ALL inner
        // power rails/ports/single inductors along a straight horizontal wire, then unfold in open space!
        const multiPartPullout =
          sideCorrInfo.isDenseIcSide && isMultiPartBranch ? snap10(120 * scale) : 0;
        const rawStartX = snap10(
          pinX + dxDir * (baseGap + multiPartPullout + firstInnerReach + extraStairCol * colStep),
        );
        const fbMinStartX =
          fbOuterEdge !== undefined
            ? snap10(fbOuterEdge + dxDir * (Math.round(45 * scale) + firstInnerReach + extraStairCol * colStep))
            : rawStartX;
        const branchStartX = dxDir < 0 ? Math.min(rawStartX, fbMinStartX) : Math.max(rawStartX, fbMinStartX);
        const shuntCols = Math.max(br.pullups.length, br.pulldowns.length);
        let outerEdgeX = branchStartX;

        // 1) Compact vertical shunt columns (pullup directly above pulldown at exact same X, dy ≈ 70!)
        for (let k = 0; k < shuntCols; k++) {
          const colX = snap10(branchStartX + dxDir * k * colStep);
          const upRef = br.pullups[k];
          const dnRef = br.pulldowns[k];
          if (upRef) {
            const box0 = bboxForPlacedSymbol(0, 0, byRef.get(upRef)!.suggested_rotation_deg, geomByRef?.get(upRef));
            const halfH = (box0.maxY - box0.minY) / 2;
            const p = emitLocalBranchPart(upRef, colX, snap10(br.railY + 15 + halfH));
            outerEdgeX = dxDir < 0 ? Math.min(outerEdgeX, p.box.minX) : Math.max(outerEdgeX, p.box.maxX);
          }
          if (dnRef) {
            const box0 = bboxForPlacedSymbol(0, 0, byRef.get(dnRef)!.suggested_rotation_deg, geomByRef?.get(dnRef));
            const halfH = (box0.maxY - box0.minY) / 2;
            const alignedX = upRef && localPlacedMap.has(upRef) ? localPlacedMap.get(upRef)!.x : colX;
            const p = emitLocalBranchPart(dnRef, alignedX, snap10(br.railY - 15 - halfH));
            outerEdgeX = dxDir < 0 ? Math.min(outerEdgeX, p.box.minX) : Math.max(outerEdgeX, p.box.maxX);
          }
        }

        // 2) Inline series passives (R6, R8, Y1, R10) right along the branch rail
        let seriesCursorX = shuntCols > 0 ? snap10(outerEdgeX + dxDir * seriesGap) : branchStartX;
        for (const sRef of br.seriesParts) {
          const box0 = bboxForPlacedSymbol(0, 0, byRef.get(sRef)!.suggested_rotation_deg, geomByRef?.get(sRef));
          const halfW = (box0.maxX - box0.minX) / 2;
          const p = emitLocalBranchPart(sRef, snap10(seriesCursorX + dxDir * halfW), br.railY);
          seriesCursorX = snap10((dxDir < 0 ? p.box.minX : p.box.maxX) + dxDir * seriesGap);
        }

        // 3) Far leaves paired with a series passive (SW1 outside R6, SW2 outside R8, C10/C11 below Y1/R10)
        for (const { ref: lRef, pairedSeriesRef } of br.farLeaves) {
          const sPlaced = localPlacedMap.get(pairedSeriesRef);
          const sc = compByRef.get(lRef);
          const pat = sc ? patterns.get(sc.idx) : undefined;
          const box0 = bboxForPlacedSymbol(0, 0, byRef.get(lRef)!.suggested_rotation_deg, geomByRef?.get(lRef));
          const halfW = (box0.maxX - box0.minX) / 2;
          const halfH = (box0.maxY - box0.minY) / 2;
          if ((sc?.pins.length ?? 2) >= 3 && sPlaced) {
            const sx = snap10((dxDir < 0 ? sPlaced.box.minX : sPlaced.box.maxX) + dxDir * (seriesGap + halfW));
            emitLocalBranchPart(lRef, sx, sPlaced.y);
          } else if (sPlaced) {
            const lx = snap10((dxDir < 0 ? sPlaced.box.minX : sPlaced.box.maxX) + dxDir * 10);
            const isUp = pat?.role === 'shunt_pullup';
            const ly = snap10(sPlaced.y + (isUp ? 15 + halfH : -15 - halfH));
            emitLocalBranchPart(lRef, lx, ly);
          } else {
            emitLocalBranchPart(lRef, snap10(seriesCursorX + dxDir * halfW), br.railY);
          }
        }
      }
    }

    // 3. Compact shunt decoupling / protection rows (keeps D3+C1 together under J1 and C2..C6 aligned under U1!)
    for (const [ancRef, capRefs] of decoupleByAnchor.entries()) {
      const ancPlaced = localPlacedMap.get(ancRef)!;
      const ancGeom = geomByRef?.get(ancRef);
      const useBelowBank = decMode === 'below_bank' || capRefs.length >= 2;

      if (useBelowBank) {
        const capGap = Math.max(18, Math.round(20 * scale));
        const maxCols = 6;
        // Measure each decoupling/protection part's real text+symbol envelope so long labels
        // (e.g. PTVS5V0S1UR,115 or 100nF) NEVER cause vertical stair-stepping!
        const rowPlans: Array<Array<{ ref: string; rot: 0 | 90 | 180 | 270; relX: number; env0: BBox }>> = [];
        let maxRowWidth = 0;
        for (let rIdx = 0; rIdx < capRefs.length; rIdx += maxCols) {
          const slice = capRefs.slice(rIdx, rIdx + maxCols);
          const rowItems: Array<{ ref: string; rot: 0 | 90 | 180 | 270; relX: number; env0: BBox }> = [];
          let cursor = 0;
          for (let i = 0; i < slice.length; i++) {
            const ref = slice[i];
            const rot = byRef.get(ref)!.suggested_rotation_deg;
            const { envBox: env0 } = envelopeForPlacedSymbol(ref, 0, 0, rot, geomByRef?.get(ref));
            const relX = i === 0 ? 0 : snap10(cursor - env0.minX + capGap);
            rowItems.push({ ref, rot, relX, env0 });
            cursor = relX + env0.maxX;
          }
          const rowMinX = rowItems[0].relX + rowItems[0].env0.minX;
          const rowMaxX = rowItems[rowItems.length - 1].relX + rowItems[rowItems.length - 1].env0.maxX;
          const rowCenter = (rowMinX + rowMaxX) / 2;
          for (const it of rowItems) it.relX = snap10(it.relX - rowCenter);
          maxRowWidth = Math.max(maxRowWidth, rowMaxX - rowMinX);
          rowPlans.push(rowItems);
        }

        const decPad = Math.round(14 * scale);
        const decEnvPad = Math.max(10, Math.round(decPad * 0.55));
        const ancEnv =
          ancPlaced.envBox ??
          envelopeForPlacedSymbol(ancRef, ancPlaced.x, ancPlaced.y, ancPlaced.rotation, ancGeom).envBox;
        const row0MaxTop =
          rowPlans[0] && rowPlans[0].length > 0
            ? Math.max(...rowPlans[0].map((it) => it.env0.maxY))
            : 25;
        const bankMinX = ancPlaced.x - maxRowWidth / 2 - 20;
        const bankMaxX = ancPlaced.x + maxRowWidth / 2 + 20;
        let clearBaseY = Math.min(ancPlaced.box.minY, ancEnv.minY);
        for (const bb of ancBranchBoxes.get(ancRef) ?? []) {
          if (bb.maxX + decEnvPad > bankMinX && bb.minX - decEnvPad < bankMaxX) {
            clearBaseY = Math.min(clearBaseY, bb.minY);
          }
        }
        // Clear any already-placed obstacle (including host IC text/flag envelope) overlapping this row's X span
        // so every cap in row 0 stays strictly level on the exact same horizontal Y with zero stair-stepping!
        for (const occ of localOccupied) {
          if (occ.maxX + decEnvPad > bankMinX && occ.minX - decEnvPad < bankMaxX) {
            clearBaseY = Math.min(clearBaseY, occ.minY);
          }
        }
        const railHeadroom = Math.round(10 * scale);
        const minClearFromEnv =
          Math.floor((clearBaseY - row0MaxTop - decEnvPad - railHeadroom) / 10) * 10;
        const legacyBaseY = snap10(ancPlaced.box.minY - Math.round(70 * scale));
        const bankBaseY = Math.min(legacyBaseY, minClearFromEnv);

        let curRowY = bankBaseY;
        for (let row = 0; row < rowPlans.length; row++) {
          if (row > 0) {
            const prevMaxBot = Math.max(...rowPlans[row - 1].map((it) => -it.env0.minY));
            const curMaxTop = Math.max(...rowPlans[row].map((it) => it.env0.maxY));
            const rowStep = Math.max(
              Math.round(95 * scale),
              Math.ceil((prevMaxBot + curMaxTop + decEnvPad + railHeadroom) / 10) * 10,
            );
            curRowY = snap10(curRowY - rowStep);
          }
          const ty = curRowY;
          for (const item of rowPlans[row]) {
            const { ref, rot, relX } = item;
            const cp = byRef.get(ref)!;
            const tx = snap10(ancPlaced.x + relX);
            const placed = placeLocalFree(ref, tx, ty, rot, decPad, 30, 30);
            localPlacedMap.set(ref, { x: placed.x, y: placed.y, rotation: rot, box: placed.box, envBox: placed.envBox });
            localBoxes.push(placed.envBox);
            localSlots.push({
              ref,
              x: placed.x,
              y: placed.y,
              rotation: rot,
              block_id: blk.block_id,
              role: 'shunt_decouple',
              anchor_ref: ancRef,
              ...(cp.pose_note ? { pose_note: cp.pose_note } : {}),
            });
          }
        }
      } else {
        // Single shunt cap: place cleanly beside its matched power pin
        for (const ref of capRefs) {
          const cp = byRef.get(ref)!;
          const sc = compByRef.get(ref);
          const pat = sc ? patterns.get(sc.idx) : undefined;
          const side: AttachSide = pat?.anchorPinSide ?? 'L';
          const geom = geomByRef?.get(ref);
          const rot = cp.suggested_rotation_deg;
          const myBox0 = bboxForPlacedSymbol(0, 0, rot, geom);
          const myHalfH = (myBox0.maxY - myBox0.minY) / 2;
          const ancPinWorld = pat?.anchorPinNumber
            ? worldPinForPlacedSymbol(ancPlaced.x, ancPlaced.y, ancPlaced.rotation, pat.anchorPinNumber, ancGeom)
            : null;
          const sideCorr = Math.max(snap10(60 * scale), getPortCorridor(ancRef, side));
          const tx =
            side === 'L'
              ? snap10((ancPinWorld?.x ?? ancPlaced.box.minX) - sideCorr)
              : side === 'R'
                ? snap10((ancPinWorld?.x ?? ancPlaced.box.maxX) + sideCorr)
                : ancPlaced.x;
          const ty =
            side === 'L' || side === 'R'
              ? snap10((ancPinWorld?.y ?? ancPlaced.y) - 15 - myHalfH)
              : snap10(ancPlaced.box.minY - Math.round(75 * scale));
          const placed = placeLocalFree(ref, tx, ty, rot, Math.round(16 * scale), 30, 30);
          localPlacedMap.set(ref, { x: placed.x, y: placed.y, rotation: rot, box: placed.box, envBox: placed.envBox });
          localBoxes.push(placed.envBox);
          localSlots.push({
            ref,
            x: placed.x,
            y: placed.y,
            rotation: rot,
            block_id: blk.block_id,
            role: 'shunt_decouple',
            anchor_ref: ancRef,
            ...(cp.pose_note ? { pose_note: cp.pose_note } : {}),
          });
        }
      }
    }

    // Post-placement 2-pin non-polarized auto-orientation:
    // Now that exact (x, y) coordinates exist within this block, check every non-polarized 2-pin
    // signal passive (R/C/L/FB/XTAL — e.g. R6, R10, Y1) against the actual world pin positions of
    // its connected neighbors in the block. Flip 180° whenever that strictly eliminates wrap-around!
    if (built) {
      optimizeBlock2PinOrientations(localSlots, compByRef, netByName, geomByRef);
    }

    const localBBox = mergeBBoxes(localBoxes) ?? { minX: -40, minY: -40, maxX: 40, maxY: 40 };
    synthesizedBlocks.push({
      block_id: blk.block_id,
      slots: localSlots,
      localBBox,
      width: roundHalf(localBBox.maxX - localBBox.minX),
      height: roundHalf(localBBox.maxY - localBBox.minY),
    });
  }

  // =========================================================================
  // PHASE 2: Bottom-Left First-Quadrant Placement (+X right, then +Y UP!).
  //          EasyEDA Pro sheets anchor (0,0) at bottom-left and expand toward
  //          top-right (+X, +Y). Stacking Row 0 at bottom-left and growing UP
  //          guarantees strictly positive coordinates (zero bottom-wall clipping),
  //          clean breathing gaps between NetPort-decoupled blocks, and seamless
  //          A3 -> A2 enlargement without shifting already-landed blocks!
  // =========================================================================
  const results: DraftPlannedSlot[] = [];
  if (synthesizedBlocks.length === 0) return results;

  // Construction-phase "wall-free infinite draft desk" spacing:
  // Keep blocks generously far apart during drawing (220 horizontal, +90 extra vertical headroom
  // for dashed frames + Chinese titles + bottom GND + NetPorts); `eda_sch_tidy(reflow_modules)`
  // pulls completed modules neatly together inside the sheet afterward.
  const blockGap = snap10(opts.blockGap ?? Math.round(220 * Math.min(1.1, scale)));
  const totalWidthSum = synthesizedBlocks.reduce((s, b) => s + b.width, 0) + Math.max(0, synthesizedBlocks.length - 1) * blockGap;

  // Start strictly inside the positive first quadrant, clear of any existing obstacles
  const baseMinX = snap10(
    startHint?.x ??
      (existingBoxes.length > 0
        ? Math.max(area.minX + 50, Math.max(...existingBoxes.map((b) => b.maxX)) + blockGap)
        : Math.max(60, area.minX + 25)),
  );
  const baseMinY = snap10(
    Math.max(90, area.minY + 50, titleBlock ? titleBlock.maxY + 60 : 90),
  );

  const availW = Math.max(1050, area.maxX - baseMinX - 15);
  const targetRows = synthesizedBlocks.length <= 2 ? 1 : synthesizedBlocks.length <= 6 ? 2 : 3;
  const rowBudgetW = Math.max(availW, Math.ceil(totalWidthSum / targetRows) + 160);

  // Shelf-pack blocks into balanced rows using their EXACT measured widths & heights
  const rows: Array<{ blocks: SynthesizedBlock[]; height: number }> = [];
  let curRow: SynthesizedBlock[] = [];
  let curRowW = 0;
  let curRowH = 0;
  for (const sb of synthesizedBlocks) {
    const needW = curRow.length === 0 ? sb.width : curRowW + blockGap + sb.width;
    if (curRow.length > 0 && needW > rowBudgetW) {
      rows.push({ blocks: curRow, height: curRowH });
      curRow = [sb];
      curRowW = sb.width;
      curRowH = sb.height;
    } else {
      curRow.push(sb);
      curRowW = needW;
      curRowH = Math.max(curRowH, sb.height);
    }
  }
  if (curRow.length > 0) rows.push({ blocks: curRow, height: curRowH });

  let rowBottomY = baseMinY;
  for (const row of rows) {
    let cursorX = baseMinX;
    const rowTopY = rowBottomY + row.height;
    for (const sb of row.blocks) {
      // Top-align blocks within each row so dashed frames and Chinese module titles sit on one crisp baseline!
      const targetMinX = cursorX;
      let shiftX = snap10(targetMinX - sb.localBBox.minX);
      let shiftY = snap10(rowTopY - sb.localBBox.maxY);

      // Avoid title block if enabled on the sheet
      if (titleBlock) {
        const shiftedBox: BBox = {
          minX: sb.localBBox.minX + shiftX,
          minY: sb.localBBox.minY + shiftY,
          maxX: sb.localBBox.maxX + shiftX,
          maxY: sb.localBBox.maxY + shiftY,
        };
        if (boxesOverlap(shiftedBox, titleBlock, 20)) {
          shiftY = snap10(shiftY + (titleBlock.maxY + 30 - shiftedBox.minY));
        }
      }

      for (const sl of sb.slots) {
        results.push({
          ...sl,
          x: snap10(sl.x + shiftX),
          y: snap10(sl.y + shiftY),
        });
      }
      cursorX = snap10(cursorX + sb.width + blockGap);
    }
    // Extra +90 vertical headroom between rows (total ~310u) so bottom GND flags, dashed frames,
    // and two-line Chinese module titles/subtitles have wide breathing room during construction!
    rowBottomY = snap10(rowBottomY + row.height + blockGap + 90);
  }

  return results;
}

// ---------------------------------------------------------------------------
