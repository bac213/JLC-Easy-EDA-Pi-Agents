import { NextResponse } from "next/server";
import { readJson } from "@/lib/api";
import { jsonInit, proxyJson } from "@/lib/eda/daemon-proxy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Thin proxy over the daemon's file-level merge sessions (M2-B).
 *
 *   GET  ?kind=files|diff|file&sessionId=…[&relPath=…&side=local|incoming]
 *     → the daemon's /api/eda/migration/merge with the same query
 *   POST { action: "apply" | "abort", sessionId, choices?, message?, force? }
 *     → the daemon's /api/eda/migration/merge
 *
 * The daemon validates the session id and its own whitelist; this route only
 * relays, so a stopped daemon degrades into a readable payload.
 */
const OFFLINE = { ok: false, daemonOnline: false, error: "daemon offline" } as const;

const QUERY_KEYS = ["kind", "relPath", "side"] as const;

export async function GET(req: Request) {
  const params = new URL(req.url).searchParams;
  const sessionId = params.get("sessionId")?.trim() ?? "";
  if (!sessionId) {
    return NextResponse.json({ ...OFFLINE, error: "sessionId is required" }, { status: 400 });
  }
  const query = new URLSearchParams({ sessionId });
  for (const key of QUERY_KEYS) {
    const value = params.get(key)?.trim();
    if (value) query.set(key, value);
  }
  return proxyJson("/api/eda/migration/merge?" + query.toString(), { method: "GET" }, OFFLINE);
}

export async function POST(req: Request) {
  const body = await readJson<Record<string, unknown>>(req);
  const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
  if (!sessionId) {
    return NextResponse.json({ ...OFFLINE, error: "sessionId is required" }, { status: 400 });
  }
  const action = body.action === "apply" || body.action === "abort" ? body.action : "";
  if (!action) {
    return NextResponse.json(
      { ...OFFLINE, error: "action must be apply or abort" },
      { status: 400 },
    );
  }
  // Writing files, running the gate and opening the client can take minutes.
  const timeoutMs = action === "apply" ? 10 * 60_000 : 30_000;
  return proxyJson(
    "/api/eda/migration/merge",
    jsonInit("POST", { ...body, action, sessionId }),
    OFFLINE,
    timeoutMs,
  );
}
