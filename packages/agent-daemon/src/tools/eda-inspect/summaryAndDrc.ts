import type { EdaBridge } from '../../bridge/edaBridge.js';
import {
  computeSheetSafeAreaLive,
  pointOnSegment,
  resolveShortFlagRef,
  roundHalf,
  segmentIntersectsRect,
  type BBox,
  type Point2D,
} from '../edaGeometry.js';
import {
  clearNetlistCache,
  fetchAllSchematicComponents,
  fetchAllSchematicWires,
  formatPinRef,
  getParsedNetlist,
  GROUND_OR_HUGE_RAIL_RE,
  resolvePageLabel,
  resolvePopulateFlags,
  str,
  type ParsedNetlist,
  type ParsedNetPin,
} from './netlist.js';
import {
  captureActivePcbTabSnapshot,
  ensureTargetSchematicPage,
  resolveFirstSchematicPageUuid,
  restorePcbTabSnapshot,
} from './pages.js';

function extractSummaryWireSegments(line: unknown): Array<[Point2D, Point2D]> {
  if (!Array.isArray(line) || line.length === 0) return [];
  const out: Array<[Point2D, Point2D]> = [];
  const pushSeg = (x1: number, y1: number, x2: number, y2: number) => {
    if (!Number.isFinite(x1) || !Number.isFinite(y1) || !Number.isFinite(x2) || !Number.isFinite(y2)) return;
    if (Math.abs(x1 - x2) < 0.01 && Math.abs(y1 - y2) < 0.01) return;
    out.push([
      { x: roundHalf(x1), y: roundHalf(y1) },
      { x: roundHalf(x2), y: roundHalf(y2) },
    ]);
  };
  if (Array.isArray(line[0])) {
    for (const seg of line as unknown[]) {
      if (!Array.isArray(seg) || seg.length < 4) continue;
      if (seg.length === 4) {
        pushSeg(Number(seg[0]), Number(seg[1]), Number(seg[2]), Number(seg[3]));
      } else {
        for (let i = 0; i + 3 < seg.length; i += 2) {
          pushSeg(Number(seg[i]), Number(seg[i + 1]), Number(seg[i + 2]), Number(seg[i + 3]));
        }
      }
    }
    return out;
  }
  const nums = (line as unknown[]).map(Number);
  if (nums.length === 4) {
    pushSeg(nums[0], nums[1], nums[2], nums[3]);
    return out;
  }
  if (nums.length >= 8 && nums.length % 4 === 0) {
    let allTuplesAxisAligned = true;
    for (let i = 0; i < nums.length; i += 4) {
      if (Math.abs(nums[i] - nums[i + 2]) > 0.5 && Math.abs(nums[i + 1] - nums[i + 3]) > 0.5) {
        allTuplesAxisAligned = false;
        break;
      }
    }
    if (allTuplesAxisAligned) {
      for (let i = 0; i < nums.length; i += 4) {
        pushSeg(nums[i], nums[i + 1], nums[i + 2], nums[i + 3]);
      }
      return out;
    }
  }
  for (let i = 0; i + 3 < nums.length; i += 2) {
    pushSeg(nums[i], nums[i + 1], nums[i + 2], nums[i + 3]);
  }
  return out;
}

function pointInBBox(pt: Point2D, box: BBox, tol = 0): boolean {
  return (
    pt.x >= box.minX - tol &&
    pt.x <= box.maxX + tol &&
    pt.y >= box.minY - tol &&
    pt.y <= box.maxY + tol
  );
}

function wireIntersectsBBox(segs: Array<[Point2D, Point2D]>, box: BBox): boolean {
  for (const [a, b] of segs) {
    if (pointInBBox(a, box, 0.5) || pointInBBox(b, box, 0.5) || segmentIntersectsRect(a, b, box)) {
      return true;
    }
  }
  return false;
}

