import fs from "node:fs";
import path from "node:path";
import { inspectPcbWorkflowStatusWithV4 } from "@/lib/eda/pcb-workflow-server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function isLocalGetRequest(req: Request): boolean {
  const host = req.headers.get("host") ?? "";
  if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) return false;
  const sfs = req.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (sfs && sfs !== "same-origin" && sfs !== "none") return false;
  const origin = req.headers.get("origin");
  if (origin && origin !== `http://${host}`) return false;
  return true;
}

export async function GET(req: Request) {
  if (!isLocalGetRequest(req)) {
    return Response.json({ ok: false, error: "请在本机 Pinion 中操作" }, { status: 403 });
  }
  const url = new URL(req.url);
  const rawCwd = url.searchParams.get("cwd")?.trim() ?? "";
  if (!rawCwd) {
    return Response.json({ ok: false, error: "缺少工作区路径 cwd" }, { status: 400 });
  }
  const resolved = path.resolve(/*turbopackIgnore: true*/ rawCwd);
  try {
    const stat = fs.statSync(/*turbopackIgnore: true*/ resolved);
    if (!stat.isDirectory()) {
      return Response.json({ ok: false, error: "工作区路径不是有效目录" }, { status: 404 });
    }
  } catch {
    return Response.json({ ok: false, error: "工作区目录不存在" }, { status: 404 });
  }

  const snapshot = await inspectPcbWorkflowStatusWithV4(resolved, { timeoutMs: 400 });
  return Response.json(snapshot, {
    status: 200,
    headers: { "Cache-Control": "no-store" },
  });
}
