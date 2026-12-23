import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import type { PcbBrief, PcbConstraints, PcbFloorplan, PcbModuleDigest } from '@eda-pi/protocol';
import { assemblyZone } from './assembly.js';
import { boxInsideBoardPolygonNm } from './boardGeometry.js';
import { readPcbBrief, readPcbConstraints } from './briefStore.js';
import {
  PCB_TRUNK_SUMMARY_YAML_REL,
  previewFloorplanPlacement,
  readPcbFloorplan,
} from './floorplanService.js';
import { listPcbModuleDigests } from './localStageService.js';
import { getRustCoreStatus } from './rustCoreBridge.js';
import { clear, contains, EDGE, expand, GAP, type Scene } from './scene.js';

export const PCB_REVIEW_REPORT_MD_REL = '.eda-agent/pcb-review-report.md';
export const PCB_REVIEW_REPORT_YAML_REL = '.eda-agent/pcb-review-report.yaml';

export type ReviewTargetRole = 'pcb_handoff' | 'pcb_floorplan' | 'pcb_layout' | 'pcb_review';

export interface PcbAuditFinding {
  id: string;
  category:
    | 'handoff_contract'
    | 'cross_sch_pcb'
    | 'dfm_clearance'
    | 'assembly_keepout'
    | 'silkscreen'
    | 'signal_integrity'
    | 'inter_module_trunk'
    | 'official_drc';
  severity: 'blocker' | 'warn' | 'info';
  title: string;
  detail: string;
  refs: string[];
  nets: string[];
  target_role: ReviewTargetRole;
  target_module?: string;
}

export interface PcbDispatchTicket {
  target_role: ReviewTargetRole;
  target_module?: string;
  blocker_count: number;
  warn_count: number;
  refs: string[];
  nets: string[];
  action_summary: string;
}

export interface OfficialDrcInput {
  passed?: boolean;
  errorCount?: number;
  warningCount?: number;
  summary?: string;
}

export interface PcbFullAuditResult {
  verdict: 'pass' | 'needs_fix';
  generated_at: string;
  project_name: string;
  counts: {
    blocker: number;
    warn: number;
    info: number;
  };
  coverage: {
    has_brief: boolean;
    has_floorplan: boolean;
    digest_count: number;
    missing_digest_modules: string[];
    has_trunk_summary: boolean;
    has_live_pcb: boolean;
    official_drc_included: boolean;
  };
  rust_core: {
    available: boolean;
    binaryPath: string | null;
  };
  findings: PcbAuditFinding[];
  dispatch_queue: PcbDispatchTicket[];
  report_md_path: string;
  report_yaml_path: string;
}

interface SavedTrunkSummary {
  planned_count?: number;
  blocked_count?: number;
  total_vias?: number;
  missing_modules?: string[];
  trunks?: Array<{
    net: string;
    signal_class?: string;
    priority?: string;
    from_module?: string;
    to_module?: string;
    via_count?: number;
    status?: string;
    reason?: string;
  }>;
}

function readTrunkSummary(workspaceDir: string): SavedTrunkSummary | null {
  const filePath = path.join(workspaceDir, PCB_TRUNK_SUMMARY_YAML_REL);
  if (!fs.existsSync(filePath)) return null;
  try {
    return parseYaml(fs.readFileSync(filePath, 'utf8')) as SavedTrunkSummary;
  } catch {
    return null;
  }
}

