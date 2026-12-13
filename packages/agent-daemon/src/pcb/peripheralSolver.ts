import type { BoundsNm } from './padBounds.js';
import type {
  Peripheral,
  PlacementProblem,
  PointNm,
  Translation,
} from './peripheralTypes.js';

type Side = 'left' | 'right' | 'bottom' | 'top';

type AxisSpec = {
  side: Side;
  index: number;
  horizontalNormal: boolean;
  normalDir: 1 | -1;
};

type PartInfo = {
  id: string;
  bounds: BoundsNm;
  pin: PointNm;
  target: PointNm;
  width: number;
  height: number;
  refSpan: number;
  origDx: number;
  origDy: number;
  origDist: number;
  usableMinKx: number;
  usableMaxKx: number;
  usableMinKy: number;
  usableMaxKy: number;
  feasibleMinKx: number;
  feasibleMaxKx: number;
  feasibleMinKy: number;
  feasibleMaxKy: number;
  sideInward: Record<Side, number>;
  rankedSides: Side[];
  primarySide: Side;
  relevantObstacles: BoundsNm[];
  canPossiblyPlace: boolean;
};

type PlacedPart = {
  part: PartInfo;
  side: Side;
  kx: number;
  ky: number;
  dxNm: number;
  dyNm: number;
  bounds: BoundsNm;
  pinX: number;
  pinY: number;
  dist: number;
  tierOffset: number;
  score: number;
};

type Interval = { min: number; max: number };

type Budget = { remaining: number };

type SidePlanResult = {
  placed: PlacedPart[];
  totalScore: number;
};

const MAX_ABS_NM = 1e14;
const MAX_GRID_STEPS = 1e14;
const MAX_ROWS_PER_SIDE = 6;
const MAX_NORMAL_LINES = 96;
const MAX_TIER_STEPS = 6;
const MAX_CANDIDATE_EVALS = 80_000;
const PASS2_RESERVE_EVALS = 12_000;

const AXIS_SPECS: readonly AxisSpec[] = [
  { side: 'left', index: 0, horizontalNormal: true, normalDir: -1 },
  { side: 'right', index: 1, horizontalNormal: true, normalDir: 1 },
  { side: 'bottom', index: 2, horizontalNormal: false, normalDir: -1 },
  { side: 'top', index: 3, horizontalNormal: false, normalDir: 1 },
];

const SPEC_BY_SIDE: Record<Side, AxisSpec> = {
  left: AXIS_SPECS[0],
  right: AXIS_SPECS[1],
  bottom: AXIS_SPECS[2],
  top: AXIS_SPECS[3],
};

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

function compareId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function fail(message: string): never {
  throw new Error('Peripheral solver: ' + message);
}

function isFiniteCoord(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= MAX_ABS_NM;
}

function assertBounds(value: unknown, label: string): BoundsNm {
  if (!value || typeof value !== 'object') fail(`invalid ${label}`);
  const b = value as BoundsNm;
  if (
    !isFiniteCoord(b.minXNm) ||
    !isFiniteCoord(b.minYNm) ||
    !isFiniteCoord(b.maxXNm) ||
    !isFiniteCoord(b.maxYNm) ||
    b.minXNm >= b.maxXNm ||
    b.minYNm >= b.maxYNm
  ) {
    fail(`invalid ${label}`);
  }
  return {
    minXNm: normalizeZero(b.minXNm),
    minYNm: normalizeZero(b.minYNm),
    maxXNm: normalizeZero(b.maxXNm),
    maxYNm: normalizeZero(b.maxYNm),
  };
}

function assertPoint(value: unknown, label: string): PointNm {
  if (!value || typeof value !== 'object') fail(`invalid ${label}`);
  const p = value as PointNm;
  if (!isFiniteCoord(p.xNm) || !isFiniteCoord(p.yNm)) {
    fail(`invalid ${label}`);
  }
  return {
    xNm: normalizeZero(p.xNm),
    yNm: normalizeZero(p.yNm),
  };
}

function ceilGridSteps(minDelta: number, gridNm: number): number {
  let k = Math.ceil(minDelta / gridNm);
  for (let i = 0; i < 4 && k * gridNm < minDelta; i++) k += 1;
  for (let i = 0; i < 4 && (k - 1) * gridNm >= minDelta; i++) k -= 1;
  return normalizeZero(k);
}

function floorGridSteps(maxDelta: number, gridNm: number): number {
  let k = Math.floor(maxDelta / gridNm);
  for (let i = 0; i < 4 && k * gridNm > maxDelta; i++) k -= 1;
  for (let i = 0; i < 4 && (k + 1) * gridNm <= maxDelta; i++) k += 1;
  return normalizeZero(k);
}

function strictCeilGridSteps(lowerDelta: number, gridNm: number): number {
  let k = Math.floor(lowerDelta / gridNm) + 1;
  for (let i = 0; i < 4 && k * gridNm <= lowerDelta; i++) k += 1;
  for (let i = 0; i < 4 && (k - 1) * gridNm > lowerDelta; i++) k -= 1;
  return normalizeZero(k);
}

function strictFloorGridSteps(upperDelta: number, gridNm: number): number {
  let k = Math.ceil(upperDelta / gridNm) - 1;
  for (let i = 0; i < 4 && k * gridNm >= upperDelta; i++) k -= 1;
  for (let i = 0; i < 4 && (k + 1) * gridNm < upperDelta; i++) k += 1;
  return normalizeZero(k);
}

function roundGridSteps(delta: number, gridNm: number): number {
  return normalizeZero(Math.round(delta / gridNm));
}

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function translateBounds(b: BoundsNm, dxNm: number, dyNm: number): BoundsNm {
  return {
    minXNm: normalizeZero(b.minXNm + dxNm),
    minYNm: normalizeZero(b.minYNm + dyNm),
    maxXNm: normalizeZero(b.maxXNm + dxNm),
    maxYNm: normalizeZero(b.maxYNm + dyNm),
  };
}

function boxesClear(a: BoundsNm, b: BoundsNm, gapNm: number): boolean {
  return (
    a.maxXNm + gapNm <= b.minXNm ||
    b.maxXNm + gapNm <= a.minXNm ||
    a.maxYNm + gapNm <= b.minYNm ||
    b.maxYNm + gapNm <= a.minYNm
  );
}

function boxWithinUsable(box: BoundsNm, usable: BoundsNm): boolean {
  return (
    box.minXNm >= usable.minXNm &&
    box.maxXNm <= usable.maxXNm &&
    box.minYNm >= usable.minYNm &&
    box.maxYNm <= usable.maxYNm
  );
}

function isShorter(newDx: number, newDy: number, origDx: number, origDy: number): boolean {
  if (
    Number.isSafeInteger(newDx) &&
    Number.isSafeInteger(newDy) &&
    Number.isSafeInteger(origDx) &&
    Number.isSafeInteger(origDy)
  ) {
    const newSq = BigInt(newDx) * BigInt(newDx) + BigInt(newDy) * BigInt(newDy);
    const origSq = BigInt(origDx) * BigInt(origDx) + BigInt(origDy) * BigInt(origDy);
    return newSq < origSq;
  }
  return Math.hypot(newDx, newDy) < Math.hypot(origDx, origDy);
}

function withinReach(newDx: number, newDy: number, maxReachNm: number): boolean {
  if (Math.abs(newDx) > maxReachNm || Math.abs(newDy) > maxReachNm) return false;
  if (
    Number.isSafeInteger(newDx) &&
    Number.isSafeInteger(newDy) &&
    Number.isSafeInteger(maxReachNm)
  ) {
    const newSq = BigInt(newDx) * BigInt(newDx) + BigInt(newDy) * BigInt(newDy);
    const maxSq = BigInt(maxReachNm) * BigInt(maxReachNm);
    return newSq <= maxSq;
  }
  return Math.hypot(newDx, newDy) <= maxReachNm;
}

