import { z } from 'zod';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

export const PcbSignalClassSchema = z.enum([
  'clock',
  'diff_pair',
  'analog_sensitive',
  'rf',
  'power_rail',
  'power_gnd',
  'high_speed',
  'reset_ctrl',
  'gpio',
  'misc',
]);
export type PcbSignalClass = z.infer<typeof PcbSignalClassSchema>;

export const PcbPrioritySchema = z.enum(['critical', 'high', 'normal', 'low']);
export type PcbPriority = z.infer<typeof PcbPrioritySchema>;

export const PcbPeripheralRoleSchema = z.enum([
  'decoupling',
  'series',
  'pullup',
  'pulldown',
  'rc_filter',
  'bias',
  'feed',
  'termination',
  'other',
]);
export type PcbPeripheralRole = z.infer<typeof PcbPeripheralRoleSchema>;

export const PcbDirectionSchema = z.enum(['left', 'right', 'top', 'bottom']);
export type PcbDirection = z.infer<typeof PcbDirectionSchema>;

export const PcbLayerSideSchema = z.enum(['top', 'bottom']);
export type PcbLayerSide = z.infer<typeof PcbLayerSideSchema>;

export const PcbConstraintSourceSchema = z.enum(['human', 'circuit', 'agent']);
export type PcbConstraintSource = z.infer<typeof PcbConstraintSourceSchema>;

// ---------------------------------------------------------------------------
// Stage 1: .eda-agent/pcb-brief.yaml (Handoff & Net-Intent Single Source of Truth)
// ---------------------------------------------------------------------------

export const PcbModuleArchetypeSchema = z.enum([
  'ic_star',
  'passive_array',
  'power_loop',
  'hybrid_bank',
]);
export type PcbModuleArchetype = z.infer<typeof PcbModuleArchetypeSchema>;

export const PcbModuleGuidelineSchema = z.union([
  z.string().min(1),
  z.object({
    lesson_id: z.string().min(1).optional(),
    rule: z.string().min(1),
  }),
]);
export type PcbModuleGuideline = z.infer<typeof PcbModuleGuidelineSchema>;

export const PcbBriefModuleSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  role: z.string().default(''),
  archetype: PcbModuleArchetypeSchema.optional(),
  anchor_refs: z.array(z.string().min(1)).default([]),
  refs: z.array(z.string().min(1)).default([]),
  dnp_refs: z.array(z.string().min(1)).default([]),
  power_domains: z.array(z.string()).default([]),
  layout_guidelines: z.array(PcbModuleGuidelineSchema).default([]),
  isolation_note: z.string().optional(),
  summary: z.string().optional(),
});
export type PcbBriefModule = z.infer<typeof PcbBriefModuleSchema>;

export const PcbBriefNetSchema = z.object({
  name: z.string().min(1),
  signal_class: PcbSignalClassSchema.default('misc'),
  priority: PcbPrioritySchema.default('normal'),
  module_ids: z.array(z.string()).default([]),
  source_pin: z.string().optional(),
  sink_pins: z.array(z.string()).default([]),
  current_ma: z.number().nonnegative().optional(),
  trace_width_mm: z.number().positive().optional(),
  clearance_mm: z.number().positive().optional(),
  diff_peer: z.string().optional(),
  route_note: z.string().optional(),
});
export type PcbBriefNet = z.infer<typeof PcbBriefNetSchema>;

export const PcbBriefPeripheralSchema = z.object({
  ref: z.string().min(1),
  value: z.string().optional(),
  role: PcbPeripheralRoleSchema.default('other'),
  target_ic: z.string().min(1),
  target_pin: z.string().optional(),
  target_pin_name: z.string().optional(),
  net: z.string().min(1),
  return_net: z.string().optional(),
  priority_near: z.boolean().optional(),
  dnp: z.boolean().optional(),
  verified: z.boolean().default(false),
  uncertain_reason: z.string().optional(),
});
export type PcbBriefPeripheral = z.infer<typeof PcbBriefPeripheralSchema>;

