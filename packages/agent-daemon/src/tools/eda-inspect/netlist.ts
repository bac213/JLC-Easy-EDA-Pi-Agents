import type { EdaBridge } from '../../bridge/edaBridge.js';

interface NetlistPinInfo {
  name?: string;
  number?: string;
  net?: string;
}

interface NetlistComponentEntry {
  props?: Record<string, string>;
  pinInfoMap?: Record<string, NetlistPinInfo>;
}

export interface ParsedComponent {
  uniqueId: string;
  designator: string;
  sheetIndex: number | null;
  part: string;
  value: string;
  lcsc: string;
  footprint: string;
  manufacturer: string;
  description: string;
  datasheet: string;
  addIntoBom: boolean;
  addIntoPcb: boolean;
  dnp: boolean;
  populateStatus?: string;
  isSimplePassive: boolean;
  pins: Array<{ number: string; name: string; net: string }>;
}

export interface ParsedNetPin {
  designator: string;
  pin: string;
  pinName: string;
  dnp: boolean;
  sheetIndex: number | null;
  isSimplePassive: boolean;
}

export interface ParsedNetlist {
  fetchedAt: number;
  source: 'schematic' | 'pcb_netlist' | 'pcb_components';
  pcbName?: string | null;
  projectId: string;
  schematicName: string | null;
  schematicPages: string[];
  otherSchematics: string[];
  components: ParsedComponent[];
  nets: Map<string, ParsedNetPin[]>;
}

const NETLIST_CACHE_TTL_MS = 5000;
let netlistCache: ParsedNetlist | null = null;
/** Persisted across queries: projectId -> (Channel ID sheet index -> real page name) */
const sheetIndexCache = new Map<string, Map<number, string>>();

function getSheetMap(projectId: string): Map<number, string> {
  const key = projectId || '__default__';
  let map = sheetIndexCache.get(key);
  if (!map) {
    map = new Map<number, string>();
    sheetIndexCache.set(key, map);
  }
  return map;
}

function parseSheetIndexFromChannelId(channelId: string): number | null {
  const m = /^\$(\d+)[IN]/i.exec(channelId.trim());
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

function resolveSheetLabel(projectId: string, sheetIndex: number | null): string {
  if (sheetIndex == null) return 'UnknownSheet';
  return getSheetMap(projectId).get(sheetIndex) ?? `Sheet#$${sheetIndex}`;
}

export function resolvePageLabel(nl: ParsedNetlist, sheetIndex: number | null): string {
  if (sheetIndex == null && nl.source !== 'schematic') {
    return nl.pcbName ? `PCB:${nl.pcbName}` : 'PCB';
  }
  return resolveSheetLabel(nl.projectId, sheetIndex);
}

const SIMPLE_PASSIVE_RE = /^(R|C|L|FB)\d+/i;
export const GROUND_OR_HUGE_RAIL_RE = /^(GND|AGND|DGND|PGND|SGND|VSS|AVSS|DVSS|EARTH|PE)$/i;

export function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim();
}

const DNP_VALUE_RE = /(?:^|[\s_/(-])(DNP|DNI|NC|NM|NO[\s_-]?POP|NOT[\s_-]?POP)(?:$|[\s_/)-])|(不贴|空贴|不焊)/i;

function parseBoolFlag(v: unknown, defaultVal = true): boolean {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (s === 'no' || s === 'false' || s === '0' || s === '否') return false;
    if (s === 'yes' || s === 'true' || s === '1' || s === '是') return true;
  }
  return defaultVal;
}

export function resolvePopulateFlags(
  addIntoBomRaw: unknown,
  addIntoPcbRaw: unknown,
  value: string,
  part: string,
): { addIntoBom: boolean; addIntoPcb: boolean; dnp: boolean; populateStatus?: string } {
  const addIntoBom = parseBoolFlag(addIntoBomRaw, true);
  const addIntoPcb = parseBoolFlag(addIntoPcbRaw, true);
  const namedDnp = DNP_VALUE_RE.test(`${value} ${part}`);
  const dnp = !addIntoBom || !addIntoPcb || namedDnp;

  let populateStatus: string | undefined;
  if (!addIntoPcb) {
    populateStatus = 'NOT_IN_PCB (不转PCB)';
  } else if (!addIntoBom) {
    populateStatus = 'DNP (不加入BOM，仅保留PCB兼容/冗余焊盘，默认不贴片)';
  } else if (namedDnp) {
    populateStatus = 'DNP (值/命名标注不贴片)';
  }

  return { addIntoBom, addIntoPcb, dnp, populateStatus };
}

