import { placementBox } from '../assembly.js';
import { classifyGnnNet } from '../gnnSubcircuit.js';
import type { ModuleWorkOrder } from '../macroWorkOrder.js';
import type { BoundsNm } from '../padBounds.js';
import { placementPolicy, type Placement, type Proposal } from '../peripheralPolicy.js';
import { moveBox, movePoint, pose, type Turn } from '../pose.js';
import {
  legalizePcbLayoutWithRustWorker,
  type RustLegalizeObstacleInput,
  type RustLegalizePartInput,
} from '../rustCoreBridge.js';
import { clear, contains, EDGE, expand, GAP, GRID, REACH, type Body, type Scene } from '../scene.js';
import { isBoardEdgeOverhangPart } from '../pcbPatch.js';
import {
  computeStrictUsableBounds,
  fitsSceneBoardPolygon,
  icLocalMmToWorldNm,
  type MicroCanonicalSample,
  type MicroMovablePartMeta,
  rotateVec2,
  worldNmToIcLocalMm,
} from './constantsAndTypes.js';

// ---------------------------------------------------------------------------
// 4. Hard Zero-Collision Legalization (Pure Rust `pcb_legalize` + Policy Verifier)
// ---------------------------------------------------------------------------

function snapToGridNm(valNm: number, originNm: number, gridNm = GRID): number {
  return originNm + Math.round((valNm - originNm) / gridNm) * gridNm;
}

function chooseTurnForDirection(
  meta: MicroMovablePartMeta,
  desiredWorldCos: number,
  desiredWorldSin: number,
  desiredWorldCxNm: number,
  desiredWorldCyNm: number,
  flipped = false,
): Turn | undefined {
  if (!meta.rotatable) return undefined;
  const body = meta.body;
  const pin = meta.pin;
  const allowedTurns: Array<Turn | undefined> = [undefined, 90, 180, 270];

  // Polarity guard: only flip 180° when the predicted direction strongly points target pad away from anchor pin
  const vx = meta.target.xNm - desiredWorldCxNm;
  const vy = meta.target.yNm - desiredWorldCyNm;
  const vn = Math.hypot(vx, vy);
  let targetCos = desiredWorldCos;
  let targetSin = desiredWorldSin;
  if (vn > 250_000 && targetCos * (vx / vn) + targetSin * (vy / vn) < -0.55) {
    targetCos = -targetCos;
    targetSin = -targetSin;
  }

  let bestTurn: Turn | undefined = undefined;
  let bestScore = -Infinity;
  for (const t of allowedTurns) {
    const pMoved = movePoint(pin, body, { dxNm: 0, dyNm: 0, ...(t ? { turn: t } : {}) }, flipped);
    const px = pMoved.xNm - body.xNm;
    const py = pMoved.yNm - body.yNm;
    const pn = Math.hypot(px, py) || 1;
    // Preserve learned Micro orientation (0.85) with gentle target-pin tie-break (0.15)
    const alignFlow = (px / pn) * targetCos + (py / pn) * targetSin;
    const alignPin = vn > 100_000 ? (px / pn) * (vx / vn) + (py / pn) * (vy / vn) : 0;
    const sc = alignFlow * 0.85 + alignPin * 0.15;
    if (sc > bestScore) {
      bestScore = sc;
      bestTurn = t;
    }
  }
  return bestTurn;
}

/**
 * Zero-IPC lightweight 2D projection for DoMinO late-stage damped projection (`step = 12, 14`).
 * Pushes overlapping parts clear of the anchor IC, fixed obstacles, and already-placed higher-priority
 * peers while clamping inside `strictUsable` (`scene.board ∩ workOrder.regionBox`).
 */
