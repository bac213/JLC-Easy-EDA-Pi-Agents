/**
 * Macro (`BoardFlow-HG v2.1 Compact`, 6.54 MB) ONNX Floorplan Advisor.
 *
 * Aligns 1:1 with `tools/pcb-macro-lab/src/extract_macro_dataset.py`,
 * `src/model_boardflow_hg.py:build_hier_indices`, and `v21_closure/model_v21_compact.py`:
 *   - 28 typed ONNX inputs (float32 + int64) with exact feature dimensions (`Xv[V,32]`, `Xu[U,16]`,
 *     `Xp[P,16]`, `b[1,72]`, hierarchical CSR indices, lock inpainting, and optional schematic weak relations).
 *   - 3 outputs (`q_pred[V,2]`, `pose_logits[V,8]`, `halo_log_pred[V,4]`).
 *   - Aggregates per-component predictions into module centroids + legalized non-overlapping `regionBox`es.
 *   - 100% graceful degradation: returns `null` (never throws) when Python/ORT or the model is unavailable.
 */
import type { PcbBrief } from '@eda-pi/protocol';
import {
  getNeuralModelRegistry,
  type NeuralInputTensor,
  type NeuralModelRegistry,
} from '../ml/modelRegistry.js';
import type { OrtExecutionProvider } from '../ml/ortWorkerManager.js';
import {
  boxInsideBoardPolygonNm,
  pointInOrOnPolygonNm,
  pointStrictlyInsidePolygonNm,
  rasterizeBoardOccupancyGrid,
  type BoardOutlineKind,
} from './boardGeometry.js';
import {
  analyticalRefineMacroV21Damped,
  buildGuillotinePartition,
  normalizeEdgePreferenceMap,
  scoreMacroPartitionCandidate,
  type CanonicalBoardEdge,
  type InterModuleCouplingPair,
  type PartitionModuleSpec,
  type RefinerActiveNet,
  type RefinerDecoupSpring,
  type ScoredPartitionCandidate,
} from './macroRefiner.js';
import {
  classifyNetPowerGround,
  cleanNetName,
  isValidRegionBox,
  normalizeRef,
  round3,
  signedBoxGapMm,
  type RegionBoxMm,
} from './macroWorkOrder.js';
import { isBoardEdgeOverhangPart } from './pcbPatch.js';
import type { PointNm } from './peripheralTypes.js';
import { legalizePcbLayoutWithRustWorker } from './rustCoreBridge.js';
import type { Body, Pin, Scene } from './scene.js';

const COMP_CATEGORIES = ['IC', 'R', 'C', 'L', 'FB', 'XTAL', 'TVS', 'CONN', 'OTHER'] as const;
type CompCategory = (typeof COMP_CATEGORIES)[number];
const COMP_CAT_TO_IDX: Record<CompCategory, number> = {
  IC: 0, R: 1, C: 2, L: 3, FB: 4, XTAL: 5, TVS: 6, CONN: 7, OTHER: 8,
};

const NET_CLASS_IDX = {
  signal: 0,
  power: 1,
  gnd: 2,
  clock: 3,
  diff_pair: 4,
  reset: 5,
  analog: 6,
  bus: 7,
  hi_fanout_unk: 8,
} as const;

const NET_PRIO_MAP: Record<number, number> = {
  0: 0.6, 1: 0.4, 2: 0.0, 3: 1.0, 4: 1.0, 5: 0.7, 6: 0.85, 7: 0.75, 8: 0.3,
};

const CLK_RE = /(^|[/_.\-\s])(clk|clock|xtal|osc|mclk|bclk|sclk|lrclk|pclk|hse|lse|xin|xout)([0-9a-z]*$|[/_.\-\s])/i;
const DIFF_RE = /(_[pn]$|[+-]$|usb_d[pm]|dp$|dm$|d\+$|d-$|tx[pn]$|rx[pn]$|can[hl]$|rs485_[ab]$|lvds|diff)/i;
const RST_RE = /(^|[/_.\-\s])(rst|reset|nrst|mrst|por|en|enable|shdn|ce|cs)([0-9a-z]*$|[/_.\-\s])/i;
const ANA_RE = /(^|[/_.\-\s])(ana|analog|adc|dac|ain|aout|vref|mic|audio|line_?[lr]|spk|amp|opamp|sense|agnd|avdd|avcc|vdda)([0-9a-z]*$|[/_.\-\s])/i;
const BUS_RE = /(^|[/_.\-\s])(sda|scl|i2c|spi|mosi|miso|uart|txd|rxd|tx|rx|swdio|swclk|jtag|tck|tms|tdi|tdo|can|sdio|qspi|i2s)([0-9a-z]*$|[/_.\-\s])/i;
const DIG_NOISY_RE = /(^|[/_.\-\s])(clk|clock|sw|lx|bst|boot|pwm|usb|spi|qspi|sdio|eth|hdmi|ddr|swd|dgnd|dvdd|vddd)([0-9a-z]*$|[/_.\-\s])/i;
const MOUNT_RE = /^(mh|h|hole|mount|standoff|screw)\d*$/i;
const REG_KW = ['ldo', 'buck', 'boost', 'pmic', 'reg', '1117', 'tps', 'lm25', 'mp15', 'mp23', 'sy8', 'rt8', 'ap21', 'xc62', 'me62', 'ltc', 'bq2', 'dc-dc', 'dcdc'];

const IC_KEYWORDS = [
  'stm32', 'esp32', 'rp2040', 'nrf52', 'atmega', 'attiny', 'pic1', 'samd', 'lpc',
  'ak55', 'ak44', 'cs43', 'wm89', 'pcm', 'tlv320', 'es90', 'adau', 'max98', 'tpa',
  'opa', 'lm358', 'tl07', 'ne55', 'ina2', 'ads1', 'ad7', 'mcp', 'ltc', 'tps', 'lm25',
  'mp15', 'mp23', 'sy8', 'rt8', 'ap21', 'ams1117', 'ld1117', 'xc62', 'me62', 'bq2',
  'ch340', 'cp210', 'ft232', 'usb33', 'tusb', 'fusb', 'sn65', 'max485', 'tja105',
  '74hc', '74lvc', '74ahc', 'sn74', 'cd40', 'uln2', 'drv8', 'tmc22', 'l298',
  'w25q', 'at24', '24c', 'mx25', 'is25', 'fpga', 'ice40', 'ecp5', 'xc7', 'ep4',
  'mpu60', 'bmi', 'bme', 'bmp', 'lis3', 'lsm6', 'vl53', 'sht', 'bga', 'qfn', 'qfp',
  'lqfp', 'tqfp', 'tssop', 'msop', 'soic', 'sop-', 'ssop', 'dfn', 'wson', 'sot-23-5',
  'sot-23-6', 'sot-223', 'sot-363', 'sc70-5', 'sc70-6', 'codec', 'coder', 'dac', 'adc',
  'opamp', 'reg', 'ldo', 'buck', 'boost', 'pmic', 'mcu', 'driver', 'transceiver',
];
const TVS_KEYWORDS = [
  'tvs', 'esd', 'usblc', 'tpd', 'pesd', 'prtr', 'smbj', 'smaj', 'smcj', 'smf',
  'varistor', 'mov', 'sp05', 'srv05', 'nup', 'rclamp', 'uclamp', 'cdsot', 'bav99',
  'lesd', 'az5', 'we-tvs', 'dt1042', 'ip4220', 'sn65220', 'esd5', 'esd9', 'esda',
];
const FB_KEYWORDS = [
  'ferrite', 'bead', 'blm', 'mpz', 'mmz', 'bk1', 'gz1', 'gz2', 'hz0', 'mi0',
  'cbw', 'acm', 'dlw', 'cmf', 'choke', 'cmc', '600r@', '120r@', '1000r@', '1k@',
  '220r@', '300r@', '100mhz',
];
const XTAL_KEYWORDS = [
  'xtal', 'crystal', 'osc', 'resonator', 'tcxo', 'vcxo', 'abm', 'ecs-', 'fa-238',
  'tsx-', 'fc-135', '32.768', '32768', 'mhz', 'khz',
];
const CONN_KEYWORDS = [
  'usb', 'conn', 'header', 'pinheader', 'pinsocket', 'jst', 'molex', 'rj45',
  'hdmi', 'jack', 'barrel', 'sma', 'u.fl', 'ufl', 'bnc', 'terminal', 'screw',
  'sdcard', 'microsd', 'sim', 'fpc', 'ffc', 'swd', 'jtag', 'tag-connect', 'din',
  'xlr', 'trs', 'trrs', 'rca', 'db9', 'dsub', 'idc', 'shrouded', 'socket', 'plug',
  'sata', 'pcie', 'm.2', 'qwiic', 'stemma', 'grove',
];
const PAPER_DIMS_MM: Record<string, [number, number]> = {
  a5: [210, 148],
  a4: [297, 210],
  a3: [420, 297],
  a2: [594, 420],
  a1: [841, 594],
  a0: [1189, 841],
  usletter: [279.4, 215.9],
  letter: [279.4, 215.9],
  uslegal: [355.6, 215.9],
  legal: [355.6, 215.9],
  ustabloid: [431.8, 279.4],
  tabloid: [431.8, 279.4],
  ledger: [431.8, 279.4],
};

const SCH_SRC_PIN_TYPES = new Set(['output', 'power_out', 'open_collector', 'open_emitter']);
const SCH_SNK_PIN_TYPES = new Set(['input', 'power_in']);

export interface MacroComponentPrediction {
  ref: string;
  moduleId: string;
  xMm: number;
  yMm: number;
  qx: number;
  qy: number;
  poseToken: number;
  rotationDeg: 0 | 90 | 180 | 270;
  isBottom: boolean;
  haloMm: [number, number, number, number];
  locked: boolean;
}

export interface MacroModuleDraftBox {
  moduleId: string;
  label: string;
  refs: string[];
  centroidXMm: number;
  centroidYMm: number;
  regionBox: RegionBoxMm;
  estimatedAreaMm2: number;
  allocatedAreaMm2: number;
  /** Recommended assembly side derived from Macro ONNX `isBottom` votes and `assemblySides`. */
  recommendedSide?: 'top' | 'bottom' | 'mixed';
  /** Component refs Macro predicted on Bottom (Layer 2). */
  bottomCandidateRefs?: string[];
  /** Sum of footprint areas (mm²) predicted on Top (Layer 1). */
  topAreaMm2?: number;
  /** Sum of footprint areas (mm²) predicted on Bottom (Layer 2). */
  bottomAreaMm2?: number;
}

export interface MacroFloorplanAdvice {
  modelId: 'macro';
  latencyMs: number;
  providerUsed: OrtExecutionProvider | 'none';
  usedSchematicPriors: boolean;
  boardMm: RegionBoxMm;
  componentPredictions: MacroComponentPrediction[];
  modules: MacroModuleDraftBox[];
  legalizedByRust: boolean;
  /** Total component footprint area / usable single-side board area in percent. */
  singleSideDensityPct?: number;
  /** Assembly side policy used during Macro inference (`single_top` or `double_sided`). */
  assemblySides?: 'single_top' | 'double_sided';
  metrics?: {
    strategy: string;
    refinerSteps: number;
    meanDecoupMm: number | null;
    overlapRatio: number;
    macroCrossings: number;
    weightedManhattanMm: number;
    candidatesEvaluated: number;
  };
  warnings?: string[];
}

export interface MacroSchematicHint {
  x: number;
  y: number;
  w?: number;
  h?: number;
  sheetId?: string;
  sheetDiagMm?: number;
  sheetWidthMm?: number;
  sheetHeightMm?: number;
  paperSize?: string;
  /** Pin electrical types keyed by pin number (e.g. 'output', 'power_out', 'input', 'power_in'). */
  pinEtypes?: Record<string, string>;
}

export type MacroAdvisorFailureKind =
  | 'unavailable'
  | 'invalid_input'
  | 'inference_error'
  | 'geometry_infeasible';

export type MacroFloorplanAdvisorDetailedResult =
  | { ok: true; status: 'ok'; advice: MacroFloorplanAdvice }
  | {
      ok: false;
      status: MacroAdvisorFailureKind;
      reason: string;
      issues?: string[];
    };

export interface MacroBoxFeasibilityResult {
  feasible: boolean;
  reasons: string[];
}

export interface MacroFloorplanAdvisorOptions {
  brief?: PcbBrief | null;
  /** Explicit ref -> moduleId override (takes priority over brief/topology fallback). */
  moduleMap?: Record<string, string>;
  /** Extra refs treated as hard edge/fixed locks (only honored if inside board outline). */
  lockedRefs?: string[];
  /** Soft semantic board-edge preferences keyed by component ref OR moduleId (`N`/`S`/`E`/`W` or `top`/`bottom`/`left`/`right`). */
  edgePreferences?: Record<string, string>;
  /** Optional per-ref schematic placement coordinates (single or multi-unit array) for v2.1 SchCrossAdapter. */
  schematicCoords?: Record<string, MacroSchematicHint | MacroSchematicHint[]>;
  /** Proximal `ref4_damped` refinement iterations (default 25; 0 disables refinement). */
  refinerSteps?: number;
  /** Area expansion multiplier for module region boxes (default 1.9). */
  densityFactor?: number;
  /** Minimum separation gap between module boxes in mm (default 1.0). */
  minModuleGapMm?: number;
  /** Board edge safety inset in mm (default 0.8). */
  edgeMarginMm?: number;
  /** Attempt Rust `LEGALIZE` pass on module anchors when available (default true). */
  legalizeWithRust?: boolean;
  /** Assembly side policy: `'single_top'` masks ONNX `pose_logits` argmax to Top (`z < 4`); `'double_sided'` preserves Bottom (`z >= 4`) predictions. */
  assemblySides?: 'single_top' | 'double_sided';
  /** Custom registry (primarily for unit tests). */
  registry?: NeuralModelRegistry;
}

/** Alias for `MacroFloorplanAdvisorOptions`. */
export type MacroAdvisorOptions = MacroFloorplanAdvisorOptions;

export interface BuiltMacroInputs {
  tensors: NeuralInputTensor[];
  meta: {
    V: number;
    U: number;
    P: number;
    K: number;
    cxMm: number;
    cyMm: number;
    widthMm: number;
    heightMm: number;
    diagMm: number;
    boardMm: RegionBoxMm;
    refs: string[];
    moduleIds: string[];
    moduleLabels: Record<string, string>;
    moduleIndexByComp: number[];
    lockedFlags: boolean[];
    explicitLockedFlags: boolean[];
    allExplicitlyLocked: boolean;
    compSizesMm: Array<{ w: number; h: number }>;
    compOriginalPosMm: Array<{ xMm: number; yMm: number; rotationDeg: 0 | 90 | 180 | 270; isBottom: boolean; poseToken: number }>;
    hasSch: boolean;
    schMatchRatio: number;
    grid8: Float32Array;
    ignoredOutOfBoardLocks: string[];
    activeNetsForRefiner: RefinerActiveNet[];
    decoupSprings: RefinerDecoupSpring[];
    heatWeights: Float32Array;
    domainIds: Int8Array;
    interModuleCouplings: InterModuleCouplingPair[];
    categories: CompCategory[];
    compHasThtOrEdgeConn: boolean[];
    boardPolygon?: PointNm[];
    boardHoles?: PointNm[][];
    boardOutlineKind?: BoardOutlineKind;
  };
}

function uniquePinCount(part: Body): number {
  const uniq = new Set(part.pins.map((p) => p.number).filter(Boolean));
  return uniq.size > 0 ? uniq.size : Math.max(1, part.pins.length);
}

/** Multi-layer through-hole pad check aligned with `scene.ts:219` / `placementIr.ts:63` (layer 12 = Multi-Layer). */
function isThroughHolePad(pin: Pin): boolean {
  return pin.layer === 12 || pin.layer === 0;
}

function classifyComponentCategory(part: Body): CompCategory {
  const r = normalizeRef(part.ref);
  const comb = (part.name ?? '').trim().toLowerCase();
  const pinCount = uniquePinCount(part);
  const prefix = r.match(/^([A-Z_]+)/)?.[1] ?? '';

  if (['FB', 'FL', 'EMI', 'CM', 'CMC', 'B'].includes(prefix)) {
    if (['FB', 'FL', 'CMC'].includes(prefix) || FB_KEYWORDS.some((k) => comb.includes(k))) return 'FB';
  }
  if (['L', 'FB', 'E'].includes(prefix) && FB_KEYWORDS.some((k) => comb.includes(k))) return 'FB';

  if (['TVS', 'ESD', 'RV', 'MOV', 'Z', 'VR'].includes(prefix)) {
    if (['TVS', 'ESD', 'MOV'].includes(prefix) || TVS_KEYWORDS.some((k) => comb.includes(k))) return 'TVS';
  }
  if (TVS_KEYWORDS.some((k) => comb.includes(k))) return 'TVS';

  if (['Y', 'X', 'XTAL', 'OSC', 'Q_XTAL'].includes(prefix)) {
    if (['Y', 'XTAL', 'OSC'].includes(prefix) || XTAL_KEYWORDS.some((k) => comb.includes(k))) return 'XTAL';
  }
  if ((comb.includes('crystal') || comb.includes('oscillator') || comb.includes('resonator')) && pinCount <= 6) {
    return 'XTAL';
  }

  if (['R', 'RN', 'RP', 'RT', 'RM', 'RES'].includes(prefix) || comb.startsWith('resistor_')) {
    return comb.includes('varistor') ? 'TVS' : 'R';
  }
  if (['C', 'CP', 'CT', 'CAP'].includes(prefix) || comb.startsWith('capacitor_')) return 'C';
  if (['L', 'IND'].includes(prefix) || comb.startsWith('inductor_')) return 'L';

  if (['J', 'P', 'CN', 'CON', 'CONN', 'USB', 'X', 'SK', 'JP', 'H', 'W'].includes(prefix)) {
    if (['J', 'CN', 'CON', 'CONN', 'USB'].includes(prefix) || CONN_KEYWORDS.some((k) => comb.includes(k))) {
      return 'CONN';
    }
  }
  if (comb.includes('connector') || comb.includes('pinheader') || comb.includes('pinsocket') || comb.includes('usb_')) {
    return 'CONN';
  }

  if (['U', 'IC', 'A', 'CODER', 'CODEC', 'MCU', 'CPU', 'FPGA', 'DAC', 'ADC', 'REG', 'LDO', 'PMIC', 'AMP', 'OP'].includes(prefix)) {
    if (pinCount >= 3 || prefix === 'U' || prefix === 'IC') return 'IC';
  }
  if (
    pinCount >= 5 &&
    !['Q', 'D', 'J', 'P', 'SW', 'S', 'K', 'T', 'RN', 'RP', 'CN'].includes(prefix) &&
    IC_KEYWORDS.some((k) => comb.includes(k)) &&
    !['header', 'socket', 'connector', 'switch', 'button', 'jst', 'molex', 'terminal'].some((k) => comb.includes(k))
  ) {
    return 'IC';
  }
  if (
    pinCount >= 4 &&
    ['qfn', 'qfp', 'bga', 'soic', 'tssop', 'msop', 'ssop', 'dfn', 'wson', 'dip-', 'sot-23-5', 'sot-23-6', 'sot-223', 'to-252', 'to-263', 'lga'].some((k) => comb.includes(k)) &&
    !['J', 'P', 'SW', 'S', 'K', 'T', 'D', 'Q', 'RN', 'RP', 'CN'].includes(prefix)
  ) {
    return 'IC';
  }

  return 'OTHER';
}

