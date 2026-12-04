import { z } from 'zod';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

export const TaskStatusSchema = z.enum([
  'pending',
  'selecting',
  'waiting_user',
  'selection_review',
  'selection_locked',
  'scripting',
  'completed',
]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const GateModeSchema = z.enum([
  'after_selection_locked',
  'after_completed',
]);
export type GateMode = z.infer<typeof GateModeSchema>;

export const CanvasRegionSchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number().positive(),
  height: z.number().positive(),
});
export type CanvasRegion = z.infer<typeof CanvasRegionSchema>;

export const PlanTaskSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  in_scope: z.array(z.string()).default([]),
  out_of_scope: z.array(z.string()).default([]),
  depends_on: z.array(z.string()).default([]),
  gate_mode: GateModeSchema.default('after_selection_locked'),
  status: TaskStatusSchema.default('pending'),
  canvas_region: CanvasRegionSchema.optional(),
});
export type PlanTask = z.infer<typeof PlanTaskSchema>;

export const PlanYamlSchema = z.object({
  project: z.string().min(1),
  version: z.number().int().positive().default(1),
  tasks: z.array(PlanTaskSchema).default([]),
});
export type PlanYaml = z.infer<typeof PlanYamlSchema>;

export const PortSpecSchema = z.object({
  name: z.string().min(1),
  dir: z.enum(['in', 'out', 'inout', 'power']),
  spec: z.string().optional(),
});
export type PortSpec = z.infer<typeof PortSpecSchema>;

const IMPERIAL_NUMERIC_PKG_MAP: Record<string, string> = {
  '201': '0201',
  '402': '0402',
  '603': '0603',
  '805': '0805',
};

const coercePkgString = z.preprocess((val) => {
  if (typeof val === 'number' && Number.isFinite(val)) {
    const s = String(val);
    return IMPERIAL_NUMERIC_PKG_MAP[s] ?? s;
  }
  return val;
}, z.string().min(1));

const coerceOptionalString = z.preprocess((val) => {
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  return val;
}, z.string().optional());

const coerceStringRecord = z.preprocess((val) => {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return val;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    out[String(k)] = v == null ? '' : String(v);
  }
  return out;
}, z.record(z.string(), z.string()).optional());

export const ComponentSpecSchema = z.object({
  ref: z.string().min(1),
  part: coerceOptionalString,
  value: coerceOptionalString,
  lcsc: coerceOptionalString,
  eda_device_uuid: coerceOptionalString,
  pkg: coercePkgString,
  dnp: z.boolean().optional(),
  is_basic: z.boolean().optional(),
  pins: coerceStringRecord,
  datasheet_refs: z.array(z.string()).optional(),
  note: coerceOptionalString,
});
export type ComponentSpec = z.infer<typeof ComponentSpecSchema>;

export const CircuitYamlSchema = z.object({
  task_id: z.string().min(1),
  module: z.string().min(1),
  plan_changes: z.array(z.string()).default([]),
  ports: z.array(PortSpecSchema).default([]),
  components: z.array(ComponentSpecSchema).default([]),
  nets: z.record(z.string(), z.array(z.string())).default({}),
});
export type CircuitYaml = z.infer<typeof CircuitYamlSchema>;

export const AgentRoleSchema = z.enum(['orchestrator', 'selection', 'script']);
export type AgentRole = z.infer<typeof AgentRoleSchema>;

export const SessionStatusSchema = z.enum([
  'idle',
  'running',
  'waiting_user',
  'review_ready',
  'completed',
  'error',
]);
export type SessionStatus = z.infer<typeof SessionStatusSchema>;

export const DecisionOptionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  summary: z.string().min(1),
  impact: z.string().optional(),
});
export type DecisionOption = z.infer<typeof DecisionOptionSchema>;

export const DecisionRequestSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  taskId: z.string().min(1),
  title: z.string().min(1),
  conflict: z.string().min(1),
  evidenceExcerpt: z.string().optional(),
  options: z.array(DecisionOptionSchema).min(1),
  createdAt: z.string(),
});
export type DecisionRequest = z.infer<typeof DecisionRequestSchema>;

export const ChatMessageSchema = z.object({
  id: z.string().min(1),
  role: z.enum(['user', 'assistant', 'system', 'tool']),
  content: z.string(),
  timestamp: z.string(),
  toolName: z.string().optional(),
});
export type ChatMessage = z.infer<typeof ChatMessageSchema>;

export const SessionNodeSchema = z.object({
  id: z.string().min(1),
  parentId: z.string().nullable(),
  role: AgentRoleSchema,
  taskId: z.string().optional(),
  title: z.string().min(1),
  status: SessionStatusSchema,
  pendingDecision: DecisionRequestSchema.optional(),
  messages: z.array(ChatMessageSchema).default([]),
});
export type SessionNode = z.infer<typeof SessionNodeSchema>;

/** Parse YAML 1.2 text safely and validate against PlanYamlSchema */
export function parsePlanYaml(text: string): PlanYaml {
  const raw = parseYaml(text, { version: '1.2' });
  return PlanYamlSchema.parse(raw);
}

export function stringifyPlanYaml(plan: PlanYaml): string {
  return stringifyYaml(PlanYamlSchema.parse(plan), { indent: 2 });
}

/** Parse YAML 1.2 text safely and validate against CircuitYamlSchema */
export function parseCircuitYaml(text: string): CircuitYaml {
  const raw = parseYaml(text, { version: '1.2' });
  return CircuitYamlSchema.parse(raw);
}

export function stringifyCircuitYaml(circuit: CircuitYaml): string {
  return stringifyYaml(CircuitYamlSchema.parse(circuit), { indent: 2 });
}
