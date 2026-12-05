import fs from 'node:fs/promises';
import path from 'node:path';
import type { EdaBridge } from '../bridge/edaBridge.js';
import { computeSheetSafeAreaLive, getSymbolGeometry, type BBox } from './edaGeometry.js';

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
    bridge.callEda('dmt_Schematic.getCurrentSchematicPageInfo', [], 4000),
    bridge.callEda('sch_PrimitiveComponent.getAll', [], 6000),
    bridge.callEda('sch_Drc.check', [false, false, true], 8000),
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
    throw new Error('无法获取原理图网表（请确认当前已打开原理图工程）');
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

  const projectId = str(doc.projectId);
  await learnSheetMappings(bridge, projectId, components, pageUuidToName);

  netlistCache = {
    fetchedAt: Date.now(),
    projectId,
    schematicName,
    schematicPages,
    otherSchematics,
    components,
    nets,
  };
  return netlistCache;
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
      bridge.callEda('sch_PrimitiveComponent.getAll', [], 8000),
      bridge.callEda('sch_PrimitiveWire.getAll', [], 8000),
      bridge.callEda('sch_PrimitiveText.getAll', [], 6000),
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

export async function getSchematicPageSummary(
  bridge: EdaBridge,
  options: {
    filter?: string;
    include_coords?: boolean;
    limit?: number;
  } = {},
) {
  const [curPageRes, compsRes, textsRes, wiresRes] = await Promise.allSettled([
    bridge.callEda('dmt_Schematic.getCurrentSchematicPageInfo', [], 6000),
    bridge.callEda('sch_PrimitiveComponent.getAll', [], 10000),
    bridge.callEda('sch_PrimitiveText.getAll', [], 6000),
    bridge.callEda('sch_PrimitiveWire.getAll', [], 8000),
  ]);

  if (compsRes.status === 'rejected') {
    return {
      ok: false,
      error: `读取当前原理图页失败（请确认当前窗口已打开原理图页）: ${compsRes.reason instanceof Error ? compsRes.reason.message : String(compsRes.reason)}`,
    };
  }

  const curPage =
    curPageRes.status === 'fulfilled' && curPageRes.value && typeof curPageRes.value === 'object'
      ? (curPageRes.value as Record<string, unknown>)
      : null;
  const rawComps = Array.isArray(compsRes.value)
    ? (compsRes.value as Array<Record<string, unknown>>)
    : [];
  const rawTexts =
    textsRes.status === 'fulfilled' && Array.isArray(textsRes.value)
      ? (textsRes.value as Array<Record<string, unknown>>)
      : [];
  const rawWires =
    wiresRes.status === 'fulfilled' && Array.isArray(wiresRes.value) ? wiresRes.value : [];

  const filterLower = (options.filter ?? '').trim().toLowerCase();
  const includeCoords = options.include_coords === true;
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

      const item: Record<string, unknown> = {
        designator,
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
      const content = str(t.content);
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
    texts,
  };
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
      const pageLabel = resolveSheetLabel(nl.projectId, p.sheetIndex);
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

      const pageLabel = resolveSheetLabel(nl.projectId, comp.sheetIndex);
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
      if (matchedComponents.length >= limit) break;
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

  const scopeInfo = {
    schematic: nl.schematicName ?? 'current_schematic',
    schematic_pages: nl.schematicPages,
    ...(nl.otherSchematics.length > 0
      ? { other_schematics_not_in_this_netlist: nl.otherSchematics }
      : {}),
  };

  // Mode 3: Default overview when no filters provided
  if (desFilter.length === 0 && netFilter.length === 0 && !searchLower) {
    const namedNets = Array.from(nl.nets.entries())
      .filter(([name]) => includeAuto || !name.startsWith('$'))
      .sort((a, b) => b[1].length - a[1].length)
      .slice(0, limit)
      .map(([net, pins]) => {
        const pageSet = new Set(pins.map((p) => resolveSheetLabel(nl.projectId, p.sheetIndex)));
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
  options: { strict?: boolean } = {},
) {
  const strict = options.strict === true;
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
  if (pagesRes.status === 'fulfilled' && Array.isArray(pagesRes.value)) {
    for (const p of pagesRes.value as Array<Record<string, unknown>>) {
      const u = str(p.uuid);
      const n = str(p.name);
      const sch = str(p.parentSchematicName);
      if (u && n) pageMap.set(u, sch ? `${sch}/${n}` : n);
    }
  }

  const rawList = Array.isArray(drcRes.value)
    ? (drcRes.value as Array<Record<string, unknown>>)
    : [];

  type DrcEntry = {
    rule: string;
    count: number;
    items: Array<{ page?: string; name?: string; primitiveId?: string }>;
  };

  const errors: DrcEntry[] = [];
  const warnings: DrcEntry[] = [];

  for (const row of rawList) {
    const type = str(row.type).toLowerCase();
    const rule = str(row.rule) || 'UNKNOWN';
    const rawPrims = Array.isArray(row.primitives)
      ? (row.primitives as Array<Record<string, unknown>>)
      : [];
    const items = rawPrims.slice(0, 30).map((p) => {
      const sheetUuid = str(p.sheet);
      const page = pageMap.get(sheetUuid) ?? (sheetUuid || undefined);
      const name = str(p.name) || undefined;
      const primitiveId = str(p.primitiveId) || undefined;
      return {
        ...(page ? { page } : {}),
        ...(name ? { name } : {}),
        ...(primitiveId ? { primitiveId } : {}),
      };
    });
    const entry: DrcEntry = { rule, count: rawPrims.length, items };
    if (type === 'error' || type === 'fatalerror') errors.push(entry);
    else warnings.push(entry);
  }

  const passed = strict
    ? errors.length === 0 && warnings.length === 0
    : errors.length === 0;
  const status = passed ? '通过' : '不通过';
  const summary = passed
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
  };
}

interface SerializedEdaBlob {
  __edaBlob?: boolean;
  name?: string;
  mimeType?: string;
  size?: number;
  base64?: string;
}

function detectImageMimeType(buf: Buffer, fallback?: string): string {
  if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return 'image/png';
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xd8) {
    return 'image/jpeg';
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  if (fallback && fallback.startsWith('image/')) return fallback;
  return 'image/png';
}

export async function renderSchematicPage(
  bridge: EdaBridge,
  options: {
    page?: string;
    mode?: 'full' | 'viewport';
    width?: number;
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
  const currentPageUuid = str(curPage?.uuid);
  const currentPageName = str(curPage?.name);
  const currentSchematicName = str(curPage?.parentSchematicName);

  let targetPage: { uuid: string; name: string; schematic: string } | null = null;
  const wanted = (options.page ?? '').trim();

  if (!wanted) {
    if (currentPageUuid) {
      targetPage = {
        uuid: currentPageUuid,
        name: currentPageName || currentPageUuid,
        schematic: currentSchematicName,
      };
    } else {
      return {
        ok: false,
        error: '当前未打开原理图页，请通过 page 参数指定要渲染的原理图页名称或 UUID。',
        available_pages: allPages.map((p) => (p.schematic ? `${p.schematic}/${p.name}` : p.name)),
      };
    }
  } else {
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

  let switched = false;
  try {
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

    const safeFileName =
      targetPage.name.replace(/[^a-zA-Z0-9\u4e00-\u9fa5._-]+/g, '_').slice(0, 64) || 'schematic';

    let rawBlob: unknown = null;
    let actualMode: 'full' | 'viewport' = mode;

    if (mode === 'full') {
      try {
        rawBlob = await bridge.callEda(
          'sch_ManufactureData.getPngFile',
          [`${safeFileName}.png`, { width }],
          30000,
        );
      } catch {
        actualMode = 'viewport';
        rawBlob = await bridge.callEda('dmt_EditorControl.getCurrentRenderedAreaImage', [], 12000);
      }
    } else {
      rawBlob = await bridge.callEda('dmt_EditorControl.getCurrentRenderedAreaImage', [], 12000);
    }

    const blob =
      rawBlob && typeof rawBlob === 'object' ? (rawBlob as SerializedEdaBlob) : null;
    if (!blob || blob.__edaBlob !== true || typeof blob.base64 !== 'string' || !blob.base64) {
      return {
        ok: false,
        error:
          '嘉立创 EDA 扩展壳未返回图片二进制数据（当前安装的可能是旧版 v0.1.0 .eext）。请在嘉立创 EDA 扩展管理器重新导入最新版 release/ext/eda-pi-bridge.eext (v0.2.0) 并重连桥接。',
      };
    }

    const buf = Buffer.from(blob.base64, 'base64');
    if (buf.length < 64) {
      return { ok: false, error: '渲染出的原理图图片为空或无效，请确认目标页已正常加载。' };
    }

    const mimeType = detectImageMimeType(buf, blob.mimeType);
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
      ...(localPath ? { local_path: localPath } : {}),
      base64: blob.base64,
    };
  } catch (err) {
    return {
      ok: false,
      error: `渲染原理图页失败: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    if (switched && restoreTab && currentDocUuid) {
      try {
        await bridge.callEda('dmt_EditorControl.openDocument', [currentDocUuid], 8000);
      } catch {
        /* ignore restore failure */
      }
    }
  }
}

export async function getComponentPins(
  bridge: EdaBridge,
  options: { designators?: string[]; primitive_ids?: string[] },
) {
  const wantedDes = new Set((options.designators ?? []).map((d) => d.trim().toUpperCase()).filter(Boolean));
  const wantedIds = new Set((options.primitive_ids ?? []).map((id) => id.trim()).filter(Boolean));

  if (wantedDes.size === 0 && wantedIds.size === 0) {
    return { ok: false, error: '请至少提供一个 designators（如 ["U3"]）或 primitive_ids' };
  }

  const rawComps = (await bridge.callEda('sch_PrimitiveComponent.getAll', [], 10000)) as
    | Array<Record<string, unknown>>
    | undefined;
  const comps = Array.isArray(rawComps) ? rawComps : [];

  const targets = comps.filter((c) => {
    if (str(c.componentType) !== 'part') return false;
    const id = str(c.primitiveId);
    const des = str(c.designator).toUpperCase();
    return wantedIds.has(id) || wantedDes.has(des);
  });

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

      return {
        designator,
        primitiveId,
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
}

/**
 * Provide actionable hints when a raw `eda_query` call hits an unknown namespace/method,
 * steering the model straight to the real EasyEDA Pro API or our high-level tools.
 */
export function buildEdaRpcHint(method: string, rawError: string): string | undefined {
  const m = method.toLowerCase();
  if (/netflag|netport|netlabel/.test(m)) {
    return '提示：嘉立创 EDA Pro 中没有 sch_PrimitiveNetFlag / sch_PrimitiveNetPort / sch_PrimitiveNetLabel 命名空间！电源/地旗标与端口都在 sch_PrimitiveComponent 体系中（componentType="netflag" / "netport"），导线网络标签在 sch_PrimitiveWire.getAll() 的 net 字段中。要获取所有旗标/端口的 primitiveId 与坐标请直接调用 eda_schematic_summary(include_coords=true)（底层 API 为 sch_PrimitiveComponent.getAllPrimitiveId("netflag"|"netport") 与 sch_PrimitiveComponent.get(primitiveId)）。';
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
    return '提示：常用合法只读 API 包括 dmt_Project.getCurrentProjectInfo、dmt_Schematic.getAllSchematicPagesInfo、dmt_Schematic.getCurrentSchematicPageInfo、dmt_SelectControl.getCurrentDocumentInfo、sch_PrimitiveComponent.get(primitiveId)、sch_PrimitiveComponent.getAllPrimitiveId("part"|"netflag"|"netport")、sch_PrimitiveComponent.getAllPinsByPrimitiveId(primitiveId)、sch_PrimitiveWire.getAll、sch_PrimitiveText.getAll、sch_Drc.check、lib_Device.getByLcscIds、lib_Symbol.getGeometry。日常查图优先使用 eda_project_overview / eda_schematic_summary(include_coords=true) / eda_netlist_query / eda_component_pins。';
  }
  return undefined;
}
