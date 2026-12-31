import {
  dirVectorFromRotation,
  expandBBox,
  normalizeRotation90,
  type Point2D,
  pointOnSegment,
  roundHalf,
  type RouteEndpoint,
  routeOrthogonalWire,
} from '../../edaGeometry.js';
import { extractRawWireSegments, snapGrid, str } from '../geometryAndDevices.js';
import { estimatePortBBox, portRotationAlongWire } from '../wireNormalize.js';
import {
  checkSymbolNet,
  type ConnectCtx,
  type PreparedSinglePort,
  resolveEndpoint,
  samePt,
  type TrackedWireSegment,
} from './context.js';
import {
  findBlockingPartForPort,
  findOwnInlineWireHit,
  hasHardAnchorShort,
  hasPortCollision,
  segmentClearForStub,
  segmentCrossesForeignWire,
  segmentCutsUsedFlagOrPort,
  tryTBranchPortOffWire,
} from './geometryGuards.js';
import { createPortAt, createWireSeg } from './primitives.js';
import { localGroups, resolveAlignedPortRotation, trySharedBus } from './sharedBus.js';

const STRAIGHT_PORT_STUB_CANDIDATES = [30, 20, 10, 40, 50, 60, 70, 80, 90, 100, 110, 120, 140, 160, 180, 200];

/**
 * Partition endpoints of the same signal `net` into physically connected wire components
 * over `drawnWires`. When multiple pins in a single `ports` call are ALREADY wired together
 * on the canvas (e.g. `nets: [R2.2, R3.1, C9.1, TP3.1]` + `ports: [R2.2, R3.1, C9.1, TP3.1]`),
 * only ONE NetPort per connected component is needed — preventing 4 duplicate ports on one node.
 */
export function dedupeAlreadyWiredPortEndpoints(
  drawnWires: ReadonlyArray<TrackedWireSegment>,
  resolved: ReadonlyArray<RouteEndpoint>,
  net: string,
  dir: 'IN' | 'OUT' | 'BI',
  existingPortAnchors?: ReadonlyArray<Point2D>,
): {
  kept: RouteEndpoint[];
  collapsedGroups: RouteEndpoint[][];
  skippedAlreadyCovered: RouteEndpoint[];
} {
  if (resolved.length === 0) {
    return { kept: [], collapsedGroups: [], skippedAlreadyCovered: [] };
  }
  const netUp = net.trim().toUpperCase();
  const segs = drawnWires.filter((w) => !w.net || w.net === netUp);
  const S = segs.length;
  const R = resolved.length;
  const E = existingPortAnchors?.length ?? 0;
  const total = S + R + E;
  const parent = Array.from({ length: total }, (_, i) => i);
  const find = (x: number): number => {
    let r = x;
    while (parent[r] !== r) r = parent[r];
    let c = x;
    while (parent[c] !== r) {
      const nxt = parent[c];
      parent[c] = r;
      c = nxt;
    }
    return r;
  };
  const unite = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  for (let i = 0; i < S; i++) {
    for (let j = i + 1; j < S; j++) {
      if (
        pointOnSegment(segs[i].a, segs[j].a, segs[j].b, 0.5) ||
        pointOnSegment(segs[i].b, segs[j].a, segs[j].b, 0.5) ||
        pointOnSegment(segs[j].a, segs[i].a, segs[i].b, 0.5) ||
        pointOnSegment(segs[j].b, segs[i].a, segs[i].b, 0.5)
      ) {
        unite(i, j);
      }
    }
  }
  for (let k = 0; k < R; k++) {
    const pt = resolved[k];
    for (let i = 0; i < S; i++) {
      if (pointOnSegment(pt, segs[i].a, segs[i].b, 0.5)) {
        unite(S + k, i);
      }
    }
    for (let j = k + 1; j < R; j++) {
      if (samePt(pt, resolved[j])) unite(S + k, S + j);
    }
  }
  const coveredRoots = new Set<number>();
  if (existingPortAnchors && E > 0) {
    for (let e = 0; e < E; e++) {
      const pt = existingPortAnchors[e];
      for (let i = 0; i < S; i++) {
        if (pointOnSegment(pt, segs[i].a, segs[i].b, 0.5)) {
          unite(S + R + e, i);
        }
      }
      for (let k = 0; k < R; k++) {
        if (samePt(pt, resolved[k])) unite(S + R + e, S + k);
      }
    }
    for (let e = 0; e < E; e++) coveredRoots.add(find(S + R + e));
  }

  const byRoot = new Map<number, RouteEndpoint[]>();
  for (let k = 0; k < R; k++) {
    const root = find(S + k);
    const arr = byRoot.get(root) ?? [];
    arr.push(resolved[k]);
    byRoot.set(root, arr);
  }

  const scoreCandidate = (ep: RouteEndpoint): number => {
    const rot = normalizeRotation90(ep.rotation);
    const vec = dirVectorFromRotation(rot);
    // Prefer endpoints whose outward direction does NOT immediately collide with an own-net wire
    const probePt: Point2D = { x: ep.x + vec.dx * 10, y: ep.y + vec.dy * 10 };
    const outwardClear = !segs.some((s) => pointOnSegment(probePt, s.a, s.b, 0.5));
    let score = outwardClear ? 500 : 0;
    if (rot === 0 || rot === 180) score += 300; // strongly prefer horizontal ports over vertical ones
    if (dir === 'OUT') {
      if (rot === 0) score += 150;
      score += ep.x * 0.01;
    } else if (dir === 'IN') {
      if (rot === 180) score += 150;
      score -= ep.x * 0.01;
    } else {
      score += ep.x * 0.005;
    }
    return score;
  };

  const kept: RouteEndpoint[] = [];
  const collapsedGroups: RouteEndpoint[][] = [];
  const skippedAlreadyCovered: RouteEndpoint[] = [];

  for (const [root, group] of byRoot.entries()) {
    if (coveredRoots.has(root)) {
      skippedAlreadyCovered.push(...group);
      continue;
    }
    if (group.length === 1) {
      kept.push(group[0]);
      continue;
    }
    const best = [...group].sort((a, b) => scoreCandidate(b) - scoreCandidate(a))[0];
    kept.push(best);
    collapsedGroups.push(group);
  }

  return { kept, collapsedGroups, skippedAlreadyCovered };
}

