import { NextResponse } from "next/server";
import { resolveControlSecret } from "@/lib/pi/identityClient";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PROXY_TIMEOUT_MS = 15_000;

function daemonUrl(): string {
  return (process.env.EDA_DAEMON_URL?.trim() || "http://127.0.0.1:49620").replace(/\/+$/, "");
}

function buildDaemonHeaders(): Record<string, string> {
  const headers: Record<string, string> = { "x-eda-caller": "human_ui" };
  const secret = resolveControlSecret();
  if (secret) headers["x-eda-control-secret"] = secret;
  return headers;
}

/**
 * 只读代理蒸馏 RAG 包浏览接口：
 * GET /api/knowledge/distilled?collection=submodules|schemes&query=&domain=&l2=&id=&limit=&offset=
 */
export async function GET(req: Request) {
  const search = new URL(req.url).search;
  try {
    const res = await fetch(`${daemonUrl()}/api/knowledge/distilled${search}`, {
      headers: buildDaemonHeaders(),
      cache: "no-store",
      signal: AbortSignal.timeout(PROXY_TIMEOUT_MS),
    });
    const data = (await res.json().catch(() => ({}))) as unknown;
    return NextResponse.json(data, { status: res.status });
  } catch (err) {
    return NextResponse.json(
      {
        ok: false,
        daemonOffline: true,
        error: `守护进程未连接（${daemonUrl()}）：${err instanceof Error ? err.message : String(err)}`,
      },
      { status: 503 },
    );
  }
}
