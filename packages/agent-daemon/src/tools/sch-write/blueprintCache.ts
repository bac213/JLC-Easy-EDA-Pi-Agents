import {
  normalizeRotation90,
  type PlacedObstacle,
  type Point2D,
  roundHalf,
  type SheetSafeArea,
  type SymbolGeometry,
} from '../edaGeometry.js';
import type {
  DraftCompiledBlueprint,
  DraftJudgeComponentInput,
  DraftJudgeFlagPortInput,
  DraftJudgePageInput,
  DraftPlannedSlot,
  LiveDraftJudgeFeedback,
  NormalizedDraftNet,
} from '../schNeuralAdvisor.js';
import {
  extractRawWireSegments,
  type PinLocation,
  type PlaceComponentInput,
  type ResolvedDeviceInfo,
  str,
} from './geometryAndDevices.js';

// ---------------------------------------------------------------------------
// Page-scoped Draft+Draft-Judge Blueprint Cache (bridges preview_only -> place -> connect)
// ---------------------------------------------------------------------------

export interface CachedPageDraftBlueprint {
  blueprint: DraftCompiledBlueprint;
  normalizedNets: NormalizedDraftNet[];
  slotByRef: Map<string, DraftPlannedSlot>;
  deviceByRef?: Map<string, ResolvedDeviceInfo>;
  geomByRef?: Map<string, SymbolGeometry>;
  specByRef?: Map<string, PlaceComponentInput>;
  safeArea?: SheetSafeArea;
  pageName?: string;
  pageUuid?: string;
  createdAt: number;
}

const MAX_CACHED_DRAFT_PAGES = 16;
const draftBlueprintCache = new Map<string, CachedPageDraftBlueprint>();

export function resolveDraftPageCacheKey(pageCheck: { pageUuid?: string; pageName?: string }, targetPage?: string): string {
  const k = (pageCheck.pageUuid || pageCheck.pageName || targetPage || 'default').trim().toLowerCase();
  return k || 'default';
}

export function storeCachedDraftBlueprint(
  key: string,
  blueprint: DraftCompiledBlueprint,
  normalizedNets: NormalizedDraftNet[],
  extras?: {
    deviceByRef?: Map<string, ResolvedDeviceInfo>;
    geomByRef?: Map<string, SymbolGeometry>;
    specByRef?: Map<string, PlaceComponentInput>;
    safeArea?: SheetSafeArea;
    pageName?: string;
    pageUuid?: string;
    aliasKeys?: string[];
  },
): void {
  if (draftBlueprintCache.size >= MAX_CACHED_DRAFT_PAGES && !draftBlueprintCache.has(key)) {
    const oldestKey = draftBlueprintCache.keys().next().value;
    if (oldestKey !== undefined) draftBlueprintCache.delete(oldestKey);
  }
  const slotByRef = new Map(blueprint.suggested_slots.map((s) => [s.ref.toUpperCase(), s]));
  const entry: CachedPageDraftBlueprint = {
    blueprint,
    normalizedNets,
    slotByRef,
    deviceByRef: extras?.deviceByRef,
    geomByRef: extras?.geomByRef,
    specByRef: extras?.specByRef,
    safeArea: extras?.safeArea,
    pageName: extras?.pageName,
    pageUuid: extras?.pageUuid,
    createdAt: Date.now(),
  };
  draftBlueprintCache.set(key, entry);
  for (const ak of extras?.aliasKeys ?? []) {
    const norm = ak.trim().toLowerCase();
    if (norm && norm !== key) draftBlueprintCache.set(norm, entry);
  }
}

export function getCachedDraftBlueprint(pageKey: string): CachedPageDraftBlueprint | undefined {
  const norm = pageKey.trim().toLowerCase() || 'default';
  const exact = draftBlueprintCache.get(norm);
  if (exact) return exact;
  for (const entry of draftBlueprintCache.values()) {
    if (entry.pageName?.trim().toLowerCase() === norm || entry.pageUuid?.trim().toLowerCase() === norm) {
      return entry;
    }
  }
  return undefined;
}

export function clearDraftBlueprintCache(): void {
  draftBlueprintCache.clear();
}

