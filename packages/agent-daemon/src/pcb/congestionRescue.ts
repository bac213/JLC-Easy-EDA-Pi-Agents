import type {
  CongestionHeatmapV2Output,
  CopperVerificationV1Output,
  Route3DUnresolvedOutput,
  RouteHint3DInput,
} from './rustCoreBridge.js';

export interface BoxNm {
  minXNm: number;
  minYNm: number;
  maxXNm: number;
  maxYNm: number;
}

export interface CongestionHotspot {
  layer: number;
  boundsNm: BoxNm;
  peakHistory: number;
  totalHistory: number;
  peakOverflow: number;
  totalOverflow: number;
  cellCount: number;
  centroidNm: { xNm: number; yNm: number };
}

export interface RescuePartSummary {
  ref: string;
  layer: number;
  boundsNm: BoxNm;
  moveable: boolean;
  isAnchor?: boolean;
}

export interface PartNudgeProposal {
  ref: string;
  dxNm: number;
  dyNm: number;
  reason: string;
  hotspotLayer: number;
  hotspotPeakHistory: number;
}

export type PlacementRescueState =
  | 'verified_clean'
  | 'retry_guide_only'
  | 'suggest_part_nudge'
  | 'escalate_floorplan'
  | 'unroutable_hard_pin'
  | 'deferred_insufficient_evidence';

export interface PlacementRescueDecision {
  state: PlacementRescueState;
  unresolvedCount: number;
  totalConnections: number;
  hotspots: CongestionHotspot[];
  nudgeProposals: PartNudgeProposal[];
  guideActions: string[];
  reason: string;
}

export interface GlobalGuideEntry {
  guideId?: string;
  stageIndex?: number;
  net: string;
  layer: number;
  kind: 'corridor' | 'keepout' | 'prefer_via';
  boundsNm?: BoxNm;
  pointNm?: { xNm: number; yNm: number };
  note?: string;
}

export interface GlobalGuideDeltaV1 {
  schema: 'delta_v1';
  removedKeys: string[];
  upserted: Array<{ key: string; entry: GlobalGuideEntry }>;
  unchangedCount: number;
}

function boxesOverlapExpanded(a: BoxNm, b: BoxNm, marginNm: number): boolean {
  return !(
    a.maxXNm + marginNm < b.minXNm ||
    b.maxXNm + marginNm < a.minXNm ||
    a.maxYNm + marginNm < b.minYNm ||
    b.maxYNm + marginNm < a.minYNm
  );
}

/**
 * Cluster sparse RLE `congestion/v2` runs into compact per-layer physical hotspot boxes.
 * Deterministic ordering: peakHistory DESC, totalHistory DESC, layer ASC, minXNm ASC.
 */
