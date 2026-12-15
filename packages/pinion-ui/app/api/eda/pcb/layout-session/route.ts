import { control } from "@/lib/control";
import { readAgentRoleModels } from "@/lib/control/agentRoleModels";
import type { AgentMessage } from "@/lib/control/types";
import { getDb } from "@/lib/db";
import { daemonUrl } from "@/lib/eda/daemon-proxy";
import { defaultCwd } from "@/lib/pi/env";
import { isLocalBoardRequest } from "@/lib/request-guard";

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

interface TicketContextPayload {
  ok?: boolean;
  error?: string;
  ticket?: string;
  session?: string;
  workspace_dir?: string | null;
  anchor_ref?: string;
  anchor_name?: string;
  move_refs?: string[];
  skipped_count?: number;
  locked_refs?: string[];
  has_brief?: boolean;
  degradations?: Array<{ code: string; severity: string; summary: string }>;
}

function buildMultiStepMissionPrompt(args: {
  ticket: string;
  edaSession: string;
  anchorRef: string;
  anchorName?: string;
  moveRefs: string[];
  lockedRefs: string[];
  hasBrief: boolean;
  degradations: Array<{ code: string; severity: string; summary: string }>;
  userNote?: string;
}): string {
  const lockedText = args.lockedRefs.length ? args.lockedRefs.join("、") : "无额外人工锁定";
  const degText = args.degradations.length
    ? args.degradations.map((d) => `- [${d.severity}] ${d.summary}`).join("\n")
    : "- 当前尚未检出明显启发式降质，请重点检查极性、时钟直出、退耦次序与同层可布通性";

  return [
    `请以 **Stage 3 PCB 局部布局与补引线工程师 (pcb_layout)** 身份，围绕当前工作台已锁定的主件 **${args.anchorRef}**${args.anchorName ? `（${args.anchorName}）` : ""} 完成**多步沙盒精修 + M4b 同层补引线核验**任务。`,
    "",
    "### 当前工作台实时上下文（重要：全程复用此 live ticket，切勿重读破坏工作台票据）",
    `- 嘉立创窗口 session: \`${args.edaSession}\``,
    `- 工作台实时票据 ticket: \`${args.ticket}\``,
    `- 拟放候选位号 (${args.moveRefs.length} 件): ${args.moveRefs.join("、") || "无"}`,
    `- 人工保护/禁动位号（严禁移动）: ${lockedText}`,
    `- 工程交接契约 pcb-brief.yaml: ${args.hasBrief ? "已存在" : "未建档（缺脚名时请明确说明不确定性）"}`,
    ...(args.userNote ? [`- 工程师补充目标: ${args.userNote}`] : []),
    "",
    "### 初步检测到的关注点",
    degText,
    "",
    "### 请严格按以下多步流程执行（零静默写板，每步结果均会自动同步到工作台待审队列）",
    `1. **深度体检与读坐标**：先调用 \`eda_pcb_inspect_selection({ ticket: "${args.ticket}", session: "${args.edaSession}" })\` 查看局部渲染图、精确主件相对坐标（\`center_mm / size_mm / bounds_mm / nearby_obstacles\`）与降质详情；如需核对反降质规范，调用 \`search_design_lessons({ stage: "pcb" })\`。`,
    `2. **多步串联自由整理（非华容道模式）**：依据 \`center_mm\` 与 \`nearby_obstacles\`，先把核心关键器件（对称串阻、高频退耦、时钟阻容）直接旋到/挪到理想位姿，按优先级串联调用 \`eda_pcb_trial_edit\`：`,
    `   - 第 1 步传 \`ticket: "${args.ticket}"\`；后续每一步务必传入上一步返回的 \`chain_from_proposal_id\` 串成完整链路；`,
    `   - **中间步骤允许临时与邻件重叠**：沙盒会直接落位、出图并给出 \`pending_collisions\` 与 \`nearest_free_offsets_mm\` 提示，下一步顺手把被占位的邻件挪开即可（无需像华容道那样每步避让）；只需在收尾核验补引线前把 \`pending_collisions\` 清零（\`ready_to_adopt: true\`）！`,
    `   - 如识别到连接器/返修装配留空或关键保护出口，顺手用 \`eda_pcb_constraints\` 持久化。`,
    `3. **M4b 同层补引线核验（必须执行）**：`,
    `   - 对最终定型的多步候选调用 \`eda_pcb_preview_copper({ ticket: "${args.ticket}", proposal_id: "<最终proposal_id>" })\`（若未做摆件调整则直接传 \`ticket\` 核验原案）；`,
    `   - 若 \`unsupported_count > 0\` 或关键外引受阻，结合未解原因再串联 1~2 步 \`eda_pcb_trial_edit\` 疏通走线通道，并再次调用 \`eda_pcb_preview_copper\` 验证，直到摆件与同层补引线都达到最佳状态。`,
    `4. **清晰汇报**：给出简洁的中文工程结论（解决了哪些脚本降质、串联了几步操作、M4b 可核验同层铜线有几段/是否还有需人工处理的过孔或跨层项），提示工程师直接在 PCB 工作台点击「采纳并补引线」核对确认写入。`,
  ].join("\n");
}