function compareExactDist(dx1: number, dy1: number, dx2: number, dy2: number): number {
  if (
    Number.isSafeInteger(dx1) &&
    Number.isSafeInteger(dy1) &&
    Number.isSafeInteger(dx2) &&
    Number.isSafeInteger(dy2)
  ) {
    const sq1 = BigInt(dx1) * BigInt(dx1) + BigInt(dy1) * BigInt(dy1);
    const sq2 = BigInt(dx2) * BigInt(dx2) + BigInt(dy2) * BigInt(dy2);
    return sq1 < sq2 ? -1 : sq1 > sq2 ? 1 : 0;
  }
  const d1 = Math.hypot(dx1, dy1);
  const d2 = Math.hypot(dx2, dy2);
  return d1 < d2 ? -1 : d1 > d2 ? 1 : 0;
}

function boxMinN(b: BoundsNm, spec: AxisSpec): number {
  return spec.horizontalNormal ? b.minXNm : b.minYNm;
}

function boxMaxN(b: BoundsNm, spec: AxisSpec): number {
  return spec.horizontalNormal ? b.maxXNm : b.maxYNm;
}

function boxMinT(b: BoundsNm, spec: AxisSpec): number {
  return spec.horizontalNormal ? b.minYNm : b.minXNm;
}

function boxMaxT(b: BoundsNm, spec: AxisSpec): number {
  return spec.horizontalNormal ? b.maxYNm : b.maxXNm;
}

function ptN(p: PointNm, spec: AxisSpec): number {
  return spec.horizontalNormal ? p.xNm : p.yNm;
}

function ptT(p: PointNm, spec: AxisSpec): number {
  return spec.horizontalNormal ? p.yNm : p.xNm;
}

function partSpanN(part: PartInfo, spec: AxisSpec): number {
  return spec.horizontalNormal ? part.width : part.height;
}

function partSpanT(part: PartInfo, spec: AxisSpec): number {
  return spec.horizontalNormal ? part.height : part.width;
}

function facingEdge(b: BoundsNm, spec: AxisSpec): number {
  return spec.normalDir === 1 ? boxMinN(b, spec) : boxMaxN(b, spec);
}

function outerEdge(b: BoundsNm, spec: AxisSpec): number {
  return spec.normalDir === 1 ? boxMaxN(b, spec) : boxMinN(b, spec);
}

function anchorTier0Edge(anchor: BoundsNm, gapNm: number, spec: AxisSpec): number {
  return spec.normalDir === 1
    ? boxMaxN(anchor, spec) + gapNm
    : boxMinN(anchor, spec) - gapNm;
}

function kNFromFacingEdge(part: PartInfo, edgeNm: number, gridNm: number, spec: AxisSpec): number {
  if (spec.normalDir === 1) {
    return ceilGridSteps(edgeNm - boxMinN(part.bounds, spec), gridNm);
  }
  return floorGridSteps(edgeNm - boxMaxN(part.bounds, spec), gridNm);
}

function kNFromOuterEdge(part: PartInfo, edgeNm: number, gridNm: number, spec: AxisSpec): number {
  if (spec.normalDir === 1) {
    return floorGridSteps(edgeNm - boxMaxN(part.bounds, spec), gridNm);
  }
  return ceilGridSteps(edgeNm - boxMinN(part.bounds, spec), gridNm);
}

function feasibleNRange(part: PartInfo, spec: AxisSpec): Interval {
  return spec.horizontalNormal
    ? { min: part.feasibleMinKx, max: part.feasibleMaxKx }
    : { min: part.feasibleMinKy, max: part.feasibleMaxKy };
}

function feasibleTRange(part: PartInfo, spec: AxisSpec): Interval {
  return spec.horizontalNormal
    ? { min: part.feasibleMinKy, max: part.feasibleMaxKy }
    : { min: part.feasibleMinKx, max: part.feasibleMaxKx };
}

function sideValidNRange(
  part: PartInfo,
  anchor: BoundsNm,
  gapNm: number,
  gridNm: number,
  spec: AxisSpec,
): Interval | null {
  const f = feasibleNRange(part, spec);
  const t0 = anchorTier0Edge(anchor, gapNm, spec);
  const k0 = kNFromFacingEdge(part, t0, gridNm, spec);
  const min = spec.normalDir === 1 ? Math.max(f.min, k0) : f.min;
  const max = spec.normalDir === 1 ? f.max : Math.min(f.max, k0);
  return min <= max ? { min, max } : null;
}

function exactValidTangentRange(
  part: PartInfo,
  kN: number,
  gridNm: number,
  maxReachNm: number,
  spec: AxisSpec,
): Interval | null {
  const newDn = ptN(part.pin, spec) + kN * gridNm - ptN(part.target, spec);
  const absDn = Math.abs(newDn);
  if (absDn > maxReachNm) return null;

  const origDn = spec.horizontalNormal ? part.origDx : part.origDy;
  const origDt = spec.horizontalNormal ? part.origDy : part.origDx;
  const checkReach = (dt: number) =>
    spec.horizontalNormal
      ? withinReach(newDn, dt, maxReachNm)
      : withinReach(dt, newDn, maxReachNm);
  const checkShort = (dt: number) =>
    spec.horizontalNormal
      ? isShorter(newDn, dt, origDn, origDt)
      : isShorter(dt, newDn, origDt, origDn);

  const fT = feasibleTRange(part, spec);
  const deltaToTarget = ptT(part.target, spec) - ptT(part.pin, spec);

  // Reach chord on tangent axis
  const reachSpan = Math.sqrt(Math.max(0, (maxReachNm - absDn) * (maxReachNm + absDn)));
  let rMin = ceilGridSteps(deltaToTarget - reachSpan, gridNm);
  let rMax = floorGridSteps(deltaToTarget + reachSpan, gridNm);
  while (checkReach((rMin - 1) * gridNm - deltaToTarget)) rMin -= 1;
  while (rMin <= rMax && !checkReach(rMin * gridNm - deltaToTarget)) rMin += 1;
  while (checkReach((rMax + 1) * gridNm - deltaToTarget)) rMax += 1;
  while (rMin <= rMax && !checkReach(rMax * gridNm - deltaToTarget)) rMax -= 1;
  if (rMin > rMax) return null;

  // Strict shortening chord on tangent axis
  if (absDn >= part.origDist && !checkShort(0)) return null;
  const shortSpan = Math.sqrt(
    Math.max(0, (part.origDist - absDn) * (part.origDist + absDn)),
  );
  let sMin = ceilGridSteps(deltaToTarget - shortSpan, gridNm);
  let sMax = floorGridSteps(deltaToTarget + shortSpan, gridNm);
  while (checkShort((sMin - 1) * gridNm - deltaToTarget)) sMin -= 1;
  while (sMin <= sMax && !checkShort(sMin * gridNm - deltaToTarget)) sMin += 1;
  while (checkShort((sMax + 1) * gridNm - deltaToTarget)) sMax += 1;
  while (sMin <= sMax && !checkShort(sMax * gridNm - deltaToTarget)) sMax -= 1;
  if (sMin > sMax) return null;

  const min = Math.max(fT.min, rMin, sMin);
  const max = Math.min(fT.max, rMax, sMax);
  return min <= max ? { min, max } : null;
}

function computeFreeIntervals(minK: number, maxK: number, forbidden: Interval[]): Interval[] {
  if (minK > maxK) return [];
  if (forbidden.length === 0) return [{ min: minK, max: maxK }];

  forbidden.sort((a, b) => (a.min !== b.min ? a.min - b.min : a.max - b.max));

  const free: Interval[] = [];
  let cursor = minK;
  for (const f of forbidden) {
    if (f.max < cursor) continue;
    if (f.min > maxK) break;
    if (f.min > cursor) {
      free.push({ min: cursor, max: f.min - 1 });
    }
    if (f.max + 1 > cursor) {
      cursor = f.max + 1;
      if (cursor > maxK) break;
    }
  }
  if (cursor <= maxK) {
    free.push({ min: cursor, max: maxK });
  }
  return free;
}

