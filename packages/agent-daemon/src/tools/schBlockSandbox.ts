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
  resolveComponentTextLabels,
  roundHalf,
  segmentIntersectsRect,
  snapOriginToPinGrid,
  solveOriginForPinAlign,
  transformLocalBBox,
  transformLocalPoint,
  type BBox,
  type Point2D,
  type ResolvedComponentTextLabel,
  type SheetSafeArea,
  type SymbolGeometry,
  type SymbolTextAnchor,
} from './edaGeometry.js';
import {
  configureSchematicPageProperties,
  ensureTargetSchematicPage,
  fetchAllSchematicWires,
} from './edaInspectService.js';
import {
  classifyPowerOrGroundNet,
  collectPageGeometryContext,
  connectSchematicNets,
  createNetPortWithVisibleName,
  ensureNameShowingNetPortBindings,
  estimateFlagBBox,
  estimatePortBBox,
  extractRawWireSegments,
  flagIdentFromKind,
  getCachedDraftBlueprint,
  inferNetFlagIdentification,
  inferNetPortDirection,
  inferPortWireDir,
  isShortFlagSpec,
  netPortDeviceHidesName,
  placeSchematicComponents,
  resolveDraftPageCacheKey,
  resolvePassiveDisplayName,
  SHORT_CIRCUIT_FLAG_GEOMETRY,
  type CachedPageDraftBlueprint,
  type ConnectSchematicInput,
  type FlagSpecInput,
  type PlaceComponentInput,
  type ResolvedDeviceInfo,
} from './edaSchematicWriteService.js';
import {
  autoOrient2PinSlots,
  type DraftNetInput,
  type DraftPlannedSlot,
} from './schNeuralAdvisor.js';
import { classifySchNetCanonical } from './schNetClassifier.js';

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
  align?: {
    my_pin: string;
    to: string;
    gap?: number;
    dx?: number;
    dy?: number;
  };
}

export interface SchBlockWireOverride {
  net: string;
  points: Array<[number, number] | number[]>;
  /** Optional override for displaying the wire net name (default: auto — omit on ordinary local ties, 1 horizontal label on key buses). */
  show_label?: boolean;
}

export interface SchBlockFlagOverride {
  net: string;
  pin?: string;
  pins?: string[];
  at?: string;
  type?: 'VCC' | 'GND' | 'AGND' | 'PGND' | 'NET';
  orientation?: 'up' | 'down' | 'left' | 'right';
  stub?: number;
  bend_y?: number;
  rotation?: number;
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
  flag_overrides?: SchBlockFlagOverride[];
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
  /** Optional already-landed external components from live canvas (e.g. placed outside commitSchBlockSandbox) */
  live_committed_components?: SchSandboxComponentState[];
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
  isShortFlag?: boolean;
  value?: string;
  displayName: string;
  dnp?: boolean;
  add_into_pcb?: boolean;
  sub_part?: string;
  bodyBBox: BBox;
  fullBBox: BBox;
  pins: Array<{ pinNumber: string; pinName: string; x: number; y: number; rotation: 0 | 90 | 180 | 270 }>;
  textAnchors?: SymbolTextAnchor[];
  textLabels?: ResolvedComponentTextLabel[];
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
  kind: 'overlap' | 'pin_bend' | 'body_cross' | 'route_fail' | 'long_detour' | 'cap_misaligned' | 'bad_flag_orient';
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
  external_anchors?: SchSandboxComponentState[];
  external_wires?: SchSandboxWireState[];
  external_flags?: SchSandboxFlagState[];
  external_ports?: SchSandboxPortState[];
  wires: SchSandboxWireState[];
  flags: SchSandboxFlagState[];
  ports: SchSandboxPortState[];
  connectInput: ConnectSchematicInput;
  workDigest?: string;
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
  cross_block_warnings?: string[];
  auto_flipped_2pin: string[];
  shifted_from_committed?: { dx: number; dy: number };
  external_anchors?: string[];
  placements: Array<{
    ref: string;
    x: number;
    y: number;
    rotation: number;
    value: string;
    pins: Array<{ number: string; name?: string; x: number; y: number; rotation: number }>;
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
  flag_overrides?: SchBlockFlagOverride[];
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
const committedComponentsByPage = new Map<string, Map<number, SchSandboxComponentState[]>>();

function snapKey(pageKey: string, blockId: number): string {
  return `${pageKey.trim().toLowerCase() || 'default'}::${blockId}`;
}

function cloneSandboxComponent(c: SchSandboxComponentState): SchSandboxComponentState {
  return {
    ...c,
    bodyBBox: { ...c.bodyBBox },
    fullBBox: { ...c.fullBBox },
    pins: c.pins.map((p) => ({ ...p })),
    ...(c.textAnchors ? { textAnchors: c.textAnchors.map((a) => ({ ...a })) } : {}),
    ...(c.textLabels ? { textLabels: c.textLabels.map((l) => ({ ...l, bbox: { ...l.bbox } })) } : {}),
  };
}

function alignPairToEdaMode(
  h?: 'left' | 'center' | 'right',
  v?: 'top' | 'middle' | 'bottom',
): number {
  const row = v === 'top' ? 0 : v === 'middle' ? 1 : 2;
  const col = h === 'left' ? 0 : h === 'center' ? 1 : 2;
  // ESCH_PrimitiveTextAlignMode: 1=LEFT_TOP .. 9=RIGHT_BOTTOM
  return col * 3 + row + 1;
}

function extractRefFromPinSpec(pinSpec: string): string | null {
  const trimmed = pinSpec.trim();
  if (!trimmed || /^-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?$/.test(trimmed)) return null;
  const dotIdx = trimmed.indexOf('.');
  if (dotIdx <= 0) return null;
  const ref = trimmed.slice(0, dotIdx).trim().toUpperCase();
  return ref || null;
}

export function clearSchSandboxCache(pageKey?: string): void {
  if (!pageKey) {
    sandboxSnapshots.clear();
    committedBoxesByPage.clear();
    committedComponentsByPage.clear();
    return;
  }
  const norm = pageKey.trim().toLowerCase() || 'default';
  for (const k of sandboxSnapshots.keys()) {
    if (k.startsWith(`${norm}::`)) sandboxSnapshots.delete(k);
  }
  committedBoxesByPage.delete(norm);
  committedComponentsByPage.delete(norm);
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
  map.set(blockId, { ...box });
}

export function recordCommittedBlockComponents(
  pageKey: string,
  blockId: number,
  comps: readonly SchSandboxComponentState[],
): void {
  const norm = pageKey.trim().toLowerCase() || 'default';
  let map = committedComponentsByPage.get(norm);
  if (!map) {
    map = new Map();
    committedComponentsByPage.set(norm, map);
  }
  map.set(blockId, comps.map(cloneSandboxComponent));
}

export function getCommittedBlockComponents(
  pageKey: string,
): Map<number, SchSandboxComponentState[]> {
  const norm = pageKey.trim().toLowerCase() || 'default';
  const map = committedComponentsByPage.get(norm);
  const out = new Map<number, SchSandboxComponentState[]>();
  if (!map) return out;
  for (const [bid, list] of map.entries()) {
    out.set(bid, list.map(cloneSandboxComponent));
  }
  return out;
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
  externalAnchors: SchSandboxComponentState[];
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
  externalAnchors: SchSandboxComponentState[] = [],
  externalCanvas?: {
    wires?: SchSandboxWireState[];
    flags?: SchSandboxFlagState[];
    ports?: SchSandboxPortState[];
  },
): VirtualSchCanvasState {
  const allCanvasParts = externalAnchors.length > 0 ? [...parts, ...externalAnchors] : parts;
  const extWires = externalCanvas?.wires ?? [];
  const extFlags = externalCanvas?.flags ?? [];
  const extPorts = externalCanvas?.ports ?? [];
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
    componentType: p.isShortFlag ? 'short_symbol' : 'part',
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
    component: { name: p.dir === 'IN' ? 'Netport-IN' : p.dir },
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
            ...allCanvasParts.map(toRawPart),
            ...extFlags.map(toRawFlag),
            ...extPorts.map(toRawPort),
            ...flags.map(toRawFlag),
            ...ports.map(toRawPort),
          ];
        case 'sch_PrimitiveComponent.getAllPinsByPrimitiveId': {
          const pid = String(args[0] ?? '');
          const hit = allCanvasParts.find((p) => p.primitiveId === pid);
          return hit ? hit.pins : [];
        }
        case 'sch_PrimitiveAttribute.getAll':
          return allCanvasParts.flatMap((p) =>
            (p.textLabels ?? []).map((lbl, idx) => ({
              primitiveId: `${p.primitiveId}_attr_${idx}`,
              parentPrimitiveId: p.primitiveId,
              key: lbl.key,
              value: lbl.text,
              x: lbl.x,
              y: lbl.y,
              rotation: lbl.rotation,
              alignMode: alignPairToEdaMode(lbl.alignHorizontal, lbl.alignVertical),
              fontSize: lbl.fontSize ?? 10,
              valueVisible: true,
              keyVisible: false,
            })),
          );
        case 'sch_PrimitiveWire.getAll':
          return [
            ...extWires.map((w) => ({ primitiveId: w.primitiveId, line: [...w.line], net: w.net })),
            ...wires.map((w) => ({ primitiveId: w.primitiveId, line: [...w.line], net: w.net })),
          ];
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
        case 'sch_PrimitiveComponent.createShortCircuitFlag': {
          const x = roundHalf(Number(args[0] ?? 0));
          const y = roundHalf(Number(args[1] ?? 0));
          const edaRot = Number(args[2] ?? 0);
          const storedRot = normalizeRotation90((360 - edaRot) % 360);
          return {
            primitiveId: `vsb_sf_${seq++}`,
            componentType: 'short_symbol',
            x,
            y,
            rotation: storedRot,
            mirror: Boolean(args[3]),
          };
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

  return { parts, externalAnchors, wires, flags, ports, bridge };
}

// ---------------------------------------------------------------------------
// Helpers: Build Work, Build Components, Detect Body Crossings, Measure BBox
// ---------------------------------------------------------------------------

function stripLcscDeviceNameSuffix(name: string | undefined): string {
  const s = (name ?? '').trim();
  if (!s) return '';
  // EasyEDA Pro LCSC library search titles often append `_C7528908` / `_C7502052` while the
  // schematic symbol's `Name` attribute binds `={制造商编号}` (e.g. `BAT54CW`, `1N4148WT`).
  return s.replace(/_C\d{4,}$/i, '').trim() || s;
}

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
  // For non-passives (ICs, diodes, transistors, connectors, crystals), mirror EasyEDA Pro's
  // `={制造商编号}` Name binding so sandbox text width & obstacle avoidance match the real canvas!
  const op = dev?.otherProperty;
  const mpnFromProp = op
    ? [op['Manufacturer Part'], op['制造商编号'], op['MPN'], op['Manufacturer Id']]
        .find((v): v is string => typeof v === 'string' && v.trim().length > 0 && !v.trim().startsWith('={'))
        ?.trim()
    : undefined;
  return (spec?.value || dev?.defaultValue || mpnFromProp || stripLcscDeviceNameSuffix(dev?.name) || '').trim();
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
  const isShortFlag = Boolean(dev?.isShortFlag || isShortFlagSpec(spec));
  const safeGeom: SymbolGeometry =
    geom ??
    (isShortFlag
      ? SHORT_CIRCUIT_FLAG_GEOMETRY
      : {
          symbolUuid: ref,
          bodyBBox: { minX: -15, minY: -10, maxX: 15, maxY: 10 },
          fullBBox: { minX: -25, minY: -10, maxX: 25, maxY: 10 },
          pins: [
            { pinNumber: '1', pinName: '1', x: -25, y: 0, rotation: 180, side: 'left', length: 10 },
            { pinNumber: '2', pinName: '2', x: 25, y: 0, rotation: 0, side: 'right', length: 10 },
          ],
        });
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
  const displayName = isShortFlag ? 'SHORT' : buildDisplayValue(ref, spec, dev);
  const textLabels = resolveComponentTextLabels(
    bodyBBox,
    fullBBox,
    pins.length,
    ref,
    displayName,
    {
      originX: roundHalf(sx),
      originY: roundHalf(sy),
      rotation,
      mirror,
      textAnchors: safeGeom.textAnchors,
      pins,
    },
  );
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
    ...(isShortFlag ? { isShortFlag: true } : {}),
    value: spec?.value,
    displayName,
    dnp: spec?.dnp,
    add_into_pcb: spec?.add_into_pcb,
    sub_part: spec?.sub_part,
    bodyBBox,
    fullBBox,
    pins,
    ...(safeGeom.textAnchors && safeGeom.textAnchors.length > 0
      ? { textAnchors: safeGeom.textAnchors.map((a) => ({ ...a })) }
      : {}),
    ...(textLabels.length > 0 ? { textLabels } : {}),
  };
}

function deriveWorkFromBlueprint(
  refs: readonly string[],
  cached: CachedPageDraftBlueprint,
  committedRefSet?: ReadonlySet<string>,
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
    const hasLocal = dw.pins.some((p) => refSet.has(p.split('.')[0].toUpperCase()));
    if (!hasLocal) continue;
    const eligiblePins = dw.pins.filter((p) => {
      const r = p.split('.')[0].toUpperCase();
      return refSet.has(r) || Boolean(committedRefSet?.has(r));
    });
    if (eligiblePins.length >= 2) {
      work.push({ name: dw.net, kind: 'nets', pins: eligiblePins });
    }
  }
  return work;
}

