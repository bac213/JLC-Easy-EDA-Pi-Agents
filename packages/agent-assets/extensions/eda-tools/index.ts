import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  compactJson,
  isAlreadyOffloadedJsonText,
  maybeOffloadToolText,
  pruneHistoricalImagesBatch,
} from "./offload";
import {
  createInteractiveSlimState,
  slimInspectSelectionResult,
  slimTrialEditResult,
  slimUpdatePlanResult,
  slimVoxelResult,
} from "./interactiveSlim";
import {
  clearSchSlimState,
  createSchSlimState,
  slimComponentPinsResult,
  slimDrcCheckResult,
  slimNetlistQueryResult,
  slimSchAuditResult,
  slimSchematicSummaryResult,
  slimSchPlaceResult,
} from "./schSlim";

const DAEMON_URL = (process.env.EDA_DAEMON_URL || "http://127.0.0.1:49620").replace(/\/+$/, "");
const PINION_URL = (process.env.PINION_UI_URL || "http://127.0.0.1:49630").replace(/\/+$/, "");
const AGENT_ROLE = (process.env.EDA_AGENT_ROLE || "general").trim().toLowerCase();
const CURRENT_SESSION_ID = (process.env.EDA_SESSION_ID || "").trim();
const IDENTITY_TOKEN = (process.env.EDA_IDENTITY_TOKEN || "").trim();
const BOUND_TARGET_PAGE = (process.env.EDA_TARGET_PAGE || "").trim();
const BOUND_MODULE_ID = (process.env.EDA_MODULE_ID || "").trim();
const RAW_DISPATCH_EPOCH = Number(process.env.EDA_DISPATCH_EPOCH);
const BOUND_DISPATCH_EPOCH =
  Number.isInteger(RAW_DISPATCH_EPOCH) && RAW_DISPATCH_EPOCH > 0 ? RAW_DISPATCH_EPOCH : undefined;
const ownedScriptPages = new Set<string>(BOUND_TARGET_PAGE ? [BOUND_TARGET_PAGE.toLowerCase()] : []);
const DEFAULT_BLANK_PAGE_RE = /^(p\d+|page\s*\d+|schematic\s*page\s*\d+|原理图页\s*\d+)$/i;

const CANONICAL_STAGE_BY_ROLE: Record<string, string> = {
  orchestrator: "S1",
  selection: "S2",
  script: "S3",
  audit: "S4",
  pcb_handoff: "S4",
  pcb_floorplan: "P1/P3",
  pcb_layout: "P2",
  pcb_review: "P4",
  general: "general",
};

function resolveCanonicalStage(role: string): string {
  return CANONICAL_STAGE_BY_ROLE[role] ?? "general";
}

/**
 * Immutable process-level identity headers injected on every daemon / Pinion HTTP request.
 * Model-supplied tool arguments can never overwrite these values.
 */
export function buildIdentityHeaders(extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {
    ...(extra ?? {}),
    "x-eda-agent-role": AGENT_ROLE,
  };
  if (CURRENT_SESSION_ID) {
    headers["x-eda-session-id"] = CURRENT_SESSION_ID;
  }
  if (IDENTITY_TOKEN) {
    headers["x-eda-identity-token"] = IDENTITY_TOKEN;
  }
  if (BOUND_MODULE_ID) {
    headers["x-eda-module-id"] = BOUND_MODULE_ID;
  }
  if (BOUND_DISPATCH_EPOCH !== undefined) {
    headers["x-eda-dispatch-epoch"] = String(BOUND_DISPATCH_EPOCH);
  }
  return headers;
}

function normalizeLessonStageAlias(raw: string | undefined): string | undefined {
  const s = (raw ?? "").trim().toLowerCase();
  if (!s) return undefined;
  if (s === "pcb_handoff" || s === "pcb_floorplan" || s === "pcb_layout" || s === "pcb_review") {
    return "pcb";
  }
  return s;
}

function computeModuleCircuitYamlHash(cwd: string | undefined, taskId: string | undefined): string | undefined {
  const dir = (cwd ?? "").trim();
  const tid = (taskId ?? "").trim();
  if (!dir || !tid || tid.includes("..") || tid.includes("/") || tid.includes("\\")) return undefined;
  try {
    const circuitPath = path.join(dir, ".eda-agent", "modules", tid, "circuit.yaml");
    if (!fs.existsSync(circuitPath)) return undefined;
    const text = fs.readFileSync(circuitPath, "utf8");
    return crypto.createHash("sha256").update(text).digest("hex");
  } catch {
    return undefined;
  }
}

function resolveToolsConfigPath(): string | null {
  const explicit = process.env.EDA_TOOLS_CONFIG_PATH?.trim();
  if (explicit) return explicit;
  const piHome = process.env.PI_CODING_AGENT_DIR?.trim();
  if (piHome) return path.join(piHome, "tools-config.json");
  try {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    return path.resolve(dir, "..", "..", "tools-config.json");
  } catch {
    return null;
  }
}

function readToolsEnabledState(): {
  visionEnabled: boolean;
  ocrEnabled: boolean;
  memoryEnabled: boolean;
} {
  try {
    const cfgPath = resolveToolsConfigPath();
    if (!cfgPath || !fs.existsSync(cfgPath)) {
      return { visionEnabled: false, ocrEnabled: false, memoryEnabled: true };
    }
    const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as {
      vision?: { enabled?: unknown };
      ocr?: { enabled?: unknown };
      memory?: { enabled?: unknown };
    };
    return {
      visionEnabled: raw?.vision?.enabled === true,
      ocrEnabled: raw?.ocr?.enabled === true,
      memoryEnabled: raw?.memory?.enabled !== false,
    };
  } catch {
    return { visionEnabled: false, ocrEnabled: false, memoryEnabled: true };
  }
}

function resolveBoundPage(
  requested: string | undefined,
  enforceWriteIsolation: boolean,
): { ok: true; page?: string } | { ok: false; error: string } {
  const req = (requested ?? "").trim();
  if (AGENT_ROLE !== "script" || !BOUND_TARGET_PAGE) {
    return { ok: true, page: req || undefined };
  }
  if (!req) {
    return { ok: true, page: BOUND_TARGET_PAGE };
  }
  if (enforceWriteIsolation && !ownedScriptPages.has(req.toLowerCase())) {
    return {
      ok: false,
      error: `图页隔离拦截：当前脚本子会话已强绑定专属图页 "${BOUND_TARGET_PAGE}"，禁止向其他模块图页 "${req}" 写入！若本模块页满需要扩展子页，请先调用 eda_sch_edit(action="create_page", page_name="...") 创建专属新页。`,
    };
  }
  return { ok: true, page: req };
}

function createFetchSignal(
  timeoutMs: number,
  signal?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  const ac = new AbortController();
  const onOuterAbort = () => {
    const reason = signal?.reason;
    ac.abort(reason instanceof Error ? reason : new Error("操作已被用户停止"));
  };
  if (signal?.aborted) {
    onOuterAbort();
    return { signal: ac.signal, cleanup: () => {} };
  }
  const timer = setTimeout(() => {
    ac.abort(new Error(`请求超时 (${timeoutMs}ms)`));
  }, timeoutMs);
  (timer as unknown as { unref?: () => void }).unref?.();
  if (signal) {
    signal.addEventListener("abort", onOuterAbort, { once: true });
  }
  return {
    signal: ac.signal,
    cleanup: () => {
      clearTimeout(timer);
      if (signal) {
        signal.removeEventListener("abort", onOuterAbort);
      }
    },
  };
}

async function getJson(
  endpoint: string,
  timeoutMs = 15000,
  signal?: AbortSignal,
): Promise<unknown> {
  if (signal?.aborted) {
    return { ok: false, aborted: true, error: "操作已被用户停止" };
  }
  const fetchScope = createFetchSignal(timeoutMs, signal);
  try {
    const res = await fetch(`${DAEMON_URL}${endpoint}`, {
      method: "GET",
      headers: buildIdentityHeaders({ Accept: "application/json" }),
      signal: fetchScope.signal,
    });
    const text = await res.text();
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && !res.ok && !("status" in parsed)) {
        return { ...parsed, status: res.status };
      }
      return parsed;
    } catch {
      return { ok: res.ok, status: res.status, raw: text };
    }
  } catch (err) {
    if (signal?.aborted) {
      return { ok: false, aborted: true, error: "操作已被用户停止" };
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    fetchScope.cleanup();
  }
}

async function postJson(
  endpoint: string,
  body: Record<string, unknown>,
  timeoutMs = 25000,
  signal?: AbortSignal,
): Promise<unknown> {
  if (signal?.aborted) {
    return { ok: false, aborted: true, error: "操作已被用户停止" };
  }
  const fetchScope = createFetchSignal(timeoutMs, signal);
  try {
    const res = await fetch(`${DAEMON_URL}${endpoint}`, {
      method: "POST",
      headers: buildIdentityHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(body),
      signal: fetchScope.signal,
    });
    const text = await res.text();
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && !res.ok && !("status" in parsed)) {
        return { ...parsed, status: res.status };
      }
      return parsed;
    } catch {
      return { ok: res.ok, status: res.status, raw: text };
    }
  } catch (err) {
    if (signal?.aborted) {
      return { ok: false, aborted: true, error: "操作已被用户停止" };
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    fetchScope.cleanup();
  }
}

async function postPinionJson(
  endpoint: string,
  body: Record<string, unknown>,
  timeoutMs = 25000,
  signal?: AbortSignal,
): Promise<unknown> {
  if (signal?.aborted) {
    return { ok: false, aborted: true, error: "操作已被用户停止" };
  }
  const fetchScope = createFetchSignal(timeoutMs, signal);
  try {
    const res = await fetch(`${PINION_URL}${endpoint}`, {
      method: "POST",
      headers: buildIdentityHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(body),
      signal: fetchScope.signal,
    });
    const text = await res.text();
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && !res.ok && !("status" in parsed)) {
        return { ...parsed, status: res.status };
      }
      return parsed;
    } catch {
      return { ok: res.ok, status: res.status, raw: text };
    }
  } catch (err) {
    if (signal?.aborted) {
      return { ok: false, aborted: true, error: "操作已被用户停止" };
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    fetchScope.cleanup();
  }
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve(undefined);
  return new Promise<T | undefined>((resolve, reject) => {
    const onAbort = () => resolve(undefined);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) resolve(undefined);
        else reject(err);
      },
    );
  });
}

function asTextResult(data: unknown, isError = false) {
  const text = compactJson(data);
  return {
    content: [{ type: "text" as const, text }],
    details: typeof data === "object" && data !== null ? data : { text },
    ...(isError ? { isError: true } : {}),
  };
}

function resolveLiveSessionId(ctx?: { sessionManager?: unknown }): string | undefined {
  try {
    const sm = ctx?.sessionManager as { getSessionId?: () => unknown } | undefined;
    const live = typeof sm?.getSessionId === "function" ? sm.getSessionId() : undefined;
    if (typeof live === "string" && live.trim()) return live.trim();
  } catch {
    /* fall through to env */
  }
  return CURRENT_SESSION_ID || undefined;
}

