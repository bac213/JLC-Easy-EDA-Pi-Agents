import fs from 'node:fs/promises';
import path from 'node:path';
import {
  parseCircuitYaml,
  parsePlanYaml,
  stringifyCircuitYaml,
  stringifyPlanYaml,
  type AgentRole,
  type CircuitYaml,
  type PlanYaml,
} from '@eda-pi/protocol';

function sanitizeTaskId(taskId: string): string {
  const cleaned = taskId.trim().replace(/[^a-zA-Z0-9._-]+/g, '-');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new Error(`Invalid task_id: ${taskId}`);
  }
  return cleaned;
}

export interface CircuitValidationReport {
  errors: string[];
  warnings: string[];
  stats: {
    components: number;
    dnp_components: number;
    nets: number;
    ports: number;
  };
}

export function validateCircuitDesign(circuit: CircuitYaml): CircuitValidationReport {
  const errors: string[] = [];
  const warnings: string[] = [];

  const compByRef = new Map<string, CircuitYaml['components'][number]>();
  const duplicateRefs = new Set<string>();
  let dnpCount = 0;

  for (const comp of circuit.components) {
    const ref = comp.ref.trim();
    if (compByRef.has(ref)) {
      duplicateRefs.add(ref);
    } else {
      compByRef.set(ref, comp);
    }
    if (comp.dnp) dnpCount += 1;

    const isIc = /^(U|IC)\d*/i.test(ref);
    if (!comp.dnp && isIc && (!comp.lcsc || !comp.eda_device_uuid)) {
      const missing: string[] = [];
      if (!comp.lcsc) missing.push('lcsc');
      if (!comp.eda_device_uuid) missing.push('eda_device_uuid');
      warnings.push(`核心器件 ${ref} (${comp.part ?? comp.value ?? ''}) 缺少 ${missing.join(' / ')}`);
    } else if (!comp.dnp && !comp.lcsc) {
      warnings.push(`器件 ${ref} 缺少立创 lcsc 编号`);
    }
  }

  for (const ref of duplicateRefs) {
    errors.push(`器件位号重复: ${ref}`);
  }

  const portNames = new Set(circuit.ports.map((p) => p.name.trim()));
  const pinToNet = new Map<string, string>();
  const netNames = Object.keys(circuit.nets);

  for (const [netName, endpoints] of Object.entries(circuit.nets)) {
    const uniqueEndpoints = new Set<string>();
    for (const rawEp of endpoints) {
      const ep = String(rawEp ?? '').trim();
      const dotIdx = ep.indexOf('.');
      if (dotIdx <= 0 || dotIdx === ep.length - 1) {
        errors.push(`网络 ${netName} 包含非法引脚格式 "${ep}"（应为 位号.引脚号，例如 U1.1）`);
        continue;
      }
      const ref = ep.slice(0, dotIdx);
      const pin = ep.slice(dotIdx + 1);
      const comp = compByRef.get(ref);
      if (!comp) {
        errors.push(`网络 ${netName} 引用了未在 components 中定义的位号 "${ref}" (${ep})`);
        continue;
      }
      if (comp.pins && Object.keys(comp.pins).length > 0 && !(pin in comp.pins)) {
        errors.push(
          `网络 ${netName} 引用了 ${ref} 的未声明引脚 "${pin}"（${ref}.pins 仅定义了: ${Object.keys(comp.pins).join(', ')}）`,
        );
      }

      const prevNet = pinToNet.get(ep);
      if (prevNet && prevNet !== netName) {
        errors.push(`引脚冲突: ${ep} 同时出现在网络 "${prevNet}" 与 "${netName}"`);
      } else {
        pinToNet.set(ep, netName);
      }
      uniqueEndpoints.add(ep);
    }

    const isPowerOrPort =
      portNames.has(netName) || /^(gnd|agnd|dgnd|pgnd|nc)$/i.test(netName.trim());
    if (uniqueEndpoints.size === 1 && !isPowerOrPort) {
      warnings.push(
        `网络 ${netName} 在本模块仅有 1 个引脚 (${Array.from(uniqueEndpoints)[0]}) 且未声明为对外 port，请确认是否遗漏连接或应加入 ports`,
      );
    }
  }

  for (const port of circuit.ports) {
    if (!Object.prototype.hasOwnProperty.call(circuit.nets, port.name)) {
      warnings.push(`对外端口 ports.${port.name} 未出现在 nets 连接表中`);
    }
  }

  return {
    errors,
    warnings,
    stats: {
      components: circuit.components.length,
      dnp_components: dnpCount,
      nets: netNames.length,
      ports: circuit.ports.length,
    },
  };
}

