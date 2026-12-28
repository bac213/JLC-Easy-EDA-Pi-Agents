import { getDb } from "@/lib/db";
import { mapControlError } from "@/lib/api";
import {
  buildSessionAuditBundle,
  type AuditExportFormat,
  type AuditExportScope,
} from "@/lib/audit/bundle";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function parseFormat(raw: string | null): AuditExportFormat {
  const v = (raw ?? "zip").trim().toLowerCase();
  if (v === "html" || v === "json") return v;
  return "zip";
}

function parseScope(raw: string | null): AuditExportScope {
  return (raw ?? "tree").trim().toLowerCase() === "single" ? "single" : "tree";
}

function asciiFallbackName(fileName: string): string {
  const safe = fileName.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return safe || "eda-audit-export.zip";
}

/**
 * Download a tamper-evident Audit & Repro Bundle (`.zip`), standalone offline
 * interactive Audit Report (`.html`), or structured timeline + replay JSON
 * (`.json`) for a single session or its full parent-child multi-agent tree.
 * Pure read: never spawns Pi.
 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  try {
    const url = new URL(req.url);
    const format = parseFormat(url.searchParams.get("format"));
    const scope = parseScope(url.searchParams.get("scope"));
    const includeArtifacts = url.searchParams.get("includeArtifacts") !== "0";
    const includeMedia = url.searchParams.get("includeMedia") !== "0";
    const includeDatasheets = url.searchParams.get("includeDatasheets") === "1";

    let db = null;
    try {
      db = await getDb();
    } catch {
      // Allow JSONL-only export even if SQLite DB isn't initialized yet
    }

    const built = buildSessionAuditBundle({
      db,
      sessionId: id,
      scope,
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
    if (err instanceof Error && err.message.startsWith("Session not found")) {
      return Response.json({ ok: false, error: err.message }, { status: 404 });
    }
    return mapControlError(err);
  }
}
