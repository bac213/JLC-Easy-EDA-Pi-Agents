// Extracted from schNeuralAdvisor.ts
import { getNeuralModelRegistry, type NeuralModelRegistry } from '../../ml/modelRegistry.js';
import { dirVectorFromRotation, normalizeRotation90, type BBox, type Point2D } from '../edaGeometry.js';
import { CANON_HORIZ_PAD_Y_MM, CANON_PWR_FLAG_H_MM, CANON_PWR_FLAG_OFFSET_MM, CANON_REF_VAL_CHAR_W_MM, CANON_REF_VAL_H_MM, CANON_REF_VAL_MIN_W_MM, CANON_SIG_LABEL_H_MM, CANON_SIG_LABEL_MIN_W_MM, CANON_VERT_2PIN_HALF_DY_MM, CANON_VERT_2PIN_PAD_X_MM, CRITIC_DEFECT_MODES, CRITIC_NODE_FEAT_DIM, CRITIC_NUM_RELATIONS, type CriticDefectMode, EDA_UNIT_TO_MM, type NetConnectionPolicy, type SchCategory, classifySchComponent, classifySchNet, estimatePowerFlagWidthMm, estimateSignalLabelWidthMm, normalizeElecType, sigmoid } from './schema.js';
import type { DraftJudgeAlert, DraftWiringGuide, LiveDraftJudgeFeedback } from './draftContracts.js';

// Draft-Judge (`SchCriticGNN v3`) Input/Output Contracts & Builder
// ---------------------------------------------------------------------------

export interface DraftJudgePinInput {
  designator: string;
  pinNumber: string;
  pinName?: string;
  /** EasyEDA schematic world coordinates (10-mil, +Y up) */
  x: number;
  y: number;
  /** Outward pin angle in EasyEDA (0=R, 90=U, 180=L, 270=D) */
  rotation: number;
  netName?: string;
  elecType?: string;
}

export interface DraftJudgeComponentInput {
  ref: string;
  value?: string;
  libId?: string;
  /** EasyEDA schematic world coordinates (10-mil, +Y up) */
  x: number;
  y: number;
  bodyBBox: BBox;
  fullBBox: BBox;
  refTextBBox?: BBox;
  valTextBBox?: BBox;
  pins: DraftJudgePinInput[];
}

export interface DraftJudgeFlagPortInput {
  kind: 'netflag' | 'netport' | 'other';
  net: string;
  x: number;
  y: number;
  /** EasyEDA stored CCW rotation */
  rotation: number;
  componentName?: string;
  textBBox?: BBox;
}

export interface DraftJudgePageInput {
  components: readonly DraftJudgeComponentInput[];
  wires: ReadonlyArray<{ net?: string; segments: ReadonlyArray<[Point2D, Point2D]> }>;
  flagsAndPorts?: readonly DraftJudgeFlagPortInput[];
  standaloneLabels?: ReadonlyArray<{ x: number; y: number; text: string; bbox?: BBox }>;
  /** Optional explicit net -> [{ref, pin}] map (e.g. from parsed netlist) */
  netPins?: ReadonlyMap<string, ReadonlyArray<{ designator: string; pin: string }>>;
}

export interface DraftJudgeWorstComponent {
  ref: string;
  defect_score: number;
  primary_defect: CriticDefectMode;
  defect_probs: Record<CriticDefectMode, number>;
  /** Optional objective geometric evidence explaining why this defect was flagged */
  evidence?: string;
}

export interface DraftJudgeReport {
  model: 'Draft-Judge';
  model_id: 'draft_judge';
  version: string;
  provider: string;
  latency_ms: number;
  component_count: number;
  /** Raw scalar aesthetic readability score from SchCriticGNN v3 (higher = more readable) */
  readability_score: number;
  /** Monotonic 0..100 readability index for human display: `round(sigmoid(score) * 100)` */
  readability_index: number;
  top_k_worst: DraftJudgeWorstComponent[];
  defect_summary: Record<CriticDefectMode, number>;
}

function qMm(v: number): number {
  return Math.round(v * 20); // 0.05 mm quantum (exact match with `sch_critic_dataset.py::_q`)
}

function boxOverlapMm(a: [number, number, number, number], b: [number, number, number, number], shrink = 0.2): boolean {
  return a[0] + shrink < b[2] && a[2] - shrink > b[0] && a[1] + shrink < b[3] && a[3] - shrink > b[1];
}

function segHitsBoxMm(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  box: [number, number, number, number],
  inset = 0.4,
): boolean {
  const bx0 = box[0] + inset;
  const by0 = box[1] + inset;
  const bx1 = box[2] - inset;
  const by1 = box[3] - inset;
  if (bx0 >= bx1 || by0 >= by1) return false;
  if (Math.abs(y1 - y2) < 0.05) {
    return by0 < y1 && y1 < by1 && Math.min(x1, x2) < bx1 && Math.max(x1, x2) > bx0;
  }
  if (Math.abs(x1 - x2) < 0.05) {
    return bx0 < x1 && x1 < bx1 && Math.min(y1, y2) < by1 && Math.max(y1, y2) > by0;
  }
  const sx0 = Math.min(x1, x2), sx1 = Math.max(x1, x2);
  const sy0 = Math.min(y1, y2), sy1 = Math.max(y1, y2);
  return sx0 < bx1 && sx1 > bx0 && sy0 < by1 && sy1 > by0;
}

function edaBoxToYDownMm(b: BBox): [number, number, number, number] {
  return [b.minX * EDA_UNIT_TO_MM, -b.maxY * EDA_UNIT_TO_MM, b.maxX * EDA_UNIT_TO_MM, -b.minY * EDA_UNIT_TO_MM];
}

function medianOf(nums: number[]): number {
  if (!nums.length) return 0;
  const s = nums.slice().sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m] : 0.5 * (s[m - 1] + s[m]);
}

function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

/** Deterministic Train-Serve bit-aligned `(refTextBox, valTextBox)` matching `oxme v4_sch_features.py`. */
function canonicalComponentTextBBoxesV4(
  bodyBox: [number, number, number, number],
  ref: string,
  value: string,
  pins: ReadonlyArray<{ xMm: number; yMm: number }>,
): [[number, number, number, number], [number, number, number, number]] {
  const [bx0, by0, bx1, by1] = bodyBox;
  const cx = 0.5 * (bx0 + bx1);
  const cy = 0.5 * (by0 + by1);
  const is2PinVert =
    pins.length === 2 &&
    Math.abs(pins[1].yMm - pins[0].yMm) > Math.abs(pins[1].xMm - pins[0].xMm);
  const h = CANON_REF_VAL_H_MM;
  const rTxt = (ref || 'U1').trim() || 'U1';
  const vTxt = (value || 'VAL').trim() || 'VAL';
  const rw = Math.max(CANON_REF_VAL_MIN_W_MM, rTxt.length * CANON_REF_VAL_CHAR_W_MM);
  const vw = Math.max(CANON_REF_VAL_MIN_W_MM, vTxt.length * CANON_REF_VAL_CHAR_W_MM);

  if (is2PinVert) {
    const x0 = bx1 + CANON_VERT_2PIN_PAD_X_MM;
    const ryc = cy - CANON_VERT_2PIN_HALF_DY_MM;
    const vyc = cy + CANON_VERT_2PIN_HALF_DY_MM;
    return [
      [round3(x0), round3(ryc - 0.5 * h), round3(x0 + rw), round3(ryc + 0.5 * h)],
      [round3(x0), round3(vyc - 0.5 * h), round3(x0 + vw), round3(vyc + 0.5 * h)],
    ];
  }
  const ryc = by0 - 0.5 * h - CANON_HORIZ_PAD_Y_MM;
  const vyc = by1 + 0.5 * h + CANON_HORIZ_PAD_Y_MM;
  return [
    [round3(cx - 0.5 * rw), round3(ryc - 0.5 * h), round3(cx + 0.5 * rw), round3(ryc + 0.5 * h)],
    [round3(cx - 0.5 * vw), round3(vyc - 0.5 * h), round3(cx + 0.5 * vw), round3(vyc + 0.5 * h)],
  ];
}

