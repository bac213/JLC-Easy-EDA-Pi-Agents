import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import {
  PcbBriefSchema,
  PcbConstraintsSchema,
  parsePcbBriefYaml,
  parsePcbConstraintsYaml,
  renderPcbBriefMarkdown,
  stringifyPcbBriefYaml,
  stringifyPcbConstraintsYaml,
  type PcbBrief,
  type PcbConstraints,
  type PcbPriority,
  type PcbSignalClass,
} from '@eda-pi/protocol';
import type { Pin, Scene, VerifiedDecoupling } from './scene.js';
import { common, ground } from './signalPaths.js';

export const PCB_BRIEF_YAML_REL = '.eda-agent/pcb-brief.yaml';
export const PCB_BRIEF_MD_REL = '.eda-agent/pcb-brief.md';
export const PCB_CONSTRAINTS_YAML_REL = '.eda-agent/pcb-constraints.yaml';

const POWER_RAIL_RE = /^(?:[adp]?vcc|[adp]?vdd|[adp]?[0-9]+v[0-9]*|vbus|vbat|vin|vout|vsys|vref|avdd|dvdd|pvdd|vcore|vreg|\+?\d+(?:\.\d+)?v(?:\d+)?)$/i;
const CLOCK_RE = /(?:^|[_-])(mclk|bclk|lrclk|sclk|sck|clk|xtal|osc|hse|lse|mco|x[io]n?)(?:$|[_-\d])/i;
const DIFF_RE = /(?:^|[_-])(dp|dm|d\+|d-|usb_d[pm]|can[hl]|eth_[tr]x[pn]|lvds|[iq]_[pn]|line_[lr][pn]|mic[pn])(?:$|[_-\d])|(?:_[pn]|[+-])$/i;
const ANALOG_RE = /(?:^|[_-])(vref|avdd|agnd|ain|aout|adc|dac|line|mic|hp|spk|audio|sense|isense|vsense|fb|comp|ntc)(?:$|[_-\d])/i;
const HIGH_SPEED_RE = /(?:^|[_-])(spi|qspi|i2s|sdio|usb|eth|rmii|rgmii|mi[io]|mosi|miso|txd?|rxd?|sda|scl|swdio|swclk|jtag)(?:$|[_-\d])/i;
const RESET_CTRL_RE = /(?:^|[_-])(n?rst|reset|boot\d?|en|enable|cs\d?|nss|int\d?|irq|wake|pgood|fault|shdn)(?:$|[_-\d])/i;
const PASSIVE_REF_RE = /^(?:R|C|L|FB|RN|RP)\d+/i;

export function classifyNetHeuristic(netName: string): {
  signal_class: PcbSignalClass;
  priority: PcbPriority;
} {
  const n = netName.trim();
  if (!n) return { signal_class: 'misc', priority: 'low' };
  if (ground.test(n)) return { signal_class: 'power_gnd', priority: 'high' };
  if (CLOCK_RE.test(n)) return { signal_class: 'clock', priority: 'critical' };
  if (DIFF_RE.test(n)) return { signal_class: 'diff_pair', priority: 'critical' };
  if (ANALOG_RE.test(n)) return { signal_class: 'analog_sensitive', priority: 'high' };
  if (POWER_RAIL_RE.test(n)) return { signal_class: 'power_rail', priority: 'high' };
  if (HIGH_SPEED_RE.test(n)) return { signal_class: 'high_speed', priority: 'high' };
  if (RESET_CTRL_RE.test(n)) return { signal_class: 'reset_ctrl', priority: 'normal' };
  if (/^\$/.test(n)) return { signal_class: 'misc', priority: 'normal' };
  return { signal_class: 'gpio', priority: 'normal' };
}

function safeResolveAgentFile(workspaceDir: string, relPath: string): string {
  const root = path.resolve(workspaceDir);
  const full = path.resolve(root, relPath);
  const rel = path.relative(root, full);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('路径越出当前工程目录');
  }
  return full;
}

