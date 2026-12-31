import { bboxesOverlap, normalizeRotation90, type Point2D, roundHalf } from '../../edaGeometry.js';
import { extractRawWireSegments, str } from '../geometryAndDevices.js';
import {
  createNetPortWithVisibleName,
  ensureNameShowingNetPortBindings,
  estimateFlagBBox,
  estimatePortBBox,
  flagIdentFromKind,
  flagRotationAlongWire,
} from '../wireNormalize.js';
import { computeWireLabelBox, type ConnectCtx, recordWireLine } from './context.js';

export async function createWireSeg(
  ctx: ConnectCtx,
  line: number[] | number[][],
  netLabel?: string,
  ownerNet?: string,
  groupId?: number,
  ownerCompIds?: Set<string>,
  explicitShowLabel?: boolean,
): Promise<void> {
  let trimmedLabel = netLabel?.trim() || undefined;
  const upperLabel = trimmedLabel?.toUpperCase();
  const isLocalTie = Boolean(upperLabel && ownerCompIds?.size && ctx.localTies.has(upperLabel));

  // Normalize both `number[][]` and multi-point flat `number[]` polylines into discrete 4-number segments
  // so EasyEDA Pro NEVER stamps the same wire net name onto every sub-segment (3x duplicates / 90° vertical text!).
  const normalizedSegs: number[][] = Array.isArray(line[0])
    ? (line as number[][]).filter((s) => Array.isArray(s) && s.length >= 4)
    : extractRawWireSegments(line).map(([a, b]) => [a.x, a.y, b.x, b.y]);

  // Global default: wires display ZERO net-name text on the canvas.
  // Even multi-segment `wires`, bare-coord segments, or key bus names stay clean green wires
  // unless the caller explicitly opts in with `show_label: true`.
  if (explicitShowLabel !== true) {
    trimmedLabel = undefined;
  }

  // Per-island deduplication: EasyEDA Pro merges all touching segments in the same physical `groupId`
  // into one compound wire — stamping the same net label onto multiple segments stacks N duplicate
  // `名称` attributes onto that single wire! Only allow ONE horizontal label per (groupId, net) island
  // even when `show_label: true` is repeated across segments of the same wire.
  const groupLabelKey =
    trimmedLabel && upperLabel && groupId !== undefined ? `${groupId}:${upperLabel}` : undefined;
  if (trimmedLabel) {
    if (groupLabelKey && ctx.labeledBatchGroupNets.has(groupLabelKey)) {
      trimmedLabel = undefined;
    } else if (
      groupLabelKey &&
      groupId !== undefined &&
      ctx.batchGroupHasHoriz.has(groupId) &&
      normalizedSegs.length > 0 &&
      normalizedSegs.every((s) => Math.abs(s[3] - s[1]) > 0.5)
    ) {
      // Purely vertical segment inside a group that also has horizontal segments: skip vertical 90°-rotated
      // text so the horizontal trunk segment receives the single clean label instead of a vertical stub.
      trimmedLabel = undefined;
    }
  }

  // Even with explicit `show_label: true`, print a purely local tie at most once per net per batch.
  if (trimmedLabel && isLocalTie && upperLabel && ctx.labeledBatchNets.has(upperLabel)) {
    trimmedLabel = undefined;
  }

  // Inter-label overlap guard: if an explicitly labeled wire's net label box would collide with
  // an already-printed label on a neighboring wire, omit the colliding label cleanly and report it
  // in `omitted_wire_labels` + `style_corrections`.
  if (trimmedLabel && normalizedSegs.length > 0) {
    let pickSeg: [Point2D, Point2D] | undefined;
    let bestHorizLen = -1;
    for (const s of normalizedSegs) {
      const dx = Math.abs(s[2] - s[0]);
      const dy = Math.abs(s[3] - s[1]);
      if (dy <= 0.5 && dx > bestHorizLen) {
        bestHorizLen = dx;
        pickSeg = [
          { x: s[0], y: s[1] },
          { x: s[2], y: s[3] },
        ];
      }
    }
    if (!pickSeg) {
      const s0 = normalizedSegs[0];
      pickSeg = [
        { x: s0[0], y: s0[1] },
        { x: s0[2], y: s0[3] },
      ];
    }
    const candBox = computeWireLabelBox(pickSeg, trimmedLabel);
    const hitLabel = ctx.placedWireLabelBoxes.find(
      (existing) => existing.net.toUpperCase() !== upperLabel && bboxesOverlap(candBox, existing.box, true),
    );
    if (hitLabel) {
      const omittedName = trimmedLabel;
      ctx.omittedWireLabels.push({
        net: omittedName,
        reason: `与邻近导线网名 '${hitLabel.net}' 标签重叠，已保留物理连线并自动省略`,
      });
      ctx.styleCorrections.push(
        `网名防压字: 导线 '${omittedName}' 的标签与已标网名 '${hitLabel.net}' 重叠，已保留物理连线并自动省略显示。`,
      );
      trimmedLabel = undefined;
    } else {
      ctx.placedWireLabelBoxes.push({ net: trimmedLabel, box: candBox });
    }
  }

  if (trimmedLabel && upperLabel) {
    ctx.labeledBatchNets.add(upperLabel);
    if (groupLabelKey) {
      ctx.labeledBatchGroupNets.add(groupLabelKey);
    }
  }

  // Readability lock: when ANY multi-segment polyline carries a wire net label, split into per-segment
  // creates and attach the label ONLY to the single longest HORIZONTAL segment so EasyEDA Pro never
  // stamps duplicate labels on stubs/risers or rotates text 90° vertically across parallel wires!
  if (trimmedLabel && normalizedSegs.length > 1) {
    let bestHorizIdx = -1;
    let bestHorizLen = -1;
    let bestAnyIdx = 0;
    let bestAnyLen = -1;
    for (let i = 0; i < normalizedSegs.length; i++) {
      const s = normalizedSegs[i];
      const dx = Math.abs(s[2] - s[0]);
      const dy = Math.abs(s[3] - s[1]);
      const len = Math.hypot(dx, dy);
      if (len > bestAnyLen) {
        bestAnyLen = len;
        bestAnyIdx = i;
      }
      if (dy <= 0.5 && dx > bestHorizLen) {
        bestHorizLen = dx;
        bestHorizIdx = i;
      }
    }
    const targetIdx = bestHorizIdx >= 0 ? bestHorizIdx : bestAnyIdx;
    for (let i = 0; i < normalizedSegs.length; i++) {
      const seg = normalizedSegs[i];
      const labelForSeg = i === targetIdx ? trimmedLabel : undefined;
      const res = (await ctx.bridge.callEda(
        'sch_PrimitiveWire.create',
        labelForSeg ? [seg, labelForSeg] : [seg],
        8000,
      )) as Record<string, unknown> | undefined;
      const wid = str(res?.primitiveId);
      if (!wid) throw Error('导线创建未返回图元 ID，请回读已写入的线段。');
      ctx.wireIds.push(wid);
    }
    recordWireLine(ctx, line, ownerNet || trimmedLabel, groupId, ownerCompIds);
    if (bestHorizIdx >= 0) {
      const minComfortableWidth = Math.max(25, Math.min(90, trimmedLabel.length * 5));
      if (bestHorizLen < minComfortableWidth) {
        ctx.styleWarnings.push(
          `导线标签较挤: 网络 '${trimmedLabel}' 所在水平导线长仅 ${Math.round(bestHorizLen)}，若压字建议拉大两侧器件水平间距（>= 60~80）。`,
        );
      }
    }
    return;
  }

  const res = (await ctx.bridge.callEda(
    'sch_PrimitiveWire.create',
    trimmedLabel ? [line, trimmedLabel] : [line],
    8000,
  )) as Record<string, unknown> | undefined;
  const wid = str(res?.primitiveId);
  if (!wid) throw Error('导线创建未返回图元 ID，请回读现场。');
  ctx.wireIds.push(wid);
  recordWireLine(ctx, line, ownerNet || trimmedLabel, groupId, ownerCompIds);
}

