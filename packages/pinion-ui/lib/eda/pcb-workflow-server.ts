import fs from "node:fs";
import path from "node:path";
import { buildWorkflowStages, type PcbWorkflowStatusSnapshot } from "./pcb-workflow";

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

/**
 * Pure read-only inspection of `<cwd>/.eda-agent/` artifacts for the 5-stage PCB workflow.
 */
export function inspectPcbWorkflowStatus(cwd: string): PcbWorkflowStatusSnapshot {
  const edaDir = path.join(cwd, ".eda-agent");
  const handoffMtime = safeFileMtime(path.join(edaDir, "pcb-brief.yaml"));
  const floorplanMtime = safeFileMtime(path.join(edaDir, "pcb-floorplan.yaml"));
  const modules = scanModuleArtifacts(path.join(edaDir, "pcb-modules"));
  const trunkMtime = safeFileMtime(path.join(edaDir, "pcb-trunk-summary.yaml"));

  const reviewYaml = safeFileMtime(path.join(edaDir, "pcb-review-report.yaml"));
  const reviewMd = safeFileMtime(path.join(edaDir, "pcb-review-report.md"));
  const reviewMtime =
    reviewYaml !== null && reviewMd !== null
      ? Math.max(reviewYaml, reviewMd)
      : (reviewYaml ?? reviewMd);

  const hasConstraints = safeFileMtime(path.join(edaDir, "pcb-constraints.yaml")) !== null;

  return buildWorkflowStages(
    {
      handoffMtime,
      floorplanMtime,
      moduleFilesCount: modules.count,
      latestModuleMtime: modules.latestMtime,
      trunkMtime,
      reviewMtime,
      hasConstraints,
    },
    cwd,
  );
}
