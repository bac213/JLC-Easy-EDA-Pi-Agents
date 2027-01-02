/**
 * Deterministic CAD Drafting Rulers & Declarative Surgical Editor (`draftingRulers.ts`).
 *
 * Pure analytical 45°/135° CAD geometry expansion + exact real-board spatial obstacle
 * verification via `BoardObstacleIndex` — ZERO black-box A* / maze pathfinding, ZERO hidden
 * moves of untouched components.
 *
 * Implements 10 deterministic tools (all emitting standard `PcbPatch` or read-only analysis):
 *   1. `place.relative`       — Relative anchor-aligned assembly placement with OBB + mounting-hole keepout checks.
 *   2. `place.array`          — IPC-7351 passive/component array with 28mil (0.72mm) via-street row gap.
 *   3. `route.qfn_escape`     — Odd/even two-row staggered perimeter SMD escape + adaptive neck + 45° splay.
 *   4. `analyze.via_pockets`  — Read-only spatial scan of open single-via and paired diff-via pockets.
 *   5. `route.power_fanout`   — Short compass decoupling/power/GND stub + via fanout.
 *   6. `analyze.bundle_inspect` — Read-only multi-net/diff-pair natural non-crossing pin order + 5mm grid PNG.
 *   7. `route.bus_river`      — Ordered concentric 45° parallel bus ribbon + monotone 45° fan-in/fan-out.
 *   8. `route.prune_redundant` — Union-Find connectivity-invariant redundant track/via pruner with coil/HS protection.
 *   9. `route.gloss_45`       — Anchor-locked 45° geometric smoother & <0.25mm staircase / <60° acute-angle cleaner.
 *  10. `route.edit_explicit`  — Declarative surgical editor + guarded outer-layer GND pour replacing raw `cli_script`.
 */
import type { PcbConstraints } from '@eda-pi/protocol';
import {
  getCopperLayerMeta,
  parseRenderLayerFilter,
} from './blockVisualRenderer.js';
import { insetBoardOutlineNm } from './boardGeometry.js';
import { isGndNetName, resolveNetRoutingRule } from './localStageService.js';
import {
  computeSinglePartEscapeHints,
  type SinglePartEscapeHint,
} from './localDifftest.js';
import {
  BoardObstacleIndex,
  type ObstacleHit,
  type ViaPocketsResult,
} from './obstacleIndex.js';
import {
  computeMovedPartBoundsNm,
  isValidCopperLayer,
  normalizeAngleDeg,
  normalizeRefKey,
  transformPartSubBoxNm,
  type PcbFillAddOp,
  type PcbPartMoveOp,
  type PcbPatch,
  type PcbPourAddOp,
  type PcbRegionAddOp,
  type PcbTrackAddOp,
  type PcbViaAddOp,
} from './pcbPatch.js';
import {
  resolveDefaultRoutingLayers,
  type Body,
  type Pin,
  type Scene,
  type SceneTrack,
} from './scene.js';

const MIL_TO_MM = 0.0254;
const SQRT2 = Math.SQRT2;
const NC_NET_RE = /^(?:|NC|N\/C|DNC\d*|NO_CONNECT)$/i;
const POWER_OR_GND_NET_RE =
  /^(?:GND\w*|AGND\w*|PGND\w*|DGND\w*|VSS\w*|VCC\w*|VDD\w*|VBUS\w*|VSYS\w*|VBAT\w*|VIN\w*|VOUT\w*|AVDD\w*|DVDD\w*|PVDD\w*|IOVDD\w*|\+?3V3\w*|\+?5V0?\w*|\+?1V8\w*|\+?1V2\w*|\+?1V05\w*|\+?2V8\w*|\+?12V\w*|\+?24V\w*)$/i;
const CRYSTAL_NET_RE = /(?:^|_)(?:XTAL|OSC|XIN|XOUT|CLK32K|HSE|LSE|OSC32)(?:$|_|[PN\d])/i;
const CRYSTAL_REF_RE = /^(?:Y|X|XTAL)\d+/i;
const NON_HS_DIFF_RE = /(?:^|_)(?:XTAL|OSC|XIN|XOUT|CLK32K|MIC\d*|SPK\d*|LOUT|ROUT|AOUT)(?:$|_|[PN\d])/i;
const HS_RF_NET_RE =
  /(?:USB_?D[PM+-]?|RF_|ANT|NFC_|COIL|CLK|MCLK|SCLK|MIPI|LVDS|HDMI|ETH_|RGMII|RMII|QSPI|SDIO|CAN[HL]$|D[+-]$|_DP$|_DN$|_DM$|_TX[PN]$|_RX[PN]$)/i;

const COMPASS_ORDER = ['N', 'S', 'E', 'W', 'NE', 'NW', 'SE', 'SW'] as const;
const COMPASS_VECTORS: Record<string, [number, number]> = {
  N: [0, 1],
  S: [0, -1],
  E: [1, 0],
  W: [-1, 0],
  NE: [Math.SQRT1_2, Math.SQRT1_2],
  NW: [-Math.SQRT1_2, Math.SQRT1_2],
  SE: [Math.SQRT1_2, -Math.SQRT1_2],
  SW: [-Math.SQRT1_2, -Math.SQRT1_2],
};

export interface DraftingRulerOptions {
  constraints?: PcbConstraints | null;
  lockedRefs?: Iterable<string>;
  protectedNets?: Iterable<string>;
  protectedPrimitiveIds?: Iterable<string>;
}

type Pt2 = [number, number];
type BboxMm = [number, number, number, number]; // [minX, minY, maxX, maxY]

const r3 = (n: number): number => Math.round(n * 1000) / 1000;
const r4 = (n: number): number => Math.round(n * 10000) / 10000;

function finiteNum(val: unknown, fallback: number): number {
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function reqFiniteNum(val: unknown, label: string): number {
  if (typeof val === 'boolean' || val === null || val === undefined || !Number.isFinite(Number(val))) {
    throw new Error(`${label} 必须为有限数字`);
  }
  return Number(val);
}

function posNum(val: unknown, label: string): number {
  const n = reqFiniteNum(val, label);
  if (n <= 0) throw new Error(`${label} 必须 > 0，收到 ${String(val)}`);
  return n;
}

function parsePt2(val: unknown, label: string, scale = 1): Pt2 {
  if (Array.isArray(val) && val.length >= 2) {
    return [r4(reqFiniteNum(val[0], `${label}[0]`) * scale), r4(reqFiniteNum(val[1], `${label}[1]`) * scale)];
  }
  if (val && typeof val === 'object') {
    const o = val as Record<string, unknown>;
    const x = o.x_mm ?? o.xMm ?? o.x;
    const y = o.y_mm ?? o.yMm ?? o.y;
    if (x !== undefined && y !== undefined) {
      return [r4(reqFiniteNum(x, `${label}.x`) * scale), r4(reqFiniteNum(y, `${label}.y`) * scale)];
    }
  }
  throw new Error(`${label} 必须为 [x, y] 坐标对`);
}

function parseBboxMm(raw: unknown, label: string, scale = 1): BboxMm {
  if (Array.isArray(raw) && raw.length === 4) {
    const x1 = reqFiniteNum(raw[0], `${label}[0]`) * scale;
    const y1 = reqFiniteNum(raw[1], `${label}[1]`) * scale;
    const x2 = reqFiniteNum(raw[2], `${label}[2]`) * scale;
    const y2 = reqFiniteNum(raw[3], `${label}[3]`) * scale;
    return [r4(Math.min(x1, x2)), r4(Math.min(y1, y2)), r4(Math.max(x1, x2)), r4(Math.max(y1, y2))];
  }
  if (raw && typeof raw === 'object') {
    const o = raw as Record<string, unknown>;
    const x1 = reqFiniteNum(o.min_x ?? o.minX ?? o.x1, `${label}.min_x`) * scale;
    const y1 = reqFiniteNum(o.min_y ?? o.minY ?? o.y1, `${label}.min_y`) * scale;
    const x2 = reqFiniteNum(o.max_x ?? o.maxX ?? o.x2, `${label}.max_x`) * scale;
    const y2 = reqFiniteNum(o.max_y ?? o.maxY ?? o.y2, `${label}.max_y`) * scale;
    return [r4(Math.min(x1, x2)), r4(Math.min(y1, y2)), r4(Math.max(x1, x2)), r4(Math.max(y1, y2))];
  }
  throw new Error(`${label} 必须为 [minX, minY, maxX, maxY] 或 { min_x, min_y, max_x, max_y }`);
}

function dist2d(a: Pt2, b: Pt2): number {
  return Math.hypot(b[0] - a[0], b[1] - a[1]);
}

function unitVec(a: Pt2, b: Pt2): [number, number, number] {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len = Math.hypot(dx, dy);
  if (len <= 1e-9) return [0, 0, 0];
  return [dx / len, dy / len, len];
}

function polylineLength(pts: ReadonlyArray<Pt2>): number {
  let sum = 0;
  for (let i = 0; i + 1 < pts.length; i++) sum += dist2d(pts[i], pts[i + 1]);
  return sum;
}

function dedupPolyline(pts: ReadonlyArray<Pt2>, eps = 0.002): Pt2[] {
  const out: Pt2[] = [];
  for (const p of pts) {
    const rp: Pt2 = [r4(p[0]), r4(p[1])];
    if (out.length === 0 || dist2d(out[out.length - 1], rp) > eps) {
      out.push(rp);
    }
  }
  return out;
}

function collapseCollinear(pts: ReadonlyArray<Pt2>, epsCross = 1e-3): Pt2[] {
  const dedup = dedupPolyline(pts);
  if (dedup.length <= 2) return dedup;
  const out: Pt2[] = [dedup[0]];
  for (let i = 1; i < dedup.length - 1; i++) {
    const a = out[out.length - 1];
    const b = dedup[i];
    const c = dedup[i + 1];
    const [u1x, u1y, l1] = unitVec(a, b);
    const [u2x, u2y, l2] = unitVec(b, c);
    if (l1 <= 1e-6 || l2 <= 1e-6) continue;
    const cross = Math.abs(u1x * u2y - u1y * u2x);
    const dot = u1x * u2x + u1y * u2y;
    if (cross <= epsCross && dot > 0.999) continue;
    out.push(b);
  }
  const last = dedup[dedup.length - 1];
  if (dist2d(out[out.length - 1], last) > 0.002) out.push(last);
  return out;
}

function segToPointDist(ax: number, ay: number, bx: number, by: number, px: number, py: number): number {
  const vx = bx - ax;
  const vy = by - ay;
  const l2 = vx * vx + vy * vy;
  if (l2 <= 1e-12) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * vx + (py - ay) * vy) / l2));
  return Math.hypot(px - (ax + t * vx), py - (ay + t * vy));
}

function segsIntersect(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): boolean {
  const cross = (ox: number, oy: number, px: number, py: number, qx: number, qy: number) =>
    (px - ox) * (qy - oy) - (py - oy) * (qx - ox);
  const onSeg = (ox: number, oy: number, px: number, py: number, qx: number, qy: number) =>
    qx >= Math.min(ox, px) - 1e-7 &&
    qx <= Math.max(ox, px) + 1e-7 &&
    qy >= Math.min(oy, py) - 1e-7 &&
    qy <= Math.max(oy, py) + 1e-7;
  const d1 = cross(cx, cy, dx, dy, ax, ay);
  const d2 = cross(cx, cy, dx, dy, bx, by);
  const d3 = cross(ax, ay, bx, by, cx, cy);
  const d4 = cross(ax, ay, bx, by, dx, dy);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) return true;
  if (Math.abs(d1) <= 1e-8 && onSeg(cx, cy, dx, dy, ax, ay)) return true;
  if (Math.abs(d2) <= 1e-8 && onSeg(cx, cy, dx, dy, bx, by)) return true;
  if (Math.abs(d3) <= 1e-8 && onSeg(ax, ay, bx, by, cx, cy)) return true;
  if (Math.abs(d4) <= 1e-8 && onSeg(ax, ay, bx, by, dx, dy)) return true;
  return false;
}

function segToSegDist(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): number {
  if (segsIntersect(ax, ay, bx, by, cx, cy, dx, dy)) return 0;
  return Math.min(
    segToPointDist(cx, cy, dx, dy, ax, ay),
    segToPointDist(cx, cy, dx, dy, bx, by),
    segToPointDist(ax, ay, bx, by, cx, cy),
    segToPointDist(ax, ay, bx, by, dx, dy),
  );
}

function pointToBoxDist(px: number, py: number, b: BboxMm): number {
  const dx = px < b[0] ? b[0] - px : px > b[2] ? px - b[2] : 0;
  const dy = py < b[1] ? b[1] - py : py > b[3] ? py - b[3] : 0;
  return Math.hypot(dx, dy);
}

function segToBoxDist(ax: number, ay: number, bx: number, by: number, b: BboxMm): number {
  if (
    (ax >= b[0] && ax <= b[2] && ay >= b[1] && ay <= b[3]) ||
    (bx >= b[0] && bx <= b[2] && by >= b[1] && by <= b[3])
  ) {
    return 0;
  }
  return Math.min(
    segToSegDist(ax, ay, bx, by, b[0], b[1], b[2], b[1]),
    segToSegDist(ax, ay, bx, by, b[2], b[1], b[2], b[3]),
    segToSegDist(ax, ay, bx, by, b[2], b[3], b[0], b[3]),
    segToSegDist(ax, ay, bx, by, b[0], b[3], b[0], b[1]),
  );
}

function boxSignedGap(a: BboxMm, b: BboxMm): number {
  const dx = Math.max(0, a[0] - b[2], b[0] - a[2]);
  const dy = Math.max(0, a[1] - b[3], b[1] - a[3]);
  if (dx === 0 && dy === 0) {
    const ox = Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
    const oy = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
    return -Math.min(ox, oy);
  }
  return dx > 0 && dy > 0 ? Math.hypot(dx, dy) : Math.max(dx, dy);
}

function isOctilinearSeg(a: Pt2, b: Pt2, tolDeg = 2.0): boolean {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  if (Math.hypot(dx, dy) <= 1e-4) return true;
  const ang = ((Math.atan2(dy, dx) * 180) / Math.PI + 360) % 45;
  return ang <= tolDeg || 45 - ang <= tolDeg;
}

function isPolylineOctilinear(pts: ReadonlyArray<Pt2>, tolDeg = 2.0): boolean {
  for (let i = 0; i + 1 < pts.length; i++) {
    if (!isOctilinearSeg(pts[i], pts[i + 1], tolDeg)) return false;
  }
  return true;
}

function polylinesMinEdgeGap(pPts: ReadonlyArray<Pt2>, nPts: ReadonlyArray<Pt2>, widthMm: number): number {
  let best = Infinity;
  for (let i = 0; i + 1 < pPts.length; i++) {
    const a1 = pPts[i];
    const a2 = pPts[i + 1];
    for (let j = 0; j + 1 < nPts.length; j++) {
      const b1 = nPts[j];
      const b2 = nPts[j + 1];
      const d = segToSegDist(a1[0], a1[1], a2[0], a2[1], b1[0], b1[1], b2[0], b2[1]);
      if (d < best) best = d;
    }
  }
  return Number.isFinite(best) ? r4(best - widthMm) : 0;
}

function countInversions(seq: ReadonlyArray<number>): number {
  let inv = 0;
  for (let i = 0; i < seq.length; i++) {
    for (let j = i + 1; j < seq.length; j++) {
      if (seq[i] > seq[j]) inv++;
    }
  }
  return inv;
}

function resolvePartByRef(scene: Scene, ref: string): Body | null {
  const key = normalizeRefKey(ref);
  return scene.parts.find((p) => normalizeRefKey(p.ref) === key) ?? null;
}

function resolvePadByRefPin(
  scene: Scene,
  refPin: string,
): { part: Body; pin: Pin; xMm: number; yMm: number; wMm: number; hMm: number } {
  const s = String(refPin ?? '').trim();
  const dot = s.indexOf('.');
  if (dot <= 0 || dot >= s.length - 1) {
    throw new Error(`焊盘引用格式须为 "REF.PIN"（如 "C21.2"），收到 "${s}"`);
  }
  const ref = s.slice(0, dot).trim();
  const pinNum = s.slice(dot + 1).trim();
  const part = resolvePartByRef(scene, ref);
  if (!part) throw new Error(`未在当前 PCB 中找到器件 "${ref}"`);
  const pin = part.pins.find((p) => String(p.number).trim().toUpperCase() === pinNum.toUpperCase());
  if (!pin) {
    const avail = part.pins.map((p) => p.number).slice(0, 16).join(', ');
    throw new Error(`器件 "${ref}" 未找到引脚 "${pinNum}"（可用：${avail}）`);
  }
  return {
    part,
    pin,
    xMm: r4(pin.xNm / 1e6),
    yMm: r4(pin.yNm / 1e6),
    wMm: r4(Math.max(0.05, (pin.bounds.maxXNm - pin.bounds.minXNm) / 1e6)),
    hMm: r4(Math.max(0.05, (pin.bounds.maxYNm - pin.bounds.minYNm) / 1e6)),
  };
}

function getActiveCopperLayers(scene: Scene): number[] {
  return resolveDefaultRoutingLayers(scene, { includeDedicatedGndPlanes: true });
}

function getDefaultViaSpec(scene: Scene, constraints?: PcbConstraints | null): { diameterMm: number; holeMm: number } {
  const is6Plus = getActiveCopperLayers(scene).length >= 6;
  const holeMm =
    typeof constraints?.default_via_hole_mm === 'number' && Number.isFinite(constraints.default_via_hole_mm)
      ? constraints.default_via_hole_mm
      : is6Plus
        ? 0.2
        : 0.3;
  const diameterMm =
    typeof constraints?.default_via_diameter_mm === 'number' && Number.isFinite(constraints.default_via_diameter_mm)
      ? constraints.default_via_diameter_mm
      : is6Plus
        ? 0.35
        : 0.6;
  return { diameterMm: Math.max(holeMm + 0.1, diameterMm), holeMm };
}

interface NormalizedVia {
  id: string;
  net: string;
  xMm: number;
  yMm: number;
  diameterMm: number;
  holeMm: number;
}

function extractSceneViasMm(scene: Scene): NormalizedVia[] {
  const byId = new Map<string, NormalizedVia>();
  for (const v of scene.vias ?? []) {
    if (!v.id) continue;
    byId.set(v.id, {
      id: v.id,
      net: (v.net ?? '').trim(),
      xMm: r4(v.xNm / 1e6),
      yMm: r4(v.yNm / 1e6),
      diameterMm: r4(Math.max(0.2, v.diameterNm / 1e6)),
      holeMm: r4(Math.max(0.1, v.holeNm / 1e6)),
    });
  }
  for (const o of scene.obstacles ?? []) {
    if (o.type !== 'Via' || !o.id || byId.has(o.id)) continue;
    const cx = (o.bounds.minXNm + o.bounds.maxXNm) * 0.5;
    const cy = (o.bounds.minYNm + o.bounds.maxYNm) * 0.5;
    const diam = Math.max(o.bounds.maxXNm - o.bounds.minXNm, o.bounds.maxYNm - o.bounds.minYNm) / 1e6;
    byId.set(o.id, {
      id: o.id,
      net: (o.net ?? '').trim(),
      xMm: r4(cx / 1e6),
      yMm: r4(cy / 1e6),
      diameterMm: r4(Math.max(0.25, diam)),
      holeMm: r4(Math.max(0.15, diam * 0.5)),
    });
  }
  return [...byId.values()];
}

function extractScenePoursMm(scene: Scene): Array<{ id: string; net: string; layer: number; bbox: BboxMm }> {
  const byId = new Map<string, { id: string; net: string; layer: number; bbox: BboxMm }>();
  for (const pr of scene.pours ?? []) {
    byId.set(pr.id, {
      id: pr.id,
      net: (pr.net ?? '').trim(),
      layer: pr.layer,
      bbox: [pr.bounds.minXNm / 1e6, pr.bounds.minYNm / 1e6, pr.bounds.maxXNm / 1e6, pr.bounds.maxYNm / 1e6],
    });
  }
  for (const o of scene.obstacles ?? []) {
    if ((o.type !== 'Pour' && o.type !== 'Poured') || byId.has(o.id)) continue;
    byId.set(o.id, {
      id: o.id,
      net: (o.net ?? '').trim(),
      layer: o.layer,
      bbox: [o.bounds.minXNm / 1e6, o.bounds.minYNm / 1e6, o.bounds.maxXNm / 1e6, o.bounds.maxYNm / 1e6],
    });
  }
  return [...byId.values()];
}

function computePartLocalEnvelopeMm(
  scene: Scene,
  part: Body,
  targetLayer: 1 | 2,
  targetRotDeg: number,
  measureLayer: 'body' | 'silk' | 'pad',
): BboxMm {
  if (measureLayer === 'pad' && part.pins.length > 0) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const pin of part.pins) {
      const b = transformPartSubBoxNm(part, pin.bounds, 0, 0, targetRotDeg, targetLayer);
      if (b.minXNm < minX) minX = b.minXNm;
      if (b.minYNm < minY) minY = b.minYNm;
      if (b.maxXNm > maxX) maxX = b.maxXNm;
      if (b.maxYNm > maxY) maxY = b.maxYNm;
    }
    if (Number.isFinite(minX) && maxX > minX && maxY > minY) {
      return [r4(minX / 1e6), r4(minY / 1e6), r4(maxX / 1e6), r4(maxY / 1e6)];
    }
  }
  if (measureLayer === 'silk') {
    const ownedSilk = (scene.silk ?? []).filter((s) => s.owner === part.id);
    if (ownedSilk.length > 0) {
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const s of ownedSilk) {
        const b = transformPartSubBoxNm(part, s.bounds, 0, 0, targetRotDeg, targetLayer);
        if (b.minXNm < minX) minX = b.minXNm;
        if (b.minYNm < minY) minY = b.minYNm;
        if (b.maxXNm > maxX) maxX = b.maxXNm;
        if (b.maxYNm > maxY) maxY = b.maxYNm;
      }
      if (Number.isFinite(minX) && maxX > minX && maxY > minY) {
        return [r4(minX / 1e6), r4(minY / 1e6), r4(maxX / 1e6), r4(maxY / 1e6)];
      }
    }
  }
  const moved = computeMovedPartBoundsNm(part, 0, 0, targetRotDeg, targetLayer).bounds;
  return [r4(moved.minXNm / 1e6), r4(moved.minYNm / 1e6), r4(moved.maxXNm / 1e6), r4(moved.maxYNm / 1e6)];
}

function computeCurrentPartEnvelopeMm(scene: Scene, part: Body, measureLayer: 'body' | 'silk' | 'pad'): BboxMm {
  if (measureLayer === 'pad' && part.pins.length > 0) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const pin of part.pins) {
      if (pin.bounds.minXNm < minX) minX = pin.bounds.minXNm;
      if (pin.bounds.minYNm < minY) minY = pin.bounds.minYNm;
      if (pin.bounds.maxXNm > maxX) maxX = pin.bounds.maxXNm;
      if (pin.bounds.maxYNm > maxY) maxY = pin.bounds.maxYNm;
    }
    if (Number.isFinite(minX) && maxX > minX && maxY > minY) {
      return [r4(minX / 1e6), r4(minY / 1e6), r4(maxX / 1e6), r4(maxY / 1e6)];
    }
  }
  if (measureLayer === 'silk') {
    const ownedSilk = (scene.silk ?? []).filter((s) => s.owner === part.id);
    if (ownedSilk.length > 0) {
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const s of ownedSilk) {
        if (s.bounds.minXNm < minX) minX = s.bounds.minXNm;
        if (s.bounds.minYNm < minY) minY = s.bounds.minYNm;
        if (s.bounds.maxXNm > maxX) maxX = s.bounds.maxXNm;
        if (s.bounds.maxYNm > maxY) maxY = s.bounds.maxYNm;
      }
      if (Number.isFinite(minX) && maxX > minX && maxY > minY) {
        return [r4(minX / 1e6), r4(minY / 1e6), r4(maxX / 1e6), r4(maxY / 1e6)];
      }
    }
  }
  return [
    r4(part.bounds.minXNm / 1e6),
    r4(part.bounds.minYNm / 1e6),
    r4(part.bounds.maxXNm / 1e6),
    r4(part.bounds.maxYNm / 1e6),
  ];
}

function detectDiffNets(scene: Scene): Set<string> {
  const allNets = new Set<string>();
  for (const part of scene.parts) {
    for (const pin of part.pins) {
      if (pin.net?.trim()) allNets.add(pin.net.trim());
    }
  }
  for (const tr of scene.tracks ?? []) {
    if (tr.net?.trim()) allNets.add(tr.net.trim());
  }
  const byUpper = new Map<string, string>();
  for (const n of allNets) byUpper.set(n.toUpperCase(), n);

  const suffixPairs: ReadonlyArray<[string, string]> = [
    ['_P', '_N'],
    ['_DP', '_DN'],
    ['_DP', '_DM'],
    ['P', 'N'],
    ['+', '-'],
  ];
  const diff = new Set<string>();
  for (const n of allNets) {
    if (NON_HS_DIFF_RE.test(n)) continue;
    const nu = n.toUpperCase();
    for (const [sp, sn] of suffixPairs) {
      if (nu.endsWith(sp) && n.length > sp.length) {
        const mate = byUpper.get(nu.slice(0, nu.length - sp.length) + sn);
        if (mate && mate !== n && !NON_HS_DIFF_RE.test(mate)) {
          diff.add(n);
          diff.add(mate);
        }
      }
    }
  }
  return diff;
}

