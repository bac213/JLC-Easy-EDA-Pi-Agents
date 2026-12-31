import type { EdaBridge } from '../../bridge/edaBridge.js';
import {
  type BBox,
  bboxesOverlap,
  dirVectorFromRotation,
  estimateComponentTextBBoxes,
  expandBBox,
  normalizeRotation90,
  type Point2D,
  pointOnSegment,
  roundHalf,
  type RouteEndpoint,
  SCHEMATIC_GRID,
  segmentIntersectsRect,
  segmentsCollinearOverlap,
  segmentsFormUnintendedJunction,
} from '../edaGeometry.js';
import { ensureTargetSchematicPage, fetchAllSchematicComponents, fetchAllSchematicWires } from '../edaInspectService.js';
import { classifyPowerOrGroundNet } from '../schNetClassifier.js';
import {
  extractRawWireSegments,
  extractSubPartUnitIndex,
  fetchPinsForPrimitive,
  parseCoordEndpoint,
  type PinLocation,
  snapGrid,
  str,
} from './geometryAndDevices.js';

// ============================================================================
// 2. eda_sch_connect: Obstacle-aware orthogonal wires + multi-pin bus trunk flags/ports
// ============================================================================

export interface WireSpecInput {
  from: string;
  to: string;
  net?: string;
  /** Optional override for displaying the blue wire net name on this wire (default: false — all wires render as clean unnamed green wires; net names live on NetPort/NetFlag symbols unless explicitly set true). */
  show_label?: boolean;
  style?: 'L_HV' | 'L_VH' | 'direct';
}

export interface FlagSpecInput {
  /** Single pin ref, e.g. 'U1.2' */
  pin?: string;
  /** Multiple pins to bus-trunk together with ONE shared Power/GND/NET symbol, e.g. ['J1.1','J1.2','J1.3','J1.4','J1.B1A12'] */
  pins?: string[];
  /** Explicit coordinate anchor `"x,y"` (places the power/ground symbol directly at `(x,y)`, default `stub=0`) */
  at?: string;
  /** Existing wire primitiveId to tap onto (places the symbol on the midpoint of that wire's longest segment, default `stub=0`) */
  on_wire?: string;
  net: string;
  type?: 'VCC' | 'GND' | 'AGND' | 'PGND' | 'NET';
  stub?: number;
  /** Optional vertical L-bend after horizontal stub (+Y upward for VCC/top GND, -Y downward for GND), e.g. -50 or 40 */
  bend_y?: number;
  /** Explicit forced symbol orientation ('up' | 'down' | 'left' | 'right'); strictly honored without auto-override! */
  orientation?: 'up' | 'down' | 'left' | 'right';
  rotation?: number;
}

export function orientationToWireDir(o?: string): 0 | 90 | 180 | 270 | undefined {
  const k = typeof o === 'string' ? o.trim().toLowerCase() : '';
  if (k === 'right') return 0;
  if (k === 'up') return 90;
  if (k === 'left') return 180;
  if (k === 'down') return 270;
  return undefined;
}

export interface PortSpecInput {
  /** Single pin ref */
  pin?: string;
  /** Multiple pins sharing one trunk & port */
  pins?: string[];
  net: string;
  dir?: 'IN' | 'OUT' | 'BI';
  stub?: number;
  rotation?: number;
}

export interface SignalNetSpecInput {
  /** Optional signal net name (e.g. 'CC1', 'I2C_SDA'); omitted for unnamed local multi-pin nets */
  net?: string;
  /** Optional override for displaying the blue wire net name on this wire (default: false — all wires render as clean unnamed green wires unless explicitly set true). */
  show_label?: boolean;
  /** 2+ pin refs (or coordinate endpoints) to connect into one shared trunk & T-junction net */
  pins: string[];
}

/**
 * Decide whether a physical wire should automatically display its blue net-name text on the canvas.
 * Policy: ALL wires default to unnamed clean green lines (`false`). Network identity is conveyed by
 * `NetPort` / `NetFlag` symbols; callers that genuinely need an on-wire label must pass `show_label: true`.
 */
export function shouldAutoLabelLocalDirectNet(_netName: string): boolean {
  return false;
}

export interface ConnectSchematicInput {
  target_page?: string;
  wires?: WireSpecInput[];
  /** Declarative multi-pin signal nets (3+ pins routed cleanly as one MST trunk + T-junctions without hand-split bare coords) */
  nets?: SignalNetSpecInput[];
  flags?: FlagSpecInput[];
  ports?: PortSpecInput[];
  /** Pins intentionally left unconnected (marks official EasyEDA Pro No-Connect X via SCH_SourcePin.setNoConnect / sch_PrimitivePin.modify) */
  no_connect?: string[];
  /** Optional toggle for live post-connect `Draft-Judge` micro-critic (default: true; degrades silently if ORT unavailable) */
  use_draft_judge?: boolean;
}

export function inferFlagType(net: string, explicit?: FlagSpecInput['type']): 'VCC' | 'GND' | 'AGND' | 'PGND' | 'NET' {
  const railKind = classifyPowerOrGroundNet(net);
  if (explicit) {
    // Enforce schematic standard: Power/GND rails must NEVER be downgraded to plain NET text labels
    if (explicit === 'NET' && railKind) return railKind;
    return explicit;
  }
  return railKind ?? 'NET';
}

export function estimateFlagBBox(
  kind: 'VCC' | 'GND' | 'AGND' | 'PGND',
  fx: number,
  fy: number,
  rot: number,
  netName?: string,
): BBox {
  const deg = normalizeRotation90(rot);
  // Verified on live EasyEDA Pro:
  // Ground: 0° points DOWN, 90° points RIGHT, 180° points UP, 270° points LEFT
  // Power:  0° points UP,   90° points LEFT,  180° points DOWN, 270° points RIGHT
  if (kind === 'VCC') {
    const nameLen = str(netName).trim().length;
    // Power label (e.g. "VBUS_5V", "VDD_3V3") is centered above the T-bar (~6 units/char)
    const halfW = nameLen > 0 ? Math.max(12, Math.ceil(nameLen * 3.2) + 4) : 12;
    const reach = nameLen > 0 ? Math.max(24, Math.ceil(nameLen * 5.5) + 14) : 24;
    if (deg === 0) return { minX: fx - halfW, minY: fy - 2, maxX: fx + halfW, maxY: fy + 24 };
    if (deg === 180) return { minX: fx - halfW, minY: fy - 24, maxX: fx + halfW, maxY: fy + 2 };
    if (deg === 90) return { minX: fx - reach, minY: fy - 12, maxX: fx + 2, maxY: fy + 12 };
    return { minX: fx - 2, minY: fy - 12, maxX: fx + reach, maxY: fy + 12 };
  }
  if (deg === 0) return { minX: fx - 12, minY: fy - 24, maxX: fx + 12, maxY: fy + 2 };
  if (deg === 180) return { minX: fx - 12, minY: fy - 2, maxX: fx + 12, maxY: fy + 24 };
  if (deg === 90) return { minX: fx - 2, minY: fy - 12, maxX: fx + 24, maxY: fy + 12 };
  return { minX: fx - 24, minY: fy - 12, maxX: fx + 2, maxY: fy + 12 };
}

/**
 * Measured on live EasyEDA Pro with the name-showing `OUT` / `BI` devices (region render, 3.57 px/unit):
 * - the port body ends ~40 units from the pin origin along wireDir and is ±5.3 units tall;
 * - the net name is drawn BEYOND the body and rotates WITH the port (still along wireDir):
 *   it starts 45 units out for OUT (40 for BI), advances ~5.92 units per character
 *   (26 uppercase chars = 153 units wide) and stays within ±3.1 units, i.e. inside the body height.
 * So the avoidance box has to grow with the net name, otherwise long names run into neighbouring
 * ports, pins and component bodies. Without a name the historical 50-unit body box is kept.
 */
const PORT_BODY_REACH = 50;
const PORT_NAME_START = 45;
const PORT_NAME_CHAR_WIDTH = 6;

/** EDA's default `Netport-OUT` / `Netport-BI` devices draw no net name; every other port device does. */
export function netPortDeviceHidesName(componentName: string): boolean {
  return /^netport-(out|bi)$/i.test(componentName.trim());
}

export function estimatePortBBox(wireDir: number, px: number, py: number, netName?: string): BBox {
  const dir = normalizeRotation90(wireDir);
  const nameLen = str(netName).length;
  const reach =
    nameLen > 0
      ? Math.max(PORT_BODY_REACH, PORT_NAME_START + PORT_NAME_CHAR_WIDTH * nameLen)
      : PORT_BODY_REACH;
  // Real EasyEDA Pro NetPort pentagon/diamond is ~50 units long along wireDir:
  // - Horizontal (0°/180°): ~9 units tall (±4.5), so two adjacent 10-mil pitch pins (e.g. UART_TX & UART_RX)
  //   sit cleanly parallel without falsely colliding.
  // - Vertical (90°/270°): diamond/pentagon body + rotated net label is ~12-13 units wide (±6.5), so two
  //   vertical ports only 10 units apart (e.g. C27.1@760 vs R13.2@770) are detected as colliding!
  if (dir === 0) return { minX: px - 2, minY: py - 4.5, maxX: px + reach, maxY: py + 4.5 };
  if (dir === 180) return { minX: px - reach, minY: py - 4.5, maxX: px + 2, maxY: py + 4.5 };
  if (dir === 90) return { minX: px - 6.5, minY: py - 2, maxX: px + 6.5, maxY: py + reach };
  return { minX: px - 6.5, minY: py - reach, maxX: px + 6.5, maxY: py + 2 };
}


