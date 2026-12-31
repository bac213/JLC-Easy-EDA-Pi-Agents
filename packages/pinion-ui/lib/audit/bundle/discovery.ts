import fs from "node:fs";
import path from "node:path";
import { sessions as sessionsTable, settings as settingsTable } from "@/lib/db/schema";
import {
  AGENT_ADVISOR_CONFIG_FILENAME,
  AGENT_ADVISOR_GLOBAL_ENABLED_KEY,
  AGENT_COT_CIRCUIT_BREAKER_KEY,
  AGENT_HARNESS_CONFIG_FILENAME,
  AGENT_HARNESS_CONFIG_KEY,
  AGENT_ROLE_MODELS_KEY,
  sanitizeAgentHarnessConfig,
  sanitizeRoleModelsMap,
} from "@/lib/control/agentRoleModels";
import type { AuditDomain } from "../types";
import { parseSessionJsonlText, resolveAuditPiHome } from "../scanner";
import { sanitizeAuditValue, sha256Hex } from "./crypto";
import type { AuditExportScope, PinionDb, ResolvedSessionSource } from "./types";

// ============================================================================
// 4. Environment, Prompts & Session Tree Discovery
// ============================================================================

export function normPathKey(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

export function safeSlug(raw: string, maxLen = 40): string {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9\u4e00-\u9fa5._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return (cleaned || "session").slice(0, maxLen);
}

export function resolvePromptHashes(piHome: string): Record<string, string> {
  const hashes: Record<string, string> = {};
  const candidates = [
    path.resolve(/*turbopackIgnore: true*/ process.cwd(), "..", "agent-assets", "prompts"),
    path.resolve(/*turbopackIgnore: true*/ process.cwd(), "packages", "agent-assets", "prompts"),
    path.resolve(/*turbopackIgnore: true*/ piHome, "..", "prompts"),
    path.resolve(/*turbopackIgnore: true*/ piHome, "prompts"),
  ];
  for (const dir of candidates) {
    if (!fs.existsSync(/*turbopackIgnore: true*/ dir)) continue;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(/*turbopackIgnore: true*/ dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith(".md")) continue;
      try {
        const buf = fs.readFileSync(path.join(/*turbopackIgnore: true*/ dir, ent.name));
        hashes[ent.name] = sha256Hex(buf);
      } catch {
        // ignore
      }
    }
    if (Object.keys(hashes).length > 0) break;
  }
  return hashes;
}

let cachedGitMeta: { ts: number; value: { git_commit?: string; git_branch?: string } } | null = null;

/**
 * Pure filesystem `.git/HEAD` reader (~0.2ms, zero `git.exe` spawn overhead).
 */