function workToConnectInput(
  work: readonly SchBlockWorkItem[],
  manualWireNets: ReadonlySet<string>,
  flagOverrides?: readonly SchBlockFlagOverride[],
): ConnectSchematicInput {
  const nets: NonNullable<ConnectSchematicInput['nets']> = [];
  const flags: NonNullable<ConnectSchematicInput['flags']> = [];
  const ports: NonNullable<ConnectSchematicInput['ports']> = [];

  // Index caller-provided flag overrides so overridden pins/nets replace auto-generated flags cleanly
  const overriddenPinKeys = new Set<string>();
  const netWideOverrideByName = new Map<string, SchBlockFlagOverride>();
  const explicitOverrideFlags: FlagSpecInput[] = [];
  for (const fov of flagOverrides ?? []) {
    if (!fov || !fov.net?.trim()) continue;
    const netName = fov.net.trim();
    const netUp = netName.toUpperCase();
    const hasExplicitTarget = Boolean(fov.pin?.trim() || (fov.pins && fov.pins.length > 0) || fov.at?.trim());
    if (!hasExplicitTarget) {
      netWideOverrideByName.set(netUp, fov);
      continue;
    }
    if (fov.pin?.trim()) overriddenPinKeys.add(`${netUp}::${fov.pin.trim().toUpperCase()}`);
    for (const p of fov.pins ?? []) {
      if (p.trim()) overriddenPinKeys.add(`${netUp}::${p.trim().toUpperCase()}`);
    }
    explicitOverrideFlags.push({
      net: netName,
      ...(fov.pin?.trim() ? { pin: fov.pin.trim() } : {}),
      ...(fov.pins && fov.pins.length > 0 ? { pins: fov.pins } : {}),
      ...(fov.at?.trim() ? { at: fov.at.trim() } : {}),
      ...(fov.type ? { type: fov.type } : {}),
      ...(fov.orientation ? { orientation: fov.orientation } : {}),
      ...(typeof fov.stub === 'number' ? { stub: fov.stub } : {}),
      ...(typeof fov.bend_y === 'number' ? { bend_y: fov.bend_y } : {}),
      ...(typeof fov.rotation === 'number' ? { rotation: fov.rotation } : {}),
    });
  }

  for (const item of work) {
    if (item.pins.length === 0) continue;
    if (item.kind === 'nets') {
      if (manualWireNets.has(item.name.toUpperCase())) continue;
      if (item.pins.length >= 2) {
        nets.push({ net: item.name, pins: item.pins });
      }
    } else if (item.kind === 'flags') {
      const netUp = item.name.trim().toUpperCase();
      const remainingPins = item.pins.filter((p) => !overriddenPinKeys.has(`${netUp}::${p.trim().toUpperCase()}`));
      if (remainingPins.length === 0) continue;
      const netOv = netWideOverrideByName.get(netUp);
      flags.push({
        net: item.name,
        pins: remainingPins,
        ...(netOv?.type ? { type: netOv.type } : {}),
        ...(netOv?.orientation ? { orientation: netOv.orientation } : {}),
        ...(typeof netOv?.stub === 'number' ? { stub: netOv.stub } : {}),
        ...(typeof netOv?.bend_y === 'number' ? { bend_y: netOv.bend_y } : {}),
        ...(typeof netOv?.rotation === 'number' ? { rotation: netOv.rotation } : {}),
      });
    } else if (item.kind === 'ports') {
      const dir = item.dir ?? 'BI';
      for (const pin of item.pins) {
        ports.push({ net: item.name, pin, dir });
      }
    }
  }
  for (const ef of explicitOverrideFlags) {
    flags.push(ef);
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
    const tboxes = estimateComponentTextBBoxes(p.bodyBBox, p.fullBBox, p.pins.length, p.ref, p.displayName, {
      originX: p.x,
      originY: p.y,
      rotation: p.rotation,
      mirror: p.mirror,
      textAnchors: p.textAnchors,
      liveLabels: p.textLabels,
      pins: p.pins,
    });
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
    // Match live EasyEDA Pro measured NetPort reach (`PORT_NAME_START = 45`, `PORT_NAME_CHAR_WIDTH = 6`)
    const ext = Math.max(50, 45 + pt.net.length * 6);
    const x2 = pt.x + v.dx * ext;
    const y2 = pt.y + v.dy * ext;
    boxes.push({
      minX: Math.min(pt.x, x2) - 6,
      minY: Math.min(pt.y, y2) - 8,
      maxX: Math.max(pt.x, x2) + 6,
      maxY: Math.max(pt.y, y2) + 8,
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
    if (w.line.length < 4) continue;
    const wStart: Point2D = { x: w.line[0], y: w.line[1] };
    const wEnd: Point2D = { x: w.line[w.line.length - 2], y: w.line[w.line.length - 1] };
    for (const p of parts) {
      const wireConnectsToPart = p.pins.some(
        (pin) =>
          (Math.abs(pin.x - wStart.x) <= 1 && Math.abs(pin.y - wStart.y) <= 1) ||
          (Math.abs(pin.x - wEnd.x) <= 1 && Math.abs(pin.y - wEnd.y) <= 1),
      );
      // For UNRELATED wires (neither endpoint touches `p`), check bodyBBox expanded by +1 so wires
      // grazing an unrelated symbol's red outline (like U1.5 STDBY brushing SW1) are caught immediately.
      // For `p`'s own connected wires, shrink slightly (-2) so legal pin-exit stubs/elbows never false-alarm.
      const guardBox: BBox = wireConnectsToPart
        ? {
            minX: p.bodyBBox.minX + 2,
            minY: p.bodyBBox.minY + 2,
            maxX: p.bodyBBox.maxX - 2,
            maxY: p.bodyBBox.maxY - 2,
          }
        : expandBBox(p.bodyBBox, 1);
      if (guardBox.maxX <= guardBox.minX || guardBox.maxY <= guardBox.minY) continue;

      for (let i = 0; i + 3 < w.line.length; i += 2) {
        const a: Point2D = { x: w.line[i], y: w.line[i + 1] };
        const b: Point2D = { x: w.line[i + 2], y: w.line[i + 3] };
        if (Math.hypot(b.x - a.x, b.y - a.y) < 1) continue;
        const startsAtInteriorPin =
          wireConnectsToPart &&
          p.pins.some(
            (pin) =>
              pin.x >= guardBox.minX &&
              pin.x <= guardBox.maxX &&
              pin.y >= guardBox.minY &&
              pin.y <= guardBox.maxY &&
              ((Math.abs(pin.x - a.x) <= 1 && Math.abs(pin.y - a.y) <= 1) ||
                (Math.abs(pin.x - b.x) <= 1 && Math.abs(pin.y - b.y) <= 1)),
          );
        if (startsAtInteriorPin) continue;
        if (segmentIntersectsRect(a, b, guardBox)) {
          overlays.push({
            kind: 'body_cross',
            label: `WIRE>${p.ref}`,
            detail: `导线 ${w.net || '(unnamed)'} 穿过器件 ${p.ref} 本体`,
            box: p.bodyBBox,
          });
          break;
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
  else if (hasXtal && mainIcs.length === 0) title = '晶振与时基产生';
  else if (hasSw && mainIcs.length === 0) title = '复位与按键消抖';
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

function computeBlockFrameBBox(contentBBox: BBox, titleText?: string): BBox {
  const snap10 = (v: number) => Math.round(v / 10) * 10;
  const padX = 30;
  const padY = 25;
  const minX = snap10(contentBBox.minX - padX);
  const minY = snap10(contentBBox.minY - padY);
  let maxX = snap10(contentBBox.maxX + padX);
  const maxY = snap10(contentBBox.maxY + padY);
  if (titleText && titleText.trim()) {
    // Ensure narrow single-connector frames (e.g. J2) stay wide enough to comfortably host their title without clipping
    const approxTitleW = Array.from(titleText.trim()).reduce(
      (sum, ch) => sum + (ch.charCodeAt(0) > 0x7f ? 15 : 8.5),
      0,
    );
    maxX = Math.max(maxX, snap10(minX + Math.max(180, approxTitleW + 40)));
  }
  return { minX, minY, maxX, maxY };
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
  > & {
    frame_bbox?: BBox;
    block_title?: string;
    block_description?: string;
    block_color?: string;
    external_anchors?: SchSandboxComponentState[];
    external_wires?: SchSandboxWireState[];
    external_flags?: SchSandboxFlagState[];
    external_ports?: SchSandboxPortState[];
  },
): string | undefined {
  let createCanvas: ((w: number, h: number) => any) | undefined;
  try {
    ({ createCanvas } = require('@napi-rs/canvas'));
  } catch {
    return undefined;
  }
  if (!createCanvas) return undefined;

  const externalAnchors = snapshot.external_anchors ?? [];
  const viewBBox =
    externalAnchors.length > 0
      ? (mergeBBoxes([snapshot.bbox, ...externalAnchors.map((a) => a.fullBBox)]) ?? snapshot.bbox)
      : snapshot.bbox;

  const pad = 75;
  const minX = Math.floor((viewBBox.minX - pad) / 50) * 50;
  const maxX = Math.ceil((viewBBox.maxX + pad) / 50) * 50;
  const minY = Math.floor((viewBBox.minY - pad) / 50) * 50;
  const maxY = Math.ceil((viewBBox.maxY + pad) / 50) * 50;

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

  // Coordinate grid (adaptive minor 10 + major 50/100) + labeled rulers so agent can read exact (x, y)
  if (scale >= 1.35) {
    ctx.strokeStyle = '#F1F5F9';
    ctx.lineWidth = 0.8;
    for (let gx = minX; gx <= maxX; gx += 10) {
      if (gx % 50 === 0) continue;
      const px = toX(gx);
      ctx.beginPath();
      ctx.moveTo(px, headerH + marginT);
      ctx.lineTo(px, canvasH - marginB);
      ctx.stroke();
    }
    for (let gy = minY; gy <= maxY; gy += 10) {
      if (gy % 50 === 0) continue;
      const py = toY(gy);
      ctx.beginPath();
      ctx.moveTo(marginL, py);
      ctx.lineTo(canvasW - marginR, py);
      ctx.stroke();
    }
  }
  ctx.fillStyle = '#475569';
  ctx.font = '10px sans-serif';
  for (let gx = minX; gx <= maxX; gx += 50) {
    const px = toX(gx);
    const isMajor100 = gx % 100 === 0;
    ctx.strokeStyle = isMajor100 ? '#CBD5E1' : '#E2E8F0';
    ctx.lineWidth = isMajor100 ? 1.1 : 0.9;
    ctx.beginPath();
    ctx.moveTo(px, headerH + marginT);
    ctx.lineTo(px, canvasH - marginB);
    ctx.stroke();
    ctx.fillText(String(gx), px - 10, canvasH - 12);
  }
  for (let gy = minY; gy <= maxY; gy += 50) {
    const py = toY(gy);
    const isMajor100 = gy % 100 === 0;
    ctx.strokeStyle = isMajor100 ? '#CBD5E1' : '#E2E8F0';
    ctx.lineWidth = isMajor100 ? 1.1 : 0.9;
    ctx.beginPath();
    ctx.moveTo(marginL, py);
    ctx.lineTo(canvasW - marginR, py);
    ctx.stroke();
    ctx.fillText(String(gy), 6, py + 4);
  }

  // Draw dashed blue module frame preview + title/description header (matches EasyEDA Pro region_box 1:1!)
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
    if (snapshot.block_title) {
      ctx.fillStyle = snapshot.block_color || '#2563EB';
      ctx.font = `bold ${Math.max(11, Math.round(10 * scale))}px "Microsoft YaHei", "PingFang SC", sans-serif`;
      ctx.fillText(snapshot.block_title, fx, toY(fb.maxY + 24));
    }
    if (snapshot.block_description) {
      ctx.fillStyle = '#475569';
      ctx.font = `${Math.max(9, Math.round(7.6 * scale))}px "Microsoft YaHei", "PingFang SC", sans-serif`;
      ctx.fillText(snapshot.block_description.slice(0, 88), fx, toY(fb.maxY + 9));
    }
    ctx.restore();
  }

  // Draw read-only live-canvas wires/flags/ports inside viewport in muted slate so agent sees real corridors!
  const extWires = snapshot.external_wires ?? [];
  if (extWires.length > 0) {
    ctx.save();
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.55)';
    ctx.lineWidth = Math.max(1.2, 1.0 * scale);
    ctx.setLineDash([4, 3]);
    for (const w of extWires) {
      if (w.line.length < 4) continue;
      for (let i = 0; i + 3 < w.line.length; i += 4) {
        const ax = w.line[i], ay = w.line[i + 1], bx = w.line[i + 2], by = w.line[i + 3];
        if (Math.max(ax, bx) < minX || Math.min(ax, bx) > maxX || Math.max(ay, by) < minY || Math.min(ay, by) > maxY) continue;
        ctx.beginPath();
        ctx.moveTo(toX(ax), toY(ay));
        ctx.lineTo(toX(bx), toY(by));
        ctx.stroke();
      }
    }
    ctx.setLineDash([]);
    ctx.restore();
  }
  for (const ef of snapshot.external_flags ?? []) {
    if (ef.x < minX || ef.x > maxX || ef.y < minY || ef.y > maxY) continue;
    ctx.save();
    ctx.fillStyle = 'rgba(148, 163, 184, 0.75)';
    ctx.font = `${Math.max(8, Math.round(6.2 * scale))}px sans-serif`;
    ctx.fillText(`[${sanitizeCanvasAscii(ef.net)}]`, toX(ef.x) + 3, toY(ef.y) - 3);
    ctx.restore();
  }
  for (const ep of snapshot.external_ports ?? []) {
    if (ep.x < minX || ep.x > maxX || ep.y < minY || ep.y > maxY) continue;
    ctx.save();
    ctx.fillStyle = 'rgba(148, 163, 184, 0.8)';
    ctx.font = `${Math.max(8, Math.round(6.2 * scale))}px sans-serif`;
    ctx.fillText(`<${sanitizeCanvasAscii(ep.net)}>`, toX(ep.x) + 4, toY(ep.y) + 3);
    ctx.restore();
  }

  // Draw read-only already-committed external anchor components (muted dashed outline + [ANCHOR] tag)
  for (const c of externalAnchors) {
    const bx1 = toX(c.bodyBBox.minX);
    const by1 = toY(c.bodyBBox.maxY);
    const bw = Math.max(6, (c.bodyBBox.maxX - c.bodyBBox.minX) * scale);
    const bh = Math.max(6, (c.bodyBBox.maxY - c.bodyBBox.minY) * scale);

    ctx.save();
    ctx.fillStyle = 'rgba(241, 245, 249, 0.85)';
    ctx.strokeStyle = '#94A3B8';
    ctx.lineWidth = Math.max(1.2, 1.0 * scale);
    ctx.setLineDash([6, 4]);
    ctx.fillRect(bx1, by1, bw, bh);
    ctx.strokeRect(bx1, by1, bw, bh);
    ctx.setLineDash([]);

    for (const p of c.pins) {
      const px = toX(p.x);
      const py = toY(p.y);
      const clx = Math.max(c.bodyBBox.minX, Math.min(c.bodyBBox.maxX, p.x));
      const cly = Math.max(c.bodyBBox.minY, Math.min(c.bodyBBox.maxY, p.y));
      ctx.strokeStyle = '#94A3B8';
      ctx.lineWidth = Math.max(1.1, 0.9 * scale);
      ctx.beginPath();
      ctx.moveTo(toX(clx), toY(cly));
      ctx.lineTo(px, py);
      ctx.stroke();

      ctx.fillStyle = '#64748B';
      ctx.font = `${Math.max(8, Math.round(6 * scale))}px sans-serif`;
      const isLeft = p.x < c.bodyBBox.minX - 1;
      const isRight = p.x > c.bodyBBox.maxX + 1;
      const isTop = p.y > c.bodyBBox.maxY + 1;
      const pNum = sanitizeCanvasAscii(p.pinNumber);
      if (isLeft) ctx.fillText(pNum, toX(clx) - 11, py - 2);
      else if (isRight) ctx.fillText(pNum, toX(clx) + 3, py - 2);
      else if (isTop) ctx.fillText(pNum, px + 3, toY(cly) - 3);
      else ctx.fillText(pNum, px + 3, toY(cly) + 9);

      if (c.pins.length >= 3 && p.pinName && p.pinName !== p.pinNumber) {
        const pName = sanitizeCanvasAscii(p.pinName).slice(0, 7);
        ctx.fillStyle = '#64748B';
        ctx.font = `${Math.max(7, Math.round(5.6 * scale))}px sans-serif`;
        if (isLeft) ctx.fillText(pName, bx1 + 3, py + 3);
        else if (isRight) {
          const tw = ctx.measureText(pName).width;
          ctx.fillText(pName, bx1 + bw - tw - 3, py + 3);
        }
      }
    }

    ctx.fillStyle = '#64748B';
    ctx.font = `bold ${Math.max(9, Math.round(7.4 * scale))}px sans-serif`;
    ctx.fillText(`${sanitizeCanvasAscii(c.ref)} [ANCHOR]`, bx1, by1 - 5);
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

    if (c.isShortFlag) {
      // Render EasyEDA Pro's native diamond Short-Circuit Flag (`◇`, calibrated 20×8 full / 10×8 diamond)
      const isVert = c.rotation === 90 || c.rotation === 270;
      const cxp = toX(c.x);
      const cyp = toY(c.y);
      const rx = (isVert ? 4 : 5) * scale;
      const ry = (isVert ? 5 : 4) * scale;
      ctx.fillStyle = '#FEF2F2';
      ctx.strokeStyle = '#991B1B';
      ctx.lineWidth = Math.max(1.8, 1.4 * scale);
      ctx.beginPath();
      ctx.moveTo(cxp - rx, cyp);
      ctx.lineTo(cxp, cyp - ry);
      ctx.lineTo(cxp + rx, cyp);
      ctx.lineTo(cxp, cyp + ry);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    } else {
      ctx.fillStyle = c.pins.length >= 3 ? '#FFFBEB' : '#FEF2F2';
      ctx.strokeStyle = '#991B1B';
      ctx.lineWidth = Math.max(1.4, 1.1 * scale);
      ctx.fillRect(bx1, by1, bw, bh);
      ctx.strokeRect(bx1, by1, bw, bh);
    }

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

    // Ref & Value labels (single source of truth: live attrs / symbol textAnchors / pin-free-side fallback)
    const textLabels =
      c.textLabels && c.textLabels.length > 0
        ? c.textLabels
        : resolveComponentTextLabels(c.bodyBBox, c.fullBBox, c.pins.length, c.ref, c.displayName, {
            originX: c.x,
            originY: c.y,
            rotation: c.rotation,
            mirror: c.mirror,
            textAnchors: c.textAnchors,
            pins: c.pins,
          });
    for (const lbl of textLabels) {
      const rendered = sanitizeCanvasAscii(lbl.text).slice(0, 24);
      if (!rendered) continue;
      const isDesignator = lbl.key.trim().toLowerCase() === 'designator';
      const fontRatio = lbl.fontSize && lbl.fontSize > 0 ? lbl.fontSize / 10 : 1;
      const pxSize = isDesignator
        ? Math.max(10, Math.round(7.8 * scale * fontRatio))
        : Math.max(9, Math.round(7 * scale * fontRatio));
      ctx.save();
      ctx.font = isDesignator ? `bold ${pxSize}px sans-serif` : `${pxSize}px sans-serif`;
      ctx.fillStyle = isDesignator ? '#1E3A8A' : '#2563EB';
      ctx.textAlign = lbl.alignHorizontal;
      ctx.textBaseline = lbl.alignVertical;
      ctx.translate(toX(lbl.x), toY(lbl.y));
      if (lbl.rotation) {
        // Canvas Y is downward, so CCW schematic angle rotates negatively on canvas
        ctx.rotate((-lbl.rotation * Math.PI) / 180);
      }
      ctx.fillText(rendered, 0, 0);
      ctx.restore();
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
    ctx.lineTo(8 * s, -5 * s);
    ctx.lineTo(40 * s, -5 * s);
    ctx.lineTo(40 * s, 5 * s);
    ctx.lineTo(8 * s, 5 * s);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();

    const label = sanitizeCanvasAscii(pt.net);
    ctx.fillStyle = '#C2410C';
    ctx.font = `bold ${Math.max(9, Math.round(7.2 * scale))}px sans-serif`;
    const tw = ctx.measureText(label).width;
    if (outDir === 0) {
      ctx.fillText(label, px + 45 * s, py + 3);
    } else if (outDir === 180) {
      ctx.fillText(label, px - 45 * s - tw, py + 3);
    } else if (outDir === 90) {
      // Vertical upward NetPort: rotate text -90° along port axis to match EasyEDA Pro 1:1
      ctx.save();
      ctx.translate(px + 3, py - 45 * s);
      ctx.rotate(-Math.PI / 2);
      ctx.fillText(label, 0, 0);
      ctx.restore();
    } else {
      // Vertical downward NetPort: rotate text -90° extending downward beyond port body
      ctx.save();
      ctx.translate(px + 3, py + 45 * s + tw);
      ctx.rotate(-Math.PI / 2);
      ctx.fillText(label, 0, 0);
      ctx.restore();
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

export async function sandboxSchBlock(
  input: SchBlockSandboxInput,
  bridge?: EdaBridge,
): Promise<SchBlockSandboxResult> {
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
    const spec = cached.specByRef?.get(refUp);
    const dev = cached.deviceByRef?.get(refUp);
    if (dev?.isShortFlag || isShortFlagSpec(spec)) continue;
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
  let hasExplicitXYOverrides = false;
  for (const o of input.overrides ?? []) {
    if (typeof o.rotation === 'number') lockedRotRefs.add(o.ref.trim().toUpperCase());
    if (typeof o.x === 'number' || typeof o.y === 'number' || Boolean(o.align?.to)) {
      hasExplicitXYOverrides = true;
    }
  }

  // 0b. Collect committed components from prior blocks on this page (deduplicated across page alias keys)
  const localRefSet = new Set(input.refs.map((r) => r.trim().toUpperCase()));
  const pageAliasKeys = Array.from(
    new Set(
      [resolvedKey, cached.pageName, input.target_page]
        .filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
        .map((k) => k.trim().toLowerCase()),
    ),
  );
  const committedBlockCompsById = new Map<number, SchSandboxComponentState[]>();
  for (const aliasKey of pageAliasKeys) {
    const pageMap = committedComponentsByPage.get(aliasKey);
    if (!pageMap) continue;
    for (const [bid, comps] of pageMap.entries()) {
      if (bid === input.block_id) continue;
      if (!committedBlockCompsById.has(bid)) {
        committedBlockCompsById.set(bid, comps);
      }
    }
  }
  const committedCompByRef = new Map<string, { comp: SchSandboxComponentState; blockId?: number }>();
  for (const [bid, comps] of committedBlockCompsById.entries()) {
    for (const c of comps) {
      const rUp = c.ref.trim().toUpperCase();
      if (!committedCompByRef.has(rUp)) {
        committedCompByRef.set(rUp, { comp: c, blockId: bid });
      }
    }
  }
  for (const liveComp of input.live_committed_components ?? []) {
    const rUp = liveComp.ref.trim().toUpperCase();
    if (rUp && !committedCompByRef.has(rUp)) {
      committedCompByRef.set(rUp, { comp: liveComp });
    }
  }

  // Read-only live canvas hydration: whenever a live bridge is supplied, read already-placed
  // components (even those landed via legacy `block_action="place"` or moved by `eda_sch_edit`!),
  // existing wires, flags, and NetPorts so subsequent blocks NEVER lose cross-block anchors or
  // land blindly on top of existing wires/ports!
  const liveExternalParts: SchSandboxComponentState[] = [];
  const liveExternalWires: SchSandboxWireState[] = [];
  const liveExternalFlags: SchSandboxFlagState[] = [];
  const liveExternalPorts: SchSandboxPortState[] = [];
  const liveFrameBoxes: BBox[] = [];
  if (bridge) {
    try {
      const pageCheck = input.target_page
        ? await ensureTargetSchematicPage(bridge, input.target_page)
        : { ok: true };
      if (pageCheck.ok) {
        const [liveCtx, liveWiresRaw, liveRectsRaw] = await Promise.all([
          collectPageGeometryContext(bridge),
          fetchAllSchematicWires(bridge).catch(() => []),
          bridge.callEda('sch_PrimitiveRectangle.getAll', [], 8000).catch(() => []),
        ]);
        if (Array.isArray(liveRectsRaw)) {
          for (const rr of liveRectsRaw as Array<Record<string, unknown>>) {
            const x = Number(rr?.topLeftX ?? rr?.x);
            const y = Number(rr?.topLeftY ?? rr?.y);
            const w = Number(rr?.width);
            const h = Number(rr?.height);
            if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) continue;
            if (Math.abs(w) < 60 || Math.abs(h) < 40) continue;
            // EasyEDA Pro schematic rectangles anchor topLeftX/topLeftY and extend +X (right), -Y (down)
            const minX = Math.min(x, x + w);
            const maxX = Math.max(x, x + w);
            const minY = Math.min(y, y - Math.abs(h));
            const maxY = Math.max(y, y - Math.abs(h));
            // Reserve +55 top headroom for the module title & description sitting above the dashed frame
            liveFrameBoxes.push({ minX, minY, maxX, maxY: maxY + 55 });
          }
        }
        const pinsByPid = new Map<string, Array<{ pinNumber: string; pinName: string; x: number; y: number; rotation: 0 | 90 | 180 | 270 }>>();
        for (const p of liveCtx.allPins) {
          const arr = pinsByPid.get(p.primitiveId) ?? [];
          arr.push({
            pinNumber: p.pinNumber,
            pinName: p.pinName,
            x: roundHalf(p.x),
            y: roundHalf(p.y),
            rotation: normalizeRotation90(p.rotation),
          });
          pinsByPid.set(p.primitiveId, arr);
        }
        for (const obs of liveCtx.obstacles) {
          const rUp = obs.ref.trim().toUpperCase();
          if (!rUp || localRefSet.has(rUp)) continue;
          const livePins = pinsByPid.get(obs.primitiveId) ?? [];
          const prevEntry = committedCompByRef.get(rUp);
          const hydrated: SchSandboxComponentState = {
            ref: obs.ref,
            primitiveId: `vsb_live_${obs.primitiveId}`,
            x: roundHalf(obs.x),
            y: roundHalf(obs.y),
            rotation: normalizeRotation90(obs.rotation),
            mirror: Boolean(obs.mirror),
            displayName: obs.displayValue ?? prevEntry?.comp.displayName ?? obs.ref,
            bodyBBox: { ...obs.bodyBBox },
            fullBBox: { ...obs.fullBBox },
            pins: livePins,
            ...(obs.textAnchors && obs.textAnchors.length > 0
              ? { textAnchors: obs.textAnchors.map((a) => ({ ...a })) }
              : {}),
            ...(obs.textLabels && obs.textLabels.length > 0
              ? { textLabels: obs.textLabels.map((l) => ({ ...l, bbox: { ...l.bbox } })) }
              : {}),
          };
          liveExternalParts.push(hydrated);
          // Live canvas truth supersedes any stale in-memory snapshot (e.g. if moved by eda_sch_edit)
          committedCompByRef.set(rUp, { comp: hydrated, blockId: prevEntry?.blockId });
        }
        for (const raw of liveCtx.rawComps) {
          const compType = String(raw.componentType ?? '').toLowerCase();
          const pid = String(raw.primitiveId ?? '');
          const rx = roundHalf(Number(raw.x ?? 0));
          const ry = roundHalf(Number(raw.y ?? 0));
          const rot = normalizeRotation90(Number(raw.rotation ?? 0));
          const net = String(raw.net ?? raw.name ?? '').trim();
          if (!pid || !net || !Number.isFinite(rx) || !Number.isFinite(ry)) continue;
          if (compType === 'netflag') {
            const ident = inferNetFlagIdentification(raw, net);
            liveExternalFlags.push({
              primitiveId: `vsb_extf_${pid}`,
              kind: kindFromFlagIdent(ident, net),
              net,
              x: rx,
              y: ry,
              rotation: rot,
            });
          } else if (compType === 'netport') {
            liveExternalPorts.push({
              primitiveId: `vsb_extp_${pid}`,
              dir: inferNetPortDirection(raw),
              net,
              x: rx,
              y: ry,
              rotation: rot,
            });
          }
        }
        if (Array.isArray(liveWiresRaw)) {
          let wIdx = 0;
          for (const rw of liveWiresRaw as Array<Record<string, unknown>>) {
            const segs = extractRawWireSegments(rw.line);
            if (segs.length === 0) continue;
            const flat: number[] = [];
            for (const [a, b] of segs) flat.push(a.x, a.y, b.x, b.y);
            liveExternalWires.push({
              primitiveId: `vsb_extw_${String(rw.primitiveId ?? ++wIdx)}`,
              net: String(rw.net ?? '').trim(),
              line: flat,
            });
          }
        }
      }
    } catch {
      // Non-fatal: headless/mock bridges without live canvas APIs fall back cleanly to in-memory registry
    }
  }
  const committedRefSet = new Set(committedCompByRef.keys());

  // Resolve block work items before slot placement so cross-block external anchors are mounted upfront
  const work =
    input.work && input.work.length > 0
      ? input.work
      : deriveWorkFromBlueprint(input.refs, cached, committedRefSet);

  // Scan cross-block references in `work` (kind === 'nets') and `overrides` (`align.to`)
  const externalRefsNeeded = new Set<string>();
  for (const item of work) {
    if (item.kind !== 'nets') continue;
    for (const pinSpec of item.pins) {
      const refUp = extractRefFromPinSpec(pinSpec);
      if (refUp && !localRefSet.has(refUp)) externalRefsNeeded.add(refUp);
    }
  }
  for (const ov of input.overrides ?? []) {
    if (ov.align?.to) {
      const refUp = extractRefFromPinSpec(ov.align.to);
      if (refUp && !localRefSet.has(refUp)) externalRefsNeeded.add(refUp);
    }
  }

  const externalAnchorParts: SchSandboxComponentState[] = [];
  const anchorBlockIds = new Set<number>();
  const unresolvedExternalRefs: string[] = [];
  const mountedExternalRefSet = new Set<string>();
  for (const extRefUp of externalRefsNeeded) {
    let hit = committedCompByRef.get(extRefUp);
    if (!hit && /^[A-Z]+\d+[A-Z]$/.test(extRefUp)) {
      hit = committedCompByRef.get(extRefUp.slice(0, -1));
    }
    if (hit) {
      const hitRefUp = hit.comp.ref.trim().toUpperCase();
      if (!mountedExternalRefSet.has(hitRefUp)) {
        mountedExternalRefSet.add(hitRefUp);
        const cloned = cloneSandboxComponent(hit.comp);
        cloned.primitiveId = `vsb_ext_${externalAnchorParts.length + 1}_${cloned.ref}`;
        externalAnchorParts.push(cloned);
      }
      if (hit.blockId !== undefined) anchorBlockIds.add(hit.blockId);
    } else {
      unresolvedExternalRefs.push(extRefUp);
    }
  }

  // 1. Resolve initial slots: explicit override (xy / align.to) > previous sandbox snapshot > cached Draft slot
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
  const resolvedCandidateParts = new Map<string, SchSandboxComponentState>();
  const findAlignTargetPin = (
    pinSpec: string,
  ): { x: number; y: number; rotation: 0 | 90 | 180 | 270 } | undefined => {
    const trimmed = pinSpec.trim();
    const dotIdx = trimmed.indexOf('.');
    if (dotIdx <= 0) return undefined;
    const refTarget = trimmed.slice(0, dotIdx).trim().toUpperCase();
    const pinTarget = trimmed.slice(dotIdx + 1).trim().toUpperCase().replace(/^\d+:/, '');
    const matchPin = (
      pins: readonly { pinNumber: string; pinName: string; x: number; y: number; rotation: 0 | 90 | 180 | 270 }[],
    ) => pins.find((p) => p.pinNumber.toUpperCase() === pinTarget || p.pinName.toUpperCase() === pinTarget);
    const ext = externalAnchorParts.find((c) => c.ref.toUpperCase() === refTarget);
    if (ext) return matchPin(ext.pins);
    const prevBuilt = resolvedCandidateParts.get(refTarget);
    if (prevBuilt) return matchPin(prevBuilt.pins);
    return undefined;
  };

  let fallbackX = 120;
  for (const rawRef of input.refs) {
    const refUp = rawRef.trim().toUpperCase();
    const cachedSlot: DraftPlannedSlot | undefined = cached.slotByRef.get(refUp);
    const prevComp = prevByRef.get(refUp);
    const ov = overrideByRef.get(refUp);
    const spec = cached.specByRef?.get(refUp);
    const dev = cached.deviceByRef?.get(refUp);
    const geom = cached.geomByRef?.get(refUp) ?? cached.geomByRef?.get(rawRef);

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

    let x =
      typeof ov?.x === 'number'
        ? roundHalf(ov.x)
        : prevComp
          ? prevComp.x
          : cachedSlot
            ? cachedSlot.x
            : fallbackX;
    let y =
      typeof ov?.y === 'number'
        ? roundHalf(ov.y)
        : prevComp
          ? prevComp.y
          : cachedSlot
            ? cachedSlot.y
            : 160;

    if (ov?.align?.to && typeof ov.x !== 'number' && typeof ov.y !== 'number' && geom) {
      const targetPin = findAlignTargetPin(ov.align.to);
      const myPinQuery = ov.align.my_pin.trim().toUpperCase();
      const localPin = geom.pins.find(
        (p) => p.pinNumber.toUpperCase() === myPinQuery || p.pinName.toUpperCase() === myPinQuery,
      );
      if (targetPin && localPin) {
        const tv = dirVectorFromRotation(targetPin.rotation);
        const gap = typeof ov.align.gap === 'number' ? ov.align.gap : 50;
        const desiredX = roundHalf(targetPin.x + tv.dx * gap + (ov.align.dx ?? 0));
        const desiredY = roundHalf(targetPin.y + tv.dy * gap + (ov.align.dy ?? 0));
        const solved = solveOriginForPinAlign(localPin.x, localPin.y, desiredX, desiredY, rotation, mirror);
        x = solved.x;
        y = solved.y;
      }
    }

    const candRef = spec?.ref || cachedSlot?.ref || rawRef;
    candidates.push({
      ref: candRef,
      x,
      y,
      rotation,
      mirror,
      value: spec?.value ?? dev?.defaultValue,
      libId: dev?.name,
    });
    resolvedCandidateParts.set(
      refUp,
      buildSandboxComponent(candRef, `vsb_pre_${candidates.length}`, x, y, rotation, mirror, geom, spec, dev),
    );
    fallbackX += 90;
  }

  // 2. Auto-orient non-polarized 2-pin passives against actual neighbor pins (including mounted external anchors!)
  const blockNetsForOrient: DraftNetInput[] = cached.normalizedNets.length > 0
    ? cached.normalizedNets
    : work.map((w) => ({ name: w.name, pins: w.pins }));
  let autoFlipped: string[] = [];
  if (input.auto_orient_2pin !== false && cached.geomByRef) {
    if (externalAnchorParts.length > 0) {
      const orientSlots = [...candidates];
      const orientLocked = new Set(lockedRotRefs);
      const orientGeomMap = new Map<string, SymbolGeometry>(cached.geomByRef);
      for (const ext of externalAnchorParts) {
        const extUp = ext.ref.toUpperCase();
        orientLocked.add(extUp);
        const hasGeom = orientGeomMap.has(extUp) || orientGeomMap.has(ext.ref);
        if (!hasGeom) {
          orientGeomMap.set(extUp, {
            symbolUuid: ext.ref,
            bodyBBox: {
              minX: ext.bodyBBox.minX - ext.x,
              minY: ext.bodyBBox.minY - ext.y,
              maxX: ext.bodyBBox.maxX - ext.x,
              maxY: ext.bodyBBox.maxY - ext.y,
            },
            fullBBox: {
              minX: ext.fullBBox.minX - ext.x,
              minY: ext.fullBBox.minY - ext.y,
              maxX: ext.fullBBox.maxX - ext.x,
              maxY: ext.fullBBox.maxY - ext.y,
            },
            pins: ext.pins.map((p) => ({
              pinNumber: p.pinNumber,
              pinName: p.pinName,
              x: p.x - ext.x,
              y: p.y - ext.y,
              rotation: p.rotation,
              side:
                p.rotation === 180
                  ? 'left'
                  : p.rotation === 0
                    ? 'right'
                    : p.rotation === 90
                      ? 'top'
                      : 'bottom',
              length: 10,
            })),
          });
        }
        orientSlots.push({
          ref: ext.ref,
          x: ext.x,
          y: ext.y,
          rotation: hasGeom ? ext.rotation : 0,
          mirror: hasGeom ? ext.mirror : false,
          value: ext.value,
          libId: ext.displayName,
        });
      }
      const rawFlipped = autoOrient2PinSlots(orientSlots, blockNetsForOrient, orientGeomMap, orientLocked);
      for (let i = 0; i < candidates.length; i++) {
        candidates[i].rotation = orientSlots[i].rotation;
      }
      autoFlipped = rawFlipped.filter((r) => localRefSet.has(r.trim().toUpperCase()));
    } else {
      autoFlipped = autoOrient2PinSlots(candidates, blockNetsForOrient, cached.geomByRef, lockedRotRefs);
    }
  }

  // 3. Build sandbox component instances (strictly ONLY this block's own parts!)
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
  //    When this block directly connects to committed external anchor(s), EXCLUDE the anchor's own block box from
  //    macro push-away so we never fling tightly-coupled blocks (e.g. LSE crystal/VREF caps beside MCU U2) across the sheet!
  const committedBoxMap = new Map<number, BBox>();
  for (const aliasKey of pageAliasKeys) {
    const pageBoxes = committedBoxesByPage.get(aliasKey);
    if (!pageBoxes) continue;
    for (const [bid, b] of pageBoxes.entries()) {
      if (bid === input.block_id) continue;
      if (!committedBoxMap.has(bid)) committedBoxMap.set(bid, b);
    }
  }
  const nonAnchorInputBoxes = (input.committed_boxes ?? []).filter(
    (cb) => !externalAnchorParts.some((ext) => bboxesOverlap(ext.fullBBox, cb, true)),
  );
  const nonAnchorLiveFrames = liveFrameBoxes.filter(
    (fb) => !externalAnchorParts.some((ext) => bboxesOverlap(ext.fullBBox, fb, true)),
  );
  const recordedCommittedBoxes: BBox[] = [
    ...nonAnchorInputBoxes,
    ...Array.from(committedBoxMap.entries())
      .filter(([bid]) => !anchorBlockIds.has(bid))
      .map(([, b]) => b),
    ...nonAnchorLiveFrames,
  ];
  // Also protect live-canvas external components NOT yet covered by a recorded/drawn frame
  // (e.g. a prior block that fell back from commit to legacy place+connect like Block 3!)
  const uncoveredLivePartBoxes: BBox[] = [];
  const externalAnchorRefSet = new Set(externalAnchorParts.map((ext) => ext.ref.trim().toUpperCase()));
  for (const ext of liveExternalParts) {
    if (externalAnchorRefSet.has(ext.ref.trim().toUpperCase())) continue;
    if (recordedCommittedBoxes.some((cb) => bboxesOverlap(ext.fullBBox, cb, true))) continue;
    uncoveredLivePartBoxes.push({
      minX: ext.fullBBox.minX - 50,
      minY: ext.fullBBox.minY - 50,
      maxX: ext.fullBBox.maxX + 50,
      maxY: ext.fullBBox.maxY + 75,
    });
  }
  const committedBoxes: BBox[] = [...recordedCommittedBoxes, ...uncoveredLivePartBoxes];
  let shiftedFromCommitted: { dx: number; dy: number } | undefined;
  const applyBlockShift = (sdx: number, sdy: number) => {
    if (sdx === 0 && sdy === 0) return;
    shiftedFromCommitted = {
      dx: roundHalf((shiftedFromCommitted?.dx ?? 0) + sdx),
      dy: roundHalf((shiftedFromCommitted?.dy ?? 0) + sdy),
    };
    parts = parts.map((p, idx) => {
      const refUp = p.ref.toUpperCase();
      return buildSandboxComponent(
        p.ref,
        `vsb_c_${idx + 1}`,
        p.x + sdx,
        p.y + sdy,
        p.rotation,
        p.mirror,
        cached.geomByRef?.get(refUp) ?? cached.geomByRef?.get(p.ref),
        cached.specByRef?.get(refUp),
        cached.deviceByRef?.get(refUp),
      );
    });
  };

  if (input.avoid_committed !== false && committedBoxes.length > 0 && parts.length > 0) {
    const barePreBox = mergeBBoxes(parts.map((p) => p.fullBBox));
    if (barePreBox) {
      // Reserve anticipated outer envelope (wires/flags/ports + dashed frame + 2-line Chinese title above)
      // plus generous construction gap on the wall-free infinite draft desk ("先摆远再来靠近").
      const estOuterPreBox: BBox = {
        minX: barePreBox.minX - 60,
        minY: barePreBox.minY - 60,
        maxX: barePreBox.maxX + 60,
        maxY: barePreBox.maxY + 100,
      };
      const gapX = 160;
      const gapY = 180;
      let dx = 0;
      let dy = 0;
      const sheetMaxX = safeArea.drawable_bbox?.maxX ?? 1630;
      for (let attempt = 0; attempt < 10; attempt++) {
        const cur: BBox = {
          minX: estOuterPreBox.minX + dx,
          minY: estOuterPreBox.minY + dy,
          maxX: estOuterPreBox.maxX + dx,
          maxY: estOuterPreBox.maxY + dy,
        };
        const hit = committedBoxes.find((cb) => bboxesOverlap(expandBBox(cur, 40), cb, false));
        if (!hit) break;
        const nextRightX = Math.ceil((hit.maxX + gapX) / 10) * 10;
        if (nextRightX + (cur.maxX - cur.minX) <= sheetMaxX + 500) {
          dx += nextRightX - cur.minX;
        } else {
          // Wrap UP into +Y (first quadrant!)
          const topCommittedY = Math.max(...committedBoxes.map((b) => b.maxY));
          const nextRowY = Math.ceil((topCommittedY + gapY) / 10) * 10;
          dx = Math.round((80 - estOuterPreBox.minX) / 10) * 10;
          dy = nextRowY - estOuterPreBox.minY;
        }
      }
      applyBlockShift(dx, dy);
    }
  }

  // Fine-grained body clearance against connected external anchor(s) when caller did NOT pass explicit overrides:
  // nudge by the minimal step along the connected anchor pins' outward exit side instead of flinging across the sheet.
  if (
    input.avoid_committed !== false &&
    externalAnchorParts.length > 0 &&
    !hasExplicitXYOverrides &&
    parts.length > 0
  ) {
    const anchorBlockBodies: BBox[] = [];
    const seenAnchorBodyRefs = new Set<string>();
    const addAnchorBody = (c: SchSandboxComponentState) => {
      const rUp = c.ref.toUpperCase();
      if (seenAnchorBodyRefs.has(rUp)) return;
      seenAnchorBodyRefs.add(rUp);
      anchorBlockBodies.push(c.bodyBBox);
    };
    for (const ext of externalAnchorParts) addAnchorBody(ext);
    for (const abid of anchorBlockIds) {
      for (const c of committedBlockCompsById.get(abid) ?? []) addAnchorBody(c);
    }

    const bodyMargin = 16;
    const collidesAt = (sdx: number, sdy: number): boolean => {
      for (const p of parts) {
        const shiftedBody: BBox = {
          minX: p.bodyBBox.minX + sdx,
          minY: p.bodyBBox.minY + sdy,
          maxX: p.bodyBBox.maxX + sdx,
          maxY: p.bodyBBox.maxY + sdy,
        };
        if (anchorBlockBodies.some((ab) => bboxesOverlap(expandBBox(shiftedBody, bodyMargin), ab, false))) {
          return true;
        }
      }
      if (committedBoxes.length > 0) {
        const uBox = mergeBBoxes(parts.map((p) => p.fullBBox));
        if (uBox) {
          const shiftedU: BBox = {
            minX: uBox.minX + sdx,
            minY: uBox.minY + sdy,
            maxX: uBox.maxX + sdx,
            maxY: uBox.maxY + sdy,
          };
          if (committedBoxes.some((cb) => bboxesOverlap(expandBBox(shiftedU, 60), cb, false))) {
            return true;
          }
        }
      }
      return false;
    };

    if (collidesAt(0, 0)) {
      let sumVx = 0;
      let sumVy = 0;
      const findExternalAnchorPin = (
        pinSpec: string,
      ): { x: number; y: number; rotation: 0 | 90 | 180 | 270 } | undefined => {
        const trimmed = pinSpec.trim();
        const dotIdx = trimmed.indexOf('.');
        if (dotIdx <= 0) return undefined;
        const refTarget = trimmed.slice(0, dotIdx).trim().toUpperCase();
        const pinTarget = trimmed.slice(dotIdx + 1).trim().toUpperCase().replace(/^\d+:/, '');
        const ext = externalAnchorParts.find((c) => c.ref.toUpperCase() === refTarget);
        if (!ext) return undefined;
        return ext.pins.find(
          (p) => p.pinNumber.toUpperCase() === pinTarget || p.pinName.toUpperCase() === pinTarget,
        );
      };
      for (const item of work) {
        if (item.kind !== 'nets') continue;
        for (const pinSpec of item.pins) {
          const tp = findExternalAnchorPin(pinSpec);
          if (tp) {
            const v = dirVectorFromRotation(tp.rotation);
            sumVx += v.dx;
            sumVy += v.dy;
          }
        }
      }
      const primaryDir: [number, number] =
        Math.abs(sumVx) >= Math.abs(sumVy)
          ? [sumVx < 0 ? -1 : 1, 0]
          : [0, sumVy < 0 ? -1 : 1];
      const candidateDirs: Array<[number, number]> =
        primaryDir[0] !== 0
          ? [primaryDir, [0, 1], [0, -1], [-primaryDir[0], 0]]
          : [primaryDir, [1, 0], [-1, 0], [0, -primaryDir[1]]];
      const drawMinX = safeArea.drawable_bbox?.minX ?? 25;
      const drawMinY = safeArea.drawable_bbox?.minY ?? 25;
      const preUnion = mergeBBoxes(parts.map((p) => p.fullBBox));

      let foundShift: [number, number] | undefined;
      for (const [dirX, dirY] of candidateDirs) {
        for (const step of [20, 40, 60, 80, 100, 120, 140, 160, 200, 240, 300]) {
          const sdx = dirX * step;
          const sdy = dirY * step;
          if (preUnion && (preUnion.minX + sdx < drawMinX || preUnion.minY + sdy < drawMinY)) continue;
          if (!collidesAt(sdx, sdy)) {
            foundShift = [sdx, sdy];
            break;
          }
        }
        if (foundShift) break;
      }
      if (foundShift) {
        applyBlockShift(foundShift[0], foundShift[1]);
      }
    }
  }

  // Clamp initial block above bottom-left sheet drawable margin (+X/+Y) when caller did NOT pass explicit XY,
  // preventing a 5-unit dip below `drawBBox.minY` (e.g. minY=20 < 25) from falsely triggering A3->A2 enlargement!
  if (!hasExplicitXYOverrides && parts.length > 0 && externalAnchorParts.length === 0) {
    const preBox = mergeBBoxes(parts.map((p) => p.fullBBox));
    if (preBox) {
      const safeMinX = (safeArea.drawable_bbox?.minX ?? 25) + 55;
      const safeMinY = (safeArea.drawable_bbox?.minY ?? 25) + 55;
      const shiftX = preBox.minX < safeMinX ? Math.ceil((safeMinX - preBox.minX) / 10) * 10 : 0;
      const shiftY = preBox.minY < safeMinY ? Math.ceil((safeMinY - preBox.minY) / 10) * 10 : 0;
      if (shiftX > 0 || shiftY > 0) {
        applyBlockShift(shiftX, shiftY);
      }
    }
  }

  // 5. Execute the EXACT production `connectSchematicNets` on VirtualSchBridge
  //    (with read-only connected external anchors + nearby live canvas parts/wires/flags/ports mounted!)
  const blockRoughBox = mergeBBoxes(parts.map((p) => p.fullBBox));
  const nearbyLiveParts: SchSandboxComponentState[] = [];
  const mountedExtPartRefs = new Set(externalAnchorParts.map((e) => e.ref.trim().toUpperCase()));
  for (const lp of liveExternalParts) {
    const rUp = lp.ref.trim().toUpperCase();
    if (mountedExtPartRefs.has(rUp)) continue;
    if (!blockRoughBox || bboxesOverlap(expandBBox(blockRoughBox, 320), lp.fullBBox, false)) {
      mountedExtPartRefs.add(rUp);
      nearbyLiveParts.push(cloneSandboxComponent(lp));
    }
  }
  const allExternalParts = [...externalAnchorParts, ...nearbyLiveParts];
  const virt = createVirtualSchBridge(
    parts,
    safeArea,
    cached.pageName || input.target_page || 'Sandbox',
    cached.pageUuid || 'vsb-page',
    allExternalParts,
    liveExternalWires.length > 0 || liveExternalFlags.length > 0 || liveExternalPorts.length > 0
      ? {
          wires: liveExternalWires,
          flags: liveExternalFlags,
          ports: liveExternalPorts,
        }
      : undefined,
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
      wp.show_label === true;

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

  const connectInput = workToConnectInput(work, manualWireNets, input.flag_overrides);
  const connRes = (await connectSchematicNets(virt.bridge, connectInput)) as Record<string, unknown>;

  // 6. Collect objective defects (visual overlaps, pin-exit bends, wire-over-body, failed routes)
  const issues: string[] = [];
  const defects: SchSandboxDefectOverlay[] = [];

  for (const extRefUp of unresolvedExternalRefs) {
    if (cached.slotByRef.has(extRefUp)) {
      issues.push(
        `外部跨块锚点缺失: 器件 ${extRefUp} 不在本块 refs 中且未在已落盘块注册表中找到（可能前序块尚未通过 block_action="commit" 落盘或改用了兼容 place 落盘）；请先 commit 含 ${extRefUp} 的前序块、传入 live_committed_components，或改用 block_action="place" 实盘落件后再调 eda_sch_connect 跨块连线。`,
      );
    } else {
      issues.push(
        `外部跨块锚点缺失: 器件 ${extRefUp} 不在本块 refs 中，也未在已落盘块注册表及 Draft 预查槽位中找到，无法在沙盒解析其引脚坐标；请核对位号或改用 block_action="place" 实盘落件后连线。`,
      );
    }
  }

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

  // Forward objective crowding/overlap/short-risk warnings emitted by `connectSchematicNets` in `style_warnings`
  // (previously dropped silently because `connectSchematicNets` puts them in `style_warnings`, not `visual_overlaps`!)
  const connectStyleWarnings = Array.isArray(connRes.style_warnings)
    ? (connRes.style_warnings as unknown[]).map((w) => String(w ?? '').trim()).filter(Boolean)
    : [];
  const blockingStyleWarnings: string[] = [];
  for (const sw of connectStyleWarnings) {
    if (/^(?:视觉压字告警|端口拥挤告警|导线穿字提示|物理短路告警|短路风险|悬空线尾告警)/.test(sw)) {
      blockingStyleWarnings.push(sw);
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

  const allObstacleParts = allExternalParts.length > 0 ? [...parts, ...allExternalParts] : parts;
  const bodyCrossings = detectWireBodyIntrusions(allObstacleParts, virt.wires);
  for (const bc of bodyCrossings) {
    issues.push(bc.detail);
    defects.push(bc);
  }

  // Component-to-component body overlap check (intra-block + against ALL external live/committed parts),
  // PLUS guard against placing a new component's body/pins on top of existing live wires, flags, or NetPorts!
  const extWireSegs: Array<[Point2D, Point2D]> = [];
  for (const ew of liveExternalWires) {
    for (let i = 0; i + 3 < ew.line.length; i += 4) {
      const a: Point2D = { x: ew.line[i], y: ew.line[i + 1] };
      const b: Point2D = { x: ew.line[i + 2], y: ew.line[i + 3] };
      if (Math.hypot(b.x - a.x, b.y - a.y) >= 0.5) extWireSegs.push([a, b]);
    }
  }
  const extFlagPortBoxes: Array<{ label: string; box: BBox }> = [];
  for (const ef of liveExternalFlags) {
    extFlagPortBoxes.push({
      label: `旗标 ${ef.net}`,
      box: estimateFlagBBox(ef.kind, ef.x, ef.y, ef.rotation, ef.net),
    });
  }
  for (const ep of liveExternalPorts) {
    const pDir = inferPortWireDir(`NetPort-${ep.dir}`, ep.rotation);
    extFlagPortBoxes.push({
      label: `端口 ${ep.net}`,
      box: estimatePortBBox(pDir, ep.x, ep.y, netPortDeviceHidesName(`NetPort-${ep.dir}`) ? undefined : ep.net),
    });
  }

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
    for (const ext of allExternalParts) {
      if (bboxesOverlap(expandBBox(parts[i].bodyBBox, 4), ext.bodyBBox, false)) {
        const desc = `器件本体碰撞: ${parts[i].ref} 与已落盘器件 ${ext.ref}`;
        issues.push(desc);
        defects.push({
          kind: 'overlap',
          label: `${parts[i].ref}/${ext.ref}`,
          detail: desc,
          box: mergeBBoxes([parts[i].bodyBBox, ext.bodyBBox]) ?? parts[i].bodyBBox,
        });
      }
    }
    // Existing live wire slicing across new component body or pin leads (catches R81 landing on VCC_SDIO!)
    const shrunkFull: BBox = {
      minX: parts[i].fullBBox.minX + 1,
      minY: parts[i].fullBBox.minY + 1,
      maxX: parts[i].fullBBox.maxX - 1,
      maxY: parts[i].fullBBox.maxY - 1,
    };
    if (shrunkFull.maxX > shrunkFull.minX && shrunkFull.maxY > shrunkFull.minY) {
      const hitWire = extWireSegs.find(([a, b]) => segmentIntersectsRect(a, b, shrunkFull));
      if (hitWire) {
        const desc = `器件压住已有导线: ${parts[i].ref} 压住了既有导线 (${hitWire[0].x},${hitWire[0].y})->(${hitWire[1].x},${hitWire[1].y})，请移到空旷区再展开`;
        issues.push(desc);
        defects.push({
          kind: 'body_cross',
          label: `WIRE>${parts[i].ref}`,
          detail: desc,
          box: parts[i].fullBBox,
        });
      }
    }
    const hitFp = extFlagPortBoxes.find((fp) => bboxesOverlap(parts[i].fullBBox, fp.box, true));
    if (hitFp) {
      const desc = `器件压住已有${hitFp.label}: ${parts[i].ref} 与既有${hitFp.label}重叠，请拉远移到空旷区`;
      issues.push(desc);
      defects.push({
        kind: 'overlap',
        label: `PORT>${parts[i].ref}`,
        detail: desc,
        box: mergeBBoxes([parts[i].fullBBox, hitFp.box]) ?? parts[i].fullBBox,
      });
    }
  }

  // Quality Check 1: Overlong U-bend detours on intra-block & cross-block 2-pin local direct nets
  {
    const pinCoordMap = new Map<string, Point2D>();
    for (const part of allObstacleParts) {
      const rUp = part.ref.toUpperCase();
      for (const pin of part.pins) {
        pinCoordMap.set(`${rUp}.${pin.pinNumber.toUpperCase()}`, { x: pin.x, y: pin.y });
      }
    }
    const allSegs: Array<[Point2D, Point2D]> = [];
    for (const w of virt.wires) {
      for (let i = 0; i + 3 < w.line.length; i += 2) {
        const a: Point2D = { x: w.line[i], y: w.line[i + 1] };
        const b: Point2D = { x: w.line[i + 2], y: w.line[i + 3] };
        if (Math.hypot(b.x - a.x, b.y - a.y) >= 0.5) allSegs.push([a, b]);
      }
    }
    const ptTouchesSeg = (pt: Point2D, a: Point2D, b: Point2D, tol = 1.0): boolean => {
      const minX = Math.min(a.x, b.x) - tol;
      const maxX = Math.max(a.x, b.x) + tol;
      const minY = Math.min(a.y, b.y) - tol;
      const maxY = Math.max(a.y, b.y) + tol;
      if (pt.x < minX || pt.x > maxX || pt.y < minY || pt.y > maxY) return false;
      const len = Math.hypot(b.x - a.x, b.y - a.y);
      if (len < 0.01) return Math.hypot(pt.x - a.x, pt.y - a.y) <= tol;
      const cross = Math.abs((pt.x - a.x) * (b.y - a.y) - (pt.y - a.y) * (b.x - a.x)) / len;
      return cross <= tol;
    };
    for (const item of work) {
      if (item.kind !== 'nets' || item.pins.length !== 2) continue;
      const netName = item.name.trim();
      const netUp = netName.toUpperCase();
      if (classifyPowerOrGroundNet(netName) || blockPortNetsUpper.has(netUp)) continue;
      const pA = pinCoordMap.get(item.pins[0].trim().toUpperCase());
      const pB = pinCoordMap.get(item.pins[1].trim().toUpperCase());
      if (!pA || !pB) continue;
      const manhattanDist = Math.abs(pA.x - pB.x) + Math.abs(pA.y - pB.y);
      // BFS from pA along connected wire segments (stopping at foreign junctions is implicit for 2-pin nets)
      const visited = new Set<number>();
      const queue: Point2D[] = [pA];
      let reachedB = false;
      while (queue.length > 0) {
        const cur = queue.shift()!;
        for (let si = 0; si < allSegs.length; si++) {
          if (visited.has(si)) continue;
          const [sa, sb] = allSegs[si];
          if (ptTouchesSeg(cur, sa, sb)) {
            visited.add(si);
            queue.push(sa, sb);
            if (ptTouchesSeg(pB, sa, sb)) reachedB = true;
          }
        }
      }
      if (!reachedB || visited.size === 0) continue;
      let routedLen = 0;
      const segBoxes: BBox[] = [];
      for (const si of visited) {
        const [sa, sb] = allSegs[si];
        routedLen += Math.hypot(sb.x - sa.x, sb.y - sa.y);
        segBoxes.push({
          minX: Math.min(sa.x, sb.x),
          minY: Math.min(sa.y, sb.y),
          maxX: Math.max(sa.x, sb.x),
          maxY: Math.max(sa.y, sb.y),
        });
      }
      // Flag true wrap-around U-turn detours (`detourRatio >= 2.2`), NOT clean straight pull-out wires
      // that intentionally carry a multi-component sub-circuit (e.g. VFB3 divider R80+R79+C201) out past
      // a dense IC's inner power/port corridor into open space!
      const detourRatio = manhattanDist > 0 ? routedLen / manhattanDist : 1;
      if ((routedLen >= 280 && detourRatio >= 2.2) || (routedLen >= 750 && detourRatio >= 1.45) || routedLen >= 1100) {
        const desc = `绕线过长: 网络 ${netName} 走线长 ${Math.round(routedLen)}（直线 ${Math.round(manhattanDist)}），存在绕背 U 弯，建议调整器件相对位置或改用直线拉出`;
        issues.push(desc);
        const box = mergeBBoxes(segBoxes) ?? {
          minX: Math.min(pA.x, pB.x),
          minY: Math.min(pA.y, pB.y),
          maxX: Math.max(pA.x, pB.x),
          maxY: Math.max(pA.y, pB.y),
        };
        defects.push({ kind: 'long_detour', label: `DETOUR:${netName}`, detail: desc, box });
      }
    }
  }

  // Quality Check 2: Misaligned decoupling cap row sharing the same (power, GND) rail pair
  {
    const pinNetByKey = new Map<string, string>();
    for (const item of work) {
      for (const pinRef of item.pins) {
        pinNetByKey.set(pinRef.trim().toUpperCase(), item.name.trim());
      }
    }
    const capsByRailPair = new Map<string, SchSandboxComponentState[]>();
    for (const part of parts) {
      if (!/^C\d/i.test(part.ref) || part.pins.length !== 2) continue;
      const [p0, p1] = part.pins;
      const isVertical = Math.abs(p0.x - p1.x) <= 2 && Math.abs(p0.y - p1.y) >= 10;
      if (!isVertical) continue;
      const n0 = pinNetByKey.get(`${part.ref.toUpperCase()}.${p0.pinNumber.toUpperCase()}`);
      const n1 = pinNetByKey.get(`${part.ref.toUpperCase()}.${p1.pinNumber.toUpperCase()}`);
      if (!n0 || !n1) continue;
      const k0 = classifyPowerOrGroundNet(n0);
      const k1 = classifyPowerOrGroundNet(n1);
      let pwrNet: string | undefined;
      let gndNet: string | undefined;
      if (k0 === 'VCC' && (k1 === 'GND' || k1 === 'AGND' || k1 === 'PGND')) {
        pwrNet = n0;
        gndNet = n1;
      } else if (k1 === 'VCC' && (k0 === 'GND' || k0 === 'AGND' || k0 === 'PGND')) {
        pwrNet = n1;
        gndNet = n0;
      }
      if (!pwrNet || !gndNet) continue;
      const pairKey = `${pwrNet.toUpperCase()}::${gndNet.toUpperCase()}`;
      const arr = capsByRailPair.get(pairKey) ?? [];
      arr.push(part);
      capsByRailPair.set(pairKey, arr);
    }
    for (const group of capsByRailPair.values()) {
      if (group.length < 3) continue;
      const sortedByY = [...group].sort((a, b) => a.y - b.y);
      const bands: SchSandboxComponentState[][] = [];
      for (const cap of sortedByY) {
        const lastBand = bands[bands.length - 1];
        if (!lastBand || cap.y - lastBand[lastBand.length - 1].y > 60) {
          bands.push([cap]);
        } else {
          lastBand.push(cap);
        }
      }
      for (const band of bands) {
        if (band.length < 3) continue;
        const minY = Math.min(...band.map((c) => c.y));
        const maxY = Math.max(...band.map((c) => c.y));
        const dy = maxY - minY;
        if (dy > 15 && dy <= 60) {
          const refsStr = band
            .map((c) => c.ref)
            .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
            .join(',');
          const desc = `同排电容失齐: ${refsStr} Y 坐标不齐（Δy=${roundHalf(dy)}），请对齐同一行以合并电源横干线`;
          issues.push(desc);
          const box = mergeBBoxes(band.map((c) => c.fullBBox)) ?? band[0].fullBBox;
          defects.push({ kind: 'cap_misaligned', label: 'CAP_Y_MISALIGN', detail: desc, box });
        }
      }
    }
  }

  // Quality Check 3: Sideways / inverted power flags & sideways ground flags (legal 180° upward GND allowed)
  for (const fl of virt.flags) {
    const rot = normalizeRotation90(fl.rotation);
    if (fl.kind === 'VCC') {
      if (rot === 90 || rot === 270) {
        const desc = `竖排电源符: 电源旗标 ${fl.net} 位于 (${fl.x},${fl.y}) 旋转 ${rot}°，请改为 L 拐弯竖直朝上 (0°)`;
        issues.push(desc);
        defects.push({
          kind: 'bad_flag_orient',
          label: `FLAG:${fl.net}`,
          detail: desc,
          box: { minX: fl.x - 12, minY: fl.y - 12, maxX: fl.x + 12, maxY: fl.y + 12 },
        });
      } else if (rot === 180 && !classifySchNetCanonical(fl.net).isNegRail) {
        const desc = `倒置电源符: 电源旗标 ${fl.net} 位于 (${fl.x},${fl.y}) 旋转 180°（朝下），请调整为竖直朝上 (0°)`;
        issues.push(desc);
        defects.push({
          kind: 'bad_flag_orient',
          label: `FLAG:${fl.net}`,
          detail: desc,
          box: { minX: fl.x - 12, minY: fl.y - 12, maxX: fl.x + 12, maxY: fl.y + 12 },
        });
      }
    } else if (fl.kind === 'GND' || fl.kind === 'AGND' || fl.kind === 'PGND') {
      if (rot === 90 || rot === 270) {
        const desc = `横躺地符: 地旗标 ${fl.net} 位于 (${fl.x},${fl.y}) 旋转 ${rot}°，请改为 L 拐弯竖直朝下 (0°)`;
        issues.push(desc);
        defects.push({
          kind: 'bad_flag_orient',
          label: `FLAG:${fl.net}`,
          detail: desc,
          box: { minX: fl.x - 12, minY: fl.y - 12, maxX: fl.x + 12, maxY: fl.y + 12 },
        });
      }
    }
  }

  // Quality Check 4: Intra-block flag/port collision with ANY component body (catches inverted/back-pointing
  // power flags colliding with their own resistor like R8.1 VBAT_1S, and GND flags crashing into IC top borders like C3->U1!)
  const shrinkBBox = (box: BBox, pad: number): BBox | null => {
    const minX = box.minX + pad;
    const maxX = box.maxX - pad;
    const minY = box.minY + pad;
    const maxY = box.maxY - pad;
    return maxX > minX && maxY > minY ? { minX, minY, maxX, maxY } : null;
  };
  const intersectBBox = (a: BBox, b: BBox): BBox => ({
    minX: Math.max(a.minX, b.minX),
    minY: Math.max(a.minY, b.minY),
    maxX: Math.min(a.maxX, b.maxX),
    maxY: Math.min(a.maxY, b.maxY),
  });

  const localFlagBoxes = virt.flags.map((fl) => ({
    fl,
    box: estimateFlagBBox(fl.kind, fl.x, fl.y, fl.rotation, fl.net),
  }));
  const extFlagBoxes = liveExternalFlags.map((fl) => ({
    fl,
    box: estimateFlagBBox(fl.kind, fl.x, fl.y, fl.rotation, fl.net),
  }));
  const localPortBoxes = virt.ports.map((pt) => {
    const outDir = pt.dir === 'IN' ? normalizeRotation90(pt.rotation + 180) : normalizeRotation90(pt.rotation);
    return { pt, outDir, box: estimatePortBBox(outDir, pt.x, pt.y, pt.net) };
  });
  const extPortBoxes = liveExternalPorts.map((pt) => {
    const outDir = pt.dir === 'IN' ? normalizeRotation90(pt.rotation + 180) : normalizeRotation90(pt.rotation);
    return { pt, outDir, box: estimatePortBBox(outDir, pt.x, pt.y, pt.net) };
  });

  for (const { fl, box: fbox } of localFlagBoxes) {
    // Shrink flag box by 3 units inward so a clean stub-tip contact at a pin edge never false-alarms
    const shrunkFlag = shrinkBBox(fbox, 3);
    if (!shrunkFlag) continue;
    for (const part of allObstacleParts) {
      if (bboxesOverlap(shrunkFlag, part.bodyBBox, false)) {
        const desc = `旗标压住器件本体: ${fl.kind} 旗标 ${fl.net} (${fl.x},${fl.y}) 与器件 ${part.ref} 本体碰撞，请拉大间距或翻转器件极性朝向`;
        issues.push(desc);
        defects.push({
          kind: 'overlap',
          label: `FLAG>${part.ref}`,
          detail: desc,
          box: mergeBBoxes([fbox, part.bodyBBox]) ?? fbox,
        });
        break;
      }
    }
  }

  // Quality Check 5: Flag <-> Flag overlap (catches e.g. 3 adjacent VSYS_3V0 flags mashed into VSYS_3V0VSYS_3V0!)
  const flagOverlapSeen = new Set<string>();
  const allFlagPairs = [...localFlagBoxes, ...extFlagBoxes];
  for (let i = 0; i < localFlagBoxes.length; i++) {
    const a = localFlagBoxes[i];
    const sa = shrinkBBox(a.box, 2);
    if (!sa) continue;
    for (let j = i + 1; j < allFlagPairs.length; j++) {
      const b = allFlagPairs[j];
      if (Math.abs(a.fl.x - b.fl.x) <= 0.5 && Math.abs(a.fl.y - b.fl.y) <= 0.5) continue;
      const sb = shrinkBBox(b.box, 2);
      if (!sb || !bboxesOverlap(sa, sb, false)) continue;
      const pk = `${a.fl.x},${a.fl.y}|${b.fl.x},${b.fl.y}`;
      if (flagOverlapSeen.has(pk)) continue;
      flagOverlapSeen.add(pk);
      const desc = `旗标重叠: ${a.fl.net}(${a.fl.x},${a.fl.y}) 与 ${b.fl.net}(${b.fl.x},${b.fl.y}) 文字/符号区重叠，请合并电源干线或拉开器件间距 >= 40 格`;
      issues.push(desc);
      defects.push({
        kind: 'overlap',
        label: `FLAG_OVLP:${a.fl.net}`,
        detail: desc,
        box: mergeBBoxes([a.box, b.box]) ?? intersectBBox(a.box, b.box),
      });
    }
  }

  // Quality Check 6: Flag <-> Port & Port <-> Port overlap (catches VSYS_3V0 crushing NFC_FD, and 10-mil vertical NetPorts colliding!)
  const allPortEntries = [...localPortBoxes, ...extPortBoxes];
  for (const a of localFlagBoxes) {
    const sa = shrinkBBox(a.box, 1.5);
    if (!sa) continue;
    for (const p of allPortEntries) {
      const sp = shrinkBBox(p.box, 1.0);
      if (!sp || !bboxesOverlap(sa, sp, false)) continue;
      const desc = `旗标与端口重叠: 旗标 ${a.fl.net}(${a.fl.x},${a.fl.y}) 与端口 ${p.pt.net}(${p.pt.x},${p.pt.y}) 重叠，请拉开器件间距或调整引出方向`;
      issues.push(desc);
      defects.push({
        kind: 'overlap',
        label: `FLAG>PORT`,
        detail: desc,
        box: mergeBBoxes([a.box, p.box]) ?? intersectBBox(a.box, p.box),
      });
      break;
    }
  }
  for (let i = 0; i < localPortBoxes.length; i++) {
    const a = localPortBoxes[i];
    const sa = shrinkBBox(a.box, 0.5);
    if (!sa) continue;
    for (let j = i + 1; j < allPortEntries.length; j++) {
      const b = allPortEntries[j];
      if (Math.abs(a.pt.x - b.pt.x) <= 0.5 && Math.abs(a.pt.y - b.pt.y) <= 0.5) continue;
      const sb = shrinkBBox(b.box, 0.5);
      if (!sb || !bboxesOverlap(sa, sb, false)) continue;
      const desc = `端口重叠: 端口 ${a.pt.net}(${a.pt.x},${a.pt.y}) 与端口 ${b.pt.net}(${b.pt.x},${b.pt.y}) 贴边或重叠，请错开间距或改用同块直连 (direct_nets)`;
      issues.push(desc);
      defects.push({
        kind: 'overlap',
        label: `PORT_OVLP`,
        detail: desc,
        box: mergeBBoxes([a.box, b.box]) ?? intersectBBox(a.box, b.box),
      });
    }
  }

  // Quality Check 7: Wire segments slicing through Flag / NetPort symbol or text zone
  // (catches e.g. C24 vertical wire cutting straight through U4.4 NFC_AC0 & U4.1 NFC_LPD port labels!)
  const wireCutReported = new Set<string>();
  const wireSegsForCheck: Array<[Point2D, Point2D]> = [];
  for (const w of virt.wires) {
    for (let i = 0; i + 3 < w.line.length; i += 4) {
      const a: Point2D = { x: w.line[i], y: w.line[i + 1] };
      const b: Point2D = { x: w.line[i + 2], y: w.line[i + 3] };
      if (Math.hypot(b.x - a.x, b.y - a.y) >= 4) wireSegsForCheck.push([a, b]);
    }
  }
  const sameAnchor = (pt: Point2D, ax: number, ay: number) =>
    Math.abs(pt.x - ax) <= 0.6 && Math.abs(pt.y - ay) <= 0.6;
  for (const [wa, wb] of wireSegsForCheck) {
    for (const p of allPortEntries) {
      if (sameAnchor(wa, p.pt.x, p.pt.y) || sameAnchor(wb, p.pt.x, p.pt.y)) continue;
      const inner = shrinkBBox(p.box, 2.2);
      if (!inner || !segmentIntersectsRect(wa, wb, inner)) continue;
      const key = `WP:${p.pt.net}:${p.pt.x},${p.pt.y}`;
      if (wireCutReported.has(key)) continue;
      wireCutReported.add(key);
      const desc = `导线穿端口文字: 导线 (${wa.x},${wa.y})->(${wb.x},${wb.y}) 穿过端口 ${p.pt.net}(${p.pt.x},${p.pt.y}) 符号/文字区，请拉开间距或错开走线`;
      issues.push(desc);
      defects.push({
        kind: 'overlap',
        label: `WIRE>${p.pt.net}`,
        detail: desc,
        box: p.box,
      });
    }
    for (const f of allFlagPairs) {
      if (sameAnchor(wa, f.fl.x, f.fl.y) || sameAnchor(wb, f.fl.x, f.fl.y)) continue;
      // Real GND bars terminate 18 units from anchor (estimateFlagBBox adds a 6-unit breathing margin to 24);
      // trim that empty outer margin so clean wires outside the actual GND bars never false-alarm!
      let tightFlagBox = f.box;
      if (f.fl.kind !== 'VCC') {
        const d = normalizeRotation90(f.fl.rotation);
        tightFlagBox = {
          minX: d === 270 ? f.box.minX + 6 : f.box.minX,
          maxX: d === 90 ? f.box.maxX - 6 : f.box.maxX,
          minY: d === 0 ? f.box.minY + 6 : f.box.minY,
          maxY: d === 180 ? f.box.maxY - 6 : f.box.maxY,
        };
      }
      const inner = shrinkBBox(tightFlagBox, 2.5);
      if (!inner || !segmentIntersectsRect(wa, wb, inner)) continue;
      const key = `WF:${f.fl.net}:${f.fl.x},${f.fl.y}`;
      if (wireCutReported.has(key)) continue;
      wireCutReported.add(key);
      const desc = `导线穿旗标文字: 导线 (${wa.x},${wa.y})->(${wb.x},${wb.y}) 穿过旗标 ${f.fl.net}(${f.fl.x},${f.fl.y}) 符号/文字区，请拉开间距`;
      issues.push(desc);
      defects.push({
        kind: 'overlap',
        label: `WIRE>${f.fl.net}`,
        detail: desc,
        box: f.box,
      });
    }
  }

  // Quality Check 8: Component Ref/Value text <-> Component text overlap (e.g. R13 "0R" over C27, TP8 "RH-5015" over TP7)
  // AND Flag/Port <-> foreign Component text overlap (e.g. HALL_OUT over C20)!
  const ownerRefsByFlagNet = new Map<string, Set<string>>();
  for (const flSpec of connectInput.flags ?? []) {
    const netUp = flSpec.net.trim().toUpperCase();
    if (!netUp) continue;
    const set = ownerRefsByFlagNet.get(netUp) ?? new Set<string>();
    const allPins = [...(flSpec.pin ? [flSpec.pin] : []), ...(flSpec.pins ?? [])];
    for (const p of allPins) {
      const ref = extractRefFromPinSpec(p);
      if (ref) set.add(ref);
    }
    ownerRefsByFlagNet.set(netUp, set);
  }
  const ownerRefsByPortNet = new Map<string, Set<string>>();
  for (const ptSpec of connectInput.ports ?? []) {
    const netUp = ptSpec.net.trim().toUpperCase();
    if (!netUp) continue;
    const set = ownerRefsByPortNet.get(netUp) ?? new Set<string>();
    const allPins = [...(ptSpec.pin ? [ptSpec.pin] : []), ...(ptSpec.pins ?? [])];
    for (const p of allPins) {
      const ref = extractRefFromPinSpec(p);
      if (ref) set.add(ref);
    }
    ownerRefsByPortNet.set(netUp, set);
  }

  const resolvedPartLabels = allObstacleParts.map((part) => {
    const labels = (
      part.textLabels && part.textLabels.length > 0
        ? part.textLabels
        : resolveComponentTextLabels(part.bodyBBox, part.fullBBox, part.pins.length, part.ref, part.displayName, {
            originX: part.x,
            originY: part.y,
            rotation: part.rotation,
            mirror: part.mirror,
            textAnchors: part.textAnchors,
            pins: part.pins,
          })
    ).filter((l) => {
      const t = l.text.trim();
      return t.length > 0 && t !== '-';
    });
    return { part, labels };
  });
  const localRefUpSet = new Set(parts.map((p) => p.ref.toUpperCase()));
  const textPairSeen = new Set<string>();
  for (let i = 0; i < resolvedPartLabels.length; i++) {
    const a = resolvedPartLabels[i];
    if (!localRefUpSet.has(a.part.ref.toUpperCase())) continue;
    for (let j = i + 1; j < resolvedPartLabels.length; j++) {
      const b = resolvedPartLabels[j];
      if (Math.hypot(a.part.x - b.part.x, a.part.y - b.part.y) > 160) continue;
      let hitBox: BBox | undefined;
      for (const la of a.labels) {
        const sa = shrinkBBox(la.bbox, 1.5);
        if (!sa) continue;
        for (const lb of b.labels) {
          const sb = shrinkBBox(lb.bbox, 1.5);
          if (sb && bboxesOverlap(sa, sb, false)) {
            hitBox = mergeBBoxes([la.bbox, lb.bbox]) ?? intersectBBox(la.bbox, lb.bbox);
            break;
          }
        }
        if (hitBox) break;
      }
      if (hitBox) {
        const pairKey = [a.part.ref, b.part.ref].sort().join('|');
        if (!textPairSeen.has(pairKey)) {
          textPairSeen.add(pairKey);
          const desc = `器件文字重叠: ${a.part.ref} 与 ${b.part.ref} 的位号/参数文字区重叠，请将两者间距拉开 >= 20~30 格`;
          issues.push(desc);
          defects.push({
            kind: 'overlap',
            label: `TXT:${a.part.ref}/${b.part.ref}`,
            detail: desc,
            box: hitBox,
          });
        }
      }
    }
    // Check local Ports & Flags crushing FOREIGN component labels (matching hasFlagCollision's own-part policy!)
    const partRefUp = a.part.ref.toUpperCase();
    const isHoriz2Pin =
      a.part.pins.length === 2 &&
      a.part.fullBBox.maxX - a.part.fullBBox.minX >= a.part.fullBBox.maxY - a.part.fullBBox.minY;
    const isOwnNearPin = (px: number, py: number) =>
      a.part.pins.some((pin) => Math.hypot(pin.x - px, pin.y - py) <= 35);
    for (const p of localPortBoxes) {
      if (ownerRefsByPortNet.get(p.pt.net.trim().toUpperCase())?.has(partRefUp) || isOwnNearPin(p.pt.x, p.pt.y)) {
        continue;
      }
      const sp = shrinkBBox(p.box, 1.5);
      if (!sp) continue;
      const hitLbl = a.labels.find((l) => {
        const sl = shrinkBBox(l.bbox, 1.5);
        return Boolean(sl && bboxesOverlap(sp, sl, false));
      });
      if (hitLbl) {
        const desc = `端口压器件文字: 端口 ${p.pt.net}(${p.pt.x},${p.pt.y}) 与器件 ${a.part.ref} 文字区重叠，请拉开间距 >= 40 格`;
        issues.push(desc);
        defects.push({
          kind: 'overlap',
          label: `PORT>${a.part.ref}`,
          detail: desc,
          box: mergeBBoxes([p.box, hitLbl.bbox]) ?? p.box,
        });
      }
    }
    for (const f of localFlagBoxes) {
      const ownsFlag = ownerRefsByFlagNet.get(f.fl.net.trim().toUpperCase())?.has(partRefUp);
      if ((ownsFlag && !isHoriz2Pin) || isOwnNearPin(f.fl.x, f.fl.y)) continue;
      const sf = shrinkBBox(f.box, 1.5);
      if (!sf) continue;
      const hitLbl = a.labels.find((l) => {
        const sl = shrinkBBox(l.bbox, 1.5);
        return Boolean(sl && bboxesOverlap(sf, sl, false));
      });
      if (hitLbl) {
        const desc = `旗标压器件文字: 旗标 ${f.fl.net}(${f.fl.x},${f.fl.y}) 与器件 ${a.part.ref} 文字区重叠，请拉开间距 >= 30~40 格`;
        issues.push(desc);
        defects.push({
          kind: 'overlap',
          label: `FLAG>${a.part.ref}`,
          detail: desc,
          box: mergeBBoxes([f.box, hitLbl.bbox]) ?? f.box,
        });
      }
    }
  }

  // Append any remaining blocking `connectSchematicNets` style_warnings (e.g. 空间拥挤告警 / 短路风险 / 悬空线尾告警)
  // that were not already surfaced by Checks 5-8 so sandbox NEVER reports fake `clean: true` when placer warned!
  for (const sw of blockingStyleWarnings) {
    const alreadyCovered =
      (sw.startsWith('端口拥挤告警') && defects.some((d) => d.label === 'PORT_OVLP')) ||
      (sw.startsWith('导线穿字提示') && defects.some((d) => d.label.startsWith('WIRE>'))) ||
      (sw.startsWith('视觉压字告警') &&
        defects.some(
          (d) =>
            d.label.startsWith('FLAG_OVLP:') ||
            d.label === 'FLAG>PORT' ||
            d.label.startsWith('PORT>') ||
            d.label.startsWith('FLAG>'),
        ));
    if (!alreadyCovered && !issues.includes(sw)) {
      issues.push(sw);
    }
  }

  const autoMeta = deriveDefaultBlockMeta(input.block_id, parts, virt.ports);
  const blockTitle = (input.block_title?.trim() || prevSnap?.block_title || autoMeta.title).trim();
  const blockDescription = (input.block_description?.trim() || prevSnap?.block_description || autoMeta.description).trim();
  const blockColor = (input.block_color?.trim() || prevSnap?.block_color || '#2563EB').trim();
  const unionBBox = computeSandboxUnionBBox(parts, virt.wires, virt.flags, virt.ports);
  const frameBBox = computeBlockFrameBBox(unionBBox, blockTitle);
  // Include dashed frame + top title/subtitle headroom when checking sheet boundaries & stacking clearance
  const framedOuterBBox: BBox = {
    minX: frameBBox.minX,
    minY: frameBBox.minY,
    maxX: frameBBox.maxX,
    maxY: frameBBox.maxY + 55,
  };
  // Post-route outer-frame collision guard: ensure this block's REAL dashed frame + top title NEVER
  // overlap any already-committed module frame or live-canvas block (even when overrides moved parts down/left).
  if (input.avoid_committed !== false && committedBoxes.length > 0) {
    const overlappingCommitted = committedBoxes.find((cb) => bboxesOverlap(expandBBox(framedOuterBBox, 25), cb, false));
    if (overlappingCommitted) {
      const needUp = Math.ceil((overlappingCommitted.maxY + 80 - framedOuterBBox.minY) / 10) * 10;
      const needRight = Math.ceil((overlappingCommitted.maxX + 80 - framedOuterBBox.minX) / 10) * 10;
      const desc = `模块框重叠/过挤: 本块虚线框与标题 [${Math.round(framedOuterBBox.minX)}..${Math.round(framedOuterBBox.maxX)}, ${Math.round(framedOuterBBox.minY)}..${Math.round(framedOuterBBox.maxY)}] 侵入既有模块区 [${Math.round(overlappingCommitted.minX)}..${Math.round(overlappingCommitted.maxX)}, ${Math.round(overlappingCommitted.minY)}..${Math.round(overlappingCommitted.maxY)}]；施工期为无墙草稿桌可先摆远（建议整体上移 +${Math.max(80, needUp)} 或右移 +${Math.max(80, needRight)} 格），全页完工后再由 eda_sch_tidy 收拢`;
      issues.push(desc);
      defects.push({
        kind: 'overlap',
        label: `FRAME_OVERLAP`,
        detail: desc,
        box: {
          minX: Math.max(framedOuterBBox.minX, overlappingCommitted.minX),
          minY: Math.max(framedOuterBBox.minY, overlappingCommitted.minY),
          maxX: Math.min(framedOuterBBox.maxX, overlappingCommitted.maxX),
          maxY: Math.min(framedOuterBBox.maxY, overlappingCommitted.maxY),
        },
      });
    }
  }
  const drawBBox = safeArea.drawable_bbox ?? { minX: 25, minY: 25, maxX: 1630, maxY: 1145 };
  // EasyEDA Pro enlarges sheets strictly toward TOP-RIGHT (+X, +Y); enlarging A3->A2 never fixes minX/minY < 25!
  // Only mark `exceedsSheet` when extending past top/right boundary (maxX/maxY).
  const exceedsSheet =
    framedOuterBBox.maxX > drawBBox.maxX ||
    framedOuterBBox.maxY > drawBBox.maxY;
  let suggestedSheet: string | undefined;
  if (exceedsSheet) {
    const curKey = (safeArea.page_size || 'A3').toUpperCase();
    if (curKey === 'A4') suggestedSheet = 'A3';
    else if (curKey === 'A3') suggestedSheet = 'A2';
    else if (curKey === 'A2') suggestedSheet = 'A1';
  }

  const draftJudge = connRes.draft_judge as { readability_index?: number } | undefined;
  // Cross-block physical wire guard:
  // - Tight adjacent same-host splits (non-power, span <= 420, e.g. Y1 crystal beside U2 MCU) emit non-blocking cross_block_warnings;
  // - Cross-block power/GND wires (e.g. GND_BAT spanning J2 -> Q1 -> U2) OR long cross-module fly-wires (span > 420)
  //   block `clean: false` so giant cross-frame spaghetti wires can never pass silently!
  const crossBlockWarnings: string[] = [];
  if (mountedExternalRefSet.size > 0) {
    const partCenterByRef = new Map<string, Point2D>();
    for (const part of allObstacleParts) {
      partCenterByRef.set(part.ref.toUpperCase(), { x: part.x, y: part.y });
    }
    const seenCross = new Set<string>();
    for (const item of work) {
      if (item.kind !== 'nets') continue;
      const netName = item.name.trim();
      const netUp = netName.toUpperCase();
      if (!netName || seenCross.has(netUp) || blockPortNetsUpper.has(netUp)) continue;
      const refs = item.pins.map((p) => extractRefFromPinSpec(p)).filter((r): r is string => Boolean(r));
      const localRefs = refs.filter((r) => localRefSet.has(r));
      const extRefs = refs.filter((r) => mountedExternalRefSet.has(r));
      if (localRefs.length > 0 && extRefs.length > 0) {
        seenCross.add(netUp);
        const isPowerOrGnd = Boolean(classifyPowerOrGroundNet(netName));
        let maxCrossSpan = 0;
        for (const lr of localRefs) {
          const lp = partCenterByRef.get(lr);
          if (!lp) continue;
          for (const er of extRefs) {
            const ep = partCenterByRef.get(er);
            if (!ep) continue;
            maxCrossSpan = Math.max(maxCrossSpan, Math.abs(lp.x - ep.x) + Math.abs(lp.y - ep.y));
          }
        }
        if (isPowerOrGnd || maxCrossSpan > 420) {
          const desc = isPowerOrGnd
            ? `禁止跨模块电源/地飞线: 网络 ${netName} 跨块直连了 ${localRefs.join(',')} <-> ${extRefs.join(',')}，请改为各块就地挂同名电源/地符号（flags）解耦`
            : `禁止跨模块长飞线: 网络 ${netName} 跨块直连距离达 ${Math.round(maxCrossSpan)}（${localRefs.join(',')} <-> ${extRefs.join(',')}），请改用同名 NetPort 解耦，严禁跨虚线框拉长线`;
          issues.push(desc);
          crossBlockWarnings.push(desc);
          defects.push({
            kind: 'long_detour',
            label: `XBLOCK:${netName}`,
            detail: desc,
            box: unionBBox,
          });
        } else {
          crossBlockWarnings.push(
            `跨块直连提示: 网络 ${netName} 跨越了不同施工块（当前按显式豁免放行）；除非紧邻宿主（如晶振），一般请改用同名 NetPort 解耦，避免跨模块飞线。`,
          );
        }
      }
    }
  }
  const clean = issues.length === 0;

  const workDigest = work
    .map((w) => `${w.kind}:${w.name.trim().toUpperCase()}:${w.dir ?? ''}:${[...w.pins].sort().join(',')}`)
    .sort()
    .join('|');
  const snapshot: SchBlockSandboxSnapshot = {
    block_id: input.block_id,
    pageKey: resolvedKey,
    refs: parts.map((p) => p.ref),
    block_title: blockTitle,
    block_description: blockDescription,
    block_color: blockColor,
    frame_bbox: frameBBox,
    components: parts,
    ...(allExternalParts.length > 0 ? { external_anchors: allExternalParts } : {}),
    ...(liveExternalWires.length > 0 ? { external_wires: liveExternalWires } : {}),
    ...(liveExternalFlags.length > 0 ? { external_flags: liveExternalFlags } : {}),
    ...(liveExternalPorts.length > 0 ? { external_ports: liveExternalPorts } : {}),
    wires: virt.wires,
    flags: virt.flags,
    ports: virt.ports,
    connectInput,
    workDigest,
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
    ...(crossBlockWarnings.length > 0 ? { cross_block_warnings: crossBlockWarnings } : {}),
    auto_flipped_2pin: autoFlipped,
    ...(shiftedFromCommitted ? { shifted_from_committed: shiftedFromCommitted } : {}),
    ...(externalAnchorParts.length > 0 ? { external_anchors: externalAnchorParts.map((e) => e.ref) } : {}),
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
        pins: p.pins.map((pin) => ({
          number: pin.pinNumber,
          ...(pin.pinName ? { name: pin.pinName } : {}),
          x: pin.x,
          y: pin.y,
          rotation: pin.rotation,
        })),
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
      ? `块 #${input.block_id} 沙盒预演 0 冲突（${parts.length} 器件 / ${virt.wires.length} 导线 / ${virt.flags.length} 旗标 / ${virt.ports.length} 端口）。${crossBlockWarnings.length > 0 ? `注意存在 ${crossBlockWarnings.length} 条跨块直连提示（cross_block_warnings），请确认是否确需豁免或改用 NetPort。` : ''}请目视确认预览图美观无绕线；满意即调 block_action="commit" 一次性落盘，想微调可传 components / wire_paths / flag_overrides 重渲。`
      : `块 #${input.block_id} 沙盒检出 ${issues.length} 项缺陷（已在预览图红框标出），可直接在沙盒内传 components（坐标/旋转/align）、wire_paths 或 flag_overrides（指定旗标 orientation/stub/bend_y/at）重渲至 clean=true 再 commit，无需退回实盘盲调。`,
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
    (pageCheck.pageName ? getSchBlockSandboxSnapshot(pageCheck.pageName, input.block_id) : undefined) ??
    (input.target_page ? getSchBlockSandboxSnapshot(input.target_page, input.block_id) : undefined);

  // If caller passed overrides, changed work (e.g. direct_nets promotion), or hasn't run sandbox yet, run sandbox first!
  const incomingWorkDigest =
    input.work && input.work.length > 0
      ? input.work
          .map((w) => `${w.kind}:${w.name.trim().toUpperCase()}:${w.dir ?? ''}:${[...w.pins].sort().join(',')}`)
          .sort()
          .join('|')
      : undefined;
  const workChanged = Boolean(incomingWorkDigest && snapshot?.workDigest && incomingWorkDigest !== snapshot.workDigest);
  if (
    !snapshot ||
    workChanged ||
    (input.overrides && input.overrides.length > 0) ||
    (input.wire_paths && input.wire_paths.length > 0) ||
    (input.flag_overrides && input.flag_overrides.length > 0)
  ) {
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
    const sbRes = await sandboxSchBlock(
      {
        target_page: pageCheck.pageName || input.target_page,
        block_id: input.block_id,
        refs,
        work: input.work,
        overrides: input.overrides,
        wire_paths: input.wire_paths,
        flag_overrides: input.flag_overrides,
        cwd: input.cwd,
      },
      bridge,
    );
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
      (pageCheck.pageName ? getSchBlockSandboxSnapshot(pageCheck.pageName, input.block_id) : undefined) ??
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

  // Always forward BOTH `lcsc` AND `eda_device_uuid` / `library_uuid` when present so extension-library
  // parts (e.g. libraryType=3) fall back cleanly to direct UUID resolution if LCSC lookup fails.
  const placeComps: PlaceComponentInput[] = snapshot.components.map((c) => ({
    ref: c.ref,
    ...(c.isShortFlag ? { short_flag: true } : {}),
    ...(c.lcsc ? { lcsc: c.lcsc } : {}),
    ...(c.eda_device_uuid ? { eda_device_uuid: c.eda_device_uuid } : {}),
    ...(c.library_uuid ? { library_uuid: c.library_uuid } : {}),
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
  const placeErrors = Array.isArray(placeRes.errors)
    ? (placeRes.errors as unknown[]).map((e) => String(e ?? '').trim()).filter(Boolean)
    : [];
  const placedRefSet = new Set(placedArr.map((p) => String(p.ref ?? '').trim().toUpperCase()).filter(Boolean));
  const missingRefs = snapshot.components
    .map((c) => c.ref)
    .filter((ref) => !placedRefSet.has(ref.trim().toUpperCase()));

  // Never silently swallow partial placement failures (e.g. 9/10 parts placed, U1 dropped) or fall into
  // broken live_reroute_fallback wiring while reporting ok:true! Surface exact missing refs & errors so
  // the block stays in `place` phase and only missing refs are retried cleanly.
  if (missingRefs.length > 0) {
    return {
      ok: false,
      error: `块 #${input.block_id} 落盘器件不完整（成功 ${placedArr.length}/${snapshot.components.length}，缺失 ${missingRefs.join('、')}）${placeErrors.length ? `：${placeErrors.join('；')}` : ''}。已中止连线阶段，请勿重复 commit，先核查缺失器件或用 block_action="place" 仅补放缺失器件后再连线。`,
      block_id: input.block_id,
      refs: snapshot.refs,
      placed_count: placedArr.length,
      wires_created: 0,
      flags_created: 0,
      ports_created: 0,
      placed: placedArr,
      issues: placeErrors.length > 0 ? placeErrors : missingRefs.map((r) => `${r}: 未成功落盘`),
    };
  }

  // Step B: Verify live pin coordinates match sandbox within 0.6 units for 1:1 geometry fidelity
  //         (checking both this block's newly placed parts AND any mounted cross-block external anchors),
  //         while capturing actual landed coordinates/pins of this block's own components for future blocks.
  let pinsMatchExact = true;
  const placedByRef = new Map(
    placedArr.map((p) => [String(p.ref ?? '').trim().toUpperCase(), p]),
  );
  const committedCompsToRecord: SchSandboxComponentState[] = snapshot.components.map((sc) => {
    const cloned = cloneSandboxComponent(sc);
    const pr = placedByRef.get(sc.ref.trim().toUpperCase());
    if (pr) {
      if (pr.primitive_id) cloned.primitiveId = pr.primitive_id;
      if (typeof pr.x === 'number' && Number.isFinite(pr.x)) {
        const dx = roundHalf(pr.x) - cloned.x;
        const dy = typeof pr.y === 'number' && Number.isFinite(pr.y) ? roundHalf(pr.y) - cloned.y : 0;
        if (dx !== 0 || dy !== 0) {
          cloned.x = roundHalf(cloned.x + dx);
          cloned.y = roundHalf(cloned.y + dy);
          cloned.bodyBBox = {
            minX: roundHalf(cloned.bodyBBox.minX + dx),
            minY: roundHalf(cloned.bodyBBox.minY + dy),
            maxX: roundHalf(cloned.bodyBBox.maxX + dx),
            maxY: roundHalf(cloned.bodyBBox.maxY + dy),
          };
          cloned.fullBBox = {
            minX: roundHalf(cloned.fullBBox.minX + dx),
            minY: roundHalf(cloned.fullBBox.minY + dy),
            maxX: roundHalf(cloned.fullBBox.maxX + dx),
            maxY: roundHalf(cloned.fullBBox.maxY + dy),
          };
          cloned.pins = cloned.pins.map((p) => ({
            ...p,
            x: roundHalf(p.x + dx),
            y: roundHalf(p.y + dy),
          }));
          if (cloned.textLabels) {
            cloned.textLabels = cloned.textLabels.map((l) => ({
              ...l,
              x: roundHalf(l.x + dx),
              y: roundHalf(l.y + dy),
              bbox: {
                minX: roundHalf(l.bbox.minX + dx),
                minY: roundHalf(l.bbox.minY + dy),
                maxX: roundHalf(l.bbox.maxX + dx),
                maxY: roundHalf(l.bbox.maxY + dy),
              },
            }));
          }
        }
      }
      if (typeof pr.rotation === 'number' && Number.isFinite(pr.rotation)) {
        cloned.rotation = normalizeRotation90(pr.rotation);
      }
    }
    return cloned;
  });

  try {
    const rawAll = (await bridge.callEda('sch_PrimitiveComponent.getAll', [], 15000)) as Array<Record<string, unknown>>;
    const rawByRef = new Map<string, Record<string, unknown>>();
    const rawByPid = new Map<string, Record<string, unknown>>();
    for (const r of Array.isArray(rawAll) ? rawAll : []) {
      const d = String(r.designator ?? '').trim().toUpperCase();
      if (d) rawByRef.set(d, r);
      const rp = String(r.primitiveId ?? '').trim();
      if (rp) rawByPid.set(rp, r);
    }

    const verifyCompPins = async (
      sc: SchSandboxComponentState,
      updateRecord?: SchSandboxComponentState,
    ): Promise<boolean> => {
      const placedPid = placedByRef.get(sc.ref.toUpperCase())?.primitive_id;
      const liveComp =
        rawByRef.get(sc.ref.toUpperCase()) ?? (placedPid ? rawByPid.get(placedPid) : undefined);
      const livePid = String(liveComp?.primitiveId ?? placedPid ?? '');
      if (!livePid) return false;
      const livePins = (await bridge
        .callEda('sch_PrimitiveComponent.getAllPinsByPrimitiveId', [livePid], 12000)
        .catch(() => [])) as Array<Record<string, unknown>>;
      if (!Array.isArray(livePins) || livePins.length === 0) {
        if (sc.isShortFlag && liveComp) {
          const lx = Number(liveComp.x);
          const ly = Number(liveComp.y);
          return Number.isFinite(lx) && Number.isFinite(ly) && Math.abs(lx - sc.x) <= 0.6 && Math.abs(ly - sc.y) <= 0.6;
        }
        return false;
      }

      if (updateRecord) {
        updateRecord.primitiveId = livePid;
        const liveX = Number(liveComp?.x);
        const liveY = Number(liveComp?.y);
        if (Number.isFinite(liveX) && Number.isFinite(liveY)) {
          const dx = roundHalf(liveX) - sc.x;
          const dy = roundHalf(liveY) - sc.y;
          updateRecord.x = roundHalf(liveX);
          updateRecord.y = roundHalf(liveY);
          updateRecord.bodyBBox = {
            minX: roundHalf(sc.bodyBBox.minX + dx),
            minY: roundHalf(sc.bodyBBox.minY + dy),
            maxX: roundHalf(sc.bodyBBox.maxX + dx),
            maxY: roundHalf(sc.bodyBBox.maxY + dy),
          };
          updateRecord.fullBBox = {
            minX: roundHalf(sc.fullBBox.minX + dx),
            minY: roundHalf(sc.fullBBox.minY + dy),
            maxX: roundHalf(sc.fullBBox.maxX + dx),
            maxY: roundHalf(sc.fullBBox.maxY + dy),
          };
          if (sc.textLabels) {
            updateRecord.textLabels = sc.textLabels.map((l) => ({
              ...l,
              x: roundHalf(l.x + dx),
              y: roundHalf(l.y + dy),
              bbox: {
                minX: roundHalf(l.bbox.minX + dx),
                minY: roundHalf(l.bbox.minY + dy),
                maxX: roundHalf(l.bbox.maxX + dx),
                maxY: roundHalf(l.bbox.maxY + dy),
              },
            }));
          }
        }
        if (typeof liveComp?.rotation === 'number' && Number.isFinite(liveComp.rotation)) {
          updateRecord.rotation = normalizeRotation90(liveComp.rotation);
        }
        if (typeof liveComp?.mirror === 'boolean') {
          updateRecord.mirror = liveComp.mirror;
        }
        const snapPinByNum = new Map(sc.pins.map((p) => [p.pinNumber.toUpperCase(), p]));
        updateRecord.pins = livePins.map((lp) => {
          const num = String(lp.pinNumber ?? '');
          const sp = snapPinByNum.get(num.toUpperCase());
          return {
            pinNumber: num || sp?.pinNumber || '',
            pinName: String(lp.pinName ?? '') || sp?.pinName || num,
            x: Number.isFinite(Number(lp.x)) ? roundHalf(Number(lp.x)) : (sp?.x ?? 0),
            y: Number.isFinite(Number(lp.y)) ? roundHalf(Number(lp.y)) : (sp?.y ?? 0),
            rotation:
              typeof lp.rotation === 'number' && Number.isFinite(lp.rotation)
                ? normalizeRotation90(lp.rotation)
                : (sp?.rotation ?? 0),
          };
        });
      }

      for (const sp of sc.pins) {
        const lp = sc.isShortFlag
          ? livePins.find(
              (p) => Math.abs(Number(p.x) - sp.x) <= 0.6 && Math.abs(Number(p.y) - sp.y) <= 0.6,
            )
          : livePins.find((p) => String(p.pinNumber ?? '').toUpperCase() === sp.pinNumber.toUpperCase());
        if (!lp || Math.abs(Number(lp.x) - sp.x) > 0.6 || Math.abs(Number(lp.y) - sp.y) > 0.6) {
          return false;
        }
      }
      return true;
    };

    for (let i = 0; i < snapshot.components.length; i++) {
      const okPins = await verifyCompPins(snapshot.components[i], committedCompsToRecord[i]);
      if (!okPins) pinsMatchExact = false;
    }
    for (const ext of snapshot.external_anchors ?? []) {
      const okExtPins = await verifyCompPins(ext);
      if (!okExtPins) {
        pinsMatchExact = false;
        break;
      }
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

    const isTransientTimeout = (err: unknown): boolean =>
      /REQUEST_TIMEOUT|timed\s*out|超时/i.test(err instanceof Error ? err.message : String(err));

    const callWithRetry = async (method: string, args: unknown[], timeoutMs = 15000): Promise<unknown> => {
      try {
        return await bridge.callEda(method, args, timeoutMs);
      } catch (err) {
        if (!isTransientTimeout(err)) throw err;
        await new Promise((r) => setTimeout(r, 350));
        return await bridge.callEda(method, args, timeoutMs);
      }
    };

    const runBounded = async <T>(items: readonly T[], concurrency: number, fn: (item: T) => Promise<void>) => {
      for (let i = 0; i < items.length; i += concurrency) {
        const chunk = items.slice(i, i + concurrency);
        await Promise.all(chunk.map(fn));
      }
    };

    const validWires = snapshot.wires.filter((w) => w.line.length >= 4);
    await runBounded(validWires, 4, async (w) => {
      await callWithRetry('sch_PrimitiveWire.create', w.net ? [w.line, w.net] : [w.line], 15000);
      wiresCreated++;
    });

    await runBounded(snapshot.flags, 4, async (f) => {
      const edaCreateRot = normalizeRotation90((360 - f.rotation) % 360);
      const fRes = (await callWithRetry(
        'sch_PrimitiveComponent.createNetFlag',
        [flagIdentFromKind(f.kind), f.net, f.x, f.y, edaCreateRot, false],
        15000,
      )) as Record<string, unknown> | undefined;
      const fid = typeof fRes?.primitiveId === 'string' ? fRes.primitiveId : '';
      if (fid && typeof fRes?.rotation === 'number' && normalizeRotation90(fRes.rotation) !== f.rotation) {
        try {
          await bridge.callEda('sch_PrimitiveComponent.modify', [fid, { rotation: f.rotation }], 8000);
        } catch {
          // Non-fatal
        }
      }
      flagsCreated++;
    });

    await runBounded(snapshot.ports, 4, async (pt) => {
      const edaCreateRot = normalizeRotation90((360 - pt.rotation) % 360);
      let pRes: Record<string, unknown> | undefined;
      try {
        pRes = await createNetPortWithVisibleName(bridge, pt.dir, pt.net, pt.x, pt.y, edaCreateRot, false, 15000);
      } catch (err) {
        if (!isTransientTimeout(err)) throw err;
        await new Promise((r) => setTimeout(r, 350));
        pRes = await createNetPortWithVisibleName(bridge, pt.dir, pt.net, pt.x, pt.y, edaCreateRot, false, 15000);
      }
      const pid = typeof pRes?.primitiveId === 'string' ? pRes.primitiveId : '';
      if (pid && typeof pRes?.rotation === 'number' && normalizeRotation90(pRes.rotation) !== pt.rotation) {
        try {
          await bridge.callEda('sch_PrimitiveComponent.modify', [pid, { rotation: pt.rotation }], 8000);
        } catch {
          // Non-fatal
        }
      }
      portsCreated++;
    });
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
    ? { minX: fb.minX, minY: fb.minY, maxX: fb.maxX, maxY: fb.maxY + 55 }
    : snapshot.bbox;
  const recordKeys = Array.from(
    new Set(
      [pageKey, pageCheck.pageName, input.target_page]
        .filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
        .map((k) => k.trim().toLowerCase()),
    ),
  );
  for (const rk of recordKeys) {
    recordCommittedBlockBBox(rk, input.block_id, committedOuterBBox);
    recordCommittedBlockComponents(rk, input.block_id, committedCompsToRecord);
  }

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
