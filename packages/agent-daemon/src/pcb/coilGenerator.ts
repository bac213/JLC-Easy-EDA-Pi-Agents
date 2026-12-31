/**
 * Planar PCB Coil Generator & 3D Partial-Inductance Electromagnetic Solver (`coil.planar_spiral`).
 *
 * Distilled from best practices across open-source PCB coil tools (EasyEDA `eext-coil-creator`,
 * KiCad `CoilForge`, `Kicad-NFC-Coil-Generator`, `kicad_planar_winding_generator`, and
 * Partial-Inductance / Greenhouse-Neumann / Mohan IEEE JSSC analytical methods):
 *
 * 1. Topologies: `rect`, `rounded_rect`, `racetrack`, `circle`, `ellipse`, `octagon`, `hexagon`.
 * 2. Application Presets: `nfc_13m56`, `qi_rx` (`wireless_charging_rx`), `qi_tx` (`wireless_charging_tx`),
 *    `rfid_125khz`, `custom`.
 * 3. Series-Aiding Multi-Layer Windings (1L / 2L / 4L / 6L / 8L):
 *    - Odd layers spiral CCW inward; even layers use X-reflection + traversal reversal (= CCW outward),
 *      guaranteeing 100% constructive magnetic flux addition (`M > 0`) and symmetric differential terminals.
 *    - Standard through-hole vias are recessed safely inside the hollow core (at staggered angles for 4L+)
 *      and outside the outer perimeter for inter-pair outer jumps so NO through-hole barrel ever shorts
 *      another copper layer.
 *    - Single-layer coils automatically drop a hollow-core via and route a short opposite-layer radial
 *      return bridge out to Terminal 2 (optional `return_bridge: false` for IC-in-center NFC tags).
 *    - Parallel multi-vias (`via_count` = 1..4) for high-current Qi wireless charging coils.
 * 4. 3D Partial-Inductance EM Engine (Greenhouse / Rosa / Neumann):
 *    - Evaluates exact flat-strip self-inductance + closed-form Rosa/Grover parallel mutual inductance
 *      (with finite-width GMD correction) + 3x3 Gauss-Legendre 3D Neumann quadrature for non-parallel
 *      segments across real stackup Z heights.
 *    - Cross-reports Mohan IEEE JSSC formula reference, Rdc, skin-effect Rac, Q factor, parasitic
 *      capacitance Cp, self-resonant frequency f_SRF, required resonant capacitor C_res, and IPC-2152
 *      current rating.
 *    - Auto-solves turn count from `target_inductance_uh` OR NFC `chip_capacitance_pf` + `freq_mhz`.
 * 5. EasyEDA Pro Native Safety & Visual Sandbox:
 *    - Emits atomic `PcbPatch` (`addVias` before `addTracks`, plus optional `addRegions` prohibit-pour
 *      keepout `[6, 7, 8]` on `MULTI (12)` so GND pours never induce eddy currents under the coil).
 *    - Full board-outline, mounting-hole, and existing pad/track collision audit + high-contrast PNG preview.
 */
import { boxInsideBoardPolygonNm, pointInOrOnPolygonNm } from './boardGeometry.js';
import type { PcbPatch, PcbRegionAddOp, PcbTrackAddOp, PcbViaAddOp } from './pcbPatch.js';
import type { Scene } from './scene.js';

export type CoilShape =
  | 'rect'
  | 'rounded_rect'
  | 'racetrack'
  | 'circle'
  | 'ellipse'
  | 'octagon'
  | 'hexagon';

export type CoilPreset =
  | 'nfc_13m56'
  | 'qi_rx'
  | 'wireless_charging_rx'
  | 'qi_tx'
  | 'wireless_charging_tx'
  | 'rfid_125khz'
  | 'custom';

export type CoilFeedSide = 'S' | 'N' | 'E' | 'W';

export interface CoilPadRef {
  ref: string;
  pin?: string;
}

export interface PlanarCoilParams {
  preset?: CoilPreset;
  shape?: CoilShape;
  net?: string;
  /** Coil center X/Y in mm (defaults to current board center). */
  center_x_mm?: number;
  center_y_mm?: number;
  /** Outer width/height in mm (for rect/rounded_rect/racetrack/ellipse). */
  outer_width_mm?: number;
  outer_height_mm?: number;
  /** Outer diameter in mm (shorthand setting both outer_width_mm and outer_height_mm). */
  outer_diameter_mm?: number;
  /** Corner radius in mm for rounded_rect / rect (racetrack uses min(W,H)/2 automatically). */
  corner_radius_mm?: number;
  /** Corner style for rect: 'chamfer' (45°, default for rect), 'arc' (rounded), or 'sharp'. */
  corner_style?: 'chamfer' | 'arc' | 'sharp';
  /** Number of turns per layer (omit to auto-solve from target_inductance_uh or chip_capacitance_pf). */
  turns?: number;
  /** Target total inductance in uH (used to auto-solve turns when turns is omitted). */
  target_inductance_uh?: number;
  /** NFC/RFID IC internal tuning capacitance in pF (e.g. 28.5 for ST25DV, 50 for NTAG213, 17 for MIFARE). */
  chip_capacitance_pf?: number;
  /** Additional external parallel capacitance in pF (used with chip_capacitance_pf when auto-solving). */
  external_capacitance_pf?: number;
  /** Operating / resonant frequency in MHz (default: 13.56 for NFC, 0.15 for Qi Rx, 0.125 for Qi Tx/RFID). */
  freq_mhz?: number;
  /** Copper trace width in mm. */
  track_width_mm?: number;
  /** Edge-to-edge clearance between adjacent turns in mm. */
  track_spacing_mm?: number;
  /** Copper layers in series-aiding order (e.g. [1], [1, 2], [1, 15, 16, 2]). */
  layers?: number[];
  /** Return bridge layer for single-layer coils (default: 2 when coil on L1, 1 when coil on L2). */
  bridge_layer?: number;
  /** Whether to generate opposite-layer return bridge on odd-layer coils (default true). */
  return_bridge?: boolean;
  /** Feed exit side ('S' | 'N' | 'E' | 'W', default 'S'). */
  feed_side?: CoilFeedSide;
  /** Arbitrary rotation angle in degrees CCW (overrides feed_side if given). */
  rotation_deg?: number;
  /** Center-to-center spacing between Terminal 1 and Terminal 2 at feed mouth (mm). */
  terminal_spacing_mm?: number;
  /** Straight lead-out stub length beyond coil outer edge (mm, default 1.5). */
  lead_length_mm?: number;
  /** Transition via drill hole diameter in mm (default 0.30). */
  via_hole_mm?: number;
  /** Transition via outer pad diameter in mm (default 0.60). */
  via_diameter_mm?: number;
  /** Number of parallel vias at each layer transition (1..4; Qi defaults to 2-3 for high current). */
  via_count?: number;
  /** Copper weight in oz/ft² for outer layers (default 1.0 oz = 35 um; inner defaults to 0.5 oz). */
  copper_oz?: number;
  /** PCB total thickness in mm for inter-layer Z spacing & mutual coupling (default 1.6 mm). */
  board_thickness_mm?: number;
  /** Substrate relative permittivity ε_r (default 4.4 for FR4). */
  substrate_er?: number;
  /** Segments per full turn for curved shapes (circle/ellipse; default auto 20..36). */
  segments_per_turn?: number;
  /** Minimum clearance to board outline & mounting holes in mm (default 0.5). */
  edge_clearance_mm?: number;
  /** Add EasyEDA Pro prohibit-pour keepout region (`addRegions`, ruleTypes=[6,7,8]) (default true). */
  add_keepout?: boolean;
  /** Keepout outward margin beyond outer copper edge in mm (default 2.0 for NFC, 1.5 for Qi/custom). */
  keepout_margin_mm?: number;
  /** Keepout layer (default 12 = MULTI all layers). */
  keepout_layer?: number;
  /** Keepout EPCB_PrimitiveRegionRuleType array (default [6, 7, 8] = NO_FILLS, NO_POURS, NO_INNER_ELECTRICAL_LAYERS). */
  keepout_rule_types?: number[];
  /** Lock generated coil tracks (default false). */
  lock_tracks?: boolean;
  /** Optional start/end anchor pads on existing board to auto-align feed direction & detect 2-net short risk. */
  connect_start_pad?: CoilPadRef;
  connect_end_pad?: CoilPadRef;
}

export interface CoilTerminalInfo {
  label: 'T1' | 'T2';
  x_mm: number;
  y_mm: number;
  layer: number;
  net: string;
}

export interface CoilElectricalReport {
  inductance_uh: number;
  mohan_reference_uh: number | null;
  coupling_factor_k: number | null;
  single_layer_inductance_uh: number;
  total_length_mm: number;
  rdc_ohm: number;
  rac_ohm: number;
  skin_depth_um: number;
  estimated_q: number;
  parasitic_capacitance_pf: number;
  srf_mhz: number;
  freq_mhz: number;
  resonant_capacitance_pf: number;
  resonant_capacitance_nf: number;
  suggested_external_cap_pf: number | null;
  ipc2152_current_10c_a: number;
  ipc2152_current_20c_a: number;
}

export interface CoilCollisionItem {
  kind: 'board_outline' | 'board_hole' | 'pad_overlap' | 'via_in_pad' | 'part_body' | 'track_overlap';
  severity: 'error' | 'warn';
  message: string;
  x_mm: number;
  y_mm: number;
  ref?: string;
}

export interface GeneratedPlanarCoil {
  patch: PcbPatch;
  preset: CoilPreset;
  shape: CoilShape;
  net: string;
  center_mm: { x: number; y: number };
  outer_mm: { width: number; height: number };
  inner_aperture_mm: { width: number; height: number };
  turns_per_layer: number;
  effective_turns_total: number;
  layers: number[];
  bridge_layer: number | null;
  track_width_mm: number;
  track_spacing_mm: number;
  pitch_mm: number;
  via_spec: { hole_mm: number; diameter_mm: number; count_per_transition: number; total_vias: number };
  terminals: [CoilTerminalInfo, CoilTerminalInfo];
  keepout_polygon_mm: Array<[number, number]> | null;
  electrical: CoilElectricalReport;
  auto_solved?: {
    mode: 'target_inductance_uh' | 'chip_capacitance_pf';
    target_inductance_uh: number;
    achieved_inductance_uh: number;
    error_pct: number;
    tested_turns: Array<{ turns: number; inductance_uh: number }>;
  };
  collisions: CoilCollisionItem[];
  warnings: string[];
  previewPngBase64?: string;
}

// ---------------------------------------------------------------------------
// Constants & Small Math Helpers
// ---------------------------------------------------------------------------

const MU0_OVER_4PI_UH_PER_MM = 1e-4; // (4*pi*1e-7 / (4*pi)) H/m = 1e-7 H/m = 1e-4 uH/mm
const COPPER_RHO_25C = 1.724e-8; // Ohm*m
const EPS0_PF_PER_MM = 8.854187817e-3; // pF/mm
const r4 = (v: number): number => Math.round(v * 1e4) / 1e4;
const r3 = (v: number): number => Math.round(v * 1e3) / 1e3;
const r2 = (v: number): number => Math.round(v * 1e2) / 1e2;

function finiteNum(val: unknown, fallback: number): number {
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function isCopperLayerValid(l: number): boolean {
  return l === 1 || l === 2 || (Number.isInteger(l) && l >= 15 && l <= 44);
}

function feedSideToDeg(side: CoilFeedSide): number {
  switch (side) {
    case 'E':
      return 90;
    case 'N':
      return 180;
    case 'W':
      return 270;
    case 'S':
    default:
      return 0;
  }
}

function transformPt(
  pt: [number, number],
  cx: number,
  cy: number,
  cosA: number,
  sinA: number,
): [number, number] {
  const x = pt[0] * cosA - pt[1] * sinA + cx;
  const y = pt[0] * sinA + pt[1] * cosA + cy;
  return [r4(x), r4(y)];
}

function dedupePolyline(pts: ReadonlyArray<[number, number]>): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const pt of pts) {
    if (!Number.isFinite(pt[0]) || !Number.isFinite(pt[1])) continue;
    const prev = out[out.length - 1];
    if (!prev || Math.hypot(pt[0] - prev[0], pt[1] - prev[1]) > 1e-4) {
      out.push([r4(pt[0]), r4(pt[1])]);
    }
  }
  return out;
}

function mirrorXAndReverse(pts: ReadonlyArray<[number, number]>): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    out.push([r4(-pts[i][0]), r4(pts[i][1])]);
  }
  return out;
}

function rotate180(pts: ReadonlyArray<[number, number]>): Array<[number, number]> {
  return pts.map(([x, y]) => [r4(-x), r4(-y)]);
}

// ---------------------------------------------------------------------------
// 1. Single-Layer Local Spiral Geometry Builders (CCW Inward, Feed at South -Y)
// ---------------------------------------------------------------------------

interface LayerSpiralSpec {
  shape: CoilShape;
  a0: number; // outer centerline half-width (mm)
  b0: number; // outer centerline half-height (mm)
  pitch: number;
  turns: number;
  termHalfGap: number; // half center-to-center terminal gap (+g/2)
  cornerRadius: number;
  cornerStyle: 'chamfer' | 'arc' | 'sharp';
  segmentsPerTurn: number;
  /** Optional turn fraction to trim from the very start (e.g. 0.5 for 4L even-layer North exit). */
  trimOuterHalfTurn?: boolean;
}

