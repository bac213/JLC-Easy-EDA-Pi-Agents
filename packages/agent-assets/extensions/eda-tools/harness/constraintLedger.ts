// Adapted from MiniMax-AI/minimax-code (MIT License, Copyright (c) 2026 MiniMax Code)
// External EDA Constraint Ledger (<= 500 tokens) persisted to `<cwd>/.eda-agent/constraint-ledger.md`.

import fs from "node:fs";
import path from "node:path";

export const CONSTRAINT_LEDGER_REL_PATH = ".eda-agent/constraint-ledger.md";
export const MAX_CONSTRAINT_LEDGER_TOKENS = 500;

export interface EdaConstraintSnapshot {
  readonly projectName?: string;
  readonly boardOutline?: string;
  readonly layers?: string;
  readonly assemblySides?: string;
  readonly copperRevision?: number;
  readonly silkRevision?: number;
  readonly lockedRefs: readonly string[];
  readonly dnpRefs: readonly string[];
  readonly keepouts: readonly string[];
  readonly netRules: readonly string[];
  readonly openBlockers: readonly string[];
  readonly deadEnds: readonly string[];
  readonly activeTasks: readonly string[];
  readonly sourcesRead: readonly string[];
}

export interface ConstraintLedgerWriteResult {
  readonly path: string;
  readonly relPath: string;
  readonly markdown: string;
  readonly estimatedTokens: number;
  readonly hasContent: boolean;
  readonly sourcesRead: readonly string[];
}

/**
 * Conservative token estimator for mixed CJK + ASCII Markdown text.
 * Uses 0.70 tok/CJK-char and 0.35 tok/non-CJK-char (rounded up) so a ledger
 * capped at <= 500 estimated tokens stays reliably under 500 actual LLM tokens.
 */
export function estimateLedgerTokens(text: string): number {
  if (!text) return 0;
  let tokens = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0xac00 && code <= 0xd7af)
    ) {
      tokens += 0.7;
    } else {
      tokens += 0.35;
    }
  }
  return Math.ceil(tokens);
}

// ---------------------------------------------------------------------------
// Zero-dependency JSON + Lightweight YAML Subset Parser
// ---------------------------------------------------------------------------

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function stripInlineComment(raw: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle && raw[i - 1] !== "\\") {
      inDouble = !inDouble;
    } else if (ch === "#" && !inSingle && !inDouble && (i === 0 || /\s/.test(raw[i - 1]!))) {
      return raw.slice(0, i).trimEnd();
    }
  }
  return raw.trimEnd();
}

function splitFlowItems(inner: string): string[] {
  const out: string[] = [];
  let cur = "";
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle && inner[i - 1] !== "\\") inDouble = !inDouble;
    else if (!inSingle && !inDouble) {
      if (ch === "[" || ch === "{") depth += 1;
      else if (ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
      else if (ch === "," && depth === 0) {
        if (cur.trim()) out.push(cur.trim());
        cur = "";
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function parseYamlScalar(raw: string): unknown {
  const s = stripInlineComment(raw).trim();
  if (!s || s === "null" || s === "~") return null;
  if (s === "true") return true;
  if (s === "false") return false;
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1).replaceAll("''", "'");
  }
  if (s.startsWith("[") && s.endsWith("]")) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return splitFlowItems(inner).map((item) => parseYamlScalar(item));
  }
  if (s.startsWith("{") && s.endsWith("}")) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return {};
    const obj: Record<string, unknown> = {};
    for (const part of splitFlowItems(inner)) {
      const idx = findKeyColon(part);
      if (idx <= 0) continue;
      const key = unquoteKey(part.slice(0, idx).trim());
      obj[key] = parseYamlScalar(part.slice(idx + 1));
    }
    return obj;
  }
  if (/^-?\d+(?:\.\d+)?$/.test(s)) {
    const n = Number(s);
    if (Number.isFinite(n)) return n;
  }
  return s;
}

function unquoteKey(raw: string): string {
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
    return raw.slice(1, -1);
  }
  return raw;
}

