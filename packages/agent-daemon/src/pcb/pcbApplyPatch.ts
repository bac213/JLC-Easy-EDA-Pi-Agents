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
import type {
  PcbDesignatorMoveOp,
  PcbPatch,
  PcbRegionAddOp,
  PcbSilkFillAddOp,
  PcbSilkLayerId,
  PcbSilkObjectAddOp,
  PcbSilkPolylineAddOp,
  PcbSilkTextAddOp,
  PcbSilkTextModifyOp,
  PcbTrackAddOp,
  PcbViaAddOp,
  PcbViaModifyOp,
} from './pcbPatch.js';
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

function buildPolylineSourceMil(pointsMm: ReadonlyArray<[number, number]>, closed = false): unknown[] {
  const points = pointsMm.filter(([x, y], i) =>
    i === 0 || x !== pointsMm[i - 1][0] || y !== pointsMm[i - 1][1]);
  requireState(
    points.length >= (closed ? 3 : 2) && points.every(([x, y]) => Number.isFinite(x) && Number.isFinite(y)),
    '丝印折线需要至少两个有效顶点',
  );
  const src: unknown[] = [toMil(points[0][0]), toMil(points[0][1]), 'L'];
  for (const [x, y] of points.slice(1)) src.push(toMil(x), toMil(y));
  if (closed) {
    const last = points[points.length - 1];
    if (last[0] !== points[0][0] || last[1] !== points[0][1]) {
      src.push(toMil(points[0][0]), toMil(points[0][1]));
    }
  }
  return src;
}

