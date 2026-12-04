import type { EdaBridge } from '../bridge/edaBridge.js';
import { clearNetlistCache } from './edaInspectService.js';

const LCSC_SYSTEM_LIBRARY_UUID = '0819f05c4eef4c71ace90d822a990e87';
const LCSC_ID_RE = /^C\d{3,}$/i;

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim();
}

function snapGrid(n: number, grid = 10): number {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n / grid) * grid;
}

function normalizeLcscId(raw: string): string {
  const s = raw.trim().toUpperCase();
  return /^\d{3,}$/.test(s) ? `C${s}` : s;
}

function extractDeviceLcsc(item: Record<string, unknown>): string {
  const other =
    item.otherProperty && typeof item.otherProperty === 'object'
      ? (item.otherProperty as Record<string, unknown>)
      : null;
  for (const c of [item.supplierId, item.lcscId, other?.['Supplier Part'], other?.['LCSC Part']]) {
    if (typeof c === 'string' && LCSC_ID_RE.test(c.trim())) {
      return normalizeLcscId(c);
    }
  }
  return '';
}

function dirVectorFromRotation(rotation: number): { dx: number; dy: number } {
  const deg = ((Math.round(rotation / 90) * 90) % 360 + 360) % 360;
  if (deg === 0) return { dx: 1, dy: 0 };
  if (deg === 90) return { dx: 0, dy: 1 };
  if (deg === 180) return { dx: -1, dy: 0 };
  return { dx: 0, dy: -1 };
}

async function ensureTargetSchematicPage(
  bridge: EdaBridge,
  targetPage?: string,
): Promise<{ ok: boolean; pageName?: string; pageUuid?: string; switched?: boolean; error?: string }> {
  if (!targetPage || !targetPage.trim()) {
    try {
      const cur = (await bridge.callEda('dmt_Schematic.getCurrentSchematicPageInfo', [], 5000)) as
        | Record<string, unknown>
        | undefined;
      return { ok: true, pageName: str(cur?.name), pageUuid: str(cur?.uuid), switched: false };
    } catch {
      return { ok: true, switched: false };
    }
  }

  const wanted = targetPage.trim().toLowerCase();
  const rawPages = (await bridge.callEda('dmt_Schematic.getAllSchematicPagesInfo', [], 8000)) as
    | Array<Record<string, unknown>>
    | undefined;
  const pages = Array.isArray(rawPages) ? rawPages : [];
  const matched =
    pages.find((p) => str(p.uuid).toLowerCase() === wanted) ??
    pages.find((p) => str(p.name).toLowerCase() === wanted) ??
    pages.find((p) => str(p.name).toLowerCase().includes(wanted));

  if (!matched) {
    return {
      ok: false,
      error: `未找到目标原理图页 "${targetPage}"，可用页面：${pages.map((p) => str(p.name)).join(', ')}`,
    };
  }

  const pageUuid = str(matched.uuid);
  const pageName = str(matched.name);
  const curDoc = (await bridge.callEda('dmt_SelectControl.getCurrentDocumentInfo', [], 5000)) as
    | Record<string, unknown>
    | undefined;
  const curUuid = str(curDoc?.uuid);

  if (pageUuid && pageUuid !== curUuid) {
    await bridge.callEda('dmt_EditorControl.openDocument', [pageUuid], 10000);
    try {
      await bridge.callEda('dmt_EditorControl.waitForDocumentReady', [pageUuid, 8000], 9000);
    } catch {
      /* settle below */
    }
    await new Promise((r) => setTimeout(r, 300));
    return { ok: true, pageName, pageUuid, switched: true };
  }

  return { ok: true, pageName, pageUuid, switched: false };
}

interface PinLocation {
  designator: string;
  primitiveId: string;
  pinNumber: string;
  pinName: string;
  x: number;
  y: number;
  rotation: number;
}