export function inferPortWireDir(componentName: string, storedRot: number): 0 | 90 | 180 | 270 {
  const rot = normalizeRotation90(storedRot);
  // Empirically verified on live EasyEDA Pro:
  // Netport-IN has its pin on the RIGHT (body extending LEFT) at storedRot=0 — 180° opposite to OUT/BI!
  if (/netport-in\b/i.test(componentName)) {
    return normalizeRotation90(rot + 180);
  }
  return rot;
}

export function segIntersectsBox(a: Point2D, b: Point2D, box: BBox): boolean {
  const minX = Math.min(a.x, b.x);
  const maxX = Math.max(a.x, b.x);
  const minY = Math.min(a.y, b.y);
  const maxY = Math.max(a.y, b.y);
  return maxX > box.minX && minX < box.maxX && maxY > box.minY && minY < box.maxY;
}

export function flagIdentFromKind(kind: 'VCC' | 'GND' | 'AGND' | 'PGND'): 'Power' | 'Ground' | 'AnalogGround' | 'ProtectGround' {
  if (kind === 'AGND') return 'AnalogGround';
  if (kind === 'PGND') return 'ProtectGround';
  if (kind === 'GND') return 'Ground';
  return 'Power';
}

/**
 * Compute EasyEDA Pro stored (CCW) rotation so a Power/Ground symbol extends strictly
 * ALONG `wireDir` (0=right, 90=up, 180=left, 270=down) outward from the wire endpoint.
 * Verified on live EasyEDA Pro via getAllPinsByPrimitiveId:
 *   Ground: 0°=down(270), 90°=right(0), 180°=up(90), 270°=left(180)  => (wireDir + 90) % 360
 *   Power:  0°=up(90),   90°=left(180), 180°=down(270), 270°=right(0) => (wireDir + 270) % 360
 */
export function flagRotationAlongWire(
  kind: 'VCC' | 'GND' | 'AGND' | 'PGND',
  wireDir: number,
): 0 | 90 | 180 | 270 {
  const dir = normalizeRotation90(wireDir);
  return kind === 'VCC' ? normalizeRotation90(dir + 270) : normalizeRotation90(dir + 90);
}

/**
 * Compute EasyEDA Pro stored (CCW) rotation so a NetPort (`IN`/`OUT`/`BI`) extends strictly
 * ALONG `wireDir` (0=right, 90=up, 180=left, 270=down) outward from the wire endpoint.
 * Verified on live EasyEDA Pro via getAllPinsByPrimitiveId:
 *   Netport-BI / Netport-OUT: 0°=right(0), 90°=up(90), 180°=left(180), 270°=down(270) => wireDir
 *   Netport-IN:               0°=left(180), 90°=down(270), 180°=right(0), 270°=up(90) => (wireDir + 180) % 360
 */
export function portRotationAlongWire(
  dir: 'IN' | 'OUT' | 'BI',
  wireDir: number,
): 0 | 90 | 180 | 270 {
  const d = normalizeRotation90(wireDir);
  return dir === 'IN' ? normalizeRotation90(d + 180) : d;
}

export function snapBetween(val: number, minVal: number, maxVal: number, grid = 5): number {
  const snapped = snapGrid(val, grid);
  if (snapped >= minVal - 0.01 && snapped <= maxVal + 0.01) return snapped;
  return roundHalf(val);
}

/**
 * EasyEDA Pro ships several "network port" library devices per direction, and the DEFAULT bindings
 * (`Netport-OUT` / `Netport-BI`) render the port WITHOUT its net name — only IN showed a name.
 * Verified on live EasyEDA Pro:
 * - devices named exactly `OUT` / `BI` (description `netport-out` / `netport-bi`, system library
 *   0819f05c4eef4c71ace90d822a990e87) render the net name AND keep the same arrow / hexagon shape;
 * - `sch_PrimitiveComponent.getAllPinsByPrimitiveId` reports identical pin offset/direction
 *   (stored rot 0 -> pin rot 180, stored rot 270 -> pin rot 90), so `portRotationAlongWire`,
 *   `inferPortWireDir` and `estimatePortBBox` stay valid;
 * - `sch_PrimitiveComponent.setNetPortComponentUuid_<DIR>` needs the FULL `lib_Device.search` entry:
 *   a bare `{ libraryUuid, uuid }` fails with "获取器件详情失败".
 * The binding is an EDA-side global default per direction, so it is re-applied before creating ports
 * instead of relying on a one-off setting surviving an EDA restart.
 */
const NAME_VISIBLE_NETPORT_KEYWORDS = ['网络端口', 'netport-out', 'netport-bi', 'Netport'];

let nameVisibleNetPortDevices: Partial<Record<'OUT' | 'BI', Record<string, unknown>>> | null = null;

async function resolveNameVisibleNetPortDevices(
  bridge: EdaBridge,
): Promise<Partial<Record<'OUT' | 'BI', Record<string, unknown>>>> {
  if (nameVisibleNetPortDevices) return nameVisibleNetPortDevices;
  const byUuid = new Map<string, Record<string, unknown>>();
  for (const keyword of NAME_VISIBLE_NETPORT_KEYWORDS) {
    try {
      const raw = (await bridge.callEda('lib_Device.search', [keyword], 8000)) as unknown;
      const wrapped = raw as Record<string, unknown> | undefined;
      const list = Array.isArray(raw)
        ? (raw as unknown[])
        : Array.isArray(wrapped?.data)
          ? (wrapped?.data as unknown[])
          : [];
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        const uuid = str(rec.uuid);
        if (uuid) byUuid.set(uuid, rec);
      }
    } catch {
      // Non-fatal: one keyword may fail; keep hits from the other keywords
    }
  }
  const pick = (dir: 'OUT' | 'BI'): Record<string, unknown> | undefined => {
    const descRe = dir === 'OUT' ? /netport-?out/i : /netport-?bi/i;
    return [...byUuid.values()].find(
      (it) =>
        (str(it.symbolName) === dir || str(it.name) === dir) && descRe.test(str(it.description)),
    );
  };
  const resolved = { OUT: pick('OUT'), BI: pick('BI') };
  // Cache only a complete resolution, so a partial/offline library is retried on the next call.
  if (resolved.OUT && resolved.BI) nameVisibleNetPortDevices = resolved;
  return resolved;
}

const TRANSIENT_PORT_BIND_ERROR_RE =
  /SESSION_DEAD|render is gone|REQUEST_TIMEOUT|timed\s*out|超时|closed|disconnected|EPIPE|进程断开/i;

/**
 * Point EasyEDA Pro's OUT / BI net-port defaults at the name-showing devices.
 * Retries transient CLI/session blips (e.g. SESSION_DEAD during renderer reload) so OUT/BI
 * ports never silently downgrade to EasyEDA's nameless default symbol.
 * Never throws: a permanent failure still downgrades with a warning.
 */
export async function ensureNameShowingNetPortBindings(
  bridge: EdaBridge,
  dirs: Array<'OUT' | 'BI'>,
): Promise<{ applied: Array<'OUT' | 'BI'>; warnings: string[] }> {
  const applied: Array<'OUT' | 'BI'> = [];
  const warnings: string[] = [];
  const wanted = Array.from(new Set(dirs));
  if (wanted.length === 0) return { applied, warnings };
  let devices = await resolveNameVisibleNetPortDevices(bridge);
  // If any requested direction missed (e.g. transient SESSION_DEAD during lib_Device.search), retry search once.
  if (wanted.some((d) => !devices[d])) {
    devices = await resolveNameVisibleNetPortDevices(bridge);
  }
  const bindOne = async (dir: 'OUT' | 'BI', entry: Record<string, unknown>): Promise<boolean> => {
    const retryDelaysMs = [350, 700];
    let lastErr: unknown;
    for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
      try {
        await bridge.callEda(`sch_PrimitiveComponent.setNetPortComponentUuid_${dir}`, [entry], 8000);
        return true;
      } catch (err) {
        lastErr = err;
        const msg = err instanceof Error ? err.message : String(err);
        if (attempt < retryDelaysMs.length && TRANSIENT_PORT_BIND_ERROR_RE.test(msg)) {
          await new Promise((r) => setTimeout(r, retryDelaysMs[attempt]));
          continue;
        }
        break;
      }
    }
    warnings.push(
      `绑定名称可见的 ${dir} 端口器件失败：${lastErr instanceof Error ? lastErr.message : String(lastErr)}`,
    );
    return false;
  };
  for (const dir of wanted) {
    const entry = devices[dir];
    if (!entry) {
      warnings.push(
        `未找到名称可见的 ${dir} 端口器件（lib_Device.search 未命中），本次 ${dir} 端口沿用 EDA 当前默认器件，网络名可能不显示`,
      );
      continue;
    }
    if (await bindOne(dir, entry)) {
      applied.push(dir);
    }
  }
  return { applied, warnings };
}

