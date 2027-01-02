/**
 * P1 Equivalent Pin / Resistor-Channel Swapping & SCH↔PCB Back-Annotation ECO (`pinSwapEco.ts`).
 *
 * Solves structural routing crossings that pure PCB placement cannot remove (e.g. 4-element isolated
 * resistor arrays `RN6..RN16` driving 7-segment decoders `U55..U60 -> DS1..DS6`, or non-polarized
 * 2-pin passives whose 1<->2 swap eliminates pad crossing without moving locked footprints):
 *
 * 1. **Fail-Closed Equivalence Discovery** (`analyzePinSwapCandidates`):
 *    - Independent dual-inline resistor arrays (`RN*` / `RP*` / `RA*` with 4/6/8/10/12/16 pins):
 *      verifies symmetric opposite pairs `(1,2k), (2,2k-1), ..., (k,k+1)` geometrically AND checks
 *      no pin is tied to global power/GND/clock/crystal/bussed-common rails.
 *    - Cross-package channel swapping (`allowCrossPackage: true`, default `true` when proven safe):
 *      ONLY groups two `RN*` packages into the same equivalence class when their BOM identity
 *      (`part + value + lcsc + pkg + eda_device_uuid` from `.eda-agent/modules/<id>/circuit.yaml`,
 *      or identical `name` + exact pad geometry when no `circuit.yaml` exists) is 100% identical!
 *    - Non-polarized 2-pin passives (`R*`, non-polar ceramic `C*`, `L*`, `FB*`): optional `1 <-> 2`
 *      end swap when crossing reduction is significant (`includeTwoPinPassives`).
 *
 * 2. **Optimal Minimum-Crossing Assignment Solver**:
 *    - Uses exact Hungarian (Kuhn-Munkres) bipartite assignment over `(electrical edge -> physical channel)`
 *      with optimal symmetric end orientation `(pinA->net1, pinB->net2)` vs `(pinA->net2, pinB->net1)`,
 *      followed by 2-opt pairwise channel-swap refinement directly minimizing exact 2D ratline crossings
 *      (`crossings * 100 + hpwl_mm`).
 *    - Asserts the **Electrical Graph Isomorphism Invariant** before returning: the multiset of
 *      undirected `{netA, netB}` edges per BOM-identical equivalence class MUST be 100% unchanged!
 *
 * 3. **Closed-Loop ECO Persistence & Blueprint/Schematic/PCB Sync**:
 *    - Persists auditable proposals in `.eda-agent/eco/pin-swap/<eco_id>.json`.
 *    - Generates exact `circuit.yaml` `nets_upsert` patches + `plan_changes` notes (compatible with
 *      `syncModuleBlueprint` with 100% BOM immutability).
 *    - Live EasyEDA schematic swap (`applyPinSwapToSchematic`) swaps exclusive wire net labels /
 *      netports atomically when safe, or emits a precise `sch_handoff_brief` for hard-wired pins.
 *    - Post-import PCB verification (`verifyPinSwapOnPcbScene`) proves every swapped `REF.PIN` now
 *      carries its exact target net on the live PCB scene.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseCircuitYaml, type CircuitYaml } from '@eda-pi/protocol';
import type { EdaBridge } from '../bridge/edaBridge.js';
import {
  clearNetlistCache,
  ensureTargetSchematicPage,
  fetchAllSchematicComponents,
  fetchAllSchematicWires,
} from '../tools/edaInspectService.js';
import { moveOrModifyNetFlagOrPort } from '../tools/sch-write/editService.js';
import { extractRawWireSegments, fetchPinsForPrimitive, str } from '../tools/sch-write/geometryAndDevices.js';
import { syncModuleBlueprint, type ModuleBlueprintSyncPatch } from '../tools/workflowService.js';
import { classifyGnnNet } from './gnnSubcircuit.js';
import type { ModuleBlock, ModuleBlockVariant } from './moduleBlock.js';
import { normalizeAngleDeg, normalizeRefKey } from './pcbPatch.js';
import { computePartRelativeTransform, transformPartOffset } from './pose.js';
import type { Body, Scene } from './scene.js';

export type PinSwapEcoStatus =
  | 'proposed'
  | 'requested_sch_eco'
  | 'blueprint_applied'
  | 'schematic_applied'
  | 'needs_sch_rewire'
  | 'sch_rework_done'
  | 'synced_to_pcb'
  | 'rejected';

export interface PinSwapEcoDispatchMeta {
  originPcbSessionId?: string;
  schOrchestratorSessionId?: string;
  requestedAt?: string;
  completedAt?: string;
  schSummary?: string;
  targetScriptSessions?: Array<{
    taskId: string;
    sessionId?: string;
    sessionName?: string;
    targetPage?: string;
    messageCount?: number;
    recommendedAction: 'message' | 'dispatch_rework';
  }>;
}

export interface PinSwapChannelEdge {
  netA: string;
  netB: string;
}

export interface PinSwapRemapItem {
  ref: string;
  pin: string;
  oldNet: string;
  newNet: string;
  taskId?: string;
}

export interface PinSwapChannelAssignment {
  groupId: string;
  equivalenceKey: string;
  ref: string;
  pinA: string;
  pinB: string;
  oldNetA: string;
  oldNetB: string;
  newNetA: string;
  newNetB: string;
  changed: boolean;
}

export interface PinSwapGroupSummary {
  groupId: string;
  kind: 'resistor_array' | 'two_pin_passive';
  equivalenceKey: string;
  refs: string[];
  channelCount: number;
  changedChannels: number;
  crossingsBefore: number;
  crossingsAfter: number;
  crossingsEliminated: number;
  hpwlBeforeMm: number;
  hpwlAfterMm: number;
  hpwlSavedMm: number;
  isomorphismVerified: boolean;
}

export interface PinSwapBlueprintPatch {
  taskId: string;
  netsUpsert: Record<string, string[]>;
  planChangeNote: string;
}

export interface PinSwapEcoProposal {
  ecoId: string;
  status: PinSwapEcoStatus;
  createdAt: string;
  updatedAt: string;
  scope: {
    blockId?: string;
    refs?: string[];
    allowCrossPackage: boolean;
    includeTwoPinPassives: boolean;
  };
  groups: PinSwapGroupSummary[];
  assignments: PinSwapChannelAssignment[];
  pinRemaps: PinSwapRemapItem[];
  blueprintPatches: PinSwapBlueprintPatch[];
  totals: {
    eligibleGroups: number;
    changedChannels: number;
    changedPins: number;
    crossingsBefore: number;
    crossingsAfter: number;
    crossingsEliminated: number;
    hpwlBeforeMm: number;
    hpwlAfterMm: number;
    hpwlSavedMm: number;
  };
  equivalenceProof: {
    verified: boolean;
    classesChecked: number;
    edgeCountPreserved: number;
  };
  summary: string;
  schHandoffBrief?: string;
  ecoDispatch?: PinSwapEcoDispatchMeta;
  lastApplyResult?: Record<string, unknown>;
}

interface BlueprintComponentInfo {
  taskId: string;
  ref: string;
  part: string;
  value: string;
  lcsc: string;
  pkg: string;
  edaDeviceUuid: string;
  note: string;
  dnp: boolean;
}

interface LoadedBlueprints {
  byRef: Map<string, BlueprintComponentInfo>;
  docsByTask: Map<string, CircuitYaml>;
}

interface PadCoord {
  refKey: string;
  ref: string;
  pin: string;
  net: string;
  netU: string;
  xMm: number;
  yMm: number;
}

interface PhysicalChannel {
  ref: string;
  refKey: string;
  pinA: string;
  pinB: string;
  xA: number;
  yA: number;
  xB: number;
  yB: number;
  cx: number;
  cy: number;
  oldNetA: string;
  oldNetB: string;
}

interface ElectricalResistor {
  id: number;
  net1: string;
  net2: string;
  /** External partner pad coordinate (outside this equivalence group) for net1 / net2, if unique/known. */
  ext1: [number, number] | null;
  ext2: [number, number] | null;
}

