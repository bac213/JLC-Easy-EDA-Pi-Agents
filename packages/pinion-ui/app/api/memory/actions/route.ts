import { NextResponse } from "next/server";
import { readJson } from "@/lib/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PROXY_TIMEOUT_MS = 60_000;

function daemonUrl(): string {
  return (process.env.EDA_DAEMON_URL?.trim() || "http://127.0.0.1:49620").replace(/\/+$/, "");
}

function offline(err: unknown): NextResponse {
  return NextResponse.json(
    {
      ok: false,
      daemonOffline: true,
      error: `守护进程未连接（${daemonUrl()}）：${err instanceof Error ? err.message : String(err)}`,
    },
    { status: 503 },
  );
}

type ActionName =
  | "stats"
  | "reindex"
  | "compact"
  | "prune_spaces"
  | "catalog_reindex"
  | "catalog_reindex_status";

const ACTIONS: Record<ActionName, { method: "GET" | "POST"; path: string }> = {
  stats: { method: "GET", path: "/api/memory/stats" },
  reindex: { method: "POST", path: "/api/memory/reindex" },
  compact: { method: "POST", path: "/api/memory/compact" },
  prune_spaces: { method: "POST", path: "/api/memory/prune-spaces" },
  catalog_reindex: { method: "POST", path: "/api/memory/catalog-reindex" },
  catalog_reindex_status: { method: "GET", path: "/api/memory/catalog-reindex/status" },
};

export async function POST(req: Request) {
  const body = await readJson<{
    action?: string;
    maxSpaces?: number;
    rebuildSeries?: boolean;
    force?: boolean;
    batchSize?: number;
  }>(req);
  const action = (body.action ?? "") as ActionName;
  const target = ACTIONS[action];
  if (!target) {
    return NextResponse.json(
      { ok: false, error: `Unknown memory action: ${String(body.action)}` },
      { status: 400 },
    );
  }

  const init: RequestInit = {
    method: target.method,
    cache: "no-store",
    signal: AbortSignal.timeout(PROXY_TIMEOUT_MS),
  };
  if (target.method === "POST") {
    init.headers = { "Content-Type": "application/json" };
    init.body = JSON.stringify(
      action === "prune_spaces" && typeof body.maxSpaces === "number"
        ? { maxSpaces: body.maxSpaces }
        : action === "catalog_reindex"
          ? {
              rebuildSeries: body.rebuildSeries === true,
              force: body.force === true,
              ...(typeof body.batchSize === "number" ? { batchSize: body.batchSize } : {}),
            }
          : {},
    );
  }

  try {
    const res = await fetch(`${daemonUrl()}${target.path}`, init);
    const data = (await res.json().catch(() => ({}))) as unknown;
    return NextResponse.json(data, { status: res.status });
  } catch (err) {
    return offline(err);
  }
}