function solvePav1D(
  targets: number[],
  minSeps: number[],
  rawLows: number[],
  rawHighs: number[],
): number[] | null {
  const m = targets.length;
  if (m === 0) return [];

  const prefix = new Array<number>(m);
  prefix[0] = 0;
  for (let i = 1; i < m; i++) {
    prefix[i] = prefix[i - 1] + minSeps[i - 1];
  }

  const zLo = new Array<number>(m);
  const zHi = new Array<number>(m);
  for (let i = 0; i < m; i++) {
    zLo[i] = rawLows[i] - prefix[i];
    zHi[i] = rawHighs[i] - prefix[i];
  }
  for (let i = 1; i < m; i++) {
    if (zLo[i] < zLo[i - 1]) zLo[i] = zLo[i - 1];
  }
  for (let i = m - 2; i >= 0; i--) {
    if (zHi[i] > zHi[i + 1]) zHi[i] = zHi[i + 1];
  }
  for (let i = 0; i < m; i++) {
    if (zLo[i] > zHi[i]) return null;
  }

  // Unconstrained Pool Adjacent Violators
  const blocks: { start: number; end: number; sum: number; count: number }[] = [];
  for (let i = 0; i < m; i++) {
    blocks.push({ start: i, end: i, sum: targets[i] - prefix[i], count: 1 });
    while (blocks.length >= 2) {
      const top = blocks[blocks.length - 1];
      const prev = blocks[blocks.length - 2];
      if (prev.sum * top.count > top.sum * prev.count) {
        prev.end = top.end;
        prev.sum += top.sum;
        prev.count += top.count;
        blocks.pop();
      } else {
        break;
      }
    }
  }

  const result = new Array<number>(m);
  for (const b of blocks) {
    const avg = b.sum / b.count;
    for (let i = b.start; i <= b.end; i++) {
      result[i] = clamp(avg, zLo[i], zHi[i]) + prefix[i];
    }
  }
  return result;
}

function validateAndPrepare(problem: PlacementProblem): {
  usable: BoundsNm;
  anchor: BoundsNm;
  obstacles: BoundsNm[];
  parts: PartInfo[];
  gapNm: number;
  gridNm: number;
  maxReachNm: number;
} {
  if (!problem || typeof problem !== 'object' || Array.isArray(problem)) {
    fail('problem must be an object');
  }
  const usable = assertBounds(problem.usable, 'usable');
  const anchor = assertBounds(problem.anchor, 'anchor');
  if (!Array.isArray(problem.obstacles)) fail('obstacles must be an array');
  if (!Array.isArray(problem.parts)) fail('parts must be an array');
  if (!isFiniteCoord(problem.gapNm) || problem.gapNm < 0) fail('invalid gapNm');
  if (!isFiniteCoord(problem.gridNm) || problem.gridNm <= 0) fail('invalid gridNm');
  if (!isFiniteCoord(problem.maxReachNm) || problem.maxReachNm <= 0) fail('invalid maxReachNm');

  const gapNm = normalizeZero(problem.gapNm);
  const gridNm = normalizeZero(problem.gridNm);
  const maxReachNm = normalizeZero(problem.maxReachNm);

  let maxCoordAbs = Math.max(
    Math.abs(usable.minXNm),
    Math.abs(usable.maxXNm),
    Math.abs(usable.minYNm),
    Math.abs(usable.maxYNm),
    Math.abs(anchor.minXNm),
    Math.abs(anchor.maxXNm),
    Math.abs(anchor.minYNm),
    Math.abs(anchor.maxYNm),
    gapNm,
    maxReachNm,
  );
  const rawObstacles = problem.obstacles.map((obs, idx) => {
    const b = assertBounds(obs, `obstacles[${idx}]`);
    maxCoordAbs = Math.max(
      maxCoordAbs,
      Math.abs(b.minXNm),
      Math.abs(b.maxXNm),
      Math.abs(b.minYNm),
      Math.abs(b.maxYNm),
    );
    return b;
  });
  const seenIds = new Set<string>();
  const validatedParts: {
    id: string;
    bounds: BoundsNm;
    pin: PointNm;
    target: PointNm;
  }[] = [];
  for (let i = 0; i < problem.parts.length; i++) {
    const raw = problem.parts[i] as Peripheral;
    if (!raw || typeof raw !== 'object') fail(`invalid parts[${i}]`);
    if (typeof raw.id !== 'string' || raw.id.length === 0) fail(`invalid part id at index ${i}`);
    if (seenIds.has(raw.id)) fail(`duplicate part id: ${raw.id}`);
    seenIds.add(raw.id);

    const bounds = assertBounds(raw.bounds, `parts[${raw.id}].bounds`);
    const pin = assertPoint(raw.pin, `parts[${raw.id}].pin`);
    const target = assertPoint(raw.target, `parts[${raw.id}].target`);
    maxCoordAbs = Math.max(
      maxCoordAbs,
      Math.abs(bounds.minXNm),
      Math.abs(bounds.maxXNm),
      Math.abs(bounds.minYNm),
      Math.abs(bounds.maxYNm),
      Math.abs(pin.xNm),
      Math.abs(pin.yNm),
      Math.abs(target.xNm),
      Math.abs(target.yNm),
    );
    validatedParts.push({ id: raw.id, bounds, pin, target });
  }
  const maxStepMagnitude = (maxCoordAbs * 2 + gapNm + maxReachNm) / gridNm;
  if (!Number.isFinite(maxStepMagnitude) || maxStepMagnitude > MAX_GRID_STEPS) {
    fail('gridNm too small for coordinate range');
  }
  // Canonicalize obstacles so obstacle order never affects results, and filter out
  // obstacles too far from usable to ever interact with any valid placement.
  const activeObstacles = rawObstacles
    .filter((o) => !boxesClear(o, usable, gapNm))
    .sort(
      (a, b) =>
        a.minXNm - b.minXNm ||
        a.minYNm - b.minYNm ||
        a.maxXNm - b.maxXNm ||
        a.maxYNm - b.maxYNm,
    );
  const obstacles: BoundsNm[] = [];
  for (const o of activeObstacles) {
    const prev = obstacles[obstacles.length - 1];
    if (
      !prev ||
      prev.minXNm !== o.minXNm ||
      prev.minYNm !== o.minYNm ||
      prev.maxXNm !== o.maxXNm ||
      prev.maxYNm !== o.maxYNm
    ) {
      obstacles.push(o);
    }
  }

  const parts: PartInfo[] = [];
  for (const { id, bounds, pin, target } of validatedParts) {

    const width = bounds.maxXNm - bounds.minXNm;
    const height = bounds.maxYNm - bounds.minYNm;
    const refSpan = Math.max(width, height, gridNm);
    const origDx = pin.xNm - target.xNm;
    const origDy = pin.yNm - target.yNm;
    const origDist = Math.hypot(origDx, origDy);

    const usableMinKx = ceilGridSteps(usable.minXNm - bounds.minXNm, gridNm);
    const usableMaxKx = floorGridSteps(usable.maxXNm - bounds.maxXNm, gridNm);
    const usableMinKy = ceilGridSteps(usable.minYNm - bounds.minYNm, gridNm);
    const usableMaxKy = floorGridSteps(usable.maxYNm - bounds.maxYNm, gridNm);

    const reachMinKx = ceilGridSteps(-maxReachNm - origDx, gridNm);
    const reachMaxKx = floorGridSteps(maxReachNm - origDx, gridNm);
    const reachMinKy = ceilGridSteps(-maxReachNm - origDy, gridNm);
    const reachMaxKy = floorGridSteps(maxReachNm - origDy, gridNm);

    const feasibleMinKx = Math.max(usableMinKx, reachMinKx);
    const feasibleMaxKx = Math.min(usableMaxKx, reachMaxKx);
    const feasibleMinKy = Math.max(usableMinKy, reachMinKy);
    const feasibleMaxKy = Math.min(usableMaxKy, reachMaxKy);

    const canPossiblyPlace =
      origDist > 0 && feasibleMinKx <= feasibleMaxKx && feasibleMinKy <= feasibleMaxKy;

    const sideInward: Record<Side, number> = {
      left: target.xNm - anchor.minXNm,
      right: anchor.maxXNm - target.xNm,
      bottom: target.yNm - anchor.minYNm,
      top: anchor.maxYNm - target.yNm,
    };
    // Compare both pad offsets at a flush first row, not just the nearest
    // anchor edge. The common gap cancels out. Feasibility, exact grid and
    // obstacles are checked when generating the concrete candidates below.
    const span = (side: Side) => {
      const spec = SPEC_BY_SIDE[side];
      return sideInward[side] + spec.normalDir * (ptN(pin, spec) - facingEdge(bounds, spec));
    };
    const rankedSides = AXIS_SPECS.map((s) => s.side).sort(
      (a, b) => span(a) - span(b) || sideInward[a] - sideInward[b] || SPEC_BY_SIDE[a].index - SPEC_BY_SIDE[b].index,
    );

    const feasibleEnvelope: BoundsNm | null = canPossiblyPlace
      ? {
          minXNm: bounds.minXNm + feasibleMinKx * gridNm,
          minYNm: bounds.minYNm + feasibleMinKy * gridNm,
          maxXNm: bounds.maxXNm + feasibleMaxKx * gridNm,
          maxYNm: bounds.maxYNm + feasibleMaxKy * gridNm,
        }
      : null;

    const relevantObstacles = feasibleEnvelope
      ? obstacles.filter((o) => !boxesClear(o, feasibleEnvelope, gapNm))
      : [];

    parts.push({
      id,
      bounds,
      pin,
      target,
      width,
      height,
      refSpan,
      origDx,
      origDy,
      origDist,
      usableMinKx,
      usableMaxKx,
      usableMinKy,
      usableMaxKy,
      feasibleMinKx,
      feasibleMaxKx,
      feasibleMinKy,
      feasibleMaxKy,
      sideInward,
      rankedSides,
      primarySide: rankedSides[0],
      relevantObstacles,
      canPossiblyPlace,
    });
  }

  parts.sort((a, b) => compareId(a.id, b.id));
  return { usable, anchor, obstacles, parts, gapNm, gridNm, maxReachNm };
}