const r3 = (n: number) => Math.round(n * 1000) / 1000;

const RES_ARRAY_REF_RE = /^(RN|RP|RA)\d+/i;
const TWO_PIN_NONPOLAR_REF_RE = /^(R|C|L|FB)\d+/i;
const POLARIZED_HINT_RE = /(electrolytic|tantalum|polar|铝电解|钽电容|有极性|diode|led|tvs|zener|schottky|\bCP\d)/i;
const BUSSED_ARRAY_HINT_RE = /(bussed|common\s*pin|共阳|共阴|公共端|总线型)/i;

const SENSITIVE_NET_HINT_RE =
  /(^|[_-])(xtal|osc|clk|clock|usb[_-]?d[pm]|d[+-]|can[hl]|diff|tx[pn]|rx[pn]|rf|ant)($|[_-\d])/i;

function isPowerOrSensitiveNet(net: string): boolean {
  const n = net.trim();
  if (!n) return true;
  const cls = classifyGnnNet(n);
  if (cls.isGnd || cls.isPower) return true;
  if (SENSITIVE_NET_HINT_RE.test(n)) return true;
  return false;
}

function segmentsProperlyIntersect(
  a1: number,
  a2: number,
  b1: number,
  b2: number,
  c1: number,
  c2: number,
  d1: number,
  d2: number,
): boolean {
  if (
    Math.hypot(a1 - c1, a2 - c2) < 1e-3 ||
    Math.hypot(a1 - d1, a2 - d2) < 1e-3 ||
    Math.hypot(b1 - c1, b2 - c2) < 1e-3 ||
    Math.hypot(b1 - d1, b2 - d2) < 1e-3
  ) {
    return false;
  }
  const ccw = (px: number, py: number, qx: number, qy: number, rx: number, ry: number) =>
    (ry - py) * (qx - px) - (qy - py) * (rx - px);
  const d1v = ccw(a1, a2, b1, b2, c1, c2);
  const d2v = ccw(a1, a2, b1, b2, d1, d2);
  const d3v = ccw(c1, c2, d1, d2, a1, a2);
  const d4v = ccw(c1, c2, d1, d2, b1, b2);
  return (
    ((d1v > 1e-5 && d2v < -1e-5) || (d1v < -1e-5 && d2v > 1e-5)) &&
    ((d3v > 1e-5 && d4v < -1e-5) || (d3v < -1e-5 && d4v > 1e-5))
  );
}

/** Read all `.eda-agent/modules/<task_id>/circuit.yaml` files in workspace for verified BOM identity & net patching. */
export function loadWorkspaceCircuitBlueprints(workspaceDir?: string): LoadedBlueprints {
  const byRef = new Map<string, BlueprintComponentInfo>();
  const docsByTask = new Map<string, CircuitYaml>();
  if (!workspaceDir) return { byRef, docsByTask };
  const modsDir = path.join(workspaceDir, '.eda-agent', 'modules');
  if (!fs.existsSync(modsDir)) return { byRef, docsByTask };

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(modsDir, { withFileTypes: true });
  } catch {
    return { byRef, docsByTask };
  }

  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const cyPath = path.join(modsDir, e.name, 'circuit.yaml');
    if (!fs.existsSync(cyPath)) continue;
    try {
      const doc = parseCircuitYaml(fs.readFileSync(cyPath, 'utf8'));
      docsByTask.set(e.name, doc);
      for (const comp of doc.components ?? []) {
        const rk = normalizeRefKey(comp.ref);
        if (!rk) continue;
        byRef.set(rk, {
          taskId: e.name,
          ref: comp.ref,
          part: String(comp.part ?? '').trim(),
          value: String(comp.value ?? '').trim(),
          lcsc: String(comp.lcsc ?? '').trim(),
          pkg: String(comp.pkg ?? '').trim(),
          edaDeviceUuid: String(comp.eda_device_uuid ?? '').trim(),
          note: String(comp.note ?? '').trim(),
          dnp: comp.dnp === true,
        });
      }
    } catch {
      /* skip invalid or unrelated module yamls */
    }
  }
  return { byRef, docsByTask };
}

/**
 * Extract transformed pad coordinates from either the live PCB `Scene` OR an optional Stage-1
 * `ModuleBlock` active variant (so Pin-Swap ECO works BEFORE landing too!).
 */
function collectPadCoords(
  scene: Scene,
  block?: ModuleBlock | null,
  variant?: ModuleBlockVariant | null,
): {
  padsByPart: Map<string, PadCoord[]>;
  bodyByKey: Map<string, Body>;
  padsByNetU: Map<string, PadCoord[]>;
} {
  const bodyByKey = new Map<string, Body>();
  for (const b of scene.parts) bodyByKey.set(normalizeRefKey(b.ref), b);

  const padsByPart = new Map<string, PadCoord[]>();
  const padsByNetU = new Map<string, PadCoord[]>();

  if (block) {
    const v =
      variant ??
      block.variants.find((x) => x.variantId === block.activeVariantId) ??
      block.variants[0];
    if (v) {
      for (const pr of v.partsRel) {
        const rk = normalizeRefKey(pr.ref);
        const body = bodyByKey.get(rk);
        if (!body) continue;
        const xf = computePartRelativeTransform(body.layer, normalizeAngleDeg(body.rotation), pr.layer, pr.rotationDeg);
        const list: PadCoord[] = [];
        for (const pin of body.pins) {
          const [ox, oy] = transformPartOffset((pin.xNm - body.xNm) / 1e6, (pin.yNm - body.yNm) / 1e6, xf);
          const net = (pin.net ?? '').trim();
          const pc: PadCoord = {
            refKey: rk,
            ref: body.ref,
            pin: pin.number,
            net,
            netU: net.toUpperCase(),
            xMm: pr.xMm + ox,
            yMm: pr.yMm + oy,
          };
          list.push(pc);
          if (pc.netU) {
            const arr = padsByNetU.get(pc.netU) ?? [];
            arr.push(pc);
            padsByNetU.set(pc.netU, arr);
          }
        }
        padsByPart.set(rk, list);
      }
      return { padsByPart, bodyByKey, padsByNetU };
    }
  }

  for (const body of scene.parts) {
    const rk = normalizeRefKey(body.ref);
    const list: PadCoord[] = [];
    for (const pin of body.pins) {
      const net = (pin.net ?? '').trim();
      const pc: PadCoord = {
        refKey: rk,
        ref: body.ref,
        pin: pin.number,
        net,
        netU: net.toUpperCase(),
        xMm: pin.xNm / 1e6,
        yMm: pin.yNm / 1e6,
      };
      list.push(pc);
      if (pc.netU) {
        const arr = padsByNetU.get(pc.netU) ?? [];
        arr.push(pc);
        padsByNetU.set(pc.netU, arr);
      }
    }
    padsByPart.set(rk, list);
  }
  return { padsByPart, bodyByKey, padsByNetU };
}

/**
 * Verify that `body` is a safe isolated dual-inline resistor array (`(1,2k), (2,2k-1), ..., (k,k+1)`)
 * and extract its physical channels. Fail-closed on bussed arrays, power/GND pins, or non-standard numbering.
 */