export const PcbPinFunctionSchema = z.object({
  ref: z.string().min(1),
  pin: z.string().min(1),
  name: z.string().min(1),
  net: z.string().optional(),
  note: z.string().optional(),
});
export type PcbPinFunction = z.infer<typeof PcbPinFunctionSchema>;

export const PcbUncertainItemSchema = z.object({
  id: z.string().min(1),
  target: z.string().min(1),
  question: z.string().min(1),
  candidates: z.array(z.string()).default([]),
  resolved_answer: z.string().optional(),
  verified: z.boolean().default(false),
});
export type PcbUncertainItem = z.infer<typeof PcbUncertainItemSchema>;

export const PcbBriefSchema = z.object({
  schema_version: z.literal('pcb-brief/v1').default('pcb-brief/v1'),
  source: z.enum(['agent_contract', 'human_schematic', 'hybrid']).default('human_schematic'),
  project_name: z.string().min(1),
  pcb_id: z.string().optional(),
  generated_at: z.string().optional(),
  modules: z.array(PcbBriefModuleSchema).default([]),
  nets: z.array(PcbBriefNetSchema).default([]),
  decoupling_and_peripherals: z.array(PcbBriefPeripheralSchema).default([]),
  pin_functions: z.array(PcbPinFunctionSchema).default([]),
  uncertain_items: z.array(PcbUncertainItemSchema).default([]),
  dnp_refs: z.array(z.string().min(1)).default([]),
  notes: z.string().optional(),
});
export type PcbBrief = z.infer<typeof PcbBriefSchema>;

// ---------------------------------------------------------------------------
// Stage 2: .eda-agent/pcb-floorplan.yaml (Board Topology & Macro Placement)
// ---------------------------------------------------------------------------

export const PcbFloorplanSchema = z.object({
  schema_version: z.literal('pcb-floorplan/v1').default('pcb-floorplan/v1'),
  board_outline_mm: z
    .object({
      width: z.number().positive(),
      height: z.number().positive(),
      min_x: z.number().optional(),
      min_y: z.number().optional(),
      max_x: z.number().optional(),
      max_y: z.number().optional(),
    })
    .optional(),
  power_tree: z
    .array(
      z.object({
        rail: z.string().min(1),
        from_ref: z.string().min(1),
        to_refs: z.array(z.string()).default([]),
        max_current_ma: z.number().nonnegative().optional(),
        note: z.string().optional(),
      }),
    )
    .default([]),
  zones: z
    .array(
      z.object({
        module_id: z.string().min(1),
        label: z.string().min(1),
        x_mm: z.number(),
        y_mm: z.number(),
        width_mm: z.number().positive(),
        height_mm: z.number().positive(),
        layer: z.enum(['top', 'bottom', 'both']).default('top'),
        keepout_note: z.string().optional(),
      }),
    )
    .default([]),
  anchors: z
    .array(
      z.object({
        ref: z.string().min(1),
        module_id: z.string().min(1),
        x_mm: z.number(),
        y_mm: z.number(),
        rotation_deg: z.number().default(0),
        layer: PcbLayerSideSchema.default('top'),
        fixed: z.boolean().default(false),
        rationale: z.string().optional(),
      }),
    )
    .default([]),
  inter_module_flows: z
    .array(
      z.object({
        from_module: z.string().min(1),
        to_module: z.string().min(1),
        nets: z.array(z.string()).default([]),
        signal_class: PcbSignalClassSchema.default('misc'),
        preferred_corridor: z.string().optional(),
        note: z.string().optional(),
      }),
    )
    .default([]),
  notes: z.string().optional(),
});
export type PcbFloorplan = z.infer<typeof PcbFloorplanSchema>;

// ---------------------------------------------------------------------------
// Stage 3 -> Stage 4: .eda-agent/pcb-modules/<module_id>.yaml (Compressed Handback)
// ---------------------------------------------------------------------------