function compareCandidates(a: PlacedPart, b: PlacedPart): number {
  const scoreDiff = a.score - b.score;
  if (Math.abs(scoreDiff) > 1e-6) return scoreDiff < 0 ? -1 : 1;

  const distCmp = compareExactDist(
    a.pinX - a.part.target.xNm,
    a.pinY - a.part.target.yNm,
    b.pinX - b.part.target.xNm,
    b.pinY - b.part.target.yNm,
  );
  if (distCmp !== 0) return distCmp;

  if (a.tierOffset !== b.tierOffset) return a.tierOffset - b.tierOffset;

  const specA = SPEC_BY_SIDE[a.side];
  const specB = SPEC_BY_SIDE[b.side];
  const aTanErr = Math.abs(
    (specA.horizontalNormal ? a.pinY : a.pinX) - ptT(a.part.target, specA),
  );
  const bTanErr = Math.abs(
    (specB.horizontalNormal ? b.pinY : b.pinX) - ptT(b.part.target, specB),
  );
  if (aTanErr !== bTanErr) return aTanErr - bTanErr;

  if (specA.index !== specB.index) return specA.index - specB.index;
  if (a.bounds.minXNm !== b.bounds.minXNm) return a.bounds.minXNm - b.bounds.minXNm;
  if (a.bounds.minYNm !== b.bounds.minYNm) return a.bounds.minYNm - b.bounds.minYNm;
  if (a.kx !== b.kx) return a.kx - b.kx;
  return a.ky - b.ky;
}

