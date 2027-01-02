import crypto from 'node:crypto';
import { auditSceneIcStreetDensity } from '../blockSynthesizer.js';
import { applyPatchToSceneInMemory } from '../localDifftest.js';
import { isGndNetName } from '../localStageService.js';
import type { ModuleBlock, PlacedModuleBlock } from '../moduleBlock.js';
import { normalizeRefKey, type PcbPatch } from '../pcbPatch.js';
import { resolveDefaultRoutingLayers, type Scene } from '../scene.js';
import { planIncrementalNetConnections } from './patchBuilders.js';

export const digest = (value: unknown) =>
  crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24);
const mm = (nm: number) => Math.round(nm / 1e5) / 10;

// Ignore primitive IDs for cycle detection. Recreating identical copper is not progress.
export function routingStamp(scene: Scene, includeIds = false) {
  const rows = (items: unknown[]) => items.map(item => JSON.stringify(item)).sort();
  const exact = new Set((scene.tracks ?? []).map(t => t.id));
  return digest([
    scene.target?.project, scene.target?.pcb, scene.board, scene.boardPolygon, scene.boardHoles, scene.copperLayers,
    rows(scene.parts.map(p => [p.ref, p.layer, p.rotation, p.xNm, p.yNm, p.fixed, p.addIntoBom,
      rows(p.pins.map(pin => [pin.number, pin.net, pin.layer, pin.xNm, pin.yNm, pin.bounds]))])),
    rows((scene.tracks ?? []).map(t => [includeIds && t.id, t.net, t.layer, t.widthNm,
      ...[[t.a.xNm, t.a.yNm], [t.b.xNm, t.b.yNm]].sort()])),
    rows((scene.vias ?? []).map(v => [includeIds && v.id, v.net, v.xNm, v.yNm, v.holeNm, v.diameterNm])),
    rows((scene.obstacles ?? []).filter(o => !['Line', 'Track'].includes(o.type) || !exact.has(o.id))
      .map(o => [includeIds && o.id, o.type, o.layer, o.net, o.bounds])),
    rows((scene.pours ?? []).map(p => [includeIds && p.id, p.layer, p.net, p.bounds])),
  ]);
}

/** Count remaining connections (not names) over the same set of board nets at every size. */
export function measureRouting(scene: Scene, captureIslands = false) {
  const padIslands = captureIslands ? new Map<string, { name: string; id: string }[][]>() : undefined;
  const nets = new Set<string>();
  for (const p of scene.parts) {
    for (const pin of p.pins) {
      const net = pin.net?.trim();
      if (net && !isGndNetName(net)) nets.add(net);
    }
  }
  const plan = planIncrementalNetConnections(scene, [...nets], {
    padIslands,
    effectiveLayers: resolveDefaultRoutingLayers(scene),
    defaultWidthMm: 0.15, defaultClearanceMm: 0.15, usePowerSmartDefault: false, incremental: true,
  });
  const open = new Map<string, number>();
  for (const c of plan.connections) open.set(c.net, (open.get(c.net) ?? 0) + 1);
  return {
    scene, open, padIslands,
    metrics: {
      non_gnd: plan.connections.length,
      open_nets: open.size,
      open_span_mm: mm(plan.connections.reduce((sum, c) =>
        sum + Math.hypot(c.fromPt.xNm - c.toPt.xNm, c.fromPt.yNm - c.toPt.yNm), 0)),
      tracks: scene.tracks?.length ?? 0,
      vias: scene.vias?.length ?? scene.obstacles?.filter(o => o.type === 'Via').length ?? 0,
      length_mm: mm((scene.tracks ?? []).reduce((sum, t) =>
        sum + Math.hypot(t.a.xNm - t.b.xNm, t.a.yNm - t.b.yNm), 0)),
    },
  };
}

export type RoutingMeasurement = ReturnType<typeof measureRouting>;