export function formatPinRef(designator: string, pin: string, pinName: string, dnp: boolean): string {
  const tag = dnp ? '[DNP]' : '';
  return `${designator}${tag}.${pin}${pinName ? `(${pinName})` : ''}`;
}

function resolveDisplayPart(props: Record<string, string>): { part: string; value: string } {
  const mpn = str(props['Manufacturer Part']);
  const deviceName = str(props['DeviceName']);
  const val = str(props['Value']);
  const rawName = str(props['Name']);
  const cleanName = rawName.startsWith('={') ? '' : rawName;
  const part = mpn || deviceName || cleanName || val;
  return { part, value: val || (cleanName && cleanName !== part ? cleanName : '') };
}

async function learnSheetMappings(
  bridge: EdaBridge,
  projectId: string,
  components: ParsedComponent[],
  pageUuidToName: Map<string, string>,
): Promise<void> {
  const sheetMap = getSheetMap(projectId);
  const desToSheet = new Map<string, number>();
  for (const c of components) {
    if (c.sheetIndex != null) desToSheet.set(c.designator.toUpperCase(), c.sheetIndex);
  }

  const [curPageRes, curCompsRes, drcRes] = await Promise.allSettled([
    bridge.callEda('dmt_Schematic.getCurrentSchematicPageInfo', [], 6000),
    fetchAllSchematicComponents(bridge, { types: ['part'] }),
    bridge.callEda('sch_Drc.check', [false, false, true], 12000),
  ]);

  // Source 1: Learn current active page's sheetIndex via designator majority vote
  if (
    curPageRes.status === 'fulfilled' &&
    curPageRes.value &&
    typeof curPageRes.value === 'object' &&
    curCompsRes.status === 'fulfilled' &&
    Array.isArray(curCompsRes.value)
  ) {
    const pageName = str((curPageRes.value as Record<string, unknown>).name);
    if (pageName) {
      const votes = new Map<number, number>();
      for (const c of curCompsRes.value as Array<Record<string, unknown>>) {
        if (str(c.componentType) !== 'part') continue;
        const idx = desToSheet.get(str(c.designator).toUpperCase());
        if (idx != null) votes.set(idx, (votes.get(idx) ?? 0) + 1);
      }
      let bestIdx: number | null = null;
      let bestCount = 0;
      for (const [idx, cnt] of votes.entries()) {
        if (cnt > bestCount) {
          bestIdx = idx;
          bestCount = cnt;
        }
      }
      if (bestIdx != null && bestCount >= 1) {
        sheetMap.set(bestIdx, pageName);
      }
    }
  }

  // Source 2: Learn additional sheets from DRC verbose output (`sheet` UUID + `$<k>I` / `$<k>N`)
  if (drcRes.status === 'fulfilled' && Array.isArray(drcRes.value)) {
    for (const item of drcRes.value as Array<Record<string, unknown>>) {
      const prims = Array.isArray(item.primitives)
        ? (item.primitives as Array<Record<string, unknown>>)
        : [];
      for (const p of prims) {
        const sheetUuid = str(p.sheet);
        const pageName = pageUuidToName.get(sheetUuid);
        if (!pageName) continue;
        const rawName = str(p.name);
        const m = /\$(\d+)[IN]/i.exec(rawName);
        if (m) {
          const idx = Number(m[1]);
          if (Number.isFinite(idx) && !sheetMap.has(idx)) {
            sheetMap.set(idx, pageName);
          }
        }
      }
    }
  }
}

interface PcbFallbackComponentRow {
  uniqueId: string;
  designator: string;
  name?: string;
  value?: string;
  manufacturer?: string;
  manufacturerId?: string;
  supplierId?: string;
  footprint?: string;
  addIntoBom?: boolean;
  pins: Array<{ number: string; name?: string; net: string }>;
}

interface PcbNetlistFallbackPayload {
  ok: boolean;
  mode?: 'pcb_netlist' | 'pcb_components';
  projectId?: string;
  pcbName?: string;
  raw?: string;
  components?: PcbFallbackComponentRow[];
}