function findBestOnSide(
  part: PartInfo,
  side: Side,
  usable: BoundsNm,
  anchor: BoundsNm,
  placed: PlacedPart[],
  sidePlaced: PlacedPart[],
  gapNm: number,
  gridNm: number,
  maxReachNm: number,
  budget: Budget,
  options: {
    preferredTangent?: number;
    preferredNormalEdge?: number;
    sideRankPenalty: number;
    stopOnFirst?: boolean;
  },
): PlacedPart | null {
  if (!part.canPossiblyPlace || budget.remaining <= 0) return null;

  const spec = SPEC_BY_SIDE[side];
  const nRange = sideValidNRange(part, anchor, gapNm, gridNm, spec);
  if (!nRange) return null;

  const tier0Edge = anchorTier0Edge(anchor, gapNm, spec);
  const tier0K = kNFromFacingEdge(part, tier0Edge, gridNm, spec);
  const partN = partSpanN(part, spec);
  const tierPitchSteps = Math.max(1, ceilGridSteps(partN + gapNm, gridNm));

  const validTBounds = feasibleTRange(part, spec);
  const feasibleMinT = boxMinT(part.bounds, spec) + validTBounds.min * gridNm;
  const feasibleMaxT = boxMaxT(part.bounds, spec) + validTBounds.max * gridNm;

  // Collect aligned tier facing edges already established on this side
  const alignedTierEdges: number[] = [tier0Edge];
  if (options.preferredNormalEdge !== undefined) {
    alignedTierEdges.push(options.preferredNormalEdge);
  }
  for (const p of sidePlaced) {
    alignedTierEdges.push(facingEdge(p.bounds, spec));
    alignedTierEdges.push(outerEdge(p.bounds, spec) + spec.normalDir * gapNm);
  }

  // Collect candidate critical normal coordinates (kN)
  const kNSet = new Set<number>();
  const addKN = (k: number) => {
    if (k >= nRange.min && k <= nRange.max) kNSet.add(k);
  };

  addKN(tier0K);
  if (options.preferredNormalEdge !== undefined) {
    addKN(kNFromFacingEdge(part, options.preferredNormalEdge, gridNm, spec));
  }
  for (let step = 1; step <= MAX_TIER_STEPS; step++) {
    addKN(tier0K + spec.normalDir * step * tierPitchSteps);
  }
  for (const p of sidePlaced) {
    addKN(kNFromFacingEdge(part, facingEdge(p.bounds, spec), gridNm, spec));
    addKN(kNFromFacingEdge(part, outerEdge(p.bounds, spec) + spec.normalDir * gapNm, gridNm, spec));
  }

  const targetNDelta = ptN(part.target, spec) - ptN(part.pin, spec);
  addKN(floorGridSteps(targetNDelta, gridNm));
  addKN(ceilGridSteps(targetNDelta, gridNm));
  addKN(nRange.min);
  addKN(nRange.max);

  // Critical lines from all placed parts and relevant obstacles overlapping feasible tangent span
  const addBlockerNormalLines = (b: BoundsNm) => {
    if (boxMaxT(b, spec) + gapNm <= feasibleMinT || boxMinT(b, spec) - gapNm >= feasibleMaxT) {
      return;
    }
    addKN(kNFromFacingEdge(part, outerEdge(b, spec) + spec.normalDir * gapNm, gridNm, spec));
    addKN(kNFromOuterEdge(part, facingEdge(b, spec) - spec.normalDir * gapNm, gridNm, spec));
  };
  for (const p of placed) addBlockerNormalLines(p.bounds);
  for (const o of part.relevantObstacles) addBlockerNormalLines(o);

  const normalLines = [...kNSet].sort((a, b) => {
    const da = (a - tier0K) * spec.normalDir;
    const db = (b - tier0K) * spec.normalDir;
    return da !== db ? da - db : a - b;
  });
  if (normalLines.length > MAX_NORMAL_LINES) {
    normalLines.length = MAX_NORMAL_LINES;
  }

  // Tangent alignment cues (lanes established by earlier parts on this side + anchor edges)
  const targetT = ptT(part.target, spec);
  const origPinT = ptT(part.pin, spec);
  const origMinT = boxMinT(part.bounds, spec);
  const origMaxT = boxMaxT(part.bounds, spec);
  const origCenterT = (origMinT + origMaxT) / 2;
  const anchorMinT = boxMinT(anchor, spec);
  const anchorMaxT = boxMaxT(anchor, spec);

  const idealKTFloor = floorGridSteps(targetT - origPinT, gridNm);
  const idealKTCeil = ceilGridSteps(targetT - origPinT, gridNm);

  const prefKTFloor =
    options.preferredTangent !== undefined
      ? floorGridSteps(options.preferredTangent - origPinT, gridNm)
      : null;
  const prefKTCeil =
    options.preferredTangent !== undefined
      ? ceilGridSteps(options.preferredTangent - origPinT, gridNm)
      : null;

  const laneCues = new Set<number>();
  const addLaneCue = (k: number) => {
    if (k >= validTBounds.min && k <= validTBounds.max) laneCues.add(k);
  };
  addLaneCue(ceilGridSteps(anchorMinT - origMinT, gridNm));
  addLaneCue(floorGridSteps(anchorMaxT - origMaxT, gridNm));

  const placedLaneMinT: number[] = [];
  const placedLaneMaxT: number[] = [];
  const placedLaneCenterT: number[] = [];
  for (const p of sidePlaced) {
    const pMinT = boxMinT(p.bounds, spec);
    const pMaxT = boxMaxT(p.bounds, spec);
    const pCenterT = (pMinT + pMaxT) / 2;
    placedLaneMinT.push(pMinT);
    placedLaneMaxT.push(pMaxT);
    placedLaneCenterT.push(pCenterT);
    addLaneCue(roundGridSteps(pMinT - origMinT, gridNm));
    addLaneCue(roundGridSteps(pMaxT - origMaxT, gridNm));
    addLaneCue(roundGridSteps(pCenterT - origCenterT, gridNm));
  }
  const laneCueList = [...laneCues].sort((a, b) => a - b);

  // Active blockers for collision projection
  const blockers: BoundsNm[] = [anchor];
  for (const o of part.relevantObstacles) blockers.push(o);
  for (const p of placed) blockers.push(p.bounds);

  const origMinN = boxMinN(part.bounds, spec);
  const origMaxN = boxMaxN(part.bounds, spec);

  let best: PlacedPart | null = null;

  for (const kN of normalLines) {
    if (budget.remaining <= 0) break;

    const validT = exactValidTangentRange(part, kN, gridNm, maxReachNm, spec);
    if (!validT) continue;

    const dN = normalizeZero(kN * gridNm);
    const pMinN = origMinN + dN;
    const pMaxN = origMaxN + dN;
    const facingN = spec.normalDir === 1 ? pMinN : pMaxN;
    const tierOffset = Math.max(0, (facingN - tier0Edge) * spec.normalDir);

    // Project blockers that overlap [pMinN - gapNm, pMaxN + gapNm] strictly
    const forbidden: Interval[] = [];
    for (const b of blockers) {
      if (pMinN < boxMaxN(b, spec) + gapNm && pMaxN > boxMinN(b, spec) - gapNm) {
        const fMin = strictCeilGridSteps(boxMinT(b, spec) - gapNm - origMaxT, gridNm);
        const fMax = strictFloorGridSteps(boxMaxT(b, spec) + gapNm - origMinT, gridNm);
        if (fMin <= fMax) {
          forbidden.push({ min: fMin, max: fMax });
        }
      }
    }

    const freeIntervals = computeFreeIntervals(validT.min, validT.max, forbidden);
    if (freeIntervals.length === 0) continue;

    let tierAligned = false;
    for (const edge of alignedTierEdges) {
      if (Math.abs(facingN - edge) < gridNm) {
        tierAligned = true;
        break;
      }
    }
    const tierAlignPenalty = tierAligned ? 0 : 0.15 * part.refSpan;
    const preferredNormalPenalty =
      options.preferredNormalEdge !== undefined &&
      Math.abs(facingN - options.preferredNormalEdge) >= gridNm
        ? 0.04 * part.refSpan
        : 0;

    for (const interval of freeIntervals) {
      if (budget.remaining <= 0) break;

      const candKTs = new Set<number>();
      candKTs.add(clamp(idealKTFloor, interval.min, interval.max));
      candKTs.add(clamp(idealKTCeil, interval.min, interval.max));
      if (prefKTFloor !== null && prefKTCeil !== null) {
        candKTs.add(clamp(prefKTFloor, interval.min, interval.max));
        candKTs.add(clamp(prefKTCeil, interval.min, interval.max));
      }
      for (const cue of laneCueList) {
        if (cue >= interval.min && cue <= interval.max) {
          candKTs.add(cue);
        }
      }

      for (const kT of candKTs) {
        if (budget.remaining <= 0) break;
        budget.remaining -= 1;

        const kx = spec.horizontalNormal ? kN : kT;
        const ky = spec.horizontalNormal ? kT : kN;
        const dxNm = normalizeZero(kx * gridNm);
        const dyNm = normalizeZero(ky * gridNm);
        const candBounds = translateBounds(part.bounds, dxNm, dyNm);

        // Final exact belt-and-suspenders verification of all hard constraints
        if (!boxWithinUsable(candBounds, usable)) continue;
        const newPinX = normalizeZero(part.pin.xNm + dxNm);
        const newPinY = normalizeZero(part.pin.yNm + dyNm);
        const newDx = newPinX - part.target.xNm;
        const newDy = newPinY - part.target.yNm;
        if (!withinReach(newDx, newDy, maxReachNm)) continue;
        if (!isShorter(newDx, newDy, part.origDx, part.origDy)) continue;

        let clear = true;
        for (const b of blockers) {
          if (!boxesClear(candBounds, b, gapNm)) {
            clear = false;
            break;
          }
        }
        if (!clear) continue;

        const dist = Math.hypot(newDx, newDy);
        const candMinT = boxMinT(candBounds, spec);
        const candMaxT = boxMaxT(candBounds, spec);
        const candCenterT = (candMinT + candMaxT) / 2;
        const candPinT = spec.horizontalNormal ? newPinY : newPinX;

        // Lane alignment reward for outer tiers (tierOffset >= gridNm)
        let laneAlignPenalty = 0;
        if (tierOffset >= gridNm && placedLaneCenterT.length > 0) {
          let laneAligned = false;
          for (let j = 0; j < placedLaneCenterT.length; j++) {
            if (
              Math.abs(candMinT - placedLaneMinT[j]) <= gridNm ||
              Math.abs(candMaxT - placedLaneMaxT[j]) <= gridNm ||
              Math.abs(candCenterT - placedLaneCenterT[j]) <= gridNm
            ) {
              laneAligned = true;
              break;
            }
          }
          if (!laneAligned) laneAlignPenalty = 0.10 * part.refSpan;
        }

        const prefTanPenalty =
          options.preferredTangent !== undefined
            ? 0.05 * Math.abs(candPinT - options.preferredTangent)
            : 0;

        const overhang =
          Math.max(0, anchorMinT - candMinT) + Math.max(0, candMaxT - anchorMaxT);
        const overhangPenalty = 0.03 * overhang;

        const score =
          dist +
          tierAlignPenalty +
          preferredNormalPenalty +
          laneAlignPenalty +
          prefTanPenalty +
          overhangPenalty +
          options.sideRankPenalty;

        const candidate: PlacedPart = {
          part,
          side,
          kx,
          ky,
          dxNm,
          dyNm,
          bounds: candBounds,
          pinX: newPinX,
          pinY: newPinY,
          dist,
          tierOffset,
          score,
        };

        if (options.stopOnFirst) return candidate;
        if (!best || compareCandidates(candidate, best) < 0) {
          best = candidate;
        }
      }
    }
  }

  return best;
}

function makePlacedCandidate(
  part: PartInfo,
  side: Side,
  kx: number,
  ky: number,
  usable: BoundsNm,
  anchor: BoundsNm,
  blockers: BoundsNm[],
  gapNm: number,
  gridNm: number,
  maxReachNm: number,
  score: number,
): PlacedPart | null {
  const spec = SPEC_BY_SIDE[side];
  const dxNm = normalizeZero(kx * gridNm);
  const dyNm = normalizeZero(ky * gridNm);
  const candBounds = translateBounds(part.bounds, dxNm, dyNm);

  if (!boxWithinUsable(candBounds, usable)) return null;
  const newPinX = normalizeZero(part.pin.xNm + dxNm);
  const newPinY = normalizeZero(part.pin.yNm + dyNm);
  const newDx = newPinX - part.target.xNm;
  const newDy = newPinY - part.target.yNm;
  if (!withinReach(newDx, newDy, maxReachNm)) return null;
  if (!isShorter(newDx, newDy, part.origDx, part.origDy)) return null;

  for (const b of blockers) {
    if (!boxesClear(candBounds, b, gapNm)) return null;
  }

  const tier0Edge = anchorTier0Edge(anchor, gapNm, spec);
  const facingN = facingEdge(candBounds, spec);
  const tierOffset = Math.max(0, (facingN - tier0Edge) * spec.normalDir);

  return {
    part,
    side,
    kx,
    ky,
    dxNm,
    dyNm,
    bounds: candBounds,
    pinX: newPinX,
    pinY: newPinY,
    dist: Math.hypot(newDx, newDy),
    tierOffset,
    score,
  };
}