function classifyMacroNet(netName: string, degComp: number): number {
  const { isPower, isGnd } = classifyNetPowerGround(netName);
  if (isGnd) return NET_CLASS_IDX.gnd;
  if (isPower) return NET_CLASS_IDX.power;
  const tail = cleanNetName(netName);
  if (tail) {
    if (CLK_RE.test(tail)) return NET_CLASS_IDX.clock;
    if (DIFF_RE.test(tail)) return NET_CLASS_IDX.diff_pair;
    if (RST_RE.test(tail)) return NET_CLASS_IDX.reset;
    if (ANA_RE.test(tail)) return NET_CLASS_IDX.analog;
    if (BUS_RE.test(tail)) return NET_CLASS_IDX.bus;
  }
  if (degComp >= 32) return NET_CLASS_IDX.hi_fanout_unk;
  return NET_CLASS_IDX.signal;
}

/**
 * Convert EasyEDA Pro native `(rotationDeg, isBottom)` (`A_EDA(rot, 2) = R(rot) * M_y`)
 * to the 3-CAD / Paper 7 model canonical pose token `z = k + 4*b` (`A_z = R(k*90°) * M_x^b`).
 * Since `R(rot) * M_y === R(rot + 180°) * M_x`, Bottom layer adds 180° modulo 360°.
 */
export function quantizePoseToken(edaRotationDeg: number, isBottom: boolean): number {
  const canonDeg = isBottom ? edaRotationDeg + 180 : edaRotationDeg;
  const norm = (((Math.round(canonDeg / 90) * 90) % 360) + 360) % 360;
  const k = Math.round(norm / 90) & 3;
  return (isBottom ? 4 : 0) | k;
}

/**
 * Convert a model canonical pose token `z = k + 4*b` (`A_z = R(k*90°) * M_x^b`)
 * back to EasyEDA Pro native rotation degrees (`A_EDA(rot, 2) = R(rot) * M_y`).
 */
export function poseTokenToEdaRotationDeg(poseToken: number): 0 | 90 | 180 | 270 {
  const isBottom = Boolean(poseToken & 4);
  const deg = (((poseToken & 3) * 90 + (isBottom ? 180 : 0)) % 360 + 360) % 360;
  return deg as 0 | 90 | 180 | 270;
}

/**
 * Invert EasyEDA Pro native world offset `(dx, dy)` back to library-local `(lx, ly)` at `(layer=1, rot=0)`.
 * On Bottom (`isBottom = true`): `M_y * R(-edaRotDeg) === M_x * R(-(edaRotDeg + 180°))`.
 */
