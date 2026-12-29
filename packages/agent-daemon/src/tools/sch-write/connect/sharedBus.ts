import {
  type BBox,
  dirVectorFromRotation,
  normalizeRotation90,
  type Point2D,
  pointOnSegment,
  roundHalf,
  type RouteEndpoint,
} from '../../edaGeometry.js';
import { estimateFlagBBox, flagRotationAlongWire, portRotationAlongWire, snapBetween } from '../wireNormalize.js';
import type { ConnectCtx, PendingFlagTask } from './context.js';
import {
  hasFlagCollision,
  hasHardAnchorShort,
  hasPortCollision,
  segmentClearForStub,
  segmentCutsUsedFlagOrPort,
} from './geometryGuards.js';
import { createFlagAt, createPortAt, createWireSeg, resolveAlignedFlagRot } from './primitives.js';

export function resolveAlignedPortRotation(
  ctx: ConnectCtx,
  dir: 'IN' | 'OUT' | 'BI',
  wireDir: number,
  explicit: number | undefined,
  hasWireDir: boolean,
  net: string,
): 0 | 90 | 180 | 270 {
  if (!hasWireDir) {
    return typeof explicit === 'number' && Number.isFinite(explicit)
      ? normalizeRotation90(explicit)
      : 0;
  }
  const natural = portRotationAlongWire(dir, wireDir);
  if (typeof explicit === 'number' && Number.isFinite(explicit)) {
    const req = normalizeRotation90(explicit);
    if (req !== natural) {
      ctx.styleCorrections.push(
        `方向自动对齐: 端口 '${net}'(${dir}) 指定的 rotation=${req}° 未顺着导线出口方向(${normalizeRotation90(wireDir)}°)，已自动调整为顺线朝外 ${natural}°（防端口倒转/扎件）。`,
      );
    }
  }
  return natural;
}

