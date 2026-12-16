import fs from "node:fs";
import path from "node:path";

export const DEFAULT_OFFLOAD_THRESHOLD_BYTES = 8192;

export interface OffloadSectionIndex {
  key: string;
  start_line: number;
  end_line: number;
  count?: number;
}

export interface OffloadReceipt {
  path: string;
  format: "yaml";
  original_bytes: number;
  total_lines: number;
  sections: OffloadSectionIndex[];
  read_hint: string;
}

export interface OffloadWriteOptions {
  cwd: string;
  sessionId?: string;
  toolName: string;
  tag?: string;
  data: unknown;
  originalBytes: number;
}

/**
 * Compact JSON stringifier (no indentation whitespace).
 * Saves ~33%-51% tokens across structured EDA tool results while keeping 100% valid JSON.
 */
export function compactJson(data: unknown): string {
  return typeof data === "string" ? data : JSON.stringify(data);
}

/**
 * Compute byte length in UTF-8.
 */
export function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

const YAML_RESERVED_SCALARS = new Set([
  "true",
  "false",
  "yes",
  "no",
  "on",
  "off",
  "null",
  "~",
  ".nan",
  ".inf",
  "-.inf",
  "+.inf",
]);

function isPrimitive(v: unknown): v is string | number | boolean | null | undefined {
  return v === null || v === undefined || typeof v === "string" || typeof v === "number" || typeof v === "boolean";
}