/**
 * Build a lightweight `DraftJudgePageInput` directly from live canvas obstacles/pins + wires + netflags/netports
 * without invoking slow `sch_Netlist.getNetlist` RPCs.
 */
export function buildLiveDraftJudgePageInput(
  obstacles: readonly PlacedObstacle[],
  allPins: readonly PinLocation[],
  rawComps: readonly Record<string, unknown>[],
  rawWires: readonly Record<string, unknown>[],
): DraftJudgePageInput {
  const rawByPid = new Map<string, Record<string, unknown>>();
  for (const rc of rawComps) {
    const pid = str(rc.primitiveId);
    if (pid) rawByPid.set(pid, rc);
  }

  const pinsByPid = new Map<string, PinLocation[]>();
  const pinsByRef = new Map<string, PinLocation[]>();
  for (const p of allPins) {
    if (p.primitiveId) {
      const arr = pinsByPid.get(p.primitiveId) ?? [];
      arr.push(p);
      pinsByPid.set(p.primitiveId, arr);
    }
    const rKey = p.designator.toUpperCase();
    if (rKey) {
      const arr = pinsByRef.get(rKey) ?? [];
      arr.push(p);
      pinsByRef.set(rKey, arr);
    }
  }

  const components: DraftJudgeComponentInput[] = obstacles.map((ob) => {
    const rc = rawByPid.get(ob.primitiveId);
    const compSub =
      rc?.component && typeof rc.component === 'object'
        ? (rc.component as Record<string, unknown>)
        : undefined;
    const rawPins = pinsByPid.get(ob.primitiveId) ?? pinsByRef.get(ob.ref.toUpperCase()) ?? [];
    return {
      ref: ob.ref,
      value: str(rc?.value) || str(compSub?.name) || str(rc?.name),
      libId: str(compSub?.name) || str(rc?.name),
      x: ob.x,
      y: ob.y,
      bodyBBox: ob.bodyBBox,
      fullBBox: ob.fullBBox,
      pins: rawPins.map((p) => ({
        designator: ob.ref,
        pinNumber: p.pinNumber,
        pinName: p.pinName,
        x: p.x,
        y: p.y,
        rotation: p.rotation,
      })),
    };
  });

  const wires: Array<{ net?: string; segments: Array<[Point2D, Point2D]> }> = [];
  for (const rw of rawWires) {
    const segs = extractRawWireSegments(rw.line);
    if (segs.length > 0) {
      wires.push({ ...(str(rw.net) ? { net: str(rw.net) } : {}), segments: segs });
    }
  }

  const flagsAndPorts: DraftJudgeFlagPortInput[] = [];
  for (const rc of rawComps) {
    const ct = str(rc.componentType).toLowerCase();
    if (ct !== 'netflag' && ct !== 'netport') continue;
    const compSub =
      rc.component && typeof rc.component === 'object'
        ? (rc.component as Record<string, unknown>)
        : undefined;
    const net = str(rc.net) || str(rc.name) || str(compSub?.name);
    const fx = roundHalf(Number(rc.x ?? 0));
    const fy = roundHalf(Number(rc.y ?? 0));
    const rot = normalizeRotation90(Number(rc.rotation ?? 0));
    const halfW = Math.max(15, Math.min(70, (net.length || 3) * 4));
    flagsAndPorts.push({
      kind: ct === 'netflag' ? 'netflag' : 'netport',
      net,
      x: fx,
      y: fy,
      rotation: rot,
      componentName: str(compSub?.name) || str(rc.name),
      textBBox: { minX: fx - halfW, minY: fy - 10, maxX: fx + halfW, maxY: fy + 10 },
    });
  }

  return { components, wires, flagsAndPorts };
}

export function formatCompactLiveJudgePayload(fb: LiveDraftJudgeFeedback): Record<string, unknown> {
  if (fb.status === 'clean' && fb.alerts.length === 0 && !(fb.wiring_advisories?.length)) {
    return {
      readability_index: fb.readability_index,
      status: 'clean',
    };
  }
  return {
    readability_index: fb.readability_index,
    status: fb.status,
    ...(fb.alerts.length > 0 ? { alerts: fb.alerts } : {}),
    ...(fb.wiring_advisories && fb.wiring_advisories.length > 0
      ? { wiring_advisories: fb.wiring_advisories }
      : {}),
  };
}
