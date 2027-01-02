/**
 * Pure-TS `ref4_damped` Proximal Analytical Refiner & Multi-Candidate Module Partitioner
 * for `Macro` (`BoardFlow-HG v2.1 Compact`).
 *
 * Ports `tools/pcb-macro-lab/v21_closure/refiner_v21.py::analytical_refine_v21_damped`
 * (25 outer steps, cosine damping 1.0->0.10, real-pad WA-WL, decoupling springs,
 * 8x8 Gaussian grid density spreading, cutout void repulsion, thermal & A/D repulsion,
 * soft edge-preference attraction, and 5 contact-normalized proximal projection substeps
 * with exact `lock_drift === 0.000000 mm`).
 *
 * Also synthesizes and scores long-part-safe, zero-overlap Guillotine + legalized module
 * partition candidates against inter-module macro crossings, weighted Manhattan HPWL,
 * edge preferences, and area budgets.
 */
import {
  boxInsideBoardPolygonNm,
  type BoardOutlineKind,
} from './boardGeometry.js';
import {
  normalizeRef,
  round3,
  type RegionBoxMm,
} from './macroWorkOrder.js';
import type { PointNm } from './peripheralTypes.js';

export type CanonicalBoardEdge = 'N' | 'S' | 'E' | 'W';

export function normalizeBoardEdgeInput(raw: unknown): CanonicalBoardEdge | null {
  if (typeof raw !== 'string') return null;
  const v = raw.trim().toLowerCase();
  if (v === 'n' || v === 'north' || v === 'top' || v === 'up' || v === '上') return 'N';
  if (v === 's' || v === 'south' || v === 'bottom' || v === 'down' || v === '下') return 'S';
  if (v === 'e' || v === 'east' || v === 'right' || v === '右') return 'E';
  if (v === 'w' || v === 'west' || v === 'left' || v === '左') return 'W';
  return null;
}

export interface RefinerActiveNet {
  comps: number[];
  padLocalX: number[];
  padLocalY: number[];
  weight: number;
}

export interface RefinerDecoupSpring {
  capIdx: number;
  icIdx: number;
  capLocalX: number;
  capLocalY: number;
  icPadsLocal: Array<[number, number]>;
}

export interface MacroRefinerInput {
  /** Stable identities for resolving exactly coincident axes. */
  refs?: readonly string[];
  V: number;
  boardMm: RegionBoxMm;
  cxMm: number;
  cyMm: number;
  diagMm: number;
  /** Raw `q_pred` normalized coords `[qx0, qy0, ...]` (relative to board center / diagMm). */
  qInit: Float32Array;
  /** Hard-locked component flags (must stay strictly inside board; drift = 0.000000 mm). */
  lockMask: boolean[];
  /** Original positions (mm) for hard-locked components. */
  lockPosMm: Array<{ xMm: number; yMm: number }>;
  /** Initial discrete pose token `0..7` (`rotIdx + 4 * isBottom`). */
  poseTokens: number[];
  /** Library local sizes (unrotated) in mm. */
  compSizesMm: Array<{ w: number; h: number }>;
  /** Model-predicted 4-side halo in mm `[L, R, B, T]` (used as bounded breathing room). */
  halosMm: Array<[number, number, number, number]>;
  /** 8x8 board occupancy grid (`row*8 + col`, row 0 = minY, col 0 = minX). */
  grid8: Float32Array;
  /** Active non-GND nets (`2 <= pads <= 48`) for WA-WL gradient. */
  activeNets: RefinerActiveNet[];
  /** Decoupling springs (cap -> IC power pad). */
  decoupSprings: RefinerDecoupSpring[];
  /** Per-component thermal weight (`> 0.1` triggers pairwise thermal spreading). */
  heatWeights: Float32Array;
  /** Domain ID: `0 = neutral`, `1 = analog`, `2 = digital/noisy`. */
  domainIds: Int8Array;
  /** Optional soft edge preference per component (`N`/`S`/`E`/`W`). */
  edgePrefsByComp?: Array<CanonicalBoardEdge | null>;
  edgeMarginMm?: number;
  steps?: number;
}

