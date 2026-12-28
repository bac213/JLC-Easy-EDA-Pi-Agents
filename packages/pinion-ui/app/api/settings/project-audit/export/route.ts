import { getDb } from "@/lib/db";
import { mapControlError } from "@/lib/api";
import { buildProjectAuditBundle, type AuditExportFormat } from "@/lib/audit/bundle";
import { normalizeAuditDomainFilter, normalizeAuditTimeRange } from "@/lib/audit/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function parseFormat(raw: string | null): AuditExportFormat {
  const v = (raw ?? "zip").trim().toLowerCase();
  if (v === "html" || v === "json") return v;
  return "zip";
}

function asciiFallbackName(fileName: string): string {
  const safe = fileName.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return safe || "eda-project-audit.zip";
}

/**
 * Download a project-wide Audit & Repro Bundle (`.zip` / `.html` / `.json`)
 * aggregating all filtered sessions, daemon hash-chained `ops-ledger.jsonl`,
 * deterministic replay plan, repro-case baseline, and `.eda-agent/` artifacts.
 */
export async function GET(req: Request) {
  try {
    const url = new URL(req.url);
    const projectKey = (url.searchParams.get("project") ?? "").trim();
    const range = normalizeAuditTimeRange(url.searchParams.get("range"));
    const domain = normalizeAuditDomainFilter(url.searchParams.get("domain"));
    const format = parseFormat(url.searchParams.get("format"));
    const includeArtifacts = url.searchParams.get("includeArtifacts") !== "0";
    const includeMedia = url.searchParams.get("includeMedia") !== "0";
    const includeDatasheets = url.searchParams.get("includeDatasheets") === "1";

    let db = null;
    try {
      db = await getDb();
    } catch {
      // Allow JSONL-only export if DB is not initialized yet
    }

    const built = buildProjectAuditBundle({
      db,
      projectKey,
      domain,
      range,
      format,
      includeArtifacts,
      includeMedia,
      includeDatasheets,
    });

    const headers: Record<string, string> = {
      "Content-Type": built.contentType,
      "Content-Length": String(built.body.length),
      "Content-Disposition": `attachment; filename="${asciiFallbackName(built.fileName)}"; filename*=UTF-8''${encodeURIComponent(built.fileName)}`,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Eda-Audit-Bundle-Id": built.manifest.bundle_id,
      "X-Eda-Audit-Ledger-Valid": String(built.manifest.ledger_verification.valid),
    };
    if (format === "html") {
      headers["Content-Security-Policy"] = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:;";
    }

    return new Response(new Uint8Array(built.body), { status: 200, headers });
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("No matching sessions")) {
      return Response.json({ ok: false, error: err.message }, { status: 404 });
    }
    return mapControlError(err);
  }
}