export function readPcbBrief(workspaceDir: string): PcbBrief | null {
  try {
    const file = safeResolveAgentFile(workspaceDir, PCB_BRIEF_YAML_REL);
    if (!fs.existsSync(file)) return null;
    const raw = fs.readFileSync(file, 'utf8');
    return parsePcbBriefYaml(raw);
  } catch {
    return null;
  }
}

export function savePcbBrief(
  workspaceDir: string,
  input: unknown,
): { brief: PcbBrief; yamlPath: string; mdPath: string } {
  const yamlPath = safeResolveAgentFile(workspaceDir, PCB_BRIEF_YAML_REL);
  const mdPath = safeResolveAgentFile(workspaceDir, PCB_BRIEF_MD_REL);
  const base = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
  const brief = PcbBriefSchema.parse({
    ...base,
    generated_at: typeof base.generated_at === 'string' && base.generated_at.trim()
      ? base.generated_at
      : new Date().toISOString(),
  });
  fs.mkdirSync(path.dirname(yamlPath), { recursive: true });
  fs.writeFileSync(yamlPath, stringifyPcbBriefYaml(brief), 'utf8');
  fs.writeFileSync(mdPath, renderPcbBriefMarkdown(brief), 'utf8');
  return { brief, yamlPath, mdPath };
}

export function readPcbConstraintsStrict(workspaceDir: string): PcbConstraints | null {
  const file = safeResolveAgentFile(workspaceDir, PCB_CONSTRAINTS_YAML_REL);
  if (!fs.existsSync(file)) return null;
  try {
    return parsePcbConstraintsYaml(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`现有 ${PCB_CONSTRAINTS_YAML_REL} 解析或 Schema 校验失败，已拒绝静默覆盖（请先修复 YAML）：${detail}`);
  }
}

export function inspectPcbConstraintsFile(workspaceDir: string): {
  constraints: PcbConstraints | null;
  parseError?: string;
} {
  try {
    return { constraints: readPcbConstraintsStrict(workspaceDir) };
  } catch (err) {
    return {
      constraints: null,
      parseError: err instanceof Error ? err.message : String(err),
    };
  }
}

export function readPcbConstraints(workspaceDir: string): PcbConstraints | null {
  try {
    return readPcbConstraintsStrict(workspaceDir);
  } catch {
    return null;
  }
}

export function savePcbConstraints(
  workspaceDir: string,
  input: unknown,
): { constraints: PcbConstraints; yamlPath: string } {
  const yamlPath = safeResolveAgentFile(workspaceDir, PCB_CONSTRAINTS_YAML_REL);
  const constraints = PcbConstraintsSchema.parse(input);
  fs.mkdirSync(path.dirname(yamlPath), { recursive: true });
  fs.writeFileSync(yamlPath, stringifyPcbConstraintsYaml(constraints), 'utf8');
  return { constraints, yamlPath };
}

interface ContractScanSummary {
  has_plan_yaml: boolean;
  plan_project?: string;
  plan_tasks: Array<{
    id: string;
    name: string;
    status?: string;
    target_page?: string;
    in_scope?: string[];
  }>;
  circuit_files: string[];
  modules: Array<{
    file: string;
    module_id: string;
    components: Array<{ ref: string; value?: string; part?: string; package?: string; dnp?: boolean }>;
    nets: Array<{ name: string; members: string[] }>;
  }>;
}