function appendRoundedCorner(
  out: Array<[number, number]>,
  cx: number,
  cy: number,
  radius: number,
  startAngle: number,
  endAngle: number,
  arcSteps: number,
): void {
  if (radius <= 0.02) return;
  const steps = Math.max(2, arcSteps);
  for (let i = 0; i <= steps; i++) {
    const ang = startAngle + ((endAngle - startAngle) * i) / steps;
    out.push([cx + radius * Math.cos(ang), cy + radius * Math.sin(ang)]);
  }
}

/**
 * Generate a strictly CCW inward spiral in local coordinates centered at (0, 0),
 * starting at the South outer feed (+termHalfGap, -b0) and spiraling inward `turns` turns
 * with exact perpendicular edge-to-edge pitch `pitch`.
 */
function buildInwardCcwLocalSpiral(spec: LayerSpiralSpec): {
  points: Array<[number, number]>;
  innerEnd: [number, number];
  innerRadiusX: number;
  innerRadiusY: number;
} {
  const { shape, a0, b0, pitch, turns, termHalfGap, cornerRadius, cornerStyle, segmentsPerTurn } = spec;
  const pts: Array<[number, number]> = [];

  if (shape === 'circle' || shape === 'ellipse') {
    const safeStartSin = clamp(termHalfGap / Math.max(0.5, a0), 0.01, 0.45);
    const phi0 = Math.asin(safeStartSin);
    const totalSweep = Math.max(0.5, turns) * 2 * Math.PI - phi0;
    const totalSteps = Math.max(12, Math.round((totalSweep / (2 * Math.PI)) * segmentsPerTurn));
    const trimShift = spec.trimOuterHalfTurn ? Math.PI : 0;
    const startPhi = phi0 + trimShift;
    const endPhi = phi0 + totalSweep;
    const effSteps = Math.max(8, Math.round(((endPhi - startPhi) / (2 * Math.PI)) * segmentsPerTurn));

    for (let i = 0; i <= effSteps; i++) {
      const phi = startPhi + ((endPhi - startPhi) * i) / effSteps;
      const fracTurns = (phi - phi0) / (2 * Math.PI);
      const ax = a0 - fracTurns * pitch;
      const by = b0 - fracTurns * pitch;
      const theta = -Math.PI / 2 + phi;
      pts.push([ax * Math.cos(theta), by * Math.sin(theta)]);
    }
    const clean = dedupePolyline(pts);
    const innerEnd = clean[clean.length - 1] ?? [0, 0];
    return {
      points: clean,
      innerEnd,
      innerRadiusX: Math.max(0.1, a0 - turns * pitch),
      innerRadiusY: Math.max(0.1, b0 - turns * pitch),
    };
  }

  if (shape === 'octagon' || shape === 'hexagon') {
    const sides = shape === 'hexagon' ? 6 : 8;
    const cosHalf = Math.cos(Math.PI / sides);
    // Flat-to-flat apothem half-size = min(a0, b0) so flat outer edges fit cleanly inside outer W x H
    const apothem0 = Math.min(a0, b0);
    const scaleX = a0 / Math.max(0.5, apothem0);
    const scaleY = b0 / Math.max(0.5, apothem0);
    const rVert0 = apothem0 / cosHalf;
    const dRPerSide = pitch / (sides * cosHalf);
    const thetaVertex0 = -Math.PI / 2 + Math.PI / sides;
    const totalEdges = Math.max(sides, Math.round(turns * sides));
    const startEdge = spec.trimOuterHalfTurn ? Math.floor(sides / 2) : 0;

    if (!spec.trimOuterHalfTurn) {
      const maxFeedX = apothem0 * Math.tan(Math.PI / sides) * 0.85 * scaleX;
      const startX = clamp(termHalfGap, 0.05, Math.max(0.05, maxFeedX));
      pts.push([startX, -apothem0 * scaleY]);
    }
    for (let j = startEdge; j <= totalEdges; j++) {
      const rV = rVert0 - j * dRPerSide;
      if (rV <= 0.15) break;
      const ang = thetaVertex0 + (j * 2 * Math.PI) / sides;
      pts.push([rV * Math.cos(ang) * scaleX, rV * Math.sin(ang) * scaleY]);
    }
    const clean = dedupePolyline(pts);
    const innerEnd = clean[clean.length - 1] ?? [0, 0];
    return {
      points: clean,
      innerEnd,
      innerRadiusX: Math.max(0.1, (apothem0 - turns * pitch) * scaleX),
      innerRadiusY: Math.max(0.1, (apothem0 - turns * pitch) * scaleY),
    };
  }

  // Rectangular / Rounded-Rectangle / Racetrack spiral (strictly constant pitch `p` on every edge & arc!)
  const useArc = shape === 'rounded_rect' || shape === 'racetrack' || cornerStyle === 'arc';
  const useChamfer = !useArc && cornerStyle === 'chamfer';
  const r0 =
    shape === 'racetrack'
      ? Math.min(a0, b0) * 0.999
      : useArc
        ? clamp(cornerRadius, 0, Math.min(a0, b0) * 0.999)
        : useChamfer
          ? clamp(cornerRadius > 0 ? cornerRadius : Math.min(1.5, pitch * 1.4), 0, Math.min(a0, b0) * 0.45)
          : 0;
  const arcStepsPerCorner = shape === 'racetrack' ? 8 : 5;
  const fullTurns = Math.floor(turns);
  const remTurn = turns - fullTurns;

  // Turn 0 entry at South edge (+termHalfGap, -b0) unless trimming outer half-turn (for 4L North jump)
  const safeStartX = clamp(termHalfGap, 0.05, Math.max(0.05, a0 - r0 - 0.05));
  if (!spec.trimOuterHalfTurn) {
    pts.push([safeStartX, -b0]);
  }

  const pushCorner = (
    corner: 'BR' | 'TR' | 'TL' | 'BL',
    xSide: number,
    ySide: number,
    kRadius: number,
    kChamfer: number,
  ) => {
    if (useArc && kRadius > 0.03) {
      if (corner === 'BR') {
        appendRoundedCorner(pts, xSide - kRadius, ySide + kRadius, kRadius, -Math.PI / 2, 0, arcStepsPerCorner);
      } else if (corner === 'TR') {
        appendRoundedCorner(pts, xSide - kRadius, ySide - kRadius, kRadius, 0, Math.PI / 2, arcStepsPerCorner);
      } else if (corner === 'TL') {
        appendRoundedCorner(pts, xSide + kRadius, ySide - kRadius, kRadius, Math.PI / 2, Math.PI, arcStepsPerCorner);
      } else {
        appendRoundedCorner(pts, xSide + kRadius, ySide + kRadius, kRadius, Math.PI, 1.5 * Math.PI, arcStepsPerCorner);
      }
    } else if (useChamfer && kChamfer > 0.03) {
      if (corner === 'BR') {
        pts.push([xSide - kChamfer, ySide], [xSide, ySide + kChamfer]);
      } else if (corner === 'TR') {
        pts.push([xSide, ySide - kChamfer], [xSide - kChamfer, ySide]);
      } else if (corner === 'TL') {
        pts.push([xSide + kChamfer, ySide], [xSide, ySide - kChamfer]);
      } else {
        pts.push([xSide, ySide + kChamfer], [xSide + kChamfer, ySide]);
      }
    } else {
      pts.push([xSide, ySide]);
    }
  };

  for (let k = 0; k < fullTurns; k++) {
    const ak = a0 - k * pitch;
    const bk = b0 - k * pitch;
    const bkNext = b0 - (k + 1) * pitch;
    if (ak <= 0.1 || bk <= 0.1) break;

    const rk = Math.max(0, Math.min(r0 - k * pitch, ak * 0.98, bk * 0.98));
    const ck = Math.max(0, Math.min(r0 - (2 - Math.SQRT2) * k * pitch, ak * 0.48, bk * 0.48));
    const rkBl = Math.max(0, Math.min(r0 - (k + 1) * pitch, ak * 0.98, Math.max(0, bkNext) * 0.98));
    const ckBl = Math.max(0, Math.min(r0 - (2 - Math.SQRT2) * (k + 1) * pitch, ak * 0.48, Math.max(0, bkNext) * 0.48));

    const skipFirstHalf = spec.trimOuterHalfTurn && k === 0;
    if (!skipFirstHalf) {
      pushCorner('BR', ak, -bk, rk, ck);
      pushCorner('TR', ak, bk, rk, ck);
    } else {
      // Begin at top-center (North) heading LEFT (CCW)
      pts.push([0, bk]);
    }
    pushCorner('TL', -ak, bk, rk, ck);
    if (k < fullTurns - 1 || remTurn > 0.05) {
      pushCorner('BL', -ak, -bkNext, rkBl, ckBl);
    } else {
      // Final turn finishes cleanly on South edge near center (ready to jog to inner via)
      pushCorner('BL', -ak, -bkNext, rkBl, ckBl);
      const endX = Math.min(0, -ak + Math.max(rkBl, ckBl) + 0.05);
      pts.push([Math.max(endX, -Math.min(ak * 0.5, termHalfGap * 0.5)), -bkNext]);
    }
  }

  // Handle optional fractional final turn (e.g. 0.25, 0.5, 0.75)
  if (remTurn > 0.05) {
    const k = fullTurns;
    const ak = a0 - k * pitch;
    const bk = b0 - k * pitch;
    const bkNext = b0 - (k + 1) * pitch;
    if (ak > 0.1 && bk > 0.1) {
      const rk = Math.max(0, Math.min(r0 - k * pitch, ak * 0.98, bk * 0.98));
      const ck = Math.max(0, Math.min(r0 - (2 - Math.SQRT2) * k * pitch, ak * 0.48, bk * 0.48));
      if (remTurn >= 0.2) pushCorner('BR', ak, -bk, rk, ck);
      if (remTurn >= 0.45) pushCorner('TR', ak, bk, rk, ck);
      if (remTurn >= 0.7) pushCorner('TL', -ak, bk, rk, ck);
      if (remTurn >= 0.9) pushCorner('BL', -ak, -bkNext, Math.max(0, rk - pitch), Math.max(0, ck - 0.5858 * pitch));
    }
  }

  const clean = dedupePolyline(pts);
  const innerEnd = clean[clean.length - 1] ?? [0, 0];
  return {
    points: clean,
    innerEnd,
    innerRadiusX: Math.max(0.1, a0 - turns * pitch),
    innerRadiusY: Math.max(0.1, b0 - turns * pitch),
  };
}

// ---------------------------------------------------------------------------
// 2. Multi-Layer Assembly (1L / 2L / 4L+ Series-Aiding + Zero-Short Vias)
// ---------------------------------------------------------------------------

interface LocalCoilAssembly {
  tracks: Array<{ layer: number; widthMm: number; pointsLocal: Array<[number, number]> }>;
  viasLocal: Array<[number, number]>;
  t1Local: { x: number; y: number; layer: number };
  t2Local: { x: number; y: number; layer: number };
  innerAperture: { width: number; height: number };
  effectiveTurnsTotal: number;
  singleLayerTracks: Array<{ layer: number; widthMm: number; pointsLocal: Array<[number, number]> }>;
}

