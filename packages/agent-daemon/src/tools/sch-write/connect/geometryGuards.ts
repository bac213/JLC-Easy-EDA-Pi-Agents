import {
  type BBox,
  bboxesOverlap,
  dirVectorFromRotation,
  estimateComponentTextBBoxes,
  normalizeRotation90,
  type Point2D,
  pointOnSegment,
  roundHalf,
  type RouteEndpoint,
  SCHEMATIC_GRID,
  segmentIntersectsRect,
  segmentsFormUnintendedJunction,
} from '../../edaGeometry.js';
import {
  estimateFlagBBox,
  estimatePortBBox,
  flagRotationAlongWire,
  portRotationAlongWire,
  segIntersectsBox,
  snapBetween,
} from '../wireNormalize.js';
import {
  collectConnectedWireIndices,
  collectOwnNetWireSet,
  type ConnectCtx,
  isBoxInsideSheet,
  isPointInsideSheet,
  samePt,
  type TrackedWireSegment,
} from './context.js';
import { createFlagAt, createPortAt, createWireSeg } from './primitives.js';

// Helper: check whether segment [a, b] would short onto a foreign wire (collinear overlap OR perpendicular T-junction/endpoint touch!)
// Uses full connected-component same-net membership so own-net bus wires (e.g. C28.1-C29.1) NEVER falsely trigger `短路风险`!
export function segmentHitsForeignWire(
  ctx: ConnectCtx,
  eps: Point2D[],
  a: Point2D,
  b: Point2D,
  myNet?: string,
): boolean {
  const myNetUp = myNet?.trim().toUpperCase();
  const ownSet = collectOwnNetWireSet(ctx, eps, myNetUp);
  for (let i = 0; i < ctx.drawnWires.length; i++) {
    if (ownSet.has(i)) continue;
    const w = ctx.drawnWires[i];
    if (myNetUp && w.net && w.net === myNetUp) continue;
    if (segmentsFormUnintendedJunction(a, b, w.a, w.b)) return true;
  }
  return false;
}

// Helper: check whether an orthogonal segment [a, b] crosses over a foreign wire (even a clean X-crossing),
// so boundary flags like top-edge GND (J1.A1B12) can prefer a zero-crossing escape into open sky above VBUS!
export function segmentCrossesForeignWire(
  ctx: ConnectCtx,
  eps: Point2D[],
  a: Point2D,
  b: Point2D,
  myNet?: string,
): boolean {
  const myNetUp = myNet?.trim().toUpperCase();
  const ownSet = collectOwnNetWireSet(ctx, eps, myNetUp);
  const isH = Math.abs(a.y - b.y) <= 0.5;
  const isV = Math.abs(a.x - b.x) <= 0.5;
  if (!isH && !isV) return false;
  const aMinX = Math.min(a.x, b.x);
  const aMaxX = Math.max(a.x, b.x);
  const aMinY = Math.min(a.y, b.y);
  const aMaxY = Math.max(a.y, b.y);
  for (let i = 0; i < ctx.drawnWires.length; i++) {
    if (ownSet.has(i)) continue;
    const w = ctx.drawnWires[i];
    if (myNetUp && w.net && w.net === myNetUp) continue;
    const wH = Math.abs(w.a.y - w.b.y) <= 0.5;
    const wV = Math.abs(w.a.x - w.b.x) <= 0.5;
    if (isV && wH) {
      const x = a.x;
      const y = w.a.y;
      const wMinX = Math.min(w.a.x, w.b.x);
      const wMaxX = Math.max(w.a.x, w.b.x);
      if (x > wMinX + 0.5 && x < wMaxX - 0.5 && y > aMinY + 0.5 && y < aMaxY - 0.5) return true;
    } else if (isH && wV) {
      const y = a.y;
      const x = w.a.x;
      const wMinY = Math.min(w.a.y, w.b.y);
      const wMaxY = Math.max(w.a.y, w.b.y);
      if (y > wMinY + 0.5 && y < wMaxY - 0.5 && x > aMinX + 0.5 && x < aMaxX - 0.5) return true;
    }
  }
  return false;
}

