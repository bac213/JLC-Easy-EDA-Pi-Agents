import type { PcbSessionRole } from "@/lib/control/types";
import type { PcbLayoutSessionState } from "./pcb-layout";
import type { PcbInspectorTab } from "./pcb-workbench";

export type PcbWorkflowStageId =
  | "handoff"
  | "floorplan"
  | "local_layout"
  | "trunk_route"
  | "review";

export type PcbWorkflowStageStatus = "done" | "recommended" | "pending";

export interface PcbWorkflowStage {
  id: PcbWorkflowStageId;
  index: 1 | 2 | 3 | 4 | 5;
  title: string;
  role: PcbSessionRole;
  roleLabel: string;
  artifactPath: string;
  agentTask: string;
  humanAction: string;
  ctaLabel: string;
  opensWorkbench?: boolean;
  status: PcbWorkflowStageStatus;
  exists: boolean;
  artifactCount?: number;
  updatedAt?: number | null;
}

export interface PcbWorkflowStatusSnapshot {
  ok: true;
  cwd: string;
  hasConstraints: boolean;
  stages: PcbWorkflowStage[];
  recommendedStage: PcbWorkflowStageId;
  completedCount: number;
}

export interface WorkflowArtifactPresence {
  handoffMtime?: number | null;
  floorplanMtime?: number | null;
  moduleFilesCount: number;
  latestModuleMtime?: number | null;
  trunkMtime?: number | null;
  reviewMtime?: number | null;
  hasConstraints: boolean;
}

interface StageSpec {
  id: PcbWorkflowStageId;
  index: 1 | 2 | 3 | 4 | 5;
  title: string;
  role: PcbSessionRole;
  roleLabel: string;
  artifactPath: string;
  agentTask: string;
  humanAction: string;
  ctaLabel: string;
  opensWorkbench?: boolean;
}

const STAGE_SPECS: readonly StageSpec[] = [
  {
    id: "handoff",
    index: 1,
    title: "交接建档",
    role: "pcb_handoff",
    roleLabel: "PCB 交接建档",
    artifactPath: ".eda-agent/pcb-brief.yaml",
    agentTask: "梳理原理图信号分类、电源树与每颗退耦电容归属哪颗 IC，生成交接契约。",
    humanAction: "先启动本阶段会话，确认关键信号（时钟/高速/模拟）与退耦归属无遗漏。",
    ctaLabel: "启动交接建档",
  },
  {
    id: "floorplan",
    index: 2,
    title: "整板规划",
    role: "pcb_floorplan",
    roleLabel: "PCB 整板规划",
    artifactPath: ".eda-agent/pcb-floorplan.yaml",
    agentTask: "按信号流与电源树划分整板模块分区，规划各主 IC 位置避免跨模块大交叉。",
    humanAction: "确认主件分区方案后，在嘉立创中把各模块主 IC 大致摆放到位。",
    ctaLabel: "启动整板规划",
  },
  {
    id: "local_layout",
    index: 3,
    title: "局部精修",
    role: "pcb_layout",
    roleLabel: "PCB 局部布局",
    artifactPath: ".eda-agent/pcb-modules/*.yaml",
    agentTask: "用 Rust 宽松引擎与 3D 走线做局部摆件、识破脚本降质并支持多步微调与补线。",
    humanAction: "在嘉立创单选一颗主 IC，打开「PCB 局部布局工作台」审核方案并确认写入。",
    ctaLabel: "打开布局工作台",
    opensWorkbench: true,
  },
  {
    id: "trunk_route",
    index: 4,
    title: "跨模组干线",
    role: "pcb_floorplan",
    roleLabel: "PCB 整板规划",
    artifactPath: ".eda-agent/pcb-trunk-summary.yaml",
    agentTask: "汇总各模块局部落板结果，连通跨模组总线与供电干线并记录关键走廊。",
    humanAction: "在主要局部模块全部落板后，启动整板干线会话完成跨模组连通核查。",
    ctaLabel: "启动跨模组干线",
  },
  {
    id: "review",
    index: 5,
    title: "终审调优",
    role: "pcb_review",
    roleLabel: "PCB 终审调优",
    artifactPath: ".eda-agent/pcb-review-report.yaml",
    agentTask: "全板核查 DRC/DFM、回流路径、丝印与装配冲突，输出最终排查与调优报告。",
    humanAction: "对照终审清单逐项收尾，并在嘉立创运行官方 DRC 后导出制板文件。",
    ctaLabel: "启动终审调优",
  },
];

