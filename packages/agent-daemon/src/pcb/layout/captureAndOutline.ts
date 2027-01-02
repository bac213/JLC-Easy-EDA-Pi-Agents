import { readFile } from 'node:fs/promises';
import { type BoardOutlineShape, type BoardSizeRecommendation, estimateRecommendedBoardSizesMm } from '../boardGeometry.js';
import { saveEditorRulesCache } from '../designRules.js';
import { resolvePcbGuiSession } from '../guiSessions.js';
import { hasLandingChecks } from '../block-first/landingMonitor.js';
import { ensureLivePcbTabActive, isNoPcbOpenError } from '../pcbPatchService.js';
import { requireState, type Scene } from '../scene.js';
import { type Cli, type Lock, scripts } from './typesAndDrawing.js';

/**
 * Read-only PCB scene capture used by Stage 1 handoff & overview tools.
 * Shares the exact same `capture.iife.js` script and canvas lock boundary.
 */
export async function capturePcbSceneReadOnly(
  cli: Cli,
  lock: Lock,
  preferredSession?: string,
  workspaceDir?: string,
): Promise<{ session: string; title: string; scene: Scene; stamp: string }> {
  const { picked, alive } = await resolvePcbGuiSession(cli, { preferredSession, workspaceDir });
  requireState(alive.length > 0, '未找到运行中的嘉立创专业版窗口');
  requireState(
    picked,
    preferredSession
      ? '指定的嘉立创窗口已关闭或不存在'
      : `检测到 ${alive.length} 个嘉立创窗口，请先传入 session 参数指定目标窗口`,
  );
  const script = await readFile(new URL('capture.iife.js', scripts), 'utf8');
  const code = script + `\nreturn await piLayout.capture(eda, __CLI__.args);`;
  const data = (await lock(async () => {
    const runOnce = () =>
      cli.callCliCommand('invoke', { session: picked.id, code, timeout: 20000 }, 20000) as Promise<{
        scene: Scene;
        stamp: string;
      }>;
    const isTransientCaptureError = (err: unknown): boolean => {
      const msg = err instanceof Error ? err.message : String(err ?? '');
      return /采样期间文档变化|图元分页变动或不完整|图元计数不符/.test(msg);
    };
    const runWithTransientRetry = async () => {
      const retryDelaysMs = [300, 600];
      let attempt = 0;
      while (true) {
        try {
          return await runOnce();
        } catch (err) {
          if (attempt < retryDelaysMs.length && isTransientCaptureError(err)) {
            const delay = retryDelaysMs[attempt++];
            await new Promise((r) => setTimeout(r, delay));
            continue;
          }
          throw err;
        }
      }
    };
    try {
      return await runWithTransientRetry();
    } catch (err) {
      if (!isNoPcbOpenError(err)) throw err;
      const ens = await ensureLivePcbTabActive(cli, picked.id, { allowCreate: false });
      if (!ens.ok) throw err;
      return await runWithTransientRetry();
    }
  })) as { scene: Scene; stamp: string };
  requireState(data?.scene?.target?.tab && /^[0-9a-f]{64}$/.test(data.stamp), '画布快照不完整');
  if (data.scene.editorRules && workspaceDir) {
    saveEditorRulesCache(workspaceDir, data.scene.editorRules);
  }
  return { session: picked.id, title: picked.title, scene: data.scene, stamp: data.stamp };
}

export interface PcbUnoutlinedProbeResult {
  session: string;
  title: string;
  pcb_id: string;
  pcb_uuid: string;
  project_uuid: string;
  has_board_outline: boolean;
  outline_status: 'missing' | 'invalid_or_unclosed';
  outline_primitive_count: number;
  part_count: number;
  active_part_count: number;
  dnp_part_count: number;
  total_footprint_area_mm2: number;
  max_part_span_mm: number;
  recommended_board_sizes_mm: BoardSizeRecommendation[];
}