function findKeyColon(line: string): number {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle && line[i - 1] !== "\\") inDouble = !inDouble;
    else if (ch === ":" && !inSingle && !inDouble) {
      const next = line[i + 1];
      if (next === undefined || next === " " || next === "\t") return i;
    }
  }
  return -1;
}

interface YamlLine {
  indent: number;
  text: string;
}

/**
 * Lightweight zero-dependency YAML subset parser for `.eda-agent/*.yaml` files
 * (block maps, block sequences, flow lists/objects, scalars).
 */
export function parseSimpleYaml(raw: string): unknown {
  const lines: YamlLine[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed === "---" || trimmed === "...") continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    lines.push({ indent, text: rawLine.slice(indent) });
  }
  if (lines.length === 0) return {};

  let idx = 0;

  function parseBlock(minIndent: number): unknown {
    if (idx >= lines.length) return {};
    const first = lines[idx]!;
    if (first.indent < minIndent) return {};
    if (first.text === "-" || first.text.startsWith("- ")) {
      return parseSequence(first.indent);
    }
    return parseMapping(first.indent);
  }

  function parseSequence(seqIndent: number): unknown[] {
    const arr: unknown[] = [];
    while (idx < lines.length) {
      const line = lines[idx]!;
      if (line.indent < seqIndent) break;
      if (line.indent > seqIndent || !(line.text === "-" || line.text.startsWith("- "))) break;
      const rest = line.text.length > 1 ? line.text.slice(2).trimStart() : "";
      idx += 1;

      if (!rest) {
        if (idx < lines.length && lines[idx]!.indent > seqIndent) {
          arr.push(parseBlock(lines[idx]!.indent));
        } else {
          arr.push(null);
        }
        continue;
      }

      const colonIdx = findKeyColon(rest);
      if (colonIdx > 0 && !rest.startsWith("{") && !rest.startsWith("[")) {
        const obj: Record<string, unknown> = {};
        const key = unquoteKey(rest.slice(0, colonIdx).trim());
        const valStr = rest.slice(colonIdx + 1).trim();
        const itemIndent = seqIndent + 2;
        if (valStr && valStr !== "|" && valStr !== "|-" && valStr !== ">" && valStr !== ">-") {
          obj[key] = parseYamlScalar(valStr);
        } else if (valStr === "|" || valStr === "|-" || valStr === ">" || valStr === ">-") {
          obj[key] = consumeMultilineScalar(itemIndent);
        } else if (idx < lines.length && lines[idx]!.indent > seqIndent) {
          obj[key] = parseBlock(lines[idx]!.indent);
        } else {
          obj[key] = null;
        }
        while (idx < lines.length && lines[idx]!.indent >= itemIndent) {
          const next = lines[idx]!;
          if (next.indent > itemIndent) {
            idx += 1;
            continue;
          }
          if (next.text === "-" || next.text.startsWith("- ")) break;
          const nextColon = findKeyColon(next.text);
          if (nextColon <= 0) break;
          const k2 = unquoteKey(next.text.slice(0, nextColon).trim());
          const v2 = next.text.slice(nextColon + 1).trim();
          idx += 1;
          if (v2 === "|" || v2 === "|-" || v2 === ">" || v2 === ">-") {
            obj[k2] = consumeMultilineScalar(itemIndent);
          } else if (v2) {
            obj[k2] = parseYamlScalar(v2);
          } else if (idx < lines.length && lines[idx]!.indent > itemIndent) {
            obj[k2] = parseBlock(lines[idx]!.indent);
          } else {
            obj[k2] = null;
          }
        }
        arr.push(obj);
      } else {
        arr.push(parseYamlScalar(rest));
      }
    }
    return arr;
  }

  function parseMapping(mapIndent: number): Record<string, unknown> {
    const obj: Record<string, unknown> = {};
    while (idx < lines.length) {
      const line = lines[idx]!;
      if (line.indent < mapIndent) break;
      if (line.indent > mapIndent) {
        idx += 1;
        continue;
      }
      if (line.text === "-" || line.text.startsWith("- ")) break;
      const colonIdx = findKeyColon(line.text);
      if (colonIdx <= 0) {
        idx += 1;
        continue;
      }
      const key = unquoteKey(line.text.slice(0, colonIdx).trim());
      const valStr = line.text.slice(colonIdx + 1).trim();
      idx += 1;
      if (valStr === "|" || valStr === "|-" || valStr === ">" || valStr === ">-") {
        obj[key] = consumeMultilineScalar(mapIndent);
      } else if (valStr) {
        obj[key] = parseYamlScalar(valStr);
      } else if (idx < lines.length && lines[idx]!.indent > mapIndent) {
        obj[key] = parseBlock(lines[idx]!.indent);
      } else {
        obj[key] = null;
      }
    }
    return obj;
  }

  function consumeMultilineScalar(parentIndent: number): string {
    const parts: string[] = [];
    while (idx < lines.length && lines[idx]!.indent > parentIndent) {
      parts.push(lines[idx]!.text);
      idx += 1;
    }
    return parts.join(" ").trim();
  }

  return parseBlock(lines[0]!.indent);
}

