import {
  coerceMacroWorkOrder,
  isGroundNet,
  isPowerRailNet,
  isValidRegionBox,
  normalizeNet,
  normalizeRef,
  normalizeRegionBoxMm,
  regionHeightMm,
  regionWidthMm,
  round3,
  signedBoxGapMm,
  type AnyRegionBoxInput,
  type BoundaryEdge,
  type ModuleWorkOrder,
  type RegionBoxMm,
} from './macroWorkOrder.js';

// ============================================================================
// Public Input & Output Types
// ============================================================================

export type RotationDeg = 0 | 90 | 180 | 270;
export type DnpPolicy = 'exclude' | 'keep_compatible_pad';
export type PackageGroup = 'large_magnetic' | 'smd_compact';
export type WingSide = 'left' | 'right' | 'center';

export interface PlacerPin {
  number: string;
  net: string;
  /** Local pad center offset from component origin at 0° rotation, in mm (Y-up). */
  dxMm: number;
  dyMm: number;
  name?: string;
}

export interface PlacerPart {
  ref: string;
  footprint?: string;
  value?: string;
  /** Component body + courtyard bounding width along X at 0° rotation (mm). */
  widthMm: number;
  /** Component body + courtyard bounding height along Y at 0° rotation (mm). */
  heightMm: number;
  pins: PlacerPin[];
  dnp?: boolean;
  addIntoBom?: boolean;
  isToroid?: boolean;
  diameterMm?: number;
  role?:
    | 'switch'
    | 'connector'
    | 'ic'
    | 'inductor'
    | 'capacitor'
    | 'resistor'
    | 'bead'
    | 'passive';
  xMm?: number;
  yMm?: number;
  rotationDeg?: RotationDeg;
  fixed?: boolean;
}

export interface PlacerNet {
  name: string;
  pins?: Array<{ ref: string; pin: string }>;
}

export interface ExtractChannelsOptions {
  dnpPolicy?: DnpPolicy;
  /** Minimum body dimension or diameter (mm) to treat an inductor as toroid/large magnetic. Default: 6.0 mm. */
  toroidDiameterThresholdMm?: number;
}

export interface SeriesElement {
  ref: string;
  entryNet: string;
  exitNet: string;
  entryPin: string;
  exitPin: string;
  isToroid: boolean;
}

export interface ShuntElement {
  ref: string;
  signalNet: string;
  signalPin: string;
  gndNet: string;
  gndPin: string;
  isToroid: boolean;
}

export interface ChannelNodeStage {
  net: string;
  shunts: ShuntElement[];
  seriesOut: SeriesElement[];
}

export interface ExtractedChannel {
  channelId: string;
  startRef?: string;
  startPin?: string;
  startNet: string;
  endRef?: string;
  endPin?: string;
  endNet: string;
  stages: ChannelNodeStage[];
  seriesRefs: string[];
  shuntRefs: string[];
  allRefs: string[];
  toroidRefs: string[];
  packageGroup: PackageGroup;
  maxPartDimMm: number;
}

export interface CompatibleDnpBinding {
  dnpRef: string;
  activePeerRef: string;
  nets: [string, string];
}

export interface PowerPocketSpec {
  targetIcRef: string;
  vccPin: string;
  localPowerNet: string;
  railNet?: string;
  seriesRefs: string[];
  decouplingCapRefs: string[];
  allRefs: string[];
}

export interface ExtractedPassiveNetwork {
  moduleId: string;
  dnpPolicy: DnpPolicy;
  excludedDnpRefs: string[];
  compatibleDnpBindings: CompatibleDnpBinding[];
  inputDeviceRef?: string;
  outputDeviceRef?: string;
  inEdge: BoundaryEdge;
  outEdge: BoundaryEdge;
  channels: ExtractedChannel[];
  channelGroups: {
    largeMagnetic: ExtractedChannel[];
    smdCompact: ExtractedChannel[];
  };
  powerPockets: PowerPocketSpec[];
  unassignedActiveRefs: string[];
}

export interface PassiveArrayLayoutOptions extends ExtractChannelsOptions {
  /** Snap grid resolution in mm. Default: 0.05 mm (50 um). */
  gridMm?: number;
  /** Minimum edge-to-edge clearance between normal components (mm). Default: 0.6 mm. */
  minClearanceMm?: number;
  /** Minimum edge-to-edge magnetic clearance between toroids / large inductors (mm). Default: 3.0 mm. */
  minToroidClearanceMm?: number;
  /** Physical proximity threshold (mm) for checking 90° orthogonality on non-grid-adjacent toroid pairs (P2-07). Default: 2 * minToroidClearanceMm. */
  toroidPhysicalNeighborThresholdMm?: number;
  /** Minimum inset from module regionBox boundary (mm). Default: 0.8 mm. */
  edgeMarginMm?: number;
  /** Minimum lateral clearance between center switch spine and innermost channel lane (mm). Default: 1.8 mm. */
  spineLaneGapMm?: number;
  /** Preferred wing side for large magnetic / toroid group when poses tie. Default: 'left' (West for N->S). */
  largeWingPreference?: 'left' | 'right' | 'auto';
  /** Minimum clearance from signal trunk axis to outward shunt capacitor inner edge (mm). Default: 0.4 mm. */
  shuntTrunkOffsetMm?: number;
  /** Optional external canvas obstacle boxes (e.g. unmoved DNP footprints or out-of-order parts) to avoid inside regionBox. */
  externalObstacles?: ReadonlyArray<RegionBoxMm>;
}

export interface PlacedPinWorld {
  number: string;
  net: string;
  name?: string;
  xMm: number;
  yMm: number;
}

export interface PlacedComponent {
  ref: string;
  xMm: number;
  yMm: number;
  xGrid: number;
  yGrid: number;
  rotationDeg: RotationDeg;
  widthMm: number;
  heightMm: number;
  bounds: RegionBoxMm;
  pins: PlacedPinWorld[];
  role: 'spine' | 'series' | 'shunt' | 'power_pocket' | 'aux' | 'compatible_dnp';
  wing: WingSide;
  channelId?: string;
  isToroid: boolean;
  fixed?: boolean;
  isCompatibleDnpOverlay?: boolean;
}

export interface SpinePoseSolution {
  inputDeviceRef: string;
  outputDeviceRef: string;
  inputRotationDeg: RotationDeg;
  outputRotationDeg: RotationDeg;
  topologicalCrossings: number;
  crossSpineCount: number;
  intraWingCrossings: number;
  wingGroupMixedCount: number;
  portIsolationExtensionMm: number;
  leftWingChannels: string[];
  rightWingChannels: string[];
}

export interface ChannelRouteSummary {
  channelId: string;
  wing: WingSide;
  laneIndex: number;
  packageGroup: PackageGroup;
  polyline: Array<{ xMm: number; yMm: number }>;
  seriesRefs: string[];
  shuntRefs: string[];
  toroidRefs: string[];
}

export interface ToroidAdjacencyAudit {
  refA: string;
  refB: string;
  rotA: RotationDeg;
  rotB: RotationDeg;
  angleDiffMod180: number;
  orthogonal: boolean;
  edgeGapMm: number;
  relation: 'intra_channel' | 'inter_channel' | 'physical_proximity';
}

export interface UncoveredToroidPairDiagnostic {
  refA: string;
  refB: string;
  rotA: RotationDeg;
  rotB: RotationDeg;
  angleDiffMod180: number;
  orthogonal: boolean;
  edgeGapMm: number;
  withinProximityThreshold: boolean;
  reason: string;
}

export interface PassiveArrayLayoutMetrics {
  expectedActiveCount: number;
  suppliedActiveCount: number;
  placedActiveCount: number;
  activeCoverageRatio: number;
  excludedDnpCount: number;
  compatibleDnpOverlayCount: number;
  channelCount: number;
  largeMagneticChannelCount: number;
  smdCompactChannelCount: number;
  crossingCount: number;
  topologicalCrossings: number;
  collisionCount: number;
  clearanceViolationCount: number;
  outOfBoundsCount: number;
  toroidCount: number;
  toroidOrthogonalAllPass: boolean;
  minToroidEdgeGapMm: number | null;
  portIsolationMm: number | null;
  maxAchievablePortIsolationMm: number | null;
  seriesPadReversals: number;
  shuntGndOutwardAligned: boolean;
  occupiedBounds: RegionBoxMm | null;
  occupiedWidthMm: number;
  occupiedHeightMm: number;
}

export interface PassiveArrayLayoutResult {
  ok: boolean;
  moduleId: string;
  failureCode?:
    | 'invalid_region_box'
    | 'empty_workorder_scope'
    | 'duplicate_ref'
    | 'missing_expected_parts'
    | 'netlist_mismatch'
    | 'invalid_fixed_part'
    | 'no_active_parts'
    | 'region_too_small'
    | 'verification_failed';
  message: string;
  gridMm: number;
  regionBox: RegionBoxMm;
  availableWidthMm: number;
  availableHeightMm: number;
  requiredWidthMm: number;
  requiredHeightMm: number;
  deficitWidthMm: number;
  deficitHeightMm: number;
  spinePose?: SpinePoseSolution;
  extracted: ExtractedPassiveNetwork;
  placements: PlacedComponent[];
  compatibleDnpPlacements: PlacedComponent[];
  channelRoutes: ChannelRouteSummary[];
  toroidAudit: ToroidAdjacencyAudit[];
  uncoveredToroidPairs?: UncoveredToroidPairDiagnostic[];
  missingExpectedRefs?: string[];
  unplacedActiveRefs?: string[];
  duplicateRefs?: string[];
  fixedPartMovedRefs?: string[];
  pinNetConflicts?: Array<{ ref: string; pin: string; partNet: string; netlistNet: string }>;
  collisions: Array<{ refA: string; refB: string; gapMm: number }>;
  outOfBoundsRefs: string[];
  metrics: PassiveArrayLayoutMetrics;
}

// ============================================================================
// Geometry & Grid Helpers (Pure TS, Zero External Dependencies)
// ============================================================================

const EPS = 1e-6;
const ALL_ROTATIONS: readonly RotationDeg[] = [0, 90, 180, 270];

interface Vec2 {
  x: number;
  y: number;
}

interface FlowFrame {
  inEdge: BoundaryEdge;
  outEdge: BoundaryEdge;
  uFlow: Vec2;
  uRight: Vec2;
  isVerticalFlow: boolean;
}

function buildFlowFrame(inEdge: BoundaryEdge, outEdge: BoundaryEdge): FlowFrame {
  // Primary straight axes; if perpendicular edges are given, align flow with inEdge inward normal.
  if (inEdge === 'N' && outEdge === 'S') {
    return { inEdge, outEdge, uFlow: { x: 0, y: -1 }, uRight: { x: 1, y: 0 }, isVerticalFlow: true };
  }
  if (inEdge === 'S' && outEdge === 'N') {
    return { inEdge, outEdge, uFlow: { x: 0, y: 1 }, uRight: { x: -1, y: 0 }, isVerticalFlow: true };
  }
  if (inEdge === 'W' && outEdge === 'E') {
    return { inEdge, outEdge, uFlow: { x: 1, y: 0 }, uRight: { x: 0, y: -1 }, isVerticalFlow: false };
  }
  if (inEdge === 'E' && outEdge === 'W') {
    return { inEdge, outEdge, uFlow: { x: -1, y: 0 }, uRight: { x: 0, y: 1 }, isVerticalFlow: false };
  }
  // Fallback from inEdge inward normal
  switch (inEdge) {
    case 'S':
      return { inEdge: 'S', outEdge: 'N', uFlow: { x: 0, y: 1 }, uRight: { x: -1, y: 0 }, isVerticalFlow: true };
    case 'W':
      return { inEdge: 'W', outEdge: 'E', uFlow: { x: 1, y: 0 }, uRight: { x: 0, y: -1 }, isVerticalFlow: false };
    case 'E':
      return { inEdge: 'E', outEdge: 'W', uFlow: { x: -1, y: 0 }, uRight: { x: 0, y: 1 }, isVerticalFlow: false };
    case 'N':
    default:
      return { inEdge: 'N', outEdge: 'S', uFlow: { x: 0, y: -1 }, uRight: { x: 1, y: 0 }, isVerticalFlow: true };
  }
}

function oppositeEdge(e: BoundaryEdge): BoundaryEdge {
  switch (e) {
    case 'N':
      return 'S';
    case 'S':
      return 'N';
    case 'E':
      return 'W';
    case 'W':
      return 'E';
  }
}

function cleanMm(v: number): number {
  const r = Math.round(v * 1e6) / 1e6;
  return r === 0 ? 0 : r;
}

export function snapToGrid(valueMm: number, gridMm: number): number {
  if (!(gridMm > 0)) return cleanMm(valueMm);
  return cleanMm(Math.round(valueMm / gridMm) * gridMm);
}

function snapUpToGrid(valueMm: number, gridMm: number): number {
  if (!(gridMm > 0)) return cleanMm(valueMm);
  return cleanMm(Math.ceil((valueMm - EPS) / gridMm) * gridMm);
}

function snapDownToGrid(valueMm: number, gridMm: number): number {
  if (!(gridMm > 0)) return cleanMm(valueMm);
  return cleanMm(Math.floor((valueMm + EPS) / gridMm) * gridMm);
}

/** Exact CCW rotation matching EasyEDA Pro & `pose.ts` (Y-up). */
export function rotateOffset(dxMm: number, dyMm: number, rot: RotationDeg): Vec2 {
  switch (rot) {
    case 90:
      return { x: cleanMm(-dyMm), y: cleanMm(dxMm) };
    case 180:
      return { x: cleanMm(-dxMm), y: cleanMm(-dyMm) };
    case 270:
      return { x: cleanMm(dyMm), y: cleanMm(-dxMm) };
    case 0:
    default:
      return { x: cleanMm(dxMm), y: cleanMm(dyMm) };
  }
}

function rotatedDims(part: PlacerPart, rot: RotationDeg): { widthMm: number; heightMm: number } {
  if (rot === 90 || rot === 270) {
    return { widthMm: part.heightMm, heightMm: part.widthMm };
  }
  return { widthMm: part.widthMm, heightMm: part.heightMm };
}

function partExtentsInFrame(
  part: PlacerPart,
  rot: RotationDeg,
  frame: FlowFrame,
): { flowMm: number; latMm: number; widthMm: number; heightMm: number } {
  const { widthMm, heightMm } = rotatedDims(part, rot);
  const flowMm = frame.isVerticalFlow ? heightMm : widthMm;
  const latMm = frame.isVerticalFlow ? widthMm : heightMm;
  return { flowMm, latMm, widthMm, heightMm };
}

function dot(a: Vec2, b: Vec2): number {
  return a.x * b.x + a.y * b.y;
}

export function isToroidPart(part: PlacerPart, toroidDiameterThresholdMm = 6.0): boolean {
  if (part.isToroid === true) return true;
  if (part.isToroid === false) return false;
  const fp = part.footprint ?? '';
  const isInd =
    part.role === 'inductor' ||
    /^L\d+/i.test(part.ref) ||
    /(?:toroid|t\d+-\d+|ft\d+-\d+|ind)/i.test(fp);
  if (!isInd) return false;
  if (/(?:toroid|t\d+-\d+|ft\d+-\d+)/i.test(fp)) return true;
  const maxDim = Math.max(part.diameterMm ?? 0, part.widthMm, part.heightMm);
  return maxDim >= toroidDiameterThresholdMm;
}

function orient2d(a: { xMm: number; yMm: number }, b: { xMm: number; yMm: number }, c: { xMm: number; yMm: number }): number {
  return (b.xMm - a.xMm) * (c.yMm - a.yMm) - (b.yMm - a.yMm) * (c.xMm - a.xMm);
}

