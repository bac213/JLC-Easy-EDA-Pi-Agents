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

/**
 * 代理子电路模块库：
 * - GET  -> /api/knowledge/modules
 * - POST { action: "seed" | "search" | "instantiate" | "ingest" } -> 对应 daemon 接口
 */
export async function GET(req: Request) {
  const search = new URL(req.url).search;
  try {
    const res = await fetch(`${daemonUrl()}/api/knowledge/modules${search}`, {
      cache: "no-store",
      signal: AbortSignal.timeout(PROXY_TIMEOUT_MS),
    });
    const data = (await res.json().catch(() => ({}))) as unknown;
    return NextResponse.json(data, { status: res.status });
  } catch (err) {
    return offline(err);
  }
}

export async function POST(req: Request) {
  const body = await readJson<Record<string, unknown>>(req);
  const action = typeof body.action === "string" ? body.action.trim() : "ingest";
  const endpoint =
    action === "seed"
      ? "/api/knowledge/modules/seed"
      : action === "search"
        ? "/api/knowledge/modules/search"
        : action === "instantiate"
          ? "/api/knowledge/modules/instantiate"
          : "/api/knowledge/modules/ingest";
  const payload = { ...body };
  delete payload.action;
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