function tryDirectSlot(
  part: PartInfo,
  side: Side,
  preferredNormalEdge: number,
  candidateKTs: number[],
  usable: BoundsNm,
  anchor: BoundsNm,
  placed: PlacedPart[],
  gapNm: number,
  gridNm: number,
  maxReachNm: number,
  budget: Budget,
): PlacedPart | null {
  if (!part.canPossiblyPlace || budget.remaining <= 0) return null;
  const spec = SPEC_BY_SIDE[side];
  const nRange = sideValidNRange(part, anchor, gapNm, gridNm, spec);
  if (!nRange) return null;

  const kN = kNFromFacingEdge(part, preferredNormalEdge, gridNm, spec);
  if (kN < nRange.min || kN > nRange.max) return null;

  const blockers: BoundsNm[] = [anchor];
  for (const o of part.relevantObstacles) blockers.push(o);
  for (const p of placed) blockers.push(p.bounds);

  const tried = new Set<number>();
  for (const kT of candidateKTs) {
    if (tried.has(kT) || budget.remaining <= 0) continue;
    tried.add(kT);
    budget.remaining -= 1;

    const kx = spec.horizontalNormal ? kN : kT;
    const ky = spec.horizontalNormal ? kT : kN;
    const hit = makePlacedCandidate(
      part,
      side,
      kx,
      ky,
      usable,
      anchor,
      blockers,
      gapNm,
      gridNm,
      maxReachNm,
      0,
    );
    if (hit) {
      hit.score = hit.dist;
      return hit;
    }
  }
  return null;
}

function scoreSidePlan(
  placed: PlacedPart[],
  anchor: BoundsNm,
  gapNm: number,
  gridNm: number,
  spec: AxisSpec,
): SidePlanResult {
  const tier0Edge = anchorTier0Edge(anchor, gapNm, spec);
  const anchorMinT = boxMinT(anchor, spec);
  const anchorMaxT = boxMaxT(anchor, spec);

  // Plan-independent geometric quality score: sum of pin-to-target distances,
  // row/column alignment, compact tier count, overhang, and pin-order preservation.
  let sumDist = 0;
  let sumOverhang = 0;
  let sumLanePenalty = 0;
  let sumTanSpan = 0;
  const distinctTiers: number[] = [];

  for (const p of placed) {
    sumDist += p.dist;
    sumTanSpan += partSpanT(p.part, spec);
    const fEdge = facingEdge(p.bounds, spec);
    if (!distinctTiers.some((e) => Math.abs(e - fEdge) < gridNm)) {
      distinctTiers.push(fEdge);
    }
    const minT = boxMinT(p.bounds, spec);
    const maxT = boxMaxT(p.bounds, spec);
    sumOverhang += Math.max(0, anchorMinT - minT) + Math.max(0, maxT - anchorMaxT);

    // Outer-tier parts align cleanly with inner-tier lanes (same minT, maxT, or centerT)
    if (Math.abs(fEdge - tier0Edge) >= gridNm) {
      const centerT = (minT + maxT) / 2;
      let aligned = false;
      for (const other of placed) {
        if (other === p) continue;
        if (Math.abs(facingEdge(other.bounds, spec) - fEdge) < gridNm) continue;
        const oMinT = boxMinT(other.bounds, spec);
        const oMaxT = boxMaxT(other.bounds, spec);
        const oCenterT = (oMinT + oMaxT) / 2;
        if (
          Math.abs(minT - oMinT) <= gridNm ||
          Math.abs(maxT - oMaxT) <= gridNm ||
          Math.abs(centerT - oCenterT) <= gridNm
        ) {
          aligned = true;
          break;
        }
      }
      if (!aligned) sumLanePenalty += 0.12 * p.part.refSpan;
    }
  }

  // Count pin-order inversions along the side's tangent axis
  let inversions = 0;
  for (let i = 0; i < placed.length; i++) {
    const a = placed[i];
    const aTargetT = ptT(a.part.target, spec);
    const aPinT = spec.horizontalNormal ? a.pinY : a.pinX;
    for (let j = i + 1; j < placed.length; j++) {
      const b = placed[j];
      const bTargetT = ptT(b.part.target, spec);
      const bPinT = spec.horizontalNormal ? b.pinY : b.pinX;
      if (aTargetT < bTargetT && aPinT > bPinT + gridNm) {
        inversions += 1;
      } else if (bTargetT < aTargetT && bPinT > aPinT + gridNm) {
        inversions += 1;
      }
    }
  }

  const avgTanSpan = placed.length > 0 ? sumTanSpan / placed.length : gridNm;
  const inversionPenalty = inversions * 0.4 * avgTanSpan;
  const tierScatterPenalty = Math.max(0, distinctTiers.length - 1) * 0.15 * avgTanSpan;

  return {
    placed,
    totalScore:
      sumDist +
      0.03 * sumOverhang +
      sumLanePenalty +
      inversionPenalty +
      tierScatterPenalty,
  };
}

function compareSidePlans(a: SidePlanResult, b: SidePlanResult): number {
  if (a.placed.length !== b.placed.length) {
    return b.placed.length - a.placed.length;
  }
  if (Math.abs(a.totalScore - b.totalScore) > 1e-6) {
    return a.totalScore < b.totalScore ? -1 : 1;
  }
  const aSorted = [...a.placed].sort((x, y) => compareId(x.part.id, y.part.id));
  const bSorted = [...b.placed].sort((x, y) => compareId(x.part.id, y.part.id));
  for (let i = 0; i < aSorted.length; i++) {
    const idCmp = compareId(aSorted[i].part.id, bSorted[i].part.id);
    if (idCmp !== 0) return idCmp;
    if (aSorted[i].dxNm !== bSorted[i].dxNm) return aSorted[i].dxNm - bSorted[i].dxNm;
    if (aSorted[i].dyNm !== bSorted[i].dyNm) return aSorted[i].dyNm - bSorted[i].dyNm;
  }
  return 0;
}