function canonicalPowerFlagTextBBoxV4(
  xMm: number,
  yMm: number,
  dirDx: number,
  dirDy: number,
  netName: string,
): [number, number, number, number] {
  const hasDir = Math.abs(dirDx) > 0.1 || Math.abs(dirDy) > 0.1;
  const tx = hasDir ? xMm + dirDx * CANON_PWR_FLAG_OFFSET_MM : xMm;
  const ty = hasDir ? yMm + dirDy * CANON_PWR_FLAG_OFFSET_MM : yMm - CANON_PWR_FLAG_OFFSET_MM;
  const w = estimatePowerFlagWidthMm(netName || 'PWR');
  const hh = 0.5 * CANON_PWR_FLAG_H_MM;
  return [round3(tx - 0.5 * w), round3(ty - hh), round3(tx + 0.5 * w), round3(ty + hh)];
}

function canonicalLabelTextBBoxV4(
  xMm: number,
  yMm: number,
  text: string,
  rotDeg = 0,
): [number, number, number, number] {
  const w = text.trim() ? estimateSignalLabelWidthMm(text) : CANON_SIG_LABEL_MIN_W_MM;
  const rot = ((rotDeg % 360) + 360) % 360;
  const hh = 0.5 * CANON_SIG_LABEL_H_MM;
  if (rot >= 135 && rot < 225) {
    return [round3(xMm - w), round3(yMm - hh), round3(xMm), round3(yMm + hh)];
  }
  if (rot >= 45 && rot < 135) {
    return [round3(xMm - hh), round3(yMm - w), round3(xMm + hh), round3(yMm)];
  }
  if (rot >= 225 && rot < 315) {
    return [round3(xMm - hh), round3(yMm), round3(xMm + hh), round3(yMm + w)];
  }
  return [round3(xMm), round3(yMm - hh), round3(xMm + w), round3(yMm + hh)];
}

function estimateSheetPinPitchMmV4(
  comps: ReadonlyArray<{ pins: ReadonlyArray<{ xMm: number; yMm: number }> }>,
  defaultMm = 2.54,
): number {
  const pitches: number[] = [];
  for (const c of comps) {
    if (c.pins.length < 3) continue;
    for (let i = 0; i < c.pins.length; i++) {
      let best = 1e9;
      const xi = c.pins[i].xMm;
      const yi = c.pins[i].yMm;
      for (let j = 0; j < c.pins.length; j++) {
        if (i === j) continue;
        const d = Math.hypot(c.pins[j].xMm - xi, c.pins[j].yMm - yi);
        if (d >= 0.8 && d <= 12.0 && d < best) best = d;
      }
      if (best < 12.0) pitches.push(best);
    }
  }
  if (pitches.length >= 4) {
    return Math.max(1.27, Math.min(6.0, medianOf(pitches)));
  }
  return defaultMm;
}

function sheetCenteredPinGridResidualV4(
  comps: ReadonlyArray<{ xMm: number; yMm: number; pins: ReadonlyArray<{ xMm: number; yMm: number }> }>,
  gridMm = 1.27,
): Float32Array {
  const nC = comps.length;
  const out = new Float32Array(nC);
  if (nC === 0) return out;

  const pts: Array<[number, number]> = [];
  for (const c of comps) {
    for (const p of c.pins) pts.push([p.xMm, p.yMm]);
  }
  if (pts.length === 0) {
    for (const c of comps) pts.push([c.xMm, c.yMm]);
  }

  const twoPi = 2 * Math.PI;
  let sumSinX = 0, sumCosX = 0, sumSinY = 0, sumCosY = 0;
  for (const [x, y] of pts) {
    const mx = ((x % gridMm) + gridMm) % gridMm;
    const my = ((y % gridMm) + gridMm) % gridMm;
    const ax = (twoPi * mx) / gridMm;
    const ay = (twoPi * my) / gridMm;
    sumSinX += Math.sin(ax);
    sumCosX += Math.cos(ax);
    sumSinY += Math.sin(ay);
    sumCosY += Math.cos(ay);
  }
  const ox = ((((Math.atan2(sumSinX, sumCosX) % twoPi) + twoPi) % twoPi) / twoPi) * gridMm;
  const oy = ((((Math.atan2(sumSinY, sumCosY) % twoPi) + twoPi) % twoPi) / twoPi) * gridMm;

  const raw: number[] = new Array(nC);
  for (let ci = 0; ci < nC; ci++) {
    const c = comps[ci];
    const cpts: Array<[number, number]> = c.pins.length > 0 ? c.pins.map((p) => [p.xMm, p.yMm]) : [[c.xMm, c.yMm]];
    const errs: number[] = [];
    for (const [x, y] of cpts) {
      const dx = (x - ox) / gridMm;
      const dy = (y - oy) / gridMm;
      errs.push(Math.min(1.0, Math.abs(dx - Math.round(dx)) + Math.abs(dy - Math.round(dy))));
    }
    raw[ci] = medianOf(errs);
  }
  const med = medianOf(raw);
  for (let ci = 0; ci < nC; ci++) {
    out[ci] = Math.max(0.0, Math.min(1.0, raw[ci] - med));
  }
  return out;
}

function wireSegmentCrossesBodyV4(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  bodyBox: [number, number, number, number],
  compPins: ReadonlyArray<{ xMm: number; yMm: number }>,
  pinTolMm = 0.6,
): boolean {
  for (const p of compPins) {
    if (
      (Math.abs(x1 - p.xMm) <= pinTolMm && Math.abs(y1 - p.yMm) <= pinTolMm) ||
      (Math.abs(x2 - p.xMm) <= pinTolMm && Math.abs(y2 - p.yMm) <= pinTolMm)
    ) {
      return false;
    }
  }
  const [bx0, by0, bx1, by1] = bodyBox;
  const bw = bx1 - bx0;
  const bh = by1 - by0;
  if (bw <= 1.2 || bh <= 1.2) return false;
  const sx = Math.min(1.0, Math.max(0.35, 0.2 * bw));
  const sy = Math.min(1.0, Math.max(0.35, 0.2 * bh));
  const ix0 = bx0 + sx, iy0 = by0 + sy, ix1 = bx1 - sx, iy1 = by1 - sy;
  if (ix1 <= ix0 || iy1 <= iy0) return false;
  if (Math.max(x1, x2) < ix0 || Math.min(x1, x2) > ix1 || Math.max(y1, y2) < iy0 || Math.min(y1, y2) > iy1) {
    return false;
  }
  let t0 = 0.0;
  let t1 = 1.0;
  const dx = x2 - x1;
  const dy = y2 - y1;
  const pq: Array<[number, number]> = [
    [-dx, x1 - ix0],
    [dx, ix1 - x1],
    [-dy, y1 - iy0],
    [dy, iy1 - y1],
  ];
  for (const [p, q] of pq) {
    if (Math.abs(p) < 1e-9) {
      if (q < 0.0) return false;
    } else {
      const r = q / p;
      if (p < 0.0) {
        if (r > t1) return false;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return false;
        if (r < t1) t1 = r;
      }
    }
  }
  return t0 <= t1;
}

/**
 * Build bit-aligned `Draft-Judge` (`SchCriticGNN v3`) tensors in canonical Y-down mm coordinates.
 */