export function buildWorkflowStages(
  presence: WorkflowArtifactPresence,
  cwd: string,
): PcbWorkflowStatusSnapshot {
  const existenceMap: Record<PcbWorkflowStageId, { exists: boolean; count?: number; mtime?: number | null }> = {
    handoff: {
      exists: typeof presence.handoffMtime === "number",
      mtime: presence.handoffMtime ?? null,
    },
    floorplan: {
      exists: typeof presence.floorplanMtime === "number",
      mtime: presence.floorplanMtime ?? null,
    },
    local_layout: {
      exists: presence.moduleFilesCount > 0,
      count: presence.moduleFilesCount,
      mtime: presence.latestModuleMtime ?? null,
    },
    trunk_route: {
      exists: typeof presence.trunkMtime === "number",
      mtime: presence.trunkMtime ?? null,
    },
    review: {
      exists: typeof presence.reviewMtime === "number",
      mtime: presence.reviewMtime ?? null,
    },
  };

  const firstPending = STAGE_SPECS.find((s) => !existenceMap[s.id].exists);
  const recommendedStage: PcbWorkflowStageId = firstPending?.id ?? "review";

  const stages: PcbWorkflowStage[] = STAGE_SPECS.map((spec) => {
    const info = existenceMap[spec.id];
    const status: PcbWorkflowStageStatus = info.exists
      ? "done"
      : spec.id === recommendedStage
        ? "recommended"
        : "pending";
    return {
      ...spec,
      status,
      exists: info.exists,
      artifactCount: info.count,
      updatedAt: info.mtime ?? null,
    };
  });

  const completedCount = stages.filter((s) => s.exists).length;

  return {
    ok: true,
    cwd,
    hasConstraints: presence.hasConstraints,
    stages,
    recommendedStage,
    completedCount,
  };
}

export interface WorkbenchGuideStepItem {
  index: 1 | 2 | 3 | 4;
  label: string;
  optional?: boolean;
  state: "done" | "active" | "pending";
  targetTab?: PcbInspectorTab;
}

export interface WorkbenchStepGuide {
  activeStep: 1 | 2 | 3 | 4;
  steps: WorkbenchGuideStepItem[];
  tone: "neutral" | "accent" | "success" | "warning" | "danger";
  headline: string;
}

export interface WorkbenchStepGuideInput {
  stage: "reading" | "choose" | "ready" | "writing" | "done" | "error" | "expired" | "cancelled";
  panel: PcbInspectorTab;
  isDemo: boolean;
  layoutMode: "relaxed" | "compact";
  movesCount: number;
  hasAdoptedAgentPlan: boolean;
  layoutSession: PcbLayoutSessionState | null;
  readyProposalsCount: number;
  pendingCollisionsCount: number;
  hasCopperReady: boolean;
  addedTracksCount: number;
  addedViasCount: number;
  canRebind: boolean;
  combinedReceipt: { count: number; addedTracks: number; addedVias?: number } | null;
}

function buildStepItems(
  activeStep: 1 | 2 | 3 | 4,
  allDone = false,
): WorkbenchGuideStepItem[] {
  const defs: { index: 1 | 2 | 3 | 4; label: string; optional?: boolean; targetTab?: PcbInspectorTab }[] = [
    { index: 1, label: "选范围", targetTab: "scope" },
    { index: 2, label: "摆件调整", targetTab: "plan" },
    { index: 3, label: "核查走线", optional: true, targetTab: "routes" },
    { index: 4, label: "写入嘉立创" },
  ];
  return defs.map((d) => ({
    ...d,
    state: allDone
      ? "done"
      : d.index < activeStep
        ? "done"
        : d.index === activeStep
          ? "active"
          : "pending",
  }));
}