function buildMultiLayerLocalCoil(args: {
  shape: CoilShape;
  a0: number;
  b0: number;
  w: number;
  s: number;
  turns: number;
  layers: number[];
  bridgeLayer: number | null;
  returnBridge: boolean;
  termGap: number;
  leadLen: number;
  viaDiam: number;
  viaCount: number;
  cornerRadius: number;
  cornerStyle: 'chamfer' | 'arc' | 'sharp';
  segmentsPerTurn: number;
}): LocalCoilAssembly {
  const {
    shape,
    a0,
    b0,
    w,
    s,
    turns,
    layers,
    bridgeLayer,
    returnBridge,
    termGap,
    leadLen,
    viaDiam,
    viaCount,
    cornerRadius,
    cornerStyle,
    segmentsPerTurn,
  } = args;
  const pitch = w + s;
  const termHalfGap = termGap * 0.5;
  const viaInsetFromInnerCopper = (w + viaDiam) * 0.5 + Math.max(s, 0.2);
  const viaPitchParallel = viaDiam + Math.max(s, 0.25);

  const tracks: LocalCoilAssembly['tracks'] = [];
  const viasLocal: Array<[number, number]> = [];

  const addParallelViaBank = (
    cx: number,
    cy: number,
    tangentialDirX: number,
    tangentialDirY: number,
    layerA: number,
    layerB: number,
  ): [number, number] => {
    const count = clamp(Math.round(viaCount), 1, 4);
    if (count === 1) {
      viasLocal.push([r4(cx), r4(cy)]);
      return [r4(cx), r4(cy)];
    }
    const norm = Math.hypot(tangentialDirX, tangentialDirY) || 1;
    const ux = tangentialDirX / norm;
    const uy = tangentialDirY / norm;
    const bankPts: Array<[number, number]> = [];
    for (let i = 0; i < count; i++) {
      const off = (i - (count - 1) / 2) * viaPitchParallel;
      const vx = r4(cx + ux * off);
      const vy = r4(cy + uy * off);
      viasLocal.push([vx, vy]);
      bankPts.push([vx, vy]);
    }
    const busW = Math.max(w, viaDiam * 0.8);
    tracks.push({ layer: layerA, widthMm: busW, pointsLocal: bankPts });
    tracks.push({ layer: layerB, widthMm: busW, pointsLocal: bankPts });
    return [r4(cx), r4(cy)];
  };

  // Base single-layer inward CCW spiral (used directly for L0 and mirrored/rotated for higher layers)
  const baseSpiral = buildInwardCcwLocalSpiral({
    shape,
    a0,
    b0,
    pitch,
    turns,
    termHalfGap,
    cornerRadius,
    cornerStyle,
    segmentsPerTurn,
  });

  // Compute safe hollow-core via anchor (South side of inner aperture for Pair 0)
  const innerApHalfX = Math.max(0.1, baseSpiral.innerRadiusX - w * 0.5);
  const innerApHalfY = Math.max(0.1, baseSpiral.innerRadiusY - w * 0.5);
  const viaCoreY = -Math.max(0, baseSpiral.innerRadiusY - viaInsetFromInnerCopper);
  // Ensure inner via stays strictly inside the inner aperture
  const safeViaCoreY = clamp(viaCoreY, -(innerApHalfY - viaDiam * 0.5 - 0.05), 0);

  // Reference single-layer winding (without return bridge) for coupling factor diagnostics
  const singleLayerTracks = [{ layer: layers[0], widthMm: w, pointsLocal: baseSpiral.points.slice() }];

  // ---- Case A: Single-Layer Coil (with optional opposite-side radial return bridge) ----
  if (layers.length === 1) {
    const l0 = layers[0];
    const t1Start: [number, number] = [r4(baseSpiral.points[0][0]), r4(-b0 - leadLen)];
    const viaCenter: [number, number] = [0, r4(safeViaCoreY)];

    const l0Pts = dedupePolyline([t1Start, ...baseSpiral.points, viaCenter]);
    tracks.push({ layer: l0, widthMm: w, pointsLocal: l0Pts });

    if (returnBridge && bridgeLayer !== null) {
      addParallelViaBank(viaCenter[0], viaCenter[1], 1, 0, l0, bridgeLayer);
      const t2X = r4(-t1Start[0]);
      const t2Y = r4(-b0 - leadLen);
      // 45° jog immediately inside hollow core, then straight perpendicular exit across South windings
      // (orthogonal crossing minimizes inter-layer parasitic capacitance!)
      const jogY = r4(Math.max(t2Y, viaCenter[1] - Math.abs(t2X)));
      const bridgePts = dedupePolyline([viaCenter, [t2X, jogY], [t2X, t2Y]]);
      tracks.push({ layer: bridgeLayer, widthMm: w, pointsLocal: bridgePts });
      return {
        tracks,
        viasLocal,
        t1Local: { x: t1Start[0], y: t1Start[1], layer: l0 },
        t2Local: { x: t2X, y: t2Y, layer: bridgeLayer },
        innerAperture: { width: r3(innerApHalfX * 2), height: r3(innerApHalfY * 2) },
        effectiveTurnsTotal: r3(turns),
        singleLayerTracks,
      };
    }

    // No return bridge: inner terminal remains at inner hollow core (e.g. IC placed inside coil)
    return {
      tracks,
      viasLocal,
      t1Local: { x: t1Start[0], y: t1Start[1], layer: l0 },
      t2Local: { x: viaCenter[0], y: viaCenter[1], layer: l0 },
      innerAperture: { width: r3(innerApHalfX * 2), height: r3(innerApHalfY * 2) },
      effectiveTurnsTotal: r3(turns),
      singleLayerTracks,
    };
  }

  // ---- Case B: 2-Layer Series-Aiding Coil (`[L0, L1]`) ----
  if (layers.length === 2) {
    const [l0, l1] = layers;
    const t1Start: [number, number] = [r4(baseSpiral.points[0][0]), r4(-b0 - leadLen)];
    const viaCenter: [number, number] = [0, r4(safeViaCoreY)];

    const l0Pts = dedupePolyline([t1Start, ...baseSpiral.points, viaCenter]);
    tracks.push({ layer: l0, widthMm: w, pointsLocal: l0Pts });

    addParallelViaBank(viaCenter[0], viaCenter[1], 1, 0, l0, l1);

    // X-mirror + reverse turns CCW-inward into CCW-outward with symmetric Terminal 2 at (-t1X, -b0 - leadLen)!
    const l1Core = mirrorXAndReverse(baseSpiral.points);
    const t2End: [number, number] = [r4(-t1Start[0]), r4(-b0 - leadLen)];
    const l1Pts = dedupePolyline([viaCenter, ...l1Core, t2End]);
    tracks.push({ layer: l1, widthMm: w, pointsLocal: l1Pts });

    return {
      tracks,
      viasLocal,
      t1Local: { x: t1Start[0], y: t1Start[1], layer: l0 },
      t2Local: { x: t2End[0], y: t2End[1], layer: l1 },
      innerAperture: { width: r3(innerApHalfX * 2), height: r3(innerApHalfY * 2) },
      effectiveTurnsTotal: r3(turns * 2),
      singleLayerTracks,
    };
  }

  /**
   * Exact geometric trim for outward CCW spiral (`pts` ending on South/North outer edge):
   * walks backward from the outer end to find the exact outermost-turn crossing of `x = targetX`
   * in the requested Y half-plane (`wantPositiveY`: true = North outer jump, false = South outer T2).
   */
  const trimOutwardSpiralAtAxis = (
    pts: ReadonlyArray<[number, number]>,
    targetX: number,
    wantPositiveY: boolean,
  ): Array<[number, number]> => {
    for (let i = pts.length - 1; i >= 1; i--) {
      const [x2, y2] = pts[i];
      const [x1, y1] = pts[i - 1];
      const midY = 0.5 * (y1 + y2);
      if (wantPositiveY ? midY <= 0 : midY >= 0) continue;
      const d1 = x1 - targetX;
      const d2 = x2 - targetX;
      if ((d1 >= 0 && d2 <= 0) || (d1 <= 0 && d2 >= 0)) {
        const denom = x2 - x1;
        const frac = Math.abs(denom) > 1e-9 ? clamp((targetX - x1) / denom, 0, 1) : 0.5;
        const crossY = r4(y1 + frac * (y2 - y1));
        return dedupePolyline([...pts.slice(0, i), [r4(targetX), crossY]]);
      }
    }
    const fallbackCut = Math.max(2, Math.round(pts.length * Math.max(0.5, (turns - 0.5) / Math.max(0.6, turns))));
    return pts.slice(0, fallbackCut);
  };

  // ---- Case C: 4 / 6 / 8-Layer Series-Aiding Coil with Zero-Short Through-Hole Vias ----
  // Pair p (0, 1, ...) consists of an Inward CCW layer (even idx) + Outward CCW layer (odd idx).
  // - Pair 0: L_in enters South-outer -> inner via at South hollow core -> L_out spirals CCW outward ->
  //   stops at North-outer and jogs OUTSIDE the coil perimeter to outer via (zero short with L0/L_last!).
  // - Pair 1 (rotated 180°): starts at North outer via -> spirals CCW inward -> inner via at North hollow core
  //   (opposite side from Pair 0 inner via!) -> spirals CCW outward -> exits South-outer Terminal 2!
  // - For 6L / 8L, intermediate pairs stagger inner via X/Y angles around the hollow core and outer vias
  //   along the North outer edge so no two through-hole vias ever collide.
  const trimmedSpiral = buildInwardCcwLocalSpiral({
    shape,
    a0,
    b0,
    pitch,
    turns,
    termHalfGap,
    cornerRadius,
    cornerStyle,
    segmentsPerTurn,
    trimOuterHalfTurn: true,
  });

  const outerJumpOffset = viaInsetFromInnerCopper;
  const outerNorthViaY = r4(b0 + outerJumpOffset);
  const t1Start: [number, number] = [r4(baseSpiral.points[0][0]), r4(-b0 - leadLen)];
  const t2End: [number, number] = [r4(-t1Start[0]), r4(-b0 - leadLen)];
  const numPairs = Math.ceil(layers.length / 2);
  let totalTurnsAcc = 0;
  let lastTerminal = { x: t2End[0], y: t2End[1], layer: layers[layers.length - 1] };

  for (let pIdx = 0; pIdx < numPairs; pIdx++) {
    const lIn = layers[pIdx * 2];
    const lOut = layers[pIdx * 2 + 1]; // may be undefined if odd layer count (3L/5L)
    const isFirstPair = pIdx === 0;
    const isLastPair = pIdx === numPairs - 1;
    const rotPair180 = pIdx % 2 === 1;

    // Inner hollow-core via position for this pair (staggered safely across hollow core)
    const staggerIdx = Math.floor(pIdx / 2);
    const xStagger = staggerIdx === 0 ? 0 : (staggerIdx % 2 === 1 ? 1 : -1) * Math.min(innerApHalfX * 0.45, viaPitchParallel * 1.4);
    const pairInnerVia: [number, number] = rotPair180
      ? [r4(-xStagger), r4(-safeViaCoreY)]
      : [r4(xStagger), r4(safeViaCoreY)];

    // Outer via entering this pair (if not first pair)
    const prevOuterX = r4((pIdx - 1 - (numPairs - 2) / 2) * (viaPitchParallel * Math.max(1, viaCount) + 0.8));
    const entryOuterVia: [number, number] = [prevOuterX, outerNorthViaY];

    // 1) Inward CCW layer (`lIn`)
    let inCorePts = isFirstPair ? baseSpiral.points : trimmedSpiral.points;
    let inTurns = isFirstPair ? turns : Math.max(0.5, turns - 0.5);
    if (rotPair180) {
      inCorePts = rotate180(baseSpiral.points);
      inTurns = turns;
    }
    const inStartPt: [number, number] = isFirstPair ? t1Start : entryOuterVia;
    tracks.push({
      layer: lIn,
      widthMm: w,
      pointsLocal: dedupePolyline([inStartPt, ...inCorePts, pairInnerVia]),
    });
    totalTurnsAcc += inTurns;

    if (lOut === undefined) {
      // Odd total layer count (e.g. 3L): drop return bridge from last inner via to South T2
      if (returnBridge && bridgeLayer !== null) {
        addParallelViaBank(pairInnerVia[0], pairInnerVia[1], 1, 0, lIn, bridgeLayer);
        tracks.push({
          layer: bridgeLayer,
          widthMm: w,
          pointsLocal: dedupePolyline([pairInnerVia, [t2End[0], pairInnerVia[1]], t2End]),
        });
        lastTerminal = { x: t2End[0], y: t2End[1], layer: bridgeLayer };
      } else {
        lastTerminal = { x: pairInnerVia[0], y: pairInnerVia[1], layer: lIn };
      }
      break;
    }

    // Inner transition via(s) between lIn -> lOut
    addParallelViaBank(pairInnerVia[0], pairInnerVia[1], 1, 0, lIn, lOut);

    // 2) Outward CCW layer (`lOut`)
    if (isLastPair) {
      // Exit cleanly at South Terminal 2!
      const outTurns = rotPair180 ? Math.max(0.5, turns - 0.5) : turns;
      const finalOutPts = rotPair180
        ? trimOutwardSpiralAtAxis(rotate180(mirrorXAndReverse(baseSpiral.points)), t2End[0], false)
        : mirrorXAndReverse(baseSpiral.points);
      tracks.push({
        layer: lOut,
        widthMm: w,
        pointsLocal: dedupePolyline([pairInnerVia, ...finalOutPts, t2End]),
      });
      totalTurnsAcc += outTurns;
      lastTerminal = { x: t2End[0], y: t2End[1], layer: lOut };
    } else {
      // Intermediate pair exits cleanly at North-outer via (`nextOuterVia`) outside outer copper!
      const nextOuterX = r4((pIdx - (numPairs - 2) / 2) * (viaPitchParallel * Math.max(1, viaCount) + 0.8));
      const nextOuterVia: [number, number] = [nextOuterX, outerNorthViaY];
      const fullOutPts = rotPair180
        ? rotate180(mirrorXAndReverse(baseSpiral.points))
        : mirrorXAndReverse(baseSpiral.points);
      const trimmedOut = rotPair180 ? fullOutPts : trimOutwardSpiralAtAxis(fullOutPts, nextOuterX, true);
      tracks.push({
        layer: lOut,
        widthMm: w,
        pointsLocal: dedupePolyline([pairInnerVia, ...trimmedOut, nextOuterVia]),
      });
      totalTurnsAcc += rotPair180 ? turns : Math.max(0.5, turns - 0.5);

      const nextLayerIn = layers[(pIdx + 1) * 2];
      addParallelViaBank(nextOuterVia[0], nextOuterVia[1], 1, 0, lOut, nextLayerIn);
    }
  }

  return {
    tracks,
    viasLocal,
    t1Local: { x: t1Start[0], y: t1Start[1], layer: layers[0] },
    t2Local: lastTerminal,
    innerAperture: { width: r3(innerApHalfX * 2), height: r3(innerApHalfY * 2) },
    effectiveTurnsTotal: r3(totalTurnsAcc),
    singleLayerTracks,
  };
}

// ---------------------------------------------------------------------------
// 3. Exact 3D Partial-Inductance Solver (Rosa/Greenhouse + Neumann 3D)
// ---------------------------------------------------------------------------

interface Seg3D {
  ax: number;
  ay: number;
  bx: number;
  by: number;
  z: number;
  ux: number; // unit direction x
  uy: number; // unit direction y
  len: number;
  w: number;
  t: number; // copper thickness mm
}

function layerZMm(layer: number, allLayers: ReadonlyArray<number>, boardThicknessMm: number): number {
  if (layer === 1) return 0;
  if (layer === 2) return boardThicknessMm;
  // Standard JLCPCB 4L/6L/8L symmetric stackup Z estimate
  const innerLayers = [...new Set(allLayers.filter((l) => l >= 15))].sort((a, b) => a - b);
  const idx = innerLayers.indexOf(layer);
  if (innerLayers.length <= 2) {
    // 4-layer (JLC3313/7628): Top=0, Inner1≈0.20mm, Inner2≈H-0.20mm, Bottom=H
    const prepreg = Math.min(0.21, boardThicknessMm * 0.14);
    return idx <= 0 ? prepreg : boardThicknessMm - prepreg;
  }
  // 6L/8L evenly distributed between outer prepregs
  const frac = (idx + 1) / (innerLayers.length + 1);
  return boardThicknessMm * frac;
}