export function invContinuousPose(dx: number, dy: number, edaRotDeg: number, isBottom: boolean): [number, number] {
  const rad = (-edaRotDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const rx = dx * c - dy * s;
  let ry = dx * s + dy * c;
  if (isBottom) ry = -ry;
  return [rx, ry];
}

function isQuarterTurnRotated(rotDeg: number): boolean {
  const rad = (rotDeg * Math.PI) / 180;
  return Math.abs(Math.sin(rad)) > Math.abs(Math.cos(rad));
}

/**
 * Recover unrotated local footprint (wMm, hMm) and local pad dimensions (sx, sy) from world AABBs (P1-10).
 * Ensures 90°/270° rotated non-square footprints do NOT swap local width/height columns in Xv and Xp.
 */
function computeLocalGeometry(part: Body): {
  wMm: number;
  hMm: number;
  padsLocal: Array<{ lxLib: number; lyLib: number; sx: number; sy: number; isTht: boolean }>;
} {
  const isBottom = part.layer === 2;
  const swapped = isQuarterTurnRotated(part.rotation);
  const worldW = Math.max(0.25, (part.bounds.maxXNm - part.bounds.minXNm) / 1e6);
  const worldH = Math.max(0.25, (part.bounds.maxYNm - part.bounds.minYNm) / 1e6);
  const bodyLocalW = swapped ? worldH : worldW;
  const bodyLocalH = swapped ? worldW : worldH;

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  const padsLocal: Array<{ lxLib: number; lyLib: number; sx: number; sy: number; isTht: boolean }> = [];

  for (const pin of part.pins) {
    const dxMm = (pin.xNm - part.xNm) / 1e6;
    const dyMm = (pin.yNm - part.yNm) / 1e6;
    const [lxLib, lyLib] = invContinuousPose(dxMm, dyMm, part.rotation, isBottom);
    const pw = Math.max(0.15, (pin.bounds.maxXNm - pin.bounds.minXNm) / 1e6);
    const ph = Math.max(0.15, (pin.bounds.maxYNm - pin.bounds.minYNm) / 1e6);
    const sx = swapped ? ph : pw;
    const sy = swapped ? pw : ph;
    padsLocal.push({ lxLib, lyLib, sx, sy, isTht: isThroughHolePad(pin) });
    minX = Math.min(minX, lxLib - 0.5 * sx);
    maxX = Math.max(maxX, lxLib + 0.5 * sx);
    minY = Math.min(minY, lyLib - 0.5 * sy);
    maxY = Math.max(maxY, lyLib + 0.5 * sy);
  }

  let wMm = Math.max(0.25, bodyLocalW);
  let hMm = Math.max(0.25, bodyLocalH);
  if (padsLocal.length > 0 && Number.isFinite(minX) && Number.isFinite(minY)) {
    const padSpanW = Math.max(0.25, maxX - minX);
    const padSpanH = Math.max(0.25, maxY - minY);
    wMm = Math.max(padSpanW, bodyLocalW);
    hMm = Math.max(padSpanH, bodyLocalH);
  }
  return { wMm, hMm, padsLocal };
}

function medianValue(vals: number[]): number {
  if (vals.length === 0) return 0;
  const sorted = vals.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : 0.5 * (sorted[mid - 1] + sorted[mid]);
}

function round6(v: number): number {
  return Math.round(v * 1e6) / 1e6;
}

/**
 * Exact TypeScript port of `extract_macro_dataset.py:partition_modules_topology_only` (P1-09).
 */
function partitionModulesTopologyOnly(
  parts: Body[],
  categories: CompCategory[],
  netCompSets: number[][],
  netClasses: Int32Array,
): { group: number[]; isAnchor: Uint8Array; groupLabels: string[] } {
  const V = parts.length;
  const isAnchor = new Uint8Array(V);
  const anchorIds: number[] = [];
  for (let i = 0; i < V; i++) {
    if (categories[i] === 'IC' || categories[i] === 'CONN' || uniquePinCount(parts[i]) >= 5) {
      isAnchor[i] = 1;
      anchorIds.push(i);
    }
  }

  const adj = new Map<number, Map<number, number>>();
  const addEdge = (u: number, v: number, w: number) => {
    let mu = adj.get(u);
    if (!mu) {
      mu = new Map();
      adj.set(u, mu);
    }
    mu.set(v, (mu.get(v) ?? 0) + w);
  };

  for (let uIdx = 0; uIdx < netCompSets.length; uIdx++) {
    const ncls = netClasses[uIdx];
    if (ncls === NET_CLASS_IDX.gnd) continue;
    const clist = netCompSets[uIdx];
    const deg = clist.length;
    if (deg < 2 || deg > 64) continue;
    let w = 1.0 / Math.max(1, deg - 1);
    if (ncls === NET_CLASS_IDX.power) w *= 0.15;
    for (let a = 0; a < deg; a++) {
      for (let b = a + 1; b < deg; b++) {
        addEdge(clist[a], clist[b], w);
        addEdge(clist[b], clist[a], w);
      }
    }
  }

  const anchorSet = new Set(anchorIds);
  const passiveToAnchor = new Map<number, number>();
  for (let i = 0; i < V; i++) {
    if (anchorSet.has(i)) continue;
    const scores = new Map<number, number>();
    const nbs = adj.get(i);
    if (nbs) {
      for (const [nb, w] of nbs.entries()) {
        if (anchorSet.has(nb)) {
          scores.set(nb, (scores.get(nb) ?? 0) + w);
        } else {
          const nbs2 = adj.get(nb);
          if (nbs2) {
            for (const [nb2, w2] of nbs2.entries()) {
              if (anchorSet.has(nb2)) {
                scores.set(nb2, (scores.get(nb2) ?? 0) + 0.35 * Math.min(w, w2));
              }
            }
          }
        }
      }
    }
    if (scores.size > 0) {
      let bestA = -1;
      let bestScore = -Infinity;
      let bestRef = '';
      for (const [a, sc] of scores.entries()) {
        const rSc = round6(sc);
        const aRef = parts[a].ref;
        if (bestA === -1 || rSc > bestScore || (rSc === bestScore && aRef < bestRef)) {
          bestA = a;
          bestScore = rSc;
          bestRef = aRef;
        }
      }
      if (bestA >= 0) passiveToAnchor.set(i, bestA);
    }
  }

  const rawGroup = new Array<number>(V).fill(-1);
  const rawModAnchorRef = new Map<number, string>();
  if (anchorIds.length > 0) {
    const anchorMod = new Map<number, number>();
    anchorIds.forEach((a, idx) => anchorMod.set(a, idx));

    if (anchorIds.length > 24) {
      const parent = new Map<number, number>();
      for (const a of anchorIds) parent.set(a, a);
      const find = (x: number): number => {
        let cur = x;
        while (parent.get(cur)! !== cur) {
          parent.set(cur, parent.get(parent.get(cur)!)!);
          cur = parent.get(cur)!;
        }
        return cur;
      };
      const pairs: Array<{ w: number; a: number; b: number }> = [];
      for (const a of anchorIds) {
        for (const [b, w] of adj.get(a)?.entries() ?? []) {
          if (anchorSet.has(b) && a < b) pairs.push({ w, a, b });
        }
      }
      pairs.sort((p1, p2) => p2.w - p1.w || p1.a - p2.a || p1.b - p2.b);
      let numM = anchorIds.length;
      for (const { a, b } of pairs) {
        if (numM <= 24) break;
        const ra = find(a);
        const rb = find(b);
        if (ra !== rb) {
          if (ra < rb) parent.set(rb, ra);
          else parent.set(ra, rb);
          numM -= 1;
        }
      }
      const roots = Array.from(new Set(anchorIds.map(find))).sort((x, y) => x - y);
      const r2m = new Map<number, number>();
      roots.forEach((r, idx) => r2m.set(r, idx));
      for (const a of anchorIds) anchorMod.set(a, r2m.get(find(a))!);
    }

    for (const [a, mid] of anchorMod.entries()) {
      rawGroup[a] = mid;
      if (!rawModAnchorRef.has(mid)) rawModAnchorRef.set(mid, parts[a].ref);
    }
    for (const [p, a] of passiveToAnchor.entries()) {
      rawGroup[p] = anchorMod.get(a)!;
    }

    let nextM = Math.max(...anchorMod.values()) + 1;
    for (let i = 0; i < V; i++) {
      if (rawGroup[i] !== -1) continue;
      const queue = [i];
      rawGroup[i] = nextM;
      while (queue.length > 0) {
        const u = queue.shift()!;
        for (const v of adj.get(u)?.keys() ?? []) {
          if (rawGroup[v] === -1) {
            rawGroup[v] = nextM;
            queue.push(v);
          }
        }
      }
      nextM += 1;
    }
  } else {
    let nextM = 0;
    for (let i = 0; i < V; i++) {
      if (rawGroup[i] !== -1) continue;
      const queue = [i];
      rawGroup[i] = nextM;
      while (queue.length > 0) {
        const u = queue.shift()!;
        for (const v of adj.get(u)?.keys() ?? []) {
          if (rawGroup[v] === -1) {
            rawGroup[v] = nextM;
            queue.push(v);
          }
        }
      }
      nextM += 1;
    }
  }

  const uniq = Array.from(new Set(rawGroup)).sort((a, b) => a - b);
  const remap = new Map<number, number>();
  const groupLabels: string[] = [];
  uniq.forEach((oldId, idx) => {
    remap.set(oldId, idx);
    const ancRef = rawModAnchorRef.get(oldId);
    groupLabels.push(ancRef ? `mod_${ancRef.toLowerCase()}` : `mod_cluster_${idx}`);
  });
  const group = rawGroup.map((g) => remap.get(g)!);
  return { group, isAnchor, groupLabels };
}

/** Exact port of `_tarjan_scc_longest_depth` from `extract_macro_dataset.py:1063-1143`. */
function tarjanSccLongestDepth(
  nNodes: number,
  adjDir: Array<Set<number>>,
): { nodeDepth: Float32Array; inDirCnt: Float32Array; outDirCnt: Float32Array } {
  let indexCounter = 0;
  const indices = new Int32Array(nNodes).fill(-1);
  const lowlink = new Int32Array(nNodes).fill(0);
  const onStack = new Uint8Array(nNodes);
  const stack: number[] = [];
  const compId = new Int32Array(nNodes).fill(-1);
  let sccCount = 0;

  for (let start = 0; start < nNodes; start++) {
    if (indices[start] !== -1) continue;
    const callStack: Array<{ v: number; neighbors: number[]; idx: number }> = [
      { v: start, neighbors: Array.from(adjDir[start]).sort((a, b) => a - b), idx: 0 },
    ];
    indices[start] = lowlink[start] = indexCounter++;
    stack.push(start);
    onStack[start] = 1;

    while (callStack.length > 0) {
      const top = callStack[callStack.length - 1];
      const v = top.v;
      if (top.idx < top.neighbors.length) {
        const w = top.neighbors[top.idx++];
        if (indices[w] === -1) {
          indices[w] = lowlink[w] = indexCounter++;
          stack.push(w);
          onStack[w] = 1;
          callStack.push({ v: w, neighbors: Array.from(adjDir[w]).sort((a, b) => a - b), idx: 0 });
        } else if (onStack[w]) {
          if (indices[w] < lowlink[v]) lowlink[v] = indices[w];
        }
      } else {
        callStack.pop();
        if (callStack.length > 0) {
          const parent = callStack[callStack.length - 1].v;
          if (lowlink[v] < lowlink[parent]) lowlink[parent] = lowlink[v];
        }
        if (lowlink[v] === indices[v]) {
          while (true) {
            const w = stack.pop()!;
            onStack[w] = 0;
            compId[w] = sccCount;
            if (w === v) break;
          }
          sccCount += 1;
        }
      }
    }
  }

  const dagAdj: Array<Set<number>> = Array.from({ length: sccCount }, () => new Set<number>());
  const indeg = new Int32Array(sccCount);
  const inDirCnt = new Float32Array(nNodes);
  const outDirCnt = new Float32Array(nNodes);
  for (let u = 0; u < nNodes; u++) {
    for (const v of adjDir[u]) {
      outDirCnt[u] += 1.0;
      inDirCnt[v] += 1.0;
      const cu = compId[u];
      const cv = compId[v];
      if (cu !== cv && !dagAdj[cu].has(cv)) {
        dagAdj[cu].add(cv);
        indeg[cv] += 1;
      }
    }
  }

  const queue: number[] = [];
  for (let c = 0; c < sccCount; c++) {
    if (indeg[c] === 0) queue.push(c);
  }
  const sccDepth = new Int32Array(sccCount);
  while (queue.length > 0) {
    const c = queue.shift()!;
    for (const nxt of dagAdj[c]) {
      if (sccDepth[c] + 1 > sccDepth[nxt]) sccDepth[nxt] = sccDepth[c] + 1;
      indeg[nxt] -= 1;
      if (indeg[nxt] === 0) queue.push(nxt);
    }
  }

  let maxD = 0;
  for (let c = 0; c < sccCount; c++) {
    if (sccDepth[c] > maxD) maxD = sccDepth[c];
  }
  const nodeDepth = new Float32Array(nNodes);
  if (maxD > 0) {
    for (let u = 0; u < nNodes; u++) {
      if (inDirCnt[u] > 0 || outDirCnt[u] > 0) {
        nodeDepth[u] = sccDepth[compId[u]] / maxD;
      }
    }
  }
  return { nodeDepth, inDirCnt, outDirCnt };
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function polygonAreaMm2(poly: ReadonlyArray<PointNm>): number {
  if (poly.length < 3) return 0;
  let sum = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    sum += (a.xNm / 1e6) * (b.yNm / 1e6) - (b.xNm / 1e6) * (a.yNm / 1e6);
  }
  return Math.abs(sum) * 0.5;
}

/** The low-level feature extractor preserves caller indices. Production and replay
 * share this canonical order so graph reductions never depend on editor IDs. */
export function buildOrderedMacroInputs(scene: Scene, opts: MacroFloorplanAdvisorOptions = {}) {
  const cmp = (a:string,b:string) => a < b ? -1 : a > b ? 1 : 0;
  const parts = scene.parts.map(p => ({...p, pins:[...p.pins].sort((a,b) =>
    cmp(a.number,b.number) || cmp(a.net ?? '',b.net ?? '') || a.xNm-b.xNm || a.yNm-b.yNm || cmp(a.id,b.id))}));
  parts.sort((a,b) => cmp(normalizeRef(a.ref),normalizeRef(b.ref)) || cmp(a.id,b.id));
  return buildMacroInputsFromScene({...scene,parts},opts);
}

/**
 * Build the exact 28-tensor ONNX input pack for `BoardFlow-HG v2.1 Compact` from a PCB `Scene`.
 * Returns `null` when the board has fewer than 2 components or 0 active connected pads.
 */
export function buildMacroInputsFromScene(
  scene: Scene,
  opts: MacroFloorplanAdvisorOptions = {},
): BuiltMacroInputs | null {
  const activeParts = scene.parts.filter((p) => p.addIntoBom !== false);
  const V = activeParts.length;
  if (V < 2) return null;

  const boardMm: RegionBoxMm = {
    minXMm: scene.board.minXNm / 1e6,
    minYMm: scene.board.minYNm / 1e6,
    maxXMm: scene.board.maxXNm / 1e6,
    maxYMm: scene.board.maxYNm / 1e6,
  };
  if (!isValidRegionBox(boardMm)) return null;
  const W = Math.max(1.0, boardMm.maxXMm - boardMm.minXMm);
  const H = Math.max(1.0, boardMm.maxYMm - boardMm.minYMm);
  const D = Math.max(1.0, Math.hypot(W, H));
  const cx = 0.5 * (boardMm.minXMm + boardMm.maxXMm);
  const cy = 0.5 * (boardMm.minYMm + boardMm.maxYMm);

  const categories: CompCategory[] = activeParts.map(classifyComponentCategory);
  const compHasThtOrEdgeConn: boolean[] = activeParts.map(
    (p) => p.pins.some((pin) => isThroughHolePad(pin) || pin.layer === 3) || isBoardEdgeOverhangPart(p),
  );
  const localGeoms = activeParts.map(computeLocalGeometry);
  const compSizesMm: Array<{ w: number; h: number }> = localGeoms.map((g) => ({ w: g.wMm, h: g.hMm }));
  const compOriginalPosMm = activeParts.map((p) => {
    const isBottom = p.layer === 2;
    const poseToken = quantizePoseToken(p.rotation, isBottom);
    const rotationDeg = poseTokenToEdaRotationDeg(poseToken);
    return {
      xMm: round3(p.xNm / 1e6),
      yMm: round3(p.yNm / 1e6),
      rotationDeg,
      isBottom,
      poseToken,
    };
  });

  // Collect active nets BEFORE grouping so topology-only partitioning aligns 1:1 with training (P1-09)
  const netToPads = new Map<string, Array<{ ci: number; pinIdx: number }>>();
  for (let ci = 0; ci < V; ci++) {
    const part = activeParts[ci];
    for (let pi = 0; pi < part.pins.length; pi++) {
      const net = part.pins[pi].net?.trim();
      if (!net) continue;
      let list = netToPads.get(net);
      if (!list) {
        list = [];
        netToPads.set(net, list);
      }
      list.push({ ci, pinIdx: pi });
    }
  }
  const activeNetNames = Array.from(netToPads.keys()).filter((n) => (netToPads.get(n)?.length ?? 0) >= 2);
  const U = activeNetNames.length;
  if (U === 0) return null;

  const netCompSets: number[][] = [];
  const netCompPads: Array<Map<number, string[]>> = [];
  const netClasses = new Int32Array(U);
  const netDegPad = new Float32Array(U);
  const netDegComp = new Float32Array(U);
  for (let u = 0; u < U; u++) {
    const nname = activeNetNames[u];
    const plist = netToPads.get(nname)!;
    const cset = Array.from(new Set(plist.map((x) => x.ci))).sort((a, b) => a - b);
    const cpMap = new Map<number, string[]>();
    for (const { ci, pinIdx } of plist) {
      const arr = cpMap.get(ci) ?? [];
      arr.push(activeParts[ci].pins[pinIdx].number);
      cpMap.set(ci, arr);
    }
    netCompSets.push(cset);
    netCompPads.push(cpMap);
    netClasses[u] = classifyMacroNet(nname, cset.length);
    netDegPad[u] = plist.length;
    netDegComp[u] = cset.length;
  }

  // Training-aligned topology-only partitioning (P1-09): always computed to obtain `isAnchor` (>= 5 pins) and fallback grouping
  const topoPartition = partitionModulesTopologyOnly(activeParts, categories, netCompSets, netClasses);
  const isAnchor = topoPartition.isAnchor;

  // Use the same checked ownership for both the model's group features and the refiner.
  const claimed = new Map<string, PcbBrief['decoupling_and_peripherals']>();
  for (const p of opts.brief?.decoupling_and_peripherals ?? []) {
    const key = normalizeRef(p.ref);
    const entries = claimed.get(key) ?? [];
    entries.push(p);
    claimed.set(key, entries);
  }
  const index = new Map(activeParts.map((part,i) => [normalizeRef(part.ref),i]));
  const checked = new Map<string,{icIdx:number;uIdx:number;targetPin?:string}>();
  for (const [ref, entries] of claimed) {
    const [p] = entries;
    if (entries.length !== 1 || !p.verified || p.dnp || p.role !== 'decoupling') continue;
    const capIdx = index.get(ref), icIdx = index.get(normalizeRef(p.target_ic));
    const netClean = p.net?.trim() ?? '';
    const pinClean = p.target_pin?.trim() || undefined;
    const retClean = p.return_net?.trim() || undefined;
    const uIdx = activeNetNames.indexOf(netClean);
    if (capIdx === undefined || icIdx === undefined || capIdx === icIdx || categories[capIdx] !== 'C' ||
        uIdx < 0 || netClasses[uIdx] === NET_CLASS_IDX.gnd || !netCompPads[uIdx].has(capIdx)) continue;
    const pads = netCompPads[uIdx].get(icIdx);
    if (!pads?.length || (pinClean && !pads.includes(pinClean))) continue;
    if (retClean && !activeParts[capIdx].pins.some(k => k.net?.trim() === retClean)) continue;
    checked.set(ref,{icIdx,uIdx,targetPin:pinClean});
  }

  // Resolve module membership from explicit moduleMap -> PcbBrief -> training topology-only grouping (P1-09)
  const refToMod = new Map<string, string>();
  const moduleLabels: Record<string, string> = {};
  if (opts.brief?.modules) {
    for (const m of opts.brief.modules) {
      moduleLabels[m.id] = m.name || m.id;
      for (const r of m.anchor_refs) refToMod.set(normalizeRef(r), m.id);
      for (const r of m.refs ?? []) {
        const nr = normalizeRef(r);
        if (!refToMod.has(nr)) refToMod.set(nr, m.id);
      }
    }
    for (const p of opts.brief.decoupling_and_peripherals ?? []) {
      if (p.dnp || !p.verified || (p.role === 'decoupling' && !checked.has(normalizeRef(p.ref)))) continue;
      const targetMod = refToMod.get(normalizeRef(p.target_ic));
      if (targetMod && !refToMod.has(normalizeRef(p.ref))) {
        refToMod.set(normalizeRef(p.ref), targetMod);
      }
    }
  }
  if (opts.moduleMap) {
    for (const [r, modId] of Object.entries(opts.moduleMap)) {
      refToMod.set(normalizeRef(r), modId);
      if (!moduleLabels[modId]) moduleLabels[modId] = modId;
    }
  }

  const moduleIds: string[] = [];
  const modIdToIdx = new Map<string, number>();
  const ensureMod = (id: string, label?: string): number => {
    const existing = modIdToIdx.get(id);
    if (existing !== undefined) return existing;
    const idx = moduleIds.length;
    moduleIds.push(id);
    modIdToIdx.set(id, idx);
    if (!moduleLabels[id]) moduleLabels[id] = label || id;
    return idx;
  };

  const moduleIndexByComp: number[] = new Array(V).fill(0);
  if (refToMod.size === 0) {
    // Pure topology-only mode: exact match to `extract_macro_dataset.py:partition_modules_topology_only`
    for (let i = 0; i < V; i++) {
      const gid = topoPartition.group[i];
      const modId = topoPartition.groupLabels[gid] ?? `mod_${gid}`;
      moduleIndexByComp[i] = ensureMod(modId, modId);
    }
  } else {
    for (let i = 0; i < V; i++) {
      const ref = normalizeRef(activeParts[i].ref);
      const assigned = refToMod.get(ref);
      if (assigned) {
        moduleIndexByComp[i] = ensureMod(assigned);
      } else {
        // Assign unmapped parts via their topology group's already-mapped anchor if available, else topology group label
        const gid = topoPartition.group[i];
        let inheritedMod: string | undefined;
        for (let j = 0; j < V; j++) {
          if (topoPartition.group[j] === gid) {
            const peerMod = refToMod.get(normalizeRef(activeParts[j].ref));
            if (peerMod) {
              inheritedMod = peerMod;
              break;
            }
          }
        }
        const modId = inheritedMod ?? topoPartition.groupLabels[gid] ?? `mod_${gid}`;
        moduleIndexByComp[i] = ensureMod(modId, modId);
      }
    }
  }

  const K = Math.max(1, moduleIds.length);
  const modSizes = new Array<number>(K).fill(0);
  for (const m of moduleIndexByComp) modSizes[m] += 1;

  const netDegMod = new Float32Array(U);
  for (let u = 0; u < U; u++) {
    netDegMod[u] = new Set(netCompSets[u].map((ci) => moduleIndexByComp[ci])).size;
  }

  // Locks (P1-12): separate NON-OVERRIDABLE explicit fixed constraints from training-aligned auto edge/mounting locks!
  // Crucially, freshly SCH->PCB converted parts sitting OUTSIDE the board outline are unplaced parts,
  // NOT valid hard locks — ignore out-of-board locks cleanly and report them so Macro places them inside the board.
  const extraLocked = new Set((opts.lockedRefs ?? []).map(normalizeRef));
  const explicitLockedFlags: boolean[] = new Array(V).fill(false);
  const autoLockedFlags: boolean[] = new Array(V).fill(false);
  const ignoredOutOfBoardLocks: string[] = [];
  const inwardN: Array<[number, number]> = Array.from({ length: V }, () => [0, 0] as [number, number]);
  const edgeThresh = Math.max(4.5, 0.12 * Math.min(W, H));
  const autoCandidates: Array<{ priority: number; negArea: number; idx: number; nx: number; ny: number }> = [];

  const boardPoly = scene.boardPolygon && scene.boardPolygon.length >= 3 ? scene.boardPolygon : undefined;
  const boardHoles = scene.boardHoles ?? [];
  const isPointInsideBoardShape = (xNm: number, yNm: number): boolean => {
    if (boardPoly) {
      const pt = { xNm: Math.round(xNm), yNm: Math.round(yNm) };
      if (!pointInOrOnPolygonNm(pt, boardPoly)) return false;
      if (boardHoles.some((h) => h.length >= 3 && pointStrictlyInsidePolygonNm(pt, h))) return false;
      return true;
    }
    return (
      xNm >= scene.board.minXNm &&
      xNm <= scene.board.maxXNm &&
      yNm >= scene.board.minYNm &&
      yNm <= scene.board.maxYNm
    );
  };
  const partEngagesBoard = (p: Body): boolean => {
    if (isPointInsideBoardShape(p.xNm, p.yNm)) return true;
    // Edge-overhanging connectors (USB-C / SMA / RJ45): keep locked if any pad sits inside board OR
    // footprint bounds overlap board interior by >= 0.5 mm in both axes (never locks unplaced off-board parts)
    if (p.pins.some((pin) => isPointInsideBoardShape(pin.xNm, pin.yNm))) return true;
    const ovMinX = Math.max(scene.board.minXNm, p.bounds.minXNm);
    const ovMaxX = Math.min(scene.board.maxXNm, p.bounds.maxXNm);
    const ovMinY = Math.max(scene.board.minYNm, p.bounds.minYNm);
    const ovMaxY = Math.min(scene.board.maxYNm, p.bounds.maxYNm);
    if (ovMaxX - ovMinX >= 500_000 && ovMaxY - ovMinY >= 500_000) {
      return isPointInsideBoardShape(0.5 * (ovMinX + ovMaxX), 0.5 * (ovMinY + ovMaxY));
    }
    return false;
  };

  for (let i = 0; i < V; i++) {
    const p = activeParts[i];
    const sz = compSizesMm[i];
    const pxMm = p.xNm / 1e6;
    const pyMm = p.yNm / 1e6;
    const insideBoard = partEngagesBoard(p);
    const dL = Math.abs(pxMm - boardMm.minXMm);
    const dR = Math.abs(boardMm.maxXMm - pxMm);
    const dB = Math.abs(pyMm - boardMm.minYMm);
    const dT = Math.abs(boardMm.maxYMm - pyMm);
    const minEdge = Math.min(dL, dR, dB, dT);
    const nx = minEdge === dL ? 1.0 : minEdge === dR ? -1.0 : 0.0;
    const ny = minEdge === dL || minEdge === dR ? 0.0 : minEdge === dB ? 1.0 : -1.0;

    const isExplicit = Boolean(p.fixed || extraLocked.has(normalizeRef(p.ref)));
    if (isExplicit) {
      if (insideBoard) {
        explicitLockedFlags[i] = true;
        inwardN[i] = [nx, ny];
      } else {
        ignoredOutOfBoardLocks.push(p.ref);
      }
      continue;
    }

    if (!insideBoard) continue;
    const isMounting = MOUNT_RE.test(normalizeRef(p.ref)) || (p.name ?? '').toLowerCase().includes('mountinghole');
    const isEdgeNear = minEdge <= edgeThresh + 0.5 * Math.max(sz.w, sz.h);
    if (isMounting) {
      autoCandidates.push({ priority: 1, negArea: -(sz.w * sz.h), idx: i, nx, ny });
    } else if (categories[i] === 'CONN' && isEdgeNear) {
      autoCandidates.push({ priority: 2, negArea: -(sz.w * sz.h), idx: i, nx, ny });
    }
  }

  const explicitLockedCount = explicitLockedFlags.filter(Boolean).length;
  const allExplicitlyLocked = explicitLockedCount === V;
  const maxTotalLocksForAuto = Math.max(0, Math.min(Math.floor(0.4 * V), V - 5));
  const autoBudget = Math.max(0, maxTotalLocksForAuto - explicitLockedCount);
  autoCandidates.sort((a, b) => a.priority - b.priority || a.negArea - b.negArea || a.idx - b.idx);
  for (const cand of autoCandidates.slice(0, autoBudget)) {
    autoLockedFlags[cand.idx] = true;
    inwardN[cand.idx] = [cand.nx, cand.ny];
  }

  const lockedFlags: boolean[] = activeParts.map((_, i) => explicitLockedFlags[i] || autoLockedFlags[i]);
  for (let i = 0; i < V; i++) {
    if (!lockedFlags[i]) inwardN[i] = [0, 0];
  }

  const lockMask = new Float32Array(V);
  const qLock = new Float32Array(V * 2);
  const poseLock = new BigInt64Array(V);
  for (let i = 0; i < V; i++) {
    if (lockedFlags[i]) {
      const p = activeParts[i];
      lockMask[i] = 1.0;
      qLock[i * 2] = (p.xNm / 1e6 - cx) / D;
      qLock[i * 2 + 1] = (p.yNm / 1e6 - cy) / D;
      poseLock[i] = BigInt(compOriginalPosMm[i].poseToken);
    }
  }

  // Incident net statistics & domain classification
  const compSigNets = new Int32Array(V);
  const compPwrNets = new Int32Array(V);
  const compGndPads = new Int32Array(V);
  const compTotPads = new Int32Array(V);
  const compAnaHits = new Int32Array(V);
  const compDigHits = new Int32Array(V);
  const netHasLockedNb = new Uint8Array(U);

  for (let u = 0; u < U; u++) {
    const ncls = netClasses[u];
    const cset = netCompSets[u];
    if (cset.some((ci) => lockedFlags[ci])) netHasLockedNb[u] = 1;
    const nname = activeNetNames[u];
    const isAna = ncls === NET_CLASS_IDX.analog || ANA_RE.test(nname);
    const isDig =
      ncls === NET_CLASS_IDX.clock ||
      ncls === NET_CLASS_IDX.diff_pair ||
      ncls === NET_CLASS_IDX.bus ||
      DIG_NOISY_RE.test(nname);
    for (const ci of cset) {
      if (ncls === NET_CLASS_IDX.power) compPwrNets[ci] += 1;
      else if (ncls !== NET_CLASS_IDX.gnd) compSigNets[ci] += 1;
      if (isAna) compAnaHits[ci] += 1;
      if (isDig) compDigHits[ci] += 1;
    }
    const isGnd = ncls === NET_CLASS_IDX.gnd;
    for (const { ci } of netToPads.get(nname)!) {
      compTotPads[ci] += 1;
      if (isGnd) compGndPads[ci] += 1;
    }
  }

  // Build Xv [V, 32] (P1-09 / P1-10 / P1-12 aligned)
  const Xv = new Float32Array(V * 32);
  for (let i = 0; i < V; i++) {
    const p = activeParts[i];
    const cat = categories[i];
    const hasTht = localGeoms[i].padsLocal.some((pad) => pad.isTht);
    const sz = compSizesMm[i];
    const pinCnt = uniquePinCount(p);
    const base = i * 32;
    Xv[base + COMP_CAT_TO_IDX[cat]] = 1.0;
    Xv[base + 9] = isAnchor[i];
    Xv[base + 10] = Math.log1p(sz.w) / 4.0;
    Xv[base + 11] = Math.log1p(sz.h) / 4.0;
    Xv[base + 12] = sz.w / D;
    Xv[base + 13] = sz.h / D;
    Xv[base + 14] = Math.log1p(sz.w * sz.h) / 6.0;
    Xv[base + 15] = Math.log1p(pinCnt) / 5.0;
    Xv[base + 16] = hasTht ? 1.0 : 0.0;
    Xv[base + 17] = hasTht && cat === 'CONN' ? 0.0 : 1.0;
    if (lockedFlags[i]) {
      const rad = (p.rotation * Math.PI) / 180;
      Xv[base + 18] = 1.0;
      Xv[base + 19] = qLock[i * 2];
      Xv[base + 20] = qLock[i * 2 + 1];
      Xv[base + 21] = Math.cos(rad);
      Xv[base + 22] = Math.sin(rad);
      Xv[base + 23] = p.layer === 2 ? 1.0 : 0.0;
      Xv[base + 24] = inwardN[i][0];
      Xv[base + 25] = inwardN[i][1];
    }
    Xv[base + 26] = Math.log1p(compSigNets[i]) / 4.0;
    Xv[base + 27] = Math.log1p(compPwrNets[i]) / 3.0;
    Xv[base + 28] = compGndPads[i] > 0 ? 1.0 : 0.0;
    Xv[base + 29] = compGndPads[i] / Math.max(1, compTotPads[i]);
    Xv[base + 30] = Math.log1p(modSizes[moduleIndexByComp[i]]) / 4.0;
    Xv[base + 31] = compAnaHits[i] > compDigHits[i] ? 1.0 : compDigHits[i] > 0 ? -1.0 : 0.0;
  }

  // Build pad incidence arrays: Xp [P, 16], pad_comp [P], pad_net [P], pad_role [P, 3]
  const padCompArr: number[] = [];
  const padNetArr: number[] = [];
  const xpArr: number[] = [];
  const roleArr: number[] = [];
  const netSrcEst = new Float32Array(U);

  for (let u = 0; u < U; u++) {
    const ncls = netClasses[u];
    const plist = netToPads.get(activeNetNames[u])!;
    for (const { ci, pinIdx } of plist) {
      const p = activeParts[ci];
      const pin = p.pins[pinIdx];
      const padLocal = localGeoms[ci].padsLocal[pinIdx];
      const cat = categories[ci];
      const comb = `${p.name ?? ''} ${p.ref}`.toLowerCase();
      const isReg = cat === 'IC' && REG_KW.some((kw) => comb.includes(kw));

      let piS = 0.1;
      let piK = 0.3;
      let piU = 0.6;
      if (ncls === NET_CLASS_IDX.power) {
        if (isReg || cat === 'CONN') {
          piS = 0.65; piK = 0.15; piU = 0.2;
          netSrcEst[u] += 0.65;
        } else if (cat === 'IC' || cat === 'C' || cat === 'R' || cat === 'L' || cat === 'FB') {
          piS = 0.05; piK = 0.8; piU = 0.15;
        } else {
          piS = 0.1; piK = 0.4; piU = 0.5;
        }
      } else if (ncls === NET_CLASS_IDX.clock) {
        if (cat === 'XTAL') {
          piS = 0.85; piK = 0.05; piU = 0.1;
          netSrcEst[u] += 0.85;
        } else {
          piS = 0.15; piK = 0.6; piU = 0.25;
        }
      } else if (ncls === NET_CLASS_IDX.gnd) {
        piS = 0.0; piK = 0.0; piU = 1.0;
      } else if ((cat === 'IC' || cat === 'CONN') && netDegComp[u] >= 2) {
        piS = 0.35; piK = 0.35; piU = 0.3;
      }

      const sz = compSizesMm[ci];
      const cdiag = Math.max(1.0, Math.hypot(sz.w, sz.h));
      const { lxLib, lyLib, sx: padSx, sy: padSy, isTht: padTht } = padLocal;
      const plen = Math.hypot(lxLib, lyLib);
      const pnx = plen > 1e-4 ? lxLib / plen : 0.0;
      const pny = plen > 1e-4 ? lyLib / plen : 0.0;
      const isTht = padTht ? 1.0 : 0.0;
      const isLk = lockedFlags[ci] ? 1.0 : 0.0;
      const qlx = lockedFlags[ci] ? (pin.xNm / 1e6 - cx) / D : 0.0;
      const qly = lockedFlags[ci] ? (pin.yNm / 1e6 - cy) / D : 0.0;

      padCompArr.push(ci);
      padNetArr.push(u);
      roleArr.push(piS, piK, piU);
      xpArr.push(
        lxLib / cdiag, lyLib / cdiag, lxLib / D, lyLib / D,
        pnx, pny, Math.log1p(padSx) / 3.0, Math.log1p(padSy) / 3.0,
        piS, piK, piU, piS + piK, isTht, isLk, qlx, qly,
      );
    }
  }

  const P = padCompArr.length;
  if (P === 0) return null;

  // Build Xu [U, 16]
  const Xu = new Float32Array(U * 16);
  const netType64 = new BigInt64Array(U);
  for (let u = 0; u < U; u++) {
    const ncls = netClasses[u];
    netType64[u] = BigInt(ncls);
    const base = u * 16;
    Xu[base + ncls] = 1.0;
    Xu[base + 9] = NET_PRIO_MAP[ncls] ?? 0.5;
    Xu[base + 10] = Math.log1p(netDegPad[u]) / 6.0;
    Xu[base + 11] = Math.log1p(netDegComp[u]) / 6.0;
    Xu[base + 12] = Math.log1p(netDegMod[u]) / 5.0;
    Xu[base + 13] = Math.log1p(netSrcEst[u]) / 3.0;
    Xu[base + 14] = (ncls === 1 || ncls === 3) && netSrcEst[u] > 0.5 ? 1.0 : 0.25;
    Xu[base + 15] = netHasLockedNb[u];
  }

  // Build board condition b [1, 72] (P1-10: real 8x8 polygon occupancy grid + ALL active copper layers!)
  const grid8 = rasterizeBoardOccupancyGrid(scene.board, scene.boardPolygon, scene.boardHoles, 8);
  const bVec = new Float32Array(72);
  for (let i = 0; i < 64; i++) bVec[i] = grid8[i];
  const availAreaMm2 = Math.max(1.0, scene.boardAreaMm2 ?? W * H);
  const compAreaSum = compSizesMm.reduce((acc, s) => acc + s.w * s.h, 0);
  const copperLayers = Math.max(2, scene.copperLayers?.length ?? 2);
  const lockedCount = lockedFlags.filter(Boolean).length;
  bVec[64] = W / D;
  bVec[65] = H / D;
  bVec[66] = Math.log(Math.max(D, 1.0)) / 6.0;
  bVec[67] = Math.log1p(V) / 6.0;
  bVec[68] = Math.min(2.0, compAreaSum / availAreaMm2);
  bVec[69] = Math.max(0.05, Math.min(1.0, availAreaMm2 / Math.max(1.0, W * H)));
  bVec[70] = lockedCount / V;
  bVec[71] = copperLayers / 8.0;

  // Deterministic hierarchical CSR indices matching `build_hier_indices` in `model_boardflow_hg.py`
  const strideNc = V + 1;
  const ncKeySet = new Set<number>();
  const padNcKeys = new Array<number>(P);
  for (let p = 0; p < P; p++) {
    const key = padNetArr[p] * strideNc + padCompArr[p];
    padNcKeys[p] = key;
    ncKeySet.add(key);
  }
  const uniqNc = Array.from(ncKeySet).sort((a, b) => a - b);
  const ncKeyToIdx = new Map<number, number>();
  uniqNc.forEach((k, idx) => ncKeyToIdx.set(k, idx));

  const M_nc = uniqNc.length;
  const padToNc = new BigInt64Array(P);
  for (let p = 0; p < P; p++) padToNc[p] = BigInt(ncKeyToIdx.get(padNcKeys[p])!);

  const ncNet = new BigInt64Array(M_nc);
  const ncComp = new BigInt64Array(M_nc);
  const strideNm = K + 1;
  const nmKeySet = new Set<number>();
  const ncNmKeys = new Array<number>(M_nc);
  for (let m = 0; m < M_nc; m++) {
    const key = uniqNc[m];
    const u = Math.floor(key / strideNc);
    const ci = key % strideNc;
    ncNet[m] = BigInt(u);
    ncComp[m] = BigInt(ci);
    const nmKey = u * strideNm + moduleIndexByComp[ci];
    ncNmKeys[m] = nmKey;
    nmKeySet.add(nmKey);
  }
  const uniqNm = Array.from(nmKeySet).sort((a, b) => a - b);
  const nmKeyToIdx = new Map<number, number>();
  uniqNm.forEach((k, idx) => nmKeyToIdx.set(k, idx));

  const M_nm = uniqNm.length;
  const ncToNm = new BigInt64Array(M_nc);
  const nmNet = new BigInt64Array(M_nm);
  for (let m = 0; m < M_nm; m++) nmNet[m] = BigInt(Math.floor(uniqNm[m] / strideNm));
  const nmCompCnt = new Float32Array(M_nm);
  for (let m = 0; m < M_nc; m++) {
    const nmIdx = nmKeyToIdx.get(ncNmKeys[m])!;
    ncToNm[m] = BigInt(nmIdx);
    nmCompCnt[nmIdx] += 1.0;
  }
  const ncSameModCnt = new Float32Array(M_nc);
  for (let m = 0; m < M_nc; m++) ncSameModCnt[m] = nmCompCnt[Number(ncToNm[m])];

  // Optional schematic weak relations (P1-11: exact port of `extract_macro_dataset.py:1170-1410`)
  const Xs = new Float32Array(V * 12);
  const schValid = new Float32Array(V);
  const schQ = new Float32Array(V);
  const schSrc: number[] = [];
  const schDst: number[] = [];
  const schAttr: number[] = [];
  let hasSch = false;
  let schMatchRatio = 0.0;

  if (opts.schematicCoords) {
    interface MatchedSchItem {
      ci: number;
      x: number;
      y: number;
      w: number;
      h: number;
      sheet: string;
      paperDiag?: number;
      pinEtypes: Record<string, string>;
    }
    const normSchMap = new Map<string, MacroSchematicHint[]>();
    for (const [k, v] of Object.entries(opts.schematicCoords)) {
      const nk = normalizeRef(k);
      if (!nk || !v) continue;
      const arr = Array.isArray(v) ? v : [v];
      const existing = normSchMap.get(nk) ?? [];
      for (const h of arr) {
        if (h && Number.isFinite(h.x) && Number.isFinite(h.y)) existing.push(h);
      }
      if (existing.length > 0) normSchMap.set(nk, existing);
    }

    const matchedByComp = new Map<number, MatchedSchItem[]>();
    for (let i = 0; i < V; i++) {
      const ref = activeParts[i].ref;
      const rawEntry = opts.schematicCoords[ref];
      const hints: MacroSchematicHint[] = rawEntry
        ? Array.isArray(rawEntry)
          ? rawEntry
          : [rawEntry]
        : (normSchMap.get(normalizeRef(ref)) ?? []);
      const validItems: MatchedSchItem[] = [];
      for (const hint of hints) {
        if (!hint || !Number.isFinite(hint.x) || !Number.isFinite(hint.y)) continue;
        let paperDiag: number | undefined;
        if (typeof hint.sheetDiagMm === 'number' && Number.isFinite(hint.sheetDiagMm) && hint.sheetDiagMm >= 50) {
          paperDiag = hint.sheetDiagMm;
        } else if (
          typeof hint.sheetWidthMm === 'number' &&
          typeof hint.sheetHeightMm === 'number' &&
          Number.isFinite(hint.sheetWidthMm) &&
          Number.isFinite(hint.sheetHeightMm) &&
          hint.sheetWidthMm > 0 &&
          hint.sheetHeightMm > 0
        ) {
          paperDiag = Math.hypot(hint.sheetWidthMm, hint.sheetHeightMm);
        } else if (typeof hint.paperSize === 'string' && hint.paperSize.trim()) {
          const dims = PAPER_DIMS_MM[hint.paperSize.trim().toLowerCase()];
          if (dims) paperDiag = Math.hypot(dims[0], dims[1]);
        }
        validItems.push({
          ci: i,
          x: hint.x,
          y: hint.y,
          w: typeof hint.w === 'number' && Number.isFinite(hint.w) && hint.w > 0 ? hint.w : 5.08,
          h: typeof hint.h === 'number' && Number.isFinite(hint.h) && hint.h > 0 ? hint.h : 5.08,
          sheet: hint.sheetId?.trim() || 'sheet0',
          paperDiag,
          pinEtypes: hint.pinEtypes ? { ...hint.pinEtypes } : {},
        });
      }
      if (validItems.length > 0) matchedByComp.set(i, validItems);
    }

    const matchRatio = matchedByComp.size / Math.max(1, V);
    if (matchedByComp.size >= 4 && matchRatio >= 0.45) {
      const bySheet = new Map<string, MatchedSchItem[]>();
      const compPrimarySheet = new Map<number, string>();
      for (const [ci, list] of matchedByComp.entries()) {
        compPrimarySheet.set(ci, list[0].sheet);
        for (const item of list) {
          const arr = bySheet.get(item.sheet) ?? [];
          arr.push(item);
          bySheet.set(item.sheet, arr);
        }
      }

      const nearPairs = new Map<string, number>(); // `${u}:${v}` -> w_near
      const compXyAcc = new Map<number, [number, number, number, number, number]>();
      const compNearDist = new Map<number, number[]>();
      let anySheetOk = false;

      for (const items of bySheet.values()) {
        items.sort((a, b) => a.ci - b.ci);
        const xs = items.map((it) => it.x);
        const ys = items.map((it) => it.y);
        const span =
          items.length >= 2
            ? Math.hypot(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys))
            : 0.0;
        const explicitDiag = items.find((it) => it.paperDiag !== undefined)?.paperDiag;
        const diag = explicitDiag !== undefined && explicitDiag >= 50 ? explicitDiag : Math.max(250.0, span);

        if (items.length < 2) {
          const it = items[0];
          if (!compXyAcc.has(it.ci)) {
            compXyAcc.set(it.ci, [0.0, 0.0, clamp(it.w / diag, 0.0, 1.0), clamp(it.h / diag, 0.0, 1.0), 0.0]);
          }
          continue;
        }

        const medX = medianValue(xs);
        const medY = medianValue(ys);
        const kNb = Math.min(6, items.length - 1);
        const nbRecords: Array<Array<{ ci: number; cj: number; d: number }>> = [];
        const nzDists: number[] = [];

        for (let r = 0; r < items.length; r++) {
          const dists: Array<{ col: number; cj: number; d: number }> = [];
          for (let c = 0; c < items.length; c++) {
            if (r === c) continue;
            dists.push({
              col: c,
              cj: items[c].ci,
              d: Math.hypot(items[r].x - items[c].x, items[r].y - items[c].y),
            });
          }
          dists.sort((a, b) => a.d - b.d || a.cj - b.cj);
          const topK = dists.slice(0, kNb).map((nb) => ({ ci: items[r].ci, cj: nb.cj, d: nb.d }));
          nbRecords.push(topK);
          for (const nb of topK) {
            if (nb.d > 1e-3) nzDists.push(nb.d);
          }
        }

        const sigma = nzDists.length > 0 ? medianValue(nzDists) : 0.0;
        const sheetOk = sigma > 1e-3;
        if (sheetOk) anySheetOk = true;

        for (let r = 0; r < items.length; r++) {
          const it = items[r];
          const nx = clamp((it.x - medX) / Math.max(diag, 1.0), -2.0, 2.0);
          const ny = clamp((it.y - medY) / Math.max(diag, 1.0), -2.0, 2.0);
          const bw = clamp(it.w / diag, 0.0, 1.0);
          const bh = clamp(it.h / diag, 0.0, 1.0);
          compXyAcc.set(it.ci, [nx, ny, bw, bh, sheetOk ? 1.0 : 0.0]);
          if (sheetOk) {
            for (const nb of nbRecords[r]) {
              const ndList = compNearDist.get(it.ci) ?? [];
              ndList.push(nb.d / Math.max(diag, 1.0));
              compNearDist.set(it.ci, ndList);
              const wNear = Math.exp(-(nb.d * nb.d) / (2.0 * sigma * sigma));
              for (const [a, b] of [
                [it.ci, nb.cj],
                [nb.cj, it.ci],
              ]) {
                const key = `${a}:${b}`;
                if (wNear > (nearPairs.get(key) ?? 0.0)) nearPairs.set(key, wNear);
              }
            }
          }
        }
      }

      // 2. Non-public-net clustering (2-round max-weight label propagation)
      const lpAdj = new Map<number, Map<number, number>>();
      const addLpEdge = (u: number, v: number, w: number) => {
        let mu = lpAdj.get(u);
        if (!mu) {
          mu = new Map();
          lpAdj.set(u, mu);
        }
        mu.set(v, (mu.get(v) ?? 0) + w);
      };
      const crossSheetSigPairs = new Set<string>();

      for (let uIdx = 0; uIdx < U; uIdx++) {
        const ncls = netClasses[uIdx];
        if (ncls === NET_CLASS_IDX.gnd) continue;
        const clist = netCompSets[uIdx];
        const deg = clist.length;
        if (deg < 2) continue;
        if (ncls === NET_CLASS_IDX.power && deg > 8) continue;
        if (deg > 24) continue;
        let wNet = 1.0 / Math.max(1, deg - 1);
        if (ncls === NET_CLASS_IDX.power) wNet *= 0.25;
        for (let ia = 0; ia < deg; ia++) {
          const u = clist[ia];
          if (!matchedByComp.has(u)) continue;
          for (let ib = ia + 1; ib < deg; ib++) {
            const v = clist[ib];
            if (!matchedByComp.has(v)) continue;
            addLpEdge(u, v, wNet);
            addLpEdge(v, u, wNet);
            if (compPrimarySheet.get(u) !== compPrimarySheet.get(v)) {
              crossSheetSigPairs.add(`${u}:${v}`);
              crossSheetSigPairs.add(`${v}:${u}`);
            }
          }
        }
      }

      for (const [key, wNear] of nearPairs.entries()) {
        const [uStr, vStr] = key.split(':');
        addLpEdge(Number(uStr), Number(vStr), 0.25 * wNear);
      }

      const labels = new Int32Array(V);
      for (let i = 0; i < V; i++) labels[i] = i;
      const sortedMatchedIds = Array.from(matchedByComp.keys()).sort((a, b) => a - b);
      for (let round = 0; round < 2; round++) {
        const nextLabels = Int32Array.from(labels);
        for (const u of sortedMatchedIds) {
          const nbs = lpAdj.get(u);
          if (!nbs || nbs.size === 0) continue;
          const scoreByLbl = new Map<number, number>();
          scoreByLbl.set(labels[u], 0.35);
          for (const [v, wBase] of nbs.entries()) {
            const w = compPrimarySheet.get(u) === compPrimarySheet.get(v) ? wBase + 0.1 : wBase;
            scoreByLbl.set(labels[v], (scoreByLbl.get(labels[v]) ?? 0) + w);
          }
          let bestLbl = labels[u];
          let bestSc = -Infinity;
          for (const [lb, sc] of scoreByLbl.entries()) {
            const rSc = round6(sc);
            if (rSc > bestSc || (rSc === bestSc && lb < bestLbl)) {
              bestSc = rSc;
              bestLbl = lb;
            }
          }
          nextLabels[u] = bestLbl;
        }
        labels.set(nextLabels);
      }

      const clusterSizes = new Map<number, number>();
      for (const ci of sortedMatchedIds) {
        const lb = labels[ci];
        clusterSizes.set(lb, (clusterSizes.get(lb) ?? 0) + 1);
      }

      // 3. Trusted DAG flow depth from schematic pin electrical types
      const adjDir: Array<Set<number>> = Array.from({ length: V }, () => new Set<number>());
      const compDirConf = new Float32Array(V);
      let hasDirectedEdge = false;

      const mergedPinEtypes = new Map<number, Record<string, string>>();
      for (const [ci, items] of matchedByComp.entries()) {
        const merged: Record<string, string> = {};
        for (const it of items) {
          for (const [pn, et] of Object.entries(it.pinEtypes)) {
            if (et) merged[pn] = et;
          }
        }
        mergedPinEtypes.set(ci, merged);
        const etVals = Object.values(merged);
        if (etVals.length > 0) {
          const trusted = etVals.filter((et) => SCH_SRC_PIN_TYPES.has(et) || SCH_SNK_PIN_TYPES.has(et)).length;
          compDirConf[ci] = trusted / etVals.length;
        }
      }

      for (let uIdx = 0; uIdx < U; uIdx++) {
        if (netClasses[uIdx] === NET_CLASS_IDX.gnd) continue;
        const cmap = netCompPads[uIdx];
        if (cmap.size < 2 || cmap.size > 128) continue;
        const srcs: number[] = [];
        const snks: number[] = [];
        for (const [ci, pnums] of cmap.entries()) {
          const etypes = mergedPinEtypes.get(ci);
          if (!etypes) continue;
          const isS = pnums.some((pn) => SCH_SRC_PIN_TYPES.has(etypes[pn] ?? ''));
          const isK = pnums.some((pn) => SCH_SNK_PIN_TYPES.has(etypes[pn] ?? ''));
          if (isS && !isK) srcs.push(ci);
          else if (isK && !isS) snks.push(ci);
        }
        if (srcs.length > 0 && snks.length > 0) {
          for (const u of srcs) {
            for (const v of snks) {
              if (u !== v) {
                adjDir[u].add(v);
                hasDirectedEdge = true;
              }
            }
          }
        }
      }

      // Disable has_sch when schematic data has zero spatial spread AND zero directed/cross-sheet info (P1-11)
      if (anySheetOk || hasDirectedEdge || crossSheetSigPairs.size > 0) {
        hasSch = true;
        schMatchRatio = matchRatio;
        const { nodeDepth, inDirCnt, outDirCnt } = tarjanSccLongestDepth(V, adjDir);
        const logC = Math.max(Math.log1p(Math.max(V, 1)), 1e-4);

        for (const ci of sortedMatchedIds) {
          schValid[ci] = 1.0;
          schQ[ci] = matchRatio;
          const [nx, ny, bw, bh, sOk] = compXyAcc.get(ci) ?? [0, 0, 0, 0, 0];
          const ndList = compNearDist.get(ci) ?? [];
          const meanNd = ndList.length > 0 ? ndList.reduce((s, v) => s + v, 0) / ndList.length : 0.0;
          const b0 = ci * 12;
          Xs[b0 + 0] = nx;
          Xs[b0 + 1] = ny;
          Xs[b0 + 2] = bw;
          Xs[b0 + 3] = bh;
          Xs[b0 + 4] = nodeDepth[ci];
          Xs[b0 + 5] = Math.log1p(inDirCnt[ci]) / 4.0;
          Xs[b0 + 6] = Math.log1p(outDirCnt[ci]) / 4.0;
          Xs[b0 + 7] = Math.log1p(clusterSizes.get(labels[ci]) ?? 1) / logC;
          Xs[b0 + 8] = Math.min(meanNd, 2.0);
          Xs[b0 + 9] = compDirConf[ci];
          Xs[b0 + 10] = sOk;
          Xs[b0 + 11] = matchRatio;
        }

        const edgePairSet = new Set<string>([...nearPairs.keys(), ...crossSheetSigPairs]);
        for (let u = 0; u < V; u++) {
          for (const v of adjDir[u]) {
            edgePairSet.add(`${u}:${v}`);
            edgePairSet.add(`${v}:${u}`);
          }
        }
        for (const [u, nbs] of lpAdj.entries()) {
          for (const v of nbs.keys()) {
            if (labels[u] === labels[v]) {
              edgePairSet.add(`${u}:${v}`);
            }
          }
        }

        const sortedEdges = Array.from(edgePairSet)
          .map((k) => {
            const [uS, vS] = k.split(':');
            return [Number(uS), Number(vS)] as [number, number];
          })
          .sort((a, b) => a[0] - b[0] || a[1] - b[1]);

        for (const [u, v] of sortedEdges) {
          const sameCl = labels[u] === labels[v] ? 1.0 : 0.0;
          const aNear = nearPairs.get(`${u}:${v}`) ?? 0.0;
          const fwd = adjDir[u].has(v) ? 1.0 : 0.0;
          const rev = adjDir[v].has(u) ? 1.0 : 0.0;
          const sameSh = compPrimarySheet.get(u) !== undefined && compPrimarySheet.get(u) === compPrimarySheet.get(v) ? 1.0 : 0.0;
          const econf = matchRatio * (aNear > 0 || fwd > 0 || rev > 0 ? 1.0 : 0.7);
          schSrc.push(u);
          schDst.push(v);
          schAttr.push(sameCl, aNear, fwd, rev, sameSh, econf);
        }
      }
    }
  }

  const E = schSrc.length;
  const schEdgeIndex = new BigInt64Array(2 * E);
  for (let e = 0; e < E; e++) {
    schEdgeIndex[e] = BigInt(schSrc[e]);
    schEdgeIndex[E + e] = BigInt(schDst[e]);
  }
  const schEdgeAttr = new Float32Array(schAttr);
  const hasSchArr = new Float32Array([hasSch ? 1.0 : 0.0]);

  const group64 = BigInt64Array.from(moduleIndexByComp, (m) => BigInt(m));
  const padComp64 = BigInt64Array.from(padCompArr, (c) => BigInt(c));
  const modBoardId = new BigInt64Array(K);
  const nodeBoardId = new BigInt64Array(V);

  const tensors: NeuralInputTensor[] = [
    { name: 'Xv', dtype: 'float32', shape: [V, 32], data: Xv },
    { name: 'Xu', dtype: 'float32', shape: [U, 16], data: Xu },
    { name: 'Xp', dtype: 'float32', shape: [P, 16], data: new Float32Array(xpArr) },
    { name: 'b', dtype: 'float32', shape: [1, 72], data: bVec },
    { name: 'pad_comp', dtype: 'int64', shape: [P], data: padComp64 },
    { name: 'pad_role', dtype: 'float32', shape: [P, 3], data: new Float32Array(roleArr) },
    { name: 'pad_to_nc', dtype: 'int64', shape: [P], data: padToNc },
    { name: 'nc_comp', dtype: 'int64', shape: [M_nc], data: ncComp },
    { name: 'nc_net', dtype: 'int64', shape: [M_nc], data: ncNet },
    { name: 'nc_to_nm', dtype: 'int64', shape: [M_nc], data: ncToNm },
    { name: 'nm_net', dtype: 'int64', shape: [M_nm], data: nmNet },
    { name: 'nc_same_mod_cnt', dtype: 'float32', shape: [M_nc], data: ncSameModCnt },
    { name: 'net_type', dtype: 'int64', shape: [U], data: netType64 },
    { name: 'net_deg_pad', dtype: 'float32', shape: [U], data: netDegPad },
    { name: 'net_deg_comp', dtype: 'float32', shape: [U], data: netDegComp },
    { name: 'net_deg_mod', dtype: 'float32', shape: [U], data: netDegMod },
    { name: 'group', dtype: 'int64', shape: [V], data: group64 },
    { name: 'mod_board_id', dtype: 'int64', shape: [K], data: modBoardId },
    { name: 'node_board_id', dtype: 'int64', shape: [V], data: nodeBoardId },
    { name: 'lock_mask', dtype: 'float32', shape: [V], data: lockMask },
    { name: 'q_lock', dtype: 'float32', shape: [V, 2], data: qLock },
    { name: 'pose_lock', dtype: 'int64', shape: [V], data: poseLock },
    { name: 'Xs', dtype: 'float32', shape: [V, 12], data: Xs },
    { name: 'sch_valid', dtype: 'float32', shape: [V, 1], data: schValid },
    { name: 'sch_q', dtype: 'float32', shape: [V, 1], data: schQ },
    { name: 'sch_edge_index', dtype: 'int64', shape: [2, E], data: schEdgeIndex },
    { name: 'sch_edge_attr', dtype: 'float32', shape: [E, 6], data: schEdgeAttr },
    { name: 'has_sch', dtype: 'float32', shape: [1, 1], data: hasSchArr },
  ];

  // Build ref4_damped physics descriptors: active non-GND nets, decoupling springs, heat & A/D domain IDs, inter-module couplings
  const activeNetsForRefiner: RefinerActiveNet[] = [];
  const cnLocalPads = new Map<string, Array<[number, number]>>();
  const pairWeightMap = new Map<string, number>();

  for (let u = 0; u < U; u++) {
    const ncls = netClasses[u];
    const plist = netToPads.get(activeNetNames[u])!;
    for (const { ci, pinIdx } of plist) {
      const lp = localGeoms[ci].padsLocal[pinIdx];
      const key = `${ci}:${u}`;
      const arr = cnLocalPads.get(key) ?? [];
      arr.push([lp.lxLib, lp.lyLib]);
      cnLocalPads.set(key, arr);
    }
    if (ncls !== NET_CLASS_IDX.gnd && plist.length >= 2 && plist.length <= 48) {
      const comps: number[] = [];
      const padLocalX: number[] = [];
      const padLocalY: number[] = [];
      for (const { ci, pinIdx } of plist) {
        const lp = localGeoms[ci].padsLocal[pinIdx];
        comps.push(ci);
        padLocalX.push(lp.lxLib);
        padLocalY.push(lp.lyLib);
      }
      activeNetsForRefiner.push({
        comps,
        padLocalX,
        padLocalY,
        weight: Math.max(0.1, NET_PRIO_MAP[ncls] ?? 0.5),
      });
    }
    if (ncls !== NET_CLASS_IDX.gnd) {
      const touchedMods = Array.from(new Set(netCompSets[u].map((ci) => moduleIds[moduleIndexByComp[ci]]))).sort();
      const wNet =
        ncls === NET_CLASS_IDX.clock || ncls === NET_CLASS_IDX.diff_pair
          ? 5.0
          : ncls === NET_CLASS_IDX.analog
            ? 4.0
            : ncls === NET_CLASS_IDX.bus
              ? 3.0
              : ncls === NET_CLASS_IDX.power
                ? 2.5
                : ncls === NET_CLASS_IDX.reset
                  ? 2.0
                  : 1.0;
      for (let a = 0; a < touchedMods.length; a++) {
        for (let b = a + 1; b < touchedMods.length; b++) {
          const pk = `${touchedMods[a]}||${touchedMods[b]}`;
          pairWeightMap.set(pk, (pairWeightMap.get(pk) ?? 0) + wNet);
        }
      }
    }
  }
  const interModuleCouplings: InterModuleCouplingPair[] = Array.from(pairWeightMap.entries()).map(([pk, weight]) => {
    const [modA, modB] = pk.split('||');
    return { modA, modB, weight };
  });

  // A capacitor has one physical job. Never attract it to every IC on a shared rail.
  // An explicit, unresolved assignment also blocks automatic reassignment.
  const decoupSprings: RefinerDecoupSpring[] = [];
  for (let capIdx = 0; capIdx < V; capIdx++) {
    if (categories[capIdx] !== 'C') continue;
    const ref = normalizeRef(activeParts[capIdx].ref);
    const claim = claimed.get(ref);
    if (claim) {
      const binding = checked.get(ref);
      if (!binding) continue;
      const {icIdx, uIdx, targetPin} = binding;
      const co = cnLocalPads.get(`${capIdx}:${uIdx}`);
      const io = cnLocalPads.get(`${icIdx}:${uIdx}`);
      if (!co?.length || !io?.length) continue;
      const pads = targetPin ? io.filter((_,k) => netCompPads[uIdx].get(icIdx)?.[k] === targetPin) : io;
      if (pads.length) decoupSprings.push({capIdx, icIdx, capLocalX:co[0][0], capLocalY:co[0][1], icPadsLocal:pads});
      continue;
    }
    if (!compGndPads[capIdx] || uniquePinCount(activeParts[capIdx]) !== 2) continue;
    const candidates: RefinerDecoupSpring[] = [];
    for (let u = 0; u < U; u++) {
      if (netClasses[u] !== NET_CLASS_IDX.power) continue;
      const co = cnLocalPads.get(`${capIdx}:${u}`);
      if (!co?.length) continue;
      for (const icIdx of netCompSets[u]) {
        if (categories[icIdx] !== 'IC' || moduleIndexByComp[icIdx] !== moduleIndexByComp[capIdx]) continue;
        const io = cnLocalPads.get(`${icIdx}:${u}`);
        if (io?.length) candidates.push({capIdx, icIdx, capLocalX:co[0][0], capLocalY:co[0][1], icPadsLocal:io});
      }
    }
    // Shared rails alone cannot decide ownership. Leave ambiguous caps to the net objective.
    if (candidates.length === 1) decoupSprings.push(candidates[0]);
  }

  const heatWeights = new Float32Array(V);
  const domainIds = new Int8Array(V);
  for (let i = 0; i < V; i++) {
    const cat = categories[i];
    const comb = `${activeParts[i].name ?? ''} ${activeParts[i].ref}`.toLowerCase();
    const isReg = cat === 'IC' && REG_KW.some((kw) => comb.includes(kw));
    if (isReg) heatWeights[i] = 1.0;
    else if (cat === 'IC' && uniquePinCount(activeParts[i]) >= 16) heatWeights[i] = 0.65;
    else if (cat === 'L' && compSizesMm[i].w * compSizesMm[i].h >= 12) heatWeights[i] = 0.5;
    domainIds[i] = compAnaHits[i] > compDigHits[i] ? 1 : compDigHits[i] > 0 ? 2 : 0;
  }

  return {
    tensors,
    meta: {
      V, U, P, K, cxMm: cx, cyMm: cy, widthMm: W, heightMm: H, diagMm: D, boardMm,
      refs: activeParts.map((p) => p.ref),
      moduleIds,
      moduleLabels,
      moduleIndexByComp,
      lockedFlags,
      explicitLockedFlags,
      allExplicitlyLocked,
      compSizesMm,
      compOriginalPosMm,
      hasSch,
      schMatchRatio,
      grid8,
      ignoredOutOfBoardLocks,
      activeNetsForRefiner,
      decoupSprings,
      heatWeights,
      domainIds,
      interModuleCouplings,
      categories,
      compHasThtOrEdgeConn,
      ...(scene.boardPolygon ? { boardPolygon: scene.boardPolygon } : {}),
      ...(scene.boardHoles ? { boardHoles: scene.boardHoles } : {}),
      ...(scene.boardOutlineKind ? { boardOutlineKind: scene.boardOutlineKind } : {}),
    },
  };
}

