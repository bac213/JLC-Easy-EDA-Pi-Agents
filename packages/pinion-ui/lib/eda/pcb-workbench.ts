/**
 * Frontend extension contracts and pure view helpers for the modular PCB Workbench.
 *
 * Keeps the existing M3c–M4a wire protocol in `lib/eda/pcb-layout.ts` completely
 * untouched while pre-wiring clean slots for:
 *   - M4a+: Circuit evidence (SCH pin names, topology, uncertainty gaps) & constraints
 *   - M4b : Verifiable same-layer copper patch preview (distinct from reference flylines)
 *   - M4c : Combined placement + copper transaction manifest & safety gate
 *   - M5+ : Stage switcher & layer visibility model
 */

import type {
  AgentReport,
  Approval,
  Ownership,
  PersistedConstraintsPayload,
  Review,
  RouteGuide,
  Scope,
} from "./pcb-layout";

export type PcbStageMode = "placement" | "routing" | "rules";

export type PcbInspectorTab = "plan" | "scope" | "routes" | "skipped";

export type PcbLayerKey =
  | "footprints"
  | "pads"
  | "occupancy"
  | "guides"
  | "proposedCopper"
  | "existingCopper"
  | "obstacles"
  | "ghostBefore"
  | "netLabels";

export type PcbLayerVisibility = Record<PcbLayerKey, boolean>;

export const DEFAULT_PCB_LAYERS: PcbLayerVisibility = {
  footprints: true,
  pads: true,
  occupancy: false,
  guides: true,
  proposedCopper: true,
  existingCopper: true,
  obstacles: true,
  ghostBefore: true,
  netLabels: true,
};

export interface PcbLayerDescriptor {
  key: PcbLayerKey;
  label: string;
  shortLabel: string;
  hint: string;
  badge?: string;
}

export const PCB_LAYER_DESCRIPTORS: readonly PcbLayerDescriptor[] = [
  {
    key: "footprints",
    label: "封装框",
    shortLabel: "封装",
    hint: "官方封装外框（Component.bbox）与位号标注",
  },
  {
    key: "pads",
    label: "焊盘",
    shortLabel: "焊盘",
    hint: "主件与外围器件的精确焊盘矩形",
  },
  {
    key: "occupancy",
    label: "占用包络",
    shortLabel: "占用",
    hint: "虚线为实体占用，橙色为装配留空。均不含基础间距。",
  },
  {
    key: "guides",
    label: "规划引线",
    shortLabel: "引线",
    hint: "局部走线估算与外引出口箭头（仅参考，确认摆放不写铜）",
  },
  {
    key: "proposedCopper",
    label: "拟增铜线",
    shortLabel: "拟增铜",
    hint: "M4b 同层可验证补线预览（与规划引线严格区分）",
    badge: "M4b",
  },
  {
    key: "existingCopper",
    label: "已有铜",
    shortLabel: "已有铜",
    hint: "板上既有走线与保留铜几何（首版不自动拆改）",
    badge: "M4b",
  },
  {
    key: "obstacles",
    label: "障碍与禁布",
    shortLabel: "障碍",
    hint: "独立静态障碍、其他器件占用与成组桥接预留区",
  },
  {
    key: "ghostBefore",
    label: "原位虚影",
    shortLabel: "虚影",
    hint: "拖动试放或对比 Agent 建议时显示调整前的原位置轮廓",
  },
  {
    key: "netLabels",
    label: "焊盘网名",
    shortLabel: "网名",
    hint: "高亮或选中器件时在焊盘中心叠加网络名",
  },
];

export type EvidenceSource = "contract" | "schematic" | "pcb" | "inferred";

export interface PcbEvidenceItem {
  id: string;
  ref: string;
  pin?: string;
  pinName?: string;
  net: string;
  summary: string;
  source: EvidenceSource;
  verified: boolean;
  gapHint?: string;
}

export type ConstraintKind = "lock_part" | "protect_exit" | "priority_near" | "keepout";
export type ConstraintSource = "human" | "circuit" | "agent";

export interface PcbConstraintItem {
  id: string;
  kind: ConstraintKind;
  target: string;
  label: string;
  source: ConstraintSource;
  satisfied?: boolean;
  detail?: string;
}

export interface PcbCopperPoint {
  xNm: number;
  yNm: number;
}

export interface PcbCopperSegment {
  id: string;
  layer: "top" | "bottom" | "inner";
  layerId?: number;
  net: string;
  widthMm: number;
  status: "proposed" | "preserved" | "unsupported";
  fromRef: string;
  fromPin: string;
  toRef?: string;
  toPin?: string;
  points: PcbCopperPoint[];
  checks: {
    sameLayer: boolean;
    clearanceOk: boolean;
    boardEdgeOk: boolean;
    connected: boolean;
  };
  reason?: string;
}

