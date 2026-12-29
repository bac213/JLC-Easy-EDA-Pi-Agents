import fs from "node:fs/promises";
import path from "node:path";
import { resolveControlSecret } from "@/lib/pi/identityClient";
import type {
  EnsureSchematicPageResult,
  ModuleArtifactSummary,
  PcbGateIdentityInput,
  PcbGateModuleSnapshot,
  PcbGateStatusSnapshot,
  PcbReviewContractSnapshot,
  PlanTask,
  PlanYaml,
  ProvisionPageAction,
} from "@/lib/eda/subsession/types";

export function buildDaemonInternalHeaders(json = false): Record<string, string> {
  const headers: Record<string, string> = {};
  if (json) headers["Content-Type"] = "application/json";
  const secret = resolveControlSecret();
  if (secret) {
    headers["x-eda-caller"] = "human_ui";
    headers["x-eda-control-secret"] = secret;
  }
  return headers;
}

export function getDaemonUrl(): string {
  return (process.env.EDA_DAEMON_URL?.trim() || "http://127.0.0.1:49620").replace(/\/+$/, "");
}

export async function fetchDaemonPlan(cwd: string): Promise<PlanYaml | null> {
  try {
    const res = await fetch(`${getDaemonUrl()}/api/workflow/plan?cwd=${encodeURIComponent(cwd)}`, {
      headers: buildDaemonInternalHeaders(false),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { plan?: PlanYaml | null };
    return data.plan ?? null;
  } catch {
    return null;
  }
}

export async function fetchDaemonModule(
  cwd: string,
  taskId: string,
): Promise<ModuleArtifactSummary | null> {
  try {
    const res = await fetch(
      `${getDaemonUrl()}/api/workflow/module?cwd=${encodeURIComponent(cwd)}&task_id=${encodeURIComponent(taskId)}`,
      { headers: buildDaemonInternalHeaders(false), signal: AbortSignal.timeout(5000) },
    );
    if (!res.ok) return null;
    return (await res.json()) as ModuleArtifactSummary;
  } catch {
    return null;
  }
}

export async function updateDaemonTaskStatus(
  cwd: string,
  taskId: string,
  status: PlanTask["status"],
): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch(`${getDaemonUrl()}/api/workflow/task-status`, {
      method: "POST",
      headers: buildDaemonInternalHeaders(true),
      body: JSON.stringify({ cwd, task_id: taskId, status }),
      signal: AbortSignal.timeout(5000),
    });
    const data = (await res.json()) as { ok?: boolean; error?: string };
    return { ok: Boolean(res.ok && data.ok), error: data.error };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function fetchDaemonPcbGateStatus(
  identity: PcbGateIdentityInput,
): Promise<PcbGateStatusSnapshot | null> {
  const url = `${getDaemonUrl()}/api/eda/pcb/gate/status`;
  const parseResponse = async (res: Response): Promise<PcbGateStatusSnapshot | null> => {
    if (!res.ok) return null;
    const data = (await res.json()) as {
      ok?: boolean;
      snapshot?: {
        phase?: unknown;
        floorplanLocked?: unknown;
        boardRevision?: unknown;
        modules?: unknown;
      };
    };
    if (!data?.ok || !data.snapshot || typeof data.snapshot !== "object") return null;
    const modules = Array.isArray(data.snapshot.modules)
      ? (data.snapshot.modules as PcbGateModuleSnapshot[])
      : [];
    return {
      phase: typeof data.snapshot.phase === "string" ? data.snapshot.phase : undefined,
      floorplanLocked:
        typeof data.snapshot.floorplanLocked === "boolean"
          ? data.snapshot.floorplanLocked
          : undefined,
      boardRevision:
        typeof data.snapshot.boardRevision === "string" ? data.snapshot.boardRevision : null,
      modules,
    };
  };

  try {
    const first = await fetch(url, {
      method: "POST",
      headers: buildDaemonInternalHeaders(true),
      body: JSON.stringify({ action: "status", identity }),
      signal: AbortSignal.timeout(3000),
    });
    const parsedFirst = await parseResponse(first);
    if (parsedFirst) return parsedFirst;

    // Fallback for daemon versions where POST /api/eda/pcb/gate/status returns snapshot when action is omitted
    const second = await fetch(url, {
      method: "POST",
      headers: buildDaemonInternalHeaders(true),
      body: JSON.stringify({ identity }),
      signal: AbortSignal.timeout(3000),
    });
    return await parseResponse(second);
  } catch {
    return null;
  }
}

export async function fetchDaemonPcbReviewContract(
  cwd: string,
  checkGate?: "silkscreen_dispatch" | "export",
): Promise<{
  ok: boolean;
  code?: string;
  error?: string;
  contract: PcbReviewContractSnapshot | null;
}> {
  if (!cwd.trim()) return { ok: true, contract: null };
  try {
    const res = await fetch(`${getDaemonUrl()}/api/eda/pcb/review/contract`, {
      method: "POST",
      headers: buildDaemonInternalHeaders(true),
      body: JSON.stringify({
        cwd,
        ...(checkGate ? { check_gate: checkGate } : {}),
      }),
      signal: AbortSignal.timeout(4000),
    });
    const data = (await res.json()) as {
      ok?: boolean;
      code?: string;
      error?: string;
      contract?: PcbReviewContractSnapshot | null;
    };
    return {
      ok: Boolean(res.ok && data?.ok !== false),
      ...(data?.code ? { code: data.code } : {}),
      ...(data?.error ? { error: data.error } : {}),
      contract: data?.contract ?? null,
    };
  } catch {
    // Offline fallback: read persisted `.eda-agent/pcb-review-contract.json` directly so gates still hold cleanly
    try {
      const jsonPath = path.join(cwd, ".eda-agent", "pcb-review-contract.json");
      const raw = JSON.parse(await fs.readFile(jsonPath, "utf8")) as {
        copper_revision?: number;
        silk_revision?: number;
        electrical_signoff?: { passed?: boolean; copper_revision?: number };
        latest_submission?: PcbReviewContractSnapshot["latest_submission"];
      };
      const cu = Number(raw.copper_revision ?? 0) || 0;
      const silk = Number(raw.silk_revision ?? 0) || 0;
      const elecValid =
        raw.electrical_signoff?.passed === true && raw.electrical_signoff.copper_revision === cu;
      const mdPath = path.join(cwd, ".eda-agent", "pcb-review-report.md");
      const hasMd = await fs.access(mdPath).then(() => true).catch(() => false);
      const snapshot: PcbReviewContractSnapshot = {
        exists: true,
        contract_json_path: jsonPath,
        ...(hasMd ? { report_md_path: mdPath } : {}),
        copper_revision: cu,
        silk_revision: silk,
        electrical_signoff_valid: elecValid,
        silkscreen_dispatch_allowed: elecValid,
        latest_submission: raw.latest_submission ?? null,
      };
      if (checkGate === "silkscreen_dispatch" && !elecValid) {
        return {
          ok: false,
          code: "silkscreen_requires_electrical_signoff",
          error: `门禁拦截（Gate 4）：当前铜皮版本（copper_revision=${cu}）尚未通过 pcb_review 电气四重终审签收，禁止派发 pcb_silkscreen。`,
          contract: snapshot,
        };
      }
      return { ok: true, contract: snapshot };
    } catch {
      if (checkGate === "silkscreen_dispatch") {
        return {
          ok: false,
          code: "silkscreen_requires_electrical_signoff",
          error: "门禁拦截（Gate 4）：尚未检测到 pcb_review 电气四重终审签收记录，禁止提前派发 pcb_silkscreen。",
          contract: null,
        };
      }
      return { ok: true, contract: null };
    }
  }
}

export async function ensureDaemonSchematicPage(
  targetPage: string,
): Promise<EnsureSchematicPageResult> {
  try {
    const res = await fetch(`${getDaemonUrl()}/api/eda/sch/ensure-page`, {
      method: "POST",
      headers: buildDaemonInternalHeaders(true),
      body: JSON.stringify({ role: "orchestrator", target_page: targetPage }),
      signal: AbortSignal.timeout(30000),
    });
    const data = (await res.json()) as {
      ok?: boolean;
      action?: ProvisionPageAction;
      pageName?: string;
      pageUuid?: string;
      requestedName?: string;
      renameWarning?: string;
      pageConfig?: {
        applied: boolean;
        page_size?: string;
        width?: number;
        height?: number;
        show_title_block?: boolean;
        warning?: string;
      };
      error?: string;
    };
    return {
      ok: Boolean(res.ok && data.ok),
      action: data.action,
      pageName: data.pageName,
      pageUuid: data.pageUuid,
      requestedName: data.requestedName,
      renameWarning: data.renameWarning,
      pageConfig: data.pageConfig,
      error: data.error,
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