function runSingleRowPavPlan(
  sideParts: PartInfo[],
  side: Side,
  usable: BoundsNm,
  anchor: BoundsNm,
  basePlaced: PlacedPart[],
  gapNm: number,
  gridNm: number,
  maxReachNm: number,
  budget: Budget,
): PlacedPart[] {
  const spec = SPEC_BY_SIDE[side];
  const m = sideParts.length;
  const targets: number[] = [];
  const lows: number[] = [];
  const highs: number[] = [];
  const minSeps: number[] = [];

  for (let i = 0; i < m; i++) {
    const p = sideParts[i];
    const origPinT = ptT(p.pin, spec);
    const origMinT = boxMinT(p.bounds, spec);
    const origMaxT = boxMaxT(p.bounds, spec);
    const pinOffMinT = origPinT - origMinT;
    const pinOffMaxT = origMaxT - origPinT;
    targets.push(ptT(p.target, spec));
    lows.push(boxMinT(usable, spec) + pinOffMinT);
    highs.push(boxMaxT(usable, spec) - pinOffMaxT);
    if (i > 0) {
      const prev = sideParts[i - 1];
      const prevPinOffMaxT = boxMaxT(prev.bounds, spec) - ptT(prev.pin, spec);
      minSeps.push(prevPinOffMaxT + gapNm + pinOffMinT);
    }
  }

  const pavTargets = solvePav1D(targets, minSeps, lows, highs);

  // Compute exact discrete grid bounds [lo[i], hi[i]] guaranteeing non-overlap and usable fit
  let discreteK: number[] | null = null;
  if (pavTargets) {
    const lo = new Array<number>(m);
    const hi = new Array<number>(m);
    for (let i = 0; i < m; i++) {
      const p = sideParts[i];
      const uMinK = spec.horizontalNormal ? p.usableMinKy : p.usableMinKx;
      const uMaxK = spec.horizontalNormal ? p.usableMaxKy : p.usableMaxKx;
      lo[i] = uMinK;
      hi[i] = uMaxK;
    }
    for (let i = 1; i < m; i++) {
      const prev = sideParts[i - 1];
      const cur = sideParts[i];
      const prevMax = boxMaxT(prev.bounds, spec) + lo[i - 1] * gridNm;
      const req = ceilGridSteps(prevMax + gapNm - boxMinT(cur.bounds, spec), gridNm);
      if (req > lo[i]) lo[i] = req;
    }
    for (let i = m - 2; i >= 0; i--) {
      const next = sideParts[i + 1];
      const cur = sideParts[i];
      const nextMin = boxMinT(next.bounds, spec) + hi[i + 1] * gridNm;
      const req = floorGridSteps(nextMin - gapNm - boxMaxT(cur.bounds, spec), gridNm);
      if (req < hi[i]) hi[i] = req;
    }
    if (lo.every((v, i) => v <= hi[i])) {
      discreteK = new Array<number>(m);
      for (let i = 0; i < m; i++) {
        const cur = sideParts[i];
        let minAllowed = lo[i];
        if (i > 0) {
          const prev = sideParts[i - 1];
          const prevMax = boxMaxT(prev.bounds, spec) + discreteK[i - 1] * gridNm;
          const req = ceilGridSteps(prevMax + gapNm - boxMinT(cur.bounds, spec), gridNm);
          if (req > minAllowed) minAllowed = req;
        }
        const desired = roundGridSteps(pavTargets[i] - ptT(cur.pin, spec), gridNm);
        discreteK[i] = clamp(desired, minAllowed, hi[i]);
      }
    }
  }

  const tier0Edge = anchorTier0Edge(anchor, gapNm, spec);
  const allPlaced = [...basePlaced];
  const sidePlaced: PlacedPart[] = [];

  for (let i = 0; i < m; i++) {
    const p = sideParts[i];
    let hit: PlacedPart | null = null;
    if (discreteK) {
      hit = tryDirectSlot(
        p,
        side,
        tier0Edge,
        [discreteK[i]],
        usable,
        anchor,
        allPlaced,
        gapNm,
        gridNm,
        maxReachNm,
        budget,
      );
    }
    if (!hit) {
      hit = findBestOnSide(
        p,
        side,
        usable,
        anchor,
        allPlaced,
        sidePlaced,
        gapNm,
        gridNm,
        maxReachNm,
        budget,
        {
          preferredTangent: pavTargets ? pavTargets[i] : ptT(p.target, spec),
          preferredNormalEdge: tier0Edge,
          sideRankPenalty: 0,
        },
      );
    }
    if (hit) {
      allPlaced.push(hit);
      sidePlaced.push(hit);
    }
  }
  return sidePlaced;
}

function runMultiRowPavPlan(
  sideParts: PartInfo[],
  rows: number,
  side: Side,
  usable: BoundsNm,
  anchor: BoundsNm,
  basePlaced: PlacedPart[],
  gapNm: number,
  gridNm: number,
  maxReachNm: number,
  budget: Budget,
): PlacedPart[] {
  const spec = SPEC_BY_SIDE[side];
  const m = sideParts.length;
  const cols = Math.ceil(m / rows);

  // Partition ordered parts into consecutive column groups
  const colGroups: PartInfo[][] = [];
  for (let c = 0; c < cols; c++) {
    const start = Math.floor((c * m) / cols);
    const end = Math.floor(((c + 1) * m) / cols);
    const group = sideParts.slice(start, end);
    // Compact/closer parts go in inner tiers so outer tiers remain close to anchor
    group.sort(
      (a, b) =>
        partSpanN(a, spec) - partSpanN(b, spec) ||
        a.sideInward[side] - b.sideInward[side] ||
        compareId(a.id, b.id),
    );
    colGroups.push(group);
  }

  const colWidths: number[] = [];
  const colTargets: number[] = [];
  const colLows: number[] = [];
  const colHighs: number[] = [];
  const colMinSeps: number[] = [];

  for (let c = 0; c < cols; c++) {
    const group = colGroups[c];
    let maxW = 0;
    let sumDesiredCenter = 0;
    for (const p of group) {
      const w = partSpanT(p, spec);
      if (w > maxW) maxW = w;
      const centerT = (boxMinT(p.bounds, spec) + boxMaxT(p.bounds, spec)) / 2;
      const pinOffsetFromCenter = ptT(p.pin, spec) - centerT;
      sumDesiredCenter += ptT(p.target, spec) - pinOffsetFromCenter;
    }
    colWidths.push(maxW);
    colTargets.push(sumDesiredCenter / group.length);
    colLows.push(boxMinT(usable, spec) + maxW / 2);
    colHighs.push(boxMaxT(usable, spec) - maxW / 2);
    if (c > 0) {
      colMinSeps.push(colWidths[c - 1] / 2 + gapNm + maxW / 2);
    }
  }

  const pavColCenters = solvePav1D(colTargets, colMinSeps, colLows, colHighs);
  const actualColCenters = new Array<number | null>(cols).fill(null);
  const allPlaced = [...basePlaced];
  const sidePlaced: PlacedPart[] = [];

  let currentTierEdge = anchorTier0Edge(anchor, gapNm, spec);
  const maxGroupLen = Math.max(...colGroups.map((g) => g.length));

  for (let r = 0; r < maxGroupLen; r++) {
    let tierMaxOuter: number | null = null;
    let prevInRowMaxT: number | null = null;
    for (let c = 0; c < cols; c++) {
      const p = colGroups[c][r];
      if (!p) continue;
      const centerT = (boxMinT(p.bounds, spec) + boxMaxT(p.bounds, spec)) / 2;
      const pinOffsetFromCenter = ptT(p.pin, spec) - centerT;
      const colCenter = actualColCenters[c] ?? (pavColCenters ? pavColCenters[c] : null);
      const preferredTangent =
        colCenter !== null ? colCenter + pinOffsetFromCenter : ptT(p.target, spec);

      let hit: PlacedPart | null = null;
      if (colCenter !== null) {
        const deltaT = preferredTangent - ptT(p.pin, spec);
        const kRound = roundGridSteps(deltaT, gridNm);
        const kFloor = floorGridSteps(deltaT, gridNm);
        const kCeil = ceilGridSteps(deltaT, gridNm);
        const candKTs = [kRound, kFloor, kCeil];
        if (prevInRowMaxT !== null) {
          candKTs.push(ceilGridSteps(prevInRowMaxT + gapNm - boxMinT(p.bounds, spec), gridNm));
        }
        candKTs.push(kCeil + 1, kFloor - 1);
        hit = tryDirectSlot(
          p,
          side,
          currentTierEdge,
          candKTs,
          usable,
          anchor,
          allPlaced,
          gapNm,
          gridNm,
          maxReachNm,
          budget,
        );
      }
      if (!hit) {
        hit = findBestOnSide(
          p,
          side,
          usable,
          anchor,
          allPlaced,
          sidePlaced,
          gapNm,
          gridNm,
          maxReachNm,
          budget,
          {
            preferredTangent,
            preferredNormalEdge: currentTierEdge,
            sideRankPenalty: 0,
          },
        );
      }
      if (hit) {
        allPlaced.push(hit);
        sidePlaced.push(hit);
        if (actualColCenters[c] === null) {
          actualColCenters[c] = (boxMinT(hit.bounds, spec) + boxMaxT(hit.bounds, spec)) / 2;
        }
        prevInRowMaxT = boxMaxT(hit.bounds, spec);
        const out = outerEdge(hit.bounds, spec);
        if (
          tierMaxOuter === null ||
          (spec.normalDir === 1 ? out > tierMaxOuter : out < tierMaxOuter)
        ) {
          tierMaxOuter = out;
        }
      }
    }
    if (tierMaxOuter !== null) {
      currentTierEdge = tierMaxOuter + spec.normalDir * gapNm;
    }
  }
  return sidePlaced;
}