/**
 * Lightweight read-only probe used by `eda_pcb_overview` when a PCB document is
 * open in EasyEDA Pro but has no valid closed outline on Layer 11 yet.
 */
export async function probePcbWithoutOutline(
  cli: Cli,
  lock: Lock,
  preferredSession?: string,
  workspaceDir?: string,
): Promise<PcbUnoutlinedProbeResult | null> {
  const { picked } = await resolvePcbGuiSession(cli, { preferredSession, workspaceDir });
  if (!picked) return null;

  const code = `
    const doc = await eda.dmt_SelectControl.getCurrentDocumentInfo();
    if (!doc || doc.documentType !== 3 || !doc.parentProjectUuid || !doc.uuid) {
      return { isPcb: false };
    }
    const polys = (await eda.pcb_PrimitivePolyline.getAll(undefined, 11)) || [];
    const lines = typeof eda.pcb_PrimitiveLine?.getAll === 'function'
      ? ((await eda.pcb_PrimitiveLine.getAll(undefined, 11)) || []) : [];
    const arcs = typeof eda.pcb_PrimitiveArc?.getAll === 'function'
      ? ((await eda.pcb_PrimitiveArc.getAll(undefined, 11)) || []) : [];
    const freeOutlineIds = new Set();
    let oc;
    do {
      const page = await eda.pcb_Primitive.findPrimitives({
        layers: [11],
        types: ['Polyline', 'Line', 'Arc', 'Region', 'Fill'],
        limit: 1000,
        cursor: oc,
      });
      for (const item of page.items || []) {
        if (item.layerId === 11 && !item.componentId) freeOutlineIds.add(item.primitiveId);
      }
      oc = page.nextCursor;
    } while (oc);
    const freeCount =
      polys.filter((p) => freeOutlineIds.has(p.getState_PrimitiveId())).length +
      lines.filter((l) => freeOutlineIds.has(l.getState_PrimitiveId())).length +
      arcs.filter((a) => freeOutlineIds.has(a.getState_PrimitiveId())).length;
    const comps = (await eda.pcb_PrimitiveComponent.getAll()) || [];
    const bboxById = new Map();
    let cursor;
    do {
      const page = await eda.pcb_Primitive.findPrimitives({ types: ['Component'], limit: 1000, cursor });
      for (const item of page.items || []) {
        if (item.primitiveId && item.bbox) bboxById.set(item.primitiveId, item.bbox);
      }
      cursor = page.nextCursor;
    } while (cursor);
    let totalAreaMm2 = 0;
    let maxSpanMm = 0;
    let dnpCount = 0;
    for (const c of comps) {
      const bom = typeof c.getState_AddIntoBom === 'function' ? c.getState_AddIntoBom() : true;
      if (bom === false) { dnpCount++; continue; }
      const bb = bboxById.get(c.getState_PrimitiveId());
      if (bb && Number.isFinite(bb.left) && Number.isFinite(bb.right) && Number.isFinite(bb.top) && Number.isFinite(bb.bottom)) {
        const wMm = Math.abs(bb.right - bb.left) * 0.0254;
        const hMm = Math.abs(bb.top - bb.bottom) * 0.0254;
        totalAreaMm2 += Math.max(0.25, wMm * hMm);
        maxSpanMm = Math.max(maxSpanMm, wMm, hMm);
      }
    }
    return {
      isPcb: true,
      projectUuid: doc.parentProjectUuid,
      pcbUuid: doc.uuid,
      outlinePrimitiveCount: freeCount,
      partCount: comps.length,
      dnpCount,
      totalAreaMm2: Math.round(totalAreaMm2 * 100) / 100,
      maxSpanMm: Math.round(maxSpanMm * 100) / 100,
    };
  `;
  const raw = (await lock(() =>
    cli.callCliCommand('invoke', { session: picked.id, code, timeout: 12000 }, 12000),
  )) as {
    isPcb?: boolean;
    projectUuid?: string;
    pcbUuid?: string;
    outlinePrimitiveCount?: number;
    partCount?: number;
    dnpCount?: number;
    totalAreaMm2?: number;
    maxSpanMm?: number;
  };
  if (!raw?.isPcb || !raw.pcbUuid || !raw.projectUuid) return null;
  const totalArea = Number(raw.totalAreaMm2 ?? 0);
  const maxSpan = Number(raw.maxSpanMm ?? 0);
  const partCount = Number(raw.partCount ?? 0);
  const dnpCount = Number(raw.dnpCount ?? 0);
  const freeOutlineCount = Number(raw.outlinePrimitiveCount ?? 0);
  return {
    session: picked.id,
    title: picked.title,
    pcb_id: raw.pcbUuid.slice(-8),
    pcb_uuid: raw.pcbUuid,
    project_uuid: raw.projectUuid,
    has_board_outline: freeOutlineCount > 0,
    outline_status: freeOutlineCount === 0 ? 'missing' : 'invalid_or_unclosed',
    outline_primitive_count: freeOutlineCount,
    part_count: partCount,
    active_part_count: Math.max(0, partCount - dnpCount),
    dnp_part_count: dnpCount,
    total_footprint_area_mm2: totalArea,
    max_part_span_mm: maxSpan,
    recommended_board_sizes_mm: estimateRecommendedBoardSizesMm(totalArea, maxSpan),
  };
}

