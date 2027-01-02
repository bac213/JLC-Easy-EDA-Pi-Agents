import type { PcbBrief, PcbConstraints } from '@eda-pi/protocol';
import { classifyNetHeuristic } from '../briefStore.js';
import {
  checkPatchAgainstDesignRules,
  resolveEffectiveDesignRules,
  type EffectiveDesignRules,
} from '../designRules.js';
import { applyPatchToSceneInMemory, runLocalPatchDifftest } from '../localDifftest.js';
import { isGndNetName } from '../localStageService.js';
import { isPowerRailNet } from '../macroWorkOrder.js';
import type { CardinalSide, ModuleBlock } from '../moduleBlock.js';
import { BoardObstacleIndex } from '../obstacleIndex.js';
import { normalizeRefKey as refKey } from '../pcbPatch.js';
import { transformBodyToPose } from '../regionRework.js';
import type { Body, Pin, Scene } from '../scene.js';
import { sensitiveNet } from './channelDemand.js';
import { digest, measureRouting } from './routingMetrics.js';
import type { PackConnection } from './packConnectivity.js';

export type BranchResponsibility = 'must_local' | 'prefer_local' | 'joint_plan' | 'global';

export type ModuleDeliveryStage =
  | 'incomplete'
  | 'geometry_complete'
  | 'local_routing_complete'
  | 'joint_verified';

export interface BlockBranchSpec {
  branch_id: string;
  net: string;
  pins: string[];
  responsibility: BranchResponsibility;
  reason: string;
  span_mm: number;
  internal_only: boolean;
  outlier_refs?: string[];
}

export type DeferredBranchReason =
  | 'preview_timeout'
  | 'dense_ic_street'
  | 'long_internal_span'
  | 'shared_power_rail'
  | 'cross_block_join'
  | 'sensitive_global_only'
  | 'rule_rejected'
  | 'not_attempted';

export interface DeferredBranchSpec {
  branch_id: string;
  net: string;
  pins: string[];
  responsibility: BranchResponsibility;
  open_connections: number;
  reason: DeferredBranchReason;
  owner_stage: 'stage2_joint' | 'stage3_intra_block' | 'stage3_global';
  acceptance_criteria: string;
  outlier_refs?: string[];
}

export interface ExitChannelAudit {
  required_mm: number;
  available_mm: number;
  deficit_mm: number;
  status: 'sufficient' | 'tight' | 'insufficient';
  by_side: Record<CardinalSide, { exits: number; span_mm: number }>;
  blocked_exit_pads: string[];
}

export interface BlockDeliveryMetrics {
  terminal_coverage_pct: number;
  must_local_pct: number;
  prefer_local_pct: number;
  unexplained_open_count: number;
  unverified_key_relations: number;
  rule_violation_count: number;
  exit_escape_verified: boolean;
}

export interface BlockDeliveryOrderHint {
  opening?: {
    signal: number;
    power: number;
    ground: number;
    sensitive: number;
    need_mm: number;
    layers?: Array<{ layer: number; span_mm: number }>;
  };
  boundaryPorts?: Array<{ net: string; direction?: string; signalClass?: string }>;
  subUnits?: Array<{ unitId: string; refs: string[]; anchorRefs?: string[] }>;
}

// A local island is evidence of connectivity + rule compliance.
// Expresses partial completion at the connection-branch level (`PackConnection`),
// so a single net can simultaneously hold `must_local`, `prefer_local`, `joint_plan`, and `global` branches.
export type BlockDelivery = {
  variant_id: string;
  source: 'script' | 'preview_route' | 'joint_escape' | 'none';
  local_groups: PackConnection[];
  open_local: string[];
  exits: { net: string; pins: string[]; external_pads: number; side?: CardinalSide }[];
  unverified: string[];
  // V49 P0-2 branch-level 4-question engineering delivery contract
  stage: ModuleDeliveryStage;
  must_local_groups: {
    promised: BlockBranchSpec[];
    verified: PackConnection[];
    open: BlockBranchSpec[];
    completion_pct: number;
  };
  modifiable_local_groups: {
    promised: BlockBranchSpec[];
    verified: PackConnection[];
    open: BlockBranchSpec[];
    completion_pct: number;
  };
  joint_exits: Array<{
    net: string;
    pins: string[];
    external_pads: number;
    side: CardinalSide;
    responsibility: 'joint_plan' | 'global';
    cluster_count: number;
    outlier_refs?: string[];
  }>;
  deferred_branches: DeferredBranchSpec[];
  exit_channel_audit: ExitChannelAudit;
  rule_violations: string[];
  outlier_refs: string[];
  metrics: BlockDeliveryMetrics;
};

interface LocalPadNode {
  ref: string;
  part: Body;
  pin: Pin;
  name: string;
  xMm: number;
  yMm: number;
}

