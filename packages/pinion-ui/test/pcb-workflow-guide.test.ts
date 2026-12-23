import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { GET as getWorkflowStatus } from "@/app/api/eda/pcb/workflow-status/route";
import { PcbStepGuideStrip } from "@/components/pcb/PcbStepGuideStrip";
import { PcbWorkflowGuideBar } from "@/components/pcb/PcbWorkflowGuideBar";
import {
  buildWorkflowStages,
  deriveWorkbenchStepGuide,
} from "@/lib/eda/pcb-workflow";
import { inspectPcbWorkflowStatus } from "@/lib/eda/pcb-workflow-server";

function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pinion-pcb-wf-"));
  const run = async () => {
    try {
      await fn(dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
  return run();
}

describe("M5 PCB workflow status API & artifact scanner", () => {
  test("rejects non-local requests and invalid cwd", async () => {
    const remoteReq = new Request("http://evil.example/api/eda/pcb/workflow-status?cwd=C:\\tmp", {
      headers: { host: "evil.example" },
    });
    const remoteRes = await getWorkflowStatus(remoteReq);
    expect(remoteRes.status).toBe(403);

    const missingCwdReq = new Request("http://127.0.0.1:3000/api/eda/pcb/workflow-status", {
      headers: { host: "127.0.0.1:3000", "sec-fetch-site": "same-origin" },
    });
    const missingRes = await getWorkflowStatus(missingCwdReq);
    expect(missingRes.status).toBe(400);

    const missingDirReq = new Request(
      `http://127.0.0.1:3000/api/eda/pcb/workflow-status?cwd=${encodeURIComponent(
        path.join(os.tmpdir(), "definitely-missing-pcb-dir-xyz-999"),
      )}`,
      { headers: { host: "127.0.0.1:3000", "sec-fetch-site": "same-origin" } },
    );
    const missingDirRes = await getWorkflowStatus(missingDirReq);
    expect(missingDirRes.status).toBe(404);
  });

  test("scans .eda-agent artifacts accurately across empty, partial, and complete stages", async () => {
    await withTempDir(async (dir) => {
      // 1. Empty workspace
      const emptyReq = new Request(
        `http://127.0.0.1:3000/api/eda/pcb/workflow-status?cwd=${encodeURIComponent(dir)}`,
        { headers: { host: "127.0.0.1:3000", "sec-fetch-site": "same-origin" } },
      );
      const emptyRes = await getWorkflowStatus(emptyReq);
      expect(emptyRes.status).toBe(200);
      const emptyJson = await emptyRes.json();
      expect(emptyJson.ok).toBe(true);
      expect(emptyJson.completedCount).toBe(0);
      expect(emptyJson.recommendedStage).toBe("handoff");
      expect(emptyJson.hasConstraints).toBe(false);
      expect(emptyJson.stages).toHaveLength(5);
      expect(emptyJson.stages[0].status).toBe("recommended");

      // 2. Stage 1 + Stage 2 + constraints present -> recommends Stage 3 (local_layout)
      const edaDir = path.join(dir, ".eda-agent");
      fs.mkdirSync(edaDir, { recursive: true });
      fs.writeFileSync(path.join(edaDir, "pcb-brief.yaml"), "version: 1\n", "utf8");
      fs.writeFileSync(path.join(edaDir, "pcb-floorplan.yaml"), "version: 1\n", "utf8");
      fs.writeFileSync(path.join(edaDir, "pcb-constraints.yaml"), "version: 1\n", "utf8");

      const mid = inspectPcbWorkflowStatus(dir);
      expect(mid.completedCount).toBe(2);
      expect(mid.recommendedStage).toBe("local_layout");
      expect(mid.hasConstraints).toBe(true);
      expect(mid.stages[0].status).toBe("done");
      expect(mid.stages[1].status).toBe("done");
      expect(mid.stages[2].status).toBe("recommended");
      expect(mid.stages[3].status).toBe("pending");

      // 3. Stage 3 + Stage 4 + Stage 5 (.md) complete
      const modDir = path.join(edaDir, "pcb-modules");
      fs.mkdirSync(modDir, { recursive: true });
      fs.writeFileSync(path.join(modDir, "CODER.yaml"), "anchor: CODER\n", "utf8");
      fs.writeFileSync(path.join(modDir, "U2.yml"), "anchor: U2\n", "utf8");
      fs.writeFileSync(path.join(modDir, "notes.txt"), "ignored\n", "utf8");
      fs.writeFileSync(path.join(edaDir, "pcb-trunk-summary.yaml"), "trunks: []\n", "utf8");
      fs.writeFileSync(path.join(edaDir, "pcb-review-report.md"), "# Review\n", "utf8");

      const full = inspectPcbWorkflowStatus(dir);
      expect(full.completedCount).toBe(5);
      expect(full.stages[2].artifactCount).toBe(2);
      expect(full.stages.every((s) => s.status === "done")).toBe(true);
    });
  });

  test("scans Block-First .eda-agent/pcb-blocks and pcb-staged and recommends review before apply", () => {
    withTempDir((dir) => {
      const edaDir = path.join(dir, ".eda-agent");
      const blocksDir = path.join(edaDir, "pcb-blocks");
      const stagedDir = path.join(edaDir, "pcb-staged");
      fs.mkdirSync(blocksDir, { recursive: true });
      fs.mkdirSync(stagedDir, { recursive: true });
      fs.writeFileSync(path.join(edaDir, "pcb-brief.yaml"), "schema_version: pcb-brief/v1\n", "utf8");
      fs.writeFileSync(path.join(blocksDir, "T1-power.json"), JSON.stringify({ block_id: "T1-power" }), "utf8");
      fs.writeFileSync(
        path.join(stagedDir, "stg-001.json"),
        JSON.stringify({ staged_id: "stg-001", status: "pending_review" }),
        "utf8",
      );

      const pendingReview = inspectPcbWorkflowStatus(dir);
      expect(pendingReview.recommendedStage).toBe("review");
      expect(pendingReview.completedCount).toBe(4);
      expect(pendingReview.stages[2].artifactCount).toBe(1);
      expect(pendingReview.stages[4].status).toBe("recommended");

      fs.writeFileSync(
        path.join(stagedDir, "stg-001.json"),
        JSON.stringify({ staged_id: "stg-001", status: "applied" }),
        "utf8",
      );
      const applied = inspectPcbWorkflowStatus(dir);
      expect(applied.completedCount).toBe(5);
      expect(applied.stages.every((s) => s.status === "done")).toBe(true);
    });
  });
});

describe("M5 workbench 4-step guide & SSR components", () => {
  const baseInput = {
    stage: "ready" as const,
    panel: "plan" as const,
    isDemo: false,
    layoutMode: "relaxed" as const,
    movesCount: 11,
    hasAdoptedAgentPlan: false,
    layoutSession: null,
    readyProposalsCount: 0,
    pendingCollisionsCount: 0,
    hasCopperReady: false,
    addedTracksCount: 0,
    addedViasCount: 0,
    canRebind: false,
    combinedReceipt: null,
  };

  test("derives accurate live hints across all workbench phases", () => {
    const draft = deriveWorkbenchStepGuide(baseInput);
    expect(draft.activeStep).toBe(2);
    expect(draft.headline).toContain("宽松好走线");
    expect(draft.headline).toContain("11 件");

    const streaming = deriveWorkbenchStepGuide({
      ...baseInput,
      layoutSession: {
        sessionId: "s1",
        sessionName: "CODER",
        sessionUrl: "/?session=s1",
        model: "m",
        isStreaming: true,
        toolCalls: 4,
      },
      pendingCollisionsCount: 2,
    });
    expect(streaming.activeStep).toBe(2);
    expect(streaming.tone).toBe("accent");
    expect(streaming.headline).toContain("4 步");
    expect(streaming.headline).toContain("2 处临时重叠");

    const readyToAdopt = deriveWorkbenchStepGuide({
      ...baseInput,
      readyProposalsCount: 1,
    });
    expect(readyToAdopt.tone).toBe("success");
    expect(readyToAdopt.headline).toContain("采纳并补引线");

    const adopted = deriveWorkbenchStepGuide({
      ...baseInput,
      hasAdoptedAgentPlan: true,
    });
    expect(adopted.activeStep).toBe(4);
    expect(adopted.headline).toContain("仅写摆件");

    const copperReady = deriveWorkbenchStepGuide({
      ...baseInput,
      panel: "routes",
      hasCopperReady: true,
      addedTracksCount: 9,
      addedViasCount: 2,
    });
    expect(copperReady.activeStep).toBe(3);
    expect(copperReady.headline).toContain("9 段铜线 + 2 孔");

    const driftRebind = deriveWorkbenchStepGuide({
      ...baseInput,
      stage: "error",
      canRebind: true,
    });
    expect(driftRebind.activeStep).toBe(4);
    expect(driftRebind.tone).toBe("warning");
    expect(driftRebind.headline).toContain("重新核验后写入");

    const done = deriveWorkbenchStepGuide({
      ...baseInput,
      stage: "done",
      combinedReceipt: { count: 11, addedTracks: 9, addedVias: 2 },
    });
    expect(done.steps.every((s) => s.state === "done")).toBe(true);
    expect(done.headline).toContain("Ctrl+Z");
    expect(done.headline).toContain("11 件 + 9 线 + 2 孔");
  });

  test("SSR renders PcbWorkflowGuideBar and PcbStepGuideStrip cleanly", () => {
    const snap = buildWorkflowStages(
      {
        handoffMtime: 1000,
        floorplanMtime: 2000,
        moduleFilesCount: 0,
        latestModuleMtime: null,
        trunkMtime: null,
        reviewMtime: null,
        hasConstraints: true,
      },
      "E:\\rwkk\\demo",
    );
    const barHtml = renderToStaticMarkup(
      React.createElement(PcbWorkflowGuideBar, {
        cwd: "E:\\rwkk\\demo",
        sessions: [],
        activeSessionId: "s-1",
        activeRole: "pcb_floorplan",
        onOpenSession: () => {},
        onCreateRoleSession: () => {},
        initialSnapshot: snap,
      }),
    );
    expect(barHtml).toContain("PCB 五阶段");
    expect(barHtml).toContain("2/5");
    expect(barHtml).toContain("终审与交接");
    expect(barHtml).toContain("PCB 编排与宏观布局");
    expect(barHtml).toContain("局部精修");
    expect(barHtml).toContain("跨模组干线");
    expect(barHtml).toContain("终审调优");
    expect(barHtml).toContain("打开局部布局工作台");
    expect(barHtml).toContain("含板级约束");

    const guide = deriveWorkbenchStepGuide(baseInput);
    const stripHtml = renderToStaticMarkup(
      React.createElement(PcbStepGuideStrip, {
        guide,
        onSelectTab: () => {},
      }),
    );
    expect(stripHtml).toContain("选范围");
    expect(stripHtml).toContain("摆件调整");
    expect(stripHtml).toContain("核查走线");
    expect(stripHtml).toContain("写入嘉立创");
    expect(stripHtml).toContain("宽松好走线");
  });
});
