/**
 * Industrial-grade PCB Reference Designator Silkscreen Placer (`autoDesignators.ts`).
 *
 * Key engineering principles:
 * 1. Strict Top / Bottom side separation: pads/holes/bodies on the opposite side never block placement.
 * 2. Hard no-ink clearance (>= 0.18 mm) from same-side SMD pads, all THT pads, mounting/NPTH holes,
 *    large/open vias, board cutouts, board edge inset, and already-placed text OBBs.
 * 3. Military-clean reading direction: ONLY `0°` and `90°` orientations (never upside-down 180°/270°),
 *    unified `alignMode = 5` (CENTER), and `mirror: false` on both Top L3 & Bottom L4 (EasyEDA Pro Layer 4
 *    natively mirrors bottom silkscreen text so `mirror: false` reads forward on the physical back).
 * 4. Long-edge preference, ownership-ambiguity penalty, same-prefix array baseline alignment bonus,
 *    2-opt neighbor bump, adaptive shrink to JLCPCB 0.80/0.15 mm floor, and controllable overflow
 *    fallback (`move_to_assembly` default keeps silkscreen spotless while preserving assembly drawings).
 */
import { normalizeRefKey, type PcbDesignatorMoveOp, type PcbPatch } from '../pcbPatch.js';
import type { Body, Scene } from '../scene.js';
import {
  buildSideObstacles,
  estimateTextBoxMm,
  rectGapMm,
  rectHeight,
  rectInside,
  rectIntersectionArea,
  rectOverlaps,
  rectWidth,
} from './emptyRects.js';
import {
  boundsNmToRectMm,
  round3,
  round4,
  sideToAssemblyLayer,
  sideToSilkLayer,
  type RectMm,
  type SilkBodyEntry,
  type SilkSide,
  type SilkSideObstacles,
} from './types.js';

export type DesignatorOverflowPolicy = 'move_to_assembly' | 'inside_body' | 'hide';
export type IcCenterPolicy = 'prefer' | 'fallback' | 'never';

export interface AutoDesignatorsOptions {
  refs?: string[];
  sides?: SilkSide | 'both';
  fontSizeMm?: number;
  minFontSizeMm?: number;
  lineWidthMm?: number;
  offsetMm?: number;
  padClearanceMm?: number;
  icCenter?: IcCenterPolicy;
  overflowPolicy?: DesignatorOverflowPolicy;
  extraOccupiedTop?: ReadonlyArray<RectMm>;
  extraOccupiedBottom?: ReadonlyArray<RectMm>;
}

export interface AutoDesignatorsResult {
  patch: PcbPatch;
  placedBoxesBySide: { top: RectMm[]; bottom: RectMm[] };
  stats: {
    totalProcessed: number;
    placedClean: number;
    placedIcCenter: number;
    shrunkToMinFont: number;
    bumpedNeighbors: number;
    movedToAssembly: number;
    fallbackInsideBody: number;
    hidden: number;
    skippedLocked: number;
  };
  overflowRefs: Array<{ ref: string; side: SilkSide; action: DesignatorOverflowPolicy; reason: string }>;
}

interface CandidatePose {
  xMm: number;
  yMm: number;
  rotationDeg: 0 | 90;
  fontSizeMm: number;
  lineWidthMm: number;
  box: RectMm;
  isIcCenter: boolean;
  score: number;
}

interface PlacedEntry {
  part: Body;
  body: SilkBodyEntry;
  prefix: string;
  pose: CandidatePose;
  side: SilkSide;
}

function refPrefix(ref: string): string {
  const m = /^[A-Za-z]+/.exec(ref.trim());
  return m ? m[0].toUpperCase() : '';
}