export function extractCongestionHotspots(
  hm: CongestionHeatmapV2Output,
  opts?: { mergeMarginCells?: number; maxHotspots?: number; contentionOnly?: boolean },
): CongestionHotspot[] {
  const mergeMarginNm = Math.max(1, opts?.mergeMarginCells ?? 2) * Math.max(1, hm.pitchNm);
  const maxHotspots = Math.max(1, opts?.maxHotspots ?? 8);
  const contentionOnly = opts?.contentionOnly ?? false;

  interface MutableCluster {
    layer: number;
    minXNm: number;
    minYNm: number;
    maxXNm: number;
    maxYNm: number;
    peakHistory: number;
    totalHistory: number;
    peakOverflow: number;
    totalOverflow: number;
    cellCount: number;
    sumWeight: number;
    sumWeightedX: number;
    sumWeightedY: number;
  }

  const clusters: MutableCluster[] = [];

  for (const run of hm.runs) {
    if (run.len <= 0 || (run.history <= 0 && run.overflow <= 0)) continue;
    if (contentionOnly && run.overflow <= 0) continue;
    const layer = hm.layers[run.z] ?? (run.z + 1);
    const x0Nm = hm.originXNm + run.x0 * hm.pitchNm;
    const x1Nm = hm.originXNm + (run.x0 + run.len) * hm.pitchNm;
    const y0Nm = hm.originYNm + run.y * hm.pitchNm;
    const y1Nm = y0Nm + hm.pitchNm;
    const runBox: BoxNm = { minXNm: x0Nm, minYNm: y0Nm, maxXNm: x1Nm, maxYNm: y1Nm };
    const weight = Math.max(1, run.history + run.overflow * 4) * run.len;
    const cx = (x0Nm + x1Nm) * 0.5;
    const cy = (y0Nm + y1Nm) * 0.5;

    let mergedIdx = -1;
    for (let i = 0; i < clusters.length; i++) {
      const c = clusters[i];
      if (c.layer !== layer) continue;
      if (
        boxesOverlapExpanded(
          { minXNm: c.minXNm, minYNm: c.minYNm, maxXNm: c.maxXNm, maxYNm: c.maxYNm },
          runBox,
          mergeMarginNm,
        )
      ) {
        mergedIdx = i;
        break;
      }
    }

    if (mergedIdx >= 0) {
      const c = clusters[mergedIdx];
      c.minXNm = Math.min(c.minXNm, x0Nm);
      c.minYNm = Math.min(c.minYNm, y0Nm);
      c.maxXNm = Math.max(c.maxXNm, x1Nm);
      c.maxYNm = Math.max(c.maxYNm, y1Nm);
      c.peakHistory = Math.max(c.peakHistory, run.history);
      c.totalHistory += run.history * run.len;
      c.peakOverflow = Math.max(c.peakOverflow, run.overflow);
      c.totalOverflow += run.overflow * run.len;
      c.cellCount += run.len;
      c.sumWeight += weight;
      c.sumWeightedX += cx * weight;
      c.sumWeightedY += cy * weight;
    } else {
      clusters.push({
        layer,
        minXNm: x0Nm,
        minYNm: y0Nm,
        maxXNm: x1Nm,
        maxYNm: y1Nm,
        peakHistory: run.history,
        totalHistory: run.history * run.len,
        peakOverflow: run.overflow,
        totalOverflow: run.overflow * run.len,
        cellCount: run.len,
        sumWeight: weight,
        sumWeightedX: cx * weight,
        sumWeightedY: cy * weight,
      });
    }
  }

  // Second pass: transitively merge overlapping clusters on the same layer
  let mergedAny = true;
  while (mergedAny) {
    mergedAny = false;
    outer: for (let i = 0; i < clusters.length; i++) {
      for (let j = i + 1; j < clusters.length; j++) {
        const a = clusters[i];
        const b = clusters[j];
        if (a.layer !== b.layer) continue;
        if (
          boxesOverlapExpanded(
            { minXNm: a.minXNm, minYNm: a.minYNm, maxXNm: a.maxXNm, maxYNm: a.maxYNm },
            { minXNm: b.minXNm, minYNm: b.minYNm, maxXNm: b.maxXNm, maxYNm: b.maxYNm },
            mergeMarginNm,
          )
        ) {
          a.minXNm = Math.min(a.minXNm, b.minXNm);
          a.minYNm = Math.min(a.minYNm, b.minYNm);
          a.maxXNm = Math.max(a.maxXNm, b.maxXNm);
          a.maxYNm = Math.max(a.maxYNm, b.maxYNm);
          a.peakHistory = Math.max(a.peakHistory, b.peakHistory);
          a.totalHistory += b.totalHistory;
          a.peakOverflow = Math.max(a.peakOverflow, b.peakOverflow);
          a.totalOverflow += b.totalOverflow;
          a.cellCount += b.cellCount;
          a.sumWeight += b.sumWeight;
          a.sumWeightedX += b.sumWeightedX;
          a.sumWeightedY += b.sumWeightedY;
          clusters.splice(j, 1);
          mergedAny = true;
          break outer;
        }
      }
    }
  }

  return clusters
    .map((c): CongestionHotspot => {
      const fallbackX = Math.round((c.minXNm + c.maxXNm) * 0.5);
      const fallbackY = Math.round((c.minYNm + c.maxYNm) * 0.5);
      const xNm =
        c.sumWeight > 0 && Number.isFinite(c.sumWeightedX / c.sumWeight)
          ? Math.min(c.maxXNm, Math.max(c.minXNm, Math.round(c.sumWeightedX / c.sumWeight)))
          : fallbackX;
      const yNm =
        c.sumWeight > 0 && Number.isFinite(c.sumWeightedY / c.sumWeight)
          ? Math.min(c.maxYNm, Math.max(c.minYNm, Math.round(c.sumWeightedY / c.sumWeight)))
          : fallbackY;
      return {
        layer: c.layer,
        boundsNm: {
          minXNm: c.minXNm,
          minYNm: c.minYNm,
          maxXNm: c.maxXNm,
          maxYNm: c.maxYNm,
        },
        peakHistory: c.peakHistory,
        totalHistory: c.totalHistory,
        peakOverflow: c.peakOverflow,
        totalOverflow: c.totalOverflow,
        cellCount: c.cellCount,
        centroidNm: { xNm, yNm },
      };
    })
    .sort(
      (a, b) =>
        b.peakOverflow - a.peakOverflow ||
        b.peakHistory - a.peakHistory ||
        b.totalHistory - a.totalHistory ||
        a.layer - b.layer ||
        a.boundsNm.minXNm - b.boundsNm.minXNm,
    )
    .slice(0, maxHotspots);
}

