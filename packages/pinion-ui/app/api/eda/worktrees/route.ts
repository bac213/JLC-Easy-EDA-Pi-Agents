import { NextResponse } from "next/server";
import { readJson } from "@/lib/api";
import { jsonInit, proxyJson } from "@/lib/eda/daemon-proxy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Thin proxy over the daemon's worktree bench (M2-B).
 *
 *   `GET ?kind=list|tree|file|diff|score&projectDir=…&name=…`
 *     → `${DAEMON_BASE}/api/eda/worktrees?…`
 *   `POST { action: "create" | "remove" | "merge", projectDir, name, … }`
 *     → `${DAEMON_BASE}/api/eda/worktrees`
 *
 * The daemon validates the worktree whitelist itself; this route only relays
 * the query and the body, so a stopped daemon degrades into a readable payload.
 */
const OFFLINE_LIST = {
  ok: false,
  daemonOnline: false,
  isGit: false,
  root: null,
  baseBranch: null,
  worktrees: [],
  error: "daemon offline",
} as const;

const OFFLINE_RESULT = {
  ok: false,
  daemonOnline: false,
  error: "daemon offline",
} as const;

const QUERY_KEYS = ["kind", "name", "relPath", "ref", "baseRef", "headRef"] as const;

export async function GET(req: Request) {
  const params = new URL(req.url).searchParams;
  const projectDir = params.get("projectDir")?.trim() ?? "";
  if (!projectDir) {
    return NextResponse.json(
      { ...OFFLINE_LIST, error: "projectDir is required" },
      { status: 400 },
    );
  }
  const query = new URLSearchParams({ projectDir });
  for (const key of QUERY_KEYS) {
    const value = params.get(key)?.trim();
    if (value) query.set(key, value);
  }
  return proxyJson(`/api/eda/worktrees?${query.toString()}`, { method: "GET" }, OFFLINE_LIST);
}

export async function POST(req: Request) {
  const body = await readJson<Record<string, unknown>>(req);
  const projectDir = typeof body.projectDir === "string" ? body.projectDir.trim() : "";
  if (!projectDir) {
    return NextResponse.json(
      { ...OFFLINE_RESULT, error: "projectDir is required" },
      { status: 400 },
    );
  }
  return proxyJson("/api/eda/worktrees", jsonInit("POST", body), OFFLINE_RESULT);
}