function buildSegments3D(
  tracks: ReadonlyArray<{ layer: number; widthMm: number; pointsLocal: Array<[number, number]> }>,
  allLayers: ReadonlyArray<number>,
  boardThicknessMm: number,
  outerCopperMm: number,
  innerCopperMm: number,
): Seg3D[] {
  const segs: Seg3D[] = [];
  for (const tr of tracks) {
    const z = layerZMm(tr.layer, allLayers, boardThicknessMm);
    const t = tr.layer === 1 || tr.layer === 2 ? outerCopperMm : innerCopperMm;
    for (let i = 1; i < tr.pointsLocal.length; i++) {
      const [ax, ay] = tr.pointsLocal[i - 1];
      const [bx, by] = tr.pointsLocal[i];
      const dx = bx - ax;
      const dy = by - ay;
      const len = Math.hypot(dx, dy);
      if (len < 1e-4) continue;
      segs.push({ ax, ay, bx, by, z, ux: dx / len, uy: dy / len, len, w: tr.widthMm, t });
    }
  }
  return segs;
}

/** Rosa (1908) / Greenhouse (1974) flat rectangular conductor self-inductance in uH (mm units). */
function selfInductanceUh(len: number, w: number, t: number): number {
  const wt = Math.max(1e-4, w + t);
  const ratio = (2 * len) / wt;
  if (ratio <= 1.0) {
    // Very short stub fallback
    return 0.0002 * len * (Math.log(Math.max(1.01, ratio + 1)) + 0.25);
  }
  return 0.0002 * len * (Math.log(ratio) + 0.50049 + wt / (3 * len));
}

function parallelAntideriv(x: number, d: number): number {
  return x * Math.asinh(x / d) - Math.hypot(x, d);
}

/**
 * Exact Rosa / Grover / Greenhouse analytical mutual inductance (uH) between two parallel
 * straight segments in 3D space, including finite-width GMD correction for same-layer pairs.
 */
function parallelMutualInductanceUh(s1: Seg3D, s2: Seg3D, dotUnit: number): number {
  const sign = dotUnit >= 0 ? 1 : -1;
  // Project endpoints onto s1's unit axis (s1 runs from [0, len1])
  const rx = s2.ax - s1.ax;
  const ry = s2.ay - s1.ay;
  const p1 = rx * s1.ux + ry * s1.uy;
  const p2 = (s2.bx - s1.ax) * s1.ux + (s2.by - s1.ay) * s1.uy;
  const b1 = Math.min(p1, p2);
  const b2 = Math.max(p1, p2);

  // Perpendicular distance in XY and Z
  const dXY = Math.abs(rx * -s1.uy + ry * s1.ux);
  const dZ = Math.abs(s2.z - s1.z);
  let d = Math.hypot(dXY, dZ);
  const wAvg = 0.5 * (s1.w + s2.w);
  const tAvg = 0.5 * (s1.t + s2.t);
  const gmdFloor = 0.2235 * (wAvg + tAvg);

  if (d < gmdFloor) {
    d = gmdFloor;
  } else if (dZ < 1e-4 && d > wAvg) {
    // Greenhouse (1974) Eq. 7 GMD correction for finite-width coplanar strips
    const ratio = wAvg / d;
    const lnCorr = (ratio * ratio) / 12 + Math.pow(ratio, 4) / 60;
    d = d * Math.exp(-lnCorr);
  }

  const a1 = 0;
  const a2 = s1.len;
  const I =
    parallelAntideriv(b2 - a1, d) -
    parallelAntideriv(b2 - a2, d) -
    parallelAntideriv(b1 - a1, d) +
    parallelAntideriv(b1 - a2, d);
  return MU0_OVER_4PI_UH_PER_MM * sign * I;
}

// 2-point Gauss-Legendre nodes on [0, 1] (weights = 0.5 each -> 4 evaluations per non-parallel pair)
const GL2_A = 0.5 - 0.5 / Math.sqrt(3);
const GL2_B = 0.5 + 0.5 / Math.sqrt(3);
const GL2_T = [GL2_A, GL2_B] as const;

/**
 * 3D Neumann mutual inductance (uH) between two non-parallel straight segments using
 * Gauss-Legendre quadrature with conductor GMD regularization at shared vertices.
 */
function generalMutualInductanceUh(s1: Seg3D, s2: Seg3D, dotUnit: number): number {
  const dz2 = (s2.z - s1.z) * (s2.z - s1.z);
  const gmd = 0.2235 * (0.5 * (s1.w + s2.w) + 0.5 * (s1.t + s2.t));
  const reg2 = gmd * gmd;
  const d1x = s1.bx - s1.ax;
  const d1y = s1.by - s1.ay;
  const d2x = s2.bx - s2.ax;
  const d2y = s2.by - s2.ay;

  let sum = 0;
  for (let i = 0; i < 2; i++) {
    const t1 = GL2_T[i];
    const x1 = s1.ax + t1 * d1x;
    const y1 = s1.ay + t1 * d1y;
    for (let j = 0; j < 2; j++) {
      const t2 = GL2_T[j];
      const dx = x1 - (s2.ax + t2 * d2x);
      const dy = y1 - (s2.ay + t2 * d2y);
      sum += 1 / Math.sqrt(dx * dx + dy * dy + dz2 + reg2);
    }
  }
  // 0.25 = (0.5 * 0.5) Gauss-Legendre weights
  return MU0_OVER_4PI_UH_PER_MM * (s1.len * s2.len * dotUnit) * (0.25 * sum);
}

/**
 * Compute exact total 3D inductance (uH) of an arbitrary planar/multi-layer coil using
 * Greenhouse/Neumann partial-inductance summation: L = sum(L_i) + 2 * sum_{i<j}(M_ij).
 */
export function computeNeumannInductanceUh(segs: ReadonlyArray<Seg3D>): number {
  let lSelf = 0;
  let mSum = 0;
  const n = segs.length;
  for (let i = 0; i < n; i++) {
    const si = segs[i];
    lSelf += selfInductanceUh(si.len, si.w, si.t);
    for (let j = i + 1; j < n; j++) {
      const sj = segs[j];
      const dot = si.ux * sj.ux + si.uy * sj.uy;
      if (Math.abs(dot) < 1e-4) continue; // Orthogonal segments have 0 mutual inductance!
      if (Math.abs(Math.abs(dot) - 1) < 1e-3) {
        mSum += parallelMutualInductanceUh(si, sj, dot);
      } else {
        mSum += generalMutualInductanceUh(si, sj, dot);
      }
    }
  }
  return Math.max(0.001, lSelf + 2 * mSum);
}

/**
 * Mohan et al. (IEEE JSSC, Oct 1999) Current-Sheet reference formula for single-layer regular spirals.
 */
export function computeMohanReferenceUh(
  shape: CoilShape,
  outerW: number,
  outerH: number,
  turns: number,
  pitch: number,
): number | null {
  const aspect = Math.max(outerW, outerH) / Math.max(0.1, Math.min(outerW, outerH));
  if (aspect > 1.35) return null; // Mohan constants are defined for regular / near-square layouts
  const dOut = 0.5 * (outerW + outerH);
  const dIn = Math.max(0.5, dOut - 2 * turns * pitch);
  const dAvgM = 0.5 * (dOut + dIn) * 1e-3;
  const rho = clamp((dOut - dIn) / Math.max(1e-3, dOut + dIn), 0.01, 0.98);
  const coeffs: Record<string, [number, number, number, number]> = {
    rect: [1.27, 2.07, 0.18, 0.13],
    rounded_rect: [1.2, 2.15, 0.12, 0.15],
    racetrack: [1.1, 2.25, 0.05, 0.18],
    hexagon: [1.09, 2.23, 0.0, 0.17],
    octagon: [1.07, 2.29, 0.0, 0.19],
    circle: [1.0, 2.46, 0.0, 0.2],
    ellipse: [1.0, 2.46, 0.0, 0.2],
  };
  const [c1, c2, c3, c4] = coeffs[shape] ?? coeffs.rect;
  const mu0 = 4 * Math.PI * 1e-7;
  const lH = ((mu0 * turns * turns * dAvgM * c1) / 2) * (Math.log(c2 / rho) + c3 * rho + c4 * rho * rho);
  return Math.max(0.001, lH * 1e6);
}

function computeElectricalMetrics(args: {
  assembly: LocalCoilAssembly;
  shape: CoilShape;
  outerW: number;
  outerH: number;
  turnsPerLayer: number;
  w: number;
  s: number;
  layers: number[];
  copperOz: number;
  boardThicknessMm: number;
  substrateEr: number;
  freqMhz: number;
  chipCapPf?: number;
}): CoilElectricalReport {
  const {
    assembly,
    shape,
    outerW,
    outerH,
    turnsPerLayer,
    w,
    s,
    layers,
    copperOz,
    boardThicknessMm,
    substrateEr,
    freqMhz,
    chipCapPf,
  } = args;

  const outerCopperMm = copperOz * 0.0348;
  const innerCopperMm = Math.min(outerCopperMm, 0.5 * 0.0348);

  const allSegs = buildSegments3D(assembly.tracks, layers, boardThicknessMm, outerCopperMm, innerCopperMm);
  const singleSegs = buildSegments3D(
    assembly.singleLayerTracks,
    layers,
    boardThicknessMm,
    outerCopperMm,
    innerCopperMm,
  );

  const inductanceUh = computeNeumannInductanceUh(allSegs);
  const singleL = computeNeumannInductanceUh(singleSegs);
  const mohanRef = computeMohanReferenceUh(shape, outerW, outerH, turnsPerLayer, w + s);

  let couplingK: number | null = null;
  if (layers.length === 2 && singleL > 0) {
    // L_2L = 2 * L_1L * (1 + k) => k = L_2L / (2 * L_1L) - 1
    couplingK = clamp(inductanceUh / (2 * singleL) - 1, -0.99, 0.99);
  }

  // Total copper length & DC resistance (including copper weight per layer + via barrels)
  let totalLenMm = 0;
  let rdcOhm = 0;
  for (const seg of allSegs) {
    totalLenMm += seg.len;
    const areaM2 = (seg.w * 1e-3) * (seg.t * 1e-3);
    rdcOhm += (COPPER_RHO_25C * (seg.len * 1e-3)) / Math.max(1e-12, areaM2);
  }
  // Via barrel resistance (~1.5 mOhm per standard via)
  rdcOhm += assembly.viasLocal.length * 0.0015;

  // Skin depth & AC resistance estimate at operating frequency
  const freqHz = Math.max(1e3, freqMhz * 1e6);
  const mu0 = 4 * Math.PI * 1e-7;
  const skinDepthM = Math.sqrt(COPPER_RHO_25C / (Math.PI * freqHz * mu0));
  const skinDepthUm = skinDepthM * 1e6;
  const avgT = layers.some((l) => l >= 15) ? 0.5 * (outerCopperMm + innerCopperMm) : outerCopperMm;
  const tOverDelta = (avgT * 1e-3) / Math.max(1e-9, skinDepthM);
  const skinFactor = tOverDelta > 0.5 ? tOverDelta / Math.max(1e-6, 1 - Math.exp(-tOverDelta)) : 1.0;
  // Mild proximity effect factor (stronger at MHz frequencies with tight turn spacing)
  const proxFactor = 1.0 + 0.18 * Math.min(1.5, w / Math.max(0.1, s)) * Math.min(1.0, freqMhz / 13.56);
  const racOhm = rdcOhm * skinFactor * proxFactor;

  const omega = 2 * Math.PI * freqHz;
  const lH = inductanceUh * 1e-6;
  const estimatedQ = (omega * lH) / Math.max(1e-4, racOhm);

  // Parasitic capacitance estimate:
  // 1) Coplanar inter-turn capacitance on FR4 (effective ε_r ≈ (1 + ε_r)/2 for outer layers)
  // 2) Inter-layer parallel-plate overlap capacitance for multi-layer stacked windings (scaled by voltage distribution factor 1/3)
  const epsEff = 0.5 * (1 + substrateEr);
  const singleLenMm = singleSegs.reduce((acc, sg) => acc + sg.len, 0);
  const turnRatio = Math.max(0, turnsPerLayer - 1) / Math.max(1, turnsPerLayer);
  const cInterTurnPf =
    layers.length *
    turnRatio *
    singleLenMm *
    EPS0_PF_PER_MM *
    (epsEff * (outerCopperMm / Math.max(0.08, s)) + 0.42 * epsEff * Math.log(1 + (2 * w) / Math.max(0.08, s)));
  let cInterLayerPf = 0;
  for (let i = 0; i < layers.length - 1; i++) {
    const dz = Math.max(0.08, Math.abs(layerZMm(layers[i + 1], layers, boardThicknessMm) - layerZMm(layers[i], layers, boardThicknessMm)));
    const overlapAreaMm2 = singleLenMm * w;
    // Distributed voltage factor (~1/3 for series-aiding stacked spiral turns)
    cInterLayerPf += (1 / 3) * EPS0_PF_PER_MM * substrateEr * (overlapAreaMm2 / dz);
  }
  // Equivalent parallel self-capacitance (divided by N² series-turn scaling for coplanar part, dominated by inter-layer)
  const parasiticCapPf = Math.max(0.3, cInterTurnPf / Math.max(1, turnsPerLayer) + cInterLayerPf);
  const srfMhz = 1 / (2 * Math.PI * Math.sqrt(lH * parasiticCapPf * 1e-12)) / 1e6;

  // Resonant tuning capacitance at freq_mhz: C_res = 1 / ((2*pi*f)^2 * L)
  const cResF = 1 / (omega * omega * lH);
  const resonantCapPf = cResF * 1e12;
  const suggestedExtCapPf =
    typeof chipCapPf === 'number' && Number.isFinite(chipCapPf)
      ? r2(resonantCapPf - chipCapPf - parasiticCapPf)
      : null;

  // IPC-2152 / IPC-2221 outer-layer current capacity estimate (A) at ΔT = 10°C and 20°C
  const areaMil2 = (w / 0.0254) * (outerCopperMm / 0.0254);
  const i10 = 0.048 * Math.pow(10, 0.44) * Math.pow(Math.max(1, areaMil2), 0.725);
  const i20 = 0.048 * Math.pow(20, 0.44) * Math.pow(Math.max(1, areaMil2), 0.725);

  return {
    inductance_uh: r3(inductanceUh),
    mohan_reference_uh: mohanRef !== null ? r3(mohanRef) : null,
    coupling_factor_k: couplingK !== null ? r3(couplingK) : null,
    single_layer_inductance_uh: r3(singleL),
    total_length_mm: r2(totalLenMm),
    rdc_ohm: r3(rdcOhm),
    rac_ohm: r3(racOhm),
    skin_depth_um: r2(skinDepthUm),
    estimated_q: r2(estimatedQ),
    parasitic_capacitance_pf: r2(parasiticCapPf),
    srf_mhz: r2(srfMhz),
    freq_mhz: r4(freqMhz),
    resonant_capacitance_pf: r2(resonantCapPf),
    resonant_capacitance_nf: r4(resonantCapPf / 1000),
    suggested_external_cap_pf: suggestedExtCapPf,
    ipc2152_current_10c_a: r2(i10),
    ipc2152_current_20c_a: r2(i20),
  };
}