function segmentsProperlyCross(
  a: { xMm: number; yMm: number },
  b: { xMm: number; yMm: number },
  c: { xMm: number; yMm: number },
  d: { xMm: number; yMm: number },
): boolean {
  const tol = 1e-4;
  if (
    Math.max(a.xMm, b.xMm) < Math.min(c.xMm, d.xMm) - tol ||
    Math.max(c.xMm, d.xMm) < Math.min(a.xMm, b.xMm) - tol ||
    Math.max(a.yMm, b.yMm) < Math.min(c.yMm, d.yMm) - tol ||
    Math.max(c.yMm, d.yMm) < Math.min(a.yMm, b.yMm) - tol
  ) {
    return false;
  }
  const o1 = orient2d(a, b, c);
  const o2 = orient2d(a, b, d);
  const o3 = orient2d(c, d, a);
  const o4 = orient2d(c, d, b);
  return (
    ((o1 > tol && o2 < -tol) || (o1 < -tol && o2 > tol)) &&
    ((o3 > tol && o4 < -tol) || (o3 < -tol && o4 > tol))
  );
}

function euclideanBoxEdgeGapMm(a: RegionBoxMm, b: RegionBoxMm): number {
  const dx = Math.max(0, b.minXMm - a.maxXMm, a.minXMm - b.maxXMm);
  const dy = Math.max(0, b.minYMm - a.maxYMm, a.minYMm - b.maxYMm);
  return Math.hypot(dx, dy);
}

function boxInsideRegion(inner: RegionBoxMm, outer: RegionBoxMm, tol = 1e-4): boolean {
  return (
    inner.minXMm >= outer.minXMm - tol &&
    inner.minYMm >= outer.minYMm - tol &&
    inner.maxXMm <= outer.maxXMm + tol &&
    inner.maxYMm <= outer.maxYMm + tol
  );
}

function buildPlacedComponent(
  part: PlacerPart,
  xMm: number,
  yMm: number,
  rotationDeg: RotationDeg,
  gridMm: number,
  meta: {
    role: PlacedComponent['role'];
    wing: WingSide;
    channelId?: string;
    isToroid: boolean;
    fixed?: boolean;
    preserveExactCoords?: boolean;
    isCompatibleDnpOverlay?: boolean;
  },
): PlacedComponent {
  const { widthMm, heightMm } = rotatedDims(part, rotationDeg);
  const sx = meta.preserveExactCoords ? cleanMm(xMm) : snapToGrid(xMm, gridMm);
  const sy = meta.preserveExactCoords ? cleanMm(yMm) : snapToGrid(yMm, gridMm);
  const bounds: RegionBoxMm = {
    minXMm: cleanMm(sx - widthMm / 2),
    minYMm: cleanMm(sy - heightMm / 2),
    maxXMm: cleanMm(sx + widthMm / 2),
    maxYMm: cleanMm(sy + heightMm / 2),
  };
  const pins: PlacedPinWorld[] = part.pins.map((p) => {
    const off = rotateOffset(p.dxMm, p.dyMm, rotationDeg);
    return {
      number: p.number,
      net: p.net,
      ...(p.name ? { name: p.name } : {}),
      xMm: cleanMm(sx + off.x),
      yMm: cleanMm(sy + off.y),
    };
  });
  return {
    ref: part.ref,
    xMm: sx,
    yMm: sy,
    xGrid: gridMm > 0 ? Math.round(sx / gridMm) : Math.round(sx * 1000),
    yGrid: gridMm > 0 ? Math.round(sy / gridMm) : Math.round(sy * 1000),
    rotationDeg,
    widthMm: cleanMm(widthMm),
    heightMm: cleanMm(heightMm),
    bounds,
    pins,
    role: meta.role,
    wing: meta.wing,
    ...(meta.channelId ? { channelId: meta.channelId } : {}),
    isToroid: meta.isToroid,
    ...(meta.fixed ? { fixed: true } : {}),
    ...(meta.isCompatibleDnpOverlay ? { isCompatibleDnpOverlay: true } : {}),
  };
}

/** Merge external `PlacerNet[]` into part pins (backfilling blank pin nets and detecting contradictions, P1-07). */
function normalizeRawPlacerPin(rawPin: PlacerPin | Record<string, unknown>, fallbackIdx: number): PlacerPin {
  const rec = rawPin as unknown as Record<string, unknown>;
  const numCandidate = rec.number ?? rec.pin ?? rec.pad ?? rec.id ?? rec.name;
  const num = String(numCandidate ?? fallbackIdx + 1).trim() || String(fallbackIdx + 1);
  const dx = Number(rec.dxMm ?? rec.xMm ?? rec.x ?? 0);
  const dy = Number(rec.dyMm ?? rec.yMm ?? rec.y ?? 0);
  return {
    number: num,
    net: typeof rec.net === 'string' ? rec.net : String(rec.net ?? ''),
    dxMm: Number.isFinite(dx) ? dx : 0,
    dyMm: Number.isFinite(dy) ? dy : 0,
    ...(typeof rec.name === 'string' && rec.name.trim() ? { name: rec.name.trim() } : {}),
  };
}

function normalizeRawPlacerPart(rawPart: PlacerPart): PlacerPart {
  const rec = rawPart as unknown as Record<string, unknown>;
  const wRaw = Number(rec.widthMm ?? rec.width ?? rec.w ?? 0);
  const hRaw = Number(rec.heightMm ?? rec.height ?? rec.h ?? 0);
  const rawPins = Array.isArray(rec.pins) ? rec.pins : [];
  return {
    ...rawPart,
    widthMm: Number.isFinite(wRaw) && wRaw > 0 ? wRaw : rawPart.widthMm,
    heightMm: Number.isFinite(hRaw) && hRaw > 0 ? hRaw : rawPart.heightMm,
    pins: rawPins.map((p, idx) =>
      normalizeRawPlacerPin((p ?? {}) as Record<string, unknown>, idx),
    ),
  };
}

function mergeAndVerifyPartNets(
  parts: ReadonlyArray<PlacerPart>,
  nets: ReadonlyArray<PlacerNet>,
): {
  mergedParts: PlacerPart[];
  conflicts: Array<{ ref: string; pin: string; partNet: string; netlistNet: string }>;
} {
  const normalizedParts = parts.map((p) => normalizeRawPlacerPart(p));
  if (!nets || nets.length === 0) {
    return { mergedParts: normalizedParts, conflicts: [] };
  }
  const netByRefPin = new Map<string, string>();
  for (const netRec of nets) {
    const netName = normalizeNet(netRec.name);
    if (!netName) continue;
    for (const entry of netRec.pins ?? []) {
      const eRec = entry as unknown as Record<string, unknown>;
      const nr = normalizeRef(String(eRec.ref ?? ''));
      const pn = String(eRec.pin ?? eRec.number ?? eRec.pad ?? eRec.id ?? '').trim();
      if (!nr || !pn) continue;
      netByRefPin.set(`${nr}.${pn}`, netName);
    }
  }
  if (netByRefPin.size === 0) {
    return { mergedParts: normalizedParts, conflicts: [] };
  }
  const conflicts: Array<{ ref: string; pin: string; partNet: string; netlistNet: string }> = [];
  const mergedParts = normalizedParts.map((p) => {
    const nr = normalizeRef(p.ref);
    let mutated = false;
    const nextPins = p.pins.map((pin) => {
      const key = `${nr}.${String(pin.number).trim()}`;
      const extNet = netByRefPin.get(key);
      if (!extNet) return pin;
      const curNet = normalizeNet(pin.net);
      if (!curNet) {
        mutated = true;
        return { ...pin, net: extNet };
      }
      if (curNet.toUpperCase() !== extNet.toUpperCase()) {
        conflicts.push({ ref: p.ref, pin: pin.number, partNet: curNet, netlistNet: extNet });
      }
      return pin;
    });
    return mutated ? { ...p, pins: nextPins } : p;
  });
  return { mergedParts, conflicts };
}

// ============================================================================
// Step 1: Deterministic Series-Chain & Multi-Channel Parallel Array Extraction
// ============================================================================

function twoPinNetPairKey(n1: string, n2: string): string {
  const a = normalizeNet(n1);
  const b = normalizeNet(n2);
  return a <= b ? `${a}\0${b}` : `${b}\0${a}`;
}

function inferBoundaryFlowEdges(workOrder: ModuleWorkOrder): {
  inEdge: BoundaryEdge;
  outEdge: BoundaryEdge;
  inNets: Set<string>;
  outNets: Set<string>;
  controlNets: Set<string>;
} {
  const inPorts = workOrder.boundaryPorts.filter(
    (p) =>
      p.direction === 'in' &&
      p.signalClass !== 'power_rail' &&
      p.signalClass !== 'power_gnd' &&
      p.signalClass !== 'reset_ctrl' &&
      p.signalClass !== 'gpio',
  );
  const outPorts = workOrder.boundaryPorts.filter(
    (p) =>
      p.direction === 'out' &&
      p.signalClass !== 'power_rail' &&
      p.signalClass !== 'power_gnd' &&
      p.signalClass !== 'reset_ctrl' &&
      p.signalClass !== 'gpio',
  );
  const biSignalPorts = workOrder.boundaryPorts.filter(
    (p) =>
      p.direction === 'bi' &&
      p.signalClass !== 'power_rail' &&
      p.signalClass !== 'power_gnd' &&
      p.signalClass !== 'reset_ctrl' &&
      p.signalClass !== 'gpio',
  );
  const controlPorts = workOrder.boundaryPorts.filter(
    (p) => p.signalClass === 'reset_ctrl' || p.signalClass === 'gpio',
  );

  const primaryIn = inPorts[0] ?? biSignalPorts[0];
  const primaryOut = outPorts[0] ?? biSignalPorts[1];
  const inEdge: BoundaryEdge = primaryIn?.edge ?? (primaryOut ? oppositeEdge(primaryOut.edge) : 'N');
  const outEdge: BoundaryEdge = primaryOut?.edge ?? oppositeEdge(inEdge);

  const inNets = new Set<string>(inPorts.map((p) => normalizeNet(p.net)).filter(Boolean));
  const outNets = new Set<string>(outPorts.map((p) => normalizeNet(p.net)).filter(Boolean));
  if (inNets.size === 0 && biSignalPorts[0]) inNets.add(normalizeNet(biSignalPorts[0].net));
  if (outNets.size === 0 && biSignalPorts[1]) outNets.add(normalizeNet(biSignalPorts[1].net));
  const controlNets = new Set<string>(controlPorts.map((p) => normalizeNet(p.net)).filter(Boolean));

  return { inEdge, outEdge, inNets, outNets, controlNets };
}

/**
 * Extracts 2-pin passive series chains (with shunt-to-GND branches) and
 * dual-switch/dual-connector parallel filter banks from a V4 ModuleWorkOrder.
 *
 * Strictly filters DNP parts BEFORE constructing the electrical graph so DNP
 * compatible parts never perturb signal paths or cause power-domain misjudgment.
 */
