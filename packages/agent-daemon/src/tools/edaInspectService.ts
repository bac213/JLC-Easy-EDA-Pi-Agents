import type { EdaBridge } from '../bridge/edaBridge.js';

interface NetlistPinInfo {
  name?: string;
  number?: string;
  net?: string;
}

interface NetlistComponentEntry {
  props?: Record<string, string>;
  pinInfoMap?: Record<string, NetlistPinInfo>;
}

interface ParsedNetlist {
  fetchedAt: number;
  projectId: string;
  components: Array<{
    uniqueId: string;
    designator: string;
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
    pins: Array<{ number: string; name: string; net: string }>;
  }>;
  nets: Map<string, Array<{ designator: string; pin: string; pinName: string; dnp: boolean }>>;
}

const NETLIST_CACHE_TTL_MS = 5000;
let netlistCache: ParsedNetlist | null = null;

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

async function getParsedNetlist(bridge: EdaBridge, force = false): Promise<ParsedNetlist> {
  if (!force && netlistCache && Date.now() - netlistCache.fetchedAt < NETLIST_CACHE_TTL_MS) {
    return netlistCache;
  }

  const raw = await bridge.callEda('sch_Netlist.getNetlist', [], 20000);
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('无法获取原理图网表（请确认当前已打开原理图工程）');
  }

  const doc = JSON.parse(raw) as {
    projectId?: string;
    components?: Record<string, NetlistComponentEntry>;
  };

  const components: ParsedNetlist['components'] = [];
  const nets = new Map<
    string,
    Array<{ designator: string; pin: string; pinName: string; dnp: boolean }>
  >();

  for (const [uniqueId, entry] of Object.entries(doc.components ?? {})) {
    const props = entry.props ?? {};
    const designator = str(props['Designator']) || uniqueId;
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
      if (net) {
        let list = nets.get(net);
        if (!list) {
          list = [];
          nets.set(net, list);
        }
        list.push({ designator, pin: pinNum, pinName, dnp: pop.dnp });
      }
    }

    pins.sort((a, b) => a.number.localeCompare(b.number, undefined, { numeric: true }));

    components.push({
      uniqueId,
      designator,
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
      pins,
    });
  }

  components.sort((a, b) => a.designator.localeCompare(b.designator, undefined, { numeric: true }));

  netlistCache = {
    fetchedAt: Date.now(),
    projectId: str(doc.projectId),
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
  const partCoords: Array<{ label: string; x: number; y: number }> = [];
  const dnpParts: string[] = [];
  const netflagCounts = new Map<string, number>();
  const netportMap = new Map<
    string,
    {
      name: string;
      count: number;
      directions: string[];
      instances: Array<{ direction?: string; x?: number; y?: number }>;
    }
  >();

  for (const c of rawComps) {
    const type = str(c.componentType);
    const other =
      c.otherProperty && typeof c.otherProperty === 'object'
        ? (c.otherProperty as Record<string, unknown>)
        : {};

    if (type === 'part') {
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
      if (designator && typeof c.x === 'number' && typeof c.y === 'number') {
        partCoords.push({
          label: `${designator}${pop.dnp ? '[DNP]' : ''}`,
          x: c.x,
          y: c.y,
        });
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
      if (net) netflagCounts.set(net, (netflagCounts.get(net) ?? 0) + 1);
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
        ...(dir ? { direction: dir } : {}),
        ...(includeCoords ? { x: Number(c.x), y: Number(c.y) } : {}),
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

  const texts = rawTexts
    .map((t) => {
      const content = str(t.content);
      if (!content) return null;
      let nearby_parts: string[] | undefined;
      if (typeof t.x === 'number' && typeof t.y === 'number' && partCoords.length > 0) {
        const tx = t.x;
        const ty = t.y;
        const ranked = partCoords
          .map((p) => ({ label: p.label, dist: Math.hypot(p.x - tx, p.y - ty) }))
          .sort((a, b) => a.dist - b.dist);
        const within = ranked.filter((p) => p.dist <= 260).slice(0, 4);
        const picked = within.length > 0 ? within : ranked.slice(0, 3);
        nearby_parts = picked.map((p) => p.label);
      }
      return {
        content,
        ...(nearby_parts && nearby_parts.length > 0 ? { nearby_parts } : {}),
        ...(includeCoords ? { x: t.x, y: t.y } : {}),
      };
    })
    .filter((t): t is NonNullable<typeof t> => t !== null);

  dnpParts.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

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
    counts: {
      parts_total: parts.length,
      parts_returned: Math.min(parts.length, limit),
      dnp_parts_on_page: dnpParts.length,
      netflags_unique: netflagCounts.size,
      netports_unique: netports.length,
      wires: rawWires.length,
      texts: texts.length,
    },
    ...(dnpParts.length > 0
      ? {
          dnp_parts_on_page: dnpParts,
          dnp_note:
            '上述 dnp_parts_on_page 器件设置了「不加入BOM」或「不转PCB」，属于预留焊盘/二选一兼容冗余设计（默认不贴片），请结合 texts 注释及 nearby_parts 判断，切勿误判为电源短路。',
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
    netflags: Array.from(netflagCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([net, count]) => ({ net, count })),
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
  const includeNeighbors = options.include_neighbors !== false;
  const includeAuto = options.include_auto_nets === true;

  const desFilter = (options.designators ?? []).map((d) => d.trim().toUpperCase()).filter(Boolean);
  const netFilter = (options.nets ?? []).map((n) => n.trim().toLowerCase()).filter(Boolean);
  const searchLower = (options.search ?? '').trim().toLowerCase();

  const formatNeighbors = (net: string, selfDesignator: string, selfPin: string): string[] => {
    if (!net) return [];
    const peers = nl.nets.get(net) ?? [];
    const out: string[] = [];
    for (const p of peers) {
      if (p.designator === selfDesignator && p.pin === selfPin) continue;
      out.push(formatPinRef(p.designator, p.pin, p.pinName, p.dnp));
      if (out.length >= 12) {
        const rest = peers.length - 1 - out.length;
        if (rest > 0) out.push(`...+${rest} more`);
        break;
      }
    }
    return out;
  };

  let sawAnyDnp = false;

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

      matchedComponents.push({
        designator: comp.designator,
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
        pins: comp.pins.map((p) => {
          const neighbors = includeNeighbors && p.net ? formatNeighbors(p.net, comp.designator, p.number) : undefined;
          if (neighbors?.some((n) => n.includes('[DNP]'))) sawAnyDnp = true;
          return {
            pin: p.number,
            name: p.name,
            net: p.net || '(NC)',
            ...(neighbors ? { connected_to: neighbors } : {}),
          };
        }),
      });
      if (matchedComponents.length >= limit) break;
    }
  }

  // Mode 2: Query specific nets (exact or substring match)
  const matchedNets: Array<{ net: string; pin_count: number; pins: string[] }> = [];
  if (netFilter.length > 0) {
    const scored: Array<{
      net: string;
      exact: boolean;
      pins: Array<{ designator: string; pin: string; pinName: string; dnp: boolean }>;
    }> = [];
    for (const [netName, pins] of nl.nets.entries()) {
      const lower = netName.toLowerCase();
      const exact = netFilter.some((q) => lower === q);
      const partial = exact || netFilter.some((q) => lower.includes(q));
      if (partial) scored.push({ net: netName, exact, pins });
    }
    scored.sort((a, b) => Number(b.exact) - Number(a.exact) || b.pins.length - a.pins.length);
    for (const item of scored.slice(0, limit)) {
      if (item.pins.some((p) => p.dnp)) sawAnyDnp = true;
      matchedNets.push({
        net: item.net,
        pin_count: item.pins.length,
        pins: item.pins.map((p) => formatPinRef(p.designator, p.pin, p.pinName, p.dnp)),
      });
    }
  }

  // Mode 3: Default overview when no filters provided
  if (desFilter.length === 0 && netFilter.length === 0 && !searchLower) {
    const namedNets = Array.from(nl.nets.entries())
      .filter(([name]) => includeAuto || !name.startsWith('$'))
      .sort((a, b) => b[1].length - a[1].length)
      .slice(0, limit)
      .map(([net, pins]) => ({
        net,
        pin_count: pins.length,
        sample_pins: pins
          .slice(0, 8)
          .map((p) => formatPinRef(p.designator, p.pin, p.pinName, p.dnp)),
      }));

    return {
      ok: true,
      scope: 'entire_project_all_pages',
      total_components: nl.components.length,
      dnp_components: nl.components.filter((c) => c.dnp).length,
      total_nets: nl.nets.size,
      named_nets_shown: namedNets.length,
      named_nets: namedNets,
      tip: '传 designators（如 ["U3","U6"]）、nets（如 ["QSD_BIAS","A3V3"]）或 search（如 "ADC" 或 "DNP"）即可跨全部原理图页精准查引脚与连线。带 [DNP] 标记的器件默认不贴片（不加入BOM/不转PCB）。',
    };
  }

  return {
    ok: true,
    scope: 'entire_project_all_pages',
    total_components: nl.components.length,
    total_nets: nl.nets.size,
    ...(sawAnyDnp
      ? {
          dnp_note:
            '注意：带 [DNP] 标记或 dnp:true 的器件设置了「加入BOM=否」或「转到PCB=否」，属于预留焊盘/二选一兼容冗余设计，默认不贴片（等效开路），分析供电短路或信号冲突前请务必结合原理图文字注释确认！',
        }
      : {}),
    ...(desFilter.length > 0 || searchLower
      ? { components_matched: matchedComponents.length, components: matchedComponents }
      : {}),
    ...(netFilter.length > 0 ? { nets_matched: matchedNets.length, nets: matchedNets } : {}),
  };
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
    return {
      ok: false,
      error: `当前原理图页未找到目标器件（designators=${[...wantedDes].join(',')}）。注意：若该器件在其他原理图页，请用 eda_netlist_query 跨页查询。`,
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
    return '提示：嘉立创 EDA Pro 中没有 sch_PrimitiveNetFlag / sch_PrimitiveNetPort 命名空间！网络标签与端口都在 sch_PrimitiveComponent.getAll() 中（componentType="netflag" / "netport"），建议直接调用 eda_schematic_summary 或 eda_netlist_query。';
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
  if (/invalid eda api namespace|is not a function/i.test(rawError)) {
    return '提示：常用合法只读 API 包括 dmt_Project.getCurrentProjectInfo、dmt_Schematic.getAllSchematicPagesInfo、dmt_Schematic.getCurrentSchematicPageInfo、dmt_SelectControl.getCurrentDocumentInfo、sch_PrimitiveComponent.getAll、sch_PrimitiveComponent.getAllPinsByPrimitiveId、sch_PrimitiveWire.getAll、sch_PrimitiveText.getAll、sch_Drc.check、lib_Device.getByLcscIds。日常查图优先使用 eda_project_overview / eda_schematic_summary / eda_netlist_query / eda_component_pins。';
  }
  return undefined;
}