function collectCircuitYamls(dir: string, depth = 0, out: string[] = []): string[] {
  if (depth > 3 || !fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectCircuitYamls(full, depth + 1, out);
    } else if (entry.isFile() && /^circuit(?:[-_].+)?\.ya?ml$/i.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function scanExistingSchContracts(workspaceDir: string): ContractScanSummary {
  const agentDir = safeResolveAgentFile(workspaceDir, '.eda-agent');
  const out: ContractScanSummary = {
    has_plan_yaml: false,
    plan_tasks: [],
    circuit_files: [],
    modules: [],
  };
  if (!fs.existsSync(agentDir)) return out;

  const planPath = path.join(agentDir, 'plan.yaml');
  if (fs.existsSync(planPath)) {
    out.has_plan_yaml = true;
    try {
      const parsed = parseYaml(fs.readFileSync(planPath, 'utf8')) as Record<string, unknown> | null;
      if (parsed && typeof parsed === 'object') {
        if (typeof parsed.project === 'string') out.plan_project = parsed.project;
        if (Array.isArray(parsed.tasks)) {
          for (const t of parsed.tasks) {
            if (!t || typeof t !== 'object') continue;
            const rec = t as Record<string, unknown>;
            out.plan_tasks.push({
              id: String(rec.id ?? ''),
              name: String(rec.name ?? rec.title ?? rec.id ?? ''),
              status: typeof rec.status === 'string' ? rec.status : undefined,
              target_page: typeof rec.target_page === 'string' ? rec.target_page : undefined,
              in_scope: Array.isArray(rec.in_scope) ? rec.in_scope.map(String) : undefined,
            });
          }
        }
      }
    } catch {
      /* tolerate malformed draft plan */
    }
  }

  for (const full of collectCircuitYamls(agentDir)) {
    const rel = path.relative(workspaceDir, full).replace(/\\/g, '/');
    out.circuit_files.push(rel);
    try {
      const parsed = parseYaml(fs.readFileSync(full, 'utf8')) as Record<string, unknown> | null;
      if (!parsed || typeof parsed !== 'object') continue;
      const moduleId = String(
        parsed.module ?? parsed.task_id ?? parsed.id ?? path.basename(path.dirname(full)),
      );
      const components: ContractScanSummary['modules'][number]['components'] = [];
      if (Array.isArray(parsed.components)) {
        for (const c of parsed.components) {
          if (!c || typeof c !== 'object') continue;
          const rec = c as Record<string, unknown>;
          const ref = String(rec.ref ?? rec.designator ?? '').trim();
          if (!ref) continue;
          components.push({
            ref,
            value: typeof rec.value === 'string' ? rec.value : undefined,
            part: typeof rec.part === 'string' ? rec.part : typeof rec.mpn === 'string' ? rec.mpn : undefined,
            package: typeof rec.package === 'string' ? rec.package : undefined,
            dnp: rec.dnp === true ? true : undefined,
          });
        }
      }
      const nets: ContractScanSummary['modules'][number]['nets'] = [];
      if (Array.isArray(parsed.nets)) {
        for (const n of parsed.nets) {
          if (!n || typeof n !== 'object') continue;
          const rec = n as Record<string, unknown>;
          const name = String(rec.name ?? '').trim();
          if (!name) continue;
          const rawMembers = Array.isArray(rec.pins)
            ? rec.pins
            : Array.isArray(rec.connections)
              ? rec.connections
              : Array.isArray(rec.members)
                ? rec.members
                : [];
          nets.push({ name, members: rawMembers.map(String).slice(0, 24) });
        }
      }
      out.modules.push({ file: rel, module_id: moduleId, components, nets });
    } catch {
      /* ignore unparseable draft */
    }
  }

  return out;
}

export interface PcbHandoffScanResult {
  workspace: string;
  detected_source: 'agent_contract' | 'human_schematic' | 'hybrid';
  has_existing_brief: boolean;
  existing_brief_summary?: {
    source: string;
    modules: number;
    nets: number;
    peripherals: number;
    unverified_uncertain: number;
  };
  contracts: ContractScanSummary;
  pcb?: {
    pcb_id: string;
    pcb_uuid?: string;
    project_uuid?: string;
    board_mm: { width: number; height: number };
    total_parts: number;
    total_nets: number;
    anchors_and_ics: Array<{
      ref: string;
      name?: string;
      pin_count: number;
      dnp?: boolean;
      signal_nets: string[];
      power_nets: string[];
    }>;
    decoupling_candidates: Array<{
      ref: string;
      name?: string;
      power_net: string;
      return_net: string;
      shared_ics_on_rail: string[];
      needs_ownership_confirm: boolean;
    }>;
    signal_passives: Array<{
      ref: string;
      name?: string;
      nets: string[];
      adjacent_ics: string[];
      dnp?: boolean;
    }>;
    nets_summary: Array<{
      name: string;
      suggested_class: PcbSignalClass;
      suggested_priority: PcbPriority;
      pin_count: number;
      sample_pins: string[];
    }>;
    diff_vs_contract?: {
      only_in_circuit_yaml: string[];
      only_in_pcb: string[];
    };
    missing_decoupling_ics?: Array<{
      ref: string;
      power_nets: string[];
      reason: string;
    }>;
  };
}

export function scanProjectForPcbHandoff(
  workspaceDir: string,
  pcbScene?: Scene,
): PcbHandoffScanResult {
  const contracts = scanExistingSchContracts(workspaceDir);
  const existingBrief = readPcbBrief(workspaceDir);
  const hasContracts = contracts.has_plan_yaml || contracts.circuit_files.length > 0;
  const detected_source: PcbHandoffScanResult['detected_source'] = hasContracts
    ? pcbScene
      ? 'agent_contract'
      : 'agent_contract'
    : 'human_schematic';

  const result: PcbHandoffScanResult = {
    workspace: workspaceDir.replace(/\\/g, '/'),
    detected_source,
    has_existing_brief: Boolean(existingBrief),
    ...(existingBrief
      ? {
          existing_brief_summary: {
            source: existingBrief.source,
            modules: existingBrief.modules.length,
            nets: existingBrief.nets.length,
            peripherals: existingBrief.decoupling_and_peripherals.length,
            unverified_uncertain: existingBrief.uncertain_items.filter((u) => !u.verified).length,
          },
        }
      : {}),
    contracts,
  };

  if (!pcbScene) return result;

  const netPins = new Map<string, Array<{ ref: string; pin: string; isPassive: boolean }>>();
  const icRefs = new Set<string>();
  const anchors_and_ics: NonNullable<PcbHandoffScanResult['pcb']>['anchors_and_ics'] = [];

  for (const part of pcbScene.parts) {
    const isPassive = PASSIVE_REF_RE.test(part.ref) && part.pins.length <= 2;
    if (!isPassive) icRefs.add(part.ref);
    for (const p of part.pins) {
      if (!p.net) continue;
      const list = netPins.get(p.net) ?? [];
      list.push({ ref: part.ref, pin: p.number, isPassive });
      netPins.set(p.net, list);
    }
    if (!isPassive) {
      const sigNets = new Set<string>();
      const pwrNets = new Set<string>();
      for (const p of part.pins) {
        if (!p.net) continue;
        const cls = classifyNetHeuristic(p.net).signal_class;
        if (cls === 'power_rail' || cls === 'power_gnd') pwrNets.add(p.net);
        else sigNets.add(p.net);
      }
      anchors_and_ics.push({
        ref: part.ref,
        name: part.name,
        pin_count: part.pins.length,
        dnp: part.addIntoBom === false ? true : undefined,
        signal_nets: [...sigNets].slice(0, 24),
        power_nets: [...pwrNets].slice(0, 12),
      });
    }
  }

  const decoupling_candidates: NonNullable<PcbHandoffScanResult['pcb']>['decoupling_candidates'] = [];
  const signal_passives: NonNullable<PcbHandoffScanResult['pcb']>['signal_passives'] = [];

  for (const part of pcbScene.parts) {
    const isPassive = PASSIVE_REF_RE.test(part.ref) && part.pins.length === 2;
    if (!isPassive) continue;
    const n0 = part.pins[0]?.net ?? '';
    const n1 = part.pins[1]?.net ?? '';
    const c0 = classifyNetHeuristic(n0).signal_class;
    const c1 = classifyNetHeuristic(n1).signal_class;
    const isCap = /^C\d+/i.test(part.ref);

    if (
      isCap &&
      ((c0 === 'power_rail' && c1 === 'power_gnd') || (c1 === 'power_rail' && c0 === 'power_gnd'))
    ) {
      const powerNet = c0 === 'power_rail' ? n0 : n1;
      const returnNet = c0 === 'power_gnd' ? n0 : n1;
      const sharedIcs = [
        ...new Set(
          (netPins.get(powerNet) ?? []).filter((e) => !e.isPassive).map((e) => e.ref),
        ),
      ];
      decoupling_candidates.push({
        ref: part.ref,
        name: part.name,
        power_net: powerNet,
        return_net: returnNet,
        shared_ics_on_rail: sharedIcs,
        needs_ownership_confirm: sharedIcs.length !== 1,
      });
    } else {
      const nets = [n0, n1].filter(Boolean);
      const adj = new Set<string>();
      for (const net of nets) {
        if (ground.test(net)) continue;
        for (const e of netPins.get(net) ?? []) {
          if (!e.isPassive) adj.add(`${e.ref}.${e.pin}`);
        }
      }
      signal_passives.push({
        ref: part.ref,
        name: part.name,
        nets,
        adjacent_ics: [...adj].slice(0, 8),
        dnp: part.addIntoBom === false ? true : undefined,
      });
    }
  }

  const prioRank: Record<PcbPriority, number> = { critical: 0, high: 1, normal: 2, low: 3 };
  const nets_summary = [...netPins.entries()]
    .map(([name, pins]) => {
      const { signal_class, priority } = classifyNetHeuristic(name);
      return {
        name,
        suggested_class: signal_class,
        suggested_priority: priority,
        pin_count: pins.length,
        sample_pins: pins.slice(0, 8).map((p) => `${p.ref}.${p.pin}`),
      };
    })
    .sort((a, b) => prioRank[a.suggested_priority] - prioRank[b.suggested_priority] || b.pin_count - a.pin_count)
    .slice(0, 120);

  let diff_vs_contract: NonNullable<PcbHandoffScanResult['pcb']>['diff_vs_contract'];
  if (contracts.modules.length > 0) {
    const contractRefs = new Set(
      contracts.modules.flatMap((m) => m.components.map((c) => c.ref.toUpperCase())),
    );
    const pcbRefs = new Set(pcbScene.parts.map((p) => p.ref.toUpperCase()));
    const onlyInContract = [...contractRefs].filter((r) => !pcbRefs.has(r)).slice(0, 40);
    const onlyInPcb = [...pcbRefs].filter((r) => !contractRefs.has(r)).slice(0, 40);
    diff_vs_contract = { only_in_circuit_yaml: onlyInContract, only_in_pcb: onlyInPcb };
    if (onlyInPcb.length > 0 && contractRefs.size > 0) {
      result.detected_source = 'hybrid';
    }
  }

  const boardW = Math.round((pcbScene.board.maxXNm - pcbScene.board.minXNm) / 10_000) / 100;
  const boardH = Math.round((pcbScene.board.maxYNm - pcbScene.board.minYNm) / 10_000) / 100;

  const railsWithDecoupling = new Set(
    decoupling_candidates.map((c) => c.power_net.toUpperCase()),
  );
  const missing_decoupling_ics = anchors_and_ics
    .filter((ic) => !ic.dnp && ic.pin_count >= 6 && ic.power_nets.length > 0)
    .map((ic) => {
      const uncovered = ic.power_nets.filter(
        (rail) =>
          classifyNetHeuristic(rail).signal_class === 'power_rail' &&
          !railsWithDecoupling.has(rail.toUpperCase()),
      );
      return uncovered.length > 0
        ? {
            ref: ic.ref,
            power_nets: uncovered,
            reason: `该 IC 的供电轨 [${uncovered.join(', ')}] 在全板未发现跨电源-地退耦电容，请核查原理图是否漏装或以磁珠/RC 串联滤波接入`,
          }
        : null;
    })
    .filter((x): x is NonNullable<typeof x> => x !== null)
    .slice(0, 40);

  result.pcb = {
    pcb_id: pcbScene.target.pcb.slice(-8),
    pcb_uuid: pcbScene.target.pcb,
    project_uuid: pcbScene.target.project,
    board_mm: { width: boardW, height: boardH },
    total_parts: pcbScene.parts.length,
    total_nets: netPins.size,
    anchors_and_ics: anchors_and_ics.slice(0, 40),
    decoupling_candidates: decoupling_candidates.slice(0, 80),
    signal_passives: signal_passives.slice(0, 120),
    nets_summary,
    ...(diff_vs_contract ? { diff_vs_contract } : {}),
    ...(missing_decoupling_ics.length > 0 ? { missing_decoupling_ics } : {}),
  };

  return result;
}

export interface BriefWorkbenchEvidenceItem {
  id: string;
  ref: string;
  pin?: string;
  pinName?: string;
  net: string;
  summary: string;
  source: 'contract' | 'schematic' | 'pcb' | 'inferred';
  verified: boolean;
  gapHint?: string;
}

/**
 * Resolve verified IC <-> decoupling/shunt bindings from `.eda-agent/pcb-brief.yaml`
 * for the live PCB snapshot. Only `verified: true` entries with an unambiguous power
 * pin on the target IC are admitted — multi-VDD ICs without an explicit `target_pin`
 * are never guessed.
 */
export function resolveVerifiedDecouplingForScene(
  scene: Scene,
  brief: PcbBrief | null | undefined,
): VerifiedDecoupling[] {
  if (!brief?.decoupling_and_peripherals.length) return [];
  const selectedIds = new Set(scene.selected);
  const selectedParts = scene.parts.filter((p) => selectedIds.has(p.id));
  const candidateAnchors = selectedParts.length
    ? selectedParts.filter((p) => !(/^[RC]\d+$/i.test(p.ref) && p.pins.length === 2))
    : [];
  const anchorList = candidateAnchors.length ? candidateAnchors : selectedParts;
  if (!anchorList.length) return [];

  const anchorByRef = new Map(anchorList.map((a) => [a.ref.toUpperCase(), a]));
  const partByRef = new Map<string, typeof scene.parts[number] | null>();
  for (const part of scene.parts) {
    const key = part.ref.toUpperCase();
    partByRef.set(key, partByRef.has(key) ? null : part);
  }

  const out = new Map<string, VerifiedDecoupling>();
  for (const entry of brief.decoupling_and_peripherals) {
    if (!entry.verified) continue;
    const anchor = anchorByRef.get(entry.target_ic.toUpperCase());
    if (!anchor) continue;
    const cap = partByRef.get(entry.ref.toUpperCase());
    if (!cap || !/^[RC]\d+$/i.test(cap.ref) || cap.pins.length !== 2) continue;
    if (!cap.pins.every((p) => p.net && common.test(p.net))) continue;

    const powerPins = cap.pins.filter((p) => p.net && !ground.test(p.net));
    const powerPin =
      powerPins.find((p) => p.net === entry.net) ??
      powerPins.find((p) => p.net.toUpperCase() === entry.net.toUpperCase()) ??
      (powerPins.length === 1 ? powerPins[0] : undefined);
    if (!powerPin) continue;

    let targetPin: Pin | undefined;
    if (entry.target_pin?.trim()) {
      const wanted = entry.target_pin.trim();
      targetPin = anchor.pins.find((t) => t.number === wanted && t.net === powerPin.net);
    } else {
      const matching = anchor.pins.filter((t) => t.net === powerPin.net);
      if (matching.length === 1) targetPin = matching[0];
    }
    if (!targetPin) continue;

    out.set(cap.ref.toUpperCase(), {
      ref: cap.ref,
      targetIc: anchor.ref,
      targetPin: targetPin.number,
      net: powerPin.net,
    });
  }

  return [...out.values()].sort((a, b) =>
    a.ref.localeCompare(b.ref, 'en', { numeric: true }),
  );
}

/**
 * Project verified pin names, signal classes, and decoupling ownership from
 * `.eda-agent/pcb-brief.yaml` into both `localEvidence` (AI trial) and the
 * Pinion PCB Workbench inspector.
 */
export function projectBriefForAnchor(
  brief: PcbBrief | null | undefined,
  anchorRef: string,
  moveRefs: readonly string[],
  anchorPins?: readonly Pin[],
): {
  pinNames: Map<string, string>;
  netClasses: Record<string, { signal_class: PcbSignalClass; priority: PcbPriority; route_note?: string }>;
  evidence: BriefWorkbenchEvidenceItem[];
} {
  const pinNames = new Map<string, string>();
  const netClasses: Record<
    string,
    { signal_class: PcbSignalClass; priority: PcbPriority; route_note?: string }
  > = {};
  const evidence: BriefWorkbenchEvidenceItem[] = [];
  if (!brief) return { pinNames, netClasses, evidence };

  const anchorUpper = anchorRef.toUpperCase();
  const moveSet = new Set(moveRefs.map((r) => r.toUpperCase()));
  const evSource: BriefWorkbenchEvidenceItem['source'] =
    brief.source === 'agent_contract' ? 'contract' : 'schematic';

  for (const pf of brief.pin_functions) {
    if (pf.ref.toUpperCase() === anchorUpper) {
      pinNames.set(pf.pin, pf.name);
    }
  }

  for (const net of brief.nets) {
    netClasses[net.name] = {
      signal_class: net.signal_class,
      priority: net.priority,
      ...(net.route_note ? { route_note: net.route_note } : {}),
    };
  }

  for (const p of brief.decoupling_and_peripherals) {
    if (p.target_ic.toUpperCase() !== anchorUpper && !moveSet.has(p.ref.toUpperCase())) continue;
    if (p.target_ic.toUpperCase() === anchorUpper && p.target_pin && p.target_pin_name && !pinNames.has(p.target_pin)) {
      pinNames.set(p.target_pin, p.target_pin_name);
    }
    const cls = netClasses[p.net];
    let multiPowerPinHint: string | undefined;
    if (p.verified && p.target_ic.toUpperCase() === anchorUpper && !p.target_pin && anchorPins?.length) {
      const sameNetPins = anchorPins.filter((ap) => ap.net === p.net);
      if (sameNetPins.length > 1) {
        multiPowerPinHint = `已确认归属 ${p.target_ic}，但 ${p.net} 对应多个电源脚（pin ${sameNetPins.map((x) => x.number).join(' / ')}），请在 pcb-brief.yaml 指定 target_pin 后自动纳入候选`;
      }
    }
    const effectiveVerified = p.verified && !multiPowerPinHint;
    evidence.push({
      id: `brief-${p.ref}`,
      ref: p.ref,
      pin: p.target_pin,
      pinName: p.target_pin_name ?? (p.target_pin ? pinNames.get(p.target_pin) : undefined),
      net: p.net,
      summary: [
        `${p.role}${p.value ? ` (${p.value})` : ''}`,
        `→ ${p.target_ic}${p.target_pin ? `.${p.target_pin}` : ''}`,
        cls ? `[${cls.signal_class}/${cls.priority}]` : '',
        cls?.route_note ?? '',
      ]
        .filter(Boolean)
        .join(' · '),
      source: effectiveVerified ? evSource : 'inferred',
      verified: effectiveVerified,
      ...(multiPowerPinHint
        ? { gapHint: multiPowerPinHint }
        : p.verified
          ? {}
          : { gapHint: p.uncertain_reason || '来自 pcb-brief 待核实条目，请人工确认归属' }),
    });
  }

  for (const u of brief.uncertain_items) {
    if (u.verified) continue;
    const upperTarget = u.target.toUpperCase();
    if (upperTarget.includes(anchorUpper) || [...moveSet].some((r) => upperTarget.includes(r))) {
      evidence.push({
        id: `brief-unc-${u.id}`,
        ref: u.target,
        net: '待确认',
        summary: u.question,
        source: 'inferred',
        verified: false,
        gapHint: u.candidates.length ? `候选：${u.candidates.join(' / ')}` : '请人工确认后更新 pcb-brief.yaml',
      });
    }
  }

  return { pinNames, netClasses, evidence };
}