const r2 = (v: number) => Math.round(v * 100) / 100;
const PASSIVE_TWO_PIN_RE = /^(?:R|C|L|FB|RN|RP|D|LED)\d/i;

function padSpanMm(nodes: readonly LocalPadNode[]): number {
  let maxD = 0;
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      const d = Math.hypot(nodes[i].xMm - nodes[j].xMm, nodes[i].yMm - nodes[j].yMm);
      if (d > maxD) maxD = d;
    }
  }
  return r2(maxD);
}

function clusterPadsBySpan(nodes: readonly LocalPadNode[], maxEdgeMm: number): LocalPadNode[][] {
  if (nodes.length <= 1) return nodes.length ? [[...nodes]] : [];
  const n = nodes.length;
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (x: number): number => (parent[x] === x ? x : (parent[x] = find(parent[x])));
  const unite = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[ra] = rb;
  };
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      if (Math.hypot(nodes[i].xMm - nodes[j].xMm, nodes[i].yMm - nodes[j].yMm) <= maxEdgeMm) {
        unite(i, j);
      }
    }
  }
  const groups = new Map<number, LocalPadNode[]>();
  for (let i = 0; i < n; i++) {
    const r = find(i);
    const arr = groups.get(r) ?? [];
    arr.push(nodes[i]);
    groups.set(r, arr);
  }
  return [...groups.values()].map((g) => g.sort((a, b) => a.name.localeCompare(b.name)));
}

function nearestSideForPoint(
  xMm: number,
  yMm: number,
  aabb: { minX: number; minY: number; maxX: number; maxY: number },
): CardinalSide {
  const dists: Array<[CardinalSide, number]> = [
    ['N', Math.abs(aabb.maxY - yMm)],
    ['S', Math.abs(yMm - aabb.minY)],
    ['E', Math.abs(aabb.maxX - xMm)],
    ['W', Math.abs(xMm - aabb.minX)],
  ];
  dists.sort((a, b) => a[1] - b[1]);
  return dists[0][0];
}

function makeBranchId(net: string, pins: readonly string[], responsibility: BranchResponsibility): string {
  return `br_${digest([net, [...pins].sort(), responsibility]).slice(0, 12)}`;
}

export interface ClassifyBlockBranchesResult {
  branches: BlockBranchSpec[];
  localParts: Body[];
  remoteByNet: Map<string, number>;
  localPadsByNet: Map<string, LocalPadNode[]>;
  ambiguousNets: Set<string>;
  missingRefs: Set<string>;
  outlierRefs: string[];
  unverifiedKeyRelations: number;
}

/**
 * Classify a module block's electrical connectivity at the **connection-branch** level into
 * four responsibilities (`must_local`, `prefer_local`, `joint_plan`, `global`) using real
 * electrical roles (decoupling, RF/clock/analog, short pull-ups, repeating unit chains) and
 * local pad-to-pad spatial geometry.
 */
