/**
 * Work-order normalization, geometry/partition checks, board-invalidation bus,
 * and V2 security hardening validators for the V4 PCB gate scheduler.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import {
  normalizeLayoutGuidelineRef,
  type BoundaryEdge,
  type BoundaryPortSpec as MacroBoundaryPortSpec,
  type LayoutGuidelineRef,
  type ModuleSubUnitRole,
  type ModuleSubUnitSpec as MacroModuleSubUnitSpec,
  type ModuleWorkOrder as MacroModuleWorkOrder,
  type RegionBoxMm,
  type WorkOrderSignalClass,
} from '../../pcb/macroWorkOrder.js';
import type {
  BoardInvalidationListener,
  BoardInvalidationReason,
  BoundaryPortSpec,
  ModuleSubType,
  ModuleSubUnitSpec,
  ModuleWorkOrder,
  NormalizedGateWorkOrder,
  PcbBoardIdentity,
  RegionBox,
  RegionBoxInput,
  WorkOrderConflict,
} from './types.js';

const GEOM_EPS = 1e-6;
const VALID_SUBTYPES = new Set<ModuleSubType>(['ic_star', 'passive_array', 'power_loop', 'hybrid_bank']);

const EDGE_TO_SIDE: Record<string, BoundaryPortSpec['side']> = {
  N: 'north',
  S: 'south',
  E: 'east',
  W: 'west',
  north: 'north',
  south: 'south',
  east: 'east',
  west: 'west',
};

const SIDE_TO_EDGE: Record<string, BoundaryEdge> = {
  north: 'N',
  south: 'S',
  east: 'E',
  west: 'W',
  N: 'N',
  S: 'S',
  E: 'E',
  W: 'W',
};

function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

export function parseStrictBoolean(value: unknown, fieldName: string): { ok: true; value: boolean } | { ok: false; error: string } {
  if (typeof value !== 'boolean') {
    return {
      ok: false,
      error: `参数 ${fieldName} 必须为严格布尔值 (boolean)，实际收到 ${typeof value} (${JSON.stringify(value)})`,
    };
  }
  return { ok: true, value };
}

export function parseStrictNonNegInt(
  value: unknown,
  fieldName: string,
  defaultValue?: number,
): { ok: true; value: number } | { ok: false; error: string } {
  if (value === undefined) {
    if (defaultValue !== undefined) return { ok: true, value: defaultValue };
    return { ok: false, error: `参数 ${fieldName} 必须提供且为非负整数` };
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
    return {
      ok: false,
      error: `参数 ${fieldName} 必须为非负整数，实际收到 ${typeof value} (${JSON.stringify(value)})`,
    };
  }
  return { ok: true, value };
}

export function normalizeBoardPartitionKey(identity: PcbBoardIdentity): string {
  const rawWs = String(identity.workspacePath ?? '').trim();
  const normWs = rawWs
    ? path
        .resolve(rawWs)
        .replace(/\\/g, '/')
        .replace(/\/+$/, '')
        .toLowerCase()
    : '';
  const proj = String(identity.projectUuid ?? '').trim();
  const pcb = String(identity.pcbUuid ?? '').trim();
  if (!normWs && !proj && !pcb) return 'default';
  return `ws=${normWs}|proj=${proj}|pcb=${pcb}`;
}

export function normalizeRegionBox(input: RegionBoxInput | null | undefined): RegionBox {
  if (Array.isArray(input)) {
    if (input.length !== 4) {
      return { x: NaN, y: NaN, w: NaN, h: NaN };
    }
    return {
      x: Number(input[0]),
      y: Number(input[1]),
      w: Number(input[2]),
      h: Number(input[3]),
    };
  }
  if (!input || typeof input !== 'object') {
    return { x: NaN, y: NaN, w: NaN, h: NaN };
  }
  if ('minXMm' in input || 'maxXMm' in input || 'minYMm' in input || 'maxYMm' in input) {
    const b = input as Partial<RegionBoxMm>;
    const minX = Number(b.minXMm);
    const minY = Number(b.minYMm);
    const maxX = Number(b.maxXMm);
    const maxY = Number(b.maxYMm);
    return {
      x: minX,
      y: minY,
      w: maxX - minX,
      h: maxY - minY,
    };
  }
  const b = input as Partial<RegionBox>;
  return {
    x: Number(b.x),
    y: Number(b.y),
    w: Number(b.w),
    h: Number(b.h),
  };
}

export function regionBoxToMm(box: RegionBox): RegionBoxMm {
  return {
    minXMm: round3(box.x),
    minYMm: round3(box.y),
    maxXMm: round3(box.x + box.w),
    maxYMm: round3(box.y + box.h),
  };
}

export function isValidRegionBox(box: RegionBox): boolean {
  return (
    Number.isFinite(box.x) &&
    Number.isFinite(box.y) &&
    Number.isFinite(box.w) &&
    Number.isFinite(box.h) &&
    box.w > GEOM_EPS &&
    box.h > GEOM_EPS
  );
}

/** 严格正面积相交判定（允许紧邻贴边共享边界线，禁止任何内部区域重叠）。 */
export function regionBoxesOverlap(a: RegionBox, b: RegionBox): boolean {
  const overlapX = a.x < b.x + b.w - GEOM_EPS && b.x < a.x + a.w - GEOM_EPS;
  const overlapY = a.y < b.y + b.h - GEOM_EPS && b.y < a.y + a.h - GEOM_EPS;
  return overlapX && overlapY;
}