/**
 * Create a schematic NetPort and verify on readback that EasyEDA Pro did NOT draw a
 * nameless default `Netport-OUT` / `Netport-BI` symbol. If a nameless symbol is detected,
 * re-apply `ensureNameShowingNetPortBindings` and recreate the port once cleanly.
 */
export async function createNetPortWithVisibleName(
  bridge: EdaBridge,
  dir: 'IN' | 'OUT' | 'BI',
  net: string,
  x: number,
  y: number,
  edaCreateRot: number,
  mirror = false,
  timeoutMs = 8000,
): Promise<Record<string, unknown> | undefined> {
  const created = (await bridge.callEda(
    'sch_PrimitiveComponent.createNetPort',
    [dir, net, x, y, edaCreateRot, mirror],
    timeoutMs,
  )) as Record<string, unknown> | undefined;
  if (dir === 'IN' || !created) return created;

  const createdName = str(created.name) || str(created.componentName) || str(created.symbolName);
  const createdPid = str(created.primitiveId);
  if (!createdName || !netPortDeviceHidesName(createdName)) {
    return created;
  }

  // EasyEDA Pro silently rendered the nameless default Netport-OUT / Netport-BI -> rebind and recreate once!
  const rebound = await ensureNameShowingNetPortBindings(bridge, [dir]);
  if (!rebound.applied.includes(dir)) {
    return created;
  }
  if (createdPid) {
    try {
      await bridge.callEda('sch_PrimitiveComponent.delete', [[createdPid]], 8000);
    } catch {
      try {
        await bridge.callEda('sch_PrimitiveComponent.delete', [createdPid], 8000);
      } catch {
        return created;
      }
    }
  }
  return (await bridge.callEda(
    'sch_PrimitiveComponent.createNetPort',
    [dir, net, x, y, edaCreateRot, mirror],
    timeoutMs,
  )) as Record<string, unknown> | undefined;
}

export interface ManualWireSpec {
  from: string;
  to: string;
  net?: string;
  show_label?: boolean;
  style?: 'L_HV' | 'L_VH' | 'direct';
}

export interface BatchWireNetGroupResult {
  existingGroup: number[];
  batchGroup: number[];
  groupNet: Map<number, string>;
}

/**
 * Order-independent batch-level net grouping (Union-Find) across:
 *   - existing canvas wire segments
 *   - all incoming batch wire specs (including shared endpoints AND interior T-junctions on orthogonal segments)
 *   - incoming batch flag / port anchors
 * Eliminates array-order sensitivity (e.g. drawing 4 EH stubs before their vertical bus) and false same-net short alarms.
 */
export function buildBatchWireNetGroups(
  existingWires: ReadonlyArray<{ a: Point2D; b: Point2D; net?: string }>,
  batchWires: ReadonlyArray<{
    fromEp: Point2D | null;
    toEp: Point2D | null;
    fromIsBareCoord?: boolean;
    toIsBareCoord?: boolean;
    net?: string;
  }>,
  batchAnchors: ReadonlyArray<{ pt: Point2D; net?: string }> = [],
): BatchWireNetGroupResult {
  const E = existingWires.length;
  const B = batchWires.length;
  const N = E + B;
  const parent = Array.from({ length: N }, (_, i) => i);
  const compNet = new Map<number, string>();

  const normNet = (n?: string) => {
    const t = n?.trim().toUpperCase();
    return t ? t : undefined;
  };
  for (let i = 0; i < E; i++) {
    const n = normNet(existingWires[i].net);
    if (n) compNet.set(i, n);
  }
  for (let i = 0; i < B; i++) {
    const n = normNet(batchWires[i].net);
    if (n) compNet.set(E + i, n);
  }

  const find = (x: number): number => {
    let r = x;
    while (parent[r] !== r) r = parent[r];
    let c = x;
    while (parent[c] !== r) {
      const nxt = parent[c];
      parent[c] = r;
      c = nxt;
    }
    return r;
  };

  const tryUnion = (u: number, v: number): boolean => {
    const ru = find(u);
    const rv = find(v);
    if (ru === rv) return true;
    const nu = compNet.get(ru);
    const nv = compNet.get(rv);
    if (nu && nv && nu !== nv) return false;
    parent[rv] = ru;
    if (!nu && nv) compNet.set(ru, nv);
    compNet.delete(rv);
    return true;
  };

  const assignNet = (u: number, net: string): void => {
    const r = find(u);
    if (!compNet.has(r)) compNet.set(r, net);
  };

  const ptEq = (a: Point2D, b: Point2D, eps = 0.5) =>
    Math.abs(a.x - b.x) <= eps && Math.abs(a.y - b.y) <= eps;
  const isOrtho = (a: Point2D, b: Point2D) =>
    Math.abs(a.x - b.x) <= 0.5 || Math.abs(a.y - b.y) <= 0.5;

  interface NodeSeg {
    a: Point2D;
    b: Point2D;
    ortho: boolean;
    isExisting: boolean;
    aBare: boolean;
    bBare: boolean;
    pureCoordOrtho: boolean;
  }

  const segs: Array<NodeSeg | null> = [];
  for (let i = 0; i < E; i++) {
    const w = existingWires[i];
    segs.push({
      a: w.a,
      b: w.b,
      ortho: isOrtho(w.a, w.b),
      isExisting: true,
      aBare: false,
      bBare: false,
      pureCoordOrtho: false,
    });
  }
  for (let i = 0; i < B; i++) {
    const bw = batchWires[i];
    if (!bw.fromEp || !bw.toEp) {
      segs.push(null);
      continue;
    }
    const ortho = isOrtho(bw.fromEp, bw.toEp);
    const aBare = Boolean(bw.fromIsBareCoord);
    const bBare = Boolean(bw.toIsBareCoord);
    segs.push({
      a: bw.fromEp,
      b: bw.toEp,
      ortho,
      isExisting: false,
      aBare,
      bBare,
      pureCoordOrtho: ortho && aBare && bBare,
    });
  }

  // 1. Same explicit net name across all existing + batch wires
  const firstByNet = new Map<string, number>();
  for (let i = 0; i < N; i++) {
    const n = compNet.get(find(i));
    if (!n) continue;
    const prev = firstByNet.get(n);
    if (prev === undefined) firstByNet.set(n, i);
    else tryUnion(prev, i);
  }

  // 2. Geometric connectivity (strictly distinguishing intentional endpoints/T-taps from accidental foreign-wire pass-throughs!):
  //    - Existing <-> Existing: connected if any endpoint lands on the other segment
  //    - Existing <-> Batch: connected ONLY when a BATCH endpoint touches the existing segment (never when a batch wire
  //      merely slices over an existing foreign wire's endpoints from outside!)
  //    - Batch <-> Batch: connected if they share an endpoint, OR a BARE-COORDINATE endpoint of one lands on a
  //      PURE-COORDINATE orthogonal bus segment of the other (never merging unrouted pin-to-pin chords like USB-C D+/D-!)
  for (let i = 0; i < N; i++) {
    const si = segs[i];
    if (!si) continue;
    for (let j = i + 1; j < N; j++) {
      const sj = segs[j];
      if (!sj) continue;

      if (si.isExisting && sj.isExisting) {
        const touch =
          pointOnSegment(si.a, sj.a, sj.b, 0.5) ||
          pointOnSegment(si.b, sj.a, sj.b, 0.5) ||
          pointOnSegment(sj.a, si.a, si.b, 0.5) ||
          pointOnSegment(sj.b, si.a, si.b, 0.5);
        if (touch) tryUnion(i, j);
      } else if (si.isExisting && !sj.isExisting) {
        if (pointOnSegment(sj.a, si.a, si.b, 0.5) || pointOnSegment(sj.b, si.a, si.b, 0.5)) {
          tryUnion(i, j);
        }
      } else if (!si.isExisting && sj.isExisting) {
        if (pointOnSegment(si.a, sj.a, sj.b, 0.5) || pointOnSegment(si.b, sj.a, sj.b, 0.5)) {
          tryUnion(i, j);
        }
      } else {
        const shareEp =
          ptEq(si.a, sj.a) || ptEq(si.a, sj.b) || ptEq(si.b, sj.a) || ptEq(si.b, sj.b);
        const bareTapOnBus =
          (sj.pureCoordOrtho &&
            ((si.aBare && pointOnSegment(si.a, sj.a, sj.b, 0.5)) ||
              (si.bBare && pointOnSegment(si.b, sj.a, sj.b, 0.5)))) ||
          (si.pureCoordOrtho &&
            ((sj.aBare && pointOnSegment(sj.a, si.a, si.b, 0.5)) ||
              (sj.bBare && pointOnSegment(sj.b, si.a, si.b, 0.5))));
        if (shareEp || bareTapOnBus) {
          tryUnion(i, j);
        }
      }
    }
  }

  // 3. Batch flag/port anchors propagate explicit nets and connect wires sharing the same anchor
  for (const anc of batchAnchors) {
    const aNet = normNet(anc.net);
    const touching: number[] = [];
    for (let i = 0; i < N; i++) {
      const si = segs[i];
      if (!si) continue;
      const hits = si.ortho
        ? pointOnSegment(anc.pt, si.a, si.b, 0.5)
        : ptEq(anc.pt, si.a) || ptEq(anc.pt, si.b);
      if (!hits) continue;
      const rNet = compNet.get(find(i));
      if (aNet && rNet && rNet !== aNet) continue;
      touching.push(i);
    }
    if (touching.length > 0) {
      for (let k = 1; k < touching.length; k++) tryUnion(touching[0], touching[k]);
      if (aNet) {
        assignNet(touching[0], aNet);
        const prev = firstByNet.get(aNet);
        if (prev === undefined) firstByNet.set(aNet, touching[0]);
        else tryUnion(prev, touching[0]);
      }
    }
  }

  const existingGroup = Array.from({ length: E }, (_, i) => find(i));
  const batchGroup = Array.from({ length: B }, (_, i) => find(E + i));
  const groupNet = new Map<number, string>();
  for (let i = 0; i < N; i++) {
    const r = find(i);
    const n = compNet.get(r);
    if (n) groupNet.set(r, n);
  }
  return { existingGroup, batchGroup, groupNet };
}