async function fetchPinsForPrimitive(
  bridge: EdaBridge,
  primitiveId: string,
  designator: string,
): Promise<PinLocation[]> {
  try {
    const raw = (await bridge.callEda(
      'sch_PrimitiveComponent.getAllPinsByPrimitiveId',
      [primitiveId],
      6000,
    )) as Array<Record<string, unknown>> | undefined;
    if (!Array.isArray(raw)) return [];
    return raw.map((p) => ({
      designator,
      primitiveId,
      pinNumber: str(p.pinNumber ?? p.number),
      pinName: str(p.pinName ?? p.name),
      x: typeof p.x === 'number' ? p.x : Number(p.x ?? 0),
      y: typeof p.y === 'number' ? p.y : Number(p.y ?? 0),
      rotation: typeof p.rotation === 'number' ? p.rotation : Number(p.rotation ?? 0),
    }));
  } catch {
    return [];
  }
}

function formatCompactPin(p: PinLocation): string {
  const label = p.pinName && p.pinName !== p.pinNumber ? `${p.pinNumber}(${p.pinName})` : p.pinNumber;
  return `${label}@(${p.x},${p.y},${p.rotation}°)`;
}

// ============================================================================
// 1. eda_sch_place: Place components + optional region box + notes + read back pins
// ============================================================================

export interface PlaceComponentInput {
  ref: string;
  lcsc?: string;
  eda_device_uuid?: string;
  library_uuid?: string;
  x: number;
  y: number;
  rotation?: number;
  mirror?: boolean;
  value?: string;
  dnp?: boolean;
  add_into_pcb?: boolean;
  sub_part?: string;
}

export interface PlaceSchematicInput {
  target_page?: string;
  components?: PlaceComponentInput[];
  region_box?: {
    x: number;
    y: number;
    width: number;
    height: number;
    title?: string;
    color?: string;
  };
  notes?: Array<{ x: number; y: number; text: string; color?: string }>;
}