// Helper: check whether an anchor point (fx, fy) directly causes a hard short (lands outside sheet, inside body, on unrelated pin, or on a foreign wire)
export function hasHardAnchorShort(
  ctx: ConnectCtx,
  eps: Point2D[],
  fx: number,
  fy: number,
  myNet?: string,
): boolean {
  if (!isPointInsideSheet(ctx, fx, fy)) return true;
  const pt: Point2D = { x: fx, y: fy };
  for (const obs of ctx.obstacles) {
    if (
      fx > obs.bodyBBox.minX + 0.5 &&
      fx < obs.bodyBBox.maxX - 0.5 &&
      fy > obs.bodyBBox.minY + 0.5 &&
      fy < obs.bodyBBox.maxY - 0.5
    ) {
      return true;
    }
  }
  for (const p of ctx.allPinPoints) {
    if (eps.some((ep) => samePt(p, ep))) continue;
    if (samePt(p, pt)) return true;
  }
  const myNetUp = myNet?.trim().toUpperCase();
  const ownSet = collectOwnNetWireSet(ctx, eps, myNetUp);
  for (let i = 0; i < ctx.drawnWires.length; i++) {
    if (ownSet.has(i)) continue;
    const w = ctx.drawnWires[i];
    if (myNetUp && w.net && w.net === myNetUp) continue;
    if (pointOnSegment(pt, w.a, w.b, 0.5)) return true;
  }
  return false;
}

// Helper: detect whether placing a flag/port at (px, py) with body `box` lands INLINE on an existing wire
// physically attached to `ep`. A separate same-name island cannot host its branch.
// Foreign wires are intentionally excluded here so they are handled by short-circuit avoidance instead of T-branching.
export function findOwnInlineWireHit(
  ctx: ConnectCtx,
  ep: RouteEndpoint,
  px: number,
  py: number,
  box: BBox,
  myNet?: string,
): TrackedWireSegment | undefined {
  const pt: Point2D = { x: px, y: py };
  const myNetUp = myNet?.trim().toUpperCase();
  let fallbackPtHit: TrackedWireSegment | undefined;
  let fallbackEpBoxHit: TrackedWireSegment | undefined;
  let fallbackBoxHit: TrackedWireSegment | undefined;
  const connected = collectConnectedWireIndices(ctx, ep);
  for (const [i, w] of ctx.drawnWires.entries()) {
    const touchesEp = pointOnSegment(ep, w.a, w.b, 0.5);
    if (myNetUp && w.net && !w.net.startsWith('$') && w.net !== myNetUp) continue;
    if (!connected.has(i)) continue;
    if (pointOnSegment(pt, w.a, w.b, 0.5)) {
      if (touchesEp) return w;
      if (!fallbackPtHit) fallbackPtHit = w;
      continue;
    }
    if (segIntersectsBox(w.a, w.b, box)) {
      if (touchesEp && !fallbackEpBoxHit) fallbackEpBoxHit = w;
      else if (!fallbackBoxHit) fallbackBoxHit = w;
    }
  }
  return fallbackPtHit ?? fallbackEpBoxHit ?? fallbackBoxHit;
}

// Helper: detect if a coordinate endpoint sits at the FREE OPEN TIP of a single wire stub
// (not inline mid-wire and not a multi-way junction). Returns outward continuation direction (0/90/180/270) or null.
export function inferOpenWireTipDirection(
  ctx: ConnectCtx,
  pt: Point2D,
  myNet?: string,
): number | null {
  const myNetUp = myNet?.trim().toUpperCase();
  const incomingDirs = new Set<number>();
  for (const w of ctx.drawnWires) {
    if (!pointOnSegment(pt, w.a, w.b, 0.5)) continue;
    if (myNetUp && w.net && w.net !== myNetUp) return null;
    const atA = samePt(pt, w.a);
    const atB = samePt(pt, w.b);
    if (!atA && !atB) {
      // Strictly inside segment interior -> inline on through-wire, NOT a free tip
      return null;
    }
    const other = atA ? w.b : w.a;
    const dx = other.x - pt.x;
    const dy = other.y - pt.y;
    if (Math.hypot(dx, dy) <= 0.5) continue;
    let dirToOther: number;
    if (Math.abs(dx) >= Math.abs(dy)) {
      dirToOther = dx > 0 ? 0 : 180;
    } else {
      dirToOther = dy > 0 ? 90 : 270;
    }
    incomingDirs.add(dirToOther);
  }
  if (incomingDirs.size !== 1) return null;
  const onlyIn = Array.from(incomingDirs)[0];
  return normalizeRotation90((onlyIn + 180) % 360);
}