export async function readPlanFiles(projectDir: string): Promise<{
  ok: boolean;
  plan: PlanYaml | null;
  plan_yaml: string | null;
  plan_md: string | null;
}> {
  const agentDir = path.join(projectDir, '.eda-agent');
  const yamlPath = path.join(agentDir, 'plan.yaml');
  const mdPath = path.join(agentDir, 'plan.md');

  let planYaml: string | null = null;
  let planMd: string | null = null;
  let plan: PlanYaml | null = null;

  try {
    planYaml = await fs.readFile(yamlPath, 'utf8');
    plan = parsePlanYaml(planYaml);
  } catch {
    plan = null;
  }

  try {
    planMd = await fs.readFile(mdPath, 'utf8');
  } catch {
    planMd = null;
  }

  return { ok: true, plan, plan_yaml: planYaml, plan_md: planMd };
}

function formatYamlValidationError(err: unknown): string {
  if (err && typeof err === 'object' && 'issues' in err && Array.isArray((err as { issues?: unknown[] }).issues)) {
    const issues = (err as { issues: Array<{ path?: Array<string | number>; message?: string }> }).issues;
    return issues
      .slice(0, 6)
      .map((iss) => {
        const p = Array.isArray(iss.path) && iss.path.length > 0 ? iss.path.join('.') : '(root)';
        return `${p}: ${iss.message ?? 'invalid value'}`;
      })
      .join('；');
  }
  return err instanceof Error ? err.message : String(err);
}

export async function savePlanFiles(
  projectDir: string,
  input: { plan_yaml: string; plan_md?: string },
): Promise<{
  ok: boolean;
  plan?: PlanYaml;
  plan_yaml_path?: string;
  plan_md_path?: string;
  error?: string;
}> {
  let parsed: PlanYaml;
  try {
    parsed = parsePlanYaml(input.plan_yaml);
  } catch (err) {
    return {
      ok: false,
      error: `plan.yaml 校验失败: ${formatYamlValidationError(err)}`,
    };
  }

  const agentDir = path.join(projectDir, '.eda-agent');
  await fs.mkdir(agentDir, { recursive: true });
  const yamlPath = path.join(agentDir, 'plan.yaml');
  const mdPath = path.join(agentDir, 'plan.md');

  await fs.writeFile(yamlPath, stringifyPlanYaml(parsed), 'utf8');

  if (typeof input.plan_md === 'string' && input.plan_md.trim()) {
    await fs.writeFile(mdPath, input.plan_md.trim() + '\n', 'utf8');
  }

  return {
    ok: true,
    plan: parsed,
    plan_yaml_path: yamlPath.replace(/\\/g, '/'),
    ...(input.plan_md ? { plan_md_path: mdPath.replace(/\\/g, '/') } : {}),
  };
}