function parseNetlistJsonComponents(doc: {
  components?: Record<string, NetlistComponentEntry>;
}): { components: ParsedComponent[]; nets: Map<string, ParsedNetPin[]> } {
  const components: ParsedComponent[] = [];
  const nets = new Map<string, ParsedNetPin[]>();

  for (const [uniqueId, entry] of Object.entries(doc.components ?? {})) {
    const props = entry.props ?? {};
    const designator = str(props['Designator']) || uniqueId;
    const sheetIndex = parseSheetIndexFromChannelId(str(props['Channel ID']));
    const { part, value } = resolveDisplayPart(props);
    const pop = resolvePopulateFlags(
      props['Add into BOM'],
      props['Convert to PCB'],
      value,
      part,
    );
    const pins: Array<{ number: string; name: string; net: string }> = [];

    for (const [key, p] of Object.entries(entry.pinInfoMap ?? {})) {
      const pinNum = str(p.number) || key;
      const pinName = str(p.name);
      const net = str(p.net);
      pins.push({ number: pinNum, name: pinName, net });
    }

    const isSimplePassive =
      !pop.dnp && pins.length <= 2 && SIMPLE_PASSIVE_RE.test(designator);

    for (const p of pins) {
      if (!p.net) continue;
      let list = nets.get(p.net);
      if (!list) {
        list = [];
        nets.set(p.net, list);
      }
      list.push({
        designator,
        pin: p.number,
        pinName: p.name,
        dnp: pop.dnp,
        sheetIndex,
        isSimplePassive,
      });
    }

    pins.sort((a, b) => a.number.localeCompare(b.number, undefined, { numeric: true }));

    components.push({
      uniqueId,
      designator,
      sheetIndex,
      part,
      value,
      lcsc: str(props['Supplier Part']),
      footprint: str(props['Supplier Footprint'] || props['FootprintName']),
      manufacturer: str(props['Manufacturer']),
      description: str(props['LCSC Part Name'] || props['Description']),
      datasheet: str(props['Datasheet']),
      addIntoBom: pop.addIntoBom,
      addIntoPcb: pop.addIntoPcb,
      dnp: pop.dnp,
      populateStatus: pop.populateStatus,
      isSimplePassive,
      pins,
    });
  }

  components.sort((a, b) => a.designator.localeCompare(b.designator, undefined, { numeric: true }));
  return { components, nets };
}

function buildParsedNetlistFromPcbComponents(
  rows: PcbFallbackComponentRow[],
  projectId: string,
  pcbName: string | null,
): ParsedNetlist {
  const components: ParsedComponent[] = [];
  const nets = new Map<string, ParsedNetPin[]>();

  for (const row of rows) {
    const designator = str(row.designator) || str(row.uniqueId);
    if (!designator) continue;
    const uniqueId = str(row.uniqueId) || designator;
    const rawName = str(row.name);
    const cleanName = rawName.startsWith('=') ? '' : rawName;
    const mpn = str(row.manufacturerId);
    const val = str(row.value) || cleanName;
    const part = mpn || cleanName || val;
    const pop = resolvePopulateFlags(row.addIntoBom ?? true, true, val, part);

    // Deduplicate multi-pad pins sharing the same (pin number, net)
    const seenPins = new Set<string>();
    const pins: Array<{ number: string; name: string; net: string }> = [];
    for (const p of row.pins ?? []) {
      const pinNum = str(p.number);
      const pinName = str(p.name);
      const net = str(p.net);
      if (!pinNum && !net) continue;
      const dedupKey = `${pinNum}\u0000${net}`;
      if (seenPins.has(dedupKey)) continue;
      seenPins.add(dedupKey);
      pins.push({ number: pinNum || '?', name: pinName, net });
    }

    const isSimplePassive =
      !pop.dnp && pins.length <= 2 && SIMPLE_PASSIVE_RE.test(designator);

    for (const p of pins) {
      if (!p.net) continue;
      let list = nets.get(p.net);
      if (!list) {
        list = [];
        nets.set(p.net, list);
      }
      list.push({
        designator,
        pin: p.number,
        pinName: p.name,
        dnp: pop.dnp,
        sheetIndex: null,
        isSimplePassive,
      });
    }

    pins.sort((a, b) => a.number.localeCompare(b.number, undefined, { numeric: true }));

    components.push({
      uniqueId,
      designator,
      sheetIndex: null,
      part,
      value: val && val !== part ? val : '',
      lcsc: str(row.supplierId),
      footprint: str(row.footprint),
      manufacturer: str(row.manufacturer),
      description: '',
      datasheet: '',
      addIntoBom: pop.addIntoBom,
      addIntoPcb: pop.addIntoPcb,
      dnp: pop.dnp,
      populateStatus: pop.populateStatus,
      isSimplePassive,
      pins,
    });
  }

  components.sort((a, b) => a.designator.localeCompare(b.designator, undefined, { numeric: true }));

  return {
    fetchedAt: Date.now(),
    source: 'pcb_components',
    pcbName,
    projectId,
    schematicName: null,
    schematicPages: [],
    otherSchematics: [],
    components,
    nets,
  };
}