export function readGitMetadata(): { git_commit?: string; git_branch?: string } {
  const now = Date.now();
  if (cachedGitMeta && now - cachedGitMeta.ts < 60_000) {
    return cachedGitMeta.value;
  }
  let dir = process.cwd();
  let gitDir: string | null = null;
  for (let i = 0; i < 6; i++) {
    const candidate = path.join(/*turbopackIgnore: true*/ dir, ".git");
    if (fs.existsSync(/*turbopackIgnore: true*/ candidate)) {
      try {
        const st = fs.statSync(/*turbopackIgnore: true*/ candidate);
        if (st.isDirectory()) {
          gitDir = candidate;
          break;
        }
        if (st.isFile()) {
          const ptr = fs.readFileSync(/*turbopackIgnore: true*/ candidate, "utf8").trim();
          const m = /^gitdir:\s*(.+)$/i.exec(ptr);
          if (m?.[1]) {
            gitDir = path.resolve(dir, m[1].trim());
            break;
          }
        }
      } catch {
        // ignore
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  if (!gitDir) {
    cachedGitMeta = { ts: now, value: {} };
    return {};
  }

  try {
    const headRaw = fs
      .readFileSync(path.join(/*turbopackIgnore: true*/ gitDir, "HEAD"), "utf8")
      .trim();
    const refMatch = /^ref:\s*(.+)$/.exec(headRaw);
    if (!refMatch) {
      const value = /^[0-9a-f]{7,40}$/i.test(headRaw) ? { git_commit: headRaw } : {};
      cachedGitMeta = { ts: now, value };
      return value;
    }
    const refRel = refMatch[1]!.trim();
    const branch = refRel.replace(/^refs\/heads\//, "");
    let commit: string | undefined;
    const refFile = path.join(/*turbopackIgnore: true*/ gitDir, ...refRel.split("/"));
    if (fs.existsSync(/*turbopackIgnore: true*/ refFile)) {
      commit = fs.readFileSync(/*turbopackIgnore: true*/ refFile, "utf8").trim();
    } else {
      const packed = path.join(/*turbopackIgnore: true*/ gitDir, "packed-refs");
      if (fs.existsSync(/*turbopackIgnore: true*/ packed)) {
        const lines = fs.readFileSync(/*turbopackIgnore: true*/ packed, "utf8").split(/\r?\n/);
        for (const line of lines) {
          if (!line || line.startsWith("#") || line.startsWith("^")) continue;
          const [sha, name] = line.trim().split(/\s+/);
          if (name === refRel && sha) {
            commit = sha;
            break;
          }
        }
      }
    }
    const value = {
      ...(commit ? { git_commit: commit } : {}),
      ...(branch ? { git_branch: branch } : {}),
    };
    cachedGitMeta = { ts: now, value };
    return value;
  } catch {
    cachedGitMeta = { ts: now, value: {} };
    return {};
  }
}

export function readPinionVersion(): string {
  try {
    const pkgPath = path.resolve(/*turbopackIgnore: true*/ process.cwd(), "package.json");
    const parsed = JSON.parse(fs.readFileSync(/*turbopackIgnore: true*/ pkgPath, "utf8")) as {
      version?: string;
    };
    return parsed.version?.trim() || "unknown";
  } catch {
    return "unknown";
  }
}

export function readRedactedRoleAndCotSettings(
  db?: PinionDb | null,
  piHomeDir?: string,
): {
  role_models_redacted?: Record<string, unknown>;
  cot_guard_config?: Record<string, unknown>;
  harness_config?: Record<string, unknown>;
  advisor_config?: Record<string, unknown>;
} {
  const out: {
    role_models_redacted?: Record<string, unknown>;
    cot_guard_config?: Record<string, unknown>;
    harness_config?: Record<string, unknown>;
    advisor_config?: Record<string, unknown>;
  } = {};

  let advisorGlobalFromDb: boolean | undefined;
  let roleModelsFromDb: ReturnType<typeof sanitizeRoleModelsMap> | undefined;

  if (db) {
    try {
      const rows = db.select().from(settingsTable).all();
      for (const row of rows) {
        if (row.key === AGENT_ROLE_MODELS_KEY && row.value) {
          try {
            roleModelsFromDb = sanitizeRoleModelsMap(JSON.parse(row.value));
            out.role_models_redacted = sanitizeAuditValue(roleModelsFromDb) as Record<
              string,
              unknown
            >;
          } catch {
            // ignore
          }
        } else if (row.key === AGENT_COT_CIRCUIT_BREAKER_KEY && row.value) {
          try {
            out.cot_guard_config = sanitizeAuditValue(JSON.parse(row.value)) as Record<
              string,
              unknown
            >;
          } catch {
            // ignore
          }
        } else if (row.key === AGENT_HARNESS_CONFIG_KEY && row.value) {
          try {
            out.harness_config = sanitizeAuditValue(
              sanitizeAgentHarnessConfig(JSON.parse(row.value)),
            ) as Record<string, unknown>;
          } catch {
            // ignore
          }
        } else if (row.key === AGENT_ADVISOR_GLOBAL_ENABLED_KEY && row.value) {
          try {
            const parsed = JSON.parse(row.value) as unknown;
            if (typeof parsed === "boolean") advisorGlobalFromDb = parsed;
            else if (
              parsed &&
              typeof parsed === "object" &&
              typeof (parsed as { enabled?: unknown }).enabled === "boolean"
            ) {
              advisorGlobalFromDb = (parsed as { enabled: boolean }).enabled;
            }
          } catch {
            const trimmed = row.value.trim().toLowerCase();
            if (trimmed === "true" || trimmed === "1") advisorGlobalFromDb = true;
            else if (trimmed === "false" || trimmed === "0") advisorGlobalFromDb = false;
          }
        }
      }
    } catch {
      // ignore DB errors cleanly
    }
  }

  // Build redacted advisor_config from DB role advisor bindings + global switch when present
  const advisorRolesFromDb: Record<string, unknown> = {};
  if (roleModelsFromDb) {
    for (const [role, pref] of Object.entries(roleModelsFromDb)) {
      if (pref?.advisor) {
        advisorRolesFromDb[role] = pref.advisor;
      }
    }
  }
  if (advisorGlobalFromDb !== undefined || Object.keys(advisorRolesFromDb).length > 0) {
    out.advisor_config = sanitizeAuditValue({
      version: 1,
      globalEnabled: advisorGlobalFromDb ?? false,
      roles: advisorRolesFromDb,
    }) as Record<string, unknown>;
  }

  // Fallback to pi-home runtime JSON files when absent from DB (always redacted)
  if (piHomeDir) {
    if (!out.harness_config) {
      const harnessPath = path.join(
        /*turbopackIgnore: true*/ piHomeDir,
        AGENT_HARNESS_CONFIG_FILENAME,
      );
      if (fs.existsSync(/*turbopackIgnore: true*/ harnessPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(/*turbopackIgnore: true*/ harnessPath, "utf8"));
          out.harness_config = sanitizeAuditValue(parsed) as Record<string, unknown>;
        } catch {
          // ignore
        }
      }
    }
    if (!out.advisor_config) {
      const advisorPath = path.join(
        /*turbopackIgnore: true*/ piHomeDir,
        AGENT_ADVISOR_CONFIG_FILENAME,
      );
      if (fs.existsSync(/*turbopackIgnore: true*/ advisorPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(/*turbopackIgnore: true*/ advisorPath, "utf8"));
          out.advisor_config = sanitizeAuditValue(parsed) as Record<string, unknown>;
        } catch {
          // ignore
        }
      }
    }
  }

  return out;
}

export function findAllJsonlFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(/*turbopackIgnore: true*/ dir)) return out;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(/*turbopackIgnore: true*/ dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    const full = path.join(/*turbopackIgnore: true*/ dir, ent.name);
    if (ent.isDirectory()) {
      findAllJsonlFiles(full, out);
    } else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
      out.push(full);
    }
  }
  return out;
}

