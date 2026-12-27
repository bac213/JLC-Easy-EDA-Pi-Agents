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
import {
  boxInsideBoardPolygonNm,
  pointInOrOnPolygonNm,
  pointStrictlyInsidePolygonNm,
} from './boardGeometry.js';
import { classifyNetHeuristic } from './briefStore.js';
import { listPcbModuleDigests } from './localStageService.js';
import {
  buildMacroInputsFromScene,
  legalizeMacroModuleBoxes,
  runMacroFloorplanAdvisorDetailed,
  verifyMacroModuleBoxesFeasibility,
  type MacroAdvisorFailureKind,
  type MacroFloorplanAdvice,
  type MacroFloorplanAdvisorOptions,
  type MacroModuleDraftBox,
  type MacroSchematicHint,
} from './macroFloorplanAdvisor.js';
import {
  buildGuillotinePartition,
  normalizeEdgePreferenceMap,
  renderAsciiFloorplanMap,
  type CanonicalBoardEdge,
  type PartitionModuleSpec,
} from './macroRefiner.js';
import {
  buildBriefModulesFromPcbBrief,
  isGroundNet,
  isPowerRailNet,
  normalizeLayoutGuidelineRef,
  normalizeRef,
  reconcileBriefVsPcb,
  round3,
  validateWorkOrderPartition,
  type BoardRefInfo,
  type BoundaryEdge,
  type BoundaryPortSpec,
  type BriefModuleInput,
  type BriefReconcileReport,
  type LayoutGuidelineRef,
  type LocalSubArchetype,
  type ModuleSubUnitSpec,
  type ModuleWorkOrder,
  type PartitionValidationOptions,
  type PcbNetInput,
  type PcbPartInput,
  type ReconcileOptions,
  type RegionBoxMm,
  type WorkOrderPartitionReport,
  type WorkOrderSignalClass,
} from './macroWorkOrder.js';
import type { Scene } from './scene.js';
import { ground } from './signalPaths.js';

export const PCB_FLOORPLAN_YAML_REL = '.eda-agent/pcb-floorplan.yaml';
export const PCB_FLOORPLAN_MD_REL = '.eda-agent/pcb-floorplan.md';
export const PCB_TRUNK_SUMMARY_YAML_REL = '.eda-agent/pcb-trunk-summary.yaml';
export const SCH_LAYOUT_HINTS_REL = '.eda-agent/sch-layout-hints.json';

export interface CachedDraftScope {
  projectUuid?: string;
  pcbUuid?: string;
  boardRevision?: string;
}

export interface CachedDraftEntry {
  savedAt: number;
  workspaceKey: string;
  projectUuid: string;
  pcbUuid: string;
  boardRevision?: string;
  draft: MacroFloorplanDraftResult;
}

const MAX_CACHED_DRAFTS = 16;
const DRAFT_CACHE_TTL_MS = 30 * 60 * 1000;
const latestMacroDraftCache = new Map<string, CachedDraftEntry>();

