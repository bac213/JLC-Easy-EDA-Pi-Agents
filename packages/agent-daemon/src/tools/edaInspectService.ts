import fs from 'node:fs/promises';
import path from 'node:path';
import { deflateSync, inflateRawSync, inflateSync } from 'node:zlib';
import type { EdaBridge } from '../bridge/edaBridge.js';
import {
  computeSheetSafeAreaLive,
  getSymbolGeometry,
  isExplicitlyDisabledFlag,
  matchSheetPresetKey,
  roundHalf,
  SHEET_PRESETS,
  type BBox,
  type SheetSafeArea,
} from './edaGeometry.js';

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

function resolvePageLabel(nl: ParsedNetlist, sheetIndex: number | null): string {
  if (sheetIndex == null && nl.source !== 'schematic') {
    return nl.pcbName ? `PCB:${nl.pcbName}` : 'PCB';
  }
  return resolveSheetLabel(nl.projectId, sheetIndex);
}

const SIMPLE_PASSIVE_RE = /^(R|C|L|FB)\d+/i;
const GROUND_OR_HUGE_RAIL_RE = /^(GND|AGND|DGND|PGND|SGND|VSS|AVSS|DVSS|EARTH|PE)$/i;

function str(v: unknown): string {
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

function resolvePopulateFlags(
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

function formatPinRef(designator: string, pin: string, pinName: string, dnp: boolean): string {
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
  opts: { timeoutMs?: number; types?: Array<'part' | 'netflag' | 'netport' | 'sheet'> } = {},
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
    const types = opts.types ?? ['part', 'netflag', 'netport', 'sheet'];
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

export async function getProjectOverview(bridge: EdaBridge) {
  const [projRes, docRes, curPageRes, pagesRes, pcbsRes, compsRes, wiresRes, textsRes] =
    await Promise.allSettled([
      bridge.callEda('dmt_Project.getCurrentProjectInfo', [], 6000),
      bridge.callEda('dmt_SelectControl.getCurrentDocumentInfo', [], 6000),
      bridge.callEda('dmt_Schematic.getCurrentSchematicPageInfo', [], 6000),
      bridge.callEda('dmt_Schematic.getAllSchematicPagesInfo', [], 6000),
      bridge.callEda('dmt_Pcb.getAllPcbsInfo', [], 6000),
      fetchAllSchematicComponents(bridge),
      fetchAllSchematicWires(bridge),
      bridge.callEda('sch_PrimitiveText.getAll', [], 8000),
    ]);

  const proj =
    projRes.status === 'fulfilled' && projRes.value && typeof projRes.value === 'object'
      ? (projRes.value as Record<string, unknown>)
      : null;
  const doc =
    docRes.status === 'fulfilled' && docRes.value && typeof docRes.value === 'object'
      ? (docRes.value as Record<string, unknown>)
      : null;
  const curPage =
    curPageRes.status === 'fulfilled' && curPageRes.value && typeof curPageRes.value === 'object'
      ? (curPageRes.value as Record<string, unknown>)
      : null;
  const rawPages =
    pagesRes.status === 'fulfilled' && Array.isArray(pagesRes.value)
      ? (pagesRes.value as Array<Record<string, unknown>>)
      : [];
  const rawPcbs =
    pcbsRes.status === 'fulfilled' && Array.isArray(pcbsRes.value)
      ? (pcbsRes.value as Array<Record<string, unknown>>)
      : [];
  const rawComps =
    compsRes.status === 'fulfilled' && Array.isArray(compsRes.value)
      ? (compsRes.value as Array<Record<string, unknown>>)
      : [];
  const rawWires =
    wiresRes.status === 'fulfilled' && Array.isArray(wiresRes.value) ? wiresRes.value : [];
  const rawTexts =
    textsRes.status === 'fulfilled' && Array.isArray(textsRes.value) ? textsRes.value : [];

  const currentPageUuid = str(curPage?.uuid);

  const pageCounts = { parts: 0, dnp_parts: 0, netflags: 0, netports: 0, sheets: 0 };
  for (const c of rawComps) {
    const t = str(c.componentType);
    if (t === 'part') {
      pageCounts.parts++;
      const other =
        c.otherProperty && typeof c.otherProperty === 'object'
          ? (c.otherProperty as Record<string, unknown>)
          : {};
      const pop = resolvePopulateFlags(
        c.addIntoBom ?? other['Add into BOM'],
        c.addIntoPcb ?? other['Convert to PCB'],
        str(other['Value']),
        str(c.manufacturerId) || str(c.name),
      );
      if (pop.dnp) pageCounts.dnp_parts++;
    } else if (t === 'netflag') pageCounts.netflags++;
    else if (t === 'netport') pageCounts.netports++;
    else if (t === 'sheet') pageCounts.sheets++;
  }

  let netlistSummary: {
    total_components: number;
    dnp_components: number;
    total_nets: number;
    named_nets: number;
  } | null = null;
  try {
    const nl = await getParsedNetlist(bridge);
    let namedNets = 0;
    for (const netName of nl.nets.keys()) {
      if (!netName.startsWith('$')) namedNets++;
    }
    netlistSummary = {
      total_components: nl.components.length,
      dnp_components: nl.components.filter((c) => c.dnp).length,
      total_nets: nl.nets.size,
      named_nets: namedNets,
    };
  } catch {
    /* ignore if not in schematic */
  }

  return {
    ok: true,
    project: proj
      ? {
          uuid: str(proj.uuid),
          name: str(proj.friendlyName) || str(proj.name),
          description: str(proj.description) || undefined,
        }
      : null,
    current_document: doc
      ? {
          documentType: doc.documentType,
          uuid: str(doc.uuid),
          tabId: str(doc.tabId),
        }
      : null,
    current_schematic_page: curPage
      ? {
          uuid: currentPageUuid,
          name: str(curPage.name),
          parentSchematicName: str(curPage.parentSchematicName),
          parentSchematicUuid: str(curPage.parentSchematicUuid),
        }
      : null,
    schematic_pages: rawPages.map((p) => ({
      uuid: str(p.uuid),
      name: str(p.name),
      schematic: str(p.parentSchematicName),
      isCurrent: str(p.uuid) === currentPageUuid,
    })),
    pcbs: rawPcbs.map((b) => ({
      uuid: str(b.uuid),
      name: str(b.name),
      board: str(b.parentBoardName),
    })),
    current_page_counts: {
      ...pageCounts,
      wires: rawWires.length,
      texts: rawTexts.length,
    },
    project_netlist_summary: netlistSummary,
    tip: '如需跨页查询任意原理图页的器件或网络连接，请直接调用 eda_netlist_query（无需手动切页）。',
  };
}

export class CanvasLockCancelledError extends Error {
  readonly code = 'CANVAS_LOCK_CANCELLED';
  constructor(message = 'Client disconnected before acquiring canvas lock') {
    super(message);
    this.name = 'CanvasLockCancelledError';
  }
}

export class CanvasLockBusyError extends Error {
  readonly code = 'CANVAS_BUSY';
  readonly holderOperation: string;
  readonly heldForMs: number;
  readonly waitedMs: number;
  readonly queueDepth: number;
  constructor(info: {
    holderOperation: string;
    heldForMs: number;
    waitedMs: number;
    queueDepth: number;
    requestedOperation?: string;
  }) {
    const reqPart = info.requestedOperation ? `（等待操作：${info.requestedOperation}）` : '';
    super(
      `[CANVAS_BUSY] EasyEDA 画布事务锁正被「${info.holderOperation}」占用（已耗时 ${Math.round(info.heldForMs)} ms，队列 ${info.queueDepth}），等待 ${Math.round(info.waitedMs)} ms 超时且未触碰画布${reqPart}；请稍后重试，勿误判为写失败。`,
    );
    this.name = 'CanvasLockBusyError';
    this.holderOperation = info.holderOperation;
    this.heldForMs = info.heldForMs;
    this.waitedMs = info.waitedMs;
    this.queueDepth = info.queueDepth;
  }
}

export interface CanvasMutexOptions {
  isCancelled?: () => boolean;
  /** Short human-readable label for diagnostics when another caller hits CANVAS_BUSY. */
  operation?: string;
  /** Optional wait cap before acquiring the mutex; rejects with `CanvasLockBusyError` (`CANVAS_BUSY`, never mutates canvas). */
  acquireTimeoutMs?: number;
}

export interface CanvasMutexSnapshot {
  busy: boolean;
  holderOperation: string | null;
  heldForMs: number;
  queueDepth: number;
}

export type CanvasMutexFn = (<T>(fn: () => Promise<T>, opts?: CanvasMutexOptions) => Promise<T>) & {
  getStatus: () => CanvasMutexSnapshot;
};

/**
 * Lightweight FIFO async mutex for serializing EasyEDA Pro active-tab operations.
 * EasyEDA Pro has a single global active document tab across all RPC calls; wrapping each
 * atomic tool call (ensureTargetSchematicPage + read/write) in this mutex guarantees multiple
 * concurrent script subsessions on different pages NEVER race or draw onto each other's sheet!
 *
 * Enhancements:
 * - Tracks live holder operation & elapsed hold duration (`getStatus()`).
 * - Supports `opts.acquireTimeoutMs` to fail fast with structured `CanvasLockBusyError` (`CANVAS_BUSY`)
 *   BEFORE invoking `fn()`, making busy-lock contention strictly distinguishable from in-flight
 *   `WRITE_UNCONFIRMED` timeouts.
 * - Skips cancelled/timed-out queued callbacks immediately so stale callers never occupy the lock.
 */
export function createCanvasMutex(): CanvasMutexFn {
  let tail: Promise<unknown> = Promise.resolve();
  let holderOperation: string | null = null;
  let holderStartedAt = 0;
  let queuedCount = 0;

  const mutex = (<T>(fn: () => Promise<T>, opts?: CanvasMutexOptions): Promise<T> => {
    const reqOp = opts?.operation?.trim() || 'eda_canvas_op';
    const enqueuedAt = Date.now();
    queuedCount++;
    let waitTimedOut = false;
    let acquireTimer: ReturnType<typeof setTimeout> | null = null;

    const resultPromise = new Promise<T>((resolve, reject) => {
      const clearTimer = () => {
        if (acquireTimer) {
          clearTimeout(acquireTimer);
          acquireTimer = null;
        }
      };

      if (
        typeof opts?.acquireTimeoutMs === 'number' &&
        Number.isFinite(opts.acquireTimeoutMs) &&
        opts.acquireTimeoutMs > 0
      ) {
        acquireTimer = setTimeout(() => {
          waitTimedOut = true;
          clearTimer();
          reject(
            new CanvasLockBusyError({
              holderOperation: holderOperation ?? 'unknown_canvas_op',
              heldForMs: holderStartedAt > 0 ? Date.now() - holderStartedAt : 0,
              waitedMs: Date.now() - enqueuedAt,
              queueDepth: Math.max(0, queuedCount - 1),
              requestedOperation: reqOp,
            }),
          );
        }, opts.acquireTimeoutMs);
      }

      const runNext = async () => {
        queuedCount = Math.max(0, queuedCount - 1);
        clearTimer();
        if (waitTimedOut) return;
        if (opts?.isCancelled?.()) {
          reject(new CanvasLockCancelledError());
          return;
        }
        holderOperation = reqOp;
        holderStartedAt = Date.now();
        try {
          const value = await fn();
          resolve(value);
        } catch (err) {
          reject(err);
        } finally {
          holderOperation = null;
          holderStartedAt = 0;
        }
      };

      tail = tail.then(runNext, runNext);
    });

    return resultPromise;
  }) as CanvasMutexFn;

  mutex.getStatus = (): CanvasMutexSnapshot => ({
    busy: holderOperation !== null,
    holderOperation,
    heldForMs: holderStartedAt > 0 ? Date.now() - holderStartedAt : 0,
    queueDepth: queuedCount,
  });

  return mutex;
}

const DEFAULT_BLANK_PAGE_NAME_RE = /^(p\d+|page\s*\d+|schematic\s*page\s*\d+|原理图页\s*\d+)$/i;

/**
 * Wait for EasyEDA Pro's asynchronous project tree (DMT_Project.waitForReady, v4.1.79+).
 * Falls back cleanly to a brief settle delay on older builds or test mocks.
 */
export async function waitForProjectTreeReady(
  bridge: EdaBridge,
  timeoutMs = 10000,
): Promise<boolean> {
  try {
    const res = await bridge.callEda('dmt_Project.waitForReady', [undefined, timeoutMs], timeoutMs + 2000);
    if (res === true) return true;
  } catch {
    // Older client or mock without waitForReady
  }
  await new Promise((r) => setTimeout(r, 150));
  return false;
}

/**
 * Wait for EasyEDA Pro schematic canvas/read-model consistency (SCH_Document.waitForAllDocsConsistent, v4.1.118+).
 * Safe no-op on older builds or test mocks.
 */
export async function waitForSchematicDocsConsistent(
  bridge: EdaBridge,
  timeoutMs = 15000,
): Promise<boolean> {
  try {
    const res = (await bridge.callEda(
      'sch_Document.waitForAllDocsConsistent',
      [{ timeoutMs }],
      timeoutMs + 2000,
    )) as Record<string, unknown> | boolean | undefined;
    if (res === true) return true;
    if (res && typeof res === 'object' && res.ok === true) return true;
  } catch {
    // Older client or mock without waitForAllDocsConsistent
  }
  return false;
}

/**
 * Wait until a newly created schematic page actually appears in EasyEDA Pro's async project tree.
 * Empirically on v4.1.126 cloud/team projects, `dmt_Project.waitForReady()` returns `true` immediately
 * even before a newly created page or rename propagates into `getSchematicPageInfo` (~450-1500ms).
 */
export async function waitForSchematicPageInTree(
  bridge: EdaBridge,
  pageUuid: string,
  maxWaitMs = 3500,
): Promise<{ found: boolean; name?: string }> {
  if (!pageUuid) return { found: false };
  const deadline = Date.now() + maxWaitMs;
  let lastName = '';
  while (Date.now() <= deadline) {
    try {
      const info = (await bridge.callEda('dmt_Schematic.getSchematicPageInfo', [pageUuid], 5000)) as
        | Record<string, unknown>
        | undefined;
      if (info && typeof info === 'object' && str(info.uuid)) {
        lastName = str(info.name);
        return { found: true, name: lastName || undefined };
      }
    } catch {
      // Fallback to getAllSchematicPagesInfo
    }
    try {
      const all = (await bridge.callEda('dmt_Schematic.getAllSchematicPagesInfo', [], 5000)) as
        | Array<Record<string, unknown>>
        | undefined;
      if (Array.isArray(all)) {
        const hit = all.find((p) => str(p.uuid) === pageUuid);
        if (hit) {
          lastName = str(hit.name);
          return { found: true, name: lastName || undefined };
        }
      } else {
        // Legacy mock doesn't return array
        return { found: true };
      }
    } catch {
      return { found: true };
    }
    if (Date.now() + 250 > deadline) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  return { found: false, name: lastName || undefined };
}

/**
 * Rename a schematic page with async tree registration check, boolean/exception diagnostics,
 * and patient read-back polling (fixes EasyEDA Pro's ~450-1500ms async project-tree propagation
 * where `waitForReady()` returns `true` immediately while `getSchematicPageInfo` still holds the old name).
 */
export async function renameSchematicPageVerified(
  bridge: EdaBridge,
  pageUuid: string,
  desiredName: string,
): Promise<{ ok: boolean; actualName?: string; error?: string }> {
  const desired = desiredName.trim();
  if (!pageUuid || !desired) {
    return { ok: false, error: 'renameSchematicPageVerified 需要非空 pageUuid 与 desiredName' };
  }

  const readCurrentName = async (): Promise<{
    known: boolean;
    exists: boolean;
    name: string;
  }> => {
    try {
      const info = (await bridge.callEda('dmt_Schematic.getSchematicPageInfo', [pageUuid], 5000)) as
        | Record<string, unknown>
        | undefined;
      if (info && typeof info === 'object' && str(info.name)) {
        return { known: true, exists: true, name: str(info.name) };
      }
    } catch {
      // Fall back to getAllSchematicPagesInfo
    }
    try {
      const rawPages = (await bridge.callEda('dmt_Schematic.getAllSchematicPagesInfo', [], 6000)) as
        | Array<Record<string, unknown>>
        | undefined;
      if (Array.isArray(rawPages)) {
        const found = rawPages.find((p) => str(p.uuid) === pageUuid);
        if (found) {
          return { known: true, exists: true, name: str(found.name) };
        }
        return { known: true, exists: false, name: '' };
      }
    } catch {
      // Ignore read errors on minimal mocks
    }
    return { known: false, exists: false, name: '' };
  };

  let lastActualName = '';
  let lastApiDetail = '';

  for (let attempt = 0; attempt < 3; attempt++) {
    await waitForProjectTreeReady(bridge, 8000);
    let renameOk = false;
    try {
      const res = await bridge.callEda(
        'dmt_Schematic.modifySchematicPageName',
        [pageUuid, desired],
        8000,
      );
      lastApiDetail = `ret=${String(res)}`;
      // Treat undefined as legacy/mock success; explicit false means rename was rejected!
      renameOk = res !== false;
    } catch (err) {
      renameOk = false;
      lastApiDetail = `err=${err instanceof Error ? err.message : String(err)}`;
    }

    await waitForProjectTreeReady(bridge, 8000);

    // When EasyEDA Pro accepted the rename (`res !== false`), poll patiently for up to 2.75s
    // (empirically takes ~450-1200ms on cloud/team projects) before retrying the write!
    const maxPolls = renameOk ? 11 : 1;
    for (let poll = 0; poll < maxPolls; poll++) {
      const snap = await readCurrentName();
      if (!snap.known || !snap.exists) {
        if (renameOk) return { ok: true, actualName: desired };
        break;
      }
      lastActualName = snap.name;
      if (lastActualName.toLowerCase() === desired.toLowerCase()) {
        return { ok: true, actualName: lastActualName };
      }
      if (poll + 1 < maxPolls) {
        await new Promise((r) => setTimeout(r, 250));
      }
    }

    if (attempt < 2) {
      if (!renameOk) {
        // EasyEDA Pro may reject modifySchematicPageName when the target page tab is not yet active/open
        await bridge.callEda('dmt_EditorControl.openDocument', [pageUuid], 8000).catch(() => {});
        await bridge
          .callEda('dmt_EditorControl.waitForDocumentReady', [pageUuid, 5000], 6000)
          .catch(() => {});
      }
      await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
    }
  }

  return {
    ok: false,
    actualName: lastActualName || undefined,
    error: `重命名原理图页失败：期望 "${desired}"，工程树回读仍为 "${lastActualName || '未知'}"（pageUuid=${pageUuid}${lastApiDetail ? `, ${lastApiDetail}` : ''}）`,
  };
}

export interface SchematicPageTitleBlockFieldPatch {
  value: string | number | boolean;
  showTitle?: boolean;
  showValue?: boolean;
}

export interface SchematicPagePropertiesInput {
  /** Preset sheet size: A4 / A3 / A2 / A1 / A0 / LETTER / Custom */
  page_size?: string;
  /** Sheet width in schematic 10mil units (e.g. A3 = 1655, A4 = 1170) */
  width?: number;
  /** Sheet height in schematic 10mil units (e.g. A3 = 1170, A4 = 825) */
  height?: number;
  /** Show or hide the bottom-right title block (明细表). Newly created pages default to false. */
  show_title_block?: boolean;
  /** Show or hide the drawing border (边框). */
  show_border?: boolean;
  /** Title block corner position (e.g. "3" = bottom-right / 右下). */
  title_block_position?: string;
  /** Border zone/region start corner (e.g. "1" = top-left / 左上). */
  region_start?: string;
  /** Horizontal border zone count (X轴分区数量). */
  x_region_count?: number;
  /** Vertical border zone count (Y轴分区数量). */
  y_region_count?: number;
  /** Border blade width in 10mil units (刃带宽, e.g. 10 = 0.1inch). */
  blade_width?: number;
  /** Border color hex string (e.g. "#A000" or ""). */
  border_color?: string;
  /** Arbitrary title block fields (Company, Version, Drawed, Reviewed, Part Number, Name, Description, Page Size, etc.) */
  title_block_fields?: Record<
    string,
    string | number | boolean | SchematicPageTitleBlockFieldPatch
  >;
}

export const DEFAULT_NEW_PAGE_PROPERTIES: SchematicPagePropertiesInput = {
  page_size: 'A3',
  show_title_block: false,
};

function normalizePageSizeRequest(raw?: string): {
  presetKey?: string;
  canonicalName?: string;
  isCustom?: boolean;
  error?: string;
} {
  if (raw === undefined) return {};
  const trimmed = raw.trim();
  if (!trimmed) return {};
  const upper = trimmed.toUpperCase();
  if (upper === 'CUSTOM' || trimmed === '自定义') {
    return { canonicalName: 'Custom', isCustom: true };
  }
  if (SHEET_PRESETS[upper]) {
    return {
      presetKey: upper,
      canonicalName: upper === 'LETTER' ? 'Letter' : upper,
    };
  }
  return {
    error: `不支持的图幅尺寸 "${raw}"（合法值：A4 / A3 / A2 / A1 / A0 / LETTER / Custom）`,
  };
}

function readTitleBlockNum(
  tb: Record<string, { value?: unknown }> | undefined,
  key: string,
): number | undefined {
  const v = tb?.[key]?.value;
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v.trim());
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

/**
 * Configure schematic page properties (sheet size, width/height, border, title block visibility & fields)
 * via EasyEDA Pro's `dmt_Schematic.modifySchematicPageTitleBlock` with active-page switching,
 * 3-field normalization, defensive fallback across EDA kernel versions, and read-back verification.
 */
/**
 * Detect whether EasyEDA Pro's `titleBlockData` on a schematic page is ready for
 * `dmt_Schematic.modifySchematicPageTitleBlock`.
 * - Non-empty `titleBlockData` object => `true`.
 * - Explicit empty object `{}` on a page with a sheet (`hasSheet !== false`) => `false`
 *   (EasyEDA Pro kernel rejects `modifySchematicPageTitleBlock` with "明细表定义尚未就绪").
 * - Omitted `titleBlockData` (e.g. minimal unit-test mocks) => `true` for backward compatibility.
 */
export function isTitleBlockDataReady(
  pageInfo: Record<string, unknown> | null | undefined,
  safeArea?: SheetSafeArea,
): boolean {
  if (!pageInfo || typeof pageInfo !== 'object') return true;
  if (!('titleBlockData' in pageInfo) || pageInfo.titleBlockData === undefined || pageInfo.titleBlockData === null) {
    return true;
  }
  if (typeof pageInfo.titleBlockData === 'object' && !Array.isArray(pageInfo.titleBlockData)) {
    const keys = Object.keys(pageInfo.titleBlockData as Record<string, unknown>);
    if (keys.length === 0) {
      return safeArea?.has_sheet === false;
    }
    return true;
  }
  return true;
}

export async function configureSchematicPageProperties(
  bridge: EdaBridge,
  targetPage: string | undefined,
  props: SchematicPagePropertiesInput,
  opts: { skipPageSwitch?: boolean } = {},
): Promise<{
  ok: boolean;
  page_uuid?: string;
  page_name?: string;
  applied_keys?: string[];
  show_title_block?: boolean;
  page_size?: string;
  width?: number;
  height?: number;
  show_border?: boolean;
  canvas?: SheetSafeArea;
  warning?: string;
  title_block_uninitialized?: boolean;
  retryable?: boolean;
  error?: string;
}> {
  if (!props || typeof props !== 'object') {
    return { ok: false, error: 'update_page 缺少 page_properties 参数对象' };
  }

  const sizeNorm = normalizePageSizeRequest(props.page_size);
  if (sizeNorm.error) {
    return { ok: false, error: sizeNorm.error };
  }
  if (props.width !== undefined && (!Number.isFinite(props.width) || props.width < 300)) {
    return { ok: false, error: `图页宽度 width=${String(props.width)} 无效（需 >= 300，单位 10mil；如 A3=1655）` };
  }
  if (props.height !== undefined && (!Number.isFinite(props.height) || props.height < 300)) {
    return { ok: false, error: `图页高度 height=${String(props.height)} 无效（需 >= 300，单位 10mil；如 A3=1170）` };
  }

  const hasAnyProp =
    sizeNorm.canonicalName !== undefined ||
    props.width !== undefined ||
    props.height !== undefined ||
    props.show_title_block !== undefined ||
    props.show_border !== undefined ||
    props.title_block_position !== undefined ||
    props.region_start !== undefined ||
    props.x_region_count !== undefined ||
    props.y_region_count !== undefined ||
    props.blade_width !== undefined ||
    props.border_color !== undefined ||
    (props.title_block_fields !== undefined && Object.keys(props.title_block_fields).length > 0);

  if (!hasAnyProp) {
    return {
      ok: false,
      error:
        'update_page 至少需要提供一个图页属性（page_size / width / height / show_title_block / show_border / title_block_position / region_start / x_region_count / y_region_count / blade_width / border_color / title_block_fields）',
    };
  }

  let pageUuid = '';
  let pageName = '';
  let pageInfo: Record<string, unknown> | undefined;

  if (!opts.skipPageSwitch && targetPage?.trim()) {
    const sw = await ensureTargetSchematicPage(bridge, targetPage.trim());
    if (!sw.ok) {
      return { ok: false, error: sw.error ?? `无法切换到目标图页 "${targetPage.trim()}"` };
    }
    pageUuid = str(sw.pageUuid);
    pageName = str(sw.pageName);
    pageInfo = sw.pageInfo ?? undefined;
  } else {
    try {
      const cur = (await bridge.callEda('dmt_Schematic.getCurrentSchematicPageInfo', [], 6000)) as
        | Record<string, unknown>
        | undefined;
      if (cur && typeof cur === 'object') {
        pageInfo = cur;
        pageUuid = str(cur.uuid);
        pageName = str(cur.name);
      }
    } catch {
      // Non-fatal on minimal mocks
    }
  }

  const readLatestPageInfo = async (): Promise<Record<string, unknown> | undefined> => {
    if (pageUuid) {
      try {
        const info = (await bridge.callEda('dmt_Schematic.getSchematicPageInfo', [pageUuid], 6000)) as
          | Record<string, unknown>
          | undefined;
        if (info && typeof info === 'object') return info;
      } catch {
        // Fallback below
      }
    }
    try {
      const cur = (await bridge.callEda('dmt_Schematic.getCurrentSchematicPageInfo', [], 6000)) as
        | Record<string, unknown>
        | undefined;
      if (cur && typeof cur === 'object') return cur;
    } catch {
      // Ignore on minimal mocks
    }
    return undefined;
  };

  if (!pageInfo) {
    pageInfo = await readLatestPageInfo();
    if (pageInfo) {
      pageUuid = pageUuid || str(pageInfo.uuid);
      pageName = pageName || str(pageInfo.name);
    }
  }

  // If EasyEDA Pro returned an empty `titleBlockData: {}` (newly created/unopened sheet),
  // attempt one openDocument + waitForDocumentReady cycle and re-read pageInfo to see if kernel initializes it.
  if (pageInfo && !isTitleBlockDataReady(pageInfo) && pageUuid) {
    await bridge.callEda('dmt_EditorControl.openDocument', [pageUuid], 8000).catch(() => {});
    await bridge
      .callEda('dmt_EditorControl.waitForDocumentReady', [pageUuid, 4000], 5000)
      .catch(() => {});
    const refreshed = await readLatestPageInfo();
    if (refreshed) {
      pageInfo = refreshed;
    }
  }

  const existingTb =
    pageInfo?.titleBlockData && typeof pageInfo.titleBlockData === 'object'
      ? (pageInfo.titleBlockData as Record<
          string,
          { showTitle?: unknown; showValue?: unknown; value?: unknown }
        >)
      : undefined;

  const getVisibility = (
    key: string,
    defaultShowValue = false,
  ): { showTitle: boolean; showValue: boolean } => {
    const cur = existingTb?.[key];
    return {
      showTitle: cur?.showTitle === true,
      showValue: typeof cur?.showValue === 'boolean' ? cur.showValue : defaultShowValue,
    };
  };

  type TbEntry = { showTitle: boolean; showValue: boolean; value: unknown };
  const tbData: Record<string, TbEntry> = {};

  let targetWidth: number | undefined;
  let targetHeight: number | undefined;

  if (sizeNorm.presetKey) {
    const preset = SHEET_PRESETS[sizeNorm.presetKey];
    targetWidth = roundHalf(props.width ?? preset.width);
    targetHeight = roundHalf(props.height ?? preset.height);
    tbData['Size'] = { showTitle: false, showValue: false, value: sizeNorm.canonicalName };
    tbData['Page Size'] = { ...getVisibility('Page Size', false), value: sizeNorm.canonicalName };
    tbData['Width'] = { showTitle: false, showValue: false, value: targetWidth };
    tbData['Height'] = { showTitle: false, showValue: false, value: targetHeight };
  } else {
    if (sizeNorm.isCustom) {
      tbData['Size'] = { showTitle: false, showValue: false, value: 'Custom' };
    }
    if (props.width !== undefined) {
      targetWidth = roundHalf(props.width);
      tbData['Width'] = { showTitle: false, showValue: false, value: targetWidth };
    }
    if (props.height !== undefined) {
      targetHeight = roundHalf(props.height);
      tbData['Height'] = { showTitle: false, showValue: false, value: targetHeight };
    }
    if (targetWidth !== undefined && targetHeight !== undefined && !sizeNorm.isCustom) {
      const matched = matchSheetPresetKey(targetWidth, targetHeight);
      if (matched) {
        const canonical = matched === 'LETTER' ? 'Letter' : matched;
        tbData['Size'] = { showTitle: false, showValue: false, value: canonical };
        tbData['Page Size'] = { ...getVisibility('Page Size', false), value: canonical };
      }
    }
  }

  const currentBorderDisabled = isExplicitlyDisabledFlag(existingTb?.Border?.value);
  if (props.show_border !== undefined) {
    const wantDisabled = !props.show_border;
    // EasyEDA Pro's `modifySchematicPageTitleBlock` can accidentally toggle Border OFF when re-sending
    // `{ showTitle: false, showValue: false, value: '1' }` on a page whose border is ALREADY visible!
    // Skip writing `Border` when already in the requested state; otherwise preserve showValue=true.
    if (wantDisabled !== currentBorderDisabled) {
      tbData['Border'] = {
        showTitle: false,
        showValue: props.show_border,
        value: props.show_border ? '1' : '0',
      };
    }
  }
  if (props.title_block_position !== undefined && props.title_block_position.trim() !== '') {
    tbData['Title Block Position'] = {
      showTitle: false,
      showValue: false,
      value: props.title_block_position.trim(),
    };
  }
  if (props.region_start !== undefined && props.region_start.trim() !== '') {
    tbData['Region Start'] = {
      showTitle: false,
      showValue: false,
      value: props.region_start.trim(),
    };
  }
  if (props.x_region_count !== undefined && Number.isFinite(props.x_region_count)) {
    tbData['X Region Count'] = {
      showTitle: false,
      showValue: false,
      value: Math.max(1, Math.round(props.x_region_count)),
    };
  }
  if (props.y_region_count !== undefined && Number.isFinite(props.y_region_count)) {
    tbData['Y Region Count'] = {
      showTitle: false,
      showValue: false,
      value: Math.max(1, Math.round(props.y_region_count)),
    };
  }
  if (props.blade_width !== undefined && Number.isFinite(props.blade_width)) {
    tbData['Blade Width'] = {
      showTitle: false,
      showValue: false,
      value: Math.max(0, roundHalf(props.blade_width)),
    };
  }
  if (props.border_color !== undefined) {
    tbData['Color'] = { showTitle: false, showValue: false, value: props.border_color.trim() };
  }

  if (props.title_block_fields) {
    for (const [rawKey, rawVal] of Object.entries(props.title_block_fields)) {
      const key = rawKey.trim();
      if (!key || rawVal === undefined) continue;
      if (typeof rawVal === 'object' && rawVal !== null && 'value' in rawVal) {
        const baseVis = getVisibility(key, true);
        tbData[key] = {
          showTitle: typeof rawVal.showTitle === 'boolean' ? rawVal.showTitle : baseVis.showTitle,
          showValue: typeof rawVal.showValue === 'boolean' ? rawVal.showValue : baseVis.showValue,
          value: rawVal.value,
        };
      } else {
        tbData[key] = {
          ...getVisibility(key, true),
          value: rawVal,
        };
      }
    }
  }

  const showTitleBlockArg =
    typeof props.show_title_block === 'boolean' ? props.show_title_block : undefined;

  const invokeModify = async (
    showTb: boolean | undefined,
    data: Record<string, TbEntry> | undefined,
  ): Promise<{ ok: boolean; error?: string }> => {
    const hasData = Boolean(data && Object.keys(data).length > 0);
    if (showTb === undefined && !hasData) return { ok: true };
    const args: unknown[] = hasData ? [showTb, data] : [showTb];
    try {
      const res = await bridge.callEda('dmt_Schematic.modifySchematicPageTitleBlock', args, 10000);
      if (res === false) {
        return { ok: false, error: 'dmt_Schematic.modifySchematicPageTitleBlock 返回 false' };
      }
      return { ok: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // EasyEDA Pro kernel throws `TypeError: Cannot convert undefined or null to object` when
      // modifying only `showTitleBlock` without a 2nd object argument `{}`: retry once with `[showTb, {}]`.
      if (!hasData && /TypeError|cannot convert undefined or null to object/i.test(msg)) {
        try {
          const retryRes = await bridge.callEda(
            'dmt_Schematic.modifySchematicPageTitleBlock',
            [showTb, {}],
            10000,
          );
          if (retryRes !== false) return { ok: true };
          return { ok: false, error: 'dmt_Schematic.modifySchematicPageTitleBlock([showTb, {}]) 返回 false' };
        } catch (retryErr) {
          return { ok: false, error: retryErr instanceof Error ? retryErr.message : String(retryErr) };
        }
      }
      return { ok: false, error: msg };
    }
  };

  const warnings: string[] = [];
  let appliedKeys = Object.keys(tbData);
  let writeRes = await invokeModify(showTitleBlockArg, appliedKeys.length > 0 ? tbData : undefined);
  const isTitleBlockNotReadyErr = (errMsg?: string) =>
    typeof errMsg === 'string' && /明细表定义尚未就绪/.test(errMsg);

  // Defensive fallbacks for EasyEDA Pro kernel strictness on `Size` / `Width` / `Height`:
  if (!writeRes.ok && appliedKeys.length > 0 && !isTitleBlockNotReadyErr(writeRes.error)) {
    // Fallback 1: if `Size` + `Width`/`Height` together triggered TypeError/INVALID_PARAM, send `Size` without Width/Height
    if (tbData['Size'] && (tbData['Width'] || tbData['Height'])) {
      const withoutWH: Record<string, TbEntry> = { ...tbData };
      delete withoutWH['Width'];
      delete withoutWH['Height'];
      const retry1 = await invokeModify(showTitleBlockArg, withoutWH);
      if (retry1.ok) {
        writeRes = retry1;
        appliedKeys = Object.keys(withoutWH);
      }
    }
    // Fallback 2: if `Size` itself was rejected (e.g. Custom / Letter casing), send `Width`/`Height` + remaining fields without `Size`
    if (!writeRes.ok && tbData['Size']) {
      const withoutSize: Record<string, TbEntry> = { ...tbData };
      delete withoutSize['Size'];
      const retry2 = await invokeModify(showTitleBlockArg, withoutSize);
      if (retry2.ok) {
        writeRes = retry2;
        appliedKeys = Object.keys(withoutSize);
        warnings.push(`Size 键未被当前 EDA 内核接受，已回退通过 Width/Height 更新图幅`);
      }
    }
    // Fallback 3: apply `showTitleBlock` standalone if combined call failed
    if (!writeRes.ok && showTitleBlockArg !== undefined) {
      const retry3 = await invokeModify(showTitleBlockArg, undefined);
      if (retry3.ok) {
        warnings.push(
          `明细表可见性已更新为 ${showTitleBlockArg}，但部分图页属性未写入：${writeRes.error ?? '未知错误'}`,
        );
        writeRes = retry3;
        appliedKeys = [];
      }
    }
  }

  if (!writeRes.ok) {
    const rawErr = writeRes.error ?? '未知错误';
    if (isTitleBlockNotReadyErr(rawErr)) {
      return {
        ok: false,
        ...(pageUuid ? { page_uuid: pageUuid } : {}),
        ...(pageName ? { page_name: pageName } : {}),
        title_block_uninitialized: true,
        retryable: false,
        error: `修改图页属性失败：${rawErr}。立创当前图页 titleBlockData 为空，API 无法修改图幅/明细表，重复重试无效；请勿循环重试 update_page，请直接在当前图幅安全区内排布（避开 title_block_bbox）或拆新页。`,
      };
    }
    return {
      ok: false,
      ...(pageUuid ? { page_uuid: pageUuid } : {}),
      ...(pageName ? { page_name: pageName } : {}),
      error: `修改图页属性失败：${rawErr}`,
    };
  }

  // Read back & self-heal if EasyEDA Pro accepted `Size` without updating `Width`/`Height` (or vice versa)
  let afterInfo = await readLatestPageInfo();
  const afterTb =
    afterInfo?.titleBlockData && typeof afterInfo.titleBlockData === 'object'
      ? (afterInfo.titleBlockData as Record<string, { value?: unknown }>)
      : undefined;

  if (targetWidth !== undefined && targetHeight !== undefined && afterTb) {
    const readW = readTitleBlockNum(afterTb, 'Width');
    const readH = readTitleBlockNum(afterTb, 'Height');
    if (
      readW !== undefined &&
      readH !== undefined &&
      (Math.abs(readW - targetWidth) > 20 || Math.abs(readH - targetHeight) > 20)
    ) {
      const whFix = await invokeModify(undefined, {
        Width: { showTitle: false, showValue: false, value: targetWidth },
        Height: { showTitle: false, showValue: false, value: targetHeight },
      });
      if (whFix.ok) {
        if (!appliedKeys.includes('Width')) appliedKeys.push('Width');
        if (!appliedKeys.includes('Height')) appliedKeys.push('Height');
        afterInfo = (await readLatestPageInfo()) ?? afterInfo;
      } else {
        warnings.push(
          `回读尺寸仍为 ${readW}×${readH}（期望 ${targetWidth}×${targetHeight}），补写 Width/Height 失败：${whFix.error ?? ''}`,
        );
      }
    }
  }

  if (
    showTitleBlockArg !== undefined &&
    afterInfo &&
    typeof afterInfo.showTitleBlock === 'boolean' &&
    afterInfo.showTitleBlock !== showTitleBlockArg
  ) {
    const tbFix = await invokeModify(showTitleBlockArg, {
      'Title Block': { showTitle: false, showValue: false, value: showTitleBlockArg ? '1' : '0' },
    });
    if (tbFix.ok) {
      afterInfo = (await readLatestPageInfo()) ?? afterInfo;
    }
  }

  // Self-heal Border visibility if caller explicitly requested show_border and readback still disagrees
  if (props.show_border !== undefined && afterInfo) {
    const curAfterTb =
      afterInfo.titleBlockData && typeof afterInfo.titleBlockData === 'object'
        ? (afterInfo.titleBlockData as Record<string, { value?: unknown }>)
        : undefined;
    const readBorderEnabled = !isExplicitlyDisabledFlag(curAfterTb?.Border?.value);
    if (readBorderEnabled !== props.show_border) {
      for (const candidateVal of props.show_border ? [true, 1, '1'] : [false, 0, '0']) {
        const borderFix = await invokeModify(undefined, {
          Border: { showTitle: false, showValue: props.show_border, value: candidateVal },
        });
        if (!borderFix.ok) continue;
        const refreshed = await readLatestPageInfo();
        if (refreshed) {
          afterInfo = refreshed;
          const refTb =
            refreshed.titleBlockData && typeof refreshed.titleBlockData === 'object'
              ? (refreshed.titleBlockData as Record<string, { value?: unknown }>)
              : undefined;
          if (!isExplicitlyDisabledFlag(refTb?.Border?.value) === props.show_border) {
            if (!appliedKeys.includes('Border')) appliedKeys.push('Border');
            break;
          }
        }
      }
    }
  }

  const finalInfo = afterInfo ?? pageInfo;
  const finalTb =
    finalInfo?.titleBlockData && typeof finalInfo.titleBlockData === 'object'
      ? (finalInfo.titleBlockData as Record<string, { value?: unknown }>)
      : undefined;

  let canvas: SheetSafeArea | undefined;
  try {
    const rawComps = await fetchAllSchematicComponents(bridge);
    canvas = await computeSheetSafeAreaLive(
      bridge,
      Array.isArray(rawComps) ? rawComps : [],
      finalInfo,
    );
  } catch {
    // Non-fatal on mocks that don't expose getAll
  }

  const finalWidth = readTitleBlockNum(finalTb, 'Width') ?? canvas?.sheet_size?.width ?? targetWidth;
  const finalHeight = readTitleBlockNum(finalTb, 'Height') ?? canvas?.sheet_size?.height ?? targetHeight;
  const finalShowTitleBlock =
    typeof finalInfo?.showTitleBlock === 'boolean'
      ? finalInfo.showTitleBlock
      : (canvas?.show_title_block ?? showTitleBlockArg);
  const finalShowBorder =
    finalTb?.Border !== undefined
      ? String(finalTb.Border.value ?? '1').trim() !== '0'
      : (canvas?.show_border ?? props.show_border);

  return {
    ok: true,
    ...(pageUuid ? { page_uuid: pageUuid } : {}),
    ...(pageName ? { page_name: pageName } : {}),
    applied_keys: showTitleBlockArg !== undefined ? ['showTitleBlock', ...appliedKeys] : appliedKeys,
    ...(finalShowTitleBlock !== undefined ? { show_title_block: finalShowTitleBlock } : {}),
    ...(canvas?.page_size ? { page_size: canvas.page_size } : sizeNorm.canonicalName ? { page_size: sizeNorm.canonicalName } : {}),
    ...(finalWidth !== undefined ? { width: finalWidth } : {}),
    ...(finalHeight !== undefined ? { height: finalHeight } : {}),
    ...(finalShowBorder !== undefined ? { show_border: finalShowBorder } : {}),
    ...(canvas ? { canvas } : {}),
    ...(warnings.length > 0 ? { warning: warnings.join('；') } : {}),
  };
}

/**
 * Schematic "worktree" provisioner: ensure `targetPage` exists before launching a script subsession.
 * 1. Reuses exact matching existing page (by UUID or name);
 * 2. Else if a default blank page (e.g. "P1" with 0 parts & 0 wires) exists, renames and reuses it;
 * 3. Else creates a brand new schematic page with `targetPage` name, waiting on DMT_Project.waitForReady.
 * Newly created or blank-reused pages are automatically configured to A3 (1655×1170) with title block hidden
 * unless explicit `pageProperties` overrides are supplied.
 */
export async function ensureOrCreateSchematicPage(
  bridge: EdaBridge,
  targetPage: string,
  pageProperties?: SchematicPagePropertiesInput,
): Promise<{
  ok: boolean;
  action?: 'reused' | 'renamed_blank' | 'created' | 'reused_blank_unrenamed' | 'created_unrenamed';
  pageName?: string;
  pageUuid?: string;
  requestedName?: string;
  renameWarning?: string;
  pageConfig?: {
    applied: boolean;
    page_size?: string;
    width?: number;
    height?: number;
    show_title_block?: boolean;
    warning?: string;
  };
  error?: string;
}> {
  const desired = targetPage.trim();
  if (!desired) {
    return { ok: false, error: 'ensureOrCreateSchematicPage 需要非空的 target_page 名称' };
  }

  const applyPageDefaultsBestEffort = async (
    pageUuid: string,
    propsToApply: SchematicPagePropertiesInput,
  ) => {
    try {
      const cfg = await configureSchematicPageProperties(bridge, pageUuid, propsToApply, {
        skipPageSwitch: true,
      });
      if (cfg.ok) {
        return {
          applied: true,
          ...(cfg.page_size ? { page_size: cfg.page_size } : {}),
          ...(cfg.width !== undefined ? { width: cfg.width } : {}),
          ...(cfg.height !== undefined ? { height: cfg.height } : {}),
          ...(cfg.show_title_block !== undefined ? { show_title_block: cfg.show_title_block } : {}),
          ...(cfg.warning ? { warning: cfg.warning } : {}),
        };
      }
      return { applied: false, warning: cfg.error };
    } catch (err) {
      return {
        applied: false,
        warning: err instanceof Error ? err.message : String(err),
      };
    }
  };

  const rawPages = (await bridge.callEda('dmt_Schematic.getAllSchematicPagesInfo', [], 8000)) as
    | Array<Record<string, unknown>>
    | undefined;
  const pages = Array.isArray(rawPages) ? rawPages : [];

  const desiredLow = desired.toLowerCase();
  const exact =
    pages.find((p) => str(p.uuid).toLowerCase() === desiredLow) ??
    pages.find((p) => str(p.name).toLowerCase() === desiredLow);

  if (exact) {
    const exactUuid = str(exact.uuid);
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
    if (pageProperties && Object.keys(pageProperties).length > 0 && exactUuid) {
      const sw = await ensureTargetSchematicPage(bridge, exactUuid);
      if (sw.ok) {
        pageConfig = await applyPageDefaultsBestEffort(exactUuid, pageProperties);
      }
    }
    return {
      ok: true,
      action: 'reused',
      pageName: str(exact.name) || desired,
      pageUuid: exactUuid,
      ...(pageConfig ? { pageConfig } : {}),
    };
  }

  const effectiveNewPageProps: SchematicPagePropertiesInput = {
    ...DEFAULT_NEW_PAGE_PROPERTIES,
    ...(pageProperties ?? {}),
  };

  // Check if there is a default empty blank page ("P1" / "Page1" / leftover empty "P2") we can cleanly rename and reuse
  const blankCandidates = pages.filter((p) => DEFAULT_BLANK_PAGE_NAME_RE.test(str(p.name)));
  for (const blankCandidate of blankCandidates) {
    const candUuid = str(blankCandidate.uuid);
    if (!candUuid) continue;
    const sw = await ensureTargetSchematicPage(bridge, candUuid);
    if (!sw.ok) continue;
    const [cRes, wRes] = await Promise.allSettled([
      fetchAllSchematicComponents(bridge, { types: ['part'] }),
      fetchAllSchematicWires(bridge),
    ]);
    const partCount =
      cRes.status === 'fulfilled' && Array.isArray(cRes.value)
        ? (cRes.value as Array<Record<string, unknown>>).filter(
            (c) => str(c.componentType) === 'part',
          ).length
        : 1;
    const wireCount =
      wRes.status === 'fulfilled' && Array.isArray(wRes.value) ? wRes.value.length : 1;
    if (partCount === 0 && wireCount === 0) {
      const renamed = await renameSchematicPageVerified(bridge, candUuid, desired);
      const pageConfig = await applyPageDefaultsBestEffort(candUuid, effectiveNewPageProps);
      clearNetlistCache();
      if (!renamed.ok) {
        const fallbackName = renamed.actualName || str(blankCandidate.name) || 'P1';
        return {
          ok: true,
          action: 'reused_blank_unrenamed',
          pageName: fallbackName,
          pageUuid: candUuid,
          requestedName: desired,
          renameWarning: renamed.error ?? `空白页重命名为 "${desired}" 失败，已回退绑定真实存在的空白页 "${fallbackName}"`,
          pageConfig,
        };
      }
      return {
        ok: true,
        action: 'renamed_blank',
        pageName: renamed.actualName || desired,
        pageUuid: candUuid,
        pageConfig,
      };
    }
  }

  // Create a brand new schematic page under the active schematic
  let schematicUuid = '';
  try {
    const cur = (await bridge.callEda('dmt_Schematic.getCurrentSchematicPageInfo', [], 5000)) as
      | Record<string, unknown>
      | undefined;
    schematicUuid = str(cur?.parentSchematicUuid);
  } catch {
    /* fallback below */
  }
  if (!schematicUuid && pages.length > 0) {
    schematicUuid = str(pages[0].parentSchematicUuid);
  }
  if (!schematicUuid) {
    const all = (await bridge.callEda('dmt_Schematic.getAllSchematicsInfo', [], 6000)) as
      | Array<Record<string, unknown>>
      | undefined;
    schematicUuid = str(all?.[0]?.uuid);
  }
  if (!schematicUuid) {
    return { ok: false, error: '未找到所属原理图（Schematic），无法自动创建目标原理图页' };
  }

  const newPageUuid = str(
    await bridge.callEda('dmt_Schematic.createSchematicPage', [schematicUuid], 10000),
  );
  if (!newPageUuid) {
    return { ok: false, error: 'dmt_Schematic.createSchematicPage 未返回新页 UUID' };
  }
  // Wait for the newly created page to settle in the project tree & editor tab BEFORE renaming
  // (avoids EasyEDA Pro async tree clobbering immediate renames right after createSchematicPage)
  await waitForSchematicPageInTree(bridge, newPageUuid, 3500);
  await bridge.callEda('dmt_EditorControl.openDocument', [newPageUuid], 10000).catch(() => {});
  await bridge
    .callEda('dmt_EditorControl.waitForDocumentReady', [newPageUuid, 8000], 9000)
    .catch(() => {});
  await new Promise((r) => setTimeout(r, 350));

  const renamed = await renameSchematicPageVerified(bridge, newPageUuid, desired);
  const pageConfig = await applyPageDefaultsBestEffort(newPageUuid, effectiveNewPageProps);
  clearNetlistCache();
  if (!renamed.ok) {
    const fallbackName = renamed.actualName || newPageUuid;
    return {
      ok: true,
      action: 'created_unrenamed',
      pageName: fallbackName,
      pageUuid: newPageUuid,
      requestedName: desired,
      renameWarning: renamed.error ?? `新建页重命名为 "${desired}" 失败，已回退绑定真实存在的新建页 "${fallbackName}"`,
      pageConfig,
    };
  }

  return {
    ok: true,
    action: 'created',
    pageName: renamed.actualName || desired,
    pageUuid: newPageUuid,
    pageConfig,
  };
}

export async function ensureTargetSchematicPage(
  bridge: EdaBridge,
  targetPage?: string,
): Promise<{
  ok: boolean;
  pageName?: string;
  pageUuid?: string;
  pageInfo?: Record<string, unknown> | null;
  switched?: boolean;
  error?: string;
}> {
  if (!targetPage?.trim()) {
    try {
      const cur = (await bridge.callEda('dmt_Schematic.getCurrentSchematicPageInfo', [], 5000)) as
        | Record<string, unknown>
        | undefined;
      return {
        ok: true,
        pageName: str(cur?.name),
        pageUuid: str(cur?.uuid),
        pageInfo: cur ?? null,
        switched: false,
      };
    } catch {
      return { ok: true, pageInfo: null, switched: false };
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

  // Always prefer getCurrentSchematicPageInfo() over getCurrentDocumentInfo() —
  // EasyEDA Pro's getCurrentDocumentInfo() can lag behind or return a parent schematic UUID.
  const readActivePageUuid = async (): Promise<string> => {
    try {
      const curSch = (await bridge.callEda(
        'dmt_Schematic.getCurrentSchematicPageInfo',
        [],
        4000,
      )) as Record<string, unknown> | undefined;
      const u = str(curSch?.uuid);
      if (u) return u;
    } catch {
      /* fallback below */
    }
    try {
      const curDoc = (await bridge.callEda(
        'dmt_SelectControl.getCurrentDocumentInfo',
        [],
        4000,
      )) as Record<string, unknown> | undefined;
      return str(curDoc?.uuid);
    } catch {
      return '';
    }
  };

  const curUuid = await readActivePageUuid();
  if (pageUuid && pageUuid !== curUuid) {
    for (let attempt = 0; attempt < 4; attempt++) {
      const openRes = await bridge
        .callEda('dmt_EditorControl.openDocument', [pageUuid], 10000)
        .catch(() => undefined);
      // If openDocument returned a tabId (string), try activateDocument when switching to an already-open tab
      if (typeof openRes === 'string' && openRes.trim()) {
        await bridge
          .callEda('dmt_EditorControl.activateDocument', [openRes.trim()], 5000)
          .catch(() => {});
      }
      await bridge
        .callEda('dmt_EditorControl.waitForDocumentReady', [pageUuid, 8000], 9000)
        .catch(() => {});
      await new Promise((r) => setTimeout(r, attempt === 0 ? 300 : 350));

      const afterUuid = await readActivePageUuid();
      // If bridge doesn't report a page UUID (e.g. unit test mocks) or matches target, we're done
      if (!afterUuid || afterUuid === pageUuid) {
        return { ok: true, pageName, pageUuid, pageInfo: matched, switched: true };
      }
    }

    const finalUuid = await readActivePageUuid();
    if (finalUuid && finalUuid !== pageUuid) {
      return {
        ok: false,
        pageName,
        pageUuid,
        pageInfo: matched,
        switched: false,
        error: `切页未能生效：已请求打开 "${pageName}" (${pageUuid})，但 EasyEDA 当前活跃页仍为 ${finalUuid}。请检查嘉立创 EDA 窗口状态或重试。`,
      };
    }
    return { ok: true, pageName, pageUuid, pageInfo: matched, switched: true };
  }

  return { ok: true, pageName, pageUuid, pageInfo: matched, switched: false };
}

export interface SourcePageIdentity {
  projectId: string;
  schematicName: string;
  pageName: string;
  pageUuid: string;
  pageInfo?: Record<string, unknown> | null;
}

/**
 * Resolve the official EasyEDA Pro Source API identity triple `{ projectId, schematicName, pageName }`
 * for `targetPage` (or the currently active schematic page when omitted).
 * Returns null gracefully on older builds or test mocks that do not expose project/schematic info.
 */
export async function resolveSourcePageIdentity(
  bridge: EdaBridge,
  targetPage?: string,
): Promise<SourcePageIdentity | null> {
  try {
    const [projRes, schRes, curPageRes] = await Promise.allSettled([
      bridge.callEda('dmt_Project.getCurrentProjectInfo', [], 5000),
      bridge.callEda('dmt_Schematic.getAllSchematicsInfo', [], 6000),
      bridge.callEda('dmt_Schematic.getCurrentSchematicPageInfo', [], 5000),
    ]);
    const proj =
      projRes.status === 'fulfilled' && projRes.value && typeof projRes.value === 'object'
        ? (projRes.value as Record<string, unknown>)
        : null;
    const projectId = str(proj?.uuid);
    if (!projectId) return null;

    const schs =
      schRes.status === 'fulfilled' && Array.isArray(schRes.value)
        ? (schRes.value as Array<Record<string, unknown>>)
        : [];
    const curPage =
      curPageRes.status === 'fulfilled' && curPageRes.value && typeof curPageRes.value === 'object'
        ? (curPageRes.value as Record<string, unknown>)
        : null;

    const wanted = (targetPage ?? '').trim().toLowerCase();
    for (const s of schs) {
      const schName = str(s.name);
      const pageArr = Array.isArray(s.page) ? (s.page as Array<Record<string, unknown>>) : [];
      for (const p of pageArr) {
        const pUuid = str(p.uuid);
        const pName = str(p.name);
        if (!wanted) {
          if (curPage && pUuid && pUuid === str(curPage.uuid)) {
            return { projectId, schematicName: schName, pageName: pName, pageUuid: pUuid, pageInfo: p };
          }
        } else if (
          pUuid.toLowerCase() === wanted ||
          pName.toLowerCase() === wanted ||
          `${schName}/${pName}`.toLowerCase() === wanted
        ) {
          return { projectId, schematicName: schName, pageName: pName, pageUuid: pUuid, pageInfo: p };
        }
      }
    }
    if (!wanted && curPage && str(curPage.uuid)) {
      const fallbackSch = str(curPage.parentSchematicName) || str(schs[0]?.name);
      if (fallbackSch) {
        return {
          projectId,
          schematicName: fallbackSch,
          pageName: str(curPage.name),
          pageUuid: str(curPage.uuid),
          pageInfo: curPage,
        };
      }
    }
  } catch {
    // Non-fatal fallback
  }
  return null;
}

export interface ReadOnlySchPlacement {
  ref: string;
  sheetId: string;
  x: number;
  y: number;
  sheetDiag: number;
}

/**
 * Collect schematic component `(ref, sheetId, x, y, sheetDiag)` across up to `maxPages` pages
 * strictly via the read-only Source API (`sch_Document.getElementsInRegion`) with ZERO tab switches.
 * Used to feed optional schematic-proximity features (`pair_feats[16..19]`) into GraphGPS v2/v2.1.
 * Gracefully returns an empty Map whenever the Source API is unavailable.
 */
export async function collectSchematicPlacementsReadOnly(
  bridge: EdaBridge,
  opts: { maxPages?: number; timeoutMs?: number } = {},
): Promise<Map<string, ReadOnlySchPlacement[]>> {
  const result = new Map<string, ReadOnlySchPlacement[]>();
  const timeoutMs = opts.timeoutMs ?? 2500;
  const maxPages = Math.max(1, Math.min(20, opts.maxPages ?? 12));
  try {
    const [projRes, schRes] = await Promise.allSettled([
      bridge.callEda('dmt_Project.getCurrentProjectInfo', [], timeoutMs),
      bridge.callEda('dmt_Schematic.getAllSchematicsInfo', [], timeoutMs),
    ]);
    const proj =
      projRes.status === 'fulfilled' && projRes.value && typeof projRes.value === 'object'
        ? (projRes.value as Record<string, unknown>)
        : null;
    const projectId = str(proj?.uuid);
    if (!projectId) return result;

    const schs =
      schRes.status === 'fulfilled' && Array.isArray(schRes.value)
        ? (schRes.value as Array<Record<string, unknown>>)
        : [];
    const pages: Array<{ schematicName: string; pageName: string; sheetId: string }> = [];
    for (const s of schs) {
      const schName = str(s.name);
      const pageArr = Array.isArray(s.page) ? (s.page as Array<Record<string, unknown>>) : [];
      for (const p of pageArr) {
        const pName = str(p.name);
        if (!pName) continue;
        pages.push({
          schematicName: schName,
          pageName: pName,
          sheetId: str(p.uuid) || `${schName}/${pName}`,
        });
        if (pages.length >= maxPages) break;
      }
      if (pages.length >= maxPages) break;
    }
    if (!pages.length) return result;

    const reads = await Promise.allSettled(
      pages.map(async (pg) => {
        const elemRes = (await bridge.callEda(
          'sch_Document.getElementsInRegion',
          [
            {
              projectId,
              schematicName: pg.schematicName,
              pageName: pg.pageName,
              region: { minX: -5000, minY: -5000, maxX: 10000, maxY: 10000 },
            },
          ],
          timeoutMs,
        )) as Record<string, unknown> | undefined;
        if (!elemRes || elemRes.ok !== true || !Array.isArray(elemRes.value)) return [];
        const comps: Array<{ ref: string; x: number; y: number }> = [];
        let minX = Infinity;
        let maxX = -Infinity;
        let minY = Infinity;
        let maxY = -Infinity;
        for (const el of elemRes.value as Array<Record<string, unknown>>) {
          if (str(el.type) !== 'Component') continue;
          const ref = str(el.designator);
          const x = typeof el.x === 'number' && Number.isFinite(el.x) ? el.x : NaN;
          const y = typeof el.y === 'number' && Number.isFinite(el.y) ? el.y : NaN;
          if (!ref || !Number.isFinite(x) || !Number.isFinite(y)) continue;
          if (ref.startsWith('#')) continue;
          comps.push({ ref, x, y });
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
        const diag =
          comps.length >= 2 ? Math.max(100, Math.hypot(maxX - minX, maxY - minY)) : 1000;
        return comps.map((c) => ({
          ref: c.ref,
          sheetId: pg.sheetId,
          x: c.x,
          y: c.y,
          sheetDiag: diag,
        }));
      }),
    );

    for (const r of reads) {
      if (r.status !== 'fulfilled') continue;
      for (const item of r.value) {
        const key = item.ref.toUpperCase();
        const arr = result.get(key) ?? [];
        arr.push(item);
        result.set(key, arr);
      }
    }
  } catch {
    // Strictly best-effort
  }
  return result;
}

function rotationFromPinSide(side?: string): number {
  const s = (side ?? '').trim().toLowerCase();
  if (s === 'right') return 0;
  if (s === 'top') return 90;
  if (s === 'left') return 180;
  if (s === 'bottom') return 270;
  return 0;
}

async function captureActivePcbTabSnapshot(
  bridge: EdaBridge,
): Promise<{ uuid: string; tabId?: string } | null> {
  try {
    const doc = (await bridge.callEda('dmt_SelectControl.getCurrentDocumentInfo', [], 4000)) as
      | Record<string, unknown>
      | undefined;
    if (doc && Number(doc.documentType) === 3) {
      const uuid = str(doc.uuid);
      const tabId = str(doc.tabId) || undefined;
      if (uuid) return { uuid, tabId };
    }
  } catch {
    /* ignore */
  }
  return null;
}

async function restorePcbTabSnapshot(
  bridge: EdaBridge,
  snap: { uuid: string; tabId?: string } | null,
): Promise<boolean> {
  if (!snap?.uuid) return false;
  try {
    const cur = (await bridge
      .callEda('dmt_SelectControl.getCurrentDocumentInfo', [], 4000)
      .catch(() => null)) as Record<string, unknown> | null;
    if (cur && Number(cur.documentType) === 3 && str(cur.uuid) === snap.uuid) {
      return false;
    }
    if (snap.tabId) {
      await bridge.callEda('dmt_EditorControl.activateDocument', [snap.tabId], 5000).catch(() => {});
      const afterAct = (await bridge
        .callEda('dmt_SelectControl.getCurrentDocumentInfo', [], 3000)
        .catch(() => null)) as Record<string, unknown> | null;
      if (afterAct && Number(afterAct.documentType) === 3 && str(afterAct.uuid) === snap.uuid) {
        return true;
      }
    }
    const openRes = await bridge
      .callEda('dmt_EditorControl.openDocument', [snap.uuid], 8000)
      .catch(() => undefined);
    if (typeof openRes === 'string' && openRes.trim()) {
      await bridge.callEda('dmt_EditorControl.activateDocument', [openRes.trim()], 5000).catch(() => {});
    }
    await bridge
      .callEda('dmt_EditorControl.waitForDocumentReady', [snap.uuid, 6000], 7000)
      .catch(() => {});
    return true;
  } catch {
    return false;
  }
}

async function resolveFirstSchematicPageUuid(bridge: EdaBridge): Promise<string | null> {
  try {
    const pages = (await bridge.callEda('dmt_Schematic.getAllSchematicPagesInfo', [], 5000)) as
      | Array<Record<string, unknown>>
      | undefined;
    if (Array.isArray(pages)) {
      const first = pages.find((p) => str(p?.uuid));
      if (first) return str(first.uuid);
    }
  } catch {
    /* ignore */
  }
  return null;
}

export async function getSchematicPageSummary(
  bridge: EdaBridge,
  options: {
    target_page?: string;
    filter?: string;
    include_coords?: boolean;
    include_wires?: boolean;
    limit?: number;
  } = {},
) {
  const pcbTabSnap = await captureActivePcbTabSnapshot(bridge);
  try {
    let curPage: Record<string, unknown> | null = null;
    let rawComps: Array<Record<string, unknown>> = [];
    let rawTexts: Array<Record<string, unknown>> = [];
    let rawWires: unknown[] = [];
    // NOTE: Do NOT shortcut `getSchematicPageSummary` through `sch_Document.getElementsInRegion`!
    // Official EasyEDA Pro SDK (`ESCH_SourceElementType.NET_FLAG`) explicitly omits `NETPORT`,
    // omits component Value/LCSC/Footprint metadata, and uses `text` instead of `content` —
    // returning `netports_unique: 0` on multi-page concurrent runs and misleading agents into
    // thinking their NetPorts vanished. Because `/api/eda/inspect/schematic` is already serialized
    // under `withCanvasLock`, switching to `target_page` and reading live primitives is fast (~0.4s)
    // and guarantees 100% complete parts, netflags, netports, texts, wires, and title-block canvas bounds.
    // When invoked while EasyEDA Pro is currently on a PCB tab, temporarily switch to the target (or first)
    // schematic page and automatically restore the PCB tab in `finally`!
    const effectiveTargetPage =
      options.target_page?.trim() || (pcbTabSnap ? (await resolveFirstSchematicPageUuid(bridge)) ?? '' : '');
    if (effectiveTargetPage) {
      const sw = await ensureTargetSchematicPage(bridge, effectiveTargetPage);
      if (!sw.ok) {
        return { ok: false, error: sw.error ?? `切换至原理图页 "${effectiveTargetPage}" 失败` };
      }
    }

  const [curPageRes, compsRes, textsRes, wiresRes, rectsRes] = await Promise.allSettled([
    bridge.callEda('dmt_Schematic.getCurrentSchematicPageInfo', [], 6000),
    fetchAllSchematicComponents(bridge),
    bridge.callEda('sch_PrimitiveText.getAll', [], 8000),
    fetchAllSchematicWires(bridge),
    bridge.callEda('sch_PrimitiveRectangle.getAll', [], 8000).catch(() => []),
  ]);

  if (compsRes.status === 'rejected') {
    return {
      ok: false,
      error: `读取当前原理图页失败（请确认当前窗口已打开原理图页）: ${compsRes.reason instanceof Error ? compsRes.reason.message : String(compsRes.reason)}`,
    };
  }

  curPage =
    curPageRes.status === 'fulfilled' && curPageRes.value && typeof curPageRes.value === 'object'
      ? (curPageRes.value as Record<string, unknown>)
      : null;
  rawComps = Array.isArray(compsRes.value)
    ? (compsRes.value as Array<Record<string, unknown>>)
    : [];
  rawTexts =
    textsRes.status === 'fulfilled' && Array.isArray(textsRes.value)
      ? (textsRes.value as Array<Record<string, unknown>>)
      : [];
  rawWires =
    wiresRes.status === 'fulfilled' && Array.isArray(wiresRes.value) ? wiresRes.value : [];
  const rawRects =
    rectsRes.status === 'fulfilled' && Array.isArray(rectsRes.value)
      ? (rectsRes.value as Array<Record<string, unknown>>)
      : [];

  const filterLower = (options.filter ?? '').trim().toLowerCase();
  const includeCoords = options.include_coords === true;
  const includeWires = options.include_wires === true;
  const limit = Math.min(Math.max(10, options.limit ?? 120), 300);

  const parts: Array<Record<string, unknown>> = [];
  const pageDesignatorLabels = new Map<string, string>();
  const dnpParts: string[] = [];
  const netflagMap = new Map<
    string,
    { count: number; instances: Array<{ primitiveId: string; x?: number; y?: number; rotation?: number }> }
  >();
  let occMinX = Infinity;
  let occMinY = Infinity;
  let occMaxX = -Infinity;
  let occMaxY = -Infinity;
  let hasOcc = false;
  const netportMap = new Map<
    string,
    {
      name: string;
      count: number;
      directions: string[];
      instances: Array<{ primitiveId?: string; direction?: string; x?: number; y?: number; rotation?: number }>;
    }
  >();

  for (const c of rawComps) {
    const type = str(c.componentType);
    const other =
      c.otherProperty && typeof c.otherProperty === 'object'
        ? (c.otherProperty as Record<string, unknown>)
        : {};

    if (type === 'part') {
      const px = typeof c.x === 'number' && Number.isFinite(c.x) ? c.x : undefined;
      const py = typeof c.y === 'number' && Number.isFinite(c.y) ? c.y : undefined;
      if (px !== undefined && py !== undefined) {
        hasOcc = true;
        if (px < occMinX) occMinX = px;
        if (py < occMinY) occMinY = py;
        if (px > occMaxX) occMaxX = px;
        if (py > occMaxY) occMaxY = py;
      }
      const designator = str(c.designator);
      const mpn = str(c.manufacturerId) || str(other['Manufacturer Part']);
      const value = str(other['Value']);
      const rawName = str(c.name);
      const cleanName = rawName.startsWith('={') ? '' : rawName;
      const part = mpn || cleanName || value || str(c.subPartName);
      const lcsc = str(c.supplierId) || str(other['Supplier Part']);
      const footprint = str(other['Supplier Footprint']) || str(other['FootprintName']);
      const desc = str(other['LCSC Part Name']) || str(other['Description']);
      const pop = resolvePopulateFlags(
        c.addIntoBom ?? other['Add into BOM'],
        c.addIntoPcb ?? other['Convert to PCB'],
        value,
        part,
      );
      if (pop.dnp && designator) dnpParts.push(designator);
      if (designator) {
        pageDesignatorLabels.set(
          designator.toUpperCase(),
          `${designator}${pop.dnp ? '[DNP]' : ''}`,
        );
      }

      if (filterLower) {
        const hay = `${designator} ${part} ${value} ${lcsc} ${footprint} ${desc} ${pop.dnp ? 'dnp' : ''}`.toLowerCase();
        if (!hay.includes(filterLower)) continue;
      }

      const subPart = str(c.subPartName) || undefined;
      const item: Record<string, unknown> = {
        designator,
        ...(subPart ? { sub_part: subPart } : {}),
        part,
        ...(value && value !== part ? { value } : {}),
        ...(lcsc ? { lcsc } : {}),
        ...(footprint ? { footprint } : {}),
        ...(desc ? { desc } : {}),
        ...(pop.dnp
          ? {
              dnp: true,
              add_into_bom: pop.addIntoBom,
              add_into_pcb: pop.addIntoPcb,
              populate_status: pop.populateStatus,
            }
          : {}),
        primitiveId: str(c.primitiveId),
      };
      if (includeCoords) {
        item.x = c.x;
        item.y = c.y;
        item.rotation = c.rotation;
      }
      parts.push(item);
    } else if (type === 'netflag') {
      const net = str(c.net) || str(c.name);
      if (net) {
        if (filterLower && !net.toLowerCase().includes(filterLower)) continue;
        let entry = netflagMap.get(net);
        if (!entry) {
          entry = { count: 0, instances: [] };
          netflagMap.set(net, entry);
        }
        entry.count++;
        if (includeCoords && entry.instances.length < 40) {
          entry.instances.push({
            primitiveId: str(c.primitiveId),
            x: Number(c.x),
            y: Number(c.y),
            rotation: Number(c.rotation ?? 0),
          });
        }
      }
    } else if (type === 'netport') {
      const net = str(c.net) || str(c.name);
      if (!net) continue;
      if (filterLower && !net.toLowerCase().includes(filterLower)) continue;
      const dir = str(other['Description']);
      let entry = netportMap.get(net);
      if (!entry) {
        entry = { name: net, count: 0, directions: [], instances: [] };
        netportMap.set(net, entry);
      }
      entry.count++;
      if (dir && !entry.directions.includes(dir)) entry.directions.push(dir);
      entry.instances.push({
        ...(includeCoords ? { primitiveId: str(c.primitiveId) } : {}),
        ...(dir ? { direction: dir } : {}),
        ...(includeCoords ? { x: Number(c.x), y: Number(c.y), rotation: Number(c.rotation ?? 0) } : {}),
      });
    }
  }

  parts.sort((a, b) =>
    String(a.designator ?? '').localeCompare(String(b.designator ?? ''), undefined, {
      numeric: true,
    }),
  );

  const netports = Array.from(netportMap.values())
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
    .map((entry) => ({
      name: entry.name,
      count: entry.count,
      ...(entry.directions.length > 0 ? { directions: entry.directions } : {}),
      ...(entry.count >= 2
        ? { same_page_paired: true }
        : {}),
      ...(includeCoords ? { instances: entry.instances } : {}),
    }));

  const DESIGNATOR_TOKEN_RE =
    /(?<![A-Za-z0-9_])((?:IC|TP|CN|FB|SW|JP|LED|CON|ANT|BAT|BTN|KEY|MIC|SPK|USB|[RCLUQDYTJFKSWPMX])\d{1,4})(?![A-Za-z0-9_])/gi;

  const texts = rawTexts
    .map((t) => {
      const content = str(t.content) || str(t.text);
      if (!content) return null;
      const mentioned: string[] = [];
      const seen = new Set<string>();
      for (const m of content.matchAll(DESIGNATOR_TOKEN_RE)) {
        const token = m[1].toUpperCase();
        if (seen.has(token)) continue;
        seen.add(token);
        mentioned.push(pageDesignatorLabels.get(token) ?? token);
      }
      return {
        content,
        ...(mentioned.length > 0 ? { mentioned_designators: mentioned } : {}),
        ...(includeCoords ? { primitiveId: str(t.primitiveId), x: t.x, y: t.y } : {}),
      };
    })
    .filter((t): t is NonNullable<typeof t> => t !== null);

  dnpParts.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

  const occupiedBBox: BBox | undefined = hasOcc
    ? { minX: occMinX, minY: occMinY, maxX: occMaxX, maxY: occMaxY }
    : undefined;
  const canvas = await computeSheetSafeAreaLive(bridge, rawComps, curPage, occupiedBBox);

  const wiresSummary = includeWires
    ? (rawWires as Array<Record<string, unknown>>)
        .map((w) => {
          const pid = str(w.primitiveId || w.id);
          const net = str(w.net);
          return {
            primitiveId: pid,
            ...(net ? { net } : {}),
            line: w.line,
          };
        })
        .filter((w) => {
          if (!w.primitiveId) return false;
          if (!filterLower) return true;
          return `${w.primitiveId} ${w.net ?? ''}`.toLowerCase().includes(filterLower);
        })
        .slice(0, limit)
    : undefined;

  const parsedTextCoords = rawTexts
    .map((t) => {
      const primitiveId = str(t.primitiveId);
      const content = str(t.content) || str(t.text);
      const tx = Number(t.x);
      const ty = Number(t.y);
      if (!primitiveId || !content || !Number.isFinite(tx) || !Number.isFinite(ty)) return null;
      return { primitiveId, content, x: roundHalf(tx), y: roundHalf(ty) };
    })
    .filter((t): t is NonNullable<typeof t> => t !== null);

  const rects = rawRects
    .map((r) => {
      const primitiveId = str(r.primitiveId);
      const topLeftX = Number(r.topLeftX);
      const topLeftY = Number(r.topLeftY);
      const width = Number(r.width);
      const height = Number(r.height);
      if (
        !primitiveId ||
        !Number.isFinite(topLeftX) ||
        !Number.isFinite(topLeftY) ||
        !Number.isFinite(width) ||
        !Number.isFinite(height)
      ) {
        return null;
      }
      const rx = roundHalf(topLeftX);
      const ry = roundHalf(topLeftY);
      const rw = roundHalf(width);
      const rh = roundHalf(height);
      const minX = rx;
      const maxX = roundHalf(rx + rw);
      const maxY = ry;
      const minY = roundHalf(ry - rh);
      // Pair header title & description texts sitting immediately above the rectangle's top edge
      const headers = parsedTextCoords
        .filter(
          (t) =>
            t.x >= minX - 10 &&
            t.x <= maxX &&
            t.y >= maxY - 5 &&
            t.y <= maxY + 42,
        )
        .sort((a, b) => b.y - a.y);
      const titleText = headers[0];
      const descText = headers.length >= 2 ? headers[1] : undefined;
      return {
        primitiveId,
        topLeftX: rx,
        topLeftY: ry,
        width: rw,
        height: rh,
        minX,
        minY,
        maxX,
        maxY,
        ...(titleText ? { title_text_id: titleText.primitiveId, title: titleText.content } : {}),
        ...(descText ? { description_text_id: descText.primitiveId } : {}),
      };
    })
    .filter((r): r is NonNullable<typeof r> => r !== null);

  const hasSamePagePairedPorts = netports.some((p) => p.same_page_paired);
  const truncated = parts.length > limit;
  return {
    ok: true,
    page: curPage
      ? {
          uuid: str(curPage.uuid),
          name: str(curPage.name),
          schematic: str(curPage.parentSchematicName),
        }
      : null,
    canvas,
    counts: {
      parts_total: parts.length,
      parts_returned: Math.min(parts.length, limit),
      dnp_parts_on_page: dnpParts.length,
      netflags_unique: netflagMap.size,
      netports_unique: netports.length,
      wires: rawWires.length,
      texts: texts.length,
      rects: rects.length,
    },
    ...(dnpParts.length > 0
      ? {
          dnp_parts_on_page: dnpParts,
          dnp_note:
            '上述 dnp_parts_on_page 器件设置了「不加入BOM」或「不转PCB」，属于预留焊盘/二选一兼容冗余设计（默认不贴片），请结合 texts 注释判断，切勿误判为电源短路。',
        }
      : {}),
    ...(hasSamePagePairedPorts
      ? {
          netport_note:
            'netports 中标有 same_page_paired:true 的端口在当前页已成对出现（用于同页局部飞线互联），不一定需要跨到其他原理图页对接。',
        }
      : {}),
    ...(truncated
      ? { note: `器件超过 ${limit} 个已截断，请传 filter 参数（如位号前缀或型号）缩小范围。` }
      : {}),
    parts: parts.slice(0, limit),
    netflags: Array.from(netflagMap.entries())
      .sort((a, b) => b[1].count - a[1].count)
      .map(([net, entry]) => ({
        net,
        count: entry.count,
        ...(includeCoords ? { instances: entry.instances } : {}),
      })),
    netports,
    ...(wiresSummary ? { wires: wiresSummary } : {}),
    ...(rects.length > 0 ? { rects } : {}),
    texts,
  };
  } finally {
    await restorePcbTabSnapshot(bridge, pcbTabSnap);
  }
}

export async function queryNetlist(
  bridge: EdaBridge,
  options: {
    designators?: string[];
    nets?: string[];
    search?: string;
    detail?: 'compact' | 'full';
    include_neighbors?: boolean;
    include_auto_nets?: boolean;
    full_designators?: boolean;
    limit?: number;
    refresh?: boolean;
  } = {},
) {
  let nl: ParsedNetlist;
  try {
    nl = await getParsedNetlist(bridge, options.refresh === true);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }

  const limit = Math.min(Math.max(5, options.limit ?? 40), 120);
  const detail = options.detail === 'full' ? 'full' : 'compact';
  const includeNeighbors = options.include_neighbors !== false;
  const includeAuto = options.include_auto_nets === true;

  const desFilter = (options.designators ?? []).map((d) => d.trim().toUpperCase()).filter(Boolean);
  const netFilter = (options.nets ?? []).map((n) => n.trim().toLowerCase()).filter(Boolean);
  const searchLower = (options.search ?? '').trim().toLowerCase();

  let sawAnyDnp = false;
  let sawSinglePinNet = false;

  const formatCompactPeers = (net: string, selfDesignator: string, selfPin: string): string => {
    if (!net) return '';
    const peers = (nl.nets.get(net) ?? []).filter(
      (p) => !(p.designator === selfDesignator && p.pin === selfPin),
    );
    if (peers.length === 0) return '（网表内无其他引脚）';
    if (GROUND_OR_HUGE_RAIL_RE.test(net) && peers.length > 8) {
      return `[${peers.length + 1} pins]`;
    }
    const active: string[] = [];
    const passives: string[] = [];
    for (const p of peers) {
      if (p.dnp) sawAnyDnp = true;
      const ref = formatPinRef(p.designator, p.pin, p.pinName, p.dnp);
      if (p.isSimplePassive) passives.push(ref);
      else active.push(ref);
    }
    const shown: string[] = [];
    const maxActive = 6;
    shown.push(...active.slice(0, maxActive));
    if (active.length > maxActive) shown.push(`+${active.length - maxActive} active`);
    if (passives.length <= 3) {
      shown.push(...passives);
    } else if (passives.length > 0) {
      shown.push(`+${passives.length} passives`);
    }
    return `[${shown.join(', ')}]`;
  };

  const formatNetGroupedByPage = (netName: string, pins: ParsedNetPin[]) => {
    const byPage = new Map<string, { active: string[]; passives: ParsedNetPin[] }>();
    for (const p of pins) {
      if (p.dnp) sawAnyDnp = true;
      const pageLabel = resolvePageLabel(nl, p.sheetIndex);
      let bucket = byPage.get(pageLabel);
      if (!bucket) {
        bucket = { active: [], passives: [] };
        byPage.set(pageLabel, bucket);
      }
      if (detail === 'full' || !p.isSimplePassive) {
        bucket.active.push(formatPinRef(p.designator, p.pin, p.pinName, p.dnp));
      } else {
        bucket.passives.push(p);
      }
    }

    const pages = Array.from(byPage.keys());
    const by_page: Record<string, unknown> = {};
    for (const [pageLabel, bucket] of byPage.entries()) {
      if (detail === 'full') {
        by_page[pageLabel] = bucket.active;
      } else {
        const entry: Record<string, unknown> = {};
        if (bucket.active.length > 0) entry.active = bucket.active;
        if (bucket.passives.length > 0) {
          if (bucket.passives.length <= 3) {
            entry.passives = bucket.passives.map((p) =>
              formatPinRef(p.designator, p.pin, p.pinName, p.dnp),
            );
          } else {
            const uniqueDes = Array.from(new Set(bucket.passives.map((p) => p.designator)));
            const preview = uniqueDes.slice(0, 10).join(',');
            const extra = uniqueDes.length > 10 ? ',…' : '';
            entry.passives = `${preview}${extra} (${bucket.passives.length} pins)`;
          }
        }
        by_page[pageLabel] = entry;
      }
    }

    if (pins.length === 1) sawSinglePinNet = true;

    return {
      net: netName,
      pin_count: pins.length,
      cross_page: pages.length > 1,
      pages,
      ...(pins.length === 1 ? { single_pin_in_netlist: true } : {}),
      by_page,
    };
  };

  // Mode 1: Query specific designators and/or component search
  const matchedComponents: Array<Record<string, unknown>> = [];
  if (desFilter.length > 0 || searchLower) {
    for (const comp of nl.components) {
      const desHit =
        desFilter.length > 0 &&
        desFilter.some((d) => comp.designator.toUpperCase() === d);
      const searchHit =
        Boolean(searchLower) &&
        `${comp.designator} ${comp.part} ${comp.value} ${comp.lcsc} ${comp.footprint} ${comp.description} ${comp.manufacturer} ${comp.dnp ? 'dnp' : ''}`
          .toLowerCase()
          .includes(searchLower);
      if (!desHit && !searchHit) continue;
      if (comp.dnp) sawAnyDnp = true;

      const pageLabel = resolvePageLabel(nl, comp.sheetIndex);
      const pinEntries =
        detail === 'full'
          ? comp.pins.map((p) => ({
              pin: p.number,
              name: p.name,
              net: p.net || '(NC)',
              ...(includeNeighbors && p.net
                ? {
                    connected_to: (nl.nets.get(p.net) ?? [])
                      .filter((peer) => !(peer.designator === comp.designator && peer.pin === p.number))
                      .map((peer) => formatPinRef(peer.designator, peer.pin, peer.pinName, peer.dnp)),
                  }
                : {}),
            }))
          : comp.pins.map((p) => {
              const lhs = `${p.number}${p.name ? `(${p.name})` : ''}`;
              if (!p.net) return `${lhs} -> (NC)`;
              if (!includeNeighbors) return `${lhs} -> ${p.net}`;
              const peerCount = (nl.nets.get(p.net)?.length ?? 0);
              if (peerCount === 1) sawSinglePinNet = true;
              return `${lhs} -> ${p.net} ${formatCompactPeers(p.net, comp.designator, p.number)}`;
            });

      matchedComponents.push({
        designator: comp.designator,
        page: pageLabel,
        part: comp.part,
        ...(comp.value && comp.value !== comp.part ? { value: comp.value } : {}),
        ...(comp.lcsc ? { lcsc: comp.lcsc } : {}),
        ...(comp.footprint ? { footprint: comp.footprint } : {}),
        ...(comp.description ? { desc: comp.description } : {}),
        ...(comp.datasheet ? { datasheet: comp.datasheet } : {}),
        ...(comp.dnp
          ? {
              dnp: true,
              add_into_bom: comp.addIntoBom,
              add_into_pcb: comp.addIntoPcb,
              populate_status: comp.populateStatus,
            }
          : {}),
        pins: pinEntries,
      });
      if (matchedComponents.length >= limit && !(options.full_designators && desFilter.length && !searchLower)) break;
    }
  }

  // Mode 2: Query specific nets (exact or substring match)
  const matchedNets: Array<ReturnType<typeof formatNetGroupedByPage>> = [];
  if (netFilter.length > 0) {
    const scored: Array<{ net: string; exact: boolean; pins: ParsedNetPin[] }> = [];
    for (const [netName, pins] of nl.nets.entries()) {
      const lower = netName.toLowerCase();
      const exact = netFilter.some((q) => lower === q);
      const partial = exact || netFilter.some((q) => lower.includes(q));
      if (partial) scored.push({ net: netName, exact, pins });
    }
    scored.sort((a, b) => Number(b.exact) - Number(a.exact) || b.pins.length - a.pins.length);
    for (const item of scored.slice(0, limit)) {
      matchedNets.push(formatNetGroupedByPage(item.net, item.pins));
    }
  }

  // Compute explicit inter-net bridge & isolation relations when >= 2 nets are queried
  let netRelations: string[] | undefined;
  if (matchedNets.length >= 2 && matchedNets.length <= 12) {
    const queriedSet = new Set(matchedNets.map((n) => n.net));
    const pairBridges = new Map<string, string[]>();
    const touchedByBridge = new Set<string>();

    for (const comp of nl.components) {
      const byNet = new Map<string, string[]>();
      for (const p of comp.pins) {
        if (!p.net || !queriedSet.has(p.net)) continue;
        let arr = byNet.get(p.net);
        if (!arr) {
          arr = [];
          byNet.set(p.net, arr);
        }
        arr.push(`${p.number}${p.name ? `(${p.name})` : ''}`);
      }
      const touched = Array.from(byNet.keys()).sort();
      if (touched.length < 2) continue;
      for (let i = 0; i < touched.length; i++) {
        for (let j = i + 1; j < touched.length; j++) {
          const a = touched[i];
          const b = touched[j];
          touchedByBridge.add(a);
          touchedByBridge.add(b);
          const key = `${a}|||${b}`;
          let list = pairBridges.get(key);
          if (!list) {
            list = [];
            pairBridges.set(key, list);
          }
          const tag = comp.dnp ? '[DNP]' : '';
          list.push(
            `${comp.designator}${tag}[${byNet.get(a)!.join(',')}→${a}; ${byNet.get(b)!.join(',')}→${b}]`,
          );
        }
      }
    }

    const lines: string[] = [];
    for (const [key, bridges] of pairBridges.entries()) {
      const [a, b] = key.split('|||');
      lines.push(
        `${a} ≠ ${b}（两个独立网络，不直接相连；跨接器件: ${bridges.slice(0, 6).join('、')}${bridges.length > 6 ? ` 等${bridges.length}个` : ''}）`,
      );
    }
    const isolated = matchedNets
      .map((n) => n.net)
      .filter((n) => !touchedByBridge.has(n));
    if (isolated.length > 0) {
      lines.push(
        `以下查询网络与其他查询网络之间无任何直接跨接器件（各自独立）: ${isolated.join('、')}`,
      );
    }
    if (lines.length > 0) netRelations = lines;
  }

  const scopeInfo =
    nl.source === 'schematic'
      ? {
          netlist_source: nl.source,
          schematic: nl.schematicName ?? 'current_schematic',
          schematic_pages: nl.schematicPages,
          ...(nl.otherSchematics.length > 0
            ? { other_schematics_not_in_this_netlist: nl.otherSchematics }
            : {}),
        }
      : {
          netlist_source: nl.source,
          pcb: nl.pcbName ?? 'current_pcb',
          ...(nl.source === 'pcb_components'
            ? {
                pcb_netlist_note:
                  '当前活跃页面为 PCB，已直接从实时 PCB 器件与焊盘提取完整网络连接（无需切回原理图）。若需引脚功能名（如 SCL/VREF），可再切回原理图页或参考 .eda-agent/pcb-brief.yaml。',
              }
            : {
                pcb_netlist_note: '当前活跃页面为 PCB，已直接读取当前 PCB 网表（无需切回原理图）。',
              }),
        };

  // Mode 3: Default overview when no filters provided
  if (desFilter.length === 0 && netFilter.length === 0 && !searchLower) {
    const namedNets = Array.from(nl.nets.entries())
      .filter(([name]) => includeAuto || !name.startsWith('$'))
      .sort((a, b) => b[1].length - a[1].length)
      .slice(0, limit)
      .map(([net, pins]) => {
        const pageSet = new Set(pins.map((p) => resolvePageLabel(nl, p.sheetIndex)));
        const pages = Array.from(pageSet);
        const activeSample = pins
          .filter((p) => !p.isSimplePassive)
          .slice(0, 6)
          .map((p) => formatPinRef(p.designator, p.pin, p.pinName, p.dnp));
        return {
          net,
          pin_count: pins.length,
          cross_page: pages.length > 1,
          pages,
          ...(activeSample.length > 0 ? { active_sample: activeSample } : {}),
        };
      });

    return {
      ok: true,
      ...scopeInfo,
      total_components: nl.components.length,
      dnp_components: nl.components.filter((c) => c.dnp).length,
      total_nets: nl.nets.size,
      named_nets_shown: namedNets.length,
      named_nets: namedNets,
      tip: '传 designators（如 ["U16","U14"]）、nets（如 ["D3V3","CORE_3V3","CORE_1V8"]）或 search（如 "LDO" / "DNP"）即可跨页查连接与网络间跨接器件；需要展开全部阻容引脚号时传 detail="full"。',
    };
  }

  return {
    ok: true,
    ...scopeInfo,
    total_components: nl.components.length,
    total_nets: nl.nets.size,
    ...(netRelations ? { net_relations: netRelations } : {}),
    ...(sawAnyDnp
      ? {
          dnp_note:
            '带 [DNP] 或 dnp:true 的器件设置了「加入BOM=否」或「转到PCB=否」，属于预留焊盘/二选一兼容冗余设计（默认不贴片，等效开路）。',
        }
      : {}),
    ...(sawSinglePinNet
      ? {
          single_pin_note:
            '引脚级网表不含 Netport 符号与核心板/模块内部电源源头；pin_count=1（single_pin_in_netlist）可能是模块对外输出脚或预留端口，不等于悬空故障，请结合 eda_drc_check 或对应页 eda_schematic_summary 核验。',
        }
      : {}),
    ...(desFilter.length > 0 || searchLower
      ? { components_matched: matchedComponents.length, components: matchedComponents }
      : {}),
    ...(netFilter.length > 0 ? { nets_matched: matchedNets.length, nets: matchedNets } : {}),
  };
}

export async function runDrcCheck(
  bridge: EdaBridge,
  options: { strict?: boolean; target_page?: string; refresh?: boolean } = {},
) {
  const pcbTabSnap = await captureActivePcbTabSnapshot(bridge);
  try {
  const strict = options.strict === true;
  const targetPageReq = (options.target_page ?? '').trim();
  if (options.refresh === true) {
    clearNetlistCache();
  }
  const [drcRes, pagesRes] = await Promise.allSettled([
    bridge.callEda('sch_Drc.check', [strict, false, true], 20000),
    bridge.callEda('dmt_Schematic.getAllSchematicPagesInfo', [], 6000),
  ]);

  if (drcRes.status === 'rejected') {
    return {
      ok: false,
      error: `执行原理图 DRC 检查失败: ${drcRes.reason instanceof Error ? drcRes.reason.message : String(drcRes.reason)}`,
    };
  }

  const pageMap = new Map<string, string>();
  const targetPageLabels = new Set<string>();
  const targetPageUuids = new Set<string>();
  let resolvedTargetPageName: string | undefined;
  if (pagesRes.status === 'fulfilled' && Array.isArray(pagesRes.value)) {
    const reqLow = targetPageReq.toLowerCase();
    for (const p of pagesRes.value as Array<Record<string, unknown>>) {
      const u = str(p.uuid);
      const n = str(p.name);
      const sch = str(p.parentSchematicName);
      const fullLabel = sch && n ? `${sch}/${n}` : n;
      if (u && n) pageMap.set(u, fullLabel);
      if (
        reqLow &&
        (u.toLowerCase() === reqLow ||
          n.toLowerCase() === reqLow ||
          fullLabel.toLowerCase() === reqLow)
      ) {
        if (u) targetPageUuids.add(u.toLowerCase());
        if (n) targetPageLabels.add(n.toLowerCase());
        if (fullLabel) targetPageLabels.add(fullLabel.toLowerCase());
        resolvedTargetPageName = fullLabel || n || u;
      }
    }
  }
  if (targetPageReq && targetPageLabels.size === 0) {
    targetPageLabels.add(targetPageReq.toLowerCase());
    resolvedTargetPageName = targetPageReq;
  }

  const rawList = Array.isArray(drcRes.value)
    ? (drcRes.value as Array<Record<string, unknown>>)
    : [];

  // Enrich DRC primitives with coordinates (direct or looked up from live page parts/wires)
  // and annotate `$1Nxx` auto-nets that no longer exist in the live netlist as suspected stale DRC snapshots.
  const AUTO_NET_TOKEN_RE = /\$1N\d+/gi;
  let needCoordLookup = false;
  let needStaleNetCheck = false;
  for (const row of rawList) {
    const rawPrims = Array.isArray(row.primitives) ? (row.primitives as Array<Record<string, unknown>>) : [];
    for (const p of rawPrims) {
      const hasXY = typeof p.x === 'number' && Number.isFinite(p.x) && typeof p.y === 'number' && Number.isFinite(p.y);
      if (!hasXY && str(p.primitiveId)) needCoordLookup = true;
      const nm = str(p.name);
      if (nm && /\$1N\d+/i.test(nm)) needStaleNetCheck = true;
    }
  }

  const coordByPid = new Map<string, { x: number; y: number }>();
  let liveNetNamesUpper: Set<string> | null = null;
  if (needCoordLookup || needStaleNetCheck) {
    const [compsRes, wiresRes, nlRes] = await Promise.allSettled([
      needCoordLookup ? fetchAllSchematicComponents(bridge).catch(() => []) : Promise.resolve([]),
      needCoordLookup ? fetchAllSchematicWires(bridge).catch(() => []) : Promise.resolve([]),
      needStaleNetCheck ? getParsedNetlist(bridge, options.refresh === true).catch(() => null) : Promise.resolve(null),
    ]);
    if (compsRes.status === 'fulfilled' && Array.isArray(compsRes.value)) {
      for (const c of compsRes.value as Array<Record<string, unknown>>) {
        const pid = str(c.primitiveId);
        const cx = Number(c.x);
        const cy = Number(c.y);
        if (pid && Number.isFinite(cx) && Number.isFinite(cy)) {
          coordByPid.set(pid, { x: roundHalf(cx), y: roundHalf(cy) });
        }
      }
    }
    if (wiresRes.status === 'fulfilled' && Array.isArray(wiresRes.value)) {
      for (const w of wiresRes.value as Array<Record<string, unknown>>) {
        const pid = str(w.primitiveId || w.id);
        if (!pid || coordByPid.has(pid)) continue;
        const line = w.line;
        let flat: number[] = [];
        if (Array.isArray(line)) {
          flat = Array.isArray(line[0])
            ? (line[0] as unknown[]).map(Number)
            : (line as unknown[]).map(Number);
        }
        if (flat.length >= 4 && flat.slice(0, 4).every(Number.isFinite)) {
          coordByPid.set(pid, {
            x: roundHalf((flat[0] + flat[2]) / 2),
            y: roundHalf((flat[1] + flat[3]) / 2),
          });
        }
      }
    }
    if (nlRes.status === 'fulfilled' && nlRes.value) {
      liveNetNamesUpper = new Set<string>(
        Array.from(nlRes.value.nets.keys()).map((n) => n.trim().toUpperCase()),
      );
    }
  }

  type DrcItem = {
    page?: string;
    name?: string;
    primitiveId?: string;
    x?: number;
    y?: number;
    stale_net_suspected?: boolean;
    stale_net_note?: string;
  };
  type DrcEntry = {
    rule: string;
    count: number;
    items: DrcItem[];
  };

  let staleNetCount = 0;
  const buildDrcItem = (p: Record<string, unknown>): DrcItem => {
    const sheetUuid = str(p.sheet);
    const page = pageMap.get(sheetUuid) ?? (sheetUuid || undefined);
    const name = str(p.name) || undefined;
    const primitiveId = str(p.primitiveId) || undefined;
    let x = typeof p.x === 'number' && Number.isFinite(p.x) ? roundHalf(p.x) : undefined;
    let y = typeof p.y === 'number' && Number.isFinite(p.y) ? roundHalf(p.y) : undefined;
    if ((x === undefined || y === undefined) && primitiveId) {
      const hit = coordByPid.get(primitiveId);
      if (hit) {
        x = hit.x;
        y = hit.y;
      }
    }
    let staleNetSuspected = false;
    if (name && liveNetNamesUpper) {
      const tokens = name.match(AUTO_NET_TOKEN_RE);
      if (tokens && tokens.length > 0 && tokens.every((tok) => !liveNetNamesUpper!.has(tok.toUpperCase()))) {
        staleNetSuspected = true;
        staleNetCount++;
      }
    }
    return {
      ...(page ? { page } : {}),
      ...(name ? { name } : {}),
      ...(primitiveId ? { primitiveId } : {}),
      ...(x !== undefined && y !== undefined ? { x, y } : {}),
      ...(staleNetSuspected
        ? {
            stale_net_suspected: true,
            stale_net_note:
              '该 $1Nxx 自动网名在实时网表中已不存在，疑似立创 DRC 缓存旧快照，可保存图页后复检或以实时网表为准',
          }
        : {}),
    };
  };

  const errors: DrcEntry[] = [];
  const warnings: DrcEntry[] = [];
  const targetErrors: DrcEntry[] = [];
  const otherPageErrors: DrcEntry[] = [];
  const targetWarnings: DrcEntry[] = [];

  const matchesTargetPage = (sheetUuid: string, pageLabel?: string): boolean => {
    if (!targetPageReq) return false;
    if (sheetUuid && targetPageUuids.has(sheetUuid.toLowerCase())) return true;
    if (pageLabel) {
      const low = pageLabel.toLowerCase();
      if (targetPageLabels.has(low)) return true;
      const tail = low.includes('/') ? low.slice(low.lastIndexOf('/') + 1) : low;
      if (targetPageLabels.has(tail)) return true;
    }
    return false;
  };

  for (const row of rawList) {
    const type = str(row.type).toLowerCase();
    const rule = str(row.rule) || 'UNKNOWN';
    const rawPrims = Array.isArray(row.primitives)
      ? (row.primitives as Array<Record<string, unknown>>)
      : [];
    const items = rawPrims.slice(0, 30).map((p) => buildDrcItem(p));
    const entry: DrcEntry = { rule, count: rawPrims.length, items };
    const isErr = type === 'error' || type === 'fatalerror';
    if (isErr) errors.push(entry);
    else warnings.push(entry);

    if (targetPageReq) {
      const onTarget: DrcItem[] = [];
      const onOther: DrcItem[] = [];
      for (const p of rawPrims) {
        const sheetUuid = str(p.sheet);
        const page = pageMap.get(sheetUuid) ?? (sheetUuid || undefined);
        const item = buildDrcItem(p);
        if (matchesTargetPage(sheetUuid, page)) onTarget.push(item);
        else onOther.push(item);
      }
      if (isErr) {
        if (onTarget.length > 0) targetErrors.push({ rule, count: onTarget.length, items: onTarget.slice(0, 30) });
        if (onOther.length > 0) otherPageErrors.push({ rule, count: onOther.length, items: onOther.slice(0, 30) });
      } else if (onTarget.length > 0) {
        targetWarnings.push({ rule, count: onTarget.length, items: onTarget.slice(0, 30) });
      }
    }
  }

  const passed = strict
    ? errors.length === 0 && warnings.length === 0
    : errors.length === 0;
  const targetPagePassed = targetPageReq
    ? strict
      ? targetErrors.length === 0 && targetWarnings.length === 0
      : targetErrors.length === 0
    : undefined;
  const status = passed ? '通过' : '不通过';
  const summary = targetPageReq
    ? `${resolvedTargetPageName ?? targetPageReq} 页${targetPagePassed ? '通过' : '不通过'}（本页 ${targetErrors.length} 类错误 / ${targetWarnings.length} 类警告；全工程共 ${errors.length} 类错误 / ${warnings.length} 类警告${otherPageErrors.length > 0 ? '，含其他并行图页错误' : ''}）`
    : passed
      ? warnings.length > 0
        ? `通过（0 条错误，${warnings.length} 类警告）`
        : '通过（无错误、无警告）'
      : `不通过（${errors.length} 类错误，${warnings.length} 类警告）`;

  return {
    ok: true,
    status,
    passed,
    strict,
    summary,
    error_count: errors.length,
    warning_count: warnings.length,
    errors,
    warnings,
    ...(staleNetCount > 0
      ? {
          stale_net_notice:
            '部分 DRC 条目引用的 $1Nxx 自动网名在实时网表中已不存在（已标 stale_net_suspected:true），疑似立创 DRC 缓存旧快照，请以实时网表核验为准勿循环改线。',
        }
      : {}),
    ...(targetPageReq
      ? {
          target_page: resolvedTargetPageName ?? targetPageReq,
          target_page_passed: targetPagePassed,
          target_page_error_count: targetErrors.length,
          target_page_warning_count: targetWarnings.length,
          target_page_errors: targetErrors,
          other_pages_error_count: otherPageErrors.length,
        }
      : {}),
  };
  } finally {
    await restorePcbTabSnapshot(bridge, pcbTabSnap);
  }
}

interface SerializedEdaBlob {
  __edaBlob?: boolean;
  name?: string;
  mimeType?: string;
  size?: number;
  base64?: string;
}

export function detectImageMimeTypeStrict(
  buf: Buffer,
): 'image/png' | 'image/jpeg' | 'image/webp' | null {
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

export function isZipBuffer(buf: Buffer): boolean {
  return buf.length >= 22 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
}

/**
 * Pure Node.js ZIP entry extractor supporting STORE (0) and DEFLATE (8) via Central Directory.
 * EasyEDA Pro's `sch_ManufactureData.getPngFile` returns a `.zip` archive whenever a schematic
 * contains multiple pages (e.g. `SCH_Schematic1_1-P1_2026-12-06.png`, `SCH_Schematic1_2-P1_Power_USB_2026-12-06.png`).
 */
export function extractZipEntries(buf: Buffer): Array<{ name: string; data: Buffer }> {
  if (buf.length < 22) return [];

  // Locate End of Central Directory (EOCD) signature 0x06054b50 scanning backward
  const minPos = Math.max(0, buf.length - 65557);
  let eocdPos = -1;
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos < 0) return [];

  const totalEntries = buf.readUInt16LE(eocdPos + 10);
  const cdOffset = buf.readUInt32LE(eocdPos + 16);
  if (cdOffset >= buf.length) return [];

  const entries: Array<{ name: string; data: Buffer }> = [];
  let pos = cdOffset;
  for (let idx = 0; idx < totalEntries && pos + 46 <= buf.length; idx++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;

    const method = buf.readUInt16LE(pos + 10);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);

    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith('/') || name.startsWith('__MACOSX/')) continue;
    if (localHeaderOffset + 30 > buf.length) continue;
    if (buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;

    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length) continue;

    const rawSlice = buf.subarray(dataStart, dataEnd);
    try {
      if (method === 0) {
        entries.push({ name, data: Buffer.from(rawSlice) });
      } else if (method === 8) {
        entries.push({ name, data: inflateRawSync(rawSlice) });
      }
    } catch {
      /* skip corrupt entry */
    }
  }
  return entries;
}

function normalizePageMatchToken(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

export function extractPageImageFromBuffer(
  rawBuf: Buffer,
  target: { pageName?: string; schematicName?: string; pageIndex1Based?: number },
): {
  buf: Buffer;
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  extractedFromZip: boolean;
  zipEntry?: string;
} | null {
  const directMime = detectImageMimeTypeStrict(rawBuf);
  if (directMime) {
    return { buf: rawBuf, mimeType: directMime, extractedFromZip: false };
  }

  if (!isZipBuffer(rawBuf)) {
    return null;
  }

  const entries = extractZipEntries(rawBuf);
  const imageEntries = entries
    .map((entry) => {
      const mime = detectImageMimeTypeStrict(entry.data);
      return mime ? { ...entry, mime } : null;
    })
    .filter((e): e is { name: string; data: Buffer; mime: 'image/png' | 'image/jpeg' | 'image/webp' } => Boolean(e));

  if (imageEntries.length === 0) return null;
  if (imageEntries.length === 1) {
    return {
      buf: imageEntries[0].data,
      mimeType: imageEntries[0].mime,
      extractedFromZip: true,
      zipEntry: imageEntries[0].name,
    };
  }

  const wantPageRaw = (target.pageName ?? '').trim().toLowerCase();
  const wantPageNorm = normalizePageMatchToken(target.pageName ?? '');
  const wantSchNorm = normalizePageMatchToken(target.schematicName ?? '');
  const wantIdx = target.pageIndex1Based;

  let best = imageEntries[0];
  let bestScore = -1;

  for (const entry of imageEntries) {
    const base = path.posix.basename(entry.name.replace(/\\/g, '/'));
    const stem = base.replace(/\.(png|jpe?g|webp)$/i, '');
    const stemNoDate = stem.replace(/_\d{4}-\d{2}-\d{2}$/, '');
    let score = 0;

    // EasyEDA Pro multi-page ZIP naming: SCH_<schematic>_<1-based-index>-<pageName>_<YYYY-MM-DD>.png
    const m = stemNoDate.match(/^(?:SCH_)?(.*?)_(\d+)-(.+)$/i);
    if (m) {
      const entrySchNorm = normalizePageMatchToken(m[1] ?? '');
      const entryIdx = Number(m[2]);
      const entryPageRaw = (m[3] ?? '').trim().toLowerCase();
      const entryPageNorm = normalizePageMatchToken(m[3] ?? '');

      if (wantPageRaw && entryPageRaw === wantPageRaw) score += 1000;
      else if (wantPageNorm && entryPageNorm === wantPageNorm) score += 800;

      if (wantIdx && Number.isFinite(entryIdx) && entryIdx === wantIdx) score += 400;
      if (wantSchNorm && entrySchNorm === wantSchNorm) score += 150;
    }

    if (score === 0 && wantPageNorm) {
      const stemNorm = normalizePageMatchToken(stemNoDate);
      if (stemNorm === wantPageNorm) score += 700;
      else if (stemNorm.endsWith(`_${wantPageNorm}`)) score += 350;
      else if (stemNorm.includes(wantPageNorm)) score += 100;
    }

    if (score > bestScore) {
      bestScore = score;
      best = entry;
    }
  }

  return {
    buf: best.data,
    mimeType: best.mime,
    extractedFromZip: true,
    zipEntry: best.name,
  };
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
let pngCrcTable: Uint32Array | null = null;

function computePngCrc32(buf: Buffer): number {
  if (!pngCrcTable) {
    pngCrcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) {
        c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      pngCrcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = pngCrcTable[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const chunk = Buffer.allocUnsafe(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 4, 'ascii');
  data.copy(chunk, 8);
  const crc = computePngCrc32(chunk.subarray(4, 8 + data.length));
  chunk.writeUInt32BE(crc, 8 + data.length);
  return chunk;
}

/**
 * Flatten a transparent RGBA / Gray+Alpha PNG (such as EasyEDA Pro's `SCH_Document.renderRegion` output,
 * which renders black pin names & numbers onto an alpha=0 transparent canvas!) over pure white (#FFFFFF)
 * and re-encode as opaque 8-bit RGB PNG so black pin labels never vanish in dark UI boxes or vision encoders.
 * Fast zero-dependency implementation; returns `pngBuf` unchanged if already opaque or non-standard.
 */
export function flattenPngAlphaToWhite(pngBuf: Buffer): Buffer {
  try {
    if (pngBuf.length < 33 || !pngBuf.subarray(0, 8).equals(PNG_SIGNATURE)) return pngBuf;
    if (pngBuf.subarray(12, 16).toString('ascii') !== 'IHDR') return pngBuf;
    const width = pngBuf.readUInt32BE(16);
    const height = pngBuf.readUInt32BE(20);
    const bitDepth = pngBuf[24];
    const colorType = pngBuf[25];
    const compression = pngBuf[26];
    const filterMethod = pngBuf[27];
    const interlace = pngBuf[28];

    // Only transform standard non-interlaced 8-bit RGBA (6) or Gray+Alpha (4)
    if (
      bitDepth !== 8 ||
      (colorType !== 6 && colorType !== 4) ||
      compression !== 0 ||
      filterMethod !== 0 ||
      interlace !== 0 ||
      width <= 0 ||
      height <= 0 ||
      width * height > 25_000_000
    ) {
      return pngBuf;
    }

    const idatChunks: Buffer[] = [];
    let pos = 8;
    while (pos + 12 <= pngBuf.length) {
      const len = pngBuf.readUInt32BE(pos);
      const type = pngBuf.subarray(pos + 4, pos + 8).toString('ascii');
      const dataStart = pos + 8;
      const dataEnd = dataStart + len;
      if (dataEnd + 4 > pngBuf.length) return pngBuf;
      if (type === 'IDAT') idatChunks.push(pngBuf.subarray(dataStart, dataEnd));
      if (type === 'IEND') break;
      pos = dataEnd + 4;
    }
    if (idatChunks.length === 0) return pngBuf;

    const srcBpp = colorType === 6 ? 4 : 2;
    const srcRowBytes = width * srcBpp;
    const srcStride = 1 + srcRowBytes;
    const raw = inflateSync(Buffer.concat(idatChunks));
    if (raw.length < height * srcStride) return pngBuf;

    // Unfilter scanlines and composite over pure white (255, 255, 255) into Sub-filtered RGB rows
    const prevRow = Buffer.alloc(srcRowBytes);
    const curRow = Buffer.alloc(srcRowBytes);
    const dstRowBytes = width * 3;
    const dstStride = 1 + dstRowBytes;
    const filteredRgb = Buffer.allocUnsafe(height * dstStride);
    let sawTransparency = false;

    for (let y = 0; y < height; y++) {
      const filterType = raw[y * srcStride];
      const inOff = y * srcStride + 1;

      if (filterType === 0) {
        raw.copy(curRow, 0, inOff, inOff + srcRowBytes);
      } else if (filterType === 1) {
        for (let i = 0; i < srcRowBytes; i++) {
          const left = i >= srcBpp ? curRow[i - srcBpp] : 0;
          curRow[i] = (raw[inOff + i] + left) & 0xff;
        }
      } else if (filterType === 2) {
        for (let i = 0; i < srcRowBytes; i++) {
          curRow[i] = (raw[inOff + i] + prevRow[i]) & 0xff;
        }
      } else if (filterType === 3) {
        for (let i = 0; i < srcRowBytes; i++) {
          const left = i >= srcBpp ? curRow[i - srcBpp] : 0;
          curRow[i] = (raw[inOff + i] + ((left + prevRow[i]) >> 1)) & 0xff;
        }
      } else if (filterType === 4) {
        for (let i = 0; i < srcRowBytes; i++) {
          const a = i >= srcBpp ? curRow[i - srcBpp] : 0;
          const b = prevRow[i];
          const c = i >= srcBpp ? prevRow[i - srcBpp] : 0;
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
          curRow[i] = (raw[inOff + i] + pr) & 0xff;
        }
      } else {
        return pngBuf;
      }

      // Composite onto white and apply PNG Sub filter (filter=1) for compact encoding
      const outBase = y * dstStride;
      filteredRgb[outBase] = 1; // Sub filter
      let prevR = 0;
      let prevG = 0;
      let prevB = 0;

      if (colorType === 6) {
        for (let x = 0; x < width; x++) {
          const si = x * 4;
          const a = curRow[si + 3];
          let r: number;
          let g: number;
          let b: number;
          if (a === 255) {
            r = curRow[si];
            g = curRow[si + 1];
            b = curRow[si + 2];
          } else if (a === 0) {
            sawTransparency = true;
            r = 255;
            g = 255;
            b = 255;
          } else {
            sawTransparency = true;
            const inv = 255 - a;
            r = ((curRow[si] * a + 255 * inv + 127) / 255) | 0;
            g = ((curRow[si + 1] * a + 255 * inv + 127) / 255) | 0;
            b = ((curRow[si + 2] * a + 255 * inv + 127) / 255) | 0;
          }
          const di = outBase + 1 + x * 3;
          filteredRgb[di] = (r - prevR) & 0xff;
          filteredRgb[di + 1] = (g - prevG) & 0xff;
          filteredRgb[di + 2] = (b - prevB) & 0xff;
          prevR = r;
          prevG = g;
          prevB = b;
        }
      } else {
        for (let x = 0; x < width; x++) {
          const si = x * 2;
          const gray = curRow[si];
          const a = curRow[si + 1];
          let v: number;
          if (a === 255) {
            v = gray;
          } else if (a === 0) {
            sawTransparency = true;
            v = 255;
          } else {
            sawTransparency = true;
            v = ((gray * a + 255 * (255 - a) + 127) / 255) | 0;
          }
          const di = outBase + 1 + x * 3;
          filteredRgb[di] = (v - prevR) & 0xff;
          filteredRgb[di + 1] = (v - prevG) & 0xff;
          filteredRgb[di + 2] = (v - prevB) & 0xff;
          prevR = v;
          prevG = v;
          prevB = v;
        }
      }

      curRow.copy(prevRow);
    }

    // If completely opaque already, keep original bytes untouched
    if (!sawTransparency) return pngBuf;

    const ihdr = Buffer.allocUnsafe(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8; // bitDepth
    ihdr[9] = 2; // colorType = RGB (opaque)
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;

    const compressed = deflateSync(filteredRgb, { level: 6 });
    return Buffer.concat([
      PNG_SIGNATURE,
      makePngChunk('IHDR', ihdr),
      makePngChunk('IDAT', compressed),
      makePngChunk('IEND', Buffer.alloc(0)),
    ]);
  } catch {
    return pngBuf;
  }
}

export async function renderSchematicPage(
  bridge: EdaBridge,
  options: {
    page?: string;
    ref?: string;
    refs?: string[];
    neighbor_refs?: string[];
    margin?: number;
    mode?: 'full' | 'viewport';
    width?: number;
    region?: { minX: number; minY: number; maxX: number; maxY: number };
    restore_tab?: boolean;
    cwd?: string;
  } = {},
) {
  const mode = options.mode === 'viewport' ? 'viewport' : 'full';
  const width = Math.min(Math.max(800, Math.round(options.width ?? 1800)), 3200);
  const restoreTab = options.restore_tab !== false;

  const [curDocRes, curPageRes, pagesRes] = await Promise.allSettled([
    bridge.callEda('dmt_SelectControl.getCurrentDocumentInfo', [], 5000),
    bridge.callEda('dmt_Schematic.getCurrentSchematicPageInfo', [], 5000),
    bridge.callEda('dmt_Schematic.getAllSchematicPagesInfo', [], 6000),
  ]);

  const curDoc =
    curDocRes.status === 'fulfilled' && curDocRes.value && typeof curDocRes.value === 'object'
      ? (curDocRes.value as Record<string, unknown>)
      : null;
  const curPage =
    curPageRes.status === 'fulfilled' && curPageRes.value && typeof curPageRes.value === 'object'
      ? (curPageRes.value as Record<string, unknown>)
      : null;
  const allPages = (
    pagesRes.status === 'fulfilled' && Array.isArray(pagesRes.value)
      ? (pagesRes.value as Array<Record<string, unknown>>)
      : []
  ).map((p) => ({
    uuid: str(p.uuid),
    name: str(p.name),
    schematic: str(p.parentSchematicName),
  }));

  const currentDocUuid = str(curDoc?.uuid);
  const currentDocTabId = str(curDoc?.tabId);
  const currentPageUuid = str(curPage?.uuid);
  const currentPageName = str(curPage?.name);
  const currentSchematicName = str(curPage?.parentSchematicName);

  let targetPage: { uuid: string; name: string; schematic: string } | null = null;
  let effectiveRegion = options.region;
  let resolvedRef: string | undefined;
  let resolvedNeighbors: string[] | undefined;
  const wanted = (options.page ?? '').trim();
  const explicitGroupRefs = (options.refs ?? []).map((r) => str(r).trim()).filter(Boolean);
  const normalizedNeighbors = Array.from(
    new Set([
      ...explicitGroupRefs,
      ...(options.neighbor_refs ?? []).map((r) => str(r).trim()).filter(Boolean),
    ]),
  );
  const hasExplicitGroupRefs = explicitGroupRefs.length > 0;
  // Tolerant fallback: if caller passed `refs` or `neighbor_refs` without `ref`, promote the first ref as anchor
  // so callers can simply pass `refs: ["U13", "DS1", "R11", ...]` for exact group auto-crop!
  const wantedRef = (options.ref ?? '').trim() || normalizedNeighbors[0] || '';

  // Zero-tab-switch `ref` auto-crop: locate a component (e.g. "CODER") across schematic pages
  // via `sch_Document.getElementsInRegion` + `sch_SourcePin.getGeometry` and compute a clean
  // local region covering the IC symbol, surrounding R/C passives, net flags, and designer notes.
  if (wantedRef) {
    const refUpper = wantedRef.toUpperCase();
    const neighborSet = new Set(
      normalizedNeighbors
        .map((r) => r.toUpperCase())
        .filter((r) => Boolean(r) && r !== refUpper),
    );
    const padMargin = Math.min(Math.max(120, Math.round(options.margin ?? 380)), 1200);
    const [projInfoRes, schListRes] = await Promise.allSettled([
      bridge.callEda('dmt_Project.getCurrentProjectInfo', [], 5000),
      bridge.callEda('dmt_Schematic.getAllSchematicsInfo', [], 6000),
    ]);
    const projectId =
      projInfoRes.status === 'fulfilled' && projInfoRes.value && typeof projInfoRes.value === 'object'
        ? str((projInfoRes.value as Record<string, unknown>).uuid)
        : '';
    const schList =
      schListRes.status === 'fulfilled' && Array.isArray(schListRes.value)
        ? (schListRes.value as Array<Record<string, unknown>>)
        : [];
    const resolveSchName = (p: { uuid: string; name: string; schematic: string }) => {
      if (p.schematic) return p.schematic;
      const found = schList.find(
        (s) =>
          Array.isArray(s.page) &&
          (s.page as Array<Record<string, unknown>>).some((pg) => str(pg.uuid) === p.uuid),
      );
      return str(found?.name) || str(schList[0]?.name);
    };

    const orderedPages = (() => {
      if (!wanted) return allPages;
      const q = wanted.toLowerCase();
      const first = allPages.filter(
        (p) =>
          p.uuid.toLowerCase() === q ||
          `${p.schematic}/${p.name}`.toLowerCase() === q ||
          p.name.toLowerCase() === q ||
          p.name.toLowerCase().includes(q),
      );
      const rest = allPages.filter((p) => !first.includes(p));
      return [...first, ...rest];
    })();

    const matchesRef = (des: string) => {
      const u = des.trim().toUpperCase();
      if (!u) return false;
      if (u === refUpper) return true;
      if (u.startsWith(`${refUpper}.`)) return true;
      // Multi-unit IC suffix like U1A / U1B when searching for U1
      if (u.length === refUpper.length + 1 && u.startsWith(refUpper) && /[A-Z]/.test(u[u.length - 1])) {
        return true;
      }
      return false;
    };

    const extractElBox = (el: Record<string, unknown>) => {
      const bbox =
        (el.bbox && typeof el.bbox === 'object' ? (el.bbox as Record<string, unknown>) : null) ??
        (el.bounds && typeof el.bounds === 'object' ? (el.bounds as Record<string, unknown>) : null);
      if (bbox) {
        const minX = Number(bbox.minX ?? bbox.left ?? bbox.x1);
        const maxX = Number(bbox.maxX ?? bbox.right ?? bbox.x2);
        const minY = Number(bbox.minY ?? bbox.bottom ?? bbox.y1);
        const maxY = Number(bbox.maxY ?? bbox.top ?? bbox.y2);
        if ([minX, maxX, minY, maxY].every(Number.isFinite)) {
          return {
            minX: Math.min(minX, maxX),
            maxX: Math.max(minX, maxX),
            minY: Math.min(minY, maxY),
            maxY: Math.max(minY, maxY),
          };
        }
      }
      const x = Number(el.x);
      const y = Number(el.y);
      if (Number.isFinite(x) && Number.isFinite(y)) {
        return { minX: x - 90, maxX: x + 90, minY: y - 90, maxY: y + 90 };
      }
      return null;
    };

    if (projectId) {
      for (const pg of orderedPages) {
        const schName = resolveSchName(pg);
        if (!schName) continue;
        try {
          const elemRes = (await bridge.callEda(
            'sch_Document.getElementsInRegion',
            [
              {
                projectId,
                schematicName: schName,
                pageName: pg.name,
                region: { minX: -5000, minY: -5000, maxX: 10000, maxY: 10000 },
              },
            ],
            10000,
          )) as Record<string, unknown> | undefined;
          if (!elemRes || elemRes.ok !== true || !Array.isArray(elemRes.value)) continue;
          const elems = elemRes.value as Array<Record<string, unknown>>;
          const matched = elems.filter((el) => str(el.type) === 'Component' && matchesRef(str(el.designator)));
          if (!matched.length) continue;

          let minX = Infinity;
          let minY = Infinity;
          let maxX = -Infinity;
          let maxY = -Infinity;
          const includeBox = (b: { minX: number; minY: number; maxX: number; maxY: number } | null) => {
            if (!b) return;
            minX = Math.min(minX, b.minX);
            minY = Math.min(minY, b.minY);
            maxX = Math.max(maxX, b.maxX);
            maxY = Math.max(maxY, b.maxY);
          };
          for (const el of matched) {
            includeBox(extractElBox(el));
            const pid = str(el.primitiveId);
            if (pid) {
              try {
                const pgRes = (await bridge.callEda(
                  'sch_SourcePin.getGeometry',
                  [{ projectId, schematicName: schName, pageName: pg.name, primitiveId: pid }],
                  5000,
                )) as Record<string, unknown> | undefined;
                const rawPins =
                  pgRes && pgRes.ok === true && pgRes.value && typeof pgRes.value === 'object'
                    ? ((pgRes.value as Record<string, unknown>).pins as Array<Record<string, unknown>> | undefined)
                    : undefined;
                if (Array.isArray(rawPins)) {
                  for (const pin of rawPins) {
                    const px = Number(pin.x);
                    const py = Number(pin.y);
                    if (Number.isFinite(px) && Number.isFinite(py)) {
                      minX = Math.min(minX, px);
                      maxX = Math.max(maxX, px);
                      minY = Math.min(minY, py);
                      maxY = Math.max(maxY, py);
                    }
                  }
                }
              } catch {
                /* pin geometry enrichment is optional */
              }
            }
          }

          if (Number.isFinite(minX) && Number.isFinite(maxX)) {
            const anchorCx = (minX + maxX) / 2;
            const anchorCy = (minY + maxY) / 2;
            const foundNeighbors: string[] = [];
            if (neighborSet.size > 0) {
              for (const el of elems) {
                if (str(el.type) !== 'Component') continue;
                const des = str(el.designator).trim();
                if (!neighborSet.has(des.toUpperCase())) continue;
                const nb = extractElBox(el);
                if (!nb) continue;
                const ncx = (nb.minX + nb.maxX) / 2;
                const ncy = (nb.minY + nb.maxY) / 2;
                // Explicit `refs[]` group crops include ALL listed refs without distance truncation;
                // `neighbor_refs` keeps a 950-unit guard so an unrelated distant part won't blow up zoom.
                if (hasExplicitGroupRefs || Math.hypot(ncx - anchorCx, ncy - anchorCy) <= 950) {
                  includeBox(nb);
                  foundNeighbors.push(des);
                  const npid = str(el.primitiveId);
                  if (hasExplicitGroupRefs && npid) {
                    try {
                      const pgRes = (await bridge.callEda(
                        'sch_SourcePin.getGeometry',
                        [{ projectId, schematicName: schName, pageName: pg.name, primitiveId: npid }],
                        5000,
                      )) as Record<string, unknown> | undefined;
                      const rawPins =
                        pgRes && pgRes.ok === true && pgRes.value && typeof pgRes.value === 'object'
                          ? ((pgRes.value as Record<string, unknown>).pins as Array<Record<string, unknown>> | undefined)
                          : undefined;
                      if (Array.isArray(rawPins)) {
                        for (const pin of rawPins) {
                          const px = Number(pin.x);
                          const py = Number(pin.y);
                          if (Number.isFinite(px) && Number.isFinite(py)) {
                            minX = Math.min(minX, px);
                            maxX = Math.max(maxX, px);
                            minY = Math.min(minY, py);
                            maxY = Math.max(maxY, py);
                          }
                        }
                      }
                    } catch {
                      /* optional */
                    }
                  }
                }
              }
            }
            targetPage = { ...pg, schematic: schName };
            resolvedRef = str(matched[0].designator) || wantedRef;
            if (foundNeighbors.length) resolvedNeighbors = [...new Set(foundNeighbors)];
            if (!effectiveRegion) {
              const effPad =
                options.margin !== undefined
                  ? padMargin
                  : foundNeighbors.length
                    ? Math.min(padMargin, 180)
                    : padMargin;
              effectiveRegion = {
                minX: Math.round(minX - effPad),
                minY: Math.round(minY - effPad),
                maxX: Math.round(maxX + effPad),
                maxY: Math.round(maxY + effPad),
              };
            }
            break;
          }
        } catch {
          /* try next page */
        }
      }
    }

    if (!targetPage && !wanted) {
      return {
        ok: false,
        error: `在工程全部原理图页中未定位到器件位号 "${wantedRef}"，可改传 page 参数整页查看。`,
        available_pages: allPages.map((p) => (p.schematic ? `${p.schematic}/${p.name}` : p.name)),
      };
    }
  }

  if (!targetPage && !wanted) {
    if (currentPageUuid) {
      targetPage = {
        uuid: currentPageUuid,
        name: currentPageName || currentPageUuid,
        schematic: currentSchematicName,
      };
    } else {
      return {
        ok: false,
        error: '当前未打开原理图页，请通过 ref（如 "CODER"）或 page 参数指定要渲染的原理图页。',
        available_pages: allPages.map((p) => (p.schematic ? `${p.schematic}/${p.name}` : p.name)),
      };
    }
  } else if (!targetPage && wanted) {
    const q = wanted.toLowerCase();
    targetPage =
      allPages.find((p) => p.uuid.toLowerCase() === q) ??
      allPages.find((p) => `${p.schematic}/${p.name}`.toLowerCase() === q) ??
      allPages.find((p) => p.name.toLowerCase() === q) ??
      allPages.find((p) => p.name.toLowerCase().includes(q)) ??
      null;

    if (!targetPage) {
      return {
        ok: false,
        error: `未找到原理图页 "${wanted}"`,
        available_pages: allPages.map((p) => ({
          name: p.name,
          schematic: p.schematic,
          uuid: p.uuid,
        })),
      };
    }
  }

  if (!targetPage) {
    return {
      ok: false,
      error: '未找到可渲染的目标原理图页',
      available_pages: allPages.map((p) => (p.schematic ? `${p.schematic}/${p.name}` : p.name)),
    };
  }

  let switched = false;
  try {
    const safeFileName =
      targetPage.name.replace(/[^a-zA-Z0-9\u4e00-\u9fa5._-]+/g, '_').slice(0, 64) || 'schematic';

    // Fast cross-page zoomed region render via EasyEDA Pro v4.1.83+ SCH_Document.renderRegion (no tab switch needed!)
    if (
      effectiveRegion &&
      effectiveRegion.maxX > effectiveRegion.minX &&
      effectiveRegion.maxY > effectiveRegion.minY
    ) {
      try {
        const [projInfo, schList] = await Promise.all([
          bridge.callEda('dmt_Project.getCurrentProjectInfo', [], 5000) as Promise<
            Record<string, unknown> | undefined
          >,
          bridge.callEda('dmt_Schematic.getAllSchematicsInfo', [], 6000) as Promise<
            Array<Record<string, unknown>> | undefined
          >,
        ]);
        const projectId = str(projInfo?.uuid);
        let schematicName = targetPage.schematic;
        if (!schematicName && Array.isArray(schList)) {
          const foundSch = schList.find(
            (s) =>
              Array.isArray(s.page) &&
              (s.page as Array<Record<string, unknown>>).some((p) => str(p.uuid) === targetPage!.uuid),
          );
          schematicName = str(foundSch?.name) || str(schList[0]?.name);
        }
        if (projectId && schematicName) {
          const regRes = (await bridge.callEda(
            'sch_Document.renderRegion',
            [
              {
                projectId,
                schematicName,
                pageName: targetPage.name,
                region: effectiveRegion,
                width,
                format: 'png',
              },
            ],
            25000,
          )) as Record<string, unknown> | SerializedEdaBlob | undefined;

          const candidateBlob =
            regRes && typeof regRes === 'object' && 'ok' in regRes && regRes.ok === true
              ? (regRes.value as SerializedEdaBlob | undefined)
              : (regRes as SerializedEdaBlob | undefined);

          if (
            candidateBlob &&
            candidateBlob.__edaBlob === true &&
            typeof candidateBlob.base64 === 'string' &&
            candidateBlob.base64.length > 64
          ) {
            const rawBuf = Buffer.from(candidateBlob.base64, 'base64');
            const mimeType = candidateBlob.mimeType || 'image/png';
            const buf = mimeType === 'image/png' ? flattenPngAlphaToWhite(rawBuf) : rawBuf;
            const ext = mimeType.includes('svg') ? 'svg' : mimeType.includes('jpeg') ? 'jpg' : 'png';
            let localPath: string | undefined;
            if (options.cwd && options.cwd.trim()) {
              const outDir = path.join(options.cwd.trim(), '.eda-agent', 'renders');
              await fs.mkdir(outDir, { recursive: true });
              const refSlug = resolvedRef
                ? `ref_${resolvedRef.replace(/[^a-zA-Z0-9._-]+/g, '_')}_`
                : '';
              const tag = `${Math.round(effectiveRegion.minX)}_${Math.round(effectiveRegion.minY)}_${Math.round(effectiveRegion.maxX)}_${Math.round(effectiveRegion.maxY)}`;
              const filePath = path.join(outDir, `${safeFileName}_${refSlug}region_${tag}.${ext}`);
              await fs.writeFile(filePath, buf);
              localPath = filePath.replace(/\\/g, '/');
            }
            return {
              ok: true,
              page: targetPage.name,
              schematic: schematicName,
              page_uuid: targetPage.uuid,
              mode: 'region' as const,
              region: effectiveRegion,
              ...(resolvedRef ? { resolved_ref: resolvedRef } : {}),
              ...(resolvedNeighbors?.length ? { resolved_neighbors: resolvedNeighbors } : {}),
              width,
              mimeType,
              size_kb: Math.round(buf.length / 1024),
              ...(localPath ? { local_path: localPath } : {}),
              base64: buf.toString('base64'),
            };
          }
        }
      } catch {
        // Fall through to full-page render if renderRegion is unavailable on older client
      }
    }

    if (targetPage.uuid && targetPage.uuid !== currentDocUuid) {
      await bridge.callEda('dmt_EditorControl.openDocument', [targetPage.uuid], 10000);
      switched = true;
      try {
        await bridge.callEda('dmt_EditorControl.waitForDocumentReady', [targetPage.uuid, 8000], 9000);
      } catch {
        /* fallback to short settle delay */
      }
      await new Promise((r) => setTimeout(r, 350));
    }

    const sameSchematicPages = allPages.filter((p) => p.schematic === targetPage!.schematic);
    const pageIndexInSchematic = sameSchematicPages.findIndex((p) => p.uuid === targetPage!.uuid);
    const pageIndex1Based = pageIndexInSchematic >= 0 ? pageIndexInSchematic + 1 : undefined;

    const decodeBlobToPageImage = (candidate: unknown) => {
      const b = candidate && typeof candidate === 'object' ? (candidate as SerializedEdaBlob) : null;
      if (!b || b.__edaBlob !== true || typeof b.base64 !== 'string' || !b.base64) {
        return { missingBlob: true as const, extracted: null };
      }
      const rawBuf = Buffer.from(b.base64, 'base64');
      if (rawBuf.length < 64) {
        return { missingBlob: false as const, extracted: null };
      }
      return {
        missingBlob: false as const,
        extracted: extractPageImageFromBuffer(rawBuf, {
          pageName: targetPage!.name,
          schematicName: targetPage!.schematic,
          pageIndex1Based,
        }),
      };
    };

    let rawBlob: unknown = null;
    let actualMode: 'full' | 'viewport' = mode;
    let decoded: ReturnType<typeof decodeBlobToPageImage> = { missingBlob: true, extracted: null };

    if (mode === 'full') {
      try {
        rawBlob = await bridge.callEda(
          'sch_ManufactureData.getPngFile',
          [`${safeFileName}.png`, { width }],
          30000,
        );
        decoded = decodeBlobToPageImage(rawBlob);
      } catch {
        decoded = { missingBlob: false, extracted: null };
      }
      // If full-page export threw, returned undefined, or returned non-image bytes we couldn't unpack, fall back to viewport capture
      if (!decoded.extracted) {
        actualMode = 'viewport';
        rawBlob = await bridge.callEda('dmt_EditorControl.getCurrentRenderedAreaImage', [], 12000);
        decoded = decodeBlobToPageImage(rawBlob);
      }
    } else {
      rawBlob = await bridge.callEda('dmt_EditorControl.getCurrentRenderedAreaImage', [], 12000);
      decoded = decodeBlobToPageImage(rawBlob);
    }

    if (decoded.missingBlob) {
      return {
        ok: false,
        error:
          '嘉立创 EDA 扩展壳未返回图片二进制数据（当前安装的可能是旧版 v0.1.0 .eext）。请在嘉立创 EDA 扩展管理器重新导入最新版 release/ext/eda-pi-bridge.eext (v0.2.0) 并重连桥接。',
      };
    }

    if (!decoded.extracted) {
      return {
        ok: false,
        error: '渲染出的原理图数据不是有效的 PNG/JPEG/WebP 图片（或未能从多页 ZIP 压缩包中解出目标页图片），请确认目标页已正常加载。',
      };
    }

    const { buf: extractedBuf, mimeType, extractedFromZip, zipEntry } = decoded.extracted;
    const buf = mimeType === 'image/png' ? flattenPngAlphaToWhite(extractedBuf) : extractedBuf;
    const ext = mimeType === 'image/jpeg' ? 'jpg' : mimeType === 'image/webp' ? 'webp' : 'png';

    let localPath: string | undefined;
    if (options.cwd && options.cwd.trim()) {
      const outDir = path.join(options.cwd.trim(), '.eda-agent', 'renders');
      await fs.mkdir(outDir, { recursive: true });
      const filePath = path.join(outDir, `${safeFileName}.${ext}`);
      await fs.writeFile(filePath, buf);
      localPath = filePath.replace(/\\/g, '/');
    }

    return {
      ok: true,
      page: targetPage.name,
      schematic: targetPage.schematic,
      page_uuid: targetPage.uuid,
      mode: actualMode,
      width: actualMode === 'full' ? width : undefined,
      mimeType,
      size_kb: Math.round(buf.length / 1024),
      ...(extractedFromZip ? { extracted_from_zip: true, zip_entry: zipEntry } : {}),
      ...(localPath ? { local_path: localPath } : {}),
      base64: buf.toString('base64'),
    };
  } catch (err) {
    return {
      ok: false,
      error: `渲染原理图页失败: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    if (switched && restoreTab && (currentDocTabId || currentDocUuid)) {
      try {
        if (currentDocTabId) {
          await bridge.callEda('dmt_EditorControl.activateDocument', [currentDocTabId], 5000).catch(() => {});
        }
        if (currentDocUuid) {
          const openRes = await bridge.callEda('dmt_EditorControl.openDocument', [currentDocUuid], 8000);
          if (typeof openRes === 'string' && openRes.trim()) {
            await bridge
              .callEda('dmt_EditorControl.activateDocument', [openRes.trim()], 5000)
              .catch(() => {});
          }
          await bridge
            .callEda('dmt_EditorControl.waitForDocumentReady', [currentDocUuid, 5000], 6000)
            .catch(() => {});
        }
      } catch {
        /* ignore restore failure */
      }
    }
  }
}

export async function getComponentPins(
  bridge: EdaBridge,
  options: { target_page?: string; designators?: string[]; primitive_ids?: string[] },
) {
  const wantedDes = new Set((options.designators ?? []).map((d) => d.trim().toUpperCase()).filter(Boolean));
  const wantedIds = new Set((options.primitive_ids ?? []).map((id) => id.trim()).filter(Boolean));

  if (wantedDes.size === 0 && wantedIds.size === 0) {
    return { ok: false, error: '请至少提供一个 designators（如 ["U3"]）或 primitive_ids' };
  }

  const pcbTabSnap = await captureActivePcbTabSnapshot(bridge);
  try {
  const effectiveTargetPage =
    options.target_page?.trim() || (pcbTabSnap ? (await resolveFirstSchematicPageUuid(bridge)) ?? '' : '');
  if (effectiveTargetPage) {
    // Fast cross-page pin read via SCH_Document.getElementsInRegion + SCH_SourcePin.getGeometry (no tab switch!)
    try {
      const curActive = (await bridge.callEda('dmt_Schematic.getCurrentSchematicPageInfo', [], 5000)) as
        | Record<string, unknown>
        | undefined;
      const wantedLow = effectiveTargetPage.toLowerCase();
      const isAlreadyActive =
        !pcbTabSnap &&
        curActive &&
        (str(curActive.uuid).toLowerCase() === wantedLow ||
          str(curActive.name).toLowerCase() === wantedLow);

      if (!isAlreadyActive) {
        const srcId = await resolveSourcePageIdentity(bridge, effectiveTargetPage);
        if (srcId) {
          const elemRes = (await bridge.callEda(
            'sch_Document.getElementsInRegion',
            [
              {
                projectId: srcId.projectId,
                schematicName: srcId.schematicName,
                pageName: srcId.pageName,
                region: { minX: -5000, minY: -5000, maxX: 10000, maxY: 10000 },
              },
            ],
            10000,
          )) as Record<string, unknown> | undefined;

          if (elemRes && elemRes.ok === true && Array.isArray(elemRes.value)) {
            const matched = (elemRes.value as Array<Record<string, unknown>>).filter((el) => {
              if (str(el.type) !== 'Component') return false;
              const id = str(el.primitiveId);
              const des = str(el.designator).toUpperCase();
              return wantedIds.has(id) || wantedDes.has(des);
            });
            if (matched.length > 0) {
              let nl: ParsedNetlist | null = null;
              try {
                nl = await getParsedNetlist(bridge);
              } catch {
                nl = null;
              }
              const srcResults = await Promise.all(
                matched.slice(0, 20).map(async (comp) => {
                  const primitiveId = str(comp.primitiveId);
                  const designator = str(comp.designator);
                  const pgRes = (await bridge.callEda(
                    'sch_SourcePin.getGeometry',
                    [
                      {
                        projectId: srcId.projectId,
                        schematicName: srcId.schematicName,
                        pageName: srcId.pageName,
                        primitiveId,
                      },
                    ],
                    8000,
                  )) as Record<string, unknown> | undefined;
                  const rawPins =
                    pgRes && pgRes.ok === true && Array.isArray(pgRes.value)
                      ? (pgRes.value as Array<Record<string, unknown>>)
                      : [];
                  const nlComp = nl?.components.find(
                    (c) => c.designator.toUpperCase() === designator.toUpperCase(),
                  );
                  const nlPinNet = new Map<string, string>();
                  if (nlComp) {
                    for (const p of nlComp.pins) nlPinNet.set(p.number, p.net);
                  }
                  const pins = rawPins
                    .map((p) => {
                      const num = str(p.pinNumber);
                      return {
                        number: num,
                        name: str(p.pinName),
                        x: p.x,
                        y: p.y,
                        side: str(p.side) || undefined,
                        rotation: rotationFromPinSide(str(p.side)),
                        direction: str(p.direction) || undefined,
                        net: nlPinNet.get(num) ?? '',
                        noConnected: Boolean(p.noConnect ?? p.noConnected),
                        primitiveId: str(p.pinId || p.primitiveId),
                      };
                    })
                    .sort((a, b) => a.number.localeCompare(b.number, undefined, { numeric: true }));

                  const bodyBBox = rawPins[0]?.bodyBBox;
                  return {
                    designator,
                    primitiveId,
                    x: comp.x,
                    y: comp.y,
                    rotation: comp.rotation,
                    ...(bodyBBox ? { body_bbox: bodyBBox } : {}),
                    pin_count: pins.length,
                    pins,
                  };
                }),
              );
              return {
                ok: true,
                page: srcId.pageName,
                via: 'source_no_tab_switch',
                count: srcResults.length,
                components: srcResults,
              };
            }
          }
        }
      }
    } catch {
      // Fallback to active-tab switch below
    }

    const sw = await ensureTargetSchematicPage(bridge, effectiveTargetPage);
    if (!sw.ok) {
      return { ok: false, error: sw.error ?? `切换至原理图页 "${effectiveTargetPage}" 失败` };
    }
  }

  // Fast path: when caller supplies explicit primitive_ids only, fetch them directly without scanning the whole page
  let targets: Array<Record<string, unknown>> = [];
  if (wantedIds.size > 0 && wantedDes.size === 0) {
    const directRes = await Promise.allSettled(
      Array.from(wantedIds).map((id) => bridge.callEda('sch_PrimitiveComponent.get', [id], 6000)),
    );
    const directHits = directRes
      .filter(
        (r): r is PromiseFulfilledResult<Record<string, unknown>> =>
          r.status === 'fulfilled' && Boolean(r.value) && typeof r.value === 'object',
      )
      .map((r) => r.value)
      .filter((c) => str(c.componentType) === 'part' || Boolean(str(c.designator)));
    if (directHits.length > 0) {
      targets = directHits;
    }
  }
  if (targets.length === 0) {
    const rawComps = await fetchAllSchematicComponents(bridge, { types: ['part'] });
    const comps = Array.isArray(rawComps) ? rawComps : [];
    targets = comps.filter((c) => {
      if (str(c.componentType) !== 'part') return false;
      const id = str(c.primitiveId);
      const des = str(c.designator).toUpperCase();
      return wantedIds.has(id) || wantedDes.has(des);
    });
  }

  if (targets.length === 0) {
    // Fallback: if caller passed unplaced library device UUIDs into primitive_ids, inspect their symbol pins directly
    const hexUuids = Array.from(wantedIds).filter((id) => /^[0-9a-f]{16,32}$/i.test(id));
    if (hexUuids.length > 0 && wantedDes.size === 0) {
      const LCSC_SYS_LIB = '0819f05c4eef4c71ace90d822a990e87';
      const libHits: Array<Record<string, unknown>> = [];
      await Promise.all(
        hexUuids.slice(0, 10).map(async (devUuid) => {
          try {
            const dev = (await bridge.callEda('lib_Device.get', [devUuid, LCSC_SYS_LIB], 5000)) as
              | Record<string, unknown>
              | undefined;
            if (!dev || typeof dev !== 'object') return;
            const assoc =
              dev.association && typeof dev.association === 'object'
                ? (dev.association as Record<string, unknown>)
                : null;
            const propOther =
              dev.property &&
              typeof dev.property === 'object' &&
              (dev.property as Record<string, unknown>).otherProperty &&
              typeof (dev.property as Record<string, unknown>).otherProperty === 'object'
                ? ((dev.property as Record<string, unknown>).otherProperty as Record<string, unknown>)
                : null;
            const symUuid =
              str(assoc?.symbolUuid) ||
              str((assoc?.symbol as Record<string, unknown> | undefined)?.uuid) ||
              str(dev.symbolUuid) ||
              str(propOther?.['Symbol']);
            if (!symUuid) return;
            const geom = await getSymbolGeometry(bridge, symUuid, LCSC_SYS_LIB);
            if (!geom) return;
            libHits.push({
              source: 'library_unplaced',
              eda_device_uuid: devUuid,
              name: str(dev.name),
              lcsc: str(propOther?.['Supplier Part']) || undefined,
              pin_count: geom.pins.length,
              pins: geom.pins.map((p) => ({
                number: p.pinNumber,
                name: p.pinName,
                local_x: p.x,
                local_y: p.y,
                side: p.side,
                rotation: p.rotation,
              })),
            });
          } catch {
            // Not a valid system-library device UUID
          }
        }),
      );
      if (libHits.length > 0) {
        return {
          ok: true,
          count: libHits.length,
          components: libHits,
          note: '传入的 ID 不是当前页已放置器件的 primitiveId，已自动按未放置器件库 UUID (eda_device_uuid) 查出其符号引脚定义。日常查未放置器件请优先用 search_parts(lcsc_ids=[...], inspect_eda_lib=true) 或 eda_sch_place(preview_only=true)。',
        };
      }
    }

    const queryParts: string[] = [];
    if (wantedDes.size > 0) queryParts.push(`designators=${[...wantedDes].join(',')}`);
    if (wantedIds.size > 0) queryParts.push(`primitive_ids=${[...wantedIds].join(',')}`);
    return {
      ok: false,
      error: `当前原理图页未找到目标器件（${queryParts.join('; ')}）。注意：本工具仅查当前页已放置器件（可能已被删除或位于其他页）；跨页查询请用 eda_netlist_query，查未放置器件引脚请用 search_parts(lcsc_ids=[...], inspect_eda_lib=true)。`,
    };
  }

  let nl: ParsedNetlist | null = null;
  try {
    nl = await getParsedNetlist(bridge);
  } catch {
    nl = null;
  }

  const results = await Promise.all(
    targets.slice(0, 20).map(async (comp) => {
      const primitiveId = str(comp.primitiveId);
      const designator = str(comp.designator);
      const rawPins = (await bridge.callEda(
        'sch_PrimitiveComponent.getAllPinsByPrimitiveId',
        [primitiveId],
        8000,
      )) as Array<Record<string, unknown>> | undefined;

      const nlComp = nl?.components.find(
        (c) => c.designator.toUpperCase() === designator.toUpperCase(),
      );
      const nlPinNet = new Map<string, string>();
      if (nlComp) {
        for (const p of nlComp.pins) nlPinNet.set(p.number, p.net);
      }

      const pins = (Array.isArray(rawPins) ? rawPins : [])
        .map((p) => {
          const num = str(p.pinNumber);
          return {
            number: num,
            name: str(p.pinName),
            x: p.x,
            y: p.y,
            rotation: p.rotation,
            net: nlPinNet.get(num) ?? '',
            noConnected: Boolean(p.noConnected),
            primitiveId: str(p.primitiveId),
          };
        })
        .sort((a, b) => a.number.localeCompare(b.number, undefined, { numeric: true }));

      const other =
        comp.otherProperty && typeof comp.otherProperty === 'object'
          ? (comp.otherProperty as Record<string, unknown>)
          : {};
      const pop = resolvePopulateFlags(
        comp.addIntoBom ?? other['Add into BOM'],
        comp.addIntoPcb ?? other['Convert to PCB'],
        str(other['Value']),
        str(comp.manufacturerId) || str(comp.name),
      );

      const subPart = str(comp.subPartName) || undefined;
      return {
        designator,
        primitiveId,
        ...(subPart ? { sub_part: subPart } : {}),
        x: comp.x,
        y: comp.y,
        rotation: comp.rotation,
        ...(pop.dnp
          ? {
              dnp: true,
              add_into_bom: pop.addIntoBom,
              add_into_pcb: pop.addIntoPcb,
              populate_status: pop.populateStatus,
            }
          : {}),
        pin_count: pins.length,
        pins,
      };
    }),
  );

  return { ok: true, components: results };
  } finally {
    await restorePcbTabSnapshot(bridge, pcbTabSnap);
  }
}

/**
 * Provide actionable hints when a raw `eda_query` call hits an unknown namespace/method,
 * steering the model straight to the real EasyEDA Pro API or our high-level tools.
 */
export function buildEdaRpcHint(method: string, rawError: string): string | undefined {
  const m = method.toLowerCase();
  if (/netflag|netport|netlabel/.test(m)) {
    return '提示：嘉立创 EDA Pro 中没有 sch_PrimitiveNetFlag / sch_PrimitiveNetPort / sch_PrimitiveNetLabel 命名空间！要获取旗标/端口/导线的 primitiveId、坐标与旋转角请直接调 eda_schematic_summary(include_coords=true, include_wires=true)；要移动/旋转/改名旗标或端口，或给导线挂/改网络标签，请直接调 eda_sch_edit(action="modify", updates=[...], wire_updates=[...])（已内置安全删旧重建与 sch_PrimitiveWire.modify 封装）。';
  }
  if (/sch_primitivewire\.update/.test(m)) {
    return '提示：嘉立创 EDA Pro 中导线修改方法是 sch_PrimitiveWire.modify（不是 update），请优先直接调用 eda_sch_edit(action="modify", wire_updates=[{ wire_id, net }])。';
  }
  if (/sch_net|netlist|schematicnet/.test(m)) {
    return '提示：查询网络与连接请直接调用 eda_netlist_query（支持跨全部原理图页按位号/网络名检索，且自动精简输出）；原始网表 API 为 sch_Netlist.getNetlist()。';
  }
  if (/schematicpage|bypage|allcomponents|sch_schematic/.test(m)) {
    return '提示：获取全部原理图页清单请用 eda_project_overview（底层 API 为 dmt_Schematic.getAllSchematicPagesInfo）；跨页查器件和连线请直接用 eda_netlist_query，无需手动切页。';
  }
  if (/currentdocument|sch_document|dmt_document/.test(m)) {
    return '提示：查询当前打开文档请用 dmt_SelectControl.getCurrentDocumentInfo 或直接调用 eda_project_overview。';
  }
  if (/getallproject/.test(m)) {
    return '提示：查询当前工程信息请用 dmt_Project.getCurrentProjectInfo，或直接调用 eda_project_overview。';
  }
  if (/lib_(device|symbol)\..*pin/i.test(m)) {
    return '提示：嘉立创 EDA Pro 中没有 lib_Device.getPinsByDeviceUuid 或 lib_Symbol.getPinsBySymbolUuid！要查未放置器件的立创库符号引脚定义，请直接调用 search_parts(lcsc_ids=["Cxxxx"], inspect_eda_lib=true)，它会自动解析符号源码并返回 eda_symbol_pins；已放置器件请调用 eda_component_pins。';
  }
  if (/footprint/i.test(m) && /lib_/.test(m)) {
    return '提示：嘉立创 EDA Pro 中没有 lib_Footprint.getByUuid / getByUuids / getPads 或 lib_Device.getFootprintByUuid！合法 API 为 lib_Footprint.get(footprintUuid, libraryUuid) 或 lib_Footprint.getDocumentSource(footprintUuid, libraryUuid)；查看原理图符号极性与方向请直接用 eda_render_schematic。';
  }
  if (/getallbyprimitiveid|getbyprimitiveid/i.test(m)) {
    return '提示：嘉立创 EDA Pro 中没有 getAllByPrimitiveId / getByPrimitiveId！按单个图元 ID 查询器件/旗标/端口的合法 API 是 sch_PrimitiveComponent.get(primitiveId)，按类型拿 ID 列表是 sch_PrimitiveComponent.getAllPrimitiveId("part"|"netflag"|"netport")；查引脚请用 eda_component_pins，查全页旗标/端口 ID 请用 eda_schematic_summary(include_coords=true)。';
  }
  if (/invalid eda api namespace|is not a function/i.test(rawError)) {
    return '提示：常用合法只读 API 包括 dmt_Project.getCurrentProjectInfo、dmt_Schematic.getAllSchematicPagesInfo、dmt_Schematic.getCurrentSchematicPageInfo、dmt_SelectControl.getCurrentDocumentInfo、sch_PrimitiveComponent.get(primitiveId)、sch_PrimitiveComponent.getAllPrimitiveId("part"|"netflag"|"netport")、sch_PrimitiveComponent.getAllPinsByPrimitiveId(primitiveId)、sch_PrimitiveWire.getAll、sch_PrimitiveText.getAll、sch_PrimitiveRectangle.getAll、sch_Drc.check、lib_Device.getByLcscIds、lib_Symbol.getGeometry。日常查图优先使用 eda_project_overview / eda_schematic_summary(include_coords=true) / eda_netlist_query / eda_component_pins。';
  }
  return undefined;
}