export function renderPcbReviewReportMarkdown(report: Omit<PcbFullAuditResult, 'report_md_path' | 'report_yaml_path'>): string {
  const verdictBadge = report.verdict === 'pass' ? '✅ PASS（可进入最终签收与制板前人工复核）' : '⚠️ NEEDS FIX（存在阻断项，建议按整改队列精准回派）';
  const lines: string[] = [
    `# PCB 终审排查与整体调优报告：${report.project_name}`,
    '',
    `- **签收结论**：${verdictBadge}`,
    `- **生成时间**：${report.generated_at}`,
    `- **缺陷统计**：阻断 \`${report.counts.blocker}\` · 警告 \`${report.counts.warn}\` · 提示 \`${report.counts.info}\``,
    `- **产物覆盖**：交接契约 ${report.coverage.has_brief ? '✓' : '✗'} · 整板规划 ${report.coverage.has_floorplan ? '✓' : '✗'} · 模块压缩摘要 ${report.coverage.digest_count} 份 · 跨区干线 ${report.coverage.has_trunk_summary ? '✓' : '✗'} · 实板几何 ${report.coverage.has_live_pcb ? '✓' : '✗'} · 官方 DRC ${report.coverage.official_drc_included ? '✓' : '未提供'}`,
    `- **Rust \`eda-core\` 引擎**：${report.rust_core.available ? '已就绪' : '未编译（自动回退确定性 TS 求解器）'}`,
    '',
  ];

  if (report.dispatch_queue.length) {
    lines.push('## 可回派整改队列', '');
    lines.push('| 目标角色 | 目标模块 | 阻断/警告 | 涉及位号 | 整改动作 |');
    lines.push('| :--- | :--- | :--- | :--- | :--- |');
    for (const d of report.dispatch_queue) {
      lines.push(
        `| \`${d.target_role}\` | ${d.target_module ?? '整板'} | ${d.blocker_count} / ${d.warn_count} | ${d.refs.slice(0, 8).join(', ') || '-'} | ${d.action_summary} |`,
      );
    }
    lines.push('');
  }

  if (report.findings.length) {
    lines.push('## 详细排查条目', '');
    for (const f of report.findings) {
      const icon = f.severity === 'blocker' ? '🔴 [BLOCKER]' : f.severity === 'warn' ? '🟡 [WARN]' : '🔵 [INFO]';
      lines.push(`- ${icon} **${f.title}**（\`${f.category}\` → \`${f.target_role}\`${f.target_module ? ` / ${f.target_module}` : ''}）`);
      lines.push(`  - ${f.detail}`);
      if (f.refs.length || f.nets.length) {
        lines.push(`  - 涉及：${[f.refs.length ? `位号 ${f.refs.join(', ')}` : '', f.nets.length ? `网络 ${f.nets.join(', ')}` : ''].filter(Boolean).join(' · ')}`);
      }
    }
    lines.push('');
  } else {
    lines.push('## 详细排查条目', '', '全部自动化核查项通过，无阻断与警告缺陷。', '');
  }

  return lines.join('\n');
}