function extractIsolatedResistorArrayChannels(
  body: Body,
  pads: PadCoord[],
  bp?: BlueprintComponentInfo,
): PhysicalChannel[] | null {
  if (body.addIntoBom === false || bp?.dnp) return null;
  const n = pads.length;
  if (n < 4 || n > 16 || n % 2 !== 0) return null;
  if (!RES_ARRAY_REF_RE.test(body.ref)) return null;
  const descText = `${body.name ?? ''} ${bp?.part ?? ''} ${bp?.pkg ?? ''} ${bp?.note ?? ''}`;
  if (BUSSED_ARRAY_HINT_RE.test(descText) || POLARIZED_HINT_RE.test(descText)) return null;

  const byPinNum = new Map<number, PadCoord>();
  for (const p of pads) {
    const num = Number(p.pin);
    if (!Number.isInteger(num) || num < 1 || num > n) return null;
    if (byPinNum.has(num)) return null;
    byPinNum.set(num, p);
  }
  if (byPinNum.size !== n) return null;

  const k = n / 2;
  const channels: PhysicalChannel[] = [];
  const usedNets = new Set<string>();

  // Geometric sanity check for isolated dual-inline resistor arrays `(1,2k), (2,2k-1), ..., (k,k+1)`:
  // Every pair vector `v_i = pB - pA` must be non-trivial (>= 0.35mm) and parallel with matching span
  // across all `k` elements (invariant to rotation, aspect ratio, and off-center origins!).
  let refVx = 0;
  let refVy = 0;
  let refLen = 0;

  for (let i = 1; i <= k; i++) {
    const pA = byPinNum.get(i)!;
    const pB = byPinNum.get(n + 1 - i)!;
    const vx = pB.xMm - pA.xMm;
    const vy = pB.yMm - pA.yMm;
    const pairDist = Math.hypot(vx, vy);
    if (pairDist < 0.35) return null;
    if (i === 1) {
      refVx = vx / pairDist;
      refVy = vy / pairDist;
      refLen = pairDist;
    } else {
      const cosAngle = (vx * refVx + vy * refVy) / pairDist;
      const lenRatio = pairDist / refLen;
      if (cosAngle < 0.96 || lenRatio < 0.85 || lenRatio > 1.18) {
        return null;
      }
    }
    if (i >= 2) {
      // Adjacent pins along the same side must run roughly perpendicular to the element span
      const prevA = byPinNum.get(i - 1)!;
      const stepX = pA.xMm - prevA.xMm;
      const stepY = pA.yMm - prevA.yMm;
      const stepLen = Math.hypot(stepX, stepY);
      if (stepLen < 0.25) return null;
      const perpCos = Math.abs((stepX * refVx + stepY * refVy) / stepLen);
      if (perpCos > 0.25) return null;
    }
    // Fail-closed: both pins must have distinct non-empty signal nets (never touch power/GND/unconnected or bussed common pins!)
    if (!pA.net || !pB.net || pA.netU === pB.netU) return null;
    if (isPowerOrSensitiveNet(pA.net) || isPowerOrSensitiveNet(pB.net)) return null;
    // Fail-closed: if any net repeats across >1 channel in the same RN, reject (bussed or shared rail)
    if (usedNets.has(pA.netU) || usedNets.has(pB.netU)) return null;
    usedNets.add(pA.netU);
    usedNets.add(pB.netU);

    channels.push({
      ref: body.ref,
      refKey: normalizeRefKey(body.ref),
      pinA: pA.pin,
      pinB: pB.pin,
      xA: pA.xMm,
      yA: pA.yMm,
      xB: pB.xMm,
      yB: pB.yMm,
      cx: (pA.xMm + pB.xMm) * 0.5,
      cy: (pA.yMm + pB.yMm) * 0.5,
      oldNetA: pA.net,
      oldNetB: pB.net,
    });
  }
  return channels;
}

/** Exact Hungarian (Kuhn-Munkres) O(N^3) minimum-cost square assignment solver. */
function solveHungarianMinCost(costMatrix: number[][]): number[] {
  const n = costMatrix.length;
  if (n === 0) return [];
  const u = new Float64Array(n + 1);
  const v = new Float64Array(n + 1);
  const p = new Int32Array(n + 1);
  const way = new Int32Array(n + 1);

  for (let i = 1; i <= n; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Float64Array(n + 1).fill(Infinity);
    const used = new Uint8Array(n + 1);
    do {
      used[j0] = 1;
      const i0 = p[j0];
      let delta = Infinity;
      let j1 = 0;
      for (let j = 1; j <= n; j++) {
        if (used[j]) continue;
        const cur = costMatrix[i0 - 1][j - 1] - u[i0] - v[j];
        if (cur < minv[j]) {
          minv[j] = cur;
          way[j] = j0;
        }
        if (minv[j] < delta) {
          delta = minv[j];
          j1 = j;
        }
      }
      for (let j = 0; j <= n; j++) {
        if (used[j]) {
          u[p[j]] += delta;
          v[j] -= delta;
        } else {
          minv[j] -= delta;
        }
      }
      j0 = j1;
    } while (p[j0] !== 0);
    do {
      const j1 = way[j0];
      p[j0] = p[j1];
      j0 = j1;
    } while (j0 !== 0);
  }

  // `p[col] = row` (1-indexed) -> return `assign[row] = col` (0-indexed)
  const assign = new Array<number>(n).fill(0);
  for (let j = 1; j <= n; j++) {
    if (p[j] > 0) assign[p[j] - 1] = j - 1;
  }
  return assign;
}

function evaluateChannelAssignment(
  channels: ReadonlyArray<PhysicalChannel>,
  resistors: ReadonlyArray<ElectricalResistor>,
  perm: ReadonlyArray<number>, // channel index -> resistor index
  flips: ReadonlyArray<boolean>, // channel index -> swap pinA/pinB end assignment
): { crossings: number; hpwl: number } {
  type Seg = [number, number, number, number, string];
  const segs: Seg[] = [];
  let hpwl = 0;
  for (let ci = 0; ci < channels.length; ci++) {
    const ch = channels[ci];
    const res = resistors[perm[ci]];
    const flipped = flips[ci];
    const nA = flipped ? res.net2 : res.net1;
    const nB = flipped ? res.net1 : res.net2;
    const eA = flipped ? res.ext2 : res.ext1;
    const eB = flipped ? res.ext1 : res.ext2;
    if (eA) {
      hpwl += Math.hypot(eA[0] - ch.xA, eA[1] - ch.yA);
      segs.push([ch.xA, ch.yA, eA[0], eA[1], nA]);
    }
    if (eB) {
      hpwl += Math.hypot(eB[0] - ch.xB, eB[1] - ch.yB);
      segs.push([ch.xB, ch.yB, eB[0], eB[1], nB]);
    }
  }
  let crossings = 0;
  for (let i = 0; i < segs.length; i++) {
    const a = segs[i];
    for (let j = i + 1; j < segs.length; j++) {
      const b = segs[j];
      if (a[4] === b[4]) continue;
      if (segmentsProperlyIntersect(a[0], a[1], a[2], a[3], b[0], b[1], b[2], b[3])) {
        crossings++;
      }
    }
  }
  return { crossings, hpwl };
}

function bestEndOrientationForPair(
  ch: PhysicalChannel,
  res: ElectricalResistor,
): { flipped: boolean; cost: number } {
  const evalEnd = (flip: boolean): number => {
    const eA = flip ? res.ext2 : res.ext1;
    const eB = flip ? res.ext1 : res.ext2;
    let d = 0;
    if (eA) d += Math.hypot(eA[0] - ch.xA, eA[1] - ch.yA);
    if (eB) d += Math.hypot(eB[0] - ch.xB, eB[1] - ch.yB);
    // Direct self-crossing penalty when the two ends cross over the resistor body itself
    if (eA && eB && segmentsProperlyIntersect(ch.xA, ch.yA, eA[0], eA[1], ch.xB, ch.yB, eB[0], eB[1])) {
      d += 40;
    }
    return d;
  };
  const c0 = evalEnd(false);
  const c1 = evalEnd(true);
  return c1 + 1e-4 < c0 ? { flipped: true, cost: c1 } : { flipped: false, cost: c0 };
}

function edgeMultisetSignature(edges: ReadonlyArray<PinSwapChannelEdge>): string {
  return JSON.stringify(
    edges
      .map((e) => {
        const a = e.netA.trim().toUpperCase();
        const b = e.netB.trim().toUpperCase();
        return a < b ? `${a}|${b}` : `${b}|${a}`;
      })
      .sort(),
  );
}

/**
 * Analyze PCB Scene (or Stage-1 `ModuleBlock`) for safe equivalent pin/channel swap opportunities
 * and compute an exact minimum-crossing ECO proposal (`PinSwapEcoProposal`).
 */