// A matching direction alone is not a bus. Split by symbol and adjacent side pins,
// EXCEPT:
// - Aligned shunt decoupling/protection rows (e.g. D1 TVS + C1/C2 or 6-cap bank C2..C7) when `allowCapRow=true`.
// - Same-component horizontal-side Power/GND vertical rails (e.g. RK808-D / Core1106 / RK3399) when
//   `allowSameCompSideRail=true`, so all same-net power/GND pins on one IC edge share ONE crisp vertical trunk!
export function localGroups(
  ctx: ConnectCtx,
  eps: RouteEndpoint[],
  rot: number,
  allowCapRow: boolean,
  allowSameCompSideRail = false,
): RouteEndpoint[][] {
  const horizontal = rot === 0 || rot === 180;
  const along = (p: Point2D) => (horizontal ? p.y : p.x);
  const meta = (p: Point2D) => ctx.pinByCoordKey.get(`${p.x},${p.y}`);
  const sorted = [...eps].sort((a, b) => along(a) - along(b));
  if (allowSameCompSideRail && horizontal) {
    const byComp = new Map<string, RouteEndpoint[]>();
    const loose: RouteEndpoint[] = [];
    for (const ep of sorted) {
      const id = meta(ep)?.primitiveId;
      if (id) {
        let g = byComp.get(id);
        if (!g) {
          g = [];
          byComp.set(id, g);
        }
        g.push(ep);
      } else {
        loose.push(ep);
      }
    }
    const groups: RouteEndpoint[][] = [];
    for (const [id, compEps] of byComp.entries()) {
      const sidePins = ctx.pinsByCompSide.get(`${id}:${rot}`) ?? [];
      if (compEps.length >= 2 && (sidePins.length >= 10 || compEps.length >= 3)) {
        groups.push(compEps);
      } else {
        let prevIdx = -999;
        let run: RouteEndpoint[] = [];
        for (const ep of compEps) {
          const idx = ctx.sidePinIndexMap.get(`${id}:${rot}:${ep.x},${ep.y}`) ?? -999;
          if (run.length > 0 && idx === prevIdx + 1) {
            run.push(ep);
          } else {
            if (run.length > 0) groups.push(run);
            run = [ep];
          }
          prevIdx = idx;
        }
        if (run.length > 0) groups.push(run);
      }
    }
    for (const ep of loose) groups.push([ep]);
    return groups;
  }
  if (allowCapRow && !horizontal && sorted.length >= 2) {
    const isCapRowCandidate = (p: Point2D): boolean => {
      const m = meta(p);
      const des = m?.designator ?? '';
      const obs = m?.primitiveId ? ctx.obstacles.find((o) => o.primitiveId === m.primitiveId) : undefined;
      return /^(?:C|D|TVS|ESD|Z)\d/i.test(des) && (!obs || obs.pinCount === 2);
    };
    if (
      sorted.every(
        (p, i) =>
          isCapRowCandidate(p) &&
          Math.abs(p.y - sorted[0].y) <= 20 &&
          (!i || p.x - sorted[i - 1].x <= 100),
      ) &&
      sorted.at(-1)!.x - sorted[0].x <= 640
    ) {
      return [sorted];
    }
    // Also extract aligned cap-row clusters when non-cap pins (e.g. R1.2) or other Y rows share the same flag list
    const capCands = sorted.filter(isCapRowCandidate);
    if (capCands.length >= 2) {
      const yBands: RouteEndpoint[][] = [];
      for (const p of capCands) {
        const band = yBands.find((b) => Math.abs(p.y - b[0].y) <= 20);
        if (band) band.push(p);
        else yBands.push([p]);
      }
      const capGroups: RouteEndpoint[][] = [];
      const claimed = new Set<RouteEndpoint>();
      for (const band of yBands) {
        band.sort((a, b) => a.x - b.x);
        let run: RouteEndpoint[] = [];
        const flushRun = () => {
          if (run.length >= 2) {
            capGroups.push(run);
            for (const r of run) claimed.add(r);
          }
          run = [];
        };
        for (const p of band) {
          if (
            run.length === 0 ||
            (p.x - run[run.length - 1].x <= 100 && p.x - run[0].x <= 640)
          ) {
            run.push(p);
          } else {
            flushRun();
            run.push(p);
          }
        }
        flushRun();
      }
      if (capGroups.length > 0) {
        const groups: RouteEndpoint[][] = [...capGroups];
        const last = new Map<string, { group: RouteEndpoint[]; idx: number }>();
        for (const ep of sorted) {
          if (claimed.has(ep)) continue;
          const id = meta(ep)?.primitiveId;
          const idx = ctx.sidePinIndexMap.get(`${id}:${rot}:${ep.x},${ep.y}`);
          const prev = id && last.get(id);
          if (prev && idx === prev.idx + 1) {
            prev.group.push(ep);
            prev.idx = idx;
          } else {
            const group = [ep];
            groups.push(group);
            if (id && idx !== undefined) last.set(id, { group, idx });
          }
        }
        return groups;
      }
    }
  }
  const groups: RouteEndpoint[][] = [];
  const last = new Map<string, { group: RouteEndpoint[]; idx: number }>();
  for (const ep of sorted) {
    const id = meta(ep)?.primitiveId;
    const idx = ctx.sidePinIndexMap.get(`${id}:${rot}:${ep.x},${ep.y}`);
    const prev = id && last.get(id);
    if (prev && idx === prev.idx + 1) {
      prev.group.push(ep);
      prev.idx = idx;
    } else {
      const group = [ep];
      groups.push(group);
      if (id && idx !== undefined) last.set(id, { group, idx });
    }
  }
  return groups;
}