/**
 * Paper 8 §4.3 6-State Placement Rescue Evidence Gate.
 * Strictly requires physical congestion/failure evidence before allowing Stage 3 part moves.
 */
export function evaluatePlacementRescueGate(input: {
  totalConnections: number;
  unresolved: readonly Route3DUnresolvedOutput[];
  congestionV2?: CongestionHeatmapV2Output;
  parts: readonly RescuePartSummary[];
  /** Independent post-polish Rust verification frame (`VERIFY_V1`). */
  verification?: CopperVerificationV1Output;
  /** Exact 2x-nm post-polish physical conflict count (must be 0 to certify `verified_clean`). */
  finalConflictCount?: number;
  /** When true, only hotspots built strictly from `overflow > 0` contention runs can authorize component nudges. */
  requireOverflowForNudge?: boolean;
  nudgeStepNm?: number;
  proximityMarginNm?: number;
}): PlacementRescueDecision {
  const { totalConnections, unresolved, congestionV2, parts, verification, finalConflictCount, requireOverflowForNudge } = input;
  const nudgeStepNm = Math.max(250_000, input.nudgeStepNm ?? 500_000);
  const proximityMarginNm = Math.max(200_000, input.proximityMarginNm ?? 600_000);
  const hotspots = congestionV2 ? extractCongestionHotspots(congestionV2) : [];

  // Guard against malformed / negative / NaN conflict counts (Codex Round 2 §1.2)
  if (
    finalConflictCount !== undefined &&
    (!Number.isSafeInteger(finalConflictCount) || finalConflictCount < 0)
  ) {
    return {
      state: 'deferred_insufficient_evidence',
      unresolvedCount: unresolved.length,
      totalConnections,
      hotspots,
      nudgeProposals: [],
      guideActions: ['Reject invalid finalConflictCount (must be non-negative safe integer) and re-run VERIFY_V1.'],
      reason: `Invalid finalConflictCount (${String(finalConflictCount)}); fail-closed to deferred_insufficient_evidence.`,
    };
  }

  const effectiveConflictCount =
    verification && verification.conflicts !== null
      ? verification.conflicts
      : verification && verification.conflictsLowerBound > 0
        ? verification.conflictsLowerBound
        : finalConflictCount;

  if (typeof effectiveConflictCount === 'number' && effectiveConflictCount > 0) {
    return {
      state: 'retry_guide_only',
      unresolvedCount: unresolved.length,
      totalConnections,
      hotspots,
      nudgeProposals: [],
      guideActions: [
        `Post-polish exact 2x-nm verifier detected ${effectiveConflictCount} physical conflict(s); refuse verified_clean and reroute conflicting corridor.`,
      ],
      reason: `Cannot declare verified_clean: ${effectiveConflictCount} physical clearance conflict(s) remain in final copper.`,
    };
  }

  if (unresolved.length === 0) {
    if (
      verification &&
      (!verification.complete ||
        verification.conflicts !== 0 ||
        !verification.spacingPass ||
        verification.expectedEdges !== totalConnections ||
        verification.connectedEdges !== totalConnections)
    ) {
      return {
        state: 'deferred_insufficient_evidence',
        unresolvedCount: 0,
        totalConnections,
        hotspots,
        nudgeProposals: [],
        guideActions: ['Complete full post-polish VERIFY_V1 scan matching requested edge scope before certifying clean copper.'],
        reason: `VERIFY_V1 incomplete, non-passing, or edge scope mismatch (complete=${verification.complete}, conflicts=${String(verification.conflicts)}, spacingPass=${verification.spacingPass}, expected=${verification.expectedEdges}/${totalConnections}, connected=${verification.connectedEdges}).`,
      };
    }
    // Fail-closed if neither VERIFY_V1 nor finalConflictCount certified clean while congestionV2 reports active overflow
    const activeOverflow = hotspots.some((h) => h.peakOverflow > 0);
    if (!verification && finalConflictCount === undefined && activeOverflow) {
      return {
        state: 'deferred_insufficient_evidence',
        unresolvedCount: 0,
        totalConnections,
        hotspots,
        nudgeProposals: [],
        guideActions: ['Run post-polish exact 2x-nm conflict verification before certifying clean copper.'],
        reason: 'unresolved is empty, but congestionV2 has active overflow and finalConflictCount was not verified.',
      };
    }
    return {
      state: 'verified_clean',
      unresolvedCount: 0,
      totalConnections,
      hotspots: [],
      nudgeProposals: [],
      guideActions: [],
      reason: 'All connections routed with 0 exact physical conflicts; no placement rescue needed.',
    };
  }

  const hardPinFailures = unresolved.filter(
    (u) => u.reason.includes('[BlockedAnchor]') || u.reason.includes('[NetCapacity]'),
  );
  const budgetOnlyFailures =
    unresolved.length > 0 && unresolved.every((u) => u.reason.includes('[BudgetExceeded]'));

  if (hardPinFailures.length > 0 && hardPinFailures.length === unresolved.length) {
    return {
      state: 'unroutable_hard_pin',
      unresolvedCount: unresolved.length,
      totalConnections,
      hotspots,
      nudgeProposals: [],
      guideActions: hardPinFailures.map((u) => `Inspect blocked pin/net ${u.connId} (${u.net}): ${u.reason}`),
      reason: 'All unresolved connections are hard pin/capacity blocks; blind rerouting prohibited.',
    };
  }

  if (budgetOnlyFailures) {
    return {
      state: 'retry_guide_only',
      unresolvedCount: unresolved.length,
      totalConnections,
      hotspots,
      nudgeProposals: [],
      guideActions: unresolved.map(
        (u) => `Add narrow Stage 4 corridor guide for ${u.net} (${u.connId}) to reduce A* search space.`,
      ),
      reason: 'Failures are A* node-budget timeouts without hard pin block; refine Stage 4 guides first.',
    };
  }

  if (hotspots.length === 0) {
    return {
      state: 'deferred_insufficient_evidence',
      unresolvedCount: unresolved.length,
      totalConnections,
      hotspots: [],
      nudgeProposals: [],
      guideActions: ['Collect congestion/v2 heatmap or coarse voxel map before proposing component nudges.'],
      reason: 'Unresolved routes exist but no congestion/v2 hotspot evidence was returned.',
    };
  }

  // Truncated congestion/v2 heatmap (e.g. 2049->2048 runs) must NEVER authorize component nudges!
  if (congestionV2 && congestionV2.complete === false) {
    return {
      state: 'deferred_insufficient_evidence',
      unresolvedCount: unresolved.length,
      totalConnections,
      hotspots,
      nudgeProposals: [],
      guideActions: [
        `congestion/v2 heatmap was truncated (${congestionV2.sentRuns ?? congestionV2.runs.length}/${congestionV2.totalRuns ?? '?'} runs); narrow window before authorizing part nudges.`,
      ],
      reason: 'Truncated congestion/v2 heatmap cannot authorize Stage 3 component nudges.',
    };
  }

  // Filter strictly to eligible contention cells (`overflow > 0`) BEFORE clustering when gating nudges!
  const decisionHotspots =
    requireOverflowForNudge && congestionV2
      ? extractCongestionHotspots(congestionV2, { contentionOnly: true })
      : hotspots;

  const nudgeProposals: PartNudgeProposal[] = [];
  let anchorCollisions = 0;

  for (const hs of decisionHotspots) {
    for (const part of parts) {
      if (part.layer !== hs.layer && part.layer !== 12 && part.layer !== 0) continue;
      if (!boxesOverlapExpanded(part.boundsNm, hs.boundsNm, proximityMarginNm)) continue;
      if (!part.moveable || part.isAnchor) {
        anchorCollisions += 1;
        continue;
      }
      if (nudgeProposals.some((p) => p.ref === part.ref)) continue;

      const pcx = Math.round((part.boundsNm.minXNm + part.boundsNm.maxXNm) * 0.5);
      const pcy = Math.round((part.boundsNm.minYNm + part.boundsNm.maxYNm) * 0.5);
      const vx = pcx - hs.centroidNm.xNm;
      const vy = pcy - hs.centroidNm.yNm;
      const dxNm = Math.abs(vx) >= Math.abs(vy) ? (vx >= 0 ? nudgeStepNm : -nudgeStepNm) : 0;
      const dyNm = Math.abs(vy) > Math.abs(vx) ? (vy >= 0 ? nudgeStepNm : -nudgeStepNm) : 0;

      nudgeProposals.push({
        ref: part.ref,
        dxNm,
        dyNm,
        reason: `Part ${part.ref} overlaps Layer ${hs.layer} congestion hotspot (peak=${hs.peakHistory}, cells=${hs.cellCount}).`,
        hotspotLayer: hs.layer,
        hotspotPeakHistory: hs.peakHistory,
      });
    }
  }

  const unresolvedRatio = totalConnections > 0 ? unresolved.length / totalConnections : 1;
  if (unresolvedRatio >= 0.35 && (nudgeProposals.length === 0 || anchorCollisions >= 2)) {
    return {
      state: 'escalate_floorplan',
      unresolvedCount: unresolved.length,
      totalConnections,
      hotspots,
      nudgeProposals: nudgeProposals.slice(0, 3),
      guideActions: hotspots.map(
        (h, i) => `Hotspot #${i + 1} L${h.layer}: peak=${h.peakHistory} around (${(h.centroidNm.xNm / 1e6).toFixed(2)}, ${(h.centroidNm.yNm / 1e6).toFixed(2)}) mm`,
      ),
      reason: `High unresolved ratio (${(unresolvedRatio * 100).toFixed(1)}%) colliding with fixed/anchor constraints; escalate to macro floorplan / layer reassignment.`,
    };
  }

  if (nudgeProposals.length > 0) {
    return {
      state: 'suggest_part_nudge',
      unresolvedCount: unresolved.length,
      totalConnections,
      hotspots,
      nudgeProposals: nudgeProposals.slice(0, 3),
      guideActions: [
        `Apply at most ${Math.min(3, nudgeProposals.length)} bounded Stage 3 nudge(s) and re-verify via ROUTE3D.`,
      ],
      reason: `Verified congestion/v2 hotspots overlap ${nudgeProposals.length} moveable component(s); bounded Stage 3 nudge authorized.`,
    };
  }

  return {
    state: 'retry_guide_only',
    unresolvedCount: unresolved.length,
    totalConnections,
    hotspots,
    nudgeProposals: [],
    guideActions: hotspots.map(
      (h, i) => `Reroute via alternate layer/corridor around L${h.layer} hotspot #${i + 1} (peak=${h.peakHistory}).`,
    ),
    reason: 'Congestion hotspots do not overlap moveable parts; issue Stage 4 GlobalGuidePatch instead of moving components.',
  };
}

