import { NextResponse } from "next/server";
import { readJson } from "@/lib/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PROXY_TIMEOUT_MS = 30_000;

type Params = { params: Promise<{ lcscId: string }> };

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

export async function GET(_req: Request, { params }: Params) {
  const { lcscId } = await params;
  try {
    const res = await fetch(`${daemonUrl()}/api/memory/parts/${encodeURIComponent(lcscId)}`, {
      cache: "no-store",
      signal: AbortSignal.timeout(PROXY_TIMEOUT_MS),
    });
    const data = (await res.json().catch(() => ({}))) as unknown;
    return NextResponse.json(data, { status: res.status });
  } catch (err) {
    return offline(err);
  }
}

export async function PATCH(req: Request, { params }: Params) {
  const { lcscId } = await params;
  const body = await readJson<Record<string, unknown>>(req);
  try {
    const res = await fetch(`${daemonUrl()}/api/memory/parts/${encodeURIComponent(lcscId)}`, {
      method: "PATCH",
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

export async function DELETE(_req: Request, { params }: Params) {
  const { lcscId } = await params;
  try {
    const res = await fetch(`${daemonUrl()}/api/memory/parts/${encodeURIComponent(lcscId)}`, {
      method: "DELETE",
      cache: "no-store",
      signal: AbortSignal.timeout(PROXY_TIMEOUT_MS),
    });
    const data = (await res.json().catch(() => ({}))) as unknown;
    return NextResponse.json(data, { status: res.status });
  } catch (err) {
    return offline(err);
  }
}
