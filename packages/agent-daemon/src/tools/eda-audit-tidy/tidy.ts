import type { EdaBridge } from '../../bridge/edaBridge.js';
import {
  bboxesOverlap,
  expandBBox,
  normalizeRotation90,
  roundHalf,
  SHEET_PRESETS,
  type Point2D,
  type SheetSafeArea,
} from '../edaGeometry.js';
import {
  clearNetlistCache,
  configureSchematicPageProperties,
  getParsedNetlist,
  isTitleBlockDataReady,
  waitForSchematicDocsConsistent,
} from '../edaInspectService.js';
import {
  ensureNameShowingNetPortBindings,
  ensureTargetSchematicPage,
  moveOrModifyNetFlagOrPort,
} from '../edaSchematicWriteService.js';
import {
  runDraftJudgeAdvisor,
  translateDraftJudgeAlerts,
  type DraftJudgeAlert,
  type DraftJudgeReport,
} from '../schNeuralAdvisor.js';
import { buildDraftJudgePageInput } from './audit.js';
import { discoverClusters, type PageWireItem, type TidyGroupBy } from './clusterDiscovery.js';
import {
  computePinFirstGridOffset,
  orderClustersByElectricalFlow,
  planHomingAndReflow,
  type ClusterLayoutBox,
} from './gridAndReflow.js';
import {
  AUTO_NET_RE,
  computeNetlistFingerprint,
  diffNetlistFingerprints,
  shiftBBox,
  shiftWireLine,
  snapGrid,
  str,
  type NetlistDiffResult,
  type NetlistFingerprint,
} from './helpers.js';
import { runSchematicReannotation, type ReannotateResult } from './reannotate.js';
import { collectFullPagePrimitives, loadWorkspaceBlueprints } from './snapshotAndDiff.js';

// ============================================================================
// Public Tool 2: tidySchematic (Topology-Preserving Geometric Engine + Rollback)
// ============================================================================

export type TidyOperation =
  | 'home_to_sheet'
  | 'reflow_modules'
  | 'snap_grid'
  | 'sync_frames'
  | 'clean_orphan_wires'
  | 'reannotate';

export interface TidySchematicInput {
  target_page?: string;
  operations?: TidyOperation[];
  dry_run?: boolean;
  grid?: 'auto' | 5 | 10;
  module_gap?: number;
  cluster_order?: string[];
  explicit_moves?: Array<{ cluster_id: string; dx: number; dy: number }>;
  frame_descriptions?: Record<string, { title?: string; description?: string; color?: string }>;
  verify_netlist?: boolean;
  auto_rollback?: boolean;
  /** Optional scope for `reannotate` operation: `'project'` (default when target_page omitted) or `'page'` */
  reannotate_scope?: 'page' | 'project';
  /** Optional toggle for `Draft-Judge` priority guidance during tidy/reflow (default: true; degrades silently when ORT is unavailable) */
  use_draft_judge?: boolean;
  /** When `reflow_modules` overflows the current sheet, automatically enlarge sheet size (A3->A2->A1) before packing instead of failing (default: true for reflow_modules) */
  auto_enlarge_sheet?: boolean;
  /** When `reflow_modules` runs on a single-module page, split into independent physical connected sub-blocks so every subcircuit can be neatly arranged (default: true for reflow_modules) */
  split_subclusters?: boolean;
  /** Optional cluster grouping strategy for reflow/moves: `'physical'` (default), `'frame'`, `'net'`, or `'proximity'` */
  group_by?: TidyGroupBy;
  cwd?: string;
}

interface CanvasRollbackSnapshot {
  comps: Array<{ pid: string; x: number; y: number }>;
  recreatedFlagsPorts: Array<{ newPid: string; raw: Record<string, unknown> }>;
  createdWireIds: string[];
  texts: Array<{ pid: string; x: number; y: number }>;
  rects: Array<{ pid: string; topLeftX: number; topLeftY: number; width: number; height: number }>;
  polys: Array<{ pid: string; line: unknown }>;
  attrs: Array<{ pid: string; x: number; y: number }>;
  createdRectIds: string[];
  createdTextIds: string[];
  deletedWires: Array<{ segments: Array<[Point2D, Point2D]>; rawLine: unknown; net: string }>;
}

/**
 * Recreate a wire cleanly segment-by-segment at (dx, dy) while preserving its explicit net label.
 * EasyEDA Pro's `sch_PrimitiveWire.getAll()` returns merged multi-branch wires as flat [x1,y1,x2,y2,x3,y3,x4,y4]
 * arrays, AND calling `sch_PrimitiveWire.modify(wid, { line })` in-place strips `net` labels and causes
 * mid-flight auto-merges with unmoved wires (destroying primitiveIds and breaking rollback).
 * Recreating per-segment with `sch_PrimitiveWire.create([ax,ay,bx,by], net)` avoids both bugs completely.
 */
async function recreateWireFromSegments(
  bridge: EdaBridge,
  segments: Array<[Point2D, Point2D]>,
  rawLine: unknown,
  net: string,
  dx: number,
  dy: number,
): Promise<string[]> {
  const cleanNet = net && !AUTO_NET_RE.test(net) ? net.trim() : '';
  const createdIds: string[] = [];
  if (segments.length === 0) {
    const shifted = dx === 0 && dy === 0 ? rawLine : shiftWireLine(rawLine, dx, dy);
    const res = (await bridge
      .callEda('sch_PrimitiveWire.create', cleanNet ? [shifted, cleanNet] : [shifted], 8000)
      .catch(() => undefined)) as Record<string, unknown> | undefined;
    const wid = str(res?.primitiveId);
    if (wid) createdIds.push(wid);
    return createdIds;
  }

  // Pick the longest horizontal segment (or overall longest) to carry the wire's net label once
  let labelIdx = 0;
  let bestScore = -1;
  for (let i = 0; i < segments.length; i++) {
    const [a, b] = segments[i];
    const len = Math.abs(b.x - a.x) + Math.abs(b.y - a.y);
    const isHoriz = Math.abs(b.y - a.y) <= 0.5;
    const score = len + (isHoriz ? 1000 : 0);
    if (score > bestScore) {
      bestScore = score;
      labelIdx = i;
    }
  }

  for (let i = 0; i < segments.length; i++) {
    const [a, b] = segments[i];
    const segLine = [
      roundHalf(a.x + dx),
      roundHalf(a.y + dy),
      roundHalf(b.x + dx),
      roundHalf(b.y + dy),
    ];
    const segNet = i === labelIdx && cleanNet ? cleanNet : undefined;
    const res = (await bridge
      .callEda('sch_PrimitiveWire.create', segNet ? [segLine, segNet] : [segLine], 8000)
      .catch(() => undefined)) as Record<string, unknown> | undefined;
    const wid = str(res?.primitiveId);
    if (wid) createdIds.push(wid);
  }
  return createdIds;
}