function buildCandidatesForPart(
  part: Body,
  body: SilkBodyEntry,
  obs: SilkSideObstacles,
  fontSizeMm: number,
  lineWidthMm: number,
  offsetMm: number,
  padClearanceMm: number,
  icCenter: IcCenterPolicy,
  allBodies: ReadonlyArray<SilkBodyEntry>,
  placed: ReadonlyArray<PlacedEntry>,
  ignoreIdx = -1,
): CandidatePose[] {
  const b = body.box;
  const cx = body.cxMm;
  const cy = body.cyMm;
  const isHoriz = body.widthMm >= body.heightMm;
  const gapText = 0.16;

  // Compute text extents for both 0° and 90°
  const sample0 = estimateTextBoxMm(part.ref, 0, 0, fontSizeMm, 0);
  const w0 = rectWidth(sample0);
  const h0 = rectHeight(sample0);
  const sample90 = estimateTextBoxMm(part.ref, 0, 0, fontSizeMm, 90);
  const w90 = rectWidth(sample90);
  const h90 = rectHeight(sample90);

  const rawPoses: Array<{ x: number; y: number; rot: 0 | 90; prefBias: number; isIcCenter: boolean }> = [];

  // Optional large IC center pose (if IC body center is free of pads/holes)
  if (body.isLargeIc && icCenter !== 'never' && body.widthMm >= w0 + 0.8 && body.heightMm >= h0 + 0.8) {
    rawPoses.push({
      x: cx,
      y: cy,
      rot: 0,
      prefBias: icCenter === 'prefer' ? -1.4 : 1.5,
      isIcCenter: true,
    });
  }

  // Primary cardinal sides around body with multiple radial steps (offset, offset+0.45, offset+0.95)
  const radii = [offsetMm, offsetMm + 0.45, offsetMm + 0.95];
  const shifts = [0, -0.55, 0.55];

  for (let ri = 0; ri < radii.length; ri++) {
    const off = radii[ri];
    const radialBias = ri * 1.1;

    // Top & Bottom edges (0° horizontal preferred for horizontal components)
    for (const sh of shifts) {
      const shBias = Math.abs(sh) * 0.4;
      const sx = cx + sh * Math.min(1.5, body.widthMm * 0.45);
      rawPoses.push({ x: sx, y: b.maxY + off + h0 * 0.5, rot: 0, prefBias: radialBias + shBias + (isHoriz ? 0 : 0.35), isIcCenter: false });
      rawPoses.push({ x: sx, y: b.minY - off - h0 * 0.5, rot: 0, prefBias: radialBias + shBias + (isHoriz ? 0.05 : 0.4), isIcCenter: false });
    }

    // Left & Right edges (90° vertical preferred for tall components, 0° also offered)
    for (const sh of shifts) {
      const shBias = Math.abs(sh) * 0.4;
      const sy = cy + sh * Math.min(1.5, body.heightMm * 0.45);
      rawPoses.push({ x: b.minX - off - w90 * 0.5, y: sy, rot: 90, prefBias: radialBias + shBias + (isHoriz ? 0.35 : 0), isIcCenter: false });
      rawPoses.push({ x: b.maxX + off + w90 * 0.5, y: sy, rot: 90, prefBias: radialBias + shBias + (isHoriz ? 0.4 : 0.05), isIcCenter: false });
      if (sh === 0) {
        rawPoses.push({ x: b.maxX + off + w0 * 0.5, y: sy, rot: 0, prefBias: radialBias + 0.45, isIcCenter: false });
        rawPoses.push({ x: b.minX - off - w0 * 0.5, y: sy, rot: 0, prefBias: radialBias + 0.45, isIcCenter: false });
      }
    }
  }

  const prefix = refPrefix(part.ref);
  const valid: CandidatePose[] = [];

  for (const cand of rawPoses) {
    const box = estimateTextBoxMm(part.ref, cand.x, cand.y, fontSizeMm, cand.rot);

    // Hard check 1: inside usable board inset
    if (!rectInside(box, obs.usable, 0.02)) continue;

    // Hard check 2: zero overlap with pads, holes, cutouts (>= padClearanceMm)
    let hardBlocked = false;
    for (const hb of obs.hardBoxes) {
      if (rectOverlaps(box, hb, padClearanceMm)) {
        hardBlocked = true;
        break;
      }
    }
    if (hardBlocked) continue;

    // Hard check 3: zero overlap with already-placed designators/texts on this side
    for (let i = 0; i < placed.length; i++) {
      if (i === ignoreIdx) continue;
      if (rectOverlaps(box, placed[i].pose.box, gapText)) {
        hardBlocked = true;
        break;
      }
    }
    if (hardBlocked) continue;

    // Score calculation: lower is better
    let score = cand.prefBias;
    const distSelf = Math.hypot(cand.x - cx, cand.y - cy);
    score += distSelf * 0.45;

    // Soft check: avoid overlapping OTHER component bodies (comp_body_has_ss) and own body (except IC center)
    for (const other of allBodies) {
      if (other.id === body.id) {
        if (!cand.isIcCenter) {
          const area = rectIntersectionArea(box, other.box);
          if (area > 0.05) score += 4.5 + area * 3.0;
        }
        continue;
      }
      const overlapArea = rectIntersectionArea(box, other.box);
      if (overlapArea > 0.04) {
        // Strong penalty for placing text over another component's SMD body
        score += 9.0 + overlapArea * 6.0;
      } else {
        // Ownership-ambiguity check: penalize if candidate sits closer to another part than to self
        const distOther = Math.hypot(cand.x - other.cxMm, cand.y - other.cyMm);
        if (!cand.isIcCenter && distOther < distSelf - 0.15) {
          score += 5.5 + (distSelf - distOther) * 2.5;
        }
      }
    }

    // Soft check: avoid crushing footprint silkscreen lines
    for (const fs of obs.footprintSilk) {
      if (cand.isIcCenter && fs.owner === body.id) continue;
      if (rectOverlaps(box, fs.box, 0.05)) {
        score += 1.4;
      }
    }

    // Pad breathing-room bonus (prefer spots well clear of pads)
    let minPadGap = Infinity;
    for (const p of obs.pads) {
      const g = rectGapMm(box, p.box);
      if (g < minPadGap) minPadGap = g;
    }
    if (minPadGap < 0.35) {
      score += (0.35 - minPadGap) * 4.0;
    }

    // Row/column alignment bonus with already-placed same-prefix neighbors (e.g. R1/R2/R3 row)
    if (!cand.isIcCenter && prefix) {
      for (let i = 0; i < placed.length; i++) {
        if (i === ignoreIdx) continue;
        const peer = placed[i];
        if (peer.prefix !== prefix || peer.pose.rotationDeg !== cand.rot) continue;
        const dPeer = Math.hypot(peer.pose.xMm - cand.x, peer.pose.yMm - cand.y);
        if (dPeer > 8.5) continue;
        if (cand.rot === 0 && Math.abs(peer.pose.yMm - cand.y) <= 0.25) {
          score -= 0.75;
          break;
        }
        if (cand.rot === 90 && Math.abs(peer.pose.xMm - cand.x) <= 0.25) {
          score -= 0.75;
          break;
        }
      }
    }

    valid.push({
      xMm: round4(cand.x),
      yMm: round4(cand.y),
      rotationDeg: cand.rot,
      fontSizeMm,
      lineWidthMm,
      box,
      isIcCenter: cand.isIcCenter,
      score,
    });
  }

  valid.sort((a, b2) => a.score - b2.score);
  return valid;
}

