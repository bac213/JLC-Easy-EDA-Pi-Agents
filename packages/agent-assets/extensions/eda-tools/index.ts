import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerCotGuard, resolvePiHomeDir } from "./cotGuard";
import { registerSchScript } from "./schScriptAgent";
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
const BOUND_TARGET_PAGE_UUID = (process.env.EDA_TARGET_PAGE_UUID || "").trim();
const BOUND_MODULE_ID = (process.env.EDA_MODULE_ID || "").trim();
const LEGACY_PCB_GATES = process.env.EDA_PCB_LEGACY_GATES === "1";
const RAW_DISPATCH_EPOCH = Number(process.env.EDA_DISPATCH_EPOCH);
const BOUND_DISPATCH_EPOCH =
  Number.isInteger(RAW_DISPATCH_EPOCH) && RAW_DISPATCH_EPOCH > 0 ? RAW_DISPATCH_EPOCH : undefined;
const ownedScriptPages = new Set<string>(
  [BOUND_TARGET_PAGE, BOUND_TARGET_PAGE_UUID]
    .filter(Boolean)
    .map((v) => v.toLowerCase()),
);
const hydratedOwnedPageDirs = new Set<string>();
const DEFAULT_BLANK_PAGE_RE = /^(p\d+|page\s*\d+|schematic\s*page\s*\d+|原理图页\s*\d+)$/i;
const LESSON_VERIFIER_ROLES = new Set<string>(["audit", "pcb_review", "orchestrator"]);

function ownedPagesFilePath(cwd: string | undefined): string | null {
  const dir = (cwd ?? "").trim();
  if (!dir || !CURRENT_SESSION_ID || AGENT_ROLE !== "script") return null;
  const safeId = CURRENT_SESSION_ID.replace(/[^a-zA-Z0-9._-]+/g, "_");
  return path.join(dir, ".eda-agent", "sessions", `${safeId}.owned-pages.json`);
}

function hydrateOwnedScriptPages(cwd: string | undefined): void {
  const fp = ownedPagesFilePath(cwd);
  if (!fp || hydratedOwnedPageDirs.has(fp)) return;
  hydratedOwnedPageDirs.add(fp);
  try {
    if (!fs.existsSync(fp)) return;
    const raw = JSON.parse(fs.readFileSync(fp, "utf8")) as unknown;
    if (Array.isArray(raw)) {
      for (const entry of raw) {
        if (typeof entry === "string" && entry.trim()) {
          ownedScriptPages.add(entry.trim().toLowerCase());
        }
      }
    }
  } catch {
    // non-fatal
  }
}

function persistOwnedScriptPages(cwd: string | undefined): void {
  const fp = ownedPagesFilePath(cwd);
  if (!fp) return;
  try {
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.writeFileSync(fp, JSON.stringify([...ownedScriptPages].sort()), "utf8");
  } catch {
    // non-fatal
  }
}

