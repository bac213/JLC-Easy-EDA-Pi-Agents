import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  applyDirectNetsToCurrentBlock,
  blockWork, current, describe, guardConnect, guardPlace, guardSandbox, invalidate, lockedInput, nextParts, pending, readyForCheck, recordCommit, recordConnect,
  recordPlace, reconcilePlacement, resyncQueueWithBlueprint, reviewed, reviewRefs, schedule, type Queue, type ReviewMode,
} from "./schBlocks";
import type { ScriptActiveTelemetry } from "./cotGuard";

type Data = Record<string, unknown>;
type Post = (endpoint: string, body: Data, timeout: number, signal?: AbortSignal) => Promise<unknown>;
type Call = { cwd: string; signal?: AbortSignal; page?: string };
type Place = {
  block_action?: string; block_id?: number; direct_nets?: string[]; preview_only?: boolean;
  components?: Array<Data & { ref: string }>; draft_nets?: Array<{ name: string; pins: string[] }>;
  wire_paths?: Array<{ net: string; points: number[][]; show_label?: boolean }>;
  flag_overrides?: Array<Data & { net: string }>;
  force?: boolean;
  block_title?: string; block_description?: string;
  use_draft_prior?: boolean; region_box?: unknown; notes?: unknown;
};
const checkpoint = "eda.sch-blocks.v1";
const failure = (error: string, q?: Queue) => ({ ok: false, error, ...(q ? { block: describe(q) } : {}) });

/** Defense-in-depth payload guard for MiniMax Coding Plan Anthropic endpoints:
 * - Translates legacy budget thinking to adaptive + output_config.effort if models.json lacked compat,
 *   stripping the legacy Claude 3.7 interleaved-thinking beta header and clamping DeepSeek-Flash effort.
 * - Caps max_tokens at 16384 during active micro-block execution to prevent runaway COT loops.
 * Never change the user's chosen effort (except clamping unsupported levels), a disabled request, or a different provider. */
export function scriptPayload(payload: unknown, model: { api: string; provider: string; id: string } | undefined,
  level: string | undefined, active: boolean) {
  if (!model || model.api !== "anthropic-messages" || model.provider !== "minimax-cn-coding-plan" ||
      !/^(?:MiniMax-M(?:3\.1|4)|DeepSeek-Flash)(?:-|$)/i.test(model.id) || !level || level === "off" ||
      !payload || typeof payload !== "object") return;
  const p = payload as Data;
  const thinking = p.thinking as Data | undefined;
  if (thinking?.type !== "enabled" && thinking?.type !== "adaptive") return;
  const config = (p.output_config ?? {}) as Data;
  const isDeepSeekFlash = /^DeepSeek-Flash$/i.test(model.id);
  const normalizedLevel =
    level === "minimal"
      ? "low"
      : isDeepSeekFlash && level === "medium"
        ? "high"
        : isDeepSeekFlash && level === "xhigh"
          ? "max"
          : level;
  const effort = config.effort ?? normalizedLevel;
  const next: Data = {
    ...p,
    thinking: { type: "adaptive", ...(thinking.display ? { display: thinking.display } : {}) },
    output_config: { ...config, effort },
    ...(active && typeof p.max_tokens === "number" ? { max_tokens: Math.min(p.max_tokens, 16384) } : {}),
  };
  if (Array.isArray(p.betas)) {
    const filteredBetas = p.betas.filter((b) => b !== "interleaved-thinking-2025-05-14");
    if (filteredBetas.length > 0) next.betas = filteredBetas;
    else delete next.betas;
  }
  return next;
}

interface BlockTelemetryEntry {
  blockIndex: number;
  attemptCount: number;
  phase?: string;
  issues: string[];
  lastSandboxClean?: boolean;
  hasReworkSignal: boolean;
}

function summarizeReceiptIssues(items: readonly string[], maxItems = 3, maxLen = 160): string {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of items) {
    const s = raw.replace(/\s+/g, " ").trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    unique.push(s);
    if (unique.length >= maxItems) break;
  }
  const joined = unique.join("；");
  return joined.length <= maxLen ? joined : `${joined.slice(0, maxLen - 1)}…`;
}

