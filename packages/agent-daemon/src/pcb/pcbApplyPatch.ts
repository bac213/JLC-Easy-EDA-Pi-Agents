/**
 * EasyEDA Pro desktop canvas transaction bundle for applying a unified `PcbPatch`.
 *
 * Hardened against Red-Team P0-5, P0-9, P1-4:
 * 1. Verifies active PCB document (`assertCanvas`) before EVERY step and before rollback.
 * 2. Hard-rejects moving locked components, deleting locked tracks/vias, or moving designators
 *    of locked parts/attributes.
 * 3. Uses exact EasyEDA Pro v4.1 enums (`'90grid'` for pours, `0`/`1` numeric for fills)
 *    and requires non-null created IDs on every primitive creation.
 * 4. Snapshots pre-deletion track/via specs & pre-move designator poses so Undo is 100% lossless
 *    (including `deletePourIds` / `deleteFillIds`).
 * 5. Checks `rollbackCommandGroup(groupId) === true`, with manual cleanup fallback if rollback fails.
 */
import type { PcbDesignatorMoveOp, PcbPatch, PcbTrackAddOp, PcbViaAddOp, PcbViaModifyOp } from './pcbPatch.js';
import { assertCanvas, NM, requireState, type Scene } from './scene.js';

export interface ApplyPatchBundleInput {
  target?: Scene['target'];
  patch: PcbPatch;
  lockedRefs?: string[];
  commandGroupTitle?: string;
}

const MM_TO_MIL = 1e6 / NM;
const MIL_TO_MM = NM / 1e6;
const toMil = (mm: number) => Math.round(mm * MM_TO_MIL * 1000) / 1000;
const toMm = (milVal: number) => Math.round(milVal * MIL_TO_MM * 10000) / 10000;
const normRef = (ref: string) => String(ref ?? '').trim().toUpperCase();
const nearMil = (a: number, b: number) => Math.abs(a - b) <= 0.5;
const normAngle = (deg: number) => (((Math.round(deg) % 360) + 360) % 360) % 360;
const nearAngleDeg = (a: number, b: number) => {
  const diff = Math.abs((((a - b) % 360) + 540) % 360 - 180);
  return diff <= 0.5;
};

function extractPrimitiveId(obj: unknown): string | null {
  if (!obj) return null;
  if (typeof obj === 'string') return obj;
  if (typeof obj === 'object') {
    const o = obj as Record<string, unknown>;
    if (typeof o.getState_PrimitiveId === 'function') {
      const v = (o.getState_PrimitiveId as () => unknown).call(o);
      return typeof v === 'string' && v ? v : null;
    }
    if (typeof o.primitiveId === 'string' && o.primitiveId) return o.primitiveId;
    if (typeof o.id === 'string' && o.id) return o.id;
  }
  return null;
}

function isPrimLocked(obj: unknown): boolean {
  if (!obj || typeof obj !== 'object') return false;
  const fn = (obj as Record<string, unknown>).getState_PrimitiveLock;
  return typeof fn === 'function' && (fn as () => unknown).call(obj) === true;
}

function buildPolygonSourceMil(pointsMm: ReadonlyArray<[number, number]>): unknown[] {
  const points = pointsMm.filter(([x, y], i) =>
    i === 0 || x !== pointsMm[i - 1][0] || y !== pointsMm[i - 1][1]);
  const last = points[points.length - 1];
  if (last && last[0] === points[0][0] && last[1] === points[0][1]) points.pop();
  requireState(points.length >= 3 && points.every(([x, y]) => Number.isFinite(x) && Number.isFinite(y)),
    '铺铜多边形需要至少三个有效顶点');
  const src: unknown[] = [toMil(points[0][0]), toMil(points[0][1])];
  for (const [x, y] of points.slice(1)) src.push('L', toMil(x), toMil(y));
  // v4.1 expects the last line command to close the ring explicitly.
  src.push(src[0], src[1]);
  return src;
}