export function classifyBlockBranches(
  scene: Scene,
  block: ModuleBlock,
  opts: {
    brief?: PcbBrief | null;
    constraints?: PcbConstraints | null;
    physicalOrder?: BlockDeliveryOrderHint | null;
    maxShortMustLocalMm?: number;
    maxPreferLocalSpanMm?: number;
    maxClusterEdgeMm?: number;
  } = {},
): ClassifyBlockBranchesResult {
  const v = block.variants.find((x) => x.variantId === block.activeVariantId) ?? block.variants[0];
  if (!v) throw new Error('没有有效的成块变体');

  const maxShortMustMm = opts.maxShortMustLocalMm ?? 12.0;
  const maxUnitMustMm = 16.0;
  const maxPreferSpanMm = opts.maxPreferLocalSpanMm ?? 35.0;
  const maxClusterEdgeMm = opts.maxClusterEdgeMm ?? 25.0;

  const localPose = new Map(v.partsRel.map((p) => [refKey(p.ref), p]));
  const remoteByNet = new Map<string, number>();
  const localPadsByNet = new Map<string, LocalPadNode[]>();
  const ambiguousNets = new Set<string>();
  const seenPinName = new Map<string, string>();
  const localParts: Body[] = [];
  const missingRefs = new Set<string>(localPose.keys());
  const allNetNamesUpper = new Set<string>();

  for (const part of scene.parts) {
    for (const pin of part.pins) {
      const net = pin.net?.trim();
      if (net) allNetNamesUpper.add(net.toUpperCase());
    }
  }

  for (const part of scene.parts) {
    const ref = refKey(part.ref);
    const pose = localPose.get(ref);
    let transformed: Body | undefined;
    if (pose) {
      transformed = transformBodyToPose(part, pose);
      localParts.push(transformed);
      missingRefs.delete(ref);
    }
    const iterPins = transformed ? transformed.pins : part.pins;
    for (const pin of iterPins) {
      const net = pin.net?.trim();
      if (!net || isGndNetName(net)) continue;
      if (!pose || !transformed) {
        remoteByNet.set(net, (remoteByNet.get(net) ?? 0) + 1);
        continue;
      }
      const name = `${ref}.${pin.number}`;
      if (!pin.number || seenPinName.has(name)) {
        ambiguousNets.add(net);
        if (seenPinName.has(name)) ambiguousNets.add(seenPinName.get(name)!);
      }
      seenPinName.set(name, net);
      const list = localPadsByNet.get(net) ?? [];
      list.push({
        ref,
        part: transformed,
        pin,
        name,
        xMm: pin.xNm / 1e6,
        yMm: pin.yNm / 1e6,
      });
      localPadsByNet.set(net, list);
    }
  }

  // Collect verified IC <-> decoupling / priority-near relationships & explicit net signal classes
  const decouplingPairs = new Map<string, Set<string>>();
  let unverifiedKeyRelations = 0;
  const addPair = (a: string, b: string) => {
    const ka = refKey(a);
    const kb = refKey(b);
    if (!ka || !kb || ka === kb) return;
    if (!decouplingPairs.has(ka)) decouplingPairs.set(ka, new Set());
    if (!decouplingPairs.has(kb)) decouplingPairs.set(kb, new Set());
    decouplingPairs.get(ka)!.add(kb);
    decouplingPairs.get(kb)!.add(ka);
  };
  for (const d of scene.decoupling ?? []) {
    if (localPose.has(refKey(d.ref)) && localPose.has(refKey(d.targetIc))) {
      addPair(d.ref, d.targetIc);
    }
  }
  for (const pl of opts.brief?.decoupling_and_peripherals ?? []) {
    const inLocalA = localPose.has(refKey(pl.ref));
    const inLocalB = localPose.has(refKey(pl.target_ic));
    if (inLocalA && inLocalB) {
      if (pl.verified === false) unverifiedKeyRelations++;
      else addPair(pl.ref, pl.target_ic);
    }
  }
  for (const pt of opts.constraints?.priority_targets ?? []) {
    if (localPose.has(refKey(pt.ref)) && localPose.has(refKey(pt.target_ic))) {
      addPair(pt.ref, pt.target_ic);
    }
  }

  // SubUnit lookup from physicalOrder (e.g. rigid IC + decoupling or repeating display units)
  const subUnitOfRef = new Map<string, string>();
  for (const su of opts.physicalOrder?.subUnits ?? []) {
    for (const r of su.refs) subUnitOfRef.set(refKey(r), su.unitId);
  }

  const briefSignalByNet = new Map<string, string>(
    (opts.brief?.nets ?? []).map((n) => [n.name.trim().toUpperCase(), n.signal_class]),
  );
  const briefPowerDomains = new Set<string>(
    (opts.brief?.modules ?? []).flatMap((m) => m.power_domains).map((d) => d.trim().toUpperCase()),
  );

  const branches: BlockBranchSpec[] = [];
  const outlierHitCounts = new Map<string, number>();
  const noteOutlier = (r: string) => outlierHitCounts.set(r, (outlierHitCounts.get(r) ?? 0) + 1);

  for (const [net, rawNodes] of [...localPadsByNet.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (ambiguousNets.has(net)) continue;
    const nodes = [...rawNodes].sort((a, b) => a.name.localeCompare(b.name));
    const remoteCount = remoteByNet.get(net) ?? 0;
    const internalOnly = remoteCount === 0;
    const netUpper = net.toUpperCase();
    const explicitClass = briefSignalByNet.get(netUpper);
    const heuristicClass = classifyNetHeuristic(net, allNetNamesUpper).signal_class;
    const effClass = explicitClass && explicitClass !== 'misc' ? explicitClass : heuristicClass;
    const isPower =
      effClass === 'power_rail' || isPowerRailNet(net) || briefPowerDomains.has(netUpper);
    const isSens =
      ['rf', 'clock', 'analog_sensitive', 'diff_pair'].includes(effClass) ||
      sensitiveNet(net, explicitClass);

    // 1. Single local pad on a cross-block net -> exit / global / joint_plan
    if (nodes.length < 2) {
      if (remoteCount > 0 && nodes.length === 1) {
        const resp: BranchResponsibility = isPower || isSens ? 'global' : 'joint_plan';
        branches.push({
          branch_id: makeBranchId(net, [nodes[0].name], resp),
          net,
          pins: [nodes[0].name],
          responsibility: resp,
          reason: isPower
            ? 'global_power_trunk'
            : isSens
              ? 'sensitive_cross_block'
              : 'single_pad_cross_exit',
          span_mm: 0,
          internal_only: false,
        });
      }
      continue;
    }

    const totalSpan = padSpanMm(nodes);

    // 2. Power rail: split into verified decoupling pairs (must_local) + local distribution (prefer_local) + trunk (global)
    if (isPower) {
      const covered = new Set<string>();
      for (let i = 0; i < nodes.length; i++) {
        for (let j = i + 1; j < nodes.length; j++) {
          const a = nodes[i];
          const b = nodes[j];
          if (decouplingPairs.get(a.ref)?.has(b.ref)) {
            const d = r2(Math.hypot(a.xMm - b.xMm, a.yMm - b.yMm));
            const pins = [a.name, b.name].sort();
            branches.push({
              branch_id: makeBranchId(net, pins, 'must_local'),
              net,
              pins,
              responsibility: 'must_local',
              reason: 'verified_decoupling_pair',
              span_mm: d,
              internal_only: internalOnly,
            });
            covered.add(a.name);
            covered.add(b.name);
          }
        }
      }
      const clusters = clusterPadsBySpan(nodes, 14.0).filter((c) => c.length >= 2);
      for (const cl of clusters) {
        const pins = cl.map((x) => x.name);
        if (pins.length === 2 && pins.every((p) => covered.has(p))) continue;
        branches.push({
          branch_id: makeBranchId(net, pins, 'prefer_local'),
          net,
          pins,
          responsibility: 'prefer_local',
          reason: 'local_power_distribution',
          span_mm: padSpanMm(cl),
          internal_only: internalOnly,
        });
      }
      if (remoteCount > 0 || clusters.length > 1 || totalSpan > 18.0) {
        branches.push({
          branch_id: makeBranchId(net, nodes.map((x) => x.name), 'global'),
          net,
          pins: nodes.map((x) => x.name),
          responsibility: 'global',
          reason: 'global_power_trunk',
          span_mm: totalSpan,
          internal_only: internalOnly,
        });
      }
      continue;
    }

    // 3. Sensitive local electrical loop (RF resonant tank, crystal/oscillator, analog feedback/bias)
    if (isSens) {
      const localClusters = clusterPadsBySpan(nodes, maxPreferSpanMm);
      for (const cl of localClusters) {
        if (cl.length < 2) continue;
        const pins = cl.map((x) => x.name);
        branches.push({
          branch_id: makeBranchId(net, pins, 'must_local'),
          net,
          pins,
          responsibility: 'must_local',
          reason: 'sensitive_local_loop',
          span_mm: padSpanMm(cl),
          internal_only: internalOnly,
        });
      }
      if (remoteCount > 0 || localClusters.length > 1) {
        branches.push({
          branch_id: makeBranchId(net, nodes.map((x) => x.name), 'global'),
          net,
          pins: nodes.map((x) => x.name),
          responsibility: 'global',
          reason: 'sensitive_cross_block',
          span_mm: totalSpan,
          internal_only: internalOnly,
        });
      }
      continue;
    }

    // 4. Cross-block non-power signal with >= 2 local pads (e.g. TM_LOAD_N pull-up, DEC1_B10 8-pad cluster)
    if (!internalOnly) {
      const clusters = clusterPadsBySpan(nodes, maxClusterEdgeMm);
      for (const cl of clusters) {
        if (cl.length < 2) continue;
        const sp = padSpanMm(cl);
        const hasTwoPinPassive = cl.some(
          (n) => n.part.pins.length <= 2 && PASSIVE_TWO_PIN_RE.test(n.ref),
        );
        const sameSubUnit =
          cl.every((n) => subUnitOfRef.has(n.ref)) &&
          new Set(cl.map((n) => subUnitOfRef.get(n.ref))).size === 1;
        // Short pull-up/pull-down/local feedback on a cross-block net (like TM_LOAD_N R38.1<->U61.13 2.65mm) -> must_local!
        const isMustShort =
          (cl.length === 2 && hasTwoPinPassive && sp <= maxShortMustMm) ||
          (sameSubUnit && sp <= maxShortMustMm);
        const resp: BranchResponsibility = isMustShort ? 'must_local' : 'prefer_local';
        branches.push({
          branch_id: makeBranchId(net, cl.map((x) => x.name), resp),
          net,
          pins: cl.map((x) => x.name),
          responsibility: resp,
          reason: isMustShort ? 'short_local_pull_or_unit' : 'cross_net_local_cluster',
          span_mm: sp,
          internal_only: false,
        });
      }
      branches.push({
        branch_id: makeBranchId(net, nodes.map((x) => x.name), 'joint_plan'),
        net,
        pins: nodes.map((x) => x.name),
        responsibility: 'joint_plan',
        reason: 'cross_block_multi_drop_join',
        span_mm: totalSpan,
        internal_only: false,
      });
      continue;
    }

    // 5. Pure internal signal net (`remoteCount === 0`)
    // Avoid misclassifying giant adjacent mechanical parts (e.g. 58mm AA battery holders BT1-BT3) as far-apart outliers.
    const maxFootprintSpanMm = nodes.reduce((m, n) => {
      const w = (n.part.bounds.maxXNm - n.part.bounds.minXNm) / 1e6;
      const h = (n.part.bounds.maxYNm - n.part.bounds.minYNm) / 1e6;
      return Math.max(m, w, h);
    }, 0);
    const effectivePreferSpanMm = Math.max(maxPreferSpanMm, maxFootprintSpanMm * 1.35);
    if (totalSpan > effectivePreferSpanMm) {
      // Long internal span (e.g. TM1_EQ8_N 101.9mm, TM1_HRC20 with outlier U46) -> do NOT blindly hog corridor in Stage 1!
      const clusters = clusterPadsBySpan(nodes, maxClusterEdgeMm);
      const largestSize = Math.max(...clusters.map((c) => c.length));
      const outliers: string[] = [];
      if (nodes.length === 2) {
        // Two-pin long internal span: record both endpoints; whichever part recurs across multiple long nets surfaces in outlier_refs!
        for (const n of nodes) {
          outliers.push(n.ref);
          noteOutlier(n.ref);
        }
      } else {
        for (const cl of clusters) {
          if (cl.length >= 2) {
            branches.push({
              branch_id: makeBranchId(net, cl.map((x) => x.name), 'prefer_local'),
              net,
              pins: cl.map((x) => x.name),
              responsibility: 'prefer_local',
              reason: 'internal_compact_cluster',
              span_mm: padSpanMm(cl),
              internal_only: true,
            });
          } else if (cl.length === 1 && largestSize >= 2) {
            outliers.push(cl[0].ref);
            noteOutlier(cl[0].ref);
          }
        }
      }
      branches.push({
        branch_id: makeBranchId(net, nodes.map((x) => x.name), 'joint_plan'),
        net,
        pins: nodes.map((x) => x.name),
        responsibility: 'joint_plan',
        reason: 'long_internal_span',
        span_mm: totalSpan,
        internal_only: true,
        ...(outliers.length ? { outlier_refs: [...new Set(outliers)].sort() } : {}),
      });
      continue;
    }

    // Compact pure-internal signal net (`totalSpan <= maxPreferSpanMm`)
    const hasPassiveOrResistorPack = nodes.some(
      (n) => (n.part.pins.length <= 2 || /^RN|^RP/i.test(n.ref)) && PASSIVE_TWO_PIN_RE.test(n.ref),
    );
    const sameSubUnit =
      nodes.every((n) => subUnitOfRef.has(n.ref)) &&
      new Set(nodes.map((n) => subUnitOfRef.get(n.ref))).size === 1;
    const isMustUnitChain =
      sameSubUnit ||
      (nodes.length <= 3 && totalSpan <= maxUnitMustMm && hasPassiveOrResistorPack) ||
      (nodes.length === 2 && totalSpan <= maxShortMustMm);

    const resp: BranchResponsibility = isMustUnitChain ? 'must_local' : 'prefer_local';
    branches.push({
      branch_id: makeBranchId(net, nodes.map((x) => x.name), resp),
      net,
      pins: nodes.map((x) => x.name),
      responsibility: resp,
      reason: isMustUnitChain ? 'short_local_unit_chain' : 'ordinary_internal_signal',
      span_mm: totalSpan,
      internal_only: true,
    });
  }

  // Surface outlier components that participate in multiple long-span internal nets (e.g., U46 across 5+ nets)
  const outlierRefs = [...outlierHitCounts.entries()]
    .filter(([, count]) => count >= 2)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([ref]) => ref);

  return {
    branches,
    localParts,
    remoteByNet,
    localPadsByNet,
    ambiguousNets,
    missingRefs,
    outlierRefs,
    unverifiedKeyRelations,
  };
}