export interface ApplyPcbBoardOutlineRequest {
  shape: BoardOutlineShape;
  widthMm: number;
  heightMm: number;
  originXMm?: number;
  originYMm?: number;
  cornerMm?: number;
  lineWidthMm?: number;
  replaceExisting?: boolean;
  preferredSession?: string;
  workspaceDir?: string;
}

/**
 * Draw or replace a rectangular / rounded-rectangle / 45°-chamfered PCB outline
 * on Layer 11 (Board Outline) via the bundled `applyOutline.iife.js` script.
 */
export async function applyPcbBoardOutline(
  cli: Cli,
  lock: Lock,
  req: ApplyPcbBoardOutlineRequest,
): Promise<Record<string, unknown>> {
  if (hasLandingChecks(req.workspaceDir)) {
    throw new Error('联合布线落盘后尚未核对实板，已暂停板框写入。请先用 reconcile_landing 核对实板并解除挂起');
  }
  const { picked, alive } = await resolvePcbGuiSession(cli, {
    preferredSession: req.preferredSession,
    workspaceDir: req.workspaceDir,
  });
  requireState(alive.length > 0, '未找到运行中的嘉立创专业版窗口');
  requireState(
    picked,
    req.preferredSession
      ? '指定的嘉立创窗口已关闭或不存在'
      : `检测到 ${alive.length} 个嘉立创窗口，请先传入 session 参数指定目标窗口`,
  );
  const script = await readFile(new URL('applyOutline.iife.js', scripts), 'utf8');
  const args = {
    shape: req.shape,
    widthMm: req.widthMm,
    heightMm: req.heightMm,
    ...(req.originXMm !== undefined ? { originXMm: req.originXMm } : {}),
    ...(req.originYMm !== undefined ? { originYMm: req.originYMm } : {}),
    ...(req.cornerMm !== undefined ? { cornerMm: req.cornerMm } : {}),
    ...(req.lineWidthMm !== undefined ? { lineWidthMm: req.lineWidthMm } : {}),
    ...(req.replaceExisting === true ? { replaceExisting: true } : {}),
  };
  const code = script + `\nreturn await piLayout.applyOutline(eda, __CLI__.args);`;
  const data = (await lock(() =>
    cli.callCliCommand('invoke', { session: picked.id, code, args, timeout: 45000 }, 45000),
  )) as Record<string, unknown>;
  if (!data || typeof data !== 'object') {
    throw new Error('板框绘制脚本未返回有效结果');
  }
  return {
    session: picked.id,
    title: picked.title,
    ...data,
  };
}