// Helper: check whether placing a Power/GND symbol at (fx, fy) goes outside sheet or collides with nearby bodies, text boxes, other pins, wires, or flags
export function hasFlagCollision(
  ctx: ConnectCtx,
  epOrList: Point2D | Point2D[],
  kind: 'VCC' | 'GND' | 'AGND' | 'PGND',
  fx: number,
  fy: number,
  flagRot: number,
  myNet?: string,
  allowTouchingOpenTipAt?: Point2D,
  checkComponentText = true,
): boolean {
  const eps = Array.isArray(epOrList) ? epOrList : [epOrList];
  const fbox = estimateFlagBBox(kind, fx, fy, flagRot, myNet);
  // 0. Must stay inside sheet drawable area & outside title block (prevents OBJECTOUTSIDESHEET!)
  if (!isBoxInsideSheet(ctx, fbox)) return true;
  // 1. Overlaps another flag/port symbol
  if (ctx.usedFlagBoxes.some((b) => bboxesOverlap(fbox, b.box, true))) return true;
  // 2. Cuts into any component body or unrelated pin leg shank
  if (ctx.obstacles.some((o) => bboxesOverlap(fbox, o.bodyBBox, true))) return true;
  if (ctx.pinLegEntries.some((leg) => !eps.some((ep) => samePt(ep, leg.tip)) && bboxesOverlap(fbox, leg.box, true))) {
    return true;
  }
  // 2b. Overlaps Ref/Value silkscreen text boxes of foreign components (e.g. R1 value text) or own horizontal 2-pin component (e.g. FB1)
  if (checkComponentText) {
    const ownerCompIds = new Set<string>();
    for (const ep of eps) {
      const m = ctx.pinByCoordKey.get(`${ep.x},${ep.y}`);
      if (m) ownerCompIds.add(m.primitiveId);
    }
    for (const o of ctx.obstacles) {
      const isOwner = ownerCompIds.has(o.primitiveId);
      const isOwnHoriz2Pin =
        isOwner &&
        o.pinCount === 2 &&
        o.fullBBox.maxX - o.fullBBox.minX >= o.fullBBox.maxY - o.fullBBox.minY;
      if (isOwner && !isOwnHoriz2Pin) continue;
      const textBoxes = estimateComponentTextBBoxes(
        o.bodyBBox,
        o.fullBBox,
        o.pinCount,
        o.ref,
        o.displayValue,
        {
          originX: o.x,
          originY: o.y,
          rotation: o.rotation,
          mirror: o.mirror,
          textAnchors: o.textAnchors,
          liveLabels: o.textLabels,
          pins: o.pins,
        },
      );
      if (textBoxes.some((tb) => bboxesOverlap(fbox, tb, true))) return true;
    }
  }
  // 3. Smashes onto any unrelated component pin (e.g. adjacent 10-mil pitch pin below/above!)
  for (const pt of ctx.allPinPoints) {
    if (eps.some((ep) => samePt(pt, ep))) continue;
    if (pt.x >= fbox.minX && pt.x <= fbox.maxX && pt.y >= fbox.minY && pt.y <= fbox.maxY) {
      return true;
    }
  }
  // 4. Never place a flag inline on ANY existing wire (even same-net!) or slicing a foreign wire.
  //    When capping a free open stub tip (allowTouchingOpenTipAt), permit the stub wire whose endpoint IS that tip
  //    as long as the wire extends strictly AWAY from the flag body (does not cut across the symbol interior).
  const myNetUp = myNet?.trim().toUpperCase();
  for (const w of ctx.drawnWires) {
    if (allowTouchingOpenTipAt && (samePt(allowTouchingOpenTipAt, w.a) || samePt(allowTouchingOpenTipAt, w.b))) {
      const other = samePt(allowTouchingOpenTipAt, w.a) ? w.b : w.a;
      const innerBox: BBox = {
        minX: fbox.minX + 3,
        minY: fbox.minY + 3,
        maxX: fbox.maxX - 3,
        maxY: fbox.maxY - 3,
      };
      const cutsInterior =
        innerBox.minX < innerBox.maxX &&
        innerBox.minY < innerBox.maxY &&
        segIntersectsBox(w.a, w.b, innerBox);
      const otherInsideFlag =
        other.x >= fbox.minX + 1 &&
        other.x <= fbox.maxX - 1 &&
        other.y >= fbox.minY + 1 &&
        other.y <= fbox.maxY - 1;
      if (!cutsInterior && !otherInsideFlag) {
        continue;
      }
    }
    if (pointOnSegment({ x: fx, y: fy }, w.a, w.b, 0.5)) return true;
    if (segIntersectsBox(w.a, w.b, fbox)) return true;
    if (myNetUp && w.net && w.net === myNetUp) continue;
    if (eps.some((ep) => pointOnSegment(ep, w.a, w.b, 0.5))) continue;
  }
  return false;
}