export function runPcbFullAudit(args: {
  workspaceDir: string;
  scene?: Scene | null;
  brief?: PcbBrief | null;
  floorplan?: PcbFloorplan | null;
  constraints?: PcbConstraints | null;
  digests?: PcbModuleDigest[];
  officialDrc?: OfficialDrcInput | null;
}): PcbFullAuditResult {
  const { workspaceDir, scene, officialDrc } = args;
  const brief = args.brief !== undefined ? args.brief : readPcbBrief(workspaceDir);
  const floorplan = args.floorplan !== undefined ? args.floorplan : readPcbFloorplan(workspaceDir);
  const constraints = args.constraints !== undefined ? args.constraints : readPcbConstraints(workspaceDir);
  const digests = args.digests ?? listPcbModuleDigests(workspaceDir);
  const trunkSummary = readTrunkSummary(workspaceDir);
  const findings: PcbAuditFinding[] = [];
  let seq = 0;
  const add = (f: Omit<PcbAuditFinding, 'id'>) => {
    seq++;
    findings.push({ id: `AUD-${String(seq).padStart(3, '0')}`, ...f });
  };

  // 1. Stage 1 Handoff Contract & Cross-SCH/PCB Consistency
  if (!brief) {
    add({
      category: 'handoff_contract',
      severity: 'blocker',
      title: '缺少 Stage 1 交接契约 (.eda-agent/pcb-brief.yaml)',
      detail: '无法核对信号属性、模块边界与 IC-退耦归属；请先由 pcb_handoff 生成并确认 pcb-brief.yaml。',
      refs: [],
      nets: [],
      target_role: 'pcb_handoff',
    });
  } else {
    const unverifiedUncertain = brief.uncertain_items.filter((u) => !u.verified);
    if (unverifiedUncertain.length) {
      add({
        category: 'handoff_contract',
        severity: 'warn',
        title: `仍有 ${unverifiedUncertain.length} 项交接待确认歧义未闭环`,
        detail: unverifiedUncertain.slice(0, 4).map((u) => `${u.target}: ${u.question}`).join('；'),
        refs: unverifiedUncertain.map((u) => u.target).slice(0, 8),
        nets: [],
        target_role: 'pcb_handoff',
      });
    }
    const unverifiedDecouple = brief.decoupling_and_peripherals.filter((p) => !p.verified);
    if (unverifiedDecouple.length) {
      add({
        category: 'handoff_contract',
        severity: 'warn',
        title: `仍有 ${unverifiedDecouple.length} 颗退耦/外围器件未完成归属核实`,
        detail: `未核实位号：${unverifiedDecouple.slice(0, 10).map((p) => p.ref).join('、')}`,
        refs: unverifiedDecouple.map((p) => p.ref).slice(0, 10),
        nets: [...new Set(unverifiedDecouple.map((p) => p.net))].slice(0, 8),
        target_role: 'pcb_handoff',
      });
    }
    if (scene) {
      const partMap = new Map(scene.parts.map((p) => [p.ref.toUpperCase(), p]));
      for (const mod of brief.modules) {
        const missingAnchors = mod.anchor_refs.filter((r) => !partMap.has(r.toUpperCase()));
        if (missingAnchors.length) {
          add({
            category: 'cross_sch_pcb',
            severity: 'blocker',
            title: `模块 ${mod.id} 声明的主件在 PCB 上缺失`,
            detail: `契约声明但 PCB 未找到：${missingAnchors.join('、')}，请核对原理图导入 PCB 同步状态。`,
            refs: missingAnchors,
            nets: [],
            target_role: 'pcb_handoff',
            target_module: mod.id,
          });
        }
      }
      const dnpDrift: string[] = [];
      for (const p of brief.decoupling_and_peripherals) {
        const actual = partMap.get(p.ref.toUpperCase());
        if (!actual) continue;
        if (p.dnp === true && actual.addIntoBom === true) {
          dnpDrift.push(`${p.ref}(契约 DNP / PCB 加入 BOM)`);
        } else if (p.dnp === false && actual.addIntoBom === false) {
          dnpDrift.push(`${p.ref}(契约贴装 / PCB 标 DNP)`);
        }
      }
      if (dnpDrift.length) {
        add({
          category: 'cross_sch_pcb',
          severity: 'warn',
          title: 'BOM / DNP 贴装状态与交接契约不一致',
          detail: dnpDrift.slice(0, 8).join('；'),
          refs: dnpDrift.map((s) => s.split('(')[0]),
          nets: [],
          target_role: 'pcb_handoff',
        });
      }
    }
  }

  // 2. Stage 2 Floorplan Check
  if (floorplan) {
    const fpCheck = previewFloorplanPlacement(floorplan, brief, scene);
    for (const iss of fpCheck.issues) {
      add({
        category: 'inter_module_trunk',
        severity: iss.severity,
        title: `整板规划核查：${iss.code}`,
        detail: iss.summary,
        refs: [],
        nets: [],
        target_role: 'pcb_floorplan',
      });
    }
  }

  // 3. Stage 3 Compressed Module Digest Coverage & Signal Integrity
  const digestIds = new Set(digests.map((d) => d.module_id.toLowerCase()));
  const expectedMods = new Set<string>([
    ...(brief?.modules.map((m) => m.id) ?? []),
    ...(floorplan?.zones.map((z) => z.module_id) ?? []),
  ]);
  const missingDigestModules = [...expectedMods].filter((id) => !digestIds.has(id.toLowerCase())).sort();
  if (missingDigestModules.length) {
    add({
      category: 'signal_integrity',
      severity: 'warn',
      title: `尚有 ${missingDigestModules.length} 个模块未导出 Stage 3 压缩边界摘要`,
      detail: `缺失摘要模块：${missingDigestModules.join('、')}。请完成后调用 eda_pcb_export_module_digest。`,
      refs: [],
      nets: [],
      target_role: 'pcb_layout',
      target_module: missingDigestModules[0],
    });
  }
  for (const d of digests) {
    const blockedPorts = d.exit_ports.filter((p) => !p.clearance_ok);
    if (blockedPorts.length) {
      const hasCritical = blockedPorts.some(
        (p) => p.priority === 'critical' || p.signal_class === 'clock' || p.signal_class === 'diff_pair',
      );
      add({
        category: 'signal_integrity',
        severity: hasCritical ? 'blocker' : 'warn',
        title: `模块 ${d.module_id} 存在 ${blockedPorts.length} 处受阻外引出口`,
        detail: blockedPorts.map((p) => `${p.ref}.${p.pin}(${p.net}${p.note ? `:${p.note}` : ''})`).join('；'),
        refs: [...new Set(blockedPorts.map((p) => p.ref))],
        nets: [...new Set(blockedPorts.map((p) => p.net))],
        target_role: 'pcb_layout',
        target_module: d.module_id,
      });
    }
    if (d.local_copper_status.unresolved_nets.length) {
      add({
        category: 'signal_integrity',
        severity: 'warn',
        title: `模块 ${d.module_id} 局部仍有未解网络`,
        detail: `未解局部网络：${d.local_copper_status.unresolved_nets.join('、')}`,
        refs: [d.anchor_ref],
        nets: d.local_copper_status.unresolved_nets,
        target_role: 'pcb_layout',
        target_module: d.module_id,
      });
    }
  }

  // 4. Stage 4 Inter-Module Trunk Audit
  if (trunkSummary?.trunks?.length) {
    const blockedTrunks = trunkSummary.trunks.filter((t) => t.status === 'blocked');
    if (blockedTrunks.length) {
      add({
        category: 'inter_module_trunk',
        severity: 'blocker',
        title: `Stage 4 跨模组干线仍有 ${blockedTrunks.length} 条受阻`,
        detail: blockedTrunks.map((t) => `${t.net}(${t.from_module}↔${t.to_module}${t.reason ? `:${t.reason}` : ''})`).join('；'),
        refs: [],
        nets: blockedTrunks.map((t) => t.net),
        target_role: 'pcb_floorplan',
      });
    }
    const heavyViaCritical = trunkSummary.trunks.filter(
      (t) =>
        (t.priority === 'critical' || t.signal_class === 'clock' || t.signal_class === 'analog_sensitive' || t.signal_class === 'rf') &&
        (t.via_count ?? 0) > 2,
    );
    if (heavyViaCritical.length) {
      add({
        category: 'signal_integrity',
        severity: 'warn',
        title: '关键时钟/模拟跨区干线过孔数偏多（> 2）',
        detail: heavyViaCritical.map((t) => `${t.net}(${t.via_count} 过孔)`).join('、'),
        refs: [],
        nets: heavyViaCritical.map((t) => t.net),
        target_role: 'pcb_floorplan',
      });
    }
  }

  // 5. Live PCB Board Geometry, DFM Clearance, Assembly Keepout & Silkscreen Audit
  if (scene) {
    const usable = expand(scene.board, -EDGE);
    const boardParts = scene.parts.filter(
      (p) => p.addIntoBom !== false && !clear(p.bounds, scene.board, 0),
    );

    // 5a. Board edge & polygon/cutout clearance
    const hasCustomPoly =
      Boolean(scene.boardPolygon && scene.boardPolygon.length >= 3 && scene.boardOutlineKind !== 'rect');
    const edgeViolators = boardParts.filter(
      (p) =>
        !contains(usable, p.bounds) ||
        (hasCustomPoly && !boxInsideBoardPolygonNm(p.bounds, scene.boardPolygon!, scene.boardHoles ?? [], EDGE)),
    );
    if (edgeViolators.length) {
      add({
        category: 'dfm_clearance',
        severity: 'blocker',
        title: `${edgeViolators.length} 颗板内器件超出板边安全边距（< 0.5 mm）`,
        detail: `压边/过近板边位号：${edgeViolators.slice(0, 12).map((p) => p.ref).join('、')}`,
        refs: edgeViolators.slice(0, 12).map((p) => p.ref),
        nets: [],
        target_role: 'pcb_layout',
      });
    }

    // 5b. Same-layer part-to-part body clearance
    const collisionPairs: string[] = [];
    const collisionRefs = new Set<string>();
    for (let i = 0; i < boardParts.length; i++) {
      for (let j = i + 1; j < boardParts.length; j++) {
        const a = boardParts[i];
        const b = boardParts[j];
        if (a.layer !== b.layer) continue;
        if (!clear(a.bounds, b.bounds, GAP)) {
          collisionPairs.push(`${a.ref}↔${b.ref}`);
          collisionRefs.add(a.ref);
          collisionRefs.add(b.ref);
        }
      }
    }
    if (collisionPairs.length) {
      add({
        category: 'dfm_clearance',
        severity: 'blocker',
        title: `检出 ${collisionPairs.length} 组同层器件体间距不足（< 0.3 mm）`,
        detail: `碰撞/过近器件对：${collisionPairs.slice(0, 10).join('、')}`,
        refs: [...collisionRefs].slice(0, 12),
        nets: [],
        target_role: 'pcb_layout',
      });
    }

    // 5c. Persisted assembly clearances compliance
    if (constraints?.assembly_clearances.length) {
      const asmScene = {
        assembly: constraints.assembly_clearances.map((a) => ({ ref: a.ref, edges: [...a.edges_mm] })),
      };
      const intrusions: string[] = [];
      const intrRefs = new Set<string>();
      for (const part of boardParts) {
        const zone = assemblyZone(asmScene, part);
        if (!zone) continue;
        for (const other of boardParts) {
          if (other === part || other.layer !== part.layer) continue;
          if (!clear(zone.bounds, other.bounds, 0)) {
            intrusions.push(`${other.ref} 侵入 ${part.ref} 装配留空`);
            intrRefs.add(other.ref);
            intrRefs.add(part.ref);
          }
        }
      }
      if (intrusions.length) {
        add({
          category: 'assembly_keepout',
          severity: 'blocker',
          title: `检出 ${intrusions.length} 处器件侵入已登记的装配留空区`,
          detail: intrusions.slice(0, 8).join('；'),
          refs: [...intrRefs].slice(0, 12),
          nets: [],
          target_role: 'pcb_layout',
        });
      }
    }

    // 5d. Silkscreen over copper pad check (DFM solderability)
    if (scene.silk.length) {
      const silkOverPad: string[] = [];
      for (const ink of scene.silk) {
        // Layer 3 = TopSilkscreen (matches Top Layer 1); Layer 4 = BottomSilkscreen (matches Bottom Layer 2)
        const targetCopperLayer = ink.layer === 4 ? 2 : 1;
        const hitPart = boardParts.find(
          (p) => p.layer === targetCopperLayer && p.pins.some((pin) => !clear(ink.bounds, pin.bounds, 0)),
        );
        if (hitPart) {
          silkOverPad.push(`${ink.owner || ink.id} 丝印压 ${hitPart.ref} 焊盘`);
        }
      }
      if (silkOverPad.length) {
        add({
          category: 'silkscreen',
          severity: 'warn',
          title: `检出 ${silkOverPad.length} 处丝印压焊盘（影响可焊性与丝印清晰度）`,
          detail: silkOverPad.slice(0, 8).join('；'),
          refs: [],
          nets: [],
          target_role: 'pcb_review',
        });
      }
    }
  }

  // 6. Official EasyEDA DRC Integration
  if (officialDrc) {
    const errCount = officialDrc.errorCount ?? (officialDrc.passed === false ? 1 : 0);
    const warnCount = officialDrc.warningCount ?? 0;
    if (errCount > 0) {
      add({
        category: 'official_drc',
        severity: 'blocker',
        title: `嘉立创官方 DRC 报告 ${errCount} 处错误`,
        detail: officialDrc.summary || '请先在嘉立创 DRC 面板逐项定位并修复电气/间距违规。',
        refs: [],
        nets: [],
        target_role: 'pcb_layout',
      });
    } else if (warnCount > 0) {
      add({
        category: 'official_drc',
        severity: 'warn',
        title: `嘉立创官方 DRC 报告 ${warnCount} 处警告`,
        detail: officialDrc.summary || '请复核官方 DRC 警告项。',
        refs: [],
        nets: [],
        target_role: 'pcb_review',
      });
    } else {
      add({
        category: 'official_drc',
        severity: 'info',
        title: '嘉立创官方 DRC 零错误通过',
        detail: officialDrc.summary || '官方规则检查通过。',
        refs: [],
        nets: [],
        target_role: 'pcb_review',
      });
    }
  }

  // Group actionable blocker/warn findings into dispatchable fix tickets
  const dispatchMap = new Map<string, PcbDispatchTicket & { titles: string[] }>();
  for (const f of findings) {
    if (f.severity === 'info') continue;
    const key = `${f.target_role}::${f.target_module ?? ''}`;
    const cur = dispatchMap.get(key) ?? {
      target_role: f.target_role,
      ...(f.target_module ? { target_module: f.target_module } : {}),
      blocker_count: 0,
      warn_count: 0,
      refs: [],
      nets: [],
      action_summary: '',
      titles: [],
    };
    if (f.severity === 'blocker') cur.blocker_count++;
    else cur.warn_count++;
    for (const r of f.refs) if (!cur.refs.includes(r)) cur.refs.push(r);
    for (const n of f.nets) if (!cur.nets.includes(n)) cur.nets.push(n);
    cur.titles.push(f.title);
    dispatchMap.set(key, cur);
  }
  const dispatch_queue: PcbDispatchTicket[] = [...dispatchMap.values()]
    .map(({ titles, ...rest }) => ({
      ...rest,
      action_summary: titles.slice(0, 3).join('；'),
    }))
    .sort((a, b) => b.blocker_count - a.blocker_count || b.warn_count - a.warn_count);

  const counts = {
    blocker: findings.filter((f) => f.severity === 'blocker').length,
    warn: findings.filter((f) => f.severity === 'warn').length,
    info: findings.filter((f) => f.severity === 'info').length,
  };

  const payloadWithoutPaths = {
    verdict: (counts.blocker === 0 ? 'pass' : 'needs_fix') as 'pass' | 'needs_fix',
    generated_at: new Date().toISOString(),
    project_name: brief?.project_name ?? path.basename(workspaceDir),
    counts,
    coverage: {
      has_brief: Boolean(brief),
      has_floorplan: Boolean(floorplan),
      digest_count: digests.length,
      missing_digest_modules: missingDigestModules,
      has_trunk_summary: Boolean(trunkSummary),
      has_live_pcb: Boolean(scene),
      official_drc_included: Boolean(officialDrc),
    },
    rust_core: getRustCoreStatus(),
    findings,
    dispatch_queue,
  };

  const reportMdPath = path.join(workspaceDir, PCB_REVIEW_REPORT_MD_REL);
  const reportYamlPath = path.join(workspaceDir, PCB_REVIEW_REPORT_YAML_REL);
  fs.mkdirSync(path.dirname(reportMdPath), { recursive: true });
  fs.writeFileSync(reportMdPath, renderPcbReviewReportMarkdown(payloadWithoutPaths), 'utf8');
  fs.writeFileSync(reportYamlPath, stringifyYaml(payloadWithoutPaths), 'utf8');

  return {
    ...payloadWithoutPaths,
    report_md_path: reportMdPath,
    report_yaml_path: reportYamlPath,
  };
}
