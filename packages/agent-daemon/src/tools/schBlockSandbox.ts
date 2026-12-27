/**
 * Lightweight Per-Block Schematic Sandbox & 1:1 Atomic Committer.
 *
 * Workflow (zero live EasyEDA Pro churn during layout iteration):
 *   1. `sandboxSchBlock`: builds an in-memory `VirtualSchBridge` seeded with the cached real
 *      `SymbolGeometry` + `ResolvedDeviceInfo` from `preview_only`, applies optional coordinate /
 *      rotation / wire overrides + automatic 2-pin 180° orientation alignment, runs the EXACT
 *      production `connectSchematicNets` engine (2D orthogonal A* router + power/GND flag avoider
 *      + NetPort placer + Draft-Judge + objective overlap/pin-bend detectors), and renders a
 *      crisp high-DPI local PNG (~50 ms) with coordinate axes and red defect overlays.
 *   2. `commitSchBlockSandbox`: lands the verified sandbox snapshot (components with cleaned
 *      passive values + exact routed polylines + flags + NetPorts) atomically onto EasyEDA Pro at
 *      its Bottom-Left First-Quadrant slot, auto-enlarging A4->A3->A2 toward top-right (+X,+Y)
 *      only when needed and never moving already-landed blocks.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { EdaBridge } from '../bridge/edaBridge.js';
import {
  SHEET_PRESETS,
  bboxesOverlap,
  dirVectorFromRotation,
  estimateComponentTextBBoxes,
  expandBBox,
  mergeBBoxes,
  normalizeRotation90,
  roundHalf,
  segmentIntersectsRect,
  snapOriginToPinGrid,
  transformLocalBBox,
  transformLocalPoint,
  type BBox,
  type Point2D,
  type SheetSafeArea,
  type SymbolGeometry,
} from './edaGeometry.js';
import {
  configureSchematicPageProperties,
  ensureTargetSchematicPage,
} from './edaInspectService.js';
import {
  classifyPowerOrGroundNet,
  connectSchematicNets,
  ensureNameShowingNetPortBindings,
  flagIdentFromKind,
  getCachedDraftBlueprint,
  placeSchematicComponents,
  resolveDraftPageCacheKey,
  resolvePassiveDisplayName,
  shouldAutoLabelLocalDirectNet,
  type CachedPageDraftBlueprint,
  type ConnectSchematicInput,
  type PlaceComponentInput,
  type ResolvedDeviceInfo,
} from './edaSchematicWriteService.js';
import {
  autoOrient2PinSlots,
  type DraftNetInput,
  type DraftPlannedSlot,
} from './schNeuralAdvisor.js';

const require = createRequire(import.meta.url);

// ---------------------------------------------------------------------------
// Public Types
// ---------------------------------------------------------------------------

export interface SchBlockSandboxOverride {
  ref: string;
  x?: number;
  y?: number;
  rotation?: number;
  mirror?: boolean;
}

export interface SchBlockWireOverride {
  net: string;
  points: Array<[number, number] | number[]>;
  /** Optional override for displaying the wire net name (default: auto — omit on ordinary local ties, 1 horizontal label on key buses). */
  show_label?: boolean;
}

export interface SchBlockWorkItem {
  name: string;
  kind: 'nets' | 'flags' | 'ports';
  pins: string[];
  dir?: 'IN' | 'OUT' | 'BI';
}

export interface SchBlockSandboxInput {
  target_page?: string;
  block_id: number;
  refs: string[];
  work?: SchBlockWorkItem[];
  overrides?: SchBlockSandboxOverride[];
  wire_paths?: SchBlockWireOverride[];
  /** Optional Chinese module frame title rendered above the dashed frame (auto-synthesized if omitted) */
  block_title?: string;
  /** Optional concise 1-line module description rendered under the title (auto-synthesized if omitted) */
  block_description?: string;
  block_color?: string;
  auto_orient_2pin?: boolean;
  avoid_committed?: boolean;
  cwd?: string;
  /** Optional explicit cache override for headless tests / preview scripts */
  cached_blueprint?: CachedPageDraftBlueprint;
  /** Optional existing committed block boxes to avoid */
  committed_boxes?: BBox[];
}

export interface SchSandboxComponentState {
  ref: string;
  primitiveId: string;
  x: number;
  y: number;
  rotation: 0 | 90 | 180 | 270;
  mirror: boolean;
  lcsc?: string;
  eda_device_uuid?: string;
  library_uuid?: string;
  value?: string;
  displayName: string;
  dnp?: boolean;
  add_into_pcb?: boolean;
  sub_part?: string;
  bodyBBox: BBox;
  fullBBox: BBox;
  pins: Array<{ pinNumber: string; pinName: string; x: number; y: number; rotation: 0 | 90 | 180 | 270 }>;
}

export interface SchSandboxWireState {
  primitiveId: string;
  net: string;
  line: number[];
}

export interface SchSandboxFlagState {
  primitiveId: string;
  kind: 'VCC' | 'GND' | 'AGND' | 'PGND';
  net: string;
  x: number;
  y: number;
  rotation: 0 | 90 | 180 | 270;
}

export interface SchSandboxPortState {
  primitiveId: string;
  dir: 'IN' | 'OUT' | 'BI';
  net: string;
  x: number;
  y: number;
  rotation: 0 | 90 | 180 | 270;
}

export interface SchSandboxDefectOverlay {
  kind: 'overlap' | 'pin_bend' | 'body_cross' | 'route_fail';
  label: string;
  detail: string;
  box: BBox;
}

export interface SchBlockSandboxSnapshot {
  block_id: number;
  pageKey: string;
  refs: string[];
  block_title: string;
  block_description: string;
  block_color: string;
  frame_bbox: BBox;
  components: SchSandboxComponentState[];
  wires: SchSandboxWireState[];
  flags: SchSandboxFlagState[];
  ports: SchSandboxPortState[];
  connectInput: ConnectSchematicInput;
  bbox: BBox;
  clean: boolean;
  issues: string[];
  defects: SchSandboxDefectOverlay[];
  auto_flipped_2pin: string[];
  shifted_from_committed?: { dx: number; dy: number };
  sheet_size: string;
  exceeds_current_sheet: boolean;
  suggested_sheet_size?: string;
  draft_judge_index?: number;
  preview_png_base64?: string;
  preview_png_path?: string;
  createdAt: number;
}

export interface SchBlockSandboxResult {
  ok: boolean;
  error?: string;
  unresolved_symbols?: string[];
  block_id: number;
  refs: string[];
  clean: boolean;
  issues: string[];
  auto_flipped_2pin: string[];
  shifted_from_committed?: { dx: number; dy: number };
  placements: Array<{
    ref: string;
    x: number;
    y: number;
    rotation: number;
    value: string;
    requested_xy?: [number, number];
    snapped_delta?: [number, number];
    snap_reason?: string;
  }>;
  counts: { components: number; wires: number; flags: number; ports: number };
  bbox: [number, number, number, number];
  sheet_size: string;
  exceeds_current_sheet: boolean;
  suggested_sheet_size?: string;
  draft_judge_index?: number;
  preview_png_base64?: string;
  preview_png_path?: string;
  tip: string;
}

export interface SchBlockCommitInput {
  target_page?: string;
  block_id: number;
  refs?: string[];
  work?: SchBlockWorkItem[];
  overrides?: SchBlockSandboxOverride[];
  wire_paths?: SchBlockWireOverride[];
  block_title?: string;
  block_description?: string;
  block_color?: string;
  /** Set false to skip drawing the dashed module frame + title/description (default true) */
  draw_frame?: boolean;
  auto_enlarge_sheet?: boolean;
  force?: boolean;
  cwd?: string;
}

export interface SchBlockCommitResult {
  ok: boolean;
  error?: string;
  blocked_by_sandbox?: boolean;
  block_id: number;
  refs: string[];
  block_title?: string;
  block_description?: string;
  placed_count: number;
  wires_created: number;
  flags_created: number;
  ports_created: number;
  frame_drawn?: boolean;
  committed_mode?: 'exact_sandbox' | 'live_reroute_fallback';
  auto_enlarged_sheet?: string;
  bbox?: [number, number, number, number];
  issues?: string[];
  preview_png_base64?: string;
  preview_png_path?: string;
  placed?: Array<{ ref: string; x: number; y: number; rotation: number; primitive_id?: string }>;
  tip?: string;
}

// ---------------------------------------------------------------------------
// In-Memory Sandbox Snapshot & Committed Block Registry (per page)
// ---------------------------------------------------------------------------

const sandboxSnapshots = new Map<string, SchBlockSandboxSnapshot>();
const committedBoxesByPage = new Map<string, Map<number, BBox>>();

function snapKey(pageKey: string, blockId: number): string {
  return `${pageKey.trim().toLowerCase() || 'default'}::${blockId}`;
}

export function clearSchSandboxCache(pageKey?: string): void {
  if (!pageKey) {
    sandboxSnapshots.clear();
    committedBoxesByPage.clear();
    return;
  }
  const norm = pageKey.trim().toLowerCase() || 'default';
  for (const k of sandboxSnapshots.keys()) {
    if (k.startsWith(`${norm}::`)) sandboxSnapshots.delete(k);
  }
  committedBoxesByPage.delete(norm);
}

export function getSchBlockSandboxSnapshot(
  pageKey: string,
  blockId: number,
): SchBlockSandboxSnapshot | undefined {
  return sandboxSnapshots.get(snapKey(pageKey, blockId));
}

export function recordCommittedBlockBBox(pageKey: string, blockId: number, box: BBox): void {
  const norm = pageKey.trim().toLowerCase() || 'default';
  let map = committedBoxesByPage.get(norm);
  if (!map) {
    map = new Map();
    committedBoxesByPage.set(norm, map);
  }
  map.set(blockId, box);
}

// ---------------------------------------------------------------------------
// In-Memory VirtualSchBridge — executes exact production `connectSchematicNets`
// ---------------------------------------------------------------------------

function kindFromFlagIdent(ident: string, net: string): 'VCC' | 'GND' | 'AGND' | 'PGND' {
  const up = ident.trim().toLowerCase();
  if (up === 'analogground' || up === 'agnd') return 'AGND';
  if (up === 'protectground' || up === 'pgnd') return 'PGND';
  if (up === 'ground' || up === 'gnd') return 'GND';
  if (up === 'power' || up === 'vcc') return 'VCC';
  return classifyPowerOrGroundNet(net) ?? 'VCC';
}

