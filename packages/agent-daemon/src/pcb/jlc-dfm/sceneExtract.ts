// Extracted from jlcOrderDfmCore.ts
import path from 'node:path';
import type { PcbBrief, PcbConstraints } from '@eda-pi/protocol';
import type { BoundsNm } from '../padBounds.js';
import type { Body, Scene, ScenePour, SceneTrack, SceneVia } from '../scene.js';
import type { CheckResult, PcbDfmResult, SmtDfmResult, SmtStandard } from './standards.js';
import { nmToMm, round3 } from './geometry.js';
import type { JlcDfmRuleCalibration } from './ruleCalibration.js';

// 5. Scene-Based Evaluation Helpers & Heuristics
// ============================================================================

export type DfmScope = 'electrical' | 'silkscreen' | 'all';

export interface LiveDfmSilkText {
  id: string;
  xMm: number;
  yMm: number;
  fontSizeMm: number;
  lineWidthMm: number;
  text?: string;
  layer?: number;
  mirror?: boolean;
  visible?: boolean;
  rotationDeg?: number;
  alignMode?: number;
  reverse?: boolean;
  ownerId?: string;
  ownerRef?: string;
  kind?: 'designator' | 'string';
}

export interface LiveDfmSilkLine {
  id: string;
  layer: number;
  lineWidthMm: number;
  xMm?: number;
  yMm?: number;
}

export interface LiveDfmCanvasMetadata {
  outerCopperOz?: number;
  innerCopperOz?: number;
  silkTexts?: LiveDfmSilkText[];
  silkLines?: LiveDfmSilkLine[];
  blindViaIds?: string[];
  buriedViaIds?: string[];
}

export interface JlcOrderDfmOptions {
  /** Evaluation scope: 'electrical' (defers silkscreen), 'silkscreen' (silkscreen-only JLC-DFM), or 'all' (default). */
  scope?: DfmScope;
  /** Material name or English alias ('FR4' | 'HDI' | 'HIGH_FREQ' | 'ALUMINUM' | 'COPPER' | Chinese names). */
  material?: string;
  /** Finished board thickness in mm (default 1.6). */
  board_thickness_mm?: number;
  /** Outer copper thickness in oz (default 1). */
  outer_copper_oz?: number;
  /** Inner copper thickness in oz (default 0.5). */
  inner_copper_oz?: number;
  /** Override detected copper layer count. */
  layer_count_override?: number;
  /** Include 7 official SMT DFM checks (default true). */
  include_smt?: boolean;
  /** SMT process tier: 'economy' (default) or 'standard'. */
  smt_standard?: SmtStandard;
  /** Optional same-net pad edge-to-edge minimum spacing threshold in mm (> 0 enables check). */
  check_same_net_pad_spacing_mm?: number;
  /** Allow via-in-pad on 2L/4L boards (downgrades to info + cost trigger; 6L+ auto-info). */
  allow_via_in_pad?: boolean;
  /** Optional pcb-brief.yaml contract for IPC-2152 power rail checks. */
  brief?: PcbBrief | null;
  /** Optional pcb-constraints.yaml for assembly clearances, assembly_sides, and net_rules. */
  constraints?: PcbConstraints | null;
  /** Optional explicit path to JLC-DFM `dfm_rule_config.json`. */
  jlcDfmRulePath?: string;
  /** Optional JLC-DFM installation directory. */
  jlcDfmDir?: string;
  /** Optional ambient temperature rise budget (°C) for IPC-2152 (default 10). */
  ambient_temp_rise_c?: number;
  /** Optional explicit refs treated as board-edge connectors (overhanging body permitted). */
  edge_connector_refs?: string[];
  /** Optional read-only metadata enriched from live EasyEDA Pro canvas. */
  liveMetadata?: LiveDfmCanvasMetadata;
}