export function fastDampedProjectCandidateY5(
  scene: Scene,
  sample: MicroCanonicalSample,
  y5U: Float32Array,
  workOrder?: ModuleWorkOrder | null,
): Float32Array | null {
  const nP = sample.nMov;
  if (nP <= 0) return null;
  const strictUsable = computeStrictUsableBounds(scene, workOrder);
  if (!strictUsable) return null;
  const anchorEnv = placementBox(scene, sample.anchor);
  const gapNm = GAP;
  const clampSafe = (val: number, min: number, max: number, half: number): number => {
    const lo = min + half;
    const hi = max - half;
    return lo <= hi ? Math.max(lo, Math.min(hi, val)) : Math.round((min + max) / 2);
  };

  const activeIds = new Set(sample.movParts.map((m) => m.body.id));
  const order = Array.from({ length: nP }, (_, idx) => idx).sort(
    (a, b) => (sample.movParts[b]?.priority ?? 0) - (sample.movParts[a]?.priority ?? 0) || a - b,
  );
  // Seed with anchor IC + ALL fixed/external parts + scene obstacles (copper/keepouts/BoardVoid)
  const placedBoxes: BoundsNm[] = [
    anchorEnv,
    ...scene.parts.filter((p) => p.id !== sample.anchor.id && !activeIds.has(p.id)).map((p) => p.bounds),
    ...scene.obstacles.map((o) => o.bounds),
  ];
  const out = new Float32Array(y5U);
  const rad = (sample.anchorRotDeg * Math.PI) / 180;
  const absCos = Math.abs(Math.cos(rad));
  const absSin = Math.abs(Math.sin(rad));

  for (const idx of order) {
    const meta = sample.movParts[idx];
    const [pxMm, pyMm] = meta.targetPinLocalMm;
    const cxMm = pxMm + y5U[idx * 5 + 0] * 10.0;
    const cyMm = pyMm + y5U[idx * 5 + 1] * 10.0;
    const cr = y5U[idx * 5 + 2];
    const sr = y5U[idx * 5 + 3];
    const env0 = placementBox(scene, meta.body);
    const envSpanX = (env0.maxXNm - env0.minXNm) / 1e6;
    const envSpanY = (env0.maxYNm - env0.minYNm) / 1e6;
    const envLen = Math.max(meta.bodyLenMm, envSpanX, envSpanY);
    const envWid = Math.max(meta.bodyWidMm, Math.min(envSpanX, envSpanY));
    const isHorizLocal = Math.abs(cr) >= Math.abs(sr);
    const localW = isHorizLocal ? envLen : envWid;
    const localH = isHorizLocal ? envWid : envLen;
    const halfWNm = Math.round(0.5 * (absCos * localW + absSin * localH) * 1e6);
    const halfHNm = Math.round(0.5 * (absSin * localW + absCos * localH) * 1e6);

    const worldPt = icLocalMmToWorldNm(cxMm, cyMm, sample.anchorCxNm, sample.anchorCyNm, sample.anchorRotDeg);
    let wx = clampSafe(worldPt.xNm, strictUsable.minXNm, strictUsable.maxXNm, halfWNm);
    let wy = clampSafe(worldPt.yNm, strictUsable.minYNm, strictUsable.maxYNm, halfHNm);

    // Up to 6 micro-relaxation passes with exact 4-direction MTV (exits even full containment in 1 step!)
    for (let iter = 0; iter < 6; iter++) {
      let moved = false;
      for (const box of placedBoxes) {
        const minX = wx - halfWNm;
        const maxX = wx + halfWNm;
        const minY = wy - halfHNm;
        const maxY = wy + halfHNm;
        const overlapX = Math.min(maxX, box.maxXNm) - Math.max(minX, box.minXNm) + gapNm;
        const overlapY = Math.min(maxY, box.maxYNm) - Math.max(minY, box.minYNm) + gapNm;
        if (overlapX > 0 && overlapY > 0) {
          const pushLeft = maxX - box.minXNm + gapNm;
          const pushRight = box.maxXNm - minX + gapNm;
          const pushDown = maxY - box.minYNm + gapNm;
          const pushUp = box.maxYNm - minY + gapNm;
          const candidates: Array<{ nx: number; ny: number; cost: number }> = [
            { nx: wx - pushLeft, ny: wy, cost: pushLeft },
            { nx: wx + pushRight, ny: wy, cost: pushRight },
            { nx: wx, ny: wy - pushDown, cost: pushDown },
            { nx: wx, ny: wy + pushUp, cost: pushUp },
          ].sort((a, b) => a.cost - b.cost);

          let chosen = candidates[0];
          for (const cand of candidates) {
            const cnx = clampSafe(cand.nx, strictUsable.minXNm, strictUsable.maxXNm, halfWNm);
            const cny = clampSafe(cand.ny, strictUsable.minYNm, strictUsable.maxYNm, halfHNm);
            const candBox: BoundsNm = {
              minXNm: cnx - halfWNm,
              maxXNm: cnx + halfWNm,
              minYNm: cny - halfHNm,
              maxYNm: cny + halfHNm,
            };
            if (fitsSceneBoardPolygon(scene, candBox, EDGE)) {
              chosen = { nx: cnx, ny: cny, cost: cand.cost };
              break;
            }
          }
          const nextX = clampSafe(chosen.nx, strictUsable.minXNm, strictUsable.maxXNm, halfWNm);
          const nextY = clampSafe(chosen.ny, strictUsable.minYNm, strictUsable.maxYNm, halfHNm);
          if (nextX !== wx || nextY !== wy) {
            wx = nextX;
            wy = nextY;
            moved = true;
          }
        }
      }
      if (!moved) break;
    }

    placedBoxes.push({
      minXNm: wx - halfWNm,
      maxXNm: wx + halfWNm,
      minYNm: wy - halfHNm,
      maxYNm: wy + halfHNm,
    });
    const [newLx, newLy] = worldNmToIcLocalMm(wx, wy, sample.anchorCxNm, sample.anchorCyNm, sample.anchorRotDeg);
    out[idx * 5 + 0] = Math.max(-2.0, Math.min(2.0, (newLx - pxMm) * 0.1));
    out[idx * 5 + 1] = Math.max(-2.0, Math.min(2.0, (newLy - pyMm) * 0.1));
  }
  return out;
}