interface DraftBoxWork {
  moduleId: string;
  label: string;
  refs: string[];
  cx: number;
  cy: number;
  w: number;
  h: number;
  estArea: number;
  hasFixed: boolean;
  fixedBounds?: RegionBoxMm;
  minW: number;
  minH: number;
}

function clampBoxToBoard(b: DraftBoxWork, board: RegionBoxMm, margin: number): void {
  const effectiveMinX = b.fixedBounds ? Math.min(board.minXMm + margin, b.fixedBounds.minXMm) : board.minXMm + margin;
  const effectiveMaxX = b.fixedBounds ? Math.max(board.maxXMm - margin, b.fixedBounds.maxXMm) : board.maxXMm - margin;
  const effectiveMinY = b.fixedBounds ? Math.min(board.minYMm + margin, b.fixedBounds.minYMm) : board.minYMm + margin;
  const effectiveMaxY = b.fixedBounds ? Math.max(board.maxYMm - margin, b.fixedBounds.maxYMm) : board.maxYMm - margin;

  const availW = effectiveMaxX - effectiveMinX;
  const availH = effectiveMaxY - effectiveMinY;
  if (availW > 0) b.w = Math.min(b.w, availW);
  if (availH > 0) b.h = Math.min(b.h, availH);

  let loX = effectiveMinX + b.w * 0.5;
  let hiX = effectiveMaxX - b.w * 0.5;
  let loY = effectiveMinY + b.h * 0.5;
  let hiY = effectiveMaxY - b.h * 0.5;

  if (b.fixedBounds) {
    // Keep box enclosing all explicitly fixed points in this module
    const fbW = b.fixedBounds.maxXMm - b.fixedBounds.minXMm;
    const fbH = b.fixedBounds.maxYMm - b.fixedBounds.minYMm;
    if (b.w < fbW) b.w = fbW;
    if (b.h < fbH) b.h = fbH;
    loX = Math.max(effectiveMinX + b.w * 0.5, b.fixedBounds.maxXMm - b.w * 0.5);
    hiX = Math.min(effectiveMaxX - b.w * 0.5, b.fixedBounds.minXMm + b.w * 0.5);
    loY = Math.max(effectiveMinY + b.h * 0.5, b.fixedBounds.maxYMm - b.h * 0.5);
    hiY = Math.min(effectiveMaxY - b.h * 0.5, b.fixedBounds.minYMm + b.h * 0.5);
  }

  b.cx = loX <= hiX ? clamp(b.cx, loX, hiX) : 0.5 * (effectiveMinX + effectiveMaxX);
  b.cy = loY <= hiY ? clamp(b.cy, loY, hiY) : 0.5 * (effectiveMinY + effectiveMaxY);
}