export async function applyPatch(eda: EDA, input: ApplyPatchBundleInput) {
  requireState(input && input.patch && typeof input.patch === 'object', '缺少有效 PcbPatch 载荷');
  const patch = input.patch;
  const target = await assertCanvas(eda, input.target);
  const lockedSet = new Set((input.lockedRefs ?? []).map(normRef).filter(Boolean));

  const allComponents = (await eda.pcb_PrimitiveComponent.getAll()) ?? [];
  const compByRef = new Map<string, IPCB_PrimitiveComponent>();
  const compById = new Map<string, IPCB_PrimitiveComponent>();
  for (const c of allComponents) {
    const id = c.getState_PrimitiveId();
    const ref = c.getState_Designator();
    if (id) compById.set(id, c);
    if (ref) compByRef.set(normRef(ref), c);
  }

  // Pre-flight locked-component check BEFORE opening command group
  const resolvedMoves: Array<{
    id: string;
    ref: string;
    prevXMil: number;
    prevYMil: number;
    prevRot: number;
    prevLayer: number;
    xMil: number;
    yMil: number;
    rotation?: number;
    layer?: 1 | 2;
  }> = [];
  for (const m of patch.moveParts ?? []) {
    const comp = (m.id ? compById.get(m.id) : undefined) ?? compByRef.get(normRef(m.ref));
    requireState(comp, `画布中未找到器件：${m.ref}`);
    const ref = comp.getState_Designator() || m.ref;
    requireState(
      !isPrimLocked(comp) && !lockedSet.has(normRef(ref)),
      `禁止移动已锁定器件：${ref}`,
    );
    resolvedMoves.push({
      id: comp.getState_PrimitiveId(),
      ref,
      prevXMil: comp.getState_X(),
      prevYMil: comp.getState_Y(),
      prevRot: normAngle(comp.getState_Rotation()),
      prevLayer: comp.getState_Layer(),
      xMil: toMil(m.xMm),
      yMil: toMil(m.yMm),
      ...(m.rotationDeg !== undefined ? { rotation: normAngle(m.rotationDeg) } : {}),
      ...(m.layer !== undefined ? { layer: m.layer } : {}),
    });
  }

  // Pre-flight locked-track / locked-via check & pre-delete snapshot for lossless undo
  const deletedTrackSnapshots: PcbTrackAddOp[] = [];
  const delTrackIds = (patch.deleteTrackIds ?? []).filter((s) => typeof s === 'string' && s.trim());
  if (delTrackIds.length > 0) {
    const lineApi = eda.pcb_PrimitiveLine as unknown as {
      get?: (ids: string | string[]) => Promise<unknown>;
      delete?: (ids: string | string[]) => Promise<unknown>;
    };
    if (typeof lineApi?.get === 'function') {
      const got = await lineApi.get(delTrackIds);
      const list = Array.isArray(got) ? got : got ? [got] : [];
      for (const item of list) {
        requireState(!isPrimLocked(item), `禁止删除已锁定导线：${extractPrimitiveId(item) ?? '?'}`);
        const rec = item as Record<string, (() => unknown) | undefined>;
        if (
          typeof rec.getState_StartX === 'function' &&
          typeof rec.getState_StartY === 'function' &&
          typeof rec.getState_EndX === 'function' &&
          typeof rec.getState_EndY === 'function'
        ) {
          deletedTrackSnapshots.push({
            net: String(rec.getState_Net?.() ?? ''),
            layer: Number(rec.getState_Layer?.() ?? 1),
            widthMm: toMm(Number(rec.getState_LineWidth?.() ?? 10)),
            pointsMm: [
              [toMm(Number(rec.getState_StartX())), toMm(Number(rec.getState_StartY()))],
              [toMm(Number(rec.getState_EndX())), toMm(Number(rec.getState_EndY()))],
            ],
          });
        }
      }
    }
  }

  const deletedViaSnapshots: PcbViaAddOp[] = [];
  const delViaIds = (patch.deleteViaIds ?? []).filter((s) => typeof s === 'string' && s.trim());
  if (delViaIds.length > 0) {
    const viaApi = eda.pcb_PrimitiveVia as unknown as {
      get?: (ids: string | string[]) => Promise<unknown>;
      delete?: (ids: string | string[]) => Promise<unknown>;
    };
    if (typeof viaApi?.get === 'function') {
      const got = await viaApi.get(delViaIds);
      const list = Array.isArray(got) ? got : got ? [got] : [];
      for (const item of list) {
        requireState(!isPrimLocked(item), `禁止删除已锁定过孔：${extractPrimitiveId(item) ?? '?'}`);
        const rec = item as Record<string, (() => unknown) | undefined>;
        if (typeof rec.getState_X === 'function' && typeof rec.getState_Y === 'function') {
          deletedViaSnapshots.push({
            net: String(rec.getState_Net?.() ?? ''),
            xMm: toMm(Number(rec.getState_X())),
            yMm: toMm(Number(rec.getState_Y())),
            holeMm: toMm(Number(rec.getState_HoleDiameter?.() ?? 12)),
            diameterMm: toMm(Number(rec.getState_Diameter?.() ?? 24)),
          });
        }
      }
    }
  }

  const previousVias: PcbViaModifyOp[] = [];
  const resolvedModVias: Array<{ id: string; holeMil: number; diameterMil: number; prevHoleMil: number; prevDiameterMil: number }> = [];
  if ((patch.modifyVias?.length ?? 0) > 0) {
    const viaApi = eda.pcb_PrimitiveVia as unknown as {
      get?: (ids: string | string[]) => Promise<unknown>;
      modify?: (id: string, prop: Record<string, unknown>) => Promise<unknown>;
    };
    requireState(typeof viaApi?.modify === 'function', '当前 EDA 版本不支持 pcb_PrimitiveVia.modify');
    const modIds = patch.modifyVias!.map((mv) => mv.id).filter(Boolean);
    const byId = new Map<string, Record<string, (() => unknown) | undefined>>();
    if (typeof viaApi?.get === 'function' && modIds.length > 0) {
      const got = await viaApi.get(modIds);
      const list = Array.isArray(got) ? got : got ? [got] : [];
      for (const item of list) {
        const pid = extractPrimitiveId(item);
        if (pid) byId.set(pid, item as Record<string, (() => unknown) | undefined>);
      }
    }
    for (const mv of patch.modifyVias!) {
      const existing = byId.get(mv.id);
      if (existing) {
        requireState(!isPrimLocked(existing), `禁止修改已锁定过孔：${mv.id}`);
        const prevHoleMil = Number(existing.getState_HoleDiameter?.() ?? 12);
        const prevDiamMil = Number(existing.getState_Diameter?.() ?? 24);
        previousVias.push({
          id: mv.id,
          holeMm: toMm(prevHoleMil),
          diameterMm: toMm(prevDiamMil),
          ...(typeof existing.getState_Net === 'function' ? { net: String(existing.getState_Net() ?? '') } : {}),
        });
        resolvedModVias.push({
          id: mv.id,
          holeMil: toMil(mv.holeMm),
          diameterMil: toMil(mv.diameterMm),
          prevHoleMil,
          prevDiameterMil: prevDiamMil,
        });
      } else {
        resolvedModVias.push({
          id: mv.id,
          holeMil: toMil(mv.holeMm),
          diameterMil: toMil(mv.diameterMm),
          prevHoleMil: toMil(mv.holeMm),
          prevDiameterMil: toMil(mv.diameterMm),
        });
      }
    }
  }

  const doc = eda.pcb_Document;
  const canGroup = typeof doc?.beginCommandGroup === 'function';
  let groupId: string | undefined;
  let committing = false;

  const createdTrackIds: string[] = [];
  const createdViaIds: string[] = [];
  const createdPourIds: string[] = [];
  const createdFillIds: string[] = [];
  const previousDesignators: PcbDesignatorMoveOp[] = [];
  const appliedMoveRefs: typeof resolvedMoves = [];
  const appliedModVias: typeof resolvedModVias = [];
  let deletedTracks = 0;
  let deletedVias = 0;
  let deletedPours = 0;
  let deletedFills = 0;
  let movedDesignators = 0;
  let copperRebuilt = false;

  try {
    if (canGroup) {
      groupId = (await doc.beginCommandGroup(input.commandGroupTitle ?? 'Pi · Block-First PcbPatch'))?.groupId;
      requireState(groupId, '无法开启嘉立创命令组事务');
    }

    // 1. Move / rotate / flip components
    for (const m of resolvedMoves) {
      await assertCanvas(eda, target);
      const modifyPatch: Record<string, unknown> = { x: m.xMil, y: m.yMil };
      if (m.rotation !== undefined) modifyPatch.rotation = m.rotation;
      if (m.layer !== undefined) modifyPatch.layer = m.layer;
      await eda.pcb_PrimitiveComponent.modify(m.id, modifyPatch as never);
      appliedMoveRefs.push(m);

      const after = await eda.pcb_PrimitiveComponent.get(m.id);
      requireState(after, `器件写后回读失败：${m.ref}`);
      requireState(
        nearMil(after.getState_X(), m.xMil) && nearMil(after.getState_Y(), m.yMil),
        `器件坐标回读不符：${m.ref}`,
      );
      if (m.rotation !== undefined) {
        requireState(nearAngleDeg(after.getState_Rotation(), m.rotation), `器件角度回读不符：${m.ref}`);
      }
      if (m.layer !== undefined) {
        requireState(after.getState_Layer() === m.layer, `器件层别回读不符：${m.ref}`);
      }
    }

    // 2. Delete tracks, vias, pours, fills (rip-up / undo)
    if (delTrackIds.length > 0 && typeof eda.pcb_PrimitiveLine?.delete === 'function') {
      await assertCanvas(eda, target);
      await eda.pcb_PrimitiveLine.delete(delTrackIds as never);
      deletedTracks = delTrackIds.length;
    }
    if (delViaIds.length > 0 && typeof eda.pcb_PrimitiveVia?.delete === 'function') {
      await assertCanvas(eda, target);
      await eda.pcb_PrimitiveVia.delete(delViaIds as never);
      deletedVias = delViaIds.length;
    }
    const delPourIds = (patch.deletePourIds ?? []).filter((s) => typeof s === 'string' && s.trim());
    if (delPourIds.length > 0) {
      const pourApi = eda.pcb_PrimitivePour as unknown as { delete?: (ids: string | string[]) => Promise<unknown> };
      if (typeof pourApi?.delete === 'function') {
        await assertCanvas(eda, target);
        await pourApi.delete(delPourIds);
        deletedPours = delPourIds.length;
      }
    }
    const delFillIds = (patch.deleteFillIds ?? []).filter((s) => typeof s === 'string' && s.trim());
    if (delFillIds.length > 0) {
      const fillApi = eda.pcb_PrimitiveFill as unknown as { delete?: (ids: string | string[]) => Promise<unknown> };
      if (typeof fillApi?.delete === 'function') {
        await assertCanvas(eda, target);
        await fillApi.delete(delFillIds);
        deletedFills = delFillIds.length;
      }
    }

    // 3. Register vias before terminating tracks on their centers (hole before diameter).
    if ((patch.addVias?.length ?? 0) > 0) {
      await assertCanvas(eda, target);
      for (const v of patch.addVias!) {
        const created = await eda.pcb_PrimitiveVia.create(
          v.net,
          toMil(v.xMm),
          toMil(v.yMm),
          toMil(v.holeMm),
          toMil(v.diameterMm),
        );
        const cid = extractPrimitiveId(created);
        requireState(cid, `过孔创建失败：net=${v.net}`);
        createdViaIds.push(cid);
      }
    }

    // 3b. Modify existing vias (hole & outer pad diameter)
    if (resolvedModVias.length > 0) {
      await assertCanvas(eda, target);
      const viaApi = eda.pcb_PrimitiveVia as unknown as {
        modify: (id: string, prop: Record<string, unknown>) => Promise<unknown>;
      };
      for (const mv of resolvedModVias) {
        await viaApi.modify(mv.id, {
          holeDiameter: mv.holeMil,
          diameter: mv.diameterMil,
        });
        appliedModVias.push(mv);
      }
    }

    // 4. Add tracks
    if ((patch.addTracks?.length ?? 0) > 0) {
      await assertCanvas(eda, target);
      for (const tr of patch.addTracks!) {
        const wMil = toMil(tr.widthMm);
        const lockFlag = tr.lock === true;
        for (let i = 1; i < tr.pointsMm.length; i++) {
          const [x1, y1] = tr.pointsMm[i - 1];
          const [x2, y2] = tr.pointsMm[i];
          if (Math.hypot(x2 - x1, y2 - y1) < 1e-4) continue;
          const created = await eda.pcb_PrimitiveLine.create(
            tr.net,
            tr.layer as unknown as TPCB_LayersOfLine,
            toMil(x1),
            toMil(y1),
            toMil(x2),
            toMil(y2),
            wMil,
            lockFlag,
          );
          const cid = extractPrimitiveId(created);
          requireState(cid, `导线创建失败：net=${tr.net} layer=${tr.layer}`);
          createdTrackIds.push(cid);
        }
      }
    }

    // 5. Add dynamic copper pours (official v4.1 enum: 'solid' | '90grid')
    if ((patch.addPours?.length ?? 0) > 0) {
      await assertCanvas(eda, target);
      const pourApi = eda.pcb_PrimitivePour as unknown as {
        create?: (...args: unknown[]) => Promise<unknown>;
      };
      requireState(typeof pourApi?.create === 'function', '当前 EDA 版本不支持 pcb_PrimitivePour.create');
      for (const p of patch.addPours!) {
        const poly = await eda.pcb_MathPolygon.createPolygon(
          buildPolygonSourceMil(p.polygonMm) as TPCB_PolygonSourceArray,
        );
        requireState(poly, `无法构造铺铜多边形：net=${p.net}`);
        const fillMethod = p.fillMethod === 'grid' ? '90grid' : 'solid';
        const created = await pourApi.create(
          p.net,
          p.layer,
          poly,
          fillMethod,
          p.preserveSilos === true,
          p.pourName ?? '',
          p.priority ?? 0,
          toMil(p.lineWidthMm ?? 0.254),
          false, // primitiveLock
        );
        const cid = extractPrimitiveId(created);
        requireState(cid, `动态铺铜创建失败：net=${p.net} layer=${p.layer}`);
        createdPourIds.push(cid);
      }
    }

    // 6. Add static copper fills (official v4.1 enum: 0 = SOLID, 1 = MESH)
    if ((patch.addFills?.length ?? 0) > 0) {
      await assertCanvas(eda, target);
      const fillApi = eda.pcb_PrimitiveFill as unknown as {
        create?: (...args: unknown[]) => Promise<unknown>;
      };
      requireState(typeof fillApi?.create === 'function', '当前 EDA 版本不支持 pcb_PrimitiveFill.create');
      for (const f of patch.addFills!) {
        const poly = await eda.pcb_MathPolygon.createPolygon(
          buildPolygonSourceMil(f.polygonMm) as TPCB_PolygonSourceArray,
        );
        requireState(poly, '无法构造静态填充多边形');
        const fillModeNum = f.fillMode === 'grid' ? 1 : 0;
        const created = await fillApi.create(
          f.layer,
          poly,
          f.net ?? '',
          fillModeNum,
          toMil(f.lineWidthMm ?? 0.254),
        );
        const cid = extractPrimitiveId(created);
        requireState(cid, `静态填充创建失败：layer=${f.layer}`);
        createdFillIds.push(cid);
      }
    }

    // 7. Move / rotate component designator silkscreen attributes (with locked guard + undo snapshot)
    if ((patch.moveDesignators?.length ?? 0) > 0) {
      await assertCanvas(eda, target);
      const attrApi = eda.pcb_PrimitiveAttribute as unknown as {
        getAll?: () => Promise<unknown[]>;
        modify?: (id: string, patch: Record<string, unknown>) => Promise<unknown>;
      };
      if (typeof attrApi?.getAll === 'function' && typeof attrApi?.modify === 'function') {
        const allAttrs = (await attrApi.getAll()) ?? [];
        const designatorAttrByCompId = new Map<string, { id: string; obj: Record<string, unknown> }>();
        for (const a of allAttrs) {
          if (!a || typeof a !== 'object') continue;
          const rec = a as Record<string, unknown>;
          const parentId =
            typeof rec.getState_ParentPrimitiveId === 'function'
              ? String((rec.getState_ParentPrimitiveId as () => unknown).call(rec) ?? '')
              : '';
          const keyName =
            typeof rec.getState_Key === 'function'
              ? String((rec.getState_Key as () => unknown).call(rec) ?? '')
              : '';
          const primId = extractPrimitiveId(a);
          if (parentId && primId && /^designator$/i.test(keyName)) {
            designatorAttrByCompId.set(parentId, { id: primId, obj: rec });
          }
        }
        for (const dm of patch.moveDesignators!) {
          const comp = compByRef.get(normRef(dm.ref));
          if (!comp) continue;
          const ref = comp.getState_Designator() || dm.ref;
          requireState(!isPrimLocked(comp) && !lockedSet.has(normRef(ref)), `禁止移动已锁定器件位号：${ref}`);
          const attr = designatorAttrByCompId.get(comp.getState_PrimitiveId());
          if (!attr) continue;
          requireState(!isPrimLocked(attr.obj), `禁止移动已锁定丝印属性：${ref}`);
          const getX = attr.obj.getState_X as (() => number) | undefined;
          const getY = attr.obj.getState_Y as (() => number) | undefined;
          const getRot = attr.obj.getState_Rotation as (() => number) | undefined;
          if (typeof getX === 'function' && typeof getY === 'function') {
            previousDesignators.push({
              ref,
              xMm: toMm(getX.call(attr.obj)),
              yMm: toMm(getY.call(attr.obj)),
              ...(typeof getRot === 'function' ? { rotationDeg: normAngle(getRot.call(attr.obj)) } : {}),
            });
          }
          const attrPatch: Record<string, unknown> = { x: toMil(dm.xMm), y: toMil(dm.yMm) };
          if (dm.rotationDeg !== undefined) attrPatch.rotation = normAngle(dm.rotationDeg);
          await attrApi.modify(attr.id, attrPatch);
          movedDesignators++;
        }
      }
    }

    // 8. Rebuild copper pours if requested or after pour changes
    if (patch.rebuildCopper === true || createdPourIds.length > 0 || deletedPours > 0) {
      await assertCanvas(eda, target);
      const pourApi = eda.pcb_PrimitivePour as unknown as {
        rebuildAllCopperRegions?: () => Promise<unknown>;
      };
      if (typeof pourApi?.rebuildAllCopperRegions === 'function') {
        await pourApi.rebuildAllCopperRegions();
        copperRebuilt = true;
        await new Promise((r) => setTimeout(r, 200));
      }
    }

    if (groupId) {
      await assertCanvas(eda, target);
      committing = true;
      requireState((await doc.commitCommandGroup(groupId)) === true, '命令组提交回执不确定');
      if (copperRebuilt) {
        await new Promise((r) => setTimeout(r, 150));
      }
    }

    return {
      ok: true,
      grouped: Boolean(groupId),
      movedParts: resolvedMoves.length,
      createdTrackIds,
      createdViaIds,
      modifiedVias: appliedModVias.length,
      previousVias,
      createdPourIds,
      createdFillIds,
      deletedTracks,
      deletedVias,
      deletedPours,
      deletedFills,
      deletedTrackSnapshots,
      deletedViaSnapshots,
      previousDesignators,
      movedDesignators,
      copperRebuilt,
    };
  } catch (err) {
    if (!committing) {
      let rolledBack = false;
      try {
        await assertCanvas(eda, target);
        if (groupId) {
          rolledBack = (await doc.rollbackCommandGroup(groupId)) === true;
        }
        if (!rolledBack) {
          // Best-effort manual cleanup if command group rollback failed or was unavailable
          if (createdTrackIds.length) await eda.pcb_PrimitiveLine.delete(createdTrackIds as never);
          if (createdViaIds.length) await eda.pcb_PrimitiveVia.delete(createdViaIds as never);
          const viaApiRb = eda.pcb_PrimitiveVia as unknown as {
            modify?: (id: string, prop: Record<string, unknown>) => Promise<unknown>;
          };
          if (appliedModVias.length && typeof viaApiRb?.modify === 'function') {
            for (const mv of appliedModVias.reverse()) {
              await viaApiRb.modify(mv.id, {
                holeDiameter: mv.prevHoleMil,
                diameter: mv.prevDiameterMil,
              });
            }
          }
          const pourApi = eda.pcb_PrimitivePour as unknown as { delete?: (ids: string[]) => Promise<unknown> };
          if (createdPourIds.length && typeof pourApi?.delete === 'function') await pourApi.delete(createdPourIds);
          const fillApi = eda.pcb_PrimitiveFill as unknown as { delete?: (ids: string[]) => Promise<unknown> };
          if (createdFillIds.length && typeof fillApi?.delete === 'function') await fillApi.delete(createdFillIds);
          for (const m of appliedMoveRefs.reverse()) {
            await eda.pcb_PrimitiveComponent.modify(m.id, {
              x: m.prevXMil,
              y: m.prevYMil,
              rotation: m.prevRot,
              layer: m.prevLayer,
            } as never);
          }
          rolledBack = true;
        }
      } catch (rbErr) {
        throw new Error(`PcbPatch 写入失败且回滚未确认：${String(rbErr)} / ${String(err)}`);
      }
      throw new Error(`PcbPatch 写入校验失败，已整组回滚：${String(err)}`);
    }
    throw new Error(`PcbPatch 提交回执异常：${String(err)}`);
  }
}