export default function edaToolsExtension(pi: ExtensionAPI) {
  const interactiveState = createInteractiveSlimState();
  const schState = createSchSlimState();
  let baselineEpoch = 0;

  const resetAllDeltaBaselines = () => {
    baselineEpoch += 1;
    interactiveState.voxelByTicket.clear();
    clearSchSlimState(schState);
  };

  // Prevent late-arriving async responses from an older session/branch from polluting
  // the new session's delta cache (P1-R5).
  const selectSchState = (reqEpoch: number, reqSessionId: string | undefined, ctx?: { sessionManager?: unknown }) =>
    reqEpoch === baselineEpoch && reqSessionId === resolveLiveSessionId(ctx) ? schState : createSchSlimState();

  const selectInteractiveState = (
    reqEpoch: number,
    reqSessionId: string | undefined,
    ctx?: { sessionManager?: unknown },
  ) =>
    reqEpoch === baselineEpoch && reqSessionId === resolveLiveSessionId(ctx)
      ? interactiveState
      : createInteractiveSlimState();

  // Reset stateful delta baselines across all session lifecycle transitions
  // (start, switch, fork, compact, tree rewind) so stale baselines never leak across branches.
  pi.on("session_start", resetAllDeltaBaselines);
  pi.on("session_before_switch", resetAllDeltaBaselines);
  pi.on("session_before_fork", resetAllDeltaBaselines);
  pi.on("session_compact", resetAllDeltaBaselines);
  pi.on("session_tree", resetAllDeltaBaselines);

  // 0. Epoch/batch image pruning:
  // Keeps existing message prefixes immutable within each batch window (reducing KV cache resets)
  // while also enforcing a strict total-image-block ceiling across multi-image tool results.
  const KEEP_RECENT_TOOL_IMAGES = AGENT_ROLE === "audit" ? 3 : 2;
  const IMAGE_PRUNE_BATCH_SIZE = 4;
  pi.on("context", (event) => {
    const nextMessages = pruneHistoricalImagesBatch(event.messages, {
      keepRecent: KEEP_RECENT_TOOL_IMAGES,
      batchSize: IMAGE_PRUNE_BATCH_SIZE,
    });
    if (!nextMessages) return;
    return { messages: nextMessages };
  });

  // 0.5 Track B write-time context offloading for oversized static queries & MCP outputs (>8 KB):
  // Persists full output as lossless .yaml with line-numbered section index under `.eda-agent/offload/`
  // and returns a compact valid-JSON summary + file path at tool-return time (append-only; avoids mutating prior history prefix).
  pi.on("tool_result", (event, ctx) => {
    const blocks = Array.isArray(event.content) ? event.content : [];
    const sessionId = resolveLiveSessionId(ctx);

    // Guard against double-offloading when any block already carries an `_offloaded` receipt
    if (blocks.some((b) => b?.type === "text" && typeof b.text === "string" && isAlreadyOffloadedJsonText(b.text))) {
      return;
    }

    const hasNonText = blocks.some((b) => b?.type !== "text");
    let changed = false;
    let textOffloadedToYaml = false;
    let combinedOriginalText = "";
    let nextBlocks: typeof blocks = blocks;

    if (blocks.length > 0 && !hasNonText) {
      combinedOriginalText = blocks
        .map((b) => (b?.type === "text" && typeof b.text === "string" ? b.text : ""))
        .join("\n");
      const offloaded = maybeOffloadToolText({
        cwd: ctx.cwd,
        sessionId,
        toolName: event.toolName,
        text: combinedOriginalText,
        isError: event.isError,
      });
      if (offloaded) {
        nextBlocks = [{ type: "text" as const, text: offloaded.replacementText }];
        changed = true;
        if (offloaded.receipt) textOffloadedToYaml = true;
      }
    } else if (blocks.length > 0 && hasNonText) {
      // Preserve exact interleaving of text and image blocks (e.g. text A, image A, text B, image B)
      const rebuilt: typeof blocks = [];
      for (const block of blocks) {
        if (block?.type === "text" && typeof block.text === "string") {
          const offloaded = maybeOffloadToolText({
            cwd: ctx.cwd,
            sessionId,
            toolName: event.toolName,
            text: block.text,
            isError: event.isError,
          });
          if (offloaded) {
            rebuilt.push({ type: "text" as const, text: offloaded.replacementText });
            changed = true;
            if (offloaded.receipt) textOffloadedToYaml = true;
          } else {
            rebuilt.push(block);
          }
        } else {
          rebuilt.push(block);
        }
      }
      nextBlocks = rebuilt;
    }

    // Independently evaluate oversized MCP structuredContent (even if text was compactedOnly or separately offloaded!)
    const structured = (event as { structuredContent?: unknown }).structuredContent;
    if (structured !== undefined && structured !== null) {
      const structuredText = compactJson(structured);
      // Skip only when structuredContent is identical to text that was already archived to YAML
      let duplicatesOffloadedText = false;
      if (textOffloadedToYaml && combinedOriginalText.trim().startsWith("{")) {
        try {
          duplicatesOffloadedText = compactJson(JSON.parse(combinedOriginalText)) === structuredText;
        } catch {
          duplicatesOffloadedText = false;
        }
      }
      if (!duplicatesOffloadedText) {
        const offloaded = maybeOffloadToolText({
          cwd: ctx.cwd,
          sessionId,
          toolName: event.toolName,
          text: structuredText,
          isError: event.isError,
        });
        if (offloaded && offloaded.receipt) {
          nextBlocks = [...nextBlocks, { type: "text" as const, text: offloaded.replacementText }];
          changed = true;
        }
      }
    }

    if (!changed) return;
    return { content: nextBlocks };
  });

  // 0.9 Agent identity self-verification & runtime health card (ALL roles — always registered)
  pi.registerTool({
    name: "eda_agent_whoami",
    label: "核验当前 Agent 身份、绑定范围与运行时健康",
    description:
      "查询服务端对当前 Agent 进程的权威身份核验结果（角色、V4 阶段、绑定图页/模块工单/派发轮次、权限边界）及运行时健康状态（纯安全 Rust 核心、6 大神经模型与双 RAG 库在线情况）。首轮开工或需自证权限边界时调用。",
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, signal) {
      const canonicalStage = resolveCanonicalStage(AGENT_ROLE);
      const localCard = {
        role: AGENT_ROLE,
        canonicalStage,
        sessionId: CURRENT_SESSION_ID || null,
        boundTargetPage: BOUND_TARGET_PAGE || null,
        boundModuleId: BOUND_MODULE_ID || null,
        boundDispatchEpoch: BOUND_DISPATCH_EPOCH ?? null,
      };
      const raw = (await getJson("/api/agent/whoami", 10000, signal)) as Record<string, unknown> | null;
      if (raw && raw.ok === true && typeof raw.role === "string") {
        const card = {
          ok: true,
          verified: Boolean(raw.verified ?? true),
          authMode: typeof raw.authMode === "string" ? raw.authMode : IDENTITY_TOKEN ? "token" : "header",
          role: raw.role,
          canonicalStage: typeof raw.canonicalStage === "string" ? raw.canonicalStage : canonicalStage,
          sessionId: (raw.sessionId as string | null | undefined) ?? localCard.sessionId,
          boundTargetPage:
            (raw.boundTargetPage as string | null | undefined) ??
            (raw.targetPage as string | null | undefined) ??
            localCard.boundTargetPage,
          boundModuleId:
            (raw.boundModuleId as string | null | undefined) ??
            (raw.moduleId as string | null | undefined) ??
            localCard.boundModuleId,
          boundDispatchEpoch:
            (raw.boundDispatchEpoch as number | null | undefined) ??
            (raw.dispatchEpoch as number | null | undefined) ??
            localCard.boundDispatchEpoch,
          runtimeHealth: raw.runtimeHealth ?? null,
          ...(Array.isArray(raw.allowedCapabilities) ? { allowedCapabilities: raw.allowedCapabilities } : {}),
          ...(Array.isArray(raw.forbiddenCapabilities) ? { forbiddenCapabilities: raw.forbiddenCapabilities } : {}),
          ...(Array.isArray(raw.allowedTools) ? { allowedTools: raw.allowedTools } : {}),
          ...(Array.isArray(raw.forbiddenActions) ? { forbiddenActions: raw.forbiddenActions } : {}),
        };
        return asTextResult(card, false);
      }

      if (raw && raw.ok === false && typeof raw.status === "number" && (raw.status === 401 || raw.status === 403)) {
        return asTextResult(
          {
            ok: false,
            verified: false,
            status: raw.status,
            ...(typeof raw.code === "string" ? { code: raw.code } : {}),
            ...(typeof raw.error === "string" ? { error: raw.error } : {}),
            ...localCard,
          },
          true,
        );
      }

      // Graceful fallback when daemon lacks /api/agent/whoami or is unreachable
      let runtimeHealth: Record<string, unknown> = { daemonReachable: false };
      if (raw && typeof raw.status === "number" && raw.status === 404) {
        const [rustStatus, neuralStatus] = await Promise.all([
          getJson("/api/eda/pcb/rust-core/status", 2500, signal),
          getJson("/api/eda/neural/status", 2500, signal),
        ]);
        runtimeHealth = {
          daemonReachable: true,
          whoamiEndpointAvailable: false,
          rustCore: rustStatus && typeof rustStatus === "object" ? rustStatus : null,
          neuralModels: neuralStatus && typeof neuralStatus === "object" ? neuralStatus : null,
        };
      } else if (raw && typeof raw.error === "string") {
        runtimeHealth = { daemonReachable: false, error: raw.error };
      }

      return asTextResult(
        {
          ok: true,
          verified: false,
          authMode: "local_fallback",
          ...localCard,
          runtimeHealth,
        },
        false,
      );
    },
  });

  // 0A. High-level EDA project & pages overview (available to all roles)
  pi.registerTool({
    name: "eda_project_overview",
    label: "EDA 工程与图纸总览",
    description:
      "一步获取当前嘉立创 EDA 工程名、当前打开页面、全部原理图页清单（名称+UUID）、PCB 清单、当前页器件/导线/文本统计及整工程网表规模。查工程结构时优先调用本工具，不要盲猜底层 eda_query 方法名。",
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, signal) {
      const result = (await postJson("/api/eda/inspect/overview", {}, 25000, signal)) as { ok?: boolean };
      return asTextResult(result, result?.ok === false);
    },
  });

  // 0B. Compact summary of current schematic page (parts, netflags, netports, designer notes)
  pi.registerTool({
    name: "eda_schematic_summary",
    label: "当前原理图页精简清单",
    description:
      "读取当前打开原理图页的精简结构：当前页图框边界与绘图安全区 canvas（含 drawable_bbox、右下角标题栏 title_block_bbox、推荐主绘图区 recommended_main_area 及已有器件占用区）、器件清单（位号/型号/值/立创C编号/封装/primitiveId 及 dnp 标记）、电源与网络标签统计（netflag）、端口符号（netport）及文字注释（texts）。可选按关键词过滤或附带坐标。",
    parameters: Type.Object({
      target_page: Type.Optional(
        Type.String({
          description: "可选目标原理图页名或 UUID；传入时自动切换到该页再读取，避免读错当前活跃页",
        }),
      ),
      filter: Type.Optional(
        Type.String({
          description: "可选过滤关键词（按位号/型号/值/C编号/封装/端口名模糊匹配，如 'U'、'MS5351'、'CLK'）",
        }),
      ),
      include_coords: Type.Optional(
        Type.Boolean({
          description:
            "是否返回器件、旗标(netflag)、端口(netport)及文字注释(texts)的 primitiveId 与 (x, y, rotation) 坐标（用于定位或 eda_sch_edit 精准删改），默认 false",
        }),
      ),
      include_wires: Type.Optional(
        Type.Boolean({
          description:
            "是否同时返回当前页导线的精简清单（primitiveId、net 网络标签、line 坐标数组），便于直接传给 eda_sch_edit(modify/delete) 而无需翻查底层 eda_query，默认 false",
        }),
      ),
      limit: Type.Optional(
        Type.Number({ description: "最多返回器件数，默认 120，上限 300", minimum: 10, maximum: 300 }),
      ),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const reqEpoch = baselineEpoch;
      const reqSessionId = resolveLiveSessionId(ctx);
      const bound = resolveBoundPage(params.target_page, false);
      const result = (await postJson(
        "/api/eda/inspect/schematic",
        {
          target_page: bound.ok ? bound.page : params.target_page,
          filter: params.filter,
          include_coords: params.include_coords,
          include_wires: params.include_wires,
          limit: params.limit,
        },
        25000,
        signal,
      )) as { ok?: boolean; [k: string]: unknown };
      if (!result || result.ok === false) {
        return asTextResult(result, true);
      }
      const targetState = selectSchState(reqEpoch, reqSessionId, ctx);
      const slim = slimSchematicSummaryResult(result, targetState, {
        cwd: ctx.cwd,
        sessionId: reqSessionId,
        filter: params.filter,
        includeCoords: params.include_coords,
        includeWires: params.include_wires,
        limit: params.limit ?? 120,
      });
      return {
        content: [{ type: "text" as const, text: compactJson(slim) }],
        details: result,
      };
    },
  });

  // 0C. Cross-page real electrical netlist query (works across ALL schematic pages without switching pages!)
  pi.registerTool({
    name: "eda_netlist_query",
    label: "全工程跨页网表查询",
    description:
      "基于嘉立创 EDA 真实网表进行跨页查询（无需切页），按页分组并区分主动器件与阻容以兼顾可读性与上下文效率。支持按位号（designators）、网络名（nets，一次查多条网络时自动计算网络间是否独立及跨接器件 net_relations）、型号/关键词（search，也可搜 'DNP'）检索；默认紧凑视图 detail='compact'，需要展开全部阻容引脚号时传 detail='full'。",
    parameters: Type.Object({
      designators: Type.Optional(
        Type.Array(Type.String(), {
          description: "按位号精确查询器件所在页、BOM 与紧凑引脚连接，例如 ['U16', 'U14']",
        }),
      ),
      nets: Type.Optional(
        Type.Array(Type.String(), {
          description: "按网络名（精确或子串）查询按页分组的引脚及多网络间跨接关系，例如 ['D3V3', 'CORE_3V3', 'CORE_1V8']",
        }),
      ),
      search: Type.Optional(
        Type.String({
          description: "按型号/立创编号/描述/封装在当前原理图全部页中检索器件及引脚连接，例如 'ADC' 或 'DNP'",
        }),
      ),
      detail: Type.Optional(
        Type.Union([Type.Literal("compact"), Type.Literal("full")], {
          description: "输出详略度：'compact'（默认，按页分组并折叠常规阻容，直观省 token）或 'full'（逐脚展开全部阻容）",
        }),
      ),
      include_neighbors: Type.Optional(
        Type.Boolean({ description: "查器件引脚时是否附带同网络对端摘要，默认 true" }),
      ),
      include_auto_nets: Type.Optional(
        Type.Boolean({ description: "总览模式是否包含 $1Nxxx 自动网络名，默认 false" }),
      ),
      limit: Type.Optional(
        Type.Number({ description: "最多返回条数，默认 40，上限 120", minimum: 5, maximum: 120 }),
      ),
      refresh: Type.Optional(
        Type.Boolean({ description: "是否强制跳过 5 秒缓存重新向 EDA 拉取网表，默认 false" }),
      ),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const reqEpoch = baselineEpoch;
      const reqSessionId = resolveLiveSessionId(ctx);
      const result = (await postJson(
        "/api/eda/inspect/netlist",
        {
          designators: params.designators,
          nets: params.nets,
          search: params.search,
          detail: params.detail,
          include_neighbors: params.include_neighbors,
          include_auto_nets: params.include_auto_nets,
          limit: params.limit,
          refresh: params.refresh,
        },
        30000,
        signal,
      )) as { ok?: boolean; [k: string]: unknown };
      if (!result || result.ok === false) {
        return asTextResult(result, true);
      }
      const targeted = Boolean(
        (Array.isArray(params.designators) && params.designators.length > 0) ||
          (Array.isArray(params.nets) && params.nets.length > 0) ||
          (typeof params.search === "string" && params.search.trim().length > 0),
      );
      const targetState = selectSchState(reqEpoch, reqSessionId, ctx);
      const slim = slimNetlistQueryResult(result, targetState, {
        cwd: ctx.cwd,
        sessionId: reqSessionId,
        targeted,
        detail: params.detail,
        includeAutoNets: params.include_auto_nets,
        limit: params.limit ?? 40,
        refresh: params.refresh,
      });
      return {
        content: [{ type: "text" as const, text: compactJson(slim) }],
        details: result,
      };
    },
  });

  // 0D. Exact component pin coordinates + net names on current schematic page
  pi.registerTool({
    name: "eda_component_pins",
    label: "器件引脚坐标与网络查询",
    description:
      "查询当前原理图页上【已放置】器件的精确引脚编号、引脚名、画布绝对坐标 (x, y) 及所属网络名。原理图连线施工或核对已摆器件引脚坐标时使用（查未放置库器件的符号引脚请用 search_parts(lcsc_ids=[...], inspect_eda_lib=true) 或 eda_sch_place(preview_only=true)）。",
    parameters: Type.Object({
      target_page: Type.Optional(
        Type.String({
          description: "可选目标原理图页名或 UUID（脚本子会话若已绑定专属图页则默认自动锁定该页）",
        }),
      ),
      designators: Type.Optional(
        Type.Array(Type.String(), {
          description: "当前页器件位号列表，例如 ['U3', 'C12']",
        }),
      ),
      primitive_ids: Type.Optional(
        Type.Array(Type.String(), {
          description: "可选：按 primitiveId 列表查询（适合无位号或刚放置的器件）",
        }),
      ),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const bound = resolveBoundPage(params.target_page, false);
      const result = (await postJson(
        "/api/eda/inspect/pins",
        {
          target_page: bound.ok ? bound.page : params.target_page,
          designators: params.designators,
          primitive_ids: params.primitive_ids,
        },
        25000,
        signal,
      )) as { ok?: boolean; [k: string]: unknown };
      if (!result || result.ok === false) {
        return asTextResult(result, true);
      }
      const slim = slimComponentPinsResult(result, {
        cwd: ctx.cwd,
        sessionId: resolveLiveSessionId(ctx),
      });
      return {
        content: [{ type: "text" as const, text: compactJson(slim) }],
        details: result,
      };
    },
  });

  // 0E. Unambiguous schematic DRC check with page-name mapped error/warning details
  pi.registerTool({
    name: "eda_drc_check",
    label: "原理图 DRC 检查",
    description:
      "执行嘉立创 EDA 原理图 DRC 电气规则检查，直接明确返回「通过」或「不通过」及每一条错误/警告的规则名、所在原理图页名与器件/网络名（避免底层 sch_Drc.check 返回布尔值产生歧义）。",
    parameters: Type.Object({
      strict: Type.Optional(
        Type.Boolean({ description: "是否启用严格模式（警告也视为不通过），默认 false" }),
      ),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const result = (await postJson(
        "/api/eda/inspect/drc",
        { strict: params.strict === true },
        25000,
        signal,
      )) as { ok?: boolean; [k: string]: unknown };
      if (!result || result.ok === false) {
        return asTextResult(result, true);
      }
      const slim = slimDrcCheckResult(result, {
        cwd: ctx.cwd,
        sessionId: resolveLiveSessionId(ctx),
      });
      const isDrcErr =
        slim.ok === false ||
        slim.drc_invalid_response === true ||
        slim.drc_execution_failed === true;
      return {
        content: [{ type: "text" as const, text: compactJson(slim) }],
        details: result,
        ...(isDrcErr ? { isError: true } : {}),
      };
    },
  });

  // 0F. Render any schematic page as a PNG image directly into multimodal model input
  pi.registerTool({
    name: "eda_render_schematic",
    label: "渲染原理图页为图片",
    description:
      "将指定原理图页或围绕某器件位号（ref，如 'CODER'、'U1'）的局部电路渲染为高清 PNG 图片，直接作为视觉图像返回并保存到 .eda-agent/renders/（纯文本模型可将返回的 local_path 传给 eda_analyze_image 解读）。⚠️ 在 PCB 标签页调用时务必传入 ref（主件位号，如 'CODER'）和/或 page（可从开局上下文或 eda_pcb_inspect_selection 返回的 schematic_pages 直接获取，切勿两者都省略浪费试错）。传入 ref 时自动跨页定位器件及周边外围件并免切标签页直出局部高清图。",
    parameters: Type.Object({
      page: Type.Optional(
        Type.String({
          description: "要渲染的原理图页名称（如 'QSD_LO'、'Core1106'、'Schematic1/BPF'）或页 UUID；传 ref 时可省略，自动跨页定位",
        }),
      ),
      ref: Type.Optional(
        Type.String({
          description:
            "可选主器件位号（如 'CODER'、'U1'）。传入后自动在原理图中定位该器件并裁剪其周围局部高清区域，无需切离当前 PCB 标签页",
        }),
      ),
      neighbor_refs: Type.Optional(
        Type.Array(Type.String(), {
          description: "可选同模块周边外围件位号列表（如 ['R30','C85','C83','C84']），自动并入局部裁剪框内以便看清整条支路",
        }),
      ),
      margin: Type.Optional(
        Type.Number({
          description: "围绕 ref 裁剪的外扩原理图坐标边距（默认 380，范围 120~1200）",
          minimum: 120,
          maximum: 1200,
        }),
      ),
      mode: Type.Optional(
        Type.Union([Type.Literal("full"), Type.Literal("viewport")], {
          description: "'full'（默认，导出整页清晰原理图 PNG）或 'viewport'（快速截取当前编辑器视口画面）",
        }),
      ),
      width: Type.Optional(
        Type.Number({
          description: "整页或局部区域导出时的图片像素宽度，默认 1800，范围 800~3200",
          minimum: 800,
          maximum: 3200,
        }),
      ),
      region: Type.Optional(
        Type.Object(
          {
            minX: Type.Number({ description: "局部放大区域最小 X 坐标" }),
            minY: Type.Number({ description: "局部放大区域最小 Y 坐标" }),
            maxX: Type.Number({ description: "局部放大区域最大 X 坐标" }),
            maxY: Type.Number({ description: "局部放大区域最大 Y 坐标" }),
          },
          {
            description:
              "可选局部高清放大区域（基于 EasyEDA Pro CLI SCH_Document.renderRegion，跨页免切标签页直出局部高清图，特别适合审计员放大细看密集区/文字叠压/连线细节）",
          },
        ),
      ),
      restore_tab: Type.Optional(
        Type.Boolean({
          description: "渲染非当前页后是否自动切回用户原本打开的标签页，默认 true",
        }),
      ),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const bound = resolveBoundPage(params.page, false);
      const result = (await postJson(
        "/api/eda/inspect/render",
        {
          page: bound.ok ? bound.page : params.page,
          ref: params.ref,
          neighbor_refs: params.neighbor_refs,
          margin: params.margin,
          mode: params.mode,
          width: params.width,
          region: params.region,
          restore_tab: params.restore_tab,
          cwd: ctx.cwd,
        },
        45000,
        signal,
      )) as {
        ok?: boolean;
        base64?: string;
        mimeType?: string;
        page?: string;
        schematic?: string;
        page_uuid?: string;
        mode?: string;
        width?: number;
        size_kb?: number;
        local_path?: string;
        error?: string;
      };

      if (!result || result.ok === false || !result.base64) {
        return asTextResult(result ?? { ok: false, error: "渲染原理图失败" }, true);
      }

      const { base64, ...meta } = result;
      const mimeType = result.mimeType || "image/png";
      return {
        content: [
          {
            type: "text" as const,
            text: compactJson(meta),
          },
          {
            type: "image" as const,
            data: base64,
            mimeType,
          },
        ],
        details: meta,
      };
    },
  });

  // 1. Low-level read-only EDA bridge query (escape hatch for advanced APIs)
  pi.registerTool({
    name: "eda_query",
    label: "EDA 底层只读 RPC",
    description:
      "底层只读调用嘉立创 EDA 专业版扩展 API（严禁写方法）。查工程/原理图/网表/引脚/DRC 以及获取旗标/端口/注释的 primitiveId 请优先用 eda_project_overview、eda_schematic_summary(include_coords=true)、eda_netlist_query、eda_component_pins、eda_drc_check；查立创料/封装/eda_device_uuid 请直接用 search_parts(query 或 lcsc_ids)。常用合法底层 API：dmt_Project.getCurrentProjectInfo、dmt_SelectControl.getCurrentDocumentInfo、dmt_Schematic.getAllSchematicPagesInfo、sch_PrimitiveComponent.get(primitiveId)、sch_PrimitiveComponent.getAllPrimitiveId('part'|'netflag'|'netport')、sch_PrimitiveComponent.getAllPinsByPrimitiveId(primitiveId)、sch_PrimitiveWire.getAll、sch_PrimitiveText.getAll。注意：不存在 sch_Net / sch_SchematicPage / sch_PrimitiveNetFlag / sch_PrimitiveNetPort / sch_PrimitiveNetLabel / getAllByPrimitiveId。",
    parameters: Type.Object({
      method: Type.String({
        description: "合法 EDA API 方法路径（不含前缀 eda.），例如 sch_Drc.check 或 lib_Device.getByLcscIds",
      }),
      args: Type.Optional(
        Type.Array(Type.Any(), {
          description: "传给该 EDA API 方法的参数数组，默认为空数组 []",
        }),
      ),
    }),
    async execute(_toolCallId, params, signal) {
      const result = (await postJson(
        "/api/eda/rpc",
        {
          mode: "query",
          role: AGENT_ROLE,
          method: params.method,
          args: params.args ?? [],
        },
        25000,
        signal,
      )) as { ok?: boolean };
      return asTextResult(result, result?.ok === false);
    },
  });

  // 1B. Full-page / Full-project deterministic schematic audit (read-only)
  if (
    AGENT_ROLE === "audit" ||
    AGENT_ROLE === "orchestrator" ||
    AGENT_ROLE === "script" ||
    AGENT_ROLE === "general"
  ) {
    pi.registerTool({
      name: "eda_sch_audit",
      label: "原理图全景静态与蓝图审计",
      description:
        "只读一键全景体检（支持单页 scope='page' 或跨全工程分页 scope='project'）：自动聚类页面功能模块岛，精准检测出页/压标题栏、Pin-First 偏栅格、模块重叠/间距过紧、倒置 VCC/GND、竖排线标、0脚孤立废线、缺模块框、严格 DRC、跨页孤立 NetPort（含拼写近似纠错）、单脚孤立网，以及与 .eda-agent/modules/*/circuit.yaml 的逐脚蓝图对账（尊重 DNP）。整修版面前务必先调本工具定位问题。",
      parameters: Type.Object({
        scope: Type.Optional(
          Type.Union([Type.Literal("page"), Type.Literal("project")], {
            description: "'page'（默认，检查单页）或 'project'（跨全工程所有原理图页体检并自动切回原标签页）",
          }),
        ),
        page: Type.Optional(
          Type.String({ description: "scope='page' 时可选：目标原理图页名称或 UUID；省略则检查当前页" }),
        ),
        grid: Type.Optional(
          Type.Union([Type.Literal("auto"), Type.Literal(5), Type.Literal(10)], {
            description: "Pin-First 栅格检测基准：'auto'（默认，优先10、遇半格符号退守5）、5 或 10",
          }),
        ),
        compare_blueprints: Type.Optional(
          Type.Boolean({ description: "是否与 .eda-agent/modules/*/circuit.yaml 做逐件逐脚蓝图对账，默认 true" }),
        ),
        run_drc: Type.Optional(
          Type.Boolean({ description: "是否附带执行严格原理图 DRC，默认 true" }),
        ),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const reqEpoch = baselineEpoch;
        const reqSessionId = resolveLiveSessionId(ctx);
        const bound = resolveBoundPage(params.page, false);
        const result = (await postJson(
          "/api/eda/sch/audit",
          {
            ...params,
            ...(params.scope !== "project" && bound.ok && bound.page ? { page: bound.page } : {}),
            role: AGENT_ROLE,
            cwd: ctx.cwd,
          },
          45000,
          signal,
        )) as { ok?: boolean; [k: string]: unknown };
        if (!result || result.ok === false) {
          return asTextResult(result, true);
        }
        const targetState = selectSchState(reqEpoch, reqSessionId, ctx);
        const slim = slimSchAuditResult(result, targetState, {
          cwd: ctx.cwd,
          sessionId: reqSessionId,
        });
        return {
          content: [{ type: "text" as const, text: compactJson(slim) }],
          details: result,
        };
      },
    });
  }

  // 1B.5 Dual-tier deterministic electrical verification (Tier-1 13 worst-case calculators + Tier-2 pure safe Rust MNA)
  if (AGENT_ROLE === "selection" || AGENT_ROLE === "audit" || AGENT_ROLE === "general") {
    pi.registerTool({
      name: "eda_sch_electrical_verify",
      label: "原理图双级物理电气验算与 Rust MNA 仿真门禁",
      description:
        "纯自研零外部依赖的双级电气验证工具：Tier-1 内置 13 项最坏角解析计算器（i2c_pullup / lc_filter / rc_filter / ldo_feedback / buck_power_stage / crystal_osc / esd_stub / logic_levels / led_series / sar_adc_bucket / thermal_budget / inrush_slew / pmos_revpol）；Tier-2 纯安全 Rust 微型 MNA 线性 AC/瞬态引擎（<0.2ms，支持 SPARAM2 / PDN_Z11 / TIAN_AC / TRAN，须附带 mnaSpecs 验收指标否则仅返回 MEASURED_ONLY->UNKNOWN）。服务端签发带同版 contentHash 与有效期的权威 reportId，供 S2/S4 直接传入 submit_artifact 通过验证门禁。",
      parameters: Type.Object({
        cwd: Type.Optional(Type.String({ description: "可选：工程根目录，默认当前工作区" })),
        taskId: Type.Optional(Type.String({ description: "绑定任务 ID（如 T1-power），用于服务端证据台账归属与自动哈希绑定" })),
        moduleId: Type.Optional(Type.String({ description: "可选：绑定模块 ID" })),
        contentHash: Type.Optional(
          Type.String({ description: "可选：目标 circuit.yaml 内容 SHA-256 哈希（省略且提供 taskId 时自动读取已落盘 circuit.yaml 计算）" }),
        ),
        circuitYamlHash: Type.Optional(Type.String({ description: "可选：circuit.yaml 的 SHA-256 哈希" })),
        template: Type.Optional(
          Type.String({
            description:
              "单模板快捷调用名称（13 模板之一：i2c_pullup / lc_filter / rc_filter / ldo_feedback / buck_power_stage / crystal_osc / esd_stub / logic_levels / led_series / sar_adc_bucket / thermal_budget / inrush_slew / pmos_revpol）",
          }),
        ),
        params: Type.Optional(
          Type.Record(Type.String(), Type.Any(), {
            description: "配合单模板 template 传入的最坏角参数对象（含 min/nom/max 区间，缺边界将严格返回 UNKNOWN）",
          }),
        ),
        checks: Type.Optional(
          Type.Array(
            Type.Object({
              template: Type.String({ description: "Tier-1 验算模板名" }),
              params: Type.Record(Type.String(), Type.Any(), { description: "模板参数对象" }),
            }),
            { description: "批量 Tier-1 最坏角验算清单（推荐一次提交本模块所有关键子电路检查）" },
          ),
        ),
        mna: Type.Optional(
          Type.Object(
            {
              mode: Type.Union([
                Type.Literal("SPARAM2"),
                Type.Literal("PDN_Z11"),
                Type.Literal("TIAN_AC"),
                Type.Literal("TRAN"),
              ]),
              p1: Type.Number({ description: "SPARAM2/PDN_Z11/TIAN_AC: f_start_hz；TRAN: dt_s" }),
              p2: Type.Number({ description: "SPARAM2/PDN_Z11/TIAN_AC: f_stop_hz；TRAN: t_stop_s" }),
              p3: Type.Number({ description: "SPARAM2/PDN_Z11/TIAN_AC: n_pts；TRAN: out_stride" }),
              elements: Type.Array(Type.Any(), { description: "MNA 线性网表元件数组（R/L/C/K/V/I/G/E/OPAMP 等）" }),
              ports: Type.Optional(Type.Array(Type.Any(), { description: "SPARAM2/PDN_Z11 端口定义 [{ idx, nPos, nNeg, z0Ohm }]" })),
              tianProbe: Type.Optional(
                Type.Object({ nodeE: Type.String(), nodeF: Type.String() }, { description: "TIAN_AC 环路探针节点" }),
              ),
              probeNodes: Type.Optional(
                Type.Array(Type.Object({ label: Type.String(), nodeName: Type.String() }), {
                  description: "TRAN 瞬态观测节点列表",
                }),
              ),
              missingEvidence: Type.Optional(Type.Array(Type.String())),
              specs: Type.Optional(Type.Record(Type.String(), Type.Any(), { description: "可选：内嵌 Tier-2 MNA 验收指标" })),
            },
            { description: "可选：Tier-2 纯安全 Rust 微型 MNA 线性 AC 扫频或瞬态仿真请求" },
          ),
        ),
        mnaSpecs: Type.Optional(
          Type.Record(Type.String(), Type.Any(), {
            description: "可选：显式 Tier-2 MNA 验收门槛（sparam2 / tianAc / pdnZ11 / tran），缺门槛则仅测量不放行 PASS",
          }),
        ),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const effectiveCwd = (params.cwd ?? ctx.cwd ?? "").trim() || undefined;
        const effectiveTaskId = (params.taskId ?? process.env.EDA_TASK_ID ?? "").trim() || undefined;
        const autoHash =
          !params.contentHash && !params.circuitYamlHash
            ? computeModuleCircuitYamlHash(effectiveCwd, effectiveTaskId)
            : undefined;
        const effectiveContentHash = params.contentHash?.trim() || params.circuitYamlHash?.trim() || autoHash;
        const effectiveYamlHash = params.circuitYamlHash?.trim() || autoHash;

        const body: Record<string, unknown> = {
          ...(effectiveCwd ? { cwd: effectiveCwd, projectDir: effectiveCwd } : {}),
          ...(effectiveTaskId ? { taskId: effectiveTaskId } : {}),
          ...(params.moduleId?.trim() ? { moduleId: params.moduleId.trim() } : {}),
          ...(effectiveContentHash ? { contentHash: effectiveContentHash } : {}),
          ...(effectiveYamlHash ? { circuitYamlHash: effectiveYamlHash } : {}),
          ...(params.template ? { template: params.template } : {}),
          ...(params.params ? { params: params.params } : {}),
          ...(Array.isArray(params.checks) ? { checks: params.checks } : {}),
          ...(params.mna ? { mna: params.mna } : {}),
          ...(params.mnaSpecs ? { mnaSpecs: params.mnaSpecs } : {}),
        };

        const result = (await postJson(
          "/api/eda/sch/electrical-verify",
          body,
          30000,
          signal,
        )) as Record<string, unknown> | null;
        if (!result || result.ok === false) {
          return asTextResult(result ?? { ok: false, error: "电气验证调用失败" }, true);
        }

        const tier1Raw = Array.isArray(result.tier1) ? (result.tier1 as Array<Record<string, unknown>>) : [];
        const tier1Compact = tier1Raw.map((t) => ({
          template: t.template,
          target: t.target,
          verdict: t.verdict,
          missingEvidence: Array.isArray(t.missingEvidence) && t.missingEvidence.length > 0 ? t.missingEvidence : undefined,
          assertions: Array.isArray(t.assertions)
            ? (t.assertions as Array<Record<string, unknown>>).map((a) => ({
                id: a.id,
                metric: a.metric,
                verdict: a.verdict,
                ...(a.worstValue !== undefined ? { worstValue: a.worstValue } : {}),
                ...(a.limit !== undefined ? { limit: a.limit } : {}),
                ...(a.margin !== undefined ? { margin: a.margin } : {}),
                ...(a.unit ? { unit: a.unit } : {}),
                detail: a.detail,
              }))
            : [],
        }));

        let tier2Compact: Record<string, unknown> | undefined;
        if (result.tier2Mna || result.tier2Evaluation) {
          const mnaRaw = (result.tier2Mna ?? {}) as Record<string, unknown>;
          const evalRaw = (result.tier2Evaluation ?? {}) as Record<string, unknown>;
          const stripPoints = (obj: unknown) => {
            if (!obj || typeof obj !== "object") return undefined;
            const { points, samples, ...rest } = obj as Record<string, unknown>;
            return {
              ...rest,
              ...(Array.isArray(points) ? { pointCount: points.length } : {}),
              ...(Array.isArray(samples) ? { sampleCount: samples.length } : {}),
            };
          };
          tier2Compact = {
            mode: mnaRaw.mode,
            status: mnaRaw.status,
            durationMs: mnaRaw.durationMs,
            ...(evalRaw.verdict ? { verdict: evalRaw.verdict } : {}),
            ...(evalRaw.measurementStatus ? { measurementStatus: evalRaw.measurementStatus } : {}),
            ...(Array.isArray(evalRaw.assertions) ? { assertions: evalRaw.assertions } : {}),
            ...(Array.isArray(evalRaw.missingEvidence) && evalRaw.missingEvidence.length > 0
              ? { missingEvidence: evalRaw.missingEvidence }
              : {}),
            ...(mnaRaw.sparam2 ? { sparam2: stripPoints(mnaRaw.sparam2) } : {}),
            ...(mnaRaw.pdnZ11 ? { pdnZ11: stripPoints(mnaRaw.pdnZ11) } : {}),
            ...(mnaRaw.tianAc ? { tianAc: stripPoints(mnaRaw.tianAc) } : {}),
            ...(mnaRaw.tran ? { tran: stripPoints(mnaRaw.tran) } : {}),
          };
        }

        const compact = {
          ok: true,
          overallVerdict: result.overallVerdict,
          reportId: result.reportId,
          ...(effectiveContentHash ? { contentHash: effectiveContentHash } : {}),
          ...(effectiveTaskId ? { taskId: effectiveTaskId } : {}),
          verifiedAt: result.verifiedAt,
          expiresAt: result.expiresAt,
          missingEvidence: result.missingEvidence ?? [],
          tier1: tier1Compact,
          ...(tier2Compact ? { tier2: tier2Compact } : {}),
        };
        return {
          content: [{ type: "text" as const, text: compactJson(compact) }],
          details: result,
        };
      },
    });
  }

  // 1C. Topology-preserving geometric tidy engine (audit & script roles ONLY)
  if (AGENT_ROLE === "audit" || AGENT_ROLE === "script") {
    pi.registerTool({
      name: "eda_sch_tidy",
      label: "保拓扑版面整修引擎（归位/重排/栅格/外框）",
      description:
        "确定性保拓扑几何整修引擎：以「功能模块岛」为刚体原子平移器件+内部导线+旗标+端口+注释（自动保护跨模块桥接线不断线），内置整修前后网表不变量 Diff 门禁与自动回滚！支持 operations 任意组合：home_to_sheet（出页与撞标题栏模块刚体归位）、reflow_modules（全页宽松 2D 重排与居中）、snap_grid（Pin-First 真实引脚栅格对齐，避开半格器件陷阱）、sync_frames（按新位置自动重绘整齐模块外框+标题+简述并清残框）、clean_orphan_wires（仅清理0脚孤立废线）。强烈建议先传 dry_run=true 预览方案；若报 sheet_overflow=true 表示当前图幅真塞不下，绝不强压叠图，请调 ask_user 请用户选放大图幅或拆新页。",
      parameters: Type.Object({
        target_page: Type.Optional(
          Type.String({ description: "目标原理图页名称或 UUID；省略则整理当前页" }),
        ),
        operations: Type.Optional(
          Type.Array(
            Type.Union([
              Type.Literal("home_to_sheet"),
              Type.Literal("reflow_modules"),
              Type.Literal("snap_grid"),
              Type.Literal("sync_frames"),
              Type.Literal("clean_orphan_wires"),
            ]),
            {
              description:
                "要执行的整修动作列表，默认 ['home_to_sheet', 'snap_grid']；整页完工精修常用 ['snap_grid', 'reflow_modules', 'sync_frames', 'clean_orphan_wires']",
            },
          ),
        ),
        dry_run: Type.Optional(
          Type.Boolean({ description: "为 true 时仅预览刚体移动向量、前后 bbox 与是否溢页，不改画布（推荐先跑）" }),
        ),
        grid: Type.Optional(
          Type.Union([Type.Literal("auto"), Type.Literal(5), Type.Literal(10)], {
            description: "Pin-First 栅格精度：'auto'（默认，优先10、半格器件退守5）、5 或 10",
          }),
        ),
        module_gap: Type.Optional(
          Type.Number({ description: "重排时模块外框之间的目标间距（10 mil 单位），默认 110" }),
        ),
        cluster_order: Type.Optional(
          Type.Array(Type.String(), {
            description: "可选：指定重排时的模块岛排列顺序（按 eda_sch_audit 返回的 cluster.id，从左上到右下）",
          }),
        ),
        explicit_moves: Type.Optional(
          Type.Array(
            Type.Object({
              cluster_id: Type.String({ description: "模块岛 ID（来自 eda_sch_audit）" }),
              dx: Type.Number({ description: "X 方向刚体平移量（+X 向右）" }),
              dy: Type.Number({ description: "Y 方向刚体平移量（+Y 向上）" }),
            }),
            { description: "可选：手动指定某些模块岛的精确刚体平移向量（跳过自动重排）" },
          ),
        ),
        frame_descriptions: Type.Optional(
          Type.Record(
            Type.String(),
            Type.Object({
              title: Type.Optional(Type.String({ description: "模块外框标题" })),
              description: Type.Optional(Type.String({ description: "模块一行简明功能说明" })),
              color: Type.Optional(Type.String({ description: "外框颜色，默认 #2563EB" })),
            }),
            { description: "可选：sync_frames 时为指定 cluster_id 自定义标题与一句话功能描述" },
          ),
        ),
        verify_netlist: Type.Optional(
          Type.Boolean({ description: "整修前后是否自动执行网表等价性校验门禁，默认 true" }),
        ),
        auto_rollback: Type.Optional(
          Type.Boolean({ description: "若网表门禁检测到任何连线变化是否自动回滚全部坐标，默认 true" }),
        ),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const bound = resolveBoundPage(params.target_page, true);
        if (!bound.ok) return asTextResult({ ok: false, error: bound.error }, true);
        const result = (await postJson(
          "/api/eda/sch/tidy",
          {
            ...params,
            target_page: bound.page,
            role: AGENT_ROLE,
            cwd: ctx.cwd,
          },
          60000,
          signal,
        )) as { ok?: boolean };
        return asTextResult(result, result?.ok === false);
      },
    });
  }

  // Shared PinAlignSchema for script & audit layout/re-routing tools
  const PinAlignSchema = Type.Object(
    {
      my_pin: Type.String({ description: "本器件要对齐的引脚号或引脚名，如 '2'、'1'、'A'" }),
      to: Type.String({
        description: "目标锚点引脚 '位号.引脚号/名'（如 'U1.12'），支持画布已有器件或同批次前面刚摆的器件",
      }),
      gap: Type.Optional(
        Type.Number({
          description: "沿目标引脚向外引出方向退出的距离（10 mil 单位，如 50~80）；与 offset_x/offset_y 可叠加",
        }),
      ),
      offset_x: Type.Optional(Type.Number({ description: "相对目标引脚的附加 X 偏移（10 mil 单位），默认 0" })),
      offset_y: Type.Optional(Type.Number({ description: "相对目标引脚的附加 Y 偏移（10 mil 单位），默认 0" })),
    },
    { description: "按引脚精确对齐摆放（服务端自动根据符号几何反解并零误差闭环修正，无需心算坐标）" },
  );

  // 2A. High-level declarative schematic placement (script role ONLY — audit cannot add BOM parts)
  if (AGENT_ROLE === "script") {
    pi.registerTool({
      name: "eda_sch_place",
      label: "原理图几何预查与对齐放器件",
      description:
        "支持两种模式：(1) preview_only=true（先跑一次）：不改画布，返回安全区 canvas、推荐起步坐标 suggested_start 及待摆器件真实尺寸、各边引脚分布与 rotate_hint；(2) 微子块摆放（单批上限 8 颗，建议每块 2~5 颗，摆 1 块立刻连线再开下一块，严禁预先脑算全模块坐标）：原理图只为易懂易读（不是 PCB 布局），主干 IC/连接器外缘净空 >= 120~180 给引脚留足走线走廊，外围阻容/旁路件优先用 align:{my_pin,to,gap:50~80} 对齐引脚（竖直挂水平干线下时服务端自动下沉 20 留短绿线，避免引脚尖顶死干线）。写前自动拦截碰撞/标题栏侵入，摆完返回精确引脚坐标、layout_warnings 及下一子块宽敞起点 canvas_occupancy。",
      parameters: Type.Object({
        target_page: Type.Optional(
          Type.String({ description: "可选目标原理图页名或 UUID；不传则画在当前页" }),
        ),
        preview_only: Type.Optional(
          Type.Boolean({
            description:
              "设为 true 时仅预查图框安全区和所有器件的符号尺寸/引脚分布/默认朝向（不修改画布，components 只需填 ref 和 lcsc/eda_device_uuid）",
          }),
        ),
        components: Type.Optional(
          Type.Array(
            Type.Object({
              ref: Type.String({ description: "位号，如 U1、C1、R1" }),
              lcsc: Type.Optional(Type.String({ description: "立创 C 编号（推荐），如 C47773、C1525" })),
              eda_device_uuid: Type.Optional(Type.String({ description: "立创 EDA 器件 UUID（无 lcsc 时兜底）" })),
              library_uuid: Type.Optional(Type.String({ description: "可选库 UUID，默认立创系统库" })),
              x: Type.Optional(Type.Number({ description: "绝对 X 坐标（10 mil 单位；使用 align 或 preview_only 时可省略）" })),
              y: Type.Optional(Type.Number({ description: "绝对 Y 坐标（10 mil 单位；使用 align 或 preview_only 时可省略）" })),
              align: Type.Optional(PinAlignSchema),
              rotation: Type.Optional(Type.Number({ description: "逆时针旋转角度 0/90/180/270，默认 0" })),
              mirror: Type.Optional(Type.Boolean({ description: "是否水平镜像，默认 false" })),
              value: Type.Optional(Type.String({ description: "可选覆盖显示值，如 '100nF' 或 '10k'" })),
              dnp: Type.Optional(Type.Boolean({ description: "是否不贴片（DNP，addIntoBom=false），默认 false" })),
              add_into_pcb: Type.Optional(Type.Boolean({ description: "是否转到 PCB，默认 true" })),
              sub_part: Type.Optional(Type.String({ description: "多单元器件子部件名（可选）" })),
            }),
            { description: "要预查或放置的器件清单（同批次中靠后的器件可直接 align 到靠前的器件）" },
          ),
        ),
        region_box: Type.Optional(
          Type.Object({
            x: Type.Optional(Type.Number({ description: "左上角 X（auto_fit=true 时自动计算）" })),
            y: Type.Optional(Type.Number({ description: "左上角 Y（最大 Y，auto_fit=true 时自动计算）" })),
            width: Type.Optional(Type.Number({ description: "宽度（auto_fit=true 时自动计算）" })),
            height: Type.Optional(Type.Number({ description: "高度（auto_fit=true 时自动计算）" })),
            auto_fit: Type.Optional(
              Type.Boolean({ description: "自动按本次放置器件或 refs 指定位号的外框 + margin 包裹生成模块框" }),
            ),
            refs: Type.Optional(
              Type.Array(Type.String(), {
                description:
                  "可选：指定画布上已放置的本模块全部位号（如 ['U3','R20','C20','C21','C22','C23','SW1','J20']），可单独调用 eda_sch_place(region_box={auto_fit:true,refs:[...],title,description}) 为完工模块加框",
              }),
            ),
            margin: Type.Optional(Type.Number({ description: "auto_fit 外扩边距，默认 65" })),
            title: Type.Optional(Type.String({ description: "模块框标题，如 'T3: CH32V003 主控与最小系统'" })),
            description: Type.Optional(
              Type.String({ description: "可选：模块框顶部一行简明功能描述，如 '内部HSI 24MHz | 单线SDI调试 | 10k+100nF复位'" }),
            ),
            color: Type.Optional(Type.String({ description: "边框颜色，默认 '#2563EB'" })),
          }),
        ),
        notes: Type.Optional(
          Type.Array(
            Type.Object({
              x: Type.Number(),
              y: Type.Number(),
              text: Type.String(),
              color: Type.Optional(Type.String()),
            }),
            { description: "可选原理图文字注释列表（放在模块上方或空白处，避免压住器件）" },
          ),
        ),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const reqEpoch = baselineEpoch;
        const reqSessionId = resolveLiveSessionId(ctx);
        const bound = resolveBoundPage(params.target_page, params.preview_only !== true);
        if (!bound.ok) return asTextResult({ ok: false, error: bound.error }, true);
        const result = (await postJson(
          "/api/eda/sch/place",
          {
            role: AGENT_ROLE,
            target_page: bound.page,
            preview_only: params.preview_only,
            components: params.components,
            region_box: params.region_box,
            notes: params.notes,
          },
          180000,
          signal,
        )) as { ok?: boolean; [k: string]: unknown };
        if (!result || result.ok === false) {
          return asTextResult(result, true);
        }
        const targetState = selectSchState(reqEpoch, reqSessionId, ctx);
        const slim = slimSchPlaceResult(result, targetState, {
          cwd: ctx.cwd,
          sessionId: reqSessionId,
        });
        return {
          content: [{ type: "text" as const, text: compactJson(slim) }],
          details: result,
        };
      },
    });
  }

  // 2A-2. Declarative schematic wiring & edit/re-layout (script AND audit roles)
  // Audit can move/rotate/align parts and delete/re-route messy wires/flags/ports directly,
  // while server-side guards block audit from deleting BOM parts.
  if (AGENT_ROLE === "script" || AGENT_ROLE === "audit") {
    pi.registerTool({
      name: "eda_sch_connect",
      label: "原理图避障连线与汇流旗标",
      description:
        "声明式批量连线与挂旗标（支持 script 施工与 audit 挪件后重布）。规范：(1) 电源/地一律放 flags 挂标准 Power/GND 符号（严禁对电源/地用 ports/NET 标签或 eda_mutate）；(2) 同页近距信号优先物理导线直连（已直连的局部内部节点保留自动网名即可），跨子块/跨页普通信号一律用方向准确的 ports（网络端口 IN/OUT/BI），不要用 NET 网络标号飞线；(3) 引脚顺向出线>=10格防尖端90°直折、避让已放旗标、防冗余U型自环、旗标/端口方向对齐与夹缝 L 形避让均由服务端自动完成，日常留空 rotation/stub/bend_y。",
      parameters: Type.Object({
        target_page: Type.Optional(
          Type.String({ description: "可选目标原理图页名或 UUID；不传则操作当前页" }),
        ),
        wires: Type.Optional(
          Type.Array(
            Type.Object({
              from: Type.String({ description: "起点：'位号.引脚号'（如 'U1.5'）或坐标 'x,y'" }),
              to: Type.String({ description: "终点：'位号.引脚号'（如 'C1.1'）或坐标 'x,y'" }),
              net: Type.Optional(
                Type.String({
                  description:
                    "可选普通信号导线注释网名。跨子块/跨页普通信号请一律用 ports（网络端口）而非网络标号飞线；严禁用于电源/地网络（电源/地请用 flags 挂标准电源/地符号）",
                }),
              ),
              style: Type.Optional(
                Type.Union([Type.Literal("L_HV"), Type.Literal("L_VH"), Type.Literal("direct")], {
                  description: "可选强制走向；留空则自动按引脚朝向与障碍物避让选最优正交路径",
                }),
              ),
            }),
            { description: "引脚间正交连线清单（自动避让器件本体与其他引脚）" },
          ),
        ),
        flags: Type.Optional(
          Type.Array(
            Type.Object({
              pin: Type.Optional(Type.String({ description: "单个目标引脚，如 'U1.2'（多引脚共享旗标请用 pins）" })),
              pins: Type.Optional(
                Type.Array(Type.String(), {
                  description:
                    "多个同网引脚共享同一条汇流母线与唯一一个电源/地/网标符号，如 ['J1.1','J1.2','J1.3','J1.4','J1.B1A12'] 或 ['C7.2','C8.2','C9.2']",
                }),
              ),
              net: Type.String({ description: "电源或地网络名，如 'GND'、'VCC_5V'、'VDD_3V3'" }),
              type: Type.Optional(
                Type.Union(
                  [
                    Type.Literal("VCC"),
                    Type.Literal("GND"),
                    Type.Literal("AGND"),
                    Type.Literal("PGND"),
                    Type.Literal("NET"),
                  ],
                  {
                    description:
                      "电源/地旗标类型；留空按网络名自动推断（电源→VCC 标准电源符号，地→GND/AGND/PGND 标准地符号）。普通信号跨区/跨页请一律用 ports（网络端口），不要用 flags(NET) 网络标号",
                  },
                ),
              ),
              stub: Type.Optional(
                Type.Number({
                  description:
                    "可选引出短导线长度（10 mil 单位）；日常强烈建议留空让服务端自动等长对称与碰撞避让（避免相邻引脚一长一短不对称）",
                }),
              ),
              bend_y: Type.Optional(
                Type.Number({
                  description:
                    "可选水平引出后的竖直直角拐弯偏移（10 mil 单位，正值向上拐如 40 适合 VCC/顶脚 GND，负值向下拐如 -50 适合夹缝 GND 跨过下方导线）",
                }),
              ),
              rotation: Type.Optional(
                Type.Number({
                  description:
                    "日常请留空！所有连在引脚/导线末端的旗标会由服务端自动按末端导线方向顺线朝外对齐（乱传反方向会被自动纠偏）；仅孤立坐标且 stub=0 时生效",
                }),
              ),
            }),
            { description: "电源/地/网络标签清单（同网相邻多引脚优先用 pins 合并汇流）" },
          ),
        ),
        ports: Type.Optional(
          Type.Array(
            Type.Object({
              pin: Type.Optional(Type.String({ description: "单个目标引脚，如 'U1.3'" })),
              pins: Type.Optional(
                Type.Array(Type.String(), { description: "多个同网引脚汇流后共享唯一一个端口" }),
              ),
              net: Type.String({ description: "端口网络名，如 'EN_3V3'" }),
              dir: Type.Optional(
                Type.Union([Type.Literal("IN"), Type.Literal("OUT"), Type.Literal("BI")], {
                  description: "端口方向：IN / OUT / BI，默认 BI",
                }),
              ),
              stub: Type.Optional(
                Type.Number({
                  description:
                    "可选引出短导线长度（默认 30）；强烈建议留空让服务端将同侧相邻端口自动对齐到同一 X/Y 保持平行整齐",
                }),
              ),
              rotation: Type.Optional(
                Type.Number({
                  description:
                    "日常请留空！端口（含 IN/OUT/BI 各自符号朝向差异）会由服务端自动按末端导线方向顺线朝外对齐，防倒转扎件",
                }),
              ),
            }),
            {
              description:
                "子块间及跨页普通信号端口清单（请按实际信号流向准确选 IN / OUT / BI，如 USB_DP/DM 用 BI、VBAT_ADC 用 OUT、USB_DET_IN 用 IN；严禁放电源或 GND！）",
            },
          ),
        ),
        no_connect: Type.Optional(
          Type.Array(Type.String(), {
            description:
              "显式标记为非连接（No-Connect 红色 ×）的悬空引脚列表，如 ['J1.B8','J1.B7','U7.3']，用于消除刻意悬空脚的 DRC 警告",
          }),
        ),
      }),
      async execute(_toolCallId, params, signal) {
        const bound = resolveBoundPage(params.target_page, true);
        if (!bound.ok) return asTextResult({ ok: false, error: bound.error }, true);
        const result = (await postJson(
          "/api/eda/sch/connect",
          {
            role: AGENT_ROLE,
            target_page: bound.page,
            wires: params.wires,
            flags: params.flags,
            ports: params.ports,
            no_connect: params.no_connect,
          },
          180000,
          signal,
        )) as { ok?: boolean };
        return asTextResult(result, result?.ok === false);
      },
    });

    pi.registerTool({
      name: "eda_sch_edit",
      label: "原理图修改、清理与切页",
      description:
        "用于视觉/碰撞/DRC 自检后的局部返工、审计挪件重布与页面管理：modify（按位号/ID 移动、引脚对齐 align、旋转、改位号/值/DNP；也原生支持按 primitive_id 移动/旋转/改名 netflag 与 netport 旗标端口，以及通过 wire_updates 批量改导线网络标签；移动/旋转已连线器件时默认自动清理遗留旧导线与旧旗标防悬空残线和穿件短路）、delete（精准删除局部废线/旗标/端口/外框重画；audit 角色受服务端保护严禁删除真实 BOM 器件）、switch_page / create_page / rename_page / delete_page。",
      parameters: Type.Object({
        action: Type.Union([
          Type.Literal("modify"),
          Type.Literal("delete"),
          Type.Literal("switch_page"),
          Type.Literal("create_page"),
          Type.Literal("rename_page"),
          Type.Literal("delete_page"),
        ]),
        target_page: Type.Optional(Type.String({ description: "可选目标原理图页" })),
        page_name: Type.Optional(Type.String({ description: "switch_page / create_page / delete_page 的目标页名" })),
        new_page_name: Type.Optional(Type.String({ description: "rename_page 必填：改名后的新图页名" })),
        force: Type.Optional(Type.Boolean({ description: "delete_page 可选：设为 true 允许强制删除非空页（默认 false 仅允许删空页）" })),
        cleanup_wires: Type.Optional(
          Type.Boolean({
            description:
              "modify 移动/旋转器件时是否自动清理附着在旧引脚位置的残留导线与旗标/端口（默认 true，防悬空残线和穿件短路；仅改 netflag/netport 时不会误删导线）",
          }),
        ),
        updates: Type.Optional(
          Type.Array(
            Type.Object({
              designator: Type.Optional(Type.String({ description: "当前位号，如 C1" })),
              primitive_id: Type.Optional(Type.String({ description: "器件/netflag/netport 的 primitiveId（二选一）" })),
              new_designator: Type.Optional(Type.String({ description: "改名后的新位号" })),
              x: Type.Optional(Type.Number()),
              y: Type.Optional(Type.Number()),
              align: Type.Optional(PinAlignSchema),
              rotation: Type.Optional(Type.Number()),
              mirror: Type.Optional(Type.Boolean()),
              value: Type.Optional(Type.String()),
              net: Type.Optional(Type.String({ description: "仅 netflag/netport 生效：修改其绑定网络名" })),
              dnp: Type.Optional(Type.Boolean()),
              add_into_pcb: Type.Optional(Type.Boolean()),
            }),
          ),
        ),
        wire_updates: Type.Optional(
          Type.Array(
            Type.Object({
              wire_id: Type.String({ description: "导线 primitiveId（可从 eda_schematic_summary(include_wires=true) 获取）" }),
              net: Type.Optional(Type.String({ description: "要挂载或修改的导线网络标签名，如 CC1" })),
              line: Type.Optional(Type.Any({ description: "可选：修改导线折线坐标" })),
            }),
            { description: "modify 专用：批量修改导线网络标签或路径，无需删线重画" },
          ),
        ),
        designators: Type.Optional(Type.Array(Type.String(), { description: "delete：按位号删除器件" })),
        primitive_ids: Type.Optional(Type.Array(Type.String(), { description: "delete：按 primitiveId 删除器件/旗标/端口" })),
        wire_ids: Type.Optional(Type.Array(Type.String(), { description: "delete：删除指定导线 ID" })),
        text_ids: Type.Optional(Type.Array(Type.String(), { description: "delete：删除指定文本 ID" })),
        rect_ids: Type.Optional(Type.Array(Type.String(), { description: "delete：删除指定矩形框 ID" })),
      }),
      async execute(_toolCallId, params, signal) {
        const isPageCreation = params.action === "create_page";
        const isSwitchOnly = params.action === "switch_page";
        const isRenamePage = params.action === "rename_page";
        const renameSource = (params.target_page || params.page_name || "").trim();
        const renameDest = (params.new_page_name || "").trim();
        const isClaimingBlankPageForBound =
          isRenamePage &&
          AGENT_ROLE === "script" &&
          Boolean(BOUND_TARGET_PAGE) &&
          DEFAULT_BLANK_PAGE_RE.test(renameSource) &&
          Boolean(renameDest) &&
          ownedScriptPages.has(renameDest.toLowerCase());

        const rawTarget =
          isSwitchOnly || params.action === "delete_page"
            ? params.page_name || params.target_page
            : isRenamePage
              ? renameSource || undefined
              : params.target_page;
        const bound =
          isPageCreation || isClaimingBlankPageForBound
            ? { ok: true as const, page: rawTarget }
            : resolveBoundPage(rawTarget, !isSwitchOnly);
        if (!bound.ok) return asTextResult({ ok: false, error: bound.error }, true);
        const result = (await postJson(
          "/api/eda/sch/edit",
          {
            role: AGENT_ROLE,
            action: params.action,
            target_page: isPageCreation || isClaimingBlankPageForBound ? rawTarget : bound.page,
            page_name:
              isSwitchOnly || params.action === "delete_page"
                ? (bound.page ?? params.page_name)
                : params.page_name,
            new_page_name: params.new_page_name,
            force: params.force,
            cleanup_wires: params.cleanup_wires,
            updates: params.updates,
            wire_updates: params.wire_updates,
            designators: params.designators,
            primitive_ids: params.primitive_ids,
            wire_ids: params.wire_ids,
            text_ids: params.text_ids,
            rect_ids: params.rect_ids,
          },
          60000,
          signal,
        )) as {
          ok?: boolean;
          pageName?: string;
          pageUuid?: string;
          page_name?: string;
          page_uuid?: string;
          new_name?: string;
          new_page_name?: string;
        };
        if (params.action === "create_page") {
          // Track created page UUID even if rename failed partway, so the session can rename/clean its own page
          const createdUuid = result?.page_uuid || result?.pageUuid;
          if (createdUuid) ownedScriptPages.add(createdUuid.toLowerCase());
          if (result?.ok) {
            const createdName = result.page_name || result.pageName || params.page_name?.trim();
            if (createdName) ownedScriptPages.add(createdName.toLowerCase());
          }
        } else if (result?.ok && params.action === "rename_page") {
          const renamed = result.new_name || result.new_page_name || params.new_page_name?.trim();
          const renamedUuid = result.page_uuid || result.pageUuid;
          if (renamed) ownedScriptPages.add(renamed.toLowerCase());
          if (renamedUuid) ownedScriptPages.add(renamedUuid.toLowerCase());
        }
        return asTextResult(result, result?.ok === false);
      },
    });
  }

  // 2B. Low-level EDA canvas mutations escape hatch (script role ONLY)
  if (AGENT_ROLE === "script") {
    pi.registerTool({
      name: "eda_mutate",
      label: "EDA 底层写入（高级兜底）",
      description:
        "底层按顺序执行嘉立创 EDA 专业版写操作。日常放器件/连线/挂旗标/改删图请优先使用 eda_sch_place、eda_sch_connect、eda_sch_edit；仅在特殊高级图元时再用本工具。",
      parameters: Type.Object({
        operations: Type.Array(
          Type.Object({
            method: Type.String({
              description: "EDA API 写方法路径（不含前缀 eda.），例如 sch_PrimitiveComponent.create",
            }),
            args: Type.Optional(
              Type.Array(Type.Any(), { description: "方法参数数组" }),
            ),
          }),
          { minItems: 1, description: "按顺序执行的写操作列表" },
        ),
      }),
      async execute(_toolCallId, params, signal) {
        const bound = resolveBoundPage(undefined, true);
        const result = (await postJson(
          "/api/eda/rpc",
          {
            mode: "mutate",
            role: AGENT_ROLE,
            ...(bound.ok && bound.page ? { target_page: bound.page } : {}),
            operations: params.operations,
          },
          60000,
          signal,
        )) as { ok?: boolean };
        return asTextResult(result, result?.ok === false);
      },
    });
  }

  // 3. LCSC + EDA fuzzy/exact/batch parts search (selection, orchestrator & general)
  if (AGENT_ROLE === "selection" || AGENT_ROLE === "orchestrator" || AGENT_ROLE === "general") {
    pi.registerTool({
      name: "search_parts",
      label: "立创物料检索与批量核验",
      description:
        AGENT_ROLE === "orchestrator"
          ? "一站式检索嘉立创 EDA 器件库、立创商城真实现货与本地 8,700+ 官方参数库（架构方案摸底首选）：拟定总体硬件架构、供电/接口方案前核实主流在产型号，自动附带同系列/跨厂选型雷达（related_radar）、避坑提醒与已验证手册事实（精细 BOM 比选与啃完整 PDF 手册交由 selection 子会话完成）。"
          : "一站式查询立创商城、嘉立创 EDA 器件库与本地 8,700+ 官方参数库（在线缺漏或限流时自动本地补召回）：支持关键词搜索或 lcsc_ids 批量核验最多 20 颗 C 编号。自动返回库存、基础库/优选库/扩展库标识、阶梯价、电气参数、EDA 封装与 eda_device_uuid，并自动叠加私有验证态/手册留档事实（datasheet_facts）、避坑告警（pitfall_warnings）与 5–8 条向量+结构化选型雷达（related_radar）。",
      parameters: Type.Object({
        query: Type.Optional(
          Type.String({
            description: "搜索关键词或单个 C 编号，例如 'RT9013-33'、'3.3V LDO'、'100nF 0402' 或 'C47773'",
          }),
        ),
        lcsc_ids: Type.Optional(
          Type.Array(Type.String(), {
            description: "批量核验模式：一次传入最多 20 个立创 C 编号（如 ['C47773','C1525']），无需逐个查询",
          }),
        ),
        package: Type.Optional(
          Type.String({
            description: "按封装过滤（子串匹配），例如 '0402'、'0603'、'SOT-23-5'",
          }),
        ),
        basic_only: Type.Optional(
          Type.Boolean({
            description: "仅保留嘉立创基础库/优选库器件（阻容首选，省 SMT 换料费）",
          }),
        ),
        in_stock_only: Type.Optional(
          Type.Boolean({
            description: "仅保留当前有现货的器件（搜索模式下生效）",
          }),
        ),
        limit: Type.Optional(
          Type.Number({
            description: "搜索模式返回候选数量，默认 6，最多 12",
            minimum: 1,
            maximum: 12,
          }),
        ),
        inspect_eda_lib: Type.Optional(
          Type.Boolean({
            description: "是否尝试深入读取 EDA 器件库符号引脚元数据（查单颗 C 编号时默认自动开启）",
          }),
        ),
        include_radar: Type.Optional(
          Type.Boolean({
            description:
              "是否在搜索模式附带 5–8 条分槽选型雷达（同系列兄弟 + 跨厂同类 + 语义近邻，含相对锚点差异，默认 true）",
          }),
        ),
        radar_limit: Type.Optional(
          Type.Number({
            description: "选型雷达条数，范围 1~30，默认 6（需要大视野比选时可传 20~30）",
            minimum: 1,
            maximum: 30,
          }),
        ),
      }),
      async execute(_toolCallId, params, signal) {
        const result = (await postJson(
          "/api/parts/search",
          {
            query: params.query,
            lcsc_ids: params.lcsc_ids,
            package: params.package,
            basic_only: params.basic_only,
            in_stock_only: params.in_stock_only,
            limit: params.limit ?? 6,
            inspect_eda_lib: params.inspect_eda_lib,
            include_radar: params.include_radar,
            radar_limit: params.radar_limit,
          },
          45000,
          signal,
        )) as { ok?: boolean };
        return asTextResult(result, result?.ok === false);
      },
    });

    pi.registerTool({
      name: "query_parts_catalog",
      label: "统一器件库参数选型与向量雷达查询",
      description:
        "按品类强隔离与结构化数值条件（压差/噪声/PSRR/静态电流/容值/耐压/输入输出比值 8/2 等）在本地统一器件库（parts-memory.db，公有立创参数与私有常用料合一）执行确定性 SQL 过滤与排序，支持按 scope 筛选私藏/置顶/已验证料与排除拉黑料，并附带 5–8 条向量×工程参数融合选型雷达（天然打通跨厂前缀与同系列兄弟，非直接替代，用于激活选型视野；拍板仍需核验实时库存与 PDF 手册）。",
      parameters: Type.Object({
        catalog: Type.Optional(
          Type.String({
            description:
              "品类编码前缀（如 '011501'、'013209'、'010201'）或别名（ldo / mlcc / resistor / inductor / tvs / mosfet / switch / mcu / usb）",
          }),
        ),
        scope: Type.Optional(
          Type.Union(
            [
              Type.Literal("all"),
              Type.Literal("private"),
              Type.Literal("pinned"),
              Type.Literal("verified"),
              Type.Literal("candidate"),
              Type.Literal("blacklisted"),
            ],
            { description: "按公私作用域筛选：默认 'all'；'private' 仅查已收藏/常用料，'pinned'/'verified' 仅查置顶/已验证料" },
          ),
        ),
        exclude_blacklisted: Type.Optional(
          Type.Boolean({ description: "是否自动排除已拉黑物料（默认 true）" }),
        ),
        series_id: Type.Optional(
          Type.String({ description: "按指定 series_id（如 '011501|1117'）展开同族全部电压/封装/厂家变体" }),
        ),
        dedupe_series: Type.Optional(
          Type.Boolean({ description: "有源器件是否按系列折叠每族只出 1 颗代表（默认 true；展开同族时可设 false）" }),
        ),
        query: Type.Optional(
          Type.String({
            description: "可选型号/品牌/关键词补充过滤（单品类/语义查询自动融合向量近邻）",
          }),
        ),
        package: Type.Optional(
          Type.String({
            description: "按封装过滤，如 '0402'、'SOT-23-5'、'SOP-8'",
          }),
        ),
        basic_only: Type.Optional(
          Type.Boolean({
            description: "仅限嘉立创基础库/优选库",
          }),
        ),
        in_stock_only: Type.Optional(
          Type.Boolean({
            description: "仅限有库存快照的器件",
          }),
        ),
        filters: Type.Optional(
          Type.Array(
            Type.Object({
              param: Type.String({
                description:
                  "参数语义键（如 vout / vin / iout / dropout / iq / noise / psrr / capacitance / resistance / voltage_rating / temp_coeff / io_ratio / polarity / vrwm / rdson / series）或 param_code",
              }),
              op: Type.Union([
                Type.Literal("="),
                Type.Literal("!="),
                Type.Literal("<"),
                Type.Literal("<="),
                Type.Literal(">"),
                Type.Literal(">="),
                Type.Literal("contains"),
                Type.Literal("covers"),
              ]),
              value: Type.Union([Type.String(), Type.Number()], {
                description: "带单位的值（自动归一 SI 单位），如 '200mV'、'100uA'、'20uVrms'、'100nF'、'8/2'、'X7R'",
              }),
            }),
            { description: "结构化数值/枚举过滤条件列表" },
          ),
        ),
        sort_by: Type.Optional(
          Type.String({
            description: "排序字段，如 'psrr'、'dropout'、'noise'、'iq'、'stock'、'price'",
          }),
        ),
        sort_dir: Type.Optional(Type.Union([Type.Literal("asc"), Type.Literal("desc")])),
        anchor_lcsc_id: Type.Optional(
          Type.String({
            description: "指定某颗锚点 C 编号直接拉取其 5–8 条选型雷达",
          }),
        ),
        include_radar: Type.Optional(Type.Boolean({ description: "是否附带 5–8 条选型雷达，默认 true" })),
        radar_limit: Type.Optional(
          Type.Number({ description: "选型雷达条数，范围 1~30，默认 6", minimum: 1, maximum: 30 }),
        ),
        limit: Type.Optional(Type.Number({ description: "返回条数，默认 10，最多 30", minimum: 1, maximum: 30 })),
      }),
      async execute(_toolCallId, params, signal) {
        const result = (await postJson(
          "/api/parts/query",
          {
            catalog: params.catalog,
            scope: params.scope,
            exclude_blacklisted: params.exclude_blacklisted ?? true,
            series_id: params.series_id,
            dedupe_series: params.dedupe_series,
            query: params.query,
            package: params.package,
            basic_only: params.basic_only,
            in_stock_only: params.in_stock_only,
            filters: params.filters,
            sort_by: params.sort_by,
            sort_dir: params.sort_dir,
            anchor_lcsc_id: params.anchor_lcsc_id,
            include_radar: params.include_radar,
            radar_limit: params.radar_limit,
            limit: params.limit ?? 10,
          },
          20000,
          signal,
        )) as { ok?: boolean };
        return asTextResult(result, result?.ok === false);
      },
    });
  }

  // 3.2 SCH Subcircuits & Distilled Design Schemes RAG (orchestrator, selection, audit, pcb_handoff & general)
  if (
    AGENT_ROLE === "orchestrator" ||
    AGENT_ROLE === "selection" ||
    AGENT_ROLE === "audit" ||
    AGENT_ROLE === "pcb_handoff" ||
    AGENT_ROLE === "general"
  ) {
    pi.registerTool({
      name: "search_subcircuits",
      label: "子电路模块库检索",
      description:
        "检索已验证的可复用子电路模块包（L1 语义索引 + L2 模板蓝图 + 适用边界与配对 PCB 布局提示）。命中合适模块后，S2 可调用 instantiate_subcircuit 实例化并自动核验实时库存，S4 可核对拓扑完整性并提取配对 PCB 要点。",
      parameters: Type.Object({
        query: Type.String({ description: "电路场景描述，如 '5V转3.3V 低噪LDO'、'USB-C 5V输入ESD保护'" }),
        domain: Type.Optional(
          Type.Union([
            Type.Literal("power"),
            Type.Literal("interface"),
            Type.Literal("mcu_min"),
            Type.Literal("analog"),
            Type.Literal("driver"),
            Type.Literal("sensor"),
            Type.Literal("rf"),
            Type.Literal("digital"),
            Type.Literal("other"),
          ]),
        ),
        limit: Type.Optional(Type.Number({ minimum: 1, maximum: 10 })),
      }),
      async execute(_toolCallId, params, signal) {
        const result = (await postJson(
          "/api/knowledge/modules/search",
          { query: params.query, domain: params.domain, limit: params.limit ?? 5 },
          45000,
          signal,
        )) as { ok?: boolean };
        return asTextResult(result, result?.ok === false);
      },
    });

    pi.registerTool({
      name: "search_design_schemes",
      label: "检索成熟硬件系统设计方案 RAG 库",
      description:
        "检索蒸馏后的成熟系统设计方案库（电源树策略、核心 IC 角色、子模块拆分、原理图与 PCB 综合工程评分及配对布局提示），供 S1 架构定型、S2 选型参考及 S4 终审交接对标。",
      parameters: Type.Object({
        query: Type.String({ description: "系统或子系统方案检索词，如 'ESP32-S3 电池供电 USB-C'、'HF SDR 带通滤波'" }),
        domain: Type.Optional(
          Type.Union([
            Type.Literal("power"),
            Type.Literal("interface"),
            Type.Literal("mcu_min"),
            Type.Literal("analog"),
            Type.Literal("rf"),
            Type.Literal("sensor"),
            Type.Literal("driver"),
            Type.Literal("other"),
          ]),
        ),
        l2Category: Type.Optional(
          Type.String({ description: "可选二级分类过滤（如 'Buck'、'LDO'、'USB-C'、'RF_Filter'）" }),
        ),
        limit: Type.Optional(Type.Number({ description: "返回条数，默认 5，最多 12", minimum: 1, maximum: 12 })),
        hybrid: Type.Optional(Type.Boolean({ description: "是否启用混合检索（FTS+向量+精排），默认 true" })),
        compact_context: Type.Optional(Type.Boolean({ description: "是否附带压缩上下文摘要，默认 false" })),
      }),
      async execute(_toolCallId, params, signal) {
        const result = (await postJson(
          "/api/knowledge/schemes/search",
          {
            query: params.query,
            domain: params.domain,
            ...(params.l2Category ? { l2Category: params.l2Category, l2_category: params.l2Category } : {}),
            limit: params.limit ?? 5,
            ...(params.hybrid !== undefined ? { hybrid: params.hybrid } : {}),
            ...(params.compact_context !== undefined ? { compact_context: params.compact_context } : {}),
          },
          45000,
          signal,
        )) as { ok?: boolean };
        return asTextResult(result, result?.ok === false);
      },
    });
  }

  if (AGENT_ROLE === "selection" || AGENT_ROLE === "general") {
    pi.registerTool({
      name: "instantiate_subcircuit",
      label: "实例化子电路模块并实时验库存",
      description:
        "将已验证的子电路模块模板（U$1/R$1/C$1）分配不冲突百位段位号，并强制并发调用立创实时核验库存与 EDA UUID；若被动件缺货自动查参数库给出基础库替身，若核心 IC 缺货附带选型雷达供决策。",
      parameters: Type.Object({
        module_id: Type.String({ description: "目标模块 module_id（来自 search_subcircuits 或派发注入）" }),
        ref_block_start: Type.Optional(Type.Number({ description: "期望起始百位段，如 100 / 200 / 300" })),
        existing_refs: Type.Optional(
          Type.Array(Type.String(), { description: "本工程已占用位号列表，用于自动避开冲突百位段" }),
        ),
      }),
      async execute(_toolCallId, params, signal) {
        const result = (await postJson(
          "/api/knowledge/modules/instantiate",
          {
            module_id: params.module_id,
            ref_block_start: params.ref_block_start,
            existing_refs: params.existing_refs,
          },
          45000,
          signal,
        )) as { ok?: boolean };
        return asTextResult(result, result?.ok === false);
      },
    });

    pi.registerTool({
      name: "record_datasheet_fact",
      label: "沉淀 PDF 手册核验结论",
      description:
        "把精读 PDF 数据手册核验出的关键参数（尤其是官网缺失的噪声/压差/引脚暗坑）连同页码与原文摘录留档到本地知识库，下次选型直接可用无需重读手册。",
      parameters: Type.Object({
        lcsc_id: Type.String({ description: "立创 C 编号，如 'C39833138'" }),
        param_name: Type.String({ description: "参数名称，如 '噪声'、'压差'、'EN使能电平'、'引脚暗坑'" }),
        canonical_key: Type.Optional(Type.String({ description: "可选标准键名，如 'noise'、'dropout'、'iq'" })),
        value_text: Type.String({ description: "实测/规格值，如 '8.5uVrms'、'EN脚不可悬空，须10k上拉'" }),
        cond_text: Type.Optional(Type.String({ description: "测试条件，如 '10Hz~100kHz, Iout=100mA'" })),
        caveat: Type.Optional(Type.String({ description: "单料避坑提醒（下次查到此料自动提示）" })),
        page_ref: Type.String({ description: "手册页码出处，如 'p.5 Table 6.5'" }),
        quote: Type.String({ description: "手册原文关键摘录（≤600字）" }),
      }),
      async execute(_toolCallId, params, signal) {
        const result = (await postJson(
          "/api/parts/datasheet-facts",
          {
            action: "record",
            lcsc_id: params.lcsc_id,
            param_name: params.param_name,
            canonical_key: params.canonical_key,
            value_text: params.value_text,
            cond_text: params.cond_text,
            caveat: params.caveat,
            page_ref: params.page_ref,
            quote: params.quote,
          },
          15000,
          signal,
        )) as { ok?: boolean };
        return asTextResult(result, result?.ok === false);
      },
    });

  }

  // 3.4 Unified Experience & Guideline Library (available to all roles for on-demand lookup & capture)
  pi.registerTool({
    name: "search_design_lessons",
    label: "检索工程规范与避坑经验库",
    description:
      "按需检索统一经验库中的工程规范卡（kind='guideline'，如 YAML 契约、原理图布线规范、审图动刀边界、选型手册规范、分页规划规范）与跨器件避坑经验卡（kind='pitfall'）。支持按关键词 query、角色阶段 stage、类型 kind 检索，或传 lesson_id 精准读取完整规范正文；留空 query 可列出当前角色的全部可用规范/经验目录。",
    parameters: Type.Object({
      query: Type.Optional(
        Type.String({
          description: "检索关键词，如 '原理图 布线'、'yaml 契约'、'审图 动刀边界'、'USB-C CC1'；留空则按角色列目录",
        }),
      ),
      lesson_id: Type.Optional(
        Type.String({ description: "已知卡片 ID 时直接精准读取全文，如 'sch-wiring-and-layout-spec'、'yaml-contracts'" }),
      ),
      stage: Type.Optional(
        Type.Union([
          Type.Literal("orchestrator"),
          Type.Literal("selection"),
          Type.Literal("script"),
          Type.Literal("validate"),
          Type.Literal("audit"),
          Type.Literal("pcb"),
          Type.Literal("pcb_handoff"),
          Type.Literal("pcb_floorplan"),
          Type.Literal("pcb_layout"),
          Type.Literal("pcb_review"),
        ]),
      ),
      stages: Type.Optional(
        Type.Array(
          Type.Union([
            Type.Literal("orchestrator"),
            Type.Literal("selection"),
            Type.Literal("script"),
            Type.Literal("validate"),
            Type.Literal("audit"),
            Type.Literal("pcb"),
            Type.Literal("pcb_handoff"),
            Type.Literal("pcb_floorplan"),
            Type.Literal("pcb_layout"),
            Type.Literal("pcb_review"),
          ]),
          { description: "可选多阶段联合过滤（OR 语义；pcb_* 子阶段会自动归一化为 pcb）" },
        ),
      ),
      kind: Type.Optional(Type.Union([Type.Literal("guideline"), Type.Literal("pitfall")])),
      limit: Type.Optional(Type.Number({ description: "返回条数上限（默认 5，最大 15）" })),
      include_body: Type.Optional(Type.Boolean({ description: "规范卡是否返回完整正文（默认 true）" })),
    }),
    async execute(_toolCallId, params, signal) {
      const normalizedStages = Array.isArray(params.stages)
        ? Array.from(
            new Set(
              params.stages
                .map((s) => normalizeLessonStageAlias(s))
                .filter((s): s is string => Boolean(s)),
            ),
          )
        : undefined;
      const normalizedStage = normalizeLessonStageAlias(params.stage);
      const defaultStage =
        !normalizedStage &&
        (!normalizedStages || normalizedStages.length === 0) &&
        !params.lesson_id &&
        !params.query?.trim()
          ? AGENT_ROLE.startsWith("pcb_")
            ? "pcb"
            : ["orchestrator", "selection", "script", "audit"].includes(AGENT_ROLE)
              ? AGENT_ROLE
              : undefined
          : normalizedStage;
      const result = (await postJson(
        "/api/knowledge/lessons/search",
        {
          query: params.query ?? "",
          lesson_id: params.lesson_id,
          stage: defaultStage,
          ...(normalizedStages && normalizedStages.length > 0 ? { stages: normalizedStages } : {}),
          kind: params.kind,
          limit: params.limit ?? 5,
          include_body: params.include_body ?? true,
        },
        15000,
        signal,
      )) as { ok?: boolean };
      return asTextResult(result, result?.ok === false);
    },
  });

  pi.registerTool({
    name: "record_design_lesson",
    label: "沉淀工程规范或避坑经验卡",
    description:
      "将跨器件通用避坑经验（kind='pitfall'）或可复用的工程规范/原理图布线准则（kind='guideline'）沉淀到本地经验库（Markdown 卡片 + 自动索引，无需人工维护 SQL）。单料专属暗坑请优先用 record_datasheet_fact。",
    parameters: Type.Object({
      lesson_id: Type.Optional(Type.String({ description: "英文短 slug，如 'usbc-cc-esd-voltage' 或 'sch-wiring-and-layout-spec'" })),
      kind: Type.Optional(
        Type.Union([Type.Literal("pitfall"), Type.Literal("guideline")], {
          description: "卡片类型：'pitfall'（跨器件避坑，默认）或 'guideline'（工程规范/布线准则）",
        }),
      ),
      title: Type.String({ description: "一句话经验/规范标题" }),
      stages: Type.Optional(
        Type.Array(
          Type.Union([
            Type.Literal("orchestrator"),
            Type.Literal("selection"),
            Type.Literal("script"),
            Type.Literal("validate"),
            Type.Literal("audit"),
            Type.Literal("pcb"),
          ]),
          { description: "适用阶段，如 ['script', 'audit']、['selection', 'validate', 'audit'] 或 ['pcb']" },
        ),
      ),
      tags: Type.Optional(Type.Array(Type.String(), { description: "检索标签，如 ['原理图', '布线', 'NetPort']" })),
      pinned: Type.Optional(Type.Boolean({ description: "是否豁免 stale 自动衰减（guideline 默认 true）" })),
      scenario: Type.Optional(Type.String({ description: "适用电路或工程场景" })),
      pitfall: Type.Optional(Type.String({ description: "pitfall 类型必填：坑点与物理根因" })),
      remedy: Type.Optional(Type.String({ description: "pitfall 类型必填：正确做法与替代方案" })),
      body: Type.Optional(Type.String({ description: "guideline 类型必填：完整 Markdown 规范正文" })),
      severity: Type.Optional(Type.Union([Type.Literal("caution"), Type.Literal("blocker")])),
      trust_level: Type.Optional(
        Type.Union([Type.Literal("candidate"), Type.Literal("verified"), Type.Literal("board_proven")]),
      ),
      lcsc_ids: Type.Optional(Type.Array(Type.String())),
      mpn_patterns: Type.Optional(Type.Array(Type.String(), { description: "型号通配符，如 ['SRV05-4*']" })),
      net_patterns: Type.Optional(Type.Array(Type.String(), { description: "网名词边界锚点，如 ['CC1', 'CC2']" })),
    }),
    async execute(_toolCallId, params, signal) {
      const kind = params.kind ?? (params.body && !params.pitfall ? "guideline" : "pitfall");
      const result = (await postJson(
        "/api/knowledge/lessons/record",
        {
          lesson_id: params.lesson_id,
          kind,
          title: params.title,
          stages: params.stages,
          tags: params.tags ?? [],
          pinned: params.pinned,
          scenario: params.scenario ?? params.title,
          pitfall: params.pitfall ?? "",
          remedy: params.remedy ?? "",
          body: params.body ?? "",
          severity: params.severity ?? "caution",
          trust_level: params.trust_level ?? (kind === "guideline" ? "verified" : "candidate"),
          lcsc_ids: params.lcsc_ids ?? [],
          mpn_patterns: params.mpn_patterns ?? [],
          net_patterns: params.net_patterns ?? [],
        },
        15000,
        signal,
      )) as { ok?: boolean };
      return asTextResult(result, result?.ok === false);
    },
  });

  // 3.45 Lesson & guideline outcome feedback loop (pcb_review, audit, orchestrator & general)
  if (
    AGENT_ROLE === "pcb_review" ||
    AGENT_ROLE === "audit" ||
    AGENT_ROLE === "orchestrator" ||
    AGENT_ROLE === "general"
  ) {
    pi.registerTool({
      name: "record_lesson_feedback",
      label: "回写经验/规范卡片采纳与淘汰反馈",
      description:
        "在终审或复盘验收阶段逐条回写 `pcb-brief.yaml` 或派发召回的 `lesson_id` 实际执行结果（adopted 已采纳生效 / rejected 不适用或未采纳），驱动经验库统计与长期低效卡片自动衰减进化闭环。",
      parameters: Type.Object({
        lesson_id: Type.Optional(Type.String({ description: "经验/规范卡片 ID（与 lessonId 二选一，建议传 lesson_id）" })),
        lessonId: Type.Optional(Type.String({ description: "经验/规范卡片 ID（lesson_id 的驼峰别名）" })),
        outcome: Type.Union([Type.Literal("adopted"), Type.Literal("rejected")], {
          description: "验收反馈结果：'adopted'（实际采纳并有效）或 'rejected'（未采纳/不适用于本板）",
        }),
        reason: Type.Optional(Type.String({ description: "可选：采纳证据或未采纳原因说明" })),
        projectId: Type.Optional(Type.String({ description: "可选：工程 ID 或工程名标识" })),
        stage: Type.Optional(Type.String({ description: "可选：反馈来源阶段（默认当前 Agent 角色）" })),
      }),
      async execute(_toolCallId, params, signal) {
        const resolvedLessonId = (params.lesson_id ?? params.lessonId ?? "").trim();
        if (!resolvedLessonId) {
          return asTextResult({ ok: false, error: "缺少必填参数 lesson_id / lessonId" }, true);
        }
        const resolvedKind = params.outcome === "adopted" ? "adopted" : "injected";
        const result = (await postJson(
          "/api/knowledge/lessons/feedback",
          {
            lesson_id: resolvedLessonId,
            lessonId: resolvedLessonId,
            outcome: params.outcome,
            kind: resolvedKind,
            ...(params.reason ? { reason: params.reason } : {}),
            ...(params.projectId ? { projectId: params.projectId } : {}),
            stage: params.stage ?? AGENT_ROLE,
          },
          15000,
          signal,
        )) as { ok?: boolean };
        return asTextResult(result, result?.ok === false);
      },
    });
  }

  // 3.5 Parts memory archive search (hybrid RAG over previously validated parts)
  if (
    AGENT_ROLE === "selection" ||
    AGENT_ROLE === "orchestrator" ||
    AGENT_ROLE === "audit" ||
    AGENT_ROLE === "pcb_handoff" ||
    AGENT_ROLE === "general"
  ) {
    pi.registerTool({
      name: "search_parts_memory",
      label: "常用物料记忆库检索",
      defaultActive: readToolsEnabledState().memoryEnabled,
      description:
        "检索本工程沉淀的常用物料记忆库（混合 RAG：FTS5 关键词 + 向量语义 + 精排）。选型搜索前优先调用：命中带已核验引脚、封装与避坑笔记的常用料可直接复用，再按需用 search_parts(lcsc_ids: [...]) 核对实时库存与价格，避免重复盲搜。支持按封装、基础库、已验证等级过滤。",
      parameters: Type.Object({
        query: Type.String({
          description: "检索关键词，例如 '3.3V 降压 LDO'、'0402 100nF'、'防反接'",
        }),
        package: Type.Optional(
          Type.String({
            description: "按封装过滤（子串匹配），如 '0402'、'SOT-23-5'",
          }),
        ),
        basic_only: Type.Optional(
          Type.Boolean({
            description: "仅保留嘉立创基础库/优选库物料",
          }),
        ),
        verified_only: Type.Optional(
          Type.Boolean({
            description: "仅保留已通过审图验证（verified / pinned）的物料",
          }),
        ),
        limit: Type.Optional(
          Type.Number({
            description: "返回条数，默认 8，最多 50",
            minimum: 1,
            maximum: 50,
          }),
        ),
      }),
      async execute(_toolCallId, params, signal) {
        const result = (await postJson(
          "/api/memory/parts/search",
          {
            query: params.query,
            package: params.package,
            basic_only: params.basic_only,
            verified_only: params.verified_only,
            limit: params.limit ?? 8,
          },
          30000,
          signal,
        )) as { ok?: boolean };
        return asTextResult(result, result?.ok === false);
      },
    });
  }

  // 4. Fetch official PDF datasheet by C-number, MPN (auto vendor direct URLs), or explicit PDF URL (selection & general)
  if (AGENT_ROLE === "selection" || AGENT_ROLE === "general") {
    pi.registerTool({
      name: "fetch_datasheet",
      label: "下载芯片 PDF 手册与目录导航",
      description:
        "一站式下载芯片官方 PDF 数据手册到 .eda-agent/datasheets/ 并自动提取总页数、目录大纲与关键章节页码。支持按立创 C 编号（lcsc_id）、芯片型号（mpn，内置 TI / ST / ADI / NXP / Nexperia / onsemi / Diodes / Espressif 乐鑫原厂官方直链快车道，以及 Microchip / Infineon / Sensirion / Bosch / Rohm / MPS / GigaDevice / SGMICRO 等原厂 PDF 自动搜下）、或直链 pdf_url。下载后配合 mcp__pdf_reader__read / inspect 按页精读或看原图。",
      parameters: Type.Object({
        lcsc_id: Type.Optional(
          Type.String({
            description: "立创商城商品 C 编号（如 C47773）；若立创无手册会自动按型号回退到原厂官网下载",
          }),
        ),
        mpn: Type.Optional(
          Type.String({
            description: "芯片原厂型号（如 TPS61023DRLR、STM32F103C8T6、ESP32-S3、AP2112K-3.3、PESD5V0S1BL、NCP1117）",
          }),
        ),
        pdf_url: Type.Optional(
          Type.String({
            description: "可选：直接指定 PDF 下载链接",
          }),
        ),
        prefer_official: Type.Optional(
          Type.Boolean({
            description: "当同时传了 lcsc_id 时，是否优先下载原厂官网最新版 PDF 而非立创镜像，默认 false",
          }),
        ),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const result = (await postJson(
          "/api/parts/datasheet",
          {
            lcsc_id: params.lcsc_id,
            mpn: params.mpn,
            pdf_url: params.pdf_url,
            prefer_official: params.prefer_official,
            cwd: ctx.cwd,
          },
          60000,
          signal,
        )) as { ok?: boolean };
        return asTextResult(result, result?.ok === false);
      },
    });

    pi.registerTool({
      name: "ocr_datasheet_pages",
      label: "按页 OCR 识别芯片 PDF 手册",
      defaultActive: readToolsEnabledState().ocrEnabled,
      description:
        "当芯片 PDF 手册为扫描版、转曲字体或复杂跨行表格导致本地 mcp__pdf_reader__read 抽字乱码/空白时，按页调用设置中配置的文档 OCR（支持 Mistral OCR / 智谱 GLM-OCR / 通用 OpenAI 兼容端点）提取干净 Markdown 与表格，并自动缓存到 .eda-agent/datasheets/。单次最多 12 页，请先查目录精选 Pinout / 电气特性等关键页码。",
      parameters: Type.Object({
        lcsc_id: Type.Optional(
          Type.String({ description: "立创 C 编号（如 C7473158，自动定位 .eda-agent/datasheets/<C编号>.pdf）" }),
        ),
        local_path: Type.Optional(
          Type.String({ description: "可选：PDF 文件的绝对或相对路径（与 lcsc_id 二选一）" }),
        ),
        pages: Type.String({
          description: "要识别的页码（1-indexed，单次最多 12 页），例如 '1-4' 或 '2,4,8'",
        }),
        force_refresh: Type.Optional(
          Type.Boolean({ description: "是否忽略本地 OCR 缓存重新识别，默认 false" }),
        ),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const result = (await postJson(
          "/api/parts/ocr",
          {
            lcsc_id: params.lcsc_id,
            local_path: params.local_path,
            pages: params.pages,
            force_refresh: params.force_refresh,
            cwd: ctx.cwd,
          },
          65000,
          signal,
        )) as { ok?: boolean };
        return asTextResult(result, result?.ok === false);
      },
    });
  }

  pi.registerTool({
    name: "eda_analyze_image",
    label: "调用专用视觉模型分析原理图/芯片手册页面",
    defaultActive: readToolsEnabledState().visionEnabled,
    description:
      "当主力模型不支持视觉或需要更高精度视觉/PDF 复核时，将本地原理图 PNG/JPG（传 image_path）或芯片 PDF 手册的指定页码（传 pdf_path 或 lcsc_id + pages，最多 6 页）发送给设置中配置的专用视觉模型并返回分析结论。传 PDF 页码时服务端会自动分流：目标模型支持原生 PDF 则无损切片那几页 PDF 直传，仅支持视觉则自动渲染那几页白底高清 PNG 传入。",
    parameters: Type.Object({
      image_path: Type.Optional(
        Type.String({
          description: "本地图片路径（绝对路径或相对工作区路径，如 eda_render_schematic 返回的 local_path）",
        }),
      ),
      pdf_path: Type.Optional(
        Type.String({
          description: "可选：本地 PDF 文件路径（与 pages 配合按页分析，自动按模型能力传切片 PDF 或高清 PNG）",
        }),
      ),
      lcsc_id: Type.Optional(
        Type.String({
          description: "可选：立创 C 编号（如 C7473158，自动定位 .eda-agent/datasheets/<C编号>.pdf 并与 pages 配合）",
        }),
      ),
      pages: Type.Optional(
        Type.String({
          description: "分析 PDF 时的页码（1-indexed，最多 6 页），例如 '1,4' 或 '2-3'",
        }),
      ),
      prompt: Type.String({
        description: "请视觉模型核查的具体问题（如核对封装引脚图、典型应用电路连线、原理图走线重叠或文字碰撞）",
      }),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const result = (await postJson(
        "/api/vision/analyze",
        {
          image_path: params.image_path,
          pdf_path: params.pdf_path,
          lcsc_id: params.lcsc_id,
          pages: params.pages,
          prompt: params.prompt,
          cwd: ctx.cwd,
        },
        70000,
        signal,
      )) as { ok?: boolean };
      return asTextResult(result, result?.ok === false);
    },
  });

  // 4.5 Unified multi-source web search & page fetch (selection, orchestrator auxiliary & general)
  if (AGENT_ROLE === "selection" || AGENT_ROLE === "orchestrator" || AGENT_ROLE === "general") {
    pi.registerTool({
      name: "web_search",
      label: "多源联网调研与网页抓取",
      description:
        AGENT_ROLE === "orchestrator"
          ? "辅助联网调研工具（仅在 search_parts 无法覆盖的架构拓扑、协议规范或应用笔记对比时补充使用；核查主流芯片方向、常见型号与在产现货请优先调用 search_parts，更稳定可靠）。可设 fetch_top=1~2 或传 fetch_urls 抓正文。"
          : "一站式联网方案调研与网页正文提取（自动优先级路由：DeepSeek Search/Fetch API → Tavily/SearXNG → 免 Key 开源多源 Bing 优先/Sogou/DuckDuckGo/Baidu/CSDN）。适合查芯片方案对比、应用笔记与避坑经验；可设 fetch_top=1~2 或传 fetch_urls 顺带抓取干净正文。",
      parameters: Type.Object({
        query: Type.Optional(
          Type.String({
            description: "搜索词（支持中英文与 site: 语法），例如 'SN74CBT3253 vs SN74CB3Q3253 QSD'",
          }),
        ),
        limit: Type.Optional(
          Type.Number({
            description: "返回结果条数，默认 5，最多 10",
            minimum: 1,
            maximum: 10,
          }),
        ),
        fetch_top: Type.Optional(
          Type.Number({
            description: "搜完后顺带抓取排名前 N 条网页的精简正文（0~2，默认 0）",
            minimum: 0,
            maximum: 2,
          }),
        ),
        fetch_urls: Type.Optional(
          Type.Array(Type.String(), {
            description: "直接抓取指定 1~3 个网页的干净正文（可不传 query 单独使用）",
          }),
        ),
        engines: Type.Optional(
          Type.Array(Type.String(), {
            description: "可选指定搜索源，如 ['bing']、['sogou']、['duckduckgo']、['csdn']、['deepseek']；留空则自动按优先级路由",
          }),
        ),
      }),
      async execute(_toolCallId, params, signal) {
        const result = (await postJson(
          "/api/web/search",
          {
            query: params.query,
            limit: params.limit ?? 5,
            fetch_top: params.fetch_top ?? 0,
            fetch_urls: params.fetch_urls,
            engines: params.engines,
          },
          30000,
          signal,
        )) as { ok?: boolean };
        return asTextResult(result, result?.ok === false);
      },
    });
  }

  // 5. Update global plan.yaml + plan.md (orchestrator ONLY)
  if (AGENT_ROLE === "orchestrator") {
    pi.registerTool({
      name: "update_plan",
      label: "更新项目计划 (plan.yaml + plan.md)",
      description:
        "校验并落盘当前项目的任务门控表 .eda-agent/plan.yaml 和人类可读说明 .eda-agent/plan.md。",
      parameters: Type.Object({
        plan_yaml: Type.String({
          description: "符合 PlanYamlSchema 的完整 YAML 1.2 文本（含 project / version / tasks）",
        }),
        plan_md: Type.Optional(
          Type.String({
            description: "同步更新给人和下游 Agent 阅读的 Markdown 总体架构与拆分说明",
          }),
        ),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const result = (await postJson(
          "/api/workflow/plan",
          {
            cwd: ctx.cwd,
            plan_yaml: params.plan_yaml,
            plan_md: params.plan_md,
          },
          25000,
          signal,
        )) as { ok?: boolean; [k: string]: unknown };
        if (!result || result.ok === false) {
          return asTextResult(result, true);
        }
        const slim = slimUpdatePlanResult(result);
        return {
          content: [{ type: "text" as const, text: compactJson(slim) }],
          details: result,
        };
      },
    });
  }

  // 5.5 Subsession orchestration: dispatch / status / message / lock (orchestrator & general)
  if (AGENT_ROLE === "orchestrator" || AGENT_ROLE === "general") {
    pi.registerTool({
      name: "subsession",
      label: "子会话派发与门禁验收",
      description:
        "主会话一站式管理全链路子会话（SCH: selection/script/audit；PCB: pcb_handoff/pcb_floorplan/pcb_layout/pcb_review）：dispatch（派发 selection/script 时自动校验 plan.yaml 门禁与依赖；派发 role='audit' 负责 S4 原理图终审与 PCB 交接建档二合一；派发 role='pcb_layout' 时可绑定互斥工单 module_id 与 dispatch_epoch 实现异区并行；派发后请立即结束本轮等待自动回调，严禁循环轮询）、status（按需一次性查看子会话进度与回执摘要）、message（向子会话发返工/纠偏指令，子会话忙时自动 steer 介入）、lock（验收通过后锁定选型 selection_locked）。",
      parameters: Type.Object({
        action: Type.Union([
          Type.Literal("dispatch"),
          Type.Literal("status"),
          Type.Literal("message"),
          Type.Literal("lock"),
        ], {
          description: "操作类型：dispatch（派发）、status（查进度与回执）、message（发返工/跟进指令）、lock（验收锁定选型）",
        }),
        task_id: Type.Optional(
          Type.String({
            description: "dispatch(selection/script) 与 lock 必填：plan.yaml 中的任务 ID，如 T1-power；dispatch(audit/pcb_*) 可省略",
          }),
        ),
        role: Type.Optional(
          Type.Union(
            [
              Type.Literal("selection"),
              Type.Literal("script"),
              Type.Literal("audit"),
              Type.Literal("pcb_handoff"),
              Type.Literal("pcb_floorplan"),
              Type.Literal("pcb_layout"),
              Type.Literal("pcb_review"),
            ],
            {
              description:
                "dispatch 必填：派发角色（selection S2 选型 / script S3 异页画图 / audit S4 终审交接二合一 / pcb_handoff S4 直达交接别名 / pcb_floorplan P1宏观布局与P3干线 / pcb_layout P2 互斥工单局部调优 / pcb_review P4 整体终审）",
            },
          ),
        ),
        audit_scope: Type.Optional(
          Type.Union([Type.Literal("page"), Type.Literal("project")], {
            description: "dispatch(role='audit') 可选：'page'（单页完工整理与审计）或 'project'（全工程跨页整体审计）",
          }),
        ),
        brief: Type.Optional(
          Type.String({
            description:
              "dispatch 可选：补充约束、用户偏好、审计关注点、PCB 模式（Mode 1/Mode 2）或位号起始建议",
          }),
        ),
        target_page: Type.Optional(
          Type.String({ description: "dispatch(script/audit) 可选：目标原理图页名称，如 P1_Power_USB" }),
        ),
        module_id: Type.Optional(
          Type.String({ description: "dispatch(pcb_layout) 推荐：绑定的互斥 PCB 模块工单 ID（如 mod_bpf / mod_power）" }),
        ),
        dispatch_epoch: Type.Optional(
          Type.Number({ description: "dispatch(pcb_layout) 可选：PCB 门禁签发的正整数派发轮次 dispatchEpoch" }),
        ),
        session_id: Type.Optional(
          Type.String({ description: "message 必填：目标子会话 ID（可从 status 获取）" }),
        ),
        prompt: Type.Optional(
          Type.String({ description: "message 必填：发给子会话的返工/补充指令" }),
        ),
        provider: Type.Optional(
          Type.String({ description: "dispatch 可选：临时覆盖角色默认 Provider" }),
        ),
        model: Type.Optional(
          Type.String({ description: "dispatch 可选：临时覆盖角色默认 Model ID" }),
        ),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const result = (await postPinionJson(
          "/api/eda/subsession",
          {
            action: params.action,
            parent_session_id: CURRENT_SESSION_ID || undefined,
            cwd: ctx.cwd,
            task_id: params.task_id,
            role: params.role,
            audit_scope: params.audit_scope,
            brief: params.brief,
            target_page: params.target_page,
            module_id: params.module_id,
            dispatch_epoch: params.dispatch_epoch,
            session_id: params.session_id,
            prompt: params.prompt,
            provider: params.provider,
            model: params.model,
          },
          30000,
          signal,
        )) as { ok?: boolean };
        return asTextResult(result, result?.ok === false);
      },
    });
  }

  // 6. Submit module artifact or audit report (selection, script, orchestrator, and audit)
  if (
    AGENT_ROLE === "selection" ||
    AGENT_ROLE === "script" ||
    AGENT_ROLE === "orchestrator" ||
    AGENT_ROLE === "audit"
  ) {
    pi.registerTool({
      name: "submit_artifact",
      label:
        AGENT_ROLE === "orchestrator"
          ? "主会话受控修订模块蓝图"
          : AGENT_ROLE === "audit"
            ? "提交原理图审计报告"
            : "提交模块产物",
      description:
        AGENT_ROLE === "selection"
          ? "选型产物落盘与正式交付工具（支持多步分片写入，单文件可多次覆盖 replace 或追加 append，避免单次大参数触发模型超时）。流程：可先用 finalize=false 分多次写入/追加 modules/<task_id>/circuit.yaml 和 design.md（write_mode='replace'|'append'），全部写完后再调用 finalize=true（默认）执行 Zod 与电气防呆自检、流转状态至 selection_review 并唤醒主会话；内容简短时也可一次性 finalize=true 提交；对已经成功暂存的模块，重试或检查点调用可以省略本次分片，工具会保留现有文件。"
          : AGENT_ROLE === "orchestrator"
            ? "主会话受控修订口子：修订 modules/<task_id>/circuit.yaml 和/或 design.md（支持 write_mode='replace'|'append' 与 finalize=false 分步暂存，finalize=true 时执行 Zod 与电气自检并保持任务当前状态不变）。"
            : AGENT_ROLE === "audit"
              ? "图页整理与全图复核完成后，将 Markdown 审计报告落盘至 .eda-agent/audit-report.md（支持 finalize=false + write_mode='replace'|'append' 分段写入长报告；最后一次调用 finalize=true 完成归档至 .eda-agent/audits/ 并自动唤醒主会话）。"
              : "脚本绘制并回读自检完成后，将验收结论追加写入 modules/<task_id>/design.md（支持 finalize=false 分段追加，最后 finalize=true 标记为 completed 并唤醒主会话；无权覆写 circuit.yaml）。",
      parameters:
        AGENT_ROLE === "audit"
          ? Type.Object({
              summary: Type.Optional(Type.String({ description: "简明审计结论摘要（finalize=true 时必填）" })),
              report_md: Type.Optional(
                Type.String({
                  description:
                    "Markdown 审计报告正文或分段内容（支持多次 write_mode='replace'|'append' 分段写入；finalize=true 时可省略以直接提交已暂存文件）",
                }),
              ),
              audit_scope: Type.Union([Type.Literal("page"), Type.Literal("project")], {
                description: "审计范围：'page'（单页审计）或 'project'（全工程整体审计）",
              }),
              verdict: Type.Union(
                [Type.Literal("pass"), Type.Literal("pass_with_warnings"), Type.Literal("fail")],
                {
                  description:
                    "'pass'（全部通过）、'pass_with_warnings'（无 P0 阻断但有优化建议）、'fail'（存在 P0 电气错线/缺件/未解溢页需返工）",
                },
              ),
              target_page: Type.Optional(
                Type.String({ description: "本次审计的原理图页名（单页审计必填）" }),
              ),
              task_id: Type.Optional(
                Type.String({ description: "可选：留空时自动按 audit_scope 与 target_page 生成标识" }),
              ),
              write_mode: Type.Optional(
                Type.Union([Type.Literal("replace"), Type.Literal("append")], {
                  description: "写入模式：'replace'（覆盖，默认）或 'append'（在原文件末尾追加下一段）",
                }),
              ),
              finalize: Type.Optional(
                Type.Boolean({
                  description: "是否正式归档并唤醒主会话：默认 true；分段写入中间步骤请传 false",
                }),
              ),
              electrical_report: Type.Optional(
                Type.Union(
                  [
                    Type.String({ description: "服务端 eda_sch_electrical_verify 签发的 reportId 简写" }),
                    Type.Object({
                      reportId: Type.String({ description: "服务端签发的电气验证 reportId" }),
                      taskId: Type.Optional(Type.String()),
                      moduleId: Type.Optional(Type.String()),
                      contentHash: Type.Optional(Type.String()),
                    }),
                  ],
                  { description: "可选：服务端签发的物理电气验证回执（传 reportId 或带作用域对象）" },
                ),
              ),
              electrical_reports: Type.Optional(
                Type.Array(
                  Type.Union([
                    Type.String(),
                    Type.Object({
                      reportId: Type.String(),
                      taskId: Type.Optional(Type.String()),
                      moduleId: Type.Optional(Type.String()),
                      contentHash: Type.Optional(Type.String()),
                    }),
                  ]),
                  { description: "可选：多模块物理电气验证回执数组" },
                ),
              ),
              verification_checks: Type.Optional(Type.Record(Type.String(), Type.Any())),
              lcsc_verified_parts: Type.Optional(
                Type.Union([Type.Array(Type.Record(Type.String(), Type.Any())), Type.Record(Type.String(), Type.Any())], {
                  description: "可选：服务端/立创实时核验的器件库存与 UUID 证据数组（用于将收割模块晋级为 verified）",
                }),
              ),
            })
          : Type.Object({
              task_id: Type.String({
                description: "必填：plan.yaml 中的任务 ID，如 T1-power",
              }),
              summary: Type.Optional(Type.String({ description: "简明交付/修订结论摘要（finalize=true 时推荐必填）" })),
              circuit_yaml: Type.Optional(
                Type.String({
                  description:
                    "符合 CircuitYamlSchema 的 YAML 1.2 文本或分片（支持 finalize=false + write_mode='replace'|'append' 分多次写入；若之前已分步写完，最后 finalize=true 时可省略）",
                }),
              ),
              design_md: Type.Optional(
                Type.String({
                  description:
                    "Markdown 设计说明或分片（支持 finalize=false + write_mode='replace'|'append' 分多次写入；若之前已分步写完，最后 finalize=true 时可省略并自动保留已落盘内容）",
                }),
              ),
              write_mode: Type.Optional(
                Type.Union([Type.Literal("replace"), Type.Literal("append")], {
                  description: "单文件写入模式：'replace'（覆盖，默认）或 'append'（在文件末尾追加，保留缩进与换行）",
                }),
              ),
              finalize: Type.Optional(
                Type.Boolean({
                  description:
                    "是否执行最终校验、流转状态并唤醒主会话：默认 true；分步写大文件时先传 false 暂存，全部写完后再传 true 正式交付；已有暂存文件时可省略本次分片做幂等重试",
                }),
              ),
              electrical_report: Type.Optional(
                Type.Union(
                  [
                    Type.String({ description: "服务端 eda_sch_electrical_verify 签发的 reportId 简写" }),
                    Type.Object({
                      reportId: Type.String({ description: "服务端签发的电气验证 reportId" }),
                      taskId: Type.Optional(Type.String()),
                      moduleId: Type.Optional(Type.String()),
                      contentHash: Type.Optional(Type.String()),
                    }),
                  ],
                  { description: "S2 正式交付推荐：传入 eda_sch_electrical_verify 签发的同版 reportId（缺回执将被后端拦在 candidate）" },
                ),
              ),
              electrical_reports: Type.Optional(
                Type.Array(
                  Type.Union([
                    Type.String(),
                    Type.Object({
                      reportId: Type.String(),
                      taskId: Type.Optional(Type.String()),
                      moduleId: Type.Optional(Type.String()),
                      contentHash: Type.Optional(Type.String()),
                    }),
                  ]),
                ),
              ),
              verification_checks: Type.Optional(Type.Record(Type.String(), Type.Any())),
              lcsc_verified_parts: Type.Optional(
                Type.Union([Type.Array(Type.Record(Type.String(), Type.Any())), Type.Record(Type.String(), Type.Any())], {
                  description: "可选：立创实时核验器件库存与 UUID 证据数组",
                }),
              ),
            }),
      async execute(_toolCallId, params: Record<string, unknown>, signal, _onUpdate, ctx) {
        let resolvedTaskId = typeof params.task_id === "string" ? params.task_id.trim() : "";
        if (!resolvedTaskId && AGENT_ROLE !== "audit") {
          const yamlText = typeof params.circuit_yaml === "string" ? params.circuit_yaml : "";
          const m = yamlText.match(/^\s*task_id\s*:\s*["']?([^"'\r\n#]+)["']?/m);
          if (m?.[1]?.trim()) resolvedTaskId = m[1].trim();
          else if (process.env.EDA_TASK_ID?.trim()) resolvedTaskId = process.env.EDA_TASK_ID.trim();
        }
        const normalizeElecRef = (raw: unknown): Record<string, unknown> | undefined => {
          if (typeof raw === "string" && raw.trim()) {
            return { reportId: raw.trim(), ...(resolvedTaskId ? { taskId: resolvedTaskId } : {}) };
          }
          if (raw && typeof raw === "object" && !Array.isArray(raw)) {
            return raw as Record<string, unknown>;
          }
          return undefined;
        };
        const normalizedElectricalReport = normalizeElecRef(params.electrical_report);
        const normalizedElectricalReports = Array.isArray(params.electrical_reports)
          ? params.electrical_reports.map(normalizeElecRef).filter((x): x is Record<string, unknown> => Boolean(x))
          : undefined;
        const result = (await postJson(
          "/api/workflow/artifact",
          {
            cwd: ctx.cwd,
            task_id: resolvedTaskId,
            role: AGENT_ROLE,
            circuit_yaml: params.circuit_yaml,
            design_md: params.design_md,
            report_md: params.report_md,
            audit_scope: params.audit_scope,
            target_page: params.target_page,
            verdict: params.verdict,
            summary: typeof params.summary === "string" ? params.summary : "",
            write_mode: params.write_mode === "append" ? "append" : "replace",
            finalize: params.finalize !== false,
            ...(normalizedElectricalReport ? { electrical_report: normalizedElectricalReport } : {}),
            ...(normalizedElectricalReports && normalizedElectricalReports.length > 0
              ? { electrical_reports: normalizedElectricalReports }
              : {}),
            ...(params.verification_checks &&
            typeof params.verification_checks === "object" &&
            !Array.isArray(params.verification_checks)
              ? { verification_checks: params.verification_checks }
              : {}),
            ...(Array.isArray(params.lcsc_verified_parts) ||
            (params.lcsc_verified_parts && typeof params.lcsc_verified_parts === "object")
              ? { lcsc_verified_parts: params.lcsc_verified_parts }
              : {}),
          },
          25000,
          signal,
        )) as {
          ok?: boolean;
          finalized?: boolean;
          task_id?: string;
          status?: string;
          verdict?: string;
          new_status?: string;
          circuit_yaml_path?: string;
          design_md_path?: string;
          report_md_path?: string;
          warnings?: string[];
          [k: string]: unknown;
        };

        // Hook: when a selection/script/audit subsession finishes its FINAL deliverable
        // (never on intermediate `finalize: false` staged chunks!), schedule parent wakeup.
        if (
          result?.ok === true &&
          result?.finalized !== false &&
          (AGENT_ROLE === "selection" || AGENT_ROLE === "script" || AGENT_ROLE === "audit") &&
          CURRENT_SESSION_ID
        ) {
          try {
            const cb = (await postPinionJson(
              "/api/eda/subsession",
              {
                action: "notify_parent",
                session_id: CURRENT_SESSION_ID,
                cwd: ctx.cwd,
                task_id: resolvedTaskId || result.task_id || "",
                role: AGENT_ROLE,
                summary: params.summary,
                new_status: result.status ?? result.new_status,
                verdict: result.verdict ?? params.verdict,
                audit_scope: params.audit_scope,
                target_page: params.target_page,
                circuit_yaml_path: result.circuit_yaml_path,
                design_md_path: result.design_md_path,
                report_md_path: result.report_md_path,
                warnings: result.warnings,
              },
              5000,
              signal,
            )) as { ok?: boolean; notified?: boolean; parent_session_id?: string };
            if (cb?.notified) {
              result.parent_callback_scheduled = true;
            }
          } catch {
            // Non-fatal: artifact is already persisted on disk
          }
        }

        return asTextResult(result, result?.ok === false);
      },
    });
  }

  // 7. Interactive user decision card (supports single or multiple questions + final confirmation & notes)
  const CUSTOM_OPTION_RE = /^(其他|其它|other)\s*([（(].*[）)])?$/i;

  pi.registerTool({
    name: "ask_user",
    label: "请求用户决策",
    description:
      "当发现上游计划冲突、芯片停产/无封装、引脚不一致或需要用户拍板关键设计取舍时，弹出非阻塞决策卡片请用户拍板（支持一次提出多个问题，支持单选/多选，并在最后由用户补充说明后统一确认提交）。有多个待决问题时请务必用 questions 数组一次提出，不要把多个问题混在同一个选项列表里。",
    parameters: Type.Object({
      title: Type.Optional(
        Type.String({
          description: "整体决策卡片标题（例如 'QSD_LO 页 3 个关键设计点拍板'）；单题模式时作为问题标题",
        }),
      ),
      questions: Type.Optional(
        Type.Array(
          Type.Object({
            id: Type.Optional(Type.String({ description: "可选问题标识，如 q1 / adc_domain" })),
            question: Type.String({ description: "具体问题描述" }),
            options: Type.Array(Type.String(), {
              minItems: 1,
              description: "该问题的候选方案列表（系统会自动提供自定义输入与最终补充说明，无需手写“其他”）",
            }),
            multi_select: Type.Optional(
              Type.Boolean({ description: "是否允许多选，默认 false（单选）" }),
            ),
            allow_custom: Type.Optional(
              Type.Boolean({ description: "是否允许自定义输入，默认 true" }),
            ),
          }),
          {
            minItems: 1,
            description: "一次提出 1 个或多个问题（推荐使用）",
          },
        ),
      ),
      options: Type.Optional(
        Type.Array(Type.String(), {
          minItems: 1,
          description: "单题兼容字段：未传 questions 时，配合 title 提供候选方案列表",
        }),
      ),
      multi_select: Type.Optional(
        Type.Boolean({ description: "单题兼容字段：是否允许多选，默认 false" }),
      ),
      allow_custom: Type.Optional(
        Type.Boolean({ description: "单题兼容字段：是否允许自定义输入，默认 true" }),
      ),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (signal?.aborted) {
        return asTextResult({ ok: false, aborted: true, error: "操作已被用户停止" }, true);
      }
      if (!ctx.hasUI) {
        return asTextResult(
          { ok: false, error: "当前会话无交互 UI，请在回复文本中直接向用户列出问题与选项等待回复。" },
          true,
        );
      }

      type NormalizedQuestion = {
        id: string;
        question: string;
        options: string[];
        multi_select: boolean;
        allow_custom: boolean;
      };

      const cleanOptions = (rawOpts: string[]) => {
        const filtered = rawOpts.map((o) => o.trim()).filter((o) => o && !CUSTOM_OPTION_RE.test(o));
        return filtered.length > 0 ? filtered : rawOpts.map((o) => o.trim()).filter(Boolean);
      };

      const questions: NormalizedQuestion[] = [];
      if (Array.isArray(params.questions) && params.questions.length > 0) {
        params.questions.forEach((q, idx) => {
          const opts = cleanOptions(q.options ?? []);
          if (!q.question?.trim() || opts.length === 0) return;
          questions.push({
            id: q.id?.trim() || `q${idx + 1}`,
            question: q.question.trim(),
            options: opts,
            multi_select: Boolean(q.multi_select),
            allow_custom: q.allow_custom !== false,
          });
        });
      } else if (Array.isArray(params.options) && params.options.length > 0) {
        const opts = cleanOptions(params.options);
        if (opts.length > 0) {
          questions.push({
            id: "q1",
            question: params.title?.trim() || "请确认以下方案",
            options: opts,
            multi_select: Boolean(params.multi_select),
            allow_custom: params.allow_custom !== false,
          });
        }
      }

      if (questions.length === 0) {
        return asTextResult(
          { ok: false, error: "ask_user 参数无效：请提供非空的 questions 数组或 title + options。" },
          true,
        );
      }

      const cardTitle =
        params.title?.trim() ||
        (questions.length === 1 ? questions[0].question : `有 ${questions.length} 个问题需要你拍板`);

      const NO_ANSWER_TEXT = "用户没有对这个问题做回答。";

      // Pinion UI structured multi-question + confirmation card via ctx.ui.editor
      if (process.env.EDA_ASK_USER_BATCH === "1") {
        const payload = JSON.stringify({
          __eda_ask_user_v1: true,
          title: cardTitle,
          questions,
        });
        const raw = await raceWithAbort(ctx.ui.editor(cardTitle, payload), signal);
        if (signal?.aborted) {
          return asTextResult({ ok: true, cancelled: true, aborted: true, answer: NO_ANSWER_TEXT });
        }
        if (raw === undefined) {
          const emptyAnswers = questions.map((q) => ({
            id: q.id,
            question: q.question,
            selected: [] as string[],
            answer: NO_ANSWER_TEXT,
          }));
          return asTextResult({
            ok: true,
            cancelled: true,
            answers: emptyAnswers,
            answer: NO_ANSWER_TEXT,
            note: "",
          });
        }
        try {
          const parsed = JSON.parse(raw) as {
            answers?: Array<{
              id: string;
              question?: string;
              selected?: string[];
              custom?: string;
              answer?: string;
            }>;
            note?: string;
          };
          const rawList = Array.isArray(parsed.answers) ? parsed.answers : [];
          const byId = new Map(rawList.map((a) => [a.id, a]));
          const answers = questions.map((q) => {
            const item = byId.get(q.id);
            const selected = Array.isArray(item?.selected)
              ? item!.selected.map((s) => String(s).trim()).filter(Boolean)
              : [];
            const custom = typeof item?.custom === "string" ? item.custom.trim() : "";
            const isEmpty = selected.length === 0 && !custom;
            const values = [...selected, ...(custom ? [custom] : [])];
            return {
              id: q.id,
              question: q.question,
              selected,
              ...(custom ? { custom } : {}),
              answer: isEmpty
                ? NO_ANSWER_TEXT
                : q.multi_select
                  ? values
                  : values[0],
            };
          });
          const note = typeof parsed.note === "string" ? parsed.note.trim() : "";

          if (questions.length === 1 && answers.length === 1) {
            const first = answers[0];
            return asTextResult({
              ok: true,
              cancelled: false,
              custom: Boolean(first.custom),
              answer: first.answer,
              answers,
              ...(note ? { note } : {}),
            });
          }

          return asTextResult({
            ok: true,
            cancelled: false,
            answers,
            ...(note ? { note } : {}),
          });
        } catch {
          const trimmedRaw = raw.trim();
          const finalAns = trimmedRaw || NO_ANSWER_TEXT;
          return asTextResult({
            ok: true,
            cancelled: false,
            answer: finalAns,
            answers: [
              {
                id: questions[0].id,
                question: questions[0].question,
                selected: [],
                ...(trimmedRaw ? { custom: trimmedRaw } : {}),
                answer: finalAns,
              },
            ],
          });
        }
      }

      // Fallback for plain TUI/CLI without Pinion UI: sequential select + optional note
      const CUSTOM_LABEL = "其他（自定义输入...）";
      const answers: Array<{ id: string; question: string; selected: string[]; custom?: string }> = [];
      for (let i = 0; i < questions.length; i++) {
        const q = questions[i];
        const prefix = questions.length > 1 ? `[${i + 1}/${questions.length}] ` : "";
        const list = q.allow_custom ? [...q.options, CUSTOM_LABEL] : q.options;
        const selected = await raceWithAbort(ctx.ui.select(`${prefix}${q.question}`, list), signal);
        if (selected === undefined) {
          return asTextResult({ ok: true, cancelled: true, ...(signal?.aborted ? { aborted: true } : {}), answers, answer: null });
        }
        if (selected === CUSTOM_LABEL) {
          const custom = await raceWithAbort(ctx.ui.input(`${prefix}${q.question}`, "请输入你的决定或修改要求..."), signal);
          if (custom === undefined) {
            return asTextResult({ ok: true, cancelled: true, ...(signal?.aborted ? { aborted: true } : {}), answers, answer: null });
          }
          answers.push({ id: q.id, question: q.question, selected: [], custom });
        } else {
          answers.push({ id: q.id, question: q.question, selected: [selected] });
        }
      }

      const noteInput = await raceWithAbort(ctx.ui.input("补充说明（可选，直接回车跳过）", "补充额外约束、参数要求或备注..."), signal);
      const note = typeof noteInput === "string" ? noteInput.trim() : "";

      if (questions.length === 1) {
        const first = answers[0];
        return asTextResult({
          ok: true,
          cancelled: false,
          custom: Boolean(first.custom),
          answer: first.custom ?? first.selected[0] ?? "",
          answers,
          ...(note ? { note } : {}),
        });
      }

      return asTextResult({
        ok: true,
        cancelled: false,
        answers,
        ...(note ? { note } : {}),
      });
    },
  });

  // 8. Stage 1 PCB Handoff & Read-Only Overview Tools (pcb_*, audit [S4 unified] & general — zero direct board write)
  if (AGENT_ROLE.startsWith("pcb_") || AGENT_ROLE === "audit" || AGENT_ROLE === "general") {
    pi.registerTool({
      name: "eda_pcb_overview",
      label: "读取 PCB 窗口与板级概览（只读）",
      description:
        "列出当前运行中的嘉立创专业版窗口，并在单窗口或指定 session 时只读采集当前 PCB 板框尺寸、器件与网络总数、当前选中位号及工程 `.eda-agent/pcb-brief.yaml` 交接契约状态。绝不修改画布。",
      parameters: Type.Object({
        session: Type.Optional(
          Type.String({ description: "可选：多窗口时指定嘉立创会话 ID" }),
        ),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const result = (await postJson(
          "/api/eda/pcb/overview",
          {
            cwd: ctx.cwd,
            session: params.session,
          },
          25000,
          signal,
        )) as { ok?: boolean };
        return asTextResult(result, result?.ok === false);
      },
    });

    pi.registerTool({
      name: "eda_pcb_handoff_scan",
      label: "扫描原理图契约与 PCB 网表以生成交接档案（Stage 1）",
      description:
        "Stage 1 PCB 交接建档专用只读扫描工具：自动检测工程是否已有 `.eda-agent/plan.yaml` 与 `circuit.yaml`（路径 A），并与当前 PCB 实体网表对比差异；若为人工手绘原理图（路径 B），则提取全板主件/IC、共享电源轨退耦电容歧义清单、阻容外围连接与按优先级排序的网络信号初步分类。绝不修改画布。",
      parameters: Type.Object({
        session: Type.Optional(
          Type.String({ description: "可选：多窗口时指定嘉立创会话 ID" }),
        ),
        include_pcb: Type.Optional(
          Type.Boolean({
            description: "是否同时采集当前打开的 PCB 画布网表与器件，默认 true",
          }),
        ),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const result = (await postJson(
          "/api/eda/pcb/handoff/scan",
          {
            cwd: ctx.cwd,
            session: params.session,
            include_pcb: params.include_pcb ?? true,
          },
          30000,
          signal,
        )) as { ok?: boolean };
        return asTextResult(result, result?.ok === false);
      },
    });
  }

  if (AGENT_ROLE === "audit" || AGENT_ROLE === "pcb_handoff" || AGENT_ROLE === "general") {
    pi.registerTool({
      name: "eda_pcb_save_brief",
      label: "校验并落盘 PCB 交接契约 (pcb-brief.yaml + .md)",
      description:
        "按 PcbBriefSchema 强类型校验并落盘 `.eda-agent/pcb-brief.yaml` 与人类可读 `.eda-agent/pcb-brief.md`（含模块划分、网络信号类别/优先级、IC↔退耦与外围归属、主件引脚功能表及未决歧义清单）。落盘后自动反哺 PCB 工作台证据面板与下游整板/局部布局 Agent。",
      parameters: Type.Object({
        brief_yaml: Type.String({
          description:
            "符合 PcbBriefSchema (pcb-brief/v1) 的完整 YAML 1.2 文本（含 source, project_name, modules, nets, decoupling_and_peripherals, pin_functions, uncertain_items）",
        }),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const result = (await postJson(
          "/api/eda/pcb/handoff/save",
          {
            cwd: ctx.cwd,
            brief_yaml: params.brief_yaml,
          },
          20000,
          signal,
        )) as { ok?: boolean; parent_callback_scheduled?: boolean; [k: string]: unknown };
        // If a pcb_handoff subsession saves pcb-brief.yaml directly, schedule parent wakeup
        // (subsequent eda_pcb_gate(mark_brief_ready) in the same turn supersedes cleanly).
        if (result?.ok === true && AGENT_ROLE === "pcb_handoff" && CURRENT_SESSION_ID) {
          try {
            const cb = (await postPinionJson(
              "/api/eda/subsession",
              {
                action: "notify_parent",
                session_id: CURRENT_SESSION_ID,
                cwd: ctx.cwd,
                task_id: "pcb-brief",
                role: AGENT_ROLE,
                gate_action: "mark_brief_ready",
                gate_phase: "p1_ready",
                summary: "PCB 交接契约 .eda-agent/pcb-brief.yaml 已校验落盘",
              },
              5000,
              signal,
            )) as { ok?: boolean; notified?: boolean };
            if (cb?.notified) {
              result.parent_callback_scheduled = true;
            }
          } catch {
            // Non-fatal: brief is already persisted on disk
          }
        }
        return asTextResult(result, result?.ok === false);
      },
    });
  }

  // 8.5 Stage 3 PCB Local Layout, Anti-Degradation Sandbox, Constraints & Compressed Digest Tools
  if (
    AGENT_ROLE === "pcb_layout" ||
    AGENT_ROLE === "pcb_review" ||
    AGENT_ROLE === "general"
  ) {
    pi.registerTool({
      name: "eda_pcb_inspect_selection",
      label: "读取当前 PCB 局部选区快照与降质体检（只读）",
      description:
        "只读采集当前嘉立创 PCB 选区（自动灌入 `.eda-agent/pcb-brief.yaml` 已确认退耦归属、信号类别与 `.eda-agent/pcb-constraints.yaml` 持久化装配留空/锁定位号），返回主件与外围指标、启发式降质清单（如时钟出口受阻、退耦内外序挤反、对称通道断裂）、局部图预览及 live ticket。绝不修改画布。",
      parameters: Type.Object({
        session: Type.Optional(Type.String({ description: "可选：多窗口时指定嘉立创会话 ID" })),
        ticket: Type.Optional(
          Type.String({
            description:
              "可选：工作台已有 live ticket 时务必传入以复用实时快照（绝不失效工作台当前预览与人工微调）",
          }),
        ),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const result = (await postJson(
          "/api/eda/pcb/inspect-selection",
          {
            session: params.session,
            ticket: params.ticket,
            source_session_id: process.env.EDA_SESSION_ID,
          },
          35000,
          signal,
        )) as { ok?: boolean; preview_png_base64?: string; [k: string]: unknown };
        if (!result || result.ok === false) {
          return asTextResult(result ?? { ok: false, error: "读取 PCB 局部选区失败" }, true);
        }
        const { preview_png_base64, ...meta } = result;
        const slimMeta = slimInspectSelectionResult(meta, {
          cwd: ctx.cwd,
          sessionId: resolveLiveSessionId(ctx),
        });
        if (typeof preview_png_base64 === "string" && preview_png_base64.length > 0) {
          return {
            content: [
              { type: "text" as const, text: compactJson(slimMeta) },
              { type: "image" as const, data: preview_png_base64, mimeType: "image/png" },
            ],
            details: meta,
          };
        }
        return {
          content: [{ type: "text" as const, text: compactJson(slimMeta) }],
          details: meta,
        };
      },
    });
  }

  if (AGENT_ROLE === "pcb_layout" || AGENT_ROLE === "general") {
    const singleEditSchema = Type.Union([
      Type.Object({
        kind: Type.Literal("move"),
        ref: Type.String({ description: "目标外围位号（不能是主件、锁定件或 DNP）" }),
        rightMm: Type.Number({ description: "相对当前位置向右偏移 mm（负数为向左）" }),
        upMm: Type.Number({ description: "相对当前位置向上偏移 mm（负数为向下）" }),
        turn: Type.Optional(Type.Union([Type.Literal(90), Type.Literal(180), Type.Literal(270)])),
      }),
      Type.Object({
        kind: Type.Literal("rotate"),
        ref: Type.String({ description: "目标可旋转无极性位号" }),
        turn: Type.Union([Type.Literal(90), Type.Literal(180), Type.Literal(270)]),
      }),
      Type.Object({
        kind: Type.Literal("swap"),
        ref: Type.String({ description: "互换器件 A 位号" }),
        peer: Type.String({ description: "互换器件 B 位号" }),
        turn: Type.Optional(Type.Union([Type.Literal(90), Type.Literal(180), Type.Literal(270)])),
      }),
    ]);

    pi.registerTool({
      name: "eda_pcb_trial_edit",
      label: "沙盒试排单步或组合姿态并对比指标 Diff（零写板）",
      description:
        "基于 eda_pcb_inspect_selection 返回的 ticket，在非华容道自由沙盒中试算 move / rotate / swap / batch（最多 3 步）编辑操作：中间步骤允许临时与邻件重叠（会正常落位、渲染新图并返回 pending_collisions 提示与推荐空位），你可以继续串联 chain_from_proposal_id 把邻件挪开；收尾前把 pending_collisions 清零（ready_to_adopt=true）后再做 M4b 补引线核验与工作台一键采纳（全程零写板）。",
      parameters: Type.Object({
        ticket: Type.String({ description: "来自 eda_pcb_inspect_selection 的有效票据" }),
        edit: Type.Union([
          singleEditSchema,
          Type.Object({
            kind: Type.Literal("batch"),
            edits: Type.Array(singleEditSchema, {
              minItems: 2,
              maxItems: 3,
              description: "2~3 步协同非嵌套编辑（如成对旋转或同步让位）",
            }),
          }),
        ]),
        reason: Type.Optional(Type.String({ description: "中文工程调整依据（例如：为 MCLK 让出直出走廊 / 纠正 100nF 内圈次序）" })),
        chain_from_proposal_id: Type.Optional(
          Type.String({
            description:
              "可选（多步串联核心参数）：传入上一步 eda_pcb_trial_edit 返回的 proposal_id，在该步结果之上继续叠加本步编辑，形成完整多步精修链",
          }),
        ),
        prior: Type.Optional(Type.Literal("before", { description: "可选：基于让位前方案试排" })),
      }),
      async execute(_toolCallId, params, signal) {
        const result = (await postJson(
          "/api/eda/pcb/trial-edit",
          {
            ticket: params.ticket,
            edit: params.edit,
            reason: params.reason,
            chain_from_proposal_id: params.chain_from_proposal_id,
            source_session_id: process.env.EDA_SESSION_ID,
            prior: params.prior,
          },
          30000,
          signal,
        )) as { ok?: boolean; collision?: boolean; preview_png_base64?: string; [k: string]: unknown };
        if (!result || result.ok === false) {
          // Geometric collision rejection includes actionable `nearest_free_offsets_mm` + `blockers`
          // sandbox guidance; return structured feedback without raising a red tool crash error.
          const isCrash = !result || result.collision !== true;
          return asTextResult(result ?? { ok: false, error: "PCB 沙盒试排失败" }, isCrash);
        }
        const { preview_png_base64, ...meta } = result;
        const slimMeta = slimTrialEditResult(meta);
        if (typeof preview_png_base64 === "string" && preview_png_base64.length > 0) {
          return {
            content: [
              { type: "text" as const, text: compactJson(slimMeta) },
              { type: "image" as const, data: preview_png_base64, mimeType: "image/png" },
            ],
            details: meta,
          };
        }
        return {
          content: [{ type: "text" as const, text: compactJson(slimMeta) }],
          details: meta,
        };
      },
    });

    pi.registerTool({
      name: "eda_pcb_preview_copper",
      label: "M4b 同层可核验铜线只读预览",
      description:
        "针对当前局部 ticket 触发嘉立创实板规则 + 焊盘回读的 M4b 同层可核验补线预览：返回官方线宽/间距规则、可直连线段数、不可自动生成铜线的未决项原因。严格只读，绝不写入铜线。",
      parameters: Type.Object({
        ticket: Type.String({ description: "来自 eda_pcb_inspect_selection 的有效票据" }),
        proposal_id: Type.Optional(
          Type.String({
            description:
              "可选（多步后补引线核心参数）：传入 eda_pcb_trial_edit 返回的 proposal_id，直接对多步精修后的最新位姿做 M4b 实板规则同层补线核验，并同步挂到工作台待审卡片",
          }),
        ),
        choice: Type.Optional(
          Type.Union([Type.Literal("best"), Type.Literal("translation"), Type.Literal("before")], {
            description: "未传 proposal_id 时预览哪个基线方案的铜线，默认 best",
          }),
        ),
      }),
      async execute(_toolCallId, params, signal) {
        const result = (await postJson(
          "/api/eda/pcb/preview-copper",
          {
            ticket: params.ticket,
            proposal_id: params.proposal_id,
            choice: params.choice ?? "best",
          },
          35000,
          signal,
        )) as { ok?: boolean };
        return asTextResult(result, result?.ok === false);
      },
    });

    pi.registerTool({
      name: "eda_pcb_voxel_map",
      label: "3D 体素语义字符矩阵查看（多铜层）",
      description:
        "由 Rust 2-mil 三维体素网格实时降采样导出 0.5mm 宏观多铜层（L1 Top / L2 Bottom / Inner）ASCII 字符矩阵、器件符号坐标对照表、未连通线路告警 (!) 与全层可打孔空位 (v)。比连续毫米浮点坐标更直观，方便规划器件挪格、走线走廊与过孔换层。严格只读，不写板。",
      parameters: Type.Object({
        ticket: Type.String({ description: "来自 eda_pcb_inspect_selection 的有效票据" }),
        proposal_id: Type.Optional(
          Type.String({ description: "可选：查看指定多步精修 proposal_id 对应的 3D 体素字符矩阵" }),
        ),
        cell_mm: Type.Optional(
          Type.Number({ description: "宏观格大小（毫米），默认 0.50（范围 0.25~2.0）" }),
        ),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const reqEpoch = baselineEpoch;
        const reqSessionId = resolveLiveSessionId(ctx);
        const result = (await postJson(
          "/api/eda/pcb/voxel-map",
          {
            ticket: params.ticket,
            proposal_id: params.proposal_id,
            cell_mm: params.cell_mm,
          },
          35000,
          signal,
        )) as { ok?: boolean; [k: string]: unknown };
        if (!result || result.ok === false) {
          return asTextResult(result, true);
        }
        const targetState = selectInteractiveState(reqEpoch, reqSessionId, ctx);
        const slim = slimVoxelResult(result, targetState, "eda_pcb_voxel_map", {
          cwd: ctx.cwd,
          sessionId: reqSessionId,
        });
        return {
          content: [{ type: "text" as const, text: compactJson(slim) }],
          details: result,
        };
      },
    });

    pi.registerTool({
      name: "eda_pcb_voxel_plan",
      label: "3D 网格摆件微调与布线走廊/过孔规划",
      description:
        "与 eda_pcb_voxel_map 三维字符矩阵直接联动的离散规划工具：1) 按矩阵格点 (dcol/drow 或 col/row) 挪动/旋转外围器件（非华容道，中间可暂叠再消碰）；2) 在三维数组上为指定网络涂走线走廊 (corridor)、指定过孔点 (via) 或局部禁布区 (keepout)，Rust 2-mil 路由器即时重算铜线并回传最新矩阵，同时把走廊同步到工作台。⚠️ 建议分小步调用：先用 part_moves（每次 2~5 颗件）完成摆件消碰，再单独一次传 route_hints 涂走廊/过孔，避免单次混塞超长 JSON。",
      parameters: Type.Object({
        ticket: Type.String({ description: "来自 eda_pcb_inspect_selection 的有效票据" }),
        proposal_id: Type.Optional(
          Type.String({ description: "可选：在上一步 proposal_id 基础上继续叠加网格摆件与布线调整" }),
        ),
        part_moves: Type.Optional(
          Type.Array(
            Type.Object({
              ref: Type.String({ description: "外围器件位号，例如 C85 / R30" }),
              col: Type.Optional(Type.Number({ description: "目标列格号（与 row 配合做绝对定位）" })),
              row: Type.Optional(Type.Number({ description: "目标行格号（row 0 为上方，与 col 配合）" })),
              dcol: Type.Optional(Type.Number({ description: "相对横向挪格数（+向右，-向左）" })),
              drow: Type.Optional(Type.Number({ description: "相对纵向挪格数（-向上，+向下）" })),
              turn: Type.Optional(
                Type.Number({
                  description: "可选逆时针旋转角度，仅支持 90、180 或 270",
                }),
              ),
            }),
            { description: "按 3D 字符矩阵格点挪动/旋转的器件列表（建议每次 2~5 颗）" },
          ),
        ),
        route_hints: Type.Optional(
          Type.Array(
            Type.Object({
              kind: Type.String({ description: "提示类型：'corridor'（走线走廊）、'via'（过孔换层点）或 'keepout'（禁布区）" }),
              net: Type.Optional(Type.String({ description: "目标网络名（corridor / via 必填）" })),
              layer: Type.Optional(Type.Number({ description: "层号：1=顶层, 2=底层, 15..=内层, 0=全层" })),
              col: Type.Optional(Type.Number({ description: "via 目标列格号（优先选矩阵中标 v 的格子）" })),
              row: Type.Optional(Type.Number({ description: "via 目标行格号" })),
              cells: Type.Optional(
                Type.Array(Type.Array(Type.Number()), {
                  description: "corridor/keepout 格点序列 [[col, row], ...]",
                }),
              ),
              rect: Type.Optional(
                Type.Array(Type.Number(), {
                  description: "corridor/keepout 矩形格区 [col0, row0, col1, row1]",
                }),
              ),
              allow_net: Type.Optional(
                Type.String({ description: "keepout 仅放行的网络名（留空则拦截全部网络）" }),
              ),
            }),
            { description: "涂绘在 3D 体素数组上的走线走廊、推荐过孔或局部禁布区（建议在摆件消碰后单独一次调用）" },
          ),
        ),
        clear_hints: Type.Optional(
          Type.Boolean({ description: "是否先清空此前涂绘的走廊/过孔提示再应用本轮 hints，默认 false" }),
        ),
        reason: Type.Optional(Type.String({ description: "本步 3D 规划目的（中文简述，将展示给用户）" })),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const reqEpoch = baselineEpoch;
        const reqSessionId = resolveLiveSessionId(ctx);
        const result = (await postJson(
          "/api/eda/pcb/voxel-plan",
          {
            ticket: params.ticket,
            proposal_id: params.proposal_id,
            part_moves: params.part_moves,
            route_hints: params.route_hints,
            clear_hints: params.clear_hints,
            reason: params.reason,
            source_session_id: process.env.PINION_SESSION_ID || undefined,
          },
          40000,
          signal,
        )) as { ok?: boolean; [k: string]: unknown };
        if (!result || result.ok === false) {
          return asTextResult(result, true);
        }
        const targetState = selectInteractiveState(reqEpoch, reqSessionId, ctx);
        const slim = slimVoxelResult(result, targetState, "eda_pcb_voxel_plan", {
          cwd: ctx.cwd,
          sessionId: reqSessionId,
        });
        return {
          content: [{ type: "text" as const, text: compactJson(slim) }],
          details: result,
        };
      },
    });

    pi.registerTool({
      name: "eda_pcb_export_module_digest",
      label: "导出 Stage 3 → Stage 4 压缩模块交接摘要",
      description:
        "将当前局部模块的已定型几何占区（occupied_bbox_mm）、外引出口坐标/方向/信号类/优先级（exit_ports）、局部连线状态及人工锁定备注压缩落盘到 `.eda-agent/pcb-modules/<module_id>.yaml`（30~60 行 YAML），供 Stage 4 整板跨模组连线消费，杜绝上下文膨胀。",
      parameters: Type.Object({
        ticket: Type.Optional(Type.String({ description: "来自 eda_pcb_inspect_selection 的票据（留空时自动只读采集当前选区）" })),
        session: Type.Optional(Type.String({ description: "可选：无 ticket 时指定嘉立创窗口 ID" })),
        module_id: Type.Optional(Type.String({ description: "模块 ID（留空时自动按主件反查 pcb-brief.yaml 或生成 mod_<ref>）" })),
        include_copper: Type.Optional(Type.Boolean({ description: "是否附带执行一次 M4b 只读补线统计，默认 false" })),
        human_notes: Type.Optional(Type.Array(Type.String(), { description: "附加给 Stage 4 的关键备注（如禁布/特殊回流要求）" })),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const result = (await postJson(
          "/api/eda/pcb/export-module-digest",
          {
            cwd: ctx.cwd,
            ticket: params.ticket,
            session: params.session,
            module_id: params.module_id,
            include_copper: params.include_copper ?? false,
            human_notes: params.human_notes,
          },
          35000,
          signal,
        )) as { ok?: boolean };
        return asTextResult(result, result?.ok === false);
      },
    });
  }

  if (AGENT_ROLE.startsWith("pcb_") || AGENT_ROLE === "audit" || AGENT_ROLE === "general") {
    pi.registerTool({
      name: "eda_pcb_constraints",
      label: "读写工程持久化 PCB 约束 (pcb-constraints.yaml)",
      description:
        "读写 `.eda-agent/pcb-constraints.yaml`，与 `/pcb-layout` 工作台双向实时同步：持久化人工锁定位号（locked_refs）、器件四边装配留空（assembly_clearances，edges_mm 为 [上,右,下,左] mm）、受保护关键出口（protected_exits）、优先近脚（priority_targets）与人工脚名覆写（pin_name_overrides）。",
      parameters: Type.Object({
        action: Type.Union([Type.Literal("read"), Type.Literal("upsert"), Type.Literal("remove")], {
          description: "操作类型：read 读取；upsert 合并写入；remove 删除指定条目",
        }),
        locked_refs: Type.Optional(
          Type.Union([
            Type.Array(
              Type.Object({
                ref: Type.String(),
                source: Type.Optional(Type.Union([Type.Literal("human"), Type.Literal("circuit"), Type.Literal("agent")])),
                reason: Type.Optional(Type.String()),
              }),
            ),
            Type.Array(Type.String()),
          ]),
        ),
        assembly_clearances: Type.Optional(
          Type.Union([
            Type.Array(
              Type.Object({
                ref: Type.String(),
                edges_mm: Type.Tuple([Type.Number(), Type.Number(), Type.Number(), Type.Number()]),
                source: Type.Optional(Type.Union([Type.Literal("human"), Type.Literal("circuit"), Type.Literal("agent")])),
                reason: Type.Optional(Type.String()),
              }),
            ),
            Type.Array(Type.String()),
          ]),
        ),
        protected_exits: Type.Optional(
          Type.Array(
            Type.Object({
              ref: Type.String(),
              pin: Type.String(),
              net: Type.String(),
              preferred_dir: Type.Optional(
                Type.Union([Type.Literal("left"), Type.Literal("right"), Type.Literal("top"), Type.Literal("bottom")]),
              ),
              source: Type.Optional(Type.Union([Type.Literal("human"), Type.Literal("circuit"), Type.Literal("agent")])),
              reason: Type.Optional(Type.String()),
            }),
          ),
        ),
        priority_targets: Type.Optional(
          Type.Union([
            Type.Array(
              Type.Object({
                ref: Type.String(),
                target_ic: Type.String(),
                target_pin: Type.Optional(Type.String()),
                source: Type.Optional(Type.Union([Type.Literal("human"), Type.Literal("circuit"), Type.Literal("agent")])),
                reason: Type.Optional(Type.String()),
              }),
            ),
            Type.Array(Type.String()),
          ]),
        ),
        pin_name_overrides: Type.Optional(
          Type.Array(
            Type.Object({
              ref: Type.String(),
              pin: Type.String(),
              name: Type.Optional(Type.String()),
              source: Type.Optional(Type.Union([Type.Literal("human"), Type.Literal("schematic"), Type.Literal("brief")])),
            }),
          ),
        ),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        if (params.action !== "read" && AGENT_ROLE !== "pcb_layout" && AGENT_ROLE !== "general") {
          return asTextResult({ ok: false, error: `角色 ${AGENT_ROLE} 仅允许只读查询 pcb-constraints.yaml` }, true);
        }
        const result = (await postJson(
          "/api/eda/pcb/constraints",
          {
            cwd: ctx.cwd,
            ...params,
          },
          15000,
          signal,
        )) as { ok?: boolean };
        return asTextResult(result, result?.ok === false);
      },
    });
  }

  // 8.6 Stage 2 & Stage 4 PCB Floorplan + Compressed-Digest Inter-Module Trunk Routing Tools
  if (
    AGENT_ROLE === "pcb_floorplan" ||
    AGENT_ROLE === "pcb_review" ||
    AGENT_ROLE === "general"
  ) {
    pi.registerTool({
      name: "eda_pcb_topology_matrix",
      label: "计算模块间耦合矩阵、电源树与宏观交叉热点（Stage 2）",
      description:
        "基于 `.eda-agent/pcb-brief.yaml`（并可选结合当前实板主件坐标），计算模块间加权飞线耦合矩阵（时钟/差分/模拟高权重）、电源树供需拓扑及当前板面跨模块大交叉热点，为整板分区规划提供确定性依据。",
      parameters: Type.Object({
        session: Type.Optional(Type.String({ description: "可选：多窗口时指定嘉立创会话 ID" })),
        include_pcb: Type.Optional(Type.Boolean({ description: "是否结合当前 PCB 主件实际位置统计现状交叉，默认 true" })),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const result = (await postJson(
          "/api/eda/pcb/topology-matrix",
          {
            cwd: ctx.cwd,
            session: params.session,
            include_pcb: params.include_pcb ?? true,
          },
          25000,
          signal,
        )) as { ok?: boolean };
        return asTextResult(result, result?.ok === false);
      },
    });

    pi.registerTool({
      name: "eda_pcb_load_module_digests",
      label: "打包加载 Stage 3 压缩模块边界摘要（Stage 4）",
      description:
        "一次性读取 `.eda-agent/pcb-modules/*.yaml` 的全部压缩模块交接摘要（仅含占区包络 occupied_bbox_mm 与外引出口坐标/方向/优先级，不含局部微调过程），自动检查尚未完工的模块缺口并生成跨模组端口配对清单。",
      parameters: Type.Object({}),
      async execute(_toolCallId, _params, signal, _onUpdate, ctx) {
        const result = (await postJson(
          "/api/eda/pcb/module-digests/load",
          { cwd: ctx.cwd },
          15000,
          signal,
        )) as { ok?: boolean };
        return asTextResult(result, result?.ok === false);
      },
    });
  }

  if (AGENT_ROLE === "pcb_floorplan" || AGENT_ROLE === "general") {
    pi.registerTool({
      name: "eda_pcb_floorplan_preview",
      label: "几何核验整板分区与主件宏观落位预览（Stage 2）",
      description:
        "按 PcbFloorplanSchema 校验拟定的整板规划方案：检查分区是否超板框/同层重叠、主件是否超边距或中心距过近，并量化对比规划前后的跨模块宏观交叉数与加权曼哈顿长度。纯只读预览，不写画布。",
      parameters: Type.Object({
        floorplan_yaml: Type.String({
          description: "符合 PcbFloorplanSchema (pcb-floorplan/v1) 的完整 YAML 文本",
        }),
        session: Type.Optional(Type.String({ description: "可选：结合实板板框与现状主件坐标做前后交叉对比" })),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const result = (await postJson(
          "/api/eda/pcb/floorplan/preview",
          {
            cwd: ctx.cwd,
            floorplan_yaml: params.floorplan_yaml,
            session: params.session,
          },
          25000,
          signal,
        )) as { ok?: boolean };
        return asTextResult(result, result?.ok === false);
      },
    });

    pi.registerTool({
      name: "eda_pcb_save_floorplan",
      label: "校验并落盘整板布局规划契约 (pcb-floorplan.yaml + .md)",
      description:
        "在几何核验无阻断冲突后，将整板电源树、模块分区、主件宏观坐标与跨区通信走廊落盘到 `.eda-agent/pcb-floorplan.yaml` 与 `.eda-agent/pcb-floorplan.md`，供 Stage 3 局部布局与 Stage 4 跨模组连线共同遵循。",
      parameters: Type.Object({
        floorplan_yaml: Type.String({
          description: "符合 PcbFloorplanSchema (pcb-floorplan/v1) 的完整 YAML 文本",
        }),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const result = (await postJson(
          "/api/eda/pcb/floorplan/save",
          {
            cwd: ctx.cwd,
            floorplan_yaml: params.floorplan_yaml,
          },
          20000,
          signal,
        )) as { ok?: boolean };
        return asTextResult(result, result?.ok === false);
      },
    });

    pi.registerTool({
      name: "eda_pcb_trunk_route_preview",
      label: "基于压缩模块摘要规划跨模组主干信号与电源干线（Stage 4 只读）",
      description:
        "仅消费 Stage 3 产出的压缩模块出口摘要与占区包络，按信号优先级（时钟/差分/模拟 > 电源干线 > 低速）绕开异模块占区规划跨模组主干走廊、自动分配换层过孔坐标并暴露受阻出口，同时落盘 `.eda-agent/pcb-trunk-summary.yaml` 供 Stage 5 终审。严格只读预览，绝不静默写铜。",
      parameters: Type.Object({
        save_summary: Type.Optional(
          Type.Boolean({ description: "是否同步写入 .eda-agent/pcb-trunk-summary.yaml，默认 true" }),
        ),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const result = (await postJson(
          "/api/eda/pcb/trunk-route/preview",
          {
            cwd: ctx.cwd,
            save_summary: params.save_summary ?? true,
          },
          25000,
          signal,
        )) as { ok?: boolean };
        return asTextResult(result, result?.ok === false);
      },
    });
  }

  // 8.7 Stage 5 PCB Final Review & Full-Board Audit Tool (pcb_review & general — strictly read-only + report output)
  if (AGENT_ROLE === "pcb_review" || AGENT_ROLE === "general") {
    pi.registerTool({
      name: "eda_pcb_full_audit",
      label: "执行全板 DRC/DFM、跨 SCH/PCB 与信号完整性终审体检（Stage 5）",
      description:
        "Stage 5 PCB 终审专用全板体检工具：交叉核验 `.eda-agent/pcb-brief.yaml`、`.eda-agent/pcb-floorplan.yaml`、全部 `.eda-agent/pcb-modules/*.yaml` 压缩摘要、`.eda-agent/pcb-trunk-summary.yaml`、`.eda-agent/pcb-constraints.yaml`、实板几何间距/装配留空/丝印压焊盘及可选嘉立创官方 PCB DRC，自动输出签收结论（pass / needs_fix）、结构化可回派整改队列并落盘 `.eda-agent/pcb-review-report.md`。",
      parameters: Type.Object({
        session: Type.Optional(Type.String({ description: "可选：多窗口时指定嘉立创会话 ID" })),
        include_pcb: Type.Optional(Type.Boolean({ description: "是否实时采集 PCB 几何做板边/间距/装配/丝印核查，默认 true" })),
        include_official_drc: Type.Optional(Type.Boolean({ description: "是否顺带调用嘉立创官方 PCB DRC，默认 true" })),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const result = (await postJson(
          "/api/eda/pcb/full-audit",
          {
            cwd: ctx.cwd,
            session: params.session,
            include_pcb: params.include_pcb ?? true,
            include_official_drc: params.include_official_drc ?? true,
          },
          45000,
          signal,
        )) as { ok?: boolean };
        return asTextResult(result, result?.ok === false);
      },
    });
  }

  // 8.8 V4 Top-Down Macro Floorplan Draft, Work-Order Reconcile, PCB Gate, Ticket Context & Passive Array Planner
  const pcbIdentitySchema = Type.Optional(
    Type.Object(
      {
        workspacePath: Type.Optional(Type.String({ description: "可选：工程工作区路径" })),
        projectUuid: Type.Optional(Type.String({ description: "可选：嘉立创工程 UUID" })),
        pcbUuid: Type.Optional(Type.String({ description: "可选：嘉立创 PCB 文档 UUID" })),
        boardRevision: Type.Optional(Type.String({ description: "可选：板级版本号（防跨版错写）" })),
      },
      { description: "可选：PCB 板级分区身份标识（省略时自动绑定当前工作区/打开的工程）" },
    ),
  );

  // 8.8A P1 Macro Floorplan Draft (pcb_floorplan & general)
  if (AGENT_ROLE === "pcb_floorplan" || AGENT_ROLE === "general") {
    pi.registerTool({
      name: "eda_pcb_floorplan_draft",
      label: "生成 V4 宏观布局先验草案与互斥工单 (Macro + Rust Legalize)",
      description:
        "P1 宏观布局专用工具：融合 `.eda-agent/pcb-brief.yaml`、`Macro` 神经全局低 HPWL 先验、真实封装总面积估算与纯安全 Rust `pcb_legalize` 合法化，自动生成整板分区草案与各模块互斥施工工单（`workOrders`: `refs[]` / `regionBox` / `boundaryPorts` / `subUnits[]`）；当 `lockable=true` 时服务端自动登记已核验工单摘要，可选 `lock=true` 一步锁单。",
      parameters: Type.Object({
        cwd: Type.Optional(Type.String({ description: "可选：工程根目录，默认当前工作区" })),
        session: Type.Optional(Type.String({ description: "可选：多窗口时指定嘉立创会话 ID" })),
        identity: pcbIdentitySchema,
        boardRevision: Type.Optional(Type.String({ description: "可选：板级版本号" })),
        moduleMap: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "可选：位号→模块 ID 显式覆盖映射" })),
        lockedRefs: Type.Optional(Type.Array(Type.String(), { description: "可选：保持不动的板边连接器/固定位号列表" })),
        densityFactor: Type.Optional(Type.Number({ description: "可选：模块面积膨胀系数（默认由服务端按模块类型自适应）" })),
        minModuleGapMm: Type.Optional(Type.Number({ description: "可选：模块保护盒最小安全间距 (mm)" })),
        edgeMarginMm: Type.Optional(Type.Number({ description: "可选：板边安全留空 (mm)" })),
        legalizeWithRust: Type.Optional(Type.Boolean({ description: "是否调用纯安全 Rust pcb_legalize 执行确定性几何合法化，默认 true" })),
        lock: Type.Optional(Type.Boolean({ description: "若草案 lockable=true 是否同步执行 PCB 门禁 lock_floorplan 锁单，默认 false" })),
        moduleSpecs: Type.Optional(Type.Record(Type.String(), Type.Any(), { description: "可选：模块级子类型/隔离域补充规格" })),
        layoutGuidelines: Type.Optional(Type.Array(Type.Any(), { description: "可选：挂载到工单的 layoutGuidelines 列表" })),
        partitionOptions: Type.Optional(Type.Record(Type.String(), Type.Any())),
        reconcileOptions: Type.Optional(Type.Record(Type.String(), Type.Any())),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const result = (await postJson(
          "/api/eda/pcb/floorplan/draft",
          {
            cwd: params.cwd ?? ctx.cwd,
            session: params.session,
            identity: params.identity,
            boardRevision: params.boardRevision,
            moduleMap: params.moduleMap,
            lockedRefs: params.lockedRefs,
            densityFactor: params.densityFactor,
            minModuleGapMm: params.minModuleGapMm,
            edgeMarginMm: params.edgeMarginMm,
            legalizeWithRust: params.legalizeWithRust,
            lock: params.lock,
            moduleSpecs: params.moduleSpecs,
            layoutGuidelines: params.layoutGuidelines,
            partitionOptions: params.partitionOptions,
            reconcileOptions: params.reconcileOptions,
          },
          45000,
          signal,
        )) as { ok?: boolean };
        return asTextResult(result, result?.ok === false);
      },
    });
  }

  // 8.8B Deterministic Brief/PCB & Work-Order Partition Reconcile (audit, pcb_handoff, pcb_floorplan & general)
  if (
    AGENT_ROLE === "audit" ||
    AGENT_ROLE === "pcb_handoff" ||
    AGENT_ROLE === "pcb_floorplan" ||
    AGENT_ROLE === "general"
  ) {
    pi.registerTool({
      name: "eda_pcb_workorder_reconcile",
      label: "1 秒确定性位号/网表与互斥工单分区对账",
      description:
        "纯代码确定性对账引擎：支持 (1) `briefModules` + `pcbParts` 核对 SCH 交接档案与 PCB 实板位号/封装/DNP 漂移；(2) `workOrders` + `boardRefs` + `boardOutline` 核验各模块互斥工单 100% 无漏件、零重叠、无越界。当 `workOrders` 核验通过且附带板级身份时，服务端自动登记权威 `verifiedWorkOrdersHash` 供 `eda_pcb_gate(lock_floorplan)` 锁单。",
      parameters: Type.Object({
        cwd: Type.Optional(Type.String({ description: "可选：工程根目录，默认当前工作区" })),
        identity: pcbIdentitySchema,
        boardRevision: Type.Optional(Type.String({ description: "可选：板级版本号" })),
        briefModules: Type.Optional(Type.Array(Type.Any(), { description: "可选：pcb-brief.yaml 中的模块清单" })),
        pcbParts: Type.Optional(Type.Array(Type.Any(), { description: "可选：实板 PCB 器件清单" })),
        pcbNets: Type.Optional(Type.Array(Type.Any(), { description: "可选：实板 PCB 网络清单" })),
        workOrders: Type.Optional(Type.Array(Type.Any(), { description: "可选：待核验互斥局部施工工单数组 ModuleWorkOrder[]" })),
        boardRefs: Type.Optional(Type.Array(Type.Any(), { description: "可选：整板实有器件位号基线数组" })),
        boardOutline: Type.Optional(Type.Any({ description: "可选：板框边界（{ minXMm, minYMm, maxXMm, maxYMm } 或 { x, y, w, h }）" })),
        reconcileOptions: Type.Optional(Type.Record(Type.String(), Type.Any())),
        partitionOptions: Type.Optional(Type.Record(Type.String(), Type.Any())),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const result = (await postJson(
          "/api/eda/pcb/workorder/reconcile",
          {
            cwd: params.cwd ?? ctx.cwd,
            identity: params.identity,
            boardRevision: params.boardRevision,
            briefModules: params.briefModules,
            pcbParts: params.pcbParts,
            pcbNets: params.pcbNets,
            workOrders: params.workOrders,
            boardRefs: params.boardRefs,
            boardOutline: params.boardOutline,
            reconcileOptions: params.reconcileOptions,
            partitionOptions: params.partitionOptions,
          },
          25000,
          signal,
        )) as { ok?: boolean };
        return asTextResult(result, result?.ok === false);
      },
    });
  }

  // 8.8C PCB Gate State Machine Controller (orchestrator, audit, pcb_* & general; NEVER exposes internal record_verified_workorders)
  if (
    AGENT_ROLE === "orchestrator" ||
    AGENT_ROLE === "audit" ||
    AGENT_ROLE === "pcb_handoff" ||
    AGENT_ROLE === "pcb_floorplan" ||
    AGENT_ROLE === "pcb_layout" ||
    AGENT_ROLE === "pcb_review" ||
    AGENT_ROLE === "general"
  ) {
    pi.registerTool({
      name: "eda_pcb_gate",
      label: "查询与推进 V4 PCB 阶段门禁与互斥工单状态机",
      description:
        "查询或推进 PCB V4 四阶段门禁状态机（S4 交接就绪 mark_brief_ready → P1 宏观开局 start_floorplan / 锁工单 lock_floorplan → P2 异区并发派工 dispatch_local / 提交封盒摘要 submit_module_digest / 结单 complete_local / 失败上报 fail_local → P3 干线 start_trunk / complete_trunk → P4 终审 start_review / submit_review / 人工勾选回派 confirm_redispatch）。`pcb_layout` 角色省略 moduleId/dispatchEpoch 时自动使用进程绑定工单。",
      parameters: Type.Object({
        action: Type.Optional(
          Type.Union(
            [
              Type.Literal("status"),
              Type.Literal("sync_board_revision"),
              Type.Literal("mark_brief_ready"),
              Type.Literal("start_floorplan"),
              Type.Literal("lock_floorplan"),
              Type.Literal("dispatch_local"),
              Type.Literal("complete_local"),
              Type.Literal("submit_module_digest"),
              Type.Literal("fail_local"),
              Type.Literal("start_trunk"),
              Type.Literal("complete_trunk"),
              Type.Literal("start_review"),
              Type.Literal("submit_review"),
              Type.Literal("complete_review"),
              Type.Literal("confirm_redispatch"),
            ],
            {
              description: "门禁动作；省略或传 'status' 仅只读查询当前阶段、门禁快照与可并行工单状态",
            },
          ),
        ),
        cwd: Type.Optional(Type.String({ description: "可选：工程根目录，默认当前工作区" })),
        identity: pcbIdentitySchema,
        boardRevision: Type.Optional(Type.String({ description: "可选：板级版本号（sync_board_revision 时为目标版本）" })),
        moduleId: Type.Optional(
          Type.String({ description: "局部工单动作目标模块 ID（pcb_layout 绑定会话省略时自动注入 BOUND_MODULE_ID）" }),
        ),
        dispatchEpoch: Type.Optional(
          Type.Number({ description: "派发轮次正整数（pcb_layout 绑定会话省略时自动注入 BOUND_DISPATCH_EPOCH）" }),
        ),
        workOrders: Type.Optional(Type.Array(Type.Any(), { description: "lock_floorplan 时提交的已核验互斥工单数组" })),
        reconcileBaseline: Type.Optional(Type.Record(Type.String(), Type.Any(), { description: "lock_floorplan 可选对账基线" })),
        payload: Type.Optional(
          Type.Record(Type.String(), Type.Any(), {
            description: "各阶段动作载荷（如 briefPath/briefHash、digestPath、trunkSummaryPath、verdict、dispatchQueue 等）",
          }),
        ),
        drcReport: Type.Optional(
          Type.Record(Type.String(), Type.Any(), {
            description: "submit_review 时附带的同版嘉立创官方 PCB DRC 报告对象",
          }),
        ),
        approvedDispatchIds: Type.Optional(
          Type.Array(Type.String(), { description: "confirm_redispatch 时经用户勾选确认的回派队列 ID 列表" }),
        ),
        reason: Type.Optional(Type.String({ description: "fail_local 时的失败/阻塞原因说明" })),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const effectiveModuleId =
          params.moduleId?.trim() ||
          (AGENT_ROLE === "pcb_layout" && BOUND_MODULE_ID ? BOUND_MODULE_ID : undefined);
        const payloadObj =
          params.payload && typeof params.payload === "object" && !Array.isArray(params.payload)
            ? { ...(params.payload as Record<string, unknown>) }
            : undefined;
        const effectiveDispatchEpoch =
          params.dispatchEpoch ??
          (payloadObj && typeof payloadObj.dispatchEpoch === "number" ? payloadObj.dispatchEpoch : undefined) ??
          (AGENT_ROLE === "pcb_layout" && BOUND_DISPATCH_EPOCH !== undefined ? BOUND_DISPATCH_EPOCH : undefined);

        if (payloadObj && params.drcReport && payloadObj.drcReport === undefined) {
          payloadObj.drcReport = params.drcReport;
        }
        const effectiveAction = params.action && params.action !== "status" ? params.action : undefined;
        if (String(effectiveAction ?? "") === "record_verified_workorders") {
          return asTextResult(
            { ok: false, code: "forbidden_internal_action", error: "禁止从公开工具调用内部动作 record_verified_workorders" },
            true,
          );
        }
        const body: Record<string, unknown> = {
          cwd: params.cwd ?? ctx.cwd,
          ...(params.identity ? { identity: params.identity } : {}),
          ...(params.boardRevision ? { boardRevision: params.boardRevision } : {}),
          ...(effectiveAction ? { action: effectiveAction } : {}),
          ...(effectiveModuleId ? { moduleId: effectiveModuleId } : {}),
          ...(effectiveDispatchEpoch !== undefined && (!payloadObj || payloadObj.dispatchEpoch === undefined)
            ? { dispatchEpoch: effectiveDispatchEpoch }
            : {}),
          ...(Array.isArray(params.workOrders) ? { workOrders: params.workOrders } : {}),
          ...(params.reconcileBaseline ? { reconcileBaseline: params.reconcileBaseline } : {}),
          ...(payloadObj ? { payload: payloadObj } : {}),
          ...(params.drcReport ? { drcReport: params.drcReport } : {}),
          ...(Array.isArray(params.approvedDispatchIds) ? { approvedDispatchIds: params.approvedDispatchIds } : {}),
          ...(params.reason ? { reason: params.reason } : {}),
        };
        const result = (await postJson("/api/eda/pcb/gate/status", body, 20000, signal)) as {
          ok?: boolean;
          parent_callback_scheduled?: boolean;
          snapshot?: {
            phase?: string;
            modules?: Array<Record<string, unknown>>;
            dispatchQueue?: Array<Record<string, unknown>>;
            pendingDispatchQueue?: Array<Record<string, unknown>>;
          };
          actionResult?: {
            ok?: boolean;
            blockedModules?: string[];
            dispatchQueue?: Array<Record<string, unknown>>;
            reason?: string;
            summary?: string;
          };
          [k: string]: unknown;
        };

        const PCB_MILESTONE_GATE_ACTIONS = new Set([
          "mark_brief_ready",
          "lock_floorplan",
          "complete_local",
          "fail_local",
          "complete_trunk",
          "submit_review",
          "complete_review",
        ]);
        const isRelayRole =
          AGENT_ROLE === "audit" ||
          AGENT_ROLE === "pcb_handoff" ||
          AGENT_ROLE === "pcb_floorplan" ||
          AGENT_ROLE === "pcb_layout" ||
          AGENT_ROLE === "pcb_review";

        if (
          result?.ok === true &&
          result.actionResult?.ok !== false &&
          effectiveAction &&
          PCB_MILESTONE_GATE_ACTIONS.has(effectiveAction) &&
          isRelayRole &&
          CURRENT_SESSION_ID
        ) {
          try {
            const snap = result.snapshot;
            const rawModules = Array.isArray(snap?.modules) ? snap!.modules : [];
            const pendingModules = rawModules
              .filter((m) => m && typeof m === "object" && typeof m.moduleId === "string")
              .map((m) => ({
                moduleId: String(m.moduleId),
                status: typeof m.status === "string" ? m.status : undefined,
                dispatchEpoch:
                  typeof m.dispatchEpoch === "number" && m.dispatchEpoch > 0 ? m.dispatchEpoch : undefined,
                archetype:
                  typeof m.archetype === "string"
                    ? m.archetype
                    : typeof m.subType === "string"
                      ? m.subType
                      : undefined,
              }));
            const rawQueue = Array.isArray(snap?.pendingDispatchQueue)
              ? snap!.pendingDispatchQueue
              : Array.isArray(snap?.dispatchQueue)
                ? snap!.dispatchQueue
                : Array.isArray(result.actionResult?.dispatchQueue)
                  ? result.actionResult!.dispatchQueue!
                  : [];
            const dispatchQueue = rawQueue
              .filter((q) => q && typeof q === "object")
              .map((q) => ({
                id: typeof q.id === "string" ? q.id : undefined,
                targetStage:
                  typeof q.targetStage === "string"
                    ? q.targetStage
                    : typeof q.target_stage === "string"
                      ? q.target_stage
                      : undefined,
                moduleId:
                  typeof q.moduleId === "string"
                    ? q.moduleId
                    : typeof q.module_id === "string"
                      ? q.module_id
                      : undefined,
                reason: typeof q.reason === "string" ? q.reason : undefined,
              }));
            const blockedModules = Array.isArray(result.actionResult?.blockedModules)
              ? result.actionResult!.blockedModules.filter((x): x is string => typeof x === "string")
              : undefined;

            const cb = (await postPinionJson(
              "/api/eda/subsession",
              {
                action: "notify_parent",
                session_id: CURRENT_SESSION_ID,
                cwd: params.cwd ?? ctx.cwd,
                task_id: effectiveModuleId || `pcb-${effectiveAction}`,
                role: AGENT_ROLE,
                gate_action: effectiveAction,
                gate_phase: typeof snap?.phase === "string" ? snap.phase : undefined,
                module_id: effectiveModuleId,
                dispatch_epoch: effectiveDispatchEpoch,
                verdict:
                  (payloadObj && typeof payloadObj.verdict === "string" ? payloadObj.verdict : undefined) ??
                  (snap?.phase === "passed" ? "pass" : undefined),
                pending_modules: pendingModules.length > 0 ? pendingModules : undefined,
                blocked_modules: blockedModules && blockedModules.length > 0 ? blockedModules : undefined,
                dispatch_queue: dispatchQueue.length > 0 ? dispatchQueue : undefined,
                summary:
                  params.reason?.trim() ||
                  (typeof result.actionResult?.summary === "string" ? result.actionResult.summary : undefined) ||
                  `PCB 阶段动作 ${effectiveAction} 完成（phase=${snap?.phase ?? "unknown"}）`,
              },
              5000,
              signal,
            )) as { ok?: boolean; notified?: boolean };
            if (cb?.notified) {
              result.parent_callback_scheduled = true;
            }
          } catch {
            // Non-fatal: PCB gate transition is already committed on daemon
          }
        }

        return asTextResult(result, result?.ok === false);
      },
    });
  }

  // 8.8D P2 Bound Work-Order & Ticket Context Inspector (pcb_layout & general)
  if (AGENT_ROLE === "pcb_layout" || AGENT_ROLE === "general") {
    pi.registerTool({
      name: "eda_pcb_ticket_context",
      label: "读取当前 P2 绑定工单疆界与预览票据上下文",
      description:
        "P2 局部调优开工首选工具：核验本会话绑定的互斥模块工单（`moduleId`、`dispatchEpoch`、`refs[]` 白名单、`dnpRefs[]`、`regionBox` 物理疆界、`boundaryPorts` 进出口边、`subUnits[]` 子工种及 `layoutGuidelines`），并可选查询/续期当前工作台 live `ticket` 上下文。",
      parameters: Type.Object({
        cwd: Type.Optional(Type.String({ description: "可选：工程根目录，默认当前工作区" })),
        ticket: Type.Optional(Type.String({ description: "可选：工作台或 eda_pcb_inspect_selection 返回的 live ticket" })),
        renew: Type.Optional(Type.Boolean({ description: "是否顺带续期该 ticket，默认 false" })),
        moduleId: Type.Optional(
          Type.String({ description: "可选：目标模块 ID（绑定工单会话默认自动使用 BOUND_MODULE_ID）" }),
        ),
        dispatchEpoch: Type.Optional(
          Type.Number({ description: "可选：派发轮次（绑定工单会话默认自动使用 BOUND_DISPATCH_EPOCH）" }),
        ),
        identity: pcbIdentitySchema,
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const effectiveCwd = params.cwd ?? ctx.cwd;
        const effectiveModuleId = params.moduleId?.trim() || (BOUND_MODULE_ID || undefined);
        const effectiveDispatchEpoch = params.dispatchEpoch ?? BOUND_DISPATCH_EPOCH;

        const postRes = (await postJson(
          "/api/eda/pcb/ticket-context",
          {
            cwd: effectiveCwd,
            ...(params.ticket?.trim() ? { ticket: params.ticket.trim() } : {}),
            ...(params.renew !== undefined ? { renew: params.renew } : {}),
            ...(effectiveModuleId ? { moduleId: effectiveModuleId } : {}),
            ...(effectiveDispatchEpoch !== undefined ? { dispatchEpoch: effectiveDispatchEpoch } : {}),
            ...(params.identity ? { identity: params.identity } : {}),
          },
          15000,
          signal,
        )) as Record<string, unknown> | null;

        // If daemon supports POST /api/eda/pcb/ticket-context, return directly.
        if (postRes && postRes.status !== 404 && postRes.status !== 405) {
          return asTextResult(postRes, postRes.ok === false);
        }

        // Graceful fallback when daemon currently exposes GET /api/eda/pcb/ticket-context + POST /api/eda/pcb/gate/status.
        let ticketInfo: Record<string, unknown> | null = null;
        if (params.ticket?.trim()) {
          const qs = new URLSearchParams({ ticket: params.ticket.trim() });
          if (params.renew) qs.set("renew", "1");
          const getRes = (await getJson(`/api/eda/pcb/ticket-context?${qs.toString()}`, 15000, signal)) as
            | Record<string, unknown>
            | null;
          if (getRes && typeof getRes === "object") {
            ticketInfo = getRes;
          }
        }

        const gateRes = (await postJson(
          "/api/eda/pcb/gate/status",
          {
            cwd: effectiveCwd,
            ...(params.identity ? { identity: params.identity } : {}),
          },
          15000,
          signal,
        )) as {
          ok?: boolean;
          partitionKey?: string;
          snapshot?: { phase?: string; modules?: Array<Record<string, unknown>> };
        } | null;

        const modules = Array.isArray(gateRes?.snapshot?.modules) ? gateRes!.snapshot!.modules : [];
        const matchedModule = effectiveModuleId
          ? modules.find((m) => {
              const ord = (m.order ?? m) as Record<string, unknown>;
              return String(ord.moduleId ?? m.moduleId ?? "") === effectiveModuleId;
            })
          : undefined;

        const combined = {
          ok: Boolean(ticketInfo?.ok !== false && (matchedModule || ticketInfo || gateRes?.ok)),
          moduleId: effectiveModuleId ?? null,
          dispatchEpoch: effectiveDispatchEpoch ?? null,
          phase: gateRes?.snapshot?.phase ?? null,
          partitionKey: gateRes?.partitionKey ?? null,
          ...(matchedModule ? { workOrder: matchedModule.order ?? matchedModule, moduleState: matchedModule } : {}),
          ...(ticketInfo ? { ticketContext: ticketInfo } : {}),
          ...(!matchedModule && modules.length > 0
            ? { availableModuleIds: modules.map((m) => String(((m.order ?? m) as Record<string, unknown>).moduleId ?? "")) }
            : {}),
        };
        return asTextResult(combined, combined.ok === false);
      },
    });

    // 8.8E P2-2B Deterministic Passive Array & Multi-Channel Flow Placer (pcb_layout & general)
    pi.registerTool({
      name: "eda_pcb_passive_array_plan",
      label: "2B 无源链与多通道对称阵列确定性流向排布器",
      description:
        "P2-2B 子工种专用确定性排布工具（`passive_array` / `hybrid_bank` 滤波与阵列单元）：沿工单 `boundaryPorts` 预设流向拉直通道实现天生 0 交叉、自动分离大磁环与 SMD 翼区、强制相邻磁环 90° 正交防互感（>=3.0mm 间距）、自动识别并脱敏 DNP 兼容件，并规整开关脊柱两侧的供电小口袋。严格在工单 `regionBox` 内求解，只读预览不直接写板。",
      parameters: Type.Object({
        cwd: Type.Optional(Type.String({ description: "可选：工程根目录，默认当前工作区" })),
        identity: pcbIdentitySchema,
        moduleId: Type.Optional(
          Type.String({ description: "可选：目标模块 ID（绑定工单会话默认自动使用 BOUND_MODULE_ID）" }),
        ),
        dispatchEpoch: Type.Optional(
          Type.Number({ description: "可选：派发轮次（绑定工单会话默认自动使用 BOUND_DISPATCH_EPOCH）" }),
        ),
        workOrder: Type.Record(Type.String(), Type.Any(), {
          description: "必填：互斥模块施工工单 ModuleWorkOrder（含 moduleId, archetype, refs, dnpRefs, regionBox, boundaryPorts, subUnits）",
        }),
        subUnit: Type.Optional(Type.Record(Type.String(), Type.Any(), { description: "可选：聚焦求解的单个 sub_unit 规格" })),
        parts: Type.Optional(
          Type.Array(Type.Any(), {
            description: "待排布器件几何与引脚数组 PlacerPart[]（含 ref, widthMm, heightMm, pins[], dnp?, isToroid?, role?）",
          }),
        ),
        components: Type.Optional(
          Type.Array(Type.Any(), {
            description: "parts 的兼容别名（传入 components 时自动映射为服务端 parts 参数）",
          }),
        ),
        nets: Type.Optional(
          Type.Array(Type.Any(), {
            description: "可选：局部网络拓扑数组 PlacerNet[]（{ name, pins?: [{ ref, pin }] }）",
          }),
        ),
        dnpRefs: Type.Optional(Type.Array(Type.String(), { description: "可选：额外标记为 DNP 脱敏的位号列表" })),
        options: Type.Optional(
          Type.Record(Type.String(), Type.Any(), {
            description: "可选排布参数：dnpPolicy ('exclude'|'keep_compatible_pad'), gridMm, minClearanceMm, minToroidClearanceMm, edgeMarginMm, spineLaneGapMm",
          }),
        ),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const effectiveModuleId = params.moduleId?.trim() || (BOUND_MODULE_ID || undefined);
        const effectiveDispatchEpoch = params.dispatchEpoch ?? BOUND_DISPATCH_EPOCH;
        const resolvedParts = Array.isArray(params.parts)
          ? params.parts
          : Array.isArray(params.components)
            ? params.components
            : undefined;
        if (!resolvedParts) {
          return asTextResult({ ok: false, error: "缺少必填参数 parts（或别名 components）" }, true);
        }
        const workOrderPayload: Record<string, unknown> = { ...(params.workOrder as Record<string, unknown>) };
        if (effectiveModuleId && !workOrderPayload.moduleId) {
          workOrderPayload.moduleId = effectiveModuleId;
        }
        if (Array.isArray(params.dnpRefs) && params.dnpRefs.length > 0 && !Array.isArray(workOrderPayload.dnpRefs)) {
          workOrderPayload.dnpRefs = params.dnpRefs;
        }
        const result = (await postJson(
          "/api/eda/pcb/passive-array/plan",
          {
            cwd: params.cwd ?? ctx.cwd,
            ...(params.identity ? { identity: params.identity } : {}),
            ...(effectiveModuleId ? { moduleId: effectiveModuleId } : {}),
            ...(effectiveDispatchEpoch !== undefined ? { dispatchEpoch: effectiveDispatchEpoch } : {}),
            ...(params.subUnit ? { subUnit: params.subUnit } : {}),
            workOrder: workOrderPayload,
            parts: resolvedParts,
            nets: Array.isArray(params.nets) ? params.nets : [],
            ...(params.options ? { options: params.options } : {}),
          },
          30000,
          signal,
        )) as { ok?: boolean };
        return asTextResult(result, result?.ok === false);
      },
    });
  }

  // Dynamically sync optional vision / OCR tools against tools-config.json before each turn
  // so disabled tools are completely hidden from the model and toggling in Settings takes effect live.
  pi.on("before_agent_start", () => {
    const flags = readToolsEnabledState();
    const current = pi.getActiveTools();
    let next = current;

    const hasVision = next.includes("eda_analyze_image");
    if (!flags.visionEnabled && hasVision) {
      next = next.filter((name) => name !== "eda_analyze_image");
    } else if (flags.visionEnabled && !hasVision) {
      next = [...next, "eda_analyze_image"];
    }

    if (AGENT_ROLE === "selection" || AGENT_ROLE === "general") {
      const hasOcr = next.includes("ocr_datasheet_pages");
      if (!flags.ocrEnabled && hasOcr) {
        next = next.filter((name) => name !== "ocr_datasheet_pages");
      } else if (flags.ocrEnabled && !hasOcr) {
        next = [...next, "ocr_datasheet_pages"];
      }
    }

    if (
      AGENT_ROLE === "selection" ||
      AGENT_ROLE === "orchestrator" ||
      AGENT_ROLE === "audit" ||
      AGENT_ROLE === "pcb_handoff" ||
      AGENT_ROLE === "general"
    ) {
      const hasMemory = next.includes("search_parts_memory");
      if (!flags.memoryEnabled && hasMemory) {
        next = next.filter((name) => name !== "search_parts_memory");
      } else if (flags.memoryEnabled && !hasMemory) {
        next = [...next, "search_parts_memory"];
      }
    }

    if (next !== current) {
      pi.setActiveTools(next);
    }
  });
}