export function buildDraftJudgeTensors(page: DraftJudgePageInput): {
  nComps: number;
  refs: string[];
  geomNodeFeats: Float32Array;
  geomAdj: Float32Array;
} {
  const nC = page.components.length;
  if (nC === 0) {
    return {
      nComps: 0,
      refs: [],
      geomNodeFeats: new Float32Array(CRITIC_NODE_FEAT_DIM),
      geomAdj: new Float32Array(CRITIC_NUM_RELATIONS),
    };
  }

  // Convert components & pins to canonical Y-down mm
  const pinNetLookup = new Map<string, string>();
  if (page.netPins) {
    for (const [netName, entries] of page.netPins.entries()) {
      for (const e of entries) {
        pinNetLookup.set(`${e.designator.toUpperCase()}.${e.pin.toUpperCase()}`, netName);
      }
    }
  }

  interface KPin {
    number: string;
    xMm: number;
    yMm: number;
    outDx: number;
    outDy: number; // canonical Y-down
    elecType: string;
    netName: string;
    clusterId: number;
  }
  interface KComp {
    idx: number;
    ref: string;
    value: string;
    category: SchCategory;
    xMm: number;
    yMm: number;
    bodyBox: [number, number, number, number];
    fullBox: [number, number, number, number];
    refTextBox?: [number, number, number, number];
    valTextBox?: [number, number, number, number];
    pins: KPin[];
  }

  // Flatten wire segments to canonical Y-down mm and union-find wire clusters
  const wireSegs: Array<[number, number, number, number]> = [];
  const wireSegNet: string[] = [];
  for (const w of page.wires) {
    for (const [a, b] of w.segments) {
      wireSegs.push([a.x * EDA_UNIT_TO_MM, -a.y * EDA_UNIT_TO_MM, b.x * EDA_UNIT_TO_MM, -b.y * EDA_UNIT_TO_MM]);
      wireSegNet.push((w.net ?? '').trim());
    }
  }

  // Point -> cluster union-find over wire endpoints so pins & power flags share wireClusterId
  const ptKey = (xMm: number, yMm: number) => `${qMm(xMm)},${qMm(yMm)}`;
  const ufParent = new Map<string, string>();
  const ufFind = (k: string): string => {
    let cur = k;
    while (ufParent.has(cur) && ufParent.get(cur) !== cur) cur = ufParent.get(cur)!;
    let c2 = k;
    while (ufParent.has(c2) && ufParent.get(c2) !== cur) {
      const nxt = ufParent.get(c2)!;
      ufParent.set(c2, cur);
      c2 = nxt;
    }
    return cur;
  };
  const ufUnion = (a: string, b: string) => {
    if (!ufParent.has(a)) ufParent.set(a, a);
    if (!ufParent.has(b)) ufParent.set(b, b);
    const ra = ufFind(a), rb = ufFind(b);
    if (ra !== rb) ufParent.set(rb, ra);
  };
  const endpointDegree = new Map<string, number>();
  for (const [x1, y1, x2, y2] of wireSegs) {
    const ka = ptKey(x1, y1);
    const kb = ptKey(x2, y2);
    ufUnion(ka, kb);
    endpointDegree.set(ka, (endpointDegree.get(ka) ?? 0) + 1);
    endpointDegree.set(kb, (endpointDegree.get(kb) ?? 0) + 1);
  }
  // Union T-junctions: if a wire endpoint, pin, or flag/port lies on the interior of an orthogonal wire segment, connect it!
  const pointOnSeg = (px: number, py: number, s: [number, number, number, number]): boolean => {
    const [x1, y1, x2, y2] = s;
    const tol = 0.25;
    if (Math.abs(x1 - x2) <= tol && Math.abs(px - x1) <= tol) {
      return py >= Math.min(y1, y2) - tol && py <= Math.max(y1, y2) + tol;
    }
    if (Math.abs(y1 - y2) <= tol && Math.abs(py - y1) <= tol) {
      return px >= Math.min(x1, x2) - tol && px <= Math.max(x1, x2) + tol;
    }
    return false;
  };

  const attachPointToWires = (xMm: number, yMm: number): string => {
    const k = ptKey(xMm, yMm);
    if (ufParent.has(k)) return k;
    for (const seg of wireSegs) {
      if (pointOnSeg(xMm, yMm, seg)) {
        ufUnion(k, ptKey(seg[0], seg[1]));
        break;
      }
    }
    return k;
  };

  // Pre-attach pins, flags/ports, and standalone labels to wire clusters BEFORE building clusterNetName
  for (const c of page.components) {
    for (const p of c.pins) {
      attachPointToWires(p.x * EDA_UNIT_TO_MM, -p.y * EDA_UNIT_TO_MM);
    }
  }
  const pointNetName = new Map<string, string>();
  for (const fp of page.flagsAndPorts ?? []) {
    const fxMm = fp.x * EDA_UNIT_TO_MM;
    const fyMm = -fp.y * EDA_UNIT_TO_MM;
    const k = attachPointToWires(fxMm, fyMm);
    const n = (fp.net ?? '').trim();
    if (n && !pointNetName.has(k)) pointNetName.set(k, n);
  }
  for (const lb of page.standaloneLabels ?? []) {
    const lxMm = lb.x * EDA_UNIT_TO_MM;
    const lyMm = -lb.y * EDA_UNIT_TO_MM;
    const k = attachPointToWires(lxMm, lyMm);
    const n = (lb.text ?? '').trim();
    if (n && !pointNetName.has(k)) pointNetName.set(k, n);
  }

  const rootToClusterId = new Map<string, number>();
  const clusterOfPoint = (xMm: number, yMm: number): number => {
    const k = ptKey(xMm, yMm);
    if (!ufParent.has(k)) return -1;
    const r = ufFind(k);
    if (!rootToClusterId.has(r)) rootToClusterId.set(r, rootToClusterId.size + 1);
    return rootToClusterId.get(r)!;
  };
  // Associate wire cluster -> net name from explicit wire labels AND attached flags/ports/standalone labels
  const clusterNetName = new Map<number, string>();
  for (let si = 0; si < wireSegs.length; si++) {
    if (!wireSegNet[si]) continue;
    const cid = clusterOfPoint(wireSegs[si][0], wireSegs[si][1]);
    if (cid > 0 && !clusterNetName.has(cid)) clusterNetName.set(cid, wireSegNet[si]);
  }
  for (const [k, nName] of pointNetName.entries()) {
    if (!ufParent.has(k)) continue;
    const r = ufFind(k);
    if (!rootToClusterId.has(r)) rootToClusterId.set(r, rootToClusterId.size + 1);
    const cid = rootToClusterId.get(r)!;
    if (cid > 0 && !clusterNetName.has(cid)) clusterNetName.set(cid, nName);
  }

  const comps: KComp[] = page.components.map((c, idx) => {
    const value = (c.value ?? '').trim();
    const libId = (c.libId ?? '').trim();
    const category = classifySchComponent(c.ref, value, libId, c.pins.length);
    const pins: KPin[] = c.pins.map((p) => {
      const xMm = p.x * EDA_UNIT_TO_MM;
      const yMm = -p.y * EDA_UNIT_TO_MM;
      const v = dirVectorFromRotation(p.rotation);
      const cid = clusterOfPoint(xMm, yMm);
      const pk = ptKey(xMm, yMm);
      const lookedUp = pinNetLookup.get(`${c.ref.toUpperCase()}.${p.pinNumber.toUpperCase()}`);
      const netName = (
        p.netName?.trim() ||
        lookedUp ||
        pointNetName.get(pk) ||
        (cid > 0 ? clusterNetName.get(cid) : '') ||
        ''
      ).trim();
      return {
        number: p.pinNumber,
        xMm,
        yMm,
        outDx: v.dx,
        outDy: -v.dy, // EasyEDA +Y up -> canonical +Y down
        elecType: normalizeElecType(p.elecType),
        netName,
        clusterId: cid,
      };
    });
    const bodyBox = edaBoxToYDownMm(c.bodyBBox);
    const [canonRefBox, canonValBox] = canonicalComponentTextBBoxesV4(bodyBox, c.ref, value, pins);
    return {
      idx,
      ref: c.ref,
      value,
      category,
      xMm: c.x * EDA_UNIT_TO_MM,
      yMm: -c.y * EDA_UNIT_TO_MM,
      bodyBox,
      fullBox: edaBoxToYDownMm(c.fullBBox),
      // Draft-Judge v4 (`force_all_cads=True`): unconditionally use canonical text bboxes for exact Train-Serve parity
      refTextBox: canonRefBox,
      valTextBox: canonValBox,
      pins,
    };
  });

  // Convert power flags & netports
  interface KPwr {
    xMm: number;
    yMm: number;
    dirDx: number;
    dirDy: number; // canonical Y-down: dy < 0 = UP, dy > 0 = DOWN
    isPower: boolean;
    isGnd: boolean;
    isNegRail: boolean;
    clusterId: number;
    textBox?: [number, number, number, number];
  }
  const pwrSymbols: KPwr[] = [];
  const labelNets = new Set<string>();
  const allTextBoxes: Array<{ owner: number; box: [number, number, number, number] }> = [];

  for (const c of comps) {
    if (c.refTextBox) allTextBoxes.push({ owner: c.idx, box: c.refTextBox });
    if (c.valTextBox) allTextBoxes.push({ owner: c.idx, box: c.valTextBox });
  }

  for (const fp of page.flagsAndPorts ?? []) {
    const xMm = fp.x * EDA_UNIT_TO_MM;
    const yMm = -fp.y * EDA_UNIT_TO_MM;
    const cls = classifySchNet(fp.net);
    const cid = clusterOfPoint(xMm, yMm);

    if (fp.kind === 'netflag') {
      const isGndFlag = cls.isGnd || cls.isNegRail || (fp.componentName ?? '').toLowerCase().includes('ground');
      // EasyEDA Pro verified convention:
      //   Ground flag: stored 0 -> down(270), 90 -> right(0), 180 -> up(90), 270 -> left(180) => (rot + 270) % 360
      //   Power flag:  stored 0 -> up(90), 90 -> left(180), 180 -> down(270), 270 -> right(0) => (rot + 90) % 360
      const edaOutAngle = normalizeRotation90(fp.rotation + (isGndFlag ? 270 : 90));
      const v = dirVectorFromRotation(edaOutAngle);
      const tBox = canonicalPowerFlagTextBBoxV4(xMm, yMm, v.dx, -v.dy, fp.net);
      allTextBoxes.push({ owner: -1, box: tBox });
      pwrSymbols.push({
        xMm,
        yMm,
        dirDx: v.dx,
        dirDy: -v.dy,
        isPower: cls.isPower || !isGndFlag,
        isGnd: cls.isGnd || isGndFlag,
        isNegRail: cls.isNegRail,
        clusterId: cid,
        textBox: tBox,
      });
    } else if (fp.kind === 'netport' && fp.net) {
      labelNets.add(fp.net);
      const tBox = canonicalLabelTextBBoxV4(xMm, yMm, fp.net, fp.rotation);
      allTextBoxes.push({ owner: -1, box: tBox });
    } else if (fp.textBBox) {
      allTextBoxes.push({ owner: -1, box: edaBoxToYDownMm(fp.textBBox) });
    }
  }
  for (const lb of page.standaloneLabels ?? []) {
    if (lb.text) labelNets.add(lb.text);
    const lxMm = lb.x * EDA_UNIT_TO_MM;
    const lyMm = -lb.y * EDA_UNIT_TO_MM;
    allTextBoxes.push({ owner: -1, box: canonicalLabelTextBBoxV4(lxMm, lyMm, lb.text, 0) });
  }

  // Build net summaries with inferred policy ('direct_wire' | 'net_label' | 'local_power_flag')
  interface KNet {
    name: string;
    isPower: boolean;
    isGnd: boolean;
    isNegRail: boolean;
    compIndices: number[];
    clusterIds: Set<number>;
    policy: NetConnectionPolicy;
  }
  const netByName = new Map<string, KNet>();
  for (const c of comps) {
    for (const sp of c.pins) {
      if (!sp.netName) continue;
      let kn = netByName.get(sp.netName);
      if (!kn) {
        const cls = classifySchNet(sp.netName);
        kn = {
          name: sp.netName,
          isPower: cls.isPower,
          isGnd: cls.isGnd,
          isNegRail: cls.isNegRail,
          compIndices: [],
          clusterIds: new Set(),
          policy: 'direct_wire',
        };
        netByName.set(sp.netName, kn);
      }
      if (!kn.compIndices.includes(c.idx)) kn.compIndices.push(c.idx);
      if (sp.clusterId > 0) kn.clusterIds.add(sp.clusterId);
    }
  }
  for (const kn of netByName.values()) {
    if (kn.isPower || kn.isGnd) kn.policy = 'local_power_flag';
    else if (labelNets.has(kn.name) || kn.clusterIds.size > 1) kn.policy = 'net_label';
    else kn.policy = 'direct_wire';
  }

  const compNets: KNet[][] = comps.map(() => []);
  for (const kn of netByName.values()) {
    for (const ci of kn.compIndices) compNets[ci].push(kn);
  }

  // H/V wire segments, junctions, 4-way points, crossings
  const hSegs: Array<[number, number, number, number]> = [];
  const vSegs: Array<[number, number, number, number]> = [];
  const hByY = new Map<number, Array<[number, number]>>();
  const vByX = new Map<number, Array<[number, number]>>();
  for (let si = 0; si < wireSegs.length; si++) {
    const [x1, y1, x2, y2] = wireSegs[si];
    const qx1 = qMm(x1), qy1 = qMm(y1), qx2 = qMm(x2), qy2 = qMm(y2);
    if (Math.abs(qy1 - qy2) <= 1 && Math.abs(qx1 - qx2) >= 2) {
      const ym = Math.floor((qy1 + qy2) / 2);
      const lo = Math.min(qx1, qx2), hi = Math.max(qx1, qx2);
      hSegs.push([ym, lo, hi, si]);
      const arr = hByY.get(ym) ?? [];
      arr.push([lo, hi]);
      hByY.set(ym, arr);
    } else if (Math.abs(qx1 - qx2) <= 1 && Math.abs(qy1 - qy2) >= 2) {
      const xm = Math.floor((qx1 + qx2) / 2);
      const lo = Math.min(qy1, qy2), hi = Math.max(qy1, qy2);
      vSegs.push([xm, lo, hi, si]);
      const arr = vByX.get(xm) ?? [];
      arr.push([lo, hi]);
      vByX.set(xm, arr);
    }
  }

  const juncSet = new Set<string>();
  const fourWayPts: Array<[number, number]> = [];
  for (const [k, deg] of endpointDegree.entries()) {
    if (deg < 3) continue;
    juncSet.add(k);
    const [qjx, qjy] = k.split(',').map(Number);
    let hasL = false, hasR = false, hasU = false, hasD = false;
    for (const dy of [-1, 0, 1]) {
      for (const [x0, x1] of hByY.get(qjy + dy) ?? []) {
        if (x0 <= qjx - 4 && x1 >= qjx - 1) hasL = true;
        if (x1 >= qjx + 4 && x0 <= qjx + 1) hasR = true;
      }
    }
    for (const dx of [-1, 0, 1]) {
      for (const [y0, y1] of vByX.get(qjx + dx) ?? []) {
        if (y0 <= qjy - 4 && y1 >= qjy - 1) hasU = true;
        if (y1 >= qjy + 4 && y0 <= qjy + 1) hasD = true;
      }
    }
    if (hasL && hasR && hasU && hasD) fourWayPts.push([qjx / 20, qjy / 20]);
  }

  const segCrossCnt = new Int32Array(wireSegs.length);
  for (const [vx, vy0, vy1, vsi] of vSegs) {
    for (const [hy, hx0, hx1, hsi] of hSegs) {
      if (hy > vy0 + 2 && hy < vy1 - 2 && hx0 + 2 < vx && vx < hx1 - 2) {
        let isJunc = false;
        for (const dx of [-1, 0, 1]) {
          for (const dy of [-1, 0, 1]) {
            if (juncSet.has(`${vx + dx},${hy + dy}`)) isJunc = true;
          }
        }
        if (!isJunc) {
          segCrossCnt[vsi] += 1;
          segCrossCnt[hsi] += 1;
        }
      }
    }
  }

  const compPinPts: Array<Set<string>> = comps.map((c) => new Set(c.pins.map((sp) => ptKey(sp.xMm, sp.yMm))));
  const pinSegMap: number[][] = comps.map(() => []);
  const clusterCrossCnt = new Map<number, number>();
  const clusterWireLen = new Map<number, number>();
  for (let si = 0; si < wireSegs.length; si++) {
    const [x1, y1, x2, y2] = wireSegs[si];
    const ka = ptKey(x1, y1);
    const kb = ptKey(x2, y2);
    for (let ci = 0; ci < nC; ci++) {
      if (compPinPts[ci].has(ka) || compPinPts[ci].has(kb)) pinSegMap[ci].push(si);
    }
    const cid = clusterOfPoint(x1, y1) || clusterOfPoint(x2, y2);
    if (cid > 0) {
      clusterCrossCnt.set(cid, (clusterCrossCnt.get(cid) ?? 0) + segCrossCnt[si]);
      clusterWireLen.set(cid, (clusterWireLen.get(cid) ?? 0) + Math.abs(x2 - x1) + Math.abs(y2 - y1));
    }
  }
  // Identify global power/GND clusters so per-component corridor crossing aggregation focuses on signal spaghetti
  const pwrClusterSet = new Set<number>();
  for (const kn of netByName.values()) {
    if (kn.isPower || kn.isGnd) {
      for (const cid of kn.clusterIds) pwrClusterSet.add(cid);
    }
  }
  const compSigClusters: Array<Set<number>> = comps.map((c) => {
    const set = new Set<number>();
    for (const sp of c.pins) {
      if (sp.clusterId > 0 && !pwrClusterSet.has(sp.clusterId)) set.add(sp.clusterId);
    }
    return set;
  });

  const pwrByCluster = new Map<number, KPwr[]>();
  for (const pw of pwrSymbols) {
    if (pw.clusterId > 0) {
      const arr = pwrByCluster.get(pw.clusterId) ?? [];
      arr.push(pw);
      pwrByCluster.set(pw.clusterId, arr);
    }
  }

  const peerGroups = new Map<string, number[]>();
  for (const c of comps) {
    const key = `${c.category}:${c.pins.length}`;
    const arr = peerGroups.get(key) ?? [];
    arr.push(c.idx);
    peerGroups.set(key, arr);
  }

  const minX = Math.min(...comps.map((c) => c.xMm));
  const maxX = Math.max(...comps.map((c) => c.xMm));
  const minY = Math.min(...comps.map((c) => c.yMm));
  const maxY = Math.max(...comps.map((c) => c.yMm));
  const spanX = Math.max(25.4, maxX - minX);
  const spanY = Math.max(25.4, maxY - minY);

  const feats = new Float32Array(nC * CRITIC_NODE_FEAT_DIM);
  const adj = new Float32Array(CRITIC_NUM_RELATIONS * nC * nC);
  const sheetPinPitchMm = estimateSheetPinPitchMmV4(comps);
  const bodyNormSpanMm = 15.75 * sheetPinPitchMm; // 40.0 mm when pitch == 2.54 mm
  const gridExcessV4 = sheetCenteredPinGridResidualV4(comps, 1.27);

  for (let ci = 0; ci < nC; ci++) {
    const c = comps[ci];
    const b = ci * CRITIC_NODE_FEAT_DIM;
    const bw = Math.max(1.0, c.bodyBox[2] - c.bodyBox[0]);
    const bh = Math.max(1.0, c.bodyBox[3] - c.bodyBox[1]);

    // [0..10]: Normalized sheet pos, pitch-normalized size, orientation, category
    feats[b + 0] = (c.xMm - minX) / spanX;
    feats[b + 1] = (c.yMm - minY) / spanY;
    feats[b + 2] = Math.min(bw / bodyNormSpanMm, 2.0);
    feats[b + 3] = Math.min(bh / bodyNormSpanMm, 2.0);
    if (c.pins.length === 2) {
      const dxp = Math.abs(c.pins[1].xMm - c.pins[0].xMm);
      const dyp = Math.abs(c.pins[1].yMm - c.pins[0].yMm);
      feats[b + 4] = dxp >= dyp ? 1.0 : 0.0;
      feats[b + 5] = dyp > dxp ? 1.0 : 0.0;
    } else {
      feats[b + 4] = bw >= bh ? 1.0 : 0.0;
      feats[b + 5] = bh > bw ? 1.0 : 0.0;
    }
    feats[b + 6] = Math.log1p(c.pins.length) / 5.0;
    feats[b + 7] = c.category === 'IC' ? 1.0 : 0.0;
    feats[b + 8] = c.category === 'R' ? 1.0 : 0.0;
    feats[b + 9] = c.category === 'C' ? 1.0 : 0.0;
    feats[b + 10] = c.category === 'CONN' || c.category === 'D' || c.category === 'Q' || c.category === 'L' ? 1.0 : 0.0;

    // [11..14]: Mode 0 Power/GND orientation
    // Do NOT rigidly penalize sideways (90°/270°) flags, upward GND, or downward negative/bottom IC power flags.
    // Only flag genuinely upside-down 2-pin positive-supply-below-GND parts (e.g. C1 with GND on top, +3V3 below).
    let inv2PinPwr = 0, pwrPinDown = 0, gndPinUp = 0;
    if (c.pins.length === 2) {
      const [p0, p1] = c.pins;
      const no0 = p0.netName ? netByName.get(p0.netName) : undefined;
      const no1 = p1.netName ? netByName.get(p1.netName) : undefined;
      if (no0 && no1) {
        const p0Pwr = no0.isPower && !no0.isNegRail;
        const p1Pwr = no1.isPower && !no1.isNegRail;
        const p0Gnd = no0.isGnd;
        const p1Gnd = no1.isGnd;
        if ((p0Pwr && p1Gnd && p0.yMm > p1.yMm + 1.0) || (p1Pwr && p0Gnd && p1.yMm > p0.yMm + 1.0)) {
          inv2PinPwr = 1.0;
          pwrPinDown = 1;
          gndPinUp = 1;
        }
      }
    }
    feats[b + 12] = inv2PinPwr;
    feats[b + 13] = Math.min(1.0, pwrPinDown / Math.max(1, c.pins.length));
    feats[b + 14] = Math.min(1.0, gndPinUp / Math.max(1, c.pins.length));
    feats[b + 11] = Math.min(1.0, 0.5 * (feats[b + 13] + feats[b + 14]) + 0.5 * inv2PinPwr);

    // [15..18]: Mode 1 Signal flow & backflow
    let inputFromRight = 0, outputToLeft = 0, totSigPins = 0;
    const dxToSigNeighbors: number[] = [];
    for (const sp of c.pins) {
      const no = sp.netName ? netByName.get(sp.netName) : undefined;
      if (!no || no.isPower || no.isGnd) continue;
      totSigPins++;
      const otherXs = no.compIndices.filter((cj) => cj !== ci).map((cj) => comps[cj].xMm);
      if (otherXs.length > 0) {
        const meanOx = otherXs.reduce((a, x) => a + x, 0) / otherXs.length;
        dxToSigNeighbors.push(meanOx - c.xMm);
        if ((sp.elecType === 'input' || sp.elecType === 'tri_state') && meanOx > c.xMm + 5.0) inputFromRight++;
        if ((sp.elecType === 'output' || sp.elecType === 'open_collector' || sp.elecType === 'open_emitter') && meanOx < c.xMm - 5.0) outputToLeft++;
        if (sp.outDx > 0.5 && meanOx < c.xMm - 5.0) outputToLeft++;
        if (sp.outDx < -0.5 && meanOx > c.xMm + 5.0) inputFromRight++;
      }
    }
    feats[b + 15] = inputFromRight / Math.max(1, totSigPins);
    feats[b + 16] = outputToLeft / Math.max(1, totSigPins);
    feats[b + 17] =
      dxToSigNeighbors.length > 0
        ? Math.max(-1.0, Math.min(1.0, (dxToSigNeighbors.reduce((a, x) => a + x, 0) / dxToSigNeighbors.length) / 50.0))
        : 0.0;
    feats[b + 18] = c.category === 'CONN' && c.xMm > minX + 0.75 * spanX && feats[b + 17] < -0.2 ? 1.0 : 0.0;

    // [19..22]: Mode 2 Torn wire vs label & long wires
    let tornLbls = 0, longWires = 0, totSigNets = 0, lblNets = 0, incWireLen = 0;
    for (const net of compNets[ci]) {
      if (net.isPower || net.isGnd) continue;
      totSigNets++;
      const dists = net.compIndices.filter((cj) => cj !== ci).map((cj) => Math.hypot(comps[cj].xMm - c.xMm, comps[cj].yMm - c.yMm));
      if (net.policy === 'net_label') {
        lblNets++;
        if (net.compIndices.length >= 2 && net.compIndices.length <= 4 && dists.length > 0 && Math.min(...dists) < 52.0) {
          tornLbls++;
        }
      } else if (net.policy === 'direct_wire') {
        if (dists.length > 0 && Math.max(...dists) > 85.0) longWires++;
      }
    }
    for (const si of pinSegMap[ci]) {
      const [x1, y1, x2, y2] = wireSegs[si];
      incWireLen += Math.abs(x2 - x1) + Math.abs(y2 - y1);
    }
    let clusterSigLen = 0;
    for (const cid of compSigClusters[ci]) {
      clusterSigLen += clusterWireLen.get(cid) ?? 0;
    }
    incWireLen = Math.max(incWireLen, clusterSigLen);
    feats[b + 19] = Math.min(1.0, tornLbls / 3.0);
    feats[b + 20] = Math.min(1.0, longWires / 2.0);
    feats[b + 21] = lblNets / Math.max(1, totSigNets);
    feats[b + 22] = Math.min(1.0, Math.log1p(incWireLen) / 6.0);

    // [23..26]: Mode 3 Pin-endpoint-aware wire-through-body / overlap / 4-way / crossings
    let wtb = 0;
    for (const [x1, y1, x2, y2] of wireSegs) {
      if (wireSegmentCrossesBodyV4(x1, y1, x2, y2, c.bodyBox, c.pins)) wtb++;
    }
    let compOv = 0;
    for (let cj = 0; cj < nC; cj++) {
      if (cj !== ci && boxOverlapMm(c.bodyBox, comps[cj].bodyBox, 0.5)) compOv++;
    }
    const near4Way = fourWayPts.filter(([jx, jy]) => Math.hypot(jx - c.xMm, jy - c.yMm) < 28.0).length;
    const pinCross = pinSegMap[ci].reduce((acc, si) => acc + segCrossCnt[si], 0);
    let clusterCross = 0;
    for (const cid of compSigClusters[ci]) {
      clusterCross += clusterCrossCnt.get(cid) ?? 0;
    }
    const incCross = Math.max(pinCross, clusterCross);
    feats[b + 23] = Math.min(1.0, wtb / 3.0);
    feats[b + 24] = Math.min(1.0, compOv / 2.0);
    feats[b + 25] = Math.min(1.0, near4Way / 2.0);
    feats[b + 26] = Math.min(1.0, incCross / 4.0);

    // [27..30]: Mode 4 Text / flag collision & crowding
    let txtCol = 0;
    const ownTboxes = [c.refTextBox, c.valTextBox].filter((x): x is [number, number, number, number] => Boolean(x));
    for (const tb of ownTboxes) {
      for (let cj = 0; cj < nC; cj++) {
        if (cj !== ci && boxOverlapMm(tb, comps[cj].bodyBox, 0.3)) txtCol++;
      }
      for (const ot of allTextBoxes) {
        if (ot.owner !== ci && boxOverlapMm(tb, ot.box, 0.3)) txtCol++;
      }
      for (const [x1, y1, x2, y2] of wireSegs) {
        if (segHitsBoxMm(x1, y1, x2, y2, tb, 0.15)) txtCol++;
      }
    }
    let pwrCol = 0;
    for (const sp of c.pins) {
      for (const pw of pwrByCluster.get(sp.clusterId) ?? []) {
        if (Math.hypot(pw.xMm - sp.xMm, pw.yMm - sp.yMm) > 20.0 || !pw.textBox) continue;
        for (const other of comps) {
          if (boxOverlapMm(pw.textBox, other.bodyBox, 0.3)) pwrCol++;
        }
      }
    }
    let minGap = 25.0;
    for (let cj = 0; cj < nC; cj++) {
      if (cj === ci) continue;
      const gx = Math.max(0, Math.max(c.bodyBox[0] - comps[cj].bodyBox[2], comps[cj].bodyBox[0] - c.bodyBox[2]));
      const gy = Math.max(0, Math.max(c.bodyBox[1] - comps[cj].bodyBox[3], comps[cj].bodyBox[1] - c.bodyBox[3]));
      minGap = Math.min(minGap, Math.hypot(gx, gy));
    }
    feats[b + 27] = Math.min(1.0, txtCol / 4.0);
    feats[b + 28] = Math.min(1.0, pwrCol / 2.0);
    feats[b + 29] = Math.max(0, Math.min(2.0, minGap / 10.0)) / 2.0;
    feats[b + 30] = Math.min(1.0, (c.ref.length + c.value.length) / 24.0);

    // [31..35]: Mode 5 Peer alignment & grid residual
    const peers = (peerGroups.get(`${c.category}:${c.pins.length}`) ?? []).filter((pj) => pj !== ci);
    if (peers.length > 0) {
      let nearPeers = peers.filter((pj) => Math.hypot(comps[pj].xMm - c.xMm, comps[pj].yMm - c.yMm) < 48.0);
      if (nearPeers.length === 0) {
        nearPeers = peers
          .slice()
          .sort((a, d) => Math.hypot(comps[a].xMm - c.xMm, comps[a].yMm - c.yMm) - Math.hypot(comps[d].xMm - c.xMm, comps[d].yMm - c.yMm))
          .slice(0, 2);
      }
      const myIsH = feats[b + 4] > 0.5;
      let mis = 0;
      const alignErrs: number[] = [];
      for (const pj of nearPeers) {
        const pc = comps[pj];
        const peerIsH =
          pc.pins.length === 2
            ? Math.abs(pc.pins[1].xMm - pc.pins[0].xMm) >= Math.abs(pc.pins[1].yMm - pc.pins[0].yMm)
            : pc.bodyBox[2] - pc.bodyBox[0] >= pc.bodyBox[3] - pc.bodyBox[1];
        if (peerIsH !== myIsH) mis += 1;
        alignErrs.push(Math.min(Math.abs(pc.xMm - c.xMm), Math.abs(pc.yMm - c.yMm)));
      }
      feats[b + 31] = mis / Math.max(1, nearPeers.length);
      feats[b + 32] = Math.min(1.0, Math.min(...alignErrs) / 10.0);
      feats[b + 33] = Math.min(1.0, medianOf(alignErrs) / 15.0);
      feats[b + 34] = 1.0;
    }
    feats[b + 35] = gridExcessV4[ci];
  }

  // 5-relation geometric adjacency [5, nC, nC]
  const setAdjMax = (rel: number, u: number, v: number, val: number) => {
    const idx = (rel * nC + u) * nC + v;
    if (val > adj[idx]) adj[idx] = val;
  };
  for (const kn of netByName.values()) {
    if (kn.compIndices.length < 2 || kn.compIndices.length > 12) continue;
    const relIdx = kn.policy === 'net_label' ? 1 : 0;
    const w = 1.0 / Math.max(1, kn.compIndices.length - 1);
    for (let a = 0; a < kn.compIndices.length; a++) {
      for (let b = a + 1; b < kn.compIndices.length; b++) {
        setAdjMax(relIdx, kn.compIndices[a], kn.compIndices[b], w);
        setAdjMax(relIdx, kn.compIndices[b], kn.compIndices[a], w);
      }
    }
  }
  for (let ci = 0; ci < nC; ci++) {
    const dists: Array<[number, number]> = [];
    for (let cj = 0; cj < nC; cj++) {
      if (cj === ci) continue;
      const d = Math.hypot(comps[cj].xMm - comps[ci].xMm, comps[cj].yMm - comps[ci].yMm);
      dists.push([d, cj]);
      if (boxOverlapMm(comps[ci].fullBox, comps[cj].fullBox, 0.0)) {
        setAdjMax(3, ci, cj, 1.0);
        setAdjMax(3, cj, ci, 1.0);
      }
      if (comps[ci].category === comps[cj].category && comps[ci].pins.length === comps[cj].pins.length && d < 45.0) {
        setAdjMax(4, ci, cj, 1.0);
        setAdjMax(4, cj, ci, 1.0);
      }
    }
    dists.sort((a, b) => a[0] - b[0]);
    for (const [d, cj] of dists.slice(0, 4)) {
      const wk = Math.exp(-d / 35.0);
      setAdjMax(2, ci, cj, wk);
      setAdjMax(2, cj, ci, wk);
    }
  }

  return { nComps: nC, refs: comps.map((c) => c.ref), geomNodeFeats: feats, geomAdj: adj };
}