async function restoreCanvasSnapshot(bridge: EdaBridge, snap: CanvasRollbackSnapshot): Promise<void> {
  if (snap.createdRectIds.length > 0) {
    await bridge.callEda('sch_PrimitiveRectangle.delete', [snap.createdRectIds], 8000).catch(() => {});
  }
  if (snap.createdTextIds.length > 0) {
    await bridge.callEda('sch_PrimitiveText.delete', [snap.createdTextIds], 8000).catch(() => {});
  }
  // Delete ALL shifted wires created during forward pass BEFORE recreating originals (prevents any auto-merge collision!)
  if (snap.createdWireIds.length > 0) {
    await bridge.callEda('sch_PrimitiveWire.delete', [snap.createdWireIds], 8000).catch(() => {});
  }
  for (const c of snap.comps) {
    await bridge.callEda('sch_PrimitiveComponent.modify', [c.pid, { x: c.x, y: c.y }], 6000).catch(() => {});
  }
  for (const fp of snap.recreatedFlagsPorts) {
    await moveOrModifyNetFlagOrPort(
      bridge,
      { ...fp.raw, primitiveId: fp.newPid },
      {
        x: roundHalf(Number(fp.raw.x ?? 0)),
        y: roundHalf(Number(fp.raw.y ?? 0)),
        rotation: normalizeRotation90(Number(fp.raw.rotation ?? 0)),
        mirror: Boolean(fp.raw.mirror),
        net: str(fp.raw.net) || str(fp.raw.name),
      },
    ).catch(() => {});
  }
  for (const dw of snap.deletedWires) {
    await recreateWireFromSegments(bridge, dw.segments, dw.rawLine, dw.net, 0, 0).catch(() => {});
  }
  for (const t of snap.texts) {
    await bridge.callEda('sch_PrimitiveText.modify', [t.pid, { x: t.x, y: t.y }], 6000).catch(() => {});
  }
  for (const r of snap.rects) {
    await bridge
      .callEda(
        'sch_PrimitiveRectangle.modify',
        [r.pid, { topLeftX: r.topLeftX, topLeftY: r.topLeftY, width: r.width, height: r.height }],
        6000,
      )
      .catch(() => {});
  }
  for (const p of snap.polys) {
    await bridge.callEda('sch_PrimitivePolygon.modify', [p.pid, { line: p.line }], 6000).catch(() => {});
  }
  for (const a of snap.attrs) {
    await bridge.callEda('sch_PrimitiveAttribute.modify', [a.pid, { x: a.x, y: a.y }], 6000).catch(() => {});
  }
  if (snap.deletedWires.length > 0 || snap.recreatedFlagsPorts.length > 0) {
    const synced = await waitForSchematicDocsConsistent(bridge, 10000);
    if (!synced) await new Promise((r) => setTimeout(r, 200));
  }
  clearNetlistCache();
}