export interface JlcOrderDfmEvaluation {
  timestamp: number;
  scope: DfmScope;
  silkscreenDeferred?: boolean;
  material: string;
  layerCount: number;
  boardSizeMm: { width: number; height: number };
  boardThicknessMm: number;
  outerCopperOz: number;
  innerCopperOz: number;
  smtStandard?: SmtStandard;
  calibration: JlcDfmRuleCalibration;
  pcbResult: PcbDfmResult;
  smtResult?: SmtDfmResult;
  sameNetPadResult?: CheckResult;
  supplementalResults: CheckResult[];
}

export interface PadEntry {
  id: string;
  ref: string;
  partName: string;
  partIsBga: boolean;
  partIsEdgeConnector: boolean;
  partDnp: boolean;
  partRotation: number;
  pinNumber: string;
  net: string;
  layer: number;
  xMm: number;
  yMm: number;
  widthMm: number;
  heightMm: number;
  bounds: BoundsNm;
  holeWidthMm: number;
  holeHeightMm: number;
  isSlot: boolean;
  isDrilled: boolean;
  metallized: boolean;
}

export interface ViaEntry {
  id: string;
  net: string;
  xMm: number;
  yMm: number;
  holeMm: number;
  diameterMm: number;
  kind: 'through' | 'blind' | 'buried';
  fromFootprintRef?: string;
}