function detectCrystalNets(scene: Scene): Set<string> {
  const xtal = new Set<string>();
  for (const part of scene.parts) {
    const isXtalPart = CRYSTAL_REF_RE.test(part.ref) || /XTAL|CRYSTAL|32\.768|MHZ/i.test(part.name ?? '');
    for (const pin of part.pins) {
      const n = (pin.net ?? '').trim();
      if (!n || isGndNetName(n) || POWER_OR_GND_NET_RE.test(n)) continue;
      if (isXtalPart || CRYSTAL_NET_RE.test(n)) xtal.add(n);
    }
  }
  for (const tr of scene.tracks ?? []) {
    const n = (tr.net ?? '').trim();
    if (n && CRYSTAL_NET_RE.test(n)) xtal.add(n);
  }
  return xtal;
}

function matchesWildcardNet(net: string, pattern: string): boolean {
  const n = net.trim().toUpperCase();
  const p = pattern.trim().toUpperCase();
  if (!p) return false;
  if (p === '*') return true;
  if (!p.includes('*')) return n === p;
  const escaped = p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`, 'i').test(n);
}

// ---------------------------------------------------------------------------
// 1. place.relative — Deterministic Relative Assembly Ruler
// ---------------------------------------------------------------------------

export interface PlaceRelativeResult {
  ok: boolean;
  patch: PcbPatch;
  anchor_ref: string | null;
  anchor_bbox_mm: BboxMm;
  side: 'N' | 'S' | 'E' | 'W';
  align: 'start' | 'center' | 'end';
  measure_layer: 'body' | 'silk' | 'pad';
  spacing_mm: number;
  chain_gap_mm: number;
  layer: 1 | 2;
  items: Array<{
    ref: string;
    x_mm: number;
    y_mm: number;
    rotation_deg: number;
    layer: 1 | 2;
    placed_bbox_mm: BboxMm;
    gap_from_prev_mm: number;
  }>;
  conflicts: Array<{ ref: string; hit: ObstacleHit }>;
  summary: {
    count: number;
    conflict_count: number;
    mounting_hole_conflicts: number;
    board_edge_conflicts: number;
  };
  warnings: string[];
}

export function runPlaceRelative(
  scene: Scene,
  params: Record<string, unknown>,
  opts: DraftingRulerOptions = {},
): PlaceRelativeResult {
  const rawRefs = params.refs;
  if (!Array.isArray(rawRefs) || rawRefs.length === 0) {
    throw new Error('place.relative 必须提供非空 refs[] 列表');
  }
  const measureLayerRaw = String(params.measure_layer ?? 'body').trim().toLowerCase();
  if (measureLayerRaw !== 'body' && measureLayerRaw !== 'silk' && measureLayerRaw !== 'pad') {
    throw new Error(`measure_layer 须为 body|silk|pad，收到 "${measureLayerRaw}"`);
  }
  const measureLayer = measureLayerRaw as 'body' | 'silk' | 'pad';

  const sideRaw = String(params.side ?? 'E').trim().toUpperCase();
  if (sideRaw !== 'N' && sideRaw !== 'S' && sideRaw !== 'E' && sideRaw !== 'W') {
    throw new Error(`side 须为 N|S|E|W，收到 "${sideRaw}"`);
  }
  const attachSide = sideRaw as 'N' | 'S' | 'E' | 'W';

  const alignRaw = String(params.align ?? 'center').trim().toLowerCase();
  if (alignRaw !== 'start' && alignRaw !== 'center' && alignRaw !== 'end') {
    throw new Error(`align 须为 start|center|end，收到 "${alignRaw}"`);
  }
  const align = alignRaw as 'start' | 'center' | 'end';

  const spacingMm = finiteNum(params.spacing_mm, 0.35);
  if (spacingMm < 0) throw new Error(`spacing_mm 必须 >= 0，收到 ${spacingMm}`);
  const chainGapMm = params.chain_gap_mm !== undefined ? finiteNum(params.chain_gap_mm, spacingMm) : spacingMm;
  if (chainGapMm < 0) throw new Error(`chain_gap_mm 必须 >= 0，收到 ${chainGapMm}`);

  const clearanceMm = finiteNum(params.clearance_mm, 0.25);
  const edgeClearanceMm = finiteNum(params.edge_clearance_mm, 0.5);
  const holeKeepoutMm = finiteNum(params.hole_keepout_mm ?? params.mounting_hole_keepout_mm, 1.3);

  let anchorRef: string | null = null;
  let anchorBbox: BboxMm;
  let anchorLayer: 1 | 2 = 1;
  if (typeof params.anchor_ref === 'string' && params.anchor_ref.trim()) {
    const aPart = resolvePartByRef(scene, params.anchor_ref);
    if (!aPart) throw new Error(`place.relative 未找到锚点器件 anchor_ref="${params.anchor_ref}"`);
    anchorRef = aPart.ref;
    anchorLayer = aPart.layer === 2 ? 2 : 1;
    anchorBbox = computeCurrentPartEnvelopeMm(scene, aPart, measureLayer);
  } else if (params.anchor_bbox_mm !== undefined) {
    anchorBbox = parseBboxMm(params.anchor_bbox_mm, 'anchor_bbox_mm');
  } else {
    throw new Error('place.relative 必须提供 anchor_ref 或 anchor_bbox_mm');
  }

  let targetLayer: 1 | 2 = anchorLayer;
  if (params.board_side === 'bottom' || params.layer === 2) targetLayer = 2;
  else if (params.board_side === 'top' || params.layer === 1) targetLayer = 1;

  const explicitDefaultRot =
    params.rotation_deg !== undefined && Number.isFinite(Number(params.rotation_deg))
      ? normalizeAngleDeg(Number(params.rotation_deg))
      : undefined;

  const lockedSet = new Set([...(opts.lockedRefs ?? [])].map(normalizeRefKey));
  const targetRefSet = new Set<string>();
  const resolved: Array<{
    part: Body;
    rotDeg: number;
    ew: number;
    eh: number;
    offX: number;
    offY: number;
  }> = [];

  for (let i = 0; i < rawRefs.length; i++) {
    const entry = rawRefs[i];
    const refStr = typeof entry === 'string' ? entry.trim() : String((entry as Record<string, unknown>)?.ref ?? '').trim();
    if (!refStr) throw new Error(`refs[${i}] 位号为空`);
    const part = resolvePartByRef(scene, refStr);
    if (!part) throw new Error(`place.relative 未找到器件 "${refStr}"`);
    const key = normalizeRefKey(part.ref);
    if (anchorRef && key === normalizeRefKey(anchorRef)) {
      throw new Error(`refs[] 不可包含锚点自身 "${part.ref}"`);
    }
    if (targetRefSet.has(key)) throw new Error(`refs[] 中位号 "${part.ref}" 重复`);
    if (part.fixed || lockedSet.has(key)) {
      throw new Error(`器件 "${part.ref}" 已锁定，禁止通过 place.relative 移动`);
    }
    targetRefSet.add(key);

    const itemRotRaw =
      typeof entry === 'object' && entry !== null ? (entry as Record<string, unknown>).rotation_deg : undefined;
    const rotDeg =
      itemRotRaw !== undefined && Number.isFinite(Number(itemRotRaw))
        ? normalizeAngleDeg(Number(itemRotRaw))
        : explicitDefaultRot ?? normalizeAngleDeg(part.rotation);
    const localBb = computePartLocalEnvelopeMm(scene, part, targetLayer, rotDeg, measureLayer);
    const ew = Math.max(0.05, localBb[2] - localBb[0]);
    const eh = Math.max(0.05, localBb[3] - localBb[1]);
    resolved.push({
      part,
      rotDeg,
      ew,
      eh,
      offX: 0.5 * (localBb[0] + localBb[2]),
      offY: 0.5 * (localBb[1] + localBb[3]),
    });
  }

  const [ax1, ay1, ax2, ay2] = anchorBbox;
  const acx = 0.5 * (ax1 + ax2);
  const acy = 0.5 * (ay1 + ay2);
  let cursor = attachSide === 'E' ? ax2 : attachSide === 'W' ? ax1 : attachSide === 'N' ? ay2 : ay1;

  const obsIndex = new BoardObstacleIndex(scene, {
    protectedNets: opts.protectedNets,
    protectedPrimitiveIds: opts.protectedPrimitiveIds,
  });
  const ignoreRefs = new Set<string>(resolved.map((r) => r.part.ref));
  const moveParts: PcbPartMoveOp[] = [];
  const items: PlaceRelativeResult['items'] = [];
  const conflicts: Array<{ ref: string; hit: ObstacleHit }> = [];
  const warnings: string[] = [];

  for (let i = 0; i < resolved.length; i++) {
    const it = resolved[i];
    const gapHere = i === 0 ? spacingMm : chainGapMm;
    let bx1: number;
    let by1: number;
    let bx2: number;
    let by2: number;
    if (attachSide === 'E') {
      bx1 = cursor + gapHere;
      bx2 = bx1 + it.ew;
      cursor = bx2;
      by1 = align === 'start' ? ay1 : align === 'end' ? ay2 - it.eh : acy - 0.5 * it.eh;
      by2 = by1 + it.eh;
    } else if (attachSide === 'W') {
      bx2 = cursor - gapHere;
      bx1 = bx2 - it.ew;
      cursor = bx1;
      by1 = align === 'start' ? ay1 : align === 'end' ? ay2 - it.eh : acy - 0.5 * it.eh;
      by2 = by1 + it.eh;
    } else if (attachSide === 'N') {
      by1 = cursor + gapHere;
      by2 = by1 + it.eh;
      cursor = by2;
      bx1 = align === 'start' ? ax1 : align === 'end' ? ax2 - it.ew : acx - 0.5 * it.ew;
      bx2 = bx1 + it.ew;
    } else {
      by2 = cursor - gapHere;
      by1 = by2 - it.eh;
      cursor = by1;
      bx1 = align === 'start' ? ax1 : align === 'end' ? ax2 - it.ew : acx - 0.5 * it.ew;
      bx2 = bx1 + it.ew;
    }

    const bcx = 0.5 * (bx1 + bx2);
    const bcy = 0.5 * (by1 + by2);
    const xMm = r4(bcx - it.offX);
    const yMm = r4(bcy - it.offY);
    const placedBbox: BboxMm = [r4(bx1), r4(by1), r4(bx2), r4(by2)];

    const bodyBoundsNm = computeMovedPartBoundsNm(it.part, xMm, yMm, it.rotDeg, targetLayer).bounds;
    const bodyW = Math.max(0.05, (bodyBoundsNm.maxXNm - bodyBoundsNm.minXNm) / 1e6);
    const bodyH = Math.max(0.05, (bodyBoundsNm.maxYNm - bodyBoundsNm.minYNm) / 1e6);
    const bodyCx = (bodyBoundsNm.minXNm + bodyBoundsNm.maxXNm) * 0.5e-6;
    const bodyCy = (bodyBoundsNm.minYNm + bodyBoundsNm.maxYNm) * 0.5e-6;

    const chk = obsIndex.checkPlacementObb({
      ref: it.part.ref,
      obb: { cxMm: bodyCx, cyMm: bodyCy, wMm: bodyW, hMm: bodyH, angleDeg: 0 },
      layer: targetLayer,
      clearanceMm,
      edgeClearanceMm,
      holeKeepoutMm,
      ignoreRefs,
    });
    for (const hit of chk.hits) {
      conflicts.push({ ref: it.part.ref, hit });
    }

    moveParts.push({
      ref: it.part.ref,
      xMm,
      yMm,
      rotationDeg: it.rotDeg,
      layer: targetLayer,
    });
    items.push({
      ref: it.part.ref,
      x_mm: xMm,
      y_mm: yMm,
      rotation_deg: it.rotDeg,
      layer: targetLayer,
      placed_bbox_mm: placedBbox,
      gap_from_prev_mm: r3(gapHere),
    });
  }

  return {
    ok: conflicts.length === 0,
    patch: {
      label: `place-relative-${anchorRef ?? 'bbox'}-${attachSide}`,
      source: 'library_tool',
      moveParts,
    },
    anchor_ref: anchorRef,
    anchor_bbox_mm: anchorBbox,
    side: attachSide,
    align,
    measure_layer: measureLayer,
    spacing_mm: r3(spacingMm),
    chain_gap_mm: r3(chainGapMm),
    layer: targetLayer,
    items,
    conflicts,
    summary: {
      count: items.length,
      conflict_count: conflicts.length,
      mounting_hole_conflicts: conflicts.filter((c) => c.hit.kind === 'hole').length,
      board_edge_conflicts: conflicts.filter((c) => c.hit.kind === 'outline').length,
    },
    warnings,
  };
}

// ---------------------------------------------------------------------------
// 2. place.array — IPC-7351 Component Array with 28mil Via-Street Ruler
// ---------------------------------------------------------------------------

export interface PlaceArrayResult {
  ok: boolean;
  patch: PcbPatch;
  origin_mm: Pt2;
  side: 'top' | 'bottom';
  layer: 1 | 2;
  rotation_deg: number;
  cols: number;
  rows: number;
  body_gap_mm: number;
  row_gap_mm: number;
  items: Array<{
    ref: string;
    row: number;
    col: number;
    x_mm: number;
    y_mm: number;
    rotation_deg: number;
    layer: 1 | 2;
    placed_bbox_mm: BboxMm;
  }>;
  conflicts: Array<{ ref: string; hit: ObstacleHit }>;
  summary: {
    count: number;
    rows: number;
    cols: number;
    array_bbox_mm: BboxMm;
    via_street_ready: boolean;
    conflict_count: number;
    mounting_hole_conflicts: number;
    board_edge_conflicts: number;
  };
  warnings: string[];
}

export function runPlaceArray(
  scene: Scene,
  params: Record<string, unknown>,
  opts: DraftingRulerOptions = {},
): PlaceArrayResult {
  const rawRefs = params.refs;
  if (!Array.isArray(rawRefs) || rawRefs.length === 0) {
    throw new Error('place.array 必须提供非空 refs[] 列表');
  }
  const origin = parsePt2(params.origin_mm, 'origin_mm');
  const sideRaw = String(params.side ?? (params.layer === 2 ? 'bottom' : 'top')).trim().toLowerCase();
  if (sideRaw !== 'top' && sideRaw !== 'bottom') {
    throw new Error(`place.array side 须为 top|bottom，收到 "${sideRaw}"`);
  }
  const layer: 1 | 2 = sideRaw === 'bottom' ? 2 : 1;
  const rotDefault = normalizeAngleDeg(finiteNum(params.rotation_deg ?? params.angle_deg, 0));

  const colsRaw = params.cols !== undefined ? Number(params.cols) : rawRefs.length;
  if (!Number.isInteger(colsRaw) || colsRaw < 1) {
    throw new Error(`place.array cols 须为 >= 1 的整数，收到 ${String(params.cols)}`);
  }
  const cols = colsRaw;

  const bodyGapMm = finiteNum(params.body_gap_mm, 0.36);
  if (bodyGapMm < 0.25 - 1e-9) {
    throw new Error(
      `body_gap_mm (${bodyGapMm.toFixed(3)}mm) 低于 IPC-7351 硬底线 0.25mm（推荐 >= 0.36mm 防连锡与返修死锁）`,
    );
  }
  const rowGapMm = finiteNum(params.row_gap_mm, 0.72); // 0.72mm ≈ 28mil via-street!
  if (rowGapMm < 0.25 - 1e-9) {
    throw new Error(
      `row_gap_mm (${rowGapMm.toFixed(3)}mm) 低于 IPC-7351 硬底线 0.25mm（推荐 >= 0.72mm / 28mil 预留过孔街道）`,
    );
  }

  const colDir = String(params.col_dir ?? '+x').trim().toLowerCase();
  const rowDir = String(params.row_dir ?? '+y').trim().toLowerCase();
  const colSign = colDir === '-x' ? -1 : 1;
  const rowSign = rowDir === '-y' ? -1 : 1;

  const clearanceMm = finiteNum(params.clearance_mm, 0.25);
  const edgeClearanceMm = finiteNum(params.edge_clearance_mm, 0.5);
  const holeKeepoutMm = finiteNum(params.hole_keepout_mm ?? params.mounting_hole_keepout_mm, 1.3);

  const lockedSet = new Set([...(opts.lockedRefs ?? [])].map(normalizeRefKey));
  const seen = new Set<string>();
  const warnings: string[] = [];

  const resolved: Array<{
    part: Body;
    row: number;
    col: number;
    rotDeg: number;
    ew: number;
    eh: number;
    offX: number;
    offY: number;
  }> = [];

  for (let i = 0; i < rawRefs.length; i++) {
    const entry = rawRefs[i];
    const refStr = typeof entry === 'string' ? entry.trim() : String((entry as Record<string, unknown>)?.ref ?? '').trim();
    if (!refStr) throw new Error(`refs[${i}] 位号为空`);
    const part = resolvePartByRef(scene, refStr);
    if (!part) throw new Error(`place.array 未找到器件 "${refStr}"`);
    const key = normalizeRefKey(part.ref);
    if (seen.has(key)) throw new Error(`place.array refs[] 含重复位号 "${part.ref}"`);
    if (part.fixed || lockedSet.has(key)) {
      throw new Error(`器件 "${part.ref}" 已锁定，禁止通过 place.array 移动`);
    }
    seen.add(key);

    const itemRotRaw =
      typeof entry === 'object' && entry !== null ? (entry as Record<string, unknown>).rotation_deg : undefined;
    const rotDeg =
      itemRotRaw !== undefined && Number.isFinite(Number(itemRotRaw))
        ? normalizeAngleDeg(Number(itemRotRaw))
        : rotDefault;

    const localBb = computePartLocalEnvelopeMm(scene, part, layer, rotDeg, 'body');
    const ew = Math.max(0.05, localBb[2] - localBb[0]);
    const eh = Math.max(0.05, localBb[3] - localBb[1]);
    resolved.push({
      part,
      row: Math.floor(i / cols),
      col: i % cols,
      rotDeg,
      ew,
      eh,
      offX: 0.5 * (localBb[0] + localBb[2]),
      offY: 0.5 * (localBb[1] + localBb[3]),
    });
  }

  const rows = Math.ceil(resolved.length / cols);
  if (rows > 1 && rowGapMm < 0.60 - 1e-6) {
    warnings.push(
      `row_gap_mm=${rowGapMm.toFixed(2)}mm < 0.60mm（跨 ${rows} 行），不足以在行间放标准 0.6/0.3mm 过孔街道（推荐 >= 0.72mm / 28mil）。`,
    );
  }

  const colWidths = new Array<number>(cols).fill(0);
  const rowHeights = new Array<number>(rows).fill(0);
  for (const it of resolved) {
    colWidths[it.col] = Math.max(colWidths[it.col], it.ew);
    rowHeights[it.row] = Math.max(rowHeights[it.row], it.eh);
  }

  const colCenters: number[] = [origin[0]];
  for (let c = 1; c < cols; c++) {
    colCenters.push(colCenters[c - 1] + colSign * (0.5 * colWidths[c - 1] + bodyGapMm + 0.5 * colWidths[c]));
  }
  const rowCenters: number[] = [origin[1]];
  for (let r = 1; r < rows; r++) {
    rowCenters.push(rowCenters[r - 1] + rowSign * (0.5 * rowHeights[r - 1] + rowGapMm + 0.5 * rowHeights[r]));
  }

  const obsIndex = new BoardObstacleIndex(scene, {
    protectedNets: opts.protectedNets,
    protectedPrimitiveIds: opts.protectedPrimitiveIds,
  });
  const ignoreRefs = new Set<string>(resolved.map((r) => r.part.ref));
  const moveParts: PcbPartMoveOp[] = [];
  const items: PlaceArrayResult['items'] = [];
  const conflicts: Array<{ ref: string; hit: ObstacleHit }> = [];

  for (const it of resolved) {
    const bcx = colCenters[it.col];
    const bcy = rowCenters[it.row];
    const xMm = r4(bcx - it.offX);
    const yMm = r4(bcy - it.offY);
    const bb: BboxMm = [
      r4(bcx - 0.5 * it.ew),
      r4(bcy - 0.5 * it.eh),
      r4(bcx + 0.5 * it.ew),
      r4(bcy + 0.5 * it.eh),
    ];

    const chk = obsIndex.checkPlacementObb({
      ref: it.part.ref,
      obb: { cxMm: bcx, cyMm: bcy, wMm: it.ew, hMm: it.eh, angleDeg: 0 },
      layer,
      clearanceMm,
      edgeClearanceMm,
      holeKeepoutMm,
      ignoreRefs,
    });
    for (const hit of chk.hits) conflicts.push({ ref: it.part.ref, hit });

    moveParts.push({
      ref: it.part.ref,
      xMm,
      yMm,
      rotationDeg: it.rotDeg,
      layer,
    });
    items.push({
      ref: it.part.ref,
      row: it.row,
      col: it.col,
      x_mm: xMm,
      y_mm: yMm,
      rotation_deg: it.rotDeg,
      layer,
      placed_bbox_mm: bb,
    });
  }

  const arrayBbox: BboxMm = [
    r4(Math.min(...items.map((x) => x.placed_bbox_mm[0]))),
    r4(Math.min(...items.map((x) => x.placed_bbox_mm[1]))),
    r4(Math.max(...items.map((x) => x.placed_bbox_mm[2]))),
    r4(Math.max(...items.map((x) => x.placed_bbox_mm[3]))),
  ];

  return {
    ok: conflicts.length === 0,
    patch: {
      label: `place-array-${rows}x${cols}-${sideRaw}`,
      source: 'library_tool',
      moveParts,
    },
    origin_mm: origin,
    side: sideRaw,
    layer,
    rotation_deg: rotDefault,
    cols,
    rows,
    body_gap_mm: r3(bodyGapMm),
    row_gap_mm: r3(rowGapMm),
    items,
    conflicts,
    summary: {
      count: items.length,
      rows,
      cols,
      array_bbox_mm: arrayBbox,
      via_street_ready: rows <= 1 || rowGapMm >= 0.70,
      conflict_count: conflicts.length,
      mounting_hole_conflicts: conflicts.filter((c) => c.hit.kind === 'hole').length,
      board_edge_conflicts: conflicts.filter((c) => c.hit.kind === 'outline').length,
    },
    warnings,
  };
}

// ---------------------------------------------------------------------------
// 3. route.qfn_escape — Odd/Even Two-Row Staggered Perimeter SMD Escape
// ---------------------------------------------------------------------------

export interface QfnEscapeResult {
  ok: boolean;
  patch: PcbPatch;
  placed: Array<{
    ref: string;
    pin: string;
    net: string;
    edge: 'N' | 'S' | 'E' | 'W';
    row: 'even_near' | 'odd_far';
    style: 'axial' | '45deg_splay';
    layer: number;
    stub_width_mm: number;
    pad_mm: Pt2;
    via_mm: Pt2;
    escape_len_mm: number;
  }>;
  blocked: Array<{
    ref: string;
    pin: string;
    net: string;
    edge: 'N' | 'S' | 'E' | 'W';
    row: 'even_near' | 'odd_far';
    pad_mm: Pt2;
    reason: string;
  }>;
  skipped: Array<{ ref: string; pin: string; net: string; reason: string }>;
  summary: {
    requested_pads: number;
    placed_count: number;
    blocked_count: number;
    skipped_count: number;
    via_diameter_mm: number;
    via_hole_mm: number;
  };
  warnings: string[];
}

export function runQfnEscape(
  scene: Scene,
  params: Record<string, unknown>,
  opts: DraftingRulerOptions = {},
): QfnEscapeResult {
  const rawRefs = Array.isArray(params.refs)
    ? params.refs
    : typeof params.ref === 'string' && params.ref.trim()
      ? [params.ref]
      : [];
  const refs = rawRefs.map((r) => String(r ?? '').trim()).filter(Boolean);
  if (refs.length === 0) {
    throw new Error('route.qfn_escape 必须提供 ref 或非空 refs[] 列表');
  }
  const parts: Body[] = refs.map((r) => {
    const p = resolvePartByRef(scene, r);
    if (!p) throw new Error(`route.qfn_escape 未找到器件 "${r}"`);
    return p;
  });

  const defVia = getDefaultViaSpec(scene, opts.constraints);
  const is6Plus = getActiveCopperLayers(scene).length >= 6;
  const viaDiam = posNum(params.via_diameter_mm ?? params.via_od_mm ?? defVia.diameterMm, 'via_diameter_mm');
  const viaHole = posNum(params.via_hole_mm ?? params.via_drill_mm ?? defVia.holeMm, 'via_hole_mm');
  if (viaHole >= viaDiam - 0.05) {
    throw new Error(`via_hole_mm (${viaHole}) 必须小于 via_diameter_mm (${viaDiam}) 至少 0.05mm`);
  }
  const clr = finiteNum(params.clearance_mm, is6Plus ? 0.10 : 0.15);
  const holeGapMm = finiteNum(params.hole_gap_mm ?? params.min_hole_gap_mm, 0.20);
  const nearOff = posNum(params.near_offset_mm ?? 0.66, 'near_offset_mm');
  const farOff = posNum(params.far_offset_mm ?? 1.17, 'far_offset_mm');
  const explicitStubW =
    params.stub_width_mm !== undefined && Number.isFinite(Number(params.stub_width_mm))
      ? posNum(params.stub_width_mm, 'stub_width_mm')
      : undefined;
  const splay45 = params.splay_45 !== false;
  const enforceSolderDam = params.enforce_solder_dam !== false;
  const skipEpads = params.skip_epads !== false;
  const skipAlreadyFanned = params.skip_already_fanned !== false;

  const targetNets =
    Array.isArray(params.nets) && params.nets.length > 0
      ? new Set((params.nets as unknown[]).map((n) => String(n ?? '').trim().toUpperCase()).filter(Boolean))
      : null;
  const excludeNets = new Set(
    (Array.isArray(params.exclude_nets) ? (params.exclude_nets as unknown[]) : [])
      .map((n) => String(n ?? '').trim().toUpperCase())
      .filter(Boolean),
  );
  const excludePins = new Set(
    (Array.isArray(params.exclude_pins) ? (params.exclude_pins as unknown[]) : [])
      .map((p) => String(p ?? '').trim().toUpperCase())
      .filter(Boolean),
  );
  const allowedEdges =
    Array.isArray(params.edges) && params.edges.length > 0
      ? new Set((params.edges as unknown[]).map((e) => String(e ?? '').trim().toUpperCase()))
      : new Set(['N', 'S', 'E', 'W']);

  const obsIndex = new BoardObstacleIndex(scene, {
    protectedNets: opts.protectedNets,
    protectedPrimitiveIds: opts.protectedPrimitiveIds,
  });
  const existingVias = extractSceneViasMm(scene);
  const existingViasByNet = new Map<string, Pt2[]>();
  for (const v of existingVias) {
    const nu = v.net.toUpperCase();
    if (!nu) continue;
    const arr = existingViasByNet.get(nu) ?? [];
    arr.push([v.xMm, v.yMm]);
    existingViasByNet.set(nu, arr);
  }

  const addTracks: PcbTrackAddOp[] = [];
  const addVias: PcbViaAddOp[] = [];
  const placed: QfnEscapeResult['placed'] = [];
  const blocked: QfnEscapeResult['blocked'] = [];
  const skipped: QfnEscapeResult['skipped'] = [];
  const warnings: string[] = [];
  let requestedPads = 0;

  const checkBatchConflict = (
    net: string,
    layer: number,
    pts: ReadonlyArray<Pt2>,
    stubW: number,
    vx: number,
    vy: number,
  ): string | null => {
    const netU = net.toUpperCase();
    const vr = 0.5 * viaDiam;
    const hr = 0.5 * viaHole;
    const hw = 0.5 * stubW;
    for (const pv of addVias) {
      const pnetU = pv.net.toUpperCase();
      const pvr = 0.5 * pv.diameterMm;
      const phr = 0.5 * pv.holeMm;
      const dc = Math.hypot(vx - pv.xMm, vy - pv.yMm);
      const wall = dc - hr - phr;
      const cu = dc - vr - pvr;
      if (wall < holeGapMm - 0.002) return `batch_via_hole_gap(${pv.net}, ${wall.toFixed(3)}mm)`;
      if (pnetU !== netU && cu < clr - 0.002) return `batch_via_via(${pv.net}, ${cu.toFixed(3)}mm)`;
      if (pnetU !== netU) {
        for (let i = 0; i + 1 < pts.length; i++) {
          const g = segToPointDist(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], pv.xMm, pv.yMm) - hw - pvr;
          if (g < clr - 0.002) return `batch_stub_via(${pv.net}, ${g.toFixed(3)}mm)`;
        }
      }
    }
    for (const pt of addTracks) {
      const tnetU = pt.net.toUpperCase();
      if (tnetU === netU) continue;
      const thw = 0.5 * pt.widthMm;
      for (let j = 0; j + 1 < pt.pointsMm.length; j++) {
        const ta = pt.pointsMm[j];
        const tb = pt.pointsMm[j + 1];
        const gv = segToPointDist(ta[0], ta[1], tb[0], tb[1], vx, vy) - vr - thw;
        if (gv < clr - 0.002) return `batch_via_stub(${pt.net}, ${gv.toFixed(3)}mm)`;
        if (pt.layer === layer) {
          for (let i = 0; i + 1 < pts.length; i++) {
            const gt =
              segToSegDist(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], ta[0], ta[1], tb[0], tb[1]) - hw - thw;
            if (gt < clr - 0.002) return `batch_stub_stub(${pt.net}, ${gt.toFixed(3)}mm)`;
          }
        }
      }
    }
    return null;
  };

  const tryCandidate = (
    ref: string,
    pinNum: string,
    net: string,
    layer: number,
    pts: ReadonlyArray<Pt2>,
    stubW: number,
  ): { ok: boolean; reason?: string } => {
    const [vx, vy] = pts[pts.length - 1];
    const vh = obsIndex.checkVia({
      xMm: vx,
      yMm: vy,
      diameterMm: viaDiam,
      holeMm: viaHole,
      net,
      clearanceMm: clr,
      holeGapMm,
      enforceSolderDam,
    });
    if (!vh.ok) return { ok: false, reason: vh.hits[0]?.reason ?? 'via_blocked' };

    const ignorePads = new Set<string>([`${ref}.${pinNum}`]);
    for (let i = 0; i + 1 < pts.length; i++) {
      const sh = obsIndex.checkSegment({
        layer,
        x1Mm: pts[i][0],
        y1Mm: pts[i][1],
        x2Mm: pts[i + 1][0],
        y2Mm: pts[i + 1][1],
        widthMm: stubW,
        net,
        clearanceMm: clr,
        ignorePadKeys: ignorePads,
      });
      if (!sh.ok) return { ok: false, reason: sh.hits[0]?.reason ?? 'segment_blocked' };
    }

    const batchErr = checkBatchConflict(net, layer, pts, stubW, vx, vy);
    if (batchErr) return { ok: false, reason: batchErr };
    return { ok: true };
  };

  const edgeVecs: Record<'N' | 'S' | 'E' | 'W', { u: Pt2; t: Pt2 }> = {
    E: { u: [1, 0], t: [0, 1] },
    W: { u: [-1, 0], t: [0, 1] },
    N: { u: [0, 1], t: [1, 0] },
    S: { u: [0, -1], t: [1, 0] },
  };

  const nearLadder = [nearOff, nearOff + 0.18, nearOff + 0.36, farOff, farOff + 0.25, farOff + 0.55];
  const farLadder = [farOff, farOff + 0.22, farOff + 0.45, farOff + 0.72, nearOff, farOff + 1.05];
  const splayNecks = [0.35, 0.55, 0.80, 1.15, 1.55];
  const splayMagLaterals = [0.20, 0.38, 0.60, 0.88, 1.20, 1.55];

  for (const part of parts) {
    const smdPads = part.pins.filter((p) => (p.layer === 1 || p.layer === 2) && !p.holeWidthNm);
    if (smdPads.length === 0) continue;

    const partCx = part.xNm / 1e6;
    const partCy = part.yNm / 1e6;
    const perimPads = smdPads.filter((p) => {
      const pw = (p.bounds.maxXNm - p.bounds.minXNm) / 1e6;
      const ph = (p.bounds.maxYNm - p.bounds.minYNm) / 1e6;
      const d = Math.hypot(p.xNm / 1e6 - partCx, p.yNm / 1e6 - partCy);
      return !(Math.min(pw, ph) >= 1.15 && d <= 0.65);
    });
    const refPads = perimPads.length > 0 ? perimPads : smdPads;
    const xs = refPads.map((p) => p.xNm / 1e6);
    const ys = refPads.map((p) => p.yNm / 1e6);
    const cx = 0.5 * (Math.min(...xs) + Math.max(...xs));
    const cy = 0.5 * (Math.min(...ys) + Math.max(...ys));

    const edgesMap: Record<'N' | 'S' | 'E' | 'W', Pin[]> = { N: [], S: [], E: [], W: [] };
    for (const pad of smdPads) {
      const pnet = (pad.net ?? '').trim();
      if (!pnet || NC_NET_RE.test(pnet)) continue;
      if (targetNets && !targetNets.has(pnet.toUpperCase())) continue;
      if (
        excludeNets.has(pnet.toUpperCase()) ||
        excludePins.has(String(pad.number).toUpperCase()) ||
        excludePins.has(`${part.ref}.${pad.number}`.toUpperCase())
      ) {
        continue;
      }
      const pw = (pad.bounds.maxXNm - pad.bounds.minXNm) / 1e6;
      const ph = (pad.bounds.maxYNm - pad.bounds.minYNm) / 1e6;
      const px = pad.xNm / 1e6;
      const py = pad.yNm / 1e6;
      const isEpad =
        /^(?:EP|EPAD|PAD|THERMAL)$/i.test(String(pad.number)) ||
        (Math.min(pw, ph) >= 1.15 && Math.hypot(px - cx, py - cy) <= 0.65);
      if (skipEpads && isEpad) {
        skipped.push({ ref: part.ref, pin: pad.number, net: pnet, reason: 'thermal_epad' });
        continue;
      }
      const dx = px - cx;
      const dy = py - cy;
      const ek: 'N' | 'S' | 'E' | 'W' =
        Math.abs(dx) >= Math.abs(dy) ? (dx >= 0 ? 'E' : 'W') : dy >= 0 ? 'N' : 'S';
      if (!allowedEdges.has(ek)) continue;
      edgesMap[ek].push(pad);
    }

    for (const ek of ['N', 'S', 'E', 'W'] as const) {
      const plist = edgesMap[ek];
      if (plist.length === 0) continue;
      plist.sort((a, b) =>
        ek === 'E' || ek === 'W'
          ? a.yNm - b.yNm || String(a.number).localeCompare(String(b.number))
          : a.xNm - b.xNm || String(a.number).localeCompare(String(b.number)),
      );
      const { u: [ux, uy], t: [tx, ty] } = edgeVecs[ek];
      const edgeCoords = plist.map((p) => (ek === 'E' || ek === 'W' ? p.yNm / 1e6 : p.xNm / 1e6));
      const edgeMid = 0.5 * (edgeCoords[0] + edgeCoords[edgeCoords.length - 1]);
      let minPitch = Infinity;
      for (let k = 1; k < edgeCoords.length; k++) {
        const d = Math.abs(edgeCoords[k] - edgeCoords[k - 1]);
        if (d > 0.05 && d < minPitch) minPitch = d;
      }

      // When pitch is tighter than a near via + passing stub, process odd (far) pins before even (near)
      // so far-row stubs claim clean corridors while outer near-row pins can fan outward cleanly.
      const tightPitch = Number.isFinite(minPitch) && minPitch < 0.5 * viaDiam + 0.08 + clr;
      const visitOrder = plist.map((_, idx) => idx);
      if (tightPitch) {
        visitOrder.sort((a, b) => (b % 2) - (a % 2) || Math.abs(a - (plist.length - 1) / 2) - Math.abs(b - (plist.length - 1) / 2));
      }

      for (const idxP of visitOrder) {
        const pad = plist[idxP];
        const pnet = (pad.net ?? '').trim();
        const lid = pad.layer === 2 ? 2 : 1;
        const px = r4(pad.xNm / 1e6);
        const py = r4(pad.yNm / 1e6);
        const padW = Math.max(0.1, (pad.bounds.maxXNm - pad.bounds.minXNm) / 1e6);
        const padH = Math.max(0.1, (pad.bounds.maxYNm - pad.bounds.minYNm) / 1e6);

        if (skipAlreadyFanned) {
          const nearExisting = (existingViasByNet.get(pnet.toUpperCase()) ?? []).some(
            ([vxE, vyE]) => Math.hypot(px - vxE, py - vyE) <= Math.max(farOff + 0.5, 1.65),
          );
          if (nearExisting) {
            skipped.push({ ref: part.ref, pin: pad.number, net: pnet, reason: 'already_fanned' });
            continue;
          }
        }

        requestedPads++;
        const netRule = resolveNetRoutingRule(pnet, { constraints: opts.constraints });
        const padNarrowDim = Math.abs(ux) > 0.5 ? padH : padW;
        const stubW = explicitStubW ?? r3(Math.max(0.10, Math.min(netRule.widthMm, padNarrowDim)));

        const halfAlong = 0.5 * (Math.abs(ux) > 0.5 ? padW : padH);
        const damPad = enforceSolderDam ? Math.max(clr, 0.12) : clr;
        const minD = halfAlong + 0.5 * viaDiam + damPad + 0.02;
        const rowTag: 'even_near' | 'odd_far' = idxP % 2 === 0 ? 'even_near' : 'odd_far';
        const dOrder = idxP % 2 === 0 ? nearLadder : farLadder;

        let chosenPts: Pt2[] | null = null;
        let chosenStyle: 'axial' | '45deg_splay' = 'axial';
        let lastReason = 'no_clear_candidate';

        // 1) Try straight axial near/far staggered ladder
        for (const dRaw of dOrder) {
          const dEff = r4(Math.max(minD, dRaw));
          const vx = r4(px + ux * dEff);
          const vy = r4(py + uy * dEff);
          const pts: Pt2[] = [
            [px, py],
            [vx, vy],
          ];
          const res = tryCandidate(part.ref, pad.number, pnet, lid, pts, stubW);
          if (res.ok) {
            chosenPts = pts;
            chosenStyle = 'axial';
            break;
          }
          if (res.reason) lastReason = res.reason;
        }

        // 2) Deterministic 45° outward radial splay fallback (bias outward tangent sign first!)
        if (!chosenPts && splay45) {
          const tPos = ek === 'E' || ek === 'W' ? py : px;
          const prefSign = tPos >= edgeMid ? 1 : -1;
          const signedLaterals: number[] = [];
          for (const mag of splayMagLaterals) {
            signedLaterals.push(prefSign * mag, -prefSign * mag);
          }
          for (const neckRaw of splayNecks) {
            const neck = r4(Math.max(halfAlong + 0.08, neckRaw));
            const p1: Pt2 = [r4(px + ux * neck), r4(py + uy * neck)];
            for (const lat of signedLaterals) {
              const alat = Math.abs(lat);
              const p2: Pt2 = [r4(p1[0] + ux * alat + tx * lat), r4(p1[1] + uy * alat + ty * lat)];
              const pts: Pt2[] = [
                [px, py],
                p1,
                p2,
              ];
              const res = tryCandidate(part.ref, pad.number, pnet, lid, pts, stubW);
              if (res.ok) {
                chosenPts = pts;
                chosenStyle = '45deg_splay';
                break;
              }
              if (res.reason) lastReason = res.reason;
            }
            if (chosenPts) break;
          }
        }

        if (chosenPts) {
          const viaPt = chosenPts[chosenPts.length - 1];
          addVias.push({
            net: pnet,
            xMm: viaPt[0],
            yMm: viaPt[1],
            holeMm: viaHole,
            diameterMm: viaDiam,
          });
          addTracks.push({
            net: pnet,
            layer: lid,
            widthMm: stubW,
            pointsMm: chosenPts,
          });
          placed.push({
            ref: part.ref,
            pin: pad.number,
            net: pnet,
            edge: ek,
            row: rowTag,
            style: chosenStyle,
            layer: lid,
            stub_width_mm: stubW,
            pad_mm: [px, py],
            via_mm: viaPt,
            escape_len_mm: r3(polylineLength(chosenPts)),
          });
        } else {
          blocked.push({
            ref: part.ref,
            pin: pad.number,
            net: pnet,
            edge: ek,
            row: rowTag,
            pad_mm: [px, py],
            reason: lastReason,
          });
        }
      }
    }
  }

  return {
    ok: blocked.length === 0,
    patch: {
      label: `qfn-escape-${refs.join('-')}`,
      source: 'library_tool',
      addVias,
      addTracks,
    },
    placed,
    blocked,
    skipped,
    summary: {
      requested_pads: requestedPads,
      placed_count: placed.length,
      blocked_count: blocked.length,
      skipped_count: skipped.length,
      via_diameter_mm: viaDiam,
      via_hole_mm: viaHole,
    },
    warnings,
  };
}

// ---------------------------------------------------------------------------
// 4. analyze.via_pockets — Read-Only Spatial Via Pocket Scanner
// ---------------------------------------------------------------------------

export interface ViaPocketsToolResult {
  ok: true;
  net: string | null;
  bbox_mm: BboxMm;
  layers: number[];
  rules: {
    via_diameter_mm: number;
    via_hole_mm: number;
    clearance_mm: number;
    stride_mm: number;
    find_pairs: boolean;
  };
  single_pockets: ViaPocketsResult['pockets'];
  paired_pockets: ViaPocketsResult['pairPockets'];
  summary: {
    scanned_count: number;
    single_count: number;
    pair_count: number;
    duration_ms: number;
  };
}

export function runViaPockets(
  scene: Scene,
  params: Record<string, unknown>,
  opts: DraftingRulerOptions = {},
): ViaPocketsToolResult {
  const defVia = getDefaultViaSpec(scene, opts.constraints);
  const viaDiam = posNum(params.via_diameter_mm ?? params.via_od_mm ?? defVia.diameterMm, 'via_diameter_mm');
  const viaHole = posNum(params.via_hole_mm ?? params.via_drill_mm ?? defVia.holeMm, 'via_hole_mm');
  if (viaHole >= viaDiam - 0.05) {
    throw new Error(`via_hole_mm (${viaHole}) 必须小于 via_diameter_mm (${viaDiam})`);
  }
  const clr = finiteNum(params.clearance_mm, 0.15);
  const strideMm = posNum(params.stride_mm ?? 0.25, 'stride_mm');
  const limit = Math.max(1, Math.min(500, Math.floor(finiteNum(params.limit ?? params.max_results, 50))));
  const findPairs = params.find_pairs === true;
  const pairPitchMm =
    params.pair_pitch_mm !== undefined && Number.isFinite(Number(params.pair_pitch_mm))
      ? posNum(params.pair_pitch_mm, 'pair_pitch_mm')
      : undefined;
  const net = typeof params.net === 'string' && params.net.trim() ? params.net.trim() : undefined;
  const layers =
    Array.isArray(params.layers) && params.layers.length > 0
      ? (params.layers as unknown[]).map(Number).filter(isValidCopperLayer)
      : getActiveCopperLayers(scene);

  const nearMm = params.near_mm !== undefined ? parsePt2(params.near_mm, 'near_mm') : undefined;
  const bxMin = scene.board.minXNm / 1e6;
  const byMin = scene.board.minYNm / 1e6;
  const bxMax = scene.board.maxXNm / 1e6;
  const byMax = scene.board.maxYNm / 1e6;

  let bboxMm: BboxMm;
  if (params.bbox_mm !== undefined) {
    bboxMm = parseBboxMm(params.bbox_mm, 'bbox_mm');
  } else if (nearMm) {
    const radius = posNum(params.radius_mm ?? 5.0, 'radius_mm');
    bboxMm = [
      r4(Math.max(bxMin + 0.5, nearMm[0] - radius)),
      r4(Math.max(byMin + 0.5, nearMm[1] - radius)),
      r4(Math.min(bxMax - 0.5, nearMm[0] + radius)),
      r4(Math.min(byMax - 0.5, nearMm[1] + radius)),
    ];
  } else {
    const inset = Math.max(0.5, 0.5 * viaDiam + 0.35);
    bboxMm = [
      r4(Math.min(bxMax, bxMin + inset)),
      r4(Math.min(byMax, byMin + inset)),
      r4(Math.max(bxMin, bxMax - inset)),
      r4(Math.max(byMin, byMax - inset)),
    ];
  }

  const obsIndex = new BoardObstacleIndex(scene, {
    protectedNets: opts.protectedNets,
    protectedPrimitiveIds: opts.protectedPrimitiveIds,
  });
  const res = obsIndex.findViaPockets({
    bboxMm,
    net,
    layers,
    diameterMm: viaDiam,
    holeMm: viaHole,
    clearanceMm: clr,
    strideMm,
    nearMm,
    findPairs,
    pairPitchMm,
    limit,
  });

  return {
    ok: true,
    net: net ?? null,
    bbox_mm: bboxMm,
    layers,
    rules: {
      via_diameter_mm: viaDiam,
      via_hole_mm: viaHole,
      clearance_mm: clr,
      stride_mm: strideMm,
      find_pairs: findPairs,
    },
    single_pockets: res.pockets,
    paired_pockets: res.pairPockets,
    summary: {
      scanned_count: res.scannedCount,
      single_count: res.pockets.length,
      pair_count: res.pairPockets.length,
      duration_ms: res.durationMs,
    },
  };
}

// ---------------------------------------------------------------------------
// 5. route.power_fanout — Short Compass Decoupling / Power / GND Fanout
// ---------------------------------------------------------------------------

export interface PowerFanoutResult {
  ok: boolean;
  patch: PcbPatch;
  placed: Array<{
    ref: string;
    pin: string;
    net: string;
    direction: string;
    layer: number;
    pad_mm: Pt2;
    via_mm: Pt2;
    stub_len_mm: number;
  }>;
  blocked: Array<{
    ref: string;
    pin: string;
    net: string;
    requested_direction: string;
    pad_mm: Pt2;
    reasons: Array<{ direction: string; via_mm: Pt2; reason: string }>;
  }>;
  summary: {
    requested_count: number;
    placed_count: number;
    blocked_count: number;
  };
  warnings: string[];
}

export function runPowerFanout(
  scene: Scene,
  params: Record<string, unknown>,
  opts: DraftingRulerOptions = {},
): PowerFanoutResult {
  const defVia = getDefaultViaSpec(scene, opts.constraints);
  const viaDiam = posNum(params.via_diameter_mm ?? params.via_od_mm ?? defVia.diameterMm, 'via_diameter_mm');
  const viaHole = posNum(params.via_hole_mm ?? params.via_drill_mm ?? defVia.holeMm, 'via_hole_mm');
  if (viaHole >= viaDiam - 0.05) {
    throw new Error(`via_hole_mm (${viaHole}) 必须小于 via_diameter_mm (${viaDiam})`);
  }
  const clr = finiteNum(params.clearance_mm, 0.15);
  const holeGapMm = finiteNum(params.hole_gap_mm ?? params.min_hole_gap_mm, 0.20);
  const defaultDirRaw = String(params.direction ?? 'auto_clear').trim().toUpperCase();
  if (defaultDirRaw !== 'AUTO_CLEAR' && !(defaultDirRaw in COMPASS_VECTORS)) {
    throw new Error(`direction 须为 auto_clear 或 ${COMPASS_ORDER.join('|')}，收到 "${defaultDirRaw}"`);
  }
  const defaultStubW =
    params.stub_width_mm !== undefined && Number.isFinite(Number(params.stub_width_mm))
      ? posNum(params.stub_width_mm, 'stub_width_mm')
      : undefined;
  const defaultOffsetMm =
    params.offset_mm !== undefined && Number.isFinite(Number(params.offset_mm))
      ? posNum(params.offset_mm, 'offset_mm')
      : undefined;
  const enforceSolderDam = params.enforce_solder_dam !== false;

  const netFilter =
    Array.isArray(params.nets) && params.nets.length > 0
      ? new Set((params.nets as unknown[]).map((n) => String(n ?? '').trim().toUpperCase()).filter(Boolean))
      : null;

  interface TargetPadSpec {
    part: Body;
    pin: Pin;
    dir: string;
    offsetMm?: number;
    stubWMm?: number;
  }
  const targets: TargetPadSpec[] = [];
  const seenKeys = new Set<string>();

  const pushTarget = (spec: TargetPadSpec) => {
    const k = `${normalizeRefKey(spec.part.ref)}.${String(spec.pin.number).toUpperCase()}`;
    if (seenKeys.has(k)) return;
    seenKeys.add(k);
    targets.push(spec);
  };

  if (Array.isArray(params.pads)) {
    for (const raw of params.pads) {
      if (typeof raw === 'string') {
        const resolved = resolvePadByRefPin(scene, raw);
        pushTarget({ part: resolved.part, pin: resolved.pin, dir: defaultDirRaw });
      } else if (raw && typeof raw === 'object') {
        const o = raw as Record<string, unknown>;
        const refPin =
          typeof o.pad === 'string'
            ? o.pad
            : `${String(o.ref ?? '').trim()}.${String(o.pin ?? '').trim()}`;
        const resolved = resolvePadByRefPin(scene, refPin);
        const dir = String(o.direction ?? o.dir ?? defaultDirRaw).trim().toUpperCase();
        if (dir !== 'AUTO_CLEAR' && !(dir in COMPASS_VECTORS)) {
          throw new Error(`pad ${refPin} 的 direction "${dir}" 非法`);
        }
        pushTarget({
          part: resolved.part,
          pin: resolved.pin,
          dir,
          offsetMm: o.offset_mm !== undefined ? posNum(o.offset_mm, 'pad.offset_mm') : undefined,
          stubWMm: o.stub_width_mm !== undefined ? posNum(o.stub_width_mm, 'pad.stub_width_mm') : undefined,
        });
      }
    }
  }

  if (Array.isArray(params.refs)) {
    for (const rawRef of params.refs) {
      const refStr = String(rawRef ?? '').trim();
      if (!refStr) continue;
      const part = resolvePartByRef(scene, refStr);
      if (!part) throw new Error(`route.power_fanout 未找到器件 "${refStr}"`);
      const pwrPins = part.pins.filter((pin) => {
        const n = (pin.net ?? '').trim();
        if (!n || NC_NET_RE.test(n)) return false;
        if (netFilter) return netFilter.has(n.toUpperCase());
        return isGndNetName(n) || POWER_OR_GND_NET_RE.test(n);
      });
      const chosenPins =
        pwrPins.length > 0
          ? pwrPins
          : part.pins.filter((pin) => {
              const n = (pin.net ?? '').trim();
              return Boolean(n && !NC_NET_RE.test(n) && (!netFilter || netFilter.has(n.toUpperCase())));
            });
      for (const pin of chosenPins) {
        pushTarget({ part, pin, dir: defaultDirRaw });
      }
    }
  }

  if (targets.length === 0) {
    throw new Error('route.power_fanout 必须提供至少一个有效的 refs[] 或 pads[]（如 ["C21.2"]）');
  }

  const obsIndex = new BoardObstacleIndex(scene, {
    protectedNets: opts.protectedNets,
    protectedPrimitiveIds: opts.protectedPrimitiveIds,
  });

  const addVias: PcbViaAddOp[] = [];
  const addTracks: PcbTrackAddOp[] = [];
  const placed: PowerFanoutResult['placed'] = [];
  const blocked: PowerFanoutResult['blocked'] = [];
  const warnings: string[] = [];

  for (const tgt of targets) {
    const net = (tgt.pin.net ?? '').trim();
    if (!net) {
      warnings.push(`跳过无网络焊盘 ${tgt.part.ref}.${tgt.pin.number}`);
      continue;
    }
    const lid = tgt.pin.layer === 2 ? 2 : tgt.part.layer === 2 ? 2 : 1;
    const px = r4(tgt.pin.xNm / 1e6);
    const py = r4(tgt.pin.yNm / 1e6);
    const padW = Math.max(0.1, (tgt.pin.bounds.maxXNm - tgt.pin.bounds.minXNm) / 1e6);
    const padH = Math.max(0.1, (tgt.pin.bounds.maxYNm - tgt.pin.bounds.minYNm) / 1e6);

    const rule = resolveNetRoutingRule(net, { constraints: opts.constraints });
    const stubW = tgt.stubWMm ?? defaultStubW ?? r3(Math.max(0.15, Math.min(0.35, rule.widthMm)));
    const offsetMm =
      tgt.offsetMm ??
      defaultOffsetMm ??
      r3(Math.max(0.65, 0.5 * Math.max(padW, padH) + 0.5 * viaDiam + Math.max(clr, 0.16) + 0.04));

    const tryDirs = tgt.dir === 'AUTO_CLEAR' ? [...COMPASS_ORDER] : [tgt.dir];
    let best: { dir: string; vx: number; vy: number; isCard: number; margin: number } | null = null;
    const reasons: Array<{ direction: string; via_mm: Pt2; reason: string }> = [];
    const ignorePads = new Set<string>([`${tgt.part.ref}.${tgt.pin.number}`]);

    for (const dname of tryDirs) {
      const [ux, uy] = COMPASS_VECTORS[dname];
      const vx = r4(px + ux * offsetMm);
      const vy = r4(py + uy * offsetMm);

      const vh = obsIndex.checkVia({
        xMm: vx,
        yMm: vy,
        diameterMm: viaDiam,
        holeMm: viaHole,
        net,
        clearanceMm: clr,
        holeGapMm,
        enforceSolderDam,
      });
      if (!vh.ok) {
        reasons.push({ direction: dname, via_mm: [vx, vy], reason: vh.hits[0]?.reason ?? 'via_blocked' });
        continue;
      }
      const sh = obsIndex.checkSegment({
        layer: lid,
        x1Mm: px,
        y1Mm: py,
        x2Mm: vx,
        y2Mm: vy,
        widthMm: stubW,
        net,
        clearanceMm: clr,
        ignorePadKeys: ignorePads,
      });
      if (!sh.ok) {
        reasons.push({ direction: dname, via_mm: [vx, vy], reason: sh.hits[0]?.reason ?? 'stub_blocked' });
        continue;
      }

      // Intra-batch clearance check
      let batchHit: string | null = null;
      const netU = net.toUpperCase();
      for (const pv of addVias) {
        const dc = Math.hypot(vx - pv.xMm, vy - pv.yMm);
        if (dc - 0.5 * (viaHole + pv.holeMm) < holeGapMm - 0.002) {
          batchHit = `batch_via_hole(${pv.net})`;
          break;
        }
        if (pv.net.toUpperCase() !== netU && dc - 0.5 * (viaDiam + pv.diameterMm) < clr - 0.002) {
          batchHit = `batch_via_via(${pv.net})`;
          break;
        }
        if (pv.net.toUpperCase() !== netU) {
          const g = segToPointDist(px, py, vx, vy, pv.xMm, pv.yMm) - 0.5 * stubW - 0.5 * pv.diameterMm;
          if (g < clr - 0.002) {
            batchHit = `batch_stub_via(${pv.net})`;
            break;
          }
        }
      }
      if (!batchHit) {
        for (const pt of addTracks) {
          if (pt.net.toUpperCase() === netU) continue;
          const a = pt.pointsMm[0];
          const b = pt.pointsMm[1];
          const gv = segToPointDist(a[0], a[1], b[0], b[1], vx, vy) - 0.5 * viaDiam - 0.5 * pt.widthMm;
          if (gv < clr - 0.002) {
            batchHit = `batch_via_stub(${pt.net})`;
            break;
          }
          if (pt.layer === lid) {
            const gt = segToSegDist(px, py, vx, vy, a[0], a[1], b[0], b[1]) - 0.5 * stubW - 0.5 * pt.widthMm;
            if (gt < clr - 0.002) {
              batchHit = `batch_stub_stub(${pt.net})`;
              break;
            }
          }
        }
      }
      if (batchHit) {
        reasons.push({ direction: dname, via_mm: [vx, vy], reason: batchHit });
        continue;
      }

      const margin = obsIndex.minSegmentClearance({
        layer: lid,
        x1Mm: px,
        y1Mm: py,
        x2Mm: vx,
        y2Mm: vy,
        widthMm: stubW,
        net,
      }).clearanceMm;
      const isCard = dname.length === 1 ? 1 : 0;
      if (!best || isCard > best.isCard || (isCard === best.isCard && margin > best.margin)) {
        best = { dir: dname, vx, vy, isCard, margin };
      }
      if (tgt.dir !== 'AUTO_CLEAR') break;
    }

    if (best) {
      addVias.push({ net, xMm: best.vx, yMm: best.vy, holeMm: viaHole, diameterMm: viaDiam });
      addTracks.push({
        net,
        layer: lid,
        widthMm: stubW,
        pointsMm: [
          [px, py],
          [best.vx, best.vy],
        ],
      });
      placed.push({
        ref: tgt.part.ref,
        pin: tgt.pin.number,
        net,
        direction: best.dir,
        layer: lid,
        pad_mm: [px, py],
        via_mm: [best.vx, best.vy],
        stub_len_mm: r3(Math.hypot(best.vx - px, best.vy - py)),
      });
    } else {
      blocked.push({
        ref: tgt.part.ref,
        pin: tgt.pin.number,
        net,
        requested_direction: tgt.dir,
        pad_mm: [px, py],
        reasons,
      });
    }
  }

  return {
    ok: blocked.length === 0,
    patch: {
      label: `power-fanout-${placed.length}-pads`,
      source: 'library_tool',
      addVias,
      addTracks,
    },
    placed,
    blocked,
    summary: {
      requested_count: targets.length,
      placed_count: placed.length,
      blocked_count: blocked.length,
    },
    warnings,
  };
}

// ---------------------------------------------------------------------------
// 6. analyze.bundle_inspect — Multi-Net Bus Planning Eye + 5mm Grid PNG
// ---------------------------------------------------------------------------

export interface BundleInspectResult {
  ok: true;
  analysis: {
    layer: number | null;
    bbox_mm: BboxMm;
    nets: string[];
    endpoints: Array<{
      net: string;
      pads: Array<{ ref: string; pin: string; ref_pin: string; x_mm: number; y_mm: number; layer: number }>;
    }>;
    recommended_net_order: string[];
    natural_crossing_count: number;
    current_input_order_crossings: number;
    recommended_pair_order: Array<{ pair: [string, string]; polarity_aligned: boolean }>;
    obstacles_summary: {
      foreign_pads_count: number;
      vias_count: number;
      same_layer_tracks_count: number;
      keepout_regions_count: number;
      board_holes_count: number;
      obstacles: Array<{ kind: string; label: string; layer: number; bbox_mm: BboxMm }>;
    };
  };
  previewPngBase64?: string;
}

const BUNDLE_PALETTE = ['#DC2626', '#2563EB', '#059669', '#D97706', '#7C3AED', '#0891B2', '#DB2777', '#4F46E5'];

async function renderBundleInspectPng(args: {
  scene: Scene;
  bboxMm: BboxMm;
  targetNets: string[];
  padsByNet: Map<string, Array<{ ref: string; pin: string; ref_pin: string; x_mm: number; y_mm: number; layer: number }>>;
  layerId: number | null;
  crossingCount: number;
  gridStepMm: number;
}): Promise<string | undefined> {
  try {
    const { createCanvas } = await import('@napi-rs/canvas');
    const [bx1, by1, bx2, by2] = args.bboxMm;
    const spanX = Math.max(2, bx2 - bx1);
    const spanY = Math.max(2, by2 - by1);
    const widthPx = 960;
    const plotLeft = 56;
    const plotTop = 48;
    const plotW = widthPx - plotLeft - 24;
    const plotH = 600;
    const legendH = 74;
    const heightPx = plotTop + plotH + legendH;

    const canvas = createCanvas(widthPx, heightPx);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#F8FAFC';
    ctx.fillRect(0, 0, widthPx, heightPx);

    ctx.fillStyle = '#0F172A';
    ctx.font = 'bold 14px sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(
      `Bundle Inspect | Nets: ${args.targetNets.length} | Layer: ${args.layerId ?? 'ALL'} | Natural Crossings: ${args.crossingCount} | Grid: ${args.gridStepMm}mm`,
      16,
      20,
    );

    const scale = Math.min((plotW - 16) / spanX, (plotH - 16) / spanY);
    const drawW = spanX * scale;
    const drawH = spanY * scale;
    const offX = plotLeft + (plotW - drawW) * 0.5;
    const offY = plotTop + (plotH - drawH) * 0.5;
    const toPxX = (x: number) => offX + (x - bx1) * scale;
    const toPxY = (y: number) => offY + (by2 - y) * scale;

    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(plotLeft, plotTop, plotW, plotH);

    // 5mm coordinate grid
    const step = Math.max(1, args.gridStepMm);
    ctx.save();
    ctx.strokeStyle = '#E2E8F0';
    ctx.lineWidth = 1;
    const gx0 = Math.ceil(bx1 / step) * step;
    for (let x = gx0, c = 0; x <= bx2 + 1e-6 && c < 80; x += step, c++) {
      const px = toPxX(x);
      ctx.beginPath();
      ctx.moveTo(px, plotTop);
      ctx.lineTo(px, plotTop + plotH);
      ctx.stroke();
      ctx.fillStyle = '#64748B';
      ctx.font = '10px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(`${r3(x)}`, px, plotTop - 8);
    }
    const gy0 = Math.ceil(by1 / step) * step;
    for (let y = gy0, c = 0; y <= by2 + 1e-6 && c < 80; y += step, c++) {
      const py = toPxY(y);
      ctx.beginPath();
      ctx.moveTo(plotLeft, py);
      ctx.lineTo(plotLeft + plotW, py);
      ctx.stroke();
      ctx.fillStyle = '#64748B';
      ctx.font = '10px sans-serif';
      ctx.textAlign = 'right';
      ctx.fillText(`${r3(y)}`, plotLeft - 6, py + 3);
    }
    ctx.restore();

    ctx.save();
    ctx.beginPath();
    ctx.rect(plotLeft, plotTop, plotW, plotH);
    ctx.clip();

    // Board outline
    ctx.strokeStyle = '#9333EA';
    ctx.lineWidth = 2;
    ctx.strokeRect(
      toPxX(args.scene.board.minXNm / 1e6),
      toPxY(args.scene.board.maxYNm / 1e6),
      ((args.scene.board.maxXNm - args.scene.board.minXNm) / 1e6) * scale,
      ((args.scene.board.maxYNm - args.scene.board.minYNm) / 1e6) * scale,
    );

    // Existing tracks (per-layer color/dash differentiation so inner layers never masquerade as L1!)
    for (const tr of args.scene.tracks ?? []) {
      if (args.layerId !== null && tr.layer !== args.layerId) continue;
      const lMeta = getCopperLayerMeta(tr.layer);
      ctx.save();
      ctx.strokeStyle = args.layerId !== null ? lMeta.color : lMeta.mutedColor;
      ctx.lineWidth = Math.max(1.2, (tr.widthNm / 1e6) * scale);
      if (args.layerId === null && lMeta.dash.length > 0) ctx.setLineDash(lMeta.dash);
      ctx.beginPath();
      ctx.moveTo(toPxX(tr.a.xNm / 1e6), toPxY(tr.a.yNm / 1e6));
      ctx.lineTo(toPxX(tr.b.xNm / 1e6), toPxY(tr.b.yNm / 1e6));
      ctx.stroke();
      ctx.restore();
    }

    // Component bodies
    for (const part of args.scene.parts) {
      const px = toPxX(part.bounds.minXNm / 1e6);
      const py = toPxY(part.bounds.maxYNm / 1e6);
      const pw = Math.max(3, ((part.bounds.maxXNm - part.bounds.minXNm) / 1e6) * scale);
      const ph = Math.max(3, ((part.bounds.maxYNm - part.bounds.minYNm) / 1e6) * scale);
      ctx.fillStyle = 'rgba(203,213,225,0.28)';
      ctx.strokeStyle = '#64748B';
      ctx.lineWidth = 1;
      ctx.fillRect(px, py, pw, ph);
      ctx.strokeRect(px, py, pw, ph);
    }

    // Target net ratlines + REF.PIN labels
    args.targetNets.forEach((net, idx) => {
      const color = BUNDLE_PALETTE[idx % BUNDLE_PALETTE.length];
      const pads = args.padsByNet.get(net) ?? [];
      if (pads.length >= 2) {
        ctx.save();
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.8;
        ctx.setLineDash([5, 4]);
        ctx.beginPath();
        for (let i = 0; i < pads.length; i++) {
          const px = toPxX(pads[i].x_mm);
          const py = toPxY(pads[i].y_mm);
          if (i === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.stroke();
        ctx.restore();
      }
      for (const pad of pads) {
        const px = toPxX(pad.x_mm);
        const py = toPxY(pad.y_mm);
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(px, py, 4.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.font = 'bold 10px sans-serif';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.lineWidth = 3;
        ctx.strokeStyle = '#FFFFFF';
        ctx.strokeText(pad.ref_pin, px + 6, py);
        ctx.fillStyle = '#0F172A';
        ctx.fillText(pad.ref_pin, px + 6, py);
      }
    });

    ctx.restore();
    ctx.strokeStyle = '#94A3B8';
    ctx.strokeRect(plotLeft, plotTop, plotW, plotH);

    // Legend
    ctx.fillStyle = '#334155';
    ctx.font = '11px sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(
      `Nets: ${args.targetNets.map((n, i) => `[${i + 1}] ${n}`).join('   ').slice(0, 140)}`,
      16,
      plotTop + plotH + 26,
    );

    return canvas.toBuffer('image/png').toString('base64');
  } catch {
    return undefined;
  }
}

export async function runBundleInspect(
  scene: Scene,
  params: Record<string, unknown>,
  _opts: DraftingRulerOptions = {},
): Promise<BundleInspectResult> {
  const pairsNorm: Array<[string, string]> = [];
  const targetNets: string[] = [];

  if (Array.isArray(params.pairs)) {
    for (const item of params.pairs) {
      let pn = '';
      let nn = '';
      if (Array.isArray(item) && item.length >= 2) {
        pn = String(item[0] ?? '').trim();
        nn = String(item[1] ?? '').trim();
      } else if (item && typeof item === 'object') {
        const o = item as Record<string, unknown>;
        pn = String(o.p_net ?? o.pos ?? '').trim();
        nn = String(o.n_net ?? o.neg ?? '').trim();
      }
      if (pn && nn) {
        pairsNorm.push([pn, nn]);
        if (!targetNets.includes(pn)) targetNets.push(pn);
        if (!targetNets.includes(nn)) targetNets.push(nn);
      }
    }
  }
  if (Array.isArray(params.nets)) {
    for (const n of params.nets) {
      const s = String(n ?? '').trim();
      if (s && !targetNets.includes(s)) targetNets.push(s);
    }
  }
  if (targetNets.length === 0) {
    throw new Error('analyze.bundle_inspect 必须提供非空 nets[] 或 pairs[]');
  }

  const rawLayer = params.render_layer ?? params.layer ?? params.layer_id;
  const parsedLayer = parseRenderLayerFilter(rawLayer);
  const layerId = parsedLayer !== null && isValidCopperLayer(parsedLayer) ? parsedLayer : null;

  const upperToReq = new Map<string, string>(targetNets.map((n) => [n.toUpperCase(), n]));
  const padsByNet = new Map<
    string,
    Array<{ ref: string; pin: string; ref_pin: string; x_mm: number; y_mm: number; layer: number }>
  >(targetNets.map((n) => [n, []]));
  const allPts: Pt2[] = [];

  for (const part of scene.parts) {
    for (const pin of part.pins) {
      const req = upperToReq.get((pin.net ?? '').trim().toUpperCase());
      if (!req) continue;
      const xMm = r3(pin.xNm / 1e6);
      const yMm = r3(pin.yNm / 1e6);
      padsByNet.get(req)!.push({
        ref: part.ref,
        pin: pin.number,
        ref_pin: `${part.ref}.${pin.number}`,
        x_mm: xMm,
        y_mm: yMm,
        layer: pin.layer,
      });
      allPts.push([xMm, yMm]);
    }
  }

  let bboxMm: BboxMm;
  if (params.bbox_mm !== undefined) {
    bboxMm = parseBboxMm(params.bbox_mm, 'bbox_mm');
  } else if (allPts.length > 0) {
    const margin = posNum(params.margin_mm ?? 4.0, 'margin_mm');
    const xs = allPts.map((p) => p[0]);
    const ys = allPts.map((p) => p[1]);
    bboxMm = [
      r3(Math.min(...xs) - margin),
      r3(Math.min(...ys) - margin),
      r3(Math.max(...xs) + margin),
      r3(Math.max(...ys) + margin),
    ];
  } else {
    bboxMm = [
      r3(scene.board.minXNm / 1e6),
      r3(scene.board.minYNm / 1e6),
      r3(scene.board.maxXNm / 1e6),
      r3(scene.board.maxYNm / 1e6),
    ];
  }

  // Partition endpoints into source vs dest
  const refCounts = new Map<string, number>();
  for (const n of targetNets) {
    for (const ep of padsByNet.get(n) ?? []) {
      refCounts.set(ep.ref, (refCounts.get(ep.ref) ?? 0) + 1);
    }
  }
  const topRefs = [...refCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 2).map(([r]) => r);
  type Ep = { ref: string; pin: string; ref_pin: string; x_mm: number; y_mm: number; layer: number };
  const srcEps = new Map<string, Ep>();
  const dstEps = new Map<string, Ep>();

  if (topRefs.length === 2) {
    let [rA, rB] = topRefs;
    const pA = resolvePartByRef(scene, rA);
    const pB = resolvePartByRef(scene, rB);
    if (pA && pB && (pB.xNm < pA.xNm || (pB.xNm === pA.xNm && pB.yNm < pA.yNm))) {
      [rA, rB] = [rB, rA];
    }
    for (const n of targetNets) {
      const list = padsByNet.get(n) ?? [];
      const ea = list.find((e) => e.ref === rA);
      const eb = list.find((e) => e.ref === rB);
      if (ea && eb) {
        srcEps.set(n, ea);
        dstEps.set(n, eb);
      }
    }
  }
  const domX = bboxMm[2] - bboxMm[0] >= bboxMm[3] - bboxMm[1];
  for (const n of targetNets) {
    if (srcEps.has(n) && dstEps.has(n)) continue;
    const list = (padsByNet.get(n) ?? []).slice();
    if (list.length >= 2) {
      list.sort((a, b) => (domX ? a.x_mm - b.x_mm || a.y_mm - b.y_mm : a.y_mm - b.y_mm || a.x_mm - b.x_mm));
      srcEps.set(n, list[0]);
      dstEps.set(n, list[list.length - 1]);
    }
  }

  const commonNets = targetNets.filter((n) => srcEps.has(n) && dstEps.has(n));
  let recommendedNetOrder = [...targetNets];
  let naturalCrossings = 0;
  let inputCrossings = 0;
  let travelHoriz = domX;

  if (commonNets.length >= 2) {
    const scx = commonNets.reduce((s, n) => s + srcEps.get(n)!.x_mm, 0) / commonNets.length;
    const scy = commonNets.reduce((s, n) => s + srcEps.get(n)!.y_mm, 0) / commonNets.length;
    const dcx = commonNets.reduce((s, n) => s + dstEps.get(n)!.x_mm, 0) / commonNets.length;
    const dcy = commonNets.reduce((s, n) => s + dstEps.get(n)!.y_mm, 0) / commonNets.length;
    travelHoriz = Math.abs(dcx - scx) >= Math.abs(dcy - scy);
    const cmpEdge = (a: Ep, b: Ep) =>
      travelHoriz ? a.y_mm - b.y_mm || a.x_mm - b.x_mm : a.x_mm - b.x_mm || a.y_mm - b.y_mm;
    const srcSorted = commonNets.slice().sort((a, b) => cmpEdge(srcEps.get(a)!, srcEps.get(b)!));
    const dstSorted = commonNets.slice().sort((a, b) => cmpEdge(dstEps.get(a)!, dstEps.get(b)!));
    const dstRank = new Map<string, number>(dstSorted.map((n, i) => [n, i]));
    naturalCrossings = countInversions(srcSorted.map((n) => dstRank.get(n)!));
    inputCrossings = countInversions(commonNets.map((n) => dstRank.get(n)!));
    const extras = targetNets.filter((n) => !srcSorted.includes(n));
    recommendedNetOrder = [...srcSorted, ...extras];
  }

  const recommendedPairOrder: Array<{ pair: [string, string]; polarity_aligned: boolean }> = [];
  if (pairsNorm.length > 0) {
    const pairScore = (pr: [string, string]) => {
      const sa = srcEps.get(pr[0]);
      const sb = srcEps.get(pr[1]);
      if (!sa || !sb) return 0;
      return travelHoriz ? 0.5 * (sa.y_mm + sb.y_mm) : 0.5 * (sa.x_mm + sb.x_mm);
    };
    for (const pr of pairsNorm.slice().sort((a, b) => pairScore(a) - pairScore(b))) {
      const sa = srcEps.get(pr[0]);
      const sb = srcEps.get(pr[1]);
      const da = dstEps.get(pr[0]);
      const db = dstEps.get(pr[1]);
      let aligned = true;
      if (sa && sb && da && db) {
        aligned = travelHoriz
          ? (sa.y_mm - sb.y_mm) * (da.y_mm - db.y_mm) >= 0
          : (sa.x_mm - sb.x_mm) * (da.x_mm - db.x_mm) >= 0;
      }
      recommendedPairOrder.push({ pair: pr, polarity_aligned: aligned });
    }
  }

  // Obstacles inside bbox
  const targetU = new Set(targetNets.map((n) => n.toUpperCase()));
  const [bx1, by1, bx2, by2] = bboxMm;
  let foreignPadsCount = 0;
  let viasCount = 0;
  let sameLayerTracksCount = 0;
  let keepoutRegionsCount = 0;
  const obstacles: Array<{ kind: string; label: string; layer: number; bbox_mm: BboxMm }> = [];

  for (const part of scene.parts) {
    for (const pin of part.pins) {
      if (targetU.has((pin.net ?? '').trim().toUpperCase())) continue;
      if (layerId !== null && pin.layer !== layerId && pin.layer !== 12 && pin.layer !== 3) continue;
      const px = pin.xNm / 1e6;
      const py = pin.yNm / 1e6;
      if (px >= bx1 && px <= bx2 && py >= by1 && py <= by2) {
        foreignPadsCount++;
        if (obstacles.length < 40) {
          obstacles.push({
            kind: 'pad',
            label: `${part.ref}.${pin.number}(${pin.net || 'NC'})`,
            layer: pin.layer,
            bbox_mm: [
              r3(pin.bounds.minXNm / 1e6),
              r3(pin.bounds.minYNm / 1e6),
              r3(pin.bounds.maxXNm / 1e6),
              r3(pin.bounds.maxYNm / 1e6),
            ],
          });
        }
      }
    }
  }

  for (const v of extractSceneViasMm(scene)) {
    if (targetU.has(v.net.toUpperCase())) continue;
    if (v.xMm >= bx1 && v.xMm <= bx2 && v.yMm >= by1 && v.yMm <= by2) {
      viasCount++;
      if (obstacles.length < 50) {
        const vr = 0.5 * v.diameterMm;
        obstacles.push({
          kind: 'via',
          label: `VIA(${v.net || 'NC'})`,
          layer: 12,
          bbox_mm: [r3(v.xMm - vr), r3(v.yMm - vr), r3(v.xMm + vr), r3(v.yMm + vr)],
        });
      }
    }
  }

  for (const tr of scene.tracks ?? []) {
    if (targetU.has((tr.net ?? '').trim().toUpperCase())) continue;
    if (layerId !== null && tr.layer !== layerId) continue;
    const x1 = tr.a.xNm / 1e6;
    const y1 = tr.a.yNm / 1e6;
    const x2 = tr.b.xNm / 1e6;
    const y2 = tr.b.yNm / 1e6;
    if (Math.max(x1, x2) < bx1 || Math.min(x1, x2) > bx2 || Math.max(y1, y2) < by1 || Math.min(y1, y2) > by2) continue;
    sameLayerTracksCount++;
  }

  for (const obs of scene.obstacles ?? []) {
    if (obs.type !== 'Region') continue;
    if (layerId !== null && obs.layer !== layerId && obs.layer !== 12) continue;
    const obb: BboxMm = [
      r3(obs.bounds.minXNm / 1e6),
      r3(obs.bounds.minYNm / 1e6),
      r3(obs.bounds.maxXNm / 1e6),
      r3(obs.bounds.maxYNm / 1e6),
    ];
    if (obb[2] < bx1 || obb[0] > bx2 || obb[3] < by1 || obb[1] > by2) continue;
    keepoutRegionsCount++;
    if (obstacles.length < 60) {
      obstacles.push({ kind: 'region', label: obs.id, layer: obs.layer, bbox_mm: obb });
    }
  }

  let boardHolesCount = 0;
  for (const hole of scene.boardHoles ?? []) {
    if (hole.length < 3) continue;
    const xs = hole.map((p) => p.xNm / 1e6);
    const ys = hole.map((p) => p.yNm / 1e6);
    const hbb: BboxMm = [r3(Math.min(...xs)), r3(Math.min(...ys)), r3(Math.max(...xs)), r3(Math.max(...ys))];
    if (hbb[2] < bx1 || hbb[0] > bx2 || hbb[3] < by1 || hbb[1] > by2) continue;
    boardHolesCount++;
    if (obstacles.length < 70) {
      obstacles.push({ kind: 'hole', label: `board_hole_${boardHolesCount}`, layer: 12, bbox_mm: hbb });
    }
  }

  const previewPngBase64 =
    params.render_png === true
      ? await renderBundleInspectPng({
          scene,
          bboxMm,
          targetNets,
          padsByNet,
          layerId,
          crossingCount: naturalCrossings,
          gridStepMm: posNum(params.grid_step_mm ?? 5.0, 'grid_step_mm'),
        })
      : undefined;

  return {
    ok: true,
    analysis: {
      layer: layerId,
      bbox_mm: bboxMm,
      nets: targetNets,
      endpoints: targetNets.map((n) => ({ net: n, pads: padsByNet.get(n) ?? [] })),
      recommended_net_order: recommendedNetOrder,
      natural_crossing_count: naturalCrossings,
      current_input_order_crossings: inputCrossings,
      recommended_pair_order: recommendedPairOrder,
      obstacles_summary: {
        foreign_pads_count: foreignPadsCount,
        vias_count: viasCount,
        same_layer_tracks_count: sameLayerTracksCount,
        keepout_regions_count: keepoutRegionsCount,
        board_holes_count: boardHolesCount,
        obstacles,
      },
    },
    ...(previewPngBase64 ? { previewPngBase64 } : {}),
  };
}

// ---------------------------------------------------------------------------
// 7. route.bus_river — Concentric 45° Parallel Bus Ribbon
// ---------------------------------------------------------------------------

function expand90degChamfers(centerline: ReadonlyArray<Pt2>, chamferMm: number): Pt2[] {
  const n = centerline.length;
  if (n <= 2 || chamferMm <= 0) return centerline.slice();
  const out: Pt2[] = [centerline[0]];
  for (let i = 1; i < n - 1; i++) {
    const a = out[out.length - 1];
    const b = centerline[i];
    const c = centerline[i + 1];
    const [u1x, u1y, l1] = unitVec(a, b);
    const [u2x, u2y, l2] = unitVec(b, c);
    if (l1 <= 1e-6 || l2 <= 1e-6) continue;
    const dot = u1x * u2x + u1y * u2y;
    if (Math.abs(dot) < 0.25) {
      const d = Math.min(chamferMm, l1 * 0.35, l2 * 0.35);
      if (d >= 0.05) {
        const p1: Pt2 = [r4(b[0] - u1x * d), r4(b[1] - u1y * d)];
        const p2: Pt2 = [r4(b[0] + u2x * d), r4(b[1] + u2y * d)];
        if (dist2d(out[out.length - 1], p1) > 0.002) out.push(p1);
        if (dist2d(out[out.length - 1], p2) > 0.002) out.push(p2);
        continue;
      }
    }
    if (dist2d(out[out.length - 1], b) > 0.002) out.push(b);
  }
  const last = centerline[n - 1];
  if (dist2d(out[out.length - 1], last) > 0.002) out.push(last);
  return out;
}

function offsetPolyline(pts: ReadonlyArray<Pt2>, offset: number, warnings: string[]): Pt2[] {
  const n = pts.length;
  if (n < 2) return pts.slice();
  const normals: Pt2[] = [];
  for (let i = 0; i + 1 < n; i++) {
    const [ux, uy] = unitVec(pts[i], pts[i + 1]);
    normals.push([-uy, ux]);
  }
  const out: Pt2[] = [[r4(pts[0][0] + offset * normals[0][0]), r4(pts[0][1] + offset * normals[0][1])]];
  for (let i = 1; i < n - 1; i++) {
    const [n0x, n0y] = normals[i - 1];
    const [n1x, n1y] = normals[i];
    const denom = 1 + (n0x * n1x + n0y * n1y);
    if (denom < 0.15) {
      warnings.push(`中心线拐点 ${i} 角度过尖，已自动截平`);
      out.push(
        [r4(pts[i][0] + offset * n0x), r4(pts[i][1] + offset * n0y)],
        [r4(pts[i][0] + offset * n1x), r4(pts[i][1] + offset * n1y)],
      );
      continue;
    }
    const mx = (n0x + n1x) / denom;
    const my = (n0y + n1y) / denom;
    out.push([r4(pts[i][0] + offset * mx), r4(pts[i][1] + offset * my)]);
  }
  const nl = normals[normals.length - 1];
  out.push([r4(pts[n - 1][0] + offset * nl[0]), r4(pts[n - 1][1] + offset * nl[1])]);
  return out;
}

function buildMultiLaneFan(
  padPts: ReadonlyArray<Pt2>,
  railVs: ReadonlyArray<number>,
  origin: Pt2,
  tx: number,
  ty: number,
  nx: number,
  ny: number,
  limitUs: ReadonlyArray<number>,
  warnings: string[],
  sideLabel: string,
): Pt2[][] {
  const nLanes = padPts.length;
  if (nLanes === 0) return [];
  const toLocal = (pt: Pt2): [number, number] => {
    const dx = pt[0] - origin[0];
    const dy = pt[1] - origin[1];
    return [dx * tx + dy * ty, dx * nx + dy * ny];
  };
  const toWorld = (u: number, v: number): Pt2 => [
    r4(origin[0] + u * tx + v * nx),
    r4(origin[1] + u * ty + v * ny),
  ];

  const uPads: number[] = [];
  const vPads: number[] = [];
  const dvs: number[] = [];
  const uJoins: number[] = [];
  for (let k = 0; k < nLanes; k++) {
    const [uk, vk] = toLocal(padPts[k]);
    const dv = railVs[k] - vk;
    uPads.push(uk);
    vPads.push(vk);
    dvs.push(dv);
    uJoins.push(uk + Math.abs(dv));
  }

  const order = Array.from({ length: nLanes }, (_, i) => i).sort((a, b) => railVs[a] - railVs[b]);
  for (let pos = nLanes - 2; pos >= 0; pos--) {
    const lo = order[pos];
    const hi = order[pos + 1];
    const sep = Math.max(0, railVs[hi] - railVs[lo]);
    const stagger = (SQRT2 - 1) * sep;
    if (dvs[lo] > 0.01 && dvs[hi] > 0.01) {
      uJoins[lo] = Math.max(uJoins[lo], uJoins[hi] + stagger);
    } else if (dvs[lo] > 0.01 && dvs[hi] <= 0.01 && uPads[hi] < uJoins[lo]) {
      uJoins[lo] = Math.max(uJoins[lo], uPads[lo] + Math.abs(dvs[lo]));
    }
  }
  for (let pos = 0; pos < nLanes - 1; pos++) {
    const lo = order[pos];
    const hi = order[pos + 1];
    const sep = Math.max(0, railVs[hi] - railVs[lo]);
    const stagger = (SQRT2 - 1) * sep;
    if (dvs[lo] < -0.01 && dvs[hi] < -0.01) {
      uJoins[hi] = Math.max(uJoins[hi], uJoins[lo] + stagger);
    }
  }

  for (let k = 0; k < nLanes; k++) {
    const lim = limitUs[k] - 0.025;
    if (uJoins[k] > lim) {
      warnings.push(`${sideLabel} 通道 ${k} 扇入汇合点 (${uJoins[k].toFixed(2)}mm) 超过首段长度，已钳位`);
      uJoins[k] = lim;
    }
  }

  const fans: Pt2[][] = [];
  for (let k = 0; k < nLanes; k++) {
    const u0 = uPads[k];
    const v0 = vPads[k];
    const vt = railVs[k];
    const uj = uJoins[k];
    const dv = vt - v0;
    const ptsL: Array<[number, number]> = [[u0, v0]];
    if (Math.abs(dv) <= 0.002) {
      if (Math.abs(uj - u0) > 0.002) ptsL.push([uj, vt]);
    } else {
      const uBend = uj - Math.abs(dv);
      if (uBend > u0 + 0.002) {
        ptsL.push([uBend, v0], [uj, vt]);
      } else {
        ptsL.push([uj, vt]);
      }
    }
    fans.push(dedupPolyline(ptsL.map(([u, v]) => toWorld(u, v))));
  }
  return fans;
}

export interface BusRiverResult {
  ok: boolean;
  patch: PcbPatch;
  layer: number;
  track_width_mm: number;
  gap_mm: number;
  pitch_mm: number;
  nets: string[];
  net_metrics: Array<{
    net: string;
    length_mm: number;
    segment_count: number;
    all_45deg: boolean;
  }>;
  collisions: Array<{ net: string; segment_index: number; hit: ObstacleHit }>;
  summary: {
    net_count: number;
    min_length_mm: number;
    max_length_mm: number;
    max_skew_mm: number;
    min_lane_gap_mm: number;
    collision_count: number;
    all_45deg: boolean;
  };
  warnings: string[];
}

export function runBusRiver(
  scene: Scene,
  params: Record<string, unknown>,
  opts: DraftingRulerOptions = {},
): BusRiverResult {
  const rawNets = params.nets;
  if (!Array.isArray(rawNets) || rawNets.length === 0) {
    throw new Error('route.bus_river 必须提供非空有序 nets[] 列表');
  }
  const nets = rawNets.map((n) => String(n ?? '').trim());
  if (nets.some((n) => !n) || new Set(nets.map((n) => n.toUpperCase())).size !== nets.length) {
    throw new Error('route.bus_river nets[] 必须为互不重复的非空网络名');
  }
  const rawWps = params.waypoints_mm ?? params.waypoints;
  if (!Array.isArray(rawWps) || rawWps.length < 2) {
    throw new Error('route.bus_river 必须提供至少 2 个 waypoints_mm 折点');
  }
  const waypoints = dedupPolyline(rawWps.map((p, idx) => parsePt2(p, `waypoints_mm[${idx}]`)));
  if (waypoints.length < 2) {
    throw new Error('route.bus_river waypoints_mm 去重后不足 2 个有效点');
  }

  const layer = Number(params.layer ?? params.layer_id ?? 1);
  if (!isValidCopperLayer(layer)) {
    throw new Error(`route.bus_river 非法铜层 layer=${layer}`);
  }
  const trackWidthMm = posNum(params.track_width_mm ?? params.width_mm ?? 0.15, 'track_width_mm');
  const gapMm = posNum(params.gap_mm ?? 0.15, 'gap_mm');
  const clearanceMm = finiteNum(params.clearance_mm, gapMm);
  const lanePitch = trackWidthMm + gapMm;
  const nLanes = nets.length;
  const warnings: string[] = [];

  const resolveEndpointItem = (val: unknown, label: string): Pt2 => {
    if (typeof val === 'string') {
      const p = resolvePadByRefPin(scene, val);
      return [p.xMm, p.yMm];
    }
    return parsePt2(val, label);
  };

  const findNearestNetPad = (net: string, anchor: Pt2): Pt2 | null => {
    let best: Pt2 | null = null;
    let bestD = Infinity;
    const nu = net.toUpperCase();
    for (const part of scene.parts) {
      for (const pin of part.pins) {
        if ((pin.net ?? '').trim().toUpperCase() !== nu) continue;
        const pt: Pt2 = [r4(pin.xNm / 1e6), r4(pin.yNm / 1e6)];
        const d = dist2d(pt, anchor);
        if (d < bestD) {
          bestD = d;
          best = pt;
        }
      }
    }
    return best;
  };

  const resolveEndpoints = (key: 'starts' | 'ends', autoFlag: boolean, anchor: Pt2): Pt2[] | null => {
    const raw = params[key];
    if (raw !== undefined && raw !== null) {
      if (Array.isArray(raw)) {
        if (raw.length !== nLanes) throw new Error(`bus_river ${key} 长度 (${raw.length}) 必须与 nets (${nLanes}) 一致`);
        return raw.map((v, i) => resolveEndpointItem(v, `${key}[${i}]`));
      }
      if (typeof raw === 'object') {
        const rec = raw as Record<string, unknown>;
        return nets.map((n) => {
          if (!(n in rec)) throw new Error(`bus_river ${key} 缺少网络 "${n}"`);
          return resolveEndpointItem(rec[n], `${key}[${n}]`);
        });
      }
      throw new Error(`bus_river ${key} 须为数组或 { net: "REF.PIN" | [x,y] } 映射`);
    }
    if (!autoFlag) return null;
    const found: Pt2[] = [];
    for (const n of nets) {
      const p = findNearestNetPad(n, anchor);
      if (!p) return null;
      found.push(p);
    }
    return found;
  };

  const starts = resolveEndpoints('starts', params.auto_fanin === true, waypoints[0]);
  const ends = resolveEndpoints('ends', params.auto_fanout === true, waypoints[waypoints.length - 1]);

  const wBus = (nLanes - 1) * lanePitch;
  const minConcentricCh = (wBus * (SQRT2 - 1) + Math.max(0.35, lanePitch * 1.5)) / SQRT2;
  const chamfer90 =
    params.chamfer_90_mm !== undefined
      ? finiteNum(params.chamfer_90_mm, minConcentricCh)
      : r4(Math.max(lanePitch * 1.5, minConcentricCh));
  const clExp = expand90degChamfers(waypoints, chamfer90);

  const [t0x, t0y] = unitVec(clExp[0], clExp[1]);
  const n0x = -t0y;
  const n0y = t0x;
  const orderMode = String(params.lane_order_side ?? 'auto').trim().toLowerCase();
  let dirSign = 1;
  if (orderMode === 'left_to_right') dirSign = -1;
  else if (orderMode === 'right_to_left') dirSign = 1;
  else if (nLanes >= 2) {
    const midI = 0.5 * (nLanes - 1);
    let corr = 0;
    if (starts) {
      for (let i = 0; i < nLanes; i++) {
        corr += (i - midI) * ((starts[i][0] - clExp[0][0]) * n0x + (starts[i][1] - clExp[0][1]) * n0y);
      }
    } else if (ends) {
      const [tex, tey] = unitVec(clExp[clExp.length - 2], clExp[clExp.length - 1]);
      const nex = -tey;
      const ney = tex;
      for (let i = 0; i < nLanes; i++) {
        corr +=
          (i - midI) * ((ends[i][0] - clExp[clExp.length - 1][0]) * nex + (ends[i][1] - clExp[clExp.length - 1][1]) * ney);
      }
    }
    dirSign = corr < 0 ? -1 : 1;
  }

  const laneOffsets = nets.map((_, k) => r4(dirSign * (k - 0.5 * (nLanes - 1)) * lanePitch));
  const trunks = laneOffsets.map((off) => offsetPolyline(clExp, off, warnings));

  const prefixes: Pt2[][] = nets.map(() => []);
  if (starts) {
    const stLims = trunks.map((tr) => (tr[1][0] - clExp[0][0]) * t0x + (tr[1][1] - clExp[0][1]) * t0y);
    const sFans = buildMultiLaneFan(starts, laneOffsets, clExp[0], t0x, t0y, n0x, n0y, stLims, warnings, 'Start');
    for (let k = 0; k < nLanes; k++) {
      prefixes[k] = sFans[k];
      trunks[k] = [sFans[k][sFans[k].length - 1], ...trunks[k].slice(1)];
    }
  }

  const suffixes: Pt2[][] = nets.map(() => []);
  if (ends) {
    const [enTx, enTy] = unitVec(clExp[clExp.length - 1], clExp[clExp.length - 2]);
    const enNx = -enTy;
    const enNy = enTx;
    const revOffsets = laneOffsets.map((v) => -v);
    const enLims = trunks.map(
      (tr) =>
        (tr[tr.length - 2][0] - clExp[clExp.length - 1][0]) * enTx +
        (tr[tr.length - 2][1] - clExp[clExp.length - 1][1]) * enTy,
    );
    const eFans = buildMultiLaneFan(ends, revOffsets, clExp[clExp.length - 1], enTx, enTy, enNx, enNy, enLims, warnings, 'End');
    for (let k = 0; k < nLanes; k++) {
      trunks[k][trunks[k].length - 1] = eFans[k][eFans[k].length - 1];
      suffixes[k] = eFans[k].slice(0, -1).reverse();
    }
  }

  const lanePolylines = nets.map((_, k) =>
    collapseCollinear([...(prefixes[k].length ? prefixes[k].slice(0, -1) : []), ...trunks[k], ...suffixes[k]]),
  );

  const obsIndex = new BoardObstacleIndex(scene, {
    protectedNets: opts.protectedNets,
    protectedPrimitiveIds: opts.protectedPrimitiveIds,
  });
  const collisions: Array<{ net: string; segment_index: number; hit: ObstacleHit }> = [];
  for (let k = 0; k < nLanes; k++) {
    const pts = lanePolylines[k];
    for (let i = 0; i + 1 < pts.length; i++) {
      const chk = obsIndex.checkSegment({
        layer,
        x1Mm: pts[i][0],
        y1Mm: pts[i][1],
        x2Mm: pts[i + 1][0],
        y2Mm: pts[i + 1][1],
        widthMm: trackWidthMm,
        net: nets[k],
        clearanceMm,
      });
      if (!chk.ok && chk.hits[0]) {
        collisions.push({ net: nets[k], segment_index: i, hit: chk.hits[0] });
      }
    }
  }

  let minLaneGap = Infinity;
  for (let i = 0; i < nLanes; i++) {
    for (let j = i + 1; j < nLanes; j++) {
      const g = polylinesMinEdgeGap(lanePolylines[i], lanePolylines[j], trackWidthMm);
      if (g < minLaneGap) minLaneGap = g;
      if (g < Math.min(gapMm, clearanceMm) - 0.005) {
        collisions.push({
          net: nets[i],
          segment_index: 0,
          hit: {
            kind: 'track',
            net: nets[j],
            layer,
            xMm: lanePolylines[i][0][0],
            yMm: lanePolylines[i][0][1],
            gapMm: g,
            requiredMm: Math.min(gapMm, clearanceMm),
            reason: `总线内线间净距不足：${nets[i]} 与 ${nets[j]} 实测 ${g.toFixed(3)}mm < ${Math.min(gapMm, clearanceMm).toFixed(3)}mm`,
          },
        });
      }
    }
  }

  const addTracks: PcbTrackAddOp[] = nets.map((net, k) => ({
    net,
    layer,
    widthMm: trackWidthMm,
    pointsMm: lanePolylines[k],
  }));

  const lengths = lanePolylines.map((lp) => r3(polylineLength(lp)));
  const minLen = lengths.length ? Math.min(...lengths) : 0;
  const maxLen = lengths.length ? Math.max(...lengths) : 0;
  const netMetrics = nets.map((net, k) => ({
    net,
    length_mm: lengths[k],
    segment_count: Math.max(0, lanePolylines[k].length - 1),
    all_45deg: isPolylineOctilinear(lanePolylines[k]),
  }));

  return {
    ok: collisions.length === 0,
    patch: {
      label: `bus-river-${nLanes}-lanes-L${layer}`,
      source: 'library_tool',
      addTracks,
    },
    layer,
    track_width_mm: trackWidthMm,
    gap_mm: gapMm,
    pitch_mm: r4(lanePitch),
    nets,
    net_metrics: netMetrics,
    collisions,
    summary: {
      net_count: nLanes,
      min_length_mm: minLen,
      max_length_mm: maxLen,
      max_skew_mm: r3(maxLen - minLen),
      min_lane_gap_mm: Number.isFinite(minLaneGap) ? r3(minLaneGap) : gapMm,
      collision_count: collisions.length,
      all_45deg: netMetrics.every((m) => m.all_45deg),
    },
    warnings,
  };
}

// ---------------------------------------------------------------------------
// 8. route.prune_redundant — Union-Find Connectivity-Preserving Pruner
// ---------------------------------------------------------------------------

export interface PruneRedundantResult {
  ok: true;
  patch: PcbPatch;
  per_net: Array<{
    net: string;
    pad_clusters: number;
    removed_tracks: number;
    removed_vias: number;
    saved_track_length_mm: number;
    remove_track_ids: string[];
    remove_via_ids: string[];
  }>;
  protected_nets: {
    explicit_protected: string[];
    diff_pairs: string[];
    crystals: string[];
    power_gnd: string[];
  };
  summary: {
    nets_inspected: number;
    nets_pruned: number;
    skipped_unrouted_nets: number;
    removed_tracks: number;
    removed_vias: number;
    saved_track_length_mm: number;
    connectivity_invariant_verified: true;
  };
  warnings: string[];
}

export function runPruneRedundant(
  scene: Scene,
  params: Record<string, unknown>,
  opts: DraftingRulerOptions = {},
): PruneRedundantResult {
  const explicitNets =
    Array.isArray(params.nets) && params.nets.length > 0
      ? [...new Set((params.nets as unknown[]).map((n) => String(n ?? '').trim()).filter(Boolean))]
      : null;
  const excludeNets = new Set(
    (Array.isArray(params.exclude_nets) ? (params.exclude_nets as unknown[]) : [])
      .map((n) => String(n ?? '').trim().toUpperCase())
      .filter(Boolean),
  );
  const protectedNetsSet = new Set<string>([
    ...[...(opts.protectedNets ?? [])].map((n) => n.trim().toUpperCase()),
    ...(Array.isArray(params.protected_nets) ? (params.protected_nets as unknown[]).map((n) => String(n ?? '').trim().toUpperCase()) : []),
  ].filter(Boolean));
  const protectedIdsSet = new Set<string>([
    ...(opts.protectedPrimitiveIds ?? []),
    ...(Array.isArray(params.protected_primitive_ids) ? (params.protected_primitive_ids as unknown[]).map((s) => String(s ?? '').trim()) : []),
  ].filter(Boolean));

  const protectDiff = params.protect_diff_pairs !== false;
  const protectXtal = params.protect_crystals !== false;
  const protectPwr = params.protect_power_gnd !== false;
  const pruneTracks = params.prune_tracks !== false;
  const pruneVias = params.prune_vias !== false;
  const onlyCompleteNets =
    typeof params.only_complete_nets === 'boolean' ? params.only_complete_nets : explicitNets === null;
  const minTrackLenMm = finiteNum(params.min_track_len_mm, 0);

  const obsIndex = new BoardObstacleIndex(scene, {
    protectedNets: protectedNetsSet,
    protectedPrimitiveIds: protectedIdsSet,
  });
  const diffNets = protectDiff ? detectDiffNets(scene) : new Set<string>();
  const xtalNets = protectXtal ? detectCrystalNets(scene) : new Set<string>();

  const padsByNet = new Map<string, Array<{ layer: number; xMm: number; yMm: number; bbox: BboxMm }>>();
  const fpViasByNet = new Map<string, Array<{ xMm: number; yMm: number; rMm: number }>>();
  for (const part of scene.parts) {
    for (const pin of part.pins) {
      const n = (pin.net ?? '').trim();
      if (!n) continue;
      const arr = padsByNet.get(n) ?? [];
      arr.push({
        layer: pin.layer,
        xMm: pin.xNm / 1e6,
        yMm: pin.yNm / 1e6,
        bbox: [pin.bounds.minXNm / 1e6, pin.bounds.minYNm / 1e6, pin.bounds.maxXNm / 1e6, pin.bounds.maxYNm / 1e6],
      });
      padsByNet.set(n, arr);
    }
    for (const h of part.holes ?? []) {
      if (h.kind !== 'via' || !h.net?.trim()) continue;
      const n = h.net.trim();
      const arr = fpViasByNet.get(n) ?? [];
      arr.push({
        xMm: (h.bounds.minXNm + h.bounds.maxXNm) * 0.5e-6,
        yMm: (h.bounds.minYNm + h.bounds.maxYNm) * 0.5e-6,
        rMm: Math.max(0.15, (h.bounds.maxXNm - h.bounds.minXNm) * 0.5e-6),
      });
      fpViasByNet.set(n, arr);
    }
  }

  const tracksByNet = new Map<string, SceneTrack[]>();
  for (const tr of scene.tracks ?? []) {
    const n = (tr.net ?? '').trim();
    if (!n) continue;
    const arr = tracksByNet.get(n) ?? [];
    arr.push(tr);
    tracksByNet.set(n, arr);
  }
  const viasByNet = new Map<string, NormalizedVia[]>();
  for (const v of extractSceneViasMm(scene)) {
    if (!v.net) continue;
    const arr = viasByNet.get(v.net) ?? [];
    arr.push(v);
    viasByNet.set(v.net, arr);
  }
  const poursByNet = new Map<string, Array<{ id: string; layer: number; bbox: BboxMm }>>();
  for (const pr of extractScenePoursMm(scene)) {
    if (!pr.net) continue;
    const arr = poursByNet.get(pr.net) ?? [];
    arr.push({ id: pr.id, layer: pr.layer, bbox: pr.bbox });
    poursByNet.set(pr.net, arr);
  }

  const allRoutedNets = [...new Set([...tracksByNet.keys(), ...viasByNet.keys()])].sort();
  const candidateNets = explicitNets ?? allRoutedNets;

  const protectedExplicitList: string[] = [];
  const protectedDiffList: string[] = [];
  const protectedXtalList: string[] = [];
  const protectedPwrList: string[] = [];
  const deleteTrackIds: string[] = [];
  const deleteViaIds: string[] = [];
  const perNet: PruneRedundantResult['per_net'] = [];
  let totalSavedLen = 0;
  let netsInspected = 0;
  let skippedUnrouted = 0;

  for (const net of candidateNets) {
    const nu = net.toUpperCase();
    if (excludeNets.has(nu)) continue;
    if (protectedNetsSet.has(nu) || obsIndex.isProtectedNet(net)) {
      protectedExplicitList.push(net);
      continue;
    }
    if (protectDiff && diffNets.has(net)) {
      protectedDiffList.push(net);
      continue;
    }
    if (protectXtal && xtalNets.has(net)) {
      protectedXtalList.push(net);
      continue;
    }
    if (protectPwr && explicitNets === null && (isGndNetName(net) || POWER_OR_GND_NET_RE.test(net))) {
      protectedPwrList.push(net);
      continue;
    }

    const pads = padsByNet.get(net) ?? [];
    const tracks = tracksByNet.get(net) ?? [];
    const vias = viasByNet.get(net) ?? [];
    const fpVias = fpViasByNet.get(net) ?? [];
    const pours = poursByNet.get(net) ?? [];
    if (pads.length < 2 || (tracks.length === 0 && vias.length === 0)) continue;

    netsInspected++;
    const nP = pads.length;
    const nT = tracks.length;
    const nV = vias.length;
    const nFv = fpVias.length;
    const nPr = pours.length;
    const offT = nP;
    const offV = offT + nT;
    const offFv = offV + nV;
    const offPr = offFv + nFv;
    const nNodes = offPr + nPr;

    const staticEdges: Array<[number, number]> = [];
    for (let i = 0; i < nP; i++) {
      for (let j = i + 1; j < nP; j++) {
        const pi = pads[i];
        const pj = pads[j];
        if (
          (pi.layer === pj.layer || pi.layer === 12 || pi.layer === 3 || pj.layer === 12 || pj.layer === 3) &&
          boxSignedGap(pi.bbox, pj.bbox) <= 0.02
        ) {
          staticEdges.push([i, j]);
        }
      }
      for (let m = 0; m < nPr; m++) {
        const pr = pours[m];
        if (
          (pads[i].layer === pr.layer || pads[i].layer === 12 || pads[i].layer === 3) &&
          boxSignedGap(pads[i].bbox, pr.bbox) <= 0.02
        ) {
          staticEdges.push([i, offPr + m]);
        }
      }
    }
    for (let k = 0; k < nFv; k++) {
      const fv = fpVias[k];
      for (let i = 0; i < nP; i++) {
        if (pointToBoxDist(fv.xMm, fv.yMm, pads[i].bbox) <= Math.max(fv.rMm, 0.08)) {
          staticEdges.push([offFv + k, i]);
        }
      }
      for (let m = 0; m < nPr; m++) {
        if (pointToBoxDist(fv.xMm, fv.yMm, pours[m].bbox) <= 0.05) {
          staticEdges.push([offFv + k, offPr + m]);
        }
      }
    }

    const tStatic: Array<Array<[number, number]>> = Array.from({ length: nT }, () => []);
    const tToT: number[][] = Array.from({ length: nT }, () => []);
    const tToV: number[][] = Array.from({ length: nT }, () => []);
    const vStatic: Array<Array<[number, number]>> = Array.from({ length: nV }, () => []);
    const vToV: number[][] = Array.from({ length: nV }, () => []);
    const vPours: number[][] = Array.from({ length: nV }, () => []);

    const trGeom = tracks.map((tr) => ({
      x1: tr.a.xNm / 1e6,
      y1: tr.a.yNm / 1e6,
      x2: tr.b.xNm / 1e6,
      y2: tr.b.yNm / 1e6,
      layer: tr.layer,
      len: Math.hypot(tr.b.xNm - tr.a.xNm, tr.b.yNm - tr.a.yNm) / 1e6,
    }));

    for (let ti = 0; ti < nT; ti++) {
      const tg = trGeom[ti];
      const tNode = offT + ti;
      for (let i = 0; i < nP; i++) {
        const p = pads[i];
        if (p.layer !== tg.layer && p.layer !== 12 && p.layer !== 3) continue;
        if (segToBoxDist(tg.x1, tg.y1, tg.x2, tg.y2, p.bbox) <= 0.015) {
          tStatic[ti].push([tNode, i]);
        }
      }
      for (let k = 0; k < nFv; k++) {
        const fv = fpVias[k];
        if (segToPointDist(tg.x1, tg.y1, tg.x2, tg.y2, fv.xMm, fv.yMm) <= Math.max(fv.rMm, 0.08)) {
          tStatic[ti].push([tNode, offFv + k]);
        }
      }
      for (let m = 0; m < nPr; m++) {
        if (pours[m].layer === tg.layer && segToBoxDist(tg.x1, tg.y1, tg.x2, tg.y2, pours[m].bbox) <= 0.02) {
          tStatic[ti].push([tNode, offPr + m]);
        }
      }
      for (let tj = ti + 1; tj < nT; tj++) {
        const tg2 = trGeom[tj];
        if (tg2.layer !== tg.layer) continue;
        const epDist = Math.min(
          segToPointDist(tg2.x1, tg2.y1, tg2.x2, tg2.y2, tg.x1, tg.y1),
          segToPointDist(tg2.x1, tg2.y1, tg2.x2, tg2.y2, tg.x2, tg.y2),
          segToPointDist(tg.x1, tg.y1, tg.x2, tg.y2, tg2.x1, tg2.y1),
          segToPointDist(tg.x1, tg.y1, tg.x2, tg.y2, tg2.x2, tg2.y2),
        );
        if (epDist <= 0.02) {
          tToT[ti].push(tj);
          tToT[tj].push(ti);
        }
      }
    }

    for (let vi = 0; vi < nV; vi++) {
      const v = vias[vi];
      const vNode = offV + vi;
      const vCore = Math.max(0.5 * v.holeMm, 0.08);
      for (let i = 0; i < nP; i++) {
        if (pointToBoxDist(v.xMm, v.yMm, pads[i].bbox) <= vCore) {
          vStatic[vi].push([vNode, i]);
        }
      }
      for (let k = 0; k < nFv; k++) {
        if (Math.hypot(v.xMm - fpVias[k].xMm, v.yMm - fpVias[k].yMm) <= vCore + fpVias[k].rMm) {
          vStatic[vi].push([vNode, offFv + k]);
        }
      }
      for (let m = 0; m < nPr; m++) {
        if (pointToBoxDist(v.xMm, v.yMm, pours[m].bbox) <= 0.02) {
          vStatic[vi].push([vNode, offPr + m]);
          vPours[vi].push(m);
        }
      }
      for (let ti = 0; ti < nT; ti++) {
        const tg = trGeom[ti];
        if (segToPointDist(tg.x1, tg.y1, tg.x2, tg.y2, v.xMm, v.yMm) <= vCore) {
          tToV[ti].push(vi);
        }
      }
      for (let vj = vi + 1; vj < nV; vj++) {
        const v2 = vias[vj];
        if (Math.hypot(v.xMm - v2.xMm, v.yMm - v2.yMm) <= vCore + Math.max(0.5 * v2.holeMm, 0.08)) {
          vToV[vi].push(vj);
          vToV[vj].push(vi);
        }
      }
    }

    const evalPartition = (actT: Set<number>, actV: Set<number>): string => {
      const parent = Array.from({ length: nNodes }, (_, i) => i);
      const find = (a: number): number => {
        while (parent[a] !== a) {
          parent[a] = parent[parent[a]];
          a = parent[a];
        }
        return a;
      };
      const union = (a: number, b: number) => {
        const ra = find(a);
        const rb = find(b);
        if (ra !== rb) {
          if (ra < rb) parent[rb] = ra;
          else parent[ra] = rb;
        }
      };
      for (const [u, v] of staticEdges) union(u, v);
      for (const ti of actT) {
        for (const [u, v] of tStatic[ti]) union(u, v);
        for (const tj of tToT[ti]) if (tj > ti && actT.has(tj)) union(offT + ti, offT + tj);
        for (const vi of tToV[ti]) if (actV.has(vi)) union(offT + ti, offV + vi);
      }
      for (const vi of actV) {
        for (const [u, v] of vStatic[vi]) union(u, v);
        for (const vj of vToV[vi]) if (vj > vi && actV.has(vj)) union(offV + vi, offV + vj);
      }
      const groups = new Map<number, number[]>();
      for (let pi = 0; pi < nP; pi++) {
        const r = find(pi);
        const arr = groups.get(r) ?? [];
        arr.push(pi);
        groups.set(r, arr);
      }
      return [...groups.values()]
        .map((g) => g.sort((a, b) => a - b).join(','))
        .sort()
        .join('|');
    };

    const actT = new Set<number>(Array.from({ length: nT }, (_, i) => i));
    const actV = new Set<number>(Array.from({ length: nV }, (_, i) => i));
    const baselineSig = evalPartition(actT, actV);
    const padClusters = baselineSig ? baselineSig.split('|').length : 0;
    if (onlyCompleteNets && padClusters > 1) {
      skippedUnrouted++;
      continue;
    }

    const netRmT: string[] = [];
    const netRmV: string[] = [];
    let netSavedLen = 0;

    const pourViaCounts = new Array<number>(nPr).fill(0);
    for (const vi of actV) {
      for (const m of vPours[vi]) pourViaCounts[m]++;
    }

    const isProtectedPrim = (id: string) => protectedIdsSet.has(id) || obsIndex.isProtectedPrimitiveId(id);

    if (pruneTracks) {
      // Pass 1: Maximal unbranched degree-2 detour chains (longest first)
      const vtxMap = new Map<string, number[]>();
      for (let ti = 0; ti < nT; ti++) {
        if (isProtectedPrim(tracks[ti].id)) continue;
        const tg = trGeom[ti];
        const k1 = `${tg.layer}:${Math.round(tg.x1 * 100)},${Math.round(tg.y1 * 100)}`;
        const k2 = `${tg.layer}:${Math.round(tg.x2 * 100)},${Math.round(tg.y2 * 100)}`;
        const a1 = vtxMap.get(k1) ?? [];
        a1.push(ti);
        vtxMap.set(k1, a1);
        if (k2 !== k1) {
          const a2 = vtxMap.get(k2) ?? [];
          a2.push(ti);
          vtxMap.set(k2, a2);
        }
      }

      const isPureBend = (lid: number, vx: number, vy: number): boolean => {
        for (const p of pads) {
          if ((p.layer === lid || p.layer === 12 || p.layer === 3) && pointToBoxDist(vx, vy, p.bbox) <= 0.06) {
            return false;
          }
        }
        for (const v of vias) {
          if (Math.hypot(vx - v.xMm, vy - v.yMm) <= 0.5 * v.diameterMm + 0.06) return false;
        }
        for (const fv of fpVias) {
          if (Math.hypot(vx - fv.xMm, vy - fv.yMm) <= fv.rMm + 0.06) return false;
        }
        return true;
      };

      const chParent = Array.from({ length: nT }, (_, i) => i);
      const chFind = (a: number): number => {
        while (chParent[a] !== a) {
          chParent[a] = chParent[chParent[a]];
          a = chParent[a];
        }
        return a;
      };

      for (const [k, list] of vtxMap.entries()) {
        if (list.length !== 2) continue;
        const [lidStr, xyStr] = k.split(':');
        const [rx, ry] = xyStr.split(',').map(Number);
        if (isPureBend(Number(lidStr), rx / 100, ry / 100)) {
          const ra = chFind(list[0]);
          const rb = chFind(list[1]);
          if (ra !== rb) chParent[rb] = ra;
        }
      }

      const chainMap = new Map<number, number[]>();
      for (let ti = 0; ti < nT; ti++) {
        if (isProtectedPrim(tracks[ti].id)) continue;
        const r = chFind(ti);
        const arr = chainMap.get(r) ?? [];
        arr.push(ti);
        chainMap.set(r, arr);
      }
      const chains = [...chainMap.values()]
        .filter((ch) => ch.length >= 2)
        .sort(
          (a, b) =>
            b.reduce((s, i) => s + trGeom[i].len, 0) - a.reduce((s, i) => s + trGeom[i].len, 0) || b.length - a.length,
        );

      for (const ch of chains) {
        if (!ch.every((i) => actT.has(i))) continue;
        if (minTrackLenMm > 0 && ch.some((i) => trGeom[i].len < minTrackLenMm)) continue;
        for (const i of ch) actT.delete(i);
        if (evalPartition(actT, actV) === baselineSig) {
          for (const i of ch) {
            netRmT.push(tracks[i].id);
            netSavedLen += trGeom[i].len;
          }
        } else {
          for (const i of ch) actT.add(i);
        }
      }

      // Pass 2: Individual tracks descending length
      const order = [...actT].sort((a, b) => trGeom[b].len - trGeom[a].len || tracks[b].id.localeCompare(tracks[a].id));
      for (const ti of order) {
        if (isProtectedPrim(tracks[ti].id)) continue;
        if (trGeom[ti].len < minTrackLenMm) continue;
        actT.delete(ti);
        if (evalPartition(actT, actV) === baselineSig) {
          netRmT.push(tracks[ti].id);
          netSavedLen += trGeom[ti].len;
        } else {
          actT.add(ti);
        }
      }
    }

    if (pruneVias) {
      for (let vi = 0; vi < nV; vi++) {
        if (isProtectedPrim(vias[vi].id)) continue;
        if (vPours[vi].some((m) => pourViaCounts[m] <= 1)) continue;
        actV.delete(vi);
        if (evalPartition(actT, actV) === baselineSig) {
          netRmV.push(vias[vi].id);
          for (const m of vPours[vi]) pourViaCounts[m]--;
        } else {
          actV.add(vi);
        }
      }
    }

    if (netRmT.length > 0 || netRmV.length > 0) {
      deleteTrackIds.push(...netRmT);
      deleteViaIds.push(...netRmV);
      totalSavedLen += netSavedLen;
      perNet.push({
        net,
        pad_clusters: padClusters,
        removed_tracks: netRmT.length,
        removed_vias: netRmV.length,
        saved_track_length_mm: r3(netSavedLen),
        remove_track_ids: netRmT,
        remove_via_ids: netRmV,
      });
    }
  }

  perNet.sort((a, b) => b.saved_track_length_mm - a.saved_track_length_mm || b.removed_vias - a.removed_vias);

  return {
    ok: true,
    patch: {
      label: `prune-redundant-${deleteTrackIds.length}t-${deleteViaIds.length}v`,
      source: 'library_tool',
      deleteTrackIds,
      deleteViaIds,
    },
    per_net: perNet,
    protected_nets: {
      explicit_protected: protectedExplicitList.sort(),
      diff_pairs: protectedDiffList.sort(),
      crystals: protectedXtalList.sort(),
      power_gnd: protectedPwrList.sort(),
    },
    summary: {
      nets_inspected: netsInspected,
      nets_pruned: perNet.length,
      skipped_unrouted_nets: skippedUnrouted,
      removed_tracks: deleteTrackIds.length,
      removed_vias: deleteViaIds.length,
      saved_track_length_mm: r3(totalSavedLen),
      connectivity_invariant_verified: true,
    },
    warnings: [],
  };
}

// ---------------------------------------------------------------------------
// 9. route.gloss_45 — Anchor-Locked 45° Geometric Smoother & Acute Cleaner
// ---------------------------------------------------------------------------

function octilinearChordCandidates(a: Pt2, b: Pt2): Pt2[][] {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const adx = Math.abs(dx);
  const ady = Math.abs(dy);
  if (adx <= 0.002 || ady <= 0.002 || Math.abs(adx - ady) <= 0.002) return [[a, b]];
  const d = Math.min(adx, ady);
  const sx = dx > 0 ? 1 : -1;
  const sy = dy > 0 ? 1 : -1;
  const m1: Pt2 = [r4(a[0] + sx * d), r4(a[1] + sy * d)];
  const m2: Pt2 = [r4(b[0] - sx * d), r4(b[1] - sy * d)];
  return [
    [a, m1, b],
    [a, m2, b],
  ];
}

function chainHasSelfHit(pts: ReadonlyArray<Pt2>, widthMm: number): boolean {
  const n = pts.length - 1;
  for (let i = 0; i < n; i++) {
    for (let j = i + 2; j < n; j++) {
      if (segToSegDist(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], pts[j][0], pts[j][1], pts[j + 1][0], pts[j + 1][1]) < widthMm * 0.5) {
        return true;
      }
    }
  }
  return false;
}

export interface Gloss45Result {
  ok: true;
  patch: PcbPatch;
  per_net: Array<{
    net: string;
    layer: number;
    segments_before: number;
    segments_after: number;
    modified: boolean;
  }>;
  summary: {
    groups_checked: number;
    chains_modified: number;
    segments_before: number;
    segments_after: number;
    segments_reduced: number;
    staircases_collapsed: number;
    acute_angles_fixed: number;
    length_before_mm: number;
    length_after_mm: number;
  };
  warnings: string[];
}

export function runGloss45(
  scene: Scene,
  params: Record<string, unknown>,
  opts: DraftingRulerOptions = {},
): Gloss45Result {
  const targetNetsU =
    Array.isArray(params.nets) && params.nets.length > 0
      ? new Set((params.nets as unknown[]).map((n) => String(n ?? '').trim().toUpperCase()).filter(Boolean))
      : null;
  const targetLayers =
    Array.isArray(params.layers) && params.layers.length > 0
      ? new Set((params.layers as unknown[]).map(Number).filter(isValidCopperLayer))
      : null;

  const protectedNetsSet = new Set<string>([
    ...[...(opts.protectedNets ?? [])].map((n) => n.trim().toUpperCase()),
    ...(Array.isArray(params.protected_nets) ? (params.protected_nets as unknown[]).map((n) => String(n ?? '').trim().toUpperCase()) : []),
  ].filter(Boolean));
  const protectedIdsSet = new Set<string>([
    ...(opts.protectedPrimitiveIds ?? []),
    ...(Array.isArray(params.protected_primitive_ids) ? (params.protected_primitive_ids as unknown[]).map((s) => String(s ?? '').trim()) : []),
  ].filter(Boolean));

  const clr = finiteNum(params.clearance_mm, 0.15);
  const stairMaxMm = posNum(params.staircase_max_seg_mm ?? 0.25, 'staircase_max_seg_mm');
  const acuteAngleLimitDeg = Math.max(60, Math.min(89, finiteNum(params.acute_angle_deg, 89)));

  const obsIndex = new BoardObstacleIndex(scene, {
    protectedNets: protectedNetsSet,
    protectedPrimitiveIds: protectedIdsSet,
  });

  const groups = new Map<string, { net: string; layer: number; tracks: SceneTrack[] }>();
  for (const tr of scene.tracks ?? []) {
    const net = (tr.net ?? '').trim();
    if (!net) continue;
    const nu = net.toUpperCase();
    if (protectedNetsSet.has(nu) || protectedIdsSet.has(tr.id) || obsIndex.isProtectedNet(net) || obsIndex.isProtectedPrimitiveId(tr.id)) {
      continue;
    }
    if (targetNetsU) {
      if (!targetNetsU.has(nu)) continue;
    } else if (params.all_signal !== false && (isGndNetName(net) || POWER_OR_GND_NET_RE.test(net))) {
      continue;
    }
    if (targetLayers && !targetLayers.has(tr.layer)) continue;
    const gk = `${nu}::${tr.layer}`;
    const g = groups.get(gk) ?? { net, layer: tr.layer, tracks: [] };
    g.tracks.push(tr);
    groups.set(gk, g);
  }

  const padsByNetU = new Map<string, Array<{ layer: number; bbox: BboxMm }>>();
  for (const part of scene.parts) {
    for (const pin of part.pins) {
      const nu = (pin.net ?? '').trim().toUpperCase();
      if (!nu) continue;
      const arr = padsByNetU.get(nu) ?? [];
      arr.push({
        layer: pin.layer,
        bbox: [pin.bounds.minXNm / 1e6, pin.bounds.minYNm / 1e6, pin.bounds.maxXNm / 1e6, pin.bounds.maxYNm / 1e6],
      });
      padsByNetU.set(nu, arr);
    }
  }
  const viasByNetU = new Map<string, NormalizedVia[]>();
  for (const v of extractSceneViasMm(scene)) {
    const nu = v.net.toUpperCase();
    if (!nu) continue;
    const arr = viasByNetU.get(nu) ?? [];
    arr.push(v);
    viasByNetU.set(nu, arr);
  }

  const vkey = (x: number, y: number): string => `${Math.round(x * 200)},${Math.round(y * 200)}`;
  const deleteTrackIds: string[] = [];
  const addTracks: PcbTrackAddOp[] = [];
  const perNet: Gloss45Result['per_net'] = [];
  let segsBefore = 0;
  let segsAfter = 0;
  let lenBefore = 0;
  let lenAfter = 0;
  let staircasesCollapsed = 0;
  let acuteAnglesFixed = 0;

  for (const group of groups.values()) {
    const { net, layer, tracks: tlist } = group;
    const nu = net.toUpperCase();
    const npads = (padsByNetU.get(nu) ?? []).filter((p) => p.layer === layer || p.layer === 12 || p.layer === 3);
    const nvias = viasByNetU.get(nu) ?? [];

    const adj = new Map<string, number[]>();
    const vcoords = new Map<string, Pt2>();
    for (let ti = 0; ti < tlist.length; ti++) {
      const tr = tlist[ti];
      const p1: Pt2 = [r4(tr.a.xNm / 1e6), r4(tr.a.yNm / 1e6)];
      const p2: Pt2 = [r4(tr.b.xNm / 1e6), r4(tr.b.yNm / 1e6)];
      const k1 = vkey(p1[0], p1[1]);
      const k2 = vkey(p2[0], p2[1]);
      vcoords.set(k1, p1);
      vcoords.set(k2, p2);
      const a1 = adj.get(k1) ?? [];
      a1.push(ti);
      adj.set(k1, a1);
      const a2 = adj.get(k2) ?? [];
      a2.push(ti);
      adj.set(k2, a2);
    }

    const isPinned = (vk: string): boolean => {
      const inc = adj.get(vk) ?? [];
      if (inc.length !== 2) return true; // endpoints & T-junctions ALWAYS pinned!
      if (Math.abs(tlist[inc[0]].widthNm - tlist[inc[1]].widthNm) > 2000) return true;
      const [px, py] = vcoords.get(vk)!;
      for (const p of npads) {
        if (pointToBoxDist(px, py, p.bbox) <= 0.05) return true;
      }
      for (const v of nvias) {
        if (Math.hypot(px - v.xMm, py - v.yMm) <= 0.5 * v.diameterMm + 0.05) return true;
      }
      return false;
    };

    const pinned = new Set<string>([...adj.keys()].filter(isPinned));
    const visited = new Set<number>();
    const chains: Array<{ pts: Pt2[]; tids: string[]; widthMm: number }> = [];

    for (const startVk of [...pinned].sort()) {
      for (const firstTi of adj.get(startVk) ?? []) {
        if (visited.has(firstTi)) continue;
        const pts: Pt2[] = [vcoords.get(startVk)!];
        const tids: string[] = [];
        let curVk = startVk;
        let curTi = firstTi;
        const widthMm = r4(tlist[firstTi].widthNm / 1e6);
        while (true) {
          visited.add(curTi);
          const tr = tlist[curTi];
          tids.push(tr.id);
          const k1 = vkey(tr.a.xNm / 1e6, tr.a.yNm / 1e6);
          const k2 = vkey(tr.b.xNm / 1e6, tr.b.yNm / 1e6);
          const nxtVk = curVk === k1 ? k2 : k1;
          pts.push(vcoords.get(nxtVk)!);
          if (pinned.has(nxtVk)) break;
          const nextCand = (adj.get(nxtVk) ?? []).find((ti) => !visited.has(ti));
          if (nextCand === undefined) break;
          curVk = nxtVk;
          curTi = nextCand;
        }
        chains.push({ pts, tids, widthMm });
      }
    }

    let netSb = 0;
    let netSa = 0;
    let netChanged = false;

    for (const chObj of chains) {
      const { pts: origPts, tids: origTids, widthMm } = chObj;
      const nOrig = Math.max(0, origPts.length - 1);
      segsBefore += nOrig;
      netSb += nOrig;
      lenBefore += polylineLength(origPts);

      const bestValidChord = (ptsCur: ReadonlyArray<Pt2>, iStart: number, jEnd: number): Pt2[] | null => {
        const cands = octilinearChordCandidates(ptsCur[iStart], ptsCur[jEnd]);
        let best: { ch: Pt2[]; segs: number; minClr: number } | null = null;
        for (const ch of cands) {
          let ok = true;
          let minC = 999;
          for (let s = 0; s + 1 < ch.length; s++) {
            if (dist2d(ch[s], ch[s + 1]) < 0.002) continue;
            const hit = obsIndex.checkSegment({
              layer,
              x1Mm: ch[s][0],
              y1Mm: ch[s][1],
              x2Mm: ch[s + 1][0],
              y2Mm: ch[s + 1][1],
              widthMm,
              net,
              clearanceMm: clr,
            });
            if (!hit.ok) {
              ok = false;
              break;
            }
            const mc = obsIndex.minSegmentClearance({
              layer,
              x1Mm: ch[s][0],
              y1Mm: ch[s][1],
              x2Mm: ch[s + 1][0],
              y2Mm: ch[s + 1][1],
              widthMm,
              net,
            }).clearanceMm;
            if (mc < minC) minC = mc;
          }
          if (!ok) continue;
          const trial = collapseCollinear([...ptsCur.slice(0, iStart), ...ch, ...ptsCur.slice(jEnd + 1)]);
          if (chainHasSelfHit(trial, widthMm)) continue;
          if (!best || ch.length < best.segs || (ch.length === best.segs && minC > best.minClr)) {
            best = { ch, segs: ch.length, minClr: minC };
          }
        }
        return best ? best.ch : null;
      };

      // Pass 1: Collinear collapse
      let ptsWork = collapseCollinear(origPts);

      // Pass 2: Collapse <0.25mm staircase / zigzag runs
      let changedPass = true;
      for (let guard = 0; changedPass && guard < 16 && ptsWork.length > 2; guard++) {
        changedPass = false;
        const m = ptsWork.length;
        const slens = Array.from({ length: m - 1 }, (_, k) => dist2d(ptsWork[k], ptsWork[k + 1]));
        for (let i = 0; i < m - 2; i++) {
          if (slens[i] < stairMaxMm || (slens[i] < stairMaxMm * 1.5 && slens[i + 1] < stairMaxMm * 1.5)) {
            let jLim = i + 2;
            while (jLim < m - 1 && (slens[jLim - 1] < stairMaxMm * 1.5 || slens[jLim] < stairMaxMm)) jLim++;
            let replaced = false;
            for (let j = Math.min(jLim, m - 1); j >= i + 2; j--) {
              const ch = bestValidChord(ptsWork, i, j);
              if (ch && ch.length - 1 < j - i) {
                ptsWork = collapseCollinear([...ptsWork.slice(0, i), ...ch, ...ptsWork.slice(j + 1)]);
                staircasesCollapsed++;
                changedPass = true;
                replaced = true;
                break;
              }
            }
            if (replaced) break;
          }
        }
      }

      // Pass 3a: Fix sharp acute corners (< 60°) FIRST so spikes collapse directly before touching adjacent corners
      for (let guard = 0; guard < 12 && ptsWork.length >= 3; guard++) {
        let improved = false;
        for (let k = 1; k < ptsWork.length - 1; k++) {
          const a = ptsWork[k - 1];
          const b = ptsWork[k];
          const c = ptsWork[k + 1];
          const l1 = dist2d(a, b);
          const l2 = dist2d(b, c);
          if (l1 <= 1e-6 || l2 <= 1e-6) continue;
          const dot = ((a[0] - b[0]) * (c[0] - b[0]) + (a[1] - b[1]) * (c[1] - b[1])) / (l1 * l2);
          const ang = (Math.acos(Math.max(-1, Math.min(1, dot))) * 180) / Math.PI;
          if (ang < 60) {
            const ch = bestValidChord(ptsWork, k - 1, k + 1);
            if (ch) {
              const trial = collapseCollinear([...ptsWork.slice(0, k - 1), ...ch, ...ptsWork.slice(k + 2)]);
              const sameAsCur =
                trial.length === ptsWork.length &&
                trial.every((p, idx) => dist2d(p, ptsWork[idx]) < 0.002);
              if (!sameAsCur) {
                acuteAnglesFixed++;
                ptsWork = trial;
                improved = true;
                break;
              }
            }
          }
        }
        if (!improved) break;
      }

      // Pass 3b: Fix remaining sharp (< acuteAngleLimitDeg) corners, tiny jitter (< 0.15mm), and off-45° bends
      for (let guard = 0; guard < 12 && ptsWork.length >= 3; guard++) {
        let improved = false;
        for (let k = 1; k < ptsWork.length - 1; k++) {
          const a = ptsWork[k - 1];
          const b = ptsWork[k];
          const c = ptsWork[k + 1];
          const l1 = dist2d(a, b);
          const l2 = dist2d(b, c);
          let ang = 180;
          if (l1 > 1e-6 && l2 > 1e-6) {
            const dot = ((a[0] - b[0]) * (c[0] - b[0]) + (a[1] - b[1]) * (c[1] - b[1])) / (l1 * l2);
            ang = (Math.acos(Math.max(-1, Math.min(1, dot))) * 180) / Math.PI;
          }
          const isAcute = ang < acuteAngleLimitDeg;
          const isJitter = Math.min(l1, l2) < 0.15;
          const isOff45 =
            (l1 > 0.3 && !isOctilinearSeg(a, b, 2.0)) || (l2 > 0.3 && !isOctilinearSeg(b, c, 2.0));
          if (isAcute || isJitter || isOff45) {
            const ch = bestValidChord(ptsWork, k - 1, k + 1);
            if (ch) {
              const trial = collapseCollinear([...ptsWork.slice(0, k - 1), ...ch, ...ptsWork.slice(k + 2)]);
              const sameAsCur =
                trial.length === ptsWork.length &&
                trial.every((p, idx) => dist2d(p, ptsWork[idx]) < 0.002);
              if (!sameAsCur && (trial.length < ptsWork.length || isAcute || isOff45)) {
                if (ang < 60) acuteAnglesFixed++;
                ptsWork = trial;
                improved = true;
                break;
              }
            }
          }
        }
        if (!improved) break;
      }

      const nNew = Math.max(0, ptsWork.length - 1);
      segsAfter += nNew;
      netSa += nNew;
      lenAfter += polylineLength(ptsWork);

      const modified =
        ptsWork.length !== origPts.length || ptsWork.some((p, idx) => dist2d(p, origPts[idx]) > 0.003);
      if (modified) {
        netChanged = true;
        deleteTrackIds.push(...origTids);
        addTracks.push({ net, layer, widthMm, pointsMm: ptsWork });
      }
    }

    perNet.push({
      net,
      layer,
      segments_before: netSb,
      segments_after: netSa,
      modified: netChanged,
    });
  }

  return {
    ok: true,
    patch: {
      label: `gloss-45-${addTracks.length}-chains`,
      source: 'library_tool',
      deleteTrackIds,
      addTracks,
    },
    per_net: perNet,
    summary: {
      groups_checked: groups.size,
      chains_modified: addTracks.length,
      segments_before: segsBefore,
      segments_after: segsAfter,
      segments_reduced: segsBefore - segsAfter,
      staircases_collapsed: staircasesCollapsed,
      acute_angles_fixed: acuteAnglesFixed,
      length_before_mm: r3(lenBefore),
      length_after_mm: r3(lenAfter),
    },
    warnings: [],
  };
}

// ---------------------------------------------------------------------------
// 10. route.edit_explicit — Declarative Surgical Editor + Guarded Outer GND Pour
// ---------------------------------------------------------------------------

function mapProhibitTypesToRuleNumbers(prohibitTypes?: ReadonlyArray<string>, ruleTypes?: ReadonlyArray<number>): number[] {
  if (Array.isArray(ruleTypes) && ruleTypes.length > 0) {
    return [...new Set(ruleTypes.map(Number).filter((n) => Number.isInteger(n) && n >= 1))];
  }
  if (!Array.isArray(prohibitTypes) || prohibitTypes.length === 0) {
    return [6, 7, 8]; // PROHIBIT COPPER / POUR (NO_FILLS, NO_POURS, NO_INNER_ELECTRICAL_LAYERS)
  }
  const out = new Set<number>();
  for (const raw of prohibitTypes) {
    const t = String(raw ?? '').trim().toUpperCase();
    if (t === 'COMPONENT' || t === 'COMPONENTS' || t === 'NO_COMPONENTS') out.add(2);
    else if (t === 'TRACK' || t === 'WIRE' || t === 'WIRES' || t === 'NO_WIRES') out.add(5);
    else if (t === 'VIA' || t === 'VIAS') {
      out.add(5);
      out.add(6);
      out.add(7);
    } else if (t === 'FILL' || t === 'FILLS' || t === 'NO_FILLS') out.add(6);
    else if (t === 'POUR' || t === 'POURS' || t === 'NO_POURS') out.add(7);
    else if (t === 'INNER' || t === 'PLANE' || t === 'NO_INNER_ELECTRICAL_LAYERS') out.add(8);
    else if (t === 'COPPER') {
      out.add(6);
      out.add(7);
      out.add(8);
    } else if (t === 'ALL') {
      out.add(2);
      out.add(5);
      out.add(6);
      out.add(7);
      out.add(8);
    }
  }
  return out.size > 0 ? [...out].sort((a, b) => a - b) : [6, 7, 8];
}

function buildRectPolyMm(minX: number, minY: number, maxX: number, maxY: number): Pt2[] {
  return [
    [r4(minX), r4(minY)],
    [r4(maxX), r4(minY)],
    [r4(maxX), r4(maxY)],
    [r4(minX), r4(maxY)],
  ];
}

function buildGuardedOuterGndPourOps(
  scene: Scene,
  cfg: Record<string, unknown>,
  protectedNetsSet: ReadonlySet<string>,
  scale: number,
): { pours: PcbPourAddOp[]; regions: PcbRegionAddOp[]; warnings: string[] } {
  const pours: PcbPourAddOp[] = [];
  const regions: PcbRegionAddOp[] = [];
  const warnings: string[] = [];

  const pourNet = typeof cfg.net === 'string' && cfg.net.trim() ? cfg.net.trim() : 'GND';
  const layers =
    Array.isArray(cfg.layers) && cfg.layers.length > 0
      ? [...new Set((cfg.layers as unknown[]).map(Number).filter(isValidCopperLayer))]
      : [1, 2];
  const edgeInsetMm = Math.max(0.2, finiteNum(cfg.edge_inset_mm, 0.5) * (cfg.edge_inset_mm !== undefined ? scale : 1));
  const hsClearanceMm = Math.max(0, finiteNum(cfg.hs_clearance_mm, 0.5) * (cfg.hs_clearance_mm !== undefined ? scale : 1));
  const crystalClearanceMm = Math.max(
    0,
    finiteNum(cfg.crystal_clearance_mm, 0.8) * (cfg.crystal_clearance_mm !== undefined ? scale : 1),
  );
  const keepIsland = cfg.keep_island === true;
  const fillMethod: 'solid' | 'grid' = cfg.fill_method === 'grid' ? 'grid' : 'solid';

  const insetPolyNm =
    scene.boardPolygon && scene.boardPolygon.length >= 3
      ? (() => {
          try {
            return insetBoardOutlineNm(scene.boardPolygon, Math.round(edgeInsetMm * 1e6));
          } catch {
            return [];
          }
        })()
      : [];
  const pourPolyMm: Pt2[] =
    insetPolyNm.length >= 3
      ? insetPolyNm.map((pt) => [r4(pt.xNm / 1e6), r4(pt.yNm / 1e6)])
      : buildRectPolyMm(
          scene.board.minXNm / 1e6 + edgeInsetMm,
          scene.board.minYNm / 1e6 + edgeInsetMm,
          scene.board.maxXNm / 1e6 - edgeInsetMm,
          scene.board.maxYNm / 1e6 - edgeInsetMm,
        );

  for (const lyr of layers) {
    pours.push({
      net: pourNet,
      layer: lyr,
      polygonMm: pourPolyMm,
      fillMethod,
      preserveSilos: keepIsland,
      pourName: `GUARDED_OUTER_${pourNet}_L${lyr}`,
    });
  }

  // Generate EasyEDA Pro V4.1.128 zero-Region-Error PROHIBIT ["COPPER", "POUR"] guard boxes around
  // crystals and high-speed / RF / protected coil zones on outer pour layers.
  const xtalNets = detectCrystalNets(scene);
  const diffNets = detectDiffNets(scene);
  const addedGuardKeys = new Set<string>();

  const pushGuardBox = (layer: number, bbox: BboxMm, marginMm: number, name: string) => {
    if (marginMm <= 0.01) return;
    const minX = Math.max(scene.board.minXNm / 1e6 + 0.1, bbox[0] - marginMm);
    const minY = Math.max(scene.board.minYNm / 1e6 + 0.1, bbox[1] - marginMm);
    const maxX = Math.min(scene.board.maxXNm / 1e6 - 0.1, bbox[2] + marginMm);
    const maxY = Math.min(scene.board.maxYNm / 1e6 - 0.1, bbox[3] + marginMm);
    if (maxX - minX < 0.2 || maxY - minY < 0.2) return;
    const key = `${layer}:${Math.round(minX * 10)},${Math.round(minY * 10)},${Math.round(maxX * 10)},${Math.round(maxY * 10)}`;
    if (addedGuardKeys.has(key)) return;
    addedGuardKeys.add(key);
    regions.push({
      layer,
      polygonMm: buildRectPolyMm(minX, minY, maxX, maxY),
      ruleTypes: [6, 7, 8], // PROHIBIT COPPER / POUR
      regionName: name,
    });
  };

  if (crystalClearanceMm > 0) {
    for (const part of scene.parts) {
      if (!CRYSTAL_REF_RE.test(part.ref) && !/XTAL|CRYSTAL/i.test(part.name ?? '')) continue;
      const bb: BboxMm = [
        part.bounds.minXNm / 1e6,
        part.bounds.minYNm / 1e6,
        part.bounds.maxXNm / 1e6,
        part.bounds.maxYNm / 1e6,
      ];
      const pLayer = part.layer === 2 ? 2 : 1;
      if (layers.includes(pLayer)) {
        pushGuardBox(pLayer, bb, crystalClearanceMm, `XTAL_GUARD_${part.ref}_L${pLayer}`);
      }
    }
    for (const tr of scene.tracks ?? []) {
      if (!xtalNets.has((tr.net ?? '').trim()) || !layers.includes(tr.layer)) continue;
      const hw = (tr.widthNm * 0.5) / 1e6;
      const bb: BboxMm = [
        Math.min(tr.a.xNm, tr.b.xNm) / 1e6 - hw,
        Math.min(tr.a.yNm, tr.b.yNm) / 1e6 - hw,
        Math.max(tr.a.xNm, tr.b.xNm) / 1e6 + hw,
        Math.max(tr.a.yNm, tr.b.yNm) / 1e6 + hw,
      ];
      pushGuardBox(tr.layer, bb, crystalClearanceMm, `XTAL_NET_GUARD_${tr.net}_L${tr.layer}`);
    }
  }

  if (hsClearanceMm > 0) {
    const hsBoundsByNetLayer = new Map<string, { net: string; layer: number; bbox: BboxMm }>();
    for (const tr of scene.tracks ?? []) {
      const n = (tr.net ?? '').trim();
      if (!n || isGndNetName(n) || !layers.includes(tr.layer)) continue;
      const isHsOrProtected = diffNets.has(n) || protectedNetsSet.has(n.toUpperCase()) || HS_RF_NET_RE.test(n);
      if (!isHsOrProtected) continue;
      const hw = (tr.widthNm * 0.5) / 1e6;
      const x1 = Math.min(tr.a.xNm, tr.b.xNm) / 1e6 - hw;
      const y1 = Math.min(tr.a.yNm, tr.b.yNm) / 1e6 - hw;
      const x2 = Math.max(tr.a.xNm, tr.b.xNm) / 1e6 + hw;
      const y2 = Math.max(tr.a.yNm, tr.b.yNm) / 1e6 + hw;
      const k = `${n.toUpperCase()}::${tr.layer}`;
      const prev = hsBoundsByNetLayer.get(k);
      if (!prev) {
        hsBoundsByNetLayer.set(k, { net: n, layer: tr.layer, bbox: [x1, y1, x2, y2] });
      } else {
        prev.bbox = [
          Math.min(prev.bbox[0], x1),
          Math.min(prev.bbox[1], y1),
          Math.max(prev.bbox[2], x2),
          Math.max(prev.bbox[3], y2),
        ];
      }
    }
    for (const entry of hsBoundsByNetLayer.values()) {
      // Avoid emitting giant full-board boxes if a single net spans > 65% of board
      const bw = (scene.board.maxXNm - scene.board.minXNm) / 1e6;
      const bh = (scene.board.maxYNm - scene.board.minYNm) / 1e6;
      if (entry.bbox[2] - entry.bbox[0] > bw * 0.65 && entry.bbox[3] - entry.bbox[1] > bh * 0.65) {
        warnings.push(`跳过大跨度高速/保护网 "${entry.net}" L${entry.layer} 整包护栏框，避免整面退铜`);
        continue;
      }
      pushGuardBox(entry.layer, entry.bbox, hsClearanceMm, `HS_GUARD_${entry.net}_L${entry.layer}`);
    }
  }

  return { pours, regions, warnings };
}

export interface EditExplicitResult {
  ok: true;
  patch: PcbPatch;
  units: 'mm' | 'mil';
  skipped_protected_nets: string[];
  guarded_pour_regions_added: number;
  summary: {
    placements: number;
    tracks: number;
    track_segments: number;
    vias: number;
    fills: number;
    regions: number;
    pours: number;
    removed_tracks: number;
    removed_vias: number;
    rebuild_copper: boolean;
  };
  warnings: string[];
}

export function runEditExplicit(
  scene: Scene,
  params: Record<string, unknown>,
  opts: DraftingRulerOptions = {},
): EditExplicitResult {
  const unitsRaw = String(params.units ?? 'mm').trim().toLowerCase();
  if (unitsRaw !== 'mm' && unitsRaw !== 'mil') {
    throw new Error(`route.edit_explicit units 须为 "mm" 或 "mil"，收到 "${unitsRaw}"`);
  }
  const units = unitsRaw as 'mm' | 'mil';
  const scale = units === 'mil' ? MIL_TO_MM : 1.0;

  const lockedSet = new Set([...(opts.lockedRefs ?? [])].map(normalizeRefKey));
  const protectedNetsSet = new Set<string>([
    ...[...(opts.protectedNets ?? [])].map((n) => n.trim().toUpperCase()),
    ...(Array.isArray(params.protected_nets) ? (params.protected_nets as unknown[]).map((n) => String(n ?? '').trim().toUpperCase()) : []),
  ].filter(Boolean));
  const protectedIdsSet = new Set<string>([
    ...(opts.protectedPrimitiveIds ?? []),
    ...(Array.isArray(params.protected_primitive_ids) ? (params.protected_primitive_ids as unknown[]).map((s) => String(s ?? '').trim()) : []),
  ].filter(Boolean));

  const moveParts: PcbPartMoveOp[] = [];
  const addTracks: PcbTrackAddOp[] = [];
  const addVias: PcbViaAddOp[] = [];
  const addFills: PcbFillAddOp[] = [];
  const addRegions: PcbRegionAddOp[] = [];
  const addPours: PcbPourAddOp[] = [];
  const deleteTrackIdSet = new Set<string>();
  const deleteViaIdSet = new Set<string>();
  const skippedProtectedNets: string[] = [];
  const warnings: string[] = [];

  // 1. Strict authored_only placements
  if (Array.isArray(params.placements)) {
    const seenPlaced = new Set<string>();
    for (let i = 0; i < params.placements.length; i++) {
      const raw = params.placements[i] as Record<string, unknown>;
      if (!raw || typeof raw !== 'object') throw new Error(`placements[${i}] 须为对象`);
      const ref = String(raw.ref ?? '').trim();
      if (!ref) throw new Error(`placements[${i}] 缺少 ref`);
      const part = resolvePartByRef(scene, ref);
      if (!part) throw new Error(`placements[${i}] 未找到器件 "${ref}"`);
      const key = normalizeRefKey(part.ref);
      if (seenPlaced.has(key)) throw new Error(`placements[] 重复指定器件 "${part.ref}"`);
      if (part.fixed || lockedSet.has(key)) {
        throw new Error(`器件 "${part.ref}" 已锁定，禁止移动`);
      }
      seenPlaced.add(key);

      const xRaw = raw.x_mm ?? raw.x_mil ?? raw.x;
      const yRaw = raw.y_mm ?? raw.y_mil ?? raw.y;
      const xMm = r4(reqFiniteNum(xRaw, `placements[${i}].x`) * (raw.x_mm !== undefined ? 1 : scale));
      const yMm = r4(reqFiniteNum(yRaw, `placements[${i}].y`) * (raw.y_mm !== undefined ? 1 : scale));
      let layer: 1 | 2 | undefined;
      if (raw.layer === 1 || raw.layer === 'top') layer = 1;
      else if (raw.layer === 2 || raw.layer === 'bottom') layer = 2;
      const rotDeg =
        raw.rotation_deg !== undefined || raw.angle_deg !== undefined
          ? normalizeAngleDeg(reqFiniteNum(raw.rotation_deg ?? raw.angle_deg, `placements[${i}].rotation_deg`))
          : undefined;

      moveParts.push({
        ref: part.ref,
        xMm,
        yMm,
        ...(rotDeg !== undefined ? { rotationDeg: rotDeg } : {}),
        ...(layer !== undefined ? { layer } : {}),
      });
    }
  }

  // 2. Explicit tracks
  if (Array.isArray(params.tracks)) {
    for (let i = 0; i < params.tracks.length; i++) {
      const raw = params.tracks[i] as Record<string, unknown>;
      if (!raw || typeof raw !== 'object') throw new Error(`tracks[${i}] 须为对象`);
      const net = String(raw.net ?? '').trim();
      if (!net) throw new Error(`tracks[${i}] 缺少 net`);
      const layer = Number(raw.layer ?? raw.layer_id ?? 1);
      if (!isValidCopperLayer(layer)) throw new Error(`tracks[${i}] 非法铜层 layer=${layer}`);
      const wVal = raw.width_mm ?? raw.width_mil ?? raw.width;
      const widthMm =
        wVal !== undefined
          ? r4(posNum(wVal, `tracks[${i}].width`) * (raw.width_mm !== undefined ? 1 : scale))
          : resolveNetRoutingRule(net, { constraints: opts.constraints }).widthMm;
      const ptsRaw = raw.points_mm ?? raw.points_mil ?? raw.points;
      if (!Array.isArray(ptsRaw) || ptsRaw.length < 2) {
        throw new Error(`tracks[${i}] 必须提供至少 2 个折点 points`);
      }
      const ptScale = raw.points_mm !== undefined ? 1 : scale;
      const pointsMm = dedupPolyline(ptsRaw.map((p, pi) => parsePt2(p, `tracks[${i}].points[${pi}]`, ptScale)));
      if (pointsMm.length < 2) throw new Error(`tracks[${i}] 去重后不足 2 个有效折点`);
      addTracks.push({
        net,
        layer,
        widthMm,
        pointsMm,
        ...(raw.lock === true ? { lock: true } : {}),
      });
    }
  }

  // 3. Explicit vias
  const defVia = getDefaultViaSpec(scene, opts.constraints);
  if (Array.isArray(params.vias)) {
    for (let i = 0; i < params.vias.length; i++) {
      const raw = params.vias[i] as Record<string, unknown>;
      if (!raw || typeof raw !== 'object') throw new Error(`vias[${i}] 须为对象`);
      const net = String(raw.net ?? '').trim();
      if (!net) throw new Error(`vias[${i}] 缺少 net`);
      const xRaw = raw.x_mm ?? raw.x_mil ?? raw.x;
      const yRaw = raw.y_mm ?? raw.y_mil ?? raw.y;
      const xMm = r4(reqFiniteNum(xRaw, `vias[${i}].x`) * (raw.x_mm !== undefined ? 1 : scale));
      const yMm = r4(reqFiniteNum(yRaw, `vias[${i}].y`) * (raw.y_mm !== undefined ? 1 : scale));
      const diamRaw = raw.diameter_mm ?? raw.od_mm ?? raw.diameter_mil ?? raw.diameter;
      const holeRaw = raw.hole_mm ?? raw.drill_mm ?? raw.hole_mil ?? raw.hole;
      const diameterMm =
        diamRaw !== undefined
          ? r4(posNum(diamRaw, `vias[${i}].diameter`) * (raw.diameter_mm !== undefined || raw.od_mm !== undefined ? 1 : scale))
          : defVia.diameterMm;
      const holeMm =
        holeRaw !== undefined
          ? r4(posNum(holeRaw, `vias[${i}].hole`) * (raw.hole_mm !== undefined || raw.drill_mm !== undefined ? 1 : scale))
          : defVia.holeMm;
      if (holeMm >= diameterMm - 0.05) {
        throw new Error(`vias[${i}] 孔径 (${holeMm}mm) 须小于外径 (${diameterMm}mm) 至少 0.05mm`);
      }
      addVias.push({ net, xMm, yMm, diameterMm, holeMm });
    }
  }

  // 4. Explicit solid copper fills
  if (Array.isArray(params.fills)) {
    for (let i = 0; i < params.fills.length; i++) {
      const raw = params.fills[i] as Record<string, unknown>;
      if (!raw || typeof raw !== 'object') throw new Error(`fills[${i}] 须为对象`);
      const layer = Number(raw.layer ?? raw.layer_id ?? 1);
      if (!isValidCopperLayer(layer)) throw new Error(`fills[${i}] 非法铜层 layer=${layer}`);
      const polyRaw = raw.polygon_mm ?? raw.polygon_mil ?? raw.polygon;
      if (!Array.isArray(polyRaw) || polyRaw.length < 3) {
        throw new Error(`fills[${i}] polygon 至少需要 3 个顶点`);
      }
      const pScale = raw.polygon_mm !== undefined ? 1 : scale;
      const polygonMm = polyRaw.map((p, pi) => parsePt2(p, `fills[${i}].polygon[${pi}]`, pScale));
      addFills.push({
        ...(typeof raw.net === 'string' && raw.net.trim() ? { net: raw.net.trim() } : {}),
        layer,
        polygonMm,
        fillMode: raw.fill_mode === 'grid' ? 'grid' : 'solid',
        ...(raw.line_width_mm !== undefined ? { lineWidthMm: posNum(raw.line_width_mm, `fills[${i}].line_width_mm`) } : {}),
      });
    }
  }

  // 5. Explicit prohibit/keepout regions
  if (Array.isArray(params.regions)) {
    for (let i = 0; i < params.regions.length; i++) {
      const raw = params.regions[i] as Record<string, unknown>;
      if (!raw || typeof raw !== 'object') throw new Error(`regions[${i}] 须为对象`);
      const layer = Number(raw.layer ?? raw.layer_id ?? 12);
      if (layer !== 12 && !isValidCopperLayer(layer)) throw new Error(`regions[${i}] 非法层 layer=${layer}`);
      const polyRaw = raw.polygon_mm ?? raw.polygon_mil ?? raw.polygon;
      if (!Array.isArray(polyRaw) || polyRaw.length < 3) {
        throw new Error(`regions[${i}] polygon 至少需要 3 个顶点`);
      }
      const pScale = raw.polygon_mm !== undefined ? 1 : scale;
      const polygonMm = polyRaw.map((p, pi) => parsePt2(p, `regions[${i}].polygon[${pi}]`, pScale));
      const prohibitTypes = Array.isArray(raw.prohibit_types)
        ? (raw.prohibit_types as unknown[]).map(String)
        : undefined;
      const ruleTypes = Array.isArray(raw.rule_types) ? (raw.rule_types as unknown[]).map(Number) : undefined;
      addRegions.push({
        layer,
        polygonMm,
        ruleTypes: mapProhibitTypesToRuleNumbers(prohibitTypes, ruleTypes),
        ...(typeof (raw.region_name ?? raw.name) === 'string' ? { regionName: String(raw.region_name ?? raw.name) } : {}),
        ...(raw.lock === true ? { lock: true } : {}),
      });
    }
  }

  // 6. Explicit deletions (remove_track_ids / remove_via_ids / remove_nets excluding protected_nets)
  if (Array.isArray(params.remove_track_ids)) {
    for (const id of params.remove_track_ids) {
      const s = String(id ?? '').trim();
      if (s) deleteTrackIdSet.add(s);
    }
  }
  if (Array.isArray(params.remove_via_ids)) {
    for (const id of params.remove_via_ids) {
      const s = String(id ?? '').trim();
      if (s) deleteViaIdSet.add(s);
    }
  }
  if (Array.isArray(params.remove_nets) && params.remove_nets.length > 0) {
    const patterns = (params.remove_nets as unknown[]).map((n) => String(n ?? '').trim()).filter(Boolean);
    const seenSkipped = new Set<string>();
    for (const tr of scene.tracks ?? []) {
      const n = (tr.net ?? '').trim();
      if (!n || !patterns.some((p) => matchesWildcardNet(n, p))) continue;
      if (protectedNetsSet.has(n.toUpperCase()) || protectedIdsSet.has(tr.id)) {
        if (!seenSkipped.has(n.toUpperCase())) {
          seenSkipped.add(n.toUpperCase());
          skippedProtectedNets.push(n);
        }
        continue;
      }
      deleteTrackIdSet.add(tr.id);
    }
    for (const v of extractSceneViasMm(scene)) {
      if (!v.net || !patterns.some((p) => matchesWildcardNet(v.net, p))) continue;
      if (protectedNetsSet.has(v.net.toUpperCase()) || protectedIdsSet.has(v.id)) {
        if (!seenSkipped.has(v.net.toUpperCase())) {
          seenSkipped.add(v.net.toUpperCase());
          skippedProtectedNets.push(v.net);
        }
        continue;
      }
      deleteViaIdSet.add(v.id);
    }
    if (skippedProtectedNets.length > 0) {
      warnings.push(
        `remove_nets 已自动跳过受保护网络（如线圈/锁定铜皮）：${skippedProtectedNets.join(', ')}`,
      );
    }
  }

  // 7. Guarded Outer-Layer GND Pour (`outer_layer_gnd_pour`)
  let guardedPourRegionsAdded = 0;
  let rebuildCopper = params.rebuild_copper === true;
  if (params.outer_layer_gnd_pour && typeof params.outer_layer_gnd_pour === 'object') {
    const pourCfg = params.outer_layer_gnd_pour as Record<string, unknown>;
    if (pourCfg.enabled === true) {
      const built = buildGuardedOuterGndPourOps(scene, pourCfg, protectedNetsSet, scale);
      addPours.push(...built.pours);
      addRegions.push(...built.regions);
      warnings.push(...built.warnings);
      guardedPourRegionsAdded = built.regions.length;
      rebuildCopper = true;
    }
  }

  const deleteTrackIds = [...deleteTrackIdSet];
  const deleteViaIds = [...deleteViaIdSet];
  const trackSegments = addTracks.reduce((s, t) => s + Math.max(0, t.pointsMm.length - 1), 0);

  if (
    moveParts.length === 0 &&
    addTracks.length === 0 &&
    addVias.length === 0 &&
    addFills.length === 0 &&
    addRegions.length === 0 &&
    addPours.length === 0 &&
    deleteTrackIds.length === 0 &&
    deleteViaIds.length === 0 &&
    !rebuildCopper
  ) {
    throw new Error('route.edit_explicit 未包含任何有效编辑操作（placements/tracks/vias/fills/regions/outer_layer_gnd_pour/remove_*）');
  }

  const patch: PcbPatch = {
    label: typeof params.label === 'string' && params.label.trim() ? params.label.trim() : 'route-edit-explicit',
    source: 'library_tool',
    ...(moveParts.length ? { moveParts } : {}),
    ...(deleteTrackIds.length ? { deleteTrackIds } : {}),
    ...(deleteViaIds.length ? { deleteViaIds } : {}),
    ...(addVias.length ? { addVias } : {}),
    ...(addTracks.length ? { addTracks } : {}),
    ...(addFills.length ? { addFills } : {}),
    ...(addRegions.length ? { addRegions } : {}),
    ...(addPours.length ? { addPours } : {}),
    ...(rebuildCopper ? { rebuildCopper: true } : {}),
  };

  return {
    ok: true,
    patch,
    units,
    skipped_protected_nets: skippedProtectedNets,
    guarded_pour_regions_added: guardedPourRegionsAdded,
    summary: {
      placements: moveParts.length,
      tracks: addTracks.length,
      track_segments: trackSegments,
      vias: addVias.length,
      fills: addFills.length,
      regions: addRegions.length,
      pours: addPours.length,
      removed_tracks: deleteTrackIds.length,
      removed_vias: deleteViaIds.length,
      rebuild_copper: rebuildCopper,
    },
    warnings,
  };
}

// ---------------------------------------------------------------------------
// 11. analyze.part_escape_hints — 2-Pin Passive Rotate/Pocket Escape Advisor + ±5mm PNG
// ---------------------------------------------------------------------------

export interface PartEscapeHintsToolResult {
  ok: true;
  analysis: {
    count: number;
    target_nets: string[];
    hints: SinglePartEscapeHint[];
    summary: string;
  };
  previewPngBase64?: string;
}

async function renderPartEscapeHintsPng(args: {
  scene: Scene;
  hints: ReadonlyArray<SinglePartEscapeHint>;
  padMarginMm?: number;
  renderLayer?: number | null;
}): Promise<string | undefined> {
  if (args.hints.length === 0) return undefined;
  try {
    const { createCanvas } = await import('@napi-rs/canvas');
    const padMargin = args.padMarginMm ?? 5.0;

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    const expandPt = (x: number, y: number, r = 0) => {
      if (x - r < minX) minX = x - r;
      if (x + r > maxX) maxX = x + r;
      if (y - r < minY) minY = y - r;
      if (y + r > maxY) maxY = y + r;
    };
    for (const h of args.hints) {
      expandPt(h.xMm, h.yMm, Math.max(h.wMm, h.hMm) * 0.5);
      for (const pk of h.pockets) {
        expandPt(pk.xMm, pk.yMm, Math.max(pk.wMm ?? h.wMm, pk.hMm ?? h.hMm) * 0.5);
      }
    }
    const boardMinX = args.scene.board.minXNm / 1e6;
    const boardMinY = args.scene.board.minYNm / 1e6;
    const boardMaxX = args.scene.board.maxXNm / 1e6;
    const boardMaxY = args.scene.board.maxYNm / 1e6;
    const bx1 = Math.max(boardMinX - 1.5, minX - padMargin);
    const by1 = Math.max(boardMinY - 1.5, minY - padMargin);
    const bx2 = Math.min(boardMaxX + 1.5, maxX + padMargin);
    const by2 = Math.min(boardMaxY + 1.5, maxY + padMargin);

    const spanX = Math.max(4, bx2 - bx1);
    const spanY = Math.max(4, by2 - by1);
    const widthPx = 960;
    const plotLeft = 56;
    const plotTop = 48;
    const plotW = widthPx - plotLeft - 24;
    const plotH = 580;
    const legendH = 26 + args.hints.length * 22 + 28;
    const heightPx = plotTop + plotH + legendH;

    const canvas = createCanvas(widthPx, heightPx);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#F8FAFC';
    ctx.fillRect(0, 0, widthPx, heightPx);

    // Header
    ctx.fillStyle = '#0F172A';
    ctx.font = 'bold 14px sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(
      `Part Escape Hints (±${padMargin.toFixed(0)}mm) | Yellow Circle = Passive | Green Dashed = P1/P2/P3 Empty Pockets`,
      16,
      20,
    );

    const scale = Math.min((plotW - 16) / spanX, (plotH - 16) / spanY);
    const drawW = spanX * scale;
    const drawH = spanY * scale;
    const offX = plotLeft + (plotW - drawW) * 0.5;
    const offY = plotTop + (plotH - drawH) * 0.5;
    const toPxX = (x: number) => offX + (x - bx1) * scale;
    const toPxY = (y: number) => offY + (by2 - y) * scale;

    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(plotLeft, plotTop, plotW, plotH);

    // 1mm / 2mm coordinate grid
    const gridStep = Math.max(1, Math.round(Math.max(spanX, spanY) / 10));
    ctx.save();
    ctx.strokeStyle = '#E2E8F0';
    ctx.lineWidth = 1;
    const gx0 = Math.ceil(bx1 / gridStep) * gridStep;
    for (let x = gx0, c = 0; x <= bx2 + 1e-6 && c < 80; x += gridStep, c++) {
      const px = toPxX(x);
      ctx.beginPath();
      ctx.moveTo(px, plotTop);
      ctx.lineTo(px, plotTop + plotH);
      ctx.stroke();
      ctx.fillStyle = '#64748B';
      ctx.font = '10px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(`${r3(x)}`, px, plotTop - 8);
    }
    const gy0 = Math.ceil(by1 / gridStep) * gridStep;
    for (let y = gy0, c = 0; y <= by2 + 1e-6 && c < 80; y += gridStep, c++) {
      const py = toPxY(y);
      ctx.beginPath();
      ctx.moveTo(plotLeft, py);
      ctx.lineTo(plotLeft + plotW, py);
      ctx.stroke();
      ctx.fillStyle = '#64748B';
      ctx.font = '10px sans-serif';
      ctx.textAlign = 'right';
      ctx.fillText(`${r3(y)}`, plotLeft - 6, py + 3);
    }
    ctx.restore();

    ctx.save();
    ctx.beginPath();
    ctx.rect(plotLeft, plotTop, plotW, plotH);
    ctx.clip();

    // 1. Copper pours (translucent emerald wash)
    for (const pr of extractScenePoursMm(args.scene)) {
      const [px1, py1, px2, py2] = pr.bbox;
      if (px2 < bx1 || px1 > bx2 || py2 < by1 || py1 > by2) continue;
      ctx.fillStyle = 'rgba(16,185,129,0.10)';
      ctx.strokeStyle = 'rgba(16,185,129,0.40)';
      ctx.lineWidth = 1;
      ctx.fillRect(toPxX(px1), toPxY(py2), (px2 - px1) * scale, (py2 - py1) * scale);
      ctx.strokeRect(toPxX(px1), toPxY(py2), (px2 - px1) * scale, (py2 - py1) * scale);
    }

    // 2. Board outline
    ctx.strokeStyle = '#9333EA';
    ctx.lineWidth = 2;
    ctx.strokeRect(
      toPxX(boardMinX),
      toPxY(boardMaxY),
      (boardMaxX - boardMinX) * scale,
      (boardMaxY - boardMinY) * scale,
    );

    // 3. Existing tracks (per-layer palette for L1/L2/L15..L20 + optional single-layer filter)
    const layerFilter = parseRenderLayerFilter(args.renderLayer);
    for (const tr of args.scene.tracks ?? []) {
      if (layerFilter !== null && tr.layer !== layerFilter) continue;
      const x1 = tr.a.xNm / 1e6;
      const y1 = tr.a.yNm / 1e6;
      const x2 = tr.b.xNm / 1e6;
      const y2 = tr.b.yNm / 1e6;
      if (Math.max(x1, x2) < bx1 || Math.min(x1, x2) > bx2 || Math.max(y1, y2) < by1 || Math.min(y1, y2) > by2) {
        continue;
      }
      const lMeta = getCopperLayerMeta(tr.layer);
      ctx.save();
      ctx.strokeStyle = layerFilter !== null ? lMeta.color : lMeta.mutedColor;
      ctx.lineWidth = Math.max(1.5, (tr.widthNm / 1e6) * scale);
      ctx.lineCap = 'round';
      if (layerFilter === null && lMeta.dash.length > 0) ctx.setLineDash(lMeta.dash);
      ctx.beginPath();
      ctx.moveTo(toPxX(x1), toPxY(y1));
      ctx.lineTo(toPxX(x2), toPxY(y2));
      ctx.stroke();
      ctx.restore();
    }

    // 4. Existing vias with net labels
    for (const v of extractSceneViasMm(args.scene)) {
      if (v.xMm < bx1 || v.xMm > bx2 || v.yMm < by1 || v.yMm > by2) continue;
      const vx = toPxX(v.xMm);
      const vy = toPxY(v.yMm);
      ctx.fillStyle = '#B45309';
      ctx.beginPath();
      ctx.arc(vx, vy, Math.max(3.5, v.diameterMm * 0.5 * scale), 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#FFFFFF';
      ctx.beginPath();
      ctx.arc(vx, vy, Math.max(1.5, v.holeMm * 0.5 * scale), 0, Math.PI * 2);
      ctx.fill();
      if (v.net) {
        ctx.font = 'bold 9.5px sans-serif';
        ctx.fillStyle = '#92400E';
        ctx.textAlign = 'left';
        ctx.fillText(`VIA:${v.net}`, vx + 6, vy - 2);
      }
    }

    // 5. Components & pads with REF.PIN + net labels
    const hintRefSet = new Set(args.hints.map((h) => normalizeRefKey(h.ref)));
    for (const part of args.scene.parts) {
      const pMinX = part.bounds.minXNm / 1e6;
      const pMinY = part.bounds.minYNm / 1e6;
      const pMaxX = part.bounds.maxXNm / 1e6;
      const pMaxY = part.bounds.maxYNm / 1e6;
      if (pMaxX < bx1 || pMinX > bx2 || pMaxY < by1 || pMinY > by2) continue;
      const isHintPart = hintRefSet.has(normalizeRefKey(part.ref));
      const px = toPxX(pMinX);
      const py = toPxY(pMaxY);
      const pw = Math.max(4, (pMaxX - pMinX) * scale);
      const ph = Math.max(4, (pMaxY - pMinY) * scale);
      ctx.fillStyle = isHintPart ? 'rgba(250,204,21,0.28)' : 'rgba(148,163,184,0.20)';
      ctx.strokeStyle = isHintPart ? '#CA8A04' : '#64748B';
      ctx.lineWidth = isHintPart ? 2.2 : 1.2;
      ctx.fillRect(px, py, pw, ph);
      ctx.strokeRect(px, py, pw, ph);

      for (const pin of part.pins) {
        const bx = toPxX(pin.bounds.minXNm / 1e6);
        const by = toPxY(pin.bounds.maxYNm / 1e6);
        const bw = Math.max(3, ((pin.bounds.maxXNm - pin.bounds.minXNm) / 1e6) * scale);
        const bh = Math.max(3, ((pin.bounds.maxYNm - pin.bounds.minYNm) / 1e6) * scale);
        ctx.fillStyle = isGndNetName(pin.net) ? '#334155' : '#DC2626';
        ctx.fillRect(bx, by, bw, bh);
        const pcx = toPxX(pin.xNm / 1e6);
        const pcy = toPxY(pin.yNm / 1e6);
        const label = pin.net ? `${part.ref}.${pin.number}(${pin.net})` : `${part.ref}.${pin.number}`;
        ctx.font = 'bold 9.5px sans-serif';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.lineWidth = 2.6;
        ctx.strokeStyle = '#FFFFFF';
        ctx.strokeText(label, pcx + 5, pcy);
        ctx.fillStyle = '#0F172A';
        ctx.fillText(label, pcx + 5, pcy);
      }

      ctx.font = isHintPart ? 'bold 12px sans-serif' : 'bold 10.5px sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.lineWidth = 3;
      ctx.strokeStyle = '#FFFFFF';
      ctx.strokeText(part.ref, px + pw * 0.5, py - 9);
      ctx.fillStyle = isHintPart ? '#854D0E' : '#334155';
      ctx.fillText(part.ref, px + pw * 0.5, py - 9);
    }

    // 6. Yellow circles around recommended 2-pin passives + Green dashed boxes for P1/P2/P3 pockets
    for (const h of args.hints) {
      const hcx = toPxX(h.xMm);
      const hcy = toPxY(h.yMm);
      const rPx = Math.max(16, Math.hypot(h.wMm, h.hMm) * 0.65 * scale);
      ctx.save();
      ctx.fillStyle = 'rgba(250,204,21,0.16)';
      ctx.strokeStyle = '#EAB308';
      ctx.lineWidth = 3.0;
      ctx.beginPath();
      ctx.arc(hcx, hcy, rPx, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.restore();

      for (const pk of h.pockets) {
        const pcx = toPxX(pk.xMm);
        const pcy = toPxY(pk.yMm);
        const isRot90 = Math.abs((pk.angleDeg % 180) - 90) < 1;
        const pwMm = pk.wMm ?? (isRot90 ? h.hMm : h.wMm);
        const phMm = pk.hMm ?? (isRot90 ? h.wMm : h.hMm);
        const rw = Math.max(12, pwMm * scale);
        const rh = Math.max(12, phMm * scale);

        // Dashed arrow from part center to pocket center
        ctx.save();
        ctx.strokeStyle = 'rgba(22,163,74,0.65)';
        ctx.lineWidth = 1.5;
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.moveTo(hcx, hcy);
        ctx.lineTo(pcx, pcy);
        ctx.stroke();
        ctx.restore();

        // Green dashed pocket box
        ctx.save();
        ctx.fillStyle = 'rgba(34,197,94,0.18)';
        ctx.strokeStyle = '#16A34A';
        ctx.lineWidth = 2.4;
        ctx.setLineDash([6, 4]);
        ctx.fillRect(pcx - rw * 0.5, pcy - rh * 0.5, rw, rh);
        ctx.strokeRect(pcx - rw * 0.5, pcy - rh * 0.5, rw, rh);
        ctx.restore();

        // Pocket pill label: P1 / P2 / P3
        const tag = `${pk.label}(${pk.angleDeg}°)`;
        ctx.save();
        ctx.font = 'bold 11px sans-serif';
        const tw = ctx.measureText(tag).width;
        const pillW = tw + 10;
        const pillH = 17;
        ctx.fillStyle = '#16A34A';
        ctx.fillRect(pcx - pillW * 0.5, pcy - rh * 0.5 - pillH - 2, pillW, pillH);
        ctx.fillStyle = '#FFFFFF';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(tag, pcx, pcy - rh * 0.5 - pillH * 0.5 - 2);
        ctx.restore();
      }
    }

    ctx.restore();
    ctx.strokeStyle = '#94A3B8';
    ctx.strokeRect(plotLeft, plotTop, plotW, plotH);

    // Bottom legend
    const legY0 = plotTop + plotH + 14;
    ctx.fillStyle = '#0F172A';
    ctx.font = 'bold 11.5px sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText('Single-Part Escape Recommendations:', 16, legY0);
    ctx.font = '11px sans-serif';
    ctx.fillStyle = '#334155';
    args.hints.forEach((h, i) => {
      const pList = h.pockets.map((p) => `${p.label}(${p.xMm.toFixed(1)},${p.yMm.toFixed(1)},${p.angleDeg}°)`).join(' ');
      const rotStr = h.rotateCandidate ? ` | rotate→${h.rotateCandidate.angleDeg}°` : '';
      ctx.fillText(
        `• ${h.ref} [${h.nets.join('/')}] @ (${h.xMm.toFixed(1)},${h.yMm.toFixed(1)})${rotStr} | Pockets: ${pList || 'none'}`,
        16,
        legY0 + 20 + i * 20,
      );
    });

    return canvas.toBuffer('image/png').toString('base64');
  } catch {
    return undefined;
  }
}

export async function runPartEscapeHints(
  scene: Scene,
  params: Record<string, unknown>,
  opts: DraftingRulerOptions = {},
): Promise<PartEscapeHintsToolResult> {
  const refs = Array.isArray(params.refs)
    ? (params.refs as unknown[]).map((r) => String(r ?? '').trim()).filter(Boolean)
    : undefined;
  const nets = Array.isArray(params.nets)
    ? (params.nets as unknown[]).map((n) => String(n ?? '').trim()).filter(Boolean)
    : undefined;
  const radiusMm = posNum(params.radius_mm ?? 5.0, 'radius_mm');
  const strideMm =
    params.stride_mm !== undefined && Number.isFinite(Number(params.stride_mm))
      ? posNum(params.stride_mm, 'stride_mm')
      : 0.4;
  const limit = Math.max(1, Math.min(8, Math.floor(finiteNum(params.max_parts ?? params.limit, 3))));
  const renderPng = params.render_png !== false;

  const hints = computeSinglePartEscapeHints(scene, {
    constraints: opts.constraints,
    lockedRefs: opts.lockedRefs,
    protectedNets: opts.protectedNets,
    protectedPrimitiveIds: opts.protectedPrimitiveIds,
    ...(refs?.length ? { refs } : {}),
    ...(nets?.length ? { unresolvedNets: nets } : {}),
    pocketRadiusMm: radiusMm,
    pocketStrideMm: strideMm,
    limit,
  });

  const targetNets = [
    ...new Set([
      ...(nets ?? []),
      ...hints.flatMap((h) => h.nearUnresolvedNets),
    ]),
  ];
  const renderLayer = parseRenderLayerFilter(params.render_layer ?? params.layer);
  const previewPngBase64 = renderPng
    ? await renderPartEscapeHintsPng({ scene, hints, padMarginMm: Math.min(6, radiusMm), renderLayer })
    : undefined;
  const summary =
    hints.length > 0
      ? `识别到 ${hints.length} 颗可单件微调的 2 脚阻容：${hints.map((h) => h.summary).join('；')}`
      : '未在未通网瓶颈附近发现可安全微调/旋转的未锁定 2 脚贴片阻容。';

  return {
    ok: true,
    analysis: {
      count: hints.length,
      target_nets: targetNets,
      hints,
      summary,
    },
    ...(previewPngBase64 ? { previewPngBase64 } : {}),
  };
}