export function isBoxContainedWithin(inner: RegionBox, outer: RegionBox): boolean {
  return (
    inner.x >= outer.x - GEOM_EPS &&
    inner.y >= outer.y - GEOM_EPS &&
    inner.x + inner.w <= outer.x + outer.w + GEOM_EPS &&
    inner.y + inner.h <= outer.y + outer.h + GEOM_EPS
  );
}

export function normalizeRef(ref: string): string {
  return String(ref ?? '').trim().toUpperCase();
}

/**
 * Authoritative lossless normalization from either Macro `ModuleWorkOrder` or legacy Gate `ModuleWorkOrder`
 * into a unified `NormalizedGateWorkOrder` (P0-05).
 */
export function normalizeToGateWorkOrder(order: ModuleWorkOrder): NormalizedGateWorkOrder {
  const moduleId = String(order?.moduleId ?? '').trim();
  const rawType = String(order?.subType ?? order?.archetype ?? 'ic_star').trim() as ModuleSubType;
  const subType: ModuleSubType = VALID_SUBTYPES.has(rawType) ? rawType : 'ic_star';
  const box = normalizeRegionBox(order?.regionBox);
  const boxMm = regionBoxToMm(box);

  const refs = Array.isArray(order?.refs) ? order.refs.map(normalizeRef).filter(Boolean) : [];
  const dnpRefs = Array.isArray(order?.dnpRefs) ? order.dnpRefs.map(normalizeRef).filter(Boolean) : [];

  const boundaryPorts: BoundaryPortSpec[] = [];
  const macroBoundaryPorts: MacroBoundaryPortSpec[] = [];
  for (const rawPort of order?.boundaryPorts ?? []) {
    if (!rawPort || typeof rawPort !== 'object') continue;
    if ('net' in rawPort && typeof rawPort.net === 'string') {
      const mp = rawPort as MacroBoundaryPortSpec;
      const net = mp.net.trim();
      if (!net) continue;
      const side = EDGE_TO_SIDE[mp.edge] ?? 'north';
      const dir: BoundaryPortSpec['direction'] =
        mp.signalClass === 'power_rail' || mp.signalClass === 'power_gnd'
          ? 'power'
          : mp.direction === 'bi'
            ? 'bidir'
            : mp.direction;
      macroBoundaryPorts.push({ ...mp, net });
      boundaryPorts.push({
        side,
        nets: [net],
        direction: dir,
        signalClass: mp.signalClass,
        ...(mp.isolationGroup ? { isolationGroup: mp.isolationGroup } : {}),
        ...(mp.preferredSpanMm ? { preferredSpanMm: [...mp.preferredSpanMm] as [number, number] } : {}),
        ...(mp.impedanceOhm !== undefined ? { impedanceOhm: mp.impedanceOhm } : {}),
        ...(mp.note ? { note: mp.note } : {}),
      });
    } else if ('nets' in rawPort && Array.isArray(rawPort.nets)) {
      const gp = rawPort as BoundaryPortSpec;
      const nets = gp.nets.map((n) => String(n ?? '').trim()).filter(Boolean);
      const edge: BoundaryEdge = SIDE_TO_EDGE[gp.side] ?? 'N';
      boundaryPorts.push({ ...gp, nets });
      const dir: MacroBoundaryPortSpec['direction'] =
        gp.direction === 'in' || gp.direction === 'out' ? gp.direction : 'bi';
      const sigClass: WorkOrderSignalClass =
        gp.signalClass ?? (gp.direction === 'power' ? 'power_rail' : 'misc');
      for (const net of nets) {
        macroBoundaryPorts.push({
          net,
          edge,
          direction: dir,
          signalClass: sigClass,
          ...(gp.isolationGroup ? { isolationGroup: gp.isolationGroup } : {}),
          ...(gp.preferredSpanMm ? { preferredSpanMm: [...gp.preferredSpanMm] as [number, number] } : {}),
          ...(gp.impedanceOhm !== undefined ? { impedanceOhm: gp.impedanceOhm } : {}),
          ...(gp.note ? { note: gp.note } : {}),
        });
      }
    }
  }

  const subUnits: ModuleSubUnitSpec[] = [];
  const macroSubUnits: MacroModuleSubUnitSpec[] = [];
  for (const rawSu of order?.subUnits ?? []) {
    if (!rawSu || typeof rawSu !== 'object') continue;
    const isMacroSu = 'unitId' in rawSu || 'archetype' in rawSu;
    const id = String(isMacroSu ? (rawSu as MacroModuleSubUnitSpec).unitId : (rawSu as ModuleSubUnitSpec).id ?? '').trim();
    const kindRaw = String(
      isMacroSu ? (rawSu as MacroModuleSubUnitSpec).archetype : (rawSu as ModuleSubUnitSpec).kind ?? 'ic_star',
    ).trim() as ModuleSubType;
    const kind: ModuleSubType = VALID_SUBTYPES.has(kindRaw) ? kindRaw : 'ic_star';
    const suRefs = Array.isArray(rawSu.refs) ? rawSu.refs.map(normalizeRef).filter(Boolean) : [];
    const suName = 'name' in rawSu && typeof rawSu.name === 'string' ? rawSu.name : undefined;
    const suRole = 'role' in rawSu && typeof rawSu.role === 'string' ? (rawSu.role as ModuleSubUnitRole) : undefined;
    const anchorRefs = 'anchorRefs' in rawSu && Array.isArray(rawSu.anchorRefs) ? rawSu.anchorRefs.map(normalizeRef).filter(Boolean) : undefined;
    const boundaryPortNets = 'boundaryPortNets' in rawSu && Array.isArray(rawSu.boundaryPortNets) ? rawSu.boundaryPortNets.map(String) : undefined;
    const notes = 'notes' in rawSu && typeof rawSu.notes === 'string' ? rawSu.notes : undefined;

    subUnits.push({
      id,
      kind,
      refs: suRefs,
      ...(suName ? { name: suName } : {}),
      ...(suRole ? { role: suRole } : {}),
      ...(anchorRefs ? { anchorRefs } : {}),
      ...(boundaryPortNets ? { boundaryPortNets } : {}),
      ...(notes ? { notes } : {}),
    });
    macroSubUnits.push({
      unitId: id,
      archetype: kind,
      refs: suRefs,
      ...(suName ? { name: suName } : {}),
      ...(suRole ? { role: suRole } : {}),
      ...(anchorRefs ? { anchorRefs } : {}),
      ...(boundaryPortNets ? { boundaryPortNets } : {}),
      ...(notes ? { notes } : {}),
    });
  }

  const layoutGuidelines: LayoutGuidelineRef[] = Array.isArray(order?.layoutGuidelines)
    ? order.layoutGuidelines
        .map((g, idx) => normalizeLayoutGuidelineRef(g, idx, 'layout'))
        .filter((g): g is LayoutGuidelineRef => g !== null)
    : [];

  const lessonIdSet = new Set<string>();
  for (const lid of order?.lessonIds ?? []) {
    const s = String(lid ?? '').trim();
    if (s) lessonIdSet.add(s);
  }
  for (const g of layoutGuidelines) {
    lessonIdSet.add(g.lessonId);
  }

  return {
    moduleId,
    ...(order?.title ? { title: order.title } : order?.name ? { title: order.name } : {}),
    ...(order?.name ? { name: order.name } : order?.title ? { name: order.title } : {}),
    subType,
    archetype: subType,
    refs,
    dnpRefs,
    regionBox: box,
    regionBoxMm: boxMm,
    boundaryPorts,
    macroBoundaryPorts,
    subUnits,
    macroSubUnits,
    lessonIds: Array.from(lessonIdSet),
    layoutGuidelines,
    ...(typeof order?.rfKeepout === 'boolean' ? { rfKeepout: order.rfKeepout } : {}),
    ...(typeof order?.isolationDomain === 'string' ? { isolationDomain: order.isolationDomain } : {}),
    ...(Array.isArray(order?.powerDomains) ? { powerDomains: order.powerDomains.slice() } : {}),
    ...(typeof order?.minDensityFactor === 'number' ? { minDensityFactor: order.minDensityFactor } : {}),
    ...(typeof order?.notes === 'string' ? { notes: order.notes } : {}),
  };
}