// Helper: identify a foreign component (body or horizontal 2-pin silkscreen) blocking a NetPort at (px, py)
export function findBlockingPartForPort(
  ctx: ConnectCtx,
  epOrList: Point2D | Point2D[],
  wireDir: number,
  px: number,
  py: number,
  myNet?: string,
): string | null {
  const eps = Array.isArray(epOrList) ? epOrList : [epOrList];
  const pbox = estimatePortBBox(wireDir, px, py, myNet);
  const ownerCompIds = new Set<string>();
  for (const ep of eps) {
    const m = ctx.pinByCoordKey.get(`${ep.x},${ep.y}`);
    if (m) ownerCompIds.add(m.primitiveId);
  }
  for (const o of ctx.obstacles) {
    if (bboxesOverlap(pbox, o.bodyBBox, true)) {
      return ownerCompIds.has(o.primitiveId) ? null : o.ref;
    }
    // Also guard foreign component silkscreen Ref/Value boxes (live attrs / symbol textAnchors / fallback)
    if (!ownerCompIds.has(o.primitiveId)) {
      const textBoxes = estimateComponentTextBBoxes(
        o.bodyBBox,
        o.fullBBox,
        o.pinCount,
        o.ref,
        o.displayValue,
        {
          originX: o.x,
          originY: o.y,
          rotation: o.rotation,
          mirror: o.mirror,
          textAnchors: o.textAnchors,
          liveLabels: o.textLabels,
          pins: o.pins,
        },
      );
      if (textBoxes.some((tb) => bboxesOverlap(pbox, tb, true))) {
        return o.ref;
      }
    }
  }
  return null;
}

// Helper: check whether placing a NetPort at (px, py) along wireDir goes outside sheet or collides with obstacles/pins/wires/flags
export function hasPortCollision(
  ctx: ConnectCtx,
  epOrList: Point2D | Point2D[],
  wireDir: number,
  px: number,
  py: number,
  myNet?: string,
): boolean {
  const eps = Array.isArray(epOrList) ? epOrList : [epOrList];
  const pbox = estimatePortBBox(wireDir, px, py, myNet);
  if (!isBoxInsideSheet(ctx, pbox)) return true;
  if (ctx.usedFlagBoxes.some((b) => bboxesOverlap(pbox, b.box, true))) return true;
  for (const o of ctx.obstacles) {
    if (bboxesOverlap(pbox, o.bodyBBox, true)) return true;
  }
  if (ctx.pinLegEntries.some((leg) => !eps.some((ep) => samePt(ep, leg.tip)) && bboxesOverlap(pbox, leg.box, true))) {
    return true;
  }
  if (findBlockingPartForPort(ctx, eps, wireDir, px, py, myNet)) return true;
  for (const pt of ctx.allPinPoints) {
    if (eps.some((ep) => samePt(pt, ep))) continue;
    if (pt.x >= pbox.minX && pt.x <= pbox.maxX && pt.y >= pbox.minY && pt.y <= pbox.maxY) {
      return true;
    }
  }
  for (const w of ctx.drawnWires) {
    if (pointOnSegment({ x: px, y: py }, w.a, w.b, 0.5)) return true;
    if (segIntersectsBox(w.a, w.b, pbox)) return true;
  }
  return false;
}