// Helper: detect when a pin already has a collinear own-net wire running straight outward along `vec`
// to an L-corner (e.g. pull-up resistor R306 T-tapping off U301.1's horizontal wire at (840, 380))
// rather than terminating on another component's pin (e.g. J1.B6 -> D1.1).
// Allows a NetPort on that pin to continue straight horizontally past the pull-up corner instead of
// detouring vertically!
export function findCollinearOwnWireContinuation(
  ctx: ConnectCtx,
  ep: RouteEndpoint,
  vec: { dx: number; dy: number },
  myNet?: string,
): { farTip: Point2D; farDist: number } | null {
  const myNetUp = myNet?.trim().toUpperCase();
  const isHoriz = Math.abs(vec.dx) > 0.5;
  let cur: Point2D = { x: ep.x, y: ep.y };
  let farDist = 0;
  for (let hop = 0; hop < 8; hop++) {
    let bestNext: Point2D | null = null;
    let bestDist = farDist;
    for (const w of ctx.drawnWires) {
      if (myNetUp && w.net && w.net !== myNetUp) continue;
      if (!pointOnSegment(cur, w.a, w.b, 0.5)) continue;
      const wHoriz = Math.abs(w.a.y - w.b.y) <= 0.5;
      const wVert = Math.abs(w.a.x - w.b.x) <= 0.5;
      if (isHoriz ? !wHoriz : !wVert) continue;
      for (const end of [w.a, w.b]) {
        const proj = (end.x - ep.x) * vec.dx + (end.y - ep.y) * vec.dy;
        if (proj <= farDist + 0.5) continue;
        // Reject if any unrelated component pin sits on this collinear segment (e.g. J1.B6 -> D1.1)
        const hitsOtherPin = ctx.allPinPoints.some(
          (pt) => !samePt(pt, ep) && pointOnSegment(pt, cur, end, 0.5),
        );
        if (hitsOtherPin) return null;
        if (proj > bestDist) {
          bestDist = proj;
          bestNext = { x: roundHalf(end.x), y: roundHalf(end.y) };
        }
      }
    }
    if (!bestNext) break;
    cur = bestNext;
    farDist = bestDist;
  }
  if (farDist <= 0.5) return null;
  // Double-check the far tip itself is NOT an unrelated component pin or inside a component body
  if (ctx.allPinPoints.some((pt) => !samePt(pt, ep) && samePt(pt, cur))) return null;
  return { farTip: cur, farDist };
}

function recordPortCorridorBlocker(
  portBlockerMap: Map<string, { dirDesc: string; nets: Set<string> }>,
  blockerRef: string | null,
  wireDir: number,
  net: string,
): void {
  if (!blockerRef) return;
  const dirDesc =
    wireDir === 0
      ? '右移 +40~60'
      : wireDir === 180
        ? '左移 -40~60'
        : wireDir === 90
          ? '上移 +40~60'
          : '下移 -40~60';
  const existing = portBlockerMap.get(blockerRef);
  if (existing) {
    existing.nets.add(net);
  } else {
    portBlockerMap.set(blockerRef, { dirDesc, nets: new Set([net]) });
  }
}