/** Losslessly convert a locked `NormalizedGateWorkOrder` back to Macro `ModuleWorkOrder` for P2 layout dispatch. */
export function toMacroWorkOrder(order: NormalizedGateWorkOrder): MacroModuleWorkOrder {
  return {
    moduleId: order.moduleId,
    ...(order.name ? { name: order.name } : order.title ? { name: order.title } : {}),
    archetype: order.archetype,
    refs: order.refs.slice(),
    dnpRefs: order.dnpRefs.slice(),
    regionBox: { ...order.regionBoxMm },
    boundaryPorts: order.macroBoundaryPorts.map((p) => ({
      ...p,
      ...(p.preferredSpanMm ? { preferredSpanMm: [...p.preferredSpanMm] as [number, number] } : {}),
    })),
    subUnits: order.macroSubUnits.map((su) => ({
      ...su,
      refs: su.refs.slice(),
      ...(su.anchorRefs ? { anchorRefs: su.anchorRefs.slice() } : {}),
      ...(su.boundaryPortNets ? { boundaryPortNets: su.boundaryPortNets.slice() } : {}),
    })),
    layoutGuidelines: order.layoutGuidelines.map((g) => ({ ...g })),
    ...(order.rfKeepout !== undefined ? { rfKeepout: order.rfKeepout } : {}),
    ...(order.isolationDomain !== undefined ? { isolationDomain: order.isolationDomain } : {}),
    ...(order.powerDomains ? { powerDomains: order.powerDomains.slice() } : {}),
    ...(order.minDensityFactor !== undefined ? { minDensityFactor: order.minDensityFactor } : {}),
    ...(order.notes !== undefined ? { notes: order.notes } : {}),
  };
}

