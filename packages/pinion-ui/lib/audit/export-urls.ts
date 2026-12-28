/**
 * Client-safe URL builders for Auditable & Reproducible Export routes.
 * (Zero `node:*`, zero `bun:*`, zero `next/server` imports.)
 */
import type { AuditDomainFilter, AuditTimeRange } from "./types";

export type AuditExportFormat = "zip" | "html" | "json";
export type AuditExportScope = "tree" | "single";

export interface SessionAuditExportQuery {
  format?: AuditExportFormat;
  scope?: AuditExportScope;
  includeArtifacts?: boolean;
  includeMedia?: boolean;
  includeDatasheets?: boolean;
}

export interface ProjectAuditExportQuery {
  project?: string;
  range?: AuditTimeRange;
  domain?: AuditDomainFilter;
  format?: AuditExportFormat;
  includeArtifacts?: boolean;
  includeMedia?: boolean;
  includeDatasheets?: boolean;
}

export function sessionAuditExportUrl(
  sessionId: string,
  opts: SessionAuditExportQuery = {},
): string {
  const q = new URLSearchParams();
  q.set("format", opts.format ?? "zip");
  q.set("scope", opts.scope ?? "tree");
  if (opts.includeArtifacts === false) q.set("includeArtifacts", "0");
  if (opts.includeMedia === false) q.set("includeMedia", "0");
  if (opts.includeDatasheets === true) q.set("includeDatasheets", "1");
  return `/api/sessions/${encodeURIComponent(sessionId)}/audit-export?${q.toString()}`;
}

export function projectAuditExportUrl(opts: ProjectAuditExportQuery = {}): string {
  const q = new URLSearchParams();
  if (opts.project) q.set("project", opts.project);
  if (opts.range && opts.range !== "all") q.set("range", opts.range);
  if (opts.domain && opts.domain !== "all") q.set("domain", opts.domain);
  q.set("format", opts.format ?? "zip");
  if (opts.includeArtifacts === false) q.set("includeArtifacts", "0");
  if (opts.includeMedia === false) q.set("includeMedia", "0");
  if (opts.includeDatasheets === true) q.set("includeDatasheets", "1");
  return `/api/settings/project-audit/export?${q.toString()}`;
}
