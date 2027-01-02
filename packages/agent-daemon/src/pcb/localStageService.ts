import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  PcbConstraintsSchema,
  PcbModuleDigestSchema,
  parsePcbModuleDigestYaml,
  stringifyPcbModuleDigestYaml,
  type PcbBrief,
  type PcbConstraints,
  type PcbDirection,
  type PcbModuleDigest,
  type PcbPriority,
  type PcbSignalClass,
} from '@eda-pi/protocol';
import { classifyNetHeuristic, readPcbConstraints, readPcbConstraintsStrict, savePcbConstraints } from './briefStore.js';
import type { previewCopper } from './copperPreview.js';
import type { drawing } from './layoutService.js';
import type { Edit } from './placementEdit.js';
import type { EffectiveDesignRules } from './designRules.js';
import { GAP, type EditorDesignRules, type Scene } from './scene.js';

export const PCB_MODULES_DIR_REL = '.eda-agent/pcb-modules';

type Review = ReturnType<typeof drawing>;
type CopperPreview = ReturnType<typeof previewCopper>;

export interface DegradationIssue {
  code:
    | 'clock_exit_blocked'
    | 'pair_channel_broken'
    | 'decoupling_order_inverted'
    | 'priority_not_met'
    | 'feed_exit_blocked'
    | 'local_route_unresolved'
    | 'crossings_present';
  severity: 'blocker' | 'warn';
  summary: string;
  refs: string[];
  nets: string[];
}

export interface ReviewMetricsSummary {
  moveCount: number;
  maxMm: number;
  totalMm: number;
  crossings: number;
  blockedRefs: number;
  affectedExits: number;
  unresolvedLocal: number;
  unresolvedExits: number;
  unresolvedPairs: number;
  unmetPriorities: number;
  blockedFeeds: number;
}

export interface ReviewMetricsDiff {
  before: ReviewMetricsSummary;
  after: ReviewMetricsSummary;
  badges: string[];
}

const HIGH_PRIORITY_CLASSES = new Set<PcbSignalClass>([
  'clock',
  'diff_pair',
  'rf',
  'high_speed',
  'analog_sensitive',
]);