function needsYamlQuotes(s: string): boolean {
  if (s.length === 0) return true;
  if (/^\s|\s$/.test(s)) return true;
  if (YAML_RESERVED_SCALARS.has(s.toLowerCase())) return true;
  if (/^[-+]?(?:0x[\da-fA-F]+|0o[0-7]+|\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)$/.test(s)) return true;
  if (/^[-?:,\[\]{}#&*!|>'"%@`]/.test(s)) return true;
  if (/[:#]\s|[:]$|[\[\]{},&\*!\|\>'\"%@`\\\r\n\t]/.test(s)) return true;
  if (/[\x00-\x1f\x7f]/.test(s)) return true;
  return false;
}

function formatYamlScalar(v: string | number | boolean | null | undefined): string {
  if (v === null || v === undefined) return "null";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "null";
  return needsYamlQuotes(v) ? JSON.stringify(v) : v;
}

function formatYamlKey(key: string): string {
  if (/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(key) && !YAML_RESERVED_SCALARS.has(key.toLowerCase())) {
    return key;
  }
  return JSON.stringify(key);
}

function canInlineFlowArray(arr: unknown[]): boolean {
  if (arr.length === 0) return true;
  if (arr.length > 10) return false;
  let est = 2;
  for (const item of arr) {
    if (isPrimitive(item)) {
      if (typeof item === "string" && (item.includes("\n") || item.length > 36)) return false;
      est += formatYamlScalar(item).length + 2;
    } else if (Array.isArray(item) && item.length <= 4 && item.every((x) => typeof x === "number" || typeof x === "string")) {
      est += item.length * 8 + 4;
    } else {
      return false;
    }
    if (est > 96) return false;
  }
  return true;
}

function formatInlineFlowArray(arr: unknown[]): string {
  if (arr.length === 0) return "[]";
  const parts = arr.map((item) => {
    if (Array.isArray(item)) {
      return `[${item.map((x) => formatYamlScalar(x as string | number | boolean | null)).join(", ")}]`;
    }
    return formatYamlScalar(item as string | number | boolean | null);
  });
  return `[${parts.join(", ")}]`;
}

function formatBlockScalarHeader(normalized: string): { header: string; rawLines: string[] } {
  const endsWithNl = normalized.endsWith("\n");
  const rawLines = endsWithNl ? normalized.slice(0, -1).split("\n") : normalized.split("\n");
  const firstNonEmpty = rawLines.find((l) => l.length > 0);
  const needsIndentIndicator = Boolean(firstNonEmpty && firstNonEmpty.startsWith(" "));
  const chomp = endsWithNl ? "|" : "|-";
  return {
    header: needsIndentIndicator ? `${chomp}2` : chomp,
    rawLines,
  };
}

function emitYamlValue(val: unknown, indent: number, out: string[]): void {
  const pad = " ".repeat(indent);

  if (isPrimitive(val)) {
    if (typeof val === "string" && val.includes("\n")) {
      const normalized = val.replace(/\r\n/g, "\n");
      const { header, rawLines } = formatBlockScalarHeader(normalized);
      out.push(`${pad}${header}`);
      for (const line of rawLines) {
        out.push(line.length > 0 ? `${pad}  ${line}` : "");
      }
      return;
    }
    out.push(`${pad}${formatYamlScalar(val)}`);
    return;
  }

  if (Array.isArray(val)) {
    if (canInlineFlowArray(val)) {
      out.push(`${pad}${formatInlineFlowArray(val)}`);
      return;
    }
    for (const item of val) {
      if (isPrimitive(item)) {
        if (typeof item === "string" && item.includes("\n")) {
          const normalized = item.replace(/\r\n/g, "\n");
          const { header, rawLines } = formatBlockScalarHeader(normalized);
          out.push(`${pad}- ${header}`);
          for (const line of rawLines) {
            out.push(line.length > 0 ? `${pad}  ${line}` : "");
          }
        } else {
          out.push(`${pad}- ${formatYamlScalar(item)}`);
        }
      } else if (Array.isArray(item)) {
        if (canInlineFlowArray(item)) {
          out.push(`${pad}- ${formatInlineFlowArray(item)}`);
        } else {
          out.push(`${pad}-`);
          emitYamlValue(item, indent + 2, out);
        }
      } else if (typeof item === "object" && item !== null) {
        const entries = Object.entries(item as Record<string, unknown>).filter(([, v]) => v !== undefined);
        if (entries.length === 0) {
          out.push(`${pad}- {}`);
        } else {
          const [firstK, firstV] = entries[0];
          emitKeyValueLine(`${pad}- `, indent + 2, firstK, firstV, out);
          for (let i = 1; i < entries.length; i++) {
            emitKeyValueLine(" ".repeat(indent + 2), indent + 2, entries[i][0], entries[i][1], out);
          }
        }
      }
    }
    return;
  }

  if (typeof val === "object" && val !== null) {
    const entries = Object.entries(val as Record<string, unknown>).filter(([, v]) => v !== undefined);
    if (entries.length === 0) {
      out.push(`${pad}{}`);
      return;
    }
    for (const [k, v] of entries) {
      emitKeyValueLine(pad, indent, k, v, out);
    }
  }
}

function emitKeyValueLine(
  prefix: string,
  baseIndent: number,
  key: string,
  val: unknown,
  out: string[],
): void {
  const fk = formatYamlKey(key);
  if (isPrimitive(val)) {
    if (typeof val === "string" && val.includes("\n")) {
      const normalized = val.replace(/\r\n/g, "\n");
      const { header, rawLines } = formatBlockScalarHeader(normalized);
      out.push(`${prefix}${fk}: ${header}`);
      const bodyPad = " ".repeat(baseIndent + 2);
      for (const line of rawLines) {
        out.push(line.length > 0 ? `${bodyPad}${line}` : "");
      }
      return;
    }
    out.push(`${prefix}${fk}: ${formatYamlScalar(val)}`);
    return;
  }

  if (Array.isArray(val)) {
    if (canInlineFlowArray(val)) {
      out.push(`${prefix}${fk}: ${formatInlineFlowArray(val)}`);
      return;
    }
    out.push(`${prefix}${fk}:`);
    emitYamlValue(val, baseIndent + 2, out);
    return;
  }

  if (typeof val === "object" && val !== null) {
    const entries = Object.entries(val as Record<string, unknown>).filter(([, v]) => v !== undefined);
    if (entries.length === 0) {
      out.push(`${prefix}${fk}: {}`);
      return;
    }
    out.push(`${prefix}${fk}:`);
    emitYamlValue(val, baseIndent + 2, out);
  }
}

export interface SerializedYamlResult {
  yaml: string;
  totalLines: number;
  sections: OffloadSectionIndex[];
}

/**
 * Deterministically serialize any JSON-compatible value into clean YAML 1.2
 * with a header comment block and exact 1-based line ranges for every top-level key.
 */
export function serializeYamlWithSections(
  data: unknown,
  meta: {
    toolName: string;
    originalBytes: number;
    generatedAt?: string;
  },
): SerializedYamlResult {
  const bodyLines: string[] = [];
  const rawSections: Array<{ key: string; startIdx: number; endIdx: number; count?: number }> = [];

  if (data !== null && typeof data === "object" && !Array.isArray(data)) {
    const entries = Object.entries(data as Record<string, unknown>).filter(([, v]) => v !== undefined);
    for (const [k, v] of entries) {
      const startIdx = bodyLines.length;
      emitKeyValueLine("", 0, k, v, bodyLines);
      const endIdx = Math.max(startIdx, bodyLines.length - 1);
      const count = Array.isArray(v)
        ? v.length
        : v !== null && typeof v === "object"
          ? Object.keys(v as Record<string, unknown>).length
          : undefined;
      rawSections.push({ key: k, startIdx, endIdx, count });
    }
  } else {
    const startIdx = 0;
    emitKeyValueLine("", 0, "data", data, bodyLines);
    const endIdx = Math.max(0, bodyLines.length - 1);
    rawSections.push({
      key: "data",
      startIdx,
      endIdx,
      count: Array.isArray(data) ? data.length : undefined,
    });
  }

  // Only list meaningful sections in the header comment (and keep full list in receipt)
  const bigSections = rawSections.filter((s) => s.endIdx - s.startIdx >= 2 || (s.count !== undefined && s.count > 0));
  const listedSections = bigSections.length > 0 ? bigSections.slice(0, 20) : rawSections.slice(0, 12);

  // Header line count is fixed once we know listedSections.length:
  // 5 fixed lines + listedSections.length + 1 blank separator line
  const headerLineCount = 5 + listedSections.length + 1;

  const sections: OffloadSectionIndex[] = rawSections.map((s) => ({
    key: s.key,
    start_line: s.startIdx + headerLineCount + 1,
    end_line: s.endIdx + headerLineCount + 1,
    ...(s.count !== undefined ? { count: s.count } : {}),
  }));

  const sectionByKey = new Map(sections.map((s) => [s.key, s]));
  const headerLines = [
    "# EDA-Pi-Agent Offloaded Tool Output (read-only cache)",
    `# tool: ${meta.toolName}`,
    `# generated_at: ${meta.generatedAt ?? new Date().toISOString()}`,
    `# original_bytes: ${meta.originalBytes}`,
    "# sections (use read(path, offset, limit) to jump directly):",
    ...listedSections.map((s) => {
      const idx = sectionByKey.get(s.key)!;
      const countTag = idx.count !== undefined ? ` (${idx.count} items)` : "";
      return `#   ${idx.key}${countTag}: L${idx.start_line}-L${idx.end_line}`;
    }),
    "",
  ];

  const allLines = [...headerLines, ...bodyLines];
  return {
    yaml: `${allLines.join("\n")}\n`,
    totalLines: allLines.length,
    sections,
  };
}

let offloadSeq = 0;

export function resetOffloadSequenceForTest(): void {
  offloadSeq = 0;
}

function sanitizeSegment(raw: string, fallback: string, maxLen = 40): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  return (cleaned || fallback).slice(0, maxLen);
}

/**
 * Write a structured payload to `<cwd>/.eda-agent/offload/<sessionShort>/<seq>-<tool>[-<tag>].yaml`
 * and return a compact receipt with relative workspace path and exact line-range section index.
 */
export function writeOffloadYaml(opts: OffloadWriteOptions): OffloadReceipt | null {
  try {
    const cwd = (opts.cwd || "").trim();
    if (!cwd) return null;

    const sessionShort = sanitizeSegment(opts.sessionId || "session", "session", 24);
    const toolSeg = sanitizeSegment(opts.toolName, "tool", 42);
    const tagSeg = opts.tag ? `-${sanitizeSegment(opts.tag, "", 24)}` : "";

    offloadSeq += 1;
    const seqStr = String(offloadSeq).padStart(3, "0");
    const relDir = path.posix.join(".eda-agent", "offload", sessionShort);
    const fileName = `${seqStr}-${toolSeg}${tagSeg}.yaml`;
    const relPath = path.posix.join(relDir, fileName);
    const absDir = path.join(cwd, ".eda-agent", "offload", sessionShort);
    const absPath = path.join(absDir, fileName);

    const serialized = serializeYamlWithSections(opts.data, {
      toolName: opts.toolName,
      originalBytes: opts.originalBytes,
    });

    fs.mkdirSync(absDir, { recursive: true });
    fs.writeFileSync(absPath, serialized.yaml, "utf8");

    const topSections = serialized.sections
      .filter((s) => s.end_line - s.start_line >= 2 || (s.count !== undefined && s.count > 0))
      .slice(0, 12);

    return {
      path: relPath,
      format: "yaml",
      original_bytes: opts.originalBytes,
      total_lines: serialized.totalLines,
      sections: topSections.length > 0 ? topSections : serialized.sections.slice(0, 8),
      read_hint: `用 read("${relPath}", offset=<start_line>, limit=<行数>) 按需读取所需分节`,
    };
  } catch {
    return null;
  }
}

export function resolveOffloadThresholdBytes(): number {
  const raw = process.env.EDA_OFFLOAD_THRESHOLD_BYTES;
  if (!raw) return DEFAULT_OFFLOAD_THRESHOLD_BYTES;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1024) return DEFAULT_OFFLOAD_THRESHOLD_BYTES;
  return parsed;
}

/**
 * Interactive tools handled directly by Track A (or tools that must never be recursively offloaded).
 */
export const SKIP_GENERIC_OFFLOAD_TOOLS = new Set<string>([
  "read",
  "edit",
  "write",
  "eda_pcb_inspect_selection",
  "eda_pcb_trial_edit",
  "eda_pcb_voxel_map",
  "eda_pcb_voxel_plan",
  "eda_pcb_preview_copper",
  "update_plan",
  "ask_user",
  "submit_artifact",
]);

function truncateStr(s: unknown, maxLen: number): string {
  const str = typeof s === "string" ? s : String(s ?? "");
  return str.length > maxLen ? `${str.slice(0, maxLen)}…` : str;
}

function asObj(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function asArr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

/**
 * Build a concise, valid JSON inline payload for an offloaded Track B static/oversized tool result.
 * Preserves critical summary counters AND all fields needed by Pinion UI `PcbChatToolCard`.
 */
export function buildOffloadedJsonSummary(
  toolName: string,
  parsed: Record<string, unknown>,
  receipt: OffloadReceipt,
): Record<string, unknown> {
  const base: Record<string, unknown> = {
    ok: parsed.ok ?? true,
    _offloaded: receipt,
  };
  if (typeof parsed.error === "string" && parsed.error) base.error = parsed.error;
  if (typeof parsed.warning === "string" && parsed.warning) base.warning = parsed.warning;
  if (typeof parsed.tip === "string" && parsed.tip) base.tip = truncateStr(parsed.tip, 220);

  switch (toolName) {
    case "eda_netlist_query": {
      const named = asArr(parsed.named_nets);
      const preview = named.slice(0, 18).map((n) => {
        const o = asObj(n);
        if (!o) return truncateStr(n, 48);
        const pins = asArr(o.pins ?? o.nodes ?? o.connections);
        return `${String(o.net ?? o.name ?? "?")}(${pins.length || o.pin_count || o.count || "?"})`;
      });
      return {
        ...base,
        schematic: parsed.schematic,
        schematic_pages: parsed.schematic_pages,
        total_components: parsed.total_components,
        dnp_components: parsed.dnp_components,
        total_nets: parsed.total_nets,
        named_nets_shown: parsed.named_nets_shown ?? named.length,
        named_nets_preview: preview,
        ...(named.length > preview.length ? { named_nets_omitted: named.length - preview.length } : {}),
      };
    }

    case "eda_schematic_summary": {
      const parts = asArr(parsed.parts);
      const netports = asArr(parsed.netports);
      const texts = asArr(parsed.texts);
      return {
        ...base,
        page: parsed.page,
        canvas: parsed.canvas,
        counts: parsed.counts,
        parts_preview: parts.slice(0, 20).map((p) => {
          const o = asObj(p);
          if (!o) return truncateStr(p, 40);
          return `${String(o.ref ?? o.designator ?? "?")}(${truncateStr(o.value ?? o.name ?? "", 20)})`;
        }),
        ...(parts.length > 20 ? { parts_omitted: parts.length - 20 } : {}),
        netports_preview: netports.slice(0, 20).map((p) => {
          const o = asObj(p);
          return o ? `${String(o.name ?? o.net ?? "?")}:${String(o.direction ?? o.type ?? "")}` : truncateStr(p, 32);
        }),
        ...(texts.length > 0 && texts.length <= 12 ? { texts } : { texts_count: texts.length }),
      };
    }

    case "eda_component_pins": {
      const comps = asArr(parsed.components);
      return {
        ...base,
        component_count: comps.length,
        components_summary: comps.slice(0, 20).map((c) => {
          const o = asObj(c);
          if (!o) return truncateStr(c, 40);
          const pins = asArr(o.pins);
          return {
            ref: o.ref ?? o.designator,
            name: o.name ?? o.value,
            pin_count: pins.length,
          };
        }),
      };
    }

    case "eda_sch_place": {
      const symbols = asArr(parsed.symbols);
      const placed = asArr(parsed.placed);
      return {
        ...base,
        preview_only: parsed.preview_only,
        page: parsed.page,
        canvas: parsed.canvas,
        suggested_start: parsed.suggested_start,
        ...(symbols.length > 0
          ? {
              symbols_count: symbols.length,
              symbols_preview: symbols.slice(0, 15).map((s) => {
                const o = asObj(s);
                if (!o) return truncateStr(s, 40);
                const pins = asArr(o.pins);
                return `${String(o.ref ?? o.designator ?? "?")}(${truncateStr(o.name ?? o.value ?? "", 18)},pins:${pins.length})`;
              }),
            }
          : {}),
        ...(placed.length > 0 ? { placed_count: placed.length } : {}),
      };
    }

    case "eda_sch_audit": {
      const pages = asArr(parsed.pages);
      const elec = asObj(parsed.electrical);
      return {
        ...base,
        scope: parsed.scope,
        pages_audited: parsed.pages_audited,
        summary: parsed.summary,
        pages_summary: pages.slice(0, 12).map((p) => {
          const o = asObj(p);
          if (!o) return truncateStr(p, 60);
          const issues = asArr(o.issues ?? o.findings);
          return {
            page: o.page ?? o.name,
            issue_count: issues.length,
            top_issues: issues.slice(0, 5),
          };
        }),
        ...(elec
          ? {
              electrical_summary: {
                drc_errors: elec.drc_errors ?? elec.error_count,
                drc_warnings: elec.drc_warnings ?? elec.warning_count,
                blueprint_diffs: asArr(elec.blueprint_diffs).length || undefined,
              },
            }
          : {}),
      };
    }

    case "eda_sch_tidy": {
      return {
        ...base,
        dry_run: parsed.dry_run,
        sheet_overflow: parsed.sheet_overflow,
        page: parsed.page,
        summary: parsed.summary,
        moved_count: asArr(parsed.moved ?? parsed.changes).length || parsed.moved_count,
      };
    }

    case "eda_query": {
      const data = parsed.data;
      const arr = Array.isArray(data) ? data : null;
      const obj = asObj(data);
      return {
        ...base,
        method: parsed.method,
        data_type: arr ? "array" : obj ? "object" : typeof data,
        ...(arr ? { item_count: arr.length, sample: arr.slice(0, 3) } : {}),
        ...(obj ? { keys: Object.keys(obj).slice(0, 24) } : {}),
      };
    }

    case "search_parts":
    case "query_parts_catalog":
    case "search_parts_memory": {
      const items = asArr(parsed.results ?? parsed.parts ?? parsed.items ?? parsed.matches);
      return {
        ...base,
        mode: parsed.mode,
        query: parsed.query,
        total_found: parsed.total_found ?? parsed.total ?? items.length,
        top_results: items.slice(0, 6).map((item) => {
          const o = asObj(item);
          if (!o) return truncateStr(item, 80);
          return {
            lcsc: o.lcsc ?? o.lcsc_id ?? o.code,
            mpn: o.mpn ?? o.model ?? o.name,
            package: o.package ?? o.footprint,
            stock: o.stock,
            price: o.price ?? o.unit_price,
            ...(o.eda_uuid ? { eda_uuid: o.eda_uuid } : {}),
            ...(o.pitfall_warning ? { pitfall_warning: truncateStr(o.pitfall_warning, 100) } : {}),
          };
        }),
        ...(items.length > 6 ? { omitted_results: items.length - 6 } : {}),
      };
    }

    case "search_design_lessons": {
      const lessons = asArr(parsed.lessons);
      return {
        ...base,
        total: parsed.total ?? lessons.length,
        reranked: parsed.reranked,
        lessons_summary: lessons.slice(0, 8).map((l) => {
          const o = asObj(l);
          if (!o) return truncateStr(l, 80);
          return {
            id: o.id ?? o.slug,
            title: o.title,
            stage: o.stage,
            snippet: truncateStr(o.summary ?? o.content ?? "", 160),
          };
        }),
      };
    }

    case "web_search": {
      const items = asArr(parsed.results ?? parsed.items);
      return {
        ...base,
        query: parsed.query,
        provider: parsed.provider,
        result_count: items.length,
        results_preview: items.slice(0, 6).map((r) => {
          const o = asObj(r);
          if (!o) return truncateStr(r, 120);
          return {
            title: truncateStr(o.title, 80),
            url: o.url ?? o.link,
            snippet: truncateStr(o.snippet ?? o.content ?? o.description ?? "", 160),
          };
        }),
      };
    }

    case "subsession": {
      const data = asObj(parsed.data);
      const children = asArr(data?.children ?? data?.sessions ?? parsed.children);
      return {
        ...base,
        action: parsed.action ?? data?.action,
        task_id: parsed.task_id ?? data?.task_id,
        session_id: parsed.session_id ?? data?.session_id,
        status: parsed.status ?? data?.status,
        summary: truncateStr(parsed.summary ?? data?.summary ?? "", 400) || undefined,
        ...(children.length > 0
          ? {
              children_count: children.length,
              children_summary: children.slice(0, 12).map((c) => {
                const o = asObj(c);
                if (!o) return truncateStr(c, 80);
                return {
                  id: o.id ?? o.session_id,
                  role: o.role ?? o.agent_role,
                  task_id: o.task_id,
                  status: o.status,
                  target_page: o.target_page,
                };
              }),
            }
          : {}),
      };
    }

    // --- PCB static / cross-stage tools (preserve PcbChatToolCard.tsx contract fields!) ---
    case "eda_pcb_handoff_scan": {
      const pcb = asObj(parsed.pcb);
      const caps = asArr(pcb?.decoupling_candidates);
      const uncertainCaps = caps
        .filter((c) => asObj(c)?.needs_ownership_confirm === true)
        .map((c) => {
          const o = asObj(c)!;
          return {
            ref: o.ref,
            net: o.net,
            needs_ownership_confirm: true,
          };
        });
      return {
        ...base,
        detected_source: parsed.detected_source,
        workbench_url: parsed.workbench_url,
        summary: parsed.summary,
        pcb: pcb
          ? {
              total_parts: pcb.total_parts,
              total_nets: pcb.total_nets,
              decoupling_candidates_count: caps.length,
              decoupling_candidates: uncertainCaps,
            }
          : undefined,
      };
    }

    case "eda_pcb_topology_matrix": {
      const edges = asArr(parsed.coupling_edges);
      const powerTree = asArr(parsed.power_tree);
      const crossings = asArr(parsed.current_macro_crossings);
      return {
        ...base,
        summary: parsed.summary,
        coupling_edges_count: edges.length,
        coupling_edges_sample: edges.slice(0, 8),
        power_tree_count: powerTree.length,
        power_tree_sample: powerTree.slice(0, 8),
        current_macro_crossings_count: crossings.length,
        current_macro_crossings_sample: crossings.slice(0, 8),
      };
    }

    case "eda_pcb_load_module_digests": {
      const pairs = asArr(parsed.inter_module_pairs);
      return {
        ...base,
        summary: parsed.summary,
        digest_count: parsed.digest_count,
        missing_modules: parsed.missing_modules,
        blocked_exit_ports: parsed.blocked_exit_ports,
        inter_module_pairs_count: pairs.length,
        inter_module_pairs_sample: pairs.slice(0, 10),
      };
    }

    case "eda_pcb_floorplan_preview":
    case "eda_pcb_save_floorplan":
    case "eda_pcb_trunk_route_preview": {
      return {
        ...base,
        summary: parsed.summary,
        workbench_url: parsed.workbench_url,
        zone_count: parsed.zone_count,
        anchor_count: parsed.anchor_count,
        baseline_macro_crossings: parsed.baseline_macro_crossings,
        proposed_macro_crossings: parsed.proposed_macro_crossings,
        weighted_manhattan_mm: parsed.weighted_manhattan_mm,
        planned_count: parsed.planned_count,
        blocked_count: parsed.blocked_count,
        total_vias: parsed.total_vias,
        issues: asArr(parsed.issues).slice(0, 12),
      };
    }

    case "eda_pcb_full_audit": {
      const findings = asArr(parsed.findings);
      const blockersAndTopWarns = [
        ...findings.filter((f) => asObj(f)?.severity === "blocker"),
        ...findings.filter((f) => asObj(f)?.severity === "warn").slice(0, 6),
      ];
      return {
        ...base,
        verdict: parsed.verdict,
        counts: parsed.counts,
        summary: parsed.summary,
        dispatch_queue: parsed.dispatch_queue,
        findings: blockersAndTopWarns,
        findings_total: findings.length,
      };
    }

    default: {
      // Generic schema-aware summary: keep scalar metadata and summarize large arrays/objects
      const summary: Record<string, unknown> = { ...base };
      let budget = 1400;
      for (const [k, v] of Object.entries(parsed)) {
        if (k === "ok" || k === "error" || k === "warning" || k === "tip" || k === "_offloaded") continue;
        if (isPrimitive(v)) {
          const s = typeof v === "string" ? truncateStr(v, 220) : v;
          const sz = JSON.stringify(s).length + k.length + 4;
          if (sz <= budget) {
            summary[k] = s;
            budget -= sz;
          }
        } else if (Array.isArray(v)) {
          summary[`${k}_count`] = v.length;
        } else if (v && typeof v === "object") {
          const keys = Object.keys(v as Record<string, unknown>);
          const compact = JSON.stringify(v);
          if (compact.length <= 260 && compact.length <= budget) {
            summary[k] = v;
            budget -= compact.length;
          } else {
            summary[`${k}_keys`] = keys.slice(0, 12);
          }
        }
      }
      return summary;
    }
  }
}

/**
 * Attempt Track B write-time offloading for any oversized tool result text (JSON or plain text).
 * Returns replacement compact JSON string if offloaded, or null to keep original text untouched.
 */
export function maybeOffloadToolText(params: {
  cwd: string;
  sessionId?: string;
  toolName: string;
  text: string;
  isError?: boolean;
  thresholdBytes?: number;
}): { replacementText: string; receipt: OffloadReceipt } | null {
  if (SKIP_GENERIC_OFFLOAD_TOOLS.has(params.toolName)) return null;

  const threshold = params.thresholdBytes ?? resolveOffloadThresholdBytes();
  const trimmed = params.text.trim();
  if (!trimmed) return null;

  // Try parsing JSON first so we measure compact JSON bytes (avoid offloading payloads that are small once compacted)
  let parsedJson: unknown = undefined;
  let isJsonObj = false;
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      parsedJson = JSON.parse(trimmed);
      isJsonObj = parsedJson !== null && typeof parsedJson === "object" && !Array.isArray(parsedJson);
    } catch {
      parsedJson = undefined;
    }
  }

  // Already offloaded (e.g. by a tool itself)
  if (isJsonObj && "_offloaded" in (parsedJson as Record<string, unknown>)) {
    return null;
  }

  const effectiveText = parsedJson !== undefined ? compactJson(parsedJson) : params.text;
  const effectiveBytes = utf8Bytes(effectiveText);
  if (effectiveBytes <= threshold) {
    // Even if below threshold, if raw text had pretty-print JSON bloat (e.g. MCP JSON), caller can compact it;
    // here we only handle file offloading.
    return null;
  }

  // Avoid truncating short error traces; only offload huge errors (> 1.5x threshold)
  if (params.isError && effectiveBytes <= Math.floor(threshold * 1.5)) {
    return null;
  }

  const yamlData =
    parsedJson !== undefined
      ? parsedJson
      : {
          tool: params.toolName,
          content_type: "text",
          total_lines: params.text.split("\n").length,
          text: params.text,
        };

  const receipt = writeOffloadYaml({
    cwd: params.cwd,
    sessionId: params.sessionId,
    toolName: params.toolName,
    data: yamlData,
    originalBytes: effectiveBytes,
  });
  if (!receipt) return null;

  let replacementObj: Record<string, unknown>;
  if (isJsonObj) {
    replacementObj = buildOffloadedJsonSummary(
      params.toolName,
      parsedJson as Record<string, unknown>,
      receipt,
    );
  } else if (Array.isArray(parsedJson)) {
    replacementObj = {
      ok: !params.isError,
      _offloaded: receipt,
      item_count: parsedJson.length,
      sample: parsedJson.slice(0, 3),
    };
  } else {
    const lines = params.text.split("\n");
    replacementObj = {
      ok: !params.isError,
      _offloaded: receipt,
      total_lines: lines.length,
      head_preview: truncateStr(params.text, 1000),
      ...(params.text.length > 1400 ? { tail_preview: params.text.slice(-300) } : {}),
    };
  }

  const replacementText = compactJson(replacementObj);
  // Only offload if we genuinely achieve meaningful savings (>= 25% smaller than compact input)
  if (utf8Bytes(replacementText) >= effectiveBytes * 0.78) {
    return null;
  }

  return { replacementText, receipt };
}

/**
 * Prompt-Cache-friendly epoch/batch image pruning for `pi.on("context")`.
 *
 * Unlike a rolling sliding window (which rewrites an older message on EVERY new image turn
 * and busts the LLM KV prompt cache repeatedly), this uses a deterministic step watermark:
 *   pruneCount = total < keep + batch ? 0 : Math.floor((total - keep) / batch) * batch
 *
 * Example (keep=2, batch=4):
 * - 1..5 images: pruneCount = 0 (prefix immutable -> 100% cache hit)
 * - 6..9 images: pruneCount = 4 (folds 1..4 once, then 6..9 share identical prefix -> 100% cache hit)
 * - 10..13 images: pruneCount = 8 (folds 5..8 once, then 10..13 share identical prefix)
 */
export function pruneHistoricalImagesBatch<T>(
  messages: T[],
  opts: { keepRecent: number; batchSize?: number },
): T[] | null {
  if (!Array.isArray(messages) || messages.length === 0) return null;
  const keepRecent = Math.max(1, opts.keepRecent);
  const batchSize = Math.max(1, opts.batchSize ?? 4);

  const imageToolMsgIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i] as { role?: string; content?: unknown };
    if (m?.role !== "toolResult" || !Array.isArray(m.content)) continue;
    if (m.content.some((b: unknown) => (b as { type?: string })?.type === "image")) {
      imageToolMsgIndices.push(i);
    }
  }

  const total = imageToolMsgIndices.length;
  if (total < keepRecent + batchSize) return null;

  const pruneCount = Math.floor((total - keepRecent) / batchSize) * batchSize;
  if (pruneCount <= 0) return null;

  const pruneIndices = new Set(imageToolMsgIndices.slice(0, pruneCount));
  return messages.map((msg, idx) => {
    if (!pruneIndices.has(idx)) return msg;
    const m = msg as unknown as {
      role?: string;
      toolName?: string;
      content?: Array<{ type?: string; [k: string]: unknown }>;
      [k: string]: unknown;
    };
    if (!Array.isArray(m.content)) return msg;
    let replaced = 0;
    const nextContent = m.content.map((block) => {
      if (block?.type !== "image") return block;
      replaced++;
      return {
        type: "text",
        text: `[历史工具截图 #${replaced} 已按批次折叠以压缩上下文并保护 Prompt Cache；其摘要与本地路径已保留在同条消息中，如需重看请重新渲染或读取]`,
      };
    });
    return { ...m, content: nextContent } as unknown as T;
  });
}