export function buildAutoDesignatorsSilkPatch(
  scene: Scene,
  options: AutoDesignatorsOptions = {},
  lockedSet: ReadonlySet<string> = new Set(),
): AutoDesignatorsResult {
  const filterSet = Array.isArray(options.refs) && options.refs.length > 0
    ? new Set(options.refs.map((r) => normalizeRefKey(r)).filter(Boolean))
    : null;
  const reqSides: SilkSide[] =
    options.sides === 'top' ? ['top'] : options.sides === 'bottom' ? ['bottom'] : ['top', 'bottom'];

  const stdFontMm = Math.max(0.8, Math.min(2.5, options.fontSizeMm ?? 1.0));
  const minFontMm = Math.max(0.8, Math.min(stdFontMm, options.minFontSizeMm ?? 0.8));
  const lineWidthMm = Math.max(0.15, Math.min(0.4, options.lineWidthMm ?? 0.15));
  const offsetMm = Math.max(0.25, Math.min(2.5, options.offsetMm ?? 0.42));
  const padClearanceMm = Math.max(0.15, Math.min(0.5, options.padClearanceMm ?? 0.18));
  const icCenter: IcCenterPolicy = options.icCenter ?? 'prefer';
  const overflowPolicy: DesignatorOverflowPolicy = options.overflowPolicy ?? 'move_to_assembly';

  const moveDesignators: PcbDesignatorMoveOp[] = [];
  const placedBoxesBySide: { top: RectMm[]; bottom: RectMm[] } = { top: [], bottom: [] };
  const overflowRefs: AutoDesignatorsResult['overflowRefs'] = [];

  const stats: AutoDesignatorsResult['stats'] = {
    totalProcessed: 0,
    placedClean: 0,
    placedIcCenter: 0,
    shrunkToMinFont: 0,
    bumpedNeighbors: 0,
    movedToAssembly: 0,
    fallbackInsideBody: 0,
    hidden: 0,
    skippedLocked: 0,
  };

  for (const side of reqSides) {
    const obs = buildSideObstacles(scene, side);
    const silkLayer = sideToSilkLayer(side);
    const asmLayer = sideToAssemblyLayer(side);
    // EasyEDA Pro Layer 4 natively renders bottom-readable mirrored text when `mirror = false`;
    // setting `mirror = true` double-mirrors and causes backwards text in 3D / manufactured PCB!
    const mirror = false;
    const extraOccupied = side === 'bottom' ? (options.extraOccupiedBottom ?? []) : (options.extraOccupiedTop ?? []);

    const bodyById = new Map(obs.bodies.map((b) => [b.id, b]));
    const sideParts = scene.parts.filter((p) => {
      if (p.addIntoBom === false) {
        // Keep mechanical mounting holes / fiducials (MH*, H*, FID*) excluded, while allowing
        // real electrical DNP footprints (e.g. C28, Y1, R10, J2) with netted pads inside the board!
        const hasNettedPin = p.pins.some((pin) => Boolean(pin.net?.trim()));
        const isMechRef = /^(?:MH|H|FID|HOLE|MNT)\d*$/i.test(p.ref.trim());
        const inBoard =
          p.bounds.maxXNm > scene.board.minXNm &&
          p.bounds.minXNm < scene.board.maxXNm &&
          p.bounds.maxYNm > scene.board.minYNm &&
          p.bounds.minYNm < scene.board.maxYNm;
        if (!hasNettedPin || isMechRef || !inBoard) return false;
      }
      if (p.layer !== obs.copperLayer) return false;
      if (filterSet && !filterSet.has(normalizeRefKey(p.ref))) return false;
      return bodyById.has(p.id);
    });

    const movable: Array<{ part: Body; body: SilkBodyEntry; freedom: number }> = [];
    const placed: PlacedEntry[] = [];

    // Pre-seed extra occupied boxes (e.g. locked free annotations or unmanaged designators)
    for (const eb of extraOccupied) {
      placed.push({
        part: { id: '__occ', ref: '', layer: obs.copperLayer, rotation: 0, xNm: 0, yNm: 0, fixed: true, frame: scene.board, bounds: scene.board, pins: [] },
        body: { id: '__occ', ref: '', name: '', box: eb, widthMm: rectWidth(eb), heightMm: rectHeight(eb), cxMm: (eb.minX + eb.maxX) * 0.5, cyMm: (eb.minY + eb.maxY) * 0.5, isLargeIc: false, isConnector: false, isEdgePart: false },
        prefix: '',
        pose: { xMm: (eb.minX + eb.maxX) * 0.5, yMm: (eb.minY + eb.maxY) * 0.5, rotationDeg: 0, fontSizeMm: stdFontMm, lineWidthMm, box: eb, isIcCenter: false, score: 0 },
        side,
      });
    }

    // Reserve existing locked / unselected designator boxes on this side so we never collide with them
    const selectedIds = new Set(sideParts.map((p) => p.id));
    for (const et of obs.existingTexts) {
      if (et.type === 'Attribute' && et.owner && selectedIds.has(et.owner) && !et.locked) {
        const pObj = sideParts.find((sp) => sp.id === et.owner);
        if (pObj && !pObj.fixed && !lockedSet.has(normalizeRefKey(pObj.ref))) {
          continue; // Will be relocated by this solver
        }
      }
      placed.push({
        part: { id: et.id, ref: '', layer: obs.copperLayer, rotation: 0, xNm: 0, yNm: 0, fixed: true, frame: scene.board, bounds: scene.board, pins: [] },
        body: { id: et.id, ref: '', name: '', box: et.box, widthMm: rectWidth(et.box), heightMm: rectHeight(et.box), cxMm: (et.box.minX + et.box.maxX) * 0.5, cyMm: (et.box.minY + et.box.maxY) * 0.5, isLargeIc: false, isConnector: false, isEdgePart: false },
        prefix: '',
        pose: { xMm: (et.box.minX + et.box.maxX) * 0.5, yMm: (et.box.minY + et.box.maxY) * 0.5, rotationDeg: 0, fontSizeMm: stdFontMm, lineWidthMm, box: et.box, isIcCenter: false, score: 0 },
        side,
      });
    }

    for (const part of sideParts) {
      if (part.fixed || lockedSet.has(normalizeRefKey(part.ref))) {
        stats.skippedLocked++;
        continue;
      }
      const body = bodyById.get(part.id)!;
      const baseFs = body.isLargeIc || body.isConnector ? Math.min(1.2, stdFontMm + 0.15) : stdFontMm;
      const initCands = buildCandidatesForPart(
        part,
        body,
        obs,
        baseFs,
        lineWidthMm,
        offsetMm,
        padClearanceMm,
        icCenter,
        obs.bodies,
        placed,
      );
      movable.push({ part, body, freedom: initCands.length });
    }

    // Priority order:
    // 1. Connectors & large ICs first (anchor landmarks)
    // 2. Tightest parts (fewest initial candidate slots) before spacious parts
    // 3. Spatial sweep (top-to-bottom, left-to-right) for consistent row alignment
    movable.sort((a, b) => {
      const aTier = a.body.isConnector ? 0 : a.body.isLargeIc ? 1 : 2;
      const bTier = b.body.isConnector ? 0 : b.body.isLargeIc ? 1 : 2;
      if (aTier !== bTier) return aTier - bTier;
      if (aTier === 2 && a.freedom !== b.freedom) return a.freedom - b.freedom;
      if (Math.abs(a.body.cyMm - b.body.cyMm) > 1.5) return b.body.cyMm - a.body.cyMm;
      return a.body.cxMm - b.body.cxMm;
    });

    const fixedSeedCount = placed.length;

    for (const item of movable) {
      stats.totalProcessed++;
      const { part, body } = item;
      const prefFs = body.isLargeIc || body.isConnector ? Math.min(1.2, stdFontMm + 0.15) : stdFontMm;
      const prefLw = prefFs >= 1.15 ? Math.max(lineWidthMm, 0.18) : lineWidthMm;

      // Attempt 1: Standard font size
      let cands = buildCandidatesForPart(
        part,
        body,
        obs,
        prefFs,
        prefLw,
        offsetMm,
        padClearanceMm,
        icCenter,
        obs.bodies,
        placed,
      );
      let chosen = cands[0];
      let usedShrunk = false;

      // Attempt 2: Adaptive shrink to JLCPCB floor (0.80 mm / 0.15 mm) if standard failed or heavily overlapped another body
      if ((!chosen || chosen.score > 10) && minFontMm < prefFs - 1e-4) {
        const shrunkCands = buildCandidatesForPart(
          part,
          body,
          obs,
          minFontMm,
          lineWidthMm,
          Math.max(0.28, offsetMm - 0.1),
          padClearanceMm,
          icCenter,
          obs.bodies,
          placed,
        );
        if (shrunkCands[0] && (!chosen || shrunkCands[0].score + 2.5 < chosen.score)) {
          chosen = shrunkCands[0];
          usedShrunk = true;
        }
      }

      // Attempt 3: 1-step 2-opt neighbor bump (if a single already-placed movable neighbor blocked our slot)
      if (!chosen) {
        const unblockedSelf = buildCandidatesForPart(
          part,
          body,
          obs,
          minFontMm,
          lineWidthMm,
          Math.max(0.28, offsetMm - 0.1),
          padClearanceMm,
          icCenter,
          obs.bodies,
          placed.slice(0, fixedSeedCount),
        );
        for (const dream of unblockedSelf.slice(0, 6)) {
          const blockers: number[] = [];
          for (let pi = fixedSeedCount; pi < placed.length; pi++) {
            if (rectOverlaps(dream.box, placed[pi].pose.box, 0.16)) {
              blockers.push(pi);
            }
          }
          if (blockers.length !== 1) continue;
          const bIdx = blockers[0];
          const neighbor = placed[bIdx];
          // Check if neighbor has a clean alternative avoiding dream.box
          const altNeighborCands = buildCandidatesForPart(
            neighbor.part,
            neighbor.body,
            obs,
            neighbor.pose.fontSizeMm,
            neighbor.pose.lineWidthMm,
            offsetMm,
            padClearanceMm,
            icCenter,
            obs.bodies,
            placed,
            bIdx,
          ).filter((alt) => !rectOverlaps(alt.box, dream.box, 0.16));
          if (altNeighborCands.length > 0 && altNeighborCands[0].score < 12) {
            neighbor.pose = altNeighborCands[0];
            chosen = dream;
            usedShrunk = true;
            stats.bumpedNeighbors++;
            break;
          }
        }
      }

      if (chosen) {
        placed.push({
          part,
          body,
          prefix: refPrefix(part.ref),
          pose: chosen,
          side,
        });
        stats.placedClean++;
        if (chosen.isIcCenter) stats.placedIcCenter++;
        if (usedShrunk) stats.shrunkToMinFont++;
      } else {
        // Controlled high-density overflow policy
        const b = boundsNmToRectMm(part.frame);
        const cx = round4((b.minX + b.maxX) * 0.5);
        const cy = round4((b.minY + b.maxY) * 0.5);
        const rot: 0 | 90 = body.widthMm >= body.heightMm ? 0 : 90;
        if (overflowPolicy === 'move_to_assembly') {
          moveDesignators.push({
            ref: part.ref,
            xMm: cx,
            yMm: cy,
            rotationDeg: rot,
            fontSizeMm: minFontMm,
            lineWidthMm,
            alignMode: 5,
            mirror,
            visible: true,
            layer: asmLayer,
          });
          stats.movedToAssembly++;
        } else if (overflowPolicy === 'hide') {
          moveDesignators.push({
            ref: part.ref,
            xMm: cx,
            yMm: cy,
            rotationDeg: rot,
            fontSizeMm: minFontMm,
            lineWidthMm,
            alignMode: 5,
            mirror,
            visible: false,
            layer: silkLayer,
          });
          stats.hidden++;
        } else {
          moveDesignators.push({
            ref: part.ref,
            xMm: cx,
            yMm: cy,
            rotationDeg: rot,
            fontSizeMm: minFontMm,
            lineWidthMm,
            alignMode: 5,
            mirror,
            visible: true,
            layer: silkLayer,
          });
          stats.fallbackInsideBody++;
        }
        overflowRefs.push({
          ref: part.ref,
          side,
          action: overflowPolicy,
          reason: `周边高密无≥${padClearanceMm.toFixed(2)}mm 净空槽位，已按 ${overflowPolicy} 处置`,
        });
      }
    }

    // Emit all placed entries (after any 2-opt neighbor bumps finalized!)
    for (let i = fixedSeedCount; i < placed.length; i++) {
      const entry = placed[i];
      moveDesignators.push({
        ref: entry.part.ref,
        xMm: entry.pose.xMm,
        yMm: entry.pose.yMm,
        rotationDeg: entry.pose.rotationDeg,
        fontSizeMm: round3(entry.pose.fontSizeMm),
        lineWidthMm: round3(entry.pose.lineWidthMm),
        alignMode: 5,
        mirror,
        visible: true,
        layer: silkLayer,
      });
      if (side === 'top') placedBoxesBySide.top.push(entry.pose.box);
      else placedBoxesBySide.bottom.push(entry.pose.box);
    }
  }

  return {
    patch: {
      label: `silk-designators-${moveDesignators.length}`,
      source: 'library_tool',
      ...(moveDesignators.length ? { moveDesignators } : {}),
    },
    placedBoxesBySide,
    stats,
    overflowRefs,
  };
}