// ---------------------------------------------------------------------------
// 4. Keepout Polygon Builder & Obstacle / Board Containment Auditor
// ---------------------------------------------------------------------------

function buildKeepoutPolygonLocal(
  shape: CoilShape,
  outerW: number,
  outerH: number,
  marginMm: number,
  cornerRadius: number,
): Array<[number, number]> {
  const hw = outerW * 0.5 + marginMm;
  const hh = outerH * 0.5 + marginMm;
  if (shape === 'circle' || shape === 'ellipse') {
    const steps = 48;
    const pts: Array<[number, number]> = [];
    for (let i = 0; i < steps; i++) {
      const ang = (i * 2 * Math.PI) / steps;
      pts.push([r4(hw * Math.cos(ang)), r4(hh * Math.sin(ang))]);
    }
    return pts;
  }
  if (shape === 'octagon' || shape === 'hexagon') {
    const sides = shape === 'hexagon' ? 6 : 8;
    const cosHalf = Math.cos(Math.PI / sides);
    const apothem = Math.min(hw, hh);
    const sx = hw / Math.max(0.5, apothem);
    const sy = hh / Math.max(0.5, apothem);
    const rV = apothem / cosHalf;
    const startAng = -Math.PI / 2 + Math.PI / sides;
    const pts: Array<[number, number]> = [];
    for (let i = 0; i < sides; i++) {
      const ang = startAng + (i * 2 * Math.PI) / sides;
      pts.push([r4(rV * Math.cos(ang) * sx), r4(rV * Math.sin(ang) * sy)]);
    }
    return pts;
  }
  const cr =
    shape === 'racetrack'
      ? Math.min(hw, hh) * 0.99
      : shape === 'rounded_rect'
        ? clamp(cornerRadius + marginMm, 0, Math.min(hw, hh) * 0.99)
        : 0;
  if (cr > 0.2) {
    const pts: Array<[number, number]> = [];
    appendRoundedCorner(pts, hw - cr, -hh + cr, cr, -Math.PI / 2, 0, 4);
    appendRoundedCorner(pts, hw - cr, hh - cr, cr, 0, Math.PI / 2, 4);
    appendRoundedCorner(pts, -hw + cr, hh - cr, cr, Math.PI / 2, Math.PI, 4);
    appendRoundedCorner(pts, -hw + cr, -hh + cr, cr, Math.PI, 1.5 * Math.PI, 4);
    return dedupePolyline(pts);
  }
  return [
    [r4(-hw), r4(-hh)],
    [r4(hw), r4(-hh)],
    [r4(hw), r4(hh)],
    [r4(-hw), r4(hh)],
  ];
}

function pointToSegDistMm(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const vx = bx - ax;
  const vy = by - ay;
  const l2 = vx * vx + vy * vy;
  if (l2 <= 1e-12) return Math.hypot(px - ax, py - ay);
  const t = clamp(((px - ax) * vx + (py - ay) * vy) / l2, 0, 1);
  return Math.hypot(px - (ax + t * vx), py - (ay + t * vy));
}

function auditCoilCollisions(
  scene: Scene,
  tracks: ReadonlyArray<PcbTrackAddOp>,
  vias: ReadonlyArray<PcbViaAddOp>,
  coilNet: string,
  edgeClearanceMm: number,
  skipPadKeys: ReadonlySet<string>,
): CoilCollisionItem[] {
  const collisions: CoilCollisionItem[] = [];
  const hasOutline = !scene.outlineMissing && scene.board.maxXNm > scene.board.minXNm && scene.board.maxYNm > scene.board.minYNm;
  const edgeNm = Math.round(edgeClearanceMm * 1e6);
  const bPoly =
    scene.boardPolygon && scene.boardPolygon.length >= 3
      ? scene.boardPolygon
      : [
          { xNm: scene.board.minXNm, yNm: scene.board.minYNm },
          { xNm: scene.board.maxXNm, yNm: scene.board.minYNm },
          { xNm: scene.board.maxXNm, yNm: scene.board.maxYNm },
          { xNm: scene.board.minXNm, yNm: scene.board.maxYNm },
        ];
  const bHoles = scene.boardHoles ?? [];

  let outOfBoardCount = 0;
  let holeHitCount = 0;

  // 1) Board outline & board cutout / mounting hole check on sampled vertices & vias
  if (hasOutline) {
    const checkPt = (xMm: number, yMm: number, halfW: number, label: string) => {
      const marginNm = edgeNm + Math.round(halfW * 1e6);
      const box = {
        minXNm: Math.round(xMm * 1e6) - 1,
        minYNm: Math.round(yMm * 1e6) - 1,
        maxXNm: Math.round(xMm * 1e6) + 1,
        maxYNm: Math.round(yMm * 1e6) + 1,
      };
      if (!boxInsideBoardPolygonNm(box, bPoly, [], marginNm)) {
        outOfBoardCount++;
        if (outOfBoardCount <= 3) {
          collisions.push({
            kind: 'board_outline',
            severity: 'error',
            message: `${label} 超出板框安全铜距 (${edgeClearanceMm.toFixed(2)} mm) @ (${r2(xMm)}, ${r2(yMm)})`,
            x_mm: r3(xMm),
            y_mm: r3(yMm),
          });
        }
      } else if (bHoles.length > 0 && !boxInsideBoardPolygonNm(box, bPoly, bHoles, marginNm)) {
        holeHitCount++;
        if (holeHitCount <= 3) {
          collisions.push({
            kind: 'board_hole',
            severity: 'error',
            message: `${label} 侵入安装孔/板内挖槽净空 @ (${r2(xMm)}, ${r2(yMm)})`,
            x_mm: r3(xMm),
            y_mm: r3(yMm),
          });
        }
      }
    };
    for (const v of vias) checkPt(v.xMm, v.yMm, v.diameterMm * 0.5, '线圈过孔');
    for (const tr of tracks) {
      for (const [x, y] of tr.pointsMm) {
        checkPt(x, y, tr.widthMm * 0.5, `L${tr.layer} 线圈走线`);
        if (outOfBoardCount >= 3 && holeHitCount >= 3) break;
      }
    }
  }

  // 2) Via-in-pad & pad clearance check against all active parts
  const normNet = coilNet.trim().toUpperCase();
  const hitRefs = new Set<string>();
  for (const part of scene.parts) {
    if (part.addIntoBom === false) continue;
    for (const pin of part.pins) {
      const pKey = `${part.ref.trim().toUpperCase()}.${pin.number.trim().toUpperCase()}`;
      const pMinX = pin.bounds.minXNm / 1e6;
      const pMinY = pin.bounds.minYNm / 1e6;
      const pMaxX = pin.bounds.maxXNm / 1e6;
      const pMaxY = pin.bounds.maxYNm / 1e6;
      const pCx = (pMinX + pMaxX) * 0.5;
      const pCy = (pMinY + pMaxY) * 0.5;
      const isSameNet = pin.net.trim().toUpperCase() === normNet;

      for (const v of vias) {
        const rad = v.diameterMm * 0.5 + 0.12;
        if (v.xMm >= pMinX - rad && v.xMm <= pMaxX + rad && v.yMm >= pMinY - rad && v.yMm <= pMaxY + rad) {
          collisions.push({
            kind: 'via_in_pad',
            severity: 'error',
            ref: part.ref,
            message: `线圈过孔 @ (${r2(v.xMm)}, ${r2(v.yMm)}) 与 ${part.ref}.${pin.number} 焊盘冲突`,
            x_mm: r3(v.xMm),
            y_mm: r3(v.yMm),
          });
        }
      }

      if (skipPadKeys.has(pKey) && isSameNet) continue;
      if (isSameNet) continue; // Same-net pad connection is permissible for tracks
      for (const tr of tracks) {
        const pinThru = pin.layer === 12 || pin.layer === 3 || (pin.layer !== 1 && pin.layer !== 2);
        if (!pinThru && pin.layer !== tr.layer) continue;
        const padR = Math.max(pMaxX - pMinX, pMaxY - pMinY) * 0.5 + tr.widthMm * 0.5 + 0.12;
        let hit = false;
        for (let i = 1; i < tr.pointsMm.length; i++) {
          const [ax, ay] = tr.pointsMm[i - 1];
          const [bx, by] = tr.pointsMm[i];
          if (pointToSegDistMm(pCx, pCy, ax, ay, bx, by) < padR) {
            hit = true;
            break;
          }
        }
        if (hit && !hitRefs.has(`${part.ref}:${pin.number}`)) {
          hitRefs.add(`${part.ref}:${pin.number}`);
          collisions.push({
            kind: 'pad_overlap',
            severity: 'error',
            ref: part.ref,
            message: `L${tr.layer} 线圈走线擦碰异网焊盘 ${part.ref}.${pin.number} (${pin.net || 'NC'})`,
            x_mm: r3(pCx),
            y_mm: r3(pCy),
          });
          if (collisions.length >= 20) return collisions;
        }
      }
    }
  }

  return collisions;
}

// ---------------------------------------------------------------------------
// 5. High-Contrast Multimodal Visual Preview Renderer (`@napi-rs/canvas`)
// ---------------------------------------------------------------------------

const LAYER_COLORS: Record<number, string> = {
  1: '#EF4444', // Top: crimson red
  2: '#3B82F6', // Bottom: electric blue
  15: '#F59E0B', // Inner1: amber gold
  16: '#10B981', // Inner2: emerald
  17: '#A855F7', // Inner3: violet
  18: '#06B6D4', // Inner4: cyan
  19: '#EC4899', // Inner5: pink
  20: '#84CC16', // Inner6: lime
};