function extractCompactToolResult(content: unknown): string {
  if (typeof content === "string") return content.trim().replace(/\s+/g, " ").slice(0, 140);
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content as Array<{ type?: string; text?: string }>) {
    if (item?.type === "text" && typeof item.text === "string" && item.text.trim()) {
      parts.push(item.text.trim());
    }
  }
  const raw = parts.join(" ").trim();
  if (!raw) return "";
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const pick =
      (typeof parsed.error === "string" && parsed.error) ||
      (typeof parsed.summary === "string" && parsed.summary) ||
      (typeof parsed.proposal_summary === "string" && parsed.proposal_summary) ||
      (typeof parsed.message === "string" && parsed.message);
    if (pick) return pick.replace(/\s+/g, " ").slice(0, 140);
  } catch {
    /* plain text */
  }
  return raw.replace(/\s+/g, " ").slice(0, 140);
}

function summarizeSessionMessages(messages: AgentMessage[]) {
  let toolCalls = 0;
  let lastToolName: string | null = null;
  let lastAssistantText = "";
  const steps: Array<{ id: string; tool: string; status: "done" | "error" | "running"; detail?: string }> = [];
  const stepByCallId = new Map<string, (typeof steps)[number]>();

  for (const msg of messages) {
    const m = msg as {
      role?: string;
      content?: unknown;
      toolCallId?: string;
      toolName?: string;
      isError?: boolean;
    };
    if (m.role === "assistant" && Array.isArray(m.content)) {
      let textBuf = "";
      for (const block of m.content as Array<{
        type?: string;
        id?: string;
        name?: string;
        text?: string;
      }>) {
        if (block?.type === "toolCall") {
          toolCalls++;
          const name = typeof block.name === "string" ? block.name : "tool";
          lastToolName = name;
          const callId = typeof block.id === "string" && block.id ? block.id : `call-${toolCalls}`;
          const entry = { id: callId, tool: name, status: "running" as const };
          steps.push(entry);
          stepByCallId.set(callId, entry);
        } else if (block?.type === "text" && typeof block.text === "string") {
          textBuf += block.text;
        }
      }
      if (textBuf.trim()) lastAssistantText = textBuf.trim();
    } else if (m.role === "toolResult") {
      const target =
        (typeof m.toolCallId === "string" ? stepByCallId.get(m.toolCallId) : undefined) ??
        steps[steps.length - 1];
      if (target) {
        target.status = m.isError ? "error" : "done";
        const detail = extractCompactToolResult(m.content);
        if (detail) target.detail = detail;
      }
    }
  }
  return {
    toolCalls,
    lastToolName,
    lastAssistantText: lastAssistantText.slice(0, 600),
    fullAssistantText: lastAssistantText.slice(0, 4000),
    steps: steps.slice(-20).map(({ tool, status, detail }) => ({ tool, status, ...(detail ? { detail } : {}) })),
  };
}

