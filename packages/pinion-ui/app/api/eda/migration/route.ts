import { NextResponse } from "next/server";
import { readJson } from "@/lib/api";
import { jsonInit, proxyJson } from "@/lib/eda/daemon-proxy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Thin proxy over the daemon's migration workbench (M1).
 *
 *   GET    → `/api/eda/migration/state`
 *   POST   → `export-online` | `stage-backups` | `import-eprj3`
 *   DELETE → `/api/eda/migration/staging` (drop the staging queue)
 *
 * The `action` field stays in Pinion: it selects the daemon path and is not
 * forwarded, so each daemon endpoint only sees its own payload.
 */
const ACTIONS: Record<string, string> = {
  "export-online": "/api/eda/migration/export-online",
  "stage-backups": "/api/eda/migration/stage-backups",
  "import-eprj3": "/api/eda/migration/import-eprj3",
};

const OFFLINE_STATE = {
  ok: true,
  daemonOnline: false,
  stagingDir: null,
  targetDefaultDir: null,
  manifest: { items: [] },
  items: [],
} as const;

const OFFLINE_RESULT = {
  ok: false,
  daemonOnline: false,
  imported: 0,
  skipped: 0,
  failed: 0,
} as const;

export async function GET() {
  return proxyJson("/api/eda/migration/state", { method: "GET" }, OFFLINE_STATE);
}

export async function POST(req: Request) {
  const body = await readJson<Record<string, unknown>>(req);
  const action = typeof body.action === "string" ? body.action : "";
  const path = ACTIONS[action];
  if (!path) {
    return NextResponse.json(
      { ok: false, error: `Unknown migration action: ${action || "(missing)"}` },
      { status: 400 },
    );
  }
  const payload: Record<string, unknown> = { ...body };
  delete payload.action;
  // Batch cloud export / local import can process dozens of projects sequentially (~2-5s each).
  const timeoutMs =
    action === "export-online" || action === "import-eprj3" ? 30 * 60_000 : 30_000;
  return proxyJson(path, jsonInit("POST", payload), OFFLINE_RESULT, timeoutMs);
}

export async function DELETE(req: Request) {
  const raw = await req.text().catch(() => "");
  let payload: Record<string, unknown> = { clearAll: true };
  if (raw.trim()) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      }
    } catch {
      /* fall back to clearAll */
    }
  }
  return proxyJson("/api/eda/migration/staging", jsonInit("DELETE", payload), OFFLINE_RESULT);
}
