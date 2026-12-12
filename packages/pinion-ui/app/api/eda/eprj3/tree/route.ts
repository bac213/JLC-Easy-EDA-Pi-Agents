import { NextResponse } from "next/server";
import { proxyJson } from "@/lib/eda/daemon-proxy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Thin proxy over the daemon's `.eprj3` project tree (M2-A).
 *
 *   `GET ?projectDir=...` → `${DAEMON_BASE}/api/eda/eprj3/tree?projectDir=...`
 *
 * The daemon answers the raw `{ ok, isEprj3, boards, docs, … }` shape (no
 * `data` envelope), so the body is relayed untouched. A stopped daemon
 * resolves to an `isEprj3: false` tree — the panel then keeps its generic
 * file-browser behaviour instead of erroring out.
 */
const OFFLINE_TREE = {
  ok: false,
  isEprj3: false,
  daemonOnline: false,
  projectName: null,
  indexRelPath: null,
  boards: [],
  orphanSchematics: [],
  orphanPcbs: [],
  panels: [],
  docs: [],
} as const;

export async function GET(req: Request) {
  const projectDir = new URL(req.url).searchParams.get("projectDir")?.trim() ?? "";
  if (!projectDir) {
    return NextResponse.json(
      { ...OFFLINE_TREE, error: "projectDir is required" },
      { status: 400 },
    );
  }
  const query = new URLSearchParams({ projectDir }).toString();
  return proxyJson(`/api/eda/eprj3/tree?${query}`, { method: "GET" }, OFFLINE_TREE);
}