/** 校验一组宏观工单是否满足零重复模块、零重复位号、零重叠区域盒的硬约束（统一支持 Macro 与 Gate 工单）。 */
export function validateModuleWorkOrders(workOrders: ModuleWorkOrder[]): {
  ok: boolean;
  conflicts: WorkOrderConflict[];
} {
  const conflicts: WorkOrderConflict[] = [];
  if (!Array.isArray(workOrders) || workOrders.length === 0) {
    conflicts.push({
      kind: 'empty_refs',
      detail: '必须至少登记 1 份互斥局部施工工单 (ModuleWorkOrder)',
      moduleIds: [],
    });
    return { ok: false, conflicts };
  }

  const seenModuleIds = new Set<string>();
  const refOwner = new Map<string, string>();
  const normalizedBoxes: Array<{ moduleId: string; box: RegionBox }> = [];

  for (const rawOrder of workOrders) {
    if (!rawOrder || typeof rawOrder !== 'object') {
      conflicts.push({
        kind: 'duplicate_module_id',
        detail: '工单对象为空或格式非法',
        moduleIds: [],
      });
      continue;
    }
    const id = String(rawOrder.moduleId ?? '').trim();
    if (!id || seenModuleIds.has(id)) {
      conflicts.push({
        kind: 'duplicate_module_id',
        detail: id ? `重复的模块 ID: ${id}` : '模块 ID 不能为空',
        moduleIds: id ? [id] : [],
      });
      continue;
    }
    seenModuleIds.add(id);

    const declaredType = rawOrder.subType ?? rawOrder.archetype;
    if (declaredType !== undefined && !VALID_SUBTYPES.has(declaredType)) {
      conflicts.push({
        kind: 'invalid_subtype',
        detail: `模块 ${id} 的 subType/archetype 非法: ${String(declaredType)}`,
        moduleIds: [id],
      });
    }

    const box = normalizeRegionBox(rawOrder.regionBox);
    if (!isValidRegionBox(box)) {
      conflicts.push({
        kind: 'invalid_region_box',
        detail: `模块 ${id} 的 regionBox 非法（宽/高必须大于 0）`,
        moduleIds: [id],
      });
    } else {
      normalizedBoxes.push({ moduleId: id, box });
    }

    const refs = Array.isArray(rawOrder.refs) ? rawOrder.refs.map(normalizeRef).filter(Boolean) : [];
    const dnpSet = new Set(
      Array.isArray(rawOrder.dnpRefs) ? rawOrder.dnpRefs.map(normalizeRef).filter(Boolean) : [],
    );
    if (refs.length === 0) {
      conflicts.push({
        kind: 'empty_refs',
        detail: `模块 ${id} 的 refs 白名单为空`,
        moduleIds: [id],
      });
      continue;
    }

    const localSeen = new Set<string>();
    for (const ref of refs) {
      if (dnpSet.has(ref)) {
        conflicts.push({
          kind: 'dnp_ref_conflict',
          detail: `模块 ${id} 的活跃位号 ${ref} 同时被列为 dnpRefs`,
          moduleIds: [id],
          ref,
        });
      }
      if (localSeen.has(ref)) {
        conflicts.push({
          kind: 'duplicate_ref',
          detail: `模块 ${id} 内部出现重复位号 ${ref}`,
          moduleIds: [id],
          ref,
        });
        continue;
      }
      localSeen.add(ref);
      const prevOwner = refOwner.get(ref);
      if (prevOwner && prevOwner !== id) {
        conflicts.push({
          kind: 'duplicate_ref',
          detail: `位号 ${ref} 同时归属模块 ${prevOwner} 与 ${id}（违反互斥白名单铁律）`,
          moduleIds: [prevOwner, id],
          ref,
        });
      } else {
        refOwner.set(ref, id);
      }
    }

    if (Array.isArray(rawOrder.subUnits)) {
      for (const su of rawOrder.subUnits) {
        const suId = String(('unitId' in su ? su.unitId : su.id) ?? '').trim() || '(unnamed)';
        for (const r of su.refs ?? []) {
          const norm = normalizeRef(r);
          if (norm && !localSeen.has(norm)) {
            conflicts.push({
              kind: 'subunit_ref_out_of_scope',
              detail: `模块 ${id} 子工种 ${suId} 的位号 ${norm} 不在该模块 refs 白名单中`,
              moduleIds: [id],
              ref: norm,
            });
          }
        }
      }
    }
  }

  for (let i = 0; i < normalizedBoxes.length; i++) {
    for (let j = i + 1; j < normalizedBoxes.length; j++) {
      const a = normalizedBoxes[i];
      const b = normalizedBoxes[j];
      if (regionBoxesOverlap(a.box, b.box)) {
        conflicts.push({
          kind: 'overlapping_region',
          detail: `模块 ${a.moduleId} 与 ${b.moduleId} 的物理保护疆界 regionBox 发生重叠`,
          moduleIds: [a.moduleId, b.moduleId],
        });
      }
    }
  }

  return { ok: conflicts.length === 0, conflicts };
}

// ============================================================================
// V2 Security Hardening Helpers (V2-P0-02 / V2-P0-03 / V2-P0-04 / V2-P0-05)
// ============================================================================

const BOARD_INVALIDATION_BUS_SYM = Symbol.for('eda-pi.pcbGate.boardInvalidationListeners');
const globalBusHolder = globalThis as Record<symbol, Set<BoardInvalidationListener> | undefined>;
const boardInvalidationListeners: Set<BoardInvalidationListener> =
  globalBusHolder[BOARD_INVALIDATION_BUS_SYM] ??
  (globalBusHolder[BOARD_INVALIDATION_BUS_SYM] = new Set<BoardInvalidationListener>());

/** Registers a listener invoked immediately when any board partition resets or changes boardRevision. */
export function registerBoardInvalidationListener(listener: BoardInvalidationListener): () => void {
  boardInvalidationListeners.add(listener);
  return () => {
    boardInvalidationListeners.delete(listener);
  };
}

export function notifyBoardInvalidated(partitionKey: string, reason: BoardInvalidationReason): void {
  for (const listener of boardInvalidationListeners) {
    try {
      listener(partitionKey, reason);
    } catch {
      /* listener isolation */
    }
  }
}

export interface SceneTargetLike {
  project?: string;
  pcb?: string;
  tab?: string;
  projectUuid?: string;
  pcbUuid?: string;
}

export interface SceneIdentityCheckResult {
  ok: boolean;
  code?: 'scene_identity_mismatch' | 'missing_scene_target';
  error?: string;
  sceneProjectUuid?: string;
  scenePcbUuid?: string;
}