export function resolveProjectNameFromCwd(cwd: string): string {
  if (!cwd || cwd === "(unknown)") return "unknown";
  try {
    const metaPath = path.join(/*turbopackIgnore: true*/ cwd, ".eda-project.json");
    if (fs.existsSync(/*turbopackIgnore: true*/ metaPath)) {
      const parsed = JSON.parse(fs.readFileSync(/*turbopackIgnore: true*/ metaPath, "utf8")) as {
        name?: string;
      };
      if (parsed?.name?.trim()) return parsed.name.trim();
    }
  } catch {
    // ignore
  }
  const base = path.basename(/*turbopackIgnore: true*/ cwd) || cwd;
  return /^[0-9a-f]{32,64}$/i.test(base) ? `工程-${base.slice(0, 8)}` : base;
}

function inferDomainFromRole(role: string, rawDomain?: string | null): AuditDomain {
  const d = (rawDomain ?? "").trim().toLowerCase();
  if (d === "pcb" || d === "sch") return d;
  const r = role.trim().toLowerCase();
  if (r.startsWith("pcb_")) return "pcb";
  if (["orchestrator", "selection", "library", "script", "audit"].includes(r)) return "sch";
  return "unknown";
}

export function inferRoleAndDomainFromTools(
  rawRole: string | null | undefined,
  rawDomain: string | null | undefined,
  tools: Record<string, { calls: number }>,
): { role: string; domain: AuditDomain } {
  let role = (rawRole ?? "").trim();
  let domain = inferDomainFromRole(role, rawDomain);

  if (domain === "unknown") {
    let pcbCalls = 0;
    let schCalls = 0;
    for (const [name, slice] of Object.entries(tools)) {
      if (name.startsWith("eda_pcb_")) pcbCalls += slice.calls;
      else if (
        name.startsWith("eda_sch_") ||
        name.startsWith("eda_lib_") ||
        name === "eda_drc_check" ||
        name === "eda_render_schematic" ||
        name === "search_parts" ||
        name === "query_parts_catalog" ||
        name === "search_design_schemes" ||
        name === "save_plan"
      ) {
        schCalls += slice.calls;
      }
    }
    if (pcbCalls > schCalls && pcbCalls > 0) domain = "pcb";
    else if (schCalls > 0) domain = "sch";
  }

  if (!role || role === "general") {
    if (domain === "pcb") {
      if (tools.eda_pcb_patch || tools.eda_pcb_dfm_check || tools.eda_pcb_simulate || tools.eda_pcb_full_audit) {
        role = "pcb_review";
      } else if (tools.eda_pcb_block_build && !tools.eda_pcb_block_pack) {
        role = "pcb_layout";
      } else {
        role = "pcb_floorplan";
      }
    } else if (domain === "sch") {
      if (tools.eda_sch_place || tools.eda_sch_connect) role = "script";
      else if (tools.eda_lib_build_device || tools.eda_lib_build_symbol || tools.eda_lib_build_footprint) role = "library";
      else if (tools.eda_sch_audit) role = "audit";
      else if (tools.search_parts || tools.query_parts_catalog || tools.fetch_datasheet) role = "selection";
      else if (tools.save_plan || tools.update_plan || tools.dispatch_subsession) role = "orchestrator";
    }
  }

  return { role: role || "general", domain };
}