export const PcbModuleDigestSchema = z.object({
  schema_version: z.literal('pcb-module-digest/v1').default('pcb-module-digest/v1'),
  module_id: z.string().min(1),
  anchor_ref: z.string().min(1),
  occupied_bbox_mm: z.object({
    min_x: z.number(),
    min_y: z.number(),
    max_x: z.number(),
    max_y: z.number(),
  }),
  exit_ports: z
    .array(
      z.object({
        net: z.string().min(1),
        signal_class: PcbSignalClassSchema.default('misc'),
        ref: z.string().min(1),
        pin: z.string().min(1),
        x_mm: z.number(),
        y_mm: z.number(),
        layer: PcbLayerSideSchema.default('top'),
        exit_dir: PcbDirectionSchema,
        priority: PcbPrioritySchema.default('normal'),
        clearance_ok: z.boolean().default(true),
        note: z.string().optional(),
      }),
    )
    .default([]),
  local_copper_status: z.object({
    placed_count: z.number().int().nonnegative(),
    connected_local_nets: z.array(z.string()).default([]),
    unresolved_nets: z.array(z.string()).default([]),
    preserved_copper_count: z.number().int().nonnegative().default(0),
  }),
  human_notes: z.array(z.string()).default([]),
});
export type PcbModuleDigest = z.infer<typeof PcbModuleDigestSchema>;

// ---------------------------------------------------------------------------
// Cross-session persistent constraints: .eda-agent/pcb-constraints.yaml
// ---------------------------------------------------------------------------

export const PcbConstraintsSchema = z
  .object({
    schema_version: z.literal('pcb-constraints/v1').default('pcb-constraints/v1'),
    assembly_sides: z.enum(['single_top', 'double_sided']).optional(),
    default_via_hole_mm: z.number().min(0.1).max(3).optional(),
    default_via_diameter_mm: z.number().min(0.2).max(4).optional(),
    locked_refs: z
      .array(
        z.object({
          ref: z.string().min(1),
          source: PcbConstraintSourceSchema.default('human'),
          reason: z.string().optional(),
        }),
      )
      .default([]),
    assembly_clearances: z
      .array(
        z.object({
          ref: z.string().min(1),
          edges_mm: z.tuple([
            z.number().min(0).max(100),
            z.number().min(0).max(100),
            z.number().min(0).max(100),
            z.number().min(0).max(100),
          ]),
          source: PcbConstraintSourceSchema.default('human'),
          reason: z.string().optional(),
        }),
      )
      .default([]),
    protected_exits: z
      .array(
        z.object({
          ref: z.string().min(1),
          pin: z.string().min(1),
          net: z.string().min(1),
          preferred_dir: PcbDirectionSchema.optional(),
          source: PcbConstraintSourceSchema.default('human'),
          reason: z.string().optional(),
        }),
      )
      .default([]),
    priority_targets: z
      .array(
        z.object({
          ref: z.string().min(1),
          target_ic: z.string().min(1),
          target_pin: z.string().optional(),
          source: PcbConstraintSourceSchema.default('circuit'),
          reason: z.string().optional(),
        }),
      )
      .default([]),
    pin_name_overrides: z
      .array(
        z.object({
          ref: z.string().min(1),
          pin: z.string().min(1),
          name: z.string().min(1),
          source: z.enum(['human', 'schematic', 'brief', 'agent', 'circuit']).default('human'),
        }),
      )
      .default([]),
    net_rules: z
      .array(
        z
          .object({
            net: z.string().min(1),
            width_mm: z.number().min(0.08).max(10).optional(),
            clearance_mm: z.number().min(0.08).max(5).optional(),
            impedance_ohm: z.number().positive().max(500).optional(),
            diff_gap_mm: z.number().min(0.08).max(5).optional(),
            via_diameter_mm: z.number().min(0.2).max(4).optional(),
            via_hole_mm: z.number().min(0.1).max(3).optional(),
            source: z.enum(['human', 'agent', 'brief', 'circuit']).default('agent'),
            reason: z.string().optional(),
          })
          .refine(
            (r) =>
              r.width_mm !== undefined ||
              r.clearance_mm !== undefined ||
              r.impedance_ohm !== undefined ||
              r.via_hole_mm !== undefined ||
              r.via_diameter_mm !== undefined,
            { message: 'net_rules 条目至少需指定 width_mm / clearance_mm / impedance_ohm / via_hole_mm / via_diameter_mm 之一' },
          )
          .refine(
            (r) =>
              r.via_hole_mm === undefined ||
              r.via_diameter_mm === undefined ||
              r.via_diameter_mm >= r.via_hole_mm + 0.1 - 1e-6,
            { message: '过孔外径 via_diameter_mm 必须至少比钻孔内径 via_hole_mm 大 0.10 mm（单边焊环 ≥ 0.05 mm）' },
          ),
      )
      .default([]),
  })
  .refine(
    (c) =>
      c.default_via_hole_mm === undefined ||
      c.default_via_diameter_mm === undefined ||
      c.default_via_diameter_mm >= c.default_via_hole_mm + 0.1 - 1e-6,
    { message: '整板默认过孔外径 default_via_diameter_mm 必须至少比内径 default_via_hole_mm 大 0.10 mm（单边焊环 ≥ 0.05 mm）' },
  );
