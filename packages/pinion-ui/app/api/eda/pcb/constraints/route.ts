import { isLocalBoardRequest } from "@/lib/request-guard";
import { daemonUrl } from "@/lib/eda/daemon-proxy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  if (!isLocalBoardRequest(req)) {
    return Response.json({ ok: false, error: "请在本机 Pinion 中操作" }, { status: 403 });
  }
  try {
    const url = new URL(req.url);
    const cwd = url.searchParams.get("cwd")?.trim();
    const qs = cwd ? `?cwd=${encodeURIComponent(cwd)}` : "";
    const res = await fetch(daemonUrl(`/api/eda/pcb/constraints${qs}`), {
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
      redirect: "error",
    });
    const data = await res.json();
    return Response.json(data, { status: res.status, headers: { "Cache-Control": "no-store" } });
  } catch {
    return Response.json({ ok: false, error: "未收到本地服务回执" }, { status: 502 });
  }
}

export async function POST(req: Request) {
  if (!isLocalBoardRequest(req)) {
    return Response.json({ ok: false, error: "请在本机 Pinion 中操作" }, { status: 403 });
  }
  const body = await req.text();
  if (body.length > 16_384) {
    return Response.json({ ok: false, error: "约束数据过长" }, { status: 400 });
  }
  try {
    const res = await fetch(daemonUrl("/api/eda/pcb/constraints"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
      redirect: "error",
    });
    const data = await res.json();
    return Response.json(data, { status: res.status, headers: { "Cache-Control": "no-store" } });
  } catch {
    return Response.json({ ok: false, error: "未收到本地服务回执" }, { status: 502 });
  }
}