async function renderCoilPreviewPng(args: {
  scene: Scene;
  coil: Omit<GeneratedPlanarCoil, 'previewPngBase64'>;
}): Promise<string | undefined> {
  try {
    const { createCanvas } = await import('@napi-rs/canvas');
    const { scene, coil } = args;

    // Compute world viewport bounding box encompassing board (if valid) and coil
    let minX = coil.center_mm.x - coil.outer_mm.width * 0.65 - 4;
    let maxX = coil.center_mm.x + coil.outer_mm.width * 0.65 + 4;
    let minY = coil.center_mm.y - coil.outer_mm.height * 0.65 - 4;
    let maxY = coil.center_mm.y + coil.outer_mm.height * 0.65 + 4;

    if (!scene.outlineMissing && scene.board.maxXNm > scene.board.minXNm && scene.board.maxYNm > scene.board.minYNm) {
      const bMinX = scene.board.minXNm / 1e6;
      const bMaxX = scene.board.maxXNm / 1e6;
      const bMinY = scene.board.minYNm / 1e6;
      const bMaxY = scene.board.maxYNm / 1e6;
      // Include full board when reasonable aspect ratio, else zoom generously around coil
      minX = Math.min(minX, bMinX - 2);
      maxX = Math.max(maxX, bMaxX + 2);
      minY = Math.min(minY, bMinY - 2);
      maxY = Math.max(maxY, bMaxY + 2);
    }

    const spanW = Math.max(10, maxX - minX);
    const spanH = Math.max(10, maxY - minY);
    const headerH = 54;
    const footerH = 32;
    const padPx = 38;
    const maxCanvasW = 920;
    const maxCanvasH = 680;
    const scale = Math.min((maxCanvasW - padPx * 2) / spanW, (maxCanvasH - headerH - footerH - padPx * 2) / spanH);
    const drawW = Math.round(spanW * scale);
    const drawH = Math.round(spanH * scale);
    const widthPx = Math.max(540, drawW + padPx * 2);
    const heightPx = Math.max(400, drawH + headerH + footerH + padPx * 2);
    const ox = (widthPx - drawW) * 0.5;
    const oy = headerH + (heightPx - headerH - footerH - drawH) * 0.5;

    // EasyEDA Pro Y-up -> Canvas Y-down
    const wx = (xMm: number) => ox + (xMm - minX) * scale;
    const wy = (yMm: number) => oy + (maxY - yMm) * scale;

    const canvas = createCanvas(widthPx, heightPx);
    const ctx = canvas.getContext('2d');

    // Background
    ctx.fillStyle = '#0B1220';
    ctx.fillRect(0, 0, widthPx, heightPx);

    // Subtle 5mm / 10mm grid
    const gridStep = spanW > 80 ? 10 : 5;
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.10)';
    ctx.lineWidth = 1;
    for (let gx = Math.ceil(minX / gridStep) * gridStep; gx <= maxX; gx += gridStep) {
      ctx.beginPath();
      ctx.moveTo(wx(gx), oy);
      ctx.lineTo(wx(gx), oy + drawH);
      ctx.stroke();
    }
    for (let gy = Math.ceil(minY / gridStep) * gridStep; gy <= maxY; gy += gridStep) {
      ctx.beginPath();
      ctx.moveTo(ox, wy(gy));
      ctx.lineTo(ox + drawW, wy(gy));
      ctx.stroke();
    }

    // Board substrate & outline
    if (!scene.outlineMissing && scene.board.maxXNm > scene.board.minXNm) {
      const poly =
        scene.boardPolygon && scene.boardPolygon.length >= 3
          ? scene.boardPolygon.map((pt) => [pt.xNm / 1e6, pt.yNm / 1e6] as [number, number])
          : [
              [scene.board.minXNm / 1e6, scene.board.minYNm / 1e6] as [number, number],
              [scene.board.maxXNm / 1e6, scene.board.minYNm / 1e6] as [number, number],
              [scene.board.maxXNm / 1e6, scene.board.maxYNm / 1e6] as [number, number],
              [scene.board.minXNm / 1e6, scene.board.maxYNm / 1e6] as [number, number],
            ];
      ctx.fillStyle = '#0F2A1E';
      ctx.strokeStyle = '#EAB308';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      poly.forEach(([px, py], i) => {
        if (i === 0) ctx.moveTo(wx(px), wy(py));
        else ctx.lineTo(wx(px), wy(py));
      });
      ctx.closePath();
      ctx.fill();
      ctx.stroke();

      for (const hole of scene.boardHoles ?? []) {
        if (hole.length < 3) continue;
        ctx.fillStyle = '#0B1220';
        ctx.strokeStyle = '#94A3B8';
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        hole.forEach((pt, i) => {
          const x = wx(pt.xNm / 1e6);
          const y = wy(pt.yNm / 1e6);
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        });
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      }
    }

    // Existing parts (dim translucent reference)
    for (const part of scene.parts) {
      if (part.addIntoBom === false) continue;
      const x1 = wx(part.bounds.minXNm / 1e6);
      const y1 = wy(part.bounds.maxYNm / 1e6);
      const wPx = Math.max(2, (part.bounds.maxXNm - part.bounds.minXNm) / 1e6 * scale);
      const hPx = Math.max(2, (part.bounds.maxYNm - part.bounds.minYNm) / 1e6 * scale);
      ctx.fillStyle = 'rgba(148, 163, 184, 0.16)';
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.45)';
      ctx.lineWidth = 1;
      ctx.fillRect(x1, y1, wPx, hPx);
      ctx.strokeRect(x1, y1, wPx, hPx);
      for (const pin of part.pins) {
        ctx.fillStyle = 'rgba(234, 179, 8, 0.55)';
        ctx.fillRect(
          wx(pin.bounds.minXNm / 1e6),
          wy(pin.bounds.maxYNm / 1e6),
          Math.max(1.5, ((pin.bounds.maxXNm - pin.bounds.minXNm) / 1e6) * scale),
          Math.max(1.5, ((pin.bounds.maxYNm - pin.bounds.minYNm) / 1e6) * scale),
        );
      }
    }

    // Keepout / prohibit-pour zone
    if (coil.keepout_polygon_mm && coil.keepout_polygon_mm.length >= 3) {
      ctx.save();
      ctx.fillStyle = 'rgba(20, 184, 166, 0.10)';
      ctx.strokeStyle = '#14B8A6';
      ctx.lineWidth = 1.4;
      ctx.setLineDash([6, 4]);
      ctx.beginPath();
      coil.keepout_polygon_mm.forEach(([px, py], i) => {
        if (i === 0) ctx.moveTo(wx(px), wy(py));
        else ctx.lineTo(wx(px), wy(py));
      });
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }

    // Coil tracks (draw bottom/inner layers first, Top L1 on top for visual clarity)
    const sortedTracks = (coil.patch.addTracks ?? []).slice().sort((a, b) => {
      const rank = (l: number) => (l === 1 ? 100 : l === 2 ? 1 : l);
      return rank(a.layer) - rank(b.layer);
    });
    for (const tr of sortedTracks) {
      if (tr.pointsMm.length < 2) continue;
      ctx.save();
      ctx.strokeStyle = LAYER_COLORS[tr.layer] ?? '#F472B6';
      ctx.lineWidth = Math.max(1.4, tr.widthMm * scale);
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      if (tr.layer === 2) ctx.globalAlpha = 0.85;
      ctx.beginPath();
      tr.pointsMm.forEach(([px, py], i) => {
        if (i === 0) ctx.moveTo(wx(px), wy(py));
        else ctx.lineTo(wx(px), wy(py));
      });
      ctx.stroke();
      ctx.restore();
    }

    // Transition vias
    for (const v of coil.patch.addVias ?? []) {
      const vx = wx(v.xMm);
      const vy = wy(v.yMm);
      const rOut = Math.max(2.5, (v.diameterMm * 0.5) * scale);
      const rHole = Math.max(1.2, (v.holeMm * 0.5) * scale);
      ctx.fillStyle = '#FACC15';
      ctx.beginPath();
      ctx.arc(vx, vy, rOut, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#0B1220';
      ctx.beginPath();
      ctx.arc(vx, vy, rHole, 0, Math.PI * 2);
      ctx.fill();
    }

    // Terminal badges T1 / T2 (align away from midpoint so labels never collide)
    const midTx = 0.5 * (coil.terminals[0].x_mm + coil.terminals[1].x_mm);
    for (const term of coil.terminals) {
      const tx = wx(term.x_mm);
      const ty = wy(term.y_mm);
      ctx.fillStyle = term.label === 'T1' ? '#22C55E' : '#38BDF8';
      ctx.beginPath();
      ctx.arc(tx, ty, 5, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#FFFFFF';
      ctx.font = 'bold 11px sans-serif';
      const placeLeft = term.x_mm < midTx - 0.01 || (Math.abs(term.x_mm - midTx) <= 0.01 && term.label === 'T2');
      ctx.textAlign = placeLeft ? 'right' : 'left';
      ctx.fillText(`${term.label}(L${term.layer})`, placeLeft ? tx - 8 : tx + 8, ty + 4);
    }
    ctx.textAlign = 'left';

    // Collision markers (fluorescent magenta)
    for (const col of coil.collisions) {
      const cx = wx(col.x_mm);
      const cy = wy(col.y_mm);
      ctx.strokeStyle = '#FF006E';
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.arc(cx, cy, 8, 0, Math.PI * 2);
      ctx.stroke();
    }

    // Header HUD
    ctx.fillStyle = '#111827';
    ctx.fillRect(0, 0, widthPx, headerH);
    ctx.fillStyle = '#F8FAFC';
    ctx.font = 'bold 14px sans-serif';
    const e = coil.electrical;
    const capStr =
      e.resonant_capacitance_pf >= 1000
        ? `${e.resonant_capacitance_nf} nF`
        : `${e.resonant_capacitance_pf} pF`;
    ctx.fillText(
      `PCB COIL · ${coil.preset.toUpperCase()} (${coil.shape}) · L=${e.inductance_uh} uH · ${coil.turns_per_layer}T×${coil.layers.length}L`,
      16,
      22,
    );
    ctx.fillStyle = '#94A3B8';
    ctx.font = '12px sans-serif';
    ctx.fillText(
      `OD=${coil.outer_mm.width}×${coil.outer_mm.height}mm · W/S=${coil.track_width_mm}/${coil.track_spacing_mm}mm · Rdc=${e.rdc_ohm}Ω · Q≈${e.estimated_q} · Cres@${e.freq_mhz}MHz=${capStr} · SRF≈${e.srf_mhz}MHz`,
      16,
      42,
    );

    // Footer legend
    ctx.fillStyle = '#111827';
    ctx.fillRect(0, heightPx - footerH, widthPx, footerH);
    let lx = 16;
    const usedLayers = [...new Set((coil.patch.addTracks ?? []).map((t) => t.layer))];
    ctx.font = '11px sans-serif';
    for (const l of usedLayers) {
      ctx.fillStyle = LAYER_COLORS[l] ?? '#F472B6';
      ctx.fillRect(lx, heightPx - 20, 12, 8);
      ctx.fillStyle = '#E2E8F0';
      const lName = l === 1 ? 'L1 Top' : l === 2 ? 'L2 Bot' : `L${l} Inner`;
      ctx.fillText(lName, lx + 16, heightPx - 12);
      lx += 78;
    }
    if (coil.keepout_polygon_mm) {
      ctx.strokeStyle = '#14B8A6';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(lx, heightPx - 20, 12, 8);
      ctx.fillStyle = '#99F6E4';
      ctx.fillText('No-Pour Keepout', lx + 16, heightPx - 12);
      lx += 120;
    }
    if (coil.collisions.length > 0) {
      ctx.fillStyle = '#FF006E';
      ctx.fillText(`⚠ ${coil.collisions.length} collision(s)`, widthPx - 130, heightPx - 12);
    }

    return canvas.toBuffer('image/png').toString('base64');
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// 6. Preset Resolution & Main Public Entrypoint (`buildPlanarCoilPatchFromScene`)
// ---------------------------------------------------------------------------

interface PresetDefaults {
  shape: CoilShape;
  net: string;
  outerW: number;
  outerH: number;
  cornerRadius: number;
  trackWidth: number;
  trackSpacing: number;
  layers: number[];
  freqMhz: number;
  targetUh?: number;
  viaCount: number;
  keepoutMargin: number;
}

function getPresetDefaults(preset: CoilPreset): PresetDefaults {
  switch (preset) {
    case 'nfc_13m56':
      return {
        shape: 'rounded_rect',
        net: 'NFC_ANT',
        outerW: 40,
        outerH: 28,
        cornerRadius: 3.0,
        trackWidth: 0.4,
        trackSpacing: 0.3,
        layers: [1],
        freqMhz: 13.56,
        targetUh: 2.0,
        viaCount: 1,
        keepoutMargin: 2.0,
      };
    case 'qi_rx':
    case 'wireless_charging_rx':
      return {
        shape: 'circle',
        net: 'WPC_COIL',
        outerW: 36,
        outerH: 36,
        cornerRadius: 0,
        trackWidth: 0.5,
        trackSpacing: 0.25,
        layers: [1, 2],
        freqMhz: 0.15,
        targetUh: 10.0,
        viaCount: 2,
        keepoutMargin: 1.5,
      };
    case 'qi_tx':
    case 'wireless_charging_tx':
      return {
        shape: 'circle',
        net: 'WPC_TX_COIL',
        outerW: 43,
        outerH: 43,
        cornerRadius: 0,
        trackWidth: 0.8,
        trackSpacing: 0.25,
        layers: [1, 2],
        freqMhz: 0.125,
        targetUh: 6.3,
        viaCount: 3,
        keepoutMargin: 2.0,
      };
    case 'rfid_125khz':
      return {
        shape: 'circle',
        net: 'RFID_COIL',
        outerW: 40,
        outerH: 40,
        cornerRadius: 0,
        trackWidth: 0.2,
        trackSpacing: 0.2,
        layers: [1, 2],
        freqMhz: 0.125,
        viaCount: 1,
        keepoutMargin: 1.5,
      };
    case 'custom':
    default:
      return {
        shape: 'rounded_rect',
        net: 'PCB_COIL',
        outerW: 30,
        outerH: 30,
        cornerRadius: 2.0,
        trackWidth: 0.4,
        trackSpacing: 0.3,
        layers: [1],
        freqMhz: 13.56,
        viaCount: 1,
        keepoutMargin: 1.5,
      };
  }
}

function findScenePin(scene: Scene, padRef?: CoilPadRef) {
  if (!padRef || !padRef.ref?.trim()) return null;
  const rKey = padRef.ref.trim().toUpperCase();
  const part = scene.parts.find((p) => p.ref.trim().toUpperCase() === rKey);
  if (!part) return null;
  if (padRef.pin?.trim()) {
    const pKey = padRef.pin.trim().toUpperCase();
    const pin = part.pins.find((pn) => pn.number.trim().toUpperCase() === pKey);
    return pin ? { part, pin } : null;
  }
  return part.pins[0] ? { part, pin: part.pins[0] } : null;
}

export async function buildPlanarCoilPatchFromScene(
  scene: Scene,
  rawParams: Record<string, unknown>,
): Promise<GeneratedPlanarCoil> {
  const params = rawParams as unknown as PlanarCoilParams;
  const presetRaw = typeof params.preset === 'string' ? params.preset.trim().toLowerCase() : 'custom';
  const preset: CoilPreset =
    presetRaw === 'nfc_13m56' ||
    presetRaw === 'qi_rx' ||
    presetRaw === 'wireless_charging_rx' ||
    presetRaw === 'qi_tx' ||
    presetRaw === 'wireless_charging_tx' ||
    presetRaw === 'rfid_125khz'
      ? presetRaw
      : 'custom';
  const defaults = getPresetDefaults(preset);

  const shapeRaw = typeof params.shape === 'string' ? params.shape.trim().toLowerCase() : defaults.shape;
  const shape: CoilShape =
    shapeRaw === 'rect' ||
    shapeRaw === 'rounded_rect' ||
    shapeRaw === 'racetrack' ||
    shapeRaw === 'circle' ||
    shapeRaw === 'ellipse' ||
    shapeRaw === 'octagon' ||
    shapeRaw === 'hexagon'
      ? shapeRaw
      : defaults.shape;

  const warnings: string[] = [];

  // Optional start/end pad resolution
  const startPinHit = findScenePin(scene, params.connect_start_pad);
  const endPinHit = findScenePin(scene, params.connect_end_pad);
  const skipPadKeys = new Set<string>();
  if (startPinHit) skipPadKeys.add(`${startPinHit.part.ref.toUpperCase()}.${startPinHit.pin.number.toUpperCase()}`);
  if (endPinHit) skipPadKeys.add(`${endPinHit.part.ref.toUpperCase()}.${endPinHit.pin.number.toUpperCase()}`);

  const resolvedNet =
    (typeof params.net === 'string' && params.net.trim() ? params.net.trim() : '') ||
    (startPinHit?.pin.net?.trim() || '') ||
    defaults.net;

  if (
    startPinHit &&
    endPinHit &&
    startPinHit.pin.net.trim() &&
    endPinHit.pin.net.trim() &&
    startPinHit.pin.net.trim().toUpperCase() !== endPinHit.pin.net.trim().toUpperCase()
  ) {
    warnings.push(
      `起点焊盘 ${startPinHit.part.ref}.${startPinHit.pin.number}(${startPinHit.pin.net}) 与终点焊盘 ${endPinHit.part.ref}.${endPinHit.pin.number}(${endPinHit.pin.net}) 属于不同网络：平面铜线圈在直流下为连续导体，直接短接两网会触发嘉立创 DRC 短路。已将线圈整体归属网络 "${resolvedNet}" 并停在端口 T1/T2；建议在原理图使用 2 脚线圈封装或 0Ω/短接符 Net-Tie，或在对称双半圈中点串入调谐电容。`,
    );
  }

  // Board center fallback (handles EasyEDA Pro's -Y quadrant seamlessly)
  const boardCenterX =
    scene.board.maxXNm > scene.board.minXNm ? (scene.board.minXNm + scene.board.maxXNm) / 2e6 : 25;
  const boardCenterY =
    scene.board.maxYNm > scene.board.minYNm ? (scene.board.minYNm + scene.board.maxYNm) / 2e6 : -25;
  const centerX = finiteNum(params.center_x_mm, boardCenterX);
  const centerY = finiteNum(params.center_y_mm, boardCenterY);

  // Outer dimensions
  const explicitDiam =
    typeof params.outer_diameter_mm === 'number' && Number.isFinite(params.outer_diameter_mm)
      ? params.outer_diameter_mm
      : undefined;
  const outerW = clamp(finiteNum(params.outer_width_mm, explicitDiam ?? defaults.outerW), 4, 300);
  const outerH = clamp(
    finiteNum(params.outer_height_mm, explicitDiam ?? (shape === 'circle' ? outerW : defaults.outerH)),
    4,
    300,
  );
  const effectiveOuterW = shape === 'circle' ? Math.min(outerW, outerH) : outerW;
  const effectiveOuterH = shape === 'circle' ? effectiveOuterW : outerH;

  const trackWidth = clamp(finiteNum(params.track_width_mm, defaults.trackWidth), 0.1, 10.0);
  const trackSpacing = clamp(finiteNum(params.track_spacing_mm, defaults.trackSpacing), 0.1, 10.0);
  const pitch = trackWidth + trackSpacing;
  const cornerRadius = finiteNum(params.corner_radius_mm, defaults.cornerRadius);
  const cornerStyle: 'chamfer' | 'arc' | 'sharp' =
    params.corner_style === 'arc' || params.corner_style === 'sharp' || params.corner_style === 'chamfer'
      ? params.corner_style
      : shape === 'rect'
        ? 'chamfer'
        : 'arc';

  // Copper layers
  const rawLayers = Array.isArray(params.layers)
    ? params.layers.map(Number).filter(isCopperLayerValid)
    : defaults.layers;
  const layers = [...new Set(rawLayers)];
  if (layers.length === 0) {
    throw new Error('coil.planar_spiral: layers 须至少包含一个有效铜层（1=Top, 2=Bottom, 15..20=Inner1..Inner6）');
  }
  const returnBridge = params.return_bridge !== false;
  const bridgeLayer =
    layers.length % 2 === 1 && returnBridge
      ? isCopperLayerValid(Number(params.bridge_layer)) && Number(params.bridge_layer) !== layers[layers.length - 1]
        ? Number(params.bridge_layer)
        : layers[layers.length - 1] === 1
          ? 2
          : 1
      : null;

  // Via specification
  const viaHole = clamp(finiteNum(params.via_hole_mm, 0.3), 0.15, 2.0);
  const viaDiam = clamp(finiteNum(params.via_diameter_mm, Math.max(0.6, viaHole + 0.25)), viaHole + 0.1, 3.5);
  const viaCount = clamp(Math.round(finiteNum(params.via_count, defaults.viaCount)), 1, 4);

  const copperOz = clamp(finiteNum(params.copper_oz, 1.0), 0.5, 4.0);
  const boardThicknessMm = clamp(finiteNum(params.board_thickness_mm, 1.6), 0.2, 6.0);
  const substrateEr = clamp(finiteNum(params.substrate_er, 4.4), 2.0, 12.0);
  const freqMhz = clamp(finiteNum(params.freq_mhz, defaults.freqMhz), 0.01, 500);
  const edgeClearanceMm = clamp(finiteNum(params.edge_clearance_mm, 0.5), 0.2, 10.0);

  const a0 = effectiveOuterW * 0.5 - trackWidth * 0.5;
  const b0 = effectiveOuterH * 0.5 - trackWidth * 0.5;
  const minHalf = Math.min(a0, b0);

  // Compute physical minimum hollow-core radius needed for inner transition via(s)
  const viaInset = (trackWidth + viaDiam) * 0.5 + Math.max(trackSpacing, 0.2);
  const multiViaHalfSpan = viaCount > 1 ? ((viaCount - 1) * (viaDiam + Math.max(trackSpacing, 0.25))) * 0.5 : 0;
  const multiLayerCoreMultiplier = layers.length >= 4 ? 1.85 : 1.05;
  const minInnerCenterRadius = Math.max(
    trackWidth + 0.5,
    viaInset * multiLayerCoreMultiplier + viaDiam * 0.5 + 0.3,
    multiViaHalfSpan + viaInset + 0.3,
  );
  const maxPhysicalTurns = Math.floor((minHalf - minInnerCenterRadius) / pitch);
  if (maxPhysicalTurns < 1) {
    throw new Error(
      `coil.planar_spiral 尺寸过小无法绕制至少 1 匝：外径 ${effectiveOuterW}×${effectiveOuterH}mm，线宽/距 ${trackWidth}/${trackSpacing}mm，中心过孔净空需 ≥ ${(minInnerCenterRadius * 2).toFixed(2)}mm。请增大外径或减小线宽/距/过孔外径。`,
    );
  }

  const termGap = clamp(
    finiteNum(params.terminal_spacing_mm, Math.max(1.2, trackWidth + trackSpacing * 2 + 0.4)),
    trackWidth + trackSpacing + 0.1,
    Math.max(trackWidth + trackSpacing + 0.2, effectiveOuterW * 0.55),
  );
  const leadLen = clamp(finiteNum(params.lead_length_mm, 1.5), 0, 20);

  const explicitSegsPerTurn =
    typeof params.segments_per_turn === 'number' && Number.isFinite(params.segments_per_turn)
      ? clamp(Math.round(params.segments_per_turn), 12, 64)
      : undefined;

  // Determine turns (explicit vs auto-solve for target_inductance_uh or chip_capacitance_pf)
  const explicitTurns =
    typeof params.turns === 'number' && Number.isFinite(params.turns) && params.turns > 0 ? params.turns : undefined;
  const chipCapPf =
    typeof params.chip_capacitance_pf === 'number' && Number.isFinite(params.chip_capacitance_pf) && params.chip_capacitance_pf > 0
      ? params.chip_capacitance_pf
      : undefined;
  const extCapPf =
    typeof params.external_capacitance_pf === 'number' && Number.isFinite(params.external_capacitance_pf) && params.external_capacitance_pf >= 0
      ? params.external_capacitance_pf
      : 0;
  const explicitTargetUh =
    typeof params.target_inductance_uh === 'number' && Number.isFinite(params.target_inductance_uh) && params.target_inductance_uh > 0
      ? params.target_inductance_uh
      : undefined;

  const buildForTurns = (nTurns: number, overrideSegs?: number) => {
    const totTurns = nTurns * layers.length;
    const effSegs =
      overrideSegs ??
      explicitSegsPerTurn ??
      (totTurns <= 16 ? 36 : totTurns <= 32 ? 28 : 20);
    const asm = buildMultiLayerLocalCoil({
      shape,
      a0,
      b0,
      w: trackWidth,
      s: trackSpacing,
      turns: nTurns,
      layers,
      bridgeLayer,
      returnBridge,
      termGap,
      leadLen,
      viaDiam,
      viaCount,
      cornerRadius,
      cornerStyle,
      segmentsPerTurn: effSegs,
    });
    const elec = computeElectricalMetrics({
      assembly: asm,
      shape,
      outerW: effectiveOuterW,
      outerH: effectiveOuterH,
      turnsPerLayer: nTurns,
      w: trackWidth,
      s: trackSpacing,
      layers,
      copperOz,
      boardThicknessMm,
      substrateEr,
      freqMhz,
      chipCapPf,
    });
    return { asm, elec };
  };

  let chosenTurns: number;
  let chosenResult: ReturnType<typeof buildForTurns>;
  let autoSolvedMeta: GeneratedPlanarCoil['auto_solved'];

  if (explicitTurns !== undefined) {
    if (explicitTurns > maxPhysicalTurns) {
      throw new Error(
        `coil.planar_spiral 请求匝数 turns=${explicitTurns} 超出物理最大允许匝数 ${maxPhysicalTurns}（外径 ${effectiveOuterW}×${effectiveOuterH}mm，pitch=${r3(pitch)}mm，中心过孔留空半径 ${r2(minInnerCenterRadius)}mm）。请减少 turns 至 ≤ ${maxPhysicalTurns}、增大外径或改用多层。`,
      );
    }
    chosenTurns = explicitTurns;
    chosenResult = buildForTurns(chosenTurns);
  } else if (chipCapPf !== undefined || explicitTargetUh !== undefined || defaults.targetUh !== undefined) {
    const solveMode: 'target_inductance_uh' | 'chip_capacitance_pf' =
      explicitTargetUh !== undefined ? 'target_inductance_uh' : chipCapPf !== undefined ? 'chip_capacitance_pf' : 'target_inductance_uh';
    const omega = 2 * Math.PI * freqMhz * 1e6;
    const rawTargetUh =
      explicitTargetUh !== undefined
        ? explicitTargetUh
        : chipCapPf !== undefined
          ? (1 / (omega * omega * ((chipCapPf + extCapPf) * 1e-12))) * 1e6
          : defaults.targetUh!;

    // Sweep integer turns (1 .. maxPhysicalTurns) with fast coarse+local evaluation;
    // when solving from chip_capacitance_pf, subtract each candidate's own parasitic Cp!
    const tested: Array<{ turns: number; inductance_uh: number }> = [];
    let bestTurns = 1;
    let bestResult = buildForTurns(1);
    let bestErr = Infinity;
    let bestTargetUh = rawTargetUh;

    for (let n = 1; n <= maxPhysicalTurns; n++) {
      // Fast coarse segment count during sweep; final chosen turn is rebuilt at full smooth resolution!
      const cand = buildForTurns(n, explicitSegsPerTurn ?? 20);
      tested.push({ turns: n, inductance_uh: cand.elec.inductance_uh });
      const effectiveTargetUh =
        solveMode === 'chip_capacitance_pf' && chipCapPf !== undefined
          ? (1 / (omega * omega * ((chipCapPf + extCapPf + cand.elec.parasitic_capacitance_pf) * 1e-12))) * 1e6
          : rawTargetUh;
      const err = Math.abs(cand.elec.inductance_uh - effectiveTargetUh);
      if (err < bestErr) {
        bestErr = err;
        bestTurns = n;
        bestResult = cand;
        bestTargetUh = effectiveTargetUh;
      }
      // Early stop once inductance significantly overshoots target
      if (cand.elec.inductance_uh > effectiveTargetUh * 1.45 && n >= 2) break;
    }

    chosenTurns = bestTurns;
    chosenResult = buildForTurns(chosenTurns);
    if (solveMode === 'chip_capacitance_pf' && chipCapPf !== undefined) {
      bestTargetUh =
        (1 / (omega * omega * ((chipCapPf + extCapPf + chosenResult.elec.parasitic_capacitance_pf) * 1e-12))) * 1e6;
    }
    const errPct = r2(((chosenResult.elec.inductance_uh - bestTargetUh) / Math.max(1e-6, bestTargetUh)) * 100);
    autoSolvedMeta = {
      mode: solveMode,
      target_inductance_uh: r3(bestTargetUh),
      achieved_inductance_uh: chosenResult.elec.inductance_uh,
      error_pct: errPct,
      tested_turns: tested,
    };
    if (Math.abs(errPct) > 15) {
      warnings.push(
        `自动寻匝结果（${chosenTurns} 匝/层 → ${chosenResult.elec.inductance_uh} µH）与目标 ${r3(bestTargetUh)} µH 偏差 ${errPct}%（当前尺寸物理上限 ${maxPhysicalTurns} 匝/层）；建议调整外径、增加层数（如 [1,2]）或通过外部并联/串联匹配电容微调谐振点。`,
      );
    }
  } else {
    chosenTurns = Math.min(maxPhysicalTurns, Math.max(3, Math.round(maxPhysicalTurns * 0.55)));
    chosenResult = buildForTurns(chosenTurns);
  }

  // Feed orientation: explicit rotation_deg > feed_side > auto-aim toward connect_start_pad > 'S'
  let rotDeg = 0;
  if (typeof params.rotation_deg === 'number' && Number.isFinite(params.rotation_deg)) {
    rotDeg = params.rotation_deg;
  } else if (
    params.feed_side === 'S' ||
    params.feed_side === 'N' ||
    params.feed_side === 'E' ||
    params.feed_side === 'W'
  ) {
    rotDeg = feedSideToDeg(params.feed_side);
  } else if (startPinHit) {
    const dx = startPinHit.pin.xNm / 1e6 - centerX;
    const dy = startPinHit.pin.yNm / 1e6 - centerY;
    if (Math.abs(dx) > Math.abs(dy)) {
      rotDeg = dx >= 0 ? 90 : 270; // E or W
    } else {
      rotDeg = dy >= 0 ? 180 : 0; // N or S
    }
  }
  const rad = (rotDeg * Math.PI) / 180;
  const cosA = Math.cos(rad);
  const sinA = Math.sin(rad);

  const lockTracks = params.lock_tracks === true;
  const addTracks: PcbTrackAddOp[] = chosenResult.asm.tracks.map((tr) => ({
    net: resolvedNet,
    layer: tr.layer,
    widthMm: r4(tr.widthMm),
    pointsMm: tr.pointsLocal.map((pt) => transformPt(pt, centerX, centerY, cosA, sinA)),
    ...(lockTracks ? { lock: true } : {}),
  }));
  const addVias: PcbViaAddOp[] = chosenResult.asm.viasLocal.map((vp) => {
    const [vx, vy] = transformPt(vp, centerX, centerY, cosA, sinA);
    return {
      net: resolvedNet,
      xMm: vx,
      yMm: vy,
      holeMm: r4(viaHole),
      diameterMm: r4(viaDiam),
    };
  });

  // Optional keepout / prohibit-pour region (`addRegions`)
  const addKeepout = params.add_keepout !== false;
  let keepoutPolygonWorld: Array<[number, number]> | null = null;
  const addRegions: PcbRegionAddOp[] = [];
  if (addKeepout) {
    const keepoutMargin = clamp(finiteNum(params.keepout_margin_mm, defaults.keepoutMargin), 0.2, 20);
    const localKeepout = buildKeepoutPolygonLocal(shape, effectiveOuterW, effectiveOuterH, keepoutMargin, cornerRadius);
    let worldKeepout = localKeepout.map((pt) => transformPt(pt, centerX, centerY, cosA, sinA));
    // Clamp keepout vertices inside board bbox if board outline exists so keepout stays neat
    if (!scene.outlineMissing && scene.board.maxXNm > scene.board.minXNm && scene.board.maxYNm > scene.board.minYNm) {
      const bMinX = scene.board.minXNm / 1e6 + 0.15;
      const bMaxX = scene.board.maxXNm / 1e6 - 0.15;
      const bMinY = scene.board.minYNm / 1e6 + 0.15;
      const bMaxY = scene.board.maxYNm / 1e6 - 0.15;
      if (bMaxX > bMinX + 1 && bMaxY > bMinY + 1) {
        worldKeepout = worldKeepout.map(([x, y]) => [r4(clamp(x, bMinX, bMaxX)), r4(clamp(y, bMinY, bMaxY))]);
      }
    }
    keepoutPolygonWorld = worldKeepout;
    const keepoutLayer = isCopperLayerValid(Number(params.keepout_layer)) || Number(params.keepout_layer) === 12
      ? Number(params.keepout_layer)
      : 12; // MULTI = all copper layers
    const validRules = Array.isArray(params.keepout_rule_types)
      ? params.keepout_rule_types.map(Number).filter((n) => [2, 5, 6, 7, 8, 9].includes(n))
      : [];
    addRegions.push({
      layer: keepoutLayer,
      polygonMm: worldKeepout,
      ruleTypes: validRules.length ? validRules : [6, 7, 8], // NO_FILLS, NO_POURS, NO_INNER_ELECTRICAL_LAYERS
      regionName: `PI_COIL_KEEPOUT_${resolvedNet}`,
      lineWidthMm: 0.254,
    });
  }

  // Transform terminal coordinates
  const [t1x, t1y] = transformPt([chosenResult.asm.t1Local.x, chosenResult.asm.t1Local.y], centerX, centerY, cosA, sinA);
  const [t2x, t2y] = transformPt([chosenResult.asm.t2Local.x, chosenResult.asm.t2Local.y], centerX, centerY, cosA, sinA);
  const terminals: [CoilTerminalInfo, CoilTerminalInfo] = [
    { label: 'T1', x_mm: t1x, y_mm: t1y, layer: chosenResult.asm.t1Local.layer, net: resolvedNet },
    { label: 'T2', x_mm: t2x, y_mm: t2y, layer: chosenResult.asm.t2Local.layer, net: resolvedNet },
  ];

  // Engineering quality guardrails & warnings
  const elec = chosenResult.elec;
  if (elec.srf_mhz < elec.freq_mhz * 2.5) {
    warnings.push(
      `自谐振频率告警：估算 f_SRF ≈ ${elec.srf_mhz} MHz < 2.5 × f_0 (${r2(elec.freq_mhz * 2.5)} MHz)，线圈寄生电容 (${elec.parasitic_capacitance_pf} pF) 过高易导致频偏与 Q 值骤降；建议减少层间紧贴重叠（避免 4 层板相邻 0.2 mm 内层堆叠）、增大线距或减少匝数。`,
    );
  }
  if (preset === 'nfc_13m56' && (elec.inductance_uh < 0.7 || elec.inductance_uh > 6.5)) {
    warnings.push(
      `NFC 13.56 MHz 常规最佳电感范围为 0.8~5.0 µH（当前 ${elec.inductance_uh} µH，对应谐振电容 ${elec.resonant_capacitance_pf} pF）；如搭配 ST25R/PN532/RC522 读卡芯片建议优先落在 1.0~3.0 µH，如搭配无源标签芯片请核对芯片内部电容 C_chip。`,
    );
  }
  if ((preset === 'qi_rx' || preset === 'wireless_charging_rx' || preset === 'qi_tx' || preset === 'wireless_charging_tx') && elec.rdc_ohm > 2.5) {
    warnings.push(
      `无线充电线圈直流电阻偏高 (Rdc ≈ ${elec.rdc_ohm} Ω，1 oz 铜 ΔT=20°C 参考载流 ${elec.ipc2152_current_20c_a} A)，大功率下铜损发热较大；建议加宽线宽、采用 2 oz 铜厚，或改用利兹线外接线圈并加装铁氧体磁屏蔽片。`,
    );
  }

  // Board / pad / hole collision audit
  const collisions = auditCoilCollisions(scene, addTracks, addVias, resolvedNet, edgeClearanceMm, skipPadKeys);
  if (collisions.length > 0) {
    warnings.push(`检测到 ${collisions.length} 处几何/净空冲突（见 collisions[] 与预览图洋红标记），请在落盘前调整 center_x_mm / center_y_mm 或外径尺寸。`);
  }

  const sceneHasPours = (scene.obstacles ?? []).some((o) => o.type === 'Pour' || o.type === 'Poured') || (scene.pours?.length ?? 0) > 0;
  const patch: PcbPatch = {
    label: `coil-${preset}-${shape}-${chosenTurns}T-${layers.length}L`,
    source: 'library_tool',
    ...(addVias.length ? { addVias } : {}),
    addTracks,
    ...(addRegions.length ? { addRegions } : {}),
    ...(sceneHasPours && addRegions.length ? { rebuildCopper: true } : {}),
  };

  const resultNoPreview: Omit<GeneratedPlanarCoil, 'previewPngBase64'> = {
    patch,
    preset,
    shape,
    net: resolvedNet,
    center_mm: { x: r3(centerX), y: r3(centerY) },
    outer_mm: { width: r3(effectiveOuterW), height: r3(effectiveOuterH) },
    inner_aperture_mm: chosenResult.asm.innerAperture,
    turns_per_layer: chosenTurns,
    effective_turns_total: chosenResult.asm.effectiveTurnsTotal,
    layers,
    bridge_layer: bridgeLayer,
    track_width_mm: r4(trackWidth),
    track_spacing_mm: r4(trackSpacing),
    pitch_mm: r4(pitch),
    via_spec: {
      hole_mm: r4(viaHole),
      diameter_mm: r4(viaDiam),
      count_per_transition: viaCount,
      total_vias: addVias.length,
    },
    terminals,
    keepout_polygon_mm: keepoutPolygonWorld,
    electrical: elec,
    ...(autoSolvedMeta ? { auto_solved: autoSolvedMeta } : {}),
    collisions,
    warnings,
  };

  const previewPngBase64 = await renderCoilPreviewPng({ scene, coil: resultNoPreview });
  return {
    ...resultNoPreview,
    ...(previewPngBase64 ? { previewPngBase64 } : {}),
  };
}

/**
 * Concise, self-contained sandbox JS teaching recipe exposed via
 * `eda_pcb_tool_spec(tool_id="coil.planar_spiral", include_source=true)` so agents can also
 * study or customize exotic planar coil scripts in `mode="sandbox"`.
 */
export const PLANAR_COIL_SANDBOX_RECIPE_JS = `
// 教学范例：双层同向增磁（Series-Aiding）矩形/圆形平面螺旋 PCB 线圈沙盒脚本
// 说明：直接调 tool_id="coil.planar_spiral" 已内置 6 种形状、1~8 层无短路过孔、
//       精确 3D Neumann 局部电感求解、NFC C_chip 自动寻匝、禁铺铜区域与高清预览图；
//       仅在需要自定义异形绕组时，可参考本范例在 mode="sandbox" 中改造。
const board = pcb.board;
const cx = Number.isFinite(params.center_x_mm) ? params.center_x_mm : (board.minX + board.maxX) / 2;
const cy = Number.isFinite(params.center_y_mm) ? params.center_y_mm : (board.minY + board.maxY) / 2;
const net = String(params.net || 'NFC_ANT');
const w = Number(params.track_width_mm || 0.4);
const s = Number(params.track_spacing_mm || 0.3);
const p = w + s;
const turns = Math.max(1, Math.floor(Number(params.turns || 5)));
const a0 = Number(params.outer_width_mm || 40) / 2 - w / 2;
const b0 = Number(params.outer_height_mm || 28) / 2 - w / 2;
const gapHalf = Math.max(0.8, w + s);
const viaHole = Number(params.via_hole_mm || 0.3);
const viaDiam = Number(params.via_diameter_mm || 0.6);

// 1) 顶层 L1：外 -> 内 逆时针（CCW）绕制
const l1 = [[cx + gapHalf, cy - b0 - 1.5], [cx + gapHalf, cy - b0]];
for (let k = 0; k < turns; k++) {
  const ak = a0 - k * p;
  const bk = b0 - k * p;
  const bkNext = b0 - (k + 1) * p;
  l1.push([cx + ak, cy - bk], [cx + ak, cy + bk], [cx - ak, cy + bk], [cx - ak, cy - bkNext]);
}
const viaY = cy - Math.max(0, (b0 - turns * p) - (w + viaDiam) / 2 - Math.max(s, 0.2));
l1.push([cx, viaY]);

// 2) 底层 L2：X 镜像 + 逆序遍历 = 内 -> 外 仍为逆时针（CCW 同向增磁，M > 0！）
const l2 = [[cx, viaY]];
for (let i = l1.length - 2; i >= 0; i--) {
  l2.push([cx - (l1[i][0] - cx), l1[i][1]]);
}

// 3) 先过孔、后导线（遵守嘉立创 v4.1 连通顺序），并加全层禁铺铜区域防涡流
patchBuilder.addVia(net, cx, viaY, viaHole, viaDiam);
patchBuilder.addTrack(net, 1, w, l1);
patchBuilder.addTrack(net, 2, w, l2);
const km = Number(params.keepout_margin_mm || 2.0);
patchBuilder.addRegion(12, [
  [cx - a0 - w / 2 - km, cy - b0 - w / 2 - km],
  [cx + a0 + w / 2 + km, cy - b0 - w / 2 - km],
  [cx + a0 + w / 2 + km, cy + b0 + w / 2 + km],
  [cx - a0 - w / 2 - km, cy + b0 + w / 2 + km],
], [6, 7, 8], 'PI_COIL_KEEPOUT_' + net);
return patchBuilder.build('custom-planar-coil');
`.trim();