export type PcbConstraints = z.infer<typeof PcbConstraintsSchema>;
export type PcbNetRule = PcbConstraints['net_rules'][number];

// ---------------------------------------------------------------------------
// YAML Serialization & Markdown Rendering Helpers
// ---------------------------------------------------------------------------

export function parsePcbBriefYaml(raw: string): PcbBrief {
  return PcbBriefSchema.parse(parseYaml(raw));
}

export function stringifyPcbBriefYaml(brief: PcbBrief): string {
  return stringifyYaml(PcbBriefSchema.parse(brief));
}

export function parsePcbFloorplanYaml(raw: string): PcbFloorplan {
  return PcbFloorplanSchema.parse(parseYaml(raw));
}

export function stringifyPcbFloorplanYaml(fp: PcbFloorplan): string {
  return stringifyYaml(PcbFloorplanSchema.parse(fp));
}

export function parsePcbModuleDigestYaml(raw: string): PcbModuleDigest {
  return PcbModuleDigestSchema.parse(parseYaml(raw));
}

export function stringifyPcbModuleDigestYaml(digest: PcbModuleDigest): string {
  return stringifyYaml(PcbModuleDigestSchema.parse(digest));
}

export function parsePcbConstraintsYaml(raw: string): PcbConstraints {
  return PcbConstraintsSchema.parse(parseYaml(raw));
}

export function stringifyPcbConstraintsYaml(constraints: PcbConstraints): string {
  return stringifyYaml(PcbConstraintsSchema.parse(constraints));
}

