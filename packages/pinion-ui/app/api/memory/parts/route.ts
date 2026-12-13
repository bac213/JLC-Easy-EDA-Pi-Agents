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
 * 代理统一器件库的私有资产列表（GET /api/memory/parts）、
 * 混合 RAG 语义检索（POST mode="search" -> /api/memory/parts/search）
 * 与单颗/批量录入（POST -> /api/memory/parts）。
 */
export async function GET(req: Request) {
  const search = new URL(req.url).search;
  try {
    const res = await fetch(`${daemonUrl()}/api/memory/parts${search}`, {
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
  const isSearch = body.mode === "search";
  const endpoint = isSearch ? "/api/memory/parts/search" : "/api/memory/parts";
  const payload = { ...body };
  if (isSearch) delete payload.mode;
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
