import {
  dirVectorFromRotation,
  normalizeRotation90,
  type Point2D,
  roundHalf,
  type RouteEndpoint,
} from '../../edaGeometry.js';
import { flagRotationAlongWire, portRotationAlongWire, snapBetween } from '../wireNormalize.js';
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

// A matching direction alone is not a bus. Split by symbol and adjacent side pins.
// Retain the explicit, aligned shunt decoupling/protection row convention (e.g. D1 TVS + C1/C2 or 6-cap bank C2..C7).
export function localGroups(
  ctx: ConnectCtx,
  eps: RouteEndpoint[],
  rot: number,
  allowCapRow: boolean,
): RouteEndpoint[][] {
  const horizontal = rot === 0 || rot === 180;
  const along = (p: Point2D) => (horizontal ? p.y : p.x);
  const meta = (p: Point2D) => ctx.pinByCoordKey.get(`${p.x},${p.y}`);
  const sorted = [...eps].sort((a, b) => along(a) - along(b));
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
  for (const step of new Set([Math.max(10, stub ?? (port ? 30 : 20)), 20, 30, 40, 50, 60, 10, 5])) {
    const axis = roundHalf(edge + sign * step);
    const at = (n: number) => (horiz ? { x: axis, y: n } : { x: n, y: axis });
    const bus: [Point2D, Point2D][] = group.map((p, i) => [p, at(lateral[i])]);
    if (hi > lo) bus.push([at(lo), at(hi)]);
    if (!bus.every(([a, b]) => clear(a, b))) continue;
    const tees: Array<[Point2D, number, number]> = [];
    if (horiz && kind && kind !== 'NET') {
      const up = forcedDir !== undefined ? forcedDir === 90 : kind === 'VCC';
      const wantVert = forcedDir === undefined || forcedDir === 90 || forcedDir === 270;
      if (wantVert) {
        const blockingPins = sameSidePins.filter((p) => (up ? p.y > hi : p.y < lo));
        if (blockingPins.length === 0) {
          tees.push([at(up ? hi : lo), up ? 90 : 270, 20]);
          tees.push([at(up ? hi : lo), up ? 90 : 270, 30]);
        } else {
          // Pins sit above/below on the same IC edge (e.g. U13 pins 3/4 VDD with pins 1/2 above):
          // prefer a clean vertical riser clearing those sibling pins upright rather than laying VCC sideways (rot=90°)!
          const farthestY = up
            ? Math.max(...blockingPins.map((p) => p.y))
            : Math.min(...blockingPins.map((p) => p.y));
          const baseReach = Math.ceil((Math.abs(farthestY - (up ? hi : lo)) + 20) / 10) * 10;
          if (baseReach <= 90) {
            tees.push([at(up ? hi : lo), up ? 90 : 270, baseReach]);
            if (baseReach + 10 <= 90) tees.push([at(up ? hi : lo), up ? 90 : 270, baseReach + 10]);
          }
        }
      }
    }
    if (kind === 'NET') {
      tees.push([at(horiz ? mid : hi), horiz ? rot : 0, Math.max(50, net.length * 6)]);
    } else if (!lockOrientation || forcedDir === undefined || forcedDir === rot) {
      for (const pos of new Set([mid, hi, lo])) tees.push([at(pos), rot, horiz || port ? 20 : 10]);
    }
    for (const [from, dir, len] of tees) {
      const v = dirVectorFromRotation(dir);
      const tip = { x: roundHalf(from.x + v.dx * len), y: roundHalf(from.y + v.dy * len) };
      if (!clear(from, tip) || hasHardAnchorShort(ctx, group, tip.x, tip.y, net)) continue;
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
      for (const [a, b] of bus) await createWireSeg(ctx, [a.x, a.y, b.x, b.y], undefined, net);
      await createWireSeg(ctx, [from.x, from.y, tip.x, tip.y], kind === 'NET' ? net : undefined, net);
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
  ctx.styleCorrections.push(`网络 '${net}' 共用通道受阻，已拆为独立引出。`);
  return false;
}