/**
 * Expand declarative multi-pin signal nets (`nets: [{ net, pins }]`) into a minimum-spanning-tree
 * list of wire pairs ordered from closest pins outward so A* routes one shared trunk + clean T-junctions.
 */
export function expandMultiPinSignalNets(
  nets: ReadonlyArray<SignalNetSpecInput>,
  resolveEndpoint: (spec: string) => Point2D | null,
): { wires: WireSpecInput[]; errors: string[] } {
  const wires: WireSpecInput[] = [];
  const errors: string[] = [];

  for (const spec of nets) {
    const netName = spec.net?.trim() || undefined;
    const rawPins = Array.from(
      new Set((Array.isArray(spec.pins) ? spec.pins : []).map((p) => String(p).trim()).filter(Boolean)),
    );
    if (rawPins.length < 2) continue;

    const resolved: Array<{ ref: string; pt: Point2D }> = [];
    for (const ref of rawPins) {
      const pt = resolveEndpoint(ref);
      if (!pt) {
        errors.push(`nets(${netName ?? rawPins.join(',')}): 未找到端点 "${ref}"`);
        continue;
      }
      resolved.push({ ref, pt });
    }
    if (resolved.length < 2) continue;

    // Prim's MST over Manhattan distance starting from the left-most (then top-most) pin
    let startIdx = 0;
    for (let i = 1; i < resolved.length; i++) {
      if (
        resolved[i].pt.x < resolved[startIdx].pt.x - 0.5 ||
        (Math.abs(resolved[i].pt.x - resolved[startIdx].pt.x) <= 0.5 && resolved[i].pt.y > resolved[startIdx].pt.y)
      ) {
        startIdx = i;
      }
    }
    const inTree = new Set<number>([startIdx]);
    const mstEdges: Array<{ u: number; v: number }> = [];
    while (inTree.size < resolved.length) {
      let bestU = -1;
      let bestV = -1;
      let bestDist = Infinity;
      for (const u of inTree) {
        for (let v = 0; v < resolved.length; v++) {
          if (inTree.has(v)) continue;
          const d =
            Math.abs(resolved[u].pt.x - resolved[v].pt.x) +
            Math.abs(resolved[u].pt.y - resolved[v].pt.y);
          if (d < bestDist) {
            bestDist = d;
            bestU = u;
            bestV = v;
          }
        }
      }
      if (bestU < 0 || bestV < 0) break;
      inTree.add(bestV);
      mstEdges.push({ u: bestU, v: bestV });
    }
    // Attach the net label to the edge with the widest horizontal span (breaking ties by
    // Manhattan length) so 3+ pin nets never attach their only label onto a short vertical stub.
    let labelEdgeIdx = 0;
    if (netName && mstEdges.length > 1) {
      let bestDx = -1;
      let bestSpan = -1;
      for (let i = 0; i < mstEdges.length; i++) {
        const a = resolved[mstEdges[i].u].pt;
        const b = resolved[mstEdges[i].v].pt;
        const dx = Math.abs(b.x - a.x);
        const span = dx + Math.abs(b.y - a.y);
        if (dx > bestDx + 0.5 || (Math.abs(dx - bestDx) <= 0.5 && span > bestSpan + 0.5)) {
          bestDx = dx;
          bestSpan = span;
          labelEdgeIdx = i;
        }
      }
    }
    for (let i = 0; i < mstEdges.length; i++) {
      const { u, v } = mstEdges[i];
      wires.push({
        from: resolved[u].ref,
        to: resolved[v].ref,
        ...(netName && i === labelEdgeIdx
          ? {
              net: netName,
              ...(spec.show_label !== undefined ? { show_label: spec.show_label } : {}),
            }
          : {}),
      });
    }
  }
  return { wires, errors };
}

/**
 * Iteratively prune dead leaf stub segments rooted at `deadTips` (e.g. a deleted flag/port anchor or an
 * over-extended bare-coord trunk tip) from a multi-segment polyline, stopping at the first junction
 * (degree >= 2) or any surviving anchor.
 */
export function pruneDeadStubSegmentsFromPolyline(
  segs: ReadonlyArray<[Point2D, Point2D]>,
  deadTips: ReadonlyArray<Point2D>,
  survivingAnchors: ReadonlyArray<Point2D>,
  eps = 0.8,
): { kept: Array<[Point2D, Point2D]>; prunedCount: number } {
  const ptEq = (a: Point2D, b: Point2D) => Math.abs(a.x - b.x) <= eps && Math.abs(a.y - b.y) <= eps;
  const ptKey = (p: Point2D) => `${roundHalf(p.x)},${roundHalf(p.y)}`;
  const isSurviving = (p: Point2D) => survivingAnchors.some((a) => ptEq(p, a));

  // Step 1: Split EasyEDA-merged collinear segments at ALL interior junctions/anchors/deadTips so a single
  // merged rail `[Pin1 -> Pin2 -> DeletedFlag]` cleanly splits into `[Pin1 -> Pin2]` + `[Pin2 -> DeletedFlag]`!
  const splitCandidates: Point2D[] = [];
  for (const p of survivingAnchors) splitCandidates.push({ x: roundHalf(p.x), y: roundHalf(p.y) });
  for (const p of deadTips) splitCandidates.push({ x: roundHalf(p.x), y: roundHalf(p.y) });
  for (const [a, b] of segs) {
    splitCandidates.push({ x: roundHalf(a.x), y: roundHalf(a.y) });
    splitCandidates.push({ x: roundHalf(b.x), y: roundHalf(b.y) });
  }

  let active: Array<[Point2D, Point2D]> = [];
  for (const [rawA, rawB] of segs) {
    const a: Point2D = { x: roundHalf(rawA.x), y: roundHalf(rawA.y) };
    const b: Point2D = { x: roundHalf(rawB.x), y: roundHalf(rawB.y) };
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len < 0.05) continue;
    const interior: Array<{ pt: Point2D; t: number }> = [];
    for (const c of splitCandidates) {
      if (ptEq(c, a) || ptEq(c, b)) continue;
      if (!pointOnSegment(c, a, b, eps)) continue;
      const t = ((c.x - a.x) * (b.x - a.x) + (c.y - a.y) * (b.y - a.y)) / (len * len);
      if (t > 0.001 && t < 0.999) {
        if (!interior.some((it) => ptEq(it.pt, c))) {
          interior.push({ pt: c, t });
        }
      }
    }
    if (interior.length === 0) {
      active.push([a, b]);
    } else {
      interior.sort((u, v) => u.t - v.t);
      let prev = a;
      for (const it of interior) {
        if (!ptEq(prev, it.pt)) active.push([prev, it.pt]);
        prev = it.pt;
      }
      if (!ptEq(prev, b)) active.push([prev, b]);
    }
  }

  const currentDead: Point2D[] = deadTips
    .map((t) => ({ x: roundHalf(t.x), y: roundHalf(t.y) }))
    .filter((t) => !isSurviving(t));
  let prunedCount = 0;

  let changed = true;
  while (changed && active.length > 0 && currentDead.length > 0) {
    changed = false;
    // Compute degree of every vertex (including interior T-junction touches from other active segments)
    const vertexDegree = (pt: Point2D, skipIdx: number): number => {
      let deg = 0;
      for (let i = 0; i < active.length; i++) {
        if (i === skipIdx) continue;
        const [a, b] = active[i];
        if (ptEq(pt, a) || ptEq(pt, b) || pointOnSegment(pt, a, b, eps)) {
          deg++;
        }
      }
      return deg;
    };

    const nextActive: Array<[Point2D, Point2D]> = [];
    const nextDead: Point2D[] = [];
    const seenDead = new Set<string>(currentDead.map(ptKey));

    for (let i = 0; i < active.length; i++) {
      const [a, b] = active[i];
      const aDead = currentDead.some((d) => ptEq(a, d)) && !isSurviving(a) && vertexDegree(a, i) === 0;
      const bDead = currentDead.some((d) => ptEq(b, d)) && !isSurviving(b) && vertexDegree(b, i) === 0;
      if (aDead || bDead) {
        // Also ensure no surviving anchor lies strictly inside this leaf segment
        const hasInteriorAnchor = survivingAnchors.some(
          (anc) => !ptEq(anc, a) && !ptEq(anc, b) && pointOnSegment(anc, a, b, eps),
        );
        if (!hasInteriorAnchor) {
          prunedCount++;
          changed = true;
          const other = aDead ? b : a;
          if (!isSurviving(other) && !seenDead.has(ptKey(other))) {
            seenDead.add(ptKey(other));
            nextDead.push(other);
          }
          continue;
        }
      }
      nextActive.push([a, b]);
    }
    active = nextActive;
    for (const nd of nextDead) currentDead.push(nd);
  }

  return { kept: active, prunedCount };
}