export function resolveAlignedFlagRot(
  ctx: ConnectCtx,
  kind: 'VCC' | 'GND' | 'AGND' | 'PGND',
  wireDir: number,
  explicit: number | undefined,
  hasWireDir: boolean,
  label?: string,
  net?: string,
  lockExplicit = false,
): 0 | 90 | 180 | 270 {
  if (lockExplicit && typeof explicit === 'number' && Number.isFinite(explicit)) {
    return normalizeRotation90(explicit);
  }
  if (!hasWireDir) {
    return typeof explicit === 'number' && Number.isFinite(explicit)
      ? normalizeRotation90(explicit)
      : 0;
  }
  const natural = flagRotationAlongWire(kind, wireDir);
  if (typeof explicit === 'number' && Number.isFinite(explicit)) {
    const req = normalizeRotation90(explicit);
    if (req !== natural) {
      ctx.styleCorrections.push(
        `方向自动对齐: ${label ?? net ?? kind} 指定的 rotation=${req}° 未顺着导线出口方向(${normalizeRotation90(wireDir)}°)，已自动调整为顺线朝外 ${natural}°（若需强制指定朝向请传 orientation:"up"|"down"|"left"|"right"）。`,
      );
    }
  }
  return natural;
}

export async function createFlagAt(
  ctx: ConnectCtx,
  kind: 'VCC' | 'GND' | 'AGND' | 'PGND',
  net: string,
  fx: number,
  fy: number,
  rot: number,
  sourceLabel?: string,
  allowTopEscape = false,
): Promise<void> {
  const rx = roundHalf(fx);
  const ry = roundHalf(fy);
  const desiredRot = normalizeRotation90(rot);
  // Empirically verified on live EasyEDA Pro:
  // sch_PrimitiveComponent.createNetFlag(..., rot) takes CLOCKWISE degrees (90 <-> 270 inverted vs stored CCW)!
  const edaCreateRot = normalizeRotation90((360 - desiredRot) % 360);
  const fRes = (await ctx.bridge.callEda(
    'sch_PrimitiveComponent.createNetFlag',
    [flagIdentFromKind(kind), net, rx, ry, edaCreateRot, false],
    8000,
  )) as Record<string, unknown> | undefined;
  const fid = str(fRes?.primitiveId);
  if (fid && typeof fRes?.rotation === 'number' && normalizeRotation90(fRes.rotation) !== desiredRot) {
    try {
      await ctx.bridge.callEda('sch_PrimitiveComponent.modify', [fid, { rotation: desiredRot }], 6000);
    } catch {
      // Non-fatal readback self-heal
    }
  }
  if (fid) {
    ctx.flagIds.push(fid);
    ctx.createdFlags.push({
      id: fid,
      net: net.trim(),
      x: rx,
      y: ry,
      rotation: desiredRot,
      ...(sourceLabel ? { source: sourceLabel } : {}),
    });
    ctx.existingCanvasFlags.push({ primitiveId: fid, net: net.trim().toUpperCase(), x: rx, y: ry });
  }
  const fbox = estimateFlagBBox(kind, rx, ry, desiredRot, net);
  ctx.usedFlagBoxes.push({ id: fid || undefined, anchor: { x: rx, y: ry }, box: fbox });
  const srcOwner = sourceLabel
    ? ctx.pinByCoordKey.get(`${rx},${ry}`)?.primitiveId ??
      ctx.obstacles.find((o) => o.ref.toUpperCase() === sourceLabel.split('.')[0].toUpperCase())?.primitiveId
    : undefined;
  const flagLabel = sourceLabel ? `${sourceLabel}(${net.trim()})` : net.trim();
  ctx.createdFlagVisuals.push({
    label: flagLabel,
    ownerCompId: srcOwner,
    anchor: { x: rx, y: ry },
    box: fbox,
  });
  ctx.allFlagVisuals.push({
    id: fid || undefined,
    label: flagLabel,
    anchor: { x: rx, y: ry },
    box: fbox,
  });
  if (kind !== 'VCC' && desiredRot === 180 && sourceLabel && !allowTopEscape) {
    ctx.upsideDownGndRefs.push(sourceLabel);
  } else if (kind === 'VCC' && desiredRot === 180 && sourceLabel) {
    ctx.upsideDownVccRefs.push(sourceLabel);
  }
}

