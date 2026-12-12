import { NextResponse } from "next/server";
import { proxyJson } from "@/lib/eda/daemon-proxy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Thin proxy over the EDA-aware git helpers (M2-A).
 *
 *   `GET ?kind=history&projectDir=...&limit=30`
 *     → `${DAEMON_BASE}/api/eda/eprj3/git/history?…`
 *   `GET ?kind=diff&projectDir=...&baseRef=...&headRef=...&relPath=...`
 *     → `${DAEMON_BASE}/api/eda/eprj3/git/diff?…`
 *
 * `kind` picks the daemon path and is not forwarded, mirroring the M1
 * migration/workspace routes.
 */
const OFFLINE_HISTORY = {
  ok: false,
  isGit: false,
  daemonOnline: false,
  branch: null,
  headHash: null,
  dirty: false,
  commits: [],
} as const;

const OFFLINE_DIFF = {
  ok: false,
  isGit: false,
  daemonOnline: false,
  baseRef: null,
  headRef: null,
  files: [],
} as const;

export async function GET(req: Request) {
  const params = new URL(req.url).searchParams;
  const kind = params.get("kind") ?? "history";
  const projectDir = params.get("projectDir")?.trim() ?? "";
  if (!projectDir) {
    return NextResponse.json(
      { ...(kind === "diff" ? OFFLINE_DIFF : OFFLINE_HISTORY), error: "projectDir is required" },
      { status: 400 },
    );
  }

  if (kind === "diff") {
    const query = new URLSearchParams({ projectDir });
    for (const key of ["baseRef", "headRef", "relPath"] as const) {
      const value = params.get(key)?.trim();
      if (value) query.set(key, value);
    }
    return proxyJson(
      `/api/eda/eprj3/git/diff?${query.toString()}`,
      { method: "GET" },
      OFFLINE_DIFF,
    );
  }

  if (kind !== "history") {
    return NextResponse.json(
      { ok: false, error: `Unknown git kind: ${kind}` },
      { status: 400 },
    );
  }

  const limitRaw = Number.parseInt(params.get("limit") ?? "", 10);
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 200) : 30;
  const query = new URLSearchParams({ projectDir, limit: String(limit) }).toString();
  return proxyJson(`/api/eda/eprj3/git/history?${query}`, { method: "GET" }, OFFLINE_HISTORY);
}