export function analyzePinSwapCandidates(
  scene: Scene,
  opts: {
    workspaceDir?: string;
    block?: ModuleBlock | null;
    variant?: ModuleBlockVariant | null;
    refs?: string[];
    allowCrossPackage?: boolean;
    includeTwoPinPassives?: boolean;
    lockedRefs?: Iterable<string>;
  } = {},
): PinSwapEcoProposal {
  const allowCrossPackage = opts.allowCrossPackage !== false;
  const includeTwoPinPassives = opts.includeTwoPinPassives === true;
  const lockedRefSet = new Set<string>();
  if (opts.lockedRefs) {
    for (const r of opts.lockedRefs) {
      const k = normalizeRefKey(r);
      if (k) lockedRefSet.add(k);
    }
  }
  const filterRefSet =
    Array.isArray(opts.refs) && opts.refs.length > 0
      ? new Set(opts.refs.map((r) => normalizeRefKey(r)).filter(Boolean))
      : null;

  const blueprints = loadWorkspaceCircuitBlueprints(opts.workspaceDir);
  const { padsByPart, bodyByKey, padsByNetU } = collectPadCoords(scene, opts.block, opts.variant);

  // 1. Discover eligible isolated resistor array packages & group by proven BOM equivalence key
  const arrayClasses = new Map<
    string,
    { eqKey: string; refs: string[]; channels: PhysicalChannel[] }
  >();

  for (const [rk, pads] of padsByPart.entries()) {
    if (filterRefSet && !filterRefSet.has(rk)) continue;
    const body = bodyByKey.get(rk);
    if (!body) continue;
    if (lockedRefSet.has(rk) || body.fixed) continue;
    const bp = blueprints.byRef.get(rk);
    const channels = extractIsolatedResistorArrayChannels(body, pads, bp);
    if (!channels || channels.length < 2) continue;

    // Proven BOM equivalence key: ONLY merge across packages when value + part + lcsc + pkg + uuid ALL match!
    const bomKey = bp
      ? `RN:${bp.value}|${bp.part}|${bp.lcsc}|${bp.pkg}|${bp.edaDeviceUuid}|pins=${pads.length}`
      : `RN_SCENE:${(body.name ?? '').trim().toUpperCase()}|pins=${pads.length}`;
    // Fail-closed: if neither blueprint BOM nor non-empty scene part name exists, forbid cross-package merging!
    const canCrossMerge = allowCrossPackage && (Boolean(bp && bp.value) || Boolean((body.name ?? '').trim()));
    const groupKey = canCrossMerge ? bomKey : `${bomKey}|SINGLE:${body.ref}`;

    const bucket = arrayClasses.get(groupKey) ?? { eqKey: bomKey, refs: [], channels: [] };
    bucket.refs.push(body.ref);
    bucket.channels.push(...channels);
    arrayClasses.set(groupKey, bucket);
  }

  const groups: PinSwapGroupSummary[] = [];
  const allAssignments: PinSwapChannelAssignment[] = [];
  const allPinRemaps: PinSwapRemapItem[] = [];
  let totalEdgesPreserved = 0;
  let allIsomorphic = true;
  let groupSeq = 0;

  // 2. Solve minimum-crossing channel assignment for each resistor-array equivalence class
  for (const bucket of arrayClasses.values()) {
    const channels = bucket.channels;
    const n = channels.length;
    if (n < 2) continue;
    const groupRefKeys = new Set(channels.map((c) => c.refKey));

    // Resolve external partner pad coordinate for each resistor's two nets
    const findExternalPartner = (netU: string, chCx: number, chCy: number): [number, number] | null => {
      const candidates = (padsByNetU.get(netU) ?? []).filter((p) => !groupRefKeys.has(p.refKey));
      if (candidates.length === 0) return null;
      if (candidates.length === 1) return [candidates[0].xMm, candidates[0].yMm];
      // Multiple external pads: pick nearest to the group (or centroid for small fanout <= 3)
      let best = candidates[0];
      let bestD = Infinity;
      for (const c of candidates) {
        const d = Math.hypot(c.xMm - chCx, c.yMm - chCy);
        if (d < bestD) {
          bestD = d;
          best = c;
        }
      }
      return [best.xMm, best.yMm];
    };

    const resistors: ElectricalResistor[] = channels.map((ch, idx) => ({
      id: idx,
      net1: ch.oldNetA,
      net2: ch.oldNetB,
      ext1: findExternalPartner(ch.oldNetA.toUpperCase(), ch.cx, ch.cy),
      ext2: findExternalPartner(ch.oldNetB.toUpperCase(), ch.cx, ch.cy),
    }));

    const origPerm = channels.map((_, idx) => idx);
    const origFlips = channels.map(() => false);
    const beforeEval = evaluateChannelAssignment(channels, resistors, origPerm, origFlips);

    // Stage A: Hungarian min-cost bipartite assignment (`resistor -> channel`) minimizing HPWL + self-crossings
    const costMatrix: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
    const flipMatrix: boolean[][] = Array.from({ length: n }, () => new Array<boolean>(n).fill(false));
    for (let rIdx = 0; rIdx < n; rIdx++) {
      for (let cIdx = 0; cIdx < n; cIdx++) {
        const end = bestEndOrientationForPair(channels[cIdx], resistors[rIdx]);
        // Slight stability bias toward keeping existing channel/end when tied
        const stayBias = rIdx === cIdx && !end.flipped ? -0.05 : 0;
        costMatrix[rIdx][cIdx] = end.cost + stayBias;
        flipMatrix[rIdx][cIdx] = end.flipped;
      }
    }
    const resToChan = solveHungarianMinCost(costMatrix);
    const bestPerm = new Array<number>(n).fill(0);
    const bestFlips = new Array<boolean>(n).fill(false);
    for (let rIdx = 0; rIdx < n; rIdx++) {
      const cIdx = resToChan[rIdx];
      bestPerm[cIdx] = rIdx;
      bestFlips[cIdx] = flipMatrix[rIdx][cIdx];
    }

    // Stage B: 2-opt pairwise channel-swap + end-flip hill-climbing directly minimizing `crossings * 100 + hpwl`
    let curEval = evaluateChannelAssignment(channels, resistors, bestPerm, bestFlips);
    const objective = (ev: { crossings: number; hpwl: number }) => ev.crossings * 100 + ev.hpwl;
    let curObj = objective(curEval);

    // Compare against identity first so we never regress from original!
    const origObj = objective(beforeEval);
    if (origObj < curObj) {
      for (let i = 0; i < n; i++) {
        bestPerm[i] = i;
        bestFlips[i] = false;
      }
      curEval = beforeEval;
      curObj = origObj;
    }

    for (let pass = 0; pass < 6; pass++) {
      let improved = false;
      // 2-opt channel swaps
      for (let i = 0; i < n; i++) {
        for (let j = i + 1; j < n; j++) {
          const oldPi = bestPerm[i];
          const oldPj = bestPerm[j];
          const oldFi = bestFlips[i];
          const oldFj = bestFlips[j];

          bestPerm[i] = oldPj;
          bestPerm[j] = oldPi;
          bestFlips[i] = bestEndOrientationForPair(channels[i], resistors[bestPerm[i]]).flipped;
          bestFlips[j] = bestEndOrientationForPair(channels[j], resistors[bestPerm[j]]).flipped;

          const candEv = evaluateChannelAssignment(channels, resistors, bestPerm, bestFlips);
          const candObj = objective(candEv);
          if (candObj + 1e-4 < curObj) {
            curEval = candEv;
            curObj = candObj;
            improved = true;
          } else {
            bestPerm[i] = oldPi;
            bestPerm[j] = oldPj;
            bestFlips[i] = oldFi;
            bestFlips[j] = oldFj;
          }
        }
      }
      // Single-channel symmetric end-flip check
      for (let i = 0; i < n; i++) {
        bestFlips[i] = !bestFlips[i];
        const candEv = evaluateChannelAssignment(channels, resistors, bestPerm, bestFlips);
        const candObj = objective(candEv);
        if (candObj + 1e-4 < curObj) {
          curEval = candEv;
          curObj = candObj;
          improved = true;
        } else {
          bestFlips[i] = !bestFlips[i];
        }
      }
      if (!improved) break;
    }

    // Only emit changes if strictly better (fewer crossings OR meaningful HPWL reduction with non-increasing crossings)
    const crossElim = beforeEval.crossings - curEval.crossings;
    const hpwlSaved = beforeEval.hpwl - curEval.hpwl;
    const worthChanging = crossElim >= 1 || (crossElim === 0 && hpwlSaved >= 2.0);
    const finalPerm = worthChanging ? bestPerm : origPerm;
    const finalFlips = worthChanging ? bestFlips : origFlips;
    const finalEval = worthChanging ? curEval : beforeEval;

    // Verify 100% Graph Equivalence Invariant (exact same multiset of undirected {netA, netB} edges!)
    const beforeEdges: PinSwapChannelEdge[] = channels.map((ch) => ({ netA: ch.oldNetA, netB: ch.oldNetB }));
    const afterEdges: PinSwapChannelEdge[] = channels.map((_, ci) => {
      const res = resistors[finalPerm[ci]];
      const fl = finalFlips[ci];
      return { netA: fl ? res.net2 : res.net1, netB: fl ? res.net1 : res.net2 };
    });
    const isomorphic = edgeMultisetSignature(beforeEdges) === edgeMultisetSignature(afterEdges);
    if (!isomorphic) {
      allIsomorphic = false;
      continue;
    }
    totalEdgesPreserved += n;

    const groupId = `grp_${++groupSeq}_rn`;
    let changedChannels = 0;
    for (let ci = 0; ci < n; ci++) {
      const ch = channels[ci];
      const ae = afterEdges[ci];
      const changed =
        ae.netA.toUpperCase() !== ch.oldNetA.toUpperCase() ||
        ae.netB.toUpperCase() !== ch.oldNetB.toUpperCase();
      if (changed) changedChannels++;
      allAssignments.push({
        groupId,
        equivalenceKey: bucket.eqKey,
        ref: ch.ref,
        pinA: ch.pinA,
        pinB: ch.pinB,
        oldNetA: ch.oldNetA,
        oldNetB: ch.oldNetB,
        newNetA: ae.netA,
        newNetB: ae.netB,
        changed,
      });
      const taskId = blueprints.byRef.get(ch.refKey)?.taskId;
      if (ae.netA.toUpperCase() !== ch.oldNetA.toUpperCase()) {
        allPinRemaps.push({ ref: ch.ref, pin: ch.pinA, oldNet: ch.oldNetA, newNet: ae.netA, ...(taskId ? { taskId } : {}) });
      }
      if (ae.netB.toUpperCase() !== ch.oldNetB.toUpperCase()) {
        allPinRemaps.push({ ref: ch.ref, pin: ch.pinB, oldNet: ch.oldNetB, newNet: ae.netB, ...(taskId ? { taskId } : {}) });
      }
    }

    groups.push({
      groupId,
      kind: 'resistor_array',
      equivalenceKey: bucket.eqKey,
      refs: [...bucket.refs].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })),
      channelCount: n,
      changedChannels,
      crossingsBefore: beforeEval.crossings,
      crossingsAfter: finalEval.crossings,
      crossingsEliminated: beforeEval.crossings - finalEval.crossings,
      hpwlBeforeMm: r3(beforeEval.hpwl),
      hpwlAfterMm: r3(finalEval.hpwl),
      hpwlSavedMm: r3(beforeEval.hpwl - finalEval.hpwl),
      isomorphismVerified: isomorphic,
    });
  }

  // 3. Optional: Non-polarized 2-pin passive end-swap (`1 <-> 2`)
  if (includeTwoPinPassives) {
    for (const [rk, pads] of padsByPart.entries()) {
      if (filterRefSet && !filterRefSet.has(rk)) continue;
      if (pads.length !== 2) continue;
      const body = bodyByKey.get(rk);
      if (!body || body.addIntoBom === false || body.fixed || lockedRefSet.has(rk)) continue;
      if (!TWO_PIN_NONPOLAR_REF_RE.test(body.ref)) continue;
      const bp = blueprints.byRef.get(rk);
      if (bp?.dnp) continue;
      const desc = `${body.name ?? ''} ${bp?.part ?? ''} ${bp?.pkg ?? ''} ${bp?.note ?? ''}`;
      if (POLARIZED_HINT_RE.test(desc)) continue;
      const [pA, pB] = pads;
      if (!pA.net || !pB.net || pA.netU === pB.netU) continue;
      if (isPowerOrSensitiveNet(pA.net) || isPowerOrSensitiveNet(pB.net)) continue;

      const ch: PhysicalChannel = {
        ref: body.ref,
        refKey: rk,
        pinA: pA.pin,
        pinB: pB.pin,
        xA: pA.xMm,
        yA: pA.yMm,
        xB: pB.xMm,
        yB: pB.yMm,
        cx: (pA.xMm + pB.xMm) * 0.5,
        cy: (pA.yMm + pB.yMm) * 0.5,
        oldNetA: pA.net,
        oldNetB: pB.net,
      };
      const extA = (padsByNetU.get(pA.netU) ?? []).find((p) => p.refKey !== rk);
      const extB = (padsByNetU.get(pB.netU) ?? []).find((p) => p.refKey !== rk);
      if (!extA || !extB) continue;
      const res: ElectricalResistor = {
        id: 0,
        net1: pA.net,
        net2: pB.net,
        ext1: [extA.xMm, extA.yMm],
        ext2: [extB.xMm, extB.yMm],
      };
      const bEv = evaluateChannelAssignment([ch], [res], [0], [false]);
      const aEv = evaluateChannelAssignment([ch], [res], [0], [true]);
      if (bEv.crossings > aEv.crossings || (bEv.crossings === aEv.crossings && bEv.hpwl - aEv.hpwl >= 1.2)) {
        const groupId = `grp_${++groupSeq}_2p_${body.ref}`;
        const eqKey = `2PIN:${body.ref}`;
        totalEdgesPreserved += 1;
        groups.push({
          groupId,
          kind: 'two_pin_passive',
          equivalenceKey: eqKey,
          refs: [body.ref],
          channelCount: 1,
          changedChannels: 1,
          crossingsBefore: bEv.crossings,
          crossingsAfter: aEv.crossings,
          crossingsEliminated: bEv.crossings - aEv.crossings,
          hpwlBeforeMm: r3(bEv.hpwl),
          hpwlAfterMm: r3(aEv.hpwl),
          hpwlSavedMm: r3(bEv.hpwl - aEv.hpwl),
          isomorphismVerified: true,
        });
        allAssignments.push({
          groupId,
          equivalenceKey: eqKey,
          ref: body.ref,
          pinA: pA.pin,
          pinB: pB.pin,
          oldNetA: pA.net,
          oldNetB: pB.net,
          newNetA: pB.net,
          newNetB: pA.net,
          changed: true,
        });
        const taskId = bp?.taskId;
        allPinRemaps.push(
          { ref: body.ref, pin: pA.pin, oldNet: pA.net, newNet: pB.net, ...(taskId ? { taskId } : {}) },
          { ref: body.ref, pin: pB.pin, oldNet: pB.net, newNet: pA.net, ...(taskId ? { taskId } : {}) },
        );
      }
    }
  }

  // 4. Build exact `circuit.yaml` structured net patches per taskId
  const blueprintPatches = buildBlueprintPatchesFromRemaps(blueprints, allPinRemaps);

  const crossingsBefore = groups.reduce((s, g) => s + g.crossingsBefore, 0);
  const crossingsAfter = groups.reduce((s, g) => s + g.crossingsAfter, 0);
  const hpwlBeforeMm = r3(groups.reduce((s, g) => s + g.hpwlBeforeMm, 0));
  const hpwlAfterMm = r3(groups.reduce((s, g) => s + g.hpwlAfterMm, 0));
  const changedChannels = groups.reduce((s, g) => s + g.changedChannels, 0);
  const ecoId = `eco_swap_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
  const now = new Date().toISOString();

  const summary =
    changedChannels > 0
      ? `识别到 ${groups.length} 组可安全等价换脚器件（共 ${changedChannels} 条通道 / ${allPinRemaps.length} 根引脚需对调），交叉数 ${crossingsBefore} → ${crossingsAfter}（消除 ${crossingsBefore - crossingsAfter} 处交叉），飞线长度 ${hpwlBeforeMm.toFixed(1)}mm → ${hpwlAfterMm.toFixed(1)}mm（缩短 ${(hpwlBeforeMm - hpwlAfterMm).toFixed(1)}mm），图同构校验=${allIsomorphic ? '100% 通过' : '失败'}。`
      : groups.length > 0
        ? `已扫描 ${groups.length} 组等价排阻/器件，当前引脚映射已处于最优（交叉=${crossingsBefore}，无需换脚）。`
        : '未检测到符合安全等价换脚条件的隔离型排阻或非极性器件。';

  const proposal: PinSwapEcoProposal = {
    ecoId,
    status: 'proposed',
    createdAt: now,
    updatedAt: now,
    scope: {
      ...(opts.block?.blockId ? { blockId: opts.block.blockId } : {}),
      ...(opts.refs?.length ? { refs: opts.refs } : {}),
      allowCrossPackage,
      includeTwoPinPassives,
    },
    groups,
    assignments: allAssignments,
    pinRemaps: allPinRemaps,
    blueprintPatches,
    totals: {
      eligibleGroups: groups.length,
      changedChannels,
      changedPins: allPinRemaps.length,
      crossingsBefore,
      crossingsAfter,
      crossingsEliminated: crossingsBefore - crossingsAfter,
      hpwlBeforeMm,
      hpwlAfterMm,
      hpwlSavedMm: r3(hpwlBeforeMm - hpwlAfterMm),
    },
    equivalenceProof: {
      verified: allIsomorphic,
      classesChecked: groups.length,
      edgeCountPreserved: totalEdgesPreserved,
    },
    summary,
  };

  if (allPinRemaps.length > 0) {
    proposal.schHandoffBrief = buildSchHandoffBriefForEco(proposal);
  }
  return proposal;
}

function buildBlueprintPatchesFromRemaps(
  blueprints: LoadedBlueprints,
  pinRemaps: ReadonlyArray<PinSwapRemapItem>,
): PinSwapBlueprintPatch[] {
  if (pinRemaps.length === 0) return [];
  const remapsByTask = new Map<string, PinSwapRemapItem[]>();
  for (const r of pinRemaps) {
    if (!r.taskId) continue;
    const arr = remapsByTask.get(r.taskId) ?? [];
    arr.push(r);
    remapsByTask.set(r.taskId, arr);
  }

  const out: PinSwapBlueprintPatch[] = [];
  for (const [taskId, items] of remapsByTask.entries()) {
    const doc = blueprints.docsByTask.get(taskId);
    if (!doc || !doc.nets) continue;

    // Clone affected nets and update pin memberships cleanly
    const touchedNetNames = new Set<string>();
    const refPinToNewNet = new Map<string, string>();
    for (const it of items) {
      touchedNetNames.add(it.oldNet);
      touchedNetNames.add(it.newNet);
      refPinToNewNet.set(`${normalizeRefKey(it.ref)}.${it.pin}`, it.newNet);
    }

    const netsUpsert: Record<string, string[]> = {};
    for (const netName of touchedNetNames) {
      const origList = doc.nets[netName] ?? [];
      // Remove any swapped pin that no longer belongs to `netName`
      const kept = origList.filter((ep) => {
        const m = /^([^.]+)\.(.+)$/.exec(ep.trim());
        if (!m) return true;
        const key = `${normalizeRefKey(m[1])}.${m[2].trim()}`;
        const mapped = refPinToNewNet.get(key);
        return mapped === undefined || mapped === netName;
      });
      // Add swapped pins whose `newNet === netName`
      for (const it of items) {
        if (it.newNet !== netName) continue;
        const token = `${it.ref}.${it.pin}`;
        if (!kept.some((x) => x.trim().toUpperCase() === token.toUpperCase())) {
          kept.push(token);
        }
      }
      netsUpsert[netName] = kept;
    }

    const refsTouched = [...new Set(items.map((x) => x.ref))].sort((a, b) =>
      a.localeCompare(b, undefined, { numeric: true }),
    );
    out.push({
      taskId,
      netsUpsert,
      planChangeNote: `PCB↔SCH 等价换脚 ECO：按物理拓扑重映射 ${refsTouched.join('/')} 共 ${items.length} 根等价引脚以消除总线交叉（BOM 零变更、电路图同构 100% 守恒）`,
    });
  }
  return out;
}

function buildSchHandoffBriefForEco(eco: PinSwapEcoProposal): string {
  const byRef = new Map<string, PinSwapRemapItem[]>();
  for (const r of eco.pinRemaps) {
    const arr = byRef.get(r.ref) ?? [];
    arr.push(r);
    byRef.set(r.ref, arr);
  }
  const lines = [
    `[PCB→SCH 等价引脚交换 ECO 提案: ${eco.ecoId}]`,
    eco.summary,
    '以下引脚均为等值隔离排阻/无极性器件等价引脚对调（BOM 100% 不变，电路图完全同构）：',
  ];
  for (const [ref, list] of [...byRef.entries()].sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true }))) {
    const detail = list
      .sort((a, b) => Number(a.pin) - Number(b.pin))
      .map((x) => `Pin ${x.pin}: ${x.oldNet} -> ${x.newNet}`)
      .join(', ');
    lines.push(`- ${ref}: ${detail}`);
  }
  lines.push('原理图同步完成后，请在 PCB 端执行 cli.import_changes（或 eda_eco_pin_swap action="sync_to_pcb"）同步新网表并复验。');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// ECO Persistence (`.eda-agent/eco/pin-swap/<eco_id>.json`)
// ---------------------------------------------------------------------------

function ecoDir(workspaceDir: string): string {
  return path.join(workspaceDir, '.eda-agent', 'eco', 'pin-swap');
}

function sanitizeEcoId(id: string): string {
  return id.trim().replace(/[^a-zA-Z0-9_-]/g, '');
}

export function savePinSwapEcoProposal(workspaceDir: string, eco: PinSwapEcoProposal): string {
  const dir = ecoDir(workspaceDir);
  fs.mkdirSync(dir, { recursive: true });
  const safe = sanitizeEcoId(eco.ecoId);
  if (!safe) throw new Error('无效的 eco_id');
  const filePath = path.join(dir, `${safe}.json`);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(eco, null, 2), 'utf8');
  try {
    fs.renameSync(tmpPath, filePath);
  } catch {
    fs.writeFileSync(filePath, JSON.stringify(eco, null, 2), 'utf8');
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      /* ignore */
    }
  }
  return filePath;
}

export function loadPinSwapEcoProposal(workspaceDir: string, ecoId: string): PinSwapEcoProposal | null {
  const safe = sanitizeEcoId(ecoId);
  if (!safe) return null;
  const filePath = path.join(ecoDir(workspaceDir), `${safe}.json`);
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as PinSwapEcoProposal;
  } catch {
    return null;
  }
}

export function listPinSwapEcoProposals(workspaceDir: string): Array<{
  ecoId: string;
  status: PinSwapEcoStatus;
  createdAt: string;
  updatedAt: string;
  changedChannels: number;
  changedPins: number;
  crossingsEliminated: number;
  summary: string;
}> {
  const dir = ecoDir(workspaceDir);
  if (!fs.existsSync(dir)) return [];
  const out: ReturnType<typeof listPinSwapEcoProposals> = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    try {
      const eco = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as PinSwapEcoProposal;
      out.push({
        ecoId: eco.ecoId,
        status: eco.status,
        createdAt: eco.createdAt,
        updatedAt: eco.updatedAt,
        changedChannels: eco.totals?.changedChannels ?? 0,
        changedPins: eco.totals?.changedPins ?? 0,
        crossingsEliminated: eco.totals?.crossingsEliminated ?? 0,
        summary: eco.summary ?? '',
      });
    } catch {
      /* skip corrupt file */
    }
  }
  out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return out;
}

// ---------------------------------------------------------------------------
// Step A: Apply ECO Proposal to `.eda-agent/modules/<task_id>/circuit.yaml`
// ---------------------------------------------------------------------------

export async function applyPinSwapToBlueprints(
  workspaceDir: string,
  eco: PinSwapEcoProposal,
): Promise<{
  ok: boolean;
  eco: PinSwapEcoProposal;
  appliedTasks: Array<{ taskId: string; ok: boolean; error?: string; netsUpdated: number }>;
  error?: string;
}> {
  if (!eco.equivalenceProof?.verified) {
    return { ok: false, eco, appliedTasks: [], error: 'ECO 图同构校验未通过，拒绝修改蓝图' };
  }
  if (eco.blueprintPatches.length === 0) {
    return {
      ok: true,
      eco,
      appliedTasks: [],
    };
  }
  const appliedTasks: Array<{ taskId: string; ok: boolean; error?: string; netsUpdated: number }> = [];
  let allOk = true;
  for (const bp of eco.blueprintPatches) {
    const patch: ModuleBlueprintSyncPatch = {
      nets_upsert: bp.netsUpsert,
      add_plan_changes: [bp.planChangeNote],
    };
    const res = await syncModuleBlueprint(workspaceDir, {
      task_id: bp.taskId,
      role: 'audit', // Strict BOM-immutable guard: guarantees ZERO BOM changes!
      patch,
      summary: bp.planChangeNote,
    });
    appliedTasks.push({
      taskId: bp.taskId,
      ok: res.ok,
      ...(res.error ? { error: res.error } : {}),
      netsUpdated: Object.keys(bp.netsUpsert).length,
    });
    if (!res.ok) allOk = false;
  }

  const nextEco: PinSwapEcoProposal = {
    ...eco,
    status: allOk ? 'blueprint_applied' : eco.status,
    updatedAt: new Date().toISOString(),
    lastApplyResult: { step: 'apply_blueprint', ok: allOk, appliedTasks },
  };
  savePinSwapEcoProposal(workspaceDir, nextEco);
  return { ok: allOk, eco: nextEco, appliedTasks, ...(allOk ? {} : { error: '部分模块 circuit.yaml 同步失败' }) };
}

// ---------------------------------------------------------------------------
// Step B: Live EasyEDA Pro Schematic Pin-Swap Execution (Fail-Closed on Hard-Wires)
// ---------------------------------------------------------------------------

/**
 * Safely apply a saved `PinSwapEcoProposal` to the live EasyEDA Pro schematic page.
 *
 * Strictly fail-closed:
 * - For every swapped `REF.PIN`, inspects the live schematic pin coordinates, attached wires,
 *   and attached netports/netflags.
 * - ONLY automatically rewrites pins connected via **exclusive stub wires (net-labeled)** or
 *   **exclusive netports/netflags** (i.e. modifying their net name cannot accidentally merge
 *   another component's directly wired pin!).
 * - If ANY pin in the swap set is directly hard-wired point-to-point without a net label/port,
 *   performs ZERO partial writes and returns `needs_sch_rewire` with exact per-pin diagnostics
 *   + `schHandoffBrief` so the schematic role (`script`/`orchestrator`) can rewire safely.
 */
export async function applyPinSwapToLiveSchematic(
  bridge: EdaBridge,
  workspaceDir: string,
  eco: PinSwapEcoProposal,
  opts: { targetPage?: string; dryRun?: boolean } = {},
): Promise<{
  ok: boolean;
  eco: PinSwapEcoProposal;
  dryRun: boolean;
  swappedWires: number;
  swappedFlagsPorts: number;
  blockedPins: Array<{ ref: string; pin: string; reason: string }>;
  schHandoffBrief?: string;
  error?: string;
}> {
  if (!eco.equivalenceProof?.verified) {
    return {
      ok: false,
      eco,
      dryRun: opts.dryRun === true,
      swappedWires: 0,
      swappedFlagsPorts: 0,
      blockedPins: [],
      error: 'ECO 图同构校验未通过，拒绝修改原理图',
    };
  }
  if (eco.pinRemaps.length === 0) {
    return {
      ok: true,
      eco,
      dryRun: opts.dryRun === true,
      swappedWires: 0,
      swappedFlagsPorts: 0,
      blockedPins: [],
    };
  }

  if (opts.targetPage) {
    const sw = await ensureTargetSchematicPage(bridge, opts.targetPage);
    if (!sw.ok) {
      return {
        ok: false,
        eco,
        dryRun: opts.dryRun === true,
        swappedWires: 0,
        swappedFlagsPorts: 0,
        blockedPins: [],
        error: `切换原理图页 ${opts.targetPage} 失败: ${sw.error ?? 'unknown'}`,
      };
    }
  }

  const allComps = await fetchAllSchematicComponents(bridge);
  const allWires = await fetchAllSchematicWires(bridge);
  const compByRef = new Map<string, Record<string, unknown>>();
  const flagPorts: Array<{ raw: Record<string, unknown>; x: number; y: number; net: string; pid: string }> = [];

  for (const raw of allComps) {
    const ctype = str(raw.componentType).toLowerCase();
    const pid = str(raw.primitiveId);
    if (ctype === 'netport' || ctype === 'netflag') {
      flagPorts.push({
        raw,
        x: Number(raw.x ?? 0),
        y: Number(raw.y ?? 0),
        net: (str(raw.net) || str(raw.name)).trim(),
        pid,
      });
      continue;
    }
    const des = str(raw.designator);
    if (des) compByRef.set(normalizeRefKey(des), raw);
  }

  // Index all non-swap component pin coordinates so we NEVER touch a wire that directly hits another component!
  const swappedRefKeys = new Set(eco.pinRemaps.map((r) => normalizeRefKey(r.ref)));
  const externalPinPoints: Array<{ ref: string; pin: string; x: number; y: number }> = [];
  const swappedPinCoords = new Map<string, { x: number; y: number }>();

  for (const [rk, raw] of compByRef.entries()) {
    const pid = str(raw.primitiveId);
    if (!pid) continue;
    const des = str(raw.designator);
    const pins = await fetchPinsForPrimitive(bridge, pid, des);
    for (const p of pins) {
      const num = str(p.pinNumber);
      const x = Number(p.x ?? NaN);
      const y = Number(p.y ?? NaN);
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      if (swappedRefKeys.has(rk)) {
        swappedPinCoords.set(`${rk}.${num}`, { x, y });
      } else {
        externalPinPoints.push({ ref: des, pin: num, x, y });
      }
    }
  }

  const TOL = 2.0; // schematic 10mil grid units (~2 units tolerance)
  const ptClose = (x1: number, y1: number, x2: number, y2: number) =>
    Math.hypot(x1 - x2, y1 - y2) <= TOL;

  // Build wire segment index
  const wireRecs = allWires.map((w) => {
    const segs = extractRawWireSegments(w.line);
    const pts: Array<[number, number]> = [];
    for (const [p1, p2] of segs) {
      pts.push([p1.x, p1.y], [p2.x, p2.y]);
    }
    return {
      raw: w,
      pid: str(w.primitiveId),
      net: str(w.net).trim(),
      pts,
    };
  });

  // Plan atomic modifications; fail closed if ANY pin is hard-wired to an external component!
  const blockedPins: Array<{ ref: string; pin: string; reason: string }> = [];
  const plannedWireNetUpdates: Array<{ wireId: string; newNet: string; ref: string; pin: string }> = [];
  const plannedFlagPortUpdates: Array<{ raw: Record<string, unknown>; newNet: string; ref: string; pin: string }> = [];
  const claimedWireIds = new Set<string>();
  const claimedFlagIds = new Set<string>();

  for (const remap of eco.pinRemaps) {
    const rk = normalizeRefKey(remap.ref);
    const pinPt = swappedPinCoords.get(`${rk}.${remap.pin}`);
    if (!pinPt) {
      blockedPins.push({
        ref: remap.ref,
        pin: remap.pin,
        reason: '当前原理图页未找到该器件或引脚（请切到对应原理图页）',
      });
      continue;
    }

    // Find connected wire cluster touching this pin via BFS over shared endpoints
    const clusterWireIdx = new Set<number>();
    const queue: Array<[number, number]> = [[pinPt.x, pinPt.y]];
    while (queue.length > 0) {
      const [qx, qy] = queue.shift()!;
      for (let wi = 0; wi < wireRecs.length; wi++) {
        if (clusterWireIdx.has(wi)) continue;
        if (wireRecs[wi].pts.some(([wx, wy]) => ptClose(wx, wy, qx, qy))) {
          clusterWireIdx.add(wi);
          for (const pt of wireRecs[wi].pts) queue.push(pt);
        }
      }
    }

    const clusterPts: Array<[number, number]> = [[pinPt.x, pinPt.y]];
    for (const wi of clusterWireIdx) {
      for (const pt of wireRecs[wi].pts) clusterPts.push(pt);
    }

    // Safety check 1: Does this wire cluster physically touch ANY external component pin?
    const hitExternal = externalPinPoints.find((ep) =>
      clusterPts.some(([cx, cy]) => ptClose(cx, cy, ep.x, ep.y)),
    );
    if (hitExternal) {
      blockedPins.push({
        ref: remap.ref,
        pin: remap.pin,
        reason: `引脚直接硬连线至 ${hitExternal.ref}.${hitExternal.pin}（非独立网络标号/端口支路），需原理图侧重新布线`,
      });
      continue;
    }

    // Safety check 2: Find netports/netflags or net-labeled wires on this exclusive pin cluster
    const clusterFlags = flagPorts.filter((fp) =>
      clusterPts.some(([cx, cy]) => ptClose(cx, cy, fp.x, fp.y)),
    );
    const labeledWires = [...clusterWireIdx]
      .map((wi) => wireRecs[wi])
      .filter((w) => w.net.length > 0);

    if (clusterFlags.length === 0 && labeledWires.length === 0) {
      blockedPins.push({
        ref: remap.ref,
        pin: remap.pin,
        reason: '未找到挂载在该引脚支路上的独立网络端口/导线网络标号',
      });
      continue;
    }

    let conflict = false;
    for (const fp of clusterFlags) {
      if (claimedFlagIds.has(fp.pid)) {
        blockedPins.push({ ref: remap.ref, pin: remap.pin, reason: `端口/旗标 ${fp.pid} 与另一待换引脚共享同一物理支路` });
        conflict = true;
        break;
      }
    }
    for (const w of labeledWires) {
      if (claimedWireIds.has(w.pid)) {
        blockedPins.push({ ref: remap.ref, pin: remap.pin, reason: `导线 ${w.pid} 与另一待换引脚共享同一物理支路` });
        conflict = true;
        break;
      }
    }
    if (conflict) continue;

    for (const fp of clusterFlags) {
      claimedFlagIds.add(fp.pid);
      plannedFlagPortUpdates.push({ raw: fp.raw, newNet: remap.newNet, ref: remap.ref, pin: remap.pin });
    }
    for (const w of labeledWires) {
      claimedWireIds.add(w.pid);
      plannedWireNetUpdates.push({ wireId: w.pid, newNet: remap.newNet, ref: remap.ref, pin: remap.pin });
    }
  }

  // Strictly all-or-nothing: NEVER leave a schematic half-swapped!
  if (blockedPins.length > 0) {
    const nextEco: PinSwapEcoProposal = {
      ...eco,
      status: 'needs_sch_rewire',
      updatedAt: new Date().toISOString(),
      lastApplyResult: { step: 'apply_schematic', ok: false, blockedPins },
    };
    savePinSwapEcoProposal(workspaceDir, nextEco);
    return {
      ok: false,
      eco: nextEco,
      dryRun: opts.dryRun === true,
      swappedWires: 0,
      swappedFlagsPorts: 0,
      blockedPins,
      schHandoffBrief: nextEco.schHandoffBrief,
      error: `存在 ${blockedPins.length} 根引脚非独立网络标签/端口支路（零修改已回退），请将 schHandoffBrief 交由原理图角色（orchestrator/script）同步改线后再导入 PCB。`,
    };
  }

  if (opts.dryRun === true) {
    return {
      ok: true,
      eco,
      dryRun: true,
      swappedWires: plannedWireNetUpdates.length,
      swappedFlagsPorts: plannedFlagPortUpdates.length,
      blockedPins: [],
    };
  }

  let swappedWires = 0;
  let swappedFlagsPorts = 0;
  const execErrors: string[] = [];

  for (const w of plannedWireNetUpdates) {
    try {
      await bridge.callEda('sch_PrimitiveWire.modify', [w.wireId, { net: w.newNet }], 8000);
      swappedWires++;
    } catch (err) {
      execErrors.push(`Wire ${w.wireId} (${w.ref}.${w.pin} -> ${w.newNet}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  for (const fp of plannedFlagPortUpdates) {
    const res = await moveOrModifyNetFlagOrPort(bridge, fp.raw, { net: fp.newNet });
    if (res.ok) swappedFlagsPorts++;
    else execErrors.push(`Port/Flag (${fp.ref}.${fp.pin} -> ${fp.newNet}): ${res.error ?? 'failed'}`);
  }
  clearNetlistCache();

  const allOk = execErrors.length === 0;
  const nextEco: PinSwapEcoProposal = {
    ...eco,
    status: allOk ? 'schematic_applied' : 'needs_sch_rewire',
    updatedAt: new Date().toISOString(),
    lastApplyResult: {
      step: 'apply_schematic',
      ok: allOk,
      swappedWires,
      swappedFlagsPorts,
      ...(execErrors.length ? { errors: execErrors } : {}),
    },
  };
  savePinSwapEcoProposal(workspaceDir, nextEco);
  return {
    ok: allOk,
    eco: nextEco,
    dryRun: false,
    swappedWires,
    swappedFlagsPorts,
    blockedPins: [],
    ...(allOk ? {} : { error: execErrors.slice(0, 3).join('；'), schHandoffBrief: nextEco.schHandoffBrief }),
  };
}