export function extractPassiveChannels(
  rawWorkOrder: ModuleWorkOrder,
  parts: ReadonlyArray<PlacerPart>,
  nets: ReadonlyArray<PlacerNet> = [],
  options: ExtractChannelsOptions = {},
): ExtractedPassiveNetwork {
  const workOrder = coerceMacroWorkOrder(rawWorkOrder as unknown as Record<string, unknown>);
  const dnpPolicy: DnpPolicy = options.dnpPolicy ?? 'exclude';
  const toroidThreshold = options.toroidDiameterThresholdMm ?? 6.0;

  const { mergedParts } = mergeAndVerifyPartNets(parts, nets);
  const allowedRefs = new Set((workOrder.refs ?? []).map(normalizeRef).filter(Boolean));
  const orderDnpSet = new Set((workOrder.dnpRefs ?? []).map(normalizeRef).filter(Boolean));

  const activeParts = new Map<string, PlacerPart>();
  const dnpParts = new Map<string, PlacerPart>();
  const excludedDnpRefs: string[] = [];

  for (const p of mergedParts) {
    const nr = normalizeRef(p.ref);
    if (!nr) continue;
    const isDnp = orderDnpSet.has(nr) || p.dnp === true || p.addIntoBom === false;
    if (isDnp) {
      // Only track DNP parts belonging to this work order (or explicitly listed in dnpRefs)
      if (orderDnpSet.has(nr) || allowedRefs.has(nr)) {
        if (!dnpParts.has(nr)) {
          dnpParts.set(nr, p);
          excludedDnpRefs.push(p.ref);
        }
      }
      continue;
    }
    // P1-07: Strict work-order scope lock — NEVER relax scope when `workOrder.refs` is empty!
    if (!allowedRefs.has(nr)) {
      continue;
    }
    if (!activeParts.has(nr)) {
      activeParts.set(nr, p);
    }
  }

  // Match compatible DNP 2-pin alternates sharing the exact same two nets as an active 2-pin part
  const activeTwoPinByPair = new Map<string, PlacerPart>();
  for (const p of activeParts.values()) {
    if (p.pins.length === 2) {
      const n1 = normalizeNet(p.pins[0].net);
      const n2 = normalizeNet(p.pins[1].net);
      if (n1 && n2 && n1 !== n2) {
        activeTwoPinByPair.set(twoPinNetPairKey(n1, n2), p);
      }
    }
  }

  const compatibleDnpBindings: CompatibleDnpBinding[] = [];
  if (dnpPolicy === 'keep_compatible_pad') {
    // Group 2-pin DNP candidates by net-pair to allow only genuine 1-to-1 dual-footprint
    // signal-path overlays (e.g. SMD alternate nested under a T50-2 toroid), never stacking
    // multiple DNP decoupling caps onto a single VCC-GND cap or bridging power rails.
    const dnpByPair = new Map<string, PlacerPart[]>();
    for (const dp of dnpParts.values()) {
      if (dp.pins.length !== 2) continue;
      const n1 = normalizeNet(dp.pins[0].net);
      const n2 = normalizeNet(dp.pins[1].net);
      if (!n1 || !n2 || n1 === n2) continue;
      const isPowerOrGndPair =
        isGroundNet(n1) || isGroundNet(n2) || isPowerRailNet(n1) || isPowerRailNet(n2);
      if (isPowerOrGndPair) continue;
      const key = twoPinNetPairKey(n1, n2);
      const list = dnpByPair.get(key) ?? [];
      list.push(dp);
      dnpByPair.set(key, list);
    }
    for (const [key, candidates] of dnpByPair.entries()) {
      if (candidates.length !== 1) continue;
      const dp = candidates[0];
      const peer = activeTwoPinByPair.get(key);
      if (!peer) continue;
      const n1 = normalizeNet(dp.pins[0].net);
      const n2 = normalizeNet(dp.pins[1].net);
      compatibleDnpBindings.push({
        dnpRef: dp.ref,
        activePeerRef: peer.ref,
        nets: [n1, n2],
      });
    }
  }

  const { inEdge, outEdge, inNets, outNets, controlNets } = inferBoundaryFlowEdges(workOrder);

  // Build active-only net incidence map
  const netContacts = new Map<string, Array<{ part: PlacerPart; pin: PlacerPin }>>();
  for (const part of activeParts.values()) {
    for (const pin of part.pins) {
      const net = normalizeNet(pin.net);
      if (!net) continue;
      const list = netContacts.get(net) ?? [];
      list.push({ part, pin });
      netContacts.set(net, list);
    }
  }

  // Classify multi-pin active devices vs 2-pin passives
  const multiPinDevices: PlacerPart[] = [];
  const twoPinPassives = new Map<string, PlacerPart>();
  for (const [nr, p] of activeParts.entries()) {
    if (p.pins.length >= 3) {
      multiPinDevices.push(p);
    } else if (p.pins.length === 2) {
      twoPinPassives.set(nr, p);
    }
  }

  // Helper: identify series & shunt passives attached to a signal net
  const getShuntsAtNet = (net: string, usedRefs: Set<string>): ShuntElement[] => {
    const out: ShuntElement[] = [];
    for (const c of netContacts.get(net) ?? []) {
      const nr = normalizeRef(c.part.ref);
      if (usedRefs.has(nr) || !twoPinPassives.has(nr)) continue;
      const otherPin = c.part.pins.find((p) => p !== c.pin);
      if (!otherPin) continue;
      const otherNet = normalizeNet(otherPin.net);
      if (isGroundNet(otherNet)) {
        out.push({
          ref: c.part.ref,
          signalNet: net,
          signalPin: c.pin.number,
          gndNet: otherNet,
          gndPin: otherPin.number,
          isToroid: isToroidPart(c.part, toroidThreshold),
        });
      }
    }
    return out.sort((a, b) => a.ref.localeCompare(b.ref, undefined, { numeric: true }));
  };

  const getSeriesNeighbors = (net: string, blockedRefs: Set<string>): Array<{ nextNet: string; part: PlacerPart; entryPin: PlacerPin; exitPin: PlacerPin }> => {
    const out: Array<{ nextNet: string; part: PlacerPart; entryPin: PlacerPin; exitPin: PlacerPin }> = [];
    for (const c of netContacts.get(net) ?? []) {
      const nr = normalizeRef(c.part.ref);
      if (blockedRefs.has(nr) || !twoPinPassives.has(nr)) continue;
      const otherPin = c.part.pins.find((p) => p !== c.pin);
      if (!otherPin) continue;
      const nextNet = normalizeNet(otherPin.net);
      if (!nextNet || nextNet === net || isGroundNet(nextNet) || isPowerRailNet(nextNet)) continue;
      out.push({ nextNet, part: c.part, entryPin: c.pin, exitPin: otherPin });
    }
    return out;
  };

  // BFS from startNet across 2-pin signal passives to reach any target net / target device
  const findSignalNodePath = (
    startNet: string,
    isGoalNet: (net: string) => boolean,
    excludeDeviceNormRef?: string,
  ): string[] | null => {
    const visited = new Set<string>([startNet]);
    const queue: Array<{ net: string; path: string[] }> = [{ net: startNet, path: [startNet] }];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      if (cur.path.length > 1 && isGoalNet(cur.net)) {
        return cur.path;
      }
      // Do not traverse THROUGH another multi-pin device
      if (cur.path.length > 1) {
        const hitsOtherMulti = (netContacts.get(cur.net) ?? []).some(
          (c) => c.part.pins.length >= 3 && normalizeRef(c.part.ref) !== excludeDeviceNormRef,
        );
        if (hitsOtherMulti) continue;
      }
      for (const edge of getSeriesNeighbors(cur.net, new Set())) {
        if (visited.has(edge.nextNet)) continue;
        visited.add(edge.nextNet);
        queue.push({ net: edge.nextNet, path: [...cur.path, edge.nextNet] });
      }
    }
    return null;
  };

  // Build channel from an ordered signal net path
  const buildChannelFromPath = (
    channelId: string,
    netPath: string[],
    usedRefs: Set<string>,
    endpoints: { startRef?: string; startPin?: string; endRef?: string; endPin?: string },
  ): ExtractedChannel => {
    const stages: ChannelNodeStage[] = [];
    const seriesRefs: string[] = [];
    const shuntRefs: string[] = [];
    const toroidRefs: string[] = [];
    let maxPartDimMm = 0;

    for (let i = 0; i < netPath.length; i++) {
      const curNet = netPath[i];
      const shunts = getShuntsAtNet(curNet, usedRefs);
      for (const sh of shunts) {
        const nr = normalizeRef(sh.ref);
        usedRefs.add(nr);
        shuntRefs.push(sh.ref);
        const p = activeParts.get(nr)!;
        maxPartDimMm = Math.max(maxPartDimMm, p.widthMm, p.heightMm, p.diameterMm ?? 0);
        if (sh.isToroid) toroidRefs.push(sh.ref);
      }

      const seriesOut: SeriesElement[] = [];
      if (i + 1 < netPath.length) {
        const nextNet = netPath[i + 1];
        const stepPassives = getSeriesNeighbors(curNet, usedRefs)
          .filter((e) => e.nextNet === nextNet)
          .sort((a, b) => a.part.ref.localeCompare(b.part.ref, undefined, { numeric: true }));
        for (const sp of stepPassives) {
          const nr = normalizeRef(sp.part.ref);
          if (usedRefs.has(nr)) continue;
          usedRefs.add(nr);
          const isTor = isToroidPart(sp.part, toroidThreshold);
          seriesOut.push({
            ref: sp.part.ref,
            entryNet: curNet,
            exitNet: nextNet,
            entryPin: sp.entryPin.number,
            exitPin: sp.exitPin.number,
            isToroid: isTor,
          });
          seriesRefs.push(sp.part.ref);
          maxPartDimMm = Math.max(maxPartDimMm, sp.part.widthMm, sp.part.heightMm, sp.part.diameterMm ?? 0);
          if (isTor) toroidRefs.push(sp.part.ref);
        }
      }

      stages.push({ net: curNet, shunts, seriesOut });
    }

    const allRefs = [...seriesRefs, ...shuntRefs];
    const packageGroup: PackageGroup =
      toroidRefs.length > 0 || maxPartDimMm >= toroidThreshold
        ? 'large_magnetic'
        : 'smd_compact';

    return {
      channelId,
      ...(endpoints.startRef ? { startRef: endpoints.startRef } : {}),
      ...(endpoints.startPin ? { startPin: endpoints.startPin } : {}),
      startNet: netPath[0],
      ...(endpoints.endRef ? { endRef: endpoints.endRef } : {}),
      ...(endpoints.endPin ? { endPin: endpoints.endPin } : {}),
      endNet: netPath[netPath.length - 1],
      stages,
      seriesRefs,
      shuntRefs,
      allRefs,
      toroidRefs,
      packageGroup,
      maxPartDimMm: round3(maxPartDimMm),
    };
  };

  // Detect dual spine devices (e.g. U9 input switch + U10 output switch)
  let inputDevice: PlacerPart | undefined;
  let outputDevice: PlacerPart | undefined;

  if (multiPinDevices.length >= 2) {
    // Score candidate pairs by number of connecting passive channels
    let bestPair: { a: PlacerPart; b: PlacerPart; count: number } | undefined;
    for (let i = 0; i < multiPinDevices.length; i++) {
      for (let j = i + 1; j < multiPinDevices.length; j++) {
        const a = multiPinDevices[i];
        const b = multiPinDevices[j];
        const bNorm = normalizeRef(b.ref);
        const aNorm = normalizeRef(a.ref);
        const bNets = new Set(
          b.pins
            .map((p) => normalizeNet(p.net))
            .filter((n) => n && !isGroundNet(n) && !isPowerRailNet(n) && !controlNets.has(n)),
        );
        let count = 0;
        const seenStart = new Set<string>();
        for (const pin of a.pins) {
          const n = normalizeNet(pin.net);
          if (!n || seenStart.has(n) || isGroundNet(n) || isPowerRailNet(n) || controlNets.has(n) || inNets.has(n) || outNets.has(n)) {
            continue;
          }
          seenStart.add(n);
          const path = findSignalNodePath(n, (cand) => bNets.has(cand), aNorm);
          if (path && (netContacts.get(path[path.length - 1]) ?? []).some((c) => normalizeRef(c.part.ref) === bNorm)) {
            count++;
          }
        }
        if (count > 0 && (!bestPair || count > bestPair.count)) {
          bestPair = { a, b, count };
        }
      }
    }

    if (bestPair) {
      const aHasIn = bestPair.a.pins.some((p) => inNets.has(normalizeNet(p.net)));
      const bHasIn = bestPair.b.pins.some((p) => inNets.has(normalizeNet(p.net)));
      const aHasOut = bestPair.a.pins.some((p) => outNets.has(normalizeNet(p.net)));
      const bHasOut = bestPair.b.pins.some((p) => outNets.has(normalizeNet(p.net)));
      if ((bHasIn && !aHasIn) || (aHasOut && !bHasOut)) {
        inputDevice = bestPair.b;
        outputDevice = bestPair.a;
      } else {
        inputDevice = bestPair.a;
        outputDevice = bestPair.b;
      }
    }
  }

  const usedRefs = new Set<string>();
  const channels: ExtractedChannel[] = [];
  let chIndex = 1;

  if (inputDevice && outputDevice) {
    const inNorm = normalizeRef(inputDevice.ref);
    const outNorm = normalizeRef(outputDevice.ref);
    usedRefs.add(inNorm);
    usedRefs.add(outNorm);

    const outPinByNet = new Map<string, PlacerPin>();
    for (const p of outputDevice.pins) {
      const n = normalizeNet(p.net);
      if (!n || isGroundNet(n) || isPowerRailNet(n) || controlNets.has(n) || inNets.has(n) || outNets.has(n)) {
        continue;
      }
      if (!outPinByNet.has(n)) outPinByNet.set(n, p);
    }

    const sortedInPins = [...inputDevice.pins].sort(
      (a, b) => Number(a.number) - Number(b.number) || a.number.localeCompare(b.number),
    );
    const visitedStartNets = new Set<string>();

    for (const startPin of sortedInPins) {
      const startNet = normalizeNet(startPin.net);
      if (
        !startNet ||
        visitedStartNets.has(startNet) ||
        isGroundNet(startNet) ||
        isPowerRailNet(startNet) ||
        controlNets.has(startNet) ||
        inNets.has(startNet) ||
        outNets.has(startNet)
      ) {
        continue;
      }
      visitedStartNets.add(startNet);
      const path = findSignalNodePath(startNet, (cand) => outPinByNet.has(cand), inNorm);
      if (!path) continue;
      const endNet = path[path.length - 1];
      const endPin = outPinByNet.get(endNet);
      if (!endPin) continue;

      const label = startPin.name ? `ch_${startPin.name}` : `ch_${chIndex}`;
      chIndex++;
      channels.push(
        buildChannelFromPath(label, path, usedRefs, {
          startRef: inputDevice.ref,
          startPin: startPin.number,
          endRef: outputDevice.ref,
          endPin: endPin.number,
        }),
      );
    }
  } else {
    // Standalone passive chain(s) directly between boundary ports (no dual switch spine)
    const startNets = [...inNets];
    const endNetSet = new Set<string>(outNets);
    for (const sNet of startNets) {
      const path = findSignalNodePath(sNet, (cand) => endNetSet.has(cand));
      if (!path) continue;
      channels.push(buildChannelFromPath(`ch_${chIndex++}`, path, usedRefs, {}));
    }
  }

  // Extract IC power pockets (e.g. A5V -> FB1 -> U9_VCC -> (C72||AGND) -> U9.VCC)
  const powerPockets: PowerPocketSpec[] = [];
  for (const dev of multiPinDevices) {
    for (const pin of dev.pins) {
      const net = normalizeNet(pin.net);
      if (!net || isGroundNet(net)) continue;
      const pinIsPower =
        isPowerRailNet(net) ||
        /^(?:vcc|vdd|avdd|avcc|pwr)/i.test(pin.name ?? '') ||
        /_vcc$|_vdd$/i.test(net);
      if (!pinIsPower) continue;

      const seriesRefs: string[] = [];
      const decouplingCapRefs: string[] = [];
      let railNet: string | undefined = isPowerRailNet(net) ? net : undefined;

      for (const c of netContacts.get(net) ?? []) {
        const nr = normalizeRef(c.part.ref);
        if (usedRefs.has(nr) || !twoPinPassives.has(nr)) continue;
        const otherPin = c.part.pins.find((p) => p !== c.pin);
        if (!otherPin) continue;
        const otherNet = normalizeNet(otherPin.net);
        if (isGroundNet(otherNet)) {
          decouplingCapRefs.push(c.part.ref);
          usedRefs.add(nr);
        } else if (isPowerRailNet(otherNet)) {
          seriesRefs.push(c.part.ref);
          railNet = otherNet;
          usedRefs.add(nr);
        }
      }

      if (seriesRefs.length > 0 || decouplingCapRefs.length > 0) {
        powerPockets.push({
          targetIcRef: dev.ref,
          vccPin: pin.number,
          localPowerNet: net,
          ...(railNet ? { railNet } : {}),
          seriesRefs,
          decouplingCapRefs,
          allRefs: [...seriesRefs, ...decouplingCapRefs],
        });
      }
    }
  }

  const unassignedActiveRefs: string[] = [];
  for (const [nr, part] of activeParts.entries()) {
    if (!usedRefs.has(nr)) {
      unassignedActiveRefs.push(part.ref);
    }
  }

  return {
    moduleId: workOrder.moduleId,
    dnpPolicy,
    excludedDnpRefs,
    compatibleDnpBindings,
    ...(inputDevice ? { inputDeviceRef: inputDevice.ref } : {}),
    ...(outputDevice ? { outputDeviceRef: outputDevice.ref } : {}),
    inEdge,
    outEdge,
    channels,
    channelGroups: {
      largeMagnetic: channels.filter((c) => c.packageGroup === 'large_magnetic'),
      smdCompact: channels.filter((c) => c.packageGroup === 'smd_compact'),
    },
    powerPockets,
    unassignedActiveRefs,
  };
}

// ============================================================================
// Step 2: Spine Pose Solver (Zero-Crossing + Max Input<->Output Port Isolation)
// ============================================================================

interface EvaluatedSpinePose {
  rotIn: RotationDeg;
  rotOut: RotationDeg;
  crossSpineCount: number;
  intraWingCrossings: number;
  totalCrossings: number;
  axialPinPenalty: number;
  wingGroupMixedCount: number;
  portIsolationExtensionMm: number;
  largeWingMatchBonus: number;
  leftChannels: Array<{ channel: ExtractedChannel; startFlow: number; endFlow: number }>;
  rightChannels: Array<{ channel: ExtractedChannel; startFlow: number; endFlow: number }>;
}

function countIntraWingCrossings(
  wingChannels: Array<{ startFlow: number; endFlow: number }>,
): number {
  let crossings = 0;
  for (let i = 0; i < wingChannels.length; i++) {
    for (let j = i + 1; j < wingChannels.length; j++) {
      const dfStart = wingChannels[i].startFlow - wingChannels[j].startFlow;
      const dfEnd = wingChannels[i].endFlow - wingChannels[j].endFlow;
      // On one wing with switchA upstream of switchB, nested U-channels MUST have
      // reversed flow-order between switchA and switchB: dfStart * dfEnd < 0 => 0 crossings.
      // Same flow-order (dfStart * dfEnd > 0) forces a topological crossing by Jordan Curve Theorem.
      if (dfStart * dfEnd > EPS) {
        crossings++;
      }
    }
  }
  return crossings;
}