// Reusable collision-safe, inline-wire-aware single-pin NetPort placer (also used by multi-pin port fallback!)
export async function placeSingleSignalPort(
  ctx: ConnectCtx,
  portBlockerMap: Map<string, { dirDesc: string; nets: Set<string> }>,
  ep: RouteEndpoint,
  dir: 'IN' | 'OUT' | 'BI',
  net: string,
  stubOpt?: number,
  rotOpt?: number,
  alignedStub?: number,
): Promise<void> {
  const vec = dirVectorFromRotation(ep.rotation);
  const wireDir = normalizeRotation90(ep.rotation);
  const metaForPort = ep.hasPinDirection ? ctx.pinByCoordKey.get(`${ep.x},${ep.y}`) : undefined;
  const reservedRailStub =
    stubOpt === undefined && alignedStub === undefined && metaForPort
      ? (ctx.reservedPowerRailCorridorBySide.get(`${metaForPort.primitiveId}:${wireDir}`) ?? 0)
      : 0;
  const normalStub =
    typeof stubOpt === 'number' && Number.isFinite(stubOpt)
      ? stubOpt <= 0
        ? 0
        : Math.max(5, snapGrid(stubOpt, 5))
      : Math.max(30, reservedRailStub);
  const requestedStub = alignedStub !== undefined ? alignedStub : normalStub;
  let stubLen = requestedStub;
  const hasWireDir = ep.hasPinDirection || stubLen > 0;
  const safeRot = resolveAlignedPortRotation(ctx, dir, wireDir, rotOpt, hasWireDir, net);

  // Detect if a pull-up / T-branch L-corner already extends straight outward from `ep` along `vec`
  // (without hitting another component's pin) — if so, continue straight outward past the corner!
  const cont = ep.hasPinDirection ? findCollinearOwnWireContinuation(ctx, ep, vec, net) : null;
  const startPt: Point2D = cont ? cont.farTip : ep;
  const baseEps: Point2D[] = cont ? [ep, cont.farTip] : [ep];
  const minDist = cont ? Math.ceil((cont.farDist + 10) / 10) * 10 : 0;

  // Guardrail: NEVER place a NetPort directly INLINE on top of an existing pin-to-pin wire (e.g. J1.B6 -> D1.1)
  // -> automatically T-branch cleanly off the wire!
  const reqPx = roundHalf(ep.x + vec.dx * stubLen);
  const reqPy = roundHalf(ep.y + vec.dy * stubLen);
  const inlinePortHit = findOwnInlineWireHit(
    ctx,
    ep,
    reqPx,
    reqPy,
    estimatePortBBox(wireDir, reqPx, reqPy, net),
    net,
  );
  if (!cont && inlinePortHit && (await tryTBranchPortOffWire(ctx, ep, inlinePortHit, dir, net))) {
    return;
  }

  // Collision & sheet-boundary check for single-pin NetPort
  const reqNeedSeg = Math.hypot(reqPx - startPt.x, reqPy - startPt.y) > 0.5;
  const reqOk =
    stubLen >= minDist &&
    (!reqNeedSeg ||
      (segmentClearForStub(ctx, baseEps, startPt, { x: reqPx, y: reqPy }, net) &&
        !segmentCutsUsedFlagOrPort(ctx, baseEps, startPt, { x: reqPx, y: reqPy }))) &&
    !hasPortCollision(ctx, baseEps, wireDir, reqPx, reqPy, net);
  let foundClear = reqOk;
  if (!foundClear && ep.hasPinDirection) {
    const baseCandidates = STRAIGHT_PORT_STUB_CANDIDATES.filter((c) => c !== stubLen && c >= minDist);
    const candidates =
      reservedRailStub > 30
        ? [
            ...baseCandidates.filter((c) => c >= reservedRailStub).sort((a, b) => a - b),
            ...baseCandidates.filter((c) => c < reservedRailStub).sort((a, b) => b - a),
          ]
        : baseCandidates;
    // Pass 1: zero-crossing & zero-flag/port-text-cut straight stubs
    for (const cand of candidates) {
      const cx = roundHalf(ep.x + vec.dx * cand);
      const cy = roundHalf(ep.y + vec.dy * cand);
      const needSeg = Math.hypot(cx - startPt.x, cy - startPt.y) > 0.5;
      if (
        (!needSeg ||
          (segmentClearForStub(ctx, baseEps, startPt, { x: cx, y: cy }, net) &&
            !segmentCutsUsedFlagOrPort(ctx, baseEps, startPt, { x: cx, y: cy }) &&
            !segmentCrossesForeignWire(ctx, baseEps, startPt, { x: cx, y: cy }, net))) &&
        !hasPortCollision(ctx, baseEps, wireDir, cx, cy, net)
      ) {
        stubLen = cand;
        foundClear = true;
        break;
      }
    }
    // Pass 2: straight stubs allowed to cleanly X-cross perpendicular wires while STILL avoiding flag/port text boxes
    if (!foundClear) {
      for (const cand of candidates) {
        const cx = roundHalf(ep.x + vec.dx * cand);
        const cy = roundHalf(ep.y + vec.dy * cand);
        const needSeg = Math.hypot(cx - startPt.x, cy - startPt.y) > 0.5;
        if (
          (!needSeg ||
            (segmentClearForStub(ctx, baseEps, startPt, { x: cx, y: cy }, net) &&
              !segmentCutsUsedFlagOrPort(ctx, baseEps, startPt, { x: cx, y: cy }))) &&
          !hasPortCollision(ctx, baseEps, wireDir, cx, cy, net)
        ) {
          stubLen = cand;
          foundClear = true;
          break;
        }
      }
    }
  }

  // If straight continuation past a collinear L-corner was still blocked, fall back to T-branching off the wire
  if (!foundClear && cont && inlinePortHit && (await tryTBranchPortOffWire(ctx, ep, inlinePortHit, dir, net))) {
    return;
  }

  // If straight ray is blocked (e.g. facing straight into an opposite component body like U4.2 <-> R30.1!),
  // automatically L-bend or Z-jog into open space on strict 10-grid coordinates (zero-crossing first so adjacent
  // ports like CAN_RX never hop across sibling CAN_TX!).
  if (!foundClear && ep.hasPinDirection) {
    recordPortCorridorBlocker(
      portBlockerMap,
      findBlockingPartForPort(
        ctx,
        baseEps,
        wireDir,
        roundHalf(ep.x + vec.dx * normalStub),
        roundHalf(ep.y + vec.dy * normalStub),
        net,
      ),
      wireDir,
      net,
    );
    const cornerStubs = [20, 10, 30];
    const bendPasses: Array<{ forbidCross: boolean; forbidBoxCut: boolean }> = [
      { forbidCross: true, forbidBoxCut: true },
      { forbidCross: false, forbidBoxCut: true },
      { forbidCross: false, forbidBoxCut: false },
    ];
    for (const { forbidCross, forbidBoxCut } of bendPasses) {
      for (const cs of cornerStubs) {
        const cx = roundHalf(ep.x + vec.dx * cs);
        const cy = roundHalf(ep.y + vec.dy * cs);
        if (!segmentClearForStub(ctx, ep, ep, { x: cx, y: cy }, net)) continue;
        if (forbidBoxCut && segmentCutsUsedFlagOrPort(ctx, ep, ep, { x: cx, y: cy })) continue;
        if (forbidCross && segmentCrossesForeignWire(ctx, [ep], ep, { x: cx, y: cy }, net)) continue;
        const cornerPt: Point2D = { x: cx, y: cy };
        const eps = [ep, cornerPt];
        if (vec.dy !== 0) {
          // Vertical pin blocked -> bend horizontally left/right for a super-readable horizontal NetPort!
          for (const dx of [30, -30, 40, -40, 50, -50]) {
            const tx = roundHalf(cx + dx);
            const hDir: 0 | 180 = dx > 0 ? 0 : 180;
            if (
              segmentClearForStub(ctx, eps, cornerPt, { x: tx, y: cy }, net) &&
              (!forbidBoxCut || !segmentCutsUsedFlagOrPort(ctx, eps, cornerPt, { x: tx, y: cy })) &&
              (!forbidCross || !segmentCrossesForeignWire(ctx, eps, cornerPt, { x: tx, y: cy }, net)) &&
              !hasPortCollision(ctx, eps, hDir, tx, cy, net)
            ) {
              await createWireSeg(
                ctx,
                [
                  [ep.x, ep.y, cx, cy],
                  [cx, cy, tx, cy],
                ],
                undefined,
                net,
              );
              await createPortAt(ctx, dir, net, tx, cy, portRotationAlongWire(dir, hDir), hDir);
              ctx.styleCorrections.push(
                `防撞避让: 端口 '${net}' 正前方被器件/导线阻挡，已自动 L 形侧向引出（防端口扎入器件本体）。`,
              );
              return;
            }
          }
        } else if (vec.dx !== 0) {
          // Prefer a clean 10-grid horizontal Z-jog (out -> vertical offset ±20/±30 -> horizontal stub + horizontal NetPort)
          // so adjacent 10-unit-pitch pins fan out horizontally without symbols colliding or hopping over sibling wires!
          const hDir: 0 | 180 = vec.dx > 0 ? 0 : 180;
          for (const dy of [-20, 20, -30, 30, -40, 40]) {
            const ty = roundHalf(cy + dy);
            const jogPt: Point2D = { x: cx, y: ty };
            const tx = roundHalf(cx + vec.dx * 20);
            const zEps = [ep, cornerPt, jogPt];
            if (
              segmentClearForStub(ctx, eps, cornerPt, jogPt, net) &&
              (!forbidBoxCut || !segmentCutsUsedFlagOrPort(ctx, eps, cornerPt, jogPt)) &&
              (!forbidCross || !segmentCrossesForeignWire(ctx, eps, cornerPt, jogPt, net)) &&
              segmentClearForStub(ctx, zEps, jogPt, { x: tx, y: ty }, net) &&
              (!forbidBoxCut || !segmentCutsUsedFlagOrPort(ctx, zEps, jogPt, { x: tx, y: ty })) &&
              (!forbidCross || !segmentCrossesForeignWire(ctx, zEps, jogPt, { x: tx, y: ty }, net)) &&
              !hasPortCollision(ctx, zEps, hDir, tx, ty, net)
            ) {
              await createWireSeg(
                ctx,
                [
                  [ep.x, ep.y, cx, cy],
                  [cx, cy, cx, ty],
                  [cx, ty, tx, ty],
                ],
                undefined,
                net,
              );
              await createPortAt(ctx, dir, net, tx, ty, portRotationAlongWire(dir, hDir), hDir);
              ctx.styleCorrections.push(
                `防撞避让: 端口 '${net}' 邻近端口/障碍拥挤，已自动 Z 形水平错层展开（防端口文字贴合）。`,
              );
              return;
            }
          }
          for (const dy of [30, -30, 40, -40, 50, -50]) {
            const ty = roundHalf(cy + dy);
            const vDir: 90 | 270 = dy > 0 ? 90 : 270;
            if (
              segmentClearForStub(ctx, eps, cornerPt, { x: cx, y: ty }, net) &&
              (!forbidBoxCut || !segmentCutsUsedFlagOrPort(ctx, eps, cornerPt, { x: cx, y: ty })) &&
              (!forbidCross || !segmentCrossesForeignWire(ctx, eps, cornerPt, { x: cx, y: ty }, net)) &&
              !hasPortCollision(ctx, eps, vDir, cx, ty, net)
            ) {
              await createWireSeg(
                ctx,
                [
                  [ep.x, ep.y, cx, cy],
                  [cx, cy, cx, ty],
                ],
                undefined,
                net,
              );
              await createPortAt(ctx, dir, net, cx, ty, portRotationAlongWire(dir, vDir), vDir);
              ctx.styleCorrections.push(
                `防撞避让: 端口 '${net}' 正前方被器件/导线阻挡，已自动 L 形垂直引出（防端口扎入器件本体）。`,
              );
              return;
            }
          }
        }
      }
    }
    // Last-resort straight fallback (when every clean corridor & bend failed): pick a non-shorting straight stub
    // without silently hiding the box cut (detectObjectiveVisualOverlaps will report it objectively).
    for (const cand of STRAIGHT_PORT_STUB_CANDIDATES.filter((c) => c >= minDist)) {
      const cx = roundHalf(ep.x + vec.dx * cand);
      const cy = roundHalf(ep.y + vec.dy * cand);
      const needSeg = Math.hypot(cx - startPt.x, cy - startPt.y) > 0.5;
      if (
        (!needSeg || segmentClearForStub(ctx, baseEps, startPt, { x: cx, y: cy }, net)) &&
        !hasPortCollision(ctx, baseEps, wireDir, cx, cy, net)
      ) {
        stubLen = cand;
        foundClear = true;
        break;
      }
    }
  }

  // If the port was forced to squeeze short (<=10) or jump far (>=100) because a foreign component sits right
  // in front of its default corridor (e.g. horizontal C303 at x=900 blocking U302's CAN_TX/CAN_RX), name it!
  if (ep.hasPinDirection && ((normalStub >= 20 && stubLen <= 10) || stubLen >= 100)) {
    recordPortCorridorBlocker(
      portBlockerMap,
      findBlockingPartForPort(
        ctx,
        baseEps,
        wireDir,
        roundHalf(ep.x + vec.dx * normalStub),
        roundHalf(ep.y + vec.dy * normalStub),
        net,
      ),
      wireDir,
      net,
    );
  }

  const px = roundHalf(ep.x + vec.dx * stubLen);
  const py = roundHalf(ep.y + vec.dy * stubLen);
  if (
    !foundClear &&
    (hasHardAnchorShort(ctx, baseEps, px, py, net) ||
      !segmentClearForStub(ctx, baseEps, startPt, { x: px, y: py }, net))
  ) {
    throw Error('端口无安全引出通道，已拒绝落线。');
  }
  if (Math.hypot(px - startPt.x, py - startPt.y) > 0.5) {
    await createWireSeg(ctx, [startPt.x, startPt.y, px, py], undefined, net);
  }
  await createPortAt(ctx, dir, net, px, py, safeRot, wireDir);
}

