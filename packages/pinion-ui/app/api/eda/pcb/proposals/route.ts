import { isLocalBoardRequest } from "@/lib/request-guard";
import { daemonUrl } from "@/lib/eda/daemon-proxy";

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
  try {
    const url = new URL(req.url);
    const session = url.searchParams.get("session")?.trim();
    const qs = session ? `?session=${encodeURIComponent(session)}` : "";
    const res = await fetch(daemonUrl(`/api/eda/pcb/proposals${qs}`), {
      cache: "no-store",
      signal: AbortSignal.timeout(8_000),
      redirect: "error",
    });
    const data = await res.json();
    return Response.json(data, { status: res.status, headers: { "Cache-Control": "no-store" } });
  } catch {
    return Response.json({ ok: false, proposals: [] }, { status: 502 });
  }
}

export async function POST(req: Request) {
  if (!isLocalBoardRequest(req)) {
    return Response.json({ ok: false, error: "请在本机 Pinion 中操作" }, { status: 403 });
  }
  const body = await req.text();
  if (body.length > 2048) {
    return Response.json({ ok: false, error: "请求过长" }, { status: 400 });
  }
  try {
    const res = await fetch(daemonUrl("/api/eda/pcb/proposals/dismiss"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      cache: "no-store",
      signal: AbortSignal.timeout(8_000),
      redirect: "error",
    });
    const data = await res.json();
    return Response.json(data, { status: res.status, headers: { "Cache-Control": "no-store" } });
  } catch {
    return Response.json({ ok: false, error: "未收到本地服务回执" }, { status: 502 });
  }
}
