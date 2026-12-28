import type { PcbConstraints } from '@eda-pi/protocol';
import {
  classifyGnnComponent,
  classifyGnnNet,
  parseCapacitanceF,
  parseFrequencyHz,
  parseInductanceH,
  parseResistanceOhm,
  type AnchorGnnPrior,
} from '../gnnSubcircuit.js';
import { normalizeRef, type ModuleWorkOrder } from '../macroWorkOrder.js';
import { pairedBranches } from '../pairedPlacement.js';
import { peripheralScope, scopeSceneToWorkOrder } from '../peripheralScope.js';
import { anchorExit } from '../placementQuality.js';
import { canTurn, canTurnCap } from '../pose.js';
import type { Body, Pin, Scene } from '../scene.js';
import { detectLocalFilterClusters } from '../signalGroups.js';
import { common, type SignalIndex } from '../signalPaths.js';
import {
  COMP_CAT_TO_IDX,
  logitProb,
  MICRO_COND_DIM_CRITIC,
  MICRO_COND_DIM_FLOW,
  MICRO_NUM_RELATIONS,
  type MicroCanonicalSample,
  type MicroModuleScope,
  type MicroMovablePartMeta,
  normLog10Cap,
  normLog10Freq,
  normLog10Ind,
  normLog10Res,
  ROLE_TO_IDX,
  rotateVec2,
  worldNmToIcLocalMm,
} from './constantsAndTypes.js';

// ---------------------------------------------------------------------------
// 1. Scene -> Canonical Micro Sample Extractor (exact 72-dim / 66-dim alignment)
// ---------------------------------------------------------------------------

type RawActiveMicroItem = {
  body: Body;
  pin: Pin;
  target: Pin;
};

/**
 * Generic Block-First `Micro` / `Micro-Judge` sample extractor for ANY functional module
 * (anchor may be `U*`, `J*` Type-C, `Q*`, etc.; movable parts may be 2-pin or multi-pin
 * `R/C/L/D/F/LED/RV/Q/...` staged inside a board-free virtual sandbox or live PCB).
 *
 * Unlike legacy `peripheralScope`, NEVER drops parts due to non-`U*` anchor, in-board position,
 * or non-`R/C` designator. Uses 1-hop -> multi-hop BFS within the module -> GND -> anchor.pins[0]
 * to assign every movable part a meaningful anchor target pad.
 */
export function buildMicroSampleForModule(
  scene: Scene,
  moduleScope: MicroModuleScope,
  constraints?: PcbConstraints | null,
  gnnPrior?: AnchorGnnPrior | null,
): MicroCanonicalSample | null {
  const refSet = new Set(moduleScope.refs.map(normalizeRef).filter(Boolean));
  if (refSet.size < 2) return null;

  const moduleBodies = scene.parts.filter((p) => p.addIntoBom !== false && refSet.has(normalizeRef(p.ref)));
  if (moduleBodies.length < 2) return null;

  const anchorRefNorm = normalizeRef(moduleScope.anchorRef);
  const anchor =
    moduleBodies.find((p) => normalizeRef(p.ref) === anchorRefNorm) ??
    [...moduleBodies].sort((a, b) => b.pins.length - a.pins.length)[0];
  if (!anchor || anchor.pins.length === 0) return null;

  const movBodies = moduleBodies.filter((p) => p.id !== anchor.id && p.pins.length > 0);
  if (movBodies.length === 0) return null;

  const isGndNet = (net: string): boolean => !net || classifyGnnNet(net).isGnd;

  // Map every anchor net -> anchor pins on that net
  const anchorPinsByNet = new Map<string, Pin[]>();
  for (const ap of anchor.pins) {
    if (!ap.net) continue;
    const arr = anchorPinsByNet.get(ap.net) ?? [];
    arr.push(ap);
    anchorPinsByNet.set(ap.net, arr);
  }

  // Build module-internal non-GND net adjacency for multi-hop target pin resolution
  // (e.g. `J1 --VBUS_IN--> F1 --VBUS_5V--> D1, C1, C2, C3` lets D1/C1/C2/C3 target J1's VBUS_IN pad!)
  const modNetToBodies = new Map<string, Array<{ body: Body; pin: Pin }>>();
  for (const b of moduleBodies) {
    for (const p of b.pins) {
      if (!p.net || isGndNet(p.net)) continue;
      const arr = modNetToBodies.get(p.net) ?? [];
      arr.push({ body: b, pin: p });
      modNetToBodies.set(p.net, arr);
    }
  }

  // BFS from anchor non-GND pins to discover shortest hop distance & inherited anchor pin per body
  const hopAnchorTarget = new Map<string, { target: Pin; viaPin: Pin; hops: number }>();
  const queue: Array<{ body: Body; target: Pin; hops: number }> = [];

  for (const mb of movBodies) {
    // 1-hop direct non-GND net shared with anchor (prefer non-common signal over power net)
    let bestDirect: { pin: Pin; target: Pin; score: number } | null = null;
    for (const mp of mb.pins) {
      if (!mp.net || isGndNet(mp.net)) continue;
      const aps = anchorPinsByNet.get(mp.net);
      if (!aps?.length) continue;
      const isSig = !classifyGnnNet(mp.net).isPower;
      for (const ap of aps) {
        const dist = Math.hypot(mp.xNm - ap.xNm, mp.yNm - ap.yNm);
        const sc = (isSig ? 1e12 : 0) - dist;
        if (!bestDirect || sc > bestDirect.score) {
          bestDirect = { pin: mp, target: ap, score: sc };
        }
      }
    }
    if (bestDirect) {
      hopAnchorTarget.set(mb.id, { target: bestDirect.target, viaPin: bestDirect.pin, hops: 1 });
      queue.push({ body: mb, target: bestDirect.target, hops: 1 });
    }
  }

  // Expand 2..4 hops across module-internal non-GND nets
  let qHead = 0;
  while (qHead < queue.length) {
    const cur = queue[qHead++];
    if (cur.hops >= 4) continue;
    for (const p of cur.body.pins) {
      if (!p.net || isGndNet(p.net)) continue;
      const peers = modNetToBodies.get(p.net) ?? [];
      for (const peer of peers) {
        if (peer.body.id === anchor.id || hopAnchorTarget.has(peer.body.id)) continue;
        hopAnchorTarget.set(peer.body.id, { target: cur.target, viaPin: peer.pin, hops: cur.hops + 1 });
        queue.push({ body: peer.body, target: cur.target, hops: cur.hops + 1 });
      }
    }
  }

  const rawActive: RawActiveMicroItem[] = [];
  for (const mb of movBodies) {
    const resolved = hopAnchorTarget.get(mb.id);
    if (resolved) {
      rawActive.push({ body: mb, pin: resolved.viaPin, target: resolved.target });
      continue;
    }
    // Fallback: shared GND pad on anchor, or nearest non-GND pad on mb -> anchor.pins[0]
    let fallbackPin = mb.pins.find((p) => p.net && !isGndNet(p.net)) ?? mb.pins[0];
    let fallbackTarget = anchor.pins[0];
    let bestD = Infinity;
    for (const mp of mb.pins) {
      if (!mp.net) continue;
      const aps = anchorPinsByNet.get(mp.net);
      if (!aps?.length) continue;
      for (const ap of aps) {
        const d = Math.hypot(mp.xNm - ap.xNm, mp.yNm - ap.yNm);
        if (d < bestD) {
          bestD = d;
          fallbackPin = mp;
          fallbackTarget = ap;
        }
      }
    }
    rawActive.push({ body: mb, pin: fallbackPin, target: fallbackTarget });
  }

  return assembleMicroSampleFromActive(scene, anchor, rawActive, constraints, gnnPrior, true);
}

