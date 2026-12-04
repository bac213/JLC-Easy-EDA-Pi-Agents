import fs from 'node:fs/promises';
import path from 'node:path';
import {
  parseCircuitYaml,
  parsePlanYaml,
  stringifyCircuitYaml,
  stringifyPlanYaml,
  type AgentRole,
  type PlanYaml,
} from '@eda-pi/protocol';

function sanitizeTaskId(taskId: string): string {
  const cleaned = taskId.trim().replace(/[^a-zA-Z0-9._-]+/g, '-');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new Error(`Invalid task_id: ${taskId}`);
  }
  return cleaned;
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
      error: `plan.yaml 校验失败: ${err instanceof Error ? err.message : String(err)}`,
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
    task_id: string;
    role: AgentRole;
    circuit_yaml?: string;
    design_md?: string;
    summary: string;
  },
): Promise<{
  ok: boolean;
  task_id: string;
  status?: string;
  circuit_yaml_path?: string;
  design_md_path?: string;
  error?: string;
}> {
  let safeId: string;
  try {
    safeId = sanitizeTaskId(input.task_id);
  } catch (err) {
    return {
      ok: false,
      task_id: input.task_id,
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
    let parsedCircuit;
    try {
      parsedCircuit = parseCircuitYaml(input.circuit_yaml);
    } catch (err) {
      return {
        ok: false,
        task_id: safeId,
        error: `circuit.yaml 校验失败: ${err instanceof Error ? err.message : String(err)}`,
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