export function pickNonEmptyStr(...vals: unknown[]): string | undefined {
  for (const v of vals) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return undefined;
}

/**
 * V2-P0-02: Verifies that `scene.target.{project/projectUuid, pcb/pcbUuid}` strictly matches
 * the targeted board partition identity (prevents cross-board proj-B/pcb-B payloads completing proj-A).
 */
export function isPcbUuidSuffixAlias(a?: string | null, b?: string | null): boolean {
  const x = String(a ?? '').trim().toLowerCase();
  const y = String(b ?? '').trim().toLowerCase();
  if (!x || !y) return false;
  if (x === y) return true;
  // Strictly tolerate ONLY the legacy 8-hex-char `.slice(-8)` display pcb_id vs full (>=12 hex/uuid) pcbUuid.
  const isHexLike = (s: string) => /^[0-9a-f-]+$/i.test(s);
  if (x.length === 8 && y.length >= 12 && isHexLike(x) && isHexLike(y) && y.endsWith(x)) return true;
  if (y.length === 8 && x.length >= 12 && isHexLike(x) && isHexLike(y) && x.endsWith(y)) return true;
  return false;
}

export function validateSceneMatchesIdentity(
  scene: { target?: SceneTargetLike } | null | undefined,
  identity: PcbBoardIdentity | null | undefined,
): SceneIdentityCheckResult {
  const idProject = pickNonEmptyStr(identity?.projectUuid);
  const idPcb = pickNonEmptyStr(identity?.pcbUuid);
  const target = scene?.target;

  const rawProjA = pickNonEmptyStr(target?.project);
  const rawProjB = pickNonEmptyStr(target?.projectUuid);
  if (rawProjA && rawProjB && rawProjA !== rawProjB) {
    return {
      ok: false,
      code: 'scene_identity_mismatch',
      error: `scene_identity_mismatch: scene.target.project (${rawProjA}) 与 scene.target.projectUuid (${rawProjB}) 不一致`,
    };
  }
  const rawPcbA = pickNonEmptyStr(target?.pcb);
  const rawPcbB = pickNonEmptyStr(target?.pcbUuid);
  if (rawPcbA && rawPcbB && rawPcbA !== rawPcbB) {
    return {
      ok: false,
      code: 'scene_identity_mismatch',
      error: `scene_identity_mismatch: scene.target.pcb (${rawPcbA}) 与 scene.target.pcbUuid (${rawPcbB}) 不一致`,
    };
  }

  const sceneProjectUuid = rawProjB ?? rawProjA;
  const scenePcbUuid = rawPcbB ?? rawPcbA;

  if ((idProject || idPcb) && !target) {
    return {
      ok: false,
      code: 'missing_scene_target',
      error: `scene_identity_mismatch: 缺少 scene.target（分片要求 projectUuid=${idProject ?? '*'}, pcbUuid=${idPcb ?? '*'}）`,
    };
  }
  if (idProject && sceneProjectUuid !== idProject) {
    return {
      ok: false,
      code: 'scene_identity_mismatch',
      sceneProjectUuid,
      scenePcbUuid,
      error: `scene_identity_mismatch: 跨板场景拦截！scene.target.project=${sceneProjectUuid ?? '(missing)'} 与分片 projectUuid=${idProject} 不一致`,
    };
  }
  if (idPcb && (!scenePcbUuid || !isPcbUuidSuffixAlias(scenePcbUuid, idPcb))) {
    return {
      ok: false,
      code: 'scene_identity_mismatch',
      sceneProjectUuid,
      scenePcbUuid,
      error: `scene_identity_mismatch: 跨板场景拦截！scene.target.pcb=${scenePcbUuid ?? '(missing)'} 与分片 pcbUuid=${idPcb} 不一致`,
    };
  }
  return { ok: true, sceneProjectUuid, scenePcbUuid };
}