// This is an estimate from the copper graph, never a DRC or pack certificate.
// Keep the denominator fixed even for ambiguous terminals and unfinished trees.
export function boardProgress({scene,open}:RoutingMeasurement) {
  const counts=new Map<string,number>();
  const owners=new Map<string,string>();
  const ambiguous=new Set<string>();
  const b = scene.board;
  for (const part of scene.parts) {
    // Match measureRouting/planIncrementalNetConnections: skip out-of-board DNP parts.
    if (part.addIntoBom === false && b &&
        (part.xNm < b.minXNm || part.xNm > b.maxXNm || part.yNm < b.minYNm || part.yNm > b.maxYNm)) {
      continue;
    }
    for (const pin of part.pins) {
      const net=pin.net?.trim();
      if (!net) continue;
      const key=part.ref.trim().toUpperCase()+'.'+pin.number;
      const previous=owners.get(key);
      if (previous) ambiguous.add(previous);
      if (previous || !part.ref.trim() || !pin.number?.trim()) ambiguous.add(net);
      owners.set(key,net);
      counts.set(net,(counts.get(net)??0)+1);
    }
  }
  let required=0,closed=0,partial=0,unknown=0,ground=0;
  for (const [net,size] of counts) {
    const n=size-1;
    if (isGndNetName(net)) { ground+=n; continue; }
    required+=n;
    if (ambiguous.has(net)) unknown+=n;
    else if (!open.has(net)) closed+=n;
    else partial+=Math.max(0,n-open.get(net)!);
  }
  return {non_gnd_required:required,whole_net_connections:closed,partial_connections:partial,
    ambiguous_demand:unknown,ground_demand:ground};
}

export function measureCandidate(scene: Scene, patch: PcbPatch, before = measureRouting(scene)) {
  const after = measureRouting(applyPatchToSceneInMemory(scene, patch), Boolean(before.padIslands));
  const delta = after.metrics.non_gnd - before.metrics.non_gnd;
  const reopened = [...after.open].filter(([net, n]) => n > (before.open.get(net) ?? 0));
  return {
    before, after, diff: { before: before.metrics.non_gnd, after: after.metrics.non_gnd, delta },
    reopened: reopened.map(([net]) => net),
  };
}

export type RoutingCandidate = ReturnType<typeof measureCandidate>;

type PinGroups = Map<string, Array<{ key: string; x: number; y: number }>>;
type Rotation = {
  block: string; pinned: boolean; edge?: string | null; keys: Set<string>;
  x2: number; y2: number; target?: number;
};

// Use actual variant origins when ranking packed ports. After live edits there
// may be no rigid variant left, so use the center of each current group instead.
export function packRotations(placed: PlacedModuleBlock[], lockedRefs: string[]) {
  const locked = new Set(lockedRefs.map(normalizeRefKey));
  const pins: PinGroups = new Map();
  const choices: Rotation[] = [];
  for (const b of placed) {
    for (const port of b.ports) {
      const net = port.net.trim();
      if (!net || isGndNetName(net)) continue;
      const group = pins.get(net) ?? [];
      group.push({ key: b.blockId, x: port.worldXMm * 1e6, y: port.worldYMm * 1e6 });
      pins.set(net, group);
    }
    if (b.partsWorld.some(p => locked.has(normalizeRefKey(p.ref)))) continue;
    choices.push({
      block: b.blockId, pinned: b.pinned, edge: b.edgePreference, keys: new Set([b.blockId]),
      x2: b.originXMm * 2e6, y2: b.originYMm * 2e6, target: (b.rotationDeg + 180) % 360,
    });
  }
  return rankRotations(pins, choices);
}