function boxesOverlapWork(a: DraftBoxWork, b: DraftBoxWork, gap: number): boolean {
  const dx = Math.abs(a.cx - b.cx);
  const dy = Math.abs(a.cy - b.cy);
  return dx < 0.5 * (a.w + b.w) + gap - 1e-4 && dy < 0.5 * (a.h + b.h) + gap - 1e-4;
}

/**
 * Independent final feasibility audit for ANY module box draft (Macro ONNX, Rust LEGALIZE, or fallback) (P1-13).
 */
export function verifyMacroModuleBoxesFeasibility(
  modules: ReadonlyArray<MacroModuleDraftBox>,
  boardMm: RegionBoxMm,
  opts: {
    edgeMarginMm?: number;
    minModuleGapMm?: number;
    fixedPointsByModule?: Map<string, Array<{ ref: string; xMm: number; yMm: number }>>;
    minPartDimsByModule?: Map<string, { minDim: number; maxDim: number }>;
    boardPolygon?: ReadonlyArray<PointNm>;
    boardHoles?: ReadonlyArray<ReadonlyArray<PointNm>>;
    boardOutlineKind?: BoardOutlineKind;
  } = {},
): MacroBoxFeasibilityResult {
  const reasons: string[] = [];
  const margin = Math.max(0.0, opts.edgeMarginMm ?? 0.8);
  const gap = Math.max(0.0, opts.minModuleGapMm ?? 0.6);

  if (!isValidRegionBox(boardMm)) {
    reasons.push('板框 boardMm 无效（宽/高必须大于 0 且为有限值）');
    return { feasible: false, reasons };
  }
  const boardW = boardMm.maxXMm - boardMm.minXMm;
  const boardH = boardMm.maxYMm - boardMm.minYMm;
  if (boardW - 2 * margin <= 1e-3 || boardH - 2 * margin <= 1e-3) {
    reasons.push(
      `板框可用尺寸不足：${round3(boardW)}×${round3(boardH)} mm 扣除双侧边距 ${margin} mm 后无正面积`,
    );
    return { feasible: false, reasons };
  }
  if (modules.length === 0) {
    reasons.push('模块草案列表为空');
    return { feasible: false, reasons };
  }

  const EPS_CHECK = 1e-2;
  for (const m of modules) {
    const rb = m.regionBox;
    if (!isValidRegionBox(rb)) {
      reasons.push(`模块 ${m.moduleId} 的 regionBox 无效`);
      continue;
    }
    const fixedPts = opts.fixedPointsByModule?.get(m.moduleId) ?? [];
    const allowLeft = fixedPts.length > 0 ? Math.min(boardMm.minXMm + margin, ...fixedPts.map((p) => p.xMm)) : boardMm.minXMm + margin;
    const allowRight = fixedPts.length > 0 ? Math.max(boardMm.maxXMm - margin, ...fixedPts.map((p) => p.xMm)) : boardMm.maxXMm - margin;
    const allowBottom = fixedPts.length > 0 ? Math.min(boardMm.minYMm + margin, ...fixedPts.map((p) => p.yMm)) : boardMm.minYMm + margin;
    const allowTop = fixedPts.length > 0 ? Math.max(boardMm.maxYMm - margin, ...fixedPts.map((p) => p.yMm)) : boardMm.maxYMm - margin;

    if (
      rb.minXMm < Math.max(boardMm.minXMm, allowLeft) - EPS_CHECK ||
      rb.maxXMm > Math.min(boardMm.maxXMm, allowRight) + EPS_CHECK ||
      rb.minYMm < Math.max(boardMm.minYMm, allowBottom) - EPS_CHECK ||
      rb.maxYMm > Math.min(boardMm.maxYMm, allowTop) + EPS_CHECK
    ) {
      reasons.push(`模块 ${m.moduleId} 的 regionBox 越出板框或边距 (${margin} mm)`);
    }

    // For concave / L-shaped / perforated boards, reject module boxes that intrude into exterior notches or interior cutouts
    const enforcePolyBox =
      Boolean(opts.boardPolygon && opts.boardPolygon.length >= 3) &&
      (opts.boardOutlineKind === 'polygon' || Boolean(opts.boardHoles && opts.boardHoles.length > 0));
    if (enforcePolyBox) {
      const rbNm = {
        minXNm: Math.round(rb.minXMm * 1e6),
        minYNm: Math.round(rb.minYMm * 1e6),
        maxXNm: Math.round(rb.maxXMm * 1e6),
        maxYNm: Math.round(rb.maxYMm * 1e6),
      };
      if (!boxInsideBoardPolygonNm(rbNm, opts.boardPolygon!, opts.boardHoles ?? [], 0)) {
        reasons.push(`模块 ${m.moduleId} 的 regionBox 落入异形板外缺口或内部开孔区域`);
      }
    }

    for (const fp of fixedPts) {
      if (
        fp.xMm < rb.minXMm - EPS_CHECK ||
        fp.xMm > rb.maxXMm + EPS_CHECK ||
        fp.yMm < rb.minYMm - EPS_CHECK ||
        fp.yMm > rb.maxYMm + EPS_CHECK
      ) {
        reasons.push(`显式固定器件 ${fp.ref} (${fp.xMm}, ${fp.yMm}) 落在所属模块 ${m.moduleId} 区域框之外`);
      }
    }

    const reqDims = opts.minPartDimsByModule?.get(m.moduleId);
    if (reqDims) {
      const boxW = rb.maxXMm - rb.minXMm;
      const boxH = rb.maxYMm - rb.minYMm;
      const bMin = Math.min(boxW, boxH);
      const bMax = Math.max(boxW, boxH);
      if (bMin + EPS_CHECK < reqDims.minDim || bMax + EPS_CHECK < reqDims.maxDim) {
        reasons.push(
          `模块 ${m.moduleId} 区域尺寸 (${round3(boxW)}×${round3(boxH)} mm) 小于内部单件封装最小尺寸 (${round3(reqDims.minDim)}×${round3(reqDims.maxDim)} mm)`,
        );
      }
    }
  }

  for (let i = 0; i < modules.length; i++) {
    for (let j = i + 1; j < modules.length; j++) {
      const a = modules[i];
      const b = modules[j];
      if (!isValidRegionBox(a.regionBox) || !isValidRegionBox(b.regionBox)) continue;
      const actualGap = signedBoxGapMm(a.regionBox, b.regionBox);
      if (actualGap < gap - EPS_CHECK) {
        reasons.push(
          `模块 ${a.moduleId} 与 ${b.moduleId} 间距 (${round3(actualGap)} mm) 小于要求最小间距 (${gap} mm)`,
        );
      }
    }
  }

  return { feasible: reasons.length === 0, reasons };
}

