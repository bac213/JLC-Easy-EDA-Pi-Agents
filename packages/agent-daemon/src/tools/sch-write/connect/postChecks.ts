import { type BBox, computeCanvasOccupancy, type Point2D, pointOnSegment } from '../../edaGeometry.js';
import {
  clearNetlistCache,
  fetchAllSchematicComponents,
  fetchAllSchematicWires,
  resolveSourcePageIdentity,
  waitForSchematicDocsConsistent,
} from '../../edaInspectService.js';
import { evaluateLiveDraftJudgeFeedback } from '../../schNeuralAdvisor.js';
import {
  buildLiveDraftJudgePageInput,
  formatCompactLiveJudgePayload,
  getCachedDraftBlueprint,
  resolveDraftPageCacheKey,
} from '../blueprintCache.js';
import { extractRawWireSegments, lookupPinInMap, parseCoordEndpoint, str } from '../geometryAndDevices.js';
import { detectObjectiveVisualOverlaps, pruneDeadStubSegmentsFromPolyline } from '../wireNormalize.js';
import { type ConnectCtx, samePt } from './context.js';

export async function runPostChecksAndAssembleResult(ctx: ConnectCtx) {
  const {
    bridge,
    input,
    pageCheck,
    pageCtx,
    obstacles,
    allPins,
    allPinPoints,
    safeArea,
    drawnWires,
    existingCanvasFlags,
    usedFlagBoxes,
    createdFlagVisuals,
    allFlagVisuals,
    createdPortVisuals,
    allPortVisuals,
    createdWireSegVisuals,
    earlyTruncatedTrunkTips,
    wires,
    noConnectPins,
    pinMap,
    wireIds,
    flagIds,
    createdFlags,
    portIds,
    omittedWireLabels,
    portBindingApplied,
    portBindingWarnings,
    styleCorrections,
    styleWarnings,
    errors,
  } = ctx;

  // Auto-trim over-extended bare-coordinate trunk tails when `targetTrunkSegments` tapped earlier on the trunk
  // (e.g. `+5V` horizontal bus extended to (1150,1040) while U2.2 tapped cleanly at (1130,1040)).
  if (earlyTruncatedTrunkTips.length > 0) {
    try {
      const deadTips = earlyTruncatedTrunkTips
        .map((t) => t.origTip)
        .filter(
          (pt) =>
            !allPinPoints.some((p) => samePt(p, pt)) &&
            !existingCanvasFlags.some((f) => samePt(f, pt)) &&
            !usedFlagBoxes.some((fb) => fb.anchor != null && samePt(fb.anchor, pt)),
        );
      if (deadTips.length > 0) {
        const liveWires = await fetchAllSchematicWires(bridge);
        const liveAnchors: Point2D[] = [
          ...allPinPoints,
          ...existingCanvasFlags.map((f) => ({ x: f.x, y: f.y })),
          ...usedFlagBoxes.filter((fb) => fb.anchor != null).map((fb) => fb.anchor!),
        ];
        let trimmedTailCount = 0;
        for (const rw of liveWires) {
          const wid = str(rw.primitiveId);
          const segs = extractRawWireSegments(rw.line);
          if (!wid || segs.length < 2) continue;
          if (!deadTips.some((dt) => segs.some(([a, b]) => samePt(a, dt) || samePt(b, dt)))) continue;
          const { kept, prunedCount } = pruneDeadStubSegmentsFromPolyline(segs, deadTips, liveAnchors, 0.8);
          if (prunedCount > 0 && kept.length > 0) {
            const newLine = kept.map(([a, b]) => [a.x, a.y, b.x, b.y]);
            try {
              await bridge.callEda('sch_PrimitiveWire.modify', [wid, { line: newLine }], 8000);
              trimmedTailCount += prunedCount;
            } catch {
              try {
                await bridge.callEda('sch_PrimitiveWire.delete', [[wid]], 8000);
                const wNetStr = str(rw.net);
                await bridge.callEda('sch_PrimitiveWire.create', wNetStr ? [newLine, wNetStr] : [newLine], 8000);
                trimmedTailCount += prunedCount;
              } catch {
                // Non-fatal
              }
            }
          }
        }
        if (trimmedTailCount > 0) {
          // Refresh tracked `drawnWires` so the subsequent dangling-tail check reflects the trimmed wires
          const refreshedWires = await fetchAllSchematicWires(bridge).catch(() => null);
          if (Array.isArray(refreshedWires)) {
            drawnWires.length = 0;
            for (const rw of refreshedWires) {
              const wNet = str(rw.net).toUpperCase() || undefined;
              for (const [sa, sb] of extractRawWireSegments(rw.line)) {
                drawnWires.push({ a: sa, b: sb, net: wNet });
              }
            }
          }
        }
      }
    } catch {
      // Non-fatal
    }
  }

  // Objective visual-box overlap check: report real text/port/flag collisions honestly without silently distorting wires
  const objectiveVisualWarnings = detectObjectiveVisualOverlaps({
    obstacles,
    createdFlags: createdFlagVisuals,
    allFlags: allFlagVisuals,
    createdPorts: createdPortVisuals,
    allPorts: allPortVisuals,
    createdWireSegs: createdWireSegVisuals,
  });
  if (objectiveVisualWarnings.length > 0) {
    styleWarnings.push(...objectiveVisualWarnings);
  }

  // Non-blocking warning when newly created physical wires bridge across distinct module region boxes
  // (explicit direct-wire exemptions stay allowed, while nudging toward NetPort decoupling).
  if (createdWireSegVisuals.length > 0) {
    try {
      const rawRects = await bridge.callEda('sch_PrimitiveRectangle.getAll', [], 5000).catch(() => []);
      if (Array.isArray(rawRects) && rawRects.length >= 2) {
        const modBoxes: BBox[] = [];
        for (const r of rawRects as Array<Record<string, unknown>>) {
          const tx = Number(r.topLeftX);
          const ty = Number(r.topLeftY);
          const rw = Number(r.width);
          const rh = Number(r.height);
          if (!Number.isFinite(tx) || !Number.isFinite(ty) || !Number.isFinite(rw) || !Number.isFinite(rh)) continue;
          if (Math.abs(rw) < 60 || Math.abs(rh) < 60) continue;
          modBoxes.push({
            minX: Math.min(tx, tx + rw),
            maxX: Math.max(tx, tx + rw),
            minY: Math.min(ty, ty - rh),
            maxY: Math.max(ty, ty - rh),
          });
        }
        const leafBoxes = modBoxes.filter(
          (b, i) =>
            !modBoxes.some(
              (other, j) =>
                j !== i &&
                other.minX > b.minX &&
                other.maxX < b.maxX &&
                other.minY > b.minY &&
                other.maxY < b.maxY,
            ),
        );
        if (leafBoxes.length >= 2) {
          const hitBoxIdx = (pt: Point2D): number =>
            leafBoxes.findIndex((b) => pt.x >= b.minX && pt.x <= b.maxX && pt.y >= b.minY && pt.y <= b.maxY);
          const warnedPairs = new Set<string>();
          for (const seg of createdWireSegVisuals) {
            const bi = hitBoxIdx(seg.a);
            const bj = hitBoxIdx(seg.b);
            if (bi >= 0 && bj >= 0 && bi !== bj) {
              const pairKey = bi < bj ? `${bi}:${bj}` : `${bj}:${bi}`;
              if (!warnedPairs.has(pairKey)) {
                warnedPairs.add(pairKey);
                styleWarnings.push(
                  '跨模块飞线提示: 检测到物理导线跨越了不同功能模块外框，建议改用同名 NetPort（IN/OUT/BI）解耦模块，并留足模块框间距。',
                );
              }
            }
          }
        }
      }
    } catch {
      // Non-fatal
    }
  }

  // Detect unlabeled blind dangling coordinate wire tails created in this call (e.g. `Q3.1 -> 880,600` when taps end at 820)
  const coordWireCandidates: Point2D[] = [];
  for (const w of wires) {
    if (w.net?.trim()) continue;
    const c1 = parseCoordEndpoint(w.from);
    const c2 = parseCoordEndpoint(w.to);
    if (c1) coordWireCandidates.push({ x: c1.x, y: c1.y });
    if (c2) coordWireCandidates.push({ x: c2.x, y: c2.y });
  }
  if (coordWireCandidates.length > 0 && drawnWires.length > 0) {
    const reportedStubs = new Set<string>();
    for (const pt of coordWireCandidates) {
      const key = `${pt.x},${pt.y}`;
      if (reportedStubs.has(key)) continue;
      if (allPinPoints.some((p) => samePt(p, pt))) continue;
      if (existingCanvasFlags.some((f) => samePt(f, pt))) continue;
      if (usedFlagBoxes.some((fb) => fb.anchor != null && samePt(fb.anchor, pt))) continue;
      let touchCount = 0;
      let onInterior = false;
      for (const dw of drawnWires) {
        if (samePt(dw.a, pt) || samePt(dw.b, pt)) {
          touchCount++;
        } else if (pointOnSegment(pt, dw.a, dw.b, 0.5)) {
          onInterior = true;
        }
      }
      if (touchCount === 1 && !onInterior) {
        reportedStubs.add(key);
        styleWarnings.push(
          `悬空线尾告警: 无标签导线端点 (${pt.x},${pt.y}) 未连接任何引脚/旗标/端口，存在悬空残线，请截短至最近 T 节点或删改。`,
        );
      }
    }
  }

  // Process intentional No-Connect (NC) pins via official SCH_SourcePin.setNoConnect (v4.1.116+) or sch_PrimitivePin.modify fallback
  const markedNoConnect: string[] = [];
  if (noConnectPins.length > 0) {
    const srcId = await resolveSourcePageIdentity(bridge, pageCheck.pageName || input.target_page);
    const sourcePinGeomCache = new Map<string, Array<Record<string, unknown>>>();

    for (const refSpec of noConnectPins) {
      const pin = lookupPinInMap(pinMap, refSpec);
      if (!pin) {
        errors.push(`no_connect ${refSpec}: 未找到目标引脚`);
        continue;
      }

      let done = false;
      // 1. Prefer official SCH_SourcePin.setNoConnect (requires pinId from getGeometry or pinPrimitiveId)
      if (srcId) {
        try {
          let pinId = pin.pinPrimitiveId;
          if (!pinId || !pinId.includes('-')) {
            let geomPins = sourcePinGeomCache.get(pin.primitiveId);
            if (!geomPins) {
              const pg = (await bridge.callEda(
                'sch_SourcePin.getGeometry',
                [
                  {
                    projectId: srcId.projectId,
                    schematicName: srcId.schematicName,
                    pageName: srcId.pageName,
                    primitiveId: pin.primitiveId,
                  },
                ],
                6000,
              )) as Record<string, unknown> | undefined;
              geomPins =
                pg && pg.ok === true && Array.isArray(pg.value)
                  ? (pg.value as Array<Record<string, unknown>>)
                  : [];
              sourcePinGeomCache.set(pin.primitiveId, geomPins);
            }
            const hit =
              geomPins.find((gp) => str(gp.pinNumber).toUpperCase() === pin.pinNumber.toUpperCase()) ??
              geomPins.find((gp) => str(gp.pinName).toUpperCase() === pin.pinName.toUpperCase());
            if (hit && str(hit.pinId)) pinId = str(hit.pinId);
          }

          if (pinId) {
            const ncRes = (await bridge.callEda(
              'sch_SourcePin.setNoConnect',
              [
                {
                  projectId: srcId.projectId,
                  schematicName: srcId.schematicName,
                  pageName: srcId.pageName,
                  primitiveId: pin.primitiveId,
                  pinId,
                  noConnect: true,
                },
              ],
              6000,
            )) as Record<string, unknown> | undefined;
            if (ncRes && ncRes.ok === true) {
              done = true;
            }
          }
        } catch {
          // Fall through to canvas pin modify below
        }
      }

      // 2. Fallback: canvas API sch_PrimitivePin.modify(pinPrimitiveId, { noConnected: true })
      if (!done && pin.pinPrimitiveId) {
        try {
          await bridge.callEda('sch_PrimitivePin.modify', [pin.pinPrimitiveId, { noConnected: true }], 6000);
          done = true;
        } catch (err) {
          errors.push(
            `no_connect ${refSpec}: 标记非连接(NC)失败 (${err instanceof Error ? err.message : String(err)})`,
          );
        }
      } else if (!done) {
        errors.push(`no_connect ${refSpec}: 无法解析引脚 ID 以设置非连接(NC)标记`);
      }

      if (done) {
        markedNoConnect.push(`${pin.designator}.${pin.pinNumber}`);
      }
    }
    if (markedNoConnect.length > 0) {
      await waitForSchematicDocsConsistent(bridge, 8000);
    }
  }

  const uniqueWireIds = Array.from(new Set(wireIds));
  if (wireIds.length > uniqueWireIds.length) {
    styleCorrections.push(
      `导线自动合并: 本次共写入 ${wireIds.length} 段导线，立创 EDA 已按物理连通性合并为 ${uniqueWireIds.length} 个复合导线图元（全部连接均已生效，请勿因 wires 计数较小而重复补画）。`,
    );
  }
  const uniqueFlagIds = Array.from(new Set(flagIds));
  const uniquePortIds = Array.from(new Set(portIds));
  const uniqueCorrections = Array.from(new Set(styleCorrections)).slice(0, 12);
  const uniqueWarnings = Array.from(new Set(styleWarnings)).slice(0, 8);
  const canvasOccupancy = computeCanvasOccupancy(obstacles, safeArea);

  // Live `Draft-Judge` micro-critic (~2ms CPU): runs immediately after wiring a micro-block so polarity,
  // wire-through-body, or flag/port collision defects are caught right away instead of after full-page drawing!
  let liveDraftJudge: Record<string, unknown> | undefined;
  const createdTotal = uniqueWireIds.length + uniqueFlagIds.length + uniquePortIds.length;
  if (input.use_draft_judge !== false && obstacles.length >= 2 && createdTotal > 0) {
    try {
      const [postCompsRaw, postWiresRaw] = await Promise.all([
        fetchAllSchematicComponents(bridge).catch(() => pageCtx.rawComps),
        fetchAllSchematicWires(bridge).catch(() => []),
      ]);
      const compsArr = Array.isArray(postCompsRaw)
        ? (postCompsRaw as Array<Record<string, unknown>>)
        : pageCtx.rawComps;
      const wiresArr = Array.isArray(postWiresRaw) ? (postWiresRaw as Array<Record<string, unknown>>) : [];
      if (wiresArr.length > 0) {
        const livePage = buildLiveDraftJudgePageInput(obstacles, allPins, compsArr, wiresArr);
        const pageKey = resolveDraftPageCacheKey(pageCheck, input.target_page);
        const cachedGuide = getCachedDraftBlueprint(pageKey)?.blueprint.wiring_guide;
        const fb = await evaluateLiveDraftJudgeFeedback(livePage, {
          topK: 5,
          alertThreshold: 0.58,
          wiringGuide: cachedGuide,
        });
        if (fb) {
          liveDraftJudge = formatCompactLiveJudgePayload(fb);
          const hasObjectiveVisualIssue = uniqueWarnings.some((w) =>
            /^(?:视觉压字告警|空间拥挤告警|端口拥挤告警|悬空线尾告警|物理短路告警)/.test(w),
          );
          if (hasObjectiveVisualIssue && liveDraftJudge.status === 'clean') {
            liveDraftJudge.status = 'needs_attention';
            liveDraftJudge.note = '已检出客观视觉压字/拥挤/残线告警（见 style_warnings），请挪宽器件或调整端口方向后再继续。';
          }
        }
      }
    } catch {
      // Non-fatal: deterministic connect result proceeds unaffected
    }
  }

  clearNetlistCache();

  return {
    ok:
      errors.length === 0 ||
      uniqueWireIds.length + uniqueFlagIds.length + uniquePortIds.length + markedNoConnect.length > 0,
    page: pageCheck.pageName || undefined,
    created: {
      wires: uniqueWireIds.length,
      ...(wireIds.length > uniqueWireIds.length ? { wire_segments_written: wireIds.length } : {}),
      flags: uniqueFlagIds.length,
      ports: uniquePortIds.length,
      ...(markedNoConnect.length > 0 ? { no_connects: markedNoConnect.length } : {}),
    },
    ...(uniqueWireIds.length > 0 ? { wire_ids: uniqueWireIds } : {}),
    ...(uniqueFlagIds.length > 0 ? { flag_ids: uniqueFlagIds } : {}),
    ...(createdFlags.length > 0 ? { created_flags: createdFlags } : {}),
    ...(uniquePortIds.length > 0 ? { port_ids: uniquePortIds } : {}),
    ...(markedNoConnect.length > 0 ? { no_connect_pins: markedNoConnect } : {}),
    ...(canvasOccupancy ? { canvas_occupancy: canvasOccupancy } : {}),
    ...(liveDraftJudge ? { draft_judge: liveDraftJudge } : {}),
    ...(uniqueCorrections.length > 0 ? { style_corrections: uniqueCorrections } : {}),
    ...(omittedWireLabels.length > 0 ? { omitted_wire_labels: omittedWireLabels.slice(0, 12) } : {}),
    ...(portBindingApplied.size > 0 || portBindingWarnings.length > 0
      ? {
          port_binding: {
            ...(portBindingApplied.size > 0
              ? { name_visible_devices: Array.from(portBindingApplied) }
              : {}),
            ...(portBindingWarnings.length > 0
              ? { warnings: Array.from(new Set(portBindingWarnings)).slice(0, 4) }
              : {}),
          },
        }
      : {}),
    ...(uniqueWarnings.length > 0 ? { style_warnings: uniqueWarnings } : {}),
    ...(errors.length > 0 ? { errors } : {}),
  };
}
