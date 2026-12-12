import { NextResponse } from "next/server";
import { proxyJson } from "@/lib/eda/daemon-proxy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Thin proxy over one file of a `.eprj3` project (M2-A).
 *
 *   `GET ?projectDir=...&relPath=...&ref=...`
 *     → `${DAEMON_BASE}/api/eda/eprj3/file?…`
 *
 * `ref` is optional: empty/absent reads the worktree, a commit hash reads that
 * revision (used by the Git rail for "preview this drawing at that commit").
 */
const OFFLINE_FILE = {
  ok: false,
  daemonOnline: false,
  relPath: "",
  ref: null,
  exists: false,
  content: null,
  size: 0,
} as const;

export async function GET(req: Request) {
  const params = new URL(req.url).searchParams;
  const projectDir = params.get("projectDir")?.trim() ?? "";
  const relPath = params.get("relPath")?.trim() ?? "";
  if (!projectDir || !relPath) {
    return NextResponse.json(
      { ...OFFLINE_FILE, error: "projectDir and relPath are required" },
      { status: 400 },
    );
  }
  const query = new URLSearchParams({ projectDir, relPath });
  const ref = params.get("ref")?.trim();
  if (ref) query.set("ref", ref);
  return proxyJson(`/api/eda/eprj3/file?${query.toString()}`, { method: "GET" }, OFFLINE_FILE);
}