export async function submitModuleArtifact(
  projectDir: string,
  input: {
    task_id?: string;
    role: AgentRole;
    circuit_yaml?: string;
    design_md?: string;
    report_md?: string;
    audit_scope?: 'page' | 'project';
    target_page?: string;
    verdict?: 'pass' | 'pass_with_warnings' | 'fail';
    summary: string;
  },
): Promise<{
  ok: boolean;
  task_id: string;
  status?: string;
  verdict?: 'pass' | 'pass_with_warnings' | 'fail';
  updated_files?: string[];
  circuit_yaml_path?: string;
  design_md_path?: string;
  report_md_path?: string;
  archive_path?: string;
  stats?: CircuitValidationReport['stats'];
  warnings?: string[];
  validation_errors?: string[];
  note?: string;
  error?: string;
}> {
  if (input.role === 'audit') {
    const scope = input.audit_scope === 'project' ? 'project' : 'page';
    const rawPage = (input.target_page || '').trim();
    const verdict =
      input.verdict === 'pass' || input.verdict === 'fail' || input.verdict === 'pass_with_warnings'
        ? input.verdict
        : 'pass_with_warnings';
    const label =
      (input.task_id || '').trim() ||
      (scope === 'project' ? 'project-audit' : `page-audit-${rawPage || 'current'}`);
    const safeSlug = label
      .replace(/[^a-zA-Z0-9_\-\u4e00-\u9fff]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 48) || 'audit';

    const agentDir = path.join(projectDir, '.eda-agent');
    const auditsDir = path.join(agentDir, 'audits');
    await fs.mkdir(auditsDir, { recursive: true });

    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const reportPath = path.join(agentDir, 'audit-report.md');
    const archivePath = path.join(auditsDir, `${safeSlug}_${stamp}.md`);

    const bodyMd = (input.report_md || input.design_md || '').trim();
    const header = [
      `# 原理图审计报告 (${scope === 'project' ? '全工程' : `图页 ${rawPage || '当前页'}`})`,
      '',
      `- **审计结论**: \`${verdict}\``,
      `- **审计时间**: ${new Date().toISOString()}`,
      `- **摘要**: ${input.summary.trim() || '已完成审计'}`,
      '',
    ].join('\n');

    const fullContent = bodyMd
      ? (bodyMd.startsWith('#') ? bodyMd : `${header}\n${bodyMd}`) + '\n'
      : `${header}\n`;

    await fs.writeFile(reportPath, fullContent, 'utf8');
    await fs.writeFile(archivePath, fullContent, 'utf8');

    return {
      ok: true,
      task_id: label,
      status: verdict,
      verdict,
      report_md_path: reportPath.replace(/\\/g, '/'),
      archive_path: archivePath.replace(/\\/g, '/'),
      note: '审计报告已落盘至 .eda-agent/audit-report.md 并归档。',
    };
  }

  let safeId: string;
  try {
    safeId = sanitizeTaskId(input.task_id || '');
  } catch (err) {
    return {
      ok: false,
      task_id: input.task_id || '',
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const modDir = path.join(projectDir, '.eda-agent', 'modules', safeId);
  await fs.mkdir(modDir, { recursive: true });
  const circuitPath = path.join(modDir, 'circuit.yaml');
  const designPath = path.join(modDir, 'design.md');

  if (input.role === 'selection') {
    if (!input.circuit_yaml || !input.circuit_yaml.trim()) {
      return { ok: false, task_id: safeId, error: '选型角色提交产物必须包含 circuit_yaml' };
    }
    let parsedCircuit: CircuitYaml;
    try {
      parsedCircuit = parseCircuitYaml(input.circuit_yaml);
    } catch (err) {
      return {
        ok: false,
        task_id: safeId,
        error: `circuit.yaml 校验失败: ${formatYamlValidationError(err)}`,
      };
    }

    const report = validateCircuitDesign(parsedCircuit);
    if (report.errors.length > 0) {
      return {
        ok: false,
        task_id: safeId,
        stats: report.stats,
        validation_errors: report.errors,
        ...(report.warnings.length > 0 ? { warnings: report.warnings } : {}),
        error: `circuit.yaml 电气自检未通过（${report.errors.length} 项硬错误），请修正后重新提交`,
      };
    }

    await fs.writeFile(circuitPath, stringifyCircuitYaml(parsedCircuit), 'utf8');
    const mdContent =
      input.design_md && input.design_md.trim()
        ? input.design_md.trim() + '\n'
        : `# ${parsedCircuit.module} (${safeId}) 选型设计说明\n\n${input.summary}\n`;
    await fs.writeFile(designPath, mdContent, 'utf8');

    await updateTaskStatusIfPresent(projectDir, safeId, 'selection_review');

    return {
      ok: true,
      task_id: safeId,
      status: 'selection_review',
      circuit_yaml_path: circuitPath.replace(/\\/g, '/'),
      design_md_path: designPath.replace(/\\/g, '/'),
      stats: report.stats,
      ...(report.warnings.length > 0 ? { warnings: report.warnings } : {}),
    };
  }

  if (input.role === 'script') {
    const section = `\n\n## 施工与回读自检记录\n\n${input.summary.trim()}\n`;
    try {
      const existing = await fs.readFile(designPath, 'utf8');
      await fs.writeFile(designPath, existing.trimEnd() + section, 'utf8');
    } catch {
      await fs.writeFile(designPath, `# ${safeId} 施工记录${section}`, 'utf8');
    }

    await updateTaskStatusIfPresent(projectDir, safeId, 'completed');

    return {
      ok: true,
      task_id: safeId,
      status: 'completed',
      design_md_path: designPath.replace(/\\/g, '/'),
    };
  }

  if (input.role === 'orchestrator') {
    const hasCircuit = Boolean(input.circuit_yaml && input.circuit_yaml.trim());
    const hasDesign = Boolean(input.design_md && input.design_md.trim());
    if (!hasCircuit && !hasDesign) {
      return {
        ok: false,
        task_id: safeId,
        error: '主会话修订模块产物至少需提供 circuit_yaml 或 design_md 之一',
      };
    }

    let stats: CircuitValidationReport['stats'] | undefined;
    let warnings: string[] | undefined;
    const updatedFiles: string[] = [];

    if (hasCircuit) {
      let parsedCircuit: CircuitYaml;
      try {
        parsedCircuit = parseCircuitYaml(input.circuit_yaml!);
      } catch (err) {
        return {
          ok: false,
          task_id: safeId,
          error: `circuit.yaml 校验失败: ${formatYamlValidationError(err)}`,
        };
      }
      const report = validateCircuitDesign(parsedCircuit);
      if (report.errors.length > 0) {
        return {
          ok: false,
          task_id: safeId,
          stats: report.stats,
          validation_errors: report.errors,
          ...(report.warnings.length > 0 ? { warnings: report.warnings } : {}),
          error: `circuit.yaml 电气自检未通过（${report.errors.length} 项硬错误），已拒绝写入，请修正后重试`,
        };
      }
      await fs.writeFile(circuitPath, stringifyCircuitYaml(parsedCircuit), 'utf8');
      updatedFiles.push('circuit.yaml');
      stats = report.stats;
      if (report.warnings.length > 0) warnings = report.warnings;
    }

    if (hasDesign) {
      await fs.writeFile(designPath, input.design_md!.trim() + '\n', 'utf8');
      updatedFiles.push('design.md');
    }

    return {
      ok: true,
      task_id: safeId,
      updated_files: updatedFiles,
      ...(hasCircuit ? { circuit_yaml_path: circuitPath.replace(/\\/g, '/') } : {}),
      ...(hasDesign ? { design_md_path: designPath.replace(/\\/g, '/') } : {}),
      ...(stats ? { stats } : {}),
      ...(warnings ? { warnings } : {}),
      note: '主会话受控修订已落盘（保持任务当前状态不变）。',
    };
  }

  return { ok: false, task_id: safeId, error: `角色 ${input.role} 不支持 submit_artifact` };
}

async function updateTaskStatusIfPresent(
  projectDir: string,
  taskId: string,
  nextStatus: PlanYaml['tasks'][number]['status'],
): Promise<void> {
  const { plan } = await readPlanFiles(projectDir);
  if (!plan) return;
  const target = plan.tasks.find((t) => t.id === taskId);
  if (!target) return;
  target.status = nextStatus;
  const yamlPath = path.join(projectDir, '.eda-agent', 'plan.yaml');
  await fs.writeFile(yamlPath, stringifyPlanYaml(plan), 'utf8');
}

export async function setPlanTaskStatus(
  projectDir: string,
  taskId: string,
  nextStatus: PlanYaml['tasks'][number]['status'],
): Promise<{ ok: boolean; task_id: string; status?: string; error?: string }> {
  const { plan } = await readPlanFiles(projectDir);
  if (!plan) {
    return { ok: false, task_id: taskId, error: '当前项目尚未创建 .eda-agent/plan.yaml' };
  }
  const target = plan.tasks.find((t) => t.id === taskId);
  if (!target) {
    return { ok: false, task_id: taskId, error: `plan.yaml 中未找到任务 ${taskId}` };
  }
  target.status = nextStatus;
  const yamlPath = path.join(projectDir, '.eda-agent', 'plan.yaml');
  await fs.writeFile(yamlPath, stringifyPlanYaml(plan), 'utf8');
  return { ok: true, task_id: taskId, status: nextStatus };
}

export async function readModuleArtifactSummary(
  projectDir: string,
  taskId: string,
): Promise<{
  ok: boolean;
  exists: boolean;
  circuit_yaml_path?: string;
  design_md_path?: string;
  stats?: CircuitValidationReport['stats'];
  plan_changes?: string[];
  ports?: string[];
  error?: string;
}> {
  let safeId: string;
  try {
    safeId = sanitizeTaskId(taskId);
  } catch (err) {
    return { ok: false, exists: false, error: err instanceof Error ? err.message : String(err) };
  }
  const modDir = path.join(projectDir, '.eda-agent', 'modules', safeId);
  const circuitPath = path.join(modDir, 'circuit.yaml');
  const designPath = path.join(modDir, 'design.md');

  let circuitText: string | null = null;
  let hasDesignMd = false;
  try {
    circuitText = await fs.readFile(circuitPath, 'utf8');
  } catch {
    circuitText = null;
  }
  try {
    await fs.access(designPath);
    hasDesignMd = true;
  } catch {
    hasDesignMd = false;
  }

  if (!circuitText && !hasDesignMd) {
    return { ok: true, exists: false };
  }

  if (!circuitText) {
    return {
      ok: true,
      exists: true,
      design_md_path: designPath.replace(/\\/g, '/'),
    };
  }

  try {
    const parsed = parseCircuitYaml(circuitText);
    const report = validateCircuitDesign(parsed);
    return {
      ok: true,
      exists: true,
      circuit_yaml_path: circuitPath.replace(/\\/g, '/'),
      ...(hasDesignMd ? { design_md_path: designPath.replace(/\\/g, '/') } : {}),
      stats: report.stats,
      plan_changes: parsed.plan_changes,
      ports: parsed.ports.map((p) => `${p.name} (${p.dir}${p.spec ? `: ${p.spec}` : ''})`),
    };
  } catch (err) {
    return {
      ok: true,
      exists: true,
      circuit_yaml_path: circuitPath.replace(/\\/g, '/'),
      ...(hasDesignMd ? { design_md_path: designPath.replace(/\\/g, '/') } : {}),
      error: `circuit.yaml 解析异常: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