function guideKey(entry: GlobalGuideEntry): string {
  if (entry.guideId && entry.guideId.trim().length > 0) {
    return `${entry.net}|${entry.layer}|${entry.kind}|id:${entry.guideId.trim()}`;
  }
  const stagePart = entry.stageIndex !== undefined ? `|s:${entry.stageIndex}` : '';
  const geomPart = entry.boundsNm
    ? `|b:${entry.boundsNm.minXNm},${entry.boundsNm.minYNm},${entry.boundsNm.maxXNm},${entry.boundsNm.maxYNm}`
    : entry.pointNm
      ? `|p:${entry.pointNm.xNm},${entry.pointNm.yNm}`
      : '';
  return `${entry.net}|${entry.layer}|${entry.kind}${stagePart}${geomPart}`;
}

function guideSignature(entry: GlobalGuideEntry): string {
  return JSON.stringify({
    guideId: entry.guideId ?? null,
    stageIndex: entry.stageIndex ?? null,
    net: entry.net,
    layer: entry.layer,
    kind: entry.kind,
    boundsNm: entry.boundsNm ?? null,
    pointNm: entry.pointNm ?? null,
    note: entry.note ?? null,
  });
}

/**
 * Produce compact deterministic `delta_v1` line-diff for Stage 4 GlobalGuidePatch updates.
 */
