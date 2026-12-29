import {
  compactJson,
  resolveTrackAThresholdBytes,
  stableHash,
  utf8Bytes,
  writeOffloadYaml,
  type OffloadReceipt,
} from "./offload";

export const DEFAULT_SCH_SUMMARY_LIMIT = 120;
export const DEFAULT_NETLIST_LIMIT = 40;

export interface HashedEntry {
  hash: string;
  compact: string;
}

export interface SchPageSummarySnapshot {
  partsByKey: Map<string, HashedEntry>;
  netflagsSig: string;
  netportsSig: string;
  canvasStaticSig: string;
  hasCoords: boolean;
  limit: number;
  resultComplete: boolean;
}

export interface SchAuditScopeSnapshot {
  drcSig: string;
  drcFailed: boolean;
  blueprintSig: string;
  pageStaticSig: Map<string, string>;
}

export interface SchNetlistOverviewSnapshot {
  netsByName: Map<string, HashedEntry>;
  pagesSig: string;
  includeAutoNets: boolean;
  limit: number;
  resultComplete: boolean;
}

export interface SchSlimState {
  summaryByPage: Map<string, SchPageSummarySnapshot>;
  auditByScope: Map<string, SchAuditScopeSnapshot>;
  netlistOverviewBySchematic: Map<string, SchNetlistOverviewSnapshot>;
  seenPreviewTipPages: Set<string>;
  seenActualPlaceTipPages: Set<string>;
}

export function createSchSlimState(): SchSlimState {
  return {
    summaryByPage: new Map(),
    auditByScope: new Map(),
    netlistOverviewBySchematic: new Map(),
    seenPreviewTipPages: new Set(),
    seenActualPlaceTipPages: new Set(),
  };
}

export function clearSchSlimState(state: SchSlimState): void {
  state.summaryByPage.clear();
  state.auditByScope.clear();
  state.netlistOverviewBySchematic.clear();
  state.seenPreviewTipPages.clear();
  state.seenActualPlaceTipPages.clear();
}

