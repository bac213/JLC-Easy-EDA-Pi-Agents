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

const coerceStringArray = z.preprocess((val) => {
  if (val == null) return [];
  if (typeof val === 'string') return val.trim() ? [val.trim()] : [];
  if (Array.isArray(val)) {
    return val
      .filter((v) => v != null && String(v).trim() !== '')
      .map((v) => String(v));
  }
  return val;
}, z.array(z.string()));

const coerceOptionalStringArray = z.preprocess((val) => {
  if (val == null) return undefined;
  if (typeof val === 'string') return val.trim() ? [val.trim()] : [];
  if (Array.isArray(val)) {
    return val
      .filter((v) => v != null && String(v).trim() !== '')
      .map((v) => String(v));
  }
  return val;
}, z.array(z.string()).optional());

const coerceOptionalBool = z.preprocess((val) => {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'string') {
    const low = val.trim().toLowerCase();
    if (low === 'true' || low === 'yes' || low === '1') return true;
    if (low === 'false' || low === 'no' || low === '0') return false;
  }
  return val;
}, z.boolean().optional());

const PORT_DIR_ALIASES: Record<string, 'in' | 'out' | 'inout' | 'power'> = {
  in: 'in',
  input: 'in',
  i: 'in',
  rx: 'in',
  sink: 'in',
  analog_in: 'in',
  'analog-in': 'in',
  ain: 'in',
  clock: 'in',
  clk: 'in',
  输入: 'in',
  out: 'out',
  output: 'out',
  o: 'out',
  tx: 'out',
  source: 'out',
  analog_out: 'out',
  'analog-out': 'out',
  aout: 'out',
  输出: 'out',
  inout: 'inout',
  'in/out': 'inout',
  'in-out': 'inout',
  in_out: 'inout',
  io: 'inout',
  'i/o': 'inout',
  bi: 'inout',
  bidir: 'inout',
  bidirectional: 'inout',
  analog: 'inout',
  ana: 'inout',
  analog_io: 'inout',
  analog_inout: 'inout',
  vref: 'inout',
  ref: 'inout',
  passive: 'inout',
  模拟: 'inout',
  双向: 'inout',
  power: 'power',
  pwr: 'power',
  power_in: 'power',
  power_out: 'power',
  power_inout: 'power',
  'power-in': 'power',
  'power-out': 'power',
  pwr_in: 'power',
  pwr_out: 'power',
  supply: 'power',
  vcc: 'power',
  vdd: 'power',
  gnd: 'power',
  ground: 'power',
  电源: 'power',
  供电: 'power',
  地: 'power',
};

const coercePortDir = z.preprocess((val) => {
  if (typeof val === 'string') {
    const key = val.trim().toLowerCase();
    if (key in PORT_DIR_ALIASES) return PORT_DIR_ALIASES[key];
  }
  return val;
}, z.enum(['in', 'out', 'inout', 'power']));

const coerceOptionalString = z.preprocess((val) => {
  if (val == null) return undefined;
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  return val;
}, z.string().optional());

const coerceOptionalCanvasRegion = z.preprocess((val) => {
  if (val == null) return undefined;
  if (typeof val === 'string' && !val.trim()) return undefined;
  if (typeof val === 'object' && !Array.isArray(val)) {
    const nonEmptyEntries = Object.entries(val as Record<string, unknown>).filter(
      ([, v]) => v != null && v !== '',
    );
    if (nonEmptyEntries.length === 0) return undefined;
  }
  return val;
}, CanvasRegionSchema.optional());

export const PlanTaskSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  in_scope: coerceStringArray.default([]),
  out_of_scope: coerceStringArray.default([]),
  depends_on: coerceStringArray.default([]),
  gate_mode: z.preprocess(
    (v) => (typeof v === 'string' ? v.trim().toLowerCase() : v),
    GateModeSchema,
  ).default('after_selection_locked'),
  status: z.preprocess(
    (v) => (typeof v === 'string' ? v.trim().toLowerCase() : v),
    TaskStatusSchema,
  ).default('pending'),
  target_page: coerceOptionalString,
  canvas_region: coerceOptionalCanvasRegion,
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
  dir: coercePortDir,
  spec: coerceOptionalString,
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

const coerceStringRecord = z.preprocess((val) => {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return val;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    out[String(k)] = v == null ? '' : String(v);
  }
  return out;
}, z.record(z.string(), z.string()).optional());