/** Parse nominal capacitance in pF from device value/name (e.g. "100nF", "0.1uF", "10μF", "22pF"). */
export function parseCapacitancePf(value?: string): number | null {
  if (!value) return null;
  const m = value.match(/(\d+(?:\.\d+)?)\s*(p|n|u|μ|µ|m)f?\b/i);
  if (!m) return null;
  const num = Number(m[1]);
  if (!Number.isFinite(num) || num <= 0) return null;
  const unit = m[2].toLowerCase();
  if (unit === 'p') return num;
  if (unit === 'n') return num * 1_000;
  if (unit === 'u' || unit === 'μ' || unit === 'µ') return num * 1_000_000;
  if (unit === 'm') return num * 1_000_000_000;
  return null;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function extractReviewMetrics(review: Review): ReviewMetricsSummary {
  const mms = review.moves.map((m) => m.mm);
  const maxMm = mms.length ? round2(Math.max(...mms)) : 0;
  const totalMm = round2(mms.reduce((a, b) => a + b, 0));
  const routes = review.routes ?? [];
  return {
    moveCount: review.moves.length,
    maxMm,
    totalMm,
    crossings: review.access?.crossings ?? 0,
    blockedRefs: review.access?.blocked?.length ?? 0,
    affectedExits: review.access?.affected?.length ?? 0,
    unresolvedLocal: routes.filter((r) => r.kind === 'local' && Boolean(r.reason)).length,
    unresolvedExits: routes.filter((r) => r.kind === 'exit' && Boolean(r.reason)).length,
    unresolvedPairs: review.unresolved?.length ?? 0,
    unmetPriorities: (review.priorities ?? []).filter((p) => !p.met).length,
    blockedFeeds: (review.feeds ?? []).filter((f) => !f.side).length,
  };
}

export function diffReviewMetrics(
  before: ReviewMetricsSummary,
  after: ReviewMetricsSummary,
): ReviewMetricsDiff {
  const badges: string[] = [];
  if (before.crossings !== after.crossings) {
    badges.push(`交叉 ${before.crossings} → ${after.crossings}`);
  }
  if (before.affectedExits !== after.affectedExits) {
    badges.push(`受阻邻脚出口 ${before.affectedExits} → ${after.affectedExits}`);
  }
  if (before.unresolvedExits !== after.unresolvedExits) {
    badges.push(`受阻外引 ${before.unresolvedExits} → ${after.unresolvedExits}`);
  }
  if (before.unresolvedLocal !== after.unresolvedLocal) {
    badges.push(`未解局部引线 ${before.unresolvedLocal} → ${after.unresolvedLocal}`);
  }
  if (before.unresolvedPairs !== after.unresolvedPairs) {
    badges.push(`未解对称通道 ${before.unresolvedPairs} → ${after.unresolvedPairs}`);
  }
  if (before.unmetPriorities !== after.unmetPriorities) {
    badges.push(`未满足优先位 ${before.unmetPriorities} → ${after.unmetPriorities}`);
  }
  if (before.blockedFeeds !== after.blockedFeeds) {
    badges.push(`受阻供电入口 ${before.blockedFeeds} → ${after.blockedFeeds}`);
  }
  if (Math.abs(before.maxMm - after.maxMm) >= 0.05) {
    badges.push(`最大脚距 ${before.maxMm.toFixed(2)} → ${after.maxMm.toFixed(2)} mm`);
  } else if (Math.abs(before.totalMm - after.totalMm) >= 0.1) {
    badges.push(`总脚距 ${before.totalMm.toFixed(2)} → ${after.totalMm.toFixed(2)} mm`);
  }
  if (!badges.length) {
    badges.push(`脚距保持 ${after.maxMm.toFixed(2)} mm · 交叉 ${after.crossings}`);
  }
  return { before, after, badges };
}

export interface AnchorRelativeGeometry {
  coord_convention: string;
  gap_mm: number;
  anchor_bounds_mm: [number, number, number, number];
  anchor_pins: Array<{ pin: string; net: string; xy_mm: [number, number] }>;
  moves_by_ref: Map<
    string,
    {
      center_mm: [number, number];
      size_mm: [number, number];
      bounds_mm: [number, number, number, number];
      target_pin_xy_mm: [number, number];
      pads: Array<{ net: string; xy_mm: [number, number] }>;
    }
  >;
  nearby_obstacles: Array<{
    ref: string;
    center_mm: [number, number];
    bounds_mm: [number, number, number, number];
  }>;
  assembly_clearances: Array<{
    ref: string;
    edges: number[];
    bounds_mm: [number, number, number, number];
  }>;
}

/**
 * Project exact anchor-relative coordinates in mm (`+rightMm = +x`, `+upMm = +y`)
 * so `pcb_layout` agents can compute exact non-colliding offsets without blind guessing.
 */
export function projectAnchorRelativeGeometry(scene: Scene, review: Review): AnchorRelativeGeometry | null {
  const anchor = scene.parts.find((p) => p.ref === review.anchor.ref);
  if (!anchor) return null;
  const mm = (nm: number) => Math.round((nm / 1e6) * 100) / 100;
  const box = (b: { minXNm: number; minYNm: number; maxXNm: number; maxYNm: number }): [number, number, number, number] => [
    mm(b.minXNm - anchor.xNm),
    mm(b.minYNm - anchor.yNm),
    mm(b.maxXNm - anchor.xNm),
    mm(b.maxYNm - anchor.yNm),
  ];

  const moveRefs = new Set(review.moves.map((m) => m.ref));
  const usedPins = new Set<string>();
  const moves_by_ref: AnchorRelativeGeometry['moves_by_ref'] = new Map();

  let cropMinX = anchor.bounds.minXNm;
  let cropMinY = anchor.bounds.minYNm;
  let cropMaxX = anchor.bounds.maxXNm;
  let cropMaxY = anchor.bounds.maxYNm;

  for (const m of review.moves) {
    usedPins.add(m.target);
    const b = m.bounds;
    cropMinX = Math.min(cropMinX, b.minXNm);
    cropMinY = Math.min(cropMinY, b.minYNm);
    cropMaxX = Math.max(cropMaxX, b.maxXNm);
    cropMaxY = Math.max(cropMaxY, b.maxYNm);
    moves_by_ref.set(m.ref, {
      center_mm: [mm((b.minXNm + b.maxXNm) / 2 - anchor.xNm), mm((b.minYNm + b.maxYNm) / 2 - anchor.yNm)],
      size_mm: [mm(b.maxXNm - b.minXNm), mm(b.maxYNm - b.minYNm)],
      bounds_mm: box(b),
      target_pin_xy_mm: [mm(m.tx - anchor.xNm), mm(m.ty - anchor.yNm)],
      pads: m.pads.map((pb, idx) => ({
        net: m.padNets[idx] ?? '',
        xy_mm: [mm((pb.minXNm + pb.maxXNm) / 2 - anchor.xNm), mm((pb.minYNm + pb.maxYNm) / 2 - anchor.yNm)],
      })),
    });
  }
  for (const r of review.routes ?? []) {
    if (r.ref === anchor.ref) usedPins.add(r.pin);
  }
  const anchor_pins = anchor.pins
    .filter((p) => usedPins.has(p.number))
    .map((p) => ({
      pin: p.number,
      net: p.net,
      xy_mm: [mm(p.xNm - anchor.xNm), mm(p.yNm - anchor.yNm)] as [number, number],
    }));

  const marginNm = 4_000_000;
  const nearby_obstacles = scene.parts
    .filter((p) => p.ref !== anchor.ref && !moveRefs.has(p.ref))
    .filter(
      (p) =>
        p.bounds.maxXNm >= cropMinX - marginNm &&
        p.bounds.minXNm <= cropMaxX + marginNm &&
        p.bounds.maxYNm >= cropMinY - marginNm &&
        p.bounds.minYNm <= cropMaxY + marginNm,
    )
    .map((p) => {
      const cx = (p.bounds.minXNm + p.bounds.maxXNm) / 2;
      const cy = (p.bounds.minYNm + p.bounds.maxYNm) / 2;
      return {
        ref: p.ref,
        center_mm: [mm(cx - anchor.xNm), mm(cy - anchor.yNm)] as [number, number],
        bounds_mm: box(p.bounds),
        dist: Math.hypot(cx - anchor.xNm, cy - anchor.yNm),
      };
    })
    .sort((a, b) => a.dist - b.dist)
    .slice(0, 24)
    .map(({ ref, center_mm, bounds_mm }) => ({ ref, center_mm, bounds_mm }));

  const assembly_clearances = (review.assembly ?? [])
    .filter((a): a is typeof a & { bounds: NonNullable<typeof a.bounds> } => Boolean(a.bounds))
    .map((a) => ({
      ref: a.ref,
      edges: a.edges,
      bounds_mm: box(a.bounds),
    }));

  return {
    coord_convention: `mm relative to anchor ${anchor.ref} center (0,0); +rightMm = +x, +upMm = +y; min body gap=${mm(GAP)}mm`,
    gap_mm: mm(GAP),
    anchor_bounds_mm: box(anchor.bounds),
    anchor_pins,
    moves_by_ref,
    nearby_obstacles,
    assembly_clearances,
  };
}

/**
 * Deterministic detector for common heuristic-layout degradations ("layout is not
 * just connecting nets"): blocked critical clock/diff/protected exits, broken
 * symmetric channels, inverted HF/bulk decoupling order, unmet priority pins,
 * blocked power feed entrances, unresolved local routes, and crossings.
 */
export function detectLayoutDegradations(
  review: Review,
  brief?: PcbBrief | null,
  constraints?: PcbConstraints | null,
  partNames?: ReadonlyMap<string, string>,
): DegradationIssue[] {
  const issues: DegradationIssue[] = [];
  const briefNetMap = new Map<string, { signal_class: PcbSignalClass; priority: PcbPriority }>();
  for (const n of brief?.nets ?? []) {
    briefNetMap.set(n.name, { signal_class: n.signal_class, priority: n.priority });
  }
  const protectedExitNets = new Set(
    (constraints?.protected_exits ?? []).map((e) => e.net.toUpperCase()),
  );

  const isCriticalNet = (net: string): boolean => {
    if (!net) return false;
    if (protectedExitNets.has(net.toUpperCase())) return true;
    const declared = briefNetMap.get(net);
    if (declared) {
      return declared.priority === 'critical' || HIGH_PRIORITY_CLASSES.has(declared.signal_class);
    }
    const heuristic = classifyNetHeuristic(net);
    return heuristic.priority === 'critical' || HIGH_PRIORITY_CLASSES.has(heuristic.signal_class);
  };

  // 1. Critical / clock / protected exit blocked
  const criticalBlockedNets = new Set<string>();
  const criticalBlockedPins: string[] = [];
  for (const aff of review.access?.affected ?? []) {
    if (isCriticalNet(aff.net)) {
      criticalBlockedNets.add(aff.net);
      criticalBlockedPins.push(`${review.anchor.ref}.${aff.pin}(${aff.net})`);
    }
  }
  for (const route of review.routes ?? []) {
    if (route.kind === 'exit' && route.reason && isCriticalNet(route.net)) {
      criticalBlockedNets.add(route.net);
      criticalBlockedPins.push(`${route.ref}.${route.pin}(${route.net})`);
    }
  }
  if (criticalBlockedNets.size > 0) {
    issues.push({
      code: 'clock_exit_blocked',
      severity: 'blocker',
      summary: `关键/受保护信号外引受阻：${[...new Set(criticalBlockedPins)].slice(0, 6).join('、')}（严禁为省低速件脚距堵死关键出口）`,
      refs: [review.anchor.ref],
      nets: [...criticalBlockedNets],
    });
  }

  // 2. Broken symmetric / differential pair channels
  if (review.unresolved?.length) {
    const refs = [...new Set(review.unresolved.flat())];
    issues.push({
      code: 'pair_channel_broken',
      severity: 'blocker',
      summary: `成对/对称支路未形成并行通道：${review.unresolved.map((g) => g.join('/')).join('；')}`,
      refs,
      nets: [],
    });
  }

  // 3. Decoupling cap HF vs bulk distance inversion on same anchor target pin
  const capsByPin = new Map<string, Array<{ ref: string; mm: number; pf: number; net: string }>>();
  for (const move of review.moves) {
    if (!/^C\d+$/i.test(move.ref)) continue;
    const rawName =
      partNames?.get(move.ref.toUpperCase()) ??
      ('name' in move && typeof (move as { name?: unknown }).name === 'string'
        ? (move as { name: string }).name
        : undefined) ??
      brief?.decoupling_and_peripherals.find((p) => p.ref.toUpperCase() === move.ref.toUpperCase())?.value;
    const pf = parseCapacitancePf(rawName);
    if (pf === null) continue;
    const key = `${move.target}::${move.net}`;
    const list = capsByPin.get(key) ?? [];
    list.push({ ref: move.ref, mm: move.mm, pf, net: move.net });
    capsByPin.set(key, list);
  }
  for (const [key, caps] of capsByPin) {
    if (caps.length < 2) continue;
    const hf = caps.filter((c) => c.pf <= 220_000); // <= 220nF
    const bulk = caps.filter((c) => c.pf >= 1_000_000); // >= 1uF
    for (const small of hf) {
      for (const big of bulk) {
        if (small.mm > big.mm + 0.35) {
          const [pin] = key.split('::');
          issues.push({
            code: 'decoupling_order_inverted',
            severity: 'warn',
            summary: `退耦内外序疑似挤反：高频小电容 ${small.ref}(${small.mm.toFixed(2)}mm) 离 ${review.anchor.ref}.${pin} 比大容量 ${big.ref}(${big.mm.toFixed(2)}mm) 更远`,
            refs: [small.ref, big.ref],
            nets: [small.net],
          });
        }
      }
    }
  }

  // 4. Priority target not met
  const unmet = (review.priorities ?? []).filter((p) => !p.met);
  if (unmet.length) {
    issues.push({
      code: 'priority_not_met',
      severity: 'warn',
      summary: `优先近脚器件未满足就近无遮挡：${unmet.map((p) => p.ref).join('、')}`,
      refs: unmet.map((p) => p.ref),
      nets: [],
    });
  }

  // 5. Power feed entrance blocked
  const blockedFeeds = (review.feeds ?? []).filter((f) => !f.side);
  if (blockedFeeds.length) {
    issues.push({
      code: 'feed_exit_blocked',
      severity: 'warn',
      summary: `供电入口受阻：${blockedFeeds.map((f) => `${f.ref}.${f.pin}(${f.rail})`).join('、')}`,
      refs: blockedFeeds.map((f) => f.ref),
      nets: blockedFeeds.map((f) => f.rail),
    });
  }

  // 6. Local route unresolved
  const unresolvedLocal = (review.routes ?? []).filter((r) => r.kind === 'local' && Boolean(r.reason));
  if (unresolvedLocal.length) {
    issues.push({
      code: 'local_route_unresolved',
      severity: 'warn',
      summary: `局部引线受阻（疑似反焊盘或器件互挡）：${unresolvedLocal.map((r) => `${r.ref}.${r.pin}(${r.net}:${r.reason})`).slice(0, 6).join('、')}`,
      refs: [...new Set(unresolvedLocal.map((r) => r.ref))],
      nets: [...new Set(unresolvedLocal.map((r) => r.net))],
    });
  }

  // 7. Direct crossings remaining
  if ((review.access?.crossings ?? 0) > 0) {
    issues.push({
      code: 'crossings_present',
      severity: 'warn',
      summary: `当前局部仍有 ${review.access!.crossings} 处飞线交叉${review.access?.blocked?.length ? `（遮挡：${review.access.blocked.join('、')}）` : ''}`,
      refs: review.access?.blocked ?? [],
      nets: [],
    });
  }

  return issues;
}

// ---------------------------------------------------------------------------
// Persistent `.eda-agent/pcb-constraints.yaml` CRUD & Scene Hydration
// ---------------------------------------------------------------------------

export interface PcbConstraintsPatch {
  assembly_sides?: PcbConstraints['assembly_sides'];
  default_via_hole_mm?: PcbConstraints['default_via_hole_mm'];
  default_via_diameter_mm?: PcbConstraints['default_via_diameter_mm'];
  locked_refs?: PcbConstraints['locked_refs'];
  assembly_clearances?: PcbConstraints['assembly_clearances'];
  protected_exits?: PcbConstraints['protected_exits'];
  priority_targets?: PcbConstraints['priority_targets'];
  pin_name_overrides?: PcbConstraints['pin_name_overrides'];
  net_rules?: PcbConstraints['net_rules'];
}

export interface PcbConstraintsRemoval {
  default_via?: boolean;
  locked_refs?: string[];
  assembly_clearances?: string[];
  protected_exits?: Array<{ ref: string; pin: string; net: string }>;
  priority_targets?: string[];
  pin_name_overrides?: Array<{ ref: string; pin: string }>;
  net_rules?: string[];
}

export function upsertPcbConstraints(
  workspaceDir: string,
  patch: PcbConstraintsPatch,
): { path: string; constraints: PcbConstraints } {
  // Use strict reader so a malformed existing pcb-constraints.yaml NEVER gets silently wiped to `{}`!
  const base = readPcbConstraintsStrict(workspaceDir) ?? PcbConstraintsSchema.parse({});

  const lockedMap = new Map(base.locked_refs.map((x) => [x.ref.toUpperCase(), x]));
  for (const item of patch.locked_refs ?? []) {
    lockedMap.set(item.ref.toUpperCase(), item);
  }

  const asmMap = new Map<string, PcbConstraints['assembly_clearances'][number]>();
  for (const existing of base.assembly_clearances) {
    const key = existing.ref.toUpperCase();
    const prev = asmMap.get(key);
    if (!prev) {
      asmMap.set(key, existing);
    } else {
      const mergedEdges: [number, number, number, number] = [
        Math.max(prev.edges_mm[0], existing.edges_mm[0]),
        Math.max(prev.edges_mm[1], existing.edges_mm[1]),
        Math.max(prev.edges_mm[2], existing.edges_mm[2]),
        Math.max(prev.edges_mm[3], existing.edges_mm[3]),
      ];
      const reasons = [prev.reason, existing.reason].filter((r): r is string => Boolean(r?.trim()));
      const uniqReasons = [...new Set(reasons)];
      asmMap.set(key, {
        ref: prev.ref,
        edges_mm: mergedEdges,
        source: prev.source === 'human' || existing.source === 'human' ? 'human' : existing.source,
        ...(uniqReasons.length ? { reason: uniqReasons.join('；') } : {}),
      });
    }
  }
  // Aggregate duplicate refs within the SAME patch by element-wise max so two entries for e.g. J1
  // ([2,2,2,2] and [0,0,0,12]) combine cleanly into [2,2,2,12] instead of dropping the first one!
  const patchAsmMerged = new Map<string, PcbConstraints['assembly_clearances'][number]>();
  for (const item of patch.assembly_clearances ?? []) {
    const key = item.ref.toUpperCase();
    const prev = patchAsmMerged.get(key);
    if (!prev) {
      patchAsmMerged.set(key, item);
    } else {
      const mergedEdges: [number, number, number, number] = [
        Math.max(prev.edges_mm[0], item.edges_mm[0]),
        Math.max(prev.edges_mm[1], item.edges_mm[1]),
        Math.max(prev.edges_mm[2], item.edges_mm[2]),
        Math.max(prev.edges_mm[3], item.edges_mm[3]),
      ];
      const reasons = [prev.reason, item.reason].filter((r): r is string => Boolean(r?.trim()));
      const uniqReasons = [...new Set(reasons)];
      patchAsmMerged.set(key, {
        ref: item.ref,
        edges_mm: mergedEdges,
        source: prev.source === 'human' || item.source === 'human' ? 'human' : item.source,
        ...(uniqReasons.length ? { reason: uniqReasons.join('；') } : {}),
      });
    }
  }
  for (const [key, item] of patchAsmMerged.entries()) {
    if (item.edges_mm.every((v) => v === 0)) {
      asmMap.delete(key);
    } else {
      asmMap.set(key, item);
    }
  }

  const exitMap = new Map(
    base.protected_exits.map((x) => [`${x.ref.toUpperCase()}::${x.pin}::${x.net.toUpperCase()}`, x]),
  );
  for (const item of patch.protected_exits ?? []) {
    exitMap.set(`${item.ref.toUpperCase()}::${item.pin}::${item.net.toUpperCase()}`, item);
  }

  const prioMap = new Map(base.priority_targets.map((x) => [x.ref.toUpperCase(), x]));
  for (const item of patch.priority_targets ?? []) {
    prioMap.set(item.ref.toUpperCase(), item);
  }

  const pinMap = new Map(
    base.pin_name_overrides.map((x) => [`${x.ref.toUpperCase()}::${x.pin}`, x]),
  );
  for (const item of patch.pin_name_overrides ?? []) {
    pinMap.set(`${item.ref.toUpperCase()}::${item.pin}`, item);
  }

  const netRuleMap = new Map(
    (base.net_rules ?? []).map((x) => [x.net.trim().toUpperCase(), x]),
  );
  for (const item of patch.net_rules ?? []) {
    const key = item.net.trim().toUpperCase();
    if (key) netRuleMap.set(key, { ...item, net: item.net.trim() });
  }

  const nextAssemblySides = patch.assembly_sides ?? base.assembly_sides;
  const nextDefaultViaHoleMm = patch.default_via_hole_mm ?? base.default_via_hole_mm;
  const nextDefaultViaDiameterMm = patch.default_via_diameter_mm ?? base.default_via_diameter_mm;
  const saved = savePcbConstraints(workspaceDir, {
    ...(nextAssemblySides ? { assembly_sides: nextAssemblySides } : {}),
    ...(nextDefaultViaHoleMm !== undefined ? { default_via_hole_mm: nextDefaultViaHoleMm } : {}),
    ...(nextDefaultViaDiameterMm !== undefined ? { default_via_diameter_mm: nextDefaultViaDiameterMm } : {}),
    locked_refs: [...lockedMap.values()],
    assembly_clearances: [...asmMap.values()],
    protected_exits: [...exitMap.values()],
    priority_targets: [...prioMap.values()],
    pin_name_overrides: [...pinMap.values()],
    net_rules: [...netRuleMap.values()],
  });
  return { path: saved.yamlPath, constraints: saved.constraints };
}

export function removePcbConstraints(
  workspaceDir: string,
  removal: PcbConstraintsRemoval,
): { path: string; constraints: PcbConstraints } {
  const base = readPcbConstraintsStrict(workspaceDir) ?? PcbConstraintsSchema.parse({});
  const rmLocked = new Set((removal.locked_refs ?? []).map((r) => r.toUpperCase()));
  const rmAsm = new Set((removal.assembly_clearances ?? []).map((r) => r.toUpperCase()));
  const rmExit = new Set(
    (removal.protected_exits ?? []).map(
      (e) => `${e.ref.toUpperCase()}::${e.pin}::${e.net.toUpperCase()}`,
    ),
  );
  const rmPrio = new Set((removal.priority_targets ?? []).map((r) => r.toUpperCase()));
  const rmPin = new Set(
    (removal.pin_name_overrides ?? []).map((p) => `${p.ref.toUpperCase()}::${p.pin}`),
  );
  const rmNetRule = new Set(
    (removal.net_rules ?? []).map((n) => n.trim().toUpperCase()).filter(Boolean),
  );

  const saved = savePcbConstraints(workspaceDir, {
    ...(base.assembly_sides ? { assembly_sides: base.assembly_sides } : {}),
    ...(!removal.default_via && base.default_via_hole_mm !== undefined
      ? { default_via_hole_mm: base.default_via_hole_mm }
      : {}),
    ...(!removal.default_via && base.default_via_diameter_mm !== undefined
      ? { default_via_diameter_mm: base.default_via_diameter_mm }
      : {}),
    locked_refs: base.locked_refs.filter((x) => !rmLocked.has(x.ref.toUpperCase())),
    assembly_clearances: base.assembly_clearances.filter((x) => !rmAsm.has(x.ref.toUpperCase())),
    protected_exits: base.protected_exits.filter(
      (x) => !rmExit.has(`${x.ref.toUpperCase()}::${x.pin}::${x.net.toUpperCase()}`),
    ),
    priority_targets: base.priority_targets.filter((x) => !rmPrio.has(x.ref.toUpperCase())),
    pin_name_overrides: base.pin_name_overrides.filter(
      (x) => !rmPin.has(`${x.ref.toUpperCase()}::${x.pin}`),
    ),
    net_rules: (base.net_rules ?? []).filter((x) => !rmNetRule.has(x.net.trim().toUpperCase())),
  });
  return { path: saved.yamlPath, constraints: saved.constraints };
}

export interface ResolvedNetRoutingRule {
  widthMm: number;
  clearanceMm: number;
  widthNm: number;
  clearanceNm: number;
  source: 'override' | 'net_rule' | 'power_default' | 'default';
  matchedPattern?: string;
  impedanceOhm?: number;
  diffGapMm?: number;
  viaDiameterMm: number;
  viaHoleMm: number;
  viaDiameterNm: number;
  viaHoleNm: number;
  viaSource: 'override' | 'net_rule' | 'call_default' | 'board_default' | 'default';
}

const POWER_RAIL_NET_RE =
  /^(?:vbus|vcc|vdd|vin|vout|vbat|vsys|avdd|dvdd|pvdd|vcore|vddio|pwr|power|3v3|5v|12v|24v|\+\d|\d+v\d?)|(?:_5v|_3v3|_12v|_24v|_vbus|_vin|_vout|_pwr|_vcc|_vdd|_vbat)$/i;
const GND_NET_RE = /^(?:gnd|agnd|dgnd|pgnd|sgnd|vss|avss|dvss|gnd\d*|earth|com)$/i;

/** Returns true when `netName` represents a ground / reference return net (GND, AGND, VSS, etc.). */
export function isGndNetName(netName: string): boolean {
  const netUpper = (netName ?? '').trim().toUpperCase();
  return Boolean(netUpper) && GND_NET_RE.test(netUpper);
}

function matchPatternScore(netUpper: string, patternRaw: string, allowCatchAll = false): number {
  const pat = patternRaw.trim().toUpperCase();
  if (!pat) return -1;
  if (pat === netUpper) return 10_000 + pat.length;
  if (pat === '*') return allowCatchAll ? 1 : -1;
  if (pat.endsWith('*')) {
    const prefix = pat.slice(0, -1);
    if (prefix.length > 0 && netUpper.startsWith(prefix)) {
      return 1000 + prefix.length;
    }
  }
  if (pat.startsWith('*')) {
    const suffix = pat.slice(1);
    if (suffix.length > 0 && netUpper.endsWith(suffix)) {
      return 500 + suffix.length;
    }
  }
  return -1;
}

function pickBestNumericRecord(
  netUpper: string,
  map?: Record<string, number> | null,
): { value: number; pattern: string } | null {
  if (!map) return null;
  let bestScore = -1;
  let bestVal = 0;
  let bestPat = '';
  for (const [pat, rawVal] of Object.entries(map)) {
    const val = Number(rawVal);
    if (!Number.isFinite(val) || val <= 0) continue;
    const score = matchPatternScore(netUpper, pat, true);
    if (score > bestScore) {
      bestScore = score;
      bestVal = val;
      bestPat = pat;
    }
  }
  return bestScore >= 0 ? { value: bestVal, pattern: bestPat } : null;
}

/**
 * Pair and clamp via inner hole and outer pad diameter against physical annular-ring limits
 * (absolute floor `diameter >= hole + 0.10 mm`, matching JLCPCB 4+L 0.15/0.25 mm min;
 * auto-derives a safe 0.10 mm single-side annular ring when only one side is specified).
 */
export function resolveViaSpecMm(opts: {
  holeMm?: number;
  diameterMm?: number;
  fallbackHoleMm?: number;
  fallbackDiameterMm?: number;
} = {}): { viaHoleMm: number; viaDiameterMm: number; viaHoleNm: number; viaDiameterNm: number } {
  const r4 = (v: number) => Math.round(v * 10000) / 10000;
  const clampHole = (v: number) => r4(Math.max(0.1, Math.min(3.0, v)));
  const clampDiam = (v: number) => r4(Math.max(0.2, Math.min(4.0, v)));

  const hasHole = typeof opts.holeMm === 'number' && Number.isFinite(opts.holeMm) && opts.holeMm > 0;
  const hasDiam = typeof opts.diameterMm === 'number' && Number.isFinite(opts.diameterMm) && opts.diameterMm > 0;
  const fbHole =
    typeof opts.fallbackHoleMm === 'number' && Number.isFinite(opts.fallbackHoleMm) && opts.fallbackHoleMm > 0
      ? clampHole(opts.fallbackHoleMm)
      : 0.3;
  const fbDiam =
    typeof opts.fallbackDiameterMm === 'number' && Number.isFinite(opts.fallbackDiameterMm) && opts.fallbackDiameterMm > 0
      ? clampDiam(opts.fallbackDiameterMm)
      : 0.6;

  let viaHoleMm: number;
  let viaDiameterMm: number;
  if (hasHole && hasDiam) {
    viaHoleMm = clampHole(opts.holeMm!);
    viaDiameterMm = clampDiam(Math.max(viaHoleMm + 0.1, opts.diameterMm!));
  } else if (hasHole) {
    viaHoleMm = clampHole(opts.holeMm!);
    // Pair with standard 0.10 mm single-side annular ring (+0.20 mm total), e.g. 0.20->0.40, 0.30->0.50
    viaDiameterMm = clampDiam(viaHoleMm + 0.2);
  } else if (hasDiam) {
    viaDiameterMm = clampDiam(opts.diameterMm!);
    viaHoleMm = clampHole(Math.min(viaDiameterMm - 0.1, Math.max(0.15, viaDiameterMm - 0.2)));
  } else {
    viaHoleMm = fbHole;
    viaDiameterMm = clampDiam(Math.max(viaHoleMm + 0.1, fbDiam));
  }

  return {
    viaHoleMm,
    viaDiameterMm,
    viaHoleNm: Math.round(viaHoleMm * 1e6),
    viaDiameterNm: Math.round(viaDiameterMm * 1e6),
  };
}

/**
 * Resolve effective per-net trace width, copper clearance, and via inner/outer diameter for Rust `ROUTE3D`
 * and sandbox previews.
 * Priority (trace): explicit per-call `overrideWidthsMm/overrideClearancesMm` (exact > longest glob > `"*"`)
 * > persisted `pcb-constraints.yaml net_rules` (exact match > longest prefix/suffix `*` glob)
 * > smart power-rail default (0.30 mm, 12 mil ~0.9 A @ 1oz ΔT=10°C, fits 1.27 mm SOIC pitch)
 * > general signal default (0.15 mm, 6 mil JLC free high-yield sweet spot).
 * Priority (via): explicit per-call `overrideViaHolesMm/overrideViaDiametersMm` > persisted `net_rules[].via_*`
 * > explicit call scalar `defaultViaHoleMm/defaultViaDiameterMm` > persisted `constraints.default_via_*` > `0.30 / 0.60 mm`.
 */
export function resolveNetRoutingRule(
  netName: string,
  opts: {
    constraints?: PcbConstraints | null;
    overrideWidthsMm?: Record<string, number> | null;
    overrideClearancesMm?: Record<string, number> | null;
    overrideViaHolesMm?: Record<string, number> | null;
    overrideViaDiametersMm?: Record<string, number> | null;
    defaultWidthMm?: number;
    defaultClearanceMm?: number;
    defaultViaHoleMm?: number;
    defaultViaDiameterMm?: number;
    powerDefaultWidthMm?: number;
    usePowerSmartDefault?: boolean;
    /** P0-1: Unified editor + constraints hard floor (never clamps below live editor DRC minimums). */
    effectiveRules?: EffectiveDesignRules | null;
    editorRules?: EditorDesignRules | null;
  } = {},
): ResolvedNetRoutingRule {
  const floorW = Math.max(
    0.08,
    opts.effectiveRules?.minTrackWidthMm ?? opts.editorRules?.minTrackWidthMm ?? 0.08,
  );
  const floorC = Math.max(
    0.08,
    opts.effectiveRules?.minClearanceMm ?? opts.editorRules?.minClearanceMm ?? 0.08,
  );
  const floorViaHole = Math.max(
    0.1,
    opts.effectiveRules?.minViaHoleMm ?? opts.editorRules?.minViaHoleMm ?? 0.1,
  );
  const floorViaDiam = Math.max(
    floorViaHole + 0.1,
    opts.effectiveRules?.minViaDiameterMm ?? opts.editorRules?.minViaDiameterMm ?? 0.2,
  );
  const clampW = (v: number) => Math.round(Math.max(floorW, Math.min(10, v)) * 10000) / 10000;
  const clampC = (v: number) => Math.round(Math.max(floorC, Math.min(5, v)) * 10000) / 10000;
  const defaultWidthMm = clampW(
    Number.isFinite(opts.defaultWidthMm)
      ? opts.defaultWidthMm!
      : (opts.effectiveRules?.defaultTrackWidthMm ?? opts.editorRules?.defaultTrackWidthMm ?? 0.15),
  );
  const defaultClearanceMm = clampC(
    Number.isFinite(opts.defaultClearanceMm)
      ? opts.defaultClearanceMm!
      : (opts.effectiveRules?.defaultClearanceMm ?? opts.editorRules?.minClearanceMm ?? 0.15),
  );
  const powerDefaultWidthMm = clampW(
    Number.isFinite(opts.powerDefaultWidthMm) ? opts.powerDefaultWidthMm! : Math.max(0.3, defaultWidthMm),
  );
  const netUpper = (netName ?? '').trim().toUpperCase();

  // 1. Persisted `pcb-constraints.yaml net_rules` (exact > longest glob)
  let bestRule: PcbConstraints['net_rules'][number] | null = null;
  let bestRuleScore = -1;
  for (const rule of opts.constraints?.net_rules ?? []) {
    const score = matchPatternScore(netUpper, rule.net);
    if (score > bestRuleScore) {
      bestRuleScore = score;
      bestRule = rule;
    }
  }

  // 2. Call-level override maps (`net_widths_mm` / `net_clearances_mm` / `net_via_holes_mm` / `net_via_diameters_mm`)
  const ovW = pickBestNumericRecord(netUpper, opts.overrideWidthsMm);
  const ovC = pickBestNumericRecord(netUpper, opts.overrideClearancesMm);
  const ovViaHole = pickBestNumericRecord(netUpper, opts.overrideViaHolesMm);
  const ovViaDiam = pickBestNumericRecord(netUpper, opts.overrideViaDiametersMm);

  let widthMm = defaultWidthMm;
  let clearanceMm = defaultClearanceMm;
  let source: ResolvedNetRoutingRule['source'] = 'default';
  let matchedPattern: string | undefined;

  if (ovW) {
    widthMm = clampW(ovW.value);
    source = 'override';
    matchedPattern = ovW.pattern;
  } else if (bestRule && typeof bestRule.width_mm === 'number' && Number.isFinite(bestRule.width_mm)) {
    widthMm = clampW(bestRule.width_mm);
    source = 'net_rule';
    matchedPattern = bestRule.net;
  } else if (
    opts.usePowerSmartDefault !== false &&
    netUpper &&
    !GND_NET_RE.test(netUpper) &&
    POWER_RAIL_NET_RE.test(netUpper)
  ) {
    widthMm = powerDefaultWidthMm;
    source = 'power_default';
  }

  if (ovC) {
    clearanceMm = clampC(ovC.value);
    if (source === 'default') {
      source = 'override';
      matchedPattern = ovC.pattern;
    }
  } else if (bestRule && typeof bestRule.clearance_mm === 'number' && Number.isFinite(bestRule.clearance_mm)) {
    clearanceMm = clampC(bestRule.clearance_mm);
  }

  // Resolve board-level fallback via spec -> call scalar default -> per-net rule -> per-net override
  const fbViaHole = Math.max(floorViaHole, opts.effectiveRules?.defaultViaHoleMm ?? opts.editorRules?.defaultViaHoleMm ?? 0.3);
  const fbViaDiam = Math.max(floorViaDiam, fbViaHole + 0.1, opts.effectiveRules?.defaultViaDiameterMm ?? opts.editorRules?.defaultViaDiameterMm ?? 0.6);
  const boardVia = resolveViaSpecMm({
    holeMm: opts.constraints?.default_via_hole_mm,
    diameterMm: opts.constraints?.default_via_diameter_mm,
    fallbackHoleMm: fbViaHole,
    fallbackDiameterMm: fbViaDiam,
  });
  const hasBoardVia =
    opts.constraints?.default_via_hole_mm !== undefined || opts.constraints?.default_via_diameter_mm !== undefined;
  const hasCallVia =
    (typeof opts.defaultViaHoleMm === 'number' && Number.isFinite(opts.defaultViaHoleMm)) ||
    (typeof opts.defaultViaDiameterMm === 'number' && Number.isFinite(opts.defaultViaDiameterMm));
  const callVia = hasCallVia
    ? resolveViaSpecMm({
        holeMm: opts.defaultViaHoleMm,
        diameterMm: opts.defaultViaDiameterMm,
        fallbackHoleMm: boardVia.viaHoleMm,
        fallbackDiameterMm: boardVia.viaDiameterMm,
      })
    : boardVia;

  let viaResolved = callVia;
  let viaSource: ResolvedNetRoutingRule['viaSource'] = hasCallVia
    ? 'call_default'
    : hasBoardVia
      ? 'board_default'
      : 'default';

  const hasRuleVia =
    (typeof bestRule?.via_hole_mm === 'number' && Number.isFinite(bestRule.via_hole_mm)) ||
    (typeof bestRule?.via_diameter_mm === 'number' && Number.isFinite(bestRule.via_diameter_mm));
  if (ovViaHole || ovViaDiam) {
    viaResolved = resolveViaSpecMm({
      holeMm: ovViaHole?.value ?? (hasRuleVia ? bestRule?.via_hole_mm : undefined),
      diameterMm: ovViaDiam?.value ?? (hasRuleVia ? bestRule?.via_diameter_mm : undefined),
      fallbackHoleMm: callVia.viaHoleMm,
      fallbackDiameterMm: callVia.viaDiameterMm,
    });
    viaSource = 'override';
  } else if (hasRuleVia) {
    viaResolved = resolveViaSpecMm({
      holeMm: bestRule?.via_hole_mm,
      diameterMm: bestRule?.via_diameter_mm,
      fallbackHoleMm: callVia.viaHoleMm,
      fallbackDiameterMm: callVia.viaDiameterMm,
    });
    viaSource = 'net_rule';
  }

  // Enforce P0-1 editor minimum via hole / outer diameter floor across all precedence tiers
  const enforcedViaHoleMm = Math.round(Math.max(floorViaHole, viaResolved.viaHoleMm) * 10000) / 10000;
  const enforcedViaDiamMm =
    Math.round(Math.max(floorViaDiam, enforcedViaHoleMm + 0.1, viaResolved.viaDiameterMm) * 10000) / 10000;

  return {
    widthMm,
    clearanceMm,
    widthNm: Math.round(widthMm * 1e6),
    clearanceNm: Math.round(clearanceMm * 1e6),
    source,
    ...(matchedPattern ? { matchedPattern } : {}),
    ...(bestRule?.impedance_ohm !== undefined ? { impedanceOhm: bestRule.impedance_ohm } : {}),
    ...(bestRule?.diff_gap_mm !== undefined ? { diffGapMm: bestRule.diff_gap_mm } : {}),
    viaDiameterMm: enforcedViaDiamMm,
    viaHoleMm: enforcedViaHoleMm,
    viaDiameterNm: Math.round(enforcedViaDiamMm * 1e6),
    viaHoleNm: Math.round(enforcedViaHoleMm * 1e6),
    viaSource,
  };
}

/**
 * Project persisted `assembly_clearances` from `.eda-agent/pcb-constraints.yaml`
 * onto `Scene.assembly` for parts present in the current captured PCB scene.
 */
export function resolveAssemblyForScene(
  scene: Scene,
  constraints: PcbConstraints | null | undefined,
): NonNullable<Scene['assembly']> {
  if (!constraints?.assembly_clearances.length) return [];
  const partByRef = new Map<string, string>();
  for (const p of scene.parts) {
    partByRef.set(p.ref.toUpperCase(), p.ref);
  }
  const out: NonNullable<Scene['assembly']> = [];
  for (const item of constraints.assembly_clearances) {
    const exactRef = partByRef.get(item.ref.toUpperCase());
    if (!exactRef) continue;
    if (!item.edges_mm.some((v) => v > 0)) continue;
    out.push({ ref: exactRef, edges: [...item.edges_mm] });
  }
  return out.sort((a, b) => a.ref.localeCompare(b.ref, 'en', { numeric: true }));
}

// ---------------------------------------------------------------------------
// Stage 3 -> Stage 4 Compressed Module Digest (`.eda-agent/pcb-modules/*.yaml`)
// ---------------------------------------------------------------------------

function safeModuleFileName(moduleId: string): string {
  return moduleId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'module';
}

export function savePcbModuleDigest(
  workspaceDir: string,
  input: unknown,
): { yamlPath: string; relativePath: string; digest: PcbModuleDigest; yamlText: string } {
  const digest = PcbModuleDigestSchema.parse(input);
  const fileName = `${safeModuleFileName(digest.module_id)}.yaml`;
  const dir = path.join(workspaceDir, PCB_MODULES_DIR_REL);
  fs.mkdirSync(dir, { recursive: true });
  const yamlPath = path.join(dir, fileName);
  const yamlText = stringifyPcbModuleDigestYaml(digest);
  fs.writeFileSync(yamlPath, yamlText, 'utf8');
  return {
    yamlPath,
    relativePath: `${PCB_MODULES_DIR_REL}/${fileName}`,
    digest,
    yamlText,
  };
}

export function readPcbModuleDigest(workspaceDir: string, moduleId: string): PcbModuleDigest | null {
  const fileName = `${safeModuleFileName(moduleId)}.yaml`;
  const filePath = path.join(workspaceDir, PCB_MODULES_DIR_REL, fileName);
  if (!fs.existsSync(filePath)) return null;
  try {
    return parsePcbModuleDigestYaml(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

export function listPcbModuleDigests(workspaceDir: string): PcbModuleDigest[] {
  const dir = path.join(workspaceDir, PCB_MODULES_DIR_REL);
  if (!fs.existsSync(dir)) return [];
  const out: PcbModuleDigest[] = [];
  for (const entry of fs.readdirSync(dir).sort()) {
    if (!entry.endsWith('.yaml') && !entry.endsWith('.yml')) continue;
    try {
      const parsed = parsePcbModuleDigestYaml(fs.readFileSync(path.join(dir, entry), 'utf8'));
      out.push(parsed);
    } catch {
      /* ignore malformed yaml */
    }
  }
  return out;
}

function inferDirection(dx: number, dy: number): PcbDirection {
  if (Math.abs(dx) >= Math.abs(dy)) {
    return dx >= 0 ? 'right' : 'left';
  }
  return dy >= 0 ? 'top' : 'bottom';
}

export function buildModuleDigestFromReview(args: {
  moduleId: string;
  anchorLayer: number;
  review: Review;
  brief?: PcbBrief | null;
  constraints?: PcbConstraints | null;
  copper?: CopperPreview | null;
  extraNotes?: string[];
}): PcbModuleDigest {
  const { moduleId, anchorLayer, review, brief, constraints, copper, extraNotes } = args;
  const toMm = (nm: number) => round2(nm / 1_000_000);
  const boxes = [
    review.anchor.bounds,
    ...review.moves.map((m) => m.bounds),
    ...(review.assembly ?? []).flatMap((a) => (a.bounds ? [a.bounds] : [])),
  ];
  const min_x = toMm(Math.min(...boxes.map((b) => b.minXNm)));
  const min_y = toMm(Math.min(...boxes.map((b) => b.minYNm)));
  const max_x = toMm(Math.max(...boxes.map((b) => b.maxXNm)));
  const max_y = toMm(Math.max(...boxes.map((b) => b.maxYNm)));

  const briefNetMap = new Map(
    (brief?.nets ?? []).map((n) => [n.name, { signal_class: n.signal_class, priority: n.priority, note: n.route_note }]),
  );
  const layerSide: 'top' | 'bottom' = anchorLayer === 2 ? 'bottom' : 'top';
  const anchorCenterX = (review.anchor.bounds.minXNm + review.anchor.bounds.maxXNm) / 2;
  const anchorCenterY = (review.anchor.bounds.minYNm + review.anchor.bounds.maxYNm) / 2;

  const exit_ports: PcbModuleDigest['exit_ports'] = [];
  const seenExit = new Set<string>();
  for (const r of review.routes ?? []) {
    if (r.kind !== 'exit' || !r.points.length) continue;
    const key = `${r.ref}.${r.pin}::${r.net}`;
    if (seenExit.has(key)) continue;
    seenExit.add(key);
    const start = r.points[0];
    const end = r.points[r.points.length - 1];
    const dx = end.xNm - start.xNm || start.xNm - anchorCenterX;
    const dy = end.yNm - start.yNm || start.yNm - anchorCenterY;
    const meta = briefNetMap.get(r.net) ?? classifyNetHeuristic(r.net);
    const routeNote = 'note' in meta && typeof meta.note === 'string' ? meta.note : undefined;
    exit_ports.push({
      net: r.net,
      signal_class: meta.signal_class,
      ref: r.ref,
      pin: r.pin,
      x_mm: toMm(end.xNm),
      y_mm: toMm(end.yNm),
      layer: layerSide,
      exit_dir: inferDirection(dx, dy),
      priority: meta.priority,
      clearance_ok: !r.reason,
      ...(r.reason ? { note: `外引受阻：${r.reason}` } : routeNote ? { note: routeNote } : {}),
    });
  }

  const localRoutes = (review.routes ?? []).filter((r) => r.kind === 'local');
  const connectedLocalNets = [
    ...new Set(localRoutes.filter((r) => !r.reason).map((r) => r.net)),
  ];
  const unresolvedNets = [
    ...new Set([
      ...(review.routes ?? []).filter((r) => Boolean(r.reason)).map((r) => r.net),
      ...(copper?.segments ?? []).filter((s) => s.status === 'unsupported').map((s) => s.net),
    ]),
  ];
  const preservedCopperCount = (copper?.segments ?? []).filter((s) => s.status === 'proposed').length;

  const moveRefs = new Set([review.anchor.ref.toUpperCase(), ...review.moves.map((m) => m.ref.toUpperCase())]);
  const human_notes: string[] = [];
  for (const l of constraints?.locked_refs ?? []) {
    if (moveRefs.has(l.ref.toUpperCase())) {
      human_notes.push(`锁定 ${l.ref}${l.reason ? `（${l.reason}）` : ''}`);
    }
  }
  for (const a of constraints?.assembly_clearances ?? []) {
    if (moveRefs.has(a.ref.toUpperCase())) {
      human_notes.push(`装配留空 ${a.ref} [${a.edges_mm.join(', ')}] mm${a.reason ? `（${a.reason}）` : ''}`);
    }
  }
  for (const note of extraNotes ?? []) {
    const trimmed = note.trim();
    if (trimmed) human_notes.push(trimmed);
  }

  return PcbModuleDigestSchema.parse({
    module_id: moduleId,
    anchor_ref: review.anchor.ref,
    occupied_bbox_mm: { min_x, min_y, max_x, max_y },
    exit_ports,
    local_copper_status: {
      placed_count: review.moves.length,
      connected_local_nets: connectedLocalNets,
      unresolved_nets: unresolvedNets,
      preserved_copper_count: preservedCopperCount,
    },
    human_notes,
  });
}

// ---------------------------------------------------------------------------
// Non-intrusive Chat -> Workbench Proposal Queue (30-min TTL)
// ---------------------------------------------------------------------------

export interface ChatProposalCopperSummary {
  proposedCount: number;
  unsupportedCount: number;
  exits: number;
  unresolvedExits: number;
  proposedNets: string[];
  widthMm: number;
  checkedAt: number;
}

export interface ChatPcbProposal {
  id: string;
  session: string;
  ticket: string;
  anchorRef: string;
  createdAt: number;
  expiresAt: number;
  kind: 'inspection' | 'trial_edit';
  summary: string;
  reason?: string;
  edit?: Edit;
  edits?: Edit[];
  parentProposalId?: string;
  sourceSessionId?: string;
  /** Daemon-internal snapshot for multi-step chaining & M4b copper preview; never serialized to browser. */
  planSnapshot?: unknown;
  /** Number of remaining temporary overlap conflicts in intermediate non-Klotski sandbox steps. */
  pendingCollisionsCount?: number;
  /** True only when the proposal has zero overlaps and passes final clearance validation. */
  readyToAdopt?: boolean;
  copperSummary?: ChatProposalCopperSummary;
  metricsDiff?: ReviewMetricsDiff;
  warning?: string;
  degradations: DegradationIssue[];
  previewPngBase64?: string;
  status: 'pending' | 'dismissed' | 'applied';
}

export function createChatProposalStore(ttlMs = 30 * 60_000) {
  const store = new Map<string, ChatPcbProposal>();

  const prune = () => {
    const now = Date.now();
    for (const [id, item] of store) {
      if (item.expiresAt <= now) store.delete(id);
    }
  };

  return {
    add(input: Omit<ChatPcbProposal, 'id' | 'createdAt' | 'expiresAt' | 'status'>): ChatPcbProposal {
      prune();
      const now = Date.now();
      const item: ChatPcbProposal = {
        ...input,
        id: randomUUID(),
        createdAt: now,
        expiresAt: now + ttlMs,
        status: 'pending',
      };
      store.set(item.id, item);
      // Keep at most 20 recent proposals per session
      const forSession = [...store.values()]
        .filter((p) => p.session === item.session)
        .sort((a, b) => b.createdAt - a.createdAt);
      for (const stale of forSession.slice(20)) {
        store.delete(stale.id);
      }
      return item;
    },
    list(session?: string): ChatPcbProposal[] {
      prune();
      return [...store.values()]
        .filter((p) => p.status === 'pending' && (!session || p.session === session))
        .sort((a, b) => b.createdAt - a.createdAt);
    },
    get(id: string): ChatPcbProposal | null {
      prune();
      return store.get(id) ?? null;
    },
    dismiss(id: string): boolean {
      prune();
      const item = store.get(id);
      if (!item) return false;
      item.status = 'dismissed';
      return true;
    },
    markApplied(id: string): boolean {
      prune();
      const item = store.get(id);
      if (!item) return false;
      item.status = 'applied';
      return true;
    },
    attachCopper(id: string, copperSummary: ChatProposalCopperSummary): boolean {
      prune();
      const item = store.get(id);
      if (!item) return false;
      item.copperSummary = copperSummary;
      return true;
    },
  };
}