// ---------------------------------------------------------------------------
// Step C: Verify Live PCB Scene Matches Every Swapped Pin in ECO Proposal
// ---------------------------------------------------------------------------

export function verifyPinSwapOnPcbScene(
  scene: Scene,
  workspaceDir: string,
  eco: PinSwapEcoProposal,
): {
  ok: boolean;
  eco: PinSwapEcoProposal;
  matchedPins: number;
  mismatches: Array<{ ref: string; pin: string; expectedNet: string; actualNet: string }>;
} {
  const partByKey = new Map<string, Body>();
  for (const p of scene.parts) partByKey.set(normalizeRefKey(p.ref), p);
  let matchedPins = 0;
  const mismatches: Array<{ ref: string; pin: string; expectedNet: string; actualNet: string }> = [];

  for (const r of eco.pinRemaps) {
    const body = partByKey.get(normalizeRefKey(r.ref));
    const pin = body?.pins.find((p) => p.number.trim() === r.pin.trim());
    const actual = (pin?.net ?? '').trim();
    if (actual.toUpperCase() === r.newNet.trim().toUpperCase()) {
      matchedPins++;
    } else {
      mismatches.push({
        ref: r.ref,
        pin: r.pin,
        expectedNet: r.newNet,
        actualNet: actual || '(unconnected)',
      });
    }
  }

  const ok = mismatches.length === 0;
  const nextEco: PinSwapEcoProposal = {
    ...eco,
    status: ok ? 'synced_to_pcb' : eco.status,
    updatedAt: new Date().toISOString(),
    lastApplyResult: {
      step: 'verify_pcb',
      ok,
      matchedPins,
      totalPins: eco.pinRemaps.length,
      ...(mismatches.length ? { mismatches: mismatches.slice(0, 12) } : {}),
    },
  };
  savePinSwapEcoProposal(workspaceDir, nextEco);
  return { ok, eco: nextEco, matchedPins, mismatches };
}