function solveDualSwitchSpinePose(
  inputDevice: PlacerPart,
  outputDevice: PlacerPart,
  channels: ReadonlyArray<ExtractedChannel>,
  inNets: Set<string>,
  outNets: Set<string>,
  frame: FlowFrame,
  largeWingPreference: 'left' | 'right' | 'auto',
): { best: SpinePoseSolution; bestEval: EvaluatedSpinePose; maxIsolationExtensionMm: number } {
  const inPinMap = new Map(inputDevice.pins.map((p) => [p.number, p]));
  const outPinMap = new Map(outputDevice.pins.map((p) => [p.number, p]));

  const inCommonPins = inputDevice.pins.filter((p) => inNets.has(normalizeNet(p.net)));
  const outCommonPins = outputDevice.pins.filter((p) => outNets.has(normalizeNet(p.net)));

  const evals: EvaluatedSpinePose[] = [];
  const inRotCandidates: ReadonlyArray<RotationDeg> = inputDevice.fixed
    ? [((inputDevice.rotationDeg ?? 0) as RotationDeg)]
    : ALL_ROTATIONS;
  const outRotCandidates: ReadonlyArray<RotationDeg> = outputDevice.fixed
    ? [((outputDevice.rotationDeg ?? 0) as RotationDeg)]
    : ALL_ROTATIONS;

  for (const rotIn of inRotCandidates) {
    for (const rotOut of outRotCandidates) {
      let crossSpineCount = 0;
      let axialPinPenalty = 0;
      const leftChannels: EvaluatedSpinePose['leftChannels'] = [];
      const rightChannels: EvaluatedSpinePose['rightChannels'] = [];

      for (const ch of channels) {
        const sPin = ch.startPin ? inPinMap.get(ch.startPin) : undefined;
        const ePin = ch.endPin ? outPinMap.get(ch.endPin) : undefined;
        if (!sPin || !ePin) continue;

        const sOff = rotateOffset(sPin.dxMm, sPin.dyMm, rotIn);
        const eOff = rotateOffset(ePin.dxMm, ePin.dyMm, rotOut);
        const sLat = dot(sOff, frame.uRight);
        const eLat = dot(eOff, frame.uRight);
        const sFlow = dot(sOff, frame.uFlow);
        const eFlow = dot(eOff, frame.uFlow);

        if (Math.abs(sLat) <= 0.25 || Math.abs(eLat) <= 0.25) {
          // Pin sits along the flow axis rather than exiting laterally to a wing
          axialPinPenalty++;
        }

        if (sLat < -0.25 && eLat < -0.25) {
          leftChannels.push({ channel: ch, startFlow: sFlow, endFlow: eFlow });
        } else if (sLat > 0.25 && eLat > 0.25) {
          rightChannels.push({ channel: ch, startFlow: sFlow, endFlow: eFlow });
        } else if (sLat * eLat < -0.0625) {
          crossSpineCount++;
          // Assign provisionally by start pin side for fallback accounting
          if (sLat < 0) leftChannels.push({ channel: ch, startFlow: sFlow, endFlow: eFlow });
          else rightChannels.push({ channel: ch, startFlow: sFlow, endFlow: eFlow });
        } else {
          // Degenerate/axial case: split cleanly
          if (sLat + eLat <= 0) leftChannels.push({ channel: ch, startFlow: sFlow, endFlow: eFlow });
          else rightChannels.push({ channel: ch, startFlow: sFlow, endFlow: eFlow });
        }
      }

      const intraWingCrossings =
        countIntraWingCrossings(leftChannels) + countIntraWingCrossings(rightChannels);
      const totalCrossings = crossSpineCount + intraWingCrossings;

      // Check wing purity between large_magnetic and smd_compact groups
      const leftGroups = new Set(leftChannels.map((c) => c.channel.packageGroup));
      const rightGroups = new Set(rightChannels.map((c) => c.channel.packageGroup));
      const wingGroupMixedCount =
        (leftGroups.size > 1 ? 1 : 0) + (rightGroups.size > 1 ? 1 : 0);

      // Compute input<->output port isolation extension along flow axis
      // Distance = spineCenterSep + (outCommonFlow - inCommonFlow)
      let inCommonFlow = 0;
      if (inCommonPins.length > 0) {
        inCommonFlow =
          inCommonPins.reduce(
            (acc, p) => acc + dot(rotateOffset(p.dxMm, p.dyMm, rotIn), frame.uFlow),
            0,
          ) / inCommonPins.length;
      }
      let outCommonFlow = 0;
      if (outCommonPins.length > 0) {
        outCommonFlow =
          outCommonPins.reduce(
            (acc, p) => acc + dot(rotateOffset(p.dxMm, p.dyMm, rotOut), frame.uFlow),
            0,
          ) / outCommonPins.length;
      }
      const portIsolationExtensionMm = round3(outCommonFlow - inCommonFlow);

      let largeWingMatchBonus = 0;
      if (largeWingPreference === 'left') {
        const leftHasLarge = leftChannels.some((c) => c.channel.packageGroup === 'large_magnetic');
        const rightHasLarge = rightChannels.some((c) => c.channel.packageGroup === 'large_magnetic');
        if (leftHasLarge && !rightHasLarge) largeWingMatchBonus = 1;
      } else if (largeWingPreference === 'right') {
        const rightHasLarge = rightChannels.some((c) => c.channel.packageGroup === 'large_magnetic');
        const leftHasLarge = leftChannels.some((c) => c.channel.packageGroup === 'large_magnetic');
        if (rightHasLarge && !leftHasLarge) largeWingMatchBonus = 1;
      }

      evals.push({
        rotIn,
        rotOut,
        crossSpineCount,
        intraWingCrossings,
        totalCrossings,
        axialPinPenalty,
        wingGroupMixedCount,
        portIsolationExtensionMm,
        largeWingMatchBonus,
        leftChannels,
        rightChannels,
      });
    }
  }

  const maxIsolationExtensionMm = Math.max(...evals.map((e) => e.portIsolationExtensionMm));

  evals.sort((a, b) => {
    if (a.totalCrossings !== b.totalCrossings) return a.totalCrossings - b.totalCrossings;
    if (a.axialPinPenalty !== b.axialPinPenalty) return a.axialPinPenalty - b.axialPinPenalty;
    if (a.wingGroupMixedCount !== b.wingGroupMixedCount) return a.wingGroupMixedCount - b.wingGroupMixedCount;
    if (Math.abs(a.portIsolationExtensionMm - b.portIsolationExtensionMm) > 1e-3) {
      return b.portIsolationExtensionMm - a.portIsolationExtensionMm;
    }
    if (a.largeWingMatchBonus !== b.largeWingMatchBonus) {
      return b.largeWingMatchBonus - a.largeWingMatchBonus;
    }
    if (a.rotIn !== b.rotIn) return a.rotIn - b.rotIn;
    return a.rotOut - b.rotOut;
  });

  const bestEval = evals[0];

  // Sort each wing's channels from INNERMOST (closest to center spine) to OUTERMOST!
  // Innermost channel has the LARGEST startFlow (closest to mid-spine on inputDevice)
  // and SMALLEST endFlow (closest to mid-spine on outputDevice).
  const sortInnerToOuter = (
    list: EvaluatedSpinePose['leftChannels'],
  ) =>
    list.sort((a, b) => {
      const spanA = a.endFlow - a.startFlow;
      const spanB = b.endFlow - b.startFlow;
      if (Math.abs(a.startFlow - b.startFlow) > 1e-4) {
        return b.startFlow - a.startFlow; // larger startFlow = closer to center = inner lane!
      }
      if (Math.abs(a.endFlow - b.endFlow) > 1e-4) {
        return a.endFlow - b.endFlow; // smaller endFlow = closer to center = inner lane!
      }
      return spanA - spanB;
    });

  sortInnerToOuter(bestEval.leftChannels);
  sortInnerToOuter(bestEval.rightChannels);

  return {
    best: {
      inputDeviceRef: inputDevice.ref,
      outputDeviceRef: outputDevice.ref,
      inputRotationDeg: bestEval.rotIn,
      outputRotationDeg: bestEval.rotOut,
      topologicalCrossings: bestEval.totalCrossings,
      crossSpineCount: bestEval.crossSpineCount,
      intraWingCrossings: bestEval.intraWingCrossings,
      wingGroupMixedCount: bestEval.wingGroupMixedCount,
      portIsolationExtensionMm: bestEval.portIsolationExtensionMm,
      leftWingChannels: bestEval.leftChannels.map((c) => c.channel.channelId),
      rightWingChannels: bestEval.rightChannels.map((c) => c.channel.channelId),
    },
    bestEval,
    maxIsolationExtensionMm,
  };
}

// ============================================================================
// Step 3: Per-Channel Straight-Through Layout & Orthogonal Toroid Engine
// ============================================================================

function choosePinAlignedRotation(
  part: PlacerPart,
  fromPinNum: string,
  toPinNum: string,
  targetVec: Vec2,
  allowedRotations: readonly RotationDeg[],
): RotationDeg {
  const pFrom = part.pins.find((p) => p.number === fromPinNum);
  const pTo = part.pins.find((p) => p.number === toPinNum);
  if (!pFrom || !pTo) return allowedRotations[0];

  const perp: Vec2 = { x: -targetVec.y, y: targetVec.x };
  let bestRot = allowedRotations[0];
  let bestScore = -Infinity;

  for (const rot of allowedRotations) {
    const a = rotateOffset(pFrom.dxMm, pFrom.dyMm, rot);
    const b = rotateOffset(pTo.dxMm, pTo.dyMm, rot);
    const v: Vec2 = { x: b.x - a.x, y: b.y - a.y };
    const score = dot(v, targetVec) - 0.15 * Math.abs(dot(v, perp));
    if (score > bestScore + EPS) {
      bestScore = score;
      bestRot = rot;
    }
  }
  return bestRot;
}

interface LaneItemSpec {
  part: PlacerPart;
  rot: RotationDeg;
  role: 'series' | 'shunt';
  isToroid: boolean;
  /** Offset from lane trunk centerline along outward direction (always >= 0 for outward side). */
  outwardCenterOffsetMm: number;
  /** Flow position relative to lane start (0 = top edge of first item). */
  relFlowCenterMm: number;
  flowExtentMm: number;
  latExtentMm: number;
  toroidStageIndex?: number;
}

interface CompiledLane {
  channel: ExtractedChannel;
  wing: WingSide;
  laneIndex: number;
  outwardSign: number; // -1 for left wing (-uRight), +1 for right wing (+uRight)
  items: LaneItemSpec[];
  totalFlowMm: number;
  inwardHalfMm: number;
  outwardHalfMm: number;
  hasToroid: boolean;
  startPinFlowOffset?: number;
  endPinFlowOffset?: number;
}

function compileChannelLane(
  channel: ExtractedChannel,
  wing: WingSide,
  laneIndex: number,
  partByNormRef: Map<string, PlacerPart>,
  frame: FlowFrame,
  cfg: {
    gridMm: number;
    minClearanceMm: number;
    minToroidClearanceMm: number;
    shuntTrunkOffsetMm: number;
  },
  pinOffsets?: { startFlow: number; endFlow: number },
): CompiledLane {
  // Outward direction: away from spine centerline
  // Left wing is at negative lat (-uRight) -> outwardSign = -1
  // Right wing is at positive lat (+uRight) -> outwardSign = +1
  // Standalone center channels -> shunt outward toward +uRight (+1)
  const outwardSign = wing === 'left' ? -1 : 1;
  const uOutward: Vec2 = {
    x: frame.uRight.x * outwardSign,
    y: frame.uRight.y * outwardSign,
  };

  // Pre-scan max SMD shunt lateral extent so ALL shunt-to-GND caps align flush on the outer GND rail!
  let maxSmdShuntLatMm = 0;
  for (const st of channel.stages) {
    for (const sh of st.shunts) {
      if (sh.isToroid) continue;
      const p = partByNormRef.get(normalizeRef(sh.ref));
      if (!p) continue;
      const rot = choosePinAlignedRotation(p, sh.signalPin, sh.gndPin, uOutward, ALL_ROTATIONS);
      const ext = partExtentsInFrame(p, rot, frame);
      maxSmdShuntLatMm = Math.max(maxSmdShuntLatMm, ext.latMm);
    }
  }

  // Reserve a clean straight signal trunk corridor width based on inline non-toroid passives
  let maxInlineSmdHalfLat = 0;
  for (const st of channel.stages) {
    for (const se of st.seriesOut) {
      if (se.isToroid) continue;
      const p = partByNormRef.get(normalizeRef(se.ref));
      if (!p) continue;
      const rot = choosePinAlignedRotation(p, se.entryPin, se.exitPin, frame.uFlow, ALL_ROTATIONS);
      const ext = partExtentsInFrame(p, rot, frame);
      maxInlineSmdHalfLat = Math.max(maxInlineSmdHalfLat, ext.latMm / 2);
    }
  }

  // Outward GND rail position for all SMD shunt caps (flush-aligned, never blocking signal line)
  const smdShuntInnerEdge = Math.max(0.35, maxInlineSmdHalfLat * 0.6) + cfg.shuntTrunkOffsetMm;
  const smdShuntOuterGndEdge = smdShuntInnerEdge + maxSmdShuntLatMm;

  const items: LaneItemSpec[] = [];
  let flowCursor = 0;
  let lastToroidEndFlow = -Infinity;
  let prevWasToroid = false;
  let toroidStageIdx = 0;
  let inwardHalfMm = 0.5;
  let outwardHalfMm = 0.5;

  const addItem = (
    part: PlacerPart,
    rot: RotationDeg,
    role: 'series' | 'shunt',
    isToroid: boolean,
    outwardCenterOffsetMm: number,
    torIdx?: number,
  ) => {
    const ext = partExtentsInFrame(part, rot, frame);
    if (items.length > 0) {
      const gap =
        isToroid && prevWasToroid
          ? cfg.minToroidClearanceMm
          : isToroid || prevWasToroid
            ? Math.max(cfg.minClearanceMm, 1.0)
            : cfg.minClearanceMm;
      flowCursor += gap + cfg.gridMm;
    }
    if (isToroid && lastToroidEndFlow > -Infinity) {
      // Strictly guarantee >= minToroidClearanceMm between ANY two toroids in the same lane,
      // even when small SMD caps sit between them!
      flowCursor = Math.max(flowCursor, lastToroidEndFlow + cfg.minToroidClearanceMm + cfg.gridMm);
    }

    const relFlowCenterMm = snapUpToGrid(flowCursor + ext.flowMm / 2, cfg.gridMm);
    flowCursor = relFlowCenterMm + ext.flowMm / 2;
    if (isToroid) {
      lastToroidEndFlow = flowCursor;
    }
    prevWasToroid = isToroid;

    const inwardReach = Math.max(0, ext.latMm / 2 - outwardCenterOffsetMm);
    const outwardReach = outwardCenterOffsetMm + ext.latMm / 2;
    inwardHalfMm = Math.max(inwardHalfMm, inwardReach);
    outwardHalfMm = Math.max(outwardHalfMm, outwardReach);

    items.push({
      part,
      rot,
      role,
      isToroid,
      outwardCenterOffsetMm,
      relFlowCenterMm,
      flowExtentMm: ext.flowMm,
      latExtentMm: ext.latMm,
      ...(torIdx !== undefined ? { toroidStageIndex: torIdx } : {}),
    });
  };

  for (const stage of channel.stages) {
    // 1. Place shunt-to-GND elements at this node
    for (const sh of stage.shunts) {
      const part = partByNormRef.get(normalizeRef(sh.ref));
      if (!part) continue;

      if (sh.isToroid) {
        const parity = (laneIndex + toroidStageIdx) % 2;
        const allowed: readonly RotationDeg[] = parity === 0 ? [0, 180] : [90, 270];
        const rot = choosePinAlignedRotation(part, sh.signalPin, sh.gndPin, uOutward, allowed);
        addItem(part, rot, 'shunt', true, 0, toroidStageIdx);
        toroidStageIdx++;
      } else {
        const rot = choosePinAlignedRotation(part, sh.signalPin, sh.gndPin, uOutward, ALL_ROTATIONS);
        const ext = partExtentsInFrame(part, rot, frame);
        // Align outer GND edge flush across all SMD shunt caps in the channel!
        const centerOutward = smdShuntOuterGndEdge - ext.latMm / 2;
        addItem(part, rot, 'shunt', false, centerOutward);
      }
    }

    // 2. Place series element(s) leaving this node toward the next node
    if (stage.seriesOut.length === 1) {
      const se = stage.seriesOut[0];
      const part = partByNormRef.get(normalizeRef(se.ref));
      if (!part) continue;
      if (se.isToroid) {
        const parity = (laneIndex + toroidStageIdx) % 2;
        const allowed: readonly RotationDeg[] = parity === 0 ? [0, 180] : [90, 270];
        const rot = choosePinAlignedRotation(part, se.entryPin, se.exitPin, frame.uFlow, allowed);
        addItem(part, rot, 'series', true, 0, toroidStageIdx);
        toroidStageIdx++;
      } else {
        const rot = choosePinAlignedRotation(part, se.entryPin, se.exitPin, frame.uFlow, ALL_ROTATIONS);
        addItem(part, rot, 'series', false, 0);
      }
    } else if (stage.seriesOut.length > 1) {
      // Parallel resonant tank (e.g. L || C in series): place side-by-side at the same flow slice
      let sliceFlowMax = 0;
      const prepared: Array<{
        part: PlacerPart;
        rot: RotationDeg;
        isToroid: boolean;
        ext: { flowMm: number; latMm: number };
        torIdx?: number;
      }> = [];

      // Place largest/toroid element on trunk first, companions stepped outward
      const ordered = [...stage.seriesOut].sort((a, b) => Number(b.isToroid) - Number(a.isToroid));
      for (const se of ordered) {
        const part = partByNormRef.get(normalizeRef(se.ref));
        if (!part) continue;
        let rot: RotationDeg;
        let torIdx: number | undefined;
        if (se.isToroid) {
          const parity = (laneIndex + toroidStageIdx) % 2;
          const allowed: readonly RotationDeg[] = parity === 0 ? [0, 180] : [90, 270];
          rot = choosePinAlignedRotation(part, se.entryPin, se.exitPin, frame.uFlow, allowed);
          torIdx = toroidStageIdx++;
        } else {
          rot = choosePinAlignedRotation(part, se.entryPin, se.exitPin, frame.uFlow, ALL_ROTATIONS);
        }
        const ext = partExtentsInFrame(part, rot, frame);
        sliceFlowMax = Math.max(sliceFlowMax, ext.flowMm);
        prepared.push({ part, rot, isToroid: se.isToroid, ext, torIdx });
      }

      const anyToroid = prepared.some((p) => p.isToroid);
      if (items.length > 0) {
        const gap =
          anyToroid && prevWasToroid
            ? cfg.minToroidClearanceMm
            : anyToroid || prevWasToroid
              ? Math.max(cfg.minClearanceMm, 1.0)
              : cfg.minClearanceMm;
        flowCursor += gap + cfg.gridMm;
      }
      if (anyToroid && lastToroidEndFlow > -Infinity) {
        flowCursor = Math.max(flowCursor, lastToroidEndFlow + cfg.minToroidClearanceMm + cfg.gridMm);
      }

      const sliceCenter = snapUpToGrid(flowCursor + sliceFlowMax / 2, cfg.gridMm);
      let lateralEdge = 0;
      for (let k = 0; k < prepared.length; k++) {
        const item = prepared[k];
        let outOffset = 0;
        if (k === 0) {
          outOffset = 0;
          lateralEdge = item.ext.latMm / 2;
        } else {
          const latGap = item.isToroid || prepared[k - 1].isToroid ? cfg.minToroidClearanceMm : cfg.minClearanceMm;
          outOffset = snapUpToGrid(lateralEdge + latGap + cfg.gridMm + item.ext.latMm / 2, cfg.gridMm);
          lateralEdge = outOffset + item.ext.latMm / 2;
        }
        inwardHalfMm = Math.max(inwardHalfMm, Math.max(0, item.ext.latMm / 2 - outOffset));
        outwardHalfMm = Math.max(outwardHalfMm, outOffset + item.ext.latMm / 2);
        items.push({
          part: item.part,
          rot: item.rot,
          role: 'series',
          isToroid: item.isToroid,
          outwardCenterOffsetMm: outOffset,
          relFlowCenterMm: sliceCenter,
          flowExtentMm: item.ext.flowMm,
          latExtentMm: item.ext.latMm,
          ...(item.torIdx !== undefined ? { toroidStageIndex: item.torIdx } : {}),
        });
      }

      flowCursor = sliceCenter + sliceFlowMax / 2;
      if (anyToroid) lastToroidEndFlow = flowCursor;
      prevWasToroid = anyToroid;
    }
  }

  return {
    channel,
    wing,
    laneIndex,
    outwardSign,
    items,
    totalFlowMm: cleanMm(flowCursor),
    inwardHalfMm: cleanMm(inwardHalfMm),
    outwardHalfMm: cleanMm(outwardHalfMm),
    hasToroid: toroidStageIdx > 0,
    ...(pinOffsets ? { startPinFlowOffset: pinOffsets.startFlow, endPinFlowOffset: pinOffsets.endFlow } : {}),
  };
}

