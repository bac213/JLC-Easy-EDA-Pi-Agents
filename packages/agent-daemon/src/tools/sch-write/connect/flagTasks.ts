import { normalizeRotation90, type RouteEndpoint } from '../../edaGeometry.js';
import { classifyPowerOrGroundNet } from '../../schNetClassifier.js';
import { analyzeHorizontalPinCrowding, parseCoordEndpoint, snapGrid, str } from '../geometryAndDevices.js';
import { flagRotationAlongWire, inferFlagType, orientationToWireDir, type PortSpecInput } from '../wireNormalize.js';
import { remapBatchBareFlagCoord } from './batchWires.js';
import { type ConnectCtx, type PendingFlagTask, resolveEndpoint, resolveFlagEndpoints } from './context.js';
import { placeFlagEndpoints } from './flagPlacer.js';

// Normalize all flag requests (including Power/GND intercepted from `ports`) and auto-coalesce adjacent same-net pins
export function prepareFlagTasks(ctx: ConnectCtx): void {
  const pendingFlagTasks: PendingFlagTask[] = [];

  for (const f of ctx.flags) {
    const net = str(f.net);
    if (!net) {
      ctx.errors.push(`flag ${f.pin ?? f.at ?? f.on_wire ?? (f.pins ?? []).join(',')}: 缺少 net 名称`);
      continue;
    }
    const railKind = classifyPowerOrGroundNet(net);
    if (f.type === 'NET' && railKind) {
      ctx.styleCorrections.push(
        `规范纠偏: 电源/地网络 '${net}' 不应使用普通网络标签 (type='NET')，已自动改为标准 ${railKind} 电源/地符号。`,
      );
    }
    const kind = inferFlagType(net, f.type);
    if (kind === 'NET' && !f.type) {
      ctx.styleWarnings.push(
        `网络 '${net}' 未命中标准电源/地命名规范（如 VDD_*/AVDD_*/VEE_*/GND/AGND_*），已按导线网名标号处理；若为电源/地请改用规范名或显式传 type='VCC'|'GND'|'AGND'|'PGND'。`,
      );
    }
    const forcedDir = orientationToWireDir(f.orientation);
    const lockOrientation = forcedDir !== undefined;
    const effectiveRot =
      lockOrientation && kind !== 'NET' && forcedDir !== undefined
        ? flagRotationAlongWire(kind, forcedDir)
        : f.rotation;

    // Support explicit coordinate anchor (`at: "x,y"`) or wire anchor (`on_wire: "<wire_id>"`)
    if (f.at?.trim() || f.on_wire?.trim()) {
      let anchorEp: RouteEndpoint | null = null;
      let anchorLabel = '';
      if (f.at?.trim()) {
        const rawEp = parseCoordEndpoint(f.at.trim());
        anchorLabel = f.at.trim();
        if (!rawEp) {
          ctx.errors.push(`flag (${net}): at "${f.at}" 不是合法坐标格式 "x,y"`);
          continue;
        }
        const synced = remapBatchBareFlagCoord(ctx, rawEp, net);
        if (synced.changed) {
          anchorEp = { ...rawEp, x: synced.x, y: synced.y };
          anchorLabel = `${synced.x},${synced.y}`;
          ctx.styleCorrections.push(
            `旗标坐标同步: '${net}' at (${rawEp.x},${rawEp.y}) 已随同批导线 10 栅格规整同步至 (${synced.x},${synced.y})，防断网悬空。`,
          );
        } else {
          anchorEp = rawEp;
        }
      } else if (f.on_wire?.trim()) {
        const wid = f.on_wire.trim();
        const segs = ctx.existingWiresById.get(wid);
        if (!segs || segs.length === 0) {
          ctx.errors.push(`flag (${net}): on_wire "${wid}" 未找到对应导线`);
          continue;
        }
        const bestSeg = segs.reduce((best, cur) =>
          Math.hypot(cur[0].x - cur[1].x, cur[0].y - cur[1].y) >
          Math.hypot(best[0].x - best[1].x, best[0].y - best[1].y)
            ? cur
            : best,
        );
        const mx = snapGrid((bestSeg[0].x + bestSeg[1].x) / 2, 5);
        const my = snapGrid((bestSeg[0].y + bestSeg[1].y) / 2, 5);
        anchorEp = { x: mx, y: my, rotation: forcedDir ?? 0, hasPinDirection: false };
        anchorLabel = `wire:${wid}@(${mx},${my})`;
      }
      if (anchorEp) {
        pendingFlagTasks.push({
          net,
          kind,
          resolved: [anchorEp],
          rawRefs: [anchorLabel],
          stub: f.stub ?? 0,
          rotation: effectiveRot,
          bend_y: f.bend_y,
          lockOrientation,
          forcedDir,
          explicitGroup: false,
        });
      }
      continue;
    }

    const rawRefs = Array.from(
      new Set([...(f.pin ? [f.pin] : []), ...(Array.isArray(f.pins) ? f.pins : [])].map((s) => s.trim()).filter(Boolean)),
    );
    if (rawRefs.length === 0) {
      ctx.errors.push(`flag (${net}): 必须提供 pin、pins、at 或 on_wire`);
      continue;
    }

    const resolved: RouteEndpoint[] = [];
    const validRefs: string[] = [];
    let multiSubPartExpanded = false;
    for (const refStr of rawRefs) {
      const eps = resolveFlagEndpoints(ctx, refStr);
      if (eps.length === 0) {
        ctx.errors.push(`flag ${refStr} (${net}): 未找到引脚 "${refStr}"`);
      } else if (eps.length > 1) {
        // Multi-part component sharing the same designator+pin (e.g. U8.1 & U8.2 both having pin 8):
        // emit one independent local flag task per sub-part so they stay locally decoupled without cross-sheet long wires!
        multiSubPartExpanded = true;
        for (const ep of eps) {
          pendingFlagTasks.push({
            net,
            kind,
            resolved: [ep],
            rawRefs: [refStr],
            stub: f.stub,
            rotation: effectiveRot,
            bend_y: f.bend_y,
            lockOrientation,
            forcedDir,
            explicitGroup: false,
          });
        }
      } else {
        resolved.push(eps[0]);
        validRefs.push(refStr);
      }
    }
    if (resolved.length === 0) continue;

    pendingFlagTasks.push({
      net,
      kind,
      resolved,
      rawRefs: validRefs,
      stub: f.stub,
      rotation: effectiveRot,
      bend_y: f.bend_y,
      lockOrientation,
      forcedDir,
      explicitGroup: !multiSubPartExpanded && resolved.length > 1,
    });
  }

  // Intercept Power/GND mistakenly placed in `ports` early so they can also coalesce cleanly with `flags`!
  const signalPorts: PortSpecInput[] = [];
  for (const p of ctx.ports) {
    const net = str(p.net);
    if (!net) {
      ctx.errors.push(`port ${p.pin ?? (p.pins ?? []).join(',')}: 缺少 net 名称`);
      continue;
    }
    const railKind = classifyPowerOrGroundNet(net);
    if (!railKind) {
      signalPorts.push(p);
      continue;
    }

    const rawRefs = Array.from(
      new Set([...(p.pin ? [p.pin] : []), ...(Array.isArray(p.pins) ? p.pins : [])].map((s) => s.trim()).filter(Boolean)),
    );
    if (rawRefs.length === 0) {
      ctx.errors.push(`port (${net}): 必须提供 pin 或 pins`);
      continue;
    }
    const resolved: RouteEndpoint[] = [];
    const validRefs: string[] = [];
    for (const refStr of rawRefs) {
      const ep = resolveEndpoint(ctx, refStr);
      if (!ep) {
        ctx.errors.push(`port ${refStr} (${net}): 未找到引脚 "${refStr}"`);
      } else {
        resolved.push(ep);
        validRefs.push(refStr);
      }
    }
    if (resolved.length === 0) continue;

    ctx.styleCorrections.push(
      `规范纠偏: 电源/地网络 '${net}' 不应使用跨页端口 (NetPort)，已自动转为标准 ${railKind} 电源/地符号（全局天然跨页互通；ports 仅用于跨页普通信号线）。`,
    );
    pendingFlagTasks.push({
      net,
      kind: railKind,
      resolved,
      rawRefs: validRefs,
      explicitGroup: resolved.length > 1,
    });
  }

  // Auto-coalesce consecutive same-component, same-side, same-net pins (even with varied `stub` or default `rotation: 0`!)
  const coalescedTasks: PendingFlagTask[] = [];
  interface MergeEntry {
    ep: RouteEndpoint;
    ref: string;
    sideIdx: number;
    taskIdx: number;
    stub?: number;
    rotation?: number;
  }
  const bucketMap = new Map<
    string,
    { net: string; kind: PendingFlagTask['kind']; customRotation?: number; entries: MergeEntry[] }
  >();
  const consumedTaskIndices = new Set<number>();

  pendingFlagTasks.forEach((task, taskIdx) => {
    // Skip auto-merge when explicit custom bend_y or forced orientation was specified
    if (task.bend_y !== undefined || task.lockOrientation) {
      return;
    }
    const metas = task.resolved.map((ep) => ctx.pinByCoordKey.get(`${ep.x},${ep.y}`));
    if (metas.some((m) => !m)) return;
    const primId = metas[0]!.primitiveId;
    const rot = normalizeRotation90(task.resolved[0].rotation);
    if (metas.some((m, i) => m!.primitiveId !== primId || normalizeRotation90(task.resolved[i].rotation) !== rot)) {
      return;
    }
    // Check if explicit multi-pin spans non-adjacent pins (e.g. J1.A4B9 + J1.B4A9); keep explicit non-adjacent groups intact
    const sideIndices = task.resolved.map(
      (ep) => ctx.sidePinIndexMap.get(`${primId}:${rot}:${ep.x},${ep.y}`) ?? -999,
    );
    if (sideIndices.some((i) => i < 0)) return;
    if (task.explicitGroup) {
      const sortedIdx = [...sideIndices].sort((a, b) => a - b);
      const isContiguous = sortedIdx.every((v, i) => i === 0 || v - sortedIdx[i - 1] <= 1);
      if (!isContiguous) return;
    }

    // Since all pin-attached flags auto-align along the final wire exit direction, coalesce adjacent same-component,
    // same-side, same-net pins regardless of any caller-supplied `rotation`!
    const normTaskRot =
      typeof task.rotation === 'number' && Number.isFinite(task.rotation)
        ? normalizeRotation90(task.rotation)
        : undefined;
    const bucketKey = `${primId}:${rot}:${task.kind}:${task.net.toUpperCase()}`;
    const bucket = bucketMap.get(bucketKey) ?? {
      net: task.net,
      kind: task.kind,
      entries: [],
    };
    task.resolved.forEach((ep, i) => {
      bucket.entries.push({
        ep,
        ref: task.rawRefs[i],
        sideIdx: sideIndices[i],
        taskIdx,
        stub: task.stub,
        rotation: normTaskRot,
      });
    });
    bucketMap.set(bucketKey, bucket);
    consumedTaskIndices.add(taskIdx);
  });

  // Push non-consumed tasks unchanged
  pendingFlagTasks.forEach((task, idx) => {
    if (!consumedTaskIndices.has(idx)) coalescedTasks.push(task);
  });

  // Split each component-side-net bucket into contiguous adjacent runs!
  for (const bucket of bucketMap.values()) {
    // Deduplicate identical pin coordinates
    const bySideIdx = new Map<number, MergeEntry>();
    for (const e of bucket.entries) {
      if (!bySideIdx.has(e.sideIdx)) bySideIdx.set(e.sideIdx, e);
    }
    const sorted = Array.from(bySideIdx.values()).sort((a, b) => a.sideIdx - b.sideIdx);
    let run: MergeEntry[] = [];
    const flushRun = () => {
      if (run.length === 0) return;
      coalescedTasks.push({
        net: bucket.net,
        kind: bucket.kind,
        resolved: run.map((r) => r.ep),
        rawRefs: run.map((r) => r.ref),
        // Preserve custom stub/rotation for an unmerged single pin; use unified clean trunk when >=2 adjacent pins coalesced
        ...(run.length === 1 && run[0].stub !== undefined ? { stub: run[0].stub } : {}),
        ...(run.length === 1 && run[0].rotation !== undefined
          ? { rotation: run[0].rotation }
          : bucket.customRotation !== undefined
            ? { rotation: bucket.customRotation }
            : {}),
        explicitGroup: run.length > 1,
      });
      run = [];
    };
    for (const item of sorted) {
      if (run.length === 0 || item.sideIdx === run[run.length - 1].sideIdx + 1) {
        run.push(item);
      } else {
        flushRun();
        run.push(item);
      }
    }
    flushRun();
  }

  ctx.pendingFlagTasks = pendingFlagTasks;
  ctx.coalescedFlagTasks = coalescedTasks;
  ctx.signalPorts = signalPorts;
}