export function buildMicroSampleFromScene(
  scene: Scene,
  toggled?: string[],
  constraints?: PcbConstraints | null,
  gnnPrior?: AnchorGnnPrior | null,
  workOrder?: ModuleWorkOrder | null,
): MicroCanonicalSample | null {
  let effectiveScene = scene;
  let anchor: Body;
  let rawActive: RawActiveMicroItem[];
  try {
    if (workOrder) {
      effectiveScene = scopeSceneToWorkOrder(scene, workOrder).scopedScene;
    }
    const scoped = peripheralScope(effectiveScene, toggled);
    anchor = scoped.anchor;
    rawActive = scoped.active;
  } catch {
    return null;
  }
  if (workOrder) {
    const activeRefSet = new Set((workOrder.refs ?? []).map(normalizeRef).filter(Boolean));
    const dnpRefSet = new Set((workOrder.dnpRefs ?? []).map(normalizeRef).filter(Boolean));
    if (!activeRefSet.has(normalizeRef(anchor.ref))) return null;
    rawActive = rawActive.filter(({ body }) => {
      const nr = normalizeRef(body.ref);
      return activeRefSet.has(nr) && !dnpRefSet.has(nr) && body.addIntoBom !== false;
    });
  }
  if (!rawActive.length) return null;

  return assembleMicroSampleFromActive(scene, anchor, rawActive, constraints, gnnPrior, false);
}

