import fs from "node:fs";
import path from "node:path";
import {
  buildWorkflowStages,
  type PcbWorkflowStatusSnapshot,
  type PcbWorkflowV4Runtime,
} from "./pcb-workflow";

const DEFAULT_DAEMON_URL = "http://127.0.0.1:49620";
const DEFAULT_V4_HEALTH_TIMEOUT_MS = 800;

function safeFileMtime(filePath: string): number | null {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() ? stat.mtimeMs : null;
  } catch {
    return null;
  }
}

function scanModuleArtifacts(modulesDir: string): { count: number; latestMtime: number | null } {
  try {
    const entries = fs.readdirSync(modulesDir, { withFileTypes: true });
    let count = 0;
    let latestMtime: number | null = null;
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (!/\.ya?ml$/i.test(entry.name)) continue;
      count += 1;
      const mtime = safeFileMtime(path.join(modulesDir, entry.name));
      if (mtime !== null && (latestMtime === null || mtime > latestMtime)) {
        latestMtime = mtime;
      }
    }
    return { count, latestMtime };
  } catch {
    return { count: 0, latestMtime: null };
  }
}

async function fetchJsonWithTimeout(
  url: string,
  timeoutMs: number,
): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const data = (await res.json()) as unknown;
    return data && typeof data === "object" && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Optional live V4 daemon health probe querying `/api/eda/neural/status`,
 * `/api/eda/pcb/rust-core/status`, and (when `cwd` is supplied) `/api/eda/pcb/gate/status`.
 * Uses a short timeout and degrades gracefully to `null` when daemon is unreachable.
 */
export async function fetchDaemonV4Health(
  daemonUrl?: string,
  opts?: { cwd?: string; timeoutMs?: number },
): Promise<PcbWorkflowV4Runtime | null> {
  const baseUrl = (
    daemonUrl?.trim() ||
    process.env.EDA_DAEMON_URL?.trim() ||
    DEFAULT_DAEMON_URL
  ).replace(/\/+$/, "");
  const timeoutMs =
    typeof opts?.timeoutMs === "number" && opts.timeoutMs > 0
      ? opts.timeoutMs
      : DEFAULT_V4_HEALTH_TIMEOUT_MS;

  const gateUrl = opts?.cwd?.trim()
    ? `${baseUrl}/api/eda/pcb/gate/status?workspacePath=${encodeURIComponent(opts.cwd.trim())}`
    : null;

  const [neuralJson, rustJson, gateJson] = await Promise.all([
    fetchJsonWithTimeout(`${baseUrl}/api/eda/neural/status`, timeoutMs),
    fetchJsonWithTimeout(`${baseUrl}/api/eda/pcb/rust-core/status`, timeoutMs),
    gateUrl ? fetchJsonWithTimeout(gateUrl, timeoutMs) : Promise.resolve(null),
  ]);

  if (!neuralJson && !rustJson) {
    return null;
  }

  let neuralReady = false;
  if (neuralJson && neuralJson.ok === true) {
    if (neuralJson.enabled === false || neuralJson.runtimeReady === false) {
      neuralReady = false;
    } else if (neuralJson.runtimeReady === true) {
      neuralReady = true;
    } else if (neuralJson.enabled === true && Array.isArray(neuralJson.models)) {
      neuralReady = neuralJson.models.some(
        (m) => Boolean(m && typeof m === "object" && (m as { exists?: unknown }).exists === true),
      );
    }
  }

  const rustCoreReady = Boolean(
    rustJson &&
      rustJson.ok === true &&
      (rustJson.available === true || rustJson.workerAlive === true),
  );

  const gateSnap =
    gateJson && gateJson.ok === true && gateJson.snapshot && typeof gateJson.snapshot === "object"
      ? (gateJson.snapshot as { phase?: unknown })
      : null;
  const gatePhase = typeof gateSnap?.phase === "string" ? gateSnap.phase : null;

  return {
    neuralReady,
    rustCoreReady,
    gatePhase,
  };
}

function scanJsonDir(dirPath: string): {
  count: number;
  latestMtime: number | null;
  latestAppliedMtime: number | null;
} {
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    let count = 0;
    let latestMtime: number | null = null;
    let latestAppliedMtime: number | null = null;
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      count += 1;
      const full = path.join(dirPath, entry.name);
      const mtime = safeFileMtime(full);
      if (mtime !== null && (latestMtime === null || mtime > latestMtime)) {
        latestMtime = mtime;
      }
      try {
        const parsed = JSON.parse(fs.readFileSync(full, "utf8")) as { status?: string };
        if (parsed?.status === "applied" && mtime !== null) {
          if (latestAppliedMtime === null || mtime > latestAppliedMtime) {
            latestAppliedMtime = mtime;
          }
        }
      } catch {
        /* ignore malformed staged json */
      }
    }
    return { count, latestMtime, latestAppliedMtime };
  } catch {
    return { count: 0, latestMtime: null, latestAppliedMtime: null };
  }
}

