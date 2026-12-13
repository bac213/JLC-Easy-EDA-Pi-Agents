import { NextResponse } from "next/server";
import { readJson } from "@/lib/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PROXY_TIMEOUT_MS = 30_000;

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

const ALLOWED_SCOPES = new Set([
  "all",
  "private",
  "pinned",
  "verified",
  "candidate",
  "blacklisted",
]);

/**
 * 代理统一器件库检索（/api/parts/query）、同品类选型雷达（/api/parts/radar）与手册留档参数（/api/parts/datasheet-facts），
 * 支持统一 `parts-memory.db` 的 `scope`（all / private / pinned / verified / candidate / blacklisted）与全部过滤参数透传。
 */
export async function POST(req: Request) {
  const body = await readJson<Record<string, unknown>>(req);
  const action = typeof body.action === "string" ? body.action : "";
  const endpoint =
    action === "radar"
      ? "/api/parts/radar"
      : action === "datasheet_facts"
        ? "/api/parts/datasheet-facts"
        : "/api/parts/query";

  const payload: Record<string, unknown> = { ...body };
  if (endpoint === "/api/parts/query" || endpoint === "/api/parts/radar") {
    delete payload.action;
  } else if (endpoint === "/api/parts/datasheet-facts") {
    payload.action = typeof body.facts_action === "string" ? body.facts_action : "list";
    delete payload.facts_action;
  }

  if (endpoint === "/api/parts/query" && typeof payload.scope === "string") {
    const normalizedScope = payload.scope.trim().toLowerCase();
    if (ALLOWED_SCOPES.has(normalizedScope)) {
      payload.scope = normalizedScope;
    } else {
      delete payload.scope;
    }
  }

  try {
    const res = await fetch(`${daemonUrl()}${endpoint}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      cache: "no-store",
      signal: AbortSignal.timeout(PROXY_TIMEOUT_MS),
    });
    const data = (await res.json().catch(() => ({}))) as unknown;
    return NextResponse.json(data, { status: res.status });
  } catch (err) {
    return offline(err);
  }
}