const PCB_NETLIST_FALLBACK_SCRIPT = `
const doc = await eda.dmt_SelectControl?.getCurrentDocumentInfo?.();
if (!doc || doc.documentType !== 3) {
  return { ok: false };
}
const pcbInfo = await eda.dmt_Pcb?.getCurrentPcbInfo?.().catch(() => null);
const pcbName = String(pcbInfo?.name ?? '').trim();
const projectId = String(doc.parentProjectUuid ?? '').trim();

try {
  const nf = await eda.pcb_ManufactureData?.getNetlistFile?.('__eda_pi_netlist__', 'JLCEDA');
  const raw = nf && typeof nf.text === 'function' ? await nf.text() : typeof nf === 'string' ? nf : '';
  if (raw && raw.trim().startsWith('{')) {
    const parsed = JSON.parse(raw);
    if (parsed && parsed.components && typeof parsed.components === 'object' && Object.keys(parsed.components).length > 0) {
      return {
        ok: true,
        mode: 'pcb_netlist',
        projectId: projectId || String(parsed.projectId ?? ''),
        pcbName,
        raw,
      };
    }
  }
} catch {}

const rawComps = (await eda.pcb_PrimitiveComponent?.getAll?.()) ?? [];
const components = [];
for (const c of rawComps) {
  if (!c) continue;
  const designator = String(c.getState_Designator?.() ?? '').trim();
  const uniqueId = String(c.getState_UniqueId?.() ?? c.getState_PrimitiveId?.() ?? '').trim();
  if (!designator && !uniqueId) continue;
  const other = c.getState_OtherProperty?.() ?? {};
  const rawName = String(c.getState_Name?.() ?? '').trim();
  const value = String(other?.Value ?? other?.value ?? (rawName && !rawName.startsWith('=') ? rawName : '')).trim();
  const manufacturer = String(c.getState_Manufacturer?.() ?? other?.Manufacturer ?? '').trim();
  const manufacturerId = String(c.getState_ManufacturerId?.() ?? other?.['Manufacturer Part'] ?? '').trim();
  const supplierId = String(c.getState_SupplierId?.() ?? other?.['Supplier Part'] ?? '').trim();
  const fp = c.getState_Footprint?.();
  const footprint = typeof fp === 'string'
    ? fp.trim()
    : String(fp?.name ?? other?.['Supplier Footprint'] ?? other?.FootprintName ?? '').trim();
  const addIntoBom = c.getState_AddIntoBom?.();
  const rawPads = c.getState_Pads?.() ?? [];
  const pins = [];
  for (const p of rawPads) {
    if (!p) continue;
    const num = String(p.padNumber ?? '').trim();
    const net = String(p.net ?? '').trim();
    if (!num && !net) continue;
    pins.push({ number: num, name: '', net });
  }
  components.push({
    uniqueId: uniqueId || designator,
    designator: designator || uniqueId,
    name: rawName,
    value,
    manufacturer,
    manufacturerId,
    supplierId,
    footprint,
    addIntoBom: typeof addIntoBom === 'boolean' ? addIntoBom : true,
    pins,
  });
}
return {
  ok: components.length > 0,
  mode: 'pcb_components',
  projectId,
  pcbName,
  components,
};
`;