export function buildGlobalGuideDeltaV1(
  prev: readonly GlobalGuideEntry[],
  next: readonly GlobalGuideEntry[],
): GlobalGuideDeltaV1 {
  const prevMap = new Map<string, GlobalGuideEntry>();
  for (const e of prev) prevMap.set(guideKey(e), e);
  const nextMap = new Map<string, GlobalGuideEntry>();
  for (const e of next) nextMap.set(guideKey(e), e);

  const removedKeys: string[] = [];
  for (const key of [...prevMap.keys()].sort()) {
    if (!nextMap.has(key)) removedKeys.push(key);
  }

  const upserted: Array<{ key: string; entry: GlobalGuideEntry }> = [];
  let unchangedCount = 0;
  for (const key of [...nextMap.keys()].sort()) {
    const ne = nextMap.get(key)!;
    const pe = prevMap.get(key);
    if (pe && guideSignature(pe) === guideSignature(ne)) {
      unchangedCount += 1;
    } else {
      upserted.push({ key, entry: ne });
    }
  }

  return {
    schema: 'delta_v1',
    removedKeys,
    upserted,
    unchangedCount,
  };
}

/**
 * Lossless application of `delta_v1` onto a previous guide table.
 */
export function applyGlobalGuideDeltaV1(
  prev: readonly GlobalGuideEntry[],
  delta: GlobalGuideDeltaV1,
): GlobalGuideEntry[] {
  const map = new Map<string, GlobalGuideEntry>();
  for (const e of prev) map.set(guideKey(e), e);
  for (const k of delta.removedKeys) map.delete(k);
  for (const u of delta.upserted) map.set(u.key, u.entry);
  return [...map.keys()].sort().map((k) => map.get(k)!);
}