// Helper: check whether an orthogonal segment touches an unrelated pin, cuts a component body, or shorts a foreign wire
export function segmentClearForStub(
  ctx: ConnectCtx,
  epOrList: Point2D | Point2D[],
  a: Point2D,
  b: Point2D,
  myNet?: string,
): boolean {
  const eps = Array.isArray(epOrList) ? epOrList : [epOrList];
  if (ctx.pinLegs.some((leg) => segmentIntersectsRect(a, b, leg))) return false;
  if (!isPointInsideSheet(ctx, b.x, b.y)) return false;
  for (const obs of ctx.obstacles) {
    if (segIntersectsBox(a, b, obs.bodyBBox)) return false;
  }
  for (const pt of ctx.allPinPoints) {
    if (eps.some((ep) => samePt(pt, ep))) continue;
    if (pointOnSegment(pt, a, b, 0.5)) return false;
  }
  if (segmentHitsForeignWire(ctx, eps, a, b, myNet)) return false;
  return true;
}

// Helper: check whether an orthogonal segment [a, b] slices through any existing flag/NetPort body or text label
// (e.g. J405.2 vertical wire cutting through J405.1's VBUS_5V text, or R403.1 wire cutting through BSL_UART_TX text).
export function segmentCutsUsedFlagOrPort(
  ctx: ConnectCtx,
  epOrList: Point2D | Point2D[],
  a: Point2D,
  b: Point2D,
): boolean {
  const eps = Array.isArray(epOrList) ? epOrList : [epOrList];
  for (const entry of ctx.usedFlagBoxes) {
    if (entry.anchor && eps.some((ep) => samePt(ep, entry.anchor!))) continue;
    if (segIntersectsBox(a, b, entry.box)) return true;
  }
  return false;
}

