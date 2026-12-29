import type { EdaBridge } from '../../bridge/edaBridge.js';
import {
  analyzeLayoutCollisions,
  type BBox,
  bboxesOverlap,
  computeSheetSafeAreaLive,
  dirVectorFromRotation,
  normalizeRotation90,
  type Point2D,
  pointOnSegment,
  remapShortFlagRef,
  resolveShortFlagRef,
  roundHalf,
  segmentIntersectsRect,
  segmentsFormUnintendedJunction,
  unregisterShortFlagRef,
} from '../edaGeometry.js';
import { classifyPowerOrGroundNet } from '../schNetClassifier.js';
import {
  clearNetlistCache,
  configureSchematicPageProperties,
  DEFAULT_NEW_PAGE_PROPERTIES,
  ensureOrCreateSchematicPage,
  ensureTargetSchematicPage,
  fetchAllSchematicComponents,
  fetchAllSchematicWires,
  renameSchematicPageVerified,
  type SchematicPagePropertiesInput,
  waitForProjectTreeReady,
  waitForSchematicPageInTree,
} from '../edaInspectService.js';
import { evaluateLiveDraftJudgeFeedback } from '../schNeuralAdvisor.js';
import {
  buildLiveDraftJudgePageInput,
  formatCompactLiveJudgePayload,
  getCachedDraftBlueprint,
  resolveDraftPageCacheKey,
} from './blueprintCache.js';
import {
  collectPageGeometryContext,
  extractRawWireSegments,
  fetchPinsForPrimitive,
  findPlacedPin,
  formatCompactPin,
  lookupPinInMap,
  parsePinRef,
  type PinAlignSpec,
  type PinLocation,
  registerPinsInMap,
  str,
} from './geometryAndDevices.js';
import {
  ensureNameShowingNetPortBindings,
  estimateFlagBBox,
  estimatePortBBox,
  inferPortWireDir,
  netPortDeviceHidesName,
  pruneDeadStubSegmentsFromPolyline,
} from './wireNormalize.js';

// ============================================================================
// 3. eda_sch_edit: Modify (supports pin align, netflag/netport recreate & wire net labels!), delete, or switch/create/rename/delete schematic pages
// ============================================================================

export function inferNetFlagIdentification(raw: Record<string, unknown>, net: string): string {
  const other =
    raw.otherProperty && typeof raw.otherProperty === 'object'
      ? (raw.otherProperty as Record<string, unknown>)
      : {};
  const desc = [
    str((raw.component as Record<string, unknown> | undefined)?.name),
    str((raw.symbol as Record<string, unknown> | undefined)?.name),
    str(raw.name),
    str(other['Description']),
  ]
    .join(' ')
    .toLowerCase();
  if (desc.includes('analogground') || desc.includes('agnd')) return 'AnalogGround';
  if (desc.includes('protectground') || desc.includes('pgnd') || desc.includes('chassis')) {
    return 'ProtectGround';
  }
  if (desc.includes('ground') || desc.includes('gnd')) return 'Ground';
  if (desc.includes('power') || desc.includes('vcc')) return 'Power';
  const upper = net.trim().toUpperCase();
  if (/^AGND|GNDA/.test(upper)) return 'AnalogGround';
  if (/^PGND|GNDP|CHASSIS|PE$/.test(upper)) return 'ProtectGround';
  if (/GND|VSS|COM$/.test(upper)) return 'Ground';
  return 'Power';
}

export function inferNetPortDirection(raw: Record<string, unknown>): 'IN' | 'OUT' | 'BI' {
  const other =
    raw.otherProperty && typeof raw.otherProperty === 'object'
      ? (raw.otherProperty as Record<string, unknown>)
      : {};
  const desc = [
    str((raw.component as Record<string, unknown> | undefined)?.name),
    str((raw.symbol as Record<string, unknown> | undefined)?.name),
    str(raw.name),
    str(other['Description']),
  ]
    .join(' ')
    .toUpperCase();
  if (/\bOUT\b|NETPORT[-_ ]?OUT/.test(desc)) return 'OUT';
  if (/\bIN\b|NETPORT[-_ ]?IN/.test(desc)) return 'IN';
  return 'BI';
}

/**
 * EasyEDA Pro's `sch_PrimitiveComponent.modify()` strictly rejects `netflag` and `netport`
 * primitives ("仅当器件类型为元件时允许使用该函数进行修改").
 * Safely move/rotate/rename a netflag or netport by creating the replacement first, then deleting the old primitive.
 */