async function tryFetchPcbNetlistFallback(bridge: EdaBridge): Promise<ParsedNetlist | null> {
  const canEval =
    typeof bridge.evalScript === 'function' &&
    (typeof bridge.supportsCli !== 'function' || bridge.supportsCli());

  if (canEval) {
    try {
      const payload = await bridge.evalScript<PcbNetlistFallbackPayload>(
        PCB_NETLIST_FALLBACK_SCRIPT,
        undefined,
        20000,
      );
      if (payload?.ok) {
        const pcbName = str(payload.pcbName) || null;
        if (payload.mode === 'pcb_netlist' && typeof payload.raw === 'string' && payload.raw.trim()) {
          const doc = JSON.parse(payload.raw) as {
            projectId?: string;
            components?: Record<string, NetlistComponentEntry>;
          };
          const { components, nets } = parseNetlistJsonComponents(doc);
          return {
            fetchedAt: Date.now(),
            source: 'pcb_netlist',
            pcbName,
            projectId: str(payload.projectId) || str(doc.projectId),
            schematicName: null,
            schematicPages: [],
            otherSchematics: [],
            components,
            nets,
          };
        }
        if (payload.mode === 'pcb_components' && Array.isArray(payload.components)) {
          return buildParsedNetlistFromPcbComponents(
            payload.components,
            str(payload.projectId),
            pcbName,
          );
        }
      }
    } catch {
      // Fall through to callEda fallback below
    }
  }

  // Secondary fallback for WS bridge / test mocks without evalScript
  try {
    const doc = (await bridge.callEda('dmt_SelectControl.getCurrentDocumentInfo', [], 4000)) as
      | Record<string, unknown>
      | undefined;
    if (!doc || doc.documentType !== 3) return null;
    const [pcbInfo, rawComps] = await Promise.all([
      bridge.callEda('dmt_Pcb.getCurrentPcbInfo', [], 4000).catch(() => null),
      bridge.callEda('pcb_PrimitiveComponent.getAll', [], 10000),
    ]);
    if (!Array.isArray(rawComps) || rawComps.length === 0) return null;
    const rows: PcbFallbackComponentRow[] = [];
    for (const item of rawComps as Array<Record<string, unknown>>) {
      if (!item || typeof item !== 'object') continue;
      const other = (item.otherProperty && typeof item.otherProperty === 'object'
        ? item.otherProperty
        : {}) as Record<string, unknown>;
      const rawPads = Array.isArray(item.pads) ? (item.pads as Array<Record<string, unknown>>) : [];
      rows.push({
        uniqueId: str(item.uniqueId || item.primitiveId || item.designator),
        designator: str(item.designator || item.uniqueId),
        name: str(item.name),
        value: str(item.value || other.Value),
        manufacturer: str(item.manufacturer || other.Manufacturer),
        manufacturerId: str(item.manufacturerId || other['Manufacturer Part']),
        supplierId: str(item.supplierId || other['Supplier Part']),
        footprint: str(
          typeof item.footprint === 'string'
            ? item.footprint
            : (item.footprint as Record<string, unknown> | undefined)?.name,
        ),
        addIntoBom: typeof item.addIntoBom === 'boolean' ? item.addIntoBom : true,
        pins: rawPads.map((p) => ({
          number: str(p.padNumber ?? p.number),
          name: str(p.name),
          net: str(p.net),
        })),
      });
    }
    if (!rows.length) return null;
    return buildParsedNetlistFromPcbComponents(
      rows,
      str(doc.parentProjectUuid),
      str((pcbInfo as Record<string, unknown> | null)?.name) || null,
    );
  } catch {
    return null;
  }
}

export async function getParsedNetlist(bridge: EdaBridge, force = false): Promise<ParsedNetlist> {
  if (!force && netlistCache && Date.now() - netlistCache.fetchedAt < NETLIST_CACHE_TTL_MS) {
    return netlistCache;
  }

  const [rawRes, curSchRes, allSchRes] = await Promise.allSettled([
    bridge.callEda('sch_Netlist.getNetlist', [], 20000),
    bridge.callEda('dmt_Schematic.getCurrentSchematicInfo', [], 5000),
    bridge.callEda('dmt_Schematic.getAllSchematicsInfo', [], 5000),
  ]);

  if (rawRes.status === 'rejected' || typeof rawRes.value !== 'string' || !rawRes.value.trim()) {
    const pcbFallback = await tryFetchPcbNetlistFallback(bridge);
    if (pcbFallback) {
      netlistCache = pcbFallback;
      return pcbFallback;
    }
    throw new Error('无法获取原理图或 PCB 网表（请确认当前已打开原理图或 PCB 工程页面）');
  }

  const doc = JSON.parse(rawRes.value) as {
    projectId?: string;
    components?: Record<string, NetlistComponentEntry>;
  };

  const pageUuidToName = new Map<string, string>();
  let schematicName: string | null = null;
  let currentSchUuid = '';
  const schematicPages: string[] = [];
  if (curSchRes.status === 'fulfilled' && curSchRes.value && typeof curSchRes.value === 'object') {
    const cs = curSchRes.value as Record<string, unknown>;
    currentSchUuid = str(cs.uuid);
    schematicName = str(cs.name) || null;
    const pages = Array.isArray(cs.page) ? (cs.page as Array<Record<string, unknown>>) : [];
    for (const p of pages) {
      const nm = str(p.name);
      const u = str(p.uuid);
      if (nm) schematicPages.push(nm);
      if (u && nm) pageUuidToName.set(u, nm);
    }
  }

  const otherSchematics: string[] = [];
  if (allSchRes.status === 'fulfilled' && Array.isArray(allSchRes.value)) {
    for (const s of allSchRes.value as Array<Record<string, unknown>>) {
      const su = str(s.uuid);
      const sn = str(s.name);
      const pages = Array.isArray(s.page) ? (s.page as Array<Record<string, unknown>>) : [];
      for (const p of pages) {
        const u = str(p.uuid);
        const nm = str(p.name);
        if (u && nm) pageUuidToName.set(u, nm);
      }
      if (currentSchUuid && su === currentSchUuid) {
        if (!schematicName && sn) schematicName = sn;
        continue;
      }
      if (sn) {
        const pNames = pages.map((p) => str(p.name)).filter(Boolean);
        otherSchematics.push(pNames.length ? `${sn} (${pNames.join(', ')})` : sn);
      }
    }
  }

  const { components, nets } = parseNetlistJsonComponents(doc);

  const projectId = str(doc.projectId);
  await learnSheetMappings(bridge, projectId, components, pageUuidToName);

  netlistCache = {
    fetchedAt: Date.now(),
    source: 'schematic',
    projectId,
    schematicName,
    schematicPages,
    otherSchematics,
    components,
    nets,
  };
  return netlistCache;
}

