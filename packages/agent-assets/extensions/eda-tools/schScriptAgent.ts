import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  blockWork, current, describe, guardConnect, guardPlace, guardSandbox, invalidate, lockedInput, nextParts, pending, readyForCheck, recordCommit, recordConnect,
  recordPlace, reconcilePlacement, reviewed, reviewRefs, schedule, type Queue, type ReviewMode,
} from "./schBlocks";

type Data = Record<string, unknown>;
type Post = (endpoint: string, body: Data, timeout: number, signal?: AbortSignal) => Promise<unknown>;
type Call = { cwd: string; signal?: AbortSignal; page?: string };
type Place = {
  block_action?: string; block_id?: number; direct_nets?: string[]; preview_only?: boolean;
  components?: Array<Data & { ref: string }>; draft_nets?: Array<{ name: string; pins: string[] }>;
  wire_paths?: Array<{ net: string; points: number[][]; show_label?: boolean }>; force?: boolean;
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

/** Script-only controller. The daemon still owns every physical write and collision check. */
export function registerSchScript(pi: ExtensionAPI, post: Post, boundPage: string, uuid: string, task: string) {
  const queues = new Map<string, Queue>();
  const busy = new Set<string>();
  const checkCanvas = new WeakSet<Queue>();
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
  const active = () => [...queues.values()].find(q => current(q));
  pi.on("before_provider_request", (ev, ctx) => scriptPayload(ev.payload, ctx.model, ctx.thinkingLevel, !!active()));

  // This clock runs only while the model streams reasoning for a pending batch.
  // It cannot fire during EDA operations, a user dialog or a subsequent session.
  let timer: ReturnType<typeof setTimeout> | undefined;
  function disarm() { clearTimeout(timer); timer = undefined; }
  const timeout = Number(process.env.EDA_SCH_THINK_TIMEOUT_MS ?? 120000);
  pi.on("message_update", (ev, ctx) => {
    const type = ev.assistantMessageEvent.type;
    if (type !== "thinking_delta" && type !== "thinking_start") { disarm(); return; }
    if (timer || !Number.isFinite(timeout) || timeout <= 0) return;
    const q = active();
    if (!q) return;
    const turn = epoch;
    timer = setTimeout(() => {
      timer = undefined;
      if (turn !== epoch || active() !== q || ctx.signal?.aborted || ctx.isIdle()) return;
      ctx.ui.notify("当前块长时间只有思考输出，已暂停。续跑时用 eda_sch_place(block_action=\"status\") 核对进度，勿重复落件。", "warning");
      ctx.abort();
    }, timeout);
    timer.unref?.();
  });
  pi.on("message_end", disarm);
  pi.on("tool_execution_start", disarm);
  pi.on("agent_end", disarm);
  pi.on("session_shutdown", disarm);
  pi.on("session_tree", disarm);
  pi.on("session_start", disarm);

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
    const designators = reviewRefs(q);
    if (!designators.length && mode === "prior") {
      delete q.progress.recheck;
      delete q.progress.review;
      return true;
    }
    try {
      const result = await post("/api/eda/inspect/netlist", {
        designators, physical_page: pageUuid || page, detail: "full",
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
    // Edits can invalidate an earlier block even when the receipt is lost; skip invalidation for pure visual frame/text edits.
    mutate(endpoint: string, body: Data, timeout: number, call: Call) {
      return exclusive(call, async (_, q, commit) => {
        if (q && !isCosmeticOnlyMutation(endpoint, body) && (q.progress.index > 0 || q.progress.placed.length)) {
          invalidate(q, "图面已编辑，请用 reviewed 核对已施工的全部网络。");
          commit(q);
        }
        const result = await post(endpoint, body, timeout, call.signal) as Data;
        return { ...result, ...(q ? { block: describe(q) } : {}) };
      });
    },
    async beforeSubmit(call: Call) {
      if (busy.size) return failure("仍有图页工具正在执行，等待回执后再提交。");
      for (const page of queues.keys()) {
        const receipt = await exclusive({ ...call, page }, async (_, q, commit) => {
          if (!q) return { ok: true };
          if (changed(q, call.cwd)) return failure("蓝图已变更或不可读，请重新核对。", q);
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
    place(params: Place, call: Call) {
      return exclusive(call, async (page, q, commit) => {
        const action = params.block_action;
        if (q && changed(q, call.cwd)) return failure("蓝图已变更或不可读，请停止施工，重新核对任务和现场。", q);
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
        if (action === "status") return q ? { ok: true, block: describe(q) } : failure("尚未建立分块计划，请检查图面后预览。");
        if (action && (params.preview_only || params.notes || params.region_box || (action !== "place" && action !== "sandbox" && action !== "commit" && params.components?.length))) {
          return failure("block_action 请单独调用，不与预览、器件或注释混用。", q);
        }
        if (action && (!q || !current(q) || params.block_id !== q.progress.index + 1)) {
          return failure("无此活动块，请先查询 status。", q);
        }
        if (action === "sandbox" && q) {
          const b = current(q)!;
          if (pending(q).length !== b.refs.length) {
            return failure("本块已有器件落到画布，请直接继续连线或用 reviewed 验收，勿重复沙盒。", q);
          }
          const err = guardSandbox(q, params.components, params.block_id);
          if (err) return failure(err, q);
          const overrides = params.components?.map(c => ({
            ref: c.ref,
            ...(typeof c.x === "number" ? { x: c.x } : {}),
            ...(typeof c.y === "number" ? { y: c.y } : {}),
            ...(typeof c.rotation === "number" ? { rotation: c.rotation } : {}),
            ...(typeof c.mirror === "boolean" ? { mirror: c.mirror } : {}),
          }));
          const sbResult = await post("/api/eda/sch/block-sandbox", {
            role: "script",
            target_page: call.page,
            block_id: params.block_id,
            refs: b.refs,
            work: blockWork(q),
            ...(overrides?.length ? { overrides } : {}),
            ...(params.wire_paths?.length ? { wire_paths: params.wire_paths } : {}),
            ...(params.block_title ? { block_title: params.block_title } : {}),
            ...(params.block_description ? { block_description: params.block_description } : {}),
            cwd: call.cwd,
          }, 60000, call.signal) as Data;
          return { ...sbResult, block: describe(q) };
        }
        if (action === "commit" && q) {
          const b = current(q)!;
          if (pending(q).length !== b.refs.length) {
            return failure("本块已有器件落到画布，请继续连线或用 reviewed 验收，勿重复 commit。", q);
          }
          const err = guardSandbox(q, params.components, params.block_id);
          if (err) return failure(err, q);
          const overrides = params.components?.map(c => ({
            ref: c.ref,
            ...(typeof c.x === "number" ? { x: c.x } : {}),
            ...(typeof c.y === "number" ? { y: c.y } : {}),
            ...(typeof c.rotation === "number" ? { rotation: c.rotation } : {}),
            ...(typeof c.mirror === "boolean" ? { mirror: c.mirror } : {}),
          }));
          const cmResult = await post("/api/eda/sch/block-commit", {
            role: "script",
            target_page: call.page,
            block_id: params.block_id,
            refs: b.refs,
            work: blockWork(q),
            ...(overrides?.length ? { overrides } : {}),
            ...(params.wire_paths?.length ? { wire_paths: params.wire_paths } : {}),
            ...(params.block_title ? { block_title: params.block_title } : {}),
            ...(params.block_description ? { block_description: params.block_description } : {}),
            ...(params.force ? { force: true } : {}),
            cwd: call.cwd,
          }, 180000, call.signal) as Data;
          if (cmResult.ok !== true) {
            if (!cmResult.blocked_by_sandbox) checkCanvas.add(q);
            return { ...cmResult, block: describe(q) };
          }
          recordCommit(q, cmResult);
          await verify(q, page, call, "advance");
          commit(q);
          return { ...cmResult, block: describe(q) };
        }
        if (action === "reviewed" && q) {
          const priorOnly = pending(q).length > 0;
          if (priorOnly && !q.progress.recheck) return failure("仍有器件未落位。", q);
          const ok = await verify(q, page, call, priorOnly ? "prior" : "advance");
          commit(q);
          return ok ? { ok: true, block: describe(q) } : failure(q.progress.review!, q);
        }
        if (q && params.preview_only) return failure("已有分块计划，请用 status 查看，勿重置现场。", q);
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
          if (q && parts?.length && !params.preview_only && !result.blocked_by_collision) checkCanvas.add(q);
          return { ...result, ...(q ? { block: describe(q) } : {}) };
        }
        if (params.preview_only && parts && nets && page) {
          const next = schedule(result, parts, nets, params.direct_nets, locked);
          if (next) {
            commit(next, true);
            return { ...result, block: describe(next) };
          }
        }
        if (q && !params.preview_only && parts?.length) {
          recordPlace(q, result);
          if (readyForCheck(q) && !q.progress.review) await verify(q, page, call);
          if (!Array.isArray(result.placed) || !result.placed.length) checkCanvas.add(q);
          commit(q);
          return { ...result, block: describe(q) };
        }
        return result;
      });
    },
    connect(params: Data, call: Call) {
      return exclusive(call, async (page, q, commit) => {
        if (q) {
          if (checkCanvas.has(q)) return failure("请先用 block_action=status 核对图面。", q);
          if (changed(q, call.cwd)) return failure("蓝图已变更或不可读，请先核对。", q);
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
        return { ...result, block: describe(q) };
      });
    },
  };
}
