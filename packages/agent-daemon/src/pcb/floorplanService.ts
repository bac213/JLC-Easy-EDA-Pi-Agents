import fs from 'node:fs';
import path from 'node:path';
import { stringify as stringifyYaml } from 'yaml';
import {
  PcbFloorplanSchema,
  parsePcbFloorplanYaml,
  stringifyPcbFloorplanYaml,
  type PcbBrief,
  type PcbFloorplan,
  type PcbModuleDigest,
  type PcbPriority,
  type PcbSignalClass,
} from '@eda-pi/protocol';
import { classifyNetHeuristic } from './briefStore.js';
import { listPcbModuleDigests } from './localStageService.js';
import type { Scene } from './scene.js';
import { ground } from './signalPaths.js';

export const PCB_FLOORPLAN_YAML_REL = '.eda-agent/pcb-floorplan.yaml';
export const PCB_FLOORPLAN_MD_REL = '.eda-agent/pcb-floorplan.md';
export const PCB_TRUNK_SUMMARY_YAML_REL = '.eda-agent/pcb-trunk-summary.yaml';

const round2 = (n: number) => Math.round(n * 100) / 100;

const SIGNAL_WEIGHT: Record<PcbSignalClass, number> = {
  clock: 5,
  diff_pair: 5,
  high_speed: 4,
  analog_sensitive: 4,
  power_rail: 3,
  reset_ctrl: 2,
  gpio: 1,
  misc: 1,
  power_gnd: 0,
};

const PRIO_RANK: Record<PcbPriority, number> = {
  critical: 0,
  high: 1,
  normal: 2,
  low: 3,
};

// ---------------------------------------------------------------------------
// Geometry Helpers (mm coordinates for macro floorplanning & trunk routing)
// ---------------------------------------------------------------------------

interface PtMm {
  x: number;
  y: number;
}

interface BoxMm {
  min_x: number;
  min_y: number;
  max_x: number;
  max_y: number;
}

function orient2d(a: PtMm, b: PtMm, c: PtMm): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

/** True iff two open segments (a,b) and (c,d) properly cross each other. */
export function segmentsProperlyCross(a: PtMm, b: PtMm, c: PtMm, d: PtMm): boolean {
  const eps = 1e-4;
  if (
    Math.max(a.x, b.x) < Math.min(c.x, d.x) - eps ||
    Math.max(c.x, d.x) < Math.min(a.x, b.x) - eps ||
    Math.max(a.y, b.y) < Math.min(c.y, d.y) - eps ||
    Math.max(c.y, d.y) < Math.min(a.y, b.y) - eps
  ) {
    return false;
  }
  const o1 = orient2d(a, b, c);
  const o2 = orient2d(a, b, d);
  const o3 = orient2d(c, d, a);
  const o4 = orient2d(c, d, b);
  return ((o1 > eps && o2 < -eps) || (o1 < -eps && o2 > eps)) &&
    ((o3 > eps && o4 < -eps) || (o3 < -eps && o4 > eps));
}

function boxesOverlap(a: BoxMm, b: BoxMm, margin = 0): boolean {
  return !(
    a.max_x + margin <= b.min_x ||
    b.max_x + margin <= a.min_x ||
    a.max_y + margin <= b.min_y ||
    b.max_y + margin <= a.min_y
  );
}

function segmentIntersectsBox(a: PtMm, b: PtMm, box: BoxMm, margin = 0): boolean {
  const x0 = box.min_x - margin;
  const y0 = box.min_y - margin;
  const x1 = box.max_x + margin;
  const y1 = box.max_y + margin;
  if (Math.max(a.x, b.x) <= x0 || Math.min(a.x, b.x) >= x1 || Math.max(a.y, b.y) <= y0 || Math.min(a.y, b.y) >= y1) {
    return false;
  }
  const inside = (p: PtMm) => p.x > x0 && p.x < x1 && p.y > y0 && p.y < y1;
  if (inside(a) || inside(b)) return true;
  const sw: PtMm = { x: x0, y: y0 };
  const se: PtMm = { x: x1, y: y0 };
  const ne: PtMm = { x: x1, y: y1 };
  const nw: PtMm = { x: x0, y: y1 };
  return (
    segmentsProperlyCross(a, b, sw, se) ||
    segmentsProperlyCross(a, b, se, ne) ||
    segmentsProperlyCross(a, b, ne, nw) ||
    segmentsProperlyCross(a, b, nw, sw)
  );
}

// ---------------------------------------------------------------------------
// Stage 2: Topology Matrix, Power Tree & Macro Crossing Analysis
// ---------------------------------------------------------------------------

export interface ModuleCouplingEdge {
  from_module: string;
  to_module: string;
  nets: string[];
  signal_classes: PcbSignalClass[];
  critical_net_count: number;
  weight_score: number;
}

export interface PowerTreeBranch {
  rail: string;
  modules: string[];
  source_candidates: string[];
  consumer_modules: string[];
  pin_count: number;
}

