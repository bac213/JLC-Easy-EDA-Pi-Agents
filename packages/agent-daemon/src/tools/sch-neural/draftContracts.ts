// Extracted from schNeuralAdvisor.ts
import type { PinSide, SymbolGeometry } from '../edaGeometry.js';
import type { AttachSide, CriticDefectMode, NetConnectionPolicy, PinAxisIntent, SchCategory } from './schema.js';

// Draft (`SchLayoutGPS v3`) Input/Output Contracts & Builder
// ---------------------------------------------------------------------------

export interface DraftPinInput {
  number: string;
  name?: string;
  side: PinSide | AttachSide;
  elecType?: string;
  netName?: string;
}

export interface DraftComponentInput {
  ref: string;
  value?: string;
  libId?: string;
  /** Symbol body width in mm (or pass `geometry` from EasyEDA to auto-convert 10-mil -> mm) */
  bodyWidthMm?: number;
  bodyHeightMm?: number;
  geometry?: SymbolGeometry;
  isMultiUnit?: boolean;
  pins?: DraftPinInput[];
}

export type DraftNetPinSpec = string | { ref: string; pin: string };

export interface DraftNetInput {
  name: string;
  /** Pairs of `{ ref, pin }` OR EasyEDA pin strings like `"U1.5"` / `"J1.A4B9"` */
  pins: DraftNetPinSpec[];
}

export interface NormalizedDraftNet {
  name: string;
  pins: Array<{ ref: string; pin: string }>;
}

/**
 * Parse a single pin reference (`"U1.5"`, `"J1.A4B9"`, `"U1:5"`, or `{ ref, pin }`) into `{ ref, pin }`.
 */
export function parseDraftNetPinSpec(spec: unknown): { ref: string; pin: string } | null {
  if (typeof spec === 'string') {
    const trimmed = spec.trim();
    if (!trimmed) return null;
    const dotIdx = trimmed.indexOf('.');
    const colonIdx = trimmed.indexOf(':');
    const sepIdx =
      dotIdx > 0 && colonIdx > 0
        ? Math.min(dotIdx, colonIdx)
        : dotIdx > 0
          ? dotIdx
          : colonIdx > 0
            ? colonIdx
            : -1;
    if (sepIdx <= 0 || sepIdx >= trimmed.length - 1) return null;
    const ref = trimmed.slice(0, sepIdx).trim();
    const pin = trimmed.slice(sepIdx + 1).trim();
    return ref && pin ? { ref, pin } : null;
  }
  if (spec && typeof spec === 'object') {
    const o = spec as Record<string, unknown>;
    const ref = typeof o.ref === 'string' ? o.ref.trim() : typeof o.designator === 'string' ? o.designator.trim() : '';
    const rawPin = o.pin ?? o.pinNumber ?? o.number;
    const pin = rawPin !== undefined && rawPin !== null ? String(rawPin).trim() : '';
    return ref && pin ? { ref, pin } : null;
  }
  return null;
}

/**
 * Normalize `draft_nets` accepting both tool-schema string arrays (`["U1.5", "R1.1"]`)
 * and structured `{ ref, pin }` arrays without throwing on malformed entries.
 */
export function normalizeDraftNets(rawNets?: readonly DraftNetInput[]): NormalizedDraftNet[] {
  if (!Array.isArray(rawNets) || rawNets.length === 0) return [];
  const out: NormalizedDraftNet[] = [];
  for (const en of rawNets) {
    if (!en || typeof en !== 'object') continue;
    const name = typeof en.name === 'string' ? en.name.trim() : '';
    if (!name || !Array.isArray(en.pins)) continue;
    const pins: Array<{ ref: string; pin: string }> = [];
    for (const rawPin of en.pins) {
      const parsed = parseDraftNetPinSpec(rawPin);
      if (parsed) pins.push(parsed);
    }
    if (pins.length > 0) out.push({ name, pins });
  }
  return out;
}

export type WeaveRole =
  | 'anchor'
  | 'downstream_ic'
  | 'shunt_decouple'
  | 'shunt_pullup'
  | 'shunt_pulldown'
  | 'divider_hi'
  | 'divider_lo'
  | 'local_fb'
  | 'remote_fb'
  | 'series_rail_top'
  | 'series_rail_bottom'
  | 'series_passive'
  | 'general';

export interface DraftSlotAlignHint {
  my_pin: string;
  to: string;
  gap: number;
  offset_x?: number;
  offset_y?: number;
}

export interface DraftPlannedSlot {
  ref: string;
  x: number;
  y: number;
  rotation: 0 | 90 | 180 | 270;
  block_id: number;
  micro_block_id?: number;
  role?: WeaveRole;
  anchor_ref?: string;
  align_hint?: DraftSlotAlignHint;
  pose_note?: string;
}