function turnToPoseToken(turn: Turn | undefined): number {
  if (turn === 90) return 1;
  if (turn === 180) return 2;
  if (turn === 270) return 3;
  return 0;
}

function poseTokenToTurn(tok: number): Turn | undefined {
  const k = tok & 3;
  if (k === 1) return 90;
  if (k === 2) return 180;
  if (k === 3) return 270;
  return undefined;
}

const NON_BOTTOM_AUTO_REF_RE = /^(?:SW|KEY|BTN|LED|DISP|OLED|LCD|ANT|J|CN|USB|P|X|Y|XTAL|MH|H|TP)\d/i;
const COMPACT_PASSIVE_REF_RE = /^(?:R|C|L|FB|RN|D|TVS|ESD|Z)\d/i;

/**
 * Determine whether a component is eligible for automatic Bottom-side placement (Layer 2)
 * when double-sided assembly (`allowBottomFlip` / `assembly_sides: "double_sided"`) is active.
 * Keeps connectors, switches, LEDs, crystals, through-hole parts, and large ICs/inductors on Top
 * unless explicitly moved by the agent via `nudges` / `default_layer: 2`.
 */
export function isAutoBottomFlipEligible(body: Body): boolean {
  if (body.fixed) return false;
  if (body.pins.length === 0 || body.pins.length > 4) return false;
  if (body.pins.some((p) => p.layer === 12 || p.layer === 3)) return false;
  if (isBoardEdgeOverhangPart(body)) return false;
  if (NON_BOTTOM_AUTO_REF_RE.test(body.ref)) return false;
  if (!COMPACT_PASSIVE_REF_RE.test(body.ref)) return false;
  const wMm = (body.bounds.maxXNm - body.bounds.minXNm) / 1e6;
  const hMm = (body.bounds.maxYNm - body.bounds.minYNm) / 1e6;
  return Math.max(wMm, hMm) <= 4.5 && Math.min(wMm, hMm) <= 3.5;
}

export type BottomFlipPolicyMode = 'off' | 'decoupling_only' | 'all_passives';

export const HIGH_PIN_IC_ANCHOR_REF_RE = /^(U|IC|MCU|DSP|FPGA|SOC)/i;

function isPartDirectlyConnectedToAnchor(body: Body, anchor: Body): boolean {
  const anchorNonGndNets = new Set<string>();
  for (const ap of anchor.pins) {
    if (ap.net && !classifyGnnNet(ap.net).isGnd) {
      anchorNonGndNets.add(ap.net);
    }
  }
  if (anchorNonGndNets.size === 0) return false;
  for (const p of body.pins) {
    if (p.net && anchorNonGndNets.has(p.net)) return true;
  }
  return false;
}

export function isMovPartBottomFlipEligible(
  meta: MicroMovablePartMeta,
  anchor: Body,
  mode: BottomFlipPolicyMode,
): boolean {
  if (mode === 'off') return false;
  if (!isAutoBottomFlipEligible(meta.body)) return false;
  if (mode === 'all_passives') return true;
  // Auto double-sided mode (`opts.allowBottomFlip === undefined`):
  // restrict automatic backside stacking strictly to small SMD decoupling capacitors directly connected to the anchor IC.
  const isCap = meta.isCap || /^C\d/i.test(meta.body.ref);
  if (!isCap) return false;
  return isPartDirectlyConnectedToAnchor(meta.body, anchor);
}

function bodyLayerMask(b: Body, overrideLayer?: 1 | 2): number {
  if (b.pins.some((p) => p.layer === 12 || p.layer === 3)) return 3;
  const ly = overrideLayer ?? (b.layer === 2 ? 2 : 1);
  return ly === 2 ? 2 : 1;
}