function asObj(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function asArr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function capMapSize<K, V>(map: Map<K, V>, max: number, nextKey: K): void {
  if (map.size >= max && !map.has(nextKey)) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

function addBoundedSet(set: Set<string>, value: string, max = 32): void {
  if (set.size >= max && !set.has(value)) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(value);
}

function shortId(v: unknown): string {
  return typeof v === "string" && v ? v : "";
}

/**
 * Canonical schematic identity across both string and object shapes (never "[object Object]").
 */
function resolveSchematicKey(result: Record<string, unknown>): string | null {
  const raw = result.schematic;
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  const o = asObj(raw);
  if (o) {
    const id = typeof o.uuid === "string" && o.uuid.trim() ? o.uuid.trim() : typeof o.name === "string" && o.name.trim() ? o.name.trim() : "";
    if (id) return id;
  }
  return null;
}

/**
 * Canonical page identity combining schematic + page UUID/name across both string and object shapes.
 * Returns `key: null` when no trustworthy page identity is available (disabling delta mode safely).
 */
function resolvePageIdentity(result: Record<string, unknown>): { key: string | null; tag?: string } {
  const pageRaw = result.page;
  const topSchematic = resolveSchematicKey(result);
  if (typeof pageRaw === "string" && pageRaw.trim()) {
    const p = pageRaw.trim();
    return {
      key: `${topSchematic ?? ""}::${p}`,
      tag: p,
    };
  }
  const po = asObj(pageRaw);
  if (po) {
    const sch = typeof po.schematic === "string" && po.schematic.trim() ? po.schematic.trim() : topSchematic ?? "";
    const uuid = typeof po.uuid === "string" && po.uuid.trim() ? po.uuid.trim() : "";
    const name = typeof po.name === "string" && po.name.trim() ? po.name.trim() : "";
    if (uuid || name) {
      return {
        key: `${sch}::${uuid || name}`,
        tag: name || uuid,
      };
    }
  }
  return { key: null };
}

function formatCompactSchPart(
  item: unknown,
  includeDesc: boolean,
): { key: string; hash: string; compact: string; hasCoords: boolean } {
  const o = asObj(item);
  if (!o) {
    const s = String(item ?? "");
    return { key: s || "?", hash: stableHash(item), compact: s, hasCoords: false };
  }
  const ref = String(o.designator ?? o.ref ?? "?");
  // Never truncate value/part/footprint inline so late-character MPN/value diffs remain visible!
  const val = String(o.value ?? "");
  const part = String(o.part ?? "");
  const label = val && part && part !== val ? `${val}(${part})` : val || part;
  const pkg = String(o.footprint ?? "");
  const lcsc = String(o.lcsc ?? "");
  const desc = includeDesc && typeof o.desc === "string" && o.desc ? `desc:${o.desc}` : "";
  const hasCoords = typeof o.x === "number" && typeof o.y === "number";
  const xy = hasCoords
    ? `@(${o.x},${o.y}${typeof o.rotation === "number" && o.rotation !== 0 ? `,${o.rotation}°` : ""})`
    : "";
  const id = shortId(o.primitiveId);
  const dnp = o.dnp === true ? "DNP" : "";
  const key = ref !== "?" ? `${ref}:${id || "0"}` : id || stableHash(o);
  const compact = [ref, label, pkg, lcsc, desc, dnp, xy, id ? `id:${id}` : ""].filter(Boolean).join("|");
  return { key, hash: stableHash(o), compact, hasCoords };
}

function formatCompactNetflag(item: unknown, keepInstances: boolean): string {
  const o = asObj(item);
  if (!o) return String(item ?? "");
  const net = String(o.net ?? "?");
  const insts = asArr(o.instances);
  const count = typeof o.count === "number" ? o.count : insts.length || 1;
  if (keepInstances && insts.length > 0) {
    const coords = insts
      .map((inst) => {
        const io = asObj(inst);
        if (!io) return "";
        const rot = typeof io.rotation === "number" ? `,${io.rotation}°` : "";
        return `(${io.x},${io.y}${rot}${io.primitiveId ? `,id:${io.primitiveId}` : ""})`;
      })
      .filter(Boolean)
      .join(",");
    return `${net}×${count}[${coords}]`;
  }
  return `${net}×${count}`;
}

function formatCompactNetport(item: unknown, keepInstances: boolean): string {
  const o = asObj(item);
  if (!o) return String(item ?? "");
  const name = String(o.name ?? o.net ?? "?");
  const dirs = asArr(o.directions)
    .map((d) => String(d).replace(/^Netport-/i, ""))
    .join("/");
  const insts = asArr(o.instances);
  const count = typeof o.count === "number" ? o.count : insts.length || 1;
  if (keepInstances && insts.length > 0) {
    const coords = insts
      .map((inst) => {
        const io = asObj(inst);
        if (!io) return "";
        const rot = typeof io.rotation === "number" ? `,${io.rotation}°` : "";
        return `(${io.x},${io.y}${rot}${io.primitiveId ? `,id:${io.primitiveId}` : ""})`;
      })
      .filter(Boolean)
      .join(",");
    return `${name}${dirs ? `:${dirs}` : ""}×${count}[${coords}]`;
  }
  return `${name}${dirs ? `:${dirs}` : ""}×${count}`;
}

function formatCompactWire(w: unknown): string {
  const o = asObj(w);
  if (!o) return String(w ?? "");
  const id = shortId(o.primitiveId);
  const net = typeof o.net === "string" && o.net ? `(${o.net})` : "";
  const line = Array.isArray(o.line) ? `[${o.line.join(",")}]` : "";
  return `${id}${net}:${line}`;
}

/**
 * Track A · `eda_schematic_summary` write-time slimmer + per-page stateful delta + lossless fallback.
 *
 * Guarantees:
 * - Delta requires matching `pageKey`, `hasCoords` (both directions), `limit`, and `resultComplete`
 * - Empty pages still update the baseline; non-empty -> empty explicitly emits `[]`
 * - Uses lossless `stableHash(rawPart)` for change detection (never misses MPN/desc/coord edits)
 * - Any lossy truncation (wires > 15, flag/port instances > 24, texts > 12) writes a full `.yaml` snapshot;
 *   if offload fails or is unavailable, keeps full untruncated data inline.
 */
export function slimSchematicSummaryResult(
  result: Record<string, unknown>,
  state: SchSlimState,
  opts: {
    cwd: string;
    sessionId?: string;
    filter?: string;
    hasSpatialFilter?: boolean;
    includeCoords?: boolean;
    includeWires?: boolean;
    limit?: number;
    offloadThresholdBytes?: number;
  },
): Record<string, unknown> {
  const compactOriginalBytes = utf8Bytes(compactJson(result));
  const threshold = opts.offloadThresholdBytes ?? resolveTrackAThresholdBytes(5120);
  const pageId = resolvePageIdentity(result);

  const hasPartsField = Array.isArray(result.parts);
  const hasNetflagsField = Array.isArray(result.netflags);
  const hasNetportsField = Array.isArray(result.netports);
  const partsRaw = asArr(result.parts);
  const wiresRaw = asArr(result.wires);
  const netflagsRaw = asArr(result.netflags);
  const netportsRaw = asArr(result.netports);
  const textsRaw = asArr(result.texts);

  const countsObj = asObj(result.counts);
  const partsTotal = typeof countsObj?.parts_total === "number" ? countsObj.parts_total : undefined;
  const effectiveLimit =
    typeof opts.limit === "number" && Number.isFinite(opts.limit) ? opts.limit : DEFAULT_SCH_SUMMARY_LIMIT;
  const explicitTruncated = result.truncated === true || result.has_more === true;
  const hitLimit = partsTotal !== undefined ? partsRaw.length < partsTotal : partsRaw.length >= effectiveLimit;
  const resultComplete = hasPartsField && !explicitTruncated && !hitLimit;

  const hasCoords =
    Boolean(opts.includeCoords) ||
    partsRaw.some((p) => {
      const po = asObj(p);
      return Boolean(po && typeof po.x === "number" && typeof po.y === "number");
    });

  const totalFlagInstances = netflagsRaw.reduce<number>(
    (sum, f) => sum + asArr(asObj(f)?.instances).length,
    0,
  );
  const totalPortInstances = netportsRaw.reduce<number>(
    (sum, p) => sum + asArr(asObj(p)?.instances).length,
    0,
  );
  const isTargetedFilter = Boolean(
    (opts.filter && opts.filter.trim().length > 0) || opts.hasSpatialFilter,
  );
  const wireInlineCap = isTargetedFilter && opts.includeWires !== false ? 60 : 15;
  const flagPortInlineCap = opts.hasSpatialFilter ? 48 : 24;
  const wantsDropPartDesc = partsRaw.some((p) => Boolean(asObj(p)?.desc));
  const wantsTruncateFlags = totalFlagInstances > (hasCoords ? flagPortInlineCap : 0) && totalFlagInstances > 0;
  const wantsTruncatePorts = totalPortInstances > (hasCoords ? flagPortInlineCap : 0) && totalPortInstances > 0;
  const wantsTruncateWires = wiresRaw.length > wireInlineCap;
  const wantsTruncateTexts = textsRaw.length > 12;
  const hasLossyReduction =
    wantsDropPartDesc || wantsTruncateFlags || wantsTruncatePorts || wantsTruncateWires || wantsTruncateTexts;

  let receipt: OffloadReceipt | null = null;
  if (opts.cwd && (compactOriginalBytes > threshold || hasLossyReduction)) {
    receipt = writeOffloadYaml({
      cwd: opts.cwd,
      sessionId: opts.sessionId,
      toolName: "eda_schematic_summary",
      tag: pageId.tag,
      data: result,
      originalBytes: compactOriginalBytes,
    });
  }

  // Only drop desc/instances/wires/texts when full raw snapshot was durably persisted to YAML
  const canDropDesc = wantsDropPartDesc && receipt !== null;
  const canDropFlags = wantsTruncateFlags && receipt !== null;
  const canDropPorts = wantsTruncatePorts && receipt !== null;
  const canDropWires = wantsTruncateWires && receipt !== null;
  const canDropTexts = wantsTruncateTexts && receipt !== null;

  const formattedParts = partsRaw.map((p) => formatCompactSchPart(p, !canDropDesc));
  const partsByKey = new Map<string, HashedEntry>(
    formattedParts.map((p) => [p.key, { hash: p.hash, compact: p.compact }]),
  );

  const compactNetflags = netflagsRaw.map((f) => formatCompactNetflag(f, !canDropFlags));
  const compactNetports = netportsRaw.map((p) => formatCompactNetport(p, !canDropPorts));
  const netflagsSig = stableHash(hasNetflagsField ? result.netflags : null);
  const netportsSig = stableHash(hasNetportsField ? result.netports : null);

  const canvas = asObj(result.canvas);
  const canvasStaticSig = canvas
    ? stableHash({
        page_size: canvas.page_size,
        coord_system: canvas.coord_system,
        sheet_bbox: canvas.sheet_bbox,
        drawable_bbox: canvas.drawable_bbox,
        title_block_bbox: canvas.title_block_bbox,
        recommended_main_area: canvas.recommended_main_area,
      })
    : "";

  const isFiltered = isTargetedFilter;
  const prev = !isFiltered && pageId.key ? state.summaryByPage.get(pageId.key) : undefined;
  // Require explicit `hasPartsField` so a response missing `parts` never produces fake `parts_removed`
  const canDelta =
    hasPartsField &&
    Boolean(prev) &&
    prev!.hasCoords === hasCoords &&
    prev!.limit === effectiveLimit &&
    prev!.resultComplete &&
    resultComplete;

  // Always update baseline for complete unfiltered calls (including valid empty pages!)
  if (!isFiltered && pageId.key && hasPartsField && resultComplete) {
    capMapSize(state.summaryByPage, 16, pageId.key);
    state.summaryByPage.set(pageId.key, {
      partsByKey,
      netflagsSig,
      netportsSig,
      canvasStaticSig,
      hasCoords,
      limit: effectiveLimit,
      resultComplete,
    });
  }

  const out: Record<string, unknown> = {
    ok: result.ok ?? true,
    ...(result.page !== undefined ? { page: result.page } : {}),
    ...(result.counts !== undefined ? { counts: result.counts } : {}),
    ...(result.region !== undefined ? { region: result.region } : {}),
    ...(Array.isArray(result.resolved_pins) && result.resolved_pins.length > 0
      ? { resolved_pins: result.resolved_pins }
      : {}),
    ...(!resultComplete ? { partial: true } : {}),
  };

  if (canvas) {
    if (canDelta && prev && canvasStaticSig === prev.canvasStaticSig) {
      out.canvas = {
        same_sheet: true,
        page_size: canvas.page_size,
        ...(canvas.occupied_bbox !== undefined ? { occupied_bbox: canvas.occupied_bbox } : {}),
      };
    } else {
      out.canvas = canvas;
    }
  }

  if (canDelta && prev) {
    const added: string[] = [];
    const changed: string[] = [];
    let unchanged = 0;
    for (const [k, entry] of partsByKey.entries()) {
      const pv = prev.partsByKey.get(k);
      if (pv === undefined) added.push(entry.compact);
      else if (pv.hash !== entry.hash) changed.push(entry.compact);
      else unchanged += 1;
    }
    const removed: string[] = [];
    for (const k of prev.partsByKey.keys()) {
      if (!partsByKey.has(k)) removed.push(k.split(":")[0]);
    }
    out.parts_delta = true;
    if (added.length > 0) out.parts_added = added;
    if (changed.length > 0) out.parts_changed = changed;
    if (removed.length > 0) out.parts_removed = removed;
    out.parts_unchanged_count = unchanged;
  } else if (hasPartsField) {
    if (formattedParts.length > 0) {
      out.parts_format = hasCoords
        ? "ref|val(part)|pkg|lcsc|@(x,y[,rot°])|id"
        : "ref|val(part)|pkg|lcsc|id";
    }
    out.parts_compact = formattedParts.map((p) => p.compact);
  }

  if (hasNetflagsField) {
    if (canDelta && prev && netflagsSig === prev.netflagsSig) {
      out.netflags_unchanged = true;
    } else {
      // Explicit [] when cleared from non-empty -> empty
      out.netflags = compactNetflags;
    }
  }
  if (hasNetportsField) {
    if (canDelta && prev && netportsSig === prev.netportsSig) {
      out.netports_unchanged = true;
    } else {
      out.netports = compactNetports;
    }
  }

  if (wiresRaw.length > 0) {
    if (!canDropWires) {
      out.wires_compact = wiresRaw.map(formatCompactWire);
    } else {
      out.wires_count = wiresRaw.length;
      out.wires_sample = wiresRaw.slice(0, 8).map(formatCompactWire);
      out.wires_omitted = wiresRaw.length - 8;
    }
  }

  const rectsRaw = asArr(result.rects);
  if (rectsRaw.length > 0) {
    out.rects = rectsRaw;
  }

  if (textsRaw.length > 0) {
    if (!canDropTexts) {
      out.texts = textsRaw;
    } else {
      out.texts_count = textsRaw.length;
      out.texts_sample = textsRaw.slice(0, 8);
      out.texts_omitted = textsRaw.length - 8;
    }
  }

  if (typeof result.warning === "string" && result.warning) out.warning = result.warning;
  if (typeof result.tip === "string" && result.tip && !canDelta) out.tip = result.tip;
  if (receipt) out._offloaded = receipt;

  return out;
}

function compactConnectedPeer(peer: unknown): string {
  const s = String(peer ?? "");
  return s.replace(/\.([^.(]+)\(\1\)$/, ".$1");
}

function formatCompactNetlistCompPin(pinObj: unknown, fullDetail: boolean, allowPeerCap: boolean): { text: string; truncated: boolean } {
  const o = asObj(pinObj);
  if (!o) return { text: String(pinObj ?? ""), truncated: false };
  const pin = String(o.pin ?? o.number ?? "?");
  const name = typeof o.name === "string" && o.name && o.name !== pin ? `(${o.name})` : "";
  const net = String(o.net ?? "");
  const peers = asArr(o.connected_to).map(compactConnectedPeer);
  if (peers.length === 0) {
    return { text: net ? `${pin}${name}:${net}` : `${pin}${name}`, truncated: false };
  }
  // detail="full" MUST keep complete connected_to list (zero peer truncation!)
  if (fullDetail || !allowPeerCap || peers.length <= 3) {
    return { text: `${pin}${name}:${net}->${peers.join(",")}`, truncated: false };
  }
  const shown = peers.slice(0, 3).join(",");
  return { text: `${pin}${name}:${net}->${shown}(+${peers.length - 3})`, truncated: true };
}

function formatCompactNamedNet(
  item: unknown,
  sampleLimit: number | null,
): { name: string; hash: string; compact: string; expanded: string } {
  const o = asObj(item);
  if (!o) {
    const s = String(item ?? "");
    return { name: s, hash: stableHash(item), compact: s, expanded: s };
  }
  const name = String(o.net ?? o.name ?? "?");
  const allSample = asArr(o.active_sample ?? o.sample ?? o.pins).map(compactConnectedPeer);
  const count = typeof o.pin_count === "number" ? o.pin_count : allSample.length;
  const pages = asArr(o.pages).map(String).filter(Boolean);
  const pageTag =
    o.cross_page === true || pages.length > 1
      ? `,cross:${pages.join("/")}`
      : pages.length === 1
        ? `@${pages[0]}`
        : "";
  const buildLine = (cap: number | null): string => {
    const shown = cap !== null && allSample.length > cap ? allSample.slice(0, cap) : allSample;
    const more = count > shown.length && shown.length > 0 ? `(+${count - shown.length})` : "";
    const sampleStr = shown.length > 0 ? `: ${shown.join(",")}${more}` : "";
    return `${name}(${count}p${pageTag})${sampleStr}`;
  };
  return {
    name,
    hash: stableHash(o),
    compact: buildLine(sampleLimit),
    // For nets_changed deltas, expose up to 16 pins directly so 7th+ pin edits are visible inline immediately
    expanded: buildLine(allSample.length <= 16 ? null : sampleLimit),
  };
}

/**
 * Track A · `eda_netlist_query` write-time slimmer.
 * - Eliminates O(N²) GND/VCC `connected_to` duplication and `datasheet` URL bloat when backed by `.yaml` (or lossless)
 * - Strictly honors `detail="full"` (zero peer truncation)
 * - Normalizes default `limit=40` so default-capped windows (e.g. 40 of 80 nets) mark `partial: true` and never deduce false deletions
 * - Uses lossless `stableHash` on raw net objects and preserves full sample when no `.yaml` receipt exists
 */
export function slimNetlistQueryResult(
  result: Record<string, unknown>,
  state: SchSlimState,
  opts: {
    cwd: string;
    sessionId?: string;
    targeted: boolean;
    detail?: string;
    includeAutoNets?: boolean;
    limit?: number;
    refresh?: boolean;
    offloadThresholdBytes?: number;
  },
): Record<string, unknown> {
  const compactOriginalBytes = utf8Bytes(compactJson(result));
  const threshold = opts.offloadThresholdBytes ?? resolveTrackAThresholdBytes(6144);
  const schematicKey = resolveSchematicKey(result);
  const fullDetail = opts.detail === "full";
  const effectiveLimit =
    typeof opts.limit === "number" && Number.isFinite(opts.limit) ? opts.limit : DEFAULT_NETLIST_LIMIT;

  const isOverview = !opts.targeted && Array.isArray(result.named_nets);
  const compsArr = Array.isArray(result.components) ? result.components : null;
  const namedNetsRaw = asArr(result.named_nets);

  const hasTargetedLossy =
    !isOverview &&
    Boolean(compsArr) &&
    compsArr!.some((c) => {
      const o = asObj(c);
      if (!o) return false;
      if (o.datasheet || o.desc) return true;
      if (!fullDetail) {
        return asArr(o.pins).some((p) => asArr(asObj(p)?.connected_to).length > 3);
      }
      return false;
    });

  const hasOverviewSampleCap =
    isOverview &&
    namedNetsRaw.some((n) => {
      const o = asObj(n);
      return Boolean(o && asArr(o.active_sample ?? o.sample ?? o.pins).length > 6);
    });

  let receipt: OffloadReceipt | null = null;
  if (opts.cwd && (compactOriginalBytes > threshold || hasTargetedLossy || hasOverviewSampleCap)) {
    receipt = writeOffloadYaml({
      cwd: opts.cwd,
      sessionId: opts.sessionId,
      toolName: "eda_netlist_query",
      tag: opts.targeted ? "query" : "overview",
      data: result,
      originalBytes: compactOriginalBytes,
    });
  }

  const pagesArr = asArr(result.schematic_pages);
  const pagesSig = stableHash(pagesArr);
  const includeAutoNets = Boolean(opts.includeAutoNets);

  const totalNets = typeof result.total_nets === "number" ? result.total_nets : undefined;
  const namedNetsTotal = typeof result.named_nets_total === "number" ? result.named_nets_total : undefined;
  const explicitTruncated = result.truncated === true || result.has_more === true;
  const hitLimit =
    (namedNetsTotal !== undefined && namedNetsRaw.length < namedNetsTotal) ||
    (namedNetsRaw.length >= effectiveLimit && (totalNets === undefined || namedNetsRaw.length < totalNets));
  const overviewComplete =
    !explicitTruncated &&
    !hitLimit &&
    (!includeAutoNets || totalNets === undefined || namedNetsRaw.length >= totalNets);

  const prevOverview =
    isOverview && schematicKey ? state.netlistOverviewBySchematic.get(schematicKey) : undefined;
  const canDeltaOverview =
    isOverview &&
    !opts.refresh &&
    Boolean(prevOverview) &&
    prevOverview!.includeAutoNets === includeAutoNets &&
    prevOverview!.limit === effectiveLimit &&
    prevOverview!.resultComplete &&
    overviewComplete;

  const out: Record<string, unknown> = {
    ok: result.ok ?? true,
    ...(result.schematic !== undefined ? { schematic: result.schematic } : {}),
    ...(!canDeltaOverview || prevOverview?.pagesSig !== pagesSig
      ? { schematic_pages: result.schematic_pages }
      : {}),
    ...(result.total_components !== undefined ? { total_components: result.total_components } : {}),
    ...(typeof result.dnp_components === "number" && result.dnp_components > 0
      ? { dnp_components: result.dnp_components }
      : {}),
    ...(result.total_nets !== undefined ? { total_nets: result.total_nets } : {}),
    ...(isOverview && !overviewComplete ? { partial: true } : {}),
  };

  if (isOverview) {
    // Only cap net pin samples to 6 when full raw snapshot was durably persisted to YAML
    const sampleCap = receipt !== null ? 6 : null;
    const formatted = namedNetsRaw.map((n) => formatCompactNamedNet(n, sampleCap));
    const netsByName = new Map<string, HashedEntry>(
      formatted.map((n) => [n.name, { hash: n.hash, compact: n.compact }]),
    );
    const expandedByName = new Map<string, string>(formatted.map((n) => [n.name, n.expanded]));

    if (schematicKey && overviewComplete) {
      capMapSize(state.netlistOverviewBySchematic, 8, schematicKey);
      state.netlistOverviewBySchematic.set(schematicKey, {
        netsByName,
        pagesSig,
        includeAutoNets,
        limit: effectiveLimit,
        resultComplete: overviewComplete,
      });
    }

    out.named_nets_shown = result.named_nets_shown ?? formatted.length;
    if (canDeltaOverview && prevOverview) {
      const added: string[] = [];
      const changed: string[] = [];
      let unchanged = 0;
      for (const [k, entry] of netsByName.entries()) {
        const pv = prevOverview.netsByName.get(k);
        if (pv === undefined) added.push(entry.compact);
        else if (pv.hash !== entry.hash) changed.push(expandedByName.get(k) ?? entry.compact);
        else unchanged += 1;
      }
      const removed: string[] = [];
      for (const k of prevOverview.netsByName.keys()) {
        if (!netsByName.has(k)) removed.push(k);
      }
      out.nets_delta = true;
      if (added.length > 0) out.nets_added = added;
      if (changed.length > 0) out.nets_changed = changed;
      if (removed.length > 0) out.nets_removed = removed;
      out.nets_unchanged_count = unchanged;
    } else {
      out.named_nets_compact = formatted.map((n) => n.compact);
    }
  } else {
    if (compsArr) {
      // Only cap peers / drop datasheet+desc if full raw snapshot was persisted (or no data lost)
      const allowPeerCap = !fullDetail && receipt !== null;
      const keepExtraFields = receipt === null;
      out.components_matched = result.components_matched ?? compsArr.length;
      out.components = compsArr.map((c) => {
        const o = asObj(c);
        if (!o) return c;
        const pins = asArr(o.pins).map((p) => formatCompactNetlistCompPin(p, fullDetail, allowPeerCap).text);
        return {
          ref: o.designator ?? o.ref,
          page: o.page,
          val: o.value || o.part,
          ...(o.part && o.value && o.part !== o.value ? { part: o.part } : {}),
          ...(o.footprint ? { pkg: o.footprint } : {}),
          ...(o.lcsc ? { lcsc: o.lcsc } : {}),
          ...(o.dnp === true ? { dnp: true } : {}),
          ...(keepExtraFields && o.desc ? { desc: o.desc } : {}),
          ...(keepExtraFields && o.datasheet ? { datasheet: o.datasheet } : {}),
          pins,
        };
      });
    }
    if (Array.isArray(result.nets)) {
      out.nets_matched = result.nets_matched ?? result.nets.length;
      out.nets = result.nets;
    }
    if (result.net_relations !== undefined) {
      out.net_relations = result.net_relations;
    }
  }

  if (typeof result.warning === "string" && result.warning) out.warning = result.warning;
  if (!canDeltaOverview && typeof result.dnp_note === "string" && result.dnp_components) {
    out.dnp_note = result.dnp_note;
  }
  if (receipt) out._offloaded = receipt;

  return out;
}

function formatCompactSchPin(pin: unknown): string {
  const o = asObj(pin);
  if (!o) return String(pin ?? "");
  const num = String(o.number ?? o.pin ?? "?");
  const name = typeof o.name === "string" && o.name && o.name !== num ? `(${o.name})` : "";
  const hasXY = typeof o.x === "number" && typeof o.y === "number";
  const rot = typeof o.rotation === "number" ? `,${o.rotation}°` : "";
  const xy = hasXY ? `@(${o.x},${o.y}${rot})` : "";
  const net = typeof o.net === "string" && o.net ? `=${o.net}` : "";
  const nc = o.noConnected === true ? " NC" : "";
  return `${num}${name}${xy}${net}${nc}`;
}

/**
 * Track A · `eda_component_pins` write-time slimmer (Track A exclusive — never clobbered by Track B).
 * Compacts 125 B/pin objects into ~24 B/pin strings (`"1(EH)@(135,595,180°)=GND"`) with zero coordinate loss.
 * For very large queries (>120 pins total) with `cwd`, also archives raw pin JSON (incl. per-pin primitiveId) to `.yaml`.
 */
export function slimComponentPinsResult(
  result: Record<string, unknown>,
  opts?: { cwd?: string; sessionId?: string },
): Record<string, unknown> {
  const comps = asArr(result.components);
  if (comps.length === 0) return result;

  const totalPins = comps.reduce<number>((sum, c) => sum + asArr(asObj(c)?.pins).length, 0);
  let receipt: OffloadReceipt | null = null;
  if (opts?.cwd && totalPins > 120) {
    receipt = writeOffloadYaml({
      cwd: opts.cwd,
      sessionId: opts.sessionId,
      toolName: "eda_component_pins",
      data: result,
      originalBytes: utf8Bytes(compactJson(result)),
    });
  }

  const out: Record<string, unknown> = {
    ok: result.ok ?? true,
    ...(result.page !== undefined ? { page: result.page } : {}),
    ...(result.via !== undefined ? { via: result.via } : {}),
    count: result.count ?? comps.length,
    pins_format: "num(name)@(x,y,rot°)=net[ NC]",
    components: comps.map((c) => {
      const o = asObj(c);
      if (!o) return c;
      const bb = asObj(o.body_bbox);
      const pins = asArr(o.pins).map(formatCompactSchPin);
      return {
        ref: o.designator ?? o.ref,
        ...(o.primitiveId ? { id: o.primitiveId } : {}),
        ...(typeof o.x === "number" && typeof o.y === "number" ? { xy: [o.x, o.y] } : {}),
        ...(typeof o.rotation === "number" && o.rotation !== 0 ? { rot: o.rotation } : {}),
        ...(bb ? { bbox: [bb.minX, bb.minY, bb.maxX, bb.maxY] } : {}),
        pin_count: o.pin_count ?? pins.length,
        pins,
      };
    }),
  };
  if (result.missing !== undefined) out.missing = result.missing;
  if (typeof result.warning === "string" && result.warning) out.warning = result.warning;
  if (receipt) out._offloaded = receipt;
  return out;
}

function formatCompactDrcGroup(group: unknown, includeIds: boolean, maxPerPage: number | null): { text: string; truncated: boolean } {
  const o = asObj(group);
  if (!o) return { text: String(group ?? ""), truncated: false };
  const rule = String(o.rule ?? "UNKNOWN");
  const items = asArr(o.items);
  const count = typeof o.count === "number" ? o.count : items.length;
  if (items.length === 0) return { text: `${rule}(×${count})`, truncated: false };

  const byPage = new Map<string, string[]>();
  for (const item of items) {
    const io = asObj(item);
    if (!io) continue;
    const pg = String(io.page ?? "");
    const label = String(io.name ?? io.message ?? io.detail ?? "?");
    const idTag = includeIds && io.primitiveId ? `#${io.primitiveId}` : "";
    const coordTag =
      typeof io.x === "number" && typeof io.y === "number" ? `@(${io.x},${io.y})` : "";
    const staleTag = io.stale_net_suspected === true ? "[stale_net?]" : "";
    if (!byPage.has(pg)) byPage.set(pg, []);
    byPage.get(pg)!.push(`${label}${idTag}${coordTag}${staleTag}`);
  }

  let truncated = false;
  const parts: string[] = [];
  for (const [pg, names] of byPage.entries()) {
    const slice = maxPerPage !== null && names.length > maxPerPage ? names.slice(0, maxPerPage) : names;
    if (slice.length < names.length) truncated = true;
    const more = slice.length < names.length ? `(+${names.length - slice.length})` : "";
    parts.push(pg ? `[${pg}]${slice.join(",")}${more}` : `${slice.join(",")}${more}`);
  }
  return { text: `${rule}(×${count}): ${parts.join("; ")}`, truncated };
}

function isNonNegativeInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0;
}

function hasExplicitDrcFailure(result: Record<string, unknown>): boolean {
  if (result.ok === false) return true;
  if (result.error !== undefined && result.error !== null && result.error !== "") return true;
  return false;
}

export function isValidDrcResponse(result: Record<string, unknown>): boolean {
  if (hasExplicitDrcFailure(result)) return false;

  // Reject explicit non-array `errors` (e.g. `errors: null`) or `warnings`
  if (result.errors !== undefined && !Array.isArray(result.errors)) return false;
  if (result.warnings !== undefined && !Array.isArray(result.warnings)) return false;

  const hasErrorsArr = Array.isArray(result.errors);
  const hasPassedBool = typeof result.passed === "boolean";
  const hasErrorCount = result.error_count !== undefined;
  const hasWarningCount = result.warning_count !== undefined;

  if (hasErrorCount && !isNonNegativeInt(result.error_count)) return false;
  if (hasWarningCount && !isNonNegativeInt(result.warning_count)) return false;

  // Must carry either an `errors` array or BOTH `passed` + valid `error_count`
  if (!hasErrorsArr && !(hasPassedBool && isNonNegativeInt(result.error_count))) return false;

  const errorsLen = hasErrorsArr ? (result.errors as unknown[]).length : 0;
  const warningsLen = Array.isArray(result.warnings) ? (result.warnings as unknown[]).length : 0;
  const effectiveErrorCount = isNonNegativeInt(result.error_count) ? result.error_count : errorsLen;
  const effectiveWarningCount = isNonNegativeInt(result.warning_count) ? result.warning_count : warningsLen;

  // Reject contradictory counts vs arrays
  if (hasErrorsArr && isNonNegativeInt(result.error_count)) {
    if (errorsLen > 0 && result.error_count === 0) return false;
    if (result.error_count < errorsLen) return false;
  }

  // Reject contradictory passed=true with non-zero errors (or strict warnings)
  if (result.passed === true) {
    if (effectiveErrorCount > 0) return false;
    if (result.strict === true && effectiveWarningCount > 0) return false;
  }

  return true;
}

/**
 * Track A · `eda_drc_check` write-time slimmer.
 * - Preserves explicit execution failures (`ok: false` / `error`) untouched with `drc_execution_failed: true`
 * - Validates strict schema & consistency so malformed/contradictory responses NEVER pass as 0 errors
 * - NEVER truncates DRC `errors`
 * - Only caps warnings at 12/page when backed by a durable `.yaml` snapshot (or caller-provided audit snapshot)
 */
export function slimDrcCheckResult(
  result: Record<string, unknown>,
  opts?: { cwd?: string; sessionId?: string; allowWarningCap?: boolean },
): Record<string, unknown> {
  if (hasExplicitDrcFailure(result)) {
    return {
      ...result,
      ok: false,
      drc_execution_failed: true,
    };
  }

  if (!isValidDrcResponse(result)) {
    return {
      ...result,
      ok: false,
      drc_invalid_response: true,
      error: "DRC 响应字段缺失或自相矛盾，不能视为零错误通过",
    };
  }

  const errors = asArr(result.errors);
  const warnings = asArr(result.warnings);
  const hasManyWarnings = warnings.some((w) => asArr(asObj(w)?.items).length > 12);

  let receipt: OffloadReceipt | null = null;
  let warnCap: number | null = null;
  if (opts?.allowWarningCap === true) {
    warnCap = 12;
  } else if (opts?.allowWarningCap !== false && hasManyWarnings && opts?.cwd) {
    receipt = writeOffloadYaml({
      cwd: opts.cwd,
      sessionId: opts.sessionId,
      toolName: "eda_drc_check",
      data: result,
      originalBytes: utf8Bytes(compactJson(result)),
    });
    if (receipt) warnCap = 12;
  }

  const out: Record<string, unknown> = {
    ok: result.ok ?? true,
    ...(result.status !== undefined ? { status: result.status } : {}),
    ...(result.passed !== undefined ? { passed: result.passed } : {}),
    ...(result.strict !== undefined ? { strict: result.strict } : {}),
    ...(result.summary !== undefined ? { summary: result.summary } : {}),
    error_count: isNonNegativeInt(result.error_count) ? result.error_count : errors.length,
    warning_count: isNonNegativeInt(result.warning_count) ? result.warning_count : warnings.length,
    ...(typeof result.target_page === "string" ? { target_page: result.target_page } : {}),
    ...(typeof result.target_page_passed === "boolean" ? { target_page_passed: result.target_page_passed } : {}),
    ...(isNonNegativeInt(result.target_page_error_count) ? { target_page_error_count: result.target_page_error_count } : {}),
    ...(isNonNegativeInt(result.target_page_warning_count) ? { target_page_warning_count: result.target_page_warning_count } : {}),
    ...(isNonNegativeInt(result.other_pages_error_count) ? { other_pages_error_count: result.other_pages_error_count } : {}),
  };
  const targetErrors = asArr(result.target_page_errors);
  if (targetErrors.length > 0) {
    out.target_page_errors = targetErrors.map((e) => formatCompactDrcGroup(e, true, null).text);
  }
  if (errors.length > 0) {
    out.errors = errors.map((e) => formatCompactDrcGroup(e, true, null).text);
  }
  if (warnings.length > 0) {
    out.warnings = warnings.map((w) => formatCompactDrcGroup(w, false, warnCap).text);
  }
  if (typeof result.stale_net_notice === "string" && result.stale_net_notice) {
    out.stale_net_notice = result.stale_net_notice;
  }
  if (receipt) out._offloaded = receipt;
  return out;
}

const AUDIT_GEOM_ARRAY_KEYS = [
  "out_of_sheet",
  "off_grid",
  "cluster_spacing_issues",
  "component_warnings",
  "orphan_wire_ids",
  "orphan_rect_ids",
  "bridge_wire_warnings",
  "style_warnings",
  "suggested_split_clusters",
] as const;

function slimAuditPage(
  pageItem: unknown,
  prevPageStaticSig: Map<string, string> | undefined,
  nextPageStaticSig: Map<string, string>,
  allowClusterRefCollapse: boolean,
): unknown {
  const po = asObj(pageItem);
  if (!po) return pageItem;
  const pageName = String(po.page_uuid ?? po.page ?? "page");
  const geom = asObj(po.geometry);
  if (!geom) return po;

  const staticSig = stableHash({
    sheet_size: geom.sheet_size,
    drawable_bbox: geom.drawable_bbox,
    title_block_bbox: geom.title_block_bbox,
  });
  nextPageStaticSig.set(pageName, staticSig);
  const sameStatic = prevPageStaticSig?.get(pageName) === staticSig;

  const slimGeom: Record<string, unknown> = {
    sheet_size: geom.sheet_size,
    ...(!sameStatic && geom.drawable_bbox !== undefined ? { drawable_bbox: geom.drawable_bbox } : {}),
    ...(!sameStatic && geom.title_block_bbox !== undefined ? { title_block_bbox: geom.title_block_bbox } : {}),
    ...(geom.occupied_bbox !== undefined ? { occupied_bbox: geom.occupied_bbox } : {}),
    ...(geom.sheet_overflow === true ? { sheet_overflow: true } : {}),
    ...(geom.sheet_overflow === true && geom.suggested_sheet_size ? { suggested_sheet_size: geom.suggested_sheet_size } : {}),
    ...(geom.cluster_count !== undefined ? { cluster_count: geom.cluster_count } : {}),
  };

  const flaggedClusterIds = new Set<string>();
  for (const k of ["out_of_sheet", "off_grid", "cluster_spacing_issues"] as const) {
    for (const issue of asArr(geom[k])) {
      const io = asObj(issue);
      if (typeof io?.id === "string") flaggedClusterIds.add(io.id);
      if (typeof io?.cluster_id === "string") flaggedClusterIds.add(io.cluster_id);
      if (typeof io?.a === "string") flaggedClusterIds.add(io.a);
      if (typeof io?.b === "string") flaggedClusterIds.add(io.b);
    }
  }

  const clusters = asArr(geom.clusters);
  if (clusters.length > 0) {
    slimGeom.clusters = clusters.map((c) => {
      const co = asObj(c);
      if (!co) return c;
      const refs = asArr(co.refs).map(String);
      const id = String(co.id ?? "");
      const keepAllRefs = !allowClusterRefCollapse || refs.length <= 8 || flaggedClusterIds.has(id);
      const compactC: Record<string, unknown> = {};
      for (const [ck, cv] of Object.entries(co)) {
        if (ck === "refs") continue;
        if (cv !== undefined) compactC[ck] = cv;
      }
      if (keepAllRefs) {
        compactC.refs = refs;
      } else {
        compactC.ref_count = refs.length;
        compactC.refs_sample = [...refs.slice(0, 4), "...", ...refs.slice(-2)];
      }
      return compactC;
    });
  }

  for (const k of AUDIT_GEOM_ARRAY_KEYS) {
    const arr = asArr(geom[k]);
    if (arr.length > 0) {
      slimGeom[k] = arr;
    }
  }

  const handled = new Set<string>([
    "sheet_size",
    "drawable_bbox",
    "title_block_bbox",
    "occupied_bbox",
    "sheet_overflow",
    "suggested_sheet_size",
    "cluster_count",
    "clusters",
    ...AUDIT_GEOM_ARRAY_KEYS,
  ]);
  for (const [k, v] of Object.entries(geom)) {
    if (handled.has(k) || v === undefined) continue;
    if (Array.isArray(v) && v.length === 0) continue;
    slimGeom[k] = v;
  }

  return {
    ...po,
    geometry: slimGeom,
  };
}

function slimBlueprintDiff(raw: unknown): unknown {
  const o = asObj(raw);
  if (!o) return raw;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) {
    if (v === undefined) continue;
    if (Array.isArray(v) && v.length === 0) continue;
    out[k] = v;
  }
  return out;
}

/**
 * Track A · `eda_sch_audit` write-time slimmer + per-scope stateful delta.
 * - Computes `drcSig` & `blueprintSig` from FULL RAW untruncated objects via `stableHash` (catches 11th error changes!)
 * - Never drops cluster refs or warning items if YAML offload fails
 */
export function slimSchAuditResult(
  result: Record<string, unknown>,
  state: SchSlimState,
  opts: { cwd: string; sessionId?: string; offloadThresholdBytes?: number },
): Record<string, unknown> {
  const compactOriginalBytes = utf8Bytes(compactJson(result));
  const threshold = opts.offloadThresholdBytes ?? resolveTrackAThresholdBytes(6144);

  const pagesArr = asArr(result.pages);
  const pageIds = pagesArr
    .map((p) => String(asObj(p)?.page_uuid ?? asObj(p)?.page ?? ""))
    .filter(Boolean)
    .sort()
    .join(",");
  const scopeKey = pageIds ? `${String(result.scope ?? "page")}::${pageIds}` : null;

  const hasBigClusters = pagesArr.some((p) =>
    asArr(asObj(asObj(p)?.geometry)?.clusters).some((c) => asArr(asObj(c)?.refs).length > 8),
  );
  const elec = asObj(result.electrical);
  const rawDrcObj = asObj(elec?.drc);
  const hasManyWarnings = asArr(rawDrcObj?.warnings).some((w) => asArr(asObj(w)?.items).length > 12);
  const hasLossyReduction = hasBigClusters || hasManyWarnings;

  let receipt: OffloadReceipt | null = null;
  if (opts.cwd && (compactOriginalBytes > threshold || hasLossyReduction)) {
    receipt = writeOffloadYaml({
      cwd: opts.cwd,
      sessionId: opts.sessionId,
      toolName: "eda_sch_audit",
      tag: String(result.scope ?? "page"),
      data: result,
      originalBytes: compactOriginalBytes,
    });
  }

  const allowLossy = receipt !== null;
  const prev = scopeKey ? state.auditByScope.get(scopeKey) : undefined;
  const nextPageStaticSig = new Map<string, string>();
  const slimPages = pagesArr.map((p) => slimAuditPage(p, prev?.pageStaticSig, nextPageStaticSig, allowLossy));

  let drcSig = "";
  let drcFailed = false;
  let blueprintSig = "";
  let slimElec: Record<string, unknown> | undefined;

  if (elec) {
    slimElec = {};
    if (rawDrcObj) {
      drcSig = stableHash(rawDrcObj);
      const slimDrc = slimDrcCheckResult(rawDrcObj, { allowWarningCap: allowLossy });
      drcFailed =
        slimDrc.ok === false ||
        slimDrc.drc_invalid_response === true ||
        slimDrc.drc_execution_failed === true;
      // Failed or invalid DRC MUST ALWAYS remain visible in full — never collapse to `unchanged: true`!
      if (!drcFailed && prev && !prev.drcFailed && drcSig === prev.drcSig) {
        slimElec.drc = {
          unchanged: true,
          error_count: slimDrc.error_count,
          warning_count: slimDrc.warning_count,
        };
      } else {
        slimElec.drc = slimDrc;
      }
    }

    if (elec.blueprint_diff !== undefined) {
      blueprintSig = stableHash(elec.blueprint_diff);
      const slimBp = slimBlueprintDiff(elec.blueprint_diff);
      if (prev && blueprintSig === prev.blueprintSig) {
        const bpObj = asObj(elec.blueprint_diff);
        slimElec.blueprint_diff = {
          unchanged: true,
          ...(bpObj?.modules_checked !== undefined ? { modules_checked: bpObj.modules_checked } : {}),
        };
      } else {
        slimElec.blueprint_diff = slimBp;
      }
    }

    for (const [k, v] of Object.entries(elec)) {
      if (k === "drc" || k === "blueprint_diff" || v === undefined) continue;
      if (Array.isArray(v) && v.length === 0) continue;
      slimElec[k] = v;
    }
  }

  if (scopeKey) {
    capMapSize(state.auditByScope, 12, scopeKey);
    state.auditByScope.set(scopeKey, {
      drcSig,
      drcFailed,
      blueprintSig,
      pageStaticSig: nextPageStaticSig,
    });
  }

  const out: Record<string, unknown> = {
    ok: result.ok ?? true,
    ...(result.scope !== undefined ? { scope: result.scope } : {}),
    ...(result.pages_audited !== undefined ? { pages_audited: result.pages_audited } : {}),
    ...(result.summary !== undefined ? { summary: result.summary } : {}),
    ...(result.draft_judge !== undefined ? { draft_judge: result.draft_judge } : {}),
    ...(slimPages.length > 0 ? { pages: slimPages } : {}),
    ...(slimElec && Object.keys(slimElec).length > 0 ? { electrical: slimElec } : {}),
  };

  if (typeof result.warning === "string" && result.warning) out.warning = result.warning;
  if (receipt) out._offloaded = receipt;

  return out;
}

function compactPreviewSymbol(sym: unknown): unknown {
  const o = asObj(sym);
  if (!o) return sym;
  const g = asObj(o.geometry);
  if (!g) {
    const copy = { ...o };
    delete copy.eda_device_uuid;
    return copy;
  }
  return {
    ref: o.ref,
    ...(o.lcsc ? { lcsc: o.lcsc } : {}),
    size: g.full_size ?? g.body_size,
    bbox: g.full_bbox ?? g.body_bbox,
    ...(g.pins_by_side !== undefined ? { pins: g.pins_by_side } : {}),
    ...(g.rotate_hint ? { rotate_hint: g.rotate_hint } : {}),
    ...(o.error ? { error: o.error } : {}),
  };
}

/**
 * Track A · `eda_sch_place` write-time slimmer (Track A exclusive — never clobbered by Track B).
 * - For `preview_only=true`: compacts symbol geometry; if >12 symbols, writes full symbol catalog to `.yaml`
 *   and slices inline to 10 ONLY when offload succeeded (otherwise keeps all compact symbols inline).
 * - For actual placement (`preview_only=false`): keeps live `placed` pins & `canvas_occupancy` 100% intact,
 *   tracking preview vs actual placement tips separately.
 */
export function slimSchPlaceResult(
  result: Record<string, unknown>,
  state: SchSlimState,
  opts: { cwd: string; sessionId?: string },
): Record<string, unknown> {
  const pageId = resolvePageIdentity(result);
  const pageKey = pageId.key ?? "default";

  if (result.preview_only === true && Array.isArray(result.symbols)) {
    const alreadySeenPreview = state.seenPreviewTipPages.has(pageKey);
    addBoundedSet(state.seenPreviewTipPages, pageKey);

    const rawSyms = result.symbols;
    const compactSyms = rawSyms.map(compactPreviewSymbol);
    const compactOriginalBytes = utf8Bytes(compactJson(result));

    let receipt: OffloadReceipt | null = null;
    const offloadNeeded = rawSyms.length > 12 || compactOriginalBytes > resolveTrackAThresholdBytes(8192);
    if (offloadNeeded && opts.cwd) {
      receipt = writeOffloadYaml({
        cwd: opts.cwd,
        sessionId: opts.sessionId,
        toolName: "eda_sch_place",
        tag: `preview-${pageId.tag ?? "page"}`,
        data: result,
        originalBytes: compactOriginalBytes,
      });
    }

    const out: Record<string, unknown> = {
      ok: result.ok ?? true,
      preview_only: true,
      page: result.page,
      ...(typeof result.title_block_ready === "boolean" ? { title_block_ready: result.title_block_ready } : {}),
      ...(typeof result.page_state_warning === "string" && result.page_state_warning
        ? { page_state_warning: result.page_state_warning }
        : {}),
      ...(result.canvas !== undefined ? { canvas: result.canvas } : {}),
      ...(result.suggested_start !== undefined ? { suggested_start: result.suggested_start } : {}),
      ...(result.canvas_occupancy !== undefined ? { canvas_occupancy: result.canvas_occupancy } : {}),
      // Prefer the structured Agent-ready `draft_plan` inline (omitting raw float `draft_prior` bloat;
      // full raw prior remains in `details` / offloaded `.yaml`). Fall back to `draft_prior` if `draft_plan` absent.
      ...(result.draft_plan !== undefined
        ? { draft_plan: result.draft_plan }
        : result.draft_prior !== undefined
          ? { draft_prior: result.draft_prior }
          : {}),
      ...(result.draft_prior_warning !== undefined ? { draft_prior_warning: result.draft_prior_warning } : {}),
      ...(Array.isArray(result.errors) && result.errors.length > 0 ? { errors: result.errors } : {}),
      symbols_total: rawSyms.length,
    };

    if (receipt && rawSyms.length > 12) {
      out.symbols = compactSyms.slice(0, 10);
      out.remaining_refs = rawSyms.slice(10).map((s) => String(asObj(s)?.ref ?? "?"));
      out._offloaded = receipt;
    } else {
      out.symbols = compactSyms;
      if (receipt) out._offloaded = receipt;
    }

    if (!alreadySeenPreview && typeof result.tip === "string" && result.tip) {
      out.tip = result.tip;
    }
    return out;
  }

  // Actual placement: keep live `placed`, `adopted_draft_slots`, `canvas_occupancy`, `layout_warnings` 100% intact
  const alreadySeenPlace = state.seenActualPlaceTipPages.has(pageKey);
  addBoundedSet(state.seenActualPlaceTipPages, pageKey);
  const out = { ...result };
  if (alreadySeenPlace) delete out.tip;
  if (out.adopted_draft_slots !== undefined && out.draft_prior !== undefined) {
    delete out.draft_prior;
  }
  return out;
}