// Name-showing OUT/BI port devices: applied once per call, retrying any failed direction before creating that port.
export async function ensurePortBinding(ctx: ConnectCtx, dir: 'IN' | 'OUT' | 'BI'): Promise<void> {
  if (dir === 'IN') return;
  if (!ctx.portBindingPromise) {
    ctx.portBindingPromise = ensureNameShowingNetPortBindings(ctx.bridge, ['OUT', 'BI']);
  }
  const res = await ctx.portBindingPromise;
  for (const d of res.applied) ctx.portBindingApplied.add(d);
  for (const w of res.warnings) ctx.portBindingWarnings.push(w);
  // If the specific direction we need failed earlier (e.g. transient SESSION_DEAD), retry it right now instead of drawing nameless ports!
  if (!ctx.portBindingApplied.has(dir)) {
    const retry = await ensureNameShowingNetPortBindings(ctx.bridge, [dir]);
    for (const d of retry.applied) ctx.portBindingApplied.add(d);
    for (const w of retry.warnings) ctx.portBindingWarnings.push(w);
  }
}

export async function createPortAt(
  ctx: ConnectCtx,
  dir: 'IN' | 'OUT' | 'BI',
  net: string,
  px: number,
  py: number,
  rot: number,
  wireDir: number,
): Promise<void> {
  const rx = roundHalf(px);
  const ry = roundHalf(py);
  const desiredRot = normalizeRotation90(rot);
  try {
    await ensurePortBinding(ctx, dir);
  } catch {
    // Non-fatal: keep EDA's current default port device
  }
  // Empirically verified on live EasyEDA Pro:
  // sch_PrimitiveComponent.createNetPort(..., rot) also takes CLOCKWISE degrees (90 <-> 270 inverted vs stored CCW)!
  const edaCreateRot = normalizeRotation90((360 - desiredRot) % 360);
  const pRes = await createNetPortWithVisibleName(ctx.bridge, dir, net, rx, ry, edaCreateRot, false, 8000);
  const pid = str(pRes?.primitiveId);
  if (pid && typeof pRes?.rotation === 'number' && normalizeRotation90(pRes.rotation) !== desiredRot) {
    try {
      await ctx.bridge.callEda('sch_PrimitiveComponent.modify', [pid, { rotation: desiredRot }], 6000);
    } catch {
      // Non-fatal readback self-heal
    }
  }
  if (pid) ctx.portIds.push(pid);
  const pbox = estimatePortBBox(wireDir, rx, ry, net);
  ctx.usedFlagBoxes.push({ id: pid || undefined, anchor: { x: rx, y: ry }, box: pbox });
  ctx.createdPortVisuals.push({
    net: net.trim(),
    ownerCompId: ctx.pinByCoordKey.get(`${rx},${ry}`)?.primitiveId,
    anchor: { x: rx, y: ry },
    box: pbox,
  });
  ctx.allPortVisuals.push({ id: pid || undefined, net: net.trim(), anchor: { x: rx, y: ry }, box: pbox });
}