/** Deterministic TS grid-ring fallback projector (used only when Rust `eda-core-cli` is unavailable or needs extra staging clearance). */
function projectMotionsFallbackTs(
  scene: Scene,
  sample: MicroCanonicalSample,
  initialMotions: Placement[],
  workOrder?: ModuleWorkOrder | null,
  allowBottomFlip = false,
  partAllowFlip?: ReadonlyArray<boolean>,
): Placement[] {
  const usable = computeStrictUsableBounds(scene, workOrder);
  if (!usable) return [];
  const movIdSet = new Set(sample.movParts.map((m) => m.body.id));
  // Reserve anchor envelope + fixed/external parts. In legacy peripheral mode, also reserve staging boxes
  // to match `peripheralPolicy.ts::validate`; in Block-First `moduleScope`, movable parts vacate their virtual ring!
  const blocked: Array<{ bounds: BoundsNm; mask: number }> = scene.parts
    .filter((b) => !sample.isModuleScope || b.id === sample.anchor.id || !movIdSet.has(b.id))
    .map((b) => ({
      bounds: b.id === sample.anchor.id ? placementBox(scene, b) : b.bounds,
      mask: allowBottomFlip ? bodyLayerMask(b) : 3,
    }));
  const sceneObs = scene.obstacles.map((o) => ({
    bounds: o.bounds,
    mask:
      allowBottomFlip && (o.layer === 1 || o.layer === 2) && o.type !== 'Via' && o.type !== 'BoardVoid'
        ? o.layer === 2
          ? 2
          : 1
        : 3,
  }));

  // Place higher-priority parts first
  const order = initialMotions
    .map((m, idx) => ({ m, idx, prio: sample.movParts[idx]?.priority ?? 0 }))
    .sort((a, b) => b.prio - a.prio || a.idx - b.idx);

  const out: Array<Placement | null> = new Array(initialMotions.length).fill(null);

  for (const { m, idx } of order) {
    const meta = sample.movParts[idx];
    const body = meta.body;
    const env0 = placementBox(scene, body);
    const canFlip =
      allowBottomFlip &&
      (partAllowFlip ? Boolean(partAllowFlip[idx]) : isAutoBottomFlipEligible(body));
    const primaryLayer: 1 | 2 = m.layer ?? (body.layer === 2 ? 2 : 1);
    const layersToTry: Array<1 | 2> = canFlip
      ? primaryLayer === 2
        ? [2, 1]
        : [1, 2]
      : [primaryLayer];

    const tryCandidate = (cand: Placement): boolean => {
      const nextLayer: 1 | 2 = cand.layer ?? (body.layer === 2 ? 2 : 1);
      const flipped = nextLayer !== body.layer;
      const mask = allowBottomFlip ? bodyLayerMask(body, nextLayer) : 3;
      const env = moveBox(env0, body, cand, flipped);
      const solid = moveBox(body.bounds, body, cand, flipped);
      if (!contains(usable, solid)) return false;
      if (!fitsSceneBoardPolygon(scene, solid, EDGE)) return false;
      if (!blocked.every((b) => (b.mask & mask) === 0 || clear(b.bounds, env, GAP))) return false;
      if (!sceneObs.every((o) => (o.mask & mask) === 0 || clear(o.bounds, solid, GAP))) return false;
      blocked.push({ bounds: env, mask });
      out[idx] = cand;
      return true;
    };

    const baseDx = Math.round(m.dxNm / GRID) * GRID;
    const baseDy = Math.round(m.dyNm / GRID) * GRID;
    let placed = false;
    for (const ly of layersToTry) {
      const candBase: Placement = {
        id: m.id,
        dxNm: baseDx,
        dyNm: baseDy,
        ...(m.turn ? { turn: m.turn } : {}),
        ...(ly !== body.layer ? { layer: ly } : {}),
      };
      if (tryCandidate(candBase)) {
        placed = true;
        break;
      }
    }
    if (placed) continue;

    // Grid ring search around proposed center (stride 2*GRID = 0.1016 mm up to 6 mm)
    const stepNm = GRID * 4;
    const turnsToTry: Array<Turn | undefined> = meta.rotatable
      ? [m.turn, ...([undefined, 90, 180, 270] as const).filter((t) => t !== m.turn)]
      : [m.turn];

    for (let ring = 1; ring <= 32 && !placed; ring++) {
      for (let gx = -ring; gx <= ring && !placed; gx++) {
        for (let gy = -ring; gy <= ring && !placed; gy++) {
          if (Math.abs(gx) !== ring && Math.abs(gy) !== ring) continue;
          for (const ly of layersToTry) {
            for (const t of turnsToTry) {
              const c: Placement = {
                id: m.id,
                dxNm: baseDx + gx * stepNm,
                dyNm: baseDy + gy * stepNm,
                ...(t ? { turn: t } : {}),
                ...(ly !== body.layer ? { layer: ly } : {}),
              };
              if (tryCandidate(c)) {
                placed = true;
                break;
              }
            }
            if (placed) break;
          }
        }
      }
    }
  }

  return out.filter((x): x is Placement => x !== null);
}

/**
 * Legalize one sampled `Micro` candidate using pure safe-Rust `pcb_legalize` (`eda-core-cli LEGALIZE`),
 * then independently verify via `placementPolicy(scene, toggled).checkEdits(...)` for 100% zero-collision guarantee.
 */