export function collectSessionTree(opts: {
  db?: PinionDb | null;
  piHomeDir?: string;
  sessionId: string;
  scope: AuditExportScope;
}): ResolvedSessionSource[] {
  const piHome = opts.piHomeDir?.trim() || resolveAuditPiHome();
  const dbRows = opts.db
    ? opts.db.select().from(sessionsTable).all()
    : [];

  const byId = new Map(dbRows.map((r) => [r.id, r]));
  const byPiId = new Map<string, (typeof dbRows)[number]>();
  for (const r of dbRows) {
    if (r.piSessionId) byPiId.set(r.piSessionId, r);
  }

  const targetRow = byId.get(opts.sessionId) ?? byPiId.get(opts.sessionId);

  // Fallback for JSONL-only historical sessions (not in Pinion SQLite)
  if (!targetRow) {
    const sessionsRoot = path.join(/*turbopackIgnore: true*/ piHome, "sessions");
    const files = findAllJsonlFiles(sessionsRoot);
    for (const fp of files) {
      const key = normPathKey(fp);
      const matchByKey = key === normPathKey(opts.sessionId);
      const matchByUuid = fp.toLowerCase().includes(opts.sessionId.toLowerCase());
      if (!matchByKey && !matchByUuid) continue;
      try {
        const stat = fs.statSync(/*turbopackIgnore: true*/ fp);
        const raw = fs.readFileSync(/*turbopackIgnore: true*/ fp, "utf8");
        const rec = parseSessionJsonlText(raw, {
          filePath: fp,
          mtimeMs: stat.mtimeMs,
          size: stat.size,
        });
        if (
          matchByKey ||
          rec.piSessionId === opts.sessionId ||
          path.basename(fp, ".jsonl") === opts.sessionId
        ) {
          const inferred = inferRoleAndDomainFromTools(null, null, rec.tools);
          return [
            {
              sessionId: rec.piSessionId || opts.sessionId,
              piSessionId: rec.piSessionId,
              parentSessionId: null,
              depth: 0,
              name: rec.sessionNameFromLog || path.basename(fp, ".jsonl"),
              cwd: rec.cwdFromLog || "(unknown)",
              designDomain: inferred.domain,
              agentRole: inferred.role,
              targetPage: null,
              provider: null,
              modelId: null,
              thinkingLevel: null,
              createdAt: rec.startedAt,
              updatedAt: rec.updatedAt,
              jsonlPath: fp,
            },
          ];
        }
      } catch {
        // continue
      }
    }
    return [];
  }

  // Determine root node for tree scope
  let rootRow = targetRow;
  if (opts.scope === "tree") {
    const visited = new Set<string>([rootRow.id]);
    while (rootRow.parentSessionId && byId.has(rootRow.parentSessionId) && !visited.has(rootRow.parentSessionId)) {
      rootRow = byId.get(rootRow.parentSessionId)!;
      visited.add(rootRow.id);
    }
  }

  const childrenByParent = new Map<string, Array<(typeof dbRows)[number]>>();
  for (const r of dbRows) {
    if (!r.parentSessionId) continue;
    const list = childrenByParent.get(r.parentSessionId) ?? [];
    list.push(r);
    childrenByParent.set(r.parentSessionId, list);
  }
  for (const list of childrenByParent.values()) {
    list.sort((a, b) => a.createdAt - b.createdAt || a.name.localeCompare(b.name));
  }

  // Pre-index pi JSONL files only if a row lacks `piSessionFile`
  let piFilesByUuid: Map<string, string> | null = null;
  const resolveJsonlPath = (r: (typeof dbRows)[number]): string | null => {
    if (r.piSessionFile && fs.existsSync(/*turbopackIgnore: true*/ r.piSessionFile)) {
      return r.piSessionFile;
    }
    if (!r.piSessionId) return null;
    if (!piFilesByUuid) {
      piFilesByUuid = new Map();
      const files = findAllJsonlFiles(path.join(/*turbopackIgnore: true*/ piHome, "sessions"));
      for (const fp of files) {
        const m = /_([0-9a-f-]{16,})\.jsonl$/i.exec(fp);
        if (m?.[1]) piFilesByUuid.set(m[1].toLowerCase(), fp);
      }
    }
    return piFilesByUuid.get(r.piSessionId.toLowerCase()) ?? null;
  };

  const result: ResolvedSessionSource[] = [];
  const seen = new Set<string>();

  const walk = (row: (typeof dbRows)[number], depth: number) => {
    if (seen.has(row.id)) return;
    seen.add(row.id);
    const role = (row.agentRole ?? "general").trim() || "general";
    result.push({
      sessionId: row.id,
      piSessionId: row.piSessionId ?? null,
      parentSessionId: row.parentSessionId ?? null,
      depth,
      name: row.name,
      cwd: row.cwd,
      designDomain: inferDomainFromRole(role, row.designDomain),
      agentRole: role,
      targetPage: row.targetPage ?? null,
      provider: row.provider ?? null,
      modelId: row.modelId ?? null,
      thinkingLevel: row.thinkingLevel ?? null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      jsonlPath: resolveJsonlPath(row),
    });
    if (opts.scope === "tree") {
      for (const child of childrenByParent.get(row.id) ?? []) {
        walk(child, depth + 1);
      }
    }
  };

  walk(opts.scope === "tree" ? rootRow : targetRow, 0);
  return result;
}