export interface ObjectiveVisualOverlapInput {
  obstacles: ReadonlyArray<{
    primitiveId: string;
    ref: string;
    pinCount: number;
    bodyBBox: BBox;
    fullBBox: BBox;
    x?: number;
    y?: number;
    rotation?: number;
    mirror?: boolean;
    displayValue?: string;
    textAnchors?: Parameters<typeof estimateComponentTextBBoxes>[5] extends infer E
      ? E extends { textAnchors?: infer A }
        ? A
        : never
      : never;
    textLabels?: Parameters<typeof estimateComponentTextBBoxes>[5] extends infer E
      ? E extends { liveLabels?: infer L }
        ? L
        : never
      : never;
    pins?: Parameters<typeof estimateComponentTextBBoxes>[5] extends infer E
      ? E extends { pins?: infer P }
        ? P
        : never
      : never;
  }>;
  createdFlags: ReadonlyArray<{ label: string; ownerCompId?: string; anchor?: Point2D; box: BBox }>;
  allFlags?: ReadonlyArray<{ label?: string; id?: string; anchor?: Point2D; box: BBox }>;
  createdPorts: ReadonlyArray<{ net: string; ownerCompId?: string; anchor?: Point2D; box: BBox }>;
  allPorts: ReadonlyArray<{ net?: string; id?: string; anchor?: Point2D; box: BBox }>;
  createdWireSegs: ReadonlyArray<{ a: Point2D; b: Point2D; ownerCompIds: ReadonlySet<string> }>;
}

function shrinkBoxForOverlap(box: BBox, pad: number): BBox | null {
  const minX = box.minX + pad;
  const maxX = box.maxX - pad;
  const minY = box.minY + pad;
  const maxY = box.maxY - pad;
  if (maxX <= minX || maxY <= minY) return null;
  return { minX, minY, maxX, maxY };
}

function sameAnchorPt(a: Point2D | undefined, b: Point2D): boolean {
  return Boolean(a && Math.abs(a.x - b.x) <= 0.6 && Math.abs(a.y - b.y) <= 0.6);
}

/**
 * Objective visual-box overlap detector (reports facts without silently mutating geometry):
 *   1. Newly created flags/ports overlapping foreign component ref/value text boxes
 *   2. Newly drawn wire segments slicing through foreign 2-pin passive text boxes
 *   3. Newly created NetPorts touching/overlapping another NetPort
 *   4. Newly created Flags overlapping another Flag or any NetPort
 *   5. Newly drawn wire segments slicing through an existing/created Flag or NetPort symbol/text interior
 */
export function detectObjectiveVisualOverlaps(input: ObjectiveVisualOverlapInput): string[] {
  const warnings: string[] = [];
  const compTextBoxes: Array<{ primitiveId: string; ref: string; boxes: BBox[]; isTwoPin: boolean }> = [];

  for (const obs of input.obstacles) {
    if (obs.pinCount === 2) {
      compTextBoxes.push({
        primitiveId: obs.primitiveId,
        ref: obs.ref,
        isTwoPin: true,
        boxes: estimateComponentTextBBoxes(
          obs.bodyBBox,
          obs.fullBBox,
          obs.pinCount,
          obs.ref,
          obs.displayValue,
          {
            originX: obs.x,
            originY: obs.y,
            rotation: obs.rotation,
            mirror: obs.mirror,
            textAnchors: obs.textAnchors,
            liveLabels: obs.textLabels,
            pins: obs.pins,
          },
        ),
      });
    }
  }

  const allFlags = input.allFlags ?? input.createdFlags.map((f) => ({ label: f.label, anchor: f.anchor, box: f.box }));

  for (const fl of input.createdFlags) {
    for (const ct of compTextBoxes) {
      if (fl.ownerCompId && ct.primitiveId === fl.ownerCompId) continue;
      if (ct.boxes.some((tb) => bboxesOverlap(fl.box, tb, true))) {
        warnings.push(
          `视觉压字告警: 旗标 ${fl.label} 与邻近器件 ${ct.ref} 的位号/参数文字区重叠，请将器件或旗标拉开 >= 30~40 格。`,
        );
        break;
      }
    }
    const shrunkFl = shrinkBoxForOverlap(fl.box, 1.5);
    if (shrunkFl) {
      for (const other of allFlags) {
        if (other.box === fl.box) continue;
        if (fl.anchor && other.anchor && sameAnchorPt(fl.anchor, other.anchor)) continue;
        const shrunkOther = shrinkBoxForOverlap(other.box, 1.5);
        if (shrunkOther && bboxesOverlap(shrunkFl, shrunkOther, false)) {
          warnings.push(
            `视觉压字告警: 旗标 ${fl.label} 与相邻旗标${other.label ? ` ${other.label}` : ''} 重叠，请合并共享电源干线或拉开器件间距 >= 40 格。`,
          );
          break;
        }
      }
      for (const po of input.allPorts) {
        const shrunkPo = shrinkBoxForOverlap(po.box, 1.0);
        if (shrunkPo && bboxesOverlap(shrunkFl, shrunkPo, false)) {
          warnings.push(
            `视觉压字告警: 旗标 ${fl.label} 与端口${po.net ? ` '${po.net}'` : ''} 重叠，请拉开器件间距或调整引出方向。`,
          );
          break;
        }
      }
    }
  }

  for (const po of input.createdPorts) {
    for (const ct of compTextBoxes) {
      if (po.ownerCompId && ct.primitiveId === po.ownerCompId) continue;
      if (ct.boxes.some((tb) => bboxesOverlap(po.box, tb, true))) {
        warnings.push(
          `视觉压字告警: 端口 '${po.net}' 与器件 ${ct.ref} 的文字区重叠，建议调整端口方向或将 ${ct.ref} 拉开 40~60 格。`,
        );
        break;
      }
    }
    const shrunkPo = shrinkBoxForOverlap(po.box, 0.5);
    for (const other of input.allPorts) {
      if (other.box === po.box) continue;
      if (po.anchor && other.anchor && sameAnchorPt(po.anchor, other.anchor)) continue;
      const otherShrunk = shrinkBoxForOverlap(other.box, 0.5);
      if (shrunkPo && otherShrunk && bboxesOverlap(shrunkPo, otherShrunk, false)) {
        warnings.push(
          `端口拥挤告警: 端口 '${po.net}' 与相邻端口${other.net ? ` '${other.net}'` : ''} 贴边或重叠，请错开引脚引出长度或拉开间距。`,
        );
        break;
      }
    }
    if (shrunkPo) {
      for (const fl of allFlags) {
        const shrunkFl = shrinkBoxForOverlap(fl.box, 1.5);
        if (shrunkFl && bboxesOverlap(shrunkPo, shrunkFl, false)) {
          warnings.push(
            `视觉压字告警: 端口 '${po.net}' 与旗标${fl.label ? ` ${fl.label}` : ''} 重叠，请拉开器件间距或调整引出方向。`,
          );
          break;
        }
      }
    }
  }

  const reportedWireTextRefs = new Set<string>();
  const reportedWirePortHits = new Set<string>();
  for (const ws of input.createdWireSegs) {
    if (Math.hypot(ws.b.x - ws.a.x, ws.b.y - ws.a.y) < 12) continue;
    for (const ct of compTextBoxes) {
      if (!ct.isTwoPin || ws.ownerCompIds.has(ct.primitiveId) || reportedWireTextRefs.has(ct.ref)) continue;
      if (ct.boxes.some((tb) => segmentIntersectsRect(ws.a, ws.b, tb))) {
        reportedWireTextRefs.add(ct.ref);
        warnings.push(
          `视觉压字告警: 新建导线 (${ws.a.x},${ws.a.y})->(${ws.b.x},${ws.b.y}) 穿过了器件 ${ct.ref} 的参数文字区，建议将 ${ct.ref} 或走线错开 30~40 格。`,
        );
      }
    }
    for (const po of input.allPorts) {
      if (sameAnchorPt(po.anchor, ws.a) || sameAnchorPt(po.anchor, ws.b)) continue;
      const inner = shrinkBoxForOverlap(po.box, 2);
      if (inner && segmentIntersectsRect(ws.a, ws.b, inner)) {
        const hitKey = `P:${po.net ?? ''}:${Math.round(po.box.minX)},${Math.round(po.box.minY)}`;
        if (!reportedWirePortHits.has(hitKey)) {
          reportedWirePortHits.add(hitKey);
          warnings.push(
            `导线穿字提示: 导线 (${ws.a.x},${ws.a.y})->(${ws.b.x},${ws.b.y}) 穿过了端口${po.net ? ` '${po.net}'` : ''} 的符号/文字区，建议拉开间距或绕开。`,
          );
        }
      }
    }
  }

  return Array.from(new Set(warnings));
}