function runSequentialPlan(
  orderedParts: PartInfo[],
  side: Side,
  usable: BoundsNm,
  anchor: BoundsNm,
  basePlaced: PlacedPart[],
  gapNm: number,
  gridNm: number,
  maxReachNm: number,
  budget: Budget,
): PlacedPart[] {
  const allPlaced = [...basePlaced];
  const sidePlaced: PlacedPart[] = [];
  for (const p of orderedParts) {
    const hit = findBestOnSide(
      p,
      side,
      usable,
      anchor,
      allPlaced,
      sidePlaced,
      gapNm,
      gridNm,
      maxReachNm,
      budget,
      { sideRankPenalty: 0 },
    );
    if (hit) {
      allPlaced.push(hit);
      sidePlaced.push(hit);
    }
  }
  return sidePlaced;
}

function solveSide(
  side: Side,
  rawSideParts: PartInfo[],
  usable: BoundsNm,
  anchor: BoundsNm,
  basePlaced: PlacedPart[],
  gapNm: number,
  gridNm: number,
  maxReachNm: number,
  budget: Budget,
): PlacedPart[] {
  if (rawSideParts.length === 0) return [];
  const spec = SPEC_BY_SIDE[side];

  // Canonical pin order along this edge (ascending tangent coordinate)
  const ordered = [...rawSideParts].sort(
    (a, b) =>
      ptT(a.target, spec) - ptT(b.target, spec) ||
      a.sideInward[side] - b.sideInward[side] ||
      compareId(a.id, b.id),
  );

  // Filter to parts that have at least one individually valid slot on this side,
  // so individually blocked parts do not reserve ghost holes in PAV spacing.
  const placeableOnSide = ordered.filter((p) => {
    const startRem = budget.remaining;
    const probeBudget: Budget = { remaining: Math.min(startRem, 1024) };
    const ok =
      findBestOnSide(
        p,
        side,
        usable,
        anchor,
        basePlaced,
        [],
        gapNm,
        gridNm,
        maxReachNm,
        probeBudget,
        { sideRankPenalty: 0, stopOnFirst: true },
      ) !== null;
    budget.remaining -= Math.min(startRem, 1024) - probeBudget.remaining;
    return ok;
  });

  if (placeableOnSide.length === 0) return [];

  let bestPlan: SidePlanResult | null = null;
  const consider = (placed: PlacedPart[]) => {
    const evaluated = scoreSidePlan(placed, anchor, gapNm, gridNm, spec);
    if (!bestPlan || compareSidePlans(evaluated, bestPlan) < 0) {
      bestPlan = evaluated;
    }
  };

  // Plan 1: Single-row PAV
  const singleRow = runSingleRowPavPlan(
    placeableOnSide,
    side,
    usable,
    anchor,
    basePlaced,
    gapNm,
    gridNm,
    maxReachNm,
    budget,
  );
  consider(singleRow);

  // If some parts could not fit in single-row PAV, re-pack the placed subset cleanly without ghost holes
  if (singleRow.length > 0 && singleRow.length < placeableOnSide.length) {
    const placedIds = new Set(singleRow.map((p) => p.part.id));
    const subset = placeableOnSide.filter((p) => placedIds.has(p.id));
    consider(
      runSingleRowPavPlan(
        subset,
        side,
        usable,
        anchor,
        basePlaced,
        gapNm,
        gridNm,
        maxReachNm,
        budget,
      ),
    );
  }

  // Plans 2..MAX_ROWS_PER_SIDE: Compact multi-row/column matrices (deduplicated by column count)
  const maxRows = Math.min(placeableOnSide.length, MAX_ROWS_PER_SIDE);
  const seenCols = new Set<number>([placeableOnSide.length]);
  for (let rows = 2; rows <= maxRows; rows++) {
    if (budget.remaining <= 0) break;
    const cols = Math.ceil(placeableOnSide.length / rows);
    if (seenCols.has(cols)) continue;
    seenCols.add(cols);
    consider(
      runMultiRowPavPlan(
        placeableOnSide,
        rows,
        side,
        usable,
        anchor,
        basePlaced,
        gapNm,
        gridNm,
        maxReachNm,
        budget,
      ),
    );
  }

  // Sequential forward & reverse plans handle arbitrary obstacle corridors
  if (budget.remaining > 0) {
    consider(
      runSequentialPlan(
        placeableOnSide,
        side,
        usable,
        anchor,
        basePlaced,
        gapNm,
        gridNm,
        maxReachNm,
        budget,
      ),
    );
  }
  if (placeableOnSide.length >= 2 && budget.remaining > 0) {
    consider(
      runSequentialPlan(
        [...placeableOnSide].reverse(),
        side,
        usable,
        anchor,
        basePlaced,
        gapNm,
        gridNm,
        maxReachNm,
        budget,
      ),
    );
  }

  return bestPlan ? (bestPlan as SidePlanResult).placed : [];
}

export function solvePeripherals(problem: PlacementProblem): Translation[] {
  const { usable, anchor, parts, gapNm, gridNm, maxReachNm } = validateAndPrepare(problem);
  if (parts.length === 0) return [];

  const budget: Budget = { remaining: MAX_CANDIDATE_EVALS };

  const bySide: Record<Side, PartInfo[]> = {
    left: [],
    right: [],
    bottom: [],
    top: [],
  };
  for (const part of parts) {
    if (part.canPossiblyPlace) {
      bySide[part.primarySide].push(part);
    }
  }

  // Pass 1: Place parts on their primary side (same-side priority) with fair budget slicing
  const placed: PlacedPart[] = [];
  const placedIds = new Set<string>();
  const activeSides = AXIS_SPECS.filter((s) => bySide[s.side].length > 0);
  let pass1Pool = MAX_CANDIDATE_EVALS - PASS2_RESERVE_EVALS;
  for (let i = 0; i < activeSides.length; i++) {
    const spec = activeSides[i];
    const sidesLeft = activeSides.length - i;
    const share = Math.max(1, Math.floor(pass1Pool / sidesLeft));
    const sideBudget: Budget = { remaining: share };
    const sideResult = solveSide(
      spec.side,
      bySide[spec.side],
      usable,
      anchor,
      placed,
      gapNm,
      gridNm,
      maxReachNm,
      sideBudget,
    );
    const used = share - sideBudget.remaining;
    pass1Pool = Math.max(0, pass1Pool - used);
    budget.remaining = Math.max(0, budget.remaining - used);
    for (const item of sideResult) {
      placed.push(item);
      placedIds.add(item.part.id);
    }
  }

  // Pass 2: Spillover for parts that could not fit on their primary side
  const remaining = parts
    .filter((p) => p.canPossiblyPlace && !placedIds.has(p.id))
    .sort((a, b) => {
      const sa = SPEC_BY_SIDE[a.primarySide];
      const sb = SPEC_BY_SIDE[b.primarySide];
      if (sa.index !== sb.index) return sa.index - sb.index;
      const ta = ptT(a.target, sa);
      const tb = ptT(b.target, sb);
      if (ta !== tb) return ta - tb;
      if (a.sideInward[a.primarySide] !== b.sideInward[b.primarySide]) {
        return a.sideInward[a.primarySide] - b.sideInward[b.primarySide];
      }
      return compareId(a.id, b.id);
    });

  for (const part of remaining) {
    if (budget.remaining <= 0) break;
    let bestSpill: PlacedPart | null = null;
    for (let rank = 0; rank < part.rankedSides.length; rank++) {
      const side = part.rankedSides[rank];
      const sidePlaced = placed.filter((p) => p.side === side);
      const cand = findBestOnSide(
        part,
        side,
        usable,
        anchor,
        placed,
        sidePlaced,
        gapNm,
        gridNm,
        maxReachNm,
        budget,
        { sideRankPenalty: rank * 0.25 * part.refSpan },
      );
      if (cand) {
        if (!bestSpill || compareCandidates(cand, bestSpill) < 0) {
          bestSpill = cand;
        }
      }
    }
    if (bestSpill) {
      placed.push(bestSpill);
      placedIds.add(part.id);
    }
  }

  return placed
    .sort((a, b) => compareId(a.part.id, b.part.id))
    .map((p) => ({
      id: p.part.id,
      dxNm: normalizeZero(p.dxNm),
      dyNm: normalizeZero(p.dyNm),
    }));
}