const CANONICAL_STAGE_BY_ROLE: Record<string, string> = {
  orchestrator: "S1",
  selection: "S2",
  library: "S2.5",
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
  cwd?: string,
): { ok: true; page?: string } | { ok: false; error: string } {
  const req = (requested ?? "").trim();
  if (AGENT_ROLE !== "script" || !BOUND_TARGET_PAGE) {
    return { ok: true, page: req || undefined };
  }
  hydrateOwnedScriptPages(cwd);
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

// pi-schema validates an `anyOf` of `const` literals but reports only the first branch
// (`expected "="`), which reads as if the field accepted just that one value and can push the
// model into "fixing" a valid operator into a different one. A plain `enum` reports the whole
// allowed set (`expected one of [...]`) and stays compatible with providers that reject
// `anyOf`/`const`.
function stringEnum<T extends readonly string[]>(values: T, description: string) {
  return Type.Unsafe<T[number]>({ type: "string", enum: [...values], description });
}

function asTextResult(data: unknown, isError = false) {
  const text = compactJson(data);
  return {
    content: [{ type: "text" as const, text }],
    details: typeof data === "object" && data !== null ? data : { text },
    ...(isError ? { isError: true } : {}),
  };
}

// Built-in `read` decodes file bytes as text, so a PDF datasheet comes back as a `%PDF-1.x` header
// followed by control-character garbage that pollutes the context window. Detect the magic header,
// tolerating a short leading prefix (line numbers / BOM) that `read` may prepend.
const PDF_MAGIC_LOOKAHEAD_CHARS = 128;

function looksLikePdfBinaryText(text: string): boolean {
  const idx = text.indexOf("%PDF-");
  return idx >= 0 && idx <= PDF_MAGIC_LOOKAHEAD_CHARS;
}

function buildPdfReadRedirectText(filePath: string | null): string {
  return [
    "[已拦截] 内置 read 读到 PDF 二进制（%PDF- 文件头），原文是乱码控制字符，已整块丢弃以免污染上下文。",
    filePath ? `被读取的文件：${filePath}` : null,
    "数据手册必须按页精读，正确路径：",
    "1) 尚未下载：调 fetch_datasheet(lcsc_id=... | mpn=... | pdf_url=...) 把官方 PDF 下到 .eda-agent/datasheets/，取回 local_path / key_sections / outline 页码；",
    '2) 已下载：调 mcp__pdf_reader__read(source="<local_path>", pages="1-3") 先读目录，再按页码定向读参数表（需跨页找关键词时用 mcp__pdf_reader__search）；',
    '3) 纯文本认不出引脚图/内部框图：调 mcp__pdf_reader__inspect(operation="render_page", sources=[{ path: "<local_path>", pages: [页码] }], include_image=true)，单模块总截图 ≤2~3 张；',
    "4) 扫描版 PDF：仅在 ocr_datasheet_pages 可用时按页 OCR。",
    "若当前角色未启用 mcp__pdf_reader__*（仅 S2 选型 / S2.5 建库角色可用），请把该手册交由 S2/S2.5 子会话处理。",
    "严禁再用内置 read 读取任何 .pdf 文件。",
  ]
    .filter((line): line is string => typeof line === "string")
    .join("\n");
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
  const script = AGENT_ROLE === "script"
    ? registerSchScript(
        pi,
        postJson,
        BOUND_TARGET_PAGE,
        BOUND_TARGET_PAGE_UUID,
        process.env.EDA_TASK_ID?.trim() ?? "",
        { managedByCotGuard: true },
      )
    : undefined;

  // Register custom CoT tail-anchor engine, 32k token circuit breaker, aborted tail-fragment
  // folding, and Prefill lazy probe before tool_result offloading & image pruning so it observes
  // full raw tool telemetry and chains cleanly after `scriptPayload` on `before_provider_request`.
  const rawSchThinkTimeout = process.env.EDA_SCH_THINK_TIMEOUT_MS?.trim();
  const parsedSchThinkTimeout = rawSchThinkTimeout ? Number(rawSchThinkTimeout) : undefined;
  registerCotGuard(pi, {
    role: AGENT_ROLE,
    taskId: process.env.EDA_TASK_ID?.trim() || BOUND_MODULE_ID || BOUND_TARGET_PAGE || undefined,
    moduleId: BOUND_MODULE_ID || undefined,
    pageName: BOUND_TARGET_PAGE || undefined,
    piHomeDir: resolvePiHomeDir() ?? undefined,
    hardTimeoutOverrideMs:
      AGENT_ROLE === "script" &&
      parsedSchThinkTimeout !== undefined &&
      Number.isFinite(parsedSchThinkTimeout) &&
      parsedSchThinkTimeout > 0
        ? parsedSchThinkTimeout
        : undefined,
    getScriptTelemetry: () => script?.getActiveTelemetry(),
  });
  const schematicWrite = (page: string | undefined, cwd: string, signal?: AbortSignal, changesDrawing = true) =>
    (url: string, data: Record<string, unknown>, timeout: number) =>
      script && changesDrawing
        ? script.mutate(url, data, timeout, { page, cwd, signal })
        : postJson(url, data, timeout, signal);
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

    // 0.4 PDF guard (runs before any offloading): built-in `read` on a .pdf datasheet returns binary
    // decoded as text. Replace the whole result with an actionable redirect and flag it as an error.
    if (event.toolName === "read") {
      const hasPdfBinary = blocks.some(
        (b) => b?.type === "text" && typeof b.text === "string" && looksLikePdfBinaryText(b.text),
      );
      if (hasPdfBinary) {
        const input = (event as { input?: unknown }).input as Record<string, unknown> | undefined;
        const rawPath =
          typeof input?.path === "string"
            ? input.path
            : typeof input?.file_path === "string"
              ? input.file_path
              : null;
        return {
          content: [{ type: "text" as const, text: buildPdfReadRedirectText(rawPath) }],
          isError: true,
        };
      }
    }

    // Keep the per-block continuation visible even on a large wiring receipt.
    if (script && event.toolName === "eda_sch_connect" && (event.details as { block?: unknown })?.block) return;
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
      "按需诊断查询当前 Agent 进程的身份绑定与运行时健康（Rust 核心、神经权重、RAG 在线情况）；权限由服务端自动校验，正常开工无需首轮调用。",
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
          optionalTools: readToolsEnabledState(),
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
      const result = (await postJson("/api/eda/inspect/overview", {}, 90000, signal)) as { ok?: boolean };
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
        90000,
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
        90000,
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
      AGENT_ROLE === "script"
        ? "查询当前原理图页上【已放置】器件的精确引脚编号、引脚名、画布绝对坐标 (x, y) 及所属网络名。原理图连线施工或核对已摆器件引脚坐标时使用（查未放置库器件的符号引脚请用 eda_sch_place(preview_only=true)）。"
        : AGENT_ROLE === "selection" || AGENT_ROLE === "orchestrator" || AGENT_ROLE === "general"
          ? "查询当前原理图页上【已放置】器件的精确引脚编号、引脚名、画布绝对坐标 (x, y) 及所属网络名（查未放置库器件的符号引脚请用 search_parts(lcsc_ids=[...], inspect_eda_lib=true)）。"
          : "查询当前原理图页上【已放置】器件的精确引脚编号、引脚名、画布绝对坐标 (x, y) 及所属网络名。审图核对或 PCB 逆向梳理已摆器件引脚坐标时使用。",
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
        90000,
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
      "执行嘉立创 EDA 原理图 DRC 电气规则检查，直接明确返回「通过」或「不通过」及每一条错误/警告的规则名、所在原理图页名与器件/网络名（避免底层 sch_Drc.check 返回布尔值产生歧义）。支持传 target_page（script 子会话默认自动绑定专属页），返回 target_page_passed / target_page_errors 与 other_pages_error_count，避免其他规划页尚未施工时被他页错误干扰。",
    parameters: Type.Object({
      strict: Type.Optional(
        Type.Boolean({ description: "是否启用严格模式（警告也视为不通过），默认 false" }),
      ),
      target_page: Type.Optional(
        Type.String({
          description: "可选：重点核对的原理图页名或 UUID（script 子会话省略时默认自动聚焦当前绑定图页）",
        }),
      ),
      refresh: Type.Optional(
        Type.Boolean({
          description: "是否在执行 DRC 前先清空服务端网表缓存并按最新实时网表校验疑似过期 $1Nxx 自动网名，默认 false",
        }),
      ),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const bound = resolveBoundPage(params.target_page, false, ctx.cwd);
      const effectiveTargetPage = bound.ok ? bound.page : params.target_page;
      const result = (await postJson(
        "/api/eda/inspect/drc",
        {
          strict: params.strict === true,
          ...(params.refresh === true ? { refresh: true } : {}),
          ...(effectiveTargetPage ? { target_page: effectiveTargetPage } : {}),
        },
        90000,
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
      "将指定原理图页或围绕某器件位号（ref，如 'CODER'、'U1'）的局部电路渲染为高清 PNG 图片，直接作为视觉图像返回并保存到 .eda-agent/renders/（仅当视觉能力开启且 eda_analyze_image 在当前可用工具中时，纯文本模型可将返回的 local_path 传给其解读）。⚠️ 建议优先传入 ref（主件位号，如 'CODER'）或 page（图页名称）；传入 ref 时自动跨页定位器件及周边外围件并免切标签页直出局部高清图。",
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
      refs: Type.Optional(
        Type.Array(Type.String(), {
          description:
            "可选整组器件位号列表（如 ['U13','DS1','R11','R12','R13','R14','R15','R16','R17','C21']）：自动计算该组全部器件及引脚的精确包围盒并加上 margin 局部裁剪渲染，免手算 region 坐标",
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
          refs: params.refs,
          neighbor_refs: params.neighbor_refs,
          margin: params.margin,
          mode: params.mode,
          width: params.width,
          region: params.region,
          restore_tab: params.restore_tab,
          cwd: ctx.cwd,
        },
        120000,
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
      "底层只读调用嘉立创 EDA 专业版扩展 API（严禁写方法）。查工程/原理图/网表/引脚/DRC 以及获取旗标/端口/注释的 primitiveId 请优先用 eda_project_overview、eda_schematic_summary(include_coords=true)、eda_netlist_query、eda_component_pins、eda_drc_check" +
      (AGENT_ROLE === "selection" || AGENT_ROLE === "orchestrator" || AGENT_ROLE === "general"
        ? "；查立创料/封装/eda_device_uuid 请直接用 search_parts(query 或 lcsc_ids)"
        : "") +
      "。常用合法底层 API：dmt_Project.getCurrentProjectInfo、dmt_SelectControl.getCurrentDocumentInfo、dmt_Schematic.getAllSchematicPagesInfo、sch_PrimitiveComponent.get(primitiveId)、sch_PrimitiveComponent.getAllPrimitiveId('part'|'netflag'|'netport')、sch_PrimitiveComponent.getAllPinsByPrimitiveId(primitiveId)、sch_PrimitiveWire.getAll、sch_PrimitiveText.getAll、sch_PrimitiveRectangle.getAll。注意：不存在 sch_Net / sch_SchematicPage / sch_PrimitiveNetFlag / sch_PrimitiveNetPort / sch_PrimitiveNetLabel / getAllByPrimitiveId。",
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
        90000,
        signal,
      )) as { ok?: boolean };
      return asTextResult(result, result?.ok === false);
    },
  });

  // 1B. Full-page / Full-project deterministic schematic audit (read-only)
  if (
    AGENT_ROLE === "audit" ||
    AGENT_ROLE === "script" ||
    AGENT_ROLE === "general"
  ) {
    pi.registerTool({
      name: "eda_sch_audit",
      label: "原理图全景静态与蓝图审计",
      description:
        "只读一键全景体检（支持单页 scope='page' 或跨全工程分页 scope='project'）：自动聚类页面功能模块岛，精准检测出页/压标题栏、Pin-First 偏栅格、模块重叠/间距过紧、朝下倒置电源旗标（顶部边缘或干线上方朝上 180° GND 属正常）、竖排线标、0脚孤立废线、缺模块框、严格 DRC、跨页孤立 NetPort（含拼写近似纠错）、单脚孤立网，以及与 .eda-agent/modules/*/circuit.yaml 的逐脚蓝图对账（尊重 DNP）。整修版面前务必先调本工具定位问题。",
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
          120000,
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
        "纯自研零外部依赖的双级电气验证工具：Tier-1 内置 13 项最坏角解析计算器（i2c_pullup / lc_filter / rc_filter / ldo_feedback / buck_power_stage / crystal_osc / esd_stub / logic_levels / led_series / sar_adc_bucket / thermal_budget / inrush_slew / pmos_revpol）；Tier-2 纯安全 Rust 微型 MNA 线性 AC/瞬态引擎（<0.2ms，支持 SPARAM2 / PDN_Z11 / TIAN_AC / TRAN，须附带 mnaSpecs 验收指标否则仅返回 MEASURED_ONLY->UNKNOWN）。服务端签发带同版 contentHash 与有效期的权威 reportId，供 S2/S4 直接传入 submit_artifact 通过验证门禁。入参形状铁律：区间字段必须是对象 {min, nom?, max}（禁止 [min, max] 数组），标量字段必须是单个裸 JSON number（禁止字符串与数组），详见 params 字段说明。",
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
        neighbor_block_ids: Type.Optional(
          Type.Array(Type.String(), {
            description: "可选：已通过 pinned_world_pos_mm 定位的邻块 ID 列表，预览布线会自动避开邻块碰撞体，降低 Stage-2 全板校验降级率",
          }),
        ),
        params: Type.Optional(
          Type.Record(Type.String(), Type.Any(), {
            description:
              "配合单模板 template 传入的最坏角参数对象。形状铁律：① 区间字段(iv)必须写对象 {\"min\":数,\"nom\":数,\"max\":数}（nom可省，min<=max，禁[min,max]数组）；② 标量(num)写单个裸JSON number（禁引号/数组）；③ 缺边界报UNKNOWN。13模板精确字段速查（?可省）：\n" +
              "- i2c_pullup: net:str(或target), vpuV:iv, pullupResistorsOhm:iv[](对象数组!), busCapacitancePf?:iv, maxRiseTimeNs:num, volMaxV:num, iolGuaranteedMa?:num\n" +
              "- lc_filter: target:str, inductanceH:num, capacitanceF:num, loadResistanceOhm?:num, targetCutoffHz?:iv, maxPeakingDb?:num\n" +
              "- rc_filter: target:str, resistorOhm:iv, effectiveCapF:iv, sourceResistanceOhm?:iv, loadResistanceOhm?:iv, targetCutoffHz:iv\n" +
              "- ldo_feedback: target:str, vrefV:iv, rTopOhm:iv, rBotOhm:iv, ifbA?:iv, vinV:iv, vdropMaxV?:num, ioutMaxA?:num, igndMaxA?:num, targetVoutV:iv, maxPowerW?:num\n" +
              "- buck_power_stage: target:str, vrefV:iv, rTopOhm:iv, rBotOhm:iv, vinV:iv, inductanceH:iv, fswHz:iv, ioutMaxA:num, targetVoutV:iv, inductorIsatA?:num, minIsatRatio?:num, efficiencyEta?:num, maxDutyCycle?:num, ilimMinA?:num, coutEffectiveF?:iv, esrMaxOhm?:num, maxRippleVpp?:num, loadDumpDeltaIA?:num, maxLoadDumpOvershootV?:num\n" +
              "- crystal_osc: target:str, freqHz:num, clSpecPf:num, cl1Pf:num, cl2Pf:num, cStrayPf:iv, c0Pf:num, esrMaxOhm:num, rExtOhm?:num, gmAV?:num, gmCritMaxAV?:num, minGainMargin?:num, iqRmsA?:num, dlCrystalMaxW?:num\n" +
              "- esd_stub: target:str, vbrTvsV:num, rDynTvsOhm:num, iEsdPeakA:num, diDtAs:num, lStubNh:num, lGndNh:num, protectedIcAbsMaxV?:num\n" +
              "- logic_levels: target:str, vohMinV:num, volMaxV:num, vihMinV:num, vilMaxV:num, vddDriverMaxV:num, vinAbsMaxReceiverV:num, minNoiseMarginV?:num\n" +
              "- led_series: target:str, vsV:iv, vfV:iv, vDriverDropV?:iv, rOhm:iv, maxLedCurrentMa:num, rRatedPowerW:num, powerDerating?:num\n" +
              "- sar_adc_bucket: target:str, resolutionBits:num, sampleRateHz:num, tConvMaxS:num, tAcqDeviceMinS?:num, rFltOhm:iv, rSourceOhm?:iv, cFltEffectiveF:iv, cShF:num, targetCutoffHz?:iv\n" +
              "- thermal_budget: target:str, powerMaxW:num, tjMaxC:num, safetyMarginC?:num, ambientMaxC?:num, thetaJaCW?:num, thetaJcCW?:num, thetaCsCW?:num, thetaSaCW?:num, measuredTopTempC?:num, psiJtCW?:num\n" +
              "- inrush_slew: target:str, vRailV:iv, cLoadF?:iv, riseTimeS?:iv, maxInrushA:num\n" +
              "- pmos_revpol: target:str, vinV:iv, vZenerClampV?:iv, vgsAbsMaxV:num, vgsFullOnReqV:num, iLoadMaxA:num, rdsOnMaxOhm:num, maxPowerW:num",
          }),
        ),
        checks: Type.Optional(
          Type.Array(
            Type.Object({
              template: Type.String({ description: "Tier-1 验算模板名" }),
              params: Type.Record(Type.String(), Type.Any(), {
                description:
                  "模板参数对象，形状同顶层 params：区间字段写 {\"min\":数,\"nom\":数,\"max\":数} 对象（禁止 [min, max] 数组），标量字段写单个裸 JSON number（禁止字符串与数组）；建议填 target。",
              }),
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
              elements: Type.Array(Type.Any(), {
                description:
                  "MNA 线性网表元件数组（每项必填唯一 id 与 kind，参考地节点名写 \"0\"）。仅支持以下 10 种合法元件及字段：\n" +
                  "- R: { kind:\"R\", id, n1, n2, ohm }\n" +
                  "- C: { kind:\"C\", id, n1, n2, farad, vInit?, esrOhm?, eslH? }\n" +
                  "- L: { kind:\"L\", id, n1, n2, henry, rSerOhm?, qFactor? }\n" +
                  "- V: { kind:\"V\", id, nPos, nNeg, dcV, acRe?, acIm? }\n" +
                  "- I: { kind:\"I\", id, nFrom, nTo, dcA, acRe?, acIm? }\n" +
                  "- VCCS: { kind:\"VCCS\", id, outP, outN, ctrlP, ctrlN, gmS }\n" +
                  "- VCVS: { kind:\"VCVS\", id, outP, outN, ctrlP, ctrlN, gain }\n" +
                  "- CCCS: { kind:\"CCCS\", id, outP, outN, ctrlElemId, gain }\n" +
                  "- CCVS: { kind:\"CCVS\", id, outP, outN, ctrlElemId, rmOhm }\n" +
                  "- K: { kind:\"K\", id, l1Id, l2Id, couplingK }",
              }),
              ports: Type.Optional(
                Type.Array(Type.Any(), {
                  description: "SPARAM2/PDN_Z11 端口定义 [{ idx: 1|2, nPos: \"VDD\", nNeg: \"0\", z0Ohm: 50 }]",
                }),
              ),
              tianProbe: Type.Optional(
                Type.Object({ nodeE: Type.String(), nodeF: Type.String() }, { description: "TIAN_AC 环路探针节点" }),
              ),
              probeNodes: Type.Optional(
                Type.Array(Type.Object({ label: Type.String(), nodeName: Type.String() }), {
                  description: "TRAN 瞬态观测节点列表",
                }),
              ),
              missingEvidence: Type.Optional(Type.Array(Type.String())),
              specs: Type.Optional(Type.Record(Type.String(), Type.Any(), { description: "可选：内嵌 Tier-2 MNA 验收指标（结构同 mnaSpecs）" })),
            },
            { description: "可选：Tier-2 纯安全 Rust 微型 MNA 线性 AC 扫频或瞬态仿真请求" },
          ),
        ),
        mnaSpecs: Type.Optional(
          Type.Record(Type.String(), Type.Any(), {
            description:
              "可选：显式 Tier-2 MNA 验收门槛（缺门槛则仅测量返回 UNKNOWN 不放行 PASS）：\n" +
              "- pdnZ11: { maxImpedanceOhm: number }\n" +
              "- sparam2: { f0Hz?: {min,max}, minBandwidthHz?, maxIlF0Db?, maxS11F0Db?, maxRippleDb? }\n" +
              "- tianAc: { minPhaseMarginDeg?, minGainMarginDb?, f0dbHz?: {min,max}, maxRevDb? }\n" +
              "- tran: { probeSpecs?: [{ label, vFinal?: {min,max}, maxOvershootPct?, maxSettle12bS?, maxSettle16bS? }] }",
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
          ...(typeof t.expectedSchema === "string" ? { expectedSchema: t.expectedSchema } : {}),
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
    const canReannotate = AGENT_ROLE === "audit";
    pi.registerTool({
      name: "eda_sch_tidy",
      label: "保拓扑版面整修引擎（归位/重排/栅格/外框）",
      description: canReannotate
        ? "确定性保拓扑几何整修引擎：以「功能模块岛」为刚体原子平移器件+内部导线+旗标+端口+注释（自动保护跨模块桥接线不断线），内置整修前后网表不变量 Diff 门禁与自动回滚！支持 operations 任意组合：home_to_sheet（出页与撞标题栏模块刚体归位）、reflow_modules（全页宽松 2D 重排与居中）、snap_grid（Pin-First 真实引脚栅格对齐，避开半格器件陷阱）、sync_frames（按新位置自动重绘整齐模块外框+标题+简述并清残框）、clean_orphan_wires（仅清理0脚孤立废线）、reannotate（按图页顺序与从左到右/从上到下空间顺序两阶段无冲突连续重排位号 U1/R1/C1...，并原子同步更新所有模块 circuit.yaml）。强烈建议先传 dry_run=true 预览方案；若报 sheet_overflow=true 绝不强压叠图，当前图幅小于 A2（如 A4/A3）时优先调 eda_sch_edit(action='update_page', page_properties={ page_size: suggested_sheet_size, show_title_block: false }) 放大图幅后重试，若已扩图仍溢页或需拆页再调 ask_user 请用户拍板。"
        : "确定性保拓扑单页几何整修引擎（仅限本专属页：home_to_sheet / reflow_modules / snap_grid / sync_frames / clean_orphan_wires，内置整修前后网表不变量 Diff 门禁与自动回滚）。施工期可在无墙无限草稿桌上放心舒展画各子块，全部连线完工后调用 `operations=['reflow_modules']` 即可按物理连通子块自动扩图幅（A3→A2→A1）并整块平移居中排齐！",
      parameters: Type.Object({
        target_page: Type.Optional(
          Type.String({
            description: canReannotate
              ? "目标原理图页名称或 UUID；省略则整理当前页（reannotate 省略时默认全工程按页重排）"
              : "目标原理图页名称或 UUID（须为本会话专属页）",
          }),
        ),
        operations: Type.Optional(
          Type.Array(
            canReannotate
              ? Type.Union([
                  Type.Literal("home_to_sheet"),
                  Type.Literal("reflow_modules"),
                  Type.Literal("snap_grid"),
                  Type.Literal("sync_frames"),
                  Type.Literal("clean_orphan_wires"),
                  Type.Literal("reannotate"),
                ])
              : Type.Union([
                  Type.Literal("home_to_sheet"),
                  Type.Literal("reflow_modules"),
                  Type.Literal("snap_grid"),
                  Type.Literal("sync_frames"),
                  Type.Literal("clean_orphan_wires"),
                ]),
            {
              description: canReannotate
                ? "要执行的整修动作列表，默认 ['home_to_sheet', 'snap_grid']；整页完工精修常用 ['snap_grid', 'reflow_modules', 'sync_frames', 'clean_orphan_wires']；S4 全板终审位号规整可传 ['reannotate']"
                : "要执行的单页几何整修动作列表，默认 ['home_to_sheet', 'snap_grid']",
            },
          ),
        ),
        ...(canReannotate
          ? {
              reannotate_scope: Type.Optional(
                Type.Union([Type.Literal("page"), Type.Literal("project")], {
                  description:
                    "reannotate 作用范围：'project' 全工程所有页连续重排（未传 target_page 时默认），或 'page' 仅重排 target_page 并避开其他页已有位号",
                }),
              ),
            }
          : {}),
        dry_run: Type.Optional(
          Type.Boolean({ description: "为 true 时仅预览刚体移动向量、前后 bbox 与是否溢页，不改画布（推荐先跑）" }),
        ),
        grid: Type.Optional(
          Type.Union([Type.Literal("auto"), Type.Literal(5), Type.Literal(10)], {
            description: "Pin-First 栅格精度：'auto'（默认，优先10、半格器件退守5）、5 或 10",
          }),
        ),
        module_gap: Type.Optional(
          Type.Number({ description: "重排时模块外框之间的目标间距（10 mil 单位），reflow_modules 默认 150 留足呼吸感" }),
        ),
        auto_enlarge_sheet: Type.Optional(
          Type.Boolean({ description: "reflow_modules 超出当前图幅时是否自动升级标准图幅（如 A3→A2→A1）并整块居中排齐，默认 true" }),
        ),
        split_subclusters: Type.Optional(
          Type.Boolean({ description: "单模块页执行 reflow_modules 时是否按物理连通子块独立切分排齐（默认 true）" }),
        ),
        group_by: Type.Optional(
          Type.Union(
            [
              Type.Literal("physical"),
              Type.Literal("frame"),
              Type.Literal("net"),
              Type.Literal("proximity"),
            ],
            {
              description:
                "可选：模块岛聚类方式，默认 'physical'（按物理导线连通）；'frame' 把同一虚线外框矩形内的器件强绑为一个整体一起平移；'proximity' 把邻近（<=160）且共享同一非地电源轨的退耦电容/测试焊盘并入主 IC 群组；'net' 按共享非地电源轨合并邻近电源子块",
            },
          ),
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
              title: Type.Optional(Type.String({ description: "模块外框标题（用简洁中文，仅芯片型号/网络名等保留英文缩写）" })),
              description: Type.Optional(Type.String({ description: "模块一行简明中文功能说明" })),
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
        const bound = resolveBoundPage(params.target_page, true, ctx.cwd);
        if (!bound.ok) return asTextResult({ ok: false, error: bound.error }, true);
        const write = schematicWrite(bound.page, ctx.cwd, signal, !params.dry_run);
        const result = (await write(
          "/api/eda/sch/tidy",
          {
            ...params,
            target_page: bound.page,
            role: AGENT_ROLE,
            cwd: ctx.cwd,
          },
          120000,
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
        "新任务先 preview_only=true，自动读取锁定 circuit.yaml 并规划左下起步往右上生长的独立功能块（跨块默认 NetPort，direct_nets 仅列同块短线网）。每块优先用 block_action=sandbox 在内存沙盒跑真实 A* 走线并看局部图（可传 components 微调坐标/角度或 wire_paths 调折线，毫秒重渲零画布污染），满意直接 block_action=commit 一次落盘到预计槽位并自动验收推进！也兼容旧式 block_action=place + eda_sch_connect。notes、region_box 可独立调用。",
      parameters: Type.Object({
        block_action: Type.Optional(stringEnum(["status", "sandbox", "commit", "place", "reviewed"] as const,
          "status 查断点；sandbox 纯内存跑当前块真实走线+旗标+端口并出局部预览 PNG（零写入，可带 components 微调坐标/旋转）；commit 把验收好的当前块一次性 1:1 落盘并核验网表；place 仅落当前块器件（旧路径）；reviewed 修复后刷新网表复验。")),
        block_id: Type.Optional(Type.Integer({ minimum: 1, description: "sandbox/commit/place/reviewed 必填，使用最新回执的 block_id" })),
        wire_paths: Type.Optional(
          Type.Array(
            Type.Object({
              net: Type.String({ description: "要手工指定折线的局部网络名" }),
              points: Type.Array(Type.Array(Type.Number(), { minItems: 2, maxItems: 2 }), {
                minItems: 2,
                description: "正交折点序列 [[x1,y1],[x2,y2],...]",
              }),
              show_label: Type.Optional(
                Type.Boolean({
                  description:
                    "可选：是否在该直连线的最长水平段显示网络名称（默认 false，所有导线均保持纯绿线不印网名；网名由 NetPort/NetFlag 表达，一般不要传 true）",
                }),
              ),
            }),
            { description: "可选（sandbox/commit 专用）：手工指定某条局部线的折点路径以取代自动 A* 绕线" },
          ),
        ),
        force: Type.Optional(Type.Boolean({ description: "可选（commit 专用）：默认 false，仅确认豁免非致命告警时传 true" })),
        block_title: Type.Optional(Type.String({ description: "推荐（commit/sandbox 专用）：本功能块简洁中文标题，落盘时自动绘于蓝色虚线框左上角，如 '电源输入与滤波'、'时基产生'、'复位与校时按键消抖'" })),
        block_description: Type.Optional(Type.String({ description: "推荐（commit/sandbox 专用）：本功能块一行简明中文功能说明，落盘时自动绘于标题下方，如 'Type-C 5V 输入 | TVS 保护 | 磁珠滤波 | CC1/CC2 独立 5.1k 下拉'" })),
        direct_nets: Type.Optional(Type.Array(Type.String(), { description: "预览时传入同块内部必须物理直连的短线网名（仅限紧邻同块短线！虽底层保留显式豁免，但严禁把跨模块信号塞进 direct_nets 拉飞线——MCU 与传感器/显示/按键/接口等模块之间一律用 NetPort 解耦）" })),
        target_page: Type.Optional(
          Type.String({ description: "可选目标原理图页名或 UUID；不传则画在当前页" }),
        ),
        preview_only: Type.Optional(
          Type.Boolean({
            description:
              "设为 true 时仅预查图框安全区和所有器件的符号尺寸/引脚分布/默认朝向与内置 Draft 先验（不修改画布，components 只需填 ref 和 lcsc/eda_device_uuid）",
          }),
        ),
        use_draft_prior: Type.Optional(
          Type.Boolean({
            description: "是否启用内置 Draft+Draft-Judge 神经施工蓝图（preview_only 时生成并按页缓存；落件时对省略 x/y/align 的器件自动继承已校验坐标与朝向），默认启用",
          }),
        ),
        draft_nets: Type.Optional(
          Type.Array(
            Type.Object({
              name: Type.String({ description: "网络名，如 VDD_3V3、SPI_MOSI" }),
              pins: Type.Array(Type.String(), { description: "该网络连接的引脚列表，如 ['U1.5','R1.1']" }),
            }),
            { description: "可选：在 preview_only 时提供来自 circuit.yaml 的网络连接表，以增强 Draft 先验的模块分块、信号流向与直连/端口预测" },
          ),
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
              value: Type.Optional(
                Type.String({
                  description:
                    "可选显示值（如 '100nF'、'10k'，严禁夹带耐压/介质/精度）。已绑定立创 LCSC 库器件默认自动保留库规范短值不覆写（防叠字与 ATTRMATCHCODE 警告），通常可省略",
                }),
              ),
              force_value: Type.Optional(
                Type.Boolean({
                  description: "仅在确需强制覆写立创库默认 Value 时传 true（默认 false，覆写可能触发 EasyEDA ATTRMATCHCODE 警告）",
                }),
              ),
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
                  "可选：指定画布上已放置的本模块全部位号（如 ['U3','R20','C20','C21','C22','C23','SW1','J20']），自动纳入其独占导线与旗标/端口包围盒并加框",
              }),
            ),
            exclude_refs: Type.Optional(
              Type.Array(Type.String(), {
                description:
                  "可选：显式排除/避让的邻近无关器件位号列表（防止 auto_fit 边距把隔壁电路如冒号 LED 圈进本模块框内）",
              }),
            ),
            margin: Type.Optional(Type.Number({ description: "auto_fit 外扩边距，默认 45" })),
            title: Type.Optional(Type.String({ description: "模块框标题（默认用简洁中文，保留芯片型号/网络名等专业缩写），如 'T3: CH32V003 主控与最小系统'" })),
            description: Type.Optional(
              Type.String({ description: "可选：模块框顶部一行简明中文功能描述，如 '内部HSI 24MHz | 单线SDI调试 | 10k+100nF复位'" }),
            ),
            color: Type.Optional(Type.String({ description: "边框颜色，默认 '#2563EB'" })),
            replace: Type.Optional(
              Type.Boolean({
                description: "为 true 时先自动删除与目标区域重叠或同标题的旧矩形外框及其配对标题/说明文本，再绘制新框（默认 false）",
              }),
            ),
          }),
        ),
        notes: Type.Optional(
          Type.Array(
            Type.Object({
              x: Type.Number(),
              y: Type.Number(),
              text: Type.String({ description: "说明备注文本（默认用简洁中文书写，仅芯片型号/网络名/封装/单位保留英文缩写）" }),
              color: Type.Optional(Type.String()),
            }),
            { description: "可选原理图中文文字注释列表（放在模块上方或空白处，避免压住器件与外框标题）" },
          ),
        ),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const reqEpoch = baselineEpoch;
        const reqSessionId = resolveLiveSessionId(ctx);
        const bound = resolveBoundPage(params.target_page, params.preview_only !== true, ctx.cwd);
        if (!bound.ok) return asTextResult({ ok: false, error: bound.error }, true);
        const result = await script!.place(params, { cwd: ctx.cwd, signal, page: bound.page });
        const previewImg =
          result && typeof result.preview_png_base64 === "string" && result.preview_png_base64.length > 0
            ? result.preview_png_base64
            : undefined;
        const cleanResult = previewImg
          ? (() => {
              const { preview_png_base64: _drop, ...rest } = result;
              return rest;
            })()
          : result;
        if (!cleanResult || cleanResult.ok === false) {
          if (previewImg) {
            return {
              content: [
                { type: "text" as const, text: compactJson(cleanResult) },
                { type: "image" as const, data: previewImg, mimeType: "image/png" },
              ],
              details: cleanResult,
              isError: true,
            };
          }
          return asTextResult(cleanResult, true);
        }
        if (previewImg) {
          return {
            content: [
              { type: "text" as const, text: compactJson(cleanResult) },
              { type: "image" as const, data: previewImg, mimeType: "image/png" },
            ],
            details: cleanResult,
          };
        }
        const targetState = selectSchState(reqEpoch, reqSessionId, ctx);
        const slim = slimSchPlaceResult(cleanResult, targetState, {
          cwd: ctx.cwd,
          sessionId: reqSessionId,
        });
        if (cleanResult.block && cleanResult.preview_only) {
          // Full geometry remains in details and the historical YAML, not in the next model request.
          const { ok, page, canvas, symbols_total, preview_only, title_block_ready, page_state_warning } = slim;
          return {
            content: [
              {
                type: "text" as const,
                text: compactJson({
                  ok,
                  page,
                  canvas,
                  symbols_total,
                  preview_only,
                  ...(title_block_ready !== undefined ? { title_block_ready } : {}),
                  ...(page_state_warning !== undefined ? { page_state_warning } : {}),
                  block: cleanResult.block,
                }),
              },
            ],
            details: cleanResult,
          };
        }
        return {
          content: [{ type: "text" as const, text: compactJson(slim) }],
          details: cleanResult,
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
        "批量连线与挂旗标。物理直连用 nets 或 wires，多脚网可自动生成共享干线和 T 接。flags 和 ports 按器件分组，同器件同侧相邻脚可共用引出，紧邻的滤波电容排可共用电源轨。无安全通道时检查 errors，移开障碍后只补未接项。分块施工以 block.phase 为准，创建成功和 Draft-Judge 评分均不能代替电气验收。",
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
                    "可选普通信号导线网名（仅用于内部连通/防短路校核）。所有导线默认不显示网络名称，保持纯绿线；跨模块信号一律用 ports，电源/地用 flags",
                }),
              ),
              show_label: Type.Optional(
                Type.Boolean({
                  description: "可选：显式控制是否在导线上显示网络名称（默认 false 纯绿线不标，一般不要传 true；仅确需特例印字时传 true 在最长水平段标 1 处）",
                }),
              ),
              style: Type.Optional(
                Type.Union([Type.Literal("L_HV"), Type.Literal("L_VH"), Type.Literal("direct")], {
                  description:
                    "日常建议留空让 A* 自动顺向引出与避障；纯坐标正交走廊段（'x1,y1'->'x2,y2'）与同朝向并联电容排水平/竖直直连（如 C28.1->C29.1）会忠实直画不绕偏",
                }),
              ),
            }),
            { description: "引脚间正交连线清单（自动避让器件本体与其他引脚；3+ 脚信号网更推荐用 nets）" },
          ),
        ),
        nets: Type.Optional(
          Type.Array(
            Type.Object({
              net: Type.Optional(
                Type.String({
                  description:
                    "可选普通信号网名（如 'I2C_SCL'、'CLK_1HZ'、'CC1'，仅用于内部连通/防短路校核）；所有导线默认不显示网络名称，保持纯绿线",
                }),
              ),
              show_label: Type.Optional(
                Type.Boolean({
                  description: "可选：显式控制是否在导线上显示网络名称（默认 false 纯绿线不标，一般不要传 true；仅确需特例印字时传 true 在最长水平段标 1 处）",
                }),
              ),
              pins: Type.Array(Type.String(), {
                minItems: 2,
                description: "同一张信号网的 2 个及以上引脚（如 ['J1.A5','R1.1','D2.1']），引擎自动生成最短共享干线与 T 接",
              }),
            }),
            { description: "声明式多引脚信号网清单（免手算裸坐标碎片，一次自动出干线+T 接；电源/地请用 flags.pins）" },
          ),
        ),
        flags: Type.Optional(
          Type.Array(
            Type.Object({
              pin: Type.Optional(Type.String({ description: "单个目标引脚，如 'U1.2' 或多子单元精准寻址 'U8.1:4'（多引脚共享干线/旗标请用 pins；直接按坐标挂符请用 at）" })),
              pins: Type.Optional(
                Type.Array(Type.String(), {
                  description:
                    "同器件相邻电源或地脚。紧邻且对齐的滤波电容排也可共享电源轨。远距离器件分别挂符。",
                }),
              ),
              at: Type.Optional(
                Type.String({
                  description:
                    "可选坐标锚点 'x,y'（如 '350,820'）：直接在该坐标处落电源/地符号（默认 stub=0，可配 orientation 指定朝向）",
                }),
              ),
              on_wire: Type.Optional(
                Type.String({
                  description:
                    "可选已有导线 primitiveId：在该导线最长段中点直接挂电源/地符号（默认 stub=0，可配 orientation）",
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
              orientation: Type.Optional(
                Type.Union(
                  [
                    Type.Literal("up"),
                    Type.Literal("down"),
                    Type.Literal("left"),
                    Type.Literal("right"),
                  ],
                  {
                    description:
                      "可选强制符号朝向（'up'=电源向上 / 'down'=地向下 / 'left' / 'right'）；显式传入时服务端严格尊重，绝不被自动纠偏覆盖",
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
                    "可选水平引出后的竖直直角拐弯偏移（10 mil 单位，仅在夹缝避让确有需要时传；日常请留空让符号自然顺线对齐，无需为强掰竖直而手动传值）",
                }),
              ),
              rotation: Type.Optional(
                Type.Number({
                  description:
                    "日常请留空！所有连在引脚/导线末端的旗标会由服务端自动按末端导线方向顺线朝外对齐（乱传反方向会被自动纠偏）；仅孤立坐标且 stub=0 时生效",
                }),
              ),
            }),
            { description: "电源/地标准符号清单（同网相邻多引脚优先用 pins 合并汇流；普通信号请用 ports 而非 NET 标签）" },
          ),
        ),
        ports: Type.Optional(
          Type.Array(
            Type.Object({
              pin: Type.Optional(Type.String({ description: "单个目标引脚，如 'U1.3'" })),
              pins: Type.Optional(
                Type.Array(Type.String(), { description: "同一器件的同网引脚，按侧就近引出，通道受阻时分开挂端口" }),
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
        use_draft_judge: Type.Optional(
          Type.Boolean({
            description: "是否在连线后自动执行毫秒级 Draft-Judge 实时审美微裁判（默认 true）",
          }),
        ),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const bound = resolveBoundPage(params.target_page, true, ctx.cwd);
        if (!bound.ok) return asTextResult({ ok: false, error: bound.error }, true);
        if (script) {
          const receipt = await script.connect(params, { cwd: ctx.cwd, signal, page: bound.page });
          return asTextResult(receipt, receipt.ok === false);
        }
        const result = (await postJson(
          "/api/eda/sch/connect",
          {
            role: AGENT_ROLE,
            target_page: bound.page,
            wires: params.wires,
            nets: params.nets,
            flags: params.flags,
            ports: params.ports,
            no_connect: params.no_connect,
            ...(params.use_draft_judge !== undefined ? { use_draft_judge: params.use_draft_judge } : {}),
          },
          180000,
          signal,
        )) as { ok?: boolean };
        return asTextResult(result, result?.ok === false);
      },
    });

    pi.registerTool({
      name: "eda_sch_edit",
      label: "原理图修改、清理与图页管理",
      description:
        "用于视觉/碰撞/DRC 自检后的局部返工、审计挪件重布与图页管理：modify（按位号/ID 移动、引脚对齐 align、旋转、改位号/值/DNP；原生支持按 primitive_id 移动/旋转/改名 netflag 与 netport 旗标端口、通过 wire_updates 批量改导线网络标签、以及通过 text_updates 或直接传文本 primitive_id 移动/修改文字注释；移动/旋转已连线器件时默认自动清理遗留旧导线与旧旗标防悬空残线和穿件短路）、delete（精准删除局部废线/旗标/端口/文本/外框重画；audit 角色受服务端保护严禁删除真实 BOM 器件）、switch_page / create_page（新建页默认 A3 且关闭明细表，可传 page_properties 覆写）/ rename_page / delete_page / update_page（修改本页图幅尺寸 A4/A3/A2/A1/A0/Custom、图纸宽高、边框/明细表显示与明细表字段）。",
      parameters: Type.Object({
        action: Type.Union([
          Type.Literal("modify"),
          Type.Literal("delete"),
          Type.Literal("switch_page"),
          Type.Literal("create_page"),
          Type.Literal("rename_page"),
          Type.Literal("delete_page"),
          Type.Literal("update_page"),
        ]),
        target_page: Type.Optional(Type.String({ description: "可选目标原理图页" })),
        page_name: Type.Optional(Type.String({ description: "switch_page / create_page / delete_page / update_page 的目标页名" })),
        new_page_name: Type.Optional(Type.String({ description: "rename_page 必填：改名后的新图页名" })),
        page_properties: Type.Optional(
          Type.Object(
            {
              page_size: Type.Optional(
                Type.String({
                  description:
                    "图幅预设尺寸：A4 (1170×825) / A3 (1655×1170) / A2 (2335×1650) / A1 (3305×2335) / A0 (4675×3305) / LETTER / Custom",
                }),
              ),
              width: Type.Optional(
                Type.Number({ description: "自定义或显式图纸宽度（单位 10mil，如 A3=1655、A4=1170）" }),
              ),
              height: Type.Optional(
                Type.Number({ description: "自定义或显式图纸高度（单位 10mil，如 A3=1170、A4=825）" }),
              ),
              show_title_block: Type.Optional(
                Type.Boolean({ description: "是否显示右下角明细表（默认新建页为 false 释放画布空间）" }),
              ),
              show_border: Type.Optional(
                Type.Boolean({ description: "是否显示图纸外边框（对应图页属性「边框 显示」）" }),
              ),
              title_block_position: Type.Optional(
                Type.String({ description: "明细表位置编码（如 \"3\"=右下）" }),
              ),
              region_start: Type.Optional(
                Type.String({ description: "分区起点编码（如 \"1\"=左上）" }),
              ),
              x_region_count: Type.Optional(Type.Number({ description: "X 轴分区数量（如 6）" })),
              y_region_count: Type.Optional(Type.Number({ description: "Y 轴分区数量（如 4）" })),
              blade_width: Type.Optional(
                Type.Number({ description: "刃带宽（单位 10mil，如 10 对应 0.1inch）" }),
              ),
              border_color: Type.Optional(Type.String({ description: "图纸边框颜色，如 \"#A000\"" })),
              title_block_fields: Type.Optional(
                Type.Record(
                  Type.String(),
                  Type.Any(),
                  {
                    description:
                      "可选明细表字段字典（如 Company / Version / Drawed / Reviewed / Part Number / Name / Description / Page Size），值可为标量或 { value, showTitle?, showValue? }",
                  },
                ),
              ),
            },
            {
              description:
                "update_page（必填）或 create_page（可选覆写默认 A3+关明细表）的图页属性配置",
            },
          ),
        ),
        force: Type.Optional(Type.Boolean({ description: "delete_page 可选：设为 true 允许强制删除非空页（默认 false 仅允许删空页）" })),
        cleanup_wires: Type.Optional(
          Type.Boolean({
            description:
              "modify 移动/旋转器件时是否自动清理附着在旧引脚位置的残留导线与旗标/端口（默认 true，防悬空残线和穿件短路；仅改 netflag/netport 时不会误删导线）",
          }),
        ),
        cascade_exclusive: Type.Optional(
          Type.Boolean({
            description:
              "delete 删除器件/旗标/端口时是否自动级联清理其独占连接线、回剪 EasyEDA 合并线死尾并移除孤立旗标/端口（默认 true）",
          }),
        ),
        updates: Type.Optional(
          Type.Array(
            Type.Object({
              designator: Type.Optional(Type.String({ description: "当前位号，如 C1" })),
              primitive_id: Type.Optional(Type.String({ description: "器件/netflag/netport 的 primitiveId（二选一）" })),
              ...(AGENT_ROLE !== "audit"
                ? {
                    new_designator: Type.Optional(Type.String({ description: "改名后的新位号" })),
                  }
                : {}),
              x: Type.Optional(Type.Number()),
              y: Type.Optional(Type.Number()),
              align: Type.Optional(PinAlignSchema),
              rotation: Type.Optional(Type.Number()),
              mirror: Type.Optional(Type.Boolean()),
              ...(AGENT_ROLE !== "audit"
                ? {
                    value: Type.Optional(
                      Type.String({
                        description: "仅写纯净标称值（如 '100nF'、'10k'，禁夹耐压/介质/精度）；已绑定立创 LCSC 库器件尽量勿覆写",
                      }),
                    ),
                    dnp: Type.Optional(Type.Boolean()),
                    add_into_pcb: Type.Optional(Type.Boolean()),
                  }
                : {}),
              net: Type.Optional(Type.String({ description: "仅 netflag/netport 生效：修改其绑定网络名" })),
            }),
          ),
        ),
        wire_updates: Type.Optional(
          Type.Array(
            Type.Object({
              wire_id: Type.String({ description: "导线 primitiveId（可从 eda_schematic_summary(include_wires=true) 获取）" }),
              net: Type.Optional(
                Type.String({
                  description: "要挂载或修改的普通信号导线标签名（禁用于电源/地网络；须留足水平线长，防压盖器件本体或引脚数字）",
                }),
              ),
              line: Type.Optional(Type.Any({ description: "可选：修改导线折线坐标" })),
            }),
            { description: "modify 专用：批量修改导线网络标签或路径，无需删线重画" },
          ),
        ),
        text_updates: Type.Optional(
          Type.Array(
            Type.Object({
              text_id: Type.String({ description: "文字注释 primitiveId（可从 eda_schematic_summary(include_coords=true) 获取）" }),
              x: Type.Optional(Type.Number()),
              y: Type.Optional(Type.Number()),
              content: Type.Optional(
                Type.String({ description: "修改后的文本内容（说明备注用简洁中文书写，芯片型号/网络名/封装/单位保留英文缩写）" }),
              ),
              rotation: Type.Optional(Type.Number()),
              color: Type.Optional(Type.String()),
              font_size: Type.Optional(Type.Number()),
              bold: Type.Optional(Type.Boolean()),
            }),
            { description: "modify 专用：批量移动或修改原理图文字注释（底层调用 sch_PrimitiveText.modify），无需删掉重写" },
          ),
        ),
        designators: Type.Optional(Type.Array(Type.String(), { description: "delete：按位号删除器件" })),
        primitive_ids: Type.Optional(Type.Array(Type.String(), { description: "delete：按 primitiveId 删除器件/旗标/端口" })),
        wire_ids: Type.Optional(Type.Array(Type.String(), { description: "delete：删除指定导线 ID" })),
        text_ids: Type.Optional(Type.Array(Type.String(), { description: "delete：删除指定文本 ID" })),
        rect_ids: Type.Optional(Type.Array(Type.String(), { description: "delete：删除指定矩形框 ID" })),
        use_draft_judge: Type.Optional(
          Type.Boolean({ description: "modify 专用：未删空旧导线时是否附带毫秒级 Draft-Judge 实时微裁判（默认 true）" }),
        ),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        hydrateOwnedScriptPages(ctx.cwd);
        const isPageCreation = params.action === "create_page";
        const isSwitchOnly = params.action === "switch_page";
        const isRenamePage = params.action === "rename_page";
        const isUpdatePage = params.action === "update_page";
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
          isSwitchOnly || params.action === "delete_page" || isUpdatePage
            ? params.target_page || params.page_name
            : isRenamePage
              ? renameSource || undefined
              : params.target_page;
        const bound =
          isPageCreation || isClaimingBlankPageForBound
            ? { ok: true as const, page: rawTarget }
            : resolveBoundPage(rawTarget, !isSwitchOnly, ctx.cwd);
        if (!bound.ok) return asTextResult({ ok: false, error: bound.error }, true);
        const write = schematicWrite(bound.page, ctx.cwd, signal, !isSwitchOnly && !isPageCreation && !isUpdatePage);
        const result = (await write(
          "/api/eda/sch/edit",
          {
            role: AGENT_ROLE,
            action: params.action,
            target_page: isPageCreation || isClaimingBlankPageForBound ? rawTarget : bound.page,
            page_name:
              isSwitchOnly || params.action === "delete_page" || isUpdatePage
                ? (bound.page ?? params.page_name)
                : params.page_name,
            new_page_name: params.new_page_name,
            page_properties: params.page_properties,
            force: params.force,
            cleanup_wires: params.cleanup_wires,
            cascade_exclusive: params.cascade_exclusive,
            updates: params.updates,
            wire_updates: params.wire_updates,
            text_updates: params.text_updates,
            designators: params.designators,
            primitive_ids: params.primitive_ids,
            wire_ids: params.wire_ids,
            text_ids: params.text_ids,
            rect_ids: params.rect_ids,
            ...(params.use_draft_judge !== undefined ? { use_draft_judge: params.use_draft_judge } : {}),
          },
          120000,
        )) as {
          ok?: boolean;
          pageName?: string;
          pageUuid?: string;
          page_name?: string;
          page_uuid?: string;
          new_name?: string;
          new_page_name?: string;
          provisioned_action?: string;
        };
        if (params.action === "create_page") {
          // Do NOT claim an already-existing other module's page if ensureOrCreateSchematicPage returned "reused"
          const isNewlyOwned = result?.provisioned_action !== "reused";
          if (isNewlyOwned) {
            const createdUuid = result?.page_uuid || result?.pageUuid;
            if (createdUuid) ownedScriptPages.add(createdUuid.toLowerCase());
            if (result?.ok) {
              const createdName = result.page_name || result.pageName || params.page_name?.trim();
              if (createdName) ownedScriptPages.add(createdName.toLowerCase());
            }
            persistOwnedScriptPages(ctx.cwd);
          }
        } else if (result?.ok && params.action === "rename_page") {
          const renamed = result.new_name || result.new_page_name || params.new_page_name?.trim();
          const renamedUuid = result.page_uuid || result.pageUuid;
          if (renamed) ownedScriptPages.add(renamed.toLowerCase());
          if (renamedUuid) ownedScriptPages.add(renamedUuid.toLowerCase());
          persistOwnedScriptPages(ctx.cwd);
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
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const bound = resolveBoundPage(undefined, true);
        const write = schematicWrite(bound.ok ? bound.page : undefined, ctx.cwd, signal);
        const result = (await write(
          "/api/eda/rpc",
          {
            mode: "mutate",
            role: AGENT_ROLE,
            ...(bound.ok && bound.page ? { target_page: bound.page } : {}),
            operations: params.operations,
          },
          60000,
        )) as { ok?: boolean };
        return asTextResult(result, result?.ok === false);
      },
    });
  }

  // 2.9 S2.5 Custom Library Building & Footprint Reuse Tools
  const attachLocalPngs = (
    meta: Record<string, unknown>,
    paths: Array<{ label: string; filePath?: string }>,
  ) => {
    const content: Array<
      { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
    > = [{ type: "text", text: compactJson(meta) }];
    for (const item of paths) {
      if (!item.filePath) continue;
      try {
        if (fs.existsSync(item.filePath)) {
          const buf = fs.readFileSync(item.filePath);
          if (buf.length > 0 && buf.length < 4 * 1024 * 1024) {
            content.push({ type: "text", text: `[渲染预览: ${item.label}] ${item.filePath}` });
            content.push({ type: "image", data: buf.toString("base64"), mimeType: "image/png" });
          }
        }
      } catch {
        // non-fatal image read error
      }
    }
    return { content, details: meta };
  };

  if (
    AGENT_ROLE === "library" ||
    AGENT_ROLE === "selection" ||
    AGENT_ROLE === "orchestrator" ||
    AGENT_ROLE === "audit" ||
    AGENT_ROLE === "general"
  ) {
    pi.registerTool({
      name: "eda_lib_search_footprint",
      label: "检索立创 EDA 标准封装与实测几何",
      description:
        "在立创 EDA 系统库 / 当前工程库 / 个人库中搜索现成封装（如 'QFN-24-EP_L4.0-W4.0-P0.50'、'MSOP-10'、'SOT-23-6'），并批量调 lib_Footprint.getGeometry 返回实测焊盘数、估算 pitch(mm)、本体/外廓尺寸(mm)、是否含散热焊盘(EP)与焊盘编号预览。S2.5 建库 Tier 1 首选复用标准封装，绝不重复造轮子。",
      parameters: Type.Object({
        query: Type.String({
          description: "封装关键词，如 'QFN-24-EP'、'TSSOP-16'、'SOT-23-6'、'HDR-TH_4P-P2.54'",
        }),
        scope: Type.Optional(
          Type.Union([
            Type.Literal("system"),
            Type.Literal("project"),
            Type.Literal("personal"),
            Type.Literal("all"),
          ]),
        ),
        limit: Type.Optional(Type.Number({ description: "返回条数上限（1~20，默认 8）" })),
        include_geometry: Type.Optional(
          Type.Boolean({ description: "是否批量附带 lib_Footprint.getGeometry 实测几何，默认 true" }),
        ),
      }),
      async execute(_toolCallId, params, signal) {
        const result = (await postJson(
          "/api/eda/lib/search-footprint",
          {
            query: params.query,
            scope: params.scope ?? "system",
            limit: params.limit ?? 8,
            include_geometry: params.include_geometry !== false,
          },
          30000,
          signal,
        )) as { ok?: boolean };
        return asTextResult(result, result?.ok === false);
      },
    });

    pi.registerTool({
      name: "eda_lib_inspect",
      label: "核查库内器件/符号/封装几何与渲染图",
      description:
        "按 UUID 深度读取立创 EDA 库内指定器件、符号或封装的完整引脚/焊盘几何、嘉立创 0.127mm 焊盘间距与焊环校验报告，并可选导出高清 PNG 渲染图直接目视复核。",
      parameters: Type.Object({
        kind: Type.Union([Type.Literal("device"), Type.Literal("symbol"), Type.Literal("footprint")]),
        uuid: Type.String({ description: "目标器件 / 符号 / 封装的 UUID" }),
        library_uuid: Type.Optional(Type.String({ description: "所属库 UUID（不传默认查系统库）" })),
        render_png: Type.Optional(Type.Boolean({ description: "是否导出并附带 PNG 渲染预览图，默认 false" })),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const result = (await postJson(
          "/api/eda/lib/inspect",
          {
            kind: params.kind,
            uuid: params.uuid,
            library_uuid: params.library_uuid,
            render_png: params.render_png === true,
            cwd: ctx.cwd,
          },
          30000,
          signal,
        )) as Record<string, unknown>;
        if (!result || result.ok === false) {
          return asTextResult(result ?? { ok: false, error: "库元素核查失败" }, true);
        }
        return attachLocalPngs(result, [
          { label: "符号渲染图", filePath: typeof result.render_symbol_path === "string" ? result.render_symbol_path : undefined },
          { label: "封装渲染图", filePath: typeof result.render_footprint_path === "string" ? result.render_footprint_path : undefined },
        ]);
      },
    });
  }

  if (
    AGENT_ROLE === "library" ||
    AGENT_ROLE === "audit" ||
    AGENT_ROLE === "orchestrator" ||
    AGENT_ROLE === "general"
  ) {
    pi.registerTool({
      name: "eda_lib_manifest",
      label: "读取当前工程自定义器件建库清单",
      description:
        "读取 .eda-agent/custom-lib/manifest.json，列出本工程由 S2.5 构建并登记的所有自定义工程库器件（含 Tier 级别、Datasheet 页码/来源、实测最小焊盘净距、人工确认状态与双渲染图路径），供 S4 终审生成打板前复核表与编排核验。",
      parameters: Type.Object({}),
      async execute(_toolCallId, _params, signal, _onUpdate, ctx) {
        const qs = new URLSearchParams({ cwd: ctx.cwd });
        const result = (await getJson(`/api/eda/lib/manifest?${qs.toString()}`, 10000, signal)) as { ok?: boolean };
        return asTextResult(result, result?.ok === false);
      },
    });
  }

  if (AGENT_ROLE === "library" || AGENT_ROLE === "general") {
    pi.registerTool({
      name: "eda_lib_build_device",
      label: "构建工程库符号/封装/绑定器件（4道硬校验+渲染）",
      description:
        "在当前立创 EDA 工程库中一站式构建零幻觉自定义器件：自动生成 10 栅格功能分区符号，并支持封装三级降级——Tier 1 (footprint.mode='reuse' 复用系统标准封装)、Tier 2 (footprint.mode='wizard' 调用原生 17 类 IPC 向导，全部毫米 mm)、Tier 3 (footprint.mode='custom' 声明式毫米焊盘/排针阵列/定位孔/丝印外框)。内置 4 道硬门禁：①真源证据校验 ②Pin↔Pad 1:1 映射 ③嘉立创 0.127mm 焊盘间距与焊环红线 ④自动导出并返回 symbol.png + footprint.png 渲染图供立即目视自检，同时登记 manifest.json。所有操作自动加画布锁并在结束后无痕恢复用户原标签页。",
      parameters: Type.Object({
        device_name: Type.String({ description: "工程库器件名称（唯一、清晰，如 'TPS61023DRLR' 或 'OLED_096_I2C_4P'）" }),
        mpn: Type.Optional(Type.String({ description: "原厂型号 MPN" })),
        manufacturer: Type.Optional(Type.String({ description: "厂商名称" })),
        description: Type.Optional(Type.String({ description: "器件功能与封装简述" })),
        designator_prefix: Type.Optional(Type.String({ description: "位号前缀，如 'U'、'J'、'M'、'U'（默认 'U'）" })),
        task_id: Type.Optional(Type.String({ description: "关联任务 ID（如 T2-sensor），记入 manifest 溯源" })),
        ref: Type.Optional(Type.String({ description: "关联原理图位号（如 U3 / M1），记入 manifest 溯源" })),
        overwrite: Type.Optional(Type.Boolean({ description: "工程库已有同名器件时是否覆盖重建，默认 false（幂等复用）" })),
        also_copy_to_personal: Type.Optional(Type.Boolean({ description: "是否同步备份一份到个人库，默认 false（默认仅落工程库）" })),
        evidence: Type.Object({
          category: Type.Union([
            Type.Literal("ic"),
            Type.Literal("module"),
            Type.Literal("connector"),
            Type.Literal("other"),
          ]),
          datasheet_path: Type.Optional(Type.String({ description: "A类必填：.eda-agent/datasheets/... 原厂 PDF 路径" })),
          pinout_page: Type.Optional(Type.Number({ description: "A类必填：Datasheet 引脚定义表页码（>=1）" })),
          land_pattern_page: Type.Optional(Type.Number({ description: "Tier 2/3 必填：Datasheet 推荐焊盘/尺寸图页码（>=1）" })),
          source_note: Type.Optional(Type.String({ description: "B类模块/用户确认必填：规格来源摘要（搜索引擎/Wiki/用户确认尺寸说明）" })),
          human_confirmed: Type.Optional(Type.Boolean({ description: "用户是否已通过 ask_user 显式确认参数/渲染图，默认 false" })),
        }),
        symbol: Type.Object({
          name: Type.Optional(Type.String({ description: "符号名，默认 <device_name>_SYM" })),
          body_label: Type.Optional(Type.String({ description: "符号本体中心标签，默认器件名" })),
          pin_length: Type.Optional(Type.Number({ description: "引脚长度（10mil 单位，默认 20=200mil）" })),
          pin_spacing: Type.Optional(Type.Number({ description: "引脚间距（10mil 单位，默认 10=100mil）" })),
          pins: Type.Array(
            Type.Object({
              number: Type.String({ description: "引脚号（必须与封装焊盘编号 1:1 一致，如 '1'、'2'、'EP'）" }),
              name: Type.String({ description: "引脚功能名，如 'VIN'、'GND'、'SDA'、'SCL'" }),
              side: Type.Optional(
                Type.Union([
                  Type.Literal("left"),
                  Type.Literal("right"),
                  Type.Literal("top"),
                  Type.Literal("bottom"),
                ]),
              ),
              electrical_type: Type.Optional(
                Type.String({ description: "电气类型：IN / OUT / BI / Passive / Power / Ground / Open Collector / Undefined" }),
              ),
              shape: Type.Optional(Type.String({ description: "引脚形状：None / Inverted / Clock / Inverted Clock" })),
              group: Type.Optional(Type.String({ description: "同侧功能分组标签（相邻不同 group 自动留白一格），如 'i2c'、'ctrl'" })),
              nc: Type.Optional(Type.Boolean({ description: "是否为无电气连接 NC 脚" })),
            }),
          ),
        }),
        footprint: Type.Object({
          mode: Type.Union([Type.Literal("reuse"), Type.Literal("wizard"), Type.Literal("custom")]),
          footprint_uuid: Type.Optional(Type.String({ description: "Tier 1 (reuse) 必填：复用的封装 UUID" })),
          footprint_library_uuid: Type.Optional(Type.String({ description: "Tier 1 (reuse) 可选：复用封装所属库 UUID（默认系统库）" })),
          name: Type.Optional(Type.String({ description: "Tier 2/3 可选：封装名，默认 <device_name>_FP" })),
          wizard_params: Type.Optional(
            Type.Record(Type.String(), Type.Any(), {
              description:
                "Tier 2 (wizard) 必填：原生 17 类 IPC 向导参数（type 为 QFN/QFP/DFN-4/SOIC_SOP/SOT23/SOT223/SOD/BGA/Chip/ChipArray/TO-DPAK/DIP/Axial/Radial/E-Cap/Header-V/Header-H；全部长度字段单位为毫米 mm）",
            }),
          ),
          custom: Type.Optional(
            Type.Object({
              pads: Type.Optional(
                Type.Array(
                  Type.Object({
                    number: Type.String(),
                    type: Type.Union([Type.Literal("smd"), Type.Literal("pth"), Type.Literal("npth")]),
                    shape: Type.Optional(Type.Union([Type.Literal("rect"), Type.Literal("round"), Type.Literal("oval")])),
                    x_mm: Type.Number(),
                    y_mm: Type.Number(),
                    width_mm: Type.Number(),
                    height_mm: Type.Number(),
                    rotation: Type.Optional(Type.Number()),
                    corner_radius_mm: Type.Optional(Type.Number()),
                    hole_diameter_mm: Type.Optional(Type.Number()),
                    slot_length_mm: Type.Optional(Type.Number()),
                    slot_width_mm: Type.Optional(Type.Number()),
                    layer: Type.Optional(Type.Union([Type.Literal("top"), Type.Literal("bottom"), Type.Literal("multi")])),
                  }),
                ),
              ),
              header_array: Type.Optional(
                Type.Object({
                  count: Type.Number({ description: "排针总脚数，如 4" }),
                  rows: Type.Optional(Type.Number({ description: "排数（1 或 2，默认 1）" })),
                  pitch_mm: Type.Number({ description: "排针间距（mm），如 2.54 / 2.0 / 1.27" }),
                  row_spacing_mm: Type.Optional(Type.Number({ description: "双排行距（mm），默认等于 pitch_mm" })),
                  pad_diameter_mm: Type.Optional(Type.Number({ description: "焊盘外径（mm）" })),
                  drill_mm: Type.Optional(Type.Number({ description: "钻孔直径（mm）" })),
                  start_x_mm: Type.Optional(Type.Number({ description: "1脚起点 X（mm，省略则自动居中）" })),
                  start_y_mm: Type.Optional(Type.Number({ description: "1脚起点 Y（mm，省略则自动居中）" })),
                  direction: Type.Optional(Type.Union([Type.Literal("x"), Type.Literal("y")])),
                  pad1_square: Type.Optional(Type.Boolean({ description: "1脚是否方形焊盘，默认 true" })),
                  pin_numbers: Type.Optional(Type.Array(Type.String())),
                  numbering: Type.Optional(Type.Union([Type.Literal("zig_zag"), Type.Literal("dip"), Type.Literal("sequential")])),
                }),
              ),
              mounting_holes: Type.Optional(
                Type.Array(
                  Type.Object({
                    x_mm: Type.Number(),
                    y_mm: Type.Number(),
                    drill_mm: Type.Number(),
                    pad_diameter_mm: Type.Optional(Type.Number()),
                    plated: Type.Optional(Type.Boolean()),
                    number: Type.Optional(Type.String()),
                  }),
                ),
              ),
              silkscreen_outline: Type.Optional(
                Type.Object({
                  width_mm: Type.Number(),
                  height_mm: Type.Number(),
                  center_x_mm: Type.Optional(Type.Number()),
                  center_y_mm: Type.Optional(Type.Number()),
                  line_width_mm: Type.Optional(Type.Number()),
                }),
              ),
              pin1_marker: Type.Optional(
                Type.Object({
                  x_mm: Type.Number(),
                  y_mm: Type.Number(),
                  radius_mm: Type.Optional(Type.Number()),
                }),
              ),
              silkscreen_label: Type.Optional(Type.String()),
              allow_offcenter_origin: Type.Optional(Type.Boolean()),
            }),
          ),
          allow_extra_thermal_pads: Type.Optional(Type.Boolean()),
          pin_pad_aliases: Type.Optional(Type.Record(Type.String(), Type.Array(Type.String()))),
          min_clearance_mm: Type.Optional(Type.Number()),
          allow_offcenter_origin: Type.Optional(Type.Boolean()),
        }),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const result = (await postJson(
          "/api/eda/lib/build-device",
          {
            ...params,
            cwd: ctx.cwd,
          },
          60000,
          signal,
        )) as Record<string, unknown>;
        if (!result || result.ok === false) {
          return asTextResult(result ?? { ok: false, error: "构建工程库器件失败" }, true);
        }
        return attachLocalPngs(result, [
          { label: "符号渲染图", filePath: typeof result.render_symbol_path === "string" ? result.render_symbol_path : undefined },
          { label: "封装渲染图", filePath: typeof result.render_footprint_path === "string" ? result.render_footprint_path : undefined },
        ]);
      },
    });

    pi.registerTool({
      name: "eda_lib_complete_module",
      label: "回填已建工程库器件 UUID 并回调主会话",
      description:
        "本模块全部 needs_build 器件建完并视觉核查（Tier 3/模块获用户确认）后调用：校验每个 (device_uuid, library_uuid) 均已在 .eda-agent/custom-lib/manifest.json 真实登记，原子回填 .eda-agent/modules/<task_id>/circuit.yaml 的 eda_device_uuid / library_uuid / library_status='custom_built'；全部收口（all_ready=true）后自动唤醒 S1 编排主脑推进 S3 施工。",
      parameters: Type.Object({
        task_id: Type.String({ description: "目标模块任务 ID，如 T2-sensor" }),
        built_devices: Type.Array(
          Type.Object({
            ref: Type.String({ description: "circuit.yaml 中的位号，如 U3 / M1" }),
            device_uuid: Type.String({ description: "eda_lib_build_device 返回的 device_uuid" }),
            library_uuid: Type.String({ description: "eda_lib_build_device 返回的 library_uuid（工程库 UUID）" }),
            symbol_uuid: Type.Optional(Type.String()),
            footprint_uuid: Type.Optional(Type.String()),
            tier: Type.Optional(Type.Union([Type.Literal(1), Type.Literal(2), Type.Literal(3)])),
            render_symbol_path: Type.Optional(Type.String()),
            render_footprint_path: Type.Optional(Type.String()),
            human_confirmed: Type.Optional(Type.Boolean()),
            note: Type.Optional(Type.String()),
          }),
        ),
        summary: Type.Optional(Type.String({ description: "向 S1 编排主脑汇报的建库完成摘要" })),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const result = (await postJson(
          "/api/eda/lib/complete-module",
          {
            cwd: ctx.cwd,
            task_id: params.task_id,
            built_devices: params.built_devices,
            summary: params.summary,
          },
          25000,
          signal,
        )) as {
          ok?: boolean;
          all_ready?: boolean;
          patched_refs?: string[];
          remaining_needs_build?: string[];
          circuit_yaml_path?: string;
          parent_callback_scheduled?: boolean;
          [k: string]: unknown;
        };

        if (
          result?.ok === true &&
          result?.all_ready === true &&
          AGENT_ROLE === "library" &&
          CURRENT_SESSION_ID
        ) {
          try {
            const patchedText = Array.isArray(result.patched_refs) ? result.patched_refs.join(", ") : "";
            const cb = (await postPinionJson(
              "/api/eda/subsession",
              {
                action: "notify_parent",
                session_id: CURRENT_SESSION_ID,
                cwd: ctx.cwd,
                task_id: params.task_id,
                role: AGENT_ROLE,
                summary:
                  params.summary?.trim() ||
                  `S2.5 建库已完成并回填 ${patchedText || "自定义器件"} 至 circuit.yaml（已全量就绪，可派发 S3 脚本施工）`,
                circuit_yaml_path: result.circuit_yaml_path,
              },
              5000,
              signal,
            )) as { ok?: boolean; notified?: boolean };
            if (cb?.notified) {
              result.parent_callback_scheduled = true;
            }
          } catch {
            // Non-fatal: circuit.yaml is already patched on disk
          }
        }
        return asTextResult(result, result?.ok === false);
      },
    });
  }

  // 3. LCSC + EDA fuzzy/exact/batch parts search (selection, library, orchestrator & general)
  if (AGENT_ROLE === "selection" || AGENT_ROLE === "library" || AGENT_ROLE === "orchestrator" || AGENT_ROLE === "general") {
    pi.registerTool({
      name: "search_parts",
      label: "立创物料检索与批量核验",
      description:
        AGENT_ROLE === "orchestrator"
          ? "立创商城实时在产现货与冷门料补充检索工具（规划期优先用本地毫秒级 query_parts_catalog 与 search_parts_memory；仅冷门料未命中或需核对实时库存/价格时补调本工具，精细 BOM 比选与啃 PDF 手册交由 selection 子会话完成）。"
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
          stringEnum(
            ["all", "private", "pinned", "verified", "candidate", "blacklisted"],
            "按公私作用域筛选：默认 'all'；'private' 仅查已收藏/常用料，'pinned'/'verified' 仅查置顶/已验证料。只能取下列字面量之一（区分大小写、不得带空格或其他字符）：all / private / pinned / verified / candidate / blacklisted",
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
              op: stringEnum(
                ["=", "!=", "<", "<=", ">", ">=", "contains", "covers"],
                "比较运算符，只能取下列 8 个字面量之一（区分大小写、不得带空格或其他字符）：= / != / < / <= / > / >= / contains / covers",
              ),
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
        sort_dir: Type.Optional(stringEnum(["asc", "desc"], "排序方向，只能取 asc（升序）或 desc（降序）")),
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
        "将已验证的子电路模块模板（U$1/R$1/C$1）按本工程已占用位号每前缀自动连续顺延分配不冲突短位号（如已有 U1/R1~R3 → 自动分 U2/R4/C1；不再默认跳 100/200/300 百位段），并强制并发调用立创实时核验库存与 EDA UUID；若被动件缺货自动查参数库给出基础库替身，若核心 IC 缺货附带选型雷达供决策。",
      parameters: Type.Object({
        module_id: Type.String({ description: "目标模块 module_id（来自 search_subcircuits 或派发注入）" }),
        ref_block_start: Type.Optional(
          Type.Number({ description: "可选：仅在用户明确要求按百位段分通道编号时传入（如 100 / 200）；默认省略采用全局连续顺延" }),
        ),
        existing_refs: Type.Optional(
          Type.Array(Type.String(), { description: "本工程已占用位号列表（服务端也会自动合并扫描 .eda-agent/modules/*/circuit.yaml 中已占用的位号）" }),
        ),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const result = (await postJson(
          "/api/knowledge/modules/instantiate",
          {
            module_id: params.module_id,
            ref_block_start: params.ref_block_start,
            existing_refs: params.existing_refs,
            cwd: ctx.cwd,
          },
          45000,
          signal,
        )) as { ok?: boolean };
        return asTextResult(result, result?.ok === false);
      },
    });
  }

  if (AGENT_ROLE === "selection" || AGENT_ROLE === "library" || AGENT_ROLE === "general") {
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
          Type.Literal("library"),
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
            Type.Literal("library"),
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

  // 3.44 Record cross-part design lessons / guidelines (restricted to reviewer/coordinator roles)
  if (
    AGENT_ROLE === "orchestrator" ||
    AGENT_ROLE === "audit" ||
    AGENT_ROLE === "pcb_review" ||
    AGENT_ROLE === "general"
  ) {
    pi.registerTool({
      name: "record_design_lesson",
      label: "沉淀工程规范或避坑经验卡",
      description:
        "将跨器件通用避坑经验（kind='pitfall'）或可复用的工程规范/原理图布线准则（kind='guideline'）沉淀到本地经验库（Markdown 卡片 + 自动索引，无需人工维护 SQL）。仅沉淀跨器件通用经验/规范（单料 PDF 手册参数由选型阶段留档）。",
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
          LESSON_VERIFIER_ROLES.has(AGENT_ROLE)
            ? Type.Union([Type.Literal("candidate"), Type.Literal("verified"), Type.Literal("board_proven")], {
                description: "可信等级：candidate / verified / board_proven（审签角色可直签 verified/board_proven）",
              })
            : Type.Literal("candidate", {
                description: "当前角色统一以 candidate 落盘候选经验（待 S4/P4 审图或主会话复核晋级 verified）",
              }),
        ),
        lcsc_ids: Type.Optional(Type.Array(Type.String())),
        mpn_patterns: Type.Optional(Type.Array(Type.String(), { description: "型号通配符，如 ['SRV05-4*']" })),
        net_patterns: Type.Optional(Type.Array(Type.String(), { description: "网名词边界锚点，如 ['CC1', 'CC2']" })),
      }),
      async execute(_toolCallId, params, signal) {
        const kind = params.kind ?? (params.body && !params.pitfall ? "guideline" : "pitfall");
        const canVerifyLesson = LESSON_VERIFIER_ROLES.has(AGENT_ROLE);
        const requestedTrust = typeof params.trust_level === "string" ? params.trust_level : undefined;
        const effectiveTrust = canVerifyLesson
          ? (requestedTrust ?? (kind === "guideline" ? "verified" : "candidate"))
          : "candidate";
        const clampedFrom =
          !canVerifyLesson && requestedTrust && requestedTrust !== "candidate" ? requestedTrust : undefined;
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
            trust_level: effectiveTrust,
            lcsc_ids: params.lcsc_ids ?? [],
            mpn_patterns: params.mpn_patterns ?? [],
            net_patterns: params.net_patterns ?? [],
          },
          15000,
          signal,
        )) as { ok?: boolean; [k: string]: unknown };
        if (result?.ok === true && clampedFrom) {
          result.note = `已自动以 trust_level="candidate" 落盘（当前角色 ${AGENT_ROLE} 无权直接签发 ${clampedFrom}，待 S4/P4 终审或主会话验收晋级）。`;
        }
        return asTextResult(result, result?.ok === false);
      },
    });
  }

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
        "检索本工程沉淀的常用物料记忆库（混合 RAG：FTS5 关键词 + 向量语义 + 精排）。" +
        (AGENT_ROLE === "selection" || AGENT_ROLE === "orchestrator" || AGENT_ROLE === "general"
          ? "检索本地私有已验证常用料（配合 query_parts_catalog 规划期快速摸底；selection 阶段在命中成熟方案/子电路后优先复用记忆库已核验料号，再按需用 search_parts(lcsc_ids: [...]) 核对实时库存与价格）。"
          : "用于复核已有物料的引脚、封装、验证状态与避坑笔记。") +
        "支持按封装、基础库、已验证等级过滤。",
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
          45000,
          signal,
        )) as { ok?: boolean };
        return asTextResult(result, result?.ok === false);
      },
    });
  }

  // 4. Fetch official PDF datasheet by C-number, MPN (auto vendor direct URLs), or explicit PDF URL (selection, library & general)
  if (AGENT_ROLE === "selection" || AGENT_ROLE === "library" || AGENT_ROLE === "general") {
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
            description: "可选：直接指定 PDF 下载链接（仅限 PDF 文件，支持不同直链独立缓存；读取 JSON/HTML/代码原文请改用 web_search(fetch_urls=[...])）",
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

  // 4.5 Unified multi-source web search & page fetch (selection, library, orchestrator auxiliary & general)
  if (AGENT_ROLE === "selection" || AGENT_ROLE === "library" || AGENT_ROLE === "orchestrator" || AGENT_ROLE === "general") {
    pi.registerTool({
      name: "web_search",
      label: "多源联网调研与网页抓取",
      description:
        AGENT_ROLE === "orchestrator"
          ? "辅助联网调研工具（意图路由：Gemini Search Grounding / Serper / 博查 / 智谱 / Tavily / DeepSeek / SearXNG → 免 Key 开源多源 Bing/Sogou/DuckDuckGo/Baidu/CSDN，支持 Jina Reader 正文补抓与硬件结果重排；仅在 query_parts_catalog / search_parts 无法覆盖的架构拓扑、第三方模块引脚尺寸、协议规范或应用笔记对比时补充使用）。可传 mode='module'|'datasheet'，可设 fetch_top=1~2 或传 fetch_urls 抓正文（淘宝/京东等登录墙站点会被自动拦截，请直接参考搜索引擎返回的富摘要或查立创开源/微雪Wiki/GitHub）。⚠️ 严禁用本工具抓取 PDF/数据手册链接（.pdf、datasheet 站点、application/octet-stream）：数据手册一律交由 selection 子会话用 fetch_datasheet + mcp__pdf_reader__ 逐页精读。fetch_urls 仅用于 HTML/文本页面。"
          : "一站式联网方案调研与网页正文提取（中英文意图智能路由：中文/模块查询优先 Gemini Grounding → 博查 → 智谱 → Serper → DeepSeek → Tavily → SearXNG → 免 Key Bing/Sogou/DuckDuckGo/Baidu/CSDN；英文/芯片手册查询优先 Gemini Grounding → Serper → Tavily → 博查 → 智谱 → DeepSeek → SearXNG → Bing/DuckDuckGo/Sogou/Baidu/CSDN，并内置硬件权威源重排、内容农场降权与 Jina Reader 渲染补抓）。适合查芯片方案对比、第三方模块引脚/尺寸、应用笔记与避坑经验；可传 mode='module'|'datasheet'，可设 fetch_top=1~2 或传 fetch_urls 抓取干净正文（淘宝/天猫/1688/京东等需登录站点会被直接拦截，请利用服务端富摘要或改查 oshwhub.com / waveshare / DFRobot Wiki / GitHub）。⚠️ 严禁用本工具抓取 PDF/数据手册链接（.pdf、datasheet 站点、application/octet-stream）：数据手册请一律改用 fetch_datasheet(pdf_url=...) 下载后配合 mcp__pdf_reader__ 按页精读。fetch_urls 仅用于 HTML/文本页面。",
      parameters: Type.Object({
        query: Type.Optional(
          Type.String({
            description: "搜索词（支持中英文与 site: 语法），例如 'SN74CBT3253 vs SN74CB3Q3253 QSD' 或 '微雪 0.96寸 OLED 模块 引脚 尺寸'",
          }),
        ),
        mode: Type.Optional(
          Type.Union([Type.Literal("auto"), Type.Literal("module"), Type.Literal("datasheet")], {
            description:
              "可选意图路由模式：'auto'（默认自动识别中英文与模块/芯片意图）、'module'（第三方模块引脚/尺寸/淘宝资料，优先中文富摘要源）、'datasheet'（英文芯片/数据手册发现，优先英文原厂权威源）",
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
            description:
              "直接抓取指定 1~3 个网页或原始文本/JSON/代码链接（如 GitHub raw .json/.h/.md，可不传 query 单独使用）；超长正文自动无损落盘至 .eda-agent/offload/web/ 并返回 saved_path，随后用 read(path, offset, limit) 分段读取。PDF 二进制链接请改用 fetch_datasheet",
          }),
        ),
        max_content_chars: Type.Optional(
          Type.Number({
            description: "单页内联预览最大字符数（默认 3500，最高 12000；超出部分会自动完整落盘至 saved_path 供 read 分段读取）",
            minimum: 500,
            maximum: 12000,
          }),
        ),
        engines: Type.Optional(
          Type.Array(Type.String(), {
            description:
              "可选指定搜索源，如 ['gemini_grounding']、['serper']、['bocha']、['zhipu']、['tavily']、['deepseek']、['searxng']、['bing']、['sogou']、['duckduckgo']、['baidu']、['csdn']；留空则自动按意图与优先级路由",
          }),
        ),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const result = (await postJson(
          "/api/web/search",
          {
            query: params.query,
            mode: params.mode,
            limit: params.limit ?? 5,
            fetch_top: params.fetch_top ?? 0,
            fetch_urls: params.fetch_urls,
            max_content_chars: params.max_content_chars,
            engines: params.engines,
            cwd: ctx.cwd,
          },
          45000,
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

  // 5.5 Subsession orchestration: dispatch / status / message / lock / handoff_to_pcb (orchestrator, pcb_floorplan & general)
  if (AGENT_ROLE === "orchestrator" || AGENT_ROLE === "pcb_floorplan" || AGENT_ROLE === "general") {
    pi.registerTool({
      name: "subsession",
      label: "子会话派发与门禁验收",
      description:
        "双主脑分级编排工具：\n" +
        "- **SCH 编排 (`orchestrator`)**：管理 SCH 子会话（`selection` / `library` / `script` / `audit`），验收锁定选型 (`lock`)；若锁定后的模块存在 `needs_build` 缺库器件，先派 `role='library'`（S2.5 按需建库专员，与 `script` 共享单画布锁）建库并回填 UUID 后再派 `script`；S4 `audit` 落盘 `.eda-agent/pcb-brief.yaml` 后，调用 `action='handoff_to_pcb'` 在侧边栏 PCB 分组下自动拉起同档独立顶层「PCB 编排」主会话交棒，随后 SCH 编排干净退场。\n" +
        "- **PCB 编排 (`pcb_floorplan`)**：在 Block-First PCB 域内直接管理下游子会话——并发派发局部异形成块 `role='pcb_layout'`（传 `module_id`）、派发沙箱终审与唯一落盘闸门 `role='pcb_review'`（传 `staged_id` 与 `brief`；若外部手绘图尚无 `pcb-brief.yaml` 也可派发 `role='audit'` 补建档）、`status` 查看子会话进度、`message` 发返工/纠偏指令（忙时自动 steer 介入）。\n" +
        "- 派发后请立即结束本轮等待自动回调，严禁循环轮询。",
      parameters: Type.Object({
        action:
          AGENT_ROLE === "pcb_floorplan"
            ? Type.Union(
                [
                  Type.Literal("dispatch"),
                  Type.Literal("status"),
                  Type.Literal("message"),
                  Type.Literal("close"),
                ],
                {
                  description:
                    "操作类型：dispatch（派发 pcb_layout / pcb_review 或缺失 brief 时的 project audit）、status（查子会话进度与回执，默认隐藏已关闭子会话）、message（向直属子会话发返工/跟进指令）、close（归档/关闭废弃或已完成子会话，避免污染列表）",
                },
              )
            : Type.Union(
                [
                  Type.Literal("dispatch"),
                  Type.Literal("handoff_to_pcb"),
                  Type.Literal("status"),
                  Type.Literal("message"),
                  Type.Literal("lock"),
                  Type.Literal("close"),
                ],
                {
                  description:
                    "操作类型：dispatch（派发子会话）、handoff_to_pcb（SCH 交棒 PCB：在 PCB 分组下新建独立顶层 PCB 编排主会话，SCH 编排随后退场）、status（查子会话进度与回执）、message（向直属子会话发返工/跟进指令）、lock（SCH 验收锁定选型）、close（归档/关闭废弃子会话）",
                },
              ),
        task_id: Type.Optional(
          Type.String({
            description: "dispatch(selection/library/script) 与 lock 必填：plan.yaml 中的任务 ID，如 T1-power；dispatch(audit/pcb_*) 与 handoff_to_pcb 可省略",
          }),
        ),
        role: Type.Optional(
          AGENT_ROLE === "orchestrator"
            ? Type.Union(
                [
                  Type.Literal("selection"),
                  Type.Literal("library"),
                  Type.Literal("script"),
                  Type.Literal("audit"),
                ],
                {
                  description:
                    "dispatch 必填：SCH 子会话角色（selection S2 选型 / library S2.5 按需建库 / script S3 画图 / audit S4 终审与建档；向 PCB 交棒请直接用 action='handoff_to_pcb'）",
                },
              )
            : AGENT_ROLE === "pcb_floorplan"
              ? Type.Union(
                  [Type.Literal("pcb_layout"), Type.Literal("pcb_review"), Type.Literal("audit")],
                  {
                    description:
                      "dispatch 必填：PCB 子会话角色（pcb_layout 局部异形成块 / pcb_review 沙箱终审与唯一落盘闸门 / audit 仅在外部手绘图缺 pcb-brief.yaml 时补建档）",
                  },
                )
              : Type.Union(
                  [
                    Type.Literal("selection"),
                    Type.Literal("library"),
                    Type.Literal("script"),
                    Type.Literal("audit"),
                    Type.Literal("pcb_floorplan"),
                    Type.Literal("pcb_layout"),
                    Type.Literal("pcb_review"),
                  ],
                  {
                    description:
                      "dispatch 必填：派发角色（SCH 侧：selection / library / script / audit；PCB 侧：pcb_layout / pcb_review；SCH 向 PCB 交棒用 action='handoff_to_pcb'）",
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
              "dispatch / handoff_to_pcb 可选：补充约束、用户偏好、关键设计摘要、推荐板框信息或位号起始建议",
          }),
        ),
        target_page: Type.Optional(
          Type.String({ description: "dispatch(script/audit) 可选：目标原理图页名称，如 P1_Power_USB" }),
        ),
        rework: Type.Optional(
          Type.Boolean({
            description:
              "dispatch / handoff_to_pcb 可选：设为 true 允许针对已完成/已锁定/超80轮旧子会话或中断任务新开干净会话返工",
          }),
        ),
        ...(AGENT_ROLE !== "orchestrator"
          ? {
              module_id: Type.Optional(
                Type.String({ description: "dispatch(pcb_layout) 必填：绑定的 PCB 模块拼块 ID（如 T1-power / T2-mcu / T3-io）" }),
              ),
              staged_id: Type.Optional(
                Type.String({ description: "dispatch(pcb_review) 推荐：由 eda_pcb_block_pack 生成的待审沙箱暂存单 ID" }),
              ),
              refs: Type.Optional(
                Type.Array(Type.String(), {
                  description: "dispatch(pcb_layout) 可选：显式指定该拼块负责的器件位号清单（拆分模块或自定义 module_id 时使用）",
                }),
              ),
              ...(LEGACY_PCB_GATES || AGENT_ROLE === "general"
                ? {
                    dispatch_epoch: Type.Optional(
                      Type.Number({ description: "仅旧版兼容：工单代次标识" }),
                    ),
                    region_box: Type.Optional(
                      Type.Object(
                        {
                          x: Type.Optional(Type.Number()),
                          y: Type.Optional(Type.Number()),
                          w: Type.Optional(Type.Number()),
                          h: Type.Optional(Type.Number()),
                          minXMm: Type.Optional(Type.Number()),
                          minYMm: Type.Optional(Type.Number()),
                          maxXMm: Type.Optional(Type.Number()),
                          maxYMm: Type.Optional(Type.Number()),
                        },
                        { description: "仅旧版兼容：参考目标区域尺寸提示（mm）" },
                      ),
                    ),
                  }
                : {}),
            }
          : {}),
        session_id: Type.Optional(
          Type.String({ description: "message / close 必填：目标子会话 ID（可从 status 获取）" }),
        ),
        prompt: Type.Optional(
          Type.String({ description: "message 必填：发给子会话的返工/补充指令" }),
        ),
        reason: Type.Optional(
          Type.String({ description: "close 可选：归档关闭原因说明（如「已回退工程并重开新终审」）" }),
        ),
        force: Type.Optional(
          Type.Boolean({ description: "close 可选：目标子会话仍在 working/awaiting 时是否强制中止并关闭，默认 false" }),
        ),
        include_closed: Type.Optional(
          Type.Boolean({ description: "status 可选：是否同时返回已 close 归档的历史子会话，默认 false" }),
        ),
        provider: Type.Optional(
          Type.String({ description: "dispatch / handoff_to_pcb 可选：临时覆盖角色默认 Provider" }),
        ),
        model: Type.Optional(
          Type.String({ description: "dispatch / handoff_to_pcb 可选：临时覆盖角色默认 Model ID" }),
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
            rework: params.rework,
            module_id: params.module_id,
            dispatch_epoch: params.dispatch_epoch,
            staged_id: params.staged_id,
            refs: params.refs,
            region_box: params.region_box,
            session_id: params.session_id,
            prompt: params.prompt,
            reason: params.reason,
            force: params.force,
            include_closed: params.include_closed,
            provider: params.provider,
            model: params.model,
          },
          45000,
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
                Type.String({ description: "单页审计（audit_scope='page'）单任务页必填（多任务页改传 task_ids）；全工程审计可省略" }),
              ),
              task_ids: Type.Optional(
                Type.Array(Type.String(), {
                  description: "单页审计（audit_scope='page'）关联多个任务模块时必填，如 ['T1-power', 'T2-mcu']（用于精准作用域晋级与子电路收割）",
                }),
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
          : AGENT_ROLE === "script"
            ? Type.Object({
                task_id: Type.String({
                  description: "必填：plan.yaml 中的任务 ID，如 T1-power",
                }),
                summary: Type.Optional(
                  Type.String({ description: "简明施工与回读验收摘要（finalize=true 时推荐必填）" }),
                ),
                design_md: Type.Optional(
                  Type.String({
                    description:
                      "可选：要追加到 modules/<task_id>/design.md 末尾的详细施工与回读自检记录（严禁覆写正文或修改 circuit.yaml）",
                  }),
                ),
                write_mode: Type.Optional(
                  Type.Union([Type.Literal("append")], {
                    description: "施工记录固定追加写入（append），绝不覆写选型正文",
                  }),
                ),
                finalize: Type.Optional(
                  Type.Boolean({
                    description: "是否标记任务 completed 并自动唤醒主会话：默认 true；分段追加时传 false",
                  }),
                ),
              })
            : AGENT_ROLE === "orchestrator"
              ? Type.Object({
                  task_id: Type.String({
                    description: "必填：plan.yaml 中的任务 ID，如 T1-power",
                  }),
                  summary: Type.Optional(Type.String({ description: "简明修订摘要（finalize=true 时推荐必填）" })),
                  circuit_yaml: Type.Optional(
                    Type.String({
                      description:
                        "符合 CircuitYamlSchema 的 YAML 1.2 文本或分片（支持 finalize=false 分步暂存；finalize=true 时若已暂存可省略）",
                    }),
                  ),
                  design_md: Type.Optional(
                    Type.String({
                      description: "Markdown 设计说明或分片（支持 finalize=false 分步暂存）",
                    }),
                  ),
                  write_mode: Type.Optional(
                    Type.Union([Type.Literal("replace"), Type.Literal("append")], {
                      description: "单文件写入模式：'replace'（覆盖，默认）或 'append'（末尾追加）",
                    }),
                  ),
                  finalize: Type.Optional(
                    Type.Boolean({
                      description: "是否执行最终校验并保持原任务状态：默认 true；分步写大文件时先传 false 暂存",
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
                    { description: "S2 正式交付推荐：传入 eda_sch_electrical_verify 签发的同版 reportId（供下游 S4 收割验证复用）" },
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
        const unfinished = params.finalize !== false && await script?.beforeSubmit({ cwd: ctx.cwd, signal });
        if (unfinished) return asTextResult(unfinished, true);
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
            ...(Array.isArray(params.task_ids) && params.task_ids.length > 0
              ? { task_ids: params.task_ids.filter((x): x is string => typeof x === "string" && x.trim().length > 0) }
              : {}),
            role: AGENT_ROLE,
            circuit_yaml: params.circuit_yaml,
            design_md: params.design_md,
            report_md: params.report_md,
            audit_scope: params.audit_scope,
            target_page: params.target_page,
            verdict: params.verdict,
            summary: typeof params.summary === "string" ? params.summary : "",
            write_mode:
              AGENT_ROLE === "script"
                ? "append"
                : params.write_mode === "append"
                  ? "append"
                  : "replace",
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
  }

  if (AGENT_ROLE === "audit" || AGENT_ROLE === "pcb_handoff" || AGENT_ROLE === "general") {
    pi.registerTool({
      name: "eda_pcb_handoff_scan",
      label: "扫描原理图契约与 PCB 网表以生成交接档案（S4）",
      description:
        "S4 PCB 交接建档专用只读扫描工具：自动检测工程是否已有 `.eda-agent/plan.yaml` 与 `circuit.yaml`（路径 A），并与当前 PCB 实体网表对比差异；若为人工手绘原理图（路径 B），则提取全板主件/IC、共享电源轨退耦电容歧义清单、阻容外围连接与按优先级排序的网络信号初步分类。绝不修改画布。",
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
          45000,
          signal,
        )) as { ok?: boolean };
        return asTextResult(result, result?.ok === false);
      },
    });

    pi.registerTool({
      name: "eda_pcb_save_brief",
      label: "校验并落盘 PCB 交接契约 (pcb-brief.yaml + .md)",
      description:
        "按 PcbBriefSchema (pcb-brief/v1) 强类型校验并落盘 `.eda-agent/pcb-brief.yaml` 与 `.eda-agent/pcb-brief.md`（供 PCB Block-First 规划、局部成块与终审对账使用）。⚠️ 强烈推荐直接传结构化 JSON 对象参数 `brief`（服务端自动序列化为合法 YAML，彻底避免手写长 YAML 缩进错误）；也兼容传 `brief_yaml`。精确顶层字段（勿自造未定义顶层键，额外说明写进 `notes`）：\n" +
        "- schema_version?: 'pcb-brief/v1'\n" +
        "- source: 'agent_contract' | 'human_schematic' | 'hybrid'（必须是枚举字符串，非对象！）\n" +
        "- project_name: string（必填）, pcb_id?: string, dnp_refs?: string[], notes?: string\n" +
        "- modules: [{ id, name, role?, archetype?: 'ic_star'|'passive_array'|'power_loop'|'hybrid_bank', anchor_refs: string[], refs: string[], dnp_refs?: string[], power_domains?: string[], layout_guidelines?: (string | { lesson_id?, rule })[], isolation_note?, summary? }]\n" +
        "- nets: [{ name, signal_class: 'clock'|'diff_pair'|'analog_sensitive'|'rf'|'power_rail'|'power_gnd'|'high_speed'|'reset_ctrl'|'gpio'|'misc', priority: 'critical'|'high'|'normal'|'low', module_ids?: string[], source_pin?, sink_pins?: string[], current_ma?, trace_width_mm?, clearance_mm?, diff_peer?, route_note? }]\n" +
        "- decoupling_and_peripherals: [{ ref, value?, role: 'decoupling'|'series'|'pullup'|'pulldown'|'rc_filter'|'bias'|'feed'|'termination'|'other', target_ic, target_pin?, target_pin_name?, net(必填), return_net?, priority_near?, dnp?, verified: boolean, uncertain_reason? }]\n" +
        "- pin_functions?: [{ ref, pin, name, net?, note? }]\n" +
        "- uncertain_items?: [{ id, target(必填), question(必填), candidates?: string[], resolved_answer?, verified: boolean }]",
      parameters: Type.Object({
        brief: Type.Optional(
          Type.Record(Type.String(), Type.Any(), {
            description:
              "推荐：符合 PcbBriefSchema (pcb-brief/v1) 的结构化 JSON 对象（与 brief_yaml 二选一，优先使用本参数避免手写 YAML 缩进错误）",
          }),
        ),
        brief_yaml: Type.Optional(
          Type.String({
            description:
              "兼容：符合 PcbBriefSchema (pcb-brief/v1) 的 YAML 1.2 字符串（与 brief 二选一）",
          }),
        ),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        if (!params.brief && !(typeof params.brief_yaml === "string" && params.brief_yaml.trim())) {
          return asTextResult({ ok: false, error: "缺少必填参数：请提供结构化对象 `brief`（推荐）或 `brief_yaml`" }, true);
        }
        const result = (await postJson(
          "/api/eda/pcb/handoff/save",
          {
            cwd: ctx.cwd,
            ...(params.brief ? { brief: params.brief } : {}),
            ...(params.brief_yaml ? { brief_yaml: params.brief_yaml } : {}),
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

  // Shared V4 PCB board partition identity schema (used across local preview, floorplan, reconcile, gate & passive-array tools)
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

  // 8.5 Legacy Macro-First Local Inspection/Voxel Tools (hidden from Block-First roles to eliminate context pollution!)
  if (
    AGENT_ROLE === "general" ||
    (LEGACY_PCB_GATES && (AGENT_ROLE === "pcb_layout" || AGENT_ROLE === "pcb_review"))
  ) {
    pi.registerTool({
      name: "eda_pcb_inspect_selection",
      label: "读取当前 PCB 局部选区快照与 Micro/Micro-Judge 体检（只读）",
      description:
        "只读采集 PCB 局部布局沙盒快照并默认启用 **`Micro + Micro-Judge + Rust RELAXED + ROUTE3D` 真布线 PK** 生成 live `ticket`、最优初始摆件方案、`micro_summary`（含 Corridor-NMS Top-2 多样化候选对比）、`micro_judge`（8 类硬件缺陷逐器件定位）与预览图（自动灌入 `.eda-agent/pcb-brief.yaml` 与 `.eda-agent/pcb-constraints.yaml`），绝不修改画布。" +
        "**在 P2 `pcb_layout` 绑定工单会话中，默认自动按绑定 `module_id` 锁定工单取件并在 `region_box` 内合法化（免人工框选！）；若主件尚在板框外，会自动读取 `.eda-agent/pcb-floorplan.yaml` 目标坐标做虚拟预落位并排外围，多主件模块传 `anchor_ref` 逐个预览。在已有 `ticket` 上可传 `candidate_label` 零重算一键切换 Corridor-NMS 备选候选或 `relaxed_bumper`，也可传 `micro_tier: 'turbo'` / `judge_mode: 'copper'` 难板重抽！**",
      parameters: Type.Object({
        session: Type.Optional(Type.String({ description: "可选：多窗口时指定嘉立创会话 ID" })),
        ticket: Type.Optional(
          Type.String({
            description:
              "可选：工作台已有 live ticket 时务必传入以复用实时快照（传 candidate_label 可零重算切候选，传 micro_tier/judge_mode/layout_mode 可按新档位重抽）",
          }),
        ),
        module_id: Type.Optional(
          Type.String({
            description:
              "可选：V4 P2 目标模块工单 ID（绑定工单会话默认自动使用 BOUND_MODULE_ID，免人工框选画布）",
          }),
        ),
        anchor_ref: Type.Optional(
          Type.String({
            description:
              "可选：多主件模块内指定聚焦的单个主件/锚点位号（如 'U1'、'J1'、'U3'、'Y1'），留空自动选模块主锚点",
          }),
        ),
        dispatch_epoch: Type.Optional(
          Type.Number({
            description: "可选：派发代次（绑定工单会话默认自动使用 BOUND_DISPATCH_EPOCH）",
          }),
        ),
        ...(AGENT_ROLE !== "pcb_review"
          ? {
              layout_mode: Type.Optional(
                Type.Union([Type.Literal("relaxed"), Type.Literal("compact")], {
                  description: "可选：局部排布模式，默认 'relaxed'（自动启用 Micro + Micro-Judge + Rust RELAXED 闭环）",
                }),
              ),
              micro_tier: Type.Optional(
                Type.Union([Type.Literal("auto"), Type.Literal("fast"), Type.Literal("turbo")], {
                  description: "可选：Micro 档位，默认 'auto'（难板自动升 turbo K=12 + DoMinO 阻尼投影；可显式指定 'fast' 或 'turbo'）",
                }),
              ),
              judge_mode: Type.Optional(
                Type.Union([Type.Literal("balanced"), Type.Literal("copper")], {
                  description: "可选：Micro-Judge 裁判档位，默认 'balanced'（均衡 v2.6），极端高密铜线可传 'copper'（v2.7-ListCal）",
                }),
              ),
              candidate_label: Type.Optional(
                Type.String({
                  description:
                    "可选（必须配合已有 ticket）：零重算一键切换到 micro_summary.candidates_compact 中的备选方案（如 Corridor-NMS 第 2 套 'micro_fast_nms2_k3' 或 'relaxed_bumper'），切换后会返回新 ticket",
                }),
              ),
            }
          : {}),
        cwd: Type.Optional(Type.String({ description: "可选：工程根目录，默认当前工作区" })),
        identity: pcbIdentitySchema,
        use_canvas_selection: Type.Optional(
          Type.Boolean({
            description: "可选（默认 false）：仅当需强制按画布人工框选而不是按锁定工单取件时设为 true",
          }),
        ),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const effectiveModuleId =
          params.module_id?.trim() || (AGENT_ROLE === "pcb_layout" && BOUND_MODULE_ID ? BOUND_MODULE_ID : undefined);
        const effectiveDispatchEpoch =
          params.dispatch_epoch ?? (AGENT_ROLE === "pcb_layout" ? BOUND_DISPATCH_EPOCH : undefined);
        const result = (await postJson(
          "/api/eda/pcb/inspect-selection",
          {
            session: params.session,
            ticket: params.ticket,
            cwd: params.cwd ?? ctx.cwd,
            ...(params.identity ? { identity: params.identity } : {}),
            ...(effectiveModuleId ? { module_id: effectiveModuleId } : {}),
            ...(params.anchor_ref?.trim() ? { anchor_ref: params.anchor_ref.trim() } : {}),
            ...(effectiveDispatchEpoch !== undefined ? { dispatch_epoch: effectiveDispatchEpoch } : {}),
            ...(AGENT_ROLE !== "pcb_review" && params.layout_mode ? { layout_mode: params.layout_mode } : {}),
            ...(AGENT_ROLE !== "pcb_review" && params.micro_tier ? { micro_tier: params.micro_tier } : {}),
            ...(AGENT_ROLE !== "pcb_review" && params.judge_mode ? { judge_mode: params.judge_mode } : {}),
            ...(AGENT_ROLE !== "pcb_review" && typeof params.candidate_label === "string" && params.candidate_label.trim()
              ? { candidate_label: params.candidate_label.trim() }
              : {}),
            ...(params.use_canvas_selection === true ? { use_canvas_selection: true } : {}),
            source_session_id: process.env.EDA_SESSION_ID,
          },
          60000,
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

    pi.registerTool({
      name: "eda_pcb_voxel_map",
      label: "3D 体素语义字符矩阵查看（多铜层）",
      description:
        "由 Rust 2-mil 三维体素网格实时降采样导出 0.5mm 宏观多铜层（L1 Top / L2 Bottom / Inner）ASCII 字符矩阵、器件符号坐标对照表、未连通线路告警 (!)、全层可打孔空位 (v) 以及当前 `Micro-Judge` 8 类硬件缺陷定位。比连续毫米浮点坐标更直观，方便规划器件挪格、走线走廊与过孔换层。严格只读，不写板。",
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
  }

  if (AGENT_ROLE === "general" || (LEGACY_PCB_GATES && AGENT_ROLE === "pcb_layout")) {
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
        "基于 eda_pcb_inspect_selection 返回的 ticket，在非华容道自由沙盒中试算 move / rotate / swap / batch（最多 3 步）编辑操作：中间步骤允许临时与邻件重叠（会正常落位、渲染新图并返回 pending_collisions 提示与推荐空位），且自动附带毫秒级 `Micro-Judge` 微裁判前后对比（`score_delta`、已消除/新增的 8 类硬件缺陷位号）；你可以继续串联 chain_from_proposal_id 把邻件挪开；收尾前把 pending_collisions 清零（ready_to_adopt=true）后再做 M4b 补引线核验与工作台一键采纳（全程零写板）。",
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
      name: "eda_pcb_voxel_plan",
      label: "3D 网格摆件微调与布线走廊/过孔规划",
      description:
        "与 eda_pcb_voxel_map 三维字符矩阵直接联动的离散规划工具：1) 按矩阵格点 (dcol/drow 或 col/row) 挪动/旋转外围器件（非华容道，中间可暂叠再消碰），挪件后自动执行毫秒级 `Micro-Judge` 微裁判并回报 `score_delta` 与 8 类硬件缺陷（消除/新增/残留位号）；2) 在三维数组上为指定网络涂走线走廊 (corridor)、指定过孔点 (via) 或局部禁布区 (keepout)，Rust 2-mil 路由器即时重算铜线并回传最新矩阵，同时把走廊同步到工作台。⚠️ 建议分小步调用：先用 part_moves（每次 2~5 颗件）完成摆件消碰，再单独一次传 route_hints 涂走廊/过孔，避免单次混塞超长 JSON。",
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
        cell_mm: Type.Optional(
          Type.Number({ description: "可选：网格步长 (mm)，范围 0.25~2.0，默认 0.5（需与 eda_pcb_voxel_map 保持一致）" }),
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
            ...(params.cell_mm !== undefined ? { cell_mm: params.cell_mm } : {}),
            reason: params.reason,
            source_session_id: process.env.EDA_SESSION_ID || undefined,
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
      label: "导出 P2 → P3 压缩模块交接摘要",
      description:
        "将当前局部模块的已定型几何占区（occupied_bbox_mm）、外引出口坐标/方向/信号类/优先级（exit_ports）、局部连线状态及人工锁定备注压缩落盘到 `.eda-agent/pcb-modules/<module_id>.yaml`（30~60 行 YAML），供 P3 整板跨模组连线消费，杜绝上下文膨胀。",
      parameters: Type.Object({
        ticket: Type.Optional(Type.String({ description: "来自 eda_pcb_inspect_selection 的票据（留空时自动只读采集当前选区）" })),
        session: Type.Optional(Type.String({ description: "可选：无 ticket 时指定嘉立创窗口 ID" })),
        module_id: Type.Optional(Type.String({ description: "模块 ID（留空时自动按主件反查 pcb-brief.yaml 或生成 mod_<ref>）" })),
        include_copper: Type.Optional(Type.Boolean({ description: "是否附带执行一次 M4b 只读补线统计，默认 false" })),
        human_notes: Type.Optional(Type.Array(Type.String(), { description: "附加给 P3 的关键备注（如禁布/特殊回流要求）" })),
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
    const canWriteFullConstraints = AGENT_ROLE === "pcb_layout" || AGENT_ROLE === "general";
    const canWriteDesignConstraints = AGENT_ROLE === "pcb_floorplan";
    const canWriteAny = canWriteFullConstraints || canWriteDesignConstraints;
    pi.registerTool({
      name: "eda_pcb_constraints",
      label: canWriteFullConstraints
        ? "读写工程持久化 PCB 约束 (pcb-constraints.yaml)"
        : canWriteDesignConstraints
          ? "读写工程非锁 PCB 设计约束与线宽/留空规则 (pcb-constraints.yaml)"
          : "只读查询工程持久化 PCB 约束 (pcb-constraints.yaml)",
      description: canWriteFullConstraints
        ? "读写 `.eda-agent/pcb-constraints.yaml`（严禁删除或覆写已存在的 source='human' 人工锁定件或人工规则）：持久化锁定件（locked_refs）、器件四边装配留空（assembly_clearances，edges_mm 为 [上,右,下,左] 0~100 mm，同位号多条自动按边取最大合并，建议直接写单条合并值如 [2,2,2,12]）、受保护关键出口（protected_exits）、优先近脚（priority_targets）、脚名覆写（pin_name_overrides）与按网络/通配的线宽/间距/阻抗规则（net_rules）。"
        : canWriteDesignConstraints
          ? "读取 `.eda-agent/pcb-constraints.yaml` 全部约束，并支持 upsert/remove 除 `locked_refs` 外的全部非人工设计约束：器件四边装配留空（assembly_clearances，edges_mm 为 [上,右,下,左] 0~100 mm，支持插拔空间如 12mm，同位号建议直接合并写单条如 [2,2,2,12]）、网络线宽/间距/阻抗规则（net_rules）、受保护关键出口（protected_exits）、优先近脚（priority_targets）与脚名覆写（pin_name_overrides）；严禁触碰 locked_refs 或覆写已有 source='human' 条目。"
          : "只读查询 `.eda-agent/pcb-constraints.yaml`：查看人工锁定件（locked_refs）、装配留空（assembly_clearances）、受保护出口、优先近脚与网络线宽/阻抗规则（net_rules），确保规划/审单不触碰人工锁。",
      parameters: Type.Object({
        action: canWriteAny
          ? Type.Union([Type.Literal("read"), Type.Literal("upsert"), Type.Literal("remove")], {
              description: canWriteFullConstraints
                ? "操作类型：read 读取；upsert 合并写入；remove 删除指定非人工条目"
                : "操作类型：read 读取全部约束；upsert/remove 读写非人工设计约束（禁止 locked_refs）",
            })
          : Type.Literal("read", {
              description: "当前角色仅允许只读查询（read）",
            }),
        ...(canWriteFullConstraints
          ? {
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
            }
          : {}),
        ...(canWriteAny
          ? {
              assembly_sides: Type.Optional(
                Type.Union([Type.Literal("single_top"), Type.Literal("double_sided")], {
                  description:
                    "贴片面别策略：single_top（仅顶面贴片）或 double_sided（允许双面贴片，自动解锁背面去耦/阻容翻面与底面次要块）",
                }),
              ),
              default_via_hole_mm: Type.Optional(
                Type.Number({
                  description:
                    "整板默认过孔钻孔内径 mm（0.10~3.00，如嘉立创 2 层免费标准推荐 0.30、4/6/8 层紧凑推荐 0.20、4+层工艺极限 0.15；未设时默认 0.30）",
                }),
              ),
              default_via_diameter_mm: Type.Optional(
                Type.Number({
                  description:
                    "整板默认过孔外径/焊盘 mm（0.20~4.00，须至少比内径大 0.10 mm；如 0.30/0.60、0.30/0.50、0.20/0.40、0.20/0.35、0.15/0.25；未设时默认 0.60）",
                }),
              ),
              default_via: Type.Optional(
                Type.Boolean({
                  description: "仅 action=remove 时传入 true，用于清除整板默认过孔内外径配置并恢复 0.30/0.60 mm 默认值",
                }),
              ),
              assembly_clearances: Type.Optional(
                Type.Union(
                  [
                    Type.Array(
                      Type.Object({
                        ref: Type.String(),
                        edges_mm: Type.Tuple([Type.Number(), Type.Number(), Type.Number(), Type.Number()], {
                          description: "四边留空 [上, 右, 下, 左]（单位 mm，范围 0~100，按器件 0° 姿态；同一位号建议合并写单条如 [2,2,2,12]）",
                        }),
                        source: Type.Optional(Type.Union([Type.Literal("agent"), Type.Literal("circuit"), Type.Literal("human")])),
                        reason: Type.Optional(Type.String()),
                      }),
                    ),
                    Type.Array(Type.String({ description: "action=remove 时传入待删除装配留空的位号列表" })),
                  ],
                  { description: "器件四边装配/插拔留空约束（0~100 mm）" },
                ),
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
                    source: Type.Optional(Type.Union([Type.Literal("agent"), Type.Literal("circuit"), Type.Literal("human")])),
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
                      source: Type.Optional(Type.Union([Type.Literal("agent"), Type.Literal("circuit"), Type.Literal("human")])),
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
                    source: Type.Optional(Type.Union([Type.Literal("brief"), Type.Literal("schematic"), Type.Literal("human")])),
                  }),
                ),
              ),
              net_rules: Type.Optional(
                Type.Union(
                  [
                    Type.Array(
                      Type.Object({
                        net: Type.String({ description: "精确网络名或通配模式（如 VBUS_5V / VBUS* / USB_D* / *）" }),
                        width_mm: Type.Optional(Type.Number({ description: "可选目标线宽 mm（默认信号 0.15，逻辑电源 ≤0.5A 用 0.25~0.30，大电流 ≥1A 才设 0.5~1.0；GND 严禁在 net_rules 锁死粗线宽，2层靠铺铜+0.15~0.25短桥/过孔，4+层靠内层平面；仅改过孔内外径时可省略）" })),
                        clearance_mm: Type.Optional(Type.Number({ description: "可选安全间距 mm（默认 0.15）" })),
                        impedance_ohm: Type.Optional(Type.Number({ description: "可选单端/差分阻抗目标（Ω，如 50 / 90 / 100）" })),
                        diff_gap_mm: Type.Optional(Type.Number({ description: "可选差分线对内间距 mm" })),
                        via_hole_mm: Type.Optional(Type.Number({ description: "可选按网络/通配指定过孔钻孔内径 mm（如信号 0.20、大电流电源 0.30~0.40）" })),
                        via_diameter_mm: Type.Optional(Type.Number({ description: "可选按网络/通配指定过孔外径 mm（须至少比内径大 0.10 mm，如 0.35/0.40/0.60/0.80）" })),
                        source: Type.Optional(Type.Union([Type.Literal("agent"), Type.Literal("brief"), Type.Literal("human")])),
                        reason: Type.Optional(Type.String({ description: "可选工程依据（如 2A 载流 / USB 90Ω 差分 / JLC 4层 0.20/0.35 过孔）" })),
                      }),
                    ),
                    Type.Array(Type.String({ description: "action=remove 时传入待删除的 net 模式名列表" })),
                  ],
                  { description: "按网络或通配符配置线宽/间距/阻抗/过孔内外径规则（upsert 传对象数组；remove 传字符串数组）" },
                ),
              ),
            }
          : {}),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        if (params.action !== "read") {
          if (!canWriteAny) {
            return asTextResult({ ok: false, error: `角色 ${AGENT_ROLE} 仅允许只读查询 pcb-constraints.yaml` }, true);
          }
          if (canWriteDesignConstraints && (params as Record<string, unknown>).locked_refs !== undefined) {
            return asTextResult(
              { ok: false, error: "pcb_floorplan 禁止修改 locked_refs（人工/器件锁定清单），仅允许读写非锁设计约束" },
              true,
            );
          }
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

  // 8.6 Legacy Macro-First Topology / Floorplan / Digest / Trunk Tools (hidden from Block-First roles!)
  if (
    AGENT_ROLE === "general" ||
    (LEGACY_PCB_GATES && (AGENT_ROLE === "pcb_floorplan" || AGENT_ROLE === "pcb_review"))
  ) {
    pi.registerTool({
      name: "eda_pcb_topology_matrix",
      label: "计算模块间耦合矩阵、电源树与宏观交叉热点（P1）",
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
      label: "打包加载 P2 压缩模块边界摘要（P3）",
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

  if (AGENT_ROLE === "general" || (LEGACY_PCB_GATES && AGENT_ROLE === "pcb_floorplan")) {
    pi.registerTool({
      name: "eda_pcb_floorplan_preview",
      label: "几何核验整板分区与主件宏观落位预览（P1）",
      description:
        "按 PcbFloorplanSchema (pcb-floorplan/v1) 校验拟定的整板规划方案：检查分区是否超板框/同层重叠、主件是否超边距或中心距过近，并量化对比规划前后的跨模块宏观交叉数与加权曼哈顿长度。纯只读预览，不写画布。推荐直接传结构化 JSON 对象 `floorplan`（免手写 YAML 缩进错误）。\n" +
        "精确顶层字段：{ schema_version?: 'pcb-floorplan/v1', board_outline_mm?: { width, height, min_x?, min_y?, max_x?, max_y? }, power_tree?: [{ rail, from_ref, to_refs[], max_current_ma?, note? }], zones: [{ module_id, label, x_mm, y_mm, width_mm, height_mm, layer?: 'top'|'bottom'|'both', keepout_note? }], anchors: [{ ref, module_id, x_mm, y_mm, rotation_deg?, layer?: 'top'|'bottom', fixed?, rationale? }], inter_module_flows?: [{ from_module, to_module, nets[], signal_class?, preferred_corridor?, note? }], notes? }",
      parameters: Type.Object({
        use_latest_draft: Type.Optional(
          Type.Boolean({
            description: "快捷推荐：设为 true 直接核验当前板卡最新一次 eda_pcb_floorplan_draft 合成的 suggestedFloorplan（无需重复手抄长 YAML）",
          }),
        ),
        notes: Type.Optional(
          Type.String({
            description: "可选：覆盖或补充规划备注（配合 use_latest_draft=true 使用）",
          }),
        ),
        floorplan: Type.Optional(
          Type.Record(Type.String(), Type.Any(), {
            description: "推荐：符合 PcbFloorplanSchema (pcb-floorplan/v1) 的结构化 JSON 对象（与 use_latest_draft / floorplan_yaml 三选一）",
          }),
        ),
        floorplan_yaml: Type.Optional(
          Type.String({
            description: "兼容：符合 PcbFloorplanSchema (pcb-floorplan/v1) 的完整 YAML 文本",
          }),
        ),
        session: Type.Optional(Type.String({ description: "可选：结合实板板框与现状主件坐标做前后交叉对比" })),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        if (
          params.use_latest_draft !== true &&
          !params.floorplan &&
          !(typeof params.floorplan_yaml === "string" && params.floorplan_yaml.trim())
        ) {
          return asTextResult(
            { ok: false, error: "缺少必填参数：请提供 `use_latest_draft=true`、`floorplan`（推荐）或 `floorplan_yaml`" },
            true,
          );
        }
        const result = (await postJson(
          "/api/eda/pcb/floorplan/preview",
          {
            cwd: ctx.cwd,
            ...(params.use_latest_draft === true ? { use_latest_draft: true } : {}),
            ...(typeof params.notes === "string" && params.notes.trim() ? { notes: params.notes.trim() } : {}),
            ...(params.floorplan ? { floorplan: params.floorplan } : {}),
            ...(params.floorplan_yaml ? { floorplan_yaml: params.floorplan_yaml } : {}),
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
        "在几何核验无阻断冲突且用户确认方案后，将整板电源树、模块分区、主件宏观坐标与跨区通信走廊落盘到 `.eda-agent/pcb-floorplan.yaml` 与 `.eda-agent/pcb-floorplan.md`，供 P2 局部布局与 P3 跨模组连线共同遵循。支持传 `use_latest_draft: true` 直接采纳最新 `eda_pcb_floorplan_draft` 合成的 `suggestedFloorplan`（免手抄长 YAML），或直接传结构化 JSON 对象 `floorplan`。",
      parameters: Type.Object({
        use_latest_draft: Type.Optional(
          Type.Boolean({
            description: "快捷推荐：设为 true 直接采纳本工作区最新一次 eda_pcb_floorplan_draft 自动合成的 suggestedFloorplan 并落盘",
          }),
        ),
        notes: Type.Optional(
          Type.String({ description: "可选：与 use_latest_draft=true 联用时补充全局规划备注" }),
        ),
        floorplan: Type.Optional(
          Type.Record(Type.String(), Type.Any(), {
            description: "推荐：符合 PcbFloorplanSchema (pcb-floorplan/v1) 的结构化 JSON 对象（与 use_latest_draft / floorplan_yaml 三选一）",
          }),
        ),
        floorplan_yaml: Type.Optional(
          Type.String({
            description: "兼容：符合 PcbFloorplanSchema (pcb-floorplan/v1) 的完整 YAML 文本",
          }),
        ),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        if (
          params.use_latest_draft !== true &&
          !params.floorplan &&
          !(typeof params.floorplan_yaml === "string" && params.floorplan_yaml.trim())
        ) {
          return asTextResult(
            { ok: false, error: "缺少必填参数：请提供 `use_latest_draft: true`、`floorplan`（推荐）或 `floorplan_yaml`" },
            true,
          );
        }
        const result = (await postJson(
          "/api/eda/pcb/floorplan/save",
          {
            cwd: ctx.cwd,
            ...(params.use_latest_draft === true ? { use_latest_draft: true } : {}),
            ...(typeof params.notes === "string" && params.notes.trim() ? { notes: params.notes.trim() } : {}),
            ...(params.floorplan ? { floorplan: params.floorplan } : {}),
            ...(params.floorplan_yaml ? { floorplan_yaml: params.floorplan_yaml } : {}),
          },
          20000,
          signal,
        )) as { ok?: boolean };
        return asTextResult(result, result?.ok === false);
      },
    });

    pi.registerTool({
      name: "eda_pcb_trunk_route_preview",
      label: "基于压缩模块摘要规划跨模组主干信号与电源干线（P3 只读）",
      description:
        "仅消费 P2 产出的压缩模块出口摘要与占区包络，按信号优先级（时钟/差分/模拟 > 电源干线 > 低速）绕开异模块占区规划跨模组主干走廊、自动分配换层过孔坐标并暴露受阻出口，同时落盘 `.eda-agent/pcb-trunk-summary.yaml` 供 P4 终审。严格只读预览，绝不静默写铜。",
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

  // 8.7 P4 PCB Final Review & Full-Board Audit Tool (pcb_review & general — strictly read-only + report output)
  if (AGENT_ROLE === "general" || (LEGACY_PCB_GATES && AGENT_ROLE === "pcb_review")) {
    pi.registerTool({
      name: "eda_pcb_full_audit",
      label: "执行全板 DRC/DFM、跨 SCH/PCB 与信号完整性终审体检（P4）",
      description:
        "P4 PCB 终审专用全板体检工具：交叉核验 `.eda-agent/pcb-brief.yaml`、`.eda-agent/pcb-floorplan.yaml`、全部 `.eda-agent/pcb-modules/*.yaml` 压缩摘要、`.eda-agent/pcb-trunk-summary.yaml`、`.eda-agent/pcb-constraints.yaml`、实板几何间距/装配留空/丝印压焊盘及可选嘉立创官方 PCB DRC，自动输出签收结论（pass / needs_fix）、结构化可回派整改队列并自动落盘 `.eda-agent/pcb-review-report.md`。",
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

  // 8.8A P0 Board Outline & P1 Macro Floorplan Draft (pcb_floorplan & general)
  if (AGENT_ROLE === "pcb_floorplan" || AGENT_ROLE === "general") {
    pi.registerTool({
      name: "eda_pcb_set_board_outline",
      label: "绘制或替换 PCB 矩形/圆角/倒角板框（边框层 Layer 11）",
      description:
        "PCB 编排专用板框绘制工具：在用户明确确认板框尺寸与倒角方式后，直接在嘉立创当前打开的 PCB 边框层（Layer 11）绘制直角矩形 (`rect`)、圆角矩形 (`rounded_rect`) 或 45° 斜角倒角矩形 (`chamfered_rect`)，并自动回读验证几何与器件数。支持几何幂等：若目标板框已存在且尺寸/形态一致（≤0.08 mm），直接返回 ok=true, idempotent=true, commit_state='COMMITTED' 而非报错；仅当现有板框不同且未传 replace_existing=true 时拒绝覆盖。",
      parameters: Type.Object({
        shape: Type.Union(
          [Type.Literal("rect"), Type.Literal("rounded_rect"), Type.Literal("chamfered_rect")],
          {
            description: "板框形态：rect（直角矩形）/ rounded_rect（圆角矩形，推荐）/ chamfered_rect（45°倒斜角矩形）",
          },
        ),
        width_mm: Type.Number({ description: "板宽 (mm)，范围 10~600" }),
        height_mm: Type.Number({ description: "板高 (mm)，范围 10~600" }),
        corner_mm: Type.Optional(
          Type.Number({ description: "圆角半径或 45° 倒角尺寸 (mm)，rect 时忽略，默认 2.0 mm" }),
        ),
        origin_x_mm: Type.Optional(
          Type.Number({ description: "可选：板框左上角 X 原点 (mm)，默认 0" }),
        ),
        origin_y_mm: Type.Optional(
          Type.Number({ description: "可选：板框左上角 Y 原点 (mm)，默认 0（板框向 -Y 延伸）" }),
        ),
        line_width_mm: Type.Optional(
          Type.Number({ description: "可选：边框线宽 (mm)，默认 0.254 mm (10 mil)" }),
        ),
        replace_existing: Type.Optional(
          Type.Boolean({ description: "仅当用户明确同意替换现有板框时设为 true，默认 false（安全不覆盖）" }),
        ),
        session: Type.Optional(Type.String({ description: "可选：多窗口时指定嘉立创会话 ID" })),
      }),
      async execute(_toolCallId, params, signal) {
        const result = (await postJson(
          "/api/eda/pcb/board-outline",
          {
            shape: params.shape,
            width_mm: params.width_mm,
            height_mm: params.height_mm,
            ...(params.corner_mm !== undefined ? { corner_mm: params.corner_mm } : {}),
            ...(params.origin_x_mm !== undefined ? { origin_x_mm: params.origin_x_mm } : {}),
            ...(params.origin_y_mm !== undefined ? { origin_y_mm: params.origin_y_mm } : {}),
            ...(params.line_width_mm !== undefined ? { line_width_mm: params.line_width_mm } : {}),
            ...(params.replace_existing === true ? { replace_existing: true } : {}),
            ...(params.session ? { session: params.session } : {}),
          },
          60000,
          signal,
        )) as Record<string, unknown>;
        describeUnconfirmedWrite(result);
        return asTextResult(result, result?.ok === false);
      },
    });
  }

  if (AGENT_ROLE === "general" || (LEGACY_PCB_GATES && AGENT_ROLE === "pcb_floorplan")) {
    pi.registerTool({
      name: "eda_pcb_floorplan_draft",
      label: "生成 V4 宏观布局先验草案与互斥工单 (Macro + Rust Legalize)",
      description:
        "P1 宏观布局副驾驶工具：融合 `.eda-agent/pcb-brief.yaml`、自动加载的原理图空间先验 (`has_sch`)、`Macro` (`BoardFlow-HG v2.1`) 神经全局先验、25 步 `ref4_damped` 物理精修（去耦弹簧+8×8异形板网格密度+热分散+模数隔离+软板边吸引）与保长边 Guillotine / Rust `pcb_legalize` 多方案打分，一次生成合法零重叠互斥工单 `workOrders`、可直接落盘的 `suggestedFloorplan` 与可读 `asciiMap` 供与用户讨论迭代。传 `edgePreferences`（如 `{ J1:'W', J2:'S', 'T3-io':'S' }`）即可按用户意图调整接口/模块板边朝向！",
      parameters: Type.Object({
        cwd: Type.Optional(Type.String({ description: "可选：工程根目录，默认当前工作区" })),
        session: Type.Optional(Type.String({ description: "可选：多窗口时指定嘉立创会话 ID" })),
        identity: pcbIdentitySchema,
        boardRevision: Type.Optional(Type.String({ description: "可选：板级版本号" })),
        moduleMap: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "可选：位号→模块 ID 显式覆盖映射" })),
        edgePreferences: Type.Optional(
          Type.Record(Type.String(), Type.String(), {
            description:
              "强烈推荐（与用户讨论布局迭代时使用）：器件位号或模块 ID 到板边的软方位偏好映射，如 { J1: 'W', J2: 'S', 'T1-power': 'W', 'T3-io': 'S' }（支持 N/S/E/W 或 top/bottom/left/right）",
          }),
        ),
        lockedRefs: Type.Optional(
          Type.Array(Type.String(), {
            description: "可选：已在板框内定死位置、严禁移动的位号列表（注意：刚转板仍在板框外的连接器请用 edgePreferences，不要传 lockedRefs）",
          }),
        ),
        densityFactor: Type.Optional(Type.Number({ description: "可选：模块面积膨胀系数（默认 1.9）" })),
        minModuleGapMm: Type.Optional(Type.Number({ description: "可选：模块保护盒最小安全间距 (mm)" })),
        edgeMarginMm: Type.Optional(Type.Number({ description: "可选：板边安全留空 (mm)" })),
        refinerSteps: Type.Optional(Type.Number({ description: "可选：ref4_damped 物理精修步数（默认 25）" })),
        legalizeWithRust: Type.Optional(Type.Boolean({ description: "是否调用纯安全 Rust pcb_legalize 执行确定性几何合法化，默认 true" })),
        save_floorplan: Type.Optional(Type.Boolean({ description: "可选：用户已确认草案后设为 true，同步落盘 suggestedFloorplan 到 pcb-floorplan.yaml + .md" })),
        lock: Type.Optional(Type.Boolean({ description: "若草案 lockable=true 且用户已拍板，是否同步执行 PCB 门禁 lock_floorplan 锁单，默认 false" })),
        moduleSpecs: Type.Optional(Type.Record(Type.String(), Type.Any(), { description: "可选：模块级子类型/隔离域补充规格" })),
        layoutGuidelines: Type.Optional(
          Type.Array(Type.Any(), {
            description:
              "可选：挂载到工单的 layoutGuidelines 列表，推荐对象 { lessonId, ruleSummary, severity?: 'must'|'caution', stage?: 'floorplan'|'layout'|'review' }（也兼容纯字符串并自动转为结构化条目）",
          }),
        ),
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
            edgePreferences: params.edgePreferences,
            lockedRefs: params.lockedRefs,
            densityFactor: params.densityFactor,
            minModuleGapMm: params.minModuleGapMm,
            edgeMarginMm: params.edgeMarginMm,
            refinerSteps: params.refinerSteps,
            legalizeWithRust: params.legalizeWithRust,
            save_floorplan: params.save_floorplan,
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

  // 8.8B Legacy Macro-First Work-Order Partition Reconcile (hidden from Block-First roles!)
  if (
    AGENT_ROLE === "general" ||
    AGENT_ROLE === "pcb_handoff" ||
    (LEGACY_PCB_GATES && (AGENT_ROLE === "audit" || AGENT_ROLE === "pcb_floorplan"))
  ) {
    pi.registerTool({
      name: "eda_pcb_workorder_reconcile",
      label: "1 秒确定性位号/网表与互斥工单分区对账",
      description:
        "纯代码确定性对账引擎（支持零手抄一键自动采集）：\n" +
        "(1) **SCH 交接档案 vs PCB 实板对账**：直接传 `{}`（省略 `briefModules` / `pcbParts` / `pcbNets`）时，服务端自动读取 `.eda-agent/pcb-brief.yaml` 并实时采集当前打开的 PCB 画布完成权威对账——**严禁用 `eda_query` 逐颗抓取器件/焊盘再手工拼参**！\n" +
        "(2) **互斥工单分区对账**：仅传 `workOrders` 即可自动补齐实板 `boardRefs` 与 `boardOutline` 核验 100% 无漏件、零重叠、无越界；核验通过且附带板级身份时，服务端自动登记权威 `verifiedWorkOrdersHash` 供 `eda_pcb_gate(lock_floorplan)` 锁单。",
      parameters: Type.Object({
        cwd: Type.Optional(Type.String({ description: "可选：工程根目录，默认当前工作区" })),
        session: Type.Optional(Type.String({ description: "可选：多窗口时指定嘉立创会话 ID" })),
        auto_capture: Type.Optional(
          Type.Boolean({ description: "缺失基准时是否自动读取 .eda-agent/pcb-brief.yaml 并实时采集 live PCB（默认 true）" }),
        ),
        identity: pcbIdentitySchema,
        boardRevision: Type.Optional(Type.String({ description: "可选：板级版本号" })),
        briefModules: Type.Optional(
          Type.Array(Type.Any(), {
            description: "可选（留空自动读 pcb-brief.yaml）：模块清单 [{ moduleId, refs: string[], dnpRefs?: string[] }]",
          }),
        ),
        pcbParts: Type.Optional(
          Type.Array(Type.Any(), {
            description: "可选（留空自动采 live PCB）：实板器件清单 [{ ref, footprint?, addIntoBom?, dnp?, pins?: [{ number, net }] }]",
          }),
        ),
        pcbNets: Type.Optional(Type.Array(Type.Any(), { description: "可选（留空自动采 live PCB）：实板网络清单" })),
        workOrders: Type.Optional(Type.Array(Type.Any(), { description: "可选：待核验互斥局部施工工单数组 ModuleWorkOrder[]" })),
        boardRefs: Type.Optional(Type.Array(Type.Any(), { description: "可选（留空自动采 live PCB）：整板实有器件位号基线数组" })),
        boardOutline: Type.Optional(
          Type.Any({ description: "可选（留空自动采 live PCB）：板框边界（{ minXMm, minYMm, maxXMm, maxYMm } 或 { x, y, w, h }）" }),
        ),
        reconcileOptions: Type.Optional(Type.Record(Type.String(), Type.Any())),
        partitionOptions: Type.Optional(Type.Record(Type.String(), Type.Any())),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const result = (await postJson(
          "/api/eda/pcb/workorder/reconcile",
          {
            cwd: params.cwd ?? ctx.cwd,
            session: params.session,
            auto_capture: params.auto_capture ?? true,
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
          45000,
          signal,
        )) as { ok?: boolean };
        return asTextResult(result, result?.ok === false);
      },
    });
  }

  // 8.8C Legacy V4 PCB Gate State Machine Controller (hidden from Block-First & SCH roles!)
  if (
    AGENT_ROLE === "general" ||
    AGENT_ROLE === "pcb_handoff" ||
    (LEGACY_PCB_GATES &&
      (AGENT_ROLE === "orchestrator" ||
        AGENT_ROLE === "audit" ||
        AGENT_ROLE === "pcb_floorplan" ||
        AGENT_ROLE === "pcb_layout" ||
        AGENT_ROLE === "pcb_review"))
  ) {
    pi.registerTool({
      name: "eda_pcb_gate",
      label: "查询与推进 V4 PCB 阶段门禁与互斥工单状态机",
      description:
        "查询或推进 PCB V4 四阶段门禁状态机（S4/P1 交接就绪 mark_brief_ready[仅 audit/pcb_floorplan 可调，主会话勿调] → P1 宏观开局 start_floorplan / 锁工单 lock_floorplan → P2 异区并发派工 dispatch_local / 提交封盒摘要 submit_module_digest / 结单 complete_local / 失败上报 fail_local → P3 干线 start_trunk / complete_trunk → P4 终审 start_review / submit_review / 人工勾选回派 confirm_redispatch）。`pcb_layout` 角色省略 moduleId/dispatchEpoch 时自动使用进程绑定工单。",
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
        workOrders: Type.Optional(Type.Array(Type.Any(), { description: "lock_floorplan 时提交的已核验互斥工单数组（或传 use_latest_draft=true 复用最新已核验草案）" })),
        use_latest_draft: Type.Optional(
          Type.Boolean({ description: "lock_floorplan 快捷参数：设为 true 直接复用当前板卡最新可锁单 eda_pcb_floorplan_draft 的 workOrders" }),
        ),
        reconcileBaseline: Type.Optional(Type.Record(Type.String(), Type.Any(), { description: "lock_floorplan 可选对账基线" })),
        payload: Type.Optional(
          Type.Record(Type.String(), Type.Any(), {
            description:
              "各阶段动作载荷（mark_brief_ready 支持 { briefReady?: true|false(默认 true), blockingDriftCount?: 0, briefPath?, briefHash? }；其他阶段支持 digestPath、trunkSummaryPath、verdict、dispatchQueue 等）",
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
        const effectivePayload =
          effectiveAction === "mark_brief_ready"
            ? {
                ...(payloadObj ?? {}),
                ...(payloadObj?.briefReady === undefined ? { briefReady: true } : {}),
              }
            : payloadObj;
        const body: Record<string, unknown> = {
          cwd: params.cwd ?? ctx.cwd,
          ...(params.identity ? { identity: params.identity } : {}),
          ...(params.boardRevision ? { boardRevision: params.boardRevision } : {}),
          ...(effectiveAction ? { action: effectiveAction } : {}),
          ...(effectiveModuleId ? { moduleId: effectiveModuleId } : {}),
          ...(effectiveDispatchEpoch !== undefined && (!effectivePayload || effectivePayload.dispatchEpoch === undefined)
            ? { dispatchEpoch: effectiveDispatchEpoch }
            : {}),
          ...(Array.isArray(params.workOrders) ? { workOrders: params.workOrders } : {}),
          ...(params.use_latest_draft === true ? { use_latest_draft: true } : {}),
          ...(params.reconcileBaseline ? { reconcileBaseline: params.reconcileBaseline } : {}),
          ...(effectivePayload ? { payload: effectivePayload } : {}),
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
          "submit_module_digest",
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

        // When `pcb_floorplan` calls `mark_brief_ready` as step 1 of its own P1 pipeline,
        // it is still actively running toward `lock_floorplan` — do NOT trigger a premature parent callback
        // (which would mistakenly tell the orchestrator to dispatch a second `pcb_floorplan` session!).
        const suppressMidFlightCallback =
          AGENT_ROLE === "pcb_floorplan" && effectiveAction === "mark_brief_ready";

        if (
          result?.ok === true &&
          result.actionResult?.ok !== false &&
          effectiveAction &&
          PCB_MILESTONE_GATE_ACTIONS.has(effectiveAction) &&
          isRelayRole &&
          CURRENT_SESSION_ID &&
          !suppressMidFlightCallback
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
                id:
                  typeof q.dispatchId === "string"
                    ? q.dispatchId
                    : typeof q.dispatch_id === "string"
                      ? q.dispatch_id
                      : typeof q.id === "string"
                        ? q.id
                        : undefined,
                targetStage:
                  typeof q.targetStage === "string"
                    ? q.targetStage
                    : typeof q.target_stage === "string"
                      ? q.target_stage
                      : undefined,
                moduleId:
                  typeof q.targetModuleId === "string"
                    ? q.targetModuleId
                    : typeof q.target_module_id === "string"
                      ? q.target_module_id
                      : typeof q.target_module === "string"
                        ? q.target_module
                        : typeof q.moduleId === "string"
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
  if (AGENT_ROLE === "general" || (LEGACY_PCB_GATES && AGENT_ROLE === "pcb_layout")) {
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
        "P2-2B 子工种专用确定性排布工具（`passive_array` / `hybrid_bank` 滤波、阵列及通用 IO 排针/按键/LED 单元）：" +
        "**强烈推荐零抄写直接传 `{}`（或仅传 `{ moduleId }`）**，默认 `auto_capture=true` 自动从门禁锁定工单与当前嘉立创 PCB 实板采集完整 `workOrder` + `parts` + `nets`！" +
        "沿工单 `boundaryPorts` 预设流向拉直通道实现天生 0 交叉、自动分离大磁环与 SMD 翼区、强制相邻磁环 90° 正交防互感（>=3.0mm 间距）、自动识别并脱敏 DNP 兼容件，并兼容排针/按键/LED 等通用 IO 阵列的确定性零碰撞排布。严格在工单 `regionBox` 内求解，只读预览不直接写板。",
      parameters: Type.Object({
        cwd: Type.Optional(Type.String({ description: "可选：工程根目录，默认当前工作区" })),
        session: Type.Optional(Type.String({ description: "可选：多窗口时指定嘉立创会话 ID" })),
        identity: pcbIdentitySchema,
        moduleId: Type.Optional(
          Type.String({ description: "可选：目标模块 ID（绑定工单会话默认自动使用 BOUND_MODULE_ID）" }),
        ),
        dispatchEpoch: Type.Optional(
          Type.Number({ description: "可选：派发轮次（绑定工单会话默认自动使用 BOUND_DISPATCH_EPOCH）" }),
        ),
        auto_capture: Type.Optional(
          Type.Boolean({
            description: "可选（默认 true）：缺省 workOrder/parts/nets 时自动从锁定门禁工单与当前打开的 PCB 实板只读采集",
          }),
        ),
        workOrder: Type.Optional(
          Type.Record(Type.String(), Type.Any(), {
            description:
              "可选（留空自动读取锁定工单）：互斥模块施工工单 ModuleWorkOrder（regionBox 支持 {minXMm,minYMm,maxXMm,maxYMm} 或 {x,y,w,h}）",
          }),
        ),
        subUnit: Type.Optional(Type.Record(Type.String(), Type.Any(), { description: "可选：聚焦求解的单个 sub_unit 规格" })),
        parts: Type.Optional(
          Type.Array(Type.Any(), {
            description:
              "可选（留空自动从实板采集）：待排布器件几何数组 PlacerPart[]（{ ref, widthMm, heightMm, pins: [{ number, net, dxMm, dyMm }], dnp?, isToroid?, role? }）",
          }),
        ),
        components: Type.Optional(
          Type.Array(Type.Any(), {
            description: "parts 的兼容别名（传入 components 时自动映射为服务端 parts 参数）",
          }),
        ),
        nets: Type.Optional(
          Type.Array(Type.Any(), {
            description: "可选（留空自动从实板采集）：局部网络拓扑数组 PlacerNet[]（{ name, pins?: [{ ref, pin }] }）",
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
        const autoCapture = params.auto_capture !== false;
        if (!resolvedParts && !autoCapture) {
          return asTextResult({ ok: false, error: "缺少必填参数 parts（或别名 components）" }, true);
        }
        const workOrderPayload =
          params.workOrder && typeof params.workOrder === "object" && !Array.isArray(params.workOrder)
            ? ({ ...(params.workOrder as Record<string, unknown>) } as Record<string, unknown>)
            : undefined;
        if (workOrderPayload) {
          if (effectiveModuleId && !workOrderPayload.moduleId) {
            workOrderPayload.moduleId = effectiveModuleId;
          }
          if (
            Array.isArray(params.dnpRefs) &&
            params.dnpRefs.length > 0 &&
            !Array.isArray(workOrderPayload.dnpRefs)
          ) {
            workOrderPayload.dnpRefs = params.dnpRefs;
          }
        }
        const result = (await postJson(
          "/api/eda/pcb/passive-array/plan",
          {
            cwd: params.cwd ?? ctx.cwd,
            auto_capture: autoCapture,
            ...(params.session?.trim() ? { session: params.session.trim() } : {}),
            ...(params.identity ? { identity: params.identity } : {}),
            ...(effectiveModuleId ? { moduleId: effectiveModuleId } : {}),
            ...(effectiveDispatchEpoch !== undefined ? { dispatchEpoch: effectiveDispatchEpoch } : {}),
            ...(params.subUnit ? { subUnit: params.subUnit } : {}),
            ...(workOrderPayload ? { workOrder: workOrderPayload } : {}),
            ...(resolvedParts ? { parts: resolvedParts } : {}),
            ...(Array.isArray(params.nets) ? { nets: params.nets } : {}),
            ...(params.options ? { options: params.options } : {}),
          },
          45000,
          signal,
        )) as { ok?: boolean };
        return asTextResult(result, result?.ok === false);
      },
    });
  }

  // 8.9 Block-First Level 3 & Library 5 Executable Tool RAG (Converged Orthogonal Tool Surface)
  let pcbTurnParentNotified = false;
  // Cover scene capture, validation, and a serial canvas invoke of up to 240 s.
  const pcbWriteTimeoutMs = 330_000;
  function describeUnconfirmedWrite(result: Record<string, unknown>) {
    if (result?.code === "CANVAS_BUSY" || result?.commit_state === "NOT_COMMITTED") {
      return;
    }
    if (result?.ok === false && /time[ -]?out|timed out|超时|fetch failed/i.test(String(result.error))) {
      result.write_unconfirmed = true;
      result.commit_state = "UNCONFIRMED";
      result.recovery = "写入可能仍在执行。先查 list_staged、list_undo 或 cli.board_outline_read 核对实板，确认结果前不要盲目重放写入。";
    }
  }
  let pcbTurnPendingPassReview = false;
  let pcbTurnLastBlockId = BOUND_MODULE_ID || "";
  let pcbTurnLastStagedId = "";

  async function notifyPcbParent(
    cwd: string,
    payload: {
      task_id: string;
      module_id?: string;
      gate_action: string;
      verdict?: string;
      summary: string;
    },
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (!CURRENT_SESSION_ID || (AGENT_ROLE !== "pcb_layout" && AGENT_ROLE !== "pcb_review")) {
      return false;
    }
    try {
      const cb = (await postPinionJson(
        "/api/eda/subsession",
        {
          action: "notify_parent",
          session_id: CURRENT_SESSION_ID,
          cwd,
          role: AGENT_ROLE,
          ...payload,
        },
        5000,
        signal,
      )) as { ok?: boolean; notified?: boolean };
      if (cb?.notified) {
        pcbTurnParentNotified = true;
        return true;
      }
    } catch {
      // Non-fatal: sandbox artifacts and staged patches are already persisted on disk
    }
    return false;
  }

  if (
    AGENT_ROLE === "pcb_floorplan" ||
    AGENT_ROLE === "pcb_layout" ||
    AGENT_ROLE === "general"
  ) {
    pi.registerTool({
      name: "eda_pcb_block_build",
      label: "局部异形成块或单块重塑（ModuleBlock）",
      description:
        "Block-First 局部成块工具：脱离板框在纯局部坐标系 (0,0) 为单个功能模块生成边界清晰的异形大拼块 ModuleBlock（精确子矩形碰撞体 collisionRects[]、真实凹凸边界出线口 ports[]、fillRatio 与多变体，绝不用假外接矩形替代）。自动无感运行 Micro + Micro-Judge + 毫秒级 Rust ROUTE3D 真实线宽沙盒预览布线（识别真实焊盘大小、封装内 NPTH 定位孔与元件腹下走线通道，按每网线宽/间距检查真实铜皮体积碰撞），返回 CAM 级语义色块 PNG。支持 PCB 脚本工具库内置成块器、已沉淀脚本、内联沙盒 script 或原地微调 nudges（微调保持原坐标系不漂移）；传 action=\"list\" 查看全部已构建拼块。",
      parameters: Type.Object({
        action: Type.Optional(
          Type.Union([Type.Literal("build"), Type.Literal("list"), Type.Literal("delete")], {
            description: "build（默认：构建/重塑拼块）、list（列出已构建拼块）或 delete（删除过期历史块缓存，支持 block_id / block_ids / clear_all）",
          }),
        ),
        block_id: Type.Optional(Type.String({ description: "模块拼块 ID，如 T1-power / T2-mcu / T3-io" })),
        block_ids: Type.Optional(
          Type.Array(Type.String(), { description: "action=delete 可选：批量删除的拼块 ID 列表" }),
        ),
        clear_all: Type.Optional(
          Type.Boolean({ description: "action=delete 可选（仅 pcb_floorplan/general）：设为 true 清空当前工程 .eda-agent/pcb-blocks 全部历史缓存块" }),
        ),
        refs: Type.Optional(
          Type.Array(Type.String(), { description: "块内器件位号列表（省略时自动从 pcb-brief.yaml 按 block_id 查找）" }),
        ),
        strategy: Type.Optional(
          Type.String({ description: "可选：PCB 脚本工具库成块工具 ID（如 block.ic_star_micro / block.power_loop / block.edge_connector_bank / block.passive_array / block.circular_array）；省略时自动按器件特征选择最优策略" }),
        ),
        script: Type.Optional(
          Type.String({
            description:
              "可选：内联沙盒 JS 脚本。支持 blockBuilder.place(ref, xMm, yMm, rotationDeg, layer)、blockBuilder.placeByPin(ref, pinNum, pinXMm, pinYMm, { facingDeg?, rotationDeg?, layer? }) 与 blockBuilder.getPinOffset(ref, pinNum, rotationDeg, layer) + return blockBuilder.build()。底层(layer=2)严格采用 EasyEDA Pro 原生 Y 轴镜像 M_y（先 y=-y 再逆时针转 rotationDeg），优先用 placeByPin 免手算镜像坐标。",
          }),
        ),
        nudges: Type.Optional(
          Type.Array(
            Type.Object({
              ref: Type.String({ description: "目标位号" }),
              dx_mm: Type.Optional(Type.Number({ description: "相对 X 偏移 mm" })),
              dy_mm: Type.Optional(Type.Number({ description: "相对 Y 偏移 mm" })),
              x_mm: Type.Optional(Type.Number({ description: "局部绝对 X 坐标 mm" })),
              y_mm: Type.Optional(Type.Number({ description: "局部绝对 Y 坐标 mm" })),
              rotate_deg: Type.Optional(Type.Number({ description: "相对逆时针旋转角度（90/180/270）" })),
              rotation_deg: Type.Optional(Type.Number({ description: "绝对旋转角度（0/90/180/270）" })),
              layer: Type.Optional(Type.Union([Type.Literal(1), Type.Literal(2)])),
            }),
            { description: "可选：直接在已有拼块骨架上做轻量原地微调，无需重写脚本，即时重出局部色块图并重跑 Micro-Judge" },
          ),
        ),
        select_variant: Type.Optional(
          Type.String({ description: "可选：一键切换该拼块已有备选变体（如 v_alt_1 / v_micro_best）" }),
        ),
        auto_polish: Type.Optional(
          Type.Boolean({ description: "是否启用 1 轮确定性反装自修（Micro-Judge 发现反装时自动试旋 180° 择优），默认 false（绝不私自改动权重或你的位姿，仅如实上报 Micro-Judge 告警）" }),
        ),
        allow_bottom_flip: Type.Optional(
          Type.Boolean({
            description:
              "是否允许 Micro + Rust pcb_legalize 自动将块内小阻容翻至底层（Layer 2）叠放；省略时默认单面舒展（仅当整板 double_sided 且主锚点为 ≥16 引脚 IC 时自动允许直连去耦电容翻背），需要强开全块阻容双面混叠时显式传 true",
          }),
        ),
        default_layer: Type.Optional(
          Type.Union([Type.Literal(1), Type.Literal(2)], {
            description:
              "可选：指定本块 SMD 器件默认摆放面（1=顶层，2=底层）；传入 2 可一键将次要/阻容模块翻到底面，在宏观拼板中与顶面 SMD 模块正反叠放互不碰撞",
          }),
        ),
        title: Type.Optional(Type.String({ description: "可选：模块中文名称" })),
        anchor_ref: Type.Optional(Type.String({ description: "可选：主 IC 位号" })),
        edge_preference: Type.Optional(
          Type.Union([Type.Literal("N"), Type.Literal("S"), Type.Literal("E"), Type.Literal("W")], {
            description: "可选：贴齐板边方向偏好（N/S/E/W）",
          }),
        ),
        domain: Type.Optional(
          Type.Union(
            [
              Type.Literal("analog"),
              Type.Literal("digital"),
              Type.Literal("power"),
              Type.Literal("rf"),
              Type.Literal("io"),
              Type.Literal("neutral"),
            ],
            { description: "可选：电气域，供宏观拼板做模数/热隔离" },
          ),
        ),
        heat_weight: Type.Optional(Type.Number({ description: "可选：发热权重 0~1" })),
        ...(AGENT_ROLE !== "pcb_layout"
          ? {
              pinned_world_pos_mm: Type.Optional(
                Type.Object(
                  {
                    xMm: Type.Number(),
                    yMm: Type.Number(),
                    rotationDeg: Type.Optional(
                      Type.Union([Type.Literal(0), Type.Literal(90), Type.Literal(180), Type.Literal(270)], {
                        description: "可选刚体旋转角度，仅支持 0 / 90 / 180 / 270",
                      }),
                    ),
                  },
                  { description: "可选（仅 pcb_floorplan）：机械定位硬锁坐标（宏观搭积木时零漂移）" },
                ),
              ),
            }
          : {}),
        neighbor_block_ids: Type.Optional(
          Type.Array(Type.String(), {
            description: "可选：已通过 pinned_world_pos_mm 定位的邻块 ID 列表，预览布线会自动避开邻块碰撞体，降低 Stage-2 全板校验降级率",
          }),
        ),
        params: Type.Optional(
          Type.Record(Type.String(), Type.Any(), {
            description:
              "传递给成块策略、脚本或预览布线的参数对象（支持 net_widths_mm 如 {\"VBUS*\": 0.5, \"CC*\": 0.18}、net_clearances_mm、via_hole_mm、via_diameter_mm、net_via_holes_mm、net_via_diameters_mm、preview_route: false、allow_vias: false、micro_tier、judge_mode 等）",
          }),
        ),
        session: Type.Optional(Type.String({ description: "可选：多窗口时指定嘉立创会话 ID" })),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const effectiveBlockId =
          typeof params.block_id === "string" && params.block_id.trim()
            ? params.block_id.trim()
            : AGENT_ROLE === "pcb_layout" && BOUND_MODULE_ID
              ? BOUND_MODULE_ID
              : undefined;
        const result = (await postJson(
          "/api/eda/pcb/blocks/build",
          {
            cwd: ctx.cwd,
            ...params,
            ...(effectiveBlockId ? { block_id: effectiveBlockId } : {}),
          },
          60000,
          signal,
        )) as Record<string, unknown>;
        const { preview_png_base64, ...rest } = result ?? {};
        if (
          AGENT_ROLE === "pcb_layout" &&
          CURRENT_SESSION_ID &&
          (params.action ?? "build") !== "list" &&
          params.action !== "delete" &&
          rest?.ok === true
        ) {
          const blockObj =
            rest.block && typeof rest.block === "object"
              ? (rest.block as Record<string, unknown>)
              : undefined;
          const activeVar =
            blockObj?.active_variant && typeof blockObj.active_variant === "object"
              ? (blockObj.active_variant as Record<string, unknown>)
              : undefined;
          const blockId =
            (typeof blockObj?.block_id === "string" && blockObj.block_id.trim()) ||
            (typeof rest.block_id === "string" && rest.block_id.trim()) ||
            effectiveBlockId ||
            BOUND_MODULE_ID ||
            "block";
          pcbTurnLastBlockId = blockId;
          const partCount =
            typeof blockObj?.ref_count === "number"
              ? blockObj.ref_count
              : Array.isArray(blockObj?.refs)
                ? blockObj.refs.length
                : undefined;
          const fillRatioNum =
            typeof activeVar?.fill_ratio === "number"
              ? activeVar.fill_ratio
              : typeof blockObj?.fill_ratio === "number"
                ? blockObj.fill_ratio
                : undefined;
          const fillRatio =
            typeof fillRatioNum === "number" ? `${Math.round(fillRatioNum * 100)}%` : undefined;
          const collisions =
            typeof activeVar?.intra_block_collisions === "number"
              ? activeVar.intra_block_collisions
              : 0;
          const judgeAlerts =
            typeof activeVar?.judge_alert_count === "number"
              ? activeVar.judge_alert_count
              : 0;
          const judgeScore =
            typeof activeVar?.judge_score === "number" ? activeVar.judge_score : undefined;
          const converged = collisions === 0 && judgeAlerts === 0;
          const summaryParts = [`模块拼块 ${blockId} 已构建落盘`];
          if (partCount !== undefined) summaryParts.push(`${partCount} 件`);
          if (fillRatio) summaryParts.push(`填充率 ${fillRatio}`);
          if (collisions > 0) summaryParts.push(`块内碰撞 ${collisions} 处`);
          if (judgeAlerts > 0) {
            summaryParts.push(`Micro-Judge 告警 ${judgeAlerts} 项`);
          } else if (judgeScore !== undefined) {
            summaryParts.push(`Micro-Judge 通过 (${judgeScore.toFixed(2)})`);
          } else {
            summaryParts.push("Micro-Judge 通过");
          }
          const notified = await notifyPcbParent(
            ctx.cwd,
            {
              task_id: blockId,
              module_id: blockId,
              gate_action: "block_ready",
              verdict: converged ? "pass" : "needs_review",
              summary: summaryParts.join(" · "),
            },
            signal,
          );
          if (notified) {
            rest.parent_callback_scheduled = true;
          }
        }
        if (typeof preview_png_base64 === "string" && preview_png_base64.length > 0) {
          return {
            content: [
              { type: "text" as const, text: compactJson(rest) },
              { type: "image" as const, data: preview_png_base64, mimeType: "image/png" },
            ],
            details: rest,
          };
        }
        return asTextResult(rest, rest?.ok === false);
      },
    });
  }

  if (AGENT_ROLE === "pcb_floorplan" || AGENT_ROLE === "general") {
    const canApplyPack = AGENT_ROLE === "general";
    pi.registerTool({
      name: "eda_pcb_block_pack",
      label: "宏观异形搭积木拼板（Macro + 非矩形沙箱色块图）",
      description:
        "Block-First 宏观搭积木沙箱工具：以 Macro ONNX 整板先验（含已钉死块 Lock Inpainting）及 Agent 给定坐标为主权基准，仅做最小位移 OBB 刚体避碰与异形板框/挖槽合法化（块级刚体旋转仅支持 0/90/180/270°；任意径向角度须在块内计算）。存在底面器件时自动渲染左右并排 TOP/BOTTOM 双面高清色块图（去全局电源蜘蛛网、标明精准碰撞编号 C1..CN），顶层返回 diagnostics（碰撞对/越界/正反面利用率/逐块位移 displacement_mm/降级铜皮明细）与暂存单号 staged_id。",
      parameters: Type.Object({
        block_ids: Type.Optional(
          Type.Array(Type.String(), { description: "可选：指定参与拼板的 block_id 列表，省略则拼合全部已构建拼块" }),
        ),
        inter_block_gap_mm: Type.Optional(
          Type.Number({ description: "拼块之间预留走线走廊间隙 mm，默认 1.0" }),
        ),
        edge_clearance_mm: Type.Optional(
          Type.Number({ description: "拼块距板边/挖槽安全边距 mm，默认 0.5" }),
        ),
        allow_rotation: Type.Optional(
          Type.Boolean({ description: "是否允许未锁定拼块做 0/90/180/270° 刚体旋转，默认 true" }),
        ),
        allow_variant_switch: Type.Optional(
          Type.Boolean({ description: "是否允许求解器替你切换块的历史变体，默认 false（尊重当前选定/微调变体）" }),
        ),
        legalize_only: Type.Optional(
          Type.Boolean({ description: "纯最小位移物理合法化模式（仅消除 OBB 碰撞与越界，绝不施加弹簧拉扯；Macro 先验默认开启，手传 seed_origins_mm 时建议传 true）" }),
        ),
        include_local_copper: Type.Optional(
          Type.Boolean({ description: "是否自动继承 Stage 1 沙盒预布好的块内安全铜线/过孔进入 staged_id 补丁（经全板板框/焊盘/禁盘中孔/跨块间距原子校验），默认 true" }),
        ),
        use_macro_prior: Type.Optional(
          Type.Boolean({ description: "是否启用 Macro ONNX 宏观先验与钉死块条件补全，默认 true" }),
        ),
        style: Type.Optional(
          Type.Union([Type.Literal("auto"), Type.Literal("macro_prior"), Type.Literal("compact_flow")], {
            description: "布局风格：auto（默认，Macro 物理合法时直接采用 Macro，同时附带 compact_flow 客观指标对比）/ macro_prior / compact_flow",
          }),
        ),
        virtual_board_mm: Type.Optional(
          Type.Object(
            {
              width: Type.Number(),
              height: Type.Number(),
              originX: Type.Optional(Type.Number()),
              originY: Type.Optional(Type.Number()),
            },
            { description: "可选：尚未画板框前先按虚拟板框尺寸试拼" },
          ),
        ),
        seed_origins_mm: Type.Optional(
          Type.Record(
            Type.String(),
            Type.Object({ xMm: Type.Number(), yMm: Type.Number() }),
            { description: "可选：指定部分或全部拼块的参考中心坐标 (mm)（优先于 Macro 预测，配合 legalize_only=true 精准落位）" },
          ),
        ),
        seed_rotations_deg: Type.Optional(
          Type.Record(
            Type.String(),
            Type.Union([Type.Literal(0), Type.Literal(90), Type.Literal(180), Type.Literal(270)]),
            { description: "可选：指定各拼块的初始刚体旋转角（块级刚体旋转仅支持 0/90/180/270°）" },
          ),
        ),
        pinned_block_ids: Type.Optional(
          Type.Array(Type.String(), {
            description: "可选：本次拼板硬钉不动的 block_id 列表（配合 seed_origins_mm / seed_rotations_deg 零位移锁死，无需改写块文件）",
          }),
        ),
        zoom_region_mm: Type.Optional(
          Type.Object(
            {
              minXMm: Type.Number(),
              minYMm: Type.Number(),
              maxXMm: Type.Number(),
              maxYMm: Type.Number(),
            },
            { description: "可选：仅将宏观预览 PNG 局部放大裁剪到指定毫米视口，便于核查板边接口与毫米级间隙" },
          ),
        ),
        ...(canApplyPack
          ? {
              apply: Type.Optional(
                Type.Boolean({ description: "仅 general 可用：审完后直接原子写入实板，默认 false" }),
              ),
            }
          : {}),
        session: Type.Optional(Type.String({ description: "可选：多窗口时指定嘉立创会话 ID" })),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const isWrite = canApplyPack && params.apply === true;
        const result = (await postJson(
          "/api/eda/pcb/blocks/pack",
          {
            cwd: ctx.cwd,
            ...params,
            ...(!canApplyPack ? { apply: false } : {}),
          },
          isWrite ? pcbWriteTimeoutMs : 60000,
          signal,
        )) as Record<string, unknown>;
        if (isWrite) describeUnconfirmedWrite(result);
        const { preview_png_base64, ...rest } = result ?? {};
        if (typeof preview_png_base64 === "string" && preview_png_base64.length > 0) {
          return {
            content: [
              { type: "text" as const, text: compactJson(rest) },
              { type: "image" as const, data: preview_png_base64, mimeType: "image/png" },
            ],
            details: rest,
          };
        }
        return asTextResult(rest, rest?.ok === false);
      },
    });
  }

  if (AGENT_ROLE === "pcb_review" || AGENT_ROLE === "general") {
    pi.registerTool({
      name: "eda_pcb_patch",
      label: "沙箱终审对照 / 原子落盘 / 实板 DRC 与导出（pcb_review 专属闸门）",
      description:
        "pcb_review 专属的「沙箱→实板」唯一落盘闸门与验收工具：支持列出待审沙箱方案 (list_staged)、对照实际原理图与全板 Micro-Judge 审单并出高清色块图 (review_staged)、审毕经用户确认后按 staged_id 或 patch 原子落盘到实际 PCB (apply)、LIFO 一键撤销 (undo / list_undo)、3 次问题熔断追踪 (record_attempt / breaker_status)，以及实板官方详细分组 DRC (detailed_drc)、精准剩余飞线 (ratlines)、2D/3D 真板截图 (screenshot) 与制板文件导出 (export)。",
      parameters: Type.Object({
        action: Type.Union(
          [
            Type.Literal("list_staged"),
            Type.Literal("review_staged"),
            Type.Literal("dry_run"),
            Type.Literal("apply"),
            Type.Literal("undo"),
            Type.Literal("list_undo"),
            Type.Literal("breaker_status"),
            Type.Literal("record_attempt"),
            Type.Literal("import_changes"),
            Type.Literal("detailed_drc"),
            Type.Literal("ratlines"),
            Type.Literal("screenshot"),
            Type.Literal("export"),
          ],
          { description: "执行动作类型" },
        ),
        staged_id: Type.Optional(
          Type.String({ description: "action 为 review_staged / apply 时指定沙箱暂存单 ID（review_staged 省略则审最新一单）" }),
        ),
        patch: Type.Optional(
          Type.Record(Type.String(), Type.Any(), {
            description: "action 为 dry_run/apply 时的统一 PcbPatch（省略时若传 staged_id 则直接应用暂存单）",
          }),
        ),
        checkpoint_id: Type.Optional(Type.String({ description: "action=undo 时指定撤销检查点 ID，省略则撤回最近一次" })),
        min_clearance_mm: Type.Optional(Type.Number({ description: "校验最小器件间距 mm，默认 0.20" })),
        enforce_board_containment: Type.Optional(Type.Boolean({ description: "是否强制所有移动器件位于板框内，默认 true" })),
        schematic_uuid: Type.Optional(Type.String({ description: "action=import_changes 可选指定原理图 UUID" })),
        force: Type.Optional(Type.Boolean({ description: "action=import_changes 是否强制免弹窗同步，默认 true" })),
        include_groups: Type.Optional(Type.Boolean({ description: "action=detailed_drc 是否按违规分组返回，默认 true" })),
        filter_net: Type.Optional(Type.String({ description: "action=detailed_drc 可选：按网络名过滤返回的违规明细（不影响全板 totalCount/byType）" })),
        filter_type: Type.Optional(Type.String({ description: "action=detailed_drc 可选：按违规类型/规则名过滤返回的违规明细" })),
        limit: Type.Optional(Type.Number({ description: "action=detailed_drc 可选：返回违规明细上限（1~200，默认 40）" })),
        max_ratlines: Type.Optional(Type.Number({ description: "action=ratlines 仅限制明细样本（0~120，默认 120），unroutedCount 和 byNet 始终统计全板" })),
        mode_3d: Type.Optional(Type.Boolean({ description: "action=screenshot 是否截取 3D 预览，默认 false (2D)" })),
        zoom_region_mm: Type.Optional(
          Type.Object(
            {
              minXMm: Type.Number(),
              minYMm: Type.Number(),
              maxXMm: Type.Number(),
              maxYMm: Type.Number(),
            },
            { description: "action=screenshot 或 review_staged 可选：放大到指定毫米局部区域，核对板边间隙与精细焊盘" },
          ),
        ),
        export_kind: Type.Optional(
          Type.Union([
            Type.Literal("gerber"),
            Type.Literal("bom"),
            Type.Literal("pick_place"),
            Type.Literal("step"),
            Type.Literal("pdf"),
            Type.Literal("netlist"),
          ]),
        ),
        export_format: Type.Optional(Type.String({ description: "导出格式，如 csv / xlsx / Protel2" })),
        output_dir: Type.Optional(Type.String({ description: "可选：导出目标目录，省略默认落盘到 .eda-agent/pcb-exports" })),
        file_name: Type.Optional(Type.String({ description: "可选：导出文件名" })),
        stage: Type.Optional(Type.String({ description: "action=record_attempt 问题阶段" })),
        category: Type.Optional(Type.String({ description: "action=record_attempt 问题类别，如 drc / route / pack" })),
        refs: Type.Optional(Type.Array(Type.String(), { description: "action=record_attempt 相关位号" })),
        nets: Type.Optional(Type.Array(Type.String(), { description: "action=record_attempt 相关网络" })),
        metric: Type.Optional(Type.Number({ description: "action=record_attempt 当前误差指标（越小越好，如 DRC 错误数）" })),
        summary: Type.Optional(Type.String({ description: "action=record_attempt 摘要" })),
        session: Type.Optional(Type.String({ description: "可选：多窗口时指定嘉立创会话 ID" })),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const isWrite = params.action === "apply" || params.action === "undo";
        const result = (await postJson(
          "/api/eda/pcb/patch",
          {
            cwd: ctx.cwd,
            ...params,
          },
          isWrite ? pcbWriteTimeoutMs : 60000,
          signal,
        )) as Record<string, unknown>;
        if (isWrite) describeUnconfirmedWrite(result);
        const { preview_png_base64, imageBase64, base64, dataUrl, ...rest } = result ?? {};
        if (AGENT_ROLE === "pcb_review" && CURRENT_SESSION_ID) {
          const stagedId =
            (typeof params.staged_id === "string" && params.staged_id.trim()) ||
            (typeof rest.staged_id === "string" && rest.staged_id.trim()) ||
            pcbTurnLastStagedId ||
            "pcb-review";
          if (stagedId !== "pcb-review") pcbTurnLastStagedId = stagedId;
          const act = params.action;
          if (act === "review_staged" && typeof rest.ready_to_land === "boolean") {
            const rawVerdict = String(rest.verdict ?? (rest.ready_to_land ? "pass" : "fail"))
              .trim()
              .toLowerCase();
            if (!rest.ready_to_land || rawVerdict === "fail" || rawVerdict === "needs_fix" || rawVerdict === "blocked") {
              pcbTurnPendingPassReview = false;
              const schObj =
                rest.schematic_consistency && typeof rest.schematic_consistency === "object"
                  ? (rest.schematic_consistency as Record<string, unknown>)
                  : undefined;
              const physObj =
                rest.physical_validation && typeof rest.physical_validation === "object"
                  ? (rest.physical_validation as Record<string, unknown>)
                  : undefined;
              const reasons: string[] = [];
              if (schObj && schObj.ok === false) reasons.push("原理图/简报一致性未通过");
              if (physObj && physObj.ok === false) reasons.push("物理边界/碰撞校验未通过");
              if (rest.status === "applied") reasons.push("该暂存单已落盘过");
              const reasonText = reasons.length > 0 ? `（${reasons.join("；")}）` : "";
              const notified = await notifyPcbParent(
                ctx.cwd,
                {
                  task_id: stagedId,
                  gate_action: "review_feedback",
                  verdict: rawVerdict || "fail",
                  summary: `沙箱暂存单 ${stagedId} 终审未通过${reasonText}，已拦截落盘，请按缺陷清单定向修正`,
                },
                signal,
              );
              if (notified) rest.parent_callback_scheduled = true;
            } else {
              // Review passed: pcb_review will typically apply directly (if pre-authorized) or ask_user then apply.
              // Defer parent notification until apply/undo or agent_end so we never wake parent during ask_user.
              pcbTurnPendingPassReview = true;
            }
          } else if (act === "apply" && rest?.ok === false) {
            pcbTurnPendingPassReview = false;
          } else if (rest?.ok !== false && (act === "apply" || act === "detailed_drc" || act === "export")) {
            pcbTurnPendingPassReview = false;
            let gateAction = "review_landed";
            let verdict = "pass";
            let summary =
              act === "apply"
                ? `沙箱暂存单 ${stagedId} 已原子落盘到实际 PCB`
                : act === "export"
                  ? `制板文件导出完成（${params.export_kind ?? "artifact"}）`
                  : "实板详细 DRC 核验完成";
            if (act === "detailed_drc") {
              const errCount =
                typeof rest.error_count === "number"
                  ? rest.error_count
                  : typeof rest.errorCount === "number"
                    ? rest.errorCount
                    : typeof rest.total_errors === "number"
                      ? rest.total_errors
                      : undefined;
              const drcFailed = rest.complete === false || rest.passed !== true || errCount !== 0;
              if (drcFailed) {
                gateAction = "review_feedback";
                verdict = "needs_fix";
                summary =
                  typeof errCount === "number" && errCount > 0
                    ? `实板详细 DRC 检测到 ${errCount} 项错误，请查看详情并安排处理`
                    : `实板详细 DRC 未通过或检查不完整，请查看详情并安排处理`;
              } else if (typeof errCount === "number") {
                verdict = "pass";
                summary = `实板详细 DRC 核验通过（0 错误）`;
              }
            }
            const notified = await notifyPcbParent(
              ctx.cwd,
              {
                task_id: stagedId,
                gate_action: gateAction,
                verdict,
                summary,
              },
              signal,
            );
            if (notified) rest.parent_callback_scheduled = true;
          } else if (rest?.ok !== false && act === "ratlines") {
            const unrouted =
              typeof rest.unroutedCount === "number"
                ? rest.unroutedCount
                : typeof rest.unrouted_count === "number"
                  ? rest.unrouted_count
                  : undefined;
            if (typeof unrouted === "number" && unrouted > 0) {
              pcbTurnPendingPassReview = false;
              const notified = await notifyPcbParent(
                ctx.cwd,
                {
                  task_id: stagedId,
                  gate_action: "review_feedback",
                  verdict: "needs_fix",
                  summary: `实板剩余未布通飞线 ${unrouted} 条，待继续布线或调整`,
                },
                signal,
              );
              if (notified) rest.parent_callback_scheduled = true;
            }
          } else if (rest?.ok !== false && act === "undo") {
            pcbTurnPendingPassReview = false;
            const notified = await notifyPcbParent(
              ctx.cwd,
              {
                task_id: stagedId,
                gate_action: "review_feedback",
                verdict: "reverted",
                summary: `pcb_review 已执行实板 LIFO 回滚（${stagedId}），待主会话进一步决策`,
              },
              signal,
            );
            if (notified) rest.parent_callback_scheduled = true;
          }
        }
        let img: string | null = null;
        let mimeType = "image/png";
        if (typeof preview_png_base64 === "string" && preview_png_base64.length > 0) {
          img = preview_png_base64;
        } else if (typeof dataUrl === "string" && dataUrl.length > 0) {
          const m = dataUrl.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,(.+)$/s);
          if (m) {
            mimeType = m[1];
            img = m[2];
          }
        } else if (typeof imageBase64 === "string" && imageBase64.length > 0) {
          img = imageBase64;
        } else if (typeof base64 === "string" && base64.length > 100) {
          img = base64;
        }
        if (img) {
          return {
            content: [
              { type: "text" as const, text: compactJson(rest) },
              { type: "image" as const, data: img, mimeType },
            ],
            details: rest,
          };
        }
        return asTextResult(rest, rest?.ok === false);
      },
    });
  }

  if (AGENT_ROLE === "pcb_review" || AGENT_ROLE === "general") {
    pi.registerTool({
      name: "eda_pcb_dfm_check",
      label: "PCB DFM 制造性检查",
      description:
        "pcb_review 专属的嘉立创生态实板 DFM 制造性与装配检查工具（全只读，绝不改板）：1) L1 自动探测 EasyEDA Pro 原生官方 eda.pcb_Dfm；2) L2 运行嘉立创官方开源「嘉立创下单检查」无界面核心（18 项 PCB DFM + 7 项 SMT DFM + 可选同网络焊盘间距，按板材/层数/铜厚自动对齐嘉立创官方工艺标准）并叠加本机 jlc-dfm 盘中孔/锐角/板边/装配补强，输出精确坐标/位号/网络/成本加价提示与可回派缺陷单（含 recommended_repair_scope: live_micro | sandbox_repack）；3) L3 可选传 open_in_external_dfm='jlc'|'cam350' 导出 Gerber 并一键拉起本机嘉立创 DFM 或 CAM350（自动解压并生成 AutoImport 宏脚本 .scr）。",
      parameters: Type.Object({
        board_material: Type.Optional(
          Type.Union(
            [
              Type.Literal("FR4"),
              Type.Literal("HDI"),
              Type.Literal("HIGH_FREQ"),
              Type.Literal("ALUMINUM"),
              Type.Literal("COPPER"),
            ],
            { description: "板材类型，默认 FR4" },
          ),
        ),
        board_thickness_mm: Type.Optional(Type.Number({ description: "板厚 (mm)，默认 1.6" })),
        copper_weight_oz: Type.Optional(Type.Number({ description: "外层铜厚 (oz)，默认 1" })),
        inner_copper_weight_oz: Type.Optional(Type.Number({ description: "多层板内层铜厚 (oz)，默认 0.5" })),
        smt_tier: Type.Optional(
          Type.Union([Type.Literal("economic"), Type.Literal("standard")], {
            description: "SMT 贴片标准档位：economic（经济型，0402 起）或 standard（标准型，0201 起），默认 economic",
          }),
        ),
        include_smt: Type.Optional(Type.Boolean({ description: "是否执行 7 项嘉立创 SMT DFM 检查，默认 true" })),
        allow_via_in_pad: Type.Optional(
          Type.Boolean({ description: "是否允许 2/4 层盘中孔（6 层及以上默认按嘉立创免费沉金树脂塞孔自动降级为 info），默认 false" }),
        ),
        check_same_net_pad_spacing_mm: Type.Optional(
          Type.Number({ description: "可选：开启同网络同层焊盘间距专项检查的最小阈值 (mm)，如 0.15" }),
        ),
        open_in_external_dfm: Type.Optional(
          Type.Union([Type.Literal("none"), Type.Literal("jlc"), Type.Literal("cam350")], {
            description: "可选 L3 生态联动：导出最新 Gerber 后一键拉起本机嘉立创 DFM (jlc) 或 CAM350+AutoImport 宏 (cam350)，默认 none",
          }),
        ),
        external_dfm_path: Type.Optional(
          Type.String({ description: "可选：显式指定本机 dfmapp.exe 或 cam350.exe 路径（省略自动探测）" }),
        ),
        session: Type.Optional(Type.String({ description: "可选：多窗口时指定嘉立创会话 ID" })),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const result = (await postJson(
          "/api/eda/pcb/dfm",
          {
            cwd: ctx.cwd,
            ...params,
          },
          90000,
          signal,
        )) as Record<string, unknown>;
        if (AGENT_ROLE === "pcb_review" && CURRENT_SESSION_ID && result?.ok !== false) {
          const verdict = String(result.verdict ?? "").toLowerCase();
          const counts = (result.counts && typeof result.counts === "object"
            ? result.counts
            : {}) as Record<string, unknown>;
          const blockers = typeof counts.blocker === "number" ? counts.blocker : 0;
          if (verdict === "fail" || blockers > 0) {
            pcbTurnPendingPassReview = false;
            const scope = String(result.recommended_repair_scope ?? "live_micro");
            const notified = await notifyPcbParent(
              ctx.cwd,
              {
                task_id: pcbTurnLastStagedId || "pcb-dfm",
                gate_action: "review_feedback",
                verdict: "needs_fix",
                summary: `实板 DFM 制造性检查检出 ${blockers} 项阻断缺陷（建议修复路径：${scope}），已零微操打回 pcb_floorplan 处理`,
              },
              signal,
            );
            if (notified) result.parent_callback_scheduled = true;
          }
        }
        return asTextResult(result, result?.ok === false);
      },
    });

    pi.registerTool({
      name: "eda_pcb_simulate",
      label: "PCB 后仿真与 SI/PI",
      description:
        "pcb_review 专属的落盘后实板后仿真与 SI/PI 核验工具（全只读，绝不改板，纯安全 Rust eda-core 驱动）：自动按实板铜层叠层与提取的真实走线/过孔/焊盘几何运行五大套件——1) dc_ir_drop（真实铜皮电阻网直流压降 ΔV 与 IPC-2152 走线温升 ΔT）；2) impedance_crosstalk（嘉立创叠层微带/差分特征阻抗 Z0/Zdiff 与同层长并行串扰 NEXT）；3) si_pi_geometry（Rust 确定性 SI/PI 几何审计：R2 3D 退耦环路、R3 差分等长耦合、R4 晶振敏感区入侵、R5 IC 退耦二分覆盖、R7 参考面回流、R8 散热焊盘过孔）；4) pdn_ac & signal_channel（寄生 RLC 提取 → Rust MNA 求解 PDN |Z11(f)| 反谐振与高速通道 S21/阶跃过冲）；5) thermal（功率器件稳态结温与热敏晶振邻距）。缺实测参数时严格披露 assumptions/missing_evidence，不伪造通过。",
      parameters: Type.Object({
        analyses: Type.Optional(
          Type.Array(
            Type.Union([
              Type.Literal("dc_ir_drop"),
              Type.Literal("impedance_crosstalk"),
              Type.Literal("si_pi_geometry"),
              Type.Literal("pdn_ac"),
              Type.Literal("signal_channel"),
              Type.Literal("thermal"),
            ]),
            { description: "可选：指定运行的仿真套件子集，省略则全部运行" },
          ),
        ),
        stackup_preset: Type.Optional(
          Type.Union(
            [
              Type.Literal("jlc_2l_16"),
              Type.Literal("jlc_4l_7628"),
              Type.Literal("jlc_4l_3313"),
              Type.Literal("jlc_6l_3313"),
            ],
            { description: "可选：嘉立创标准叠层预设（省略按实板铜层数自动匹配）" },
          ),
        ),
        copper_weight_oz: Type.Optional(Type.Number({ description: "外层铜厚 (oz)，默认 1" })),
        ambient_temp_c: Type.Optional(Type.Number({ description: "环境温度 (°C)，默认 25" })),
        power_loads: Type.Optional(
          Type.Array(
            Type.Object({
              net: Type.String(),
              current_a: Type.Number(),
              voltage_v: Type.Optional(Type.Number()),
              source_ref: Type.Optional(Type.String()),
              max_drop_pct: Type.Optional(Type.Number()),
              target_impedance_ohm: Type.Optional(Type.Number()),
            }),
            { description: "可选：已知电源轨负载电流与目标阻抗/压降预算" },
          ),
        ),
        diff_pairs: Type.Optional(
          Type.Array(
            Type.Object({
              name: Type.Optional(Type.String()),
              pos_net: Type.String(),
              neg_net: Type.String(),
              target_zdiff_ohm: Type.Optional(Type.Number()),
              max_skew_mm: Type.Optional(Type.Number()),
              min_parallel_ratio: Type.Optional(Type.Number()),
            }),
            { description: "可选：显式指定差分对（省略时也会自动识别 USB/DP-DM/P-N/CAN 等）" },
          ),
        ),
        critical_nets: Type.Optional(Type.Array(Type.String(), { description: "可选：重点做阻抗与阶跃通道仿真的高速/时钟网络列表" })),
        power_dissipation: Type.Optional(
          Type.Array(
            Type.Object({
              ref: Type.String(),
              power_w: Type.Number(),
              max_tj_c: Type.Optional(Type.Number()),
            }),
            { description: "可选：功率器件已知功耗 (W) 与结温上限 (°C)" },
          ),
        ),
        session: Type.Optional(Type.String({ description: "可选：多窗口时指定嘉立创会话 ID" })),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const result = (await postJson(
          "/api/eda/pcb/simulate",
          {
            cwd: ctx.cwd,
            ...params,
          },
          90000,
          signal,
        )) as Record<string, unknown>;
        if (AGENT_ROLE === "pcb_review" && CURRENT_SESSION_ID && result?.ok !== false) {
          const verdict = String(result.verdict ?? "").toLowerCase();
          const counts = (result.counts && typeof result.counts === "object"
            ? result.counts
            : {}) as Record<string, unknown>;
          const blockers = typeof counts.blocker === "number" ? counts.blocker : 0;
          if (verdict === "fail" || blockers > 0) {
            pcbTurnPendingPassReview = false;
            const scope = String(result.recommended_repair_scope ?? "live_micro");
            const notified = await notifyPcbParent(
              ctx.cwd,
              {
                task_id: pcbTurnLastStagedId || "pcb-sim",
                gate_action: "review_feedback",
                verdict: "needs_fix",
                summary: `实板后仿真与 SI/PI 核验检出 ${blockers} 项阻断风险（建议修复路径：${scope}），已零微操打回 pcb_floorplan 处理`,
              },
              signal,
            );
            if (notified) result.parent_callback_scheduled = true;
          }
        }
        return asTextResult(result, result?.ok === false);
      },
    });
  }

  if (
    AGENT_ROLE === "pcb_floorplan" ||
    AGENT_ROLE === "pcb_layout" ||
    AGENT_ROLE === "pcb_review" ||
    AGENT_ROLE === "general"
  ) {
    pi.registerTool({
      name: "eda_pcb_tool_search",
      label: "检索 PCB 脚本工具库索引（L1 渐进）",
      description:
        "PCB 脚本工具库（可执行工具 RAG）L1 轻量检索：按关键字、类别或类型（block / patch / analyze / cli_script）检索内置 Rust/神经求解器、高频 CLI 复合脚本与已沉淀脚本，仅返回极短摘要与使用统计（零上下文污染）。",
      parameters: Type.Object({
        query: Type.Optional(Type.String({ description: "中英文检索词，如 差分等长 / 环形 LED / 铺铜 / 转板 / 叠层 / 规则" })),
        kind: Type.Optional(
          Type.Union(
            [
              Type.Literal("block"),
              Type.Literal("patch"),
              Type.Literal("analyze"),
              Type.Literal("cli_script"),
            ],
            {
              description: "按类型过滤：block（局部成块）/ patch（布线铺铜丝印）/ analyze（诊断）/ cli_script（实机 CLI 复合脚本）",
            },
          ),
        ),
        category: Type.Optional(Type.String({ description: "可选类别：block_synth / routing / tuning / pour / silkscreen / analysis / cli / custom" })),
        tags: Type.Optional(Type.Array(Type.String())),
        source: Type.Optional(Type.Union([Type.Literal("builtin"), Type.Literal("script")])),
        limit: Type.Optional(Type.Number({ description: "返回条数上限，默认 12" })),
      }),
      async execute(_toolCallId, params, signal) {
        const result = (await postJson("/api/eda/pcb/tools/search", params, 15000, signal)) as { ok?: boolean };
        return asTextResult(result, result?.ok === false);
      },
    });

    pi.registerTool({
      name: "eda_pcb_tool_spec",
      label: "读取 PCB 脚本工具库调用契约与参数 Schema（L2）",
      description:
        "PCB 脚本工具库 L2 契约按需加载：命中 tool_id 后读取其参数 JSON Schema、返回值约定、前置条件与示例；常规调用默认不返回 L3 源码，传 include_source=true 可查阅脚本源码（推荐先看 cli.open_or_switch_pcb 学习全功能 EasyEDA CLI 脚本写法）。",
      parameters: Type.Object({
        tool_id: Type.String({ description: "PCB 脚本工具库工具 ID，如 cli.open_or_switch_pcb / cli.import_changes / route.rust_3d / via.resize / block.circular_array" }),
        include_source: Type.Optional(Type.Boolean({ description: "是否附带脚本源码（用于学习 CLI 教学范例或调试/改写脚本），默认 false" })),
      }),
      async execute(_toolCallId, params, signal) {
        const result = (await postJson("/api/eda/pcb/tools/spec", params, 15000, signal)) as { ok?: boolean };
        return asTextResult(result, result?.ok === false);
      },
    });
  }

  if (
    AGENT_ROLE === "pcb_floorplan" ||
    AGENT_ROLE === "pcb_layout" ||
    AGENT_ROLE === "pcb_review" ||
    AGENT_ROLE === "general"
  ) {
    const canCliDoc = AGENT_ROLE === "pcb_floorplan" || AGENT_ROLE === "general";
    const canCliScript = AGENT_ROLE === "pcb_floorplan" || AGENT_ROLE === "general";
    const canSandbox = AGENT_ROLE === "pcb_floorplan" || AGENT_ROLE === "pcb_layout" || AGENT_ROLE === "general";
    const canApplyTool = AGENT_ROLE === "pcb_floorplan" || AGENT_ROLE === "general";
    const toolRunDesc =
      AGENT_ROLE === "pcb_layout"
        ? "PCB 脚本工具库 L3 局部纯沙盒执行器（仅限 block 局部成块与 analyze 只读诊断，严禁生成整板补丁或写实板）：1) mode='tool'（传 tool_id）：运行 PCB 脚本工具库成块器（如 block.circular_array / block.ic_star_micro）或只读诊断（analyze.micro_judge，支持传 block_id）；2) mode='sandbox'（传 script）：在隔离纯 VM 沙盒用只读 pcb/geometry/blockBuilder 产出本绑定模块的 ModuleBlock（自动返回局部色块 PNG）或只读诊断。"
        : AGENT_ROLE === "pcb_review"
          ? "PCB 脚本工具库 L3 纯只读终审诊断与查板执行器（严禁微操改板！仅支持 mode='tool'）：仅限运行只读诊断工具（analyze.micro_judge / analyze.diagnose_bus / analyze.bottleneck）与白名单只读查板/切屏工具（cli.open_or_switch_pcb / cli.board_info / cli.board_outline_read / cli.layers_stackup_read / cli.design_rules_summary / cli.components_summary_read / cli.components_geometry_read / cli.drc_ratlines_read）。严禁调用布线/铺铜/丝印/写板 CLI，发现问题一律结构化打回 pcb_floorplan！"
          : "PCB 脚本工具库 L3、全板布线/铺铜/丝印/精修与全量开放 EasyEDA CLI 统一入口（自动推断 mode，临时脚本直接即写即跑、无需先 eda_pcb_tool_save）：1) mode='tool'（传 tool_id）：1 步调用全板施工工具（route.rust_3d / route.bus_plan / route.tune_* / route.gloss_tracks / route.ripup_nets / via.nudge_off_pad / via.resize / pour.gnd_plane / silk.auto_designators，传 apply=true 原子写入实板或省略暂存为 staged_id）、高频 CLI JS 脚本（cli.open_or_switch_pcb / cli.import_changes / cli.board_info / cli.design_rules_summary / cli.board_outline_read / cli.layers_stackup_read / cli.components_summary_read / cli.components_geometry_read / cli.drc_ratlines_read 及所有已沉淀微调脚本）、成块器（block.*）或诊断（analyze.*）；2) mode='cli_doc'（传 doc_search 或 doc_class+doc_method）：三步渐进查本机权威 API/格式文档；3) mode='cli_script'（传 script，即写即跑）：全量开放实机 EasyEDA CLI 接口（覆盖切屏/建板、叠层/规则与图元快速微调）；4) mode='sandbox'（传 script）：隔离纯 VM 沙盒编写局部成块或只读诊断脚本。";
    pi.registerTool({
      name: "eda_pcb_tool_run",
      label: "统一执行器（PCB 脚本工具库 / 沙盒脚本 / 全量 CLI 查文档与脚本）",
      description: toolRunDesc,
      parameters: Type.Object({
        mode: Type.Optional(
          canCliScript && canSandbox
            ? Type.Union(
                [
                  Type.Literal("tool"),
                  Type.Literal("sandbox"),
                  Type.Literal("cli_doc"),
                  Type.Literal("cli_script"),
                ],
                {
                  description:
                    "执行模式：tool（按 tool_id 自动路由：布线/铺铜/丝印/微操/CLI/分析）/ sandbox（离线沙盒 JS）/ cli_doc（渐进查 API）/ cli_script（全量开放实机 CLI 脚本）",
                },
              )
            : canSandbox
              ? Type.Union([Type.Literal("tool"), Type.Literal("sandbox")], {
                  description: "执行模式：tool（按 tool_id 自动路由）/ sandbox（离线沙盒 JS）",
                })
              : Type.Literal("tool", {
                  description: "纯只读终审执行模式：仅允许 mode='tool' 调用白名单只读 cli.* 查询或 analyze.* 诊断",
                }),
        ),
        tool_id: Type.Optional(Type.String({ description: "mode=tool 时必传：PCB 脚本工具库工具 ID（如 cli.open_or_switch_pcb / cli.import_changes / route.rust_3d / via.resize / analyze.micro_judge）" })),
        ...(canSandbox || canCliScript
          ? {
              script: Type.Optional(
                Type.String({
                  description:
                    "mode=sandbox 时写纯沙盒 JS（pcb/geometry/blockBuilder/patchBuilder）；mode=cli_script 时写实机异步函数体（async (eda, args) => { ... return ...; }，eda.<小写前缀> 如 eda.pcb_Layer，单位 mil，取值 getState_*()，即写即跑无需先保存）",
                }),
              ),
            }
          : {}),
        neighbor_block_ids: Type.Optional(
          Type.Array(Type.String(), {
            description: "可选：已通过 pinned_world_pos_mm 定位的邻块 ID 列表，预览布线会自动避开邻块碰撞体，降低 Stage-2 全板校验降级率",
          }),
        ),
        params: Type.Optional(Type.Record(Type.String(), Type.Any(), { description: "传递给工具或脚本的参数对象（cli_script 里对应 args）" })),
        ...(canCliDoc
          ? {
              doc_target: Type.Optional(
                Type.Union([Type.Literal("api"), Type.Literal("format")], {
                  description: "mode=cli_doc 时指定查 api（默认）还是 format（设计文件格式）",
                }),
              ),
              doc_search: Type.Optional(
                Type.String({ description: "mode=cli_doc 第一步：英文关键词检索（至少 2 字符，与 doc_class 互斥）" }),
              ),
              doc_class: Type.Optional(
                Type.String({ description: "mode=cli_doc 第二步：查单个类/枚举方法列表（如 DMT_Board / PCB_Drc）" }),
              ),
              doc_method: Type.Optional(
                Type.String({ description: "mode=cli_doc 第三步：配合 doc_class 查单个方法完整签名与示例" }),
              ),
              ...(canCliScript
                ? {
                    read_only: Type.Optional(
                      Type.Boolean({ description: "mode=cli_script 可选开关：默认 false（全量开放切屏/建板/属性配置与图元快速微调）；仅纯查询脚本可传 true 以跳过事务并禁止写入 API" }),
                    ),
                  }
                : {}),
            }
          : {}),
        ...(canSandbox
          ? {
              block_id: Type.Optional(Type.String({ description: "当脚本产出 ModuleBlock 时注册保存用的 block_id" })),
            }
          : {}),
        ...(canApplyTool
          ? {
              apply: Type.Optional(
                Type.Boolean({ description: "仅 pcb_floorplan/general 可用：patch 类布线/铺铜/丝印/精修工具校验通过时直接原子写入实板，默认 false（否则自动暂存返回 staged_id）" }),
              ),
            }
          : {}),
        timeout_ms: Type.Optional(Type.Number({ description: "超时毫秒数（沙盒 100~5000，CLI 2000~45000，route.rust_3d 5000~90000）" })),
        session: Type.Optional(Type.String({ description: "可选：多窗口时指定嘉立创会话 ID" })),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const defaultBlockId =
          AGENT_ROLE === "pcb_layout" && BOUND_MODULE_ID && !(typeof params.block_id === "string" && params.block_id.trim())
            ? BOUND_MODULE_ID
            : undefined;
        const innerParamTimeout =
          params.params && typeof params.params === "object" && typeof (params.params as Record<string, unknown>).timeout_ms === "number"
            ? Number((params.params as Record<string, unknown>).timeout_ms)
            : undefined;
        const requestedTimeout =
          typeof params.timeout_ms === "number"
            ? params.timeout_ms
            : innerParamTimeout ?? (params.tool_id === "route.rust_3d" ? 45000 : 40000);
        const httpTimeoutMs = Math.max(65000, Math.min(120000, requestedTimeout + 20000));
        const isWrite = canApplyTool && params.apply === true;
        const result = (await postJson(
          "/api/eda/pcb/tools/run",
          {
            cwd: ctx.cwd,
            ...params,
            ...(defaultBlockId ? { block_id: defaultBlockId } : {}),
            ...(!canApplyTool ? { apply: false } : {}),
          },
          isWrite ? pcbWriteTimeoutMs + httpTimeoutMs : httpTimeoutMs,
          signal,
        )) as Record<string, unknown>;
        if (isWrite) describeUnconfirmedWrite(result);
        const { preview_png_base64, ...rest } = result ?? {};
        if (
          AGENT_ROLE === "pcb_layout" &&
          CURRENT_SESSION_ID &&
          rest?.ok === true &&
          rest?.result_kind === "block"
        ) {
          const blockObj =
            rest.block && typeof rest.block === "object"
              ? (rest.block as Record<string, unknown>)
              : undefined;
          const activeVar =
            blockObj?.active_variant && typeof blockObj.active_variant === "object"
              ? (blockObj.active_variant as Record<string, unknown>)
              : undefined;
          const blockId =
            (typeof blockObj?.block_id === "string" && blockObj.block_id.trim()) ||
            defaultBlockId ||
            BOUND_MODULE_ID ||
            "block";
          pcbTurnLastBlockId = blockId;
          const collisions =
            typeof activeVar?.intra_block_collisions === "number" ? activeVar.intra_block_collisions : 0;
          const judgeAlerts =
            typeof activeVar?.judge_alert_count === "number" ? activeVar.judge_alert_count : 0;
          const converged = collisions === 0 && judgeAlerts === 0;
          const tid = typeof params.tool_id === "string" && params.tool_id.trim() ? params.tool_id.trim() : "sandbox";
          const notified = await notifyPcbParent(
            ctx.cwd,
            {
              task_id: blockId,
              module_id: blockId,
              gate_action: "block_ready",
              verdict: converged ? "pass" : "needs_review",
              summary: `模块拼块 ${blockId} 已通过 ${tid} 构建落盘（碰撞=${collisions}，Micro-Judge 告警=${judgeAlerts}）`,
            },
            signal,
          );
          if (notified) rest.parent_callback_scheduled = true;
        }
        if (
          AGENT_ROLE === "pcb_review" &&
          CURRENT_SESSION_ID &&
          rest?.ok === true &&
          rest?.applied === true
        ) {
          pcbTurnPendingPassReview = false;
          const tid = typeof params.tool_id === "string" && params.tool_id.trim() ? params.tool_id.trim() : "pcb-tool";
          const metaObj =
            rest.meta && typeof rest.meta === "object" ? (rest.meta as Record<string, unknown>) : undefined;
          const unresolved = Array.isArray(metaObj?.unresolved) ? metaObj.unresolved : [];
          const hasUnresolved = unresolved.length > 0;
          const notified = await notifyPcbParent(
            ctx.cwd,
            {
              task_id: pcbTurnLastStagedId || tid,
              gate_action: hasUnresolved ? "review_feedback" : "review_landed",
              verdict: hasUnresolved ? "needs_fix" : "pass",
              summary: hasUnresolved
                ? `pcb_review 通过 ${tid} 落盘了部分布线，但仍有 ${unresolved.length} 条网络未布通，请查看详情`
                : `pcb_review 已通过 PCB 脚本工具库工具 ${tid} 校验并原子落盘至实际 PCB`,
            },
            signal,
          );
          if (notified) rest.parent_callback_scheduled = true;
        }
        if (typeof preview_png_base64 === "string" && preview_png_base64.length > 0) {
          return {
            content: [
              { type: "text" as const, text: compactJson(rest) },
              { type: "image" as const, data: preview_png_base64, mimeType: "image/png" },
            ],
            details: rest,
          };
        }
        return asTextResult(rest, rest?.ok === false);
      },
    });
  }

  if (
    AGENT_ROLE === "pcb_floorplan" ||
    AGENT_ROLE === "pcb_layout" ||
    AGENT_ROLE === "general"
  ) {
    const canSaveCli = AGENT_ROLE === "pcb_floorplan" || AGENT_ROLE === "general";
    const canSaveSandbox = AGENT_ROLE === "pcb_floorplan" || AGENT_ROLE === "pcb_layout" || AGENT_ROLE === "general";
    const canSavePatch = AGENT_ROLE === "pcb_floorplan" || AGENT_ROLE === "general";
    pi.registerTool({
      name: "eda_pcb_tool_save",
      label: "校验并沉淀可复用沙盒/CLI 脚本入 PCB 脚本工具库",
      description:
        canSaveCli && canSaveSandbox
          ? "将跑通的 PCB 沙盒脚本（block / patch / analyze）或全功能实机快速微调 CLI JS 脚本（cli_script）经安全审计与校验后沉淀为 PCB 脚本工具库 verified 工具，下次 1 步检索复用。"
          : canSaveCli
            ? "将跑通的全功能实机快速微调 CLI JS 脚本（cli_script）经安全审计与校验后沉淀为 PCB 脚本工具库 verified 工具，供后续快速微调 1 步检索复用。"
            : "将跑通的纯局部沙盒脚本（block / analyze）经安全审计与校验后沉淀为 PCB 脚本工具库 verified 工具，下次 1 步检索复用。",
      parameters: Type.Object({
        tool_id: Type.String({ description: "唯一工具 ID（小写字母开头，推荐 script.<name> 或 cli.<name>，禁覆盖内置工具）" }),
        kind:
          canSavePatch
            ? Type.Union([
                Type.Literal("block"),
                Type.Literal("patch"),
                Type.Literal("analyze"),
                Type.Literal("cli_script"),
              ])
            : canSaveCli
              ? Type.Literal("cli_script")
              : Type.Union([Type.Literal("block"), Type.Literal("analyze")]),
        category: Type.Optional(Type.String({ description: "类别：block_synth / routing / tuning / pour / silkscreen / analysis / cli / custom" })),
        title: Type.String({ description: "简短中文标题" }),
        summary: Type.String({ description: "L1 一句话用途摘要（用于检索召回）" }),
        tags: Type.Optional(Type.Array(Type.String(), { description: "检索标签列表" })),
        params_schema: Type.Optional(Type.Record(Type.String(), Type.Any(), { description: "L2 参数 JSON Schema" })),
        returns_spec: Type.Optional(Type.String({ description: "L2 返回值约定说明" })),
        preconditions: Type.Optional(Type.Array(Type.String())),
        examples: Type.Optional(
          Type.Array(
            Type.Object({
              title: Type.String(),
              params: Type.Record(Type.String(), Type.Any()),
            }),
          ),
        ),
        notes: Type.Optional(Type.String()),
        script_source: Type.String({ description: "经验证的纯沙盒或 CLI JS 脚本源码" }),
        smoke_test_params: Type.Optional(
          Type.Record(Type.String(), Type.Any(), { description: "入库前冒烟自测用的参数对象" }),
        ),
        session: Type.Optional(Type.String({ description: "可选：多窗口时指定嘉立创会话 ID" })),
      }),
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const result = (await postJson(
          "/api/eda/pcb/tools/save",
          {
            cwd: ctx.cwd,
            ...params,
          },
          60000,
          signal,
        )) as { ok?: boolean };
        return asTextResult(result, result?.ok === false);
      },
    });
  }

  // Dynamically sync optional vision / OCR tools against tools-config.json before each turn
  // so disabled tools are completely hidden from the model and toggling in Settings takes effect live.
  pi.on("before_agent_start", () => {
    pcbTurnParentNotified = false;
    pcbTurnPendingPassReview = false;
    const flags = readToolsEnabledState();
    const current = pi.getActiveTools();
    let next = current;

    if (
      AGENT_ROLE === "selection" ||
      AGENT_ROLE === "script" ||
      AGENT_ROLE === "audit" ||
      AGENT_ROLE === "pcb_handoff" ||
      AGENT_ROLE === "general"
    ) {
      const hasVision = next.includes("eda_analyze_image");
      if (!flags.visionEnabled && hasVision) {
        next = next.filter((name) => name !== "eda_analyze_image");
      } else if (flags.visionEnabled && !hasVision) {
        next = [...next, "eda_analyze_image"];
      }
    } else if (next.includes("eda_analyze_image")) {
      next = next.filter((name) => name !== "eda_analyze_image");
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

  // Seamless zero-new-tool fallback wakeup for Block-First PCB child sessions (`pcb_layout` / `pcb_review`):
  // If the child finishes a turn (after any `ask_user` interaction completes) without an earlier tool-hook
  // having scheduled `notify_parent` (e.g. review passed but user deferred landing, or child hit a blocker),
  // schedule parent wakeup right before `agent_settled` fires. Skips cleanly if user explicitly aborted.
  pi.on("agent_end", async (event, ctx) => {
    if (!CURRENT_SESSION_ID || pcbTurnParentNotified) return;
    if (AGENT_ROLE !== "pcb_layout" && AGENT_ROLE !== "pcb_review") return;
    const msgs = Array.isArray((event as { messages?: unknown[] })?.messages)
      ? ((event as { messages: Array<{ stopReason?: string }> }).messages)
      : [];
    const lastMsg = msgs.length > 0 ? msgs[msgs.length - 1] : undefined;
    if (lastMsg?.stopReason === "aborted") return;
    if (AGENT_ROLE === "pcb_layout") {
      const modId = pcbTurnLastBlockId || BOUND_MODULE_ID || "pcb-layout";
      const isErr = lastMsg?.stopReason === "error";
      await notifyPcbParent(ctx.cwd, {
        task_id: modId,
        module_id: modId,
        gate_action: "layout_feedback",
        verdict: isErr ? "error" : "needs_review",
        summary: isErr
          ? `局部成块子会话 (${modId}) 本轮执行异常中断，未提交收敛拼块，请查看详情`
          : `局部成块子会话 (${modId}) 本轮已结束但尚未提交新拼块，请查看回复摘要`,
      });
    } else {
      const stagedId = pcbTurnLastStagedId || "pcb-review";
      await notifyPcbParent(ctx.cwd, {
        task_id: stagedId,
        gate_action: "review_feedback",
        verdict: pcbTurnPendingPassReview ? "needs_review" : "info",
        summary: pcbTurnPendingPassReview
          ? `沙箱暂存单 ${stagedId} 本轮已完成审单核验（尚未执行实板落盘），请查看最新回复摘录决定下一步`
          : `pcb_review 终审子会话本轮已结束，请查看最新回复摘要`,
      });
    }
  });
}
