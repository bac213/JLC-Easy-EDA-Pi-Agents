import { NextResponse } from "next/server";
import { proxyJson } from "@/lib/eda/daemon-proxy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Thin proxy over `GET /api/eda/environment` (daemon M1).
 *
 * Reports the 嘉立创 EDA run mode (`online` / `half_offline` / `offline`), the
 * half-offline `.eprj3` projects on disk and the newest online `.zip` backups.
 * A stopped daemon answers with an empty, non-error snapshot so the sidebar
 * and the migration modal keep rendering.
 */
const OFFLINE_ENVIRONMENT = {
  ok: true,
  daemonOnline: false,
  runMode: "unknown",
  localEprj3Projects: [],
  onlineBackups: [],
} as const;

export async function GET(req: Request) {
  const refresh = new URL(req.url).searchParams.get("refresh") === "1";
  const suffix = refresh ? "?refresh=1" : "";
  const res = await proxyJson(`/api/eda/environment${suffix}`, { method: "GET" }, OFFLINE_ENVIRONMENT);
  if (!res.ok) return NextResponse.json(OFFLINE_ENVIRONMENT);
  return res;
}