/**
 * Run `Draft-Judge` (`SchCriticGNN v3`) to score schematic page readability and localize Top-K worst
 * components with defect mode attribution. Returns `null` gracefully when ORT is unavailable.
 */
export async function runDraftJudgeAdvisor(
  page: DraftJudgePageInput,
  opts: { topK?: number; minDefectProb?: number; registry?: NeuralModelRegistry } = {},
): Promise<DraftJudgeReport | null> {
  if (page.components.length === 0) return null;
  const reg = opts.registry ?? getNeuralModelRegistry();
  const built = buildDraftJudgeTensors(page);
  if (built.nComps === 0) return null;

  const res = await reg.inferModel('draft_judge', [
    { name: 'geom_node_feats', shape: [built.nComps, CRITIC_NODE_FEAT_DIM], data: built.geomNodeFeats },
    { name: 'geom_adj', shape: [CRITIC_NUM_RELATIONS, built.nComps, built.nComps], data: built.geomAdj },
  ]);
  if (!res.ok) return null;

  const scoreOut = res.outputs.readability_score?.data;
  const defectLogits = res.outputs.node_defect_logits?.data;
  if (!scoreOut || !defectLogits || defectLogits.length < built.nComps * CRITIC_DEFECT_MODES.length) return null;

  const rawScore = Number(scoreOut[0]);
  const defectSummary: Record<CriticDefectMode, number> = {
    power_gnd_inverted: 0,
    signal_backflow: 0,
    torn_wire_vs_label: 0,
    wire_through_body_or_4way_cross: 0,
    label_text_or_flag_collision: 0,
    symmetry_or_alignment_broken: 0,
  };

  const minProb = typeof opts.minDefectProb === 'number' && Number.isFinite(opts.minDefectProb) ? opts.minDefectProb : 0;
  const compByRefUpper = new Map(page.components.map((c) => [c.ref.toUpperCase(), c]));
  const perComp: DraftJudgeWorstComponent[] = [];
  for (let ci = 0; ci < built.nComps; ci++) {
    const ref = built.refs[ci];
    const comp = compByRefUpper.get(ref.toUpperCase());
    const probs = {} as Record<CriticDefectMode, number>;
    const modeScores: Array<{ mode: CriticDefectMode; prob: number }> = [];
    for (let m = 0; m < CRITIC_DEFECT_MODES.length; m++) {
      const p = sigmoid(defectLogits[ci * CRITIC_DEFECT_MODES.length + m]);
      const mode = CRITIC_DEFECT_MODES[m];
      probs[mode] = Number(p.toFixed(4));
      modeScores.push({ mode, prob: p });
      if (p >= 0.5) defectSummary[mode] += 1;
    }
    modeScores.sort((a, b) => b.prob - a.prob);

    // Suppress low-probability (< 0.15) false `power_gnd_inverted` noise on properly oriented flags/parts
    let picked = modeScores[0];
    if (
      picked.mode === 'power_gnd_inverted' &&
      picked.prob < 0.15 &&
      !isGenuinelyInvertedTwoPinCap(comp, page)
    ) {
      if (minProb > 0) {
        const nextReal = modeScores.find((x) => x.mode !== 'power_gnd_inverted' && x.prob >= minProb);
        if (!nextReal) continue;
        picked = nextReal;
      }
    }

    if (minProb > 0 && picked.prob < minProb) continue;

    // Attach objective geometric evidence when reporting `power_gnd_inverted` so the agent can verify immediately
    let evidence: string | undefined;
    if (picked.mode === 'power_gnd_inverted' && comp) {
      const nearFlags = (page.flagsAndPorts ?? [])
        .filter((fp) => fp.kind === 'netflag' && comp.pins.some((p) => Math.hypot(fp.x - p.x, fp.y - p.y) <= 60))
        .slice(0, 3);
      if (isGenuinelyInvertedTwoPinCap(comp, page)) {
        evidence = `2 脚竖放件电源脚低于地脚（${comp.ref} 实际上下倒置）`;
      } else if (nearFlags.length > 0) {
        evidence = `邻近旗标: ${nearFlags.map((f) => `${f.net}@(${f.x},${f.y}) rot=${f.rotation}°`).join(', ')}`;
      } else {
        evidence = '未检出实际倒置的 2 脚件或旗标（神经低置信先验）';
      }
    }

    perComp.push({
      ref,
      defect_score: Number(picked.prob.toFixed(4)),
      primary_defect: picked.mode,
      defect_probs: probs,
      ...(evidence ? { evidence } : {}),
    });
  }

  perComp.sort((a, b) => b.defect_score - a.defect_score || a.ref.localeCompare(b.ref));
  const topK = Math.max(0, Math.min(opts.topK ?? 5, perComp.length));

  return {
    model: 'Draft-Judge',
    model_id: 'draft_judge',
    version: reg.getManifestEntry('draft_judge')?.version ?? 'v3',
    provider: res.providerUsed,
    latency_ms: res.latencyMs,
    component_count: built.nComps,
    readability_score: Number(rawScore.toFixed(4)),
    readability_index: Math.round(sigmoid(rawScore) * 1000) / 10,
    top_k_worst: perComp.slice(0, topK),
    defect_summary: defectSummary,
  };
}