export async function POST(req: Request) {
  if (!isLocalBoardRequest(req)) {
    return Response.json({ ok: false, error: "请在本机 Pinion 中操作" }, { status: 403 });
  }
  let body: {
    ticket?: string;
    session?: string;
    anchorRef?: string;
    lockedRefs?: string[];
    note?: string;
  };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return Response.json({ ok: false, error: "请求格式无效" }, { status: 400 });
  }
  const ticket = typeof body.ticket === "string" ? body.ticket.trim() : "";
  if (!ticket) {
    return Response.json({ ok: false, error: "缺少当前工作台预览票据 ticket，请先重新读取选区" }, { status: 400 });
  }

  // Strictly require dedicated `pcb_layout` model slot — ZERO fallback to SCH `script`.
  const pcbLayout = readAgentRoleModels(await getDb()).pcb_layout;
  if (!pcbLayout?.provider || !pcbLayout.modelId) {
    return Response.json(
      {
        ok: false,
        error:
          "请先在「设置 → Agent 模型 → PCB 角色」中为「PCB 局部布局 (pcb_layout)」配置模型（绝不回退原理图脚本角色）。",
      },
      { status: 400 },
    );
  }

  // Resolve live ticket context from daemon (anchor, moves, project workspace cwd, degradations)
  let ctx: TicketContextPayload;
  try {
    const res = await fetch(
      daemonUrl(`/api/eda/pcb/ticket-context?ticket=${encodeURIComponent(ticket)}&renew=1`),
      { cache: "no-store", signal: AbortSignal.timeout(10_000), redirect: "error" },
    );
    ctx = (await res.json()) as TicketContextPayload;
    if (!res.ok || !ctx.ok) {
      return Response.json(
        { ok: false, error: ctx.error || "当前预览票据已失效，请重新读取选区后再启动 Agent 会话" },
        { status: res.status === 404 ? 400 : res.status },
      );
    }
  } catch {
    return Response.json({ ok: false, error: "未收到本地后台服务回执，请确认 daemon 正在运行" }, { status: 502 });
  }

  const anchorRef = ctx.anchor_ref || body.anchorRef?.trim() || "PCB";
  const edaSession = ctx.session || body.session?.trim() || "";
  const cwd = ctx.workspace_dir?.trim() || defaultCwd();
  const lockedRefs = [
    ...new Set([
      ...(Array.isArray(body.lockedRefs) ? body.lockedRefs.filter((r): r is string => typeof r === "string") : []),
      ...(ctx.locked_refs ?? []),
    ]),
  ];

  try {
    const created = await control.sessions.create({
      name: `[PCB局部] ${anchorRef} 多步布局与补线`,
      cwd,
      designDomain: "pcb",
      agentRole: "pcb_layout",
      provider: pcbLayout.provider,
      model: pcbLayout.modelId,
      thinkingLevel: pcbLayout.thinkingLevel,
    });

    const mission = buildMultiStepMissionPrompt({
      ticket,
      edaSession,
      anchorRef,
      anchorName: ctx.anchor_name,
      moveRefs: ctx.move_refs ?? [],
      lockedRefs,
      hasBrief: Boolean(ctx.has_brief),
      degradations: ctx.degradations ?? [],
      userNote: typeof body.note === "string" ? body.note.trim() : undefined,
    });

    await control.sessions.prompt(
      created.session.id,
      { message: mission },
      { source: "ui", chain: [] },
    );

    return Response.json(
      {
        ok: true,
        sessionId: created.session.id,
        sessionName: created.session.name,
        sessionUrl: `/?session=${encodeURIComponent(created.session.id)}`,
        model: `${pcbLayout.provider}/${pcbLayout.modelId}`,
        anchorRef,
        ticket,
      },
      { status: 201, headers: { "Cache-Control": "no-store" } },
    );
  } catch (err) {
    return Response.json(
      {
        ok: false,
        error: `自动创建 PCB 局部布局会话失败：${err instanceof Error ? err.message : String(err)}`,
      },
      { status: 500 },
    );
  }
}

export async function GET(req: Request) {
  if (!isLocalGetRequest(req)) {
    return Response.json({ ok: false, error: "请在本机 Pinion 中操作" }, { status: 403 });
  }
  const url = new URL(req.url);
  const sessionId = url.searchParams.get("sessionId")?.trim() || "";
  if (!sessionId) {
    return Response.json({ ok: false, error: "缺少 sessionId" }, { status: 400 });
  }
  try {
    const detail = await control.sessions.get(sessionId);
    const stateObj = (detail.state ?? {}) as Record<string, unknown>;
    const isStreaming = Boolean(stateObj.isStreaming);
    const summary = summarizeSessionMessages(detail.messages ?? []);
    return Response.json(
      {
        ok: true,
        sessionId,
        sessionName: detail.session.name,
        isLive: detail.live,
        isStreaming,
        liveError: detail.liveError,
        ...summary,
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (err) {
    return Response.json(
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      { status: 404 },
    );
  }
}

export async function DELETE(req: Request) {
  if (!isLocalBoardRequest(req)) {
    return Response.json({ ok: false, error: "请在本机 Pinion 中操作" }, { status: 403 });
  }
  let body: { sessionId?: string };
  try {
    body = (await req.json()) as { sessionId?: string };
  } catch {
    return Response.json({ ok: false, error: "请求格式无效" }, { status: 400 });
  }
  const sessionId = body.sessionId?.trim() || "";
  if (!sessionId) {
    return Response.json({ ok: false, error: "缺少 sessionId" }, { status: 400 });
  }
  try {
    await control.sessions.abort(sessionId);
    return Response.json({ ok: true, aborted: true, sessionId }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return Response.json(
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      { status: 500 },
    );
  }
}