// 2. Cross-sheet / inter-block signal NetPorts FIRST (Power/GND already intercepted above)
// Placing signal NetPorts before Power/GND flags ensures multi-pin connectors (e.g. 2x10 BoosterPack
// headers J401/J402) lock down clean parallel signal ports first, and sandwiched/boundary Power/GND
// flags then see all port label boxes in `usedFlagBoxes` and route cleanly outside them!
export async function runSignalPortsStage(ctx: ConnectCtx): Promise<void> {
  const { signalPorts } = ctx;

  // Pre-compute shared parallel stub lengths for same-component, same-side single-pin NetPorts
  // so adjacent ports (e.g. UART_TX & UART_RX, SPI_CS & SPI_MISO) always line up cleanly parallel!
  const parallelGroupStubByPortIdx = new Map<number, number>();
  const singlePortsBySide = new Map<string, PreparedSinglePort[]>();

  signalPorts.forEach((p, idx) => {
    const net = str(p.net);
    const dir = p.dir === 'IN' || p.dir === 'OUT' || p.dir === 'BI' ? p.dir : 'BI';
    const rawRefs = Array.from(
      new Set([...(p.pin ? [p.pin] : []), ...(Array.isArray(p.pins) ? p.pins : [])].map((s) => s.trim()).filter(Boolean)),
    );
    if (rawRefs.length !== 1) return;
    const ep = resolveEndpoint(ctx, rawRefs[0]);
    if (!ep || !ep.hasPinDirection) return;
    const meta = ctx.pinByCoordKey.get(`${ep.x},${ep.y}`);
    if (!meta) return;
    const wireDir = normalizeRotation90(ep.rotation);
    const requestedStub =
      typeof p.stub === 'number' && Number.isFinite(p.stub)
        ? p.stub <= 0
          ? 0
          : Math.max(5, snapGrid(p.stub, 5))
        : 30;
    const vec = dirVectorFromRotation(wireDir);
    const cont = findCollinearOwnWireContinuation(ctx, ep, vec, net);
    const rx = roundHalf(ep.x + vec.dx * requestedStub);
    const ry = roundHalf(ep.y + vec.dy * requestedStub);
    if (!cont && findOwnInlineWireHit(ctx, ep, rx, ry, estimatePortBBox(wireDir, rx, ry, net), net)) return;

    const groupKey = `${meta.primitiveId}:${wireDir}`;
    const arr = singlePortsBySide.get(groupKey) ?? [];
    arr.push({
      idx,
      ep,
      startPt: cont ? cont.farTip : ep,
      baseEps: cont ? [ep, cont.farTip] : [ep],
      minDist: cont ? Math.ceil((cont.farDist + 10) / 10) * 10 : 0,
      net,
      dir,
      wireDir,
      requestedStub,
      primId: meta.primitiveId,
    });
    singlePortsBySide.set(groupKey, arr);
  });

  for (const [groupKey, grp] of singlePortsBySide.entries()) {
    if (grp.length < 2) continue;
    const vec = dirVectorFromRotation(grp[0].wireDir);
    const maxReq = Math.max(...grp.map((g) => Math.max(g.requestedStub, g.minDist)));
    const minRequired = Math.max(...grp.map((g) => g.minDist));
    const hasExplicitStub = grp.some((g) => signalPorts[g.idx]?.stub !== undefined);
    const reservedStub = !hasExplicitStub ? (ctx.reservedPowerRailCorridorBySide.get(groupKey) ?? 0) : 0;
    const desiredMin = Math.max(maxReq, reservedStub);
    const pool = Array.from(new Set([desiredMin, maxReq, ...STRAIGHT_PORT_STUB_CANDIDATES])).filter(
      (c) => c >= minRequired,
    );
    const candidates =
      reservedStub > maxReq
        ? [
            ...pool.filter((c) => c >= desiredMin).sort((a, b) => a - b),
            ...pool.filter((c) => c < desiredMin).sort((a, b) => b - a),
          ]
        : pool;
    let picked: number | null = null;
    // Pass 1: prefer zero foreign-wire crossings & zero flag/port text cuts when straight horizontal alignment is available
    for (const cand of candidates) {
      const allClearNoCross = grp.every((item) => {
        const cx = roundHalf(item.ep.x + vec.dx * cand);
        const cy = roundHalf(item.ep.y + vec.dy * cand);
        const needSeg = Math.hypot(cx - item.startPt.x, cy - item.startPt.y) > 0.5;
        return (
          (!needSeg ||
            (segmentClearForStub(ctx, item.baseEps, item.startPt, { x: cx, y: cy }, item.net) &&
              !segmentCutsUsedFlagOrPort(ctx, item.baseEps, item.startPt, { x: cx, y: cy }) &&
              !segmentCrossesForeignWire(ctx, item.baseEps, item.startPt, { x: cx, y: cy }, item.net))) &&
          !hasPortCollision(ctx, item.baseEps, item.wireDir, cx, cy, item.net)
        );
      });
      if (allClearNoCross) {
        picked = cand;
        break;
      }
    }
    // Pass 2: allow clean perpendicular X-crossing past a vertical pull-up wire (e.g. R307 at x=800)
    // while still avoiding slicing through flag/port text boxes!
    if (picked === null) {
      for (const cand of candidates) {
        const allClear = grp.every((item) => {
          const cx = roundHalf(item.ep.x + vec.dx * cand);
          const cy = roundHalf(item.ep.y + vec.dy * cand);
          const needSeg = Math.hypot(cx - item.startPt.x, cy - item.startPt.y) > 0.5;
          return (
            (!needSeg ||
              (segmentClearForStub(ctx, item.baseEps, item.startPt, { x: cx, y: cy }, item.net) &&
                !segmentCutsUsedFlagOrPort(ctx, item.baseEps, item.startPt, { x: cx, y: cy }))) &&
            !hasPortCollision(ctx, item.baseEps, item.wireDir, cx, cy, item.net)
          );
        });
        if (allClear) {
          picked = cand;
          break;
        }
      }
    }
    if (picked !== null) {
      for (const item of grp) parallelGroupStubByPortIdx.set(item.idx, picked);
    }
  }

  // Track foreign components whose body/silkscreen crowded a signal NetPort corridor (e.g. horizontal C303 too close to U302)
  const portBlockerMap = new Map<string, { dirDesc: string; nets: Set<string> }>();

  for (let pIdx = 0; pIdx < signalPorts.length; pIdx++) {
    const p = signalPorts[pIdx];
    const net = str(p.net);
    const dir = p.dir === 'IN' || p.dir === 'OUT' || p.dir === 'BI' ? p.dir : 'BI';
    const rawRefs = Array.from(
      new Set([...(p.pin ? [p.pin] : []), ...(Array.isArray(p.pins) ? p.pins : [])].map((s) => s.trim()).filter(Boolean)),
    );
    if (rawRefs.length === 0) {
      ctx.errors.push(`port (${net}): 必须提供 pin 或 pins`);
      continue;
    }

    const rawResolved: RouteEndpoint[] = [];
    for (const refStr of rawRefs) {
      const ep = resolveEndpoint(ctx, refStr);
      if (!ep) {
        ctx.errors.push(`port ${refStr} (${net}): 未找到引脚 "${refStr}"`);
      } else {
        rawResolved.push(ep);
      }
    }
    if (rawResolved.length === 0) continue;

    // Collect existing port anchors for this SAME net (placed earlier in this batch or already on canvas)
    const netUp = net.trim().toUpperCase();
    const existingSameNetAnchors: Point2D[] = [];
    for (const pv of ctx.allPortVisuals) {
      if ((pv.net ?? '').trim().toUpperCase() !== netUp) continue;
      const ub = ctx.usedFlagBoxes.find((u) => (pv.id && u.id === pv.id) || (
        Math.abs(u.box.minX - pv.box.minX) < 1 &&
        Math.abs(u.box.minY - pv.box.minY) < 1 &&
        Math.abs(u.box.maxX - pv.box.maxX) < 1 &&
        Math.abs(u.box.maxY - pv.box.maxY) < 1
      ));
      if (ub?.anchor) existingSameNetAnchors.push(ub.anchor);
    }

    const deduped = dedupeAlreadyWiredPortEndpoints(
      ctx.drawnWires,
      rawResolved,
      net,
      dir,
      existingSameNetAnchors,
    );
    for (const grp of deduped.collapsedGroups) {
      const labels = grp
        .map((ep) => {
          const meta = ctx.pinByCoordKey.get(`${ep.x},${ep.y}`);
          return meta ? `${meta.designator}.${meta.pinNumber}` : `(${ep.x},${ep.y})`;
        })
        .join('/');
      ctx.styleCorrections.push(
        `去重优化: 网络 '${net}' 的 ${grp.length} 个引脚${labels ? `（${labels}）` : ''}已在同组导线物理连通，仅保留 1 个跨页端口避免重复堆叠。`,
      );
    }
    if (deduped.skippedAlreadyCovered.length > 0 && deduped.kept.length === 0) {
      ctx.styleCorrections.push(
        `去重优化: 网络 '${net}' 所在物理连通组已挂接同名跨页端口，已跳过重复端口放置。`,
      );
      continue;
    }
    const resolved = deduped.kept;
    if (resolved.length === 0) continue;

    try {
      for (const ep of resolved) checkSymbolNet(ctx, ep, net);
      if (resolved.length === 1) {
        await placeSingleSignalPort(
          ctx,
          portBlockerMap,
          resolved[0],
          dir,
          net,
          p.stub,
          p.rotation,
          parallelGroupStubByPortIdx.get(pIdx),
        );
      } else {
        const byRot = new Map<number, RouteEndpoint[]>();
        for (const ep of resolved) {
          const r = normalizeRotation90(ep.rotation);
          const arr = byRot.get(r) ?? [];
          arr.push(ep);
          byRot.set(r, arr);
        }

        // Special smart case: 2 nearby pins with DIFFERENT directions (e.g. U4.2 DOWN + R30.1 UP for ONEWIRE_DQ!) ->
        // connect them with ONE clean wire and T-branch ONE single readable NetPort sideways instead of stabbing 2 ports into each other!
        if (resolved.length === 2 && byRot.size === 2) {
          const [epA, epB] = resolved;
          const dist = Math.hypot(epA.x - epB.x, epA.y - epB.y);
          const aId = ctx.pinByCoordKey.get(`${epA.x},${epA.y}`)?.primitiveId;
          const bId = ctx.pinByCoordKey.get(`${epB.x},${epB.y}`)?.primitiveId;
          const faces = (pt: RouteEndpoint, target: RouteEndpoint) => {
            const v = dirVectorFromRotation(pt.rotation);
            return v.dx * (target.x - pt.x) + v.dy * (target.y - pt.y) > 0;
          };
          if (dist <= 220 && aId && bId && aId !== bId && faces(epA, epB) && faces(epB, epA)) {
            const wireNetUp = net.toUpperCase();
            const bodyObstacles = ctx.obstacles.map((obs) => {
              const padded = expandBBox(obs.bodyBBox, 4);
              const containsEp =
                (epA.x >= padded.minX && epA.x <= padded.maxX && epA.y >= padded.minY && epA.y <= padded.maxY) ||
                (epB.x >= padded.minX && epB.x <= padded.maxX && epB.y >= padded.minY && epB.y <= padded.maxY);
              return containsEp ? obs.bodyBBox : padded;
            });
            const avoidWires: Array<[Point2D, Point2D]> = ctx.drawnWires
              .filter(
                (seg) =>
                  !(seg.net && seg.net === wireNetUp) &&
                  !pointOnSegment(epA, seg.a, seg.b, 0.5) &&
                  !pointOnSegment(epB, seg.a, seg.b, 0.5),
              )
              .map((seg) => [seg.a, seg.b]);
            const line = routeOrthogonalWire(epA, epB, {
              bodyObstacles: [...bodyObstacles, ...ctx.pinLegs],
              forbiddenPins: ctx.allPinPoints,
              avoidWireSegments: avoidWires,
            });
            const segs = extractRawWireSegments(line);
            if (
              !segs.length ||
              !segs.every(
                ([a, b]) =>
                  segmentClearForStub(ctx, resolved, a, b, net) &&
                  !segmentCutsUsedFlagOrPort(ctx, resolved, a, b),
              )
            ) {
              for (const ep of resolved) {
                await placeSingleSignalPort(ctx, portBlockerMap, ep, dir, net, p.stub, p.rotation);
              }
              continue;
            }
            await createWireSeg(ctx, line, undefined, net);
            // Pick the longest segment of the connecting wire to T-branch ONE clean NetPort off it
            let bestSeg: TrackedWireSegment | undefined;
            let bestLen = -1;
            for (const [sa, sb] of segs) {
              const len = Math.abs(sb.x - sa.x) + Math.abs(sb.y - sa.y);
              if (len > bestLen) {
                bestLen = len;
                bestSeg = { a: sa, b: sb, net: wireNetUp };
              }
            }
            if (bestSeg && (await tryTBranchPortOffWire(ctx, epA, bestSeg, dir, net))) {
              continue;
            }
            // Fallback: single collision-safe port on epA
            await placeSingleSignalPort(ctx, portBlockerMap, epA, dir, net, p.stub, p.rotation);
            continue;
          }
        }

        for (const [rot, side] of byRot) {
          for (const grp of localGroups(ctx, side, rot, false)) {
            if (grp.length > 1 && (await trySharedBus(ctx, grp, rot, net, { port: dir }, p.stub, p.rotation))) {
              continue;
            }
            for (const ep of grp) {
              await placeSingleSignalPort(ctx, portBlockerMap, ep, dir, net, p.stub, p.rotation);
            }
          }
        }
      }
    } catch (err) {
      ctx.errors.push(`port ${rawRefs.join(',')} (${net}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  for (const [ref, info] of portBlockerMap.entries()) {
    const netList = Array.from(info.nets).slice(0, 4).join('、');
    ctx.styleWarnings.push(
      `端口走廊拥挤告警: 端口 ${netList} 正前方被器件 ${ref} 阻挡（已临时回缩/避让）；建议调用 eda_sch_edit(action="modify", cleanup_wires=true) 将 ${ref} 沿外侧${info.dirDesc}（距 IC 引脚 >= 140 留足端口体+文字宽度）或改竖放至 IC 上/下方。`,
    );
  }
}
