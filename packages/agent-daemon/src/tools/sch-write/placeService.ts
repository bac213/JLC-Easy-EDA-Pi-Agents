import type { EdaBridge } from '../../bridge/edaBridge.js';
import {
  analyzeLayoutCollisions,
  type BBox,
  bboxesOverlap,
  type CanvasOccupancySummary,
  checkHardPlacementCollisions,
  type CompactSymbolGeometrySummary,
  computeCanvasOccupancy,
  computeSheetSafeAreaLive,
  discoverSymbolSubParts,
  formatCompactSymbolSummary,
  getSymbolGeometry,
  mergeBBoxes,
  normalizeRotation90,
  type PlacedObstacle,
  type Point2D,
  pointOnSegment,
  registerShortFlagRef,
  resolveSubPartShorthand,
  roundHalf,
  SCHEMATIC_GRID,
  segmentIntersectsRect,
  snapOriginToPinGrid,
  solveOriginForPinAlign,
  type SymbolGeometry,
  transformLocalBBox,
  transformLocalPoint,
} from '../edaGeometry.js';
import {
  clearNetlistCache,
  configureSchematicPageProperties,
  ensureTargetSchematicPage,
  fetchAllSchematicComponents,
  fetchAllSchematicWires,
  isTitleBlockDataReady,
} from '../edaInspectService.js';
import { classifyPowerOrGroundNet } from '../schNetClassifier.js';
import {
  checkManualPlacementPolarity,
  compileDraftBlueprintWithJudge,
  type DraftCompiledBlueprint,
  type DraftComponentInput,
  type DraftLayoutPrior,
  type DraftNetInput,
  type DraftPlannedSlot,
  normalizeDraftNets,
  planOrthogonalSlotsFromDraft,
  runDraftAdvisor,
} from '../schNeuralAdvisor.js';
import { getCachedDraftBlueprint, resolveDraftPageCacheKey, storeCachedDraftBlueprint } from './blueprintCache.js';
import {
  buildShortFlagResolvedDevice,
  collectPageGeometryContext,
  computeAlignDesiredPin,
  computeSuggestedPreviewStart,
  extractDeviceDefaultValue,
  extractRawWireSegments,
  fetchPinsForPrimitive,
  findLocalPinInGeom,
  findPlacedPin,
  formatCompactPin,
  inferBBoxesFromPins,
  isShortFlagSpec,
  LCSC_SYSTEM_LIBRARY_UUID,
  lookupPinInMap,
  normalizeLcscId,
  parsePinRef,
  type PinLocation,
  type PlaceComponentInput,
  type PlacedItemResult,
  type PlaceSchematicInput,
  registerPinsInMap,
  type ResolvedDeviceInfo,
  resolveDevicesAndGeometries,
  resolvePassiveDisplayName,
  sanitizePassiveDisplayValue,
  SHORT_CIRCUIT_FLAG_GEOMETRY,
  snapGrid,
  str,
} from './geometryAndDevices.js';
import {
  estimateFlagBBox,
  estimatePortBBox,
  inferPortWireDir,
  netPortDeviceHidesName,
} from './wireNormalize.js';