// ============================================================================
// Step 4: Main 2B Passive Array Layout Engine
// ============================================================================

/**
 * Deterministic 2B Signal-Flow Series Chain & Multi-Channel Parallel Array Placer.
 *
 * Guarantees:
 * - Zero DNP interference (filters DNP refs; optional compatible pad overlay).
 * - Automatic dual-switch spine pose optimization (0 channel crossings + max input<->output port isolation).
 * - Straight-through intra-channel series alignment + outward-aligned shunt GND pads.
 * - Mandatory 90° orthogonal alternation & >= minToroidClearanceMm (default 3.0 mm) magnetic spacing for toroids.
 * - Hard `workOrder.regionBox` containment (honestly reports `ok: false` + exact requiredWidthMm/requiredHeightMm if undersized).
 * - Built-in zero-tolerance AABB collision check + exact geometric crossing audit.
 */
export function planPassiveArrayLayout(
  rawWorkOrder: ModuleWorkOrder,
  parts: ReadonlyArray<PlacerPart>,
  nets: ReadonlyArray<PlacerNet> = [],
  options: PassiveArrayLayoutOptions = {},
): PassiveArrayLayoutResult {
  const rawBox = (rawWorkOrder as unknown as { regionBox?: AnyRegionBoxInput })?.regionBox;
  const workOrder: ModuleWorkOrder = {
    ...coerceMacroWorkOrder(rawWorkOrder as unknown as Record<string, unknown>),
    regionBox: normalizeRegionBoxMm(rawBox),
  };
  const gridMm = options.gridMm ?? 0.05;
  const minClearanceMm = options.minClearanceMm ?? 0.6;
  const minToroidClearanceMm = options.minToroidClearanceMm ?? 3.0;
  const toroidPhysicalNeighborThresholdMm =
    options.toroidPhysicalNeighborThresholdMm ?? minToroidClearanceMm * 2.0;
  const edgeMarginMm = options.edgeMarginMm ?? 0.8;
  const spineLaneGapMm = options.spineLaneGapMm ?? 1.8;
  const largeWingPreference = options.largeWingPreference ?? 'left';
  const shuntTrunkOffsetMm = options.shuntTrunkOffsetMm ?? 0.4;

  const { mergedParts, conflicts: pinNetConflicts } = mergeAndVerifyPartNets(parts, nets);
  const extracted = extractPassiveChannels(workOrder, mergedParts, [], options);
  const regionBox = workOrder.regionBox;

  // P1-07: Strictly compute expected active refs, duplicate refs, and supplied active refs!
  const orderDnpSet = new Set((workOrder.dnpRefs ?? []).map(normalizeRef).filter(Boolean));
  const expectedActiveNormRefs: string[] = [];
  const expectedDisplayByNorm = new Map<string, string>();
  const duplicateRefs: string[] = [];
  const seenOrderRefs = new Set<string>();
  for (const rawRef of workOrder.refs ?? []) {
    const nr = normalizeRef(rawRef);
    if (!nr) continue;
    if (seenOrderRefs.has(nr)) {
      if (!duplicateRefs.includes(rawRef.trim())) duplicateRefs.push(rawRef.trim());
      continue;
    }
    seenOrderRefs.add(nr);
    if (!orderDnpSet.has(nr)) {
      expectedActiveNormRefs.push(nr);
      expectedDisplayByNorm.set(nr, rawRef.trim());
    }
  }

  const emptyMetrics: PassiveArrayLayoutMetrics = {
    expectedActiveCount: expectedActiveNormRefs.length,
    suppliedActiveCount: 0,
    placedActiveCount: 0,
    activeCoverageRatio: 0,
    excludedDnpCount: extracted.excludedDnpRefs.length,
    compatibleDnpOverlayCount: 0,
    channelCount: extracted.channels.length,
    largeMagneticChannelCount: extracted.channelGroups.largeMagnetic.length,
    smdCompactChannelCount: extracted.channelGroups.smdCompact.length,
    crossingCount: 0,
    topologicalCrossings: 0,
    collisionCount: 0,
    clearanceViolationCount: 0,
    outOfBoundsCount: 0,
    toroidCount: 0,
    toroidOrthogonalAllPass: true,
    minToroidEdgeGapMm: null,
    portIsolationMm: null,
    maxAchievablePortIsolationMm: null,
    seriesPadReversals: 0,
    shuntGndOutwardAligned: true,
    occupiedBounds: null,
    occupiedWidthMm: 0,
    occupiedHeightMm: 0,
  };

  if (!isValidRegionBox(regionBox)) {
    return {
      ok: false,
      moduleId: workOrder.moduleId,
      failureCode: 'invalid_region_box',
      message: `模块 ${workOrder.moduleId} 的 regionBox 无效`,
      gridMm,
      regionBox,
      availableWidthMm: 0,
      availableHeightMm: 0,
      requiredWidthMm: 0,
      requiredHeightMm: 0,
      deficitWidthMm: 0,
      deficitHeightMm: 0,
      extracted,
      placements: [],
      compatibleDnpPlacements: [],
      channelRoutes: [],
      toroidAudit: [],
      collisions: [],
      outOfBoundsRefs: [],
      metrics: emptyMetrics,
    };
  }

  const availWidthMm = round3(regionWidthMm(regionBox));
  const availHeightMm = round3(regionHeightMm(regionBox));

  const failEarly = (
    failureCode: NonNullable<PassiveArrayLayoutResult['failureCode']>,
    message: string,
    extra: Partial<PassiveArrayLayoutResult> = {},
  ): PassiveArrayLayoutResult => ({
    ok: false,
    moduleId: workOrder.moduleId,
    failureCode,
    message,
    gridMm,
    regionBox,
    availableWidthMm: availWidthMm,
    availableHeightMm: availHeightMm,
    requiredWidthMm: 0,
    requiredHeightMm: 0,
    deficitWidthMm: 0,
    deficitHeightMm: 0,
    extracted,
    placements: [],
    compatibleDnpPlacements: [],
    channelRoutes: [],
    toroidAudit: [],
    collisions: [],
    outOfBoundsRefs: [],
    metrics: emptyMetrics,
    ...extra,
  });

  if (expectedActiveNormRefs.length === 0) {
    return failEarly(
      'empty_workorder_scope',
      `模块 ${workOrder.moduleId} 的 workOrder.refs 活跃白名单为空，拒绝放宽作用域排布`,
    );
  }

  const partByNormRef = new Map<string, PlacerPart>();
  const dnpPartByNormRef = new Map<string, PlacerPart>();
  const allowedRefs = new Set(expectedActiveNormRefs);
  const seenSuppliedParts = new Set<string>();

  for (const p of mergedParts) {
    const nr = normalizeRef(p?.ref ?? '');
    if (!nr) continue;
    if (seenSuppliedParts.has(nr)) {
      if (!duplicateRefs.includes(p.ref.trim())) duplicateRefs.push(p.ref.trim());
      continue;
    }
    seenSuppliedParts.add(nr);
    if (orderDnpSet.has(nr) || p.dnp === true || p.addIntoBom === false) {
      dnpPartByNormRef.set(nr, p);
    } else if (allowedRefs.has(nr)) {
      partByNormRef.set(nr, p);
    }
  }

  emptyMetrics.suppliedActiveCount = partByNormRef.size;

  if (duplicateRefs.length > 0) {
    return failEarly(
      'duplicate_ref',
      `模块 ${workOrder.moduleId} 存在重复位号: ${duplicateRefs.join(', ')}`,
      { duplicateRefs },
    );
  }

  if (pinNetConflicts.length > 0) {
    return failEarly(
      'netlist_mismatch',
      `模块 ${workOrder.moduleId} 器件引脚网络与外部网表存在 ${pinNetConflicts.length} 处冲突（如 ${pinNetConflicts[0].ref}.${pinNetConflicts[0].pin}: ${pinNetConflicts[0].partNet} vs ${pinNetConflicts[0].netlistNet}）`,
      { pinNetConflicts },
    );
  }

  // Compare expected active refs vs supplied active parts (P1-07: 6 expected vs 4 supplied MUST FAIL!)
  const missingExpectedRefs: string[] = [];
  for (const nr of expectedActiveNormRefs) {
    if (!partByNormRef.has(nr)) {
      // If supplied as DNP on board while listed in workOrder.refs, also report as missing active!
      missingExpectedRefs.push(expectedDisplayByNorm.get(nr) ?? nr);
    }
  }
  if (missingExpectedRefs.length > 0) {
    return failEarly(
      'missing_expected_parts',
      `模块 ${workOrder.moduleId} 缺件：工单要求 ${expectedActiveNormRefs.length} 件活动器件，实际仅提供 ${partByNormRef.size} 件（缺失: ${missingExpectedRefs.join(', ')}）`,
      { missingExpectedRefs },
    );
  }

  if (partByNormRef.size === 0) {
    return failEarly('no_active_parts', `模块 ${workOrder.moduleId} 中没有可布局的非 DNP 器件`);
  }

  // Validate fixed active parts have explicit finite coordinates (P1-07)
  const invalidFixedRefs: string[] = [];
  for (const p of partByNormRef.values()) {
    if (p.fixed === true && (!Number.isFinite(p.xMm) || !Number.isFinite(p.yMm))) {
      invalidFixedRefs.push(p.ref);
    }
  }
  if (invalidFixedRefs.length > 0) {
    return failEarly(
      'invalid_fixed_part',
      `模块 ${workOrder.moduleId} 的固定器件缺少有限坐标 (xMm/yMm): ${invalidFixedRefs.join(', ')}`,
    );
  }

  const frame = buildFlowFrame(extracted.inEdge, extracted.outEdge);
  const { inNets, outNets } = inferBoundaryFlowEdges(workOrder);
  const originX = (regionBox.minXMm + regionBox.maxXMm) / 2;
  const originY = (regionBox.minYMm + regionBox.maxYMm) / 2;

  const toWorld = (flow: number, lat: number): { xMm: number; yMm: number } => ({
    xMm: originX + flow * frame.uFlow.x + lat * frame.uRight.x,
    yMm: originY + flow * frame.uFlow.y + lat * frame.uRight.y,
  });

  const availFlowMm = frame.isVerticalFlow ? availHeightMm : availWidthMm;
  const availLatMm = frame.isVerticalFlow ? availWidthMm : availHeightMm;

  const inputDevice = extracted.inputDeviceRef
    ? partByNormRef.get(normalizeRef(extracted.inputDeviceRef))
    : undefined;
  const outputDevice = extracted.outputDeviceRef
    ? partByNormRef.get(normalizeRef(extracted.outputDeviceRef))
    : undefined;

  let spinePose: SpinePoseSolution | undefined;
  let maxIsolationExtensionMm = 0;

  const leftLanes: CompiledLane[] = [];
  const rightLanes: CompiledLane[] = [];
  const laneCfg = { gridMm, minClearanceMm, minToroidClearanceMm, shuntTrunkOffsetMm };

  if (inputDevice && outputDevice) {
    const solved = solveDualSwitchSpinePose(
      inputDevice,
      outputDevice,
      extracted.channels,
      inNets,
      outNets,
      frame,
      largeWingPreference,
    );
    spinePose = solved.best;
    maxIsolationExtensionMm = solved.maxIsolationExtensionMm;

    for (let i = 0; i < solved.bestEval.leftChannels.length; i++) {
      const entry = solved.bestEval.leftChannels[i];
      leftLanes.push(
        compileChannelLane(entry.channel, 'left', i, partByNormRef, frame, laneCfg, {
          startFlow: entry.startFlow,
          endFlow: entry.endFlow,
        }),
      );
    }
    for (let i = 0; i < solved.bestEval.rightChannels.length; i++) {
      const entry = solved.bestEval.rightChannels[i];
      rightLanes.push(
        compileChannelLane(entry.channel, 'right', i, partByNormRef, frame, laneCfg, {
          startFlow: entry.startFlow,
          endFlow: entry.endFlow,
        }),
      );
    }
  } else {
    // Standalone parallel channels (no switches): stack all channels cleanly on right/center grid
    for (let i = 0; i < extracted.channels.length; i++) {
      rightLanes.push(
        compileChannelLane(extracted.channels[i], 'center', i, partByNormRef, frame, laneCfg),
      );
    }
  }

  // Compute wing lateral extents with exact toroid magnetic clearance & grid-safe spacing
  const computeWingOffsets = (
    lanes: CompiledLane[],
    baseSpineHalfLat: number,
    initialGapMm: number,
  ): { laneCenterAbsLat: number[]; totalWingLatMm: number } => {
    const laneCenterAbsLat: number[] = [];
    if (lanes.length === 0) return { laneCenterAbsLat, totalWingLatMm: 0 };

    let outerEdge = baseSpineHalfLat;
    for (let i = 0; i < lanes.length; i++) {
      const lane = lanes[i];
      const prevLane = i > 0 ? lanes[i - 1] : undefined;
      let gap: number;
      if (i === 0) {
        gap = lane.hasToroid ? Math.max(initialGapMm, minClearanceMm) : initialGapMm;
      } else {
        gap =
          lane.hasToroid && prevLane?.hasToroid
            ? minToroidClearanceMm
            : minClearanceMm;
      }
      // Step outward cleanly with grid rounding so post-snap clearance is guaranteed >= gap
      const centerAbs = snapUpToGrid(outerEdge + gap + lane.inwardHalfMm + gridMm, gridMm);
      laneCenterAbsLat.push(centerAbs);
      outerEdge = centerAbs + lane.outwardHalfMm;
    }

    return {
      laneCenterAbsLat,
      totalWingLatMm: cleanMm(outerEdge - baseSpineHalfLat),
    };
  };

  // Compute spine dimensions & power pocket flow requirements
  let spineLatMm = 0;
  let inDevFlowMm = 0;
  let outDevFlowMm = 0;
  let inDevRot: RotationDeg = 0;
  let outDevRot: RotationDeg = 0;

  if (inputDevice && outputDevice && spinePose) {
    inDevRot = spinePose.inputRotationDeg;
    outDevRot = spinePose.outputRotationDeg;
    const inExt = partExtentsInFrame(inputDevice, inDevRot, frame);
    const outExt = partExtentsInFrame(outputDevice, outDevRot, frame);
    spineLatMm = Math.max(inExt.latMm, outExt.latMm);
    inDevFlowMm = inExt.flowMm;
    outDevFlowMm = outExt.flowMm;
  }

  // Plan power pockets along center spine corridor (between inputDevice and outputDevice)
  const pocketFlowNeed = (targetRef: string): { flowNeedMm: number; maxLatMm: number } => {
    const pockets = extracted.powerPockets.filter(
      (pk) => normalizeRef(pk.targetIcRef) === normalizeRef(targetRef),
    );
    if (pockets.length === 0) return { flowNeedMm: 0, maxLatMm: 0 };
    let totalFlow = 0;
    let maxLat = 0;
    for (const pk of pockets) {
      // Order: decoupling cap closest to IC VCC, then series ferrite bead feeding it
      const ordered = [...pk.decouplingCapRefs, ...pk.seriesRefs];
      for (const r of ordered) {
        const p = partByNormRef.get(normalizeRef(r));
        if (!p) continue;
        // Align pocket passives along spine flow
        const ext = partExtentsInFrame(p, frame.isVerticalFlow ? 90 : 0, frame);
        totalFlow += minClearanceMm + gridMm + ext.flowMm;
        maxLat = Math.max(maxLat, ext.latMm);
      }
    }
    return { flowNeedMm: cleanMm(totalFlow), maxLatMm: cleanMm(maxLat) };
  };

  const inPocketNeed = inputDevice ? pocketFlowNeed(inputDevice.ref) : { flowNeedMm: 0, maxLatMm: 0 };
  const outPocketNeed = outputDevice ? pocketFlowNeed(outputDevice.ref) : { flowNeedMm: 0, maxLatMm: 0 };
  if (inputDevice && outputDevice) {
    spineLatMm = Math.max(spineLatMm, inPocketNeed.maxLatMm, outPocketNeed.maxLatMm);
  }

  const spineHalfLat = spineLatMm / 2;
  const hasSpine = Boolean(inputDevice && outputDevice);
  const leftGeom = computeWingOffsets(leftLanes, spineHalfLat, hasSpine ? spineLaneGapMm : 0);
  const rightGeom = computeWingOffsets(
    rightLanes,
    spineHalfLat,
    hasSpine ? spineLaneGapMm : 0,
  );

  // Total required lateral span
  const totalLatBodyMm = hasSpine
    ? leftGeom.totalWingLatMm + spineLatMm + rightGeom.totalWingLatMm
    : rightGeom.totalWingLatMm;
  const requiredLatMm = snapUpToGrid(totalLatBodyMm + 2 * (edgeMarginMm + gridMm), gridMm);

  // Total required flow span
  const allLanes = [...leftLanes, ...rightLanes];
  const stubFlowClearance = Math.max(0.8, minClearanceMm);
  let requiredFlowMm: number;
  let requiredCenterSpanMm = 0;

  if (hasSpine && inputDevice && outputDevice) {
    // For EVERY lane, the channel column must sit cleanly between startPinFlow and endPinFlow
    // so horizontal stubs never cross outer lanes' vertical trunks!
    // startPinFlow(world) = inCenterFlow + lane.startPinFlowOffset
    // endPinFlow(world)   = outCenterFlow + lane.endPinFlowOffset
    // Needed: (outCenterFlow + endPinFlowOffset) - (inCenterFlow + startPinFlowOffset)
    //         >= lane.totalFlowMm + 2 * stubFlowClearance
    // => (outCenterFlow - inCenterFlow) >= lane.totalFlowMm + 2 * stubFlowClearance + startPinFlowOffset - endPinFlowOffset
    let minSwitchCenterSep = inDevFlowMm / 2 + outDevFlowMm / 2 + minClearanceMm;
    // Also ensure room between U9 and U10 for power pockets
    const pocketSepNeed =
      inDevFlowMm / 2 +
      outDevFlowMm / 2 +
      inPocketNeed.flowNeedMm +
      outPocketNeed.flowNeedMm +
      minClearanceMm +
      2 * gridMm;
    minSwitchCenterSep = Math.max(minSwitchCenterSep, pocketSepNeed);

    for (const lane of allLanes) {
      const sOff = lane.startPinFlowOffset ?? 0;
      const eOff = lane.endPinFlowOffset ?? 0;
      const neededSep =
        lane.totalFlowMm + 2 * stubFlowClearance + sOff - eOff + 2 * gridMm;
      minSwitchCenterSep = Math.max(minSwitchCenterSep, neededSep);
    }

    // Also make sure lanes themselves stay inside [minFlow + edgeMargin, maxFlow - edgeMargin]
    const maxLaneFlow = allLanes.reduce((m, l) => Math.max(m, l.totalFlowMm), 0);
    requiredCenterSpanMm = snapUpToGrid(minSwitchCenterSep, gridMm);
    const spineTotalFlow = requiredCenterSpanMm + inDevFlowMm / 2 + outDevFlowMm / 2;
    requiredFlowMm = snapUpToGrid(
      Math.max(spineTotalFlow, maxLaneFlow) + 2 * (edgeMarginMm + gridMm),
      gridMm,
    );
  } else {
    const maxLaneFlow = allLanes.reduce((m, l) => Math.max(m, l.totalFlowMm), 0);
    requiredFlowMm = snapUpToGrid(maxLaneFlow + 2 * (edgeMarginMm + gridMm), gridMm);
  }

  const requiredWidthMm = round3(frame.isVerticalFlow ? requiredLatMm : requiredFlowMm);
  const requiredHeightMm = round3(frame.isVerticalFlow ? requiredFlowMm : requiredLatMm);
  const deficitWidthMm = round3(Math.max(0, requiredWidthMm - availWidthMm));
  const deficitHeightMm = round3(Math.max(0, requiredHeightMm - availHeightMm));

  // HARD BOUNDARY CHECK: Never cram or collide when regionBox is undersized!
  if (requiredLatMm > availLatMm + EPS || requiredFlowMm > availFlowMm + EPS) {
    return {
      ok: false,
      moduleId: workOrder.moduleId,
      failureCode: 'region_too_small',
      message: `模块 ${workOrder.moduleId} 的 regionBox (${availWidthMm}×${availHeightMm} mm) 面积/尺寸不足，至少需要 ${requiredWidthMm}×${requiredHeightMm} mm（宽缺 ${deficitWidthMm} mm，高缺 ${deficitHeightMm} mm），请宏观层扩框后再派发！`,
      gridMm,
      regionBox,
      availableWidthMm: availWidthMm,
      availableHeightMm: availHeightMm,
      requiredWidthMm,
      requiredHeightMm,
      deficitWidthMm,
      deficitHeightMm,
      ...(spinePose ? { spinePose } : {}),
      extracted,
      placements: [],
      compatibleDnpPlacements: [],
      channelRoutes: [],
      toroidAudit: [],
      collisions: [],
      outOfBoundsRefs: [],
      metrics: {
        ...emptyMetrics,
        topologicalCrossings: spinePose?.topologicalCrossings ?? 0,
      },
    };
  }

  // ========================================================================
  // Exact Placement Synthesis Inside regionBox
  // ========================================================================

  const toLocal = (xMm: number, yMm: number): { flow: number; lat: number } => ({
    flow: (xMm - originX) * frame.uFlow.x + (yMm - originY) * frame.uFlow.y,
    lat: (xMm - originX) * frame.uRight.x + (yMm - originY) * frame.uRight.y,
  });

  const placements: PlacedComponent[] = [];
  const placedByNormRef = new Map<string, PlacedComponent>();
  const registerPlaced = (pc: PlacedComponent) => {
    placements.push(pc);
    placedByNormRef.set(normalizeRef(pc.ref), pc);
  };

  // Pre-collect fixed parts' exact footprints & external canvas obstacles (e.g. unmoved DNP pads) as hard obstacles (P1-07)
  const fixedObstacles: Array<{ normRef: string; bounds: RegionBoxMm }> = [];
  for (const [nr, p] of partByNormRef.entries()) {
    if (p.fixed === true && Number.isFinite(p.xMm) && Number.isFinite(p.yMm)) {
      const fRot = (p.rotationDeg ?? 0) as RotationDeg;
      const { widthMm: fw, heightMm: fh } = rotatedDims(p, fRot);
      fixedObstacles.push({
        normRef: nr,
        bounds: {
          minXMm: cleanMm(p.xMm! - fw / 2),
          minYMm: cleanMm(p.yMm! - fh / 2),
          maxXMm: cleanMm(p.xMm! + fw / 2),
          maxYMm: cleanMm(p.yMm! + fh / 2),
        },
      });
    }
  }
  if (Array.isArray(options.externalObstacles)) {
    options.externalObstacles.forEach((b, idx) => {
      if (isValidRegionBox(b)) {
        fixedObstacles.push({ normRef: `__ext_${idx}`, bounds: b });
      }
    });
  }

  const placeMovableOrFixed = (
    part: PlacerPart,
    proposedFlow: number,
    proposedLat: number,
    rot: RotationDeg,
    meta: {
      role: PlacedComponent['role'];
      wing: WingSide;
      channelId?: string;
      isToroid: boolean;
    },
  ): PlacedComponent => {
    const nr = normalizeRef(part.ref);
    if (part.fixed === true) {
      const fRot = (part.rotationDeg ?? 0) as RotationDeg;
      return buildPlacedComponent(part, part.xMm!, part.yMm!, fRot, gridMm, {
        ...meta,
        fixed: true,
        preserveExactCoords: true,
      });
    }
    const buildAt = (fl: number, lt: number) => {
      const w = toWorld(fl, lt);
      return buildPlacedComponent(part, w.xMm, w.yMm, rot, gridMm, meta);
    };
    const isClearOfFixed = (pc: PlacedComponent) =>
      fixedObstacles.every(
        (obs) => obs.normRef === nr || signedBoxGapMm(pc.bounds, obs.bounds) >= minClearanceMm - 1e-3,
      ) &&
      placements.every((prev) => {
        if (normalizeRef(prev.ref) === nr) return true;
        const reqGap = pc.isToroid && prev.isToroid ? minToroidClearanceMm : minClearanceMm;
        return signedBoxGapMm(pc.bounds, prev.bounds) >= reqGap - 1e-3;
      }) &&
      boxInsideRegion(pc.bounds, regionBox, 1e-3);

    const primary = buildAt(proposedFlow, proposedLat);
    if (fixedObstacles.length === 0 || isClearOfFixed(primary)) {
      return primary;
    }
    // Try bounded flow/lateral nudges around fixed/external obstacles (prefer flow-axis shift to keep lane alignment)
    const step = Math.max(gridMm, 0.25);
    const maxOffset = Math.max(availFlowMm, availLatMm) * 0.35;
    for (let dist = step; dist <= maxOffset; dist += step) {
      for (const [df, dl] of [
        [dist, 0],
        [-dist, 0],
        [0, dist],
        [0, -dist],
      ]) {
        const cand = buildAt(proposedFlow + df, proposedLat + dl);
        if (isClearOfFixed(cand)) return cand;
      }
    }
    return primary;
  };

  const latMin = -availLatMm / 2 + edgeMarginMm;
  const latSlack = availLatMm - 2 * edgeMarginMm - totalLatBodyMm;
  let spineCenterLat = hasSpine
    ? snapToGrid(latMin + leftGeom.totalWingLatMm + spineHalfLat + Math.max(0, latSlack) / 2, gridMm)
    : snapToGrid(latMin + Math.max(0, latSlack) / 2, gridMm);

  const flowMin = -availFlowMm / 2 + edgeMarginMm;
  const flowMax = availFlowMm / 2 - edgeMarginMm;

  let inDevCenterFlow = 0;
  let outDevCenterFlow = 0;

  // 1. Place dual switch spine (strictly keeping any fixed switch at its exact original coords & rotation!)
  if (hasSpine && inputDevice && outputDevice) {
    const inFixedLocal = inputDevice.fixed ? toLocal(inputDevice.xMm!, inputDevice.yMm!) : null;
    const outFixedLocal = outputDevice.fixed ? toLocal(outputDevice.xMm!, outputDevice.yMm!) : null;
    if (inFixedLocal && !outFixedLocal) {
      spineCenterLat = snapToGrid(inFixedLocal.lat, gridMm);
    } else if (outFixedLocal && !inFixedLocal) {
      spineCenterLat = snapToGrid(outFixedLocal.lat, gridMm);
    } else if (inFixedLocal && outFixedLocal) {
      spineCenterLat = snapToGrid((inFixedLocal.lat + outFixedLocal.lat) / 2, gridMm);
    }

    inDevCenterFlow = inFixedLocal
      ? inFixedLocal.flow
      : snapUpToGrid(flowMin + inDevFlowMm / 2 + gridMm, gridMm);
    outDevCenterFlow = outFixedLocal
      ? outFixedLocal.flow
      : snapDownToGrid(flowMax - outDevFlowMm / 2 - gridMm, gridMm);

    const inPlaced = placeMovableOrFixed(inputDevice, inDevCenterFlow, inFixedLocal?.lat ?? spineCenterLat, inDevRot, {
      role: 'spine',
      wing: 'center',
      isToroid: false,
    });
    const outPlaced = placeMovableOrFixed(outputDevice, outDevCenterFlow, outFixedLocal?.lat ?? spineCenterLat, outDevRot, {
      role: 'spine',
      wing: 'center',
      isToroid: false,
    });
    registerPlaced(inPlaced);
    registerPlaced(outPlaced);

    // Sync actual center flows after potential fixed/nudge placement
    inDevCenterFlow = toLocal(inPlaced.xMm, inPlaced.yMm).flow;
    outDevCenterFlow = toLocal(outPlaced.xMm, outPlaced.yMm).flow;

    // 2. Place IC power pockets neatly inside spine corridor right next to each switch's VCC edge
    const placePocket = (icPart: PlacerPart, icCenterFlow: number, icFlowMm: number, dirToMid: number) => {
      const pockets = extracted.powerPockets.filter(
        (pk) => normalizeRef(pk.targetIcRef) === normalizeRef(icPart.ref),
      );
      let cursor = icCenterFlow + dirToMid * (icFlowMm / 2);
      for (const pk of pockets) {
        const seq: Array<{ ref: string; kind: 'cap' | 'series' }> = [
          ...pk.decouplingCapRefs.map((ref) => ({ ref, kind: 'cap' as const })),
          ...pk.seriesRefs.map((ref) => ({ ref, kind: 'series' as const })),
        ];
        for (const item of seq) {
          const p = partByNormRef.get(normalizeRef(item.ref));
          if (!p) continue;
          const rot: RotationDeg = frame.isVerticalFlow ? 90 : 0;
          const ext = partExtentsInFrame(p, rot, frame);
          cursor =
            dirToMid > 0
              ? snapUpToGrid(cursor + minClearanceMm + gridMm + ext.flowMm / 2, gridMm)
              : snapDownToGrid(cursor - minClearanceMm - gridMm - ext.flowMm / 2, gridMm);
          registerPlaced(
            placeMovableOrFixed(p, cursor, spineCenterLat, rot, {
              role: 'power_pocket',
              wing: 'center',
              isToroid: false,
            }),
          );
          cursor += dirToMid * (ext.flowMm / 2);
        }
      }
    };

    placePocket(inputDevice, inDevCenterFlow, inDevFlowMm, +1);
    placePocket(outputDevice, outDevCenterFlow, outDevFlowMm, -1);
  }

  // 3. Place all compiled channel lanes on Left wing & Right wing
  const channelRoutes: ChannelRouteSummary[] = [];
  const toroidGridByWing = new Map<string, PlacedComponent[][]>(); // wing -> [laneIdx][toroidStageIdx]

  const placeWingLanes = (
    lanes: CompiledLane[],
    centerAbsLat: number[],
    wingKey: string,
  ) => {
    const gridRows: PlacedComponent[][] = [];

    for (let i = 0; i < lanes.length; i++) {
      const lane = lanes[i];
      const laneToroids: PlacedComponent[] = [];
      const trunkLat = snapToGrid(spineCenterLat + lane.outwardSign * centerAbsLat[i], gridMm);

      // Determine flow range strictly between startPinFlow and endPinFlow (or centered in box)
      let laneStartFlow: number;
      if (hasSpine) {
        const startPinWorldFlow = inDevCenterFlow + (lane.startPinFlowOffset ?? 0);
        const endPinWorldFlow = outDevCenterFlow + (lane.endPinFlowOffset ?? 0);
        const midFlow = (startPinWorldFlow + endPinWorldFlow) / 2;
        laneStartFlow = midFlow - lane.totalFlowMm / 2;
        // Clamp strictly inside [startPinWorldFlow + stubFlowClearance, endPinWorldFlow - stubFlowClearance - totalFlowMm]
        const minAllowedStart = Math.max(flowMin + gridMm, startPinWorldFlow + stubFlowClearance);
        const maxAllowedStart = Math.min(
          flowMax - gridMm - lane.totalFlowMm,
          endPinWorldFlow - stubFlowClearance - lane.totalFlowMm,
        );
        if (minAllowedStart <= maxAllowedStart + EPS) {
          laneStartFlow = Math.min(Math.max(laneStartFlow, minAllowedStart), maxAllowedStart);
        }
      } else {
        laneStartFlow = -lane.totalFlowMm / 2;
      }

      const placedSeriesCenters: Array<{ xMm: number; yMm: number }> = [];

      for (const item of lane.items) {
        const itemFlow = laneStartFlow + item.relFlowCenterMm;
        const itemLat = trunkLat + lane.outwardSign * item.outwardCenterOffsetMm;
        const pc = placeMovableOrFixed(item.part, itemFlow, itemLat, item.rot, {
          role: item.role,
          wing: lane.wing,
          channelId: lane.channel.channelId,
          isToroid: item.isToroid,
        });
        registerPlaced(pc);
        if (item.role === 'series') {
          placedSeriesCenters.push({ xMm: pc.xMm, yMm: pc.yMm });
        }
        if (item.isToroid) {
          laneToroids.push(pc);
        }
      }

      gridRows.push(laneToroids);

      // Build orthogonal Manhattan signal polyline for crossing verification
      const polyline: Array<{ xMm: number; yMm: number }> = [];
      if (hasSpine && inputDevice && outputDevice) {
        const inPlaced = placedByNormRef.get(normalizeRef(inputDevice.ref));
        const outPlaced = placedByNormRef.get(normalizeRef(outputDevice.ref));
        const sPinW = inPlaced?.pins.find((p) => p.number === lane.channel.startPin);
        const ePinW = outPlaced?.pins.find((p) => p.number === lane.channel.endPin);
        if (sPinW && ePinW) {
          const sLocalFlow =
            (sPinW.xMm - originX) * frame.uFlow.x + (sPinW.yMm - originY) * frame.uFlow.y;
          const eLocalFlow =
            (ePinW.xMm - originX) * frame.uFlow.x + (ePinW.yMm - originY) * frame.uFlow.y;
          const elbowStart = toWorld(sLocalFlow, trunkLat);
          const elbowEnd = toWorld(eLocalFlow, trunkLat);
          polyline.push(
            { xMm: sPinW.xMm, yMm: sPinW.yMm },
            { xMm: cleanMm(elbowStart.xMm), yMm: cleanMm(elbowStart.yMm) },
            ...placedSeriesCenters,
            { xMm: cleanMm(elbowEnd.xMm), yMm: cleanMm(elbowEnd.yMm) },
            { xMm: ePinW.xMm, yMm: ePinW.yMm },
          );
        }
      } else {
        const pStart = toWorld(flowMin, trunkLat);
        const pEnd = toWorld(flowMax, trunkLat);
        polyline.push(
          { xMm: cleanMm(pStart.xMm), yMm: cleanMm(pStart.yMm) },
          ...placedSeriesCenters,
          { xMm: cleanMm(pEnd.xMm), yMm: cleanMm(pEnd.yMm) },
        );
      }

      channelRoutes.push({
        channelId: lane.channel.channelId,
        wing: lane.wing,
        laneIndex: lane.laneIndex,
        packageGroup: lane.channel.packageGroup,
        polyline,
        seriesRefs: lane.channel.seriesRefs,
        shuntRefs: lane.channel.shuntRefs,
        toroidRefs: lane.channel.toroidRefs,
      });
    }

    toroidGridByWing.set(wingKey, gridRows);
  };

  placeWingLanes(leftLanes, leftGeom.laneCenterAbsLat, 'left');
  placeWingLanes(rightLanes, rightGeom.laneCenterAbsLat, 'right');

  // Register any fixed active part not covered by spine/pockets/channels strictly in place as an obstacle (P1-07)
  for (const [nr, p] of partByNormRef.entries()) {
    if (!placedByNormRef.has(nr) && p.fixed === true && Number.isFinite(p.xMm) && Number.isFinite(p.yMm)) {
      registerPlaced(
        buildPlacedComponent(p, p.xMm!, p.yMm!, (p.rotationDeg ?? 0) as RotationDeg, gridMm, {
          role: 'aux',
          wing: 'center',
          isToroid: isToroidPart(p, options.toroidDiameterThresholdMm ?? 6.0),
          fixed: true,
          preserveExactCoords: true,
        }),
      );
    }
  }

  // Deterministic general-IO / remaining-parts shelf & proximity fallback:
  // Handles hybrid_bank / passive_array modules whose active parts include general GPIO headers,
  // tactile switches, LEDs, and pull-up/limit resistors that do not form RF series filter chains.
  // Strictly respects `regionBox` + `edgeMarginMm` + `minClearanceMm` + `minToroidClearanceMm` + fixed parts.
  const remainingActiveParts: PlacerPart[] = [];
  for (const [nr, p] of partByNormRef.entries()) {
    if (!placedByNormRef.has(nr) && p.fixed !== true) {
      remainingActiveParts.push(p);
    }
  }
  if (remainingActiveParts.length > 0) {
    const toroidThresh = options.toroidDiameterThresholdMm ?? 6.0;
    const innerBox: RegionBoxMm = {
      minXMm: regionBox.minXMm + edgeMarginMm,
      minYMm: regionBox.minYMm + edgeMarginMm,
      maxXMm: regionBox.maxXMm - edgeMarginMm,
      maxYMm: regionBox.maxYMm - edgeMarginMm,
    };
    const rolePriority = (p: PlacerPart): number => {
      const refU = normalizeRef(p.ref);
      if (p.role === 'connector' || /^(J|P|CN|USB|H)\d*/.test(refU)) return 0;
      if (p.role === 'switch' || p.role === 'ic' || /^(U|IC|SW)\d*/.test(refU)) return 1;
      return 2;
    };
    remainingActiveParts.sort((a, b) => {
      const pa = rolePriority(a);
      const pb = rolePriority(b);
      if (pa !== pb) return pa - pb;
      const areaDiff = b.widthMm * b.heightMm - a.widthMm * a.heightMm;
      if (Math.abs(areaDiff) > 1e-3) return areaDiff;
      return a.ref.localeCompare(b.ref, undefined, { numeric: true });
    });

    const isFreeCandidate = (cand: PlacedComponent): boolean => {
      if (!boxInsideRegion(cand.bounds, innerBox, 1e-3)) return false;
      for (const existing of placements) {
        const reqGap =
          cand.isToroid && existing.isToroid
            ? Math.max(minClearanceMm, minToroidClearanceMm)
            : minClearanceMm;
        const gap = signedBoxGapMm(cand.bounds, existing.bounds);
        if (gap < reqGap - 1e-4) return false;
      }
      return true;
    };

    const findBestSlot = (part: PlacerPart): PlacedComponent | null => {
      const isTor = isToroidPart(part, toroidThresh);
      const partNets = new Set(
        part.pins.map((pin) => normalizeNet(pin.net)).filter((n) => n && !isGroundNet(n)),
      );
      // Preferred target center: average of already-placed net-connected peers, else region edge/center
      let prefX = originX;
      let prefY = originY;
      let peerCount = 0;
      if (partNets.size > 0) {
        let sx = 0;
        let sy = 0;
        for (const placed of placements) {
          const shares = placed.pins.some((pp) => partNets.has(normalizeNet(pp.net)));
          if (shares) {
            sx += placed.xMm;
            sy += placed.yMm;
            peerCount += 1;
          }
        }
        if (peerCount > 0) {
          prefX = sx / peerCount;
          prefY = sy / peerCount;
        }
      }
      // Connectors prefer outer edge of regionBox
      const preferOuterEdge = rolePriority(part) === 0;
      if (preferOuterEdge && peerCount === 0) {
        prefX = innerBox.minXMm + (innerBox.maxXMm - innerBox.minXMm) * 0.5;
        prefY = innerBox.minYMm + Math.min(part.widthMm, part.heightMm) * 0.5;
      }

      const orientCandidates: RotationDeg[] =
        availWidthMm >= availHeightMm
          ? part.widthMm >= part.heightMm
            ? [0, 90]
            : [90, 0]
          : part.heightMm >= part.widthMm
            ? [0, 90]
            : [90, 0];

      const stepMm = Math.max(gridMm, Math.min(1.0, Math.max(0.25, minClearanceMm * 0.5)));
      let bestCand: PlacedComponent | null = null;
      let bestScore = Infinity;

      for (const rot of orientCandidates) {
        const w = rot === 90 || rot === 270 ? part.heightMm : part.widthMm;
        const h = rot === 90 || rot === 270 ? part.widthMm : part.heightMm;
        const minCx = snapUpToGrid(innerBox.minXMm + w / 2, gridMm);
        const maxCx = Math.floor((innerBox.maxXMm - w / 2) / gridMm) * gridMm;
        const minCy = snapUpToGrid(innerBox.minYMm + h / 2, gridMm);
        const maxCy = Math.floor((innerBox.maxYMm - h / 2) / gridMm) * gridMm;
        if (minCx > maxCx + 1e-4 || minCy > maxCy + 1e-4) continue;

        const xs: number[] = [];
        for (let x = minCx; x <= maxCx + 1e-4; x += stepMm) xs.push(cleanMm(x));
        if (xs.length === 0 || Math.abs(xs[xs.length - 1] - maxCx) > 1e-3) xs.push(cleanMm(maxCx));
        const ys: number[] = [];
        for (let y = minCy; y <= maxCy + 1e-4; y += stepMm) ys.push(cleanMm(y));
        if (ys.length === 0 || Math.abs(ys[ys.length - 1] - maxCy) > 1e-3) ys.push(cleanMm(maxCy));

        for (const y of ys) {
          for (const x of xs) {
            const cand = buildPlacedComponent(part, x, y, rot, gridMm, {
              role: 'aux',
              wing: 'center',
              isToroid: isTor,
            });
            if (!isFreeCandidate(cand)) continue;
            const dist = Math.hypot(cand.xMm - prefX, cand.yMm - prefY);
            const rotPenalty = rot === orientCandidates[0] ? 0 : 0.15;
            const score = dist + rotPenalty;
            if (score < bestScore) {
              bestScore = score;
              bestCand = cand;
            }
          }
        }
        if (bestCand && preferOuterEdge) break;
      }
      return bestCand;
    };

    for (const part of remainingActiveParts) {
      const placed = findBestSlot(part);
      if (placed) {
        registerPlaced(placed);
      }
    }
  }

  // 4. Optional compatible DNP overlay placements (only when dnpPolicy === 'keep_compatible_pad')
  const compatibleDnpPlacements: PlacedComponent[] = [];
  if (extracted.dnpPolicy === 'keep_compatible_pad') {
    for (const bind of extracted.compatibleDnpBindings) {
      const peer = placedByNormRef.get(normalizeRef(bind.activePeerRef));
      const dnpPart = dnpPartByNormRef.get(normalizeRef(bind.dnpRef));
      if (!peer || !dnpPart) continue;
      compatibleDnpPlacements.push(
        buildPlacedComponent(dnpPart, peer.xMm, peer.yMm, peer.rotationDeg, gridMm, {
          role: 'compatible_dnp',
          wing: peer.wing,
          channelId: peer.channelId,
          isToroid: isToroidPart(dnpPart, options.toroidDiameterThresholdMm ?? 6.0),
          isCompatibleDnpOverlay: true,
        }),
      );
    }
  }

  // ========================================================================
  // Step 5: Independent Zero-Tolerance Post-Placement Geometric Audit
  // ========================================================================

  // 5a. Exact AABB collision & minimum clearance verification
  const collisions: Array<{ refA: string; refB: string; gapMm: number }> = [];
  let clearanceViolationCount = 0;

  for (let i = 0; i < placements.length; i++) {
    for (let j = i + 1; j < placements.length; j++) {
      const a = placements[i];
      const b = placements[j];
      const gap = signedBoxGapMm(a.bounds, b.bounds);
      if (gap < -1e-4) {
        collisions.push({ refA: a.ref, refB: b.ref, gapMm: round3(gap) });
      }
      if (gap < minClearanceMm - 1e-3) {
        clearanceViolationCount++;
      }
    }
  }

  // 5b. Hard regionBox containment check
  const outOfBoundsRefs: string[] = [];
  for (const pc of placements) {
    if (!boxInsideRegion(pc.bounds, regionBox, 1e-3)) {
      outOfBoundsRefs.push(pc.ref);
    }
  }

  // 5c. Exact geometric channel polyline crossing audit
  let crossingCount = 0;
  for (let i = 0; i < channelRoutes.length; i++) {
    const rA = channelRoutes[i].polyline;
    for (let j = i + 1; j < channelRoutes.length; j++) {
      const rB = channelRoutes[j].polyline;
      let pairCrossed = false;
      for (let sa = 0; sa + 1 < rA.length && !pairCrossed; sa++) {
        for (let sb = 0; sb + 1 < rB.length; sb++) {
          if (segmentsProperlyCross(rA[sa], rA[sa + 1], rB[sb], rB[sb + 1])) {
            crossingCount++;
            pairCrossed = true;
            break;
          }
        }
      }
    }
  }

  // 5d. Toroid orthogonality (90° rotation difference) & magnetic edge clearance audit
  const placedToroids = placements.filter((p) => p.isToroid);
  let minToroidEdgeGapMm: number | null = null;
  for (let i = 0; i < placedToroids.length; i++) {
    for (let j = i + 1; j < placedToroids.length; j++) {
      const edgeGap = euclideanBoxEdgeGapMm(placedToroids[i].bounds, placedToroids[j].bounds);
      if (minToroidEdgeGapMm === null || edgeGap < minToroidEdgeGapMm) {
        minToroidEdgeGapMm = round3(edgeGap);
      }
    }
  }

  const toroidAudit: ToroidAdjacencyAudit[] = [];
  const coveredPairKeys = new Set<string>();
  const torPairKey = (r1: string, r2: string) => {
    const a = normalizeRef(r1);
    const b = normalizeRef(r2);
    return a <= b ? `${a}|${b}` : `${b}|${a}`;
  };

  for (const rows of toroidGridByWing.values()) {
    // Intra-channel adjacent toroids
    for (let r = 0; r < rows.length; r++) {
      for (let c = 0; c + 1 < rows[r].length; c++) {
        const a = rows[r][c];
        const b = rows[r][c + 1];
        const diff = Math.abs(a.rotationDeg - b.rotationDeg) % 180;
        coveredPairKeys.add(torPairKey(a.ref, b.ref));
        toroidAudit.push({
          refA: a.ref,
          refB: b.ref,
          rotA: a.rotationDeg,
          rotB: b.rotationDeg,
          angleDiffMod180: diff,
          orthogonal: diff === 90,
          edgeGapMm: round3(euclideanBoxEdgeGapMm(a.bounds, b.bounds)),
          relation: 'intra_channel',
        });
      }
    }
    // Inter-channel adjacent toroids (same wing, adjacent lanes, matching stage index)
    for (let r = 0; r + 1 < rows.length; r++) {
      const cols = Math.min(rows[r].length, rows[r + 1].length);
      for (let c = 0; c < cols; c++) {
        const a = rows[r][c];
        const b = rows[r + 1][c];
        const diff = Math.abs(a.rotationDeg - b.rotationDeg) % 180;
        coveredPairKeys.add(torPairKey(a.ref, b.ref));
        toroidAudit.push({
          refA: a.ref,
          refB: b.ref,
          rotA: a.rotationDeg,
          rotB: b.rotationDeg,
          angleDiffMod180: diff,
          orthogonal: diff === 90,
          edgeGapMm: round3(euclideanBoxEdgeGapMm(a.bounds, b.bounds)),
          relation: 'inter_channel',
        });
      }
    }
  }

  // P2-07: Scan remaining physical toroid pairs (e.g., staggered columns or cross-wing neighbors),
  // audit physically close pairs for 90° orthogonality, and record all non-grid-adjacent pairs in diagnostics!
  const uncoveredToroidPairs: UncoveredToroidPairDiagnostic[] = [];
  for (let i = 0; i < placedToroids.length; i++) {
    for (let j = i + 1; j < placedToroids.length; j++) {
      const a = placedToroids[i];
      const b = placedToroids[j];
      const pk = torPairKey(a.ref, b.ref);
      if (coveredPairKeys.has(pk)) continue;
      const edgeGap = round3(euclideanBoxEdgeGapMm(a.bounds, b.bounds));
      const diff = Math.abs(a.rotationDeg - b.rotationDeg) % 180;
      const orthogonal = diff === 90;
      const withinProx = edgeGap < toroidPhysicalNeighborThresholdMm - 1e-3;
      if (withinProx) {
        toroidAudit.push({
          refA: a.ref,
          refB: b.ref,
          rotA: a.rotationDeg,
          rotB: b.rotationDeg,
          angleDiffMod180: diff,
          orthogonal,
          edgeGapMm: edgeGap,
          relation: 'physical_proximity',
        });
      }
      uncoveredToroidPairs.push({
        refA: a.ref,
        refB: b.ref,
        rotA: a.rotationDeg,
        rotB: b.rotationDeg,
        angleDiffMod180: diff,
        orthogonal,
        edgeGapMm: edgeGap,
        withinProximityThreshold: withinProx,
        reason: withinProx
          ? `物理近邻磁环对 (${edgeGap} mm < ${round3(toroidPhysicalNeighborThresholdMm)} mm) 已补充 90° 正交核验`
          : `非网格相邻磁环对 (${edgeGap} mm >= ${round3(toroidPhysicalNeighborThresholdMm)} mm)，超出近邻阈值`,
      });
    }
  }

  const toroidOrthogonalAllPass =
    toroidAudit.every((t) => t.orthogonal) &&
    (minToroidEdgeGapMm === null || minToroidEdgeGapMm >= minToroidClearanceMm - 1e-3);

  // 5e. Port isolation metric (actual distance between input boundary pins and output boundary pins)
  let portIsolationMm: number | null = null;
  let maxAchievablePortIsolationMm: number | null = null;
  if (hasSpine && inputDevice && outputDevice) {
    const inPlaced = placedByNormRef.get(normalizeRef(inputDevice.ref));
    const outPlaced = placedByNormRef.get(normalizeRef(outputDevice.ref));
    const inPortPins = inPlaced?.pins.filter((p) => inNets.has(normalizeNet(p.net))) ?? [];
    const outPortPins = outPlaced?.pins.filter((p) => outNets.has(normalizeNet(p.net))) ?? [];
    if (inPortPins.length > 0 && outPortPins.length > 0) {
      const ax = inPortPins.reduce((s, p) => s + p.xMm, 0) / inPortPins.length;
      const ay = inPortPins.reduce((s, p) => s + p.yMm, 0) / inPortPins.length;
      const bx = outPortPins.reduce((s, p) => s + p.xMm, 0) / outPortPins.length;
      const by = outPortPins.reduce((s, p) => s + p.yMm, 0) / outPortPins.length;
      portIsolationMm = round3(Math.hypot(bx - ax, by - ay));
      const spineCenterSep = Math.abs(outDevCenterFlow - inDevCenterFlow);
      maxAchievablePortIsolationMm = round3(spineCenterSep + maxIsolationExtensionMm);
    }
  }

  // 5f. Series pad progression & shunt GND outward orientation check
  let seriesPadReversals = 0;
  let shuntGndOutwardAligned = true;
  for (const ch of extracted.channels) {
    for (const st of ch.stages) {
      for (const se of st.seriesOut) {
        if (se.isToroid) continue; // Toroids follow mandatory 90° orthogonal rule
        const pc = placedByNormRef.get(normalizeRef(se.ref));
        if (!pc) continue;
        const pIn = pc.pins.find((p) => p.number === se.entryPin);
        const pOut = pc.pins.find((p) => p.number === se.exitPin);
        if (pIn && pOut) {
          const prog = (pOut.xMm - pIn.xMm) * frame.uFlow.x + (pOut.yMm - pIn.yMm) * frame.uFlow.y;
          if (prog < -1e-4) seriesPadReversals++;
        }
      }
      for (const sh of st.shunts) {
        if (sh.isToroid) continue;
        const pc = placedByNormRef.get(normalizeRef(sh.ref));
        if (!pc) continue;
        const pSig = pc.pins.find((p) => p.number === sh.signalPin);
        const pGnd = pc.pins.find((p) => p.number === sh.gndPin);
        if (pSig && pGnd) {
          const outSign = pc.wing === 'left' ? -1 : 1;
          const outProj =
            ((pGnd.xMm - pSig.xMm) * frame.uRight.x + (pGnd.yMm - pSig.yMm) * frame.uRight.y) *
            outSign;
          if (outProj <= 0) shuntGndOutwardAligned = false;
        }
      }
    }
  }

  // Occupied bounding box across all placed active parts
  let occupiedBounds: RegionBoxMm | null = null;
  for (const pc of placements) {
    if (!occupiedBounds) {
      occupiedBounds = { ...pc.bounds };
    } else {
      occupiedBounds = {
        minXMm: Math.min(occupiedBounds.minXMm, pc.bounds.minXMm),
        minYMm: Math.min(occupiedBounds.minYMm, pc.bounds.minYMm),
        maxXMm: Math.max(occupiedBounds.maxXMm, pc.bounds.maxXMm),
        maxYMm: Math.max(occupiedBounds.maxYMm, pc.bounds.maxYMm),
      };
    }
  }

  // 5g. P1-07 Hard coverage & fixed-part immutability audit
  const unplacedActiveRefs: string[] = [];
  for (const nr of expectedActiveNormRefs) {
    if (!placedByNormRef.has(nr)) {
      unplacedActiveRefs.push(expectedDisplayByNorm.get(nr) ?? nr);
    }
  }
  const fixedPartMovedRefs: string[] = [];
  for (const [nr, orig] of partByNormRef.entries()) {
    if (orig.fixed !== true) continue;
    const pc = placedByNormRef.get(nr);
    if (
      !pc ||
      Math.abs(pc.xMm - orig.xMm!) > 1e-3 ||
      Math.abs(pc.yMm - orig.yMm!) > 1e-3 ||
      pc.rotationDeg !== ((orig.rotationDeg ?? 0) as RotationDeg)
    ) {
      fixedPartMovedRefs.push(orig.ref);
    }
  }

  const activeCoverageRatio =
    expectedActiveNormRefs.length > 0
      ? round3(
          expectedActiveNormRefs.filter((nr) => placedByNormRef.has(nr)).length /
            expectedActiveNormRefs.length,
        )
      : 0;

  // P1-07: verifiedOk requires 100% active coverage + 0 fixed drift + 0 collisions + 0 clearance violations + 0 out-of-bounds + toroid audit pass!
  const verifiedOk =
    missingExpectedRefs.length === 0 &&
    unplacedActiveRefs.length === 0 &&
    fixedPartMovedRefs.length === 0 &&
    collisions.length === 0 &&
    clearanceViolationCount === 0 &&
    outOfBoundsRefs.length === 0 &&
    toroidOrthogonalAllPass;

  const metrics: PassiveArrayLayoutMetrics = {
    expectedActiveCount: expectedActiveNormRefs.length,
    suppliedActiveCount: partByNormRef.size,
    placedActiveCount: placements.length,
    activeCoverageRatio,
    excludedDnpCount: extracted.excludedDnpRefs.length,
    compatibleDnpOverlayCount: compatibleDnpPlacements.length,
    channelCount: extracted.channels.length,
    largeMagneticChannelCount: extracted.channelGroups.largeMagnetic.length,
    smdCompactChannelCount: extracted.channelGroups.smdCompact.length,
    crossingCount,
    topologicalCrossings: spinePose?.topologicalCrossings ?? 0,
    collisionCount: collisions.length,
    clearanceViolationCount,
    outOfBoundsCount: outOfBoundsRefs.length,
    toroidCount: placedToroids.length,
    toroidOrthogonalAllPass,
    minToroidEdgeGapMm,
    portIsolationMm,
    maxAchievablePortIsolationMm,
    seriesPadReversals,
    shuntGndOutwardAligned,
    occupiedBounds: occupiedBounds
      ? {
          minXMm: round3(occupiedBounds.minXMm),
          minYMm: round3(occupiedBounds.minYMm),
          maxXMm: round3(occupiedBounds.maxXMm),
          maxYMm: round3(occupiedBounds.maxYMm),
        }
      : null,
    occupiedWidthMm: occupiedBounds ? round3(regionWidthMm(occupiedBounds)) : 0,
    occupiedHeightMm: occupiedBounds ? round3(regionHeightMm(occupiedBounds)) : 0,
  };

  return {
    ok: verifiedOk,
    moduleId: workOrder.moduleId,
    ...(verifiedOk ? {} : { failureCode: 'verification_failed' as const }),
    message: verifiedOk
      ? `模块 ${workOrder.moduleId} 2B 阵列排布通过：${placements.length}/${expectedActiveNormRefs.length} 器件，${extracted.channels.length} 通道，${crossingCount} 交叉，${collisions.length} 碰撞，0 净距违例，占区 ${metrics.occupiedWidthMm}×${metrics.occupiedHeightMm} mm`
      : `模块 ${workOrder.moduleId} 后验几何检查未通过：未放=${unplacedActiveRefs.length}，固定漂移=${fixedPartMovedRefs.length}，碰撞=${collisions.length}，净距违例=${clearanceViolationCount}，越界=${outOfBoundsRefs.length}，磁环正交/间距=${toroidOrthogonalAllPass}`,
    gridMm,
    regionBox,
    availableWidthMm: availWidthMm,
    availableHeightMm: availHeightMm,
    requiredWidthMm,
    requiredHeightMm,
    deficitWidthMm: 0,
    deficitHeightMm: 0,
    ...(spinePose ? { spinePose } : {}),
    extracted,
    placements,
    compatibleDnpPlacements,
    channelRoutes,
    toroidAudit,
    uncoveredToroidPairs,
    ...(unplacedActiveRefs.length ? { unplacedActiveRefs } : {}),
    ...(fixedPartMovedRefs.length ? { fixedPartMovedRefs } : {}),
    collisions,
    outOfBoundsRefs,
    metrics,
  };
}