export function layoutOptions(scene: Scene, lockedRefs: string[], blocks: ModuleBlock[]) {
  const audit = auditSceneIcStreetDensity(scene);
  const locked = new Set(lockedRefs.map(normalizeRefKey));
  const parts = new Map(scene.parts.map(p => [normalizeRefKey(p.ref), p]));
  for (const [key, p] of parts) if (p.fixed) locked.add(key);
  const movable = (ref: string) => !locked.has(normalizeRefKey(ref));
  const pins: PinGroups = new Map();
  for (const [key, part] of parts) {
    for (const pin of part.pins) {
      const net = pin.net?.trim();
      if (!net || isGndNetName(net)) continue;
      const group = pins.get(net) ?? [];
      group.push({ key, x: pin.xNm, y: pin.yNm });
      pins.set(net, group);
    }
  }
  const choices: Rotation[] = [];
  for (const block of blocks) {
    if (!Array.isArray(block.refs)) continue;
    const keys = new Set(block.refs.map(normalizeRefKey));
    if (!keys.size || [...keys].some(k => !parts.has(k) || locked.has(k))) continue;
    const bounds = [...keys].map(k => parts.get(k)!.bounds);
    const x2 = Math.min(...bounds.map(b => b.minXNm)) + Math.max(...bounds.map(b => b.maxXNm));
    const y2 = Math.min(...bounds.map(b => b.minYNm)) + Math.max(...bounds.map(b => b.maxYNm));
    choices.push({
      block: block.blockId, pinned: Boolean(block.pinnedWorldPosMm), edge: block.edgePreference, keys, x2, y2,
    });
  }
  return {
    ...streetOptions(scene, audit, movable),
    rotations: rankRotations(pins, choices),
  };
}

// Compare half-perimeter wire length across all external nets, even routed ones.
// This is a ranking proxy only. Every option needs repacking and rule checks.
function rankRotations(pins: PinGroups, choices: Rotation[]) {
  const span = (xs: number[]) => Math.max(...xs) - Math.min(...xs);
  const rotations = [];
  for (const { block, pinned, edge, keys, x2, y2, target } of choices) {
    const changes = [];
    for (const [net, group] of pins) {
      if (!group.some(p => keys.has(p.key)) || group.every(p => keys.has(p.key))) continue;
      const before = span(group.map(p => p.x)) + span(group.map(p => p.y));
      const after = span(group.map(p => keys.has(p.key) ? x2 - p.x : p.x)) +
        span(group.map(p => keys.has(p.key) ? y2 - p.y : p.y));
      changes.push({ net, delta: after - before });
    }
    const saving = -changes.reduce((sum, c) => sum + c.delta, 0);
    if (saving < 1e6) continue;
    changes.sort((a, b) => a.delta - b.delta);
    rotations.push({
      block, rotate_deg: 180, target_deg: target, center_mm: [mm(x2 / 2), mm(y2 / 2)],
      pinned, edge: edge ?? undefined,
      external_nets: changes.length, hpwl_saved_mm: mm(saving),
      shorter: changes.filter(c => c.delta < 0).slice(0, 3).map(c => c.net),
      longer: changes.filter(c => c.delta > 0).reverse().slice(0, 3)
        .map(c => ({ net: c.net, extra_mm: mm(c.delta) })),
    });
  }
  return rotations.sort((a, b) => b.hpwl_saved_mm - a.hpwl_saved_mm).slice(0, 3);
}

function streetOptions(scene: Scene, audit: ReturnType<typeof auditSceneIcStreetDensity>, movable: (ref: string) => boolean) {
  const utilization = audit.boardUtilizationPct ?? 0;
  const scale = Math.sqrt(utilization / 60);
  return {
    utilization_pct: audit.boardUtilizationPct, tight_gaps: audit.tightStreetCount,
    gaps: audit.tightStreets.slice(0, 3).map(g => ({
      between: [g.refA, g.refB], movable: [g.refA, g.refB].filter(movable),
      gap_mm: g.gapMm, target_mm: g.recommendedStreetMm,
    })),
    move_aside: audit.passivesBlockingStreets.filter(movable).slice(0, 6),
    ...(utilization >= 70 && audit.tightStreetCount && !scene.outlineMissing && (scene.boardOutlineKind ?? 'rect') === 'rect' ? {
      // Bounding-box occupancy is approximate. Never edit an outline from this estimate.
      resize_proposal: {
        requires_user_confirmation: true, target_utilization_pct: 60,
        width_mm: Math.ceil((scene.board.maxXNm - scene.board.minXNm) / 1e6 * scale),
        height_mm: Math.ceil((scene.board.maxYNm - scene.board.minYNm) / 1e6 * scale),
      },
    } : {}),
  };
}