export async function legalizeMicroCandidate(
  scene: Scene,
  toggled: string[] | undefined,
  sample: MicroCanonicalSample,
  y5Raw: Float32Array,
  workOrder?: ModuleWorkOrder | null,
  allowBottomFlip = false,
  partAllowFlip?: ReadonlyArray<boolean>,
): Promise<{ plan: Proposal; yLeg: Float32Array; engine: 'rust-pcb-legalize' | 'ts-legalize' } | null> {
  const nP = sample.nMov;
  const decodedLocal: Array<{ cxMm: number; cyMm: number; c: number; s: number; sameLayerSign: number }> = [];
  for (let i = 0; i < nP; i++) {
    const [pxMm, pyMm] = sample.movParts[i].targetPinLocalMm;
    const cxMm = pxMm + y5Raw[i * 5 + 0] * 10.0;
    const cyMm = pyMm + y5Raw[i * 5 + 1] * 10.0;
    const cr = y5Raw[i * 5 + 2];
    const sr = y5Raw[i * 5 + 3];
    const sameLayerSign = y5Raw[i * 5 + 4];
    const [sc, ss] = Math.abs(cr) >= Math.abs(sr) ? [cr >= 0 ? 1 : -1, 0] : [0, sr >= 0 ? 1 : -1];
    decodedLocal.push({ cxMm, cyMm, c: sc, s: ss, sameLayerSign });
  }

  // Enforce filter chain monotonic proximity ordering (HF cap closest to IC pin, feed resistor outermost)
  for (const ch of sample.chains) {
    if (ch.length < 2) continue;
    const [tx0, ty0] = sample.movParts[ch[0]].targetPinLocalMm;
    const slots = ch.map((idx) => ({ ...decodedLocal[idx] }));
    slots.sort((a, b) => Math.hypot(a.cxMm - tx0, a.cyMm - ty0) - Math.hypot(b.cxMm - tx0, b.cyMm - ty0));
    for (let k = 0; k < ch.length; k++) decodedLocal[ch[k]] = slots[k];
  }

  // Convert local predictions -> EasyEDA world motions (preserving ONNX bottom-side prediction when approved!)
  const proposedMotions: Placement[] = [];
  const anchorIsBottom = sample.anchorLayer === 2;
  for (let i = 0; i < nP; i++) {
    const meta = sample.movParts[i];
    const d = decodedLocal[i];
    const canFlip =
      allowBottomFlip &&
      (partAllowFlip ? Boolean(partAllowFlip[i]) : isAutoBottomFlipEligible(meta.body));
    const wantBottom = canFlip ? (anchorIsBottom ? d.sameLayerSign >= 0 : d.sameLayerSign < 0) : meta.body.layer === 2;
    const targetLayer: 1 | 2 = wantBottom ? 2 : 1;
    const flipped = targetLayer !== meta.body.layer;
    const worldPt = icLocalMmToWorldNm(d.cxMm, d.cyMm, sample.anchorCxNm, sample.anchorCyNm, sample.anchorRotDeg);
    const [wCos, wSin] = rotateVec2(d.c, d.s, sample.anchorRotDeg);
    const turn = chooseTurnForDirection(meta, wCos, wSin, worldPt.xNm, worldPt.yNm, flipped);
    // Align rotated (and optionally Y-mirrored M_y) bounding-box center to `worldPt`
    const rotBounds0 = moveBox(meta.body.bounds, meta.body, { dxNm: 0, dyNm: 0, ...(turn ? { turn } : {}) }, flipped);
    const refXNm = Math.round((rotBounds0.minXNm + rotBounds0.maxXNm) / 2);
    const refYNm = Math.round((rotBounds0.minYNm + rotBounds0.maxYNm) / 2);
    const dxNm = Math.round((worldPt.xNm - refXNm) / GRID) * GRID;
    const dyNm = Math.round((worldPt.yNm - refYNm) / GRID) * GRID;
    proposedMotions.push({
      id: meta.body.id,
      dxNm,
      dyNm,
      ...(turn ? { turn } : {}),
      ...(flipped ? { layer: targetLayer } : {}),
    });
  }

  // Primary path: pure safe-Rust `pcb_legalize::project_pcb_layout`
  // When `allowBottomFlip` is enabled (double-sided assembly), supply real layer masks (`1`=Top, `2`=Bottom, `3`=Through)
  // so small SMD decoupling caps can legally sit directly behind Top-side ICs with via-witness verification!
  const anchorEnv = placementBox(scene, sample.anchor);
  const movIdSet = new Set(sample.movParts.map((m) => m.body.id));
  const anchorLayerMask = allowBottomFlip ? bodyLayerMask(sample.anchor) : 3;
  const rustObs: RustLegalizeObstacleInput[] = [
    { id: sample.anchor.id, bounds: anchorEnv, layerMask: anchorLayerMask, blocksVia: true },
    // In legacy mode reserve original staging boxes (matching `placementPolicy` invariant);
    // in Block-First `moduleScope` only external non-module parts are fixed obstacles!
    ...scene.parts
      .filter((p) => p.id !== sample.anchor.id && (!sample.isModuleScope || !movIdSet.has(p.id)))
      .map((p) => ({
        id: `orig_${p.id}`,
        bounds: p.bounds,
        layerMask: allowBottomFlip ? bodyLayerMask(p) : 3,
        blocksVia: false,
      })),
    ...scene.obstacles.map((o) => ({
      id: `obs_${o.id}`,
      bounds: o.bounds,
      layerMask:
        allowBottomFlip && (o.layer === 1 || o.layer === 2) && o.type !== 'Via' && o.type !== 'BoardVoid'
          ? o.layer === 2
            ? 2
            : 1
          : 3,
      blocksVia: o.type === 'Via' || o.type === 'BoardVoid' || o.layer === 11,
    })),
  ];

  // Bridge EasyEDA native `M_y` offsets <-> Rust `pcb_legalize` Paper-7 `M_x` protocol:
  // For parts already on Bottom (`origIsBottom`), pre-mirror X so Rust's `M_x` cancels on
  // same-layer moves; whenever a part flips across sides (`flipped`), EasyEDA `turn` and
  // Rust `k` differ by exact ±180° (`(k + 2) & 3`) since `R(k*90°)*M_x === R((k+2)*90°)*M_y`.
  const rustParts: RustLegalizePartInput[] = sample.movParts.map((meta, i) => {
    const m = proposedMotions[i];
    const origIsBottom = meta.body.layer === 2;
    const env = placementBox(scene, meta.body);
    const rawCourtyard = {
      minXNm: env.minXNm - meta.body.xNm,
      minYNm: env.minYNm - meta.body.yNm,
      maxXNm: env.maxXNm - meta.body.xNm,
      maxYNm: env.maxYNm - meta.body.yNm,
    };
    const localCourtyard = origIsBottom
      ? {
          minXNm: -rawCourtyard.maxXNm,
          minYNm: rawCourtyard.minYNm,
          maxXNm: -rawCourtyard.minXNm,
          maxYNm: rawCourtyard.maxYNm,
        }
      : rawCourtyard;
    const canFlip =
      allowBottomFlip &&
      (partAllowFlip ? Boolean(partAllowFlip[i]) : isAutoBottomFlipEligible(meta.body));
    const wantBottom = m.layer === 2 || (m.layer === undefined && origIsBottom);
    const targetBottom = canFlip ? wantBottom : origIsBottom;
    const flipped = targetBottom !== origIsBottom;
    const turnK = turnToPoseToken(m.turn);
    const rustK = flipped ? (turnK + 2) & 3 : turnK;
    const basePose = rustK | (targetBottom ? 4 : 0);
    const legalPoseMask = canFlip
      ? meta.rotatable
        ? 0b1111_1111
        : (1 << (origIsBottom ? 4 : 0)) | (1 << (origIsBottom ? 2 : 6))
      : meta.rotatable
        ? origIsBottom
          ? 0b1111_0000
          : 0b0000_1111
        : 1 << (origIsBottom ? 4 : 0);
    return {
      id: meta.body.id,
      proposedOrigin: { xNm: meta.body.xNm + m.dxNm, yNm: meta.body.yNm + m.dyNm },
      proposedPose: basePose,
      legalPoseMask,
      locked: false,
      isThroughHole: meta.body.pins.some((p) => p.layer === 12 || p.layer === 3),
      localCourtyard,
      pads: meta.body.pins.map((p) => {
        const dx = p.xNm - meta.body.xNm;
        return {
          padId: p.number,
          net: p.net,
          offsetXNm: origIsBottom ? -dx : dx,
          offsetYNm: p.yNm - meta.body.yNm,
          isThroughHole: p.layer === 12 || p.layer === 3,
        };
      }),
      allowBottomFlip: canFlip,
      targetPadId: meta.pin.number,
      targetAnchorPt: { xNm: meta.target.xNm, yNm: meta.target.yNm },
      targetAnchorLayer: allowBottomFlip && anchorIsBottom ? 2 : 1,
      maxTargetReachNm: REACH * 2,
    };
  });

  const strictUsable = computeStrictUsableBounds(scene, workOrder);
  if (!strictUsable) return null;

  let policy: ReturnType<typeof placementPolicy> | null = null;
  if (!sample.isModuleScope) {
    try {
      policy = placementPolicy(scene, toggled, workOrder ?? undefined);
    } catch {
      return null;
    }
  }

  const verifyMotions = (motions: Placement[]): Proposal | null => {
    if (policy) {
      try {
        return policy.checkEdits(motions);
      } catch {
        return null;
      }
    }
    // Generic Block-First zero-collision verifier (layer-aware when double-sided placement is active!)
    const metaById = new Map(sample.movParts.map((m) => [m.body.id, m]));
    const extParts = scene.parts.filter((p) => p.id !== sample.anchor.id && !movIdSet.has(p.id));
    const placedEnvs: Array<{ bounds: BoundsNm; mask: number }> = [
      { bounds: anchorEnv, mask: anchorLayerMask },
      ...extParts.map((p) => ({ bounds: p.bounds, mask: allowBottomFlip ? bodyLayerMask(p) : 3 })),
    ];
    const movesOut: Proposal['moves'] = [];
    for (const m of motions) {
      const meta = metaById.get(m.id);
      if (!meta) continue;
      const nextLayer: 1 | 2 = m.layer ?? (meta.body.layer === 2 ? 2 : 1);
      const flipped = nextLayer !== meta.body.layer;
      const mask = allowBottomFlip ? bodyLayerMask(meta.body, nextLayer) : 3;
      const env0 = placementBox(scene, meta.body);
      const env = moveBox(env0, meta.body, m, flipped);
      const solid = moveBox(meta.body.bounds, meta.body, m, flipped);
      if (!contains(strictUsable, solid) || !fitsSceneBoardPolygon(scene, solid, EDGE)) return null;
      if (!placedEnvs.every((b) => (b.mask & mask) === 0 || clear(b.bounds, env, GAP))) return null;
      if (
        !scene.obstacles.every((o) => {
          const om =
            allowBottomFlip && (o.layer === 1 || o.layer === 2) && o.type !== 'Via' && o.type !== 'BoardVoid'
              ? o.layer === 2
                ? 2
                : 1
              : 3;
          return (om & mask) === 0 || clear(o.bounds, solid, GAP);
        })
      ) {
        return null;
      }
      placedEnvs.push({ bounds: env, mask });
      movesOut.push({
        id: meta.body.id,
        ref: meta.body.ref,
        dxNm: m.dxNm,
        dyNm: m.dyNm,
        ...(m.turn ? { turn: m.turn } : {}),
        ...(flipped ? { layer: nextLayer } : {}),
        net: meta.pin.net,
        pin: meta.pin.number,
        target: meta.target.number,
      });
    }
    if (movesOut.length === 0) return null;
    return {
      anchor: sample.anchor.id,
      moves: movesOut,
      skipped: [],
    };
  };

  let verifiedPlan: Proposal | null = null;
  let usedEngine: 'rust-pcb-legalize' | 'ts-legalize' = 'rust-pcb-legalize';

  // Exact usable box for Rust LEGALIZE: Rust insets `usable` by `edgeClearanceNm`, so pre-expanding
  // `strictUsable = expand(board, -EDGE) ∩ workOrder.regionBox` by `+EDGE` makes Rust enforce the
  // exact `regionBox` interior edges without double-insetting while keeping `EDGE` clearance on `outerPolygon`!
  const runRustLegalizeAttempt = async (phasePadNm: number): Promise<Proposal | null> => {
    const paddedUsable =
      phasePadNm > 0
        ? {
            minXNm: strictUsable.minXNm + phasePadNm,
            minYNm: strictUsable.minYNm + phasePadNm,
            maxXNm: strictUsable.maxXNm - phasePadNm,
            maxYNm: strictUsable.maxYNm - phasePadNm,
          }
        : strictUsable;
    if (paddedUsable.minXNm >= paddedUsable.maxXNm || paddedUsable.minYNm >= paddedUsable.maxYNm) {
      return null;
    }
    const rustUsableRect = workOrder ? expand(paddedUsable, EDGE) : phasePadNm > 0 ? expand(paddedUsable, EDGE) : scene.board;
    const rustRes = await legalizePcbLayoutWithRustWorker({
      usable: rustUsableRect,
      ...(scene.boardPolygon && scene.boardPolygon.length >= 3 && scene.boardOutlineKind !== 'rect'
        ? { outerPolygon: scene.boardPolygon, ...(scene.boardHoles?.length ? { holes: scene.boardHoles } : {}) }
        : {}),
      edgeClearanceNm: EDGE,
      partClearanceNm: GAP + phasePadNm,
      gridNm: GRID,
      gridOrigin: { xNm: sample.movParts[0]?.body.xNm ?? 0, yNm: sample.movParts[0]?.body.yNm ?? 0 },
      searchRadiusNm: 6_000_000,
      maxCandidatesPerPart: 512,
      maxTotalChecks: 40_000,
      obstacles: rustObs,
      parts: rustParts,
    }).catch(() => null);

    if (!rustRes || rustRes.status !== 'feasible' || rustRes.placements.length !== nP) {
      return null;
    }
    const byId = new Map(rustRes.placements.map((p) => [p.id, p]));
    const rustMotions: Placement[] = [];
    for (let i = 0; i < sample.movParts.length; i++) {
      const meta = sample.movParts[i];
      const lp = byId.get(meta.body.id);
      if (!lp) continue;
      // Snap delta to exact GRID multiple relative to original body origin for `placementPolicy`
      const dxNm = snapToGridNm(lp.origin.xNm, meta.body.xNm, GRID) - meta.body.xNm;
      const dyNm = snapToGridNm(lp.origin.yNm, meta.body.yNm, GRID) - meta.body.yNm;
      const lpIsBottom = (lp.pose & 4) !== 0;
      const canFlip =
        allowBottomFlip &&
        (partAllowFlip ? Boolean(partAllowFlip[i]) : isAutoBottomFlipEligible(meta.body));
      const targetLayer: 1 | 2 = canFlip ? (lpIsBottom ? 2 : 1) : (meta.body.layer === 2 ? 2 : 1);
      const flipped = targetLayer !== meta.body.layer;
      const rustK = lp.pose & 3;
      const edaTurnK = flipped ? (rustK + 2) & 3 : rustK;
      const turn = meta.rotatable ? poseTokenToTurn(edaTurnK) : undefined;
      rustMotions.push({
        id: meta.body.id,
        dxNm,
        dyNm,
        ...(turn ? { turn } : {}),
        ...(flipped ? { layer: targetLayer } : {}),
      });
    }
    return verifyMotions(rustMotions);
  };

  verifiedPlan = await runRustLegalizeAttempt(0);
  if (!verifiedPlan) {
    // Retry once with ±GRID/2 clearance cushion when per-part grid phases differ near tight packs/edges
    verifiedPlan = await runRustLegalizeAttempt(Math.ceil(GRID / 2));
  }
  if (verifiedPlan) {
    usedEngine = 'rust-pcb-legalize';
  }

  // Fallback TS zero-collision projector (when Rust CLI missing or per-part grid origins differ)
  if (!verifiedPlan) {
    const tsMotions = projectMotionsFallbackTs(scene, sample, proposedMotions, workOrder, allowBottomFlip, partAllowFlip);
    if (tsMotions.length >= Math.max(1, Math.floor(nP * 0.8))) {
      verifiedPlan = verifyMotions(tsMotions);
      if (verifiedPlan) {
        usedEngine = 'ts-legalize';
      }
    }
  }
  if (!verifiedPlan || verifiedPlan.moves.length === 0) return null;

  const yLeg = proposalToCanonicalY5(scene, sample, verifiedPlan);
  return { plan: verifiedPlan, yLeg, engine: usedEngine };
}