function normalizeWorkspaceKey(workspaceDir: string): string {
  const trimmed = workspaceDir.trim();
  if (!trimmed) return '';
  const resolved = path.resolve(trimmed).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function buildDraftCacheKey(workspaceDir: string, scope?: CachedDraftScope): string {
  const ws = normalizeWorkspaceKey(workspaceDir);
  if (!ws) return '';
  const proj = String(scope?.projectUuid ?? '').trim();
  const pcb = String(scope?.pcbUuid ?? '').trim();
  return `${ws}::${proj}::${pcb}`;
}

export function cacheLatestMacroDraft(
  workspaceDir: string,
  draft: MacroFloorplanDraftResult,
  scope?: CachedDraftScope,
): void {
  const ws = normalizeWorkspaceKey(workspaceDir);
  if (!ws) return;
  const proj = String(scope?.projectUuid ?? '').trim();
  const pcb = String(scope?.pcbUuid ?? '').trim();
  const key = buildDraftCacheKey(workspaceDir, { projectUuid: proj, pcbUuid: pcb });
  if (!key) return;
  if (latestMacroDraftCache.has(key)) latestMacroDraftCache.delete(key);
  latestMacroDraftCache.set(key, {
    savedAt: Date.now(),
    workspaceKey: ws,
    projectUuid: proj,
    pcbUuid: pcb,
    ...(scope?.boardRevision ? { boardRevision: scope.boardRevision } : {}),
    draft,
  });
  while (latestMacroDraftCache.size > MAX_CACHED_DRAFTS) {
    const oldest = latestMacroDraftCache.keys().next().value;
    if (oldest !== undefined) latestMacroDraftCache.delete(oldest);
    else break;
  }
}

export function getCachedLatestMacroDraft(
  workspaceDir: string,
  scope?: CachedDraftScope,
): MacroFloorplanDraftResult | null {
  const ws = normalizeWorkspaceKey(workspaceDir);
  if (!ws) return null;
  const reqProj = String(scope?.projectUuid ?? '').trim();
  const reqPcb = String(scope?.pcbUuid ?? '').trim();
  const now = Date.now();
  const isFresh = (e: CachedDraftEntry) =>
    now - e.savedAt <= DRAFT_CACHE_TTL_MS &&
    e.draft.feasible &&
    e.draft.partitionReport.valid;

  const exactKey = buildDraftCacheKey(workspaceDir, { projectUuid: reqProj, pcbUuid: reqPcb });
  const exact = latestMacroDraftCache.get(exactKey);
  if (exact && isFresh(exact)) {
    if (scope?.boardRevision && exact.boardRevision && scope.boardRevision !== exact.boardRevision) {
      return null;
    }
    return exact.draft;
  }

  // Fallback ONLY when caller did not specify a conflicting pcbUuid and exactly one fresh cached board exists for this workspace
  if (!reqPcb) {
    const matches = Array.from(latestMacroDraftCache.values()).filter(
      (e) =>
        e.workspaceKey === ws &&
        isFresh(e) &&
        (!reqProj || !e.projectUuid || e.projectUuid === reqProj) &&
        (!scope?.boardRevision || !e.boardRevision || e.boardRevision === scope.boardRevision),
    );
    if (matches.length === 1) {
      return matches[0].draft;
    }
  }
  return null;
}

export function invalidateCachedMacroDraft(workspaceDir: string, pcbUuid?: string): number {
  const ws = normalizeWorkspaceKey(workspaceDir);
  if (!ws) return 0;
  const reqPcb = String(pcbUuid ?? '').trim();
  let removed = 0;
  for (const [k, entry] of Array.from(latestMacroDraftCache.entries())) {
    if (entry.workspaceKey !== ws) continue;
    if (reqPcb && entry.pcbUuid && entry.pcbUuid !== reqPcb) continue;
    latestMacroDraftCache.delete(k);
    removed += 1;
  }
  return removed;
}

export function readOnlyPlacementsToMacroHints(
  placements: Map<string, Array<{ ref: string; sheetId: string; x: number; y: number; sheetDiag: number }>>,
): Record<string, MacroSchematicHint | MacroSchematicHint[]> {
  // EasyEDA schematic canvas units are 10-mil (0.254 mm); convert to mm so default symbol
  // sizes (5.08 mm) & paper-diagonal floors (>= 250 mm) match BoardFlow-HG v2.1 training scale!
  const TEN_MIL_TO_MM = 0.254;
  const out: Record<string, MacroSchematicHint | MacroSchematicHint[]> = {};
  for (const [refKey, list] of placements.entries()) {
    if (!Array.isArray(list) || list.length === 0) continue;
    const ref = (list[0]?.ref || refKey).trim();
    if (!ref) continue;
    const hints: MacroSchematicHint[] = [];
    for (const p of list) {
      if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
      const diagMm =
        Number.isFinite(p.sheetDiag) && p.sheetDiag > 0
          ? Math.max(250, Math.round(p.sheetDiag * TEN_MIL_TO_MM * 100) / 100)
          : undefined;
      hints.push({
        x: Math.round(p.x * TEN_MIL_TO_MM * 100) / 100,
        y: Math.round(p.y * TEN_MIL_TO_MM * 100) / 100,
        sheetId: p.sheetId,
        ...(diagMm ? { sheetDiagMm: diagMm } : {}),
      });
    }
    if (hints.length === 1) out[ref] = hints[0];
    else if (hints.length > 1) out[ref] = hints;
  }
  return out;
}

export function saveSchematicLayoutHints(
  workspaceDir: string,
  hints: Record<string, MacroSchematicHint | MacroSchematicHint[]>,
  projectUuid?: string,
): string | null {
  if (!workspaceDir || Object.keys(hints).length === 0) return null;
  try {
    const filePath = path.join(workspaceDir, SCH_LAYOUT_HINTS_REL);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(
      filePath,
      JSON.stringify(
        {
          schema_version: 'sch-layout-hints/v1',
          updated_at: new Date().toISOString(),
          ...(projectUuid ? { project_uuid: projectUuid } : {}),
          hints,
        },
        null,
        2,
      ),
      'utf8',
    );
    return filePath;
  } catch {
    return null;
  }
}

export function loadSchematicLayoutHints(
  workspaceDir: string,
  expectedProjectUuid?: string,
): Record<string, MacroSchematicHint | MacroSchematicHint[]> | null {
  if (!workspaceDir) return null;
  const filePath = path.join(workspaceDir, SCH_LAYOUT_HINTS_REL);
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as {
      project_uuid?: string;
      hints?: Record<string, MacroSchematicHint | MacroSchematicHint[]>;
    };
    if (
      expectedProjectUuid &&
      raw?.project_uuid &&
      raw.project_uuid.trim() !== expectedProjectUuid.trim()
    ) {
      return null;
    }
    if (raw?.hints && typeof raw.hints === 'object' && Object.keys(raw.hints).length > 0) {
      return raw.hints;
    }
  } catch {
    // Ignore corrupt optional cache
  }
  return null;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

const SIGNAL_WEIGHT: Record<PcbSignalClass, number> = {
  clock: 5,
  diff_pair: 5,
  rf: 5,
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
    for (const ref of mod.refs ?? []) {
      const up = ref.toUpperCase();
      if (!refToModule.has(up)) refToModule.set(up, mod.id);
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
            /(?:^|[\s_\-/])(?:power|psu|buck|ldo|vreg|reg|pmic|dcdc|usb|pwr_in|vin|vbus|batt|charger)(?:$|[\s_\-/])|电源|供电/i.test(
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

  const scenePoly =
    scene?.boardPolygon && scene.boardPolygon.length >= 3 && scene.boardOutlineKind !== 'rect'
      ? scene.boardPolygon
      : undefined;
  const sceneHoles = scene?.boardHoles ?? [];
  const enforceStrictZonePoly =
    Boolean(scenePoly) && (scene?.boardOutlineKind === 'polygon' || sceneHoles.length > 0);

  const zoneBoxes = new Map<string, { box: BoxMm; layer: string; label: string }>();
  for (const z of fp.zones) {
    const zb: BoxMm = {
      min_x: z.x_mm,
      min_y: z.y_mm,
      max_x: z.x_mm + z.width_mm,
      max_y: z.y_mm + z.height_mm,
    };
    zoneBoxes.set(z.module_id, { box: zb, layer: z.layer, label: z.label });
    const outOfBbox =
      zb.min_x < board_mm.min_x - 0.01 ||
      zb.min_y < board_mm.min_y - 0.01 ||
      zb.max_x > board_mm.max_x + 0.01 ||
      zb.max_y > board_mm.max_y + 0.01;
    const outOfPoly =
      enforceStrictZonePoly &&
      !boxInsideBoardPolygonNm(
        {
          minXNm: Math.round(zb.min_x * 1e6),
          minYNm: Math.round(zb.min_y * 1e6),
          maxXNm: Math.round(zb.max_x * 1e6),
          maxYNm: Math.round(zb.max_y * 1e6),
        },
        scenePoly!,
        sceneHoles,
        0,
      );
    if (outOfBbox || outOfPoly) {
      issues.push({
        code: 'zone_out_of_board',
        severity: 'blocker',
        summary: outOfPoly
          ? `模块分区 ${z.module_id}（${z.label}）侵入异形板外缺口或内部开孔区域`
          : `模块分区 ${z.module_id}（${z.label}）超出板框范围`,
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
  // Aggregate multi-anchor modules by geometric centroid so order never overwrites earlier anchors
  const anchorAccum = new Map<string, { sumX: number; sumY: number; count: number }>();
  for (let i = 0; i < fp.anchors.length; i++) {
    const a = fp.anchors[i];
    const acc = anchorAccum.get(a.module_id) ?? { sumX: 0, sumY: 0, count: 0 };
    acc.sumX += a.x_mm;
    acc.sumY += a.y_mm;
    acc.count += 1;
    anchorAccum.set(a.module_id, acc);
    const anchorOutOfBbox =
      a.x_mm < board_mm.min_x + 0.5 ||
      a.x_mm > board_mm.max_x - 0.5 ||
      a.y_mm < board_mm.min_y + 0.5 ||
      a.y_mm > board_mm.max_y - 0.5;
    const anchorOutOfPoly =
      Boolean(scenePoly) &&
      !boxInsideBoardPolygonNm(
        {
          minXNm: Math.round((a.x_mm - 0.25) * 1e6),
          minYNm: Math.round((a.y_mm - 0.25) * 1e6),
          maxXNm: Math.round((a.x_mm + 0.25) * 1e6),
          maxYNm: Math.round((a.y_mm + 0.25) * 1e6),
        },
        scenePoly!,
        sceneHoles,
        250_000,
      );
    if (anchorOutOfBbox || anchorOutOfPoly) {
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
  for (const [modId, acc] of anchorAccum) {
    modCenter.set(modId, { x: acc.sumX / acc.count, y: acc.sumY / acc.count });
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
  if (sig === 'power_rail') return 0.3;
  if (sig === 'clock' || sig === 'analog_sensitive' || sig === 'rf') return 0.15;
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

// ---------------------------------------------------------------------------
// V4 Macro Floorplan Advisor + Top-Down Module Work-Order Reconciliation
// ---------------------------------------------------------------------------

export interface MacroFloorplanModuleSpecOverride {
  archetype?: LocalSubArchetype;
  boundaryPorts?: BoundaryPortSpec[];
  subUnits?: ModuleSubUnitSpec[];
  layoutGuidelines?: LayoutGuidelineRef[];
  rfKeepout?: boolean;
  isolationDomain?: string;
  powerDomains?: string[];
  notes?: string;
}

export type FloorplanBaselineVerificationStatus =
  | 'verified'
  | 'unverified_no_brief'
  | 'failed';

export interface MacroFloorplanDraftResult {
  usedMacroNeural: boolean;
  usedSchematicPriors: boolean;
  advisorStatus: 'ok' | MacroAdvisorFailureKind;
  advisorReason?: string;
  feasible: boolean;
  feasibilityIssues: string[];
  lockable: boolean;
  baselineStatus: FloorplanBaselineVerificationStatus;
  macroAdvice: MacroFloorplanAdvice | null;
  workOrders: ModuleWorkOrder[];
  partitionReport: WorkOrderPartitionReport;
  briefReconcile: BriefReconcileReport | null;
  suggestedFloorplan?: PcbFloorplan | null;
  floorplanQuality?: FloorplanPreviewResult | null;
  asciiMap?: string;
  warnings?: string[];
}

function sceneToPcbParts(scene: Scene): PcbPartInput[] {
  return scene.parts.map((p) => ({
    ref: p.ref,
    footprint: p.name ?? '',
    name: p.name ?? '',
    dnp: p.addIntoBom === false,
    addIntoBom: p.addIntoBom,
    widthMm: Math.max(0.4, (p.bounds.maxXNm - p.bounds.minXNm) / 1e6),
    heightMm: Math.max(0.4, (p.bounds.maxYNm - p.bounds.minYNm) / 1e6),
    pins: p.pins.map((pin) => ({ number: pin.number, net: pin.net })),
  }));
}

function sceneToPcbNets(scene: Scene): PcbNetInput[] {
  const byNet = new Map<string, { refs: Set<string>; pins: string[] }>();
  for (const part of scene.parts) {
    for (const pin of part.pins) {
      const net = pin.net?.trim();
      if (!net) continue;
      let rec = byNet.get(net);
      if (!rec) {
        rec = { refs: new Set<string>(), pins: [] };
        byNet.set(net, rec);
      }
      rec.refs.add(part.ref);
      rec.pins.push(`${part.ref}.${pin.number}`);
    }
  }
  return Array.from(byNet.entries()).map(([name, rec]) => ({
    name,
    refs: Array.from(rec.refs),
    pins: rec.pins,
  }));
}

function sceneToBoardRefs(scene: Scene): BoardRefInfo[] {
  return scene.parts.map((p) => {
    const wMm = Math.max(0.4, (p.bounds.maxXNm - p.bounds.minXNm) / 1e6);
    const hMm = Math.max(0.4, (p.bounds.maxYNm - p.bounds.minYNm) / 1e6);
    const isToroid =
      /^L\d*/i.test(p.ref) &&
      (/(?:toroid|t\d+-\d+|ft\d+-\d+)/i.test(p.name ?? '') || Math.max(wMm, hMm) >= 6.0);
    return {
      ref: p.ref,
      widthMm: wMm,
      heightMm: hMm,
      dnp: p.addIntoBom === false,
      footprint: p.name,
      ...(isToroid ? { isToroid: true } : {}),
    };
  });
}

function uniquePinCountPart(part?: Scene['parts'][number]): number {
  if (!part) return 0;
  const nums = new Set(part.pins.map((p) => String(p.number ?? '').trim()).filter(Boolean));
  return nums.size > 0 ? nums.size : part.pins.length;
}

function isRfSwitchIcPart(ref: string, part?: Scene['parts'][number]): boolean {
  const nr = normalizeRef(ref);
  if (!/^SW\d+/.test(nr)) return false;
  if (!part) return false;
  const name = part.name ?? '';
  // Reject tactile / mechanical switches (even 6-pad tact with 2 GND shield tabs or 8-pin DIP switches)
  if (/(tact|push|button|slide|dip|toggle|rocker|key|encoder|microswitch|momentary|按键|微动|拨码)/i.test(name)) {
    return false;
  }
  if (/(mux|rf|spst|spdt|sp3t|sp4t|sp6t|sp8t|analog|pe42|sky13|hgm|hmc\d|bgs\d|masw|as179|mxd|cg21|ts5a)/i.test(name)) {
    return true;
  }
  const uniqPins = uniquePinCountPart(part);
  if (uniqPins >= 6) return true;
  // 2-5 pin SMD RF switch IC heuristic: IC package + RF/ANT net
  const isSmdIcPkg = /(sot|sc-?70|qfn|dfn|son|msop|tssop)/i.test(name);
  const hasRfNet = part.pins.some((p) => /^(?:ant|rf|tx_?rf|rx_?rf|bpf|lpf)/i.test(p.net ?? ''));
  return isSmdIcPkg && hasRfNet;
}

function inferModuleArchetype(
  moduleId: string,
  label: string,
  activeRefs: string[],
  partByNormRef: Map<string, Scene['parts'][number]>,
  briefMod?: PcbBrief['modules'][number],
): LocalSubArchetype {
  const hint = `${moduleId} ${label} ${briefMod?.role ?? ''} ${briefMod?.summary ?? ''}`.toLowerCase();
  const countRealIcs = () =>
    activeRefs.filter((r) => {
      const nr = normalizeRef(r);
      return /^(?:U|IC)\d+/.test(nr) || isRfSwitchIcPart(r, partByNormRef.get(nr));
    }).length;
  const countPassives = () => activeRefs.filter((r) => /^(?:L|C|R|FB)\d+/i.test(r)).length;
  const hasConnectorRef = () => activeRefs.some((r) => /^(?:J|P|CN|CON|USB|SWD)\d+/i.test(r));

  if (/(bpf|lpf|filter_?bank|rf_?switch|mux_?bank|array_?bank)/i.test(hint)) {
    const icCount = countRealIcs();
    const passiveCount = countPassives();
    if (icCount >= 2 && passiveCount >= 2) return 'hybrid_bank';
    if (passiveCount >= 2) return 'passive_array';
  }
  if (/(hybrid)/i.test(hint)) {
    const icCount = countRealIcs();
    const passiveCount = countPassives();
    if (icCount >= 2 && passiveCount >= 2) return 'hybrid_bank';
    // Connectors + tactile switches + LED + pullup resistors are general IO / header banks, not RF filter banks
    if (hasConnectorRef() && icCount === 0) return 'ic_star';
    if (passiveCount >= 2) return 'passive_array';
  }
  if (/(power|psu|buck|boost|dcdc|dc-dc|ldo|reg|pmic|charger|vrm)/i.test(hint)) {
    return 'power_loop';
  }
  if (/(passive_?array|filter|toroid|attenuator|ladder|matching|bank)/i.test(hint)) {
    const icCount = countRealIcs();
    return icCount >= 2 ? 'hybrid_bank' : 'passive_array';
  }

  let icCount = 0;
  let inductorCount = 0;
  let toroidCount = 0;
  let passiveCount = 0;
  for (const r of activeRefs) {
    const p = partByNormRef.get(normalizeRef(r));
    if (!p) continue;
    const nr = normalizeRef(p.ref);
    if (/^(?:U|IC)\d+/.test(nr) || isRfSwitchIcPart(p.ref, p)) icCount += 1;
    else if (/^L\d+/.test(nr)) {
      inductorCount += 1;
      passiveCount += 1;
      const w = (p.bounds.maxXNm - p.bounds.minXNm) / 1e6;
      const h = (p.bounds.maxYNm - p.bounds.minYNm) / 1e6;
      if (/(?:toroid|t\d+-\d+|ft\d+-\d+)/i.test(p.name ?? '') || Math.max(w, h) >= 6.0) {
        toroidCount += 1;
      }
    } else if (/^(?:R|C|FB)\d+/.test(nr)) {
      passiveCount += 1;
    }
  }
  if (icCount >= 2 && (toroidCount >= 2 || inductorCount >= 2)) return 'hybrid_bank';
  if (icCount === 0 && passiveCount >= 2 && !hasConnectorRef()) {
    return 'passive_array';
  }
  if (inductorCount >= 1 && icCount >= 1) {
    const hasPowerRail = activeRefs.some((r) =>
      partByNormRef.get(normalizeRef(r))?.pins.some((pin) => isPowerRailNet(pin.net)),
    );
    if (hasPowerRail && /(sw|lx|ph|vout|buck|boost|pmic|reg)/i.test(activeRefs.map((r) => partByNormRef.get(normalizeRef(r))?.name ?? '').join(' '))) {
      return 'power_loop';
    }
  }
  return 'ic_star';
}

function inferBoundaryEdge(
  fromBox: { minXMm: number; minYMm: number; maxXMm: number; maxYMm: number },
  targetX: number,
  targetY: number,
): BoundaryEdge {
  const cx = 0.5 * (fromBox.minXMm + fromBox.maxXMm);
  const cy = 0.5 * (fromBox.minYMm + fromBox.maxYMm);
  const dx = targetX - cx;
  const dy = targetY - cy;
  if (Math.abs(dx) >= Math.abs(dy)) return dx >= 0 ? 'E' : 'W';
  return dy >= 0 ? 'N' : 'S';
}

function deriveSubUnits(
  archetype: LocalSubArchetype,
  activeRefs: string[],
  partByNormRef: Map<string, Scene['parts'][number]>,
): ModuleSubUnitSpec[] {
  if (archetype !== 'hybrid_bank') return [];
  const spineRefs: string[] = [];
  const bankRefs: string[] = [];
  for (const r of activeRefs) {
    const nr = normalizeRef(r);
    const p = partByNormRef.get(nr);
    if (/^(?:U|IC)\d+/.test(nr) || isRfSwitchIcPart(r, p) || (p && uniquePinCountPart(p) >= 6)) spineRefs.push(r);
    else bankRefs.push(r);
  }
  const units: ModuleSubUnitSpec[] = [];
  if (spineRefs.length > 0) {
    units.push({
      unitId: 'switch_spine',
      name: '开关/控制主干',
      archetype: 'ic_star',
      role: 'switch_spine',
      refs: spineRefs,
      anchorRefs: spineRefs,
    });
  }
  if (bankRefs.length > 0) {
    units.push({
      unitId: 'filter_bank',
      name: '无源阵列/滤波通道',
      archetype: 'passive_array',
      role: 'filter_bank',
      refs: bankRefs,
    });
  }
  return units;
}

function deriveBoundaryPortsForDraft(
  modId: string,
  box: { minXMm: number; minYMm: number; maxXMm: number; maxYMm: number },
  activeRefs: string[],
  refToMod: Map<string, string>,
  boxByMod: Map<string, { minXMm: number; minYMm: number; maxXMm: number; maxYMm: number }>,
  boardOutline: { minXMm: number; minYMm: number; maxXMm: number; maxYMm: number },
  partByNormRef: Map<string, Scene['parts'][number]>,
  brief: PcbBrief | null | undefined,
): BoundaryPortSpec[] {
  const briefNetByUpper = new Map<string, PcbBrief['nets'][number]>();
  for (const bn of brief?.nets ?? []) briefNetByUpper.set(bn.name.trim().toUpperCase(), bn);

  // Collect all nets touching active refs in this module + peer modules connected to each net
  const modNetPeerMods = new Map<string, Set<string>>();
  const modNetOriginalName = new Map<string, string>();
  const activeSet = new Set(activeRefs.map(normalizeRef));

  for (const r of activeRefs) {
    const p = partByNormRef.get(normalizeRef(r));
    if (!p) continue;
    for (const pin of p.pins) {
      const net = pin.net?.trim();
      if (!net || isGroundNet(net)) continue;
      const upper = net.toUpperCase();
      if (!modNetOriginalName.has(upper)) modNetOriginalName.set(upper, net);
      if (!modNetPeerMods.has(upper)) modNetPeerMods.set(upper, new Set<string>());
    }
  }

  for (const part of partByNormRef.values()) {
    const nr = normalizeRef(part.ref);
    if (activeSet.has(nr)) continue;
    const peerMod = refToMod.get(nr);
    if (!peerMod || peerMod === modId) continue;
    for (const pin of part.pins) {
      const net = pin.net?.trim();
      if (!net) continue;
      const peers = modNetPeerMods.get(net.toUpperCase());
      if (peers) peers.add(peerMod);
    }
  }

  const ports: BoundaryPortSpec[] = [];
  for (const [upper, peers] of modNetPeerMods.entries()) {
    const netName = modNetOriginalName.get(upper)!;
    const briefNet = briefNetByUpper.get(upper);
    const isInterModule = peers.size > 0;
    const isDeclaredExternal = Boolean(briefNet && (briefNet.module_ids.includes(modId) || briefNet.priority !== 'normal'));
    if (!isInterModule && !isDeclaredExternal) continue;

    let edge: BoundaryEdge;
    if (peers.size > 0) {
      let sx = 0, sy = 0, cnt = 0;
      for (const peerId of peers) {
        const pb = boxByMod.get(peerId);
        if (pb) {
          sx += 0.5 * (pb.minXMm + pb.maxXMm);
          sy += 0.5 * (pb.minYMm + pb.maxYMm);
          cnt += 1;
        }
      }
      edge = cnt > 0 ? inferBoundaryEdge(box, sx / cnt, sy / cnt) : 'E';
    } else {
      // Nearest board edge
      const dW = Math.abs(box.minXMm - boardOutline.minXMm);
      const dE = Math.abs(boardOutline.maxXMm - box.maxXMm);
      const dS = Math.abs(box.minYMm - boardOutline.minYMm);
      const dN = Math.abs(boardOutline.maxYMm - box.maxYMm);
      const m = Math.min(dW, dE, dS, dN);
      edge = m === dN ? 'N' : m === dS ? 'S' : m === dE ? 'E' : 'W';
    }

    let direction: BoundaryPortSpec['direction'] = 'bi';
    if (briefNet?.source_pin) {
      const srcRef = normalizeRef(briefNet.source_pin.split('.')[0] ?? '');
      if (activeSet.has(srcRef)) direction = 'out';
      else if (briefNet.sink_pins.some((sp) => activeSet.has(normalizeRef(sp.split('.')[0] ?? '')))) {
        direction = 'in';
      }
    }

    const sigClass: WorkOrderSignalClass =
      briefNet?.signal_class ??
      (isPowerRailNet(netName)
        ? 'power_rail'
        : /^(?:ant|rf|bpf|lpf|tx_?rf|rx_?rf)/i.test(netName)
          ? 'rf'
          : classifyNetHeuristic(netName).signal_class);

    ports.push({
      net: netName,
      edge,
      direction,
      signalClass: sigClass,
      ...(briefNet?.route_note ? { note: briefNet.route_note } : {}),
    });
  }

  ports.sort((a, b) => a.net.localeCompare(b.net));
  return ports;
}

function deriveLayoutGuidelinesForModule(
  modId: string,
  brief: PcbBrief | null | undefined,
  override?: MacroFloorplanModuleSpecOverride,
  globalGuidelines?: ReadonlyArray<LayoutGuidelineRef | string | Record<string, unknown>>,
): LayoutGuidelineRef[] {
  const out: LayoutGuidelineRef[] = [];
  const seen = new Set<string>();
  const add = (raw: LayoutGuidelineRef | string | Record<string, unknown> | unknown) => {
    const g = normalizeLayoutGuidelineRef(raw, out.length, 'floorplan');
    if (!g) return;
    const key = `${g.lessonId}:${g.ruleSummary}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ ...g });
  };
  for (const g of globalGuidelines ?? []) add(g);
  for (const g of (override?.layoutGuidelines as ReadonlyArray<unknown> | undefined) ?? []) add(g);

  const briefMod = brief?.modules.find((m) => m.id === modId);
  if (briefMod?.isolation_note) {
    add({
      lessonId: `brief-isolation-${modId}`,
      ruleSummary: briefMod.isolation_note,
      severity: 'must',
      stage: 'floorplan',
    });
  }
  for (const bn of brief?.nets ?? []) {
    if (bn.route_note && bn.module_ids.includes(modId)) {
      add({
        lessonId: `brief-net-${bn.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
        ruleSummary: `${bn.name}: ${bn.route_note}`,
        severity: bn.priority === 'critical' ? 'must' : 'caution',
        stage: 'layout',
      });
    }
  }
  return out;
}

/**
 * Generate a V4 P1 macro floorplan draft using optional `Macro` (`BoardFlow-HG v2.1`) neural priors,
 * preserving moduleMap/brief grouping, archetypes, boundaryPorts, subUnits, and layoutGuidelines,
 * running final geometry feasibility checks on EVERY branch (including fallback), and passing REAL
 * PCB footprints & netlist into `reconcileBriefVsPcb` + `validateWorkOrderPartition` (P0-06 / P1-13).
 */
export async function buildMacroFloorplanDraft(
  scene: Scene,
  brief?: PcbBrief | null,
  opts: MacroFloorplanAdvisorOptions & {
    partitionOptions?: PartitionValidationOptions;
    reconcileOptions?: ReconcileOptions;
    moduleSpecs?: Record<string, MacroFloorplanModuleSpecOverride>;
    layoutGuidelines?: LayoutGuidelineRef[];
  } = {},
): Promise<MacroFloorplanDraftResult> {
  const boardOutline = {
    minXMm: scene.board.minXNm / 1e6,
    minYMm: scene.board.minYNm / 1e6,
    maxXMm: scene.board.maxXNm / 1e6,
    maxYMm: scene.board.maxYNm / 1e6,
  };
  const margin = Math.max(0.0, opts.edgeMarginMm ?? 0.8);
  const minGap = Math.max(0.0, opts.minModuleGapMm ?? 0.8);

  const advisorRes = await runMacroFloorplanAdvisorDetailed(scene, { ...opts, brief });
  const macroAdvice = advisorRes.ok ? advisorRes.advice : null;
  const dnpSet = new Set(scene.parts.filter((p) => p.addIntoBom === false).map((p) => normalizeRef(p.ref)));
  const partByNormRef = new Map(scene.parts.map((p) => [normalizeRef(p.ref), p]));
  const briefModById = new Map((brief?.modules ?? []).map((m) => [m.id, m]));

  // Build draft module boxes either from Macro ONNX advice OR fallback preserving moduleMap -> brief -> topology grouping!
  let draftModules: MacroModuleDraftBox[] = [];
  let feasible = true;
  const feasibilityIssues: string[] = [];

  if (macroAdvice && macroAdvice.modules.length > 0) {
    draftModules = macroAdvice.modules;
  } else {
    if (!advisorRes.ok && advisorRes.status === 'geometry_infeasible') {
      feasible = false;
      feasibilityIssues.push(advisorRes.reason);
    }

    // Fallback grouping priority: explicit moduleMap -> brief -> training topology grouping -> single board_core
    const groupRefsMap = new Map<string, { label: string; refs: string[] }>();
    const addToGroup = (id: string, label: string, ref: string) => {
      let g = groupRefsMap.get(id);
      if (!g) {
        g = { label, refs: [] };
        groupRefsMap.set(id, g);
      }
      if (!g.refs.some((r) => normalizeRef(r) === normalizeRef(ref))) {
        g.refs.push(ref);
      }
    };

    const refAssigned = new Map<string, string>();
    if (brief?.modules.length) {
      for (const bm of buildBriefModulesFromPcbBrief(brief)) {
        for (const r of [...bm.refs, ...(bm.dnpRefs ?? [])]) {
          refAssigned.set(normalizeRef(r), bm.moduleId);
        }
      }
    }
    if (opts.moduleMap) {
      for (const [r, modId] of Object.entries(opts.moduleMap)) {
        refAssigned.set(normalizeRef(r), modId);
      }
    }

    // If neither moduleMap nor brief covers all parts, use training-aligned topology grouping from buildMacroInputsFromScene
    const builtForTopo = buildMacroInputsFromScene(scene, { ...opts, brief });
    const topoModByRef = new Map<string, { id: string; label: string }>();
    if (builtForTopo) {
      for (let i = 0; i < builtForTopo.meta.V; i++) {
        const ref = builtForTopo.meta.refs[i];
        const modId = builtForTopo.meta.moduleIds[builtForTopo.meta.moduleIndexByComp[i]];
        topoModByRef.set(normalizeRef(ref), {
          id: modId,
          label: builtForTopo.meta.moduleLabels[modId] ?? modId,
        });
      }
    }

    for (const part of scene.parts) {
      const nr = normalizeRef(part.ref);
      const explicitMod = refAssigned.get(nr);
      if (explicitMod) {
        const label = briefModById.get(explicitMod)?.name ?? explicitMod;
        addToGroup(explicitMod, label, part.ref);
      } else {
        const topo = topoModByRef.get(nr);
        if (topo) {
          addToGroup(topo.id, topo.label, part.ref);
        } else {
          addToGroup('board_core', '主功能区', part.ref);
        }
      }
    }

    const density = Math.max(1.2, opts.densityFactor ?? 1.9);
    const fixedPointsByModule = new Map<string, Array<{ ref: string; xMm: number; yMm: number }>>();
    const minPartDimsByModule = new Map<
      string,
      { minDim: number; maxDim: number; requiredMinW?: number; requiredMinH?: number }
    >();
    const extraLocked = new Set((opts.lockedRefs ?? []).map(normalizeRef));
    const edgePrefMap = normalizeEdgePreferenceMap(opts.edgePreferences);
    const availW = Math.max(0.1, boardOutline.maxXMm - boardOutline.minXMm - 2 * margin);
    const availH = Math.max(0.1, boardOutline.maxYMm - boardOutline.minYMm - 2 * margin);

    const rawFallbackDrafts: MacroModuleDraftBox[] = [];
    const fallbackSpecs: PartitionModuleSpec[] = [];
    for (const [modId, g] of groupRefsMap.entries()) {
      const activePartsInMod = g.refs
        .filter((r) => !dnpSet.has(normalizeRef(r)))
        .map((r) => partByNormRef.get(normalizeRef(r)))
        .filter((p): p is Scene['parts'][number] => Boolean(p));
      if (activePartsInMod.length === 0) continue;

      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      let sumX = 0, sumY = 0, sumArea = 0, maxW = 0, maxH = 0;
      let prefEdge: CanonicalBoardEdge | null = edgePrefMap.get(modId) ?? null;
      for (const p of activePartsInMod) {
        const w = Math.max(0.4, (p.bounds.maxXNm - p.bounds.minXNm) / 1e6);
        const h = Math.max(0.4, (p.bounds.maxYNm - p.bounds.minYNm) / 1e6);
        const px = p.xNm / 1e6;
        const py = p.yNm / 1e6;
        const boardPolyFb = scene.boardPolygon && scene.boardPolygon.length >= 3 ? scene.boardPolygon : undefined;
        const boardHolesFb = scene.boardHoles ?? [];
        const ptInBoardFb = (xNm: number, yNm: number) => {
          if (boardPolyFb) {
            const pt = { xNm: Math.round(xNm), yNm: Math.round(yNm) };
            return (
              pointInOrOnPolygonNm(pt, boardPolyFb) &&
              !boardHolesFb.some((hh) => hh.length >= 3 && pointStrictlyInsidePolygonNm(pt, hh))
            );
          }
          return (
            xNm >= scene.board.minXNm &&
            xNm <= scene.board.maxXNm &&
            yNm >= scene.board.minYNm &&
            yNm <= scene.board.maxYNm
          );
        };
        const ovMinX = Math.max(scene.board.minXNm, p.bounds.minXNm);
        const ovMaxX = Math.min(scene.board.maxXNm, p.bounds.maxXNm);
        const ovMinY = Math.max(scene.board.minYNm, p.bounds.minYNm);
        const ovMaxY = Math.min(scene.board.maxYNm, p.bounds.maxYNm);
        const insideBoard =
          ptInBoardFb(p.xNm, p.yNm) ||
          p.pins.some((pin) => ptInBoardFb(pin.xNm, pin.yNm)) ||
          (ovMaxX - ovMinX >= 500_000 &&
            ovMaxY - ovMinY >= 500_000 &&
            ptInBoardFb(0.5 * (ovMinX + ovMaxX), 0.5 * (ovMinY + ovMaxY)));
        const clampedPx = Math.max(boardOutline.minXMm, Math.min(boardOutline.maxXMm, px));
        const clampedPy = Math.max(boardOutline.minYMm, Math.min(boardOutline.maxYMm, py));
        sumX += insideBoard ? clampedPx : 0.5 * (boardOutline.minXMm + boardOutline.maxXMm);
        sumY += insideBoard ? clampedPy : 0.5 * (boardOutline.minYMm + boardOutline.maxYMm);
        sumArea += w * h;
        maxW = Math.max(maxW, w);
        maxH = Math.max(maxH, h);
        if (insideBoard) {
          minX = Math.min(minX, Math.max(boardOutline.minXMm, p.bounds.minXNm / 1e6));
          minY = Math.min(minY, Math.max(boardOutline.minYMm, p.bounds.minYNm / 1e6));
          maxX = Math.max(maxX, Math.min(boardOutline.maxXMm, p.bounds.maxXNm / 1e6));
          maxY = Math.max(maxY, Math.min(boardOutline.maxYMm, p.bounds.maxYNm / 1e6));
        }
        if (!prefEdge) {
          prefEdge = edgePrefMap.get(p.ref) ?? edgePrefMap.get(normalizeRef(p.ref)) ?? null;
        }

        const pMin = Math.min(w, h);
        const pMax = Math.max(w, h);
        const prevReq = minPartDimsByModule.get(modId);
        let reqMinW = prevReq?.requiredMinW ?? 0;
        let reqMinH = prevReq?.requiredMinH ?? 0;
        if (pMax > availH + 1e-3 && pMax <= availW + 1e-3) reqMinW = Math.max(reqMinW, pMax + 0.5);
        else if (pMax > availW + 1e-3 && pMax <= availH + 1e-3) reqMinH = Math.max(reqMinH, pMax + 0.5);
        minPartDimsByModule.set(modId, {
          minDim: Math.max(prevReq?.minDim ?? 0, pMin),
          maxDim: Math.max(prevReq?.maxDim ?? 0, pMax),
          ...(reqMinW > 0 ? { requiredMinW: reqMinW } : {}),
          ...(reqMinH > 0 ? { requiredMinH: reqMinH } : {}),
        });
        if (insideBoard && (p.fixed || extraLocked.has(normalizeRef(p.ref)))) {
          const fl = fixedPointsByModule.get(modId) ?? [];
          fl.push({ ref: p.ref, xMm: round3(clampedPx), yMm: round3(clampedPy) });
          fixedPointsByModule.set(modId, fl);
        }
      }

      const reqDims = minPartDimsByModule.get(modId) ?? { minDim: 1, maxDim: 1 };
      const cx = sumX / activePartsInMod.length;
      const cy = sumY / activePartsInMod.length;
      const spanW = Number.isFinite(minX) ? Math.max(maxW + 1.0, maxX - minX + 1.5) : maxW + 1.5;
      const spanH = Number.isFinite(minY) ? Math.max(maxH + 1.0, maxY - minY + 1.5) : maxH + 1.5;
      const targetArea = Math.max(4.0, sumArea * density);
      const maxRatio = Math.max(2.2, (reqDims.maxDim + 2.0) / Math.max(2.0, reqDims.minDim + 2.0));
      const ratio = Math.max(1 / maxRatio, Math.min(maxRatio, spanW / Math.max(0.5, spanH)));
      const boxW = Math.max(reqDims.requiredMinW ?? 0, spanW, Math.sqrt(targetArea * ratio));
      const boxH = Math.max(reqDims.requiredMinH ?? 0, spanH, Math.sqrt(targetArea / ratio));
      rawFallbackDrafts.push({
        moduleId: modId,
        label: g.label,
        refs: g.refs.slice(),
        centroidXMm: round3(cx),
        centroidYMm: round3(cy),
        regionBox: {
          minXMm: round3(cx - boxW * 0.5),
          minYMm: round3(cy - boxH * 0.5),
          maxXMm: round3(cx + boxW * 0.5),
          maxYMm: round3(cy + boxH * 0.5),
        },
        estimatedAreaMm2: round3(sumArea),
        allocatedAreaMm2: round3(boxW * boxH),
      });
      fallbackSpecs.push({
        moduleId: modId,
        label: g.label,
        refs: g.refs.slice(),
        targetCx: cx,
        targetCy: cy,
        footprintAreaMm2: sumArea,
        desiredAreaMm2: targetArea,
        minPartDimMm: reqDims.minDim,
        maxPartDimMm: reqDims.maxDim,
        requiredMinWMm: Math.max(reqDims.requiredMinW ?? reqDims.minDim, 1.0),
        requiredMinHMm: Math.max(reqDims.requiredMinH ?? reqDims.minDim, 1.0),
        preferredEdge: prefEdge,
        fixedPoints: fixedPointsByModule.get(modId) ?? [],
      });
    }

    const usableFallback: RegionBoxMm = {
      minXMm: boardOutline.minXMm + margin,
      minYMm: boardOutline.minYMm + margin,
      maxXMm: boardOutline.maxXMm - margin,
      maxYMm: boardOutline.maxYMm - margin,
    };
    const guilFallback =
      fixedPointsByModule.size === 0 && fallbackSpecs.length >= 1
        ? buildGuillotinePartition(fallbackSpecs, usableFallback, minGap, 'auto')
        : null;
    const guilOk =
      guilFallback &&
      verifyMacroModuleBoxesFeasibility(guilFallback, boardOutline, {
        edgeMarginMm: margin,
        minModuleGapMm: minGap,
        fixedPointsByModule,
        minPartDimsByModule,
        boardPolygon: scene.boardPolygon,
        boardHoles: scene.boardHoles,
        boardOutlineKind: scene.boardOutlineKind,
      }).feasible;

    draftModules = guilOk
      ? guilFallback!
      : legalizeMacroModuleBoxes(rawFallbackDrafts, boardOutline, {
          edgeMarginMm: margin,
          minModuleGapMm: minGap,
          fixedPointsByModule,
          minPartDimsByModule,
        });

    const fallbackCheck = verifyMacroModuleBoxesFeasibility(draftModules, boardOutline, {
      edgeMarginMm: margin,
      minModuleGapMm: minGap,
      fixedPointsByModule,
      minPartDimsByModule,
      boardPolygon: scene.boardPolygon,
      boardHoles: scene.boardHoles,
      boardOutlineKind: scene.boardOutlineKind,
    });
    if (!fallbackCheck.feasible) {
      feasible = false;
      feasibilityIssues.push(...fallbackCheck.reasons);
    }
  }

  // Attach any board DNP parts whose module wasn't included in active Macro output
  const assignedDnp = new Set<string>();
  const refToModFinal = new Map<string, string>();
  const boxByModFinal = new Map<string, { minXMm: number; minYMm: number; maxXMm: number; maxYMm: number }>();
  for (const m of draftModules) {
    boxByModFinal.set(m.moduleId, m.regionBox);
    for (const r of m.refs) {
      const nr = normalizeRef(r);
      refToModFinal.set(nr, m.moduleId);
      if (dnpSet.has(nr)) assignedDnp.add(nr);
    }
  }
  const extraDnpByMod = new Map<string, string[]>();
  const addExtraDnp = (modId: string, ref: string, nr: string) => {
    if (assignedDnp.has(nr) || !boxByModFinal.has(modId)) return;
    assignedDnp.add(nr);
    let arr = extraDnpByMod.get(modId);
    if (!arr) {
      arr = [];
      extraDnpByMod.set(modId, arr);
    }
    arr.push(ref);
  };
  if (opts.moduleMap) {
    for (const [r, modId] of Object.entries(opts.moduleMap)) {
      const nr = normalizeRef(r);
      if (dnpSet.has(nr)) addExtraDnp(modId, partByNormRef.get(nr)?.ref ?? r, nr);
    }
  }
  if (brief?.modules?.length) {
    for (const bm of buildBriefModulesFromPcbBrief(brief)) {
      for (const r of [...bm.refs, ...(bm.dnpRefs ?? [])]) {
        const nr = normalizeRef(r);
        if (dnpSet.has(nr)) addExtraDnp(bm.moduleId, partByNormRef.get(nr)?.ref ?? r, nr);
      }
    }
  }

  const workOrders: ModuleWorkOrder[] = draftModules.map((m) => {
    const activeRefs = m.refs.filter((r) => !dnpSet.has(normalizeRef(r)));
    const dnpRefs = [
      ...m.refs.filter((r) => dnpSet.has(normalizeRef(r))),
      ...(extraDnpByMod.get(m.moduleId) ?? []),
    ];
    const override = opts.moduleSpecs?.[m.moduleId];
    const briefMod = briefModById.get(m.moduleId);

    const archetype =
      override?.archetype ??
      inferModuleArchetype(m.moduleId, m.label, activeRefs, partByNormRef, briefMod);
    const boundaryPorts =
      override?.boundaryPorts ??
      deriveBoundaryPortsForDraft(
        m.moduleId,
        m.regionBox,
        activeRefs,
        refToModFinal,
        boxByModFinal,
        boardOutline,
        partByNormRef,
        brief,
      );
    const subUnits =
      override?.subUnits ?? deriveSubUnits(archetype, activeRefs, partByNormRef);
    const layoutGuidelines = deriveLayoutGuidelinesForModule(
      m.moduleId,
      brief,
      override,
      opts.layoutGuidelines,
    );
    const powerDomains =
      override?.powerDomains ??
      (briefMod?.power_domains?.length ? briefMod.power_domains.slice() : undefined);
    const isolationDomain = override?.isolationDomain ?? briefMod?.isolation_note;
    const rfKeepout =
      override?.rfKeepout ??
      (/(rf|bpf|lpf|ant|lna|mixer|vco|balun)/i.test(`${m.moduleId} ${m.label} ${briefMod?.isolation_note ?? ''}`)
        ? true
        : undefined);

    return {
      moduleId: m.moduleId,
      name: m.label,
      archetype,
      refs: activeRefs,
      dnpRefs,
      regionBox: m.regionBox,
      boundaryPorts,
      subUnits,
      layoutGuidelines,
      ...(rfKeepout !== undefined ? { rfKeepout } : {}),
      ...(isolationDomain ? { isolationDomain } : {}),
      ...(powerDomains ? { powerDomains } : {}),
      ...(override?.notes ? { notes: override.notes } : {}),
    };
  });

  // Pass REAL PCB parts & REAL PCB nets into both partition validation and brief reconciliation (P0-06)!
  const pcbParts = sceneToPcbParts(scene);
  const pcbNets = sceneToPcbNets(scene);

  const partitionReport = validateWorkOrderPartition(
    workOrders,
    sceneToBoardRefs(scene),
    boardOutline,
    {
      ...opts.partitionOptions,
      pcbParts: opts.partitionOptions?.pcbParts ?? pcbParts,
      pcbNets: opts.partitionOptions?.pcbNets ?? pcbNets,
    },
  );
  if (!partitionReport.valid) {
    feasible = false;
  }

  const hasValidBrief = Boolean(brief && brief.modules.length > 0);
  const briefReconcile = hasValidBrief
    ? reconcileBriefVsPcb(buildBriefModulesFromPcbBrief(brief!), pcbParts, pcbNets, opts.reconcileOptions)
    : null;

  const baselineStatus: FloorplanBaselineVerificationStatus = !hasValidBrief
    ? 'unverified_no_brief'
    : briefReconcile!.readyForFloorplan
      ? 'verified'
      : 'failed';

  // V2-P0-03: Unverified (no brief) or failed reconcile MUST NEVER be lockable!
  const lockable =
    baselineStatus === 'verified' &&
    feasible &&
    partitionReport.valid &&
    Boolean(briefReconcile?.readyForFloorplan);

  // Synthesize a ready-to-use `pcb-floorplan/v1` contract + preview quality + ASCII visualization
  let suggestedFloorplan: PcbFloorplan | null = null;
  let floorplanQuality: FloorplanPreviewResult | null = null;
  let asciiMap: string | undefined;

  if (workOrders.length > 0) {
    const predByNormRef = new Map(
      (macroAdvice?.componentPredictions ?? []).map((p) => [normalizeRef(p.ref), p]),
    );
    const clampSafeRange = (val: number, lo: number, hi: number) =>
      lo <= hi ? Math.max(lo, Math.min(hi, val)) : 0.5 * (lo + hi);
    const boardSafeMinX = boardOutline.minXMm + 0.55;
    const boardSafeMaxX = boardOutline.maxXMm - 0.55;
    const boardSafeMinY = boardOutline.minYMm + 0.55;
    const boardSafeMaxY = boardOutline.maxYMm - 0.55;
    const zones: PcbFloorplan['zones'] = workOrders.map((wo) => {
      const zx = round2(Math.max(boardOutline.minXMm, wo.regionBox.minXMm));
      const zy = round2(Math.max(boardOutline.minYMm, wo.regionBox.minYMm));
      const zMaxX = round2(Math.min(boardOutline.maxXMm, wo.regionBox.maxXMm));
      const zMaxY = round2(Math.min(boardOutline.maxYMm, wo.regionBox.maxYMm));
      return {
        module_id: wo.moduleId,
        label: wo.name || wo.moduleId,
        x_mm: zx,
        y_mm: zy,
        width_mm: round2(Math.max(0.5, zMaxX - zx)),
        height_mm: round2(Math.max(0.5, zMaxY - zy)),
        layer: 'top',
        ...(wo.isolationDomain ? { keepout_note: wo.isolationDomain } : {}),
      };
    });

    const anchors: PcbFloorplan['anchors'] = [];
    const seenAnchor = new Set<string>();
    const minAnchorSepMm = 3.1;
    const scenePolySyn =
      scene.boardPolygon && scene.boardPolygon.length >= 3 && scene.boardOutlineKind !== 'rect'
        ? scene.boardPolygon
        : undefined;
    const sceneHolesSyn = scene.boardHoles ?? [];
    for (const wo of workOrders) {
      const rb = wo.regionBox;
      const candRefs = wo.refs
        .filter((r) => {
          const nr = normalizeRef(r);
          const p = partByNormRef.get(nr);
          return (
            /^(?:U|IC|J|P|CN|CON|USB|SWD|Y|X|T|K)\d+/.test(nr) ||
            isRfSwitchIcPart(r, p) ||
            (p !== undefined && uniquePinCountPart(p) >= 4)
          );
        })
        .slice(0, 6);
      const chosen = candRefs.length > 0 ? candRefs : wo.refs.slice(0, 2);
      const loX = Math.max(boardSafeMinX, rb.minXMm + 0.5);
      const hiX = Math.min(boardSafeMaxX, rb.maxXMm - 0.5);
      const loY = Math.max(boardSafeMinY, rb.minYMm + 0.5);
      const hiY = Math.min(boardSafeMaxY, rb.maxYMm - 0.5);
      let placedForModule = 0;

      for (let idx = 0; idx < chosen.length; idx++) {
        const ref = chosen[idx];
        const nr = normalizeRef(ref);
        if (seenAnchor.has(nr)) continue;
        seenAnchor.add(nr);
        const pred = predByNormRef.get(nr);
        const layer: 'top' | 'bottom' = pred?.isBottom ? 'bottom' : 'top';
        const baseX = clampSafeRange(pred ? pred.xMm : 0.5 * (rb.minXMm + rb.maxXMm), loX, hiX);
        const baseY = clampSafeRange(pred ? pred.yMm : 0.5 * (rb.minYMm + rb.maxYMm), loY, hiY);

        const isSpotValid = (cx: number, cy: number): boolean => {
          if (anchors.some((a) => a.layer === layer && Math.hypot(a.x_mm - cx, a.y_mm - cy) < minAnchorSepMm)) {
            return false;
          }
          if (scenePolySyn) {
            return boxInsideBoardPolygonNm(
              {
                minXNm: Math.round((cx - 0.25) * 1e6),
                minYNm: Math.round((cy - 0.25) * 1e6),
                maxXNm: Math.round((cx + 0.25) * 1e6),
                maxYNm: Math.round((cy + 0.25) * 1e6),
              },
              scenePolySyn,
              sceneHolesSyn,
              250_000,
            );
          }
          return true;
        };

        let ax = round2(baseX);
        let ay = round2(baseY);
        let foundSpot = isSpotValid(ax, ay);
        // Spiral outward from immutable (baseX, baseY) at radii 3.4, 6.2, 9.5 mm
        const radii = [3.4, 6.2, 9.5];
        for (const radius of radii) {
          if (foundSpot) break;
          for (let step = 0; step < 12; step++) {
            const angle = (step * Math.PI) / 6;
            const candX = round2(clampSafeRange(baseX + Math.cos(angle) * radius, loX, hiX));
            const candY = round2(clampSafeRange(baseY + Math.sin(angle) * radius, loY, hiY));
            if (isSpotValid(candX, candY)) {
              ax = candX;
              ay = candY;
              foundSpot = true;
              break;
            }
          }
        }
        // Keep >= 1 anchor per module; skip extra crowded anchors in tiny zones so preview stays valid
        if (!foundSpot && placedForModule > 0) continue;
        placedForModule += 1;
        anchors.push({
          ref,
          module_id: wo.moduleId,
          x_mm: ax,
          y_mm: ay,
          rotation_deg: pred?.rotationDeg ?? 0,
          layer,
          fixed: false,
          rationale: pred
            ? `Macro+ref4_damped 预测落位 (${pred.rotationDeg}°)`
            : '分区中心初始宏观锚点',
        });
      }
    }

    let topo: TopologyMatrixResult | null = null;
    if (brief) {
      try {
        topo = computeTopologyMatrix(brief, scene);
      } catch {
        topo = null;
      }
    }
    const powerTree: PcbFloorplan['power_tree'] = [];
    for (const pt of topo?.power_tree ?? []) {
      const rawFrom = pt.source_candidates[0]?.split('.')[0]?.trim();
      const fromRef = rawFrom || anchors[0]?.ref || 'J1';
      const toRefs = Array.from(
        new Set(
          (brief?.nets ?? [])
            .filter((n) => n.name.toUpperCase() === pt.rail.toUpperCase())
            .flatMap((n) => (Array.isArray(n.sink_pins) ? n.sink_pins : []).map((sp) => sp.split('.')[0]))
            .filter((r) => r && normalizeRef(r) !== normalizeRef(fromRef)),
        ),
      );
      if (toRefs.length > 0) {
        powerTree.push({ rail: pt.rail, from_ref: fromRef, to_refs: toRefs });
      }
    }
    const interModuleFlows: PcbFloorplan['inter_module_flows'] = (topo?.coupling_edges ?? [])
      .slice(0, 12)
      .map((e) => ({
        from_module: e.from_module,
        to_module: e.to_module,
        nets: e.nets.slice(0, 24),
        signal_class: e.signal_classes[0] ?? 'misc',
      }));

    try {
      const candidateFp = PcbFloorplanSchema.parse({
        schema_version: 'pcb-floorplan/v1',
        board_outline_mm: {
          width: round2(boardOutline.maxXMm - boardOutline.minXMm),
          height: round2(boardOutline.maxYMm - boardOutline.minYMm),
          min_x: round2(boardOutline.minXMm),
          min_y: round2(boardOutline.minYMm),
          max_x: round2(boardOutline.maxXMm),
          max_y: round2(boardOutline.maxYMm),
        },
        power_tree: powerTree,
        zones,
        anchors,
        inter_module_flows: interModuleFlows,
        notes: macroAdvice
          ? `由 Macro (BoardFlow-HG v2.1${macroAdvice.usedSchematicPriors ? ' + SCH先验' : ''} + ref4_damped, 策略=${macroAdvice.metrics?.strategy ?? 'auto'}) 自动合成`
          : '由几何回退分箱自动合成',
      });
      suggestedFloorplan = candidateFp;
      floorplanQuality = previewFloorplanPlacement(candidateFp, brief, scene);
    } catch {
      suggestedFloorplan = null;
      floorplanQuality = null;
    }

    asciiMap = renderAsciiFloorplanMap(
      boardOutline,
      workOrders.map((wo) => ({ moduleId: wo.moduleId, regionBox: wo.regionBox })),
      anchors.map((a) => ({ ref: a.ref, xMm: a.x_mm, yMm: a.y_mm })),
      scene.boardOutlineKind ?? 'rect',
    );
  }

  return {
    usedMacroNeural: Boolean(macroAdvice),
    usedSchematicPriors: Boolean(macroAdvice?.usedSchematicPriors),
    advisorStatus: advisorRes.status,
    ...(advisorRes.ok ? {} : { advisorReason: advisorRes.reason }),
    feasible,
    feasibilityIssues,
    lockable,
    baselineStatus,
    macroAdvice,
    workOrders,
    partitionReport,
    briefReconcile,
    ...(suggestedFloorplan ? { suggestedFloorplan } : {}),
    ...(floorplanQuality ? { floorplanQuality } : {}),
    ...(asciiMap ? { asciiMap } : {}),
    ...(macroAdvice?.warnings?.length ? { warnings: macroAdvice.warnings } : {}),
  };
}

/**
 * Direct V4 P1 gate helper: validates explicit `ModuleWorkOrder[]` against board refs/outline
 * and optionally runs 1-second `reconcileBriefVsPcb` with real PCB netlist.
 */
export function evaluateFloorplanWorkOrders(args: {
  workOrders: ModuleWorkOrder[];
  boardRefs: BoardRefInfo[];
  boardOutline: { minXMm: number; minYMm: number; maxXMm: number; maxYMm: number };
  partitionOptions?: PartitionValidationOptions;
  briefModules?: BriefModuleInput[];
  pcbParts?: PcbPartInput[];
  pcbNets?: PcbNetInput[];
  reconcileOptions?: ReconcileOptions;
}): {
  partitionReport: WorkOrderPartitionReport;
  briefReconcile: BriefReconcileReport | null;
} {
  const partitionReport = validateWorkOrderPartition(
    args.workOrders,
    args.boardRefs,
    args.boardOutline,
    {
      ...args.partitionOptions,
      ...(args.pcbNets && !args.partitionOptions?.pcbNets ? { pcbNets: args.pcbNets } : {}),
      ...(args.pcbParts && !args.partitionOptions?.pcbParts ? { pcbParts: args.pcbParts } : {}),
    },
  );
  const briefReconcile =
    args.briefModules && args.pcbParts
      ? reconcileBriefVsPcb(args.briefModules, args.pcbParts, args.pcbNets ?? [], args.reconcileOptions)
      : null;
  return { partitionReport, briefReconcile };
}