/**
 * Check whether a 2-pin vertical part is genuinely upside-down (positive power pin strictly below GND pin).
 * All other symbol/flag orientations (horizontal flags, upward GND, downward negative rails, IC pins)
 * are allowed without forced orientation alerts.
 */
function isGenuinelyInvertedTwoPinCap(comp: DraftJudgeComponentInput | undefined, page?: DraftJudgePageInput): boolean {
  if (!comp || comp.pins.length !== 2) return false;
  const [p0, p1] = comp.pins;
  if (Math.abs(p0.y - p1.y) <= Math.abs(p0.x - p1.x) + 1) return false;
  const resolvePinNet = (p: DraftJudgePinInput): string => {
    if (p.netName) return p.netName;
    if (page?.netPins) {
      for (const [net, entries] of page.netPins.entries()) {
        if (entries.some((e) => e.designator.toUpperCase() === comp.ref.toUpperCase() && e.pin.toUpperCase() === p.pinNumber.toUpperCase())) {
          return net;
        }
      }
    }
    for (const fp of page?.flagsAndPorts ?? []) {
      if (fp.kind === 'netflag' && Math.hypot(fp.x - p.x, fp.y - p.y) <= 45) {
        return fp.net;
      }
    }
    return '';
  };
  const c0 = classifySchNet(resolvePinNet(p0));
  const c1 = classifySchNet(resolvePinNet(p1));
  const p0Pwr = c0.isPower && !c0.isNegRail;
  const p1Pwr = c1.isPower && !c1.isNegRail;
  return (p0Pwr && c1.isGnd && p0.y < p1.y - 5) || (p1Pwr && c0.isGnd && p1.y < p0.y - 5);
}