interface VirtualSchCanvasState {
  parts: SchSandboxComponentState[];
  wires: SchSandboxWireState[];
  flags: SchSandboxFlagState[];
  ports: SchSandboxPortState[];
  bridge: EdaBridge;
}

function createVirtualSchBridge(
  parts: SchSandboxComponentState[],
  safeArea: SheetSafeArea,
  pageName: string,
  pageUuid: string,
): VirtualSchCanvasState {
  const wires: SchSandboxWireState[] = [];
  const flags: SchSandboxFlagState[] = [];
  const ports: SchSandboxPortState[] = [];
  let seq = 1;

  const sheetW = safeArea.sheet_size?.width ?? 1655;
  const sheetH = safeArea.sheet_size?.height ?? 1170;
  const sheetSize = safeArea.page_size || 'A3';
  const sheetPrim = {
    primitiveId: 'vsb_sheet',
    componentType: 'sheet',
    x: 0,
    y: 0,
    otherProperty: { Size: sheetSize, Width: sheetW, Height: sheetH },
  };

  const toRawPart = (p: SchSandboxComponentState) => ({
    primitiveId: p.primitiveId,
    componentType: 'part',
    designator: p.ref,
    name: p.displayName,
    x: p.x,
    y: p.y,
    rotation: p.rotation,
    mirror: p.mirror,
  });

  const toRawFlag = (f: SchSandboxFlagState) => ({
    primitiveId: f.primitiveId,
    componentType: 'netflag',
    kind: f.kind,
    net: f.net,
    name: f.net,
    x: f.x,
    y: f.y,
    rotation: f.rotation,
    mirror: false,
  });

  const toRawPort = (p: SchSandboxPortState) => ({
    primitiveId: p.primitiveId,
    componentType: 'netport',
    direction: p.dir,
    net: p.net,
    name: p.net,
    x: p.x,
    y: p.y,
    rotation: p.rotation,
    mirror: false,
  });

  const bridge = {
    async callEda(method: string, args: unknown[] = []): Promise<unknown> {
      switch (method) {
        case 'dmt_SelectControl.getCurrentDocumentInfo':
          return { documentType: 1, uuid: pageUuid, name: pageName };
        case 'dmt_Schematic.getCurrentSchematicPageInfo':
          return {
            uuid: pageUuid,
            name: pageName,
            schematicName: 'Sandbox',
            showTitleBlock: false,
            titleBlockData: {
              Size: { value: sheetSize },
              Width: { value: sheetW },
              Height: { value: sheetH },
              Border: { value: '1' },
            },
          };
        case 'sch_Document.getCurrentPageInfo':
          return { uuid: pageUuid, name: pageName, sheetSize: { width: sheetW, height: sheetH } };
        case 'sch_PrimitiveComponent.getAll':
          return [
            sheetPrim,
            ...parts.map(toRawPart),
            ...flags.map(toRawFlag),
            ...ports.map(toRawPort),
          ];
        case 'sch_PrimitiveComponent.getAllPinsByPrimitiveId': {
          const pid = String(args[0] ?? '');
          const hit = parts.find((p) => p.primitiveId === pid);
          return hit ? hit.pins : [];
        }
        case 'sch_PrimitiveWire.getAll':
          return wires.map((w) => ({ primitiveId: w.primitiveId, line: [...w.line], net: w.net }));
        case 'sch_PrimitiveWire.create': {
          const rawLine = args[0];
          const flat: number[] = Array.isArray(rawLine)
            ? rawLine.flatMap((v) => (Array.isArray(v) ? v.map(Number) : [Number(v)]))
            : [];
          const net = typeof args[1] === 'string' ? args[1] : '';
          const rec: SchSandboxWireState = { primitiveId: `vsb_w_${seq++}`, net, line: flat };
          wires.push(rec);
          return rec;
        }
        case 'sch_PrimitiveWire.delete': {
          const ids = new Set((Array.isArray(args[0]) ? args[0] : [args[0]]).map(String));
          for (let i = wires.length - 1; i >= 0; i--) {
            if (ids.has(wires[i].primitiveId)) wires.splice(i, 1);
          }
          return true;
        }
        case 'sch_PrimitiveComponent.createNetFlag': {
          const ident = String(args[0] ?? 'Power');
          const net = String(args[1] ?? '');
          const x = roundHalf(Number(args[2] ?? 0));
          const y = roundHalf(Number(args[3] ?? 0));
          const edaRot = Number(args[4] ?? 0);
          // EasyEDA createNetFlag receives CW degrees -> convert back to stored CCW degrees
          const storedRot = normalizeRotation90((360 - edaRot) % 360);
          const rec: SchSandboxFlagState = {
            primitiveId: `vsb_f_${seq++}`,
            kind: kindFromFlagIdent(ident, net),
            net,
            x,
            y,
            rotation: storedRot,
          };
          flags.push(rec);
          return toRawFlag(rec);
        }
        case 'sch_PrimitiveComponent.createNetPort': {
          const rawDir = String(args[0] ?? 'BI').toUpperCase();
          const dir: 'IN' | 'OUT' | 'BI' =
            rawDir === 'IN' ? 'IN' : rawDir === 'OUT' ? 'OUT' : 'BI';
          const net = String(args[1] ?? '');
          const x = roundHalf(Number(args[2] ?? 0));
          const y = roundHalf(Number(args[3] ?? 0));
          const edaRot = Number(args[4] ?? 0);
          const storedRot = normalizeRotation90((360 - edaRot) % 360);
          const rec: SchSandboxPortState = {
            primitiveId: `vsb_p_${seq++}`,
            dir,
            net,
            x,
            y,
            rotation: storedRot,
          };
          ports.push(rec);
          return toRawPort(rec);
        }
        case 'sch_PrimitiveComponent.modify': {
          const pid = String(args[0] ?? '');
          const patch = (args[1] ?? {}) as Record<string, unknown>;
          const f = flags.find((x) => x.primitiveId === pid);
          if (f) {
            if (typeof patch.rotation === 'number') f.rotation = normalizeRotation90(patch.rotation);
            if (typeof patch.x === 'number') f.x = roundHalf(patch.x);
            if (typeof patch.y === 'number') f.y = roundHalf(patch.y);
            return toRawFlag(f);
          }
          const pt = ports.find((x) => x.primitiveId === pid);
          if (pt) {
            if (typeof patch.rotation === 'number') pt.rotation = normalizeRotation90(patch.rotation);
            if (typeof patch.x === 'number') pt.x = roundHalf(patch.x);
            if (typeof patch.y === 'number') pt.y = roundHalf(patch.y);
            return toRawPort(pt);
          }
          return undefined;
        }
        case 'sch_PrimitiveComponent.delete': {
          const ids = new Set((Array.isArray(args[0]) ? args[0] : [args[0]]).map(String));
          for (let i = flags.length - 1; i >= 0; i--) {
            if (ids.has(flags[i].primitiveId)) flags.splice(i, 1);
          }
          for (let i = ports.length - 1; i >= 0; i--) {
            if (ids.has(ports[i].primitiveId)) ports.splice(i, 1);
          }
          return true;
        }
        case 'lib_Device.search':
          return [];
        default:
          return undefined;
      }
    },
  } as unknown as EdaBridge;

  return { parts, wires, flags, ports, bridge };
}

// ---------------------------------------------------------------------------
// Helpers: Build Work, Build Components, Detect Body Crossings, Measure BBox
// ---------------------------------------------------------------------------

function buildDisplayValue(
  ref: string,
  spec: PlaceComponentInput | undefined,
  dev: ResolvedDeviceInfo | undefined,
): string {
  const cleaned = resolvePassiveDisplayName(
    ref,
    {
      name: '={制造商编号}',
      manufacturerId: dev?.name,
      otherProperty: dev?.otherProperty,
    },
    {
      name: dev?.name,
      defaultValue: dev?.defaultValue,
      description: dev?.description,
      otherProperty: dev?.otherProperty,
    },
    spec?.value,
  );
  if (cleaned === '={Value}') {
    const ov = dev?.otherProperty?.Value ?? dev?.defaultValue ?? spec?.value;
    if (typeof ov === 'string' && ov.trim()) return ov.trim();
  }
  if (cleaned && cleaned !== '={Value}') return cleaned;
  return (spec?.value || dev?.defaultValue || dev?.name || '').trim();
}

function buildSandboxComponent(
  ref: string,
  pid: string,
  x: number,
  y: number,
  rotation: 0 | 90 | 180 | 270,
  mirror: boolean,
  geom: SymbolGeometry | undefined,
  spec: PlaceComponentInput | undefined,
  dev: ResolvedDeviceInfo | undefined,
): SchSandboxComponentState {
  const safeGeom: SymbolGeometry = geom ?? {
    symbolUuid: ref,
    bodyBBox: { minX: -15, minY: -10, maxX: 15, maxY: 10 },
    fullBBox: { minX: -25, minY: -10, maxX: 25, maxY: 10 },
    pins: [
      { pinNumber: '1', pinName: '1', x: -25, y: 0, rotation: 180, side: 'left', length: 10 },
      { pinNumber: '2', pinName: '2', x: 25, y: 0, rotation: 0, side: 'right', length: 10 },
    ],
  };
  // Match `placeSchematicComponents` exact pin-grid snapping (critical for half-grid EasyEDA symbols like SW1/SW2/CD4060!)
  const snapped = snapOriginToPinGrid(x, y, safeGeom, rotation, mirror);
  const sx = snapped.x;
  const sy = snapped.y;
  const bodyBBox = transformLocalBBox(safeGeom.bodyBBox, sx, sy, rotation, mirror);
  const fullBBox = transformLocalBBox(safeGeom.fullBBox, sx, sy, rotation, mirror);
  const pins = safeGeom.pins.map((gp) => {
    const wp = transformLocalPoint(gp.x, gp.y, sx, sy, rotation, mirror);
    let wRot = normalizeRotation90(gp.rotation + rotation);
    if (mirror && (wRot === 0 || wRot === 180)) wRot = normalizeRotation90(wRot + 180);
    return {
      pinNumber: gp.pinNumber,
      pinName: gp.pinName,
      x: wp.x,
      y: wp.y,
      rotation: wRot,
    };
  });
  return {
    ref,
    primitiveId: pid,
    x: roundHalf(sx),
    y: roundHalf(sy),
    rotation,
    mirror,
    lcsc: spec?.lcsc,
    eda_device_uuid: spec?.eda_device_uuid ?? dev?.uuid,
    library_uuid: spec?.library_uuid ?? dev?.libraryUuid,
    value: spec?.value,
    displayName: buildDisplayValue(ref, spec, dev),
    dnp: spec?.dnp,
    add_into_pcb: spec?.add_into_pcb,
    sub_part: spec?.sub_part,
    bodyBBox,
    fullBBox,
    pins,
  };
}