function readStructuredFile(cwd: string, relPath: string): Record<string, unknown> | null {
  try {
    const root = path.resolve(cwd);
    const full = path.resolve(root, relPath);
    const rel = path.relative(root, full);
    if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
    if (!fs.existsSync(full)) return null;
    const raw = fs.readFileSync(full, "utf8");
    const parsed = relPath.endsWith(".json") ? JSON.parse(raw) : parseSimpleYaml(raw);
    return isObj(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// EDA Truth Aggregation
// ---------------------------------------------------------------------------

function pushUnique(target: string[], value: string, maxLen = 120): void {
  const cleaned = value.replace(/\s+/g, " ").trim();
  if (!cleaned) return;
  const clipped = cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
  if (!target.includes(clipped)) target.push(clipped);
}

function formatOutline(raw: unknown): string | undefined {
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  if (!isObj(raw)) return undefined;
  const w = raw.width ?? raw.width_mm ?? raw.w_mm;
  const h = raw.height ?? raw.height_mm ?? raw.h_mm;
  if (typeof w === "number" && typeof h === "number" && w > 0 && h > 0) {
    const shape = typeof raw.shape === "string" ? ` (${raw.shape})` : "";
    return `${w}x${h}mm${shape}`;
  }
  return undefined;
}

function formatLayers(obj: Record<string, unknown>): string | undefined {
  const count = obj.copper_layers ?? obj.layer_count ?? obj.layers;
  if (typeof count === "number" && Number.isFinite(count) && count > 0) {
    return `${count}L`;
  }
  if (typeof count === "string" && count.trim()) return count.trim();
  if (Array.isArray(count) && count.length > 0) {
    return `${count.length}L (${count.map(String).slice(0, 6).join(",")})`;
  }
  return undefined;
}

function extractRefList(raw: unknown, out: string[]): void {
  if (!Array.isArray(raw)) return;
  for (const item of raw) {
    if (typeof item === "string") {
      pushUnique(out, item, 32);
    } else if (isObj(item) && typeof item.ref === "string") {
      const reason = typeof item.reason === "string" && item.reason.trim() ? `(${item.reason.trim()})` : "";
      pushUnique(out, reason ? `${item.ref}${reason}` : item.ref, 48);
    }
  }
}

function extractKeepouts(obj: Record<string, unknown>, out: string[]): void {
  if (Array.isArray(obj.keepouts)) {
    for (const k of obj.keepouts) {
      if (typeof k === "string") {
        pushUnique(out, k, 90);
      } else if (isObj(k)) {
        const label = String(k.name ?? k.label ?? k.id ?? k.zone ?? k.ref ?? "keepout");
        const layer = typeof k.layer === "string" ? `[${k.layer}]` : "";
        const note = typeof k.reason === "string" ? k.reason : typeof k.note === "string" ? k.note : "";
        const bbox =
          typeof k.x_mm === "number" && typeof k.y_mm === "number"
            ? `@(${k.x_mm},${k.y_mm})`
            : "";
        pushUnique(out, `${label}${layer}${bbox}${note ? `: ${note}` : ""}`, 90);
      }
    }
  }
  if (Array.isArray(obj.assembly_clearances)) {
    for (const item of obj.assembly_clearances) {
      if (!isObj(item) || typeof item.ref !== "string") continue;
      const edges = Array.isArray(item.edges_mm) ? item.edges_mm.join(",") : "";
      const note = typeof item.reason === "string" && item.reason.trim() ? ` ${item.reason.trim()}` : "";
      pushUnique(out, `clearance ${item.ref}[${edges}]mm${note}`, 80);
    }
  }
  if (Array.isArray(obj.protected_exits)) {
    for (const item of obj.protected_exits) {
      if (!isObj(item) || typeof item.ref !== "string") continue;
      const pin = item.pin !== undefined ? `.${String(item.pin)}` : "";
      const net = typeof item.net === "string" ? `(${item.net})` : "";
      const dir = typeof item.preferred_dir === "string" ? `->${item.preferred_dir}` : "";
      pushUnique(out, `exit ${item.ref}${pin}${net}${dir}`, 72);
    }
  }
  if (Array.isArray(obj.zones)) {
    for (const z of obj.zones) {
      if (!isObj(z) || typeof z.keepout_note !== "string" || !z.keepout_note.trim()) continue;
      const label = String(z.module_id ?? z.label ?? "zone");
      pushUnique(out, `${label}: ${z.keepout_note.trim()}`, 80);
    }
  }
}

function extractNetRules(obj: Record<string, unknown>, out: string[]): void {
  if (!Array.isArray(obj.net_rules)) return;
  for (const r of obj.net_rules) {
    if (!isObj(r) || typeof r.net !== "string") continue;
    const parts: string[] = [];
    if (typeof r.width_mm === "number") parts.push(`w=${r.width_mm}mm`);
    if (typeof r.clearance_mm === "number") parts.push(`clr=${r.clearance_mm}mm`);
    if (typeof r.impedance_ohm === "number") parts.push(`Z=${r.impedance_ohm}ohm`);
    if (typeof r.via_hole_mm === "number" && typeof r.via_diameter_mm === "number") {
      parts.push(`via=${r.via_hole_mm}/${r.via_diameter_mm}`);
    }
    if (parts.length > 0) {
      pushUnique(out, `${r.net}(${parts.join(",")})`, 72);
    }
  }
}

function extractBlockers(contract: Record<string, unknown>, out: string[]): void {
  const pushDefect = (d: unknown) => {
    if (typeof d === "string") {
      pushUnique(out, d, 100);
      return;
    }
    if (!isObj(d)) return;
    const sev = typeof d.severity === "string" ? d.severity.toLowerCase() : "";
    if (sev && sev !== "blocker" && sev !== "error") return;
    const code = typeof d.rule_code === "string" ? d.rule_code : typeof d.source === "string" ? d.source : "";
    const refNet = [d.ref, d.net].filter((x) => typeof x === "string" && x.trim()).join("/");
    const msg = String(d.message ?? d.summary ?? d.detail ?? "");
    const line = [code, refNet, msg].filter(Boolean).join(" ");
    if (line) pushUnique(out, line, 100);
  };

  if (Array.isArray(contract.open_blockers)) {
    for (const item of contract.open_blockers) pushDefect(item);
  }
  if (Array.isArray(contract.submissions) && contract.submissions.length > 0) {
    const latest = contract.submissions[contract.submissions.length - 1];
    if (isObj(latest) && Array.isArray(latest.open_blockers)) {
      for (const item of latest.open_blockers) pushDefect(item);
    }
  }
  if (isObj(contract.evidence)) {
    const ev = contract.evidence;
    if (isObj(ev.ratlines) && typeof ev.ratlines.unrouted_count === "number" && ev.ratlines.unrouted_count > 0) {
      const byNet = isObj(ev.ratlines.by_net)
        ? Object.keys(ev.ratlines.by_net).slice(0, 5).join(",")
        : "";
      pushUnique(out, `ratlines: ${ev.ratlines.unrouted_count} unrouted${byNet ? ` (${byNet})` : ""}`, 100);
    }
    if (isObj(ev.detailed_drc) && typeof ev.detailed_drc.error_count === "number" && ev.detailed_drc.error_count > 0) {
      pushUnique(out, `DRC: ${ev.detailed_drc.error_count} errors`, 90);
      if (Array.isArray(ev.detailed_drc.top_violations)) {
        for (const v of ev.detailed_drc.top_violations.slice(0, 4)) pushDefect(v);
      }
    }
    if (isObj(ev.dfm_electrical) && Array.isArray(ev.dfm_electrical.blocker_findings)) {
      for (const f of ev.dfm_electrical.blocker_findings.slice(0, 4)) pushDefect(f);
    }
    if (isObj(ev.simulate) && Array.isArray(ev.simulate.blocker_findings)) {
      for (const f of ev.simulate.blocker_findings.slice(0, 4)) pushDefect(f);
    }
  }
}

function extractDeadEnds(obj: Record<string, unknown>, out: string[]): void {
  for (const key of ["failed_routes", "dead_ends", "failedRoutes", "deadEnds"] as const) {
    const list = obj[key];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item === "string") {
        pushUnique(out, item, 100);
      } else if (isObj(item)) {
        const net = typeof item.net === "string" ? item.net : typeof item.target === "string" ? item.target : "";
        const reason = String(item.reason ?? item.error ?? item.summary ?? item.note ?? "");
        const text = [net, reason].filter(Boolean).join(": ");
        if (text) pushUnique(out, text, 100);
      }
    }
  }
}

function extractPlanTasks(plan: Record<string, unknown>, out: string[]): void {
  const list = Array.isArray(plan.tasks)
    ? plan.tasks
    : Array.isArray(plan.modules)
      ? plan.modules
      : [];
  for (const item of list) {
    if (!isObj(item)) continue;
    const id = String(item.id ?? item.task_id ?? item.module_id ?? item.name ?? "").trim();
    const status = String(item.status ?? item.state ?? "").trim();
    const page = String(item.page ?? item.target_page ?? "").trim();
    if (!id) continue;
    const label = [id, status ? `[${status}]` : "", page ? `@${page}` : ""].filter(Boolean).join(" ");
    pushUnique(out, label, 64);
  }
}

/**
 * Aggregate active EDA truth from both `.eda-agent/pcb/{constraints,floorplan,review-contract}.json`
 * and `.eda-agent/{pcb-constraints,pcb-floorplan,pcb-brief,plan}.yaml` + `.eda-agent/pcb-review-contract.json`.
 */
export function collectEdaConstraintSnapshot(
  cwd: string,
  extra?: { readonly deadEnds?: readonly string[] },
): EdaConstraintSnapshot {
  const sourcesRead: string[] = [];
  const lockedRefs: string[] = [];
  const dnpRefs: string[] = [];
  const keepouts: string[] = [];
  const netRules: string[] = [];
  const openBlockers: string[] = [];
  const deadEnds: string[] = [];
  const activeTasks: string[] = [];

  let projectName: string | undefined;
  let boardOutline: string | undefined;
  let layers: string | undefined;
  let assemblySides: string | undefined;
  let copperRevision: number | undefined;
  let silkRevision: number | undefined;

  const readDoc = (relPath: string): Record<string, unknown> | null => {
    const doc = readStructuredFile(cwd, relPath);
    if (doc) sourcesRead.push(relPath);
    return doc;
  };

  // 1. Constraints (both JSON contract path and live YAML path)
  for (const rel of [".eda-agent/pcb/constraints.json", ".eda-agent/pcb-constraints.yaml"]) {
    const doc = readDoc(rel);
    if (!doc) continue;
    boardOutline ??= formatOutline(doc.board_outline_mm ?? doc.boardOutline ?? doc.outline_mm);
    layers ??= formatLayers(doc);
    if (typeof doc.assembly_sides === "string" && doc.assembly_sides.trim()) {
      assemblySides ??= doc.assembly_sides.trim();
    }
    extractRefList(doc.locked_refs ?? doc.lockedRefs, lockedRefs);
    extractRefList(doc.dnp_refs ?? doc.dnpRefs, dnpRefs);
    extractKeepouts(doc, keepouts);
    extractNetRules(doc, netRules);
    extractDeadEnds(doc, deadEnds);
  }

  // 2. Floorplan (both JSON contract path and live YAML path)
  for (const rel of [".eda-agent/pcb/floorplan.json", ".eda-agent/pcb-floorplan.yaml"]) {
    const doc = readDoc(rel);
    if (!doc) continue;
    boardOutline ??= formatOutline(doc.board_outline_mm ?? doc.boardOutline ?? doc.outline_mm);
    layers ??= formatLayers(doc);
    extractRefList(doc.locked_refs ?? doc.lockedRefs, lockedRefs);
    extractRefList(doc.dnp_refs ?? doc.dnpRefs, dnpRefs);
    if (Array.isArray(doc.anchors)) {
      for (const anchor of doc.anchors) {
        if (isObj(anchor) && anchor.fixed === true && typeof anchor.ref === "string") {
          pushUnique(lockedRefs, `${anchor.ref}(fixed)`, 32);
        }
      }
    }
    extractKeepouts(doc, keepouts);
    extractDeadEnds(doc, deadEnds);
  }

  // 3. Review contract (both JSON contract path and live JSON path)
  for (const rel of [".eda-agent/pcb/review-contract.json", ".eda-agent/pcb-review-contract.json"]) {
    const doc = readDoc(rel);
    if (!doc) continue;
    if (typeof doc.copper_revision === "number" && Number.isFinite(doc.copper_revision)) {
      copperRevision ??= doc.copper_revision;
    }
    if (typeof doc.silk_revision === "number" && Number.isFinite(doc.silk_revision)) {
      silkRevision ??= doc.silk_revision;
    }
    extractBlockers(doc, openBlockers);
    extractDeadEnds(doc, deadEnds);
  }

  // 4. PCB brief (DNP refs & project name)
  const brief = readDoc(".eda-agent/pcb-brief.yaml");
  if (brief) {
    if (typeof brief.project_name === "string" && brief.project_name.trim()) {
      projectName ??= brief.project_name.trim();
    }
    extractRefList(brief.dnp_refs, dnpRefs);
    if (Array.isArray(brief.modules)) {
      for (const m of brief.modules) {
        if (isObj(m)) extractRefList(m.dnp_refs, dnpRefs);
      }
    }
  }

  // 5. Project plan (.eda-agent/plan.yaml)
  const plan = readDoc(".eda-agent/plan.yaml");
  if (plan) {
    const rawName = plan.project_name ?? plan.project ?? plan.name;
    if (typeof rawName === "string" && rawName.trim()) {
      projectName ??= rawName.trim();
    }
    boardOutline ??= formatOutline(plan.board_outline_mm ?? plan.board_outline);
    layers ??= formatLayers(plan);
    extractRefList(plan.dnp_refs, dnpRefs);
    extractRefList(plan.locked_refs, lockedRefs);
    extractKeepouts(plan, keepouts);
    extractDeadEnds(plan, deadEnds);
    extractPlanTasks(plan, activeTasks);
  }

  // 6. Session-observed failed routes / dead-ends
  if (extra?.deadEnds) {
    for (const item of extra.deadEnds) {
      pushUnique(deadEnds, item, 100);
    }
  }

  return {
    ...(projectName ? { projectName } : {}),
    ...(boardOutline ? { boardOutline } : {}),
    ...(layers ? { layers } : {}),
    ...(assemblySides ? { assemblySides } : {}),
    ...(copperRevision !== undefined ? { copperRevision } : {}),
    ...(silkRevision !== undefined ? { silkRevision } : {}),
    lockedRefs,
    dnpRefs,
    keepouts,
    netRules,
    openBlockers,
    deadEnds,
    activeTasks,
    sourcesRead,
  };
}

// ---------------------------------------------------------------------------
// Compact <= 500 Token Markdown Renderer & Atomic Persistence
// ---------------------------------------------------------------------------

function formatInlineList(label: string, items: readonly string[], maxItems: number): string {
  const shown = items.slice(0, maxItems);
  const rest = items.length - shown.length;
  return `- ${label}: ${shown.join(", ")}${rest > 0 ? ` (+${rest} more)` : ""}`;
}

/**
 * Render a deterministic, compact Markdown constraint ledger strictly capped at
 * `maxTokens` (default 500 tokens).
 */
export function renderConstraintLedgerMarkdown(
  snapshot: EdaConstraintSnapshot,
  opts?: { readonly maxTokens?: number },
): string {
  const maxTokens = Math.max(80, opts?.maxTokens ?? MAX_CONSTRAINT_LEDGER_TOKENS);

  const lines: string[] = [
    `# EDA Constraint Ledger${snapshot.projectName ? ` (${snapshot.projectName})` : ""}`,
  ];

  const boardMeta: string[] = [];
  if (snapshot.boardOutline) boardMeta.push(`Outline=${snapshot.boardOutline}`);
  if (snapshot.layers) boardMeta.push(`Layers=${snapshot.layers}`);
  if (snapshot.assemblySides) boardMeta.push(`Sides=${snapshot.assemblySides}`);
  if (snapshot.copperRevision !== undefined) boardMeta.push(`copper_revision=${snapshot.copperRevision}`);
  if (snapshot.silkRevision !== undefined) boardMeta.push(`silk_revision=${snapshot.silkRevision}`);
  if (boardMeta.length > 0) {
    lines.push(`- Board: ${boardMeta.join(" | ")}`);
  }

  if (snapshot.lockedRefs.length > 0) {
    lines.push(formatInlineList("Locked Refs (DO NOT MOVE)", snapshot.lockedRefs, 16));
  }
  if (snapshot.dnpRefs.length > 0) {
    lines.push(formatInlineList("DNP", snapshot.dnpRefs, 16));
  }
  if (snapshot.keepouts.length > 0) {
    lines.push(formatInlineList("Keepouts/Clearances", snapshot.keepouts, 10));
  }
  if (snapshot.netRules.length > 0) {
    lines.push(formatInlineList("Net Rules", snapshot.netRules, 8));
  }
  if (snapshot.openBlockers.length > 0) {
    lines.push("## Open Blockers");
    for (const b of snapshot.openBlockers.slice(0, 8)) {
      lines.push(`- ${b}`);
    }
    if (snapshot.openBlockers.length > 8) {
      lines.push(`- (+${snapshot.openBlockers.length - 8} more blockers)`);
    }
  }
  if (snapshot.deadEnds.length > 0) {
    lines.push("## Failed Routes / Dead-Ends (Do Not Repeat)");
    for (const d of snapshot.deadEnds.slice(0, 8)) {
      lines.push(`- ${d}`);
    }
    if (snapshot.deadEnds.length > 8) {
      lines.push(`- (+${snapshot.deadEnds.length - 8} more dead-ends)`);
    }
  }
  if (snapshot.activeTasks.length > 0) {
    lines.push(formatInlineList("Plan Tasks", snapshot.activeTasks, 10));
  }

  if (lines.length === 1) {
    lines.push("- No persisted EDA constraints or blockers detected yet.");
  }

  // Enforce strict <= maxTokens ceiling deterministically by trimming from the bottom up.
  let out = `${lines.join("\n")}\n`;
  if (estimateLedgerTokens(out) <= maxTokens) return out;

  const trimmed = [...lines];
  let dropped = 0;
  while (trimmed.length > 2 && estimateLedgerTokens(`${trimmed.join("\n")}\n- (+${dropped} lines truncated to stay <=${maxTokens} tok)\n`) > maxTokens) {
    trimmed.pop();
    dropped += 1;
  }
  if (dropped > 0) {
    trimmed.push(`- (+${dropped} lines truncated to stay <=${maxTokens} tok)`);
  }
  out = `${trimmed.join("\n")}\n`;

  // Last-resort character clip if even 2 lines were extraordinarily long.
  while (estimateLedgerTokens(out) > maxTokens && out.length > 32) {
    out = `${out.slice(0, Math.max(24, out.length - 24)).trimEnd()}…\n`;
  }
  return out;
}

/**
 * Refresh and atomically persist `<cwd>/.eda-agent/constraint-ledger.md`.
 */
export function writeConstraintLedger(
  cwd: string,
  extra?: { readonly deadEnds?: readonly string[]; readonly maxTokens?: number },
): ConstraintLedgerWriteResult | null {
  const rootDir = (cwd || "").trim();
  if (!rootDir) return null;

  try {
    const root = path.resolve(rootDir);
    const absPath = path.resolve(root, CONSTRAINT_LEDGER_REL_PATH);
    const rel = path.relative(root, absPath);
    if (rel.startsWith("..") || path.isAbsolute(rel)) return null;

    const snapshot = collectEdaConstraintSnapshot(root, { deadEnds: extra?.deadEnds });
    const hasContent =
      snapshot.sourcesRead.length > 0 || (extra?.deadEnds?.length ?? 0) > 0;
    const markdown = renderConstraintLedgerMarkdown(snapshot, { maxTokens: extra?.maxTokens });
    const estimatedTokens = estimateLedgerTokens(markdown);

    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    const tmp = `${absPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, markdown, "utf8");
    try {
      fs.renameSync(tmp, absPath);
    } catch {
      fs.writeFileSync(absPath, markdown, "utf8");
      try {
        fs.unlinkSync(tmp);
      } catch {
        // ignore cleanup failure
      }
    }

    return {
      path: absPath,
      relPath: CONSTRAINT_LEDGER_REL_PATH,
      markdown,
      estimatedTokens,
      hasContent,
      sourcesRead: snapshot.sourcesRead,
    };
  } catch {
    return null;
  }
}

/**
 * Build compaction instructions that preserve the external EDA constraint ledger
 * verbatim and include the archived transcript file path for on-demand `read`.
 */
export function buildCompactionCustomInstructions(opts: {
  readonly ledgerMarkdown?: string;
  readonly ledgerRelPath?: string;
  readonly transcriptPath?: string;
  readonly existingInstructions?: string;
}): string {
  const parts: string[] = [];
  if (opts.existingInstructions?.trim()) {
    parts.push(opts.existingInstructions.trim());
  }

  parts.push(
    "Preserve all active EDA hard constraints, locked refs, DNP list, copper_revision, open blockers, and already-disproved failed routes verbatim in the compacted summary.",
  );

  const ledgerRef = opts.ledgerRelPath || CONSTRAINT_LEDGER_REL_PATH;
  parts.push(
    `Authoritative external constraint ledger file: \`${ledgerRef}\` (re-read if any board/layer/lock/DNP detail is needed).`,
  );

  if (opts.transcriptPath?.trim()) {
    parts.push(
      `Archived full session transcript file: \`${opts.transcriptPath.trim()}\` — if you need exact pre-compaction coordinates, tool outputs, or rationale later, use \`read\` on this file on demand instead of guessing.`,
    );
  }

  if (opts.ledgerMarkdown?.trim()) {
    parts.push("--- ACTIVE EDA CONSTRAINT LEDGER (KEEP VERBATIM) ---", opts.ledgerMarkdown.trim());
  }

  return parts.join("\n\n");
}