/** Convert any verified `Proposal` back into canonical `[N_mov * 5]` (`dx, dy, cos, sin, lay`) for Critic / NMS. */
export function proposalToCanonicalY5(
  scene: Scene,
  sample: MicroCanonicalSample,
  plan: Proposal,
): Float32Array {
  const moveById = new Map(plan.moves.map((m) => [m.id, m]));
  const y5 = new Float32Array(sample.nMov * 5);

  for (let i = 0; i < sample.nMov; i++) {
    const meta = sample.movParts[i];
    const m = moveById.get(meta.body.id);
    const posed = m ? pose(meta.body, m) : meta.body;
    const cxNm = Math.round((posed.bounds.minXNm + posed.bounds.maxXNm) / 2);
    const cyNm = Math.round((posed.bounds.minYNm + posed.bounds.maxYNm) / 2);
    const [cxMm, cyMm] = worldNmToIcLocalMm(cxNm, cyNm, sample.anchorCxNm, sample.anchorCyNm, sample.anchorRotDeg);
    const [pxMm, pyMm] = meta.targetPinLocalMm;
    const dxN = Math.max(-2.0, Math.min(2.0, (cxMm - pxMm) * 0.1));
    const dyN = Math.max(-2.0, Math.min(2.0, (cyMm - pyMm) * 0.1));

    const posedPin = posed.pins.find((p) => p.number === meta.pin.number) ?? posed.pins[0];
    let cLoc = 1.0;
    let sLoc = 0.0;
    if (posedPin) {
      const [lpx, lpy] = worldNmToIcLocalMm(posedPin.xNm, posedPin.yNm, sample.anchorCxNm, sample.anchorCyNm, sample.anchorRotDeg);
      const vx = lpx - cxMm;
      const vy = lpy - cyMm;
      if (Math.abs(vx) >= Math.abs(vy)) {
        cLoc = vx >= 0 ? 1.0 : -1.0;
        sLoc = 0.0;
      } else {
        cLoc = 0.0;
        sLoc = vy >= 0 ? 1.0 : -1.0;
      }
    }
    const sameLay = posed.layer === sample.anchorLayer ? 1.0 : -1.0;
    y5[i * 5 + 0] = dxN;
    y5[i * 5 + 1] = dyN;
    y5[i * 5 + 2] = cLoc;
    y5[i * 5 + 3] = sLoc;
    y5[i * 5 + 4] = sameLay;
  }
  return y5;
}