const coerceNetsRecord = z.preprocess((val) => {
  if (val == null) return {};
  if (typeof val !== 'object' || Array.isArray(val)) return val;
  const out: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    if (v == null) out[String(k)] = [];
    else if (typeof v === 'string') out[String(k)] = v.trim() ? [v.trim()] : [];
    else if (Array.isArray(v)) out[String(k)] = v.filter((x) => x != null).map((x) => String(x));
    else out[String(k)] = [String(v)];
  }
  return out;
}, z.record(z.string(), z.array(z.string())));

export const CustomDeviceCategorySchema = z.enum(['ic', 'module', 'connector', 'other']);
export type CustomDeviceCategory = z.infer<typeof CustomDeviceCategorySchema>;

export const LibraryStatusSchema = z.enum(['ready', 'needs_build', 'custom_built']);
export type LibraryStatus = z.infer<typeof LibraryStatusSchema>;

const coerceOptionalPositiveInt = z.preprocess((val) => {
  if (val == null || val === '') return undefined;
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : undefined;
}, z.number().int().positive().optional());

export const CustomDeviceSpecSchema = z.object({
  category: CustomDeviceCategorySchema.default('ic'),
  mpn: coerceOptionalString,
  package: coerceOptionalString,
  datasheet_path: coerceOptionalString,
  pinout_page: coerceOptionalPositiveInt,
  land_pattern_page: coerceOptionalPositiveInt,
  source_note: coerceOptionalString,
  tier: z.preprocess((val) => {
    if (val == null || val === '') return undefined;
    const n = Number(val);
    return n === 1 || n === 2 || n === 3 ? n : undefined;
  }, z.union([z.literal(1), z.literal(2), z.literal(3)]).optional()),
  reused_footprint_uuid: coerceOptionalString,
  reused_footprint_lib: coerceOptionalString,
  symbol_uuid: coerceOptionalString,
  footprint_uuid: coerceOptionalString,
  render_symbol_path: coerceOptionalString,
  render_footprint_path: coerceOptionalString,
  human_confirmed: coerceOptionalBool,
});
export type CustomDeviceSpec = z.infer<typeof CustomDeviceSpecSchema>;

export const ComponentSpecSchema = z.preprocess((val) => {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return val;
  const obj = val as Record<string, unknown>;
  const isShortFlag =
    obj.short_flag === true ||
    (typeof obj.short_flag === 'string' && /^(true|yes|1)$/i.test(obj.short_flag.trim())) ||
    (typeof obj.lcsc === 'string' && obj.lcsc.trim().toUpperCase() === 'SHORT_FLAG') ||
    (typeof obj.eda_device_uuid === 'string' && obj.eda_device_uuid.trim().toUpperCase() === 'SHORT_CIRCUIT_FLAG');
  if (isShortFlag && (obj.pkg == null || String(obj.pkg).trim() === '')) {
    return { ...obj, pkg: 'SHORT_FLAG' };
  }
  return val;
}, z.object({
  ref: z.string().min(1),
  part: coerceOptionalString,
  value: coerceOptionalString,
  lcsc: coerceOptionalString,
  eda_device_uuid: coerceOptionalString,
  library_uuid: coerceOptionalString,
  library_status: LibraryStatusSchema.optional(),
  custom_device_spec: CustomDeviceSpecSchema.optional(),
  pkg: coercePkgString,
  dnp: coerceOptionalBool,
  is_basic: coerceOptionalBool,
  short_flag: coerceOptionalBool,
  pins: coerceStringRecord,
  datasheet_refs: coerceOptionalStringArray,
  note: coerceOptionalString,
}));
export type ComponentSpec = z.infer<typeof ComponentSpecSchema>;

export const CircuitYamlSchema = z.object({
  task_id: z.string().min(1),
  module: z.string().min(1),
  plan_changes: coerceStringArray.default([]),
  ports: z.preprocess((v) => (v == null ? [] : v), z.array(PortSpecSchema)).default([]),
  components: z.preprocess((v) => (v == null ? [] : v), z.array(ComponentSpecSchema)).default([]),
  nets: coerceNetsRecord.default({}),
  net_aliases: z.preprocess(
    (v) => (v == null ? undefined : v),
    z.record(z.string(), coerceStringArray).optional(),
  ),
  waivers: coerceStringRecord,
});
export type CircuitYaml = z.infer<typeof CircuitYamlSchema>;

export const AgentRoleSchema = z.enum(['orchestrator', 'selection', 'library', 'script', 'audit']);
export type AgentRole = z.infer<typeof AgentRoleSchema>;

export const AuditScopeSchema = z.enum(['page', 'project']);
export type AuditScope = z.infer<typeof AuditScopeSchema>;

export const AuditVerdictSchema = z.enum(['pass', 'pass_with_warnings', 'fail']);
export type AuditVerdict = z.infer<typeof AuditVerdictSchema>;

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
