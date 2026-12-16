import { isLocalBoardRequest } from "@/lib/request-guard";
import { daemonUrl } from "@/lib/eda/daemon-proxy";
import { getDb } from "@/lib/db";
import { readAgentRoleModels } from "@/lib/control/agentRoleModels";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The normal Pinion same-origin guard also covers this route. Keep board
// approval local even on installations that explicitly expose chat to a LAN.
export async function POST(req: Request) {
  if (!isLocalBoardRequest(req)) {
    return Response.json({ ok: false, error: "请在本机 Pinion 中操作" }, { status: 403 });
  }
  let body = await req.text();
  if (body.length > 2048) return Response.json({ ok: false, error: "请求过长" }, { status: 400 });
  let command;
  try { command=JSON.parse(body); }
  catch { return Response.json({ok:false,error:"请求格式无效"},{status:400}); }
  if(command?.action==="copper" && (typeof command.ticket!=="string" ||
    !["best","translation","before"].includes(command.choice) ||
    Object.keys(command).some(k=>!["action","ticket","choice"].includes(k))))
    return Response.json({ok:false,error:"补线只接受当前预览票据和方案"},{status:400});
  if(command?.action==="confirmCombined" && (typeof command.ticket!=="string" ||
    !["best","translation","before"].includes(command.choice) ||
    typeof command.copperDigest!=="string" || !/^[0-9a-f]{64}$/.test(command.copperDigest) ||
    Object.keys(command).some(k=>!["action","ticket","choice","copperDigest"].includes(k))))
    return Response.json({ok:false,error:"组合写入只接受已核验的当前预览票据、方案与铜线摘要"},{status:400});
  if(command?.action==="adoptProposal" && (typeof command.ticket!=="string" ||
    typeof command.proposalId!=="string" ||
    Object.keys(command).some(k=>!["action","ticket","proposalId"].includes(k))))
    return Response.json({ok:false,error:"采纳方案只接受当前预览票据与候选编号"},{status:400});
  if(command?.action==="rebindProposal" && (typeof command.ticket!=="string" ||
    (command.choice!==undefined && !["best","translation","before"].includes(command.choice)) ||
    Object.keys(command).some(k=>!["action","ticket","choice"].includes(k))))
    return Response.json({ok:false,error:"重新核验只接受当前预览票据与方案选择"},{status:400});
  if(command?.action==="setLayoutMode" && (typeof command.ticket!=="string" ||
    !["relaxed","compact"].includes(command.layoutMode) ||
    Object.keys(command).some(k=>!["action","ticket","layoutMode"].includes(k))))
    return Response.json({ok:false,error:"布局风格只接受 relaxed 或 compact"},{status:400});
  if(command?.action==="agent"){
    if(Object.keys(command).some(k=>!["action","ticket","prior","locked","background"].includes(k)) ||
      (command.background!==undefined && command.background!==true))
      return Response.json({ok:false,error:"不接受外部试排参数"},{status:400});
    const pcbLayout=readAgentRoleModels(await getDb()).pcb_layout;
    if(!pcbLayout?.provider || !pcbLayout.modelId)
      return Response.json({ok:false,error:"请先在「设置 → Agent 模型 → PCB 角色」中选择「PCB 局部布局 (pcb_layout)」的模型，原案已保留。"},{status:400});
    body=JSON.stringify({...command,provider:pcbLayout.provider,modelId:pcbLayout.modelId});
  }
  try {
    const response = await fetch(daemonUrl("/api/eda/pcb/layout"), {
      method: "POST", headers: { "content-type": "application/json", "x-pinion-pcb": "1" },
      body, cache: "no-store", signal: AbortSignal.timeout(95_000), redirect: "error",
    });
    if (response.status === 404) {
      return Response.json({ ok: false, error: "当前 daemon 版本没有布局接口，请更新并重启本地服务。" }, { status: 404 });
    }
    const result = await response.json();
    // Older daemons treat new preview actions as unknown ticket-only commands.
    if ((command?.action === "agent" || command?.action === "copper") &&
      response.status === 400 && result?.error === "不接受额外参数或外部位移") {
      const feature = command.action === "agent" ? "Agent 试排" : "补线预览";
      return Response.json({ ok: false, error: `当前后台不支持 ${feature}。请更新后台（源码版需重新编译 daemon），再从托盘重启后台服务并重新读取选区。` },
        { status: 400, headers: { "Cache-Control": "no-store" } });
    }
    return Response.json(result, { status: response.status, headers: { "Cache-Control": "no-store" } });
  } catch {
    return Response.json({ ok: false, error: "未收到本地服务回执。如已确认，请先核对画布，不要重试。" }, { status: 502 });
  }
}