export interface TrackEntry {
  id: string;
  net: string;
  layer: number;
  widthMm: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

const EDGE_CONNECTOR_REF_RE = /^(?:J|CN|CON|USB|P|X|SW|BTN|KEY|JACK|ANT|SMA|ETH|RJ|HDMI|SD|TF|SIM|DC|PWR)\d*/i;
const EDGE_CONNECTOR_NAME_RE =
  /USB|TYPE[-_]?C|RJ45|HDMI|SMA|JACK|CONN|HEADER|MICRO[-_]?SD|TF[-_]?CARD|SIM|SWITCH|BUTTON|TACT|DC[-_]?JACK|ANT|PH2|XH2|JST|PINHDR|TERMINAL|BARREL|DP|VGA|DVI|XLR|BNC|FPC|FFC/i;

function isBoardEdgeConnector(part: Body, explicitRefs: Set<string>): boolean {
  if (explicitRefs.has(part.ref.toUpperCase())) return true;
  if (EDGE_CONNECTOR_REF_RE.test(part.ref.trim())) return true;
  if (part.name && EDGE_CONNECTOR_NAME_RE.test(part.name)) return true;
  return false;
}

export function isBgaPart(part: Body): boolean {
  const label = `${part.name ?? ''}/${part.uniqueId ?? ''}`;
  if (/BGA|WLCSP|FBGA|TFBGA|LFBGA|VFBGA|UFBGA/i.test(label)) return true;
  if (part.pins.length < 16) return false;
  // Detect dense 2D SMD circular grid (>= 4 distinct X rows & >= 4 distinct Y cols)
  const smdPins = part.pins.filter((p) => (p.layer === 1 || p.layer === 2) && !p.holeWidthNm);
  if (smdPins.length < 16) return false;
  const roundKey = (v: number) => Math.round(v / 100_000); // 0.1mm buckets
  const xs = new Set(smdPins.map((p) => roundKey(p.xNm)));
  const ys = new Set(smdPins.map((p) => roundKey(p.yNm)));
  if (xs.size < 4 || ys.size < 4) return false;
  let circularCount = 0;
  for (const p of smdPins) {
    const w = p.bounds.maxXNm - p.bounds.minXNm;
    const h = p.bounds.maxYNm - p.bounds.minYNm;
    if (w > 0 && h > 0 && Math.max(w, h) / Math.min(w, h) <= 1.2 && w <= 700_000) {
      circularCount++;
    }
  }
  return circularCount >= smdPins.length * 0.85;
}

export function inferCopperLayerCount(scene: Scene, override?: number): number {
  if (typeof override === 'number' && Number.isFinite(override) && override >= 1) {
    return Math.round(override);
  }
  if (scene.copperLayers && scene.copperLayers.length > 0) {
    return scene.copperLayers.length;
  }
  const layers = new Set<number>();
  for (const t of scene.tracks ?? []) {
    if (t.layer === 1 || t.layer === 2 || (t.layer >= 15 && t.layer <= 44)) layers.add(t.layer);
  }
  for (const o of scene.obstacles ?? []) {
    if (o.layer === 1 || o.layer === 2 || (o.layer >= 15 && o.layer <= 44)) layers.add(o.layer);
  }
  for (const p of scene.parts) {
    if (p.layer === 1 || p.layer === 2) layers.add(p.layer);
  }
  const hasInner = [...layers].some((l) => l >= 15);
  if (hasInner) {
    const innerCount = [...layers].filter((l) => l >= 15).length;
    return Math.max(4, 2 + innerCount);
  }
  return 2;
}

export function extractScenePads(scene: Scene, explicitEdgeRefs: Set<string>): PadEntry[] {
  const out: PadEntry[] = [];
  for (const part of scene.parts) {
    const partIsBga = isBgaPart(part);
    const partIsEdgeConnector = isBoardEdgeConnector(part, explicitEdgeRefs);
    const partDnp = part.addIntoBom === false;
    for (const pin of part.pins) {
      const wMm = nmToMm(Math.max(0, pin.bounds.maxXNm - pin.bounds.minXNm));
      const hMm = nmToMm(Math.max(0, pin.bounds.maxYNm - pin.bounds.minYNm));
      const holeW = pin.holeWidthNm ? nmToMm(pin.holeWidthNm) : 0;
      const holeH = pin.holeHeightNm ? nmToMm(pin.holeHeightNm) : holeW;
      const isDrilled = holeW > 0 || holeH > 0;
      const isSlot = isDrilled && Math.abs(holeW - holeH) > 0.02;
      const metallized = pin.metallized !== false;
      out.push({
        id: pin.id,
        ref: part.ref,
        partName: part.name ?? '',
        partIsBga,
        partIsEdgeConnector,
        partDnp,
        partRotation: part.rotation ?? 0,
        pinNumber: pin.number,
        net: (pin.net ?? '').trim(),
        layer: pin.layer,
        xMm: nmToMm(pin.xNm),
        yMm: nmToMm(pin.yNm),
        widthMm: wMm,
        heightMm: hMm,
        bounds: pin.bounds,
        holeWidthMm: holeW,
        holeHeightMm: holeH,
        isSlot,
        isDrilled,
        metallized,
      });
    }
  }
  return out;
}

export function extractSceneVias(scene: Scene, liveMeta?: LiveDfmCanvasMetadata): ViaEntry[] {
  const blindIds = new Set(liveMeta?.blindViaIds ?? []);
  const buriedIds = new Set(liveMeta?.buriedViaIds ?? []);
  const out: ViaEntry[] = [];
  const rawVias: SceneVia[] = Array.isArray((scene as { vias?: SceneVia[] }).vias)
    ? ((scene as { vias?: SceneVia[] }).vias as SceneVia[])
    : [];
  const seenIds = new Set<string>();
  for (const v of rawVias) {
    if (!v) continue;
    seenIds.add(v.id);
    // Official EPCB_PrimitiveViaType: 0 = VIA (through), 1 = BLIND (blind/buried), 2 = SUTURE (stitching through)
    let kind: 'through' | 'blind' | 'buried' = 'through';
    if (buriedIds.has(v.id)) kind = 'buried';
    else if (blindIds.has(v.id) || v.viaType === 1) kind = 'blind';
    out.push({
      id: v.id,
      net: (v.net ?? '').trim(),
      xMm: nmToMm(v.xNm),
      yMm: nmToMm(v.yNm),
      holeMm: nmToMm(v.holeNm),
      diameterMm: nmToMm(v.diameterNm),
      kind,
    });
  }
  // Fallback: if scene.vias was not populated, synthesize approximate via entries from obstacles of type 'Via'
  if (rawVias.length === 0) {
    for (const o of scene.obstacles ?? []) {
      if (o.type !== 'Via' || seenIds.has(o.id)) continue;
      const wMm = nmToMm(o.bounds.maxXNm - o.bounds.minXNm);
      const hMm = nmToMm(o.bounds.maxYNm - o.bounds.minYNm);
      const diaMm = Math.max(wMm, hMm);
      if (diaMm <= 0) continue;
      out.push({
        id: o.id,
        net: (o.net ?? '').trim(),
        xMm: nmToMm((o.bounds.minXNm + o.bounds.maxXNm) / 2),
        yMm: nmToMm((o.bounds.minYNm + o.bounds.maxYNm) / 2),
        holeMm: round3(diaMm * 0.5),
        diameterMm: round3(diaMm),
        kind: buriedIds.has(o.id) ? 'buried' : blindIds.has(o.id) ? 'blind' : 'through',
      });
    }
  }
  // Also include footprint-embedded thermal vias (BodyHole kind === 'via')
  for (const part of scene.parts) {
    for (const h of part.holes ?? []) {
      if (h.kind !== 'via') continue;
      const wMm = nmToMm(h.bounds.maxXNm - h.bounds.minXNm);
      const hMm = nmToMm(h.bounds.maxYNm - h.bounds.minYNm);
      const diaMm = Math.max(wMm, hMm);
      if (diaMm <= 0) continue;
      out.push({
        id: h.id,
        net: (h.net ?? '').trim(),
        xMm: nmToMm((h.bounds.minXNm + h.bounds.maxXNm) / 2),
        yMm: nmToMm((h.bounds.minYNm + h.bounds.maxYNm) / 2),
        holeMm: round3(Math.max(0.15, diaMm * 0.5)),
        diameterMm: round3(diaMm),
        kind: 'through',
        fromFootprintRef: part.ref,
      });
    }
  }
  return out;
}

export function extractSceneTracks(scene: Scene): TrackEntry[] {
  const rawTracks: SceneTrack[] = Array.isArray(scene.tracks) ? scene.tracks : [];
  const out: TrackEntry[] = [];
  for (const t of rawTracks) {
    const x1 = nmToMm(t.a.xNm);
    const y1 = nmToMm(t.a.yNm);
    const x2 = nmToMm(t.b.xNm);
    const y2 = nmToMm(t.b.yNm);
    const w = nmToMm(t.widthNm);
    out.push({
      id: t.id,
      net: (t.net ?? '').trim(),
      layer: t.layer,
      widthMm: w,
      x1,
      y1,
      x2,
      y2,
      minX: Math.min(x1, x2) - w / 2,
      minY: Math.min(y1, y2) - w / 2,
      maxX: Math.max(x1, x2) + w / 2,
      maxY: Math.max(y1, y2) + w / 2,
    });
  }
  return out;
}

export function extractScenePours(scene: Scene): ScenePour[] {
  const direct = (scene as { pours?: ScenePour[] }).pours;
  if (Array.isArray(direct) && direct.length > 0) return direct;
  const out: ScenePour[] = [];
  for (const o of scene.obstacles ?? []) {
    if (o.type === 'Pour' || o.type === 'Poured') {
      out.push({ id: o.id, net: o.net, layer: o.layer, bounds: o.bounds });
    }
  }
  return out;
}

export function padCoversCopperLayer(padLayer: number, copperLayer: number): boolean {
  if (padLayer === 12) return true; // Multi-layer PTH spans all copper layers
  return padLayer === copperLayer;
}

export function padsShareOuterLayer(layerA: number, layerB: number): boolean {
  if (layerA === 12) return layerB === 1 || layerB === 2 || layerB === 12;
  if (layerB === 12) return layerA === 1 || layerA === 2;
  return layerA === layerB;
}

export function fitsDimensionPair(w: number, h: number, minW: number, minL: number, maxW: number, maxL: number): boolean {
  const shortBoard = Math.min(w, h);
  const longBoard = Math.max(w, h);
  const shortMin = Math.min(minW, minL);
  const longMin = Math.max(minW, minL);
  const shortMax = Math.min(maxW, maxL);
  const longMax = Math.max(maxW, maxL);
  return shortBoard >= shortMin - 1e-6 && longBoard >= longMin - 1e-6 && shortBoard <= shortMax + 1e-6 && longBoard <= longMax + 1e-6;
}

// ============================================================================