// Helper: T-branch a Power/GND flag cleanly perpendicular OFF an existing wire (never inline on the wire!)
export async function tryTBranchFlagOffWire(
  ctx: ConnectCtx,
  ep: RouteEndpoint,
  wire: TrackedWireSegment,
  net: string,
  kind: 'VCC' | 'GND' | 'AGND' | 'PGND',
  sourceLabel?: string,
): Promise<boolean> {
  const vec = dirVectorFromRotation(ep.rotation);
  const isHoriz = Math.abs(wire.a.y - wire.b.y) <= 0.5;
  const isVert = Math.abs(wire.a.x - wire.b.x) <= 0.5;

  if (isHoriz) {
    const wy = wire.a.y;
    const wMinX = Math.min(wire.a.x, wire.b.x);
    const wMaxX = Math.max(wire.a.x, wire.b.x);
    // Prefer aligning directly with an existing vertical branch/corner touching this horizontal wire
    // (e.g. U1.SYS vertical line meeting L1.2's horizontal wire at (630,680)) to form a clean single-dot "+" cross!
    const myNetUp = net.trim().toUpperCase();
    const alignedJunctionXs: number[] = [];
    for (const dw of ctx.drawnWires) {
      if (Math.abs(dw.a.x - dw.b.x) > 0.5) continue; // vertical segments only
      if (dw.net && myNetUp && dw.net !== myNetUp) continue;
      const vx = dw.a.x;
      if (vx < wMinX - 0.5 || vx > wMaxX + 0.5) continue;
      if (Math.abs(dw.a.y - wy) <= 0.5 || Math.abs(dw.b.y - wy) <= 0.5) {
        const rx = roundHalf(vx);
        if (!alignedJunctionXs.includes(rx)) alignedJunctionXs.push(rx);
      }
    }
    const midX = snapBetween((wMinX + wMaxX) / 2, wMinX, wMaxX, SCHEMATIC_GRID);
    const tapCandidates = Array.from(
      new Set(
        [
          ...alignedJunctionXs,
          snapBetween(ep.x + vec.dx * 20, wMinX, wMaxX, SCHEMATIC_GRID),
          midX,
          snapBetween(midX + 20, wMinX, wMaxX, SCHEMATIC_GRID),
          snapBetween(midX - 20, wMinX, wMaxX, SCHEMATIC_GRID),
          snapBetween(ep.x + vec.dx * 30, wMinX, wMaxX, SCHEMATIC_GRID),
          snapBetween(ep.x + vec.dx * 10, wMinX, wMaxX, SCHEMATIC_GRID),
          snapBetween(ep.x, wMinX, wMaxX, SCHEMATIC_GRID),
        ].filter((tx) => tx >= wMinX - 0.5 && tx <= wMaxX + 0.5),
      ),
    );
    const uprightDyList = kind === 'VCC' ? [40, 30, 50, 60] : [-40, -30, -50, -60];
    const fallbackDyList = kind === 'VCC' ? [-30, -40] : [30, 40];
    const tryHorizTBranchPass = async (dyChoices: number[], avoidLabelCut: boolean): Promise<boolean> => {
      for (const tapX of tapCandidates) {
        const tapPt: Point2D = { x: tapX, y: wy };
        if (ctx.allPinPoints.some((p) => !samePt(p, ep) && samePt(p, tapPt))) continue;
        for (const dy of dyChoices) {
          const tipY = roundHalf(wy + dy);
          const branchRot = flagRotationAlongWire(kind, dy > 0 ? 90 : 270);
          const eps = [ep, tapPt];
          if (
            segmentClearForStub(ctx, eps, tapPt, { x: tapX, y: tipY }, net) &&
            (!avoidLabelCut || !segmentCutsUsedFlagOrPort(ctx, eps, tapPt, { x: tapX, y: tipY })) &&
            !hasFlagCollision(ctx, eps, kind, tapX, tipY, branchRot, net)
          ) {
            await createWireSeg(ctx, [tapX, wy, tapX, tipY], undefined, net);
            await createFlagAt(ctx, kind, net, tapX, tipY, branchRot, sourceLabel);
            ctx.styleCorrections.push(
              `避线分支: ${sourceLabel ?? '引脚'}(${net}) 外延方向已有直连导线，禁止将符号直接压在线上，已自动垂直 T 形引出分支。`,
            );
            return true;
          }
        }
      }
      return false;
    };
    if (await tryHorizTBranchPass(uprightDyList, true)) return true;
    if (await tryHorizTBranchPass(uprightDyList, false)) return true;
    if (await tryHorizTBranchPass(fallbackDyList, false)) return true;
  } else if (isVert) {
    const wx = wire.a.x;
    const wMinY = Math.min(wire.a.y, wire.b.y);
    const wMaxY = Math.max(wire.a.y, wire.b.y);
    const myNetUp = net.trim().toUpperCase();
    const alignedJunctionYs: number[] = [];
    for (const dw of ctx.drawnWires) {
      if (Math.abs(dw.a.y - dw.b.y) > 0.5) continue; // horizontal segments only
      if (dw.net && myNetUp && dw.net !== myNetUp) continue;
      const hy = dw.a.y;
      if (hy < wMinY - 0.5 || hy > wMaxY + 0.5) continue;
      if (Math.abs(dw.a.x - wx) <= 0.5 || Math.abs(dw.b.x - wx) <= 0.5) {
        const ry = roundHalf(hy);
        if (!alignedJunctionYs.includes(ry)) alignedJunctionYs.push(ry);
      }
    }
    const midY = snapBetween((wMinY + wMaxY) / 2, wMinY, wMaxY, SCHEMATIC_GRID);
    const tapCandidates = Array.from(
      new Set(
        [
          ...alignedJunctionYs,
          snapBetween(ep.y + vec.dy * 20, wMinY, wMaxY, SCHEMATIC_GRID),
          midY,
          snapBetween(ep.y + vec.dy * 30, wMinY, wMaxY, SCHEMATIC_GRID),
          snapBetween(ep.y + vec.dy * 10, wMinY, wMaxY, SCHEMATIC_GRID),
          snapBetween(ep.y, wMinY, wMaxY, SCHEMATIC_GRID),
        ].filter((ty) => ty >= wMinY - 0.5 && ty <= wMaxY + 0.5),
      ),
    );
    const dxList = [30, -30, 40, -40, 50, -50];
    for (const tapY of tapCandidates) {
      const tapPt: Point2D = { x: wx, y: tapY };
      if (ctx.allPinPoints.some((p) => !samePt(p, ep) && samePt(p, tapPt))) continue;
      for (const dx of dxList) {
        const tipX = roundHalf(wx + dx);
        const branchRot = flagRotationAlongWire(kind, dx > 0 ? 0 : 180);
        const eps = [ep, tapPt];
        if (
          segmentClearForStub(ctx, eps, tapPt, { x: tipX, y: tapY }, net) &&
          !hasFlagCollision(ctx, eps, kind, tipX, tapY, branchRot, net)
        ) {
          await createWireSeg(ctx, [wx, tapY, tipX, tapY], undefined, net);
          await createFlagAt(ctx, kind, net, tipX, tapY, branchRot, sourceLabel);
          ctx.styleCorrections.push(
            `避线分支: ${sourceLabel ?? '引脚'}(${net}) 外延方向已有直连导线，禁止将符号直接压在线上，已自动水平 T 形引出分支。`,
          );
          return true;
        }
      }
    }
  }
  return false;
}