// 3. Execute all coalesced Power / GND / Net-label flag tasks (aware of all signal NetPorts placed above).
//    Order boundary-pin tasks (top/bottom edge pins on horizontal IC/connector sides, e.g. J1.B12/A12 GND)
//    ahead of interior pins on the same side so boundary pins claim the innermost short escape without crossing!
export async function runPendingFlagTasksStage(ctx: ConnectCtx): Promise<void> {
  const taskBoundaryPriority = (task: PendingFlagTask): number => {
    if (task.kind === 'NET') return 2;
    let hasBoundary = false;
    for (const ep of task.resolved) {
      const r = normalizeRotation90(ep.rotation);
      if (r !== 0 && r !== 180) continue;
      const meta = ctx.pinByCoordKey.get(`${ep.x},${ep.y}`);
      if (!meta) continue;
      const sidePins = ctx.pinsByCompSide.get(`${meta.primitiveId}:${r}`) ?? [];
      if (sidePins.length < 3) continue;
      const crowding = analyzeHorizontalPinCrowding(
        ep.y,
        sidePins.map((p) => p.y),
        task.kind,
      );
      if (crowding.isTopBoundaryPin || crowding.isBottomBoundaryPin) {
        hasBoundary = true;
        break;
      }
    }
    return hasBoundary ? 0 : 1;
  };
  const orderedFlagTasks = ctx.coalescedFlagTasks
    .map((task, idx) => ({ task, idx, prio: taskBoundaryPriority(task) }))
    .sort((a, b) => a.prio - b.prio || a.idx - b.idx)
    .map((x) => x.task);

  for (const task of orderedFlagTasks) {
    try {
      await placeFlagEndpoints(
        ctx,
        task.resolved,
        task.rawRefs,
        task.net,
        task.kind,
        task.stub,
        task.rotation,
        task.bend_y,
        task.lockOrientation,
        task.forcedDir,
      );
    } catch (err) {
      ctx.errors.push(`flag ${task.rawRefs.join(',')} (${task.net}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Rigid power/GND orientation nagging removed: horizontal flags, upward GND, and downward
  // negative/op-amp supply flags are all valid schematic conventions.
  void ctx.upsideDownGndRefs;
  void ctx.upsideDownVccRefs;
}