const SCH_GET_ALL_TIMEOUT_MS = 25000;
const SCH_WIRES_GET_ALL_TIMEOUT_MS = 20000;
const RPC_TIMEOUT_RE = /REQUEST_TIMEOUT|timed\s*out|超时/i;

/**
 * Fetch schematic components on the active page with generous timeout (25s) and automatic
 * chunked `getAllPrimitiveId` + `get` fallback when `sch_PrimitiveComponent.getAll` times out
 * on dense 70+ component pages (e.g. DAC/MCU sheets with 130+ parts+flags+ports).
 */
export async function fetchAllSchematicComponents(
  bridge: EdaBridge,
  opts: { timeoutMs?: number; types?: Array<'part' | 'netflag' | 'netport' | 'sheet' | 'short_symbol'> } = {},
): Promise<Array<Record<string, unknown>>> {
  const timeoutMs = opts.timeoutMs ?? SCH_GET_ALL_TIMEOUT_MS;
  try {
    const raw = (await bridge.callEda('sch_PrimitiveComponent.getAll', [], timeoutMs)) as
      | Array<Record<string, unknown>>
      | undefined;
    return Array.isArray(raw) ? raw : [];
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!RPC_TIMEOUT_RE.test(msg)) throw err;

    // Fallback: enumerate primitive IDs by component type and fetch in small parallel batches
    const types = opts.types ?? ['part', 'netflag', 'netport', 'sheet', 'short_symbol'];
    const idSet = new Set<string>();
    for (const t of types) {
      try {
        const ids = (await bridge.callEda('sch_PrimitiveComponent.getAllPrimitiveId', [t], 8000)) as
          | string[]
          | undefined;
        if (Array.isArray(ids)) {
          for (const id of ids) {
            if (typeof id === 'string' && id.trim()) idSet.add(id.trim());
          }
        }
      } catch {
        // Skip unsupported type or transient failure; continue with remaining types
      }
    }
    if (idSet.size === 0) throw err;

    const ids = Array.from(idSet);
    const out: Array<Record<string, unknown>> = [];
    const CONCURRENCY = 12;
    for (let i = 0; i < ids.length; i += CONCURRENCY) {
      const batch = ids.slice(i, i + CONCURRENCY);
      const settled = await Promise.allSettled(
        batch.map((id) => bridge.callEda('sch_PrimitiveComponent.get', [id], 6000)),
      );
      for (const s of settled) {
        if (s.status === 'fulfilled' && s.value && typeof s.value === 'object') {
          out.push(s.value as Record<string, unknown>);
        }
      }
    }
    return out;
  }
}

export async function fetchAllSchematicWires(
  bridge: EdaBridge,
  timeoutMs = SCH_WIRES_GET_ALL_TIMEOUT_MS,
): Promise<Array<Record<string, unknown>>> {
  const raw = (await bridge.callEda('sch_PrimitiveWire.getAll', [], timeoutMs)) as
    | Array<Record<string, unknown>>
    | undefined;
  return Array.isArray(raw) ? raw : [];
}

export function clearNetlistCache(): void {
  netlistCache = null;
}