// ============================================================================
// V3.1 `delta_v2` Versioned Atomic Guide State & Delta Core (Codex Round 2 §3.1)
// ============================================================================

export type BoxV2 = Readonly<{
  minXNm: number;
  minYNm: number;
  maxXNm: number;
  maxYNm: number;
}>;

export type PtV2 = Readonly<{ xNm: number; yNm: number }>;

export type TargetV2 =
  | { scope: 'edge'; edgeId: string; net: string }
  | { scope: 'net'; net: string };

export type MetaV2 = {
  guideId: string;
  stageIndex: number;
  itemIndex: number;
  note?: string;
};

export type GuideV2 = Readonly<
  MetaV2 &
    (
      | (TargetV2 & { kind: 'corridor'; layer: number; boundsNm: BoxV2 })
      | (TargetV2 & { kind: 'via'; pointNm: PtV2 })
      | { scope: 'global'; kind: 'keepout'; layer: number; boundsNm: BoxV2; allowNet?: string }
    )
>;

export type GuideStateV2 = Readonly<{
  snapshotId: string;
  rulesHash: string;
  revision: number;
  guides: readonly GuideV2[];
}>;

export type GuideDeltaV2 = Readonly<{
  schema: 'delta_v2';
  snapshotId: string;
  rulesHash: string;
  baseRevision: number;
  remove: readonly string[];
  upsert: readonly GuideV2[];
  preserve: readonly string[];
}>;

export type GuideCtxV2 = Readonly<{
  snapshotId: string;
  rulesHash: string;
  revision: number;
  mandatory: ReadonlySet<string>;
  validate: (guides: readonly GuideV2[]) => void;
  authorize: (prev: GuideV2 | undefined, next: GuideV2 | undefined) => void;
}>;

function mustV2(ok: unknown, why: string): asserts ok {
  if (!ok) throw new Error(why);
}

function orderedV2(gs: readonly GuideV2[]): GuideV2[] {
  return [...gs].sort((a, b) => (a.guideId < b.guideId ? -1 : a.guideId > b.guideId ? 1 : 0));
}

function indexV2(gs: readonly GuideV2[]): Map<string, GuideV2> {
  const m = new Map<string, GuideV2>();
  for (const g of gs) {
    mustV2(/^[A-Za-z0-9_-]{1,80}$/.test(g.guideId) && !m.has(g.guideId), 'bad-id');
    m.set(g.guideId, g);
  }
  return m;
}

export function signatureGuideV2(g: GuideV2): string {
  return JSON.stringify([
    g.guideId,
    g.scope,
    g.scope === 'edge' ? g.edgeId : null,
    g.kind === 'keepout' ? (g.allowNet ?? null) : g.net,
    g.kind,
    g.stageIndex,
    g.itemIndex,
    g.note ?? null,
    g.kind === 'via'
      ? [g.pointNm.xNm, g.pointNm.yNm]
      : [g.layer, g.boundsNm.minXNm, g.boundsNm.minYNm, g.boundsNm.maxXNm, g.boundsNm.maxYNm],
  ]);
}