export async function getSchematicPageSummary(
  bridge: EdaBridge,
  options: {
    target_page?: string;
    filter?: string;
    include_coords?: boolean;
    include_wires?: boolean;
    region?: { minX: number; minY: number; maxX: number; maxY: number };
    near_pin?: string;
    near_radius?: number;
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
  const limit = Math.min(Math.max(10, options.limit ?? 120), 300);

  // Resolve optional spatial filter (`region` and/or `near_pin` ± `near_radius`)
  let effectiveRegion: BBox | null = null;
  if (
    options.region &&
    Number.isFinite(options.region.minX) &&
    Number.isFinite(options.region.minY) &&
    Number.isFinite(options.region.maxX) &&
    Number.isFinite(options.region.maxY)
  ) {
    effectiveRegion = {
      minX: roundHalf(Math.min(options.region.minX, options.region.maxX)),
      minY: roundHalf(Math.min(options.region.minY, options.region.maxY)),
      maxX: roundHalf(Math.max(options.region.minX, options.region.maxX)),
      maxY: roundHalf(Math.max(options.region.minY, options.region.maxY)),
    };
  }

  const resolvedPins: Array<{
    ref: string;
    pin: string;
    name?: string;
    x: number;
    y: number;
    primitiveId: string;
  }> = [];
  const nearPinCompPidSet = new Set<string>();
  let spatialWarning: string | undefined;

  const rawNearPin = (options.near_pin ?? '').trim();
  if (rawNearPin) {
    const tokens = rawNearPin
      .split(/[,;\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const wantedByDes = new Map<string, string[]>();
    for (const tok of tokens) {
      const m = tok.match(/^([^.:\s]+)[.:](.+)$/);
      if (!m) continue;
      const des = m[1].trim().toUpperCase();
      const pinKey = m[2].trim().toUpperCase();
      const arr = wantedByDes.get(des) ?? [];
      if (!arr.includes(pinKey)) arr.push(pinKey);
      wantedByDes.set(des, arr);
    }

    if (wantedByDes.size > 0) {
      const targetParts = rawComps.filter(
        (c) =>
          str(c.componentType) === 'part' &&
          Boolean(str(c.primitiveId)) &&
          wantedByDes.has(str(c.designator).toUpperCase()),
      );
      const pinResults = await Promise.allSettled(
        targetParts.map(async (c) => {
          const pid = str(c.primitiveId);
          const des = str(c.designator).toUpperCase();
          const pinsRaw = (await bridge.callEda(
            'sch_PrimitiveComponent.getAllPinsByPrimitiveId',
            [pid],
            6000,
          )) as Array<Record<string, unknown>> | undefined;
          return { pid, des, pins: Array.isArray(pinsRaw) ? pinsRaw : [] };
        }),
      );
      const allPartPinsByDes = new Map<
        string,
        Array<{ pid: string; pinNum: string; pinName: string; x: number; y: number }>
      >();
      for (const pr of pinResults) {
        if (pr.status !== 'fulfilled') continue;
        const { pid, des, pins } = pr.value;
        const bucket = allPartPinsByDes.get(des) ?? [];
        for (const p of pins) {
          const px = Number(p.x);
          const py = Number(p.y);
          if (!Number.isFinite(px) || !Number.isFinite(py)) continue;
          const pinNum = str(p.pinNumber || p.number);
          const pinName = str(p.pinName || p.name);
          bucket.push({ pid, pinNum, pinName, x: roundHalf(px), y: roundHalf(py) });
        }
        allPartPinsByDes.set(des, bucket);
      }

      for (const [des, pinKeys] of wantedByDes.entries()) {
        const bucket = allPartPinsByDes.get(des) ?? [];
        for (const pk of pinKeys) {
          let hits = bucket.filter(
            (p) => p.pinNum.toUpperCase() === pk || p.pinName.toUpperCase() === pk,
          );
          if (hits.length === 0) {
            hits = bucket.filter((p) => p.pinName.toUpperCase().includes(pk));
          }
          for (const h of hits) {
            nearPinCompPidSet.add(h.pid);
            resolvedPins.push({
              ref: des,
              pin: h.pinNum || h.pinName,
              ...(h.pinName && h.pinName !== h.pinNum ? { name: h.pinName } : {}),
              x: h.x,
              y: h.y,
              primitiveId: h.pid,
            });
          }
        }
      }
    }

    if (resolvedPins.length > 0) {
      const radius = Math.min(500, Math.max(10, Number(options.near_radius ?? 80) || 80));
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const rp of resolvedPins) {
        if (rp.x - radius < minX) minX = rp.x - radius;
        if (rp.y - radius < minY) minY = rp.y - radius;
        if (rp.x + radius > maxX) maxX = rp.x + radius;
        if (rp.y + radius > maxY) maxY = rp.y + radius;
      }
      const pinBox: BBox = {
        minX: roundHalf(minX),
        minY: roundHalf(minY),
        maxX: roundHalf(maxX),
        maxY: roundHalf(maxY),
      };
      effectiveRegion = effectiveRegion
        ? {
            minX: Math.min(effectiveRegion.minX, pinBox.minX),
            minY: Math.min(effectiveRegion.minY, pinBox.minY),
            maxX: Math.max(effectiveRegion.maxX, pinBox.maxX),
            maxY: Math.max(effectiveRegion.maxY, pinBox.maxY),
          }
        : pinBox;
    } else {
      spatialWarning = `near_pin "${rawNearPin}" 未在当前页找到匹配引脚（请确认位号与引脚号/引脚名，如 "U1.AC10"），已回退常规摘要。`;
    }
  }

  const includeCoords = options.include_coords === true || Boolean(effectiveRegion);
  const includeWires = effectiveRegion ? options.include_wires !== false : options.include_wires === true;

  const parts: Array<Record<string, unknown>> = [];
  let partsOnPageTotal = 0;
  const pageDesignatorLabels = new Map<string, string>();
  const dnpParts: string[] = [];
  const shortFlags: Array<{ ref?: string; primitiveId: string; x?: number; y?: number; rotation?: number }> = [];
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
      partsOnPageTotal++;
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
      const pid = str(c.primitiveId);
      if (effectiveRegion) {
        const inRegion =
          nearPinCompPidSet.has(pid) ||
          (px !== undefined && py !== undefined && pointInBBox({ x: px, y: py }, effectiveRegion, 80));
        if (!inRegion) continue;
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
        primitiveId: pid,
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
        const fx = Number(c.x);
        const fy = Number(c.y);
        if (effectiveRegion && (!Number.isFinite(fx) || !Number.isFinite(fy) || !pointInBBox({ x: fx, y: fy }, effectiveRegion, 10))) {
          continue;
        }
        let entry = netflagMap.get(net);
        if (!entry) {
          entry = { count: 0, instances: [] };
          netflagMap.set(net, entry);
        }
        entry.count++;
        if (includeCoords && entry.instances.length < 40) {
          entry.instances.push({
            primitiveId: str(c.primitiveId),
            x: fx,
            y: fy,
            rotation: Number(c.rotation ?? 0),
          });
        }
      }
    } else if (type === 'netport') {
      const net = str(c.net) || str(c.name);
      if (!net) continue;
      if (filterLower && !net.toLowerCase().includes(filterLower)) continue;
      const px2 = Number(c.x);
      const py2 = Number(c.y);
      if (effectiveRegion && (!Number.isFinite(px2) || !Number.isFinite(py2) || !pointInBBox({ x: px2, y: py2 }, effectiveRegion, 10))) {
        continue;
      }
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
        ...(includeCoords ? { x: px2, y: py2, rotation: Number(c.rotation ?? 0) } : {}),
      });
    } else if (type === 'short_symbol') {
      const pid = str(c.primitiveId);
      const sx = Number(c.x);
      const sy = Number(c.y);
      if (effectiveRegion && (!Number.isFinite(sx) || !Number.isFinite(sy) || !pointInBBox({ x: sx, y: sy }, effectiveRegion, 10))) {
        continue;
      }
      const ref = resolveShortFlagRef(pid);
      shortFlags.push({
        ...(ref ? { ref } : {}),
        primitiveId: pid,
        ...(includeCoords ? { x: sx, y: sy, rotation: Number(c.rotation ?? 0) } : {}),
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

  const MAX_SUMMARY_WIRES = 2000;
  let wiresMatchedCount: number | undefined;
  let wiresSummary:
    | Array<{ primitiveId: string; net?: string; line: unknown }>
    | undefined;

  if (includeWires) {
    const parsedWires = (rawWires as Array<Record<string, unknown>>)
      .map((w) => {
        const pid = str(w.primitiveId || w.id);
        const net = str(w.net);
        return {
          primitiveId: pid,
          net,
          line: w.line,
          segs: extractSummaryWireSegments(w.line),
        };
      })
      .filter((w) => Boolean(w.primitiveId));

    const wireTouchesPt = (segs: Array<[Point2D, Point2D]>, pt: Point2D, tol = 1.5) =>
      segs.some(([a, b]) => pointOnSegment(pt, a, b, tol));

    let matchedWires = parsedWires;

    if (filterLower) {
      // Match wires by explicit `wire.net` / `primitiveId` AND also propagate from matching
      // `netflag`/`netport` coordinates (EasyEDA Pro leaves `wire.net === ""` on flag-driven power trunks!).
      const seedIds = new Set<string>();
      for (const w of parsedWires) {
        if (`${w.primitiveId} ${w.net}`.toLowerCase().includes(filterLower)) {
          seedIds.add(w.primitiveId);
        }
      }
      const flagPortAnchorPts: Point2D[] = [];
      const matchingFlagPorts = rawComps.filter((c) => {
        const t = str(c.componentType).toLowerCase();
        if (t !== 'netflag' && t !== 'netport') return false;
        const net = (str(c.net) || str(c.name)).toLowerCase();
        return Boolean(net && net.includes(filterLower));
      });
      for (const fp of matchingFlagPorts) {
        const fx = Number(fp.x);
        const fy = Number(fp.y);
        if (Number.isFinite(fx) && Number.isFinite(fy)) {
          flagPortAnchorPts.push({ x: roundHalf(fx), y: roundHalf(fy) });
        }
      }
      // For up to 30 matching NetPorts, also query actual pin tips (NetPort origin can differ from wire tip)
      const matchingPorts = matchingFlagPorts
        .filter((c) => str(c.componentType).toLowerCase() === 'netport' && Boolean(str(c.primitiveId)))
        .slice(0, 30);
      if (matchingPorts.length > 0) {
        const portPinRes = await Promise.allSettled(
          matchingPorts.map((c) =>
            bridge.callEda('sch_PrimitiveComponent.getAllPinsByPrimitiveId', [str(c.primitiveId)], 4000),
          ),
        );
        for (const r of portPinRes) {
          if (r.status !== 'fulfilled' || !Array.isArray(r.value)) continue;
          for (const p of r.value as Array<Record<string, unknown>>) {
            const px = Number(p.x);
            const py = Number(p.y);
            if (Number.isFinite(px) && Number.isFinite(py)) {
              flagPortAnchorPts.push({ x: roundHalf(px), y: roundHalf(py) });
            }
          }
        }
      }
      if (flagPortAnchorPts.length > 0) {
        for (const w of parsedWires) {
          if (seedIds.has(w.primitiveId)) continue;
          if (flagPortAnchorPts.some((pt) => wireTouchesPt(w.segs, pt))) {
            seedIds.add(w.primitiveId);
          }
        }
        // Connected-component propagation along touching wire endpoints & T-junctions (both directions!)
        let changed = true;
        while (changed) {
          changed = false;
          const frontierPts: Point2D[] = [];
          const frontierSegs: Array<[Point2D, Point2D]> = [];
          for (const w of parsedWires) {
            if (!seedIds.has(w.primitiveId)) continue;
            for (const [a, b] of w.segs) {
              frontierPts.push(a, b);
              frontierSegs.push([a, b]);
            }
          }
          if (frontierSegs.length === 0) break;
          for (const w of parsedWires) {
            if (seedIds.has(w.primitiveId)) continue;
            const touched =
              frontierPts.some((pt) => wireTouchesPt(w.segs, pt)) ||
              w.segs.some(
                ([a, b]) => wireTouchesPt(frontierSegs, a) || wireTouchesPt(frontierSegs, b),
              );
            if (touched) {
              seedIds.add(w.primitiveId);
              changed = true;
            }
          }
        }
      }
      matchedWires = matchedWires.filter((w) => seedIds.has(w.primitiveId));
    }

    if (effectiveRegion) {
      matchedWires = matchedWires.filter((w) => wireIntersectsBBox(w.segs, effectiveRegion!));
    }

    if (filterLower || effectiveRegion) {
      wiresMatchedCount = matchedWires.length;
    }
    wiresSummary = matchedWires.slice(0, MAX_SUMMARY_WIRES).map((w) => ({
      primitiveId: w.primitiveId,
      ...(w.net ? { net: w.net } : {}),
      line: w.line,
    }));
  }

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
      parts_total: partsOnPageTotal,
      ...(filterLower || effectiveRegion ? { parts_matched: parts.length } : {}),
      parts_returned: Math.min(parts.length, limit),
      dnp_parts_on_page: dnpParts.length,
      netflags_unique: netflagMap.size,
      netports_unique: netports.length,
      ...(shortFlags.length > 0 ? { short_flags: shortFlags.length } : {}),
      wires: rawWires.length,
      ...(wiresMatchedCount !== undefined ? { wires_matched: wiresMatchedCount } : {}),
      ...(wiresSummary ? { wires_returned: wiresSummary.length } : {}),
      texts: texts.length,
      rects: rects.length,
    },
    ...(effectiveRegion ? { region: effectiveRegion } : {}),
    ...(resolvedPins.length > 0 ? { resolved_pins: resolvedPins } : {}),
    ...(spatialWarning ? { warning: spatialWarning } : {}),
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
    ...(shortFlags.length > 0
      ? {
          short_flags: shortFlags,
          short_flags_note:
            'short_flags 为嘉立创原生零 BOM 短接标志（short_symbol，不进入 BOM/PCB，实时网表将其两端别名合并为同一主网名属正常行为）。',
        }
      : {}),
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