/** Check whether a component already has at least one wire or flag attached (avoid noisy alerts on unwired parts mid-build). */
function componentHasAnyConnection(comp: DraftJudgeComponentInput | undefined, page?: DraftJudgePageInput): boolean {
  if (!comp || !page) return true;
  for (const p of comp.pins) {
    for (const w of page.wires) {
      for (const [a, b] of w.segments) {
        if (Math.hypot(a.x - p.x, a.y - p.y) <= 2 || Math.hypot(b.x - p.x, b.y - p.y) <= 2) return true;
      }
    }
    for (const fp of page.flagsAndPorts ?? []) {
      if (Math.hypot(fp.x - p.x, fp.y - p.y) <= 35) return true;
    }
  }
  return false;
}

/**
 * Translate a `DraftJudgeReport` into concise, actionable Chinese fix hints for S3/S4 agents.
 */
export function translateDraftJudgeAlerts(
  report: DraftJudgeReport,
  page?: DraftJudgePageInput,
  threshold = 0.58,
): DraftJudgeAlert[] {
  const alerts: DraftJudgeAlert[] = [];
  for (const w of report.top_k_worst) {
    if (w.defect_score < threshold) continue;

    const comp = page?.components.find((c) => c.ref.toUpperCase() === w.ref.toUpperCase());

    // Suppress rigid power/GND flag orientation alerts; only keep genuinely upside-down 2-pin Power-below-GND parts.
    if (w.primary_defect === 'power_gnd_inverted') {
      if (page && !isGenuinelyInvertedTwoPinCap(comp, page)) continue;
    }

    // Suppress partial-build alignment noise on components that have not been wired yet.
    if (w.primary_defect === 'symmetry_or_alignment_broken' && page && !componentHasAnyConnection(comp, page)) {
      continue;
    }

    const isTwoPin = comp ? comp.pins.length === 2 : undefined;

    let fixHint: string;
    let suggestedRotDelta: 180 | undefined;
    switch (w.primary_defect) {
      case 'power_gnd_inverted':
        if (isTwoPin) {
          suggestedRotDelta = 180;
          fixHint = `${w.ref} 电源脚与地脚上下倒置（电源在下方、地在上），如非刻意布局可用 eda_sch_edit 旋转 180°`;
        } else {
          continue;
        }
        break;
      case 'wire_through_body_or_4way_cross':
        fixHint = `${w.ref} 周边存在导线穿件、器件重叠或四向十字交叉：适当拉宽走线走廊（>=140）或微调相邻器件坐标后重连`;
        break;
      case 'label_text_or_flag_collision':
        fixHint = `${w.ref} 旗标/端口文字或丝印与器件碰撞：增大水平 gap（同侧有 NetPort 时 >=140）或将旗标移至空侧`;
        break;
      case 'signal_backflow':
        fixHint = `${w.ref} 局部信号流疑似右→左倒流：建议按左输入→右输出微调上下游左右相对位置`;
        break;
      case 'torn_wire_vs_label':
        fixHint = `${w.ref} 近距相连节点被拆成孤立端口/标签（或长距跨区拉飞线）：同子块近距优先导线直连，跨子块远距改用 NetPort`;
        break;
      case 'symmetry_or_alignment_broken':
        fixHint = `${w.ref} 与同类并行阻容/排件未对齐或朝向不统一：对齐同行/同列 10 格坐标与一致旋转角`;
        break;
    }

    alerts.push({
      ref: w.ref,
      defect: w.primary_defect,
      score: w.defect_score,
      fix_hint: fixHint,
      ...(suggestedRotDelta ? { suggested_rotation_delta: suggestedRotDelta } : {}),
    });
  }
  return alerts;
}