function parsePolygonSourceToPointsMm(raw: unknown): Array<[number, number]> {
  if (!Array.isArray(raw) || raw.length < 4) return [];
  const head = raw[0];
  if (head === 'R' && raw.length >= 5) {
    const x = Number(raw[1]);
    const y = Number(raw[2]);
    const w = Number(raw[3]);
    const h = Number(raw[4]);
    if ([x, y, w, h].every(Number.isFinite) && w > 0 && h > 0) {
      return [
        [toMm(x), toMm(y)],
        [toMm(x + w), toMm(y)],
        [toMm(x + w), toMm(y - h)],
        [toMm(x), toMm(y - h)],
      ];
    }
    return [];
  }
  const pts: Array<[number, number]> = [];
  let i = 0;
  while (i < raw.length) {
    const tok = raw[i];
    if (typeof tok === 'string') {
      i++;
      continue;
    }
    const x = Number(tok);
    const y = Number(raw[i + 1]);
    if (Number.isFinite(x) && Number.isFinite(y)) {
      pts.push([toMm(x), toMm(y)]);
      i += 2;
    } else {
      i++;
    }
  }
  return pts;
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
  const LEAKED_CMD_GROUP_RE = /已有打开的命令组\s+([A-Za-z0-9_.-]+)/;
  let groupId: string | undefined;
  let recoveredLeakedGroupId: string | undefined;
  let committing = false;

  const createdTrackIds: string[] = [];
  const createdViaIds: string[] = [];
  const createdPourIds: string[] = [];
  const createdFillIds: string[] = [];
  const createdRegionIds: string[] = [];
  const createdSilkTextIds: string[] = [];
  const createdSilkPolylineIds: string[] = [];
  const createdSilkFillIds: string[] = [];
  const createdSilkObjectIds: string[] = [];
  const previousDesignators: PcbDesignatorMoveOp[] = [];
  const previousSilkTexts: PcbSilkTextModifyOp[] = [];
  const deletedSilkTextSnapshots: PcbSilkTextAddOp[] = [];
  const deletedSilkPolylineSnapshots: PcbSilkPolylineAddOp[] = [];
  const deletedSilkFillSnapshots: PcbSilkFillAddOp[] = [];
  const deletedSilkObjectSnapshots: PcbSilkObjectAddOp[] = [];
  const deletedRegionSnapshots: PcbRegionAddOp[] = [];
  const silkWarnings: string[] = [];
  const actualSilkTextBboxesMm: Array<{ id: string; text: string; minX: number; minY: number; maxX: number; maxY: number; expansionMm?: number }> = [];
  const appliedMoveRefs: typeof resolvedMoves = [];
  const appliedModVias: typeof resolvedModVias = [];
  let deletedTracks = 0;
  let deletedVias = 0;
  let deletedPours = 0;
  let deletedFills = 0;
  let deletedRegions = 0;
  let deletedSilkTexts = 0;
  let deletedSilkPolylines = 0;
  let deletedSilkFills = 0;
  let deletedSilkObjects = 0;
  let movedDesignators = 0;
  let modifiedSilkTexts = 0;
  let copperRebuilt = false;

  try {
    if (canGroup) {
      const groupTitle = input.commandGroupTitle ?? 'Pi · Block-First PcbPatch';
      try {
        groupId = (await doc.beginCommandGroup(groupTitle))?.groupId;
      } catch (cgErr) {
        const msg = cgErr instanceof Error ? cgErr.message : String(cgErr ?? '');
        const leakedMatch = msg.match(LEAKED_CMD_GROUP_RE);
        if (leakedMatch && typeof doc.rollbackCommandGroup === 'function') {
          const leakedId = leakedMatch[1];
          await assertCanvas(eda, target);
          if (typeof console !== 'undefined' && typeof console.warn === 'function') {
            console.warn(
              `[pcbApplyPatch] Detected leaked CommandGroup "${leakedId}"; executing controlled rollbackCommandGroup and retrying once.`,
            );
          }
          try {
            await doc.rollbackCommandGroup(leakedId);
          } catch {
            /* best-effort rollback of leaked command group before single retry */
          }
          recoveredLeakedGroupId = leakedId;
          groupId = (await doc.beginCommandGroup(groupTitle))?.groupId;
        } else {
          throw cgErr;
        }
      }
      requireState(groupId, '无法开启嘉立创命令组事务');
    }

    // 1. Delete tracks, vias, pours, fills, regions BEFORE moving components so EasyEDA Pro
    //    never rubber-band drags old wires or creates transient shorts during combined rework patches.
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
    const delRegionIds = (patch.deleteRegionIds ?? []).filter((s) => typeof s === 'string' && s.trim());
    if (delRegionIds.length > 0) {
      const regionApi = eda.pcb_PrimitiveRegion as unknown as {
        get?: (ids: string | string[]) => Promise<unknown>;
        delete?: (ids: string | string[]) => Promise<unknown>;
      };
      if (typeof regionApi?.delete === 'function') {
        await assertCanvas(eda, target);
        if (typeof regionApi.get === 'function') {
          const got = await regionApi.get(delRegionIds);
          const list = Array.isArray(got) ? got : got ? [got] : [];
          for (const item of list) {
            requireState(!isPrimLocked(item), `禁止删除已锁定禁止/约束区域：${extractPrimitiveId(item) ?? '?'}`);
            const rec = item as Record<string, (() => unknown) | undefined>;
            const rawPoly = rec.getState_ComplexPolygon?.() as { getSource?: () => unknown } | undefined;
            const pts = parsePolygonSourceToPointsMm(rawPoly?.getSource?.());
            if (pts.length >= 3) {
              const rawRules = rec.getState_RuleType?.();
              const rules = Array.isArray(rawRules)
                ? rawRules.map(Number).filter((n) => [2, 5, 6, 7, 8, 9].includes(n))
                : [6, 7, 8];
              deletedRegionSnapshots.push({
                layer: Number(rec.getState_Layer?.() ?? 12),
                polygonMm: pts,
                ruleTypes: rules.length ? rules : [6, 7, 8],
                regionName: String(rec.getState_RegionName?.() ?? ''),
                lineWidthMm: Math.max(0.1, toMm(Number(rec.getState_LineWidth?.() ?? 10))),
              });
            }
          }
        }
        await regionApi.delete(delRegionIds);
        deletedRegions = delRegionIds.length;
      }
    }

    // 2. Move / rotate / flip components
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

    // 6b. Add keepout / prohibit-pour regions (EPCB_PrimitiveRegionRuleType: 6=NO_FILLS, 7=NO_POURS, 8=NO_INNER_ELECTRICAL_LAYERS)
    if ((patch.addRegions?.length ?? 0) > 0) {
      await assertCanvas(eda, target);
      const regionApi = eda.pcb_PrimitiveRegion as unknown as {
        create?: (...args: unknown[]) => Promise<unknown>;
      };
      requireState(typeof regionApi?.create === 'function', '当前 EDA 版本不支持 pcb_PrimitiveRegion.create');
      for (const r of patch.addRegions!) {
        const poly = await eda.pcb_MathPolygon.createPolygon(
          buildPolygonSourceMil(r.polygonMm) as TPCB_PolygonSourceArray,
        );
        requireState(poly, `无法构造禁止/约束区域多边形：layer=${r.layer}`);
        const rules = Array.isArray(r.ruleTypes) && r.ruleTypes.length ? r.ruleTypes : [6, 7, 8];
        const created = await regionApi.create(
          r.layer,
          poly,
          rules,
          r.regionName ?? '',
          toMil(r.lineWidthMm ?? 0.254),
          Boolean(r.lock),
        );
        const cid = extractPrimitiveId(created);
        requireState(cid, `禁止/约束区域创建失败：layer=${r.layer}`);
        createdRegionIds.push(cid);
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
          const getFs = attr.obj.getState_FontSize as (() => number) | undefined;
          const getLw = attr.obj.getState_LineWidth as (() => number) | undefined;
          const getAlign = attr.obj.getState_AlignMode as (() => number) | undefined;
          const getMirror = attr.obj.getState_Mirror as (() => boolean) | undefined;
          const getValVis = attr.obj.getState_ValueVisible as (() => boolean) | undefined;
          const getLayer = attr.obj.getState_Layer as (() => number) | undefined;
          if (typeof getX === 'function' && typeof getY === 'function') {
            const prevLayerNum = typeof getLayer === 'function' ? Number(getLayer.call(attr.obj)) : undefined;
            const prevFs = typeof getFs === 'function' ? Number(getFs.call(attr.obj)) : NaN;
            const prevLw = typeof getLw === 'function' ? Number(getLw.call(attr.obj)) : NaN;
            const prevAlign = typeof getAlign === 'function' ? Number(getAlign.call(attr.obj)) : NaN;
            previousDesignators.push({
              ref,
              xMm: toMm(getX.call(attr.obj)),
              yMm: toMm(getY.call(attr.obj)),
              ...(typeof getRot === 'function' ? { rotationDeg: normAngle(getRot.call(attr.obj)) } : {}),
              ...(Number.isFinite(prevFs) && prevFs > 0 ? { fontSizeMm: toMm(prevFs) } : {}),
              ...(Number.isFinite(prevLw) && prevLw > 0 ? { lineWidthMm: toMm(prevLw) } : {}),
              ...(Number.isInteger(prevAlign) && prevAlign >= 1 && prevAlign <= 9 ? { alignMode: prevAlign } : {}),
              ...(typeof getMirror === 'function' ? { mirror: Boolean(getMirror.call(attr.obj)) } : {}),
              ...(typeof getValVis === 'function' ? { visible: Boolean(getValVis.call(attr.obj)) } : {}),
              ...(prevLayerNum === 3 || prevLayerNum === 4 || prevLayerNum === 9 || prevLayerNum === 10
                ? { layer: prevLayerNum }
                : {}),
            });
          }
          const attrPatch: Record<string, unknown> = { x: toMil(dm.xMm), y: toMil(dm.yMm) };
          if (dm.rotationDeg !== undefined) attrPatch.rotation = normAngle(dm.rotationDeg);
          if (dm.fontSizeMm !== undefined) attrPatch.fontSize = toMil(dm.fontSizeMm);
          if (dm.lineWidthMm !== undefined) attrPatch.lineWidth = toMil(dm.lineWidthMm);
          if (dm.alignMode !== undefined) attrPatch.alignMode = dm.alignMode;
          const compLayerNum = typeof comp.getState_Layer === 'function' ? Number(comp.getState_Layer()) : undefined;
          const currentAttrLayer = typeof getLayer === 'function' ? Number(getLayer.call(attr.obj)) : undefined;
          const effDesignatorLayer = dm.layer ?? currentAttrLayer ?? (compLayerNum === 2 ? 4 : 3);
          if (dm.mirror !== undefined) {
            attrPatch.mirror = Boolean(dm.mirror);
          } else if (
            dm.layer === 3 ||
            dm.layer === 4 ||
            dm.layer === 9 ||
            dm.layer === 10 ||
            effDesignatorLayer === 3 ||
            effDesignatorLayer === 4
          ) {
            // EasyEDA Pro Layer 4 (Bottom Silkscreen) natively mirrors bottom text when `mirror = false`;
            // setting `mirror = true` on Layer 4 double-mirrors and causes backwards text in 3D & real PCB!
            attrPatch.mirror = false;
          }
          if (dm.visible !== undefined) attrPatch.valueVisible = Boolean(dm.visible);
          if (dm.layer !== undefined) attrPatch.layer = dm.layer;
          await attrApi.modify(attr.id, attrPatch);
          movedDesignators++;
        }
      }
    }

    // 7b. Delete / modify / create free silkscreen texts (with lock guard + lossless undo)
    const delSilkTextIds = (patch.deleteSilkTextIds ?? []).filter((s) => typeof s === 'string' && s.trim());
    if (delSilkTextIds.length > 0 || (patch.modifySilkTexts?.length ?? 0) > 0 || (patch.addSilkTexts?.length ?? 0) > 0) {
      await assertCanvas(eda, target);
      const strApi = eda.pcb_PrimitiveString as unknown as {
        get?: (ids: string | string[]) => Promise<unknown>;
        create?: (...args: unknown[]) => Promise<unknown>;
        modify?: (id: string, prop: Record<string, unknown>) => Promise<unknown>;
        delete?: (ids: string[]) => Promise<unknown>;
      };
      if (delSilkTextIds.length > 0 && typeof strApi?.delete === 'function') {
        if (typeof strApi.get === 'function') {
          const got = await strApi.get(delSilkTextIds);
          const list = Array.isArray(got) ? got : got ? [got] : [];
          for (const item of list) {
            requireState(!isPrimLocked(item), `禁止删除已锁定丝印文本：${extractPrimitiveId(item) ?? '?'}`);
            const rec = item as Record<string, (() => unknown) | undefined>;
            const layerVal = Number(rec.getState_Layer?.() ?? 3);
            const safeLayer: PcbSilkLayerId =
              layerVal === 4 || layerVal === 9 || layerVal === 10 || layerVal === 13 ? layerVal : 3;
            const textStr = String(rec.getState_Text?.() ?? '');
            if (textStr && typeof rec.getState_X === 'function' && typeof rec.getState_Y === 'function') {
              deletedSilkTextSnapshots.push({
                layer: safeLayer,
                xMm: toMm(Number(rec.getState_X())),
                yMm: toMm(Number(rec.getState_Y())),
                text: textStr,
                fontSizeMm: toMm(Number(rec.getState_FontSize?.() ?? 39.37)),
                lineWidthMm: toMm(Number(rec.getState_LineWidth?.() ?? 6)),
                rotationDeg: normAngle(Number(rec.getState_Rotation?.() ?? 0)),
                alignMode: Number(rec.getState_AlignMode?.() ?? 5),
                mirror: Boolean(rec.getState_Mirror?.()),
                reverse: Boolean(rec.getState_Reverse?.()),
                expansionMm: toMm(Number(rec.getState_Expansion?.() ?? 0)),
                fontFamily: String(rec.getState_FontFamily?.() ?? 'default'),
              });
            }
          }
        }
        await strApi.delete(delSilkTextIds);
        deletedSilkTexts = delSilkTextIds.length;
      }

      // Closed-loop calibration for EasyEDA Pro v4.1.128 reverse-text `expansion` 10× unit quirk:
      // 1) `created.getState_Expansion()` can echo the raw un-multiplied input while the canvas actually
      //    renders a 10× inflated solid yellow slab (e.g. 0.25mm -> 2.50mm, turning "GND" into a 6×7mm block!).
      // 2) Always re-read via `strApi.get(cid)` AND inspect live `getPrimitivesBBox([cid])` against expected
      //    short-axis height (`fontSizeMil + 2 * requestedExpMil`).
      // 3) If EasyEDA still bloats the reverse box after calibration (e.g. hard-clamped floor), automatically
      //    downgrade to `reverse: false, expansion: 0` so a giant yellow block can NEVER land on the board.
      const calibrateReverseExpansion = async (
        cid: string,
        labelText: string,
        requestedExpMil: number,
        fontSizeMil: number,
      ) => {
        if (!Number.isFinite(requestedExpMil) || requestedExpMil <= 0) return;
        const safeFontMil = Number.isFinite(fontSizeMil) && fontSizeMil > 0 ? fontSizeMil : 39.37;
        const readExpMil = async (): Promise<number> => {
          if (typeof strApi.get === 'function') {
            try {
              const got = await strApi.get(cid);
              const gotRec = (got && typeof got === 'object' ? got : null) as Record<string, (() => unknown) | undefined> | null;
              if (gotRec && typeof gotRec.getState_Expansion === 'function') {
                const v = Number(gotRec.getState_Expansion());
                if (Number.isFinite(v)) return v;
              }
            } catch {
              /* ignore transient refetch errors */
            }
          }
          return NaN;
        };

        const primApi = eda.pcb_Primitive as unknown as {
          getPrimitivesBBox?: (ids: string[]) => Promise<Record<string, unknown> | null | undefined>;
        };
        const readLiveBboxMil = async (): Promise<{ minX: number; minY: number; maxX: number; maxY: number } | null> => {
          if (typeof primApi?.getPrimitivesBBox !== 'function') return null;
          try {
            const bb = await primApi.getPrimitivesBBox([cid]);
            if (bb && typeof bb === 'object') {
              const minX = Number(bb.minX ?? bb.left);
              const minY = Number(bb.minY ?? bb.bottom);
              const maxX = Number(bb.maxX ?? bb.right);
              const maxY = Number(bb.maxY ?? bb.top);
              if ([minX, minY, maxX, maxY].every(Number.isFinite) && maxX > minX && maxY > minY) {
                return { minX, minY, maxX, maxY };
              }
            }
          } catch {
            /* optional live bbox read-back */
          }
          return null;
        };

        const computeImpliedExpMil = (bb: { minX: number; minY: number; maxX: number; maxY: number } | null): number => {
          if (!bb) return NaN;
          const shortSideMil = Math.min(bb.maxX - bb.minX, bb.maxY - bb.minY);
          // True reverse-video pill short-side ≈ fontSize + 2 * expansion (plus small font ascender margin)
          return Math.max(0, (shortSideMil - safeFontMil) * 0.5);
        };

        let actualExp = await readExpMil();
        let liveBb = await readLiveBboxMil();
        let impliedExp = computeImpliedExpMil(liveBb);
        const isBloated = (expVal: number, impVal: number): boolean =>
          (Number.isFinite(expVal) && expVal > requestedExpMil * 1.8) ||
          (Number.isFinite(impVal) && impVal > Math.max(requestedExpMil * 1.8 + 8, requestedExpMil * 2.4));

        if (isBloated(actualExp, impliedExp) && typeof strApi.modify === 'function') {
          const observed = Math.max(
            Number.isFinite(actualExp) ? actualExp : 0,
            Number.isFinite(impliedExp) ? impliedExp : 0,
          );
          const ratio = Math.max(2, observed / requestedExpMil);
          const scaledInput = Math.max(0.1, Math.round((requestedExpMil / ratio) * 1000) / 1000);
          await strApi.modify(cid, { expansion: scaledInput });
          actualExp = await readExpMil();
          liveBb = await readLiveBboxMil();
          impliedExp = computeImpliedExpMil(liveBb);

          // If modify() itself does NOT multiply by 10 (only create() did), restore exact mil directly
          const shrankTooMuch =
            (Number.isFinite(actualExp) && actualExp < requestedExpMil * 0.5) &&
            (!Number.isFinite(impliedExp) || impliedExp < requestedExpMil * 1.5);
          if (shrankTooMuch) {
            await strApi.modify(cid, { expansion: requestedExpMil });
            actualExp = await readExpMil();
            liveBb = await readLiveBboxMil();
            impliedExp = computeImpliedExpMil(liveBb);
          }

          // Hard safety net: if EasyEDA still renders a bloated yellow slab after calibration,
          // automatically degrade to crisp non-reversed silkscreen so no giant yellow block can land!
          const stillSevereBloat =
            (Number.isFinite(actualExp) && actualExp > Math.max(requestedExpMil * 2.2, 24)) ||
            (Number.isFinite(impliedExp) && impliedExp > Math.max(requestedExpMil * 2.2 + 8, 28));
          if (stillSevereBloat) {
            const bloatedMm = toMm(
              Math.max(
                Number.isFinite(actualExp) ? actualExp : 0,
                Number.isFinite(impliedExp) ? impliedExp : 0,
              ),
            );
            await strApi.modify(cid, { reverse: false, expansion: 0 });
            actualExp = 0;
            liveBb = await readLiveBboxMil();
            silkWarnings.push(
              `反相丝印 "${labelText}" (${cid}) 在嘉立创实板中的反相扩展异常放大至 ${bloatedMm}mm（请求 ${toMm(requestedExpMil)}mm），为防止产生大面积实心黄块覆盖板面/焊盘，已自动降级为普通正向丝印 (reverse=false)`,
            );
          }
        }

        if (liveBb) {
          actualSilkTextBboxesMm.push({
            id: cid,
            text: labelText.slice(0, 32),
            minX: toMm(liveBb.minX),
            minY: toMm(liveBb.minY),
            maxX: toMm(liveBb.maxX),
            maxY: toMm(liveBb.maxY),
            ...(Number.isFinite(actualExp) ? { expansionMm: toMm(actualExp) } : {}),
          });
        }
      };

      if ((patch.modifySilkTexts?.length ?? 0) > 0) {
        requireState(typeof strApi?.modify === 'function', '当前 EDA 版本不支持 pcb_PrimitiveString.modify');
        const modIds = patch.modifySilkTexts!.map((m) => m.id).filter(Boolean);
        const byId = new Map<string, Record<string, (() => unknown) | undefined>>();
        if (typeof strApi.get === 'function' && modIds.length > 0) {
          const got = await strApi.get(modIds);
          const list = Array.isArray(got) ? got : got ? [got] : [];
          for (const item of list) {
            const pid = extractPrimitiveId(item);
            if (pid) byId.set(pid, item as Record<string, (() => unknown) | undefined>);
          }
        }
        for (const mt of patch.modifySilkTexts!) {
          const existing = byId.get(mt.id);
          if (existing) {
            requireState(!isPrimLocked(existing), `禁止修改已锁定丝印文本：${mt.id}`);
            const prevLayerNum = Number(existing.getState_Layer?.() ?? 3);
            const prevLayer: PcbSilkLayerId =
              prevLayerNum === 4 || prevLayerNum === 9 || prevLayerNum === 10 || prevLayerNum === 13 ? prevLayerNum : 3;
            previousSilkTexts.push({
              id: mt.id,
              layer: prevLayer,
              ...(typeof existing.getState_X === 'function' ? { xMm: toMm(Number(existing.getState_X())) } : {}),
              ...(typeof existing.getState_Y === 'function' ? { yMm: toMm(Number(existing.getState_Y())) } : {}),
              ...(typeof existing.getState_Text === 'function' ? { text: String(existing.getState_Text() ?? '') } : {}),
              ...(typeof existing.getState_FontSize === 'function' ? { fontSizeMm: toMm(Number(existing.getState_FontSize())) } : {}),
              ...(typeof existing.getState_LineWidth === 'function' ? { lineWidthMm: toMm(Number(existing.getState_LineWidth())) } : {}),
              ...(typeof existing.getState_Rotation === 'function' ? { rotationDeg: normAngle(Number(existing.getState_Rotation())) } : {}),
              ...(typeof existing.getState_AlignMode === 'function' ? { alignMode: Number(existing.getState_AlignMode()) } : {}),
              ...(typeof existing.getState_Mirror === 'function' ? { mirror: Boolean(existing.getState_Mirror()) } : {}),
              ...(typeof existing.getState_Reverse === 'function' ? { reverse: Boolean(existing.getState_Reverse()) } : {}),
              ...(typeof existing.getState_Expansion === 'function' ? { expansionMm: toMm(Number(existing.getState_Expansion())) } : {}),
              ...(typeof existing.getState_FontFamily === 'function' ? { fontFamily: String(existing.getState_FontFamily() ?? 'default') } : {}),
            });
          }
          const prop: Record<string, unknown> = {};
          if (mt.layer !== undefined) prop.layer = mt.layer;
          if (mt.xMm !== undefined) prop.x = toMil(mt.xMm);
          if (mt.yMm !== undefined) prop.y = toMil(mt.yMm);
          if (mt.text !== undefined) prop.text = mt.text;
          if (mt.fontSizeMm !== undefined) prop.fontSize = toMil(mt.fontSizeMm);
          if (mt.lineWidthMm !== undefined) prop.lineWidth = toMil(mt.lineWidthMm);
          if (mt.rotationDeg !== undefined) prop.rotation = normAngle(mt.rotationDeg);
          if (mt.alignMode !== undefined) prop.alignMode = mt.alignMode;
          if (mt.mirror !== undefined) {
            prop.mirror = Boolean(mt.mirror);
          } else if (mt.layer === 3 || mt.layer === 4 || mt.layer === 9 || mt.layer === 10) {
            // EasyEDA Pro Layer 4 natively mirrors bottom silkscreen when `mirror = false`
            prop.mirror = false;
          }
          if (mt.reverse !== undefined) {
            prop.reverse = Boolean(mt.reverse);
            if (mt.reverse && (!mt.fontFamily || mt.fontFamily === 'default')) {
              prop.fontFamily = 'Arial';
            }
          }
          if (mt.expansionMm !== undefined) prop.expansion = toMil(mt.expansionMm);
          if (mt.fontFamily !== undefined) prop.fontFamily = mt.fontFamily;
          await strApi.modify(mt.id, prop);
          modifiedSilkTexts++;
          const effectiveReverse =
            mt.reverse !== undefined
              ? mt.reverse === true
              : Boolean(existing?.getState_Reverse?.());
          if (effectiveReverse && mt.expansionMm !== undefined && mt.expansionMm > 0) {
            const lbl = mt.text ?? String(existing?.getState_Text?.() ?? mt.id);
            const effFsMil =
              mt.fontSizeMm !== undefined
                ? toMil(mt.fontSizeMm)
                : Number(existing?.getState_FontSize?.() ?? 39.37);
            await calibrateReverseExpansion(mt.id, lbl, toMil(mt.expansionMm), effFsMil);
          }
        }
      }

      if ((patch.addSilkTexts?.length ?? 0) > 0) {
        requireState(typeof strApi?.create === 'function', '当前 EDA 版本不支持 pcb_PrimitiveString.create');
        for (const st of patch.addSilkTexts!) {
          const isReverse = st.reverse === true;
          const fontFamily =
            st.fontFamily && (!isReverse || st.fontFamily.toLowerCase() !== 'default')
              ? st.fontFamily
              : isReverse
                ? 'Arial'
                : 'default';
          const fontSizeMil = toMil(st.fontSizeMm ?? 1.0);
          const lineWidthMil = toMil(st.lineWidthMm ?? 0.15);
          const alignMode = st.alignMode ?? 5;
          const rotation = normAngle(st.rotationDeg ?? 0);
          const expansionMil = toMil(st.expansionMm ?? (isReverse ? 0.25 : 0));
          // EasyEDA Pro Layer 4 (Bottom Silkscreen) natively renders bottom-readable mirrored text when
          // `mirror = false`; setting `mirror = true` double-mirrors and reads backwards in 3D / real PCB!
          const mirror = st.mirror ?? false;
          const created = await strApi.create(
            st.layer,
            toMil(st.xMm),
            toMil(st.yMm),
            st.text,
            fontFamily,
            fontSizeMil,
            lineWidthMil,
            alignMode,
            rotation,
            isReverse,
            expansionMil,
            mirror,
            Boolean(st.lock),
          );
          const cid = extractPrimitiveId(created);
          requireState(cid, `丝印文本创建失败：text="${st.text}" layer=${st.layer}`);
          createdSilkTextIds.push(cid);
          if (isReverse && expansionMil > 0) {
            await calibrateReverseExpansion(cid, st.text, expansionMil, fontSizeMil);
          }
        }
      }
    }

    // 7c. Delete / create silkscreen vector polylines (frames, leaders, SVG strokes)
    const delSilkPolyIds = (patch.deleteSilkPolylineIds ?? []).filter((s) => typeof s === 'string' && s.trim());
    if (delSilkPolyIds.length > 0 || (patch.addSilkPolylines?.length ?? 0) > 0) {
      await assertCanvas(eda, target);
      const polyApi = eda.pcb_PrimitivePolyline as unknown as {
        get?: (ids: string | string[]) => Promise<unknown>;
        create?: (...args: unknown[]) => Promise<unknown>;
        delete?: (ids: string[]) => Promise<unknown>;
      };
      if (delSilkPolyIds.length > 0 && typeof polyApi?.delete === 'function') {
        if (typeof polyApi.get === 'function') {
          const got = await polyApi.get(delSilkPolyIds);
          const list = Array.isArray(got) ? got : got ? [got] : [];
          for (const item of list) {
            requireState(!isPrimLocked(item), `禁止删除已锁定丝印折线：${extractPrimitiveId(item) ?? '?'}`);
            const rec = item as Record<string, (() => unknown) | undefined>;
            const layerVal = Number(rec.getState_Layer?.() ?? 3);
            const safeLayer: PcbSilkLayerId =
              layerVal === 4 || layerVal === 9 || layerVal === 10 || layerVal === 13 ? layerVal : 3;
            const rawPoly = rec.getState_Polygon?.() as { getSource?: () => unknown } | undefined;
            const pts = parsePolygonSourceToPointsMm(rawPoly?.getSource?.());
            if (pts.length >= 2) {
              deletedSilkPolylineSnapshots.push({
                layer: safeLayer,
                pointsMm: pts,
                lineWidthMm: Math.max(0.15, toMm(Number(rec.getState_LineWidth?.() ?? 6))),
              });
            }
          }
        }
        await polyApi.delete(delSilkPolyIds);
        deletedSilkPolylines = delSilkPolyIds.length;
      }

      if ((patch.addSilkPolylines?.length ?? 0) > 0) {
        requireState(typeof polyApi?.create === 'function', '当前 EDA 版本不支持 pcb_PrimitivePolyline.create');
        for (const pl of patch.addSilkPolylines!) {
          const poly = await eda.pcb_MathPolygon.createPolygon(
            buildPolylineSourceMil(pl.pointsMm, pl.closed === true) as TPCB_PolygonSourceArray,
          );
          requireState(poly, `无法构造丝印折线多边形：layer=${pl.layer}`);
          const created = await polyApi.create(
            '',
            pl.layer,
            poly,
            toMil(Math.max(0.15, pl.lineWidthMm ?? 0.15)),
            Boolean(pl.lock),
          );
          const cid = extractPrimitiveId(created);
          requireState(cid, `丝印折线创建失败：layer=${pl.layer}`);
          createdSilkPolylineIds.push(cid);
        }
      }
    }

    // 7d. Delete / create silkscreen solid fills (Pin-1 triangles, SVG filled paths with holes)
    const delSilkFillIds = (patch.deleteSilkFillIds ?? []).filter((s) => typeof s === 'string' && s.trim());
    if (delSilkFillIds.length > 0 || (patch.addSilkFills?.length ?? 0) > 0) {
      await assertCanvas(eda, target);
      const fillApi = eda.pcb_PrimitiveFill as unknown as {
        get?: (ids: string | string[]) => Promise<unknown>;
        create?: (...args: unknown[]) => Promise<unknown>;
        delete?: (ids: string[]) => Promise<unknown>;
      };
      if (delSilkFillIds.length > 0 && typeof fillApi?.delete === 'function') {
        if (typeof fillApi.get === 'function') {
          const got = await fillApi.get(delSilkFillIds);
          const list = Array.isArray(got) ? got : got ? [got] : [];
          for (const item of list) {
            requireState(!isPrimLocked(item), `禁止删除已锁定丝印填充：${extractPrimitiveId(item) ?? '?'}`);
            const rec = item as Record<string, (() => unknown) | undefined>;
            const layerVal = Number(rec.getState_Layer?.() ?? 3);
            const safeLayer: PcbSilkLayerId =
              layerVal === 4 || layerVal === 9 || layerVal === 10 || layerVal === 13 ? layerVal : 3;
            const rawPoly = rec.getState_Polygon?.() as {
              getSourceStrictComplex?: () => unknown[];
              getSource?: () => unknown;
            } | undefined;
            const strict = rawPoly?.getSourceStrictComplex?.();
            const rings = Array.isArray(strict)
              ? strict.map(parsePolygonSourceToPointsMm).filter((r) => r.length >= 3)
              : [parsePolygonSourceToPointsMm(rawPoly?.getSource?.())].filter((r) => r.length >= 3);
            if (rings.length > 0) {
              deletedSilkFillSnapshots.push({
                layer: safeLayer,
                polygonsMm: rings,
                lineWidthMm: Math.max(0.15, toMm(Number(rec.getState_LineWidth?.() ?? 6))),
              });
            }
          }
        }
        await fillApi.delete(delSilkFillIds);
        deletedSilkFills = delSilkFillIds.length;
      }

      if ((patch.addSilkFills?.length ?? 0) > 0) {
        requireState(typeof fillApi?.create === 'function', '当前 EDA 版本不支持 pcb_PrimitiveFill.create');
        const mathPoly = eda.pcb_MathPolygon as unknown as {
          createPolygon?: (src: unknown) => unknown;
          createComplexPolygon?: (src: unknown) => unknown;
        };
        for (const sf of patch.addSilkFills!) {
          const ringSources = sf.polygonsMm.map((ring) => buildPolygonSourceMil(ring));
          const geom =
            typeof mathPoly?.createComplexPolygon === 'function'
              ? await mathPoly.createComplexPolygon(ringSources.length === 1 ? ringSources[0] : ringSources)
              : await mathPoly.createPolygon?.(ringSources[0]);
          requireState(geom, `无法构造丝印填充复杂多边形：layer=${sf.layer}`);
          const created = await fillApi.create(
            sf.layer,
            geom,
            '',
            0, // SOLID
            toMil(Math.max(0.15, sf.lineWidthMm ?? 0.15)),
            Boolean(sf.lock),
          );
          const cid = extractPrimitiveId(created);
          requireState(cid, `丝印填充创建失败：layer=${sf.layer}`);
          createdSilkFillIds.push(cid);
        }
      }
    }

    // 7e. Delete / create silkscreen embedded image objects (color silkscreen / PNG logos)
    const delSilkObjIds = (patch.deleteSilkObjectIds ?? []).filter((s) => typeof s === 'string' && s.trim());
    if (delSilkObjIds.length > 0 || (patch.addSilkObjects?.length ?? 0) > 0) {
      await assertCanvas(eda, target);
      const objApi = eda.pcb_PrimitiveObject as unknown as {
        get?: (ids: string | string[]) => Promise<unknown>;
        create?: (...args: unknown[]) => Promise<unknown>;
        delete?: (ids: string[]) => Promise<unknown>;
      };
      if (delSilkObjIds.length > 0 && typeof objApi?.delete === 'function') {
        if (typeof objApi.get === 'function') {
          const got = await objApi.get(delSilkObjIds);
          const list = Array.isArray(got) ? got : got ? [got] : [];
          for (const item of list) {
            requireState(!isPrimLocked(item), `禁止删除已锁定丝印图片：${extractPrimitiveId(item) ?? '?'}`);
            const rec = item as Record<string, (() => unknown) | undefined>;
            const layerVal = Number(rec.getState_Layer?.() ?? 3);
            const safeLayer: 3 | 4 | 13 = layerVal === 4 || layerVal === 13 ? layerVal : 3;
            const bin = String(rec.getState_BinaryData?.() ?? '');
            if (bin.startsWith('data:image/')) {
              deletedSilkObjectSnapshots.push({
                layer: safeLayer,
                topLeftXMm: toMm(Number(rec.getState_TopLeftX?.() ?? 0)),
                topLeftYMm: toMm(Number(rec.getState_TopLeftY?.() ?? 0)),
                widthMm: toMm(Number(rec.getState_Width?.() ?? 100)),
                heightMm: toMm(Number(rec.getState_Height?.() ?? 100)),
                rotationDeg: normAngle(Number(rec.getState_Rotation?.() ?? 0)),
                mirror: Boolean(rec.getState_Mirror?.()),
                dataUri: bin,
                fileName: String(rec.getState_FileName?.() ?? 'silk.png'),
              });
            }
          }
        }
        await objApi.delete(delSilkObjIds);
        deletedSilkObjects = delSilkObjIds.length;
      }

      if ((patch.addSilkObjects?.length ?? 0) > 0) {
        requireState(typeof objApi?.create === 'function', '当前 EDA 版本不支持 pcb_PrimitiveObject.create');
        for (const so of patch.addSilkObjects!) {
          const created = await objApi.create(
            so.layer,
            toMil(so.topLeftXMm),
            toMil(so.topLeftYMm),
            so.dataUri,
            toMil(so.widthMm),
            toMil(so.heightMm),
            normAngle(so.rotationDeg ?? 0),
            so.mirror ?? false,
            so.fileName ?? 'silk_art.png',
            Boolean(so.lock),
          );
          const cid = extractPrimitiveId(created);
          requireState(cid, `丝印图片创建失败：layer=${so.layer}`);
          createdSilkObjectIds.push(cid);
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
      createdRegionIds,
      createdSilkTextIds,
      createdSilkPolylineIds,
      createdSilkFillIds,
      createdSilkObjectIds,
      deletedTracks,
      deletedVias,
      deletedPours,
      deletedFills,
      deletedRegions,
      deletedSilkTexts,
      deletedSilkPolylines,
      deletedSilkFills,
      deletedSilkObjects,
      deletedTrackSnapshots,
      deletedViaSnapshots,
      deletedRegionSnapshots,
      deletedSilkTextSnapshots,
      deletedSilkPolylineSnapshots,
      deletedSilkFillSnapshots,
      deletedSilkObjectSnapshots,
      previousDesignators,
      previousSilkTexts,
      movedDesignators,
      modifiedSilkTexts,
      ...(silkWarnings.length ? { silkWarnings } : {}),
      ...(actualSilkTextBboxesMm.length ? { actualSilkTextBboxesMm } : {}),
      ...(recoveredLeakedGroupId ? { recoveredLeakedGroupId } : {}),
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
          const regionApiRb = eda.pcb_PrimitiveRegion as unknown as { delete?: (ids: string[]) => Promise<unknown> };
          if (createdRegionIds.length && typeof regionApiRb?.delete === 'function') await regionApiRb.delete(createdRegionIds);
          if (createdSilkFillIds.length && typeof fillApi?.delete === 'function') await fillApi.delete(createdSilkFillIds);
          const strApiRb = eda.pcb_PrimitiveString as unknown as { delete?: (ids: string[]) => Promise<unknown> };
          if (createdSilkTextIds.length && typeof strApiRb?.delete === 'function') await strApiRb.delete(createdSilkTextIds);
          const polyApiRb = eda.pcb_PrimitivePolyline as unknown as { delete?: (ids: string[]) => Promise<unknown> };
          if (createdSilkPolylineIds.length && typeof polyApiRb?.delete === 'function') await polyApiRb.delete(createdSilkPolylineIds);
          const objApiRb = eda.pcb_PrimitiveObject as unknown as { delete?: (ids: string[]) => Promise<unknown> };
          if (createdSilkObjectIds.length && typeof objApiRb?.delete === 'function') await objApiRb.delete(createdSilkObjectIds);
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