export interface TopologyMatrixResult {
  modules: Array<{
    id: string;
    name: string;
    anchor_refs: string[];
    isolation_domain?: string;
    power_domains: string[];
    total_coupling_weight: number;
    neighbor_modules: string[];
  }>;
  coupling_edges: ModuleCouplingEdge[];
  power_tree: PowerTreeBranch[];
  board_mm?: { min_x: number; min_y: number; max_x: number; max_y: number; width: number; height: number };
  current_macro_crossings?: Array<{
    edge_a: string;
    edge_b: string;
    shared_weight: number;
  }>;
}

export function computeTopologyMatrix(
  brief: PcbBrief,
  scene?: Scene | null,
): TopologyMatrixResult {
  const refToModule = new Map<string, string>();
  const moduleIds = new Set<string>();
  for (const mod of brief.modules) {
    moduleIds.add(mod.id);
    for (const ref of mod.anchor_refs) {
      refToModule.set(ref.toUpperCase(), mod.id);
    }
  }
  for (const p of brief.decoupling_and_peripherals) {
    const targetMod = refToModule.get(p.target_ic.toUpperCase());
    if (targetMod && !refToModule.has(p.ref.toUpperCase())) {
      refToModule.set(p.ref.toUpperCase(), targetMod);
    }
  }

  const netMeta = new Map<string, { signal_class: PcbSignalClass; priority: PcbPriority }>();
  for (const n of brief.nets) {
    netMeta.set(n.name, { signal_class: n.signal_class, priority: n.priority });
  }

  // Collect module membership per net from BOTH brief.nets AND live scene pins
  const netModules = new Map<string, Set<string>>();
  const netPinCount = new Map<string, number>();

  const addPinRef = (net: string, refPin: string) => {
    if (!net || ground.test(net)) return;
    const ref = refPin.split('.')[0]?.trim().toUpperCase();
    if (!ref) return;
    const mod = refToModule.get(ref);
    if (mod) {
      const set = netModules.get(net) ?? new Set<string>();
      set.add(mod);
      netModules.set(net, set);
    }
    netPinCount.set(net, (netPinCount.get(net) ?? 0) + 1);
  };

  for (const n of brief.nets) {
    if (n.source_pin) addPinRef(n.name, n.source_pin);
    for (const rp of n.sink_pins) addPinRef(n.name, rp);
    for (const mid of n.module_ids) {
      if (!ground.test(n.name) && moduleIds.has(mid)) {
        const set = netModules.get(n.name) ?? new Set<string>();
        set.add(mid);
        netModules.set(n.name, set);
      }
    }
  }
  for (const pf of brief.pin_functions) {
    if (pf.net) addPinRef(pf.net, pf.ref);
  }
  if (scene) {
    for (const part of scene.parts) {
      for (const pin of part.pins) {
        if (pin.net) addPinRef(pin.net, part.ref);
      }
    }
  }
  for (const mod of brief.modules) {
    for (const rail of mod.power_domains) {
      if (!rail || ground.test(rail)) continue;
      const set = netModules.get(rail) ?? new Set<string>();
      set.add(mod.id);
      netModules.set(rail, set);
    }
  }

  // Build pairwise inter-module coupling matrix
  const edgeMap = new Map<
    string,
    { from: string; to: string; nets: Set<string>; classes: Set<PcbSignalClass>; critical: number; weight: number }
  >();
  const powerTree: PowerTreeBranch[] = [];

  for (const [net, modsSet] of netModules) {
    const meta = netMeta.get(net) ?? classifyNetHeuristic(net);
    const mods = [...modsSet].sort();
    if (meta.signal_class === 'power_rail') {
      const sourceCandidates = brief.modules
        .filter(
          (m) =>
            modsSet.has(m.id) &&
            /power|psu|buck|ldo|reg|pmic|usb|in|电源/i.test(
              `${m.id} ${m.name} ${m.role ?? ''} ${m.isolation_note ?? ''}`,
            ),
        )
        .map((m) => m.id);
      const consumerModules = mods.filter((id) => !sourceCandidates.includes(id));
      powerTree.push({
        rail: net,
        modules: mods,
        source_candidates: sourceCandidates,
        consumer_modules: consumerModules.length ? consumerModules : mods,
        pin_count: netPinCount.get(net) ?? mods.length,
      });
    }
    if (mods.length < 2) continue;
    const w = SIGNAL_WEIGHT[meta.signal_class] + (meta.priority === 'critical' ? 3 : meta.priority === 'high' ? 1 : 0);
    for (let i = 0; i < mods.length; i++) {
      for (let j = i + 1; j < mods.length; j++) {
        const key = `${mods[i]}::${mods[j]}`;
        const cur = edgeMap.get(key) ?? {
          from: mods[i],
          to: mods[j],
          nets: new Set<string>(),
          classes: new Set<PcbSignalClass>(),
          critical: 0,
          weight: 0,
        };
        cur.nets.add(net);
        cur.classes.add(meta.signal_class);
        if (meta.priority === 'critical' || meta.signal_class === 'clock' || meta.signal_class === 'diff_pair') {
          cur.critical++;
        }
        cur.weight += w;
        edgeMap.set(key, cur);
      }
    }
  }

  const coupling_edges: ModuleCouplingEdge[] = [...edgeMap.values()]
    .map((e) => ({
      from_module: e.from,
      to_module: e.to,
      nets: [...e.nets].sort(),
      signal_classes: [...e.classes],
      critical_net_count: e.critical,
      weight_score: e.weight,
    }))
    .sort((a, b) => b.weight_score - a.weight_score || a.from_module.localeCompare(b.from_module));

  const modWeight = new Map<string, number>();
  const modNeighbors = new Map<string, Set<string>>();
  for (const e of coupling_edges) {
    modWeight.set(e.from_module, (modWeight.get(e.from_module) ?? 0) + e.weight_score);
    modWeight.set(e.to_module, (modWeight.get(e.to_module) ?? 0) + e.weight_score);
    (modNeighbors.get(e.from_module) ?? modNeighbors.set(e.from_module, new Set()).get(e.from_module)!).add(e.to_module);
    (modNeighbors.get(e.to_module) ?? modNeighbors.set(e.to_module, new Set()).get(e.to_module)!).add(e.from_module);
  }

  const modules = brief.modules.map((m) => ({
    id: m.id,
    name: m.name,
    anchor_refs: m.anchor_refs,
    ...(m.isolation_note ? { isolation_domain: m.isolation_note } : {}),
    power_domains: m.power_domains,
    total_coupling_weight: modWeight.get(m.id) ?? 0,
    neighbor_modules: [...(modNeighbors.get(m.id) ?? [])].sort(),
  }));

  let board_mm: TopologyMatrixResult['board_mm'];
  let current_macro_crossings: TopologyMatrixResult['current_macro_crossings'];
  if (scene) {
    const b = scene.board;
    board_mm = {
      min_x: round2(b.minXNm / 1e6),
      min_y: round2(b.minYNm / 1e6),
      max_x: round2(b.maxXNm / 1e6),
      max_y: round2(b.maxYNm / 1e6),
      width: round2((b.maxXNm - b.minXNm) / 1e6),
      height: round2((b.maxYNm - b.minYNm) / 1e6),
    };
    const modCentroid = new Map<string, PtMm>();
    for (const m of brief.modules) {
      const pts = m.anchor_refs
        .map((r) => scene.parts.find((p) => p.ref.toUpperCase() === r.toUpperCase()))
        .filter((p): p is Scene['parts'][number] => Boolean(p))
        .map((p) => ({ x: p.xNm / 1e6, y: p.yNm / 1e6 }));
      if (pts.length) {
        modCentroid.set(m.id, {
          x: pts.reduce((s, q) => s + q.x, 0) / pts.length,
          y: pts.reduce((s, q) => s + q.y, 0) / pts.length,
        });
      }
    }
    current_macro_crossings = [];
    for (let i = 0; i < coupling_edges.length; i++) {
      const e1 = coupling_edges[i];
      const a1 = modCentroid.get(e1.from_module);
      const b1 = modCentroid.get(e1.to_module);
      if (!a1 || !b1) continue;
      for (let j = i + 1; j < coupling_edges.length; j++) {
        const e2 = coupling_edges[j];
        if (
          e1.from_module === e2.from_module ||
          e1.from_module === e2.to_module ||
          e1.to_module === e2.from_module ||
          e1.to_module === e2.to_module
        ) {
          continue;
        }
        const a2 = modCentroid.get(e2.from_module);
        const b2 = modCentroid.get(e2.to_module);
        if (!a2 || !b2) continue;
        if (segmentsProperlyCross(a1, b1, a2, b2)) {
          current_macro_crossings.push({
            edge_a: `${e1.from_module}↔${e1.to_module}`,
            edge_b: `${e2.from_module}↔${e2.to_module}`,
            shared_weight: e1.weight_score + e2.weight_score,
          });
        }
      }
    }
  }

  return {
    modules,
    coupling_edges,
    power_tree: powerTree.sort((a, b) => b.pin_count - a.pin_count),
    ...(board_mm ? { board_mm } : {}),
    ...(current_macro_crossings ? { current_macro_crossings } : {}),
  };
}