export async function tidySchematic(bridge: EdaBridge, input: TidySchematicInput = {}) {
  const ops: TidyOperation[] =
    Array.isArray(input.operations) && input.operations.length > 0
      ? input.operations
      : ['home_to_sheet', 'snap_grid'];
  const opSet = new Set<TidyOperation>(ops);
  const dryRun = input.dry_run === true;
  const gridMode: 'auto' | 5 | 10 = input.grid === 5 || input.grid === 10 ? input.grid : 'auto';
  const verifyNetlist = input.verify_netlist !== false;
  const autoRollback = input.auto_rollback !== false;

  const target = await ensureTargetSchematicPage(bridge, input.target_page);
  if (!target.ok) return { ok: false, error: target.error };

  const blueprints = await loadWorkspaceBlueprints(input.cwd);
  const pageData = await collectFullPagePrimitives(
    bridge,
    target.pageInfo ?? null,
    target.pageName || 'CurrentPage',
    target.pageUuid || '',
  );
  // For post-build `reflow_modules` on a single-task page (e.g. 7 independent power subcircuits on P1_Power),
  // discover independent physical connected sub-blocks instead of collapsing the entire page into 1 immovable blueprint monolith!
  const pageRefsSet = new Set(pageData.obstacles.map((o) => o.ref.toUpperCase()));
  const matchedBlueprintsOnPage = blueprints.filter((bp) =>
    bp.refs.some((r) => pageRefsSet.has(r.toUpperCase())),
  );
  const groupBy: TidyGroupBy =
    input.group_by === 'frame' || input.group_by === 'net' || input.group_by === 'proximity'
      ? input.group_by
      : 'physical';
  const shouldSplitSubclusters =
    (opSet.has('reflow_modules') &&
      input.split_subclusters !== false &&
      matchedBlueprintsOnPage.length <= 1) ||
    groupBy !== 'physical';
  const discovery = discoverClusters({
    obstacles: pageData.obstacles,
    pins: pageData.allPins,
    wires: pageData.wires,
    flagsAndPorts: pageData.flagsAndPorts,
    rectangles: pageData.rectangles,
    texts: pageData.texts,
    polygons: pageData.polygons,
    blueprintModules: shouldSplitSubclusters ? [] : blueprints,
    groupBy,
  });

  // Accumulate per-cluster total rigid-body shift (dx, dy)
  const totalShift = new Map<string, { dx: number; dy: number; reasons: string[] }>();
  for (const cl of discovery.clusters) {
    totalShift.set(cl.id, { dx: 0, dy: 0, reasons: [] });
  }

  const notes: string[] = [...discovery.bridgeWireWarnings];

  // Optional `Draft-Judge` readability scan to identify worst components, polish suggestions & cluster priority
  let tidyDraftJudge: DraftJudgeReport | undefined;
  let tidyPolishSuggestions: DraftJudgeAlert[] = [];
  let draftJudgeClusterOrder: string[] | undefined;
  const clusterDefectScore = new Map<string, { score: number; worstRefs: string[] }>();
  if (input.use_draft_judge !== false && pageData.obstacles.length > 0) {
    try {
      // Never issue an extra `sch_Netlist.getNetlist` RPC before `beforeFingerprint` — `buildDraftJudgePageInput`
      // infers pin nets cleanly from wire segments and net flags already in `pageData`.
      const judgeInput = buildDraftJudgePageInput(pageData, null);
      const judge = await runDraftJudgeAdvisor(judgeInput, { topK: 8 });
      if (judge) {
        tidyDraftJudge = judge;
        tidyPolishSuggestions = translateDraftJudgeAlerts(judge, judgeInput, 0.55);
        const worstByRef = new Map(judge.top_k_worst.map((w) => [w.ref.toUpperCase(), w]));
        for (const cl of discovery.clusters) {
          let maxScore = 0;
          const hitRefs: string[] = [];
          for (const r of cl.refs) {
            const w = worstByRef.get(r.toUpperCase());
            if (w) {
              if (w.defect_score > maxScore) maxScore = w.defect_score;
              hitRefs.push(`${w.ref}(${w.primary_defect})`);
            }
          }
          clusterDefectScore.set(cl.id, { score: maxScore, worstRefs: hitRefs });
        }
        const ranked = discovery.clusters
          .slice()
          .sort((a, b) => (clusterDefectScore.get(b.id)?.score ?? 0) - (clusterDefectScore.get(a.id)?.score ?? 0));
        if (ranked.length > 1 && (clusterDefectScore.get(ranked[0].id)?.score ?? 0) >= 0.45) {
          draftJudgeClusterOrder = ranked.map((c) => c.id);
          const topInfo = clusterDefectScore.get(ranked[0].id);
          notes.push(
            `Draft-Judge 审美优先队列（readability=${judge.readability_score}）：优先整修 ${ranked[0].id} [${(topInfo?.worstRefs ?? []).slice(0, 3).join(', ')}]`,
          );
        }
      }
    } catch {
      // Graceful degradation to pure deterministic tidy
    }
  }

  // Phase 1: Pin-First Grid Alignment (cluster-coherent rigid snap)
  if (opSet.has('snap_grid')) {
    for (const cl of discovery.clusters) {
      const gp = computePinFirstGridOffset(cl.pins, gridMode);
      if (gp.dx !== 0 || gp.dy !== 0) {
        const entry = totalShift.get(cl.id)!;
        entry.dx = roundHalf(entry.dx + gp.dx);
        entry.dy = roundHalf(entry.dy + gp.dy);
        entry.reasons.push(
          `Pin-First 栅格对齐 (${gp.dx >= 0 ? '+' : ''}${gp.dx}, ${gp.dy >= 0 ? '+' : ''}${gp.dy}, grid=${gp.effectiveGridX}/${gp.effectiveGridY})`,
        );
      }
    }
  }

  // Phase 2: Out-of-Sheet Homing or Full Macro Reflow (using post-grid-snap bboxes)
  let overflowInfo: {
    sheet_overflow: boolean;
    suggested_sheet_size?: string;
    suggested_split_clusters?: string[];
  } = { sheet_overflow: false };
  let enlargedSheetTo: string | undefined;
  let autoEnlargeAvailable: boolean | undefined;
  let autoEnlargeBlockedReason: string | undefined;
  let effectiveSafeArea: SheetSafeArea = pageData.safeArea;
  const titleBlockReady = isTitleBlockDataReady(target.pageInfo ?? null, effectiveSafeArea);

  if (opSet.has('reflow_modules') || opSet.has('home_to_sheet') || (input.explicit_moves?.length ?? 0) > 0) {
    const mode: 'home_only' | 'reflow' = opSet.has('reflow_modules') ? 'reflow' : 'home_only';
    const layoutBoxes: ClusterLayoutBox[] = discovery.clusters.map((cl) => {
      const sh = totalShift.get(cl.id)!;
      return {
        id: cl.id,
        title: cl.title,
        contentBBox: shiftBBox(cl.contentBBox, sh.dx, sh.dy),
      };
    });

    const defaultReflowOrder =
      mode === 'reflow'
        ? shouldSplitSubclusters
          ? orderClustersByElectricalFlow(discovery.clusters, pageData)
          : draftJudgeClusterOrder
        : undefined;
    const effectiveGap =
      input.module_gap ?? (mode === 'reflow' && discovery.clusters.length >= 2 ? 95 : undefined);

    let plan = planHomingAndReflow(layoutBoxes, effectiveSafeArea, {
      mode,
      moduleGap: effectiveGap,
      clusterOrder: input.cluster_order ?? defaultReflowOrder,
      explicitMoves: input.explicit_moves,
    });
    notes.push(...plan.notes);

    // Wall-free draft desk payoff:
    // 1) When `reflow_modules` overflows the current sheet, auto-enlarge to the tightest standard sheet (A3 -> A2 -> A1 -> A0).
    // 2) When the current sheet is oversized (e.g. A2/A1 with huge empty margins) and all real post-wiring blocks
    //    fit cleanly inside A3 with generous breathing room (>= 95 gap), right-size back to A3 so no half-page desert remains!
    const allowAutoEnlarge = opSet.has('reflow_modules') && input.auto_enlarge_sheet !== false;
    const suggestedPresetKey = plan.suggested_sheet_size?.trim().toUpperCase();
    const currentSizeKey = (effectiveSafeArea.page_size ?? '').trim().toUpperCase();
    const canAutoRightSizeToA3 =
      allowAutoEnlarge &&
      !plan.sheet_overflow &&
      !(Array.isArray(input.explicit_moves) && input.explicit_moves.length > 0) &&
      (currentSizeKey === 'A2' || currentSizeKey === 'A1') &&
      'A3' in SHEET_PRESETS;
    const canAutoEnlargeTo =
      allowAutoEnlarge &&
      plan.sheet_overflow &&
      suggestedPresetKey &&
      suggestedPresetKey in SHEET_PRESETS
        ? suggestedPresetKey
        : canAutoRightSizeToA3
          ? 'A3'
          : undefined;

    if (canAutoEnlargeTo && !titleBlockReady) {
      autoEnlargeAvailable = false;
      autoEnlargeBlockedReason = `当前图页立创 titleBlockData 为空对象 {}（明细表定义尚未就绪），API 无法自动升级至 ${canAutoEnlargeTo} 或关闭明细表`;
      notes.push(
        `自动扩图不可用：当前图页立创 titleBlockData 未就绪，无法通过 API 升级至 ${canAutoEnlargeTo}；请改用 explicit_moves 在当前图幅安全区排布（避开右下角标题栏 title_block_bbox）或拆分模块至新页。`,
      );
    } else if (canAutoEnlargeTo) {
      const preset = SHEET_PRESETS[canAutoEnlargeTo];
      const nextSafeArea: SheetSafeArea = {
        ...effectiveSafeArea,
        has_sheet: true,
        page_size: canAutoEnlargeTo,
        show_title_block: false,
        sheet_size: { width: preset.width, height: preset.height },
        sheet_bbox: { minX: 0, minY: 0, maxX: preset.width, maxY: preset.height },
        drawable_bbox: {
          minX: preset.margin,
          minY: preset.margin,
          maxX: preset.width - preset.margin,
          maxY: preset.height - preset.margin,
        },
        recommended_main_area: {
          minX: preset.margin + 15,
          minY: preset.margin + 15,
          maxX: preset.width - preset.margin - 15,
          maxY: preset.height - preset.margin - 15,
        },
        title_block_bbox: undefined,
      };
      const enlargedPlan = planHomingAndReflow(layoutBoxes, nextSafeArea, {
        mode,
        moduleGap: effectiveGap,
        clusterOrder: input.cluster_order ?? defaultReflowOrder,
        explicitMoves: input.explicit_moves,
      });
      const meetsRightSizeBar =
        !enlargedPlan.sheet_overflow &&
        (!canAutoRightSizeToA3 || enlargedPlan.used_gap >= Math.min(90, effectiveGap ?? 95));
      if (meetsRightSizeBar) {
        const verb = canAutoRightSizeToA3 ? '收紧适配为' : '升级为';
        if (!dryRun) {
          const updRes = await configureSchematicPageProperties(
            bridge,
            pageData.pageName,
            { page_size: canAutoEnlargeTo, show_title_block: false },
            { skipPageSwitch: true },
          );
          if (updRes.ok) {
            enlargedSheetTo = canAutoEnlargeTo;
            effectiveSafeArea = updRes.canvas ?? nextSafeArea;
            plan = enlargedPlan;
            notes.push(
              `已自动将图幅从 ${pageData.safeArea.page_size ?? 'A4'} ${verb} ${canAutoEnlargeTo}（关闭明细表）并按呼吸感留白整块居中排齐。`,
            );
          } else {
            if (updRes.title_block_uninitialized) {
              autoEnlargeAvailable = false;
              autoEnlargeBlockedReason = updRes.error ?? '当前图页立创 titleBlockData 未就绪，无法 API 扩图';
            }
            notes.push(`尝试自动调整图幅至 ${canAutoEnlargeTo} 失败：${updRes.error ?? '未知错误'}`);
          }
        } else {
          enlargedSheetTo = canAutoEnlargeTo;
          effectiveSafeArea = nextSafeArea;
          plan = enlargedPlan;
          notes.push(
            `[dry_run] 执行时将自动把图幅${verb} ${canAutoEnlargeTo}（关闭明细表）并按呼吸感留白整块居中排齐。`,
          );
        }
      }
    }

    if (plan.sheet_overflow) {
      overflowInfo = {
        sheet_overflow: true,
        suggested_sheet_size: plan.suggested_sheet_size,
        suggested_split_clusters: plan.suggested_split_clusters,
      };
      const splitHint =
        (plan.suggested_split_clusters?.length ?? 0) > 0
          ? `，或调 ask_user 请用户确认拆分 [${(plan.suggested_split_clusters ?? []).join(', ')}] 至新页`
          : '';
      const overflowError =
        autoEnlargeAvailable === false
          ? `当前图幅 (${pageData.safeArea.page_size ?? 'A4'}) 装不下本页全部模块，且当前图页立创 titleBlockData 未就绪、无法通过 API 扩图；请改用 explicit_moves 在当前图幅安全区排布（避开右下角标题栏）或拆分模块至新页${splitHint}。`
          : `当前图幅 (${pageData.safeArea.page_size ?? 'A4'}) 装不下本页全部模块，已拒绝叠图压缩；可先调用 eda_sch_edit(action="update_page", page_properties={ page_size: "${plan.suggested_sheet_size}", show_title_block: false }) 放大图幅至 ${plan.suggested_sheet_size} 后重试${splitHint}。`;
      return {
        ok: false,
        dry_run: dryRun,
        page: pageData.pageName,
        sheet_size: pageData.safeArea.page_size,
        sheet_overflow: true,
        ...(autoEnlargeAvailable === false
          ? {
              auto_enlarge_available: false,
              ...(autoEnlargeBlockedReason ? { auto_enlarge_blocked_reason: autoEnlargeBlockedReason } : {}),
            }
          : {}),
        suggested_sheet_size: plan.suggested_sheet_size,
        suggested_split_clusters: plan.suggested_split_clusters,
        clusters: discovery.clusters.map((c) => ({
          id: c.id,
          refs: c.refs,
          content_bbox: c.contentBBox,
        })),
        notes,
        error: overflowError,
      };
    }

    for (const m of plan.moves) {
      const entry = totalShift.get(m.cluster_id);
      if (!entry) continue;
      entry.dx = roundHalf(entry.dx + m.dx);
      entry.dy = roundHalf(entry.dy + m.dy);
      entry.reasons.push(m.reason);
    }
  }

  // Build planned summary
  const plannedMoves = discovery.clusters
    .map((cl) => {
      const sh = totalShift.get(cl.id)!;
      return {
        cluster_id: cl.id,
        title: cl.title,
        refs: cl.refs,
        dx: sh.dx,
        dy: sh.dy,
        before_bbox: cl.contentBBox,
        after_bbox: shiftBBox(cl.contentBBox, sh.dx, sh.dy),
        reasons: sh.reasons,
      };
    })
    .filter((m) => m.dx !== 0 || m.dy !== 0);

  const orphanWireIdsToClean = opSet.has('clean_orphan_wires')
    ? discovery.orphanWires.map((w) => w.primitiveId)
    : [];

  if (dryRun) {
    const reannotatePreview = opSet.has('reannotate')
      ? await runSchematicReannotation(bridge, {
          targetPage: input.target_page,
          targetPageUuid: pageData.pageUuid || target.pageUuid,
          scope: input.reannotate_scope,
          dryRun: true,
          cwd: input.cwd,
          autoRollback,
        })
      : undefined;
    return {
      ok: reannotatePreview ? reannotatePreview.ok : true,
      dry_run: true,
      page: pageData.pageName,
      sheet_size: effectiveSafeArea.page_size,
      ...(enlargedSheetTo ? { would_enlarge_sheet_to: enlargedSheetTo } : {}),
      ...(autoEnlargeAvailable === false
        ? {
            auto_enlarge_available: false,
            ...(autoEnlargeBlockedReason ? { auto_enlarge_blocked_reason: autoEnlargeBlockedReason } : {}),
          }
        : {}),
      ...overflowInfo,
      planned_moves: plannedMoves,
      will_sync_frames: opSet.has('sync_frames') ? discovery.clusters.length : 0,
      will_clean_orphan_wires: orphanWireIdsToClean.length,
      will_clean_orphan_rects: opSet.has('sync_frames') ? discovery.orphanRects.length : 0,
      ...(reannotatePreview ? { reannotate_preview: reannotatePreview } : {}),
      ...(tidyDraftJudge
        ? {
            draft_judge: {
              ...tidyDraftJudge,
              ...(draftJudgeClusterOrder ? { prioritized_clusters: draftJudgeClusterOrder } : {}),
              ...(tidyPolishSuggestions.length > 0 ? { polish_suggestions: tidyPolishSuggestions } : {}),
            },
          }
        : {}),
      notes,
    };
  }

  // ---- APPLY PHASE WITH NETLIST INVARIANCE GUARD & SNAPSHOT ROLLBACK ----

  let beforeFingerprint: NetlistFingerprint | null = null;
  if (verifyNetlist) {
    try {
      const nl = await getParsedNetlist(bridge, true);
      beforeFingerprint = computeNetlistFingerprint(nl);
    } catch (err) {
      notes.push(`前置网表快照获取失败（将跳过网表 Diff 门禁）: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const snapshot: CanvasRollbackSnapshot = {
    comps: [],
    recreatedFlagsPorts: [],
    createdWireIds: [],
    texts: [],
    rects: [],
    polys: [],
    attrs: [],
    createdRectIds: [],
    createdTextIds: [],
    deletedWires: [],
  };

  const rawCompByPid = new Map<string, Record<string, unknown>>();
  for (const c of pageData.rawComps) {
    const pid = str(c.primitiveId);
    if (pid) rawCompByPid.set(pid, c);
  }
  const wireByPid = new Map(pageData.wires.map((w) => [w.primitiveId, w]));
  const textByPid = new Map(pageData.texts.map((t) => [t.primitiveId, t]));
  const rectByPid = new Map(pageData.rectangles.map((r) => [r.primitiveId, r]));
  const polyByPid = new Map(pageData.polygons.map((p) => [p.primitiveId, p]));

  const modifyErrors: string[] = [];
  let movedComponents = 0;
  let movedWires = 0;
  let movedFlagsPorts = 0;
  let movedRects = 0;

  try {
    // Two-phase atomic wire translation:
    // Phase 0: Snapshot and batch-delete ALL wires belonging to moving clusters BEFORE shifting anything,
    // so EasyEDA Pro NEVER auto-merges a moving wire into an unmoved wire or strips wire net labels!
    const movingWireEntries: Array<{ w: PageWireItem; dx: number; dy: number }> = [];
    const movingWireIdSet = new Set<string>();
    for (const cl of discovery.clusters) {
      const sh = totalShift.get(cl.id)!;
      if (sh.dx === 0 && sh.dy === 0) continue;
      for (const wid of cl.wireIds) {
        if (movingWireIdSet.has(wid)) continue;
        const w = wireByPid.get(wid);
        if (!w) continue;
        movingWireIdSet.add(wid);
        movingWireEntries.push({ w, dx: sh.dx, dy: sh.dy });
        snapshot.deletedWires.push({ segments: w.segments, rawLine: w.rawLine, net: w.net });
      }
    }
    if (movingWireIdSet.size > 0) {
      await bridge.callEda('sch_PrimitiveWire.delete', [Array.from(movingWireIdSet)], 10000);
    }

    // Helper: run async tasks in fixed-size parallel chunks so CliTransport coalesces same-tick calls into batch invokes
    const runChunked = async <T>(
      items: T[],
      chunkSize: number,
      fn: (item: T) => Promise<void>,
    ): Promise<void> => {
      for (let i = 0; i < items.length; i += chunkSize) {
        await Promise.all(items.slice(i, i + chunkSize).map(fn));
      }
    };

    // Ensure OUT/BI name-showing NetPort defaults ONCE up front instead of repeating per port
    const hasMovingNetPort = discovery.clusters.some((cl) => {
      const sh = totalShift.get(cl.id)!;
      if (sh.dx === 0 && sh.dy === 0) return false;
      return cl.flagPortIds.some(
        (pid) => str(rawCompByPid.get(pid)?.componentType).toLowerCase() === 'netport',
      );
    });
    if (hasMovingNetPort) {
      await ensureNameShowingNetPortBindings(bridge, ['OUT', 'BI']).catch(() => {});
    }

    // 1. Apply rigid-body translation per cluster (components, flags/ports, labels, texts, rects, polys)
    for (const cl of discovery.clusters) {
      const sh = totalShift.get(cl.id)!;
      if (sh.dx === 0 && sh.dy === 0) continue;

      // Move part components in batched chunks
      const partJobs: Array<{ pid: string; ox: number; oy: number }> = [];
      for (const pid of cl.componentIds) {
        const raw = rawCompByPid.get(pid);
        if (!raw) continue;
        const ox = roundHalf(Number(raw.x ?? 0));
        const oy = roundHalf(Number(raw.y ?? 0));
        snapshot.comps.push({ pid, x: ox, y: oy });
        partJobs.push({ pid, ox, oy });
      }
      await runChunked(partJobs, 25, async ({ pid, ox, oy }) => {
        const res = await bridge.callEda(
          'sch_PrimitiveComponent.modify',
          [pid, { x: roundHalf(ox + sh.dx), y: roundHalf(oy + sh.dy) }],
          10000,
        );
        if (!res) modifyErrors.push(`器件 ${pid} 平移返回空`);
        else movedComponents++;
      });

      // Move flags, ports, and symbols in batched chunks
      // EasyEDA Pro rejects sch_PrimitiveComponent.modify() on netflag/netport ("仅当器件类型为元件时允许使用该函数进行修改"),
      // so recreate+delete them atomically while preserving net/rotation/mirror.
      const netFlagPortJobs: Array<{ pid: string; raw: Record<string, unknown>; ox: number; oy: number }> = [];
      const otherSymJobs: Array<{ pid: string; ox: number; oy: number }> = [];
      for (const pid of cl.flagPortIds) {
        const raw = rawCompByPid.get(pid);
        if (!raw) continue;
        const ox = roundHalf(Number(raw.x ?? 0));
        const oy = roundHalf(Number(raw.y ?? 0));
        const compType = str(raw.componentType).toLowerCase();
        if (compType === 'netflag' || compType === 'netport') {
          netFlagPortJobs.push({ pid, raw, ox, oy });
        } else {
          snapshot.comps.push({ pid, x: ox, y: oy });
          otherSymJobs.push({ pid, ox, oy });
        }
      }
      await runChunked(netFlagPortJobs, 20, async ({ pid, raw, ox, oy }) => {
        const mv = await moveOrModifyNetFlagOrPort(
          bridge,
          raw,
          { x: roundHalf(ox + sh.dx), y: roundHalf(oy + sh.dy) },
          { skipPortBindingEnsure: true },
        );
        if (mv.ok) {
          snapshot.recreatedFlagsPorts.push({ newPid: mv.newPrimitiveId, raw });
          movedFlagsPorts++;
        } else {
          modifyErrors.push(`旗标/端口 ${pid} 平移失败: ${mv.error ?? '未知错误'}`);
        }
      });
      await runChunked(otherSymJobs, 25, async ({ pid, ox, oy }) => {
        const res = await bridge.callEda(
          'sch_PrimitiveComponent.modify',
          [pid, { x: roundHalf(ox + sh.dx), y: roundHalf(oy + sh.dy) }],
          10000,
        );
        if (!res) modifyErrors.push(`符号 ${pid} 平移返回空`);
        else movedFlagsPorts++;
      });

      // Move standalone net labels, attached texts, rects, and polygons in parallel
      const cosmeticOps: Array<Promise<unknown>> = [];
      for (const attr of pageData.standaloneNetLabels) {
        if (bboxesOverlap(expandBBox(cl.contentBBox, 20), { minX: attr.x, minY: attr.y, maxX: attr.x, maxY: attr.y })) {
          snapshot.attrs.push({ pid: attr.primitiveId, x: attr.x, y: attr.y });
          cosmeticOps.push(
            bridge
              .callEda(
                'sch_PrimitiveAttribute.modify',
                [attr.primitiveId, { x: roundHalf(attr.x + sh.dx), y: roundHalf(attr.y + sh.dy) }],
                6000,
              )
              .catch(() => {}),
          );
        }
      }

      // Move attached texts (if sync_frames will replace frame headers, skip moving old headers)
      const textIdsToMove = opSet.has('sync_frames')
        ? cl.textIds
        : [...cl.textIds, ...cl.frameHeaderTextIds];
      for (const tid of textIdsToMove) {
        const t = textByPid.get(tid);
        if (!t) continue;
        snapshot.texts.push({ pid: tid, x: t.x, y: t.y });
        cosmeticOps.push(
          bridge
            .callEda(
              'sch_PrimitiveText.modify',
              [tid, { x: roundHalf(t.x + sh.dx), y: roundHalf(t.y + sh.dy) }],
              6000,
            )
            .catch(() => {}),
        );
      }

      // Move existing rectangles if NOT redrawing frames via sync_frames
      if (!opSet.has('sync_frames')) {
        for (const rid of cl.rectIds) {
          const r = rectByPid.get(rid);
          if (!r) continue;
          snapshot.rects.push({
            pid: rid,
            topLeftX: r.topLeftX,
            topLeftY: r.topLeftY,
            width: r.width,
            height: r.height,
          });
          cosmeticOps.push(
            bridge
              .callEda(
                'sch_PrimitiveRectangle.modify',
                [
                  rid,
                  {
                    topLeftX: roundHalf(r.topLeftX + sh.dx),
                    topLeftY: roundHalf(r.topLeftY + sh.dy),
                    width: r.width,
                    height: r.height,
                  },
                ],
                6000,
              )
              .then((res) => {
                if (res !== false) movedRects++;
              })
              .catch(() => {}),
          );
        }
      }

      // Move attached polygons
      for (const polyId of cl.polygonIds) {
        const p = polyByPid.get(polyId);
        if (!p) continue;
        snapshot.polys.push({ pid: polyId, line: p.rawLine });
        const shiftedPoly = shiftWireLine(p.rawLine, sh.dx, sh.dy);
        cosmeticOps.push(
          bridge
            .callEda('sch_PrimitivePolygon.modify', [polyId, { line: shiftedPoly }], 6000)
            .catch(() => {}),
        );
      }
      if (cosmeticOps.length > 0) {
        await Promise.all(cosmeticOps);
      }
    }

    // Phase 2: Recreate shifted wires cleanly per-segment in batched chunks with original net labels preserved
    await runChunked(movingWireEntries, 20, async (entry) => {
      const created = await recreateWireFromSegments(
        bridge,
        entry.w.segments,
        entry.w.rawLine,
        entry.w.net,
        entry.dx,
        entry.dy,
      );
      if (created.length === 0) {
        modifyErrors.push(`导线 ${entry.w.primitiveId} 重建返回空`);
      } else {
        snapshot.createdWireIds.push(...created);
        movedWires++;
      }
    });

    // 2. Clean 0-pin orphan wires if requested
    let deletedOrphanWires = 0;
    const remainingOrphanWireIds = orphanWireIdsToClean.filter((wid) => !movingWireIdSet.has(wid));
    if (remainingOrphanWireIds.length > 0) {
      for (const wid of remainingOrphanWireIds) {
        const w = wireByPid.get(wid);
        if (w) snapshot.deletedWires.push({ segments: w.segments, rawLine: w.rawLine, net: w.net });
      }
      const okDel = await bridge
        .callEda('sch_PrimitiveWire.delete', [remainingOrphanWireIds], 8000)
        .catch(() => false);
      if (okDel) deletedOrphanWires = remainingOrphanWireIds.length;
    }

    // Wait for EasyEDA Pro's internal netlist graph to settle after wire/flag recreation before verifying
    if (movedWires > 0 || movedFlagsPorts > 0) {
      const synced = await waitForSchematicDocsConsistent(bridge, 12000);
      if (!synced) await new Promise((r) => setTimeout(r, 250));
    }

    // 3. Verify Netlist Invariance BEFORE decorating frames (so electrical correctness is checked first!)
    let netlistDiff: NetlistDiffResult | undefined;
    if (beforeFingerprint) {
      clearNetlistCache();
      const afterNl = await getParsedNetlist(bridge, true);
      const afterFp = computeNetlistFingerprint(afterNl);
      netlistDiff = diffNetlistFingerprints(beforeFingerprint, afterFp);
      if (!netlistDiff.equivalent) {
        if (autoRollback) {
          await restoreCanvasSnapshot(bridge, snapshot);
        }
        return {
          ok: false,
          rolled_back: autoRollback,
          page: pageData.pageName,
          planned_moves: plannedMoves,
          netlist_diff: netlistDiff,
          modify_errors: modifyErrors,
          error: autoRollback
            ? '网表不变量门禁触发：检测到整修后电气连接发生变化，已自动回滚全部坐标以保护电路拓扑！'
            : '网表不变量门禁触发：检测到整修后电气连接发生变化（未启用自动回滚）。',
        };
      }
    }

    // 4. Sync / redraw crisp module frames + title/description (purely non-electrical cosmetics)
    let framesSynced = 0;
    let deletedOrphanRects = 0;
    if (opSet.has('sync_frames')) {
      // Remove stale empty orphan rectangles
      if (discovery.orphanRects.length > 0) {
        const ids = discovery.orphanRects.map((r) => r.primitiveId);
        const del = await bridge.callEda('sch_PrimitiveRectangle.delete', [ids], 8000).catch(() => false);
        if (del) deletedOrphanRects = ids.length;
      }

      const db = pageData.safeArea.drawable_bbox;
      for (const cl of discovery.clusters) {
        // Delete old cluster frame rects & matched old header texts before drawing clean new ones
        if (cl.rectIds.length > 0) {
          await bridge.callEda('sch_PrimitiveRectangle.delete', [cl.rectIds], 8000).catch(() => {});
        }
        if (cl.frameHeaderTextIds.length > 0) {
          await bridge.callEda('sch_PrimitiveText.delete', [cl.frameHeaderTextIds], 8000).catch(() => {});
        }

        const sh = totalShift.get(cl.id)!;
        const afterContent = shiftBBox(cl.contentBBox, sh.dx, sh.dy);
        const pad = 45;
        let rx = snapGrid(afterContent.minX - pad, 10);
        let ry = snapGrid(afterContent.maxY + pad, 10);
        let rw = Math.max(80, snapGrid(afterContent.maxX - afterContent.minX + pad * 2, 10));
        let rh = Math.max(80, snapGrid(afterContent.maxY - afterContent.minY + pad * 2, 10));
        if (db) {
          rx = Math.max(snapGrid(db.minX + 10, 10), rx);
          ry = Math.min(snapGrid(db.maxY - 35, 10), ry);
          if (rx + rw > db.maxX - 10) rw = Math.max(60, snapGrid(db.maxX - 10 - rx, 10));
          if (ry - rh < db.minY + 10) rh = Math.max(60, snapGrid(ry - (db.minY + 10), 10));
        }

        const customMeta = input.frame_descriptions?.[cl.id];
        const color = customMeta?.color || '#2563EB';
        const title = customMeta?.title?.trim() || cl.title;
        const desc = customMeta?.description?.trim() || cl.description || '';

        const rectRes = (await bridge
          .callEda(
            'sch_PrimitiveRectangle.create',
            [rx, ry, rw, rh, 0, 0, color, 'none', 1, 1],
            8000,
          )
          .catch(() => undefined)) as Record<string, unknown> | undefined;
        if (rectRes && str(rectRes.primitiveId)) {
          snapshot.createdRectIds.push(str(rectRes.primitiveId));
          framesSynced++;
        }

        if (title) {
          const titleY = desc ? ry + 26 : ry + 12;
          const tRes = (await bridge
            .callEda(
              'sch_PrimitiveText.create',
              [rx + 10, titleY, title, 0, color, null, 12, true],
              8000,
            )
            .catch(() => undefined)) as Record<string, unknown> | undefined;
          if (tRes && str(tRes.primitiveId)) snapshot.createdTextIds.push(str(tRes.primitiveId));
        }
        if (desc) {
          const dRes = (await bridge
            .callEda(
              'sch_PrimitiveText.create',
              [rx + 10, ry + 10, desc, 0, '#475569', null, 9, false],
              8000,
            )
            .catch(() => undefined)) as Record<string, unknown> | undefined;
          if (dRes && str(dRes.primitiveId)) snapshot.createdTextIds.push(str(dRes.primitiveId));
        }
      }
    }

    // 5. Optional deterministic spatial Re-Annotate + atomic circuit.yaml sync (runs after geometric netlist guard!)
    let reannotateResult: ReannotateResult | undefined;
    if (opSet.has('reannotate')) {
      reannotateResult = await runSchematicReannotation(bridge, {
        targetPage: input.target_page,
        targetPageUuid: pageData.pageUuid || target.pageUuid,
        scope: input.reannotate_scope,
        dryRun: false,
        cwd: input.cwd,
        autoRollback,
      });
      if (!reannotateResult.ok) {
        return {
          ok: false,
          dry_run: false,
          page: pageData.pageName,
          sheet_size: pageData.safeArea.page_size,
          reannotate: reannotateResult,
          error: reannotateResult.error || '位号重排失败',
        };
      }
      if (reannotateResult.renamed_count > 0) {
        notes.push(
          `位号规整完成（scope=${reannotateResult.scope}）：共重排 ${reannotateResult.renamed_count} 颗器件，已同步更新 ${reannotateResult.circuit_yamls_updated.length} 份 circuit.yaml。`,
        );
      }
    }

    clearNetlistCache();

    // Post-tidy `Draft-Judge` re-evaluation when geometry actually changed -> reports before/after readability delta
    let afterTidyDraftJudge: DraftJudgeReport | undefined;
    let postTidyPolishSuggestions: DraftJudgeAlert[] = tidyPolishSuggestions;
    if (
      tidyDraftJudge &&
      input.use_draft_judge !== false &&
      movedComponents + movedWires + movedFlagsPorts > 0
    ) {
      try {
        const postPageData = await collectFullPagePrimitives(
          bridge,
          target.pageInfo ?? null,
          pageData.pageName,
          pageData.pageUuid,
        );
        if (postPageData.obstacles.length > 0) {
          const postJudgeInput = buildDraftJudgePageInput(postPageData, null);
          const postJudge = await runDraftJudgeAdvisor(postJudgeInput, { topK: 8 });
          if (postJudge) {
            afterTidyDraftJudge = postJudge;
            postTidyPolishSuggestions = translateDraftJudgeAlerts(postJudge, postJudgeInput, 0.55);
          }
        }
      } catch {
        // Non-fatal
      }
    }

    return {
      ok: true,
      dry_run: false,
      page: pageData.pageName,
      sheet_size: effectiveSafeArea.page_size,
      ...(enlargedSheetTo ? { enlarged_sheet_to: enlargedSheetTo } : {}),
      netlist_verified: Boolean(beforeFingerprint),
      netlist_equivalent: netlistDiff ? netlistDiff.equivalent : undefined,
      moves_applied: plannedMoves,
      stats: {
        moved_components: movedComponents,
        moved_wires: movedWires,
        moved_flags_ports: movedFlagsPorts,
        moved_rects: movedRects,
        frames_synced: framesSynced,
        deleted_orphan_wires: deletedOrphanWires,
        deleted_orphan_rects: deletedOrphanRects,
        ...(reannotateResult ? { reannotated_components: reannotateResult.renamed_count } : {}),
      },
      ...(reannotateResult ? { reannotate: reannotateResult } : {}),
      ...(modifyErrors.length > 0 ? { modify_errors: modifyErrors } : {}),
      ...(tidyDraftJudge
        ? {
            draft_judge: {
              ...(afterTidyDraftJudge ?? tidyDraftJudge),
              before_readability_index: tidyDraftJudge.readability_index,
              ...(afterTidyDraftJudge
                ? {
                    after_readability_index: afterTidyDraftJudge.readability_index,
                    readability_delta: Number(
                      (afterTidyDraftJudge.readability_index - tidyDraftJudge.readability_index).toFixed(1),
                    ),
                  }
                : {}),
              ...(draftJudgeClusterOrder ? { prioritized_clusters: draftJudgeClusterOrder } : {}),
              ...(postTidyPolishSuggestions.length > 0
                ? { polish_suggestions: postTidyPolishSuggestions }
                : {}),
            },
          }
        : {}),
      notes,
    };
  } catch (err) {
    if (autoRollback) {
      await restoreCanvasSnapshot(bridge, snapshot);
    }
    return {
      ok: false,
      rolled_back: autoRollback,
      page: pageData.pageName,
      error: `版面整修执行异常${autoRollback ? '（已自动回滚）' : ''}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