/**
 * Clean up hand-split manual `"x,y"` coordinate wire chains inside a single `eda_sch_connect` batch:
 * 1. Snap unanchored off-grid bare coordinates (e.g. `840,512` / `865,255`) consistently onto the 10-grid
 *    when obstacle/short-free, eliminating 2~5 unit stairstep micro-jogs against the 10-grid router.
 * 2. Fold perpendicular pin-drop corners (`Prev -> W` + `W -> Pin` where `W` sits directly above/below a
 *    horizontal pin or left/right of a vertical pin) onto the pin's outward lead coordinate (10 or 20 units
 *    along the pin axis), eliminating 180° hairpin backtracks (`990,512 -> 990,510 -> 970,510 -> 970,490`)
 *    and collapsing redundant overshoot stubs (`870,450 -> 870,260 -> 870,280`).
 */
export interface SnappedWireAxisSegment {
  axis: 'x' | 'y';
  oldVal: number;
  newVal: number;
  spanMin: number;
  spanMax: number;
  net?: string;
}

export function normalizeManualWireChains(
  wires: ManualWireSpec[],
  ctx: {
    resolveEndpoint: (spec: string) => RouteEndpoint | null;
    anchoredPoints: Point2D[];
    bodyObstacles: BBox[];
    forbiddenPins: Point2D[];
    existingWires: Array<{ a: Point2D; b: Point2D; net?: string }>;
  },
): {
  wires: ManualWireSpec[];
  corrections: string[];
  remappedCoords: Map<string, Point2D>;
  snappedSegments: SnappedWireAxisSegment[];
} {
  if (wires.length === 0) {
    return { wires, corrections: [], remappedCoords: new Map(), snappedSegments: [] };
  }

  const fmtCoord = (x: number, y: number) => `${roundHalf(x)},${roundHalf(y)}`;
  const ptEq = (a: Point2D, b: Point2D, eps = 0.5) =>
    Math.abs(a.x - b.x) <= eps && Math.abs(a.y - b.y) <= eps;

  const isAnchored = (p: Point2D): boolean => {
    for (const ap of ctx.anchoredPoints) {
      if (ptEq(p, ap, 0.5)) return true;
    }
    for (const fp of ctx.forbiddenPins) {
      if (ptEq(p, fp, 0.5)) return true;
    }
    for (const w of ctx.existingWires) {
      if (pointOnSegment(p, w.a, w.b, 0.5)) return true;
    }
    return false;
  };

  const segmentBlocked = (
    a: Point2D,
    b: Point2D,
    allowedEndpoints: Point2D[],
    myNetUp?: string,
  ): boolean => {
    if (Math.hypot(a.x - b.x, a.y - b.y) < 0.01) return false;
    for (const obs of ctx.bodyObstacles) {
      const touchesAllowed = allowedEndpoints.some(
        (p) => p.x >= obs.minX - 1 && p.x <= obs.maxX + 1 && p.y >= obs.minY - 1 && p.y <= obs.maxY + 1,
      );
      if (!touchesAllowed && segmentIntersectsRect(a, b, obs)) return true;
    }
    for (const fp of ctx.forbiddenPins) {
      if (allowedEndpoints.some((p) => ptEq(p, fp, 0.5))) continue;
      if (pointOnSegment(fp, a, b, 0.5)) return true;
    }
    for (const ew of ctx.existingWires) {
      if (myNetUp && ew.net && ew.net.toUpperCase() === myNetUp) continue;
      const touchesAllowed = allowedEndpoints.some((p) => pointOnSegment(p, ew.a, ew.b, 0.5));
      if (touchesAllowed) {
        if (segmentsCollinearOverlap(a, b, ew.a, ew.b)) return true;
        continue;
      }
      if (segmentsFormUnintendedJunction(a, b, ew.a, ew.b)) return true;
    }
    return false;
  };

  interface WorkingWire {
    from: string;
    to: string;
    fromCoord: Point2D | null;
    toCoord: Point2D | null;
    origFromPt: Point2D | null;
    origToPt: Point2D | null;
    fromEp: RouteEndpoint | null;
    toEp: RouteEndpoint | null;
    net?: string;
    show_label?: boolean;
    style?: 'L_HV' | 'L_VH' | 'direct';
    dropped?: boolean;
  }

  const working: WorkingWire[] = wires.map((w) => {
    const fc = parseCoordEndpoint(w.from);
    const tc = parseCoordEndpoint(w.to);
    return {
      from: w.from,
      to: w.to,
      fromCoord: fc ? { x: fc.x, y: fc.y } : null,
      toCoord: tc ? { x: tc.x, y: tc.y } : null,
      origFromPt: fc ? { x: fc.x, y: fc.y } : null,
      origToPt: tc ? { x: tc.x, y: tc.y } : null,
      fromEp: ctx.resolveEndpoint(w.from),
      toEp: ctx.resolveEndpoint(w.to),
      net: w.net,
      show_label: w.show_label,
      style: w.style,
    };
  });

  const corrections: string[] = [];
  const remappedCoords = new Map<string, Point2D>();
  const snappedSegments: SnappedWireAxisSegment[] = [];

  // Build connected components of working wires that share bare coordinate endpoints
  const coordKey = (p: Point2D) => `${roundHalf(p.x)},${roundHalf(p.y)}`;
  const activeIndices = () => working.map((_, idx) => idx).filter((idx) => !working[idx].dropped);

  const buildCoordAdjacency = () => {
    const map = new Map<string, number[]>();
    for (const idx of activeIndices()) {
      const w = working[idx];
      if (w.fromCoord) {
        const k = coordKey(w.fromCoord);
        let arr = map.get(k);
        if (!arr) {
          arr = [];
          map.set(k, arr);
        }
        arr.push(idx);
      }
      if (w.toCoord) {
        const k = coordKey(w.toCoord);
        let arr = map.get(k);
        if (!arr) {
          arr = [];
          map.set(k, arr);
        }
        arr.push(idx);
      }
    }
    return map;
  };

  // ---- Pass 1: Per-net-group 10-grid alignment (via order-independent Batch Union-Find, preserving T-junctions!) ----
  const activeIdxList = activeIndices();
  const normUf = buildBatchWireNetGroups(
    [],
    activeIdxList.map((idx) => ({
      fromEp: working[idx].fromEp,
      toEp: working[idx].toEp,
      fromIsBareCoord: Boolean(working[idx].fromCoord),
      toIsBareCoord: Boolean(working[idx].toCoord),
      net: working[idx].net,
    })),
    [],
  );
  const chainMap = new Map<number, number[]>();
  for (let pos = 0; pos < activeIdxList.length; pos++) {
    const g = normUf.batchGroup[pos];
    let arr = chainMap.get(g);
    if (!arr) {
      arr = [];
      chainMap.set(g, arr);
    }
    arr.push(activeIdxList[pos]);
  }
  const chains: number[][] = Array.from(chainMap.values());

  for (let ci = 0; ci < chains.length; ci++) {
    const comp = chains[ci];
    if (comp.some((idx) => working[idx].style === 'direct')) continue;
    const pinnedX = new Set<number>();
    const pinnedY = new Set<number>();
    const offX = new Set<number>();
    const offY = new Set<number>();

    for (const idx of comp) {
      const w = working[idx];
      const eps: Array<{ coord: Point2D | null; ep: RouteEndpoint | null }> = [
        { coord: w.fromCoord, ep: w.fromEp },
        { coord: w.toCoord, ep: w.toEp },
      ];
      // Pin axes shared with real pin endpoints or anchored coords so we never bend pin-aligned segments
      for (const { coord, ep } of eps) {
        if (!ep) continue;
        if (!coord || isAnchored(coord)) {
          pinnedX.add(roundHalf(ep.x));
          pinnedY.add(roundHalf(ep.y));
        }
      }
    }
    for (const idx of comp) {
      const w = working[idx];
      for (const coord of [w.fromCoord, w.toCoord]) {
        if (!coord || isAnchored(coord)) continue;
        if (Math.abs(coord.x - Math.round(coord.x / SCHEMATIC_GRID) * SCHEMATIC_GRID) > 0.05 && !pinnedX.has(coord.x)) {
          offX.add(coord.x);
        }
        if (Math.abs(coord.y - Math.round(coord.y / SCHEMATIC_GRID) * SCHEMATIC_GRID) > 0.05 && !pinnedY.has(coord.y)) {
          offY.add(coord.y);
        }
      }
    }

    // Collect bare coords belonging to OTHER chains so snapping never collides two unrelated chains
    const otherChainCoords: Point2D[] = [];
    for (let oi = 0; oi < chains.length; oi++) {
      if (oi === ci) continue;
      for (const idx of chains[oi]) {
        const w = working[idx];
        if (w.fromCoord) otherChainCoords.push(w.fromCoord);
        if (w.toCoord) otherChainCoords.push(w.toCoord);
      }
    }

    const trySnapAxis = (axis: 'x' | 'y', oldVal: number) => {
      const cands = Array.from(
        new Set([
          Math.round(oldVal / SCHEMATIC_GRID) * SCHEMATIC_GRID,
          Math.floor(oldVal / SCHEMATIC_GRID) * SCHEMATIC_GRID,
          Math.ceil(oldVal / SCHEMATIC_GRID) * SCHEMATIC_GRID,
        ]),
      ).filter((v) => Math.abs(v - oldVal) > 0.05);

      for (const cand of cands) {
        let ok = true;
        for (const idx of comp) {
          const w = working[idx];
          if (!w.fromEp || !w.toEp) continue;
          const a = { ...w.fromEp };
          const b = { ...w.toEp };
          let touched = false;
          if (w.fromCoord && !isAnchored(w.fromCoord) && Math.abs(a[axis] - oldVal) <= 0.05) {
            a[axis] = cand;
            touched = true;
          }
          if (w.toCoord && !isAnchored(w.toCoord) && Math.abs(b[axis] - oldVal) <= 0.05) {
            b[axis] = cand;
            touched = true;
          }
          if (!touched) continue;
          // Reject if any moved point lands on another chain's waypoint
          if (
            (w.fromCoord && otherChainCoords.some((oc) => ptEq(a, oc, 0.5))) ||
            (w.toCoord && otherChainCoords.some((oc) => ptEq(b, oc, 0.5)))
          ) {
            ok = false;
            break;
          }
          const allowed: Point2D[] = [];
          if (!w.fromCoord) allowed.push(w.fromEp);
          if (!w.toCoord) allowed.push(w.toEp);
          if (segmentBlocked(a, b, allowed, w.net?.trim().toUpperCase())) {
            ok = false;
            break;
          }
        }
        if (!ok) continue;

        const otherAxis: 'x' | 'y' = axis === 'x' ? 'y' : 'x';
        for (const idx of comp) {
          const w = working[idx];
          // Record pre-snap bare bus segments along `axis === oldVal` so same-batch flags `at` mid-segment sync too
          if (
            w.fromEp &&
            w.toEp &&
            Math.abs(w.fromEp[axis] - oldVal) <= 0.5 &&
            Math.abs(w.toEp[axis] - oldVal) <= 0.5
          ) {
            snappedSegments.push({
              axis,
              oldVal,
              newVal: cand,
              spanMin: Math.min(w.fromEp[otherAxis], w.toEp[otherAxis]),
              spanMax: Math.max(w.fromEp[otherAxis], w.toEp[otherAxis]),
              ...(w.net ? { net: w.net } : {}),
            });
          }
          if (w.fromCoord && !isAnchored(w.fromCoord) && Math.abs(w.fromCoord[axis] - oldVal) <= 0.05) {
            w.fromCoord[axis] = cand;
            if (w.fromEp) w.fromEp[axis] = cand;
            w.from = fmtCoord(w.fromCoord.x, w.fromCoord.y);
          }
          if (w.toCoord && !isAnchored(w.toCoord) && Math.abs(w.toCoord[axis] - oldVal) <= 0.05) {
            w.toCoord[axis] = cand;
            if (w.toEp) w.toEp[axis] = cand;
            w.to = fmtCoord(w.toCoord.x, w.toCoord.y);
          }
        }
        corrections.push(`栅格规整: 裸坐标轴 ${axis}=${oldVal} 已对齐 10 栅格 ${axis}=${cand}，消除微台阶`);
        return;
      }
    };

    for (const ox of offX) trySnapAxis('x', ox);
    for (const oy of offY) trySnapAxis('y', oy);
  }

  // ---- Pass 2: Fold perpendicular pin-drop corners onto pin outward lead (eliminating 180° hairpins) ----
  const findCollinearOutwardTrunkLength = (pin: RouteEndpoint, vx: number, vy: number): number => {
    let maxLen = 0;
    const considerSeg = (a: Point2D, b: Point2D) => {
      let other: Point2D | null = null;
      if (ptEq(a, pin, 0.5)) other = b;
      else if (ptEq(b, pin, 0.5)) other = a;
      else if (pointOnSegment(pin, a, b, 0.5)) {
        const dA = (a.x - pin.x) * vx + (a.y - pin.y) * vy;
        const dB = (b.x - pin.x) * vx + (b.y - pin.y) * vy;
        if (dA > maxLen) maxLen = dA;
        if (dB > maxLen) maxLen = dB;
        return;
      }
      if (!other) return;
      const along = (other.x - pin.x) * vx + (other.y - pin.y) * vy;
      const perp = Math.abs((other.x - pin.x) * vy - (other.y - pin.y) * vx);
      if (perp <= 0.5 && along > maxLen) maxLen = along;
    };
    for (const ew of ctx.existingWires) considerSeg(ew.a, ew.b);
    for (const idx of activeIndices()) {
      const w = working[idx];
      if (w.fromEp && w.toEp) considerSeg(w.fromEp, w.toEp);
    }
    return maxLen;
  };

  const adj = buildCoordAdjacency();
  for (const [wKey, incident] of adj.entries()) {
    if (incident.length !== 2) continue;
    const [idxA, idxB] = incident;
    const wA = working[idxA];
    const wB = working[idxB];
    if (wA.dropped || wB.dropped) continue;
    if (wA.style === 'direct' || wB.style === 'direct') continue;
    const netA = (wA.net ?? '').trim().toUpperCase();
    const netB = (wB.net ?? '').trim().toUpperCase();
    if (netA && netB && netA !== netB) continue;

    // Identify which wire is W <-> Pin and which is Prev <-> W
    const getOtherEnd = (w: WorkingWire, key: string) => {
      if (w.fromCoord && coordKey(w.fromCoord) === key) {
        return { wSide: 'from' as const, wPt: w.fromCoord, otherCoord: w.toCoord, otherEp: w.toEp, otherSpec: w.to };
      }
      if (w.toCoord && coordKey(w.toCoord) === key) {
        return { wSide: 'to' as const, wPt: w.toCoord, otherCoord: w.fromCoord, otherEp: w.fromEp, otherSpec: w.from };
      }
      return null;
    };
    const endA = getOtherEnd(wA, wKey);
    const endB = getOtherEnd(wB, wKey);
    if (!endA || !endB || !endA.otherEp || !endB.otherEp) continue;
    if (isAnchored(endA.wPt)) continue;

    let pinWireIdx = -1;
    let prevWireIdx = -1;
    let pinEnd: typeof endA | null = null;
    let prevEnd: typeof endA | null = null;
    if (endA.otherEp.hasPinDirection && !endB.otherEp.hasPinDirection) {
      pinWireIdx = idxA;
      prevWireIdx = idxB;
      pinEnd = endA;
      prevEnd = endB;
    } else if (endB.otherEp.hasPinDirection && !endA.otherEp.hasPinDirection) {
      pinWireIdx = idxB;
      prevWireIdx = idxA;
      pinEnd = endB;
      prevEnd = endA;
    } else {
      continue;
    }

    const W = pinEnd.wPt;
    if (!pinEnd.otherEp || !prevEnd.otherEp) continue;
    const Pin: RouteEndpoint = pinEnd.otherEp;
    const Prev: RouteEndpoint = prevEnd.otherEp;
    const v = dirVectorFromRotation(Pin.rotation);
    const myNetUp = netA || netB || undefined;

    let newW: Point2D | null = null;
    let leadPtOnPinAxis: Point2D | null = null;

    if (Math.abs(v.dx) > 0.5) {
      // Horizontal pin: W is directly above/below Pin, Prev approaches horizontally into W
      if (
        Math.abs(W.x - Pin.x) <= 0.5 &&
        Math.abs(W.y - Pin.y) >= SCHEMATIC_GRID - 0.5 &&
        Math.abs(Prev.y - W.y) <= 0.5 &&
        Math.abs(Prev.x - W.x) >= SCHEMATIC_GRID - 0.5
      ) {
        const trunkLen = findCollinearOutwardTrunkLength(Pin, v.dx, 0);
        const leadDist = trunkLen >= 40 ? 20 : SCHEMATIC_GRID;
        const targetX = roundHalf(Pin.x + v.dx * leadDist);
        newW = { x: targetX, y: W.y };
        leadPtOnPinAxis = { x: targetX, y: Pin.y };
      }
    } else if (Math.abs(v.dy) > 0.5) {
      // Vertical pin: W is directly left/right of Pin, Prev approaches vertically into W
      if (
        Math.abs(W.y - Pin.y) <= 0.5 &&
        Math.abs(W.x - Pin.x) >= SCHEMATIC_GRID - 0.5 &&
        Math.abs(Prev.x - W.x) <= 0.5 &&
        Math.abs(Prev.y - W.y) >= SCHEMATIC_GRID - 0.5
      ) {
        const trunkLen = findCollinearOutwardTrunkLength(Pin, 0, v.dy);
        const leadDist = trunkLen >= 40 ? 20 : SCHEMATIC_GRID;
        const targetY = roundHalf(Pin.y + v.dy * leadDist);
        newW = { x: W.x, y: targetY };
        leadPtOnPinAxis = { x: Pin.x, y: targetY };
      }
    }

    if (!newW || !leadPtOnPinAxis) continue;

    // Validate both the adjusted approach segment (Prev -> newW) and the perpendicular drop (newW -> leadPtOnPinAxis)
    const allowed: Point2D[] = [Pin];
    if (!prevEnd.otherCoord) allowed.push(Prev);
    if (
      segmentBlocked(Prev, newW, allowed, myNetUp) ||
      segmentBlocked(newW, leadPtOnPinAxis, allowed, myNetUp)
    ) {
      continue;
    }

    const oldWStr = `(${W.x},${W.y})`;
    const newWStr = fmtCoord(newW.x, newW.y);
    const pinWire = working[pinWireIdx];
    const prevWire = working[prevWireIdx];

    // Update W -> newW on pinWire
    if (pinEnd.wSide === 'from') {
      pinWire.from = newWStr;
      pinWire.fromCoord = { ...newW };
      pinWire.fromEp = { x: newW.x, y: newW.y, rotation: 0, hasPinDirection: false };
    } else {
      pinWire.to = newWStr;
      pinWire.toCoord = { ...newW };
      pinWire.toEp = { x: newW.x, y: newW.y, rotation: 0, hasPinDirection: false };
    }

    // If Prev === newW (the pullback collapsed Prev -> W to zero length!), drop prevWire
    // AND check if Prev had an overshooting collinear predecessor (e.g. (870,450)->(870,260) overshooting Y202.1@y=280)
    if (ptEq(Prev, newW, 0.5)) {
      prevWire.dropped = true;
      if (prevEnd.otherCoord && !isAnchored(prevEnd.otherCoord)) {
        const prevKey = coordKey(prevEnd.otherCoord);
        const prevInc = (adj.get(prevKey) ?? []).filter((i) => i !== prevWireIdx && !working[i].dropped);
        if (prevInc.length === 1) {
          const ppWire = working[prevInc[0]];
          const ppEnd = getOtherEnd(ppWire, prevKey);
          if (ppEnd?.otherEp && ppWire.style !== 'direct') {
            const PP = ppEnd.otherEp;
            const horizPinOvershoot =
              Math.abs(v.dx) > 0.5 &&
              Math.abs(PP.x - newW.x) <= 0.5 &&
              (PP.y - Pin.y) * (newW.y - Pin.y) < -1;
            const vertPinOvershoot =
              Math.abs(v.dy) > 0.5 &&
              Math.abs(PP.y - newW.y) <= 0.5 &&
              (PP.x - Pin.x) * (newW.x - Pin.x) < -1;
            if (
              (horizPinOvershoot || vertPinOvershoot) &&
              !segmentBlocked(PP, leadPtOnPinAxis, [Pin, ...(ppEnd.otherCoord ? [] : [PP])], myNetUp)
            ) {
              // Replace PP -> Prev + newW -> Pin with direct PP -> Pin (eliminates bottom overshoot U-hook!)
              ppWire.dropped = true;
              const ppSpec = ppEnd.otherSpec;
              if (pinEnd.wSide === 'from') {
                pinWire.from = ppSpec;
                pinWire.fromCoord = ppEnd.otherCoord ? { ...ppEnd.otherCoord } : null;
                pinWire.fromEp = { ...PP };
              } else {
                pinWire.to = ppSpec;
                pinWire.toCoord = ppEnd.otherCoord ? { ...ppEnd.otherCoord } : null;
                pinWire.toEp = { ...PP };
              }
              corrections.push(
                `坐标链顺向收口: 已折叠过冲回勾拐点 ${oldWStr}→(${newW.x},${newW.y})，直接从 ${ppSpec} 顺向接入 ${pinEnd.otherSpec}`,
              );
              continue;
            }
          }
        }
      }
      corrections.push(
        `坐标链顺向收口: 拐点 ${oldWStr} 已提前收口至 (${newW.x},${newW.y}) 接入 ${pinEnd.otherSpec}，消除发卡回勾`,
      );
    } else {
      // Shift prevWire's W endpoint to newW
      if (prevEnd.wSide === 'from') {
        prevWire.from = newWStr;
        prevWire.fromCoord = { ...newW };
        prevWire.fromEp = { x: newW.x, y: newW.y, rotation: 0, hasPinDirection: false };
      } else {
        prevWire.to = newWStr;
        prevWire.toCoord = { ...newW };
        prevWire.toEp = { x: newW.x, y: newW.y, rotation: 0, hasPinDirection: false };
      }
      corrections.push(
        `坐标链顺向收口: 拐点 ${oldWStr} 已调整至 (${newW.x},${newW.y}) 顺向接入 ${pinEnd.otherSpec}，消除 180° 回勾`,
      );
    }
  }

  for (const w of working) {
    if (w.origFromPt && w.fromCoord && !ptEq(w.origFromPt, w.fromCoord, 0.05)) {
      remappedCoords.set(coordKey(w.origFromPt), { x: roundHalf(w.fromCoord.x), y: roundHalf(w.fromCoord.y) });
    }
    if (w.origToPt && w.toCoord && !ptEq(w.origToPt, w.toCoord, 0.05)) {
      remappedCoords.set(coordKey(w.origToPt), { x: roundHalf(w.toCoord.x), y: roundHalf(w.toCoord.y) });
    }
  }

  const out: ManualWireSpec[] = working
    .filter((w) => !w.dropped)
    .map((w) => ({
      from: w.from,
      to: w.to,
      ...(w.net !== undefined ? { net: w.net } : {}),
      ...(w.show_label !== undefined ? { show_label: w.show_label } : {}),
      ...(w.style !== undefined ? { style: w.style } : {}),
    }));

  return { wires: out, corrections, remappedCoords, snappedSegments };
}