// ---------------------------------------------------------------------------
// Stage 2: Floorplan Persistence & Geometric Verification Preview
// ---------------------------------------------------------------------------

export function renderPcbFloorplanMarkdown(fp: PcbFloorplan): string {
  const outlineLine = fp.board_outline_mm
    ? `- **板框尺寸**：${fp.board_outline_mm.width} × ${fp.board_outline_mm.height} mm（原点 ${fp.board_outline_mm.min_x ?? 0}, ${fp.board_outline_mm.min_y ?? 0}）`
    : '- **板框尺寸**：继承实板板框';
  const lines: string[] = [
    '# PCB 整板布局规划契约 (Stage 2)',
    '',
    outlineLine,
    `- **电源树分支**：${fp.power_tree.length} · **功能分区**：${fp.zones.length} · **主件宏观落位**：${fp.anchors.length} · **跨区干线走廊**：${fp.inter_module_flows.length}`,
    '',
  ];
  if (fp.power_tree.length) {
    lines.push('## 电源树拓扑', '');
    lines.push('| 电源轨 | 源端主件 | 下游目标位号 | 预估电流 (mA) | 备注 |');
    lines.push('| :--- | :--- | :--- | :--- | :--- |');
    for (const p of fp.power_tree) {
      lines.push(
        `| \`${p.rail}\` | ${p.from_ref} | ${p.to_refs.join(', ') || '-'} | ${p.max_current_ma ?? '-'} | ${p.note ?? ''} |`,
      );
    }
    lines.push('');
  }
  if (fp.zones.length) {
    lines.push('## 功能分区', '');
    lines.push('| 模块 ID | 分区名称 | 矩形范围 (x, y, w×h mm) | 层 | 隔离/禁布备注 |');
    lines.push('| :--- | :--- | :--- | :--- | :--- |');
    for (const z of fp.zones) {
      lines.push(
        `| \`${z.module_id}\` | ${z.label} | (${z.x_mm}, ${z.y_mm}) ${z.width_mm}×${z.height_mm} | ${z.layer} | ${z.keepout_note ?? ''} |`,
      );
    }
    lines.push('');
  }
  if (fp.anchors.length) {
    lines.push('## 主件宏观落位', '');
    lines.push('| 位号 | 所属模块 | 坐标 (mm) | 旋转 | 层 | 落位依据 |');
    lines.push('| :--- | :--- | :--- | :--- | :--- | :--- |');
    for (const a of fp.anchors) {
      lines.push(
        `| **${a.ref}** | \`${a.module_id}\` | (${a.x_mm}, ${a.y_mm}) | ${a.rotation_deg}° | ${a.layer} | ${a.rationale ?? ''} |`,
      );
    }
    lines.push('');
  }
  if (fp.notes) {
    lines.push('## 全局规划备注', '', fp.notes, '');
  }
  return lines.join('\n');
}