export interface DraftMicroBlockPlan {
  micro_block_id: number;
  logical_block_id: number;
  label: string;
  anchor?: string;
  refs: string[];
  placements: DraftPlannedSlot[];
}

export interface DraftWiringGuide {
  power_flags: Array<{ net: string; pins: string[]; chain_wire?: boolean; hint?: string }>;
  direct_wires: Array<{ net: string; pins: string[]; confidence: number }>;
  net_ports: Array<{ net: string; pins: string[]; confidence: number; reason?: string }>;
}

export interface DraftJudgeAlert {
  ref: string;
  defect: CriticDefectMode;
  score: number;
  fix_hint: string;
  suggested_rotation_delta?: 180;
}

export interface LiveDraftJudgeFeedback {
  model: 'Draft-Judge';
  readability_score: number;
  readability_index: number;
  status: 'clean' | 'minor' | 'needs_attention' | 'partial_wiring';
  latency_ms: number;
  alerts: DraftJudgeAlert[];
  wiring_advisories?: string[];
  note?: string;
}

export interface DraftCompiledBlueprint {
  model: 'Draft' | 'Draft+Draft-Judge';
  version: string;
  provider: string;
  latency_ms: number;
  micro_blocks: DraftMicroBlockPlan[];
  suggested_slots: DraftPlannedSlot[];
  wiring_guide: DraftWiringGuide;
  virtual_judge?: {
    readability_score: number;
    readability_index: number;
    candidates_evaluated: number;
    selected_variant: string;
    refinements_accepted: number;
    residual_alerts: DraftJudgeAlert[];
  };
  prior: DraftLayoutPrior;
}

export interface DraftComponentPrior {
  ref: string;
  category: SchCategory;
  block_id: number;
  flow_rank_x: number;
  rail_level_y: number;
  pin_axis_intent: PinAxisIntent;
  pin_axis_confidence: number;
  polarity_flip: boolean;
  suggest_mirror_x: boolean;
  /** Concrete EasyEDA Pro recommended rotation (0|90|180|270) verified against real pin polarity when available */
  suggested_rotation_deg: 0 | 90 | 180 | 270;
  attach_side: AttachSide;
  slot_offset_eda: { dx: number; dy: number };
  slot_spacing_eda: { x: number; y: number };
  weave_role?: WeaveRole;
  anchor_ref?: string;
  pose_note?: string;
}

export interface DraftNetPrior {
  net: string;
  policy: NetConnectionPolicy;
  confidence: number;
  probs: { direct_wire: number; net_label: number; local_power_flag: number };
  label_vs_wire_margin: number;
}

export interface DraftBlockSummary {
  block_id: number;
  refs: string[];
  mean_flow_x: number;
  mean_rail_y: number;
}

export interface DraftLayoutPrior {
  model: 'Draft';
  model_id: 'draft';
  version: string;
  provider: string;
  latency_ms: number;
  blocks: DraftBlockSummary[];
  /** Components ordered left->right (primary `flow_rank_x`), top->bottom (secondary `-rail_level_y`) */
  flow_order: string[];
  components: DraftComponentPrior[];
  nets: DraftNetPrior[];
}

export interface InternalDraftComp {
  idx: number;
  ref: string;
  value: string;
  libId: string;
  category: SchCategory;
  isPolarized: boolean;
  isMultiUnit: boolean;
  valFeats: [number, number, number];
  libBodyWMm: number;
  libBodyHMm: number;
  defaultOrientation?: 'horizontal' | 'vertical';
  geometry?: SymbolGeometry;
  pins: Array<{
    number: string;
    name?: string;
    libSide: AttachSide;
    elecType: string;
    netName: string;
    lx?: number;
    ly?: number;
    localRot?: number;
  }>;
  libPinSideFracs: [number, number, number, number];
  libPinElecFracs: [number, number, number, number];
}

export interface InternalDraftNet {
  netId: number;
  name: string;
  isPower: boolean;
  isGnd: boolean;
  isNegRail: boolean;
  pinRefs: Array<{ ci: number; pinNum: string }>;
  compIndices: number[];
}

export interface DraftBuiltTensors {
  nComps: number;
  nNets: number;
  nTotal: number;
  nodeFeatDim: number;
  nodeFeats: Float32Array;
  pinSideFeats: Float32Array;
  adj: Float32Array;
  comps: InternalDraftComp[];
  nets: InternalDraftNet[];
}

/**
 * Build bit-aligned `Draft` (`SchLayoutGPS v3.5` 52-dim / legacy `v3` 44-dim) tensors
 * from platform-independent component & net specs.
 */