/**
 * Deterministically legalize module region boxes inside real `boardMm` bounds with exact `minModuleGapMm`,
 * preserving fixed component containment (P1-12 / P1-13).
 */
export function legalizeMacroModuleBoxes(
  drafts: MacroModuleDraftBox[],
  boardMm: RegionBoxMm,
  opts: {
    edgeMarginMm?: number;
    minModuleGapMm?: number;
    fixedPointsByModule?: Map<string, Array<{ ref: string; xMm: number; yMm: number }>>;
    minPartDimsByModule?: Map<string, { minDim: number; maxDim: number; requiredMinW?: number; requiredMinH?: number }>;
  } = {},
): MacroModuleDraftBox[] {
  if (drafts.length === 0) return [];
  const margin = Math.max(0.0, opts.edgeMarginMm ?? 0.8);
  const gap = Math.max(0.0, opts.minModuleGapMm ?? 0.6);
  const availW = boardMm.maxXMm - boardMm.minXMm - 2 * margin;
  const availH = boardMm.maxYMm - boardMm.minYMm - 2 * margin;
  if (availW <= 1e-3 || availH <= 1e-3) {
    return drafts.map((d) => ({ ...d, refs: d.refs.slice(), regionBox: { ...d.regionBox } }));
  }
  const availArea = availW * availH;

  const work: DraftBoxWork[] = drafts.map((d) => {
    const fixedPts = opts.fixedPointsByModule?.get(d.moduleId) ?? [];
    let fixedBounds: RegionBoxMm | undefined;
    if (fixedPts.length > 0) {
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (const fp of fixedPts) {
        minX = Math.min(minX, fp.xMm);
        maxX = Math.max(maxX, fp.xMm);
        minY = Math.min(minY, fp.yMm);
        maxY = Math.max(maxY, fp.yMm);
      }
      fixedBounds = { minXMm: minX, minYMm: minY, maxXMm: maxX, maxYMm: maxY };
    }
    const reqDims = opts.minPartDimsByModule?.get(d.moduleId);
    const curW = d.regionBox.maxXMm - d.regionBox.minXMm;
    const curH = d.regionBox.maxYMm - d.regionBox.minYMm;
    let reqW = reqDims?.requiredMinW ?? reqDims?.minDim ?? 0.5;
    let reqH = reqDims?.requiredMinH ?? reqDims?.minDim ?? 0.5;
    // Guarantee the longer axis ALWAYS holds maxDim (never squish an elongated pin-header below its physical length!)
    if (reqDims && reqDims.maxDim > 0) {
      if (reqDims.maxDim > availH + 1e-3 && reqDims.maxDim <= availW + 1e-3) {
        reqW = Math.max(reqW, reqDims.maxDim + 0.4);
      } else if (reqDims.maxDim > availW + 1e-3 && reqDims.maxDim <= availH + 1e-3) {
        reqH = Math.max(reqH, reqDims.maxDim + 0.4);
      } else if (curW >= curH) {
        reqW = Math.max(reqW, reqDims.maxDim + 0.2);
      } else {
        reqH = Math.max(reqH, reqDims.maxDim + 0.2);
      }
    }
    const minW = Math.max(0.5, reqW, fixedBounds ? fixedBounds.maxXMm - fixedBounds.minXMm : 0);
    const minH = Math.max(0.5, reqH, fixedBounds ? fixedBounds.maxYMm - fixedBounds.minYMm : 0);
    return {
      moduleId: d.moduleId,
      label: d.label,
      refs: d.refs.slice(),
      cx: d.centroidXMm,
      cy: d.centroidYMm,
      w: Math.max(minW, curW),
      h: Math.max(minH, curH),
      estArea: d.estimatedAreaMm2,
      hasFixed: fixedPts.length > 0,
      fixedBounds,
      minW,
      minH,
    };
  });

  // Scale uniformly if total requested area exceeds 78% of usable board area (respecting min dims!)
  const totalReq = work.reduce((s, b) => s + b.w * b.h, 0);
  if (totalReq > availArea * 0.78 && totalReq > 0) {
    const scale = Math.sqrt((availArea * 0.72) / totalReq);
    for (const b of work) {
      b.w = Math.max(b.minW, b.w * scale);
      b.h = Math.max(b.minH, b.h * scale);
    }
  }

  for (const b of work) clampBoxToBoard(b, boardMm, margin);

  // Iterative minimum-penetration pairwise separation (never pushing a fixed-anchor box off its fixed points)
  for (let iter = 0; iter < 80; iter++) {
    let anyOverlap = false;
    for (let i = 0; i < work.length; i++) {
      for (let j = i + 1; j < work.length; j++) {
        const a = work[i];
        const b = work[j];
        if (!boxesOverlapWork(a, b, gap)) continue;
        anyOverlap = true;
        const penX = 0.5 * (a.w + b.w) + gap - Math.abs(a.cx - b.cx);
        const penY = 0.5 * (a.h + b.h) + gap - Math.abs(a.cy - b.cy);
        const weightA = a.hasFixed && !b.hasFixed ? 0.15 : !a.hasFixed && b.hasFixed ? 0.85 : 0.5;
        const weightB = 1.0 - weightA;
        if (penX <= penY) {
          const dir = a.cx <= b.cx ? -1 : 1;
          a.cx += dir * penX * weightA * 1.04;
          b.cx -= dir * penX * weightB * 1.04;
        } else {
          const dir = a.cy <= b.cy ? -1 : 1;
          a.cy += dir * penY * weightA * 1.04;
          b.cy -= dir * penY * weightB * 1.04;
        }
        clampBoxToBoard(a, boardMm, margin);
        clampBoxToBoard(b, boardMm, margin);

        // If still overlapping when fixed anchors restrict shifting, trim excess non-fixed overhang cleanly!
        if (boxesOverlapWork(a, b, gap) && (a.hasFixed || b.hasFixed)) {
          const trimAxisX = (left: DraftBoxWork, right: DraftBoxWork) => {
            const leftMinMaxX = left.fixedBounds ? left.fixedBounds.maxXMm : left.cx - left.w * 0.5 + left.minW;
            const rightMaxMinX = right.fixedBounds ? right.fixedBounds.minXMm : right.cx + right.w * 0.5 - right.minW;
            if (rightMaxMinX - leftMinMaxX >= gap - 1e-4) {
              const splitX = 0.5 * (leftMinMaxX + rightMaxMinX);
              const lMin = left.cx - left.w * 0.5;
              const lMax = Math.min(left.cx + left.w * 0.5, splitX - gap * 0.5);
              if (lMax - lMin >= left.minW - 1e-4) {
                left.w = Math.max(left.minW, lMax - lMin);
                left.cx = lMin + left.w * 0.5;
              }
              const rMax = right.cx + right.w * 0.5;
              const rMin = Math.max(right.cx - right.w * 0.5, splitX + gap * 0.5);
              if (rMax - rMin >= right.minW - 1e-4) {
                right.w = Math.max(right.minW, rMax - rMin);
                right.cx = rMax - right.w * 0.5;
              }
            }
          };
          const trimAxisY = (bot: DraftBoxWork, top: DraftBoxWork) => {
            const botMinMaxY = bot.fixedBounds ? bot.fixedBounds.maxYMm : bot.cy - bot.h * 0.5 + bot.minH;
            const topMaxMinY = top.fixedBounds ? top.fixedBounds.minYMm : top.cy + top.h * 0.5 - top.minH;
            if (topMaxMinY - botMinMaxY >= gap - 1e-4) {
              const splitY = 0.5 * (botMinMaxY + topMaxMinY);
              const bMin = bot.cy - bot.h * 0.5;
              const bMax = Math.min(bot.cy + bot.h * 0.5, splitY - gap * 0.5);
              if (bMax - bMin >= bot.minH - 1e-4) {
                bot.h = Math.max(bot.minH, bMax - bMin);
                bot.cy = bMin + bot.h * 0.5;
              }
              const tMax = top.cy + top.h * 0.5;
              const tMin = Math.max(top.cy - top.h * 0.5, splitY + gap * 0.5);
              if (tMax - tMin >= top.minH - 1e-4) {
                top.h = Math.max(top.minH, tMax - tMin);
                top.cy = tMax - top.h * 0.5;
              }
            }
          };
          if (a.cx <= b.cx) trimAxisX(a, b);
          else trimAxisX(b, a);
          if (boxesOverlapWork(a, b, gap)) {
            if (a.cy <= b.cy) trimAxisY(a, b);
            else trimAxisY(b, a);
          }
          clampBoxToBoard(a, boardMm, margin);
          clampBoxToBoard(b, boardMm, margin);
        }
      }
    }
    if (!anyOverlap) break;
  }

  // Verify REAL gap (not 0!); if still colliding AND no module has fixed constraints, try shelf/grid partition with real dimensions
  let stillViolatesGap = false;
  for (let i = 0; i < work.length && !stillViolatesGap; i++) {
    for (let j = i + 1; j < work.length; j++) {
      if (boxesOverlapWork(work[i], work[j], gap)) {
        stillViolatesGap = true;
        break;
      }
    }
  }
  const anyFixed = work.some((b) => b.hasFixed);
  if (stillViolatesGap && !anyFixed) {
    const ordered = work.slice().sort((a, b) => a.cx - b.cx || a.cy - b.cy || a.moduleId.localeCompare(b.moduleId));
    const cols = Math.max(1, Math.ceil(Math.sqrt(ordered.length * (availW / Math.max(1e-3, availH)))));
    const rows = Math.max(1, Math.ceil(ordered.length / cols));
    const cellW = (availW - gap * Math.max(0, cols - 1)) / cols;
    const cellH = (availH - gap * Math.max(0, rows - 1)) / rows;
    if (cellW > 0.25 && cellH > 0.25) {
      ordered.forEach((b, idx) => {
        const col = idx % cols;
        const row = Math.floor(idx / cols);
        const minX = boardMm.minXMm + margin + col * (cellW + gap);
        const minY = boardMm.minYMm + margin + row * (cellH + gap);
        b.w = cellW;
        b.h = cellH;
        b.cx = minX + cellW * 0.5;
        b.cy = minY + cellH * 0.5;
      });
    }
  }

  return work.map((b) => {
    const regionBox: RegionBoxMm = {
      minXMm: round3(b.cx - b.w * 0.5),
      minYMm: round3(b.cy - b.h * 0.5),
      maxXMm: round3(b.cx + b.w * 0.5),
      maxYMm: round3(b.cy + b.h * 0.5),
    };
    return {
      moduleId: b.moduleId,
      label: b.label,
      refs: b.refs,
      centroidXMm: round3(b.cx),
      centroidYMm: round3(b.cy),
      regionBox,
      estimatedAreaMm2: round3(b.estArea),
      allocatedAreaMm2: round3((regionBox.maxXMm - regionBox.minXMm) * (regionBox.maxYMm - regionBox.minYMm)),
    };
  });
}