export interface PcbCopperVia {
  id: string;
  connId: string;
  net: string;
  xNm: number;
  yNm: number;
  holeNm: number;
  diameterNm: number;
  fromLayer: number;
  toLayer: number;
}

export interface PcbCopperPreview {
  engine?: "rust-3d" | "ts-fallback";
  memoryBytes?: number;
  iterationsUsed?: number;
  durationMs?: number;
  segments: PcbCopperSegment[];
  vias?: PcbCopperVia[];
  exits: number;
  unresolvedExits: number;
  widthMm: number;
  trackMm: number;
  padMm: number;
  edgeMm: number;
  viaHoleMm?: number;
  viaDiameterMm?: number;
  note?: string;
  copperDigest?: string;
}

export interface PcbWorkbenchExtras {
  /** M4a+: Schematic-matched pin function names & evidence gaps. */
  evidence?: PcbEvidenceItem[];
  /** M4a+: Explicit locks, protected exits, and priority intents. */
  constraints?: PcbConstraintItem[];
  /** M4b : Verifiable copper preview segments (separate from RouteGuide). */
  copperSegments?: PcbCopperSegment[];
  /** Optional synthetic demo label — guarantees read-only protection. */
  demoLabel?: string;
}

export interface TicketCountdown {
  text: string;
  secondsLeft: number;
  state: "ok" | "warn" | "expired" | "demo";
}

export function formatTicketRemaining(
  expiresAt: number | null | undefined,
  now = Date.now(),
  isDemo = false,
): TicketCountdown {
  if (isDemo) {
    return { text: "离线演示", secondsLeft: 0, state: "demo" };
  }
  if (!expiresAt || !Number.isFinite(expiresAt)) {
    return { text: "--:--", secondsLeft: 0, state: "expired" };
  }
  const secondsLeft = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  if (secondsLeft <= 0) {
    return { text: "已过期", secondsLeft: 0, state: "expired" };
  }
  const mm = String(Math.floor(secondsLeft / 60)).padStart(2, "0");
  const ss = String(secondsLeft % 60).padStart(2, "0");
  return {
    text: `${mm}:${ss}`,
    secondsLeft,
    state: secondsLeft <= 30 ? "warn" : "ok",
  };
}

export interface MetricDeltaRow {
  key: string;
  label: string;
  before: string;
  after: string;
  trend: "improved" | "regressed" | "neutral";
}

type MetricsObj = AgentReport["baseline"];

function trendLowerBetter(a: number, b: number): MetricDeltaRow["trend"] {
  if (b < a) return "improved";
  if (b > a) return "regressed";
  return "neutral";
}

export function computeAgentMetricDeltas(
  baseline: MetricsObj,
  proposed: MetricsObj,
): MetricDeltaRow[] {
  return [
    {
      key: "missed",
      label: "未解引线",
      before: String(baseline.missed),
      after: String(proposed.missed),
      trend: trendLowerBetter(baseline.missed, proposed.missed),
    },
    {
      key: "affected",
      label: "受阻出口",
      before: String(baseline.affected),
      after: String(proposed.affected),
      trend: trendLowerBetter(baseline.affected, proposed.affected),
    },
    {
      key: "crossings",
      label: "飞线交叉",
      before: String(baseline.crossings),
      after: String(proposed.crossings),
      trend: trendLowerBetter(baseline.crossings, proposed.crossings),
    },
    {
      key: "blocked",
      label: "直连遮挡",
      before: String(baseline.blocked),
      after: String(proposed.blocked),
      trend: trendLowerBetter(baseline.blocked, proposed.blocked),
    },
    {
      key: "unresolved",
      label: "未解支路",
      before: String(baseline.unresolved),
      after: String(proposed.unresolved),
      trend: trendLowerBetter(baseline.unresolved, proposed.unresolved),
    },
    {
      key: "localMm",
      label: "局部预估",
      before: `${baseline.localMm.toFixed(2)} mm`,
      after: `${proposed.localMm.toFixed(2)} mm`,
      trend:
        proposed.localMm + 0.01 < baseline.localMm
          ? "improved"
          : proposed.localMm > baseline.localMm + 0.01
            ? "regressed"
            : "neutral",
    },
    {
      key: "bends",
      label: "折线转折",
      before: String(baseline.bends),
      after: String(proposed.bends),
      trend: trendLowerBetter(baseline.bends, proposed.bends),
    },
  ];
}

/**
 * Derive circuit evidence rows from live M3e/M4a snapshot data when explicit
 * SCH-matched evidence is not supplied yet, explicitly flagging missing info.
 */