export function renderPcbBriefMarkdown(brief: PcbBrief): string {
  const srcLabel =
    brief.source === 'agent_contract'
      ? 'Agent 原理图契约交接'
      : brief.source === 'hybrid'
        ? 'Agent 契约 + 人工原理图混合交接'
        : '人工手绘原理图逆向建档';
  const lines: string[] = [
    `# PCB 交接与信号契约：${brief.project_name}`,
    '',
    `- **来源模式**：${srcLabel}`,
    ...(brief.pcb_id ? [`- **PCB 标识**：\`${brief.pcb_id}\``] : []),
    ...(brief.generated_at ? [`- **更新时间**：${brief.generated_at}`] : []),
    `- **模块数**：${brief.modules.length} · **已标注网络**：${brief.nets.length} · **外围/退耦归属**：${brief.decoupling_and_peripherals.length} · **待人工核实**：${brief.uncertain_items.filter((u) => !u.verified).length}`,
    '',
    '## 1. 功能模块划分',
    '',
  ];

  if (brief.modules.length === 0) {
    lines.push('_暂未划分模块。_', '');
  } else {
    lines.push('| 模块 ID | 名称 | 子类型 | 核心主件 | 全量归属位号 / DNP | 供电域 | 隔离 / 约束 |', '| --- | --- | --- | --- | --- | --- | --- |');
    for (const m of brief.modules) {
      const refSummary = [
        m.refs.length > 0 ? m.refs.join(', ') : '',
        m.dnp_refs.length > 0 ? `DNP: ${m.dnp_refs.join(', ')}` : '',
      ]
        .filter(Boolean)
        .join('；') || '—';
      const guideSummary = m.layout_guidelines
        .map((g) => (typeof g === 'string' ? g : `${g.lesson_id ? `[${g.lesson_id}] ` : ''}${g.rule}`))
        .join('；');
      const noteCol = [m.isolation_note, m.summary, guideSummary].filter(Boolean).join('；') || '—';
      lines.push(
        `| \`${m.id}\` | ${m.name} | ${m.archetype ? `\`${m.archetype}\`` : '—'} | ${m.anchor_refs.join(', ') || '—'} | ${refSummary} | ${m.power_domains.join(', ') || '—'} | ${noteCol} |`,
      );
    }
    lines.push('');
  }

  lines.push('## 2. 关键信号与网络属性', '');
  if (brief.nets.length === 0) {
    lines.push('_暂未标注网络属性。_', '');
  } else {
    lines.push('| 网络 | 信号类别 | 优先级 | 源/宿端点 | 走线要求 |', '| --- | --- | --- | --- | --- |');
    for (const n of brief.nets) {
      const endpoints = [n.source_pin, ...n.sink_pins].filter(Boolean).join(' → ') || '—';
      const reqs = [
        n.trace_width_mm ? `宽 ${n.trace_width_mm}mm` : '',
        n.clearance_mm ? `距 ${n.clearance_mm}mm` : '',
        n.diff_peer ? `差分对 ${n.diff_peer}` : '',
        n.route_note ?? '',
      ]
        .filter(Boolean)
        .join('；');
      lines.push(`| \`${n.name}\` | \`${n.signal_class}\` | ${n.priority} | ${endpoints} | ${reqs || '—'} |`);
    }
    lines.push('');
  }

  lines.push('## 3. IC 退耦与外围归属', '');
  if (brief.decoupling_and_peripherals.length === 0) {
    lines.push('_暂未登记退耦与外围归属。_', '');
  } else {
    lines.push('| 位号 | 参数 | 角色 | 归属主件与引脚 | 网络 / 回流 | 状态 |', '| --- | --- | --- | --- | --- | --- |');
    for (const p of brief.decoupling_and_peripherals) {
      const target = `${p.target_ic}${p.target_pin ? `.${p.target_pin}` : ''}${p.target_pin_name ? ` (${p.target_pin_name})` : ''}`;
      const nets = p.return_net ? `${p.net} / ${p.return_net}` : p.net;
      const status = p.verified ? '已核实' : `待核实${p.uncertain_reason ? `：${p.uncertain_reason}` : ''}`;
      lines.push(`| \`${p.ref}\`${p.dnp ? ' (DNP)' : ''} | ${p.value || '—'} | \`${p.role}\` | ${target} | ${nets} | ${status} |`);
    }
    lines.push('');
  }

  if (brief.uncertain_items.length > 0) {
    lines.push('## 4. 待人工确认项', '');
    for (const u of brief.uncertain_items) {
      const mark = u.verified ? '[x]' : '[ ]';
      lines.push(`- ${mark} **${u.target}**：${u.question}${u.resolved_answer ? ` → 已确认：${u.resolved_answer}` : ''}`);
    }
    lines.push('');
  }

  if (brief.notes) {
    lines.push('## 5. 补充说明', '', brief.notes, '');
  }

  return lines.join('\n');
}