function deriveWorkFromBlueprint(
  refs: readonly string[],
  cached: CachedPageDraftBlueprint,
): SchBlockWorkItem[] {
  const refSet = new Set(refs.map((r) => r.toUpperCase()));
  const guide = cached.blueprint.wiring_guide;
  const work: SchBlockWorkItem[] = [];

  for (const pf of guide.power_flags) {
    const localPins = pf.pins.filter((p) => refSet.has(p.split('.')[0].toUpperCase()));
    if (localPins.length > 0) {
      work.push({ name: pf.net, kind: 'flags', pins: localPins });
    }
  }
  for (const np of guide.net_ports) {
    const localPins = np.pins.filter((p) => refSet.has(p.split('.')[0].toUpperCase()));
    if (localPins.length > 0) {
      work.push({ name: np.net, kind: 'ports', pins: localPins, dir: 'BI' });
    }
  }
  for (const dw of guide.direct_wires) {
    const localPins = dw.pins.filter((p) => refSet.has(p.split('.')[0].toUpperCase()));
    if (localPins.length >= 2) {
      work.push({ name: dw.net, kind: 'nets', pins: localPins });
    }
  }
  return work;
}

function workToConnectInput(
  work: readonly SchBlockWorkItem[],
  manualWireNets: ReadonlySet<string>,
): ConnectSchematicInput {
  const nets: NonNullable<ConnectSchematicInput['nets']> = [];
  const flags: NonNullable<ConnectSchematicInput['flags']> = [];
  const ports: NonNullable<ConnectSchematicInput['ports']> = [];

  for (const item of work) {
    if (item.pins.length === 0) continue;
    if (item.kind === 'nets') {
      if (manualWireNets.has(item.name.toUpperCase())) continue;
      if (item.pins.length >= 2) {
        nets.push({ net: item.name, pins: item.pins });
      }
    } else if (item.kind === 'flags') {
      flags.push({ net: item.name, pins: item.pins });
    } else if (item.kind === 'ports') {
      const dir = item.dir ?? 'BI';
      for (const pin of item.pins) {
        ports.push({ net: item.name, pin, dir });
      }
    }
  }

  return {
    ...(nets.length > 0 ? { nets } : {}),
    ...(flags.length > 0 ? { flags } : {}),
    ...(ports.length > 0 ? { ports } : {}),
    use_draft_judge: true,
  };
}

function computeSandboxUnionBBox(
  parts: readonly SchSandboxComponentState[],
  wires: readonly SchSandboxWireState[],
  flags: readonly SchSandboxFlagState[],
  ports: readonly SchSandboxPortState[],
): BBox {
  const boxes: BBox[] = [];
  for (const p of parts) {
    boxes.push(p.fullBBox);
    const tboxes = estimateComponentTextBBoxes(p.bodyBBox, p.fullBBox, p.pins.length, p.ref, p.displayName);
    boxes.push(...tboxes);
  }
  for (const w of wires) {
    for (let i = 0; i + 1 < w.line.length; i += 2) {
      const x = w.line[i];
      const y = w.line[i + 1];
      boxes.push({ minX: x - 3, minY: y - 3, maxX: x + 3, maxY: y + 3 });
    }
  }
  for (const f of flags) {
    const outDir = f.kind === 'VCC' ? normalizeRotation90(f.rotation + 90) : normalizeRotation90(f.rotation + 270);
    const v = dirVectorFromRotation(outDir);
    const labelW = Math.max(20, f.net.length * 5.5);
    const tipX = f.x + v.dx * 22;
    const tipY = f.y + v.dy * 22;
    boxes.push({
      minX: Math.min(f.x, tipX) - (f.kind === 'VCC' ? labelW / 2 : 12),
      minY: Math.min(f.y, tipY) - 12,
      maxX: Math.max(f.x, tipX) + (f.kind === 'VCC' ? labelW / 2 : 12),
      maxY: Math.max(f.y, tipY) + (f.kind === 'VCC' ? 14 : 10),
    });
  }
  for (const pt of ports) {
    const outDir = pt.dir === 'IN' ? normalizeRotation90(pt.rotation + 180) : normalizeRotation90(pt.rotation);
    const v = dirVectorFromRotation(outDir);
    const ext = 24 + pt.net.length * 6.2;
    const x2 = pt.x + v.dx * ext;
    const y2 = pt.y + v.dy * ext;
    boxes.push({
      minX: Math.min(pt.x, x2) - 8,
      minY: Math.min(pt.y, y2) - 10,
      maxX: Math.max(pt.x, x2) + 8,
      maxY: Math.max(pt.y, y2) + 10,
    });
  }
  return mergeBBoxes(boxes) ?? { minX: 0, minY: 0, maxX: 100, maxY: 100 };
}

function detectWireBodyIntrusions(
  parts: readonly SchSandboxComponentState[],
  wires: readonly SchSandboxWireState[],
): SchSandboxDefectOverlay[] {
  const overlays: SchSandboxDefectOverlay[] = [];
  for (const w of wires) {
    for (let i = 0; i + 3 < w.line.length; i += 2) {
      const a: Point2D = { x: w.line[i], y: w.line[i + 1] };
      const b: Point2D = { x: w.line[i + 2], y: w.line[i + 3] };
      if (Math.hypot(b.x - a.x, b.y - a.y) < 1) continue;
      for (const p of parts) {
        // Shrink body slightly so tangent pin-edge touches don't false-alarm
        const inner: BBox = {
          minX: p.bodyBBox.minX + 2,
          minY: p.bodyBBox.minY + 2,
          maxX: p.bodyBBox.maxX - 2,
          maxY: p.bodyBBox.maxY - 2,
        };
        if (inner.maxX <= inner.minX || inner.maxY <= inner.minY) continue;
        // Skip if segment endpoint is a pin of this exact component
        const startsAtOwnPin = p.pins.some(
          (pin) =>
            (Math.abs(pin.x - a.x) <= 1 && Math.abs(pin.y - a.y) <= 1) ||
            (Math.abs(pin.x - b.x) <= 1 && Math.abs(pin.y - b.y) <= 1),
        );
        if (startsAtOwnPin) continue;
        if (segmentIntersectsRect(a, b, inner)) {
          overlays.push({
            kind: 'body_cross',
            label: `WIRE>${p.ref}`,
            detail: `导线 ${w.net || '(unnamed)'} 穿过器件 ${p.ref} 本体`,
            box: p.bodyBBox,
          });
        }
      }
    }
  }
  return overlays;
}

function deriveDefaultBlockMeta(
  blockId: number,
  parts: readonly SchSandboxComponentState[],
  ports: readonly SchSandboxPortState[],
): { title: string; description: string } {
  const refs = parts.map((p) => p.ref);
  const hasUsb = parts.some((p) => /^J\d/i.test(p.ref) && /USB|TYPE.?C/i.test(p.displayName));
  const hasXtal = parts.some((p) => /^Y\d/i.test(p.ref));
  const hasSw = parts.some((p) => /^SW\d/i.test(p.ref));
  const hasLedOnly =
    parts.length <= 3 &&
    parts.some((p) => /^(?:D|LED)\d/i.test(p.ref)) &&
    !parts.some((p) => /^(?:U|J)\d/i.test(p.ref));
  const mainIcs = parts.filter((p) => /^(?:U|J)\d/i.test(p.ref));

  let title = `功能模块 #${blockId}`;
  if (hasUsb) title = '电源输入与滤波保护';
  else if (hasXtal) title = '晶振与时基产生';
  else if (hasSw) title = '复位与按键消抖';
  else if (hasLedOnly) title = '电源状态指示';
  else if (mainIcs.length > 0) title = `${mainIcs[0].ref} ${mainIcs[0].displayName || '功能单元'}`.trim();

  const segments: string[] = [];
  if (mainIcs.length > 0) {
    segments.push(mainIcs.map((ic) => `${ic.ref}(${ic.displayName || ic.ref})`).join(' + '));
  } else {
    segments.push(refs.slice(0, 6).join(' / '));
  }
  const portNames = Array.from(new Set(ports.map((p) => p.net))).slice(0, 4);
  if (portNames.length > 0) {
    segments.push(`接口端口: ${portNames.join(', ')}`);
  }
  segments.push(`共 ${parts.length} 颗器件`);
  return { title, description: segments.join(' | ') };
}

function computeBlockFrameBBox(contentBBox: BBox): BBox {
  const snap10 = (v: number) => Math.round(v / 10) * 10;
  const padX = 25;
  const padY = 22;
  return {
    minX: snap10(contentBBox.minX - padX),
    minY: snap10(contentBBox.minY - padY),
    maxX: snap10(contentBBox.maxX + padX),
    maxY: snap10(contentBBox.maxY + padY),
  };
}

function sanitizeCanvasAscii(text: string): string {
  return text
    .replace(/Ω/g, 'R')
    .replace(/[µμ]/g, 'u')
    .replace(/[^\x20-\x7E]/g, '')
    .trim();
}

// ---------------------------------------------------------------------------
// High-DPI Crisp Schematic Block PNG Renderer (~50ms via @napi-rs/canvas)
// ---------------------------------------------------------------------------