function assembleMicroSampleFromActive(
  scene: Scene,
  anchor: Body,
  rawActive: RawActiveMicroItem[],
  constraints?: PcbConstraints | null,
  gnnPrior?: AnchorGnnPrior | null,
  isModuleScope = false,
): MicroCanonicalSample | null {
  if (!rawActive.length) return null;

  const anchorCxNm = Math.round((anchor.bounds.minXNm + anchor.bounds.maxXNm) / 2);
  const anchorCyNm = Math.round((anchor.bounds.minYNm + anchor.bounds.maxYNm) / 2);
  const anchorRotDeg = Number.isFinite(anchor.rotation) ? anchor.rotation : 0;

  // Compute anchor local unrotated bbox half-extents
  const aWWorldMm = Math.max(0.4, (anchor.bounds.maxXNm - anchor.bounds.minXNm) / 1e6);
  const aHWorldMm = Math.max(0.4, (anchor.bounds.maxYNm - anchor.bounds.minYNm) / 1e6);
  const rotMod = (((Math.round(anchorRotDeg / 90) * 90) % 180) + 180) % 180;
  const anchorWMm = rotMod === 90 ? aHWorldMm : aWWorldMm;
  const anchorHMm = rotMod === 90 ? aWWorldMm : aHWorldMm;
  const anchorHw: [number, number] = [anchorWMm * 0.1, anchorHMm * 0.1];

  // Deterministically sort movable passives by intrinsic IC pin angle + ref (zero placement leakage, matching `layout_tensors.py:304`)
  const active = rawActive
    .map((item) => {
      const [pxMm, pyMm] = worldNmToIcLocalMm(item.target.xNm, item.target.yNm, anchorCxNm, anchorCyNm, anchorRotDeg);
      const pinAngle = Math.atan2(pyMm, pxMm);
      return { item, pinAngleRounded: Math.round(pinAngle * 1e4) / 1e4 };
    })
    .sort((a, b) => a.pinAngleRounded - b.pinAngleRounded || a.item.body.ref.localeCompare(b.item.body.ref))
    .map((x) => x.item);

  // Build PCB net index for pair, filter chain, and true global net-degree extraction (`graph_features.py:264-290`)
  const byNet: SignalIndex = new Map();
  const netCompDegree = new Map<string, Set<string>>();
  const bodies = new Map<string, Body>();
  for (const body of scene.parts) {
    bodies.set(body.id, body);
    for (const pin of body.pins) {
      if (!pin.net) continue;
      const arr = byNet.get(pin.net) ?? [];
      arr.push({ body, pin });
      byNet.set(pin.net, arr);
      let cset = netCompDegree.get(pin.net);
      if (!cset) {
        cset = new Set();
        netCompDegree.set(pin.net, cset);
      }
      cset.add(body.id);
    }
  }

  const fillNetSummary32 = (base: number, body: Body) => {
    const cNets = new Set<string>();
    for (const p of body.pins) {
      if (p.net) cNets.add(p.net);
    }
    const degs: number[] = [];
    let touchesPwr = false;
    let touchesGnd = false;
    let touchesSig = false;
    let sigNetCnt = 0;
    for (const nname of cNets) {
      const deg = netCompDegree.get(nname)?.size ?? 1;
      degs.push(deg);
      const cls = classifyGnnNet(nname);
      if (cls.isPower) touchesPwr = true;
      else if (cls.isGnd) touchesGnd = true;
      else {
        touchesSig = true;
        sigNetCnt += 1;
      }
    }
    cond72[base + 24] = touchesPwr ? 1.0 : 0.0;
    cond72[base + 25] = touchesGnd ? 1.0 : 0.0;
    cond72[base + 26] = degs.length > 0 ? Math.log1p(Math.max(...degs)) : 0.0;
    cond72[base + 27] = degs.length > 0 ? Math.log1p(Math.min(...degs)) : 0.0;
    cond72[base + 28] = Math.log1p(cNets.size);
    cond72[base + 29] = cNets.size > 0 && !touchesSig ? 1.0 : 0.0;
    cond72[base + 30] = touchesSig ? 1.0 : 0.0;
    cond72[base + 31] = body.pins.length === 2 && sigNetCnt >= 2 ? 1.0 : 0.0;
  };

  // Min anchor pin pitch (for automatic turbo tier escalation on fine-pitch ICs)
  let minPitchNm = Infinity;
  for (let i = 0; i < anchor.pins.length; i++) {
    for (let j = i + 1; j < anchor.pins.length; j++) {
      const d = Math.hypot(anchor.pins[i].xNm - anchor.pins[j].xNm, anchor.pins[i].yNm - anchor.pins[j].yNm);
      if (d > 10_000 && d < minPitchNm) minPitchNm = d;
    }
  }

  // Detect pairs & RC/LC filter chains
  const activeIdSet = new Set(active.map((a) => a.body.id));
  const idToMovIdx = new Map<string, number>();
  active.forEach((a, i) => idToMovIdx.set(a.body.id, i));

  const pairIdxList: Array<[number, number]> = pairedBranches(
    byNet,
    bodies,
    active.map(({ body, pin }) => ({ id: body.id, ref: body.ref, net: pin.net })),
    anchor,
  )
    .filter((p) => p.legs.length === 2)
    .map((p): [number, number] => [idToMovIdx.get(p.legs[0].body.id) ?? -1, idToMovIdx.get(p.legs[1].body.id) ?? -1])
    .filter(([a, b]) => a >= 0 && b >= 0 && a !== b);
  const pairSet = new Set<number>(pairIdxList.flat());

  const confirmed = (c: Body) => Boolean(c.ref && c.addIntoBom !== false);
  const filterClusters = detectLocalFilterClusters(byNet, anchor, activeIdSet, confirmed);
  const chainIdxList: number[][] = [];
  const hfSet = new Set<number>();
  const feedSet = new Set<number>();
  const bulkSet = new Set<number>();
  for (const cl of filterClusters) {
    const idxs = cl.orderedIds.map((id) => idToMovIdx.get(id)).filter((x): x is number => x !== undefined);
    if (idxs.length >= 2) {
      chainIdxList.push(idxs);
      hfSet.add(idxs[0]);
      if (cl.feed && idToMovIdx.has(cl.feed.id)) feedSet.add(idToMovIdx.get(cl.feed.id)!);
      for (const k of idxs.slice(1)) {
        if (!feedSet.has(k)) bulkSet.add(k);
      }
    }
  }

  // Unconnected / protected exit pins (up to 12)
  const activeTargetKeys = new Set(active.map((a) => `${a.target.number}|${a.target.net}`));
  const protectedExits = new Set(
    (constraints?.protected_exits ?? [])
      .filter((e) => e.ref.toUpperCase() === anchor.ref.toUpperCase())
      .map((e) => e.pin),
  );
  const exitPinsRaw: Array<{ xNm: number; yNm: number; nx: number; ny: number; net: string }> = [];
  for (const pin of anchor.pins) {
    if (!pin.net) continue;
    const isProt = protectedExits.has(pin.number);
    if (!isProt && common.test(pin.net)) continue;
    if (!activeTargetKeys.has(`${pin.number}|${pin.net}`) || isProt) {
      const ex = anchorExit(pin, anchor.bounds);
      if (ex.depth <= 1_500_000) {
        const [lnx, lny] = rotateVec2(ex.x, ex.y, -anchorRotDeg);
        exitPinsRaw.push({ xNm: pin.xNm, yNm: pin.yNm, nx: lnx, ny: lny, net: pin.net });
      }
    }
    if (exitPinsRaw.length >= 12) break;
  }

  // Fixed context obstacles (<= 12: prioritize signal-connected IC/CONN/XTAL <= 35 mm, else nearby <= 15 mm; matching `layout_tensors.py:338-375`)
  const movSigNets = new Set<string>();
  for (const { body, pin } of active) {
    for (const p of [pin, body.pins.find((q) => q.id !== pin.id)]) {
      if (!p?.net) continue;
      const cls = classifyGnnNet(p.net);
      if (!cls.isPower && !cls.isGnd) movSigNets.add(p.net);
    }
  }
  const fixedObsRaw = scene.parts
    .filter((p) => p.id !== anchor.id && !activeIdSet.has(p.id) && p.addIntoBom !== false)
    .map((p) => {
      const obCxNm = Math.round((p.bounds.minXNm + p.bounds.maxXNm) / 2);
      const obCyNm = Math.round((p.bounds.minYNm + p.bounds.maxYNm) / 2);
      const distMm = Math.hypot(obCxNm - anchorCxNm, obCyNm - anchorCyNm) / 1e6;
      const catOb = classifyGnnComponent(p.ref, p.name ?? '', p.pins.length);
      const sharesSig = p.pins.some((pin) => pin.net && movSigNets.has(pin.net));
      const isSigCtx = (catOb === 'IC' || catOb === 'CONN' || catOb === 'XTAL') && sharesSig;
      return { part: p, distMm, isSigCtx };
    })
    .filter((x) => x.distMm <= (x.isSigCtx ? 35.0 : 15.0))
    .sort((a, b) => Number(b.isSigCtx) - Number(a.isSigCtx) || a.distMm - b.distMm || a.part.ref.localeCompare(b.part.ref))
    .slice(0, 12)
    .map((x) => x.part);

  const nP = active.length;
  const nExit = exitPinsRaw.length;
  const nObs = fixedObsRaw.length;
  const nTot = 1 + nP + nExit + nObs;

  const cond72 = new Float32Array(nTot * MICRO_COND_DIM_FLOW);
  const fixedPose = new Float32Array(nTot * 5);

  const priorityRefSet = new Set(
    (constraints?.priority_targets ?? [])
      .filter((p) => p.target_ic.toUpperCase() === anchor.ref.toUpperCase())
      .map((p) => p.ref.toUpperCase()),
  );
  const gnnRoleByRef = new Map((gnnPrior?.roles ?? []).map((r) => [r.ref.toUpperCase(), r]));

  // Node 0: Anchor IC (pass `forceAnchorIc = true` matching `gnnSubcircuit.ts:537` & `layout_tensors.py:393`)
  {
    const base = 0;
    const anchorCat = classifyGnnComponent(anchor.ref, anchor.name ?? '', anchor.pins.length, true);
    cond72[base + (COMP_CAT_TO_IDX[anchorCat] ?? 0)] = 1.0;
    cond72[base + 10] = anchorCat === 'IC' && anchor.pins.length >= 16 ? 1.0 : 0.0;
    cond72[base + 11] = Math.log1p(Math.max(anchorWMm, anchorHMm));
    cond72[base + 12] = Math.log1p(Math.min(anchorWMm, anchorHMm));
    cond72[base + 13] = Math.min(anchorWMm, anchorHMm) / Math.max(anchorWMm, anchorHMm, 0.1);
    cond72[base + 14] = Math.log1p(Math.max(1, anchor.pins.length));
    cond72[base + 15] = anchor.pins.length === 2 ? 1.0 : 0.0;
    fillNetSummary32(base, anchor);
    cond72[base + 32] = 1.0; // node_type = anchor
    cond72[base + 36] = anchorHw[0];
    cond72[base + 37] = anchorHw[1];
    cond72[base + 48] = anchorHw[0];
    cond72[base + 49] = anchorHw[1];
    fixedPose[0] = 0.0;
    fixedPose[1] = 0.0;
    fixedPose[2] = 1.0;
    fixedPose[3] = 0.0;
    fixedPose[4] = 1.0;
  }

  // Anchor pad local coords by net (for flow_extra[3..5])
  const icPtsByNet = new Map<string, Array<[number, number]>>();
  for (const ap of anchor.pins) {
    if (!ap.net) continue;
    const pt = worldNmToIcLocalMm(ap.xNm, ap.yNm, anchorCxNm, anchorCyNm, anchorRotDeg);
    const arr = icPtsByNet.get(ap.net) ?? [];
    arr.push(pt);
    icPtsByNet.set(ap.net, arr);
  }

  // Movable peripheral parts [1..nP]
  const movParts: MicroMovablePartMeta[] = [];
  for (let i = 0; i < nP; i++) {
    const { body, pin, target } = active[i];
    const otherPin = body.pins.find((p) => p.id !== pin.id);
    const niNode = 1 + i;
    const base = niNode * MICRO_COND_DIM_FLOW;

    const cat = classifyGnnComponent(body.ref, body.name ?? '', body.pins.length);
    const spanXMm = Math.max(0.2, (body.bounds.maxXNm - body.bounds.minXNm) / 1e6);
    const spanYMm = Math.max(0.2, (body.bounds.maxYNm - body.bounds.minYNm) / 1e6);
    const bodyLenMm = Math.max(spanXMm, spanYMm);
    const bodyWidMm = Math.min(spanXMm, spanYMm);
    const padSpanMm = otherPin
      ? Math.hypot(pin.xNm - otherPin.xNm, pin.yNm - otherPin.yNm) / 1e6
      : bodyLenMm * 0.7;

    const isCap = /^C\d+$/i.test(body.ref) || cat === 'C';
    const isSmallCap = isCap && bodyLenMm <= 1.8;
    const isBulkCap = isCap && bodyLenMm >= 2.2;
    const refUp = body.ref.toUpperCase();
    let priority = 5;
    if (priorityRefSet.has(refUp)) priority = 35;
    else if (hfSet.has(i)) priority = 30;
    else if (feedSet.has(i)) priority = -25;
    else if (bulkSet.has(i)) priority = -10;
    else if (isSmallCap) priority = 25;
    else if (/^R\d+$/i.test(body.ref)) priority = 10;
    else if (isBulkCap) priority = -10;

    const [pxMm, pyMm] = worldNmToIcLocalMm(target.xNm, target.yNm, anchorCxNm, anchorCyNm, anchorRotDeg);
    const ex = anchorExit(target, anchor.bounds);
    const [nxLocal, nyLocal] = rotateVec2(ex.x, ex.y, -anchorRotDeg);
    const nNorm = Math.hypot(nxLocal, nyLocal) || 1;
    const outNx = nxLocal / nNorm;
    const outNy = nyLocal / nNorm;

    const tNetCls = classifyGnnNet(pin.net);
    const [capHas, capNorm] = normLog10Cap(cat === 'C' ? parseCapacitanceF(body.name ?? '') : null);
    const [resHas, resNorm] = normLog10Res(cat === 'R' || cat === 'FB' ? parseResistanceOhm(body.name ?? '') : null);
    const [indHas, indNorm] = normLog10Ind(cat === 'L' ? parseInductanceH(body.name ?? '') : null);
    const [freqHas, freqNorm] = normLog10Freq(cat === 'XTAL' ? parseFrequencyHz(body.name ?? '') : null);

    // node_feats_32 [0..31] (exact parity with `graph_features.py::_encode_comp_node`)
    cond72[base + (COMP_CAT_TO_IDX[cat] ?? 8)] = 1.0;
    cond72[base + 10] = cat === 'IC' && body.pins.length >= 16 ? 1.0 : 0.0;
    cond72[base + 11] = Math.log1p(Math.max(0.1, bodyLenMm));
    cond72[base + 12] = Math.log1p(Math.max(0.1, bodyWidMm));
    cond72[base + 13] = bodyWidMm / Math.max(bodyLenMm, 0.1);
    cond72[base + 14] = Math.log1p(Math.max(2, body.pins.length));
    cond72[base + 15] = body.pins.length === 2 ? 1.0 : 0.0;
    cond72[base + 16] = capHas;
    cond72[base + 17] = capNorm;
    cond72[base + 18] = resHas;
    cond72[base + 19] = resNorm;
    cond72[base + 20] = indHas;
    cond72[base + 21] = indNorm;
    cond72[base + 22] = freqHas;
    cond72[base + 23] = freqNorm;
    fillNetSummary32(base, body);

    // node_type [32..35] -> movable = idx 1 -> col 33
    cond72[base + 33] = 1.0;
    // geom_static [36..49]
    cond72[base + 36] = bodyLenMm * 0.1;
    cond72[base + 37] = bodyWidMm * 0.1;
    cond72[base + 38] = padSpanMm * 0.1;
    cond72[base + 39] = pxMm * 0.1;
    cond72[base + 40] = pyMm * 0.1;
    cond72[base + 41] = outNx;
    cond72[base + 42] = outNy;
    const chRole = hfSet.has(i) ? 1.0 : feedSet.has(i) ? -1.0 : bulkSet.has(i) ? 0.5 : 0.0;
    cond72[base + 43] = isCap ? 1.0 : 0.0;
    cond72[base + 44] = Math.max(-1.0, Math.min(1.0, priority / 35.0));
    cond72[base + 45] = chRole;
    cond72[base + 46] = pairSet.has(i) ? 1.0 : 0.0;
    cond72[base + 47] = !tNetCls.isPower && !tNetCls.isGnd ? 1.0 : 0.0;
    cond72[base + 48] = anchorHw[0];
    cond72[base + 49] = anchorHw[1];

    // gnn_priors [50..65] (exact 16-dim parity with `layout_tensors.py::compute_gnn_priors_for_samples`:
    //   [50..59] = full 10-class softmax role_probs
    //   [60..65] = clipped raw Head-4 prior [log1p(dist), orient_logits(3), chain_rank_logit, same_layer_logit])
    const gnnEntry = gnnRoleByRef.get(refUp);
    if (gnnEntry) {
      if (Array.isArray(gnnEntry.role_probs) && gnnEntry.role_probs.length === 10) {
        for (let r = 0; r < 10; r++) {
          const v = gnnEntry.role_probs[r];
          cond72[base + 50 + r] = Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0;
        }
      } else {
        const rIdx = ROLE_TO_IDX[gnnEntry.role] ?? 9;
        const conf = Math.max(0.1, Math.min(1.0, gnnEntry.confidence));
        const rem = (1.0 - conf) / 9.0;
        for (let r = 0; r < 10; r++) {
          cond72[base + 50 + r] = r === rIdx ? conf : rem;
        }
      }
      const pp = gnnEntry.placement_prior;
      if (pp) {
        if (Array.isArray(pp.raw_prior) && pp.raw_prior.length >= 6) {
          for (let d = 0; d < 6; d++) {
            const v = pp.raw_prior[d];
            cond72[base + 60 + d] = Number.isFinite(v) ? Math.max(-5.0, Math.min(5.0, v)) : 0.0;
          }
        } else {
          // Exact inverse fallback when raw logits are absent (e.g. unit-test mocks)
          cond72[base + 60] = Math.max(-5.0, Math.min(5.0, Math.log1p(Math.max(0, pp.pred_dist_mm))));
          const oIdx = pp.orient === 'radial_inward' ? 0 : pp.orient === 'radial_outward' ? 1 : 2;
          cond72[base + 61] = oIdx === 0 ? 1.5 : -1.5;
          cond72[base + 62] = oIdx === 1 ? 1.5 : -1.5;
          cond72[base + 63] = oIdx === 2 ? 1.5 : -1.5;
          cond72[base + 64] = logitProb(pp.chain_rank);
          cond72[base + 65] = logitProb(pp.same_layer_prob);
        }
      }
    }

    movParts.push({
      index: i,
      body,
      pin,
      otherPin,
      target,
      targetPinLocalMm: [pxMm, pyMm],
      outwardNormalLocal: [outNx, outNy],
      bodyLenMm,
      bodyWidMm,
      padSpanMm,
      priority,
      rotatable: isModuleScope ? !body.fixed : canTurn(body) || canTurnCap(body),
      canTurn180: isModuleScope ? !body.fixed && body.pins.length === 2 : canTurnCap(body),
      isCap,
    });
  }

  // Fill flow_extra [66..71] for movable nodes
  const chainStepNorm = new Float32Array(nP).fill(-1.0);
  for (const ch of chainIdxList) {
    const denom = Math.max(1, ch.length - 1);
    for (let k = 0; k < ch.length; k++) chainStepNorm[ch[k]] = k / denom;
  }
  const pinGrpBuckets = new Map<string, number[]>();
  for (let i = 0; i < nP; i++) {
    const key = `${movParts[i].target.number}|${movParts[i].pin.net}`;
    const arr = pinGrpBuckets.get(key) ?? [];
    arr.push(i);
    pinGrpBuckets.set(key, arr);
  }
  const pinGrpIdx = new Float32Array(nP);
  const pinGrpCnt = new Float32Array(nP);
  for (const grp of pinGrpBuckets.values()) {
    grp.sort((a, b) => movParts[b].priority - movParts[a].priority || movParts[a].bodyLenMm - movParts[b].bodyLenMm || movParts[a].body.ref.localeCompare(movParts[b].body.ref));
    const cnt = grp.length;
    for (let rk = 0; rk < cnt; rk++) {
      pinGrpIdx[grp[rk]] = cnt > 1 ? rk / (cnt - 1) : 0.0;
      pinGrpCnt[grp[rk]] = Math.log1p(cnt) / 2.5;
    }
  }
  for (let i = 0; i < nP; i++) {
    const base = (1 + i) * MICRO_COND_DIM_FLOW;
    cond72[base + 66] = pinGrpIdx[i];
    cond72[base + 67] = pinGrpCnt[i];
    cond72[base + 68] = chainStepNorm[i];
    const oNet = movParts[i].otherPin?.net ?? '';
    const otherPts = oNet ? (icPtsByNet.get(oNet) ?? []) : [];
    if (otherPts.length > 0) {
      const [pxMm, pyMm] = movParts[i].targetPinLocalMm;
      let best = otherPts[0];
      let bestD = Math.hypot(best[0] - pxMm, best[1] - pyMm);
      for (const pt of otherPts.slice(1)) {
        const d = Math.hypot(pt[0] - pxMm, pt[1] - pyMm);
        if (d < bestD) {
          bestD = d;
          best = pt;
        }
      }
      cond72[base + 69] = 1.0;
      cond72[base + 70] = Math.max(-2.0, Math.min(2.0, (best[0] - pxMm) * 0.1));
      cond72[base + 71] = Math.max(-2.0, Math.min(2.0, (best[1] - pyMm) * 0.1));
    }
  }

  // Exit corridor nodes [1+nP .. 1+nP+nExit-1]
  for (let j = 0; j < nExit; j++) {
    const ex = exitPinsRaw[j];
    const niNode = 1 + nP + j;
    const base = niNode * MICRO_COND_DIM_FLOW;
    const [exX, exY] = worldNmToIcLocalMm(ex.xNm, ex.yNm, anchorCxNm, anchorCyNm, anchorRotDeg);
    const cxC = (exX + 1.6 * ex.nx) * 0.1;
    const cyC = (exY + 1.6 * ex.ny) * 0.1;
    cond72[base + 30] = 1.0;
    cond72[base + 34] = 1.0; // node_type = exit_corridor
    cond72[base + 36] = 0.28;
    cond72[base + 37] = 0.06;
    cond72[base + 39] = exX * 0.1;
    cond72[base + 40] = exY * 0.1;
    cond72[base + 41] = ex.nx;
    cond72[base + 42] = ex.ny;
    cond72[base + 48] = anchorHw[0];
    cond72[base + 49] = anchorHw[1];
    fixedPose[niNode * 5 + 0] = cxC;
    fixedPose[niNode * 5 + 1] = cyC;
    fixedPose[niNode * 5 + 2] = ex.nx;
    fixedPose[niNode * 5 + 3] = ex.ny;
    fixedPose[niNode * 5 + 4] = 1.0;
  }

  // Fixed obstacle nodes [1+nP+nExit .. nTot-1]
  for (let j = 0; j < nObs; j++) {
    const ob = fixedObsRaw[j];
    const niNode = 1 + nP + nExit + j;
    const base = niNode * MICRO_COND_DIM_FLOW;
    const cornersLocal = [
      worldNmToIcLocalMm(ob.bounds.minXNm, ob.bounds.minYNm, anchorCxNm, anchorCyNm, anchorRotDeg),
      worldNmToIcLocalMm(ob.bounds.minXNm, ob.bounds.maxYNm, anchorCxNm, anchorCyNm, anchorRotDeg),
      worldNmToIcLocalMm(ob.bounds.maxXNm, ob.bounds.minYNm, anchorCxNm, anchorCyNm, anchorRotDeg),
      worldNmToIcLocalMm(ob.bounds.maxXNm, ob.bounds.maxYNm, anchorCxNm, anchorCyNm, anchorRotDeg),
    ];
    const ox0 = Math.min(...cornersLocal.map((c) => c[0]));
    const oy0 = Math.min(...cornersLocal.map((c) => c[1]));
    const ox1 = Math.max(...cornersLocal.map((c) => c[0]));
    const oy1 = Math.max(...cornersLocal.map((c) => c[1]));
    const cxMm = 0.5 * (ox0 + ox1);
    const cyMm = 0.5 * (oy0 + oy1);
    const wMm = Math.max(0.3, ox1 - ox0);
    const hMm = Math.max(0.3, oy1 - oy0);
    const catOb = classifyGnnComponent(ob.ref, ob.name ?? '', ob.pins.length);
    const [capHasOb, capNormOb] = normLog10Cap(catOb === 'C' ? parseCapacitanceF(ob.name ?? '') : null);
    const [resHasOb, resNormOb] = normLog10Res(catOb === 'R' || catOb === 'FB' ? parseResistanceOhm(ob.name ?? '') : null);
    const [indHasOb, indNormOb] = normLog10Ind(catOb === 'L' ? parseInductanceH(ob.name ?? '') : null);
    const [freqHasOb, freqNormOb] = normLog10Freq(catOb === 'XTAL' ? parseFrequencyHz(ob.name ?? '') : null);
    cond72[base + (COMP_CAT_TO_IDX[catOb] ?? 8)] = 1.0;
    cond72[base + 10] = catOb === 'IC' && ob.pins.length >= 16 ? 1.0 : 0.0;
    cond72[base + 11] = Math.log1p(Math.max(wMm, hMm));
    cond72[base + 12] = Math.log1p(Math.min(wMm, hMm));
    cond72[base + 13] = Math.min(wMm, hMm) / Math.max(wMm, hMm, 0.1);
    cond72[base + 14] = Math.log1p(Math.max(1, ob.pins.length));
    cond72[base + 15] = ob.pins.length === 2 ? 1.0 : 0.0;
    cond72[base + 16] = capHasOb;
    cond72[base + 17] = capNormOb;
    cond72[base + 18] = resHasOb;
    cond72[base + 19] = resNormOb;
    cond72[base + 20] = indHasOb;
    cond72[base + 21] = indNormOb;
    cond72[base + 22] = freqHasOb;
    cond72[base + 23] = freqNormOb;
    fillNetSummary32(base, ob);
    cond72[base + 35] = 1.0; // node_type = fixed_obstacle
    cond72[base + 36] = Math.max(0.03, wMm * 0.1);
    cond72[base + 37] = Math.max(0.03, hMm * 0.1);
    cond72[base + 39] = cxMm * 0.1;
    cond72[base + 40] = cyMm * 0.1;
    cond72[base + 48] = anchorHw[0];
    cond72[base + 49] = anchorHw[1];
    fixedPose[niNode * 5 + 0] = cxMm * 0.1;
    fixedPose[niNode * 5 + 1] = cyMm * 0.1;
    fixedPose[niNode * 5 + 2] = 1.0;
    fixedPose[niNode * 5 + 3] = 0.0;
    fixedPose[niNode * 5 + 4] = ob.layer === anchor.layer ? 1.0 : -1.0;
  }

  // Extract cond66 slice for Micro-Judge
  const cond66 = new Float32Array(nTot * MICRO_COND_DIM_CRITIC);
  for (let n = 0; n < nTot; n++) {
    cond66.set(
      cond72.subarray(n * MICRO_COND_DIM_FLOW, n * MICRO_COND_DIM_FLOW + MICRO_COND_DIM_CRITIC),
      n * MICRO_COND_DIM_CRITIC,
    );
  }

  // Build 6-relation row-normalized adjacency [6, nTot, nTot]
  const adjRaw = new Float32Array(MICRO_NUM_RELATIONS * nTot * nTot);
  const addBi = (rel: number, u: number, v: number) => {
    if (u === v) return;
    adjRaw[(rel * nTot + u) * nTot + v] = 1.0;
    adjRaw[(rel * nTot + v) * nTot + u] = 1.0;
  };

  const nodesByNet = new Map<string, Set<number>>();
  const addNetNode = (nname: string, idx: number) => {
    if (!nname) return;
    let s = nodesByNet.get(nname);
    if (!s) {
      s = new Set();
      nodesByNet.set(nname, s);
    }
    s.add(idx);
  };
  for (const ap of anchor.pins) addNetNode(ap.net, 0);
  for (let i = 0; i < nP; i++) {
    addNetNode(movParts[i].pin.net, 1 + i);
    if (movParts[i].otherPin?.net) addNetNode(movParts[i].otherPin!.net, 1 + i);
  }
  for (let j = 0; j < nExit; j++) addNetNode(exitPinsRaw[j].net, 1 + nP + j);
  for (let j = 0; j < nObs; j++) {
    for (const p of fixedObsRaw[j].pins) addNetNode(p.net, 1 + nP + nExit + j);
  }

  for (const [nname, nset] of nodesByNet.entries()) {
    const arr = Array.from(nset).sort((a, b) => a - b);
    if (arr.length < 2) continue;
    const cls = classifyGnnNet(nname);
    const rel = cls.isGnd ? 2 : cls.isPower ? 1 : 0;
    if (rel === 2 && arr.length > 20) {
      if (nset.has(0)) for (const u of arr) addBi(rel, 0, u);
      continue;
    }
    for (let a = 0; a < arr.length; a++) {
      for (let b = a + 1; b < arr.length; b++) addBi(rel, arr[a], arr[b]);
    }
  }

  // Relation 3: adjacent DIFFERENT IC pins proximity (<= 1.8 mm -> 0.18 in scaled coords; matching `layout_tensors.py:518-528`)
  for (let i = 0; i < nP; i++) {
    const pxI = cond72[(1 + i) * MICRO_COND_DIM_FLOW + 39];
    const pyI = cond72[(1 + i) * MICRO_COND_DIM_FLOW + 40];
    const pinI = movParts[i].target.number;
    for (let j = i + 1; j < nP; j++) {
      if (movParts[j].target.number === pinI) continue;
      const pxJ = cond72[(1 + j) * MICRO_COND_DIM_FLOW + 39];
      const pyJ = cond72[(1 + j) * MICRO_COND_DIM_FLOW + 40];
      if (Math.hypot(pxI - pxJ, pyI - pyJ) <= 0.18) addBi(3, 1 + i, 1 + j);
    }
    for (let j = 0; j < nExit; j++) {
      const pxE = cond72[(1 + nP + j) * MICRO_COND_DIM_FLOW + 39];
      const pyE = cond72[(1 + nP + j) * MICRO_COND_DIM_FLOW + 40];
      if (Math.hypot(pxI - pxE, pyI - pyE) <= 0.18) addBi(3, 1 + i, 1 + nP + j);
    }
  }
  for (let a = 0; a < nExit; a++) {
    const pxA = cond72[(1 + nP + a) * MICRO_COND_DIM_FLOW + 39];
    const pyA = cond72[(1 + nP + a) * MICRO_COND_DIM_FLOW + 40];
    for (let b = a + 1; b < nExit; b++) {
      const pxB = cond72[(1 + nP + b) * MICRO_COND_DIM_FLOW + 39];
      const pyB = cond72[(1 + nP + b) * MICRO_COND_DIM_FLOW + 40];
      if (Math.hypot(pxA - pxB, pyA - pyB) <= 0.18) addBi(3, 1 + nP + a, 1 + nP + b);
    }
  }
  // Relation 4: symmetric pairs
  for (const [a, b] of pairIdxList) addBi(4, 1 + a, 1 + b);
  // Relation 5: same pin target group OR same filter chain
  for (const grp of pinGrpBuckets.values()) {
    for (let a = 0; a < grp.length; a++) {
      for (let b = a + 1; b < grp.length; b++) addBi(5, 1 + grp[a], 1 + grp[b]);
    }
  }
  for (const ch of chainIdxList) {
    for (let a = 0; a < ch.length; a++) {
      for (let b = a + 1; b < ch.length; b++) addBi(5, 1 + ch[a], 1 + ch[b]);
    }
  }

  // Row-normalize each relation channel
  const adj = new Float32Array(adjRaw.length);
  for (let rel = 0; rel < MICRO_NUM_RELATIONS; rel++) {
    for (let r = 0; r < nTot; r++) {
      let rowSum = 0;
      const rowOff = (rel * nTot + r) * nTot;
      for (let c = 0; c < nTot; c++) rowSum += adjRaw[rowOff + c];
      const denom = Math.max(rowSum, 1.0);
      for (let c = 0; c < nTot; c++) adj[rowOff + c] = adjRaw[rowOff + c] / denom;
    }
  }

  return {
    anchor,
    anchorCxNm,
    anchorCyNm,
    anchorRotDeg,
    anchorLayer: anchor.layer,
    anchorHw,
    nMov: nP,
    nExit,
    nObs,
    nTotal: nTot,
    movParts,
    pairs: pairIdxList,
    chains: chainIdxList,
    condFeats72: cond72,
    condFeats66: cond66,
    fixedPose,
    adj,
    minAnchorPinPitchNm: Number.isFinite(minPitchNm) ? minPitchNm : 1_270_000,
    ...(isModuleScope ? { isModuleScope: true } : {}),
  };
}
