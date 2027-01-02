import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Type } from "typebox";
import type { registerSchScript } from "../schScriptAgent";
import { compactJson } from "../offload";
import { createInteractiveSlimState } from "../interactiveSlim";
import { clearSchSlimState, createSchSlimState } from "../schSlim";

export const DEFAULT_BLANK_PAGE_RE = /^(p\d+|page\s*\d+|schematic\s*page\s*\d+|原理图页\s*\d+)$/i;
export const LESSON_VERIFIER_ROLES = new Set<string>(["audit", "pcb_review", "orchestrator"]);
export const CUSTOM_OPTION_RE = /^(其他|其它|other)\s*([（(].*[）)])?$/i;
export const PCB_WRITE_TIMEOUT_MS = 330_000;

export const CANONICAL_STAGE_BY_ROLE: Record<string, string> = {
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

export interface EdaToolEnv {
  readonly daemonUrl: string;
  readonly pinionUrl: string;
  readonly agentRole: string;
  readonly currentSessionId: string;
  readonly identityToken: string;
  readonly boundTargetPage: string;
  readonly boundTargetPageUuid: string;
  readonly boundModuleId: string;
  readonly boundReworkRefs: readonly string[];
  readonly legacyPcbGates: boolean;
  readonly boundDispatchEpoch: number | undefined;
  readonly extensionDir: string;
}

export interface OwnedPagesState {
  readonly ownedScriptPages: Set<string>;
  readonly hydratedOwnedPageDirs: Set<string>;
}

export interface PcbTurnState {
  parentNotified: boolean;
  pendingPassReview: boolean;
  lastBlockId: string;
  lastStagedId: string;
}

export interface EdaToolRuntime {
  readonly env: EdaToolEnv;
  readonly ownedPages: OwnedPagesState;
  readonly pcbTurn: PcbTurnState;
  readonly script: ReturnType<typeof registerSchScript> | undefined;
  readonly interactiveState: ReturnType<typeof createInteractiveSlimState>;
  readonly schState: ReturnType<typeof createSchSlimState>;
  getBaselineEpoch(): number;
  resetAllDeltaBaselines(): void;
  selectSchState(
    reqEpoch: number,
    reqSessionId: string | undefined,
    ctx?: { sessionManager?: unknown },
  ): ReturnType<typeof createSchSlimState>;
  selectInteractiveState(
    reqEpoch: number,
    reqSessionId: string | undefined,
    ctx?: { sessionManager?: unknown },
  ): ReturnType<typeof createInteractiveSlimState>;
  schematicWrite(
    page: string | undefined,
    cwd: string,
    signal?: AbortSignal,
    changesDrawing?: boolean,
  ): (url: string, data: Record<string, unknown>, timeout: number) => Promise<unknown>;
  buildIdentityHeaders(extra?: Record<string, string>): Record<string, string>;
  resolveLiveSessionId(ctx?: { sessionManager?: unknown }): string | undefined;
  hydrateOwnedScriptPages(cwd: string | undefined): void;
  persistOwnedScriptPages(cwd: string | undefined): void;
  resolveBoundPage(
    requested: string | undefined,
    enforceWriteIsolation: boolean,
    cwd?: string,
  ): { ok: true; page?: string } | { ok: false; error: string };
  readToolsEnabledState(): {
    visionEnabled: boolean;
    ocrEnabled: boolean;
    memoryEnabled: boolean;
  };
  getJson(endpoint: string, timeoutMs?: number, signal?: AbortSignal): Promise<unknown>;
  postJson(
    endpoint: string,
    body: Record<string, unknown>,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<unknown>;
  postPinionJson(
    endpoint: string,
    body: Record<string, unknown>,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<unknown>;
  notifyPcbParent(
    cwd: string,
    payload: {
      task_id: string;
      module_id?: string;
      gate_action: string;
      verdict?: string;
      summary: string;
      review_stage?: "land_placement" | "electrical_signoff" | "final_export";
      recommended_scope?: string;
      round?: number;
      copper_revision?: number;
      silk_revision?: number;
      report_md_path?: string;
      contract_json_path?: string;
      open_blockers?: unknown[];
      waived_count?: number;
      gate_snapshot?: Record<string, string>;
    },
    signal?: AbortSignal,
  ): Promise<boolean>;
}

export function readEdaToolEnv(extensionDir: string): EdaToolEnv {
  const rawDispatchEpoch = Number(process.env.EDA_DISPATCH_EPOCH);
  return {
    daemonUrl: (process.env.EDA_DAEMON_URL || "http://127.0.0.1:49620").replace(/\/+$/, ""),
    pinionUrl: (process.env.PINION_UI_URL || "http://127.0.0.1:49630").replace(/\/+$/, ""),
    agentRole: (process.env.EDA_AGENT_ROLE || "general").trim().toLowerCase(),
    currentSessionId: (process.env.EDA_SESSION_ID || "").trim(),
    identityToken: (process.env.EDA_IDENTITY_TOKEN || "").trim(),
    boundTargetPage: (process.env.EDA_TARGET_PAGE || "").trim(),
    boundTargetPageUuid: (process.env.EDA_TARGET_PAGE_UUID || "").trim(),
    boundModuleId: (process.env.EDA_MODULE_ID || "").trim(),
    boundReworkRefs: (process.env.EDA_REWORK_REFS || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    legacyPcbGates: process.env.EDA_PCB_LEGACY_GATES === "1",
    boundDispatchEpoch:
      Number.isInteger(rawDispatchEpoch) && rawDispatchEpoch > 0 ? rawDispatchEpoch : undefined,
    extensionDir,
  };
}

export function createOwnedPagesState(env: EdaToolEnv): OwnedPagesState {
  return {
    ownedScriptPages: new Set<string>(
      [env.boundTargetPage, env.boundTargetPageUuid]
        .filter(Boolean)
        .map((v) => v.toLowerCase()),
    ),
    hydratedOwnedPageDirs: new Set<string>(),
  };
}

function ownedPagesFilePath(env: EdaToolEnv, cwd: string | undefined): string | null {
  const dir = (cwd ?? "").trim();
  if (!dir || !env.currentSessionId || env.agentRole !== "script") return null;
  const safeId = env.currentSessionId.replace(/[^a-zA-Z0-9._-]+/g, "_");
  return path.join(dir, ".eda-agent", "sessions", `${safeId}.owned-pages.json`);
}

export function hydrateOwnedScriptPagesForEnv(
  env: EdaToolEnv,
  state: OwnedPagesState,
  cwd: string | undefined,
): void {
  const fp = ownedPagesFilePath(env, cwd);
  if (!fp || state.hydratedOwnedPageDirs.has(fp)) return;
  state.hydratedOwnedPageDirs.add(fp);
  try {
    if (!fs.existsSync(fp)) return;
    const raw = JSON.parse(fs.readFileSync(fp, "utf8")) as unknown;
    if (Array.isArray(raw)) {
      for (const entry of raw) {
        if (typeof entry === "string" && entry.trim()) {
          state.ownedScriptPages.add(entry.trim().toLowerCase());
        }
      }
    }
  } catch {
    // non-fatal
  }
}

export function persistOwnedScriptPagesForEnv(
  env: EdaToolEnv,
  state: OwnedPagesState,
  cwd: string | undefined,
): void {
  const fp = ownedPagesFilePath(env, cwd);
  if (!fp) return;
  try {
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.writeFileSync(fp, JSON.stringify([...state.ownedScriptPages].sort()), "utf8");
  } catch {
    // non-fatal
  }
}

export function resolveCanonicalStage(role: string): string {
  return CANONICAL_STAGE_BY_ROLE[role] ?? "general";
}

/**
 * Immutable process-level identity headers injected on every daemon / Pinion HTTP request.
 * Model-supplied tool arguments can never overwrite these values.
 */
export function buildIdentityHeadersForEnv(
  env: EdaToolEnv,
  extra?: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = {
    ...(extra ?? {}),
    "x-eda-agent-role": env.agentRole,
  };
  if (env.currentSessionId) {
    headers["x-eda-session-id"] = env.currentSessionId;
  }
  if (env.identityToken) {
    headers["x-eda-identity-token"] = env.identityToken;
  }
  if (env.boundModuleId) {
    headers["x-eda-module-id"] = env.boundModuleId;
  }
  if (env.boundReworkRefs.length > 0) {
    headers["x-eda-rework-refs"] = env.boundReworkRefs.join(",");
  }
  if (env.boundDispatchEpoch !== undefined) {
    headers["x-eda-dispatch-epoch"] = String(env.boundDispatchEpoch);
  }
  return headers;
}

export function normalizeLessonStageAlias(raw: string | undefined): string | undefined {
  const s = (raw ?? "").trim().toLowerCase();
  if (!s) return undefined;
  if (s === "pcb_handoff" || s === "pcb_floorplan" || s === "pcb_layout" || s === "pcb_review") {
    return "pcb";
  }
  return s;
}

export function computeModuleCircuitYamlHash(
  cwd: string | undefined,
  taskId: string | undefined,
): string | undefined {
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

export function resolveToolsConfigPath(extensionDir: string): string | null {
  const explicit = process.env.EDA_TOOLS_CONFIG_PATH?.trim();
  if (explicit) return explicit;
  const piHome = process.env.PI_CODING_AGENT_DIR?.trim();
  if (piHome) return path.join(piHome, "tools-config.json");
  try {
    return path.resolve(extensionDir, "..", "..", "tools-config.json");
  } catch {
    return null;
  }
}

export function readToolsEnabledStateForDir(extensionDir: string): {
  visionEnabled: boolean;
  ocrEnabled: boolean;
  memoryEnabled: boolean;
} {
  try {
    const cfgPath = resolveToolsConfigPath(extensionDir);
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

export function resolveBoundPageForEnv(
  env: EdaToolEnv,
  state: OwnedPagesState,
  requested: string | undefined,
  enforceWriteIsolation: boolean,
  cwd?: string,
): { ok: true; page?: string } | { ok: false; error: string } {
  const req = (requested ?? "").trim();
  if (env.agentRole !== "script" || !env.boundTargetPage) {
    return { ok: true, page: req || undefined };
  }
  hydrateOwnedScriptPagesForEnv(env, state, cwd);
  if (!req) {
    return { ok: true, page: env.boundTargetPage };
  }
  if (enforceWriteIsolation && !state.ownedScriptPages.has(req.toLowerCase())) {
    return {
      ok: false,
      error: `图页隔离拦截：当前脚本子会话已强绑定专属图页 "${env.boundTargetPage}"，禁止向其他模块图页 "${req}" 写入！若本模块页满需要扩展子页，请先调用 eda_sch_edit(action="create_page", page_name="...") 创建专属新页。`,
    };
  }
  return { ok: true, page: req };
}

export function createFetchSignal(
  timeoutMs: number,
  signal?: AbortSignal,
): { signal: AbortSignal; isTimedOut: () => boolean; cleanup: () => void } {
  const ac = new AbortController();
  let timedOut = false;
  const onOuterAbort = () => {
    // Avoid passing cross-realm Error objects into AbortController.abort() in Bun/jiti extensions,
    // which can trigger JSC's "First argument must be an Error object" inside Error.prepareStackTrace.
    ac.abort();
  };
  if (signal?.aborted) {
    onOuterAbort();
    return { signal: ac.signal, isTimedOut: () => false, cleanup: () => {} };
  }
  const timer = setTimeout(() => {
    timedOut = true;
    ac.abort();
  }, timeoutMs);
  (timer as unknown as { unref?: () => void }).unref?.();
  if (signal) {
    signal.addEventListener("abort", onOuterAbort, { once: true });
  }
  return {
    signal: ac.signal,
    isTimedOut: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      if (signal) {
        signal.removeEventListener("abort", onOuterAbort);
      }
    },
  };
}

export async function getJsonForEnv(
  env: EdaToolEnv,
  endpoint: string,
  timeoutMs = 15000,
  signal?: AbortSignal,
): Promise<unknown> {
  if (signal?.aborted) {
    return { ok: false, aborted: true, error: "操作已被用户停止" };
  }
  const fetchScope = createFetchSignal(timeoutMs, signal);
  try {
    const res = await fetch(`${env.daemonUrl}${endpoint}`, {
      method: "GET",
      headers: buildIdentityHeadersForEnv(env, { Accept: "application/json" }),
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
    if (fetchScope.isTimedOut()) {
      return { ok: false, timed_out: true, error: `请求超时 (${timeoutMs}ms): ${endpoint}` };
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    fetchScope.cleanup();
  }
}

export async function postJsonForEnv(
  env: EdaToolEnv,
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
    const res = await fetch(`${env.daemonUrl}${endpoint}`, {
      method: "POST",
      headers: buildIdentityHeadersForEnv(env, { "Content-Type": "application/json" }),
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
    if (fetchScope.isTimedOut()) {
      return { ok: false, timed_out: true, error: `请求超时 (${timeoutMs}ms): ${endpoint}` };
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    fetchScope.cleanup();
  }
}

export async function postPinionJsonForEnv(
  env: EdaToolEnv,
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
    const res = await fetch(`${env.pinionUrl}${endpoint}`, {
      method: "POST",
      headers: buildIdentityHeadersForEnv(env, { "Content-Type": "application/json" }),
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
    if (fetchScope.isTimedOut()) {
      return { ok: false, timed_out: true, error: `请求超时 (${timeoutMs}ms): ${endpoint}` };
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    fetchScope.cleanup();
  }
}

export function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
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
export function stringEnum<T extends readonly string[]>(values: T, description: string) {
  return Type.Unsafe<T[number]>({ type: "string", enum: [...values], description });
}

export function asTextResult(data: unknown, isError = false) {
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

export function looksLikePdfBinaryText(text: string): boolean {
  const idx = text.indexOf("%PDF-");
  return idx >= 0 && idx <= PDF_MAGIC_LOOKAHEAD_CHARS;
}

export function buildPdfReadRedirectText(filePath: string | null): string {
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

export function resolveLiveSessionIdForEnv(
  env: EdaToolEnv,
  ctx?: { sessionManager?: unknown },
): string | undefined {
  try {
    const sm = ctx?.sessionManager as { getSessionId?: () => unknown } | undefined;
    const live = typeof sm?.getSessionId === "function" ? sm.getSessionId() : undefined;
    if (typeof live === "string" && live.trim()) return live.trim();
  } catch {
    /* fall through to env */
  }
  return env.currentSessionId || undefined;
}

export function attachLocalPngs(
  meta: Record<string, unknown>,
  paths: Array<{ label: string; filePath?: string }>,
) {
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
}

export function describeUnconfirmedWrite(result: Record<string, unknown>): void {
  if (result?.code === "CANVAS_BUSY" || result?.commit_state === "NOT_COMMITTED") {
    return;
  }
  if (result?.ok === false && /time[ -]?out|timed out|超时|fetch failed/i.test(String(result.error))) {
    result.write_unconfirmed = true;
    result.commit_state = "UNCONFIRMED";
    result.recovery = "写入可能仍在执行。先查 list_staged、list_undo 或 cli.board_outline_read 核对实板，确认结果前不要盲目重放写入。";
  }
}

// Shared PinAlignSchema for script & audit layout/re-routing tools
export const PinAlignSchema = Type.Object(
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

// Shared V4 PCB board partition identity schema (used across local preview, floorplan, reconcile, gate & passive-array tools)
export const pcbIdentitySchema = Type.Optional(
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

export const singleEditSchema = Type.Union([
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

export function createToolRuntime(
  env: EdaToolEnv,
  ownedPages: OwnedPagesState,
  script: ReturnType<typeof registerSchScript> | undefined,
): EdaToolRuntime {
  const interactiveState = createInteractiveSlimState();
  const schState = createSchSlimState();
  let baselineEpoch = 0;

  const pcbTurn: PcbTurnState = {
    parentNotified: false,
    pendingPassReview: false,
    lastBlockId: env.boundModuleId || "",
    lastStagedId: "",
  };

  const resolveLiveSessionId = (ctx?: { sessionManager?: unknown }) =>
    resolveLiveSessionIdForEnv(env, ctx);

  const postJson = (
    endpoint: string,
    body: Record<string, unknown>,
    timeoutMs = 25000,
    signal?: AbortSignal,
  ) => postJsonForEnv(env, endpoint, body, timeoutMs, signal);

  const postPinionJson = (
    endpoint: string,
    body: Record<string, unknown>,
    timeoutMs = 25000,
    signal?: AbortSignal,
  ) => postPinionJsonForEnv(env, endpoint, body, timeoutMs, signal);

  return {
    env,
    ownedPages,
    pcbTurn,
    script,
    interactiveState,
    schState,
    getBaselineEpoch: () => baselineEpoch,
    resetAllDeltaBaselines: () => {
      baselineEpoch += 1;
      interactiveState.voxelByTicket.clear();
      clearSchSlimState(schState);
    },
    selectSchState: (reqEpoch, reqSessionId, ctx) =>
      reqEpoch === baselineEpoch && reqSessionId === resolveLiveSessionId(ctx)
        ? schState
        : createSchSlimState(),
    selectInteractiveState: (reqEpoch, reqSessionId, ctx) =>
      reqEpoch === baselineEpoch && reqSessionId === resolveLiveSessionId(ctx)
        ? interactiveState
        : createInteractiveSlimState(),
    schematicWrite: (page, cwd, signal, changesDrawing = true) =>
      (url, data, timeout) =>
        script && changesDrawing
          ? script.mutate(url, data, timeout, { page, cwd, signal })
          : postJson(url, data, timeout, signal),
    buildIdentityHeaders: (extra) => buildIdentityHeadersForEnv(env, extra),
    resolveLiveSessionId,
    hydrateOwnedScriptPages: (cwd) => hydrateOwnedScriptPagesForEnv(env, ownedPages, cwd),
    persistOwnedScriptPages: (cwd) => persistOwnedScriptPagesForEnv(env, ownedPages, cwd),
    resolveBoundPage: (requested, enforceWriteIsolation, cwd) =>
      resolveBoundPageForEnv(env, ownedPages, requested, enforceWriteIsolation, cwd),
    readToolsEnabledState: () => readToolsEnabledStateForDir(env.extensionDir),
    getJson: (endpoint, timeoutMs = 15000, signal) =>
      getJsonForEnv(env, endpoint, timeoutMs, signal),
    postJson,
    postPinionJson,
    notifyPcbParent: async (cwd, payload, signal) => {
      if (
        !env.currentSessionId ||
        (env.agentRole !== "pcb_layout" &&
          env.agentRole !== "pcb_review" &&
          env.agentRole !== "pcb_silkscreen")
      ) {
        return false;
      }
      try {
        const cb = (await postPinionJson(
          "/api/eda/subsession",
          {
            action: "notify_parent",
            session_id: env.currentSessionId,
            cwd,
            role: env.agentRole,
            ...payload,
          },
          5000,
          signal,
        )) as
          | { ok?: boolean; notified?: boolean; data?: { ok?: boolean; notified?: boolean } }
          | null
          | undefined;
        const cbData = (
          cb && typeof cb === "object" && cb.data && typeof cb.data === "object" ? cb.data : cb
        ) as { notified?: boolean } | null | undefined;
        if (cbData?.notified === true) {
          pcbTurn.parentNotified = true;
          return true;
        }
      } catch {
        // Non-fatal: sandbox artifacts and staged patches are already persisted on disk
      }
      return false;
    },
  };
}