/** Read live pins and wire geometry while the caller holds the canvas lock.
 * Use only observed segments, with all names stripped. A clean X isn't a junction,
 * and identically labelled disjoint wires must remain separate physical islands. */
export async function readPhysicalPinGroups(bridge: EdaBridge, target: string, refs: string[]) {
  const page = await ensureTargetSchematicPage(bridge, target);
  if (!page.ok || !page.pageUuid || ![page.pageName, page.pageUuid].some(
    v => v?.toLowerCase() === target.trim().toLowerCase())) throw Error(page.error || '无法确认验收图页。');
  const wanted = new Set(refs.map(r => r.trim().toUpperCase()));
  const [comps, wires] = await Promise.all([fetchAllSchematicComponents(bridge), fetchAllSchematicWires(bridge)]);
  const parts = comps.filter(c => c.componentType === 'part' && wanted.has(str(c.designator).toUpperCase()));
  const pins: Array<PinLocation & { subPartName?: string }> = [];
  for (let i = 0; i < parts.length; i += 12) {
    const batch = await Promise.all(parts.slice(i, i + 12).map(async c => {
      const subPartName = str(c.subPartName) || undefined;
      const list = await fetchPinsForPrimitive(bridge, str(c.primitiveId), str(c.designator));
      return list.map(p => ({ ...p, subPartName }));
    }));
    for (const group of batch) {
      if (!group.length) throw Error('器件引脚回读不完整，请重新验收。');
      pins.push(...group);
    }
  }
  const segments = wires.flatMap(w => extractRawWireSegments(w.line).map(([a,b]) => ({ a, b })));
  const { existingGroup } = buildBatchWireNetGroups(segments, []);
  const groups: Record<string, number> = {};
  const setGroup = (k: string, gid: number) => {
    groups[k] = groups[k] !== undefined && groups[k] !== gid ? -1 : gid;
  };
  for (const pin of pins) {
    const idx = segments.findIndex(s => pointOnSegment(pin, s.a, s.b));
    if (idx < 0) continue;
    const gid = existingGroup[idx];
    const des = pin.designator.toUpperCase();
    const num = pin.pinNumber.toUpperCase();
    setGroup(`${des}.${num}`, gid);
    const unitIdx = extractSubPartUnitIndex(pin.subPartName);
    if (unitIdx) {
      setGroup(`${des}.${unitIdx}:${num}`, gid);
      if (unitIdx >= 1 && unitIdx <= 26) {
        setGroup(`${des}${String.fromCharCode(64 + unitIdx)}.${num}`, gid);
      }
    }
  }
  // Distinct non-empty subPartName units (e.g. dual op-amp U8.1 + U8.2) represent ONE logical
  // component on the sheet, whereas repeated empty or identical subPartName indicates a real duplicate.
  const logicalRefs: string[] = [];
  const seenUnitsByDes = new Map<string, Set<string>>();
  for (const c of parts) {
    const des = str(c.designator);
    const desUp = des.toUpperCase();
    const subUp = str(c.subPartName).toUpperCase();
    const seen = seenUnitsByDes.get(desUp);
    if (!seen) {
      seenUnitsByDes.set(desUp, new Set([subUp]));
      logicalRefs.push(des);
    } else if (subUp && !seen.has('') && !seen.has(subUp)) {
      seen.add(subUp);
    } else {
      logicalRefs.push(des);
    }
  }
  const active = await bridge.callEda('dmt_Schematic.getCurrentSchematicPageInfo', [], 5000) as { uuid?: string };
  if (active?.uuid !== page.pageUuid) throw Error('回读期间图页发生切换，需重新验收。');
  const shortFlags = comps.filter((c) => str(c.componentType).toLowerCase() === 'short_symbol');
  return {
    name: page.pageName,
    uuid: page.pageUuid,
    refs: logicalRefs,
    groups,
    ...(shortFlags.length > 0 ? { short_flags_count: shortFlags.length } : {}),
  };
}