export async function moveOrModifyNetFlagOrPort(
  bridge: EdaBridge,
  raw: Record<string, unknown>,
  patch: { x?: number; y?: number; rotation?: number; mirror?: boolean; net?: string; newDesignator?: string },
  opts: { skipPortBindingEnsure?: boolean; skipDeleteOld?: boolean } = {},
): Promise<{
  ok: boolean;
  oldPrimitiveId: string;
  newPrimitiveId: string;
  x: number;
  y: number;
  rotation: number;
  net: string;
  ref?: string;
  oldDeleted?: boolean;
  error?: string;
  warning?: string;
}> {
  const oldPid = str(raw.primitiveId);
  const compType = str(raw.componentType).toLowerCase();
  const nx = roundHalf(typeof patch.x === 'number' ? patch.x : Number(raw.x ?? 0));
  const ny = roundHalf(typeof patch.y === 'number' ? patch.y : Number(raw.y ?? 0));
  const desiredRot = normalizeRotation90(
    typeof patch.rotation === 'number' ? patch.rotation : Number(raw.rotation ?? 0),
  );
  const mirror = typeof patch.mirror === 'boolean' ? patch.mirror : Boolean(raw.mirror);
  const net = (patch.net?.trim() || str(raw.net) || str(raw.name)).trim();
  const isShortSym = compType === 'short_symbol';
  if (!oldPid || (!isShortSym && !net)) {
    return {
      ok: false,
      oldPrimitiveId: oldPid,
      newPrimitiveId: '',
      x: nx,
      y: ny,
      rotation: desiredRot,
      net,
      error: '缺少 primitiveId 或网络名，无法重建旗标/端口',
    };
  }

  // EasyEDA Pro createNetFlag / createNetPort / createShortCircuitFlag take CLOCKWISE degrees (90 <-> 270 inverted vs stored CCW)
  const edaCreateRot = normalizeRotation90((360 - desiredRot) % 360);
  let createdRes: Record<string, unknown> | undefined;
  let bindingWarning: string | undefined;
  try {
    if (isShortSym) {
      createdRes = (await bridge.callEda(
        'sch_PrimitiveComponent.createShortCircuitFlag',
        [nx, ny, edaCreateRot, mirror],
        12000,
      )) as Record<string, unknown> | undefined;
    } else if (compType === 'netport') {
      const dir = inferNetPortDirection(raw);
      if (dir !== 'IN' && !opts.skipPortBindingEnsure) {
        // Recreating a port would otherwise fall back to EDA's name-hiding default device.
        const ensured = await ensureNameShowingNetPortBindings(bridge, [dir]);
        bindingWarning = ensured.warnings[0];
      }
      createdRes = (await bridge.callEda(
        'sch_PrimitiveComponent.createNetPort',
        [dir, net, nx, ny, edaCreateRot, mirror],
        8000,
      )) as Record<string, unknown> | undefined;
    } else {
      const ident = inferNetFlagIdentification(raw, net);
      createdRes = (await bridge.callEda(
        'sch_PrimitiveComponent.createNetFlag',
        [ident, net, nx, ny, edaCreateRot, mirror],
        8000,
      )) as Record<string, unknown> | undefined;
    }
  } catch (err) {
    return {
      ok: false,
      oldPrimitiveId: oldPid,
      newPrimitiveId: '',
      x: nx,
      y: ny,
      rotation: desiredRot,
      net,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const newPid = str(createdRes?.primitiveId);
  if (!newPid) {
    return {
      ok: false,
      oldPrimitiveId: oldPid,
      newPrimitiveId: '',
      x: nx,
      y: ny,
      rotation: desiredRot,
      net,
      error: `${compType} 重建未返回 primitiveId`,
    };
  }

  let oldDeleted = false;
  if (!opts.skipDeleteOld) {
    try {
      const delRes = await bridge.callEda('sch_PrimitiveComponent.delete', [[oldPid]], 8000);
      if (delRes === false) {
        throw new Error('sch_PrimitiveComponent.delete 返回 false');
      }
      oldDeleted = true;
    } catch (err) {
      // Roll back newly created duplicate if deleting old failed
      await bridge.callEda('sch_PrimitiveComponent.delete', [[newPid]], 6000).catch(() => {});
      return {
        ok: false,
        oldPrimitiveId: oldPid,
        newPrimitiveId: '',
        x: nx,
        y: ny,
        rotation: desiredRot,
        net,
        oldDeleted: false,
        error: `删除旧 ${compType}(${oldPid}) 失败: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  const remappedRef = isShortSym ? remapShortFlagRef(oldPid, newPid, patch.newDesignator) : undefined;
  return {
    ok: true,
    oldPrimitiveId: oldPid,
    newPrimitiveId: newPid,
    x: nx,
    y: ny,
    rotation: desiredRot,
    net,
    oldDeleted,
    ...(remappedRef ? { ref: remappedRef } : {}),
    ...(bindingWarning ? { warning: bindingWarning } : {}),
  };
}

export interface EditSchematicInput {
  role?: string;
  action:
    | 'modify'
    | 'delete'
    | 'switch_page'
    | 'create_page'
    | 'rename_page'
    | 'delete_page'
    | 'update_page';
  target_page?: string;
  /** When action='modify' moves/rotates already-wired components, auto-delete orphaned old wires & flags/ports attached to their old pin positions (default: true). */
  cleanup_wires?: boolean;
  /** When action='delete' deletes components/flags/ports, also cascade-delete their exclusive wires/stubs & orphaned flags/ports (default: true). */
  cascade_exclusive?: boolean;
  updates?: Array<{
    designator?: string;
    primitive_id?: string;
    new_designator?: string;
    x?: number;
    y?: number;
    align?: PinAlignSpec;
    rotation?: number;
    mirror?: boolean;
    value?: string;
    net?: string;
    dnp?: boolean;
    add_into_pcb?: boolean;
  }>;
  wire_updates?: Array<{
    wire_id: string;
    net?: string;
    line?: number[] | number[][];
  }>;
  text_updates?: Array<{
    text_id: string;
    x?: number;
    y?: number;
    content?: string;
    rotation?: number;
    color?: string;
    font_size?: number;
    bold?: boolean;
  }>;
  designators?: string[];
  primitive_ids?: string[];
  wire_ids?: string[];
  text_ids?: string[];
  rect_ids?: string[];
  page_name?: string;
  new_page_name?: string;
  page_properties?: SchematicPagePropertiesInput;
  force?: boolean;
  /** Optional toggle for live post-edit `Draft-Judge` micro-critic when wires remain intact (default: true) */
  use_draft_judge?: boolean;
}

export async function editSchematicPrimitives(
  bridge: EdaBridge,
  input: EditSchematicInput,
) {
  if (input.action === 'switch_page') {
    const target = input.page_name || input.target_page;
    if (!target) return { ok: false, error: 'switch_page 必须提供 page_name 或 target_page' };
    return ensureTargetSchematicPage(bridge, target);
  }

  if (input.action === 'update_page') {
    const target = (input.target_page || input.page_name || '').trim() || undefined;
    const configured = await configureSchematicPageProperties(
      bridge,
      target,
      input.page_properties ?? {},
    );
    if (!configured.ok) {
      return {
        ok: false,
        action: 'update_page',
        ...(configured.page_uuid ? { page_uuid: configured.page_uuid } : {}),
        ...(configured.page_name ? { page_name: configured.page_name } : {}),
        error: configured.error ?? '修改图页属性失败',
      };
    }
    return {
      ok: true,
      action: 'update_page',
      ...(configured.page_uuid ? { page_uuid: configured.page_uuid } : {}),
      ...(configured.page_name ? { page_name: configured.page_name } : {}),
      applied_keys: configured.applied_keys,
      ...(configured.page_size ? { page_size: configured.page_size } : {}),
      ...(configured.width !== undefined ? { width: configured.width } : {}),
      ...(configured.height !== undefined ? { height: configured.height } : {}),
      ...(configured.show_title_block !== undefined
        ? { show_title_block: configured.show_title_block }
        : {}),
      ...(configured.show_border !== undefined ? { show_border: configured.show_border } : {}),
      ...(configured.canvas ? { canvas: configured.canvas } : {}),
      ...(configured.warning ? { warning: configured.warning } : {}),
    };
  }

  if (input.action === 'create_page') {
    if (input.page_name?.trim()) {
      const provisioned = await ensureOrCreateSchematicPage(
        bridge,
        input.page_name.trim(),
        input.page_properties,
      );
      if (!provisioned.ok) {
        return {
          ok: false,
          action: 'create_page',
          ...(provisioned.pageUuid ? { page_uuid: provisioned.pageUuid } : {}),
          error: provisioned.error ?? `创建并命名原理图页 "${input.page_name.trim()}" 失败`,
        };
      }
      return {
        ok: true,
        action: 'create_page',
        page_uuid: provisioned.pageUuid,
        page_name: provisioned.pageName,
        ...(provisioned.action ? { provisioned_action: provisioned.action } : {}),
        ...(provisioned.pageConfig ? { page_config: provisioned.pageConfig } : {}),
        ...(provisioned.renameWarning ? { warning: provisioned.renameWarning } : {}),
      };
    }

    const cur = (await bridge.callEda('dmt_Schematic.getCurrentSchematicPageInfo', [], 6000)) as
      | Record<string, unknown>
      | undefined;
    let schematicUuid = str(cur?.parentSchematicUuid);
    if (!schematicUuid) {
      const all = (await bridge.callEda('dmt_Schematic.getAllSchematicsInfo', [], 6000)) as
        | Array<Record<string, unknown>>
        | undefined;
      schematicUuid = str(all?.[0]?.uuid);
    }
    if (!schematicUuid) {
      return { ok: false, error: '未找到所属原理图（Schematic），无法新建原理图页' };
    }
    const newPageUuid = str(
      await bridge.callEda('dmt_Schematic.createSchematicPage', [schematicUuid], 10000),
    );
    if (!newPageUuid) {
      return { ok: false, error: 'dmt_Schematic.createSchematicPage 未返回新页 UUID' };
    }
    const settled = await waitForSchematicPageInTree(bridge, newPageUuid, 3500);
    await bridge.callEda('dmt_EditorControl.openDocument', [newPageUuid], 10000).catch(() => {});
    await bridge
      .callEda('dmt_EditorControl.waitForDocumentReady', [newPageUuid, 8000], 9000)
      .catch(() => {});
    const defaultProps: SchematicPagePropertiesInput = {
      ...DEFAULT_NEW_PAGE_PROPERTIES,
      ...(input.page_properties ?? {}),
    };
    let pageConfig:
      | {
          applied: boolean;
          page_size?: string;
          width?: number;
          height?: number;
          show_title_block?: boolean;
          warning?: string;
        }
      | undefined;
    try {
      const cfg = await configureSchematicPageProperties(bridge, newPageUuid, defaultProps, {
        skipPageSwitch: true,
      });
      pageConfig = cfg.ok
        ? {
            applied: true,
            ...(cfg.page_size ? { page_size: cfg.page_size } : {}),
            ...(cfg.width !== undefined ? { width: cfg.width } : {}),
            ...(cfg.height !== undefined ? { height: cfg.height } : {}),
            ...(cfg.show_title_block !== undefined ? { show_title_block: cfg.show_title_block } : {}),
            ...(cfg.warning ? { warning: cfg.warning } : {}),
          }
        : { applied: false, warning: cfg.error };
    } catch (err) {
      pageConfig = { applied: false, warning: err instanceof Error ? err.message : String(err) };
    }
    clearNetlistCache();
    return {
      ok: true,
      action: 'create_page',
      page_uuid: newPageUuid,
      ...(settled.name ? { page_name: settled.name } : {}),
      ...(pageConfig ? { page_config: pageConfig } : {}),
    };
  }

  if (input.action === 'rename_page') {
    const newName = (input.new_page_name || input.page_name || '').trim();
    if (!newName) return { ok: false, error: 'rename_page 必须提供 new_page_name（或 page_name）' };
    const allPages = (await bridge.callEda('dmt_Schematic.getAllSchematicPagesInfo', [], 6000)) as
      | Array<Record<string, unknown>>
      | undefined;
    const pages = Array.isArray(allPages) ? allPages : [];
    let targetInfo: Record<string, unknown> | undefined;
    const targetName = (
      input.target_page ||
      (input.new_page_name?.trim() ? input.page_name : '') ||
      ''
    ).trim();
    if (targetName) {
      targetInfo = pages.find(
        (p) =>
          str(p.uuid) === targetName ||
          str(p.name).toLowerCase() === targetName.toLowerCase(),
      );
      if (!targetInfo) {
        return { ok: false, error: `未找到原理图页 "${targetName}"` };
      }
    } else {
      targetInfo = (await bridge.callEda('dmt_Schematic.getCurrentSchematicPageInfo', [], 6000)) as
        | Record<string, unknown>
        | undefined;
    }
    const pageUuid = str(targetInfo?.uuid);
    if (!pageUuid) return { ok: false, error: '无法确定要改名的原理图页 UUID' };
    const oldName = str(targetInfo?.name);
    const renamed = await renameSchematicPageVerified(bridge, pageUuid, newName);
    if (!renamed.ok) {
      return {
        ok: false,
        action: 'rename_page',
        page_uuid: pageUuid,
        old_name: oldName || undefined,
        actual_name: renamed.actualName,
        error: renamed.error,
      };
    }
    clearNetlistCache();
    return {
      ok: true,
      action: 'rename_page',
      page_uuid: pageUuid,
      old_name: oldName || undefined,
      new_name: renamed.actualName || newName,
    };
  }

  if (input.action === 'delete_page') {
    const targetName = (input.page_name || input.target_page || '').trim();
    if (!targetName) return { ok: false, error: 'delete_page 必须提供 page_name 或 target_page' };
    const allPages = (await bridge.callEda('dmt_Schematic.getAllSchematicPagesInfo', [], 6000)) as
      | Array<Record<string, unknown>>
      | undefined;
    const pages = Array.isArray(allPages) ? allPages : [];
    if (pages.length <= 1) {
      return { ok: false, error: '工程仅剩 1 张原理图页，禁止删除最后一张页（请用 rename_page 复用改名）' };
    }
    const targetInfo = pages.find(
      (p) =>
        str(p.uuid) === targetName ||
        str(p.name).toLowerCase() === targetName.toLowerCase(),
    );
    if (!targetInfo || !str(targetInfo.uuid)) {
      return { ok: false, error: `未找到原理图页 "${targetName}"` };
    }
    const pageUuid = str(targetInfo.uuid);
    if (input.force && input.role === 'audit') {
      return {
        ok: false,
        error: '权限限制：审计角色 (audit) 仅允许删除空白原理图页，禁止使用 force: true 强删非空页。',
      };
    }
    if (!input.force) {
      // Safety check: open target page and verify it has 0 parts and 0 wires before deleting
      await bridge.callEda('dmt_EditorControl.openDocument', [pageUuid], 8000).catch(() => {});
      const [cRes, wRes] = await Promise.allSettled([
        fetchAllSchematicComponents(bridge, { types: ['part'] }),
        fetchAllSchematicWires(bridge),
      ]);
      const partCount =
        cRes.status === 'fulfilled' && Array.isArray(cRes.value)
          ? (cRes.value as Array<Record<string, unknown>>).filter((c) => str(c.componentType) === 'part').length
          : 0;
      const wireCount = wRes.status === 'fulfilled' && Array.isArray(wRes.value) ? wRes.value.length : 0;
      if (partCount > 0 || wireCount > 0) {
        return {
          ok: false,
          error: `原理图页 "${str(targetInfo.name)}" 非空（含 ${partCount} 个器件、${wireCount} 条导线），已拦截误删；如确需删除请传 force: true`,
        };
      }
    }
    await bridge.callEda('dmt_Schematic.deleteSchematicPage', [pageUuid], 8000);
    await waitForProjectTreeReady(bridge, 8000);
    clearNetlistCache();
    return {
      ok: true,
      action: 'delete_page',
      deleted_page_uuid: pageUuid,
      deleted_page_name: str(targetInfo.name),
    };
  }

  const pageCheck = await ensureTargetSchematicPage(bridge, input.target_page);
  if (!pageCheck.ok) return { ok: false, error: pageCheck.error };

  const rawComps = await fetchAllSchematicComponents(bridge);
  const comps = Array.isArray(rawComps) ? rawComps : [];
  const pidByDes = new Map<string, string>();
  const compByPid = new Map<string, Record<string, unknown>>();
  for (const c of comps) {
    const other =
      c.otherProperty && typeof c.otherProperty === 'object'
        ? (c.otherProperty as Record<string, unknown>)
        : {};
    const pid = str(c.primitiveId);
    const des = (
      str(c.designator) ||
      str(other['Designator']) ||
      (str(c.componentType).toLowerCase() === 'short_symbol' ? (resolveShortFlagRef(pid) ?? '') : '')
    ).toUpperCase();
    if (pid) compByPid.set(pid, c);
    if (des && pid) pidByDes.set(des, pid);
  }

  if (input.action === 'modify') {
    const updates = Array.isArray(input.updates) ? input.updates : [];
    const wireUpdates = Array.isArray(input.wire_updates) ? input.wire_updates : [];
    const textUpdates = Array.isArray(input.text_updates) ? input.text_updates : [];
    const strayDeleteCount =
      (Array.isArray(input.primitive_ids) ? input.primitive_ids.length : 0) +
      (Array.isArray(input.wire_ids) ? input.wire_ids.length : 0);
    const strayDeleteMsg =
      strayDeleteCount > 0
        ? `参数误用: action='modify' 不会删除顶层 primitive_ids/wire_ids（共传入 ${strayDeleteCount} 项）；删除图元或导线请单独调用 action='delete'。`
        : null;
    if (updates.length === 0 && wireUpdates.length === 0 && textUpdates.length === 0) {
      if (strayDeleteMsg) {
        return { ok: false, error: strayDeleteMsg, errors: [strayDeleteMsg] };
      }
      return { ok: false, error: 'modify 必须提供 updates、wire_updates 或 text_updates 数组' };
    }
    const modified: Array<{
      ref: string;
      primitive_id: string;
      old_primitive_id?: string;
      x?: number;
      y?: number;
      rotation?: number;
      net?: string;
      pins?: string[];
    }> = [];
    const wireModified: Array<{ wire_id: string; net?: string }> = [];
    const textModified: Array<{ text_id: string; x?: number; y?: number; content?: string }> = [];
    const errors: string[] = [];
    if (strayDeleteMsg) {
      errors.push(strayDeleteMsg);
    }

    // Lazily inspect page text primitives when text_updates is provided OR when any updates[].primitive_id
    // is not a component/flag/port (so moving a note/title via updates=[{primitive_id, x, y}] works seamlessly!).
    const hasUnknownPidInUpdates = updates.some(
      (u) => Boolean(u.primitive_id?.trim()) && !compByPid.has(u.primitive_id!.trim()),
    );
    const textByPid = new Map<string, Record<string, unknown>>();
    if (textUpdates.length > 0 || hasUnknownPidInUpdates) {
      try {
        const rawTexts = (await bridge.callEda('sch_PrimitiveText.getAll', [], 6000)) as
          | Array<Record<string, unknown>>
          | undefined;
        if (Array.isArray(rawTexts)) {
          for (const t of rawTexts) {
            const tid = str(t.primitiveId);
            if (tid) textByPid.set(tid, t);
          }
        }
      } catch {
        // Non-fatal: individual text modify calls will still report errors if unreachable
      }
    }

    // Resolve which PART components will actually move/rotate/mirror BEFORE touching the canvas,
    // so we can automatically clean up orphaned wires & netflags left frozen at their old pin coordinates!
    // NOTE: Do NOT add netflag/netport/text to movedPidSet — moving them should NOT delete wires!
    const willMoveUpdate = (u: NonNullable<EditSchematicInput['updates']>[number]): boolean =>
      Boolean(u.align) ||
      typeof u.x === 'number' ||
      typeof u.y === 'number' ||
      typeof u.rotation === 'number' ||
      typeof u.mirror === 'boolean';

    const movedPidSet = new Set<string>();
    for (const u of updates) {
      if (!willMoveUpdate(u)) continue;
      const pid =
        u.primitive_id?.trim() ||
        (u.designator ? pidByDes.get(u.designator.trim().toUpperCase()) : undefined);
      if (!pid) continue;
      const existing = compByPid.get(pid);
      if (!existing) continue;
      const compType = str(existing.componentType).toLowerCase();
      if (compType === 'netflag' || compType === 'netport' || compType === 'short_symbol') continue;
      movedPidSet.add(pid);
    }

    // Phase A (read-only pre-move snapshot): capture wires, flags/ports, and pre-move pin coords
    // BEFORE modifying parts, WITHOUT calling any `delete` yet!
    // EasyEDA Pro's kernel throws `Cannot destructure property 'cmdKey' of 'i'` when
    // `sch_PrimitiveComponent.delete` runs immediately before `sch_PrimitiveComponent.modify`,
    // so all `modify` calls execute first (Phase B), and stale wires/flags are batch-deleted after (Phase C).
    let cleanedStaleWires = 0;
    let cleanedStaleFlags = 0;
    let cleanedStalePorts = 0;
    const deletedWireIds: string[] = [];
    const deletedFlagIds: string[] = [];
    const deletedFlags: Array<{ primitiveId: string; net?: string; x?: number; y?: number }> = [];
    let preMoveCleanupSnapshot:
      | {
          wireRecords: Array<{ id: string; segs: Array<[Point2D, Point2D]> }>;
          flagOrPortComps: Array<{
            id: string;
            kind: 'netport' | 'netflag';
            net?: string;
            x: number;
            y: number;
            pts: Point2D[];
          }>;
          pinsByPartPid: Map<string, Point2D[]>;
        }
      | undefined;

    if (input.cleanup_wires !== false && movedPidSet.size > 0) {
      try {
        const rawWires = await fetchAllSchematicWires(bridge);
        const wireRecords = (Array.isArray(rawWires) ? rawWires : [])
          .map((w) => ({
            id: str(w.primitiveId || w.id),
            segs: extractRawWireSegments(w.line),
          }))
          .filter((w) => w.id && w.segs.length > 0);

        const rawFlagOrPortComps = comps.filter((c) => {
          const t = str(c.componentType).toLowerCase();
          return (t === 'netflag' || t === 'netport') && Boolean(str(c.primitiveId));
        });

        // Include BOTH origin (c.x, c.y) AND actual pin endpoints of each netflag/netport so NetPorts whose
        // symbol origin differs from their electrical tip are never missed!
        const flagOrPortComps = await Promise.all(
          rawFlagOrPortComps.map(async (c) => {
            const id = str(c.primitiveId);
            const kind = str(c.componentType).toLowerCase() === 'netport' ? ('netport' as const) : ('netflag' as const);
            const x = roundHalf(Number(c.x ?? 0));
            const y = roundHalf(Number(c.y ?? 0));
            const net = str(c.net) || undefined;
            const pts: Point2D[] = [{ x, y }];
            try {
              const fpPins = await fetchPinsForPrimitive(bridge, id, net || id);
              for (const p of fpPins) {
                if (!pts.some((q) => Math.abs(q.x - p.x) <= 0.5 && Math.abs(q.y - p.y) <= 0.5)) {
                  pts.push({ x: p.x, y: p.y });
                }
              }
            } catch {
              // Origin point alone is sufficient on mock/older bridges
            }
            return { id, kind, net, x, y, pts };
          }),
        );

        if (wireRecords.length > 0 || flagOrPortComps.length > 0) {
          const partComps = comps.filter(
            (c) => str(c.componentType).toLowerCase() === 'part' && Boolean(str(c.primitiveId)),
          );
          const pinsByPartPid = new Map<string, Point2D[]>();

          await Promise.all(
            partComps.map(async (c) => {
              const pid = str(c.primitiveId);
              const des = str(c.designator) || pid;
              const pins = await fetchPinsForPrimitive(bridge, pid, des);
              pinsByPartPid.set(
                pid,
                pins.map((p) => ({ x: p.x, y: p.y })),
              );
            }),
          );

          preMoveCleanupSnapshot = { wireRecords, flagOrPortComps, pinsByPartPid };
        }
      } catch {
        // Non-fatal: continue with modify even if cleanup snapshot readback fails
      }
    }

    // Preload pin map if any update uses `align`
    const hasAlign = updates.some((u) => Boolean(u.align));
    const alignPinMap = new Map<string, PinLocation>();
    if (hasAlign) {
      const needed = new Set<string>();
      for (const u of updates) {
        if (u.align?.to) {
          const parsed = parsePinRef(u.align.to);
          if (parsed) needed.add(parsed.designator);
        }
      }
      await Promise.all(
        Array.from(needed).map(async (des) => {
          const pid = pidByDes.get(des);
          if (!pid) return;
          const pins = await fetchPinsForPrimitive(bridge, pid, des);
          registerPinsInMap(alignPinMap, pins);
        }),
      );
    }

    // Phase B: Run ALL part/text `modify` updates BEFORE any flag/port recreate+delete updates
    // so zero `sch_PrimitiveComponent.delete` calls execute before `sch_PrimitiveComponent.modify`.
    const partAndTextUpdates: typeof updates = [];
    const flagPortUpdates: typeof updates = [];
    for (const u of updates) {
      const pid =
        u.primitive_id?.trim() ||
        (u.designator ? pidByDes.get(u.designator.trim().toUpperCase()) : undefined);
      const existing = pid ? compByPid.get(pid) : undefined;
      const ct = str(existing?.componentType).toLowerCase();
      if (existing && (ct === 'netflag' || ct === 'netport' || ct === 'short_symbol')) {
        flagPortUpdates.push(u);
      } else {
        partAndTextUpdates.push(u);
      }
    }

    const actuallyMovedPartPids = new Set<string>();
    const replacedFlagPortOldPids = new Set<string>();

    for (const u of [...partAndTextUpdates, ...flagPortUpdates]) {
      const pid =
        u.primitive_id?.trim() ||
        (u.designator ? pidByDes.get(u.designator.trim().toUpperCase()) : undefined);
      if (!pid) {
        errors.push(`未找到目标器件 (${u.designator ?? u.primitive_id ?? '未指定'})`);
        continue;
      }
      const existing = compByPid.get(pid);
      if (!existing && textByPid.has(pid)) {
        const textPatch: Record<string, unknown> = {};
        if (typeof u.x === 'number') textPatch.x = roundHalf(u.x);
        if (typeof u.y === 'number') textPatch.y = roundHalf(u.y);
        if (typeof u.rotation === 'number') textPatch.rotation = normalizeRotation90(u.rotation);
        if (typeof u.value === 'string' && u.value.trim()) textPatch.content = u.value.trim();
        if (Object.keys(textPatch).length > 0) {
          try {
            await bridge.callEda('sch_PrimitiveText.modify', [pid, textPatch], 8000);
            textModified.push({
              text_id: pid,
              ...(typeof textPatch.x === 'number' ? { x: textPatch.x as number } : {}),
              ...(typeof textPatch.y === 'number' ? { y: textPatch.y as number } : {}),
              ...(typeof textPatch.content === 'string' ? { content: textPatch.content } : {}),
            });
          } catch (err) {
            errors.push(`text ${pid}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        continue;
      }
      const compType = str(existing?.componentType).toLowerCase();
      if (existing && (compType === 'netflag' || compType === 'netport' || compType === 'short_symbol')) {
        const mv = await moveOrModifyNetFlagOrPort(bridge, existing, {
          x: u.x,
          y: u.y,
          rotation: u.rotation,
          mirror: u.mirror,
          net: u.net,
          newDesignator: u.new_designator,
        });
        if (!mv.ok) {
          errors.push(`${str(existing.net) || pid}: ${mv.error ?? '旗标/端口更新失败'}`);
        } else {
          replacedFlagPortOldPids.add(mv.oldPrimitiveId);
          modified.push({
            ref:
              compType === 'short_symbol'
                ? mv.ref || `short_symbol:${mv.newPrimitiveId}`
                : `${compType}:${mv.net}`,
            primitive_id: mv.newPrimitiveId,
            old_primitive_id: mv.oldPrimitiveId,
            x: mv.x,
            y: mv.y,
            rotation: mv.rotation,
            ...(mv.net ? { net: mv.net } : {}),
          });
        }
        continue;
      }

      const curX = roundHalf(Number(existing?.x ?? 0));
      const curY = roundHalf(Number(existing?.y ?? 0));
      if (input.role === 'audit') {
        const forbiddenBomFields: string[] = [];
        if (u.new_designator?.trim()) forbiddenBomFields.push('new_designator');
        if (u.value?.trim()) forbiddenBomFields.push('value');
        if (typeof u.dnp === 'boolean') forbiddenBomFields.push('dnp');
        if (typeof u.add_into_pcb === 'boolean') forbiddenBomFields.push('add_into_pcb');
        if (forbiddenBomFields.length > 0) {
          errors.push(
            `权限限制：审计角色 (audit) 严禁修改 BOM 器件属性 (${forbiddenBomFields.join(', ')})，目标=${u.designator || pid}；全工程规范重编号请使用 eda_sch_tidy(operations=["reannotate"])。`,
          );
          continue;
        }
      }
      const baseProps: Record<string, unknown> = {};
      if (u.new_designator?.trim()) baseProps.designator = u.new_designator.trim();
      if (typeof u.x === 'number') baseProps.x = roundHalf(u.x);
      if (typeof u.y === 'number') baseProps.y = roundHalf(u.y);
      if (typeof u.rotation === 'number') baseProps.rotation = normalizeRotation90(u.rotation);
      if (typeof u.mirror === 'boolean') baseProps.mirror = u.mirror;
      if (typeof u.dnp === 'boolean') {
        const nextBom = !u.dnp;
        if (existing?.addIntoBom !== nextBom) baseProps.addIntoBom = nextBom;
      }
      if (typeof u.add_into_pcb === 'boolean' && existing?.addIntoPcb !== u.add_into_pcb) {
        baseProps.addIntoPcb = u.add_into_pcb;
      }

      try {
        if (Object.keys(baseProps).length > 0) {
          await bridge.callEda('sch_PrimitiveComponent.modify', [pid, baseProps], 8000);
        }
        if (u.value?.trim()) {
          await bridge.callEda(
            'sch_PrimitiveComponent.modify',
            [pid, { otherProperty: { Value: u.value.trim() } }],
            8000,
          );
        }

        const ref = u.new_designator?.trim() || u.designator?.trim() || str(existing?.designator) || pid;
        let finalX = typeof baseProps.x === 'number' ? (baseProps.x as number) : curX;
        let finalY = typeof baseProps.y === 'number' ? (baseProps.y as number) : curY;
        let finalPins: PinLocation[] | undefined;
        let partMutatedPosition =
          typeof baseProps.x === 'number' ||
          typeof baseProps.y === 'number' ||
          typeof baseProps.rotation === 'number' ||
          typeof baseProps.mirror === 'boolean';

        // Closed-loop pin alignment for `modify` updates
        if (u.align) {
          const targetPin = lookupPinInMap(alignPinMap, u.align.to);
          if (!targetPin) {
            errors.push(`${ref}: align.to "${u.align.to}" 未找到目标引脚`);
          } else {
            const vec = dirVectorFromRotation(targetPin.rotation);
            const gap = typeof u.align.gap === 'number' && Number.isFinite(u.align.gap) ? u.align.gap : 0;
            const ox = typeof u.align.offset_x === 'number' && Number.isFinite(u.align.offset_x) ? u.align.offset_x : 0;
            const oy = typeof u.align.offset_y === 'number' && Number.isFinite(u.align.offset_y) ? u.align.offset_y : 0;
            const desiredX = roundHalf(targetPin.x + vec.dx * gap + ox);
            const desiredY = roundHalf(targetPin.y + vec.dy * gap + oy);

            finalPins = await fetchPinsForPrimitive(bridge, pid, ref);
            const myHit = findPlacedPin(finalPins, u.align.my_pin);
            if (!myHit) {
              errors.push(`${ref}: align.my_pin "${u.align.my_pin}" 未找到`);
            } else {
              const dx = roundHalf(desiredX - myHit.x);
              const dy = roundHalf(desiredY - myHit.y);
              if (Math.abs(dx) > 0.01 || Math.abs(dy) > 0.01) {
                finalX = roundHalf(finalX + dx);
                finalY = roundHalf(finalY + dy);
                await bridge.callEda('sch_PrimitiveComponent.modify', [pid, { x: finalX, y: finalY }], 8000);
                partMutatedPosition = true;
                finalPins = await fetchPinsForPrimitive(bridge, pid, ref);
              }
            }
          }
        }

        const moved =
          Boolean(u.align) ||
          typeof u.x === 'number' ||
          typeof u.y === 'number' ||
          typeof u.rotation === 'number' ||
          typeof u.mirror === 'boolean';
        if (partMutatedPosition && movedPidSet.has(pid)) {
          actuallyMovedPartPids.add(pid);
        }
        if (moved && !finalPins) {
          finalPins = await fetchPinsForPrimitive(bridge, pid, ref);
        }
        if (finalPins) {
          registerPinsInMap(alignPinMap, finalPins);
        }

        const finalRotation =
          typeof baseProps.rotation === 'number'
            ? (baseProps.rotation as number)
            : typeof existing?.rotation === 'number'
              ? normalizeRotation90(existing.rotation)
              : undefined;

        modified.push({
          ref,
          primitive_id: pid,
          ...(moved ? { x: finalX, y: finalY } : {}),
          ...(moved && finalRotation !== undefined ? { rotation: finalRotation } : {}),
          ...(finalPins ? { pins: finalPins.map(formatCompactPin) } : {}),
        });
      } catch (err) {
        errors.push(`${u.designator ?? pid}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // Phase C (post-modify batch cleanup): delete stale wires & stale flags/ports ONLY for parts
    // whose `modify` actually succeeded, strictly AFTER all `sch_PrimitiveComponent.modify` calls.
    if (preMoveCleanupSnapshot && actuallyMovedPartPids.size > 0) {
      try {
        const { wireRecords, flagOrPortComps, pinsByPartPid } = preMoveCleanupSnapshot;
        const movedOldPinPts: Point2D[] = [];
        const unmovedPinPts: Point2D[] = [];
        for (const [pid, pts] of pinsByPartPid.entries()) {
          const targetArr = actuallyMovedPartPids.has(pid) ? movedOldPinPts : unmovedPinPts;
          for (const pt of pts) targetArr.push(pt);
        }

        const isNearAny = (pt: Point2D, list: Point2D[], tol = 1.0) =>
          list.some((q) => Math.abs(pt.x - q.x) <= tol && Math.abs(pt.y - q.y) <= tol);
        const anyPtNear = (pts: Point2D[], list: Point2D[], tol = 1.0) =>
          pts.some((pt) => isNearAny(pt, list, tol));
        const wireTouchesPt = (segs: Array<[Point2D, Point2D]>, pt: Point2D, tol = 1.0) =>
          segs.some(([a, b]) => pointOnSegment(pt, a, b, tol));
        const wireTouchesAny = (segs: Array<[Point2D, Point2D]>, pts: Point2D[], tol = 1.0) =>
          pts.some((pt) => wireTouchesPt(segs, pt, tol));

        const staleWireIds = new Set<string>();
        for (const w of wireRecords) {
          if (movedOldPinPts.some((pt) => wireTouchesPt(w.segs, pt))) {
            staleWireIds.add(w.id);
          }
        }

        // Propagate along wire bends / stub junctions that do NOT land on an unmoved component pin
        let changed = true;
        while (changed) {
          changed = false;
          const stalePts: Point2D[] = [];
          for (const w of wireRecords) {
            if (!staleWireIds.has(w.id)) continue;
            for (const [a, b] of w.segs) {
              if (!isNearAny(a, unmovedPinPts)) stalePts.push(a);
              if (!isNearAny(b, unmovedPinPts)) stalePts.push(b);
            }
          }
          if (stalePts.length === 0) break;
          for (const w of wireRecords) {
            if (staleWireIds.has(w.id)) continue;
            if (stalePts.some((pt) => wireTouchesPt(w.segs, pt))) {
              staleWireIds.add(w.id);
              changed = true;
            }
          }
        }

        const survivingWires = wireRecords.filter((w) => !staleWireIds.has(w.id));
        const staleWires = wireRecords.filter((w) => staleWireIds.has(w.id));
        const staleFlagIds: string[] = [];
        const staleFlagDetails: Array<{ primitiveId: string; net?: string; x?: number; y?: number }> = [];
        let candidateStalePorts = 0;

        for (const fp of flagOrPortComps) {
          if (replacedFlagPortOldPids.has(fp.id)) continue;
          if (anyPtNear(fp.pts, unmovedPinPts)) continue;
          if (survivingWires.some((w) => wireTouchesAny(w.segs, fp.pts))) continue;
          const attachedToMoved =
            anyPtNear(fp.pts, movedOldPinPts) || staleWires.some((w) => wireTouchesAny(w.segs, fp.pts));
          // Also catch already-disconnected orphan ports/flags sitting immediately next to moved pins
          // (e.g. caller deleted stub wires right before calling modify to relocate the IC!)
          const orphanNearMoved =
            !attachedToMoved &&
            fp.pts.some((pt) =>
              movedOldPinPts.some((mp) => Math.hypot(pt.x - mp.x, pt.y - mp.y) <= 65),
            ) &&
            !fp.pts.some((pt) =>
              unmovedPinPts.some((up) => Math.hypot(pt.x - up.x, pt.y - up.y) <= 45),
            );
          if (attachedToMoved || orphanNearMoved) {
            staleFlagIds.push(fp.id);
            staleFlagDetails.push({
              primitiveId: fp.id,
              ...(fp.net ? { net: fp.net } : {}),
              x: fp.x,
              y: fp.y,
            });
            if (fp.kind === 'netport') candidateStalePorts++;
          }
        }

        if (staleWireIds.size > 0) {
          const ids = Array.from(staleWireIds);
          const delWireRes = await bridge.callEda('sch_PrimitiveWire.delete', [ids], 8000);
          if (delWireRes !== false) {
            cleanedStaleWires = ids.length;
            deletedWireIds.push(...ids);
          }
        }
        if (staleFlagIds.length > 0) {
          const delFlagRes = await bridge.callEda('sch_PrimitiveComponent.delete', [staleFlagIds], 8000);
          if (delFlagRes !== false) {
            cleanedStaleFlags = staleFlagIds.length;
            cleanedStalePorts = candidateStalePorts;
            deletedFlagIds.push(...staleFlagIds);
            deletedFlags.push(...staleFlagDetails);
          }
        }
      } catch {
        // Non-fatal: modified components are already updated
      }
    }

    // Process wire_updates (e.g., attaching/renaming a wire net label via sch_PrimitiveWire.modify)
    for (const wu of wireUpdates) {
      const wid = (wu.wire_id || '').trim();
      if (!wid) {
        errors.push('wire_updates 缺少 wire_id');
        continue;
      }
      const patch: Record<string, unknown> = {};
      if (typeof wu.net === 'string') patch.net = wu.net.trim();
      if (wu.line !== undefined) patch.line = wu.line;
      if (Object.keys(patch).length === 0) continue;
      try {
        await bridge.callEda('sch_PrimitiveWire.modify', [wid, patch], 8000);
        wireModified.push({ wire_id: wid, ...(typeof patch.net === 'string' ? { net: patch.net } : {}) });
      } catch (err) {
        errors.push(`wire ${wid}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // Process explicit text_updates (moving/editing notes & region titles via sch_PrimitiveText.modify)
    for (const tu of textUpdates) {
      const tid = (tu.text_id || '').trim();
      if (!tid) {
        errors.push('text_updates 缺少 text_id');
        continue;
      }
      const patch: Record<string, unknown> = {};
      if (typeof tu.x === 'number') patch.x = roundHalf(tu.x);
      if (typeof tu.y === 'number') patch.y = roundHalf(tu.y);
      if (typeof tu.content === 'string') patch.content = tu.content;
      if (typeof tu.rotation === 'number') patch.rotation = normalizeRotation90(tu.rotation);
      if (typeof tu.color === 'string') patch.textColor = tu.color;
      if (typeof tu.font_size === 'number') patch.fontSize = tu.font_size;
      if (typeof tu.bold === 'boolean') patch.bold = tu.bold;
      if (Object.keys(patch).length === 0) continue;
      try {
        await bridge.callEda('sch_PrimitiveText.modify', [tid, patch], 8000);
        textModified.push({
          text_id: tid,
          ...(typeof patch.x === 'number' ? { x: patch.x as number } : {}),
          ...(typeof patch.y === 'number' ? { y: patch.y as number } : {}),
          ...(typeof patch.content === 'string' ? { content: patch.content } : {}),
        });
      } catch (err) {
        errors.push(`text ${tid}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // Post-modify layout collision & spacing check so moving parts closer triggers immediate warnings
    let layoutWarnings: string[] = [];
    const movedRefs = new Set(
      modified
        .filter(
          (m) =>
            typeof m.x === 'number' &&
            !m.ref.startsWith('netflag:') &&
            !m.ref.startsWith('netport:') &&
            !m.ref.startsWith('short_symbol:'),
        )
        .map((m) => m.ref),
    );
    if (movedRefs.size > 0) {
      try {
        const [postCtx, postWiresRaw] = await Promise.all([
          collectPageGeometryContext(bridge),
          fetchAllSchematicWires(bridge).catch(() => []),
        ]);
        const postSafeArea = await computeSheetSafeAreaLive(bridge, postCtx.rawComps, pageCheck.pageInfo);
        layoutWarnings = analyzeLayoutCollisions(postCtx.obstacles, postSafeArea, [], movedRefs);
        if (Array.isArray(postWiresRaw) && postWiresRaw.length > 0) {
          const segs: Array<[Point2D, Point2D]> = [];
          for (const rw of postWiresRaw as Array<Record<string, unknown>>) {
            for (const s of extractRawWireSegments(rw.line)) segs.push(s);
          }
          for (const obs of postCtx.obstacles) {
            if (!movedRefs.has(obs.ref)) continue;
            const ownPins = obs.pins ?? [];
            const touchesOwnPin = (a: Point2D, b: Point2D) =>
              ownPins.some(
                (p) =>
                  (Math.abs(a.x - p.x) <= 1 && Math.abs(a.y - p.y) <= 1) ||
                  (Math.abs(b.x - p.x) <= 1 && Math.abs(b.y - p.y) <= 1),
              );
            const shrunkFull: BBox = {
              minX: obs.fullBBox.minX + 1,
              minY: obs.fullBBox.minY + 1,
              maxX: obs.fullBBox.maxX - 1,
              maxY: obs.fullBBox.maxY - 1,
            };
            const hit = segs.find(
              ([wa, wb]) =>
                !touchesOwnPin(wa, wb) &&
                (segmentIntersectsRect(wa, wb, obs.bodyBBox) ||
                  (shrunkFull.maxX > shrunkFull.minX &&
                    shrunkFull.maxY > shrunkFull.minY &&
                    segmentIntersectsRect(wa, wb, shrunkFull))),
            );
            if (hit) {
              layoutWarnings.push(
                `移动后压住导线: ${obs.ref} 本体/引脚压住了现有异网导线 (${hit[0].x},${hit[0].y})->(${hit[1].x},${hit[1].y})，请挪到空旷区或重布该导线`,
              );
            }
          }
        }
        if (postCtx.rawComps.length > 0) {
          const fpBoxes: Array<{ label: string; x: number; y: number; box: BBox }> = [];
          for (const raw of postCtx.rawComps) {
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
              fpBoxes.push({
                label: `端口 ${rnet}`,
                x: rx,
                y: ry,
                box: estimatePortBBox(pDir, rx, ry, netPortDeviceHidesName(compName) ? undefined : rnet),
              });
            } else {
              const railKind = classifyPowerOrGroundNet(rnet) ?? 'GND';
              fpBoxes.push({
                label: `旗标 ${rnet}`,
                x: rx,
                y: ry,
                box: estimateFlagBBox(railKind, rx, ry, rrot, rnet),
              });
            }
          }
          for (const obs of postCtx.obstacles) {
            if (!movedRefs.has(obs.ref)) continue;
            const ownPins = obs.pins ?? [];
            const shrunkFull: BBox = {
              minX: obs.fullBBox.minX + 1,
              minY: obs.fullBBox.minY + 1,
              maxX: obs.fullBBox.maxX - 1,
              maxY: obs.fullBBox.maxY - 1,
            };
            const hitFp = fpBoxes.find(
              (fp) =>
                !ownPins.some((p) => Math.abs(fp.x - p.x) <= 1 && Math.abs(fp.y - p.y) <= 1) &&
                bboxesOverlap(shrunkFull, fp.box, true),
            );
            if (hitFp) {
              layoutWarnings.push(
                `移动后压住${hitFp.label}: ${obs.ref} 与既有${hitFp.label}重叠，请拉远移到空旷区`,
              );
            }
          }
        }
      } catch {
        // Non-fatal
      }
    }

    // Live `Draft-Judge` micro-critic after wire/flag/text edits (skipped when stale wires were stripped by a part move,
    // since the caller will immediately re-connect those parts next!)
    let liveDraftJudge: Record<string, unknown> | undefined;
    const totalModified = modified.length + wireModified.length + textModified.length;
    if (
      input.use_draft_judge !== false &&
      cleanedStaleWires === 0 &&
      totalModified > 0 &&
      (wireModified.length > 0 || modified.length > 0)
    ) {
      try {
        const [postCtx, postWiresRaw] = await Promise.all([
          collectPageGeometryContext(bridge),
          fetchAllSchematicWires(bridge).catch(() => []),
        ]);
        const wiresArr = Array.isArray(postWiresRaw) ? (postWiresRaw as Array<Record<string, unknown>>) : [];
        if (postCtx.obstacles.length >= 2 && wiresArr.length > 0) {
          const livePage = buildLiveDraftJudgePageInput(
            postCtx.obstacles,
            postCtx.allPins,
            postCtx.rawComps,
            wiresArr,
          );
          const pageKey = resolveDraftPageCacheKey(pageCheck, input.target_page);
          const cachedGuide = getCachedDraftBlueprint(pageKey)?.blueprint.wiring_guide;
          const fb = await evaluateLiveDraftJudgeFeedback(livePage, {
            topK: 5,
            alertThreshold: 0.58,
            wiringGuide: cachedGuide,
          });
          if (fb) liveDraftJudge = formatCompactLiveJudgePayload(fb);
        }
      } catch {
        // Non-fatal
      }
    }

    clearNetlistCache();
    return {
      ok: errors.length === 0 || totalModified > 0,
      action: 'modify',
      modified_count: totalModified,
      modified,
      ...(wireModified.length > 0 ? { wire_modified: wireModified } : {}),
      ...(textModified.length > 0 ? { text_modified: textModified } : {}),
      ...(layoutWarnings.length > 0 ? { layout_warnings: layoutWarnings } : {}),
      ...(liveDraftJudge ? { draft_judge: liveDraftJudge } : {}),
      ...(cleanedStaleWires > 0 || cleanedStaleFlags > 0
        ? {
            cleaned_stale_wires: cleanedStaleWires,
            cleaned_stale_flags: cleanedStaleFlags,
            ...(cleanedStalePorts > 0 ? { cleaned_stale_ports: cleanedStalePorts } : {}),
            ...(deletedWireIds.length > 0 ? { deleted_wire_ids: deletedWireIds } : {}),
            ...(deletedFlagIds.length > 0 ? { deleted_flag_ids: deletedFlagIds } : {}),
            ...(deletedFlags.length > 0 ? { deleted_flags: deletedFlags } : {}),
            notice: `移动/旋转器件时已自动清理遗留的 ${cleanedStaleWires} 条旧导线与 ${cleanedStaleFlags} 个旧旗标/端口（含 ${cleanedStalePorts} 个旧 NetPort，防悬空残线与重复端口），请对已移动器件重新调用 eda_sch_connect 连线。`,
          }
        : {}),
      ...(errors.length > 0 ? { errors } : {}),
    };
  }

  if (input.action === 'delete') {
    if (input.role === 'audit') {
      if ((input.designators ?? []).length > 0) {
        return {
          ok: false,
          error: `权限限制：审计角色 (audit) 可删改导线/旗标/端口/注释/外框以重布版面，但严禁删除 BOM 器件（designators=${(input.designators ?? []).join(',')}）。`,
        };
      }
      const blockedPartPids: string[] = [];
      for (const rawPid of input.primitive_ids ?? []) {
        const pid = rawPid.trim();
        if (!pid) continue;
        const c = compByPid.get(pid);
        const ct = str(c?.componentType).toLowerCase();
        if (ct !== 'netflag' && ct !== 'netport' && ct !== 'short_symbol') {
          blockedPartPids.push(c ? `${str(c.designator) || pid}(${ct || 'part'})` : pid);
        }
      }
      if (blockedPartPids.length > 0) {
        return {
          ok: false,
          error: `权限限制：审计角色 (audit) 禁止删除真实 BOM 器件（${blockedPartPids.join(', ')}），仅允许删除导线、文本、外框及 netflag/netport 旗标端口以重布走线。`,
        };
      }
    }

    const compIds = new Set<string>(
      (input.primitive_ids ?? []).map((id) => id.trim()).filter(Boolean),
    );
    for (const des of input.designators ?? []) {
      const pid = pidByDes.get(des.trim().toUpperCase());
      if (pid) compIds.add(pid);
    }
    const wireIds = Array.from(new Set((input.wire_ids ?? []).map((id) => id.trim()).filter(Boolean)));
    const textIds = Array.from(new Set((input.text_ids ?? []).map((id) => id.trim()).filter(Boolean)));
    const rectIds = Array.from(new Set((input.rect_ids ?? []).map((id) => id.trim()).filter(Boolean)));

    const deleted = { components: 0, wires: 0, texts: 0, rects: 0 };
    const errors: string[] = [];

    // When cascade_exclusive !== false (default), deleting netflag/netport OR part primitives also auto-cleans
    // dedicated dead-end stub wires, trims EasyEDA-merged collinear tails back to the nearest surviving pin/T-junction,
    // and removes orphaned exclusive flags/ports attached solely to deleted parts!
    const deletedDeadTips: Point2D[] = [];
    const deletedPartPids: string[] = [];
    if (input.cascade_exclusive !== false) {
      for (const cid of compIds) {
        const c = compByPid.get(cid);
        if (!c) continue;
        const ct = str(c.componentType).toLowerCase();
        if (ct === 'netflag' || ct === 'netport' || ct === 'short_symbol') {
          const fx = Number(c.x);
          const fy = Number(c.y);
          if (Number.isFinite(fx) && Number.isFinite(fy)) {
            deletedDeadTips.push({ x: roundHalf(fx), y: roundHalf(fy) });
          }
          try {
            const fpPins = await fetchPinsForPrimitive(bridge, cid, str(c.net) || cid);
            for (const p of fpPins) deletedDeadTips.push({ x: p.x, y: p.y });
          } catch {
            // Origin point is enough on older/mock bridges
          }
        } else if (ct === 'part') {
          deletedPartPids.push(cid);
        }
      }
      if (deletedPartPids.length > 0) {
        await Promise.all(
          deletedPartPids.map(async (cid) => {
            try {
              const pins = await fetchPinsForPrimitive(bridge, cid, str(compByPid.get(cid)?.designator) || cid);
              for (const p of pins) deletedDeadTips.push({ x: p.x, y: p.y });
            } catch {
              // Non-fatal
            }
          }),
        );
      }
    }
    let cleanedFlagStubWires = 0;
    let trimmedFlagStubPolylines = 0;
    let cleanedOrphanFlagsForParts = 0;
    const prunedPolylineUpdates: Array<{ id: string; line: number[][]; net: string }> = [];
    if (deletedDeadTips.length > 0) {
      try {
        const rawWires = await fetchAllSchematicWires(bridge);
        const explicitDelWires = new Set(wireIds);
        const allWireRecords = rawWires
          .map((w) => ({
            id: str(w.primitiveId),
            net: str(w.net),
            segs: extractRawWireSegments(w.line),
          }))
          .filter((w) => w.id && w.segs.length > 0 && !explicitDelWires.has(w.id));

        const touchesDeletedTip = (segs: Array<[Point2D, Point2D]>): boolean =>
          deletedDeadTips.some((fp) => segs.some(([a, b]) => pointOnSegment(fp, a, b, 0.8)));

        const candidateStubWires = allWireRecords.filter((w) => touchesDeletedTip(w.segs));
        if (candidateStubWires.length > 0) {
          // Gather surviving anchors (surviving flags/ports + pins of surviving parts)
          const survivingAnchors: Point2D[] = [];
          const survivingPartPids: string[] = [];
          const survivingFlagOrPorts: Array<{ id: string; pts: Point2D[] }> = [];
          for (const c of comps) {
            const cid = str(c.primitiveId);
            if (!cid || compIds.has(cid)) continue;
            const ct = str(c.componentType).toLowerCase();
            if (ct === 'netflag' || ct === 'netport' || ct === 'short_symbol') {
              const x = Number(c.x);
              const y = Number(c.y);
              const pts: Point2D[] = [];
              if (Number.isFinite(x) && Number.isFinite(y)) {
                const pt = { x: roundHalf(x), y: roundHalf(y) };
                pts.push(pt);
                survivingAnchors.push(pt);
              }
              survivingFlagOrPorts.push({ id: cid, pts });
            } else if (ct !== 'sheet' && ct !== 'drawing') {
              survivingPartPids.push(cid);
            }
          }
          // Only fetch pins of surviving parts whose rough bbox is near candidate stub wires
          let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
          for (const w of candidateStubWires) {
            for (const [a, b] of w.segs) {
              minX = Math.min(minX, a.x, b.x);
              minY = Math.min(minY, a.y, b.y);
              maxX = Math.max(maxX, a.x, b.x);
              maxY = Math.max(maxY, a.y, b.y);
            }
          }
          const nearPartPids = survivingPartPids.filter((cid) => {
            const c = compByPid.get(cid);
            const cx = Number(c?.x ?? 0);
            const cy = Number(c?.y ?? 0);
            return cx >= minX - 240 && cx <= maxX + 240 && cy >= minY - 240 && cy <= maxY + 240;
          });
          const survivingPartPinPts: Point2D[] = [];
          await Promise.all(
            nearPartPids.map(async (cid) => {
              const pins = await fetchPinsForPrimitive(bridge, cid, str(compByPid.get(cid)?.designator));
              for (const p of pins) {
                survivingAnchors.push({ x: p.x, y: p.y });
                survivingPartPinPts.push({ x: p.x, y: p.y });
              }
            }),
          );

          const otherWires = allWireRecords.filter((w) => !touchesDeletedTip(w.segs));
          const otherWireEndpoints: Point2D[] = [];
          for (const ow of otherWires) {
            for (const [oa, ob] of ow.segs) {
              otherWireEndpoints.push(oa, ob);
            }
          }

          // When deleting a part, propagate exclusive stub wires touching ONLY the deleted part + its exclusive flag/port
          const cascadeWireIds = new Set<string>();
          for (const cand of candidateStubWires) {
            // Count distinct surviving anchors touching this wire
            const hitAnchorKeys = new Set<string>();
            for (const ap of survivingAnchors) {
              if (cand.segs.some(([a, b]) => pointOnSegment(ap, a, b, 0.8))) {
                hitAnchorKeys.add(`${roundHalf(ap.x)},${roundHalf(ap.y)}`);
              }
            }
            // Count distinct non-candidate wires touched by this wire
            let touchedOtherWireCount = 0;
            for (const ow of otherWires) {
              const touches = cand.segs.some(([a, b]) =>
                ow.segs.some(([c, d]) => segmentsFormUnintendedJunction(a, b, c, d, 0.8)),
              );
              if (touches) touchedOtherWireCount++;
            }

            // Case A: purely a dead-end stub (<=1 surviving anchor/other wire) -> delete whole wire!
            if (touchedOtherWireCount + hitAnchorKeys.size <= 1) {
              wireIds.push(cand.id);
              cascadeWireIds.add(cand.id);
              cleanedFlagStubWires++;
              continue;
            }

            // Case B: shared or EasyEDA-merged rail (even 1 merged collinear segment!) touching >=2 surviving anchors
            // or 1 surviving anchor + 1 other wire -> split at interior anchors & prune ONLY dead leaf tails!
            const { kept, prunedCount } = pruneDeadStubSegmentsFromPolyline(
              cand.segs,
              deletedDeadTips,
              [...survivingAnchors, ...otherWireEndpoints],
              0.8,
            );
            if (prunedCount > 0) {
              if (kept.length === 0) {
                wireIds.push(cand.id);
                cascadeWireIds.add(cand.id);
                cleanedFlagStubWires++;
              } else {
                prunedPolylineUpdates.push({
                  id: cand.id,
                  line: kept.map(([a, b]) => [a.x, a.y, b.x, b.y]),
                  net: cand.net,
                });
              }
            }
          }

          // When deleting parts, also cascade-remove any flag/port that was EXCLUSIVELY attached to the deleted parts
          if (deletedPartPids.length > 0 && survivingFlagOrPorts.length > 0) {
            const delWireIdSet = new Set(wireIds);
            const remainingWireSegs: Array<[Point2D, Point2D]> = [];
            for (const w of allWireRecords) {
              if (delWireIdSet.has(w.id)) continue;
              const pruned = prunedPolylineUpdates.find((u) => u.id === w.id);
              if (pruned) {
                for (const seg of extractRawWireSegments(pruned.line)) remainingWireSegs.push(seg);
              } else {
                for (const seg of w.segs) remainingWireSegs.push(seg);
              }
            }
            const deletedWireSegs: Array<[Point2D, Point2D]> = [];
            for (const w of candidateStubWires) {
              if (cascadeWireIds.has(w.id)) {
                for (const seg of w.segs) deletedWireSegs.push(seg);
              }
            }
            for (const fp of survivingFlagOrPorts) {
              if (compIds.has(fp.id)) continue;
              const hitsSurvivingPin = fp.pts.some((pt) =>
                survivingPartPinPts.some((sp) => Math.abs(sp.x - pt.x) <= 1.0 && Math.abs(sp.y - pt.y) <= 1.0),
              );
              if (hitsSurvivingPin) continue;
              const hitsRemainingWire = fp.pts.some((pt) =>
                remainingWireSegs.some(([a, b]) => pointOnSegment(pt, a, b, 1.0)),
              );
              if (hitsRemainingWire) continue;
              const wasAttachedToDeleted =
                fp.pts.some((pt) =>
                  deletedDeadTips.some((dt) => Math.abs(dt.x - pt.x) <= 1.0 && Math.abs(dt.y - pt.y) <= 1.0),
                ) ||
                fp.pts.some((pt) => deletedWireSegs.some(([a, b]) => pointOnSegment(pt, a, b, 1.0)));
              if (wasAttachedToDeleted) {
                compIds.add(fp.id);
                cleanedOrphanFlagsForParts++;
              }
            }
          }
        }
      } catch {
        // Non-fatal: continue deleting explicitly requested primitives
      }
    }

    if (prunedPolylineUpdates.length > 0) {
      for (const upd of prunedPolylineUpdates) {
        try {
          await bridge.callEda('sch_PrimitiveWire.modify', [upd.id, { line: upd.line }], 8000);
          trimmedFlagStubPolylines++;
        } catch {
          try {
            await bridge.callEda('sch_PrimitiveWire.delete', [[upd.id]], 8000);
            await bridge.callEda('sch_PrimitiveWire.create', upd.net ? [upd.line, upd.net] : [upd.line], 8000);
            trimmedFlagStubPolylines++;
          } catch {
            // Non-fatal
          }
        }
      }
    }

    if (wireIds.length > 0) {
      try {
        await bridge.callEda('sch_PrimitiveWire.delete', [wireIds], 8000);
        deleted.wires = wireIds.length;
      } catch (err) {
        errors.push(`wires: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (compIds.size > 0) {
      try {
        const idArr = Array.from(compIds);
        await bridge.callEda('sch_PrimitiveComponent.delete', [idArr], 8000);
        for (const cid of idArr) unregisterShortFlagRef(cid);
        deleted.components = idArr.length;
      } catch (err) {
        errors.push(`components: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (textIds.length > 0) {
      try {
        await bridge.callEda('sch_PrimitiveText.delete', [textIds], 8000);
        deleted.texts = textIds.length;
      } catch (err) {
        errors.push(`texts: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (rectIds.length > 0) {
      try {
        await bridge.callEda('sch_PrimitiveRectangle.delete', [rectIds], 8000);
        deleted.rects = rectIds.length;
      } catch (err) {
        errors.push(`rects: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    clearNetlistCache();
    return {
      ok: errors.length === 0,
      action: 'delete',
      deleted,
      ...(cleanedFlagStubWires > 0 || trimmedFlagStubPolylines > 0 || cleanedOrphanFlagsForParts > 0
        ? {
            ...(cleanedFlagStubWires > 0 ? { cleaned_flag_stub_wires: cleanedFlagStubWires } : {}),
            ...(trimmedFlagStubPolylines > 0 ? { trimmed_flag_stub_polylines: trimmedFlagStubPolylines } : {}),
            ...(cleanedOrphanFlagsForParts > 0 ? { cleaned_orphan_flags: cleanedOrphanFlagsForParts } : {}),
            notice: `删除图元时已自动级联清理 ${cleanedFlagStubWires} 条独占引线、回剪 ${trimmedFlagStubPolylines} 处合并残桩${cleanedOrphanFlagsForParts > 0 ? `并清理 ${cleanedOrphanFlagsForParts} 个孤立旗标/端口` : ''}，避免残留悬空线尾。`,
          }
        : {}),
      ...(errors.length > 0 ? { errors } : {}),
    };
  }

  return { ok: false, error: `未知 action: ${input.action}` };
}