/**
 * Lightweight live `Draft-Judge` micro-critic for S3 active construction (`eda_sch_connect` / `eda_sch_edit`)
 * and `eda_sch_tidy` component-level polish suggestions.
 */
export async function evaluateLiveDraftJudgeFeedback(
  page: DraftJudgePageInput,
  opts: {
    topK?: number;
    alertThreshold?: number;
    wiringGuide?: DraftWiringGuide;
    registry?: NeuralModelRegistry;
  } = {},
): Promise<LiveDraftJudgeFeedback | null> {
  if (page.components.length === 0) return null;
  const report = await runDraftJudgeAdvisor(page, {
    topK: opts.topK ?? 5,
    registry: opts.registry,
  });
  if (!report) return null;

  const threshold = opts.alertThreshold ?? 0.58;
  const alerts = translateDraftJudgeAlerts(report, page, threshold);

  // Optional advisory check against cached Draft wiring_guide (zero blocking)
  const wiringAdvisories: string[] = [];
  if (opts.wiringGuide && page.flagsAndPorts && page.flagsAndPorts.length > 0) {
    const portsByNet = new Map<string, DraftJudgeFlagPortInput[]>();
    for (const fp of page.flagsAndPorts) {
      if (fp.kind !== 'netport' || !fp.net) continue;
      const key = fp.net.toUpperCase();
      const arr = portsByNet.get(key) ?? [];
      arr.push(fp);
      portsByNet.set(key, arr);
    }
    for (const dw of opts.wiringGuide.direct_wires) {
      if (dw.confidence < 0.75) continue;
      const ports = portsByNet.get(dw.net.toUpperCase());
      if (ports && ports.length >= 2) {
        const minDist = Math.min(
          ...ports.flatMap((a, i) =>
            ports.slice(i + 1).map((b) => Math.hypot(a.x - b.x, a.y - b.y)),
          ),
        );
        if (minDist < 220) {
          wiringAdvisories.push(
            `网络 ${dw.net} 两端仅相距约 ${Math.round(minDist)} 单位，Draft 推荐同块物理导线直连（可去掉多余 NetPort）`,
          );
        }
      }
    }
  }

  // Avoid falsely marking partially-wired pages as `needs_attention` OR showing contradictory low score + `clean`
  const wiredCount = page.components.filter((c) => componentHasAnyConnection(c, page)).length;
  const isPartiallyWired = page.components.length >= 4 && wiredCount < page.components.length * 0.7;
  const status: LiveDraftJudgeFeedback['status'] =
    alerts.length > 0
      ? 'needs_attention'
      : isPartiallyWired
        ? 'partial_wiring'
        : report.readability_index < 45
          ? 'needs_attention'
          : report.readability_index < 62
            ? 'minor'
            : 'clean';

  return {
    model: 'Draft-Judge',
    readability_score: report.readability_score,
    readability_index: report.readability_index,
    status,
    latency_ms: report.latency_ms,
    alerts,
    ...(isPartiallyWired && alerts.length === 0
      ? { note: `当前仅连线 ${wiredCount}/${page.components.length} 颗器件（施工中），待主要连线完工后 readability_index 才反映最终版面质量。` }
      : {}),
    ...(wiringAdvisories.length > 0 ? { wiring_advisories: wiringAdvisories.slice(0, 4) } : {}),
  };
}
