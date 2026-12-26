/**
 * EasyEDA Pro canvas write script for creating/replacing a PCB board outline on Layer 11.
 *
 * Strictly scoped to `EPCB_LayerId.BOARD_OUTLINE` (layer 11): never moves components,
 * never writes copper, and refuses to overwrite an existing outline unless
 * `replaceExisting === true` is explicitly passed after user confirmation.
 */
import {
  buildOutlinePolygonSourceMil,
  mmToMil,
  type BoardOutlineShape,
} from './boardGeometry.js';
import { capture } from './pcbCapture.js';
import { assertCanvas, requireState, type Scene } from './scene.js';

export interface ApplyBoardOutlineInput {
  shape: BoardOutlineShape;
  widthMm: number;
  heightMm: number;
  originXMm?: number;
  originYMm?: number;
  cornerMm?: number;
  lineWidthMm?: number;
  replaceExisting?: boolean;
  target?: Scene['target'];
}

export async function applyOutline(eda: EDA, input: ApplyBoardOutlineInput) {
  requireState(
    input &&
      (input.shape === 'rect' || input.shape === 'rounded_rect' || input.shape === 'chamfered_rect'),
    '板框形态必须是 rect / rounded_rect / chamfered_rect',
  );
  requireState(
    Number.isFinite(input.widthMm) &&
      Number.isFinite(input.heightMm) &&
      input.widthMm >= 10 &&
      input.heightMm >= 10 &&
      input.widthMm <= 600 &&
      input.heightMm <= 600,
    '板框尺寸必须在 10~600 mm 范围内',
  );
  requireState(
    input.cornerMm === undefined || (Number.isFinite(input.cornerMm) && input.cornerMm >= 0),
    '倒角/圆角尺寸 cornerMm 必须为非负有限数值',
  );

  const effectiveCornerMm =
    input.shape === 'rect'
      ? 0
      : Math.round(
          Math.max(0.2, Math.min(input.cornerMm ?? 2.0, Math.min(input.widthMm, input.heightMm) * 0.45)) * 1000,
        ) / 1000;

  // Pre-build and validate the polygon object BEFORE touching any existing canvas primitive
  const polySource = buildOutlinePolygonSourceMil({
    shape: input.shape,
    widthMm: input.widthMm,
    heightMm: input.heightMm,
    originXMm: input.originXMm ?? 0,
    originYMm: input.originYMm ?? 0,
    cornerMm: effectiveCornerMm,
  });
  const polygon = eda.pcb_MathPolygon.createPolygon(polySource as TPCB_PolygonSourceArray);
  requireState(polygon, '无法构造目标板框多边形对象');

  const target = await assertCanvas(eda, input.target);

  // Fail-closed Layer 11 allow-list: query findPrimitives({ layers: [11] }) and NEVER swallow errors,
  // guaranteeing component-owned Layer 11 slot cutouts are never deleted.
  const freeOutlineIds = new Set<string>();
  const lockedFreeIds: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await eda.pcb_Primitive.findPrimitives({
      layers: [11],
      types: ['Polyline', 'Line', 'Arc', 'Region', 'Fill'] as EPCB_PrimitiveType[],
      limit: 1000,
      cursor,
    });
    for (const item of page.items ?? []) {
      if (item.layerId === 11 && !item.componentId) {
        freeOutlineIds.add(item.primitiveId);
        if (item.locked === true) {
          lockedFreeIds.push(item.primitiveId);
        }
      }
    }
    cursor = page.nextCursor;
  } while (cursor);

  const existingPolylines = (await eda.pcb_PrimitivePolyline.getAll(undefined, 11)) ?? [];
  const existingLines =
    typeof eda.pcb_PrimitiveLine?.getAll === 'function'
      ? ((await eda.pcb_PrimitiveLine.getAll(undefined, 11)) ?? [])
      : [];
  const existingArcs =
    typeof eda.pcb_PrimitiveArc?.getAll === 'function'
      ? ((await eda.pcb_PrimitiveArc.getAll(undefined, 11)) ?? [])
      : [];

  const freePolylines = existingPolylines.filter((p) => freeOutlineIds.has(p.getState_PrimitiveId()));
  const freeLines = existingLines.filter((p) => freeOutlineIds.has(p.getState_PrimitiveId()));
  const freeArcs = existingArcs.filter((p) => freeOutlineIds.has(p.getState_PrimitiveId()));
  const existingCount = freePolylines.length + freeLines.length + freeArcs.length;

  if (existingCount > 0 && input.replaceExisting !== true) {
    let existingCaptured: Awaited<ReturnType<typeof capture>> | undefined;
    let existingBoardMm:
      | { min_x: number; min_y: number; max_x: number; max_y: number; width: number; height: number }
      | undefined;
    let existingKind: string | undefined;
    try {
      existingCaptured = await capture(eda, { target, ignoreSelection: true });
      const eb = existingCaptured.scene.board;
      existingKind = existingCaptured.scene.boardOutlineKind ?? 'rect';
      existingBoardMm = {
        min_x: Math.round((eb.minXNm / 1e6) * 1000) / 1000,
        min_y: Math.round((eb.minYNm / 1e6) * 1000) / 1000,
        max_x: Math.round((eb.maxXNm / 1e6) * 1000) / 1000,
        max_y: Math.round((eb.maxYNm / 1e6) * 1000) / 1000,
        width: Math.round(((eb.maxXNm - eb.minXNm) / 1e6) * 1000) / 1000,
        height: Math.round(((eb.maxYNm - eb.minYNm) / 1e6) * 1000) / 1000,
      };
    } catch {
      /* ignore capture failure on malformed existing outline; fall through to 409 */
    }

    const ox = Number.isFinite(input.originXMm) ? input.originXMm! : 0;
    const oy = Number.isFinite(input.originYMm) ? input.originYMm! : 0;
    const tolMm = 0.08;
    const bboxMatches =
      existingBoardMm !== undefined &&
      Math.abs(existingBoardMm.min_x - ox) <= tolMm &&
      Math.abs(existingBoardMm.max_x - (ox + input.widthMm)) <= tolMm &&
      Math.abs(existingBoardMm.min_y - (oy - input.heightMm)) <= tolMm &&
      Math.abs(existingBoardMm.max_y - oy) <= tolMm;
    const kindMatches =
      input.shape === 'rect'
        ? existingKind === 'rect'
        : input.shape === 'rounded_rect'
          ? existingKind === 'rounded_rect' || existingKind === 'polygon'
          : existingKind === 'polygon';

    if (bboxMatches && kindMatches && existingBoardMm) {
      return {
        ok: true,
        idempotent: true,
        commit_state: 'COMMITTED',
        action: 'set_board_outline',
        shape: input.shape,
        boardOutlineKind: existingKind ?? 'rect',
        cornerMm: effectiveCornerMm,
        replacedCount: 0,
        board_mm: existingBoardMm,
        polygonVertices: existingCaptured?.scene.boardPolygon?.length ?? 4,
        voidObstaclesCount:
          existingCaptured?.scene.obstacles.filter((o) => o.type === 'BoardVoid').length ?? 0,
        partCount: existingCaptured?.scene.parts.length ?? 0,
        target: existingCaptured?.scene.target ?? target,
        ...(existingCaptured?.stamp ? { stamp: existingCaptured.stamp } : {}),
        note: '目标板框已存在且几何一致（幂等命中，未重复绘制）',
      };
    }

    return {
      ok: false,
      code: 'outline_already_exists',
      existingCount,
      ...(existingBoardMm ? { existing_board_mm: existingBoardMm } : {}),
      ...(existingKind ? { existing_board_outline_kind: existingKind } : {}),
      error: `当前 PCB 边框层（Layer 11）已存在 ${existingCount} 条板框图元。为防止覆盖用户已有/异形板框，默认拒绝覆盖；若用户明确同意替换现有板框，请传入 replace_existing=true。`,
    };
  }

  for (const prim of [...freePolylines, ...freeLines, ...freeArcs]) {
    const fn = (prim as unknown as { getState_PrimitiveLock?: () => boolean }).getState_PrimitiveLock;
    if (typeof fn === 'function' && fn.call(prim) === true) {
      lockedFreeIds.push(prim.getState_PrimitiveId());
    }
  }
  if (existingCount > 0 && lockedFreeIds.length > 0) {
    return {
      ok: false,
      code: 'outline_locked',
      existingCount,
      lockedCount: lockedFreeIds.length,
      error: `当前边框层存在 ${lockedFreeIds.length} 条已锁定（locked）板框图元，拒绝强制删除。请先在嘉立创 EDA 中解锁后再替换。`,
    };
  }

  // Re-assert active PCB canvas after async pagination before mutating
  await assertCanvas(eda, target);

  const doc = eda.pcb_Document;
  const hasCmdGroup =
    typeof doc?.beginCommandGroup === 'function' &&
    typeof doc?.commitCommandGroup === 'function' &&
    typeof doc?.rollbackCommandGroup === 'function';
  let group: string | undefined;
  let committing = false;
  let replacedCount = 0;
  let createdId = '';
  let verified: Awaited<ReturnType<typeof capture>>;

  try {
    if (hasCmdGroup) {
      group = (await doc.beginCommandGroup('Pi · 设置板框'))?.groupId;
      requireState(group, '未取得板框写入命令组');
    }

    if (existingCount > 0 && input.replaceExisting === true) {
      if (freePolylines.length > 0) {
        await eda.pcb_PrimitivePolyline.delete(freePolylines.map((p) => p.getState_PrimitiveId()));
        replacedCount += freePolylines.length;
      }
      if (freeLines.length > 0 && typeof eda.pcb_PrimitiveLine?.delete === 'function') {
        await eda.pcb_PrimitiveLine.delete(freeLines.map((p) => p.getState_PrimitiveId()));
        replacedCount += freeLines.length;
      }
      if (freeArcs.length > 0 && typeof eda.pcb_PrimitiveArc?.delete === 'function') {
        await eda.pcb_PrimitiveArc.delete(freeArcs.map((p) => p.getState_PrimitiveId()));
        replacedCount += freeArcs.length;
      }
    }

    const lineWidthMil = Math.max(4, Math.min(40, mmToMil(input.lineWidthMm ?? 0.254)));
    const created = await eda.pcb_PrimitivePolyline.create('', 11, polygon, lineWidthMil, false);
    requireState(created, '嘉立创 API 创建板框折线失败');
    createdId = created.getState_PrimitiveId();

    // Verify read-back INSIDE command group so any incompatibility rolls back atomically!
    verified = await capture(eda, { target, ignoreSelection: true });

    if (hasCmdGroup && group) {
      await assertCanvas(eda, target);
      committing = true;
      requireState((await doc.commitCommandGroup(group)) === true, '板框命令组提交回执不确定');
      verified = await capture(eda, { target, ignoreSelection: true });
    }
  } catch (error) {
    if (hasCmdGroup && group && !committing) {
      try {
        await assertCanvas(eda, target);
        await doc.rollbackCommandGroup(group);
      } catch (rbErr) {
        throw new Error(`板框写入失败且回滚异常，请检查画布：${String(rbErr)} / ${String(error)}`);
      }
      throw new Error(`板框写入失败，已原子回滚原有板框：${String(error)}`);
    }
    throw error;
  }

  const board = verified.scene.board;
  return {
    ok: true,
    commit_state: 'COMMITTED',
    primitiveId: createdId,
    shape: input.shape,
    boardOutlineKind: verified.scene.boardOutlineKind ?? 'rect',
    cornerMm: effectiveCornerMm,
    replacedCount,
    board_mm: {
      min_x: Math.round((board.minXNm / 1e6) * 1000) / 1000,
      min_y: Math.round((board.minYNm / 1e6) * 1000) / 1000,
      max_x: Math.round((board.maxXNm / 1e6) * 1000) / 1000,
      max_y: Math.round((board.maxYNm / 1e6) * 1000) / 1000,
      width: Math.round(((board.maxXNm - board.minXNm) / 1e6) * 1000) / 1000,
      height: Math.round(((board.maxYNm - board.minYNm) / 1e6) * 1000) / 1000,
    },
    polygonVertices: verified.scene.boardPolygon?.length ?? 4,
    voidObstaclesCount: verified.scene.obstacles.filter((o) => o.type === 'BoardVoid').length,
    partCount: verified.scene.parts.length,
    target: verified.scene.target,
    stamp: verified.stamp,
  };
}
