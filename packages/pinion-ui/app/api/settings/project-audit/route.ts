import { getDb } from "@/lib/db";
import { mapControlError, ok } from "@/lib/api";
import { scanProjectAudit } from "@/lib/audit/scanner";
import {
  normalizeAuditDomainFilter,
  normalizeAuditTimeRange,
} from "@/lib/audit/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  try {
    const url = new URL(req.url);
    const projectKey = (url.searchParams.get("project") ?? "").trim();
    const range = normalizeAuditTimeRange(url.searchParams.get("range"));
    const domain = normalizeAuditDomainFilter(url.searchParams.get("domain"));
    const forceRescan = url.searchParams.get("refresh") === "1";

    let db = null;
    try {
      db = await getDb();
    } catch {
      // Allow JSONL-only audit even if SQLite DB isn't initialized yet
    }

    const report = scanProjectAudit({
      db,
      projectKey,
      range,
      domain,
      forceRescan,
    });

    return ok(report);
  } catch (err) {
    return mapControlError(err);
  }
}