export async function placeSchematicComponents(
  bridge: EdaBridge,
  input: PlaceSchematicInput,
) {
  const pageCheck = await ensureTargetSchematicPage(bridge, input.target_page);
  if (!pageCheck.ok) {
    return { ok: false, error: pageCheck.error };
  }

  const comps = Array.isArray(input.components) ? input.components : [];
  const { byLcsc, byDeviceUuid, lcscRpcErrors } = await resolveDevicesAndGeometries(bridge, comps);

  const lookupDevice = (spec: PlaceComponentInput): ResolvedDeviceInfo | undefined => {
    if (isShortFlagSpec(spec)) return buildShortFlagResolvedDevice();
    const lcsc = spec.lcsc ? normalizeLcscId(spec.lcsc) : undefined;
    if (lcsc && byLcsc.has(lcsc)) return byLcsc.get(lcsc);
    if (spec.eda_device_uuid?.trim() && byDeviceUuid.has(spec.eda_device_uuid.trim())) {
      return byDeviceUuid.get(spec.eda_device_uuid.trim());
    }
    return undefined;
  };

  // --- Preview-only mode: return canvas safe area + suggested start + symbol geometry without writing canvas ---
  if (input.preview_only) {
    const previewCtx = await collectPageGeometryContext(bridge);
    let safeArea = await computeSheetSafeAreaLive(
      bridge,
      previewCtx.rawComps,
      pageCheck.pageInfo,
    );
    const errors: string[] = [...lcscRpcErrors];
    const previews: Array<{
      ref: string;
      lcsc?: string;
      eda_device_uuid?: string;
      geometry?: CompactSymbolGeometrySummary;
    }> = [];
    const draftInputs: DraftComponentInput[] = [];
    const previewGeomMap = new Map<string, SymbolGeometry>();
    const previewDevMap = new Map<string, ResolvedDeviceInfo>();
    const previewSpecMap = new Map<string, PlaceComponentInput>();
    let maxSymbolPinCount = 0;

    for (const spec of comps) {
      const ref = str(spec.ref);
      const lcsc = spec.lcsc ? normalizeLcscId(spec.lcsc) : undefined;
      const dev = lookupDevice(spec);
      if (!dev) {
        errors.push(`${ref || '(未命名)'}: 无法解析器件（lcsc=${lcsc ?? '无'}）`);
        continue;
      }
      const subParts = dev.symbolUuid
        ? await discoverSymbolSubParts(bridge, dev.symbolUuid, dev.symbolLibraryUuid || dev.libraryUuid, [
            dev.libraryUuid,
          ])
        : [];
      const resolvedSubPart = resolveSubPartShorthand(spec.sub_part, subParts, dev.name);
      let geom = dev.geometry;
      if (resolvedSubPart && dev.symbolUuid) {
        geom =
          (await getSymbolGeometry(
            bridge,
            dev.symbolUuid,
            dev.symbolLibraryUuid || dev.libraryUuid,
            resolvedSubPart,
            [dev.libraryUuid, LCSC_SYSTEM_LIBRARY_UUID],
          )) ?? geom;
      }
      if (geom && geom.pins.length > maxSymbolPinCount) {
        maxSymbolPinCount = geom.pins.length;
      }
      const resolvedRef = ref || dev.name || dev.uuid;
      previews.push({
        ref: resolvedRef,
        ...(lcsc ? { lcsc } : {}),
        eda_device_uuid: dev.uuid,
        ...(subParts.length > 1 ? { sub_parts: subParts } : {}),
        ...(geom ? { geometry: formatCompactSymbolSummary(geom) } : {}),
      });
      if (geom) {
        previewGeomMap.set(resolvedRef, geom);
        previewGeomMap.set(resolvedRef.toUpperCase(), geom);
      }
      previewDevMap.set(resolvedRef.toUpperCase(), geom ? { ...dev, geometry: geom } : dev);
      previewSpecMap.set(resolvedRef.toUpperCase(), { ...spec, ref: resolvedRef });
      draftInputs.push({
        ref: resolvedRef,
        value: spec.value ?? dev.name,
        libId: dev.name,
        geometry: geom,
      });
    }

    // Only pre-enlarge blank sheets to A2 up front when the page is genuinely massive (>=48 parts / >=48-pin IC)
    // or when Draft is explicitly disabled on a >=20-part page. Standard 20~47 part modules stay on A3 during
    // spread-out wall-free drafting and let final `eda_sch_tidy(reflow_modules)` pick A3 vs A2 from REAL wired bboxes!
    const titleBlockReady = isTitleBlockDataReady(pageCheck.pageInfo ?? null, safeArea);
    let autoEnlargedSheet: string | undefined;
    const isSmallSheet = !safeArea.page_size || /^(A4|A3|Letter|Legal)$/i.test(safeArea.page_size);
    const shouldPreEnlargeA2 =
      titleBlockReady &&
      (comps.length >= 48 ||
        maxSymbolPinCount >= 48 ||
        (input.use_draft_prior === false && comps.length >= 20));
    if (previewCtx.obstacles.length === 0 && isSmallSheet && shouldPreEnlargeA2) {
      try {
        const enlarged = await configureSchematicPageProperties(
          bridge,
          pageCheck.pageName || input.target_page,
          { page_size: 'A2', show_title_block: false },
        );
        if (enlarged.ok) {
          autoEnlargedSheet = 'A2';
          if (enlarged.canvas) {
            safeArea = enlarged.canvas;
          } else {
            const refreshedCtx = await collectPageGeometryContext(bridge);
            safeArea = await computeSheetSafeAreaLive(bridge, refreshedCtx.rawComps, pageCheck.pageInfo);
          }
        }
      } catch {
        // Non-fatal: continue on current sheet size
      }
    }

    const occupancy = computeCanvasOccupancy(previewCtx.obstacles, safeArea);
    const suggestedStart = computeSuggestedPreviewStart(safeArea, occupancy, comps.length);

    // Optional `Draft + Draft-Judge` pre-write blueprint compiler (degrades gracefully if ORT unavailable,
    // while surfacing unexpected schema/runtime warnings instead of swallowing bugs silently!)
    let draftBlueprint: DraftCompiledBlueprint | undefined;
    let draftPriorPayload:
      | (DraftLayoutPrior & {
          suggested_slots: DraftPlannedSlot[];
        })
      | undefined;
    let draftPriorWarning: string | undefined;
    const wantDraftPreview =
      input.use_draft_prior === true
        ? draftInputs.length >= 1
        : input.use_draft_prior !== false && draftInputs.length >= 2;
    if (wantDraftPreview) {
      try {
        const compiled = await compileDraftBlueprintWithJudge({
          components: draftInputs,
          nets: input.draft_nets,
          safeArea,
          existingObstacles: previewCtx.obstacles,
          startHint: suggestedStart,
          geomByRef: previewGeomMap,
        });
        if (compiled) {
          draftBlueprint = compiled;
          draftPriorPayload = { ...compiled.prior, suggested_slots: compiled.suggested_slots };
          const pageKey = resolveDraftPageCacheKey(pageCheck, input.target_page);
          storeCachedDraftBlueprint(pageKey, compiled, normalizeDraftNets(input.draft_nets), {
            deviceByRef: previewDevMap,
            geomByRef: previewGeomMap,
            specByRef: previewSpecMap,
            safeArea,
            pageName: pageCheck.pageName || input.target_page,
            pageUuid: pageCheck.pageUuid,
            aliasKeys: [pageCheck.pageName ?? '', pageCheck.pageUuid ?? '', input.target_page ?? ''],
          });
        }
      } catch (err) {
        draftPriorWarning = `Draft 神经先验计算异常（已降级为确定性预查）: ${err instanceof Error ? err.message : String(err)}`;
      }
    }

    const draftPlanSummary = draftBlueprint
      ? {
          model: draftBlueprint.model,
          latency_ms: draftBlueprint.latency_ms,
          ...(draftBlueprint.virtual_judge ? { virtual_judge: draftBlueprint.virtual_judge } : {}),
          micro_blocks: draftBlueprint.micro_blocks,
          wiring_guide: draftBlueprint.wiring_guide,
          usage_hint:
            '按 micro_blocks 逐块施工：落件时可省略 x/y/rotation 自动继承本页缓存的 Draft+Draft-Judge 已校验坐标与正立极性朝向（也可手写 x/y/align 微调），每块放完立刻 eda_sch_connect 连线并查看实时 Draft-Judge 反馈。',
        }
      : undefined;

    const curPageSizeUp = (safeArea.page_size ?? '').trim().toUpperCase();
    const isNonA3Page = Boolean(curPageSizeUp) && curPageSizeUp !== 'A3';
    const tbBboxStr = safeArea.title_block_bbox
      ? ` [${safeArea.title_block_bbox.minX},${safeArea.title_block_bbox.minY},${safeArea.title_block_bbox.maxX},${safeArea.title_block_bbox.maxY}]`
      : '';
    let pageStateWarning: string | undefined;
    if (!titleBlockReady) {
      pageStateWarning = `本页为 ${safeArea.page_size ?? 'A4'}${safeArea.show_title_block !== false ? ' 且明细表开启' : ''}，且立创 titleBlockData 为空（update_page 不可用）；请勿重试 update_page，直接按当前图幅安全区排布并避开 title_block_bbox${tbBboxStr}。`;
    } else if (isNonA3Page || safeArea.show_title_block === true) {
      pageStateWarning = `当前图页为 ${safeArea.page_size ?? '未知'}，明细表${safeArea.show_title_block === true ? `已开启（请避开 title_block_bbox${tbBboxStr}）` : '已关闭'}；若需切回 A3 并关闭明细表可调用一次 eda_sch_edit(action="update_page")。`;
    }

    return {
      ok: errors.length === 0 || previews.length > 0,
      preview_only: true,
      page: pageCheck.pageName || undefined,
      ...(autoEnlargedSheet ? { auto_enlarged_sheet: autoEnlargedSheet } : {}),
      title_block_ready: titleBlockReady,
      ...(pageStateWarning ? { page_state_warning: pageStateWarning } : {}),
      canvas: safeArea,
      suggested_start: suggestedStart,
      ...(occupancy ? { canvas_occupancy: occupancy } : {}),
      symbols: previews,
      ...(draftPlanSummary ? { draft_plan: draftPlanSummary } : {}),
      ...(draftPriorPayload ? { draft_prior: draftPriorPayload } : {}),
      ...(draftPriorWarning ? { draft_prior_warning: draftPriorWarning } : {}),
      ...(errors.length > 0 ? { errors } : {}),
      tip: autoEnlargedSheet
        ? `【大页已自动设为 ${autoEnlargedSheet}，禁止脑内一次心算全页坐标】请按功能子块每批仅摆放 5~10 颗器件 → 立刻调用 eda_sch_connect 连线并处理告警 → 再按 canvas_occupancy 开下一子块（无需担心 A3 放不下或强依赖 reflow_modules）。`
        : draftPlanSummary
          ? '【Draft+Draft-Judge 蓝图已就绪】请按功能子块每批 5~10 颗逐块落位（可省略 x/y/rotation 继承缓存坐标，也可微调）→ 立刻调 eda_sch_connect 连线（多脚信号网可用 nets，多脚电源/地用 flags.pins）→ 处理完本块再开下一块。'
          : '【按子块快落笔、禁全局脑算】请从 suggested_start 起步，本轮只放第 1 个功能子块（5~10 颗）→ 立刻 eda_sch_connect 连线 → 再按返回的 canvas_occupancy 开下一子块，严禁一口气先放完 20+ 颗再连线！',
    };
  }

  // --- Placement mode: No hard batch/pacing gate (non-blocking aesthetic review reminder only) + dry-run collision blocker ---
  const SOFT_AESTHETIC_BATCH_THRESHOLD = 8;

  // Fetch existing page context + wire count once for align anchors, dry-run collision check, and soft aesthetic reminder
  const [preCtx, preWiresRaw] = await Promise.all([
    collectPageGeometryContext(bridge),
    bridge.callEda('sch_PrimitiveWire.getAll', [], 8000).catch(() => []),
  ]);
  const existingPartCount = preCtx.obstacles.length;
  const existingWireCount = Array.isArray(preWiresRaw) ? preWiresRaw.length : 0;
  const preSafeArea = await computeSheetSafeAreaLive(bridge, preCtx.rawComps, pageCheck.pageInfo);
  const preOccupancy = computeCanvasOccupancy(preCtx.obstacles, preSafeArea);

  const aestheticReviewReminders: string[] = [];
  if (comps.length > SOFT_AESTHETIC_BATCH_THRESHOLD) {
    aestheticReviewReminders.push(
      `本批一次摆放了 ${comps.length} 颗器件（已全量放行）；连线后请结合 Draft-Judge 与渲染图复核版面是否舒展美观、间距是否充裕、无导线穿件或丝印压盖。`,
    );
  }
  if (existingPartCount >= 4 && existingWireCount === 0 && comps.length > 2) {
    aestheticReviewReminders.push(
      `当前页已有 ${existingPartCount} 颗器件尚未连线，继续批量摆件已放行；请尽快连线并复核整体走线美观度与走廊留白。`,
    );
  }

  // Optional `Draft` blueprint adoption when caller omits explicit (x, y) & align:
  // 1) Prefer page-cached `Draft+Draft-Judge` full-page blueprint from `preview_only` (re-legalizing if live obstacles conflict!)
  // 2) Fallback to fresh `Draft` inference on the current batch when cache misses.
  const pageKey = resolveDraftPageCacheKey(pageCheck, input.target_page);
  const cachedDraft = getCachedDraftBlueprint(pageKey);
  const activeDraftNetsForCheck: DraftNetInput[] | undefined =
    input.draft_nets && input.draft_nets.length > 0
      ? input.draft_nets
      : cachedDraft?.normalizedNets;

  let activeComps: PlaceComponentInput[] = comps;
  let placementDraftPrior: DraftLayoutPrior | undefined;
  const adoptedDraftRefs: string[] = [];
  const manualPolarityWarnings: string[] = [];
  const hasAutoPlacedComps = comps.some(
    (c) => !c.align && !(typeof c.x === 'number' && typeof c.y === 'number'),
  );

  // Helper: re-legalize a cached Draft slot against current live obstacles on the 10-unit grid
  const legalizeCachedSlot = (
    slot: DraftPlannedSlot,
    geom: SymbolGeometry | undefined,
    extraBoxes: readonly BBox[],
  ): { x: number; y: number } => {
    const area = preSafeArea.recommended_main_area ?? preSafeArea.drawable_bbox;
    const tb = preSafeArea.show_title_block === false ? undefined : preSafeArea.title_block_bbox;
    const allObs = [...preCtx.obstacles.map((o) => o.fullBBox), ...extraBoxes];
    const overlaps = (b: BBox, pad: number) =>
      (tb ? b.minX - 15 < tb.maxX && b.maxX + 15 > tb.minX && b.minY - 15 < tb.maxY && b.maxY + 15 > tb.minY : false) ||
      allObs.some(
        (o) => b.minX - pad < o.maxX && b.maxX + pad > o.minX && b.minY - pad < o.maxY && b.maxY + pad > o.minY,
      );
    const inArea = (b: BBox) =>
      !area || (b.minX >= area.minX && b.maxX <= area.maxX && b.minY >= area.minY && b.maxY <= area.maxY);
    const makeBox = (cx: number, cy: number): BBox =>
      geom
        ? transformLocalBBox(geom.fullBBox, cx, cy, slot.rotation, false)
        : { minX: cx - 30, minY: cy - 20, maxX: cx + 30, maxY: cy + 20 };

    if (inArea(makeBox(slot.x, slot.y)) && !overlaps(makeBox(slot.x, slot.y), 15)) {
      return { x: slot.x, y: slot.y };
    }
    for (let ring = 1; ring <= 14; ring++) {
      const step = ring * 40;
      const dirs: Array<[number, number]> = [
        [step, 0],
        [0, -step],
        [0, step],
        [-step, 0],
        [step, -step],
        [step, step],
        [-step, -step],
        [-step, step],
      ];
      for (const [ox, oy] of dirs) {
        const cx = snapGrid(slot.x + ox, SCHEMATIC_GRID);
        const cy = snapGrid(slot.y + oy, SCHEMATIC_GRID);
        const b = makeBox(cx, cy);
        if (inArea(b) && !overlaps(b, 15)) return { x: cx, y: cy };
      }
    }
    return { x: slot.x, y: slot.y };
  };

  if (comps.length > 0 && (hasAutoPlacedComps || input.use_draft_prior === true) && input.use_draft_prior !== false) {
    try {
      const autoGeomMap = new Map<string, SymbolGeometry>();
      for (const spec of comps) {
        const ref = str(spec.ref) || '(未命名)';
        const dev = lookupDevice(spec);
        let geom = dev?.geometry;
        if (dev && spec.sub_part && dev.symbolUuid) {
          geom =
            (await getSymbolGeometry(
              bridge,
              dev.symbolUuid,
              dev.symbolLibraryUuid || dev.libraryUuid,
              spec.sub_part,
              [dev.libraryUuid, LCSC_SYSTEM_LIBRARY_UUID],
            )) ?? geom;
        }
        if (geom) autoGeomMap.set(ref, geom);
      }

      // First try adopting verified slots from the page-cached Draft+Draft-Judge blueprint
      const adoptedBoxes: BBox[] = [];
      let unresolvedAutoCount = 0;
      if (hasAutoPlacedComps && cachedDraft) {
        const liveObstacleByRef = new Map(preCtx.obstacles.map((o) => [o.ref.toUpperCase(), o]));
        activeComps = comps.map((spec) => {
          if (spec.align || (typeof spec.x === 'number' && typeof spec.y === 'number')) return spec;
          const refKey = str(spec.ref).toUpperCase();
          const cachedSlot = cachedDraft.slotByRef.get(refKey);
          if (!cachedSlot) {
            unresolvedAutoCount++;
            return spec;
          }
          // Anchor-follow translation: if this satellite's anchor was already moved on the live canvas
          // (e.g. via `eda_sch_tidy` or `eda_sch_edit`), shift the cached slot by the anchor's delta!
          let effectiveSlot = cachedSlot;
          if (cachedSlot.anchor_ref) {
            const ancKey = cachedSlot.anchor_ref.toUpperCase();
            const origAnc = cachedDraft.slotByRef.get(ancKey);
            const liveAnc = liveObstacleByRef.get(ancKey);
            if (origAnc && liveAnc) {
              const dx = roundHalf(liveAnc.x - origAnc.x);
              const dy = roundHalf(liveAnc.y - origAnc.y);
              if (Math.abs(dx) >= 10 || Math.abs(dy) >= 10) {
                effectiveSlot = {
                  ...cachedSlot,
                  x: snapGrid(cachedSlot.x + dx, SCHEMATIC_GRID),
                  y: snapGrid(cachedSlot.y + dy, SCHEMATIC_GRID),
                };
              }
            }
          }
          const geom = autoGeomMap.get(str(spec.ref));
          const pos = legalizeCachedSlot(effectiveSlot, geom, adoptedBoxes);
          const rot = typeof spec.rotation === 'number' ? spec.rotation : effectiveSlot.rotation;
          adoptedBoxes.push(
            geom
              ? transformLocalBBox(geom.fullBBox, pos.x, pos.y, normalizeRotation90(rot), Boolean(spec.mirror))
              : { minX: pos.x - 30, minY: pos.y - 20, maxX: pos.x + 30, maxY: pos.y + 20 },
          );
          adoptedDraftRefs.push(str(spec.ref));
          return { ...spec, x: pos.x, y: pos.y, rotation: rot };
        });
      } else if (hasAutoPlacedComps) {
        unresolvedAutoCount = comps.filter((c) => !c.align && !(typeof c.x === 'number' && typeof c.y === 'number')).length;
      }

      // Fallback: run fresh Draft advisor on the current batch if any auto-placed parts missed cache or explicitly requested
      if (unresolvedAutoCount > 0 || input.use_draft_prior === true) {
        const autoDraftInputs: DraftComponentInput[] = comps.map((spec) => {
          const ref = str(spec.ref) || '(未命名)';
          const dev = lookupDevice(spec);
          return {
            ref,
            value: spec.value ?? dev?.name,
            libId: dev?.name,
            geometry: autoGeomMap.get(ref),
          };
        });
        const prior = await runDraftAdvisor(autoDraftInputs, activeDraftNetsForCheck);
        if (prior) {
          placementDraftPrior = prior;
          if (unresolvedAutoCount > 0) {
            const startHint = computeSuggestedPreviewStart(preSafeArea, preOccupancy, autoDraftInputs.length);
            const slots = planOrthogonalSlotsFromDraft(prior, preSafeArea, preCtx.obstacles, startHint, autoGeomMap, {
              components: autoDraftInputs,
              nets: activeDraftNetsForCheck,
            });
            const slotByRef = new Map(slots.map((s) => [s.ref.toUpperCase(), s]));
            activeComps = activeComps.map((spec) => {
              if (spec.align || (typeof spec.x === 'number' && typeof spec.y === 'number')) return spec;
              const slot = slotByRef.get(str(spec.ref).toUpperCase());
              if (!slot) return spec;
              adoptedDraftRefs.push(str(spec.ref));
              return {
                ...spec,
                x: slot.x,
                y: slot.y,
                rotation: typeof spec.rotation === 'number' ? spec.rotation : slot.rotation,
              };
            });
          }
        }
      }
    } catch {
      // Graceful degradation: fall back to original specs
    }
  }

  // Zero-cost polarity check on any manually placed 2-pin part (catches upside-down VCC/GND before connecting!)
  if (activeDraftNetsForCheck && activeDraftNetsForCheck.length > 0) {
    for (const spec of activeComps) {
      const ref = str(spec.ref);
      if (!ref) continue;
      const dev = lookupDevice(spec);
      const geom = dev?.geometry;
      const rot = typeof spec.rotation === 'number' ? spec.rotation : 0;
      const w = checkManualPlacementPolarity(ref, geom, rot, Boolean(spec.mirror), activeDraftNetsForCheck);
      if (w) manualPolarityWarnings.push(w);
    }
  }

  // Dry-run placement simulation in memory BEFORE mutating the canvas -> block severe overlaps & title-block invasions cleanly!
  if (activeComps.length > 0) {
    const virtualPinMap = new Map<string, PinLocation>(preCtx.pinMap);
    const proposedObstacles: PlacedObstacle[] = [];

    for (const spec of activeComps) {
      const ref = str(spec.ref) || '(未命名)';
      const dev = lookupDevice(spec);
      if (!dev) continue;
      let geom = dev.geometry;
      if (spec.sub_part && dev.symbolUuid) {
        geom =
          (await getSymbolGeometry(
            bridge,
            dev.symbolUuid,
            dev.symbolLibraryUuid || dev.libraryUuid,
            spec.sub_part,
            [dev.libraryUuid, LCSC_SYSTEM_LIBRARY_UUID],
          )) ?? geom;
      }
      if (!geom) continue;

      const rot = normalizeRotation90(typeof spec.rotation === 'number' ? spec.rotation : 0);
      const mirror = Boolean(spec.mirror);
      let vx: number | undefined;
      let vy: number | undefined;

      if (spec.align) {
        const targetPin = lookupPinInMap(virtualPinMap, spec.align.to);
        const localPin = findLocalPinInGeom(geom, spec.align.my_pin);
        if (targetPin && localPin) {
          const myPinRot = normalizeRotation90(
            (mirror && (localPin.rotation === 0 || localPin.rotation === 180)
              ? (localPin.rotation + 180) % 360
              : localPin.rotation) + rot,
          );
          const desired = computeAlignDesiredPin(targetPin, spec.align, myPinRot);
          const solved = solveOriginForPinAlign(
            localPin.x,
            localPin.y,
            desired.x,
            desired.y,
            rot,
            mirror,
          );
          vx = solved.x;
          vy = solved.y;
        }
      } else if (typeof spec.x === 'number' && typeof spec.y === 'number') {
        const snapped = snapOriginToPinGrid(
          snapGrid(spec.x, SCHEMATIC_GRID),
          snapGrid(spec.y, SCHEMATIC_GRID),
          geom,
          rot,
          mirror,
          SCHEMATIC_GRID,
        );
        vx = snapped.x;
        vy = snapped.y;
      }

      if (vx === undefined || vy === undefined) continue;

      proposedObstacles.push({
        ref,
        primitiveId: `virtual-${ref}`,
        x: vx,
        y: vy,
        rotation: rot,
        mirror,
        bodyBBox: transformLocalBBox(geom.bodyBBox, vx, vy, rot, mirror),
        fullBBox: transformLocalBBox(geom.fullBBox, vx, vy, rot, mirror),
        pinCount: geom.pins.length,
      });

      const vPins: PinLocation[] = geom.pins.map((p) => {
        const wp = transformLocalPoint(p.x, p.y, vx!, vy!, rot, mirror);
        const mirroredLocalRot =
          mirror && (p.rotation === 0 || p.rotation === 180)
            ? (p.rotation + 180) % 360
            : p.rotation;
        return {
          designator: ref,
          primitiveId: `virtual-${ref}`,
          pinNumber: p.pinNumber,
          pinName: p.pinName,
          x: wp.x,
          y: wp.y,
          rotation: normalizeRotation90(mirroredLocalRot + rot),
        };
      });
      registerPinsInMap(virtualPinMap, vPins);
    }

    const hardCollisions = checkHardPlacementCollisions(preCtx.obstacles, proposedObstacles, preSafeArea);
    // Also block placing a new component body OR pin leads directly on top of an existing wire (e.g. D3 straddling VBUS or R81 straddling VCC_SDIO!)
    if (Array.isArray(preWiresRaw) && preWiresRaw.length > 0) {
      const existingWireSegs: Array<[Point2D, Point2D]> = [];
      for (const rw of preWiresRaw as Array<Record<string, unknown>>) {
        for (const seg of extractRawWireSegments(rw.line)) {
          existingWireSegs.push(seg);
        }
      }
      if (existingWireSegs.length > 0) {
        for (const prop of proposedObstacles) {
          const shrunkFull: BBox = {
            minX: prop.fullBBox.minX + 1,
            minY: prop.fullBBox.minY + 1,
            maxX: prop.fullBBox.maxX - 1,
            maxY: prop.fullBBox.maxY - 1,
          };
          const hit = existingWireSegs.find(
            ([wa, wb]) =>
              segmentIntersectsRect(wa, wb, prop.bodyBBox) ||
              (shrunkFull.maxX > shrunkFull.minX &&
                shrunkFull.maxY > shrunkFull.minY &&
                segmentIntersectsRect(wa, wb, shrunkFull)),
          );
          if (hit) {
            hardCollisions.push(
              `压在已有导线上: ${prop.ref} 本体/引脚 [${prop.fullBBox.minX}..${prop.fullBBox.maxX}, ${prop.fullBBox.minY}..${prop.fullBBox.maxY}] 压住了现有导线 (${hit[0].x},${hit[0].y})->(${hit[1].x},${hit[1].y})！请将器件拉远至少 40~80 单位移到空旷区`,
            );
          }
        }
      }
    }
    // Also block placing a new component directly on top of an existing NetPort or NetFlag (e.g. R95 landing on PWR_KEY_L port!)
    if (preCtx.rawComps.length > 0) {
      const existingPortOrFlagBoxes: Array<{ label: string; box: BBox }> = [];
      for (const raw of preCtx.rawComps) {
        const ct = str(raw.componentType).toLowerCase();
        if (ct !== 'netport' && ct !== 'netflag') continue;
        const rx = roundHalf(Number(raw.x ?? 0));
        const ry = roundHalf(Number(raw.y ?? 0));
        const rrot = normalizeRotation90(Number(raw.rotation ?? 0));
        const rnet = str(raw.net) || str(raw.name);
        if (!rnet || !Number.isFinite(rx) || !Number.isFinite(ry)) continue;
        if (ct === 'netport') {
          const subComp = raw.component && typeof raw.component === 'object' ? (raw.component as Record<string, unknown>) : undefined;
          const compName = str(subComp?.name || raw.name);
          const pDir = inferPortWireDir(compName, rrot);
          existingPortOrFlagBoxes.push({
            label: `端口 ${rnet}`,
            box: estimatePortBBox(pDir, rx, ry, netPortDeviceHidesName(compName) ? undefined : rnet),
          });
        } else {
          const railKind = classifyPowerOrGroundNet(rnet) ?? 'GND';
          existingPortOrFlagBoxes.push({
            label: `旗标 ${rnet}`,
            box: estimateFlagBBox(railKind, rx, ry, rrot, rnet),
          });
        }
      }
      if (existingPortOrFlagBoxes.length > 0) {
        for (const prop of proposedObstacles) {
          const shrunkFull: BBox = {
            minX: prop.fullBBox.minX + 1,
            minY: prop.fullBBox.minY + 1,
            maxX: prop.fullBBox.maxX - 1,
            maxY: prop.fullBBox.maxY - 1,
          };
          const hitFp = existingPortOrFlagBoxes.find((fp) => bboxesOverlap(shrunkFull, fp.box, true));
          if (hitFp) {
            hardCollisions.push(
              `压在已有${hitFp.label}上: ${prop.ref} [${prop.fullBBox.minX}..${prop.fullBBox.maxX}, ${prop.fullBBox.minY}..${prop.fullBBox.maxY}] 与既有${hitFp.label}重叠！请将器件拉远避开端口/旗标文字区`,
            );
          }
        }
      }
    }
    if (hardCollisions.length > 0) {
      return {
        ok: false,
        blocked_by_collision: true,
        collisions: hardCollisions,
        canvas: preSafeArea,
        ...(preOccupancy ? { canvas_occupancy: preOccupancy } : {}),
        error:
          '写前碰撞预检未通过，已拦截本次写入（画布未被修改）。原理图画布免费，请根据 collisions 大方拉开间距（大器件净空 >= 120~180、避开标题栏）或改用 align / canvas_occupancy 推荐起点后重试！',
      };
    }
  }

  // Identify which designators are referenced by `align.to` for in-batch chained pin readbacks
  const alignTargetRefs = new Set<string>();
  for (const s of activeComps) {
    if (s.align?.to) {
      const parsed = parsePinRef(s.align.to);
      if (parsed) alignTargetRefs.add(parsed.designator);
    }
  }

  const sessionPinMap = new Map<string, PinLocation>(preCtx.pinMap);
  const knownPartPids = new Set<string>(
    preCtx.rawComps.map((c) => str(c.primitiveId)).filter(Boolean),
  );

  const placed: PlacedItemResult[] = [];
  const placedShortRefs: string[] = [];
  const placedPinCache = new Map<string, PinLocation[]>();
  const placedGeomMap = new Map<string, SymbolGeometry>();
  const placedMetaMap = new Map<string, { x: number; y: number; rotation: number; mirror: boolean }>();
  const errors: string[] = [...lcscRpcErrors];
  const valueNotices: string[] = [];

  for (const spec of activeComps) {
    const ref = str(spec.ref);
    const lcsc = spec.lcsc ? normalizeLcscId(spec.lcsc) : undefined;
    const rotation = normalizeRotation90(typeof spec.rotation === 'number' ? spec.rotation : 0);
    const mirror = Boolean(spec.mirror);
    const dnp = Boolean(spec.dnp);
    const addIntoBom = !dnp;
    const addIntoPcb = spec.add_into_pcb !== false;

    const dev = lookupDevice(spec);
    if (!dev) {
      errors.push(
        `${ref || '(未命名)'}: 无法解析器件（lcsc=${lcsc ?? '无'}, eda_device_uuid=${spec.eda_device_uuid ?? '无'}）`,
      );
      continue;
    }

    const subPartsForPlace =
      spec.sub_part && dev.symbolUuid
        ? await discoverSymbolSubParts(bridge, dev.symbolUuid, dev.symbolLibraryUuid || dev.libraryUuid, [
            dev.libraryUuid,
          ])
        : [];
    const resolvedSubPart = resolveSubPartShorthand(spec.sub_part, subPartsForPlace, dev.name);
    let geom = dev.geometry;
    if (resolvedSubPart && dev.symbolUuid) {
      geom =
        (await getSymbolGeometry(
          bridge,
          dev.symbolUuid,
          dev.symbolLibraryUuid || dev.libraryUuid,
          resolvedSubPart,
          [dev.libraryUuid, LCSC_SYSTEM_LIBRARY_UUID],
        )) ?? geom;
    }

    let x: number;
    let y: number;
    let desiredAlignPin: { myPin: string; x: number; y: number } | undefined;
    let explicitRequestedXY: [number, number] | undefined;
    let explicitSnapDelta: [number, number] | undefined;
    let explicitSnapReason: string | undefined;

    if (spec.align) {
      const targetPin = lookupPinInMap(sessionPinMap, spec.align.to);
      if (!targetPin) {
        errors.push(
          `${ref || lcsc}: align.to "${spec.align.to}" 未找到目标引脚（请确保目标器件已摆在画布上或位于本批次更靠前位置）`,
        );
        continue;
      }
      const localPin = findLocalPinInGeom(geom, spec.align.my_pin);
      const myPinRot = localPin
        ? normalizeRotation90(
            (mirror && (localPin.rotation === 0 || localPin.rotation === 180)
              ? (localPin.rotation + 180) % 360
              : localPin.rotation) + rotation,
          )
        : undefined;
      const desired = computeAlignDesiredPin(targetPin, spec.align, myPinRot);
      const desiredX = desired.x;
      const desiredY = desired.y;
      desiredAlignPin = { myPin: spec.align.my_pin, x: desiredX, y: desiredY };

      if (localPin) {
        const solved = solveOriginForPinAlign(localPin.x, localPin.y, desiredX, desiredY, rotation, mirror);
        x = solved.x;
        y = solved.y;
      } else {
        // Fallback: place at desired point, then closed-loop pin readback corrects exact offset
        x = desiredX;
        y = desiredY;
      }
    } else if (typeof spec.x === 'number' && typeof spec.y === 'number') {
      const reqX = roundHalf(spec.x);
      const reqY = roundHalf(spec.y);
      if (geom) {
        // Pass raw (roundHalf) origin directly to snapOriginToPinGrid so already-pin-snapped
        // half-grid origins (e.g. x=225 for a 5-mil-offset symbol) are 100% idempotent instead of drifting +10!
        const snapped = snapOriginToPinGrid(
          reqX,
          reqY,
          geom,
          rotation,
          mirror,
          SCHEMATIC_GRID,
        );
        x = snapped.x;
        y = snapped.y;
        if (Math.abs(x - reqX) > 0.01 || Math.abs(y - reqY) > 0.01) {
          explicitRequestedXY = [reqX, reqY];
          explicitSnapDelta = [roundHalf(x - reqX), roundHalf(y - reqY)];
          explicitSnapReason = `半格符号原点吸附：已从 (${reqX},${reqY}) 调整为 (${x},${y}) 以使全部引脚落于 10 格交点`;
        }
      } else {
        x = snapGrid(spec.x, SCHEMATIC_GRID);
        y = snapGrid(spec.y, SCHEMATIC_GRID);
        if (Math.abs(x - reqX) > 0.01 || Math.abs(y - reqY) > 0.01) {
          explicitRequestedXY = [reqX, reqY];
          explicitSnapDelta = [roundHalf(x - reqX), roundHalf(y - reqY)];
          explicitSnapReason = `10 格栅格吸附：已从 (${reqX},${reqY}) 调整为 (${x},${y})`;
        }
      }
    } else {
      errors.push(`${ref || lcsc}: 必须提供坐标 (x, y) 或对齐参数 align`);
      continue;
    }

    try {
      // EasyEDA Pro SDK quirk (empirically verified on live EasyEDA Pro):
      // sch_PrimitiveComponent.create(..., rot) takes CLOCKWISE degrees (so create(270) stores c.rotation=90
      // and create(90) stores c.rotation=270), whereas getAll().rotation, modify({ rotation }), and our CCW
      // geometry engine are all COUNTER-CLOCKWISE in +Y-up schematic coordinates.
      const edaCreateRotation = normalizeRotation90((360 - rotation) % 360);

      // Native EasyEDA Pro Short-Circuit Flag (`◇`, zero-BOM net-tie symbol): placed like a 2-pin 0R resistor!
      if (dev.isShortFlag || isShortFlagSpec(spec)) {
        const createdShort = (await bridge.callEda(
          'sch_PrimitiveComponent.createShortCircuitFlag',
          [x, y, edaCreateRotation, mirror],
          15000,
        )) as Record<string, unknown> | undefined;
        const pid = str(createdShort?.primitiveId);
        if (!pid) {
          errors.push(`${ref || 'SHORT'}: sch_PrimitiveComponent.createShortCircuitFlag 未返回 primitiveId`);
          continue;
        }
        knownPartPids.add(pid);
        const finalRef = ref || pid;
        if (ref) registerShortFlagRef(pid, ref);
        placedShortRefs.push(finalRef);
        let actualPins = await fetchPinsForPrimitive(bridge, pid, finalRef);
        if (actualPins.length === 0) {
          actualPins = SHORT_CIRCUIT_FLAG_GEOMETRY.pins.map((lp) => {
            const wpt = transformLocalPoint(lp.x, lp.y, x, y, rotation, mirror);
            const pinRot = normalizeRotation90(
              (mirror && (lp.rotation === 0 || lp.rotation === 180)
                ? (lp.rotation + 180) % 360
                : lp.rotation) + rotation,
            );
            return {
              designator: finalRef,
              primitiveId: pid,
              pinNumber: lp.pinNumber,
              pinName: lp.pinName,
              x: wpt.x,
              y: wpt.y,
              rotation: pinRot,
              pinLength: lp.length,
            };
          });
        }
        placedPinCache.set(pid, actualPins);
        registerPinsInMap(sessionPinMap, actualPins);
        placedGeomMap.set(pid, SHORT_CIRCUIT_FLAG_GEOMETRY);
        placedMetaMap.set(pid, { x, y, rotation, mirror });
        placed.push({
          ref: finalRef,
          primitive_id: pid,
          x,
          y,
          rotation,
          ...(explicitRequestedXY && !adoptedDraftRefs.includes(ref)
            ? {
                requested_xy: explicitRequestedXY,
                snapped_delta: explicitSnapDelta,
                snap_reason: explicitSnapReason,
              }
            : {}),
          pins: [],
        });
        continue;
      }

      let created: Record<string, unknown> | undefined;
      try {
        created = (await bridge.callEda(
          'sch_PrimitiveComponent.create',
          [
            dev.rawDeviceItem ?? { uuid: dev.uuid, libraryUuid: dev.libraryUuid },
            x,
            y,
            resolvedSubPart || undefined,
            edaCreateRotation,
            mirror,
            addIntoBom,
            addIntoPcb,
          ],
          25000,
        )) as Record<string, unknown> | undefined;
      } catch (createErr) {
        const msg = createErr instanceof Error ? createErr.message : String(createErr);
        // Large symbols (e.g. 64-pin MCUs) can finish rendering slightly after CLI invoke times out,
        // leaving an unnamed `U?` ghost at (x, y) that blocks retries. Check the canvas and adopt it!
        if (/REQUEST_TIMEOUT|timed\s*out|超时/i.test(msg)) {
          await new Promise((r) => setTimeout(r, 400));
          const afterRaw = await fetchAllSchematicComponents(bridge, { types: ['part'] }).catch(() => undefined);
          if (Array.isArray(afterRaw)) {
            const ghost = afterRaw.find((c) => {
              if (str(c.componentType).toLowerCase() !== 'part') return false;
              const cpid = str(c.primitiveId);
              if (!cpid || knownPartPids.has(cpid)) return false;
              const cx = Number(c.x ?? NaN);
              const cy = Number(c.y ?? NaN);
              const nearPos = Number.isFinite(cx) && Number.isFinite(cy) && Math.abs(cx - x) <= 20 && Math.abs(cy - y) <= 20;
              const compUuid =
                c.component && typeof c.component === 'object'
                  ? str((c.component as Record<string, unknown>).uuid)
                  : '';
              const sameDev = Boolean(compUuid && compUuid === dev.uuid);
              const rawDes = str(c.designator);
              const looksUnnamed = !rawDes || rawDes.includes('?') || rawDes.toUpperCase() === ref.toUpperCase();
              return nearPos && (sameDev || looksUnnamed);
            });
            if (ghost) {
              created = ghost;
            }
          }
        }
        if (!created) {
          throw createErr;
        }
      }

      const pid = str(created?.primitiveId);
      if (!pid) {
        errors.push(`${ref}: sch_PrimitiveComponent.create 未返回 primitiveId`);
        continue;
      }
      knownPartPids.add(pid);

      // Self-heal if a future EasyEDA SDK release or mock bridge interprets create() as CCW directly
      if (
        typeof created?.rotation === 'number' &&
        normalizeRotation90(Number(created.rotation)) !== rotation
      ) {
        await bridge.callEda('sch_PrimitiveComponent.modify', [pid, { rotation }], 8000);
      }

      const finalRef = ref || str(created?.designator) || pid;

      // Separate modify calls for designator & Value to avoid EasyEDA cmdKey quirk.
      // Guardrail: when placing an LCSC/library device that ALREADY carries a canonical short `Value`
      // (e.g. "100nF", "10uF", "5.1kΩ"), preserve the library's official Value unless `force_value: true`
      // — overwriting it with spec-bloated strings like "100nF 50V X7R" triggers EasyEDA ATTRMATCHCODE
      // DRC warnings AND causes wide silkscreen text overlaps across neighboring passives.
      if (ref) {
        await bridge.callEda('sch_PrimitiveComponent.modify', [pid, { designator: ref }], 8000);
      }
      if (spec.value?.trim()) {
        const libDefaultVal = dev.defaultValue || extractDeviceDefaultValue(created);
        if (libDefaultVal && !spec.force_value) {
          if (spec.value.trim() !== libDefaultVal) {
            valueNotices.push(
              `${finalRef}: 保留嘉立创库规范短值 "${libDefaultVal}"（未覆写 "${spec.value.trim()}"，防叠字及 ATTRMATCHCODE 警告；确需强改可传 force_value:true）`,
            );
          }
        } else {
          const valToWrite = spec.force_value
            ? spec.value.trim()
            : sanitizePassiveDisplayValue(finalRef, spec.value.trim());
          try {
            await bridge.callEda(
              'sch_PrimitiveComponent.modify',
              [pid, { otherProperty: { Value: valToWrite } }],
              8000,
            );
          } catch {
            // Non-fatal
          }
        }
      }

      // Passive display name hygiene: replace LCSC library's `={制造商编号}` / raw MPN display
      // (e.g. `0402WGF5101TCE`, `0603WAF1001T5E`, `BLM18AG221SN1D`) with a concise electrical value
      // (`={Value}` / `={阻值}` / `5.1kΩ` / `220Ω@100MHz`) while leaving BOM/supplier/MPN untouched.
      const passiveDisplayName = resolvePassiveDisplayName(finalRef, created, dev, spec.value);
      if (passiveDisplayName) {
        try {
          await bridge.callEda('sch_PrimitiveComponent.modify', [pid, { name: passiveDisplayName }], 8000);
        } catch {
          // Non-fatal
        }
      }

      // Immediately read back pins if this component used `align` (closed-loop 0-error check)
      // OR if a subsequent component in this batch aligns to this component.
      const needsImmediatePins = Boolean(desiredAlignPin) || alignTargetRefs.has(finalRef.toUpperCase());
      if (needsImmediatePins) {
        let actualPins = await fetchPinsForPrimitive(bridge, pid, finalRef);
        if (desiredAlignPin) {
          const hit = findPlacedPin(actualPins, desiredAlignPin.myPin);
          if (hit) {
            const dx = roundHalf(desiredAlignPin.x - hit.x);
            const dy = roundHalf(desiredAlignPin.y - hit.y);
            if (Math.abs(dx) > 0.01 || Math.abs(dy) > 0.01) {
              x = roundHalf(x + dx);
              y = roundHalf(y + dy);
              await bridge.callEda('sch_PrimitiveComponent.modify', [pid, { x, y }], 8000);
              actualPins = await fetchPinsForPrimitive(bridge, pid, finalRef);
            }
          } else {
            errors.push(`${finalRef}: align.my_pin "${desiredAlignPin.myPin}" 未匹配到实际引脚，已按近似坐标放置`);
          }
        }
        placedPinCache.set(pid, actualPins);
        registerPinsInMap(sessionPinMap, actualPins);
      }

      if (geom) placedGeomMap.set(pid, geom);
      placedMetaMap.set(pid, { x, y, rotation, mirror });

      placed.push({
        ref: finalRef,
        ...(lcsc ? { lcsc } : {}),
        primitive_id: pid,
        x,
        y,
        rotation,
        ...(explicitRequestedXY && !adoptedDraftRefs.includes(ref)
          ? {
              requested_xy: explicitRequestedXY,
              snapped_delta: explicitSnapDelta,
              snap_reason: explicitSnapReason,
            }
          : {}),
        ...(dnp ? { dnp: true } : {}),
        pins: [],
      });
    } catch (err) {
      errors.push(`${ref || lcsc}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Batch-read remaining pins in parallel
  await Promise.all(
    placed.map(async (item) => {
      const pins =
        placedPinCache.get(item.primitive_id) ??
        (await fetchPinsForPrimitive(bridge, item.primitive_id, item.ref));
      placedPinCache.set(item.primitive_id, pins);
      item.pins = pins.map(formatCompactPin);

      const geom = placedGeomMap.get(item.primitive_id);
      const meta = placedMetaMap.get(item.primitive_id);
      const box =
        geom && meta
          ? transformLocalBBox(geom.fullBBox, meta.x, meta.y, meta.rotation, meta.mirror)
          : inferBBoxesFromPins(item.x, item.y, pins).fullBBox;
      item.bbox = [box.minX, box.minY, box.maxX, box.maxY];
    }),
  );

  // Draw optional module framing box (supports explicit coords, auto_fit on current batch, OR auto_fit on existing `refs`!)
  let regionRectId: string | undefined;
  let regionTitleId: string | undefined;
  let regionDescId: string | undefined;
  const replacedRectIds: string[] = [];
  const replacedTextIds: string[] = [];
  if (input.region_box) {
    const rb = input.region_box;
    let rx: number | undefined = typeof rb.x === 'number' ? snapGrid(rb.x, 5) : undefined;
    let ry: number | undefined = typeof rb.y === 'number' ? snapGrid(rb.y, 5) : undefined;
    let rw: number | undefined = typeof rb.width === 'number' ? Math.max(40, snapGrid(rb.width, 5)) : undefined;
    let rh: number | undefined = typeof rb.height === 'number' ? Math.max(40, snapGrid(rb.height, 5)) : undefined;

    if (rb.auto_fit || rx === undefined || ry === undefined || rw === undefined || rh === undefined) {
      const excludeSet = new Set(
        (Array.isArray(rb.exclude_refs) ? rb.exclude_refs : [])
          .map((r) => r.trim().toUpperCase())
          .filter(Boolean),
      );
      const obsByRef = new Map<string, BBox>();
      for (const o of preCtx.obstacles) {
        obsByRef.set(o.ref.toUpperCase(), o.fullBBox);
      }
      for (const p of placed) {
        if (p.bbox) {
          obsByRef.set(p.ref.toUpperCase(), { minX: p.bbox[0], minY: p.bbox[1], maxX: p.bbox[2], maxY: p.bbox[3] });
        }
      }

      const targetRefSet = new Set<string>();
      const targetBoxes: BBox[] = [];
      if (Array.isArray(rb.refs) && rb.refs.length > 0) {
        for (const rawR of rb.refs) {
          const r = rawR.trim().toUpperCase();
          if (!r || excludeSet.has(r)) continue;
          const b = obsByRef.get(r);
          if (b) {
            targetRefSet.add(r);
            targetBoxes.push(b);
          }
        }
      }
      if (targetBoxes.length === 0) {
        for (const p of placed) {
          const r = p.ref.toUpperCase();
          if (excludeSet.has(r)) continue;
          if (p.bbox) {
            targetRefSet.add(r);
            targetBoxes.push({ minX: p.bbox[0], minY: p.bbox[1], maxX: p.bbox[2], maxY: p.bbox[3] });
          }
        }
      }

      const union = mergeBBoxes(targetBoxes);
      if (union) {
        // Gather exact pin coordinates for target refs vs foreign refs so we ONLY fold in wires, flags & ports
        // that belong to `targetRefSet` (never swallowing a neighboring module's flags/ports like the colon LEDs!).
        const targetPinPts: Point2D[] = [];
        const foreignPinPts: Point2D[] = [];
        for (const p of preCtx.allPins) {
          const r = p.designator.toUpperCase();
          if (targetRefSet.has(r)) targetPinPts.push({ x: p.x, y: p.y });
          else foreignPinPts.push({ x: p.x, y: p.y });
        }
        for (const item of placed) {
          const r = item.ref.toUpperCase();
          const pins = placedPinCache.get(item.primitive_id) ?? [];
          for (const p of pins) {
            if (targetRefSet.has(r)) targetPinPts.push({ x: p.x, y: p.y });
            else foreignPinPts.push({ x: p.x, y: p.y });
          }
        }

        const ptNear = (pt: Point2D, list: Point2D[], tol = 1.0) =>
          list.some((q) => Math.abs(pt.x - q.x) <= tol && Math.abs(pt.y - q.y) <= tol);
        const segHitsList = (segs: Array<[Point2D, Point2D]>, list: Point2D[], tol = 1.0) =>
          list.some((pt) => segs.some(([a, b]) => pointOnSegment(pt, a, b, tol)));

        // Include live canvas wires belonging solely to `targetRefSet` (propagate along bends stopping at foreign pins)
        let visualUnion: BBox = { ...union };
        const ownedWireSegs: Array<[Point2D, Point2D]> = [];
        try {
          const liveWires = await fetchAllSchematicWires(bridge).catch(() => []);
          const wireList = (Array.isArray(liveWires) ? liveWires : [])
            .map((w) => extractRawWireSegments(w.line))
            .filter((segs) => segs.length > 0);
          const ownedIdx = new Set<number>();
          for (let i = 0; i < wireList.length; i++) {
            const segs = wireList[i];
            if (segHitsList(segs, targetPinPts) && !segHitsList(segs, foreignPinPts)) {
              ownedIdx.add(i);
            }
          }
          let grown = true;
          while (grown) {
            grown = false;
            const frontier: Point2D[] = [];
            for (const i of ownedIdx) {
              for (const [a, b] of wireList[i]) {
                if (!ptNear(a, foreignPinPts)) frontier.push(a);
                if (!ptNear(b, foreignPinPts)) frontier.push(b);
              }
            }
            if (frontier.length === 0) break;
            for (let i = 0; i < wireList.length; i++) {
              if (ownedIdx.has(i)) continue;
              const segs = wireList[i];
              if (segHitsList(segs, foreignPinPts)) continue;
              if (segHitsList(segs, frontier)) {
                ownedIdx.add(i);
                grown = true;
              }
            }
          }
          for (const i of ownedIdx) {
            for (const seg of wireList[i]) {
              ownedWireSegs.push(seg);
              const sbox: BBox = {
                minX: Math.min(seg[0].x, seg[1].x),
                minY: Math.min(seg[0].y, seg[1].y),
                maxX: Math.max(seg[0].x, seg[1].x),
                maxY: Math.max(seg[0].y, seg[1].y),
              };
              visualUnion = mergeBBoxes([visualUnion, sbox]) ?? visualUnion;
            }
          }
        } catch {
          // Non-fatal: continue with parts + flags/ports union
        }

        // Fold in ONLY netflags/netports attached to `targetRefSet` (via pins or owned wires, or strictly closer
        // to target parts than any foreign part within 65 units) using real symbol+label bounding boxes!
        const foreignBoxes: BBox[] = [];
        const excludedBoxes: BBox[] = [];
        for (const [r, b] of obsByRef.entries()) {
          if (targetRefSet.has(r)) continue;
          foreignBoxes.push(b);
          if (excludeSet.has(r)) excludedBoxes.push(b);
        }
        const distPtToBox = (pt: Point2D, b: BBox): number => {
          const dx = Math.max(b.minX - pt.x, 0, pt.x - b.maxX);
          const dy = Math.max(b.minY - pt.y, 0, pt.y - b.maxY);
          return Math.hypot(dx, dy);
        };

        const liveCompsForBox =
          placed.length > 0
            ? await fetchAllSchematicComponents(bridge, { types: ['netflag', 'netport'] }).catch(() => preCtx.rawComps)
            : preCtx.rawComps;
        for (const raw of liveCompsForBox) {
          const cType = str(raw.componentType).toLowerCase();
          if (cType !== 'netflag' && cType !== 'netport') continue;
          const fx = Number(raw.x);
          const fy = Number(raw.y);
          if (!Number.isFinite(fx) || !Number.isFinite(fy)) continue;
          const pt: Point2D = { x: roundHalf(fx), y: roundHalf(fy) };
          if (ptNear(pt, foreignPinPts)) continue;
          const attachedToOwned =
            ptNear(pt, targetPinPts) ||
            ownedWireSegs.some(([a, b]) => pointOnSegment(pt, a, b, 1.0));
          let belongsToTarget = attachedToOwned;
          if (!belongsToTarget && ownedWireSegs.length === 0) {
            const dTarget = Math.min(...targetBoxes.map((b) => distPtToBox(pt, b)));
            const dForeign =
              foreignBoxes.length > 0 ? Math.min(...foreignBoxes.map((b) => distPtToBox(pt, b))) : Infinity;
            if (dTarget <= 65 && dTarget + 5 < dForeign) {
              belongsToTarget = true;
            }
          }
          if (!belongsToTarget) continue;

          const rot = normalizeRotation90(Number(raw.rotation ?? 0));
          const netName = str(raw.net) || str(raw.name);
          let fbox: BBox;
          if (cType === 'netport') {
            const subComp =
              raw.component && typeof raw.component === 'object'
                ? (raw.component as Record<string, unknown>)
                : undefined;
            const compName = str(subComp?.name || raw.name);
            const pDir = inferPortWireDir(compName, rot);
            fbox = estimatePortBBox(pDir, pt.x, pt.y, netPortDeviceHidesName(compName) ? undefined : netName);
          } else {
            const railKind = classifyPowerOrGroundNet(netName) ?? 'GND';
            fbox = estimateFlagBBox(railKind, pt.x, pt.y, rot, netName);
          }
          visualUnion = mergeBBoxes([visualUnion, fbox]) ?? visualUnion;
        }

        const margin = typeof rb.margin === 'number' && Number.isFinite(rb.margin) ? Math.max(20, rb.margin) : 45;
        const flagPad = 20;
        let minXBound = Math.min(union.minX - margin, visualUnion.minX - flagPad);
        let minYBound = Math.min(union.minY - margin, visualUnion.minY - flagPad);
        let maxXBound = Math.max(union.maxX + margin, visualUnion.maxX + flagPad);
        let maxYBound = Math.max(union.maxY + margin, visualUnion.maxY + flagPad);

        // Trim padding margins away from any explicitly excluded refs (and prevent unnecessary overlap!)
        const clampBoxes = excludedBoxes.length > 0 ? excludedBoxes : [];
        for (const eb of clampBoxes) {
          const yOverlaps = eb.maxY > minYBound && eb.minY < maxYBound;
          const xOverlaps = eb.maxX > minXBound && eb.minX < maxXBound;
          if (yOverlaps && eb.minX >= visualUnion.maxX + 10 && maxXBound > eb.minX - 10) {
            maxXBound = Math.max(visualUnion.maxX + 10, eb.minX - 10);
          }
          if (yOverlaps && eb.maxX <= visualUnion.minX - 10 && minXBound < eb.maxX + 10) {
            minXBound = Math.min(visualUnion.minX - 10, eb.maxX + 10);
          }
          if (xOverlaps && eb.minY >= visualUnion.maxY + 10 && maxYBound > eb.minY - 10) {
            maxYBound = Math.max(visualUnion.maxY + 10, eb.minY - 10);
          }
          if (xOverlaps && eb.maxY <= visualUnion.minY - 10 && minYBound < eb.maxY + 10) {
            minYBound = Math.min(visualUnion.minY - 10, eb.maxY + 10);
          }
        }

        rx = snapGrid(minXBound, 10);
        ry = snapGrid(maxYBound, 10); // EasyEDA sch_PrimitiveRectangle expects topLeftY (maxY)
        rw = Math.max(80, snapGrid(maxXBound - rx, 10));
        rh = Math.max(80, snapGrid(ry - snapGrid(minYBound, 10), 10));
      }
    }

    if (rx !== undefined && ry !== undefined && rw !== undefined && rh !== undefined) {
      try {
        if (rb.replace === true) {
          const newBox: BBox = {
            minX: rx,
            minY: roundHalf(ry - rh),
            maxX: roundHalf(rx + rw),
            maxY: ry,
          };
          const reqTitle = rb.title?.trim() ?? '';
          const [rawRectsRes, rawTextsRes] = await Promise.all([
            bridge.callEda('sch_PrimitiveRectangle.getAll', [], 8000).catch(() => []),
            bridge.callEda('sch_PrimitiveText.getAll', [], 8000).catch(() => []),
          ]);
          const existingRects = Array.isArray(rawRectsRes)
            ? (rawRectsRes as Array<Record<string, unknown>>)
            : [];
          const existingTexts = (Array.isArray(rawTextsRes) ? (rawTextsRes as Array<Record<string, unknown>>) : [])
            .map((t) => ({
              id: str(t.primitiveId),
              content: (str(t.content) || str(t.text)).trim(),
              x: Number(t.x),
              y: Number(t.y),
            }))
            .filter((t) => Boolean(t.id) && Number.isFinite(t.x) && Number.isFinite(t.y));

          const rectIdsToDel = new Set<string>();
          const textIdsToDel = new Set<string>();
          for (const r of existingRects) {
            const rid = str(r.primitiveId);
            const rtx = Number(r.topLeftX);
            const rty = Number(r.topLeftY);
            const rrw = Number(r.width);
            const rrh = Number(r.height);
            if (!rid || !Number.isFinite(rtx) || !Number.isFinite(rty) || !Number.isFinite(rrw) || !Number.isFinite(rrh)) {
              continue;
            }
            const rBox: BBox = {
              minX: roundHalf(rtx),
              minY: roundHalf(rty - rrh),
              maxX: roundHalf(rtx + rrw),
              maxY: roundHalf(rty),
            };
            const headerTexts = existingTexts.filter(
              (t) =>
                t.x >= rBox.minX - 10 &&
                t.x <= rBox.maxX &&
                t.y >= rBox.maxY - 5 &&
                t.y <= rBox.maxY + 42,
            );
            const overlapsTarget = bboxesOverlap(rBox, newBox, false);
            const sameTitle =
              Boolean(reqTitle) && headerTexts.some((t) => t.content === reqTitle);
            if (overlapsTarget || sameTitle) {
              rectIdsToDel.add(rid);
              for (const ht of headerTexts) textIdsToDel.add(ht.id);
            }
          }
          if (rectIdsToDel.size > 0) {
            const ids = Array.from(rectIdsToDel);
            await bridge.callEda('sch_PrimitiveRectangle.delete', [ids], 8000).catch(() => {});
            replacedRectIds.push(...ids);
          }
          if (textIdsToDel.size > 0) {
            const ids = Array.from(textIdsToDel);
            await bridge.callEda('sch_PrimitiveText.delete', [ids], 8000).catch(() => {});
            replacedTextIds.push(...ids);
          }
        }
        const rect = (await bridge.callEda(
          'sch_PrimitiveRectangle.create',
          [rx, ry, rw, rh, 0, 0, rb.color || '#2563EB', 'none', 1, 1],
          8000,
        )) as Record<string, unknown> | undefined;
        regionRectId = str(rect?.primitiveId) || undefined;
        const hasDesc = Boolean(rb.description?.trim());
        // Fixed clean spacing above the top border line `ry` so title/description never touch the dashed frame
        if (rb.title?.trim()) {
          const titleY = hasDesc ? ry + 30 : ry + 14;
          const txt = (await bridge.callEda(
            'sch_PrimitiveText.create',
            [rx + 10, titleY, rb.title.trim(), 0, rb.color || '#2563EB', null, 12, true],
            8000,
          )) as Record<string, unknown> | undefined;
          regionTitleId = str(txt?.primitiveId) || undefined;
        }
        if (hasDesc) {
          const descTxt = (await bridge.callEda(
            'sch_PrimitiveText.create',
            [rx + 10, ry + 12, rb.description!.trim(), 0, '#475569', null, 9, false],
            8000,
          )) as Record<string, unknown> | undefined;
          regionDescId = str(descTxt?.primitiveId) || undefined;
        }
      } catch (err) {
        errors.push(`region_box: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  const noteIds: string[] = [];
  const placedNotes: Array<{ x: number; y: number; text: string }> = [];
  if (Array.isArray(input.notes)) {
    for (const n of input.notes) {
      if (!n.text?.trim()) continue;
      const nx = snapGrid(n.x, 5);
      const ny = snapGrid(n.y, 5);
      try {
        const txt = (await bridge.callEda(
          'sch_PrimitiveText.create',
          [nx, ny, n.text.trim(), 0, n.color || null],
          8000,
        )) as Record<string, unknown> | undefined;
        const tid = str(txt?.primitiveId);
        if (tid) noteIds.push(tid);
        placedNotes.push({ x: nx, y: ny, text: n.text.trim() });
      } catch (err) {
        errors.push(`note "${n.text.slice(0, 20)}": ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // Run lightweight layout collision & sheet-boundary check + occupancy guidance on the updated page
  let layoutWarnings: string[] = [];
  let safeArea = undefined;
  let canvasOccupancy: CanvasOccupancySummary | undefined = undefined;
  try {
    const pageCtx = await collectPageGeometryContext(bridge);
    safeArea = await computeSheetSafeAreaLive(bridge, pageCtx.rawComps, pageCheck.pageInfo);
    const focusRefs = new Set(placed.map((p) => p.ref));
    layoutWarnings = analyzeLayoutCollisions(pageCtx.obstacles, safeArea, placedNotes, focusRefs);
    canvasOccupancy = computeCanvasOccupancy(pageCtx.obstacles, safeArea);
  } catch {
    // Non-fatal
  }

  if (manualPolarityWarnings.length > 0) {
    layoutWarnings = [...manualPolarityWarnings, ...layoutWarnings];
  }

  clearNetlistCache();

  return {
    ok: errors.length === 0 || placed.length > 0,
    page: pageCheck.pageName || undefined,
    placed_count: placed.length,
    placed,
    ...(placedShortRefs.length > 0
      ? {
          short_flag_note: `原生短接标志 (${placedShortRefs.join(', ')}) 属于零 BOM/零封装 short_symbol：不进入 BOM/PCB（立创底层 get() 对象上的 addIntoBom/addIntoPcb 仅为非器件基类默认值，请忽略且勿调 modify/重放），实时网表会将两端别名合并为一个主网名属正常行为；后续连线可直接用 ${placedShortRefs[0]}.1 / ${placedShortRefs[0]}.2 或返回引脚坐标。`,
        }
      : {}),
    ...(adoptedDraftRefs.length > 0 ? { adopted_draft_slots: Array.from(new Set(adoptedDraftRefs)) } : {}),
    ...(regionRectId ? { region_rect_id: regionRectId } : {}),
    ...(regionTitleId ? { region_title_id: regionTitleId } : {}),
    ...(regionDescId ? { region_description_id: regionDescId } : {}),
    ...(replacedRectIds.length > 0 ? { replaced_rect_ids: replacedRectIds } : {}),
    ...(replacedTextIds.length > 0 ? { replaced_text_ids: replacedTextIds } : {}),
    ...(noteIds.length > 0 ? { note_ids: noteIds } : {}),
    ...(canvasOccupancy ? { canvas_occupancy: canvasOccupancy } : {}),
    ...(placementDraftPrior ? { draft_prior: placementDraftPrior } : {}),
    ...(layoutWarnings.length > 0 ? { layout_warnings: layoutWarnings } : {}),
    ...(aestheticReviewReminders.length > 0
      ? { aesthetic_review_reminder: aestheticReviewReminders.join(' ') }
      : {}),
    ...(valueNotices.length > 0 ? { value_notices: valueNotices } : {}),
    ...(errors.length > 0 ? { errors } : {}),
  };
}