// Helper: T-branch a NetPort cleanly OFF an existing wire (prefers horizontal readable orientation!)
export async function tryTBranchPortOffWire(
  ctx: ConnectCtx,
  ep: RouteEndpoint,
  wire: TrackedWireSegment,
  dir: 'IN' | 'OUT' | 'BI',
  net: string,
): Promise<boolean> {
  const vec = dirVectorFromRotation(ep.rotation);
  const isHoriz = Math.abs(wire.a.y - wire.b.y) <= 0.5;
  const isVert = Math.abs(wire.a.x - wire.b.x) <= 0.5;

  if (isHoriz) {
    const wy = wire.a.y;
    const wMinX = Math.min(wire.a.x, wire.b.x);
    const wMaxX = Math.max(wire.a.x, wire.b.x);
    const midX = snapBetween((wMinX + wMaxX) / 2, wMinX, wMaxX, 5);
    const tapCandidates = Array.from(
      new Set(
        [
          midX,
          snapBetween(ep.x + vec.dx * 20, wMinX, wMaxX, 5),
          snapBetween(ep.x + vec.dx * 10, wMinX, wMaxX, 5),
          snapBetween(ep.x, wMinX, wMaxX, 5),
        ].filter((tx) => tx >= wMinX - 0.5 && tx <= wMaxX + 0.5),
      ),
    );
    const dyList = [30, -30, 40, -40, 50, -50];
    const elbowDirs: Array<1 | -1> = vec.dx < 0 ? [-1, 1] : [1, -1];

    // Pass 1: perpendicular T-branch + 20-unit horizontal elbow -> horizontal, highly readable NetPort!
    // Try strictly zero-crossing branches first so lower signals (e.g. CANL) never hop across upper sibling wires (CANH)!
    for (const forbidCross of [true, false]) {
      for (const tapX of tapCandidates) {
        const tapPt: Point2D = { x: tapX, y: wy };
        if (ctx.allPinPoints.some((p) => !samePt(p, ep) && samePt(p, tapPt))) continue;
        const eps = [ep, tapPt];
        for (const dy of dyList) {
          const tipY = roundHalf(wy + dy);
          if (!segmentClearForStub(ctx, eps, tapPt, { x: tapX, y: tipY }, net)) continue;
          if (forbidCross && segmentCrossesForeignWire(ctx, eps, tapPt, { x: tapX, y: tipY }, net)) continue;
          for (const ex of elbowDirs) {
            const tipX = roundHalf(tapX + ex * 20);
            const horizDir: 0 | 180 = ex > 0 ? 0 : 180;
            const elbowPts = [...eps, { x: tapX, y: tipY }];
            if (
              segmentClearForStub(ctx, elbowPts, { x: tapX, y: tipY }, { x: tipX, y: tipY }, net) &&
              (!forbidCross ||
                !segmentCrossesForeignWire(ctx, elbowPts, { x: tapX, y: tipY }, { x: tipX, y: tipY }, net)) &&
              !hasPortCollision(ctx, elbowPts, horizDir, tipX, tipY, net)
            ) {
              await createWireSeg(
                ctx,
                [
                  [tapX, wy, tapX, tipY],
                  [tapX, tipY, tipX, tipY],
                ],
                undefined,
                net,
              );
              await createPortAt(ctx, dir, net, tipX, tipY, portRotationAlongWire(dir, horizDir), horizDir);
              ctx.styleCorrections.push(
                `避线分支: 端口 '${net}' 禁止直接压在导线上，已自动 T 形引出独立分支放置。`,
              );
              return true;
            }
          }
        }
      }
    }

    // Pass 2: pure vertical T-branch fallback (zero-crossing first)
    for (const forbidCross of [true, false]) {
      for (const tapX of tapCandidates) {
        const tapPt: Point2D = { x: tapX, y: wy };
        if (ctx.allPinPoints.some((p) => !samePt(p, ep) && samePt(p, tapPt))) continue;
        const eps = [ep, tapPt];
        for (const dy of dyList) {
          const tipY = roundHalf(wy + dy);
          const vDir: 90 | 270 = dy > 0 ? 90 : 270;
          if (
            segmentClearForStub(ctx, eps, tapPt, { x: tapX, y: tipY }, net) &&
            (!forbidCross || !segmentCrossesForeignWire(ctx, eps, tapPt, { x: tapX, y: tipY }, net)) &&
            !hasPortCollision(ctx, eps, vDir, tapX, tipY, net)
          ) {
            await createWireSeg(ctx, [tapX, wy, tapX, tipY], undefined, net);
            await createPortAt(ctx, dir, net, tapX, tipY, portRotationAlongWire(dir, vDir), vDir);
            ctx.styleCorrections.push(
              `避线分支: 端口 '${net}' 禁止直接压在导线上，已自动垂直 T 形引出独立分支放置。`,
            );
            return true;
          }
        }
      }
    }
  } else if (isVert) {
    const wx = wire.a.x;
    const wMinY = Math.min(wire.a.y, wire.b.y);
    const wMaxY = Math.max(wire.a.y, wire.b.y);
    const midY = snapBetween((wMinY + wMaxY) / 2, wMinY, wMaxY, 5);
    const tapCandidates = Array.from(
      new Set(
        [
          midY,
          snapBetween(ep.y + vec.dy * 20, wMinY, wMaxY, 5),
          snapBetween(ep.y + vec.dy * 10, wMinY, wMaxY, 5),
          snapBetween(ep.y, wMinY, wMaxY, 5),
        ].filter((ty) => ty >= wMinY - 0.5 && ty <= wMaxY + 0.5),
      ),
    );
    const dxList = [-30, 30, -40, 40, -50, 50];
    for (const forbidCross of [true, false]) {
      for (const tapY of tapCandidates) {
        const tapPt: Point2D = { x: wx, y: tapY };
        if (ctx.allPinPoints.some((p) => !samePt(p, ep) && samePt(p, tapPt))) continue;
        const eps = [ep, tapPt];
        for (const dx of dxList) {
          const tipX = roundHalf(wx + dx);
          const hDir: 0 | 180 = dx > 0 ? 0 : 180;
          if (
            segmentClearForStub(ctx, eps, tapPt, { x: tipX, y: tapY }, net) &&
            (!forbidCross || !segmentCrossesForeignWire(ctx, eps, tapPt, { x: tipX, y: tapY }, net)) &&
            !hasPortCollision(ctx, eps, hDir, tipX, tapY, net)
          ) {
            await createWireSeg(ctx, [wx, tapY, tipX, tapY], undefined, net);
            await createPortAt(ctx, dir, net, tipX, tapY, portRotationAlongWire(dir, hDir), hDir);
            ctx.styleCorrections.push(
              `避线分支: 端口 '${net}' 禁止直接压在导线上，已自动水平 T 形引出独立分支放置。`,
            );
            return true;
          }
        }
      }
    }
  }
  return false;
}