export function renderSchBlockSandboxPng(
  snapshot: Pick<
    SchBlockSandboxSnapshot,
    | 'block_id'
    | 'components'
    | 'wires'
    | 'flags'
    | 'ports'
    | 'bbox'
    | 'clean'
    | 'issues'
    | 'defects'
    | 'sheet_size'
    | 'exceeds_current_sheet'
  > & { frame_bbox?: BBox; block_color?: string },
): string | undefined {
  let createCanvas: ((w: number, h: number) => any) | undefined;
  try {
    ({ createCanvas } = require('@napi-rs/canvas'));
  } catch {
    return undefined;
  }
  if (!createCanvas) return undefined;

  const pad = 75;
  const minX = Math.floor((snapshot.bbox.minX - pad) / 50) * 50;
  const maxX = Math.ceil((snapshot.bbox.maxX + pad) / 50) * 50;
  const minY = Math.floor((snapshot.bbox.minY - pad) / 50) * 50;
  const maxY = Math.ceil((snapshot.bbox.maxY + pad) / 50) * 50;

  const spanW = Math.max(260, maxX - minX);
  const spanH = Math.max(200, maxY - minY);
  const maxPxW = 1480;
  const maxPxH = 980;
  const headerH = 44;
  const marginL = 52;
  const marginB = 34;
  const marginR = 20;
  const marginT = 16;

  const scale = Math.min(
    2.1,
    Math.max(0.85, Math.min((maxPxW - marginL - marginR) / spanW, (maxPxH - headerH - marginT - marginB) / spanH)),
  );
  const canvasW = Math.round(spanW * scale + marginL + marginR);
  const canvasH = Math.round(spanH * scale + headerH + marginT + marginB);

  const canvas = createCanvas(canvasW, canvasH);
  const ctx = canvas.getContext('2d');

  const toX = (sx: number) => marginL + (sx - minX) * scale;
  const toY = (sy: number) => headerH + marginT + (maxY - sy) * scale;

  // White background
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, canvasW, canvasH);

  // Header strip
  ctx.fillStyle = snapshot.clean ? '#ECFDF5' : '#FEF2F2';
  ctx.fillRect(0, 0, canvasW, headerH);
  ctx.strokeStyle = snapshot.clean ? '#10B981' : '#EF4444';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(0, headerH);
  ctx.lineTo(canvasW, headerH);
  ctx.stroke();

  ctx.fillStyle = snapshot.clean ? '#065F46' : '#991B1B';
  ctx.font = 'bold 15px sans-serif';
  const statusTag = snapshot.clean ? 'CLEAN' : `${snapshot.issues.length} ISSUE(S)`;
  const sheetTag = snapshot.exceeds_current_sheet
    ? `${snapshot.sheet_size} (+X/+Y -> expand)`
    : `${snapshot.sheet_size} OK`;
  ctx.fillText(
    `SCH SANDBOX Block #${snapshot.block_id} (${snapshot.components.length} parts) | ${statusTag} | ${sheetTag} | BBox:[${Math.round(snapshot.bbox.minX)}..${Math.round(snapshot.bbox.maxX)}, ${Math.round(snapshot.bbox.minY)}..${Math.round(snapshot.bbox.maxY)}]`,
    14,
    27,
  );

  // Coordinate grid (50-unit spacing) + labeled rulers so agent can read exact (x, y)
  ctx.strokeStyle = '#F1F5F9';
  ctx.lineWidth = 1;
  ctx.fillStyle = '#64748B';
  ctx.font = '10px sans-serif';
  for (let gx = minX; gx <= maxX; gx += 50) {
    const px = toX(gx);
    ctx.beginPath();
    ctx.moveTo(px, headerH + marginT);
    ctx.lineTo(px, canvasH - marginB);
    ctx.stroke();
    ctx.fillText(String(gx), px - 10, canvasH - 12);
  }
  for (let gy = minY; gy <= maxY; gy += 50) {
    const py = toY(gy);
    ctx.beginPath();
    ctx.moveTo(marginL, py);
    ctx.lineTo(canvasW - marginR, py);
    ctx.stroke();
    ctx.fillText(String(gy), 6, py + 4);
  }

  // Draw dashed blue module frame preview (matches EasyEDA Pro region_box 1:1!)
  if (snapshot.frame_bbox) {
    const fb = snapshot.frame_bbox;
    ctx.save();
    ctx.strokeStyle = snapshot.block_color || '#2563EB';
    ctx.lineWidth = 1.4;
    ctx.setLineDash([7, 5]);
    const fx = toX(fb.minX);
    const fy = toY(fb.maxY);
    const fw = (fb.maxX - fb.minX) * scale;
    const fh = (fb.maxY - fb.minY) * scale;
    ctx.strokeRect(fx, fy, fw, fh);
    ctx.setLineDash([]);
    ctx.restore();
  }

  // Draw real A* orthogonal wires + collect junction points
  ctx.strokeStyle = '#15803D';
  ctx.lineWidth = Math.max(1.8, 1.5 * scale);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  const endpointCounts = new Map<string, { x: number; y: number; count: number }>();
  const allSegs: Array<{ ax: number; ay: number; bx: number; by: number }> = [];

  for (const w of snapshot.wires) {
    if (w.line.length < 4) continue;
    ctx.beginPath();
    ctx.moveTo(toX(w.line[0]), toY(w.line[1]));
    for (let i = 2; i + 1 < w.line.length; i += 2) {
      const ax = w.line[i - 2];
      const ay = w.line[i - 1];
      const bx = w.line[i];
      const by = w.line[i + 1];
      ctx.lineTo(toX(bx), toY(by));
      allSegs.push({ ax, ay, bx, by });
      for (const [px, py] of [
        [ax, ay],
        [bx, by],
      ]) {
        const k = `${roundHalf(px)},${roundHalf(py)}`;
        const e = endpointCounts.get(k) ?? { x: px, y: py, count: 0 };
        e.count++;
        endpointCounts.set(k, e);
      }
    }
    ctx.stroke();
    // WYSIWYG wire net label preview (only rendered when EasyEDA Pro will actually stamp a net name)
    if (w.net && w.line.length >= 4) {
      const ax = w.line[0], ay = w.line[1], bx = w.line[2], by = w.line[3];
      const isHoriz = Math.abs(ay - by) <= 0.5;
      const mx = toX((ax + bx) / 2);
      const my = toY((ay + by) / 2);
      const lbl = sanitizeCanvasAscii(w.net);
      ctx.save();
      ctx.fillStyle = '#1D4ED8';
      ctx.font = `${Math.max(8, Math.round(6.8 * scale))}px sans-serif`;
      if (isHoriz) {
        const tw = ctx.measureText(lbl).width;
        ctx.fillText(lbl, mx - tw / 2, my - Math.max(3, 2.2 * scale));
      } else {
        ctx.translate(mx - Math.max(3, 2.2 * scale), my);
        ctx.rotate(-Math.PI / 2);
        const tw = ctx.measureText(lbl).width;
        ctx.fillText(lbl, -tw / 2, 0);
      }
      ctx.restore();
    }
  }

  // Draw junction dots at 3+ way wire nodes or T-taps
  ctx.fillStyle = '#15803D';
  for (const node of endpointCounts.values()) {
    let isTee = node.count >= 3;
    if (!isTee && node.count >= 1) {
      for (const seg of allSegs) {
        if (Math.abs(seg.ax - seg.bx) < 0.5 && Math.abs(node.x - seg.ax) < 0.5) {
          if (node.y > Math.min(seg.ay, seg.by) + 1 && node.y < Math.max(seg.ay, seg.by) - 1) {
            isTee = true;
            break;
          }
        } else if (Math.abs(seg.ay - seg.by) < 0.5 && Math.abs(node.y - seg.ay) < 0.5) {
          if (node.x > Math.min(seg.ax, seg.bx) + 1 && node.x < Math.max(seg.ax, seg.bx) - 1) {
            isTee = true;
            break;
          }
        }
      }
    }
    if (isTee) {
      ctx.beginPath();
      ctx.arc(toX(node.x), toY(node.y), Math.max(3, 2.5 * scale), 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // Draw components (body, pins, pin numbers/names, Ref & cleaned display Value)
  for (const c of snapshot.components) {
    const bx1 = toX(c.bodyBBox.minX);
    const by1 = toY(c.bodyBBox.maxY);
    const bw = Math.max(6, (c.bodyBBox.maxX - c.bodyBBox.minX) * scale);
    const bh = Math.max(6, (c.bodyBBox.maxY - c.bodyBBox.minY) * scale);

    ctx.fillStyle = c.pins.length >= 3 ? '#FFFBEB' : '#FEF2F2';
    ctx.strokeStyle = '#991B1B';
    ctx.lineWidth = Math.max(1.4, 1.1 * scale);
    ctx.fillRect(bx1, by1, bw, bh);
    ctx.strokeRect(bx1, by1, bw, bh);

    // Pins
    for (const p of c.pins) {
      const px = toX(p.x);
      const py = toY(p.y);
      const clx = Math.max(c.bodyBBox.minX, Math.min(c.bodyBBox.maxX, p.x));
      const cly = Math.max(c.bodyBBox.minY, Math.min(c.bodyBBox.maxY, p.y));
      ctx.strokeStyle = '#991B1B';
      ctx.lineWidth = Math.max(1.4, 1.0 * scale);
      ctx.beginPath();
      ctx.moveTo(toX(clx), toY(cly));
      ctx.lineTo(px, py);
      ctx.stroke();

      // Pin number label
      ctx.fillStyle = '#7F1D1D';
      ctx.font = `${Math.max(8, Math.round(6.5 * scale))}px sans-serif`;
      const isLeft = p.x < c.bodyBBox.minX - 1;
      const isRight = p.x > c.bodyBBox.maxX + 1;
      const isTop = p.y > c.bodyBBox.maxY + 1;
      const pNum = sanitizeCanvasAscii(p.pinNumber);
      if (isLeft) ctx.fillText(pNum, toX(clx) - 11, py - 2);
      else if (isRight) ctx.fillText(pNum, toX(clx) + 3, py - 2);
      else if (isTop) ctx.fillText(pNum, px + 3, toY(cly) - 3);
      else ctx.fillText(pNum, px + 3, toY(cly) + 9);

      // Pin name inside multi-pin IC body
      if (c.pins.length >= 3 && p.pinName && p.pinName !== p.pinNumber) {
        const pName = sanitizeCanvasAscii(p.pinName).slice(0, 7);
        ctx.fillStyle = '#334155';
        ctx.font = `${Math.max(8, Math.round(6 * scale))}px sans-serif`;
        if (isLeft) ctx.fillText(pName, bx1 + 3, py + 3);
        else if (isRight) {
          const tw = ctx.measureText(pName).width;
          ctx.fillText(pName, bx1 + bw - tw - 3, py + 3);
        }
      }
    }

    // Ref & Value labels
    const refLabel = sanitizeCanvasAscii(c.ref);
    const valLabel = sanitizeCanvasAscii(c.displayName).slice(0, 18);
    ctx.font = `bold ${Math.max(10, Math.round(7.8 * scale))}px sans-serif`;
    ctx.fillStyle = '#1E3A8A';
    if (c.pins.length >= 3) {
      ctx.fillText(refLabel, bx1, by1 - 5);
      if (valLabel) {
        ctx.font = `${Math.max(9, Math.round(7 * scale))}px sans-serif`;
        ctx.fillStyle = '#2563EB';
        ctx.fillText(valLabel, bx1, by1 + bh + Math.max(11, Math.round(9 * scale)));
      }
    } else if (bh > bw) {
      ctx.fillText(refLabel, bx1 + bw + 5, by1 + bh * 0.42);
      if (valLabel) {
        ctx.font = `${Math.max(9, Math.round(7 * scale))}px sans-serif`;
        ctx.fillStyle = '#2563EB';
        ctx.fillText(valLabel, bx1 + bw + 5, by1 + bh * 0.42 + Math.max(11, Math.round(8.5 * scale)));
      }
    } else {
      ctx.fillText(refLabel, bx1, by1 - 4);
      if (valLabel) {
        ctx.font = `${Math.max(9, Math.round(7 * scale))}px sans-serif`;
        ctx.fillStyle = '#2563EB';
        ctx.fillText(valLabel, bx1, by1 + bh + Math.max(11, Math.round(8.5 * scale)));
      }
    }
  }

  // Draw Power & GND Flags
  for (const f of snapshot.flags) {
    const fx = toX(f.x);
    const fy = toY(f.y);
    ctx.strokeStyle = '#B91C1C';
    ctx.lineWidth = Math.max(1.6, 1.2 * scale);

    if (f.kind === 'GND' || f.kind === 'AGND' || f.kind === 'PGND') {
      // GND symbol points DOWN at rotation=0; rotate around anchor
      const rad = (-f.rotation * Math.PI) / 180;
      ctx.save();
      ctx.translate(fx, fy);
      ctx.rotate(rad);
      const s = scale;
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(0, 10 * s);
      ctx.moveTo(-8 * s, 10 * s);
      ctx.lineTo(8 * s, 10 * s);
      ctx.moveTo(-5 * s, 14 * s);
      ctx.lineTo(5 * s, 14 * s);
      ctx.moveTo(-2.5 * s, 18 * s);
      ctx.lineTo(2.5 * s, 18 * s);
      ctx.stroke();
      ctx.restore();
    } else {
      // VCC T-bar points UP at rotation=0
      const rad = (-f.rotation * Math.PI) / 180;
      ctx.save();
      ctx.translate(fx, fy);
      ctx.rotate(rad);
      const s = scale;
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(0, -10 * s);
      ctx.moveTo(-7 * s, -10 * s);
      ctx.lineTo(7 * s, -10 * s);
      ctx.stroke();
      ctx.restore();

      const label = sanitizeCanvasAscii(f.net);
      ctx.fillStyle = '#1D4ED8';
      ctx.font = `bold ${Math.max(9, Math.round(7 * scale))}px sans-serif`;
      const tw = ctx.measureText(label).width;
      const outDir = normalizeRotation90(f.rotation + 90);
      if (outDir === 90) {
        ctx.fillText(label, fx - tw / 2, fy - 14 * scale);
      } else if (outDir === 270) {
        ctx.fillText(label, fx - tw / 2, fy + 20 * scale);
      } else if (outDir === 180) {
        ctx.fillText(label, fx - 14 * scale - tw, fy + 3);
      } else {
        ctx.fillText(label, fx + 14 * scale, fy + 3);
      }
    }
  }

  // Draw NetPorts (BI/OUT: outDir=rot; IN: outDir=rot+180 -> extends strictly outward along outDir!)
  for (const pt of snapshot.ports) {
    const px = toX(pt.x);
    const py = toY(pt.y);
    const s = scale;
    const outDir = pt.dir === 'IN' ? normalizeRotation90(pt.rotation + 180) : normalizeRotation90(pt.rotation);
    // Canvas Y is downward, so CCW math angle `outDir` becomes `-outDir` in canvas radians
    const rad = (-outDir * Math.PI) / 180;
    ctx.save();
    ctx.translate(px, py);
    ctx.rotate(rad);
    ctx.fillStyle = '#FFF7ED';
    ctx.strokeStyle = '#EA580C';
    ctx.lineWidth = Math.max(1.5, 1.1 * s);
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(6 * s, -5 * s);
    ctx.lineTo(22 * s, -5 * s);
    ctx.lineTo(22 * s, 5 * s);
    ctx.lineTo(6 * s, 5 * s);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();

    const label = sanitizeCanvasAscii(pt.net);
    ctx.fillStyle = '#C2410C';
    ctx.font = `bold ${Math.max(9, Math.round(7.2 * scale))}px sans-serif`;
    const tw = ctx.measureText(label).width;
    if (outDir === 0) {
      ctx.fillText(label, px + 25 * s, py + 3);
    } else if (outDir === 180) {
      ctx.fillText(label, px - 25 * s - tw, py + 3);
    } else if (outDir === 90) {
      ctx.fillText(label, px - tw / 2, py - 26 * s);
    } else {
      ctx.fillText(label, px - tw / 2, py + 30 * s);
    }
  }

  // Draw Red Defect Highlights
  for (const d of snapshot.defects) {
    const x1 = toX(d.box.minX - 6);
    const y1 = toY(d.box.maxY + 6);
    const rw = Math.max(16, (d.box.maxX - d.box.minX + 12) * scale);
    const rh = Math.max(16, (d.box.maxY - d.box.minY + 12) * scale);
    ctx.save();
    ctx.fillStyle = 'rgba(220, 38, 38, 0.16)';
    ctx.strokeStyle = '#DC2626';
    ctx.lineWidth = 2;
    ctx.setLineDash([5, 3]);
    ctx.fillRect(x1, y1, rw, rh);
    ctx.strokeRect(x1, y1, rw, rh);
    ctx.setLineDash([]);
    ctx.fillStyle = '#DC2626';
    ctx.font = 'bold 10px sans-serif';
    ctx.fillText(sanitizeCanvasAscii(d.label), x1 + 2, Math.max(headerH + 14, y1 - 3));
    ctx.restore();
  }

  const buf: Buffer = canvas.toBuffer('image/png');
  return buf.toString('base64');
}

// ---------------------------------------------------------------------------
// Main API 1: Run In-Memory Per-Block Sandbox (~50ms, 0 EasyEDA writes)
// ---------------------------------------------------------------------------

export async function sandboxSchBlock(input: SchBlockSandboxInput): Promise<SchBlockSandboxResult> {
  const pageKey = (input.target_page || 'default').trim().toLowerCase();
  const cached = input.cached_blueprint ?? getCachedDraftBlueprint(pageKey);
  if (!cached) {
    return {
      ok: false,
      error: '未找到本页的 Draft 预查缓存，请先调用 eda_sch_place(preview_only=true) 获取真实符号几何。',
      block_id: input.block_id,
      refs: input.refs,
      clean: false,
      issues: ['缺少 preview_only 缓存'],
      auto_flipped_2pin: [],
      placements: [],
      counts: { components: 0, wires: 0, flags: 0, ports: 0 },
      bbox: [0, 0, 0, 0],
      sheet_size: 'A3',
      exceeds_current_sheet: false,
      tip: '请先调用 eda_sch_place(preview_only=true)。',
    };
  }

  const resolvedKey = (cached.pageUuid || cached.pageName || pageKey).trim().toLowerCase() || 'default';
  const safeArea: SheetSafeArea = cached.safeArea ?? {
    has_sheet: true,
    page_size: 'A3',
    show_title_block: false,
    show_border: true,
    sheet_size: { width: 1655, height: 1170 },
    sheet_bbox: { minX: 0, minY: 0, maxX: 1655, maxY: 1170 },
    drawable_bbox: { minX: 25, minY: 25, maxX: 1630, maxY: 1145 },
    recommended_main_area: { minX: 40, minY: 40, maxX: 1615, maxY: 1130 },
  };

  // 0. Guard: NEVER forge generic 2-pin boxes when real symbol geometry could not be resolved!
  // Otherwise sandbox wiring emits dozens of false "未找到端点" errors and misleads the agent.
  const unresolvedRefs: string[] = [];
  for (const rawRef of input.refs) {
    const refUp = rawRef.trim().toUpperCase();
    const g = cached.geomByRef?.get(refUp) ?? cached.geomByRef?.get(rawRef);
    if (!g || !Array.isArray(g.pins) || g.pins.length === 0) {
      unresolvedRefs.push(rawRef);
    }
  }
  if (unresolvedRefs.length > 0) {
    return {
      ok: false,
      error: `符号几何不可用（${unresolvedRefs.join('、')} 未解析到真实引脚几何，拒绝伪造 2 脚方块误导预演）。请改用 eda_sch_place(block_action="place", block_id=${input.block_id}) 实盘落件读取真实引脚后，再调用 eda_sch_connect 连线。`,
      unresolved_symbols: unresolvedRefs,
      block_id: input.block_id,
      refs: input.refs,
      clean: false,
      issues: [`符号几何不可用: ${unresolvedRefs.join(', ')}`],
      auto_flipped_2pin: [],
      placements: [],
      counts: { components: 0, wires: 0, flags: 0, ports: 0 },
      bbox: [0, 0, 0, 0],
      sheet_size: safeArea.page_size || 'A3',
      exceeds_current_sheet: false,
      tip: `本块含无法离线解析符号的器件（${unresolvedRefs.join('、')}），请改用 block_action="place" 实盘落件获取真实引脚后再连线。`,
    };
  }

  const prevSnap = getSchBlockSandboxSnapshot(resolvedKey, input.block_id);
  const prevByRef = new Map((prevSnap?.components ?? []).map((c) => [c.ref.toUpperCase(), c]));
  const overrideByRef = new Map((input.overrides ?? []).map((o) => [o.ref.trim().toUpperCase(), o]));
  const lockedRotRefs = new Set<string>();
  for (const o of input.overrides ?? []) {
    if (typeof o.rotation === 'number') lockedRotRefs.add(o.ref.trim().toUpperCase());
  }

  // 1. Resolve initial slots: explicit override > previous sandbox snapshot > cached Draft slot
  interface DraftSlotCandidate {
    ref: string;
    x: number;
    y: number;
    rotation: 0 | 90 | 180 | 270;
    mirror: boolean;
    value?: string;
    libId?: string;
  }

  const candidates: DraftSlotCandidate[] = [];
  let fallbackX = 120;
  for (const rawRef of input.refs) {
    const refUp = rawRef.trim().toUpperCase();
    const cachedSlot: DraftPlannedSlot | undefined = cached.slotByRef.get(refUp);
    const prevComp = prevByRef.get(refUp);
    const ov = overrideByRef.get(refUp);
    const spec = cached.specByRef?.get(refUp);
    const dev = cached.deviceByRef?.get(refUp);

    const x =
      typeof ov?.x === 'number'
        ? roundHalf(ov.x)
        : prevComp
          ? prevComp.x
          : cachedSlot
            ? cachedSlot.x
            : fallbackX;
    const y =
      typeof ov?.y === 'number'
        ? roundHalf(ov.y)
        : prevComp
          ? prevComp.y
          : cachedSlot
            ? cachedSlot.y
            : 160;
    const rotation = normalizeRotation90(
      typeof ov?.rotation === 'number'
        ? ov.rotation
        : prevComp
          ? prevComp.rotation
          : cachedSlot
            ? cachedSlot.rotation
            : 0,
    );
    const mirror = typeof ov?.mirror === 'boolean' ? ov.mirror : (prevComp?.mirror ?? false);
    candidates.push({
      ref: spec?.ref || cachedSlot?.ref || rawRef,
      x,
      y,
      rotation,
      mirror,
      value: spec?.value ?? dev?.defaultValue,
      libId: dev?.name,
    });
    fallbackX += 90;
  }

  // 2. Auto-orient non-polarized 2-pin passives against actual neighbor pins (eliminates R6/R10/Y1 pretzels!)
  const work = input.work && input.work.length > 0 ? input.work : deriveWorkFromBlueprint(input.refs, cached);
  const blockNetsForOrient: DraftNetInput[] = cached.normalizedNets.length > 0
    ? cached.normalizedNets
    : work.map((w) => ({ name: w.name, pins: w.pins }));
  let autoFlipped: string[] = [];
  if (input.auto_orient_2pin !== false && cached.geomByRef) {
    autoFlipped = autoOrient2PinSlots(candidates, blockNetsForOrient, cached.geomByRef, lockedRotRefs);
  }

  // 3. Build sandbox component instances
  let parts: SchSandboxComponentState[] = candidates.map((c, idx) => {
    const refUp = c.ref.toUpperCase();
    return buildSandboxComponent(
      c.ref,
      `vsb_c_${idx + 1}`,
      c.x,
      c.y,
      c.rotation,
      c.mirror,
      cached.geomByRef?.get(refUp) ?? cached.geomByRef?.get(c.ref),
      cached.specByRef?.get(refUp),
      cached.deviceByRef?.get(refUp),
    );
  });

  // 4. Auto-shift away from already-committed blocks in +X (or +Y next row) if needed (Bottom-Left First-Quadrant rule)
  const committedBoxes: BBox[] = [
    ...(input.committed_boxes ?? []),
    ...Array.from(committedBoxesByPage.get(resolvedKey)?.entries() ?? [])
      .filter(([bid]) => bid !== input.block_id)
      .map(([, b]) => b),
  ];
  let shiftedFromCommitted: { dx: number; dy: number } | undefined;
  if (input.avoid_committed !== false && committedBoxes.length > 0 && parts.length > 0) {
    const preBox = mergeBBoxes(parts.map((p) => p.fullBBox));
    if (preBox) {
      const gap = 85;
      let dx = 0;
      let dy = 0;
      const sheetMaxX = safeArea.drawable_bbox?.maxX ?? 1630;
      for (let attempt = 0; attempt < 8; attempt++) {
        const cur: BBox = {
          minX: preBox.minX + dx,
          minY: preBox.minY + dy,
          maxX: preBox.maxX + dx,
          maxY: preBox.maxY + dy,
        };
        const hit = committedBoxes.find((cb) => bboxesOverlap(expandBBox(cur, gap - 10), cb, false));
        if (!hit) break;
        const nextRightX = Math.ceil((hit.maxX + gap) / 10) * 10;
        if (nextRightX + (cur.maxX - cur.minX) <= sheetMaxX + 200) {
          dx += nextRightX - cur.minX;
        } else {
          // Wrap UP into +Y (first quadrant!)
          const topCommittedY = Math.max(...committedBoxes.map((b) => b.maxY));
          const nextRowY = Math.ceil((topCommittedY + gap) / 10) * 10;
          dx = Math.round((80 - preBox.minX) / 10) * 10;
          dy = nextRowY - preBox.minY;
        }
      }
      if (dx !== 0 || dy !== 0) {
        shiftedFromCommitted = { dx, dy };
        parts = parts.map((p, idx) => {
          const refUp = p.ref.toUpperCase();
          return buildSandboxComponent(
            p.ref,
            `vsb_c_${idx + 1}`,
            p.x + dx,
            p.y + dy,
            p.rotation,
            p.mirror,
            cached.geomByRef?.get(refUp) ?? cached.geomByRef?.get(p.ref),
            cached.specByRef?.get(refUp),
            cached.deviceByRef?.get(refUp),
          );
        });
      }
    }
  }

  // 5. Execute the EXACT production `connectSchematicNets` on VirtualSchBridge!
  const virt = createVirtualSchBridge(
    parts,
    safeArea,
    cached.pageName || input.target_page || 'Sandbox',
    cached.pageUuid || 'vsb-page',
  );

  // Inject any caller-provided custom wire paths first (split per-segment & obey clean local-tie label policy
  // so EasyEDA Pro NEVER stamps duplicate labels onto stubs/vertical risers!)
  const manualWireNets = new Set<string>();
  const blockPortNetsUpper = new Set(
    work.filter((item) => item.kind === 'ports').map((item) => item.name.trim().toUpperCase()),
  );
  for (const wp of input.wire_paths ?? []) {
    if (!wp.net || !Array.isArray(wp.points) || wp.points.length < 2) continue;
    const trimmedNet = wp.net.trim();
    const netUp = trimmedNet.toUpperCase();
    manualWireNets.add(netUp);

    const segs: number[][] = [];
    for (let i = 0; i + 1 < wp.points.length; i++) {
      const a = wp.points[i];
      const b = wp.points[i + 1];
      if (!Array.isArray(a) || !Array.isArray(b) || a.length < 2 || b.length < 2) continue;
      const ax = roundHalf(Number(a[0])), ay = roundHalf(Number(a[1]));
      const bx = roundHalf(Number(b[0])), by = roundHalf(Number(b[1]));
      if (Math.hypot(bx - ax, by - ay) < 0.5) continue;
      segs.push([ax, ay, bx, by]);
    }
    if (segs.length === 0) continue;

    const wantLabel =
      !classifyPowerOrGroundNet(trimmedNet) &&
      !blockPortNetsUpper.has(netUp) &&
      (wp.show_label === true ||
        (wp.show_label !== false && shouldAutoLabelLocalDirectNet(trimmedNet)));

    let labelSegIdx = -1;
    if (wantLabel) {
      let bestHorizLen = -1;
      for (let i = 0; i < segs.length; i++) {
        const s = segs[i];
        const dx = Math.abs(s[2] - s[0]);
        const dy = Math.abs(s[3] - s[1]);
        if (dy <= 0.5 && dx > bestHorizLen) {
          bestHorizLen = dx;
          labelSegIdx = i;
        }
      }
      if (labelSegIdx >= 0 && wp.show_label !== true && bestHorizLen < Math.max(25, trimmedNet.length * 5.5)) {
        labelSegIdx = -1;
      }
      if (labelSegIdx < 0 && wp.show_label === true) {
        labelSegIdx = 0;
      }
    }

    for (let i = 0; i < segs.length; i++) {
      const segLabel = i === labelSegIdx ? trimmedNet : undefined;
      await virt.bridge.callEda(
        'sch_PrimitiveWire.create',
        segLabel ? [segs[i], segLabel] : [segs[i]],
      );
    }
  }

  const connectInput = workToConnectInput(work, manualWireNets);
  const connRes = (await connectSchematicNets(virt.bridge, connectInput)) as Record<string, unknown>;

  // 6. Collect objective defects (visual overlaps, pin-exit bends, wire-over-body, failed routes)
  const issues: string[] = [];
  const defects: SchSandboxDefectOverlay[] = [];

  if (connRes.ok === false && typeof connRes.error === 'string') {
    issues.push(connRes.error);
  }
  const routeErrors = Array.isArray(connRes.errors) ? (connRes.errors as string[]) : [];
  for (const e of routeErrors) {
    issues.push(String(e));
  }

  const visualOverlaps = Array.isArray(connRes.visual_overlaps)
    ? (connRes.visual_overlaps as Array<Record<string, unknown>>)
    : [];
  for (const ov of visualOverlaps) {
    const desc = String(ov.message ?? ov.detail ?? ov.reason ?? JSON.stringify(ov));
    issues.push(`视觉碰撞: ${desc}`);
    const box = ov.overlap_bbox as BBox | undefined;
    if (box && typeof box.minX === 'number') {
      defects.push({ kind: 'overlap', label: 'OVERLAP', detail: desc, box });
    }
  }

  const pinBends = Array.isArray(connRes.pin_exit_bends)
    ? (connRes.pin_exit_bends as Array<Record<string, unknown>>)
    : [];
  for (const pb of pinBends) {
    const ref = String(pb.ref ?? '');
    const pin = String(pb.pin ?? '');
    const x = Number(pb.x ?? 0);
    const y = Number(pb.y ?? 0);
    const desc = `引脚 ${ref}.${pin} 出线即 90° 拐弯`;
    issues.push(desc);
    defects.push({
      kind: 'pin_bend',
      label: `BEND:${ref}.${pin}`,
      detail: desc,
      box: { minX: x - 8, minY: y - 8, maxX: x + 8, maxY: y + 8 },
    });
  }

  const bodyCrossings = detectWireBodyIntrusions(parts, virt.wires);
  for (const bc of bodyCrossings) {
    issues.push(bc.detail);
    defects.push(bc);
  }

  // Component-to-component body overlap check
  for (let i = 0; i < parts.length; i++) {
    for (let j = i + 1; j < parts.length; j++) {
      if (bboxesOverlap(expandBBox(parts[i].bodyBBox, 4), parts[j].bodyBBox, false)) {
        const desc = `器件本体碰撞: ${parts[i].ref} 与 ${parts[j].ref}`;
        issues.push(desc);
        defects.push({
          kind: 'overlap',
          label: `${parts[i].ref}/${parts[j].ref}`,
          detail: desc,
          box: mergeBBoxes([parts[i].bodyBBox, parts[j].bodyBBox]) ?? parts[i].bodyBBox,
        });
      }
    }
  }

  const unionBBox = computeSandboxUnionBBox(parts, virt.wires, virt.flags, virt.ports);
  const frameBBox = computeBlockFrameBBox(unionBBox);
  const autoMeta = deriveDefaultBlockMeta(input.block_id, parts, virt.ports);
  const blockTitle = (input.block_title?.trim() || prevSnap?.block_title || autoMeta.title).trim();
  const blockDescription = (input.block_description?.trim() || prevSnap?.block_description || autoMeta.description).trim();
  const blockColor = (input.block_color?.trim() || prevSnap?.block_color || '#2563EB').trim();
  // Include dashed frame + top title/subtitle headroom when checking sheet boundaries & stacking clearance
  const framedOuterBBox: BBox = {
    minX: frameBBox.minX,
    minY: frameBBox.minY,
    maxX: frameBBox.maxX,
    maxY: frameBBox.maxY + 40,
  };
  const drawBBox = safeArea.drawable_bbox ?? { minX: 25, minY: 25, maxX: 1630, maxY: 1145 };
  const exceedsSheet =
    framedOuterBBox.maxX > drawBBox.maxX ||
    framedOuterBBox.maxY > drawBBox.maxY ||
    framedOuterBBox.minX < drawBBox.minX ||
    framedOuterBBox.minY < drawBBox.minY;
  let suggestedSheet: string | undefined;
  if (exceedsSheet) {
    const curKey = (safeArea.page_size || 'A3').toUpperCase();
    if (curKey === 'A4') suggestedSheet = 'A3';
    else if (curKey === 'A3') suggestedSheet = 'A2';
    else if (curKey === 'A2') suggestedSheet = 'A1';
  }

  const draftJudge = connRes.draft_judge as { readability_index?: number } | undefined;
  const clean = issues.length === 0;

  const snapshot: SchBlockSandboxSnapshot = {
    block_id: input.block_id,
    pageKey: resolvedKey,
    refs: parts.map((p) => p.ref),
    block_title: blockTitle,
    block_description: blockDescription,
    block_color: blockColor,
    frame_bbox: frameBBox,
    components: parts,
    wires: virt.wires,
    flags: virt.flags,
    ports: virt.ports,
    connectInput,
    bbox: unionBBox,
    clean,
    issues,
    defects,
    auto_flipped_2pin: autoFlipped,
    shifted_from_committed: shiftedFromCommitted,
    sheet_size: safeArea.page_size || 'A3',
    exceeds_current_sheet: exceedsSheet,
    suggested_sheet_size: suggestedSheet,
    draft_judge_index: draftJudge?.readability_index,
    createdAt: Date.now(),
  };

  // Render crisp local PNG (~50ms)
  const pngBase64 = renderSchBlockSandboxPng(snapshot);
  if (pngBase64) {
    snapshot.preview_png_base64 = pngBase64;
    if (input.cwd) {
      try {
        const outDir = path.join(input.cwd, '.eda-agent', 'sch-sandbox');
        fs.mkdirSync(outDir, { recursive: true });
        const outPath = path.join(outDir, `block-${input.block_id}.png`);
        fs.writeFileSync(outPath, Buffer.from(pngBase64, 'base64'));
        snapshot.preview_png_path = outPath;
      } catch {
        // Non-fatal: base64 is still returned inline
      }
    }
  }

  sandboxSnapshots.set(snapKey(resolvedKey, input.block_id), snapshot);
  if (cached.pageName) {
    sandboxSnapshots.set(snapKey(cached.pageName, input.block_id), snapshot);
  }
  if (input.target_page) {
    sandboxSnapshots.set(snapKey(input.target_page, input.block_id), snapshot);
  }

  return {
    ok: true,
    block_id: input.block_id,
    refs: snapshot.refs,
    clean,
    issues,
    auto_flipped_2pin: autoFlipped,
    ...(shiftedFromCommitted ? { shifted_from_committed: shiftedFromCommitted } : {}),
    placements: parts.map((p) => {
      const ov = overrideByRef.get(p.ref.toUpperCase());
      const shiftDx = shiftedFromCommitted?.dx ?? 0;
      const shiftDy = shiftedFromCommitted?.dy ?? 0;
      const reqX = typeof ov?.x === 'number' ? roundHalf(ov.x) : undefined;
      const reqY = typeof ov?.y === 'number' ? roundHalf(ov.y) : undefined;
      const preShiftX = roundHalf(p.x - shiftDx);
      const preShiftY = roundHalf(p.y - shiftDy);
      const snappedChanged =
        reqX !== undefined &&
        reqY !== undefined &&
        (Math.abs(preShiftX - reqX) > 0.01 || Math.abs(preShiftY - reqY) > 0.01);
      return {
        ref: p.ref,
        x: p.x,
        y: p.y,
        rotation: p.rotation,
        value: p.displayName,
        ...(snappedChanged
          ? {
              requested_xy: [reqX, reqY] as [number, number],
              snapped_delta: [roundHalf(preShiftX - reqX), roundHalf(preShiftY - reqY)] as [number, number],
              snap_reason: `半格符号原点吸附：已从 (${reqX},${reqY}) 调整为 (${preShiftX},${preShiftY}) 以使引脚落于 10 格交点`,
            }
          : {}),
      };
    }),
    counts: {
      components: parts.length,
      wires: virt.wires.length,
      flags: virt.flags.length,
      ports: virt.ports.length,
    },
    bbox: [
      roundHalf(unionBBox.minX),
      roundHalf(unionBBox.minY),
      roundHalf(unionBBox.maxX),
      roundHalf(unionBBox.maxY),
    ],
    sheet_size: snapshot.sheet_size,
    exceeds_current_sheet: exceedsSheet,
    ...(suggestedSheet ? { suggested_sheet_size: suggestedSheet } : {}),
    ...(draftJudge?.readability_index !== undefined
      ? { draft_judge_index: draftJudge.readability_index }
      : {}),
    ...(snapshot.preview_png_base64 ? { preview_png_base64: snapshot.preview_png_base64 } : {}),
    ...(snapshot.preview_png_path ? { preview_png_path: snapshot.preview_png_path } : {}),
    tip: clean
      ? `块 #${input.block_id} 沙盒预演 0 冲突（${parts.length} 器件 / ${virt.wires.length} 导线 / ${virt.flags.length} 旗标 / ${virt.ports.length} 端口）。请目视确认预览图美观无绕线；满意即调 block_action="commit" 一次性落盘，想微调可传 components 调整 (x, y, rotation) 重渲。`
      : `块 #${input.block_id} 沙盒检出 ${issues.length} 项缺陷（已在预览图红框标出），请按标尺坐标传 components 调整 (x, y, rotation) 重新 sandbox 预演至 clean=true 再 commit。`,
  };
}

// ---------------------------------------------------------------------------
// Main API 2: 1:1 Atomic Commit of Approved Sandbox Snapshot onto EasyEDA Pro
// ---------------------------------------------------------------------------

export async function commitSchBlockSandbox(
  bridge: EdaBridge,
  input: SchBlockCommitInput,
): Promise<SchBlockCommitResult> {
  const pageCheck = await ensureTargetSchematicPage(bridge, input.target_page);
  if (!pageCheck.ok) {
    return {
      ok: false,
      error: pageCheck.error ?? '无法切换目标原理图页',
      block_id: input.block_id,
      refs: input.refs ?? [],
      placed_count: 0,
      wires_created: 0,
      flags_created: 0,
      ports_created: 0,
    };
  }

  const pageKey = resolveDraftPageCacheKey(pageCheck, input.target_page);
  let snapshot =
    getSchBlockSandboxSnapshot(pageKey, input.block_id) ??
    (input.target_page ? getSchBlockSandboxSnapshot(input.target_page, input.block_id) : undefined);

  // If caller passed overrides or hasn't run sandbox yet, run sandbox first!
  if (!snapshot || (input.overrides && input.overrides.length > 0) || (input.wire_paths && input.wire_paths.length > 0)) {
    const refs = input.refs ?? snapshot?.refs ?? [];
    if (refs.length === 0) {
      return {
        ok: false,
        error: `块 #${input.block_id} 尚未在沙盒预演，请先调用 block_action="sandbox"。`,
        block_id: input.block_id,
        refs: [],
        placed_count: 0,
        wires_created: 0,
        flags_created: 0,
        ports_created: 0,
      };
    }
    const sbRes = await sandboxSchBlock({
      target_page: pageCheck.pageName || input.target_page,
      block_id: input.block_id,
      refs,
      work: input.work,
      overrides: input.overrides,
      wire_paths: input.wire_paths,
      cwd: input.cwd,
    });
    if (!sbRes.ok) {
      return {
        ok: false,
        error: sbRes.error,
        block_id: input.block_id,
        refs,
        placed_count: 0,
        wires_created: 0,
        flags_created: 0,
        ports_created: 0,
      };
    }
    snapshot =
      getSchBlockSandboxSnapshot(pageKey, input.block_id) ??
      (input.target_page ? getSchBlockSandboxSnapshot(input.target_page, input.block_id) : undefined);
  }

  if (!snapshot) {
    return {
      ok: false,
      error: `无法读取块 #${input.block_id} 的沙盒快照`,
      block_id: input.block_id,
      refs: input.refs ?? [],
      placed_count: 0,
      wires_created: 0,
      flags_created: 0,
      ports_created: 0,
    };
  }

  // Block commit on objective sandbox defects unless force=true
  if (!snapshot.clean && !input.force) {
    return {
      ok: false,
      blocked_by_sandbox: true,
      error: `块 #${input.block_id} 沙盒尚有 ${snapshot.issues.length} 项缺陷未清零，已阻止落盘`,
      block_id: input.block_id,
      refs: snapshot.refs,
      placed_count: 0,
      wires_created: 0,
      flags_created: 0,
      ports_created: 0,
      issues: snapshot.issues,
      preview_png_base64: snapshot.preview_png_base64,
      preview_png_path: snapshot.preview_png_path,
      tip: '请按预览图红框提示调整 components 的 (x, y, rotation) 并重新调用 block_action="sandbox"，清零后再 commit。',
    };
  }

  // Auto-enlarge sheet toward TOP-RIGHT (+X, +Y) if this block extends beyond current frame!
  let autoEnlargedSheet: string | undefined;
  if (
    input.auto_enlarge_sheet !== false &&
    snapshot.exceeds_current_sheet &&
    snapshot.suggested_sheet_size &&
    snapshot.suggested_sheet_size in SHEET_PRESETS
  ) {
    try {
      const upd = await configureSchematicPageProperties(
        bridge,
        pageCheck.pageName || input.target_page,
        { page_size: snapshot.suggested_sheet_size, show_title_block: false },
        { skipPageSwitch: true },
      );
      if (upd.ok) {
        autoEnlargedSheet = snapshot.suggested_sheet_size;
        const cached = getCachedDraftBlueprint(pageKey);
        if (cached && upd.canvas) cached.safeArea = upd.canvas;
      }
    } catch {
      // Non-fatal: continue landing in first quadrant
    }
  }

  // Step A: Place all components atomically with exact sandbox coordinates, cleaned passive values,
  //         AND the block's dashed blue module frame + Chinese functional title & 1-line description!
  const finalTitle = (input.block_title?.trim() || snapshot.block_title).trim();
  const finalDesc = (input.block_description?.trim() || snapshot.block_description).trim();
  const finalColor = (input.block_color?.trim() || snapshot.block_color || '#2563EB').trim();
  const fb = snapshot.frame_bbox;
  const shouldDrawFrame = input.draw_frame !== false;

  const placeComps: PlaceComponentInput[] = snapshot.components.map((c) => ({
    ref: c.ref,
    ...(c.lcsc
      ? { lcsc: c.lcsc }
      : {
          ...(c.eda_device_uuid ? { eda_device_uuid: c.eda_device_uuid } : {}),
          ...(c.library_uuid ? { library_uuid: c.library_uuid } : {}),
        }),
    x: c.x,
    y: c.y,
    rotation: c.rotation,
    mirror: c.mirror,
    ...(c.value ? { value: c.value } : {}),
    ...(c.dnp ? { dnp: c.dnp } : {}),
    ...(c.add_into_pcb !== undefined ? { add_into_pcb: c.add_into_pcb } : {}),
    ...(c.sub_part ? { sub_part: c.sub_part } : {}),
  }));

  const placeRes = (await placeSchematicComponents(bridge, {
    target_page: pageCheck.pageName || input.target_page,
    components: placeComps,
    ...(shouldDrawFrame
      ? {
          region_box: {
            x: fb.minX,
            y: fb.maxY,
            width: Math.max(80, roundHalf(fb.maxX - fb.minX)),
            height: Math.max(80, roundHalf(fb.maxY - fb.minY)),
            title: finalTitle,
            description: finalDesc,
            color: finalColor,
          },
        }
      : {}),
  })) as Record<string, unknown>;

  if (placeRes.ok !== true) {
    return {
      ok: false,
      error: String(placeRes.error ?? '落盘器件阶段失败'),
      block_id: input.block_id,
      refs: snapshot.refs,
      placed_count: 0,
      wires_created: 0,
      flags_created: 0,
      ports_created: 0,
    };
  }

  const placedArr = Array.isArray(placeRes.placed)
    ? (placeRes.placed as Array<{ ref: string; x: number; y: number; rotation: number; primitive_id?: string }>)
    : [];

  // Step B: Verify live pin coordinates match sandbox within 0.5 units for 1:1 geometry fidelity
  let pinsMatchExact = true;
  try {
    const rawAll = (await bridge.callEda('sch_PrimitiveComponent.getAll', [], 8000)) as Array<Record<string, unknown>>;
    const rawByRef = new Map<string, Record<string, unknown>>();
    for (const r of Array.isArray(rawAll) ? rawAll : []) {
      const d = String(r.designator ?? '').trim().toUpperCase();
      if (d) rawByRef.set(d, r);
    }
    for (const sc of snapshot.components) {
      const liveComp = rawByRef.get(sc.ref.toUpperCase());
      const livePid = String(liveComp?.primitiveId ?? '');
      if (!livePid) {
        pinsMatchExact = false;
        break;
      }
      const livePins = (await bridge.callEda(
        'sch_PrimitiveComponent.getAllPinsByPrimitiveId',
        [livePid],
        6000,
      )) as Array<Record<string, unknown>>;
      if (!Array.isArray(livePins) || livePins.length === 0) {
        pinsMatchExact = false;
        break;
      }
      for (const sp of sc.pins) {
        const lp = livePins.find((p) => String(p.pinNumber ?? '').toUpperCase() === sp.pinNumber.toUpperCase());
        if (!lp || Math.abs(Number(lp.x) - sp.x) > 0.6 || Math.abs(Number(lp.y) - sp.y) > 0.6) {
          pinsMatchExact = false;
          break;
        }
      }
      if (!pinsMatchExact) break;
    }
  } catch {
    pinsMatchExact = false;
  }

  let wiresCreated = 0;
  let flagsCreated = 0;
  let portsCreated = 0;
  let committedMode: 'exact_sandbox' | 'live_reroute_fallback' = 'exact_sandbox';

  if (pinsMatchExact) {
    // Commit exact sandbox polylines, flags, and NetPorts 1:1!
    const needDirs = Array.from(
      new Set(
        snapshot.ports
          .map((p) => p.dir)
          .filter((d): d is 'OUT' | 'BI' => d === 'OUT' || d === 'BI'),
      ),
    );
    if (needDirs.length > 0) {
      try {
        await ensureNameShowingNetPortBindings(bridge, needDirs);
      } catch {
        // Non-fatal
      }
    }

    for (const w of snapshot.wires) {
      if (w.line.length < 4) continue;
      await bridge.callEda('sch_PrimitiveWire.create', w.net ? [w.line, w.net] : [w.line], 6000);
      wiresCreated++;
    }

    for (const f of snapshot.flags) {
      const edaCreateRot = normalizeRotation90((360 - f.rotation) % 360);
      const fRes = (await bridge.callEda(
        'sch_PrimitiveComponent.createNetFlag',
        [flagIdentFromKind(f.kind), f.net, f.x, f.y, edaCreateRot, false],
        8000,
      )) as Record<string, unknown> | undefined;
      const fid = typeof fRes?.primitiveId === 'string' ? fRes.primitiveId : '';
      if (fid && typeof fRes?.rotation === 'number' && normalizeRotation90(fRes.rotation) !== f.rotation) {
        try {
          await bridge.callEda('sch_PrimitiveComponent.modify', [fid, { rotation: f.rotation }], 6000);
        } catch {
          // Non-fatal
        }
      }
      flagsCreated++;
    }

    for (const pt of snapshot.ports) {
      const edaCreateRot = normalizeRotation90((360 - pt.rotation) % 360);
      const pRes = (await bridge.callEda(
        'sch_PrimitiveComponent.createNetPort',
        [pt.dir, pt.net, pt.x, pt.y, edaCreateRot, false],
        8000,
      )) as Record<string, unknown> | undefined;
      const pid = typeof pRes?.primitiveId === 'string' ? pRes.primitiveId : '';
      if (pid && typeof pRes?.rotation === 'number' && normalizeRotation90(pRes.rotation) !== pt.rotation) {
        try {
          await bridge.callEda('sch_PrimitiveComponent.modify', [pid, { rotation: pt.rotation }], 6000);
        } catch {
          // Non-fatal
        }
      }
      portsCreated++;
    }
  } else {
    // Pin coordinates drifted slightly on EasyEDA Pro -> fall back to live connectSchematicNets for 100% electrical integrity!
    committedMode = 'live_reroute_fallback';
    const liveConn = (await connectSchematicNets(bridge, {
      target_page: pageCheck.pageName || input.target_page,
      ...snapshot.connectInput,
    })) as Record<string, unknown>;
    wiresCreated = Number(liveConn.wires_created ?? (Array.isArray(liveConn.created_wires) ? liveConn.created_wires.length : 0));
    flagsCreated = Number(liveConn.flags_created ?? (Array.isArray(liveConn.created_flags) ? liveConn.created_flags.length : 0));
    portsCreated = Number(liveConn.ports_created ?? 0);
  }

  const committedOuterBBox: BBox = shouldDrawFrame
    ? { minX: fb.minX, minY: fb.minY, maxX: fb.maxX, maxY: fb.maxY + 42 }
    : snapshot.bbox;
  recordCommittedBlockBBox(pageKey, input.block_id, committedOuterBBox);

  return {
    ok: true,
    block_id: input.block_id,
    refs: snapshot.refs,
    ...(shouldDrawFrame ? { block_title: finalTitle, block_description: finalDesc, frame_drawn: true } : {}),
    placed_count: placedArr.length || snapshot.components.length,
    wires_created: wiresCreated,
    flags_created: flagsCreated,
    ports_created: portsCreated,
    committed_mode: committedMode,
    ...(autoEnlargedSheet ? { auto_enlarged_sheet: autoEnlargedSheet } : {}),
    bbox: [
      roundHalf(committedOuterBBox.minX),
      roundHalf(committedOuterBBox.minY),
      roundHalf(committedOuterBBox.maxX),
      roundHalf(committedOuterBBox.maxY),
    ],
    placed: placedArr,
    tip: `块 #${input.block_id}（${finalTitle}）已按沙盒定稿 1:1 原子落盘并加模块虚线框与功能说明（${placedArr.length || snapshot.components.length} 器件 / ${wiresCreated} 导线 / ${flagsCreated} 旗标 / ${portsCreated} 端口${autoEnlargedSheet ? `，图幅已自动往右上扩至 ${autoEnlargedSheet}` : ''}）。`,
  };
}
