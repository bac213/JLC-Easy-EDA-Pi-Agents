import fs from "node:fs";
import path from "node:path";
import { sessions as sessionsTable } from "@/lib/db/schema";
import { rangeCutoffMs, type AuditDomainFilter, type AuditTimeRange } from "../types";
import { parseSessionJsonlText, resolveAuditPiHome } from "../scanner";
import { assembleAuditBundle } from "./assemble";
import {
  collectSessionTree,
  findAllJsonlFiles,
  inferRoleAndDomainFromTools,
  normPathKey,
} from "./discovery";
import type {
  AuditExportFormat,
  AuditExportScope,
  BuiltAuditExport,
  PinionDb,
  ResolvedSessionSource,
} from "./types";

// ============================================================================
// 8. Public Entry Points (Session / Tree Export & Project Export)
// ============================================================================

export function buildSessionAuditBundle(opts: {
  db?: PinionDb | null;
  piHomeDir?: string;
  sessionId: string;
  scope?: AuditExportScope;
  format?: AuditExportFormat;
  includeArtifacts?: boolean;
  includeMedia?: boolean;
  includeDatasheets?: boolean;
}): BuiltAuditExport {
  const scope = opts.scope ?? "tree";
  const sessions = collectSessionTree({
    db: opts.db,
    piHomeDir: opts.piHomeDir,
    sessionId: opts.sessionId,
    scope,
  });
  if (sessions.length === 0) {
    throw new Error(`Session not found for audit export: ${opts.sessionId}`);
  }
  return assembleAuditBundle({
    scope: scope === "tree" ? "session_tree" : "session_single",
    sessions,
    db: opts.db,
    piHomeDir: opts.piHomeDir,
    format: opts.format ?? "zip",
    includeArtifacts: opts.includeArtifacts !== false,
    includeMedia: opts.includeMedia !== false,
    includeDatasheets: opts.includeDatasheets === true,
  });
}

export function buildProjectAuditBundle(opts: {
  db?: PinionDb | null;
  piHomeDir?: string;
  projectKey?: string;
  domain?: AuditDomainFilter;
  range?: AuditTimeRange;
  format?: AuditExportFormat;
  includeArtifacts?: boolean;
  includeMedia?: boolean;
  includeDatasheets?: boolean;
  nowMs?: number;
}): BuiltAuditExport {
  const piHome = opts.piHomeDir?.trim() || resolveAuditPiHome();
  const dbRows = opts.db ? opts.db.select().from(sessionsTable).all() : [];
  const cutoff = rangeCutoffMs(opts.range ?? "all", opts.nowMs ?? Date.now());
  const domainFilter = opts.domain ?? "all";
  const targetProjKey = (opts.projectKey ?? "").trim().toLowerCase();

  // Map all JSONL files under piHome/sessions + SQLite sessions
  const dbByFile = new Map<string, (typeof dbRows)[number]>();
  const dbByPiId = new Map<string, (typeof dbRows)[number]>();
  for (const r of dbRows) {
    if (r.piSessionFile) dbByFile.set(normPathKey(r.piSessionFile), r);
    if (r.piSessionId) dbByPiId.set(r.piSessionId, r);
  }

  const fileMap = new Map<string, string>();
  for (const fp of findAllJsonlFiles(path.join(/*turbopackIgnore: true*/ piHome, "sessions"))) {
    fileMap.set(normPathKey(fp), fp);
  }
  for (const r of dbRows) {
    if (r.piSessionFile && fs.existsSync(/*turbopackIgnore: true*/ r.piSessionFile)) {
      fileMap.set(normPathKey(r.piSessionFile), r.piSessionFile);
    }
  }

  const resolved: ResolvedSessionSource[] = [];
  for (const [fKey, fp] of fileMap.entries()) {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(/*turbopackIgnore: true*/ fp);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.size === 0) continue;
    let rec;
    try {
      rec = parseSessionJsonlText(fs.readFileSync(/*turbopackIgnore: true*/ fp, "utf8"), {
        filePath: fp,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
      });
    } catch {
      continue;
    }
    if (
      rec.assistantTurns === 0 &&
      Object.keys(rec.tools).length === 0 &&
      rec.totalTokens === 0 &&
      (rec.advisorReviews ?? 0) === 0
    ) {
      continue;
    }

    const dbMeta = dbByFile.get(fKey) ?? (rec.piSessionId ? dbByPiId.get(rec.piSessionId) : undefined);
    const cwd = (dbMeta?.cwd || rec.cwdFromLog || "").trim() || "(unknown)";
    const projKey = normPathKey(cwd);
    if (targetProjKey && projKey !== targetProjKey) continue;

    const updatedAt = Math.max(dbMeta?.updatedAt ?? 0, rec.updatedAt);
    if (cutoff !== null && updatedAt < cutoff) continue;

    const inferred = inferRoleAndDomainFromTools(
      dbMeta?.agentRole ?? null,
      dbMeta?.designDomain ?? null,
      rec.tools,
    );
    const role = inferred.role;
    const dom = inferred.domain;
    if (domainFilter !== "all" && dom !== domainFilter) continue;

    resolved.push({
      sessionId: dbMeta?.id || rec.piSessionId || fKey,
      piSessionId: rec.piSessionId ?? dbMeta?.piSessionId ?? null,
      parentSessionId: dbMeta?.parentSessionId ?? null,
      depth: dbMeta?.parentSessionId ? 1 : 0,
      name: dbMeta?.name || rec.sessionNameFromLog || path.basename(fp, ".jsonl"),
      cwd,
      designDomain: dom,
      agentRole: role,
      targetPage: dbMeta?.targetPage ?? null,
      provider: dbMeta?.provider ?? null,
      modelId: dbMeta?.modelId ?? null,
      thinkingLevel: dbMeta?.thinkingLevel ?? null,
      createdAt: dbMeta?.createdAt ? Math.min(dbMeta.createdAt, rec.startedAt) : rec.startedAt,
      updatedAt,
      jsonlPath: fp,
    });
  }

  resolved.sort((a, b) => a.createdAt - b.createdAt || a.name.localeCompare(b.name));
  if (resolved.length === 0) {
    throw new Error("No matching sessions found for project audit export");
  }

  return assembleAuditBundle({
    scope: "project",
    sessions: resolved,
    db: opts.db,
    piHomeDir: piHome,
    format: opts.format ?? "zip",
    includeArtifacts: opts.includeArtifacts !== false,
    includeMedia: opts.includeMedia !== false,
    includeDatasheets: opts.includeDatasheets === true,
  });
}