export function deriveWorkbenchStepGuide(input: WorkbenchStepGuideInput): WorkbenchStepGuide {
  const {
    stage,
    panel,
    isDemo,
    layoutMode,
    movesCount,
    hasAdoptedAgentPlan,
    layoutSession,
    readyProposalsCount,
    pendingCollisionsCount,
    hasCopperReady,
    addedTracksCount,
    addedViasCount,
    canRebind,
    combinedReceipt,
  } = input;

  if (stage === "done") {
    const suffix = combinedReceipt
      ? `（${combinedReceipt.count} 件 + ${combinedReceipt.addedTracks} 线${combinedReceipt.addedVias ? ` + ${combinedReceipt.addedVias} 孔` : ""}）`
      : "";
    return {
      activeStep: 4,
      steps: buildStepItems(4, true),
      tone: "success",
      headline: `已原子写入嘉立创并回读核验${suffix}。按 Ctrl+Z 可整组撤销，或选中下一颗主件点「重新读取」。`,
    };
  }

  if (stage === "writing") {
    return {
      activeStep: 4,
      steps: buildStepItems(4),
      tone: "accent",
      headline: "正在原子写入嘉立创并回读核验，请暂时不要切换页面或拖动器件…",
    };
  }

  if (stage === "expired") {
    return {
      activeStep: 1,
      steps: buildStepItems(1),
      tone: "warning",
      headline: "当前预览票据已过期，请点击右上角「重新读取」刷新最新画布状态。",
    };
  }

  if (stage === "error") {
    if (canRebind) {
      return {
        activeStep: 4,
        steps: buildStepItems(4),
        tone: "warning",
        headline: "检测到嘉立创画布有外部变化（未写入）。可直接点击右下角「重新核验后写入」保留当前摆件方案。",
      };
    }
    return {
      activeStep: 2,
      steps: buildStepItems(2),
      tone: "danger",
      headline: "本次操作未完成，请先查看底部提示或点击右上角「重新读取」重试。",
    };
  }

  if (isDemo) {
    const step: 1 | 2 | 3 = panel === "scope" ? 1 : panel === "routes" ? 3 : 2;
    return {
      activeStep: step,
      steps: buildStepItems(step),
      tone: "accent",
      headline: "离线演示模式（只读）：可自由切换步骤标签、点击高亮或试看 3D 走线，不会改动真实板卡。",
    };
  }

  if (layoutSession?.isStreaming) {
    const overlapNote =
      pendingCollisionsCount > 0
        ? `，暂有 ${pendingCollisionsCount} 处临时重叠，收尾前会自动腾挪消除`
        : "";
    return {
      activeStep: 2,
      steps: buildStepItems(2),
      tone: "accent",
      headline: `Agent 多步精修进行中（已执行 ${layoutSession.toolCalls} 步${overlapNote}），完成后会自动弹出采纳条。`,
    };
  }

  if (readyProposalsCount > 0) {
    return {
      activeStep: 2,
      steps: buildStepItems(2),
      tone: "success",
      headline: "Agent 精修已交卷！请点击上方「采纳并补引线」或「仅采纳摆件」，确认无误后写入嘉立创。",
    };
  }

  if (panel === "scope") {
    return {
      activeStep: 1,
      steps: buildStepItems(1),
      tone: "neutral",
      headline: "勾选需要随当前主件一起整理的 R/C 外围件；核对完成后切换到「2. 摆件」查看或微调方案。",
    };
  }

  if (panel === "routes") {
    if (hasCopperReady) {
      const viaText = addedViasCount > 0 ? ` + ${addedViasCount} 孔` : "";
      const routeText =
        addedTracksCount > 0
          ? `Rust 3D 走线核验通过（${addedTracksCount} 段铜线${viaText}），点击右下角「写入摆件 + 走线」即可原子落板。`
          : "已完成走线核查；当前无新增铜线，可直接点击右下角「仅写摆件」落板。";
      return {
        activeStep: 3,
        steps: buildStepItems(3),
        tone: "success",
        headline: routeText,
      };
    }
    return {
      activeStep: 3,
      steps: buildStepItems(3),
      tone: "neutral",
      headline: "正在用 Rust 3D 网格计算走线与过孔；核验后可一并写入，也可随时切回「2. 摆件」继续微调。",
    };
  }

  if (hasAdoptedAgentPlan) {
    return {
      activeStep: 4,
      steps: buildStepItems(4),
      tone: "success",
      headline: "已采纳 Agent 精修方案！可直接点右下角「仅写摆件」落板，或切到「3. 走线」核验 3D 铜线后再一起写入。",
    };
  }

  const modeLabel = layoutMode === "relaxed" ? "宽松好走线" : "紧凑省面积";
  return {
    activeStep: 2,
    steps: buildStepItems(2),
    tone: "neutral",
    headline:
      movesCount > 0
        ? `当前为「${modeLabel}」初稿（${movesCount} 件）：可在画布直接拖动、点右侧「启动 Agent 多步精修」，或满意后直接写入嘉立创。`
        : "当前范围内暂无可自动摆放的器件，请先到「1. 范围」检查纳入的器件或装配留空。",
  };
}