// Validate the complete candidate (drops, trunk, tee, anchor and symbol) before
// the first bridge write. Exhaustion returns false so callers can use local stubs.
export async function trySharedBus(
  ctx: ConnectCtx,
  group: RouteEndpoint[],
  rot: number,
  net: string,
  symbol: { flag: PendingFlagTask['kind']; source: string } | { port: 'IN' | 'OUT' | 'BI' },
  stub?: number,
  rotation?: number,
  lockOrientation = false,
  forcedDir?: 0 | 90 | 180 | 270,
): Promise<boolean> {
  const vec = dirVectorFromRotation(rot);
  const horiz = vec.dx !== 0;
  const sign = vec.dx || vec.dy;
  const axial = group.map((p) => (horiz ? p.x : p.y));
  const lateral = group.map((p) => (horiz ? p.y : p.x));
  const edge = sign > 0 ? Math.max(...axial) : Math.min(...axial);
  const lo = Math.min(...lateral);
  const hi = Math.max(...lateral);
  const mid = snapBetween((lo + hi) / 2, lo, hi, 5);
  const port = 'port' in symbol;
  const kind = !port ? symbol.flag : undefined;
  const clear = (a: Point2D, b: Point2D) =>
    segmentClearForStub(ctx, group, a, b, net) && !segmentCutsUsedFlagOrPort(ctx, group, a, b);
  const ownerPid = ctx.pinByCoordKey.get(`${group[0].x},${group[0].y}`)?.primitiveId;
  const sameSidePins = ownerPid
    ? ctx.allPins.filter((p) => p.primitiveId === ownerPid && normalizeRotation90(p.rotation) === rot)
    : [];
  const isHorizPowerRail = horiz && Boolean(kind && kind !== 'NET');
  const groupKeySet = new Set(group.map((p) => `${p.x},${p.y}`));
  const ncUpperSet = new Set(ctx.noConnectPins.map((s) => s.trim().toUpperCase()));
  const isLocalGapSafeFromSiblingPins = (fbox: BBox): boolean => {
    for (const p of sameSidePins) {
      const pk = `${p.x},${p.y}`;
      if (groupKeySet.has(pk)) continue;
      if (p.y < fbox.minY - 5 || p.y > fbox.maxY + 5) continue;
      // Never drop a local mid-side flag across a sibling pin still waiting for a flag in this call
      if (ctx.pendingFlagPinCoordKeys.has(pk)) return false;
      // Explicit NC pins are permanently open space (e.g. pins 85..88 above D5V)
      if (ncUpperSet.has(`${p.designator}.${p.pinNumber}`.toUpperCase())) continue;
      // Require the sibling pin to ALREADY be wired on an inner lane (since `hasFlagCollision` already
      // proved its wire does not reach `fbox`); an unwired non-NC pin may be wired in a later block!
      const alreadyWired = ctx.drawnWires.some((w) => pointOnSegment(p, w.a, w.b, 0.5));
      if (!alreadyWired) return false;
    }
    return true;
  };

  interface RiserCand {
    segs: Array<[Point2D, Point2D]>;
    tip: Point2D;
    dir: number;
    isLocalGap?: boolean;
  }

  const steps = isHorizPowerRail
    ? Array.from(
        new Set([
          Math.max(10, stub ?? 20),
          20,
          30,
          40,
          50,
          60,
          70,
          80,
          90,
          100,
          10,
          120,
          140,
          160,
          180,
          200,
          5,
        ]),
      )
    : Array.from(new Set([Math.max(10, stub ?? (port ? 30 : 20)), 20, 30, 40, 50, 60, 70, 80, 10, 5]));

  // For horizontal multi-pin power/GND rails:
  // 1) If far from the IC top/bottom edge (>= 80 units away), first scan compact inner steps (<= 80) for a
  //    provably safe local open gap (e.g. D5V above pins 79..81 where upper pins are inner-GND or NC).
  // 2) Next exhaust ALL upright (90°/270°) full-sky lanes & sky L-jogs across every `step`.
  // 3) ONLY if every upright lane fails, fall back to sideways (0°/180°).
  const upRail = forcedDir !== undefined ? forcedDir === 90 : kind === 'VCC';
  const railAnchorY = upRail ? hi : lo;
  const railBlockingPins = isHorizPowerRail
    ? sameSidePins.filter((p) => (upRail ? p.y > hi : p.y < lo))
    : [];
  const railFarthestDist =
    railBlockingPins.length > 0
      ? Math.abs(
          (upRail
            ? Math.max(...railBlockingPins.map((p) => p.y))
            : Math.min(...railBlockingPins.map((p) => p.y))) - railAnchorY,
        )
      : 0;
  type RailPass = 'local_gap' | 'upright' | 'sideways';
  const passes: RailPass[] = isHorizPowerRail
    ? railFarthestDist >= 80
      ? ['local_gap', 'upright', 'sideways']
      : ['upright', 'sideways']
    : ['sideways'];
  for (const passMode of passes) {
    const passSteps = passMode === 'local_gap' ? steps.filter((s) => s >= 20 && s <= 80) : steps;
    for (const step of passSteps) {
      const axis = roundHalf(edge + sign * step);
      const at = (n: number) => (horiz ? { x: axis, y: n } : { x: n, y: axis });
      const bus: [Point2D, Point2D][] = group.map((p, i) => [p, at(lateral[i])]);
      if (hi > lo) bus.push([at(lo), at(hi)]);
      if (!bus.every(([a, b]) => clear(a, b))) continue;
      const risers: RiserCand[] = [];
      if (isHorizPowerRail && passMode !== 'sideways') {
        const up = upRail;
        const wantVert = forcedDir === undefined || forcedDir === 90 || forcedDir === 270;
        if (wantVert) {
          const vDir = up ? 90 : 270;
          const vSign = up ? 1 : -1;
          const anchorY = railAnchorY;
          const fromPt = at(anchorY);
          const blockingPins = railBlockingPins;
          if (passMode === 'local_gap') {
            for (const rise of [20, 30]) {
              const tip = { x: axis, y: roundHalf(anchorY + vSign * rise) };
              risers.push({ segs: [[fromPt, tip]], tip, dir: vDir, isLocalGap: true });
            }
          } else {
            const ownerObs = ownerPid ? ctx.obstacles.find((o) => o.primitiveId === ownerPid) : undefined;
            const pushSkyJogs = (clearRefY: number) => {
              // 1) Outward jogs first (away from IC body & designator/value silkscreen)
              for (const skyClear of [10, 20, 30]) {
                const turnY = roundHalf(clearRefY + vSign * skyClear);
                const p1 = { x: axis, y: turnY };
                for (const jog of [30, 40, 50, 60, 70, 80, 90, 100, 110, 120, 130, 140, 150, 160, 180]) {
                  const p2 = { x: roundHalf(axis + sign * jog), y: turnY };
                  for (const vTip of [10, 20]) {
                    const tip = { x: p2.x, y: roundHalf(turnY + vSign * vTip) };
                    risers.push({
                      segs: [
                        [fromPt, p1],
                        [p1, p2],
                        [p2, tip],
                      ],
                      tip,
                      dir: vDir,
                    });
                  }
                }
              }
              // 2) Inward jogs over IC top/bottom sky ONLY well clear of body border & Ref/Value text (+20..30)
              const bodyEdgeY = ownerObs ? (up ? ownerObs.bodyBBox.maxY : ownerObs.bodyBBox.minY) : clearRefY;
              const safeInwardRefY = up ? Math.max(clearRefY, bodyEdgeY) : Math.min(clearRefY, bodyEdgeY);
              for (const skyClear of [20, 30, 40]) {
                const turnY = roundHalf(safeInwardRefY + vSign * skyClear);
                const p1 = { x: axis, y: turnY };
                for (const jog of [-30, -40, -50, -60, -80, -100]) {
                  const p2 = { x: roundHalf(axis + sign * jog), y: turnY };
                  for (const vTip of [10, 20]) {
                    const tip = { x: p2.x, y: roundHalf(turnY + vSign * vTip) };
                    risers.push({
                      segs: [
                        [fromPt, p1],
                        [p1, p2],
                        [p2, tip],
                      ],
                      tip,
                      dir: vDir,
                    });
                  }
                }
              }
            };
            if (blockingPins.length === 0) {
              for (const rise of [20, 30, 40, 50, 60]) {
                const tip = { x: axis, y: roundHalf(anchorY + vSign * rise) };
                risers.push({ segs: [[fromPt, tip]], tip, dir: vDir });
              }
              pushSkyJogs(anchorY);
            } else {
              // 1) Local open gap (when distance < 80, still try short rise before sky escape)
              if (railFarthestDist < 80) {
                for (const rise of [20, 30]) {
                  const tip = { x: axis, y: roundHalf(anchorY + vSign * rise) };
                  risers.push({ segs: [[fromPt, tip]], tip, dir: vDir, isLocalGap: true });
                }
              }
              // 2) Full straight sky escape past all sibling pins on this IC edge (scales to 68-pin PMIC & 828-pin SoC!)
              const farthestY = up
                ? Math.max(...blockingPins.map((p) => p.y))
                : Math.min(...blockingPins.map((p) => p.y));
              const sideSpan =
                sameSidePins.length >= 2
                  ? Math.max(...sameSidePins.map((p) => p.y)) - Math.min(...sameSidePins.map((p) => p.y))
                  : 0;
              const maxReach = Math.max(240, sideSpan + 100);
              const baseReach = Math.ceil((Math.abs(farthestY - anchorY) + 20) / 10) * 10;
              for (const extra of [0, 10, 20, 30, 40]) {
                const reach = baseReach + extra;
                if (reach <= maxReach) {
                  const tip = { x: axis, y: roundHalf(anchorY + vSign * reach) };
                  risers.push({ segs: [[fromPt, tip]], tip, dir: vDir });
                }
              }
              // 3) Sky L-jog when another parallel VCC/GND rail already occupies the sky directly above `axis`
              pushSkyJogs(farthestY);
            }
          }
        }
      } else if (kind === 'NET') {
        const fromPt = at(horiz ? mid : hi);
        const dir = horiz ? rot : 0;
        const len = Math.max(50, net.length * 6);
        const v = dirVectorFromRotation(dir);
        const tip = { x: roundHalf(fromPt.x + v.dx * len), y: roundHalf(fromPt.y + v.dy * len) };
        risers.push({ segs: [[fromPt, tip]], tip, dir });
      } else if (!lockOrientation || forcedDir === undefined || forcedDir === rot) {
        const len = horiz || port ? 20 : 10;
        const v = dirVectorFromRotation(rot);
        for (const pos of new Set([mid, hi, lo])) {
          const fromPt = at(pos);
          const tip = { x: roundHalf(fromPt.x + v.dx * len), y: roundHalf(fromPt.y + v.dy * len) };
          risers.push({ segs: [[fromPt, tip]], tip, dir: rot });
        }
      }

      for (const cand of risers) {
        const { segs, tip, dir, isLocalGap } = cand;
        if (!segs.every(([a, b]) => clear(a, b)) || hasHardAnchorShort(ctx, group, tip.x, tip.y, net)) continue;
        const candFlagRot =
          !port && kind && kind !== 'NET'
            ? lockOrientation && forcedDir !== undefined
              ? flagRotationAlongWire(kind, forcedDir)
              : flagRotationAlongWire(kind, dir)
            : 0;
        if (
          port
            ? hasPortCollision(ctx, group, dir, tip.x, tip.y, net)
            : kind && kind !== 'NET' && hasFlagCollision(ctx, group, kind, tip.x, tip.y, candFlagRot, net)
        ) {
          continue;
        }
        if (isLocalGap && kind && kind !== 'NET') {
          const fbox = estimateFlagBBox(kind, tip.x, tip.y, candFlagRot, net);
          if (!isLocalGapSafeFromSiblingPins(fbox)) continue;
        }
        for (const [a, b] of bus) await createWireSeg(ctx, [a.x, a.y, b.x, b.y], undefined, net);
        for (const [a, b] of segs) {
          await createWireSeg(ctx, [a.x, a.y, b.x, b.y], kind === 'NET' ? net : undefined, net);
        }
        if ('port' in symbol) {
          await createPortAt(
            ctx,
            symbol.port,
            net,
            tip.x,
            tip.y,
            resolveAlignedPortRotation(ctx, symbol.port, dir, rotation, true, net),
            dir,
          );
        } else if (symbol.flag !== 'NET') {
          const aligned = resolveAlignedFlagRot(
            ctx,
            symbol.flag,
            dir,
            rotation,
            true,
            symbol.source,
            net,
            lockOrientation,
          );
          await createFlagAt(ctx, symbol.flag, net, tip.x, tip.y, aligned, symbol.source, dir === 90);
        }
        return true;
      }
    }
  }
  ctx.styleCorrections.push(`网络 '${net}' 共用通道受阻，已拆为独立引出。`);
  return false;
}