export function inspectBlockDelivery(
  scene: Scene,
  block: ModuleBlock,
  opts: {
    brief?: PcbBrief | null;
    constraints?: PcbConstraints | null;
    effectiveRules?: EffectiveDesignRules | null;
    physicalOrder?: BlockDeliveryOrderHint | null;
    workspaceDir?: string;
  } = {},
): BlockDelivery {
  const v = block.variants.find((x) => x.variantId === block.activeVariantId);
  if (!v) throw new Error('没有有效的成块变体');

  const classified = classifyBlockBranches(scene, block, {
    brief: opts.brief,
    constraints: opts.constraints,
    physicalOrder: opts.physicalOrder,
  });

  const margin = 2e6;
  const board = {
    minXNm: v.aabb.minX * 1e6 - margin,
    minYNm: v.aabb.minY * 1e6 - margin,
    maxXNm: v.aabb.maxX * 1e6 + margin,
    maxYNm: v.aabb.maxY * 1e6 + margin,
  };
  const scratch: Scene = {
    ...scene,
    board,
    boardPolygon: undefined,
    boardHoles: [],
    parts: classified.localParts,
    obstacles: [],
    tracks: [],
    vias: [],
    pours: [],
  };

  const rawTracks = v.localTracks ?? [];
  const rawVias = v.localVias ?? [];
  const effRules =
    opts.effectiveRules ??
    resolveEffectiveDesignRules(scene, opts.constraints, opts.workspaceDir);

  // P0-1 & P0-2 Q1: Validate local copper against active design rules + D1 short checks;
  // strip violating nets so rule-breaking traces NEVER count toward local completion!
  const ruleViolations: string[] = [];
  const ruleRejectedNets = new Set<string>();
  const rawPatch = { addTracks: rawTracks, addVias: rawVias };
  if (rawTracks.length > 0 || rawVias.length > 0) {
    const rc = checkPatchAgainstDesignRules(rawPatch, effRules);
    if (!rc.ok) {
      ruleViolations.push(...rc.violations);
      for (const n of [...rc.violatingTrackNets, ...rc.violatingViaNets]) {
        ruleRejectedNets.add(n);
      }
    }
    const cleanForDiff = {
      addTracks: rawTracks.filter((t) => !ruleRejectedNets.has(t.net)),
      addVias: rawVias.filter((vi) => !ruleRejectedNets.has(vi.net)),
    };
    if (cleanForDiff.addTracks.length > 0 || cleanForDiff.addVias.length > 0) {
      const dt = runLocalPatchDifftest({
        scene: scratch,
        patch: cleanForDiff,
        constraints: opts.constraints,
        defaultClearanceMm: effRules.defaultClearanceMm,
        skipD2HardBlock: true,
      });
      for (const s of dt.d1NewShorts) {
        if (ruleViolations.length < 12) {
          ruleViolations.push(`局部铜线短路/净距违规：${s.netA} ↔ ${s.netB} @ L${s.layer} (${s.reason})`);
        }
        if (s.netA) ruleRejectedNets.add(s.netA);
        if (s.netB) ruleRejectedNets.add(s.netB);
      }
    }
  }

  const validTracks = rawTracks.filter((t) => !ruleRejectedNets.has(t.net));
  const validVias = rawVias.filter((vi) => !ruleRejectedNets.has(vi.net));
  const copperScene = applyPatchToSceneInMemory(scratch, { addTracks: validTracks, addVias: validVias });
  const { padIslands, open } = measureRouting(copperScene, true);

  // Build exact island lookup per net -> pinName -> islandIndex
  const islandOfPin = new Map<string, Map<string, number>>();
  for (const [net, groups] of padIslands ?? []) {
    const m = new Map<string, number>();
    groups.forEach((grp, idx) => grp.forEach((p) => m.set(p.name, idx)));
    islandOfPin.set(net, m);
  }
  const branchConnected = (net: string, pins: readonly string[]): boolean => {
    if (pins.length < 2) return true;
    const m = islandOfPin.get(net);
    if (!m) return false;
    const first = m.get(pins[0]);
    if (first === undefined) return false;
    return pins.every((p) => m.get(p) === first);
  };
  const branchOpenConnections = (net: string, pins: readonly string[]): number => {
    if (pins.length < 2) return 0;
    const m = islandOfPin.get(net);
    if (!m) return pins.length - 1;
    const seenIslands = new Set<number>();
    let unmapped = 0;
    for (const p of pins) {
      const idx = m.get(p);
      if (idx === undefined) unmapped++;
      else seenIslands.add(idx);
    }
    return Math.max(0, seenIslands.size + unmapped - 1);
  };

  // Legacy `local_groups` preserved for backward compatibility (using rule-clean copper only)
  const local_groups: PackConnection[] = [];
  for (const [net, groups] of padIslands ?? []) {
    if (classified.ambiguousNets.has(net)) continue;
    for (const group of groups) {
      if (group.length > 1) local_groups.push({ net, pins: group.map((p) => p.name) });
    }
  }

  const source: BlockDelivery['source'] =
    v.localCopperSource ?? (rawTracks.length || rawVias.length ? 'script' : 'none');
  const previewTimedOut = v.previewRoute?.status === 'timeout';

  // Evaluate `must_local` & `prefer_local` branches and construct structured `deferred_branches[]`
  const mustPromised = classified.branches.filter((b) => b.responsibility === 'must_local');
  const preferPromised = classified.branches.filter((b) => b.responsibility === 'prefer_local');
  const mustVerified: PackConnection[] = [];
  const mustOpen: BlockBranchSpec[] = [];
  const preferVerified: PackConnection[] = [];
  const preferOpen: BlockBranchSpec[] = [];
  const deferred_branches: DeferredBranchSpec[] = [];

  const classifyDeferReason = (b: BlockBranchSpec): DeferredBranchReason => {
    if (ruleRejectedNets.has(b.net)) return 'rule_rejected';
    if (b.reason === 'long_internal_span') return 'long_internal_span';
    if (b.reason === 'global_power_trunk' || b.reason === 'local_power_distribution') return 'shared_power_rail';
    if (b.reason === 'sensitive_cross_block') return 'sensitive_global_only';
    if (b.reason === 'cross_block_multi_drop_join' || b.reason === 'single_pad_cross_exit') return 'cross_block_join';
    if (previewTimedOut) return 'preview_timeout';
    if (source === 'none') return 'not_attempted';
    return 'dense_ic_street';
  };

  for (const b of mustPromised) {
    if (branchConnected(b.net, b.pins)) {
      mustVerified.push({ net: b.net, pins: b.pins });
    } else {
      mustOpen.push(b);
      deferred_branches.push({
        branch_id: b.branch_id,
        net: b.net,
        pins: b.pins,
        responsibility: 'must_local',
        open_connections: Math.max(1, branchOpenConnections(b.net, b.pins)),
        reason: classifyDeferReason(b),
        owner_stage: 'stage3_intra_block',
        acceptance_criteria: `必须完成局部支路 ${b.net} (${b.pins.join('↔')}) 并通过生效规则与回流复验`,
        ...(b.outlier_refs?.length ? { outlier_refs: b.outlier_refs } : {}),
      });
    }
  }
  for (const b of preferPromised) {
    if (branchConnected(b.net, b.pins)) {
      preferVerified.push({ net: b.net, pins: b.pins });
    } else {
      preferOpen.push(b);
      deferred_branches.push({
        branch_id: b.branch_id,
        net: b.net,
        pins: b.pins,
        responsibility: 'prefer_local',
        open_connections: Math.max(1, branchOpenConnections(b.net, b.pins)),
        reason: classifyDeferReason(b),
        owner_stage: b.internal_only ? 'stage3_intra_block' : 'stage2_joint',
        acceptance_criteria: `在块内补线或联合阶段连通支路 ${b.net} (${b.pins.length} 焊盘)，允许按走廊需求调整路径`,
        ...(b.outlier_refs?.length ? { outlier_refs: b.outlier_refs } : {}),
      });
    }
  }
  for (const b of classified.branches) {
    if (b.responsibility !== 'joint_plan' && b.responsibility !== 'global') continue;
    const openConns = b.internal_only ? Math.max(1, branchOpenConnections(b.net, b.pins)) : 1;
    if (b.internal_only && branchConnected(b.net, b.pins)) continue;
    deferred_branches.push({
      branch_id: b.branch_id,
      net: b.net,
      pins: b.pins,
      responsibility: b.responsibility,
      open_connections: openConns,
      reason: classifyDeferReason(b),
      owner_stage: b.responsibility === 'global' ? 'stage3_global' : 'stage2_joint',
      acceptance_criteria:
        b.reason === 'long_internal_span'
          ? `先核查离群器件 (${(b.outlier_refs ?? []).join(', ')}) 位置，再在联合/全局阶段规划长跨度走线`
          : b.responsibility === 'global'
            ? `全局阶段按载流/回流规则完成整网 ${b.net} 连通性验收`
            : `宏观拼板联合阶段确定 ${b.net} 跨块汇合走廊并连通`,
      ...(b.outlier_refs?.length ? { outlier_refs: b.outlier_refs } : {}),
    });
  }

  // Q3: External exits + actual boundary opening vs physicalOrder.opening demand
  const exits: BlockDelivery['exits'] = [];
  const joint_exits: BlockDelivery['joint_exits'] = [];
  const sideExits: Record<CardinalSide, number> = { N: 0, S: 0, E: 0, W: 0 };
  const blockedExitPads: string[] = [];
  const postIdx =
    validTracks.length > 0 || validVias.length > 0 ? new BoardObstacleIndex(copperScene) : null;

  for (const [net, nodes] of [...classified.localPadsByNet.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const extPads = classified.remoteByNet.get(net);
    if (!extPads) continue;
    const cx = nodes.reduce((s, x) => s + x.xMm, 0) / nodes.length;
    const cy = nodes.reduce((s, x) => s + x.yMm, 0) / nodes.length;
    const side = nearestSideForPoint(cx, cy, v.aabb);
    sideExits[side]++;
    const pinNames = nodes.map((x) => x.name).sort();
    exits.push({ net, pins: pinNames, external_pads: extPads });
    const branchForNet = classified.branches.find(
      (b) => b.net === net && (b.responsibility === 'joint_plan' || b.responsibility === 'global'),
    );
    const localClusters = clusterPadsBySpan(nodes, 25.0).length;
    joint_exits.push({
      net,
      pins: pinNames,
      external_pads: extPads,
      side,
      responsibility: branchForNet?.responsibility === 'global' ? 'global' : 'joint_plan',
      cluster_count: localClusters,
      ...(branchForNet?.outlier_refs?.length ? { outlier_refs: branchForNet.outlier_refs } : {}),
    });
    if (postIdx) {
      let hasFreeExit = false;
      for (const n of nodes) {
        const wMm = Math.max(0.2, (n.pin.bounds.maxXNm - n.pin.bounds.minXNm) / 1e6);
        const hMm = Math.max(0.2, (n.pin.bounds.maxYNm - n.pin.bounds.minYNm) / 1e6);
        const esc = postIdx.checkPadEscape({
          ref: n.part.ref,
          pin: n.pin.number,
          net,
          layer: n.pin.layer,
          xMm: n.xMm,
          yMm: n.yMm,
          wMm,
          hMm,
          requiredCorridorMm: effRules.defaultTrackWidthMm,
          clearanceMm: effRules.defaultClearanceMm,
        });
        if (!esc.blocked) {
          hasFreeExit = true;
          break;
        }
      }
      if (!hasFreeExit && nodes[0]) {
        blockedExitPads.push(`${nodes[0].name}(${net})`);
      }
    }
  }

  const spanX = Math.max(0, r2(v.aabb.maxX - v.aabb.minX));
  const spanY = Math.max(0, r2(v.aabb.maxY - v.aabb.minY));
  const by_side: ExitChannelAudit['by_side'] = {
    N: { exits: sideExits.N, span_mm: spanX },
    S: { exits: sideExits.S, span_mm: spanX },
    E: { exits: sideExits.E, span_mm: spanY },
    W: { exits: sideExits.W, span_mm: spanY },
  };
  // Available outward span = sum of edges carrying exits (or max single edge if exits === 0)
  const activeSides = (['N', 'S', 'E', 'W'] as const).filter((s) => sideExits[s] > 0);
  const availableMm = r2(
    activeSides.length > 0
      ? activeSides.reduce((sum, s) => sum + by_side[s].span_mm, 0)
      : Math.max(spanX, spanY),
  );
  const requiredMm = r2(
    opts.physicalOrder?.opening?.need_mm ??
      Math.max(0, exits.length * (effRules.defaultTrackWidthMm + effRules.defaultClearanceMm)),
  );
  const deficitMm = r2(Math.max(0, requiredMm - availableMm));
  const exitStatus: ExitChannelAudit['status'] =
    blockedExitPads.length > 0 || deficitMm > 0.1
      ? 'insufficient'
      : requiredMm > 0 && availableMm < requiredMm * 1.25
        ? 'tight'
        : 'sufficient';

  const unverified = [...classified.ambiguousNets, ...classified.missingRefs];
  const openLocalList = [...open.keys()].sort();
  const deferredNetSet = new Set(deferred_branches.map((d) => d.net));
  const unexplainedOpen = openLocalList.filter(
    (n) => !classified.ambiguousNets.has(n) && !deferredNetSet.has(n),
  );

  const mustPct =
    mustPromised.length === 0 ? 100 : r2((mustVerified.length / mustPromised.length) * 100);
  const preferPct =
    preferPromised.length === 0 ? 100 : r2((preferVerified.length / preferPromised.length) * 100);
  const totalExpectedRefs = v.partsRel.length;
  const terminalCoveragePct =
    totalExpectedRefs === 0
      ? 100
      : r2(((totalExpectedRefs - classified.missingRefs.size) / totalExpectedRefs) * 100);

  // Three-Level Module Completion Gate (L1 geometry_complete -> L2 local_routing_complete -> L3 joint_verified)
  const l1Pass =
    unverified.length === 0 &&
    v.intraBlockCollisions === 0 &&
    classified.unverifiedKeyRelations === 0;
  const l2Pass =
    l1Pass &&
    ruleViolations.length === 0 &&
    mustOpen.length === 0 &&
    blockedExitPads.length === 0 &&
    unexplainedOpen.length === 0 &&
    !(previewTimedOut && mustPromised.length > 0 && mustOpen.length > 0);

  const stage: ModuleDeliveryStage = !l1Pass
    ? 'incomplete'
    : l2Pass
      ? 'local_routing_complete'
      : 'geometry_complete';

  return {
    variant_id: v.variantId,
    source,
    local_groups,
    open_local: openLocalList,
    exits,
    unverified,
    stage,
    must_local_groups: {
      promised: mustPromised,
      verified: mustVerified,
      open: mustOpen,
      completion_pct: mustPct,
    },
    modifiable_local_groups: {
      promised: preferPromised,
      verified: preferVerified,
      open: preferOpen,
      completion_pct: preferPct,
    },
    joint_exits,
    deferred_branches,
    exit_channel_audit: {
      required_mm: requiredMm,
      available_mm: availableMm,
      deficit_mm: deficitMm,
      status: exitStatus,
      by_side,
      blocked_exit_pads: blockedExitPads,
    },
    rule_violations: ruleViolations,
    outlier_refs: classified.outlierRefs,
    metrics: {
      terminal_coverage_pct: terminalCoveragePct,
      must_local_pct: mustPct,
      prefer_local_pct: preferPct,
      unexplained_open_count: unexplainedOpen.length,
      unverified_key_relations: classified.unverifiedKeyRelations,
      rule_violation_count: ruleViolations.length,
      exit_escape_verified: blockedExitPads.length === 0 && exitStatus !== 'insufficient',
    },
  };
}