export function deriveCircuitEvidence(
  review: Review,
  scope?: Scope,
  supplied?: PcbEvidenceItem[],
): PcbEvidenceItem[] {
  if (supplied && supplied.length > 0) return supplied;
  const out: PcbEvidenceItem[] = [];
  const links: Ownership[] = scope?.links ?? [];
  for (const link of links) {
    if (!link.active && !link.ask) continue;
    const hasEndpointNames = Boolean(link.endpoints?.some((e) => Boolean(e.name)));
    const uncertain = Boolean(link.incomplete || !hasEndpointNames);
    out.push({
      id: `ev-${link.ref}`,
      ref: link.ref,
      pin: link.target,
      net: link.net,
      summary: `${review.anchor.ref}.${link.target} ↔ ${link.ref}${link.name ? ` (${link.name})` : ""}`,
      source: uncertain ? "inferred" : "pcb",
      verified: !uncertain,
      gapHint: link.incomplete
        ? "远端信号路径未完全核实，保留人工判断"
        : !hasEndpointNames
          ? "缺少 SCH 核对引脚功能名，仅依据当前 PCB 网表"
          : undefined,
    });
  }
  return out;
}

/**
 * Derive visible design constraints (fixed anchor, human locks, active
 * priorities, protected exits) for the M4a+ constraint slot.
 */
export function deriveConstraints(
  review: Review,
  lockedRefs: readonly string[],
  supplied?: PcbConstraintItem[],
  persisted?: PersistedConstraintsPayload,
): PcbConstraintItem[] {
  if (supplied && supplied.length > 0) return supplied;
  const items: PcbConstraintItem[] = [
    {
      id: `lock-anchor-${review.anchor.ref}`,
      kind: "lock_part",
      target: review.anchor.ref,
      label: `固定主件 ${review.anchor.ref}`,
      source: "human",
      satisfied: true,
      detail: "主件位置锁定，外围件围绕其焊盘求解",
    },
  ];
  const seenLocked = new Set([review.anchor.ref.toUpperCase()]);
  for (const ref of lockedRefs) {
    if (seenLocked.has(ref.toUpperCase())) continue;
    seenLocked.add(ref.toUpperCase());
    const fromPersisted = persisted?.lockedRefs.find((l) => l.ref.toUpperCase() === ref.toUpperCase());
    items.push({
      id: `lock-${ref}`,
      kind: "lock_part",
      target: ref,
      label: `人工保留 ${ref}`,
      source: fromPersisted?.source ?? "human",
      satisfied: true,
      detail: fromPersisted?.reason ?? "参与过微调或已手动固定，Agent 试排禁止移动（已同步 pcb-constraints.yaml）",
    });
  }
  for (const asm of review.assembly ?? []) {
    if (!asm.edges.some((v) => v > 0)) continue;
    items.push({
      id: `asm-${asm.ref}`,
      kind: "keepout",
      target: asm.ref,
      label: `装配留空 · ${asm.ref}`,
      source: "human",
      satisfied: true,
      detail: `上/右/下/左：[${asm.edges.join(", ")}] mm（同步 pcb-constraints.yaml）`,
    });
  }
  for (const pe of persisted?.protectedExits ?? []) {
    const blocked = (review.routes ?? []).some(
      (r) => r.kind === "exit" && r.net === pe.net && Boolean(r.reason),
    );
    items.push({
      id: `pexit-${pe.ref}-${pe.pin}-${pe.net}`,
      kind: "protect_exit",
      target: `${pe.ref}.${pe.pin}`,
      label: `保护出口 · ${pe.net}`,
      source: pe.source,
      satisfied: !blocked,
      detail: pe.reason ?? (pe.preferred_dir ? `推荐方向：${pe.preferred_dir}` : "受保护关键信号出口"),
    });
  }
  for (const pt of persisted?.priorityTargets ?? []) {
    items.push({
      id: `ptarget-${pt.ref}`,
      kind: "priority_near",
      target: pt.ref,
      label: `持久化优先近脚 · ${pt.ref}`,
      source: pt.source,
      detail: pt.reason ?? `紧贴 ${pt.target_ic}${pt.target_pin ? `.${pt.target_pin}` : ""}`,
    });
  }
  for (const p of review.priorities ?? []) {
    items.push({
      id: `prio-${p.ref}`,
      kind: "priority_near",
      target: p.ref,
      label: `优先近脚 · ${p.ref}`,
      source: p.source === "advisor" ? "agent" : "circuit",
      satisfied: p.met,
      detail: p.reason,
    });
  }
  for (const f of review.feeds ?? []) {
    items.push({
      id: `feed-${f.ref}-${f.pin}`,
      kind: "protect_exit",
      target: `${f.ref}.${f.pin}`,
      label: `供电入口 · ${f.rail}`,
      source: "circuit",
      satisfied: Boolean(f.side),
      detail: f.reason ?? (f.side ? `已保留向 ${f.side} 进线空间` : "入口受阻待复核"),
    });
  }
  return items;
}