function collectReceiptIssues(result?: Data, q?: Queue): string[] {
  const out: string[] = [];
  const pushItem = (v: unknown) => {
    if (typeof v === "string" && v.trim()) {
      out.push(v.trim());
    } else if (v && typeof v === "object") {
      const obj = v as Record<string, unknown>;
      const msg = obj.message ?? obj.detail ?? obj.reason ?? obj.summary;
      if (typeof msg === "string" && msg.trim()) out.push(msg.trim());
    }
  };
  if (result) {
    if (Array.isArray(result.issues)) result.issues.forEach(pushItem);
    if (Array.isArray(result.errors)) result.errors.forEach(pushItem);
    if (result.ok === false && typeof result.error === "string" && result.error.trim()) {
      out.push(result.error.trim());
    }
    const dj = result.draft_judge as { status?: unknown; alerts?: unknown } | undefined;
    if (dj && Array.isArray(dj.alerts)) dj.alerts.forEach(pushItem);
  }
  if (q?.progress.issues?.length) q.progress.issues.forEach(pushItem);
  if (q?.progress.review?.trim()) out.push(q.progress.review.trim());
  return out;
}

/** Script-only controller. The daemon still owns every physical write and collision check. */
export function registerSchScript(
  pi: ExtensionAPI,
  post: Post,
  boundPage: string,
  uuid: string,
  task: string,
  opts?: { managedByCotGuard?: boolean },
) {
  const queues = new Map<string, Queue>();
  const busy = new Set<string>();
  const checkCanvas = new WeakSet<Queue>();
  const telemetryByPage = new Map<string, BlockTelemetryEntry>();
  let epoch = 0;
  const pageKey = (page?: string) => {
    const name = (page || boundPage).toLowerCase();
    return uuid && name === uuid.toLowerCase() ? boundPage.toLowerCase() || name : name;
  };
  function save(page: string, q: Queue, initial = false) {
    queues.set(page, q);
    // Non-LLM entries follow the actual session branch. Save the plan just once.
    pi.appendEntry(checkpoint, { page, ...(initial ? { plan: q.plan } : {}), progress: structuredClone(q.progress) });
  }
  function restore(entries: readonly unknown[]) {
    epoch++;
    queues.clear();
    busy.clear();
    telemetryByPage.clear();
    for (const entry of entries as Array<{ type: string; customType?: string; data?: Queue & { page: string } }>) {
      if (entry.type !== "custom" || entry.customType !== checkpoint || !entry.data) continue;
      const { page, progress } = entry.data;
      const plan = entry.data.plan ?? queues.get(page)?.plan;
      if (plan && (!plan.task || !task || plan.task === task)) queues.set(page, { plan, progress: structuredClone(progress) });
    }
    for (const q of queues.values()) if (current(q)) checkCanvas.add(q);
  }
  pi.on("session_start", (_, ctx) => restore(ctx.sessionManager.getBranch()));
  pi.on("session_tree", (_, ctx) => restore(ctx.sessionManager.getBranch()));
  pi.on("session_shutdown", () => restore([]));
  const activeEntry = (): [string, Queue] | undefined => {
    for (const entry of queues.entries()) {
      if (current(entry[1])) return entry;
    }
    return undefined;
  };
  const active = () => activeEntry()?.[1];
  pi.on("before_provider_request", (ev, ctx) => scriptPayload(ev.payload, ctx.model, ctx.thinkingLevel, !!active()));

  // Thinking timeouts & 32k token circuit-breaking are owned by `cotGuard` (no hardcoded 120s default here).
  // Only arm an explicit-env standalone active-block clock when invoked outside `cotGuard`
  // with `EDA_SCH_THINK_TIMEOUT_MS` explicitly configured.
  if (!opts?.managedByCotGuard && process.env.EDA_SCH_THINK_TIMEOUT_MS !== undefined) {
    const explicitTimeout = Number(process.env.EDA_SCH_THINK_TIMEOUT_MS);
    if (Number.isFinite(explicitTimeout) && explicitTimeout > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const disarm = () => { clearTimeout(timer); timer = undefined; };
      pi.on("message_update", (ev, ctx) => {
        const type = ev.assistantMessageEvent.type;
        if (type !== "thinking_delta" && type !== "thinking_start") { disarm(); return; }
        if (timer) return;
        const q = active();
        if (!q) return;
        const turn = epoch;
        timer = setTimeout(() => {
          timer = undefined;
          if (turn !== epoch || active() !== q || ctx.signal?.aborted || ctx.isIdle()) return;
          ctx.ui.notify("当前块长时间只有思考输出，已暂停。续跑时用 eda_sch_place(block_action=\"status\") 核对进度，勿重复落件。", "warning");
          ctx.abort();
        }, explicitTimeout);
        timer.unref?.();
      });
      pi.on("message_end", disarm);
      pi.on("tool_execution_start", disarm);
      pi.on("agent_end", disarm);
      pi.on("session_shutdown", disarm);
      pi.on("session_tree", disarm);
      pi.on("session_start", disarm);
    }
  }

  function updateTelemetry(
    page: string,
    q: Queue | undefined,
    kind: "preview" | "sandbox" | "commit" | "place" | "connect" | "reviewed",
    result?: Data,
  ) {
    if (!q || !current(q)) {
      telemetryByPage.delete(page);
      return;
    }
    const idx = q.progress.index;
    const prev = telemetryByPage.get(page);
    const sameBlock = Boolean(prev && prev.blockIndex === idx);
    let attemptCount = sameBlock ? prev!.attemptCount : 0;
    let lastSandboxClean = sameBlock ? prev!.lastSandboxClean : undefined;
    let phase: string | undefined = sameBlock ? prev!.phase : undefined;
    const issues = collectReceiptIssues(result, q);

    if (kind === "preview") {
      telemetryByPage.set(page, {
        blockIndex: idx,
        attemptCount: 0,
        phase: describe(q).phase,
        issues: [],
        lastSandboxClean: undefined,
        hasReworkSignal: false,
      });
      return;
    }
    if (kind === "sandbox") {
      attemptCount += 1;
      phase = "sandbox";
      lastSandboxClean = result?.clean === true;
      const hasRework = result?.clean === false || result?.ok === false || issues.length > 0 || attemptCount >= 2;
      telemetryByPage.set(page, {
        blockIndex: idx,
        attemptCount,
        phase,
        issues,
        lastSandboxClean,
        hasReworkSignal: hasRework,
      });
      return;
    }
    if (kind === "commit") {
      if (result?.ok !== true) {
        attemptCount += 1;
        telemetryByPage.set(page, {
          blockIndex: idx,
          attemptCount,
          phase: "sandbox",
          issues,
          lastSandboxClean: false,
          hasReworkSignal: true,
        });
        return;
      }
      const desc = describe(q);
      telemetryByPage.set(page, {
        blockIndex: idx,
        attemptCount: sameBlock ? attemptCount : 0,
        phase: desc.phase,
        issues,
        lastSandboxClean: sameBlock ? lastSandboxClean : undefined,
        hasReworkSignal: desc.phase === "review" || issues.length > 0,
      });
      return;
    }
    if (kind === "reviewed") {
      const desc = describe(q);
      telemetryByPage.set(page, {
        blockIndex: idx,
        attemptCount: sameBlock ? attemptCount + 1 : 0,
        phase: desc.phase,
        issues,
        lastSandboxClean: undefined,
        hasReworkSignal: desc.phase === "review" || issues.length > 0,
      });
      return;
    }
    // place / connect
    const desc = describe(q);
    const djStatus = (result?.draft_judge as { status?: unknown } | undefined)?.status;
    const hasJudgeAlert = typeof djStatus === "string" && djStatus !== "clean" && djStatus !== "ok";
    const failed = result?.ok === false || issues.length > 0 || desc.phase === "review" || hasJudgeAlert;
    if (sameBlock) attemptCount += 1;
    else attemptCount = failed ? 1 : 0;
    telemetryByPage.set(page, {
      blockIndex: idx,
      attemptCount,
      phase: desc.phase,
      issues,
      lastSandboxClean: undefined,
      hasReworkSignal: failed || attemptCount >= 2,
    });
  }

  async function exclusive(call: Call, fn: (page: string, q: Queue | undefined, commit: (q: Queue, init?: boolean) => void) => Promise<Data>): Promise<Data> {
    const page = pageKey(call.page);
    const q = queues.get(page);
    if (busy.has(page)) return failure("同页工具仍在执行，请等上一条回执。", q);
    busy.add(page);
    const start = epoch;
    try {
      return await fn(page, q, (state, initial) => {
        if (epoch === start) save(page, state, initial);
      });
    } finally {
      if (epoch === start) busy.delete(page);
    }
  }
  function changed(q: Queue, cwd: string) {
    if (!q.plan.task) return false;
    try { return lockedInput(cwd, q.plan.task).hash !== q.plan.hash; }
    catch { return true; }
  }
  async function verify(q: Queue, page: string, call: Call, mode: ReviewMode = "advance") {
    const pageUuid = page === pageKey(boundPage) ? uuid : "";
    const shortSet = new Set((q.plan.shortRefs ?? []).map((r) => r.trim().toUpperCase()));
    const allRefs = reviewRefs(q);
    const designators = allRefs.filter((r) => !shortSet.has(r.trim().toUpperCase()));
    if (!allRefs.length && mode === "prior") {
      delete q.progress.recheck;
      delete q.progress.review;
      return true;
    }
    try {
      const result = await post("/api/eda/inspect/netlist", {
        designators: designators.length ? designators : allRefs,
        physical_page: pageUuid || page, detail: "full",
        include_neighbors: false, refresh: true, limit: 120,
      }, 90000, call.signal) as Data;
      return reviewed(q, result, page, pageUuid, mode);
    } catch {
      invalidate(q, "网表或图页回读中断，请用 reviewed 重试验收，勿重放写入。");
      return false;
    }
  }

  function isCosmeticOnlyMutation(endpoint: string, body: Data): boolean {
    if (endpoint !== "/api/eda/sch/edit") return false;
    const action = typeof body.action === "string" ? body.action : "";
    const hasArr = (k: string) => Array.isArray(body[k]) && (body[k] as unknown[]).length > 0;
    if (action === "delete") {
      // Pure frame/note deletion (only rect_ids and/or text_ids, zero components/wires) cannot break electrical connectivity
      return !hasArr("designators") && !hasArr("primitive_ids") && !hasArr("wire_ids") && (hasArr("rect_ids") || hasArr("text_ids"));
    }
    if (action === "modify") {
      // Pure text annotation modification (only text_updates, zero component/wire edits)
      return !hasArr("updates") && !hasArr("wire_updates") && hasArr("text_updates");
    }
    return false;
  }

  return {
    // Edits can invalidate an earlier block even when the receipt is lost; skip invalidation for pure visual
    // frame/text edits OR pure pre-write transport/session failures (SESSION_DEAD) that never touched the canvas.
    mutate(endpoint: string, body: Data, timeout: number, call: Call) {
      return exclusive(call, async (_, q, commit) => {
        const shouldInvalidate = Boolean(
          q && !isCosmeticOnlyMutation(endpoint, body) && (q.progress.index > 0 || q.progress.placed.length),
        );
        let result: Data;
        try {
          result = await post(endpoint, body, timeout, call.signal) as Data;
        } catch (err) {
          if (shouldInvalidate && q) {
            invalidate(q, "图面已编辑，请用 reviewed 核对已施工的全部网络。");
            commit(q);
          }
          throw err;
        }
        const errText = typeof result?.error === "string" ? result.error : "";
        const isPureSessionDeadFailure =
          result?.ok === false && /SESSION_DEAD|render is gone|未检测到|未发现活跃/i.test(errText);
        if (shouldInvalidate && q && !isPureSessionDeadFailure) {
          invalidate(q, "图面已编辑，请用 reviewed 核对已施工的全部网络。");
          commit(q);
        }
        return { ...result, ...(q ? { block: describe(q) } : {}) };
      });
    },
    async beforeSubmit(call: Call) {
      if (busy.size) return failure("仍有图页工具正在执行，等待回执后再提交。");
      for (const page of queues.keys()) {
        const receipt = await exclusive({ ...call, page }, async (_, q, commit) => {
          if (!q) return { ok: true };
          if (changed(q, call.cwd)) {
            return failure(
              '蓝图 circuit.yaml 已更新，请先调用 eda_sch_place(block_action="status") 同步最新蓝图并核对现场后再提交。',
              q,
            );
          }
          // If all blocks' parts are placed and the final block is ONLY waiting on a post-edit recheck
          // (no unresolved electrical_issues from an earlier failed review), auto-verify right here instead
          // of forcing a redundant `block_action="reviewed"` round-trip before `submit_artifact`!
          const canAutoVerifyFinalRecheck =
            Boolean(current(q)) &&
            q.progress.index === q.plan.batches.length - 1 &&
            pending(q).length === 0 &&
            q.progress.recheck === true &&
            !(q.progress.issues && q.progress.issues.length > 0);
          if (current(q) && !canAutoVerifyFinalRecheck) {
            return failure("仍有施工块未验收，不能提交完工。", q);
          }
          if (!await verify(q, page, call, "advance")) {
            commit(q);
            return failure("提交前图面复核失败，已恢复最后一块的验收。", q);
          }
          if (canAutoVerifyFinalRecheck) commit(q);
          return { ok: true };
        });
        if (receipt.ok !== true) return receipt;
      }
    },
    incomplete: () => { const q = active(); return q ? failure("仍有施工块未处理，不能提交完工。", q) : undefined; },
    getActiveTelemetry(): ScriptActiveTelemetry | undefined {
      const entry = activeEntry();
      if (!entry) return undefined;
      const [page, q] = entry;
      const b = current(q);
      if (!b) return undefined;
      const desc = describe(q);
      const blockId = q.progress.index + 1;
      const totalBlocks = q.plan.batches.length;
      const tel = telemetryByPage.get(page);
      const validTel = tel && tel.blockIndex === q.progress.index ? tel : undefined;
      const mergedIssues = collectReceiptIssues(undefined, q);
      if (validTel) {
        for (const item of validTel.issues) {
          if (!mergedIssues.includes(item)) mergedIssues.push(item);
        }
      }
      const attemptCount = validTel?.attemptCount ?? 0;
      const phase = validTel?.phase === "sandbox" && desc.phase === "place" ? "sandbox" : desc.phase;
      return {
        blockLabel: `Block ${blockId}/${totalBlocks}`,
        blockId,
        totalBlocks,
        partCount: b.refs.length,
        refsPreview: b.refs.slice(0, 8).join(", "),
        phase,
        issueCount: mergedIssues.length,
        issuesSummary: summarizeReceiptIssues(mergedIssues),
        attemptCount,
        scopeKey: `script:${page || "default"}:block:${blockId}`,
        lastSandboxClean: validTel?.lastSandboxClean,
        hasReworkSignal: Boolean(
          validTel?.hasReworkSignal || desc.phase === "review" || mergedIssues.length > 0 || attemptCount >= 2,
        ),
      };
    },
    place(params: Place, call: Call) {
      return exclusive(call, async (page, q, commit) => {
        const action = params.block_action;
        if (q && changed(q, call.cwd)) {
          // Explicit read/sync via `block_action="status"` (or `preview_only=true` before any parts
          // are placed) safely resyncs the cached block queue with an Orchestrator-revised `circuit.yaml`
          // instead of deadlocking forever. Blind writes still fail fast until status resyncs!
          const nothingPlacedYet = q.progress.index === 0 && q.progress.placed.length === 0;
          if (action === "status" || (params.preview_only && nothingPlacedYet)) {
            let latest: ReturnType<typeof lockedInput>;
            try {
              latest = lockedInput(call.cwd, q.plan.task || task);
            } catch (err) {
              return failure(
                `蓝图 circuit.yaml 不可读或校验失败（${err instanceof Error ? err.message : String(err)}），请调用 submit_artifact(status="blocked", ...) 上报主会话修复。`,
                q,
              );
            }
            const resynced = resyncQueueWithBlueprint(q, latest);
            if (!resynced.ok) {
              return failure(resynced.error ?? "蓝图同步失败，请上报主会话处理。", q);
            }
            if (resynced.resetPlan) {
              queues.delete(page);
              telemetryByPage.delete(page);
              if (action === "status") {
                return {
                  ok: true,
                  has_plan: false,
                  blueprint_resynced: true,
                  reset_plan: true,
                  note: "检测到蓝图 BOM 清单已变更且当前尚未落件，已重置旧分块计划；请重新调用 eda_sch_place(preview_only=true) 生成最新分块计划。",
                  block: {
                    total: 0,
                    phase: "none",
                    next: "请调用 eda_sch_place(preview_only=true) 按最新蓝图重新生成分块计划。",
                  },
                };
              }
              // Fall through to normal preview_only=true with `q = undefined` semantics below!
              q = undefined;
            } else {
              commit(q, true);
              updateTelemetry(page, q, "reviewed");
              if (action === "status") {
                return {
                  ok: true,
                  has_plan: true,
                  blueprint_resynced: true,
                  ...(resynced.changedNets?.length ? { changed_nets: resynced.changedNets } : {}),
                  ...(resynced.affectedCompletedBlocks?.length
                    ? { affected_completed_blocks: resynced.affectedCompletedBlocks }
                    : {}),
                  note:
                    resynced.changedNets && resynced.changedNets.length > 0
                      ? `已同步最新 circuit.yaml 蓝图（变更网络：${resynced.changedNets.join(", ")}），请按最新 wiring 继续连线或复验。`
                      : "已同步最新 circuit.yaml 蓝图哈希，请继续当前块施工。",
                  block: describe(q),
                };
              }
            }
          } else {
            return failure(
              '蓝图 circuit.yaml 已变更，为避免按旧网表误写已拦截本次操作；请先调用 eda_sch_place(block_action="status") 同步最新蓝图后再继续施工。',
              q,
            );
          }
        }
        if (q && !current(q) && action === "status") {
          if (!await verify(q, page, call)) {
            commit(q);
            return failure("已完工图面复核失败。", q);
          }
        }
        if (q && current(q) && checkCanvas.has(q) && !params.preview_only) {
          const live = await post("/api/eda/inspect/schematic", { target_page: call.page, limit: 120 }, 90000, call.signal) as Data;
          const error = reconcilePlacement(q, live, page, page === pageKey(boundPage) ? uuid : "");
          if (error) return failure(error, q);
          checkCanvas.delete(q);
          if (q.progress.index > 0 && !await verify(q, page, call, "prior")) {
            commit(q);
            return failure("恢复时发现已施工网络异常，请先复核。", q);
          }
          if (!pending(q).length) {
            invalidate(q, "恢复后先用 reviewed 核对现场连线，勿重放写入。");
          }
          commit(q);
          // Always return the reconciled list first. Never perform a write on a stale request.
          return { ok: true, block: describe(q), restored: true };
        }
        if (action === "status") {
          if (!q) {
            return {
              ok: true,
              has_plan: false,
              block: {
                total: 0,
                phase: "none",
                next: "尚未建立分块计划，请先调用 eda_sch_place(preview_only=true, direct_nets=[...]) 预览并生成分块计划。",
              },
            };
          }
          // Self-heal partial placement drift (e.g. a part like C1 landed during a SESSION_DEAD commit):
          // when status is queried on a partially-placed active block, silently reconcile against the live canvas.
          if (current(q) && q.progress.placed.length > 0 && pending(q).length > 0) {
            try {
              const live = await post("/api/eda/inspect/schematic", { target_page: call.page, limit: 120 }, 30000, call.signal) as Data;
              const prevPlacedCount = q.progress.placed.length;
              const err = reconcilePlacement(q, live, page, page === pageKey(boundPage) ? uuid : "");
              if (!err && q.progress.placed.length > prevPlacedCount) {
                if (!pending(q).length) {
                  delete q.progress.review;
                  delete q.progress.recheck;
                }
                commit(q);
                return { ok: true, has_plan: true, reconciled_from_canvas: true, block: describe(q) };
              }
            } catch {
              // Non-fatal: return current local queue status
            }
          }
          return { ok: true, has_plan: true, block: describe(q) };
        }
        if (action && (params.preview_only || params.notes || params.region_box || (action !== "place" && action !== "sandbox" && action !== "commit" && params.components?.length))) {
          return failure("block_action 请单独调用，不与预览、器件或注释混用。", q);
        }
        if (action && (!q || !current(q) || params.block_id !== q.progress.index + 1)) {
          if (q && !current(q)) {
            return failure(
              "全部分块均已落盘（phase=verify），已无待施工活动块；请勿再调 block_action=sandbox/place/commit，直接做整页 DRC/audit/tidy 验收并 submit_artifact 收口。",
              q,
            );
          }
          return failure("无此活动块，请先查询 status。", q);
        }
        if (action === "sandbox" && q) {
          const b = current(q)!;
          if (pending(q).length !== b.refs.length) {
            return failure("本块已有器件落到画布，请直接继续连线或用 reviewed 验收，勿重复沙盒。", q);
          }
          const err = guardSandbox(q, params.components, params.block_id);
          if (err) return failure(err, q);
          const dnRes = applyDirectNetsToCurrentBlock(q, params.direct_nets);
          if (dnRes.promoted.length > 0) commit(q);
          const overrides = params.components?.map(c => ({
            ref: c.ref,
            ...(typeof c.x === "number" ? { x: c.x } : {}),
            ...(typeof c.y === "number" ? { y: c.y } : {}),
            ...(typeof c.rotation === "number" ? { rotation: c.rotation } : {}),
            ...(typeof c.mirror === "boolean" ? { mirror: c.mirror } : {}),
            ...(c.align && typeof c.align === "object" ? { align: c.align } : {}),
          }));
          const sbResult = await post("/api/eda/sch/block-sandbox", {
            role: "script",
            target_page: call.page,
            block_id: params.block_id,
            refs: b.refs,
            work: blockWork(q),
            ...(overrides?.length ? { overrides } : {}),
            ...(params.wire_paths?.length ? { wire_paths: params.wire_paths } : {}),
            ...(params.flag_overrides?.length ? { flag_overrides: params.flag_overrides } : {}),
            ...(params.block_title ? { block_title: params.block_title } : {}),
            ...(params.block_description ? { block_description: params.block_description } : {}),
            cwd: call.cwd,
          }, 60000, call.signal) as Data;
          updateTelemetry(page, q, "sandbox", sbResult);
          return {
            ...sbResult,
            ...(dnRes.promoted.length > 0 ? { direct_nets_applied: dnRes.promoted } : {}),
            ...(dnRes.rejectedCrossBlock.length > 0 ? { auto_decoupled_cross_block_nets: dnRes.rejectedCrossBlock } : {}),
            block: describe(q),
          };
        }
        if (action === "commit" && q) {
          const b = current(q)!;
          if (pending(q).length !== b.refs.length) {
            return failure("本块已有器件落到画布，请继续连线或用 reviewed 验收，勿重复 commit。", q);
          }
          const err = guardSandbox(q, params.components, params.block_id);
          if (err) return failure(err, q);
          const dnRes = applyDirectNetsToCurrentBlock(q, params.direct_nets);
          if (dnRes.promoted.length > 0) commit(q);
          const overrides = params.components?.map(c => ({
            ref: c.ref,
            ...(typeof c.x === "number" ? { x: c.x } : {}),
            ...(typeof c.y === "number" ? { y: c.y } : {}),
            ...(typeof c.rotation === "number" ? { rotation: c.rotation } : {}),
            ...(typeof c.mirror === "boolean" ? { mirror: c.mirror } : {}),
            ...(c.align && typeof c.align === "object" ? { align: c.align } : {}),
          }));
          const cmResult = await post("/api/eda/sch/block-commit", {
            role: "script",
            target_page: call.page,
            block_id: params.block_id,
            refs: b.refs,
            work: blockWork(q),
            ...(overrides?.length ? { overrides } : {}),
            ...(params.wire_paths?.length ? { wire_paths: params.wire_paths } : {}),
            ...(params.flag_overrides?.length ? { flag_overrides: params.flag_overrides } : {}),
            ...(params.block_title ? { block_title: params.block_title } : {}),
            ...(params.block_description ? { block_description: params.block_description } : {}),
            ...(params.force ? { force: true } : {}),
            cwd: call.cwd,
          }, 180000, call.signal) as Data;
          if (cmResult.ok !== true) {
            if (!cmResult.blocked_by_sandbox) checkCanvas.add(q);
            updateTelemetry(page, q, "commit", cmResult);
            return { ...cmResult, block: describe(q) };
          }
          recordCommit(q, cmResult);
          await verify(q, page, call, "advance");
          commit(q);
          updateTelemetry(page, q, "commit", cmResult);
          return { ...cmResult, block: describe(q) };
        }
        if (action === "reviewed" && q) {
          const priorOnly = pending(q).length > 0;
          if (priorOnly && !q.progress.recheck) return failure("仍有器件未落位。", q);
          const ok = await verify(q, page, call, priorOnly ? "prior" : "advance");
          commit(q);
          updateTelemetry(page, q, "reviewed");
          return ok ? { ok: true, block: describe(q) } : failure(q.progress.review!, q);
        }
        if (q && params.preview_only) {
          if (!current(q)) {
            return failure(
              "全部分块均已落盘（phase=verify），严禁重开 preview_only 重置现场；查单件引脚坐标请调 eda_component_pins / eda_schematic_summary，局部修线或挪件请调 eda_sch_edit / eda_sch_connect。",
              q,
            );
          }
          const nothingPlacedYet = q.progress.index === 0 && q.progress.placed.length === 0;
          const nextDirectNorm = Array.isArray(params.direct_nets)
            ? [...new Set(params.direct_nets.map(s => s.trim().toUpperCase()).filter(Boolean))].sort()
            : [];
          const prevDirectNorm = q.plan.directNets ?? [];
          const directNetsChanged =
            nextDirectNorm.length > 0 &&
            (nextDirectNorm.length !== prevDirectNorm.length ||
              nextDirectNorm.some((v, idx) => v !== prevDirectNorm[idx]));
          if (!(nothingPlacedYet && directNetsChanged)) {
            return failure("已有分块计划，请用 status 查看，勿重置现场。", q);
          }
        }
        let locked: ReturnType<typeof lockedInput> | undefined;
        if (params.preview_only && task && page === pageKey(boundPage)) {
          try { locked = lockedInput(call.cwd, task); }
          catch (err) { if (!params.components?.length) return failure(String(err)); }
        }
        let parts =
          action === "place" && q
            ? params.components?.length
              ? params.components
              : nextParts(q)
            : params.components ?? locked?.components;
        const nets = locked?.draft_nets ?? params.draft_nets;
        if (params.preview_only && !parts?.length) return failure("请提供器件清单，或从绑定任务发起蓝图预览。");
        if (!params.preview_only && q && (action === "place" || parts?.length)) {
          const error = guardPlace(q, parts ?? [], params.block_id);
          if (error) return failure(error, q);
          parts = parts?.map(item => ({ ...q.plan.parts.find(p => p.ref.toUpperCase() === item.ref.toUpperCase()), ...item }));
        }
        const result = await post("/api/eda/sch/place", {
          role: "script", target_page: call.page, preview_only: params.preview_only,
          use_draft_prior: params.use_draft_prior, draft_nets: nets, components: parts,
          region_box: params.region_box, notes: params.notes,
        }, 180000, call.signal) as Data;
        if (result.ok !== true) {
          if (q && parts?.length && !params.preview_only) {
            if (!result.blocked_by_collision) {
              checkCanvas.add(q);
            } else {
              // Self-collision recovery: if a pending ref (e.g. C1) collided with an ALREADY-PLACED copy of itself
              // on the canvas after a SESSION_DEAD commit, reconcile live canvas right now to break the deadlock!
              const colText = Array.isArray(result.collisions) ? result.collisions.map(String).join("\n") : "";
              const pendingSet = new Set(pending(q));
              const mentionsPending = [...pendingSet].some((ref) =>
                new RegExp(`\\b${ref.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(colText),
              );
              if (mentionsPending) {
                try {
                  const live = await post("/api/eda/inspect/schematic", { target_page: call.page, limit: 120 }, 30000, call.signal) as Data;
                  const prevPlacedCount = q.progress.placed.length;
                  const recErr = reconcilePlacement(q, live, page, page === pageKey(boundPage) ? uuid : "");
                  if (!recErr && q.progress.placed.length > prevPlacedCount) {
                    if (!pending(q).length) {
                      delete q.progress.review;
                      delete q.progress.recheck;
                    }
                    commit(q);
                    updateTelemetry(page, q, "place", { ok: true });
                    return {
                      ok: true,
                      reconciled_from_canvas: true,
                      note: "检测到碰撞的待放器件实际上已存在于当前画布，已自动从实板对账认账，可直接继续连线或补放剩余器件。",
                      block: describe(q),
                    };
                  }
                } catch {
                  checkCanvas.add(q);
                }
              }
            }
          }
          if (q) updateTelemetry(page, q, "place", result);
          return { ...result, ...(q ? { block: describe(q) } : {}) };
        }
        if (params.preview_only && parts && nets && page) {
          const next = schedule(result, parts, nets, params.direct_nets, locked);
          if (next) {
            commit(next, true);
            updateTelemetry(page, next, "preview", result);
            return { ...result, block: describe(next) };
          }
        }
        if (q && !params.preview_only && parts?.length) {
          recordPlace(q, result);
          if (readyForCheck(q) && !q.progress.review) await verify(q, page, call);
          if (!Array.isArray(result.placed) || !result.placed.length) checkCanvas.add(q);
          commit(q);
          updateTelemetry(page, q, "place", result);
          return { ...result, block: describe(q) };
        }
        return result;
      });
    },
    connect(params: Data, call: Call) {
      return exclusive(call, async (page, q, commit) => {
        if (q) {
          if (checkCanvas.has(q)) return failure("请先用 block_action=status 核对图面。", q);
          if (changed(q, call.cwd)) {
            return failure(
              '蓝图 circuit.yaml 已变更，请先调用 eda_sch_place(block_action="status") 同步最新蓝图与 wiring 后再连线。',
              q,
            );
          }
          const error = guardConnect(q, params);
          if (error) return failure(error, q);
        }
        if (q && !current(q)) {
          invalidate(q, "完工后重新连线，请复验。");
          commit(q);
        }
        let result: Data;
        try {
          result = await post("/api/eda/sch/connect", { ...params, role: "script", target_page: call.page }, 180000, call.signal) as Data;
        } catch (err) {
          if (!q) throw err;
          invalidate(q, "连线回执丢失，请用 reviewed 核对现场。");
          commit(q);
          updateTelemetry(page, q, "connect", { ok: false, error: String(err) });
          return failure(String(err), q);
        }
        if (!q) return result;
        if (result.ok !== true && !result.created) {
          invalidate(q, "连线操作未确认，请先用 reviewed 核对现场，勿重复写入。");
        }
        recordConnect(q, params, result);
        // Check the entire installed prefix, including blocks changed by rework.
        // Keep visual/partial-write review explicit even if the new netlist is sound.
        if (result.ok === true && !pending(q).length && (readyForCheck(q) || q.progress.review)) {
          await verify(q, page, call, q.progress.review ? "inspect" : "advance");
        }
        commit(q);
        updateTelemetry(page, q, "connect", result);
        return { ...result, block: describe(q) };
      });
    },
  };
}
