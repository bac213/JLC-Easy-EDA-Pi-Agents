import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Track B (generic write-time offload) default threshold.
 * 16384 keeps single-page fetches (web_search / PDF page reads, capped at 3500 chars ≈ 4–11KB)
 * inline so the agent does not pay an extra read() round for content it is about to read anyway,
 * while multi-page dumps (>= 16KB) still offload for on-demand section reads.
 * Track A per-tool thresholds (4096 / 5120 / 6144 / 8192 in schSlim & interactiveSlim) are unaffected.
 */
export const DEFAULT_OFFLOAD_THRESHOLD_BYTES = 16384;

const PROCESS_INSTANCE_ID = crypto.randomBytes(3).toString("hex");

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
  sections_total: number;
  sections_omitted?: number;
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

function canonicalizeForHash(value: unknown): unknown {
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(canonicalizeForHash);
  }
  const obj = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    const v = obj[key];
    if (v !== undefined) sorted[key] = canonicalizeForHash(v);
  }
  return sorted;
}

/**
 * Deterministic lossless SHA-256 fingerprint (16 hex chars) over canonicalized JSON data.
 * Used to separate change detection from lossy LLM display formatting.
 */
export function stableHash(value: unknown): string {
  const canonical = JSON.stringify(canonicalizeForHash(value)) ?? "undefined";
  return crypto.createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

const YAML_RESERVED_SCALARS = new Set([
  "true",
  "false",
  "yes",
  "no",
  "y",
  "n",
  "on",
  "off",
  "null",
  "~",
  ".nan",
  ".inf",
  "-.inf",
  "+.inf",
]);

const YAML_NUMERIC_LIKE_RE =
  /^[-+]?(?:0x[\da-fA-F_]+|0o[0-7_]+|0b[01_]+|\d[\d_]*(?:\.[\d_]*)?(?:[eE][-+]?\d+)?|\.\d[\d_]*(?:[eE][-+]?\d+)?)$/;

const YAML_CONTROL_OR_LINEBREAK_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;

function quoteYamlString(s: string): string {
  // JSON.stringify handles \x00-\x1f, quotes, backslashes; also escape C1 controls (\x7f-\x9f) and Unicode linebreaks
  return JSON.stringify(s).replace(/[\x7f-\x9f\u2028\u2029]/g, (ch) => {
    const hex = ch.charCodeAt(0).toString(16).padStart(4, "0");
    return `\\u${hex}`;
  });
}

function isPrimitive(v: unknown): v is string | number | boolean | null | undefined {
  return v === null || v === undefined || typeof v === "string" || typeof v === "number" || typeof v === "boolean";
}

/**
 * Strict allowlist check for YAML 1.2 plain (unquoted) scalar safety.
 * Defaults to double-quoting for anything remotely ambiguous so round-trip parsing is 100% lossless.
 */
function canUsePlainYamlScalar(s: string, inFlow: boolean): boolean {
  if (s.length === 0) return false;
  if (/^\s|\s$/.test(s)) return false;
  if (YAML_CONTROL_OR_LINEBREAK_RE.test(s)) return false;
  if (YAML_RESERVED_SCALARS.has(s.toLowerCase())) return false;
  if (YAML_NUMERIC_LIKE_RE.test(s)) return false;
  // Leading YAML indicator chars or document markers
  if (/^[-?:,\[\]{}#&*!|>'"%@`]/.test(s)) return false;
  if (s === "---" || s === "...") return false;
  // Disallow any `#` (comment risk after whitespace or in flow), `: ` / trailing `:`, quotes, escapes, flow/tag chars
  if (/[#"'\\&*!|>%@`\[\]{}]/.test(s)) return false;
  if (/:\s|:$/.test(s)) return false;
  // Inside flow arrays/objects, also disallow `,`, `:`, `?`
  if (inFlow && /[,:?]/.test(s)) return false;
  return true;
}

function formatYamlScalar(v: string | number | boolean | null | undefined, inFlow = false): string {
  if (v === null || v === undefined) return "null";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "null";
  return canUsePlainYamlScalar(v, inFlow) ? v : quoteYamlString(v);
}

function formatYamlKey(key: string): string {
  if (/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(key) && !YAML_RESERVED_SCALARS.has(key.toLowerCase())) {
    return key;
  }
  return quoteYamlString(key);
}

function sanitizeCommentToken(raw: string): string {
  return raw.replace(/[\r\n\u0085\u2028\u2029]+/g, "\\n");
}

function canUseBlockScalar(s: string): boolean {
  if (!s.includes("\n")) return false;
  // Preserve exact CRLF and control characters (including C1 \x7f-\x9f & Unicode linebreaks) via quoted scalar
  if (s.includes("\r")) return false;
  if (/[\x00-\x08\x0b-\x1f\x7f-\x9f\u2028\u2029]/.test(s)) return false;
  // Whitespace-only multiline strings ("  \n", "\n  \n", " \n\n") lose spaces in block scalars -> quote them!
  if (/^[ \t\n]+$/.test(s)) return false;
  return true;
}

function formatBlockScalarHeader(s: string): { header: string; rawLines: string[] } {
  let trailingNewlines = 0;
  for (let i = s.length - 1; i >= 0 && s[i] === "\n"; i--) {
    trailingNewlines += 1;
  }

  let chomp: string;
  let body: string;
  if (trailingNewlines === 0) {
    chomp = "|-";
    body = s;
  } else if (trailingNewlines === 1) {
    chomp = "|";
    body = s.slice(0, -1);
  } else {
    chomp = "|+";
    body = s.slice(0, -1);
  }

  const rawLines = body.split("\n");
  const firstNonEmpty = rawLines.find((l) => l.length > 0);
  const needsIndentIndicator = Boolean(firstNonEmpty && firstNonEmpty.startsWith(" "));
  return {
    header: needsIndentIndicator ? `${chomp}2` : chomp,
    rawLines,
  };
}

function canInlineFlowArray(arr: unknown[]): boolean {
  if (arr.length === 0) return true;
  if (arr.length > 10) return false;
  let est = 2;
  for (const item of arr) {
    if (isPrimitive(item)) {
      if (typeof item === "string" && (item.includes("\n") || item.includes("\r") || item.length > 36)) {
        return false;
      }
      est += formatYamlScalar(item, true).length + 2;
    } else if (
      Array.isArray(item) &&
      item.length <= 4 &&
      item.every((x) => typeof x === "number" || (typeof x === "string" && !x.includes("\n") && !x.includes("\r")))
    ) {
      est += item.reduce((acc, x) => acc + formatYamlScalar(x, true).length + 2, 2);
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
      return `[${item.map((x) => formatYamlScalar(x as string | number | boolean | null, true)).join(", ")}]`;
    }
    return formatYamlScalar(item as string | number | boolean | null, true);
  });
  return `[${parts.join(", ")}]`;
}

function emitYamlValue(val: unknown, indent: number, out: string[]): void {
  const pad = " ".repeat(indent);

  if (isPrimitive(val)) {
    if (typeof val === "string" && canUseBlockScalar(val)) {
      const { header, rawLines } = formatBlockScalarHeader(val);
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
        if (typeof item === "string" && canUseBlockScalar(item)) {
          const { header, rawLines } = formatBlockScalarHeader(item);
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
  // YAML 1.2 implicit mapping keys are limited to 1024 chars; use explicit `? key\n: value` for long keys
  if (fk.length > 900) {
    const valPad = " ".repeat(baseIndent);
    out.push(`${prefix}? ${fk}`);
    if (isPrimitive(val)) {
      if (typeof val === "string" && canUseBlockScalar(val)) {
        const { header, rawLines } = formatBlockScalarHeader(val);
        out.push(`${valPad}: ${header}`);
        const bodyPad = " ".repeat(baseIndent + 2);
        for (const line of rawLines) {
          out.push(line.length > 0 ? `${bodyPad}${line}` : "");
        }
      } else {
        out.push(`${valPad}: ${formatYamlScalar(val)}`);
      }
      return;
    }
    if (Array.isArray(val) && canInlineFlowArray(val)) {
      out.push(`${valPad}: ${formatInlineFlowArray(val)}`);
      return;
    }
    if (typeof val === "object" && val !== null && !Array.isArray(val)) {
      const entries = Object.entries(val as Record<string, unknown>).filter(([, v]) => v !== undefined);
      if (entries.length === 0) {
        out.push(`${valPad}: {}`);
        return;
      }
    }
    out.push(`${valPad}:`);
    emitYamlValue(val, baseIndent + 2, out);
    return;
  }

  if (isPrimitive(val)) {
    if (typeof val === "string" && canUseBlockScalar(val)) {
      const { header, rawLines } = formatBlockScalarHeader(val);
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
 * Deterministically serialize any JSON-compatible value into lossless YAML 1.2
 * with single-line sanitized header comments and exact 1-based line ranges for every top-level key.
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
    if (entries.length === 0) {
      bodyLines.push("{}");
    } else {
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

  const bigSections = rawSections.filter((s) => s.endIdx - s.startIdx >= 2 || (s.count !== undefined && s.count > 0));
  const listedSections = bigSections.length > 0 ? bigSections.slice(0, 20) : rawSections.slice(0, 12);
  const omittedInHeader = Math.max(0, rawSections.length - listedSections.length);

  const safeTool = sanitizeCommentToken(meta.toolName);
  const safeTime = sanitizeCommentToken(meta.generatedAt ?? new Date().toISOString());

  // Compute exact header lines first, then derive exact 1-based line offsets from headerLines.length
  const staticPrefixLines = [
    "# EDA-Pi-Agent Offloaded Tool Output (read-only snapshot)",
    `# tool: ${safeTool}`,
    `# generated_at: ${safeTime}`,
    `# original_bytes: ${meta.originalBytes}`,
    `# sections (${listedSections.length}/${rawSections.length} listed; use read(path, offset, limit)):`,
  ];
  const omittedLineCount = omittedInHeader > 0 ? 1 : 0;
  // +1 for blank separator line between header and body
  const headerLineCount = staticPrefixLines.length + listedSections.length + omittedLineCount + 1;

  const sections: OffloadSectionIndex[] = rawSections.map((s) => ({
    key: s.key,
    start_line: s.startIdx + headerLineCount + 1,
    end_line: s.endIdx + headerLineCount + 1,
    ...(s.count !== undefined ? { count: s.count } : {}),
  }));

  const sectionByKey = new Map(sections.map((s) => [s.key, s]));
  const headerLines = [
    ...staticPrefixLines,
    ...listedSections.map((s) => {
      const idx = sectionByKey.get(s.key)!;
      const safeKey = sanitizeCommentToken(formatYamlKey(idx.key));
      const countTag = idx.count !== undefined ? ` (${idx.count} items)` : "";
      return `#   ${safeKey}${countTag}: L${idx.start_line}-L${idx.end_line}`;
    }),
    ...(omittedInHeader > 0 ? [`#   ... (+${omittedInHeader} more top-level sections)`] : []),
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

const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

function sanitizeSegment(raw: string, fallback: string, maxLen = 40): string {
  // Replace dots too so ".", "..", trailing "." and Windows device names can never escape or fail
  let cleaned = raw.replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
  if (!cleaned) cleaned = fallback;
  if (cleaned.length > maxLen) cleaned = cleaned.slice(0, maxLen).replace(/_+$/, "") || fallback;
  if (WINDOWS_RESERVED_NAME_RE.test(cleaned)) {
    cleaned = `_${cleaned}`;
  }
  return cleaned;
}

function sanitizeSessionDir(rawSessionId?: string): string {
  const trimmed = (rawSessionId || "").trim();
  if (!trimmed) return "session";
  const prefix = sanitizeSegment(trimmed, "session", 16);
  // Append deterministic short hash so non-ASCII or long session IDs never collide
  const hash6 = crypto.createHash("sha256").update(trimmed).digest("hex").slice(0, 6);
  return `${prefix}-${hash6}`;
}

export interface PreparedOffloadYaml {
  absDir: string;
  absPath: string;
  offloadRoot: string;
  yaml: string;
  receipt: OffloadReceipt;
  commit: () => OffloadReceipt | null;
}

function buildSectionSummaryForReceipt(
  sections: OffloadSectionIndex[],
): { listed: OffloadSectionIndex[]; total: number; omitted?: number } {
  const big = sections.filter((s) => s.end_line - s.start_line >= 2 || (s.count !== undefined && s.count > 0));
  const listed = (big.length > 0 ? big : sections).slice(0, 12);
  const omitted = Math.max(0, sections.length - listed.length);
  return {
    listed,
    total: sections.length,
    ...(omitted > 0 ? { omitted } : {}),
  };
}

/**
 * Prepare YAML content and immutable target path in memory WITHOUT writing to disk yet.
 * Call `prepared.commit()` only after confirming offloading yields net savings so zero orphan files are created.
 */
export function prepareOffloadYaml(opts: OffloadWriteOptions): PreparedOffloadYaml | null {
  try {
    const cwd = (opts.cwd || "").trim();
    if (!cwd) return null;

    const sessionDir = sanitizeSessionDir(opts.sessionId);
    const toolSeg = sanitizeSegment(opts.toolName, "tool", 36);
    const tagSeg = opts.tag ? `-${sanitizeSegment(opts.tag, "", 20)}` : "";

    const serialized = serializeYamlWithSections(opts.data, {
      toolName: opts.toolName,
      originalBytes: opts.originalBytes,
    });
    const contentHash = crypto.createHash("sha256").update(serialized.yaml).digest("hex").slice(0, 6);

    offloadSeq += 1;
    const seqStr = String(offloadSeq).padStart(3, "0");
    const relDir = path.posix.join(".eda-agent", "offload", sessionDir);
    const baseName = `${seqStr}-${PROCESS_INSTANCE_ID}-${contentHash}-${toolSeg}${tagSeg}`;
    const fileName = `${baseName}.yaml`;
    const relPath = path.posix.join(relDir, fileName);

    const offloadRoot = path.resolve(cwd, ".eda-agent", "offload");
    const absDir = path.resolve(offloadRoot, sessionDir);
    const absPath = path.resolve(absDir, fileName);

    // Path containment guard: never write outside `<cwd>/.eda-agent/offload/`
    const rootWithSep = offloadRoot.endsWith(path.sep) ? offloadRoot : `${offloadRoot}${path.sep}`;
    if (!absPath.startsWith(rootWithSep)) {
      return null;
    }

    const secSummary = buildSectionSummaryForReceipt(serialized.sections);
    const makeReceipt = (finalRelPath: string): OffloadReceipt => ({
      path: finalRelPath,
      format: "yaml",
      original_bytes: opts.originalBytes,
      total_lines: serialized.totalLines,
      sections: secSummary.listed,
      sections_total: secSummary.total,
      ...(secSummary.omitted ? { sections_omitted: secSummary.omitted } : {}),
      read_hint: `用 read("${finalRelPath}", offset=<start_line>, limit=<行数>) 按需读取所需分节`,
    });

    const receipt = makeReceipt(relPath);

    const commit = (): OffloadReceipt | null => {
      try {
        fs.mkdirSync(absDir, { recursive: true });
        // Exclusive create (`wx`) so historical receipts are strictly immutable and never silently overwritten
        for (let attempt = 0; attempt < 4; attempt++) {
          const suffix = attempt === 0 ? "" : `-${crypto.randomBytes(2).toString("hex")}`;
          const candidateName = `${baseName}${suffix}.yaml`;
          const candidateAbs = path.resolve(absDir, candidateName);
          if (!candidateAbs.startsWith(rootWithSep)) return null;
          try {
            fs.writeFileSync(candidateAbs, serialized.yaml, { encoding: "utf8", flag: "wx" });
            return attempt === 0 ? receipt : makeReceipt(path.posix.join(relDir, candidateName));
          } catch (err) {
            const code = (err as NodeJS.ErrnoException)?.code;
            if (code === "EEXIST") continue;
            return null;
          }
        }
        return null;
      } catch {
        return null;
      }
    };

    return { absDir, absPath, offloadRoot, yaml: serialized.yaml, receipt, commit };
  } catch {
    return null;
  }
}

/**
 * Write a structured payload to `<cwd>/.eda-agent/offload/<sessionDir>/<seq>-<inst>-<hash>-<tool>[-<tag>].yaml`
 * using exclusive creation (`wx`) and return an immutable receipt.
 */
export function writeOffloadYaml(opts: OffloadWriteOptions): OffloadReceipt | null {
  const prepared = prepareOffloadYaml(opts);
  if (!prepared) return null;
  return prepared.commit();
}

export function resolveOffloadThresholdBytes(): number {
  const raw = process.env.EDA_OFFLOAD_THRESHOLD_BYTES?.trim();
  if (!raw || !/^\d+$/.test(raw)) return DEFAULT_OFFLOAD_THRESHOLD_BYTES;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1024) return DEFAULT_OFFLOAD_THRESHOLD_BYTES;
  return parsed;
}

/**
 * Resolve Track A size-triggered offload threshold.
 * Uses `toolDefaultBytes` unless the user explicitly configured `EDA_OFFLOAD_THRESHOLD_BYTES`,
 * in which case the explicit env value governs uniformly across Track A & Track B.
 */
export function resolveTrackAThresholdBytes(toolDefaultBytes: number): number {
  const raw = process.env.EDA_OFFLOAD_THRESHOLD_BYTES?.trim();
  if (!raw || !/^\d+$/.test(raw)) return toolDefaultBytes;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1024) return toolDefaultBytes;
  return parsed;
}

/**
 * Tools owned exclusively by Track A (or built-in file tools that must never be generically offloaded by Track B).
 * Prevents dual-layer summarization / clobbering of live coordinates and placement pins.
 */
export const SKIP_GENERIC_OFFLOAD_TOOLS = new Set<string>([
  "read",
  "edit",
  "write",
  // PCB Track A tools
  "eda_pcb_inspect_selection",
  "eda_pcb_trial_edit",
  "eda_pcb_voxel_map",
  "eda_pcb_voxel_plan",
  "eda_pcb_preview_copper",
  // SCH Track A tools
  "eda_schematic_summary",
  "eda_netlist_query",
  "eda_component_pins",
  "eda_drc_check",
  "eda_sch_audit",
  "eda_sch_place",
  // Workflow tools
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

function summarizeErrorField(errVal: unknown): unknown {
  if (typeof errVal === "string") return truncateStr(errVal, 400);
  const eo = asObj(errVal);
  if (!eo) return errVal !== undefined ? truncateStr(errVal, 300) : undefined;
  const slim: Record<string, unknown> = {};
  for (const k of ["code", "name", "message", "detail", "reason", "status"]) {
    if (eo[k] !== undefined) slim[k] = typeof eo[k] === "string" ? truncateStr(eo[k], 240) : eo[k];
  }
  return Object.keys(slim).length > 0 ? slim : truncateStr(JSON.stringify(eo), 320);
}

function compactIssueItem(item: unknown, maxSummaryLen: number): unknown {
  const o = asObj(item);
  if (!o) return truncateStr(item, maxSummaryLen);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) {
    if (v === undefined) continue;
    out[k] = typeof v === "string" && (k === "summary" || k === "detail" || k === "message")
      ? truncateStr(v, maxSummaryLen)
      : v;
  }
  return out;
}

function partitionSeverityIssues(items: unknown[], maxInlineWarns = 5, maxInlineBlockers = 20) {
  const blockers = items.filter((item) => asObj(item)?.severity === "blocker");
  const warns = items.filter((item) => asObj(item)?.severity !== "blocker");
  const shownBlockers = blockers.slice(0, maxInlineBlockers).map((b) => compactIssueItem(b, 300));
  const shownWarns = warns.slice(0, maxInlineWarns).map((w) => compactIssueItem(w, 160));
  const combined = [...shownBlockers, ...shownWarns];
  return {
    blocker_count: blockers.length,
    warning_count: warns.length,
    issues_total: items.length,
    issues: combined,
    ...(blockers.length > shownBlockers.length ? { blockers_omitted: blockers.length - shownBlockers.length } : {}),
    ...(items.length > combined.length ? { issues_omitted: items.length - combined.length } : {}),
  };
}

/**
 * Build a concise, valid JSON inline payload for an offloaded Track B static/oversized tool result.
 * Preserves critical error status, all blockers, and all fields needed by Pinion UI `PcbChatToolCard`.
 */
export function buildOffloadedJsonSummary(
  toolName: string,
  parsed: Record<string, unknown>,
  receipt: OffloadReceipt,
  isError = false,
): Record<string, unknown> {
  const okVal = isError ? false : (parsed.ok ?? true);
  const base: Record<string, unknown> = {
    ok: okVal,
    _offloaded: receipt,
  };
  // Keep the bounded board report in context even when a large patch is offloaded.
  if (["eda_pcb_tool_run", "eda_pcb_patch", "eda_pcb_block_pack"].includes(toolName) && asObj(parsed.routing_global)) {
    const rg = asObj(parsed.routing_global)!;
    const layout = asObj(rg.layout);
    const needsLayoutTrim =
      Boolean(layout) &&
      ((Array.isArray(layout?.gaps) && layout.gaps.length > 8) ||
        (Array.isArray(layout?.move_aside) && layout.move_aside.length > 8) ||
        (Array.isArray(layout?.move_trials) && layout.move_trials.length > 6) ||
        (Array.isArray(layout?.rotations) && layout.rotations.length > 6));
    base.routing_global = needsLayoutTrim && layout
      ? {
          ...rg,
          layout: {
            ...layout,
            ...(Array.isArray(layout.gaps) && layout.gaps.length > 8 ? { gaps: layout.gaps.slice(0, 8), gaps_count: layout.gaps.length } : {}),
            ...(Array.isArray(layout.move_aside) && layout.move_aside.length > 8 ? { move_aside: layout.move_aside.slice(0, 8), move_aside_count: layout.move_aside.length } : {}),
            ...(Array.isArray(layout.move_trials) && layout.move_trials.length > 6 ? { move_trials: layout.move_trials.slice(0, 6), move_trials_count: layout.move_trials.length } : {}),
            ...(Array.isArray(layout.rotations) && layout.rotations.length > 6 ? { rotations: layout.rotations.slice(0, 6), rotations_count: layout.rotations.length } : {}),
          },
        }
      : rg;
  }
  const pack = asObj(parsed.pack_connectivity);
  const physical = asObj(parsed.physical_plan);
  if (physical && (toolName === "eda_pcb_block_build" || toolName === "eda_pcb_block_pack")) {
    const cov = asObj(physical.coverage);
    const termRev = asObj(cov?.terminal_review);
    const ordersArr = asArr(physical.orders);
    const assignObj = asObj(physical.assignments);
    base.physical_plan = {
      phase: physical.phase, plan_revision: physical.plan_revision, eligible: physical.eligible,
      plan_id: physical.plan_id, before: physical.before, tried: physical.tried,
      openings: asArr(physical.openings).slice(0, 12),
      ...(cov ? {
        coverage: {
          ok: cov.ok,
          missing_count: asArr(cov.missing).length, missing: asArr(cov.missing).slice(0, 8),
          extra_count: asArr(cov.extra).length, extra: asArr(cov.extra).slice(0, 8),
          mismatches_count: asArr(cov.mismatches).length, mismatches: asArr(cov.mismatches).slice(0, 6),
          decoupling_conflicts: asArr(cov.decoupling_conflicts).slice(0, 8),
          ...(termRev ? {
            terminal_review: {
              unmatched_count: asArr(termRev.unmatched).length, unmatched: asArr(termRev.unmatched).slice(0, 8),
              unaccounted_pcb_count: asArr(termRev.unaccounted_pcb).length, unaccounted_pcb: asArr(termRev.unaccounted_pcb).slice(0, 8),
              aliases_count: asArr(termRev.aliases).length, aliases: asArr(termRev.aliases).slice(0, 6),
            },
          } : {}),
        },
      } : {}),
      ...(ordersArr.length > 0 ? {
        orders_count: ordersArr.length,
        orders: ordersArr.slice(0, 10).map((o) => {
          const item = asObj(o) ?? {};
          return {
            block_id: item.block_id ?? item.blockId,
            ref_count: asArr(item.refs).length,
            opening: item.opening,
          };
        }),
      } : {}),
      ...(assignObj ? { assignments_blocks: Object.keys(assignObj).slice(0, 16) } : {}),
      candidates: asArr(physical.candidates).slice(0, 3).map((c) => {
        const item = asObj(c) ?? {};
        return {
          ...(item.id !== undefined ? { id: item.id } : {}),
          ...(item.candidate_id !== undefined ? { candidate_id: item.candidate_id } : {}),
          ...(item.from !== undefined ? { from: item.from, to: item.to } : {}),
          ...(item.label !== undefined ? { label: item.label } : {}),
          ...(item.remote_connections !== undefined ? { remote_connections: item.remote_connections } : {}),
          ...(item.cross_signals !== undefined ? { cross_signals: item.cross_signals } : {}),
          ...(item.signals_before !== undefined ? { signals_before: item.signals_before, signals_after: item.signals_after } : {}),
          ...(Array.isArray(item.changed) ? { changed: item.changed.slice(0, 6) } : {}),
        };
      }),
      changed: physical.changed, pending: physical.pending,
      required_nets_count: asArr(physical.required_nets).length,
      detail: "完整位号、接口、约束缺口和工单请读取 _offloaded 文件。",
    };
  }
  if (toolName === "eda_pcb_block_build") {
    const blk = asObj(parsed.block);
    if (blk) {
      const deliv = asObj(blk.delivery);
      base.block = {
        block_id: blk.block_id ?? blk.blockId,
        ref_count: blk.ref_count ?? asArr(blk.refs).length,
        active_variant_id: blk.active_variant_id ?? blk.activeVariantId,
        ...(deliv ? {
          delivery: {
            variant_id: deliv.variant_id,
            local_groups_count: asArr(deliv.local_groups).length,
            open_local_count: asArr(deliv.open_local).length,
            open_local: asArr(deliv.open_local).slice(0, 10),
            unverified_count: asArr(deliv.unverified).length,
            unverified: asArr(deliv.unverified).slice(0, 8),
            exits_count: asArr(deliv.exits).length,
            exits: asArr(deliv.exits).slice(0, 10),
          },
        } : {}),
      };
    }
    if (Array.isArray(parsed.blocks)) {
      base.blocks_count = parsed.blocks.length;
      base.blocks = parsed.blocks.slice(0, 12).map((b) => {
        const item = asObj(b) ?? {};
        const deliv = asObj(item.delivery);
        return {
          block_id: item.block_id ?? item.blockId,
          ref_count: item.ref_count ?? asArr(item.refs).length,
          ...(deliv ? {
            delivery: {
              ...(deliv.stage ? { stage: deliv.stage } : {}),
              local_groups_count: asArr(deliv.local_groups).length,
              open_local_count: asArr(deliv.open_local).length,
              unverified_count: asArr(deliv.unverified).length,
              exits_count: asArr(deliv.exits).length,
              ...(deliv.metrics ? { metrics: deliv.metrics } : {}),
              ...(Array.isArray(deliv.deferred_branches) ? { deferred_branches_count: deliv.deferred_branches.length } : {}),
              ...(deliv.exit_channel_audit ? { exit_channel_audit: deliv.exit_channel_audit } : {}),
              ...(Array.isArray(deliv.outlier_refs) && deliv.outlier_refs.length ? { outlier_refs: deliv.outlier_refs.slice(0, 6) } : {}),
            },
          } : {}),
        };
      });
    }
  }
  if (pack && (toolName === "eda_pcb_block_pack" || toolName === "eda_pcb_patch")) {
    base.pack_connectivity = {
      status: pack.status, virtual: pack.virtual, stale: pack.stale, scope: pack.scope,
      before: pack.before, after: pack.after,
      required_groups: pack.required_groups, required_connections: pack.required_connections,
      retained_connections: pack.retained_connections, live_groups: pack.live_groups,
      preserved_live_groups: pack.preserved_live_groups,
      failed_count: asArr(pack.failed_nets).length, failed_nets: asArr(pack.failed_nets).slice(0, 16),
      dropped_count: asArr(pack.dropped).length, dropped: asArr(pack.dropped).slice(0, 3),
      issues: asArr(pack.issues).slice(0, 3).map(item => {
        const issue = asObj(item) ?? {};
        return { net: issue.net, source: issue.source, blocks: asArr(issue.blocks).slice(0, 4),
          missing: asArr(issue.missing).slice(0, 6), ambiguous: asArr(issue.ambiguous).slice(0, 6),
          islands: asArr(issue.islands).slice(0, 4).map(group => asArr(group).slice(0, 6)) };
      }),
      shorts: pack.shorts, sealed: pack.sealed, protected_hits: pack.protected_hits,
      warnings: pack.warnings, conflicts: asArr(pack.conflicts).slice(0, 2), followup: pack.followup,
    };
  }
  if (toolName === "eda_pcb_block_pack") {
    const diagnostics = asObj(parsed.diagnostics);
    const joint = asObj(diagnostics?.joint_escape);
    const control = asObj(diagnostics?.routing_control);
    const macro = asObj(parsed.macro_prior);
    const decision = asObj(macro?.decision);
    if (macro) base.macro_prior = {
      used: macro.used, selected: macro.selected, status: macro.status,
      styleChosen: macro.styleChosen, model: macro.model, failure: macro.failure,
      ...(decision ? {
        decision: {
          mode: decision.mode, selected: decision.selected, eligible: decision.eligible,
          reason: decision.reason, budget_ms: decision.budget_ms,
          candidates: asArr(decision.candidates).slice(0, 4).map((c) => {
            const item = asObj(c) ?? {};
            const ch = asObj(item.channels);
            return {
              candidate: item.candidate, style: item.style, eligible: item.eligible,
              boundary: item.boundary, collisions: item.collisions,
              rejection: asArr(item.rejection).slice(0, 6),
              ...(ch ? { channels_worst: ch.worst } : {}),
              trial: item.trial,
            };
          }),
        },
      } : {}),
    };
    const compactBudget=(value:unknown)=>{
      const b=asObj(value);
      return b?{...b,batches:asArr(b.batches).slice(0,4),batch_count:asArr(b.batches).length,
        deferred:asArr(b.deferred).slice(0,8),deferred_count:asArr(b.deferred).length}:undefined;
    };
    const shortPowerReturn = (value: unknown) => {
      const pr = asObj(value);
      if (!pr) return undefined;
      const p = asObj(pr.power);
      const r = asObj(pr.gnd_return);
      return {
        ...(p ? {
          power: {
            status: p.status,
            rails_requested_count: asArr(p.rails_requested).length,
            rails_verified: asArr(p.rails_verified).slice(0, 8),
            open_rails: asArr(p.open_rails).slice(0, 8),
            open_connections: p.open_connections,
            ...(p.trunk_verified_rails !== undefined ? { trunk_verified_rails: asArr(p.trunk_verified_rails).slice(0, 8) } : {}),
            ...(p.trunk_open_connections !== undefined ? { trunk_open_connections: p.trunk_open_connections } : {}),
            ...(p.full_verified_rails !== undefined ? { full_verified_rails: asArr(p.full_verified_rails).slice(0, 8) } : {}),
            ...(p.full_open_connections !== undefined ? { full_open_connections: p.full_open_connections } : {}),
            ...(asArr(p.unverified_rails).length ? { unverified_rails: asArr(p.unverified_rails).slice(0, 6) } : {}),
            sealed_power_pads: asArr(p.sealed_power_pads).slice(0, 6),
            added_segments: p.added_segments,
            added_vias: p.added_vias,
            timed_out: p.timed_out,
          },
        } : {}),
        ...(r ? {
          gnd_return: {
            mode: r.mode,
            status: r.status,
            ...(r.evidence_level ? { evidence_level: r.evidence_level } : {}),
            gnd_net: r.gnd_net,
            gnd_islands: r.gnd_islands,
            disconnected_modules: asArr(r.disconnected_modules).slice(0, 8),
            missing_return_via_pockets: asArr(r.missing_return_via_pockets).slice(0, 6),
            isolated_gnd_pads: asArr(r.isolated_gnd_pads).slice(0, 6),
            plane_slot_cuts: r.plane_slot_cuts,
            ...(r.persisted_segments !== undefined ? { persisted_segments: r.persisted_segments, persisted_vias: r.persisted_vias } : {}),
          },
        } : {}),
        hard_errors: asArr(pr.hard_errors).slice(0, 4),
        elapsed_ms: pr.elapsed_ms,
      };
    };
    const shortTrial=(value:unknown)=>{
      const t=asObj(value);
      return t ? {
        ...t,
        nets:asArr(t.nets).slice(0,12),
        unverified:asArr(t.unverified).slice(0,8),
        blockers:asArr(t.blockers).slice(0,6),
        ...(t.power_return ? { power_return: shortPowerReturn(t.power_return) } : {}),
      } : undefined;
    };
    const icAudit = asObj(diagnostics?.ic_street_audit);
    const ifaceTrial = asObj(diagnostics?.interface_trial);
    const powerRet = shortPowerReturn(diagnostics?.power_return);
    base.diagnostics = {
      ...(diagnostics?.collisions !== undefined ? { collisions_count: asArr(diagnostics.collisions).length, collisions: asArr(diagnostics.collisions).slice(0, 8) } : {}),
      ...(diagnostics?.board_violations !== undefined ? { board_violations_count: asArr(diagnostics.board_violations).length, board_violations: asArr(diagnostics.board_violations).slice(0, 8) } : {}),
      ...(diagnostics?.side_utilization !== undefined ? { side_utilization: diagnostics.side_utilization } : {}),
      ...(diagnostics?.displacements !== undefined ? { displacements_count: asArr(diagnostics.displacements).length, displacements: asArr(diagnostics.displacements).slice(0, 12) } : {}),
      ...(diagnostics?.inherited_copper_dropped !== undefined ? { inherited_copper_dropped_count: asArr(diagnostics.inherited_copper_dropped).length, inherited_copper_dropped: asArr(diagnostics.inherited_copper_dropped).slice(0, 8) } : {}),
      ...(diagnostics?.auto_nudged_blocks !== undefined ? { auto_nudged_blocks: asArr(diagnostics.auto_nudged_blocks).slice(0, 8) } : {}),
      ...(diagnostics?.allocated_streets !== undefined ? { allocated_streets: asArr(diagnostics.allocated_streets).slice(0, 10) } : {}),
      copper_budget:compactBudget(diagnostics?.copper_budget),
      ...(powerRet ? { power_return: powerRet } : {}),
      ...(control?{routing_control:{
        ...control,
        history:undefined,
        current:shortTrial(control.current),
        best:shortTrial(control.best),
        ...(control.outline_comparison ? { outline_comparison: control.outline_comparison } : {}),
        ...(control.intra_block_plan ? { intra_block_plan: control.intra_block_plan } : {}),
        ...(Array.isArray(control.delivery_batches) ? { delivery_batches: control.delivery_batches.slice(0, 6) } : {}),
      }}:{}),
      ...(joint ? {joint_escape:{
        status:joint.status,checkpoint_id:joint.checkpoint_id,reused:joint.reused,
        inheritance:compactBudget(joint.inheritance),search_budget:joint.search_budget,
        requested_count:asArr(joint.requested).length,verified_count:asArr(joint.verified).length,
        retained_connections:joint.retained_connections,added_segments:joint.added_segments,added_vias:joint.added_vias,
        seams_count:asArr(joint.seams).length,seams:asArr(joint.seams).slice(0,8),
        unfinished_count:asArr(joint.unfinished).length,unfinished:asArr(joint.unfinished).slice(0,12),
        deferred_by_limit_count:asArr(joint.deferred_by_limit).length,
        deferred_by_limit:asArr(joint.deferred_by_limit).slice(0,12),
        unverified_count:asArr(joint.unverified).length,unverified:asArr(joint.unverified).slice(0,6),
        sealed:asArr(joint.sealed).slice(0,6),rejected:asArr(joint.rejected).slice(0,6),
        windows:asArr(joint.windows).slice(0,6),timed_out:asArr(joint.attempts).some(a=>asObj(a)?.timeout===true),
      }} : {}),
      ...(diagnostics?.rotation_candidates !== undefined ? { rotation_candidates: asArr(diagnostics.rotation_candidates).slice(0, 6) } : {}),
      ...(ifaceTrial ? { interface_trial: { status: ifaceTrial.status, routed: ifaceTrial.routed, unresolved_count: asArr(ifaceTrial.unresolved).length, unresolved: asArr(ifaceTrial.unresolved).slice(0, 8), reason: ifaceTrial.reason } } : {}),
      ...(icAudit ? { ic_street_audit: { shouldRelaxLayout: icAudit.shouldRelaxLayout, tightStreetCount: icAudit.tightStreetCount, passivesBlockingStreetCount: icAudit.passivesBlockingStreetCount, boardAreaUsagePct: icAudit.boardAreaUsagePct, warning: icAudit.warning } } : {}),
    };
  }
  if (parsed.error !== undefined && parsed.error !== null && parsed.error !== "") {
    base.error = summarizeErrorField(parsed.error);
  }
  if (parsed.errors !== undefined && Array.isArray(parsed.errors) && parsed.errors.length > 0) {
    base.errors_count = parsed.errors.length;
    base.errors_sample = parsed.errors.slice(0, 5);
  }
  if (typeof parsed.warning === "string" && parsed.warning) base.warning = parsed.warning;
  if (typeof parsed.tip === "string" && parsed.tip) base.tip = truncateStr(parsed.tip, 220);

  // Truncate detail rows only. The generic object preview drops nets after key 12.
  if ((toolName === "eda_pcb_patch" && (parsed.action === "ratlines" || parsed.action === "detailed_drc")) ||
      (toolName === "eda_pcb_tool_run" && parsed.tool_id === "cli.drc_ratlines_read")) {
    const drc = asObj(parsed.drcSummary);
    return {
      ...base,
      action: parsed.action,
      tool_id: parsed.tool_id,
      complete: parsed.complete,
      unroutedCount: parsed.unroutedCount,
      byNet: parsed.byNet,
      zeroLengthCount: parsed.zeroLengthCount,
      zeroLengthByNet: parsed.zeroLengthByNet,
      ...(typeof parsed.unroutedCount === "number" ? { truncated: parsed.unroutedCount > 0 } : {}),
      ...(drc ? { drcSummary: { ...drc, groups: undefined } } : {}),
      ...(parsed.action === "detailed_drc" ? {
        api: parsed.api, state: parsed.state, passed: parsed.passed, failedItems: parsed.failedItems,
        totalCount: parsed.totalCount, errorCount: parsed.errorCount, warningCount: parsed.warningCount,
        byType: parsed.byType, nonEmptyGroupCount: parsed.nonEmptyGroupCount,
        violationsTruncated: Number(parsed.totalCount) > 0,
      } : {}),
    };
  }

  switch (toolName) {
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
      const radar = asArr(parsed.related_radar);
      return {
        ...base,
        mode: parsed.mode,
        query: parsed.query,
        total_found: parsed.total_found ?? parsed.total ?? items.length,
        top_results: items.slice(0, 6).map((item) => {
          const o = asObj(item);
          if (!o) return truncateStr(item, 80);
          const pitfallWarnings = asArr(o.pitfall_warnings);
          const datasheetFacts = asArr(o.datasheet_facts);
          return {
            lcsc: o.lcsc ?? o.lcsc_id ?? o.code,
            mpn: o.mpn ?? o.model ?? o.name,
            package: o.package ?? o.footprint,
            stock: o.stock,
            price: o.price ?? o.unit_price,
            ...(o.eda_device_uuid ? { eda_device_uuid: o.eda_device_uuid } : {}),
            ...(o.eda_uuid ? { eda_uuid: o.eda_uuid } : {}),
            ...(o.pitfall_warning ? { pitfall_warning: truncateStr(o.pitfall_warning, 120) } : {}),
            ...(pitfallWarnings.length > 0
              ? { pitfall_warnings: pitfallWarnings.slice(0, 3).map((w) => truncateStr(w, 120)) }
              : {}),
            ...(datasheetFacts.length > 0 ? { datasheet_facts_count: datasheetFacts.length } : {}),
          };
        }),
        ...(items.length > 6 ? { omitted_results: items.length - 6 } : {}),
        ...(radar.length > 0 ? { related_radar_count: radar.length, related_radar_top: radar.slice(0, 3) } : {}),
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
      const children = asArr(
        parsed.subsessions ?? data?.subsessions ?? data?.children ?? data?.sessions ?? parsed.children,
      );
      const planTasks = asArr(parsed.plan_tasks ?? data?.plan_tasks);
      const concurrency = parsed.concurrency ?? data?.concurrency;
      const noteText = parsed.note ?? data?.note ?? parsed.summary ?? data?.summary;
      const hintText = parsed.hint ?? data?.hint;
      return {
        ...base,
        action: parsed.action ?? data?.action,
        task_id: parsed.task_id ?? data?.task_id,
        session_id: parsed.session_id ?? data?.session_id,
        role: parsed.role ?? data?.role,
        ...(parsed.handed_off !== undefined ? { handed_off: parsed.handed_off } : {}),
        ...(parsed.reused_existing !== undefined ? { reused_existing: parsed.reused_existing } : {}),
        status: parsed.status ?? data?.status,
        ...(concurrency ? { concurrency } : {}),
        ...(noteText ? { note: truncateStr(noteText, 400) } : {}),
        ...(hintText ? { hint: truncateStr(hintText, 300) } : {}),
        ...(planTasks.length > 0
          ? {
              plan_tasks_count: planTasks.length,
              plan_tasks: planTasks.slice(0, 16),
            }
          : {}),
        ...(children.length > 0
          ? {
              children_count: children.length,
              subsessions: children.slice(0, 16).map((c) => {
                const o = asObj(c);
                if (!o) return truncateStr(c, 80);
                return {
                  id: o.id ?? o.session_id,
                  name: o.name,
                  role: o.role ?? o.agent_role,
                  task_id: o.task_id,
                  module_id: o.module_id,
                  dispatch_epoch: o.dispatch_epoch,
                  process_state: o.process_state ?? o.status,
                  plan_status: o.plan_status,
                  waiting_for_user_dialog: o.waiting_for_user_dialog,
                  target_page: o.target_page,
                };
              }),
            }
          : {}),
      };
    }

    case "eda_pcb_overview": {
      const ab = asObj(parsed.active_board);
      return {
        ...base,
        connected: parsed.connected,
        pcb_sessions_count: asArr(parsed.pcb_sessions).length,
        ...(parsed.workbench_url ? { workbench_url: parsed.workbench_url } : {}),
        ...(parsed.notice ? { notice: parsed.notice } : {}),
        ...(ab
          ? {
              active_board: {
                session: ab.session,
                title: ab.title,
                pcb_id: ab.pcb_id,
                pcb_uuid: ab.pcb_uuid,
                project_uuid: ab.project_uuid,
                has_board_outline: ab.has_board_outline,
                outline_status: ab.outline_status,
                board_outline_kind: ab.board_outline_kind,
                board_mm: ab.board_mm,
                part_count: ab.part_count,
                active_part_count: ab.active_part_count,
                dnp_part_count: ab.dnp_part_count,
                total_footprint_area_mm2: ab.total_footprint_area_mm2,
                max_part_span_mm: ab.max_part_span_mm,
                recommended_board_sizes_mm: ab.recommended_board_sizes_mm,
                selected_count: asArr(ab.selected_refs).length,
                selected_refs: asArr(ab.selected_refs).slice(0, 16),
              },
            }
          : {}),
      };
    }

    case "eda_pcb_set_board_outline": {
      return {
        ...base,
        shape: parsed.shape,
        boardOutlineKind: parsed.boardOutlineKind,
        cornerMm: parsed.cornerMm,
        replacedCount: parsed.replacedCount,
        board_mm: parsed.board_mm,
        polygonVertices: parsed.polygonVertices,
        voidObstaclesCount: parsed.voidObstaclesCount,
        partCount: parsed.partCount,
        ...(parsed.code ? { code: parsed.code } : {}),
        ...(parsed.existingCount !== undefined ? { existingCount: parsed.existingCount } : {}),
      };
    }

    // --- PCB static / cross-stage tools (preserve PcbChatToolCard.tsx & GNN prior contracts!) ---
    case "eda_pcb_constraints": {
      const c = asObj(parsed.constraints);
      const locked = asArr(c?.locked_refs);
      const asm = asArr(c?.assembly_clearances);
      const exits = asArr(c?.protected_exits);
      const prio = asArr(c?.priority_targets);
      return {
        ...base,
        summary: parsed.summary,
        constraints: c
          ? {
              locked_refs_count: locked.length,
              locked_refs: locked.slice(0, 20),
              assembly_clearances_count: asm.length,
              protected_exits_count: exits.length,
              priority_targets_count: prio.length,
            }
          : undefined,
      };
    }

    case "eda_pcb_handoff_scan": {
      const pcb = asObj(parsed.pcb);
      const caps = asArr(pcb?.decoupling_candidates);
      const uncertainCaps = caps
        .filter((c) => asObj(c)?.needs_ownership_confirm === true)
        .map((c) => {
          const o = asObj(c)!;
          return {
            ref: o.ref,
            power_net: o.power_net ?? o.net,
            ...(o.return_net ? { return_net: o.return_net } : {}),
            ...(Array.isArray(o.shared_ics_on_rail) ? { shared_ics_on_rail: o.shared_ics_on_rail.slice(0, 6) } : {}),
            needs_ownership_confirm: true,
            ...(o.gnn_role !== undefined ? { gnn_role: o.gnn_role } : {}),
            ...(Array.isArray(o.gnn_top_owners) ? { gnn_top_owners: o.gnn_top_owners.slice(0, 2) } : {}),
            ...(o.gnn_schematic_used !== undefined ? { gnn_schematic_used: o.gnn_schematic_used } : {}),
          };
        });
      return {
        ...base,
        detected_source: parsed.detected_source,
        ...(parsed.has_existing_brief !== undefined ? { has_existing_brief: parsed.has_existing_brief } : {}),
        ...(parsed.pcb_note ? { pcb_note: parsed.pcb_note } : {}),
        ...(parsed.diff_vs_contract ? { diff_vs_contract: parsed.diff_vs_contract } : {}),
        ...(parsed.summary ? { summary: parsed.summary } : {}),
        ...(parsed.gnn_schematic_used !== undefined ? { gnn_schematic_used: parsed.gnn_schematic_used } : {}),
        pcb: pcb
          ? {
              total_parts: pcb.total_parts,
              total_nets: pcb.total_nets,
              ...(pcb.gnn_schematic_used !== undefined ? { gnn_schematic_used: pcb.gnn_schematic_used } : {}),
              decoupling_candidates_count: caps.length,
              decoupling_candidates: uncertainCaps,
              ...(Array.isArray(pcb.missing_decoupling_ics)
                ? { missing_decoupling_ics: pcb.missing_decoupling_ics.slice(0, 12) }
                : {}),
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

    case "eda_pcb_floorplan_draft": {
      const workOrders = asArr(parsed.workOrders);
      const macroAdvice = asObj(parsed.macroAdvice);
      const partitionReport = asObj(parsed.partitionReport);
      const briefReconcile = asObj(parsed.briefReconcile);
      const floorplanQuality = asObj(parsed.floorplanQuality);
      const budgets = asArr(partitionReport?.moduleBudgets);
      const budgetByMod = new Map<string, Record<string, unknown>>();
      for (const b of budgets) {
        const bo = asObj(b);
        if (bo && typeof bo.moduleId === "string") budgetByMod.set(bo.moduleId, bo);
      }
      const suggestedFp = asObj(parsed.suggestedFloorplan);
      const fpAnchors = asArr(suggestedFp?.anchors);
      const modulesCompact = workOrders.slice(0, 12).map((wo) => {
        const w = asObj(wo) ?? {};
        const modId = String(w.moduleId ?? "");
        const rb = asObj(w.regionBox);
        const bud = budgetByMod.get(modId);
        const modAnchors = fpAnchors
          .map((a) => asObj(a))
          .filter((a) => a && a.module_id === modId)
          .slice(0, 4)
          .map((a) => `${String(a!.ref)}@(${a!.x_mm},${a!.y_mm},${a!.rotation_deg ?? 0}°)`);
        return {
          moduleId: modId,
          name: w.name,
          archetype: w.archetype,
          refsCount: asArr(w.refs).length,
          dnpCount: asArr(w.dnpRefs).length,
          regionBox: rb,
          ...(bud ? { utilizationRatio: bud.utilizationRatio, fitsAreaBudget: bud.fitsAreaBudget } : {}),
          ...(modAnchors.length > 0 ? { topAnchors: modAnchors } : {}),
        };
      });
      const issuesRaw = asArr(parsed.feasibilityIssues);
      const partIssues = asArr(partitionReport?.issues);
      return {
        ...base,
        usedMacroNeural: parsed.usedMacroNeural,
        usedSchematicPriors: parsed.usedSchematicPriors,
        advisorStatus: parsed.advisorStatus,
        ...(parsed.advisorReason ? { advisorReason: parsed.advisorReason } : {}),
        feasible: parsed.feasible,
        lockable: parsed.lockable,
        baselineStatus: parsed.baselineStatus,
        ...(parsed.locked !== undefined ? { locked: parsed.locked } : {}),
        ...(parsed.verifiedWorkOrdersHash ? { verifiedWorkOrdersHash: parsed.verifiedWorkOrdersHash } : {}),
        ...(parsed.partitionKey ? { partitionKey: parsed.partitionKey } : {}),
        ...(parsed.savedFloorplan ? { savedFloorplan: parsed.savedFloorplan } : {}),
        ...(macroAdvice?.metrics ? { metrics: macroAdvice.metrics } : {}),
        ...(floorplanQuality
          ? {
              floorplanQuality: {
                valid: floorplanQuality.valid,
                proposed_macro_crossings: floorplanQuality.proposed_macro_crossings,
                weighted_manhattan_mm: floorplanQuality.weighted_manhattan_mm,
                issues_count: asArr(floorplanQuality.issues).length,
                ...(asArr(floorplanQuality.issues).length > 0
                  ? { issues: asArr(floorplanQuality.issues).slice(0, 6) }
                  : {}),
              },
            }
          : {}),
        ...(parsed.saveFloorplanError ? { saveFloorplanError: parsed.saveFloorplanError } : {}),
        ...(parsed.asciiMap ? { asciiMap: parsed.asciiMap } : {}),
        modules: modulesCompact,
        ...(workOrders.length > modulesCompact.length ? { modules_omitted: workOrders.length - modulesCompact.length } : {}),
        ...(issuesRaw.length > 0 ? { feasibilityIssues: issuesRaw.slice(0, 8) } : {}),
        ...(partIssues.length > 0 ? { partitionIssues: partIssues.slice(0, 6) } : {}),
        ...(briefReconcile
          ? {
              briefReconcileSummary: {
                readyForFloorplan: briefReconcile.readyForFloorplan,
                status: briefReconcile.status,
                blockerCount: briefReconcile.blockerCount,
                warningCount: briefReconcile.warningCount,
              },
            }
          : {}),
        ...(Array.isArray(parsed.warnings) && parsed.warnings.length > 0 ? { warnings: parsed.warnings.slice(0, 6) } : {}),
        tip:
          parsed.lockable === true
            ? "草案可锁单！确认与用户讨论满意后，推荐直接调用 eda_pcb_floorplan_draft({ save_floorplan: true, lock: true, ...同参数 }) 一次完成落盘与锁单（或依次调 eda_pcb_save_floorplan({ use_latest_draft: true }) + eda_pcb_gate({ action:'lock_floorplan', use_latest_draft: true })）；如需调整某接口/模块方位，传 edgePreferences（如 { J1:'W', J2:'S' }）重跑草案。"
            : "若需调整方位可传 edgePreferences 重跑；详细 workOrders 与 suggestedFloorplan 已写入 _offloaded 文件。",
      };
    }

    case "eda_pcb_floorplan_preview":
    case "eda_pcb_save_floorplan":
    case "eda_pcb_trunk_route_preview": {
      const issuesRaw = asArr(parsed.issues ?? parsed.warnings);
      const partitioned = partitionSeverityIssues(issuesRaw, 5, 20);
      return {
        ...base,
        summary: parsed.summary,
        workbench_url: parsed.workbench_url,
        ...(parsed.yaml_path ? { yaml_path: parsed.yaml_path } : {}),
        ...(parsed.md_path ? { md_path: parsed.md_path } : {}),
        ...(parsed.summary_path ? { summary_path: parsed.summary_path } : {}),
        ...(Array.isArray(parsed.missing_modules) && parsed.missing_modules.length > 0
          ? { missing_modules: parsed.missing_modules }
          : {}),
        ...(parsed.power_tree_count !== undefined ? { power_tree_count: parsed.power_tree_count } : {}),
        zone_count: parsed.zone_count,
        anchor_count: parsed.anchor_count,
        baseline_macro_crossings: parsed.baseline_macro_crossings,
        proposed_macro_crossings: parsed.proposed_macro_crossings,
        weighted_manhattan_mm: parsed.weighted_manhattan_mm,
        planned_count: parsed.planned_count,
        blocked_count: parsed.blocked_count,
        total_vias: parsed.total_vias,
        ...partitioned,
      };
    }

    case "eda_pcb_full_audit": {
      const findings = asArr(parsed.findings);
      const blockers = findings.filter((f) => asObj(f)?.severity === "blocker");
      const warns = findings.filter((f) => asObj(f)?.severity === "warn");
      const shownBlockers = blockers.slice(0, 20);
      const shownWarns = warns.slice(0, 6);
      return {
        ...base,
        verdict: parsed.verdict,
        counts: parsed.counts,
        summary: parsed.summary,
        dispatch_queue: parsed.dispatch_queue,
        findings: [...shownBlockers, ...shownWarns],
        findings_total: findings.length,
        ...(blockers.length > shownBlockers.length ? { blockers_omitted: blockers.length - shownBlockers.length } : {}),
      };
    }

    default: {
      const summary: Record<string, unknown> = { ...base };
      let budget = 1400;
      for (const [k, v] of Object.entries(parsed)) {
        if (k === "routing_global" && base.routing_global) continue;
        if (k === "pack_connectivity" && base.pack_connectivity) continue;
        if (k === "physical_plan" && base.physical_plan) continue;
        if (k === "macro_prior" && base.macro_prior) continue;
        if (k === "block" && base.block) continue;
        if (k === "blocks" && base.blocks) continue;
        if (k === "diagnostics" && base.diagnostics) continue;
        if (k === "ok" || k === "error" || k === "errors" || k === "warning" || k === "tip" || k === "_offloaded") {
          continue;
        }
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

export function isAlreadyOffloadedJsonText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") || !trimmed.includes('"_offloaded"')) return false;
  try {
    const parsed = JSON.parse(trimmed);
    return (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      typeof (parsed as { _offloaded?: { path?: unknown } })._offloaded?.path === "string"
    );
  } catch {
    return false;
  }
}

export interface MaybeOffloadResult {
  replacementText: string;
  receipt?: OffloadReceipt;
  compactedOnly?: boolean;
}

/**
 * Attempt Track B write-time offloading for any oversized tool result text (JSON or plain text).
 * - Prepares YAML in memory first and only commits to disk if net savings >= 25% (zero orphan files!)
 * - Compacts pretty-printed JSON even when compact size falls below the offload threshold
 * - Always preserves outer `isError` semantics and structured error details
 */
export function maybeOffloadToolText(params: {
  cwd: string;
  sessionId?: string;
  toolName: string;
  text: string;
  isError?: boolean;
  thresholdBytes?: number;
}): MaybeOffloadResult | null {
  if (SKIP_GENERIC_OFFLOAD_TOOLS.has(params.toolName)) return null;

  const threshold = params.thresholdBytes ?? resolveOffloadThresholdBytes();
  const trimmed = params.text.trim();
  if (!trimmed) return null;

  const rawBytes = utf8Bytes(params.text);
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

  if (isJsonObj && "_offloaded" in (parsedJson as Record<string, unknown>)) {
    return null;
  }

  const effectiveText = parsedJson !== undefined ? compactJson(parsedJson) : params.text;
  const effectiveBytes = utf8Bytes(effectiveText);
  if (effectiveBytes <= threshold) {
    // Still return compact JSON if input had substantial pretty-print whitespace (e.g. MCP JSON)
    if (parsedJson !== undefined && rawBytes - effectiveBytes >= 512) {
      return { replacementText: effectiveText, compactedOnly: true };
    }
    return null;
  }

  // Keep moderate errors inline; only offload very large error payloads (> 1.5x threshold)
  if (params.isError && effectiveBytes <= Math.floor(threshold * 1.5)) {
    if (parsedJson !== undefined && rawBytes - effectiveBytes >= 512) {
      return { replacementText: effectiveText, compactedOnly: true };
    }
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

  const prepared = prepareOffloadYaml({
    cwd: params.cwd,
    sessionId: params.sessionId,
    toolName: params.toolName,
    data: yamlData,
    originalBytes: effectiveBytes,
  });
  if (!prepared) {
    if (parsedJson !== undefined && rawBytes - effectiveBytes >= 512) {
      return { replacementText: effectiveText, compactedOnly: true };
    }
    return null;
  }

  const buildReplacement = (receipt: OffloadReceipt): string => {
    let replacementObj: Record<string, unknown>;
    if (isJsonObj) {
      replacementObj = buildOffloadedJsonSummary(
        params.toolName,
        parsedJson as Record<string, unknown>,
        receipt,
        params.isError === true,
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
    return compactJson(replacementObj);
  };

  const candidateText = buildReplacement(prepared.receipt);
  // Require genuine >= 25% savings before committing YAML to disk (no orphan files)
  if (utf8Bytes(candidateText) > effectiveBytes * 0.75) {
    if (parsedJson !== undefined && rawBytes - effectiveBytes >= 512) {
      return { replacementText: effectiveText, compactedOnly: true };
    }
    return null;
  }

  const committedReceipt = prepared.commit();
  if (!committedReceipt) {
    if (parsedJson !== undefined && rawBytes - effectiveBytes >= 512) {
      return { replacementText: effectiveText, compactedOnly: true };
    }
    return null;
  }

  const finalText =
    committedReceipt.path === prepared.receipt.path ? candidateText : buildReplacement(committedReceipt);
  return { replacementText: finalText, receipt: committedReceipt };
}

/**
 * Epoch/batch image pruning for `pi.on("context")` that keeps existing message prefixes immutable
 * within each batch window (reducing KV prompt cache invalidations vs rolling per-image mutation).
 *
 * Also enforces a strict `maxTotalImages` cap across BOTH multi-message and single-message bursts
 * (e.g. a single 60-image tool result is capped internally so image volume never escapes bounds).
 */
export function pruneHistoricalImagesBatch<T>(
  messages: T[],
  opts: { keepRecent: number; batchSize?: number; maxTotalImages?: number },
): T[] | null {
  if (!Array.isArray(messages) || messages.length === 0) return null;
  const keepRecent = Math.max(1, opts.keepRecent);
  const batchSize = Math.max(1, opts.batchSize ?? 4);
  const maxTotalImages =
    typeof opts.maxTotalImages === "number" && Number.isFinite(opts.maxTotalImages)
      ? Math.max(1, Math.floor(opts.maxTotalImages))
      : (keepRecent + batchSize) * 2;

  const imageToolMsgs: Array<{ idx: number; imgCount: number }> = [];
  let totalImageBlocks = 0;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i] as { role?: string; content?: unknown };
    if (m?.role !== "toolResult" || !Array.isArray(m.content)) continue;
    let imgCount = 0;
    for (const b of m.content) {
      if ((b as { type?: string })?.type === "image") imgCount += 1;
    }
    if (imgCount > 0) {
      imageToolMsgs.push({ idx: i, imgCount });
      totalImageBlocks += imgCount;
    }
  }

  const totalMsgs = imageToolMsgs.length;
  let pruneMsgCount =
    totalMsgs >= keepRecent + batchSize ? Math.floor((totalMsgs - keepRecent) / batchSize) * batchSize : 0;

  let remainingImgs = totalImageBlocks;
  for (let i = 0; i < pruneMsgCount; i++) remainingImgs -= imageToolMsgs[i].imgCount;

  // Stage 1: fold older image messages until remaining images fit within maxTotalImages (or only newest remains)
  while (remainingImgs > maxTotalImages && pruneMsgCount < totalMsgs - 1) {
    remainingImgs -= imageToolMsgs[pruneMsgCount].imgCount;
    pruneMsgCount += 1;
  }

  // Stage 2: if even the newest single message exceeds maxTotalImages (e.g. 60-page PDF inspect),
  // cap image blocks inside that newest message to enforce the strict total-image ceiling.
  const newestEntry = totalMsgs > 0 ? imageToolMsgs[totalMsgs - 1] : null;
  const capNewestMsgImages = Boolean(newestEntry && remainingImgs > maxTotalImages);

  if (pruneMsgCount <= 0 && !capNewestMsgImages) return null;

  const pruneIndices = new Set(imageToolMsgs.slice(0, pruneMsgCount).map((x) => x.idx));
  const newestIdx = capNewestMsgImages && newestEntry ? newestEntry.idx : -1;

  return messages.map((msg, idx) => {
    const foldAll = pruneIndices.has(idx);
    const capSingle = idx === newestIdx;
    if (!foldAll && !capSingle) return msg;

    const m = msg as unknown as {
      role?: string;
      toolName?: string;
      content?: Array<{ type?: string; text?: string; [k: string]: unknown }>;
      [k: string]: unknown;
    };
    if (!Array.isArray(m.content)) return msg;
    const hasSavedPath = m.content.some(
      (b) =>
        b?.type === "text" &&
        typeof b.text === "string" &&
        (b.text.includes('"local_path"') || b.text.includes('"_offloaded"')),
    );
    const recoveryNote = hasSavedPath
      ? "其摘要与本地路径已保留在同条消息中，如需重看请读取该路径或重新渲染"
      : "其摘要已保留在同条消息中，如需重看请重新调用渲染/预览工具";

    if (foldAll) {
      let replaced = 0;
      const nextContent = m.content.map((block) => {
        if (block?.type !== "image") return block;
        replaced++;
        return {
          type: "text",
          text: `[历史工具截图 #${replaced} 已按批次折叠以压缩上下文；${recoveryNote}]`,
        };
      });
      return { ...m, content: nextContent } as unknown as T;
    }

    // capSingle: keep first maxTotalImages image blocks and fold overflow blocks explicitly
    let kept = 0;
    let omitted = 0;
    const nextContent = m.content.map((block) => {
      if (block?.type !== "image") return block;
      if (kept < maxTotalImages) {
        kept++;
        return block;
      }
      omitted++;
      return {
        type: "text",
        text: `[同条消息超出单次视觉上限(${maxTotalImages}张)的图片 #${kept + omitted} 已折叠以保护上下文，请分批按页查看]`,
      };
    });
    return { ...m, content: nextContent } as unknown as T;
  });
}
