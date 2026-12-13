import { isLocalBoardRequest } from "@/lib/request-guard";
import { daemonUrl } from "@/lib/eda/daemon-proxy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The normal Pinion same-origin guard also covers this route. Keep board
// approval local even on installations that explicitly expose chat to a LAN.
export async function POST(req: Request) {
  if (!isLocalBoardRequest(req)) {
    return Response.json({ ok: false, error: "请在本机 Pinion 中操作" }, { status: 403 });
  }
  const body = await req.text();
  if (body.length > 2048) return Response.json({ ok: false, error: "请求过长" }, { status: 400 });
  try {
    const response = await fetch(daemonUrl("/api/eda/pcb/layout"), {
      method: "POST", headers: { "content-type": "application/json", "x-pinion-pcb": "1" },
      body, cache: "no-store", signal: AbortSignal.timeout(95_000), redirect: "error",
    });
    if (response.status === 404) {
      return Response.json({ ok: false, error: "当前 daemon 版本没有布局接口，请更新并重启本地服务。" }, { status: 404 });
    }
    return Response.json(await response.json(), { status: response.status, headers: { "Cache-Control": "no-store" } });
  } catch {
    return Response.json({ ok: false, error: "未收到本地服务回执。如已确认，请先核对画布，不要重试。" }, { status: 502 });
  }
}