/** Deterministic canonical JSON hash (SHA-256) of a single normalized ModuleWorkOrder. */
export function computeCanonicalWorkOrderHash(order: ModuleWorkOrder): string {
  const n = normalizeToGateWorkOrder(order);
  const canonical = {
    moduleId: n.moduleId,
    archetype: n.archetype,
    refs: [...n.refs].sort(),
    dnpRefs: [...n.dnpRefs].sort(),
    regionBoxMm: {
      minXMm: round3(n.regionBoxMm.minXMm),
      minYMm: round3(n.regionBoxMm.minYMm),
      maxXMm: round3(n.regionBoxMm.maxXMm),
      maxYMm: round3(n.regionBoxMm.maxYMm),
    },
    boundaryPorts: n.macroBoundaryPorts
      .map((p) => ({
        net: String(p.net ?? '').trim().toUpperCase(),
        edge: p.edge,
        direction: p.direction,
        signalClass: p.signalClass,
        isolationGroup: p.isolationGroup ?? null,
        preferredSpanMm: p.preferredSpanMm ? [round3(p.preferredSpanMm[0]), round3(p.preferredSpanMm[1])] : null,
        impedanceOhm: p.impedanceOhm ?? null,
      }))
      .sort((a, b) => `${a.net}|${a.edge}|${a.direction}`.localeCompare(`${b.net}|${b.edge}|${b.direction}`)),
    subUnits: n.macroSubUnits
      .map((su) => ({
        unitId: su.unitId,
        archetype: su.archetype,
        role: su.role ?? null,
        refs: [...su.refs].map(normalizeRef).filter(Boolean).sort(),
        anchorRefs: [...(su.anchorRefs ?? [])].map(normalizeRef).filter(Boolean).sort(),
        boundaryPortNets: [...(su.boundaryPortNets ?? [])].map((x) => String(x).trim().toUpperCase()).filter(Boolean).sort(),
      }))
      .sort((a, b) => a.unitId.localeCompare(b.unitId)),
    rfKeepout: n.rfKeepout ?? null,
    isolationDomain: n.isolationDomain ?? null,
    powerDomains: n.powerDomains ? [...n.powerDomains].sort() : null,
    minDensityFactor: n.minDensityFactor ?? null,
  };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/** Order-independent canonical SHA-256 digest of a full ModuleWorkOrder[] partition set. */
export function computeWorkOrdersSetHash(orders: ReadonlyArray<ModuleWorkOrder>): string {
  const entries = orders
    .map((o) => {
      const n = normalizeToGateWorkOrder(o);
      return { moduleId: n.moduleId, hash: computeCanonicalWorkOrderHash(n) };
    })
    .sort((a, b) => a.moduleId.localeCompare(b.moduleId) || a.hash.localeCompare(b.hash));
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}

/**
 * V2-P0-02: Unified parser & cross-checker for boardRevision across top-level body,
 * nested identity/gateIdentity, payload, and argument identity. Rejects any disagreement immediately.
 */
export function resolveAndVerifyBoardRevisionInput(sources: {
  top?: unknown;
  identity?: unknown;
  gateIdentity?: unknown;
  payload?: unknown;
  argIdentity?: PcbBoardIdentity;
}): { ok: true; boardRevision?: string } | { ok: false; code: 'board_revision_mismatch'; error: string } {
  const pairs: Array<{ label: string; raw: unknown }> = [
    { label: 'boardRevision', raw: sources.top },
    { label: 'identity.boardRevision', raw: sources.identity },
    { label: 'gateIdentity.boardRevision', raw: sources.gateIdentity },
    { label: 'payload.boardRevision', raw: sources.payload },
    { label: 'argIdentity.boardRevision', raw: sources.argIdentity?.boardRevision },
  ];
  let agreed: string | undefined;
  let agreedLabel = '';
  for (const { label, raw } of pairs) {
    if (raw === undefined || raw === null) continue;
    if (typeof raw !== 'string') {
      return {
        ok: false,
        code: 'board_revision_mismatch',
        error: `board_revision_mismatch: ${label} 必须为字符串，实际收到 ${typeof raw}`,
      };
    }
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (agreed === undefined) {
      agreed = trimmed;
      agreedLabel = label;
    } else if (agreed !== trimmed) {
      return {
        ok: false,
        code: 'board_revision_mismatch',
        error: `board_revision_mismatch: 请求内版本冲突 (${agreedLabel}=${agreed} != ${label}=${trimmed})，拒绝执行`,
      };
    }
  }
  return { ok: true, ...(agreed ? { boardRevision: agreed } : {}) };
}

export function validateDispatchEpochInput(
  rawEpoch: unknown,
  currentEpoch: number,
  moduleId: string,
  requireExplicit = false,
): { ok: true } | { ok: false; code: 'dispatch_epoch_mismatch'; error: string } {
  if (rawEpoch === undefined) {
    if (requireExplicit) {
      return {
        ok: false,
        code: 'dispatch_epoch_mismatch',
        error: `dispatch_epoch_mismatch: 严格模式下模块 ${moduleId} 必须显式提供正整数 dispatchEpoch（预期 ${currentEpoch}，实际缺省）`,
      };
    }
    return { ok: true };
  }
  if (typeof rawEpoch !== 'number' || !Number.isFinite(rawEpoch) || !Number.isInteger(rawEpoch) || rawEpoch < 1) {
    return {
      ok: false,
      code: 'dispatch_epoch_mismatch',
      error: `dispatch_epoch_mismatch: 模块 ${moduleId} 的 dispatchEpoch 必须为正整数（预期 ${currentEpoch}，收到 ${JSON.stringify(rawEpoch)}）`,
    };
  }
  if (rawEpoch !== currentEpoch) {
    return {
      ok: false,
      code: 'dispatch_epoch_mismatch',
      error: `dispatch_epoch_mismatch: 模块 ${moduleId} 作业代次过期（预期 ${currentEpoch}，收到 ${rawEpoch}），拒绝过期回写`,
    };
  }
  return { ok: true };
}

export function parseStructuredArtifactText(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return null;
    } catch {
      /* fall through to YAML */
    }
  }
  try {
    const parsed = parseYaml(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

export function readNonEmptyArtifactFile(
  rawPath: string,
  workspacePath: string | undefined,
  artifactLabel: string,
): { ok: true; resolvedPath: string; sizeBytes: number; content: string } | { ok: false; code: string; error: string } {
  const trimmed = String(rawPath ?? '').trim();
  if (!trimmed) {
    return { ok: false, code: 'missing_artifact_file', error: `${artifactLabel}路径不能为空` };
  }
  const resolved = path.isAbsolute(trimmed)
    ? trimmed
    : workspacePath && workspacePath.trim()
      ? path.resolve(workspacePath.trim(), trimmed)
      : path.resolve(trimmed);
  let st: fs.Stats;
  try {
    st = fs.statSync(resolved);
  } catch {
    return {
      ok: false,
      code: 'missing_artifact_file',
      error: `${artifactLabel}文件不存在或不可读: ${trimmed}`,
    };
  }
  if (!st.isFile() || st.size <= 0) {
    return {
      ok: false,
      code: 'empty_artifact_file',
      error: `${artifactLabel}文件为空或不是普通文件: ${trimmed}`,
    };
  }
  let content = '';
  try {
    content = fs.readFileSync(resolved, 'utf8');
  } catch {
    return {
      ok: false,
      code: 'missing_artifact_file',
      error: `${artifactLabel}文件读取失败: ${trimmed}`,
    };
  }
  if (!content.trim()) {
    return {
      ok: false,
      code: 'empty_artifact_file',
      error: `${artifactLabel}文件内容为空白: ${trimmed}`,
    };
  }
  return { ok: true, resolvedPath: resolved, sizeBytes: st.size, content };
}

function hasNonEmptyBusinessValue(v: unknown): boolean {
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === 'string') return v.trim().length > 0;
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0;
  if (v && typeof v === 'object') return Object.keys(v as Record<string, unknown>).length > 0;
  return false;
}

export function validateModuleDigestObject(
  obj: Record<string, unknown>,
  expectedModuleId: string,
  expectedBoardRevision: string | null,
  expectedDispatchEpoch: number,
  artifactLabel: string,
): { ok: true } | { ok: false; code: string; error: string } {
  const modId = pickNonEmptyStr(obj.moduleId, obj.module_id);
  if (!modId) {
    return { ok: false, code: 'invalid_artifact_content', error: `${artifactLabel}缺少必填字段 moduleId` };
  }
  if (modId !== expectedModuleId) {
    return {
      ok: false,
      code: 'invalid_artifact_content',
      error: `${artifactLabel}模块标识不匹配（预期 ${expectedModuleId}，文件声明 ${modId}）`,
    };
  }
  if (expectedBoardRevision) {
    const rev = pickNonEmptyStr(obj.boardRevision, obj.board_revision);
    if (!rev) {
      return {
        ok: false,
        code: 'invalid_artifact_content',
        error: `${artifactLabel}缺少必填字段 boardRevision（预期 ${expectedBoardRevision}）`,
      };
    }
    if (rev !== expectedBoardRevision) {
      return {
        ok: false,
        code: 'board_revision_mismatch',
        error: `board_revision_mismatch: ${artifactLabel}版本不匹配（预期 ${expectedBoardRevision}，文件声明 ${rev}）`,
      };
    }
  }
  const rawEpoch = obj.dispatchEpoch !== undefined ? obj.dispatchEpoch : obj.dispatch_epoch;
  if (typeof rawEpoch !== 'number' || !Number.isFinite(rawEpoch) || !Number.isInteger(rawEpoch) || rawEpoch < 1) {
    return {
      ok: false,
      code: 'invalid_artifact_content',
      error: `${artifactLabel}缺少有效正整数 dispatchEpoch（预期 ${expectedDispatchEpoch}）`,
    };
  }
  if (rawEpoch !== expectedDispatchEpoch) {
    return {
      ok: false,
      code: 'dispatch_epoch_mismatch',
      error: `dispatch_epoch_mismatch: ${artifactLabel}作业代次不匹配（预期 ${expectedDispatchEpoch}，文件声明 ${rawEpoch}）`,
    };
  }
  const hasPayload =
    hasNonEmptyBusinessValue(obj.placedRefs) ||
    hasNonEmptyBusinessValue(obj.placed_refs) ||
    hasNonEmptyBusinessValue(obj.refs) ||
    (Array.isArray(obj.moves) || (typeof obj.moves === 'number' && Number.isFinite(obj.moves) && obj.moves >= 0)) ||
    (typeof obj.appliedMoveCount === 'number' && Number.isInteger(obj.appliedMoveCount) && obj.appliedMoveCount >= 0) ||
    (typeof obj.applied_move_count === 'number' && Number.isInteger(obj.applied_move_count) && obj.applied_move_count >= 0) ||
    (typeof obj.placedCount === 'number' && Number.isInteger(obj.placedCount) && obj.placedCount >= 0) ||
    (typeof obj.placed_count === 'number' && Number.isInteger(obj.placed_count) && obj.placed_count >= 0) ||
    hasNonEmptyBusinessValue(obj.summary) ||
    hasNonEmptyBusinessValue(obj.parts) ||
    hasNonEmptyBusinessValue(obj.components);
  if (!hasPayload) {
    return {
      ok: false,
      code: 'invalid_artifact_content',
      error: `${artifactLabel}缺少有效布局业务字段（如 placedRefs/moves/appliedMoveCount/placedCount/summary）`,
    };
  }
  return { ok: true };
}

export function validateTrunkDigestObject(
  obj: Record<string, unknown>,
  expectedBoardRevision: string | null,
  artifactLabel: string,
): { ok: true } | { ok: false; code: string; error: string } {
  if (expectedBoardRevision) {
    const rev = pickNonEmptyStr(obj.boardRevision, obj.board_revision);
    if (!rev) {
      return {
        ok: false,
        code: 'invalid_artifact_content',
        error: `${artifactLabel}缺少必填字段 boardRevision（预期 ${expectedBoardRevision}）`,
      };
    }
    if (rev !== expectedBoardRevision) {
      return {
        ok: false,
        code: 'board_revision_mismatch',
        error: `board_revision_mismatch: ${artifactLabel}版本不匹配（预期 ${expectedBoardRevision}，文件声明 ${rev}）`,
      };
    }
  }
  const hasTrunkPayload =
    hasNonEmptyBusinessValue(obj.trunks) ||
    hasNonEmptyBusinessValue(obj.nets) ||
    hasNonEmptyBusinessValue(obj.routedNets) ||
    hasNonEmptyBusinessValue(obj.routed_nets) ||
    (typeof obj.routedCount === 'number' && Number.isInteger(obj.routedCount) && obj.routedCount >= 0) ||
    (typeof obj.routed_count === 'number' && Number.isInteger(obj.routed_count) && obj.routed_count >= 0) ||
    (typeof obj.trunkCount === 'number' && Number.isInteger(obj.trunkCount) && obj.trunkCount >= 0) ||
    (typeof obj.trunk_count === 'number' && Number.isInteger(obj.trunk_count) && obj.trunk_count >= 0) ||
    hasNonEmptyBusinessValue(obj.summary);
  if (!hasTrunkPayload) {
    return {
      ok: false,
      code: 'invalid_artifact_content',
      error: `${artifactLabel}缺少有效干线结构化字段（如 trunks/nets/routedCount/summary）`,
    };
  }
  return { ok: true };
}

export function validateDrcReportObject(
  obj: Record<string, unknown>,
  expectedBoardRevision: string | null,
  artifactLabel: string,
): { ok: true } | { ok: false; code: string; error: string } {
  if (expectedBoardRevision) {
    const rev = pickNonEmptyStr(obj.boardRevision, obj.board_revision);
    if (!rev) {
      return {
        ok: false,
        code: 'invalid_drc_report_content',
        error: `${artifactLabel}缺少必填字段 boardRevision（预期 ${expectedBoardRevision}）`,
      };
    }
    if (rev !== expectedBoardRevision) {
      return {
        ok: false,
        code: 'board_revision_mismatch',
        error: `board_revision_mismatch: ${artifactLabel}版本不匹配（预期 ${expectedBoardRevision}，报告声明 ${rev}）`,
      };
    }
  }
  const rawRan = obj.officialDrcRan !== undefined ? obj.officialDrcRan : obj.official_drc_ran;
  if (rawRan === false) {
    return {
      ok: false,
      code: 'drc_report_failed_or_mismatch',
      error: `${artifactLabel}明确声明官方 DRC 未运行 (officialDrcRan=false)`,
    };
  }
  const rawPassed = obj.passed;
  const rawOfficialPassed =
    obj.officialDrcPassed !== undefined ? obj.officialDrcPassed : obj.official_drc_passed;
  if (rawPassed === false || rawOfficialPassed === false) {
    return {
      ok: false,
      code: 'drc_report_failed_or_mismatch',
      error: `${artifactLabel}结论未通过 (passed=${JSON.stringify(rawPassed)}, officialDrcPassed=${JSON.stringify(rawOfficialPassed)})`,
    };
  }
  if (rawPassed !== undefined && typeof rawPassed !== 'boolean') {
    return { ok: false, code: 'invalid_drc_report_content', error: `${artifactLabel}字段 passed 必须为布尔值` };
  }
  if (rawOfficialPassed !== undefined && typeof rawOfficialPassed !== 'boolean') {
    return {
      ok: false,
      code: 'invalid_drc_report_content',
      error: `${artifactLabel}字段 officialDrcPassed 必须为布尔值`,
    };
  }
  if (rawPassed !== true && rawOfficialPassed !== true) {
    return {
      ok: false,
      code: 'invalid_drc_report_content',
      error: `${artifactLabel}缺少明确的通过标记 (passed===true 或 officialDrcPassed===true)`,
    };
  }
  const rawErr = obj.errorCount !== undefined ? obj.errorCount : obj.error_count;
  const rawOfficialErr =
    obj.officialDrcErrorCount !== undefined ? obj.officialDrcErrorCount : obj.official_drc_error_count;
  const errFields: Array<{ name: string; val: unknown }> = [];
  if (rawErr !== undefined) errFields.push({ name: 'errorCount', val: rawErr });
  if (rawOfficialErr !== undefined) errFields.push({ name: 'officialDrcErrorCount', val: rawOfficialErr });
  if (errFields.length === 0) {
    return {
      ok: false,
      code: 'invalid_drc_report_content',
      error: `${artifactLabel}缺少明确的错误计数字段 (errorCount===0 或 officialDrcErrorCount===0)`,
    };
  }
  for (const f of errFields) {
    if (typeof f.val !== 'number' || !Number.isFinite(f.val) || !Number.isInteger(f.val) || f.val < 0) {
      return {
        ok: false,
        code: 'invalid_drc_report_content',
        error: `${artifactLabel}字段 ${f.name} 必须为非负整数，实际 ${JSON.stringify(f.val)}`,
      };
    }
    if (f.val > 0) {
      return {
        ok: false,
        code: 'drc_report_failed_or_mismatch',
        error: `${artifactLabel}包含 ${f.val} 项官方 DRC 错误 (${f.name}=${f.val})，与零错误声明矛盾，拒绝放行 PASS`,
      };
    }
  }
  if (Array.isArray(obj.errors) && obj.errors.length > 0) {
    return {
      ok: false,
      code: 'drc_report_failed_or_mismatch',
      error: `${artifactLabel}包含 ${obj.errors.length} 条 DRC 错误记录，拒绝放行 PASS`,
    };
  }
  if (Array.isArray(obj.violations) && obj.violations.length > 0) {
    return {
      ok: false,
      code: 'drc_report_failed_or_mismatch',
      error: `${artifactLabel}包含 ${obj.violations.length} 条 DRC 违规记录，拒绝放行 PASS`,
    };
  }
  return { ok: true };
}
