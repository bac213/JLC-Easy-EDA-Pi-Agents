import { NextResponse } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DAEMON_BASE = process.env.EDA_DAEMON_URL?.trim() || "http://127.0.0.1:49620";

export async function GET(req: Request) {
  try {
    const url = new URL(req.url);
    const force = url.searchParams.get("force") === "1";
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 12000);
    const res = await fetch(
      `${DAEMON_BASE}/api/eda/projects${force ? "?force=1" : ""}`,
      {
        signal: ctrl.signal,
        cache: "no-store",
      },
    );
    clearTimeout(timer);
    if (!res.ok) {
      return NextResponse.json({
        ok: true,
        connected: false,
        workspaceName: null,
        currentProjectUuid: null,
        projects: [],
      });
    }
    const data = await res.json();
    return NextResponse.json(data);
  } catch {
    return NextResponse.json({
      ok: true,
      connected: false,
      workspaceName: null,
      currentProjectUuid: null,
      projects: [],
    });
  }
}