function isValidFloat32OutputArray(data: unknown): data is Float32Array | number[] {
  if (data instanceof Float32Array) return true;
  if (Array.isArray(data)) {
    for (let i = 0; i < data.length; i++) {
      if (typeof data[i] !== 'number') return false;
    }
    return true;
  }
  return false;
}

function validateMacroOnnxOutputs(
  outputs: Record<string, { dtype?: string; shape?: number[]; data?: ArrayLike<number> }>,
  V: number,
): { ok: true; qData: ArrayLike<number>; poseData: ArrayLike<number>; haloData: ArrayLike<number> } | { ok: false; reason: string } {
  const specs: Array<{ name: 'q_pred' | 'pose_logits' | 'halo_log_pred'; cols: number }> = [
    { name: 'q_pred', cols: 2 },
    { name: 'pose_logits', cols: 8 },
    { name: 'halo_log_pred', cols: 4 },
  ];
  for (const spec of specs) {
    const out = outputs[spec.name];
    if (!out || typeof out !== 'object' || !out.data) {
      return { ok: false, reason: `Macro ONNX 缺少输出张量 ${spec.name}` };
    }
    // V2-P2-02: Require explicit raw dtype === 'float32' (never accept omitted dtype or Int32Array!)
    if (out.dtype !== 'float32') {
      return {
        ok: false,
        reason: `Macro ONNX 输出 ${spec.name} 缺少或非法 dtype: 必须显式为 float32，实际 ${String(out.dtype)}`,
      };
    }
    // V2-P2-02: Require explicit exact 2D shape [V, cols]
    if (!Array.isArray(out.shape)) {
      return {
        ok: false,
        reason: `Macro ONNX 输出 ${spec.name} 缺少显式 shape 数组: 预期 [${V}, ${spec.cols}]`,
      };
    }
    if (out.shape.length !== 2 || out.shape[0] !== V || out.shape[1] !== spec.cols) {
      return {
        ok: false,
        reason: `Macro ONNX 输出 ${spec.name} 形状不匹配: 预期 [${V}, ${spec.cols}]，实际 [${out.shape.join(', ')}]`,
      };
    }
    // V2-P2-02: Reject Int32Array / Uint8Array / BigInt64Array / non-Float32 typed arrays even if dtype lied
    if (!isValidFloat32OutputArray(out.data)) {
      const ctorName =
        typeof out.data === 'object' && out.data !== null && 'constructor' in out.data
          ? String((out.data as { constructor?: { name?: string } }).constructor?.name ?? typeof out.data)
          : typeof out.data;
      return {
        ok: false,
        reason: `Macro ONNX 输出 ${spec.name} 底层数据类型非法: 预期 Float32Array 或数值数组，实际 ${ctorName}`,
      };
    }
    const expectedLen = V * spec.cols;
    if (out.data.length !== expectedLen) {
      return {
        ok: false,
        reason: `Macro ONNX 输出 ${spec.name} 长度不匹配: 预期 ${expectedLen}，实际 ${out.data.length}`,
      };
    }
    for (let k = 0; k < expectedLen; k++) {
      if (!Number.isFinite(out.data[k])) {
        return {
          ok: false,
          reason: `Macro ONNX 输出 ${spec.name}[${k}] 包含非有限值 (${String(out.data[k])})`,
        };
      }
    }
  }
  return {
    ok: true,
    qData: outputs.q_pred.data!,
    poseData: outputs.pose_logits.data!,
    haloData: outputs.halo_log_pred.data!,
  };
}

/**
 * Detailed Macro (`BoardFlow-HG v2.1 Compact`) floorplan advisor preserving exact failure diagnostics:
 * distinguishes `unavailable` / `invalid_input` / `inference_error` / `geometry_infeasible` (P1-13)
 * and enforces strict non-overridable explicit fixed constraints (P1-12).
 */