export interface PcbTransactionManifest {
  moveCount: number;
  rotateCount: number;
  addedCopperCount: number;
  combinedCopperCount: number;
  addedViaCount: number;
  preservedCopperCount: number;
  unsupportedCopperCount: number;
  unresolvedGuideCount: number;
  scopeNote: string;
  undoNote: string;
  writeAllowed: boolean;
  writeBlockReason?: string;
  combinedWriteAllowed: boolean;
  combinedWriteBlockReason?: string;
}

export function buildTransactionManifest(opts: {
  approval: Approval | null;
  review: Review | null | undefined;
  copperSegments?: PcbCopperSegment[];
  copperVias?: PcbCopperVia[];
  copperDigest?: string;
  stage: string;
  trial: boolean;
  isDemo: boolean;
  routing?: boolean;
}): PcbTransactionManifest {
  const { approval, review, copperSegments = [], copperVias = [], copperDigest, stage, trial, isDemo } = opts;
  const moves = review?.moves ?? [];
  const moveCount = moves.length;
  const rotateCount = moves.filter((m) => m.to !== undefined).length;
  const proposedCopperCount = copperSegments.filter((s) => s.status === "proposed").length;
  const preservedCopperCount = copperSegments.filter((s) => s.status === "preserved").length;
  const unsupportedCopperCount = copperSegments.filter((s) => s.status === "unsupported").length;
  const unresolvedGuideCount = (review?.routes ?? []).filter((r: RouteGuide) => Boolean(r.reason)).length;

  let writeBlockReason: string | undefined;
  if (isDemo) {
    writeBlockReason = "离线演示模式严格只读，不会写入任何真实板卡";
  } else if (opts.routing && !copperDigest) {
    writeBlockReason = "走线正在核验或仅为只读预览，不会写入未核验铜线。";
  } else if (trial) {
    writeBlockReason = "正在对比建议，请先「采纳为待写方案」再确认写入";
  } else if (stage === "expired") {
    writeBlockReason = "预览票据已过期，请重新读取当前选区";
  } else if (!approval?.ticket) {
    writeBlockReason = "当前预览无有效写入票据";
  } else if (moveCount === 0) {
    writeBlockReason = "当前方案没有可安全写入的器件";
  } else if (stage !== "ready") {
    writeBlockReason = "当前状态不可提交";
  }

  let combinedWriteBlockReason: string | undefined;
  if (isDemo) {
    combinedWriteBlockReason = "离线演示模式严格只读，不会写入铜线";
  } else if (trial) {
    combinedWriteBlockReason = "请先采纳当前建议再一并写入走线";
  } else if (stage !== "ready") {
    combinedWriteBlockReason = "当前状态不可组合写入";
  } else if (!approval?.ticket || moveCount === 0) {
    combinedWriteBlockReason = "当前预览无有效票据或无拟调整器件";
  } else if (!copperDigest || proposedCopperCount === 0) {
    combinedWriteBlockReason = "切到「走线」页通过实板规则核验后，可连同铜线与过孔一并写入";
  }

  const combinedWriteAllowed = !combinedWriteBlockReason;
  const addedViaCount = combinedWriteAllowed ? copperVias.length : 0;
  return {
    moveCount,
    rotateCount,
    addedCopperCount: isDemo ? proposedCopperCount : 0,
    combinedCopperCount: combinedWriteAllowed ? proposedCopperCount : 0,
    addedViaCount,
    preservedCopperCount,
    unsupportedCopperCount,
    unresolvedGuideCount,
    scopeNote:
      proposedCopperCount > 0 && isDemo
        ? `演示清单：${moveCount} 件摆件 + ${proposedCopperCount} 条拟增走线（只读预览）`
        : combinedWriteAllowed
          ? `组合写入就绪：可「仅写入摆件（${moveCount} 件）」或「原子写入摆件 + ${proposedCopperCount} 条铜线${addedViaCount ? ` + ${addedViaCount} 个过孔` : ""}」`
          : "当前为纯摆件写入：只更新获准器件坐标与直角旋转，不写铜线、不改原理图与网表",
    undoNote: "确认后不自动保存，可在嘉立创 PCB 内按一次 Ctrl+Z 整组撤销",
    writeAllowed: !writeBlockReason,
    writeBlockReason,
    combinedWriteAllowed,
    combinedWriteBlockReason,
  };
}
