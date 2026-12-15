import { NextResponse } from "next/server";
import { readJson } from "@/lib/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PROXY_TIMEOUT_MS = 60_000;
const PACKAGE_TIMEOUT_MS = 300_000;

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

type ActionName =
  | "stats"
  | "unified_reindex"
  | "unified_reindex_status"
  | "reindex"
  | "compact"
  | "prune_spaces"
  | "delete_space"
  | "catalog_reindex"
  | "catalog_reindex_status"
  | "merge_package"
  | "export_private"
  | "restore_seed";

const ACTIONS: Record<ActionName, { method: "GET" | "POST"; path: string; timeoutMs?: number }> = {
  stats: { method: "GET", path: "/api/memory/stats" },
  unified_reindex: { method: "POST", path: "/api/memory/unified-reindex" },
  unified_reindex_status: { method: "GET", path: "/api/memory/unified-reindex/status" },
  reindex: { method: "POST", path: "/api/memory/reindex" },
  compact: { method: "POST", path: "/api/memory/compact" },
  prune_spaces: { method: "POST", path: "/api/memory/prune-spaces" },
  delete_space: { method: "POST", path: "/api/memory/delete-space" },
  catalog_reindex: { method: "POST", path: "/api/memory/catalog-reindex" },
  catalog_reindex_status: { method: "GET", path: "/api/memory/catalog-reindex/status" },
  merge_package: {
    method: "POST",
    path: "/api/memory/merge-package",
    timeoutMs: PACKAGE_TIMEOUT_MS,
  },
  export_private: {
    method: "POST",
    path: "/api/memory/export-private",
    timeoutMs: PACKAGE_TIMEOUT_MS,
  },
  restore_seed: {
    method: "POST",
    path: "/api/memory/restore-seed",
    timeoutMs: PACKAGE_TIMEOUT_MS,
  },
};

async function forwardBinaryMerge(
  bytes: ArrayBuffer,
  filename?: string,
): Promise<NextResponse> {
  if (!bytes.byteLength) {
    return NextResponse.json({ ok: false, error: "上传的参数包文件为空" }, { status: 400 });
  }
  const headers: Record<string, string> = {
    "Content-Type": "application/octet-stream",
  };
  if (filename) {
    headers["X-Filename"] = encodeURIComponent(filename);
  }
  try {
    const res = await fetch(`${daemonUrl()}/api/memory/merge-package`, {
      method: "POST",
      headers,
      body: bytes,
      cache: "no-store",
      signal: AbortSignal.timeout(PACKAGE_TIMEOUT_MS),
    });
    const data = (await res.json().catch(() => ({}))) as unknown;
    return NextResponse.json(data, { status: res.status });
  } catch (err) {
    return offline(err);
  }
}

export async function POST(req: Request) {
  const contentType = (req.headers.get("content-type") ?? "").toLowerCase();

  // 1. Multipart form-data upload for `.db` knowledge package diff-merge
  if (contentType.includes("multipart/form-data")) {
    try {
      const form = await req.formData();
      const action = String(form.get("action") ?? "merge_package");
      if (action !== "merge_package") {
        return NextResponse.json(
          { ok: false, error: `Unsupported multipart action: ${action}` },
          { status: 400 },
        );
      }
      const fileEntry = form.get("file");
      if (!fileEntry || typeof fileEntry === "string") {
        return NextResponse.json(
          { ok: false, error: "请选择要导入/合并的 .db 参数包文件" },
          { status: 400 },
        );
      }
      const filename = typeof fileEntry.name === "string" ? fileEntry.name : "package.db";
      const bytes = await fileEntry.arrayBuffer();
      return await forwardBinaryMerge(bytes, filename);
    } catch (err) {
      return NextResponse.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        { status: 400 },
      );
    }
  }

  // 2. Direct binary `.db` upload
  if (contentType.includes("application/octet-stream")) {
    const url = new URL(req.url);
    const filename =
      req.headers.get("x-filename") ?? url.searchParams.get("filename") ?? "package.db";
    const bytes = await req.arrayBuffer();
    return await forwardBinaryMerge(bytes, filename);
  }

  // 3. Standard JSON actions
  const body = await readJson<{
    action?: string;
    maxSpaces?: number;
    spaceId?: string;
    rebuildSeries?: boolean;
    force?: boolean;
    batchSize?: number;
    db_path?: string;
    filename?: string;
    data_base64?: string;
    format?: "json" | "binary";
    out_path?: string;
  }>(req);

  const action = (body.action ?? "") as ActionName;
  const target = ACTIONS[action];
  if (!target) {
    return NextResponse.json(
      { ok: false, error: `Unknown memory action: ${String(body.action)}` },
      { status: 400 },
    );
  }

  const init: RequestInit = {
    method: target.method,
    cache: "no-store",
    signal: AbortSignal.timeout(target.timeoutMs ?? PROXY_TIMEOUT_MS),
  };

  if (target.method === "POST") {
    init.headers = { "Content-Type": "application/json" };
    if (action === "prune_spaces") {
      init.body = JSON.stringify(
        typeof body.maxSpaces === "number" ? { maxSpaces: body.maxSpaces } : {},
      );
    } else if (action === "delete_space") {
      init.body = JSON.stringify({
        spaceId: typeof body.spaceId === "string" ? body.spaceId.trim() : "",
      });
    } else if (action === "unified_reindex" || action === "catalog_reindex") {
      init.body = JSON.stringify({
        rebuildSeries: body.rebuildSeries !== false,
        force: body.force === true,
        ...(typeof body.batchSize === "number" ? { batchSize: body.batchSize } : {}),
      });
    } else if (action === "merge_package") {
      init.body = JSON.stringify({
        ...(typeof body.db_path === "string" && body.db_path.trim()
          ? { db_path: body.db_path.trim() }
          : {}),
        ...(typeof body.filename === "string" && body.filename.trim()
          ? { filename: body.filename.trim() }
          : {}),
        ...(typeof body.data_base64 === "string" && body.data_base64.trim()
          ? { data_base64: body.data_base64.trim() }
          : {}),
      });
    } else if (action === "export_private") {
      init.body = JSON.stringify({
        format: body.format === "binary" ? "binary" : "json",
        ...(typeof body.out_path === "string" && body.out_path.trim()
          ? { out_path: body.out_path.trim() }
          : {}),
      });
    } else {
      init.body = JSON.stringify({});
    }
  }

  try {
    const res = await fetch(`${daemonUrl()}${target.path}`, init);
    const resContentType = (res.headers.get("content-type") ?? "").toLowerCase();
    if (
      action === "export_private" &&
      body.format === "binary" &&
      res.ok &&
      !resContentType.includes("application/json")
    ) {
      const buf = await res.arrayBuffer();
      const disposition =
        res.headers.get("content-disposition") ||
        'attachment; filename="parts-private-backup.db"';
      return new NextResponse(buf, {
        status: res.status,
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Disposition": disposition,
          "Cache-Control": "no-store",
        },
      });
    }
    const data = (await res.json().catch(() => ({}))) as unknown;
    return NextResponse.json(data, { status: res.status });
  } catch (err) {
    return offline(err);
  }
}
