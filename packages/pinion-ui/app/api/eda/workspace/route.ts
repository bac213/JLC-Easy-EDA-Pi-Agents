import { NextResponse } from "next/server";
import { readJson } from "@/lib/api";
import { jsonInit, proxyJson } from "@/lib/eda/daemon-proxy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Thin proxy over the daemon's workspace helpers (M1).
 *
 *   `git-init`   → `git init` inside a freshly imported `.eprj3` folder
 *   `checkpoint` → commit a checkpoint of the current project state
 *
 * Same `action` dispatch as `/api/eda/migration`: the field picks the daemon
 * path and is not forwarded.
 */
const ACTIONS: Record<string, string> = {
  "git-init": "/api/eda/workspace/git-init",
  checkpoint: "/api/eda/workspace/checkpoint",
};

const OFFLINE_RESULT = {
  ok: false,
  daemonOnline: false,
  error: "daemon offline",
} as const;

export async function POST(req: Request) {
  const body = await readJson<Record<string, unknown>>(req);
  const action = typeof body.action === "string" ? body.action : "";
  const path = ACTIONS[action];
  if (!path) {
    return NextResponse.json(
      { ok: false, error: `Unknown workspace action: ${action || "(missing)"}` },
      { status: 400 },
    );
  }
  const payload: Record<string, unknown> = { ...body };
  delete payload.action;
  return proxyJson(path, jsonInit("POST", payload), OFFLINE_RESULT);
}