export function readPcbFloorplan(workspaceDir: string): PcbFloorplan | null {
  const filePath = path.join(workspaceDir, PCB_FLOORPLAN_YAML_REL);
  if (!fs.existsSync(filePath)) return null;
  try {
    return parsePcbFloorplanYaml(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

export function savePcbFloorplan(
  workspaceDir: string,
  input: unknown,
): { yamlPath: string; mdPath: string; floorplan: PcbFloorplan } {
  const floorplan = PcbFloorplanSchema.parse(input);
  const yamlPath = path.join(workspaceDir, PCB_FLOORPLAN_YAML_REL);
  const mdPath = path.join(workspaceDir, PCB_FLOORPLAN_MD_REL);
  fs.mkdirSync(path.dirname(yamlPath), { recursive: true });
  fs.writeFileSync(yamlPath, stringifyPcbFloorplanYaml(floorplan), 'utf8');
  fs.writeFileSync(mdPath, renderPcbFloorplanMarkdown(floorplan), 'utf8');
  return { yamlPath, mdPath, floorplan };
}

export interface FloorplanIssue {
  code: 'zone_out_of_board' | 'zone_overlap' | 'anchor_out_of_board' | 'anchor_out_of_zone' | 'anchor_too_close' | 'macro_crossing';
  severity: 'blocker' | 'warn';
  summary: string;
}

export interface FloorplanPreviewResult {
  valid: boolean;
  board_mm: BoxMm;
  issues: FloorplanIssue[];
  proposed_macro_crossings: number;
  baseline_macro_crossings?: number;
  weighted_manhattan_mm: number;
  zone_count: number;
  anchor_count: number;
}

export function previewFloorplanPlacement(
  input: unknown,
  brief?: PcbBrief | null,
  scene?: Scene | null,
): FloorplanPreviewResult {
  const fp = PcbFloorplanSchema.parse(input);
  const issues: FloorplanIssue[] = [];
  const bo = fp.board_outline_mm;
  const board_mm: BoxMm = scene
    ? {
        min_x: round2(scene.board.minXNm / 1e6),
        min_y: round2(scene.board.minYNm / 1e6),
        max_x: round2(scene.board.maxXNm / 1e6),
        max_y: round2(scene.board.maxYNm / 1e6),
      }
    : bo
      ? {
          min_x: bo.min_x ?? 0,
          min_y: bo.min_y ?? 0,
          max_x: bo.max_x ?? (bo.min_x ?? 0) + bo.width,
          max_y: bo.max_y ?? (bo.min_y ?? 0) + bo.height,
        }
      : { min_x: 0, min_y: 0, max_x: 100, max_y: 100 };

  const zoneBoxes = new Map<string, { box: BoxMm; layer: string; label: string }>();
  for (const z of fp.zones) {
    const zb: BoxMm = {
      min_x: z.x_mm,
      min_y: z.y_mm,
      max_x: z.x_mm + z.width_mm,
      max_y: z.y_mm + z.height_mm,
    };
    zoneBoxes.set(z.module_id, { box: zb, layer: z.layer, label: z.label });
    if (
      zb.min_x < board_mm.min_x - 0.01 ||
      zb.min_y < board_mm.min_y - 0.01 ||
      zb.max_x > board_mm.max_x + 0.01 ||
      zb.max_y > board_mm.max_y + 0.01
    ) {
      issues.push({
        code: 'zone_out_of_board',
        severity: 'blocker',
        summary: `模块分区 ${z.module_id}（${z.label}）超出板框范围`,
      });
    }
  }

  // Zone overlap check (same layer or 'both')
  for (let i = 0; i < fp.zones.length; i++) {
    for (let j = i + 1; j < fp.zones.length; j++) {
      const a = fp.zones[i];
      const b = fp.zones[j];
      const sameLayer = a.layer === 'both' || b.layer === 'both' || a.layer === b.layer;
      if (!sameLayer) continue;
      const ba = zoneBoxes.get(a.module_id)!.box;
      const bb = zoneBoxes.get(b.module_id)!.box;
      if (boxesOverlap(ba, bb, -0.01)) {
        issues.push({
          code: 'zone_overlap',
          severity: 'blocker',
          summary: `同层分区重叠：${a.module_id}（${a.label}）与 ${b.module_id}（${b.label}）`,
        });
      }
    }
  }

  // Anchor bounds & spacing check
  const modCenter = new Map<string, PtMm>();
  for (const [id, info] of zoneBoxes) {
    modCenter.set(id, {
      x: (info.box.min_x + info.box.max_x) / 2,
      y: (info.box.min_y + info.box.max_y) / 2,
    });
  }
  for (let i = 0; i < fp.anchors.length; i++) {
    const a = fp.anchors[i];
    modCenter.set(a.module_id, { x: a.x_mm, y: a.y_mm });
    if (
      a.x_mm < board_mm.min_x + 0.5 ||
      a.x_mm > board_mm.max_x - 0.5 ||
      a.y_mm < board_mm.min_y + 0.5 ||
      a.y_mm > board_mm.max_y - 0.5
    ) {
      issues.push({
        code: 'anchor_out_of_board',
        severity: 'blocker',
        summary: `主件 ${a.ref} 落位 (${a.x_mm}, ${a.y_mm}) 超出可用板框安全边距`,
      });
    }
    const z = zoneBoxes.get(a.module_id);
    if (
      z &&
      (a.x_mm < z.box.min_x || a.x_mm > z.box.max_x || a.y_mm < z.box.min_y || a.y_mm > z.box.max_y)
    ) {
      issues.push({
        code: 'anchor_out_of_zone',
        severity: 'warn',
        summary: `主件 ${a.ref} 落位在所属分区 ${a.module_id} 之外`,
      });
    }
    for (let j = i + 1; j < fp.anchors.length; j++) {
      const b = fp.anchors[j];
      if (a.layer === b.layer && Math.hypot(a.x_mm - b.x_mm, a.y_mm - b.y_mm) < 3.0) {
        issues.push({
          code: 'anchor_too_close',
          severity: 'blocker',
          summary: `同层主件 ${a.ref} 与 ${b.ref} 中心距过近（< 3.0 mm），易导致外围拥挤冲突`,
        });
      }
    }
  }

  // Evaluate proposed macro crossings & weighted Manhattan distance
  const edges = brief
    ? computeTopologyMatrix(brief, scene).coupling_edges
    : fp.inter_module_flows.map((f) => ({
        from_module: f.from_module,
        to_module: f.to_module,
        nets: f.nets,
        signal_classes: [f.signal_class],
        critical_net_count: f.signal_class === 'clock' || f.signal_class === 'diff_pair' ? 1 : 0,
        weight_score: SIGNAL_WEIGHT[f.signal_class] * Math.max(1, f.nets.length),
      }));

  let proposedCrossings = 0;
  let weightedManhattan = 0;
  for (let i = 0; i < edges.length; i++) {
    const e1 = edges[i];
    const p1 = modCenter.get(e1.from_module);
    const q1 = modCenter.get(e1.to_module);
    if (!p1 || !q1) continue;
    weightedManhattan += (Math.abs(p1.x - q1.x) + Math.abs(p1.y - q1.y)) * Math.max(1, e1.weight_score);
    for (let j = i + 1; j < edges.length; j++) {
      const e2 = edges[j];
      if (
        e1.from_module === e2.from_module ||
        e1.from_module === e2.to_module ||
        e1.to_module === e2.from_module ||
        e1.to_module === e2.to_module
      ) {
        continue;
      }
      const p2 = modCenter.get(e2.from_module);
      const q2 = modCenter.get(e2.to_module);
      if (!p2 || !q2) continue;
      if (segmentsProperlyCross(p1, q1, p2, q2)) {
        proposedCrossings++;
        issues.push({
          code: 'macro_crossing',
          severity: 'warn',
          summary: `跨模块主干仍存在宏观交叉：${e1.from_module}↔${e1.to_module} × ${e2.from_module}↔${e2.to_module}`,
        });
      }
    }
  }

  const baselineCrossings =
    brief && scene ? computeTopologyMatrix(brief, scene).current_macro_crossings?.length : undefined;

  return {
    valid: !issues.some((i) => i.severity === 'blocker'),
    board_mm,
    issues,
    proposed_macro_crossings: proposedCrossings,
    ...(baselineCrossings !== undefined ? { baseline_macro_crossings: baselineCrossings } : {}),
    weighted_manhattan_mm: round2(weightedManhattan),
    zone_count: fp.zones.length,
    anchor_count: fp.anchors.length,
  };
}

// ---------------------------------------------------------------------------
// Stage 4: Compressed Module Digest Loading & Inter-Module Trunk Planning
// ---------------------------------------------------------------------------

export interface InterModulePortPair {
  net: string;
  signal_class: PcbSignalClass;
  priority: PcbPriority;
  from: { module_id: string; ref: string; pin: string; x_mm: number; y_mm: number; layer: 'top' | 'bottom'; exit_dir: string; clearance_ok: boolean };
  to: { module_id: string; ref: string; pin: string; x_mm: number; y_mm: number; layer: 'top' | 'bottom'; exit_dir: string; clearance_ok: boolean };
}

export interface LoadedModuleDigestsResult {
  digest_count: number;
  digests: PcbModuleDigest[];
  missing_modules: string[];
  inter_module_pairs: InterModulePortPair[];
  blocked_exit_ports: Array<{ module_id: string; net: string; ref: string; pin: string; note?: string }>;
}

export function loadCompressedModuleDigests(
  workspaceDir: string,
  brief?: PcbBrief | null,
  floorplan?: PcbFloorplan | null,
): LoadedModuleDigestsResult {
  const digests = listPcbModuleDigests(workspaceDir);
  const presentIds = new Set(digests.map((d) => d.module_id.toLowerCase()));
  const expectedIds = new Set<string>([
    ...(brief?.modules.map((m) => m.id) ?? []),
    ...(floorplan?.zones.map((z) => z.module_id) ?? []),
  ]);
  const missing_modules = [...expectedIds].filter((id) => !presentIds.has(id.toLowerCase())).sort();

  const portsByNet = new Map<
    string,
    Array<InterModulePortPair['from'] & { signal_class: PcbSignalClass; priority: PcbPriority }>
  >();
  const blocked_exit_ports: LoadedModuleDigestsResult['blocked_exit_ports'] = [];

  for (const d of digests) {
    for (const p of d.exit_ports) {
      if (!p.clearance_ok) {
        blocked_exit_ports.push({
          module_id: d.module_id,
          net: p.net,
          ref: p.ref,
          pin: p.pin,
          ...(p.note ? { note: p.note } : {}),
        });
      }
      if (ground.test(p.net)) continue;
      const list = portsByNet.get(p.net) ?? [];
      list.push({
        module_id: d.module_id,
        ref: p.ref,
        pin: p.pin,
        x_mm: p.x_mm,
        y_mm: p.y_mm,
        layer: p.layer,
        exit_dir: p.exit_dir,
        clearance_ok: p.clearance_ok,
        signal_class: p.signal_class,
        priority: p.priority,
      });
      portsByNet.set(p.net, list);
    }
  }

  // Pair inter-module ports into minimum-spanning pairs per net
  const inter_module_pairs: InterModulePortPair[] = [];
  for (const [net, ports] of portsByNet) {
    const distinctMods = new Set(ports.map((p) => p.module_id));
    if (distinctMods.size < 2) continue;
    // Greedy Prim MST across distinct-module ports so star/bus nets connect cleanly
    const connected = [ports[0]];
    const remaining = ports.slice(1);
    while (remaining.length) {
      let bestCi = 0;
      let bestRi = 0;
      let bestDist = Infinity;
      for (let ci = 0; ci < connected.length; ci++) {
        for (let ri = 0; ri < remaining.length; ri++) {
          const d = Math.hypot(
            connected[ci].x_mm - remaining[ri].x_mm,
            connected[ci].y_mm - remaining[ri].y_mm,
          );
          if (d < bestDist) {
            bestDist = d;
            bestCi = ci;
            bestRi = ri;
          }
        }
      }
      const from = connected[bestCi];
      const to = remaining.splice(bestRi, 1)[0];
      connected.push(to);
      if (from.module_id !== to.module_id) {
        const prio = PRIO_RANK[from.priority] <= PRIO_RANK[to.priority] ? from.priority : to.priority;
        const sig = from.signal_class !== 'misc' ? from.signal_class : to.signal_class;
        inter_module_pairs.push({
          net,
          signal_class: sig,
          priority: prio,
          from: {
            module_id: from.module_id,
            ref: from.ref,
            pin: from.pin,
            x_mm: from.x_mm,
            y_mm: from.y_mm,
            layer: from.layer,
            exit_dir: from.exit_dir,
            clearance_ok: from.clearance_ok,
          },
          to: {
            module_id: to.module_id,
            ref: to.ref,
            pin: to.pin,
            x_mm: to.x_mm,
            y_mm: to.y_mm,
            layer: to.layer,
            exit_dir: to.exit_dir,
            clearance_ok: to.clearance_ok,
          },
        });
      }
    }
  }

  inter_module_pairs.sort(
    (a, b) => PRIO_RANK[a.priority] - PRIO_RANK[b.priority] || a.net.localeCompare(b.net),
  );

  return {
    digest_count: digests.length,
    digests,
    missing_modules,
    inter_module_pairs,
    blocked_exit_ports,
  };
}

export interface PlannedTrunkRoute {
  net: string;
  signal_class: PcbSignalClass;
  priority: PcbPriority;
  from_module: string;
  to_module: string;
  width_mm: number;
  layer: 'top' | 'bottom' | 'mixed';
  points_mm: PtMm[];
  vias_mm: Array<{ x: number; y: number; from_layer: 'top' | 'bottom'; to_layer: 'top' | 'bottom' }>;
  length_mm: number;
  status: 'planned' | 'blocked';
  reason?: string;
}

export interface TrunkRoutePreviewResult {
  read_only: true;
  planned_count: number;
  blocked_count: number;
  total_vias: number;
  missing_modules: string[];
  trunks: PlannedTrunkRoute[];
  summary_path?: string;
}

function recommendedTrunkWidthMm(sig: PcbSignalClass): number {
  if (sig === 'power_rail') return 0.5;
  if (sig === 'clock' || sig === 'analog_sensitive') return 0.2;
  return 0.15;
}

function polylineLengthMm(pts: readonly PtMm[]): number {
  let total = 0;
  for (let i = 1; i < pts.length; i++) {
    total += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
  }
  return round2(total);
}

/** Build candidate obstacle-avoiding orthogonal/detour paths around foreign module occupied bboxes. */
function routeCorridorAroundModules(
  a: PtMm,
  b: PtMm,
  foreignBoxes: readonly BoxMm[],
  margin = 0.6,
): PtMm[] {
  const candidates: PtMm[][] = [
    [a, { x: b.x, y: a.y }, b],
    [a, { x: a.x, y: b.y }, b],
    [a, { x: round2((a.x + b.x) / 2), y: a.y }, { x: round2((a.x + b.x) / 2), y: b.y }, b],
    [a, { x: a.x, y: round2((a.y + b.y) / 2) }, { x: b.x, y: round2((a.y + b.y) / 2) }, b],
  ];
  // Add explicit outer-perimeter detours around blocking foreign boxes
  for (const box of foreignBoxes) {
    const topY = round2(box.max_y + margin);
    const botY = round2(box.min_y - margin);
    const leftX = round2(box.min_x - margin);
    const rightX = round2(box.max_x + margin);
    candidates.push(
      [a, { x: a.x, y: topY }, { x: b.x, y: topY }, b],
      [a, { x: a.x, y: botY }, { x: b.x, y: botY }, b],
      [a, { x: leftX, y: a.y }, { x: leftX, y: b.y }, b],
      [a, { x: rightX, y: a.y }, { x: rightX, y: b.y }, b],
    );
  }

  const hitsForeign = (pts: PtMm[]) => {
    for (let i = 1; i < pts.length; i++) {
      for (const box of foreignBoxes) {
        if (segmentIntersectsBox(pts[i - 1], pts[i], box, margin * 0.5)) return true;
      }
    }
    return false;
  };

  let bestClear: PtMm[] | null = null;
  let bestLen = Infinity;
  for (const pathPts of candidates) {
    const dedup = pathPts.filter(
      (p, i) => i === 0 || Math.hypot(p.x - pathPts[i - 1].x, p.y - pathPts[i - 1].y) > 1e-3,
    );
    if (!hitsForeign(dedup)) {
      const len = polylineLengthMm(dedup);
      if (len < bestLen) {
        bestLen = len;
        bestClear = dedup;
      }
    }
  }
  return bestClear ?? [a, { x: round2((a.x + b.x) / 2), y: a.y }, { x: round2((a.x + b.x) / 2), y: b.y }, b];
}

export function previewInterModuleTrunks(args: {
  workspaceDir: string;
  brief?: PcbBrief | null;
  floorplan?: PcbFloorplan | null;
  saveSummary?: boolean;
}): TrunkRoutePreviewResult {
  const { workspaceDir, brief, floorplan, saveSummary = true } = args;
  const loaded = loadCompressedModuleDigests(workspaceDir, brief, floorplan);
  const boxByModule = new Map(loaded.digests.map((d) => [d.module_id, d.occupied_bbox_mm]));

  const placedLayerSegs: Array<{ layer: 'top' | 'bottom'; net: string; a: PtMm; b: PtMm }> = [];
  const trunks: PlannedTrunkRoute[] = [];
  let totalVias = 0;

  const crossesOnLayer = (layer: 'top' | 'bottom', net: string, pts: PtMm[]) => {
    for (let i = 1; i < pts.length; i++) {
      for (const seg of placedLayerSegs) {
        if (seg.layer === layer && seg.net !== net && segmentsProperlyCross(pts[i - 1], pts[i], seg.a, seg.b)) {
          return true;
        }
      }
    }
    return false;
  };

  for (const pair of loaded.inter_module_pairs) {
    const width_mm = recommendedTrunkWidthMm(pair.signal_class);
    if (!pair.from.clearance_ok || !pair.to.clearance_ok) {
      trunks.push({
        net: pair.net,
        signal_class: pair.signal_class,
        priority: pair.priority,
        from_module: pair.from.module_id,
        to_module: pair.to.module_id,
        width_mm,
        layer: pair.from.layer,
        points_mm: [
          { x: pair.from.x_mm, y: pair.from.y_mm },
          { x: pair.to.x_mm, y: pair.to.y_mm },
        ],
        vias_mm: [],
        length_mm: polylineLengthMm([
          { x: pair.from.x_mm, y: pair.from.y_mm },
          { x: pair.to.x_mm, y: pair.to.y_mm },
        ]),
        status: 'blocked',
        reason: `模块出口受阻（${!pair.from.clearance_ok ? pair.from.module_id : pair.to.module_id}），需先回派 Stage 3 疏通出口`,
      });
      continue;
    }

    const foreignBoxes = [...boxByModule.entries()]
      .filter(([id]) => id !== pair.from.module_id && id !== pair.to.module_id)
      .map(([, box]) => box);
    const a: PtMm = { x: pair.from.x_mm, y: pair.from.y_mm };
    const b: PtMm = { x: pair.to.x_mm, y: pair.to.y_mm };
    const pts = routeCorridorAroundModules(a, b, foreignBoxes);
    const preferredLayer = pair.from.layer;
    const altLayer: 'top' | 'bottom' = preferredLayer === 'top' ? 'bottom' : 'top';

    const vias: PlannedTrunkRoute['vias_mm'] = [];
    let assignedLayer: 'top' | 'bottom' | 'mixed' = preferredLayer;
    let routeLayer: 'top' | 'bottom' = preferredLayer;

    if (pair.from.layer !== pair.to.layer) {
      // Endpoints already on opposite layers -> drop 1 via near midpoint
      const mid = pts[Math.floor(pts.length / 2)] ?? a;
      vias.push({ x: round2(mid.x), y: round2(mid.y), from_layer: pair.from.layer, to_layer: pair.to.layer });
      assignedLayer = 'mixed';
    } else if (crossesOnLayer(preferredLayer, pair.net, pts)) {
      if (!crossesOnLayer(altLayer, pair.net, pts)) {
        // Hop to opposite layer near source and return near destination (2 vias)
        vias.push(
          { x: round2(a.x), y: round2(a.y), from_layer: preferredLayer, to_layer: altLayer },
          { x: round2(b.x), y: round2(b.y), from_layer: altLayer, to_layer: preferredLayer },
        );
        assignedLayer = 'mixed';
        routeLayer = altLayer;
      } else {
        trunks.push({
          net: pair.net,
          signal_class: pair.signal_class,
          priority: pair.priority,
          from_module: pair.from.module_id,
          to_module: pair.to.module_id,
          width_mm,
          layer: preferredLayer,
          points_mm: pts,
          vias_mm: [],
          length_mm: polylineLengthMm(pts),
          status: 'blocked',
          reason: '顶/底层走廊均与更高优先级干线交叉，需调整宏观分区或人工指定换层通道',
        });
        continue;
      }
    }

    for (let i = 1; i < pts.length; i++) {
      placedLayerSegs.push({ layer: routeLayer, net: pair.net, a: pts[i - 1], b: pts[i] });
    }
    totalVias += vias.length;
    trunks.push({
      net: pair.net,
      signal_class: pair.signal_class,
      priority: pair.priority,
      from_module: pair.from.module_id,
      to_module: pair.to.module_id,
      width_mm,
      layer: assignedLayer,
      points_mm: pts,
      vias_mm: vias,
      length_mm: polylineLengthMm(pts),
      status: 'planned',
    });
  }

  const plannedCount = trunks.filter((t) => t.status === 'planned').length;
  const blockedCount = trunks.filter((t) => t.status === 'blocked').length;
  let summaryPath: string | undefined;

  if (saveSummary && workspaceDir) {
    const outPath = path.join(workspaceDir, PCB_TRUNK_SUMMARY_YAML_REL);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(
      outPath,
      stringifyYaml({
        schema_version: 'pcb-trunk-summary/v1',
        generated_at: new Date().toISOString(),
        planned_count: plannedCount,
        blocked_count: blockedCount,
        total_vias: totalVias,
        missing_modules: loaded.missing_modules,
        trunks: trunks.map((t) => ({
          net: t.net,
          signal_class: t.signal_class,
          priority: t.priority,
          from_module: t.from_module,
          to_module: t.to_module,
          width_mm: t.width_mm,
          layer: t.layer,
          length_mm: t.length_mm,
          via_count: t.vias_mm.length,
          status: t.status,
          ...(t.reason ? { reason: t.reason } : {}),
        })),
      }),
      'utf8',
    );
    summaryPath = outPath;
  }

  return {
    read_only: true,
    planned_count: plannedCount,
    blocked_count: blockedCount,
    total_vias: totalVias,
    missing_modules: loaded.missing_modules,
    trunks,
    ...(summaryPath ? { summary_path: summaryPath } : {}),
  };
}