export async function runMacroFloorplanAdvisorDetailed(
  scene: Scene,
  opts: MacroFloorplanAdvisorOptions = {},
): Promise<MacroFloorplanAdvisorDetailedResult> {
  const built = buildOrderedMacroInputs(scene, opts);
  if (!built) {
    return {
      ok: false,
      status: 'invalid_input',
      reason: '场景不满足 Macro 推理前提（有效器件 < 2、板框无效或无有效连通焊盘）',
    };
  }

  const {
    V,
    cxMm,
    cyMm,
    diagMm,
    boardMm,
    refs,
    moduleIds,
    moduleLabels,
    moduleIndexByComp,
    lockedFlags,
    explicitLockedFlags,
    allExplicitlyLocked,
    compSizesMm,
    compOriginalPosMm,
    hasSch,
    grid8,
    ignoredOutOfBoardLocks,
    activeNetsForRefiner,
    decoupSprings,
    heatWeights,
    domainIds,
    interModuleCouplings,
    categories,
    compHasThtOrEdgeConn,
    boardPolygon,
    boardHoles,
  } = built.meta;

  const singleTopOnly = opts.assemblySides === 'single_top';
  const effectiveAssemblySides: 'single_top' | 'double_sided' = singleTopOnly ? 'single_top' : 'double_sided';
  const margin = Math.max(0.0, opts.edgeMarginMm ?? 0.8);
  const minGap = Math.max(0.0, opts.minModuleGapMm ?? 0.8);
  const availW = Math.max(0.1, boardMm.maxXMm - boardMm.minXMm - 2 * margin);
  const availH = Math.max(0.1, boardMm.maxYMm - boardMm.minYMm - 2 * margin);
  const edgePrefMap = normalizeEdgePreferenceMap(opts.edgePreferences);
  const edgePrefsByComp: Array<CanonicalBoardEdge | null> = refs.map((r, i) => {
    const modId = moduleIds[moduleIndexByComp[i]];
    return edgePrefMap.get(r) ?? edgePrefMap.get(normalizeRef(r)) ?? edgePrefMap.get(modId) ?? null;
  });

  let latencyMs = 0;
  let providerUsed: OrtExecutionProvider | 'none' = 'none';
  let refinerStepsRun = 0;
  let refinerMeanDecoupMm: number | null = null;
  let refinerOverlapRatio = 0;
  let orientedSizesMm = compSizesMm.slice();
  const componentPredictions: MacroComponentPrediction[] = [];
  const advisorWarnings: string[] = [];
  if (ignoredOutOfBoardLocks.length > 0) {
    advisorWarnings.push(
      `已自动解除 ${ignoredOutOfBoardLocks.length} 颗位于板框外的未摆器件锁（${ignoredOutOfBoardLocks.slice(0, 8).join(', ')}），由 Macro 在板框内重新落位`,
    );
  }

  if (allExplicitlyLocked) {
    // P1-12: All components are explicitly fixed inside board -> keep EVERY component at exact original pose/coords!
    orientedSizesMm = compSizesMm.map((sz, i) => {
      const odd = (compOriginalPosMm[i].poseToken & 1) === 1;
      return odd ? { w: sz.h, h: sz.w } : { w: sz.w, h: sz.h };
    });
    for (let i = 0; i < V; i++) {
      const orig = compOriginalPosMm[i];
      componentPredictions.push({
        ref: refs[i],
        moduleId: moduleIds[moduleIndexByComp[i]],
        xMm: orig.xMm,
        yMm: orig.yMm,
        qx: round3((orig.xMm - cxMm) / diagMm),
        qy: round3((orig.yMm - cyMm) / diagMm),
        poseToken: orig.poseToken,
        rotationDeg: orig.rotationDeg,
        isBottom: orig.isBottom,
        haloMm: [0, 0, 0, 0],
        locked: true,
      });
    }
  } else {
    const registry = opts.registry ?? getNeuralModelRegistry();
    let available = false;
    try {
      available = await registry.isModelAvailable('macro');
    } catch (e) {
      return {
        ok: false,
        status: 'unavailable',
        reason: `Macro 模型可用性探测异常: ${e instanceof Error ? e.message : String(e)}`,
      };
    }
    if (!available) {
      return {
        ok: false,
        status: 'unavailable',
        reason: 'Macro ONNX 模型或 Python ORT 运行时不可用',
      };
    }

    let res: Awaited<ReturnType<NeuralModelRegistry['inferModel']>>;
    try {
      res = await registry.inferModel('macro', built.tensors);
    } catch (e) {
      return {
        ok: false,
        status: 'inference_error',
        reason: `Macro ONNX 推理抛出异常: ${e instanceof Error ? e.message : String(e)}`,
      };
    }
    if (!res.ok) {
      return {
        ok: false,
        status: 'inference_error',
        reason: `Macro ONNX 推理失败: ${res.error ?? 'unknown error'}`,
      };
    }

    const validOut = validateMacroOnnxOutputs(res.outputs, V);
    if (!validOut.ok) {
      return {
        ok: false,
        status: 'inference_error',
        reason: validOut.reason,
      };
    }

    latencyMs = res.latencyMs;
    providerUsed = res.providerUsed;
    if (res.warning) advisorWarnings.push(res.warning);

    const qInit = new Float32Array(V * 2);
    const rawPoses = new Array<number>(V);
    const halosMm: Array<[number, number, number, number]> = new Array(V);
    for (let i = 0; i < V; i++) {
      const orig = compOriginalPosMm[i];
      const haloMm: [number, number, number, number] = [0, 0, 0, 0];
      for (let h = 0; h < 4; h++) {
        const raw = validOut.haloData[i * 4 + h];
        haloMm[h] = round3(Math.expm1(clamp(raw, 0, 5)));
      }
      halosMm[i] = haloMm;

      if (explicitLockedFlags[i]) {
        qInit[i * 2] = (orig.xMm - cxMm) / diagMm;
        qInit[i * 2 + 1] = (orig.yMm - cyMm) / diagMm;
        rawPoses[i] = orig.poseToken;
      } else {
        qInit[i * 2] = validOut.qData[i * 2];
        qInit[i * 2 + 1] = validOut.qData[i * 2 + 1];
        const maxZ = singleTopOnly ? 4 : 8;
        let bestZ = 0;
        let bestLogit = -Infinity;
        for (let z = 0; z < maxZ; z++) {
          const lg = validOut.poseData[i * 8 + z];
          if (lg > bestLogit) {
            bestLogit = lg;
            bestZ = z;
          }
        }
        rawPoses[i] = bestZ;
      }
    }

    // Run 25-step `ref4_damped` proximal analytical refinement (WA-WL + decoupling springs + 8x8 density + thermal + A/D + edge prefs)
    const refinerSteps = opts.refinerSteps !== undefined ? opts.refinerSteps : 25;
    const refined = analyticalRefineMacroV21Damped({
      refs,
      V,
      boardMm,
      cxMm,
      cyMm,
      diagMm,
      qInit,
      lockMask: explicitLockedFlags,
      lockPosMm: compOriginalPosMm.map((o) => ({ xMm: o.xMm, yMm: o.yMm })),
      poseTokens: rawPoses,
      compSizesMm,
      halosMm,
      grid8,
      activeNets: activeNetsForRefiner,
      decoupSprings,
      heatWeights,
      domainIds,
      edgePrefsByComp,
      edgeMarginMm: margin,
      steps: refinerSteps,
    });
    refinerStepsRun = refined.stepsRun;
    refinerMeanDecoupMm = refined.meanDecoupMm;
    refinerOverlapRatio = refined.overlapRatio;
    orientedSizesMm = refined.orientedSizesMm;

    const loX = boardMm.minXMm + margin;
    const hiX = boardMm.maxXMm - margin;
    const loY = boardMm.minYMm + margin;
    const hiY = boardMm.maxYMm - margin;

    for (let i = 0; i < V; i++) {
      const orig = compOriginalPosMm[i];
      if (explicitLockedFlags[i]) {
        // P1-12: Explicitly fixed components inside board MUST keep exact original position & pose
        componentPredictions.push({
          ref: refs[i],
          moduleId: moduleIds[moduleIndexByComp[i]],
          xMm: orig.xMm,
          yMm: orig.yMm,
          qx: round3((orig.xMm - cxMm) / diagMm),
          qy: round3((orig.yMm - cyMm) / diagMm),
          poseToken: orig.poseToken,
          rotationDeg: orig.rotationDeg,
          isBottom: orig.isBottom,
          haloMm: halosMm[i],
          locked: true,
        });
        continue;
      }
      const pos = refined.posMm[i];
      const z = refined.poseTokens[i];
      const xMm = round3(loX <= hiX ? clamp(pos.xMm, loX, hiX) : pos.xMm);
      const yMm = round3(loY <= hiY ? clamp(pos.yMm, loY, hiY) : pos.yMm);
      componentPredictions.push({
        ref: refs[i],
        moduleId: moduleIds[moduleIndexByComp[i]],
        xMm,
        yMm,
        qx: round3((xMm - cxMm) / diagMm),
        qy: round3((yMm - cyMm) / diagMm),
        poseToken: z,
        rotationDeg: poseTokenToEdaRotationDeg(z),
        isBottom: Boolean(z & 4),
        haloMm: halosMm[i],
        locked: explicitLockedFlags[i],
      });
    }
  }

  // Aggregate refined per-component predictions into module specs, fixed-point envelopes & minimum dimensions
  const density = Math.max(1.2, opts.densityFactor ?? 1.9);
  const fixedPointsByModule = new Map<string, Array<{ ref: string; xMm: number; yMm: number }>>();
  const minPartDimsByModule = new Map<
    string,
    { minDim: number; maxDim: number; requiredMinW?: number; requiredMinH?: number }
  >();
  const byMod = new Map<
    string,
    {
      preds: MacroComponentPrediction[];
      weightedSumX: number;
      weightedSumY: number;
      weightTotal: number;
      sumArea: number;
      topArea: number;
      bottomArea: number;
      bottomCandidateRefs: string[];
      hasThtOrEdgeConn: boolean;
      sumHaloArea: number;
      maxW: number;
      maxH: number;
      edgeVotes: Map<CanonicalBoardEdge, number>;
    }
  >();

  let totalCompArea = 0;
  for (let i = 0; i < V; i++) {
    const pred = componentPredictions[i];
    const sz = orientedSizesMm[i];
    const halo = pred.haloMm;
    const hx = Math.min(2.0, 0.35 * (halo[0] + halo[1]));
    const hy = Math.min(2.0, 0.35 * (halo[2] + halo[3]));
    const partArea = sz.w * sz.h;
    const haloPartArea = (sz.w + hx) * (sz.h + hy);
    totalCompArea += partArea;
    const cat = categories[i];
    const isThtOrEdge = Boolean(compHasThtOrEdgeConn[i]) || (cat === 'CONN' && Boolean(edgePrefsByComp[i]));
    // Weight anchor ICs & connectors higher so tiny passives don't dominate module centroid
    const posWeight =
      cat === 'IC' || cat === 'CONN'
        ? Math.max(2.5, Math.sqrt(partArea))
        : Math.max(0.6, Math.sqrt(partArea) * 0.5);

    const entry = byMod.get(pred.moduleId) ?? {
      preds: [],
      weightedSumX: 0,
      weightedSumY: 0,
      weightTotal: 0,
      sumArea: 0,
      topArea: 0,
      bottomArea: 0,
      bottomCandidateRefs: [],
      hasThtOrEdgeConn: false,
      sumHaloArea: 0,
      maxW: 0,
      maxH: 0,
      edgeVotes: new Map<CanonicalBoardEdge, number>(),
    };
    entry.preds.push(pred);
    entry.weightedSumX += pred.xMm * posWeight;
    entry.weightedSumY += pred.yMm * posWeight;
    entry.weightTotal += posWeight;
    entry.sumArea += partArea;
    if (pred.isBottom) {
      entry.bottomArea += partArea;
      entry.bottomCandidateRefs.push(pred.ref);
    } else {
      entry.topArea += partArea;
    }
    if (isThtOrEdge) {
      entry.hasThtOrEdgeConn = true;
    }
    entry.sumHaloArea += haloPartArea;
    entry.maxW = Math.max(entry.maxW, sz.w);
    entry.maxH = Math.max(entry.maxH, sz.h);
    const ep = edgePrefsByComp[i];
    if (ep) {
      entry.edgeVotes.set(ep, (entry.edgeVotes.get(ep) ?? 0) + (cat === 'CONN' ? 3 : 1));
    }
    byMod.set(pred.moduleId, entry);

    const pMin = Math.min(sz.w, sz.h);
    const pMax = Math.max(sz.w, sz.h);
    const prevReq = minPartDimsByModule.get(pred.moduleId);
    let reqMinW = prevReq?.requiredMinW ?? 0;
    let reqMinH = prevReq?.requiredMinH ?? 0;
    if (pMax > availH + 1e-3 && pMax <= availW + 1e-3) {
      reqMinW = Math.max(reqMinW, pMax + 0.5);
    } else if (pMax > availW + 1e-3 && pMax <= availH + 1e-3) {
      reqMinH = Math.max(reqMinH, pMax + 0.5);
    }
    minPartDimsByModule.set(pred.moduleId, {
      minDim: Math.max(prevReq?.minDim ?? 0, pMin),
      maxDim: Math.max(prevReq?.maxDim ?? 0, pMax),
      ...(reqMinW > 0 ? { requiredMinW: reqMinW } : {}),
      ...(reqMinH > 0 ? { requiredMinH: reqMinH } : {}),
    });

    if (explicitLockedFlags[i]) {
      const fList = fixedPointsByModule.get(pred.moduleId) ?? [];
      // Clamp containment witness onto boardMm so edge-overhanging locked connectors (e.g. USB-C at x=-1.5)
      // never deadlock verifyMacroModuleBoxesFeasibility while componentPredictions keeps exact lock_drift=0!
      fList.push({
        ref: pred.ref,
        xMm: round3(clamp(pred.xMm, boardMm.minXMm, boardMm.maxXMm)),
        yMm: round3(clamp(pred.yMm, boardMm.minYMm, boardMm.maxYMm)),
      });
      fixedPointsByModule.set(pred.moduleId, fList);
    }
  }

  const rawDrafts: MacroModuleDraftBox[] = [];
  const sideMetaByMod = new Map<
    string,
    Pick<MacroModuleDraftBox, 'recommendedSide' | 'bottomCandidateRefs' | 'topAreaMm2' | 'bottomAreaMm2'>
  >();
  const partitionSpecs: PartitionModuleSpec[] = [];
  const partitionSpecByMod = new Map<string, PartitionModuleSpec>();

  for (const [modId, info] of byMod.entries()) {
    const bottomRatio = info.preds.length > 0 ? info.bottomCandidateRefs.length / info.preds.length : 0;
    const hasLockedTop = info.preds.some((p) => p.locked && !p.isBottom);
    const recommendedSide: 'top' | 'bottom' | 'mixed' = singleTopOnly
      ? 'top'
      : info.bottomCandidateRefs.length === 0
        ? 'top'
        : bottomRatio >= 0.7 && !info.hasThtOrEdgeConn && !hasLockedTop
          ? 'bottom'
          : 'mixed';
    const sideMeta: Pick<
      MacroModuleDraftBox,
      'recommendedSide' | 'bottomCandidateRefs' | 'topAreaMm2' | 'bottomAreaMm2'
    > = {
      recommendedSide,
      bottomCandidateRefs: info.bottomCandidateRefs.slice(),
      topAreaMm2: round3(info.topArea),
      bottomAreaMm2: round3(info.bottomArea),
    };
    sideMetaByMod.set(modId, sideMeta);
    const mcx = info.weightedSumX / Math.max(1e-6, info.weightTotal);
    const mcy = info.weightedSumY / Math.max(1e-6, info.weightTotal);
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const p of info.preds) {
      minX = Math.min(minX, p.xMm); maxX = Math.max(maxX, p.xMm);
      minY = Math.min(minY, p.yMm); maxY = Math.max(maxY, p.yMm);
    }
    const reqDims = minPartDimsByModule.get(modId) ?? { minDim: 1, maxDim: 1 };
    const targetArea = Math.max(4.0, info.sumArea * density, info.sumHaloArea * Math.max(1.25, density * 0.78));
    const predW = Math.max(info.maxW, maxX - minX + 2.0);
    const predH = Math.max(info.maxH, maxY - minY + 2.0);
    // Allow elongated aspect ratios when a long component genuinely requires a board-edge strip
    const naturalMaxRatio = Math.max(2.2, (reqDims.maxDim + 2.0) / Math.max(2.0, reqDims.minDim + 2.0));
    const ratio = clamp(predW / Math.max(0.5, predH), 1.0 / naturalMaxRatio, naturalMaxRatio);
    const minNeedW = Math.max(info.maxW + 0.6, reqDims.requiredMinW ?? 0);
    const minNeedH = Math.max(info.maxH + 0.6, reqDims.requiredMinH ?? 0);
    const boxW = Math.max(minNeedW, predW * 0.68, Math.sqrt(targetArea * ratio), maxX - minX + 0.5);
    const boxH = Math.max(minNeedH, predH * 0.68, Math.sqrt(targetArea / ratio), maxY - minY + 0.5);

    let preferredEdge: CanonicalBoardEdge | null = edgePrefMap.get(modId) ?? null;
    if (!preferredEdge && info.edgeVotes.size > 0) {
      let bestVotes = 0;
      for (const [edge, votes] of info.edgeVotes.entries()) {
        if (votes > bestVotes) {
          bestVotes = votes;
          preferredEdge = edge;
        }
      }
    }

    const spec: PartitionModuleSpec = {
      moduleId: modId,
      label: moduleLabels[modId] ?? modId,
      refs: info.preds.map((p) => p.ref),
      targetCx: mcx,
      targetCy: mcy,
      footprintAreaMm2: info.sumArea,
      desiredAreaMm2: targetArea,
      minPartDimMm: reqDims.minDim,
      maxPartDimMm: reqDims.maxDim,
      requiredMinWMm: Math.max(reqDims.requiredMinW ?? reqDims.minDim, 1.0),
      requiredMinHMm: Math.max(reqDims.requiredMinH ?? reqDims.minDim, 1.0),
      preferredEdge,
      fixedPoints: fixedPointsByModule.get(modId) ?? [],
    };
    partitionSpecs.push(spec);
    partitionSpecByMod.set(modId, spec);

    rawDrafts.push({
      moduleId: modId,
      label: moduleLabels[modId] ?? modId,
      refs: info.preds.map((p) => p.ref),
      centroidXMm: round3(mcx),
      centroidYMm: round3(mcy),
      regionBox: {
        minXMm: round3(mcx - boxW * 0.5),
        minYMm: round3(mcy - boxH * 0.5),
        maxXMm: round3(mcx + boxW * 0.5),
        maxYMm: round3(mcy + boxH * 0.5),
      },
      estimatedAreaMm2: round3(info.sumArea),
      allocatedAreaMm2: round3(boxW * boxH),
      ...sideMeta,
    });
  }

  // Evaluate multi-candidate partitions: Guillotine (full-board, long-part-safe) + direct legalized Macro boxes
  const anyExplicitFixed = fixedPointsByModule.size > 0;
  const usableBox: RegionBoxMm = {
    minXMm: boardMm.minXMm + margin,
    minYMm: boardMm.minYMm + margin,
    maxXMm: boardMm.maxXMm - margin,
    maxYMm: boardMm.maxYMm - margin,
  };

  const candidates: ScoredPartitionCandidate[] = [];
  const evalCandidate = (strategy: string, boxes: MacroModuleDraftBox[] | null) => {
    if (!boxes || boxes.length !== partitionSpecs.length) return;
    const chk = verifyMacroModuleBoxesFeasibility(boxes, boardMm, {
      edgeMarginMm: margin,
      minModuleGapMm: minGap,
      fixedPointsByModule,
      minPartDimsByModule,
      boardPolygon,
      boardHoles,
      boardOutlineKind: built.meta.boardOutlineKind,
    });
    candidates.push(
      scoreMacroPartitionCandidate(
        strategy,
        boxes,
        partitionSpecByMod,
        interModuleCouplings,
        boardMm,
        margin,
        chk.feasible,
        boardPolygon,
        boardHoles,
      ),
    );
  };

  const directLegalized = legalizeMacroModuleBoxes(rawDrafts, boardMm, {
    edgeMarginMm: margin,
    minModuleGapMm: minGap,
    fixedPointsByModule,
    minPartDimsByModule,
  });
  evalCandidate('macro_refined_legalized', directLegalized);

  if (!anyExplicitFixed && partitionSpecs.length >= 1) {
    evalCandidate('macro_guillotine_auto', buildGuillotinePartition(partitionSpecs, usableBox, minGap, 'auto'));
    if (partitionSpecs.length >= 2) {
      evalCandidate('macro_guillotine_h', buildGuillotinePartition(partitionSpecs, usableBox, minGap, 'horizontal_first'));
      evalCandidate('macro_guillotine_v', buildGuillotinePartition(partitionSpecs, usableBox, minGap, 'vertical_first'));
    }
  }

  const feasibleCands = candidates.filter((c) => c.feasible).sort((a, b) => b.totalScore - a.totalScore);
  let winningCand = feasibleCands[0] ?? candidates[0];
  let modules = winningCand ? winningCand.boxes : directLegalized;
  let winningStrategy = winningCand?.strategy ?? 'macro_refined_legalized';

  // Optional Rust `LEGALIZE` check on module macro bounding boxes:
  // Pass un-inset `boardMm` with `edgeClearanceNm = margin` (eliminating double-inset!) and only accept
  // Rust adjustments when they improve polygon containment or preserve edgeComplianceScore & totalScore.
  let legalizedByRust = false;
  const preRustScore = scoreMacroPartitionCandidate(
    winningStrategy,
    modules,
    partitionSpecByMod,
    interModuleCouplings,
    boardMm,
    margin,
    true,
    boardPolygon,
    boardHoles,
  );
  const preRustFeasible = verifyMacroModuleBoxesFeasibility(modules, boardMm, {
    edgeMarginMm: margin,
    minModuleGapMm: minGap,
    fixedPointsByModule,
    minPartDimsByModule,
    boardPolygon,
    boardHoles,
    boardOutlineKind: built.meta.boardOutlineKind,
  }).feasible;
  if (opts.legalizeWithRust !== false && modules.length >= 2) {
    try {
      const rustRes = await legalizePcbLayoutWithRustWorker({
        usable: {
          minXNm: Math.round(boardMm.minXMm * 1e6),
          minYNm: Math.round(boardMm.minYMm * 1e6),
          maxXNm: Math.round(boardMm.maxXMm * 1e6),
          maxYNm: Math.round(boardMm.maxYMm * 1e6),
        },
        ...(boardPolygon && boardPolygon.length >= 3 && built.meta.boardOutlineKind !== 'rect'
          ? { outerPolygon: boardPolygon, ...(boardHoles?.length ? { holes: boardHoles } : {}) }
          : {}),
        edgeClearanceNm: Math.round(margin * 1e6),
        partClearanceNm: Math.round(minGap * 1e6),
        gridNm: 100_000,
        obstacles: [],
        parts: modules.map((m) => {
          const hw = Math.max(250_000, Math.round(((m.regionBox.maxXMm - m.regionBox.minXMm) * 1e6) / 2));
          const hh = Math.max(250_000, Math.round(((m.regionBox.maxYMm - m.regionBox.minYMm) * 1e6) / 2));
          const hasFixedParts = (fixedPointsByModule.get(m.moduleId)?.length ?? 0) > 0;
          return {
            id: m.moduleId,
            proposedOrigin: { xNm: Math.round(m.centroidXMm * 1e6), yNm: Math.round(m.centroidYMm * 1e6) },
            proposedPose: 0,
            legalPoseMask: 1,
            locked: hasFixedParts,
            isThroughHole: false,
            localCourtyard: { minXNm: -hw, minYNm: -hh, maxXNm: hw, maxYNm: hh },
            allowBottomFlip: false,
            pads: [],
          };
        }),
      });
      if (rustRes && rustRes.status === 'feasible' && rustRes.placements.length === modules.length) {
        const byId = new Map(rustRes.placements.map((p) => [p.id, p]));
        const allCovered = modules.every((m) => byId.has(m.moduleId));
        if (allCovered) {
          const candidateModules = modules.map((m) => {
            const p = byId.get(m.moduleId)!;
            const rb: RegionBoxMm = {
              minXMm: round3(p.worldCourtyard.minXNm / 1e6),
              minYMm: round3(p.worldCourtyard.minYNm / 1e6),
              maxXMm: round3(p.worldCourtyard.maxXNm / 1e6),
              maxYMm: round3(p.worldCourtyard.maxYNm / 1e6),
            };
            return {
              ...m,
              centroidXMm: round3(p.origin.xNm / 1e6),
              centroidYMm: round3(p.origin.yNm / 1e6),
              regionBox: rb,
              allocatedAreaMm2: round3((rb.maxXMm - rb.minXMm) * (rb.maxYMm - rb.minYMm)),
            };
          });
          const rustCheck = verifyMacroModuleBoxesFeasibility(candidateModules, boardMm, {
            edgeMarginMm: margin,
            minModuleGapMm: minGap,
            fixedPointsByModule,
            minPartDimsByModule,
            boardPolygon,
            boardHoles,
            boardOutlineKind: built.meta.boardOutlineKind,
          });
          if (rustCheck.feasible) {
            const rustScore = scoreMacroPartitionCandidate(
              winningStrategy,
              candidateModules,
              partitionSpecByMod,
              interModuleCouplings,
              boardMm,
              margin,
              true,
              boardPolygon,
              boardHoles,
            );
            const preservesEdgePrefs = rustScore.edgeComplianceScore >= preRustScore.edgeComplianceScore - 1e-6;
            const nonDegrading = rustScore.totalScore >= preRustScore.totalScore - 1.5;
            if (!preRustFeasible || (preservesEdgePrefs && nonDegrading)) {
              modules = candidateModules;
              legalizedByRust = true;
            }
          }
        }
      }
    } catch {
      // Fall through to final feasibility check on JS-legalized boxes
    }
  }

  // Final hard feasibility check on EVERY branch before returning a lockable draft (P1-13)
  const finalCheck = verifyMacroModuleBoxesFeasibility(modules, boardMm, {
    edgeMarginMm: margin,
    minModuleGapMm: minGap,
    fixedPointsByModule,
    minPartDimsByModule,
    boardPolygon,
    boardHoles,
    boardOutlineKind: built.meta.boardOutlineKind,
  });
  if (!finalCheck.feasible) {
    return {
      ok: false,
      status: 'geometry_infeasible',
      reason: `Macro 区域合法化后几何不可行：${finalCheck.reasons.join('；')}`,
      issues: finalCheck.reasons,
    };
  }

  const finalScore = scoreMacroPartitionCandidate(
    winningStrategy,
    modules,
    partitionSpecByMod,
    interModuleCouplings,
    boardMm,
    margin,
    true,
    boardPolygon,
    boardHoles,
  );

  const enrichedModules: MacroModuleDraftBox[] = modules.map((m) => {
    const sideMeta = sideMetaByMod.get(m.moduleId);
    return sideMeta ? { ...m, ...sideMeta } : m;
  });

  const rawRectAvailArea = Math.max(0.01, availW * availH);
  const holesAreaMm2 = (boardHoles ?? []).reduce((s, h) => s + polygonAreaMm2(h), 0);
  const availBoardArea =
    boardPolygon && boardPolygon.length >= 3 && built.meta.boardOutlineKind !== 'rect'
      ? Math.max(0.01, Math.min(rawRectAvailArea, polygonAreaMm2(boardPolygon) - holesAreaMm2))
      : Math.max(0.01, rawRectAvailArea - holesAreaMm2);
  const singleSideDensityPct = round3((totalCompArea / availBoardArea) * 100);

  return {
    ok: true,
    status: 'ok',
    advice: {
      modelId: 'macro',
      latencyMs,
      providerUsed,
      usedSchematicPriors: hasSch,
      boardMm,
      componentPredictions,
      modules: enrichedModules,
      legalizedByRust,
      singleSideDensityPct,
      assemblySides: effectiveAssemblySides,
      metrics: {
        strategy: winningStrategy,
        refinerSteps: refinerStepsRun,
        meanDecoupMm: refinerMeanDecoupMm,
        overlapRatio: refinerOverlapRatio,
        macroCrossings: finalScore.macroCrossings,
        weightedManhattanMm: finalScore.weightedManhattanMm,
        candidatesEvaluated: candidates.length,
      },
      ...(advisorWarnings.length > 0 ? { warnings: advisorWarnings } : {}),
    },
  };
}

/**
 * Run `Macro` (`BoardFlow-HG v2.1 Compact`) ONNX inference on a PCB `Scene`, returning
 * per-component predictions and legalized module region drafts.
 *
 * Strictly graceful degradation: returns `null` (never throws) when Python/ORT or the model
 * is unavailable, disabled, or inference/geometry fails. Use `runMacroFloorplanAdvisorDetailed`
 * when callers need explicit failure diagnostics (`unavailable` vs `inference_error` vs `geometry_infeasible`).
 */
export async function runMacroFloorplanAdvisor(
  scene: Scene,
  opts: MacroFloorplanAdvisorOptions = {},
): Promise<MacroFloorplanAdvice | null> {
  try {
    const detailed = await runMacroFloorplanAdvisorDetailed(scene, opts);
    return detailed.ok ? detailed.advice : null;
  } catch {
    return null;
  }
}