export interface MacroRefinerOutput {
  /** Refined world positions (mm) per component `[x0, y0, ...]`. */
  posMm: Array<{ xMm: number; yMm: number }>;
  /** Physically legalized pose tokens (e.g. elongated connectors forced to fit board). */
  poseTokens: number[];
  /** Effective rotated component sizes in mm. */
  orientedSizesMm: Array<{ w: number; h: number }>;
  stepsRun: number;
  meanDecoupMm: number | null;
  overlapRatio: number;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function rotateLocalPad(lx: number, ly: number, poseToken: number): [number, number] {
  const isBottom = (poseToken & 4) !== 0;
  const kx = isBottom ? -lx : lx;
  const ky = ly;
  const kr = poseToken & 3;
  if (kr === 0) return [kx, ky];
  if (kr === 1) return [-ky, kx];
  if (kr === 2) return [-kx, -ky];
  return [ky, -kx];
}

/**
 * Adjust discrete pose token when an elongated component physically cannot fit
 * in its predicted orientation inside the usable board, or when user explicitly
 * requested a horizontal (`N`/`S`) or vertical (`E`/`W`) edge for a long connector.
 */
export function resolveFeasiblePoseToken(
  rawPose: number,
  sizeMm: { w: number; h: number },
  availW: number,
  availH: number,
  edgePref?: CanonicalBoardEdge | null,
  locked = false,
): number {
  if (locked) return rawPose & 7;
  const isBot = rawPose & 4;
  let rot = rawPose & 3;
  const isOdd = (rot & 1) === 1;
  const curW = isOdd ? sizeMm.h : sizeMm.w;
  const curH = isOdd ? sizeMm.w : sizeMm.h;
  const aspect = Math.max(sizeMm.w, sizeMm.h) / Math.max(0.25, Math.min(sizeMm.w, sizeMm.h));

  // Hard physical fit: if current orientation exceeds board axis while 90°-rotated fits, rotate 90°
  const fitsCur = curW <= availW + 1e-3 && curH <= availH + 1e-3;
  const fitsRot = curH <= availW + 1e-3 && curW <= availH + 1e-3;
  if (!fitsCur && fitsRot) {
    rot = (rot + 1) & 3;
    return isBot | rot;
  }

  // Soft edge alignment for elongated parts (aspect >= 2.0, e.g. pin headers / USB / terminal blocks)
  if (edgePref && aspect >= 2.0) {
    const wantHorizontal = edgePref === 'N' || edgePref === 'S';
    const wantVertical = edgePref === 'E' || edgePref === 'W';
    const curHorizontal = curW >= curH;
    if (wantHorizontal && !curHorizontal && curH <= availW + 1e-3 && curW <= availH + 1e-3) {
      rot = (rot + 1) & 3;
    } else if (wantVertical && curHorizontal && curH <= availW + 1e-3 && curW <= availH + 1e-3) {
      rot = (rot + 1) & 3;
    }
  }
  return isBot | rot;
}

/**
 * 25-step Proximal Operator-Splitting Analytical Refiner (`ref4_damped`).
 * Runs in ~1–4 ms on pure CPU JS for 20–200 components.
 */
export function analyticalRefineMacroV21Damped(input: MacroRefinerInput): MacroRefinerOutput {
  const {
    V,
    boardMm,
    cxMm,
    cyMm,
    qInit,
    lockMask,
    lockPosMm,
    compSizesMm,
    halosMm,
    grid8,
    activeNets,
    decoupSprings,
    heatWeights,
    domainIds,
    edgePrefsByComp,
  } = input;

  const W = Math.max(1.0, boardMm.maxXMm - boardMm.minXMm);
  const H = Math.max(1.0, boardMm.maxYMm - boardMm.minYMm);
  const D = Number.isFinite(input.diagMm) && input.diagMm > 1e-3 ? input.diagMm : Math.max(1.0, Math.hypot(W, H));
  const margin = Math.max(0.0, input.edgeMarginMm ?? 0.8);
  const availW = Math.max(1.0, W - 2 * margin);
  const availH = Math.max(1.0, H - 2 * margin);
  const steps = Math.max(0, Math.min(40, input.steps ?? 25));

  // Resolve physically feasible poses first
  const poseTokens = new Array<number>(V);
  const orientedSizesMm = new Array<{ w: number; h: number }>(V);
  const hw = new Float64Array(V);
  const hh = new Float64Array(V);
  const effHw = new Float64Array(V);
  const effHh = new Float64Array(V);
  const areas = new Float64Array(V);
  const isBot = new Uint8Array(V);

  for (let i = 0; i < V; i++) {
    const z = resolveFeasiblePoseToken(
      input.poseTokens[i] ?? 0,
      compSizesMm[i],
      availW,
      availH,
      edgePrefsByComp?.[i],
      lockMask[i],
    );
    poseTokens[i] = z;
    const odd = (z & 1) === 1;
    const ow = odd ? compSizesMm[i].h : compSizesMm[i].w;
    const oh = odd ? compSizesMm[i].w : compSizesMm[i].h;
    orientedSizesMm[i] = { w: ow, h: oh };
    hw[i] = 0.5 * ow;
    hh[i] = 0.5 * oh;
    // Bounded model-predicted halo breathing room (sanitized to [0, 1.2] mm per side)
    const halo = halosMm[i] ?? [0, 0, 0, 0];
    const h0 = Number.isFinite(halo[0]) ? Math.max(0, halo[0]) : 0;
    const h1 = Number.isFinite(halo[1]) ? Math.max(0, halo[1]) : 0;
    const h2 = Number.isFinite(halo[2]) ? Math.max(0, halo[2]) : 0;
    const h3 = Number.isFinite(halo[3]) ? Math.max(0, halo[3]) : 0;
    const hx = Math.min(1.2, 0.35 * (h0 + h1));
    const hy = Math.min(1.2, 0.35 * (h2 + h3));
    effHw[i] = hw[i] + hx * 0.5;
    effHh[i] = hh[i] + hy * 0.5;
    areas[i] = (ow + 0.3 + hx) * (oh + 0.3 + hy);
    isBot[i] = (z & 4) !== 0 ? 1 : 0;
  }

  // Board-centered coordinates p[i] in mm (matches refiner_v21.py convention)
  const px = new Float64Array(V);
  const py = new Float64Array(V);
  const lockPx = new Float64Array(V);
  const lockPy = new Float64Array(V);
  const halfWInit = 0.5 * W;
  const halfHInit = 0.5 * H;
  let movableCount = 0;

  for (let i = 0; i < V; i++) {
    if (lockMask[i]) {
      lockPx[i] = lockPosMm[i].xMm - cxMm;
      lockPy[i] = lockPosMm[i].yMm - cyMm;
      px[i] = lockPx[i];
      py[i] = lockPy[i];
    } else {
      movableCount += 1;
      const limX = Math.max(0.1, halfWInit - Math.min(hw[i] + margin, 0.48 * W));
      const limY = Math.max(0.1, halfHInit - Math.min(hh[i] + margin, 0.48 * H));
      const rawPx = Number.isFinite(qInit[i * 2]) ? qInit[i * 2] * D : 0;
      const rawPy = Number.isFinite(qInit[i * 2 + 1]) ? qInit[i * 2 + 1] * D : 0;
      px[i] = clamp(rawPx, -limX, limX);
      py[i] = clamp(rawPy, -limY, limY);
    }
  }

  if (movableCount === 0 || steps === 0) {
    return {
      posMm: Array.from({ length: V }, (_, i) => ({
        xMm: lockMask[i] ? lockPosMm[i].xMm : round3(cxMm + px[i]),
        yMm: lockMask[i] ? lockPosMm[i].yMm : round3(cyMm + py[i]),
      })),
      poseTokens,
      orientedSizesMm,
      stepsRun: 0,
      meanDecoupMm: null,
      overlapRatio: 0,
    };
  }

  // Pre-rotate active net pad offsets
  const preNets = activeNets.map((net) => {
    const m = net.comps.length;
    const ox = new Float64Array(m);
    const oy = new Float64Array(m);
    for (let k = 0; k < m; k++) {
      const [rx, ry] = rotateLocalPad(net.padLocalX[k], net.padLocalY[k], poseTokens[net.comps[k]]);
      ox[k] = rx;
      oy[k] = ry;
    }
    return { comps: net.comps, ox, oy, weight: Math.max(0.1, net.weight) };
  });

  // Pre-rotate decoupling springs
  const preDecoup = decoupSprings.map((sp) => {
    const [cox, coy] = rotateLocalPad(sp.capLocalX, sp.capLocalY, poseTokens[sp.capIdx]);
    const icOffs = sp.icPadsLocal.map(([lx, ly]) => rotateLocalPad(lx, ly, poseTokens[sp.icIdx]));
    return { capIdx: sp.capIdx, icIdx: sp.icIdx, cox, coy, icOffs };
  });

  const hotIdx: number[] = [];
  const anaIdx: number[] = [];
  const digIdx: number[] = [];
  for (let i = 0; i < V; i++) {
    if (heatWeights[i] > 0.1) hotIdx.push(i);
    if (domainIds[i] === 1) anaIdx.push(i);
    else if (domainIds[i] === 2) digIdx.push(i);
  }

  const halfW = 0.5 * W;
  const halfH = 0.5 * H;
  const gamma = Math.max(1.5, 0.03 * D);
  const baseStep = Math.max(0.4, Math.min(2.0, 0.022 * D));
  const ellT = Math.max(8.0, 0.12 * D);
  const rT = 0.08;
  const rAD = 0.15;
  const rAdMm = 6.0;
  const wDecoup = 1.5;
  const dDecoupTargetMm = 2.5;
  const densW = 10.0;
  const ovSubsteps = 5;
  const ovFrac = 0.45;
  let lamT = 0.0;
  let lamAD = 0.0;

  // 8x8 Gaussian grid setup
  const G = 8;
  const cellArea = Math.max((W / G) * (H / G), 1.0);
  const cellCap = new Float64Array(G * G);
  const gridCx = new Float64Array(G * G);
  const gridCy = new Float64Array(G * G);
  const validCells: Array<[number, number]> = [];
  let hasCutout = false;
  for (let r = 0; r < G; r++) {
    const cyCell = ((r + 0.5) / G - 0.5) * H;
    for (let c = 0; c < G; c++) {
      const idx = r * G + c;
      const gVal = grid8[idx] ?? 1.0;
      const cxCell = ((c + 0.5) / G - 0.5) * W;
      gridCx[idx] = cxCell;
      gridCy[idx] = cyCell;
      cellCap[idx] = Math.max(0.05, gVal) * cellArea * 0.65;
      if (gVal >= 0.4) validCells.push([cxCell, cyCell]);
      if (gVal < 0.15) hasCutout = true;
    }
  }
  if (validCells.length === 0) validCells.push([0, 0]);
  const sigX = Math.max(W / G, 2.0);
  const sigY = Math.max(H / G, 2.0);
  const inv2SigX2 = 0.5 / (sigX * sigX);
  const inv2SigY2 = 0.5 / (sigY * sigY);

  const gWlX = new Float64Array(V);
  const gWlY = new Float64Array(V);
  const gDensX = new Float64Array(V);
  const gDensY = new Float64Array(V);
  const gBndX = new Float64Array(V);
  const gBndY = new Float64Array(V);
  const gTotX = new Float64Array(V);
  const gTotY = new Float64Array(V);

  for (let st = 0; st < steps; st++) {
    const frac = st / Math.max(1, steps - 1);
    const damp = 0.1 + 0.9 * 0.5 * (1.0 + Math.cos(Math.PI * frac));

    gWlX.fill(0);
    gWlY.fill(0);
    gDensX.fill(0);
    gDensY.fill(0);
    gBndX.fill(0);
    gBndY.fill(0);

    // 1) Real-pad WA-WL gradient
    for (const net of preNets) {
      const m = net.comps.length;
      if (m < 2) continue;
      let maxX = -Infinity;
      let minX = Infinity;
      let maxY = -Infinity;
      let minY = Infinity;
      const xs = new Float64Array(m);
      const ys = new Float64Array(m);
      for (let k = 0; k < m; k++) {
        const ci = net.comps[k];
        const x = px[ci] + net.ox[k];
        const y = py[ci] + net.oy[k];
        xs[k] = x;
        ys[k] = y;
        if (x > maxX) maxX = x;
        if (x < minX) minX = x;
        if (y > maxY) maxY = y;
        if (y < minY) minY = y;
      }
      const wScale = net.weight / D;
      for (let axis = 0; axis < 2; axis++) {
        const coords = axis === 0 ? xs : ys;
        const cMax = axis === 0 ? maxX : maxY;
        const cMin = axis === 0 ? minX : minY;
        const ep = new Float64Array(m);
        const en = new Float64Array(m);
        let sumEp = 0;
        let sumEn = 0;
        for (let k = 0; k < m; k++) {
          const vp = Math.exp(clamp((coords[k] - cMax) / gamma, -40, 0));
          const vn = Math.exp(clamp((cMin - coords[k]) / gamma, -40, 0));
          ep[k] = vp;
          en[k] = vn;
          sumEp += vp;
          sumEn += vn;
        }
        let aP = 0;
        let aN = 0;
        for (let k = 0; k < m; k++) {
          ep[k] /= sumEp;
          en[k] /= sumEn;
          aP += ep[k] * coords[k];
          aN += en[k] * coords[k];
        }
        for (let k = 0; k < m; k++) {
          const dAp = ep[k] * (1.0 + (coords[k] - aP) / gamma);
          const dAn = en[k] * (1.0 - (coords[k] - aN) / gamma);
          const ci = net.comps[k];
          if (axis === 0) gWlX[ci] += wScale * (dAp - dAn);
          else gWlY[ci] += wScale * (dAp - dAn);
        }
      }
    }

    // 2) Decoupling capacitor springs
    for (const sp of preDecoup) {
      const cpx = px[sp.capIdx] + sp.cox;
      const cpy = py[sp.capIdx] + sp.coy;
      let bestDx = 0;
      let bestDy = 0;
      let bestD2 = Infinity;
      for (const [iox, ioy] of sp.icOffs) {
        const dx = cpx - (px[sp.icIdx] + iox);
        const dy = cpy - (py[sp.icIdx] + ioy);
        const d2 = dx * dx + dy * dy;
        if (d2 < bestD2) {
          bestD2 = d2;
          bestDx = dx;
          bestDy = dy;
        }
      }
      const dist = Math.sqrt(bestD2 + 0.04);
      const dTgt = Math.max(
        dDecoupTargetMm,
        0.6 * (Math.max(hw[sp.capIdx], hh[sp.capIdx]) + Math.min(hw[sp.icIdx], hh[sp.icIdx])),
      );
      if (dist > dTgt) {
        const gm = wDecoup * Math.min(((dist - dTgt) / D) * 4.0, 1.5);
        const ux = bestDx / dist;
        const uy = bestDy / dist;
        gWlX[sp.capIdx] += gm * ux;
        gWlY[sp.capIdx] += gm * uy;
        gWlX[sp.icIdx] -= 0.15 * gm * ux;
        gWlY[sp.icIdx] -= 0.15 * gm * uy;
      }
    }

    // 3) 8x8 Gaussian-smoothed density spreading per layer
    for (let lay = 0; lay < 2; lay++) {
      const layIdx: number[] = [];
      for (let i = 0; i < V; i++) if (isBot[i] === lay) layIdx.push(i);
      if (layIdx.length < 2) continue;
      const m = layIdx.length;
      const kNorm = new Float64Array(m * 64);
      const occ = new Float64Array(64);
      for (let li = 0; li < m; li++) {
        const ci = layIdx[li];
        let rowSum = 0;
        for (let g = 0; g < 64; g++) {
          const dx = px[ci] - gridCx[g];
          const dy = py[ci] - gridCy[g];
          const kv = Math.exp(-(dx * dx * inv2SigX2 + dy * dy * inv2SigY2));
          kNorm[li * 64 + g] = kv;
          rowSum += kv;
        }
        const invSum = 1.0 / Math.max(rowSum, 1e-9);
        const areaI = areas[ci];
        for (let g = 0; g < 64; g++) {
          const kn = kNorm[li * 64 + g] * invSum;
          kNorm[li * 64 + g] = kn;
          occ[g] += kn * areaI;
        }
      }
      const excess = new Float64Array(64);
      let anyExcess = false;
      for (let g = 0; g < 64; g++) {
        if (occ[g] > cellCap[g]) {
          excess[g] = (occ[g] - cellCap[g]) / cellArea;
          anyExcess = true;
        }
      }
      if (anyExcess) {
        const coeffX = -densW * D * 0.2 / (sigX * sigX);
        const coeffY = -densW * D * 0.2 / (sigY * sigY);
        for (let li = 0; li < m; li++) {
          const ci = layIdx[li];
          let sx = 0;
          let sy = 0;
          for (let g = 0; g < 64; g++) {
            if (excess[g] <= 0) continue;
            const wc = 2.0 * excess[g] * kNorm[li * 64 + g];
            sx += wc * (px[ci] - gridCx[g]);
            sy += wc * (py[ci] - gridCy[g]);
          }
          gDensX[ci] = coeffX * sx;
          gDensY[ci] = coeffY * sy;
        }
      }
    }

    // 4) Cutout void repulsion (irregular/notched/hole boards) + soft edge preferences
    if (hasCutout) {
      for (let i = 0; i < V; i++) {
        if (lockMask[i]) continue;
        const gxi = clamp(Math.floor((px[i] / W + 0.5) * G), 0, G - 1);
        const gyi = clamp(Math.floor((py[i] / H + 0.5) * G), 0, G - 1);
        if (grid8[gyi * G + gxi] < 0.15) {
          let bestD2 = Infinity;
          let bx = 0;
          let by = 0;
          for (const [vx, vy] of validCells) {
            const dx = px[i] - vx;
            const dy = py[i] - vy;
            const d2 = dx * dx + dy * dy;
            if (d2 < bestD2) {
              bestD2 = d2;
              bx = vx;
              by = vy;
            }
          }
          gBndX[i] += (4.0 * (px[i] - bx)) / D;
          gBndY[i] += (4.0 * (py[i] - by)) / D;
        }
      }
    }

    if (edgePrefsByComp) {
      for (let i = 0; i < V; i++) {
        if (lockMask[i]) continue;
        const pref = edgePrefsByComp[i];
        if (!pref) continue;
        // Soft pull toward requested board edge (strong enough to reliably steer ref4_damped
        // centroids across board halves, weaker than hard obstacles / proximal overlap push)
        const targetPull = 2.8;
        if (pref === 'W') {
          const tgtX = -halfW + margin + hw[i] + 1.0;
          if (px[i] > tgtX) gBndX[i] += (targetPull * (px[i] - tgtX)) / D;
        } else if (pref === 'E') {
          const tgtX = halfW - margin - hw[i] - 1.0;
          if (px[i] < tgtX) gBndX[i] += (targetPull * (px[i] - tgtX)) / D;
        } else if (pref === 'S') {
          const tgtY = -halfH + margin + hh[i] + 1.0;
          if (py[i] > tgtY) gBndY[i] += (targetPull * (py[i] - tgtY)) / D;
        } else if (pref === 'N') {
          const tgtY = halfH - margin - hh[i] - 1.0;
          if (py[i] < tgtY) gBndY[i] += (targetPull * (py[i] - tgtY)) / D;
        }
      }
    }

    // Combine base smooth physics gradient
    let g0SqSum = 0;
    for (let i = 0; i < V; i++) {
      const gx = gBndX[i] + gDensX[i] + 0.9 * gWlX[i];
      const gy = gBndY[i] + gDensY[i] + 0.9 * gWlY[i];
      gTotX[i] = gx;
      gTotY[i] = gy;
      if (!lockMask[i]) g0SqSum += gx * gx + gy * gy;
    }
    const R = Math.max(Math.sqrt(g0SqSum / Math.max(1, movableCount * 2) + 1e-12), 1e-3);

    // 5) Bounded Thermal Peak Repulsion (r_T = 0.08)
    if (hotIdx.length >= 2) {
      const hn = hotIdx.length;
      const gTX = new Float64Array(V);
      const gTY = new Float64Array(V);
      const kern = new Float64Array(hn * hn);
      const tVal = new Float64Array(hn);
      const inv2Ell2 = 0.5 / (ellT * ellT);
      let tMax = -Infinity;
      for (let a = 0; a < hn; a++) {
        const ia = hotIdx[a];
        let sumK = 0;
        for (let b = 0; b < hn; b++) {
          if (a === b) continue;
          const ib = hotIdx[b];
          const dx = px[ia] - px[ib];
          const dy = py[ia] - py[ib];
          const kLayer = isBot[ia] === isBot[ib] ? 1.0 : 0.65;
          const kv = kLayer * heatWeights[ib] * Math.exp(-(dx * dx + dy * dy) * inv2Ell2);
          kern[a * hn + b] = kv;
          sumK += kv;
        }
        tVal[a] = heatWeights[ia] + sumK;
        if (tVal[a] > tMax) tMax = tVal[a];
      }
      let meanT = 0;
      for (let a = 0; a < hn; a++) meanT += tVal[a];
      meanT /= hn;
      let varT = 0;
      for (let a = 0; a < hn; a++) varT += (tVal[a] - meanT) ** 2;
      const tau = Math.max(0.5, 0.25 * Math.sqrt(varT / hn) + 1e-3);
      const wt = new Float64Array(hn);
      let sumWt = 0;
      for (let a = 0; a < hn; a++) {
        wt[a] = Math.exp(clamp((tVal[a] - tMax) / tau, -30, 0));
        sumWt += wt[a];
      }
      for (let a = 0; a < hn; a++) wt[a] = 0.5 * (wt[a] / sumWt) + 0.5 / hn;
      const invEll2 = 1.0 / (ellT * ellT);
      for (let a = 0; a < hn; a++) {
        const ia = hotIdx[a];
        let gx = 0;
        let gy = 0;
        for (let b = 0; b < hn; b++) {
          if (a === b) continue;
          const ib = hotIdx[b];
          const wp = (wt[a] + wt[b]) * kern[a * hn + b] * invEll2;
          gx -= wp * (px[ia] - px[ib]);
          gy -= wp * (py[ia] - py[ib]);
        }
        gTX[ia] = gx;
        gTY[ia] = gy;
      }
      let sqT = 0;
      for (let i = 0; i < V; i++) if (!lockMask[i]) sqT += gTX[i] * gTX[i] + gTY[i] * gTY[i];
      const rmsT = Math.sqrt(sqT / Math.max(1, movableCount * 2) + 1e-12);
      if (rmsT > 1e-9) {
        const tgtT = Math.min((rT * R) / (rmsT + 1e-9), 2.0);
        lamT = st === 0 ? tgtT : 0.9 * lamT + 0.1 * tgtT;
        for (let i = 0; i < V; i++) {
          gTotX[i] += lamT * gTX[i];
          gTotY[i] += lamT * gTY[i];
        }
      }
    }

    // 6) Bounded Analog/Digital Isolation Repulsion (r_AD = 0.15)
    if (anaIdx.length >= 1 && digIdx.length >= 1) {
      const gADX = new Float64Array(V);
      const gADY = new Float64Array(V);
      let anyViol = false;
      const invRad2 = 1.0 / (rAdMm * rAdMm);
      for (const ia of anaIdx) {
        for (const id of digIdx) {
          const dx = px[ia] - px[id];
          const dy = py[ia] - py[id];
          const dist = Math.sqrt(dx * dx + dy * dy + 0.25);
          if (dist < rAdMm) {
            anyViol = true;
            const coef = (-2.0 * (rAdMm - dist) * invRad2) / dist;
            gADX[ia] += coef * dx;
            gADY[ia] += coef * dy;
            gADX[id] -= coef * dx;
            gADY[id] -= coef * dy;
          }
        }
      }
      if (anyViol) {
        let sqAD = 0;
        for (let i = 0; i < V; i++) if (!lockMask[i]) sqAD += gADX[i] * gADX[i] + gADY[i] * gADY[i];
        const rmsAD = Math.sqrt(sqAD / Math.max(1, movableCount * 2) + 1e-12);
        if (rmsAD > 1e-9) {
          const tgtAD = Math.min((rAD * R) / (rmsAD + 1e-9), 2.0);
          lamAD = st === 0 ? tgtAD : 0.9 * lamAD + 0.1 * tgtAD;
          for (let i = 0; i < V; i++) {
            gTotX[i] += lamAD * gADX[i];
            gTotY[i] += lamAD * gADY[i];
          }
        }
      }
    }

    // Apply Substep A with cosine-damped step cap & unconditional board-boundary clamp
    // (must clamp BEFORE Substep B's early `!anyColl` break so sparse boards never escape boardMm!)
    const stepMult = -baseStep * damp * D;
    const capA = Math.max(0.6, 0.035 * D) * damp;
    for (let i = 0; i < V; i++) {
      if (lockMask[i]) {
        px[i] = lockPx[i];
        py[i] = lockPy[i];
        continue;
      }
      const dx = stepMult * gTotX[i];
      const dy = stepMult * gTotY[i];
      const dn = Math.hypot(dx, dy);
      const sc = dn > capA ? capA / (dn + 1e-12) : 1.0;
      const limX = Math.max(0.1, halfW - Math.min(hw[i] + margin, 0.48 * W));
      const limY = Math.max(0.1, halfH - Math.min(hh[i] + margin, 0.48 * H));
      px[i] = clamp(px[i] + dx * sc, -limX, limX);
      py[i] = clamp(py[i] + dy * sc, -limY, limY);
    }

    // Substep B: 5 inner contact-normalized penetration-capped proximal projection substeps
    const ovD = 0.25 + 0.75 * damp;
    const rxArr = new Float64Array(V);
    const ryArr = new Float64Array(V);
    const cntArr = new Float64Array(V);
    const maxPenArr = new Float64Array(V);

    for (let sub = 0; sub < ovSubsteps; sub++) {
      rxArr.fill(0);
      ryArr.fill(0);
      cntArr.fill(0);
      maxPenArr.fill(0);
      let anyColl = false;

      for (let i = 0; i < V; i++) {
        for (let j = i + 1; j < V; j++) {
          if (isBot[i] !== isBot[j]) continue;
          const dx = px[i] - px[j];
          const dy = py[i] - py[j];
          const ovX = effHw[i] + effHw[j] + 0.25 - Math.abs(dx);
          if (ovX <= 0) continue;
          const ovY = effHh[i] + effHh[j] + 0.25 - Math.abs(dy);
          if (ovY <= 0) continue;
          anyColl = true;

          const wxAx = 1.0 / (1.0 + Math.exp(clamp((ovX - ovY) / 0.3, -30, 30)));
          const wyAx = 1.0 - wxAx;
          const refCmp = input.refs
            ? input.refs[i].trim().toUpperCase().localeCompare(input.refs[j].trim().toUpperCase())
            : 0;
          const tie = (refCmp !== 0 ? refCmp > 0 : i > j) ? 0.5 : -0.5;
          const sx = Math.abs(dx) > 1e-6 ? dx / Math.sqrt(dx * dx + 0.0144) : tie;
          const sy = Math.abs(dy) > 1e-6 ? dy / Math.sqrt(dy * dy + 0.0144) : tie;
          const fx = wxAx * sx * ovFrac * ovX;
          const fy = wyAx * sy * ovFrac * ovY;
          const pMin = Math.min(ovX, ovY);

          rxArr[i] += fx;
          ryArr[i] += fy;
          cntArr[i] += 1;
          if (pMin > maxPenArr[i]) maxPenArr[i] = pMin;

          rxArr[j] -= fx;
          ryArr[j] -= fy;
          cntArr[j] += 1;
          if (pMin > maxPenArr[j]) maxPenArr[j] = pMin;
        }
      }

      if (!anyColl) break;

      for (let i = 0; i < V; i++) {
        if (lockMask[i]) {
          px[i] = lockPx[i];
          py[i] = lockPy[i];
          continue;
        }
        if (cntArr[i] > 0) {
          const invSqrt = 1.0 / Math.sqrt(cntArr[i]);
          const rx = rxArr[i] * invSqrt;
          const ry = ryArr[i] * invSqrt;
          const rn = Math.hypot(rx, ry);
          const cap = ovFrac * maxPenArr[i] * ovD;
          const sc = rn > cap ? cap / (rn + 1e-12) : 1.0;
          px[i] += rx * sc;
          py[i] += ry * sc;
        }
        const limX = Math.max(0.1, halfW - Math.min(hw[i] + margin, 0.48 * W));
        const limY = Math.max(0.1, halfH - Math.min(hh[i] + margin, 0.48 * H));
        px[i] = clamp(px[i], -limX, limX);
        py[i] = clamp(py[i], -limY, limY);
      }
    }
  }

  // Final diagnostics: decoupling median/mean distance & physical overlap ratio
  let decoupSum = 0;
  let decoupCnt = 0;
  for (const sp of preDecoup) {
    const cpx = px[sp.capIdx] + sp.cox;
    const cpy = py[sp.capIdx] + sp.coy;
    let bestD = Infinity;
    for (const [iox, ioy] of sp.icOffs) {
      const d = Math.hypot(cpx - (px[sp.icIdx] + iox), cpy - (py[sp.icIdx] + ioy));
      if (d < bestD) bestD = d;
    }
    if (Number.isFinite(bestD)) {
      decoupSum += bestD;
      decoupCnt += 1;
    }
  }
  let overlappingComps = 0;
  for (let i = 0; i < V; i++) {
    let hit = false;
    for (let j = 0; j < V; j++) {
      if (i === j || isBot[i] !== isBot[j]) continue;
      if (Math.abs(px[i] - px[j]) < hw[i] + hw[j] && Math.abs(py[i] - py[j]) < hh[i] + hh[j]) {
        hit = true;
        break;
      }
    }
    if (hit) overlappingComps += 1;
  }

  return {
    posMm: Array.from({ length: V }, (_, i) => ({
      xMm: lockMask[i] ? lockPosMm[i].xMm : round3(cxMm + px[i]),
      yMm: lockMask[i] ? lockPosMm[i].yMm : round3(cyMm + py[i]),
    })),
    poseTokens,
    orientedSizesMm,
    stepsRun: steps,
    meanDecoupMm: decoupCnt > 0 ? round3(decoupSum / decoupCnt) : null,
    overlapRatio: round3(overlappingComps / Math.max(1, V)),
  };
}

// ---------------------------------------------------------------------------
// Long-Part-Safe Guillotine Module Partitioner & Multi-Candidate Scorer
// ---------------------------------------------------------------------------

export interface PartitionModuleSpec {
  moduleId: string;
  label: string;
  refs: string[];
  /** Weighted centroid from Macro + ref4_damped. */
  targetCx: number;
  targetCy: number;
  /** Footprint sum area in mm². */
  footprintAreaMm2: number;
  /** Desired area including density & halo breathing room. */
  desiredAreaMm2: number;
  /** Single largest component short & long dimensions (mm). */
  minPartDimMm: number;
  maxPartDimMm: number;
  /** Required orientation bounds when a part exceeds one board axis or has an edge preference. */
  requiredMinWMm: number;
  requiredMinHMm: number;
  /** Dominant requested board edge (if any). */
  preferredEdge: CanonicalBoardEdge | null;
  /** Hard fixed points inside this module (if any). */
  fixedPoints: Array<{ ref: string; xMm: number; yMm: number }>;
}

export interface InterModuleCouplingPair {
  modA: string;
  modB: string;
  weight: number;
}

export interface PartitionBoxCandidate {
  moduleId: string;
  label: string;
  refs: string[];
  centroidXMm: number;
  centroidYMm: number;
  regionBox: RegionBoxMm;
  estimatedAreaMm2: number;
  allocatedAreaMm2: number;
}

export interface ScoredPartitionCandidate {
  strategy: string;
  boxes: PartitionBoxCandidate[];
  feasible: boolean;
  macroCrossings: number;
  weightedManhattanMm: number;
  edgeComplianceScore: number;
  macroFidelityMm: number;
  minAreaHeadroom: number;
  totalScore: number;
}

function orient2dPt(ax: number, ay: number, bx: number, by: number, cx: number, cy: number): number {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}

function segsCross2d(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): boolean {
  const eps = 1e-4;
  if (
    Math.max(ax, bx) < Math.min(cx, dx) - eps ||
    Math.max(cx, dx) < Math.min(ax, bx) - eps ||
    Math.max(ay, by) < Math.min(cy, dy) - eps ||
    Math.max(cy, dy) < Math.min(ay, by) - eps
  ) {
    return false;
  }
  const o1 = orient2dPt(ax, ay, bx, by, cx, cy);
  const o2 = orient2dPt(ax, ay, bx, by, dx, dy);
  const o3 = orient2dPt(cx, cy, dx, dy, ax, ay);
  const o4 = orient2dPt(cx, cy, dx, dy, bx, by);
  return (
    ((o1 > eps && o2 < -eps) || (o1 < -eps && o2 > eps)) &&
    ((o3 > eps && o4 < -eps) || (o3 < -eps && o4 > eps))
  );
}

/**
 * Recursively partition a usable rectangle among `modules` via area-proportional
 * Guillotine cuts that respect `preferredEdge`, elongated part `maxPartDimMm`,
 * and `minModuleGapMm`. Guarantees 100% zero overlap and full board utilization.
 */
export function buildGuillotinePartition(
  modules: ReadonlyArray<PartitionModuleSpec>,
  usable: RegionBoxMm,
  gapMm: number,
  axisBias: 'auto' | 'horizontal_first' | 'vertical_first' = 'auto',
): PartitionBoxCandidate[] | null {
  if (modules.length === 0) return [];
  const uW = usable.maxXMm - usable.minXMm;
  const uH = usable.maxYMm - usable.minYMm;
  if (uW <= 0.5 || uH <= 0.5) return null;

  if (modules.length === 1) {
    const m = modules[0];
    const rb: RegionBoxMm = {
      minXMm: round3(usable.minXMm),
      minYMm: round3(usable.minYMm),
      maxXMm: round3(usable.maxXMm),
      maxYMm: round3(usable.maxYMm),
    };
    return [
      {
        moduleId: m.moduleId,
        label: m.label,
        refs: m.refs.slice(),
        centroidXMm: round3(0.5 * (rb.minXMm + rb.maxXMm)),
        centroidYMm: round3(0.5 * (rb.minYMm + rb.maxYMm)),
        regionBox: rb,
        estimatedAreaMm2: round3(m.footprintAreaMm2),
        allocatedAreaMm2: round3((rb.maxXMm - rb.minXMm) * (rb.maxYMm - rb.minYMm)),
      },
    ];
  }

  // Peel off any module that MUST own a full-span strip (e.g. a 61mm header in an 80x45 board,
  // or a module with an explicit N/S/E/W edge preference when another axis would starve it)
  const totalDesired = modules.reduce((s, m) => s + Math.max(4, m.desiredAreaMm2), 0);

  const tryGroupStripPeel = (
    group: PartitionModuleSpec[],
    edge: CanonicalBoardEdge,
    rest: PartitionModuleSpec[],
  ): PartitionBoxCandidate[] | null => {
    if (group.length === 0 || rest.length === 0) return null;
    const groupDesired = group.reduce((s, m) => s + Math.max(4, m.desiredAreaMm2), 0);
    const areaFrac = clamp(groupDesired / Math.max(1, totalDesired), 0.16, 0.78);
    if (edge === 'S' || edge === 'N') {
      const restMinH = Math.max(4.0, ...rest.map((r) => Math.max(r.requiredMinHMm, r.minPartDimMm + 1.0)));
      const minStripH = Math.max(3.5, ...group.map((m) => Math.max(m.requiredMinHMm, m.minPartDimMm + 1.5)));
      const maxStripH = uH - gapMm - restMinH;
      if (minStripH > maxStripH + 1e-3) return null;
      const targetH = Math.max(minStripH, uH * areaFrac, (groupDesired / Math.max(1, uW)) * 0.92);
      const stripH = clamp(targetH, minStripH, maxStripH);
      const modBox: RegionBoxMm =
        edge === 'S'
          ? { minXMm: usable.minXMm, minYMm: usable.minYMm, maxXMm: usable.maxXMm, maxYMm: usable.minYMm + stripH }
          : { minXMm: usable.minXMm, minYMm: usable.maxYMm - stripH, maxXMm: usable.maxXMm, maxYMm: usable.maxYMm };
      const restBox: RegionBoxMm =
        edge === 'S'
          ? { minXMm: usable.minXMm, minYMm: usable.minYMm + stripH + gapMm, maxXMm: usable.maxXMm, maxYMm: usable.maxYMm }
          : { minXMm: usable.minXMm, minYMm: usable.minYMm, maxXMm: usable.maxXMm, maxYMm: usable.maxYMm - stripH - gapMm };
      // Strip group shares the N/S edge, so partition its members horizontally along X (vertical cuts)
      const gSub = buildGuillotinePartition(
        group.map((m) => ({ ...m, preferredEdge: m.preferredEdge === edge ? null : m.preferredEdge })),
        modBox,
        gapMm,
        'vertical_first',
      );
      const rSub = buildGuillotinePartition(rest, restBox, gapMm, axisBias);
      return rSub && gSub ? [...gSub, ...rSub] : null;
    }
    const restMinW = Math.max(4.0, ...rest.map((r) => Math.max(r.requiredMinWMm, r.minPartDimMm + 1.0)));
    const minStripW = Math.max(3.5, ...group.map((m) => Math.max(m.requiredMinWMm, m.minPartDimMm + 1.5)));
    const maxStripW = uW - gapMm - restMinW;
    if (minStripW > maxStripW + 1e-3) return null;
    const targetW = Math.max(minStripW, uW * areaFrac, (groupDesired / Math.max(1, uH)) * 0.92);
    const stripW = clamp(targetW, minStripW, maxStripW);
    const modBox: RegionBoxMm =
      edge === 'W'
        ? { minXMm: usable.minXMm, minYMm: usable.minYMm, maxXMm: usable.minXMm + stripW, maxYMm: usable.maxYMm }
        : { minXMm: usable.maxXMm - stripW, minYMm: usable.minYMm, maxXMm: usable.maxXMm, maxYMm: usable.maxYMm };
    const restBox: RegionBoxMm =
      edge === 'W'
        ? { minXMm: usable.minXMm + stripW + gapMm, minYMm: usable.minYMm, maxXMm: usable.maxXMm, maxYMm: usable.maxYMm }
        : { minXMm: usable.minXMm, minYMm: usable.minYMm, maxXMm: usable.maxXMm - stripW - gapMm, maxYMm: usable.maxYMm };
    // Strip group shares the W/E edge, so partition its members vertically along Y (horizontal cuts)
    const gSub = buildGuillotinePartition(
      group.map((m) => ({ ...m, preferredEdge: m.preferredEdge === edge ? null : m.preferredEdge })),
      modBox,
      gapMm,
      'horizontal_first',
    );
    const rSub = buildGuillotinePartition(rest, restBox, gapMm, axisBias);
    return rSub && gSub ? [...gSub, ...rSub] : null;
  };
  const tryStripPeel = (
    mod: PartitionModuleSpec,
    edge: CanonicalBoardEdge,
    rest: PartitionModuleSpec[],
  ): PartitionBoxCandidate[] | null => tryGroupStripPeel([mod], edge, rest);

  // Priority 1: Truly elongated module whose required axis span exceeds 56% of uW (must take full-width N/S strip)
  // or genuinely elongated vertical part requiring a full-height W/E strip (NOT a square IC in a short horizontal strip!).
  const longHMod = modules.find(
    (m) => m.requiredMinWMm > uW * 0.56 || (m.maxPartDimMm > uH - 1.0 && m.maxPartDimMm <= uW + 1e-3),
  );
  if (longHMod) {
    const rest = modules.filter((m) => m.moduleId !== longHMod.moduleId);
    const midY = 0.5 * (usable.minYMm + usable.maxYMm);
    const restWantsS = rest.some((r) => r.preferredEdge === 'S');
    const restWantsN = rest.some((r) => r.preferredEdge === 'N');
    const edge: CanonicalBoardEdge =
      longHMod.preferredEdge === 'N' || longHMod.preferredEdge === 'S'
        ? longHMod.preferredEdge
        : restWantsS && !restWantsN
          ? 'N'
          : restWantsN && !restWantsS
            ? 'S'
            : longHMod.targetCy <= midY
              ? 'S'
              : 'N';
    const peeled = tryStripPeel(longHMod, edge, rest);
    if (peeled) return peeled;
  }
  const longVMod = modules.find(
    (m) =>
      (m.requiredMinHMm > uH * 0.56 && m.requiredMinHMm > m.requiredMinWMm * 1.35) ||
      (m.maxPartDimMm > uW - 1.0 && m.maxPartDimMm <= uH + 1e-3),
  );
  if (longVMod) {
    const rest = modules.filter((m) => m.moduleId !== longVMod.moduleId);
    const midX = 0.5 * (usable.minXMm + usable.maxXMm);
    const restWantsW = rest.some((r) => r.preferredEdge === 'W');
    const restWantsE = rest.some((r) => r.preferredEdge === 'E');
    const edge: CanonicalBoardEdge =
      longVMod.preferredEdge === 'W' || longVMod.preferredEdge === 'E'
        ? longVMod.preferredEdge
        : restWantsW && !restWantsE
          ? 'E'
          : restWantsE && !restWantsW
            ? 'W'
            : longVMod.targetCx <= midX
              ? 'W'
              : 'E';
    const peeled = tryStripPeel(longVMod, edge, rest);
    if (peeled) return peeled;
  }

  // Priority 2: Group ALL modules sharing an explicit preferredEdge so multiple modules requesting the
  // same edge (e.g. two West connectors) share that board edge instead of one monopolizing it!
  const edgeOrder: CanonicalBoardEdge[] =
    axisBias === 'horizontal_first'
      ? ['S', 'N', 'W', 'E']
      : axisBias === 'vertical_first'
        ? ['W', 'E', 'S', 'N']
        : ['S', 'N', 'W', 'E'];
  for (const pref of edgeOrder) {
    const axisMatches =
      axisBias === 'auto' ||
      (axisBias === 'horizontal_first' && (pref === 'N' || pref === 'S')) ||
      (axisBias === 'vertical_first' && (pref === 'W' || pref === 'E'));
    if (!axisMatches) continue;
    const group = modules.filter((m) => m.preferredEdge === pref);
    if (group.length === 0 || group.length === modules.length) continue;
    const rest = modules.filter((m) => m.preferredEdge !== pref);
    const peeled = tryGroupStripPeel(group, pref, rest);
    if (peeled) return peeled;
  }

  // General binary split: choose vertical cut (split X) vs horizontal cut (split Y)
  const xs = modules.map((m) => m.targetCx);
  const ys = modules.map((m) => m.targetCy);
  const spreadX = (Math.max(...xs) - Math.min(...xs)) / Math.max(1, uW);
  const spreadY = (Math.max(...ys) - Math.min(...ys)) / Math.max(1, uH);
  const splitVertical =
    axisBias === 'vertical_first'
      ? true
      : axisBias === 'horizontal_first'
        ? false
        : uW >= uH * 1.15
          ? spreadX >= spreadY * 0.65
          : spreadX > spreadY;

  const tryBinaryCut = (vertical: boolean): PartitionBoxCandidate[] | null => {
    const ordered = modules
      .slice()
      .sort((a, b) => {
        if (vertical) {
          const ea = a.preferredEdge === 'W' ? -1 : a.preferredEdge === 'E' ? 1 : 0;
          const eb = b.preferredEdge === 'W' ? -1 : b.preferredEdge === 'E' ? 1 : 0;
          return ea - eb || a.targetCx - b.targetCx || a.moduleId.localeCompare(b.moduleId);
        }
        const ea = a.preferredEdge === 'S' ? -1 : a.preferredEdge === 'N' ? 1 : 0;
        const eb = b.preferredEdge === 'S' ? -1 : b.preferredEdge === 'N' ? 1 : 0;
        return ea - eb || a.targetCy - b.targetCy || a.moduleId.localeCompare(b.moduleId);
      });

    // Rank all candidate split indices k by area balance and try in order (robust for N >= 5)
    const kCandidates: Array<{ k: number; diff: number; leftArea: number }> = [];
    let acc = 0;
    for (let k = 1; k < ordered.length; k++) {
      acc += Math.max(4, ordered[k - 1].desiredAreaMm2);
      kCandidates.push({ k, diff: Math.abs(acc / totalDesired - 0.5), leftArea: acc });
    }
    kCandidates.sort((a, b) => a.diff - b.diff || a.k - b.k);

    for (const cand of kCandidates) {
      const leftGroup = ordered.slice(0, cand.k);
      const rightGroup = ordered.slice(cand.k);
      const frac = clamp(cand.leftArea / Math.max(1, totalDesired), 0.18, 0.82);

      if (vertical) {
        const minLeftW = Math.max(3.0, ...leftGroup.map((m) => Math.max(m.requiredMinWMm, m.minPartDimMm + 1.0)));
        const minRightW = Math.max(3.0, ...rightGroup.map((m) => Math.max(m.requiredMinWMm, m.minPartDimMm + 1.0)));
        const availSplit = uW - gapMm;
        if (minLeftW + minRightW > availSplit + 1e-3) continue;
        const wL = clamp(availSplit * frac, minLeftW, availSplit - minRightW);
        const leftBox: RegionBoxMm = {
          minXMm: usable.minXMm,
          minYMm: usable.minYMm,
          maxXMm: usable.minXMm + wL,
          maxYMm: usable.maxYMm,
        };
        const rightBox: RegionBoxMm = {
          minXMm: usable.minXMm + wL + gapMm,
          minYMm: usable.minYMm,
          maxXMm: usable.maxXMm,
          maxYMm: usable.maxYMm,
        };
        const lRes = buildGuillotinePartition(leftGroup, leftBox, gapMm, 'auto');
        const rRes = buildGuillotinePartition(rightGroup, rightBox, gapMm, 'auto');
        if (lRes && rRes) return [...lRes, ...rRes];
        continue;
      }

      const minBotH = Math.max(3.0, ...leftGroup.map((m) => Math.max(m.requiredMinHMm, m.minPartDimMm + 1.0)));
      const minTopH = Math.max(3.0, ...rightGroup.map((m) => Math.max(m.requiredMinHMm, m.minPartDimMm + 1.0)));
      const availSplit = uH - gapMm;
      if (minBotH + minTopH > availSplit + 1e-3) continue;
      const hB = clamp(availSplit * frac, minBotH, availSplit - minTopH);
      const botBox: RegionBoxMm = {
        minXMm: usable.minXMm,
        minYMm: usable.minYMm,
        maxXMm: usable.maxXMm,
        maxYMm: usable.minYMm + hB,
      };
      const topBox: RegionBoxMm = {
        minXMm: usable.minXMm,
        minYMm: usable.minYMm + hB + gapMm,
        maxXMm: usable.maxXMm,
        maxYMm: usable.maxYMm,
      };
      const bRes = buildGuillotinePartition(leftGroup, botBox, gapMm, 'auto');
      const tRes = buildGuillotinePartition(rightGroup, topBox, gapMm, 'auto');
      if (bRes && tRes) return [...bRes, ...tRes];
    }
    return null;
  };

  return tryBinaryCut(splitVertical) ?? tryBinaryCut(!splitVertical);
}

/**
 * Score a candidate module partition on macro crossings, weighted inter-module
 * Manhattan HPWL, edge-preference compliance, Macro centroid fidelity, and area headroom.
 */
export function scoreMacroPartitionCandidate(
  strategy: string,
  boxes: PartitionBoxCandidate[],
  specsByMod: Map<string, PartitionModuleSpec>,
  couplings: ReadonlyArray<InterModuleCouplingPair>,
  boardMm: RegionBoxMm,
  marginMm: number,
  feasible: boolean,
  boardPolygon?: ReadonlyArray<PointNm>,
  boardHoles?: ReadonlyArray<ReadonlyArray<PointNm>>,
): ScoredPartitionCandidate {
  const byMod = new Map(boxes.map((b) => [b.moduleId, b]));
  const boardW = Math.max(1, boardMm.maxXMm - boardMm.minXMm);
  const boardH = Math.max(1, boardMm.maxYMm - boardMm.minYMm);
  const diag = Math.max(1, Math.hypot(boardW, boardH));

  // Weighted Manhattan & Macro crossings between module pairs
  let weightedManhattanMm = 0;
  const segs: Array<{ modA: string; modB: string; ax: number; ay: number; bx: number; by: number; w: number }> = [];
  for (const c of couplings) {
    const a = byMod.get(c.modA);
    const b = byMod.get(c.modB);
    if (!a || !b) continue;
    const dist = Math.abs(a.centroidXMm - b.centroidXMm) + Math.abs(a.centroidYMm - b.centroidYMm);
    weightedManhattanMm += dist * c.weight;
    segs.push({
      modA: c.modA,
      modB: c.modB,
      ax: a.centroidXMm,
      ay: a.centroidYMm,
      bx: b.centroidXMm,
      by: b.centroidYMm,
      w: c.weight,
    });
  }
  let macroCrossings = 0;
  for (let i = 0; i < segs.length; i++) {
    for (let j = i + 1; j < segs.length; j++) {
      const s1 = segs[i];
      const s2 = segs[j];
      if (s1.modA === s2.modA || s1.modA === s2.modB || s1.modB === s2.modA || s1.modB === s2.modB) {
        continue;
      }
      if (segsCross2d(s1.ax, s1.ay, s1.bx, s1.by, s2.ax, s2.ay, s2.bx, s2.by)) {
        macroCrossings += 1;
      }
    }
  }

  let edgeHits = 0;
  let edgeTotal = 0;
  let dispSum = 0;
  let minAreaHeadroom = Infinity;
  let polygonPenalty = 0;

  for (const b of boxes) {
    const sp = specsByMod.get(b.moduleId);
    if (!sp) continue;
    dispSum += Math.hypot(b.centroidXMm - sp.targetCx, b.centroidYMm - sp.targetCy);
    const headroom = b.allocatedAreaMm2 / Math.max(1, sp.footprintAreaMm2);
    if (headroom < minAreaHeadroom) minAreaHeadroom = headroom;

    if (sp.preferredEdge) {
      edgeTotal += 1;
      const eps = marginMm + 2.5;
      const hit =
        (sp.preferredEdge === 'W' && b.regionBox.minXMm <= boardMm.minXMm + eps) ||
        (sp.preferredEdge === 'E' && b.regionBox.maxXMm >= boardMm.maxXMm - eps) ||
        (sp.preferredEdge === 'S' && b.regionBox.minYMm <= boardMm.minYMm + eps) ||
        (sp.preferredEdge === 'N' && b.regionBox.maxYMm >= boardMm.maxYMm - eps);
      if (hit) edgeHits += 1;
    }

    if (boardPolygon && boardPolygon.length >= 3) {
      const inside = boxInsideBoardPolygonNm(
        {
          minXNm: Math.round(b.regionBox.minXMm * 1e6),
          minYNm: Math.round(b.regionBox.minYMm * 1e6),
          maxXNm: Math.round(b.regionBox.maxXMm * 1e6),
          maxYNm: Math.round(b.regionBox.maxYMm * 1e6),
        },
        boardPolygon,
        boardHoles ?? [],
        Math.round(marginMm * 0.5 * 1e6),
      );
      if (!inside) polygonPenalty += 25;
    }
  }

  const edgeComplianceScore = edgeTotal > 0 ? edgeHits / edgeTotal : 1.0;
  const macroFidelityMm = boxes.length > 0 ? dispSum / boxes.length : 0;
  if (!Number.isFinite(minAreaHeadroom)) minAreaHeadroom = 1.0;
  const usableArea = Math.max(1, Math.max(0.1, boardW - 2 * marginMm) * Math.max(0.1, boardH - 2 * marginMm));
  const totalAllocatedArea = boxes.reduce((s, b) => s + Math.max(0, b.allocatedAreaMm2), 0);
  const boardUtilization = clamp(totalAllocatedArea / usableArea, 0, 1);

  const totalScore =
    (feasible ? 100 : -500) -
    macroCrossings * 18 -
    (weightedManhattanMm / Math.max(1, diag * 10)) * 2.5 -
    (macroFidelityMm / diag) * 14 +
    edgeComplianceScore * 18 +
    Math.min(4.0, Math.log2(1 + Math.max(0, minAreaHeadroom))) * 5 +
    boardUtilization * 16 -
    polygonPenalty;

  return {
    strategy,
    boxes,
    feasible,
    macroCrossings,
    weightedManhattanMm: round3(weightedManhattanMm),
    edgeComplianceScore: round3(edgeComplianceScore),
    macroFidelityMm: round3(macroFidelityMm),
    minAreaHeadroom: round3(minAreaHeadroom),
    totalScore: round3(totalScore),
  };
}

/**
 * Render a compact ASCII floorplan visualization so PCB Orchestrator can directly
 * inspect and show the user module placements and anchor positions during layout discussion.
 */
export function renderAsciiFloorplanMap(
  boardMm: RegionBoxMm,
  modules: ReadonlyArray<{ moduleId: string; regionBox: RegionBoxMm }>,
  anchors: ReadonlyArray<{ ref: string; xMm: number; yMm: number }> = [],
  boardOutlineKind: BoardOutlineKind = 'rect',
): string {
  const cols = 48;
  const rows = 14;
  const w = Math.max(1, boardMm.maxXMm - boardMm.minXMm);
  const h = Math.max(1, boardMm.maxYMm - boardMm.minYMm);
  const grid: string[][] = Array.from({ length: rows }, () => new Array<string>(cols).fill(' '));

  const toCol = (x: number) => clamp(Math.round(((x - boardMm.minXMm) / w) * (cols - 1)), 0, cols - 1);
  const toRow = (y: number) => clamp(Math.round(((boardMm.maxYMm - y) / h) * (rows - 1)), 0, rows - 1);

  const legend: string[] = [];
  modules.forEach((m, idx) => {
    const ch = String.fromCharCode(65 + (idx % 26));
    legend.push(`${ch}=${m.moduleId}`);
    const c0 = toCol(m.regionBox.minXMm);
    const c1 = toCol(m.regionBox.maxXMm);
    const r0 = toRow(m.regionBox.maxYMm);
    const r1 = toRow(m.regionBox.minYMm);
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        if (r === r0 || r === r1) grid[r][c] = '-';
        else if (c === c0 || c === c1) grid[r][c] = '|';
        else if (grid[r][c] === ' ') grid[r][c] = ch.toLowerCase();
      }
    }
    const label = m.moduleId.slice(0, Math.max(2, c1 - c0 - 1));
    const mr = Math.round(0.5 * (r0 + r1));
    const mc = Math.max(c0 + 1, Math.round(0.5 * (c0 + c1) - label.length * 0.5));
    for (let k = 0; k < label.length && mc + k < c1; k++) {
      grid[mr][mc + k] = label[k];
    }
  });

  for (const a of anchors.slice(0, 12)) {
    const r = toRow(a.yMm);
    const c = toCol(a.xMm);
    const tag = a.ref.slice(0, 3);
    if (c + tag.length < cols) {
      for (let k = 0; k < tag.length; k++) grid[r][c + k] = tag[k];
    }
  }

  const corner = boardOutlineKind === 'rect' ? '+' : boardOutlineKind === 'rounded_rect' ? 'o' : '/';
  const topBorder = `${corner}${'─'.repeat(cols)}${corner}  ${round3(w)}×${round3(h)} mm (${boardOutlineKind})`;
  const botBorder = `${corner}${'─'.repeat(cols)}${corner}  [${legend.join(', ')}]`;
  return [topBorder, ...grid.map((row) => `│${row.join('')}│`), botBorder].join('\n');
}

export function normalizeEdgePreferenceMap(
  raw?: Record<string, string>,
): Map<string, CanonicalBoardEdge> {
  const out = new Map<string, CanonicalBoardEdge>();
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, v] of Object.entries(raw)) {
    const edge = normalizeBoardEdgeInput(v);
    if (!edge) continue;
    const key = k.trim();
    if (!key) continue;
    out.set(key, edge);
    out.set(normalizeRef(key), edge);
  }
  return out;
}
