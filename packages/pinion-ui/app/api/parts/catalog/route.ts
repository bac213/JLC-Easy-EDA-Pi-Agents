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
 * 代理离线立创参数库检索（/api/parts/query）与同品类选型雷达（/api/parts/radar），
 * 让 Pinion UI 的物料库弹窗可以直接检索 14,000+ 颗 lcsc-catalog.db 物料并查看雷达近邻。
 */
export async function POST(req: Request) {
  const body = await readJson<Record<string, unknown>>(req);
  const endpoint = body.action === "radar" ? "/api/parts/radar" : "/api/parts/query";
  try {
    const res = await fetch(`${daemonUrl()}${endpoint}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      cache: "no-store",
      signal: AbortSignal.timeout(PROXY_TIMEOUT_MS),
    });
    const data = (await res.json().catch(() => ({}))) as unknown;
    return NextResponse.json(data, { status: res.status });
  } catch (err) {
    return offline(err);
  }
}