/**
 * Atomic, versioned, fail-closed `delta_v2` guide transition with 64-item hard cap,
 * explicit preserve/remove/upsert partition check, mandatory protection, and zero side-effect on reject.
 */
export function applyGuideDeltaV2(s: GuideStateV2, d: GuideDeltaV2, c: GuideCtxV2): GuideStateV2 {
  mustV2(
    d.schema === 'delta_v2' &&
      s.snapshotId === c.snapshotId &&
      d.snapshotId === s.snapshotId &&
      s.rulesHash === c.rulesHash &&
      d.rulesHash === s.rulesHash &&
      d.baseRevision === s.revision &&
      s.revision === c.revision &&
      Number.isSafeInteger(s.revision) &&
      s.revision >= 0,
    'stale',
  );
  const old = indexV2(s.guides);
  const put = indexV2(d.upsert);
  const del = new Set(d.remove);
  const keep = new Set(d.preserve);
  mustV2(del.size === d.remove.length && keep.size === d.preserve.length, 'duplicate');
  for (const id of c.mandatory) mustV2(keep.has(id), 'protected');
  for (const id of del) mustV2(old.has(id) && !put.has(id) && !keep.has(id), 'bad-remove');
  for (const id of keep) mustV2(old.has(id) && !put.has(id), 'bad-preserve');
  for (const id of old.keys()) mustV2(del.has(id) || keep.has(id) || put.has(id), 'omitted');

  const out = new Map(old);
  for (const id of del) {
    c.authorize(old.get(id), undefined);
    out.delete(id);
  }
  for (const [id, g] of put) {
    const p = old.get(id);
    mustV2(!p || signatureGuideV2(p) !== signatureGuideV2(g), 'redundant');
    c.authorize(p, g);
    out.set(id, structuredClone(g));
  }
  mustV2(out.size <= 64, 'too-many');
  const guides = structuredClone(orderedV2([...out.values()]));
  c.validate(guides);
  for (const id of keep) {
    mustV2(signatureGuideV2(old.get(id)!) === signatureGuideV2(out.get(id)!), 'changed');
  }
  const revision = s.revision + (put.size || del.size ? 1 : 0);
  mustV2(Number.isSafeInteger(revision), 'revision-overflow');
  return { snapshotId: s.snapshotId, rulesHash: s.rulesHash, revision, guides };
}

/**
 * Deterministic canonical `delta_v2` builder from current `GuideStateV2` to desired `GuideV2[]`.
 */
export function buildGuideDeltaV2(s: GuideStateV2, next: readonly GuideV2[]): GuideDeltaV2 {
  const a = indexV2(s.guides);
  const b = indexV2(next);
  const remove: string[] = [];
  const preserve: string[] = [];
  const upsert: GuideV2[] = [];
  for (const id of [...a.keys()].sort()) {
    if (!b.has(id)) remove.push(id);
  }
  for (const g of orderedV2(next)) {
    const prev = a.get(g.guideId);
    if (prev && signatureGuideV2(prev) === signatureGuideV2(g)) {
      preserve.push(g.guideId);
    } else {
      upsert.push(structuredClone(g));
    }
  }
  return {
    schema: 'delta_v2',
    snapshotId: s.snapshotId,
    rulesHash: s.rulesHash,
    baseRevision: s.revision,
    remove,
    upsert,
    preserve,
  };
}

export interface CopperReleaseGateResult {
  verifiedForScope: boolean;
  canIssueCombinedDigest: boolean;
  reasons: string[];
}

/**
 * Pure single-source-of-truth copper release & scope conservation gate (Wave-3 S4 §2.2).
 * Prevents scope shrinking (`unsupportedCount > 0`), missing `VERIFY_V1` frames, or zero-stroke
 * outputs from claiming `verifiedForScope` or issuing an unverified combined commit digest.
 */