/**
 * Pure read-only inspection of `<cwd>/.eda-agent/` artifacts for the 5-stage PCB workflow.
 * Supports BOTH legacy V4 YAML artifacts AND Block-First `.eda-agent/pcb-blocks/*.json` / `pcb-staged/*.json`.
 */
export function inspectPcbWorkflowStatus(cwd: string): PcbWorkflowStatusSnapshot {
  const edaDir = path.join(cwd, ".eda-agent");
  const handoffMtime = safeFileMtime(path.join(edaDir, "pcb-brief.yaml"));
  const legacyFloorplanMtime = safeFileMtime(path.join(edaDir, "pcb-floorplan.yaml"));
  const legacyModules = scanModuleArtifacts(path.join(edaDir, "pcb-modules"));
  const blocks = scanJsonDir(path.join(edaDir, "pcb-blocks"));
  const staged = scanJsonDir(path.join(edaDir, "pcb-staged"));
  const legacyTrunkMtime = safeFileMtime(path.join(edaDir, "pcb-trunk-summary.yaml"));

  const reviewYaml = safeFileMtime(path.join(edaDir, "pcb-review-report.yaml"));
  const reviewMd = safeFileMtime(path.join(edaDir, "pcb-review-report.md"));
  const legacyReviewMtime =
    reviewYaml !== null && reviewMd !== null
      ? Math.max(reviewYaml, reviewMd)
      : (reviewYaml ?? reviewMd);

  const isBlockFirstMode =
    legacyFloorplanMtime === null &&
    legacyTrunkMtime === null &&
    (blocks.count > 0 || staged.count > 0);
  const floorplanMtime = legacyFloorplanMtime ?? staged.latestMtime;
  const moduleFilesCount = Math.max(legacyModules.count, blocks.count);
  const latestModuleMtime =
    legacyModules.latestMtime !== null && blocks.latestMtime !== null
      ? Math.max(legacyModules.latestMtime, blocks.latestMtime)
      : (legacyModules.latestMtime ?? blocks.latestMtime);
  // In Block-First mode, once `eda_pcb_block_pack` stages a `pending_review` patch,
  // trunk packing is complete so the next recommended stage is cleanly `review` (`pcb_review`).
  // `review` itself only turns `done` once a staged patch has `status === "applied"`.
  const trunkMtime = isBlockFirstMode
    ? staged.latestMtime
    : (legacyTrunkMtime ?? staged.latestAppliedMtime);
  const reviewMtime = legacyReviewMtime ?? staged.latestAppliedMtime;
  const silkMd = safeFileMtime(path.join(edaDir, "pcb-silkscreen-report.md"));
  const silkYaml = safeFileMtime(path.join(edaDir, "pcb-silkscreen-report.yaml"));
  const silkJson = safeFileMtime(path.join(edaDir, "pcb-silkscreen.json"));
  const silkMtimes = [silkMd, silkYaml, silkJson].filter((v): v is number => v !== null);
  const silkscreenMtime = silkMtimes.length > 0 ? Math.max(...silkMtimes) : null;

  const hasConstraints = safeFileMtime(path.join(edaDir, "pcb-constraints.yaml")) !== null;

  return buildWorkflowStages(
    {
      handoffMtime,
      floorplanMtime,
      moduleFilesCount,
      latestModuleMtime,
      trunkMtime,
      reviewMtime,
      silkscreenMtime,
      hasConstraints,
    },
    cwd,
  );
}

/**
 * Async variant of `inspectPcbWorkflowStatus` that optionally enriches the snapshot
 * with live V4 daemon runtime health (`neuralReady`, `rustCoreReady`, `gatePhase`).
 */
export async function inspectPcbWorkflowStatusWithV4(
  cwd: string,
  opts?: { daemonUrl?: string; timeoutMs?: number },
): Promise<PcbWorkflowStatusSnapshot> {
  const base = inspectPcbWorkflowStatus(cwd);
  const v4Runtime = await fetchDaemonV4Health(opts?.daemonUrl, {
    cwd,
    timeoutMs: opts?.timeoutMs,
  });
  return v4Runtime ? { ...base, v4Runtime } : base;
}
