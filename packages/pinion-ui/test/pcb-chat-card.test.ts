import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PcbChatToolCard, isPcbToolName } from "@/components/pcb/PcbChatToolCard";
import { PcbAgentTrialCard } from "@/components/pcb/PcbAgentTrialCard";
import { PcbTransactionFooter } from "@/components/pcb/PcbTransactionFooter";
import { buildTransactionManifest, deriveConstraints } from "@/lib/eda/pcb-workbench";
import { createOfflinePcbDemoBundle } from "@/lib/eda/pcb-demo-fixture";
import { POST as postLayout } from "@/app/api/eda/pcb/layout/route";
import { POST as postLayoutSession } from "@/app/api/eda/pcb/layout-session/route";
import { GET as getConstraints, POST as postConstraints } from "@/app/api/eda/pcb/constraints/route";
import { GET as getProposals, POST as postProposals } from "@/app/api/eda/pcb/proposals/route";
import { freshDb, cleanupDbs } from "./helpers/test-env";
import { getDb } from "@/lib/db";
import { writeAgentRoleModels } from "@/lib/control/agentRoleModels";

describe("Slice 2 Chat <-> PCB Workbench bridge", () => {
  test("PcbChatToolCard renders trial diff, anti-degradation alerts, and workbench jump link", () => {
    expect(isPcbToolName("eda_pcb_trial_edit")).toBe(true);
    expect(isPcbToolName("eda_sch_place")).toBe(false);

    const payload = JSON.stringify({
      ok: true,
      anchor_ref: "U1",
      workbench_url: "/pcb-layout?session=s1&proposal=p1",
      summary: "将 C88 向下微移 0.25mm 让出 MCLK 直出通道",
      warning: null,
      metrics_diff: {
        badges: ["受阻邻脚出口 1 → 0", "交叉 1 → 0", "最大脚距 2.10 → 2.35 mm"],
      },
      degradations_after: [
        {
          code: "decoupling_order_inverted",
          severity: "warn",
          summary: "退耦内外序疑似挤反：高频小电容 C10 离 U1.14 比 C11 更远",
        },
      ],
    });

    const html = renderToStaticMarkup(
      createElement(PcbChatToolCard, {
        toolName: "eda_pcb_trial_edit",
        resultText: payload,
        previewSrc: "data:image/png;base64,iVBORw0KGgo=",
        onOpenImage: () => {},
      }),
    );

    expect(html).toContain("Stage 3 · 沙盒试排");
    expect(html).toContain("U1");
    expect(html).toContain("打开工作台审阅");
    expect(html).toContain("/pcb-layout?session=s1&amp;proposal=p1");
    expect(html).toContain("受阻邻脚出口 1 → 0");
    expect(html).toContain("退耦内外序疑似挤反");
    expect(html).toContain("data:image/png;base64");
  });

  test("PcbChatToolCard renders copper preview and compressed module digest cards", () => {
    const copperHtml = renderToStaticMarkup(
      createElement(PcbChatToolCard, {
        toolName: "eda_pcb_preview_copper",
        resultText: JSON.stringify({
          ok: true,
          proposed_count: 5,
          unsupported_count: 1,
          exits: 4,
          unresolved_exits: 0,
          rules_mm: { width: 0.15, pad_clearance: 0.15, track_clearance: 0.12, edge_clearance: 0.3 },
        }),
      }),
    );
    expect(copperHtml).toContain("M4b · 只读铜线预览");
    expect(copperHtml).toContain("可核验铜线 5 段");
    expect(copperHtml).toContain("线宽 0.15 mm");

    const digestHtml = renderToStaticMarkup(
      createElement(PcbChatToolCard, {
        toolName: "eda_pcb_export_module_digest",
        resultText: JSON.stringify({
          ok: true,
          module_id: "audio_codec",
          anchor_ref: "U1",
          relative_path: ".eda-agent/pcb-modules/audio_codec.yaml",
          exit_port_count: 6,
        }),
      }),
    );
    expect(digestHtml).toContain("Stage 3 → 4 压缩摘要");
    expect(digestHtml).toContain(".eda-agent/pcb-modules/audio_codec.yaml");
    expect(digestHtml).toContain("6 个外引出口");

    const auditHtml = renderToStaticMarkup(
      createElement(PcbChatToolCard, {
        toolName: "eda_pcb_full_audit",
        resultText: JSON.stringify({
          ok: true,
          verdict: "needs_fix",
          counts: { blocker: 2, warn: 1, info: 0 },
          findings: [{ severity: "blocker", title: "MCLK 干线受阻", detail: "请回派整板调整" }],
          dispatch_queue: [{ target_role: "pcb_floorplan", blocker_count: 2, warn_count: 0 }],
        }),
      }),
    );
    expect(auditHtml).toContain("Stage 5 · 终审整改单");
    expect(auditHtml).toContain("NEEDS FIX");
    expect(auditHtml).toContain("MCLK 干线受阻");
  });

  test("deriveConstraints merges persisted locked refs, assembly clearances, and protected exits", () => {
    const { approval } = createOfflinePcbDemoBundle();
    const review = {
      ...approval.review,
      assembly: [{ ref: "U1", edges: [0, 1.5, 0, 0] }],
    };
    const items = deriveConstraints(review, ["U1", "C95"], undefined, {
      lockedRefs: [{ ref: "C95", source: "human", reason: "保留高频去耦位置" }],
      protectedExits: [{ ref: "U1", pin: "16", net: "MCLK", preferred_dir: "right", source: "human" }],
      priorityTargets: [{ ref: "C94", target_ic: "U1", target_pin: "14", source: "circuit" }],
    });

    expect(items.some((i) => i.target === "C95" && i.detail?.includes("保留高频去耦位置"))).toBe(true);
    expect(items.some((i) => i.kind === "keepout" && i.target === "U1" && i.detail?.includes("1.5"))).toBe(true);
    expect(items.some((i) => i.kind === "protect_exit" && i.label.includes("MCLK"))).toBe(true);
    expect(items.some((i) => i.kind === "priority_near" && i.target === "C94")).toBe(true);
  });

  test("PCB constraints and proposals proxy routes block remote/cross-origin requests", async () => {
    const remoteGet = new Request("http://192.168.1.10:49630/api/eda/pcb/constraints", {
      headers: { host: "192.168.1.10:49630" },
    });
    expect((await getConstraints(remoteGet)).status).toBe(403);
    expect((await getProposals(remoteGet)).status).toBe(403);

    const crossOriginPost = new Request("http://127.0.0.1:49630/api/eda/pcb/constraints", {
      method: "POST",
      headers: { host: "127.0.0.1:49630", origin: "http://evil.example" },
      body: JSON.stringify({ action: "read" }),
    });
    expect((await postConstraints(crossOriginPost)).status).toBe(403);
    expect((await postProposals(crossOriginPost)).status).toBe(403);
  });

  test("M4c transaction footer renders split placement-only vs combined placement+copper confirmation when copperDigest is verified", async () => {
    const { approval, extras } = createOfflinePcbDemoBundle();
    const manifest = buildTransactionManifest({
      approval: { ...approval, ticket: "live-ticket" },
      review: approval.review,
      copperSegments: extras.copperSegments,
      copperVias: [
        {
          id: "v1",
          connId: "c1",
          net: "A3V3",
          xNm: 0,
          yNm: 0,
          holeNm: 250_000,
          diameterNm: 450_000,
          fromLayer: 1,
          toLayer: 2,
        },
      ],
      copperDigest: "a".repeat(64),
      stage: "ready",
      trial: false,
      isDemo: false,
      routing: true,
    });
    expect(manifest.combinedWriteAllowed).toBe(true);
    expect(manifest.combinedCopperCount).toBeGreaterThan(0);
    expect(manifest.addedViaCount).toBe(1);

    const html = renderToStaticMarkup(
      createElement(PcbTransactionFooter, {
        stage: "ready",
        statusText: "已核验 3D 走线与过孔",
        planSourceLabel: "宽松算法初稿",
        loading: false,
        isDemo: false,
        isTrialView: false,
        movesCount: approval.review.moves.length,
        turnsCount: 0,
        manifest,
        onClose: () => {},
        onConfirm: () => {},
        onConfirmCombined: () => {},
      }),
    );
    expect(html).toContain("仅写摆件");
    expect(html).toContain(`写入摆件 + ${manifest.combinedCopperCount} 线`);
    expect(html).toContain("+ 1 孔");

    // Invalid confirmCombined payload rejected before reaching daemon
    const badReq = new Request("http://127.0.0.1:49630/api/eda/pcb/layout", {
      method: "POST",
      headers: {
        host: "127.0.0.1:49630",
        origin: "http://127.0.0.1:49630",
        "content-type": "application/json",
      },
      body: JSON.stringify({ action: "confirmCombined", ticket: "t1", choice: "best", copperDigest: "short" }),
    });
    expect((await postLayout(badReq)).status).toBe(400);
  });

  test("Multi-step PCB layout session enforces dedicated pcb_layout model (zero fallback to script) and renders live copper-adopt card", async () => {
    try {
      await freshDb();
      // Configure ONLY SCH script -> POST /api/eda/pcb/layout-session must reject with 400 mentioning pcb_layout
      writeAgentRoleModels(await getDb(), { script: { provider: "local", modelId: "sch-only" } });
      const req = new Request("http://127.0.0.1:49630/api/eda/pcb/layout-session", {
        method: "POST",
        headers: {
          host: "127.0.0.1:49630",
          origin: "http://127.0.0.1:49630",
          "content-type": "application/json",
        },
        body: JSON.stringify({ ticket: "live-ticket", session: "s1", anchorRef: "U1" }),
      });
      const resp = await postLayoutSession(req);
      expect(resp.status).toBe(400);
      expect((await resp.json()).error).toContain("pcb_layout");
    } finally {
      await cleanupDbs();
    }

    const html = renderToStaticMarkup(
      createElement(PcbAgentTrialCard, {
        running: false,
        selected: 0,
        onSelect: () => {},
        showingProposal: false,
        isDemo: false,
        onRun: () => {},
        onToggleView: () => {},
        onAccept: () => {},
        onDismiss: () => {},
        onStartSession: () => {},
        onStopSession: () => {},
        onApplyProposal: () => {},
        layoutSession: {
          sessionId: "sess-pcb-1",
          sessionName: "[PCB局部] U1 多步布局与补线",
          sessionUrl: "/?session=sess-pcb-1",
          model: "google/gemini-2.5-pro",
          isStreaming: false,
          toolCalls: 4,
          lastToolName: "eda_pcb_preview_copper",
          lastAssistantText: "已完成 2 步联动精修并核验 5 段 M4b 同层铜线可直连。",
          steps: [
            { tool: "eda_pcb_inspect_selection", status: "done", detail: "anchor U1, 2 degradations" },
            { tool: "eda_pcb_trial_edit", status: "done", detail: "move C88" },
            { tool: "eda_pcb_preview_copper", status: "done", detail: "5 segments verified" },
          ],
        },
        sessionProposals: [
          {
            id: "prop-2",
            session: "s1",
            ticket: "live-ticket",
            anchorRef: "U1",
            createdAt: Date.now(),
            expiresAt: Date.now() + 60_000,
            kind: "trial_edit",
            summary: "[2 步联动] 让出 MCLK 通道并翻转 C95",
            stepCount: 2,
            edits: [
              { kind: "move", ref: "C88", rightMm: 0, upMm: -0.25 },
              { kind: "rotate", ref: "C95", turn: 180 },
            ],
            copperSummary: {
              proposedCount: 5,
              unsupportedCount: 0,
              exits: 4,
              unresolvedExits: 0,
              proposedNets: ["MCLK", "A3V3"],
              widthMm: 0.15,
              checkedAt: Date.now(),
            },
            degradations: [],
          },
        ],
      }),
    );

    expect(html).toContain("Agent 多步布局与补线");
    expect(html).not.toContain("单轮快试");
    expect(html).toContain("展开");
    expect(html).toContain("对话实况");
    expect(html).toContain("/?session=sess-pcb-1");
    expect(html).toContain("2 步联动");
    expect(html).toContain("3D 实体走线 5 段可连");
    expect(html).toContain("采纳为待写方案并看走线");

    // Intermediate non-Klotski step with temporary overlap disables adoption cleanly
    const stagingHtml = renderToStaticMarkup(
      createElement(PcbAgentTrialCard, {
        running: false,
        selected: 0,
        onSelect: () => {},
        showingProposal: false,
        isDemo: false,
        onRun: () => {},
        onToggleView: () => {},
        onAccept: () => {},
        onDismiss: () => {},
        onStartSession: () => {},
        onStopSession: () => {},
        onApplyProposal: () => {},
        layoutSession: {
          sessionId: "sess-pcb-2",
          sessionName: "[PCB局部] CODER 多步布局与补线",
          sessionUrl: "/?session=sess-pcb-2",
          model: "opencode-go/kimi-k3.1-pro",
          isStreaming: true,
          toolCalls: 2,
          lastToolName: "eda_pcb_trial_edit",
        },
        sessionProposals: [
          {
            id: "prop-staging",
            session: "s1",
            ticket: "live-ticket",
            anchorRef: "CODER",
            createdAt: Date.now(),
            expiresAt: Date.now() + 60_000,
            kind: "trial_edit",
            summary: "先把 R14 旋直落位",
            stepCount: 1,
            pendingCollisionsCount: 2,
            readyToAdopt: false,
            degradations: [],
          },
        ],
      }),
    );
    expect(stagingHtml).toContain("整理中 · 尚有 2 处临时重叠待收尾消除");
    expect(stagingHtml).toContain("disabled");
  });

  test("PcbChatToolCard handles slimmed degradations_unchanged and offloaded YAML summary payloads", () => {
    const unchangedHtml = renderToStaticMarkup(
      createElement(PcbChatToolCard, {
        toolName: "eda_pcb_trial_edit",
        resultText: JSON.stringify({
          ok: true,
          anchor_ref: "CODER",
          workbench_url: "/pcb-layout?session=s1&proposal=p2",
          summary: "[2 步联动] 微调 C83",
          metrics_diff: { badges: ["最大脚距 7.22 → 6.10 mm"] },
          degradations_unchanged: true,
          degradations_count: { blocker: 2, warn: 1 },
        }),
      }),
    );
    expect(unchangedHtml).toContain("降质项与上一步一致（阻断 2 · 警告 1）");
    expect(unchangedHtml).not.toContain("未检出启发式降质项");

    const topoOffloadedHtml = renderToStaticMarkup(
      createElement(PcbChatToolCard, {
        toolName: "eda_pcb_topology_matrix",
        resultText: JSON.stringify({
          ok: true,
          coupling_edges_count: 14,
          power_tree_count: 4,
          current_macro_crossings_count: 3,
          _offloaded: {
            path: ".eda-agent/offload/s1/001-eda_pcb_topology_matrix.yaml",
            original_bytes: 18432,
            total_lines: 320,
          },
        }),
      }),
    );
    expect(topoOffloadedHtml).toContain("耦合边 14 条 · 电源树 4 轨 · 现状宏观交叉 3");
    expect(topoOffloadedHtml).toContain("完整明细已卸载至 .eda-agent/offload/s1/001-eda_pcb_topology_matrix.yaml");

    // P2-03 & P2-R5: degradations_unchanged with missing/null/partial/negative degradations_count must NEVER throw or render green "未检出"
    for (const badCount of [undefined, null, { warn: 0 }, { blocker: -1, warn: 0 }]) {
      const payload: Record<string, unknown> = {
        ok: true,
        anchor_ref: "CODER",
        degradations_unchanged: true,
      };
      if (badCount !== undefined) payload.degradations_count = badCount;
      const unknownCountHtml = renderToStaticMarkup(
        createElement(PcbChatToolCard, {
          toolName: "eda_pcb_trial_edit",
          resultText: JSON.stringify(payload),
        }),
      );
      expect(unknownCountHtml).toContain("降质项与上一步一致（数量未知）");
      expect(unknownCountHtml).not.toContain("未检出启发式降质项");
    }

    // P2-08: eda_pcb_constraints offloaded count fallback
    const constraintsHtml = renderToStaticMarkup(
      createElement(PcbChatToolCard, {
        toolName: "eda_pcb_constraints",
        resultText: JSON.stringify({
          ok: true,
          constraints: {
            locked_refs_count: 5,
            assembly_clearances_count: 3,
            protected_exits_count: 7,
          },
        }),
      }),
    );
    expect(constraintsHtml).toContain("锁定 5 · 装配留空 3 · 保护出口 7");
  });
});