export function evaluateCopperReleaseGate(input: {
  engine: 'rust-3d' | 'ts-fallback';
  requestedConnections: number;
  routedConnections: number;
  unsupportedCount: number;
  unresolvedCount: number;
  proposedStrokesCount: number;
  verification?: CopperVerificationV1Output;
}): CopperReleaseGateResult {
  const reasons: string[] = [];
  if (input.engine === 'rust-3d') {
    if (!input.verification) {
      reasons.push('missing_verify_v1_frame');
    } else {
      if (!input.verification.complete || input.verification.conflicts === null) {
        reasons.push(`verify_incomplete:${input.verification.stopReason ?? 'unknown'}`);
      }
      if (
        !input.verification.spacingPass ||
        (input.verification.conflicts ?? 1) > 0 ||
        input.verification.conflictsLowerBound > 0
      ) {
        reasons.push(`verify_conflicts:${input.verification.conflicts ?? input.verification.conflictsLowerBound}`);
      }
      if (input.verification.expectedEdges !== input.requestedConnections) {
        reasons.push(`verify_expected_mismatch:${input.verification.expectedEdges}!=${input.requestedConnections}`);
      }
      if (input.verification.connectedEdges !== input.routedConnections) {
        reasons.push(`verify_connected_mismatch:${input.verification.connectedEdges}!=${input.routedConnections}`);
      }
    }
  }
  if (input.unresolvedCount > 0) reasons.push(`unresolved:${input.unresolvedCount}`);
  if (input.unsupportedCount > 0) reasons.push(`unsupported:${input.unsupportedCount}`);
  if (input.requestedConnections === 0 && input.unsupportedCount === 0) {
    reasons.push('empty_connection_scope');
  }
  if (input.proposedStrokesCount <= 0) {
    reasons.push('zero_proposed_strokes');
  }

  const verifiedForScope =
    input.engine === 'rust-3d' &&
    input.requestedConnections > 0 &&
    input.unsupportedCount === 0 &&
    input.unresolvedCount === 0 &&
    Boolean(
      input.verification &&
        input.verification.complete &&
        input.verification.spacingPass &&
        input.verification.conflicts === 0 &&
        input.verification.conflictsLowerBound === 0 &&
        input.verification.expectedEdges === input.requestedConnections &&
        input.verification.connectedEdges === input.requestedConnections,
    );

  const verifyHardOk =
    input.engine === 'ts-fallback' ||
    Boolean(
      input.verification &&
        input.verification.complete &&
        input.verification.spacingPass &&
        input.verification.conflicts === 0 &&
        input.verification.conflictsLowerBound === 0 &&
        input.verification.expectedEdges === input.requestedConnections,
    );
  const canIssueCombinedDigest = input.proposedStrokesCount > 0 && verifyHardOk;

  return {
    verifiedForScope,
    canIssueCombinedDigest,
    reasons,
  };
}

/**
 * Deterministic lowering from validated `GuideV2[]` into Rust `ROUTE3D` `RouteHint3DInput[]`.
 */
export function lowerGuidesV2ToRouteHints(guides: readonly GuideV2[]): RouteHint3DInput[] {
  const out: RouteHint3DInput[] = [];
  for (const g of orderedV2(guides)) {
    if (g.kind === 'via') {
      out.push({
        kind: 'via',
        net: g.net,
        xNm: Math.round(g.pointNm.xNm),
        yNm: Math.round(g.pointNm.yNm),
      });
    } else if (g.kind === 'corridor') {
      out.push({
        kind: 'corridor',
        net: g.net,
        layer: g.layer,
        bounds: {
          minXNm: Math.min(g.boundsNm.minXNm, g.boundsNm.maxXNm),
          minYNm: Math.min(g.boundsNm.minYNm, g.boundsNm.maxYNm),
          maxXNm: Math.max(g.boundsNm.minXNm, g.boundsNm.maxXNm),
          maxYNm: Math.max(g.boundsNm.minYNm, g.boundsNm.maxYNm),
        },
      });
    } else {
      out.push({
        kind: 'keepout',
        layer: g.layer,
        bounds: {
          minXNm: Math.min(g.boundsNm.minXNm, g.boundsNm.maxXNm),
          minYNm: Math.min(g.boundsNm.minYNm, g.boundsNm.maxYNm),
          maxXNm: Math.max(g.boundsNm.minXNm, g.boundsNm.maxXNm),
          maxYNm: Math.max(g.boundsNm.minYNm, g.boundsNm.maxYNm),
        },
        ...(g.allowNet ? { allowNet: g.allowNet } : {}),
      });
    }
  }
  return out;
}