export async function placeSchematicComponents(
  bridge: EdaBridge,
  input: PlaceSchematicInput,
) {
  const pageCheck = await ensureTargetSchematicPage(bridge, input.target_page);
  if (!pageCheck.ok) {
    return { ok: false, error: pageCheck.error };
  }

  const comps = Array.isArray(input.components) ? input.components : [];
  const lcscToResolve = Array.from(
    new Set(
      comps
        .map((c) => (c.lcsc ? normalizeLcscId(c.lcsc) : ''))
        .filter((code) => LCSC_ID_RE.test(code)),
    ),
  );

  const deviceByLcsc = new Map<string, { uuid: string; libraryUuid: string; name?: string }>();
  if (lcscToResolve.length > 0) {
    try {
      const found = (await bridge.callEda('lib_Device.getByLcscIds', [lcscToResolve], 10000)) as
        | Array<Record<string, unknown>>
        | undefined;
      if (Array.isArray(found)) {
        for (const item of found) {
          const code = extractDeviceLcsc(item);
          const uuid = str(item.uuid);
          const libraryUuid = str(item.libraryUuid) || LCSC_SYSTEM_LIBRARY_UUID;
          if (code && uuid) {
            deviceByLcsc.set(code, { uuid, libraryUuid, name: str(item.name) });
          }
        }
      }
    } catch {
      // Per-component errors will be reported cleanly below
    }
  }

  const placed: Array<{
    ref: string;
    lcsc?: string;
    primitive_id: string;
    x: number;
    y: number;
    rotation: number;
    dnp?: boolean;
    pins: string[];
  }> = [];
  const errors: string[] = [];

  for (const spec of comps) {
    const ref = str(spec.ref);
    const lcsc = spec.lcsc ? normalizeLcscId(spec.lcsc) : undefined;
    const x = snapGrid(spec.x);
    const y = snapGrid(spec.y);
    const rotation = typeof spec.rotation === 'number' ? spec.rotation : 0;
    const mirror = Boolean(spec.mirror);
    const dnp = Boolean(spec.dnp);
    const addIntoBom = !dnp;
    const addIntoPcb = spec.add_into_pcb !== false;

    let devRef: { uuid: string; libraryUuid: string } | null = null;
    if (lcsc && deviceByLcsc.has(lcsc)) {
      const hit = deviceByLcsc.get(lcsc)!;
      devRef = { uuid: hit.uuid, libraryUuid: hit.libraryUuid };
    } else if (spec.eda_device_uuid?.trim()) {
      devRef = {
        uuid: spec.eda_device_uuid.trim(),
        libraryUuid: spec.library_uuid?.trim() || LCSC_SYSTEM_LIBRARY_UUID,
      };
    }

    if (!devRef) {
      errors.push(`${ref || '(未命名)'}: 无法解析器件（lcsc=${lcsc ?? '无'}, eda_device_uuid=${spec.eda_device_uuid ?? '无'}）`);
      continue;
    }

    try {
      const created = (await bridge.callEda(
        'sch_PrimitiveComponent.create',
        [
          devRef,
          x,
          y,
          spec.sub_part || undefined,
          rotation,
          mirror,
          addIntoBom,
          addIntoPcb,
        ],
        10000,
      )) as Record<string, unknown> | undefined;

      const pid = str(created?.primitiveId);
      if (!pid) {
        errors.push(`${ref}: sch_PrimitiveComponent.create 未返回 primitiveId`);
        continue;
      }

      // Set designator and optional value override in separate calls to avoid EasyEDA cmdKey quirk
      if (ref) {
        await bridge.callEda('sch_PrimitiveComponent.modify', [pid, { designator: ref }], 8000);
      }
      if (spec.value?.trim()) {
        try {
          await bridge.callEda(
            'sch_PrimitiveComponent.modify',
            [pid, { otherProperty: { Value: spec.value.trim() } }],
            8000,
          );
        } catch {
          // Non-fatal: some connectors/ICs do not expose editable Value attribute
        }
      }

      placed.push({
        ref: ref || str(created?.designator) || pid,
        ...(lcsc ? { lcsc } : {}),
        primitive_id: pid,
        x,
        y,
        rotation,
        ...(dnp ? { dnp: true } : {}),
        pins: [],
      });
    } catch (err) {
      errors.push(`${ref || lcsc}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Batch-read pins in parallel after placement to cut total latency in half
  await Promise.all(
    placed.map(async (item) => {
      const pins = await fetchPinsForPrimitive(bridge, item.primitive_id, item.ref);
      item.pins = pins.map(formatCompactPin);
    }),
  );

  let regionRectId: string | undefined;
  let regionTitleId: string | undefined;
  if (input.region_box) {
    const rb = input.region_box;
    const rx = snapGrid(rb.x);
    const ry = snapGrid(rb.y);
    const rw = Math.max(40, snapGrid(rb.width));
    const rh = Math.max(40, snapGrid(rb.height));
    try {
      const rect = (await bridge.callEda(
        'sch_PrimitiveRectangle.create',
        [rx, ry, rw, rh, 0, 0, rb.color || '#2563EB', '', 1, 1],
        8000,
      )) as Record<string, unknown> | undefined;
      regionRectId = str(rect?.primitiveId) || undefined;
      if (rb.title?.trim()) {
        const txt = (await bridge.callEda(
          'sch_PrimitiveText.create',
          [rx + 10, ry + 15, rb.title.trim(), 0, rb.color || '#2563EB', null, 12, true],
          8000,
        )) as Record<string, unknown> | undefined;
        regionTitleId = str(txt?.primitiveId) || undefined;
      }
    } catch (err) {
      errors.push(`region_box: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const noteIds: string[] = [];
  if (Array.isArray(input.notes)) {
    for (const n of input.notes) {
      if (!n.text?.trim()) continue;
      try {
        const txt = (await bridge.callEda(
          'sch_PrimitiveText.create',
          [snapGrid(n.x), snapGrid(n.y), n.text.trim(), 0, n.color || null],
          8000,
        )) as Record<string, unknown> | undefined;
        const tid = str(txt?.primitiveId);
        if (tid) noteIds.push(tid);
      } catch (err) {
        errors.push(`note "${n.text.slice(0, 20)}": ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  clearNetlistCache();

  return {
    ok: errors.length === 0 || placed.length > 0,
    page: pageCheck.pageName || undefined,
    placed_count: placed.length,
    placed,
    ...(regionRectId ? { region_rect_id: regionRectId } : {}),
    ...(regionTitleId ? { region_title_id: regionTitleId } : {}),
    ...(noteIds.length > 0 ? { note_ids: noteIds } : {}),
    ...(errors.length > 0 ? { errors } : {}),
  };
}

// ============================================================================
// 2. eda_sch_connect: Declarative pin-to-pin wires, power/GND/net flags & net ports
// ============================================================================

export interface WireSpecInput {
  from: string;
  to: string;
  net?: string;
  style?: 'L_HV' | 'L_VH' | 'direct';
}

export interface FlagSpecInput {
  pin: string;
  net: string;
  type?: 'VCC' | 'GND' | 'AGND' | 'PGND' | 'NET';
  stub?: number;
  rotation?: number;
}

export interface PortSpecInput {
  pin: string;
  net: string;
  dir?: 'IN' | 'OUT' | 'BI';
  stub?: number;
  rotation?: number;
}

export interface ConnectSchematicInput {
  target_page?: string;
  wires?: WireSpecInput[];
  flags?: FlagSpecInput[];
  ports?: PortSpecInput[];
}

function inferFlagType(net: string, explicit?: FlagSpecInput['type']): 'VCC' | 'GND' | 'AGND' | 'PGND' | 'NET' {
  if (explicit) return explicit;
  const up = net.trim().toUpperCase();
  if (/^(AGND|AVSS)$/.test(up)) return 'AGND';
  if (/^(PGND|PE|EARTH|CHASSIS)$/.test(up)) return 'PGND';
  if (/^(GND|DGND|SGND|VSS|GND_.*)$/.test(up)) return 'GND';
  if (
    /^(\+?\d+(\.\d+)?V|\+?V(CC|DD|BUS|BAT|IN|OUT|SYS|CORE)|[AD]?[1-9]V\d|CORE_\dV\d|V\d+V\d)/.test(
      up,
    )
  ) {
    return 'VCC';
  }
  return 'NET';
}

function parseCoordEndpoint(spec: string): { x: number; y: number; rotation: number } | null {
  const m = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/.exec(spec);
  if (!m) return null;
  return { x: snapGrid(Number(m[1])), y: snapGrid(Number(m[2])), rotation: 0 };
}

function parsePinRef(spec: string): { designator: string; pin: string } | null {
  const cleaned = spec.trim();
  const idx = cleaned.indexOf('.');
  if (idx <= 0 || idx === cleaned.length - 1) return null;
  return {
    designator: cleaned.slice(0, idx).trim().toUpperCase(),
    pin: cleaned.slice(idx + 1).trim(),
  };
}

function buildOrthogonalLine(
  p1: { x: number; y: number; rotation: number },
  p2: { x: number; y: number; rotation: number },
  style?: 'L_HV' | 'L_VH' | 'direct',
): number[] | number[][] {
  if (p1.x === p2.x || p1.y === p2.y || style === 'direct') {
    return [p1.x, p1.y, p2.x, p2.y];
  }
  // Choose natural initial heading along pin1 orientation unless overridden
  const preferHorizontalFirst =
    style === 'L_HV'
      ? true
      : style === 'L_VH'
        ? false
        : dirVectorFromRotation(p1.rotation).dx !== 0;

  if (preferHorizontalFirst) {
    return [
      [p1.x, p1.y, p2.x, p1.y],
      [p2.x, p1.y, p2.x, p2.y],
    ];
  }
  return [
    [p1.x, p1.y, p1.x, p2.y],
    [p1.x, p2.y, p2.x, p2.y],
  ];
}

async function buildPinLookup(
  bridge: EdaBridge,
  wantedDesignators: Set<string>,
): Promise<Map<string, PinLocation>> {
  const pinMap = new Map<string, PinLocation>();
  if (wantedDesignators.size === 0) return pinMap;

  const rawComps = (await bridge.callEda('sch_PrimitiveComponent.getAll', [], 10000)) as
    | Array<Record<string, unknown>>
    | undefined;
  const comps = Array.isArray(rawComps) ? rawComps : [];

  const matchedComps = comps.filter(
    (c) =>
      str(c.componentType) === 'part' &&
      wantedDesignators.has(str(c.designator).toUpperCase()),
  );

  await Promise.all(
    matchedComps.map(async (c) => {
      const pid = str(c.primitiveId);
      const des = str(c.designator).toUpperCase();
      const pins = await fetchPinsForPrimitive(bridge, pid, des);
      for (const pin of pins) {
        if (pin.pinNumber) {
          pinMap.set(`${des}.${pin.pinNumber}`, pin);
          pinMap.set(`${des}.${pin.pinNumber.toUpperCase()}`, pin);
        }
        if (pin.pinName && !pinMap.has(`${des}.${pin.pinName.toUpperCase()}`)) {
          pinMap.set(`${des}.${pin.pinName.toUpperCase()}`, pin);
        }
      }
    }),
  );

  return pinMap;
}

export async function connectSchematicNets(
  bridge: EdaBridge,
  input: ConnectSchematicInput,
) {
  const pageCheck = await ensureTargetSchematicPage(bridge, input.target_page);
  if (!pageCheck.ok) {
    return { ok: false, error: pageCheck.error };
  }

  const wires = Array.isArray(input.wires) ? input.wires : [];
  const flags = Array.isArray(input.flags) ? input.flags : [];
  const ports = Array.isArray(input.ports) ? input.ports : [];

  // Collect all referenced designators so we only query pins for needed parts
  const wantedDes = new Set<string>();
  const addRef = (s: string) => {
    const parsed = parsePinRef(s);
    if (parsed) wantedDes.add(parsed.designator);
  };
  for (const w of wires) {
    addRef(w.from);
    addRef(w.to);
  }
  for (const f of flags) addRef(f.pin);
  for (const p of ports) addRef(p.pin);

  const pinMap = await buildPinLookup(bridge, wantedDes);

  const resolveEndpoint = (
    spec: string,
  ): { x: number; y: number; rotation: number } | null => {
    const coord = parseCoordEndpoint(spec);
    if (coord) return coord;
    const parsed = parsePinRef(spec);
    if (!parsed) return null;
    const exact =
      pinMap.get(`${parsed.designator}.${parsed.pin}`) ??
      pinMap.get(`${parsed.designator}.${parsed.pin.toUpperCase()}`);
    if (!exact) return null;
    return { x: exact.x, y: exact.y, rotation: exact.rotation };
  };

  const wireIds: string[] = [];
  const flagIds: string[] = [];
  const portIds: string[] = [];
  const errors: string[] = [];

  // 1. Pin-to-pin wires
  for (const w of wires) {
    const p1 = resolveEndpoint(w.from);
    const p2 = resolveEndpoint(w.to);
    if (!p1) {
      errors.push(`wire ${w.from} -> ${w.to}: 未找到起点 "${w.from}"`);
      continue;
    }
    if (!p2) {
      errors.push(`wire ${w.from} -> ${w.to}: 未找到终点 "${w.to}"`);
      continue;
    }
    try {
      const line = buildOrthogonalLine(p1, p2, w.style);
      const res = (await bridge.callEda(
        'sch_PrimitiveWire.create',
        w.net?.trim() ? [line, w.net.trim()] : [line],
        8000,
      )) as Record<string, unknown> | undefined;
      const wid = str(res?.primitiveId);
      if (wid) wireIds.push(wid);
    } catch (err) {
      errors.push(`wire ${w.from} -> ${w.to}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 2. Power / GND / Net-label flags
  for (const f of flags) {
    const ep = resolveEndpoint(f.pin);
    if (!ep) {
      errors.push(`flag ${f.pin} (${f.net}): 未找到引脚 "${f.pin}"`);
      continue;
    }
    const net = str(f.net);
    if (!net) {
      errors.push(`flag ${f.pin}: 缺少 net 名称`);
      continue;
    }

    const kind = inferFlagType(net, f.type);
    const vec = dirVectorFromRotation(ep.rotation);
    const stubLen = snapGrid(f.stub ?? (kind === 'NET' ? 30 : 20));
    const sx = ep.x + vec.dx * stubLen;
    const sy = ep.y + vec.dy * stubLen;

    try {
      if (kind === 'NET') {
        // Draw stub wire carrying the net name (native EasyEDA net label)
        const wRes = (await bridge.callEda(
          'sch_PrimitiveWire.create',
          [[ep.x, ep.y, sx, sy], net],
          8000,
        )) as Record<string, unknown> | undefined;
        const wid = str(wRes?.primitiveId);
        if (wid) wireIds.push(wid);
        continue;
      }

      // Place Power/GND flag directly at the stub tip (sx, sy) without bending vertically by 20,
      // because standard IC pin pitch is 20 (200 mil) and a vertical bend can collide with adjacent pins!
      if (stubLen > 0) {
        const wRes = (await bridge.callEda('sch_PrimitiveWire.create', [[ep.x, ep.y, sx, sy]], 8000)) as
          | Record<string, unknown>
          | undefined;
        const wid = str(wRes?.primitiveId);
        if (wid) wireIds.push(wid);
      }

      const ident =
        kind === 'AGND'
          ? 'AnalogGround'
          : kind === 'PGND'
            ? 'ProtectGround'
            : kind === 'GND'
              ? 'Ground'
              : 'Power';
      const flagRot = typeof f.rotation === 'number' ? f.rotation : 0;
      const fRes = (await bridge.callEda(
        'sch_PrimitiveComponent.createNetFlag',
        [ident, net, sx, sy, flagRot, false],
        8000,
      )) as Record<string, unknown> | undefined;
      const fid = str(fRes?.primitiveId);
      if (fid) flagIds.push(fid);
    } catch (err) {
      errors.push(`flag ${f.pin} (${net}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 3. Cross-sheet / named NetPorts
  for (const p of ports) {
    const ep = resolveEndpoint(p.pin);
    if (!ep) {
      errors.push(`port ${p.pin} (${p.net}): 未找到引脚 "${p.pin}"`);
      continue;
    }
    const net = str(p.net);
    const dir = p.dir === 'IN' || p.dir === 'OUT' || p.dir === 'BI' ? p.dir : 'BI';
    const vec = dirVectorFromRotation(ep.rotation);
    const stubLen = snapGrid(p.stub ?? 30);
    const px = ep.x + vec.dx * stubLen;
    const py = ep.y + vec.dy * stubLen;

    try {
      if (stubLen > 0) {
        const wRes = (await bridge.callEda(
          'sch_PrimitiveWire.create',
          [[ep.x, ep.y, px, py]],
          8000,
        )) as Record<string, unknown> | undefined;
        const wid = str(wRes?.primitiveId);
        if (wid) wireIds.push(wid);
      }

      const portRot =
        typeof p.rotation === 'number'
          ? p.rotation
          : vec.dx < 0
            ? 180
            : vec.dy > 0
              ? 90
              : vec.dy < 0
                ? 270
                : 0;
      const pRes = (await bridge.callEda(
        'sch_PrimitiveComponent.createNetPort',
        [dir, net, px, py, portRot, false],
        8000,
      )) as Record<string, unknown> | undefined;
      const pid = str(pRes?.primitiveId);
      if (pid) portIds.push(pid);
    } catch (err) {
      errors.push(`port ${p.pin} (${net}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const uniqueWireIds = Array.from(new Set(wireIds));
  const uniqueFlagIds = Array.from(new Set(flagIds));
  const uniquePortIds = Array.from(new Set(portIds));

  clearNetlistCache();

  return {
    ok: errors.length === 0 || uniqueWireIds.length + uniqueFlagIds.length + uniquePortIds.length > 0,
    page: pageCheck.pageName || undefined,
    created: {
      wires: uniqueWireIds.length,
      flags: uniqueFlagIds.length,
      ports: uniquePortIds.length,
    },
    ...(uniqueWireIds.length > 0 ? { wire_ids: uniqueWireIds } : {}),
    ...(uniqueFlagIds.length > 0 ? { flag_ids: uniqueFlagIds } : {}),
    ...(uniquePortIds.length > 0 ? { port_ids: uniquePortIds } : {}),
    ...(errors.length > 0 ? { errors } : {}),
  };
}

// ============================================================================
// 3. eda_sch_edit: Modify, delete, or switch/create schematic pages
// ============================================================================

export interface EditSchematicInput {
  action: 'modify' | 'delete' | 'switch_page' | 'create_page';
  target_page?: string;
  updates?: Array<{
    designator?: string;
    primitive_id?: string;
    new_designator?: string;
    x?: number;
    y?: number;
    rotation?: number;
    mirror?: boolean;
    value?: string;
    dnp?: boolean;
    add_into_pcb?: boolean;
  }>;
  designators?: string[];
  primitive_ids?: string[];
  wire_ids?: string[];
  text_ids?: string[];
  rect_ids?: string[];
  page_name?: string;
}

export async function editSchematicPrimitives(
  bridge: EdaBridge,
  input: EditSchematicInput,
) {
  if (input.action === 'switch_page') {
    const target = input.page_name || input.target_page;
    if (!target) return { ok: false, error: 'switch_page 必须提供 page_name 或 target_page' };
    const res = await ensureTargetSchematicPage(bridge, target);
    return res;
  }

  if (input.action === 'create_page') {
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
    if (input.page_name?.trim()) {
      await bridge.callEda(
        'dmt_Schematic.modifySchematicPageName',
        [newPageUuid, input.page_name.trim()],
        8000,
      );
    }
    await bridge.callEda('dmt_EditorControl.openDocument', [newPageUuid], 10000);
    clearNetlistCache();
    return {
      ok: true,
      action: 'create_page',
      page_uuid: newPageUuid,
      page_name: input.page_name?.trim() || undefined,
    };
  }

  const pageCheck = await ensureTargetSchematicPage(bridge, input.target_page);
  if (!pageCheck.ok) return { ok: false, error: pageCheck.error };

  const rawComps = (await bridge.callEda('sch_PrimitiveComponent.getAll', [], 10000)) as
    | Array<Record<string, unknown>>
    | undefined;
  const comps = Array.isArray(rawComps) ? rawComps : [];
  const pidByDes = new Map<string, string>();
  const compByPid = new Map<string, Record<string, unknown>>();
  for (const c of comps) {
    const des = str(c.designator).toUpperCase();
    const pid = str(c.primitiveId);
    if (pid) compByPid.set(pid, c);
    if (des && pid) pidByDes.set(des, pid);
  }

  if (input.action === 'modify') {
    const updates = Array.isArray(input.updates) ? input.updates : [];
    if (updates.length === 0) return { ok: false, error: 'modify 必须提供 updates 数组' };
    const modified: Array<{ ref: string; primitive_id: string; pins?: string[] }> = [];
    const errors: string[] = [];

    for (const u of updates) {
      const pid =
        u.primitive_id?.trim() ||
        (u.designator ? pidByDes.get(u.designator.trim().toUpperCase()) : undefined);
      if (!pid) {
        errors.push(`未找到目标器件 (${u.designator ?? u.primitive_id ?? '未指定'})`);
        continue;
      }
      const existing = compByPid.get(pid);
      const baseProps: Record<string, unknown> = {};
      if (u.new_designator?.trim()) baseProps.designator = u.new_designator.trim();
      if (typeof u.x === 'number') baseProps.x = snapGrid(u.x);
      if (typeof u.y === 'number') baseProps.y = snapGrid(u.y);
      if (typeof u.rotation === 'number') baseProps.rotation = u.rotation;
      if (typeof u.mirror === 'boolean') baseProps.mirror = u.mirror;
      if (typeof u.dnp === 'boolean') {
        const nextBom = !u.dnp;
        if (existing?.addIntoBom !== nextBom) baseProps.addIntoBom = nextBom;
      }
      if (typeof u.add_into_pcb === 'boolean' && existing?.addIntoPcb !== u.add_into_pcb) {
        baseProps.addIntoPcb = u.add_into_pcb;
      }

      try {
        // EasyEDA throws cmdKey undefined if addIntoBom/base props and otherProperty are mixed in one call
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
        const ref = u.new_designator?.trim() || u.designator?.trim() || pid;
        const moved =
          typeof u.x === 'number' || typeof u.y === 'number' || typeof u.rotation === 'number' || typeof u.mirror === 'boolean';
        const pins = moved ? (await fetchPinsForPrimitive(bridge, pid, ref)).map(formatCompactPin) : undefined;
        modified.push({ ref, primitive_id: pid, ...(pins ? { pins } : {}) });
      } catch (err) {
        errors.push(`${u.designator ?? pid}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    clearNetlistCache();
    return {
      ok: errors.length === 0 || modified.length > 0,
      action: 'modify',
      modified_count: modified.length,
      modified,
      ...(errors.length > 0 ? { errors } : {}),
    };
  }

  if (input.action === 'delete') {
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
        await bridge.callEda('sch_PrimitiveComponent.delete', [Array.from(compIds)], 8000);
        deleted.components = compIds.size;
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
      ...(errors.length > 0 ? { errors } : {}),
    };
  }

  return { ok: false, error: `未知 action: ${input.action}` };
}
